import type { D1Database } from '@cloudflare/workers-types';
import { bundledMigrations } from './migrations-bundle';

type Migration = { name: string; sql: string };

/** Split only outside SQLite quotes and comments; trigger bodies need a full parser. */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let quote: string | null = null;
  let comment: 'line' | 'block' | null = null;
  // Comments become whitespace and quoted tokens become placeholders for keyword checks.
  let code = '';
  const finish = (end: number) => {
    if (!code.trim()) return;
    if (/^\s*CREATE\s+(?:(?:TEMP|TEMPORARY)\s+)?TRIGGER\b/i.test(code)) {
      throw new Error('CREATE TRIGGER は自動更新に対応していません。BEGIN…END 内の文を安全に分割できません。');
    }
    statements.push(sql.slice(start, end).trim());
  };

  for (let i = 0; i < sql.length; i++) {
    const char = sql[i]!;
    const next = sql[i + 1];
    if (comment === 'line') {
      if (char === '\n' || char === '\r') comment = null;
      continue;
    }
    if (comment === 'block') {
      if (char === '*' && next === '/') { comment = null; i++; }
      continue;
    }
    if (quote) {
      if (char === quote) {
        if (quote !== ']' && next === quote) i++;
        else quote = null;
      }
      continue;
    }
    if ((char === '-' && next === '-') || (char === '/' && next === '*')) {
      comment = char === '-' ? 'line' : 'block';
      code += ' ';
      i++;
    } else if (char === "'" || char === '"' || char === '`' || char === '[') {
      quote = char === '[' ? ']' : char;
      code += '?';
    } else if (char === ';') {
      finish(i);
      start = i + 1;
      code = '';
    } else {
      code += char;
    }
  }
  if (quote || comment === 'block') throw new Error('SQL の引用符またはブロック注記が閉じていません。');
  finish(sql.length);
  return statements;
}

async function readAppliedNames(db: D1Database): Promise<Set<string>> {
  const { results } = await db.prepare('SELECT name FROM d1_migrations').all<{ name: string }>();
  return new Set(results.map(({ name }) => name));
}

/** Returns names applied by this call; migrations completed by another isolate are skipped. */
export async function applyPendingMigrations(db: D1Database, migrations: readonly Migration[]): Promise<string[]> {
  await db.prepare('CREATE TABLE IF NOT EXISTS "d1_migrations"(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)').run();
  let applied = await readAppliedNames(db);
  const newlyApplied: string[] = [];
  for (const migration of migrations) {
    if (applied.has(migration.name)) continue;
    const statements = splitSqlStatements(migration.sql);
    try {
      // D1 batch is one transaction: the schema changes and Wrangler's history commit together.
      await db.batch([
        ...statements.map((sql) => db.prepare(sql)),
        db.prepare('INSERT INTO "d1_migrations" (name) VALUES (?)').bind(migration.name),
      ]);
    } catch (error) {
      applied = await readAppliedNames(db);
      if (applied.has(migration.name)) continue;
      throw error;
    }
    applied.add(migration.name);
    newlyApplied.push(migration.name);
  }
  return newlyApplied;
}

let migrationPromise: Promise<string[]> | undefined;

export async function ensureMigrations(env: { DB?: D1Database; AUTO_MIGRATE?: string }): Promise<void> {
  if (!env.DB || env.AUTO_MIGRATE?.trim().toLowerCase() === 'off') return;
  migrationPromise ??= applyPendingMigrations(env.DB, bundledMigrations).catch((error: unknown) => {
    migrationPromise = undefined;
    throw error;
  });
  await migrationPromise;
}

/** Tests use a fresh database per case instead of a fresh Worker isolate. */
export function resetMigrationsForTests(): void {
  migrationPromise = undefined;
}
