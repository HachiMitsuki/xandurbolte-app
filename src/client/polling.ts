export type PollReason = 'initial' | 'timer' | 'resume';
export const isPageHidden = () => document.visibilityState === 'hidden';
export const requestPollingInterval = (requests: readonly { status: string }[]) =>
  requests.some(({ status }) => status === 'signing' || status === 'queued' || status === 'running') ? 15_000 : 60_000;

// 操作後の再取得は呼び出し元で行う。自動取得だけを可視状態・同時実行・5秒間隔で制御する。
export function startPolling(options: {
  load: (reason: PollReason) => Promise<void>;
  interval: () => number;
  paused: () => boolean;
  onError: (cause: unknown) => void;
}) {
  let timer: number | undefined, stopped = false, running = false;
  let lastRead = -Infinity, lastForeground = -Infinity;
  let pending: PollReason | undefined = 'initial';
  const hidden = isPageHidden;
  const clear = () => { window.clearTimeout(timer); timer = undefined; };
  const schedule = (delay = options.interval()) => {
    clear();
    if (!stopped && !hidden()) timer = window.setTimeout(() => { void load(); }, delay);
  };
  async function load() {
    if (stopped || hidden() || running) return;
    if (options.paused()) { schedule(5_000); return; }
    const remaining = 5_000 - (Date.now() - lastRead);
    if (remaining > 0) { schedule(remaining); return; }
    clear();
    const reason = pending ?? 'timer';
    pending = undefined;
    running = true;
    lastRead = Date.now();
    if (reason !== 'timer') lastForeground = lastRead;
    try { await options.load(reason); }
    catch (cause) { if (!stopped) options.onError(cause); }
    finally {
      running = false;
      schedule(pending ? Math.max(0, 5_000 - (Date.now() - lastRead)) : options.interval());
    }
  }
  const resume = () => {
    if (hidden()) { clear(); return; }
    // focusとvisibilitychangeが連続しても、同じ復帰では読み直さない。
    if (Date.now() - lastForeground < 5_000) {
      // 短時間だけ隠れた場合も、止めたタイマーを復帰させる。
      if (timer === undefined && !running) {
        pending ??= 'resume';
        schedule(5_000 - (Date.now() - lastRead));
      }
      return;
    }
    pending ??= 'resume';
    void load();
  };
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('focus', resume);
  void load();
  return {
    refreshed(foreground = false) {
      lastRead = Date.now();
      if (foreground) lastForeground = lastRead;
      schedule();
    },
    stop() {
      stopped = true;
      clear();
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('focus', resume);
    },
  };
}
