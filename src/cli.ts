import { readFileSync, statSync, mkdirSync } from 'node:fs';
import { basename, dirname, extname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { groupScope } from './domain.ts';
import { KnowledgeStore } from './store.ts';
import { Assistant } from './assistant.ts';
import { CommandCodeModel, DemoModel } from './model.ts';
import type { AnswerModel } from './domain.ts';
import { RuntimeLease } from './runtime-lease.ts';

export function configuredModel(): AnswerModel {
  const key = process.env.COMMANDCODE_API_KEY;
  if (!key) throw new Error('COMMANDCODE_API_KEY is not configured');
  return new CommandCodeModel({ apiKey: key, model: process.env.COMMANDCODE_MODEL ?? 'z-ai/glm-5.3-flash', baseUrl: process.env.COMMANDCODE_BASE_URL ?? 'https://api.commandcode.ai/provider/v1' });
}

function fileText(filename: string, maxBytes: number): string {
  if (statSync(filename).size > maxBytes) throw new Error('Input file exceeds limit');
  return readFileSync(filename, 'utf8');
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ options: {
    help: { type: 'boolean' }, db: { type: 'string' }, group: { type: 'string' }, self: { type: 'string' }, event: { type: 'string' }, demo: { type: 'boolean' },
  }, allowPositionals: true, strict: true });
  const command = positionals[0];
  if (values.help || !command || command === 'help') {
    console.log('群知识助手\nimport --db <file> --group <scope> <document.md|document.txt>\nreplay --db <file> --group <scope> --self <bot-id> --event <event.json> [--demo]\ndoctor\n--demo uses a synthetic model and transport, not a live QQ connection.');
    return;
  }
  if (command === 'doctor') {
    console.log(JSON.stringify({ node: process.version, modelConfigured: Boolean(process.env.COMMANDCODE_API_KEY), searchConfigured: Boolean(process.env.TAVILY_API_KEY), oneBotConfigured: Boolean(process.env.ONEBOT_WS_URL), note: 'Configuration presence is not live verification.' }));
    return;
  }
  if (command !== 'import' && command !== 'replay') throw new Error('Unknown command. Use --help');
  if (!values.db || !values.group) throw new Error('--db and --group are required');
  const group = groupScope(values.group);
  const filename = resolve(values.db);
  mkdirSync(dirname(filename), { recursive: true });
  const store = new KnowledgeStore(filename);
  try {
    if (command === 'import') {
      const input = positionals[1];
      if (!input || positionals.length !== 2) throw new Error('Provide one document');
      if (!['.md', '.txt'].includes(extname(input).toLowerCase())) throw new Error('Unsupported document format. Use Markdown or plain text');
      const text = fileText(input, 4 * 1024 * 1024);
      const title = (text.match(/^#\s+(.+)$/m)?.[1] ?? basename(input)).replace(/[A-Za-z]:[\\/][^\s]*/g, '资料').slice(0, 160);
      console.log(JSON.stringify(store.importSource(group, { key: resolve(input), title, text, kind: 'local' })));
      return;
    }
    if (!values.self || !/^\d{1,20}$/.test(values.self) || !values.event) throw new Error('--self and --event are required');
    const raw: unknown = JSON.parse(fileText(values.event, 256 * 1024));
    const app = new Assistant({ store, model: values.demo ? new DemoModel() : configuredModel(), groups: new Set([group]), selfId: values.self,
      transport: { async send() { return { kind: 'confirmed', messageId: 'synthetic-reply' }; } },
    });
    const lease = new RuntimeLease(filename);
    try {
      const recovered = await app.recover();
      const result = await app.handle(raw);
      console.log(JSON.stringify({ mode: values.demo ? 'synthetic-model-and-transport' : 'live-model-synthetic-transport', recovered, ...result }));
      if (result.kind === 'failed' || result.kind === 'uncertain') process.exitCode = 1;
    } finally { lease.close(); }
  } finally {
    store.close();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Command failed');
  process.exitCode = 1;
});
