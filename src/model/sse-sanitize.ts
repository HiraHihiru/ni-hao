function extractSseData(block: string): string {
  const dataLines: string[] = [];
  for (const rawLine of block.split(/\r?\n/u)) {
    if (!rawLine.startsWith('data:')) continue;
    const value = rawLine.slice(5);
    dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
  }
  return dataLines.join('\n');
}

function shouldDropKeepaliveBlock(block: string, syntheticMessageIds: Set<string>): boolean {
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

function nextBoundary(buffer: string): { index: number; delimiterLength: number } | undefined {
  const lf = buffer.indexOf('\n\n');
  const crlf = buffer.indexOf('\r\n\r\n');
  if (lf === -1 && crlf === -1) return undefined;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) return { index: crlf, delimiterLength: 4 };
  return { index: lf, delimiterLength: 2 };
}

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
  const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      let boundary: { index: number; delimiterLength: number } | undefined;
      while ((boundary = nextBoundary(pending)) !== undefined) {
        const block = pending.slice(0, boundary.index);
        const delimiter = pending.slice(boundary.index, boundary.index + boundary.delimiterLength);
        pending = pending.slice(boundary.index + boundary.delimiterLength);
        if (!shouldDropKeepaliveBlock(block, syntheticMessageIds)) {
          controller.enqueue(encoder.encode(`${block}${delimiter}`));
        }
      }
      if (pending.length > 1024 * 1024) {
        controller.enqueue(encoder.encode(pending));
        pending = '';
      }
    },
    flush(controller) {
      pending += decoder.decode();
      if (pending.length > 0 && !shouldDropKeepaliveBlock(pending, syntheticMessageIds)) {
        controller.enqueue(encoder.encode(pending));
      }
      pending = '';
    },
  }));
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
