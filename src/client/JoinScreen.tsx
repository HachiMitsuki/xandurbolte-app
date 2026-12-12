import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { InvitationPeek } from '../shared/teams';
import { ApiError, invitationApi } from './api';
import type { TeamsState } from './useTeams';
import { invalidInvitationText, invitationPeekText, teamHash, teamListHash, validTeamText } from './team-view';

const message = (cause: unknown) => cause instanceof ApiError ? cause.message : '処理に失敗しました。もう一度お試しください。';

// #/join/<token>（ログイン済み）: 招待の中身を見せ、表示名を決めて参加する。
// 参加できたら住所を #/teams/<id> に置き換え、合言葉を履歴に残さない。
export function JoinScreen({ token, teams }: { token: string; teams: TeamsState }) {
  const [peek, setPeek] = useState<InvitationPeek | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [loading, setLoading] = useState(true);
  const [displayName, setDisplayName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const locked = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    let active = true;
    setLoading(true); setPeek(null); setInvalid(false); setError('');
    void invitationApi.peek(token).then((data) => { if (active) setPeek(data); }).catch((cause: unknown) => {
      if (!active) return;
      if (cause instanceof ApiError && cause.status === 404) setInvalid(true); else setError(message(cause));
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; mounted.current = false; };
  }, [token]);

  async function join(event: FormEvent) {
    event.preventDefault();
    if (locked.current || !validTeamText(displayName)) return;
    locked.current = true; setBusy(true); setError('');
    try {
      const { team } = await invitationApi.accept(token, displayName);
      await teams.refresh().catch(() => {});
      window.location.replace(teamHash(team.id));
    } catch (cause) {
      if (!mounted.current) return;
      if (cause instanceof ApiError && cause.status === 404) { setInvalid(true); setPeek(null); }
      else setError(message(cause));
    } finally { locked.current = false; if (mounted.current) setBusy(false); }
  }

  return <section className="teams-screen join-screen" aria-labelledby="join-title" aria-busy={busy || loading}>
    <header className="ai-heading"><div><p className="eyebrow">グループへの招待</p><h1 id="join-title">招待を受ける</h1></div></header>
    {loading && <p className="muted" role="status">招待を確かめています…</p>}
    {invalid && <div className="team-panel"><p className="error-message" role="alert">{invalidInvitationText}</p>
      <p className="muted">招待した人に、新しい招待リンクを作ってもらってください。</p>
      <button className="goal-button" onClick={() => window.location.replace(teamListHash)}>グループの一覧へ</button></div>}
    {error && !invalid && <p className="error-message" role="alert">{error}</p>}
    {peek && <form className="team-panel" onSubmit={(event) => { void join(event); }}>
      <p className="invite-notice">{invitationPeekText(peek)}</p>
      <label htmlFor="join-display-name">このグループでのあなたの表示名</label>
      <input id="join-display-name" autoFocus value={displayName} disabled={busy} onChange={(event) => setDisplayName(event.target.value)} placeholder="例: さくら" />
      <p className="field-hint">1〜64文字。メンバーに見えます（メールアドレスは管理する人にだけ見えます）。</p>
      <div className="goal-actions">
        <button className="goal-button primary" disabled={busy || !validTeamText(displayName)}>{busy ? '参加しています…' : '参加する'}</button>
        <button type="button" className="goal-button" disabled={busy} onClick={() => window.location.replace(teamListHash)}>参加しない</button>
      </div>
    </form>}
  </section>;
}
