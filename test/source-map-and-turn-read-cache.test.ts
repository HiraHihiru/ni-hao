import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentAction, type AnswerModel, type Evidence } from '../src/agent/domain.ts';
import { PROMPT_FORMAT } from '../src/agent/prompt-context.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';

const group = groupScope('101');
const baseNow = 1_800_000_000_000;

function createDeferCleanup(t: TestContext) {
  const cleanups: Array<() => void> = [];
  t.after(() => {
    for (let i = cleanups.length - 1; i >= 0; i--) {
      cleanups[i]!();
    }
  });
  return (fn: () => void) => {
    cleanups.push(fn);
  };
}

function createTempStore(t: TestContext, prefix: string): { dir: string; dbPath: string; store: KnowledgeStore; defer: (fn: () => void) => void } {
  const defer = createDeferCleanup(t);
  const dir = mkdtempSync(join(tmpdir(), prefix));
  defer(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
  defer(() => store.close());
  return { dir, dbPath, store, defer };
}

function makeLongDoc(prefix: string, sectionCount: number, repeatsPerSection = 42): string {
  const sections: string[] = [];
  for (let s = 1; s <= sectionCount; s++) {
    sections.push(`# ${prefix} Section ${s}\n\n` + `${prefix} paragraph body for section ${s}. `.repeat(repeatsPerSection));
  }
  return sections.join('\n\n');
}

function msg(id: number, text: string) {
  return {
    post_type: 'message' as const,
    message_type: 'group' as const,
    self_id: 42,
    user_id: 7,
    group_id: 101,
    message_id: id,
    message: [{ type: 'at' as const, data: { qq: '42' } }, { type: 'text' as const, data: { text } }],
  };
}

test('turnSourceMap returns equivalent cloned results across steady-state calls and invalidates on import, content update, status, visibility, delete, and external writes', t => {
  const { dbPath, store, defer } = createTempStore(t, 'qqbot-sourcemap-cache-');
  const roStore = new KnowledgeStore(dbPath, { readonly: true });
  defer(() => roStore.close());

  const first = store.importSource(group, {
    key: 'handbook-a',
    title: 'Private Ops Handbook',
    text: makeLongDoc('Alpha', 10, 20),
    kind: 'local',
    visibility: 'private',
    status: 'verified',
  });

  // Steady-state calls return equivalent results and isolate caller mutations
  const map1 = store.turnSourceMap(group, 'private');
  assert.ok(map1);
  assert.equal(map1.entries.length, 1);
  assert.equal(map1.entries[0]?.sourceId, first.sourceId);
  assert.equal(map1.entries[0]?.title, 'Private Ops Handbook');
  assert.ok(map1.privateTexts.includes('Private Ops Handbook'));

  // Mutating returned arrays must not corrupt cached map
  map1.entries.pop();
  map1.privateTexts.push('MUTATED_PRIVATE');

  // Non-source write (claim) still returns intact cached map
  store.claim({ key: '42:101:m1', group, messageId: 'm1', text: 'steady state question' });
  const map2 = store.turnSourceMap(group, 'private');
  assert.ok(map2);
  assert.equal(map2.entries.length, 1);
  assert.equal(map2.entries[0]?.title, 'Private Ops Handbook');
  assert.ok(!map2.privateTexts.includes('MUTATED_PRIVATE'));

  // Public clearance sees no private sources
  assert.equal(store.turnSourceMap(group, 'public'), undefined);

  // Readonly store caches and then invalidates when external writer imports a new source
  const roBefore = roStore.turnSourceMap(group, 'private');
  assert.equal(roBefore?.entries.length, 1);
  const second = store.importSource(group, {
    key: 'handbook-b',
    title: 'Public Architecture Guide',
    text: makeLongDoc('Beta', 10, 20),
    kind: 'local',
    visibility: 'public',
    status: 'verified',
  });

  const roAfterImport = roStore.turnSourceMap(group, 'private');
  assert.equal(roAfterImport?.entries.length, 2);
  assert.equal(roStore.turnSourceMap(group, 'public')?.entries.length, 1);
  assert.equal(store.turnSourceMap(group, 'public')?.entries[0]?.sourceId, second.sourceId);

  // Content update invalidates cache
  store.updateSourceContent(group, second.sourceId, {
    title: 'Updated Architecture Guide',
    text: makeLongDoc('Gamma', 12, 20),
    status: 'verified',
    visibility: 'public',
  });
  const afterUpdate = store.turnSourceMap(group, 'public');
  assert.equal(afterUpdate?.entries[0]?.title, 'Updated Architecture Guide');
  assert.ok((afterUpdate?.entries[0]?.chars ?? 0) > (roBefore?.entries[0]?.chars ?? 0));

  // Visibility change invalidates both clearances
  store.updateSourceStatus(group, second.sourceId, 'verified', 'private');
  assert.equal(store.turnSourceMap(group, 'public'), undefined);
  const privateAfterVis = store.turnSourceMap(group, 'private');
  assert.ok(privateAfterVis?.privateTexts.includes('Updated Architecture Guide'));

  // Status change to draft hides source from verified map, and delete removes it cleanly
  store.updateSourceStatus(group, second.sourceId, 'draft', 'private');
  assert.equal(store.turnSourceMap(group, 'private')?.entries.length, 1);
  const deleted = store.deleteSource(group, second.sourceId);
  assert.equal(deleted.deleted, true);
  assert.equal(roStore.turnSourceMap(group, 'private')?.entries.length, 1);
});

test('turnSourceMap handles 15 long 160 KB documents with bounded prefix sampling, late headings, compaction, and cross-doc all-caps filtering', t => {
  const store = new KnowledgeStore(':memory:');
  t.after(() => store.close());

  for (let d = 1; d <= 15; d++) {
    const body = makeLongDoc(`Doc${d}`, 100, 42);
    assert.ok(body.length > 150_000, `expected synthetic doc ${d} to exceed 150 KB`);
    store.importSource(group, {
      key: `long-doc-${d}`,
      title: `Long Manual ${String(d).padStart(2, '0')}`,
      text: body,
      kind: 'local',
      visibility: d % 2 === 0 ? 'public' : 'private',
      status: 'verified',
    });
  }

  const map = store.turnSourceMap(group, 'private');
  assert.ok(map);
  assert.equal(map.entries.length, 15);
  for (const entry of map.entries) {
    assert.ok(entry.chars > 150_000, `expected full total_chars for ${entry.title}, got ${entry.chars}`);
  }
  // Compaction keeps serialized map within budget
  assert.ok(JSON.stringify(map.entries).length <= 2400);
  // Private docs contribute to privateTexts while public docs do not
  assert.ok(map.privateTexts.includes('Long Manual 01'));
  assert.ok(!map.privateTexts.includes('Long Manual 02'));

  // Late heading after >16,000 chars of default-heading intro is still discovered via locator scan
  const lateGroup = groupScope('202');
  const longIntro = 'Unstructured introduction paragraph without markdown headings. '.repeat(350);
  assert.ok(longIntro.length > 18_000);
  store.importSource(lateGroup, {
    key: 'late-heading-doc',
    title: 'Late Heading Spec',
    text: `${longIntro}\n\n# Late Chapter Alpha\n\nBody alpha.\n\n# Late Chapter Beta\n\nBody beta.`,
    kind: 'local',
    visibility: 'public',
    status: 'verified',
  });
  const lateMap = store.turnSourceMap(lateGroup, 'public');
  assert.ok(lateMap);
  assert.deepEqual(lateMap.entries[0]?.headings, ['Late Chapter Alpha', 'Late Chapter Beta']);

  // Querying more than 64 groups exercises per-DB cache eviction safely
  for (let g = 300; g < 370; g++) {
    const scope = groupScope(String(g));
    assert.equal(store.turnSourceMap(scope, 'private'), undefined);
  }
  assert.equal(store.turnSourceMap(lateGroup, 'public')?.entries[0]?.title, 'Late Heading Spec');
});

test('runReadLocalSource caches local document per turn so repeated reads invoke readLocalSourceDocument once per turn', async t => {
  const store = new KnowledgeStore(':memory:');
  t.after(() => store.close());

  const docText = [
    '# Overview',
    'START_MARKER_01 ' + 'Overview filler paragraph for testing per-turn read caching. '.repeat(180),
    '# Rate Limits',
    'RATE_LIMIT_MARKER=9900 ' + 'Rate limit details and burst policy explanation. '.repeat(180),
    '# Recovery',
    'RECOVERY_MARKER_OK ' + 'Disaster recovery playbook and rollback steps. '.repeat(120),
  ].join('\n\n');

  const imported = store.importSource(group, {
    key: 'cached-ops-doc',
    title: 'Cached Ops Guide',
    text: docText,
    kind: 'local',
    visibility: 'public',
    status: 'verified',
  });

  let readDocCalls = 0;
  const originalReadDoc = store.readLocalSourceDocument.bind(store);
  store.readLocalSourceDocument = (...args) => {
    readDocCalls++;
    return originalReadDoc(...args);
  };

  const feedbacks: Array<Record<string, unknown>> = [];
  const model: AnswerModel = {
    promptIdentity: PROMPT_FORMAT,
    publicInfo: { provider: 'synthetic', configuredModel: 'turn-cache-test' },
    async answer() { return { kind: 'unknown' }; },
    async act(_q, evidence: readonly Evidence[], step: number, context) {
      if (context.feedback?.code === 'tool-result' && context.feedback.message.startsWith('{')) {
        feedbacks.push(JSON.parse(context.feedback.message) as Record<string, unknown>);
      }
      if (step === 1) return { kind: 'read-local-source', source: imported.sourceId, offset: 0 };
      if (step === 2) return { kind: 'read-local-source', source: imported.sourceId, find: 'RATE_LIMIT_MARKER' };
      if (step === 3) return { kind: 'read-local-source', source: imported.sourceId, focus: 'Recovery' };
      if (step === 4) return { kind: 'read-local-source', source: imported.sourceId, offset: 0 };
      const rateHit = evidence.find(e => e.text.includes('RATE_LIMIT_MARKER=9900'));
      const recHit = evidence.find(e => e.text.includes('RECOVERY_MARKER_OK'));
      assert.ok(rateHit && recHit, 'expected both find and focus slices in evidence');
      return {
        kind: 'answered',
        text: '已确认 RATE_LIMIT_MARKER=9900 与 RECOVERY_MARKER_OK。',
        evidenceIds: [rateHit.id, recHit.id],
      } satisfies AgentAction;
    },
  };

  const assistant = new Assistant({
    store,
    model,
    groups: new Set([group]),
    selfId: '42',
    transport: { async send() { return { kind: 'confirmed', messageId: 'm-cache-1' }; } },
    now: () => baseNow,
  });

  const turn1 = await assistant.handle(msg(10, '查一下限流和容灾说明'));
  assert.equal(turn1.kind, 'replied');
  assert.equal(readDocCalls, 1, 'readLocalSourceDocument should be called once across 4 reads in one turn');
  assert.equal(feedbacks.length, 4);
  assert.equal(feedbacks[0]?.status, 'ok');
  assert.equal(feedbacks[1]?.status, 'ok');
  assert.equal(feedbacks[1]?.focusMatched, true);
  assert.equal(feedbacks[2]?.status, 'ok');
  assert.equal(feedbacks[3]?.status, 'already-covered');
  assert.ok(Array.isArray(feedbacks[0]?.unreadRanges));

  // A new turn gets a fresh TurnState cache and reads from store once for that turn
  const turn2 = await assistant.handle(msg(11, '再次确认限流和容灾说明'));
  assert.equal(turn2.kind, 'replied');
  assert.equal(readDocCalls, 2, 'second turn should load document once in its own TurnState');
});

test('readLocalSourceDocument works across repeated calls on read-write and readonly stores', t => {
  const { dbPath, store, defer } = createTempStore(t, 'qqbot-source-cols-');
  const roStore = new KnowledgeStore(dbPath, { readonly: true });
  defer(() => roStore.close());

  const imported = store.importSource(group, {
    key: 'meta-doc',
    title: 'Metadata Cache Doc',
    text: '# Intro\n\nFirst section body.\n\n# Details\n\nSecond section body.',
    kind: 'local',
    visibility: 'private',
    status: 'verified',
  });

  const first = store.readLocalSourceDocument(group, imported.sourceId, 'private');
  const second = store.readLocalSourceDocument(group, imported.sourceId, 'private');
  const roRead = roStore.readLocalSourceDocument(group, imported.sourceId, 'private');
  assert.ok(first && second && roRead);
  assert.deepEqual(second, first);
  assert.deepEqual(roRead, first);
  assert.equal(roStore.readLocalSourceDocument(group, imported.sourceId, 'public'), undefined);
});
