import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Assistant } from '../src/agent/assistant.ts';
import { SEARCH_EXCERPT_LOCATOR, groupScope, type Supplement } from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { OpenAIModel } from '../src/model/model.ts';
import { sanitizeFailure } from '../src/model/model-failure.ts';
import { nativeResponse } from './fixtures/openai-native-response.ts';

const modelConfig = {
  apiKey: 'fixture-key',
  model: 'gpt-6-luna',
  baseUrl: 'https://fixture.invalid/v1',
  toolMode: 'native' as const,
};

function makeAtEvent(groupId: number, messageId: number, userId: number, text: string) {
  return {
    post_type: 'message',
    message_type: 'group',
    group_id: groupId,
    user_id: userId,
    self_id: 42,
    message_id: messageId,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }],
  };
}

function plainTextResponse() {
  const item = { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'plain text', annotations: [] }] };
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'plain text' },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: {
        id: 'resp_plain',
        object: 'response',
        created_at: 0,
        status: 'completed',
        error: null,
        incomplete_details: null,
        model: 'gpt-6-luna',
        output: [item],
        usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
      },
    },
  ];
  return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('reply_answer citing evicted web-excerpt handle seamlessly resolves to upgraded url-* page with zero invalid steps', async () => {
  const store = new KnowledgeStore(':memory:');
  const group = groupScope('101');
  const url = 'https://example.org/guide';
  const excerptId = 'web-excerpt:aaaa1111bbbb2222cccc3333';
  const fullId = 'url-99998888777766665555444433332222';
  const sent: string[] = [];
  const requests: Array<{ input?: Array<{ type?: string; role?: string; content?: unknown }> }> = [];
  let callIndex = 0;

  const model = new OpenAIModel(modelConfig, async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    callIndex++;
    if (callIndex === 1) {
      return nativeResponse([{ id: 'c1', name: 'public_search', input: { query: 'Guide release version' } }]);
    }
    if (callIndex === 2) {
      return nativeResponse([{ id: 'c2', name: 'read_url', input: { url } }]);
    }
    // Extract the turn prefix from the prompt blocks sent to the model
    let turn: string | undefined;
    for (const item of body.input ?? []) {
      const content = Array.isArray(item.content) ? item.content : [];
      for (const part of content) {
        if (typeof part?.text !== 'string') continue;
        try {
          const parsed = JSON.parse(part.text) as { turn?: string };
          if (typeof parsed.turn === 'string' && /^[a-f0-9]{16}$/u.test(parsed.turn)) {
            turn = parsed.turn;
            break;
          }
        } catch {}
      }
      if (turn) break;
    }
    assert.ok(turn, 'expected turn handle prefix in request');
    // Intentionally cite the OLD evicted web-excerpt handle instead of the new url-* handle
    return nativeResponse([{
      id: 'c3',
      name: 'reply_answer',
      input: { text: '官方指南确认版本为 v2.5.0。', evidenceIds: [`${turn}/${excerptId}`] },
    }]);
  });

  const supplement: Supplement = {
    async retrieve() {
      return {
        kind: 'evidence',
        evidence: [{
          id: excerptId,
          kind: 'web',
          title: '官方指南',
          locator: SEARCH_EXCERPT_LOCATOR,
          url,
          text: '官方指南摘要：当前稳定版本为 v2.5.0。',
        }],
      };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    supplement,
    groups: new Set([group]),
    selfId: '42',
    publicWeb: 'allowed',
    urlReader: {
      async read(requestedUrl) {
        return {
          kind: 'evidence',
          requestedUrl,
          finalUrl: requestedUrl,
          offset: 0,
          truncated: false,
          evidence: {
            id: fullId,
            kind: 'web',
            title: '官方指南',
            locator: '正文',
            url: requestedUrl,
            text: '官方指南摘要：当前稳定版本为 v2.5.0。完整说明：包含升级步骤、兼容性说明和回滚流程。',
          },
        };
      },
    },
    transport: {
      async send(_q, text) {
        sent.push(text);
        return { kind: 'confirmed', messageId: 'bot-1' };
      },
    },
  });

  try {
    const res = await assistant.handle(makeAtEvent(101, 1, 7, '指南的稳定版本是什么'));
    assert.equal(res.kind, 'replied');
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /v2\.5\.0/u);
    assert.match(sent[0]!, /来源\n\[1\] 官方指南 \| 正文/u);
    assert.doesNotMatch(sent[0]!, /搜索摘要/u);
    assert.doesNotMatch(sent[0]!, /未读取/u);

    const diag = store.diagnostics(group, '1') ?? [];
    assert.equal(diag.filter(ev => ev.result === 'invalid').length, 0);
  } finally {
    store.close();
  }
});

test('diagnostics record structured invalid-action metadata, feedback pinpoints bad IDs, and sanitizeFailure strips untrusted values', async () => {
  assert.deepEqual(
    sanitizeFailure({
      kind: 'format',
      code: 'invalid-action',
      tool: 'reply_answer',
      reason: 'invalid-evidence-id',
      field: 'evidenceIds',
      message: 'SECRET_LEAK',
    }),
    { kind: 'format', code: 'invalid-action', tool: 'reply_answer', reason: 'invalid-evidence-id', field: 'evidenceIds' },
  );
  assert.deepEqual(
    sanitizeFailure({
      kind: 'format',
      code: 'invalid-action',
      tool: 'bad tool with spaces!',
      reason: 'not-allow-listed',
      field: 'bad field$$',
    }),
    { kind: 'format', code: 'invalid-action' },
  );

  const store = new KnowledgeStore(':memory:');
  const group = groupScope('101');
  const requests: Array<{ input?: Array<{ type?: string; call_id?: string; output?: string }> }> = [];
  let callIndex = 0;

  const model = new OpenAIModel(modelConfig, async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    callIndex++;
    if (callIndex === 1) {
      return nativeResponse([{
        id: 'bad_ev',
        name: 'reply_answer',
        input: { text: '测试答案', evidenceIds: ['deadturn/web-excerpt:deadbeef'] },
      }]);
    }
    if (callIndex === 2) {
      return nativeResponse([{
        id: 'bad_len',
        name: 'reply_unknown',
        input: { text: '超'.repeat(520) },
      }]);
    }
    if (callIndex === 3) {
      return plainTextResponse();
    }
    return nativeResponse([{ id: 'ok_end', name: 'reply_unknown', input: { text: '未查到相关信息。' } }]);
  });

  const assistant = new Assistant({
    store,
    model,
    groups: new Set([group]),
    selfId: '42',
    transport: {
      async send() {
        return { kind: 'confirmed', messageId: 'bot-2' };
      },
    },
  });

  try {
    const res = await assistant.handle(makeAtEvent(101, 2, 7, '测试无效动作诊断'));
    assert.equal(res.kind, 'replied');

    const badEvOut = requests[1]?.input?.find(i => i.type === 'function_call_output' && i.call_id === 'bad_ev');
    assert.ok(badEvOut?.output, 'expected tool output for bad_ev');
    const badEvMsg = JSON.parse(badEvOut.output).feedback?.message as string;
    assert.ok(badEvMsg.includes('index [0]'), `expected index [0] in: ${badEvMsg}`);
    assert.ok(badEvMsg.includes('prefix'), `expected turn prefix hint in: ${badEvMsg}`);
    assert.ok(!badEvMsg.includes('deadbeef'), `expected no raw ID echo in: ${badEvMsg}`);

    const invalidEvents = (store.diagnostics(group, '2') ?? []).filter(ev => ev.stage === 'model' && ev.result === 'invalid');
    assert.equal(invalidEvents.length, 3);
    assert.deepEqual(invalidEvents[0]?.failure, {
      kind: 'format',
      code: 'invalid-action',
      tool: 'reply_answer',
      reason: 'invalid-evidence-id',
      field: 'evidenceIds',
    });
    assert.deepEqual(invalidEvents[1]?.failure, {
      kind: 'format',
      code: 'invalid-action',
      tool: 'reply_unknown',
      reason: 'schema-invalid',
      field: 'text',
    });
    assert.deepEqual(invalidEvents[2]?.failure, {
      kind: 'format',
      code: 'invalid-action',
      reason: 'plain-text',
    });
  } finally {
    store.close();
  }
});
