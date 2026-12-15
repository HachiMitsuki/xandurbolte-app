import { useState } from 'react';
import { copyDoneText, copyFailText, serverAddress } from './signup-view';

/**
 * パソコン版（Windows）のダウンロードと、アプリの最初の画面に入れるサーバーの住所（コピーつき）。
 * ログイン前の画面（variant="card"）と、ログイン後の左下（variant="sidebar"）で使う。
 */
export function DesktopDownload({ variant, id }: { variant: 'card' | 'sidebar'; id: string }) {
  const [copied, setCopied] = useState('');
  const address = serverAddress(location.origin);
  async function copy() {
    setCopied('');
    try { await navigator.clipboard.writeText(address); setCopied(copyDoneText); }
    catch { setCopied(copyFailText); }
  }
  const hintId = `${id}-hint`;
  const addressId = `${id}-address`;
  const link = <a className="desktop-download-link" href="/downloads/Xandurbolte_x64-setup.exe" download aria-describedby={hintId}>
    {variant === 'card' ? '⬇ パソコン版（Windows）をダウンロード' : '⬇ パソコン版をダウンロード'}</a>;
  const server = <div className="server-address">
    <p className="server-address-lead">アプリを開いたら、最初の画面にこの住所を入れてください。</p>
    <div className="server-address-row">
      <code id={addressId} className="server-address-value" tabIndex={0} aria-label="サーバーの住所">{address}</code>
      <button className="server-address-copy" type="button" aria-describedby={addressId} onClick={() => { void copy(); }}>コピー</button>
    </div>
    <p className="server-address-status" role="status">{copied}</p>
  </div>;
  if (variant === 'sidebar') return <div className="desktop-download">
    {link}
    <small id={hintId}>Windows 用・約 3MB。警告が出たら「保持する」→「詳細情報」→「実行」</small>
    {server}
  </div>;
  return <section className="desktop-download-card" aria-label="パソコン版">
    {link}
    <small id={hintId} className="field-hint">Windows 用・約 3MB。警告が出たら「保持する」→「詳細情報」→「実行」</small>
    {server}
  </section>;
}
