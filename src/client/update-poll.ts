import { updateApi } from './api';
import { nextUpdateState, updateActionView, updatePollInterval, updateWaitLimit, type UpdateState } from './update-view';

/** 帯の寿命に合わせて止められる監視。遅い通信中でも10分で必ず終了する。 */
export function watchUpdateVersion(current: string, startedAt: number, onState: (state: UpdateState) => void): () => void {
  const waiting: UpdateState = { phase: 'waiting', startedAt };
  let active = true;
  let request: AbortController | null = null;
  let requestTimeout: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    active = false;
    clearInterval(interval);
    clearTimeout(deadline);
    clearTimeout(requestTimeout);
    request?.abort();
  };
  const receive = (version: string | null) => {
    if (!active) return;
    const state = nextUpdateState(waiting, { type: 'status', version, now: Date.now() }, current);
    if (!updateActionView(true, state).poll) {
      stop();
      onState(state);
    }
  };
  const poll = async () => {
    if (!active) return;
    receive(null);
    if (!active || request) return;
    request = new AbortController();
    requestTimeout = setTimeout(() => request?.abort(), 15_000);
    try { receive((await updateApi.status(request.signal)).version); }
    catch { receive(null); /* 公開途中の一時的な通信失敗では監視を続ける。 */ }
    finally { clearTimeout(requestTimeout); request = null; }
  };
  const interval = setInterval(() => { void poll(); }, updatePollInterval);
  const deadline = setTimeout(() => receive(null), Math.max(0, updateWaitLimit - (Date.now() - startedAt)));
  return stop;
}
