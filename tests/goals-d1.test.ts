import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sqliteStores } from './today-sqlite';

describe('D1の可視性と読み取り範囲', () => {
  let fixture: ReturnType<typeof sqliteStores>;
  const now = '2026-11-03T00:00:00.000Z';

  function seed(id: string, parentId: string | null = null, userId = 'owner', deletedAt: string | null = null) {
    fixture.sqlite.prepare(`INSERT INTO goals (id, user_id, parent_id, title, created_at, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, userId, parentId, id, now, now, deletedAt);
  }
  function plan() {
    const query = fixture.queries.at(-1)!;
    return fixture.sqlite.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.values).map((row) => String(row.detail));
  }
  function seedBoundaries() {
    seed('root');
    seed('child', 'root');
    seed('grandchild', 'child');
    seed('deleted-root', null, 'owner', now);
    seed('under-deleted', 'deleted-root');
    seed('deleted-middle', 'root', 'owner', now);
    seed('under-deleted-middle', 'deleted-middle');
    seed('foreign-root', null, 'other');
    seed('under-foreign-root', 'foreign-root');
    seed('foreign-middle', 'root', 'other');
    seed('under-foreign-middle', 'foreign-middle');
    seed('self-cycle');
    seed('cycle-a');
    seed('cycle-b', 'cycle-a');
    seed('under-cycle', 'cycle-b');
    fixture.sqlite.exec("UPDATE goals SET parent_id = id WHERE id = 'self-cycle'");
    fixture.sqlite.exec("UPDATE goals SET parent_id = 'cycle-b' WHERE id = 'cycle-a'");
    // 不整合な取り込み済みデータでも、存在しない親の下を公開しない。
    fixture.sqlite.exec('PRAGMA foreign_keys = OFF');
    seed('orphan', 'missing-parent');
    fixture.sqlite.exec('PRAGMA foreign_keys = ON');
    fixture.sqlite.prepare('UPDATE goals SET completed_at = ?, ideal = ?, body = ?, last_ai_name = ? WHERE id = ?')
      .run(now, '理想', '本文', 'AI', 'root');
  }

  beforeEach(async () => {
    fixture = sqliteStores();
    for (const id of ['owner', 'other']) {
      await fixture.stores.users.create({ id, email: `${id}@example.com`, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now });
    }
  });
  afterEach(() => fixture.close());

  it('単一確認は従来の一覧と同じ可視性を保ち、完全なゴールを返す', async () => {
    seedBoundaries();
    const ids = fixture.sqlite.prepare('SELECT id FROM goals').all().map((row) => String(row.id));
    for (const userId of ['owner', 'other', 'unknown']) {
      const visible = await fixture.stores.goals.listVisible(userId);
      for (const id of [...ids, 'not-found', "root' OR 1=1 --"]) {
        const actual = await fixture.stores.goals.findVisible(userId, id);
        if (visible.some((goal) => goal.id === id)) {
          expect(actual).toEqual(fixture.sqlite.prepare('SELECT * FROM goals WHERE id = ?').get(id));
        } else expect(actual, `${userId}: ${id}`).toBeNull();
      }
    }
    expect((await fixture.stores.goals.listVisible('owner')).map((goal) => goal.id)).toEqual(['child', 'grandchild', 'root']);
  });

  it('祖先の削除・移動が次の確認に反映され、権限の古い結果を使わない', async () => {
    seed('root');
    seed('child', 'root');
    seed('foreign', null, 'other');
    expect(await fixture.stores.goals.findVisible('owner', 'child')).not.toBeNull();
    await fixture.stores.goals.move('owner', 'child', 'foreign', [], now);
    expect(await fixture.stores.goals.findVisible('owner', 'child')).toBeNull();
    await fixture.stores.goals.move('owner', 'child', 'root', [], now);
    expect(await fixture.stores.goals.findVisible('owner', 'child')).not.toBeNull();
    await fixture.stores.goals.softDelete('owner', 'root', now);
    expect(await fixture.stores.goals.findVisible('owner', 'child')).toBeNull();
  });

  it('ToDoは全祖先の所有者・削除・循環を確認し、共有祖先で重複しない', async () => {
    seedBoundaries();
    expect(await fixture.stores.todayTodos.listVisible('owner')).toEqual([]);
    const ids = fixture.sqlite.prepare('SELECT id FROM goals ORDER BY id').all().map((row) => String(row.id));
    for (const id of ids) await fixture.stores.todayTodos.add('owner', id, now);
    await fixture.stores.todayTodos.add('other', 'child', now);
    await fixture.stores.todayTodos.add('other', 'foreign-root', now);
    const visible = await fixture.stores.goals.listVisible('owner');
    const todos = await fixture.stores.todayTodos.listVisible('owner');
    expect(todos.map((todo) => todo.goal_id)).toEqual(visible.map((goal) => goal.id));
    expect(todos.find((todo) => todo.goal_id === 'root')).toMatchObject({ title: 'root', parent_id: null, completed_at: now, added_at: now });
    expect((await fixture.stores.todayTodos.listVisible('other')).map((todo) => todo.goal_id)).toEqual(['foreign-root']);
    expect(await fixture.stores.todayTodos.listVisible('unknown')).toEqual([]);
    await fixture.stores.todayTodos.reorder('owner', [
      { goal_id: 'root', sort_order: 0 }, { goal_id: 'child', sort_order: 0 }, { goal_id: 'grandchild', sort_order: 1 },
    ]);
    expect((await fixture.stores.todayTodos.listVisible('owner')).map((todo) => todo.goal_id)).toEqual(['child', 'root', 'grandchild']);
  });

  it('検索は本文を返さず、同じ一度の一覧から検索結果と親の情報を返す', async () => {
    seedBoundaries();
    fixture.sqlite.prepare('UPDATE goals SET body = ?, sort_order = ? WHERE id = ?').run('needle', 2, 'child');
    fixture.sqlite.prepare('UPDATE goals SET ideal = ?, sort_order = ? WHERE id = ?').run('needle', 1, 'grandchild');
    fixture.sqlite.prepare('UPDATE goals SET title = ? WHERE id = ?').run('needle root', 'root');
    fixture.sqlite.prepare('UPDATE goals SET body = ? WHERE id = ?').run('needle', 'under-deleted');
    const expectedAll = await fixture.stores.goals.listVisible('owner');
    fixture.queries.length = 0;
    const result = await fixture.stores.goals.searchVisible('owner', 'needle', false, 1);
    expect(fixture.queries).toHaveLength(1);
    expect(result.all).toEqual(expectedAll);
    expect(result.matches.map((goal) => goal.id)).toEqual(['grandchild']);
    for (const goal of [...result.all, ...result.matches]) {
      expect(goal).not.toHaveProperty('body');
      expect(goal).not.toHaveProperty('ideal');
      expect(goal).not.toHaveProperty('matches_query');
    }
    expect((await fixture.stores.goals.searchVisible('owner', 'needle', true, 20)).matches.map((goal) => goal.id))
      .toEqual(['root', 'grandchild', 'child']);
    expect((await fixture.stores.goals.searchVisible('owner', 'Needle', true, 20)).matches).toEqual([]);
  });

  it('4200件の無関係な枝があっても、単一確認とToDoは主キーで親だけを探す', async () => {
    seed('root');
    seed('level-1', 'root');
    seed('level-2', 'level-1');
    seed('level-3', 'level-2');
    seed('target', 'level-3');
    fixture.sqlite.prepare(`WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 4200)
      INSERT INTO goals (id, user_id, parent_id, title, created_at, updated_at)
      SELECT 'unrelated-' || n, 'owner', 'root', '無関係', ?, ? FROM numbers`).run(now, now);
    fixture.queries.length = 0;
    expect(await fixture.stores.goals.findVisible('owner', 'target')).not.toBeNull();
    expect(fixture.queries).toHaveLength(1);
    const singlePlan = plan();
    // 3箇所（対象・起点・再帰）のgoals参照がすべてid索引で、user/parent索引の全探索がない。
    expect(singlePlan.filter((line) => /SEARCH (?:goals|g) USING INDEX .* \(id=\?\)/.test(line))).toHaveLength(3);
    expect(singlePlan.some((line) => /(?:SCAN (?:goals|g)\b|SEARCH (?:goals|g).*user_id=)/.test(line))).toBe(false);

    await fixture.stores.todayTodos.add('owner', 'target', now);
    fixture.queries.length = 0;
    expect((await fixture.stores.todayTodos.listVisible('owner')).map((todo) => todo.goal_id)).toEqual(['target']);
    expect(fixture.queries).toHaveLength(1);
    const todoPlan = plan();
    expect(todoPlan.filter((line) => /SEARCH g USING INDEX .* \(id=\?\)/.test(line))).toHaveLength(3);
    expect(todoPlan.some((line) => /(?:SCAN (?:goals|g)\b|SEARCH (?:goals|g).*user_id=)/.test(line))).toBe(false);
  });

  it('一覧・検索は既存の所有者索引を一度使い、全体スキャンもSQLの並べ替えもしない', async () => {
    seed('root');
    seed('child', 'root');
    seed('foreign', null, 'other');
    for (const list of [
      () => fixture.stores.goals.listVisible('owner'),
      () => fixture.stores.goals.searchVisible('owner', 'child', false, 10),
    ]) {
      fixture.queries.length = 0;
      await list();
      expect(fixture.queries).toHaveLength(1);
      expect(fixture.queries[0]!.sql).not.toMatch(/WITH RECURSIVE|ORDER BY/i);
      const details = plan();
      expect(details.filter((line) => /SEARCH g USING INDEX idx_goals_user_parent_sort \(user_id=\?\)/.test(line)), details.join('\n'))
        .toHaveLength(1);
      expect(details.some((line) => /SCAN (?:goals|g)\b|TEMP B-TREE/.test(line)), details.join('\n')).toBe(false);
    }
  });
});
