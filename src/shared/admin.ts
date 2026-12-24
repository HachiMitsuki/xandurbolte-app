import type { ClaudeRequest } from './claude-requests';
import type { Goal } from './goals';

export type AdminUserState = 'unnotified' | 'waiting' | 'viewable';
export interface AdminUser {
  id: string;
  email: string;
  created_at: string;
  state: AdminUserState;
  last_goal_at: string | null;
}
export type AdminGoal = Pick<Goal, 'id' | 'title' | 'ideal' | 'body' | 'status' | 'completed_at' | 'created_at' | 'updated_at'>;
export type AdminRequest = Pick<ClaudeRequest, 'id' | 'text' | 'pending_text' | 'result' | 'error' | 'status'
  | 'created_at' | 'started_at' | 'finished_at'> & { goal_title: string };
export interface AdminPage<T> { items: T[]; more: boolean }
export interface AdminViewLog {
  id: number;
  target_user_id: string | null;
  target_email: string | null;
  what: 'unlock' | 'users' | 'goals' | 'requests';
  /** 画面に出したゴールか依頼の ID。 */
  item_ids: string[];
  viewed_at: string;
}
