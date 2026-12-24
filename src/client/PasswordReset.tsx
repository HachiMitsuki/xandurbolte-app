import { useState } from 'react';
import type { AuthResponse } from '../shared/auth';
import { normalizeRecoveryCode } from '../shared/recovery-code';
import { passwordApi } from './api';
import { getPasskey, passkeyErrorMessage, passkeySupported } from './passkey';

/** パスキーで確かめるときはコードの欄を見ない。 */
export function resetProblem(password: string, again: string, code?: string): string | null {
  if (password.length < 10 || password.length > 200) return '新しいパスワードは 10〜200 文字で入力してください。';
  if (password !== again) return '新しいパスワードが 2 つで違っています。もう一度入力してください。';
  return code !== undefined && !normalizeRecoveryCode(code) ? '復旧コードの英数字 25 文字を入力してください。' : null;
}

export function PasswordReset({ termsUrl, onBack, onSignedIn }: {
  termsUrl: string; onBack: () => void; onSignedIn: (data: AuthResponse) => Promise<void>;
}) {
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(method: 'code' | 'passkey') {
    if (busy) return;
    const problem = resetProblem(password, again, method === 'code' ? code : undefined);
    setError(problem ?? '');
    if (problem) return;
    setBusy(true);
    try {
      const data = method === 'code' ? await passwordApi.reset(code, password)
        : await passwordApi.resetPasskey(await getPasskey(await passwordApi.resetOptions()), password);
      await onSignedIn(data);
    } catch (cause) { setError(passkeyErrorMessage(cause, 'login')); }
    finally { setBusy(false); }
  }

  return <>
    <h1 id="auth-title">パスワードを作り直す</h1>
    <p className="auth-description">作り直すと、ほかの端末のログインは切れます。復旧コードもすべて使えなくなります。</p>
    <form onSubmit={(event) => { event.preventDefault(); void submit('code'); }} noValidate aria-busy={busy}>
      <label htmlFor="reset-password">新しいパスワード</label>
      <input id="reset-password" type="password" autoComplete="new-password" required minLength={10} maxLength={200}
        value={password} onChange={(event) => setPassword(event.target.value)} disabled={busy} />
      <p className="field-hint">10〜200 文字で入力してください。</p>
      <label htmlFor="reset-again">新しいパスワードをもう一度</label>
      <input id="reset-again" type="password" autoComplete="new-password" required minLength={10} maxLength={200}
        value={again} onChange={(event) => setAgain(event.target.value)} disabled={busy} />
      <p className="divider">本人の確かめ</p>
      <label htmlFor="reset-code">復旧コード</label>
      <input id="reset-code" type="text" autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false}
        value={code} onChange={(event) => setCode(event.target.value)} disabled={busy} />
      <p className="field-hint">自分で控えたコードか、持ち主から届いたコードを入れてください。ハイフンは省けます。{passkeySupported() && 'パスキーで作り直すときは、空のままでかまいません。'}</p>
      {error && <p className="error-message" role="alert">{error}</p>}
      <button type="submit" className="primary-button" disabled={busy}>復旧コードで作り直す</button>
      {passkeySupported() && <button type="button" className="goal-button passkey-login" disabled={busy}
        onClick={() => void submit('passkey')}>パスキーで作り直す</button>}
    </form>
    <p className="field-hint"><strong>復旧コードもパスキーも無いとき</strong><br />
      このサーバーの持ち主に頼むと、24 時間だけ使えるコードを登録してあるメールアドレスあてに送ってもらえます。
      頼み方は<a href={termsUrl + '#contact'} target="_blank" rel="noopener noreferrer">規約の「連絡先」</a>をご覧ください。</p>
    <button type="button" className="switch-button" disabled={busy} onClick={onBack}>ログインに戻る</button>
  </>;
}
