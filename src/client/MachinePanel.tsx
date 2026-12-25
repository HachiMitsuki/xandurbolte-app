import { useEffect, useRef, useState } from 'react';
import type { Machine } from '../shared/claude-requests';
import { addByDesktopStep, codexMacNote, copiedNote, desktopButtonLabel } from '../shared/connect-guide';
import type { ReceiverManifest } from '../shared/connect-instructions';
import { buildConnectInstructions } from '../shared/connect-instructions';
import { ApiError, connectApi, machineApi } from './api';
import { MachineStatusBadge } from './StatusBadge';
import { GoalDialog } from './GoalDialog';
import { lastUsedLabel } from './ai-view';
import { startPolling } from './polling';
import { desktopConnectUrl } from './desktop-connect';
import { useDesktopNonce } from './useDesktopNonce';
import { expiresLabel, hhmm } from './connect-view';
import { guideHash } from './nav-view';

type Modal = { kind: 'add' } | { kind: 'revoke'; machine: Machine };
const message = (cause: unknown) => cause instanceof ApiError ? cause.message : '処理に失敗しました。もう一度お試しください。';
export function MachinePanel({ onRevoked }: { onRevoked?: () => void } = {}) {
  const [machines, setMachines] = useState<Machine[]>([]);
  const [modal, setModal] = useState<Modal | null>(null);
  const [busy, setBusy] = useState(false), [loading, setLoading] = useState(true);
  const [error, setError] = useState(''), [note, setNote] = useState('');
  // 「パソコンを足す」の窓: 受け取り役の配布の目録（undefined は読み込み中・null はまだ無い）・作った鍵の期限・写せなかったときの指示文。
  const [receiver, setReceiver] = useState<ReceiverManifest | null | undefined>(undefined);
  const [expires, setExpires] = useState<string | null>(null), [manual, setManual] = useState<string | null>(null);
  // パソコン版の中だけ「このパソコンで受け取る」が出る。
  const nonce = useDesktopNonce();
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
  // 鍵を渡して待っている間は、新しいパソコンが一覧に出るのを 10 秒おきに見る。
  useEffect(() => {
    if (modal?.kind !== 'add' || !expires) return;
    const timer = window.setInterval(() => { void refresh().catch(() => {}); }, 10_000);
    return () => window.clearInterval(timer);
  }, [modal?.kind, expires]);
  async function run(action: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true; number.current++; setBusy(true); setError('');
    try { await action(); await refresh(); }
    catch (cause) { if (mounted.current) setError(message(cause)); }
    finally { locked.current = false; if (mounted.current) setBusy(false); }
  }
  const close = () => { setModal(null); setError(''); setNote(''); setManual(null); setExpires(null); };
  function openAdd() {
    setError(''); setNote(''); setManual(null); setExpires(null); setReceiver(undefined); setModal({ kind: 'add' });
    void connectApi.receiver().then((manifest) => { if (mounted.current) setReceiver(manifest); })
      .catch((cause: unknown) => { if (mounted.current) { setReceiver(null); setError(message(cause)); } });
  }
  // 指示文をコピー: ゴールにつながない、つなぐ鍵（30 分・1 回だけ）を作り、指示文に入れて写す。
  async function copyInstructions() {
    if (busy || !receiver) return;
    setBusy(true); setError(''); setNote(''); setManual(null);
    try {
      const issued = await connectApi.issueCode();
      setExpires(issued.expires_at);
      const text = buildConnectInstructions({ origin: location.origin, code: issued.code, expires: expiresLabel(issued.expires_at), receiver, sendsTest: false });
      try { await navigator.clipboard.writeText(text); setNote(copiedNote(true)); }
      catch { setManual(text); setNote('コピーできませんでした。下の文を選んで写してください。'); }
    } catch (cause) { if (mounted.current) setError(message(cause)); }
    finally { if (mounted.current) setBusy(false); }
  }
  async function receiveHere() {
    if (busy || !nonce) return;
    setBusy(true); setError(''); setNote(''); setManual(null);
    try {
      const issued = await connectApi.issueCode();
      const target = desktopConnectUrl(issued.code, nonce);
      if (!target) throw new ApiError('このパソコン版では使えません。パソコン版を新しくしてください。', 0);
      location.assign(target);
    } catch (cause) { if (mounted.current) setError(message(cause)); }
    finally { if (mounted.current) setBusy(false); }
  }
  return <section className="ai-keys machine-panel" aria-labelledby="machines-title" aria-busy={busy}>
    <div className="section-heading"><h2 id="machines-title">パソコン</h2><div className="goal-actions">
      <button className="goal-button" disabled={busy} onClick={() => { setError(''); void refresh().catch((cause) => setError(message(cause))); }}>更新</button>
      <button className="goal-button primary" disabled={busy || loading} onClick={openAdd}>パソコンを足す</button>
    </div></div>
    <p className="muted">ゴールから頼むと、選んだパソコンの Claude Code（無いパソコンでは Codex）が動き、コメントに結果を返します。</p>
    {error && !modal && <p role="alert" className="error-message">{error}</p>}
    {loading && <p role="status">パソコンを読み込んでいます…</p>}
    {!loading && machines.length === 0 && <p className="muted">パソコンはまだありません。</p>}
    <ul className="machine-list">{machines.map((machine) => <li key={machine.id}>
      <div><div className="machine-name"><strong>{machine.name}</strong><MachineStatusBadge machine={machine} /></div>
        <p className="muted">最後に見に来た: <time dateTime={machine.last_seen_at ?? undefined} title={machine.last_seen_at ? new Date(machine.last_seen_at).toLocaleString('ja-JP') : undefined}>{machine.last_seen_at ? lastUsedLabel(machine.last_seen_at) : 'まだ来ていません'}</time>
          {machine.running_count > 0 && <>　いま {machine.running_count} 件動かしています（上限 {machine.capacity}）</>}
          {machine.box === 1 && <>　署名なしの依頼は、箱の中でだけ動かします</>}
        </p></div>
      <div className="goal-actions"><button className="goal-button" disabled={busy} onClick={() => { void run(() => machineApi.pause(machine.id, !machine.paused)); }}>{machine.paused ? '再開' : '止める'}</button>
        <button className="goal-button danger" disabled={busy} onClick={() => { setError(''); setModal({ kind: 'revoke', machine }); }}>外す</button></div>
    </li>)}</ul>
    <p className="field-hint">「止める」は次の依頼の受付を止めます。すでに動いている作業は続きます。</p>
    {modal && <GoalDialog title={modal.kind === 'add' ? 'パソコンを足す' : 'パソコンを外す'} busy={busy} onClose={close}>
      {modal.kind === 'add' ? <div className="connect-add">
        <p>足したいパソコンで、どちらかをします。PowerShell を自分で開く必要はありません。</p>
        <ol>
          <li>下の「指示文をコピー」を押し、足したいパソコンの Claude Code に貼る。AI が受け取り役を入れます（「住所はいつもの住所か」を 1 回、「実行してよいか」を数回聞くので、内容を見て許可してください）。</li>
          <li>{addByDesktopStep}</li>
        </ol>
        <p className="muted">{codexMacNote}</p>
        <p className="muted">パソコンの名前は、そのパソコンの名前になります（同じ名前があれば「（2）」が付きます）。つながると、下の一覧に出ます。</p>
        {receiver === undefined && <p role="status" className="muted">受け取り役の配布を読み込んでいます…</p>}
        {receiver === null && !error && <p role="status">受け取り役の配布の準備中です。もうしばらくお待ちください。</p>}
        {receiver && <div className="goal-actions"><button className="goal-button primary" disabled={busy} onClick={() => { void copyInstructions(); }}>{expires ? 'もう一度コピー' : '指示文をコピー'}</button></div>}
        {receiver && nonce && <div className="goal-actions"><button className="goal-button" disabled={busy} onClick={() => { void receiveHere(); }}>{desktopButtonLabel}（パソコン版）</button></div>}
        {expires && <p role="status">AI に貼って待っています（{hhmm(expires)}まで使えます）。もう一度コピーすると新しい鍵になり、前の鍵は使えなくなります。</p>}
        {note && <p role="status" className="muted">{note}</p>}
        {manual && <textarea className="connect-manual" readOnly rows={8} value={manual} aria-label="指示文" onFocus={(event) => event.currentTarget.select()} />}
        {error && <p role="alert" className="error-message">{error}</p>}
        <div className="dialog-actions goal-actions"><button className="goal-button" onClick={close}>閉じる</button></div>
      </div> : <form onSubmit={(event) => {
        event.preventDefault(); const current = modal;
        void run(async () => { await machineApi.revoke(current.machine.id); onRevoked?.(); if (mounted.current) close(); });
      }}>
        <p>「{modal.machine.name}」を外すと、このパソコンの鍵と、つなぐときに自動で作られた AI の鍵（「受け取り役（…）」）が使えなくなります。待っている依頼は実行されず、動いている作業の結果も受け取れなくなります。</p>
        <p className="muted">そのパソコンの Claude Code からゴールを読み書きする設定も動かなくなります。同じパソコンをつなぎ直すときは、先にその設定を消してください（<a href={guideHash} target="_blank" rel="noopener noreferrer">使い方の案内</a>の「やめるとき」）。1.25.0 までにつないだパソコンの AI の鍵は自動では消えないので、上の「あなたの鍵」で取り消してください。</p>
        {error && <p role="alert" className="error-message">{error}</p>}
        <div className="goal-actions dialog-actions"><button type="button" className="goal-button" disabled={busy} onClick={close}>やめる</button>
          <button className="goal-button danger" disabled={busy}>{busy ? '保存しています…' : '外す'}</button></div>
      </form>}
    </GoalDialog>}
  </section>;
}
