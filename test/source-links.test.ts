import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { groupScope } from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { approveDreamItem } from '../src/ops/dream-review.ts';
import { DreamStore } from '../src/ops/dream-store.ts';

const groupA = groupScope('101');
const groupB = groupScope('202');

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-links-'));
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath, store };
}

test('source links CRUD, idempotency, validation, and delete', t => {
  const { store } = fixture(t);
  const s1 = store.importSource(groupA, { key: 'doc-1', title: 'Doc One', text: 'Alpha content', kind: 'local' });
  const s2 = store.importSource(groupA, { key: 'doc-2', title: 'Doc Two', text: 'Beta content', kind: 'local' });
  const sOther = store.importSource(groupB, { key: 'doc-3', title: 'Doc Three', text: 'Gamma content', kind: 'local' });

  const same = store.upsertSourceLink(groupA, { fromSourceId: s1.sourceId, toSourceId: s1.sourceId, relation: 'related' });
  assert.deepEqual(same, { ok: false, reason: 'same-source' });

  const missing = store.upsertSourceLink(groupA, { fromSourceId: s1.sourceId, toSourceId: sOther.sourceId, relation: 'related' });
  assert.deepEqual(missing, { ok: false, reason: 'source-not-found' });

  const invalid = store.upsertSourceLink(groupA, {
    fromSourceId: s1.sourceId,
    toSourceId: s2.sourceId,
    relation: 'invalid' as 'related',
  });
  assert.deepEqual(invalid, { ok: false, reason: 'invalid-relation' });

  const first = store.upsertSourceLink(groupA, {
    fromSourceId: s1.sourceId,
    toSourceId: s2.sourceId,
    relation: 'supplement',
    note: 'First note',
    createdBy: 'tester',
    now: 1000,
  });
  assert.equal(first.ok, true);

  const second = store.upsertSourceLink(groupA, {
    fromSourceId: s1.sourceId,
    toSourceId: s2.sourceId,
    relation: 'supplement',
    note: 'Updated note',
    createdBy: 'reviewer',
    now: 2000,
  });
  assert.equal(second.ok, true);

  const fromView = store.listSourceLinks(groupA, { sourceId: s1.sourceId });
  assert.equal(fromView.length, 1);
  assert.equal(fromView[0]?.direction, 'outgoing');
  assert.equal(fromView[0]?.otherSourceId, s2.sourceId);
  assert.equal(fromView[0]?.note, 'Updated note');
  assert.equal(fromView[0]?.createdBy, 'reviewer');

  const toView = store.listSourceLinks(groupA, { sourceId: s2.sourceId });
  assert.equal(toView.length, 1);
  assert.equal(toView[0]?.direction, 'incoming');
  assert.equal(toView[0]?.otherSourceId, s1.sourceId);

  assert.equal(store.listSourceLinks(groupB, { sourceId: s1.sourceId }).length, 0);

  const removed = store.deleteSourceLink(groupA, { fromSourceId: s1.sourceId, toSourceId: s2.sourceId, relation: 'supplement' });
  assert.deepEqual(removed, { deleted: 1 });
  assert.equal(store.listSourceLinks(groupA, { sourceId: s1.sourceId }).length, 0);
});

test('source links respect visibility clearance, draft status, and deleteSource cleanup', t => {
  const { store } = fixture(t);
  const pub = store.importSource(groupA, { key: 'pub', title: 'Public Guide', text: 'Public text', kind: 'local', visibility: 'public' });
  const priv = store.importSource(groupA, { key: 'priv', title: 'Private Notes', text: 'Private text', kind: 'local', visibility: 'private' });
  const draft = store.importSource(groupA, { key: 'draft', title: 'Draft Doc', text: 'Draft text', kind: 'local', status: 'draft' });

  store.upsertSourceLink(groupA, { fromSourceId: pub.sourceId, toSourceId: priv.sourceId, relation: 'related' });
  store.upsertSourceLink(groupA, { fromSourceId: pub.sourceId, toSourceId: draft.sourceId, relation: 'supplement' });

  const privateLinks = store.listSourceLinks(groupA, { sourceId: pub.sourceId, clearance: 'private' });
  assert.equal(privateLinks.length, 1);
  assert.equal(privateLinks[0]?.otherSourceId, priv.sourceId);

  const publicLinks = store.listSourceLinks(groupA, { sourceId: pub.sourceId, clearance: 'public' });
  assert.equal(publicLinks.length, 0);

  const deleted = store.deleteSource(groupA, draft.sourceId);
  assert.equal(deleted.deleted, true);

  store.updateSourceStatus(groupA, draft.sourceId, 'verified');
  assert.equal(store.listSourceLinks(groupA, { sourceId: pub.sourceId }).length, 1);
});

test('listNeighborLinks deduplicates by priority, excludes seeds and excluded ids', t => {
  const { store } = fixture(t);
  const seed = store.importSource(groupA, { key: 'seed', title: 'Seed', text: 'Seed text', kind: 'local' });
  const n1 = store.importSource(groupA, { key: 'n1', title: 'Neighbor One', text: 'N1 text', kind: 'local' });
  const n2 = store.importSource(groupA, { key: 'n2', title: 'Neighbor Two', text: 'N2 text', kind: 'local' });
  const n3 = store.importSource(groupA, { key: 'n3', title: 'Neighbor Three', text: 'N3 text', kind: 'local' });

  store.upsertSourceLink(groupA, { fromSourceId: seed.sourceId, toSourceId: n1.sourceId, relation: 'related', now: 100 });
  store.upsertSourceLink(groupA, { fromSourceId: n1.sourceId, toSourceId: seed.sourceId, relation: 'supersedes', note: 'Newer', now: 200 });
  store.upsertSourceLink(groupA, { fromSourceId: seed.sourceId, toSourceId: n2.sourceId, relation: 'conflicts', now: 300 });
  store.upsertSourceLink(groupA, { fromSourceId: seed.sourceId, toSourceId: n3.sourceId, relation: 'supplement', now: 400 });

  const hints = store.listNeighborLinks(groupA, [seed.sourceId], { excludeSourceIds: new Set([n3.sourceId]), limit: 12 });
  assert.equal(hints.length, 2);
  assert.equal(hints[0]?.sourceId, n1.sourceId);
  assert.equal(hints[0]?.relation, 'supersedes');
  assert.equal(hints[0]?.direction, 'incoming');
  assert.equal(hints[1]?.sourceId, n2.sourceId);
  assert.equal(hints[1]?.relation, 'conflicts');
});

test('dream-review auto-links conflictWarning on gap-fill-kb and group-distill', t => {
  const { dbPath, store } = fixture(t);
  const dreamStore = new DreamStore(dbPath);
  try {

  const existing = store.importSource(groupA, { key: 'old-policy', title: 'Old Policy', text: 'Old rule', kind: 'local' });
  const draft = store.importSource(groupA, { key: 'draft-distill', title: 'Draft Distill', text: 'New rule', kind: 'local', status: 'draft' });

  dreamStore.recordRun({
    runId: 'run-1',
    group: groupA,
    mode: 'all',
    startedAt: 1000,
    finishedAt: 2000,
    gapsProcessed: 1,
    messagesProcessed: 1,
    llmCalls: 1,
  });

  dreamStore.upsertItem({
    id: 'item-fill',
    group: groupA,
    runId: 'run-1',
    kind: 'gap-fill-kb',
    title: 'New Policy',
    payload: {
      kind: 'gap-fill-kb',
      topic: 'Policy',
      summary: 'Updated policy',
      suggestedTitle: 'New Policy',
      draftMarkdown: 'Updated rule text',
      gapIds: [1],
      conflictWarning: {
        targetSourceId: existing.sourceId,
        targetTitle: 'Old Policy',
        relation: 'supersede',
        note: 'Replaces old rule',
      },
    },
    evidenceRefs: [],
    createdAt: 1500,
  });

  dreamStore.upsertItem({
    id: 'item-distill',
    group: groupA,
    runId: 'run-1',
    kind: 'group-distill',
    title: 'Draft Distill',
    draftSourceId: draft.sourceId,
    payload: {
      kind: 'group-distill',
      topic: 'Rule',
      title: 'Draft Distill',
      summary: 'Conflicts with old rule',
      qaPairs: [{ question: 'Q?', answer: 'A.' }],
      draftMarkdown: 'New rule',
      messageRefs: ['M1'],
      conflictWarning: {
        targetSourceId: existing.sourceId,
        targetTitle: 'Old Policy',
        relation: 'conflict',
        note: 'Contradicts old rule',
      },
    },
    evidenceRefs: [],
    createdAt: 1600,
  });

  const resFill = approveDreamItem({ store, dreamStore, group: groupA, itemId: 'item-fill', now: 3000 });
  assert.equal(resFill.linkedTargetSourceId, existing.sourceId);
  assert.ok(resFill.sourceId);
  const fillLinks = store.listSourceLinks(groupA, { sourceId: resFill.sourceId });
  assert.equal(fillLinks.length, 1);
  assert.equal(fillLinks[0]?.relation, 'supersedes');
  assert.equal(fillLinks[0]?.createdBy, 'dream-review');

  const resDistill = approveDreamItem({ store, dreamStore, group: groupA, itemId: 'item-distill', now: 4000 });
  assert.equal(resDistill.linkedTargetSourceId, existing.sourceId);
  const distillLinks = store.listSourceLinks(groupA, { sourceId: draft.sourceId });
  assert.equal(distillLinks.length, 1);
  assert.equal(distillLinks[0]?.relation, 'conflicts');
  } finally {
    dreamStore.close();
  }
});

test('CLI link-sources add, list, and remove', t => {
  const { dbPath, store } = fixture(t);
  const s1 = store.importSource(groupA, { key: 'cli-1', title: 'CLI One', text: 'One', kind: 'local' });
  const s2 = store.importSource(groupA, { key: 'cli-2', title: 'CLI Two', text: 'Two', kind: 'local' });

  const cliPath = resolve('src/cli.ts');
  const addOut = execFileSync(process.execPath, [
    cliPath, 'link-sources', 'add', '--db', dbPath, '--group', groupA,
    '--from', s1.sourceId, '--to', s2.sourceId, '--relation', 'related', '--note', 'CLI link',
  ], { encoding: 'utf8' });
  assert.equal(JSON.parse(addOut).ok, true);

  const listOut = execFileSync(process.execPath, [
    cliPath, 'link-sources', 'list', '--db', dbPath, '--group', groupA, '--source', s1.sourceId,
  ], { encoding: 'utf8' });
  const listed = JSON.parse(listOut);
  assert.equal(listed.count, 1);
  assert.equal(listed.links[0].otherSourceId, s2.sourceId);

  const removeOut = execFileSync(process.execPath, [
    cliPath, 'link-sources', 'remove', '--db', dbPath, '--group', groupA,
    '--from', s1.sourceId, '--to', s2.sourceId,
  ], { encoding: 'utf8' });
  assert.equal(JSON.parse(removeOut).deleted, 1);
});

test('listSourceLinks and listNeighborLinks enforce verified status and public visibility on both endpoints', t => {
  const { store } = fixture(t);
  const pubA = store.importSource(groupA, { key: 'dual-pub-a', title: 'Public Manual A', text: 'Public A', kind: 'local', visibility: 'public' });
  const pubB = store.importSource(groupA, { key: 'dual-pub-b', title: 'Public Manual B', text: 'Public B', kind: 'local', visibility: 'public' });
  const privC = store.importSource(groupA, { key: 'dual-priv-c', title: 'Private Secret C', text: 'Private C', kind: 'local', visibility: 'private' });
  const draftD = store.importSource(groupA, { key: 'dual-draft-d', title: 'Public Draft D', text: 'Draft D', kind: 'local', visibility: 'public', status: 'draft' });
  const rejectedE = store.importSource(groupA, { key: 'dual-rej-e', title: 'Public Rejected E', text: 'Rejected E', kind: 'local', visibility: 'public', status: 'rejected' });

  store.upsertSourceLink(groupA, { fromSourceId: pubA.sourceId, toSourceId: pubB.sourceId, relation: 'supplement', note: 'public-to-public' });
  store.upsertSourceLink(groupA, { fromSourceId: privC.sourceId, toSourceId: pubA.sourceId, relation: 'related', note: 'confidential-from-private' });
  store.upsertSourceLink(groupA, { fromSourceId: pubA.sourceId, toSourceId: privC.sourceId, relation: 'conflicts', note: 'confidential-to-private' });
  store.upsertSourceLink(groupA, { fromSourceId: draftD.sourceId, toSourceId: pubA.sourceId, relation: 'supersedes', note: 'unverified-draft-note' });
  store.upsertSourceLink(groupA, { fromSourceId: pubA.sourceId, toSourceId: rejectedE.sourceId, relation: 'related', note: 'unverified-rejected-note' });

  // Unfiltered listSourceLinks under public clearance only returns public+verified on BOTH endpoints
  const allPublic = store.listSourceLinks(groupA, { clearance: 'public' });
  assert.equal(allPublic.length, 1);
  assert.equal(allPublic[0]?.fromSourceId, pubA.sourceId);
  assert.equal(allPublic[0]?.toSourceId, pubB.sourceId);
  assert.equal(allPublic[0]?.note, 'public-to-public');

  // Unfiltered listSourceLinks under private clearance includes verified private links but hides draft/rejected endpoints
  const allPrivate = store.listSourceLinks(groupA, { clearance: 'private' });
  assert.equal(allPrivate.length, 3);
  assert.equal(allPrivate.some(l => l.fromSourceId === draftD.sourceId || l.toSourceId === rejectedE.sourceId), false);

  // Explicit sourceId on public doc under public clearance hides incoming/outgoing private and unverified links
  const pubALinks = store.listSourceLinks(groupA, { sourceId: pubA.sourceId, clearance: 'public' });
  assert.equal(pubALinks.length, 1);
  assert.equal(pubALinks[0]?.otherSourceId, pubB.sourceId);

  // Explicit sourceId on private doc under public clearance returns empty even when linked to public doc
  assert.deepEqual(store.listSourceLinks(groupA, { sourceId: privC.sourceId, clearance: 'public' }), []);

  // Explicit sourceId on draft or rejected doc returns empty under both clearances
  assert.deepEqual(store.listSourceLinks(groupA, { sourceId: draftD.sourceId, clearance: 'public' }), []);
  assert.deepEqual(store.listSourceLinks(groupA, { sourceId: draftD.sourceId, clearance: 'private' }), []);
  assert.deepEqual(store.listSourceLinks(groupA, { sourceId: rejectedE.sourceId, clearance: 'private' }), []);

  // listNeighborLinks hides links when seed endpoint is private (under public clearance) or unverified (under any clearance)
  assert.deepEqual(store.listNeighborLinks(groupA, [privC.sourceId], { clearance: 'public' }), []);
  assert.deepEqual(store.listNeighborLinks(groupA, [draftD.sourceId], { clearance: 'public' }), []);
  assert.deepEqual(store.listNeighborLinks(groupA, [draftD.sourceId], { clearance: 'private' }), []);
  assert.deepEqual(store.listNeighborLinks(groupA, [rejectedE.sourceId], { clearance: 'private' }), []);

  const pubANeighbors = store.listNeighborLinks(groupA, [pubA.sourceId], { clearance: 'public' });
  assert.deepEqual(pubANeighbors.map(n => n.sourceId), [pubB.sourceId]);
});
