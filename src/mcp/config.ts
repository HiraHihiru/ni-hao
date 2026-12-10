import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { groupScope, type GroupScope } from '../agent/domain.ts';

export interface QqbotMcpConfig {
  readonly database: string;
  readonly group: GroupScope;
  readonly readonly: boolean;
  readonly inventoryPath?: string;
  readonly captureDir?: string;
  readonly evalDraftsDir?: string;
}

export type ParsedMcpArgs =
  | { readonly help: true }
  | { readonly help: false; readonly config: QqbotMcpConfig };

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function assertLocalPath(raw: string, label: string): string {
  const value = raw.trim();
  if (!value || value.length > 1024 || hasControlChars(value) || value.includes('://')) {
    throw new Error(`Invalid ${label}`);
  }
  if (value.startsWith('\\\\') || value.startsWith('//') || !isAbsolute(value)) {
    throw new Error(`${label} must be an absolute local non-UNC path`);
  }
  return resolve(value);
}

const localPathSchema = z.string().min(1).max(1024).refine(
  value => isAbsolute(value) && !value.startsWith('\\\\') && !value.startsWith('//') && !hasControlChars(value) && !value.includes('://'),
  'Expected absolute local path',
);

const deploymentManifestSchema = z.object({
  schemaVersion: z.literal(1),
  deploymentId: z.string().min(1).max(120).optional(),
  applicationRoot: localPathSchema.optional(),
  configPath: localPathSchema.optional(),
  database: localPathSchema,
  group: z.string().min(1).max(64),
  selfId: z.string().min(1).max(20).optional(),
  logDirectory: localPathSchema.optional(),
  stateDirectory: localPathSchema.optional(),
  acceptanceCasePath: localPathSchema.optional(),
}).strict();

function loadManifestTarget(manifestPath: string): { readonly database: string; readonly group: GroupScope } {
  const resolved = assertLocalPath(manifestPath, 'manifest');
  const stat = statSync(resolved);
  if (!stat.isFile() || stat.size > 65_536) throw new Error('Invalid deployment manifest file');
  const parsed = deploymentManifestSchema.parse(JSON.parse(readFileSync(resolved, 'utf8')));
  // Intentionally extract only database and group; never read or execute configPath.
  return {
    database: assertLocalPath(parsed.database, 'manifest.database'),
    group: groupScope(parsed.group),
  };
}

function parseBoolEnv(raw: string | undefined): boolean {
  const normalized = raw?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

export function parseMcpArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): ParsedMcpArgs {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      help: { type: 'boolean' },
      manifest: { type: 'string' },
      db: { type: 'string' },
      group: { type: 'string' },
      readonly: { type: 'boolean' },
      inventory: { type: 'string' },
      'capture-dir': { type: 'string' },
      'eval-drafts-dir': { type: 'string' },
    },
  });
  if (positionals.length > 0) throw new Error('qqbot-mcp does not accept positional arguments');
  if (values.help) return { help: true };

  const hasManifestFlag = values.manifest !== undefined;
  const hasDbOrGroupFlag = values.db !== undefined || values.group !== undefined;
  if (hasManifestFlag && hasDbOrGroupFlag) {
    throw new Error('Specify either --manifest or --db/--group, not both');
  }

  let database: string;
  let group: GroupScope;
  const manifestSource = values.manifest ?? (!hasDbOrGroupFlag ? env.QQBOT_MCP_MANIFEST : undefined);
  if (manifestSource) {
    const target = loadManifestTarget(manifestSource);
    database = target.database;
    group = target.group;
  } else {
    const dbSource = values.db ?? env.QQBOT_MCP_DB;
    const groupSource = values.group ?? env.QQBOT_MCP_GROUP;
    if (!dbSource || !groupSource) {
      throw new Error('Target scope is required: pass --manifest <deployment.json> or --db <file> --group <id>');
    }
    database = assertLocalPath(dbSource, 'database');
    group = groupScope(groupSource);
  }

  const inventoryRaw = values.inventory ?? env.QQBOT_MCP_INVENTORY;
  const captureRaw = values['capture-dir'] ?? env.QQBOT_MCP_CAPTURE_DIR;
  const evalDraftsRaw = values['eval-drafts-dir'] ?? env.QQBOT_MCP_EVAL_DRAFTS_DIR;
  return {
    help: false,
    config: {
      database,
      group,
      readonly: Boolean(values.readonly ?? parseBoolEnv(env.QQBOT_MCP_READONLY)),
      ...(inventoryRaw ? { inventoryPath: assertLocalPath(inventoryRaw, 'inventory') } : {}),
      ...(captureRaw ? { captureDir: assertLocalPath(captureRaw, 'capture-dir') } : {}),
      ...(evalDraftsRaw ? { evalDraftsDir: assertLocalPath(evalDraftsRaw, 'eval-drafts-dir') } : {}),
    },
  };
}

export function parseMcpConfig(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): QqbotMcpConfig {
  const parsed = parseMcpArgs(argv, env);
  if (parsed.help) throw new Error('Unexpected --help flag');
  return parsed.config;
}

export function resolveConfinedFilename(baseDir: string, filename: string, requiredSuffix: string): string {
  const trimmed = filename.trim();
  if (
    !trimmed
    || trimmed.length > 200
    || hasControlChars(trimmed)
    || trimmed === '.'
    || trimmed === '..'
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed.includes(':')
    || basename(trimmed) !== trimmed
    || !trimmed.toLowerCase().endsWith(requiredSuffix.toLowerCase())
  ) {
    throw new Error('Invalid confined filename');
  }
  const realBase = realpathSync(baseDir);
  const candidate = join(realBase, trimmed);
  const realCandidate = realpathSync(candidate);
  const rel = relative(realBase, realCandidate);
  if (!rel || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../') || isAbsolute(rel)) {
    throw new Error('File escapes configured base directory');
  }
  if (!statSync(realCandidate).isFile()) {
    throw new Error('Target is not a regular file');
  }
  return realCandidate;
}
