import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { PublicUser } from '../shared/auth';
import type { Goal, GoalSummary } from '../shared/goals';
import type { TeamComment, TeamGoal, TeamGoalPatch, TeamMember } from '../shared/teams';
import { ApiError, teamApi, todayApi } from './api';
import { GoalTree, descendantIds, goalPath, goalsInTreeOrder } from './GoalTree';
import { TreeResizer } from './TreeResizer';
import { GoalStatusBadge, GoalStatusMark } from './StatusBadge';
import { GoalDueDate, GoalEditor, GoalMarkdown } from './GoalEditor';
import { GoalDialog } from './GoalDialog';
import { GoalClaudeRequests } from './GoalClaudeRequests';
import { aiTimeLabel } from './ai-view';
import type { TeamsState } from './useTeams';
import type { TodayState } from './useTodayTodos';
import {
  assigneeOptions, childProgress, progressDescription, progressLabel, recentGoals,
  hasUnread, teamHash, teamListHash, teamPermissions,
} from './team-view';
import { TeamBar } from './TeamBar';

const message = (error: unknown) => error instanceof ApiError ? error.message : '処理に失敗しました。もう一度お試しください。';
type Modal = { kind: 'create'; parentId: string | null } | { kind: 'move'; goal: TeamGoal } | { kind: 'delete'; goal: TeamGoal } | { kind: 'comment'; comment: TeamComment };
/** どれを読み直すか。木は「開いたとき」と「操作したとき」だけ読む。 */
interface Parts { members?: boolean; tree?: boolean; detail?: boolean; comments?: boolean }
const everything: Parts = { members: true, tree: true, detail: true, comments: true };

// 個人の「ゴール」画面と同じ見た目・操作。違いは権限での出し分けと、グループだけに出す物
// （子の完了数・担当・最後に直した人・最近更新されたゴール）。
// 「今日のToDoに入れる／外す」は見るだけの人にも出す（自分の今日のToDoに入るだけ）。「Claude への依頼」は書ける人以上だけ。
export function TeamGoalScreen({ user, teamId, goalId, teams, today }: { user: PublicUser; teamId: string; goalId: string | null; teams: TeamsState; today: TodayState }) {
  const [goals, setGoals] = useState<GoalSummary[]>([]);
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [goal, setGoal] = useState<TeamGoal | null>(null);
  const [comments, setComments] = useState<TeamComment[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [missing, setMissing] = useState(false);
  const [modal, setModal] = useState<Modal | null>(null);
  const [newTitle, setNewTitle] = useState('');
  const [parentChoice, setParentChoice] = useState('');
  const [commentText, setCommentText] = useState('');
  const selectedRef = useRef(goalId);
  const opened = useRef(false);
  const askedTeams = useRef(false);
  const locked = useRef(false);
  const requestNumber = useRef(0);
  const mounted = useRef(true);

  const team = teams.teams.find((item) => item.id === teamId);
  const me = members.find((member) => member.user_id === user.id);
  const role = me?.role ?? team?.role ?? null;
  const can = teamPermissions(role);
  const teamName = team?.name ?? 'グループ';

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; requestNumber.current++; };
  }, []);
  // 一覧にまだ無いグループ（別の画面で入った直後など）は、名前のために 1 回だけ一覧を読み直す。
  useEffect(() => {
    if (team || teams.loading || askedTeams.current || missing) return;
    askedTeams.current = true;
    void teams.refresh().catch(() => {});
  }, [team, teams.loading, missing]);

  function navigate(id: string | null) {
    window.location.hash = teamHash(teamId, id);
  }

  async function load(parts: Parts) {
    const number = ++requestNumber.current;
    const id = selectedRef.current;
    const stale = () => !mounted.current || number !== requestNumber.current;
    if (parts.tree || parts.members) {
      const [index, people] = await Promise.all([parts.tree ? teamApi.goals(teamId) : null, parts.members ? teamApi.members(teamId) : null]);
      if (stale()) return;
      if (index) setGoals(index.goals);
      if (people) setMembers(people.members);
      if (index && people) opened.current = true;
    }
    if (id && (parts.detail || parts.comments)) {
      const [detail, discussion] = await Promise.all([parts.detail ? teamApi.goal(teamId, id) : null, parts.comments ? teamApi.comments(teamId, id) : null]);
      if (stale() || selectedRef.current !== id) return;
      if (detail) setGoal(detail.goal);
      if (discussion) setComments(discussion.comments);
    }
  }
  function failed(cause: unknown) {
    // メンバーでない・グループが消された（開くときの404）は、グループごと見つからない扱いにする。
    if (!opened.current && cause instanceof ApiError && cause.status === 404) setMissing(true);
    else setError(message(cause));
  }
  async function reload() {
    setError(''); setLoading(true);
    try { await load(everything); } catch (cause) { failed(cause); }
    finally { if (mounted.current) setLoading(false); }
  }

  // 選んだゴールが変わったら、詳細とコメントだけ読む（木は読み直さない）。最初の 1 回だけ木とメンバーも読む。
  useEffect(() => {
    selectedRef.current = goalId;
    setGoal(null); setComments([]); setCommentText(''); setModal(null); setError('');
    if (opened.current && !goalId) { setLoading(false); return; }
    let active = true;
    window.scrollTo({ top: 0, behavior: 'auto' });
    setLoading(true);
    void load(opened.current ? { detail: true, comments: true } : everything)
      .catch((cause: unknown) => { if (active) failed(cause); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; requestNumber.current++; };
  }, [goalId]);

  async function run(action: () => Promise<void>, parts: Parts): Promise<boolean> {
    if (locked.current) return false;
    locked.current = true; setBusy(true); setError('');
    try {
      await action();
      try { await load(parts); }
      catch (cause) { setError(`操作は保存されましたが、表示の更新に失敗しました。${message(cause)}`); }
      return true;
    } catch (cause) {
      setError(message(cause));
      // 権限が足りない（403）ときは、権限が変わったかもしれないのでメンバー一覧だけ読み直して出し分けを合わせる。
      if (cause instanceof ApiError && cause.status === 403) void teamApi.members(teamId).then((data) => { if (mounted.current) setMembers(data.members); }).catch(() => {});
      return false;
    } finally { locked.current = false; if (mounted.current) setBusy(false); }
  }
  async function patch(fields: TeamGoalPatch) {
    if (!goal || !can.canEdit) return false;
    const id = goal.id;
    return run(async () => {
      const updated = await teamApi.patchGoal(teamId, id, fields);
      if (selectedRef.current === id) setGoal(updated.goal);
    }, { tree: true });
  }
  async function move(id: string, parentId: string | null, index: number) {
    if (!can.canEdit) return false;
    return run(async () => { await teamApi.moveGoal(teamId, id, parentId, index); }, { tree: true, detail: true });
  }
  // 自分の今日のToDoに入れる・外す。グループの木は読み直さず、今日のToDoだけを読み直す。
  async function toggleToday(id: string, inToday: boolean) {
    return run(async () => {
      if (inToday) await todayApi.remove(id); else await todayApi.add(id);
      await today.refresh();
    }, {});
  }

  const progress = childProgress(goals);
  const children = goals.filter((item) => item.parent_id === goal?.id).sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
  const crumbs = goal ? goalPath(goals, goal.id) : [];
  const excluded = modal?.kind === 'move' ? descendantIds(goals, modal.goal.id) : new Set<string>();
  const goalProgress = goal ? progress.get(goal.id) : undefined;
  const recent = recentGoals(goals, members);
  const inToday = goal ? today.todos.some((row) => row.goal_id === goal.id) : false;

  function openCreate(parentId: string | null) { setNewTitle(''); setError(''); setModal({ kind: 'create', parentId }); }
  async function submitModal(event: FormEvent) {
    event.preventDefault();
    if (!modal || busy) return;
    const current = modal;
    // 作った・消した後に開くゴール。木を読み直してから住所を変える（詳細は住所の変化で読む）。
    const after: { open?: string | null } = {};
    const saved = current.kind === 'create'
      ? await run(async () => { after.open = (await teamApi.createGoal(teamId, current.parentId, newTitle)).goal.id; }, { tree: true })
      : current.kind === 'move'
        ? await run(async () => {
          const parentId = parentChoice || null;
          await teamApi.moveGoal(teamId, current.goal.id, parentId, goals.filter((item) => item.parent_id === parentId && item.id !== current.goal.id).length);
        }, { tree: true, detail: true })
        : current.kind === 'delete'
          ? await run(async () => { await teamApi.removeGoal(teamId, current.goal.id); after.open = current.goal.parent_id; }, { tree: true })
          : await run(async () => { await teamApi.removeComment(teamId, current.comment.id); }, { comments: true });
    if (!saved) return;
    setModal(null);
    if (after.open !== undefined) navigate(after.open);
  }
  const modalTitle = modal?.kind === 'create' ? (modal.parentId ? '子ゴールを作る' : '上のゴールを作る')
    : modal?.kind === 'move' ? 'ゴールを移す' : modal?.kind === 'delete' ? 'ゴールを消す' : 'コメントを消す';

  if (missing) return <section className="empty-state team-missing" aria-labelledby="team-missing-title">
    <span className="empty-mark" aria-hidden="true">◇</span>
    <h2 id="team-missing-title">グループが見つかりません</h2>
    <p>このグループから抜けたか、グループが消された可能性があります。</p>
    <a className="goal-button" href={teamListHash}>グループの一覧へ</a>
  </section>;

  const retry = <button className="goal-button" disabled={busy} onClick={() => { void reload(); }}>読み直す</button>;
  return <div className={`goals-screen team-goals-screen ${goalId ? 'show-detail' : ''}`} aria-busy={busy}>
    <TeamBar teamId={teamId} teamName={teamName} role={role} current="goals" unread={!!team && hasUnread(team)} />
    {!goalId && (loading || error) && <div className="tree-feedback">
      {loading && <p role="status">ゴールを読み込んでいます…</p>}
      {error && !modal && <p role="alert" className="error-message">{error}{retry}</p>}
    </div>}
    <GoalTree goals={goals} selected={goalId} busy={busy} canEdit={can.canEdit}
      onSelect={(id) => { if (goalId !== id) navigate(id); }} onCreate={() => openCreate(null)} onMove={move}
      rowExtra={(item) => {
        const counts = progress.get(item.id);
        return counts ? <span className="tree-progress" aria-label={progressDescription(counts)}>{progressLabel(counts)}</span> : null;
      }} />
    <TreeResizer />
    <div className="goal-detail">
      {goalId && <button className="goal-button back-to-tree" onClick={() => navigate(null)} disabled={busy}>← 木へ戻る</button>}
      {goalId && error && !modal && <div role="alert" className="error-message">{error}{retry}</div>}
      {goalId && loading && <p className="muted" role="status">ゴールを読み込んでいます…</p>}
      {!goalId && !loading && (goals.length === 0 ? <div className="goal-welcome"><span className="empty-mark" aria-hidden="true">◇</span><h2>理想から、一歩ずつ。</h2>
        <p>{can.canEdit ? 'このグループの最初のゴールを作りましょう。' : 'このグループには、まだゴールがありません。'}</p>
        {can.canEdit && <button className="goal-button primary" disabled={busy} onClick={() => openCreate(null)}>＋ 上のゴール</button>}</div>
        : <section className="recent-goals" aria-labelledby="recent-title"><h2 id="recent-title">最近更新されたゴール</h2>
          <ul>{recent.map(({ goal: item, by }) => <li key={item.id}><button className="recent-goal" disabled={busy} onClick={() => navigate(item.id)}>
            <GoalStatusBadge goal={item} />
            <span className="recent-goal-title">{item.title}</span>
            <small>{by ?? '—'}・<time dateTime={item.updated_at}>{aiTimeLabel(item.updated_at)}</time></small>
          </button></li>)}</ul>
          <p className="muted">木からゴールを選ぶと、ここに中身が開きます。</p>
        </section>)}
      {goal && <article key={goal.id}>
        <nav className="goal-breadcrumb" aria-label="パンくず"><button disabled={busy} onClick={() => navigate(null)}>ゴール</button>
          {crumbs.map((item, index) => <span key={item.id}><span aria-hidden="true"> › </span>{index === crumbs.length - 1 ? <span aria-current="page">{item.title}</span> : <button disabled={busy} onClick={() => navigate(item.id)}>{item.title}</button>}</span>)}
        </nav>
        <div className="goal-title"><GoalEditor label="名前" value={goal.title} max={128} required busy={busy} readOnly={!can.canEdit} onSave={(title) => patch({ title })}><span>{goal.title}</span></GoalEditor></div>
        <div className="goal-chips">
          {can.canEdit
            ? <label className={`goal-chip status-chip goal-chip-${goal.status}`}><GoalStatusMark tone={goal.status} />状態 <select aria-label="状態" value={goal.status} disabled={busy} onChange={(event) => { void patch({ status: event.target.value as Goal['status'] }); }}><option value="none">まだ</option><option value="doing">進行中</option></select></label>
            : <span className={`goal-chip status-chip goal-chip-${goal.status}`}><GoalStatusMark tone={goal.status} />状態 {goal.status === 'doing' ? '進行中' : 'まだ'}</span>}
          {goal.completed_at && <span className="goal-chip completed"><GoalStatusMark tone="done" />完了</span>}
          {goalProgress && <span className="goal-chip" aria-label={progressDescription(goalProgress)}>子の完了 {progressLabel(goalProgress)}</span>}
          {can.canEdit
            ? <label className="goal-chip">担当 <select aria-label="担当" value={goal.assignee_user_id ?? ''} disabled={busy} onChange={(event) => { void patch({ assignee_user_id: event.target.value || null }); }}>
              {assigneeOptions(members, goal.assignee_user_id).map((option) => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}
            </select></label>
            : <span className="goal-chip">担当: {goal.assignee_user_id ? goal.assignee_name ?? '抜けた人' : 'なし'}</span>}
          {can.canEdit
            ? <GoalDueDate value={goal.due_date} busy={busy} onSave={(due_date) => patch({ due_date })} />
            : goal.due_date && <span className="goal-chip">期限 {goal.due_date}</span>}
          <span className="goal-chip updated-stamp">最後に直した人: {goal.updated_by_name ?? (goal.updated_by_user_id ? '抜けた人' : '—')}・<time dateTime={goal.updated_at}>{aiTimeLabel(goal.updated_at)}</time></span>
          {goal.last_ai_at && <span className="goal-chip ai-stamp">最後に AI が書いた: {aiTimeLabel(goal.last_ai_at)}（{goal.last_ai_name}）</span>}
        </div>
        {can.canComment && <div className="goal-actions main-actions">
          <button className="goal-button" disabled={busy || today.loading || !!today.error} onClick={() => { void toggleToday(goal.id, inToday); }}>{inToday ? '今日のToDoから外す' : '今日のToDoに入れる'}</button>
          {can.canEdit && <>
            <button className={goal.completed_at ? "goal-button" : "goal-button primary"} disabled={busy} onClick={() => { void patch({ completed: !goal.completed_at }); }}>{goal.completed_at ? '完了を取り消す' : '完了にする'}</button>
            <button className="goal-button" disabled={busy} onClick={() => openCreate(goal.id)}>＋ 子ゴール</button>
            <button className="goal-button" disabled={busy} onClick={() => { setParentChoice(goal.parent_id ?? ''); setError(''); setModal({ kind: 'move', goal }); }}>移す</button>
          </>}
          {can.canDelete && <button className="goal-button danger" disabled={busy} onClick={() => { setError(''); setModal({ kind: 'delete', goal }); }}>消す</button>}
        </div>}
        <section className="goal-ideal" aria-labelledby="ideal-title"><h2 id="ideal-title">理想</h2><GoalEditor label="理想" value={goal.ideal} max={4000} multiline busy={busy} readOnly={!can.canEdit} onSave={(ideal) => patch({ ideal })}>
          <span className={`ideal-text ${goal.ideal ? '' : 'muted'}`}>{goal.ideal || (can.canEdit ? 'どんな状態になったら、うれしいですか？' : '理想はまだ書かれていません。')}</span>
        </GoalEditor></section>
        <nav className="goal-jumps" aria-label="詳細の節へ移動">
          {[['goal-body', '本文'], ['goal-children', `子ゴール ${children.length}`], ['goal-comments', `コメント ${comments.length}`]].map(([id, label]) => <button key={id} onClick={() => document.getElementById(id!)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>{label}</button>)}
        </nav>
        <section id="goal-body" className="goal-section" aria-labelledby="body-title"><h2 id="body-title">本文</h2>
          <GoalEditor label="本文" value={goal.body} max={100000} multiline busy={busy} readOnly={!can.canEdit} onSave={(body) => patch({ body })}>
            {goal.body ? <GoalMarkdown body={goal.body} /> : <p className="muted">{can.canEdit ? '考えたことや、進め方を残しましょう。' : '本文はまだ書かれていません。'}</p>}
          </GoalEditor>
        </section>
        <section id="goal-children" className="goal-section" aria-labelledby="children-title"><div className="section-heading"><h2 id="children-title">子ゴール <span>{children.length}</span></h2>{can.canEdit && <button className="goal-button" disabled={busy} onClick={() => openCreate(goal.id)}>＋ 子ゴール</button>}</div>
          {children.length === 0 && <p className="muted">子ゴールはまだありません。</p>}
          <ul className="child-goals">{children.map((child, index) => <li key={child.id}>
            <button className="child-select" disabled={busy} onClick={() => navigate(child.id)}><GoalStatusBadge goal={child} /><span>{child.title}</span></button>
            {can.canEdit && <div className="child-order"><button className="goal-button" aria-label={`${child.title}を上へ`} disabled={busy || index === 0} onClick={() => { void move(child.id, goal.id, index - 1); }}>↑</button><button className="goal-button" aria-label={`${child.title}を下へ`} disabled={busy || index === children.length - 1} onClick={() => { void move(child.id, goal.id, index + 1); }}>↓</button></div>}
          </li>)}</ul>
        </section>
        {/* 依頼と結果は頼んだ本人にだけ出る。依頼が進むとコメントが増えるので、詳細とコメントだけ読み直す。 */}
        {can.canEdit && <GoalClaudeRequests key={goal.id} goalId={goal.id} teamId={teamId} onChanged={() => load({ detail: true, comments: true })} />}
        <section id="goal-comments" className="goal-section" aria-labelledby="comments-title"><h2 id="comments-title">コメント <span>{comments.length}</span></h2>
          {comments.length === 0 && <p className="muted">コメントはまだありません。</p>}
          <ul className="goal-comments">{comments.map((comment) => {
            const author = comment.ai_name ? `${comment.ai_name}（AI）` : comment.display_name ?? '抜けた人';
            return <li key={comment.id}><div className="comment-avatar" aria-hidden="true">{comment.ai_name ? 'AI' : [...(comment.display_name ?? '?')][0]}</div><div className="comment-bubble">
              <div className="comment-meta"><span>{author}</span><time dateTime={comment.created_at}>{new Date(comment.created_at).toLocaleString('ja-JP')}</time>
                {comment.user_id === user.id && <button className="comment-delete" disabled={busy} onClick={() => { setError(''); setModal({ kind: 'comment', comment }); }}>消す</button>}
              </div>
              <p>{comment.text}</p>
            </div></li>;
          })}</ul>
          {can.canComment && <form className="comment-form" onSubmit={(event) => {
            event.preventDefault(); const id = goal.id;
            void run(async () => { await teamApi.comment(teamId, id, commentText); if (selectedRef.current === id) setCommentText(''); }, { comments: true });
          }}><label htmlFor="comment-text">コメントを書く</label><textarea id="comment-text" rows={3} value={commentText} disabled={busy} onChange={(event) => setCommentText(event.target.value)} placeholder="気づいたことや、次に進めること" />
            <div className="editor-footer"><span className="muted">{[...commentText].length} / 4000文字</span><button className="goal-button primary" disabled={busy || !commentText.trim() || [...commentText.trim()].length > 4000}>送る</button></div>
          </form>}
        </section>
      </article>}
    </div>
    {modal && <GoalDialog title={modalTitle} busy={busy} onClose={() => { setModal(null); setError(''); }}>
      <form onSubmit={(event) => { void submitModal(event); }}>
        {modal.kind === 'create' && <label>名前<input autoFocus value={newTitle} required disabled={busy} onChange={(event) => setNewTitle(event.target.value)} placeholder="辿り着きたい状態を書く" /></label>}
        {modal.kind === 'move' && <><p className="muted">「{modal.goal.title}」を、選んだ親の最後へ移します。</p><label>移動先の親<select autoFocus value={parentChoice} disabled={busy} onChange={(event) => setParentChoice(event.target.value)}>
          <option value="">いちばん上</option>{goalsInTreeOrder(goals).filter((item) => !excluded.has(item.id)).map((item) => <option key={item.id} value={item.id}>{goalPath(goals, item.id).map((ancestor) => ancestor.title).join(' › ')}</option>)}
        </select></label></>}
        {modal.kind === 'delete' && <p>「{modal.goal.title}」を消します。<strong>子ゴールと、その下のゴール・コメントも、グループのメンバー全員から見えなくなります。</strong></p>}
        {modal.kind === 'comment' && <><p>このコメントを消しますか？</p><blockquote className="delete-comment-preview">{modal.comment.text}</blockquote></>}
        {error && <p className="error-message" role="alert">{error}</p>}
        <div className="goal-actions dialog-actions"><button type="button" className="goal-button" disabled={busy} onClick={() => { setModal(null); setError(''); }}>やめる</button>
          <button className={modal.kind === 'delete' || modal.kind === 'comment' ? "goal-button danger" : "goal-button primary"} disabled={busy || (modal.kind === 'create' && (!newTitle.trim() || [...newTitle.trim()].length > 128))}>{busy ? '保存しています…' : modal.kind === 'create' ? '作る' : modal.kind === 'move' ? '移す' : '消す'}</button></div>
      </form>
    </GoalDialog>}
  </div>;
}
