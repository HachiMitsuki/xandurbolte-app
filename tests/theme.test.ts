import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ThemeSettings } from '../src/client/ThemeSettings';
import {
  applyTheme, chooseTheme, parseThemePreference, readThemePreference, resolveTheme,
  saveThemePreference, startThemeSync, THEME_STORAGE_KEY, watchTheme,
} from '../src/client/theme';

function fakeBrowser(saved: string | null, dark = false) {
  const media = Object.assign(new EventTarget(), { matches: dark });
  const root = { dataset: {} as DOMStringMap };
  const storage = {
    getItem: (key: string) => key === THEME_STORAGE_KEY ? saved : null,
    setItem(key: string, value: string) { if (key === THEME_STORAGE_KEY) saved = value; },
  };
  const win = Object.assign(new EventTarget(), {
    document: { documentElement: root },
    localStorage: storage,
    matchMedia: (query: string) => {
      expect(query).toBe('(prefers-color-scheme: dark)');
      return media;
    },
  }) as unknown as Window;
  function changeSystem(matches: boolean) {
    media.matches = matches;
    media.dispatchEvent(new Event('change'));
  }
  function changeStorage(value: string, key = THEME_STORAGE_KEY) {
    storage.setItem(key, value);
    win.dispatchEvent(Object.assign(new Event('storage'), { key }));
  }
  return { win, root, storage, changeSystem, changeStorage };
}

describe('このブラウザの画面の色', () => {
  it('未設定・不正な値・読み出せない場合は白を使い、書き込めなくても止まらない', () => {
    expect(THEME_STORAGE_KEY).toBe('xandurbolte.theme');
    for (const value of [undefined, null, '', 'DARK', 'auto', 1, {}]) {
      expect(parseThemePreference(value)).toBe('light');
    }
    const denied = () => { throw new Error('denied'); };
    expect(readThemePreference({ getItem: denied })).toBe('light');
    expect(() => saveThemePreference({ setItem: denied }, 'dark')).not.toThrow();
    expect(() => startThemeSync(undefined)()).not.toThrow();
    const { win, root } = fakeBrowser('dark');
    Object.defineProperty(win, 'localStorage', { get: denied });
    Object.defineProperty(win, 'matchMedia', { value: undefined });
    const stop = startThemeSync(win);
    expect(root.dataset.theme).toBe('light');
    chooseTheme(win, 'dark');
    expect(root.dataset.theme).toBe('dark');
    const close = watchTheme(win, ({ pref }) => expect(pref).toBe('dark'));
    close();
    stop();
  });

  it('白・黒の指定は端末に左右されず、端末に合わせる場合だけ明暗を追う', () => {
    const root = { dataset: {} as DOMStringMap };
    for (const dark of [false, true]) {
      expect(resolveTheme('light', dark)).toBe('light');
      expect(resolveTheme('dark', dark)).toBe('dark');
      const theme = resolveTheme('system', dark);
      expect(theme).toBe(dark ? 'dark' : 'light');
      applyTheme(root, theme);
      expect(root.dataset.theme).toBe(theme);
    }
  });

  it('起動時・端末・別のタブ・このタブの変更を反映し、解除後は追わない', () => {
    const { win, storage, root, changeSystem, changeStorage } = fakeBrowser('system', true);
    const stop = startThemeSync(win);
    expect(root.dataset.theme).toBe('dark');
    changeSystem(false);
    expect(root.dataset.theme).toBe('light');
    saveThemePreference(storage, 'dark');
    changeStorage('x', 'other');
    expect(root.dataset.theme).toBe('light');
    changeStorage('dark');
    expect(root.dataset.theme).toBe('dark');
    changeSystem(true);
    changeSystem(false);
    expect(root.dataset.theme).toBe('dark');
    chooseTheme(win, 'system');
    expect(readThemePreference(storage)).toBe('system');
    expect(root.dataset.theme).toBe('light');
    stop();
    changeSystem(true);
    expect(root.dataset.theme).toBe('light');
    changeStorage('dark');
    expect(root.dataset.theme).toBe('light');
    chooseTheme(win, 'dark');
    expect(root.dataset.theme).toBe('light');
  });
});

describe('画面の色のカード', () => {
  it('window がなくても白を選んだ状態で描ける', () => {
    const html = renderToStaticMarkup(createElement(ThemeSettings));
    expect(html.match(/<input[^>]*checked[^>]*>/)?.[0]).toContain('value="light"');
  });

  it('3 つのラジオは同じ組に属し、保存したものだけが選ばれる', () => {
    for (const pref of ['light', 'dark', 'system']) {
      vi.stubGlobal('window', fakeBrowser(pref, true).win);
      try {
        const html = renderToStaticMarkup(createElement(ThemeSettings));
        const radios = html.match(/<input[^>]*type="radio"[^>]*>/g) ?? [];
        expect(radios).toHaveLength(3);
        for (const label of ['白', '黒', '端末に合わせる']) expect(html).toContain('>' + label + '<');
        for (const radio of radios) expect(radio).toContain('name="theme"');
        const checked = radios.filter((radio) => radio.includes('checked'));
        expect(checked).toHaveLength(1);
        expect(checked[0]).toContain('value="' + pref + '"');
        expect(html.includes('いまは黒です')).toBe(pref === 'system');
      } finally { vi.unstubAllGlobals(); }
    }
  });
});

const read = (file: string) => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const css = read('src/client/styles.css').replace(/\/\*[\s\S]*?\*\//g, '');
const roots = css.match(/:root\s*\{[^}]*\}/g) ?? [];
const overrides = css.match(/:root\[data-theme="dark"\]\s*\{[^}]*\}/g) ?? [];

function variables(block: string): Record<string, string> {
  return Object.fromEntries([...block.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value]));
}
const light = variables(roots.join('\n'));
const dark = variables(overrides.join('\n'));

describe('配色の決まり', () => {
  const rules = css.replace(/:root(?:\[data-theme="dark"\])?\s*\{[^}]*\}/g, '');

  it('変数を決める塊の外の規則に data-theme を使わない', () => {
    expect(rules).not.toContain('data-theme');
  });

  it('黒で置き換える色は状態の色を含めて 1 か所にまとめる', () => {
    expect(roots).toHaveLength(2);
    expect(overrides).toHaveLength(1);
    expect(roots[0]).toContain('color-scheme: light;');
    expect(overrides[0]).toContain('color-scheme: dark;');
    const names = [
      'ink', 'base', 'surface', 'steel', 'on-steel', 'avatar-ink', 'lime-soft', 'lime-hover',
      'line', 'line-strong', 'muted', 'disabled-ink', 'hover-tint', 'hover-tint-weak', 'backdrop',
      'sidebar-bg', 'sidebar-edge', 'active-ring', 'doing-line', 'none-ink', 'none-soft', 'none-line',
      'done-title', 'on-wait', 'on-fail', 'wait-ink', 'wait-soft', 'wait-line', 'doing-soft',
      'done-ink', 'done-mark', 'fail-ink', 'fail-soft', 'fail-line',
      'logo-mark', 'logo-main', 'logo-accent',
    ];
    expect(Object.keys(dark).sort()).toEqual(names.sort());
    for (const name of names) {
      expect(light[name], name).toBeDefined();
      expect(dark[name], name).not.toBe(light[name]);
    }
    for (const name of ['navy', 'lime', 'on-lime', 'lime-ink', 'sidebar-ink', 'sidebar-focus']) {
      expect(light[name], name).toBeDefined();
      expect(dark[name], name).toBeUndefined();
    }
  });

  it('変数と見本を除き、配色の切り替えを妨げる固定色を使わない', () => {
    expect(css).not.toMatch(/--(?:white|paper)\s*:/);
    const withoutSwatches = rules.replace(/\.theme-swatch(?:-(?:light|dark|system))?\s*\{[^}]*\}/g, '');
    expect(withoutSwatches).not.toMatch(/var\(\s*--(?:white|paper|navy)\s*\)|#[\da-f]{3,8}\b|rgb\(\s*(?:23\s+42\s+55|55\s+103\s+121)\b/i);
  });
});

// CSS の半透明な文字は sRGB で下地に重ねてから、WCAG の相対輝度に変換する。
function channels(color: string, background?: number[]) {
  if (/^#[\da-f]{6}$/i.test(color)) return [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
  const match = color.match(/^rgb\((\d+) (\d+) (\d+) \/ (\d+)%\)$/);
  if (!match || !background) throw new Error('色を読めません ' + color);
  const alpha = Number(match[4]) / 100;
  return background.map((base, i) => alpha * Number(match[i + 1]) + (1 - alpha) * base);
}

function luminance(rgb: number[]) {
  const linear = rgb.map((channel) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

function checkContrast(colors: Record<string, string>, pairs: string[], minimum: number) {
  for (const pair of pairs) {
    const [fg, bg] = pair.split('/');
    const base = channels(colors[bg!]!);
    const a = luminance(base);
    const b = luminance(channels(colors[fg!]!, base));
    expect((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), pair).toBeGreaterThanOrEqual(minimum);
  }
}

describe('文字や印と地のコントラスト', () => {
  const textPairs = [
    'ink/surface', 'ink/base', 'muted/surface', 'muted/base', 'steel/surface', 'steel/base',
    'steel/doing-soft', 'on-steel/steel', 'avatar-ink/steel', 'on-lime/lime', 'lime-ink/lime', 'done-ink/lime-soft',
    'wait-ink/wait-soft', 'wait-ink/surface', 'on-wait/wait-ink', 'fail-ink/fail-soft',
    'fail-ink/surface', 'on-fail/fail-ink', 'none-ink/none-soft', 'done-title/surface', 'done-title/base',
    // ロゴ（Logo.tsx）は小さな字と同じ目安。左の欄はいつも濃い色なので、黒い背景用の色（lime・logo-on-dark-main）で見る
    'logo-mark/surface', 'logo-mark/base', 'logo-main/surface', 'logo-main/base', 'logo-accent/surface', 'logo-accent/base',
    'lime/sidebar-bg', 'logo-on-dark-main/sidebar-bg',
  ];
  it('白の文字は 4.5 以上', () => checkContrast(light, textPairs, 4.5));
  it('黒の文字は 4.5 以上', () => checkContrast({ ...light, ...dark }, textPairs, 4.5));
  it('黒の印や線は 3 以上', () => {
    checkContrast({ ...light, ...dark }, [
      'steel/surface', 'lime/surface', 'wait-line/surface', 'fail-line/surface', 'done-mark/surface',
    ], 3);
  });
});

describe('最初の描画', () => {
  const script = read('public/theme-init.js');
  it('head の先頭のスクリプトで React より先に色を決める', () => {
    const html = read('index.html');
    const head = html.match(/<head>[\s\S]*?<\/head>/)?.[0] ?? '';
    expect(head.match(/<script[^>]*><\/script>/)?.[0]).toBe('<script src="/theme-init.js"></script>');
    expect(html.indexOf('/src/client/main.tsx')).toBeGreaterThan(html.indexOf('/theme-init.js'));
    for (const word of [THEME_STORAGE_KEY, 'dark', 'system', 'prefers-color-scheme']) expect(script).toContain(word);
  });

  it('初期化用のスクリプトと React の起動後で同じ色になる', () => {
    for (const saved of [null, 'other', 'light', 'dark', 'system']) {
      for (const systemDark of [false, true]) {
        const { win, root } = fakeBrowser(saved, systemDark);
        runInNewContext(script, { window: win, document: win.document });
        expect(root.dataset.theme).toBe(resolveTheme(parseThemePreference(saved), systemDark));
      }
    }
  });
});
