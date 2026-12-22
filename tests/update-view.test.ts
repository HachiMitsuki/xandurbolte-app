import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { appCommit, appVersion, appVersionText, updateRepoUrl, updateUpstream } from '../src/client/build-info';
import { UpdateBanner } from '../src/client/UpdateBanner';
import { checkForUpdate } from '../src/client/update-check';
import {
  bannerText, isNewer, latestVersionUrl, parseVersion, readDismissedVersion, readLatestFromPackageJson,
  readUpdateCache, saveDismissedVersion, saveUpdateCache, shouldShowBanner, updateLinks,
} from '../src/client/update-view';

function memoryStorage() {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, values };
}

const upstream = 'HachiMitsuki/xandurbolte-app';
const cacheKey = 'xandurbolte.update.v1';
const dismissedKey = 'xandurbolte.update.dismissed';
const checkedAt = '2026-12-12T00:00:00.000Z';
const now = Date.parse(checkedAt);
const sixHours = 6 * 60 * 60 * 1000;

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('版の読み取りと比較', () => {
  it('Vite の定数が無いテストでも、安全な既定値で読み込める', () => {
    expect(appVersion).toBe('0.0.0');
    expect(appCommit).toBe('');
    expect(updateUpstream).toBe(upstream);
    expect(updateRepoUrl).toBe('');
    expect(appVersionText).toBe('版 0.0.0');
  });
  it('数字3組と先頭の v を読み、各組の上限は6桁', () => {
    expect(parseVersion('1.10.0')).toEqual([1, 10, 0]);
    expect(parseVersion('v1.9.0')).toEqual([1, 9, 0]);
    expect(parseVersion('000001.0.999999')).toEqual([1, 0, 999999]);
  });
  it.each(['', '1.0', '1.0.0.0', 'V1.0.0', 'vv1.0.0', '1.0.0-beta', '1.0.0+build', '-1.0.0', '1e2.0.0', '１.0.0', '1.0.x', ' 1.0.0', '1.0.0 ', '1.0.0\n', '1000000.0.0', '1.1000000.0', '1.0.1000000'])('壊れた版 %j は読まない', (value) => {
    expect(parseVersion(value)).toBeNull();
  });
  it.each([
    ['1.10.0', '1.9.0', true], ['1.9.0', '1.10.0', false], ['2.0.0', '1.999999.999999', true],
    ['1.0.1', '1.0.0', true], ['1.0.0', '1.0.1', false], ['v1.2.0', '1.1.9', true],
    ['1.0.0', 'v1.0.0', false], ['1.0.0', '1.0.0', false], ['broken', '1.0.0', false], ['2.0.0', 'broken', false],
  ])('%s と %s を数で比べる', (latest, current, expected) => {
    expect(isNewer(latest, current)).toBe(expected);
  });
  it('package.json は文字列の有効な version だけを読む', () => {
    expect(readLatestFromPackageJson({ version: 'v1.10.0', name: 'app' })).toBe('v1.10.0');
    for (const value of [null, [], {}, '1.0.0', 1, { version: null }, { version: 123 }, { version: '1.0.0-beta' }]) {
      expect(readLatestFromPackageJson(value)).toBeNull();
    }
  });
});

describe('配る枝と更新のリンク', () => {
  it('読むのは元の release の package.json', () => {
    expect(latestVersionUrl(upstream)).toBe(`https://raw.githubusercontent.com/${upstream}/release/package.json`);
    expect(latestVersionUrl('my-org/app.name_v2-1')).toBe('https://raw.githubusercontent.com/my-org/app.name_v2-1/release/package.json');
  });
  it('枝を next にすると、読む先・写しの画面・変更点が next になる。不正な枝名は release に戻す', () => {
    expect(latestVersionUrl(upstream, 'next')).toBe(`https://raw.githubusercontent.com/${upstream}/next/package.json`);
    expect(updateLinks(upstream, 'https://github.com/my-name/my.repo_1', 'next')).toEqual({
      update: 'https://github.com/my-name/my.repo_1/tree/next',
      changelog: `https://github.com/${upstream}/blob/next/CHANGELOG.md`,
    });
    for (const bad of ['', '../x', 'a/b', 'a b', '-x', 'a\n']) expect(latestVersionUrl(upstream, bad)).toBe(`https://raw.githubusercontent.com/${upstream}/release/package.json`);
  });
  it.each(['', 'owner', '/repo', 'owner/', 'owner/repo/main', 'owner_name/repo', 'https://github.com/owner/repo', 'owner/repo?x', 'owner/repo#x', 'owner/repo\n', 'owner/repo ', 'owner/日本語'])('不正な upstream %j を使わない', (value) => {
    expect(latestVersionUrl(value)).toBeNull();
    expect(updateLinks(value, '').update).toBe(`https://github.com/${upstream}/blob/release/UPDATING.md`);
  });
  it('写しの release を開き、変更点は元の release を開く', () => {
    for (const repoUrl of ['https://github.com/my-name/my.repo_1', 'https://github.com/my-name/my.repo_1/']) {
      expect(updateLinks(upstream, repoUrl)).toEqual({
        update: 'https://github.com/my-name/my.repo_1/tree/release',
        changelog: `https://github.com/${upstream}/blob/release/CHANGELOG.md`,
      });
    }
    expect(updateLinks('another-owner/another-repo', '')).toEqual({
      update: 'https://github.com/another-owner/another-repo/blob/release/UPDATING.md',
      changelog: 'https://github.com/another-owner/another-repo/blob/release/CHANGELOG.md',
    });
  });
  it.each(['', 'http://github.com/owner/repo', 'https://github.com.evil.test/owner/repo', 'https://github.com@evil.test/owner/repo', 'https://github.com/owner/repo/tree/release', 'https://github.com/owner/repo?x', 'https://github.com/owner/repo#x', 'https://github.com/owner/repo//', 'https://github.com/owner/repo\n', 'javascript:alert(1)', 'https://github.com/owner_name/repo'])('不正な写しの住所 %j は手引きに戻す', (repoUrl) => {
    expect(updateLinks(upstream, repoUrl).update).toBe(`https://github.com/${upstream}/blob/release/UPDATING.md`);
  });
});

describe('6時間の控えと「あとで」', () => {
  it.each(['1.10.0', null])('成功も失敗も保存し、6時間ちょうどで期限が切れる: %j', (latest) => {
    const storage = memoryStorage();
    expect(readUpdateCache(storage, now)).toBeNull();
    saveUpdateCache(storage, latest, now);
    expect(JSON.parse(storage.values.get(cacheKey)!)).toEqual({ checked_at: checkedAt, latest });
    expect(readUpdateCache(storage, now)).toEqual({ checked_at: checkedAt, latest });
    expect(readUpdateCache(storage, now + sixHours - 1)?.latest).toBe(latest);
    expect(readUpdateCache(storage, now + sixHours)).toBeNull();
    expect(readUpdateCache(storage, now + sixHours + 1)).toBeNull();
    expect(readUpdateCache(storage, now - 1)).toBeNull();
  });
  it('壊れた JSON・日時・版は控え無し', () => {
    const storage = memoryStorage();
    for (const raw of ['{', 'null', '[]', '123', '{}',
      JSON.stringify({ checked_at: 'broken', latest: '1.1.0' }),
      JSON.stringify({ checked_at: '2026-12-12', latest: '1.1.0' }),
      JSON.stringify({ checked_at: now, latest: '1.1.0' }),
      JSON.stringify({ checked_at: checkedAt }),
      JSON.stringify({ checked_at: checkedAt, latest: 123 }),
      JSON.stringify({ checked_at: checkedAt, latest: '1.1.0-beta' }),
    ]) {
      storage.values.set(cacheKey, raw);
      expect(readUpdateCache(storage, now)).toBeNull();
    }
  });
  it('閉じた版は出さず、もっと新しい版なら再び出す', () => {
    const storage = memoryStorage();
    expect(readDismissedVersion(storage)).toBeNull();
    saveDismissedVersion(storage, '1.1.0');
    expect(storage.values.get(dismissedKey)).toBe('1.1.0');
    const dismissed = readDismissedVersion(storage);
    expect(shouldShowBanner('1.0.0', '1.1.0', dismissed)).toBe(false);
    expect(shouldShowBanner('1.0.0', '1.2.0', dismissed)).toBe(true);
    expect(shouldShowBanner('1.0.0', '1.1.0', null)).toBe(true);
    expect(shouldShowBanner('1.1.0', '1.1.0', null)).toBe(false);
    expect(shouldShowBanner('1.2.0', '1.1.0', null)).toBe(false);
    expect(shouldShowBanner('1.0.0', null, null)).toBe(false);
    expect(shouldShowBanner('broken', '1.1.0', null)).toBe(false);
    expect(shouldShowBanner('1.0.0', 'broken', null)).toBe(false);
    storage.values.set(dismissedKey, 'broken');
    expect(readDismissedVersion(storage)).toBeNull();
  });
  it('保存先が使えない・例外でも止まらない', () => {
    const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    for (const storage of [null, broken]) {
      expect(readUpdateCache(storage, now)).toBeNull();
      expect(readDismissedVersion(storage)).toBeNull();
      expect(() => saveUpdateCache(storage, '1.1.0', now)).not.toThrow();
      expect(() => saveDismissedVersion(storage, '1.1.0')).not.toThrow();
    }
  });
});

describe('更新の確認', () => {
  it.each(['1.1.0', null])('有効な控え %j があれば fetch しない', async (latest) => {
    const storage = memoryStorage();
    saveUpdateCache(storage, latest);
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    expect(await checkForUpdate(upstream, storage)).toBe(latest);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('期限切れなら Cookie を送らず読み直し、結果を保存する', async () => {
    const storage = memoryStorage();
    saveUpdateCache(storage, null, Date.now() - sixHours);
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ version: '1.10.0' })));
    vi.stubGlobal('fetch', fetcher);
    expect(await checkForUpdate(upstream, storage)).toBe('1.10.0');
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(latestVersionUrl(upstream), { cache: 'no-store', credentials: 'omit', signal: expect.any(AbortSignal) });
    expect(readUpdateCache(storage)?.latest).toBe('1.10.0');
  });
  it.each(['network', '404', 'json', 'version'])('%s の失敗は null を保存し、次は取りに行かない', async (failure) => {
    const storage = memoryStorage();
    const fetcher = failure === 'network' ? vi.fn().mockRejectedValue(new Error('offline'))
      : vi.fn().mockResolvedValue(failure === '404' ? new Response('', { status: 404 })
        : new Response(failure === 'json' ? '{' : JSON.stringify({ version: 'bad' })));
    vi.stubGlobal('fetch', fetcher);
    expect(await checkForUpdate(upstream, storage)).toBeNull();
    expect(readUpdateCache(storage)?.latest).toBeNull();
    expect(await checkForUpdate(upstream, storage)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('10秒で通信を中止し、失敗の控えを保存する', async () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_url: string, options: RequestInit) => new Promise<Response>((_resolve, reject) => {
      signal = options.signal ?? undefined;
      signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    })));
    const pending = checkForUpdate(upstream, storage);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    expect(await pending).toBeNull();
    expect(readUpdateCache(storage)?.latest).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('upstream が不正なら通信しない', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    expect(await checkForUpdate('bad/repo/path', memoryStorage())).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('更新の帯', () => {
  it('指定の文と、別タブのリンク2つ、「あとで」を出す', () => {
    const text = '新しい版があります（今 1.0.0 → 最新 1.1.0）';
    expect(bannerText('1.0.0', '1.1.0')).toBe(text);
    const html = renderToStaticMarkup(createElement(UpdateBanner, {
      current: '1.0.0', latest: '1.1.0', upstream, repoUrl: 'https://github.com/my-name/my-copy', onLater: () => {},
    }));
    expect(html).toContain('role="status"');
    expect(html).toContain(text);
    expect(html).toContain('Yuirelay を用意した人（ふつうは自分）が、GitHub の写しで「Sync fork」→「Update branch」を押すと、数分で新しくなります。');
    expect(html).toContain('href="https://github.com/my-name/my-copy/tree/release"');
    expect(html).toContain(`href="https://github.com/${upstream}/blob/release/CHANGELOG.md"`);
    expect(html.match(/target="_blank" rel="noopener noreferrer"/g)).toHaveLength(2);
    expect(html).toContain('更新する（GitHub を開く）');
    expect(html).toContain('変わったこと');
    expect(html).toContain('<button type="button">あとで</button>');
  });
});
