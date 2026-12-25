import type { AdminGoal, AdminPage, AdminRequest, AdminUser, AdminViewLog } from '../shared/admin';
import type { SigningDraft, OfferSummary } from '../shared/request-signing';
import type { PushDevice, PushInbox, PushStatus } from '../shared/push';
import type { AuthConfig, AuthResponse } from '../shared/auth';
import type { PasskeyAssertion, PasskeyLoginOptions, PasskeyRegistration, PasskeyRegistrationOptions, PasskeyView } from '../shared/passkey';
import { normalizeAuthConfig, restrictedConfig } from './signup-view';
import type { Goal, GoalSummary, GoalPatch, GoalComment } from '../shared/goals';
import type { TodayTodo } from '../shared/today';
import { tutorialSteps } from '../shared/tutorial';
import type { ConnectStatus } from '../shared/connect-goal';
import type { ReceiverManifest } from '../shared/connect-instructions';
import type { ApiKey, CreatedApiKey } from '../shared/keys';
import type { Machine, CreatedMachine, ClaudeRequest, ClaudeRequestView, OpenRequestBoard, RequestEffort, RequestModel } from '../shared/claude-requests';
import type { CreatedTeamInvitation, InvitationPeek, InvitationRole, TeamComment, TeamGoal, TeamGoalPatch, TeamInvitation, TeamListItem, TeamMember, TeamRole,
  TeamMessage, TeamMessagePage, TeamMinutes, TeamMinutesPage, TeamMinutesPatch, TranscribeResult } from '../shared/teams';

export class ApiError extends Error {
  /** data は失敗の返事の中身（議事録の 409 なら今の中身 minutes が入る）。 */
  constructor(message: string, public readonly status: number, public readonly data: unknown = null) { super(message); }
}

async function goalRequest<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal, headers?: Record<string, string>): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/${path}`, {
      method, credentials: 'same-origin', cache: 'no-store',
      ...(signal ? { signal } : {}),
      ...(headers ? { headers } : {}),
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }),
    });
  } catch { throw new ApiError('通信できませんでした。接続を確認して、もう一度お試しください。', 0); }
  if (response.status === 204) return undefined as T;
  const data = await response.json().catch(() => null) as { error?: string } | null;
  if (!response.ok) throw new ApiError(data?.error ?? '処理に失敗しました。もう一度お試しください。', response.status, data);
  if (!data) throw new ApiError('データを読み取れませんでした。もう一度お試しください。', response.status);
  return data as T;
}

export const termsNoticeApi = {
  get: () => goalRequest<{ show: boolean; version: string }>('terms-notice'),
  consent: (version: string) => goalRequest<{ consented_at: string }>('terms-notice', 'POST', { version }),
};

export const tutorialApi = {
  /** どこまで見たか。1〜5＝次に出す画面・0＝見終わったか飛ばした。 */
  save: (step: number) => goalRequest<void>('tutorial', 'POST', { step }),
};

type AdminUnlock = { token: string; expires_at: string };
const adminRead = <T>(path: string, token: string) =>
  goalRequest<T>('admin/' + path, 'GET', undefined, undefined, { 'X-Admin-View': token });
export const adminApi = {
  status: () => goalRequest<{ admin: boolean }>('admin/status'),
  unlock: (password: string) => goalRequest<AdminUnlock>('admin/unlock', 'POST', { password }),
  options: () => goalRequest<PasskeyLoginOptions>('admin/unlock/options', 'POST', {}),
  passkey: (assertion: PasskeyAssertion) => goalRequest<AdminUnlock>('admin/unlock/passkey', 'POST', assertion),
  users: (token: string, offset: number) =>
    adminRead<{ terms_date: string; in_effect: boolean; page: AdminPage<AdminUser> }>(`users?offset=${offset}`, token),
  goals: (token: string, id: string, offset: number) =>
    adminRead<AdminPage<AdminGoal>>(`users/${encodeURIComponent(id)}/goals?offset=${offset}`, token),
  requests: (token: string, id: string, offset: number) =>
    adminRead<AdminPage<AdminRequest>>(`users/${encodeURIComponent(id)}/requests?offset=${offset}`, token),
  logs: (token: string) => adminRead<{ logs: AdminViewLog[] }>('logs', token),
};

export const updateApi = {
  status: (signal?: AbortSignal) => goalRequest<{ version: string; can_update: boolean }>('update/status', 'GET', undefined, signal),
  apply: (signal?: AbortSignal) => goalRequest<{ result: 'started' | 'already' }>('update/apply', 'POST', {}, signal),
};

const goalPath = (id: string) => `goals/${encodeURIComponent(id)}`;
const teamPath = (id: string) => `teams/${encodeURIComponent(id)}`;
const teamGoalPath = (teamId: string, goalId: string) => `${teamPath(teamId)}/goals/${encodeURIComponent(goalId)}`;
/** グループのゴールの依頼はグループの窓口から。返事・取り消しは個人と同じ窓口。 */
const requestsPath = (goalId: string, teamId?: string | null) => `${teamId ? teamGoalPath(teamId, goalId) : goalPath(goalId)}/claude-requests`;
export const machineApi = {
  list: () => goalRequest<{ machines: Machine[] }>('machines'),
  create: (name: string) => goalRequest<CreatedMachine>('machines', 'POST', { name }),
  pause: (id: string, paused: boolean) => goalRequest<void>(`machines/${encodeURIComponent(id)}`, 'PATCH', { paused }),
  revoke: (id: string) => goalRequest<void>(`machines/${encodeURIComponent(id)}`, 'DELETE'),
};
export const pushApi = {
  registerDevice: (token: string) => goalRequest<{ device: PushDevice }>('push/devices', 'POST', { platform: 'android', token }),
  removeDevice: (token: string) => goalRequest<void>('push/devices/remove', 'POST', { token }),
  inbox: () => goalRequest<PushInbox>('push/inbox?limit=30'),
  seen: (body: { seqs?: number[]; request_id?: string }) => goalRequest<{ marked: number }>('push/seen', 'POST', body),
  status: () => goalRequest<PushStatus>('push/status'),
  // POST は本文（JSON）が無いとサーバーが 415 で断るので、空の {} を送る（cancel と同じ）。
  test: () => goalRequest<{ sent: number; failed: number; reason?: string }>('push/test', 'POST', {}),
};

export const signingApi = {
  get: () => goalRequest<{ required: boolean }>('signing'),
  set: (required: boolean) => goalRequest<{ required: boolean }>('signing', 'PUT', { required }),
  drafts: () => goalRequest<{ drafts: SigningDraft[] }>('signing/drafts'),
  sign: (id: string, body: unknown) => goalRequest<{ fingerprint: string }>(`claude-requests/${encodeURIComponent(id)}/signature`, 'POST', body),
  offers: () => goalRequest<{ offers: OfferSummary[] }>('signer-offers'),
  offer: (body: unknown) => goalRequest<{ offer: OfferSummary }>('signer-offers', 'POST', body),
  remove: (id: string) => goalRequest<void>(`signer-offers/${encodeURIComponent(id)}`, 'DELETE'),
};
export const passkeyApi = {
  list: () => goalRequest<{ rp_id: string; passkeys: PasskeyView[] }>('passkeys'),
  options: (password: string) => goalRequest<PasskeyRegistrationOptions>('passkeys/options', 'POST', { password }),
  add: (body: PasskeyRegistration) => goalRequest<{ passkey: PasskeyView }>('passkeys', 'POST', body),
  remove: (id: string) => goalRequest<void>(`passkeys/${encodeURIComponent(id)}`, 'DELETE'),
  loginOptions: () => goalRequest<PasskeyLoginOptions>('auth/passkey/options', 'POST', {}),
};
export const accountApi = {
  info: () => goalRequest<import('../shared/account').AccountDeletionInfo>('account/deletion'),
  remove: (password: string, confirm: string) => goalRequest<void>('account/delete', 'POST', { password, confirm }),
};
export const passwordApi = {
  recoveryStatus: () => goalRequest<{ created_at: string | null }>('auth/password/recovery-code'),
  createRecoveryCode: (password: string) => goalRequest<{ code: string; created_at: string }>('auth/password/recovery-code', 'POST', { password }),
  reset: (code: string, password: string) => goalRequest<AuthResponse>('auth/password/reset', 'POST', { code, password }),
  resetOptions: () => goalRequest<PasskeyLoginOptions>('auth/password/reset-passkey/options', 'POST', {}),
  resetPasskey: (assertion: PasskeyAssertion, password: string) => goalRequest<AuthResponse>('auth/password/reset-passkey', 'POST', { ...assertion, password }),
  change: (current: string, password: string) => goalRequest<{ changed: true }>('auth/password', 'POST', { current, password }),
};
export const claudeApi = {
  open: () => goalRequest<OpenRequestBoard>('claude-requests/open'),
  close: (id: string) => goalRequest<void>(`claude-requests/${encodeURIComponent(id)}/close`, 'POST', {}),
  list: (goalId: string, teamId?: string | null) => goalRequest<{ requests: ClaudeRequestView[] }>(requestsPath(goalId, teamId)),
  create: (goalId: string, machine_id: string, text: string, model: RequestModel, teamId?: string | null, effort?: RequestEffort | null, box = false) => goalRequest<{ request: ClaudeRequest }>(requestsPath(goalId, teamId), 'POST',
    { machine_id, text, model, ...(effort ? { effort } : {}), ...(box ? { box } : {}) }),
  reply: (id: string, text: string) => goalRequest<{ request: ClaudeRequest }>(`claude-requests/${encodeURIComponent(id)}/reply`, 'POST', { text }),
  cancel: (id: string) => goalRequest<void>(`claude-requests/${encodeURIComponent(id)}/cancel`, 'POST', {}),
};
export const connectApi = {
  /** 「PCとつなぐ」ゴールを用意する（何度呼んでも同じ結果）。recreate は AI の口の画面のボタン。 */
  offer: (recreate = false) => goalRequest<{ goal_id: string | null; created: boolean }>('connect-goal', 'POST', recreate ? { recreate: true } : {}),
  status: () => goalRequest<ConnectStatus>('connect-goal/status'),
  retest: () => goalRequest<{ test: { id: string; status: string; error: string | null } }>('connect-goal/retest', 'POST', {}),
  /**
   * つなぐ鍵（xbc_）を作る。作ったときだけ返る。前の鍵は使えなくなる。
   * goal_id は「PCとつなぐ」ゴール（つながったらそのゴールに知らせとテストが入る）。省くと、ゴールにつながない鍵
   * （「AI の口」の「パソコンを足す」で 2 台目からを足すとき）。
   */
  issueCode: (goal_id?: string) => goalRequest<{ code: string; expires_at: string }>('machine-connect-codes', 'POST', goal_id ? { goal_id } : {}),
  /** 受け取り役の配布の目録。まだ無ければ null（404）。 */
  async receiver(): Promise<ReceiverManifest | null> {
    let response: Response;
    try { response = await fetch('/downloads/receiver.json', { cache: 'no-store', credentials: 'same-origin' }); }
    catch { throw new ApiError('通信できませんでした。接続を確認して、もう一度お試しください。', 0); }
    if (response.status === 404) return null;
    const data = await response.json().catch(() => null) as ReceiverManifest | null;
    if (!response.ok || !data || typeof data.version !== 'string' || typeof data.files !== 'object' || !data.files) return null;
    return data;
  },
};
export const keyApi = {
  list: () => goalRequest<{ keys: ApiKey[] }>('keys'),
  create: (name: string, options: { can_request: boolean; expires_days: number | null }) =>
    goalRequest<CreatedApiKey>('keys', 'POST', { name, ...options }),
  revoke: (id: string) => goalRequest<void>(`keys/${encodeURIComponent(id)}`, 'DELETE'),
};
export const todayApi = {
  list: () => goalRequest<{ todos: TodayTodo[] }>('today'),
  add: (goal_id: string) => goalRequest<{ todo: TodayTodo }>('today', 'POST', { goal_id }),
  remove: (goalId: string) => goalRequest<void>(`today/${encodeURIComponent(goalId)}`, 'DELETE'),
  move: (goal_id: string, index: number) => goalRequest<{ todos: TodayTodo[] }>('today/move', 'POST', { goal_id, index }),
};

export const goalApi = {
  list: () => goalRequest<{ goals: GoalSummary[] }>('goals'),
  get: (id: string) => goalRequest<{ goal: Goal }>(goalPath(id)),
  create: (parent_id: string | null, title: string) => goalRequest<{ goal: Goal }>('goals', 'POST', { parent_id, title }),
  patch: (id: string, patch: GoalPatch) => goalRequest<{ goal: Goal }>(goalPath(id), 'PATCH', patch),
  move: (id: string, parent_id: string | null, index: number) => goalRequest<{ goal: Goal }>(`${goalPath(id)}/move`, 'POST', { parent_id, index }),
  remove: (id: string) => goalRequest<void>(goalPath(id), 'DELETE'),
  comments: (id: string) => goalRequest<{ comments: GoalComment[] }>(`${goalPath(id)}/comments`),
  comment: (id: string, text: string) => goalRequest<{ comment: GoalComment }>(`${goalPath(id)}/comments`, 'POST', { text }),
  removeComment: (id: string) => goalRequest<void>(`comments/${encodeURIComponent(id)}`, 'DELETE'),
  /** 自分の個人のゴールを、子孫ごとグループへ移す。戻す窓口は無い。 */
  moveToTeam: (id: string, team_id: string, parent_id: string | null) => goalRequest<{ goal: TeamGoal }>(`${goalPath(id)}/move-to-team`, 'POST', { team_id, parent_id }),
};

export const teamApi = {
  list: () => goalRequest<{ teams: TeamListItem[] }>('teams'),
  create: (name: string, display_name: string) => goalRequest<{ team: TeamListItem }>('teams', 'POST', { name, display_name }),
  rename: (id: string, name: string) => goalRequest<{ team: TeamListItem }>(teamPath(id), 'PATCH', { name }),
  remove: (id: string) => goalRequest<void>(teamPath(id), 'DELETE'),
  members: (id: string) => goalRequest<{ members: TeamMember[] }>(`${teamPath(id)}/members`),
  setRole: (id: string, userId: string, role: TeamRole) => goalRequest<{ member: TeamMember }>(`${teamPath(id)}/members/${encodeURIComponent(userId)}`, 'PATCH', { role }),
  removeMember: (id: string, userId: string) => goalRequest<void>(`${teamPath(id)}/members/${encodeURIComponent(userId)}`, 'DELETE'),
  setMyName: (id: string, display_name: string) => goalRequest<{ member: TeamMember }>(`${teamPath(id)}/me`, 'PATCH', { display_name }),
  invitations: (id: string) => goalRequest<{ invitations: TeamInvitation[] }>(`${teamPath(id)}/invitations`),
  invite: (id: string, role: InvitationRole) => goalRequest<CreatedTeamInvitation>(`${teamPath(id)}/invitations`, 'POST', { role }),
  revokeInvitation: (id: string, invitationId: string) => goalRequest<void>(`${teamPath(id)}/invitations/${encodeURIComponent(invitationId)}`, 'DELETE'),
  goals: (id: string) => goalRequest<{ goals: GoalSummary[] }>(`${teamPath(id)}/goals`),
  goal: (id: string, goalId: string) => goalRequest<{ goal: TeamGoal }>(teamGoalPath(id, goalId)),
  createGoal: (id: string, parent_id: string | null, title: string) => goalRequest<{ goal: TeamGoal }>(`${teamPath(id)}/goals`, 'POST', { parent_id, title }),
  patchGoal: (id: string, goalId: string, patch: TeamGoalPatch) => goalRequest<{ goal: TeamGoal }>(teamGoalPath(id, goalId), 'PATCH', patch),
  moveGoal: (id: string, goalId: string, parent_id: string | null, index: number) => goalRequest<{ goal: TeamGoal }>(`${teamGoalPath(id, goalId)}/move`, 'POST', { parent_id, index }),
  removeGoal: (id: string, goalId: string) => goalRequest<void>(teamGoalPath(id, goalId), 'DELETE'),
  comments: (id: string, goalId: string) => goalRequest<{ comments: TeamComment[] }>(`${teamGoalPath(id, goalId)}/comments`),
  comment: (id: string, goalId: string, text: string) => goalRequest<{ comment: TeamComment }>(`${teamGoalPath(id, goalId)}/comments`, 'POST', { text }),
  removeComment: (id: string, commentId: string) => goalRequest<void>(`${teamPath(id)}/comments/${encodeURIComponent(commentId)}`, 'DELETE'),
  /** after を渡すとそれより新しい分、before を渡すとそれより前の分、どちらも無ければ最新の分。 */
  messages: (id: string, query: { after?: number; before?: number } = {}) => goalRequest<TeamMessagePage>(`${teamPath(id)}/messages${
    query.after !== undefined ? `?after=${query.after}` : query.before !== undefined ? `?before=${query.before}` : ''}`),
  sendMessage: (id: string, text: string) => goalRequest<{ message: TeamMessage }>(`${teamPath(id)}/messages`, 'POST', { text }),
  removeMessage: (id: string, messageId: string) => goalRequest<void>(`${teamPath(id)}/messages/${encodeURIComponent(messageId)}`, 'DELETE'),
  markRead: (id: string, seq: number) => goalRequest<void>(`${teamPath(id)}/messages/read`, 'PUT', { seq }),
  minutesList: (id: string, before?: { held_on: string; id: string }) => goalRequest<TeamMinutesPage>(`${teamPath(id)}/minutes${
    before ? `?before_held_on=${encodeURIComponent(before.held_on)}&before_id=${encodeURIComponent(before.id)}` : ''}`),
  minutes: (id: string, minutesId: string) => goalRequest<{ minutes: TeamMinutes }>(`${teamPath(id)}/minutes/${encodeURIComponent(minutesId)}`),
  createMinutes: (id: string, fields: TeamMinutesPatch & { title: string; held_on: string }) => goalRequest<{ minutes: TeamMinutes }>(`${teamPath(id)}/minutes`, 'POST', fields),
  /** version は読んだときの版。違えば 409（ApiError.data.minutes に今の中身）。 */
  patchMinutes: (id: string, minutesId: string, version: number, fields: TeamMinutesPatch) =>
    goalRequest<{ minutes: TeamMinutes }>(`${teamPath(id)}/minutes/${encodeURIComponent(minutesId)}`, 'PATCH', { ...fields, version }),
  removeMinutes: (id: string, minutesId: string) => goalRequest<void>(`${teamPath(id)}/minutes/${encodeURIComponent(minutesId)}`, 'DELETE'),
  transcribe: (id: string, minutesId: string, audio: string) =>
    goalRequest<TranscribeResult>(`${teamPath(id)}/minutes/${encodeURIComponent(minutesId)}/transcribe`, 'POST', { audio }),
};
export const invitationApi = {
  /** ログインしていなくても読める。無効な招待は404。 */
  peek: (token: string) => goalRequest<InvitationPeek>('invitations/peek', 'POST', { token }),
  accept: (token: string, display_name: string) => goalRequest<{ team: TeamListItem }>('invitations/accept', 'POST', { token, display_name }),
};

/** 招待付きの登録だけ invite と display_name を足す（ALLOWED_EMAILS に無いメールでも登録できる）。 */
type Credentials = { email: string; password: string; invite?: string; display_name?: string; accept_terms?: true; terms_version?: string; turnstile_token?: string };

/** ログイン前に登録の設定を読む。読めなければ restricted＝今までの画面。 */
export async function authConfigApi(signal?: AbortSignal): Promise<AuthConfig> {
  try {
    const response = await fetch('/api/auth/config', { credentials: 'same-origin', cache: 'no-store', ...(signal ? { signal } : {}) });
    if (!response.ok) return restrictedConfig;
    return normalizeAuthConfig(await response.json().catch(() => null));
  } catch { return restrictedConfig; }
}

export async function authRequest(action: 'me' | 'login' | 'register' | 'logout' | 'passkey', credentials?: Credentials | PasskeyAssertion): Promise<AuthResponse | null> {
  let response: Response;
  try {
    response = await fetch(`/api/auth/${action}`, {
      method: action === 'me' ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store',
      ...(action === 'me' ? {} : {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials ?? {}),
      }),
    });
  } catch {
    throw new ApiError('通信できませんでした。接続を確認して、もう一度お試しください。', 0);
  }
  if (response.status === 204) return null;
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message = data && typeof data === 'object' && 'error' in data && typeof data.error === 'string'
      ? data.error : '処理に失敗しました。もう一度お試しください。';
    throw new ApiError(message, response.status);
  }
  if (!data || typeof data !== 'object' || !('user' in data) || !data.user || typeof data.user !== 'object'
    || !('id' in data.user) || typeof data.user.id !== 'string'
    || !('email' in data.user) || typeof data.user.email !== 'string') {
    throw new ApiError('ログイン情報を確認できませんでした。もう一度お試しください。', response.status);
  }
  // trusted が無い（古いサーバー）ときは true＝今までどおり全員が持ち主向けの機能を使える。
  const trusted = 'trusted' in data.user ? data.user.trusted !== false : true;
  // 「PCとつなぐ」の印が無い（古いサーバー）ときは、用意済みとみなして呼ばない。
  const connect_goal_id = 'connect_goal_id' in data.user && typeof data.user.connect_goal_id === 'string' ? data.user.connect_goal_id : null;
  const connect_goal_offered = 'connect_goal_offered' in data.user ? data.user.connect_goal_offered === true : true;
  // チュートリアルの印が無い（古いサーバー）ときは、前から登録している人と同じ扱いにする。
  const step = 'tutorial_step' in data.user ? data.user.tutorial_step : null;
  const tutorial_step = typeof step === 'number' && Number.isInteger(step) && step >= 0 && step <= tutorialSteps ? step : null;
  return { user: { id: data.user.id, email: data.user.email, trusted, connect_goal_id, connect_goal_offered, tutorial_step } };
}
