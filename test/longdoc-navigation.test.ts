import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentAction, type AgentContext, type AnswerModel, type Evidence } from '../src/agent/domain.ts';
import { PROMPT_FORMAT } from '../src/agent/prompt-context.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';

const group = groupScope('101');
const baseNow = 1_800_000_000_000;

function msg(id: number, text: string) {
  return {
    post_type: 'message' as const,
    message_type: 'group' as const,
    self_id: 42,
    user_id: 7,
    group_id: 101,
    message_id: id,
    message: [{ type: 'at' as const, data: { qq: '42' } }, { type: 'text' as const, data: { text } }],
  };
}

test('parallel read_local_source reads distinct docs and slices in one batch while skipping already-covered duplicates without wasting budget', async t => {
  const store = new KnowledgeStore(':memory:');
  t.after(() => store.close());

  for (let i = 1; i <= 3; i++) {
    store.importSource(group, {
      key: `part-${i}`,
      title: `Handbook Part ${i}`,
      kind: 'local',
      visibility: 'public',
      status: 'verified',
      text: `PART_${i}_START ` + `Filler paragraph ${i}. `.repeat(500) + `PART_${i}_END`,
    });
  }

  const batch1Results: Array<Record<string, unknown>> = [];
  const batch2Results: Array<Record<string, unknown>> = [];
  const sent: string[] = [];

  const model: AnswerModel = {
    promptIdentity: PROMPT_FORMAT,
    publicInfo: { provider: 'synthetic', configuredModel: 'nav-parallel-test' },
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step, context) {
      if (step === 1) {
        return {
          kind: 'tool-batch',
          actions: [
            { kind: 'read-local-source', source: 'Handbook Part 1', offset: 0 },
            { kind: 'read-local-source', source: 'Handbook Part 2', offset: 0 },
            { kind: 'read-local-source', source: 'Handbook Part 3', offset: 0 },
          ],
        } satisfies AgentAction;
      }
      if (step === 2) {
        for (const tr of context.toolResults ?? []) {
          batch1Results.push(JSON.parse(tr.feedback.message) as Record<string, unknown>);
        }
        return {
          kind: 'tool-batch',
          actions: [
            { kind: 'read-local-source', source: 'Handbook Part 1', offset: 8000 },
            { kind: 'read-local-source', source: 'Handbook Part 1', offset: 0 },
            { kind: 'read-local-source', source: 'Handbook Part 2', offset: 8000 },
          ],
        } satisfies AgentAction;
      }
      for (const tr of context.toolResults ?? []) {
        batch2Results.push(JSON.parse(tr.feedback.message) as Record<string, unknown>);
      }
      const p1Tail = evidence.find(e => e.text.includes('PART_1_END'));
      const p2Tail = evidence.find(e => e.text.includes('PART_2_END'));
      assert.ok(p1Tail && p2Tail, 'both distinct tail slices should land in evidence');
      return {
        kind: 'answered',
        text: '已并行读取 Part 1、Part 2 与 Part 3 的相关内容。',
        evidenceIds: [p1Tail.id, p2Tail.id],
      };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    groups: new Set([group]),
    selfId: '42',
    transport: { async send(_q, reply) { sent.push(reply); return { kind: 'confirmed', messageId: 'm-par' }; } },
    now: () => baseNow,
  });

  const res = await assistant.handle(msg(1, '总结三个部分'));
  assert.equal(res.kind, 'replied');
  assert.equal(batch1Results.length, 3);
  assert.equal(batch1Results[0]?.status, 'ok');
  assert.equal(batch1Results[0]?.remainingLocalSourceReads, 5);
  assert.equal(batch1Results[1]?.remainingLocalSourceReads, 4);
  assert.equal(batch1Results[2]?.remainingLocalSourceReads, 3);

  assert.equal(batch2Results.length, 3);
  assert.equal(batch2Results[0]?.status, 'ok');
  assert.equal(batch2Results[0]?.remainingLocalSourceReads, 2);
  assert.equal(batch2Results[1]?.status, 'already-covered');
  assert.equal(batch2Results[1]?.remainingLocalSourceReads, 2);
  assert.equal(batch2Results[2]?.status, 'ok');
  assert.equal(batch2Results[2]?.remainingLocalSourceReads, 1);
});

test('enhanced find ranks exact phrases above scattered terms, preserves lead context, advances to unread matches, returns no-match cleanly, and supports chunk ID prefix + non-Markdown focus jumps', async t => {
  const store = new KnowledgeStore(':memory:');
  t.after(() => store.close());

  const docBody = [
    '1. Overview',
    'LEAD_MARKER_A ' + 'Routine alpha text mentioning beta and timeout separately with protocol nearby. '.repeat(25),
    '2. Early Config',
    'Standard padding paragraph. '.repeat(260),
    'EXACT_CONTEXT_LEAD_BEFORE_FIRST',
    'The exact phrase beta protocol timeout applies in FIRST_PHRASE_LOC.',
    'More padding between occurrences. '.repeat(350),
    '3.2 Audio Processing',
    'Audio section body describes cutting and noise reduction steps. '.repeat(80),
    'Second mention of beta protocol timeout applies in SECOND_PHRASE_LOC.',
    'Trailing filler. '.repeat(600),
    '',
    'DISASTER RECOVERY',
    'Recovery target marker RECOVERY_TARGET_77.',
    'Final filler. '.repeat(400),
  ].join('\n');

  const imported = store.importSource(group, {
    key: 'ops-manual',
    title: 'Operations Manual',
    kind: 'local',
    visibility: 'public',
    status: 'verified',
    text: docBody,
  });

  const feedbacks: Array<Record<string, unknown>> = [];
  const stepEvidence: Array<readonly Evidence[]> = [];
  const model: AnswerModel = {
    promptIdentity: PROMPT_FORMAT,
    publicInfo: { provider: 'synthetic', configuredModel: 'nav-find-test' },
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step, context) {
      stepEvidence.push(evidence);
      if (context.feedback?.code === 'tool-result' && context.feedback.message.startsWith('{')) {
        feedbacks.push(JSON.parse(context.feedback.message) as Record<string, unknown>);
      }
      // Step 1: exact phrase find via chunk ID prefix (sourceId:revPrefix)
      if (step === 1) return { kind: 'read-local-source', source: `${imported.sourceId}:deadbeef`, find: 'beta protocol timeout' };
      // Step 2: repeat same find with offset 0 -> auto-advances to SECOND_PHRASE_LOC
      if (step === 2) return { kind: 'read-local-source', source: imported.sourceId, find: 'beta protocol timeout' };
      // Step 3: find with offset past the end -> no-match without wasting budget
      if (step === 3) return { kind: 'read-local-source', source: imported.sourceId, find: 'beta protocol timeout', offset: 28000 };
      // Step 4: focus jump directly to ALL-CAPS non-Markdown heading
      if (step === 4) return { kind: 'read-local-source', source: imported.sourceId, focus: 'DISASTER RECOVERY' };
      // Step 5: focus jump directly to decimal-numbered heading
      if (step === 5) return { kind: 'read-local-source', source: imported.sourceId, focus: '3.2 Audio Processing' };
      const recovery = evidence.find(e => e.text.includes('RECOVERY_TARGET_77'));
      assert.ok(recovery);
      return { kind: 'answered', text: 'RECOVERY_TARGET_77 已确认。', evidenceIds: [recovery.id] };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    groups: new Set([group]),
    selfId: '42',
    transport: { async send() { return { kind: 'confirmed', messageId: 'm-find' }; } },
    now: () => baseNow,
  });

  const res = await assistant.handle(msg(2, '查询超时和容灾恢复参数'));
  assert.equal(res.kind, 'replied');
  assert.equal(feedbacks.length, 5);

  // Step 1: matched exact phrase FIRST_PHRASE_LOC with lead context preserved
  assert.equal(feedbacks[0]?.status, 'ok');
  assert.equal(feedbacks[0]?.focusMatched, true);
  assert.equal(feedbacks[0]?.remainingLocalSourceReads, 5);
  assert.ok(Array.isArray(feedbacks[0]?.unreadRanges) && (feedbacks[0]!.unreadRanges as unknown[]).length >= 1);
  const s1Slice = stepEvidence[1]!.find(e => e.id.startsWith(`${imported.sourceId}:read:`))!;
  assert.ok(s1Slice.text.includes('FIRST_PHRASE_LOC'));
  assert.ok(s1Slice.text.includes('EXACT_CONTEXT_LEAD_BEFORE_FIRST'));

  // Step 2: repeated find advances to SECOND_PHRASE_LOC instead of repeating first slice
  assert.equal(feedbacks[1]?.status, 'ok');
  assert.equal(feedbacks[1]?.remainingLocalSourceReads, 4);
  const s2Matches = feedbacks[1]?.matches as Array<{ inSlice?: boolean }> | undefined;
  assert.ok(s2Matches?.some(m => m.inSlice === true));
  assert.ok(stepEvidence[2]!.some(e => e.text.includes('SECOND_PHRASE_LOC')));

  // Step 3: no-match after offset does NOT decrement remainingLocalSourceReads
  assert.equal(feedbacks[2]?.status, 'no-match');
  assert.equal(feedbacks[2]?.remainingLocalSourceReads, 4);
  assert.ok(Array.isArray(feedbacks[2]?.matches) && (feedbacks[2]!.matches as unknown[]).length >= 1);

  // Step 4: ALL-CAPS heading direct jump
  assert.equal(feedbacks[3]?.status, 'ok');
  assert.equal(feedbacks[3]?.focusMatched, true);
  assert.equal(feedbacks[3]?.remainingLocalSourceReads, 3);
  assert.ok(stepEvidence[4]!.some(e => e.text.includes('RECOVERY_TARGET_77')));

  // Step 5: decimal-numbered heading direct jump
  assert.equal(feedbacks[4]?.status, 'ok');
  assert.equal(feedbacks[4]?.focusMatched, true);
  assert.ok(stepEvidence[5]!.some(e => e.locator.includes('3.2 Audio Processing')));
});

test('sourceMap emits on step 1 for long KBs, omits on step 2 / tiny KBs / large KBs, enforces clearance & DLP, and preserves PromptEpoch', async t => {
  const store = new KnowledgeStore(':memory:');
  t.after(() => store.close());

  store.importSource(group, {
    key: 'priv-long',
    title: '内部保密财务长卷',
    kind: 'local',
    visibility: 'private',
    status: 'verified',
    text: '# 预算总览\n\nSECRET_GIST_TOKEN_99 内部保密财务说明。\n\n' + '内部详细条款。'.repeat(700),
  });
  store.importSource(group, {
    key: 'pub-long',
    title: '公开工程手册',
    kind: 'local',
    visibility: 'public',
    status: 'verified',
    text: '# 架构设计\n\n公开工程体系说明。\n\n' + '公开常规内容。'.repeat(700),
  });

  let webCalls = 0;
  let turnIdx = 0;
  const stepSnapshots: Array<{ turnIdx: number; step: number; baseJson: string; sourceMap: unknown }> = [];

  const model: AnswerModel = {
    promptIdentity: PROMPT_FORMAT,
    publicInfo: { provider: 'synthetic', configuredModel: 'nav-map-test' },
    async answer() { return { kind: 'unknown' }; },
    async act(_q, _e, step, context: AgentContext) {
      const blocks = context.prompt?.blocks.map(b => JSON.parse(b.json) as Record<string, unknown>) ?? [];
      const baseJson = context.prompt?.blocks.find(b => JSON.parse(b.json).kind === 'base')?.json ?? '';
      const control = blocks.findLast(b => b.kind === 'control');
      stepSnapshots.push({ turnIdx, step, baseJson, sourceMap: control?.sourceMap });
      if (turnIdx === 1) {
        if (step === 1) return { kind: 'search', query: 'SECRET_GIST_TOKEN_99' };
        return { kind: 'unknown', text: '无法外发私有内容。' };
      }
      return { kind: 'chat', text: '收到。' };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    groups: new Set([group]),
    selfId: '42',
    supplement: { async retrieve() { webCalls++; return { kind: 'empty' }; } },
    transport: { async send() { return { kind: 'confirmed', messageId: `m-map-${turnIdx}` }; } },
    now: () => baseNow + turnIdx * 1000,
  });

  turnIdx = 1;
  await assistant.handle(msg(1, '查一下内部资料'));
  const map1 = stepSnapshots[0]?.sourceMap as Array<{ sourceId: string; title: string; chars: number; headings?: string[]; gist: string }> | undefined;
  assert.ok(Array.isArray(map1) && map1.length === 2);
  assert.ok(map1.some(e => e.title === '内部保密财务长卷' && e.chars > 3200 && e.headings?.includes('预算总览') && e.gist.includes('SECRET_GIST_TOKEN_99')));
  assert.equal(stepSnapshots[1]?.sourceMap, undefined, 'step 2 must omit turn-static sourceMap');
  assert.equal(webCalls, 0, 'private sourceMap gist must be blocked from leaking into public_search');

  // Import a 3rd doc mid-conversation: PromptEpoch base prefix must remain unchanged
  store.importSource(group, {
    key: 'pub-extra',
    title: '新增公开手册',
    kind: 'local',
    visibility: 'public',
    status: 'verified',
    text: '# 附录\n\n补充说明。',
  });
  turnIdx = 2;
  await assistant.handle(msg(2, '你好'));
  const t2Step1 = stepSnapshots.find(s => s.turnIdx === 2 && s.step === 1)!;
  assert.equal(t2Step1.baseJson, stepSnapshots[0]!.baseJson);
  assert.equal((t2Step1.sourceMap as unknown[]).length, 3);

  // Public clearance hides private sourceMap entries
  let pubMap: unknown;
  const pubAssistant = new Assistant({
    store,
    model: {
      promptIdentity: PROMPT_FORMAT,
      async answer() { return { kind: 'unknown' }; },
      async act(_q, _e, _s, context) {
        const blocks = context.prompt?.blocks.map(b => JSON.parse(b.json) as Record<string, unknown>) ?? [];
        pubMap = blocks.findLast(b => b.kind === 'control')?.sourceMap;
        return { kind: 'chat', text: 'ok' };
      },
    },
    groups: new Set([group]),
    selfId: '42',
    access: { channelClearance: 'public' },
    transport: { async send() { return { kind: 'confirmed', messageId: 'm-pub-map' }; } },
    now: () => baseNow + 5000,
  });
  await pubAssistant.handle(msg(3, '公开地图'));
  assert.ok(Array.isArray(pubMap) && (pubMap as Array<{ title: string }>).every(e => e.title !== '内部保密财务长卷'));

  // Tiny KB omits sourceMap
  const tinyStore = new KnowledgeStore(':memory:');
  t.after(() => tinyStore.close());
  tinyStore.importSource(group, { key: 'tiny', title: '短文档', kind: 'local', visibility: 'public', status: 'verified', text: '很短的说明。' });
  let tinyMap: unknown = 'UNSET';
  const tinyAssistant = new Assistant({
    store: tinyStore,
    model: {
      promptIdentity: PROMPT_FORMAT,
      async answer() { return { kind: 'unknown' }; },
      async act(_q, _e, _s, context) {
        const blocks = context.prompt?.blocks.map(b => JSON.parse(b.json) as Record<string, unknown>) ?? [];
        tinyMap = blocks.findLast(b => b.kind === 'control')?.sourceMap;
        return { kind: 'chat', text: 'ok' };
      },
    },
    groups: new Set([group]),
    selfId: '42',
    transport: { async send() { return { kind: 'confirmed', messageId: 'm-tiny' }; } },
    now: () => baseNow,
  });
  await tinyAssistant.handle(msg(4, '短库'));
  assert.equal(tinyMap, undefined);

  // Large KB (> 20 sources) omits sourceMap
  const largeStore = new KnowledgeStore(':memory:');
  t.after(() => largeStore.close());
  for (let i = 1; i <= 21; i++) {
    largeStore.importSource(group, {
      key: `bulk-${i}`,
      title: `Bulk Doc ${i}`,
      kind: 'local',
      visibility: 'public',
      status: 'verified',
      text: `Bulk body ${i}. `.repeat(300),
    });
  }
  let largeMap: unknown = 'UNSET';
  const largeAssistant = new Assistant({
    store: largeStore,
    model: {
      promptIdentity: PROMPT_FORMAT,
      async answer() { return { kind: 'unknown' }; },
      async act(_q, _e, _s, context) {
        const blocks = context.prompt?.blocks.map(b => JSON.parse(b.json) as Record<string, unknown>) ?? [];
        largeMap = blocks.findLast(b => b.kind === 'control')?.sourceMap;
        return { kind: 'chat', text: 'ok' };
      },
    },
    groups: new Set([group]),
    selfId: '42',
    transport: { async send() { return { kind: 'confirmed', messageId: 'm-large' }; } },
    now: () => baseNow,
  });
  await largeAssistant.handle(msg(5, '大库'));
  assert.equal(largeMap, undefined);
});

test('local_search emits docOutlines for incomplete long docs, and unstructured single-line docs get synthetic section summary index', async t => {
  const store = new KnowledgeStore(':memory:');
  t.after(() => store.close());

  const longSingleLine = 'ALPHA_NEWS_START Breaking report sentence one. ' + 'Continuous news coverage without headings. '.repeat(260) + 'TAIL_MARKER_Z.';
  const imported = store.importSource(group, {
    key: 'flat-news',
    title: 'Flat News Dump',
    kind: 'local',
    visibility: 'public',
    status: 'verified',
    text: longSingleLine,
  });

  const feedbacks: Array<Record<string, unknown>> = [];
  const model: AnswerModel = {
    promptIdentity: PROMPT_FORMAT,
    publicInfo: { provider: 'synthetic', configuredModel: 'nav-outline-test' },
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step, context) {
      if (context.feedback?.code === 'tool-result' && context.feedback.message.startsWith('{')) {
        feedbacks.push(JSON.parse(context.feedback.message) as Record<string, unknown>);
      }
      if (step === 1) return { kind: 'local-search', query: 'ALPHA_NEWS_START' };
      if (step === 2) return { kind: 'read-local-source', source: imported.sourceId, offset: 0 };
      const hit = evidence[0]!;
      return { kind: 'answered', text: '已核对长新闻文档结构。', evidenceIds: [hit.id] };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    groups: new Set([group]),
    selfId: '42',
    transport: { async send() { return { kind: 'confirmed', messageId: 'm-outline' }; } },
    now: () => baseNow,
  });

  const res = await assistant.handle(msg(6, '查看新闻报道结构'));
  assert.equal(res.kind, 'replied');
  assert.equal(feedbacks.length, 2);

  const outlines = feedbacks[0]?.docOutlines as Array<{ sourceId: string; title: string; chars: number; sections: Array<{ title: string; offset: number }> }> | undefined;
  assert.ok(Array.isArray(outlines) && outlines.length === 1);
  assert.equal(outlines[0]?.sourceId, imported.sourceId);
  assert.ok((outlines[0]?.sections.length ?? 0) >= 2);
  assert.match(outlines[0]!.sections[0]!.title, /^\[\d{1,3}%\] /u);

  const sections = feedbacks[1]?.sections as Array<{ title: string; offset: number; chars: number; summary: string }> | undefined;
  assert.ok(Array.isArray(sections) && sections.length >= 2);
  assert.ok(sections[0]!.chars > 0);
  assert.equal(typeof sections[0]!.summary, 'string');
  assert.ok(sections[0]!.summary.length > 0);
  assert.ok(Array.isArray(feedbacks[1]?.unreadRanges) && (feedbacks[1]!.unreadRanges as unknown[]).length >= 1);
});

test('structural headings reject relative timestamps and IP stamps, and output-limit invalid action emits truncation-recovery feedback', async t => {
  const store = new KnowledgeStore(':memory:');
  t.after(() => store.close());

  const noisyDoc = [
    '3 days ago',
    'Opening news report sentence without a markdown heading.',
    '22 hrs ago',
    '59.78.54.123 on Tue, 01 Nov 2022',
    '2.1 Actual Section Heading',
    'Body paragraph with real content. '.repeat(260),
    '3.2 Another Section',
    'More body text. '.repeat(200),
  ].join('\n');
  const imported = store.importSource(group, {
    key: 'noisy-doc',
    title: 'Noisy News And Legal Paper',
    kind: 'local',
    visibility: 'public',
    status: 'verified',
    text: noisyDoc,
  });

  const feedbacks: string[] = [];
  let sourceMapHeadings: string[] = [];
  let readSections: Array<{ title: string }> = [];
  const model: AnswerModel = {
    promptIdentity: PROMPT_FORMAT,
    publicInfo: { provider: 'synthetic', configuredModel: 'nav-regress-test' },
    async answer() { return { kind: 'unknown' }; },
    async act(_q, _e, step, context) {
      if (step === 1) {
        const map = context.sourceMap as Array<{ sourceId: string; headings?: string[] }> | undefined;
        sourceMapHeadings = map?.find(e => e.sourceId === imported.sourceId)?.headings ?? [];
        return { kind: 'invalid', failure: { kind: 'format', code: 'output-limit' } };
      }
      if (context.feedback?.message) feedbacks.push(context.feedback.message);
      if (step === 2) {
        return { kind: 'read-local-source', source: imported.sourceId, offset: 0 };
      }
      if (context.feedback?.message.startsWith('{')) {
        const parsed = JSON.parse(context.feedback.message) as { sections?: Array<{ title: string }> };
        readSections = parsed.sections ?? [];
      }
      return { kind: 'chat', text: 'done' };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    groups: new Set([group]),
    selfId: '42',
    transport: { async send() { return { kind: 'confirmed', messageId: 'm-reg' }; } },
    now: () => baseNow,
  });

  await assistant.handle(msg(7, '检查标题过滤与截断反馈'));
  assert.ok(sourceMapHeadings.includes('2.1 Actual Section Heading'));
  assert.ok(!sourceMapHeadings.some(h => h === '3 days ago' || h === '22 hrs ago' || h.startsWith('59.78.54.123')));
  assert.ok(readSections.some(s => s.title === '2.1 Actual Section Heading'));
  assert.ok(!readSections.some(s => s.title === '3 days ago' || s.title === '22 hrs ago' || s.title.startsWith('59.78.54.123')));
  assert.ok(feedbacks[0]?.includes('被截断') && feedbacks[0]?.includes('压缩推理'));
  assert.ok(!feedbacks[0]?.includes('按工具 schema 修正参数'));
});

test('repeated and paged ALL-CAPS PDF running headers are filtered from sourceMap and sections while real headings remain', async t => {
  const store = new KnowledgeStore(':memory:');
  t.after(() => store.close());

  const pdfText = [
    'JOURNAL OF LAW',
    '',
    'I. INTRODUCTION',
    'Opening paragraph of the legal paper. '.repeat(80),
    '',
    '286 HANSPETER NEUHOLD',
    'Middle page text content. '.repeat(80),
    '',
    'PERMANENT NEUTRALITY AND NON-ALIGNMENT 287',
    'More legal discussion text. '.repeat(80),
    '',
    'JOURNAL OF LAW',
    '',
    'DISASTER RECOVERY',
    'Real ALL-CAPS section body. '.repeat(80),
    '',
    'PERMANENT NEUTRALITY AND NON-ALIGNMENT 289',
    '',
    'PART 1',
    'Final section body. '.repeat(60),
  ].join('\n');
  const single = store.importSource(group, {
    key: 'pdf-paper',
    title: 'PDF Paper',
    kind: 'local',
    visibility: 'public',
    status: 'verified',
    text: pdfText,
  });

  let singleHeadings: string[] = [];
  let singleSections: Array<{ title: string }> = [];
  const singleAssistant = new Assistant({
    store,
    model: {
      promptIdentity: PROMPT_FORMAT,
      publicInfo: { provider: 'synthetic', configuredModel: 'pdf-hdr-test' },
      async answer() { return { kind: 'unknown' }; },
      async act(_q, _e, step, context) {
        if (step === 1) {
          const map = context.sourceMap as Array<{ sourceId: string; headings?: string[] }> | undefined;
          singleHeadings = map?.find(e => e.sourceId === single.sourceId)?.headings ?? [];
          return { kind: 'read-local-source', source: single.sourceId, offset: 0 };
        }
        const fb = JSON.parse(context.feedback?.message ?? '{}') as { sections?: Array<{ title: string }> };
        singleSections = fb.sections ?? [];
        return { kind: 'chat', text: 'ok' };
      },
    },
    groups: new Set([group]),
    selfId: '42',
    transport: { async send() { return { kind: 'confirmed', messageId: 'm-pdf-1' }; } },
    now: () => baseNow,
  });
  await singleAssistant.handle(msg(8, '检查 PDF 页眉过滤'));
  assert.ok(singleHeadings.includes('I. INTRODUCTION'));
  for (const noisy of ['286 HANSPETER NEUHOLD', 'PERMANENT NEUTRALITY AND NON-ALIGNMENT 287', 'PERMANENT NEUTRALITY AND NON-ALIGNMENT 289', 'JOURNAL OF LAW']) {
    assert.ok(!singleHeadings.includes(noisy), `sourceMap should exclude ${noisy}`);
    assert.ok(!singleSections.some(s => s.title === noisy), `sections should exclude ${noisy}`);
  }
  assert.ok(singleSections.some(s => s.title === 'I. INTRODUCTION'));
  assert.ok(singleSections.some(s => s.title === 'DISASTER RECOVERY'));
  assert.ok(singleSections.some(s => s.title === 'PART 1'));

  // Multi-part KB: shared ALL-CAPS running header appearing across >= 3 parts is dropped from sourceMap
  const multiStore = new KnowledgeStore(':memory:');
  t.after(() => multiStore.close());
  for (let i = 1; i <= 4; i++) {
    multiStore.importSource(group, {
      key: `part-${i}`,
      title: `Annual Report Part ${i}`,
      kind: 'local',
      visibility: 'public',
      status: 'verified',
      text: [
        'ANNUAL REPORT HEADER',
        '',
        `I. SECTION ${i}`,
        `Report content for part ${i}. `.repeat(140),
      ].join('\n'),
    });
  }
  let multiMap: readonly { title: string; headings?: readonly string[] }[] = [];
  const multiAssistant = new Assistant({
    store: multiStore,
    model: {
      promptIdentity: PROMPT_FORMAT,
      publicInfo: { provider: 'synthetic', configuredModel: 'pdf-hdr-multi' },
      async answer() { return { kind: 'unknown' }; },
      async act(_q, _e, _s, context) {
        multiMap = context.sourceMap ?? [];
        return { kind: 'chat', text: 'ok' };
      },
    },
    groups: new Set([group]),
    selfId: '42',
    transport: { async send() { return { kind: 'confirmed', messageId: 'm-pdf-2' }; } },
    now: () => baseNow,
  });
  await multiAssistant.handle(msg(9, '检查跨分片页眉过滤'));
  assert.equal(multiMap.length, 4);
  for (let i = 1; i <= 4; i++) {
    const entry = multiMap.find(e => e.title === `Annual Report Part ${i}`)!;
    assert.ok(!entry.headings?.includes('ANNUAL REPORT HEADER'));
    assert.ok(entry.headings?.includes(`I. SECTION ${i}`));
  }
});
