import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  fetchLinkUrls,
  importMarkdownContent,
  importQaRecords,
  persistFetchedLinkUrls,
} from '../knowledge/importer.ts';
import { importNotionSnapshotObject } from '../knowledge/notion-snapshot.ts';
import { resolveMcpGroup, type QqbotMcpConfig } from './config.ts';
import { type QqbotMcpDeps, runToolSafely, withReadonlyKnowledgeStore, withWritableKnowledgeStore } from './shared.ts';

const visibilityEnum = z.enum(['private', 'public']);
const statusEnum = z.enum(['draft', 'verified', 'rejected']);
const sourceTypeEnum = z.enum(['document', 'qa', 'web', 'notion', 'pdf', 'group-distilled']);
const groupParam = z.string().trim().min(1).max(64).optional().describe('Optional target QQ group ID or configured alias (defaults to primary bound group; must be inside the configured MCP whitelist).');

const kbImportInputSchema = z.object({
  group: groupParam,
  format: z.enum(['markdown', 'qa', 'urls', 'notion_pages']).describe('Import payload format.'),
  key: z.string().trim().min(1).max(160).optional().describe('Idempotent source key (required for markdown and qa).'),
  title: z.string().trim().min(1).max(160).optional().describe('Document or QA collection title (required for markdown and qa).'),
  markdown: z.string().min(1).max(4_000_000).optional().describe('Markdown or plain text content (required for format=markdown).'),
  origin: z.string().trim().min(1).max(300).optional().describe('Optional human-readable origin label for format=markdown.'),
  records: z.array(z.object({
    question: z.string().min(1).max(500),
    answer: z.string().min(1).max(16_000),
    origin: z.string().max(1000).optional(),
  }).strict()).min(1).max(100).optional().describe('Q&A pairs (required for format=qa).'),
  urls: z.array(z.string().min(1).max(2048)).min(1).max(20).optional().describe('Public HTTPS URLs to fetch and import as public web sources (required for format=urls).'),
  fetchedAt: z.string().min(1).max(64).optional().describe('Optional ISO-8601 snapshot timestamp for format=notion_pages.'),
  pages: z.array(z.object({
    id: z.string().min(32).max(36),
    title: z.string().min(1).max(160),
    url: z.string().min(1).max(2048),
    lastEditedAt: z.string().min(1).max(64),
    markdown: z.string().min(1).max(4_000_000),
  }).strict()).min(1).max(20).optional().describe('Notion pages payload (required for format=notion_pages).'),
  visibility: visibilityEnum.optional().describe('Target visibility (defaults to private; public triggers strict DLP checks; urls are always public).'),
}).strict();

type KbImportInput = z.infer<typeof kbImportInputSchema>;

async function executeKbImport(config: QqbotMcpConfig, deps: QqbotMcpDeps, input: KbImportInput) {
  const targetGroup = resolveMcpGroup(config, input.group);
  if (input.format === 'urls') {
    if (!input.urls?.length) throw new Error('urls is required when format is urls');
    const fetched = await fetchLinkUrls(input.urls, deps.fetcher);
    return withWritableKnowledgeStore(config.database, store =>
      persistFetchedLinkUrls(store, targetGroup, fetched), deps.readonlyPool);
  }
  if (input.format === 'markdown') {
    if (!input.key || !input.title || !input.markdown) throw new Error('key, title, and markdown are required when format is markdown');
    return withWritableKnowledgeStore(config.database, store =>
      importMarkdownContent(store, targetGroup, { key: input.key!, title: input.title!, markdown: input.markdown!, visibility: input.visibility, origin: input.origin }), deps.readonlyPool);
  }
  if (input.format === 'qa') {
    if (!input.key || !input.title || !input.records?.length) throw new Error('key, title, and records are required when format is qa');
    return withWritableKnowledgeStore(config.database, store =>
      importQaRecords(store, targetGroup, { key: input.key!, title: input.title!, records: input.records, visibility: input.visibility }), deps.readonlyPool);
  }
  if (!input.pages?.length) throw new Error('pages is required when format is notion_pages');
  const fetchedAt = input.fetchedAt ?? new Date((deps.now ?? Date.now)()).toISOString();
  return withWritableKnowledgeStore(config.database, store =>
    importNotionSnapshotObject(store, targetGroup, { version: 1, fetchedAt, pages: input.pages }, { visibility: input.visibility }), deps.readonlyPool);
}

export function registerKnowledgeTools(server: McpServer, config: QqbotMcpConfig, deps: QqbotMcpDeps): void {
  server.registerTool('kb_search', {
    title: 'Search Group Knowledge Base',
    description: 'Search verified knowledge chunks for a whitelisted QQ group (defaults to primary bound group). Defaults to private clearance; pass clearance="public" to restrict to public sources.',
    inputSchema: {
      group: groupParam,
      query: z.string().trim().min(1).max(500).describe('Search query text.'),
      limit: z.number().int().min(1).max(8).optional().describe('Maximum matching chunks to return (1-8, default 4).'),
      clearance: visibilityEnum.optional().describe('Visibility filter: private (all verified sources, default) or public (public sources only).'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async input => runToolSafely(() => withReadonlyKnowledgeStore(config.database, store => {
    const targetGroup = resolveMcpGroup(config, input.group);
    const clearance = input.clearance ?? 'private';
    const hits = store.retrieve(targetGroup, input.query, input.limit ?? 4, clearance);
    return {
      group: targetGroup,
      clearance,
      count: hits.length,
      results: hits.map(hit => ({
        evidenceId: hit.id,
        sourceId: hit.id.split(':')[0] ?? hit.id,
        title: hit.title,
        locator: hit.locator,
        text: hit.text,
        kind: hit.kind,
        visibility: hit.visibility ?? (hit.kind === 'web' ? 'public' : 'private'),
        ...(hit.url ? { url: hit.url } : {}),
        ...(hit.origin ? { origin: hit.origin } : {}),
      })),
    };
  }, deps.readonlyPool)));

  server.registerTool('kb_list_sources', {
    title: 'List Group Knowledge Sources',
    description: 'List imported knowledge sources for a whitelisted group with optional status, visibility, sourceType filters and pagination.',
    inputSchema: {
      group: groupParam,
      status: statusEnum.optional().describe('Filter by review status (draft, verified, rejected).'),
      visibility: visibilityEnum.optional().describe('Filter by visibility (private, public).'),
      sourceType: sourceTypeEnum.optional().describe('Filter by source type.'),
      offset: z.number().int().min(0).optional().describe('Pagination offset (default 0).'),
      limit: z.number().int().min(1).max(50).optional().describe('Maximum items per page (1-50, default 20).'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async input => runToolSafely(() => withReadonlyKnowledgeStore(config.database, store => {
    const { group: requestedGroup, ...filters } = input;
    const targetGroup = resolveMcpGroup(config, requestedGroup);
    return {
      group: targetGroup,
      ...store.listSources(targetGroup, filters),
    };
  }, deps.readonlyPool)));

  server.registerTool('kb_get_source', {
    title: 'Read Knowledge Source Content',
    description: 'Read metadata and paginated text content of a specific sourceId in a whitelisted group.',
    inputSchema: {
      group: groupParam,
      sourceId: z.string().trim().min(1).max(64).describe('Source identifier returned by kb_list_sources or kb_search.'),
      offset: z.number().int().min(0).optional().describe('Character offset for pagination (default 0).'),
      maxChars: z.number().int().min(200).max(32_000).optional().describe('Maximum characters to return per call (200-32000, default 12000).'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async input => runToolSafely(() => withReadonlyKnowledgeStore(config.database, store => {
    const targetGroup = resolveMcpGroup(config, input.group);
    const source = store.readSource(targetGroup, input.sourceId, { offset: input.offset, maxChars: input.maxChars });
    if (!source) throw new Error(`Source not found: ${input.sourceId}`);
    const links = store.listSourceLinks(targetGroup, { sourceId: input.sourceId });
    return { group: targetGroup, ...source, ...(links.length > 0 ? { links } : {}) };
  }, deps.readonlyPool)));

  if (config.readonly) return;

  server.registerTool('kb_import', {
    title: 'Import Knowledge Content',
    description: 'Import structured markdown, Q&A records, public URLs, or Notion pages into a whitelisted group knowledge base with idempotent keys and DLP checks.',
    inputSchema: kbImportInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async input => runToolSafely(() => executeKbImport(config, deps, input)));

  server.registerTool('kb_set_source_status', {
    title: 'Update Knowledge Source Status',
    description: 'Update status (draft/verified/rejected) and optionally visibility (private/public with DLP check) for a source in a whitelisted group.',
    inputSchema: {
      group: groupParam,
      sourceId: z.string().trim().min(1).max(64).describe('Target source ID.'),
      status: statusEnum.describe('Target status.'),
      visibility: visibilityEnum.optional().describe('Optional target visibility (public requires passing DLP checks).'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async input => runToolSafely(() => withWritableKnowledgeStore(config.database, store => {
    const targetGroup = resolveMcpGroup(config, input.group);
    const result = store.updateSourceStatus(targetGroup, input.sourceId, input.status, input.visibility);
    if (!result.updated) throw new Error(`Source not found: ${input.sourceId}`);
    return { group: targetGroup, sourceId: input.sourceId, ...result };
  }, deps.readonlyPool)));
}
