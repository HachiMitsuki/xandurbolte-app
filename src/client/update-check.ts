import { latestVersionUrl, readLatestFromPackageJson, readUpdateCache, saveUpdateCache, type UpdateStorage } from './update-view';

/** 控えを優先し、成功・失敗とも保存する。呼び出したときだけ通信する。 */
export async function checkForUpdate(upstream: string, storage: UpdateStorage, branch = 'release'): Promise<string | null> {
  const cached = readUpdateCache(storage);
  if (cached) return cached.latest;

  let latest: string | null = null;
  const url = latestVersionUrl(upstream, branch);
  if (url) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch(url, { cache: 'no-store', credentials: 'omit', signal: controller.signal });
      if (response.ok) latest = readLatestFromPackageJson(await response.json());
    } catch { /* 更新確認の失敗は、普段の操作の邪魔をしない */ }
    finally { clearTimeout(timeout); }
  }
  saveUpdateCache(storage, latest);
  return latest;
}
