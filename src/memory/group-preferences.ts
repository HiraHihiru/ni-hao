import type { DatabaseSync } from 'node:sqlite';
import type { GroupScope } from '../agent/domain.ts';

export const GROUP_PERSONA_MAX_CHARS = 400;
export const GROUP_POLICY_MAX_CHARS = 300;

export interface GroupPreferenceRecord {
  readonly group: GroupScope;
  readonly defaultPersona: string;
  readonly hardPolicy: string;
  readonly revision: number;
  readonly updatedAt: number;
}

export class GroupPreferenceStore {
  private db: DatabaseSync;
  private readonlyMode: boolean;

  constructor(db: DatabaseSync, options: { readonly?: boolean } = {}) {
    this.db = db;
    this.readonlyMode = options.readonly ?? false;
    if (!this.readonlyMode) {
      this.db.exec(
        "CREATE TABLE IF NOT EXISTS group_preferences(scope TEXT PRIMARY KEY, default_persona TEXT NOT NULL DEFAULT '', hard_policy TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0);",
      );
    }
  }

  private hasTable(): boolean {
    return this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='group_preferences' AND type='table'").get() !== undefined;
  }

  get(group: GroupScope): GroupPreferenceRecord {
    if (!this.hasTable()) {
      return { group, defaultPersona: '', hardPolicy: '', revision: 0, updatedAt: 0 };
    }
    const row = this.db
      .prepare('SELECT default_persona, hard_policy, revision, updated_at FROM group_preferences WHERE scope = ?')
      .get(group);
    if (!row) {
      return { group, defaultPersona: '', hardPolicy: '', revision: 0, updatedAt: 0 };
    }
    return {
      group,
      defaultPersona: String(row.default_persona),
      hardPolicy: String(row.hard_policy),
      revision: Number(row.revision),
      updatedAt: Number(row.updated_at),
    };
  }

  set(group: GroupScope, input: { defaultPersona: string; hardPolicy: string }, now = Date.now()): GroupPreferenceRecord {
    if (this.readonlyMode) throw new Error('Group preferences are read-only');
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid update timestamp');
    const defaultPersona = input.defaultPersona.trim();
    const hardPolicy = input.hardPolicy.trim();
    if (defaultPersona.length > GROUP_PERSONA_MAX_CHARS) {
      throw new Error(`Group defaultPersona exceeds ${GROUP_PERSONA_MAX_CHARS} characters`);
    }
    if (hardPolicy.length > GROUP_POLICY_MAX_CHARS) {
      throw new Error(`Group hardPolicy exceeds ${GROUP_POLICY_MAX_CHARS} characters`);
    }
    this.db
      .prepare(
        'INSERT INTO group_preferences(scope, default_persona, hard_policy, revision, updated_at) VALUES(?,?,?,1,?) ON CONFLICT(scope) DO UPDATE SET default_persona=excluded.default_persona, hard_policy=excluded.hard_policy, revision=group_preferences.revision+1, updated_at=excluded.updated_at',
      )
      .run(group, defaultPersona, hardPolicy, now);
    return this.get(group);
  }
}
