import { describe, expect, it } from 'vitest';
import { localDate, todayMoveIndex, todayRows } from '../src/client/today-view';
import type { TodayTodo } from '../src/shared/today';

const todo = (goal_id: string, sort_order: number, completed_at: string | null = null): TodayTodo => ({
  goal_id, sort_order, completed_at, added_at: '2026-10-01T00:00:00Z', title: goal_id, parent_id: null, status: 'none', due_date: null,
  team_id: null, team_name: null,
});
describe('今日のToDoの表示と移動', () => {
  it('端末の日付で今日の完了だけを選び、未完了は登録日を問わず並び順で表示する', () => {
    const now = new Date(2026, 10, 2, 12);
    const rows = [todo('second', 5), todo('yesterday', 2, new Date(2026, 10, 1, 23, 59).toISOString()),
      todo('today', 3, new Date(2026, 10, 2, 0, 1).toISOString()), todo('first', 0),
      todo('tomorrow', 4, new Date(2026, 10, 3, 0, 1).toISOString())];
    expect(localDate(now)).toBe('2026-11-02');
    expect(todayRows(rows, now).pending.map((row) => row.goal_id)).toEqual(['first', 'second']);
    expect(todayRows(rows, now).completed.map((row) => row.goal_id)).toEqual(['today']);
    expect(todayRows(rows, new Date(2026, 10, 3)).completed.map((row) => row.goal_id)).toEqual(['tomorrow']);
  });

  it('完了行を隠していても隣の未完了を越えて移動するAPI位置を選ぶ', () => {
    const rows = [todo('first', 2), todo('hidden', 6, '2026-11-01T00:00:00Z'), todo('last', 9)];
    expect(todayMoveIndex(rows, 'last')).toBe(2);
    expect(todayMoveIndex(rows, 'first')).toBe(0);
    const moved = rows.filter((row) => row.goal_id !== 'first');
    moved.splice(todayMoveIndex(rows, 'last'), 0, rows[0]!);
    expect(moved.filter((row) => !row.completed_at).map((row) => row.goal_id)).toEqual(['last', 'first']);
  });
});
