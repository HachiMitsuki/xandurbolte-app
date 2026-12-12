import type { Goal, GoalPatch, GoalUpdate } from './goals';

export type TeamRole = 'admin' | 'editor' | 'viewer';
export type InvitationRole = Exclude<TeamRole, 'admin'>;
export const teamRoles: TeamRole[] = ['admin', 'editor', 'viewer'];

/** 自分が入っているグループ。role と display_name は自分の物。 */
export interface TeamListItem {
  id: string;
  name: string;
  role: TeamRole;
  display_name: string;
  created_at: string;
  /** グループの最後の発言の番号と、自分が読んだ所の番号。違えば未読がある。 */
  last_message_seq: number;
  last_read_seq: number;
}

/** email は一覧を求めた人が admin のときだけ付く。 */
export interface TeamMember {
  user_id: string;
  display_name: string;
  role: TeamRole;
  joined_at: string;
  email?: string;
}

export interface TeamInvitation {
  id: string;
  role: InvitationRole;
  created_at: string;
  expires_at: string;
  used_at: string | null;
  used_by_name: string | null;
  revoked_at: string | null;
}

export interface CreatedTeamInvitation { invitation: TeamInvitation; secret: string }

/** 招待リンクを開いた人に見せる中身。ログインしていなくても読める。 */
export interface InvitationPeek {
  team: { name: string };
  role: InvitationRole;
  expires_at: string;
}

/** 名前はグループの表示名。抜けた人は null。メールアドレスは含めない。 */
export type TeamGoal = Goal & { updated_by_name: string | null; assignee_name: string | null };
export type TeamGoalUpdate = GoalUpdate & { assignee_user_id?: string | null };
/** 画面から送るグループのゴールの変更。個人の GoalPatch に担当者を足した形。 */
export type TeamGoalPatch = GoalPatch & { assignee_user_id?: string | null };

/** MCP の get_goal などで、どのグループのゴールか・自分の権限を示す。個人のゴールは null。 */
export interface TeamRef { id: string; name: string; role: TeamRole }

/** 書いた人はグループの表示名だけで示す。抜けた人は null。 */
export interface TeamComment {
  id: string;
  goal_id: string;
  user_id: string;
  display_name: string | null;
  text: string;
  created_at: string;
  ai_name: string | null;
}

/** チャットの発言の文字数と、1 回に返す件数。 */
export const TEAM_MESSAGE_MAX = 2000;
export const TEAM_MESSAGE_PAGE = 50;

/** グループのチャットの発言。名前はグループの表示名で、抜けた人は null。消した発言は text が null。 */
export interface TeamMessage {
  id: string;
  seq: number;
  user_id: string;
  display_name: string | null;
  text: string | null;
  created_at: string;
  deleted: boolean;
  ai_name: string | null;
}

/** 発言の一覧。古い順。last_seq はグループの最後の番号、read_seq は自分が読んだ所。 */
export interface TeamMessagePage {
  messages: TeamMessage[];
  last_seq: number;
  read_seq: number;
  /** 同じ向きにまだ発言がある（after なら新しい分、それ以外は前の分）。 */
  has_more: boolean;
}

/** 議事録の文字数と、一覧で 1 回に返す件数。 */
export const TEAM_MINUTES_PAGE = 50;
export const MINUTES_TITLE_MAX = 128;
export const MINUTES_ATTENDEES_MAX = 1000;
export const MINUTES_BODY_MAX = 100000;
/** 文字起こし。1 回に送れる音の長さ（秒）と、グループごとの 1 日（日本時間）の上限（秒）。 */
export const TRANSCRIBE_CHUNK_SECONDS = 60;
export const TRANSCRIBE_CHUNK_MAX_SECONDS = 120;
export const TRANSCRIBE_DAILY_SECONDS = 300 * 60;

/** 議事録の一覧の 1 行。本文は含めない。名前はグループの表示名で、抜けた人は null。 */
export interface TeamMinutesSummary {
  id: string;
  title: string;
  held_on: string;
  goal_id: string | null;
  updated_at: string;
  updated_by_name: string | null;
  last_ai_name: string | null;
  version: number;
}
export interface TeamMinutes extends TeamMinutesSummary {
  attendees: string;
  body: string;
  created_by: string | null;
  created_by_name: string | null;
  created_at: string;
  updated_by: string | null;
  last_ai_at: string | null;
}
export interface TeamMinutesPage { minutes: TeamMinutesSummary[]; has_more: boolean }
/** 画面から送る議事録の変更。version は読んだときの版。 */
export interface TeamMinutesPatch { title?: string; held_on?: string; attendees?: string; body?: string; goal_id?: string | null }
export interface TranscribeResult { text: string; used_seconds: number; limit_seconds: number }
