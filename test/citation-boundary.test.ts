import { syntheticReadyTaskChoice } from './fixtures/task-choice.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasValidAnswerEvidence, hasValidReferences } from '../src/agent/answer-evidence.ts';
import { Assistant } from '../src/agent/assistant.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import type { AnswerModel } from '../src/agent/domain.ts';

const group = groupScope('101');
const event = (messageId = 1) => ({ post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: 7, message_id: messageId,
  message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '引用资料说明什么？' } }] });

function fixture(model: AnswerModel) {
  const store = new KnowledgeStore(':memory:');
  store.importSource(group, { key: 'guide', title: '引用资料', text: '引用必须使用实际来源。', kind: 'local' });
  const sent: string[] = [];
  const app = new Assistant({ store, model, selfId: '42', groups: new Set([group]), transport: { async send(_question, text) {
    sent.push(text); return { kind: 'confirmed', messageId: 'confirmed' };
  } } });
  return { store, app, sent };
}

test('shared citation validation rejects complete and incomplete provider syntax and scoped handles', () => {
  const ids = ['source'];
  for (const text of ['说明citesource', '说明cite', '说明source', '说明', '说明 0123456789abcdef/web:source', '说明 0123456789ABCDEF/source']) {
    assert.equal(hasValidReferences(text, ids, ids), false, text);
    assert.equal(hasValidAnswerEvidence(text, ids, [{ id: 'source', title: 'Title', locator: 'Body', text: 'Body', kind: 'local' }]), false, text);
  }
  assert.equal(hasValidReferences('cite 是一个普通英文单词。', ids, ids), true);
  assert.equal(hasValidReferences('普通私用符号\uE300仍可出现。', ids, ids), true);
  assert.equal(hasValidReferences('普通回答。', ['missing'], ids), false);
  assert.equal(hasValidReferences('普通回答。', [], ids), false);
  for (const text of ['https://example.com', 'file:///guide', 'C:\\private\\guide', '\\\\server\\guide']) assert.equal(hasValidReferences(text, ids, ids), false);
});

for (const corrected of [true, false]) test(`cited agent reply ${corrected ? 'repairs' : 'blocks'} provider syntax within one correction`, async () => {
  let calls = 0;
  const f = fixture({ resolveTask: syntheticReadyTaskChoice,
    async answer() { throw new Error('Agent only'); },
    async act(_question, evidence, _step, context) {
      calls++;
      if (calls === 1) return { kind: 'local-search', query: '引用' };
      if (calls === 3) assert.equal(context.feedback?.code, 'invalid-citation');
      return { kind: 'answered', text: calls === 3 && corrected ? '引用必须使用实际来源。' : '引用必须使用实际来源。cite0123456789abcdef/source', evidenceIds: evidence.map(item => item.id) };
    },
  });
  try {
    await f.app.handle(event());
    assert.equal(calls, 3);
    assert.equal(f.sent.length, 1);
    assert.doesNotMatch(f.sent[0]!, /[\uE200-\uE202]|0123456789abcdef/u);
    assert.match(f.sent[0]!, corrected ? /实际来源[\s\S]*来源\n\[1\] 引用资料/u : /无法核实/u);
    assert.equal(f.store.memory.snapshot({ selfId: '42', group, senderId: '7' }).timeline?.at(-1)?.state, corrected ? 'confirmed-answer' : 'confirmed-notice');
  } finally { f.store.close(); }
});

test('answer-only path cannot publish provider citation metadata', async () => {
  const f = fixture({ async answer(_question, evidence) {
    return { kind: 'answered', text: '引用必须使用实际来源。cite0123456789abcdef/source', evidenceIds: evidence.map(item => item.id) };
  } });
  try {
    await f.app.handle(event());
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0]!, /无法核实/u);
    assert.doesNotMatch(f.sent[0]!, /[\uE200-\uE202]|0123456789abcdef/u);
  } finally { f.store.close(); }
});

test('history recall shares the same provider syntax rejection and can repair', async () => {
  let calls = 0;
  const f = fixture({ resolveTask: syntheticReadyTaskChoice,
    async answer() { throw new Error('Agent only'); },
    async act(_question, _evidence, _step, context) {
      calls++;
      if (calls === 1) return { kind: 'history-search', query: '引用' };
      if (calls === 3) assert.equal(context.feedback?.code, 'invalid-citation');
      return { kind: 'recalled', text: calls === 2 ? '此前说过引用。cite0123456789abcdef/history' : '此前说过引用。', historyIds: context.recalled!.map(hit => hit.id) };
    },
  });
  try {
    const previous = { key: '42:101:old', group, senderId: '7', messageId: 'old', text: '引用怎么做' };
    f.store.claim(previous); f.store.transition(previous.key, 'processing', 'sending');
    f.store.confirmSent(previous, '42', undefined, Date.now(), { text: '引用必须对应实际资料。', messageId: 'old-reply', evidenceIds: [] });
    await f.app.handle(event(2));
    assert.equal(calls, 3);
    assert.match(f.sent[0]!, /此前说过引用[\s\S]*历史记录/u);
    assert.doesNotMatch(f.sent[0]!, /[\uE200-\uE202]|0123456789abcdef/u);
  } finally { f.store.close(); }
});

test('answer evidence permits URLs grounded in cited evidence while blocking ungrounded and uncited URLs', () => {
  const cited = {
    id: 'web:issue-72',
    title: '求一个 linux.do 注册邀请码 · Issue #72',
    locator: '公开网页',
    text: '官方自助申请入口：https://invite.linuxdo.org/ ，通过该链接提交申请即可。',
    kind: 'web' as const,
    url: 'https://github.com/linux-do/override/issues/72',
  };
  const uncited = {
    id: 'web:other',
    title: '其他页面',
    locator: '公开网页',
    text: '另有入口 https://other.example/hidden',
    kind: 'web' as const,
    url: 'https://other.example/page',
  };
  assert.equal(hasValidAnswerEvidence('官方自助申请入口：https://invite.linuxdo.org/ 。', ['web:issue-72'], [cited, uncited]), true);
  assert.equal(hasValidAnswerEvidence('已读取 https://github.com/linux-do/override/issues/72 正文。', ['web:issue-72'], [cited, uncited]), true);
  assert.equal(hasValidAnswerEvidence('详见 https://ungrounded.example/fake 。', ['web:issue-72'], [cited, uncited]), false);
  assert.equal(hasValidAnswerEvidence('详见 https://other.example/hidden 。', ['web:issue-72'], [cited, uncited]), false);
  assert.equal(hasValidAnswerEvidence('详见 file:///etc/passwd 。', ['web:issue-72'], [cited, uncited]), false);
  assert.equal(hasValidAnswerEvidence('详见 C:\\private\\note.txt 。', ['web:issue-72'], [cited, uncited]), false);
});
