import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PageData } from '../src/knowledge/html-extract.ts';
import { PublicHttpFetcher, type DnsResolver, type HttpDial } from '../src/knowledge/public-web.ts';
import { runWebSupplementPages } from '../src/knowledge/web-search-pipeline.ts';

const encoder = new TextEncoder();
const publicDns: DnsResolver = async () => [{ address: '93.184.216.34', family: 4 }];

function createBlockedFetcher(): PublicHttpFetcher {
  const dial: HttpDial = (_opts, callback) => {
    let destroyed = false;
    return {
      once: () => undefined,
      end: () => {
        queueMicrotask(() => callback({
          statusCode: 403,
          headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' },
          body: (async function* () {
            if (!destroyed) yield encoder.encode('blocked');
          })(),
          destroy: () => { destroyed = true; },
        }));
      },
      destroy: () => { destroyed = true; },
    };
  };
  return PublicHttpFetcher.forTesting(publicDns, dial, { timeoutMs: 200 });
}

function makePage(url: string, title: string): PageData {
  return {
    url,
    title,
    text: `${title} recovered body content with enough readable text to pass usability checks.`,
  };
}

test('batch-first extract recovers 3 blocked URLs in a single extractUrls call', async () => {
  const urls = [
    'https://blocked-1.example/a',
    'https://blocked-2.example/b',
    'https://blocked-3.example/c',
  ];
  const extractCalls: Array<readonly string[]> = [];
  const res = await runWebSupplementPages({
    candidates: urls.map((url, idx) => ({ url, title: `Site ${idx + 1}`, content: `Snippet ${idx + 1}` })),
    fetcher: createBlockedFetcher(),
    timeoutMs: 200,
    deadline: Date.now() + 10_000,
    seenCandidates: new Set<string>(),
    extractUrls: async (requestedUrls) => {
      extractCalls.push([...requestedUrls]);
      return new Map(requestedUrls.map((url, idx) => [url, makePage(url, `Recovered ${idx + 1}`)]));
    },
  });

  assert.equal(extractCalls.length, 1);
  assert.equal(extractCalls[0]?.length, 3);
  assert.deepEqual(extractCalls[0], urls);
  assert.equal(res.status, 'evidence');
  if (res.status === 'evidence') {
    assert.equal(res.pages.length, 3);
    assert.equal(res.pageFailures, undefined);
  }
});

test('partial batch extract falls back to per-URL concurrent calls for unrecovered URLs', async () => {
  const urls = [
    'https://partial-1.example/a',
    'https://partial-2.example/b',
    'https://partial-3.example/c',
  ];
  const extractCalls: Array<readonly string[]> = [];
  const res = await runWebSupplementPages({
    candidates: urls.map((url, idx) => ({ url, title: `Site ${idx + 1}`, content: `Snippet ${idx + 1}` })),
    fetcher: createBlockedFetcher(),
    timeoutMs: 200,
    deadline: Date.now() + 10_000,
    seenCandidates: new Set<string>(),
    extractUrls: async (requestedUrls) => {
      extractCalls.push([...requestedUrls]);
      if (requestedUrls.length > 1) {
        return new Map([[urls[0]!, makePage(urls[0]!, 'Batch Recovered 1')]]);
      }
      const target = requestedUrls[0]!;
      if (target === urls[1]) {
        return new Map([[target, makePage(target, 'Per-URL Recovered 2')]]);
      }
      throw new Error('per-url extract failed');
    },
  });

  assert.equal(extractCalls.length, 3);
  assert.deepEqual(extractCalls[0], urls);
  assert.deepEqual(extractCalls.slice(1), [[urls[1]!], [urls[2]!]]);
  assert.equal(res.status, 'evidence');
  if (res.status === 'evidence') {
    assert.deepEqual(res.pages.map((p) => p.title), ['Batch Recovered 1', 'Per-URL Recovered 2', 'Site 3']);
    assert.equal(res.pageFailures?.length, 1);
  }
});

test('rejected batch extract falls back to per-URL concurrent calls and isolates failures', async () => {
  const urls = [
    'https://reject-1.example/a',
    'https://reject-2.example/b',
  ];
  const extractCalls: Array<readonly string[]> = [];
  const res = await runWebSupplementPages({
    candidates: urls.map((url, idx) => ({ url, title: `Site ${idx + 1}`, content: `Snippet ${idx + 1}` })),
    fetcher: createBlockedFetcher(),
    timeoutMs: 200,
    deadline: Date.now() + 10_000,
    seenCandidates: new Set<string>(),
    extractUrls: async (requestedUrls) => {
      extractCalls.push([...requestedUrls]);
      if (requestedUrls.length > 1) {
        throw new Error('batch extract timed out');
      }
      const target = requestedUrls[0]!;
      if (target === urls[0]) {
        return new Map([[target, makePage(target, 'Isolated Recovery 1')]]);
      }
      throw new Error('second url failed');
    },
  });

  assert.equal(extractCalls.length, 3);
  assert.deepEqual(extractCalls[0], urls);
  assert.deepEqual(extractCalls.slice(1), [[urls[0]!], [urls[1]!]]);
  assert.equal(res.status, 'evidence');
  if (res.status === 'evidence') {
    assert.deepEqual(res.pages.map((p) => p.title), ['Isolated Recovery 1', 'Site 2']);
    assert.equal(res.pageFailures?.length, 1);
  }
});
