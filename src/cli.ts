import { readFileSync, statSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { groupScope } from './domain.ts';
import { KnowledgeStore } from './store.ts';
import { Assistant } from './assistant.ts';
import { CommandCodeModel, configuredModelIdentity, DemoAgentModel, DemoModel } from './model.ts';
import type { AnswerModel, Supplement } from './domain.ts';
import { RuntimeLease } from './runtime-lease.ts';
import { importDocument, importLinks, importQa } from './importer.ts';
import { importNotionSnapshot } from './notion-snapshot.ts';
import { chatGPTClient, ChatGPTPlanModel } from './chatgpt.ts';
import { diagnose } from './diagnostics.ts';
import { modelAcceptance } from './model-acceptance.ts';

function configuredSupplement(): Supplement {
  return { async retrieve(question) {
    const { PublicSupplement } = await import('./supplement.ts');
    const { TavilySearch } = await import('./public-web.ts');
    return new PublicSupplement(new TavilySearch({ apiKey: process.env.TAVILY_API_KEY })).retrieve(question);
  } };
}

export function configuredModel(signal?: AbortSignal): AnswerModel {
  const identity = configuredModelIdentity();
  if (identity.provider === 'chatgpt') return new ChatGPTPlanModel(chatGPTClient(), signal);
  const key = process.env.COMMANDCODE_API_KEY;
  if (!key) throw new Error('COMMANDCODE_API_KEY is not configured');
  return new CommandCodeModel({ apiKey: key, model: identity.model, baseUrl: process.env.COMMANDCODE_BASE_URL ?? 'https://api.commandcode.ai/provider/v1', signal });
}

function fileText(filename: string, maxBytes: number): string {
  if (statSync(filename).size > maxBytes) throw new Error('Input file exceeds limit');
  return readFileSync(filename, 'utf8');
}

let stoppedBySignal = false;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ options: {
    help: { type: 'boolean' }, db: { type: 'string' }, group: { type: 'string' }, self: { type: 'string' }, event: { type: 'string' }, demo: { type: 'boolean' }, 'agent-demo': { type: 'boolean' },
    message: { type: 'string' },
  }, allowPositionals: true, strict: true });
  const command = positionals[0];
  if (values.help || !command || command === 'help') {
    console.log('群知识助手\nimport --db <file> --group <scope> <document.md|document.txt>\nimport-qa --db <file> --group <scope> <qa.json>\nimport-links --db <file> --group <scope> <links.txt>\nimport-notion --db <file> --group <scope> <notion-snapshot.json>\nreplay --db <file> --group <scope> --self <bot-id> --event <event.json> [--demo|--agent-demo]\nmodel-check --db <file> --group <scope> <case.json> [--demo]\ndiagnose --db <file> --group <scope> --message <id>\nrun --db <file> --group <scope> --self <bot-id>\ndoctor\nDemo modes use synthetic models and transport, not a live QQ connection.');
    return;
  }
  if (command === 'doctor') {
    const identity = configuredModelIdentity();
    const chatgpt = identity.provider === 'chatgpt' ? await chatGPTClient().getSession() : undefined;
    console.log(JSON.stringify({ node: process.version, modelProvider: identity.provider, model: identity.model, modelConfigured: chatgpt ? chatgpt.sharing : Boolean(process.env.COMMANDCODE_API_KEY), searchConfigured: Boolean(process.env.TAVILY_API_KEY), oneBotConfigured: Boolean(process.env.ONEBOT_WS_URL), note: 'Configuration presence is not live verification.' }));
    return;
  }
  if (!['import', 'import-qa', 'import-links', 'import-notion', 'replay', 'run', 'model-check', 'diagnose'].includes(command)) throw new Error('Unknown command. Use --help');
  if (!values.db || !values.group) throw new Error('--db and --group are required');
  const group = groupScope(values.group);
  const filename = resolve(values.db);
  if (command === 'diagnose') {
    if (!values.message || !/^-?\d{1,20}$/.test(values.message) || positionals.length !== 1 || values.demo) throw new Error('--message is required');
    console.log(JSON.stringify(diagnose(filename, group, values.message)));
    return;
  }
  if (command === 'model-check') {
    const input = positionals[1];
    if (!input || positionals.length !== 2 || values.event || values.self) throw new Error('Provide one acceptance case');
    const report = await modelAcceptance(filename, group, input, values.demo ? new DemoModel() : configuredModel());
    console.log(JSON.stringify({ ...report, mode: values.demo ? 'synthetic-offline-demo' : 'live-model', ...(values.demo ? { provider: 'synthetic', model: 'demo' } : configuredModelIdentity()) }));
    if (report.status !== 'passed') process.exitCode = 1;
    return;
  }
  mkdirSync(dirname(filename), { recursive: true });
  const store = new KnowledgeStore(filename);
  try {
    if (command.startsWith('import')) {
      const input = positionals[1];
      if (!input || positionals.length !== 2) throw new Error('Provide one document');
      if (command === 'import-links') {
        const report = await importLinks(store, group, input); console.log(JSON.stringify(report)); if (report.failed) process.exitCode = 1;
      } else if (command === 'import-notion') {
        const report = importNotionSnapshot(store, group, input); console.log(JSON.stringify(report)); if (report.failed) process.exitCode = 1;
      } else console.log(JSON.stringify(command === 'import-qa' ? importQa(store, group, input) : importDocument(store, group, input)));
      return;
    }
    if (!values.self || !/^\d{1,20}$/.test(values.self)) throw new Error('--self is required');
    if (command === 'run') {
      if (values.demo) throw new Error('Use replay --demo for synthetic demonstrations');
      const url = process.env.ONEBOT_WS_URL;
      const token = process.env.ONEBOT_TOKEN;
      if (!url || !token) throw new Error('ONEBOT_WS_URL and ONEBOT_TOKEN are required');
      const controller = new AbortController();
      if (process.env.QQBOT_MODEL_PROVIDER === 'chatgpt' && !(await chatGPTClient().getSession()).sharing) throw new Error('ChatGPT plan authorization is required');
      const model = configuredModel(controller.signal);
      const lease = new RuntimeLease(filename);
      const { startRuntime } = await import('./runtime.ts');
      let runtime: Awaited<ReturnType<typeof startRuntime>> | undefined;
      try {
        runtime = await startRuntime({ store, model, group, selfId: values.self, url, token,
          supplement: configuredSupplement(),
          onStatus(status) { console.log(JSON.stringify({ type: 'connection', status })); },
        });
        await new Promise<void>(resolveStop => {
          const stop = () => { stoppedBySignal = true; controller.abort(); resolveStop(); };
          process.once('SIGINT', stop); process.once('SIGTERM', stop);
          const snapshot = store.runtimeSnapshot();
          console.log(JSON.stringify({ type: 'runtime', status: 'ready', ...configuredModelIdentity(), gitRevision: snapshot?.gitRevision ?? null, gitDirty: snapshot?.gitDirty ?? null }));
        });
      } finally { controller.abort(); await runtime?.close(); lease.close(); }
      return;
    }
    if (!values.event) throw new Error('--event is required');
    const raw: unknown = JSON.parse(fileText(values.event, 256 * 1024));
    if (values.demo && values['agent-demo']) throw new Error('Choose one synthetic replay mode');
    const agentDemo = Boolean(values['agent-demo']);
    const app = new Assistant({ store, model: agentDemo ? new DemoAgentModel() : values.demo ? new DemoModel() : configuredModel(), groups: new Set([group]), selfId: values.self,
      ...(values.demo || agentDemo ? {} : { supplement: configuredSupplement() }),
      transport: { async send() { return { kind: 'confirmed', messageId: 'synthetic-reply' }; } },
    });
    const lease = new RuntimeLease(filename);
    try {
      const recovered = await app.recover();
      const result = await app.handle(raw);
      console.log(JSON.stringify({ mode: agentDemo ? 'synthetic-agent-and-transport' : values.demo ? 'synthetic-model-and-transport' : 'live-model-synthetic-transport', recovered, ...result }));
      if (result.kind === 'failed' || result.kind === 'uncertain') process.exitCode = 1;
    } finally { lease.close(); }
  } finally {
    store.close();
  }
}

main().then(() => { if (stoppedBySignal) process.exit(0); }).catch(error => {
  console.error(error instanceof Error ? error.message : 'Command failed');
  process.exitCode = 1;
});
