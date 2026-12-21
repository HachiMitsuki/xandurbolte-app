import { freeMachineWindowMinutes, requestLeaseMinutes, requestStatusLabels, type ClaudeRequest, type Machine, type RequestStatus } from '../shared/claude-requests';
import type { GoalSummary } from '../shared/goals';

// 状態の見た目の決まり（2026-12-21・ゴール 89c853ad-4666-4616-8003-be14d87383cd）。
// 「待機中・進行中・完了の差が分かりにくい」と言われたため、依頼とゴールの状態を、色・形（アイコンと枠）・言葉の 3 つで分ける。
// 色だけに頼らない（色の見分けがつきにくい人や、白黒の印刷でも分かるように）。
// 動くのは「今パソコンが動かしている依頼」だけにする。ゴールの「進行中」は人が進めている印で、
// 今この瞬間に何かが動いているわけではないため（木に並んだ進行中のゴールが全部動くと、うるさくて安っぽく見える）。

/**
 * 依頼の札の種類。色・形・動きはこの種類で決め、言葉は requestStatusLabels を使う。
 * wait=順番待ち（だれの番でもない）・turn=あなたの番（署名・返事）・active=動いている・stalled=動いているはずが知らせが無い・
 * done=終わった・fail=失敗・off=取り消し。
 */
export type RequestTone = 'wait' | 'turn' | 'active' | 'stalled' | 'done' | 'fail' | 'off';
/** 大きな分け方。画面の上の内わけと、札の読み上げに使う。 */
export type RequestGroup = '進行中' | '待機中' | '完了' | '失敗' | '取り消し';

export const requestStatusTones: Record<RequestStatus, RequestTone> = {
  signing: 'turn', queued: 'wait', running: 'active', waiting: 'turn', done: 'done', failed: 'fail', canceled: 'off',
};
export const requestToneGroups: Record<RequestTone, RequestGroup> = {
  wait: '待機中', turn: '待機中', active: '進行中', stalled: '進行中', done: '完了', fail: '失敗', off: '取り消し',
};
/** 内わけに出す順。目が先に行く物（動いている・あなたの番）を前に置く。 */
export const requestGroupOrder: readonly RequestGroup[] = ['進行中', '待機中', '完了', '失敗', '取り消し'];
/** 内わけの札の種類（大きな分け方ごとに 1 つ）。 */
export const requestGroupTones: Record<RequestGroup, RequestTone> = { 進行中: 'active', 待機中: 'wait', 完了: 'done', 失敗: 'fail', 取り消し: 'off' };

/** 動いているはずの依頼で、パソコンから知らせが来ないまま期限が過ぎたときの説明（知らせ箱の stale と同じ時）。 */
export const stalledHint = `${requestLeaseMinutes} 分以上、パソコンから知らせがありません。パソコンが起きているか、受け取り役が動いているかを確かめてください。`;
/** 依頼があなたの操作を待っているときに、札の横に出す言葉。 */
export const yourTurnLabel = 'あなたの番';
/**
 * 動いているはずなのに知らせが無い依頼の札の言葉。「動いている」のままだと、警告の印と食い違って迷う（初見の見直しで迷われた）。
 * 大きな分けは進行中のまま（パソコンが黙って動き続けていることもあるため）。
 */
export const stalledLabel = '知らせが無い';
/** 札に手を置いたときに出す、状態ごとのひとこと（画面読み上げの説明にも使う）。 */
const statusNotes: Partial<Record<RequestStatus, string>> = {
  queued: 'パソコンが受け取るのを待っています', signing: '署名すると動きます', waiting: '返事をすると続きが動きます',
};

export interface RequestLook {
  tone: RequestTone;
  group: RequestGroup;
  label: string;
  /** 札の読み上げ（例: 「待機中: 署名待ち（あなたの番）」）。 */
  description: string;
  /** 動きを付けるか（今パソコンが動かしている依頼だけ）。 */
  moving: boolean;
  /** あなたの署名・返事を待っているか。 */
  yourTurn: boolean;
  /** 札の下に添える説明。無ければ null。 */
  hint: string | null;
}

export function requestLook(request: Pick<ClaudeRequest, 'status' | 'stale_notified_at'>): RequestLook {
  // stale_notified_at は、動いている依頼の先取りの期限が過ぎて知らせ箱に「パソコンから知らせが無い」を入れた時刻。期限が延びたら null に戻る。
  const stalled = request.status === 'running' && request.stale_notified_at !== null;
  const tone: RequestTone = stalled ? 'stalled' : requestStatusTones[request.status];
  const group = requestToneGroups[tone];
  const label = stalled ? stalledLabel : requestStatusLabels[request.status];
  const yourTurn = tone === 'turn';
  const note = [yourTurn ? yourTurnLabel : '', statusNotes[request.status] ?? ''].filter(Boolean).join('・');
  return { tone, group, label, description: `${group}: ${label}${note ? `（${note}）` : ''}`, moving: tone === 'active', yourTurn, hint: stalled ? stalledHint : null };
}

export interface RequestSummaryItem { group: RequestGroup; tone: RequestTone; count: number }
/**
 * 依頼の内わけ（0 件の分けは出さない）。yourTurn は待機中のうち、あなたの署名・返事を待っている数。
 * 札の種類は、進行中は 1 件でも動いていれば active（回る）・全部知らせが無ければ stalled、待機中はあなたの番があれば turn。
 */
export function requestSummary(requests: Pick<ClaudeRequest, 'status' | 'stale_notified_at'>[]): { items: RequestSummaryItem[]; yourTurn: number; stalled: number } {
  const counts = new Map<RequestGroup, number>();
  let yourTurn = 0, stalled = 0, moving = false;
  for (const request of requests) {
    const look = requestLook(request);
    counts.set(look.group, (counts.get(look.group) ?? 0) + 1);
    if (look.yourTurn) yourTurn++;
    if (look.tone === 'stalled') stalled++;
    if (look.moving) moving = true;
  }
  const tone = (group: RequestGroup): RequestTone => group === '進行中' ? (moving ? 'active' : 'stalled')
    : group === '待機中' && yourTurn > 0 ? 'turn' : requestGroupTones[group];
  const items = requestGroupOrder.filter((group) => counts.has(group)).map((group) => ({ group, tone: tone(group), count: counts.get(group)! }));
  return { items, yourTurn, stalled };
}

/** ゴールの状態の種類。none=まだ・doing=進行中・done=完了（完了は状態の欄とは別の completed_at で決まる）。 */
export type GoalTone = 'none' | 'doing' | 'done';
export const goalToneLabels: Record<GoalTone, string> = { none: 'まだ', doing: '進行中', done: '完了' };
export const goalTone = (goal: Pick<GoalSummary, 'status' | 'completed_at'>): GoalTone =>
  goal.completed_at ? 'done' : goal.status === 'doing' ? 'doing' : 'none';

/** パソコンの受付状態。停止中は、最後に見に来た時刻よりも停止の設定を優先する。 */
export function machineLook(machine: Pick<Machine, 'paused' | 'last_seen_at'>, now = new Date()) {
  if (machine.paused) return {
    label: '止めています', tone: 'off', icon: 'pause', description: '次の依頼を受け取りません。再開で戻ります',
  } as const;
  if (machine.last_seen_at && now.getTime() - Date.parse(machine.last_seen_at) <= freeMachineWindowMinutes * 60_000) {
    return { label: '受付中', tone: 'ready', icon: 'dot', description: '依頼を受け取れます' } as const;
  }
  return {
    label: '見に来ていない', tone: 'stalled', icon: 'warning',
    description: `${freeMachineWindowMinutes} 分以上、受け取り役から知らせがありません。パソコンの電源と受け取り役を確かめてください`,
  } as const;
}
