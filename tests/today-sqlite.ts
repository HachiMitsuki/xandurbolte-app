import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import type { D1Database } from '@cloudflare/workers-types';
import { createD1Stores } from '../src/server/stores/d1';

export const migrationFiles = ['0001_init.sql', '0002_goals.sql', '0003_today_todos.sql', '0004_ai_mouth.sql',
  '0006_claude_requests.sql', '0007_line_notifications.sql', '0008_teams.sql', '0009_claude_request_model.sql', '0010_team_messages.sql',
  '0011_team_minutes.sql', '0012_grok_questions.sql', '0013_claude_request_haiku_effort.sql', '0014_open_signup.sql', '0015_request_events.sql', '0016_any_machine.sql', '0017_check_command.sql',
  '0018_machine_connect_codes.sql', '0019_connect_goal.sql', '0020_oauth.sql', '0021_push_notify.sql', '0022_request_signing.sql',
  '0023_machine_created_by_key.sql', '0024_request_box.sql', '0025_passkeys.sql', '0026_password_attempts.sql', '0027_machine_vouch.sql', '0028_password_recovery.sql', '0029_api_key_scope.sql',
  '0040_admin_view.sql', '0041_tutorial.sql', '0042_api_key_machine.sql', '0043_machine_guard.sql'];
export function applyMigration(sqlite: DatabaseSync, file: string) {
  sqlite.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
}

/** 途中までの表に人を入れる。今の登録の書き方は、新しい列まである表にしか使えないため。 */
export function insertOldUser(sqlite: DatabaseSync, id: string, createdAt: string) {
  sqlite.prepare("INSERT INTO users (id, email, password_hash, password_salt, password_iterations, created_at) VALUES (?, ?, '', '', 100000, ?)")
    .run(id, `${id}@example.com`, createdAt);
}

/** Exercise the production D1 SQL and transaction boundaries without an external service. */
export function sqliteStores(files: string[] = migrationFiles) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  for (const file of files) applyMigration(sqlite, file);
  const queries: { sql: string; values: SQLInputValue[] }[] = [];
  class Statement {
    constructor(readonly sql: string, readonly values: SQLInputValue[] = []) {}
    bind(...values: SQLInputValue[]) { return new Statement(this.sql, values); }
    async first() { queries.push(this); return sqlite.prepare(this.sql).get(...this.values) ?? null; }
    async all() { queries.push(this); return { results: sqlite.prepare(this.sql).all(...this.values) }; }
    // batch()がD1と同じく各文の結果を同期的に集めるため、runは同期のまま返す（awaitしても使える）。
    run() {
      queries.push(this);
      const statement = sqlite.prepare(this.sql);
      if (/\bRETURNING\b/i.test(this.sql)) {
        const results = statement.all(...this.values);
        return { results, meta: { changes: results.length } };
      }
      return { meta: { changes: Number(statement.run(...this.values).changes) } };
    }
  }
  const db = {
    prepare: (sql: string) => new Statement(sql),
    async batch(statements: Statement[]) {
      sqlite.exec('BEGIN');
      try {
        const results = [];
        for (const statement of statements) results.push(statement.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (cause) { sqlite.exec('ROLLBACK'); throw cause; }
    },
  } as unknown as D1Database;
  return { stores: createD1Stores(db), sqlite, db, queries, close: () => sqlite.close() };
}
