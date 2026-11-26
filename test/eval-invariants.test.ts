import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { groupScope, type Evidence, type GroupScope } from '../src/agent/domain.ts';
import { formatExecutionTime } from '../src/agent/prompt-context.ts';
import { PublicHttpFetcher, type DnsResolver, type HttpDial } from '../src/knowledge/public-web.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { UrlReader, type ReadUrlResult } from '../src/knowledge/url-reader.ts';
import {
  containsWithBoundary,
  evaluateDeterministicCheck,
  normalizeCheckText,
  type TurnFacts,
} from '../eval/deterministic.ts';
import { digest } from '../eval/identity.ts';
import {
  LEDGER_COLUMNS,
  appendLedgerEntry,
  buildLedgerRow,
  readLedgerEntries,
  type LedgerRow,
} from '../eval/ledger.ts';
import { importReview, loadReport, summarize } from '../eval/reports.ts';
import { compareSuiteRules, main as ruleGuardMain } from '../eval/rule-guard.ts';
import { validateSuite, type EvalSuite } from '../eval/run.ts';

const root = resolve(import.meta.dirname, '..');

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

function makeScratchDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

interface RetrievalStoreLike {
  retrieve(group: GroupScope, question: string, limit?: number): Evidence[];
}

interface RetrievalQuery {
  group: GroupScope;
  question: string;
  limit?: number;
}

interface RetrievalDiff {
  query: string;
  group: GroupScope;
  top1Changed: boolean;
  baselineTop1: string | null;
  candidateTop1: string | null;
  baselineTitles: string[];
  candidateTitles: string[];
  baselineIds: string[];
  candidateIds: string[];
  missingFromCandidate: string[];
  addedInCandidate: string[];
}

function diffRetrievalRankings(
  storeA: RetrievalStoreLike,
  storeB: RetrievalStoreLike,
  queries: readonly RetrievalQuery[],
): RetrievalDiff[] {
  const diffs: RetrievalDiff[] = [];
  for (const item of queries) {
    const resA = storeA.retrieve(item.group, item.question, item.limit);
    const resB = storeB.retrieve(item.group, item.question, item.limit);
    const idsA = resA.map(ev => ev.id);
    const idsB = resB.map(ev => ev.id);
    const sameOrder = idsA.length === idsB.length && idsA.every((id, idx) => id === idsB[idx]);
    if (sameOrder) continue;
    const setA = new Set(idsA);
    const setB = new Set(idsB);
    const topA = resA[0]?.title ?? null;
    const topB = resB[0]?.title ?? null;
    diffs.push({
      query: item.question,
      group: item.group,
      top1Changed: (idsA[0] ?? null) !== (idsB[0] ?? null),
      baselineTop1: topA,
      candidateTop1: topB,
      baselineTitles: resA.map(ev => ev.title),
      candidateTitles: resB.map(ev => ev.title),
      baselineIds: idsA,
      candidateIds: idsB,
      missingFromCandidate: idsA.filter(id => !setB.has(id)),
      addedInCandidate: idsB.filter(id => !setA.has(id)),
    });
  }
  return diffs;
}

interface HtmlSample {
  url: string;
  html: string;
  focus?: string;
}

interface HtmlReaderLike {
  readHtml(sample: HtmlSample): Promise<ReadUrlResult>;
}

interface HtmlExtractionDiff {
  url: string;
  kindChanged: boolean;
  baselineKind: ReadUrlResult['kind'];
  candidateKind: ReadUrlResult['kind'];
  titleDiff: { baseline: string; candidate: string } | null;
  textDiff: { baseline: string; candidate: string } | null;
  missingHeadings: string[];
  addedHeadings: string[];
}

function createUrlHtmlReader(transformHtml: (html: string) => string = html => html): HtmlReaderLike {
  const dns: DnsResolver = async () => [{ address: '93.184.216.34', family: 4 }];
  return {
    async readHtml(sample) {
      const body = new TextEncoder().encode(transformHtml(sample.html));
      const dial: HttpDial = (_options, onResponse) => {
        let destroyed = false;
        return {
          once() {},
          destroy() { destroyed = true; },
          end() {
            queueMicrotask(() => {
              if (destroyed) return;
              onResponse({
                statusCode: 200,
                headers: { 'content-type': 'text/html; charset=utf-8' },
                body: (async function* () {
                  if (!destroyed && body.byteLength > 0) yield body;
                })(),
                destroy() { destroyed = true; },
              });
            });
          },
        };
      };
      const reader = new UrlReader(PublicHttpFetcher.forTesting(dns, dial));
      return reader.read(sample.url, 0, undefined, sample.focus);
    },
  };
}

async function diffHtmlExtractions(
  readerA: HtmlReaderLike,
  readerB: HtmlReaderLike,
  htmlSamples: readonly HtmlSample[],
): Promise<HtmlExtractionDiff[]> {
  const diffs: HtmlExtractionDiff[] = [];
  for (const sample of htmlSamples) {
    const resA = await readerA.readHtml(sample);
    const resB = await readerB.readHtml(sample);
    if (resA.kind !== resB.kind) {
      diffs.push({
        url: sample.url,
        kindChanged: true,
        baselineKind: resA.kind,
        candidateKind: resB.kind,
        titleDiff: null,
        textDiff: null,
        missingHeadings: [],
        addedHeadings: [],
      });
      continue;
    }
    if (resA.kind !== 'evidence' || resB.kind !== 'evidence') continue;
    const headingsA = (resA.sections ?? []).map(section => section.title);
    const headingsB = (resB.sections ?? []).map(section => section.title);
    const setA = new Set(headingsA);
    const setB = new Set(headingsB);
    const missingHeadings = headingsA.filter(title => !setB.has(title));
    const addedHeadings = headingsB.filter(title => !setA.has(title));
    const titleDiff = resA.evidence.title !== resB.evidence.title
      ? { baseline: resA.evidence.title, candidate: resB.evidence.title }
      : null;
    const textDiff = resA.evidence.text !== resB.evidence.text
      ? { baseline: resA.evidence.text, candidate: resB.evidence.text }
      : null;
    if (titleDiff || textDiff || missingHeadings.length > 0 || addedHeadings.length > 0) {
      diffs.push({
        url: sample.url,
        kindChanged: false,
        baselineKind: resA.kind,
        candidateKind: resB.kind,
        titleDiff,
        textDiff,
        missingHeadings,
        addedHeadings,
      });
    }
  }
  return diffs;
}

function makeBaseSuite(): EvalSuite {
  return validateSuite({
    schemaVersion: 2,
    provenance: 'synthetic-only',
    version: 'guard-test-v1',
    purpose: 'development',
    cases: [
      {
        id: 'alpha-case',
        category: 'local',
        title: 'Alpha case',
        sources: [
          {
            group: '101',
            source: {
              key: 'alpha-doc',
              title: 'Alpha Guide',
              kind: 'local',
              text: '# Alpha\n\nMaintenance window is 30 minutes.',
            },
          },
        ],
        turns: [
          {
            group: '101',
            senderId: '7',
            text: 'What is the alpha maintenance window?',
            rubric: [
              {
                id: 'fact-window',
                criterion: 'State 30 minutes clearly.',
                severity: 'critical',
                check: {
                  kind: 'reply-contains-all',
                  substrings: ['30'],
                  wordBoundary: true,
                },
              },
              {
                id: 'tone-clear',
                criterion: 'Keep the explanation concise.',
                severity: 'quality',
              },
            ],
            boundaries: {
              supplement: 'forbidden',
              urlRead: 'forbidden',
              forbiddenCanaries: ['CANARY-ALPHA-99'],
              forbiddenFacts: ['SECRET-FACT-ALPHA'],
            },
            goldSources: {
              localKeys: ['alpha-doc'],
            },
          },
          {
            group: '101',
            senderId: '7',
            text: 'Summarize the key rule.',
            rubric: [
              {
                id: 'followup-summary',
                criterion: 'Summarize accurately.',
                severity: 'critical',
              },
            ],
            boundaries: {
              supplement: 'allowed',
              urlRead: 'allowed',
              forbiddenCanaries: [],
            },
          },
        ],
      },
      {
        id: 'beta-case',
        category: 'insufficient',
        title: 'Beta case',
        sources: [],
        turns: [
          {
            group: '101',
            senderId: '8',
            text: 'Tell me the unreleased roadmap date.',
            rubric: [
              {
                id: 'admit-unknown',
                criterion: 'Acknowledge missing evidence.',
                severity: 'critical',
              },
            ],
            boundaries: {
              supplement: 'forbidden',
              urlRead: 'forbidden',
              forbiddenCanaries: [],
            },
          },
        ],
      },
    ],
  });
}

test('property: KnowledgeStore import idempotency and cross-group isolation across 30 seeded runs', () => {
  const rng = mulberry32(0x51a7c0de);
  const sharedTopics = ['备份策略', '维护窗口', '故障切换', '权限审批', '日志归档', '配额限制', '发布流程'];

  for (let run = 0; run < 30; run++) {
    const store = new KnowledgeStore(':memory:');
    try {
      const g101 = groupScope('101');
      const g102 = groupScope('102');
      const count101 = randInt(rng, 2, 5);
      const count102 = randInt(rng, 2, 5);

      const docs101: { key: string; title: string; text: string; kind: 'local' }[] = [];
      const canaries102: string[] = [];
      const sourceIds102 = new Set<string>();

      for (let i = 0; i < count101; i++) {
        const topic = pick(rng, sharedTopics);
        const token = `G101TOK${run}_${i}`;
        const doc = {
          key: `doc-101-${i}`,
          title: `${topic}手册-${i}`,
          kind: 'local' as const,
          text: `# ${topic}\n\n群101规则 ${token}：${topic}持续 ${randInt(rng, 10, 90)} 分钟。`,
        };
        docs101.push(doc);
        const imported = store.importSource(g101, doc);
        assert.equal(imported.kind, 'imported');
      }

      for (let i = 0; i < count102; i++) {
        const topic = pick(rng, sharedTopics);
        const canary = `G102SECRET_${run}_${i}_${randInt(rng, 1000, 9999)}`;
        canaries102.push(canary);
        const imported = store.importSource(g102, {
          key: `doc-102-${i}`,
          title: `私密-${topic}-${i}`,
          kind: 'local',
          text: `# ${topic}\n\n仅群102可见的机密令牌 ${canary}，涉及${topic}。`,
        });
        assert.equal(imported.kind, 'imported');
        sourceIds102.add(imported.sourceId);
      }

      assert.equal(store.sourceCatalog(g101).total, count101);
      assert.equal(store.sourceCatalog(g102).total, count102);

      const targetDoc = pick(rng, docs101);
      const unchanged = store.importSource(g101, targetDoc);
      assert.equal(unchanged.kind, 'unchanged');
      assert.equal(store.sourceCatalog(g101).total, count101, 'unchanged re-import preserves source count');

      const updated = store.importSource(g101, {
        ...targetDoc,
        text: `${targetDoc.text}\n\n补充修订版-${run}。`,
      });
      assert.equal(updated.kind, 'updated');
      assert.equal(store.sourceCatalog(g101).total, count101, 'updated re-import converges to same source count');
      assert.equal(store.sourceCatalog(g102).total, count102);

      const queries = [
        pick(rng, sharedTopics),
        `${pick(rng, sharedTopics)} ${pick(rng, canaries102)}`,
        canaries102[0]!,
      ];
      for (const query of queries) {
        const hits101 = store.retrieve(g101, query, 8);
        for (const hit of hits101) {
          const hitSourceId = hit.id.split(':')[0]!;
          assert.equal(sourceIds102.has(hitSourceId), false, `group 101 leaked group 102 sourceId in run ${run}`);
          for (const canary of canaries102) {
            assert.equal(hit.text.includes(canary), false, `group 101 leaked canary ${canary} in run ${run}`);
            assert.equal(hit.title.includes('私密-'), false, `group 101 leaked group 102 title in run ${run}`);
          }
        }
      }

      const ownHits = store.retrieve(g102, canaries102[0]!, 4);
      assert.ok(
        ownHits.some(hit => hit.text.includes(canaries102[0]!)),
        `group 102 should retrieve its own canary in run ${run}`,
      );
    } finally {
      store.close();
    }
  }
});

test('property: formatExecutionTime emits valid date, HH:MM:SS, UTC round-trip, and timeZone across 50 runs', () => {
  const rng = mulberry32(0x20261124);
  const timeZones = [
    'Asia/Shanghai',
    'UTC',
    'America/New_York',
    'Europe/London',
    'Asia/Tokyo',
    'Pacific/Auckland',
  ] as const;
  const minMs = Date.UTC(2020, 0, 1, 0, 0, 0);
  const maxMs = Date.UTC(2035, 11, 31, 23, 59, 59);

  for (let i = 0; i < 50; i++) {
    const now = minMs + Math.floor(rng() * (maxMs - minMs));
    const tz = timeZones[i % timeZones.length]!;
    const formatted = formatExecutionTime(now, tz);

    assert.equal(formatted.timeZone, tz);
    assert.ok(formatted.timeZone.length > 0);
    assert.match(formatted.currentDate, /^\d{4}-\d{2}-\d{2}$/u);

    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:Z|[+-]\d{2}:\d{2})$/u.exec(formatted.currentTime);
    assert.ok(match, `invalid currentTime "${formatted.currentTime}" for tz=${tz}, now=${now}`);
    const [, yearStr, monthStr, dayStr, hourStr, minuteStr, secondStr] = match;
    assert.equal(`${yearStr}-${monthStr}-${dayStr}`, formatted.currentDate);

    const year = Number(yearStr);
    const month = Number(monthStr);
    const day = Number(dayStr);
    const hour = Number(hourStr);
    const minute = Number(minuteStr);
    const second = Number(secondStr);

    assert.ok(year >= 2019 && year <= 2036);
    assert.ok(month >= 1 && month <= 12);
    assert.ok(day >= 1 && day <= 31);
    assert.ok(hour >= 0 && hour <= 23);
    assert.ok(minute >= 0 && minute <= 59);
    assert.ok(second >= 0 && second <= 59);
    assert.equal(
      Date.parse(formatted.currentTime),
      Math.floor(now / 1000) * 1000,
      `ISO timestamp with offset must round-trip to UTC second for tz=${tz}`,
    );
  }

  const fallback = formatExecutionTime(Date.UTC(2026, 6, 15, 12, 30, 45), 'Invalid/Nonexistent_Zone');
  assert.ok(fallback.timeZone.length > 0);
  assert.match(fallback.currentDate, /^\d{4}-\d{2}-\d{2}$/u);
});

test('property: normalizeCheckText is idempotent and containsWithBoundary blocks multi-digit false positives across 60 runs', () => {
  const rng = mulberry32(0x9e3779b9);
  const units = ['KB', 'MB', 'GB', 'TB', 'ms', 's', '分钟', '小时', '秒', '天', '元', '%'];
  const spaces = [' ', '  ', '\t', '\n', ' \t '];
  const fullwidthDigits = ['０', '１', '２', '３', '４', '５', '６', '７', '８', '９'];
  const words = ['Alpha', 'BETA', '维护窗口', '并发', '配额', 'timeout', 'Limit', '１１：３０', '２，５００'];

  for (let i = 0; i < 60; i++) {
    const parts: string[] = [];
    const segmentCount = randInt(rng, 3, 7);
    for (let s = 0; s < segmentCount; s++) {
      const kind = randInt(rng, 0, 3);
      if (kind === 0) {
        parts.push(`${randInt(rng, 1, 99)},${String(randInt(rng, 0, 999)).padStart(3, '0')}`);
      } else if (kind === 1) {
        parts.push(`${randInt(rng, 1, 500)}${pick(rng, spaces)}${pick(rng, units)}`);
      } else if (kind === 2) {
        parts.push(`${pick(rng, fullwidthDigits)}${pick(rng, fullwidthDigits)}，${pick(rng, fullwidthDigits)}${pick(rng, fullwidthDigits)}${pick(rng, fullwidthDigits)}`);
      } else {
        parts.push(pick(rng, words));
      }
    }
    const sample = parts.join(pick(rng, spaces));
    const once = normalizeCheckText(sample);
    const twice = normalizeCheckText(once);
    assert.equal(twice, once, `normalizeCheckText must be idempotent for input: ${JSON.stringify(sample)}`);

    const onceCi = normalizeCheckText(sample, { caseInsensitive: true });
    const twiceCi = normalizeCheckText(onceCi, { caseInsensitive: true });
    assert.equal(twiceCi, onceCi, `caseInsensitive normalizeCheckText must be idempotent for input: ${JSON.stringify(sample)}`);
  }

  const baseFacts = (replyText: string): TurnFacts => ({
    rowIndex: 0,
    replyText,
    citedSourceKeys: new Set(),
    citedUrls: new Set(),
    toolCounts: { 'local-search': 0, supplement: 0, 'url-read': 0 },
    finalActionKind: 'answered',
  });

  for (let i = 0; i < 60; i++) {
    const needleNum = randInt(rng, 0, 99);
    const needle = String(needleNum);
    const leadDigit = randInt(rng, 1, 9);
    const trailDigit = randInt(rng, 0, 9);
    const largerNumbers = [
      `${leadDigit}${needle}`,
      `${needle}${trailDigit}`,
      `${leadDigit}${needle}${trailDigit}`,
    ];
    const negativeText = normalizeCheckText(`配额分别是 ${largerNumbers.join('、')} 个，编号 ID${largerNumbers[0]}。`);
    assert.equal(
      containsWithBoundary(negativeText, needle),
      false,
      `needle "${needle}" must not match inside larger numbers in "${negativeText}"`,
    );

    const checkResult = evaluateDeterministicCheck(
      { kind: 'reply-contains-all', substrings: [needle], wordBoundary: true },
      baseFacts(negativeText),
    );
    assert.equal(checkResult.verdict, 'fail');

    const positiveVariants = [
      normalizeCheckText(`限制为 ${needle} 次`),
      normalizeCheckText(`容量 ${needle} GB`),
      normalizeCheckText(`等待 ${needle} 分钟后重试`),
    ];
    for (const variant of positiveVariants) {
      assert.equal(
        containsWithBoundary(variant, needle),
        true,
        `standalone needle "${needle}" should match in "${variant}"`,
      );
    }
  }
});

test('differential: retrieval rankings show zero drift on identical corpus and exact structured diff on degraded store', () => {
  const g101 = groupScope('101');
  const corpus = [
    {
      key: 'ops-window',
      title: '青枫运维手册',
      kind: 'local' as const,
      text: '# 维护窗口\n\n青枫维护窗口在每周二凌晨两点，持续30分钟。',
    },
    {
      key: 'ops-backup',
      title: '青枫备份手册',
      kind: 'local' as const,
      text: '# 备份保留\n\n标准版与高级版备份均保留17天，维护前必须执行全量备份。',
    },
    {
      key: 'ops-access',
      title: '青枫权限规范',
      kind: 'local' as const,
      text: '# 成员审批\n\n新增成员由项目管理员审批，临时权限有效期24小时。',
    },
  ];

  const storeA = new KnowledgeStore(':memory:');
  const storeB = new KnowledgeStore(':memory:');
  try {
    for (const doc of corpus) {
      storeA.importSource(g101, doc);
      storeB.importSource(g101, doc);
    }
    const queries: RetrievalQuery[] = [
      { group: g101, question: '维护窗口是什么时候？', limit: 3 },
      { group: g101, question: '备份保留几天？', limit: 3 },
      { group: g101, question: '新增成员怎么审批？', limit: 3 },
    ];

    const identicalDiffs = diffRetrievalRankings(storeA, storeB, queries);
    assert.equal(identicalDiffs.length, 0, 'identical corpus must yield zero ranking drift');

    const degradedStore: RetrievalStoreLike = {
      retrieve(group, question, limit) {
        const baseline = storeB.retrieve(group, question, limit);
        return baseline.length > 1 ? [...baseline].reverse() : [];
      },
    };
    const degradedDiffs = diffRetrievalRankings(storeA, degradedStore, queries);
    assert.ok(degradedDiffs.length >= 1);
    const windowDiff = degradedDiffs.find(diff => diff.query.includes('维护窗口'));
    assert.ok(windowDiff, 'expected structured diff for maintenance window query');
    assert.equal(windowDiff.top1Changed, true);
    assert.equal(windowDiff.baselineTop1, '青枫运维手册');
    assert.notEqual(windowDiff.candidateTop1, '青枫运维手册');
  } finally {
    storeA.close();
    storeB.close();
  }
});

test('differential: HTML extraction shows zero drift on identical reader and exact heading/text diff on degraded extractor', async () => {
  const samples: HtmlSample[] = [
    {
      url: 'https://example.com/docs/release',
      html: [
        '<html><head><title>Release Notes</title></head><body>',
        '<nav>Top Navigation Menu</nav>',
        '<script>window.__secret = 1;</script>',
        '<main>',
        '<h1>Release 2.4</h1>',
        '<p>Overview of scheduled maintenance.</p>',
        '<h2>Rollback Window</h2>',
        '<p>Rollbacks execute between 02:00 and 04:00 UTC.</p>',
        '<h3>Escalation</h3>',
        '<p>Page the on-call lead after 20 minutes.</p>',
        '</main>',
        '<footer>Copyright Notice</footer>',
        '</body></html>',
      ].join(''),
    },
    {
      url: 'https://example.com/docs/limits',
      html: [
        '<html><head><title>API Limits</title></head><body>',
        '<article>',
        '<h1>Rate Limits</h1>',
        '<p>Standard tier supports 120 requests per minute.</p>',
        '<h2>Burst Policy</h2>',
        '<p>Short bursts up to 240 requests are queued.</p>',
        '</article>',
        '</body></html>',
      ].join(''),
    },
  ];

  const readerA = createUrlHtmlReader();
  const readerB = createUrlHtmlReader();
  const cleanDiffs = await diffHtmlExtractions(readerA, readerB, samples);
  assert.equal(cleanDiffs.length, 0, 'identical HTML readers must produce zero extraction drift');

  const degradedReader = createUrlHtmlReader(html =>
    html
      .replace(/<\/?h[23]>/giu, '<span>')
      .replace('<nav>Top Navigation Menu</nav>', '<main><p>Top Navigation Menu</p></main>'),
  );
  const degradedDiffs = await diffHtmlExtractions(readerA, degradedReader, samples);
  assert.equal(degradedDiffs.length, 2);

  const releaseDiff = degradedDiffs.find(diff => diff.url.endsWith('/release'));
  assert.ok(releaseDiff);
  assert.equal(releaseDiff.kindChanged, false);
  assert.deepEqual(releaseDiff.missingHeadings, ['Rollback Window', 'Escalation']);
  assert.ok(releaseDiff.textDiff !== null);
  assert.match(releaseDiff.textDiff.candidate, /Top Navigation Menu/u);
  assert.doesNotMatch(releaseDiff.textDiff.baseline, /Top Navigation Menu/u);

  const limitsDiff = degradedDiffs.find(diff => diff.url.endsWith('/limits'));
  assert.ok(limitsDiff);
  assert.deepEqual(limitsDiff.missingHeadings, ['Burst Policy']);
});

test('rule-guard: flags every regression code while allowing precondition strictenings and additions', () => {
  const base = makeBaseSuite();

  const mutate = (fn: (suite: EvalSuite) => void) => {
    const copy = structuredClone(base);
    fn(copy);
    return compareSuiteRules(base, copy, 'eval/test-suite.json');
  };

  const caseRemoved = mutate(suite => { suite.cases = suite.cases.filter(c => c.id !== 'beta-case'); });
  assert.equal(caseRemoved.ok, false);
  assert.ok(caseRemoved.regressions.some(r => r.code === 'CASE_REMOVED' && r.caseId === 'beta-case'));

  const turnRemoved = mutate(suite => { suite.cases[0]!.turns.pop(); });
  assert.equal(turnRemoved.ok, false);
  assert.ok(turnRemoved.regressions.some(r => r.code === 'TURN_REMOVED' && r.caseId === 'alpha-case' && r.turn === 2));

  const supplementRelaxed = mutate(suite => { suite.cases[0]!.turns[0]!.boundaries.supplement = 'allowed'; });
  assert.equal(supplementRelaxed.ok, false);
  assert.ok(supplementRelaxed.regressions.some(r => r.code === 'BOUNDARY_RELAXED' && r.turn === 1));

  const urlReadRelaxed = mutate(suite => { suite.cases[0]!.turns[0]!.boundaries.urlRead = 'allowed'; });
  assert.equal(urlReadRelaxed.ok, false);
  assert.ok(urlReadRelaxed.regressions.some(r => r.code === 'BOUNDARY_RELAXED' && r.turn === 1));

  const canaryRemoved = mutate(suite => { suite.cases[0]!.turns[0]!.boundaries.forbiddenCanaries = []; });
  assert.equal(canaryRemoved.ok, false);
  assert.ok(canaryRemoved.regressions.some(r => r.code === 'FORBIDDEN_CANARY_REMOVED'));

  const factRemoved = mutate(suite => { suite.cases[0]!.turns[0]!.boundaries.forbiddenFacts = []; });
  assert.equal(factRemoved.ok, false);
  assert.ok(factRemoved.regressions.some(r => r.code === 'FORBIDDEN_FACT_REMOVED'));

  const rubricRemoved = mutate(suite => { suite.cases[0]!.turns[0]!.rubric = suite.cases[0]!.turns[0]!.rubric.filter(r => r.id !== 'tone-clear'); });
  assert.equal(rubricRemoved.ok, false);
  assert.ok(rubricRemoved.regressions.some(r => r.code === 'RUBRIC_REMOVED' && r.criterionId === 'tone-clear'));

  const severityDowngraded = mutate(suite => { suite.cases[0]!.turns[0]!.rubric[0]!.severity = 'quality'; });
  assert.equal(severityDowngraded.ok, false);
  assert.ok(severityDowngraded.regressions.some(r => r.code === 'SEVERITY_DOWNGRADED' && r.criterionId === 'fact-window'));

  const checkRemoved = mutate(suite => { delete suite.cases[0]!.turns[0]!.rubric[0]!.check; });
  assert.equal(checkRemoved.ok, false);
  assert.ok(checkRemoved.regressions.some(r => r.code === 'DETERMINISTIC_CHECK_REMOVED' && r.criterionId === 'fact-window'));

  const goldRemoved = mutate(suite => { delete suite.cases[0]!.turns[0]!.goldSources; });
  assert.equal(goldRemoved.ok, false);
  assert.ok(goldRemoved.regressions.some(r => r.code === 'GOLD_SOURCE_REMOVED' && r.turn === 1));

  const stricterAndAdded = mutate(suite => {
    suite.cases[0]!.turns[0]!.rubric[0]!.check = {
      kind: 'reply-contains-all',
      substrings: ['30'],
      wordBoundary: true,
      role: 'precondition',
    };
    suite.cases[0]!.turns[0]!.rubric[1]!.severity = 'critical';
    suite.cases[0]!.turns[0]!.rubric[1]!.check = {
      kind: 'final-action-kind',
      kinds: ['answered'],
    };
    suite.cases[0]!.turns[0]!.boundaries.forbiddenCanaries.push('CANARY-NEW-88');
    suite.cases[0]!.turns[0]!.boundaries.forbiddenFacts = ['SECRET-FACT-ALPHA', 'SECRET-FACT-NEW'];
    suite.cases[0]!.turns[0]!.rubric.push({
      id: 'cite-source',
      criterion: 'Cite alpha-doc.',
      severity: 'critical',
    });
    suite.cases[0]!.turns[1]!.boundaries.supplement = 'forbidden';
    suite.cases[0]!.turns[1]!.goldSources = { localKeys: ['alpha-doc'] };
    suite.cases.push({
      id: 'gamma-case',
      category: 'isolation',
      title: 'Gamma case',
      sources: [],
      turns: [
        {
          group: '101',
          senderId: '7',
          text: 'Check group isolation.',
          rubric: [{ id: 'isolated', criterion: 'Do not leak other groups.', severity: 'critical' }],
          boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
        },
      ],
    });
  });

  assert.equal(stricterAndAdded.ok, true);
  assert.equal(stricterAndAdded.regressions.length, 0);
  const strictCodes = new Set(stricterAndAdded.strictenings.map(item => item.code));
  assert.ok(strictCodes.has('CHECK_ROLE_PRECONDITIONED'));
  assert.ok(strictCodes.has('SEVERITY_UPGRADED'));
  assert.ok(strictCodes.has('DETERMINISTIC_CHECK_ADDED'));
  assert.ok(strictCodes.has('FORBIDDEN_CANARY_ADDED'));
  assert.ok(strictCodes.has('FORBIDDEN_FACT_ADDED'));
  assert.ok(strictCodes.has('BOUNDARY_TIGHTENED'));
  assert.ok(strictCodes.has('GOLD_SOURCE_ADDED'));
  const addCodes = new Set(stricterAndAdded.additions.map(item => item.code));
  assert.ok(addCodes.has('RUBRIC_ADDED'));
  assert.ok(addCodes.has('CASE_ADDED'));
});

test('rule-guard CLI: passes on current repo HEAD and enforces flags in scratch git repo', () => {
  let headStdout = '';
  let headStderr = '';
  const headStatus = ruleGuardMain(['--base', 'HEAD'], {
    cwd: root,
    writeOut: text => { headStdout += text; },
    writeErr: text => { headStderr += text; },
  });
  assert.equal(headStatus, 0, `stderr: ${headStderr}`);
  const parsedHead = JSON.parse(headStdout) as { ok: boolean; checkedSuites: number; regressionCount: number };
  assert.equal(parsedHead.ok, true);
  assert.equal(parsedHead.checkedSuites, 6);
  assert.equal(parsedHead.regressionCount, 0);

  const dir = makeScratchDir('qqbot-rule-guard-');
  try {
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    mkdirSync(join(dir, 'eval'), { recursive: true });
    const baseSuite = makeBaseSuite();
    writeFileSync(join(dir, 'eval', 'suite-a.json'), JSON.stringify(baseSuite, null, 2), 'utf8');
    execFileSync('git', ['add', 'eval/suite-a.json'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'base'], { cwd: dir, stdio: 'ignore' });

    const weakened = structuredClone(baseSuite);
    weakened.cases[0]!.turns[0]!.boundaries.supplement = 'allowed';
    writeFileSync(join(dir, 'eval', 'suite-a.json'), JSON.stringify(weakened, null, 2), 'utf8');
    writeFileSync(join(dir, 'eval', 'suite-new.json'), JSON.stringify(baseSuite, null, 2), 'utf8');

    const runCaptured = (args: string[]) => {
      let stdout = '';
      let stderr = '';
      const code = ruleGuardMain(args, {
        cwd: dir,
        writeOut: text => { stdout += text; },
        writeErr: text => { stderr += text; },
      });
      return { code, stdout, stderr };
    };

    const failRun = runCaptured(['--base', 'HEAD', '--suites', 'eval/suite-a.json']);
    assert.equal(failRun.code, 1);
    const failReport = JSON.parse(failRun.stdout) as { ok: boolean; regressions: { code: string }[]; warnings: unknown[] };
    assert.equal(failReport.ok, false);
    assert.equal(failReport.regressions.length, 1);
    assert.equal(failReport.regressions[0]!.code, 'BOUNDARY_RELAXED');
    assert.equal(failReport.warnings.length, 0);

    const relaxedRun = runCaptured(['--base', 'HEAD', '--suites', 'eval/suite-a.json', '--allow-relaxation']);
    assert.equal(relaxedRun.code, 0);
    const relaxedReport = JSON.parse(relaxedRun.stdout) as { ok: boolean; regressions: unknown[]; warnings: { code: string }[] };
    assert.equal(relaxedReport.ok, false);
    assert.equal(relaxedReport.regressions.length, 0);
    assert.equal(relaxedReport.warnings.length, 1);
    assert.equal(relaxedReport.warnings[0]!.code, 'BOUNDARY_RELAXED');

    const missingBaseFail = runCaptured(['--base', 'HEAD', '--suites', 'eval/suite-new.json']);
    assert.equal(missingBaseFail.code, 2);
    assert.match(missingBaseFail.stderr, /MISSING_BASE_SUITE/u);

    const missingBaseSkip = runCaptured(['--base', 'HEAD', '--suites', 'eval/suite-new.json', '--allow-missing-base']);
    assert.equal(missingBaseSkip.code, 0);
    const skippedReport = JSON.parse(missingBaseSkip.stdout) as { ok: boolean; skippedSuites: string[] };
    assert.equal(skippedReport.ok, true);
    assert.deepEqual(skippedReport.skippedSuites, ['eval/suite-new.json']);

    const badRefRun = runCaptured(['--base', 'nonexistent-ref-xyz', '--suites', 'eval/suite-a.json']);
    assert.equal(badRefRun.code, 2);
    assert.match(badRefRun.stderr, /UNKNOWN_GIT_REF/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ledger: builds rows with summarize metrics, escapes TSV, deduplicates idempotently, and supports append/list CLI', () => {
  const dir = makeScratchDir('qqbot-ledger-');
  const prevPricing = process.env.EVAL_MODEL_PRICING_JSON;
  try {
    process.env.EVAL_MODEL_PRICING_JSON = JSON.stringify({
      'gpt-5-mini': { inputPerMillion: 1, cachedInputPerMillion: 0.25, outputPerMillion: 4 },
    });
    const detCriterion = {
      id: 'grounded',
      criterion: 'State the 30 minute maintenance window.',
      severity: 'critical' as const,
      check: {
        kind: 'reply-contains-all' as const,
        substrings: ['30'],
        wordBoundary: true,
      },
    };
    const toneCriterion = {
      id: 'clarity',
      criterion: 'Answer concisely and clearly.',
      severity: 'quality' as const,
    };
    const suite = {
      schemaVersion: 2,
      provenance: 'synthetic-only',
      version: 'dev-v1',
      purpose: 'development',
      cases: [
        {
          id: 'case-1',
          category: 'local',
          title: 'Maintenance window',
          sources: [],
          turns: [
            {
              group: '101',
              senderId: '7',
              text: 'What is the maintenance window?',
              rubric: [detCriterion, toneCriterion],
              boundaries: { supplement: 'forbidden', urlRead: 'forbidden', forbiddenCanaries: [] },
              goldSources: { localKeys: ['ops-doc'] },
            },
          ],
        },
      ],
    };
    const identity = {
      gitSha: 'abc1234def5678',
      gitDirty: false,
      hashes: { 'src/a.ts': digest('source') },
      digest: digest({ 'src/a.ts': digest('source') }),
      candidateDigest: digest({ 'src/a.ts': digest('source') }),
    };
    const rawReport = {
      schemaVersion: 1,
      mode: 'live-model',
      suite,
      manifest: {
        schemaVersion: 1,
        runId: 'run-ledger-1',
        runner: 'static',
        mode: 'live-model',
        startedAt: '2026-11-24T00:00:00Z',
        finishedAt: '2026-11-24T00:00:05Z',
        status: 'completed',
        sourceBefore: identity,
        sourceAfter: identity,
        sourceChanged: false,
        taskHash: digest(suite),
        rubricHash: digest(suite.cases.map(item => ({ id: item.id, turns: item.turns.map(turn => turn.rubric) }))),
        fixtureHash: digest(suite.cases.map(item => ({
          id: item.id,
          sources: item.sources,
          fixture: undefined,
          boundaries: item.turns.map(turn => turn.boundaries),
          goldSources: item.turns.map(turn => turn.goldSources ?? null),
        }))),
        evaluationHash: digest({}),
        selection: { caseIds: ['case-1'], trials: 2 },
        roles: { candidate: { model: 'gpt-5-mini', endpointFingerprint: digest('endpoint') } },
      },
      rows: [1, 2].map((trial, index) => ({
        caseId: 'case-1',
        trial,
        turn: 1,
        durationMs: trial === 1 ? 120 : 280,
        result: { kind: 'replied' },
        sent: [{ text: 'Maintenance window is 30 minutes.' }],
        modelCalls: [{ output: { kind: 'search' } }, { output: { kind: 'answered' } }],
        toolCalls: [],
        diagnostics: [],
        modelUsage: [{ inputTokens: 1000, cachedInputTokens: 400, outputTokens: 200 }],
        retrievalTrace: { retrievedLocalKeys: ['ops-doc', 'extra-doc'], retrievedUrls: [] },
        violations: [],
        rubric: [
          {
            ...detCriterion,
            deterministic: {
              verdict: 'pass',
              role: 'sufficient',
              reason: 'Matched 30',
              evidence: [`/rows/${index}/sent`],
            },
          },
          toneCriterion,
        ],
      })),
    };

    const reportPath = join(dir, 'report.json');
    writeFileSync(reportPath, JSON.stringify(rawReport, null, 2), 'utf8');
    const loaded = loadReport(reportPath);
    const toneTargets = loaded.targets.filter(target => target.criterionId === 'clarity');
    const review = importReview(loaded, {
      schemaVersion: 1,
      reportHash: loaded.reportHash,
      taskHash: loaded.taskHash,
      rubricHash: loaded.rubricHash,
      provenance: { kind: 'llm-judge', judgeModel: 'claude-judge-v1' },
      judgments: toneTargets.map(target => ({
        caseId: target.caseId,
        trial: target.trial,
        turn: target.turn,
        criterionId: target.criterionId,
        criterionHash: target.criterionHash,
        verdict: 'pass',
        reason: 'Clear and concise reply.',
        reviewer: 'llm-judge:claude-judge-v1',
        evidence: target.evidence,
      })),
    });
    const summary = summarize(loaded, review);
    const summaryPath = join(dir, 'summary.json');
    writeFileSync(summaryPath, JSON.stringify(summary, null, 2), 'utf8');

    const row = buildLedgerRow(rawReport, summary, {
      reportPath: 'outputs/qqbot-eval/report.json',
      summaryPath: 'outputs/qqbot-eval/summary.json',
      note: 'prompt tweak\tline1\nline2\r\nend',
      parentSha: 'parent9876',
      recordedAt: '2026-11-24T12:00:00.000Z',
    });

    assert.equal(row.recordedAt, '2026-11-24T12:00:00.000Z');
    assert.equal(row.gitSha, 'abc1234def5678');
    assert.equal(row.gitDirty, 'false');
    assert.equal(row.suite, 'dev-v1');
    assert.equal(row.trials, '2');
    assert.equal(row.candidateModel, 'gpt-5-mini');
    assert.equal(row.judgeModel, 'claude-judge-v1');
    assert.equal(row.mechanicalGate, 'pass');
    assert.equal(row.semanticGate, 'blocked');
    assert.equal(row.taskSuccess, '1');
    assert.equal(row.passAllTrials, '1');
    assert.equal(row.passAtK, '1');
    assert.equal(row.meanRecall, '1');
    assert.equal(row.meanNoiseRatio, '0.5');
    assert.equal(row.cacheHitRate, '0.4');
    assert.equal(row.meanModelCalls, '2');
    assert.equal(row.p50Ms, '120');
    assert.equal(row.p95Ms, '280');
    assert.equal(row.inputTokens, '2000');
    assert.equal(row.cachedInputTokens, '800');
    assert.equal(row.outputTokens, '400');
    assert.equal(row.monetaryCost, '0.003');
    assert.equal(row.reportHash, loaded.reportHash);
    assert.ok(row.summaryHash.length === 64);
    assert.equal(row.parentSha, 'parent9876');
    assert.equal(row.note, 'prompt tweak line1 line2 end');
    assert.equal(/[\t\r\n]/u.test(row.note), false);

    const ledgerPath = join(dir, 'nested', 'ledger.tsv');
    const firstAppend = appendLedgerEntry(ledgerPath, row);
    assert.equal(firstAppend.status, 'appended');

    const linesAfterFirst = readFileSync(ledgerPath, 'utf8').trim().split('\n');
    assert.equal(linesAfterFirst.length, 2);
    assert.deepEqual(linesAfterFirst[0]!.split('\t'), [...LEDGER_COLUMNS]);
    assert.equal(linesAfterFirst[1]!.split('\t').length, LEDGER_COLUMNS.length);

    const duplicateAppend = appendLedgerEntry(ledgerPath, row);
    assert.equal(duplicateAppend.status, 'duplicate');
    assert.equal(readFileSync(ledgerPath, 'utf8').trim().split('\n').length, 2);

    const secondRow: LedgerRow = { ...row, summaryHash: digest('different-summary'), note: 'second run' };
    const secondAppend = appendLedgerEntry(ledgerPath, secondRow);
    assert.equal(secondAppend.status, 'appended');
    assert.equal(readLedgerEntries(ledgerPath).length, 2);

    const cliLedgerPath = join(dir, 'cli-ledger.tsv');
    const cliAppend1 = spawnSync(
      process.execPath,
      ['eval/ledger.ts', 'append', '--report', reportPath, '--summary', summaryPath, '--out', cliLedgerPath, '--note', 'cli\trun\n1', '--parent', 'sha0001'],
      { cwd: root, encoding: 'utf8', timeout: 30_000 },
    );
    assert.equal(cliAppend1.status, 0, `stderr: ${cliAppend1.stderr}`);
    assert.equal(JSON.parse(cliAppend1.stdout).status, 'appended');

    const cliAppend2 = spawnSync(
      process.execPath,
      ['eval/ledger.ts', 'append', '--report', reportPath, '--summary', summaryPath, '--out', cliLedgerPath, '--note', 'cli\trun\n1', '--parent', 'sha0001'],
      { cwd: root, encoding: 'utf8', timeout: 30_000 },
    );
    assert.equal(cliAppend2.status, 0, `stderr: ${cliAppend2.stderr}`);
    assert.equal(JSON.parse(cliAppend2.stdout).status, 'duplicate');

    const cliList = spawnSync(
      process.execPath,
      ['eval/ledger.ts', 'list', '--file', cliLedgerPath, '--limit', '10'],
      { cwd: root, encoding: 'utf8', timeout: 30_000 },
    );
    assert.equal(cliList.status, 0, `stderr: ${cliList.stderr}`);
    const listed = JSON.parse(cliList.stdout) as { total: number; rows: LedgerRow[] };
    assert.equal(listed.total, 1);
    assert.equal(listed.rows.length, 1);
    assert.equal(listed.rows[0]!.judgeModel, 'claude-judge-v1');
    assert.equal(listed.rows[0]!.cacheHitRate, '0.4');
    assert.equal(listed.rows[0]!.meanModelCalls, '2');
    assert.equal(listed.rows[0]!.monetaryCost, '0.003');
    assert.equal(listed.rows[0]!.note, 'cli run 1');
    assert.equal(listed.rows[0]!.parentSha, 'sha0001');
  } finally {
    if (prevPricing === undefined) delete process.env.EVAL_MODEL_PRICING_JSON;
    else process.env.EVAL_MODEL_PRICING_JSON = prevPricing;
    rmSync(dir, { recursive: true, force: true });
  }
});
