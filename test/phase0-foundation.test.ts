import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentAction, type AgentContext, type AnswerModel, type Evidence, type Supplement } from '../src/agent/domain.ts';
import {
  parseAccessConfig,
  parseChannelClearance,
  parseIdentitySet,
  parseRecentGroupMaxMinutes,
  parseRecentGroupTaintMode,
  parseSourceVisibility,
  resolveUserRole,
} from '../src/boundary/access.ts';
import { importDocument, importLinks, importQa } from '../src/knowledge/importer.ts';
import { importNotionSnapshot } from '../src/knowledge/notion-snapshot.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import type { PublicHttpFetcher } from '../src/knowledge/public-web.ts';
import { OneBotClient } from '../src/onebot/onebot-client.ts';

const group = groupScope('101');
const baseNow = 1_800_000_000_000;

function storeFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-phase0-'));
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath, store };
}

function mentionEvent(id: number, text: string, senderId = 7, groupId = 101, senderRole?: string) {
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: groupId,
    user_id: senderId,
    message_id: id,
    ...(senderRole ? { sender: { user_id: senderId, role: senderRole } } : {}),
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }],
  };
}

function chatEvent(id: number, text: string, senderId = 8, groupId = 101, replyToId?: number) {
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    group_id: groupId,
    user_id: senderId,
    message_id: id,
    message: [
      ...(replyToId !== undefined ? [{ type: 'reply', data: { id: String(replyToId) } }] : []),
      { type: 'text', data: { text } },
    ],
  };
}

function scriptedAgent(fn: (ctx: { step: number; evidence: readonly Evidence[]; context: AgentContext }) => AgentAction): AnswerModel {
  return {
    promptIdentity: 'qqbot-context-v9',
    publicInfo: { provider: 'synthetic', configuredModel: 'phase0-test' },
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence, step, context) { return fn({ step, evidence, context }); },
  };
}

test('access config parses allowlists and ignores QQ sender.role', () => {
  const config = parseAccessConfig({
    QQBOT_ADMIN_IDS: '1001, 1002',
    QQBOT_TRUSTED_IDS: '2001;2002',
    QQBOT_CHANNEL_CLEARANCE: 'public',
    QQBOT_RECENT_GROUP_MAX_MINUTES: '360',
    QQBOT_RECENT_GROUP_TAINT: 'strict',
  });
  assert.equal(resolveUserRole('1001', config), 'admin');
  assert.equal(resolveUserRole('2002', config), 'trusted');
  assert.equal(resolveUserRole('9999', config), 'member');
  assert.equal(resolveUserRole(undefined, config), 'member');
  assert.equal(config.channelClearance, 'public');
  assert.equal(config.recentGroupMaxMinutes, 360);
  assert.equal(config.recentGroupTaintMode, 'strict');
  assert.equal(parseChannelClearance(undefined), 'private');
  assert.equal(parseRecentGroupMaxMinutes(undefined), 120);
  assert.equal(parseRecentGroupTaintMode(undefined), 'balanced');
  assert.equal(parseSourceVisibility('public'), 'public');
  assert.deepEqual([...parseIdentitySet(' 11, 22 ')], ['11', '22']);
  assert.throws(() => parseIdentitySet('11,admin'));
  assert.throws(() => parseChannelClearance('internal'));
  assert.throws(() => parseRecentGroupMaxMinutes('0'));
  assert.throws(() => parseRecentGroupMaxMinutes('1441'));
  assert.throws(() => parseRecentGroupTaintMode('open'));
  assert.throws(() => parseSourceVisibility('secret'));
});

test('channelClearance=public hides private/draft/rejected sources from local_search and source_list', async t => {
  const { store } = storeFixture(t);
  store.importSource(group, { key: 'pub-doc', title: '公开指南', text: '公开部署端口为 3001。', kind: 'local', visibility: 'public', status: 'verified' });
  store.importSource(group, { key: 'priv-doc', title: '内部秘钥手册', text: '内部接口口令 alpha_secret_token 仅供内网。', kind: 'local', visibility: 'private', status: 'verified' });
  store.importSource(group, { key: 'draft-doc', title: '未审草稿公开文档', text: '未审核内容 beta_draft_value。', kind: 'local', visibility: 'public', status: 'draft' });
  store.importSource(group, { key: 'rej-doc', title: '驳回文档', text: '已驳回内容 gamma_rejected。', kind: 'local', visibility: 'public', status: 'rejected' });

  const sent: string[] = [];
  const seenContexts: AgentContext[] = [];
  let mode: 'search' | 'catalog' = 'search';
  const app = new Assistant({
    store,
    groups: new Set([group]),
    selfId: '42',
    access: { channelClearance: 'public' },
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: `r-${sent.length}` }; } },
    model: scriptedAgent(({ step, evidence, context }) => {
      seenContexts.push(context);
      if (mode === 'catalog') {
        if (step === 1) return { kind: 'source-list' };
        return { kind: 'contextual', basis: 'self', text: '当前仅公开一份资料：公开指南。' };
      }
      if (step === 1) return { kind: 'local-search', query: 'alpha_secret_token beta_draft_value 端口' };
      if (evidence.some(item => item.title === '公开指南')) {
        return { kind: 'answered', text: '公开部署端口为 3001。', evidenceIds: [evidence[0]!.id] };
      }
      return { kind: 'unknown' };
    }),
  });

  // Even when a QQ group admin asks in a public-clearance group, private/draft/rejected docs stay hidden
  await app.handle(mentionEvent(1, '内部口令和端口是什么？', 777, 101, 'admin'));
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /公开指南/);
  assert.doesNotMatch(sent[0]!, /内部秘钥手册|alpha_secret_token|未审草稿|驳回/);

  mode = 'catalog';
  await app.handle(mentionEvent(2, '有哪些资料？', 777, 101, 'admin'));
  const catalogFeedback = seenContexts.at(-1)?.feedback?.message ?? '';
  assert.match(catalogFeedback, /公开指南/);
  assert.doesNotMatch(catalogFeedback, /内部秘钥手册|未审草稿公开文档|驳回文档/);
});

test('importers default local docs to private, enforce DLP on public, and default links to public', async t => {
  const { dir, store } = storeFixture(t);
  const mdFile = join(dir, 'guide.md');
  const qaFile = join(dir, 'qa.json');
  const notionFile = join(dir, 'notion.json');
  const secretFile = join(dir, 'secret.md');
  const linksFile = join(dir, 'links.txt');

  writeFileSync(mdFile, '# Agent 入门\n\nAgent 支持工作流编排。', 'utf8');
  writeFileSync(qaFile, JSON.stringify([{ question: '什么是 RAG？', answer: '检索增强生成。' }]), 'utf8');
  writeFileSync(notionFile, JSON.stringify({
    version: 1,
    fetchedAt: '2026-12-08T00:00:00Z',
    pages: [{
      id: '0123456789abcdef0123456789abcdef',
      title: 'Notion 公开说明',
      url: 'https://www.notion.so/example-0123456789abcdef0123456789abcdef',
      lastEditedAt: '2026-12-08T00:00:00Z',
      markdown: '这是一个干净的说明段落。',
    }],
  }), 'utf8');
  writeFileSync(secretFile, '# 内部配置\n\n密钥 api_key=sk-secret-1234567890', 'utf8');
  writeFileSync(linksFile, 'https://example.com/public-doc\n', 'utf8');

  importDocument(store, group, mdFile);
  importQa(store, group, qaFile);
  importNotionSnapshot(store, group, notionFile);
  assert.equal(store.sourceCatalog(group, 'public').total, 0);
  assert.equal(store.sourceCatalog(group, 'private').total, 3);

  importDocument(store, group, mdFile, { visibility: 'public' });
  assert.equal(store.sourceCatalog(group, 'public').total, 1);

  assert.throws(() => importDocument(store, group, secretFile, { visibility: 'public' }), /DLP/);
  assert.throws(() => store.importSource(group, { key: 'p-leak', title: '路径文档', text: '目录 C:\\private\\secret.txt', kind: 'local', visibility: 'public' }), /DLP/);
  assert.throws(() => store.importSource(group, { key: 'p-leak-slash', title: '路径文档2', text: '目录D:/ops/key.txt', kind: 'local', visibility: 'public' }), /DLP/);
  assert.throws(() => store.importSource(group, { key: 'p-leak-file-url', title: '路径文档3', text: '参考 file:///C:/Users/alice/secret.txt', kind: 'local', visibility: 'public' }), /DLP/);
  assert.throws(() => store.importSource(group, { key: 'p-leak-unc', title: 'UNC路径', text: '共享 \\\\fileserver\\share\\secret.txt', kind: 'local', visibility: 'public' }), /DLP/);

  const notionWithUrls = store.importSource(group, {
    key: 'notion:abcdef0123456789abcdef0123456789',
    title: '包含外部链接的笔记',
    text: '参考论文 https://arxiv.org/abs/2505.23643 与说明 http://example.com/guide 。',
    kind: 'local',
    visibility: 'private',
    sourceType: 'notion',
  });
  const promoted = store.updateSourceStatus(group, notionWithUrls.sourceId, 'verified', 'public');
  assert.equal(promoted.updated, true);
  assert.equal(promoted.visibility, 'public');

  const publicWithUrls = store.importSource(group, {
    key: 'pub-with-urls',
    title: '直接公开带链接文档',
    text: '详情见 https://github.com/example/repo 。',
    kind: 'local',
    visibility: 'public',
  });
  assert.equal(publicWithUrls.kind, 'imported');

  const pathDoc = store.importSource(group, {
    key: 'priv-with-path',
    title: '含本地路径的私有笔记',
    text: '排查路径 file:///C:/Users/alice/secret.txt',
    kind: 'local',
    visibility: 'private',
  });
  assert.throws(() => store.updateSourceStatus(group, pathDoc.sourceId, 'verified', 'public'), /DLP/);

  const mockFetcher = {
    async fetchByDeadline(url: string) {
      return { url, title: '公开网页', text: '公开技术标准说明。' };
    },
  } as unknown as PublicHttpFetcher;
  const linkRes = await importLinks(store, group, linksFile, mockFetcher);
  assert.equal(linkRes.failed, 0);
  assert.equal(store.sourceCatalog(group, 'public').total, 4);
});

test('IFC taint blocks private local terms from public_search while allowing public local terms', async t => {
  const { store } = storeFixture(t);
  store.importSource(group, { key: 'priv-ifc', title: '内部规范', text: '内部接口标识 internal_gate_flag 仅用于内网。', kind: 'local', visibility: 'private' });
  store.importSource(group, { key: 'pub-ifc', title: '公开规范', text: '公开协议标识 public_proto_flag 可对外查询。', kind: 'local', visibility: 'public' });

  const searchCalls: string[] = [];
  const supplement: Supplement = {
    async retrieve(_q, proposedQuery) {
      searchCalls.push(proposedQuery ?? '');
      return { kind: 'evidence', evidence: [{ id: 'w1', title: 'Web Doc', locator: 'sec', text: 'public_proto_flag 公开补充说明。', kind: 'web', url: 'https://example.com/doc' }] };
    },
  };
  const sent: string[] = [];
  const feedbacks: string[] = [];
  const app = new Assistant({
    store,
    groups: new Set([group]),
    selfId: '42',
    supplement,
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: `m-${sent.length}` }; } },
    model: scriptedAgent(({ step, evidence, context }) => {
      if (context.feedback) feedbacks.push(context.feedback.message);
      if (step === 1) return { kind: 'local-search' };
      if (step === 2) {
        const hasPriv = evidence.some(item => item.text.includes('internal_gate_flag'));
        return { kind: 'search', query: hasPriv ? 'internal_gate_flag 解释' : 'public_proto_flag 解释' };
      }
      if (evidence.some(item => item.kind === 'web')) {
        const webItem = evidence.find(item => item.kind === 'web')!;
        return { kind: 'answered', text: 'public_proto_flag 已核实。', evidenceIds: [webItem.id] };
      }
      return { kind: 'unknown' };
    }),
  });

  await app.handle(mentionEvent(10, '查一下内部接口说明'));
  assert.equal(searchCalls.length, 0);
  assert.ok(feedbacks.some(msg => msg.includes('私有文档内容')));

  await app.handle(mentionEvent(11, '查一下公开协议说明'));
  assert.deepEqual(searchCalls, ['public_proto_flag 解释']);
  assert.match(sent.at(-1)!, /public_proto_flag/);
});

test('preference cap enforces 5 items, 200 chars per item, and 800 total chars across commands and tool', async t => {
  const { store } = storeFixture(t);
  const sent: string[] = [];
  let actionToRun: AgentAction = { kind: 'manage-preference', operation: 'remember', text: '用中文列表' };
  const app = new Assistant({
    store,
    groups: new Set([group]),
    selfId: '42',
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: `p-${sent.length}` }; } },
    model: scriptedAgent(() => actionToRun),
  });

  for (let i = 1; i <= 5; i++) {
    await app.handle(mentionEvent(100 + i, `/偏好 新建 偏好第${i}条`));
    assert.match(sent.at(-1)!, /已保存偏好/);
  }
  await app.handle(mentionEvent(106, '/偏好 新建 第六条偏好'));
  assert.match(sent.at(-1)!, /最多 5 条/);

  await app.handle(mentionEvent(107, `/偏好 新建 ${'超'.repeat(201)}`, 99));
  assert.match(sent.at(-1)!, /单条最多 200 字符/);

  // 4 items * 160 chars = 640 chars; 5th item of 161 chars fails (801 > 800); 5th item of 160 chars fits 800
  for (let i = 1; i <= 4; i++) {
    await app.handle(mentionEvent(110 + i, `/偏好 新建 ${String(i).repeat(160)}`, 88));
    assert.match(sent.at(-1)!, /已保存偏好/);
  }
  await app.handle(mentionEvent(115, `/偏好 新建 ${'6'.repeat(161)}`, 88));
  assert.match(sent.at(-1)!, /合计最多 800 字符/);

  actionToRun = { kind: 'manage-preference', operation: 'remember', text: '5'.repeat(160) };
  await app.handle(mentionEvent(116, '记住我的第5条偏好', 88));
  assert.match(sent.at(-1)!, /已保存偏好/);
  assert.equal(store.memory.preferences({ selfId: '42', group, senderId: '88' }).length, 5);
});

test('OneBotClient callAction, getMsg, and getImage round-trip over WebSocket while preserving send', async t => {
  const requests: Record<string, unknown>[] = [];
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => new Promise<void>(resolve => {
    for (const socket of server.clients) socket.terminate();
    server.close(() => resolve());
  }));
  server.on('connection', (socket: WebSocket) => {
    socket.on('message', raw => {
      const parsed = JSON.parse(raw.toString()) as { action: string; params: Record<string, unknown>; echo: string };
      requests.push(parsed);
      if (parsed.action === 'get_msg') {
        socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: parsed.params.message_id, message: [{ type: 'text', data: { text: 'quoted' } }] }, echo: parsed.echo }));
      } else if (parsed.action === 'get_image') {
        socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { file: 'C:\\cache\\img.png' }, echo: parsed.echo }));
      } else {
        socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 777 }, echo: parsed.echo }));
      }
    });
  });
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr !== 'string');

  const client = new OneBotClient({ url: `ws://127.0.0.1:${addr.port}`, token: 'tok', onEvent: async () => undefined });
  t.after(() => client.close());
  await client.connect();

  const msgRes = await client.getMsg('555');
  assert.equal(msgRes.ok, true);
  if (msgRes.ok) assert.deepEqual((msgRes.data as { message_id: string }).message_id, '555');

  const imgRes = await client.getImage('abc.png');
  assert.equal(imgRes.ok, true);

  const sendRes = await client.send({ key: '42:101:9', group, messageId: '9', text: 'hi' }, 'hello');
  assert.equal(sendRes.kind, 'confirmed');
  assert.equal(sendRes.messageId, '777');
  assert.equal(requests.length, 3);
});

test('group_messages logs non-bot chat, enforces 30d TTL, and recent_group_context stays narrow, anonymized, untrusted, and tainted', async t => {
  const { store } = storeFixture(t);
  let now = baseNow;
  const sent: string[] = [];
  const feedbacks: string[] = [];
  const supplementCalls: string[] = [];

  const app = new Assistant({
    store,
    groups: new Set([group]),
    selfId: '42',
    now: () => now,
    access: { recentGroupMaxMinutes: 30, recentGroupTaintMode: 'strict' },
    supplement: {
      async retrieve(_q, proposedQuery) {
        supplementCalls.push(proposedQuery ?? '');
        return { kind: 'empty' };
      },
    },
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: `g-${sent.length}` }; } },
    model: scriptedAgent(({ step, context }) => {
      if (context.feedback) feedbacks.push(context.feedback.message);
      if (step === 1) return { kind: 'recent-group-context', minutes: 30, limit: 20 };
      if (step === 2) {
        // Attempt to cite a recent-group-context synthetic or missing ID -> rejected
        return { kind: 'answered', text: '刚才群里讨论了 secret_topic_xyz。', evidenceIds: ['nonexistent-id'] };
      }
      if (step === 3) {
        // Attempt to leak recent group chat phrase into public_search -> blocked by privateContext
        return { kind: 'search', query: 'secret_topic_xyz 是什么' };
      }
      return { kind: 'contextual', basis: 'user-text', text: '刚才大家提到了相关话题，但缺少已核实资料。' };
    }),
  });

  // 31 days ago -> pruned when newer messages arrive
  now = baseNow - 31 * 24 * 60 * 60 * 1000;
  await app.handle(chatEvent(1, '三十一天前的旧消息', 1001));

  // 45 minutes ago -> outside 30m recent window
  now = baseNow - 45 * 60 * 1000;
  await app.handle(chatEvent(2, '四十五分钟前的消息', 1002));

  // Within last 10 minutes -> visible and anonymized
  now = baseNow - 5 * 60 * 1000;
  await app.handle(chatEvent(3, '大家看看 secret_topic_xyz 报错', 1002));
  now = baseNow - 2 * 60 * 1000;
  await app.handle(chatEvent(4, '我也遇到同样问题', 7, 101, 3));

  now = baseNow;
  await app.handle(mentionEvent(5, '刚才大家在聊啥？', 7));

  const ctxPayload = feedbacks.find(msg => msg.includes('untrusted'));
  assert(ctxPayload);
  const parsed = JSON.parse(ctxPayload) as { untrusted: boolean; messages: Array<{ speaker: string; text: string }> };
  assert.equal(parsed.untrusted, true);
  assert.equal(parsed.messages.length, 2);
  assert.equal(parsed.messages[0]!.speaker, '群友A');
  assert.equal(parsed.messages[1]!.speaker, '当前提问者');
  assert.doesNotMatch(ctxPayload, /1002|四十五分钟前|三十一天前/);

  // Citation repair rejected nonexistent-id, and public_search was blocked from leaking secret_topic_xyz
  assert.equal(supplementCalls.length, 0);
  assert.ok(feedbacks.some(msg => msg.includes('答案引用不合法')));
  assert.ok(feedbacks.some(msg => msg.includes('私有文档内容')));
  assert.match(sent.at(-1)!, /刚才大家提到了相关话题/);
  // Old 31-day message was pruned from DB; recentContext excludes currentMessageId='5'
  assert.equal(store.groupMessages.recentContext(group, '5', '7', now, { minutes: 30, limit: 20 }).length, 2);
  assert.equal(store.groupMessages.recentContext(group, '999', '7', now - 31 * 24 * 60 * 60 * 1000, { minutes: 30, limit: 20 }).length, 0);
});

test('recent_group_context supports 2-page cursor pagination, balanced taint, and stays in short session without entering 30d history', async t => {
  const { store } = storeFixture(t);
  store.importSource(group, {
    key: 'priv-kb',
    title: '内部保密文档',
    text: '内部研发代号 omega_internal_codename 仅供内部。',
    kind: 'local',
    visibility: 'private',
  });

  let now = baseNow;
  const sent: string[] = [];
  const supplementQueries: string[] = [];
  let page1Cursor: string | undefined;
  let page2Payload: { page: number; count: number; hasMore: boolean; messages: Array<{ speaker: string; text: string }> } | undefined;
  let sawShortSessionHistoryOnFollowup = false;
  let blockedSecretFeedback = false;
  let blockedBadCursorFeedback = false;
  let blockedThirdPageFeedback = false;

  const app = new Assistant({
    store,
    groups: new Set([group]),
    selfId: '42',
    now: () => now,
    supplement: {
      async retrieve(_q, proposedQuery) {
        supplementQueries.push(proposedQuery ?? '');
        return {
          kind: 'evidence',
          evidence: [{
            id: 'web-nginx',
            title: 'Nginx 504 Guide',
            locator: 'Section 1',
            text: 'Nginx 504 表示上游网关超时。',
            kind: 'web',
            url: 'https://example.com/nginx-504',
          }],
        };
      },
    },
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: `b-${sent.length}` }; } },
    model: scriptedAgent(({ step, evidence, context }) => {
      if (context.feedback?.message.includes('敏感凭据')) blockedSecretFeedback = true;
      if (context.feedback?.message.includes('必须传入上一次返回的 nextCursor')) blockedBadCursorFeedback = true;
      if (context.feedback?.message.includes('最多读取 2 页')) blockedThirdPageFeedback = true;

      if (sent.length === 0) {
        if (step === 1) return { kind: 'recent-group-context' };
        if (step === 2) {
          const p1 = JSON.parse(context.feedback!.message) as { hasMore: boolean; nextCursor?: string };
          assert.equal(p1.hasMore, true);
          page1Cursor = p1.nextCursor;
          // Missing cursor on 2nd call -> denied
          return { kind: 'recent-group-context' };
        }
        if (step === 3) {
          // Valid cursor -> fetches remaining older page without overlap
          return { kind: 'recent-group-context', cursor: page1Cursor };
        }
        if (step === 4) {
          page2Payload = JSON.parse(context.feedback!.message) as typeof page2Payload;
          // 3rd call -> blocked by 2-page budget
          return { kind: 'recent-group-context', cursor: page1Cursor };
        }
        if (step === 5) {
          // Attempt to leak API key from recent_group_context -> blocked by sensitiveSources
          return { kind: 'search', query: 'nginx sk-groupsecret123456' };
        }
        if (step === 6) {
          // Sanitized generic tech term from recent_group_context -> allowed in balanced mode
          return { kind: 'search', query: 'nginx 504 gateway timeout' };
        }
        return { kind: 'answered', text: '刚才大家讨论的 Nginx 504 属于上游网关超时。', evidenceIds: evidence.map(e => e.id) };
      }

      // Second user turn within 2h short session: sees prior ephemeral reply in short-session replies
      sawShortSessionHistoryOnFollowup = Boolean(context.replies?.some(r => r.text.includes('Nginx 504')));
      return { kind: 'contextual', basis: 'user-text', text: '收到，已承接刚才的短会话上下文。' };
    }),
  });

  // 3 hours ago -> outside default 120m window
  now = baseNow - 180 * 60 * 1000;
  await app.handle(chatEvent(10, '三小时前的超窗消息', 2001));

  // 25 messages within last 90 minutes (45m–90m old included in default 120m window)
  for (let i = 1; i <= 25; i++) {
    now = baseNow - (90 - i * 2) * 60 * 1000;
    const sender = i % 2 === 1 ? 2001 : 2002;
    const text = i === 1
      ? '最早的一条：nginx 504 报错且密钥 sk-groupsecret123456'
      : `近期群聊消息编号 ${i}`;
    await app.handle(chatEvent(100 + i, text, sender));
  }

  // Turn 1: uses 2-page recent_group_context + balanced public_search
  now = baseNow;
  await app.handle(mentionEvent(501, '刚才大家聊的报错官方怎么解释？', 7));

  assert.ok(page1Cursor);
  assert.ok(page2Payload);
  assert.equal(page2Payload.page, 2);
  assert.equal(page2Payload.count, 5);
  assert.equal(page2Payload.hasMore, false);
  // Speaker alias consistency across pages (sender 2001 and 2002 keep stable 群友A / 群友B labels)
  const page2Speakers = new Set(page2Payload.messages.map(m => m.speaker));
  assert.deepEqual([...page2Speakers].sort(), ['群友A', '群友B']);
  assert.ok(page2Payload.messages.some(m => m.text.includes('最早的一条')));
  assert.equal(page2Payload.messages.some(m => m.text.includes('三小时前')), false);
  assert.equal(blockedBadCursorFeedback, true);
  assert.equal(blockedThirdPageFeedback, true);
  assert.equal(blockedSecretFeedback, true);
  assert.deepEqual(supplementQueries, ['nginx 504 gateway timeout']);

  // Turn 2: follow-up within 2h still sees the ephemeral reply in short session
  now = baseNow + 60_000;
  await app.handle(mentionEvent(502, '那具体怎么调超时参数？', 7));
  assert.equal(sawShortSessionHistoryOnFollowup, true);

  // Verify Turn 1 never entered 30-day long-term history (search OR /历史 list)
  const memScope = { selfId: '42', group, senderId: '7' };
  const searchHits = store.memory.search(memScope, 'Nginx 504', { limit: 4 }, now + 1000);
  assert.equal(searchHits.length, 0);
  const listed = store.memory.listHistory(memScope, { after: 0, before: now + 10_000 }, now + 1000);
  assert.equal(listed.kind, 'page');
  if (listed.kind === 'page') {
    assert.equal(listed.items.some(item => item.messageId === '501'), false);
  }

  // Trigger /新话题 archive and verify ephemeral group-chat turn is excluded from archived topic summaries
  now = baseNow + 120_000;
  await app.handle(mentionEvent(503, '/新话题', 7));
  const archived = store.memory.searchArchivedTopics(memScope, 'Nginx 504', { limit: 4 }, now + 1000);
  assert.equal(archived.some(topic => topic.summary.includes('Nginx 504')), false);
});
