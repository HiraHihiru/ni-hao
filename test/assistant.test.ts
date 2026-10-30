import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { groupScope } from '../src/domain.ts';
import type { AnswerModel, Evidence, Transport } from '../src/domain.ts';
import { KnowledgeStore } from '../src/store.ts';
import { Assistant } from '../src/assistant.ts';
import { DemoModel, CommandCodeModel } from '../src/model.ts';

const group = groupScope('101');
function event(messageId = 9, groupId = 101, addressed = true, userId = 7) {
  return { post_type: 'message', message_type: 'group', self_id: 42, user_id: userId, message_id: messageId, group_id: groupId,
    message: [...(addressed ? [{ type: 'at', data: { qq: '42' } }] : []), { type: 'text', data: { text: 'Agent memory 长期记忆怎么做？' } }] };
}

function fixture(model: AnswerModel = new DemoModel(), transport?: Transport) {
  const directory = mkdtempSync(join(tmpdir(), 'assistant-test-'));
  const store = new KnowledgeStore(join(directory, 'store.sqlite'));
  const sent: string[] = [];
  store.importSource(group, { key: 'public-guide', title: 'Agent memory', text: '# Agent memory\n\n## 长期记忆\n长期记忆保留跨会话信息，短期上下文只保留本轮信息。', kind: 'local' });
  const app = new Assistant({ store, model, groups: new Set([group]), selfId: '42', transport: transport ?? { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: '1' }; } } });
  return { store, app, sent, close() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('imported knowledge answers a group mention with a real source locator', async () => {
  const f = fixture();
  try { const result = await f.app.handle(event()); assert.equal(result.kind, 'replied'); assert.match(f.sent[0]!, /长期记忆/); assert.match(f.sent[0]!, /来源/); assert.match(f.sent[0]!, /Agent memory/); } finally { f.close(); }
});

test('ordinary, foreign-group, self and duplicate events do not produce extra replies', async () => {
  const f = fixture();
  try {
    for (const value of [event(1, 102), event(2, 101, false), event(3, 101, true, 42)]) assert.equal((await f.app.handle(value)).kind, 'ignored');
    await Promise.all([f.app.handle(event()), f.app.handle(event())]); assert.equal(f.sent.length, 1);
    assert.equal((await f.app.handle(event())).kind, 'duplicate');
  } finally { f.close(); }
});

test('another group private evidence is excluded before model invocation', async () => {
  let captured: readonly Evidence[] = [];
  const f = fixture({ async answer(_q, evidence) { captured = evidence; return { kind: 'unknown' }; } });
  try { f.store.importSource(groupScope('102'), { key: 'secret', title: 'secret', text: 'Agent memory PRIVATE_SYNTHETIC_SECRET', kind: 'local' }); await f.app.handle(event()); assert(captured.length > 0); assert(!JSON.stringify(captured).includes('PRIVATE_SYNTHETIC_SECRET')); } finally { f.close(); }
});

test('unknown citations do not publish model text or forged links', async () => {
  const f = fixture({ async answer() { return { kind: 'answered', text: 'FABRICATED_ANSWER', evidenceIds: ['missing'] }; } });
  try { await f.app.handle(event()); assert(!f.sent[0]!.includes('FABRICATED_ANSWER')); assert.match(f.sent[0]!, /无法核实/); } finally { f.close(); }
});

test('unused evidence is absent from displayed citations', async () => {
  const f = fixture();
  try { f.store.importSource(group, { key: 'other', title: 'Unused memory guide', text: 'memory 还有其他信息。', kind: 'local' }); await f.app.handle(event()); assert(!f.sent[0]!.includes('Unused memory guide')); } finally { f.close(); }
});

test('model failure is different from insufficient evidence', async () => {
  const f = fixture({ async answer() { throw new Error('sensitive-provider-diagnostic'); } });
  try { await f.app.handle(event()); assert.match(f.sent[0]!, /暂时不可用/); assert(!f.sent[0]!.includes('sensitive-provider-diagnostic')); } finally { f.close(); }
});

test('ambiguous send is recorded and is never automatically repeated', async () => {
  let attempts = 0;
  const f = fixture(new DemoModel(), { async send() { attempts++; return { kind: 'unknown' }; } });
  try { assert.equal((await f.app.handle(event())).kind, 'uncertain'); await f.app.handle(event()); await f.app.recover(); assert.equal(attempts, 1); assert.equal(f.store.state('42:101:9'), 'uncertain'); } finally { f.close(); }
});

test('CommandCode receives only the current question and bounded evidence', async () => {
  let requestBody = '';
  const model = new CommandCodeModel({ apiKey: 'synthetic-key', baseUrl: 'https://example.org/v1', model: 'synthetic-model' }, async (_input, init) => {
    requestBody = String(init?.body);
    return Response.json({ choices: [{ message: { content: JSON.stringify({ kind: 'answered', text: '有依据的回答', evidenceIds: ['e1'] }) } }] });
  });
  const result = await model.answer('memory 怎么用', [{ id: 'e1', title: 'Memory', locator: 'section 1', text: '必要片段', kind: 'local' }]);
  assert.equal(result.kind, 'answered'); assert.match(requestBody, /必要片段/); assert(!requestBody.includes('synthetic-key')); assert(!requestBody.includes('group_id'));
});

test('citation headings never expose local absolute paths', async () => {
  const f = fixture();
  try {
    f.store.importSource(group, { key: 'public-guide', title: 'Agent memory', text: '# Agent memory\n\n## C:\\Users\\Alice\\private.md\n长期记忆保存跨会话信息。', kind: 'local' });
    await f.app.handle(event()); assert.match(f.sent[0]!, /来源/); assert(!f.sent[0]!.includes('C:\\Users')); assert(!f.sent[0]!.includes('Alice'));
  } finally { f.close(); }
});

test('oversized evidence cannot cross the model request boundary', async () => {
  let called = false;
  const model = new CommandCodeModel({ apiKey: 'synthetic-key', model: 'model', baseUrl: 'https://example.org' }, async () => { called = true; return Response.json({}); });
  await assert.rejects(model.answer('memory', [{ id: 'id', title: 'title', locator: 'section', text: 'x'.repeat(4001), kind: 'local' }]));
  assert.equal(called, false);
});

test('partial knowledge is retained when web evidence completes the answer', async () => {
  const f = fixture();
  const seen: (readonly Evidence[])[] = [];
  let calls = 0;
  const sent: string[] = [];
  const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42',
    model: { async answer(_q, evidence) { calls++; seen.push([...evidence]); return calls === 1 ? { kind: 'need-more' } : { kind: 'answered', text: '综合本地与公开信息的回答。', evidenceIds: evidence.map(item => item.id) }; } },
    supplement: { async retrieve() { return { kind: 'evidence', evidence: [{ id: 'web-id', title: '公开资料', locator: '网页', text: '公开记忆设计说明', kind: 'web', url: 'https://example.org/memory' }] }; } },
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'r' }; } },
  });
  try { await app.handle(event()); assert(seen.some(items => items.some(item => item.kind === 'local') && items.some(item => item.kind === 'web'))); assert.equal(sent.length, 1); assert.match(sent[0]!, /https:\/\/example.org\/memory/); } finally { f.close(); }
});

test('a search service failure is not presented as no reliable information', async () => {
  const f = fixture(); const sent: string[] = [];
  const app = new Assistant({ store: f.store, groups: new Set([group]), selfId: '42', model: { async answer() { return { kind: 'need-more' }; } }, supplement: { async retrieve() { return { kind: 'failed' }; } }, transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'r' }; } } });
  try { await app.handle(event()); assert.match(sent[0]!, /暂时不可用/); } finally { f.close(); }
});

test('untrusted page titles cannot add fabricated citation links', async () => {
  const f = fixture();
  try {
    f.store.importSource(group, { key: 'public-guide', title: 'Agent memory | https://attacker.example/fake', text: '长期记忆保存跨会话信息。', kind: 'web', url: 'https://example.org/real' });
    await f.app.handle(event()); assert(!f.sent[0]!.includes('attacker.example')); assert.match(f.sent[0]!, /https:\/\/example.org\/real/);
  } finally { f.close(); }
});
