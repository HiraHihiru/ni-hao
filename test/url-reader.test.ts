import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PublicHttpFetcher, type DnsResolver, type HttpDial } from '../src/knowledge/public-web.ts';
import { UrlReader, readUrlResultSchema } from '../src/knowledge/url-reader.ts';

type Reply = { status?: number; headers?: Record<string, string>; body?: string | Uint8Array; wait?: number };
function wire(replies: Reply[], dns: DnsResolver = async () => [{ address: '93.184.216.34', family: 4 }]) {
  const calls: { method: string; path: string; destroyed: boolean }[] = [];
  const dial: HttpDial = (options, callback) => {
    const call = { method: options.method, path: options.path, destroyed: false };
    calls.push(call);
    const reply = replies[calls.length - 1] ?? {};
    const listeners: ((error: Error) => void)[] = [];
    return {
      once: (_event, listener) => { listeners.push(listener); },
      end: () => queueMicrotask(() => callback({
        statusCode: reply.status ?? 200, headers: reply.headers ?? { 'content-type': 'text/html' },
        body: (async function* () {
          if (reply.wait) await new Promise(resolve => setTimeout(resolve, reply.wait));
          if (!call.destroyed) yield typeof reply.body === 'string' ? new TextEncoder().encode(reply.body) : reply.body ?? new Uint8Array();
        })(), destroy: () => { call.destroyed = true; },
      })),
      destroy: error => { call.destroyed = true; if (error) listeners.forEach(listener => listener(error)); },
    };
  };
  return { reader: new UrlReader(PublicHttpFetcher.forTesting(dns, dial)), calls };
}

test('URL reads GET redirected visible body, then serve stable bounded continuations', async () => {
  const { reader, calls } = wire([
    { status: 302, headers: { location: '/article' } },
    { body: `<title>Article &amp; title</title><script>secret</script><style>hidden</style><p>${'a'.repeat(6000)}${'b'.repeat(6001)}</p>` },
  ]);
  const first = await reader.read('https://example.com/start');
  assert.equal(first.kind, 'evidence');
  if (first.kind !== 'evidence') return;
  assert.equal(first.finalUrl, 'https://example.com/article');
  assert.equal(first.evidence.title, 'Article & title');
  assert.equal(first.evidence.text, 'a'.repeat(6000));
  assert.equal(first.nextOffset, 6000);
  assert.equal(first.truncated, false);
  const second = await reader.read('https://example.com/start', first.nextOffset);
  assert.equal(second.kind, 'evidence');
  if (second.kind !== 'evidence') return;
  assert.equal(second.evidence.text, 'b'.repeat(6000));
  assert.notEqual(second.evidence.id, first.evidence.id);
  assert.deepEqual(await reader.read('https://example.com/start'), first);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.method === 'GET'));
  assert.ok(readUrlResultSchema.safeParse(first).success);
});

test('source truncation is disclosed without inventing continuation after stored text', async () => {
  const { reader } = wire([{ body: `<p>${'x'.repeat(49000)}</p>` }]);
  const result = await reader.read('https://example.com', 42000);
  assert.equal(result.kind, 'evidence');
  if (result.kind !== 'evidence') return;
  assert.equal(result.evidence.text.length, 6000);
  assert.equal(result.nextOffset, undefined);
  assert.equal(result.truncated, true);
});

test('a targeted read finds a relevant heading beyond the opening excerpt', async () => {
  const { reader, calls } = wire([{ body: [
    '<main><h1>运维手册</h1>',
    ...Array.from({ length: 16 }, (_, index) =>
      `<p>通用说明第 ${index + 1} 条。${'例行检查和交接记录。'.repeat(57)}</p>`),
    '<h2>故障回滚窗口</h2><p>每周三凌晨两点到四点。</p></main>',
  ].join('') }]);
  const url = 'https://example.com/guide';
  const intro = await reader.read(url);
  const focused = await reader.read(url, 0, undefined, '这个页面的故障回滚窗口是什么？');
  assert.equal(intro.kind, 'evidence');
  assert.equal(focused.kind, 'evidence');
  assert.doesNotMatch(intro.evidence.text, /凌晨两点/u);
  assert.match(focused.evidence.text, /故障回滚窗口[\s\S]*凌晨两点到四点/u);
  assert.ok(focused.offset > 0);
  assert.match(focused.evidence.locator, /故障回滚窗口/u);
  assert.ok(readUrlResultSchema.safeParse(focused).success);
  assert.equal(calls.length, 1);
});

test('two distinct URL attempts bound a turn, including failed requests', async () => {
  const { reader, calls } = wire([{ body: '<p>first</p>' }, { body: '<p>second</p>' }]);
  await reader.read('https://example.com/1');
  await reader.read('https://example.com/2');
  assert.deepEqual(await reader.read('https://example.com/3'), { kind: 'denied', code: 'url-limit' });
  assert.equal(calls.length, 2);
  assert.deepEqual(await reader.read('https://example.com/1', 100), { kind: 'empty', code: 'offset-out-of-range' });
  assert.deepEqual(await reader.read('https://example.com/1', -1), { kind: 'denied', code: 'invalid-offset' });
});

test('credentials, private destinations, private redirects and DNS are denied without body leakage', async () => {
  for (const url of ['https://user:password@example.com', 'https://127.0.0.1', 'http://example.com']) {
    const { reader, calls } = wire([]);
    assert.equal((await reader.read(url)).kind, 'denied');
    assert.equal(calls.length, 0);
  }
  const redirected = wire([{ status: 302, headers: { location: 'https://10.0.0.1/' } }]);
  assert.deepEqual(await redirected.reader.read('https://example.com'), { kind: 'denied', code: 'denied' });
  assert.equal(redirected.calls.length, 1);
  const privateDns = wire([], async () => [{ address: '10.0.0.1', family: 4 }]);
  assert.deepEqual(await privateDns.reader.read('https://example.com'), { kind: 'denied', code: 'denied' });
  assert.equal(privateDns.calls.length, 0);
});

test('empty, unsupported, byte overflow and cancellation produce fixed data-only results', async () => {
  assert.deepEqual(await wire([{ body: '<script>secret</script>' }]).reader.read('https://example.com'), { kind: 'empty', code: 'no-readable-text' });
  assert.deepEqual(await wire([{ headers: { 'content-type': 'application/pdf' } }]).reader.read('https://example.com'), { kind: 'failed', code: 'unsupported-content-type' });
  assert.deepEqual(await wire([{ body: new Uint8Array(2 * 1024 * 1024 + 1) }]).reader.read('https://example.com'), { kind: 'failed', code: 'too-large' });
  const controller = new AbortController();
  const { reader, calls } = wire([{ body: 'late', wait: 30 }]);
  const pending = reader.read('https://example.com', 0, controller.signal);
  setTimeout(() => controller.abort(), 2);
  assert.deepEqual(await pending, { kind: 'failed', code: 'cancelled' });
  assert.equal(calls[0]?.destroyed, true);
  assert.equal(readUrlResultSchema.safeParse({ kind: 'failed', code: 'network', body: 'leak' }).success, false);
});

test('strict schema rejects oversized excerpts and invented offset jumps', async () => {
  const result = await wire([{ body: '<p>visible</p>' }]).reader.read('https://example.com');
  assert.equal(result.kind, 'evidence');
  if (result.kind !== 'evidence') return;
  assert.equal(readUrlResultSchema.safeParse({ ...result, nextOffset: 50 }).success, false);
  assert.equal(readUrlResultSchema.safeParse({ ...result, evidence: { ...result.evidence, text: 'x'.repeat(6001) } }).success, false);
});
