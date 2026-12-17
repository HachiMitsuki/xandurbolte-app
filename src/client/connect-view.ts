import type { ConnectStatus } from '../shared/connect-goal';

/** パソコンを足してから、まだ見に来ない状態を「見に来ていません」と案内するまでの分数。 */
export const notSeenMinutes = 2;
export type ConnectView =
  | 'preparing' | 'idle' | 'code' | 'expired' | 'waiting-machine' | 'not-seen' | 'testing' | 'done' | 'failed';

/**
 * つなぐパネルの状態。receiver が null（配布の目録が無い）なら、まだ何も始まっていない間は preparing。
 * lastExpires は、前に見た鍵の期限（鍵が消えて期限が過ぎていたら expired にするため）。
 */
export function connectView(status: ConnectStatus, receiverReady: boolean, lastExpires: string | null, now: Date): ConnectView {
  if (status.test?.status === 'done') return 'done';
  if (status.machine && status.test && ['failed', 'canceled'].includes(status.test.status)) return 'failed';
  if (status.machine) {
    if (!status.machine.seen) return now.getTime() - Date.parse(status.machine.added_at) >= notSeenMinutes * 60000 ? 'not-seen' : 'waiting-machine';
    return 'testing';
  }
  if (!receiverReady) return 'preparing';
  if (status.code) return 'code';
  if (lastExpires && Date.parse(lastExpires) <= now.getTime()) return 'expired';
  return 'idle';
}
/** まだ変わるはずの状態（10 秒おきに読み直す）。 */
export const isWaitingView = (view: ConnectView) => ['code', 'waiting-machine', 'not-seen', 'testing'].includes(view);
export const hhmm = (iso: string) => new Date(iso).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
export const expiresLabel = (iso: string) => new Date(iso).toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
