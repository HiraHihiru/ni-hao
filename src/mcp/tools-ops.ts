import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { diagnose } from '../ops/diagnostics.ts';
import { inspectCapture } from '../ops/trace-inspect.ts';
import { type QqbotMcpConfig, resolveConfinedFilename, resolveMcpGroup } from './config.ts';
import { buildOpsHealthReport, type QqbotMcpDeps, runToolSafely } from './shared.ts';

function isSignedMessageId(value: string): boolean {
  const start = value.startsWith('-') ? 1 : 0;
  const digits = value.slice(start);
  if (digits.length < 1 || digits.length > 20) return false;
  for (let i = 0; i < digits.length; i++) {
    const code = digits.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return false;
  }
  return true;
}

function listCaptureFiles(captureDir: string) {
  const entries = readdirSync(captureDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.json'));
  const stats = entries.map(entry => {
    const info = statSync(join(captureDir, entry.name));
    return {
      name: entry.name,
      bytes: info.size,
      updatedAt: new Date(info.mtimeMs).toISOString(),
      mtimeMs: info.mtimeMs,
    };
  }).sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  return {
    total: stats.length,
    files: stats.slice(0, 50).map(({ name, bytes, updatedAt }) => ({ name, bytes, updatedAt })),
  };
}

export function registerOpsTools(server: McpServer, config: QqbotMcpConfig, deps: QqbotMcpDeps): void {
  server.registerTool('ops_health', {
    title: 'Inspect QQBot Runtime and Database Health',
    description: 'Read-only health summary combining SQLite integrity/row counts, runtime heartbeat freshness, and optional static services preflight.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => runToolSafely(() => buildOpsHealthReport(config, deps)));

  server.registerTool('ops_diagnose_message', {
    title: 'Diagnose Single Message Lifecycle',
    description: 'Read-only diagnostic report for one OneBot messageId in a whitelisted group (ledger state, stage events, modelProgress, sendDiagnostic, safe failure categories).',
    inputSchema: {
      group: z.string().trim().min(1).max(64).optional().describe('Optional target QQ group ID or configured alias (defaults to primary bound group; must be inside the configured MCP whitelist).'),
      messageId: z.string().trim().min(1).max(21).refine(isSignedMessageId, 'messageId must be a numeric OneBot message ID'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async input => runToolSafely(() => diagnose(config.database, resolveMcpGroup(config, input.group), input.messageId, deps.runtimeDeps)));

  server.registerTool('ops_trace_summary', {
    title: 'Inspect Redacted Trace Summary',
    description: 'Read-only trace summary inside the configured --capture-dir. Lists capture JSON filenames when file is omitted, or returns content-free summary for one filename.',
    inputSchema: {
      file: z.string().trim().min(1).max(200).optional().describe('Bare capture .json filename inside --capture-dir. Omit to list available files.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async input => runToolSafely(() => {
    if (!config.captureDir) {
      throw new Error('Capture directory is not configured (--capture-dir)');
    }
    if (!input.file) {
      return listCaptureFiles(config.captureDir);
    }
    const resolved = resolveConfinedFilename(config.captureDir, input.file, '.json');
    return JSON.parse(inspectCapture(resolved, { content: false })) as unknown;
  }));
}
