export type UpdateStorage = Pick<Storage, 'getItem' | 'setItem'> | null;
export type UpdateCache = { checked_at: string; latest: string | null };
const cacheKey = 'xandurbolte.update.v1';
const dismissedKey = 'xandurbolte.update.dismissed';
const cacheLifetime = 6 * 60 * 60 * 1000;

export function parseVersion(text: string): [number, number, number] | null {
  const match = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(text);
  // $ が末尾の改行の直前にも一致するため、文字列全体の一致も確かめる。
  if (!match || match[0] !== text) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isNewer(latest: string, current: string): boolean {
  const next = parseVersion(latest);
  const now = parseVersion(current);
  if (!next || !now) return false;
  for (const index of [0, 1, 2] as const) {
    if (next[index] !== now[index]) return next[index] > now[index];
  }
  return false;
}

/** 配る版の枝の名前。既定は release。先行の枝 next などを環境変数 UPDATE_BRANCH で選ぶ。形が不正なら release に戻す。 */
export function safeBranch(branch: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(branch) && !branch.includes('..') ? branch : 'release';
}

export function latestVersionUrl(upstream: string, branch = 'release'): string | null {
  if (upstream.match(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/)?.[0] !== upstream) return null;
  return `https://raw.githubusercontent.com/${upstream}/${safeBranch(branch)}/package.json`;
}

export function readLatestFromPackageJson(json: unknown): string | null {
  if (!json || typeof json !== 'object' || Array.isArray(json) || !('version' in json)) return null;
  return typeof json.version === 'string' && parseVersion(json.version) ? json.version : null;
}

export function updateLinks(upstream: string, repoUrl: string, branch = 'release'): { update: string; changelog: string } {
  const ref = safeBranch(branch);
  const source = latestVersionUrl(upstream) ? upstream : 'HachiMitsuki/xandurbolte-app';
  const validRepo = repoUrl.match(/^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/?$/)?.[0] === repoUrl;
  return {
    update: validRepo ? `${repoUrl.replace(/\/$/, '')}/tree/${ref}` : `https://github.com/${source}/blob/${ref}/UPDATING.md`,
    changelog: `https://github.com/${source}/blob/${ref}/CHANGELOG.md`,
  };
}

export function readUpdateCache(storage: UpdateStorage, now = Date.now()): UpdateCache | null {
  try {
    const value: unknown = JSON.parse(storage?.getItem(cacheKey) ?? 'null');
    if (!value || typeof value !== 'object' || !('checked_at' in value) || !('latest' in value)) return null;
    if (typeof value.checked_at !== 'string') return null;
    const checkedAt = Date.parse(value.checked_at);
    const age = now - checkedAt;
    if (!Number.isFinite(age) || age < 0 || age >= cacheLifetime || new Date(checkedAt).toISOString() !== value.checked_at) return null;
    if (value.latest !== null && (typeof value.latest !== 'string' || !parseVersion(value.latest))) return null;
    return { checked_at: value.checked_at, latest: value.latest };
  } catch { return null; }
}

export function saveUpdateCache(storage: UpdateStorage, latest: string | null, now = Date.now()): void {
  try {
    storage?.setItem(cacheKey, JSON.stringify({ checked_at: new Date(now).toISOString(), latest }));
  } catch { /* 記憶できなくても画面は止めない */ }
}

export function readDismissedVersion(storage: UpdateStorage): string | null {
  try {
    const value = storage?.getItem(dismissedKey) ?? null;
    return value !== null && parseVersion(value) ? value : null;
  } catch { return null; }
}

export function saveDismissedVersion(storage: UpdateStorage, version: string): void {
  try { storage?.setItem(dismissedKey, version); } catch { /* 記憶できなくても帯は閉じられる */ }
}

export function shouldShowBanner(current: string, latest: string | null, dismissed: string | null): boolean {
  return latest !== null && dismissed !== latest && isNewer(latest, current);
}

export function bannerText(current: string, latest: string): string {
  return `新しい版があります（今 ${current} → 最新 ${latest}）`;
}

export const updatePollInterval = 20_000;
export const updateWaitLimit = 10 * 60_000;
export type UpdateState =
  | { phase: 'idle' | 'applying' | 'ready' | 'timeout' }
  | { phase: 'waiting'; startedAt: number }
  | { phase: 'error'; message: string };
export type UpdateEvent =
  | { type: 'apply' }
  | { type: 'accepted'; result: 'started' | 'already'; now: number }
  | { type: 'status'; version: string | null; now: number }
  | { type: 'error'; message: string };

/** 時計・通信・DOM に触れず、操作と取得結果だけで次の状態を決める。 */
export function nextUpdateState(state: UpdateState, event: UpdateEvent, current: string): UpdateState {
  if (event.type === 'apply' && ['idle', 'error', 'timeout'].includes(state.phase)) return { phase: 'applying' };
  if (state.phase === 'applying') {
    if (event.type === 'accepted') return { phase: 'waiting', startedAt: event.now };
    if (event.type === 'error') return { phase: 'error', message: event.message };
  }
  if (state.phase === 'waiting' && event.type === 'status') {
    if (event.now - state.startedAt >= updateWaitLimit) return { phase: 'timeout' };
    if (event.version && isNewer(event.version, current)) return { phase: 'ready' };
  }
  return state;
}

export function updateActionView(canUpdate: boolean, state: UpdateState) {
  const manual = {
    description: 'Yuirelay を用意した人（ふつうは自分）が、GitHub の写しで「Sync fork」→「Update branch」を押すと、数分で新しくなります。',
    message: '', action: 'github' as 'github' | 'apply' | 'reload', label: '更新する（GitHub を開く）',
    disabled: false, poll: false, showGithub: false,
  };
  if (!canUpdate) return manual;
  const view = {
    ...manual,
    description: 'ボタンを押すと、GitHub の写しを最新にし、Cloudflare が自動で新しい版を出します（数分）。',
    action: 'apply' as const, label: '今すぐ更新する',
  };
  switch (state.phase) {
    case 'applying': return { ...view, message: '更新を依頼しています…', disabled: true };
    case 'waiting': return { ...view, message: '更新を始めました。数分で新しい版になります。', disabled: true, poll: true };
    case 'ready': return { ...view, message: '新しい版になりました。', action: 'reload' as const, label: '読み直す' };
    case 'timeout': return { ...view, message: 'まだ新しくなっていません。Cloudflare の組み立ての様子を確かめてください。' };
    case 'error': return { ...view, message: state.message, showGithub: true };
    default: return view;
  }
}
