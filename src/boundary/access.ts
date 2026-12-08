export type UserRole = 'admin' | 'trusted' | 'member';
export type SourceVisibility = 'private' | 'public';
export type SourceStatus = 'draft' | 'verified' | 'rejected';
export type SourceType = 'document' | 'qa' | 'web' | 'notion' | 'pdf' | 'group-distilled';
export type ChannelClearance = 'public' | 'private';
export type RecentGroupTaintMode = 'balanced' | 'strict';
export const DEFAULT_RECENT_GROUP_MAX_MINUTES = 120;

export interface AccessConfig {
  readonly adminIds?: ReadonlySet<string>;
  readonly trustedIds?: ReadonlySet<string>;
  readonly channelClearance?: ChannelClearance;
  readonly recentGroupMaxMinutes?: number;
  readonly recentGroupTaintMode?: RecentGroupTaintMode;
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

export function parseAccessConfig(env: NodeJS.ProcessEnv): AccessConfig {
  const adminIds = parseIdentitySet(env.QQBOT_ADMIN_IDS);
  const trustedIds = parseIdentitySet(env.QQBOT_TRUSTED_IDS);
  const channelClearance = parseChannelClearance(env.QQBOT_CHANNEL_CLEARANCE);
  const recentGroupMaxMinutes = parseRecentGroupMaxMinutes(env.QQBOT_RECENT_GROUP_MAX_MINUTES);
  const recentGroupTaintMode = parseRecentGroupTaintMode(env.QQBOT_RECENT_GROUP_TAINT);
  return {
    ...(adminIds.size ? { adminIds } : {}),
    ...(trustedIds.size ? { trustedIds } : {}),
    channelClearance,
    recentGroupMaxMinutes,
    recentGroupTaintMode,
  };
}
