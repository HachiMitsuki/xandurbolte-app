export type ThemePreference = 'light' | 'dark' | 'system';
type Theme = 'light' | 'dark';
export const THEME_STORAGE_KEY = 'xandurbolte.theme';
export const THEME_CHOICES = [
  { value: 'light', label: '白', description: '明るい背景に濃い文字' },
  { value: 'dark', label: '黒', description: '暗い背景に明るい文字' },
  { value: 'system', label: '端末に合わせる', description: '端末の設定に合わせて切り替え' },
] as const;

const darkQuery = '(prefers-color-scheme: dark)';
const themeChange = 'xandurbolte-theme-change';

export function parseThemePreference(value: unknown): ThemePreference {
  return value === 'dark' || value === 'system' ? value : 'light';
}

export function readThemePreference(storage?: Pick<Storage, 'getItem'> | null): ThemePreference {
  try { return parseThemePreference(storage?.getItem(THEME_STORAGE_KEY)); }
  catch { return 'light'; }
}

export function saveThemePreference(storage: Pick<Storage, 'setItem'> | null | undefined, pref: ThemePreference) {
  try { storage?.setItem(THEME_STORAGE_KEY, pref); }
  catch { /* 保存できない場合も、このタブには反映する。 */ }
}

export function resolveTheme(pref: ThemePreference, systemDark: boolean): Theme {
  return pref === 'system' ? (systemDark ? 'dark' : 'light') : pref;
}

export function applyTheme(root: Pick<HTMLElement, 'dataset'>, theme: Theme) {
  root.dataset.theme = theme;
}

// localStorage は、取り出すだけで例外になることもある。
function storageOf(win?: Window) {
  try { return win?.localStorage; }
  catch { return undefined; }
}

export function chooseTheme(win: Window, pref: ThemePreference) {
  saveThemePreference(storageOf(win), pref);
  // storage イベントは選んだタブには届かない。保存できなかったときも選んだ値を渡す。
  win.dispatchEvent(new CustomEvent(themeChange, { detail: pref }));
}

// 設定を開き直したときも、保存できなかった選択と画面の色がずれないようにする。
const activePreferences = new WeakMap<Window, ThemePreference>();

function selectedPreference(win?: Window) {
  return win ? activePreferences.get(win) ?? readThemePreference(storageOf(win)) : 'light';
}

export function initialTheme() {
  const win = typeof window === 'undefined' ? undefined : window;
  const pref = selectedPreference(win);
  return { pref, theme: resolveTheme(pref, win?.matchMedia?.(darkQuery).matches ?? false) };
}

// 画面全体と、設定を開いている間の選択欄で同じ合図を受け取る。
export function watchTheme(win: Window, update: (state: ReturnType<typeof initialTheme>) => void) {
  const media = win.matchMedia?.(darkQuery);
  let pref = selectedPreference(win);
  const refresh = () => update({ pref, theme: resolveTheme(pref, media?.matches ?? false) });
  const onStorage = (event: StorageEvent) => {
    if (event.key !== THEME_STORAGE_KEY && event.key !== null) return;
    pref = readThemePreference(storageOf(win));
    refresh();
  };
  const onChoice = (event: Event) => {
    pref = parseThemePreference((event as CustomEvent).detail);
    refresh();
  };
  media?.addEventListener?.('change', refresh);
  win.addEventListener('storage', onStorage);
  win.addEventListener(themeChange, onChoice);
  refresh();
  return () => {
    media?.removeEventListener?.('change', refresh);
    win.removeEventListener('storage', onStorage);
    win.removeEventListener(themeChange, onChoice);
  };
}

export function startThemeSync(win?: Window | null) {
  if (!win) return () => {};
  const stop = watchTheme(win, ({ pref, theme }) => {
    activePreferences.set(win, pref);
    applyTheme(win.document.documentElement, theme);
  });
  return () => {
    stop();
    activePreferences.delete(win);
  };
}
