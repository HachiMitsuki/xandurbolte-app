import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { createSession } from '../src/server/session';
import { filterReachableGoals } from '../src/server/stores/goal-visibility';
import { applyMigration, migrationFiles, sqliteStores } from './today-sqlite';

// 0008 を入れる前の窓口が返していた結果を、置き換え前（origin/main）のSQLそのままで独立に求める。
// 今のコードは team_id を読むので 0008 前のDBでは動かせないため、goal-visibility.test.ts と同じく旧SQLを正解として残す。
const legacySummary = 'g.id, g.user_id, g.parent_id, g.title, g.status, g.due_date, g.completed_at, g.sort_order, g.created_at, g.updated_at, g.deleted_at, g.last_ai_at, g.last_ai_name';
const legacyFindVisible = `WITH RECURSIVE ancestors(id, parent_id) AS (
  SELECT id, parent_id FROM goals WHERE id = ? AND user_id = ? AND deleted_at IS NULL
  UNION
  SELECT g.id, g.parent_id FROM ancestors a CROSS JOIN goals g
  WHERE g.id = a.parent_id AND g.user_id = ? AND g.deleted_at IS NULL
) SELECT g.* FROM goals g WHERE g.id = ? AND EXISTS (SELECT 1 FROM ancestors WHERE parent_id IS NULL)`;
const legacyToday = `WITH RECURSIVE ancestors(goal_id, id, parent_id) AS (
  SELECT t.goal_id, g.id, g.parent_id FROM today_todos t CROSS JOIN goals g
  WHERE t.user_id = ? AND g.id = t.goal_id AND g.user_id = ? AND g.deleted_at IS NULL
  UNION
  SELECT a.goal_id, g.id, g.parent_id FROM ancestors a CROSS JOIN goals g
  WHERE g.id = a.parent_id AND g.user_id = ? AND g.deleted_at IS NULL
)
  SELECT t.goal_id, t.sort_order, t.added_at, g.title, g.parent_id, g.status, g.due_date, g.completed_at
  FROM ancestors a JOIN today_todos t ON t.goal_id = a.goal_id JOIN goals g ON g.id = t.goal_id
  WHERE a.parent_id IS NULL AND t.user_id = ? ORDER BY t.sort_order, t.goal_id`;
const legacyComments = `SELECT c.*, u.email FROM goal_comments c JOIN users u ON c.user_id = u.id
  WHERE c.goal_id = ? AND c.deleted_at IS NULL ORDER BY c.created_at, c.id`;
const legacyRequests = `WITH RECURSIVE seeds(id) AS (SELECT ?), ancestors(goal_id, id, parent_id) AS (
    SELECT s.id, g.id, g.parent_id FROM seeds s CROSS JOIN goals g
    WHERE g.id = s.id AND g.user_id = ? AND g.deleted_at IS NULL
    UNION
    SELECT a.goal_id, g.id, g.parent_id FROM ancestors a CROSS JOIN goals g
    WHERE g.id = a.parent_id AND g.user_id = ? AND g.deleted_at IS NULL
  ), visible(id) AS (SELECT goal_id FROM ancestors WHERE parent_id IS NULL) SELECT r.*, m.name AS machine_name FROM claude_requests r
  JOIN visible v ON v.id = r.goal_id JOIN machines m ON m.id = r.machine_id
  WHERE r.user_id = ? AND (? IS NULL OR r.goal_id = ?) ORDER BY r.created_at DESC, r.id DESC LIMIT ?`;
const tables = ['users', 'goals', 'goal_body_versions', 'goal_comments', 'today_todos', 'api_keys', 'machines', 'claude_requests', 'line_notifications'];
const added = { team_id: null, assignee_user_id: null, updated_by_user_id: null };

describe('0008 を入れても個人のデータと窓口の結果は変わらない', () => {
  let fixture: ReturnType<typeof sqliteStores>;
  const now = '2026-11-24T00:00:00.000Z';
  const run = (sql: string, ...values: (string | number | null)[]) => fixture.sqlite.prepare(sql).run(...values);
  const dump = () => Object.fromEntries(tables.map((table) => [table, fixture.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));

  beforeEach(() => {
    fixture = sqliteStores(migrationFiles.filter((file) => !['0008_teams.sql', '0010_team_messages.sql', '0011_team_minutes.sql'].includes(file)));
    // 0007 までの窓口が書いたのと同じ形の行を、SQLで直接入れる。
    for (const id of ['owner', 'other']) run('INSERT INTO users (id, email, password_hash, password_salt, password_iterations, created_at) VALUES (?, ?, ?, ?, 100000, ?)', id, `${id}@example.com`, 'hash', 'salt', now);
    const goal = (id: string, parent: string | null, user = 'owner', extra = '') => run(`INSERT INTO goals (id, user_id, parent_id, title, ideal, body, status, due_date,
      completed_at, sort_order, created_at, updated_at, deleted_at, last_ai_at, last_ai_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, user, parent, `名前 ${id}`, `理想 ${id}`, `本文 ${id} ${extra}`, id === 'child' ? 'doing' : 'none', id === 'root' ? '2026-12-31' : null,
    id === 'grandchild' ? now : null, id === 'sibling' ? 1 : 0, now, now, id.startsWith('deleted') ? now : null, id === 'root' ? now : null, id === 'root' ? 'AIの鍵' : null);
    goal('root', null);
    goal('child', 'root');
    goal('sibling', 'root');
    goal('grandchild', 'child');
    goal('deleted-root', null);
    goal('under-deleted', 'deleted-root');
    goal('foreign', null, 'other');
    run("INSERT INTO goal_body_versions (goal_id, body, created_at, source) VALUES ('root', '古い本文', ?, NULL), ('root', 'AIの前', ?, 'AIの鍵')", now, now);
    run(`INSERT INTO goal_comments (id, goal_id, user_id, text, created_at, deleted_at, ai_name) VALUES
      ('c1', 'child', 'owner', '人のコメント', ?, NULL, NULL), ('c2', 'child', 'owner', 'AIのコメント', ?, NULL, 'AIの鍵'),
      ('c3', 'child', 'owner', '消したコメント', ?, ?, NULL), ('c4', 'root', 'owner', '根のコメント', ?, NULL, NULL)`, now, now, now, now, now);
    run(`INSERT INTO today_todos (user_id, goal_id, sort_order, added_at) VALUES ('owner', 'grandchild', 0, ?), ('owner', 'child', 1, ?),
      ('owner', 'under-deleted', 2, ?), ('other', 'foreign', 0, ?)`, now, now, now, now);
    run(`INSERT INTO machines (id, user_id, name, key_hash, created_at) VALUES ('pc', 'owner', 'PC', ?, ?)`, '1'.repeat(64), now);
    run(`INSERT INTO claude_requests (id, user_id, goal_id, machine_id, text, requested_by, status, created_at, updated_at)
      VALUES ('r1', 'owner', 'child', 'pc', '依頼', '本人', 'queued', ?, ?)`, now, now);
    run("INSERT INTO line_notifications VALUES ('event_0001', 'handoff', 'sent', ?)", now);
  });
  afterEach(() => fixture.close());

  it('既存の行は新しい欄が NULL で増えるだけで、個人の一覧・1件・コメント・ToDo・依頼の結果も同じ', async () => {
    const legacy = <T>(sql: string, ...values: (string | number | null)[]) => fixture.sqlite.prepare(sql).all(...values) as T[];
    const beforeRows = dump();
    const beforeGoals = filterReachableGoals(legacy<{ id: string; parent_id: string | null; sort_order: number }>(
      `SELECT ${legacySummary} FROM goals g WHERE g.user_id = ? AND g.deleted_at IS NULL`, 'owner'));
    const visibleIds = beforeGoals.map((goal) => goal.id);
    expect(visibleIds.sort()).toEqual(['child', 'grandchild', 'root', 'sibling']);
    const beforeOne = Object.fromEntries(['root', 'child', 'sibling', 'grandchild', 'deleted-root', 'under-deleted', 'foreign', 'missing']
      .map((id) => [id, legacy(legacyFindVisible, id, 'owner', 'owner', id)[0] ?? null]));
    const beforeComments = Object.fromEntries(visibleIds.map((id) => [id, legacy(legacyComments, id)]));
    const beforeToday = legacy(legacyToday, 'owner', 'owner', 'owner', 'owner');
    expect(beforeToday.map((row) => (row as { goal_id: string }).goal_id)).toEqual(['grandchild', 'child']);
    const beforeRequests = legacy(legacyRequests, 'child', 'owner', 'owner', 'owner', 'child', 'child', -1);
    expect(beforeRequests).toHaveLength(1);

    applyMigration(fixture.sqlite, '0008_teams.sql');
    // 今の窓口のSQLは 0010 の欄も読むので、0010・0011 も続けて当てる（それぞれの確かめは team-messages.test.ts・team-minutes.test.ts）。
    applyMigration(fixture.sqlite, '0010_team_messages.sql');
    applyMigration(fixture.sqlite, '0011_team_minutes.sql');

    const afterRows = dump();
    expect(afterRows.goals).toEqual(beforeRows.goals!.map((row) => ({ ...row, ...added })));
    for (const table of tables.filter((name) => name !== 'goals')) expect(afterRows[table], table).toEqual(beforeRows[table]);
    for (const table of ['teams', 'team_members', 'team_invitations']) {
      expect(fixture.sqlite.prepare(`SELECT count(*) AS total FROM ${table}`).get()).toEqual({ total: 0 });
    }

    const app = createApp({ stores: fixture.stores, now: () => new Date(now) });
    const cookie = `xb_session=${await createSession(fixture.stores.sessions, 'owner', new Date(now))}`;
    const get = async (path: string) => {
      const response = await app.request(`https://xandurbolte.example/api/${path}`, { headers: { Cookie: cookie } });
      return { status: response.status, body: await response.json() };
    };
    const json = <T>(value: T): T => JSON.parse(JSON.stringify(value));
    expect(await get('goals')).toEqual({ status: 200, body: json({ goals: beforeGoals.map((goal) => ({ ...goal, ...added })) }) });
    for (const [id, goal] of Object.entries(beforeOne)) {
      expect(await get(`goals/${id}`), id).toEqual(goal ? { status: 200, body: json({ goal: { ...goal, ...added } }) }
        : { status: 404, body: { error: 'ゴールまたはコメントが見つかりません。' } });
    }
    for (const [id, comments] of Object.entries(beforeComments)) expect(await get(`goals/${id}/comments`), id).toEqual({ status: 200, body: json({ comments }) });
    // 今日のToDoの行には、グループのゴールかを示す欄（個人は null）だけが増える。
    expect(await get('today')).toEqual({ status: 200, body: json({ todos: beforeToday.map((row) => ({ ...(row as object), team_id: null, team_name: null })) }) });
    expect(await get('goals/child/claude-requests')).toEqual({ status: 200, body: json({ requests: beforeRequests }) });
    expect(await get('teams')).toEqual({ status: 200, body: { teams: [] } });
    // 本文の履歴も残り、読み取りだけでは行が変わらない。
    expect((await fixture.stores.goals.listBodyVersions('root')).map((version) => version.body)).toEqual(['AIの前', '古い本文']);
    expect(dump()).toEqual(afterRows);
  });
});
