import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatBytes(bytes: number | undefined | null): string {
  if (bytes === undefined || bytes === null || Number.isNaN(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx++;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unitIdx]}`;
}

export function formatDurationMs(ms: number | undefined | null): string {
  if (ms === undefined || ms === null || Number.isNaN(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

export function formatRelativeTime(isoOrMs: string | number | undefined | null): string {
  if (!isoOrMs) return "—";
  const ts = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (Number.isNaN(ts)) return String(isoOrMs);
  const diffMs = Date.now() - ts;
  if (diffMs < 0) return "just now";
  if (diffMs < 60_000) return `${Math.floor(diffMs / 1000)}s ago`;
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}m ago`;
  if (diffMs < 86_400_000) return `${Math.floor(diffMs / 3_600_000)}h ago`;
  return `${Math.floor(diffMs / 86_400_000)}d ago`;
}

/**
 * Chunked ArrayBuffer -> Base64 encoder that avoids call-stack overflow on large files (e.g. 16 MiB).
 */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000; // 32 KiB
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(""));
}

export function buildAliasByGroupId(
  groupAliases?: Record<string, string>
): Record<string, string> {
  const map: Record<string, string> = {};
  if (!groupAliases) return map;
  for (const [aliasName, gid] of Object.entries(groupAliases)) {
    const trimmedAlias = aliasName.trim();
    if (gid && trimmedAlias && !map[gid]) {
      map[gid] = trimmedAlias;
    }
  }
  return map;
}

export function formatGroupDisplayName(
  groupId: string,
  groupAliases?: Record<string, string>
): string {
  if (!groupId) return "";
  const aliasById = buildAliasByGroupId(groupAliases);
  const alias = aliasById[groupId];
  if (alias && alias !== groupId) {
    return `${alias}（${groupId}）`;
  }
  return groupId;
}
