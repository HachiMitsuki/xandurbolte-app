import { codexBrowserNote, desktopButtonLabel, desktopButtonNote, desktopSetupNote, pasteLead } from '../shared/connect-guide';
import { hhmm } from './connect-view';

/**
 * つなぎ始める前（idle・code・expired）の案内とボタン。パソコン版の中では「セットアップを始める」を先に、
 * ふつうのブラウザでは指示文のコピーを出す。
 */
export function ConnectStart({ view, desktop, setup = false, expires, busy, onCopy, onReceive }: {
  view: 'idle' | 'code' | 'expired'; desktop: boolean;
  /** 署名と照合まで入れる画面を持つパソコン版か。 */
  setup?: boolean; expires: string | null; busy: boolean; onCopy: () => void; onReceive: () => void;
}) {
  const copyButton = (label: string, primary = true) => <button className={`goal-button${primary ? ' primary' : ''}`} data-tour="connect-copy" disabled={busy} onClick={onCopy}>{label}</button>;
  const again = view === 'idle' ? '指示文をコピー' : 'もう一度コピー';
  if (desktop) return <>
    {view === 'code' && expires && <p role="status">つなぐ途中です。入れ終わっていなければ、下のボタンをもう一度押してください（{hhmm(expires)} までに終わらなければ、また最初から始められます）。</p>}
    {view === 'expired' && <p role="status">前に始めたつなぐ手順は、期限が切れました。下のボタンで、もう一度始められます。</p>}
    <div className="connect-desktop">
      <div className="goal-actions"><button className="goal-button primary" data-tour="connect-desktop" disabled={busy} onClick={onReceive}>{desktopButtonLabel}（パソコン版）</button></div>
      <p className="muted">{setup ? desktopSetupNote : desktopButtonNote}</p></div>
    <p className="muted">このボタンが使えないときは、指示文を自分の Claude Code に貼る方法もあります{setup ? '（依頼の署名と照合は入りません）' : ''}。</p>
    <div className="goal-actions">{copyButton(again, false)}</div></>;
  // ふつうのブラウザでは、Codex の人にパソコン版のボタンを案内する（指示文は Claude Code だけ）。
  const codex = <p className="muted connect-codex">{codexBrowserNote} <a href="/downloads/Xandurbolte_x64-setup.exe" download>パソコン版（Windows）をダウンロード</a></p>;
  if (view === 'idle') return <>
    <p>{pasteLead}</p>
    <p className="muted">貼ると AI が「住所はいつもの住所か」を 1 回聞き、「実行してよいか」を数回聞きます。内容を見て許可してください。</p>
    <div className="goal-actions">{copyButton(again)}</div>{codex}</>;
  if (view === 'code') return expires && <>
    <p role="status">AI に貼って待っています（{hhmm(expires)}まで使えます）</p>
    <p className="muted">もう一度コピーすると新しい鍵になり、前の鍵は使えなくなります。</p>
    <div className="goal-actions">{copyButton(again, false)}</div>{codex}</>;
  return <><p role="status">指示文の期限が切れました</p><div className="goal-actions">{copyButton(again)}</div>{codex}</>;
}
