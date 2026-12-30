import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeOpenAIResponsesSse } from '../src/model/sse-sanitize.ts';

function sseResponseFromChunks(chunks: readonly string[], contentType = 'text/event-stream; charset=utf-8', status = 200): Response {
  const encoder = new TextEncoder();
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(chunks[index]!));
      index++;
    },
  });
  return new Response(stream, { status, headers: { 'content-type': contentType } });
}

function sseResponseByByteSize(payload: string, sliceSize: number): { response: Response; inputChunks: () => number } {
  const bytes = new TextEncoder().encode(payload);
  let offset = 0;
  let emitted = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      emitted++;
      controller.enqueue(bytes.subarray(offset, offset + sliceSize));
      offset += sliceSize;
    },
  });
  return {
    response: new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } }),
    inputChunks: () => emitted,
  };
}

async function readAllChunks(response: Response): Promise<{ text: string; chunkCount: number }> {
  assert.ok(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let chunkCount = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunkCount++;
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return { text, chunkCount };
}

function sseEvent(event: string, data: unknown, sep = '\n\n'): string {
  const lineBreak = sep === '\r\n\r\n' ? '\r\n' : '\n';
  return `event: ${event}${lineBreak}data: ${JSON.stringify(data)}${sep}`;
}

test('sanitizeOpenAIResponsesSse preserves exact bytes across split CRLF and mixed delimiters', async () => {
  const block1 = sseEvent('response.created', { type: 'response.created', response: { id: 'resp_1' } }, '\r\n\r\n');
  const block2 = sseEvent('response.output_text.delta', { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'hello' }, '\r\n\r\n');
  const block3 = sseEvent('response.completed', { type: 'response.completed', response: { id: 'resp_1', status: 'completed' } }, '\n\n');
  const full = `${block1}${block2}${block3}`;

  // Split \r\n\r\n at every possible boundary offset: 1+3, 2+2, 3+1.
  const crlfEnd1 = block1.length;
  const crlfEnd2 = block1.length + block2.length;
  const splitPlans: number[][] = [
    [crlfEnd1 - 3, crlfEnd2 - 2],
    [crlfEnd1 - 2, crlfEnd2 - 1],
    [crlfEnd1 - 1, crlfEnd2 - 3],
  ];
  for (const cuts of splitPlans) {
    const chunks = [
      full.slice(0, cuts[0]),
      full.slice(cuts[0], cuts[1]),
      full.slice(cuts[1]),
    ];
    const { text } = await readAllChunks(sanitizeOpenAIResponsesSse(sseResponseFromChunks(chunks)));
    assert.equal(text, full);
  }
});

test('sanitizeOpenAIResponsesSse drops orphaned whitespace deltas without item_id and keeps valid deltas', async () => {
  const orphanedSpace = sseEvent('response.output_text.delta', { type: 'response.output_text.delta', delta: '   \t ' });
  const orphanedNonEmpty = sseEvent('response.output_text.delta', { type: 'response.output_text.delta', delta: 'keep me' });
  const realSpace = sseEvent('response.output_text.delta', { type: 'response.output_text.delta', item_id: 'msg_real_1', delta: ' ' });
  const doneEvent = `data: [DONE]\n\n`;

  const raw = `${orphanedSpace}${orphanedNonEmpty}${realSpace}${doneEvent}`;
  const expected = `${orphanedNonEmpty}${realSpace}${doneEvent}`;

  for (const sliceSize of [17, 64, 4096]) {
    const { response } = sseResponseByByteSize(raw, sliceSize);
    const { text } = await readAllChunks(sanitizeOpenAIResponsesSse(response));
    assert.equal(text, expected);
  }
});

test('sanitizeOpenAIResponsesSse drops full msg_space_ lifecycle while keeping real message items', async () => {
  const syntheticId = 'msg_space_abc123';
  const created = sseEvent('response.created', { type: 'response.created', response: { id: 'resp_2' } });
  const synthAdded = sseEvent('response.output_item.added', { type: 'response.output_item.added', item: { id: syntheticId, type: 'message', role: 'assistant', content: [] } });
  const synthPartAdded = sseEvent('response.content_part.added', { type: 'response.content_part.added', item_id: syntheticId, part: { type: 'output_text', text: '' } });
  const synthDelta = sseEvent('response.output_text.delta', { type: 'response.output_text.delta', item_id: syntheticId, delta: ' ' });
  const synthTextDone = sseEvent('response.output_text.done', { type: 'response.output_text.done', item_id: syntheticId, text: ' ' });
  const synthPartDone = sseEvent('response.content_part.done', { type: 'response.content_part.done', item_id: syntheticId, part: { type: 'output_text', text: ' ' } });
  const synthItemDone = sseEvent('response.output_item.done', { type: 'response.output_item.done', item: { id: syntheticId, type: 'message', role: 'assistant', content: [] } });

  const realAdded = sseEvent('response.output_item.added', { type: 'response.output_item.added', item: { id: 'msg_real_2', type: 'message', role: 'assistant', content: [] } });
  const realDelta = sseEvent('response.output_text.delta', { type: 'response.output_text.delta', item_id: 'msg_real_2', delta: 'hello world' });
  const realDone = sseEvent('response.output_item.done', { type: 'response.output_item.done', item: { id: 'msg_real_2', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello world' }] } });

  const raw = [
    created,
    synthAdded,
    synthPartAdded,
    synthDelta,
    synthTextDone,
    synthPartDone,
    synthItemDone,
    realAdded,
    realDelta,
    realDone,
  ].join('');
  const expected = `${created}${realAdded}${realDelta}${realDone}`;

  // Test both single-chunk batching (multiple drops interleaved with kept blocks) and small chunks.
  const singleChunk = await readAllChunks(sanitizeOpenAIResponsesSse(sseResponseFromChunks([raw])));
  assert.equal(singleChunk.text, expected);
  assert.equal(singleChunk.chunkCount, 1);

  const { response } = sseResponseByByteSize(raw, 31);
  const multiChunk = await readAllChunks(sanitizeOpenAIResponsesSse(response));
  assert.equal(multiChunk.text, expected);
});

test('sanitizeOpenAIResponsesSse handles large multi-chunk events and batches output chunks', async () => {
  const parts: string[] = [];
  for (let i = 0; i < 60; i++) {
    parts.push(sseEvent('response.output_text.delta', {
      type: 'response.output_text.delta',
      item_id: 'msg_large_1',
      output_index: 0,
      content_index: 0,
      delta: `chunk_${i}_`,
    }));
  }
  parts.push(sseEvent('response.completed', {
    type: 'response.completed',
    response: {
      id: 'resp_large_1',
      status: 'completed',
      output: [{ id: 'msg_large_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a'.repeat(65 * 1024) }] }],
    },
  }));
  const raw = parts.join('');

  for (const sliceSize of [512, 4096]) {
    const { response, inputChunks } = sseResponseByByteSize(raw, sliceSize);
    const { text, chunkCount } = await readAllChunks(sanitizeOpenAIResponsesSse(response));
    assert.equal(text, raw);
    assert.ok(chunkCount <= inputChunks(), `expected output chunks (${chunkCount}) <= input chunks (${inputChunks()})`);
  }
});

test('sanitizeOpenAIResponsesSse flushes trailing EOF blocks and >1 MiB non-delimited buffers, and skips non-SSE responses', async () => {
  const trailingKept = `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_eof' } })}`;
  const keptResult = await readAllChunks(sanitizeOpenAIResponsesSse(sseResponseFromChunks([trailingKept])));
  assert.equal(keptResult.text, trailingKept);

  const trailingDropped = `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: ' ' })}`;
  const droppedResult = await readAllChunks(sanitizeOpenAIResponsesSse(sseResponseFromChunks([trailingDropped])));
  assert.equal(droppedResult.text, '');

  const oversized = `data: ${'z'.repeat(1024 * 1024 + 64)}`;
  const overflowResult = await readAllChunks(sanitizeOpenAIResponsesSse(sseResponseFromChunks([oversized])));
  assert.equal(overflowResult.text, oversized);

  const jsonResponse = new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  assert.equal(sanitizeOpenAIResponsesSse(jsonResponse), jsonResponse);
});
