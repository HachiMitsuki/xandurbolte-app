import { useState, type FormEvent } from 'react';
import type { AccountDeletionInfo } from '../shared/account';
import { accountApi, ApiError } from './api';
import { guideHash } from './nav-view';
import { teamSettingsHash } from './team-view';

export function AccountDeletion({ onDeleted }: { onDeleted: () => void }) {
  const [info, setInfo] = useState<AccountDeletionInfo | null>(null);
  const [confirm, setConfirm] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function open() {
    setBusy(true);
    setError('');
    try { setInfo(await accountApi.info()); }
    catch (cause) { setError(cause instanceof ApiError ? cause.message : '消える物を確認できませんでした。'); }
    finally { setBusy(false); }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !confirm.trim() || !password || !info || info.blocking_teams.length) return;
    setBusy(true);
    setError('');
    try {
      await accountApi.remove(password, confirm);
      onDeleted();
    } catch (cause) {
      setPassword('');
      setError(cause instanceof ApiError ? cause.message : 'アカウントを消せませんでした。');
      if (cause instanceof ApiError && cause.status === 409) {
        const data = cause.data as Pick<AccountDeletionInfo, 'blocking_teams'> | null;
        if (data?.blocking_teams?.length) setInfo({ ...info, blocking_teams: data.blocking_teams });
      }
    } finally { setBusy(false); }
  }

  const counts = info?.counts;
  return <section className="notification-settings" aria-busy={busy}>
    <div className="section-heading"><h2>アカウントを消す</h2></div>
    {!info && <button type="button" className="goal-button" disabled={busy} onClick={open}>消える物を確認する</button>}
    {info && counts && <>
      <ul>
        <li>個人のゴール {counts.goals} 件</li>
        <li>書いたコメントとチャット {counts.comments + counts.messages} 件</li>
        <li>Claude への依頼と結果 {counts.requests} 件</li>
        <li>つないだパソコン {counts.machines} 台と AI の鍵 {counts.keys} 本</li>
        <li>パスキー {counts.passkeys} 本と復旧コード</li>
        <li>自分だけのグループ {counts.sole_teams.map(team => team.name).join('、') || 'なし'}</li>
      </ul>
      <p>ほかの人がいるグループのゴールと議事録は残り、あなたの名前は出なくなります。</p>
      <p><strong>消すと元に戻せません（障害から戻すための記録には最大 30 日ほど残ります）。</strong></p>
      {counts.machines > 0 && <p>パソコンに入れた受け取り役は、自動では消えません。先に外してください（あとからでも外せます）。外し方は、<a href={guideHash} target="_blank" rel="noopener noreferrer">使い方の案内</a>の「やめるとき」にあります。</p>}
      {info.running_requests > 0 && <p>いま終わっていない依頼が {info.running_requests} 件あります。結果は受け取れなくなります。</p>}
      {info.blocking_teams.length ? <>
        {!error && <p>ほかの人がいるグループの管理者があなただけです。グループの設定で、ほかの人を管理者にするか、グループを消してから、もう一度お試しください。</p>}
        <ul>{info.blocking_teams.map(team => <li key={team.id}><a href={teamSettingsHash(team.id)}>{team.name} の設定</a>（ほかに {team.members} 人）</li>)}</ul>
      </> : <form className="passkey-form" onSubmit={submit}>
        <label htmlFor="delete-email">確認のため、自分のメールアドレスを入力してください</label>
        <input id="delete-email" inputMode="email" autoComplete="off" value={confirm} disabled={busy} onChange={e => setConfirm(e.target.value)} />
        <label htmlFor="delete-password">今のパスワード</label>
        <input id="delete-password" type="password" autoComplete="current-password" maxLength={200} value={password} disabled={busy} onChange={e => setPassword(e.target.value)} />
        <button className="goal-button danger" disabled={busy || !confirm.trim() || !password}>アカウントを消す</button>
      </form>}
      <div className="goal-actions"><button className="goal-button" type="button" disabled={busy} onClick={() => {
        setInfo(null); setError(''); setConfirm(''); setPassword('');
      }}>閉じる</button></div>
    </>}
    {error && <p role="alert" className="error-message">{error}</p>}
  </section>;
}
