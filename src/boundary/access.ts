export type UserRole = 'admin' | 'trusted' | 'member';
export type SourceVisibility = 'private' | 'public';
export type SourceStatus = 'draft' | 'verified' | 'rejected';
export type SourceType = 'document' | 'qa' | 'web' | 'notion' | 'pdf' | 'group-distilled';
export type ChannelClearance = 'public' | 'private';
export type RecentGroupTaintMode = 'balanced' | 'strict';
export type GroupChatSearchPolicy = 'allowed' | 'forbidden';
export const DEFAULT_RECENT_GROUP_MAX_MINUTES = 120;
export const DEFAULT_GROUP_MESSAGE_RETENTION_DAYS = 30;

export interface GroupAccessOverride {
  readonly channelClearance?: ChannelClearance;
  readonly publicWeb?: 'allowed' | 'forbidden';
  readonly recentGroupMaxMinutes?: number;
  readonly recentGroupTaintMode?: RecentGroupTaintMode;
  readonly groupChatSearch?: GroupChatSearchPolicy;
}

export interface AccessConfig {
  readonly adminIds?: ReadonlySet<string>;
  readonly trustedIds?: ReadonlySet<string>;
  readonly channelClearance?: ChannelClearance;
  readonly publicWeb?: 'allowed' | 'forbidden';
  readonly recentGroupMaxMinutes?: number;
  readonly recentGroupTaintMode?: RecentGroupTaintMode;
  readonly groupChatSearch?: GroupChatSearchPolicy;
  readonly groupOverrides?: Readonly<Record<string, GroupAccessOverride>>;
}

export function parseIdentitySet(raw: string | undefined): ReadonlySet<string> {
  if (!raw || !raw.trim()) return new Set();
  const tokens = raw.trim().split(/[\s,;]+/u).filter(Boolean);
  for (const token of tokens) {
    if (!/^\d{1,20}$/u.test(token)) {
      throw new Error(`Invalid user identity in access list: ${token}`);
    }
  }
  return new Set(tokens);
}

export function parseChannelClearance(raw: string | undefined): ChannelClearance {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return 'private';
  if (normalized === 'public' || normalized === 'private') return normalized;
  throw new Error('QQBOT_CHANNEL_CLEARANCE must be public or private');
}

export function parseSourceVisibility(raw: string | undefined): SourceVisibility {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'public' || normalized === 'private') return normalized;
  throw new Error('Source visibility must be public or private');
}

export function resolveUserRole(senderId: string | undefined, config?: AccessConfig): UserRole {
  if (!senderId) return 'member';
  if (config?.adminIds?.has(senderId)) return 'admin';
  if (config?.trustedIds?.has(senderId)) return 'trusted';
  return 'member';
}

export function parseRecentGroupMaxMinutes(raw: string | undefined): number {
  const normalized = raw?.trim();
  if (!normalized) return DEFAULT_RECENT_GROUP_MAX_MINUTES;
  if (!/^\d{1,4}$/u.test(normalized)) throw new Error('QQBOT_RECENT_GROUP_MAX_MINUTES must be an integer between 1 and 1440');
  const value = Number(normalized);
  if (!Number.isInteger(value) || value < 1 || value > 1440) {
    throw new Error('QQBOT_RECENT_GROUP_MAX_MINUTES must be an integer between 1 and 1440');
  }
  return value;
}

export function parseRecentGroupTaintMode(raw: string | undefined): RecentGroupTaintMode {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return 'balanced';
  if (normalized === 'balanced' || normalized === 'strict') return normalized;
  throw new Error('QQBOT_RECENT_GROUP_TAINT must be balanced or strict');
}

function parsePublicWebPolicy(raw: string | undefined): 'allowed' | 'forbidden' | undefined {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === 'allowed' || normalized === 'forbidden') return normalized;
  throw new Error('QQBOT_PUBLIC_WEB must be allowed or forbidden');
}

function parseGroupChatSearchPolicy(raw: string | undefined): GroupChatSearchPolicy | undefined {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === 'allowed' || normalized === 'forbidden') return normalized;
  throw new Error('QQBOT_GROUP_CHAT_SEARCH must be allowed or forbidden');
}

export function parseGroupMessageRetentionDays(raw: string | undefined): number {
  const normalized = raw?.trim();
  if (!normalized) return DEFAULT_GROUP_MESSAGE_RETENTION_DAYS;
  if (!/^\d{1,3}$/u.test(normalized)) {
    throw new Error('QQBOT_GROUP_MESSAGE_RETENTION_DAYS must be an integer between 1 and 365');
  }
  const value = Number(normalized);
  if (!Number.isInteger(value) || value < 1 || value > 365) {
    throw new Error('QQBOT_GROUP_MESSAGE_RETENTION_DAYS must be an integer between 1 and 365');
  }
  return value;
}

const ALLOWED_OVERRIDE_KEYS = new Set(['channelClearance', 'publicWeb', 'recentGroupMaxMinutes', 'recentGroupTaintMode', 'groupChatSearch']);

function parseGroupPolicies(raw: string | undefined): Readonly<Record<string, GroupAccessOverride>> | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 16_384) throw new Error('QQBOT_GROUP_POLICIES exceeds maximum size');
  const parsed: unknown = JSON.parse(trimmed);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('QQBOT_GROUP_POLICIES must be a JSON object');
  }
  const overrides: Record<string, GroupAccessOverride> = {};
  for (const [scope, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/u.test(scope)) throw new Error(`Invalid group scope in QQBOT_GROUP_POLICIES: ${scope}`);
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`Invalid policy entry for group ${scope}`);
    }
    const record = entry as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!ALLOWED_OVERRIDE_KEYS.has(key)) throw new Error(`Unsupported group policy key: ${key}`);
    }
    let recentGroupMaxMinutes: number | undefined;
    if (record.recentGroupMaxMinutes !== undefined) {
      if (typeof record.recentGroupMaxMinutes === 'number') {
        if (!Number.isInteger(record.recentGroupMaxMinutes) || record.recentGroupMaxMinutes < 1 || record.recentGroupMaxMinutes > 1440) {
          throw new Error('recentGroupMaxMinutes must be an integer between 1 and 1440');
        }
        recentGroupMaxMinutes = record.recentGroupMaxMinutes;
      } else if (typeof record.recentGroupMaxMinutes === 'string') {
        recentGroupMaxMinutes = parseRecentGroupMaxMinutes(record.recentGroupMaxMinutes);
      } else {
        throw new Error('recentGroupMaxMinutes must be an integer between 1 and 1440');
      }
    }
    const channelClearance = record.channelClearance === undefined
      ? undefined
      : typeof record.channelClearance === 'string' && record.channelClearance.trim()
        ? parseChannelClearance(record.channelClearance)
        : (() => { throw new Error('channelClearance must be public or private'); })();
    const publicWeb = record.publicWeb === undefined
      ? undefined
      : typeof record.publicWeb === 'string' && record.publicWeb.trim()
        ? parsePublicWebPolicy(record.publicWeb)
        : (() => { throw new Error('publicWeb must be allowed or forbidden'); })();
    const recentGroupTaintMode = record.recentGroupTaintMode === undefined
      ? undefined
      : typeof record.recentGroupTaintMode === 'string' && record.recentGroupTaintMode.trim()
        ? parseRecentGroupTaintMode(record.recentGroupTaintMode)
        : (() => { throw new Error('recentGroupTaintMode must be balanced or strict'); })();
    const groupChatSearch = record.groupChatSearch === undefined
      ? undefined
      : typeof record.groupChatSearch === 'string' && record.groupChatSearch.trim()
        ? parseGroupChatSearchPolicy(record.groupChatSearch)
        : (() => { throw new Error('groupChatSearch must be allowed or forbidden'); })();
    overrides[scope] = {
      ...(channelClearance !== undefined ? { channelClearance } : {}),
      ...(publicWeb !== undefined ? { publicWeb } : {}),
      ...(recentGroupMaxMinutes !== undefined ? { recentGroupMaxMinutes } : {}),
      ...(recentGroupTaintMode !== undefined ? { recentGroupTaintMode } : {}),
      ...(groupChatSearch !== undefined ? { groupChatSearch } : {}),
    };
  }
  return Object.keys(overrides).length ? overrides : undefined;
}

export function resolveGroupAccess(group: string, config?: AccessConfig): {
  channelClearance: ChannelClearance;
  publicWeb?: 'allowed' | 'forbidden';
  recentGroupMaxMinutes: number;
  recentGroupTaintMode: RecentGroupTaintMode;
  groupChatSearch: GroupChatSearchPolicy;
} {
  const override = config?.groupOverrides?.[group];
  const publicWeb = override?.publicWeb ?? config?.publicWeb;
  return {
    channelClearance: override?.channelClearance ?? config?.channelClearance ?? 'private',
    ...(publicWeb !== undefined ? { publicWeb } : {}),
    recentGroupMaxMinutes: override?.recentGroupMaxMinutes ?? config?.recentGroupMaxMinutes ?? DEFAULT_RECENT_GROUP_MAX_MINUTES,
    recentGroupTaintMode: override?.recentGroupTaintMode ?? config?.recentGroupTaintMode ?? 'balanced',
    groupChatSearch: override?.groupChatSearch ?? config?.groupChatSearch ?? 'allowed',
  };
}

export function parseAccessConfig(env: NodeJS.ProcessEnv): AccessConfig {
  const adminIds = parseIdentitySet(env.QQBOT_ADMIN_IDS);
  const trustedIds = parseIdentitySet(env.QQBOT_TRUSTED_IDS);
  const channelClearance = parseChannelClearance(env.QQBOT_CHANNEL_CLEARANCE);
  const publicWeb = parsePublicWebPolicy(env.QQBOT_PUBLIC_WEB);
  const recentGroupMaxMinutes = parseRecentGroupMaxMinutes(env.QQBOT_RECENT_GROUP_MAX_MINUTES);
  const recentGroupTaintMode = parseRecentGroupTaintMode(env.QQBOT_RECENT_GROUP_TAINT);
  const groupChatSearch = parseGroupChatSearchPolicy(env.QQBOT_GROUP_CHAT_SEARCH);
  const groupOverrides = parseGroupPolicies(env.QQBOT_GROUP_POLICIES);
  return {
    ...(adminIds.size ? { adminIds } : {}),
    ...(trustedIds.size ? { trustedIds } : {}),
    channelClearance,
    ...(publicWeb !== undefined ? { publicWeb } : {}),
    recentGroupMaxMinutes,
    recentGroupTaintMode,
    ...(groupChatSearch !== undefined ? { groupChatSearch } : {}),
    ...(groupOverrides ? { groupOverrides } : {}),
  };
}
