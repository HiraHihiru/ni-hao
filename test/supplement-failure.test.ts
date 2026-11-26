import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PublicHttpFetcher, TavilySearch, type HttpDial } from '../src/knowledge/public-web.ts';
import { PublicSupplement } from '../src/knowledge/supplement.ts';
import { failureJson, failureReply, parseFailureJson, sanitizeFailure } from '../src/model/model-failure.ts';

function fixture(responses: { contentType: string; body: string }[]) {
  const requests: string[] = [];
  const dial: HttpDial = (options, callback) => {
    requests.push(options.hostname);
    return {
      once() {},
      end() {
        const response = responses.shift();
        assert.ok(response);
        queueMicrotask(() => callback({ statusCode: 200, headers: { 'content-type': response.contentType },
          body: (async function* () { yield new TextEncoder().encode(response.body); })(), destroy() {} }));
      },
      destroy() {},
    };
  };
  const fetcher = PublicHttpFetcher.forTesting(async () => [{ address: '93.184.216.34', family: 4 }], dial);
  return { supplement: new PublicSupplement(new TavilySearch({ apiKey: 'synthetic' }, fetcher)), requests };
}

test('missing search dependency retains its actual phase and code across the supplement boundary', async () => {
  const supplement = new PublicSupplement(new TavilySearch({}));
  assert.deepEqual(await supplement.retrieve('萌娘百科是什么'), {
    kind: 'failed', failure: { kind: 'supplement', phase: 'search', code: 'dependency-unavailable' },
  });
});

test('search response failures and page response failures remain distinct safe diagnostics', async () => {
  const search = fixture([{ contentType: 'application/json', body: '{"invalid":"SECRET_CANARY"}' }]);
  assert.deepEqual(await search.supplement.retrieve('萌娘百科是什么'), {
    kind: 'failed', failure: { kind: 'supplement', phase: 'search', code: 'invalid-response' },
  });
  assert.equal(search.requests.length, 1);
  const page = fixture([
    { contentType: 'application/json', body: '{"results":[{"url":"https://example.com/article"}]}' },
    { contentType: 'application/pdf', body: 'SECRET_CANARY' },
  ]);
  assert.deepEqual(await page.supplement.retrieve('萌娘百科是什么'), {
    kind: 'failed', failure: { kind: 'supplement', phase: 'page', code: 'unsupported-content-type' },
    pageFailures: [{ candidate: 1, code: 'unsupported-content-type' }],
  });
  assert.equal(page.requests.length, 2);
});

test('a readable page remains usable when a sibling page fails', async () => {
  const f = fixture([
    { contentType: 'application/json', body: '{"results":[{"url":"https://example.com/one","content":"SNIPPET_CANARY"},{"url":"https://example.com/two"}]}' },
    { contentType: 'application/pdf', body: 'SECRET_CANARY' },
    { contentType: 'text/html', body: '<title>合成来源</title><p>这是取得的公开网页正文。</p>' },
  ]);
  const result = await f.supplement.retrieve('萌娘百科是什么');
  assert.equal(result.kind, 'evidence');
  if (result.kind === 'evidence') {
    assert.equal(result.evidence.length, 1);
    assert.equal(result.evidence[0]?.url, 'https://example.com/two');
    assert.deepEqual(result.pageFailures, [{ candidate: 1, code: 'unsupported-content-type' }]);
    assert.doesNotMatch(JSON.stringify(result), /CANARY/u);
  }
});

test('supplement failure serialization reconstructs only allowed fields and never calls it a model timeout', () => {
  for (const phase of ['search', 'page'] as const) for (const code of ['denied', 'dependency-unavailable', 'invalid-response', 'network', 'timeout', 'too-large', 'unsupported-content-type'] as const) {
    const safe = { kind: 'supplement' as const, phase, code };
    assert.deepEqual(sanitizeFailure({ ...safe, message: 'SECRET_CANARY', httpStatus: 500, query: 'PRIVATE_QUERY' }), safe);
    assert.deepEqual(parseFailureJson(failureJson(safe)), safe);
    assert.doesNotMatch(failureReply(safe), /模型/u);
  }
  assert.equal(sanitizeFailure({ kind: 'supplement', phase: 'unknown', code: 'timeout' }), undefined);
  assert.equal(sanitizeFailure({ kind: 'supplement', phase: 'page', code: 'SECRET_CANARY' }), undefined);
  assert.equal(sanitizeFailure({ kind: 'supplement', code: 'network' }), undefined);
  const forbidden = { kind: 'supplement', phase: 'page', code: 'http-status', httpStatus: 403 };
  assert.deepEqual(parseFailureJson(failureJson({ ...forbidden, message: 'SECRET_CANARY' })), forbidden);
});
