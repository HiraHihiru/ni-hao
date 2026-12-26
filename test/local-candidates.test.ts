import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentAction, type AgentContext, type AnswerModel, type Evidence } from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { replayCapture } from '../src/ops/captured-replay.ts';
import { configureCapture } from '../src/ops/turn-capture.ts';

const group101 = groupScope('101');
const group102 = groupScope('102');

function makeEvent(text: string, messageId: number, groupId = 101) {
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    user_id: 7,
    message_id: messageId,
    group_id: groupId,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }],
  };
}

test('local_search surfaces rank 5..12 distinct moreCandidates readable via read_local_source', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    // Seed 14 unrelated padding docs + 7 matching docs so sourceCatalog.total = 21 (>= moreCandidatesMinSources)
    for (let i = 1; i <= 14; i++) {
      store.importSource(group101, {
        key: `pad-${i}`,
        title: `无关归档-${String(i).padStart(2, '0')}`,
        kind: 'local',
        visibility: 'private',
        text: '# 归档\n\n历史会议纪要备份。',
      });
    }
    for (let i = 1; i <= 7; i++) {
      store.importSource(group101, {
        key: `doc-${i}`,
        title: `部署清单-${String(i).padStart(2, '0')}`,
        kind: 'local',
        visibility: 'private',
        text: `# 第${i}章\n\n部署校验关键参数 ALPHA_CONFIG_${i} 与通用说明。`,
      });
    }

    const contexts: AgentContext[] = [];
    let targetSourceId = '';
    const model: AnswerModel = {
      async answer() { throw new Error('Agent only'); },
      async act(_q, evidence, step, ctx) {
        contexts.push(structuredClone(ctx));
        if (step === 1) return { kind: 'local-search', query: '部署校验关键参数' };
        if (step === 2) {
          const feedback = JSON.parse(ctx.feedback?.message ?? '{}') as {
            moreCandidates?: Array<{ sourceId: string; title: string; heading: string; snippet: string }>;
          };
          assert(Array.isArray(feedback.moreCandidates));
          assert.equal(feedback.moreCandidates.length, 3);
          targetSourceId = feedback.moreCandidates[0]!.sourceId;
          return { kind: 'read-local-source', source: targetSourceId };
        }
        return { kind: 'answered', text: '已核对候选文档。', evidenceIds: evidence.map((e: Evidence) => e.id) } satisfies AgentAction;
      },
    };
    const app = new Assistant({
      store,
      model,
      selfId: '42',
      groups: new Set([group101]),
      transport: { async send() { return { kind: 'confirmed', messageId: 'm1' }; } },
    });

    const outcome = await app.handle(makeEvent('部署校验关键参数有哪些？', 101));
    assert.equal(outcome.kind, 'replied');
    const searchFeedback = JSON.parse(contexts[1]?.feedback?.message ?? '{}') as {
      matched: number;
      hint?: string;
      moreCandidates?: Array<{ sourceId: string; title: string; heading: string; snippet: string }>;
    };
    assert.equal(searchFeedback.matched, 4);
    assert.equal(searchFeedback.moreCandidates?.length, 3);
    assert.ok(searchFeedback.hint);
    assert.ok(!searchFeedback.hint.includes('无需再调 read_local_source'));
    assert.ok(searchFeedback.hint.includes('read_local_source'));
    assert.ok(searchFeedback.hint.includes('moreCandidates'));
    for (const candidate of searchFeedback.moreCandidates!) {
      assert(candidate.sourceId.length > 0);
      assert(candidate.snippet.length <= 80);
      assert(!candidate.snippet.includes('\n'));
    }
    const readFeedback = JSON.parse(contexts[2]?.feedback?.message ?? '{}') as { status: string; sourceId: string };
    assert.equal(readFeedback.status, 'ok');
    assert.equal(readFeedback.sourceId, targetSourceId);
  } finally {
    store.close();
  }
});

test('local_search omits moreCandidates when sourceCatalog is within full catalog limit (<= 20)', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    for (let i = 1; i <= 7; i++) {
      store.importSource(group101, {
        key: `small-doc-${i}`,
        title: `小库清单-${String(i).padStart(2, '0')}`,
        kind: 'local',
        visibility: 'private',
        text: `# 第${i}章\n\n小库校验参数 BETA_CONFIG_${i} 说明。`,
      });
    }

    const contexts: AgentContext[] = [];
    const model: AnswerModel = {
      async answer() { throw new Error('Agent only'); },
      async act(_q, evidence, step, ctx) {
        contexts.push(structuredClone(ctx));
        if (step === 1) return { kind: 'local-search', query: '小库校验参数' };
        return { kind: 'answered', text: '已依据小库命中作答。', evidenceIds: evidence.map((e: Evidence) => e.id) } satisfies AgentAction;
      },
    };
    const app = new Assistant({
      store,
      model,
      selfId: '42',
      groups: new Set([group101]),
      transport: { async send() { return { kind: 'confirmed', messageId: 'm-small' }; } },
    });

    const outcome = await app.handle(makeEvent('小库校验参数有哪些？', 104));
    assert.equal(outcome.kind, 'replied');
    const searchFeedback = JSON.parse(contexts[1]?.feedback?.message ?? '{}') as {
      matched: number;
      hint?: string;
      moreCandidates?: unknown;
    };
    assert.equal(searchFeedback.matched, 4);
    assert.equal(searchFeedback.moreCandidates, undefined);
    assert.equal(searchFeedback.hint, '已返回命中文档完整正文，无需再调 read_local_source。');
  } finally {
    store.close();
  }
});

test('channelClearance public hides private candidates and draft/rejected sources, and isolates groups', () => {
  const store = new KnowledgeStore(':memory:');
  try {
    store.importSource(group101, {
      key: 'pub-verified',
      title: '公开文档',
      kind: 'local',
      visibility: 'public',
      status: 'verified',
      text: '# 公开\n\n星云网关配置标准。',
    });
    store.importSource(group101, {
      key: 'priv-verified',
      title: '私有文档',
      kind: 'local',
      visibility: 'private',
      status: 'verified',
      text: '# 私有\n\n星云网关配置内部密钥。',
    });
    store.importSource(group101, {
      key: 'pub-draft',
      title: '草稿文档',
      kind: 'local',
      visibility: 'public',
      status: 'draft',
      text: '# 草稿\n\n星云网关配置草稿。',
    });
    store.importSource(group101, {
      key: 'pub-rejected',
      title: '驳回文档',
      kind: 'local',
      visibility: 'public',
      status: 'rejected',
      text: '# 驳回\n\n星云网关配置驳回。',
    });
    store.importSource(group102, {
      key: 'other-group-pub',
      title: '他群公开文档',
      kind: 'local',
      visibility: 'public',
      status: 'verified',
      text: '# 他群\n\n星云网关配置跨群内容。',
    });

    const publicHits = store.retrieveCandidatePreviews(group101, '星云网关配置', { clearance: 'public' });
    assert.deepEqual(publicHits.map(item => item.title), ['公开文档']);

    const privateHits = store.retrieveCandidatePreviews(group101, '星云网关配置', { clearance: 'private' });
    assert.deepEqual(new Set(privateHits.map(item => item.title)), new Set(['公开文档', '私有文档']));
    assert(!privateHits.some(item => item.title === '他群公开文档'));
  } finally {
    store.close();
  }
});

test('private candidate titles surfaced in moreCandidates are tainted and blocked from public_search', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    // Seed 20 private docs with lexicographically earlier titles so the 21st private doc is outside initial privateCatalogTitles(LIMIT 20)
    for (let i = 1; i <= 20; i++) {
      store.importSource(group101, {
        key: `pad-${i}`,
        title: `AAA填充手册-${String(i).padStart(2, '0')}`,
        kind: 'local',
        visibility: 'private',
        text: '# 填充\n\n无关归档记录。',
      });
    }
    // 4 public docs + 1 private doc matching '量子路由参数' so the private doc lands in moreCandidates
    for (let i = 1; i <= 4; i++) {
      store.importSource(group101, {
        key: `pub-route-${i}`,
        title: `公开路由指南-${i}`,
        kind: 'local',
        visibility: 'public',
        text: `# 路由${i}\n\n量子路由参数公开说明 ${'甲'.repeat(80)}`,
      });
    }
    store.importSource(group101, {
      key: 'priv-route-secret',
      title: 'ZZZ内部绝密量子拓扑',
      kind: 'local',
      visibility: 'private',
      text: '# 内部\n\n量子路由参数。',
    });

    const publicQueries: string[] = [];
    const contexts: AgentContext[] = [];
    const model: AnswerModel = {
      async answer() { throw new Error('Agent only'); },
      async act(_q, evidence, step, ctx) {
        contexts.push(structuredClone(ctx));
        if (step === 1) return { kind: 'local-search', query: '量子路由参数' };
        if (step === 2) return { kind: 'search', query: 'ZZZ内部绝密量子拓扑' };
        return { kind: 'answered', text: '已按公开资料作答。', evidenceIds: evidence.map((e: Evidence) => e.id) } satisfies AgentAction;
      },
    };
    const app = new Assistant({
      store,
      model,
      selfId: '42',
      groups: new Set([group101]),
      supplement: {
        async retrieve(_q, proposedQuery) {
          if (proposedQuery) publicQueries.push(proposedQuery);
          return { kind: 'empty' };
        },
      },
      transport: { async send() { return { kind: 'confirmed', messageId: 'm2' }; } },
    });

    const outcome = await app.handle(makeEvent('量子路由参数怎么配？', 102));
    assert.equal(outcome.kind, 'replied');
    assert.equal(publicQueries.length, 0);
    assert.match(contexts[2]?.feedback?.message ?? '', /私有/);
  } finally {
    store.close();
  }
});

test('trace-replay round-trip succeeds when local-candidates is captured', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-local-cand-'));
  const store = new KnowledgeStore(join(dir, 'store.sqlite'));
  const captureDir = join(dir, 'captures');
  const manager = (await configureCapture(captureDir, 'http://127.0.0.1:19996/v1/traces'))!;
  try {
    // Seed 16 unrelated padding docs + 6 matching docs so sourceCatalog.total = 22 (>= moreCandidatesMinSources)
    for (let i = 1; i <= 16; i++) {
      store.importSource(group101, {
        key: `cap-pad-${i}`,
        title: `无关回放归档-${String(i).padStart(2, '0')}`,
        kind: 'local',
        visibility: 'private',
        text: '# 归档\n\n无关历史记录。',
      });
    }
    for (let i = 1; i <= 6; i++) {
      store.importSource(group101, {
        key: `cap-${i}`,
        title: `故障手册-${i}`,
        kind: 'local',
        visibility: 'private',
        text: `# 章节${i}\n\n回放校验标记 REPLAY_CAND_${i} 故障排查。\n\n# 附录${i}\n\n${'甲'.repeat(3500)}`,
      });
    }
    const app = new Assistant({
      store,
      groups: new Set([group101]),
      selfId: '42',
      model: {
        promptIdentity: 'local-candidates-replay-test',
        async answer() { return { kind: 'unknown' }; },
        async act(_q, evidence, step) {
          if (step === 1) return { kind: 'local-search', query: '故障排查' };
          return { kind: 'answered', text: '已确认故障手册。', evidenceIds: [evidence[0]!.id] };
        },
      },
      transport: { async send() { return { kind: 'confirmed', messageId: 'm-cap' }; } },
    });

    const outcome = await app.handle(makeEvent('故障排查怎么看？', 103));
    assert.equal(outcome.kind, 'replied');
    const files = readdirSync(captureDir).filter(name => name.endsWith('.json'));
    assert.equal(files.length, 1);
    const replay = await replayCapture(join(captureDir, files[0]!));
    assert.equal(replay.status, 'matched');
  } finally {
    await manager.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('listUntaggedVerifiedSources returns verified local sources with untagged chunks', () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const s1 = store.importSource(group101, { key: 'u1', title: '未打标文档', kind: 'local', visibility: 'private', status: 'verified', text: '# A\n\n内容一' });
    const s2 = store.importSource(group101, { key: 'u2', title: '已打标文档', kind: 'local', visibility: 'public', status: 'verified', text: '# B\n\n内容二' });
    store.importSource(group101, { key: 'u3', title: '草稿未打标', kind: 'local', visibility: 'private', status: 'draft', text: '# C\n\n内容三' });
    store.importSource(group101, { key: 'u4', title: '网页来源', kind: 'web', url: 'https://example.org/doc', text: '# D\n\n内容四' });
    store.enrichSourceTags(group101, s2.sourceId, ['标签1']);

    const untagged = store.listUntaggedVerifiedSources(group101);
    assert.deepEqual(untagged.map(item => item.sourceId), [s1.sourceId]);
    assert.equal(untagged[0]?.title, '未打标文档');
    assert.equal(untagged[0]?.visibility, 'private');
  } finally {
    store.close();
  }
});
