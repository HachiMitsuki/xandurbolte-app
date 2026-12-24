import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sqliteStores } from './today-sqlite';
import { hashApiKey } from '../src/server/keys';
import { createD1Stores } from '../src/server/stores/d1';
import type { Goal, GoalComment } from '../src/shared/goals';

describe('AI の口のD1制約・一括保存', () => {
  let fixture: ReturnType<typeof sqliteStores>;
  const now = '2026-11-02T00:00:00.000Z';
  beforeEach(async () => {
    fixture = sqliteStores();
    await fixture.stores.users.create({ id: 'owner', email: 'owner@example.com', password_hash: '', password_salt: '', password_iterations: 100000, created_at: now });
  });
  afterEach(() => fixture.close());

  it('鍵hashは一意・名前の制約・usersの実削除に追従し、保管庫を作り直しても保存される', async () => {
    const key = { id: crypto.randomUUID(), user_id: 'owner', name: '鍵', key_hash: await hashApiKey(crypto.randomUUID()), created_at: now, last_used_at: null, can_request: 1 as const, expires_at: null, revoked_at: null };
    await fixture.stores.apiKeys.create(key);
    const restored = createD1Stores(fixture.db);
    expect((await restored.apiKeys.listActive('owner'))[0]?.id).toBe(key.id);
    await expect(restored.apiKeys.create({ ...key, id: crypto.randomUUID() })).rejects.toThrow('UNIQUE');
    for (const name of ['', ' ', '字'.repeat(65), ' 鍵 ']) {
      await expect(restored.apiKeys.create({ ...key, id: crypto.randomUUID(), name, key_hash: await hashApiKey(crypto.randomUUID()) })).rejects.toThrow('CHECK');
    }
    fixture.sqlite.prepare('DELETE FROM users WHERE id = ?').run('owner');
    expect(await restored.apiKeys.listActive('owner')).toEqual([]);
    expect(fixture.sqlite.prepare('SELECT COUNT(*) AS total FROM api_keys').get()?.total).toBe(0);
  });

  it('本文やAI印の保存が失敗したら、本文履歴・コメントも同じbatchで取り消す', async () => {
    const goal: Goal = { id: 'goal', user_id: 'owner', parent_id: null, title: 'ゴール', ideal: '', body: '前の本文', status: 'none', due_date: null,
      completed_at: null, sort_order: 0, created_at: now, updated_at: now, deleted_at: null, last_ai_at: null, last_ai_name: null,
      team_id: null, assignee_user_id: null, updated_by_user_id: null };
    await fixture.stores.goals.create(goal);
    fixture.sqlite.exec(`CREATE TRIGGER fail_ai_update BEFORE UPDATE ON goals
      BEGIN SELECT RAISE(ABORT, 'test rollback'); END`);
    await expect(fixture.stores.goals.update('owner', goal.id, { body: '新しい本文' }, now, 'AI')).rejects.toThrow('test rollback');
    expect(await fixture.stores.goals.listBodyVersions(goal.id)).toEqual([]);
    expect(await fixture.stores.goals.findVisible('owner', goal.id)).toEqual(goal);
    const comment: GoalComment = { id: 'comment', goal_id: goal.id, user_id: 'owner', email: 'owner@example.com', text: 'コメント', created_at: now, deleted_at: null, ai_name: 'AI' };
    await expect(fixture.stores.goalComments.create(comment)).rejects.toThrow('test rollback');
    expect(await fixture.stores.goalComments.list(goal.id)).toEqual([]);
    expect((await fixture.stores.goals.findVisible('owner', goal.id))?.last_ai_name).toBeNull();
  });
});
