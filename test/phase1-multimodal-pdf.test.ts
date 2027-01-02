import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentAction, type AgentContext, type AnswerModel, type Evidence, type MediaPort, type Supplement } from '../src/agent/domain.ts';
import { PublicHttpFetcher } from '../src/knowledge/http-fetcher.ts';
import { importPdf } from '../src/knowledge/pdf-importer.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { CommandCodeModel, OpenAIModel } from '../src/model/model.ts';
import { modelRequestSettings } from '../src/model/model-settings.ts';
import { OneBotMediaResolver } from '../src/onebot/media-resolver.ts';
import { OneBotClient } from '../src/onebot/onebot-client.ts';
import { parseGroupEvent } from '../src/onebot/onebot.ts';
import { nativeResponse } from './fixtures/openai-native-response.ts';

const group = groupScope('101');
const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
  0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
  0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00,
  0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function storeFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-phase1-'));
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath, store };
}

function buildMinimalPdf(pages: readonly string[], title?: string): Buffer {
  const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const objects: string[] = [];
  const kids = pages.map((_, idx) => `${4 + idx * 2} 0 R`).join(' ');
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>\nendobj\n`);
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');
  pages.forEach((text, idx) => {
    const pageId = 4 + idx * 2;
    const streamId = pageId + 1;
    const body = text
      ? `BT /F1 12 Tf 72 720 Td (${esc(text)}) Tj ET`
      : 'q Q';
    objects.push(`${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${streamId} 0 R >>\nendobj\n`);
    objects.push(`${streamId} 0 obj\n<< /Length ${Buffer.byteLength(body, 'ascii')} >>\nstream\n${body}\nendstream\nendobj\n`);
  });
  const infoId = objects.length + 1;
  if (title) {
    objects.push(`${infoId} 0 obj\n<< /Title (${esc(title)}) >>\nendobj\n`);
  }
  const chunks: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [0];
  let bytePos = Buffer.byteLength(chunks[0]!, 'ascii');
  for (const obj of objects) {
    offsets.push(bytePos);
    chunks.push(obj);
    bytePos += Buffer.byteLength(obj, 'ascii');
  }
  const xrefPos = bytePos;
  chunks.push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`);
  for (let i = 1; i <= objects.length; i++) {
    chunks.push(`${String(offsets[i]!).padStart(10, '0')} 00000 n \n`);
  }
  chunks.push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${title ? ` /Info ${infoId} 0 R` : ''} >>\nstartxref\n${xrefPos}\n%%EOF\n`);
  return Buffer.from(chunks.join(''), 'ascii');
}

function scriptedAgent(fn: (ctx: { step: number; evidence: readonly Evidence[]; context: AgentContext }) => AgentAction): AnswerModel {
  return {
    promptIdentity: 'qqbot-context-v9',
    publicInfo: { provider: 'synthetic', configuredModel: 'phase1-vision' },
    supportsVision: true,
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step, context) { return fn({ step, evidence, context }); },
  };
}

test('parseGroupEvent parses reply segment, up to 2 images, and allows image-only or reply-only mentions', () => {
  const allowed = new Set([group]);
  const imageOnly = parseGroupEvent({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 11,
    message: [
      { type: 'at', data: { qq: '42' } },
      { type: 'image', data: { file: 'a.png', url: 'https://gchat.qpic.cn/a.png' } },
      { type: 'image', data: { file: 'b.png' } },
      { type: 'image', data: { file: 'c.png' } },
    ],
  }, allowed, '42');
  assert(imageOnly);
  assert.equal(imageOnly.text, '[图片]');
  assert.equal(imageOnly.images?.length, 2);
  assert.equal(imageOnly.images?.[0]?.file, 'a.png');

  const replyOnly = parseGroupEvent({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 12,
    message: [
      { type: 'reply', data: { id: '99' } },
      { type: 'at', data: { qq: '42' } },
    ],
  }, allowed, '42');
  assert(replyOnly);
  assert.equal(replyOnly.replyToId, '99');
  assert.equal(replyOnly.text, '[引用消息]');
});

test('OneBotMediaResolver handles 1-hop get_msg, local get_image priority, CDN allowlist, and magic-byte/size checks', async t => {
  const { dir } = storeFixture(t);
  const localPng = join(dir, 'cached.png');
  writeFileSync(localPng, PNG_BYTES);

  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => new Promise<void>(resolve => {
    for (const socket of server.clients) socket.terminate();
    server.close(() => resolve());
  }));
  server.on('connection', (socket: WebSocket) => {
    socket.on('message', raw => {
      const req = JSON.parse(raw.toString()) as { action: string; params: Record<string, string>; echo: string };
      if (req.action === 'get_msg') {
        socket.send(JSON.stringify({
          status: 'ok',
          retcode: 0,
          echo: req.echo,
          data: {
            message_id: req.params.message_id,
            sender: { user_id: 999 },
            message: [
              { type: 'reply', data: { id: 'older-ignored' } },
              { type: 'forward', data: { id: 'fwd-ignored' } },
              { type: 'text', data: { text: '请看报错截图' } },
              { type: 'image', data: { file: 'cdn.png', url: 'https://gchat.qpic.cn/test.png' } },
            ],
          },
        }));
        return;
      }
      if (req.action === 'get_image') {
        if (req.params.file === 'local.png') {
          socket.send(JSON.stringify({ status: 'ok', retcode: 0, echo: req.echo, data: { file: localPng } }));
        } else if (req.params.file === 'cdn.png') {
          socket.send(JSON.stringify({ status: 'ok', retcode: 0, echo: req.echo, data: { url: 'https://gchat.qpic.cn/test.png' } }));
        } else {
          socket.send(JSON.stringify({ status: 'failed', retcode: 404, echo: req.echo }));
        }
      }
    });
  });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr !== 'string');
  const client = new OneBotClient({ url: `ws://127.0.0.1:${addr.port}`, token: 'tok', onEvent: async () => undefined });
  t.after(() => client.close());
  await client.connect();

  const mockFetcher = PublicHttpFetcher.forTesting(
    async () => [{ address: '93.184.216.34', family: 4 }],
    (options, onResponse) => {
      let body: Uint8Array = PNG_BYTES;
      let statusCode = 200;
      let headers: Record<string, string> = { 'content-type': 'image/png' };
      if (options.path.includes('bad-format')) {
        body = new TextEncoder().encode('<html>not an image</html>');
        headers = { 'content-type': 'text/html' };
      } else if (options.path.includes('redirect-evil')) {
        statusCode = 302;
        headers = { location: 'https://evil.example.org/stolen.png' };
      }
      return {
        once() {},
        destroy() {},
        end() {
          queueMicrotask(() => onResponse({
            statusCode,
            headers,
            body: { async *[Symbol.asyncIterator]() { yield body; } },
            destroy() {},
          }));
        },
      };
    },
  );

  assert.doesNotThrow(() => new OneBotMediaResolver({ client }));
  const resolver = new OneBotMediaResolver({ client, fetcher: mockFetcher, cacheDirs: [dir] });
  const reply = await resolver.resolveReply('500', '7');
  assert.equal(reply.reply?.senderAlias, '被引用群友');
  assert.equal(reply.reply?.text, '请看报错截图');
  assert.equal(reply.images.length, 1);

  const loaded = await resolver.loadImages([
    { file: 'local.png', source: 'current' },
    { file: 'cdn.png', url: 'https://gchat.qpic.cn/test.png', source: 'reply' },
    { url: 'https://gchat.qpic.cn/third-ignored.png', source: 'current' },
  ]);
  assert.equal(loaded.images.length, 2);
  assert.equal(loaded.images[0]?.mediaType, 'image/png');
  assert.equal(loaded.images[1]?.source, 'reply');

  const blocked = await resolver.loadImages([
    { url: 'https://evil.example.org/disallowed.png', source: 'current' },
    { url: 'https://gchat.qpic.cn/bad-format.png', source: 'current' },
  ]);
  assert.equal(blocked.images.length, 0);
  assert.equal(blocked.warnings.length, 2);

  const redirectBlocked = await resolver.loadImages([
    { url: 'https://gchat.qpic.cn/redirect-evil.png', source: 'current' },
  ]);
  assert.equal(redirectBlocked.images.length, 0);
});

test('OpenAIModel attaches wire image parts once without inflating text masking or leaking binaries to history', async t => {
  const { store } = storeFixture(t);
  const requests: Array<Record<string, unknown>> = [];
  const model = new OpenAIModel(
    { apiKey: 'fixture-key', model: 'gpt-6-luna', baseUrl: 'https://fixture.invalid/v1', toolMode: 'native' },
    async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return requests.length === 1
        ? nativeResponse([{ id: 'c1', name: 'local_search', input: { query: 'Gateway' } }])
        : nativeResponse([{ id: 'c2', name: 'reply_contextual', input: { basis: 'user-text', text: '截图显示 Gateway 端口报错。' } }]);
    },
  );
  assert.equal(model.supportsVision, true);
  assert.equal(new CommandCodeModel({ apiKey: 'k', model: 'm', baseUrl: 'https://fixture.invalid/v1' }).supportsVision, false);
  assert.equal(modelRequestSettings({ QQBOT_MODEL_VISION: 'off' }).supportsVision, false);
  assert.throws(() => modelRequestSettings({ QQBOT_MODEL_VISION: 'maybe' }));

  const largePng = Uint8Array.from([...PNG_BYTES, ...new Uint8Array(210_000)]);
  const media: MediaPort = {
    async loadImages() {
      return { images: [{ mediaType: 'image/png', data: largePng, source: 'current', byteLength: largePng.byteLength }], warnings: [] };
    },
  };
  const sent: string[] = [];
  const app = new Assistant({
    store,
    model,
    selfId: '42',
    groups: new Set([group]),
    media,
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'r1' }; } },
  });

  await app.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 30,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '看下这张截图' } }, { type: 'image', data: { file: 's.png' } }],
  });

  assert.equal(requests.length, 2);
  const input0 = JSON.stringify(requests[0]!.input);
  const input1 = JSON.stringify(requests[1]!.input);
  assert.match(input0, /input_image/);
  assert.match(sent[0]!, /Gateway/);
  // Image part was appended once on step 1, not duplicated on step 2, and >192KiB image did not cause text truncation/drop
  assert.equal(input1.match(/input_image/g)?.length, 1);
  assert.match(input1, /看下这张截图/);
  // Persisted history stores text only, never image binaries
  const snapshot = store.memory.snapshot({ selfId: '42', group, senderId: '7' });
  assert.equal(snapshot.interactions.length, 1);
  assert.doesNotMatch(JSON.stringify(snapshot), /iVBORw0KGgo/);
});

test('non-vision model rejects image turns cleanly with explicit user guidance', async t => {
  const { store } = storeFixture(t);
  let called = false;
  const textOnlyModel: AnswerModel = {
    promptIdentity: 'qqbot-context-v9',
    publicInfo: { provider: 'deepseek', configuredModel: 'deepseek-flash' },
    supportsVision: false,
    async answer() { called = true; return { kind: 'unknown' }; },
    async act() { called = true; return { kind: 'unknown' }; },
  };
  const sent: string[] = [];
  const app = new Assistant({
    store,
    model: textOnlyModel,
    selfId: '42',
    groups: new Set([group]),
    media: {
      async loadImages() {
        return { images: [{ mediaType: 'image/png', data: PNG_BYTES, source: 'current', byteLength: PNG_BYTES.byteLength }], warnings: [] };
      },
    },
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'nv-1' }; } },
  });

  await app.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 31,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'image', data: { file: 's.png' } }],
  });

  assert.equal(called, false);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /不支持图片读取/);
});

test('SafePublicQuery allows sanitized tech terms from reply/screenshots while blocking reply secrets and local private KB terms', async t => {
  const { store } = storeFixture(t);
  store.importSource(group, { key: 'priv-1', title: '内网配置', text: '内部接口标识 internal_only_secret_flag 禁出。', kind: 'local', visibility: 'private' });

  const searchCalls: string[] = [];
  const feedbacks: string[] = [];
  const supplement: Supplement = {
    async retrieve(_q, proposedQuery) {
      searchCalls.push(proposedQuery ?? '');
      return { kind: 'evidence', evidence: [{ id: 'web-1', title: 'ColPali Docs', locator: 'intro', text: 'ColPali late interaction overview.', kind: 'web', url: 'https://example.com/colpali' }] };
    },
  };
  const sent: string[] = [];
  let scenario: 'tech-ok' | 'reply-secret' = 'tech-ok';
  const app = new Assistant({
    store,
    groups: new Set([group]),
    selfId: '42',
    supplement,
    media: {
      async resolveReply(messageId) {
        return {
          reply: {
            messageId,
            senderAlias: '被引用群友',
            text: '我截图里出现 ColPali ECONNREFUSED，配置是 sk-supersecret99887766',
            imageCount: 1,
          },
          images: [{ file: 's.png' }],
        };
      },
      async loadImages() {
        return { images: [{ mediaType: 'image/png', data: PNG_BYTES, source: 'reply', byteLength: PNG_BYTES.byteLength }], warnings: [] };
      },
    },
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: `sq-${sent.length}` }; } },
    model: scriptedAgent(({ step, evidence, context }) => {
      if (context.feedback) feedbacks.push(context.feedback.message);
      if (step === 1) {
        return { kind: 'search', query: scenario === 'tech-ok' ? 'ColPali ECONNREFUSED' : 'sk-supersecret99887766' };
      }
      if (evidence.some(item => item.kind === 'web')) {
        return { kind: 'answered', text: 'ColPali 支持多向量检索。', evidenceIds: [evidence[0]!.id] };
      }
      return { kind: 'unknown' };
    }),
  });

  await app.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 40,
    message: [{ type: 'reply', data: { id: '100' } }, { type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '这个截图里提到的方案是什么？' } }],
  });
  assert.deepEqual(searchCalls, ['ColPali ECONNREFUSED']);
  assert.match(sent[0]!, /ColPali/);

  scenario = 'reply-secret';
  await app.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 41,
    message: [{ type: 'reply', data: { id: '100' } }, { type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '帮我查一下这个报错' } }],
  });
  assert.equal(searchCalls.length, 1);
  assert.ok(feedbacks.some(msg => msg.includes('敏感凭据')));

  await app.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 42,
    message: [{ type: 'reply', data: { id: '100' } }, { type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '/本地 这个是什么？' } }],
  });
  assert.equal(searchCalls.length, 1);
});

test('importPdf extracts page-located text PDFs, enforces visibility and DLP, and rejects scanned PDFs', async t => {
  const { dir, store } = storeFixture(t);
  const digitalPdf = join(dir, 'gateway-guide.pdf');
  const secretPdf = join(dir, 'secret.pdf');
  const scannedPdf = join(dir, 'scanned.pdf');

  writeFileSync(digitalPdf, buildMinimalPdf([
    'Agent Gateway Configuration runs on port 8443 for local TLS.',
    'Vector Fallback uses SQLite FTS5 ranking in the second page.',
  ], 'Agent Gateway PDF Guide'));
  writeFileSync(secretPdf, buildMinimalPdf([
    'Production credential api_key=sk-secret-pdf-99887766 do not share.',
  ]));
  writeFileSync(scannedPdf, buildMinimalPdf(['', '']));

  const res = await importPdf(store, group, digitalPdf);
  assert.equal(res.kind, 'imported');
  assert.equal(res.chunks, 2);

  // Default visibility is private
  assert.equal(store.sourceCatalog(group, 'public').total, 0);
  assert.equal(store.sourceCatalog(group, 'private').total, 1);

  const hits = store.retrieve(group, 'SQLite FTS5', 4, 'private');
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.title, 'Agent Gateway PDF Guide');
  assert.match(hits[0]!.locator, /^第 2 页 · 行 \d+-\d+$/);

  // Clean PDF can be explicitly marked public
  const pubRes = await importPdf(store, group, digitalPdf, { visibility: 'public' });
  assert.equal(pubRes.kind, 'updated');
  assert.equal(store.sourceCatalog(group, 'public').total, 1);

  // PDF with credential cannot be imported as public
  await assert.rejects(() => importPdf(store, group, secretPdf, { visibility: 'public' }), err => err instanceof Error && err.message.includes('DLP'));

  // Scanned / blank PDF is explicitly rejected without creating empty chunks
  await assert.rejects(() => importPdf(store, group, scannedPdf), err => err instanceof Error && err.message.includes('Docling'));
  assert.equal(store.sourceCatalog(group, 'private').total, 1);
});

test('OneBotMediaResolver supports GIF89a named .jpg, base64 fallback, and qq.com.cn CDN allowlist', async t => {
  const { dir } = storeFixture(t);
  const gifBytes = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00]);
  const jpgHeader = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const misnamedGif = join(dir, 'sticker.jpg');
  writeFileSync(misnamedGif, gifBytes);

  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => new Promise<void>(resolve => {
    for (const socket of server.clients) socket.terminate();
    server.close(() => resolve());
  }));
  server.on('connection', (socket: WebSocket) => {
    socket.on('message', raw => {
      const req = JSON.parse(raw.toString()) as { action: string; params: Record<string, string>; echo: string };
      if (req.params.file === 'misnamed-gif.jpg') {
        socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { file: misnamedGif }, echo: req.echo }));
      } else if (req.params.file === 'base64-only.png') {
        socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { base64: `base64://${Buffer.from(PNG_BYTES).toString('base64')}` }, echo: req.echo }));
      } else {
        socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { url: 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=abc' }, echo: req.echo }));
      }
    });
  });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr !== 'string');

  const client = new OneBotClient({ url: `ws://127.0.0.1:${addr.port}`, token: 'tok', onEvent: async () => undefined });
  t.after(() => client.close());
  await client.connect();

  const fetchedHosts: string[] = [];
  const fakeFetcher = PublicHttpFetcher.forTesting(
    async () => [{ address: '93.184.216.34', family: 4 }],
    (options, onResponse) => {
      fetchedHosts.push(options.hostname);
      queueMicrotask(() => {
        onResponse({
          statusCode: 200,
          headers: { 'content-type': 'image/jpeg' },
          body: (async function* () { yield jpgHeader; })(),
          destroy() {},
        });
      });
      return { once() {}, end() {}, destroy() {} };
    },
  );

  const resolver = new OneBotMediaResolver({ client, fetcher: fakeFetcher, cacheDirs: [dir] });
  const loadedGifAndB64 = await resolver.loadImages([
    { file: 'misnamed-gif.jpg', source: 'current' },
    { file: 'base64-only.png', source: 'current' },
  ]);
  assert.equal(loadedGifAndB64.warnings.length, 0);
  assert.equal(loadedGifAndB64.images[0]?.mediaType, 'image/gif');
  assert.equal(loadedGifAndB64.images[1]?.mediaType, 'image/png');

  const loadedCdn = await resolver.loadImages([{ file: 'ntqq-cdn.jpg', source: 'current' }]);
  assert.equal(loadedCdn.warnings.length, 0);
  assert.deepEqual(fetchedHosts, ['multimedia.nt.qq.com.cn']);
  assert.equal(loadedCdn.images[0]?.mediaType, 'image/jpeg');
});

test('failed image load surfaces mediaWarnings into PromptTurn round block when text is also present', async t => {
  const { dir, store } = storeFixture(t);
  const badImg = join(dir, 'corrupt.jpg');
  writeFileSync(badImg, Uint8Array.from([0x00, 0x01, 0x02, 0x03]));

  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => new Promise<void>(resolve => {
    for (const socket of server.clients) socket.terminate();
    server.close(() => resolve());
  }));
  server.on('connection', (socket: WebSocket) => {
    socket.on('message', raw => {
      const req = JSON.parse(raw.toString()) as { echo: string };
      socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { file: badImg }, echo: req.echo }));
    });
  });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr !== 'string');

  const client = new OneBotClient({ url: `ws://127.0.0.1:${addr.port}`, token: 'tok', onEvent: async () => undefined });
  t.after(() => client.close());
  await client.connect();

  let roundJson = '';
  const sent: string[] = [];
  const app = new Assistant({
    store,
    groups: new Set([group]),
    selfId: '42',
    media: new OneBotMediaResolver({ client, cacheDirs: [dir] }),
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: 'w-1' }; } },
    model: scriptedAgent(({ context }) => {
      const roundBlock = context.prompt?.blocks.find(b => b.json.includes('"kind":"round"'));
      if (roundBlock) roundJson = roundBlock.json;
      return { kind: 'contextual', basis: 'user-text', text: '附带图片格式不受支持，读取失败。' };
    }),
  });

  await app.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 88,
    message: [
      { type: 'at', data: { qq: '42' } },
      { type: 'text', data: { text: '看一下这张图' } },
      { type: 'image', data: { file: 'corrupt.jpg' } },
    ],
  });

  assert.ok(roundJson);
  const round = JSON.parse(roundJson) as { mediaWarnings?: string[] };
  assert.ok(Array.isArray(round.mediaWarnings) && round.mediaWarnings.length === 1);
  assert.match(round.mediaWarnings[0]!, /格式不受支持/);
  assert.match(sent[0] ?? '', /读取失败/);
});

test('OneBotMediaResolver reads local images asynchronously without blocking event-loop timers and enforces symlink, size, and abort contracts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-phase1-async-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const paddedPng = Buffer.alloc(1024 * 1024, 0x00);
  Buffer.from(PNG_BYTES).copy(paddedPng, 0);
  const localPng1 = join(dir, 'img1.png');
  const localPng2 = join(dir, 'img2.png');
  writeFileSync(localPng1, paddedPng);
  writeFileSync(localPng2, paddedPng);

  const oversizedPng = join(dir, 'oversized.png');
  const bigBuf = Buffer.alloc(4 * 1024 * 1024 + 16, 0x00);
  Buffer.from(PNG_BYTES).copy(bigBuf, 0);
  writeFileSync(oversizedPng, bigBuf);

  let remoteFetchCount = 0;
  const fakeFetcher = PublicHttpFetcher.forTesting(
    async () => [{ address: '93.184.216.34', family: 4 }],
    (_options, onResponse) => {
      remoteFetchCount++;
      return {
        once() {},
        destroy() {},
        end() {
          queueMicrotask(() => onResponse({
            statusCode: 200,
            headers: { 'content-type': 'image/png' },
            body: { async *[Symbol.asyncIterator]() { yield PNG_BYTES; } },
            destroy() {},
          }));
        },
      };
    },
  );

  const linkPng = join(dir, 'link.png');
  let symlinkCreated = false;
  try {
    symlinkSync(localPng1, linkPng, 'file');
    symlinkCreated = true;
  } catch (err) {
    if (process.platform !== 'win32' || (err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
  }

  let abortController: AbortController | undefined;
  const resolver = new OneBotMediaResolver({
    client: {
      async getMsg() {
        return { ok: false, reason: 'rejected', retcode: 404 };
      },
      async getImage(file: string) {
        if (file === 'img1.png') return { ok: true, retcode: 0, echo: '1', data: { file: localPng1 } };
        if (file === 'img2.png') return { ok: true, retcode: 0, echo: '2', data: { file: localPng2 } };
        if (file === 'oversized.png') {
          return { ok: true, retcode: 0, echo: '3', data: { file: oversizedPng, url: 'https://gchat.qpic.cn/oversized.png' } };
        }
        if (file === 'link.png') {
          return { ok: true, retcode: 0, echo: '4', data: { file: linkPng, url: 'https://gchat.qpic.cn/symlink-fallback.png' } };
        }
        if (file === 'abort.png') {
          abortController?.abort();
          return { ok: true, retcode: 0, echo: '5', data: { file: localPng1, url: 'https://gchat.qpic.cn/aborted.png' } };
        }
        return { ok: false, reason: 'rejected', retcode: 404 };
      },
    },
    fetcher: fakeFetcher,
    cacheDirs: [dir],
  });

  // 1. Overlapping async local reads yield to event-loop timers
  const order: string[] = [];
  const pendingLoad = resolver.loadImages([
    { file: 'img1.png', source: 'current' },
    { file: 'img2.png', source: 'reply' },
  ]).then(res => {
    order.push('loaded');
    return res;
  });
  setImmediate(() => order.push('timer'));
  const loaded = await pendingLoad;
  assert.equal(loaded.images.length, 2);
  assert.equal(loaded.warnings.length, 0);
  assert.equal(loaded.images[0]?.byteLength, paddedPng.byteLength);
  assert.equal(loaded.images[1]?.byteLength, paddedPng.byteLength);
  assert.equal(order[0], 'timer');
  assert.equal(order[1], 'loaded');
  assert.equal(remoteFetchCount, 0);

  // 2. Oversized local image is rejected without falling back to remote URL
  const tooLarge = await resolver.loadImages([{ file: 'oversized.png', source: 'current' }]);
  assert.equal(tooLarge.images.length, 0);
  assert.equal(tooLarge.warnings.length, 1);
  assert.match(tooLarge.warnings[0]!, /4 MiB/);
  assert.equal(remoteFetchCount, 0);

  // 3. Symlink local path is rejected and falls back to remote CDN URL
  if (symlinkCreated) {
    const symlinkRes = await resolver.loadImages([{ file: 'link.png', source: 'current' }]);
    assert.equal(symlinkRes.images.length, 1);
    assert.equal(symlinkRes.warnings.length, 0);
    assert.equal(symlinkRes.images[0]?.byteLength, PNG_BYTES.byteLength);
    assert.equal(remoteFetchCount, 1);
  }

  // 4. Aborted signal skips remote fallback and returns empty images/warnings
  const fetchesBeforeAbort = remoteFetchCount;
  abortController = new AbortController();
  const aborted = await resolver.loadImages(
    [{ file: 'abort.png', url: 'https://gchat.qpic.cn/ref.png', source: 'current' }],
    abortController.signal,
  );
  assert.equal(aborted.images.length, 0);
  assert.equal(aborted.warnings.length, 0);
  assert.equal(remoteFetchCount, fetchesBeforeAbort);
});
