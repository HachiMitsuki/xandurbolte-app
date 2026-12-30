import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import guide from '../GUIDE.md?raw';
import { GuideScreen, guideHeadings } from '../src/client/GuideScreen';
import { guideHash, guideLabel, isGuideHash, sectionFromHash, sections } from '../src/client/nav-view';
import { termsRequiredText } from '../src/client/signup-view';
import { desktopButtonLabel } from '../src/shared/connect-guide';
import { connectGoalTitle } from '../src/shared/connect-goal';
import { requestStatusLabels } from '../src/shared/claude-requests';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
/** 画面と受け取り役の文が入っている所を、全部つなげた文。 */
const screens = () => Object.values(import.meta.glob<string>(['../src/**/*.{ts,tsx}', '../desktop/dist/*.{js,html}',
  '../desktop/src-tauri/src/**/*.rs', '../receiver-rs/src/**/*.rs'], { query: '?raw', import: 'default', eager: true })).join('\n');
/** Yuirelay のコードにそのままの形では無い「」。左の文を足すときは、右のどれかだと確かめてから。 */
const outside = new Set([
  // Windows・ブラウザ・人間かどうかの確かめの枠の文字
  '成功しました！', '詳細表示', 'Windows によって PC が保護されました', 'キャンセル', '時刻と言語', 'インストールされているアプリ',
  // 画面では、途中でリンクになる・つないで作る・名前が入る文字
  '利用規約とプライバシーの案内に同意する', 'パスワードの間違いが続いたので、…', 'AI などが書いた依頼に署名する前に', '受け取り役（パソコンの名前）', '6 連絡先',
  // 画面の文字ではない、ふつうのことば
  'よく知らないファイル', '自動モード', 'この依頼は本人が頼んだ物', 'こうなったら、うれしい',
]);

describe('初めての人の案内（GUIDE.md・#/guide）', () => {
  it('#/guide だけを案内の住所として読み、ほかの欄の住所と混ぜない', () => {
    expect(isGuideHash(guideHash)).toBe(true);
    expect(isGuideHash('#/guide/')).toBe(true);
    expect(isGuideHash('#/guides')).toBe(false);
    expect(isGuideHash('#/goals')).toBe(false);
    expect(isGuideHash('')).toBe(false);
    // 案内を閉じて戻る先（#/today）は今日のToDo の欄。
    expect(sectionFromHash('#/today')).toBe('今日のToDo');
  });

  it('案内のページは GUIDE.md の見出しを出し、もどるリンクを持つ', () => {
    const html = renderToStaticMarkup(createElement(GuideScreen));
    expect(html).toContain('<h1>Yuirelay の使い方</h1>');
    expect(html).toContain('href="#/today"');
    expect(html).toContain('<table>');
    expect(html).not.toMatch(/<script\b/i);
  });

  it('もくじは、案内の大きな見出しと同じ数・同じ順で並ぶ', () => {
    const html = renderToStaticMarkup(createElement(GuideScreen));
    const article = html.slice(html.indexOf('<article'));
    expect([...article.matchAll(/<h2>(.*?)<\/h2>/g)].map((found) => found[1])).toEqual(guideHeadings);
    expect(new Set(guideHeadings).size).toBe(guideHeadings.length);
    for (const heading of guideHeadings) expect(html).toContain(`<button type="button">${heading}</button>`);
    // 配ったパソコン版の画面と、アカウントを消す画面・パソコンを外す画面・README が、この名前で案内している。
    for (const heading of ['このパソコンで署名できないとき', 'やめるとき', '止まったとき・赤い字が出たとき']) expect(guideHeadings).toContain(heading);
    expect(read('desktop/dist/connect.js')).toContain('使い方の「このパソコンで署名できないとき」');
    expect(read('src/client/ConnectPanel.tsx')).toContain('「止まったとき・赤い字が出たとき」');
  });

  it('ログインしたあとは、メニューを残したまま同じ窓で開く', () => {
    const html = renderToStaticMarkup(createElement(GuideScreen, { inside: true }));
    expect(html).not.toContain('<main');
    expect(html).not.toContain('Yuirelay にもどる');
    expect(html).toContain('<h1>Yuirelay の使い方</h1>');
    const app = read('src/client/App.tsx');
    const link = /<a className=\{`nav-button guide-nav[^>]*>/.exec(app)?.[0];
    expect(link).toContain('href={guideHash}');
    // target を付けると、パソコン版の窓ではなく、いつものブラウザで開いてしまう。
    expect(link).not.toContain('target');
    expect(app).toContain('if (guideOpen && !user) return <GuideScreen />;');
    expect(app).toContain('guideOpen ? <GuideScreen inside /> :');
    expect(guide).toContain(`左のメニューの「${guideLabel}」`);
  });

  // はじめての人が、命令を打つ所で止まらないようにする（貼る文は、AI に頼む文だけ）。連絡先のメールも載せない。
  it('命令を打たせる手順と、メールアドレスが無い', () => {
    expect(guide).not.toMatch(/```|PowerShell|ターミナル|コマンドプロンプト|\birm\b|\biex\b|claude (?:auth|mcp|remote-control)|codex login|git merge|\$env:|--protect|--team-goals/i);
    expect(guide).not.toMatch(/[\w.+-]+@[\w-]+\.\w+|mailto:/);
    // 受け取り役を外す指定は、Claude Code に貼って頼む文（引用の行）の中にだけある。
    for (const line of guide.split(/\r?\n/).filter((text) => text.includes('--'))) if (!/^\|[ -|]+\|$/.test(line)) expect(line).toMatch(/^\s*> /);
  });

  it('案内の「」の言葉は、今の画面のどこかに同じ文字である', () => {
    const all = screens();
    const missing = [...new Set([...guide.matchAll(/「([^「」]+)」/g)].map((found) => found[1]!))]
      .filter((name) => !outside.has(name) && !guideHeadings.includes(name))
      .filter((name) => name.split(/…|（名前）/).some((part) => !all.includes(part)));
    expect(missing).toEqual([]);
  });

  it('セットアップの段の名前が、パソコン版の画面と同じ順で並ぶ', () => {
    const steps = /var steps = \[(.*?)\];/.exec(read('desktop/dist/connect.js'))![1]!.split(', ').map((step) => step.slice(1, -1));
    expect(steps).toHaveLength(7);
    expect([...guide.matchAll(/^\| (\d) (.+?) \|/gm)].map((found) => `${found[1]} ${found[2]}`)).toEqual(steps.map((step, index) => `${index + 1} ${step}`));
  });

  // 画面の文字を変えたら、案内も直す（初めての人は案内の文字を画面で探すため）。
  it('案内に書いたボタン・欄の名前が、今の画面の文字と同じ', () => {
    expect(guide).toContain(`「${desktopButtonLabel}（パソコン版）」`);
    expect(guide).toContain(`「${connectGoalTitle}」`);
    expect(guide).toContain(`「${termsRequiredText}」`);
    for (const section of ['今日のToDo', 'ゴール', 'AI の口'] as const) {
      expect(sections).toContain(section);
      expect(guide).toContain(`「${section}」`);
    }
    for (const status of ['queued', 'running', 'done', 'waiting', 'failed'] as const) {
      expect(guide).toContain(`「${requestStatusLabels[status]}」`);
    }
  });

  // 受け取り役の守りを変えたら、案内の「このとき何が入るか」と手順 8 も直す（初めての人は、AI がどこまで
  // できるかを案内で知るため。Codex がネットにつながらないことを知らないと、失敗のわけが分からない）。
  it('案内に書いた AI の守りが、受け取り役の作りと同じ', () => {
    const claude = readFileSync(new URL('../receiver-rs/src/claude.rs', import.meta.url), 'utf8');
    const codex = readFileSync(new URL('../receiver-rs/src/codex.rs', import.meta.url), 'utf8');
    // Claude Code は自動モード（--permission-mode auto）で動かす。
    expect(claude).toMatch(/"--permission-mode"\.into\(\),\s*"auto"\.into\(\)/);
    expect(guide).toContain('「自動モード」で動きます');
    // Codex は、ふだんは作業用のフォルダにだけ書けて、ネットにつながらない囲い（--sandbox workspace-write）で動かす。
    expect(codex).toMatch(/_ => vec!\["--sandbox"\.into\(\), "workspace-write"\.into\(\)\]/);
    expect(guide).toContain('「サンドボックス」の中で動きます');
    expect(guide).toContain('インターネットにはつながりません');
  });

  // 画面に無いメニューを案内すると、初めての人はそこで止まる。セットアップの画面があるのはパソコン版 0.4.0 から。
  // 配る版が 0.4.0 になると、ここが落ちて、案内の差し替え（docs/in-app-setup.md の「出す順番」）を忘れない。
  it('配っているパソコン版でできることだけを案内する', () => {
    expect(guide).not.toMatch(/Android|アンドロイド|スマホ版/);
    const { version } = JSON.parse(readFileSync(new URL('../public/downloads/latest.json', import.meta.url), 'utf8')) as { version: string };
    const [major, minor] = version.split('.').map(Number) as [number, number];
    const setup = major > 0 || minor >= 4;
    for (const part of ['「変える・外す」', '「署名待ち」で 1 件届きます', '**依頼の署名**']) expect(guide.includes(part), part).toBe(setup);
    if (!setup) expect(guide).not.toContain('依頼の署名');
  });
});
