import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenAIModel, CommandCodeModel } from '../src/model/model.ts';
import type { AgentContext } from '../src/agent/domain.ts';
import { openaiResponse } from './fixtures/openai-response.ts';

test('both provider requests keep memory in bounded user data and system rules stable', async () => {
  for (const provider of ['openai', 'commandcode']) {
    const captured: { system: string; user: string }[] = [];
    const request: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      const messages: { role: string; content: string | { text: string }[] }[] = body.messages ?? body.input;
      const user = messages.find(message => message.role === 'user')!.content;
      captured.push({ system: JSON.stringify(messages.filter(message => ['system', 'developer'].includes(message.role))), user: typeof user === 'string' ? user : user.map(part => part.text).join('') });
      return provider === 'openai' ? openaiResponse({ kind: 'unknown' }) : Response.json({ choices: [{ message: { content: '{"kind":"unknown"}' }, finish_reason: 'stop' }] });
    };
    const config = { apiKey: 'synthetic-key', model: 'synthetic', baseUrl: 'https://example.invalid' };
    const model = provider === 'openai' ? new OpenAIModel(config, request) : new CommandCodeModel(config, request);
    const context: AgentContext = { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [], now: 1800000000000, preferences: [{ id: 'p-1', text: 'PRIVATE_ACTIVE_PREFERENCE' }], recalled: [{ id: 'm-1', question: 'PRIVATE_HISTORY', reply: '历史回复', confirmedAt: 1799999900000, messageId: '1', replyMessageId: '2', evidenceIds: [], questionOffset: 0, replyOffset: 0 }] };
    await model.act('回忆过去的讨论', [], 1, context);
    await model.act('新问题', [], 2, { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: ['history-search'], lastToolResult: 'empty', now: context.now });
    assert.equal(captured[0]!.system, captured[1]!.system);
    assert.doesNotMatch(captured[0]!.system, /PRIVATE_ACTIVE_PREFERENCE|PRIVATE_HISTORY/);
    const first = JSON.parse(captured[0]!.user), next = JSON.parse(captured[1]!.user);
    assert.equal(first.execution.step, 1);
    assert.equal(next.execution.step, 2);
    assert.equal(first.preferences[0].text, 'PRIVATE_ACTIVE_PREFERENCE');
    assert.equal(first.recalled[0].question, 'PRIVATE_HISTORY');
    assert.equal(next.preferences, undefined);
    assert.equal(next.recalled, undefined);
    await assert.rejects(model.act('超限', [], 3, { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [], preferences: [{ id: 'p-a', text: 'a'.repeat(1500) }, { id: 'p-b', text: 'b'.repeat(1500) }] }));
    assert.equal(captured.length, 2);
  }
});
