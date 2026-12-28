import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentAction, type AgentContext, type AnswerModel, type Evidence } from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { PublicHttpFetcher, TavilySearch, type DnsResolver, type HttpDial } from '../src/knowledge/public-web.ts';
import { PublicSupplement } from '../src/knowledge/supplement.ts';
import { UrlReader } from '../src/knowledge/url-reader.ts';

const encoder = new TextEncoder();
const publicDns: DnsResolver = async () => [{ address: '93.184.216.34', family: 4 }];

function discoveryHarness() {
  const dialedHosts: string[] = [];
  let extractCalls = 0;
  const dial: HttpDial = (opts, callback) => {
    dialedHosts.push(opts.hostname);
    let bodyText = '';
    let destroyed = false;
    return {
      once: () => undefined,
      end: (body) => {
        bodyText = body ? new TextDecoder().decode(body) : '';
        if (opts.hostname === 'api.tavily.com' && opts.path === '/search') {
          const query = JSON.parse(bodyText).query as string;
          const payload = JSON.stringify({
            results: [
              { url: `https://alpha.example/${encodeURIComponent(query)}`, title: `Alpha ${query}`, content: `Excerpt for ${query}.` },
            ],
          });
          queueMicrotask(() => callback({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: (async function* () { if (!destroyed) yield encoder.encode(payload); })(),
            destroy: () => { destroyed = true; },
          }));
          return;
        }
        if (opts.hostname === 'api.tavily.com' && opts.path === '/extract') {
          extractCalls++;
          const urls = JSON.parse(bodyText).urls as string[];
          const payload = JSON.stringify({
            results: [{ url: urls[0], raw_content: '# Alpha Full Page\n\nRecovered body via single-page extract.' }],
          });
          queueMicrotask(() => callback({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: (async function* () { if (!destroyed) yield encoder.encode(payload); })(),
            destroy: () => { destroyed = true; },
          }));
          return;
        }
        queueMicrotask(() => callback({
          statusCode: 403,
          headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' },
          body: (async function* () { if (!destroyed) yield encoder.encode('blocked'); })(),
          destroy: () => { destroyed = true; },
        }));
      },
      destroy: () => { destroyed = true; },
    };
  };
  return { fetcher: PublicHttpFetcher.forTesting(publicDns, dial), dialedHosts, getExtractCalls: () => extractCalls };
}

test('two-stage funnel: public_search returns excerpts with 0 page fetches, read_url unlocks excerpt URLs and falls back to extractPage', async () => {
  const store = new KnowledgeStore(':memory:');
  const group = groupScope('101');
  const h = discoveryHarness();
  const supplement = new PublicSupplement(new TavilySearch({ apiKey: 'synthetic', extractFallback: true }, h.fetcher));
  const urlReader = new UrlReader(h.fetcher, (u, sig) => supplement.extractPage(u, sig));
  const feedbacks: string[] = [];
  const seenRemaining: Array<number | undefined> = [];
  const sent: string[] = [];

  const model: AnswerModel = {
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence: readonly Evidence[], step: number, context: AgentContext): Promise<AgentAction> {
      seenRemaining.push(context.remainingPublicSearches);
      if (context.feedback?.message) feedbacks.push(context.feedback.message);
      if (step === 1) return { kind: 'search', query: 'q1' };
      if (step === 2) return { kind: 'read-url', url: 'https://unlisted.example/forbidden' };
      if (step === 3) return { kind: 'read-url', url: 'https://alpha.example/q1' };
      const full = evidence.find(item => item.text.includes('Recovered body via single-page extract'));
      assert.ok(full);
      return { kind: 'answered', text: '已通过 read_url 读取全文。', evidenceIds: [full.id] };
    },
  };

  const app = new Assistant({ store, model, groups: new Set([group]), selfId: '42', supplement, urlReader, transport: { async send(_q, reply) { sent.push(reply); return { kind: 'confirmed', messageId: 'm-1' }; } } });
  try {
    const res = await app.handle({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, group_id: 101, message_id: 1, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '查一下 q1 详情' } }] });
    assert.equal(res.kind, 'replied');
    assert.equal(seenRemaining[0], 3);
    assert.equal(seenRemaining[1], 2);
    const searchFeedback = JSON.parse(feedbacks[0]!) as { remainingPublicSearches?: number; candidates?: Array<{ url: string }> };
    assert.equal(searchFeedback.remainingPublicSearches, 2);
    assert.equal(searchFeedback.candidates?.[0]?.url, 'https://alpha.example/q1');
    assert.match(feedbacks[1]!, /网页读取被拒绝/u);
    assert.equal(h.getExtractCalls(), 1);
    assert.ok(sent[0]?.includes('已通过 read_url 读取全文'));
  } finally { store.close(); }
});

test('public_search enforces hard budget of 3/turn, caps tool-batch at 2/step, and omits remainingPublicSearches when offline', async () => {
  const store = new KnowledgeStore(':memory:');
  const group = groupScope('101');
  const h = discoveryHarness();
  const supplement = new PublicSupplement(new TavilySearch({ apiKey: 'synthetic' }, h.fetcher));
  const toolResultHistory: Array<readonly { result?: string; feedback: { message: string } }[]> = [];
  const feedbacks: string[] = [];

  const onlineModel: AnswerModel = {
    async answer() { return { kind: 'unknown' }; },
    async act(_q, _ev, step, context): Promise<AgentAction> {
      if (context.toolResults) toolResultHistory.push(context.toolResults);
      if (context.feedback?.message) feedbacks.push(context.feedback.message);
      if (step === 1) {
        return { kind: 'tool-batch', actions: [{ kind: 'search', query: 's1' }, { kind: 'search', query: 's2' }, { kind: 'search', query: 's3' }] };
      }
      if (step === 2) return { kind: 'search', query: 's4' };
      if (step === 3) return { kind: 'search', query: 's5' };
      return { kind: 'unknown' };
    },
  };

  const onlineApp = new Assistant({ store, model: onlineModel, groups: new Set([group]), selfId: '42', supplement, transport: { async send() { return { kind: 'confirmed', messageId: 'm-2' }; } } });
  let offlineRemaining: number | undefined = 999;
  const offlineApp = new Assistant({
    store,
    groups: new Set([group]),
    selfId: '42',
    model: {
      async answer() { return { kind: 'unknown' }; },
      async act(_q, _ev, _step, context) { offlineRemaining = context.remainingPublicSearches; return { kind: 'unknown' }; },
    },
    transport: { async send() { return { kind: 'confirmed', messageId: 'm-3' }; } },
  });
  try {
    await onlineApp.handle({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, group_id: 101, message_id: 2, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '搜索多个问题' } }] });
    assert.equal(toolResultHistory[0]?.length, 3);
    assert.equal(toolResultHistory[0]?.[2]?.result, 'denied');
    assert.match(toolResultHistory[0]?.[2]?.feedback.message ?? '', /最多并行执行 2 条 public_search/u);
    assert.equal(h.dialedHosts.filter(host => host === 'api.tavily.com').length, 3);
    assert.match(feedbacks.at(-1) ?? '', /上限|预算|read_url/u);

    await offlineApp.handle({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, group_id: 101, message_id: 3, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '离线提问' } }] });
    assert.equal(offlineRemaining, undefined);
  } finally { store.close(); }
});

test('after 3 searches fill 12 excerpt slots with 15 candidates, truncated candidate #14 is still readable and full pages evict/replace excerpts', async () => {
  const store = new KnowledgeStore(':memory:');
  const group = groupScope('101');
  const extractCalls: string[] = [];
  const dial: HttpDial = (opts, callback) => {
    let bodyText = '';
    let destroyed = false;
    return {
      once: () => undefined,
      end: (body) => {
        bodyText = body ? new TextDecoder().decode(body) : '';
        if (opts.hostname === 'api.tavily.com' && opts.path === '/search') {
          const query = JSON.parse(bodyText).query as string;
          const results = Array.from({ length: 5 }, (_, idx) => ({
            url: `https://cand.example/${query}/${idx + 1}`,
            title: `${query} Result ${idx + 1}`,
            content: `Short excerpt ${query}-${idx + 1}.`,
          }));
          const payload = JSON.stringify({ results });
          queueMicrotask(() => callback({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: (async function* () { if (!destroyed) yield encoder.encode(payload); })(),
            destroy: () => { destroyed = true; },
          }));
          return;
        }
        if (opts.hostname === 'api.tavily.com' && opts.path === '/extract') {
          const urls = JSON.parse(bodyText).urls as string[];
          extractCalls.push(...urls);
          const payload = JSON.stringify({
            results: urls.map(url => ({ url, raw_content: `# Full Page\n\nComplete verified body for ${url}.` })),
          });
          queueMicrotask(() => callback({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: (async function* () { if (!destroyed) yield encoder.encode(payload); })(),
            destroy: () => { destroyed = true; },
          }));
          return;
        }
        queueMicrotask(() => callback({
          statusCode: 403,
          headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' },
          body: (async function* () { if (!destroyed) yield encoder.encode('blocked'); })(),
          destroy: () => { destroyed = true; },
        }));
      },
      destroy: () => { destroyed = true; },
    };
  };
  const fetcher = PublicHttpFetcher.forTesting(publicDns, dial);
  const supplement = new PublicSupplement(new TavilySearch({ apiKey: 'synthetic', extractFallback: true }, fetcher));
  const urlReader = new UrlReader(fetcher, (u, sig) => supplement.extractPage(u, sig));
  const feedbacks: string[] = [];
  const toolResultHistory: Array<readonly { result?: string; feedback: { message: string } }[]> = [];
  const sent: string[] = [];
  let seenAtStep4: readonly Evidence[] = [];

  const model: AnswerModel = {
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence: readonly Evidence[], step: number, context: AgentContext): Promise<AgentAction> {
      if (context.feedback?.message) feedbacks.push(context.feedback.message);
      if (context.toolResults) toolResultHistory.push(context.toolResults);
      if (step === 1) {
        return { kind: 'tool-batch', actions: [{ kind: 'search', query: 's1' }, { kind: 'search', query: 's2' }] };
      }
      if (step === 2) return { kind: 'search', query: 's3' };
      if (step === 3) {
        assert.equal(evidence.length, 12);
        return {
          kind: 'tool-batch',
          actions: [
            { kind: 'read-url', url: 'https://cand.example/s3/4' },
            { kind: 'read-url', url: 'https://cand.example/s1/1' },
          ],
        };
      }
      seenAtStep4 = evidence;
      const fullS3 = evidence.find(e => e.text.includes('Complete verified body for https://cand.example/s3/4'));
      const fullS1 = evidence.find(e => e.text.includes('Complete verified body for https://cand.example/s1/1'));
      assert.ok(fullS3 && fullS1);
      return { kind: 'answered', text: '已精读候选页正文并确认结果。', evidenceIds: [fullS3.id, fullS1.id] };
    },
  };

  const app = new Assistant({
    store,
    model,
    groups: new Set([group]),
    selfId: '42',
    supplement,
    urlReader,
    transport: { async send(_q, reply) { sent.push(reply); return { kind: 'confirmed', messageId: 'm-4' }; } },
  });
  try {
    const res = await app.handle({
      post_type: 'message',
      message_type: 'group',
      self_id: 42,
      user_id: 7,
      group_id: 101,
      message_id: 4,
      message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '多候选深读核验' } }],
    });
    assert.equal(res.kind, 'replied');
    const search3 = JSON.parse(feedbacks[1]!) as { remainingPublicSearches: number; hint: string };
    assert.equal(search3.remainingPublicSearches, 0);
    assert.match(search3.hint, /切勿仅凭搜索摘录就放弃并回答未知/u);
    assert.match(search3.hint, /还剩 6 次 read_url 额度/u);
    assert.equal(toolResultHistory[1]?.[0]?.result, 'evidence');
    assert.equal(toolResultHistory[1]?.[1]?.result, 'evidence');
    assert.deepEqual(extractCalls.sort(), ['https://cand.example/s1/1', 'https://cand.example/s3/4']);
    assert.ok(seenAtStep4.length <= 12);
    assert.equal(seenAtStep4.filter(e => e.url === 'https://cand.example/s1/1').length, 1);
    assert.equal(seenAtStep4.filter(e => e.url === 'https://cand.example/s3/4').length, 1);
    assert.ok(sent[0]?.includes('已精读候选页正文并确认结果'));
  } finally { store.close(); }
});

test('UrlReader rejects short disjoint HTML shells against seeded excerpts and falls back cleanly', async () => {
  const htmlByUrl = new Map<string, string>([
    ['https://example.org/social/chaoxi-post', "<html><head><title>Update Your Browser</title></head><body><main>You're using a browser that isn't supported. Please update your browser to continue.</main></body></html>"],
    ['https://example.com/juejin/chaoxi-2-4', '<html><head><title>加载中</title></head><body><main>Please wait...</main></body></html>'],
  ]);
  const dial: HttpDial = (opts, callback) => {
    let destroyed = false;
    const key = `https://${opts.hostname}${opts.path}`;
    const html = htmlByUrl.get(key) ?? '';
    return {
      once: () => undefined,
      end: () => {
        queueMicrotask(() => callback({
          statusCode: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: (async function* () { if (!destroyed) yield encoder.encode(html); })(),
          destroy: () => { destroyed = true; },
        }));
      },
      destroy: () => { destroyed = true; },
    };
  };
  const fetcher = PublicHttpFetcher.forTesting(publicDns, dial);

  // Without extractFallback: both shells return empty/no-readable-text
  const bareReader = new UrlReader(fetcher);
  bareReader.seedExcerpt('https://example.org/social/chaoxi-post', { title: 'Update Your Browser', text: '潮汐框架 2.4 发布讨论帖' });
  bareReader.seedExcerpt('https://example.com/juejin/chaoxi-2-4', { title: '潮汐框架 2.4 发布说明', text: '潮汐框架 2.4 支持流式连接复用，默认心跳间隔为 25 秒。' });
  assert.deepEqual(await bareReader.read('https://example.org/social/chaoxi-post'), { kind: 'empty', code: 'no-readable-text' });
  assert.deepEqual(await bareReader.read('https://example.com/juejin/chaoxi-2-4'), { kind: 'empty', code: 'no-readable-text' });

  // With extractFallback returning another shell: still rejected
  const shellFallbackCalls: string[] = [];
  const shellFallbackReader = new UrlReader(fetcher, async (url) => {
    shellFallbackCalls.push(url);
    return { url, title: '加载中', text: 'Still loading, please wait...' };
  });
  shellFallbackReader.seedExcerpt('https://example.com/juejin/chaoxi-2-4', { title: '潮汐框架 2.4 发布说明', text: '潮汐框架 2.4 支持流式连接复用，默认心跳间隔为 25 秒。' });
  assert.deepEqual(await shellFallbackReader.read('https://example.com/juejin/chaoxi-2-4'), { kind: 'empty', code: 'no-readable-text' });
  assert.deepEqual(shellFallbackCalls, ['https://example.com/juejin/chaoxi-2-4']);

  // With extractFallback returning real content matching the excerpt: recovered
  const recoveringReader = new UrlReader(fetcher, async (url) => ({
    url,
    title: '潮汐框架 2.4 发布说明',
    text: '潮汐框架 2.4 支持流式连接复用，默认心跳间隔为 25 秒，可通过 heartbeatInterval 调整。',
  }));
  recoveringReader.seedExcerpt('https://example.com/juejin/chaoxi-2-4', { title: '潮汐框架 2.4 发布说明', text: '潮汐框架 2.4 支持流式连接复用，默认心跳间隔为 25 秒。' });
  const recovered = await recoveringReader.read('https://example.com/juejin/chaoxi-2-4');
  assert.equal(recovered.kind, 'evidence');
  if (recovered.kind === 'evidence') assert.match(recovered.evidence.text, /25 秒/u);
});

test('Assistant preserves valid search excerpt when read_url hits unusable HTML shells or returns a thin disjoint page', async () => {
  const store = new KnowledgeStore(':memory:');
  const group = groupScope('101');
  const htmlByUrl = new Map<string, string>([
    ['https://example.org/social/chaoxi-post', "<html><head><title>Update Your Browser</title></head><body><main>You're using a browser that isn't supported. Please update your browser to continue.</main></body></html>"],
    ['https://example.com/juejin/chaoxi-2-4', '<html><head><title>加载中</title></head><body><main>Please wait...</main></body></html>'],
  ]);
  const dial: HttpDial = (opts, callback) => {
    let destroyed = false;
    return {
      once: () => undefined,
      end: () => {
        if (opts.hostname === 'api.tavily.com' && opts.path === '/search') {
          const payload = JSON.stringify({
            results: [
              { url: 'https://example.org/social/chaoxi-post', title: 'Update Your Browser', content: '潮汐框架 2.4 发布讨论帖' },
              { url: 'https://example.com/juejin/chaoxi-2-4', title: '潮汐框架 2.4 发布说明', content: '潮汐框架 2.4 支持流式连接复用，默认心跳间隔为 25 秒。' },
            ],
          });
          queueMicrotask(() => callback({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: (async function* () { if (!destroyed) yield encoder.encode(payload); })(),
            destroy: () => { destroyed = true; },
          }));
          return;
        }
        const html = htmlByUrl.get(`https://${opts.hostname}${opts.path}`) ?? '';
        queueMicrotask(() => callback({
          statusCode: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: (async function* () { if (!destroyed) yield encoder.encode(html); })(),
          destroy: () => { destroyed = true; },
        }));
      },
      destroy: () => { destroyed = true; },
    };
  };
  const fetcher = PublicHttpFetcher.forTesting(publicDns, dial);
  const supplement = new PublicSupplement(new TavilySearch({ apiKey: 'synthetic' }, fetcher));
  const urlReader = new UrlReader(fetcher);
  const sent: string[] = [];
  const toolResultHistory: Array<readonly { result?: string; feedback: { message: string } }[]> = [];
  let seenAtStep3: readonly Evidence[] = [];

  const model: AnswerModel = {
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence: readonly Evidence[], step: number, context: AgentContext): Promise<AgentAction> {
      if (context.toolResults) toolResultHistory.push(context.toolResults);
      if (step === 1) return { kind: 'search', query: '潮汐框架 2.4 心跳间隔' };
      if (step === 2) {
        return {
          kind: 'tool-batch',
          actions: [
            { kind: 'read-url', url: 'https://example.org/social/chaoxi-post' },
            { kind: 'read-url', url: 'https://example.com/juejin/chaoxi-2-4' },
          ],
        };
      }
      seenAtStep3 = evidence;
      const excerpt = evidence.find(item => item.url === 'https://example.com/juejin/chaoxi-2-4');
      assert.ok(excerpt);
      assert.match(excerpt.text, /25 秒/u);
      return { kind: 'answered', text: '根据搜索摘录，潮汐框架 2.4 的默认心跳间隔为 25秒。', evidenceIds: [excerpt.id] };
    },
  };

  // Second check: custom urlReader returning a shorter disjoint page must not evict the richer excerpt
  const thinSent: string[] = [];
  let thinEvidenceAtStep3: readonly Evidence[] = [];
  const thinModel: AnswerModel = {
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence: readonly Evidence[], step: number): Promise<AgentAction> {
      if (step === 1) return { kind: 'search', query: '潮汐框架 2.4 心跳间隔' };
      if (step === 2) return { kind: 'read-url', url: 'https://example.com/juejin/chaoxi-2-4' };
      thinEvidenceAtStep3 = evidence;
      const excerpt = evidence.find(item => item.url === 'https://example.com/juejin/chaoxi-2-4' && item.text.includes('25 秒'));
      assert.ok(excerpt);
      return { kind: 'answered', text: '默认心跳间隔为 25秒。', evidenceIds: [excerpt.id] };
    },
  };
  const thinUrlReader = {
    async read(url: string) {
      return {
        kind: 'evidence' as const,
        requestedUrl: url,
        finalUrl: url,
        offset: 0,
        truncated: false,
        textLength: 14,
        evidence: {
          id: 'url-thin-shell',
          title: '加载中',
          locator: '网页正文 [0:14]',
          text: 'Please wait...',
          kind: 'web' as const,
          url,
        },
      };
    },
  };

  const app = new Assistant({
    store,
    model,
    groups: new Set([group]),
    selfId: '42',
    supplement,
    urlReader,
    transport: { async send(_q, reply) { sent.push(reply); return { kind: 'confirmed', messageId: 'm-5' }; } },
  });
  const thinApp = new Assistant({
    store,
    model: thinModel,
    groups: new Set([group]),
    selfId: '42',
    supplement,
    urlReader: thinUrlReader,
    transport: { async send(_q, reply) { thinSent.push(reply); return { kind: 'confirmed', messageId: 'm-6' }; } },
  });
  try {
    const res = await app.handle({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, group_id: 101, message_id: 5, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '查一下潮汐框架 2.4 心跳间隔' } }] });
    assert.equal(res.kind, 'replied');
    assert.equal(toolResultHistory[0]?.[0]?.result, 'empty');
    assert.equal(toolResultHistory[0]?.[1]?.result, 'empty');
    assert.match(toolResultHistory[0]?.[1]?.feedback.message ?? '', /搜索摘录仍保留在 evidence 中/u);
    assert.equal(seenAtStep3.some(item => /Please wait|Update Your Browser/iu.test(item.text)), false);
    assert.match(sent[0] ?? '', /25秒/u);

    const thinRes = await thinApp.handle({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, group_id: 101, message_id: 6, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '查一下潮汐框架 2.4 心跳间隔' } }] });
    assert.equal(thinRes.kind, 'replied');
    assert.ok(thinEvidenceAtStep3.some(item => item.url === 'https://example.com/juejin/chaoxi-2-4' && item.text.includes('25 秒')));
    assert.match(thinSent[0] ?? '', /25秒/u);
  } finally { store.close(); }
});
