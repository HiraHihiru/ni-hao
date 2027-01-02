import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { WebSocketServer, type WebSocket } from 'ws';
import { Assistant } from '../src/agent/assistant.ts';
import { registerGroupFile } from '../src/agent/turn-doc-tools.ts';
import { groupScope, type AgentAction, type AgentContext, type AnswerModel, type Evidence, type IncomingFileRef } from '../src/agent/domain.ts';
import { parseGroupFileBytes } from '../src/knowledge/file-parser.ts';
import { PublicHttpFetcher } from '../src/knowledge/public-web.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { loadOneBotGroupFile } from '../src/onebot/file-resolver.ts';
import { parseOneBotCacheDirs } from '../src/onebot/local-cache.ts';
import { OneBotMediaResolver } from '../src/onebot/media-resolver.ts';
import { OneBotClient } from '../src/onebot/onebot-client.ts';
import { parseGroupEvent, parseGroupMessageLog } from '../src/onebot/onebot.ts';

const group = groupScope('101');

function storeFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-groupfile-'));
  const store = new KnowledgeStore(join(dir, 'knowledge.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

type MinimalZipEntry = Readonly<{
  name: string;
  content: Buffer;
  deflate?: boolean;
  method?: number;
  dataDescriptor?: boolean;
  fakeUncompressedSize?: number;
  fakeLocalUncompressedSize?: number;
  overrideLocalHeaderOffset?: number;
}>;

function buildMinimalZip(entries: ReadonlyArray<MinimalZipEntry>): Buffer {
  const localChunks: Buffer[] = [];
  const cdChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.content);
    const payload = entry.deflate ? deflateRawSync(entry.content) : entry.content;
    const method = entry.method ?? (entry.deflate ? 8 : 0);
    const flags = entry.dataDescriptor ? 0x0008 : 0;
    const cdUncompressed = entry.fakeUncompressedSize ?? entry.content.length;
    const lfhUncompressed = entry.dataDescriptor ? 0 : (entry.fakeLocalUncompressedSize ?? entry.content.length);
    const lfhCompressed = entry.dataDescriptor ? 0 : payload.length;
    const localHeaderOffset = entry.overrideLocalHeaderOffset ?? offset;

    if (entry.overrideLocalHeaderOffset === undefined) {
      const local = Buffer.alloc(30 + nameBuf.length);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(flags, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt32LE(entry.dataDescriptor ? 0 : crc, 14);
      local.writeUInt32LE(lfhCompressed, 18);
      local.writeUInt32LE(lfhUncompressed, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      nameBuf.copy(local, 30);
      localChunks.push(local, payload);
      offset += local.length + payload.length;

      if (entry.dataDescriptor) {
        const dd = Buffer.alloc(16);
        dd.writeUInt32LE(0x08074b50, 0);
        dd.writeUInt32LE(crc, 4);
        dd.writeUInt32LE(payload.length, 8);
        dd.writeUInt32LE(cdUncompressed, 12);
        localChunks.push(dd);
        offset += dd.length;
      }
    }

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(cdUncompressed, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(localHeaderOffset, 42);
    nameBuf.copy(cd, 46);
    cdChunks.push(cd);
  }

  const cdBuf = Buffer.concat(cdChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

function buildMinimalDocx(
  paragraphs: readonly string[],
  options?: { deflate?: boolean; dataDescriptor?: boolean; fakeUncompressedSize?: number },
): Buffer {
  const contentTypes = `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;
  const rels = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
  const body = paragraphs.map(p => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('');
  const docXml = `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
  return buildMinimalZip([
    { name: '[Content_Types].xml', content: Buffer.from(contentTypes, 'utf8'), deflate: options?.deflate, dataDescriptor: options?.dataDescriptor },
    { name: '_rels/.rels', content: Buffer.from(rels, 'utf8'), deflate: options?.deflate, dataDescriptor: options?.dataDescriptor },
    {
      name: 'word/document.xml',
      content: Buffer.from(docXml, 'utf8'),
      deflate: options?.deflate,
      dataDescriptor: options?.dataDescriptor,
      fakeUncompressedSize: options?.fakeUncompressedSize,
      fakeLocalUncompressedSize: options?.fakeUncompressedSize,
    },
  ]);
}

function buildMinimalPdf(pages: readonly string[]): Buffer {
  const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const pageKids = pages.map((_, idx) => `${4 + idx * 2} 0 R`).join(' ');
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    `2 0 obj\n<< /Type /Pages /Kids [${pageKids}] /Count ${pages.length} >>\nendobj\n`,
    '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  pages.forEach((text, idx) => {
    const pageId = 4 + idx * 2;
    const streamId = pageId + 1;
    const body = `BT /F1 12 Tf 72 720 Td (${esc(text)}) Tj ET`;
    objects.push(`${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${streamId} 0 R >>\nendobj\n`);
    objects.push(`${streamId} 0 obj\n<< /Length ${Buffer.byteLength(body, 'ascii')} >>\nstream\n${body}\nendstream\nendobj\n`);
  });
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
  for (let i = 1; i <= objects.length; i++) chunks.push(`${String(offsets[i]!).padStart(10, '0')} 00000 n \n`);
  chunks.push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);
  return Buffer.from(chunks.join(''), 'ascii');
}

test('parseGroupMessageLog captures both file segment and group_upload notice with 60s dedup and metadata only', t => {
  const { store } = storeFixture(t);
  const allowed = new Set([group]);
  const msgEntry = parseGroupMessageLog({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 901,
    sender: { card: '张三' },
    message: [{ type: 'file', data: { file: '架构设计.docx', file_id: 'f-100', file_size: '2048', busid: 102 } }],
  }, allowed, '42');
  assert.ok(msgEntry);
  assert.equal(msgEntry.file?.fileId, 'f-100');
  assert.equal(msgEntry.file?.name, '架构设计.docx');

  const noticeEntry = parseGroupMessageLog({
    post_type: 'notice',
    notice_type: 'group_upload',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    file: { id: 'f-100', name: '架构设计.docx', size: 2048, busid: 102 },
  }, allowed, '42');
  assert.ok(noticeEntry);
  assert.equal(noticeEntry.file?.fileId, 'f-100');

  const now = 1_800_000_000_000;
  store.groupMessages.record(msgEntry, now);
  store.groupMessages.record(noticeEntry, now + 2000);
  const page = store.groupMessages.recentContextPage(group, '999', '7', now + 5000);
  assert.equal(page.messages.length, 1);
  assert.equal(page.messages[0]?.media, '[文件: 架构设计.docx]');

  const withFileEvent = parseGroupEvent({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 902,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'file', data: { file: 'notes.md', file_id: 'f-200' } }],
  }, allowed, '42');
  assert.ok(withFileEvent);
  assert.equal(withFileEvent.text, '[文件]');
  assert.equal(withFileEvent.files?.[0]?.fileId, 'f-200');
});

test('parseGroupFileBytes supports txt/md/pdf/docx and rejects zip-bombs, binary text, and unsupported formats', async () => {
  const md = await parseGroupFileBytes(Buffer.from('# 标题\n\n群文件正文内容。', 'utf8'), 'readme.md');
  assert.equal(md.ok, true);
  if (md.ok) {
    assert.equal(md.document.format, 'text');
    assert.equal(md.document.sections[0]?.title, '标题');
  }

  const pdf = await parseGroupFileBytes(buildMinimalPdf(['First page gateway port 9090 details for group file.']), 'guide.pdf');
  assert.equal(pdf.ok, true);
  if (pdf.ok) {
    assert.equal(pdf.document.format, 'pdf');
    assert.ok(pdf.document.text.includes('gateway port 9090'));
  }

  const docx = await parseGroupFileBytes(buildMinimalDocx(['DOCX 部署指南', '关键端口配置为 7443。']), 'plan.docx');
  assert.equal(docx.ok, true);
  if (docx.ok) {
    assert.equal(docx.document.format, 'docx');
    assert.ok(docx.document.text.includes('7443'));
  }

  const zipBomb = buildMinimalZip([{ name: 'word/document.xml', content: Buffer.from('x', 'utf8'), fakeUncompressedSize: 50 * 1024 * 1024 }]);
  const bombRes = await parseGroupFileBytes(zipBomb, 'bomb.docx');
  assert.equal(bombRes.ok, false);
  if (!bombRes.ok) assert.equal(bombRes.code, 'invalid-file');

  const binTxt = await parseGroupFileBytes(Uint8Array.from([0x41, 0x00, 0x42]), 'bad.txt');
  assert.equal(binTxt.ok, false);

  const exeRes = await parseGroupFileBytes(Buffer.from('MZ', 'utf8'), 'app.exe');
  assert.equal(exeRes.ok, false);
  if (!exeRes.ok) assert.equal(exeRes.code, 'unsupported-format');
});

test('parseGroupFileBytes enforces streaming DOCX decompression limits, ratio floor, and structural checks', async () => {
  // Valid DEFLATE-compressed DOCX with high ratio on a small benign payload (< 1 MiB floor)
  const smallBenignDocx = buildMinimalDocx(['PORT_8443 '.repeat(12_000)], { deflate: true });
  assert.ok(smallBenignDocx.byteLength < 10 * 1024);
  const smallBenignRes = await parseGroupFileBytes(smallBenignDocx, 'small-benign.docx');
  assert.equal(smallBenignRes.ok, true);
  if (smallBenignRes.ok) assert.ok(smallBenignRes.document.text.includes('PORT_8443'));

  // Valid DEFLATE-compressed DOCX using ZIP data descriptors (bit 3)
  const ddDocx = buildMinimalDocx(['Data descriptor DOCX content 9527.'], { deflate: true, dataDescriptor: true });
  const ddRes = await parseGroupFileBytes(ddDocx, 'data-descriptor.docx');
  assert.equal(ddRes.ok, true);
  if (ddRes.ok) assert.ok(ddRes.document.text.includes('9527'));

  // Spoofed small Central Directory uncompressed size hiding an 80 MiB DEFLATE stream
  const spoofedDocx = buildMinimalDocx(['A'.repeat(80 * 1024 * 1024)], { deflate: true, fakeUncompressedSize: 1024 });
  assert.ok(spoofedDocx.byteLength < 256 * 1024);
  const spoofedRes = await parseGroupFileBytes(spoofedDocx, 'spoofed-80m.docx');
  assert.equal(spoofedRes.ok, false);
  if (!spoofedRes.ok) assert.equal(spoofedRes.code, 'invalid-file');

  // Sub-64 KiB DOCX with honest headers expanding to 20 MiB (~985x compression ratio)
  const smallRatioDocx = buildMinimalDocx(['B'.repeat(20 * 1024 * 1024)], { deflate: true });
  assert.ok(smallRatioDocx.byteLength < 64 * 1024);
  const smallRatioRes = await parseGroupFileBytes(smallRatioDocx, 'small-ratio-20m.docx');
  assert.equal(smallRatioRes.ok, false);
  if (!smallRatioRes.ok) assert.equal(smallRatioRes.code, 'invalid-file');

  // Overlapping local ZIP entries pointing at the same offset
  const overlappingZip = buildMinimalZip([
    { name: 'word/document.xml', content: Buffer.from('<w:document/>', 'utf8'), deflate: true },
    { name: 'word/dup.xml', content: Buffer.from('<w:document/>', 'utf8'), deflate: true, overrideLocalHeaderOffset: 0 },
  ]);
  const overlapRes = await parseGroupFileBytes(overlappingZip, 'overlap.docx');
  assert.equal(overlapRes.ok, false);
  if (!overlapRes.ok) assert.equal(overlapRes.code, 'invalid-file');

  // Unsupported compression method (e.g. BZIP2 = 12)
  const unsupportedMethodZip = buildMinimalZip([
    { name: 'word/document.xml', content: Buffer.from('payload', 'utf8'), method: 12 },
  ]);
  const methodRes = await parseGroupFileBytes(unsupportedMethodZip, 'bzip2.docx');
  assert.equal(methodRes.ok, false);
  if (!methodRes.ok) assert.equal(methodRes.code, 'invalid-file');
});

test('OneBotMediaResolver retrieves group files via local cache, base64, and get_group_file_url fallback', async t => {
  const { dir } = storeFixture(t);
  const localDoc = join(dir, 'local.md');
  writeFileSync(localDoc, '# Local\n\nLocal file content.', 'utf8');

  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => new Promise<void>(resolve => {
    for (const socket of server.clients) socket.terminate();
    server.close(() => resolve());
  }));
  server.on('connection', (socket: WebSocket) => {
    socket.on('message', raw => {
      const req = JSON.parse(raw.toString()) as { action: string; params: Record<string, unknown>; echo: string };
      if (req.action === 'get_file') {
        if (req.params.file_id === 'f-local') {
          socket.send(JSON.stringify({ status: 'ok', retcode: 0, echo: req.echo, data: { file: localDoc } }));
        } else if (req.params.file_id === 'f-b64') {
          socket.send(JSON.stringify({ status: 'ok', retcode: 0, echo: req.echo, data: { base64: `base64://${Buffer.from('b64-text').toString('base64')}` } }));
        } else {
          socket.send(JSON.stringify({ status: 'failed', retcode: 404, echo: req.echo }));
        }
      } else if (req.action === 'get_group_file_url') {
        if (req.params.file_id === 'f-url') {
          socket.send(JSON.stringify({ status: 'ok', retcode: 0, echo: req.echo, data: { url: 'https://multimedia.nt.qq.com.cn/file?rkey=ok' } }));
        } else {
          socket.send(JSON.stringify({ status: 'failed', retcode: 404, echo: req.echo }));
        }
      } else if (req.action === 'get_msg') {
        socket.send(JSON.stringify({
          status: 'ok',
          retcode: 0,
          echo: req.echo,
          data: {
            sender: { user_id: 8, card: '李四' },
            message: [{ type: 'file', data: { file: 'reply.docx', file_id: 'f-b64', file_size: '512' } }],
          },
        }));
      }
    });
  });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr !== 'string');

  const client = new OneBotClient({ url: `ws://127.0.0.1:${addr.port}`, token: 'tok', onEvent: async () => undefined });
  t.after(() => client.close());
  await client.connect();

  const fakeFetcher = PublicHttpFetcher.forTesting(
    async () => [{ address: '93.184.216.34', family: 4 }],
    (_options, onResponse) => {
      const payload = Buffer.from('# Downloaded\n\nFrom fallback URL.', 'utf8');
      return {
        once() {},
        destroy() {},
        end() {
          queueMicrotask(() => onResponse({
            statusCode: 200,
            headers: { 'content-type': 'text/plain' },
            body: { async *[Symbol.asyncIterator]() { yield payload; } },
            destroy() {},
          }));
        },
      };
    },
  );

  const resolver = new OneBotMediaResolver({ client, fetcher: fakeFetcher, cacheDirs: [dir] });
  const r1 = await resolver.loadGroupFile(group, { fileId: 'f-local', name: 'local.md' });
  assert.equal(r1.ok, true);

  const r2 = await resolver.loadGroupFile(group, { fileId: 'f-url', name: 'remote.md', busid: 102 });
  assert.equal(r2.ok, true);
  if (r2.ok) assert.ok(Buffer.from(r2.bytes).toString('utf8').includes('From fallback URL'));

  const r3 = await resolver.loadGroupFile(group, { fileId: 'f-missing', name: 'missing.md' });
  assert.equal(r3.ok, false);
  if (!r3.ok) assert.equal(r3.code, 'expired');

  const reply = await resolver.resolveReply('500', '7');
  assert.equal(reply.files?.[0]?.fileId, 'f-b64');
  assert.equal(reply.reply?.text, '[文件: reply.docx]');
});

test('Assistant supports both implicit recent group files and reply-to-file while preserving IFC taint and ephemeral history', async t => {
  const { store } = storeFixture(t);
  const docxBytes = buildMinimalDocx(['项目规范', '内部密钥标记 GROUP_FILE_SECRET_8899，部署端口为 6060。']);
  let publicSearchCalls = 0;
  const feedbacks: string[] = [];
  const sent: string[] = [];

  const media = {
    async resolveReply() {
      return {
        reply: { messageId: '801', senderAlias: '群友A', text: '[文件: spec.docx]', imageCount: 0 },
        images: [],
        files: [{ fileId: 'f-reply-doc', name: 'spec.docx', size: docxBytes.length }],
      };
    },
    async loadGroupFile(_g: ReturnType<typeof groupScope>, ref: { fileId: string; name: string }) {
      if (ref.fileId === 'f-recent-md') {
        return { ok: true as const, fileName: ref.name, bytes: Buffer.from('# 方案\n\n核心结论：使用 WAL 模式并设置 GROUP_FILE_SECRET_8899。', 'utf8') };
      }
      return { ok: true as const, fileName: ref.name, bytes: new Uint8Array(docxBytes) };
    },
  };

  let mode: 'recent' | 'reply' = 'recent';
  const model: AnswerModel = {
    promptIdentity: 'qqbot-context-v9',
    publicInfo: { provider: 'synthetic', configuredModel: 'group-file-test' },
    async answer() { return { kind: 'unknown' }; },
    async act(_q, _e: readonly Evidence[], step: number, context: AgentContext): Promise<AgentAction> {
      if (context.feedback?.message) feedbacks.push(context.feedback.message);
      if (mode === 'recent') {
        if (step === 1) {
          assert.equal(context.recentGroupActivity?.hasRecentFile, true);
          return { kind: 'recent-group-context' };
        }
        if (step === 2) return { kind: 'read-group-file', fileRef: 'F1', find: '核心结论' };
        if (step === 3) return { kind: 'search', query: 'GROUP_FILE_SECRET_8899' };
        return { kind: 'contextual', basis: 'user-text', text: '文件结论为使用 WAL 模式。' };
      }
      if (step === 1) {
        assert.equal(context.replyContext?.file?.ref, 'F1');
        return { kind: 'read-group-file', fileRef: 'F1', find: '6060' };
      }
      return { kind: 'contextual', basis: 'user-text', text: 'DOCX 文档中的部署端口为 6060。' };
    },
  };

  const app = new Assistant({
    store,
    model,
    groups: new Set([group]),
    selfId: '42',
    media,
    supplement: {
      async retrieve() {
        publicSearchCalls++;
        return { kind: 'empty' };
      },
    },
    transport: { async send(_q, reply) { sent.push(reply); return { kind: 'confirmed', messageId: `bot-${sent.length}` }; } },
  });

  // Flow A: Standalone group_upload notice followed by "@bot 总结刚才发的文件"
  await app.handle({
    post_type: 'notice',
    notice_type: 'group_upload',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    file: { id: 'f-recent-md', name: 'summary.md', size: 128, busid: 102 },
  });

  const resA = await app.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 910,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '总结一下刚才发的文件' } }],
  });
  assert.equal(resA.kind, 'replied');
  assert.ok(sent[0]?.includes('WAL 模式'));
  // Private secret from group file must be blocked from public_search
  assert.equal(publicSearchCalls, 0);

  // Flow B: Reply to a file message directly without recent_group_context
  mode = 'reply';
  const resB = await app.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 8,
    message_id: 911,
    message: [{ type: 'reply', data: { id: '801' } }, { type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '部署端口是多少？' } }],
  });
  assert.equal(resB.kind, 'replied');
  assert.ok(sent[1]?.includes('6060'));

  // Group file turns are ephemeral (zero writes to KB sources and zero long-term history writes)
  assert.equal(store.sourceCatalog(group, 'private').total, 0);
  const hist = store.memory.search({ selfId: '42', group, senderId: '8' }, '部署端口');
  assert.equal(hist.length, 0);
});

test('groupMessages deduplicates cross-event group_upload and message file segment preferring real message_id and merged busid', t => {
  const { store } = storeFixture(t);
  const allowed = new Set([group]);
  const baseNow = 1_800_000_000_000;

  // Case 1: group_upload arrives 11ms before message file segment with different fileId
  const noticeFirst = parseGroupMessageLog({
    post_type: 'notice',
    notice_type: 'group_upload',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    file: { id: 'c465d57f4722d85e574afe93d2ff0260', name: '白皮书.pdf', size: 4674185, busid: 102 },
  }, allowed, '42')!;
  const msgSecond = parseGroupMessageLog({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 1074794342,
    sender: { card: '张三' },
    message: [{ type: 'file', data: { file: '白皮书.pdf', file_id: '/d20ef403-ac7f-499c-893d-212e2a978d72', file_size: '4674185' } }],
  }, allowed, '42')!;

  store.groupMessages.record(noticeFirst, baseNow);
  store.groupMessages.record(msgSecond, baseNow + 11);

  const files1 = new Map<string, IncomingFileRef>();
  const page1 = store.groupMessages.recentContextPage(group, '999', '7', baseNow + 2000, {
    registerFile: ref => registerGroupFile(files1, ref),
  });
  assert.equal(page1.messages.length, 1);
  assert.equal(page1.messages[0]?.speaker, '张三(当前提问者)');
  assert.equal(page1.messages[0]?.file?.ref, 'F1');
  assert.equal(files1.get('F1')?.fileId, '/d20ef403-ac7f-499c-893d-212e2a978d72');
  assert.equal(files1.get('F1')?.busid, 102);

  // Case 2: reverse order (message file segment before group_upload) retains real message_id and merges busid
  const g2 = groupScope('102');
  const allowed2 = new Set([g2]);
  const msgFirst = parseGroupMessageLog({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 102,
    user_id: 7,
    message_id: 1074794343,
    sender: { card: '张三' },
    message: [{ type: 'file', data: { file: '白皮书.pdf', file_id: '/uuid-2', file_size: '4674185' } }],
  }, allowed2, '42')!;
  const noticeSecond = parseGroupMessageLog({
    post_type: 'notice',
    notice_type: 'group_upload',
    self_id: 42,
    group_id: 102,
    user_id: 7,
    file: { id: 'md5-2', name: '白皮书.pdf', size: 4674185, busid: 102 },
  }, allowed2, '42')!;

  store.groupMessages.record(msgFirst, baseNow);
  store.groupMessages.record(noticeSecond, baseNow + 50);
  const files2 = new Map<string, IncomingFileRef>();
  const page2 = store.groupMessages.recentContextPage(g2, '999', '7', baseNow + 2000, {
    registerFile: ref => registerGroupFile(files2, ref),
  });
  assert.equal(page2.messages.length, 1);
  assert.equal(page2.messages[0]?.speaker, '张三(当前提问者)');
  assert.equal(files2.get('F1')?.fileId, '/uuid-2');
  assert.equal(files2.get('F1')?.busid, 102);

  // Case 3: two distinct real message uploads with different message_id and fileId within 10s remain separate
  const g3 = groupScope('103');
  const allowed3 = new Set([g3]);
  const real1 = parseGroupMessageLog({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 103,
    user_id: 7,
    message_id: 2001,
    message: [{ type: 'file', data: { file: 'doc.pdf', file_id: '/uuid-a', file_size: '1024' } }],
  }, allowed3, '42')!;
  const real2 = parseGroupMessageLog({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 103,
    user_id: 7,
    message_id: 2002,
    message: [{ type: 'file', data: { file: 'doc.pdf', file_id: '/uuid-b', file_size: '1024' } }],
  }, allowed3, '42')!;
  store.groupMessages.record(real1, baseNow);
  store.groupMessages.record(real2, baseNow + 500);
  const files3 = new Map<string, IncomingFileRef>();
  const page3 = store.groupMessages.recentContextPage(g3, '999', '7', baseNow + 2000, {
    registerFile: ref => registerGroupFile(files3, ref),
  });
  assert.equal(page3.messages.length, 2);
  // Read-time handle dedup assigns the same F1 handle to identical name+size files
  assert.equal(page3.messages[0]?.file?.ref, 'F1');
  assert.equal(page3.messages[1]?.file?.ref, 'F1');
  assert.equal(files3.size, 1);
});

test('loadOneBotGroupFile ignores non-HTTP Windows local paths in data.url and reports timeout separately', async () => {
  const fakeFetcher = PublicHttpFetcher.forTesting(
    async () => [{ address: '93.184.216.34', family: 4 }],
    (_options, onResponse) => {
      const payload = Buffer.from('# Fallback\n\nFetched via HTTPS URL.', 'utf8');
      return {
        once() {},
        destroy() {},
        end() {
          queueMicrotask(() => onResponse({
            statusCode: 200,
            headers: { 'content-type': 'text/plain' },
            body: { async *[Symbol.asyncIterator]() { yield payload; } },
            destroy() {},
          }));
        },
      };
    },
  );

  const winUrlRes = await loadOneBotGroupFile({
    client: {
      async getFile() {
        return {
          ok: true,
          retcode: 0,
          echo: '1',
          data: { file: 'C:\\nonexistent\\missing.md', url: 'D:\\nonexistent\\missing.md' },
        };
      },
      async getGroupFileUrl() {
        return {
          ok: true,
          retcode: 0,
          echo: '2',
          data: { url: 'https://multimedia.nt.qq.com.cn/download?rkey=valid' },
        };
      },
    },
    fetcher: fakeFetcher,
    group,
    ref: { fileId: 'f-win', name: 'notes.md', busid: 102 },
  });
  assert.equal(winUrlRes.ok, true);
  if (winUrlRes.ok) assert.ok(Buffer.from(winUrlRes.bytes).toString('utf8').includes('Fetched via HTTPS URL'));

  const timeoutRes = await loadOneBotGroupFile({
    client: {
      async getFile() {
        return { ok: false, reason: 'timeout' };
      },
      async getGroupFileUrl() {
        return { ok: false, reason: 'rejected', retcode: 1400 };
      },
    },
    fetcher: fakeFetcher,
    group,
    ref: { fileId: 'f-slow', name: 'large.pdf', busid: 102 },
  });
  assert.equal(timeoutRes.ok, false);
  if (!timeoutRes.ok) assert.equal(timeoutRes.code, 'timeout');
});

test('parseGroupEvent accepts non-numeric replyToId, rejects whitespace/control-char IDs, and Assistant populates round.reply.file', async t => {
  const { store } = storeFixture(t);
  const allowed = new Set([group]);

  for (const validId of ['file-msg-101', 'upload:abc']) {
    const ev = parseGroupEvent({
      post_type: 'message',
      message_type: 'group',
      self_id: 42,
      group_id: 101,
      user_id: 7,
      message_id: validId,
      message: [
        { type: 'reply', data: { id: validId } },
        { type: 'at', data: { qq: '42' } },
        { type: 'text', data: { text: '解析这个文件' } },
      ],
    }, allowed, '42');
    assert.ok(ev, `expected valid event for ${validId}`);
    assert.equal(ev.messageId, validId);
    assert.equal(ev.replyToId, validId);
  }

  for (const invalidId of ['bad id', 'bad\tid', 'bad\nid', 'bad\x00id', 'bad\u202eid', '   ']) {
    const badMsg = parseGroupEvent({
      post_type: 'message',
      message_type: 'group',
      self_id: 42,
      group_id: 101,
      user_id: 7,
      message_id: invalidId,
      message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: 'hi' } }],
    }, allowed, '42');
    assert.equal(badMsg, null);

    const badReply = parseGroupEvent({
      post_type: 'message',
      message_type: 'group',
      self_id: 42,
      group_id: 101,
      user_id: 7,
      message_id: 'valid-msg-1',
      message: [
        { type: 'reply', data: { id: invalidId } },
        { type: 'at', data: { qq: '42' } },
        { type: 'text', data: { text: 'hi' } },
      ],
    }, allowed, '42');
    assert.ok(badReply);
    assert.equal(badReply.replyToId, undefined);
  }

  const roundSnapshots: Array<{ reply?: { file?: { ref: string; name: string } } }> = [];
  const resolvedReplyIds: string[] = [];
  const app = new Assistant({
    store,
    groups: allowed,
    selfId: '42',
    media: {
      async resolveReply(replyToId) {
        resolvedReplyIds.push(replyToId);
        return {
          reply: { messageId: replyToId, senderAlias: '群友B', text: '[文件: report.pdf]', imageCount: 0 },
          images: [],
          files: [{ fileId: 'f-non-num', name: 'report.pdf', size: 1024 }],
        };
      },
    },
    transport: { async send() { return { kind: 'confirmed', messageId: 'bot-non-num' }; } },
    model: {
      promptIdentity: 'qqbot-context-v9',
      async answer() { return { kind: 'unknown' }; },
      async act(_q, _e, _step, context) {
        const blocks = context?.prompt?.blocks.map(b => JSON.parse(b.json) as Record<string, unknown>) ?? [];
        const roundBlock = blocks.findLast(b => b.kind === 'round') as { reply?: { file?: { ref: string; name: string } } } | undefined;
        if (roundBlock) roundSnapshots.push(roundBlock);
        return { kind: 'chat', text: '已看到引用的文件。' };
      },
    },
  });

  await app.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: 101,
    user_id: 7,
    message_id: 'msg-ask-1',
    message: [
      { type: 'reply', data: { id: 'file-msg-101' } },
      { type: 'at', data: { qq: '42' } },
      { type: 'text', data: { text: '看下这个文件' } },
    ],
  });

  assert.deepEqual(resolvedReplyIds, ['file-msg-101']);
  assert.deepEqual(roundSnapshots[0]?.reply?.file, { ref: 'F1', name: 'report.pdf', size: 1024 });
});

test('loadOneBotGroupFile reads local files asynchronously without blocking event-loop timers and enforces symlink, size, and abort contracts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-groupfile-async-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const payload = Buffer.alloc(1024 * 1024, 0x61);
  const localMd = join(dir, 'async-notes.md');
  writeFileSync(localMd, payload);

  const oversizedMd = join(dir, 'too-big.md');
  writeFileSync(oversizedMd, Buffer.alloc(4 * 1024 * 1024 + 16, 0x62));

  let remoteFetchCount = 0;
  const fakeFetcher = PublicHttpFetcher.forTesting(
    async () => [{ address: '93.184.216.34', family: 4 }],
    (_options, onResponse) => {
      remoteFetchCount++;
      const remoteBody = Buffer.from('# Remote Fallback\n\nLoaded via HTTPS.', 'utf8');
      return {
        once() {},
        destroy() {},
        end() {
          queueMicrotask(() => onResponse({
            statusCode: 200,
            headers: { 'content-type': 'text/plain' },
            body: { async *[Symbol.asyncIterator]() { yield remoteBody; } },
            destroy() {},
          }));
        },
      };
    },
  );

  // 1. Local file read yields to event-loop timers instead of blocking synchronously
  const order: string[] = [];
  const pendingRead = loadOneBotGroupFile({
    client: {
      async getFile() {
        return { ok: true, retcode: 0, echo: '1', data: { file: localMd } };
      },
      async getGroupFileUrl() {
        return { ok: false, reason: 'rejected', retcode: 404 };
      },
    },
    fetcher: fakeFetcher,
    group,
    ref: { fileId: 'f-async', name: 'async-notes.md' },
    cacheDirs: [dir],
  }).then(res => {
    order.push('loaded');
    return res;
  });
  setImmediate(() => order.push('timer'));
  const asyncRes = await pendingRead;
  assert.equal(asyncRes.ok, true);
  if (asyncRes.ok) assert.equal(asyncRes.bytes.byteLength, payload.byteLength);
  assert.equal(order[0], 'timer');
  assert.equal(order[1], 'loaded');
  assert.equal(remoteFetchCount, 0);

  // 2. Oversized local file is rejected with too-large without falling back to remote URL
  const tooLargeRes = await loadOneBotGroupFile({
    client: {
      async getFile() {
        return {
          ok: true,
          retcode: 0,
          echo: '2',
          data: { file: oversizedMd, url: 'https://multimedia.nt.qq.com.cn/fallback.md' },
        };
      },
      async getGroupFileUrl() {
        return { ok: false, reason: 'rejected', retcode: 404 };
      },
    },
    fetcher: fakeFetcher,
    group,
    ref: { fileId: 'f-big', name: 'too-big.md' },
    cacheDirs: [dir],
  });
  assert.equal(tooLargeRes.ok, false);
  if (!tooLargeRes.ok) assert.equal(tooLargeRes.code, 'too-large');
  assert.equal(remoteFetchCount, 0);

  // 3. Symlink local path is rejected and falls back to remote URL
  const linkMd = join(dir, 'link.md');
  let symlinkCreated = false;
  try {
    symlinkSync(localMd, linkMd, 'file');
    symlinkCreated = true;
  } catch (err) {
    if (process.platform !== 'win32' || (err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
  }
  if (symlinkCreated) {
    const symlinkRes = await loadOneBotGroupFile({
      client: {
        async getFile() {
          return {
            ok: true,
            retcode: 0,
            echo: '3',
            data: { file: linkMd, url: 'https://multimedia.nt.qq.com.cn/symlink-fallback.md' },
          };
        },
        async getGroupFileUrl() {
          return { ok: false, reason: 'rejected', retcode: 404 };
        },
      },
      fetcher: fakeFetcher,
      group,
      ref: { fileId: 'f-link', name: 'link.md' },
      cacheDirs: [dir],
    });
    assert.equal(symlinkRes.ok, true);
    if (symlinkRes.ok) assert.ok(Buffer.from(symlinkRes.bytes).toString('utf8').includes('Remote Fallback'));
    assert.equal(remoteFetchCount, 1);
  }

  // 4. Aborted signal skips remote fallback and returns timeout
  const controller = new AbortController();
  const fetchesBeforeAbort = remoteFetchCount;
  const abortedRes = await loadOneBotGroupFile({
    client: {
      async getFile() {
        controller.abort();
        return {
          ok: true,
          retcode: 0,
          echo: '4',
          data: { file: localMd, url: 'https://multimedia.nt.qq.com.cn/aborted.md' },
        };
      },
      async getGroupFileUrl() {
        return { ok: true, retcode: 0, echo: '5', data: { url: 'https://multimedia.nt.qq.com.cn/aborted2.md' } };
      },
    },
    fetcher: fakeFetcher,
    group,
    ref: { fileId: 'f-abort', name: 'async-notes.md', url: 'https://multimedia.nt.qq.com.cn/ref.md' },
    cacheDirs: [dir],
    signal: controller.signal,
  });
  assert.equal(abortedRes.ok, false);
  if (!abortedRes.ok) assert.equal(abortedRes.code, 'timeout');
  assert.equal(remoteFetchCount, fetchesBeforeAbort);
});

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=',
  'base64',
);

test('OneBot local file and image reads default to closed and confine reads to allowlisted cache roots', async t => {
  const baseDir = mkdtempSync(join(tmpdir(), 'qqbot-cache-confine-'));
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));

  const cacheDir = join(baseDir, 'cache');
  const siblingPrefixDir = join(baseDir, 'cache-evil');
  const outsideDir = join(baseDir, 'outside');
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(siblingPrefixDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const inRootTxt = join(cacheDir, 'inside.txt');
  const inRootPng = join(cacheDir, 'inside.png');
  const outsideTxt = join(outsideDir, 'secret.txt');
  const outsidePng = join(outsideDir, 'secret.png');
  const siblingTxt = join(siblingPrefixDir, 'prefix.txt');

  writeFileSync(inRootTxt, 'inside-cache-ok', 'utf8');
  writeFileSync(inRootPng, PNG_1X1);
  writeFileSync(outsideTxt, 'CANARY_OUTSIDE_SECRET_TEXT', 'utf8');
  writeFileSync(outsidePng, PNG_1X1);
  writeFileSync(siblingTxt, 'CANARY_PREFIX_CONFUSION', 'utf8');

  const escapeDirLink = join(cacheDir, 'escape-dir');
  let dirSymlinkCreated = false;
  try {
    symlinkSync(outsideDir, escapeDirLink, process.platform === 'win32' ? 'junction' : 'dir');
    dirSymlinkCreated = true;
  } catch (err) {
    if (process.platform !== 'win32' || (err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
  }

  const leafLink = join(cacheDir, 'leaf-link.txt');
  let fileSymlinkCreated = false;
  try {
    symlinkSync(inRootTxt, leafLink, 'file');
    fileSymlinkCreated = true;
  } catch (err) {
    if (process.platform !== 'win32' || (err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
  }

  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => new Promise<void>(resolve => {
    for (const socket of server.clients) socket.terminate();
    server.close(() => resolve());
  }));
  server.on('connection', (socket: WebSocket) => {
    socket.on('message', raw => {
      const req = JSON.parse(raw.toString()) as { action: string; params: Record<string, string>; echo: string };
      if (req.action === 'get_file') {
        const map: Record<string, Record<string, unknown>> = {
          'in-root': { file: inRootTxt },
          'outside': { file: outsideTxt },
          'sibling': { file: siblingTxt },
          'escape-parent': { file: join(escapeDirLink, 'secret.txt') },
          'leaf-link': { file: leafLink },
          'outside-with-b64': {
            file: outsideTxt,
            base64: `base64://${Buffer.from('safe-base64-fallback', 'utf8').toString('base64')}`,
          },
        };
        const data = map[req.params.file_id ?? ''];
        socket.send(JSON.stringify(data
          ? { status: 'ok', retcode: 0, echo: req.echo, data }
          : { status: 'failed', retcode: 404, echo: req.echo }));
      } else if (req.action === 'get_group_file_url') {
        socket.send(JSON.stringify({ status: 'failed', retcode: 404, echo: req.echo }));
      } else if (req.action === 'get_image') {
        const map: Record<string, Record<string, unknown>> = {
          'in-root.png': { file: inRootPng },
          'outside.png': { file: outsidePng },
          'escape-parent.png': { file: join(escapeDirLink, 'secret.png') },
          'outside-with-b64.png': {
            file: outsidePng,
            base64: `base64://${PNG_1X1.toString('base64')}`,
          },
        };
        const data = map[req.params.file ?? ''];
        socket.send(JSON.stringify(data
          ? { status: 'ok', retcode: 0, echo: req.echo, data }
          : { status: 'failed', retcode: 404, echo: req.echo }));
      }
    });
  });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr !== 'string');

  const client = new OneBotClient({ url: `ws://127.0.0.1:${addr.port}`, token: 'tok', onEvent: async () => undefined });
  t.after(() => client.close());
  await client.connect();

  // 1. Default-closed: no cacheDirs configured skips local reads and falls back to base64
  const closedResolver = new OneBotMediaResolver({ client });
  const closedFile = await closedResolver.loadGroupFile(group, { fileId: 'in-root', name: 'inside.txt' });
  assert.equal(closedFile.ok, false);
  const closedImg = await closedResolver.loadImages([{ file: 'in-root.png', source: 'current' }]);
  assert.equal(closedImg.images.length, 0);

  const closedFallbackFile = await closedResolver.loadGroupFile(group, { fileId: 'outside-with-b64', name: 'notes.txt' });
  assert.equal(closedFallbackFile.ok, true);
  if (closedFallbackFile.ok) {
    assert.equal(Buffer.from(closedFallbackFile.bytes).toString('utf8'), 'safe-base64-fallback');
  }
  const closedFallbackImg = await closedResolver.loadImages([{ file: 'outside-with-b64.png', source: 'current' }]);
  assert.equal(closedFallbackImg.images.length, 1);

  // 2. Configured cacheDir: allows in-root files, rejects out-of-root, sibling prefix, parent symlinks, and leaf symlinks
  const confinedResolver = new OneBotMediaResolver({ client, cacheDirs: [cacheDir] });

  const allowedFile = await confinedResolver.loadGroupFile(group, { fileId: 'in-root', name: 'inside.txt' });
  assert.equal(allowedFile.ok, true);
  if (allowedFile.ok) assert.equal(Buffer.from(allowedFile.bytes).toString('utf8'), 'inside-cache-ok');

  const allowedImg = await confinedResolver.loadImages([{ file: 'in-root.png', source: 'current' }]);
  assert.equal(allowedImg.images.length, 1);

  const rejectedOutsideFile = await confinedResolver.loadGroupFile(group, { fileId: 'outside', name: 'secret.txt' });
  assert.equal(rejectedOutsideFile.ok, false);

  const rejectedOutsideImg = await confinedResolver.loadImages([{ file: 'outside.png', source: 'current' }]);
  assert.equal(rejectedOutsideImg.images.length, 0);

  const rejectedSiblingFile = await confinedResolver.loadGroupFile(group, { fileId: 'sibling', name: 'prefix.txt' });
  assert.equal(rejectedSiblingFile.ok, false);

  if (dirSymlinkCreated) {
    const rejectedParentLinkFile = await confinedResolver.loadGroupFile(group, { fileId: 'escape-parent', name: 'secret.txt' });
    assert.equal(rejectedParentLinkFile.ok, false);
    const rejectedParentLinkImg = await confinedResolver.loadImages([{ file: 'escape-parent.png', source: 'current' }]);
    assert.equal(rejectedParentLinkImg.images.length, 0);
  }

  if (fileSymlinkCreated) {
    const rejectedLeafLinkFile = await confinedResolver.loadGroupFile(group, { fileId: 'leaf-link', name: 'leaf-link.txt' });
    assert.equal(rejectedLeafLinkFile.ok, false);
  }

  // 3. parseOneBotCacheDirs accepts absolute paths and drops empty, relative, UNC, and null-byte entries
  assert.deepEqual(parseOneBotCacheDirs({}), []);
  const parsed = parseOneBotCacheDirs({
    QQBOT_ONEBOT_CACHE_DIRS: [
      '',
      `  ${cacheDir}  `,
      'relative/path',
      '\\\\server\\share\\cache',
      '//server/share/cache',
      `${cacheDir}\0evil`,
      cacheDir,
      outsideDir,
    ].join(delimiter),
  });
  assert.deepEqual(parsed, [cacheDir, outsideDir]);
});
