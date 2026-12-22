import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, teamApi } from './api';
import { GoalDialog } from './GoalDialog';
import type { TeamsState } from './useTeams';
import { localDate } from './today-view';
import { hasUnread, roleLabels, teamHash, validTeamText } from './team-view';

const message = (cause: unknown) => cause instanceof ApiError ? cause.message : '処理に失敗しました。もう一度お試しください。';

// #/teams: 自分のグループの一覧と「＋ グループを作る」。
export function TeamListScreen({ teams }: { teams: TeamsState }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const locked = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    // 開いたときに 1 回だけ読み直す。ログイン直後の読み込みの最中なら、その結果を使う。
    if (!teams.loading) void teams.refresh().catch(() => {});
    return () => { mounted.current = false; };
  }, []);

  async function create(event: FormEvent) {
    event.preventDefault();
    if (locked.current || !validTeamText(name) || !validTeamText(displayName)) return;
    locked.current = true; setBusy(true); setError('');
    try {
      const { team } = await teamApi.create(name, displayName);
      await teams.refresh().catch(() => {});
      if (mounted.current) setOpen(false);
      window.location.hash = teamHash(team.id);
    } catch (cause) { if (mounted.current) setError(message(cause)); }
    finally { locked.current = false; if (mounted.current) setBusy(false); }
  }

  return <section className="teams-screen" aria-labelledby="teams-title" aria-busy={busy || teams.loading}>
    <header className="ai-heading"><div><p className="eyebrow">何人かで、同じゴールの木を使う</p><h1 id="teams-title">グループ</h1></div>
      <button className="goal-button primary" disabled={busy} onClick={() => { setName(''); setDisplayName(''); setError(''); setOpen(true); }}>＋ グループを作る</button>
    </header>
    <p className="ai-intro">グループのゴールは、あなたの個人のゴールとは別の木です。グループのメンバー全員が見られます。入るには、管理する人から招待リンクをもらいます。</p>
    {teams.loading && <p className="muted" role="status">グループを読み込んでいます…</p>}
    {teams.error && !open && <p className="error-message" role="alert">{teams.error} <button className="goal-button" disabled={teams.loading} onClick={() => { void teams.refresh().catch(() => {}); }}>読み直す</button></p>}
    {!teams.loading && !teams.error && teams.teams.length === 0 && <div className="today-empty"><span className="empty-mark" aria-hidden="true">◇</span><h2>グループはまだありません</h2>
      <p className="muted">「＋ グループを作る」で作るか、もらった招待リンクを開いて入りましょう。</p></div>}
    {teams.teams.length > 0 && <ul className="team-list">{teams.teams.map((team) => <li key={team.id}>
      <a className="team-card" href={teamHash(team.id)}>
        <span className="team-card-name">{team.name}</span>
        <span className="role-badge">{roleLabels[team.role]}</span>
        {hasUnread(team) && <span className="unread-badge"><span className="unread-dot" aria-hidden="true" />チャットに新しい発言</span>}
        <small>あなたの表示名: {team.display_name}・作った日 <time dateTime={team.created_at}>{localDate(new Date(team.created_at))}</time></small>
      </a>
    </li>)}</ul>}
    {open && <GoalDialog title="グループを作る" busy={busy} onClose={() => { setOpen(false); setError(''); }}>
      <form onSubmit={(event) => { void create(event); }}>
        <div className="dialog-fields">
          <label htmlFor="team-name">グループの名前<input id="team-name" autoFocus required value={name} disabled={busy} onChange={(event) => setName(event.target.value)} placeholder="例: 家族・〇〇の制作チーム" /></label>
          <label htmlFor="team-display-name">このグループでのあなたの表示名<input id="team-display-name" required value={displayName} disabled={busy} onChange={(event) => setDisplayName(event.target.value)} placeholder="例: さくら" /></label>
        </div>
        <p className="field-hint">どちらも1〜64文字。表示名はメンバーに見えます（メールアドレスは管理する人にだけ見えます）。作った人は「管理する人」になります。</p>
        {error && <p className="error-message" role="alert">{error}</p>}
        <div className="goal-actions dialog-actions"><button type="button" className="goal-button" disabled={busy} onClick={() => { setOpen(false); setError(''); }}>やめる</button>
          <button className="goal-button primary" disabled={busy || !validTeamText(name) || !validTeamText(displayName)}>{busy ? '作っています…' : '作る'}</button></div>
      </form>
    </GoalDialog>}
  </section>;
}
