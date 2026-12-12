import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sqliteStores } from './today-sqlite';
import { createD1Stores } from '../src/server/stores/d1';
import type { Goal } from '../src/shared/goals';

describe('今日のToDoのSQL・トランザクション', () => {
  let fixture: ReturnType<typeof sqliteStores>;
  const now = '2026-11-02T00:00:00.000Z';
  const goal = (id: string, parent_id: string | null = null): Goal => ({
    id, user_id: 'owner', parent_id, title: id, ideal: '', body: '', status: 'none', due_date: null,
    completed_at: null, sort_order: 0, created_at: now, updated_at: now, deleted_at: null, last_ai_at: null, last_ai_name: null,
    team_id: null, assignee_user_id: null, updated_by_user_id: null,
  });
  beforeEach(async () => {
    fixture = sqliteStores();
    await fixture.stores.users.create({ id: 'owner', email: 'owner@example.com', password_hash: '', password_salt: '', password_iterations: 100000, created_at: now });
  });
  afterEach(() => fixture.close());

  it('子のToDo追加に失敗すると、同じbatchのゴール作成も取り消す', async () => {
    await fixture.stores.goals.create(goal('parent'));
    await fixture.stores.todayTodos.add('owner', 'parent', now);
    fixture.sqlite.exec(`CREATE TRIGGER fail_child_todo BEFORE INSERT ON today_todos WHEN NEW.goal_id = 'child'
      BEGIN SELECT RAISE(ABORT, 'test rollback'); END`);
    await expect(fixture.stores.goals.create(goal('child', 'parent'))).rejects.toThrow('test rollback');
    expect(await fixture.stores.goals.findVisible('owner', 'child')).toBeNull();
    expect((await fixture.stores.todayTodos.listVisible('owner')).map((row) => row.goal_id)).toEqual(['parent']);
  });

  it('保管庫を作り直しても保存され、重複せず、goalとuserの実削除に追従する', async () => {
    await fixture.stores.goals.create(goal('first'));
    await fixture.stores.goals.create(goal('second'));
    expect(await fixture.stores.todayTodos.add('owner', 'first', now)).toBe(true);
    expect(await fixture.stores.todayTodos.add('owner', 'first', now)).toBe(false);
    await fixture.stores.todayTodos.add('owner', 'second', now);
    const restored = createD1Stores(fixture.db);
    expect((await restored.todayTodos.listVisible('owner')).map((row) => row.goal_id)).toEqual(['first', 'second']);
    fixture.sqlite.prepare('DELETE FROM goals WHERE id = ?').run('first');
    expect(fixture.sqlite.prepare('SELECT goal_id FROM today_todos').all()).toEqual([{ goal_id: 'second' }]);
    fixture.sqlite.prepare('DELETE FROM users WHERE id = ?').run('owner');
    expect(fixture.sqlite.prepare('SELECT * FROM today_todos').all()).toEqual([]);
  });
});
