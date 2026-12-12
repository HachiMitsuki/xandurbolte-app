import type { TodayTodo } from '../shared/today';

export function localDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function todayRows(todos: TodayTodo[], date: Date) {
  const sorted = [...todos].sort((a, b) => a.sort_order - b.sort_order || a.goal_id.localeCompare(b.goal_id));
  return {
    pending: sorted.filter((row) => row.completed_at === null),
    completed: sorted.filter((row) => row.completed_at !== null && localDate(new Date(row.completed_at)) === localDate(date)),
  };
}

// The API index includes completed rows that the screen may currently hide.
export function todayMoveIndex(todos: TodayTodo[], adjacentGoalId: string): number {
  return [...todos].sort((a, b) => a.sort_order - b.sort_order || a.goal_id.localeCompare(b.goal_id))
    .findIndex((row) => row.goal_id === adjacentGoalId);
}
