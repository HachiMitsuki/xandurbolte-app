import type { Goal } from '../src/shared/goals';
import type { Stores } from '../src/server/stores/types';
import type { sqliteStores } from './today-sqlite';

// goals-d1.test.ts の seedBoundaries と同じ所有者・削除・循環・孤児の境界。
export async function seedGoalBoundaries(stores: Stores, now: string, fixture?: ReturnType<typeof sqliteStores>) {
  const rows: [string, string | null, string?, string?][] = [
    ['root', null], ['child', 'root'], ['grandchild', 'child'],
    ['deleted-root', null, 'owner', now], ['under-deleted', 'deleted-root'],
    ['deleted-middle', 'root', 'owner', now], ['under-deleted-middle', 'deleted-middle'],
    ['foreign-root', null, 'other'], ['under-foreign-root', 'foreign-root'],
    ['foreign-middle', 'root', 'other'], ['under-foreign-middle', 'foreign-middle'],
    ['self-cycle', 'self-cycle'], ['cycle-a', 'cycle-b'], ['cycle-b', 'cycle-a'], ['under-cycle', 'cycle-b'],
    ['orphan', 'missing-parent'],
  ];
  const goals: Goal[] = rows.map(([id, parent_id, user_id = 'owner', deleted_at = null]) => ({
    id, parent_id, user_id, deleted_at, title: id, ideal: `理想 ${id}`, body: `本文 ${id}`,
    status: 'doing', due_date: '2026-11-30', completed_at: id === 'root' ? now : null, sort_order: 0,
    created_at: now, updated_at: now, last_ai_at: now, last_ai_name: 'AI', team_id: null, assignee_user_id: null, updated_by_user_id: null,
  }));
  if (fixture) {
    fixture.sqlite.exec('PRAGMA foreign_keys = OFF');
    try {
      for (const goal of goals) {
        const columns = Object.keys(goal).join(', ');
        fixture.sqlite.prepare(`INSERT INTO goals (${columns}) VALUES (${Object.keys(goal).map(() => '?').join(', ')})`)
          .run(...Object.values(goal));
      }
    } finally { fixture.sqlite.exec('PRAGMA foreign_keys = ON'); }
  } else for (const goal of goals) await stores.goals.create(goal);
  return goals.map((goal) => goal.id);
}
