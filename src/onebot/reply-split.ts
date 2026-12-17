import type { SendResult } from '../agent/domain.ts';

export const DEFAULT_MAX_QQ_REPLY_CHARS = 4000;
export const FALLBACK_SPLIT_QQ_REPLY_CHARS = 1800;

export function waitAbortableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve(false); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(!signal.aborted); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function partialChunkUnknownResult(res: Extract<SendResult, { kind: 'failed' | 'unknown' }>): Extract<SendResult, { kind: 'unknown' }> {
  if (res.kind === 'unknown') return res;
  const { echo, retcode, reason } = res.diagnostic ?? {};
  return { kind: 'unknown', diagnostic: { reason: reason === 'unavailable' ? 'disconnected' : 'invalid-ack', ...(echo ? { echo } : {}), ...(retcode !== undefined ? { retcode } : {}) } };
}

const sizeOf = (value: string): number => Array.from(value).length;

function splitLinesPreservingNewlines(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0x0a) {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

function leadingFence(line: string): { char: '`' | '~'; len: number } | undefined {
  let indent = 0;
  while (indent < line.length && indent < 3 && line[indent] === ' ') indent++;
  if (indent < line.length && line[indent] === ' ') return undefined;
  const ch = line[indent];
  if (ch !== '`' && ch !== '~') return undefined;
  let len = 0;
  while (indent + len < line.length && line[indent + len] === ch) len++;
  return len >= 3 ? { char: ch, len } : undefined;
}

function isClosingFence(line: string, fence: { char: '`' | '~'; len: number }): boolean {
  let trimmed = line;
  if (trimmed.endsWith('\n')) trimmed = trimmed.slice(0, -1);
  if (trimmed.endsWith('\r')) trimmed = trimmed.slice(0, -1);
  const start = trimmed.trimStart();
  if (trimmed.length - start.length > 3) return false;
  const body = start.trimEnd();
  if (body.length < fence.len) return false;
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== fence.char) return false;
  }
  return true;
}

function splitAtomicInlineTokens(line: string): Array<{ text: string; atomic: boolean }> {
  const tokens: Array<{ text: string; atomic: boolean }> = [];
  let cursor = 0;
  while (cursor < line.length) {
    const httpIdx = line.indexOf('http://', cursor);
    const httpsIdx = line.indexOf('https://', cursor);
    const tickIdx = line.indexOf('`', cursor);
    const candidates = [httpIdx, httpsIdx, tickIdx].filter(idx => idx >= 0);
    if (!candidates.length) {
      tokens.push({ text: line.slice(cursor), atomic: false });
      break;
    }
    const nextIdx = Math.min(...candidates);
    if (nextIdx > cursor) tokens.push({ text: line.slice(cursor, nextIdx), atomic: false });
    if (nextIdx === tickIdx) {
      const closeIdx = line.indexOf('`', nextIdx + 1);
      if (closeIdx > nextIdx) {
        tokens.push({ text: line.slice(nextIdx, closeIdx + 1), atomic: true });
        cursor = closeIdx + 1;
        continue;
      }
      tokens.push({ text: '`', atomic: false });
      cursor = nextIdx + 1;
      continue;
    }
    let end = nextIdx;
    while (end < line.length) {
      const ch = line[end]!;
      if (ch <= ' ' || ch === '<' || ch === '>') break;
      end++;
    }
    tokens.push({ text: line.slice(nextIdx, end), atomic: true });
    cursor = end;
  }
  return tokens;
}

export function splitQqReplyText(text: string, budget = DEFAULT_MAX_QQ_REPLY_CHARS): string[] {
  if (!Number.isSafeInteger(budget) || budget < 1) throw new Error('Invalid reply budget');
  if (sizeOf(text) <= budget) return text ? [text] : [];

  const units: Array<{ text: string; atomic: boolean }> = [];
  let fence: { char: '`' | '~'; len: number } | undefined;
  let code = '';
  for (const line of splitLinesPreservingNewlines(text)) {
    if (fence) {
      code += line;
      if (isClosingFence(line, fence)) {
        units.push({ text: code, atomic: true });
        fence = undefined;
        code = '';
      }
    } else {
      const open = leadingFence(line);
      if (open) { fence = open; code = line; }
      else units.push({ text: line, atomic: false });
    }
  }
  if (code) units.push({ text: code, atomic: true });

  const chunks: string[] = [];
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  let chunk = '';
  let chunkLen = 0;
  const flush = () => { if (chunk) chunks.push(chunk); chunk = ''; chunkLen = 0; };
  const add = (part: string) => {
    const partLen = sizeOf(part);
    if (chunk && chunkLen + partLen > budget) flush();
    chunk += part;
    chunkLen += partLen;
  };
  for (const unit of units) {
    if (unit.atomic || sizeOf(unit.text) <= budget) { add(unit.text); continue; }
    for (const token of splitAtomicInlineTokens(unit.text)) {
      if (token.atomic || sizeOf(token.text) <= budget) { add(token.text); continue; }
      for (const { segment } of segmenter.segment(token.text)) add(segment);
    }
  }
  flush();
  return chunks;
}
