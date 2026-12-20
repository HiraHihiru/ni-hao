import assert from "node:assert/strict";
import { ClientRequest } from "node:http";
import test from "node:test";
import { createCachedDnsResolver, createKeepAliveDial, NegativeUrlCache } from "../src/knowledge/http-transport.ts";
import { PublicHttpFetcher, PublicWebError, type DnsResolver, type HttpDial, type ResolvedAddress } from "../src/knowledge/public-web.ts";
import { PublicSupplement } from "../src/knowledge/supplement.ts";
import { UrlReader } from "../src/knowledge/url-reader.ts";

test("createCachedDnsResolver hits within TTL, expires via fake now, never caches errors/empty, and evicts past maxEntries", async () => {
  let clock = 1_000;
  let calls = 0;
  const responses = new Map<string, readonly ResolvedAddress[] | Error>();
  const base: DnsResolver = async (hostname) => {
    calls++;
    const value = responses.get(hostname);
    if (value instanceof Error) throw value;
    return value ?? [{ address: "93.184.216.34", family: 4 }];
  };

  const resolver = createCachedDnsResolver(base, {
    ttlMs: 30_000,
    maxEntries: 2,
    now: () => clock,
  });

  // Hit within TTL
  const first = await resolver("Example.COM.");
  assert.deepEqual(first, [{ address: "93.184.216.34", family: 4 }]);
  assert.equal(calls, 1);

  clock += 29_999;
  const second = await resolver("example.com");
  assert.deepEqual(second, [{ address: "93.184.216.34", family: 4 }]);
  assert.equal(calls, 1);

  // Expire after TTL
  clock += 1;
  await resolver("example.com");
  assert.equal(calls, 2);

  // Never cache errors
  responses.set("fail.example", new Error("ENOTFOUND"));
  await assert.rejects(() => resolver("fail.example"), /ENOTFOUND/u);
  await assert.rejects(() => resolver("fail.example"), /ENOTFOUND/u);
  assert.equal(calls, 4);

  // Never cache empty address arrays
  responses.set("empty.example", []);
  assert.deepEqual(await resolver("empty.example"), []);
  assert.deepEqual(await resolver("empty.example"), []);
  assert.equal(calls, 6);

  // Evict LRU past maxEntries=2
  await resolver("a.example"); // cache: [example.com, a.example]
  await resolver("example.com"); // refresh example.com -> [a.example, example.com]
  await resolver("b.example"); // evicts a.example -> [example.com, b.example]
  assert.equal(calls, 8);

  await resolver("example.com"); // still cached
  assert.equal(calls, 8);

  await resolver("a.example"); // evicted, must re-resolve
  assert.equal(calls, 9);
});

test("createKeepAliveDial forwards pinned lookup and returns an https ClientRequest with keep-alive agent", async () => {
  const dial = createKeepAliveDial();
  let lookupForwarded = false;
  let capturedAgent: unknown;

  await new Promise<void>((resolve) => {
    const req = dial(
      {
        protocol: "https:",
        hostname: "localhost",
        port: 443,
        path: "/docs",
        method: "GET",
        servername: "example.com",
        headers: { accept: "text/html" },
        lookup: (_hostname, _options, callback) => {
          lookupForwarded = true;
          callback(new Error("pinned-lookup-invoked"));
        },
      },
      () => {
        // Not reached because lookup aborts before connecting
      },
    );

    assert.ok(req instanceof ClientRequest);
    capturedAgent = (req as unknown as { agent?: { keepAlive?: boolean; maxSockets?: number; maxFreeSockets?: number } }).agent;
    req.once("error", (error) => {
      assert.match(error.message, /pinned-lookup-invoked/u);
      resolve();
    });
    req.end();
  });

  assert.equal(lookupForwarded, true);
  assert.ok(capturedAgent && typeof capturedAgent === "object");
  const agent = capturedAgent as { keepAlive?: boolean; maxSockets?: number; maxFreeSockets?: number };
  assert.equal(agent.keepAlive, true);
  assert.equal(agent.maxSockets, 16);
  assert.equal(agent.maxFreeSockets, 4);
});

test("UrlReader caches non-transient failures and does not cache transient failures or cloud-extractable denials", async () => {
  let clock = 5_000;
  let fetchCalls = 0;
  let nextBehavior: () => Promise<never> = async () => {
    throw new PublicWebError("unsupported-content-type", "PDF binary");
  };

  const resolver: DnsResolver = async () => [{ address: "93.184.216.34", family: 4 }];
  const dial: HttpDial = () => {
    throw new Error("dial should not be called directly");
  };
  const fetcher = PublicHttpFetcher.forTesting(resolver, dial);
  fetcher.fetchByDeadline = async () => {
    fetchCalls++;
    return nextBehavior();
  };

  const sharedNegativeCache = new NegativeUrlCache({ ttlMs: 60_000, maxEntries: 64, now: () => clock });
  const reader = new UrlReader(fetcher, undefined, { negativeCache: sharedNegativeCache });

  // 1. unsupported-content-type IS cached (even across a fresh UrlReader sharing the cache)
  const r1 = await reader.read("https://example.com/file.pdf");
  assert.deepEqual(r1, { kind: "failed", code: "unsupported-content-type" });
  assert.equal(fetchCalls, 1);

  const reader2 = new UrlReader(fetcher, undefined, { negativeCache: sharedNegativeCache });
  const r2 = await reader2.read("https://example.com/file.pdf");
  assert.deepEqual(r2, { kind: "failed", code: "unsupported-content-type" });
  assert.equal(fetchCalls, 1);

  // Expires after TTL
  clock += 60_000;
  nextBehavior = async () => {
    throw new PublicWebError("too-large", "Too big");
  };
  const r3 = await reader2.read("https://example.com/file.pdf");
  assert.deepEqual(r3, { kind: "failed", code: "too-large" });
  assert.equal(fetchCalls, 2);

  // too-large IS cached
  const reader3 = new UrlReader(fetcher, undefined, { negativeCache: sharedNegativeCache });
  const r4 = await reader3.read("https://example.com/file.pdf");
  assert.deepEqual(r4, { kind: "failed", code: "too-large" });
  assert.equal(fetchCalls, 2);

  // 2. seedFailure caches non-transient and ignores transient
  reader.seedFailure("https://example.com/seeded-denied", "denied");
  assert.deepEqual(await reader.read("https://example.com/seeded-denied"), { kind: "denied", code: "denied" });
  assert.equal(fetchCalls, 2);

  reader.seedFailure("https://example.com/seeded-timeout", "timeout");
  nextBehavior = async () => {
    throw new PublicWebError("network", "Reset");
  };
  assert.deepEqual(await reader.read("https://example.com/seeded-timeout"), { kind: "failed", code: "network" });
  assert.equal(fetchCalls, 3);

  // 3. Transient failures (network, timeout, 5xx) are NOT cached in NegativeUrlCache
  const reader4 = new UrlReader(fetcher, undefined, { negativeCache: sharedNegativeCache });
  assert.deepEqual(await reader4.read("https://example.com/seeded-timeout"), { kind: "failed", code: "network" });
  assert.equal(fetchCalls, 4);

  nextBehavior = async () => {
    throw new PublicWebError("timeout", "Timed out");
  };
  assert.deepEqual(await reader4.read("https://example.com/timeout-url"), { kind: "failed", code: "timeout" });
  const reader5 = new UrlReader(fetcher, undefined, { negativeCache: sharedNegativeCache });
  assert.deepEqual(await reader5.read("https://example.com/timeout-url"), { kind: "failed", code: "timeout" });
  assert.equal(fetchCalls, 6);

  // 4. cloudExtractable denial is NOT cached in NegativeUrlCache
  nextBehavior = async () => {
    throw new PublicWebError("denied", "DNS pollution", undefined, { cloudExtractable: true });
  };
  assert.deepEqual(await reader5.read("https://example.com/polluted"), { kind: "denied", code: "denied" });
  const reader6 = new UrlReader(fetcher, undefined, { negativeCache: sharedNegativeCache });
  assert.deepEqual(await reader6.read("https://example.com/polluted"), { kind: "denied", code: "denied" });
  assert.equal(fetchCalls, 8);

  // 5. PublicSupplement negative cache helper
  const supplement = new PublicSupplement({
    supplement: async () => ({ status: "no-evidence" }),
    extractPage: async () => undefined,
  });
  supplement.seedFailure("https://example.com/sup-too-large", "too-large");
  assert.deepEqual(supplement.cachedFailure("https://example.com/sup-too-large"), { kind: "failed", code: "too-large" });
  supplement.seedFailure("https://example.com/sup-503", "http-status", 503);
  assert.equal(supplement.cachedFailure("https://example.com/sup-503"), undefined);
});
