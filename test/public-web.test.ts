import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope } from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { PublicHttpFetcher, PublicWebError, SafePublicQuery, TavilySearch, extractConversationPrivateIdentifiers, hasPrivateCredential, isUnusableWebPage, type DnsResolver, type HttpDial } from '../src/knowledge/public-web.ts';
import { PublicSupplement } from '../src/knowledge/supplement.ts';
import { UrlReader, readUrlResultSchema } from '../src/knowledge/url-reader.ts';
import { SEARCH_BUDGET } from '../src/knowledge/search-budget.ts';
import { groundedMessages } from '../src/model/model.ts';
import { failureJson, failureReply, parseFailureJson, sanitizeFailure } from '../src/model/model-failure.ts';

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
  assert.equal(SafePublicQuery.fromProposal('我的密码 abcde，MCP是什么', 'MCP'), undefined);
  assert.equal(SafePublicQuery.fromProposal('Bearer abcdef12 MCP是什么', 'MCP'), undefined);
  assert.ok(SafePublicQuery.fromProposal('MCP token 权限怎么控制', 'MCP token 权限'));
  assert.equal(SafePublicQuery.fromProposal('今天天气怎么样', '商业机密是什么', undefined, ['内部商业机密：暂不对外公布']), undefined);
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
  assert.equal(calls[0]?.headers['accept-encoding'], 'identity');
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

test('TavilySearch and PublicSupplement distinguish unavailable, zero results, invalid response, and page failures', async () => {
  assert.deepEqual(await new PublicSupplement(new TavilySearch({})).retrieve('LangGraph'), {
    kind: 'failed', failure: { kind: 'supplement', phase: 'search', code: 'dependency-unavailable' },
  });
  assert.deepEqual(await new TavilySearch({ apiKey: 'x' }, harness([{ headers: { 'content-type': 'application/json' }, chunks: ['{"results":[]}'] }]).fetcher).supplement('LangGraph'), { status: 'no-evidence' });
  assert.deepEqual(await new PublicSupplement(new TavilySearch({ apiKey: 'x' }, harness([{ headers: { 'content-type': 'application/json' }, chunks: ['{"results":"bad"}'] }]).fetcher)).retrieve('LangGraph'), {
    kind: 'failed', failure: { kind: 'supplement', phase: 'search', code: 'invalid-response' },
  });
  const results = [1, 2, 3].map((i) => ({ url: `https://example.org/p-${i}?private=URL_CANARY`, title: 'TITLE_CANARY' }));
  const challenges = harness([
    { headers: { 'content-type': 'application/json' }, chunks: [JSON.stringify({ results, answer: 'ANSWER_CANARY' })] },
    { status: 403, chunks: ['BODY_CANARY'] },
    { status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }, chunks: ['BODY_CANARY'] },
    { status: 200, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }, chunks: ['BODY_CANARY'] },
  ]);
  const res = await new TavilySearch({ apiKey: 'synthetic' }, challenges.fetcher).supplement('白鹭专业版并发数');
  assert.equal(res.status, 'temporary-failure');
  if (res.status === 'temporary-failure') {
    assert.deepEqual(res.pageFailures, [{ candidate: 1, code: 'http-status', httpStatus: 403 }, { candidate: 2, code: 'challenge', httpStatus: 403 }, { candidate: 3, code: 'challenge', httpStatus: 200 }]);
    assert.doesNotMatch(JSON.stringify(res), /CANARY/u);
  }
});

test('TavilySearch caps page reads at budget and enforces per-page timeout without blocking', async () => {
  const fourUrls = JSON.stringify({ results: [1, 2, 3, 4].map((n) => ({ url: `https://page${n}.example/article` })) });
  const capped = harness([{ headers: { 'content-type': 'application/json' }, chunks: [fourUrls] }, { headers: { 'content-type': 'text/plain' }, chunks: ['one'] }, { headers: { 'content-type': 'text/plain' }, chunks: ['two'] }, { headers: { 'content-type': 'text/plain' }, chunks: ['three'] }]);
  const capRes = await new TavilySearch({ apiKey: 'x', maxResults: 3 }, capped.fetcher).supplement('LangGraph memory');
  assert.equal(capRes.status, 'evidence');
  assert.equal(capped.calls.length, 4);

  const timed = harness([
    { headers: { 'content-type': 'application/json' }, chunks: [JSON.stringify({ results: [{ url: 'https://fast.example/a' }, { url: 'https://hung.example/b' }] })] },
    { headers: { 'content-type': 'text/plain' }, chunks: ['Fast readable article content.'] },
    { headers: { 'content-type': 'text/plain' }, wait: 400, chunks: ['Too slow'] },
  ], publicDns, { timeoutMs: 40 });
  const started = Date.now();
  const timeRes = await new TavilySearch({ apiKey: 'synthetic', timeoutMs: 2000 }, timed.fetcher).supplement('Fast readable');
  assert.equal(timeRes.status, 'evidence');
  assert.ok(Date.now() - started < 350);
});

test('supplement extracts main content, drops nav/browser-gates, and blocks private excerpt destinations', async () => {
  const intro = 'Welcome to this product overview and feature tour. '.repeat(110);
  const html = `<title>MCP permissions</title><nav><p>NAV_SENTINEL permissions MCP</p></nav><article><p>TEASER</p></article><main><article><p>${intro}</p><p>LATE_GUIDANCE Grant every MCP server only the permissions it needs.</p></article></main>`;
  const h1 = harness([{ headers: { 'content-type': 'application/json' }, chunks: [JSON.stringify({ results: [{ url: 'https://docs.example/guide' }] })] }, { chunks: [html] }]);
  const r1 = await new PublicSupplement(new TavilySearch({ apiKey: 'synthetic' }, h1.fetcher)).retrieve('MCP 的权限应该怎么控制？');
  assert.equal(r1.kind, 'evidence');
  if (r1.kind === 'evidence') {
    assert.match(r1.evidence[0]!.text, /LATE_GUIDANCE/);
    assert.doesNotMatch(r1.evidence[0]!.text, /NAV_SENTINEL|TEASER/);
    assert.ok(r1.evidence[0]!.text.length <= SEARCH_BUDGET.excerptChars);
    assert.doesNotThrow(() => groundedMessages('MCP 的权限应该怎么控制？', r1.evidence));
  }
  assert.equal(isUnusableWebPage('Just a moment...', 'Checking your browser. Cloudflare Ray ID: 123'), true);
  assert.equal(isUnusableWebPage('WAF 403 Forbidden 手册', `${'Cloudflare Ray ID 403 Forbidden '.repeat(50)}详细排查指南。`), false);
  const dns: DnsResolver = async (host) => host === 'private.example.org' ? [{ address: '127.0.0.1', family: 4 }] : publicDns(host);
  const blocked = harness([{ headers: { 'content-type': 'application/json' }, chunks: [JSON.stringify({ results: [{ url: 'https://private.example.org/guide', content: '白鹭专业版' }] })] }], dns);
  assert.notEqual((await new PublicSupplement(new TavilySearch({ apiKey: 'synthetic' }, blocked.fetcher)).retrieve('白鹭专业版')).kind, 'evidence');
  assert.deepEqual(blocked.calls.map((c) => c.hostname), ['api.tavily.com']);
});

test('provider excerpts are labeled with URL in Assistant when original page is challenged', async () => {
  const url = 'https://example.org/guide';
  const content = '白鹭专业版支持12个并发任务。';
  const { fetcher } = harness([
    { headers: { 'content-type': 'application/json' }, chunks: [JSON.stringify({ results: [{ url, title: '白鹭操作手册', content }], answer: 'ANSWER_CANARY' })] },
    { status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' }, chunks: ['BODY_CANARY'] },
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
    assert.match(sent[0]!, /搜索摘录.*原网页未读取/u);
    assert.doesNotMatch(sent[0]!, /CANARY/u);
    assert.deepEqual(store.diagnostics(group, '1')?.find((i) => i.stage === 'supplement' && i.result === 'ok')?.pageFailures, [{ candidate: 1, code: 'challenge', httpStatus: 403 }]);
  } finally { store.close(); }
});

test('UrlReader reads redirected pages in bounded continuations, supports targeted reads, and enforces turn limit', async () => {
  const { fetcher, calls } = harness([
    { status: 302, headers: { location: '/article' } },
    { chunks: [`<title>Article &amp; title</title><script>secret</script><p>${'a'.repeat(6000)}${'b'.repeat(6001)}</p>`] },
    { chunks: ['<p>second</p>'] },
  ]);
  const reader = new UrlReader(fetcher);
  const first = await reader.read('https://example.com/start');
  assert.equal(first.kind, 'evidence');
  if (first.kind !== 'evidence') return;
  assert.equal(first.finalUrl, 'https://example.com/article');
  assert.equal(first.evidence.text, 'a'.repeat(6000));
  assert.equal(first.nextOffset, 6000);
  assert.ok(readUrlResultSchema.safeParse(first).success);
  const second = await reader.read('https://example.com/start', first.nextOffset);
  assert.equal(second.kind, 'evidence');
  if (second.kind === 'evidence') assert.equal(second.evidence.text, 'b'.repeat(6000));
  assert.equal((await reader.read('https://example.com/2')).kind, 'evidence');
  assert.deepEqual(await reader.read('https://example.com/3'), { kind: 'denied', code: 'url-limit' });
  assert.deepEqual(await reader.read('https://example.com/2', 100), { kind: 'empty', code: 'offset-out-of-range' });
  assert.deepEqual(await reader.read('https://example.com/2', -1), { kind: 'denied', code: 'invalid-offset' });
  assert.equal(calls.length, 3);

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
  assert.deepEqual(sanitizeFailure({ ...safe, message: 'SECRET_CANARY', httpStatus: 500, query: 'PRIVATE' }), safe);
  assert.deepEqual(parseFailureJson(failureJson(safe)), safe);
  assert.doesNotMatch(failureReply(safe), /模型/u);
  assert.equal(sanitizeFailure({ kind: 'supplement', phase: 'unknown', code: 'timeout' }), undefined);
});

test('SafePublicQuery avoids generic-word and technical-digit false positives while enforcing real DLP', () => {
  assert.equal(SafePublicQuery.fromProposal('密码是什么意思', '密码含义')?.value(), '密码含义');
  assert.equal(SafePublicQuery.fromProposal('验证码是什么原理', '验证码原理')?.value(), '验证码原理');
  assert.equal(SafePublicQuery.fromProposal('JWT token: how to refresh', 'JWT token refresh')?.value(), 'JWT token refresh');
  assert.equal(SafePublicQuery.fromProposal('GB 50016-2014 防火规范', '建筑设计防火规范')?.value(), '建筑设计防火规范');
  assert.equal(SafePublicQuery.fromProposal('GB 50016-2014 防火规范', 'GB 50016-2014 防火规范')?.value(), 'GB 50016-2014 防火规范');
  assert.equal(SafePublicQuery.fromProposal('Anthropic blog', 'Anthropic official blog latest', undefined, ['latest blog post'])?.value(), 'Anthropic official blog latest');
  assert.equal(SafePublicQuery.fromProposal('Anthropic 博客', 'Anthropic agent 博客', undefined, ['内部博客规范'])?.value(), 'Anthropic agent 博客');

  assert.equal(SafePublicQuery.fromProposal('我的密码 abcde，MCP是什么', 'MCP'), undefined);
  assert.equal(SafePublicQuery.fromProposal('项目状态', 'api_key=secret'), undefined);
  assert.equal(SafePublicQuery.fromProposal('Taylor Swift 的近况？', 'Taylor Swift secret_alpha', undefined, ['内部代号 secret_alpha']), undefined);
  assert.equal(SafePublicQuery.fromProposal('今天天气怎么样', '内部商业机密详情', undefined, ['内部商业机密：暂不对外公布']), undefined);
});

test('UrlReader focus supports 2-character technical ASCII terms like go and ai', async () => {
  const filler = '普通介绍内容。'.repeat(1100);
  const html = `<main><h1>Docs</h1><p>${filler}</p><h2>Go SDK</h2><p>使用 Go 语言接入 SDK 时请调用 client.connect()。</p><p>${filler}</p><h2>AI Agent</h2><p>配置 AI Agent 预算。</p></main>`;
  const reader = new UrlReader(harness([{ chunks: [html] }]).fetcher);
  const res = await reader.read('https://example.com/sdk', 0, undefined, 'go');
  assert.equal(res.kind, 'evidence');
  if (res.kind === 'evidence') {
    assert.match(res.evidence.text, /Go SDK[\s\S]*client\.connect/u);
    assert.ok(res.offset > 0);
  }
});

test('SafePublicQuery supports multi-turn topics, >=7-char tech terms, 5-digit standards, and UPPER_SNAKE while blocking real leaks with typed reasons', () => {
  const historyPrivate = extractConversationPrivateIdentifiers([
    '用户: Redis、Postgres、Kubernetes、k8s、IPv6、PG17、GPT-4、CVE-2024-12345 和 人工智能安全 有哪些最近更新？',
    '内部任务 PRIVATE_ROOT，代号 secret_alpha。',
  ]);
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
  assert.deepEqual(
    SafePublicQuery.planProposal('它最新版本是多少', 'tenant2026 quota', undefined, ['受污点标记的历史：租户 tenant2026 配额说明']),
    { ok: false, reason: 'private-context' },
  );

  const localDocs = ['本地运维记录：当前内部版本 version 为 2025，网关端口 8080 与 3306，网关 timeout 配置 504，内部 database migration documentation；内部项目 p01，内部单号 40821 与 123456，代号 secret_alpha，内部代号 INTERNAL_NOTE，内部商业机密不对外公开。'];
  for (const [q, prop] of [
    ['Redis 怎么升级', 'Redis latest version upgrade 2025'],
    ['MySQL 默认端口是多少', 'MySQL 3306 8080 port'],
    ['Nginx 504 怎么调', 'Nginx 504 timeout release config'],
    ['MySQL 死锁怎么查', 'MySQL deadlock database documentation'],
  ] as const) {
    assert.equal(SafePublicQuery.planProposal(q, prop, undefined, localDocs).ok, true, `expected allowed for ${prop}`);
  }
  for (const [q, prop] of [
    ['今天天气怎么样', 'p01 进度'],
    ['今天天气怎么样', '40821 状态'],
    ['今天天气怎么样', '123456 编号'],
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
    ['我的密码 abcde，MCP是什么', 'MCP'],
    ['帮我查一下 password 884210', 'MCP'],
    ['帮我查一下 otp 123456', 'MCP'],
    ['验证码123456 怎么用', 'MCP'],
    ['密码884210 是啥', 'MCP'],
    ['证件号 110101199001011234', '110101199001011234'],
    ['证件号 11010119900101123X', '11010119900101123X'],
  ] as const) {
    assert.deepEqual(SafePublicQuery.planProposal(q, prop), { ok: false, reason: 'credential' });
  }
  assert.equal(hasPrivateCredential('值班人工号 4021，联系 QQ 123456'), false);
  for (const leaked of ['110101199001011234', '11010119900101123X', '验证码123456', '密码884210', 'password 884210', 'otp 123456']) {
    assert.equal(hasPrivateCredential(leaked), true, `expected hasPrivateCredential true for ${leaked}`);
  }
  for (const prop of ['https://example.com/secret', 'C:\\Users\\demo\\secret.txt']) {
    assert.deepEqual(SafePublicQuery.planProposal('帮查资料', prop), { ok: false, reason: 'url-or-path' });
  }
});
