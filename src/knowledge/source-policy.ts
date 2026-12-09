import type { DatabaseSync } from 'node:sqlite';
import type { ChannelClearance, SourceStatus, SourceType, SourceVisibility } from '../boundary/access.ts';
import { hasPrivateCredential, hasPublicSearchSensitiveNumber } from '../boundary/dlp.ts';
import type { Evidence, SourceInput } from '../agent/domain.ts';

export interface NormalizedSourceMeta {
  readonly visibility: SourceVisibility;
  readonly status: SourceStatus;
  readonly sourceType: SourceType;
  readonly origin: string | null;
}

export function normalizeSourceMeta(input: SourceInput): NormalizedSourceMeta {
  return {
    visibility: input.visibility ?? (input.kind === 'web' ? 'public' : 'private'),
    status: input.status ?? 'verified',
    sourceType: input.sourceType ?? (input.kind === 'web' ? 'web' : 'document'),
    origin: input.origin?.trim() ? input.origin.trim().slice(0, 300) : null,
  };
}

export function assertPublicSourceSafe(title: string, text: string): void {
  if (
    hasPrivateCredential(title)
    || hasPrivateCredential(text)
    || hasPublicSearchSensitiveNumber(title)
    || hasPublicSearchSensitiveNumber(text)
    || /(?:[A-Za-z]:[\\/]|\\\\)/u.test(title)
    || /(?:[A-Za-z]:[\\/]|\\\\)/u.test(text)
  ) {
    throw new Error('Public source rejected by DLP policy');
  }
}

export function isPrivateEvidence(item: Evidence): boolean {
  return item.visibility ? item.visibility === 'private' : item.kind !== 'web';
}

export function sourceVisibilityFilter(db: DatabaseSync, clearance: ChannelClearance, alias?: string): { hasVisibility: boolean; clause: string } {
  const cols = new Set(db.prepare('PRAGMA table_info(sources)').all().map(row => String(row.name)));
  const prefix = alias ? `${alias}.` : '';
  const clauses: string[] = [];
  if (cols.has('status')) clauses.push(`${prefix}status='verified'`);
  if (cols.has('visibility') && clearance === 'public') clauses.push(`${prefix}visibility='public'`);
  return {
    hasVisibility: cols.has('visibility'),
    clause: clauses.length ? ` AND ${clauses.join(' AND ')}` : '',
  };
}
