import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { groupScope, parseGroupScopes, type GroupScope } from '../agent/domain.ts';

export interface QqbotMcpConfig {
  readonly database: string;
  readonly group: GroupScope;
  readonly groups?: readonly GroupScope[];
  readonly groupAliases?: Readonly<Record<string, GroupScope>>;
  readonly readonly: boolean;
  readonly inventoryPath?: string;
  readonly captureDir?: string;
  readonly evalDraftsDir?: string;
}

export function configuredMcpGroups(config: Pick<QqbotMcpConfig, 'group' | 'groups'>): readonly GroupScope[] {
  if (!config.groups?.length) return [config.group];
  return config.groups.includes(config.group) ? config.groups : [config.group, ...config.groups];
}

export function resolveMcpGroup(
  config: Pick<QqbotMcpConfig, 'group' | 'groups' | 'groupAliases'>,
  requested?: string,
): GroupScope {
  if (requested === undefined) return config.group;
  const trimmed = requested.trim();
  const allowed = configuredMcpGroups(config);
  if (config.groupAliases) {
    let mapped: GroupScope | undefined;
    if (Object.hasOwn(config.groupAliases, trimmed)) {
      mapped = config.groupAliases[trimmed];
    } else {
      const lower = trimmed.toLowerCase();
      for (const [alias, target] of Object.entries(config.groupAliases)) {
        if (alias.toLowerCase() === lower) {
          mapped = target;
          break;
        }
      }
    }
    if (mapped !== undefined) {
      if (!allowed.includes(mapped)) {
        throw new Error(`Group "${mapped}" is outside the configured MCP whitelist`);
      }
      return mapped;
    }
  }
  const target = groupScope(trimmed);
  if (!allowed.includes(target)) {
    throw new Error(`Group "${target}" is outside the configured MCP whitelist`);
  }
  return target;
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
  group: z.string().min(1).max(64).optional(),
  groups: z.array(z.string().min(1).max(64)).min(1).max(32).optional(),
  groupAliases: z.record(z.string().min(1).max(64), z.string().min(1).max(64)).optional(),
  selfId: z.string().min(1).max(20).optional(),
  logDirectory: localPathSchema.optional(),
  stateDirectory: localPathSchema.optional(),
  acceptanceCasePath: localPathSchema.optional(),
}).strict();

function resolveGroupList(primaryRaw: string | undefined, listRaw: string | readonly string[] | undefined, primaryLabel: string): {
  readonly group: GroupScope;
  readonly groups: readonly GroupScope[];
} {
  if (!primaryRaw && !listRaw) {
    throw new Error('At least one group scope is required');
  }
  if (listRaw !== undefined) {
    const groups = parseGroupScopes(listRaw);
    if (primaryRaw !== undefined) {
      const primary = groupScope(primaryRaw);
      if (!groups.includes(primary)) throw new Error(`${primaryLabel} must be included in groups`);
      return { group: primary, groups };
    }
    return { group: groups[0]!, groups };
  }
  const single = groupScope(primaryRaw!);
  return { group: single, groups: [single] };
}

function assertValidAliasKey(rawKey: string): string {
  const key = rawKey.trim();
  if (
    !key
    || key.length > 64
    || hasControlChars(key)
    || key.includes(':')
    || key.includes('/')
    || key.includes('\\')
    || key.includes('=')
  ) {
    throw new Error(`Invalid group alias key "${rawKey}"`);
  }
  return key;
}

function parseGroupAliases(
  raw: unknown,
  allowedGroups: readonly GroupScope[],
): Readonly<Record<string, GroupScope>> | undefined {
  if (raw === undefined) return undefined;
  let entries: Array<[string, unknown]>;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith('{')) {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('groupAliases JSON must be a plain object');
      }
      entries = Object.entries(parsed);
    } else {
      entries = trimmed.split(',').map(part => {
        const segment = part.trim();
        const eqIdx = segment.indexOf('=');
        if (eqIdx <= 0) {
          throw new Error(`Invalid groupAliases entry "${part}" (expected alias=groupId)`);
        }
        return [segment.slice(0, eqIdx), segment.slice(eqIdx + 1)];
      });
    }
  } else if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    entries = Object.entries(raw);
  } else {
    throw new Error('groupAliases must be an object or alias=groupId list');
  }

  if (entries.length === 0) return undefined;
  if (entries.length > 32) {
    throw new Error('groupAliases supports at most 32 entries');
  }

  const result: Record<string, GroupScope> = {};
  const seenLower = new Set<string>();
  for (const [rawKey, rawVal] of entries) {
    const key = assertValidAliasKey(rawKey);
    const lower = key.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(`Duplicate group alias "${key}"`);
    }
    seenLower.add(lower);
    if (typeof rawVal !== 'string') {
      throw new Error(`Group alias "${key}" target must be a string`);
    }
    const target = groupScope(rawVal);
    if (!allowedGroups.includes(target)) {
      throw new Error(`Group alias "${key}" targets "${target}" outside the configured MCP whitelist`);
    }
    result[key] = target;
  }
  return result;
}

function loadManifestTarget(manifestPath: string): {
  readonly database: string;
  readonly group: GroupScope;
  readonly groups: readonly GroupScope[];
  readonly groupAliases?: Readonly<Record<string, GroupScope>>;
} {
  const resolved = assertLocalPath(manifestPath, 'manifest');
  const stat = statSync(resolved);
  if (!stat.isFile() || stat.size > 65_536) throw new Error('Invalid deployment manifest file');
  const parsed = deploymentManifestSchema.parse(JSON.parse(readFileSync(resolved, 'utf8')));
  // Intentionally extract only database and group scopes; never read or execute configPath.
  const targetGroups = resolveGroupList(parsed.group, parsed.groups, 'manifest.group');
  const groupAliases = parseGroupAliases(parsed.groupAliases, targetGroups.groups);
  return {
    database: assertLocalPath(parsed.database, 'manifest.database'),
    ...targetGroups,
    ...(groupAliases ? { groupAliases } : {}),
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
      groups: { type: 'string' },
      'group-aliases': { type: 'string' },
      readonly: { type: 'boolean' },
      inventory: { type: 'string' },
      'capture-dir': { type: 'string' },
      'eval-drafts-dir': { type: 'string' },
    },
  });
  if (positionals.length > 0) throw new Error('qqbot-mcp does not accept positional arguments');
  if (values.help) return { help: true };

  const hasManifestFlag = values.manifest !== undefined;
  const hasDbOrGroupFlag =
    values.db !== undefined
    || values.group !== undefined
    || values.groups !== undefined
    || values['group-aliases'] !== undefined;
  if (hasManifestFlag && hasDbOrGroupFlag) {
    throw new Error('Specify either --manifest or --db/--group/--groups/--group-aliases, not both');
  }

  let database: string;
  let group: GroupScope;
  let groups: readonly GroupScope[];
  let groupAliases: Readonly<Record<string, GroupScope>> | undefined;
  const manifestSource = values.manifest ?? (!hasDbOrGroupFlag ? env.QQBOT_MCP_MANIFEST : undefined);
  if (manifestSource) {
    const target = loadManifestTarget(manifestSource);
    database = target.database;
    group = target.group;
    groups = target.groups;
    groupAliases = target.groupAliases;
  } else {
    const dbSource = values.db ?? env.QQBOT_MCP_DB;
    const groupSource = values.group ?? env.QQBOT_MCP_GROUP;
    const groupsSource = values.groups ?? env.QQBOT_MCP_GROUPS;
    if (!dbSource || (!groupSource && !groupsSource)) {
      throw new Error('Target scope is required: pass --manifest <deployment.json> or --db <file> --group|--groups <id>');
    }
    database = assertLocalPath(dbSource, 'database');
    const resolved = resolveGroupList(groupSource, groupsSource, '--group');
    group = resolved.group;
    groups = resolved.groups;
    groupAliases = parseGroupAliases(values['group-aliases'] ?? env.QQBOT_MCP_GROUP_ALIASES, groups);
  }

  const inventoryRaw = values.inventory ?? env.QQBOT_MCP_INVENTORY;
  const captureRaw = values['capture-dir'] ?? env.QQBOT_MCP_CAPTURE_DIR;
  const evalDraftsRaw = values['eval-drafts-dir'] ?? env.QQBOT_MCP_EVAL_DRAFTS_DIR;
  return {
    help: false,
    config: {
      database,
      group,
      groups,
      ...(groupAliases && Object.keys(groupAliases).length > 0 ? { groupAliases } : {}),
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
