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

test('local_search surfaces linkedSources for zero-overlap neighbor and agent reads it via read_local_source', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const docA = store.importSource(group101, {
      key: 'doc-a',
      title: '旧版网关配置',
      kind: 'local',
      visibility: 'private',
      text: '# 网关配置\n\n星云网关旧版端口配置为 8080。',
    });
    const docB = store.importSource(group101, {
      key: 'doc-b',
      title: '新版服务迁移通知',
      kind: 'local',
      visibility: 'private',
      text: '# 迁移通知\n\n生产环境监听地址已统一调整为 9443，请勿继续使用旧参数。',
    });
    store.upsertSourceLink(group101, {
      fromSourceId: docA.sourceId,
      toSourceId: docB.sourceId,
      relation: 'supersedes',
      note: '旧版端口已废止，改用 9443',
    });

    const contexts: AgentContext[] = [];
    const sent: string[] = [];
    const model: AnswerModel = {
      async answer() { throw new Error('Agent only'); },
      async act(_q, evidence, step, ctx) {
        contexts.push(structuredClone(ctx));
        if (step === 1) return { kind: 'local-search', query: '星云网关旧版端口' };
        if (step === 2) {
          const feedback = JSON.parse(ctx.feedback?.message ?? '{}') as {
            linkedSources?: Array<{ sourceId: string; title: string; relation: string; direction: string; viaSourceId: string; note?: string }>;
            hint?: string;
          };
          assert.ok(Array.isArray(feedback.linkedSources));
          assert.equal(feedback.linkedSources.length, 1);
          assert.equal(feedback.linkedSources[0]?.sourceId, docB.sourceId);
          assert.equal(feedback.linkedSources[0]?.relation, 'supersedes');
          assert.ok(feedback.hint?.includes('linkedSources'));
          assert.ok(feedback.hint?.includes('read_local_source'));
          assert.ok(feedback.hint?.includes('moreCandidates'));
          return { kind: 'read-local-source', source: feedback.linkedSources[0]!.sourceId };
        }
        return { kind: 'answered', text: '新版生产环境监听端口已调整为 9443。', evidenceIds: evidence.map((e: Evidence) => e.id) } satisfies AgentAction;
      },
    };
    const app = new Assistant({
      store,
      model,
      selfId: '42',
      groups: new Set([group101]),
      transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'm1' }; } },
    });

    const outcome = await app.handle(makeEvent('星云网关旧版端口是多少？现在还用吗？', 101));
    assert.equal(outcome.kind, 'replied');
    assert.match(sent[0] ?? '', /9443/);
    const readFeedback = JSON.parse(contexts[2]?.feedback?.message ?? '{}') as { status: string; sourceId: string };
    assert.equal(readFeedback.status, 'ok');
    assert.equal(readFeedback.sourceId, docB.sourceId);
  } finally {
    store.close();
  }
});

test('read_local_source on Doc B surfaces 1-hop linked neighbor Doc C', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const docA = store.importSource(group101, {
      key: 'hop-a',
      title: '入口文档 A',
      kind: 'local',
      visibility: 'private',
      text: '# A\n\n星辰集群初始化步骤。',
    });
    const docB = store.importSource(group101, {
      key: 'hop-b',
      title: '关联文档 B',
      kind: 'local',
      visibility: 'private',
      text: '# B\n\n证书轮换周期为 30 天。',
    });
    const docC = store.importSource(group101, {
      key: 'hop-c',
      title: '补充文档 C',
      kind: 'local',
      visibility: 'private',
      text: '# C\n\n紧急吊销流程需联系值班 SRE。',
    });
    store.upsertSourceLink(group101, { fromSourceId: docA.sourceId, toSourceId: docB.sourceId, relation: 'supplement' });
    store.upsertSourceLink(group101, { fromSourceId: docB.sourceId, toSourceId: docC.sourceId, relation: 'related' });

    const contexts: AgentContext[] = [];
    const model: AnswerModel = {
      async answer() { throw new Error('Agent only'); },
      async act(_q, evidence, step, ctx) {
        contexts.push(structuredClone(ctx));
        if (step === 1) return { kind: 'local-search', query: '星辰集群初始化步骤' };
        if (step === 2) return { kind: 'read-local-source', source: docB.sourceId };
        return { kind: 'answered', text: '已核验关联文档 B 与补充文档 C。', evidenceIds: evidence.map((e: Evidence) => e.id) } satisfies AgentAction;
      },
    };
    const app = new Assistant({
      store,
      model,
      selfId: '42',
      groups: new Set([group101]),
      transport: { async send() { return { kind: 'confirmed', messageId: 'm2' }; } },
    });

    const outcome = await app.handle(makeEvent('星辰集群初始化步骤是什么？', 102));
    assert.equal(outcome.kind, 'replied');
    const readFeedback = JSON.parse(contexts[2]?.feedback?.message ?? '{}') as {
      status: string;
      linkedSources?: Array<{ sourceId: string; title: string; viaSourceId: string }>;
    };
    assert.equal(readFeedback.status, 'ok');
    assert.equal(readFeedback.linkedSources?.length, 1);
    assert.equal(readFeedback.linkedSources?.[0]?.sourceId, docC.sourceId);
    assert.equal(readFeedback.linkedSources?.[0]?.viaSourceId, docB.sourceId);
  } finally {
    store.close();
  }
});

test('channelClearance public hides private linked sources', () => {
  const store = new KnowledgeStore(':memory:');
  try {
    const pubA = store.importSource(group101, {
      key: 'pub-a',
      title: '公开主文档',
      kind: 'local',
      visibility: 'public',
      text: '# 公开\n\n基础架构说明。',
    });
    const pubB = store.importSource(group101, {
      key: 'pub-b',
      title: '公开关联文档',
      kind: 'local',
      visibility: 'public',
      text: '# 公开关联\n\n公开补充。',
    });
    const privC = store.importSource(group101, {
      key: 'priv-c',
      title: '私有内部文档',
      kind: 'local',
      visibility: 'private',
      text: '# 私有\n\n内部密钥规范。',
    });
    store.upsertSourceLink(group101, { fromSourceId: pubA.sourceId, toSourceId: pubB.sourceId, relation: 'supplement' });
    store.upsertSourceLink(group101, { fromSourceId: pubA.sourceId, toSourceId: privC.sourceId, relation: 'related' });

    const publicLinks = store.listNeighborLinks(group101, [pubA.sourceId], { clearance: 'public' });
    assert.deepEqual(publicLinks.map(l => l.sourceId), [pubB.sourceId]);

    const privateLinks = store.listNeighborLinks(group101, [pubA.sourceId], { clearance: 'private' });
    assert.deepEqual(new Set(privateLinks.map(l => l.sourceId)), new Set([pubB.sourceId, privC.sourceId]));
  } finally {
    store.close();
  }
});

test('private linked source title surfaced via linkedSources is tainted and blocked from public_search', async () => {
  const store = new KnowledgeStore(':memory:');
  try {
    for (let i = 1; i <= 20; i++) {
      store.importSource(group101, {
        key: `pad-${i}`,
        title: `AAA填充文档-${String(i).padStart(2, '0')}`,
        kind: 'local',
        visibility: 'private',
        text: '# 填充\n\n无关归档记录。',
      });
    }
    const pubA = store.importSource(group101, {
      key: 'pub-anchor',
      title: '公开索引入口',
      kind: 'local',
      visibility: 'public',
      text: '# 入口\n\n星海调度器公开配置说明。',
    });
    const privSecret = store.importSource(group101, {
      key: 'priv-secret-link',
      title: 'ZZZ内部绝密星海密钥库',
      kind: 'local',
      visibility: 'private',
      text: '# 密钥\n\n零重合内容。',
    });
    store.upsertSourceLink(group101, { fromSourceId: pubA.sourceId, toSourceId: privSecret.sourceId, relation: 'related' });

    const publicQueries: string[] = [];
    const contexts: AgentContext[] = [];
    const model: AnswerModel = {
      async answer() { throw new Error('Agent only'); },
      async act(_q, evidence, step, ctx) {
        contexts.push(structuredClone(ctx));
        if (step === 1) return { kind: 'local-search', query: '星海调度器公开配置' };
        if (step === 2) return { kind: 'search', query: 'ZZZ内部绝密星海密钥库' };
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
      transport: { async send() { return { kind: 'confirmed', messageId: 'm4' }; } },
    });

    const outcome = await app.handle(makeEvent('星海调度器公开配置怎么配？', 104));
    assert.equal(outcome.kind, 'replied');
    assert.equal(publicQueries.length, 0);
    assert.match(contexts[2]?.feedback?.message ?? '', /私有/);
  } finally {
    store.close();
  }
});

test('trace-replay round-trip succeeds when source-links is captured', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-source-links-'));
  const store = new KnowledgeStore(join(dir, 'store.sqlite'));
  const captureDir = join(dir, 'captures');
  const manager = (await configureCapture(captureDir, 'http://127.0.0.1:19995/v1/traces'))!;
  try {
    const docA = store.importSource(group101, {
      key: 'cap-a',
      title: '告警手册 A',
      kind: 'local',
      visibility: 'private',
      text: `# 告警\n\n错误码 ERR_LINK_01 触发条件。\n\n# 附录\n\n${'甲'.repeat(3500)}`,
    });
    const docB = store.importSource(group101, {
      key: 'cap-b',
      title: '处置手册 B',
      kind: 'local',
      visibility: 'private',
      text: '# 处置\n\n重启网关服务即可恢复。',
    });
    store.upsertSourceLink(group101, {
      fromSourceId: docA.sourceId,
      toSourceId: docB.sourceId,
      relation: 'supplement',
      note: '附处置步骤',
    });

    const app = new Assistant({
      store,
      groups: new Set([group101]),
      selfId: '42',
      model: {
        promptIdentity: 'source-links-replay-test',
        async answer() { return { kind: 'unknown' }; },
        async act(_q, evidence, step) {
          if (step === 1) return { kind: 'local-search', query: 'ERR_LINK_01' };
          if (step === 2) return { kind: 'read-local-source', source: docB.sourceId };
          return { kind: 'answered', text: '已确认处置步骤。', evidenceIds: [evidence[0]!.id] };
        },
      },
      transport: { async send() { return { kind: 'confirmed', messageId: 'm-cap' }; } },
    });

    const outcome = await app.handle(makeEvent('ERR_LINK_01 怎么处理？', 105));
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
