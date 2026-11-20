import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import type { NotionSnapshot, NotionSnapshotPage } from '../src/knowledge/notion-snapshot.ts';

const PAGE_ID = '0123456789abcdef0123456789abcdef';
const OTHER_ID = 'fedcba9876543210fedcba9876543210';
const DASHED_ID = `${PAGE_ID.slice(0, 8)}-${PAGE_ID.slice(8, 12)}-${PAGE_ID.slice(12, 16)}-${PAGE_ID.slice(16, 20)}-${PAGE_ID.slice(20)}`;
const GROUP = '101';
let nextMessageId = 1;

function cli(args: string[]) {
  const env = { ...process.env };
  for (const key of ['COMMANDCODE_API_KEY', 'TAVILY_API_KEY', 'ONEBOT_WS_URL', 'ONEBOT_TOKEN']) delete env[key];
  return spawnSync(process.execPath, ['src/cli.ts', ...args], { encoding: 'utf8', timeout: 20000, env });
}

function page(overrides: Partial<NotionSnapshotPage> = {}): NotionSnapshotPage {
  return {
    id: PAGE_ID,
    title: 'Agent memory 说明',
    url: `https://app.notion.com/p/${PAGE_ID}`,
    lastEditedAt: '2024-05-01T10:00:00.000Z',
    markdown: '## 长期记忆\n\n长期记忆保存跨会话信息。',
    ...overrides,
  };
}

function snapshot(pages: NotionSnapshotPage[], fetchedAt = '2024-05-02T00:00:00.000Z'): NotionSnapshot {
  return { version: 1, fetchedAt, pages };
}

function writeSnapshot(directory: string, name: string, value: NotionSnapshot): string {
  const filename = join(directory, name);
  writeFileSync(filename, JSON.stringify(value));
  return filename;
}

function importSnapshot(directory: string, database: string, name: string, value: NotionSnapshot) {
  return cli(['import-notion', '--db', database, '--group', GROUP, writeSnapshot(directory, name, value)]);
}

function replay(directory: string, database: string, group: string, question: string) {
  const messageId = nextMessageId++;
  const filename = join(directory, `event-${messageId}.json`);
  writeFileSync(filename, JSON.stringify({
    post_type: 'message', message_type: 'group', self_id: 42, group_id: Number(group), user_id: 7, message_id: messageId,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: question } }],
  }));
  const result = cli(['replay', '--db', database, '--group', group, '--self', '42', '--event', filename, '--demo']);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as { kind: string; text: string };
}

test('Notion import is stable across filenames and capture times without provider configuration', () => {
  const directory = mkdtempSync(join(tmpdir(), 'notion-import-'));
  const database = join(directory, 'knowledge.sqlite');
  try {
    const first = importSnapshot(directory, database, 'first.json', snapshot([page({ markdown: '## 长期记忆\n\nstable-import-token 保存跨会话信息。' })]));
    assert.equal(first.status, 0, first.stderr);
    const imported = JSON.parse(first.stdout);
    assert.equal(imported.failed, 0);
    assert.equal(imported.pages.length, 1);
    assert.equal(imported.pages[0].pageId, PAGE_ID);
    assert.equal(imported.pages[0].kind, 'imported');
    assert.match(imported.pages[0].sourceId, /^[0-9a-f]{24}$/);

    const second = importSnapshot(directory, database, 'second.json', snapshot([page({
      url: `https://www.notion.so/Team/Agent-memory-${DASHED_ID}`,
      markdown: '## 长期记忆\n\nstable-import-token 保存跨会话信息。',
    })], '2035-01-01T00:00:00.000Z'));
    assert.equal(second.status, 0, second.stderr);
    const repeated = JSON.parse(second.stdout);
    assert.equal(repeated.failed, 0);
    assert.equal(repeated.pages[0].kind, 'unchanged');
    assert.equal(repeated.pages[0].sourceId, imported.pages[0].sourceId);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('a changed Notion body replaces old chunks', () => {
  const directory = mkdtempSync(join(tmpdir(), 'notion-update-'));
  const database = join(directory, 'knowledge.sqlite');
  try {
    const first = importSnapshot(directory, database, 'old.json', snapshot([page({ markdown: '## 变更\n\nlegacy-alpha-token 旧内容。' })]));
    assert.equal(first.status, 0, first.stderr);
    const sourceId = JSON.parse(first.stdout).pages[0].sourceId;

    const second = importSnapshot(directory, database, 'new.json', snapshot([page({ markdown: '## 变更\n\ncurrent-beta-token 新内容。' })]));
    assert.equal(second.status, 0, second.stderr);
    const updated = JSON.parse(second.stdout);
    assert.equal(updated.pages[0].kind, 'updated');
    assert.equal(updated.pages[0].sourceId, sourceId);

    const oldAnswer = replay(directory, database, GROUP, 'legacy-alpha-token');
    assert.equal(oldAnswer.kind, 'replied');
    assert.match(oldAnswer.text, /现有证据不足.*legacy-alpha-token.*无法确认/);
    assert.doesNotMatch(oldAnswer.text, /旧内容|来源/);
    const store = new KnowledgeStore(database);
    try { assert.equal(store.retrieve(groupScope(GROUP), 'legacy-alpha-token').length, 0); }
    finally { store.close(); }

    const newAnswer = replay(directory, database, GROUP, 'current-beta-token');
    assert.match(newAnswer.text, /current-beta-token/);
    assert(!newAnswer.text.includes('legacy-alpha-token'));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('the canonical Notion URL reaches a replay --demo citation', () => {
  const directory = mkdtempSync(join(tmpdir(), 'notion-citation-'));
  const database = join(directory, 'knowledge.sqlite');
  try {
    const imported = importSnapshot(directory, database, 'alias.json', snapshot([page({
      url: `https://www.notion.so/Team/Agent-memory-${DASHED_ID}`,
      markdown: '## 引用\n\ncitation-source-token 内容。',
    })]));
    assert.equal(imported.status, 0, imported.stderr);

    const answer = replay(directory, database, GROUP, 'citation-source-token');
    assert.match(answer.text, /来源/);
    assert(answer.text.includes(`https://app.notion.com/p/${PAGE_ID}`));
    assert(!answer.text.includes('www.notion.so'));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('a Notion page imported for one group is not retrievable by another group', () => {
  const directory = mkdtempSync(join(tmpdir(), 'notion-group-'));
  const database = join(directory, 'knowledge.sqlite');
  try {
    const imported = importSnapshot(directory, database, 'private.json', snapshot([page({ markdown: '## 私有\n\ngroup-isolation-token 内容。' })]));
    assert.equal(imported.status, 0, imported.stderr);

    const answer = replay(directory, database, '102', 'group-isolation-token');
    assert.match(answer.text, /现有证据不足.*group-isolation-token.*无法确认/);
    assert.doesNotMatch(answer.text, /来源|内容。/);
    const store = new KnowledgeStore(database);
    try {
      assert(store.retrieve(groupScope(GROUP), 'group-isolation-token').length > 0);
      assert.equal(store.retrieve(groupScope('102'), 'group-isolation-token').length, 0);
    } finally { store.close(); }
    assert(!answer.text.includes(`https://app.notion.com/p/${PAGE_ID}`));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('an invalid second page prevents the valid first page from being imported', () => {
  const directory = mkdtempSync(join(tmpdir(), 'notion-atomic-'));
  const database = join(directory, 'knowledge.sqlite');
  const store = new KnowledgeStore(database);
  try {
    const result = importSnapshot(directory, database, 'two-pages.json', snapshot([
      page({ markdown: '## 第一页\n\nfirst-page-token 内容。' }),
      page({ id: OTHER_ID, url: `https://app.notion.com/p/${OTHER_ID}`, title: '', markdown: '## 第二页\n\nsecond-page-token 内容。' }),
    ]));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Invalid Notion page title/);
    assert.equal(store.retrieve(groupScope(GROUP), 'first-page-token').length, 0);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('deceptive and mismatched Notion URLs are rejected before any page is imported', () => {
  const directory = mkdtempSync(join(tmpdir(), 'notion-url-'));
  const database = join(directory, 'knowledge.sqlite');
  const store = new KnowledgeStore(database);
  try {
    const cases: { page: NotionSnapshotPage; token: string }[] = [
      { page: page({ url: `https://app.notion.com.evil.example/p/${PAGE_ID}`, markdown: '## 欺骗\n\ndeceptive-host-token 内容。' }), token: 'deceptive-host-token' },
      { page: page({ url: `https://www.notion.so.evil.example/Page-${PAGE_ID}`, markdown: '## 欺骗\n\ndeceptive-so-token 内容。' }), token: 'deceptive-so-token' },
      { page: page({ url: `https://www.notion.so/Page-${OTHER_ID}`, markdown: '## 不匹配\n\nmismatch-token 内容。' }), token: 'mismatch-token' },
      { page: page({ url: `https://app.notion.com/p/${PAGE_ID}?pvs=4`, markdown: '## 查询\n\nquery-token 内容。' }), token: 'query-token' },
      { page: page({ url: `https://app.notion.com/p/prefix-${PAGE_ID}`, markdown: '## 路径\n\napp-path-token 内容。' }), token: 'app-path-token' },
      { page: page({ url: `https://user:pass@app.notion.com/p/${PAGE_ID}`, markdown: '## 凭据\n\ncredentials-token 内容。' }), token: 'credentials-token' },
      { page: page({ url: `https://app.notion.com/p/${PAGE_ID}#`, markdown: '## 片段\n\nfragment-token 内容。' }), token: 'fragment-token' },
    ];
    cases.forEach((item, index) => {
      const result = importSnapshot(directory, database, `url-${index}.json`, snapshot([item.page]));
      assert.notEqual(result.status, 0, item.token);
    });
    for (const item of cases) assert.equal(store.retrieve(groupScope(GROUP), item.token).length, 0);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('duplicate normalized Notion page ids are rejected before any page is imported', () => {
  const directory = mkdtempSync(join(tmpdir(), 'notion-duplicate-'));
  const database = join(directory, 'knowledge.sqlite');
  const store = new KnowledgeStore(database);
  try {
    const result = importSnapshot(directory, database, 'duplicates.json', snapshot([
      page({ markdown: '## 重复\n\nduplicate-first-token 内容。' }),
      page({ id: DASHED_ID, url: `https://www.notion.so/Other-${DASHED_ID}`, markdown: '## 重复\n\nduplicate-second-token 内容。' }),
    ]));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Duplicate Notion page id/);
    assert.equal(store.retrieve(groupScope(GROUP), 'duplicate-first-token').length, 0);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('Notion snapshot content validation rejects unsafe records before importing', () => {
  const directory = mkdtempSync(join(tmpdir(), 'notion-invalid-'));
  const database = join(directory, 'knowledge.sqlite');
  const store = new KnowledgeStore(database);
  try {
    const cases: { page: NotionSnapshotPage; token?: string }[] = [
      { page: page({ title: '', markdown: '## 标题\n\nempty-title-token 内容。' }), token: 'empty-title-token' },
      { page: page({ title: 'x'.repeat(161), markdown: '## 标题\n\nlong-title-token 内容。' }), token: 'long-title-token' },
      { page: page({ markdown: '## 只有标题\n\n### 仍然只有标题' }) },
      { page: page({ lastEditedAt: '2024-02-31T00:00:00.000Z', markdown: '## 日期\n\nbad-date-token 内容。' }), token: 'bad-date-token' },
    ];
    cases.forEach((item, index) => {
      const result = importSnapshot(directory, database, `invalid-${index}.json`, snapshot([item.page]));
      assert.notEqual(result.status, 0);
      if (item.token) assert.equal(store.retrieve(groupScope(GROUP), item.token).length, 0);
    });
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('a per-page write failure reports the failed page and keeps the successful page', () => {
  const directory = mkdtempSync(join(tmpdir(), 'notion-partial-'));
  const database = join(directory, 'knowledge.sqlite');
  const store = new KnowledgeStore(database);
  const triggerDb = new DatabaseSync(database);
  try {
    triggerDb.exec("CREATE TRIGGER reject_synthetic_page_write BEFORE INSERT ON sources WHEN NEW.title = '拒绝写入的页面' BEGIN SELECT RAISE(ABORT, 'synthetic write rejected'); END;");
    triggerDb.close();

    const result = importSnapshot(directory, database, 'partial.json', snapshot([
      page({ markdown: '## 成功\n\npartial-success-token 内容。' }),
      page({ id: OTHER_ID, url: `https://app.notion.com/p/${OTHER_ID}`, title: '拒绝写入的页面', markdown: '## 失败\n\npartial-failure-token 内容。' }),
    ]));
    assert.notEqual(result.status, 0);
    const report = JSON.parse(result.stdout) as { pages: { pageId: string; kind: string }[]; failures: { pageId: string; error: string }[]; failed: number };
    assert.equal(report.failed, 1);
    assert.deepEqual(report.failures, [{ pageId: OTHER_ID, error: 'source-write-failed' }]);
    assert.equal(report.pages.length, 1);
    assert.equal(report.pages[0]!.pageId, PAGE_ID);
    assert.equal(report.pages[0]!.kind, 'imported');
    assert(!result.stdout.includes('synthetic write rejected'));
    assert(store.retrieve(groupScope(GROUP), 'partial-success-token').length > 0);
    assert.equal(store.retrieve(groupScope(GROUP), 'partial-failure-token').length, 0);
  } finally {
    try { triggerDb.close(); } catch {}
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Notion lastEditedAt metadata is stored without the snapshot capture time', () => {
  const directory = mkdtempSync(join(tmpdir(), 'notion-metadata-'));
  const database = join(directory, 'knowledge.sqlite');
  const store = new KnowledgeStore(database);
  try {
    const result = importSnapshot(directory, database, 'metadata.json', snapshot([page({ markdown: '## 元数据\n\nmetadata-token 内容。' })], '2030-12-31T23:59:59.000Z'));
    assert.equal(result.status, 0, result.stderr);
    const evidence = store.retrieve(groupScope(GROUP), '最后编辑');
    assert(evidence.length > 0);
    const text = evidence.map(item => item.text).join('\n');
    assert.match(text, /最后编辑：2024-05-01T10:00:00.000Z/);
    assert(!text.includes('2030-12-31'));
    assert.equal(evidence[0]!.title, 'Agent memory 说明');
    assert.equal(evidence[0]!.url, `https://app.notion.com/p/${PAGE_ID}`);
    assert.equal(evidence[0]!.kind, 'local');
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
