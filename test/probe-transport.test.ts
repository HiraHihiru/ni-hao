import assert from 'node:assert/strict';
import type { LookupAddress } from 'node:dns';
import type { RequestOptions } from 'node:https';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from 'node:zlib';
import { probeModelConnectivity } from '../src/admin/model-probe.ts';
import { createPinnedHttpsFetch, createPinnedLookup } from '../src/admin/probe-transport.ts';

interface FakeIncoming extends PassThrough {
  statusCode: number;
  statusMessage: string;
  headers: Record<string, string | string[] | undefined>;
}

function makeFakeIncoming(
  statusCode: number,
  headers: Record<string, string | string[] | undefined>,
  statusMessage = 'OK',
): FakeIncoming {
  return Object.assign(new PassThrough(), { statusCode, statusMessage, headers });
}

function makeMockRequest(
  handler: (options: RequestOptions, body: Buffer | undefined) => {
    res: FakeIncoming;
    chunks?: readonly Buffer[];
    end?: boolean;
  },
) {
  const captured: RequestOptions[] = [];
  const request = (options: RequestOptions, callback: (res: FakeIncoming) => void) => {
    captured.push(options);
    return {
      once: (_event: 'error', _listener: (error: Error) => void) => undefined,
      destroy: (_error?: Error) => undefined,
      end: (body?: Buffer) => {
        const { res, chunks = [], end = true } = handler(options, body);
        queueMicrotask(() => {
          callback(res);
          for (const chunk of chunks) res.write(chunk);
          if (end) res.end();
        });
      },
    };
  };
  return { request, captured };
}

function chunkBuffer(input: Buffer, size: number): Buffer[] {
  const parts: Buffer[] = [];
  for (let offset = 0; offset < input.byteLength; offset += size) {
    parts.push(input.subarray(offset, offset + size));
  }
  return parts;
}

function callLookup(
  lookup: ReturnType<typeof createPinnedLookup>,
  hostname: string,
  options?: { all?: boolean; family?: 4 | 6 },
): Promise<{ err: NodeJS.ErrnoException | null; address: string | LookupAddress[]; family?: number }> {
  return new Promise(resolve => {
    if (options === undefined) {
      lookup(hostname, (err, address, family) => resolve({ err, address, family }));
      return;
    }
    lookup(hostname, options, (err, address, family) => resolve({ err, address, family }));
  });
}

test('createPinnedLookup orders IPv4 before IPv6, handles 2-arg and 3-arg forms, and rejects unknown hosts', async () => {
  const lookup = createPinnedLookup('API.Example.COM.', [
    { address: '2001:db8::1', family: 6 },
    { address: '93.184.216.34', family: 4 },
  ]);

  const twoArg = await callLookup(lookup, 'api.example.com');
  assert.equal(twoArg.err, null);
  assert.equal(twoArg.address, '93.184.216.34');
  assert.equal(twoArg.family, 4);

  const allResult = await callLookup(lookup, 'api.example.com.', { all: true });
  assert.equal(allResult.err, null);
  assert.deepEqual(allResult.address, [
    { address: '93.184.216.34', family: 4 },
    { address: '2001:db8::1', family: 6 },
  ]);

  const v6Only = await callLookup(lookup, 'api.example.com', { family: 6 });
  assert.equal(v6Only.err, null);
  assert.equal(v6Only.address, '2001:db8::1');
  assert.equal(v6Only.family, 6);

  const unknownHost = await callLookup(lookup, 'evil.example.com');
  assert.equal(unknownHost.err?.code, 'ENOTFOUND');
});

test('createPinnedHttpsFetch defaults accept-encoding to identity, preserves explicit header, and guards SNI for IP literals', async () => {
  const mock = makeMockRequest(() => ({
    res: makeFakeIncoming(200, { 'content-type': 'text/plain' }),
    chunks: [Buffer.from('ok', 'utf8')],
  }));

  const hostFetch = createPinnedHttpsFetch(
    'API.Example.COM.',
    [{ address: '93.184.216.34', family: 4 }],
    { request: mock.request },
  );
  const res1 = await hostFetch('https://api.example.com/v1/test');
  assert.equal(await res1.text(), 'ok');
  const headers1 = mock.captured[0]!.headers as Record<string, string>;
  assert.equal(headers1['accept-encoding'], 'identity');
  assert.equal(mock.captured[0]!.servername, 'api.example.com');

  const res2 = await hostFetch('https://api.example.com/v1/test', {
    headers: { 'Accept-Encoding': 'gzip, br' },
  });
  assert.equal(await res2.text(), 'ok');
  const headers2 = mock.captured[1]!.headers as Record<string, string>;
  assert.equal(headers2['accept-encoding'], 'gzip, br');

  const ipFetch = createPinnedHttpsFetch(
    '93.184.216.34',
    [{ address: '93.184.216.34', family: 4 }],
    { request: mock.request },
  );
  const res3 = await ipFetch('https://93.184.216.34/v1/test');
  assert.equal(await res3.text(), 'ok');
  assert.equal(mock.captured[2]!.servername, undefined);
});

test('createPinnedHttpsFetch streams decompression for gzip, br, deflate, and zstd', async () => {
  const payload = 'hello-pinned-transport-'.repeat(40);
  const raw = Buffer.from(payload, 'utf8');
  const cases: ReadonlyArray<{ encoding: string; compressed: Buffer }> = [
    { encoding: 'gzip', compressed: gzipSync(raw) },
    { encoding: 'br', compressed: brotliCompressSync(raw) },
    { encoding: 'deflate', compressed: deflateSync(raw) },
    { encoding: 'zstd', compressed: zstdCompressSync(raw) },
  ];

  for (const item of cases) {
    const mock = makeMockRequest(() => ({
      res: makeFakeIncoming(200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-encoding': item.encoding,
        'content-length': String(item.compressed.byteLength),
      }),
      chunks: chunkBuffer(item.compressed, 17),
    }));
    const pinnedFetch = createPinnedHttpsFetch(
      'api.example.com',
      [{ address: '93.184.216.34', family: 4 }],
      { request: mock.request },
    );

    const response = await pinnedFetch('https://api.example.com/v1/compressed');
    assert.equal(response.headers.get('content-encoding'), null);
    assert.equal(response.headers.get('content-length'), null);
    assert.equal(await response.text(), payload);
  }
});

test('probeModelConnectivity succeeds end-to-end through createPinnedHttpsFetch with compressed OpenAI and OpenCode Go SSE streams', async () => {
  const structuredPayload = JSON.stringify({ result: { kind: 'unknown' } });

  const responsesEvents = [
    `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm1', role: 'assistant', status: 'in_progress', content: [] } })}\n\n`,
    `data: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'm1', output_index: 0, content_index: 0, delta: structuredPayload })}\n\n`,
    `data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'm1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: structuredPayload }] } })}\n\n`,
    `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'r1', status: 'completed', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } })}\n\n`,
  ].join('');
  const gzippedResponses = gzipSync(Buffer.from(responsesEvents, 'utf8'));
  const openAiMock = makeMockRequest(() => ({
    res: makeFakeIncoming(200, {
      'content-type': 'text/event-stream',
      'content-encoding': 'gzip',
      'content-length': String(gzippedResponses.byteLength),
    }),
    chunks: chunkBuffer(gzippedResponses, 32),
  }));
  const openAiResult = await probeModelConnectivity(
    {
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-test-openai',
      toolMode: 'json',
    },
    {
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetch: createPinnedHttpsFetch(
        'api.openai.com',
        [{ address: '93.184.216.34', family: 4 }],
        { request: openAiMock.request },
      ),
    },
  );
  assert.equal(openAiResult.reachable, true);
  assert.equal(openAiResult.code, 'ok');

  const chatChunks = [
    { id: 'c1', object: 'chat.completion.chunk', model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta: { role: 'assistant', content: structuredPayload }, finish_reason: null }] },
    { id: 'c1', object: 'chat.completion.chunk', model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    {
      id: 'c1',
      object: 'chat.completion.chunk',
      model: 'deepseek-v4.1-flash',
      choices: [],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    },
  ];
  const chatSse = `${chatChunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`;
  const brotliChat = brotliCompressSync(Buffer.from(chatSse, 'utf8'));
  const openCodeMock = makeMockRequest(() => ({
    res: makeFakeIncoming(200, {
      'content-type': 'text/event-stream',
      'content-encoding': 'br',
      'content-length': String(brotliChat.byteLength),
    }),
    chunks: chunkBuffer(brotliChat, 32),
  }));
  const openCodeResult = await probeModelConnectivity(
    {
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      model: 'deepseek-v4.1-flash',
      apiKey: 'oc-test-key',
      toolMode: 'json',
    },
    {
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetch: createPinnedHttpsFetch(
        'opencode.ai',
        [{ address: '93.184.216.34', family: 4 }],
        { request: openCodeMock.request },
      ),
    },
  );
  assert.equal(openCodeResult.reachable, true);
  assert.equal(openCodeResult.code, 'ok');
  assert.equal(openCodeResult.provider, 'opencode-go');
});

test('createPinnedHttpsFetch enforces decompression byte caps, rejects invalid encodings, blocks redirects, and aborts mid-stream', async () => {
  const bomb = gzipSync(Buffer.alloc(16 * 1024, 0x41));
  const bombMock = makeMockRequest(() => ({
    res: makeFakeIncoming(200, { 'content-encoding': 'gzip' }),
    chunks: [bomb],
  }));
  const bombFetch = createPinnedHttpsFetch(
    'api.example.com',
    [{ address: '93.184.216.34', family: 4 }],
    { request: bombMock.request, maxResponseBytes: 1024 },
  );
  const bombRes = await bombFetch('https://api.example.com/bomb');
  await assert.rejects(() => bombRes.text(), TypeError);

  const corruptMock = makeMockRequest(() => ({
    res: makeFakeIncoming(200, { 'content-encoding': 'gzip' }),
    chunks: [Buffer.from('not-valid-gzip-data', 'utf8')],
  }));
  const corruptFetch = createPinnedHttpsFetch(
    'api.example.com',
    [{ address: '93.184.216.34', family: 4 }],
    { request: corruptMock.request },
  );
  const corruptRes = await corruptFetch('https://api.example.com/corrupt');
  await assert.rejects(() => corruptRes.text());

  for (const encoding of ['bogus', 'gzip, gzip, gzip']) {
    const badEncodingMock = makeMockRequest(() => ({
      res: makeFakeIncoming(200, { 'content-encoding': encoding }),
      chunks: [Buffer.from('payload', 'utf8')],
    }));
    const badEncodingFetch = createPinnedHttpsFetch(
      'api.example.com',
      [{ address: '93.184.216.34', family: 4 }],
      { request: badEncodingMock.request },
    );
    await assert.rejects(() => badEncodingFetch('https://api.example.com/bad-enc'), TypeError);
  }

  const redirectMock = makeMockRequest(() => ({
    res: makeFakeIncoming(302, { location: 'https://127.0.0.1/secret' }, 'Found'),
  }));
  const redirectFetch = createPinnedHttpsFetch(
    'api.example.com',
    [{ address: '93.184.216.34', family: 4 }],
    { request: redirectMock.request },
  );
  await assert.rejects(() => redirectFetch('https://api.example.com/redir', { redirect: 'error' }), TypeError);
  await assert.rejects(() => redirectFetch('https://api.example.com/redir'), TypeError);
  const manualRes = await redirectFetch('https://api.example.com/redir', { redirect: 'manual' });
  assert.equal(manualRes.status, 302);
  assert.equal(manualRes.headers.get('location'), 'https://127.0.0.1/secret');

  const upstream = makeFakeIncoming(200, { 'content-type': 'text/event-stream' });
  const abortMock = makeMockRequest(() => ({
    res: upstream,
    chunks: [Buffer.from('data: partial\n\n', 'utf8')],
    end: false,
  }));
  const abortFetch = createPinnedHttpsFetch(
    'api.example.com',
    [{ address: '93.184.216.34', family: 4 }],
    { request: abortMock.request },
  );
  const controller = new AbortController();
  const abortRes = await abortFetch('https://api.example.com/stream', { signal: controller.signal });
  const reader = abortRes.body!.getReader();
  const firstChunk = await reader.read();
  assert.equal(firstChunk.done, false);
  controller.abort(new DOMException('Cancelled mid-stream', 'AbortError'));
  await assert.rejects(() => reader.read());
  assert.equal(upstream.destroyed, true);
});
