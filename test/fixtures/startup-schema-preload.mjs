import { DatabaseSync } from 'node:sqlite';
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const database = process.env.QQBOT_TEST_SCHEMA_DATABASE;
const marker = process.env.QQBOT_TEST_SCHEMA_MARKER;
const release = process.env.QQBOT_TEST_SCHEMA_RELEASE;
const dbIndex = process.argv.indexOf('--db');
if (process.argv[2] === 'run' && database && marker && release && dbIndex > 0 && resolve(process.argv[dbIndex + 1]) === resolve(database)) {
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql.startsWith('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;') && sql.includes('CREATE TABLE IF NOT EXISTS sources(')) {
      writeFileSync(marker, JSON.stringify({ pid: process.pid }));
      const deadline = Date.now() + 60_000;
      while (!existsSync(release)) {
        if (Date.now() >= deadline) throw new Error('Test schema pause exceeded its bound');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    return exec.call(this, sql);
  };
}
