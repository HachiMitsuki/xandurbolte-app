import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import type { D1Database } from '@cloudflare/workers-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyPendingMigrations, ensureMigrations, resetMigrationsForTests, splitSqlStatements } from '../src/server/auto-migrate';
import { bundledMigrations } from '../src/server/migrations-bundle';
import { createApp } from '../src/server/app';
import { createMemoryStores } from '../src/server/stores/memory';
import { insertOldUser, migrationFiles } from './today-sqlite';

// Give this test file its own bundle so failure cases can append a broken migration.
vi.mock('../src/server/migrations-bundle', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/server/migrations-bundle')>();
  return { bundledMigrations: [...original.bundledMigrations] };
});

const testMigrations = bundledMigrations as { name: string; sql: string }[];
const originalLength = testMigrations.length;
const historySql = 'CREATE TABLE IF NOT EXISTS "d1_migrations"(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)';
const cleanups: (() => void)[] = [];

function emptyD1() {
  const sqlite = new DatabaseSync(':memory:');
  cleanups.push(() => sqlite.close());
  sqlite.exec('PRAGMA foreign_keys = ON');
  const queries: string[] = [];
  const batches: string[][] = [];
  const hooks: { beforeBatch?: () => void } = {};
  class Statement {
    constructor(readonly sql: string, readonly values: SQLInputValue[] = []) {}
    bind(...values: SQLInputValue[]) { return new Statement(this.sql, values); }
    async first() { queries.push(this.sql); return sqlite.prepare(this.sql).get(...this.values) ?? null; }
    async all() { queries.push(this.sql); return { results: sqlite.prepare(this.sql).all(...this.values) }; }
    run() { queries.push(this.sql); return { meta: { changes: Number(sqlite.prepare(this.sql).run(...this.values).changes) } }; }
  }
  const db = {
    prepare: (sql: string) => new Statement(sql),
    async batch(statements: Statement[]) {
      batches.push(statements.map(({ sql }) => sql));
      hooks.beforeBatch?.();
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
  return { sqlite, db, queries, batches, hooks };
}

function applyLikeWrangler(sqlite: DatabaseSync, files: readonly string[]) {
  sqlite.exec(historySql);
  for (const file of files) {
    sqlite.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
    sqlite.prepare('INSERT INTO "d1_migrations" (name) VALUES (?)').run(file);
  }
}

const names = (sqlite: DatabaseSync) => sqlite.prepare('SELECT name FROM d1_migrations ORDER BY id').all().map((row) => row.name);
const schema = (sqlite: DatabaseSync) => sqlite.prepare(`SELECT type, name, sql FROM sqlite_master
  WHERE type IN ('table', 'index') AND tbl_name NOT IN ('d1_migrations', 'sqlite_sequence') ORDER BY type, name`).all();

beforeEach(() => resetMigrationsForTests());
afterEach(() => {
  resetMigrationsForTests();
  testMigrations.splice(originalLength);
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0)) close();
});

describe('applyPendingMigrations', () => {
  it('空のDBへ順に全件を当て、直接execした表・索引のSQLと一致する', async () => {
    const fixture = emptyD1();
    const direct = emptyD1();
    for (const file of migrationFiles) {
      // Windows の作業コピーは CRLF で取り出すことがある。束ねた側（LF）と同じ改行にそろえてから流す。
      direct.sqlite.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n'));
    }
    expect(await applyPendingMigrations(fixture.db, bundledMigrations)).toEqual(migrationFiles);
    expect(names(fixture.sqlite)).toEqual(migrationFiles);
    expect(schema(fixture.sqlite)).toEqual(schema(direct.sqlite));
    expect(fixture.batches).toHaveLength(migrationFiles.length);
    expect(fixture.batches.every((batch) => batch.at(-1) === 'INSERT INTO "d1_migrations" (name) VALUES (?)')).toBe(true);
    expect(fixture.sqlite.prepare('SELECT applied_at FROM d1_migrations').all()
      .every((row) => typeof row.applied_at === 'string')).toBe(true);
  });

  it('wranglerの履歴が全件あれば、履歴表のCREATE IF NOT EXISTSとSELECTだけ', async () => {
    const fixture = emptyD1();
    applyLikeWrangler(fixture.sqlite, migrationFiles);
    expect(await applyPendingMigrations(fixture.db, bundledMigrations)).toEqual([]);
    expect(fixture.queries).toEqual([historySql, 'SELECT name FROM d1_migrations']);
    expect(fixture.batches).toEqual([]);
    expect(names(fixture.sqlite)).toEqual(migrationFiles);
  });

  it('途中まで当てたDBでは足りない本だけを当てる', async () => {
    const fixture = emptyD1();
    applyLikeWrangler(fixture.sqlite, migrationFiles.slice(0, 6));
    expect(await applyPendingMigrations(fixture.db, bundledMigrations)).toEqual(migrationFiles.slice(6));
    expect(names(fixture.sqlite)).toEqual(migrationFiles);
    expect(fixture.batches).toHaveLength(migrationFiles.length - 6);
  });

  it('先の番号まで進んだDBにも、空けてあった0027をあとから当て、パソコンの行はそのまま残す', async () => {
    const fixture = emptyD1();
    const late = '0027_machine_vouch.sql', before = migrationFiles.filter((name) => name !== late);
    applyLikeWrangler(fixture.sqlite, before);
    insertOldUser(fixture.sqlite, 'u1', '2026-12-01T00:00:00.000Z');
    fixture.sqlite.exec(`INSERT INTO machines (id, user_id, name, key_hash, created_at) VALUES ('m1', 'u1', '前からの PC', '${'a'.repeat(64)}', '2026-12-01T00:00:00.000Z')`);
    expect(await applyPendingMigrations(fixture.db, bundledMigrations)).toEqual([late]);
    expect(names(fixture.sqlite)).toEqual([...before, late]);
    expect(fixture.sqlite.prepare('SELECT id, name, revoked_at, vouch FROM machines').all().map((row) => ({ ...row })))
      .toEqual([{ id: 'm1', name: '前からの PC', revoked_at: null, vouch: 0 }]);
  });
  it('途中の文が失敗するとその本のDDL・データ・履歴を戻し、前の本を残す', async () => {
    const fixture = emptyD1();
    const migrations = [
      { name: 'first.sql', sql: 'CREATE TABLE kept (value TEXT);' },
      { name: 'broken.sql', sql: "INSERT INTO kept VALUES ('rollback'); CREATE TABLE undone (id INTEGER); INSERT INTO missing_table VALUES (1);" },
      { name: 'later.sql', sql: 'CREATE TABLE later (id INTEGER);' },
    ];
    await expect(applyPendingMigrations(fixture.db, migrations)).rejects.toThrow();
    expect(names(fixture.sqlite)).toEqual(['first.sql']);
    expect(schema(fixture.sqlite).map((row) => row.name)).toEqual(['kept']);
    expect(fixture.sqlite.prepare('SELECT * FROM kept').all()).toEqual([]);
    expect(fixture.batches).toHaveLength(2);
  });

  it.each(['schema', 'history'])('SELECTのあと別の実行が完了したら再読し、%sの衝突でも二重に当てない', async (conflict) => {
    const fixture = emptyD1();
    fixture.sqlite.exec('CREATE TABLE counter (value INTEGER)');
    const migration = {
      name: 'concurrent.sql',
      sql: conflict === 'schema' ? 'CREATE TABLE concurrent (id INTEGER);' : 'INSERT INTO counter VALUES (1);',
    };
    fixture.hooks.beforeBatch = () => {
      fixture.hooks.beforeBatch = undefined;
      fixture.sqlite.exec(migration.sql);
      fixture.sqlite.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(migration.name);
    };
    const next = { name: 'next.sql', sql: 'CREATE TABLE next (id INTEGER);' };
    expect(await applyPendingMigrations(fixture.db, [migration, next])).toEqual(['next.sql']);
    expect(names(fixture.sqlite)).toEqual([migration.name, next.name]);
    expect(fixture.queries.filter((sql) => sql === 'SELECT name FROM d1_migrations')).toHaveLength(2);
    if (conflict === 'history') expect(fixture.sqlite.prepare('SELECT * FROM counter').all()).toHaveLength(1);
  });
});

describe('splitSqlStatements', () => {
  it('文字列と全種類の引用符の中のセミコロン、二重の引用符を守る', () => {
    const statements = [
      "SELECT 'a;it''s;--/*still quoted*/'",
      'SELECT "a;""b"',
      'SELECT `a;``b`',
      'SELECT [a;--/*b*/]',
    ];
    expect(splitSqlStatements(statements.join(';') + ';')).toEqual(statements);
  });

  it('行・ブロック注記内では分けず、注記だけ・空文は捨て、末尾のセミコロンは省略できる', () => {
    expect(splitSqlStatements('-- ; CREATE TRIGGER ignored\r\nSELECT 1; /* ; */ SELECT 2; -- tail ;\n; /* only ; */; SELECT 3'))
      .toEqual(['-- ; CREATE TRIGGER ignored\r\nSELECT 1', '/* ; */ SELECT 2', 'SELECT 3']);
    expect(splitSqlStatements(' ; -- comment ;\n /* ; */ ; -- last comment')).toEqual([]);
    expect(splitSqlStatements('SELECT/* separator ; */1')).toEqual(['SELECT/* separator ; */1']);
  });

  it.each(['CREATE TRIGGER', 'create trigger', 'CrEaTe /* ; */ TEMP TRIGGER', 'CREATE\nTEMPORARY -- ;\nTRIGGER'])
    ('%sはBEGIN…ENDを処理できない旨のErrorにする', (prefix) => {
      expect(() => splitSqlStatements(`-- comment\n${prefix} t AFTER INSERT ON x BEGIN SELECT 1; SELECT 2; END;`))
        .toThrow(/CREATE TRIGGER.*BEGIN…END/);
    });

  it('引用符と注記に書かれたCREATE TRIGGERは誤判定しない', () => {
    expect(splitSqlStatements("/* CREATE TRIGGER */ SELECT 'CREATE TRIGGER;';")).toHaveLength(1);
  });

  it.each(["SELECT 'open", 'SELECT "open', 'SELECT `open', 'SELECT [open', '/* open'])
    ('閉じていない引用符・ブロック注記は失敗する (%s)', (sql) => {
      expect(() => splitSqlStatements(sql)).toThrow(/閉じていません/);
    });
});

describe('ensureMigrations', () => {
  it.each(['off', ' OFF ', '\tOfF\n'])('AUTO_MIGRATE=%sならDBを使わず、その後有効にすれば当てる', async (AUTO_MIGRATE) => {
    const fixture = emptyD1();
    await ensureMigrations({ DB: fixture.db, AUTO_MIGRATE });
    expect(fixture.queries).toEqual([]);
    await ensureMigrations({ DB: fixture.db });
    expect(names(fixture.sqlite)).toEqual(migrationFiles);
  });

  it('DBがなければ何もせず、あとからDBがあれば当てる', async () => {
    await expect(ensureMigrations({})).resolves.toBeUndefined();
    const fixture = emptyD1();
    await ensureMigrations({ DB: fixture.db, AUTO_MIGRATE: '' });
    expect(names(fixture.sqlite)).toEqual(migrationFiles);
  });

  it('同じisolateでは同時の要求を待たせ、成功後も1回だけ実行する', async () => {
    const fixture = emptyD1();
    await Promise.all(Array.from({ length: 3 }, () => ensureMigrations({ DB: fixture.db })));
    const count = fixture.queries.length;
    await ensureMigrations({ DB: fixture.db });
    expect(fixture.queries).toHaveLength(count);
    expect(fixture.queries.filter((sql) => sql === historySql)).toHaveLength(1);
    expect(fixture.batches).toHaveLength(migrationFiles.length);
  });

  it('履歴表の作成に失敗しても次の要求で再試行する', async () => {
    const fixture = emptyD1();
    vi.spyOn(fixture.db, 'prepare').mockImplementationOnce(() => { throw new Error('Database unavailable'); });
    await expect(ensureMigrations({ DB: fixture.db })).rejects.toThrow('Database unavailable');
    await ensureMigrations({ DB: fixture.db });
    expect(names(fixture.sqlite)).toEqual(migrationFiles);
  });
});

describe('createAppの自動更新', () => {
  const request = (app: ReturnType<typeof createApp>, db: D1Database, path: string, AUTO_MIGRATE?: string) =>
    app.request(`https://xandurbolte.example${path}`, path === '/mcp'
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' } : undefined, { DB: db, AUTO_MIGRATE });

  it.each(['/api/auth/me', '/mcp'])('DBがない%sは503でつなぎ方を案内する', async (path) => {
    const response = await createApp().request(`https://xandurbolte.example${path}`, path === '/mcp'
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' } : undefined, {});
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: 'データベースがつながっていません。Cloudflare の設定で D1 を「DB」の名前でつなぎ、もう一度公開してください（SETUP.md）。',
    });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  it.each(['/api/auth/me', '/mcp'])('空のDBでも%sは表を作って401を返す', async (path) => {
    const fixture = emptyD1();
    expect((await request(createApp(), fixture.db, path)).status).toBe(401);
    expect(names(fixture.sqlite)).toEqual(migrationFiles);
    expect(schema(fixture.sqlite).some((row) => row.name === 'users')).toBe(true);
  });

  it.each(['/api/auth/me', '/mcp'])('%sの更新失敗は503、次の要求で再試行し、SQLやデータを記録しない', async (path) => {
    const fixture = emptyD1();
    const app = createApp();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    testMigrations.push({ name: '9999_broken.sql', sql: "CREATE TABLE migration_probe (id INTEGER); INSERT INTO missing_table VALUES ('private migration data');" });
    for (let attempt = 1; attempt <= 2; attempt++) {
      const response = await request(app, fixture.db, path);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: '表の更新に失敗しました。しばらくしてからもう一度お試しください。' });
      expect(names(fixture.sqlite)).toEqual(migrationFiles);
      expect(schema(fixture.sqlite).some((row) => row.name === 'migration_probe')).toBe(false);
      expect(fixture.batches).toHaveLength(migrationFiles.length + attempt);
    }
    expect(log.mock.calls).toEqual([
      ['Error', 'Automatic database migration failed'], ['Error', 'Automatic database migration failed'],
    ]);
    testMigrations[testMigrations.length - 1]!.sql = 'CREATE TABLE migration_probe (id INTEGER);';
    expect((await request(app, fixture.db, path)).status).toBe(401);
    expect(names(fixture.sqlite)).toEqual([...migrationFiles, '9999_broken.sql']);
  });

  it.each(['/api/auth/me', '/mcp'])('storesを渡した%sではenv.DBがあっても更新しない', async (path) => {
    const fixture = emptyD1();
    const app = createApp({ stores: createMemoryStores() });
    expect((await request(app, fixture.db, path)).status).toBe(401);
    expect(fixture.queries).toEqual([]);
  });

  it.each(['/api/auth/me', '/mcp'])('AUTO_MIGRATE=offなら%sでも更新しない', async (path) => {
    const fixture = emptyD1();
    expect((await request(createApp(), fixture.db, path, 'off')).status).toBe(401);
    expect(fixture.queries).toEqual([]);
  });

  it('D1を使わない道では更新しない', async () => {
    const fixture = emptyD1();
    expect((await request(createApp(), fixture.db, '/missing')).status).toBe(404);
    expect(fixture.queries).toEqual([]);
  });
});

it('バンドルの名前・順番・LFにそろえた中身がmigrations/と一致する', () => {
  const directory = new URL('../migrations/', import.meta.url);
  const files = readdirSync(directory).filter((file) => file.endsWith('.sql')).sort();
  expect(bundledMigrations).toEqual(files.map((name) => ({
    name, sql: readFileSync(new URL(name, directory), 'utf8').replace(/\r\n?/g, '\n'),
  })));
  expect(files).toEqual(migrationFiles);
}, 20_000);
