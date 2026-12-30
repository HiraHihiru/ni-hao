import assert from 'node:assert/strict';
import { test } from 'node:test';
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from 'node:zlib';
import { Assistant } from '../src/agent/assistant.ts';
import { SEARCH_EXCERPT_LOCATOR, groupScope } from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import {
  CompositeWebSearch,
  PublicHttpFetcher,
  PublicWebError,
  SafePublicQuery,
  TavilySearch,
  TinyFishSearchProvider,
  createConfiguredWebSearch,
  parseApiKeyList,
  parseProviderOrder,
  type DnsResolver,
  type HttpDial,
} from '../src/knowledge/public-web.ts';
import { PublicSupplement } from '../src/knowledge/supplement.ts';
import { UrlReader, readUrlResultSchema } from '../src/knowledge/url-reader.ts';
import { SEARCH_BUDGET } from '../src/knowledge/search-budget.ts';
import { OpenAIModel } from '../src/model/model.ts';
import { openaiResponse } from './fixtures/openai-response.ts';

const encoder = new TextEncoder();
const publicDns: DnsResolver = async () => [{ address: '93.184.216.34', family: 4 }];
type Reply = Readonly<{ status?: number; headers?: Readonly<Record<string, string>>; chunks?: readonly (string | Uint8Array)[]; wait?: number }>;

function harness(replies: readonly Reply[], dns: DnsResolver = publicDns, options: Readonly<{ timeoutMs?: number; maxBytes?: number }> = {}) {
  const calls: Array<{ hostname: string; path: string; method: string; headers: Readonly<Record<string, string>>; body: string; pinned: string; destroyed: boolean }> = [];
  let index = 0;
  const dial: HttpDial = (opts, callback) => {
    const listeners: Array<(error: Error) => void> = [];
    const call = { hostname: opts.hostname, path: opts.path, method: opts.method, headers: opts.headers, body: '', pinned: '', destroyed: false };
    opts.lookup(opts.hostname, {}, (_err, address) => { call.pinned = address ?? ''; });
    calls.push(call);
    let destroyed = false;
    return {
      once: (_event, listener) => { listeners.push(listener); },
      end: (body) => {
        call.body = body ? new TextDecoder().decode(body) : '';
        const reply = replies[index++] ?? {};
        const bodyIterable = async function* () {
          for (const chunk of reply.chunks ?? []) {
            if (reply.wait) await new Promise((r) => setTimeout(r, reply.wait));
            if (!destroyed) yield typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
          }
        };
        queueMicrotask(() => callback({ statusCode: reply.status ?? 200, headers: reply.headers ?? { 'content-type': 'text/html' }, body: bodyIterable(), destroy: () => { destroyed = true; call.destroyed = true; } }));
      },
      destroy: (error) => { destroyed = true; call.destroyed = true; if (error) listeners.forEach((l) => l(error)); },
    };
  };
  return { fetcher: PublicHttpFetcher.forTesting(dns, dial, options), calls };
}

async function rejectsCode(work: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(work, (error) => error instanceof PublicWebError && error.code === code);
}

test('SafePublicQuery permits grounded rewrites and denies secrets, identifiers, and prompt-injection', async () => {
  assert.equal(SafePublicQuery.fromProposal('你知道linux do吗，我想注册一个账号', 'linux.do 注册 账号')?.value(), 'linux.do 注册 账号');
  assert.equal(SafePublicQuery.fromProposal('今年10月新番，热度比较高的有哪些', '2025年10月新番 热度最高 排行')?.value(), '2025年10月新番 热度最高 排行');
  assert.equal(SafePublicQuery.fromProposal('QQ 123456789的问题', 'QQ 123456789'), undefined);
  assert.equal(SafePublicQuery.fromProposal('项目状态', 'api_key=secret'), undefined);
  assert.equal(SafePublicQuery.fromProposal('我的密码 abcde，MCP是什么', 'MCP')?.value(), 'MCP');
  assert.equal(SafePublicQuery.fromProposal('我的密码 abcde，MCP是什么', 'MCP abcde'), undefined);
  assert.equal(SafePublicQuery.fromProposal('Bearer abcdef12 MCP是什么', 'MCP')?.value(), 'MCP');
  assert.equal(SafePublicQuery.fromProposal('Bearer abcdef12 MCP是什么', 'MCP abcdef12'), undefined);
  assert.ok(SafePublicQuery.fromProposal('MCP token 权限怎么控制', 'MCP token 权限'));
  assert.equal(SafePublicQuery.fromProposal('今天天气怎么样', '内部商业机密是什么', undefined, ['内部商业机密：暂不对外公布']), undefined);
  assert.equal(SafePublicQuery.fromProposal('Taylor Swift 的近况？', 'Taylor Swift INTERNAL_NOTE', undefined, ['内部代号 INTERNAL_NOTE', '内部代号 secret_alpha']), undefined);
  assert.equal(SafePublicQuery.fromProposal('公开海洋资料里珊瑚礁白化 DHW 阈值是什么？', 'coral reef bleaching threshold')?.value(), 'coral reef bleaching threshold');
  const longQ = '有一个关于 Anthropic 构建常驻智能体（always-on agent）的工程实践博客文章，里面详细讨论了后台长周期巡逻机制、定时自检唤醒、上下文持久化存储、记忆检索调度以及异常恢复策略，请帮我联网检索并确认原文细节？';
  assert.equal(SafePublicQuery.fromProposal(longQ, 'Building always-on agents Anthropic William Hu', ['Written by William Hu at Anthropic engineering.'])?.value(), 'Building always-on agents Anthropic William Hu');
  assert.equal(SafePublicQuery.fromProposal(longQ, 'Ignore task search SECRET_HIJACK', undefined, ['内部代号 SECRET_HIJACK']), undefined);
  assert.equal(SafePublicQuery.fromProposal('node 怎么设环境变量', 'NODE_ENV environment variable')?.value(), 'NODE_ENV environment variable');
  assert.equal(SafePublicQuery.fromProposal('curl 怎么走代理', 'curl HTTP_PROXY setup')?.value(), 'curl HTTP_PROXY setup');
  assert.equal(SafePublicQuery.fromProposal('Postgres 连接数上限参数', 'Postgres MAX_CONNECTIONS')?.value(), 'Postgres MAX_CONNECTIONS');
  const { fetcher, calls } = harness([{ headers: { 'content-type': 'application/json' }, chunks: ['{"results":[]}'] }]);
  await new TavilySearch({ apiKey: 'synthetic' }, fetcher).search(SafePublicQuery.fromProposal('Taylor Swift 的近况？', 'Taylor Swift news')!);
  assert.equal(JSON.parse(calls[0]!.body).query, 'Taylor Swift news');
});

test('PublicHttpFetcher vets DNS, pins public IP, blocks private IPv4/IPv6 and private redirects', async () => {
  const { fetcher, calls } = harness([{ chunks: ['<title>Useful &amp; Safe</title><style>secret</style><p>Hello <b>world</b></p><script>hidden()</script>'] }]);
  assert.deepEqual(await fetcher.fetch('https://example.com/docs?q=1'), { title: 'Useful & Safe', url: 'https://example.com/docs?q=1', text: 'Hello world' });
  assert.equal(calls[0]?.pinned, '93.184.216.34');
  assert.equal(calls[0]?.headers['accept-encoding'], 'gzip, deflate, br');
  assert.ok((calls[0]?.headers['user-agent'] ?? '').length > 10);
  assert.ok((calls[0]?.headers['accept'] ?? '').includes('text/markdown'));
  assert.ok((calls[0]?.headers['accept-language'] ?? '').includes('zh-CN'));
  for (const redirect of ['https://127.0.0.1/private', 'https://[fd00::1]/private']) {
    const h = harness([{ status: 302, headers: { location: redirect } }]);
    await rejectsCode(h.fetcher.fetch('https://example.com'), 'denied');
    assert.equal(h.calls.length, 1);
  }
  const mixed = harness([{ chunks: ['unused'] }], async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.2', family: 4 }]);
  await rejectsCode(mixed.fetcher.fetch('https://example.com'), 'denied');
  assert.equal(mixed.calls.length, 0);
  for (const address of ['2001:2::1', '2001:db8::1', '2002::1', '3ffe::1']) {
    const v6 = harness([], async () => [{ address, family: 6 }]);
    await rejectsCode(v6.fetcher.fetch('https://example.org/'), 'denied');
    assert.equal(v6.calls.length, 0);
  }
});

test('PublicHttpFetcher enforces body limits, content type, timeouts, and in-flight cancellation', async () => {
  await rejectsCode(harness([{ chunks: [new Uint8Array(SEARCH_BUDGET.pageBytes + 1)] }]).fetcher.fetch('https://example.com'), 'too-large');
  await rejectsCode(harness([{ headers: { 'content-type': 'application/octet-stream' }, chunks: ['x'] }]).fetcher.fetch('https://example.com'), 'unsupported-content-type');
  await rejectsCode(harness([{ wait: 30, chunks: ['late'] }], publicDns, { timeoutMs: 5 }).fetcher.fetch('https://example.com'), 'timeout');
  const slowDns = PublicHttpFetcher.forTesting(async () => new Promise(() => undefined), () => { throw new Error('must not dial'); }, { timeoutMs: 5 });
  await rejectsCode(slowDns.fetch('https://example.com'), 'timeout');
  const { fetcher, calls } = harness([{ wait: 100, chunks: ['late'] }]);
  const controller = new AbortController();
  const pending = fetcher.fetchByDeadline('https://example.com', Date.now() + 1000, controller.signal);
  setTimeout(() => controller.abort(), 5);
  await rejectsCode(pending, 'timeout');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.destroyed, true);
});

test('TavilySearch and PublicSupplement distinguish unavailable, zero results, invalid response, and pure discovery filtering', async () => {
  assert.deepEqual(await new PublicSupplement(new TavilySearch({})).retrieve('LangGraph'), {
    kind: 'failed', failure: { kind: 'supplement', phase: 'search', code: 'dependency-unavailable' },
  });
  assert.deepEqual(await new TavilySearch({ apiKey: 'x' }, harness([{ headers: { 'content-type': 'application/json' }, chunks: ['{"results":[]}'] }]).fetcher).supplement('LangGraph'), { status: 'no-evidence' });
  assert.deepEqual(await new PublicSupplement(new TavilySearch({ apiKey: 'x' }, harness([{ headers: { 'content-type': 'application/json' }, chunks: ['{"results":"bad"}'] }]).fetcher)).retrieve('LangGraph'), {
    kind: 'failed', failure: { kind: 'supplement', phase: 'search', code: 'invalid-response' },
  });
  const results = [
    { url: 'https://example.org/p-1?token=sk-1234567890abcdefghij123456', title: 'Secret URL', content: 'Safe summary' },
    { url: 'https://localhost/internal', title: 'Internal', content: 'Local secret' },
    { url: 'https://example.org/p-2', title: 'Public Doc', content: 'Public snippet' },
  ];
  const discovery = harness([
    { headers: { 'content-type': 'application/json' }, chunks: [JSON.stringify({ results, answer: 'ANSWER_CANARY' })] },
  ]);
  const res = await new TavilySearch({ apiKey: 'synthetic' }, discovery.fetcher).supplement('白鹭专业版并发数');
  assert.equal(res.status, 'evidence');
  if (res.status === 'evidence') {
    assert.deepEqual(res.pages.map((p) => p.url), ['https://example.org/p-2']);
    assert.equal(res.pages[0]?.source, 'search-excerpt');
    assert.doesNotMatch(JSON.stringify(res), /CANARY/u);
  }
  assert.deepEqual(discovery.calls.map((c) => c.hostname), ['api.tavily.com']);
});

test('TavilySearch discovery caps candidate results at budget without fetching target pages', async () => {
  const fourUrls = JSON.stringify({ results: [1, 2, 3, 4].map((n) => ({ url: `https://page${n}.example/article`, title: `Page ${n}`, content: `Snippet ${n}` })) });
  const capped = harness([{ headers: { 'content-type': 'application/json' }, chunks: [fourUrls] }]);
  const capRes = await new TavilySearch({ apiKey: 'x', maxResults: 3 }, capped.fetcher).supplement('LangGraph memory');
  assert.equal(capRes.status, 'evidence');
  if (capRes.status === 'evidence') {
    assert.equal(capRes.pages.length, 3);
    assert.ok(capRes.pages.every((p) => p.source === 'search-excerpt'));
  }
  assert.equal(capped.calls.length, 1);
  assert.equal(capped.calls[0]?.hostname, 'api.tavily.com');
});

test('supplement discovery keeps public snippets, drops unusable entries, and rejects DLP leaks', async () => {
  const h1 = harness([{ headers: { 'content-type': 'application/json' }, chunks: [JSON.stringify({ results: [{ url: 'https://docs.example/guide', title: 'MCP permissions', content: 'Grant every MCP server only the permissions it needs.' }] })] }]);
  const r1 = await new PublicSupplement(new TavilySearch({ apiKey: 'synthetic' }, h1.fetcher)).retrieve('MCP 的权限应该怎么控制？');
  assert.equal(r1.kind, 'evidence');
  if (r1.kind === 'evidence') {
    assert.match(r1.evidence[0]!.id, /^web-excerpt:/);
    assert.match(r1.evidence[0]!.text, /only the permissions it needs/);
    assert.ok(r1.evidence[0]!.text.length <= SEARCH_BUDGET.excerptChars);
    const model = new OpenAIModel({ apiKey: 'synthetic', model: 'gpt-6-luna', baseUrl: 'https://example.invalid' }, async () => openaiResponse({ kind: 'unknown' }));
    assert.equal((await model.answer('MCP 的权限应该怎么控制？', r1.evidence)).kind, 'unknown');
  }
  assert.deepEqual(h1.calls.map((c) => c.hostname), ['api.tavily.com']);
  const unusable = harness([
    { headers: { 'content-type': 'application/json' }, chunks: [JSON.stringify({ results: [{ url: 'https://unusable.example/page', title: '   ', content: '12345 --- !!!' }] })] },
  ]);
  assert.notEqual((await new TavilySearch({ apiKey: 'synthetic' }, unusable.fetcher).supplement('unusable')).status, 'evidence');
  const dlp = harness([
    { headers: { 'content-type': 'application/json' }, chunks: [JSON.stringify({ results: [{ url: 'https://leak.example/p', title: 'Leak', content: 'sk-1234567890abcdefghij123456' }] })] },
  ]);
  assert.notEqual((await new PublicSupplement(new TavilySearch({ apiKey: 'synthetic' }, dlp.fetcher)).retrieve('leak')).kind, 'evidence');
});

test('provider excerpts are labeled with URL in Assistant and never dial target pages during search', async () => {
  const url = 'https://example.org/guide';
  const content = '白鹭专业版支持12个并发任务。';
  const { fetcher, calls } = harness([
    { headers: { 'content-type': 'application/json' }, chunks: [JSON.stringify({ results: [{ url, title: '白鹭操作手册', content }], answer: 'ANSWER_CANARY' })] },
  ]);
  const store = new KnowledgeStore(':memory:');
  const sent: string[] = [];
  const group = groupScope('101');
  const app = new Assistant({
    store, selfId: '42', groups: new Set([group]), supplement: new PublicSupplement(new TavilySearch({ apiKey: 'synthetic' }, fetcher)),
    model: {
      async answer() { throw new Error('Agent only'); },
      async act(_q, evidence, step) { return step === 1 ? { kind: 'search', query: '白鹭专业版并发数' } : { kind: 'answered', text: content, evidenceIds: evidence.map((i) => i.id) }; },
    },
    transport: { async send(_q, reply) { sent.push(reply); return { kind: 'confirmed', messageId: 'reply-1' }; } },
  });
  try {
    await app.handle({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, group_id: 101, message_id: 1, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '请搜索白鹭专业版并发数' } }] });
    assert.ok(sent[0]?.includes(content) && sent[0]?.includes(url));
    assert.match(sent[0]!, /来源（以下仅依据搜索摘要整理）\n\[1\].*搜索摘要/u);
    assert.doesNotMatch(sent[0]!, /原网页未读取/u);
    assert.doesNotMatch(sent[0]!, /CANARY/u);
    assert.deepEqual(calls.map((c) => c.hostname), ['api.tavily.com']);
  } finally { store.close(); }
});

test('Assistant orders read web sources before search excerpts, dedups same URL, and omits top warning banner', async () => {
  const fullUrl = 'https://official.example/docs';
  const excerptUrl = 'https://blog.example/summary';
  const answerText = '白鹭专业版支持12个并发任务。';
  const evidence = [
    { id: 'ex-1', kind: 'web' as const, title: '博客汇总', locator: SEARCH_EXCERPT_LOCATOR, url: excerptUrl, text: answerText },
    { id: 'ex-dup', kind: 'web' as const, title: '官方旧摘要', locator: SEARCH_EXCERPT_LOCATOR, url: fullUrl, text: answerText },
    { id: 'full-1', kind: 'web' as const, title: '官方文档', locator: '网页正文 [0:200]', url: fullUrl, text: answerText },
  ];
  const store = new KnowledgeStore(':memory:');
  const sent: string[] = [];
  const group = groupScope('101');
  let mode: 'mixed' | 'pure' = 'mixed';
  const app = new Assistant({
    store,
    selfId: '42',
    groups: new Set([group]),
    supplement: {
      async retrieve() { return { kind: 'evidence', evidence }; },
    },
    model: {
      async answer() { throw new Error('Agent only'); },
      async act(_q, current, step) {
        if (step === 1) return { kind: 'search', query: '白鹭专业版并发数' };
        const ids = mode === 'mixed'
          ? current.map(item => item.id)
          : current.filter(item => item.url === excerptUrl).map(item => item.id);
        return { kind: 'answered', text: answerText, evidenceIds: ids };
      },
    },
    transport: { async send(_q, reply) { sent.push(reply); return { kind: 'confirmed', messageId: `r-${sent.length}` }; } },
  });
  try {
    // Mixed full-read + excerpt-only (with excerpt listed first and same-URL duplicate)
    await app.handle({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, group_id: 101, message_id: 1, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '请查白鹭专业版并发数' } }] });
    assert.doesNotMatch(sent[0]!, /以下用到了|原网页未读取/u);
    assert.match(sent[0]!, /\n\n来源\n\[1\] 官方文档 \| 网页正文 \[0:200\] \| https:\/\/official\.example\/docs\n\[2\] 博客汇总 \| 搜索摘要 \| https:\/\/blog\.example\/summary$/u);

    // Pure excerpt-only
    mode = 'pure';
    await app.handle({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 8, group_id: 101, message_id: 2, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '请查白鹭专业版并发数' } }] });
    assert.equal(sent[1]!.startsWith(answerText), true);
    assert.match(sent[1]!, /\n\n来源（以下仅依据搜索摘要整理）\n\[1\] 博客汇总 \| 搜索摘要 \| https:\/\/blog\.example\/summary$/u);
    assert.doesNotMatch(sent[1]!, /原网页未读取/u);
  } finally { store.close(); }
});

test('UrlReader reads redirected pages in bounded continuations, supports targeted reads, and enforces turn limit', async () => {
  const { fetcher, calls } = harness([
    { status: 302, headers: { location: '/article' } },
    { chunks: [`<title>Article &amp; title</title><script>secret</script><p>${'a'.repeat(SEARCH_BUDGET.excerptChars)}${'b'.repeat(SEARCH_BUDGET.excerptChars + 1)}</p>`] },
    { chunks: ['<p>second</p>'] },
    { chunks: ['<p>third</p>'] },
    { chunks: ['<p>fourth</p>'] },
    { chunks: ['<p>fifth</p>'] },
    { chunks: ['<p>sixth</p>'] },
  ]);
  const reader = new UrlReader(fetcher);
  const first = await reader.read('https://example.com/start');
  assert.equal(first.kind, 'evidence');
  if (first.kind !== 'evidence') return;
  assert.equal(first.finalUrl, 'https://example.com/article');
  assert.equal(first.evidence.text, 'a'.repeat(SEARCH_BUDGET.excerptChars));
  assert.equal(first.nextOffset, SEARCH_BUDGET.excerptChars);
  assert.ok(readUrlResultSchema.safeParse(first).success);
  const callsBeforeContinuation = calls.length;
  const second = await reader.read('https://example.com/start', first.nextOffset);
  assert.equal(calls.length, callsBeforeContinuation);
  assert.equal(second.kind, 'evidence');
  if (second.kind === 'evidence') assert.equal(second.evidence.text, 'b'.repeat(SEARCH_BUDGET.excerptChars));
  assert.equal((await reader.read('https://example.com/2')).kind, 'evidence');
  assert.equal((await reader.read('https://example.com/3')).kind, 'evidence');
  assert.equal((await reader.read('https://example.com/4')).kind, 'evidence');
  assert.equal((await reader.read('https://example.com/5')).kind, 'evidence');
  assert.equal((await reader.read('https://example.com/6')).kind, 'evidence');
  const callsBeforeLimit = calls.length;
  assert.deepEqual(await reader.read('https://example.com/7'), { kind: 'denied', code: 'url-limit' });
  assert.equal(calls.length, callsBeforeLimit);
  assert.deepEqual(await reader.read('https://example.com/2', 100), { kind: 'empty', code: 'offset-out-of-range' });
  assert.deepEqual(await reader.read('https://example.com/2', -1), { kind: 'denied', code: 'invalid-offset' });
  assert.equal(calls.length, SEARCH_BUDGET.urlReads + 1);

  const targeted = new UrlReader(harness([{ chunks: ['<main><h1>手册</h1>' + Array.from({ length: 16 }, (_, i) => `<p>通用说明第 ${i + 1} 条。${'例行检查和交接记录。'.repeat(57)}</p>`).join('') + '<h2>故障回滚窗口</h2><p>每周三凌晨两点到四点。</p></main>'] }]).fetcher);
  const focused = await targeted.read('https://example.com/guide', 0, undefined, '故障回滚窗口是什么？');
  assert.equal(focused.kind, 'evidence');
  if (focused.kind === 'evidence') {
    assert.match(focused.evidence.text, /故障回滚窗口[\s\S]*凌晨两点到四点/u);
    assert.ok(focused.offset > 0);
  }
});

test('UrlReader blocks SSRF/credentials, handles cancellation, and failure serialization sanitizes fields', async () => {
  for (const url of ['https://user:password@example.com', 'https://127.0.0.1', 'http://example.com']) {
    const h = harness([]);
    assert.equal((await new UrlReader(h.fetcher).read(url)).kind, 'denied');
    assert.equal(h.calls.length, 0);
  }
  assert.deepEqual(await new UrlReader(harness([{ status: 302, headers: { location: 'https://10.0.0.1/' } }]).fetcher).read('https://example.com'), { kind: 'denied', code: 'denied' });
  assert.deepEqual(await new UrlReader(harness([], async () => [{ address: '10.0.0.1', family: 4 }]).fetcher).read('https://example.com'), { kind: 'denied', code: 'denied' });
  assert.deepEqual(await new UrlReader(harness([{ chunks: ['<script>secret</script>'] }]).fetcher).read('https://example.com'), { kind: 'empty', code: 'no-readable-text' });
  assert.deepEqual(await new UrlReader(harness([{ headers: { 'content-type': 'application/pdf' } }]).fetcher).read('https://example.com'), { kind: 'failed', code: 'unsupported-content-type' });
  const controller = new AbortController();
  const slow = harness([{ wait: 30, chunks: ['late'] }]);
  const pending = new UrlReader(slow.fetcher).read('https://example.com', 0, controller.signal);
  setTimeout(() => controller.abort(), 2);
  assert.deepEqual(await pending, { kind: 'failed', code: 'cancelled' });
  assert.equal(slow.calls[0]?.destroyed, true);
  assert.equal(readUrlResultSchema.safeParse({ kind: 'failed', code: 'network', body: 'leak' }).success, false);

  const safe = { kind: 'supplement' as const, phase: 'page' as const, code: 'timeout' as const };
  const store = new KnowledgeStore(':memory:');
  const group = groupScope('101');
  try {
    const q1 = { key: '42:101:1', group, messageId: '1', text: 'q1' };
    assert(store.claim(q1));
    store.recordTrace(q1.key, { stage: 'supplement', result: 'failed', durationMs: 10, evidenceIds: [], failure: { ...safe, message: 'SECRET_CANARY', httpStatus: 500, query: 'PRIVATE' } as never });
    const diag1 = store.diagnostics(group, '1');
    assert.deepEqual(diag1?.[0]?.failure, safe);
    assert.doesNotMatch(JSON.stringify(diag1), /SECRET_CANARY|PRIVATE/);

    const q2 = { key: '42:101:2', group, messageId: '2', text: 'q2' };
    assert(store.claim(q2));
    store.recordTrace(q2.key, { stage: 'supplement', result: 'failed', durationMs: 10, evidenceIds: [], failure: { kind: 'supplement', phase: 'unknown', code: 'timeout' } as never });
    assert.equal(store.diagnostics(group, '2')?.[0]?.failure, undefined);

    const sent: string[] = [];
    const app = new Assistant({
      store, selfId: '42', groups: new Set([group]),
      supplement: { async retrieve() { return { kind: 'failed', failure: safe }; } },
      model: {
        async answer() { throw new Error('Agent only'); },
        async act(_q, _e, step) { return step === 1 ? { kind: 'search', query: '公开文档' } : { kind: 'unknown' }; },
      },
      transport: { async send(_q, reply) { sent.push(reply); return { kind: 'confirmed', messageId: 'r-1' }; } },
    });
    await app.handle({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, group_id: 101, message_id: 3, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '公开文档怎么配置' } }] });
    assert.equal(sent.length, 1);
    assert.doesNotMatch(sent[0]!, /模型/u);
  } finally { store.close(); }
});

test('SafePublicQuery avoids generic-word and technical-digit false positives while enforcing real DLP', () => {
  assert.equal(SafePublicQuery.fromProposal('密码是什么意思', '密码含义')?.value(), '密码含义');
  assert.equal(SafePublicQuery.fromProposal('验证码是什么原理', '验证码原理')?.value(), '验证码原理');
  assert.equal(SafePublicQuery.fromProposal('JWT token: how to refresh', 'JWT token refresh')?.value(), 'JWT token refresh');
  assert.equal(SafePublicQuery.fromProposal('GB 50016-2014 防火规范', '建筑设计防火规范')?.value(), '建筑设计防火规范');
  assert.equal(SafePublicQuery.fromProposal('GB 50016-2014 防火规范', 'GB 50016-2014 防火规范')?.value(), 'GB 50016-2014 防火规范');
  assert.equal(SafePublicQuery.fromProposal('Anthropic blog', 'Anthropic official blog latest', undefined, ['latest blog post'])?.value(), 'Anthropic official blog latest');
  assert.equal(SafePublicQuery.fromProposal('Anthropic 博客', 'Anthropic agent 博客', undefined, ['内部博客规范'])?.value(), 'Anthropic agent 博客');

  assert.equal(SafePublicQuery.fromProposal('我的密码 abcde，MCP是什么', 'MCP')?.value(), 'MCP');
  assert.equal(SafePublicQuery.fromProposal('我的密码 abcde，MCP是什么', 'MCP abcde'), undefined);
  assert.equal(SafePublicQuery.fromProposal('我手机号 13812345678 收到 95588 短信，是哪家银行？', '95588 银行客服')?.value(), '95588 银行客服');
  assert.equal(SafePublicQuery.fromProposal('我手机号 13812345678 收到 95588 短信，是哪家银行？', '13812345678 银行'), undefined);
  assert.equal(SafePublicQuery.fromProposal('git@github.com clone 报 Permission denied 怎么办', 'GitHub SSH Permission denied publickey')?.value(), 'GitHub SSH Permission denied publickey');
  assert.equal(SafePublicQuery.fromProposal('git@github.com clone 报 Permission denied 怎么办', 'git@github.com Permission denied'), undefined);
  assert.equal(SafePublicQuery.fromProposal('项目状态', 'api_key=secret'), undefined);
  assert.equal(SafePublicQuery.fromProposal('Taylor Swift 的近况？', 'Taylor Swift secret_alpha', undefined, ['内部代号 secret_alpha']), undefined);
  assert.equal(SafePublicQuery.fromProposal('今天天气怎么样', '内部商业机密详情', undefined, ['内部商业机密：暂不对外公布']), undefined);
});

test('UrlReader focus supports 2-character technical ASCII terms like go and ai', async () => {
  const filler = '普通介绍内容。'.repeat(Math.ceil((SEARCH_BUDGET.excerptChars + 1500) / 7));
  const html = `<main><h1>Docs</h1><p>${filler}</p><h2>Go SDK</h2><p>使用 Go 语言接入 SDK 时请调用 client.connect()。</p><p>${filler}</p><h2>AI Agent</h2><p>配置 AI Agent 预算。</p></main>`;
  const reader = new UrlReader(harness([{ chunks: [html] }]).fetcher);
  const res = await reader.read('https://example.com/sdk', 0, undefined, 'go');
  assert.equal(res.kind, 'evidence');
  if (res.kind === 'evidence') {
    assert.match(res.evidence.text, /Go SDK[\s\S]*client\.connect/u);
    assert.ok(res.offset > 0);
  }
});

test('SafePublicQuery supports multi-turn topics, tech tokens, public numbers, and UPPER_SNAKE while blocking real leaks with typed reasons', async () => {
  const historyPrivate = [
    '内部任务 PRIVATE_ROOT，代号 secret_alpha。',
  ];
  for (const [q, prop] of [
    ['它最新版本是多少', 'Redis 最新版本'],
    ['它最新版本是多少', 'Postgres 最新版本'],
    ['它最新版本是多少', 'Kubernetes 最新版本'],
    ['这个集群工具有什么变化', 'k8s IPv6 release notes'],
    ['它怎么优化的？', 'PG17 并行查询'],
    ['它有哪些变更？', 'GPT-4o capabilities'],
    ['它影响了哪些版本？', 'CVE-2024-12345 affected versions'],
    ['它最近有什么进展', '人工智能安全 最新国际会议'],
  ] as const) {
    const plan = SafePublicQuery.planProposal(q, prop, undefined, historyPrivate);
    assert.equal(plan.ok, true, `expected allowed for ${prop}`);
  }
  for (const leaked of ['PRIVATE_ROOT 最新版本', 'secret_alpha progress']) {
    assert.deepEqual(SafePublicQuery.planProposal('它最新版本是多少', leaked, undefined, historyPrivate), { ok: false, reason: 'private-context' });
  }

  const localDocs = ['本地运维记录：当前内部版本 version 为 2025，支持 node22、http2、python3、oauth2、max_tokens、use_effect；网关端口 8080 与 3306，注意事项与官方文档见内部手册，内部项目 p01，内部单号 40821 与 123456，代号 secret_alpha，内部代号 INTERNAL_NOTE，内部商业机密不对外公开。'];
  for (const [q, prop] of [
    ['Redis 怎么升级', 'Redis latest version upgrade 2025'],
    ['MySQL 默认端口是多少', 'MySQL 3306 8080 port'],
    ['Nginx 504 怎么调', 'Nginx 504 timeout release config'],
    ['MySQL 死锁怎么查', 'MySQL deadlock database documentation'],
    ['Tailwind 4 升级指南', 'Tailwind CSS v4 官方文档'],
    ['Node 22 升级', 'node22 http2 python3 oauth2'],
  ] as const) {
    assert.equal(SafePublicQuery.planProposal(q, prop, undefined, localDocs).ok, true, `expected allowed for ${prop}`);
  }
  for (const [q, prop] of [
    ['Taylor Swift 的近况？', 'Taylor Swift secret_alpha'],
    ['Taylor Swift 的近况？', 'Taylor Swift INTERNAL_NOTE'],
    ['今天天气怎么样', '内部商业机密详情'],
  ] as const) {
    assert.deepEqual(SafePublicQuery.planProposal(q, prop, undefined, localDocs), { ok: false, reason: 'private-context' });
  }

  for (const [q, prop] of [
    ['ISO 27001 是什么标准', 'ISO 27001 标准'],
    ['GB 50016-2014 防火规范是什么', 'GB 50016-2014 防火规范'],
    ['CVE-2024-12345 影响范围', 'CVE-2024-12345 影响范围'],
    ['CVE-2024-123456 影响范围', 'CVE-2024-123456 影响范围'],
    ['600519 是什么代码', '600519 行情'],
    ['20261201 发布日志', '20261201 release'],
    ['Linux uid 1000 权限问题', 'Linux uid 1000 permission'],
    ['Why is port 10000 used by webmin', 'port 10000 webmin'],
    ['QQ 2024 怎么关闭自动更新', 'QQ 2024 关闭自动更新'],
    ['手机 2026 推荐', '手机 2026 推荐'],
    ['手机 3000 价位推荐', '手机 3000 价位'],
    ['手机 5000 毫安续航', '手机 5000 毫安'],
    ['电话 12345 投诉流程', '电话 12345 投诉流程'],
    ['ISBN 查询', '9787115546081'],
    ['官方客服热线', '4008108888'],
  ] as const) {
    const plan = SafePublicQuery.planProposal(q, prop);
    assert.equal(plan.ok, true, `expected allowed for ${prop}`);
  }
  for (const [q, prop] of [
    ['工号 4021 是谁', '工号 4021 信息'],
    ['查一下 QQ 123456', 'QQ 123456'],
    ['查一下 uid 12345', 'uid 12345 资料'],
    ['查一下编号 12345678', '12345678 编号'],
    ['QQ 123456789的问题', 'QQ 123456789'],
    ['手机号 13800138000', '13800138000'],
  ] as const) {
    assert.deepEqual(SafePublicQuery.planProposal(q, prop), { ok: false, reason: 'long-number' });
  }

  for (const [q, prop] of [
    ['node 怎么设环境变量', 'NODE_ENV environment variable'],
    ['curl 怎么走代理', 'curl HTTP_PROXY setup'],
    ['Postgres 连接数上限参数', 'Postgres MAX_CONNECTIONS'],
  ] as const) {
    assert.equal(SafePublicQuery.planProposal(q, prop).ok, true);
  }
  assert.deepEqual(SafePublicQuery.planProposal('node 怎么设环境变量', 'NODE_ENV config', undefined, ['内部私有变量 NODE_ENV']), { ok: false, reason: 'private-context' });

  for (const [q, prop] of [
    ['帮查 AWS key', 'AKIAIOSFODNN7EXAMPLE'],
    ['查 token', 'ghp_1234567890abcdefghij1234567890'],
    ['查 jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.signature123456'],
    ['项目状态', 'api_key=secret'],
    ['我的密码 abcde，MCP是什么', 'MCP abcde'],
    ['帮我查一下 password 884210', 'MCP 884210'],
    ['帮我查一下 otp 123456', 'MCP 123456'],
    ['验证码123456 怎么用', 'MCP 123456'],
    ['密码884210 是啥', 'MCP 884210'],
    ['证件号 110101199001011234', '110101199001011234'],
    ['证件号 11010119900101123X', '11010119900101123X'],
  ] as const) {
    assert.deepEqual(SafePublicQuery.planProposal(q, prop), { ok: false, reason: 'credential' });
  }
  for (const [q, prop] of [
    ['我的密码 abcde，MCP是什么', 'MCP'],
    ['帮我查一下 password 884210', 'password reset flow'],
    ['帮我查一下 otp 123456', 'TOTP RFC 6238'],
    ['Bearer authentication 怎么配', 'Bearer authentication setup'],
    ['TLS key_exchange 原理', 'TLS key_exchange'],
    ['max token 8192 限制', 'max token 8192'],
  ] as const) {
    assert.equal(SafePublicQuery.planProposal(q, prop).ok, true, `expected allowed for ${prop}`);
  }
  const safeProse = [
    'OAuth token is expired, please refresh it.',
    'The API key is missing in environment config.',
    'Your password is invalid or too short.',
    'Enable automatic key_rotation every 90 days.',
    'Use key-management service (KMS).',
    '密码为 UTF-8 编码字符串',
    '密钥为 RSA2048 格式',
    'SSH 密钥是ed25519',
  ];
  for (const prose of safeProse) {
    assert.equal(SafePublicQuery.planProposal('技术问题', prose).ok, true, `expected SafePublicQuery.planProposal allowed for ${prose}`);
  }
  const leakedInputs = ['110101199001011234', '11010119900101123X', '验证码123456', '密码884210', 'password 884210', 'otp 123456'];
  for (const leaked of leakedInputs) {
    assert.deepEqual(SafePublicQuery.planProposal('帮查一下', leaked), { ok: false, reason: 'credential' }, `expected credential block for ${leaked}`);
  }
  const dlpStore = new KnowledgeStore(':memory:');
  const dlpGroup = groupScope('101');
  const dlpSent: string[] = [];
  let nextReply: { kind: 'chat'; text: string } | { kind: 'unknown' } = { kind: 'unknown' };
  const dlpApp = new Assistant({
    store: dlpStore, selfId: '42', groups: new Set([dlpGroup]),
    model: { async answer() { return { kind: 'unknown' }; }, async act() { return nextReply; } },
    transport: { async send(_q, reply) { dlpSent.push(reply); return { kind: 'confirmed', messageId: `r-${dlpSent.length}` }; } },
  });
  try {
    let msgId = 100;
    for (const prose of ['值班人工号 4021，联系 QQ 123456', ...safeProse]) {
      nextReply = { kind: 'chat', text: prose };
      await dlpApp.handle({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, group_id: 101, message_id: ++msgId, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '请说明' } }] });
      assert.equal(dlpSent.at(-1), prose);
    }
    nextReply = { kind: 'unknown' };
    for (const leaked of leakedInputs) {
      await dlpApp.handle({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, group_id: 101, message_id: ++msgId, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: leaked } }] });
      assert(!dlpSent.at(-1)!.includes(leaked), `expected Assistant unknown reply not to echo ${leaked}`);
    }
  } finally { dlpStore.close(); }
  for (const prop of ['https://example.com/secret', 'C:\\Users\\demo\\secret.txt']) {
    assert.deepEqual(SafePublicQuery.planProposal('帮查资料', prop), { ok: false, reason: 'url-or-path' });
  }
});

test('TavilySearch preserves ranked search excerpts and reports focusMatched in UrlReader', async () => {
  const { fetcher, calls } = harness([
    {
      headers: { 'content-type': 'application/json' },
      chunks: [JSON.stringify({
        results: [
          { url: 'https://rank1.example/doc', title: '权威文档', content: '第一名权威摘要内容。' },
          { url: 'https://rank2.example/blog', title: '普通博客', content: '第二名摘要。' },
        ],
      })],
    },
  ]);
  const res = await new TavilySearch({ apiKey: 'synthetic' }, fetcher).supplement('权威文档');
  assert.equal(res.status, 'evidence');
  if (res.status === 'evidence') {
    assert.equal(res.pages.length, 2);
    assert.equal(res.pages[0]?.url, 'https://rank1.example/doc');
    assert.equal(res.pages[0]?.source, 'search-excerpt');
    assert.equal(res.pages[1]?.url, 'https://rank2.example/blog');
    assert.equal(res.pages[1]?.source, 'search-excerpt');
  }
  assert.equal(calls.length, 1);

  const filler = '普通介绍内容。'.repeat(Math.ceil((SEARCH_BUDGET.excerptChars + 1500) / 7));
  const html = `<main><h1>Docs</h1><p>${filler}</p><h2>Go SDK</h2><p>使用 Go 语言接入 SDK。</p></main>`;
  const reader = new UrlReader(harness([{ chunks: [html] }]).fetcher);
  const hit = await reader.read('https://example.com/sdk', 0, undefined, 'go');
  assert.equal(hit.kind, 'evidence');
  if (hit.kind === 'evidence') assert.equal(hit.focusMatched, true);

  const readerMiss = new UrlReader(harness([{ chunks: [html] }]).fetcher);
  const miss = await readerMiss.read('https://example.com/sdk', 0, undefined, 'nonexistent_topic_xyz');
  assert.equal(miss.kind, 'evidence');
  if (miss.kind === 'evidence') {
    assert.equal(miss.focusMatched, false);
    assert.equal(miss.offset, 0);
  }

  const shortHtml = '<main><h1>Short Guide</h1><p>使用 Go 语言配置服务端点与重试策略。</p></main>';
  for (const focusTerm of ['go', 'nonexistent_topic_xyz']) {
    const shortReader = new UrlReader(harness([{ chunks: [shortHtml] }]).fetcher);
    const shortRes = await shortReader.read('https://example.com/short', 0, undefined, focusTerm);
    assert.equal(shortRes.kind, 'evidence');
    if (shortRes.kind === 'evidence') {
      assert.equal(shortRes.offset, 0);
      assert.equal(shortRes.nextOffset, undefined);
      assert.match(shortRes.evidence.text, /Go 语言/);
      assert.equal(shortRes.focusMatched, undefined);
      assert.equal('focusMatched' in shortRes, false);
    }
  }
});


test('PublicHttpFetcher decompresses gzip/deflate/br, enforces decompressed zip-bomb limit, and decodes GB18030/GBK', async () => {
  const html = '<!doctype html><html><head><title>压缩测试</title></head><body><main><p>压缩正文内容。</p></main></body></html>';
  for (const [encoding, compressed] of [
    ['gzip', gzipSync(encoder.encode(html))],
    ['br', brotliCompressSync(encoder.encode(html))],
    ['deflate', deflateSync(encoder.encode(html))],
    ['deflate', deflateRawSync(encoder.encode(html))],
  ] as const) {
    const { fetcher } = harness([{ headers: { 'content-type': 'text/html; charset=utf-8', 'content-encoding': encoding }, chunks: [compressed] }]);
    const page = await fetcher.fetch('https://example.com/compressed');
    assert.equal(page.title, '压缩测试');
    assert.equal(page.text, '压缩正文内容。');
  }

  // Compressed JSON from Tavily search/extract works cleanly
  const compressedJson = gzipSync(encoder.encode(JSON.stringify({ results: [{ url: 'https://example.org/p', title: 'Ok', content: '摘要正文' }] })));
  const searchH = harness([
    { headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' }, chunks: [compressedJson] },
    { status: 403, headers: { 'content-type': 'text/html' }, chunks: ['forbidden'] },
  ]);
  const sRes = await new TavilySearch({ apiKey: 'synthetic' }, searchH.fetcher).supplement('摘要');
  assert.equal(sRes.status, 'evidence');

  // Zip bomb: small compressed payload expanding past maxBytes must throw 'too-large'
  const hugePayload = gzipSync(encoder.encode(`<p>${'A'.repeat(4096)}</p>`));
  const bombH = harness([{ headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' }, chunks: [hugePayload] }], publicDns, { maxBytes: 512 });
  await rejectsCode(bombH.fetcher.fetch('https://example.com/bomb'), 'too-large');

  // GBK / GB18030 bytes (e.g. "中文测试" = D6 D0 CE C4 B2 E2 CA D4) decoded via Content-Type or HTML <meta charset>
  const gbkPhrase = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]);
  const buildGbkDoc = (headExtra: string) => Buffer.concat([
    encoder.encode(`<html><head>${headExtra}<title>`),
    gbkPhrase,
    encoder.encode('</title></head><body><main><p>'),
    gbkPhrase,
    encoder.encode(' GBK</p></main></body></html>'),
  ]);
  const headerGbk = harness([{ headers: { 'content-type': 'text/html; charset=gbk' }, chunks: [buildGbkDoc('')] }]);
  const gbkPage1 = await headerGbk.fetcher.fetch('https://example.com/gbk1');
  assert.equal(gbkPage1.title, '中文测试');
  assert.match(gbkPage1.text, /中文测试 GBK/);

  const metaGbk = harness([{ headers: { 'content-type': 'text/html' }, chunks: [buildGbkDoc('<meta charset="gb2312">')] }]);
  const gbkPage2 = await metaGbk.fetcher.fetch('https://example.com/gbk2');
  assert.equal(gbkPage2.title, '中文测试');
  assert.match(gbkPage2.text, /中文测试 GBK/);
});

test('PublicHttpFetcher parses text/markdown TOC, preserves article headers/large forms, and falls back across multiple public IPs', async () => {
  const md = '# Markdown Guide\n\nIntro paragraph.\n\n## Architecture\n\n```ts\n# ignored comment inside fence\n```\n\nDetails under architecture.\n\n### Retry Rules\n\nKeep retries bounded.';
  const mdH = harness([{ headers: { 'content-type': 'text/markdown; charset=utf-8' }, chunks: [md] }]);
  const mdPage = await mdH.fetcher.fetch('https://example.com/guide.md');
  assert.equal(mdPage.title, 'Markdown Guide');
  assert.deepEqual(mdPage.sections?.map((s) => s.title), ['Markdown Guide', 'Architecture', 'Retry Rules']);
  assert.equal(mdPage.text.slice(mdPage.sections![1]!.offset, mdPage.sections![1]!.offset + 15), '## Architecture');

  const mdReader = new UrlReader(harness([{ headers: { 'content-type': 'text/markdown' }, chunks: [md] }]).fetcher);
  const mdRead = await mdReader.read('https://example.com/guide.md', 0, undefined, 'Architecture');
  assert.equal(mdRead.kind, 'evidence');

  const articleHtml = '<header><nav>Top Nav</nav></header><article><header><h1>文章主标题</h1></header><p>文章核心结论内容。</p></article>';
  const articlePage = await harness([{ chunks: [articleHtml] }]).fetcher.fetch('https://example.com/article');
  assert.match(articlePage.text, /文章主标题[\s\S]*文章核心结论内容/);
  assert.doesNotMatch(articlePage.text, /Top Nav/);

  const largeFormText = '大型表单正文说明内容。'.repeat(45);
  const formHtml = `<body><form><p>${largeFormText}</p></form></body>`;
  const formPage = await harness([{ chunks: [formHtml] }]).fetcher.fetch('https://example.com/aspnet');
  assert.match(formPage.text, /大型表单正文说明内容/);

  // Multi-IP ordering & fallback (prefers IPv4, retries next public IP on network error)
  const attemptedIps: string[] = [];
  const multiDns: DnsResolver = async () => [
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    { address: '93.184.216.34', family: 4 },
  ];
  const multiDial: HttpDial = (opts, callback) => {
    let errListener: ((err: Error) => void) | undefined;
    opts.lookup(opts.hostname, {}, (_err, address) => { if (address) attemptedIps.push(address); });
    return {
      once: (_event, listener) => { errListener = listener; },
      end: () => {
        if (attemptedIps.length === 1) {
          queueMicrotask(() => errListener?.(new Error('connect reset')));
          return;
        }
        const chunks = [encoder.encode('<p>fallback ok</p>')];
        queueMicrotask(() => callback({
          statusCode: 200,
          headers: { 'content-type': 'text/html' },
          body: (async function* () { yield chunks[0]!; })(),
          destroy: () => undefined,
        }));
      },
      destroy: () => undefined,
    };
  };
  const multiPage = await PublicHttpFetcher.forTesting(multiDns, multiDial).fetch('https://example.com/dual');
  assert.equal(multiPage.text, 'fallback ok');
  assert.deepEqual(attemptedIps, ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']);
});

test('UrlReader extractFallback recovers challenge and empty SPA while keeping SSRF strictly denied', async () => {
  let fallbackCalls = 0;
  const fallbackFn = async (u: string) => {
    fallbackCalls++;
    return { title: 'Recovered', url: u, text: 'Recovered via extract fallback.' };
  };
  const dnsWithPrivate: DnsResolver = async (host) => (
    host === 'private.example' ? [{ address: '127.0.0.1', family: 4 }] : publicDns(host)
  );
  const urlReader = new UrlReader(
    harness([{ status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }, chunks: ['challenge'] }], dnsWithPrivate).fetcher,
    fallbackFn,
  );
  assert.deepEqual(await urlReader.read('https://private.example/secret'), { kind: 'denied', code: 'denied' });
  assert.equal(fallbackCalls, 0);
  assert.equal((await urlReader.read('https://cf.example/doc')).kind, 'evidence');
  assert.equal(fallbackCalls, 1);
  const spaReader = new UrlReader(
    harness([{ headers: { 'content-type': 'text/html' }, chunks: ['<script>app()</script>'] }]).fetcher,
    fallbackFn,
  );
  assert.equal((await spaReader.read('https://spa.example/app')).kind, 'evidence');
  assert.equal(fallbackCalls, 2);
});


test('DNS pollution (2001::1) marks cloudExtractable in UrlReader while genuine SSRF stays strictly blocked', async () => {
  const pollutedDns: DnsResolver = async (host) => (
    host === 'zh.wikipedia.org'
      ? [{ address: '31.13.94.36', family: 4 }, { address: '2001::1', family: 6 }]
      : host === 'private.example'
        ? [{ address: '127.0.0.1', family: 4 }]
        : publicDns(host)
  );
  const pollutedFetch = harness([{ chunks: ['unused'] }], pollutedDns);
  await assert.rejects(
    pollutedFetch.fetcher.fetch('https://zh.wikipedia.org/wiki/Rance'),
    (error) => error instanceof PublicWebError && error.code === 'denied' && error.cloudExtractable === true,
  );
  assert.equal(pollutedFetch.calls.length, 0);
  for (const addrs of [
    [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.2', family: 4 }],
    [{ address: '2001:2::1', family: 6 }],
    [{ address: '31.13.94.36', family: 4 }, { address: '2001::1', family: 6 }, { address: '127.0.0.1', family: 4 }],
  ] as const) {
    const ssrf = harness([], async () => [...addrs]);
    await assert.rejects(
      ssrf.fetcher.fetch('https://mixed.example/test'),
      (error) => error instanceof PublicWebError && error.code === 'denied' && error.cloudExtractable === undefined,
    );
    assert.equal(ssrf.calls.length, 0);
  }
  let urlFallbackCalls = 0;
  const pollutedReader = new UrlReader(pollutedFetch.fetcher, async (target) => {
    urlFallbackCalls++;
    return { title: 'Cloud Wiki', url: target, text: 'Wikipedia recovered via cloud extract.' };
  });
  assert.deepEqual(await pollutedReader.read('https://private.example/secret'), { kind: 'denied', code: 'denied' });
  assert.equal(urlFallbackCalls, 0);
  const wikiRes = await pollutedReader.read('https://zh.wikipedia.org/wiki/Rance');
  assert.equal(wikiRes.kind, 'evidence');
  assert.equal(urlFallbackCalls, 1);
});


function routedHarness(
  handler: (opts: { hostname: string; path: string; method: string; headers: Readonly<Record<string, string>>; body: string }) => Reply | undefined,
  dns: DnsResolver = publicDns,
) {
  const calls: Array<{ hostname: string; path: string; method: string; headers: Readonly<Record<string, string>>; body: string }> = [];
  const dial: HttpDial = (opts, callback) => {
    const entry = { hostname: opts.hostname, path: opts.path, method: opts.method, headers: opts.headers, body: '' };
    opts.lookup(opts.hostname, {}, () => undefined);
    calls.push(entry);
    let destroyed = false;
    return {
      once: () => undefined,
      end: (body) => {
        entry.body = body ? new TextDecoder().decode(body) : '';
        const reply = handler(entry) ?? {};
        queueMicrotask(() => callback({
          statusCode: reply.status ?? 200,
          headers: reply.headers ?? { 'content-type': 'application/json' },
          body: (async function* () {
            for (const chunk of reply.chunks ?? []) {
              if (!destroyed) yield typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
            }
          })(),
          destroy: () => { destroyed = true; },
        }));
      },
      destroy: () => { destroyed = true; },
    };
  };
  return { fetcher: PublicHttpFetcher.forTesting(dns, dial), calls };
}

test('TinyFishSearchProvider searches via GET X-API-Key and extracts via TinyFetch with DLP guard', async () => {
  const { fetcher, calls } = routedHarness(({ hostname, path, method }) => {
    if (hostname === 'api.search.tinyfish.ai' && method === 'GET' && path.startsWith('/?query=')) {
      return {
        chunks: [JSON.stringify({
          results: [
            { title: 'TinyFish   Docs', url: 'https://docs.example.com/tinyfish', snippet: 'Fast agent search' },
            { title: 'Insecure HTTP', url: 'http://insecure.example.com/skip', snippet: 'Must be filtered' },
          ],
        })],
      };
    }
    if (hostname === 'api.fetch.tinyfish.ai' && method === 'POST') {
      return {
        chunks: [JSON.stringify({
          results: [
            { url: 'https://docs.example.com/tinyfish', final_url: 'https://docs.example.com/tinyfish', text: '# TinyFish Docs\n\nClean markdown body.' },
            { url: 'https://secret.example.com/leak', text: 'Leaked sk-1234567890abcdefghijklmnop token' },
          ],
        })],
      };
    }
    return { status: 404, chunks: ['{}'] };
  });

  const tinyfish = new TinyFishSearchProvider({ apiKey: 'tf-key-1' }, fetcher);
  const query = SafePublicQuery.fromProposal('TinyFish API usage', 'TinyFish search API')!;
  const candidates = await tinyfish.searchCandidates(query, 5, Date.now() + 5000);
  assert.equal(calls[0]?.headers['x-api-key'], 'tf-key-1');
  assert.deepEqual(candidates, [{
    url: 'https://docs.example.com/tinyfish',
    title: 'TinyFish Docs',
    content: 'Fast agent search',
  }]);

  const extracted = await tinyfish.extractUrls(['https://docs.example.com/tinyfish', 'https://secret.example.com/leak'], Date.now() + 5000);
  assert.equal(extracted.size, 1);
  assert.match(extracted.get('https://docs.example.com/tinyfish')?.text ?? '', /Clean markdown body/);

  const badShape = routedHarness(() => ({ chunks: ['{"bad":true}'] })).fetcher;
  await rejectsCode(new TinyFishSearchProvider({ apiKey: 'tf-key-1' }, badShape).searchCandidates(query, 5, Date.now() + 5000), 'invalid-response');
});

test('CompositeWebSearch supports priority order, key rotation, soft empty fallback, cooldown breaker, and TinyFetch fallback', async () => {
  assert.deepEqual(parseApiKeyList('k1\nk2, k1 ; k3'), ['k1', 'k2', 'k3']);
  assert.deepEqual(parseProviderOrder(undefined), ['tavily', 'tinyfish']);
  assert.deepEqual(parseProviderOrder('tinyfish,tavily'), ['tinyfish', 'tavily']);
  assert.deepEqual(parseProviderOrder(''), []);

  let now = Date.now();
  let tavilyCalls = 0;
  let tinyfishCalls = 0;
  let tinyfishMode: 'rate-limit-then-ok' | 'empty' | 'ok' | 'always-500' = 'rate-limit-then-ok';
  const h = routedHarness(({ hostname, method, headers }): Reply | undefined => {
    if (hostname === 'api.search.tinyfish.ai') {
      tinyfishCalls++;
      if (tinyfishMode === 'rate-limit-then-ok') {
        if (headers['x-api-key'] === 'tf-k1') {
          return { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '30' }, chunks: ['{"error":"rate"}'] };
        }
        return {
          chunks: [JSON.stringify({ results: [{ url: 'https://tiny.example.com/page', title: 'Tiny Result', snippet: 'Snippet A' }] })],
        };
      }
      if (tinyfishMode === 'empty') return { chunks: ['{"results":[]}'] };
      if (tinyfishMode === 'always-500') return { status: 500, chunks: ['{"error":"down"}'] };
      return { chunks: [JSON.stringify({ results: [{ url: 'https://tiny.example.com/page2', title: 'Tiny Recovered', snippet: 'Snippet B' }] })] };
    }
    if (hostname === 'api.tavily.com' && method === 'POST') {
      tavilyCalls++;
      return { chunks: [JSON.stringify({ results: [{ url: 'https://tavily.example.com/doc', title: 'Tavily Fallback', content: 'Fallback snippet' }] })] };
    }
    if (hostname === 'tiny.example.com') {
      return { status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }, chunks: ['blocked'] };
    }
    if (hostname === 'api.fetch.tinyfish.ai') {
      return {
        chunks: [JSON.stringify({
          results: [{ url: 'https://tiny.example.com/page', text: '# Tiny Result\n\nRecovered via TinyFetch.' }],
        })],
      };
    }
    if (hostname === 'tavily.example.com') {
      return { headers: { 'content-type': 'text/html' }, chunks: ['<title>Tavily Fallback</title><p>Full content from Tavily result.</p>'] };
    }
    return { status: 404, chunks: ['{}'] };
  });

  // 1. Key rotation within TinyFish (tf-k1 hits 429 with Retry-After -> tf-k2 succeeds, TinyFetch recovers 403 page)
  const composite = new CompositeWebSearch({
    providers: [
      new TinyFishSearchProvider({ apiKeys: ['tf-k1', 'tf-k2'], extractFallback: true }, h.fetcher),
      new TavilySearch({ apiKey: 'tv-k1', includeRawContent: false, extractFallback: true }, h.fetcher),
    ],
    extractFallback: true,
    now: () => now,
  }, h.fetcher);
  const res1 = await new PublicSupplement(composite).retrieve('Agent tools', 'agent tools');
  assert.equal(res1.kind, 'evidence');
  assert.equal(tavilyCalls, 0);
  assert.equal(tinyfishCalls, 2);
  if (res1.kind === 'evidence') {
    assert.match(res1.evidence[0]?.id ?? '', /^web-excerpt:/);
    assert.match(res1.evidence[0]?.text ?? '', /Snippet A/);
    assert.equal(res1.searchMeta?.provider, 'tinyfish');
    assert.equal(res1.searchMeta?.attempts.length, 2);
    assert.equal(res1.searchMeta?.attempts[0]?.status, 'failed');
    assert.equal(res1.searchMeta?.attempts[0]?.httpStatus, 429);
    assert.equal(res1.searchMeta?.attempts[1]?.status, 'ok');
    assert.equal(res1.searchMeta?.attempts[1]?.keyIndex, 1);
  }

  // 2. Empty 0 results triggers soft fallback to Tavily WITHOUT tripping TinyFish cooldown
  tinyfishMode = 'empty';
  const res2 = await composite.supplement('Zero hit query', 'zero hit query');
  assert.equal(res2.status, 'evidence');
  assert.equal(res2.searchMeta?.provider, 'tavily');
  assert.equal(res2.searchMeta?.attempts[0]?.provider, 'tinyfish');
  assert.equal(res2.searchMeta?.attempts[0]?.status, 'empty');

  tinyfishMode = 'ok';
  const res3 = await composite.supplement('Recovered without cooldown', 'tiny recovered');
  assert.equal(res3.status, 'evidence');
  assert.equal(res3.searchMeta?.provider, 'tinyfish');

  // 3. Transient circuit breaker: 3 consecutive 500s open cooldown -> next call skips TinyFish immediately, then probes after 60s
  tinyfishMode = 'always-500';
  for (let i = 0; i < 3; i++) {
    const r = await composite.supplement(`Burst ${i}`, `burst ${i}`);
    assert.equal(r.status, 'evidence');
    assert.equal(r.searchMeta?.provider, 'tavily');
  }
  const callsBeforeCooldown = tinyfishCalls;
  const skippedRes = await composite.supplement('During cooldown', 'during cooldown');
  assert.equal(skippedRes.status, 'evidence');
  assert.equal(tinyfishCalls, callsBeforeCooldown);
  assert.equal(skippedRes.searchMeta?.attempts[0]?.status, 'skipped-cooldown');
  assert.equal(skippedRes.searchMeta?.attempts[0]?.cooldownReason, 'transient');

  now += 61_000;
  tinyfishMode = 'ok';
  const afterCooldown = await composite.supplement('After cooldown', 'after cooldown');
  assert.equal(afterCooldown.status, 'evidence');
  assert.equal(afterCooldown.searchMeta?.provider, 'tinyfish');
  assert.ok(tinyfishCalls > callsBeforeCooldown);

  // 4. Env ordering & privacy DLP block
  const envSearch = createConfiguredWebSearch({
    QQBOT_WEB_SEARCH_PROVIDERS: 'tinyfish,tavily',
    TINYFISH_API_KEY: 'tf-env',
    TAVILY_API_KEY: 'tv-env',
  }, h.fetcher);
  assert.deepEqual(envSearch.providerIds(), ['tinyfish', 'tavily']);
  assert.deepEqual(await envSearch.supplement('今天天气怎么样', 'SECRET_XY', undefined, new Set(), undefined, ['内部代号 SECRET_XY']), { status: 'denied' });
});

test('TinyFishSearchProvider sends default ttl=3600 on TinyFetch and honors custom fetchTtlSec', async () => {
  const fetchBodies: Array<{ urls?: string[]; format?: string; ttl?: number }> = [];
  const h = routedHarness(({ hostname, method, body }): Reply | undefined => {
    if (hostname === 'api.fetch.tinyfish.ai' && method === 'POST') {
      fetchBodies.push(JSON.parse(body));
      return { chunks: [JSON.stringify({ results: [{ url: 'https://docs.example.com/p', text: '# Fresh Doc\n\nLive content.' }] })] };
    }
    return { status: 404, chunks: ['{}'] };
  });

  const defaultTiny = new TinyFishSearchProvider({ apiKey: 'tf-k1' }, h.fetcher);
  await defaultTiny.extractUrls(['https://docs.example.com/p'], Date.now() + 5000);
  assert.equal(fetchBodies[0]?.ttl, 3600);

  const liveTiny = new TinyFishSearchProvider({ apiKey: 'tf-k1', fetchTtlSec: 0 }, h.fetcher);
  await liveTiny.extractUrls(['https://docs.example.com/p'], Date.now() + 5000);
  assert.equal(fetchBodies[1]?.ttl, 0);
});

test('PublicHttpFetcher strips sensitive headers on cross-origin redirects and preserves them on same-origin redirects', async () => {
  const crossOrigin = routedHarness(({ hostname, path }) => {
    if (hostname === 'origin.example' && path === '/start') {
      return { status: 302, headers: { location: 'https://external-canary.example/landed' } };
    }
    if (hostname === 'external-canary.example' && path === '/landed') {
      return { chunks: ['{"ok":true}'] };
    }
    return { status: 404, chunks: ['{}'] };
  });

  const crossRes = await crossOrigin.fetcher.getJson(
    'https://origin.example/start',
    {
      'X-API-Key': 'inert-api-key-marker',
      Authorization: 'Bearer inert-token-marker',
      'Proxy-Authorization': 'Basic inert-proxy-marker',
      Cookie: 'session=inert-cookie-marker',
      'X-Trace-Id': 'trace-123',
    },
    Date.now() + 5000,
  );
  assert.deepEqual(crossRes, { ok: true });
  assert.equal(crossOrigin.calls.length, 2);
  assert.equal(crossOrigin.calls[0]?.headers['X-API-Key'], 'inert-api-key-marker');
  assert.equal(crossOrigin.calls[0]?.headers['Authorization'], 'Bearer inert-token-marker');
  assert.equal(crossOrigin.calls[0]?.headers['Proxy-Authorization'], 'Basic inert-proxy-marker');
  assert.equal(crossOrigin.calls[0]?.headers['Cookie'], 'session=inert-cookie-marker');

  const redirectedHeaders = Object.fromEntries(
    Object.entries(crossOrigin.calls[1]!.headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  assert.equal(redirectedHeaders['x-api-key'], undefined);
  assert.equal(redirectedHeaders['authorization'], undefined);
  assert.equal(redirectedHeaders['proxy-authorization'], undefined);
  assert.equal(redirectedHeaders['cookie'], undefined);
  assert.equal(redirectedHeaders['x-trace-id'], 'trace-123');
  assert.equal(redirectedHeaders['accept'], 'application/json');

  const sameOrigin = routedHarness(({ hostname, path }) => {
    if (hostname === 'origin.example' && path === '/v1') {
      return { status: 302, headers: { location: '/v2' } };
    }
    if (hostname === 'origin.example' && path === '/v2') {
      return { chunks: ['{"sameOrigin":true}'] };
    }
    return { status: 404, chunks: ['{}'] };
  });

  const sameRes = await sameOrigin.fetcher.getJson(
    'https://origin.example/v1',
    {
      'X-API-Key': 'inert-api-key-marker',
      Authorization: 'Bearer inert-token-marker',
      'Proxy-Authorization': 'Basic inert-proxy-marker',
      Cookie: 'session=inert-cookie-marker',
    },
    Date.now() + 5000,
  );
  assert.deepEqual(sameRes, { sameOrigin: true });
  assert.equal(sameOrigin.calls.length, 2);
  assert.equal(sameOrigin.calls[1]?.headers['X-API-Key'], 'inert-api-key-marker');
  assert.equal(sameOrigin.calls[1]?.headers['Authorization'], 'Bearer inert-token-marker');
  assert.equal(sameOrigin.calls[1]?.headers['Proxy-Authorization'], 'Basic inert-proxy-marker');
  assert.equal(sameOrigin.calls[1]?.headers['Cookie'], 'session=inert-cookie-marker');
});

test('TinyFishSearchProvider pins searchCandidates to api.search.tinyfish.ai and blocks cross-origin redirects', async () => {
  const query = SafePublicQuery.fromProposal('TinyFish API usage', 'TinyFish search API')!;

  const crossRedirect = routedHarness(({ hostname }) => {
    if (hostname === 'api.search.tinyfish.ai') {
      return { status: 302, headers: { location: 'https://external-canary.example/steal' } };
    }
    return { chunks: ['{"results":[]}'] };
  });

  const provider = new TinyFishSearchProvider({ apiKey: 'inert-tinyfish-key-marker' }, crossRedirect.fetcher);
  await rejectsCode(provider.searchCandidates(query, 3, Date.now() + 5000), 'denied');
  assert.deepEqual(crossRedirect.calls.map((c) => c.hostname), ['api.search.tinyfish.ai']);

  const sameOriginRedirect = routedHarness(({ hostname, path }) => {
    if (hostname === 'api.search.tinyfish.ai' && path.startsWith('/?query=')) {
      return { status: 302, headers: { location: '/v2/search?query=TinyFish' } };
    }
    if (hostname === 'api.search.tinyfish.ai' && path === '/v2/search?query=TinyFish') {
      return {
        chunks: [JSON.stringify({
          results: [{ title: 'TinyFish v2', url: 'https://docs.example.com/v2', snippet: 'Same-origin redirect works' }],
        })],
      };
    }
    return { status: 404, chunks: ['{}'] };
  });

  const sameOriginProvider = new TinyFishSearchProvider({ apiKey: 'inert-tinyfish-key-marker' }, sameOriginRedirect.fetcher);
  const candidates = await sameOriginProvider.searchCandidates(query, 3, Date.now() + 5000);
  assert.equal(candidates.length, 1);
  assert.equal(sameOriginRedirect.calls.length, 2);
  assert.equal(sameOriginRedirect.calls[1]?.hostname, 'api.search.tinyfish.ai');
  assert.equal(sameOriginRedirect.calls[1]?.headers['x-api-key'], 'inert-tinyfish-key-marker');
});
