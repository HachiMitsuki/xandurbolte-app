import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { oldReceiverKeyNote } from '../src/client/ai-view';
import { ConnectStart } from '../src/client/ConnectStart';
import { desktopHasSetup } from '../src/client/desktop-connect';
import { SetupDialog } from '../src/client/SetupDialog';

const noop = () => {};
const count = (html: string, part: string) => html.split(part).length - 1;
const dialog = () => renderToStaticMarkup(createElement(SetupDialog, { onConnected: noop, onLater: noop, onClose: noop, connectGoalId: 'goal', onOpenConnect: noop }));
const start = (view: 'idle' | 'code' | 'expired', desktop: boolean) => renderToStaticMarkup(createElement(ConnectStart, {
  view, desktop, expires: '2026-12-25T03:00:00.000Z', busy: false, onCopy: noop, onReceive: noop,
}));

describe('パソコン版の中では「セットアップを始める」を先に案内する', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('はじめの窓: パソコン版の中では指示文を案内しない', () => {
    vi.stubGlobal('window', { __XANDURBOLTE_DESKTOP__: { nonce: 'a'.repeat(64) } });
    const html = dialog();
    expect(html).toContain('開いて「セットアップを始める」を押すだけで');
    expect(html).toContain('PowerShell を自分で開く必要はありません。');
    expect(html).toContain('Codex を使う人も、このボタンです。');
    expect(html).not.toContain('指示文をコピー');
    expect(html).not.toContain('Mac');
  });

  it('はじめの窓: ふつうのブラウザでは今の文のまま', () => {
    const html = dialog();
    expect(html).toContain('開いて「指示文をコピー」を押し、自分の Claude Code に貼るだけで');
    expect(html).toContain('パソコン版（Windows）を使っているなら');
    expect(html).toContain('Mac');
  });

  it('つなぐ欄: パソコン版の中ではボタンが先で目立ち、コピーは控えめ', () => {
    for (const view of ['idle', 'code', 'expired'] as const) {
      const html = start(view, true);
      expect(html.indexOf('data-tour="connect-desktop"')).toBeLessThan(html.indexOf('data-tour="connect-copy"'));
      expect(html).toContain('<button class="goal-button primary" data-tour="connect-desktop"');
      expect(html).toContain('<button class="goal-button" data-tour="connect-copy"');
      expect(count(html, 'goal-button primary')).toBe(1);
      expect(html).toContain('このボタンが使えないときは');
      expect(html).not.toContain('AI に貼って待っています');
    }
    expect(start('code', true)).toContain('つなぐ途中です。');
  });

  it('つなぐ欄: 署名と照合まで入ると書くのは、その画面を持つパソコン版だけ', () => {
    const html = (setup: boolean) => renderToStaticMarkup(createElement(ConnectStart, {
      view: 'idle', desktop: true, setup, expires: null, busy: false, onCopy: noop, onReceive: noop }));
    expect(html(true)).toContain('依頼の署名・照合を、順番に入れます');
    expect(html(true)).toContain('依頼の署名と照合は入りません');
    expect(html(false)).not.toContain('照合');
    const nonce = 'a'.repeat(64);
    expect(desktopHasSetup({ __XANDURBOLTE_DESKTOP__: { v: 3, sign: true, setup: true, nonce } })).toBe(true);
    for (const old of [undefined, {}, { __XANDURBOLTE_DESKTOP__: { v: 2, sign: true, nonce } }, { __XANDURBOLTE_DESKTOP__: { setup: true } }]) {
      expect(desktopHasSetup(old)).toBe(false);
    }
  });

  it('つなぐ欄: ふつうのブラウザはコピーだけ', () => {
    for (const view of ['idle', 'code', 'expired'] as const) {
      const html = start(view, false);
      expect(html).not.toContain('data-tour="connect-desktop"');
      expect(html).toContain('data-tour="connect-copy"');
      expect(html).toContain('パソコン版（Windows）をダウンロード');
    }
    expect(start('code', false)).toContain('AI に貼って待っています');
  });

  it('前の版の鍵らしい物だけに一言を出す', () => {
    expect(oldReceiverKeyNote({ name: '受け取り役（家のPC）', machine_id: null })).toContain('取り消してください');
    expect(oldReceiverKeyNote({ name: '受け取り役（家のPC）', machine_id: 'm' })).toBeNull();
    expect(oldReceiverKeyNote({ name: '事務所PC の Claude Code', machine_id: null })).toBeNull();
  });
});
