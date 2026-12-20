import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { runDream } from '../ops/dream-engine.ts';
import { configuredDreamModelConfig, DemoDreamModel, OpenAIDreamModel } from '../ops/dream-model.ts';
import { approveDreamItem, listDreamItems, rejectDreamItem } from '../ops/dream-review.ts';
import { resolveMcpGroup, type QqbotMcpConfig } from './config.ts';
import { type QqbotMcpDeps, runToolSafely, withReadonlyDreamStores, withWritableDreamStores } from './shared.ts';

const dreamStatusEnum = z.enum(['pending', 'approved', 'rejected']);
const dreamKindEnum = z.enum(['gap-fill-kb', 'gap-promote-eval', 'group-distill', 'source-tag-enrich']);
const visibilityEnum = z.enum(['private', 'public']);
const groupParam = z.string().trim().min(1).max(64).optional().describe('Optional target QQ group ID or configured alias (defaults to primary bound group; must be inside the configured MCP whitelist).');

export function registerDreamTools(server: McpServer, config: QqbotMcpConfig, deps: QqbotMcpDeps): void {
  server.registerTool('dream_list_queue', {
    title: 'List Dreaming Review Queue',
    description: 'List Dreaming review items (pending/approved/rejected) and open knowledge gap counts for a whitelisted group.',
    inputSchema: {
      group: groupParam,
      status: dreamStatusEnum.optional().describe('Filter items by review status (default pending).'),
      kind: dreamKindEnum.optional().describe('Optional filter by dream item kind.'),
      limit: z.number().int().min(1).max(100).optional().describe('Maximum items to return (1-100, default 20).'),
      gapSinceHours: z.number().int().min(1).max(720).optional().describe('Optional lookback window in hours for open knowledge gap counts.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async input => runToolSafely(() => withReadonlyDreamStores(config.database, (store, dreamStore) => {
    const targetGroup = resolveMcpGroup(config, input.group);
    const status = input.status ?? 'pending';
    const items = listDreamItems(dreamStore, targetGroup, { status, kind: input.kind, limit: input.limit ?? 20 });
    const now = (deps.now ?? Date.now)();
    const after = input.gapSinceHours !== undefined ? Math.max(0, now - input.gapSinceHours * 60 * 60 * 1000) : undefined;
    const openGaps = store.gaps.summarizeOpen(targetGroup, after !== undefined ? { after } : {});
    return {
      group: targetGroup,
      status,
      count: items.length,
      openGaps,
      items,
    };
  }, deps.readonlyPool)));

  if (config.readonly) return;

  server.registerTool('dream_run', {
    title: 'Run Offline Dreaming Analysis',
    description: 'Run bounded, anonymized offline Dreaming analysis on open gaps and recent group messages for a whitelisted group. Defaults to dryRun=true; optional includeReport returns redacted Markdown inline without writing files.',
    inputSchema: {
      group: groupParam,
      mode: z.enum(['all', 'gaps', 'group']).optional().describe('Analysis scope: all (default), gaps, or group.'),
      sinceHours: z.number().int().min(1).max(720).optional().describe('Lookback window in hours (default 24).'),
      maxMessages: z.number().int().min(1).max(500).optional().describe('Max group messages to scan (1-500, default 200).'),
      maxGaps: z.number().int().min(1).max(200).optional().describe('Max open gaps to scan (1-200, default 100).'),
      maxLlmCalls: z.number().int().min(1).max(10).optional().describe('Max Dream LLM calls (1-10, default 4).'),
      dryRun: z.boolean().optional().describe('Preview only without writing dream items or marking gaps triaged (default true).'),
      demo: z.boolean().optional().describe('Use synthetic DemoDreamModel instead of live LLM (default false).'),
      includeReport: z.boolean().optional().describe('Include redacted daily report Markdown inline in the response (default false).'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async input => runToolSafely(() => withWritableDreamStores(config.database, async (store, dreamStore) => {
    const targetGroup = resolveMcpGroup(config, input.group);
    const model = input.demo
      ? new DemoDreamModel()
      : deps.dreamModel ?? new OpenAIDreamModel(configuredDreamModelConfig(deps.env ?? process.env));
    const report = await runDream({
      store,
      dreamStore,
      model,
      group: targetGroup,
      mode: input.mode ?? 'all',
      sinceMs: (input.sinceHours ?? 24) * 60 * 60 * 1000,
      ...(input.maxMessages !== undefined ? { maxMessages: input.maxMessages } : {}),
      ...(input.maxGaps !== undefined ? { maxGaps: input.maxGaps } : {}),
      ...(input.maxLlmCalls !== undefined ? { maxLlmCalls: input.maxLlmCalls } : {}),
      dryRun: input.dryRun ?? true,
      includeReport: input.includeReport ?? false,
      ...(deps.now ? { now: deps.now() } : {}),
    });
    return { ...report, modelMode: input.demo ? 'synthetic-offline-demo' : 'live-dream-model' };
  }, deps.readonlyPool)));

  server.registerTool('dream_review', {
    title: 'Approve or Reject Dream Item',
    description: 'Approve or reject a pending Dream item for a whitelisted group. Supports optional title/markdown revisions on KB drafts (re-redacted and DLP-checked) and returns promote-eval JSON artifacts inline (plus writes to --eval-drafts-dir if configured).',
    inputSchema: {
      group: groupParam,
      action: z.enum(['approve', 'reject']).describe('Review decision.'),
      itemId: z.string().trim().min(1).max(64).describe('Dream item ID to review.'),
      visibility: visibilityEnum.optional().describe('Target visibility when approving KB/distill drafts (default private; public enforces DLP).'),
      reviewer: z.string().trim().min(1).max(80).optional().describe('Reviewer label (default admin).'),
      title: z.string().trim().min(1).max(160).optional().describe('Optional revised title when approving gap-fill-kb or group-distill.'),
      markdown: z.string().trim().min(1).max(24_000).optional().describe('Optional revised markdown when approving gap-fill-kb or group-distill.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async input => runToolSafely(() => withWritableDreamStores(config.database, (store, dreamStore) => {
    const targetGroup = resolveMcpGroup(config, input.group);
    if (input.action === 'reject') {
      if (input.title !== undefined || input.markdown !== undefined || input.visibility !== undefined) {
        throw new Error('title, markdown, and visibility are only valid when action is approve');
      }
      return rejectDreamItem({
        store,
        dreamStore,
        group: targetGroup,
        itemId: input.itemId,
        reviewer: input.reviewer,
        ...(deps.now ? { now: deps.now() } : {}),
      });
    }
    return approveDreamItem({
      store,
      dreamStore,
      group: targetGroup,
      itemId: input.itemId,
      visibility: input.visibility,
      reviewer: input.reviewer,
      title: input.title,
      markdown: input.markdown,
      inlineArtifacts: true,
      ...(config.evalDraftsDir ? { outPath: config.evalDraftsDir } : {}),
      ...(deps.now ? { now: deps.now() } : {}),
    });
  }, deps.readonlyPool)));
}
