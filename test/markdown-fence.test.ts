import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { groupScope } from '../src/agent/domain.ts';
import { extractDocumentSections } from '../src/knowledge/document-map.ts';
import { extractMarkdownSections } from '../src/knowledge/document-reader.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';

const GROUP = groupScope('101');

function openMemoryStore(t: TestContext): KnowledgeStore {
  const store = new KnowledgeStore(':memory:');
  t.after(() => store.close());
  return store;
}

test('extractDocumentSections keeps numbered headings and ignores hash comments inside bash code fences', () => {
  const doc = [
    '1. Overview',
    'Initial deployment notes before running setup scripts.',
    '```bash',
    '# export staging environment variables',
    'export ENV=staging',
    '# verify cluster health before rollout',
    'kubectl get nodes',
    '```',
    '2. Production Rollout',
    'Proceed with progressive traffic shifting after verification.',
  ].join('\n');

  const sections = extractDocumentSections(doc);
  assert.deepEqual(
    sections.map(section => section.title),
    ['1. Overview', '2. Production Rollout'],
  );
  for (const section of sections) {
    assert.equal(doc.slice(section.offset, section.offset + section.title.length), section.title);
  }
});

test('KnowledgeStore keeps fenced Python code blocks intact with hash comments and internal blank lines under the real heading', t => {
  const store = openMemoryStore(t);
  const doc = [
    '# Client Setup',
    '',
    '```python',
    '# initialize client',
    'client = ApiClient(timeout=30)',
    '',
    '# send request',
    'response = client.post("/v1/jobs")',
    '```',
    '',
    '# Cleanup',
    'Release resources after completion.',
  ].join('\n');

  const imported = store.importSource(GROUP, {
    key: 'python-guide',
    title: 'Python Client Guide',
    kind: 'local',
    text: doc,
  });
  assert.equal(imported.chunks, 2);

  const hits = store.retrieve(GROUP, 'initialize client ApiClient', 1);
  assert.equal(hits.length, 1);
  assert.ok(hits[0]!.locator.startsWith('Client Setup · '));
  assert.ok(hits[0]!.text.includes('# initialize client'));
  assert.ok(hits[0]!.text.includes('# send request'));
  assert.ok(hits[0]!.text.includes('client = ApiClient(timeout=30)\n\n# send request'));
});

test('extractMarkdownSections does not exhaust the 100-section cap on hash comments inside a bash fence', () => {
  const comments = Array.from({ length: 100 }, (_, i) => `# bash comment ${i + 1}`);
  const doc = [
    '```bash',
    ...comments,
    '```',
    '# Real Final Section',
    'Final body content.',
  ].join('\n');

  const sections = extractMarkdownSections(doc);
  assert.deepEqual(
    sections.map(section => section.title),
    ['Real Final Section'],
  );
  const expectedOffset = doc.indexOf('# Real Final Section');
  assert.equal(sections[0]!.offset, expectedOffset);
});

test('handles tilde fences, nested four-backtick fences, backtick info strings, and closing fence rules', t => {
  const store = openMemoryStore(t);
  const doc = [
    '# Intro',
    '~~~sh',
    '# comment inside tilde fence',
    '```',
    '# still inside tilde fence because backticks do not close tilde',
    '~~~   \t ',
    '# Nested Example',
    '````markdown',
    '```python',
    '# inner python comment',
    '```',
    '```` not-a-closing-fence',
    '# still inside four-backtick fence',
    '````',
    '# Backtick Info String',
    '```foo`bar',
    '# Heading After Rejected Info String',
    'Body text.',
  ].join('\n');

  const sections = extractMarkdownSections(doc);
  assert.deepEqual(
    sections.map(section => section.title),
    ['Intro', 'Nested Example', 'Backtick Info String', 'Heading After Rejected Info String'],
  );
  for (const section of sections) {
    assert.ok(doc.slice(section.offset).startsWith(`# ${section.title}`));
  }

  store.importSource(GROUP, {
    key: 'nested-fence-doc',
    title: 'Nested Fence Guide',
    kind: 'local',
    text: doc,
  });
  const nestedHits = store.retrieve(GROUP, 'inner python comment four-backtick', 1);
  assert.equal(nestedHits.length, 1);
  assert.ok(nestedHits[0]!.locator.startsWith('Nested Example · '));
  assert.ok(nestedHits[0]!.text.includes('# inner python comment'));
  assert.ok(nestedHits[0]!.text.includes('# still inside four-backtick fence'));
});

test('recognizes fences indented by 0 to 3 spaces and ignores 4-space indented lines', () => {
  const doc = [
    '   ```bash',
    '# ignored inside 3-space indented fence',
    '   ```',
    '# Outside After Indented Fence',
    '    ```bash',
    '# Real Heading Because Four Spaces Is Not A Fence',
    '    ```',
  ].join('\n');

  const sections = extractMarkdownSections(doc);
  assert.deepEqual(
    sections.map(section => section.title),
    ['Outside After Indented Fence', 'Real Heading Because Four Spaces Is Not A Fence'],
  );
  for (const section of sections) {
    assert.ok(doc.slice(section.offset).startsWith(`# ${section.title}`));
  }
});

test('preserves exact offsets with CRLF line endings and treats unclosed fences as extending to EOF', t => {
  const store = openMemoryStore(t);
  const crlfDoc = [
    '# First Section',
    '```bash',
    '# fake crlf comment',
    'echo ok',
    '```',
    '# Second Section',
    '~~~python',
    '# unclosed fence comment 1',
    '# unclosed fence comment 2',
  ].join('\r\n');

  const sections = extractMarkdownSections(crlfDoc);
  assert.deepEqual(
    sections.map(section => section.title),
    ['First Section', 'Second Section'],
  );
  assert.equal(sections[0]!.offset, crlfDoc.indexOf('# First Section'));
  assert.equal(sections[1]!.offset, crlfDoc.indexOf('# Second Section'));

  const imported = store.importSource(GROUP, {
    key: 'crlf-unclosed',
    title: 'CRLF Unclosed Guide',
    kind: 'local',
    text: crlfDoc,
  });
  assert.equal(imported.chunks, 2);

  const firstHits = store.retrieve(GROUP, 'fake crlf comment', 1);
  assert.equal(firstHits.length, 1);
  assert.ok(firstHits[0]!.locator.startsWith('First Section · '));
  assert.ok(firstHits[0]!.text.includes('# fake crlf comment'));

  const secondHits = store.retrieve(GROUP, 'unclosed fence comment', 1);
  assert.equal(secondHits.length, 1);
  assert.ok(secondHits[0]!.locator.startsWith('Second Section · '));
  assert.ok(secondHits[0]!.text.includes('# unclosed fence comment 1'));
  assert.ok(secondHits[0]!.text.includes('# unclosed fence comment 2'));
});

test('extractDocumentSections ignores structural and standalone title lines inside fences', () => {
  const longParagraph = 'Detailed operational guidance explaining rollout verification checks and rollback triggers in production environments. '.repeat(20);
  const doc = [
    'Architecture Overview',
    longParagraph,
    '```text',
    '1. Fake Numbered Step',
    '2. Another Fake Step',
    '',
    'FAKE ALL CAPS HEADING',
    '',
    'Fake Standalone Title',
    longParagraph,
    '```',
    '',
    'Deployment Checklist',
    longParagraph,
  ].join('\n');

  const sections = extractDocumentSections(doc);
  assert.deepEqual(
    sections.map(section => section.title),
    ['Architecture Overview', 'Deployment Checklist'],
  );
  for (const section of sections) {
    assert.equal(doc.slice(section.offset, section.offset + section.title.length), section.title);
  }
});

test('KnowledgeStore still splits an oversized fenced code block under the real heading', t => {
  const store = openMemoryStore(t);
  const longLine = 'x'.repeat(900);
  const doc = [
    '# Large Snippet',
    '```python',
    '# top_snippet_comment',
    longLine,
    longLine,
    longLine,
    longLine,
    '# bottom_snippet_comment',
    '```',
  ].join('\n');

  const imported = store.importSource(GROUP, {
    key: 'large-snippet',
    title: 'Large Snippet Guide',
    kind: 'local',
    text: doc,
  });
  assert.ok(imported.chunks >= 2);

  const topHits = store.retrieve(GROUP, 'top_snippet_comment', 2);
  assert.equal(topHits.length, 1);
  assert.ok(topHits[0]!.locator.startsWith('Large Snippet · '));
  assert.ok(topHits[0]!.text.includes('# top_snippet_comment'));

  const bottomHits = store.retrieve(GROUP, 'bottom_snippet_comment', 2);
  assert.equal(bottomHits.length, 1);
  assert.ok(bottomHits[0]!.locator.startsWith('Large Snippet · '));
  assert.ok(bottomHits[0]!.text.includes('# bottom_snippet_comment'));
});
