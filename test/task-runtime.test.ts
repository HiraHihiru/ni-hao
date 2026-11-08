import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Assistant } from '../src/assistant.ts';
import { KnowledgeStore } from '../src/store.ts';
import { groupScope } from '../src/domain.ts';
import type { AgentAction, AgentContext, AnswerModel, Evidence } from '../src/domain.ts';
import type { UrlReader, ReadUrlResult } from '../src/url-reader.ts';

const group = groupScope('101');
type Decision = (evidence: readonly Evidence[], context: AgentContext) => AgentAction;

function event(text: string, messageId = 1, userId = 7, groupId = 101) {
  return { post_type: 'message', message_type: 'group', self_id: 42, user_id: userId, message_id: messageId, group_id: groupId,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }] };
}

function fixture(decide: Decision, options: { publicInfo?: AnswerModel['publicInfo']; urlReader?: Pick<UrlReader, 'read'> } = {}) {
  const store = new KnowledgeStore(':memory:');
  const sent: string[] = [];
  const calls: { evidence: readonly Evidence[]; context: AgentContext }[] = [];
  const model: AnswerModel = {
    ...(options.publicInfo ? { publicInfo: options.publicInfo } : {}),
    async answer() { throw new Error('Agent turns must use act'); },
    async act(_question, evidence, _step, context) {
      calls.push(structuredClone({ evidence, context }));
      return decide(evidence, context);
    },
  };
  const app = new Assistant({ store, model, selfId: '42', groups: new Set([group, groupScope('102')]),
    ...(options.urlReader ? { urlReader: options.urlReader } : {}),
    transport: { async send(_question, text) { sent.push(text); return { kind: 'confirmed', messageId: String(sent.length) }; } },
  });
  return { store, app, sent, calls };
}

function seed(store: KnowledgeStore) {
  store.importSource(group, { key: 'guide', title: '值班指南', text: '值班交接必须记录工单编号。', kind: 'local' });
}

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
      assert.equal(f.calls[0]?.context.self?.configuredModel, 'synthetic-model');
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
  const f = fixture(evidence => ({ kind: 'answered', text: '文章要求每天检查备份。', evidenceIds: [evidence[0]!.id] }), {
    urlReader: { async read() {
      const result = page();
      assert.equal(result.kind, 'evidence');
      return { ...result, nextOffset: result.evidence.text.length, truncated: false };
    } },
  });
  try {
    await f.app.handle(event(`总结 ${requestedUrl}`));
    assert.match(f.sent[0]!, /每天检查备份[\s\S]*来源/);
    assert.match(f.sent[0]!, /已读取片段/);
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
