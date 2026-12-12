import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { summarizeGoal, type Goal } from '../src/shared/goals';
import { seedGoalBoundaries } from './goal-boundaries';
import { sqliteStores } from './today-sqlite';

// 置き換え前のSQLを独立した正解として残す。製品コードの可視判定は使わない。
const legacyVisibility = `WITH RECURSIVE visible(id) AS (
  SELECT id FROM goals WHERE user_id = ? AND parent_id IS NULL AND deleted_at IS NULL
  UNION
  SELECT g.id FROM visible v CROSS JOIN goals g
  WHERE g.user_id = ? AND g.parent_id = v.id AND g.deleted_at IS NULL
)`;

describe('一覧・検索と旧再帰SQLの一致', () => {
  let fixture: ReturnType<typeof sqliteStores>;
  const now = '2026-11-06T00:00:00.000Z';

  beforeEach(async () => {
    fixture = sqliteStores();
    for (const id of ['owner', 'other']) {
      await fixture.stores.users.create({ id, email: `${id}@example.com`, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now });
    }
    await seedGoalBoundaries(fixture.stores, now, fixture);
    // 同順位の大文字・小文字・記号・日本語もSQLiteのBINARY順にそろう。
    for (const id of ['a', 'Z', 'A', '_', 'z', 'あ']) {
      fixture.sqlite.prepare(`INSERT INTO goals (id, user_id, parent_id, title, ideal, body, created_at, updated_at)
        VALUES (?, 'owner', 'root', ?, 'Needle ideal', 'needle body %', ?, ?)`).run(id, id, now, now);
    }
    fixture.sqlite.exec("UPDATE goals SET sort_order = 1 WHERE id = 'grandchild'");
    fixture.sqlite.exec("UPDATE goals SET sort_order = 2 WHERE id = 'child'");
    fixture.sqlite.exec("UPDATE goals SET completed_at = '' WHERE id = 'Z'");
  });
  afterEach(() => fixture.close());

  function legacyGoals(userId: string): Goal[] {
    return fixture.sqlite.prepare(`${legacyVisibility}
      SELECT g.* FROM goals g JOIN visible v ON g.id = v.id ORDER BY g.sort_order, g.id`)
      .all(userId, userId) as unknown as Goal[];
  }

  it('削除・他人の根と途中・自己循環・2つの循環・存在しない親を除外し、値と順序が一致する', async () => {
    for (const userId of ['owner', 'other', 'unknown', "' OR 1=1 --"]) {
      const expected = legacyGoals(userId).map(summarizeGoal);
      fixture.queries.length = 0;
      expect(await fixture.stores.goals.listVisible(userId)).toEqual(expected);
      expect(fixture.queries).toHaveLength(1);
    }
    expect((await fixture.stores.goals.listVisible('owner')).map((goal) => goal.id))
      .toEqual(['A', 'Z', '_', 'a', 'root', 'z', 'あ', 'grandchild', 'child']);
  });

  it('検索は境界を除外してから件数を制限し、本文を返さず旧SQLと同じ順序・完了条件を保つ', async () => {
    for (const userId of ['owner', 'other', 'unknown', "' OR 1=1 --"]) {
      const all = legacyGoals(userId), summaries = all.map(summarizeGoal);
      for (const query of ['', 'root', '本文', 'Needle', 'needle', 'A', '%', "' OR 1=1 --"]) {
        for (const includeCompleted of [false, true]) for (const limit of [0, 1, 3, 100]) {
          const matches = all.filter((goal) => (includeCompleted || goal.completed_at === null)
            && [goal.title, goal.ideal, goal.body].some((text) => text.includes(query))).slice(0, limit).map(summarizeGoal);
          fixture.queries.length = 0;
          expect(await fixture.stores.goals.searchVisible(userId, query, includeCompleted, limit)).toEqual({ all: summaries, matches });
          expect(fixture.queries).toHaveLength(1);
        }
      }
    }
  });
});
