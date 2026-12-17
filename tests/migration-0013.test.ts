import { afterEach, describe, expect, it } from 'vitest';
import { applyMigration, migrationFiles, sqliteStores } from './today-sqlite';

const file = '0013_claude_request_haiku_effort.sql';
const hash = 'a'.repeat(64);

// 0013 は依頼の表を作り直す（SQLite は列の CHECK を書き換えられないため）。
// 0012 までの形の DB に今ある依頼を入れて 0013 を当て、行・索引・外部キーがそのまま残ることを確かめる。
describe('0013 は今ある依頼の行をそのまま残して、haiku と effort を足す', () => {
  let fixture: ReturnType<typeof sqliteStores>;
  const now = '2026-12-12T00:00:00.000Z';
  const run = (sql: string, ...values: (string | number | null)[]) => fixture.sqlite.prepare(sql).run(...values);
  const rows = () => JSON.parse(JSON.stringify(fixture.sqlite.prepare('SELECT * FROM claude_requests ORDER BY rowid').all())) as Record<string, unknown>[];
  afterEach(() => fixture.close());

  function seedBefore() {
    // 0013 より後の更新（0016 で依頼の表に列を足すなど）は当てない。本番と同じ順に 0012 までの形を作る。
    fixture = sqliteStores(migrationFiles.filter((name) => name < file));
    run('INSERT INTO users (id, email, password_hash, password_salt, password_iterations, created_at) VALUES (?, ?, ?, ?, 100000, ?)', 'owner', 'owner@example.com', 'hash', 'salt', now);
    run('INSERT INTO goals (id, user_id, parent_id, title, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?)', 'goal', 'owner', 'ゴール', now, now);
    run('INSERT INTO machines (id, user_id, name, key_hash, created_at) VALUES (?, ?, ?, ?, ?)', 'machine', 'owner', 'PC', hash, now);
    const insert = (id: string, model: string | null, status: string, extra: Record<string, string | null> = {}) => run(
      `INSERT INTO claude_requests (id, user_id, goal_id, machine_id, text, model, requested_by, status, pending_text, claude_session_id, result, error,
        created_at, updated_at, started_at, finished_at) VALUES (?, 'owner', 'goal', 'machine', ?, ?, '本人', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, `依頼 ${id}`, model, status, extra.pending ?? null, extra.session ?? null, extra.result ?? null, extra.error ?? null, now, now, extra.started ?? null, extra.finished ?? null);
    insert('r-done', 'opus', 'done', { pending: '返事', session: 'session-1', result: '結果', started: now, finished: now });
    insert('r-null-model', null, 'queued');
    insert('r-waiting', 'fable', 'waiting', { session: 'session-2', result: '質問です', started: now });
    insert('r-failed', 'sonnet', 'failed', { error: '失敗しました', started: now, finished: now });
  }

  it('keeps every row as it was (NULL model included) and gives each an empty effort', () => {
    seedBefore();
    const before = rows();
    expect(before).toHaveLength(4);
    applyMigration(fixture.sqlite, file);
    expect(rows()).toEqual(before.map((row) => ({ ...row, effort: null })));
    // 作り直しの途中の表は残らない。
    expect(fixture.sqlite.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%claude_requests%' AND name NOT LIKE 'sqlite_autoindex_%' ORDER BY name").all().map((r) => r.name))
      .toEqual(['claude_requests', 'idx_claude_requests_goal_created', 'idx_claude_requests_machine_status_created']);
    expect(fixture.sqlite.prepare('PRAGMA index_info(idx_claude_requests_machine_status_created)').all().map((r) => r.name)).toEqual(['machine_id', 'status', 'created_at']);
    expect(fixture.sqlite.prepare('PRAGMA index_info(idx_claude_requests_goal_created)').all().map((r) => r.name)).toEqual(['goal_id', 'created_at']);
  });

  it('accepts haiku and the four efforts, refuses anything else, and keeps the foreign keys and defaults', () => {
    seedBefore();
    applyMigration(fixture.sqlite, file);
    const insert = (id: string, model: string | null, effort: string | null) => run(
      "INSERT INTO claude_requests (id, user_id, goal_id, machine_id, requested_by, model, effort, created_at, updated_at) VALUES (?, 'owner', 'goal', 'machine', '本人', ?, ?, ?, ?)",
      id, model, effort, now, now);
    insert('new-haiku', 'haiku', 'low');
    for (const effort of ['low', 'medium', 'high', 'xhigh', null]) insert(`effort-${effort}`, 'sonnet', effort);
    for (const [model, effort] of [['turbo', null], ['Opus', null], ['', null], ['opus', 'max'], ['opus', 'High'], ['opus', '']] as const) {
      expect(() => insert(`bad-${model}-${effort}`, model, effort), `${model}/${effort}`).toThrow('CHECK');
    }
    // 既定の値（text は空・status は queued）も作り直す前と同じ。
    expect(fixture.sqlite.prepare("SELECT text, status FROM claude_requests WHERE id = 'new-haiku'").get()).toMatchObject({ text: '', status: 'queued' });
    expect(() => run("UPDATE claude_requests SET status = 'unknown' WHERE id = 'new-haiku'")).toThrow('CHECK');
    for (const column of ['user_id', 'machine_id', 'goal_id']) expect(() => run(`UPDATE claude_requests SET ${column} = 'missing' WHERE id = 'new-haiku'`)).toThrow('FOREIGN KEY');
    // 持ち主を消すと依頼も一緒に消える（ON DELETE CASCADE が残っている）。
    run("DELETE FROM users WHERE id = 'owner'");
    expect(fixture.sqlite.prepare('SELECT count(*) AS total FROM claude_requests').get()?.total).toBe(0);
  });
});
