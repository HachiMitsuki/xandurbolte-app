import { useEffect, useState, type FormEvent } from 'react';
import { ApiError, passwordApi } from './api';

const message = (cause: unknown) => !(cause instanceof ApiError) ? '復旧コードを用意できませんでした。もう一度お試しください。'
  : cause.status === 401 ? 'ログインが切れています。画面を開き直して、もう一度ログインしてください。' : cause.message;

export function RecoveryCodeSettings({ onCreated }: { onCreated?: () => void }) {
  const [created, setCreated] = useState<string | null>();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [copied, setCopied] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    void passwordApi.recoveryStatus().then((data) => { if (active) setCreated(data.created_at); })
      .catch((cause) => { if (active) setError(message(cause)); });
    return () => { active = false; };
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || created === undefined) return;
    if (!password) { setError('今のパスワードを入力してください。'); return; }
    setBusy(true);
    setError('');
    try {
      const data = await passwordApi.createRecoveryCode(password);
      setCreated(data.created_at);
      setCode(data.code);
      setCopied('');
      setPassword('');
      onCreated?.();
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }

  async function copy() {
    try { await navigator.clipboard.writeText(code); setCopied('復旧コードをコピーしました。'); }
    catch { setCopied('コピーできませんでした。表示されたコードを選んでコピーしてください。'); }
  }

  return <section className="notification-settings" aria-busy={busy} data-tour={created === undefined ? undefined : created ? 'recovery-has' : 'recovery'}>
    <div className="section-heading"><h2>復旧コード</h2></div>
    <p>パスワードを忘れたときに、1 回だけ作り直せます。コードを知っている人はパスワードを替えられるので、人に見せないでください。</p>
    {created === null && <p>まだ作っていません。今のうちに作って控えてください。</p>}
    {created && <p>{new Date(created).toLocaleDateString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit' })} に作った物があります。作り直すと、前のコードは使えなくなります。</p>}
    {error && <p className="error-message" role="alert">{error}</p>}
    <form className="passkey-form" onSubmit={(event) => void submit(event)}>
      <label htmlFor="recovery-password">今のパスワード</label>
      <input id="recovery-password" type="password" autoComplete="current-password" maxLength={200} value={password}
        disabled={busy || created === undefined} onChange={(event) => setPassword(event.target.value)} />
      <button type="submit" className="goal-button primary" disabled={busy || created === undefined}>
        {busy ? '処理しています…' : created ? '作り直す' : '復旧コードを作る'}</button>
    </form>
    {code && <div className="key-secret invite-created" data-tour="recovery-code">
      <div className="section-heading"><h3>作った復旧コード</h3>
        <button type="button" className="goal-button" disabled={busy} onClick={() => void copy()}>コピー</button></div>
      <pre tabIndex={0}><code>{code}</code></pre>
      <p><strong>この画面を離れると、もう見られません。紙かパスワード管理アプリに控えてください。</strong></p>
      <p role="status">{copied}</p>
    </div>}
  </section>;
}
