import type { AdminGoal, AdminRequest, AdminUser, AdminViewLog } from '../../shared/admin';
import type { PublicUser } from '../../shared/auth';
import type { PasswordHash } from '../password';
import type { GrokQuestion } from '../../shared/grok';
import type { PushDeliveryStatus, PushDevice, PushInbox, PushInboxEvent, PushPlatform, PushStatus } from '../../shared/push';
import type { ApiKey } from '../../shared/keys';
import type { SignedRequest, SignerOffer, SigningDraft } from '../../shared/request-signing';
import type { Machine, ClaudeRequest, ClaudeRequestView, FinishRequest, OpenRequestBoard, OpenRequest, SigningRequest, RequestAuthor, RequestEventPage } from '../../shared/claude-requests';
import type { TodayTodo } from '../../shared/today';
import type { Goal, GoalSummary, GoalUpdate, GoalComment, GoalBodyVersion } from '../../shared/goals';
import type { InvitationRole, TeamComment, TeamGoal, TeamGoalUpdate, TeamInvitation, TeamListItem, TeamMember, TeamRole } from '../../shared/teams';

export interface UserRecord extends PublicUser {
  signing_required?: 0 | 1;
  password_hash: string;
  password_salt: string;
  password_iterations: number;
  created_at: string;
  /** 登録の回線の印（生の IP ではない）。回線が分からないとき・古い行は null。 */
  signup_ip_hash?: string | null;
  /** 利用規約に同意した時刻。登録を開いたサーバーで同意したときだけ入る。 */
  terms_accepted_at?: string | null;
  /** 「PCとつなぐ」ゴールの ID と、用意した時刻（空ならまだ用意していない）。古い行・メモリ版では無いことがある。 */
  connect_goal_id?: string | null;
  connect_goal_offered_at?: string | null;
  /** 使い方のチュートリアル。1〜5＝次に出す画面・0＝見終わったか飛ばした・無いか null＝前から登録している人。 */
  tutorial_step?: number | null;
}

export interface SessionRecord {
  /** 生のセッショントークンではなく SHA-256 の16進表現。 */
  id: string;
  user_id: string;
  created_at: string;
  expires_at: string;
}

/**
 * 登録の上限。0 はその上限を使わない。ipHash が null（回線が分からない）なら回線の上限は見ない。
 * dailySince・hourlySince は、それぞれ「直近 24 時間」「直近 1 時間」の始まりの時刻。
 */
export interface SignupLimits {
  total: number;
  daily: number;
  dailySince: string;
  hourly: number;
  hourlySince: string;
  ipHash: string | null;
}

export type RecoveryCodeRecord = { user_id: string; code_hash: string; created_at: string } & (
  { kind: 'self'; expires_at: null } | { kind: 'owner'; expires_at: string }
);

export interface UserStore {
  deletionInfo(id: string): Promise<import('../../shared/account').AccountDeletionInfo>;
  deleteAccount(id: string, passwordHash: string, now: string): Promise<'deleted' | 'blocked' | 'conflict'>;
  recoveryCreatedAt(userId: string): Promise<string | null>;
  /** 読んだあとでパスワードが変わっていたら、コードを作らず false。 */
  saveRecoveryCode(readHash: string, code: RecoveryCodeRecord): Promise<boolean>;
  findByRecoveryCode(codeHash: string, now: string): Promise<UserRecord | null>;
  findByEmail(email: string): Promise<UserRecord | null>;
  findById(id: string): Promise<UserRecord | null>;
  /**
   * 同時登録も含め、同じメールが存在するときは false。
   * limits を渡すと、上限の確かめと追加を 1 つの書き込みで行い、上限に達していれば作らず false（理由は呼び出し側が数えて決める）。
   */
  create(user: UserRecord, limits?: SignupLimits | null): Promise<boolean>;
  /** 読んだときのハッシュが一致し、指定したコードがあればそれも有効なときだけ、
   * パスワードと全ログインの入れ替え、本人用と持ち主用の復旧コードの削除を一度に行う。 */
  changePassword(readHash: string, next: PasswordHash, session: SessionRecord, code?: { codeHash: string; now: string }): Promise<boolean>;
  /** 登録済みの全員の数。 */
  countAll(): Promise<number>;
  /** iso 以降（iso を含む）に作られた人の数。 */
  countCreatedSince(iso: string): Promise<number>;
  /** 同じ回線の印で、iso 以降に作られた人の数。 */
  countCreatedSinceByIp(ipHash: string, iso: string): Promise<number>;
  /**
   * 「PCとつなぐ」ゴールを用意する（1 回の書き込み・同時に呼んでも 1 件）。
   * offer: 用意した時刻が空のときだけ。ゴールを足せたら created、上限で足せなければ時刻だけ記録して limited、すでに用意していれば exists。
   * recreate: 今のゴールが無い（消した）ときだけ新しく作り、付け替える。上限なら limited（何も変えない）、今のゴールがあれば exists。
   */
  offerConnectGoal(goal: Goal, goalLimit: number, mode: 'offer' | 'recreate'): Promise<'created' | 'limited' | 'exists'>;
  /** 途中（1〜5）の人だけ書き換える。終わった印（0）と前からの人（null）は、遅れて届いた途中の番号でも戻らない。 */
  saveTutorialStep(userId: string, step: number): Promise<void>;
}

export interface SessionStore {
  findById(id: string): Promise<SessionRecord | null>;
  /** readHash を渡すと、その人のパスワードのハッシュが読んだときと同じときだけ足す（違えば false）。 */
  create(session: SessionRecord, readHash?: string): Promise<boolean>;
  delete(id: string): Promise<void>;
}

export interface SigningStore {
  required(userId: string): Promise<boolean>;
  setRequired(userId: string, required: boolean): Promise<void>;
  addOffer(userId: string, offer: SignerOffer): Promise<void>;
  offers(userId: string, now: string): Promise<SignerOffer[]>;
  deleteOffer(userId: string, id: string): Promise<boolean>;
  drafts(userId: string): Promise<SigningDraft[]>;
  accept(request: ClaudeRequest, signed: SignedRequest, comment: GoalComment): Promise<boolean>;
}

export interface PasswordAttempt { who_hash: string; ip_hash: string; created_at: string }
export interface PasswordAttemptStore {
  /** 上限の確かめと記録を 1 つの書き込みで行う。記録できたら受け付けた順の番号、上限なら次に試せる時刻。 */
  reserve(attempt: PasswordAttempt): Promise<{ id: number } | { retryAt: string }>;
  /** パスワードが合っていたとき、同じ相手・同じ回線の、その番号までの記録を消す（あとから来た分は残す）。 */
  clear(attempt: PasswordAttempt, id: number): Promise<void>;
}

export interface PasskeyRecord {
  /** credential ID（base64url）。 */
  id: string; user_id: string; rp_id: string; name: string; alg: -7 | -257;
  /** SPKI の DER（base64url）。 */
  public_key: string;
  sign_count: number;
  /** 登録時の旗 BE（写しを作れる鍵なら 1）。 */
  backup_eligible: 0 | 1;
  created_at: string; last_used_at: string | null;
}
export interface PasskeyStore {
  /** 合言葉の署名に使う乱数。無ければ作る。 */
  secret(): Promise<string>;
  list(userId: string): Promise<PasskeyRecord[]>;
  find(id: string): Promise<PasskeyRecord | null>;
  /** 1 人 10 件まで（数えることと足すことは 1 つの書き込み）。 */
  add(passkey: PasskeyRecord): Promise<'created' | 'duplicate' | 'limit'>;
  remove(userId: string, id: string): Promise<boolean>;
  /** 読んだときと同じ鍵の行で、署名の回数が前より大きい（どちらも 0 ならそのまま）ときだけ、回数と最後に使った時刻を書いて true。 */
  use(read: PasskeyRecord, signCount: number, now: string): Promise<boolean>;
  /** 合言葉を使用済みにする。初めてのときだけ true。期限切れの行も消す。 */
  consumeChallenge(hash: string, expiresAt: string, now: string): Promise<boolean>;
}

export interface TermsStore {
  consentedAt(userId: string, version: string): Promise<string | null>;
  consent(userId: string, version: string, now: string, via: 'signup' | 'notice'): Promise<string>;
}
export type AdminUserRow = Omit<AdminUser, 'state'> & { consented_at: string | null };
export type AdminLogEntry = Pick<AdminViewLog, 'target_user_id' | 'what' | 'item_ids' | 'viewed_at'> & { admin_user_id: string };
export interface AdminViewStore {
  listUsers(options: { excludeId: string; version: string; activity: boolean; limit: number; offset: number }): Promise<AdminUserRow[]>;
  findUser(id: string, version: string): Promise<Pick<AdminUserRow, 'id' | 'email' | 'consented_at'> | null>;
  listGoals(userId: string, limit: number, offset: number): Promise<AdminGoal[]>;
  listRequests(userId: string, limit: number, offset: number): Promise<AdminRequest[]>;
  log(entry: AdminLogEntry): Promise<void>;
  listLogs(limit: number): Promise<AdminViewLog[]>;
}

export interface Stores {
  terms: TermsStore;
  adminViews: AdminViewStore;
  passkeys: PasskeyStore;
  passwordAttempts: PasswordAttemptStore;
  signing: SigningStore;
  pushes: PushStore;
  grokQuestions: GrokQuestionStore;
  lineNotifications: LineNotificationStore;
  machines: MachineStore;
  machineConnectCodes: MachineConnectCodeStore;
  claudeRequests: ClaudeRequestStore;
  requestEvents: RequestEventStore;
  apiKeys: ApiKeyStore;
  oauth: OAuthStore;
  users: UserStore;
  sessions: SessionStore;
  goals: GoalStore;
  goalComments: GoalCommentStore;
  todayTodos: TodayTodoStore;
  teams: TeamStore;
  teamGoals: TeamGoalStore;
  teamMessages: TeamMessageStore;
  teamMinutes: TeamMinutesStore;
}

export type FinishGrokQuestion = Pick<GrokQuestion, 'answer' | 'citations' | 'error' | 'posts_fetched' | 'cost_usd_ticks'>
  & { status: 'done' | 'failed' };
export interface GrokQuestionStore {
  /** 本人の日次件数の確認と追加を、ひとつの書き込みで行う。失敗した質問も数える。 */
  reserve(question: GrokQuestion, dayStart: string, dailyLimit: number): Promise<boolean>;
  finish(userId: string, id: string, data: FinishGrokQuestion, now: string): Promise<boolean>;
  find(userId: string, id: string): Promise<GrokQuestion | null>;
  listRecent(userId: string, limit: number): Promise<GrokQuestion[]>;
}

export type LineNotificationKind = 'handoff' | 'held' | 'limit_notice';
export type LineNotificationStatus = 'reserved' | 'sent' | 'failed' | 'skipped_limit';
export interface LineNotificationRecord {
  event_key: string;
  kind: LineNotificationKind;
  status: LineNotificationStatus;
  created_at: string;
}
export interface LineNotificationStore {
  find(eventKey: string): Promise<LineNotificationRecord | null>;
  /** Count the preceding hour and insert atomically; never accept notification text. */
  reserve(eventKey: string, kind: Exclude<LineNotificationKind, 'limit_notice'>, now: string):
    Promise<'reserved' | 'skipped_limit' | 'duplicate'>;
  /** Atomically reserve at most one notice in the preceding hour, including failed notices. */
  reserveLimitNotice(eventKey: string, now: string): Promise<boolean>;
  finish(eventKey: string, status: 'sent' | 'failed'): Promise<void>;
}

export interface MachineRecord extends Machine {
  user_id: string;
  key_hash: string;
  /** MCP でパソコンを足した AI の鍵の api_keys.id。それ以外は null か未設定。 */
  created_by_key_id?: string | null;
  /** 守りを入れたパソコンの公開鍵（n）。空なら守りなし。画面には出さない。 */
  guard_key?: string | null;
  /** 印を付けた・消したときに、本人が署名した時刻。これより前の署名では変えられない。 */
  guard_at?: string | null;
}
/**
 * 受け取り役が取り出し・「生きている」知らせのたびに送る、今動かしている件数と同時に動かす上限（段 2）。
 * box は箱の依頼、vouch は照合OKを受け付けているか（無ければ受け付けていない）。
 * null は送ってこない古い受け取り役（件数・上限を書き換えず、先取りの期限も付けない＝今までどおり）。
 */
export type MachineLoad = { running: number; capacity: number; box?: boolean; vouch?: boolean } | null;
export interface MachineStore {
  listActive(userId: string): Promise<Machine[]>;
  find(userId: string, id: string): Promise<MachineRecord | null>;
  findActiveByHash(hash: string): Promise<MachineRecord | null>;
  create(machine: MachineRecord, limit?: number): Promise<boolean>;
  /** 最後に見に来た時刻と、箱の依頼を受け付けているかを書く（送ってこなければ 0）。load があれば今動かしている件数と上限も書く。 */
  touch(id: string, now: string, load?: MachineLoad): Promise<void>;
  /** 守りの公開鍵を覚え、今覚えている物を返す。もうあれば変えない（変えられるのは releaseGuard のあとだけ）。呼ぶ側が署名を確かめる。 */
  keepGuard(id: string, key: string, at: string): Promise<string | null>;
  /** 守りの公開鍵を消す。呼ぶ側が、その鍵の署名を確かめてから呼ぶ。 */
  releaseGuard(id: string, key: string, at: string): Promise<void>;
  /** 守りを入れたパソコンがあるか（外した物も数える）。 */
  hasGuard(userId: string): Promise<boolean>;
  pause(userId: string, id: string, paused: 0 | 1): Promise<boolean>;
  /** 外すと、そのパソコンの id を持つ同じ人の AI の鍵も使えなくする。返すのはパソコンを外せたか。 */
  revoke(userId: string, id: string, now: string): Promise<boolean>;
}
/** パソコンをつなぐ鍵（xbc_）。短い時間だけ・1 回だけ使える。元の文字列は持たない。 */
export interface MachineConnectCodeRecord {
  id: string; user_id: string; token_hash: string; goal_id: string | null; created_at: string; expires_at: string;
}
export interface MachineConnectCodeStore {
  /** その人のまだ使える鍵を全部取り消してから、新しい 1 本を入れる（1 回の batch。生きている鍵は 1 人 1 本）。 */
  issue(code: MachineConnectCodeRecord, now: string): Promise<void>;
  ownerEmail(tokenHash: string, now: string): Promise<string | null>;
  /**
   * 使える鍵なら、パソコンの追加と鍵の消費を 1 回で行う。使えなければ invalid、同じ名前があれば duplicate、台数の上限なら limited（鍵は消費しない）。
   * machine.user_id は鍵の持ち主で決まるので、渡した値は使わない。
   */
  redeem(tokenHash: string, machine: Omit<MachineRecord, 'user_id'>, now: string, limit?: number): Promise<'created' | 'invalid' | 'duplicate' | 'limited'>;
  /** このパソコンの鍵にゴールがあり、まだお知らせしていなければ、印を付けてゴール ID と鍵の行の ID を 1 回だけ返す。 */
  takeAnnouncement(machineId: string, now: string): Promise<{ goal_id: string; code_id: string } | null>;
  /** 鍵の行に、テストの依頼の ID を書く（付け替えもこれ）。 */
  setTestRequest(codeId: string, requestId: string): Promise<void>;
  /** 依頼の ID が、どれかの鍵のテストの依頼なら、その持ち主とゴール。索引つきの 1 回の読み。 */
  findByTestRequest(requestId: string): Promise<{ user_id: string; goal_id: string } | null>;
  /**
   * そのゴールに結んだ鍵の状況。code は未使用・期限内・取り消していない最新の 1 本。
   * machine は使われた鍵のうち最後にパソコンが作られた物（外したパソコンなら null）。鍵の文字は返さない。
   */
  statusForGoal(userId: string, goalId: string, now: string): Promise<ConnectStatusRow>;
}
export interface ConnectStatusRow {
  code_expires_at: string | null;
  /** machine があるときだけ入る。code_id は retest で test_request_id を付け替えるため。 */
  machine: { id: string; name: string; last_seen_at: string | null; added_at: string; paused: 0 | 1 } | null;
  code_id: string | null;
  test_request_id: string | null;
}
/**
 * 依頼は頼んだ本人（user_id）にだけ見える。対象のゴールは、本人の個人のゴールか、
 * 本人がメンバーで削除していないグループのゴール（根までつながる物）。
 * 作る・返事・受け取る（claim）はグループなら書ける人以上、読む・取り消す・結果（finish）はメンバーなら誰でも。
 */
export interface ClaudeRequestStore {
  countCreatedSince(userId: string, since: string): Promise<number>;
  listBoard(userId: string): Promise<Omit<OpenRequestBoard, 'checked_at'>>;
  listVisible(userId: string, goalId?: string): Promise<ClaudeRequestView[]>;
  /** 段 6: まだ終わっていない（待ち・動いている）見える依頼を古い順に overviewRequestsMax 件まで。見回りの材料。 */
  listOpen(userId: string): Promise<OpenRequest[]>;
  /** 照合する AI に文を見せず、署名待ちの古い順に返す。 */
  listSigning(userId: string): Promise<SigningRequest[]>;
  findVisible(userId: string, id: string): Promise<ClaudeRequest | null>;
  create(request: ClaudeRequest, comment: GoalComment, quota?: { since: string; limit: number }): Promise<boolean>;
  /** by は返事を書いた人と口（pending_by・pending_via に残す。署名の画面が依頼した人と取り違えないため）。 */
  reply(userId: string, id: string, text: string, by: RequestAuthor, comment: GoalComment): Promise<boolean>;
  close(userId: string, id: string, comment: GoalComment): Promise<boolean>;
  cancel(userId: string, id: string, now: string): Promise<boolean>;
  /**
   * 待ちの依頼を 1 件、条件付きの 1 文で取り出す（2 台で同じ依頼を取らない）。名指しの依頼を先に、次に「どれでも」の依頼。
   * 「どれでも」の依頼は、自分が 1 件以上動かしていて、ほかに空いているパソコン（止めていない・3 分以内に見に来た・動かしている件数 0）が
   * あるときは取らない（空いている方に譲る）。箱の依頼は load.box のときだけ取り、譲る相手も箱を受け付けているパソコンだけ。取り出したら行き先を自分に固定し、load があれば先取りの期限を付け、件数を 1 足す。
   */
  claim(machine: MachineRecord, now: string, load?: MachineLoad): Promise<ClaudeRequest | null>;
  claimVouched(machine: MachineRecord, id: string, updatedAt: string, comment: GoalComment, now: string, load: MachineLoad): Promise<ClaudeRequest | null>;
  /** そのパソコンが動かしている依頼（ids）の先取りの期限を延ばし、stale の印を外す。延ばした件数を返す。 */
  heartbeat(machine: MachineRecord, ids: string[], now: string): Promise<number>;
  /** 結果と同じ書き込みで、知らせ箱にも 1 件（kind は data.status、本文は summary）入れる。結果を保存できたときだけ入る。 */
  finish(machine: MachineRecord, id: string, data: FinishRequest, comment: GoalComment, summary: string, brief?: string): Promise<boolean>;
}
export interface RequestEventQuery {
  /** この番号より新しい物だけを古い順に。null は指定なし。 */
  afterSeq: number | null;
  /** まだ読んでいない物だけ。 */
  unreadOnly: boolean;
  limit: number;
}
export interface PushClaim extends PushInboxEvent {
  id: number;
  user_id: string;
  purpose: 'event' | 'reminder';
  reminder_no: number;
  attempts: number;
  queued_at: string;
  seen_at: string | null;
  visible: boolean;
}
export type PushError = 'no_config' | 'oauth' | 'network' | 'timeout' | 'unregistered' | 'expired' | `http_${number}`;
export interface DeliveryResult {
  attempts: number;
  status: Exclude<PushDeliveryStatus, 'sending'>;
  now: string;
  nextAttemptAt?: string;
  error?: PushError;
}
export interface PushStore {
  /** 別の人がこの宛先で通知を受け取っているときは null。 */
  registerDevice(userId: string, platform: PushPlatform, token: string, now: string): Promise<PushDevice | null>;
  removeDevice(userId: string, token: string, now: string): Promise<void>;
  listDevices(userId: string): Promise<PushDevice[]>;
  /** 送る直前だけ宛先を取り出す。画面や MCP には渡さない。 */
  destinations(userId: string, createdBy?: string): Promise<{ id: string; token: string }[]>;
  sweepEvents(now: string): Promise<number>;
  scheduleReminders(now: string): Promise<number>;
  claimDue(now: string, limit: number): Promise<PushClaim[]>;
  finishDelivery(id: number, result: DeliveryResult): Promise<void>;
  touchDevice(id: string, now: string): Promise<void>;
  disableDevice(id: string, reason: 'unregistered' | 'removed', now: string): Promise<void>;
  markSeen(userId: string, selection: { seqs?: number[]; requestId?: string }, now: string): Promise<number>;
  listUnseen(userId: string, limit: number): Promise<PushInbox>;
  tickLease(now: string, seconds: number): Promise<boolean>;
  status(userId: string, now: string): Promise<Omit<PushStatus, 'configured'>>;
  usersWithDevices(): Promise<string[]>;
  eventPushStatus(userId: string, seqs: number[]): Promise<Map<number, PushDeliveryStatus>>;
}
/**
 * 知らせ箱。頼んだ本人（user_id）にだけ見える。読むときは依頼と同じ見え方（自分の個人のゴールか、
 * メンバーで消していないグループのゴール）で絞る。見えなくなった知らせも番号はたどるので、既読にすれば次から出ない。
 * 古い順（after_seq か unread_only のとき）に読む。どちらも無いときは新しい側から limit 件を古い順に並べて返す。
 */
export interface RequestEventStore {
  list(userId: string, query: RequestEventQuery): Promise<RequestEventPage>;
  /** up_to_seq 以下の、まだ読んでいない自分の知らせに読んだ印を付け、付けた件数を返す。 */
  markRead(userId: string, upToSeq: number, now: string): Promise<number>;
  /**
   * 動いている依頼のうち、先取りの期限が過ぎてまだ知らせていない物を、知らせ箱に stale として 1 件ずつ入れる（同じ書き込みで印を付ける）。
   * 状態は変えない（パソコンが眠っていただけで、あとで結果が届くことがあるため）。入れた件数を返す。
   * 知らせの文は「before + パソコン名 + after」。
   */
  notifyStale(userId: string, now: string, text: { before: string; after: string }): Promise<number>;
}

export interface ApiKeyRecord extends Omit<ApiKey, 'machine_id'> {
  /** つなぐときに自動で作った鍵だけ、そのパソコンの id。ほかは省くか null。 */
  machine_id?: string | null;
  user_id: string;
  key_hash: string;
  revoked_at: string | null;
}

export interface ApiKeyStore {
  listActive(userId: string): Promise<ApiKey[]>;
  findActiveByHash(hash: string): Promise<ApiKeyRecord | null>;
  /** machine_id 付きの鍵は、そのパソコンが同じ人の物で外されていないときだけ入る。 */
  create(key: ApiKeyRecord, limit?: number): Promise<boolean>;
  touch(id: string, now: string): Promise<void>;
  revoke(userId: string, id: string, now: string): Promise<boolean>;
}

export type OAuthAuthMethod = 'none' | 'client_secret_post' | 'client_secret_basic';
export interface OAuthClientRecord {
  id: string; client_name: string; redirect_uris: string[]; token_endpoint_auth_method: OAuthAuthMethod;
  /** client_secret の SHA-256 の16進。none なら null。 */
  secret_hash: string | null; registration_ip_hash: string | null; created_at: string;
}
export interface OAuthCodeRecord {
  /** 生のコードではなく SHA-256 の16進表現。 */
  code_hash: string; client_id: string; client_name: string; user_id: string; redirect_uri: string;
  can_request: 0 | 1;
  code_challenge: string; resource: string; created_at: string; expires_at: string; used_at: string | null;
  /** コードを使用済みにしたときに決める oauth_tokens.id と、最初に再使用を検出した時刻。 */
  grant_token_id: string | null; reused_at: string | null;
}
export interface OAuthTokenRecord {
  id: string; api_key_id: string; client_id: string;
  access_hash: string; access_expires_at: string; refresh_hash: string; refresh_expires_at: string;
  created_at: string; revoked_at: string | null;
}
export interface OAuthStore {
  /** 回線ごとの上限の確認と登録を一度に行う。上限なら登録せず false。 */
  createClient(client: OAuthClientRecord, limit: { hourly: number; hourlySince: string; countHashes: string[] }): Promise<boolean>;
  deleteUnusedClients(before: string, now: string): Promise<number>;
  findClient(id: string): Promise<OAuthClientRecord | null>;
  createCode(code: OAuthCodeRecord): Promise<void>;
  findCode(hash: string): Promise<OAuthCodeRecord | null>;
  /** 未使用で期限内のときだけ、使用時刻と発行予定のトークンの ID を一緒に記録して true。 */
  consumeCode(hash: string, now: string, tokenId: string): Promise<boolean>;
  /** コードの再使用を記録し、発行済みならその許可と API 鍵を止める。 */
  revokeReusedCode(codeHash: string, now: string): Promise<void>;
  /** API 鍵とトークンを一度に作る。コードの再使用が記録済みならどちらも作らず false。 */
  createGrant(key: ApiKeyRecord, token: OAuthTokenRecord, codeHash: string, limit?: number): Promise<boolean>;
  /** token が未取り消し・access が期限内・鍵が取り消されていないときだけ鍵を返す。 */
  findByAccessHash(hash: string, now: string): Promise<ApiKeyRecord | null>;
  /** refresh 側の同じ確かめ。 */
  findByRefreshHash(hash: string, now: string): Promise<OAuthTokenRecord | null>;
  /** 古い refresh_hash を元の期限まで記録し、同じ許可の鍵を一度だけ取り替える。 */
  rotate(id: string, oldRefreshHash: string, next: Pick<OAuthTokenRecord, 'access_hash' | 'access_expires_at' | 'refresh_hash' | 'refresh_expires_at'>, now: string): Promise<boolean>;
  /** 期限内の使い回しなら、その許可と API 鍵を止める。別のアプリからの要求は除く。 */
  revokeReusedRefresh(hash: string, now: string, clientId?: string): Promise<boolean>;
}

export interface TodayTodoStore {
  /** 登録有無のみ。呼び出し側でゴールの可視性を確認する。 */
  contains(userId: string, goalId: string): Promise<boolean>;
  /**
   * 見える行だけ。個人のゴールと、本人がメンバーで削除していないグループのゴール（グループの根につながる物）。
   * どちらも ToDo に入っている行から親だけをたどり、木全体は読まない。
   */
  listVisible(userId: string): Promise<TodayTodo[]>;
  add(userId: string, goalId: string, now: string): Promise<boolean>;
  remove(userId: string, goalId: string): Promise<boolean>;
  reorder(userId: string, orders: { goal_id: string; sort_order: number }[]): Promise<void>;
}

export interface GoalStore {
  listVisible(userId: string): Promise<GoalSummary[]>;
  searchVisible(userId: string, query: string, includeCompleted: boolean, limit: number): Promise<{ matches: GoalSummary[]; all: GoalSummary[] }>;
  findVisible(userId: string, id: string): Promise<Goal | null>;
  listAncestors(userId: string, id: string): Promise<GoalSummary[]>;
  /** findVisible で親の可視性を確認してから呼ぶ。 */
  listChildren(userId: string, parentId: string): Promise<GoalSummary[]>;
  /** findVisible で起点の可視性を確認してから呼ぶ。起点を深さ1とする。 */
  listSubtree(userId: string, id: string, includeCompleted: boolean, maxDepth: number): Promise<GoalSummary[]>;
  /**
   * limit が 1 以上なら、その人の数（countOwnedLive と同じ数え方）が limit 未満のときだけ作る。
   * 数えることと作ることは 1 つの書き込みで行う（同時に作っても超えない）。作れたら true。
   */
  create(goal: Goal, limit?: number): Promise<boolean>;
  /**
   * その人が作った、画面から見えるゴールの数（個人もグループも含む）。完了した物も数える。
   * 数えないのは、消した物・消した親の下にあって根までつながらない物・消したグループの物。
   */
  countOwnedLive(userId: string): Promise<number>;
  update(userId: string, id: string, patch: GoalUpdate, now: string, source?: string): Promise<void>;
  move(userId: string, id: string, parentId: string | null, orders: { id: string; sort_order: number }[], now: string): Promise<void>;
  softDelete(userId: string, id: string, now: string): Promise<void>;
  listBodyVersions(goalId: string): Promise<GoalBodyVersion[]>;
}

export interface GoalCommentStore {
  list(goalId: string): Promise<GoalComment[]>;
  find(id: string): Promise<GoalComment | null>;
  create(comment: GoalComment): Promise<void>;
  softDelete(userId: string, id: string, now: string): Promise<void>;
}

export interface TeamRecord { id: string; name: string; created_by: string; created_at: string; deleted_at: string | null }
export interface TeamMemberRecord {
  team_id: string; user_id: string; role: TeamRole; display_name: string; joined_at: string; invitation_id: string | null;
}
/** 削除していないグループの、1人分の所属。 */
export interface TeamMembership extends TeamMemberRecord {
  team_name: string; team_created_at: string;
  /** チャット。グループの最後の発言の番号と、本人が読んだ所の番号。 */
  team_last_message_seq: number; last_read_seq: number;
}
export interface TeamInvitationRecord {
  id: string; team_id: string; token_hash: string; role: InvitationRole; created_by: string; created_at: string;
  expires_at: string; used_at: string | null; used_by: string | null; revoked_at: string | null;
}
/** 未使用・未取り消し・期限内で、グループも削除していない招待。 */
export interface UsableInvitation { id: string; team_id: string; team_name: string; role: InvitationRole; expires_at: string }
export type MemberChange = 'ok' | 'missing' | 'last_admin';

export interface TeamStore {
  listForUser(userId: string): Promise<TeamListItem[]>;
  /** 主キーで1行。グループを削除していればnull。 */
  findMembership(teamId: string, userId: string): Promise<TeamMembership | null>;
  /**
   * そのゴールが入っているグループでの、本人の所属。ゴール・所属・グループをそれぞれ主キーで1行ずつ読む。
   * ゴールが個人の物・削除済み・グループが削除済み・メンバーでなければ null。木の中で根につながるかは findGoal で確かめる。
   */
  findMembershipForGoal(userId: string, goalId: string): Promise<TeamMembership | null>;
  /**
   * グループと最初の管理者を同じbatchで作る。limit が 1 以上なら、作った人の消していないグループが
   * limit 未満のときだけ作る（数えることと作ることは 1 つの書き込み）。作れたら true。
   */
  create(team: TeamRecord, admin: TeamMemberRecord, limit?: number): Promise<boolean>;
  /** その人が作った、消されていないグループの数。 */
  countCreatedLive(userId: string): Promise<number>;
  rename(teamId: string, name: string): Promise<boolean>;
  softDelete(teamId: string, now: string): Promise<boolean>;
  listMembers(teamId: string, withEmail: boolean): Promise<TeamMember[]>;
  /** 最後の管理者を管理者でなくする変更は条件付きの書き込みで止める。 */
  setRole(teamId: string, userId: string, role: TeamRole): Promise<MemberChange>;
  removeMember(teamId: string, userId: string): Promise<MemberChange>;
  setDisplayName(teamId: string, userId: string, displayName: string): Promise<boolean>;
  listInvitations(teamId: string): Promise<TeamInvitation[]>;
  createInvitation(invitation: TeamInvitationRecord): Promise<void>;
  /** 使っていない招待だけ取り消す。 */
  revokeInvitation(teamId: string, id: string, now: string): Promise<boolean>;
  findUsableInvitation(tokenHash: string, now: string): Promise<UsableInvitation | null>;
  /** 招待の消費とメンバー追加を同時に行う。すでにメンバーなら消費しない。 */
  acceptInvitation(tokenHash: string, userId: string, displayName: string, now: string): Promise<boolean>;
  /**
   * ユーザー作成・招待の消費・メンバー追加を同時に行う。メールの重複では招待を消費しない。
   * limits を渡すと、登録の上限も同じ書き込みで確かめ、達していれば何もしない（'duplicate' か 'invalid' を返す。
   * 上限が理由かどうかは呼び出し側が数えて決める）。
   */
  registerWithInvitation(user: UserRecord, tokenHash: string, displayName: string, now: string, limits?: SignupLimits | null):
    Promise<'created' | 'duplicate' | 'invalid'>;
}

export interface TeamMessageRecord {
  id: string; team_id: string; seq: number; user_id: string; text: string; created_at: string; deleted_at: string | null; ai_name: string | null;
}
/**
 * グループのチャット。呼び出し側でメンバーと権限を確認してから使う。
 * 一覧は (team_id, seq) の索引の順に limit 件まで読み、古い順で返す。
 */
export interface TeamMessageStore {
  latest(teamId: string, limit: number): Promise<TeamMessageRecord[]>;
  /** seq より新しい物を古い順に。 */
  after(teamId: string, seq: number, limit: number): Promise<TeamMessageRecord[]>;
  /** seq より前の物を、seq に近い側から limit 件（返すのは古い順）。 */
  before(teamId: string, seq: number, limit: number): Promise<TeamMessageRecord[]>;
  find(teamId: string, id: string): Promise<TeamMessageRecord | null>;
  /**
   * 番号を 1 つ進める・発言を足す・送った人の読んだ所を進める、を同じ batch で行う。
   * 付いた番号を返す。グループを削除していれば null（何も書かない）。
   */
  create(message: Omit<TeamMessageRecord, 'seq' | 'deleted_at'>): Promise<number | null>;
  softDelete(teamId: string, id: string, now: string): Promise<boolean>;
  /** 読んだ所を seq まで進める（戻さない）。seq は呼び出し側でグループの最後の番号以下にしておく。 */
  markRead(teamId: string, userId: string, seq: number): Promise<void>;
}

export interface TeamMinutesRecord {
  id: string; team_id: string; title: string; held_on: string; attendees: string; body: string; goal_id: string | null;
  created_by: string | null; updated_by: string | null; created_at: string; updated_at: string; deleted_at: string | null;
  version: number; last_ai_at: string | null; last_ai_name: string | null;
}
export type TeamMinutesFields = Partial<Pick<TeamMinutesRecord, 'title' | 'held_on' | 'attendees' | 'body' | 'goal_id'>>;
/** 議事録の一覧の 1 行（本文・出た人を読まない）。 */
export type TeamMinutesRow = Omit<TeamMinutesRecord, 'attendees' | 'body' | 'deleted_at'>;
/**
 * グループの議事録。呼び出し側でメンバーと権限を確認してから使う。
 * 一覧は (team_id, held_on, id) の索引の順に新しい日から limit 件まで。
 */
export interface TeamMinutesStore {
  list(teamId: string, before: { held_on: string; id: string } | null, limit: number): Promise<TeamMinutesRow[]>;
  /** 消していない物だけ。 */
  find(teamId: string, id: string): Promise<TeamMinutesRecord | null>;
  create(record: TeamMinutesRecord): Promise<void>;
  /**
   * version が今の版と同じときだけ直し、版を 1 進める。version が null なら版を見ない（AI の口）。
   * aiName があれば last_ai_at・last_ai_name も更新する。
   */
  update(teamId: string, id: string, fields: TeamMinutesFields, version: number | null, now: string, userId: string, aiName: string | null):
    Promise<'ok' | 'missing' | 'conflict'>;
  softDelete(teamId: string, id: string, now: string): Promise<boolean>;
  /** その日の秒数に足して上限を超えないときだけ足す（1 文で行う）。足せたら true。 */
  addTranscriptionSeconds(teamId: string, day: string, seconds: number, limit: number): Promise<boolean>;
  transcriptionSeconds(teamId: string, day: string): Promise<number>;
}

/** グループのゴール。呼び出し側でメンバーと権限を確認してから使う。 */
export interface TeamGoalStore {
  /** team_id の索引で1回読み、根につながるものだけを返す。 */
  listGoals(teamId: string): Promise<GoalSummary[]>;
  /** 対象から親だけを主キーでたどる。 */
  findGoal(teamId: string, id: string): Promise<TeamGoal | null>;
  /** findGoal で対象を確かめてから呼ぶ。対象から親だけを主キーでたどり、対象は含めない。 */
  listAncestors(teamId: string, id: string): Promise<GoalSummary[]>;
  /** findGoal で親を確かめてから呼ぶ。(team_id, parent_id) の索引で直接の子だけ。 */
  listChildren(teamId: string, parentId: string): Promise<GoalSummary[]>;
  /** findGoal で起点を確かめてから呼ぶ。起点を深さ1とする。 */
  listSubtree(teamId: string, id: string, includeCompleted: boolean, maxDepth: number): Promise<GoalSummary[]>;
  /** team_id の索引で1回読み、根につながる物の中から探す。本文と理想は返さない。 */
  search(teamId: string, query: string, includeCompleted: boolean, limit: number): Promise<{ matches: GoalSummary[]; all: GoalSummary[] }>;
  /**
   * 親が作った人の今日のToDoに入っていれば、子も同じbatchで作った人の今日のToDoに入れる。
   * limit は個人の GoalStore.create と同じ（作った人の数で数え、作れたら true）。
   */
  create(goal: Goal, limit?: number): Promise<boolean>;
  /**
   * userId は最後に直した人。source は AI が書いたときの鍵の名前で、last_ai_at・last_ai_name を更新し、
   * 本文を渡したときは（変わらなくても）前の版を source 付きで残す。人の編集（source なし）は本文が変わったときだけ残す。
   */
  update(teamId: string, id: string, patch: TeamGoalUpdate, now: string, userId: string, source?: string): Promise<void>;
  move(teamId: string, id: string, parentId: string | null, orders: { id: string; sort_order: number }[], now: string, userId: string): Promise<void>;
  softDelete(teamId: string, id: string, now: string, userId: string): Promise<void>;
  listComments(teamId: string, goalId: string): Promise<TeamComment[]>;
  findComment(id: string): Promise<Pick<TeamComment, 'id' | 'goal_id' | 'user_id'> | null>;
  /** ai_name があれば同じbatchでゴールの last_ai_at・last_ai_name も更新する（最後に直した人・更新時刻は変えない）。 */
  createComment(comment: Omit<TeamComment, 'display_name'>): Promise<void>;
  softDeleteComment(userId: string, id: string, now: string): Promise<void>;
  /**
   * 個人のゴールとその個人の子孫（削除していない物）を同じbatchでグループへ移す。
   * 移したゴールは移動先の兄弟の最後へ置き、sourceOrders で移動元の兄弟を詰める。
   */
  moveFromPersonal(userId: string, goalId: string, teamId: string, parentId: string | null,
    sourceOrders: { id: string; sort_order: number }[], now: string): Promise<boolean>;
}
