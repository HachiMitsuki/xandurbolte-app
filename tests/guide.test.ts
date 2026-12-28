import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import guide from '../GUIDE.md?raw';
import { GuideScreen } from '../src/client/GuideScreen';
import { guideHash, isGuideHash, sectionFromHash, sections } from '../src/client/nav-view';
import { termsRequiredText } from '../src/client/signup-view';
import { desktopButtonLabel } from '../src/shared/connect-guide';
import { connectGoalTitle } from '../src/shared/connect-goal';
import { requestStatusLabels } from '../src/shared/claude-requests';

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
    expect(html).toContain('<h1>Yuirelay をはじめて使う（Windows のパソコン版）</h1>');
    expect(html).toContain('href="#/today"');
    expect(html).toContain('<table>');
    expect(html).not.toMatch(/<script\b/i);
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
