import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Assistant } from '../src/assistant.ts';
import { KnowledgeStore } from '../src/store.ts';
import { groupScope } from '../src/domain.ts';
import type { AgentAction, AgentContext, AnswerModel } from '../src/domain.ts';
import { groundedMessages, agentInstructions } from '../src/model.ts';

const group = groupScope('101');
const event = (id: number, text: string) => ({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, group_id: 101, message_id: id, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }] });

test('follow-up uses model query and can recover from an empty local search', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-context-search-'));
  const store = new KnowledgeStore(join(dir, 'db.sqlite'));
  const replies: string[] = [];
  const queries: string[] = [];
  const retrieve = store.retrieve.bind(store);
  store.retrieve = (scope, query, limit) => { queries.push(query); return retrieve(scope, query, limit); };
  const model: AnswerModel = {
    async answer() { return { kind: 'unknown' }; },
    async act(question, evidence, step, context) {
      if (question === '先聊两种记忆') return { kind: 'chat', text: '可以继续问长期记忆。' };
      assert.match(JSON.stringify(context.conversation), /长期记忆/);
      if (step === 1) return { kind: 'local-search', query: 'nohitXYZ' } as AgentAction;
      if (step === 2) { assert.equal(context.lastToolResult, 'empty'); return { kind: 'local-search', query: '持久化' } as AgentAction; }
      assert.equal(context.lastToolResult, 'evidence');
      assert(evidence.some(item => /数据库/.test(item.text)));
      return { kind: 'answered', text: '可以存入数据库。', evidenceIds: [evidence[0]!.id] };
    },
  };
  try {
    store.importSource(group, { key: 'memory', title: '实现指南', text: '持久化可以使用数据库。', kind: 'local' });
    const app = new Assistant({ store, model, selfId: '42', groups: new Set([group]), transport: { async send(_q, text) { replies.push(text); return { kind: 'confirmed', messageId: 'ok' }; } } });
    await app.handle(event(1, '先聊两种记忆'));
    await app.handle(event(2, '那后者怎么做'));
    assert.deepEqual(queries, ['nohitXYZ', '持久化']);
    assert.match(replies[1]!, /数据库/);
    assert.match(replies[1]!, /来源/);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('system instructions stay stable while request JSON carries step and tool status', () => {
  const first: AgentContext = { toolsUsed: [], conversation: { history: [] } };
  const next: AgentContext = { toolsUsed: ['local-search'], lastToolResult: 'empty', conversation: { history: [] } };
  assert.equal(agentInstructions(1, first), agentInstructions(2, next));
  const request = groundedMessages('追问', [], next);
  assert.match(request[1].content, /local-search/);
  assert.match(request[1].content, /empty/);
});

test('local search reports exhausted budget honestly and does not execute a fourth query', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-search-budget-'));
  const store = new KnowledgeStore(join(dir, 'db.sqlite'));
  const seen: string[] = [];
  store.retrieve = (_scope, query) => { seen.push(query); return []; };
  const model: AnswerModel = { async answer() { return { kind: 'unknown' }; }, async act(_q, _e, step, context) {
    if (step < 5) return { kind: 'local-search', query: `distinct-query-${step}` };
    assert.equal(context.lastToolResult, 'budget-exhausted');
    return { kind: 'unknown' };
  } };
  try {
    const app = new Assistant({ store, model, selfId: '42', groups: new Set([group]), transport: { async send() { return { kind: 'confirmed', messageId: 'ok' }; } } });
    assert.equal((await app.handle(event(1, '合成问题'))).kind, 'replied');
    assert.equal(seen.length, 3);
    assert(!seen.includes('distinct-query-4'));
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
