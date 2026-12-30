import type { ModelMessage } from 'ai';
import type { PromptBlock } from '../memory/conversation.ts';

export const NATIVE_MASK_THRESHOLD_BYTES = 192_000;
const DIALOGUE_BLOCK_KINDS = new Set(['base', 'round', 'confirmed-reply']);
const EVIDENCE_TEXT_THRESHOLD = 400;

interface ParsedBlock {
  kind: string;
  turn?: string;
  items?: unknown[];
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function parseBlock(raw: string): ParsedBlock | undefined {
  const obj = parseJsonObject(raw);
  if (!obj || typeof obj.kind !== 'string') return undefined;
  return {
    kind: obj.kind,
    ...(typeof obj.turn === 'string' ? { turn: obj.turn } : {}),
    ...(Array.isArray(obj.items) ? { items: obj.items } : {}),
  };
}

export function blockDedupKeyFromObject(json: string, obj: Record<string, unknown> | undefined): string {
  if (!obj || (obj.kind !== 'evidence' && obj.kind !== 'recalled') || typeof obj.turn !== 'string' || !obj.turn || !Array.isArray(obj.items)) {
    return json;
  }
  const ids = obj.items
    .map(item => (item !== null && typeof item === 'object' && 'id' in item ? String(item.id) : ''))
    .join(',');
  return `${obj.kind}:${obj.turn}:${ids}`;
}

export function blockDedupKey(json: string): string {
  return blockDedupKeyFromObject(json, parseJsonObject(json));
}

function maskEvidenceItem(item: unknown, textThreshold: number): { item: unknown; changed: boolean } {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return { item, changed: false };
  const record = item as Record<string, unknown>;
  if (typeof record.text !== 'string' || record.text.length <= textThreshold) return { item, changed: false };
  return {
    changed: true,
    item: {
      ...(record.id !== undefined ? { id: record.id } : {}),
      ...(record.title !== undefined ? { title: record.title } : {}),
      ...(record.locator !== undefined ? { locator: record.locator } : {}),
      ...(record.kind !== undefined ? { kind: record.kind } : {}),
      ...(record.url !== undefined ? { url: record.url } : {}),
      text: '[masked: use read_url/local_search to re-fetch if exact text needed]',
      masked: true,
      omittedChars: record.text.length,
    },
  };
}

function maskRecalledItem(item: unknown, textThreshold: number): { item: unknown; changed: boolean } {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return { item, changed: false };
  const record = item as Record<string, unknown>;
  const qLen = typeof record.question === 'string' ? record.question.length : 0;
  const rLen = typeof record.reply === 'string' ? record.reply.length : 0;
  if (qLen <= textThreshold && rLen <= textThreshold) return { item, changed: false };
  const placeholder = '[masked: use history_read with id to re-fetch verbatim text]';
  return {
    changed: true,
    item: {
      ...(record.id !== undefined ? { id: record.id } : {}),
      ...(record.confirmedAt !== undefined ? { confirmedAt: record.confirmedAt } : {}),
      ...(record.at !== undefined ? { at: record.at } : {}),
      ...(record.question !== undefined ? { question: qLen > textThreshold ? placeholder : record.question } : {}),
      ...(record.reply !== undefined ? { reply: rLen > textThreshold ? placeholder : record.reply } : {}),
      masked: true,
      omittedChars: (qLen > textThreshold ? qLen : 0) + (rLen > textThreshold ? rLen : 0),
    },
  };
}

function maskBlockJson(json: string, textThreshold = EVIDENCE_TEXT_THRESHOLD): { json: string; changed: boolean } {
  const obj = parseJsonObject(json);
  if (!obj || (obj.kind !== 'evidence' && obj.kind !== 'recalled') || !Array.isArray(obj.items)) {
    return { json, changed: false };
  }
  let changed = false;
  const maskedItems = obj.items.map(item => {
    const result = obj.kind === 'evidence'
      ? maskEvidenceItem(item, textThreshold)
      : maskRecalledItem(item, textThreshold);
    if (result.changed) changed = true;
    return result.item;
  });
  if (!changed) return { json, changed: false };
  return { json: JSON.stringify({ ...obj, items: maskedItems }), changed: true };
}

function serializedBlockSize(block: PromptBlock): { chars: number; bytes: number } {
  const serialized = JSON.stringify(block);
  return { chars: serialized.length, bytes: Buffer.byteLength(serialized) };
}

export function maskPromptBlocks(
  blocks: readonly PromptBlock[],
  maxChars: number,
  maxBytes: number,
): { blocks: PromptBlock[]; masked: boolean } {
  const next = blocks.map(block => ({ ...block }));
  const itemSizes = next.map(serializedBlockSize);
  const framing = 2 + Math.max(0, next.length - 1);
  let totalChars = framing;
  let totalBytes = framing;
  for (const size of itemSizes) {
    totalChars += size.chars;
    totalBytes += size.bytes;
  }
  let lastEvidence = -1;
  let lastRecalled = -1;
  const maskable: Array<{ index: number; kind: string }> = [];
  for (let i = 0; i < next.length; i++) {
    const parsed = parseBlock(next[i]!.json);
    if (parsed?.kind === 'evidence') { lastEvidence = i; maskable.push({ index: i, kind: 'evidence' }); }
    else if (parsed?.kind === 'recalled') { lastRecalled = i; maskable.push({ index: i, kind: 'recalled' }); }
  }
  let masked = false;
  const fits = () => totalChars <= maxChars && totalBytes <= maxBytes;
  const applyAt = (index: number) => {
    const res = maskBlockJson(next[index]!.json);
    if (!res.changed) return;
    next[index] = { ...next[index]!, json: res.json };
    const updated = serializedBlockSize(next[index]!);
    totalChars += updated.chars - itemSizes[index]!.chars;
    totalBytes += updated.bytes - itemSizes[index]!.bytes;
    itemSizes[index] = updated;
    masked = true;
  };
  for (const item of maskable) {
    if (item.index === lastEvidence || item.index === lastRecalled) continue;
    applyAt(item.index);
    if (fits()) return { blocks: next, masked };
  }
  for (const idx of [lastRecalled, lastEvidence]) {
    if (idx >= 0) {
      applyAt(idx);
      if (fits()) return { blocks: next, masked };
    }
  }
  return { blocks: next, masked };
}

function hasImagePart(message: ModelMessage): boolean {
  return message.role === 'user' && Array.isArray(message.content) && message.content.some(part => part.type === 'image' || part.type === 'file');
}

function redactMessageForObserve(message: ModelMessage): unknown {
  if (message.role !== 'user' || !Array.isArray(message.content)) return message;
  return {
    ...message,
    content: message.content.map(part => {
      if (part.type !== 'image' && part.type !== 'file') return part;
      const payload = part.type === 'image' ? part.image : part.data;
      const byteLength = payload instanceof Uint8Array
        ? payload.byteLength
        : typeof payload === 'string'
          ? payload.length
          : 0;
      return { type: 'image', ...(part.mediaType ? { mediaType: part.mediaType } : {}), byteLength };
    }),
  };
}

export function redactImagesForObserve(messages: readonly ModelMessage[]): unknown[] {
  return messages.map(redactMessageForObserve);
}

function serializedMessageBytes(message: ModelMessage): number {
  return Buffer.byteLength(JSON.stringify(redactMessageForObserve(message)));
}

export function messageTextBytes(messages: readonly ModelMessage[]): number {
  return Buffer.byteLength(JSON.stringify(redactImagesForObserve(messages)));
}

function userTextMessageJson(message: ModelMessage): string | undefined {
  if (message.role !== 'user') return undefined;
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content) && message.content.length === 1 && message.content[0]?.type === 'text') {
    return message.content[0].text;
  }
  return undefined;
}

function withReplacedUserText(message: ModelMessage, json: string): ModelMessage {
  if (message.role !== 'user') return message;
  if (typeof message.content === 'string') return { ...message, content: json };
  if (Array.isArray(message.content) && message.content.length === 1 && message.content[0]?.type === 'text') {
    return { ...message, content: [{ ...message.content[0], text: json }] };
  }
  return message;
}

function maskToolMessage(message: ModelMessage): { message: ModelMessage; changed: boolean } {
  if (message.role !== 'tool') return { message, changed: false };
  let changed = false;
  const content = message.content.map(part => {
    if (part.type !== 'tool-result') return part;
    const raw = JSON.stringify(part.output);
    if (raw.length <= EVIDENCE_TEXT_THRESHOLD) return part;
    changed = true;
    return {
      ...part,
      output: {
        type: 'text' as const,
        value: JSON.stringify({ masked: true, toolName: part.toolName, omittedBytes: Buffer.byteLength(raw) }),
      },
    };
  });
  return changed ? { message: { ...message, content }, changed: true } : { message, changed: false };
}

function dropExtremeOverflow(
  messages: ModelMessage[],
  itemBytes: readonly number[],
  initialBytes: number,
  budgetBytes: number,
): ModelMessage[] {
  const meta = messages.map(msg => {
    const raw = userTextMessageJson(msg);
    const kind = raw ? parseBlock(raw)?.kind : undefined;
    return { role: msg.role, kind };
  });
  let lastControl = -1;
  const pairs: Array<{ assistant: number; tool: number }> = [];
  for (let i = 0; i < meta.length; i++) {
    if (meta[i]!.kind === 'control') lastControl = i;
    if (meta[i]!.role === 'assistant' && meta[i + 1]?.role === 'tool') {
      pairs.push({ assistant: i, tool: i + 1 });
    }
  }
  const dropped = new Set<number>();
  let remaining = messages.length;
  let totalBytes = initialBytes;
  const dropIndex = (index: number) => {
    if (dropped.has(index)) return;
    dropped.add(index);
    remaining--;
    totalBytes -= itemBytes[index]! + (remaining > 0 ? 1 : 0);
  };
  const current = () => messages.filter((_, index) => !dropped.has(index));
  for (let i = 0; i < meta.length; i++) {
    if ((meta[i]!.kind === 'control' && i !== lastControl) || meta[i]!.kind === 'context') {
      dropIndex(i);
      if (totalBytes <= budgetBytes) return current();
    }
  }
  const keepFromPair = Math.max(0, pairs.length - 2);
  for (let p = 0; p < keepFromPair; p++) {
    dropIndex(pairs[p]!.assistant);
    dropIndex(pairs[p]!.tool);
    if (totalBytes <= budgetBytes) return current();
  }
  for (let i = 0; i < meta.length; i++) {
    if (dropped.has(i) || i === lastControl || hasImagePart(messages[i]!)) continue;
    if (meta[i]!.role === 'user' && (!meta[i]!.kind || !DIALOGUE_BLOCK_KINDS.has(meta[i]!.kind!))) {
      dropIndex(i);
      if (totalBytes <= budgetBytes) return current();
    }
  }
  return current();
}

export function maskNativeMessages(
  messages: readonly ModelMessage[],
  budgetBytes = NATIVE_MASK_THRESHOLD_BYTES,
): { messages: ModelMessage[]; masked: boolean; stagesApplied: number } {
  const itemBytes = messages.map(serializedMessageBytes);
  let totalBytes = 2 + Math.max(0, itemBytes.length - 1);
  for (const bytes of itemBytes) totalBytes += bytes;
  if (totalBytes <= budgetBytes) return { messages: [...messages], masked: false, stagesApplied: 0 };

  let next: ModelMessage[] = [...messages];
  let masked = false;
  let stagesApplied = 0;
  let lastEvidence = -1;
  let lastRecalled = -1;
  let lastTool = -1;
  const evidenceIndices: number[] = [];

  for (let i = 0; i < next.length; i++) {
    if (next[i]!.role === 'tool') lastTool = i;
    const raw = userTextMessageJson(next[i]!);
    const kind = raw ? parseBlock(raw)?.kind : undefined;
    if (kind === 'evidence') { lastEvidence = i; evidenceIndices.push(i); }
    else if (kind === 'recalled') { lastRecalled = i; evidenceIndices.push(i); }
  }

  const updateItemBytes = (index: number) => {
    const updated = serializedMessageBytes(next[index]!);
    totalBytes += updated - itemBytes[index]!;
    itemBytes[index] = updated;
  };

  for (const idx of evidenceIndices) {
    if (idx === lastEvidence || idx === lastRecalled) continue;
    const raw = userTextMessageJson(next[idx]!);
    if (!raw) continue;
    const res = maskBlockJson(raw);
    if (res.changed) {
      next[idx] = withReplacedUserText(next[idx]!, res.json);
      updateItemBytes(idx);
      masked = true;
      stagesApplied = 1;
      if (totalBytes <= budgetBytes) return { messages: next, masked, stagesApplied };
    }
  }

  for (let i = 0; i < next.length; i++) {
    if (next[i]!.role !== 'tool' || i === lastTool) continue;
    const res = maskToolMessage(next[i]!);
    if (res.changed) {
      next[i] = res.message;
      updateItemBytes(i);
      masked = true;
      stagesApplied = 2;
      if (totalBytes <= budgetBytes) return { messages: next, masked, stagesApplied };
    }
  }

  for (const idx of [lastRecalled, lastEvidence]) {
    if (idx < 0) continue;
    const raw = userTextMessageJson(next[idx]!);
    if (!raw) continue;
    const res = maskBlockJson(raw);
    if (res.changed) {
      next[idx] = withReplacedUserText(next[idx]!, res.json);
      updateItemBytes(idx);
      masked = true;
      stagesApplied = 3;
      if (totalBytes <= budgetBytes) return { messages: next, masked, stagesApplied };
    }
  }

  const shrunk = dropExtremeOverflow(next, itemBytes, totalBytes, budgetBytes);
  if (shrunk.length < next.length) {
    next = shrunk;
    masked = true;
    stagesApplied = 3;
  }
  return { messages: next, masked, stagesApplied };
}
