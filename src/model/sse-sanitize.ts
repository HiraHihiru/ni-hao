function extractSseData(block: string): string {
  const dataLines: string[] = [];
  for (const rawLine of block.split(/\r?\n/u)) {
    if (!rawLine.startsWith('data:')) continue;
    const value = rawLine.slice(5);
    dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
  }
  return dataLines.join('\n');
}

function isCandidateKeepaliveBlock(block: string, syntheticMessageIds: Set<string>): boolean {
  if (syntheticMessageIds.size > 0) {
    for (const id of syntheticMessageIds) {
      if (block.includes(id)) return true;
    }
  }
  if (block.includes('msg_space_')) return true;
  return block.includes('output_text.delta') && !block.includes('item_id');
}

function shouldDropKeepaliveBlock(block: string, syntheticMessageIds: Set<string>): boolean {
  if (!isCandidateKeepaliveBlock(block, syntheticMessageIds)) return false;
  const payload = extractSseData(block).trim();
  if (!payload || payload === '[DONE]') return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object') return false;
  const event = parsed as Record<string, unknown>;
  const type = typeof event.type === 'string' ? event.type : '';
  if (type === 'response.output_item.added') {
    const item = event.item;
    if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>;
      if (record.type === 'message' && typeof record.id === 'string' && record.id.startsWith('msg_space_')) {
        syntheticMessageIds.add(record.id);
        return true;
      }
    }
    return false;
  }
  if (type === 'response.output_item.done') {
    const item = event.item;
    if (item && typeof item === 'object') {
      const id = (item as Record<string, unknown>).id;
      if (typeof id === 'string' && syntheticMessageIds.has(id)) return true;
    }
    return false;
  }
  if (type === 'response.content_part.added' || type === 'response.content_part.done' || type === 'response.output_text.done') {
    return typeof event.item_id === 'string' && syntheticMessageIds.has(event.item_id);
  }
  if (type === 'response.output_text.delta') {
    if (typeof event.item_id === 'string') return syntheticMessageIds.has(event.item_id);
    return typeof event.delta === 'string' && event.delta.trim() === '';
  }
  return false;
}

const MAX_PENDING_BYTES = 1024 * 1024;
const DELIMITER_OVERLAP = 3;

/**
 * Drop synthetic `msg_space_*` keepalive items and orphaned whitespace deltas injected by
 * OpenAI-compatible relays so strict Responses SSE schema validation does not abort healthy turns.
 */
export function sanitizeOpenAIResponsesSse(response: Response): Response {
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (!response.ok || !response.body || !contentType.includes('text/event-stream')) {
    return response;
  }
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const syntheticMessageIds = new Set<string>();
  let pending = '';
  let scanOffset = 0;
  const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const decoded = decoder.decode(chunk, { stream: true });
      if (decoded.length === 0) return;
      pending += decoded;
      let blockStart = 0;
      let keptStart = 0;
      let keptParts: string[] | undefined;
      let lf = pending.indexOf('\n\n', scanOffset);
      let crlf = pending.indexOf('\r\n\r\n', scanOffset);
      while (lf !== -1 || crlf !== -1) {
        const useCrlf = crlf !== -1 && (lf === -1 || crlf < lf);
        const boundaryIndex = useCrlf ? crlf : lf;
        const nextBlockStart = boundaryIndex + (useCrlf ? 4 : 2);
        const block = pending.slice(blockStart, boundaryIndex);
        if (shouldDropKeepaliveBlock(block, syntheticMessageIds)) {
          if (blockStart > keptStart) {
            (keptParts ??= []).push(pending.slice(keptStart, blockStart));
          }
          keptStart = nextBlockStart;
        }
        blockStart = nextBlockStart;
        if (lf !== -1 && lf < blockStart) {
          lf = pending.indexOf('\n\n', blockStart);
        }
        if (crlf !== -1 && crlf < blockStart) {
          crlf = pending.indexOf('\r\n\r\n', blockStart);
        }
      }
      const flushedOverflow = pending.length - blockStart > MAX_PENDING_BYTES;
      if (flushedOverflow) {
        blockStart = pending.length;
      }
      if (keptParts !== undefined) {
        if (blockStart > keptStart) {
          keptParts.push(pending.slice(keptStart, blockStart));
        }
        if (keptParts.length > 0) {
          controller.enqueue(encoder.encode(keptParts.join('')));
        }
      } else if (blockStart > keptStart) {
        controller.enqueue(encoder.encode(pending.slice(keptStart, blockStart)));
      }
      if (flushedOverflow) {
        pending = '';
        scanOffset = 0;
      } else {
        if (blockStart > 0) {
          pending = blockStart === pending.length ? '' : pending.slice(blockStart);
        }
        scanOffset = Math.max(0, pending.length - DELIMITER_OVERLAP);
      }
    },
    flush(controller) {
      pending += decoder.decode();
      if (pending.length > 0 && !shouldDropKeepaliveBlock(pending, syntheticMessageIds)) {
        controller.enqueue(encoder.encode(pending));
      }
      pending = '';
      scanOffset = 0;
    },
  }));
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
