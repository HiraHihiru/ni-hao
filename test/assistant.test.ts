import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentAction, type AgentContext, type AnswerModel, type Evidence, type Supplement, type Transport } from '../src/agent/domain.ts';
import { SEARCH_BUDGET } from '../src/knowledge/search-budget.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import type { ReadUrlResult, UrlReader } from '../src/knowledge/url-reader.ts';
import { ModelFailureError } from '../src/model/model-failure.ts';

const group = groupScope('101');
const url = 'https://example.org/article';

function event(text = 'Agent memory 长期记忆怎么做？', messageId = 1, groupId = 101, addressed = true, userId = 7) {
  return {
    post_type: 'message', message_type: 'group', self_id: 42, user_id: userId, message_id: messageId, group_id: groupId,
    message: [...(addressed ? [{ type: 'at', data: { qq: '42' } }] : []), { type: 'text', data: { text } }],
  };
}

function fixture(opts: {
  act?: (q: string, e: readonly Evidence[], step: number, ctx: AgentContext, signal?: AbortSignal) => AgentAction | Promise<AgentAction>;
  supplement?: Supplement;
  urlReader?: Pick<UrlReader, 'read'>;
  transport?: Transport;
  publicInfo?: AnswerModel['publicInfo'];
  publicWeb?: 'allowed' | 'forbidden';
  turnTimeoutMs?: number;
} = {}) {
  const store = new KnowledgeStore(':memory:');
  store.importSource(group, { key: 'guide', title: 'Agent memory', text: '长期记忆保留跨会话信息，白鹭专业版支持12个并发任务。', kind: 'local' });
  const sent: string[] = [];
  const contexts: AgentContext[] = [];
  const model: AnswerModel = {
    ...(opts.publicInfo ? { publicInfo: opts.publicInfo } : {}),
    async answer() { throw new Error('Agent only'); },
    async act(q, e, step, ctx, signal) {
      contexts.push(structuredClone(ctx));
      return opts.act ? opts.act(q, e, step, ctx, signal) : (step === 1 ? { kind: 'local-search', query: 'memory' } : { kind: 'answered', text: '长期记忆保留跨会话信息。', evidenceIds: e.map(i => i.id) });
    },
  };
  const app = new Assistant({
    store, model, selfId: '42', groups: new Set([group, groupScope('102')]),
    ...(opts.supplement ? { supplement: opts.supplement } : {}),
    ...(opts.urlReader ? { urlReader: opts.urlReader } : {}),
    ...(opts.publicWeb ? { publicWeb: opts.publicWeb } : {}),
    ...(opts.turnTimeoutMs !== undefined ? { turnTimeoutMs: opts.turnTimeoutMs } : {}),
    transport: opts.transport ?? { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: String(sent.length) }; } },
  });
  return { store, model, app, sent, contexts };
}

test('ignores ordinary, foreign-group, self, and duplicate events and isolates cross-group evidence & source catalog', async () => {
  const f = fixture({
    act(q, e, step, ctx) {
      assert.doesNotMatch(JSON.stringify(e), /PRIVATE_102_SECRET/u);
      if (q.includes('资料')) {
        if (step === 1) return { kind: 'source-list' };
        const catalogText = ctx.feedback?.message ?? '';
        assert.match(catalogText, /Agent memory/u);
        assert.doesNotMatch(catalogText, /OTHER_GROUP|PRIVATE_102_SECRET|C:\\|secret\.md/u);
        return { kind: 'contextual', basis: 'self', text: '当前群共有 2 项资料：Agent memory、公开手册' };
      }
      return step === 1 ? { kind: 'local-search', query: 'PRIVATE_102_SECRET' } : { kind: 'answered', text: '长期记忆保留跨会话信息。', evidenceIds: e.map(i => i.id) };
    },
  });
  try {
    f.store.importSource(group, { key: 'C:\\private\\secret.md', title: '公开手册', text: '公开内容', kind: 'local' });
    f.store.importSource(groupScope('102'), { key: 'other', title: 'OTHER_GROUP', text: 'PRIVATE_102_SECRET', kind: 'local' });
    for (const v of [event('hi', 1, 103), event('hi', 2, 101, false), event('hi', 3, 101, true, 42)]) assert.equal((await f.app.handle(v)).kind, 'ignored');
    await Promise.all([f.app.handle(event('memory', 4)), f.app.handle(event('memory', 4))]);
    assert.equal(f.sent.length, 1);
    assert.equal((await f.app.handle(event('memory', 4))).kind, 'duplicate');
    await f.app.handle(event('有哪些知识资料？', 5));
    assert.match(f.sent[1]!, /2 项[\s\S]*Agent memory/u);
    assert.doesNotMatch(f.sent[1]!, /OTHER_GROUP|PRIVATE_102_SECRET|C:\\|secret\.md/u);
  } finally { f.store.close(); }
});

test('ambiguous send is recorded as uncertain and never automatically repeated', async () => {
  let attempts = 0;
  const f = fixture({ transport: { async send() { attempts++; return { kind: 'unknown' }; } } });
  try {
    assert.equal((await f.app.handle(event('memory', 9))).kind, 'uncertain');
    await f.app.handle(event('memory', 9));
    await f.app.recover();
    assert.equal(attempts, 1);
    assert.equal(f.store.state('42:101:9'), 'uncertain');
  } finally { f.store.close(); }
});

test('local-first and /不联网 / /本地 directives block public search and URL reads before network execution', async () => {
  for (const mode of ['/不联网', '/本地', 'option'] as const) {
    let networkCalls = 0;
    let step = 0;
    const f = fixture({
      ...(mode === 'option' ? { publicWeb: 'forbidden' } : {}),
      act: () => (++step === 2 ? { kind: 'read-url', url } : { kind: 'search', query: '白鹭' }),
      supplement: { async retrieve() { networkCalls++; return { kind: 'empty' }; } },
      urlReader: { async read() { networkCalls++; return { kind: 'empty', code: 'no-readable-text' }; } },
    });
    try {
      await f.app.handle(event(`${mode === 'option' ? '白鹭' : `${mode} 白鹭`} ${url}`));
      assert.equal(networkCalls, 0);
      assert.match(f.sent[0]!, /未联网/u);
    } finally { f.store.close(); }
  }
});

test('agent chooses public search, retains local and web evidence, and stops at grounded answer', async () => {
  const queries: string[] = [];
  let step = 0;
  const f = fixture({
    act(_q, e) {
      step++;
      if (step === 1) return { kind: 'local-search', query: 'memory' };
      if (step === 2) return { kind: 'search', query: 'Taylor Swift' };
      assert.ok(e.some(i => i.kind === 'local') && e.some(i => i.kind === 'web'));
      return { kind: 'answered', text: '综合本地与公开资料。', evidenceIds: e.map(i => i.id) };
    },
    supplement: { async retrieve(_q, q) { queries.push(q ?? ''); return { kind: 'evidence', evidence: [{ id: 'web:1', title: 'Web', locator: 'page', text: 'facts', kind: 'web', url }] }; } },
  });
  try {
    await f.app.handle(event('请查公开资料，Taylor Swift 与 memory'));
    assert.deepEqual(queries, ['Taylor Swift']);
    assert.match(f.sent[0]!, /综合本地与公开资料[\s\S]*https:\/\/example\.org\/article/u);
  } finally { f.store.close(); }
});

test('literal HTTPS URL is read before model, passes coverage context, and reports challenge failure without model call', async () => {
  const page: ReadUrlResult = { kind: 'evidence', requestedUrl: url, finalUrl: url, offset: 0, truncated: false, nextOffset: 20, evidence: { id: 'url:1', title: '网页', locator: url, text: '每天检查备份。', kind: 'web', url } };
  const ok = fixture({
    act: (_q, e) => ({ kind: 'answered', text: '每天检查备份。', evidenceIds: [e[0]!.id] }),
    urlReader: { async read() { return page; } },
  });
  try {
    await ok.app.handle(event(`总结 ${url}`));
    assert.equal(ok.contexts.length, 1);
    assert.match(ok.contexts[0]!.feedback!.message, /partial/u);
    assert.match(ok.sent[0]!, /^每天检查备份/u);
  } finally { ok.store.close(); }

  const blocked = fixture({
    act: () => ({ kind: 'contextual', basis: 'user-text', text: 'FAKE' }),
    urlReader: { async read() { return { kind: 'failed', code: 'challenge' }; } },
  });
  try {
    await blocked.app.handle(event(`总结 ${url}`));
    assert.equal(blocked.contexts.length, 0);
    assert.match(blocked.sent[0]!, /安全验证或反爬拦截（challenge）/u);
    assert.doesNotMatch(blocked.sent[0]!, /FAKE/u);
  } finally { blocked.store.close(); }
});

test('blocks identifiers in public search and stops within the 8-step production budget', async () => {
  const queries: string[] = [];
  let steps = 0;
  const f = fixture({
    act(_q, _e, step) { steps++; return { kind: 'search', query: step === 1 ? 'QQ 123456789' : '123456789' }; },
    supplement: { async retrieve(_q, q) { queries.push(q ?? ''); return { kind: 'empty' }; } },
  });
  try {
    await f.app.handle(event('请查公开资料 QQ 123456789'));
    assert.deepEqual(queries, []);
    assert.ok(steps >= 2 && steps <= SEARCH_BUDGET.steps);
    assert.match(f.sent[0]!, /数据边界/u);
  } finally { f.store.close(); }
});

test('turn deadline and caller cancellation abort model work and prevent stale delivery', async () => {
  const timedOut = fixture({
    turnTimeoutMs: 15,
    async act(_q, _e, _s, _c, signal) {
      await new Promise((_r, rej) => signal!.addEventListener('abort', () => rej(new Error('aborted')), { once: true }));
      return { kind: 'local-search' };
    },
  });
  try {
    await timedOut.app.handle(event('请查公开资料 memory', 9));
    assert.match(timedOut.sent[0]!, /超时/u);
  } finally { timedOut.store.close(); }

  const ctrl = new AbortController();
  const cancelled = fixture({ act: () => { ctrl.abort(); return { kind: 'unknown' }; } });
  try {
    assert.equal((await cancelled.app.handle(event('memory', 10), ctrl.signal)).kind, 'failed');
    assert.deepEqual(cancelled.sent, []);
  } finally { cancelled.store.close(); }
});

test('self-info returns trusted metadata for model prose while contextual self cannot skip self_info or bypass URL reading', async () => {
  const ungroundedSelf = fixture({
    act: () => ({ kind: 'contextual', basis: 'self', text: 'INVENTED_MODEL' }),
    publicInfo: { provider: 'synthetic-provider', configuredModel: 'synthetic-model' },
  });
  try {
    await ungroundedSelf.app.handle(event('你现在使用什么模型？'));
    assert.equal(ungroundedSelf.sent.length, 1);
    assert.doesNotMatch(ungroundedSelf.sent[0]!, /INVENTED_MODEL/u);
  } finally { ungroundedSelf.store.close(); }

  const tailoredSelf = fixture({
    act: (_q, _e, step, ctx) => {
      if (step === 1) return { kind: 'self-info', topic: 'runtime' };
      const msg = ctx.feedback?.message ?? '';
      assert.ok(msg.includes('synthetic-provider') && msg.includes('synthetic-model'));
      return { kind: 'contextual', basis: 'self', text: '我目前由 synthetic-provider 的 synthetic-model 驱动，可以回答群资料和公开问题。' };
    },
    publicInfo: { provider: 'synthetic-provider', configuredModel: 'synthetic-model' },
  });
  try {
    await tailoredSelf.app.handle(event('你用什么模型，能做什么？'));
    assert.equal(tailoredSelf.sent[0], '我目前由 synthetic-provider 的 synthetic-model 驱动，可以回答群资料和公开问题。');
  } finally { tailoredSelf.store.close(); }

  const bypass = fixture({
    act: () => ({ kind: 'contextual', basis: 'user-text', text: 'UNSUPPORTED_FACT' }),
    urlReader: { async read() { return { kind: 'evidence', requestedUrl: url, finalUrl: url, offset: 0, truncated: false, evidence: { id: 'u1', title: 'T', locator: url, text: '正文', kind: 'web', url } }; } },
  });
  try {
    await bypass.app.handle(event(`请总结 ${url}`));
    assert.equal(bypass.sent.length, 1);
    assert.doesNotMatch(bypass.sent[0]!, /UNSUPPORTED_FACT/u);
  } finally { bypass.store.close(); }
});

test('model request failure preserves pending while memory-revision changes suppress draft', async () => {
  let turnCount = 0;
  const reqFail = fixture({
    act: async (q) => {
      if (turnCount === 1) return { kind: 'clarify', task: 'current', text: '哪个版本？', options: ['A', 'B'] };
      if (turnCount === 2) throw new ModelFailureError({ kind: 'request', code: 'http', httpStatus: 429 });
      return { kind: 'chat', text: `已选择：${q}` };
    },
  });
  try {
    turnCount = 1;
    await reqFail.app.handle(event('白鹭', 1));
    turnCount = 2;
    await reqFail.app.handle(event('A', 2));
    turnCount = 3;
    await reqFail.app.handle(event('1', 3));
    assert.equal(reqFail.sent.length, 3);
    assert.match(reqFail.sent[2]!, /白鹭/u);
    assert.match(reqFail.sent[2]!, /A/u);
  } finally { reqFail.store.close(); }

  const memRace = fixture({
    act: async (_q, e, step) => {
      if (step === 1) return { kind: 'local-search', query: 'memory' };
      memRace.store.memory.execute({ selfId: '42', group, senderId: '7' }, 'mutation', { kind: 'remember', text: '新偏好' }, Date.now());
      return { kind: 'answered', text: '长期记忆保留跨会话信息。', evidenceIds: e.map(i => i.id) };
    },
  });
  try {
    assert.equal((await memRace.app.handle(event('memory', 3))).kind, 'failed');
    assert.deepEqual(memRace.sent, []);
  } finally { memRace.store.close(); }
});

test('failed public search preserves service-failure notice and keeps grounded local answer with degradation notice', async () => {
  const failedSup: Supplement = { async retrieve() { return { kind: 'failed', failure: { kind: 'supplement', phase: 'search', code: 'network' } }; } };
  const noLocal = fixture({
    act: (_q, _e, step) => step === 1 ? { kind: 'search', query: '白鹭' } : { kind: 'unknown' },
    supplement: failedSup,
  });
  try {
    await noLocal.app.handle(event('请搜索白鹭'));
    assert.match(noLocal.sent[0]!, /公开检索.*(?:失败|不可用)/u);
  } finally { noLocal.store.close(); }

  const withLocal = fixture({
    act: (_q, e, step) => step === 1 ? { kind: 'search', query: '白鹭' } : step === 2 ? { kind: 'local-search', query: '白鹭' } : { kind: 'answered', text: '白鹭专业版支持12个并发任务。', evidenceIds: e.map(i => i.id) },
    supplement: failedSup,
  });
  try {
    await withLocal.app.handle(event('请搜索白鹭'));
    assert.match(withLocal.sent[0]!, /^白鹭专业版支持12个并发任务。[\s\S]*来源/u);
    assert.match(withLocal.contexts[1]!.feedback!.message, /failed/u);
  } finally { withLocal.store.close(); }
});

test('unreadable search pages and denied queries never fabricate a service failure', async () => {
  const pageFail = fixture({
    act: (_q, _e, step) => step === 1 ? { kind: 'search', query: '白鹭' } : { kind: 'unknown' },
    supplement: { async retrieve() { return { kind: 'failed', failure: { kind: 'supplement', phase: 'page', code: 'network' } }; } },
  });
  try {
    await pageFail.app.handle(event('请搜索白鹭'));
    assert.match(pageFail.sent[0]!, /(?:找到|搜到).*?(?:网页|结果)[\s\S]*(?:未能|无法).*?读取/u);
    assert.doesNotMatch(pageFail.sent[0]!, /服务暂时不可用/u);
  } finally { pageFail.store.close(); }

  const denied = fixture({
    act: () => ({ kind: 'search', query: 'PRIVATE_CANARY' }),
    supplement: { async retrieve() { return { kind: 'denied' }; } },
  });
  try {
    await denied.app.handle(event('请搜索白鹭'));
    assert.match(denied.sent[0]!, /符合数据边界/u);
    assert.doesNotMatch(denied.sent[0]!, /不可用|发生失败|PRIVATE_CANARY/u);
  } finally { denied.store.close(); }
});

test('unknown without prior retrieval is accepted cleanly while invalid actions retry within budget', async () => {
  let step = 0;
  const f = fixture({
    act(_q, e) {
      step++;
      if (step === 1) return { kind: 'invalid' };
      if (step === 2) return { kind: 'local-search', query: 'memory' };
      return { kind: 'answered', text: '长期记忆保留跨会话信息。', evidenceIds: e.map(i => i.id) };
    },
  });
  try {
    await f.app.handle(event('长期记忆是什么？'));
    assert.match(f.sent[0]!, /长期记忆保留跨会话信息/u);
  } finally { f.store.close(); }

  const bareUnknown = fixture({ act: () => ({ kind: 'unknown' }) });
  try {
    await bareUnknown.app.handle(event('这事怎么看？'));
    assert.equal(bareUnknown.contexts.length, 1);
    assert.match(bareUnknown.sent[0]!, /现有依据不足以确认/u);
    assert.doesNotMatch(bareUnknown.sent[0]!, /群内知识库未查到相关资料/u);
  } finally { bareUnknown.store.close(); }

  const authoredUnknown = fixture({ act: () => ({ kind: 'unknown', text: '当前问题缺少具体产品或环境说明，暂时无法核实。' }) });
  try {
    await authoredUnknown.app.handle(event('它支持吗？'));
    assert.equal(authoredUnknown.sent[0], '当前问题缺少具体产品或环境说明，暂时无法核实。');
  } finally { authoredUnknown.store.close(); }
});

test('clarify text is preserved, transient search flags reset on clean hit, and read_url budget/EOF stay accurate', async () => {
  let supCalls = 0;
  const fReset = fixture({
    act: (_q, e, step) => step === 1 ? { kind: 'search', query: '青枫' } : step === 2 ? { kind: 'search', query: '青枫 官网' } : { kind: 'answered', text: '青枫支持单机部署。', evidenceIds: e.map(i => i.id) },
    supplement: {
      async retrieve() {
        supCalls++;
        if (supCalls === 1) return { kind: 'failed', failure: { kind: 'supplement', phase: 'search', code: 'network' } };
        return { kind: 'evidence', evidence: [{ id: 'w1', title: '青枫官网', locator: '概述', text: '青枫支持单机部署。', kind: 'web', url: 'https://example.org/qf' }] };
      },
    },
  });
  try {
    await fReset.app.handle(event('联网查青枫部署方式'));
    assert.match(fReset.sent[0]!, /^青枫支持单机部署。/u);
    assert.doesNotMatch(fReset.sent[0]!, /公开检索暂时不可用/u);
  } finally { fReset.store.close(); }

  const fClarify = fixture({
    act: (_q, _e, step) => step === 1 ? { kind: 'search', query: '青枫' } : { kind: 'clarify', task: 'current', text: '你具体想查哪一个发行版本？', options: [] },
    supplement: { async retrieve() { return { kind: 'failed', failure: { kind: 'supplement', phase: 'page', code: 'network' } }; } },
  });
  try {
    await fClarify.app.handle(event('联网查青枫'));
    assert.match(fClarify.sent[0]!, /你具体想查哪一个发行版本？/u);
  } finally { fClarify.store.close(); }

  let readCalls = 0;
  const fRead = fixture({
    act: (_q, e, step) => {
      if (step <= SEARCH_BUDGET.urlReads) return { kind: 'read-url', url, offset: step * 100 };
      return { kind: 'answered', text: '已读取完毕。', evidenceIds: e.map(i => i.id) };
    },
    urlReader: {
      async read(target, offset = 0) {
        readCalls++;
        if (offset >= 100) return { kind: 'empty', code: 'offset-out-of-range' };
        return { kind: 'evidence', requestedUrl: target, finalUrl: target, offset, nextOffset: undefined, textLength: 50, truncated: false, sections: [], evidence: { id: `u:${offset}`, title: 'Doc', locator: 'body', text: '正文', kind: 'web', url: target } };
      },
    },
  });
  try {
    await fRead.app.handle(event(`查看 ${url}`));
    assert.equal(readCalls, SEARCH_BUDGET.urlReads);
    assert.match(fRead.sent[0]!, /^已读取完毕。/u);
  } finally { fRead.store.close(); }
});

test('multi-turn Assistant allows public pronoun resolution and untainted tech terms while blocking tainted codenames', async () => {
  const searched: string[] = [];
  let turn = 0;
  let followStep = 0;
  const f = fixture({
    act(_q, evidence, step, ctx) {
      if (turn === 1) return { kind: 'chat', text: '刚才我们聊了 Postgres、人工智能安全、max_tokens 和 use_effect。' };
      if (turn === 2) {
        if (step === 1) return { kind: 'search', query: 'Postgres 最新版本' };
        return { kind: 'answered', text: 'Postgres 最新大版本已在公开更新日志中发布。', evidenceIds: evidence.map(i => i.id) };
      }
      if (turn === 3) {
        if (step === 1) return { kind: 'search', query: '人工智能安全 max_tokens 官方文档' };
        return { kind: 'answered', text: '近期人工智能安全国际会议持续聚焦模型评测。', evidenceIds: evidence.map(i => i.id) };
      }
      if (turn === 4) {
        if (step === 1) return { kind: 'local-search', query: 'PRIVATE_ROOT' };
        return { kind: 'answered', text: '内部记录：PRIVATE_ROOT 对应代号 secret_alpha。', evidenceIds: evidence.filter(i => i.kind === 'local').map(i => i.id) };
      }
      followStep++;
      if (followStep === 1) return { kind: 'search', query: 'PRIVATE_ROOT secret_alpha' };
      if (followStep === 2) {
        assert.match(ctx.feedback?.message ?? '', /私有文档内容、内部标识/);
        return { kind: 'search', query: 'QQ 123456 编号' };
      }
      assert.match(ctx.feedback?.message ?? '', /账号前缀数字或 8 位及以上长数字/);
      return { kind: 'unknown' };
    },
    supplement: {
      async retrieve(_q, query = '') {
        searched.push(query);
        return {
          kind: 'evidence',
          evidence: [{ id: `w:${searched.length}`, title: '公开资料', locator: '正文', text: `${query} 公开参考正文。`, kind: 'web', url: `https://example.org/${searched.length}` }],
        };
      },
    },
  });
  f.store.importSource(group, { key: 'private-codename', title: '内部代号表', text: '内部任务 PRIVATE_ROOT 对应代号 secret_alpha。', kind: 'local' });
  f.store.memory.execute({ selfId: '42', group, senderId: '7' }, 'pref-doc', { kind: 'remember', text: '优先参考官方文档' }, Date.now());
  try {
    turn = 1;
    await f.app.handle(event('先记录下我们在讨论 Postgres、人工智能安全、max_tokens 和 use_effect', 1));
    turn = 2;
    await f.app.handle(event('它最新版本是多少', 2));
    turn = 3;
    await f.app.handle(event('这个方向最新进展是什么', 3));
    turn = 4;
    await f.app.handle(event('查一下本地 PRIVATE_ROOT', 4));
    turn = 5;
    await f.app.handle(event('再搜一下那个代号', 5));
    assert.deepEqual(searched, ['Postgres 最新版本', '人工智能安全 max_tokens 官方文档']);
    assert.match(f.sent[1]!, /Postgres 最新大版本/);
    assert.match(f.sent[2]!, /人工智能安全国际会议/);
  } finally { f.store.close(); }
});

test('conversation taint tracking prevents over-tainting web answers, propagates through conversation paraphrases, and conservatively guards clarify/chat', async () => {
  const searched: string[] = [];
  let turn = 0;
  const f = fixture({
    act(_q, evidence, step, ctx) {
      if (turn === 1) {
        if (step === 1) return { kind: 'local-search', query: '鸿蒙' };
        if (step === 2) return { kind: 'search', query: '鸿蒙系统 5.0' };
        const webOnly = evidence.filter(i => i.kind === 'web').map(i => i.id);
        return { kind: 'answered', text: '公开官网介绍：包含并行查询与流式读写特性（PG17 亦可参考 CVE-2024-12345）。', evidenceIds: webOnly };
      }
      if (turn === 2) {
        if (step === 1) return { kind: 'search', query: '鸿蒙系统 兼容应用' };
        if (step === 2) return { kind: 'search', query: 'Postgres 17 并行查询' };
        if (step === 3) return { kind: 'search', query: 'PG17 并行查询' };
        if (step === 4) return { kind: 'search', query: 'CVE-2024-12345 affected versions' };
        return { kind: 'answered', text: '公开兼容说明已确认。', evidenceIds: evidence.filter(i => i.kind === 'web').map(i => i.id) };
      }
      if (turn === 3) {
        if (step === 1) return { kind: 'local-search', query: '星火计划' };
        const localOnly = evidence.filter(i => i.kind === 'local').map(i => i.id);
        return { kind: 'answered', text: '内部星火计划采用双主热备架构与灰度发布流程。', evidenceIds: localOnly };
      }
      if (turn === 4) {
        if (step === 1) return { kind: 'search', query: '星火计划 双主热备' };
        const lastReply = ctx.replies?.at(-1);
        return { kind: 'contextual', basis: 'conversation', replyId: lastReply!.id, quote: '双主热备架构', text: '就是两套主库同时承载读写并实时互备。' };
      }
      if (turn === 5) {
        if (step === 1) return { kind: 'search', query: '两套主库 实时互备' };
        return { kind: 'chat', text: '已确认，改用纯本地说明。' };
      }
      if (turn === 6) {
        if (step === 1) return { kind: 'local-search', query: '星火计划' };
        return { kind: 'clarify', task: 'current', text: '想了解哪个内部模块？', options: ['热备网关', '调度节点'] };
      }
      if (turn === 7) {
        if (step === 1) return { kind: 'search', query: '热备网关 调度节点' };
        return { kind: 'chat', text: '仅做本地说明。' };
      }
      if (turn === 8) {
        if (step === 1) return { kind: 'local-search', query: '星火计划' };
        return { kind: 'chat', text: '这是关于星火模块的简短确认。' };
      }
      if (step === 1) return { kind: 'search', query: '星火模块 简短确认' };
      return { kind: 'chat', text: '仅做本地说明。' };
    },
    supplement: {
      async retrieve(_q, query = '') {
        searched.push(query);
        return {
          kind: 'evidence',
          evidence: [{ id: `web:${searched.length}`, title: '公开官网', locator: '正文', text: `${query} 公开资料内容。`, kind: 'web', url: `https://example.org/p/${searched.length}` }],
        };
      },
    },
  });
  f.store.importSource(group, { key: 'hm-test', title: '鸿蒙测试机', text: '鸿蒙测试机借用登记与星火计划说明：星火计划采用双主热备架构与灰度发布流程。', kind: 'local' });
  try {
    turn = 1;
    await f.app.handle(event('鸿蒙系统 5.0 与 PG17、CVE-2024-12345 有什么关联？', 1));

    turn = 2;
    await f.app.handle(event('它怎么兼容应用？第一点怎么优化的？', 2));
    assert.deepEqual(searched, ['鸿蒙系统 5.0', '鸿蒙系统 兼容应用', 'Postgres 17 并行查询', 'PG17 并行查询']);

    turn = 3;
    await f.app.handle(event('星火计划内部架构是什么？', 3));

    turn = 4;
    await f.app.handle(event('刚才那句能展开说说吗？', 4));
    assert.match(f.sent[3]!, /实时互备/);
    assert.equal(searched.includes('星火计划 双主热备'), false);

    turn = 5;
    await f.app.handle(event('联网查查这个方案', 5));
    assert.equal(searched.includes('两套主库 实时互备'), false);

    turn = 6;
    await f.app.handle(event('查一下星火详情', 6));

    turn = 7;
    await f.app.handle(event('联网搜一下刚才提到的模块', 7));
    assert.equal(searched.includes('热备网关 调度节点'), false);

    turn = 8;
    await f.app.handle(event('先总结一句', 8));

    turn = 9;
    await f.app.handle(event('联网搜一下刚才的确认内容', 9));
    assert.equal(searched.includes('星火模块 简短确认'), false);
  } finally { f.store.close(); }
});

test('recovery after invalid citation succeeds and repeated bad citations stop safely within budget', async () => {
  const cross = fixture({
    act(_q, evidence, step) {
      if (step === 1) return { kind: 'search', query: '长期记忆' };
      if (step === 2) return { kind: 'local-search', query: 'memory' };
      if (step === 3) return { kind: 'answered', text: '见 https://ungrounded.example/leak', evidenceIds: evidence.map(i => i.id) };
      return { kind: 'answered', text: '长期记忆保留跨会话信息。', evidenceIds: evidence.map(i => i.id) };
    },
  });
  try {
    await cross.app.handle(event('/不联网 长期记忆怎么做？', 1));
    assert.match(cross.sent[0]!, /长期记忆保留跨会话信息/);
    assert.doesNotMatch(cross.sent[0]!, /ungrounded\.example\/leak/);
  } finally { cross.store.close(); }

  let sameSteps = 0;
  const sameCode = fixture({
    act(_q, evidence, step) {
      sameSteps = step;
      if (step === 1) return { kind: 'local-search', query: 'memory' };
      return { kind: 'answered', text: 'https://ungrounded.example/leak', evidenceIds: evidence.map(i => i.id) };
    },
  });
  try {
    await sameCode.app.handle(event('长期记忆怎么做？', 2));
    assert.ok(sameSteps <= SEARCH_BUDGET.steps);
    assert.equal(sameCode.sent.length, 1);
    assert.doesNotMatch(sameCode.sent[0]!, /ungrounded\.example\/leak/);
  } finally { sameCode.store.close(); }

  let capSteps = 0;
  const capped = fixture({
    act(_q, evidence, step) {
      capSteps = step;
      if (step === 1) return { kind: 'search', query: '长期记忆' };
      if (step === 2) return { kind: 'clarify', task: 'pending', text: '哪个？', options: [] };
      if (step === 3) return { kind: 'local-search', query: 'memory' };
      return { kind: 'answered', text: 'https://ungrounded.example/leak', evidenceIds: evidence.map(i => i.id) };
    },
  });
  try {
    await capped.app.handle(event('/不联网 长期记忆怎么做？', 3));
    assert.ok(capSteps <= SEARCH_BUDGET.steps);
    assert.equal(capped.sent.length, 1);
    assert.doesNotMatch(capped.sent[0]!, /ungrounded\.example\/leak/);
  } finally { capped.store.close(); }

  const dedupClarify = fixture({
    act: () => ({ kind: 'clarify', task: 'current', text: '请选择版本：', options: ['**专业版**', '专业版', '标准版'] }),
  });
  try {
    await dedupClarify.app.handle(event('支持几个并发？', 4));
    assert.equal(dedupClarify.sent[0], '请选择版本：\n1. 专业版\n2. 标准版');
  } finally { dedupClarify.store.close(); }

  const creativeAfterWeb = fixture({
    act: (_q, _e, step) => step === 1 ? { kind: 'search', query: '灵感参考' } : { kind: 'contextual', basis: 'creative', text: '春风拂面，代码如诗。' },
    supplement: { async retrieve() { return { kind: 'evidence', evidence: [{ id: 'w1', title: 'W', locator: 'L', text: '参考片段', kind: 'web', url }] }; } },
  });
  try {
    await creativeAfterWeb.app.handle(event('写一句春天的短诗', 5));
    assert.equal(creativeAfterWeb.sent[0], '春风拂面，代码如诗。');
  } finally { creativeAfterWeb.store.close(); }

  // Remaining-time reserve blocks new retrieval tools and prompts model to finish with existing evidence
  let reserveSearchCalls = 0;
  let reserveFeedback = '';
  const reserveStore = new KnowledgeStore(':memory:');
  const reserveSent: string[] = [];
  const reserveApp = new Assistant({
    store: reserveStore,
    groups: new Set([group]),
    selfId: '42',
    publicWeb: 'allowed',
    turnTimeoutMs: 10_000,
    toolReserveMs: 10_000,
    supplement: {
      async retrieve() {
        reserveSearchCalls++;
        return { kind: 'empty' };
      },
    },
    model: {
      async answer() { return { kind: 'unknown' }; },
      async act(_q, _e, step, ctx) {
        if (step === 1) return { kind: 'search', query: 'should skip' };
        reserveFeedback = ctx.feedback?.message ?? '';
        return { kind: 'unknown', text: '剩余时间不足，基于当前状态直接结束。' };
      },
    },
    transport: { async send(_q, text) { reserveSent.push(text); return { kind: 'confirmed', messageId: 'res-1' }; } },
  });
  try {
    await reserveApp.handle(event('查一个需要联网的问题', 6));
    assert.equal(reserveSearchCalls, 0);
    assert.match(reserveFeedback, /剩余时间不足/);
    assert.equal(reserveSent[0], '剩余时间不足，基于当前状态直接结束。');
  } finally { reserveStore.close(); }
});

test('empty KB short-circuits repeated local searches, search-phase failure blocks retries while page-phase allows retries, and short web evidence omits read_url hint', async () => {
  const emptyStore = new KnowledgeStore(':memory:');
  let emptyRetrieveCalls = 0;
  const origRetrieve = emptyStore.retrieve.bind(emptyStore);
  emptyStore.retrieve = (...args) => {
    emptyRetrieveCalls++;
    return origRetrieve(...args);
  };
  const emptyFeedbacks: string[] = [];
  const emptySent: string[] = [];
  const emptyApp = new Assistant({
    store: emptyStore,
    groups: new Set([group]),
    selfId: '42',
    model: {
      async answer() { return { kind: 'unknown' }; },
      async act(_q, _e, step, ctx) {
        if (ctx.feedback?.message) emptyFeedbacks.push(ctx.feedback.message);
        if (step === 1) return { kind: 'local-search', query: '第一词' };
        if (step === 2) return { kind: 'local-search', query: '第二词' };
        return { kind: 'unknown', text: '本地暂无资料。' };
      },
    },
    transport: { async send(_q, text) { emptySent.push(text); return { kind: 'confirmed', messageId: 'empty-1' }; } },
  });
  try {
    await emptyApp.handle(event('群里有没有部署手册？', 10));
    assert.equal(emptyRetrieveCalls, 1);
    assert.equal(emptySent[0], '本地暂无资料。');
    assert.match(emptyFeedbacks[0] ?? '', /"remainingLocalSearches":0/u);
    assert.match(emptyFeedbacks[1] ?? '', /暂无任何资料/u);
  } finally { emptyStore.close(); }

  let searchFailCalls = 0;
  const searchFail = fixture({
    act(_q, _e, step) {
      if (step <= 3) return { kind: 'search', query: `星火查询-${step}` };
      return { kind: 'unknown' };
    },
    supplement: {
      async retrieve() {
        searchFailCalls++;
        return { kind: 'failed', failure: { kind: 'supplement', phase: 'search', code: 'timeout' } };
      },
    },
  });
  try {
    await searchFail.app.handle(event('联网查星火版本', 11));
    assert.equal(searchFailCalls, 2);
    assert.match(searchFail.contexts[3]?.feedback?.message ?? '', /不再继续调用 public_search/u);
  } finally { searchFail.store.close(); }

  let pageFailCalls = 0;
  const pageFail = fixture({
    act(_q, _e, step) {
      if (step <= 2) return { kind: 'search', query: step === 1 ? '星火版本' : '星火官方文档' };
      return { kind: 'unknown' };
    },
    supplement: {
      async retrieve() {
        pageFailCalls++;
        return { kind: 'failed', failure: { kind: 'supplement', phase: 'page', code: 'http-status', httpStatus: 403 } };
      },
    },
  });
  try {
    await pageFail.app.handle(event('联网查星火文档', 12));
    assert.equal(pageFailCalls, 2);
  } finally { pageFail.store.close(); }

  const shortWeb = fixture({
    act(_q, e, step) {
      if (step === 1) return { kind: 'search', query: '星火端口' };
      return { kind: 'answered', text: '默认端口为 8080。', evidenceIds: e.map(i => i.id) };
    },
    supplement: {
      async retrieve() {
        return {
          kind: 'evidence',
          evidence: [{ id: 'web:short1', kind: 'web', title: 'Short Doc', locator: '公开网页', url, text: '默认端口为 8080。' }],
        };
      },
    },
  });
  try {
    await shortWeb.app.handle(event('联网查星火默认端口', 13));
    const fb = JSON.parse(shortWeb.contexts[1]?.feedback?.message ?? '{}') as { hint?: string; remainingPublicSearches?: number; candidates?: Array<{ url: string }> };
    assert.equal(fb.remainingPublicSearches, 2);
    assert.equal(fb.candidates?.[0]?.url, url);
    assert.match(fb.hint ?? '', /read_url/);
  } finally { shortWeb.store.close(); }
});
