import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AnswerModel } from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';

const group = groupScope('101');

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'qqbot-p2-cache-'));
}

test('readonly KnowledgeStore invalidates schema/FTS caches after external writer inserts and updates sources', () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'knowledge.sqlite');
  const rwStore = new KnowledgeStore(dbPath);
  let roStore: KnowledgeStore | undefined;
  try {
    rwStore.importSource(group, {
      key: 'doc-1',
      title: 'Initial Guide',
      text: 'Initial alpha_token_v1 documentation.',
      kind: 'local',
    });

    roStore = new KnowledgeStore(dbPath, { readonly: true });

  const beforeAlpha = roStore.retrieve(group, 'alpha_token_v1', 5);
  assert.equal(beforeAlpha.length, 1);
  assert.equal(beforeAlpha[0]?.title, 'Initial Guide');
  assert.equal(roStore.retrieve(group, 'beta_token_v2', 5).length, 0);

  // External writer inserts a new source and updates an existing one in the same SQLite file
  rwStore.importSource(group, {
    key: 'doc-2',
    title: 'External Update',
    text: 'External beta_token_v2 documentation.',
    kind: 'local',
  });
  rwStore.importSource(group, {
    key: 'doc-1',
    title: 'Initial Guide',
    text: 'Updated gamma_token_v3 documentation.',
    kind: 'local',
  });

  const afterBeta = roStore.retrieve(group, 'beta_token_v2', 5);
  assert.equal(afterBeta.length, 1);
  assert.equal(afterBeta[0]?.title, 'External Update');

  const afterGamma = roStore.retrieve(group, 'gamma_token_v3', 5);
  assert.equal(afterGamma.length, 1);
  assert.equal(afterGamma[0]?.title, 'Initial Guide');

    const sources = roStore.listSources(group);
    assert.equal(sources.total, 2);
  } finally {
    roStore?.close();
    rwStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Assistant multi-step turn preserves exact Uint8Array image bytes across steps', async t => {
  const store = new KnowledgeStore(':memory:');
  t.after(() => store.close());
  store.importSource(group, {
    key: 'img-guide',
    title: 'Image Guide',
    text: 'Screenshot diagnostic steps for memory checks.',
    kind: 'local',
  });

  const originalBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42, 0x99]);
  const observedSnapshots: number[][] = [];
  const sent: string[] = [];

  const model: AnswerModel = {
    async answer() {
      throw new Error('Agent only');
    },
    async act(_q, evidence, step, ctx) {
      assert.ok(ctx.images && ctx.images.length === 1, `Expected 1 image at step ${step}`);
      const img = ctx.images[0]!;
      assert.ok(img.data instanceof Uint8Array);
      observedSnapshots.push(Array.from(img.data));
      if (step === 1) {
        return { kind: 'local-search', query: 'memory' };
      }
      return {
        kind: 'answered',
        text: '已确认截图和资料。',
        evidenceIds: evidence.map(item => item.id),
      };
    },
  };

  const assistant = new Assistant({
    store,
    model,
    selfId: '42',
    groups: new Set([group]),
    media: {
      async loadImages(refs) {
        return {
          images: refs.map(ref => ({
            data: originalBytes,
            mediaType: 'image/png' as const,
            source: ref.source,
            byteLength: originalBytes.byteLength,
          })),
          warnings: [],
        };
      },
    },
    transport: {
      async send(_q, text) {
        sent.push(text);
        return { kind: 'confirmed', messageId: String(sent.length) };
      },
    },
  });

  await assistant.handle({
    post_type: 'message',
    message_type: 'group',
    self_id: 42,
    user_id: 7,
    message_id: 1001,
    group_id: 101,
    message: [
      { type: 'at', data: { qq: '42' } },
      { type: 'text', data: { text: '请帮我看下这张截图里的 memory 问题' } },
      { type: 'image', data: { file: 'shot.png', url: 'https://example.com/shot.png' } },
    ],
  });

  assert.equal(sent.length, 1);
  assert.equal(observedSnapshots.length, 2);
  assert.deepEqual(observedSnapshots[0], Array.from(originalBytes));
  assert.deepEqual(observedSnapshots[1], Array.from(originalBytes));
});
