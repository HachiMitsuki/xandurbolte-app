import type { GoalSummary } from '../shared/goals';
import type { InvitationPeek, InvitationRole, TeamInvitation, TeamListItem, TeamMember, TeamRole } from '../shared/teams';
import type { TodayTodo } from '../shared/today';
import { localDate } from './today-view';

// グループの画面で使う小さな計算。画面の部品から切り離し、テストで確かめる。

export type TeamRoute =
  | { kind: 'list' }
  | { kind: 'team'; teamId: string; goalId: string | null }
  | { kind: 'settings'; teamId: string }
  | { kind: 'chat'; teamId: string }
  | { kind: 'minutes'; teamId: string; minutesId: string | null }
  | { kind: 'join'; token: string };

/** 住所の 1 区切りを戻す。壊れた符号（%E0%A4%A など）や空は null。 */
function decodeSegment(value: string): string | null {
  try { return decodeURIComponent(value) || null; } catch { return null; }
}

/** グループの住所を読む。グループの住所でなければ null。 */
export function parseTeamHash(hash: string): TeamRoute | null {
  if (hash === '#/teams' || hash === '#/teams/') return { kind: 'list' };
  const join = /^#\/join\/([^/]+)$/.exec(hash);
  if (join) {
    const token = decodeSegment(join[1]!);
    return token ? { kind: 'join', token } : null;
  }
  const team = /^#\/teams\/([^/]+)(?:\/(settings|chat|minutes(?:\/([^/]+))?|goals\/([^/]+)))?$/.exec(hash);
  if (!team) return null;
  const teamId = decodeSegment(team[1]!);
  if (!teamId) return null;
  if (team[2] === 'settings') return { kind: 'settings', teamId };
  if (team[2] === 'chat') return { kind: 'chat', teamId };
  if (team[2]?.startsWith('minutes')) {
    if (team[3] === undefined) return { kind: 'minutes', teamId, minutesId: null };
    const minutesId = decodeSegment(team[3]);
    return minutesId ? { kind: 'minutes', teamId, minutesId } : null;
  }
  if (team[4] !== undefined) {
    const goalId = decodeSegment(team[4]);
    return goalId ? { kind: 'team', teamId, goalId } : null;
  }
  return { kind: 'team', teamId, goalId: null };
}

export const teamListHash = '#/teams';
export const teamHash = (teamId: string, goalId: string | null = null) =>
  `#/teams/${encodeURIComponent(teamId)}${goalId ? `/goals/${encodeURIComponent(goalId)}` : ''}`;
export const teamSettingsHash = (teamId: string) => `#/teams/${encodeURIComponent(teamId)}/settings`;
export const teamChatHash = (teamId: string) => `#/teams/${encodeURIComponent(teamId)}/chat`;
export const teamMinutesHash = (teamId: string, minutesId: string | null = null) =>
  `#/teams/${encodeURIComponent(teamId)}/minutes${minutesId ? `/${encodeURIComponent(minutesId)}` : ''}`;
/** 合言葉は # の後ろだけに置く（? には入れない＝サーバーの記録や Referer に出さない）。 */
export const inviteLink = (origin: string, secret: string) => `${origin.replace(/\/+$/, '')}/#/join/${encodeURIComponent(secret)}`;

export const roleLabels: Record<TeamRole, string> = { admin: '管理する人', editor: '書ける人', viewer: '見るだけの人' };
export const invitationRoles: InvitationRole[] = ['editor', 'viewer'];

export interface TeamPermissions {
  /** 作る・直す・完了・移す・並べ替え・ドラッグ・個人のゴールを移してくる */
  canEdit: boolean;
  /** ゴールを消す */
  canDelete: boolean;
  /** コメントを書く（見るだけの人も書ける） */
  canComment: boolean;
  /** 招待・メンバーの権限の切り替えと外す・グループ名の変更と削除 */
  canManage: boolean;
}

export function teamPermissions(role: TeamRole | null): TeamPermissions {
  return {
    canEdit: role === 'admin' || role === 'editor',
    canDelete: role === 'admin',
    canComment: role !== null,
    canManage: role === 'admin',
  };
}

/** 個人のゴールを移せるグループ（書ける人以上）。 */
export const writableTeams = (teams: TeamListItem[]) => teams.filter((team) => teamPermissions(team.role).canEdit);

/** 今日のToDoの行から開くゴールの住所。グループのゴールはそのグループの画面、個人は「ゴール」の画面。 */
export const todoHash = (row: Pick<TodayTodo, 'goal_id' | 'team_id'>) =>
  row.team_id ? teamHash(row.team_id, row.goal_id) : `#/goals/${encodeURIComponent(row.goal_id)}`;
/** 今日のToDoで完了にできるか。グループのゴールは書ける人以上だけ（自分の権限が分からなければできない）。 */
export const canCompleteTodo = (row: Pick<TodayTodo, 'team_id'>, teams: TeamListItem[]) =>
  !row.team_id || teamPermissions(teams.find((team) => team.id === row.team_id)?.role ?? null).canEdit;

export interface ChildProgress { done: number; total: number }

/** 直接の子だけを数える。子が無いゴールは入れない（画面に出さない）。 */
export function childProgress(goals: GoalSummary[]): Map<string, ChildProgress> {
  const progress = new Map<string, ChildProgress>();
  for (const goal of goals) {
    if (!goal.parent_id) continue;
    const current = progress.get(goal.parent_id) ?? { done: 0, total: 0 };
    current.total++;
    if (goal.completed_at) current.done++;
    progress.set(goal.parent_id, current);
  }
  return progress;
}
export const progressLabel = ({ done, total }: ChildProgress) => `${done}/${total}`;
export const progressDescription = ({ done, total }: ChildProgress) => `子ゴール ${total} 件のうち ${done} 件完了`;

/** メンバー一覧から表示名を引く。いない（抜けた）人は「抜けた人」、誰でもなければ null。 */
export function memberName(members: TeamMember[], userId: string | null): string | null {
  if (!userId) return null;
  return members.find((member) => member.user_id === userId)?.display_name ?? '抜けた人';
}

/** 木の材料から、新しく直された順に数件を選ぶ。直した人の名前はメンバー一覧から引く。 */
export function recentGoals(goals: GoalSummary[], members: TeamMember[], limit = 5) {
  return [...goals]
    .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at) || a.id.localeCompare(b.id))
    .slice(0, limit)
    .map((goal) => ({ goal, by: memberName(members, goal.updated_by_user_id) }));
}

export interface AssigneeOption { value: string; label: string; disabled?: boolean }

/** 担当の選択肢。「なし」＋今のメンバー。今の担当が抜けた人なら、その印も残す（選び直しはできない）。 */
export function assigneeOptions(members: TeamMember[], current: string | null): AssigneeOption[] {
  const options: AssigneeOption[] = [{ value: '', label: 'なし' }, ...members.map((member) => ({ value: member.user_id, label: member.display_name }))];
  if (current && !members.some((member) => member.user_id === current)) options.push({ value: current, label: '抜けた人', disabled: true });
  return options;
}

export type InvitationStateKind = 'unused' | 'used' | 'expired' | 'revoked';

/** 招待の状態。期限ちょうどで切れる（サーバーと同じ）。取り消せるのは未使用で期限内の物だけ。 */
export function invitationState(invitation: TeamInvitation, now: Date): { kind: InvitationStateKind; label: string; revocable: boolean } {
  if (invitation.used_at) return { kind: 'used', label: `使用済み（${invitation.used_by_name ?? '抜けた人'}）`, revocable: false };
  if (invitation.revoked_at) return { kind: 'revoked', label: '取り消し', revocable: false };
  if (Date.parse(invitation.expires_at) <= now.getTime()) return { kind: 'expired', label: '期限切れ', revocable: false };
  return { kind: 'unused', label: '未使用', revocable: true };
}

/** 端末の時刻で「YYYY-MM-DD HH:MM」。 */
export function dateTimeLabel(value: string): string {
  const date = new Date(value);
  return `${localDate(date)} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export const invitationPeekText = (peek: InvitationPeek) =>
  `『${peek.team.name}』に招待されています（${roleLabels[peek.role]}・期限 ${dateTimeLabel(peek.expires_at)}）`;
export const invalidInvitationText = 'この招待リンクは使えません（使用済み・期限切れ・取り消し済みのどれか）';

/** グループの名前と表示名は、前後の空白を除いて1〜64文字（サーバーと同じく符号位置で数える）。 */
export function validTeamText(value: string): boolean {
  const length = [...value.trim()].length;
  return length >= 1 && length <= 64;
}

/** チャットに未読があるか。一覧を読んだときの番号で決める（自動では読み直さない）。 */
export const hasUnread = (team: Pick<TeamListItem, 'last_message_seq' | 'last_read_seq'>) => team.last_message_seq > team.last_read_seq;

/** 読んだ発言に新しく読んだ分を足す。番号で並べ、同じ番号は新しい方（消した印など）に置き換える。 */
export function mergeMessages<T extends { seq: number }>(current: T[], incoming: T[]): T[] {
  const bySeq = new Map(current.map((m) => [m.seq, m]));
  for (const m of incoming) bySeq.set(m.seq, m);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** 発言の時刻。今日なら時刻だけ、それ以外は月日と時刻（日本時間の画面の時計で）。 */
export function messageTime(iso: string, now = new Date()): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
  return localDate(at) === localDate(now) ? time : `${at.getMonth() + 1}/${at.getDate()} ${time}`;
}

/** 議事録の本文の行から、ゴールにする候補を取り出す（「- 」「* 」「- [ ] 」「1. 」で始まる行。見出しは除く）。 */
export function actionCandidates(body: string): string[] {
  return body.split(/\r?\n/).map((line) => /^\s*(?:[-*]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)(.+)$/.exec(line)?.[1]?.trim() ?? '')
    .filter((text) => text.length > 0).map((text) => [...text].slice(0, 128).join(''));
}
