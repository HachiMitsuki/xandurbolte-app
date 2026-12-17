export interface Machine {
  id: string;
  name: string;
  created_at: string;
  last_seen_at: string | null;
  paused: 0 | 1;
  revoked_at: string | null;
  /** 受け取り役が最後に送った「今動かしている件数」（古い受け取り役は送らないので 0）。 */
  running_count: number;
  /** 受け取り役が最後に送った「同時に動かす上限」（古い受け取り役は送らないので 1）。 */
  capacity: number;
}

export interface CreatedMachine { machine: Machine; secret: string }
export type RequestStatus = 'queued' | 'running' | 'waiting' | 'done' | 'failed' | 'canceled';
// 依頼を進める Claude のモデル。受付役は画面なしで動かすとき `claude --model <この値>` に渡す（別名なので最新の版を指す）。
// 小さい順（haiku が軽く、fable が重い）。Claude Max の 5 時間枠を食わないよう、手を動かす仕事は軽いモデルで頼む。
export const requestModels = ['haiku', 'sonnet', 'opus', 'fable'] as const;
export type RequestModel = typeof requestModels[number];
export const requestModelLabels: Record<RequestModel, string> = { haiku: 'Haiku', sonnet: 'Sonnet', opus: 'Opus', fable: 'Fable' };
export const isRequestModel = (value: unknown): value is RequestModel => typeof value === 'string' && (requestModels as readonly string[]).includes(value);
export const requestModelHints: Record<RequestModel, string> = {
  haiku: 'ちょっとした書き換え（語句の置き換え・書式直し・抜き出し）',
  sonnet: '調べもの・まとめ・簡単な直し・決まった手順の作業・ふつうの実装',
  opus: '設計・込み入った不具合・大きめのコード変更',
  fable: 'いちばん難しい判断・失敗できない大事な作業',
};
export const requestModelGuide = requestModels.map((model) => `${requestModelLabels[model]}＝${requestModelHints[model]}`).join('／');
// 依頼を進める Claude の考える深さ（effort）。決めなくてもよい（決めないと Claude Code の今の設定のまま）。
// 受付役は `claude --effort <この値>` に渡す。考える系（設計・調査）は高く、手を動かす系（実装・修正）は低めに。
export const requestEfforts = ['low', 'medium', 'high', 'xhigh'] as const;
export type RequestEffort = typeof requestEfforts[number];
export const isRequestEffort = (value: unknown): value is RequestEffort => typeof value === 'string' && (requestEfforts as readonly string[]).includes(value);
export const requestEffortHints: Record<RequestEffort, string> = {
  low: 'ちょっとした書き換え',
  medium: 'ふつうの実装・修正・調べもの',
  high: '設計・込み入った不具合',
  xhigh: 'いちばん難しい作業',
};
export const requestEffortGuide = requestEfforts.map((effort) => `${effort}＝${requestEffortHints[effort]}`).join('／');
/**
 * 依頼の行き先。machine は名指しのパソコンだけが取る。any は「どのパソコンでもよい」（空いたパソコンが取る）。
 * any の依頼の machine_id は、取り出されるまで仮のパソコン（頼んだ時点で使えるパソコンの 1 つ）。取り出した時点で machine に戻る。
 */
export type RequestTarget = 'machine' | 'any';
/** 「どのパソコンでもよい」を選ぶときの値（画面の選択肢・HTTP の machine_id）。 */
export const anyMachineValue = 'any';
export const anyMachineLabel = 'どれでも（空いたパソコン）';
/** 先取りの期限（分）。受け取り役の 60 秒ごとの「生きている」知らせで延びる。過ぎたら知らせ箱に stale を出す。 */
export const requestLeaseMinutes = 15;
/** 「どれでも」の依頼を譲る相手として数える、最後に見に来てからの時間（分）。 */
export const freeMachineWindowMinutes = 3;
/**
 * アカウント全体で同時に動かす依頼の上限（段 3）。Claude の使用量の枠は全部のパソコンで共有なので、並べすぎると枠が速く減る。
 * 数えるのは「動いている」依頼のうち、期限が生きている物（落ちたパソコンの件が残っても詰まらない）。
 * 期限の無い依頼（古い受け取り役が取った物）は、取ってから legacyRunningMinutes 分のあいだだけ数える。
 */
export const accountRunningCap = 3;
export const legacyRunningMinutes = 60;
export interface ClaudeRequest {
  id: string;
  user_id: string;
  goal_id: string;
  machine_id: string;
  target: RequestTarget;
  /** 先取りの期限。新しい受け取り役が取った依頼にだけ入る（古い受け取り役・まだ取られていない依頼は null）。 */
  lease_until: string | null;
  /** 期限切れ（stale）の知らせを出した時刻。期限が延びたら null に戻る。 */
  stale_notified_at: string | null;
  text: string;
  // モデルの欄ができる前の依頼は null。
  model: RequestModel | null;
  // effort の欄ができる前の依頼と、決めなかった依頼は null（Claude Code の今の設定のまま動く）。
  effort: RequestEffort | null;
  requested_by: string;
  status: RequestStatus;
  pending_text: string | null;
  claude_session_id: string | null;
  result: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
}
export interface ClaudeRequestView extends ClaudeRequest { machine_name: string }
export interface ClaimedRequest {
  id: string;
  goal: { id: string; title: string };
  model: RequestModel | null;
  effort: RequestEffort | null;
  prompt: string;
  claude_session_id: string | null;
  machine_name: string;
}
export interface FinishRequest {
  status: 'done' | 'waiting' | 'failed';
  result: string;
  claude_session_id: string | null;
  error: string | null;
}
export const requestStatusLabels: Record<RequestStatus, string> = {
  queued: '待ち', running: '動いている', waiting: '返事待ち', done: '終わった', failed: '失敗', canceled: '取り消し',
};
// 知らせ箱（段 1）。依頼が終わった・返事待ちになった・失敗したときに、パソコンが結果を返したのと同じ書き込みで 1 件入る。
// stale（段 2）は、動いている依頼の先取りの期限（15 分）が過ぎたとき（パソコンから知らせが無い）に 1 回だけ入る。
// 表の kind はあとの段の種類も受け付けるが、今入れるのはこの 4 つだけ。
export type RequestEventKind = 'done' | 'waiting' | 'failed' | 'stale';
export const requestEventKindLabels: Record<RequestEventKind, string> = { done: '終わった', waiting: '返事待ち', failed: '失敗', stale: 'パソコンから知らせが無い' };
/** 知らせに入れる「結果の最初の数行」の上限（行と文字。文字は絵文字も 1 字）。 */
export const requestEventSummaryLines = 3;
export const requestEventSummaryMax = 300;
export interface RequestEvent {
  /** 知らせの通し番号。読んだ印は、この番号まで、で付ける。 */
  seq: number;
  request_id: string;
  goal_id: string;
  goal_title: string;
  machine_name: string;
  kind: RequestEventKind;
  /** 結果の最初の数行（空の行を飛ばして 3 行・300 字まで）。全文は依頼の欄にある。 */
  summary: string;
  created_at: string;
  read_at: string | null;
}
export interface RequestEventPage {
  events: RequestEvent[];
  /** 今回たどった中でいちばん大きい番号（無ければ null）。mark_request_events_read の up_to_seq に渡す。 */
  last_seq: number | null;
  /** 同じ条件で、まだ先（古い順なら新しい側・新しい順なら古い側）に知らせがある。 */
  has_more: boolean;
}
