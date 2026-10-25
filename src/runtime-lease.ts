import { DatabaseSync } from 'node:sqlite';

export class RuntimeLease {
  private db: DatabaseSync;

  constructor(database: string) {
    this.db = new DatabaseSync(`${database}.runlock.sqlite`);
    try {
      this.db.exec('PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS lease(id INTEGER PRIMARY KEY); BEGIN IMMEDIATE;');
    } catch {
      this.db.close();
      throw new Error('Another assistant process is already using this database');
    }
  }

  close(): void { this.db.exec('ROLLBACK'); this.db.close(); }
}
