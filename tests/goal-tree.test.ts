import { describe, expect, it } from 'vitest';
import type { GoalSummary } from '../src/shared/goals';
import { descendantIds, goalPath, goalsInTreeOrder } from '../src/client/GoalTree';

function goal(id: string, parent_id: string | null, sort_order: number): GoalSummary {
  return {
    id, title: id, parent_id, sort_order, user_id: 'owner', status: 'none', due_date: null,
    completed_at: null, created_at: '2026-11-02T00:00:00.000Z', updated_at: '2026-11-02T00:00:00.000Z', deleted_at: null, last_ai_at: null, last_ai_name: null, team_id: null, assignee_user_id: null, updated_by_user_id: null,
  };
}

describe('移動先を木の順に並べる', () => {
  it('API順のA・B・D・Cを、親の直後に子を置くA・B・C・Dへ並べる', () => {
    const goals = [goal('A', null, 0), goal('B', 'A', 0), goal('D', null, 1), goal('C', 'A', 2)];
    const paths = goalsInTreeOrder(goals).map((item) => goalPath(goals, item.id).map((ancestor) => ancestor.title).join(' › '));
    expect(paths).toEqual(['A', 'A › B', 'A › C', 'D']);
    expect(paths.slice(1)).toEqual(['A › B', 'A › C', 'D']);
    expect(goals.map((item) => item.id)).toEqual(['A', 'B', 'D', 'C']);
  });

  it('孫も次の兄弟より先に並び、同順位は木と同じID順、自分と子孫を除外できる', () => {
    const goals = [goal('D', null, 1), goal('C', 'A', 0), goal('E', 'B', 0), goal('B', 'A', 0), goal('A', null, 0)];
    const ordered = goalsInTreeOrder(goals);
    expect(ordered.map((item) => item.id)).toEqual(['A', 'B', 'E', 'C', 'D']);
    const excluded = descendantIds(goals, 'B');
    expect(ordered.filter((item) => !excluded.has(item.id)).map((item) => item.id)).toEqual(['A', 'C', 'D']);
  });
});
