import { z } from 'zod';

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const OFFSET_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})$/iu;
const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/iu;

const DATE_TIME_PARTS_OPTIONS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
};

function createFormatter(timeZone?: string, includeSeconds = false): Intl.DateTimeFormat {
  const options: Intl.DateTimeFormatOptions = includeSeconds
    ? DATE_TIME_PARTS_OPTIONS
    : {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      };
  const candidate = timeZone?.trim();
  if (candidate) {
    try {
      return new Intl.DateTimeFormat('en-CA', { ...options, timeZone: candidate });
    } catch {
      // Fall back to runtime default time zone when invalid.
    }
  }
  return new Intl.DateTimeFormat('en-CA', options);
}

export function formatLocalDateTime(ms: number, timeZone?: string): string {
  const formatter = createFormatter(timeZone, false);
  const parts = new Map(formatter.formatToParts(ms).map(p => [p.type, p.value]));
  return `${parts.get('year')}-${parts.get('month')}-${parts.get('day')} ${parts.get('hour')}:${parts.get('minute')}`;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

function isValidTime(hour: number, minute: number, second: number): boolean {
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}

function resolveLocalWallClock(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms: number,
  timeZone?: string,
): number | undefined {
  const targetUtc = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const formatter = createFormatter(timeZone, true);
  let guess = targetUtc;
  for (let pass = 0; pass < 2; pass++) {
    const parts = new Map(formatter.formatToParts(guess).map(p => [p.type, Number(p.value)]));
    const asUtc = Date.UTC(
      parts.get('year') ?? 0,
      (parts.get('month') ?? 1) - 1,
      parts.get('day') ?? 1,
      parts.get('hour') ?? 0,
      parts.get('minute') ?? 0,
      parts.get('second') ?? 0,
      ms,
    );
    guess = targetUtc - (asUtc - guess);
  }
  return Number.isSafeInteger(guess) && guess >= 0 ? guess : undefined;
}

function parseMillis(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  return Number(raw.padEnd(3, '0'));
}

export function parseTimeBound(value: number | string, bound: 'start' | 'end', timeZone?: string): number | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;

  const dateMatch = DATE_ONLY_RE.exec(trimmed);
  if (dateMatch) {
    const year = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    const day = Number(dateMatch[3]);
    if (!isValidCalendarDate(year, month, day)) return undefined;
    return bound === 'start'
      ? resolveLocalWallClock(year, month, day, 0, 0, 0, 0, timeZone)
      : resolveLocalWallClock(year, month, day, 23, 59, 59, 999, timeZone);
  }

  const offsetMatch = OFFSET_DATETIME_RE.exec(trimmed);
  if (offsetMatch) {
    const year = Number(offsetMatch[1]);
    const month = Number(offsetMatch[2]);
    const day = Number(offsetMatch[3]);
    const hour = Number(offsetMatch[4]);
    const minute = Number(offsetMatch[5]);
    const second = offsetMatch[6] !== undefined ? Number(offsetMatch[6]) : 0;
    const rawOffset = offsetMatch[8]!;
    if (!isValidCalendarDate(year, month, day) || !isValidTime(hour, minute, second)) return undefined;
    let normalizedOffset = rawOffset.toUpperCase();
    if (normalizedOffset !== 'Z') {
      const compact = normalizedOffset.replace(':', '');
      const offsetHours = Number(compact.slice(1, 3));
      const offsetMinutes = Number(compact.slice(3, 5));
      if (offsetHours > 14 || offsetMinutes > 59) return undefined;
      normalizedOffset = `${compact[0]}${compact.slice(1, 3)}:${compact.slice(3, 5)}`;
    }
    const iso = `${offsetMatch[1]}-${offsetMatch[2]}-${offsetMatch[3]}T${offsetMatch[4]}:${offsetMatch[5]}:${offsetMatch[6] ?? '00'}.${offsetMatch[7]?.padEnd(3, '0') ?? '000'}${normalizedOffset}`;
    const parsed = Date.parse(iso);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  }

  const localMatch = LOCAL_DATETIME_RE.exec(trimmed);
  if (localMatch) {
    const year = Number(localMatch[1]);
    const month = Number(localMatch[2]);
    const day = Number(localMatch[3]);
    const hour = Number(localMatch[4]);
    const minute = Number(localMatch[5]);
    const hasSeconds = localMatch[6] !== undefined;
    const second = hasSeconds ? Number(localMatch[6]) : (bound === 'end' ? 59 : 0);
    const ms = parseMillis(localMatch[7], bound === 'end' ? 999 : 0);
    if (!isValidCalendarDate(year, month, day) || !isValidTime(hour, minute, second)) return undefined;
    return resolveLocalWallClock(year, month, day, hour, minute, second, ms, timeZone);
  }

  return undefined;
}

function isValidTimeBoundString(value: string): boolean {
  return parseTimeBound(value, 'start', 'UTC') !== undefined;
}

export const timeBoundInputSchema = z.string().trim().min(1).max(40).refine(isValidTimeBoundString, {
  message: 'must be ISO date/time (e.g. 2026-12-29 or 2026-12-29T00:00:00+08:00)',
});
