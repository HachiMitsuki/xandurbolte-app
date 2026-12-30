import { useEffect, useRef, useState } from 'react';
import type { ConnectStatus } from '../shared/connect-goal';
import { copiedNote } from '../shared/connect-guide';
import type { ReceiverManifest } from '../shared/connect-instructions';
import { buildConnectInstructions } from '../shared/connect-instructions';
import { ApiError, connectApi } from './api';
import { desktopConnectUrl, desktopHasSetup } from './desktop-connect';
import { useDesktopNonce } from './useDesktopNonce';
import { ConnectStart } from './ConnectStart';
import { markConnectReturn } from './connect-return';
import { connectView, expiresLabel, isWaitingView, type ConnectView } from './connect-view';
import { guideHash } from './nav-view';
import { setupStorage } from './setup-view';

const message = (cause: unknown) => cause instanceof ApiError ? cause.message : '処理に失敗しました。もう一度お試しください。';
const empty: ConnectStatus = { goal_id: null, code: null, machine: null, test: null };

/**
 * 「PCとつなぐ」ゴールの画面の上に出す、つなぐパネル。指示文をコピーして Claude Code に貼るか、
 * パソコン版の「セットアップを始める」を押すと、受け取り役が入る。Codex の人はボタンだけ（文は connect-guide.ts）。
 */
export function ConnectPanel({ onDone, onView, returned = false }: {
  onDone?: () => void; onView?: (view: ConnectView) => void;
  /** パソコン版のつなぐ画面から戻ってきた。結果が目に入るように、この欄まで送る。 */
  returned?: boolean;
}) {
  const [status, setStatus] = useState<ConnectStatus>(empty);
  const [receiver, setReceiver] = useState<ReceiverManifest | null | undefined>(undefined);
  const [now, setNow] = useState(() => new Date());
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [note, setNote] = useState('');
  const [manual, setManual] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const lastExpires = useRef<string | null>(null);
  const mounted = useRef(true), doneReported = useRef(false);
  const loading = useRef(false);
  const panel = useRef<HTMLElement>(null);
  // パソコン版の中だけ「セットアップを始める」が出る。
  const nonce = useDesktopNonce();

  async function load() {
    if (loading.current) return;
    loading.current = true;
    try {
      const [next, manifest] = await Promise.all([connectApi.status(), connectApi.receiver()]);
      if (!mounted.current) return;
      if (next.code) lastExpires.current = next.code.expires_at;
      setStatus(next); setReceiver(manifest); setNow(new Date()); setLoaded(true); setError('');
    } catch (cause) { if (mounted.current) { setError(message(cause)); setLoaded(true); } }
    finally { loading.current = false; }
  }
  useEffect(() => { mounted.current = true; void load(); return () => { mounted.current = false; }; }, []);

  const view: ConnectView = connectView(status, !!receiver, lastExpires.current, now);
  const waiting = isWaitingView(view);
  // 待っている間（鍵あり・テスト待ち）は 10 秒おきに読み直す。画面を離れたら止める。
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => { if (document.visibilityState !== 'hidden') void load(); else setNow(new Date()); }, 10_000);
    return () => window.clearInterval(timer);
  }, [waiting]);
  // 緑になったら、ゴールの完了の印を読み直してもらう（1 回だけ）。
  useEffect(() => { if (view === 'done' && !doneReported.current) { doneReported.current = true; onDone?.(); } }, [view]);

  useEffect(() => { if (loaded) onView?.(view); }, [loaded, view]);
  useEffect(() => { if (loaded && returned) panel.current?.scrollIntoView({ block: 'center', behavior: 'auto' }); }, [loaded, returned]);

  async function copyInstructions() {
    if (busy || !receiver) return;
    setBusy(true); setError(''); setNote(''); setManual(null);
    try {
      if (!status.goal_id) throw new ApiError('「PCとつなぐ」ゴールが見つかりません。', 404);
      const issued = await connectApi.issueCode(status.goal_id);
      lastExpires.current = issued.expires_at;
      const text = buildConnectInstructions({ origin: location.origin, code: issued.code, expires: expiresLabel(issued.expires_at), receiver, sendsTest: true });
      try { await navigator.clipboard.writeText(text); setNote(copiedNote()); }
      catch { setManual(text); setNote('コピーできませんでした。下の文を選んで写してください。'); }
      await load();
    } catch (cause) { if (mounted.current) setError(message(cause)); }
    finally { if (mounted.current) setBusy(false); }
  }
  async function receiveHere() {
    if (busy || !nonce) return;
    setBusy(true); setError(''); setNote(''); setManual(null);
    try {
      if (!status.goal_id) throw new ApiError('「PCとつなぐ」ゴールが見つかりません。', 404);
      const issued = await connectApi.issueCode(status.goal_id);
      lastExpires.current = issued.expires_at;
      const target = desktopConnectUrl(issued.code, nonce);
      if (!target) throw new ApiError('このパソコン版では使えません。パソコン版を新しくしてください。', 0);
      markConnectReturn(setupStorage(), status.goal_id, new Date());
      location.assign(target);
    } catch (cause) { if (mounted.current) setError(message(cause)); }
    finally { if (mounted.current) setBusy(false); }
  }
  async function retest() {
    if (busy) return;
    setBusy(true); setError(''); setNote('');
    try { await connectApi.retest(); await load(); }
    catch (cause) { if (mounted.current) setError(message(cause)); }
    finally { if (mounted.current) setBusy(false); }
  }
  const name = status.machine?.name ?? '';
  return <section className={`connect-panel${view === 'done' ? ' connect-done' : ''}`} aria-labelledby="connect-title" aria-busy={busy} data-tour="connect" ref={panel}>
    <h2 id="connect-title">{view === 'done' ? <><span aria-hidden="true">✓ </span>つながりました</> : 'つなぐ'}</h2>
    {!loaded && <p className="muted" role="status">つなぐ状況を読み込んでいます…</p>}
    {loaded && view === 'preparing' && <p role="status">受け取り役の配布の準備中です。もうしばらくお待ちください。</p>}
    {(view === 'idle' || view === 'code' || view === 'expired') && <ConnectStart view={view} desktop={!!nonce} setup={!!nonce && desktopHasSetup()} expires={status.code?.expires_at ?? null}
      busy={busy} onCopy={() => { void copyInstructions(); }} onReceive={() => { void receiveHere(); }} />}
    {view === 'waiting-machine' && <p role="status">パソコン（{name}）を足しました。受け取り役が最初に見に来るのを待っています…</p>}
    {view === 'not-seen' && <p role="status">パソコン（{name}）が見に来ていません。スリープしていないか、受け取り役が止まっていないかを見てください。</p>}
    {view === 'testing' && <p className="connect-ok" role="status">パソコンが見つかりました（{name}）。{status.test?.status === 'signing' ? '確かめの依頼は署名待ちです。下の「Claude への依頼」で署名してください。' : 'つながりを確かめています。1〜2 分で「つながりました」に変わります。'}</p>}
    {view === 'testing' && status.test?.status === 'signing' && !!nonce && desktopHasSetup() && <p className="muted">セットアップを途中で閉じたときは、先に画面右下のトレイの Yuirelay のアイコンを右クリックし、「セットアップ」で続きを終えてください。</p>}
    {view === 'done' && <>
      <p className="connect-ok" role="status">完了。ゴールの画面から Claude に頼めます。</p>
      <p className="muted">別のパソコンもつなぐときは、<a href="#/ai">「AI の口」</a>の「パソコンを足す」から（このゴールの緑はそのまま残ります）。</p></>}
    {view === 'failed' && <>
      <p role="alert">テストの依頼が終わりませんでした。{status.test?.error ? `エラー: ${status.test.error}` : ''}</p>
      <p className="muted">受け取り役のパソコンが起きているかを見てください。起きているなら、パソコンの AI（Claude Code か Codex）のログインが切れていることが多いです（Claude のアプリのログインとは別です）。直し方は、下の「使い方の案内」の「止まったとき・赤い字が出たとき」にあります。</p>
      <div className="goal-actions"><button className="goal-button primary" disabled={busy} onClick={() => { void retest(); }}>テストをやり直す</button></div></>}
    {note && ['idle', 'code', 'expired'].includes(view) && <p role="status" className="muted">{note}</p>}
    {manual && ['idle', 'code', 'expired'].includes(view) && <textarea className="connect-manual" readOnly rows={8} value={manual} aria-label="指示文" onFocus={(event) => event.currentTarget.select()} />}
    {error && <p role="alert" className="error-message">{error}</p>}
    {/* 別の窓（パソコン版ではいつものブラウザ）で開き、手を動かしながら読めるようにする。 */}
    {view !== 'done' && <p className="muted">手順と、止まったときの直し方は、<a href={guideHash} target="_blank" rel="noopener noreferrer">使い方の案内</a>にあります。</p>}
  </section>;
}
