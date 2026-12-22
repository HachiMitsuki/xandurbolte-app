import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { PublicUser } from '../shared/auth';
import type { InvitationRole, TeamInvitation, TeamMember, TeamRole } from '../shared/teams';
import { teamRoles } from '../shared/teams';
import { ApiError, teamApi } from './api';
import { GoalDialog } from './GoalDialog';
import type { TeamsState } from './useTeams';
import { localDate } from './today-view';
import {
  dateTimeLabel, invitationRoles, invitationState, inviteLink, roleLabels, teamHash, teamListHash, teamPermissions, validTeamText,
} from './team-view';

const message = (cause: unknown) => cause instanceof ApiError ? cause.message : '処理に失敗しました。もう一度お試しください。';
type Modal = { kind: 'leave' } | { kind: 'remove'; member: TeamMember } | { kind: 'revoke'; invitation: TeamInvitation } | { kind: 'delete' };
type Place = 'top' | 'name' | 'myName' | 'members' | 'invite';

function NameForm({ id, label, value, busy, hint, onSave }: { id: string; label: string; value: string; busy: boolean; hint: string; onSave: (value: string) => Promise<boolean> }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => { setDraft(value); }, [value]);
  const length = [...draft.trim()].length;
  const valid = validTeamText(draft);
  const changed = draft.trim() !== value;
  return <form className="team-name-form" onSubmit={(event) => { event.preventDefault(); if (valid && changed && !busy) void onSave(draft); }}>
    <label htmlFor={id}>{label}</label>
    <div className="team-name-row"><input id={id} value={draft} disabled={busy} onChange={(event) => setDraft(event.target.value)} />
      <button className="goal-button primary" disabled={busy || !valid || !changed}>保存</button></div>
    <p className={valid ? 'field-hint' : 'field-hint error-text'}>{length} / 64文字。{hint}</p>
  </form>;
}

// #/teams/<id>/settings: グループ名・自分の表示名・メンバー・招待リンク・抜ける・消す。
export function TeamSettingsScreen({ user, teamId, teams }: { user: PublicUser; teamId: string; teams: TeamsState }) {
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [invitations, setInvitations] = useState<TeamInvitation[]>([]);
  const [loading, setLoading] = useState(true);
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // 失敗の文は、操作した欄の中に出す（長い画面の下で操作しても見落とさないように）。
  const [errorAt, setErrorAt] = useState<Place>('top');
  const [modal, setModal] = useState<Modal | null>(null);
  const [inviteRole, setInviteRole] = useState<InvitationRole>('editor');
  // 作った招待リンクはこの画面の中にだけ持つ。画面を離れると消え、二度と表示できない。
  const [created, setCreated] = useState<{ link: string; role: InvitationRole } | null>(null);
  const [copied, setCopied] = useState('');
  const [now, setNow] = useState(() => new Date());
  const mounted = useRef(true);
  const locked = useRef(false);
  const request = useRef(0);
  const askedTeams = useRef(false);

  const team = teams.teams.find((item) => item.id === teamId);
  const me = members.find((member) => member.user_id === user.id);
  const role: TeamRole | null = me?.role ?? team?.role ?? null;
  const can = teamPermissions(role);
  const teamName = team?.name ?? 'グループ';

  async function load() {
    const number = ++request.current;
    const people = await teamApi.members(teamId);
    if (!mounted.current || number !== request.current) return;
    setMembers(people.members);
    const admin = people.members.find((member) => member.user_id === user.id)?.role === 'admin';
    const list = admin ? await teamApi.invitations(teamId) : { invitations: [] };
    if (!mounted.current || number !== request.current) return;
    setInvitations(list.invitations); setNow(new Date());
  }
  useEffect(() => {
    mounted.current = true;
    setLoading(true);
    void load().catch((cause: unknown) => {
      if (!mounted.current) return;
      if (cause instanceof ApiError && cause.status === 404) setMissing(true); else setError(message(cause));
    }).finally(() => { if (mounted.current) setLoading(false); });
    return () => { mounted.current = false; request.current++; };
  }, [teamId]);
  useEffect(() => {
    if (team || teams.loading || askedTeams.current || missing) return;
    askedTeams.current = true;
    void teams.refresh().catch(() => {});
  }, [team, teams.loading, missing]);

  async function run(action: () => Promise<void>, reload: { members?: boolean; teams?: boolean } = { members: true }, place: Place = 'top'): Promise<boolean> {
    if (locked.current) return false;
    locked.current = true; setBusy(true); setError(''); setErrorAt(place); setCopied('');
    try {
      await action();
      try { await Promise.all([reload.members ? load() : null, reload.teams ? teams.refresh() : null]); }
      catch (cause) { if (mounted.current) setError(`操作は保存されましたが、表示の更新に失敗しました。${message(cause)}`); }
      return true;
    } catch (cause) { if (mounted.current) setError(message(cause)); return false; }
    finally { locked.current = false; if (mounted.current) setBusy(false); }
  }
  async function leaveTeam(action: () => Promise<void>) {
    // 抜けた・消した後はこのグループを読めないので、一覧だけ読み直して一覧の画面へ移る。
    if (locked.current) return;
    locked.current = true; setBusy(true); setError(''); setErrorAt('top');
    try {
      await action();
      await teams.refresh().catch(() => {});
      window.location.hash = teamListHash;
    } catch (cause) { if (mounted.current) setError(message(cause)); }
    finally { locked.current = false; if (mounted.current) setBusy(false); }
  }
  async function submitModal(event: FormEvent) {
    event.preventDefault();
    if (!modal || busy) return;
    const current = modal;
    if (current.kind === 'leave') return leaveTeam(() => teamApi.removeMember(teamId, user.id));
    if (current.kind === 'delete') return leaveTeam(() => teamApi.remove(teamId));
    const saved = current.kind === 'remove'
      ? await run(() => teamApi.removeMember(teamId, current.member.user_id))
      : await run(() => teamApi.revokeInvitation(teamId, current.invitation.id));
    if (saved) setModal(null);
  }
  async function createInvitation() {
    setCreated(null);
    await run(async () => {
      const result = await teamApi.invite(teamId, inviteRole);
      if (mounted.current) setCreated({ link: inviteLink(window.location.origin, result.secret), role: result.invitation.role });
    }, { members: true }, 'invite');
  }
  async function copy(value: string) {
    setCopied('');
    try { await navigator.clipboard.writeText(value); setCopied('招待リンクをコピーしました。'); }
    catch { setCopied('コピーできませんでした。表示されたリンクを選んでコピーしてください。'); }
  }

  if (missing) return <section className="empty-state" aria-labelledby="team-missing-title">
    <span className="empty-mark" aria-hidden="true">◇</span>
    <h2 id="team-missing-title">グループが見つかりません</h2>
    <p>このグループから抜けたか、グループが消された可能性があります。</p>
    <a className="goal-button" href={teamListHash}>グループの一覧へ</a>
  </section>;

  const errorIn = (place: Place) => error && !modal && errorAt === place ? <p className="error-message" role="alert">{error}</p> : null;
  const modalTitle = modal?.kind === 'leave' ? 'このグループから抜ける' : modal?.kind === 'remove' ? 'メンバーを外す'
    : modal?.kind === 'revoke' ? '招待リンクを取り消す' : 'グループを消す';
  return <section className="teams-screen team-settings" aria-labelledby="team-settings-title" aria-busy={busy || loading}>
    <header className="ai-heading"><div><p className="eyebrow"><a className="team-bar-back" href={teamHash(teamId)}>← {teamName} の木へ戻る</a></p>
      <h1 id="team-settings-title">グループの設定</h1></div>
      {role && <span className="role-badge">あなたは {roleLabels[role]}</span>}
    </header>
    {loading && <p className="muted" role="status">設定を読み込んでいます…</p>}
    {errorIn('top')}

    <section className="team-panel" aria-labelledby="team-name-title"><h2 id="team-name-title">グループ名</h2>
      {can.canManage ? <NameForm id="team-rename" label="グループの名前" value={teamName} busy={busy || !team} hint="メンバー全員に見えます。"
        onSave={(name) => run(async () => { await teamApi.rename(teamId, name); }, { teams: true }, 'name')} />
        : <p className="team-plain-name">{teamName}</p>}
      {errorIn('name')}
    </section>

    <section className="team-panel" aria-labelledby="my-name-title"><h2 id="my-name-title">あなたの表示名</h2>
      <NameForm id="team-my-name" label="このグループでの表示名" value={me?.display_name ?? ''} busy={busy || !me} hint="コメントや「最後に直した人」に出ます。"
        onSave={(name) => run(async () => { await teamApi.setMyName(teamId, name); }, { members: true, teams: true }, 'myName')} />
      {errorIn('myName')}
    </section>

    <section className="team-panel" aria-labelledby="members-title"><h2 id="members-title">メンバー <span className="muted">{members.length}人</span></h2>
      {errorIn('members')}
      {members.length > 0 && <table className="key-table member-table"><thead><tr><th scope="col">表示名</th><th scope="col">権限</th><th scope="col">入った日</th>
        {can.canManage && <th scope="col">メールアドレス</th>}{can.canManage && <th scope="col"><span className="visually-hidden">操作</span></th>}</tr></thead>
        <tbody>{members.map((member) => <tr key={member.user_id}>
          <th scope="row">{member.display_name}{member.user_id === user.id && <span className="muted">（あなた）</span>}</th>
          <td data-label="権限">{can.canManage
            ? <select aria-label={`${member.display_name}の権限`} value={member.role} disabled={busy} onChange={(event) => {
              const next = event.target.value as TeamRole;
              void run(async () => { await teamApi.setRole(teamId, member.user_id, next); }, { members: true, teams: member.user_id === user.id }, 'members');
            }}>{teamRoles.map((item) => <option key={item} value={item}>{roleLabels[item]}</option>)}</select>
            : roleLabels[member.role]}</td>
          <td data-label="入った日"><time dateTime={member.joined_at}>{localDate(new Date(member.joined_at))}</time></td>
          {can.canManage && <td data-label="メール">{member.email ?? ''}</td>}
          {can.canManage && <td>{member.user_id !== user.id && <button className="goal-button danger" disabled={busy} aria-label={`${member.display_name}を外す`} onClick={() => { setError(''); setModal({ kind: 'remove', member }); }}>外す</button>}</td>}
        </tr>)}</tbody></table>}
      <p className="muted">管理する人: 招待・メンバーの権限の切り替えと外す・ゴールを消す・グループ名の変更と削除もできます。書ける人: ゴールを作る・直す・完了・移す。見るだけの人: 読む・コメントだけ。</p>
    </section>

    {can.canManage && <section className="team-panel" aria-labelledby="invite-title"><h2 id="invite-title">招待リンク</h2>
      <p className="muted">リンクを渡した相手が、このグループに入れます。まだ登録していない人も、このリンクから登録できます。</p>
      <div className="team-invite-row">
        <label htmlFor="invite-role">招待する人の権限<select id="invite-role" value={inviteRole} disabled={busy} onChange={(event) => setInviteRole(event.target.value as InvitationRole)}>
          {invitationRoles.map((item) => <option key={item} value={item}>{roleLabels[item]}</option>)}
        </select></label>
        <button className="goal-button primary" disabled={busy} onClick={() => { void createInvitation(); }}>招待リンクを作る</button>
      </div>
      {errorIn('invite')}
      {created && <div className="key-secret invite-created">
        <div className="section-heading"><h3>招待リンク（{roleLabels[created.role]}）</h3><button className="goal-button" onClick={() => { void copy(created.link); }}>コピー</button></div>
        <pre tabIndex={0} aria-label="作った招待リンク"><code>{created.link}</code></pre>
        <p className="team-warning"><strong>このリンクは 1 回だけ使えます。7 日で切れます。この画面を離れると二度と表示できません。</strong></p>
        <p role="status">{copied}</p>
      </div>}
      <h3 className="team-subtitle">作った招待</h3>
      {invitations.length === 0 ? <p className="muted">招待はまだありません。</p>
        : <table className="key-table invitation-table"><thead><tr><th scope="col">作った日</th><th scope="col">権限</th><th scope="col">期限</th><th scope="col">状態</th><th scope="col"><span className="visually-hidden">操作</span></th></tr></thead>
          <tbody>{invitations.map((invitation) => {
            const state = invitationState(invitation, now);
            return <tr key={invitation.id}>
              <th scope="row"><time dateTime={invitation.created_at}>{dateTimeLabel(invitation.created_at)}</time></th>
              <td data-label="権限">{roleLabels[invitation.role]}</td>
              <td data-label="期限"><time dateTime={invitation.expires_at}>{dateTimeLabel(invitation.expires_at)}</time></td>
              <td data-label="状態"><span className={`invite-state invite-${state.kind}`}>{state.label}</span></td>
              <td>{state.revocable && <button className="goal-button danger" disabled={busy} aria-label={`${dateTimeLabel(invitation.created_at)}に作った招待を取り消す`} onClick={() => { setError(''); setModal({ kind: 'revoke', invitation }); }}>取り消す</button>}</td>
            </tr>;
          })}</tbody></table>}
    </section>}

    <section className="team-panel danger-zone" aria-labelledby="danger-title"><h2 id="danger-title">抜ける・消す</h2>
      <div className="goal-actions">
        <button className="goal-button danger" disabled={busy || !me} onClick={() => { setError(''); setModal({ kind: 'leave' }); }}>このグループから抜ける</button>
        {can.canManage && <button className="goal-button danger" disabled={busy || !team} onClick={() => { setError(''); setModal({ kind: 'delete' }); }}>グループを消す</button>}
      </div>
      <p className="muted">グループには管理する人が 1 人以上必要です。最後の管理する人は、抜ける前に、ほかの人を管理する人にしてください。</p>
    </section>

    {modal && <GoalDialog title={modalTitle} busy={busy} onClose={() => { setModal(null); setError(''); }}>
      <form onSubmit={(event) => { void submitModal(event); }}>
        {modal.kind === 'leave' && <p>「{teamName}」から抜けます。<strong>このグループのゴールとコメントが見えなくなります。</strong>もう一度入るには、新しい招待リンクが要ります。</p>}
        {modal.kind === 'remove' && <p>「{modal.member.display_name}」をこのグループから外します。この人は、このグループのゴールとコメントが見えなくなります。</p>}
        {modal.kind === 'revoke' && <p>{dateTimeLabel(modal.invitation.created_at)} に作った招待リンク（{roleLabels[modal.invitation.role]}）を取り消します。取り消したリンクでは入れなくなります。</p>}
        {modal.kind === 'delete' && <p>「<strong>{teamName}</strong>」を消します。<strong>グループのゴール・コメントは、メンバー全員から見えなくなります。元には戻せません。</strong></p>}
        {error && <p className="error-message" role="alert">{error}</p>}
        <div className="goal-actions dialog-actions"><button type="button" className="goal-button" disabled={busy} onClick={() => { setModal(null); setError(''); }}>やめる</button>
          <button className="goal-button danger" disabled={busy}>{busy ? '処理しています…' : modal.kind === 'leave' ? '抜ける' : modal.kind === 'remove' ? '外す' : modal.kind === 'revoke' ? '取り消す' : '消す'}</button></div>
      </form>
    </GoalDialog>}
  </section>;
}
