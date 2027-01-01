import { closeSync, linkSync, lstatSync, openSync, statSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync, backup } from 'node:sqlite';
import { parseArgs } from 'node:util';
import type { MessageState } from '../agent/domain.ts';

const messageStates: readonly MessageState[] = ['processing', 'sending', 'sent', 'uncertain', 'failed'];
const requiredColumns: Readonly<Record<string, readonly string[]>> = {
  sources: ['id', 'scope', 'revision', 'title', 'kind', 'url'],
  chunks: ['id', 'source_id', 'text', 'locator'],
  messages: ['key', 'scope', 'message_id', 'question', 'state', 'attempts'],
};

export interface BackupResult {
  kind: 'created';
  integrity: 'ok';
  sources: number;
  chunks: number;
  messages: number;
}

export interface Inspection {
  integrity: 'ok';
  sources: number;
  chunks: number;
  messages: number;
  states: Record<MessageState, number>;
}

export interface ScopedCounts {
  sources: number;
  chunks: number;
  messages: number;
  states: Record<MessageState, number>;
}

export interface ScopedInspection extends Inspection {
  scope: string;
  total: ScopedCounts;
}

interface InspectDatabaseOptions {
  readonly integrityCheck?: boolean;
}

function openReadOnly(filename: string): DatabaseSync {
  return new DatabaseSync(filename, { readOnly: true, timeout: 5000 });
}

function assertAppSchema(db: DatabaseSync): void {
  for (const [table, columns] of Object.entries(requiredColumns)) {
    const present = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => String(row.name)));
    if (!present.size) throw new Error(`Database is missing the ${table} table`);
    for (const column of columns) if (!present.has(column)) throw new Error(`Database is missing ${table}.${column}`);
  }
}

function assertIntegrity(db: DatabaseSync): void {
  const quick = db.prepare('PRAGMA quick_check').all();
  if (quick.length !== 1 || Object.values(quick[0] ?? {})[0] !== 'ok') throw new Error('SQLite integrity check failed');
  if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('SQLite foreign key check failed');
}

function countRows(db: DatabaseSync, table: string): number {
  return Number(db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get()?.total);
}

function readMessageStates(db: DatabaseSync, scope?: string): Record<MessageState, number> {
  const states = Object.fromEntries(messageStates.map(state => [state, 0])) as Record<MessageState, number>;
  const rows = scope === undefined
    ? db.prepare('SELECT state, COUNT(*) AS total FROM messages GROUP BY state').all()
    : db.prepare('SELECT state, COUNT(*) AS total FROM messages WHERE scope = ? GROUP BY state').all(scope);
  for (const row of rows) {
    const state = String(row.state);
    if (!messageStates.includes(state as MessageState)) throw new Error('Database contains an unknown message state');
    states[state as MessageState] = Number(row.total);
  }
  return states;
}

function readInspection(db: DatabaseSync, integrityCheck = true): Inspection {
  assertAppSchema(db);
  if (integrityCheck) assertIntegrity(db);
  return {
    integrity: 'ok',
    sources: countRows(db, 'sources'),
    chunks: countRows(db, 'chunks'),
    messages: countRows(db, 'messages'),
    states: readMessageStates(db),
  };
}

export function inspectDatabase(filename: string, options: InspectDatabaseOptions = {}): Inspection {
  const db = openReadOnly(resolve(filename));
  try { return readInspection(db, options.integrityCheck ?? true); } finally { db.close(); }
}

export function inspectDatabaseForScope(
  filename: string,
  scope: string,
  options: InspectDatabaseOptions = {},
): ScopedInspection {
  const db = openReadOnly(resolve(filename));
  try {
    const total = readInspection(db, options.integrityCheck ?? true);
    const sources = Number(db.prepare('SELECT COUNT(*) AS total FROM sources WHERE scope = ?').get(scope)?.total);
    const chunks = Number(
      db.prepare('SELECT COUNT(*) AS total FROM chunks c JOIN sources s ON s.id = c.source_id WHERE s.scope = ?')
        .get(scope)?.total,
    );
    const messages = Number(db.prepare('SELECT COUNT(*) AS total FROM messages WHERE scope = ?').get(scope)?.total);
    const states = readMessageStates(db, scope);
    return {
      integrity: total.integrity,
      scope,
      sources,
      chunks,
      messages,
      states,
      total: {
        sources: total.sources,
        chunks: total.chunks,
        messages: total.messages,
        states: total.states,
      },
    };
  } finally {
    db.close();
  }
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function assertMissing(filename: string): void {
  try { lstatSync(filename); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new Error('Output already exists');
}

function createTemp(directory: string): string {
  for (let attempt = 0; attempt < 10; attempt++) {
    const filename = join(directory, `.qqbot-backup-${process.pid}-${randomBytes(8).toString('hex')}.sqlite`);
    try {
      closeSync(openSync(filename, 'wx', 0o600));
      return filename;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error('Cannot create a temporary backup file');
}

function removeTemp(filename: string): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try {
      unlinkSync(`${filename}${suffix}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function backupDatabase(sourceFilename: string, outputFilename: string): Promise<BackupResult> {
  const source = resolve(sourceFilename);
  const output = resolve(outputFilename);
  if (samePath(source, output)) throw new Error('Source and destination must be different paths');
  try {
    if (!statSync(source).isFile()) throw new Error('Source is not a database file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('Source database does not exist');
    throw error;
  }
  const directory = dirname(output);
  try {
    if (!statSync(directory).isDirectory()) throw new Error('Output directory is not a directory');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('Output directory does not exist');
    throw error;
  }
  assertMissing(output);

  const temp = createTemp(directory);
  let published = false;
  try {
    const sourceDb = openReadOnly(source);
    try { await backup(sourceDb, temp); } finally { sourceDb.close(); }

    const snapshot = openReadOnly(temp);
    let inspection: Inspection;
    try { inspection = readInspection(snapshot); } finally { snapshot.close(); }

    linkSync(temp, output);
    published = true;
    try {
      removeTemp(temp);
    } catch (cleanupError) {
      throw new Error(`Backup published to ${output} but temporary file ${temp} could not be removed: ${errorMessage(cleanupError)}`, { cause: cleanupError });
    }
    return {
      kind: 'created',
      integrity: inspection.integrity,
      sources: inspection.sources,
      chunks: inspection.chunks,
      messages: inspection.messages,
    };
  } catch (error) {
    if (published) throw error;
    try {
      removeTemp(temp);
    } catch (cleanupError) {
      throw new Error(`${errorMessage(error)}; temporary file ${temp} could not be removed: ${errorMessage(cleanupError)}`, { cause: error });
    }
    throw error;
  }
}

function help(): string {
  return [
    'Database maintenance',
    'inspect --db <file>',
    'backup --db <source> --out <new-file>',
    'verify --db <backup-file>',
  ].join('\n');
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: { db: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean' } },
    allowPositionals: true,
    strict: true,
  });
  const command = positionals[0];
  if (values.help || !command) { console.log(help()); return; }
  if (positionals.length !== 1) throw new Error('Provide one command. Use --help');
  if (!values.db) throw new Error('--db is required');
  if (command === 'inspect') {
    console.log(JSON.stringify(inspectDatabase(values.db)));
    return;
  }
  if (command === 'backup') {
    if (!values.out) throw new Error('--out is required');
    console.log(JSON.stringify(await backupDatabase(values.db, values.out)));
    return;
  }
  if (command === 'verify') {
    console.log(JSON.stringify(inspectDatabase(values.db)));
    return;
  }
  throw new Error('Unknown command. Use --help');
}

function isEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const invoked = resolve(entry);
  const current = fileURLToPath(import.meta.url);
  return process.platform === 'win32' ? invoked.toLowerCase() === current.toLowerCase() : invoked === current;
}

if (isEntrypoint()) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'Command failed');
    process.exitCode = 1;
  });
}
