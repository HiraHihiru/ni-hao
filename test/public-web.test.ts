import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicHttpFetcher, PublicWebError, SafePublicQuery, TavilySearch, type DnsResolver, type HttpDial } from "../src/public-web.ts";
import { PublicSupplement } from "../src/supplement.ts";
import { groundedMessages } from "../src/model.ts";

const encoder = new TextEncoder();
const publicDns: DnsResolver = async () => [{ address: "93.184.216.34", family: 4 }];

type Reply = Readonly<{ status?: number; headers?: Readonly<Record<string, string>>; chunks?: readonly (string | Uint8Array)[]; wait?: number }>;
function harness(replies: readonly Reply[], dns: DnsResolver = publicDns, options: Readonly<{ timeoutMs?: number; maxBytes?: number }> = {}) {
  const calls: Array<{ hostname: string; path: string; method: string; headers: Readonly<Record<string, string>>; body: string; pinned: string }> = [];
  let index = 0;
  const dial: HttpDial = (options, callback) => {
    const listeners: Array<(error: Error) => void> = [];
    const call = { hostname: options.hostname, path: options.path, method: options.method, headers: options.headers, body: "", pinned: "" };
    options.lookup(options.hostname, {}, (_error, address) => { call.pinned = address ?? ""; });
    calls.push(call);
    let destroyed = false;
    return {
      once: (_event, listener) => { listeners.push(listener); },
      end: (body) => {
        call.body = body ? new TextDecoder().decode(body) : "";
        const reply = replies[index++] ?? {};
        const bodyIterable = async function* () {
          for (const chunk of reply.chunks ?? []) {
            if (reply.wait) await new Promise((resolve) => setTimeout(resolve, reply.wait));
            if (!destroyed) yield typeof chunk === "string" ? encoder.encode(chunk) : chunk;
          }
        };
        queueMicrotask(() => callback({ statusCode: reply.status ?? 200, headers: reply.headers ?? { "content-type": "text/html" }, body: bodyIterable(), destroy: () => { destroyed = true; } }));
      },
      destroy: (error) => { destroyed = true; if (error) listeners.forEach((listener) => listener(error)); },
    };
  };
  return { fetcher: PublicHttpFetcher.forTesting(dns, dial, options), calls };
}

async function rejectsCode(work: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(work, (error) => error instanceof PublicWebError && error.code === code);
}

test("current query policy emits only canonical public vocabulary", () => {
  const question = "王小明 user-secret@example.org 内部项目XYZ 123 的 LangGraph memory 怎么做";
  const { fetcher, calls } = harness([{ headers: { "content-type": "application/json" }, chunks: ['{"results":[]}'] }]);
  const search = new TavilySearch({ apiKey: "synthetic" }, fetcher);
  const query = SafePublicQuery.fromQuestion(question);
  assert.ok(query);
  return search.search(query).then(() => {
    const payload = calls[0]?.body ?? "";
    assert.match(payload, /LangGraph/);
    assert.match(payload, /memory/);
    for (const secret of ["王小明", "user-secret", "example.org", "内部项目XYZ", "123"]) assert.doesNotMatch(payload, new RegExp(secret));
  });
});

test("current query policy denies unknown and generic-only questions and constructor bypass", () => {
  assert.equal(SafePublicQuery.fromQuestion("王小明的内部项目怎么样"), undefined);
  assert.equal(SafePublicQuery.fromQuestion("agent context tools token"), undefined);
  const Constructor = SafePublicQuery as unknown as new (value: string, guard: symbol) => SafePublicQuery;
  assert.throws(() => new Constructor("private words", Symbol()), PublicWebError);
});

test("fetch follows an allowed request, pins vetted DNS, and extracts visible HTML", async () => {
  const { fetcher, calls } = harness([{ chunks: ["<title>Useful &amp; Safe</title><style>secret</style><p>Hello <b>world</b></p><script>hidden()</script>"] }]);
  const page = await fetcher.fetch("https://example.com/docs?q=1");
  assert.deepEqual(page, { title: "Useful & Safe", url: "https://example.com/docs?q=1", text: "Hello world" });
  assert.equal(calls[0]?.pinned, "93.184.216.34");
  assert.equal(calls[0]?.headers["accept-encoding"], "identity");
});

test("redirect targets are re-vetted before dialing", async () => {
  const loopback = harness([{ status: 302, headers: { location: "https://127.0.0.1/private" } }]);
  await rejectsCode(loopback.fetcher.fetch("https://example.com"), "denied");
  assert.equal(loopback.calls.length, 1);
  const privateV6 = harness([{ status: 302, headers: { location: "https://[fd00::1]/private" } }]);
  await rejectsCode(privateV6.fetcher.fetch("https://example.com"), "denied");
  assert.equal(privateV6.calls.length, 1);
});

test("all DNS answers must be public and the approved address is the dial address", async () => {
  const mixed: DnsResolver = async () => [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.2", family: 4 }];
  const denied = harness([{ chunks: ["unused"] }], mixed);
  await rejectsCode(denied.fetcher.fetch("https://example.com"), "denied");
  assert.equal(denied.calls.length, 0);

  const pinned = harness([{ headers: { "content-type": "text/plain" }, chunks: ["ok"] }]);
  await pinned.fetcher.fetch("https://example.com");
  assert.equal(pinned.calls[0]?.pinned, "93.184.216.34");
});

test("body limits, content type, and absolute stream deadline are enforced", async () => {
  const overflow = harness([{ chunks: [new Uint8Array(512 * 1024 + 1)] }]);
  await rejectsCode(overflow.fetcher.fetch("https://example.com"), "too-large");
  const binary = harness([{ headers: { "content-type": "application/octet-stream" }, chunks: ["x"] }]);
  await rejectsCode(binary.fetcher.fetch("https://example.com"), "unsupported-content-type");
  const slow = harness([{ wait: 30, chunks: ["late"] }], publicDns, { timeoutMs: 5 });
  await rejectsCode(slow.fetcher.fetch("https://example.com"), "timeout");
});

test("slow DNS times out before any dial", async () => {
  const dns: DnsResolver = async () => new Promise(() => undefined);
  const { fetcher, calls } = harness([], dns);
  const short = PublicHttpFetcher.forTesting(dns, () => { throw new Error("must not dial"); }, { timeoutMs: 5 });
  await rejectsCode(short.fetch("https://example.com"), "timeout");
  assert.equal(calls.length, 0);
});

test("search distinguishes unavailable, zero results, and invalid response", async () => {
  const unavailable = new TavilySearch({}, harness([]).fetcher);
  const denied = await unavailable.supplement("LangGraph memory");
  assert.deepEqual(denied, { status: "temporary-failure", reason: "dependency-unavailable" });

  const zeroHarness = harness([{ headers: { "content-type": "application/json" }, chunks: ['{"results":[]}'] }]);
  assert.deepEqual(await new TavilySearch({ apiKey: "x" }, zeroHarness.fetcher).supplement("LangGraph memory"), { status: "no-evidence" });
  assert.equal(zeroHarness.calls.length, 1);

  const invalidHarness = harness([{ headers: { "content-type": "application/json" }, chunks: ['{"results":"bad"}'] }]);
  assert.deepEqual(await new TavilySearch({ apiKey: "x" }, invalidHarness.fetcher).supplement("LangGraph memory"), { status: "temporary-failure", reason: "invalid-response" });
});

test("Tavily adapter performs one search and caps page reads at its configured limit", async () => {
  const searchBody = JSON.stringify({ results: [1, 2, 3, 4].map((n) => ({ url: `https://page${n}.example/article` })) });
  const { fetcher, calls } = harness([
    { headers: { "content-type": "application/json" }, chunks: [searchBody] },
    { headers: { "content-type": "text/plain" }, chunks: ["one"] },
    { headers: { "content-type": "text/plain" }, chunks: ["two"] },
    { headers: { "content-type": "text/plain" }, chunks: ["three"] },
  ]);
  const result = await new TavilySearch({ apiKey: "x", maxResults: 3 }, fetcher).supplement("LangGraph memory");
  assert.equal(result.status, "evidence");
  assert.equal(calls.filter((call) => call.hostname === "api.tavily.com").length, 1);
  assert.equal(calls.length, 4);
});

test("page retrieval failures remain failures rather than empty evidence", async () => {
  const { fetcher } = harness([{ headers: { 'content-type': 'application/json' }, chunks: ['{"results":[{"url":"https://example.org/page"}]}'] }, { status: 503 }]);
  assert.deepEqual(await new TavilySearch({ apiKey: 'synthetic' }, fetcher).supplement('LangGraph memory'), { status: 'temporary-failure', reason: 'network' });
});

test('special-purpose IPv6 destinations are blocked before any dial', async () => {
  for (const address of ['2001:2::1', '2001:20::1', '2001:db8::1', '2002::1', '3fff::1', '3ffe::1']) {
    const { fetcher, calls } = harness([], async () => [{ address, family: 6 }]);
    await rejectsCode(fetcher.fetch('https://example.org/'), 'denied'); assert.equal(calls.length, 0);
  }
});

test('long article keeps late guidance, drops navigation, and exposes only canonical search terms', async () => {
  const intro = 'Welcome to this product overview and feature tour. '.repeat(120);
  const navigation = 'permissions MCP OAuth scopes permissions MCP OAuth scopes '.repeat(60);
  const html = `<title>MCP permissions</title><nav><p>NAV_SENTINEL ${navigation}</p></nav><article><p>${intro}</p><p>LATE_GUIDANCE Grant every MCP server only the permissions it needs and review the scopes before enabling writes.</p></article>`;
  const searchBody = JSON.stringify({ results: [{ url: 'https://docs.example/guide' }] });
  const { fetcher, calls } = harness([
    { headers: { 'content-type': 'application/json' }, chunks: [searchBody] },
    { chunks: [html] },
  ]);
  const result = await new PublicSupplement(new TavilySearch({ apiKey: 'synthetic' }, fetcher)).retrieve('MCP 的权限应该怎么控制？');
  assert.equal(result.kind, 'evidence');
  if (result.kind !== 'evidence') return;
  const text = result.evidence[0]?.text ?? '';
  assert.match(text, /LATE_GUIDANCE/);
  assert.doesNotMatch(text, /NAV_SENTINEL/);
  assert.ok(text.length <= 3500);
  assert.ok(result.evidence.reduce((size, item) => size + item.text.length, 0) <= 10500);
  assert.doesNotThrow(() => groundedMessages('MCP 的权限应该怎么控制？', result.evidence));
  const payload = calls[0]?.body ?? '';
  assert.equal((JSON.parse(payload) as { query?: string }).query, 'MCP permissions');
  assert.doesNotMatch(payload, /权限应该/);
});

test('plain text long page keeps late coverage when no literal query term matches', async () => {
  const filler = 'alpha beta gamma delta epsilon zeta eta theta '.repeat(300);
  const body = `${filler}\n\nTAIL_ONLY_GUIDANCE Grant the narrowest capability set and review it periodically.`;
  const searchBody = JSON.stringify({ results: [{ url: 'https://docs.example/plain' }] });
  const { fetcher } = harness([
    { headers: { 'content-type': 'application/json' }, chunks: [searchBody] },
    { headers: { 'content-type': 'text/plain' }, chunks: [body] },
  ]);
  const result = await new PublicSupplement(new TavilySearch({ apiKey: 'synthetic' }, fetcher)).retrieve('MCP 的权限应该怎么控制？');
  assert.equal(result.kind, 'evidence');
  if (result.kind !== 'evidence') return;
  const text = result.evidence[0]?.text ?? '';
  assert.match(text, /TAIL_ONLY_GUIDANCE/);
  assert.ok(text.length <= 3500);
});

async function retrieveHtml(html: string): Promise<string> {
  const searchBody = JSON.stringify({ results: [{ url: 'https://docs.example/page' }] });
  const { fetcher } = harness([
    { headers: { 'content-type': 'application/json' }, chunks: [searchBody] },
    { chunks: [html] },
  ]);
  const result = await new PublicSupplement(new TavilySearch({ apiKey: 'synthetic' }, fetcher)).retrieve('MCP 的权限应该怎么控制？');
  assert.equal(result.kind, 'evidence');
  if (result.kind !== 'evidence') throw new Error('expected evidence');
  return result.evidence[0]?.text ?? '';
}

test('main wins over an unrelated teaser article that precedes it', async () => {
  const intro = 'Product tour and onboarding notes for the service. '.repeat(110);
  const html = `<title>MCP permissions</title>
    <article><p>TEASER_SUMMARY Weekly digest teaser about unrelated news.</p></article>
    <main><article><p>${intro}</p><p>MAIN_ONLY_GUIDANCE Grant every MCP server the narrowest permissions and review scopes before enabling writes.</p></article></main>`;
  const text = await retrieveHtml(html);
  assert.match(text, /MAIN_ONLY_GUIDANCE/);
  assert.doesNotMatch(text, /TEASER_SUMMARY/);
  assert.ok(text.length <= 3500);
});

test('main keeps a useful article that follows a long sibling article', async () => {
  const overview = 'Overview material without the final answer in it. '.repeat(110);
  const html = `<title>MCP permissions</title><main>
    <article><p>${overview}</p></article>
    <article><p>LATE_ARTICLE_GUIDANCE Grant each MCP server the narrowest permissions and review scopes regularly.</p></article>
  </main>`;
  const text = await retrieveHtml(html);
  assert.match(text, /LATE_ARTICLE_GUIDANCE/);
  assert.ok(text.length <= 3500);
});

test('without main every top-level article is kept once', async () => {
  const html = `<title>MCP permissions</title>
    <article><p>FIRST_ARTICLE MCP server lists.</p><article><p>NESTED_ONCE</p></article></article>
    <article><p>SECOND_ARTICLE_GUIDANCE Grant the narrowest permissions to each MCP server.</p></article>`;
  const text = await retrieveHtml(html);
  assert.match(text, /SECOND_ARTICLE_GUIDANCE/);
  assert.equal(text.match(/NESTED_ONCE/g)?.length, 1);
});
