export interface Goal {
  id: string;
  user_id: string;
  parent_id: string | null;
  title: string;
  ideal: string;
  body: string;
  status: 'none' | 'doing';
  due_date: string | null;
  completed_at: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  last_ai_at: string | null;
  last_ai_name: string | null;
  /** null は個人のゴール。値があればそのグループのゴールで、user_id は作った人。 */
  team_id: string | null;
  assignee_user_id: string | null;
  updated_by_user_id: string | null;
}

export type GoalSummary = Omit<Goal, 'ideal' | 'body'>;
export type GoalPatch = Partial<Pick<Goal, 'title' | 'ideal' | 'body' | 'status' | 'due_date'>> & { completed?: boolean };
export type GoalUpdate = Partial<Pick<Goal, 'title' | 'ideal' | 'body' | 'status' | 'due_date' | 'completed_at'>>;

export interface GoalComment {
  id: string;
  goal_id: string;
  user_id: string;
  email: string;
  text: string;
  created_at: string;
  deleted_at: string | null;
  ai_name: string | null;
}

export interface GoalBodyVersion {
  goal_id: string;
  body: string;
  created_at: string;
  source: string | null;
}

export function summarizeGoal({ ideal: _ideal, body: _body, ...summary }: Goal): GoalSummary {
  return summary;
}
