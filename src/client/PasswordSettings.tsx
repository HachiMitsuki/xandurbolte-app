import { useState, type FormEvent } from 'react';
import { ApiError, passwordApi } from './api';

/** 送る前に分かる間違い。無ければ null。 */
export function passwordProblem(current: string, next: string, again: string): string | null {
  if (!current) return '今のパスワードを入力してください。';
  if (next.length < 10 || next.length > 200) return '新しいパスワードは 10〜200 文字で入力してください。';
  if (next === current) return '今と違うパスワードを入力してください。';
  return next === again ? null : '新しいパスワードが 2 つで違っています。もう一度入力してください。';
}

export function PasswordSettings({ email, onChanged }: { email: string; onChanged?: () => void }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setDone(false);
    const problem = passwordProblem(current, next, again);
    setError(problem ?? '');
    if (problem) return;
    setBusy(true);
    try {
      await passwordApi.change(current, next);
      setCurrent('');
      setNext('');
      setAgain('');
      setDone(true);
      onChanged?.();
    } catch (cause) {
      setError(!(cause instanceof ApiError) ? 'パスワードを変えられませんでした。もう一度お試しください。'
        : cause.status === 401 ? 'ログインが切れています。画面を開き直して、もう一度ログインしてください。' : cause.message);
    } finally { setBusy(false); }
  }

  const field = (id: string, label: string, value: string, set: (value: string) => void, autoComplete: string) => <>
    <label htmlFor={id}>{label}</label>
    <input id={id} type="password" autoComplete={autoComplete} value={value} maxLength={200} disabled={busy} onChange={(event) => set(event.target.value)} />
  </>;
  return <section className="notification-settings" aria-busy={busy}>
    <div className="section-heading"><h2>パスワード</h2></div>
    <p>変えると、この画面のほかは、すべての端末でログインが切れます。復旧コードも使えなくなります。新しいパスワードでログインし直してください。</p>
    {error && <p role="alert" className="error-message">{error}</p>}
    {done && <div role="status">
      <p><strong>パスワードを変えました。</strong>ほかの端末のログインは切りました。復旧コードも使えなくなりました。下の「復旧コード」で作り直して控えてください。</p>
      <p className="field-hint">パスキー・AI アプリとの接続・パソコンは、そのままつながっています。だれかに使われた心配があるときは、上の「パスキー」と <a href="#/ai">「AI の口」</a>で、覚えのない物を消してください。</p>
    </div>}
    <form className="passkey-form" onSubmit={(event) => void submit(event)} noValidate>
      {/* パスワード管理アプリが、どのアカウントの物かを見分けるための欄。画面には出さない（hidden だけだと .passkey-form input の display に負ける）。 */}
      <input type="text" name="username" autoComplete="username" value={email} readOnly style={{ display: 'none' }} />
      {field('password-current', '今のパスワード', current, setCurrent, 'current-password')}
      {field('password-next', '新しいパスワード（10 文字以上）', next, setNext, 'new-password')}
      {field('password-again', '新しいパスワードをもう一度', again, setAgain, 'new-password')}
      <button type="submit" className="goal-button primary" disabled={busy}>{busy ? '処理しています…' : 'パスワードを変える'}</button>
    </form>
  </section>;
}
