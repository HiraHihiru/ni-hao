import { parseAccessConfig, parseGroupMessageRetentionDays, parseSourceVisibility } from './boundary/access.ts';
import { inspectCapture } from './ops/trace-inspect.ts';
import { servicesPreflight } from './ops/services-preflight.ts';
import { configureCapture } from './ops/turn-capture.ts';
import { replayCapture } from './ops/captured-replay.ts';
import { readFileSync, statSync, mkdirSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { groupScope, parseGroupScopes } from './agent/domain.ts';
import { KnowledgeStore } from './knowledge/store.ts';
import { Assistant } from './agent/assistant.ts';
import { CommandCodeModel, OpenAIModel, configuredModelIdentity, DemoAgentModel, DemoModel } from './model/model.ts';
import { FallbackAnswerModel, parseFallbackOpenAIConfig } from './model/fallback-model.ts';
import type { AnswerModel, Supplement } from './agent/domain.ts';
import { RuntimeLease } from './ops/runtime-lease.ts';
import { importDocument, importLinks, importQa } from './knowledge/importer.ts';
import { importNotionSnapshot } from './knowledge/notion-snapshot.ts';
import { importPdf } from './knowledge/pdf-importer.ts';
import { extname, dirname, resolve } from 'node:path';
import { diagnose } from './ops/diagnostics.ts';
import { modelAcceptance } from './model/model-acceptance.ts';
import { runDreamCli } from './ops/dream-cli.ts';
import { PublicSupplement } from './knowledge/supplement.ts';
import { modelRequestSettings } from './model/model-settings.ts';
import { createConfiguredWebSearch } from './knowledge/public-web.ts';
import { configuredDreamModelConfig, type DreamModelConfig } from './ops/dream-model.ts';
import { tagImportedSourceChunks, tagUntaggedGroupSources } from './knowledge/import-tagging.ts';
import { detectImportConflicts } from './knowledge/import-conflict.ts';
import { mapConflictRelationToLinkRelation, parseSourceLinkRelation, SOURCE_LINK_RELATIONS } from './knowledge/source-links.ts';

function configuredSupplement(): Supplement {
  return new PublicSupplement(createConfiguredWebSearch(process.env));
}

function configuredModel(signal?: AbortSignal): AnswerModel {
  const identity = configuredModelIdentity();
  if (identity.provider === 'openai') {
    const key = process.env.OPENAI_API_KEY;
    if (!key) throw new Error('OPENAI_API_KEY is not configured');
    const primary = new OpenAIModel({ apiKey: key, model: identity.model, baseUrl: process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1', ...modelRequestSettings(process.env), signal });
    const fallbackConfig = parseFallbackOpenAIConfig(process.env, signal);
    return fallbackConfig ? new FallbackAnswerModel({ primary, fallback: new OpenAIModel(fallbackConfig) }) : primary;
  }
  const key = process.env.COMMANDCODE_API_KEY;
  if (!key) throw new Error('COMMANDCODE_API_KEY is not configured');
  return new CommandCodeModel({ apiKey: key, model: identity.model, baseUrl: process.env.COMMANDCODE_BASE_URL ?? 'https://api.commandcode.ai/provider/v1', ...modelRequestSettings(process.env), signal });
}

function fileText(filename: string, maxBytes: number): string {
  if (statSync(filename).size > maxBytes) throw new Error('Input file exceeds limit');
  return readFileSync(filename, 'utf8');
}

function optionalDreamModelConfig(): DreamModelConfig | undefined {
  try { return configuredDreamModelConfig(process.env); } catch { return undefined; }
}

async function enrichImportReport(
  store: KnowledgeStore,
  group: ReturnType<typeof groupScope>,
  sourceId: string,
  fallbackVisibility: ReturnType<typeof parseSourceVisibility> | undefined,
  options: { tag: boolean; checkConflicts: boolean; modelConfig?: DreamModelConfig },
) {
  const doc = store.readSourceFullMarkdown(group, sourceId);
  const title = doc?.title ?? '';
  const visibility = doc?.visibility ?? fallbackVisibility ?? 'private';
  const tagging = options.tag
    ? await tagImportedSourceChunks({ store, group, sourceId, title, visibility, modelConfig: options.modelConfig })
    : undefined;
  const rawConflicts = options.checkConflicts
    ? await detectImportConflicts({ store, group, title, text: doc?.text ?? '', excludeSourceId: sourceId, modelConfig: options.modelConfig })
    : undefined;
  let savedLinks = 0;
  if (rawConflicts?.status === 'checked' && rawConflicts.conflicts.length > 0) {
    for (const finding of rawConflicts.conflicts) {
      const res = store.upsertSourceLink(group, {
        fromSourceId: sourceId, toSourceId: finding.targetSourceId,
        relation: mapConflictRelationToLinkRelation(finding.relation), note: finding.note, createdBy: 'import-conflict',
      });
      if (res.ok) savedLinks += 1;
    }
  }
  const conflicts = rawConflicts && savedLinks > 0 ? { ...rawConflicts, savedLinks } : rawConflicts;
  return { tagging, conflicts };
}

function runLinkSourcesCommand(
  store: KnowledgeStore,
  group: ReturnType<typeof groupScope>,
  subcommand: string | undefined,
  values: { from?: string; to?: string; relation?: string; note?: string; source?: string },
): void {
  if (subcommand === 'add') {
    const fromSourceId = values.from?.trim();
    const toSourceId = values.to?.trim();
    const rel = values.relation?.trim();
    if (!fromSourceId || !toSourceId || !rel) throw new Error('link-sources add requires --from, --to, and --relation');
    const res = store.upsertSourceLink(group, { fromSourceId, toSourceId, relation: parseSourceLinkRelation(rel), note: values.note, createdBy: 'cli' });
    if (!res.ok) throw new Error(`Failed to link sources: ${res.reason}`);
    console.log(JSON.stringify(res));
    return;
  }
  const relation = values.relation !== undefined ? parseSourceLinkRelation(values.relation) : undefined;
  if (subcommand === 'list') {
    const links = store.listSourceLinks(group, { ...(values.source?.trim() ? { sourceId: values.source.trim() } : {}), ...(relation ? { relation } : {}) });
    console.log(JSON.stringify({ group, count: links.length, links }));
    return;
  }
  if (subcommand === 'remove') {
    const fromSourceId = values.from?.trim();
    const toSourceId = values.to?.trim();
    if (!fromSourceId || !toSourceId) throw new Error('link-sources remove requires --from and --to');
    console.log(JSON.stringify({ ok: true, ...store.deleteSourceLink(group, { fromSourceId, toSourceId, ...(relation ? { relation } : {}) }) }));
    return;
  }
  throw new Error('Usage: link-sources <add|list|remove>');
}

async function runImportCommand(
  store: KnowledgeStore,
  group: ReturnType<typeof groupScope>,
  command: string,
  input: string,
  visibility?: ReturnType<typeof parseSourceVisibility>,
  flags?: { tag?: boolean; checkConflicts?: boolean },
): Promise<void> {
  if (command === 'import-links') {
    const report = await importLinks(store, group, input); console.log(JSON.stringify(report)); if (report.failed) process.exitCode = 1;
    return;
  }
  const tag = Boolean(flags?.tag);
  const checkConflicts = Boolean(flags?.checkConflicts);
  const modelConfig = (tag || checkConflicts) ? optionalDreamModelConfig() : undefined;
  if (command === 'import-notion') {
    const report = importNotionSnapshot(store, group, input, { visibility });
    if (!tag && !checkConflicts) { console.log(JSON.stringify(report)); if (report.failed) process.exitCode = 1; return; }
    const tagging = tag ? [] as Array<Record<string, unknown>> : undefined;
    const conflicts = checkConflicts ? [] as Array<Record<string, unknown>> : undefined;
    for (const page of report.pages) {
      const extra = await enrichImportReport(store, group, page.sourceId, visibility, { tag, checkConflicts, modelConfig });
      if (tagging && extra.tagging) tagging.push({ sourceId: page.sourceId, ...extra.tagging });
      if (conflicts && extra.conflicts) conflicts.push({ sourceId: page.sourceId, ...extra.conflicts });
    }
    console.log(JSON.stringify({ ...report, ...(tagging ? { tagging } : {}), ...(conflicts ? { conflicts } : {}) }));
    if (report.failed) process.exitCode = 1;
    return;
  }
  const report = (command === 'import-pdf' || (command === 'import' && extname(input).toLowerCase() === '.pdf'))
    ? await importPdf(store, group, input, { visibility })
    : (command === 'import-qa' ? importQa(store, group, input, { visibility }) : importDocument(store, group, input, { visibility }));
  if (!tag && !checkConflicts) { console.log(JSON.stringify(report)); return; }
  const extra = await enrichImportReport(store, group, report.sourceId, visibility, { tag, checkConflicts, modelConfig });
  console.log(JSON.stringify({ ...report, ...(extra.tagging ? { tagging: extra.tagging } : {}), ...(extra.conflicts ? { conflicts: extra.conflicts } : {}) }));
}

function doctorReport(): string {
  const identity = configuredModelIdentity();
  const searchProviders = createConfiguredWebSearch(process.env).providerIds();
  const fallbackModel = process.env.QQBOT_FALLBACK_OPENAI_MODEL?.trim() || null;
  const fallbackModelConfigured = Boolean(process.env.QQBOT_FALLBACK_OPENAI_API_KEY?.trim() && fallbackModel);
  const modelConfigured = Boolean(identity.provider === 'openai' ? process.env.OPENAI_API_KEY : process.env.COMMANDCODE_API_KEY);
  return JSON.stringify({
    node: process.version, modelProvider: identity.provider, model: identity.model, modelConfigured,
    fallbackModelConfigured, fallbackModel, searchConfigured: searchProviders.length > 0, searchProviders,
    oneBotConfigured: Boolean(process.env.ONEBOT_WS_URL), note: 'Configuration presence is not live verification.',
  });
}

let stoppedBySignal = false;

async function runBotSession(
  store: KnowledgeStore,
  filename: string,
  group: ReturnType<typeof groupScope>,
  runGroups: ReturnType<typeof parseGroupScopes> | undefined,
  command: string,
  values: { self?: string; demo?: boolean; 'agent-demo'?: boolean; event?: string },
): Promise<void> {
  if (!values.self || !/^\d{1,20}$/.test(values.self)) throw new Error('--self is required');
  if (command === 'run') {
    if (values.demo) throw new Error('Use replay --demo for synthetic demonstrations');
    const url = process.env.ONEBOT_WS_URL;
    const token = process.env.ONEBOT_TOKEN;
    if (!url || !token) throw new Error('ONEBOT_WS_URL and ONEBOT_TOKEN are required');
    const controller = new AbortController();
    const model = configuredModel(controller.signal);
    const lease = new RuntimeLease(filename);
    const { startRuntime } = await import('./onebot/runtime.ts');
    let runtime: Awaited<ReturnType<typeof startRuntime>> | undefined;
    const access = parseAccessConfig(process.env);
    try {
      runtime = await startRuntime({ store, model, groups: runGroups, selfId: values.self, url, token,
        managedStartupId: process.env.QQBOT_MANAGED_STARTUP_ID,
        supplement: configuredSupplement(),
        access,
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
  const access = parseAccessConfig(process.env);
  const app = new Assistant({ store, model: agentDemo ? new DemoAgentModel() : values.demo ? new DemoModel() : configuredModel(), groups: new Set([group]), selfId: values.self, access,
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
}

async function main(): Promise<void> {
  if (process.argv[2] === 'dream' || process.argv[2] === 'dream-review') { await runDreamCli(process.argv.slice(2)); return; }
  const { values, positionals } = parseArgs({ options: {
    help: { type: 'boolean' }, db: { type: 'string' }, group: { type: 'string' }, groups: { type: 'string' }, self: { type: 'string' }, event: { type: 'string' }, demo: { type: 'boolean' }, 'agent-demo': { type: 'boolean' }, visibility: { type: 'string' },
    tag: { type: 'boolean' }, 'check-conflicts': { type: 'boolean' }, limit: { type: 'string' }, 'dry-run': { type: 'boolean' },
    from: { type: 'string' }, to: { type: 'string' }, relation: { type: 'string' }, note: { type: 'string' }, source: { type: 'string' },
    message: { type: 'string' }, 'capture-dir': { type: 'string' }, 'trace-endpoint': { type: 'string' }, capture: { type: 'string' }, content: { type: 'boolean' }, 'entry-offset': { type: 'string' }, 'entry-limit': { type: 'string' }, 'max-output-bytes': { type: 'string' }, inventory: { type: 'string' },
  }, allowPositionals: true, strict: true });
  const command = positionals[0];
  if (values.help || !command || command === 'help') {
    console.log(`群知识助手\nimport --db <file> --group <scope> [--visibility private|public] [--tag] [--check-conflicts] <document.md|document.txt|document.pdf>\nimport-pdf --db <file> --group <scope> [--visibility private|public] [--tag] [--check-conflicts] <document.pdf>\nimport-qa --db <file> --group <scope> [--visibility private|public] [--tag] [--check-conflicts] <qa.json>\nimport-links --db <file> --group <scope> <links.txt>\nimport-notion --db <file> --group <scope> [--visibility private|public] [--tag] [--check-conflicts] <notion-snapshot.json>\ntag-sources --db <file> --group <scope> [--limit <n>] [--dry-run]\nlink-sources <add|list|remove> --db <file> --group <scope> [--from <id> --to <id> --relation <${SOURCE_LINK_RELATIONS.join('|')}> --note <text>] [--source <id>]\nreplay --db <file> --group <scope> --self <bot-id> --event <event.json> [--demo|--agent-demo]\ndream --db <file> --group <scope> [--mode all|gaps|group] [--since-hours 24] [--max-messages 200] [--max-gaps 100] [--max-llm-calls 4] [--dry-run] [--demo] [--report-out <file.md>]\ndream-review <list|approve|reject> --db <file> --group <scope> [--id <item-id>] [--visibility private|public] [--out <dir>]\ntrace-replay --capture <capture.json>\ntrace-inspect --capture <absolute-local-file> [--content --entry-offset 0 --entry-limit 8 --max-output-bytes 65536]\nservices-preflight --inventory <absolute-local-json>\nrun/replay tracing requires --capture-dir <absolute-private-dir> --trace-endpoint <http://127.0.0.1:port/v1/traces>\nmodel-check --db <file> --group <scope> <case.json> [--demo]\ndiagnose --db <file> --group <scope> --message <id>\nrun --db <file> <--group <scope> | --groups <s1,s2,...>> --self <bot-id>\ndoctor\nDemo modes use synthetic models and transport, not a live QQ connection.`);
    return;
  }
  if (command === 'trace-inspect') {
    if (!values.capture || positionals.length !== 1 || Object.keys(values).some(key => !['capture', 'content', 'entry-offset', 'entry-limit', 'max-output-bytes'].includes(key))) throw new Error('trace-inspect accepts only local capture and inspection options');
    console.log(inspectCapture(values.capture, { content: values.content, ...(values['entry-offset'] !== undefined ? { entryOffset: Number(values['entry-offset']) } : {}), ...(values['entry-limit'] !== undefined ? { entryLimit: Number(values['entry-limit']) } : {}), ...(values['max-output-bytes'] !== undefined ? { maxOutputBytes: Number(values['max-output-bytes']) } : {}) }));
    return;
  }
  if (command === 'services-preflight') {
    if (!values.inventory || positionals.length !== 1 || Object.keys(values).some(key => key !== 'inventory')) throw new Error('services-preflight accepts only --inventory');
    const report = await servicesPreflight(values.inventory); console.log(JSON.stringify(report)); if (!report.ready) process.exitCode = 2;
    return;
  }
  if (values.inventory || values.content !== undefined || values['entry-offset'] !== undefined || values['entry-limit'] !== undefined || values['max-output-bytes'] !== undefined) throw new Error('Inspection options require their dedicated command');
  if (command === 'trace-replay') {
    if (!values.capture || Object.keys(values).some(key => key !== 'capture') || positionals.length !== 1) throw new Error('trace-replay accepts only --capture; a scratch database is always created');
    console.log(JSON.stringify(await replayCapture(resolve(values.capture))));
    return;
  }
  if ((values['capture-dir'] || values['trace-endpoint']) && !['run', 'replay'].includes(command)) throw new Error('Tracing is supported only for run and replay');
  if (values.capture) throw new Error('--capture is only for trace-replay');
  if (command === 'doctor') { console.log(doctorReport()); return; }
  if (!['import', 'import-pdf', 'import-qa', 'import-links', 'import-notion', 'tag-sources', 'link-sources', 'replay', 'run', 'model-check', 'diagnose'].includes(command)) throw new Error('Unknown command. Use --help');
  if (values.visibility !== undefined && !['import', 'import-pdf', 'import-qa', 'import-notion'].includes(command)) throw new Error('--visibility is supported only for import, import-pdf, import-qa, and import-notion');
  if ((values.tag || values['check-conflicts']) && !['import', 'import-pdf', 'import-qa', 'import-notion'].includes(command)) throw new Error('--tag and --check-conflicts are supported only for import, import-pdf, import-qa, and import-notion');
  if ((values.limit !== undefined || values['dry-run']) && command !== 'tag-sources') throw new Error('--limit and --dry-run are supported only for tag-sources');
  if ((values.from !== undefined || values.to !== undefined || values.relation !== undefined || values.note !== undefined || values.source !== undefined) && command !== 'link-sources') throw new Error('--from, --to, --relation, --note, and --source are supported only for link-sources');
  const visibility = values.visibility !== undefined ? parseSourceVisibility(values.visibility) : undefined;
  if (values.groups !== undefined && command !== 'run') throw new Error('--groups is supported only for run');
  if (command === 'run' && values.group !== undefined && values.groups !== undefined) throw new Error('Specify either --group or --groups, not both');
  if (!values.db || (!values.group && !(command === 'run' && values.groups))) throw new Error('--db and --group are required');
  const runGroups = command === 'run' ? parseGroupScopes(values.groups ?? values.group!) : undefined;
  const group = runGroups ? runGroups[0]! : groupScope(values.group!);
  const filename = resolve(values.db);
  if (command === 'diagnose') {
    if (!values.message || !/^-?\d{1,20}$/.test(values.message) || positionals.length !== 1 || values.demo) throw new Error('--message is required');
    console.log(JSON.stringify(await diagnose(filename, group, values.message)));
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
  const store = new KnowledgeStore(filename, { groupMessageRetentionDays: parseGroupMessageRetentionDays(process.env.QQBOT_GROUP_MESSAGE_RETENTION_DAYS) });
  let tracing;
  try {
    if (command === 'run' || command === 'replay') {
      const flags = values['capture-dir'] !== undefined || values['trace-endpoint'] !== undefined;
      tracing = await configureCapture(flags ? values['capture-dir'] : process.env.QQBOT_TRACE_CAPTURE_DIR, flags ? values['trace-endpoint'] : process.env.QQBOT_TRACE_ENDPOINT);
    }
    if (command === 'tag-sources') {
      if (positionals.length !== 1) throw new Error('tag-sources takes no positional arguments');
      const dryRun = Boolean(values['dry-run']);
      const limit = values.limit !== undefined ? Number(values.limit) : undefined;
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new Error('--limit must be a positive integer');
      const modelConfig = dryRun ? undefined : configuredDreamModelConfig(process.env);
      console.log(JSON.stringify(await tagUntaggedGroupSources({ store, group, modelConfig, limit, dryRun })));
      return;
    }
    if (command === 'link-sources') {
      if (positionals.length !== 2) throw new Error('Usage: link-sources <add|list|remove>');
      runLinkSourcesCommand(store, group, positionals[1], values);
      return;
    }
    if (command.startsWith('import')) {
      const input = positionals[1];
      if (!input || positionals.length !== 2) throw new Error('Provide one document');
      await runImportCommand(store, group, command, input, visibility, { tag: values.tag, checkConflicts: values['check-conflicts'] });
      return;
    }
    await runBotSession(store, filename, group, runGroups, command, values);
  } finally {
    store.close();
    await tracing?.close();
  }
}

main().then(() => { if (stoppedBySignal) process.exit(0); }).catch(error => {
  console.error(error instanceof Error ? error.message : 'Command failed');
  process.exitCode = 1;
});
