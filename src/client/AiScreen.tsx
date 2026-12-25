import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ApiKey, CreatedApiKey } from '../shared/keys';
import { ApiError, connectApi, keyApi } from './api';
import { GoalDialog } from './GoalDialog';
import { KeyOptions, readKeyOptions } from './KeyOptions';
import { keyExpiryLabel, keyNotice, keyScopeLabel, lastUsedLabel, mcpAddCommand, oldReceiverKeyNote } from './ai-view';
import { MachinePanel } from './MachinePanel';

/** 「PCとつなぐ」ゴールが無いとき（消した・上限で作れなかった）だけ出す、作り直しのボタン。 */
function ConnectGoalRestore({ onCreated }: { onCreated: (id: string) => void }) {
  const [missing, setMissing] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    void connectApi.status().then((status) => { if (mounted.current) setMissing(status.goal_id === null); }).catch(() => {});
    return () => { mounted.current = false; };
  }, []);
  if (!missing) return null;
  return <section className="ai-keys connect-restore" data-tour="connect-restore" aria-labelledby="connect-restore-title">
    <h2 id="connect-restore-title">PCとつなぐ</h2>
    <p className="muted">「PCとつなぐ」ゴールがありません。作ると、そのゴールの画面から、このパソコンに受け取り役を入れられます。</p>
    {error && <p className="error-message" role="alert">{error}</p>}
    <div className="goal-actions"><button className="goal-button primary" disabled={busy} onClick={() => {
      setBusy(true); setError('');
      void connectApi.offer(true).then((result) => {
        if (!mounted.current) return;
        if (result.goal_id) { setMissing(false); onCreated(result.goal_id); window.location.hash = `/goals/${result.goal_id}`; }
      }).catch((cause: unknown) => { if (mounted.current) setError(message(cause)); }).finally(() => { if (mounted.current) setBusy(false); });
    }}>『PCとつなぐ』ゴールを作る</button></div>
  </section>;
}

type Modal = { kind: 'create' } | { kind: 'created'; result: CreatedApiKey } | { kind: 'revoke'; key: ApiKey };
const message = (cause: unknown) => cause instanceof ApiError ? cause.message : '処理に失敗しました。もう一度お試しください。';

export function AiScreen({ onConnectGoal }: { onConnectGoal?: (id: string) => void } = {}) {
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [modal, setModal] = useState<Modal | null>(null);
  const [name, setName] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const [date, setDate] = useState(() => new Date());
  const mounted = useRef(true);
  const locked = useRef(false);
  const request = useRef(0);

  async function refresh() {
    const number = ++request.current;
    try {
      const result = await keyApi.list();
      if (mounted.current && number === request.current) { setKeys(result.keys); setError(''); }
    } catch (cause) { if (mounted.current && number === request.current) setError(message(cause)); }
    finally { if (mounted.current && number === request.current) setLoading(false); }
  }
  useEffect(() => {
    mounted.current = true;
    void refresh();
    const focus = () => { setDate(new Date()); if (!locked.current) void refresh(); };
    const timer = window.setInterval(() => setDate(new Date()), 30_000);
    window.addEventListener('focus', focus);
    return () => { mounted.current = false; request.current++; window.clearInterval(timer); window.removeEventListener('focus', focus); };
  }, []);

  function close() { setModal(null); setError(''); setCopied(''); }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked.current || !modal || modal.kind === 'created') return;
    const current = modal;
    locked.current = true; request.current++; setBusy(true); setError(''); setCopied('');
    try {
      if (current.kind === 'create') {
        const result = await keyApi.create(name, readKeyOptions(event.currentTarget));
        if (mounted.current) { setKeys((previous) => [result.key, ...previous]); setModal({ kind: 'created', result }); setName(''); }
      } else {
        await keyApi.revoke(current.key.id);
        if (mounted.current) { setKeys((previous) => previous.filter((key) => key.id !== current.key.id)); close(); }
      }
    } catch (cause) { if (mounted.current) setError(message(cause)); }
    finally { locked.current = false; if (mounted.current) { setBusy(false); setLoading(false); } }
  }
  async function copy(value: string, label: string) {
    setCopied('');
    try { await navigator.clipboard.writeText(value); setCopied(`${label}をコピーしました。`); }
    catch { setCopied('コピーできませんでした。表示された文字を選んでコピーしてください。'); }
  }
  const secret = modal?.kind === 'created' ? modal.result.secret : '';
  const command = mcpAddCommand(location.origin, secret);

  return <div className="ai-screen" aria-busy={busy}>
    <header className="ai-heading"><div><p className="eyebrow">Claude Code からつなぐ</p><h1>AI の口</h1></div>
      <button className="goal-button primary" disabled={busy || loading} onClick={() => { setName(''); setError(''); setModal({ kind: 'create' }); }}>＋ 新しい鍵を作る</button>
    </header>
    <p className="ai-intro">鍵を作り、出てきた 1 行を Claude Code に打つと、AI がこのアプリのゴールを読み書きできるようになります。鍵はいつでも取り消せます。</p>
    <p className="ai-intro">ChatGPT からつなぐときは、鍵を作らずに ChatGPT の『カスタム MCP サーバーを追加』で住所 {window.location.origin}/mcp を入れ、認証を OAuth にします。ログインして許可すると、この一覧に『ChatGPT』の鍵が出ます。取り消すとつながらなくなります。</p>
    {error && !modal && <p className="error-message" role="alert">{error} <button className="goal-button" onClick={() => { setLoading(true); void refresh(); }}>読み直す</button></p>}
    <section className="ai-keys" aria-labelledby="keys-title"><div className="section-heading"><h2 id="keys-title">あなたの鍵</h2><button className="goal-button" disabled={loading || busy} onClick={() => { setLoading(true); void refresh(); }}>更新</button></div>
      {loading && <p className="muted" role="status">鍵を読み込んでいます…</p>}
      {!loading && !error && keys.length === 0 && <p className="muted">鍵はまだありません。「新しい鍵を作る」からはじめましょう。</p>}
      {keys.length > 0 && <table className="key-table"><thead><tr><th scope="col">鍵の名前</th><th scope="col">できること</th><th scope="col">期限</th><th scope="col">作った日</th><th scope="col">最後に使った</th><th scope="col"><span className="visually-hidden">操作</span></th></tr></thead>
        <tbody>{keys.map((key) => <tr key={key.id}>
          <th scope="row">{key.name}{oldReceiverKeyNote(key) && <small className="muted key-note">{oldReceiverKeyNote(key)}</small>}</th>
          <td data-label="できること">{keyScopeLabel(key.can_request)}</td>
          <td data-label="期限">{keyExpiryLabel(key.expires_at, date)}</td>
          <td data-label="作った日"><time dateTime={key.created_at}>{new Date(key.created_at).toLocaleDateString('ja-JP')}</time></td>
          <td data-label="最後に使った"><time dateTime={key.last_used_at ?? undefined} title={key.last_used_at ? new Date(key.last_used_at).toLocaleString('ja-JP') : undefined}>{lastUsedLabel(key.last_used_at, date)}</time></td>
          <td><button className="goal-button danger" disabled={busy} aria-label={`${key.name}を取り消す`} onClick={() => { setError(''); setModal({ kind: 'revoke', key }); }}>取り消す</button></td>
        </tr>)}</tbody></table>}
    </section>
    <ConnectGoalRestore onCreated={(id) => onConnectGoal?.(id)} />
    <MachinePanel onRevoked={() => { void refresh(); }} />
    <div className="ai-capabilities">
      <section><h2>AI が読める物（v1）</h2><ul><li>今日のToDo</li><li>ゴール 1 件（理想・本文・子・コメント）</li><li>ゴールの木</li><li>ゴールを言葉で探す</li><li>コメント一覧</li><li>パソコンの一覧・Claude への依頼</li></ul></section>
      <section><h2>AI が書ける物（v1）</h2><ul><li>ゴールを作る・名前と理想・状態・期限を直す</li><li>本文に書き足す・書き換える</li><li>完了にする・完了を取り消す</li><li>コメントを書く</li><li>今日のToDoに入れる・外す</li><li>パソコンを足す（依頼も出せる通常の鍵だけ）</li><li>パソコンを選んで Claude に頼む・依頼に返事する（依頼も出せる鍵だけ）</li></ul></section>
    </div>
    <p className="ai-note">AI が書いた変更には鍵の名前が付き、ゴールの画面で人が書いた物と見分けられます。本文は書き換える前の版を最新20件残します（元に戻す画面は準備中です）。消す操作は v1 では AI に渡しません（人だけ）。</p>
    {modal && <GoalDialog title={modal.kind === 'create' ? '新しい鍵を作る' : modal.kind === 'created' ? '鍵を作りました' : '鍵を取り消す'} busy={busy} onClose={close}>
      {modal.kind === 'created' ? <div className="key-secret">
        <p><strong>この画面を閉じると鍵は二度と表示されません</strong></p>
        <div className="section-heading"><h3>鍵</h3><button className="goal-button" onClick={() => { void copy(secret, '鍵'); }}>コピー</button></div>
        <pre tabIndex={0} aria-label="作成した鍵"><code>{secret}</code></pre>
        <div className="section-heading"><h3>Claude Code に打つ 1 行</h3><button className="goal-button" onClick={() => { void copy(command, '1 行'); }}>コピー</button></div>
        <pre tabIndex={0} aria-label="Claude Code に打つ1行"><code>{command}</code></pre>
        <p className="muted">{keyNotice(modal.result.key.can_request)}鍵は他の人に渡さないでください。</p>
        <p role="status">{copied}</p><div className="goal-actions dialog-actions"><button className="goal-button" onClick={close}>閉じる</button></div>
      </div> : <form onSubmit={(event) => { void submit(event); }}>
        {modal.kind === 'create' ? <><label htmlFor="key-name">鍵の名前<input id="key-name" autoFocus required value={name} disabled={busy} onChange={(event) => setName(event.target.value)} placeholder="事務所PC の Claude Code" /></label><p className="field-hint">どの AI の鍵か分かる名前を、1〜64文字で付けてください。</p>
          <KeyOptions busy={busy} /></>
          : <p>「{modal.key.name}」を取り消します。この鍵でつないだ AI は、ゴールを読み書きできなくなります。</p>}
        {error && <p className="error-message" role="alert">{error}</p>}
        <div className="goal-actions dialog-actions"><button className="goal-button" type="button" disabled={busy} onClick={close}>やめる</button>
          <button className={modal.kind === 'create' ? "goal-button primary" : "goal-button danger"} disabled={busy || (modal.kind === 'create' && (!name.trim() || [...name.trim()].length > 64))}>{busy ? '処理しています…' : modal.kind === 'create' ? '作る' : '取り消す'}</button></div>
      </form>}
    </GoalDialog>}
  </div>;
}
