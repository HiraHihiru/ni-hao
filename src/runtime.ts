import { Assistant } from './assistant.ts';
import { OneBotClient } from './onebot-client.ts';
import { KnowledgeStore } from './store.ts';
import type { AnswerModel, GroupScope, Supplement } from './domain.ts';

interface RuntimeOptions {
  store: KnowledgeStore;
  model: AnswerModel;
  group: GroupScope;
  selfId: string;
  url: string;
  token: string;
  supplement?: Supplement;
  onStatus?: (status: string) => void;
}

export async function startRuntime(options: RuntimeOptions): Promise<{ close(): Promise<void> }> {
  let closed = false;
  let releaseEvents!: () => void;
  const ready = new Promise<void>(resolve => { releaseEvents = resolve; });
  const client = new OneBotClient({ url: options.url, token: options.token, onStatus: options.onStatus,
    onEvent: async (raw, signal) => { await ready; if (!closed) await app.handle(raw, signal); },
  });
  const app = new Assistant({ store: options.store, model: options.model, groups: new Set([options.group]), selfId: options.selfId, supplement: options.supplement, transport: client });
  try { await client.connect(); await app.recover(); releaseEvents(); }
  catch (error) { closed = true; releaseEvents(); await client.close(); throw error; }
  return { async close() { if (!closed) { closed = true; await client.close(); } } };
}
