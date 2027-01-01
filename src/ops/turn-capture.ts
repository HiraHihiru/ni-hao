import { sanitizeSendDiagnostic } from './send-diagnostic.ts';
import { CAPTURE_IO_CONCURRENCY, mapWithConcurrency } from './capture-list.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Agent } from 'node:http';
import type { ClientRequestArgs } from 'node:http';
import type { Duplex } from 'node:stream';
import { Socket } from 'node:net';
import { z } from 'zod';
import { context, trace, SpanStatusCode } from '@opentelemetry/api';
import type { Span, Attributes } from '@opentelemetry/api';
import type { BasicTracerProvider, ReadableSpan, SpanProcessor } from '@opentelemetry/sdk-trace-base';
import type { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import type { OpenInferenceBatchSpanProcessor } from '@arizeai/phoenix-otel/vercel';
import type { OpenTelemetry } from '@ai-sdk/otel';
import type { Question, TurnResult, MessageState } from '../agent/domain.ts';
import { conversationSchema } from '../memory/conversation.ts';
import { memorySnapshotSchema } from '../memory/memory.ts';
import type { ConversationState } from '../memory/conversation.ts';
import { ModelFailureError, sanitizeFailure } from '../model/model-failure.ts';

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 128;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const json = (value: unknown): unknown => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
export function sameCaptured(left: unknown, right: unknown): boolean { return isDeepStrictEqual(json(left), json(right)); }
const entrySchema = z.object({ port: z.enum(['answer', 'act', 'retrieve', 'supplement', 'url-read', 'send', 'compact']), input: z.unknown(), result: z.unknown().optional(), failure: z.unknown().optional() }).strict();
export type CaptureEntry = z.infer<typeof entrySchema>;
const outcomeSchema = z.object({ semantic: z.enum(['answered', 'chat', 'clarify', 'unknown', 'failed']), delivery: z.enum(['confirmed', 'failed', 'unknown', 'not-attempted']), reason: z.enum(['complete', 'public-policy', 'citation', 'budget', 'missing-service', 'model-error', 'retrieval-error', 'supplement-error', 'cancel', 'timeout', 'interrupted']), result: z.unknown(), ledger: z.enum(['processing', 'sending', 'sent', 'uncertain', 'failed']).optional() }).strict();
export type TurnOutcome = z.infer<typeof outcomeSchema>;
const archiveHintTopicSchema = z.object({ id: z.string().max(64), topic: z.string().max(160), archivedAt: z.number().int().nonnegative() }).strict();
const archiveHintSchema = z.object({
  recentArchivedCount: z.number().int().nonnegative(),
  lastInteractionAt: z.number().int().nonnegative().optional(),
  archivedTopicCount: z.number().int().nonnegative().optional(),
  recentTopics: z.array(archiveHintTopicSchema).max(8).optional(),
}).strict();
const bodySchema = z.object({ schemaVersion: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(6), z.literal(7), z.literal(8), z.literal(9), z.literal(10), z.literal(11), z.literal(12)]), runId: z.uuid(), replayOf: z.uuid().optional(), revision: z.string().regex(/^[a-f0-9]{64}$/), question: z.object({ key: z.string(), group: z.string(), messageId: z.string(), senderId: z.string().optional(), text: z.string() }).strict(), selfId: z.string(), provenance: z.enum(['incoming', 'recovery']), agent: z.boolean(), supplement: z.boolean(), complete: z.boolean(), incompleteReason: z.string().optional(), replayable: z.boolean(), replayReason: z.string().optional(), promptIdentity: z.string().max(200).optional(), modelInfo: z.object({ provider: z.string().max(80), configuredModel: z.string().max(200) }).strict().optional(), memoryTime: z.number().int().nonnegative().optional(), commitTime: z.number().int().nonnegative().optional(), memoryBefore: memorySnapshotSchema.optional(), memoryAfter: memorySnapshotSchema.optional(), conversation: conversationSchema.optional(), afterConversation: conversationSchema.optional(), archiveHint: archiveHintSchema.optional(), conversationSeqBefore: z.number().int().nonnegative().optional(), conversationSeqAfter: z.number().int().nonnegative().optional(), entries: z.array(entrySchema).max(MAX_ENTRIES), observations: z.array(z.unknown()).max(MAX_ENTRIES), outcome: outcomeSchema.optional() }).strict();
export type CaptureBody = z.infer<typeof bodySchema>;

const captureEnvelopeSchema = z.object({ checksum: z.string(), capture: bodySchema }).strict();
let cachedSourceRevision: string | undefined;
let pendingSourceRevision: Promise<string> | undefined;

function computeSourceRevisionFromContents(files: readonly string[], contents: readonly string[], lockContent: string): string {
  return hash(
    files.map((name, index) => `${name}\0${contents[index]!.replace(/\r\n/g, '\n')}`).join('\0')
    + lockContent.replace(/\r\n/g, '\n'),
  );
}

function sourceRevision(): string {
  if (cachedSourceRevision !== undefined) return cachedSourceRevision;
  const root = fileURLToPath(new URL('../', import.meta.url));
  const files = readdirSync(root, { recursive: true }).map(name => String(name).replace(/\\/g, '/')).filter(name => name.endsWith('.ts')).sort();
  const contents = files.map(name => readFileSync(join(root, name), 'utf8'));
  const lockContent = readFileSync(join(root, '../package-lock.json'), 'utf8');
  cachedSourceRevision = computeSourceRevisionFromContents(files, contents, lockContent);
  return cachedSourceRevision;
}

async function sourceRevisionAsync(): Promise<string> {
  if (cachedSourceRevision !== undefined) return cachedSourceRevision;
  if (pendingSourceRevision) return pendingSourceRevision;
  pendingSourceRevision = (async () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const files = (await readdir(root, { recursive: true })).map(name => String(name).replace(/\\/g, '/')).filter(name => name.endsWith('.ts')).sort();
    const [contents, lockContent] = await Promise.all([
      mapWithConcurrency(files, CAPTURE_IO_CONCURRENCY, name => readFile(join(root, name), 'utf8')),
      readFile(join(root, '../package-lock.json'), 'utf8'),
    ]);
    const revision = computeSourceRevisionFromContents(files, contents, lockContent);
    cachedSourceRevision = revision;
    return revision;
  })().finally(() => {
    pendingSourceRevision = undefined;
  });
  return pendingSourceRevision;
}

function loopbackEndpoint(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || !url.port || url.pathname !== '/v1/traces' || url.username || url.password || url.search || url.hash || url.href !== value) throw new Error('Trace endpoint requires an explicit literal loopback HTTP port and /v1/traces');
  return value;
}

function parseCaptureForInspection(rawText: string, revision: string): { body: CaptureBody; sourceCompatibility: 'matching' | 'mismatched' } {
  const raw = JSON.parse(rawText) as { checksum: string; capture: unknown };
  if (hash(JSON.stringify(raw.capture)) !== raw.checksum) throw new Error('Capture checksum mismatch');
  const envelope = captureEnvelopeSchema.parse(raw);
  return { body: envelope.capture, sourceCompatibility: envelope.capture.revision === revision ? 'matching' : 'mismatched' };
}

export function readCaptureForInspection(filename: string): { body: CaptureBody; sourceCompatibility: 'matching' | 'mismatched' } {
  if (statSync(filename).size > MAX_BYTES) throw new Error('Capture exceeds byte limit');
  return parseCaptureForInspection(readFileSync(filename, 'utf8'), sourceRevision());
}

export async function readCaptureForInspectionAsync(filename: string): Promise<{ body: CaptureBody; sourceCompatibility: 'matching' | 'mismatched' }> {
  const info = await stat(filename);
  if (info.size > MAX_BYTES) throw new Error('Capture exceeds byte limit');
  const [rawText, revision] = await Promise.all([readFile(filename, 'utf8'), sourceRevisionAsync()]);
  return parseCaptureForInspection(rawText, revision);
}

export function readCapture(filename: string): CaptureBody {
  const inspected = readCaptureForInspection(filename);
  if (inspected.sourceCompatibility !== 'matching') throw new Error('Capture source revision mismatch');
  return inspected.body;
}

export class TurnCapture {
  body: CaptureBody;
  span?: Span;
  private ended = false;
  private bytes = 0;
  get finalized(): boolean { return this.ended; }
  constructor(body: CaptureBody, span?: Span) { this.body = body; this.span = span; }
  append(target: 'entries' | 'observations', value: unknown): void {
    if (this.ended) return;
    try {
      const copied = json(value);
      const size = Buffer.byteLength(JSON.stringify(copied));
      if (this.body.entries.length + this.body.observations.length >= MAX_ENTRIES || this.bytes + size > MAX_BYTES - 131072) { this.incomplete('capture-quota'); return; }
      this.bytes += size;
      if (target === 'entries') this.body.entries.push(copied as CaptureEntry); else this.body.observations.push(copied);
    } catch { this.incomplete('capture-serialization'); }
  }
  incomplete(reason: string): void { this.body.complete = false; this.body.incompleteReason = reason; }
  finish(): void { this.ended = true; }
  reserve(port: CaptureEntry['port'], input: unknown): CaptureEntry | undefined {
    const previous = this.body.entries.length;
    this.append('entries', { port, input });
    return this.body.entries.length > previous ? this.body.entries.at(-1) : undefined;
  }
  settle(entry: CaptureEntry | undefined, value: { result: unknown } | { failure: unknown }): void {
    if (!entry || this.ended) return;
    try {
      const copied = json(value) as typeof value;
      const size = Buffer.byteLength(JSON.stringify(copied));
      if (this.bytes + size > MAX_BYTES - 131072) { this.incomplete('capture-quota'); return; }
      this.bytes += size;
      Object.assign(entry, copied);
    } catch { this.incomplete('capture-serialization'); }
  }
}

export const turnContext = new AsyncLocalStorage<TurnCapture>();
export function isCaptureActive(): boolean {
  const capture = turnContext.getStore();
  return Boolean(capture && !capture.finalized);
}
export function observe(value: unknown): void {
  const capture = turnContext.getStore();
  capture?.append('observations', value);
  if (!capture || capture.finalized) return;
  const item = value as { type?: string; system?: string; prompt?: string; text?: string; stage?: string; result?: string; evidenceIds?: string[] };
  if (item.type === 'model-input') spanContent(trace.getSpan(context.active()), 'input.value', { system: item.system, prompt: item.prompt });
  if (item.type === 'model-output' && typeof item.text === 'string') spanContent(trace.getSpan(context.active()), 'output.value', item.text);
  if (item.type === 'stage' && item.stage === 'model' && item.result === 'answered') capture.span?.setAttribute('qqbot.used_evidence_ids', JSON.stringify(item.evidenceIds));
}
export function outcome(value: Pick<TurnOutcome, 'semantic' | 'delivery' | 'reason'>): void {
  const capture = turnContext.getStore();
  if (capture && !capture.finalized) capture.body.outcome = { ...value, result: undefined };
}

function safeError(error: unknown) { return error instanceof ModelFailureError ? sanitizeFailure(error.failure) ?? { kind: 'internal' as const, code: 'unexpected' as const } : { kind: 'internal' as const, code: 'unexpected' as const }; }
function spanContent(span: Span | undefined, key: 'input.value' | 'output.value', value: unknown): void {
  if (!span) return;
  try {
    const content = typeof value === 'string' ? value : JSON.stringify(value);
    if (Buffer.byteLength(content) <= 256 * 1024) span?.setAttribute(key, content);
    else turnContext.getStore()?.incomplete('span-content-quota');
  } catch { turnContext.getStore()?.incomplete('span-content-serialization'); }
}
export async function capturePort<T>(port: CaptureEntry['port'], input: unknown, call: () => Promise<T>): Promise<T> {
  const capture = turnContext.getStore();
  if (!capture) return call();
  const entry = capture.reserve(port, input);
  const span = capture.span && manager?.provider.getTracer('qqbot-port').startSpan(`qqbot.${port}`, { attributes: { 'openinference.span.kind': port === 'act' || port === 'answer' ? 'CHAIN' : 'TOOL', 'qqbot.port': port } });
  spanContent(span, 'input.value', input);
  try {
    const result = await (span ? context.with(trace.setSpan(context.active(), span), call) : call());
    capture.settle(entry, { result });
    if (port === 'send') {
      const diagnostic = sanitizeSendDiagnostic((result as { diagnostic?: unknown })?.diagnostic, (result as { kind?: unknown })?.kind);
      if (diagnostic) {
        const attributes = { 'qqbot.send.reason': diagnostic.reason, ...(diagnostic.echo ? { 'qqbot.send.echo': diagnostic.echo } : {}), ...(diagnostic.retcode !== undefined ? { 'qqbot.send.retcode': String(diagnostic.retcode) } : {}) };
        span?.setAttributes(attributes); capture.span?.setAttributes(attributes);
      }
    }
    if (port === 'send' || port === 'supplement') spanContent(span, 'output.value', result);
    const kind = (result as { kind?: string })?.kind;
    span?.setStatus({ code: kind === 'failed' || kind === 'invalid' || (port === 'send' && kind === 'unknown') ? SpanStatusCode.ERROR : SpanStatusCode.OK });
    return result;
  }
  catch (error) { capture.settle(entry, { failure: safeError(error) }); span?.setStatus({ code: SpanStatusCode.ERROR }); throw error; }
  finally { span?.end(); }
}
export function captureRetrieve<T>(input: unknown, call: () => T): T {
  const capture = turnContext.getStore();
  const entry = capture?.reserve('retrieve', input);
  const span = capture?.span && manager?.provider.getTracer('qqbot-port').startSpan('qqbot.retrieve', { attributes: { 'openinference.span.kind': 'RETRIEVER' } });
  spanContent(span, 'input.value', input);
  try { const result = call(); capture?.settle(entry, { result }); spanContent(span, 'output.value', result); span?.setStatus({ code: SpanStatusCode.OK }); return result; }
  catch (error) { capture?.settle(entry, { failure: safeError(error) }); span?.setStatus({ code: SpanStatusCode.ERROR }); throw error; }
  finally { span?.end(); }
}

export function sdkTelemetry() {
  const capture = turnContext.getStore();
  return capture?.span && manager ? { isEnabled: true, recordInputs: false, recordOutputs: false, integrations: [manager.integration] } : { isEnabled: false, integrations: [] };
}

class SafeProcessor implements SpanProcessor {
  private downstream: OpenInferenceBatchSpanProcessor;
  constructor(downstream: OpenInferenceBatchSpanProcessor) { this.downstream = downstream; }
  onStart(): void {}
  onEnd(span: ReadableSpan): void {
    try {
      if (turnContext.getStore()?.finalized) return;
      const attributes: Attributes = {};
      const leaf = span.name.startsWith('chat ');
      for (const [key, value] of Object.entries(span.attributes)) {
        if (leaf && /^gen_ai\.usage\.(input_tokens|output_tokens)$/.test(key) && typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) attributes[key] = value;
        if (['gen_ai.operation.name', 'gen_ai.provider.name', 'gen_ai.request.model', 'gen_ai.response.model', 'openinference.span.kind'].includes(key) && typeof value === 'string' && /^[a-zA-Z0-9._/ -]{1,150}$/.test(value)) attributes[key] = value;
        if ((key.startsWith('qqbot.') || ['input.value', 'output.value'].includes(key)) && (typeof value === 'boolean' || typeof value === 'string')) {
          if (typeof value !== 'string' || Buffer.byteLength(value) <= 256 * 1024) attributes[key] = value;
          else turnContext.getStore()?.incomplete('span-content-quota');
        }
      }
      const safe: ReadableSpan = { name: span.name.startsWith('qqbot.') ? span.name : leaf ? 'chat model' : span.name.startsWith('step ') ? 'model step' : 'model call', kind: span.kind, parentSpanContext: span.parentSpanContext, startTime: span.startTime, endTime: span.endTime, duration: span.duration, ended: span.ended, resource: span.resource, instrumentationScope: span.instrumentationScope, droppedAttributesCount: span.droppedAttributesCount, droppedEventsCount: span.droppedEventsCount, droppedLinksCount: span.droppedLinksCount, attributes, events: [], links: [], status: { code: span.status.code === SpanStatusCode.ERROR ? SpanStatusCode.ERROR : span.status.code }, spanContext: () => span.spanContext() };
      observe({ type: 'sdk-span', name: safe.name, traceId: safe.spanContext().traceId, spanId: safe.spanContext().spanId, parentSpanId: safe.parentSpanContext?.spanId, attributes, status: safe.status });
      this.downstream.onEnd(safe);
    } catch {}
  }
  forceFlush() { return this.downstream.forceFlush(); }
  shutdown() { return this.downstream.shutdown(); }
}

let manager: CaptureManager | undefined;
let configuring = false;
async function loadTelemetry() {
  const [sdk, resources, contextManager, exporter, delegate, transformer, phoenix, integration] = await Promise.all([
    import('@opentelemetry/sdk-trace-base'), import('@opentelemetry/resources'), import('@opentelemetry/context-async-hooks'),
    import('@opentelemetry/otlp-exporter-base'), import('@opentelemetry/otlp-exporter-base/node-http'), import('@opentelemetry/otlp-transformer'),
    import('@arizeai/phoenix-otel/vercel'), import('@ai-sdk/otel'),
  ]);
  return { ...sdk, ...resources, ...contextManager, ...exporter, ...delegate, ...transformer, ...phoenix, ...integration };
}
class PrivateExportAgent extends Agent {
  private closed = false;
  private activeSockets = new Set<Duplex>();
  createConnection(options: ClientRequestArgs, callback?: (error: Error | null, stream: Duplex) => void): Duplex | null | undefined {
    if (this.closed) { const socket = new Socket(); queueMicrotask(() => socket.destroy(new Error('Private trace exporter closed'))); return socket; }
    const socket = super.createConnection(options, callback);
    if (!socket) return socket;
    this.activeSockets.add(socket);
    const timer = setTimeout(() => socket.destroy(new Error('Private trace export deadline')), 700);
    timer.unref();
    socket.once('close', () => { clearTimeout(timer); this.activeSockets.delete(socket); });
    return socket;
  }
  close(): void { this.closed = true; for (const socket of this.activeSockets) socket.destroy(); this.destroy(); }
}
class CaptureManager {
  directory: string;
  provider: BasicTracerProvider;
  integration: OpenTelemetry;
  private active = 0;
  private revision: string;
  private contextManager: AsyncLocalStorageContextManager;
  private agent = new PrivateExportAgent({ keepAlive: false, proxyEnv: {} });
  private pendingWrites = new Set<Promise<void>>();
  private closing?: Promise<void>;
  constructor(directory: string, endpoint: string, runtime: Awaited<ReturnType<typeof loadTelemetry>>, revision: string) {
    const { BasicTracerProvider, resourceFromAttributes, AsyncLocalStorageContextManager, OTLPExporterBase, createOtlpHttpExportDelegate, ProtobufTraceSerializer, OpenInferenceBatchSpanProcessor, enrichSpanWithOpenInference, OpenTelemetry } = runtime;
    if (!isAbsolute(directory) || /^(?:\\\\|\/\/)/.test(directory)) throw new Error('Trace capture directory must be an absolute local path');
    this.directory = directory;
    this.revision = revision;
    const exporter = new OTLPExporterBase(createOtlpHttpExportDelegate({ url: loopbackEndpoint(endpoint), headers: async () => ({ 'Content-Type': 'application/x-protobuf' }), timeoutMillis: 700, concurrencyLimit: 1, compression: 'none', agentFactory: () => this.agent }, ProtobufTraceSerializer));
    this.provider = new BasicTracerProvider({ resource: resourceFromAttributes({ 'service.name': 'qqbot-private', 'openinference.project.name': 'qqbot-private' }), spanProcessors: [new SafeProcessor(new OpenInferenceBatchSpanProcessor({ exporter, propagateContextAttributes: false, config: { maxQueueSize: 128, maxExportBatchSize: 32, scheduledDelayMillis: 200, exportTimeoutMillis: 1000 } }))] });
    this.contextManager = new AsyncLocalStorageContextManager().enable();
    if (!context.setGlobalContextManager(this.contextManager)) { this.contextManager.disable(); throw new Error('Private tracing requires ownership of the OpenTelemetry context manager'); }
    this.integration = new OpenTelemetry({ tracer: this.provider.getTracer('qqbot-model'), headers: false, providerMetadata: false, runtimeContext: false, enrichSpan: enrichSpanWithOpenInference });
  }
  start(question: Question, selfId: string, agent: boolean, supplement: boolean, provenance: 'incoming' | 'recovery'): TurnCapture | undefined {
    if (this.active >= 8) { console.error('{"type":"trace-capture","status":"active-quota"}'); return; }
    this.active++;
    const runId = randomUUID();
    const span = this.provider.getTracer('qqbot-turn').startSpan('qqbot.turn', { attributes: { 'openinference.span.kind': 'AGENT', 'qqbot.run_id': runId, 'input.value': question.text, 'qqbot.provenance': provenance } });
    return new TurnCapture({ schemaVersion: 12, runId, revision: this.revision, question: { key: question.key, group: question.group, messageId: question.messageId, ...(question.senderId ? { senderId: question.senderId } : {}), text: question.text }, selfId, agent, supplement, provenance, complete: true, replayable: false, entries: [], observations: [] }, span);
  }
  run<T>(capture: TurnCapture, call: () => T): T { return turnContext.run(capture, () => context.with(trace.setSpan(context.active(), capture.span!), call)); }
  queue(): Span | undefined {
    try { return this.provider.getTracer('qqbot-turn').startSpan('qqbot.queue', { attributes: { 'openinference.span.kind': 'CHAIN' } }); } catch { return; }
  }
  async end(capture: TurnCapture, result: TurnResult, ledger: MessageState | undefined, afterConversation?: ConversationState): Promise<void> {
    try {
      capture.body.outcome = { semantic: 'failed', delivery: 'not-attempted', reason: 'interrupted', ...capture.body.outcome, result, ...(ledger ? { ledger } : {}) };
      if (afterConversation) capture.body.afterConversation = afterConversation;
      const blocked = !capture.body.complete ? capture.body.incompleteReason : capture.body.provenance === 'recovery' ? 'recovery-prior-state-unavailable' : ['cancel', 'timeout', 'interrupted'].includes(capture.body.outcome.reason) ? capture.body.outcome.reason : !capture.body.conversation ? 'conversation-unavailable' : capture.body.memoryTime === undefined ? 'memory-time-unavailable' : capture.body.question.senderId && (!capture.body.memoryBefore || !capture.body.memoryAfter) ? 'memory-state-unavailable' : undefined;
      const ledgerFault = capture.body.outcome.delivery === 'confirmed' && ledger !== 'sent';
      const pending = capture.body.entries.some(entry => !('result' in entry) && !('failure' in entry));
      const reason = blocked ?? (ledgerFault ? 'ledger-confirmation-fault-not-recorded' : pending ? 'dependency-still-pending' : undefined);
      capture.body.replayable = !reason;
      if (reason) capture.body.replayReason = reason;
      capture.span?.setAttributes({ 'output.value': result.kind === 'replied' ? result.text : '', 'qqbot.outcome': JSON.stringify(capture.body.outcome), 'qqbot.semantic': capture.body.outcome.semantic, 'qqbot.delivery': capture.body.outcome.delivery, 'qqbot.reason': capture.body.outcome.reason, ...(ledger ? { 'qqbot.ledger': ledger } : {}), 'qqbot.replayable': capture.body.replayable });
      capture.span?.setStatus({ code: capture.body.outcome.semantic === 'failed' || result.kind === 'failed' || result.kind === 'uncertain' ? SpanStatusCode.ERROR : SpanStatusCode.OK });
      capture.span?.end();
      capture.finish();
      const captureJson = JSON.stringify(capture.body);
      let serialized = `{"checksum":"${hash(captureJson)}","capture":${captureJson}}`;
      if (Buffer.byteLength(serialized) > MAX_BYTES) {
        capture.body.entries = []; capture.body.observations = []; delete capture.body.memoryBefore; delete capture.body.memoryAfter; capture.body.complete = false; capture.body.replayable = false; capture.body.incompleteReason = 'final-bundle-quota'; capture.body.replayReason = 'final-bundle-quota';
        serialized = JSON.stringify({ checksum: hash(JSON.stringify(capture.body)), capture: capture.body });
      }
      const target = join(this.directory, `${capture.body.runId}.json`);
      const writePromise = (async () => {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        await writeFile(`${target}.tmp`, serialized, { flag: 'wx', mode: 0o600 });
        await rename(`${target}.tmp`, target);
      })();
      this.pendingWrites.add(writePromise);
      try { await writePromise; } finally { this.pendingWrites.delete(writePromise); }
    } catch { console.error('{"type":"trace-capture","status":"write-failed"}'); }
    finally { this.active--; capture.finish(); }
  }
  async close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = this.shutdown();
    return this.closing;
  }
  private async shutdown(): Promise<void> {
    while (this.pendingWrites.size > 0) await Promise.allSettled([...this.pendingWrites]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.provider.shutdown().catch(() => undefined), new Promise<void>(resolve => { timer = setTimeout(resolve, 1400); })]);
    if (timer) clearTimeout(timer);
    this.agent.close();
    this.contextManager.disable();
    if (manager === this) { manager = undefined; context.disable(); }
  }
}
export async function configureCapture(directory?: string, endpoint?: string): Promise<CaptureManager | undefined> {
  if (!directory && !endpoint) return;
  if (!directory || !endpoint) throw new Error('Trace capture requires both --capture-dir and --trace-endpoint');
  if (manager || configuring) throw new Error('Private tracing is already configured');
  configuring = true;
  try {
    const [runtime, revision] = await Promise.all([loadTelemetry(), sourceRevisionAsync()]);
    manager = new CaptureManager(directory, endpoint, runtime, revision);
    return manager;
  } finally { configuring = false; }
}
export function captureManager(): CaptureManager | undefined { return turnContext.getStore()?.body.replayOf ? undefined : manager; }

export class Transcript {
  private index = 0;
  private entries: CaptureEntry[];
  private diverged = false;
  constructor(entries: CaptureEntry[]) { this.entries = entries; }
  consume<T>(port: CaptureEntry['port'], input: unknown): T {
    const entry = this.entries[this.index++];
    if (!entry || entry.port !== port || !sameCaptured(entry.input, input)) { this.diverged = true; throw new Error('Captured replay input/order divergence'); }
    if ('failure' in entry) {
      const detail = sanitizeFailure(entry.failure);
      if (!detail || !sameCaptured(detail, entry.failure)) { this.diverged = true; throw new Error('Invalid captured failure'); }
      throw new ModelFailureError(detail);
    }
    return structuredClone(entry.result) as T;
  }
  assertConsumed(): void { if (this.diverged || this.index !== this.entries.length) throw new Error('Captured replay transcript divergence or unconsumed entries'); }
}
