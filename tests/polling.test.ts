import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestPollingInterval, startPolling, type PollReason } from '../src/client/polling';

describe('画面の定期確認', () => {
  let doc: EventTarget & { visibilityState: string }, win: EventTarget;
  let polling: ReturnType<typeof startPolling> | undefined;
  beforeEach(() => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    win = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
    vi.stubGlobal('document', doc); vi.stubGlobal('window', win);
  });
  afterEach(() => { polling?.stop(); vi.unstubAllGlobals(); vi.useRealTimers(); });
  const visibility = (state: string) => { doc.visibilityState = state; doc.dispatchEvent(new Event('visibilitychange')); };
  const start = (load = vi.fn<(reason: PollReason) => Promise<void>>().mockResolvedValue(undefined), interval = () => 60_000, paused = () => false) => {
    const onError = vi.fn(); polling = startPolling({ load, interval, paused, onError }); return { load, onError };
  };

  it('signing/queued/runningだけ15秒、それ以外と空一覧は60秒', () => {
    expect(requestPollingInterval([])).toBe(60_000);
    for (const status of ['signing', 'queued', 'running']) expect(requestPollingInterval([{ status: 'done' }, { status }])).toBe(15_000);
    for (const status of ['waiting', 'done', 'failed', 'canceled']) expect(requestPollingInterval([{ status }])).toBe(60_000);
  });
  it('非表示中は開始も定期取得も止まり、復帰のfocusとvisibilitychangeをまとめる', async () => {
    visibility('hidden'); const { load } = start();
    await vi.advanceTimersByTimeAsync(120_000); expect(load).not.toHaveBeenCalled();
    visibility('visible'); win.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0); expect(load).toHaveBeenCalledExactlyOnceWith('initial');
    await vi.advanceTimersByTimeAsync(59_999); expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); expect(load).toHaveBeenLastCalledWith('timer');
    visibility('hidden'); await vi.advanceTimersByTimeAsync(120_000); expect(load).toHaveBeenCalledTimes(2);
    win.dispatchEvent(new Event('focus')); expect(load).toHaveBeenCalledTimes(2);
    visibility('visible'); win.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(4_999); expect(load).toHaveBeenCalledTimes(3); expect(load).toHaveBeenLastCalledWith('resume');
  });
  it('短い非表示からも復帰し、focusが先でも5秒以内に二重読みしない', async () => {
    const { load } = start(); await vi.advanceTimersByTimeAsync(100);
    visibility('hidden'); await vi.advanceTimersByTimeAsync(100); visibility('visible');
    await vi.advanceTimersByTimeAsync(4_799); expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000); win.dispatchEvent(new Event('focus')); visibility('visible');
    await vi.advanceTimersByTimeAsync(4_999); expect(load).toHaveBeenCalledTimes(3);
  });
  it('操作後の状態に合わせて間隔を変更し、停止後は読み直さない', async () => {
    let rows: { status: string }[] = [];
    const { load } = start(undefined, () => requestPollingInterval(rows));
    await vi.advanceTimersByTimeAsync(0);
    rows = [{ status: 'queued' }]; polling!.refreshed();
    await vi.advanceTimersByTimeAsync(15_000); expect(load).toHaveBeenCalledTimes(2);
    rows = [{ status: 'done' }]; polling!.refreshed();
    await vi.advanceTimersByTimeAsync(59_999); expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1); expect(load).toHaveBeenCalledTimes(3);
    polling!.stop(); visibility('visible'); win.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(120_000); expect(load).toHaveBeenCalledTimes(3);
  });
  it('取得中・操作中は重ねず、失敗後も次の定期確認を続ける', async () => {
    let resolve!: () => void, paused = false;
    const load = vi.fn<(reason: PollReason) => Promise<void>>().mockImplementationOnce(() => new Promise<void>((done) => { resolve = done; })).mockResolvedValue(undefined);
    const { onError } = start(load, () => 60_000, () => paused);
    await vi.advanceTimersByTimeAsync(10_000); win.dispatchEvent(new Event('focus')); expect(load).toHaveBeenCalledTimes(1);
    resolve(); await vi.advanceTimersByTimeAsync(0); expect(load).toHaveBeenCalledTimes(2);
    paused = true; await vi.advanceTimersByTimeAsync(60_000); expect(load).toHaveBeenCalledTimes(2);
    paused = false; load.mockRejectedValueOnce(new Error('offline'));
    await vi.advanceTimersByTimeAsync(5_000); expect(onError).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000); expect(load).toHaveBeenCalledTimes(4);
  });
});
