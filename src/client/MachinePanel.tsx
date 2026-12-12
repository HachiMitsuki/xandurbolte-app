import { useEffect, useRef, useState } from 'react';
import type { CreatedMachine, Machine } from '../shared/claude-requests';
import { ApiError, machineApi } from './api';
import { GoalDialog } from './GoalDialog';
import { lastUsedLabel } from './ai-view';
import { startPolling } from './polling';

type Modal = { kind: 'create' } | { kind: 'created'; result: CreatedMachine } | { kind: 'revoke'; machine: Machine };
const message = (cause: unknown) => cause instanceof ApiError ? cause.message : '処理に失敗しました。もう一度お試しください。';
export function MachinePanel() {
  const [machines, setMachines] = useState<Machine[]>([]);
  const [modal, setModal] = useState<Modal | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false), [loading, setLoading] = useState(true);
  const [error, setError] = useState(''), [copied, setCopied] = useState('');
  const mounted = useRef(false), locked = useRef(false), number = useRef(0);
  const polling = useRef<ReturnType<typeof startPolling> | null>(null);
  async function refresh() {
    if (document.visibilityState === 'hidden') return;
    const current = ++number.current;
    const result = await machineApi.list();
    if (mounted.current && current === number.current) { setMachines(result.machines); setLoading(false); polling.current?.refreshed(true); }
  }
  useEffect(() => {
    mounted.current = true;
    const controller = startPolling({
      load: refresh, interval: () => 60_000, paused: () => locked.current,
      onError: (cause) => { if (mounted.current) { setError(message(cause)); setLoading(false); } },
    });
    polling.current = controller;
    return () => { mounted.current = false; number.current++; controller.stop(); polling.current = null; };
  }, []);
  async function run(action: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true; number.current++; setBusy(true); setError('');
    try { await action(); await refresh(); }
    catch (cause) { if (mounted.current) setError(message(cause)); }
    finally { locked.current = false; if (mounted.current) setBusy(false); }
  }
  const close = () => { setModal(null); setError(''); setCopied(''); };
  const command = `pwsh -NoProfile -File .\\receiver\\install.ps1 -Url '${location.origin.replace(/'/g, "''")}' -WorkingDirectory 'C:\\作業フォルダ'`;
  async function copy(value: string) {
    try { await navigator.clipboard.writeText(value); setCopied('コピーしました。'); }
    catch { setCopied('文字を選んでコピーしてください。'); }
  }
  return <section className="ai-keys machine-panel" aria-labelledby="machines-title" aria-busy={busy}>
    <div className="section-heading"><h2 id="machines-title">パソコン</h2><div className="goal-actions">
      <button className="goal-button" disabled={busy} onClick={() => { setError(''); void refresh().catch((cause) => setError(message(cause))); }}>更新</button>
      <button className="goal-button lime" disabled={busy || loading} onClick={() => { setName(''); setError(''); setModal({ kind: 'create' }); }}>パソコンを足す</button>
    </div></div>
    <p className="muted">ゴールから頼むと、選んだパソコンの Claude が動き、コメントに結果を返します。</p>
    {error && !modal && <p role="alert" className="error-message">{error}</p>}
    {loading && <p role="status">パソコンを読み込んでいます…</p>}
    {!loading && machines.length === 0 && <p className="muted">パソコンはまだありません。</p>}
    <ul className="machine-list">{machines.map((machine) => <li key={machine.id}>
      <div><strong>{machine.name}</strong><span className="machine-state">{machine.paused ? '止めています' : '受付中'}</span>
        <p className="muted">最後に見に来た: <time dateTime={machine.last_seen_at ?? undefined} title={machine.last_seen_at ? new Date(machine.last_seen_at).toLocaleString('ja-JP') : undefined}>{machine.last_seen_at ? lastUsedLabel(machine.last_seen_at) : 'まだ来ていません'}</time></p></div>
      <div className="goal-actions"><button className="goal-button" disabled={busy} onClick={() => { void run(() => machineApi.pause(machine.id, !machine.paused)); }}>{machine.paused ? '再開' : '止める'}</button>
        <button className="goal-button" disabled={busy} onClick={() => { setError(''); setModal({ kind: 'revoke', machine }); }}>外す</button></div>
    </li>)}</ul>
    <p className="field-hint">「止める」は次の依頼の受付を止めます。すでに動いている作業は続きます。</p>
    {modal && <GoalDialog title={modal.kind === 'create' ? 'パソコンを足す' : modal.kind === 'created' ? 'パソコンの鍵を作りました' : 'パソコンを外す'} busy={busy} onClose={close}>
      {modal.kind === 'created' ? <div className="key-secret">
        <p><strong>鍵はこの画面で1回だけ表示します。</strong></p>
        <div className="section-heading"><h3>受付役に渡す鍵</h3><button className="goal-button" onClick={() => { void copy(modal.result.secret); }}>鍵をコピー</button></div>
        <pre tabIndex={0}><code>{modal.result.secret}</code></pre>
        <p>使うパソコンでこのリポジトリのフォルダを開き、次の1行の最後の「C:\作業フォルダ」を Claude を動かすフォルダ（ふだん Claude Code を開くフォルダ）に直して、PowerShell 7 で実行してください。鍵はその後に貼り付けます。</p>
        <pre tabIndex={0}><code>{command}</code></pre><button className="goal-button" onClick={() => { void copy(command); }}>1行をコピー</button>
        <p className="field-hint">詳しい準備と止め方は README の「Claude に頼む」を参照してください。</p>
        {error && <p role="alert" className="error-message">{error}</p>}<p role="status">{copied}</p>
        <div className="dialog-actions goal-actions"><button className="goal-button primary" onClick={close}>閉じる</button></div>
      </div> : <form onSubmit={(event) => {
        event.preventDefault(); const current = modal;
        void run(async () => {
          if (current.kind === 'create') {
            const result = await machineApi.create(name);
            if (mounted.current) setModal({ kind: 'created', result });
          } else { await machineApi.revoke(current.machine.id); if (mounted.current) close(); }
        });
      }}>
        {modal.kind === 'create' ? <label>パソコンの名前<input autoFocus required value={name} disabled={busy} onChange={(e) => setName(e.target.value)} placeholder="家のパソコン" /></label>
          : <p>「{modal.machine.name}」を外すと、この鍵は使えなくなります。待っている依頼は実行されず、動いている作業の結果も受け取れなくなります。</p>}
        {error && <p role="alert" className="error-message">{error}</p>}
        <div className="goal-actions dialog-actions"><button type="button" className="goal-button" disabled={busy} onClick={close}>やめる</button>
          <button className="goal-button primary" disabled={busy || (modal.kind === 'create' && (!name.trim() || [...name.trim()].length > 64))}>{busy ? '保存しています…' : modal.kind === 'create' ? '足す' : '外す'}</button></div>
      </form>}
    </GoalDialog>}
  </section>;
}
