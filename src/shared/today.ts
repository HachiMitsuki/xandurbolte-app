import type { Goal } from './goals';

export interface TodayTodoRecord {
  user_id: string;
  goal_id: string;
  sort_order: number;
  added_at: string;
}

/** team_id・team_name はグループのゴールのときだけ値があり、個人のゴールは null。 */
export type TodayTodo = Omit<TodayTodoRecord, 'user_id'>
  & Pick<Goal, 'title' | 'parent_id' | 'status' | 'due_date' | 'completed_at'>
  & { team_id: string | null; team_name: string | null };
