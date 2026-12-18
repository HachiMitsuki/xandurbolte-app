import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { connectGoalBody } from '../src/shared/connect-goal';
import {
  addByDesktopStep, codexBrowserNote, codexMacNote, copiedNote, desktopButtonLabel, desktopButtonNote, pasteLead,
} from '../src/shared/connect-guide';

// 2026-12-18 の決め: 指示文を貼る先は Claude Code だけ。Codex の人には、Windows のパソコン版の
// 「このパソコンで受け取る」だけを案内する。Codex だけの Mac はいまはつなげないと正直に書く。
const pasteToCodex = /Codex\s*に貼(る|って)(?!と)|か\s*Codex\s*に貼/;

describe('つなぐ案内の文（Codex の人はパソコン版のボタンだけ）', () => {
  it('指示文の道は Claude Code だけに向ける', () => {
    expect(pasteLead).toContain('自分の Claude Code に貼る');
    expect(pasteLead).not.toContain('Codex');
    expect(copiedNote()).toContain('自分の Claude Code に貼ってください');
    expect(copiedNote(true)).toContain('足したいパソコンの Claude Code に貼ってください');
    for (const text of [pasteLead, copiedNote(), copiedNote(true)]) expect(text).not.toMatch(pasteToCodex);
  });

  it('Codex の人にはパソコン版のボタンを案内し、指示文を貼らせない', () => {
    expect(desktopButtonLabel).toBe('このパソコンで受け取る');
    expect(codexBrowserNote).toContain('Windows のパソコン版でこの画面を開き「このパソコンで受け取る」を押してください');
    expect(codexBrowserNote).toContain('Codex に指示文を貼ると、Codex の安全の仕組みに止められて入れられません');
    expect(desktopButtonNote).toContain('Codex を使う人はこちらです');
    expect(addByDesktopStep).toContain('「このパソコンで受け取る」を押す。Codex を使うパソコンは、こちらだけです');
    for (const text of [codexBrowserNote, desktopButtonNote, addByDesktopStep]) expect(text).not.toMatch(pasteToCodex);
  });

  it('Codex だけの Mac はいまはつなげないと書く（ふつうのブラウザの案内にも入る）', () => {
    expect(codexMacNote).toContain('Mac にはパソコン版が無いので、Codex だけの Mac はいまはつなげません');
    expect(codexBrowserNote).toContain(codexMacNote);
  });

  it('「PCとつなぐ」ゴールの本文も同じ案内になる', () => {
    expect(connectGoalBody).toContain('指示文をコピーして自分の Claude Code に貼ると');
    expect(connectGoalBody).toContain('Codex を使う人は、指示文ではなく、Windows のパソコン版でこのゴールを開き「このパソコンで受け取る」を押してください');
    expect(connectGoalBody).toContain(codexMacNote);
    expect(connectGoalBody).not.toMatch(pasteToCodex);
  });

  it('画面の部品のどこにも「Codex に貼る」案内が残っていない', () => {
    const dir = new URL('../src/client/', import.meta.url);
    const files = readdirSync(dir).filter((name) => /\.(tsx?|css)$/.test(name));
    // 当たるはずの物で確かめてから 0 件を信じる（ファイルを読めていなければ 0 件になってしまうため）
    expect(files).toContain('ConnectPanel.tsx');
    expect(files).toContain('MachinePanel.tsx');
    expect(files).toContain('SetupDialog.tsx');
    const hits = files.filter((name) => pasteToCodex.test(readFileSync(new URL(name, dir), 'utf8')));
    expect(hits).toEqual([]);
    expect(pasteToCodex.test('自分の Claude Code か Codex に貼ってください')).toBe(true);
  });
});
