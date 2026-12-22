import { useEffect, useState, type FormEvent } from 'react';
import type { PasskeyView } from '../shared/passkey';
import { passkeyApi } from './api';
import { createPasskey, passkeyErrorMessage, passkeySupported } from './passkey';

const day = (iso: string | null) => iso ? new Date(iso).toLocaleDateString('ja-JP') : 'まだありません';

export function PasskeySettings() {
  const [rpId, setRpId] = useState('');
  const [passkeys, setPasskeys] = useState<PasskeyView[] | null>(null);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  /** 「消す」を 1 回押したパスキー。もう 1 回で消す。 */
  const [confirming, setConfirming] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const supported = passkeySupported();

  useEffect(() => {
    let active = true;
    void passkeyApi.list().then((data) => {
      if (active) { setRpId(data.rp_id); setPasskeys(data.passkeys); }
    }).catch((cause) => { if (active) setError(passkeyErrorMessage(cause, 'register')); });
    return () => { active = false; };
  }, []);

  async function change(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (cause) { setError(passkeyErrorMessage(cause, 'register')); }
    finally { setBusy(false); }
  }

  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (!name.trim() || !password) { setError('名前と今のパスワードを入力してください。'); return; }
    void change(async () => {
      const created = await createPasskey(await passkeyApi.options(password));
      const { passkey } = await passkeyApi.add({ name: name.trim(), ...created });
      setPasskeys((rows) => [...rows ?? [], passkey]);
      setName('');
      setPassword('');
    });
  }

  return <section className="notification-settings" aria-busy={busy}>
    <div className="section-heading"><h2>パスキー</h2></div>
    <p>指紋・顔・Windows Hello でログインできます。鍵はこの端末（またはパスワード管理アプリ）の中に残り、サーバーには渡りません。</p>
    <p className="field-hint">登録した住所（今は {rpId || '読み込み中'}）でだけ使えます。<br />パスワードでのログインは、これまでどおり使えます。</p>
    {error && <p role="alert" className="error-message">{error}</p>}
    <h3>登録してあるパスキー</h3>
    {passkeys !== null && (passkeys.length === 0 ? <p>まだありません。</p> :
      <ul>{passkeys.map((passkey) => <li key={passkey.id}>
        <strong>{passkey.name}</strong>
        <p className="field-hint">住所 {passkey.rp_id}・足した日 {day(passkey.created_at)}・最後に使った日 {day(passkey.last_used_at)}</p>
        <button type="button" className="goal-button danger" disabled={busy}
          aria-label={passkey.name + (confirming === passkey.id ? 'を本当に消す' : 'を消す')}
          onClick={() => {
            if (confirming !== passkey.id) { setConfirming(passkey.id); return; }
            void change(async () => {
              await passkeyApi.remove(passkey.id);
              setPasskeys((rows) => rows?.filter((row) => row.id !== passkey.id) ?? null);
              setConfirming('');
            });
          }}>{confirming === passkey.id ? '本当に消す' : '消す'}</button>
      </li>)}</ul>)}
    <h3>パスキーを足す</h3>
    {supported ? <form className="passkey-form" onSubmit={add} noValidate>
      <label htmlFor="passkey-name">名前（例: 自宅のパソコン）</label>
      <input id="passkey-name" value={name} maxLength={60} disabled={busy} onChange={(event) => setName(event.target.value)} />
      <label htmlFor="passkey-password">今のパスワード</label>
      <input id="passkey-password" type="password" autoComplete="current-password" value={password} maxLength={200} disabled={busy}
        onChange={(event) => setPassword(event.target.value)} />
      <button type="submit" className="goal-button primary" disabled={busy}>{busy ? '処理しています…' : 'パスキーを足す'}</button>
    </form> : <p className="field-hint">この画面ではパスキーを使えません。パソコンかスマホのブラウザで開いてください。</p>}
  </section>;
}
