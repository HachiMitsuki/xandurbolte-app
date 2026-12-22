import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApiError, updateApi } from '../src/client/api';
import { UpdateBanner } from '../src/client/UpdateBanner';
import { watchUpdateVersion } from '../src/client/update-poll';
import { nextUpdateState, updateActionView, updatePollInterval, updateWaitLimit, type UpdateState } from '../src/client/update-view';

const current = '1.9.0';
const startedAt = 1_000;
const waiting: UpdateState = { phase: 'waiting', startedAt };
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('1押しの更新の純粋な状態と表示', () => {
  it('権限がなければ、どの状態でもこれまでの帯を保つ', () => {
    for (const state of [{ phase: 'idle' }, { phase: 'applying' }, waiting, { phase: 'ready' }, { phase: 'timeout' }, { phase: 'error', message: '失敗' }] as UpdateState[]) {
      expect(updateActionView(false, state)).toEqual({
        description: 'Yuirelay を用意した人（ふつうは自分）が、GitHub の写しで「Sync fork」→「Update branch」を押すと、数分で新しくなります。',
        message: '', action: 'github', label: '更新する（GitHub を開く）', disabled: false, poll: false, showGithub: false,
      });
    }
  });
  it('許可された人は目立つ button から始め、変更点と「あとで」も残す', () => {
    const html = renderToStaticMarkup(createElement(UpdateBanner, {
      current, latest: '1.10.0', upstream: 'HachiMitsuki/xandurbolte-app', repoUrl: 'https://github.com/my-name/my-copy', canUpdate: true, onLater: () => {},
    }));
    expect(html).toContain('ボタンを押すと、GitHub の写しを最新にし、Cloudflare が自動で新しい版を出します（数分）。');
    expect(html).toContain('<button class="update-banner-primary" type="button">今すぐ更新する</button>');
    expect(html).toContain('変わったこと');
    expect(html).toContain('<button type="button">あとで</button>');
    expect(html).not.toContain('更新する（GitHub を開く）');
  });
  it.each(['started', 'already'] as const)('%s からは同じ文面で公開を待ち、二度押しを無視する', (result) => {
    const applying = nextUpdateState({ phase: 'idle' }, { type: 'apply' }, current);
    expect(updateActionView(true, applying)).toMatchObject({ disabled: true, poll: false });
    expect(nextUpdateState(applying, { type: 'apply' }, current)).toBe(applying);
    const accepted = nextUpdateState(applying, { type: 'accepted', result, now: startedAt }, current);
    expect(accepted).toEqual(waiting);
    expect(updateActionView(true, accepted)).toMatchObject({ message: '更新を始めました。数分で新しい版になります。', disabled: true, poll: true });
    expect(nextUpdateState(accepted, { type: 'apply' }, current)).toBe(accepted);
  });
  it.each([null, '', 'broken', '1.8.0', '1.9.0'])('サーバーの版 %j は監視を続ける', (version) => {
    expect(nextUpdateState(waiting, { type: 'status', version, now: startedAt + updateWaitLimit - 1 }, current)).toBe(waiting);
  });
  it.each(['1.9.1', '1.10.0', '2.0.0'])('サーバーの版 %s が新しければ、監視を止めて読み直しにする', (version) => {
    const ready = nextUpdateState(waiting, { type: 'status', version, now: startedAt + updatePollInterval }, current);
    expect(ready).toEqual({ phase: 'ready' });
    expect(updateActionView(true, ready)).toMatchObject({ message: '新しい版になりました。', action: 'reload', label: '読み直す', disabled: false, poll: false });
    expect(nextUpdateState(ready, { type: 'status', version: null, now: startedAt + updateWaitLimit }, current)).toBe(ready);
  });
  it('10分ちょうどで止め、再試行すると待機の開始時刻を更新する', () => {
    const timeout = nextUpdateState(waiting, { type: 'status', version: null, now: startedAt + updateWaitLimit }, current);
    expect(updateActionView(true, timeout)).toMatchObject({
      message: 'まだ新しくなっていません。Cloudflare の組み立ての様子を確かめてください。', action: 'apply', disabled: false, poll: false,
    });
    const applying = nextUpdateState(timeout, { type: 'apply' }, current);
    expect(nextUpdateState(applying, { type: 'accepted', result: 'already', now: 999_000 }, current)).toEqual({ phase: 'waiting', startedAt: 999_000 });
  });
  it('失敗はサーバーの文面と GitHub の案内を出し、再試行できる', () => {
    const error = nextUpdateState({ phase: 'applying' }, { type: 'error', message: '写しを確かめてください。' }, current);
    expect(updateActionView(true, error)).toMatchObject({ message: '写しを確かめてください。', showGithub: true, disabled: false, poll: false });
    expect(nextUpdateState(error, { type: 'apply' }, current)).toEqual({ phase: 'applying' });
  });
});

describe('画面からの更新通信', () => {
  it('status は同一サイトの cookie とキャッシュなし、apply は JSON を送る', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ version: current, can_update: true }))
      .mockResolvedValueOnce(Response.json({ result: 'started' }));
    vi.stubGlobal('fetch', fetcher);
    const controller = new AbortController();
    expect(await updateApi.status(controller.signal)).toEqual({ version: current, can_update: true });
    expect(await updateApi.apply(controller.signal)).toEqual({ result: 'started' });
    expect(fetcher.mock.calls).toEqual([
      ['/api/update/status', { method: 'GET', credentials: 'same-origin', cache: 'no-store', signal: controller.signal }],
      ['/api/update/apply', { method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: controller.signal, headers: { 'Content-Type': 'application/json' }, body: '{}' }],
    ]);
  });
  it('API の error を帯に渡せる形で返す', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: '写しを確かめてください。' }, { status: 409 })));
    await expect(updateApi.apply()).rejects.toEqual(new ApiError('写しを確かめてください。', 409, { error: '写しを確かめてください。' }));
  });
});

describe('公開を待つ20秒ごとの確認と後片付け', () => {
  function setup() {
    vi.useFakeTimers();
    vi.setSystemTime(startedAt);
    const fetcher = vi.fn().mockImplementation(async () => Response.json({ version: current, can_update: true }));
    vi.stubGlobal('fetch', fetcher);
    const onState = vi.fn();
    const stop = watchUpdateVersion(current, startedAt, onState);
    return { fetcher, onState, stop };
  }
  it('20秒前には読まず、新しい版を受け取ったら以後の通信を止める', async () => {
    const { fetcher, onState } = setup();
    await vi.advanceTimersByTimeAsync(19_999);
    expect(fetcher).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(onState).not.toHaveBeenCalled();
    fetcher.mockResolvedValueOnce(Response.json({ version: '1.10.0', can_update: true }));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(onState).toHaveBeenCalledExactlyOnceWith({ phase: 'ready' });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(updateWaitLimit);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('失敗も古い版も監視を続け、10分で止める', async () => {
    const { fetcher, onState } = setup();
    fetcher.mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
    await vi.advanceTimersByTimeAsync(updateWaitLimit - 1);
    expect(fetcher).toHaveBeenCalledTimes(29);
    expect(onState).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onState).toHaveBeenCalledExactlyOnceWith({ phase: 'timeout' });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(updateWaitLimit);
    expect(fetcher).toHaveBeenCalledTimes(29);
  });
  it('帯を離れたときは、通信中の要求とすべてのタイマーを止める', async () => {
    const { fetcher, onState, stop } = setup();
    let signal: AbortSignal | undefined;
    fetcher.mockImplementation((_url: string, options: RequestInit) => new Promise<Response>((_resolve, reject) => {
      signal = options.signal ?? undefined;
      signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    }));
    await vi.advanceTimersByTimeAsync(updatePollInterval);
    expect(signal?.aborted).toBe(false);
    stop();
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(updateWaitLimit);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(onState).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('期限直前の通信が終わらなくても10分で止める', async () => {
    const { fetcher, onState } = setup();
    await vi.advanceTimersByTimeAsync(updateWaitLimit - updatePollInterval * 2);
    let signal: AbortSignal | undefined;
    fetcher.mockImplementation((_url: string, options: RequestInit) => new Promise<Response>((_resolve, reject) => {
      signal = options.signal ?? undefined;
      signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    }));
    await vi.advanceTimersByTimeAsync(updatePollInterval);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onState).toHaveBeenCalledExactlyOnceWith({ phase: 'timeout' });
    expect(vi.getTimerCount()).toBe(0);
  });
});
