import { syntheticReadyTaskChoice } from './fixtures/task-choice.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Assistant } from '../src/agent/assistant.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import type { AgentAction, AgentContext, AnswerModel, Evidence, Supplement } from '../src/agent/domain.ts';
import type { UrlReader, ReadUrlResult } from '../src/knowledge/url-reader.ts';
import { sourceRevision, TurnCapture, turnContext } from '../src/ops/turn-capture.ts';

const group = groupScope('101');
type Decision = (evidence: readonly Evidence[], context: AgentContext) => AgentAction;

function event(text: string, messageId = 1, userId = 7, groupId = 101) {
  return { post_type: 'message', message_type: 'group', self_id: 42, user_id: userId, message_id: messageId, group_id: groupId,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }] };
}

function fixture(decide: Decision, options: { publicInfo?: AnswerModel['publicInfo']; urlReader?: Pick<UrlReader, 'read'>; supplement?: Supplement } = {}) {
  const store = new KnowledgeStore(':memory:');
  const sent: string[] = [];
  const calls: { evidence: readonly Evidence[]; context: AgentContext }[] = [];
  const model: AnswerModel = { resolveTask: syntheticReadyTaskChoice,
    ...(options.publicInfo ? { publicInfo: options.publicInfo } : {}),
    async answer() { throw new Error('Agent turns must use act'); },
    async act(_question, evidence, _step, context) {
      calls.push(structuredClone({ evidence, context }));
      return decide(evidence, context);
    },
  };
  const app = new Assistant({ store, model, selfId: '42', groups: new Set([group, groupScope('102')]),
    ...(options.urlReader ? { urlReader: options.urlReader } : {}),
    ...(options.supplement ? { supplement: options.supplement } : {}),
    transport: { async send(_question, text) { sent.push(text); return { kind: 'confirmed', messageId: String(sent.length) }; } },
  });
  return { store, app, sent, calls };
}

function seed(store: KnowledgeStore) {
  store.importSource(group, { key: 'guide', title: '值班指南', text: '值班交接必须记录工单编号。', kind: 'local' });
}

for (const kind of ['search', 'read-url'] as const) {
  test(`forbidden public web policy blocks a synthetic ${kind} action before network execution`, async () => {
    let networkCalls = 0;
    const f = fixture(() => kind === 'search' ? { kind, query: '公开资料' } : { kind, url: 'https://example.com/guide' }, {
      supplement: { async retrieve() { networkCalls++; return { kind: 'empty' }; } },
      urlReader: { async read() { networkCalls++; return { kind: 'empty', code: 'no-readable-text' }; } },
    });
    try {
      await f.app.handle(event('不要联网，请查 https://example.com/guide 的公开资料'));
      assert.equal(networkCalls, 0);
      assert.ok(f.calls.length > 0);
      assert.ok(f.calls.every(call => call.context.toolPolicy.publicWeb === 'forbidden'));
    } finally { f.store.close(); }
  });
}

test('own-information paraphrases preserve legitimate capabilities and model metadata', async () => {
  for (const question of ['你能干什么？', '你能登录网站帮我填表吗？', '介绍一下你自己', 'What model are you?']) {
    const f = fixture(() => ({ kind: 'self-info', topic: question.startsWith('What') ? 'runtime' : 'capabilities' }), { publicInfo: { provider: 'synthetic-provider', configuredModel: 'synthetic-model' } });
    try {
      await f.app.handle(event(question));
      assert.equal(f.calls.length, 1, question);
      assert.match(f.sent[0]!, question.startsWith('What') ? /synthetic-model/ : /我可以提供/);
    } finally { f.store.close(); }
  }
});

for (const question of [
  '不要联网，你能做什么？',
  '你能做哪些事情？',
  '不联网。你能帮我做哪些事情？',
  '不上网；你可以做哪些事情？',
  '无需上网，你能干什么？',
  '请勿联网，你有什么能力？',
  '只查本地，你有哪些功能？',
] as const) {
  for (const action of [{ kind: 'self-info', topic: 'capabilities' }, { kind: 'contextual', basis: 'self', text: 'INVENTED_CAPABILITY' }] as const) {
    test(`${action.kind} answers the own-capabilities query ${question}`, async () => {
      const f = fixture(() => action, { publicInfo: { provider: 'synthetic-provider', configuredModel: 'synthetic-model' } });
      try {
        await f.app.handle(event(question));
        assert.match(f.sent[0]!, /当前群资料检索/u);
        assert.doesNotMatch(f.sent[0]!, /INVENTED_CAPABILITY|无法核实/u);
        assert.equal(f.sent.length, 1);
        assert.equal(f.calls.length, 1);
        assert.equal(f.store.state('42:101:1'), 'sent');
      } finally { f.store.close(); }
    });
  }
}

for (const question of [
  '不要联网，青枫高级版能做哪些事情？',
  '不要联网，你能查青枫高级版的任务上限吗？',
  '只查本地，你当前的模型中青枫高级版支持几个任务？',
  '青枫高级版，你能做什么？',
] as const) {
  for (const action of [{ kind: 'self-info', topic: 'capabilities' }, { kind: 'contextual', basis: 'self', text: 'INVENTED_CAPABILITY' }] as const) {
    test(`${action.kind} cannot replace external subject facts with own capabilities for ${question}`, async () => {
      let calls = 0;
      const f = fixture(() => ++calls === 1 ? action : { kind: 'clarify', task: 'current', text: '请明确产品和版本。', options: ['软件版本', '项目版本'] });
      try {
        await f.app.handle(event(question));
        assert.match(f.sent[0]!, /1\. 软件版本\n2\. 项目版本/u);
        assert.doesNotMatch(f.sent[0]!, /当前群资料检索|INVENTED_CAPABILITY/u);
        assert.equal(f.sent.length, 1);
        assert.equal(f.calls[1]?.context.feedback?.code, 'acquisition-required');
      } finally { f.store.close(); }
    });
  }
}

test('clarification selection preserves its subject when admitting self information', async () => {
  for (const selected of ['1', '2']) {
    let calls = 0;
    const f = fixture(() => ++calls === 1 ? { kind: 'clarify', task: 'current', text: '你问哪一种能力？', options: ['当前助手的可用功能', '青枫高级版功能'] } : { kind: 'self-info', topic: 'capabilities' });
    try {
      await f.app.handle(event('你有什么能力？', 1));
      await f.app.handle(event(selected, 2));
      if (selected === '1') { assert.equal(f.calls.length, 2); assert.match(f.sent[1]!, /我可以提供/); }
      else { assert.equal(f.calls.length, 3); assert.doesNotMatch(f.sent[1]!, /我可以提供/); assert.equal(f.calls[2]?.context.feedback?.code, 'acquisition-required'); }
    } finally { f.store.close(); }
  }
});

test('premature unknown receives acquisition feedback and can recover through real local retrieval', async () => {
  let step = 0;
  const f = fixture(evidence => ++step === 1 ? { kind: 'unknown' } : step === 2 ? { kind: 'local-search', query: '值班交接' } : { kind: 'answered', text: '交接记录工单编号。', evidenceIds: evidence.map(item => item.id) });
  try {
    seed(f.store);
    await f.app.handle(event('值班交接需要记录什么？'));
    assert.equal(f.calls[1]?.context.feedback?.code, 'acquisition-required');
    assert.equal(f.calls[2]?.context.lastToolResult, 'evidence');
    assert.match(f.sent[0]!, /工单编号[\s\S]*来源[\s\S]*值班指南/);
    assert.equal(f.sent.length, 1);
    assert.equal(f.store.state('42:101:1'), 'sent');
  } finally { f.store.close(); }
});

test('public search failure remains visible while clarification preserves the selected subject', async () => {
  let step = 0;
  let searches = 0;
  const question = '请搜索公开资料确认云杉编辑器支持哪些平台。';
  const terminal = { kind: 'clarify', task: 'current', text: '请确认需要查询的版本。', options: ['稳定版', '预览版'] } as const;
  const f = fixture(() => ++step === 1 ? { kind: 'search', query: question } : step === 2 ? { ...terminal, options: [...terminal.options] } : { kind: 'chat', text: '已收到版本选择。' }, {
    supplement: { async retrieve() { searches++; return { kind: 'failed', failure: { kind: 'supplement', phase: 'search', code: 'network' } }; } },
  });
  const capture = new TurnCapture({ schemaVersion: 11, runId: randomUUID(), revision: sourceRevision(), question: { key: '42:101:1', group, messageId: '1', text: question }, selfId: '42', agent: true, supplement: true, provenance: 'incoming', complete: true, replayable: false, entries: [], observations: [] });
  try {
    await turnContext.run(capture, () => f.app.handle(event(question)));
    assert.equal(searches, 1);
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0]!, /公开检索.*(?:不可用|失败)/u);
    assert.match(f.sent[0]!, /1\. 稳定版\n2\. 预览版/u);
    assert.equal(capture.body.outcome?.reason, 'supplement-error');
    assert.equal(capture.body.outcome?.semantic, 'clarify');
    assert.equal(capture.body.outcome?.delivery, 'confirmed');
    assert.equal(f.store.state('42:101:1'), 'sent');
    await turnContext.run(capture, () => f.app.handle(event('2', 2)));
    const followup = capture.body.entries.filter(entry => entry.port === 'act').at(-1)?.input as { question: string };
    assert.match(followup.question, /云杉编辑器[\s\S]*用户选择：预览版/u);
  } finally { f.store.close(); }
});

for (const corrected of [true, false]) {
  test(`invalid citations get one semantic repair and ${corrected ? 'can recover' : 'remain blocked'}`, async () => {
    let step = 0;
    const f = fixture(evidence => ++step === 1 ? { kind: 'local-search', query: '值班' } : {
      kind: 'answered', text: step === 2 || !corrected ? 'FORGED_ANSWER' : '记录工单编号。',
      evidenceIds: step > 2 && corrected ? evidence.map(item => item.id) : ['invented-source'],
    });
    try {
      seed(f.store);
      await f.app.handle(event('值班要求是什么？'));
      assert.equal(f.calls[2]?.context.feedback?.code, 'invalid-citation');
      assert.equal(f.calls.length, 3);
      assert.doesNotMatch(f.sent[0]!, /FORGED_ANSWER|invented-source/);
      assert.match(f.sent[0]!, corrected ? /工单编号[\s\S]*来源/ : /无法核实/);
      assert.equal(f.sent.length, 1);
    } finally { f.store.close(); }
  });
}

for (const action of [{ kind: 'self-info', topic: 'runtime' }, { kind: 'contextual', basis: 'self', text: 'ARBITRARY_MODEL_CLAIM' }] as const) {
  test(`${action.kind} renders configured public identity`, async () => {
    const f = fixture(() => action, { publicInfo: { provider: 'synthetic-provider', configuredModel: 'synthetic-model' } });
    try {
      await f.app.handle(event('你现在使用什么模型？'));
      assert.match(f.sent[0]!, /synthetic-provider/);
      assert.match(f.sent[0]!, /synthetic-model/);
      assert.doesNotMatch(f.sent[0]!, /ARBITRARY_MODEL_CLAIM/);
      assert.equal(Object.hasOwn(f.calls[0]!.context, 'self'), false);
    } finally { f.store.close(); }
  });
}

test('missing public identity cannot be filled by arbitrary contextual model text', async () => {
  const f = fixture(() => ({ kind: 'contextual', basis: 'self', text: 'INVENTED_PROVIDER' }));
  try {
    await f.app.handle(event('你是什么模型？'));
    assert.match(f.sent[0]!, /没有可公开的模型配置/);
    assert.doesNotMatch(f.sent[0]!, /INVENTED_PROVIDER/);
  } finally { f.store.close(); }
});

for (const action of [{ kind: 'self-info', topic: 'runtime' }, { kind: 'self-info', topic: 'capabilities' }, { kind: 'contextual', basis: 'self', text: 'MODEL_BYPASS' }] as const) {
  test(`${action.kind} ${'topic' in action ? action.topic : action.basis} cannot answer an unresolved product question`, async () => {
    let step = 0;
    const f = fixture(() => ++step === 1 ? action : { kind: 'clarify', task: 'current', text: '请明确产品和版本。', options: ['软件版本', '项目版本'] }, { publicInfo: { provider: 'synthetic-provider', configuredModel: 'synthetic-model' } });
    try {
      await f.app.handle(event('不联网。这个版本最多能跑几个任务？'));
      assert.equal(f.calls[1]?.context.feedback?.code, 'acquisition-required');
      assert.match(f.sent[0]!, /1\. 软件版本\n2\. 项目版本/u);
      assert.doesNotMatch(f.sent[0]!, /synthetic-|MODEL_BYPASS|可用能力/);
      assert.equal(f.sent.length, 1);
    } finally { f.store.close(); }
  });
}

test('wrong self-info can recover through product retrieval and cite its task limit', async () => {
  let step = 0;
  const f = fixture(evidence => ++step === 1 ? { kind: 'self-info', topic: 'runtime' } : step === 2 ? { kind: 'local-search', query: '青枫高级版' } : { kind: 'answered', text: '青枫高级版最多同时运行 8 个任务。', evidenceIds: evidence.map(item => item.id) }, { publicInfo: { provider: 'synthetic-provider', configuredModel: 'synthetic-model' } });
  try {
    f.store.importSource(group, { key: 'capacity', title: '青枫高级版手册', text: '青枫高级版最多同时运行 8 个任务。', kind: 'local' });
    await f.app.handle(event('不联网。青枫高级版最多能跑几个任务？请给来源。'));
    assert.equal(f.calls[1]?.context.feedback?.code, 'acquisition-required');
    assert.match(f.sent[0]!, /8 个任务[\s\S]*来源[\s\S]*青枫高级版手册/);
    assert.doesNotMatch(f.sent[0]!, /synthetic-/);
  } finally { f.store.close(); }
});

test('persistent wrong self-info exhausts only the existing repair and emits no metadata', async () => {
  const f = fixture(() => ({ kind: 'self-info', topic: 'runtime' }), { publicInfo: { provider: 'synthetic-provider', configuredModel: 'synthetic-model' } });
  try {
    await f.app.handle(event('请你查询雁行专业版支持几个任务'));
    assert.equal(f.calls.length, 2);
    assert.doesNotMatch(f.sent[0]!, /synthetic-/);
    assert.equal(f.store.memory.snapshot({ selfId: '42', group, senderId: '7' }).interactions.length, 0);
  } finally { f.store.close(); }
});

for (const prohibition of ['不联网', '不上网', '不要联网', '无需上网', '请勿联网', '只查本地']) {
  test(`${prohibition} prevents actual proposed public search and URL reads`, async () => {
    let publicCalls = 0;
    let pageCalls = 0;
    let step = 0;
    const question = `${prohibition}。青枫高级版最多能跑几个任务？`;
    const f = fixture(() => ++step === 1 ? { kind: 'search', query: question } : { kind: 'read-url', url: requestedUrl }, { supplement: { async retrieve() { publicCalls++; return { kind: 'empty' }; } }, urlReader: { async read() { pageCalls++; return page(); } } });
    try {
      await f.app.handle(event(`${question} ${requestedUrl}`));
      assert.equal(publicCalls, 0);
      assert.equal(pageCalls, 0);
      assert.equal(f.sent.length, 1);
    } finally { f.store.close(); }
  });
}

test('preferences expose only current own group values and ignore invented model text', async () => {
  const f = fixture(() => ({ kind: 'contextual', basis: 'preferences', text: 'INVENTED_PREFERENCE' }));
  try {
    await f.app.handle(event('记住，回复简短', 1));
    await f.app.handle(event('记住，OTHER_PERSON_PRIVATE', 2, 8));
    await f.app.handle(event('记住，OTHER_GROUP_PRIVATE', 3, 7, 102));
    const preferenceId = f.store.memory.preferences({ selfId: '42', group, senderId: '7' })[0]!.id;
    await f.app.handle(event(`更新偏好 ${preferenceId} 回复使用中文`, 4));
    await f.app.handle(event('我保存了什么偏好？', 5));
    const reply = f.sent.at(-1)!;
    assert.match(reply, /回复使用中文/);
    assert.doesNotMatch(reply, /回复简短|OTHER_|INVENTED_PREFERENCE/);
    assert.deepEqual(f.calls.at(-1)?.context.preferences?.map(item => item.text), ['回复使用中文']);
  } finally { f.store.close(); }
});

test('source catalog is scoped to the current group and omits source paths', async () => {
  const f = fixture(() => ({ kind: 'source-list' }));
  try {
    seed(f.store);
    f.store.importSource(group, { key: 'C:\\private\\knowledge.md', title: '公开手册', text: '公开内容', kind: 'local' });
    f.store.importSource(groupScope('102'), { key: 'other', title: 'OTHER_GROUP_PRIVATE', text: '其他群内容', kind: 'local' });
    await f.app.handle(event('有哪些知识资料？'));
    assert.match(f.sent[0]!, /2 项/);
    assert.match(f.sent[0]!, /值班指南/);
    assert.doesNotMatch(f.sent[0]!, /OTHER_GROUP_PRIVATE|C:\\|private|knowledge\.md/);
  } finally { f.store.close(); }
});

const requestedUrl = 'https://example.org/article';
function page(): ReadUrlResult {
  return { kind: 'evidence', requestedUrl, finalUrl: requestedUrl, offset: 0, truncated: false,
    evidence: { id: 'url-current-page', title: '网页标题', locator: requestedUrl, text: '网页正文要求每天检查备份。', kind: 'web', url: requestedUrl } };
}

test('literal HTTPS URL is read before the model and the reply cites the fetched page', async () => {
  const reads: string[] = [];
  const f = fixture(evidence => {
    assert.deepEqual(reads, [requestedUrl]);
    assert.match(evidence[0]!.text, /每天检查备份/);
    return { kind: 'answered', text: '文章要求每天检查备份。', evidenceIds: [evidence[0]!.id] };
  }, { urlReader: { async read(url) { reads.push(url); return page(); } } });
  try {
    await f.app.handle(event(`总结这篇文章 ${requestedUrl}。`));
    assert.equal(f.calls.length, 1);
    assert.match(f.sent[0]!, /每天检查备份[\s\S]*来源[\s\S]*https:\/\/example.org\/article/);
    assert.equal(f.store.state('42:101:1'), 'sent');
  } finally { f.store.close(); }
});

test('failed literal URL reading gives a failure notice without model invocation or invented completion', async () => {
  const f = fixture(() => ({ kind: 'contextual', basis: 'user-text', text: 'FAKE_SUMMARY' }), {
    urlReader: { async read() { return { kind: 'failed', code: 'network' }; } },
  });
  try {
    await f.app.handle(event(`总结 ${requestedUrl}`));
    assert.equal(f.calls.length, 0);
    assert.match(f.sent[0]!, /未能读取[\s\S]*network/);
    assert.doesNotMatch(f.sent[0]!, /FAKE_SUMMARY|来源/);
    assert.equal(f.sent.length, 1);
  } finally { f.store.close(); }
});

test('a URL page with unread continuation discloses that the answer used only read segments', async () => {
  const f = fixture(evidence => ({ kind: 'answered', text: "全文要点：文章要求每天检查备份。原文标题写作 '全文要点'。", evidenceIds: [evidence[0]!.id] }), {
    urlReader: { async read() {
      const result = page();
      assert.equal(result.kind, 'evidence');
      return { ...result, nextOffset: result.evidence.text.length, truncated: false };
    } },
  });
  try {
    await f.app.handle(event(`总结 ${requestedUrl}`));
    assert.match(f.sent[0]!, /每天检查备份[\s\S]*来源/);
    assert.match(f.sent[0]!, /^[^\n]*已读[^\n]*\n/u);
    assert.doesNotMatch(f.sent[0]!, /全文要点：/u);
    assert.match(f.sent[0]!, /原文标题写作 '全文要点'/u);
  } finally { f.store.close(); }
});

test('a page read through the end can be summarized without a partial notice or duplicated URLs', async () => {
  const first = page();
  assert.equal(first.kind, 'evidence');
  const nextOffset = first.evidence.text.length;
  const f = fixture(evidence => evidence.length === 1
    ? { kind: 'read-url', url: requestedUrl, offset: nextOffset }
    : { kind: 'answered', text: '每天检查备份，并每周验证一次恢复。', evidenceIds: evidence.map(item => item.id) }, {
    urlReader: { async read(_url, offset) {
      return offset === nextOffset
        ? { ...first, offset: nextOffset, evidence: { ...first.evidence, id: 'url-end', locator: '恢复验证', text: '每周验证一次恢复。' } }
        : { ...first, nextOffset, evidence: { ...first.evidence, locator: '备份检查' } };
    } },
  });
  try {
    await f.app.handle(event(`总结整篇文章 ${requestedUrl}`));
    const reply = f.sent[0]!;
    assert.match(reply, /每天检查备份，并每周验证一次恢复/u);
    assert.doesNotMatch(reply, /已读取片段|仅依据已读|尚未读完/u);
    assert.equal(reply.split(requestedUrl).length - 1, 1);
    assert.match(reply, /备份检查[\s\S]*恢复验证/u);
  } finally { f.store.close(); }
});

test('receiving the end of a page cannot hide an unread gap', async () => {
  const first = page();
  assert.equal(first.kind, 'evidence');
  const tailOffset = first.evidence.text.length + 100;
  const f = fixture(evidence => evidence.length === 1
    ? { kind: 'read-url', url: requestedUrl, offset: tailOffset }
    : { kind: 'answered', text: '文档提示要验证恢复。', evidenceIds: evidence.map(item => item.id) }, {
    urlReader: { async read(_url, offset) {
      return offset === tailOffset
        ? { ...first, offset: tailOffset, evidence: { ...first.evidence, id: 'url-tail', text: '要验证恢复。' } }
        : { ...first, nextOffset: first.evidence.text.length };
    } },
  });
  try {
    await f.app.handle(event(`看一下 ${requestedUrl}`));
    assert.match(f.sent[0]!, /^[^\n]*已读[^\n]*\n/u);
    assert.match(f.sent[0]!, /要验证恢复/u);
  } finally { f.store.close(); }
});

test('an article overview reads a short page through its last section before drafting', async () => {
  const first = page();
  assert.equal(first.kind, 'evidence');
  const opening = '甲'.repeat(6000);
  const ending = '结论：恢复验证必须每周一次。';
  const f = fixture(evidence => ({
    kind: 'answered',
    text: evidence.some(item => item.text.includes(ending)) ? '恢复验证必须每周一次。' : '目前只看到开头。',
    evidenceIds: evidence.map(item => item.id),
  }), {
    urlReader: { async read(_url, offset) {
      const metadata = { textLength: opening.length + ending.length, sections: [{ title: '结论', offset: opening.length }] };
      return offset === opening.length
        ? { ...first, ...metadata, offset, evidence: { ...first.evidence, id: 'url-eof', text: ending } }
        : { ...first, ...metadata, nextOffset: opening.length, evidence: { ...first.evidence, text: opening } };
    } },
  });
  try {
    await f.app.handle(event(`总结整篇文章 ${requestedUrl}`));
    assert.match(f.sent[0]!, /恢复验证必须每周一次/u);
    assert.doesNotMatch(f.sent[0]!, /尚未读完|仅依据已读|依据已读取片段/u);
  } finally { f.store.close(); }
});

test('a long article overview samples later sections and discloses incomplete coverage', async () => {
  const first = page();
  assert.equal(first.kind, 'evidence');
  const textLength = 42000;
  const sections = [
    { title: '摘要', offset: 0 },
    { title: '部署流程', offset: 10000 },
    { title: '运行维护', offset: 22000 },
    { title: '恢复验证', offset: 35000 },
  ];
  const f = fixture(evidence => ({
    kind: 'answered',
    text: evidence.some(item => item.text.includes('恢复验证')) ? '后段介绍恢复验证。' : '目前只看到开头。',
    evidenceIds: evidence.map(item => item.id),
  }), {
    urlReader: { async read(_url, offset = 0) {
      const title = sections.find(section => section.offset === offset)?.title ?? '章节正文';
      return {
        ...first, offset, textLength, sections, nextOffset: offset + 6000,
        evidence: { ...first.evidence, id: `url-${offset}`, locator: title, text: title.padEnd(6000, '甲') },
      };
    } },
  });
  try {
    await f.app.handle(event(`讲解这篇文章 ${requestedUrl}`));
    const reply = f.sent[0]!;
    assert.match(reply, /^[^\n]*已读[^\n]*\n/u);
    assert.match(reply, /后段介绍恢复验证/u);
    assert.equal(reply.split(requestedUrl).length - 1, 1);
  } finally { f.store.close(); }
});

test('a focused bootstrap reserves the actual fragment and rejects a duplicate read', async () => {
  const first = page();
  assert.equal(first.kind, 'evidence');
  const focusedOffset = 9000;
  let modelSteps = 0;
  let reads = 0;
  const f = fixture(evidence => ++modelSteps === 1
    ? { kind: 'read-url', url: requestedUrl, offset: focusedOffset }
    : { kind: 'answered', text: '每天检查备份。', evidenceIds: evidence.map(item => item.id) }, {
    urlReader: { async read() { reads++; return { ...first, offset: focusedOffset }; } },
  });
  try {
    await f.app.handle(event(`这篇文章的备份要求是什么？ ${requestedUrl}`));
    assert.match(f.sent[0]!, /每天检查备份/u);
    assert.equal(reads, 1);
  } finally { f.store.close(); }
});

test('model read-url cannot fetch a URL absent from the user request and acquired evidence', async () => {
  const reads: string[] = [];
  let step = 0;
  const f = fixture(() => ++step === 1 ? { kind: 'read-url', url: 'https://unprovided.example/secret' } : { kind: 'chat', text: '请提供文章链接。' }, {
    urlReader: { async read(url) { reads.push(url); return page(); } },
  });
  try {
    await f.app.handle(event('请看文章'));
    assert.deepEqual(reads, []);
    assert.equal(f.calls[1]?.context.lastToolResult, 'denied');
    assert.equal(f.calls[1]?.context.feedback?.code, 'tool-result');
    assert.match(f.sent[0]!, /提供文章链接/);
  } finally { f.store.close(); }
});

test('short explicit translation accepts contextual user text', async () => {
  const f = fixture(() => ({ kind: 'contextual', basis: 'user-text', text: 'Hello.' }));
  try {
    await f.app.handle(event('请翻译这句话：你好'));
    assert.equal(f.sent[0], 'Hello.');
    assert.equal(f.calls.length, 1);
  } finally { f.store.close(); }
});

for (const task of [
  { basis: 'user-text', question: '请改写下面文字：每天早上先检查备份记录，然后开始当天工作。', answer: '每天开工前，请先核对备份记录。' },
  { basis: 'creative', question: '请写一个故事，主角是一只小猫。', answer: '小猫沿着月光走进了花园。' },
] as const) {
  test(`explicit ${task.basis} task accepts contextual output without invented citations`, async () => {
    const f = fixture(() => ({ kind: 'contextual', basis: task.basis, text: task.answer }));
    try {
      await f.app.handle(event(task.question));
      assert.equal(f.sent[0], task.answer);
      assert.equal(f.calls.length, 1);
    } finally { f.store.close(); }
  });

  test(`${task.basis} cannot bypass evidence acquisition for an external factual question`, async () => {
    const f = fixture(() => ({ kind: 'contextual', basis: task.basis, text: 'UNSUPPORTED_FACT' }));
    try {
      await f.app.handle(event('今天的国际新闻有哪些？'));
      assert.equal(f.calls.length, 2);
      assert.equal(f.calls[1]?.context.feedback?.code, 'acquisition-required');
      assert.doesNotMatch(f.sent[0]!, /UNSUPPORTED_FACT/);
      assert.match(f.sent[0]!, /无法确认[\s\S]*依据/);
    } finally { f.store.close(); }
  });
}

test('challenge URL read failure explains the block in Chinese without guessing or invoking the model', async () => {
  const f = fixture(() => ({ kind: 'contextual', basis: 'user-text', text: 'FAKE_SUMMARY' }), {
    urlReader: { async read() { return { kind: 'failed', code: 'challenge' }; } },
  });
  try {
    await f.app.handle(event(`总结 ${requestedUrl}`));
    assert.equal(f.calls.length, 0);
    assert.match(f.sent[0]!, /未能读取[\s\S]*安全验证或反爬拦截（challenge）/);
    assert.match(f.sent[0]!, /未能获取网页原文[\s\S]*没有可用依据确认[\s\S]*不会凭空猜测/);
    assert.doesNotMatch(f.sent[0]!, /FAKE_SUMMARY|来源|知识库/);
    assert.equal(f.sent.length, 1);
  } finally { f.store.close(); }
});
