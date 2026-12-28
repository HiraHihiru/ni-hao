import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenAIModel } from '../src/model/model.ts';
import type { AgentContext } from '../src/agent/domain.ts';
import { nativeResponse } from './fixtures/openai-native-response.ts';

const config = {
  apiKey: 'fixture-key',
  model: 'gpt-6-luna',
  baseUrl: 'https://fixture.invalid/v1',
  toolMode: 'native' as const,
};

const context: AgentContext = {
  toolPolicy: { publicWeb: 'allowed' },
  toolsUsed: [],
};

const EXPECTED_TOOLS = [
  'local_search',
  'read_local_source',
  'public_search',
  'history_search',
  'history_read',
  'read_url',
  'read_group_file',
  'read_forward_msg',
  'read_recent_image',
  'self_info',
  'source_list',
  'recent_group_context',
  'group_chat_search',
  'remember_preference',
  'update_preference',
  'forget_preference',
  'reply_answer',
  'reply_clarify',
  'reply_chat',
  'reply_unknown',
  'reply_recalled',
  'reply_contextual',
] as const;

function hasKeyRecursive(value: unknown, targetKey: string): boolean {
  if (Array.isArray(value)) return value.some(item => hasKeyRecursive(item, targetKey));
  if (typeof value !== 'object' || value === null) return false;
  for (const [key, entry] of Object.entries(value)) {
    if (key === targetKey || hasKeyRecursive(entry, targetKey)) return true;
  }
  return false;
}

test('all 22 native wire schemas omit $schema, stay flat, and preserve field descriptions', async () => {
  const requests: Array<{ tools?: Array<{ name: string; description?: string; parameters?: Record<string, unknown> }> }> = [];
  const model = new OpenAIModel(config, async (_input, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return nativeResponse([{ id: 'call_chat', name: 'reply_chat', input: { text: '你好。' } }]);
  });

  const result = await model.forTurn().act!('你好', [], 1, context);
  assert.deepEqual(result, { kind: 'chat', text: '你好。' });

  const tools = requests[0]?.tools ?? [];
  assert.equal(tools.length, 22);
  assert.deepEqual(tools.map(t => t.name).sort(), [...EXPECTED_TOOLS].sort());

  for (const tool of tools) {
    const schema = tool.parameters;
    assert.ok(schema && typeof schema === 'object', `${tool.name} should have parameters schema`);
    assert.equal(schema.type, 'object', `${tool.name} should export an object schema`);
    assert.equal(hasKeyRecursive(schema, '$schema'), false, `${tool.name} must not contain $schema`);
    assert.equal(hasKeyRecursive(schema, '$defs'), false, `${tool.name} must not contain $defs`);
    assert.equal(hasKeyRecursive(schema, 'definitions'), false, `${tool.name} must not contain definitions`);
    assert.equal(hasKeyRecursive(schema, '$ref'), false, `${tool.name} must not contain $ref`);
    assert.ok(typeof tool.description === 'string' && tool.description.trim().length > 0, `${tool.name} should preserve description`);
  }

  const byName = new Map(tools.map(t => [t.name, t.parameters as { properties?: Record<string, { description?: unknown }> }]));
  const expectedDescriptions: Array<[string, string[]]> = [
    ['local_search', ['query']],
    ['read_local_source', ['source', 'offset', 'focus', 'find']],
    ['public_search', ['query']],
    ['history_search', ['query', 'after', 'before']],
    ['history_read', ['id', 'offset']],
    ['read_url', ['url', 'offset', 'focus', 'find']],
    ['read_group_file', ['fileRef', 'offset', 'focus', 'find']],
    ['read_forward_msg', ['forwardRef', 'offset', 'find']],
    ['read_recent_image', ['imageRef']],
    ['self_info', ['topic']],
    ['recent_group_context', ['minutes', 'limit', 'cursor']],
    ['remember_preference', ['text']],
    ['update_preference', ['id', 'text']],
    ['forget_preference', ['target']],
    ['reply_answer', ['text', 'evidenceIds']],
    ['reply_clarify', ['task', 'text', 'options']],
    ['reply_chat', ['text']],
    ['reply_recalled', ['text', 'historyIds']],
    ['reply_contextual', ['basis', 'text']],
  ];

  for (const [toolName, fields] of expectedDescriptions) {
    const props = byName.get(toolName)?.properties;
    assert.ok(props, `${toolName} should expose properties`);
    for (const field of fields) {
      assert.equal(typeof props[field]?.description, 'string', `${toolName}.${field} should preserve description`);
      assert.ok((props[field]?.description as string).trim().length > 0, `${toolName}.${field} description should be non-empty`);
    }
  }
});

test('wireTool validation preserves field-level Zod repair feedback on invalid tool arguments', async () => {
  const requests: Array<{ input?: Array<{ type?: string; call_id?: string; output?: string }> }> = [];
  const responses = [
    nativeResponse([{ id: 'bad_pref', name: 'remember_preference', input: { text: '使用要点列表', id: '' } }]),
    nativeResponse([{ id: 'bad_search', name: 'local_search', input: { query: '   ' } }]),
    nativeResponse([{ id: 'ok_chat', name: 'reply_chat', input: { text: '已收到。' } }]),
  ];
  const model = new OpenAIModel(config, async (_input, init) => {
    requests.push(JSON.parse(String(init?.body)));
    const next = responses.shift();
    assert.ok(next, 'expected fixture response');
    return next;
  });

  const turn = model.forTurn();
  const step1 = await turn.act!('以后用要点', [], 1, context);
  assert.equal(step1.kind, 'invalid');

  const step2 = await turn.act!('以后用要点', [], 2, { ...context, lastActionInvalid: true });
  assert.equal(step2.kind, 'invalid');

  const step3 = await turn.act!('以后用要点', [], 3, { ...context, lastActionInvalid: true });
  assert.deepEqual(step3, { kind: 'chat', text: '已收到。' });

  const prefOut = requests[1]?.input?.find(i => i.type === 'function_call_output' && i.call_id === 'bad_pref');
  assert.ok(prefOut?.output, 'expected function_call_output for bad_pref');
  const prefFeedback = JSON.parse(prefOut.output).feedback as { code?: string; message?: string };
  assert.equal(prefFeedback.code, 'invalid-action');
  assert.ok(prefFeedback.message?.includes('remember_preference'));
  assert.ok(prefFeedback.message?.includes('id'));

  const searchOut = requests[2]?.input?.find(i => i.type === 'function_call_output' && i.call_id === 'bad_search');
  assert.ok(searchOut?.output, 'expected function_call_output for bad_search');
  const searchFeedback = JSON.parse(searchOut.output).feedback as { code?: string; message?: string };
  assert.equal(searchFeedback.code, 'invalid-action');
  assert.ok(searchFeedback.message?.includes('local_search'));
  assert.ok(searchFeedback.message?.includes('query'));
});
