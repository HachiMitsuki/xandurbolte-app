import { useRef, useState, type FormEvent } from 'react';
import { codexMacNote, codexPasteStopped, desktopButtonLabel } from '../shared/connect-guide';
import type { CreatedApiKey } from '../shared/keys';
import { ApiError, keyApi } from './api';
import { GoalDialog } from './GoalDialog';
import { KeyOptions, readKeyOptions } from './KeyOptions';
import { keyNotice, mcpAddCommand } from './ai-view';
import { guideHash } from './nav-view';
import { useDesktopNonce } from './useDesktopNonce';

const message = (cause: unknown) => cause instanceof ApiError ? cause.message : '処理に失敗しました。もう一度お試しください。';

/**
 * 初めて開いたときに出す「Claude とつなぐ」流れ。
 * 「PCとつなぐ」ゴールがある人には、まずそのゴールを案内する（指示文を AI に貼るだけで、受け取り役と AI の口が
 * 一緒に入る・2026-12-18 に古い入れ方を片付けたとき）。AI の口だけをつなぎたい人は、下の鍵の流れに進める。
 * 鍵の流れ: 鍵を作る → Claude Code に打つ 1 行をコピー → つながったかの確かめ方 →（任意）パソコンを足す。
 */
export function SetupDialog({ onConnected, onLater, onClose, connectGoalId = null, onOpenConnect }: {
  onConnected: () => void; onLater: () => void; onClose: () => void; connectGoalId?: string | null; onOpenConnect?: () => void;
}) {
  const [keyOnly, setKeyOnly] = useState(false);
  const [name, setName] = useState('私の Claude Code');
  const [created, setCreated] = useState<CreatedApiKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const locked = useRef(false);
  const desktop = !!useDesktopNonce();
  const command = created ? mcpAddCommand(location.origin, created.secret) : '';
  const trimmed = name.trim();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked.current || created) return;
    locked.current = true; setBusy(true); setError('');
    try {
      const result = await keyApi.create(trimmed, readKeyOptions(event.currentTarget));
      setCreated(result);
      onConnected();
    } catch (cause) { setError(message(cause)); }
    finally { locked.current = false; setBusy(false); }
  }
  async function copy() {
    setCopied('');
    try { await navigator.clipboard.writeText(command); setCopied('1 行をコピーしました。Claude Code を開いて貼り付け、Enter を押してください。'); }
    catch { setCopied('コピーできませんでした。表示された文字を選んでコピーしてください。'); }
  }
  const close = () => { if (created) onClose(); else onLater(); };

  return <GoalDialog title={created ? 'あと 1 歩です' : 'Claude とつなぐ'} busy={busy} onClose={close}>
    {!created && connectGoalId && onOpenConnect && !keyOnly ? <div className="setup-flow">
      <p><strong>はじめは「PCとつなぐ」ゴールから。</strong>ゴールの木のいちばん上にあります。{desktop ? `開いて「${desktopButtonLabel}」を押すだけで` : '開いて「指示文をコピー」を押し、自分の Claude Code に貼るだけで'}、このパソコンで依頼を受け取る準備と AI の口（AI からゴールを読み書きする設定）が一緒に終わります。PowerShell を自分で開く必要はありません。</p>
      {desktop ? <p className="muted">Claude Code が無いパソコンでは、入れる所から案内します。Codex を使う人も、このボタンです。</p>
        : <p className="muted">パソコン版（Windows）を使っているなら、同じゴールの「{desktopButtonLabel}」でも入れられます。Codex を使う人は、こちらだけです（{codexPasteStopped}）。{codexMacNote}</p>}
      <p className="muted">順を追った手順は、<a href={guideHash} target="_blank" rel="noopener noreferrer">はじめての方への使い方の案内</a>にあります。</p>
      <div className="goal-actions dialog-actions">
        <button className="goal-button" type="button" onClick={onLater}>あとで</button>
        <button className="goal-button" type="button" onClick={() => setKeyOnly(true)}>AI の口だけつなぐ</button>
        <button className="goal-button primary" type="button" onClick={onOpenConnect}>「PCとつなぐ」を開く</button>
      </div>
    </div> : created ? <div className="key-secret setup-flow">
      <ol className="setup-steps" aria-label="つなぐまでの手順">
        <li className="is-done">① 鍵を作る</li><li className="is-next">② Claude Code に 1 行を打つ</li><li>③ つながったか確かめる</li><li>④ パソコンを足す（任意）</li>
      </ol>
      <div className="section-heading"><h3>② Claude Code に打つ 1 行</h3><button className="goal-button primary" type="button" onClick={() => { void copy(); }}>コピー</button></div>
      <pre tabIndex={0} aria-label="Claude Code に打つ1行"><code>{command}</code></pre>
      <p><strong>この画面を閉じると、鍵入りの 1 行は二度と表示されません。</strong>{keyNotice(created.key.can_request)}他の人に渡さないでください。</p>
      <p role="status">{copied}</p>
      <h3>③ つながったかの確かめ方</h3>
      <p>ターミナルで <code>claude mcp list</code> を打ち、xandurbolte（Yuirelay の AI の口の名前）が出れば完了です。Claude Code の会話では <code>/mcp</code> でも見られます。そのあと「Yuirelay の今日のToDoを見せて」と話しかけてみてください。</p>
      <h3>④ パソコンを足す（任意）</h3>
      <p className="muted">ゴールの画面から「Claude に頼む」を使うときだけ要ります。AI の口の画面の「パソコン」から足せます。</p>
      <div className="goal-actions dialog-actions">
        <a className="goal-button" href="#/ai" onClick={onClose}>パソコンを足す（AI の口へ）</a>
        <button className="goal-button" type="button" onClick={onClose}>完了</button>
      </div>
    </div> : <form className="setup-flow" onSubmit={(event) => { void submit(event); }}>
      <p>AI（Claude Code）からゴールや今日のToDo を読み書きするには、あなたの Claude とつなぐ必要があります。鍵を作り、出てきた 1 行を Claude Code に打つだけです。</p>
      <ol className="setup-steps" aria-label="つなぐまでの手順">
        <li className="is-next">① 鍵を作る</li><li>② Claude Code に 1 行を打つ</li><li>③ つながったか確かめる</li><li>④ パソコンを足す（任意）</li>
      </ol>
      <label htmlFor="setup-key-name">鍵の名前<input id="setup-key-name" autoFocus required value={name} disabled={busy} onChange={(event) => setName(event.target.value)} /></label>
      <p className="field-hint">どの AI の鍵か分かる名前を、1〜64文字で付けてください（例: 事務所のパソコンの Claude Code）。</p>
      <KeyOptions busy={busy} />
      {error && <p className="error-message" role="alert">{error}</p>}
      <p className="muted">つながなくても、ゴールと今日のToDo は人の手で使えます。あとでつなぐときは、メニューの「AI の口」から。</p>
      <div className="goal-actions dialog-actions">
        <button className="goal-button" type="button" disabled={busy} onClick={onLater}>あとで</button>
        <button className="goal-button primary" disabled={busy || !trimmed || [...trimmed].length > 64}>{busy ? '作っています…' : '鍵を作る'}</button>
      </div>
    </form>}
  </GoalDialog>;
}
