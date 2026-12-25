import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { SessionUser } from '../shared/auth';
import type { Goal, GoalComment, GoalPatch, GoalSummary } from '../shared/goals';
import { ApiError, goalApi, teamApi, todayApi } from './api';
import type { TodayState } from './useTodayTodos';
import { GoalTree, descendantIds, goalPath, goalsInTreeOrder } from './GoalTree';
import { TreeResizer } from './TreeResizer';
import { GoalStatusBadge, GoalStatusMark } from './StatusBadge';
import { GoalDueDate, GoalEditor, GoalMarkdown } from './GoalEditor';
import { GoalDialog } from './GoalDialog';
import { aiTimeLabel } from './ai-view';
import { GoalClaudeRequests } from './GoalClaudeRequests';
import { ConnectPanel } from './ConnectPanel';
import type { TeamListItem } from '../shared/teams';
import { teamHash, writableTeams } from './team-view';
import type { TutorialEvent } from './tutorial-view';

const message = (error: unknown) => error instanceof ApiError ? error.message : '処理に失敗しました。もう一度お試しください。';
const selectedFromHash = () => /^#\/goals\/([^/]+)$/.exec(window.location.hash)?.[1] ?? null;
type Modal = { kind: 'create'; parentId: string | null } | { kind: 'move'; goal: Goal } | { kind: 'delete'; goal: Goal } | { kind: 'comment'; comment: GoalComment }
  | { kind: 'toTeam'; goal: Goal };

export function GoalScreen({ user, today, teams = [], connectReturned = false, onTutorial }: {
  user: SessionUser; today: TodayState; teams?: TeamListItem[]; connectReturned?: boolean; onTutorial?: (event: TutorialEvent) => void;
}) {
  const [goals, setGoals] = useState<GoalSummary[]>([]);
  const [selected, setSelected] = useState(selectedFromHash);
  const [goal, setGoal] = useState<Goal | null>(null);
  const [comments, setComments] = useState<GoalComment[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [modal, setModal] = useState<Modal | null>(null);
  const [newTitle, setNewTitle] = useState('');
  const [parentChoice, setParentChoice] = useState('');
  const [commentText, setCommentText] = useState('');
  // 「グループへ移す」の窓: 移す先のグループと、そのグループの木（選んだときだけ読む）。
  const [teamChoice, setTeamChoice] = useState('');
  const [teamGoals, setTeamGoals] = useState<GoalSummary[] | null>(null);
  const [teamParent, setTeamParent] = useState('');
  const selectedRef = useRef(selected);
  const locked = useRef(false);
  const requestNumber = useRef(0);
  const mounted = useRef(true);

  function navigate(id: string | null) {
    selectedRef.current = id;
    setSelected(id); setGoal(null); setComments([]); setCommentText(''); setModal(null); setError('');
    window.location.hash = id ? `/goals/${id}` : '/goals';
  }
  useEffect(() => {
    mounted.current = true;
    const changed = () => {
      const id = selectedFromHash();
      if (selectedRef.current === id) return;
      selectedRef.current = id;
      setSelected(id); setGoal(null); setComments([]); setCommentText(''); setModal(null); setError('');
    };
    window.addEventListener('hashchange', changed);
    return () => { mounted.current = false; requestNumber.current++; window.removeEventListener('hashchange', changed); };
  }, []);

  async function refresh() {
    const number = ++requestNumber.current;
    const id = selectedRef.current;
    const [index] = await Promise.all([goalApi.list(), today.refresh()]);
    if (!mounted.current || number !== requestNumber.current) return;
    setGoals(index.goals);
    if (id) {
      const [detail, discussion] = await Promise.all([goalApi.get(id), goalApi.comments(id)]);
      if (!mounted.current || number !== requestNumber.current || selectedRef.current !== id) return;
      setGoal(detail.goal); setComments(discussion.comments);
    }
  }
  useEffect(() => {
    let active = true;
    window.scrollTo({ top: 0, behavior: 'auto' });
    setLoading(true);
    void refresh().catch((cause: unknown) => { if (active) setError(message(cause)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; requestNumber.current++; };
  }, [selected]);

  async function run(action: () => Promise<void>): Promise<boolean> {
    if (locked.current) return false;
    locked.current = true; setBusy(true); setError('');
    try {
      await action();
      try { await refresh(); }
      catch (cause) { setError(`操作は保存されましたが、表示の更新に失敗しました。${message(cause)}`); }
      return true;
    } catch (cause) { setError(message(cause)); return false; }
    finally { locked.current = false; if (mounted.current) setBusy(false); }
  }
  async function patch(fields: GoalPatch) {
    if (!goal) return false;
    const id = goal.id;
    return run(async () => {
      const updated = await goalApi.patch(id, fields);
      if (selectedRef.current === id) setGoal(updated.goal);
    });
  }
  async function move(id: string, parentId: string | null, index: number) {
    return run(async () => { await goalApi.move(id, parentId, index); });
  }
  const children = goals.filter((item) => item.parent_id === goal?.id).sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
  const crumbs = goal ? goalPath(goals, goal.id) : [];
  const inToday = goal ? today.todos.some((row) => row.goal_id === goal.id) : false;
  const excluded = modal?.kind === 'move' ? descendantIds(goals, modal.goal.id) : new Set<string>();
  const movableTeams = writableTeams(teams);
  const choosingTeam = modal?.kind === 'toTeam';

  useEffect(() => {
    if (!choosingTeam || !teamChoice) return;
    let active = true;
    setTeamGoals(null); setTeamParent('');
    void teamApi.goals(teamChoice).then((data) => { if (active) setTeamGoals(data.goals); })
      .catch((cause: unknown) => { if (active) { setTeamGoals([]); setError(message(cause)); } });
    return () => { active = false; };
  }, [choosingTeam, teamChoice]);
  // 移したら個人の木は読み直さず、そのグループの画面のそのゴールを開く（今日のToDoの数だけ合わせる）。
  async function moveToTeam(goalId: string) {
    if (locked.current) return;
    locked.current = true; setBusy(true); setError('');
    try {
      await goalApi.moveToTeam(goalId, teamChoice, teamParent || null);
      void today.refresh().catch(() => {});
      setModal(null);
      window.location.hash = teamHash(teamChoice, goalId);
    } catch (cause) { setError(message(cause)); }
    finally { locked.current = false; if (mounted.current) setBusy(false); }
  }

  function openCreate(parentId: string | null) { setNewTitle(''); setError(''); setModal({ kind: 'create', parentId }); }
  async function submitModal(event: FormEvent) {
    event.preventDefault();
    if (!modal || busy) return;
    const current = modal;
    if (current.kind === 'toTeam') { await moveToTeam(current.goal.id); return; }
    let createdId = '';
    const saved = await run(async () => {
      if (current.kind === 'create') {
        const result = await goalApi.create(current.parentId, newTitle);
        createdId = result.goal.id;
        navigate(result.goal.id);
      } else if (current.kind === 'move') {
        const parentId = parentChoice || null;
        await goalApi.move(current.goal.id, parentId, goals.filter((item) => item.parent_id === parentId && item.id !== current.goal.id).length);
      } else if (current.kind === 'delete') {
        await goalApi.remove(current.goal.id);
        navigate(current.goal.parent_id);
      } else {
        await goalApi.removeComment(current.comment.id);
      }
    });
    if (saved) setModal(null);
    if (saved && createdId) onTutorial?.({ kind: 'goal', id: createdId, child: current.kind === 'create' && current.parentId !== null });
  }
  const modalTitle = modal?.kind === 'create' ? (modal.parentId ? '子ゴールを作る' : '上のゴールを作る')
    : modal?.kind === 'move' ? 'ゴールを移す' : modal?.kind === 'delete' ? 'ゴールを消す' : modal?.kind === 'toTeam' ? 'グループへ移す' : 'コメントを消す';

  return <div className={`goals-screen ${selected ? 'show-detail' : ''}`} aria-busy={busy}>
    {!selected && (loading || error) && <div className="tree-feedback">
      {loading && <p role="status">ゴールを読み込んでいます…</p>}
      {error && !modal && <p role="alert" className="error-message">{error}<button className="goal-button" disabled={busy} onClick={() => {
        setError(''); setLoading(true); void refresh().catch((cause: unknown) => setError(message(cause))).finally(() => setLoading(false));
      }}>読み直す</button></p>}
    </div>}
    <GoalTree goals={goals} selected={selected} busy={busy} onSelect={(id) => { if (selected !== id) navigate(id); }} onCreate={() => openCreate(null)} onMove={move} />
    <TreeResizer />
    <div className="goal-detail">
      {selected && <button className="goal-button back-to-tree" onClick={() => navigate(null)} disabled={busy}>← 木へ戻る</button>}
      {selected && error && !modal && <div role="alert" className="error-message">{error}<button className="goal-button" disabled={busy} onClick={() => {
        setError(''); setLoading(true); void refresh().catch((cause: unknown) => setError(message(cause))).finally(() => setLoading(false));
      }}>読み直す</button></div>}
      {selected && loading && <p className="muted" role="status">ゴールを読み込んでいます…</p>}
      {!selected && !loading && <div className="goal-welcome"><span className="empty-mark" aria-hidden="true">◎</span><h2>理想から、一歩ずつ。</h2><p>木からゴールを選ぶと、ここに中身が開きます。</p><button className="goal-button primary" disabled={busy} onClick={() => openCreate(null)}>＋ 上のゴール</button></div>}
      {goal && <article key={goal.id}>
        <nav className="goal-breadcrumb" aria-label="パンくず"><button disabled={busy} onClick={() => navigate(null)}>ゴール</button>
          {crumbs.map((item, index) => <span key={item.id}><span aria-hidden="true"> › </span>{index === crumbs.length - 1 ? <span aria-current="page">{item.title}</span> : <button disabled={busy} onClick={() => navigate(item.id)}>{item.title}</button>}</span>)}
        </nav>
        <div className="goal-title"><GoalEditor label="名前" value={goal.title} max={128} required busy={busy} onSave={(title) => patch({ title })}><span>{goal.title}</span></GoalEditor></div>
        <div className="goal-chips">
          <label className={`goal-chip status-chip goal-chip-${goal.status}`}><GoalStatusMark tone={goal.status} />状態 <select aria-label="状態" value={goal.status} disabled={busy} onChange={(event) => { void patch({ status: event.target.value as Goal['status'] }); }}><option value="none">まだ</option><option value="doing">進行中</option></select></label>
          {goal.completed_at && <span className="goal-chip completed"><GoalStatusMark tone="done" />完了</span>}
          {goal.last_ai_at && <span className="goal-chip ai-stamp">最後に AI が書いた: {aiTimeLabel(goal.last_ai_at)}（{goal.last_ai_name}）</span>}
          <GoalDueDate value={goal.due_date} busy={busy} onSave={(due_date) => patch({ due_date })} />
        </div>
        <div className="goal-actions main-actions">
          <button className="goal-button" data-tour={inToday ? 'today-in' : 'today'} disabled={busy || today.loading || !!today.error} onClick={() => {
            void run(async () => { if (inToday) await todayApi.remove(goal.id); else await todayApi.add(goal.id); })
              .then((saved) => { if (saved && !inToday) onTutorial?.({ kind: 'today' }); });
          }}>{inToday ? '今日のToDoから外す' : '今日のToDoに入れる'}</button>
          <button className={goal.completed_at ? "goal-button" : "goal-button primary"} disabled={busy} onClick={() => { void patch({ completed: !goal.completed_at }); }}>{goal.completed_at ? '完了を取り消す' : '完了にする'}</button>
          <button className="goal-button" data-tour="create-child" disabled={busy} onClick={() => openCreate(goal.id)}>＋ 子ゴール</button>
          <button className="goal-button" disabled={busy} onClick={() => { setParentChoice(goal.parent_id ?? ''); setError(''); setModal({ kind: 'move', goal }); }}>移す</button>
          {movableTeams.length > 0 && <button className="goal-button" disabled={busy} onClick={() => { setTeamChoice(movableTeams[0]!.id); setTeamGoals(null); setTeamParent(''); setError(''); setModal({ kind: 'toTeam', goal }); }}>グループへ移す</button>}
          <button className="goal-button danger" disabled={busy} onClick={() => { setError(''); setModal({ kind: 'delete', goal }); }}>消す</button>
        </div>
        {goal.id === user.connect_goal_id && <ConnectPanel returned={connectReturned} onDone={() => { void refresh().catch(() => {}); }}
          onView={(view) => onTutorial?.({ kind: 'connect', view })} />}
        <section className="goal-ideal" aria-labelledby="ideal-title"><h2 id="ideal-title">理想</h2><GoalEditor label="理想" value={goal.ideal} max={4000} multiline busy={busy} onSave={(ideal) => patch({ ideal })}>
          <span className={`ideal-text ${goal.ideal ? '' : 'muted'}`}>{goal.ideal || 'どんな状態になったら、うれしいですか？'}</span>
        </GoalEditor></section>
        <nav className="goal-jumps" aria-label="詳細の節へ移動">
          {[['goal-body', '本文'], ['goal-children', `子ゴール ${children.length}`], ['goal-comments', `コメント ${comments.length}`]].map(([id, label]) => <button key={id} onClick={() => document.getElementById(id!)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>{label}</button>)}
        </nav>
        <section id="goal-body" className="goal-section" aria-labelledby="body-title"><h2 id="body-title">本文</h2>
          <GoalEditor label="本文" value={goal.body} max={100000} multiline busy={busy} onSave={(body) => patch({ body })}>
            {goal.body ? <GoalMarkdown body={goal.body} /> : <p className="muted">考えたことや、進め方を残しましょう。</p>}
          </GoalEditor>
        </section>
        <section id="goal-children" className="goal-section" aria-labelledby="children-title"><div className="section-heading"><h2 id="children-title">子ゴール <span>{children.length}</span></h2><button className="goal-button" disabled={busy} onClick={() => openCreate(goal.id)}>＋ 子ゴール</button></div>
          {children.length === 0 && <p className="muted">子ゴールはまだありません。</p>}
          <ul className="child-goals">{children.map((child, index) => <li key={child.id}>
            <button className="child-select" disabled={busy} onClick={() => navigate(child.id)}><GoalStatusBadge goal={child} /><span>{child.title}</span></button>
            <div className="child-order"><button className="goal-button" aria-label={`${child.title}を上へ`} disabled={busy || index === 0} onClick={() => { void move(child.id, goal.id, index - 1); }}>↑</button><button className="goal-button" aria-label={`${child.title}を下へ`} disabled={busy || index === children.length - 1} onClick={() => { void move(child.id, goal.id, index + 1); }}>↓</button></div>
          </li>)}</ul>
        </section>
        <GoalClaudeRequests key={goal.id} goalId={goal.id} onChanged={refresh} />
        <section id="goal-comments" className="goal-section" aria-labelledby="comments-title"><h2 id="comments-title">コメント <span>{comments.length}</span></h2>
          {comments.length === 0 && <p className="muted">コメントはまだありません。</p>}
          <ul className="goal-comments">{comments.map((comment) => <li key={comment.id}><div className="comment-avatar" aria-hidden="true">{comment.ai_name ? 'AI' : comment.email.slice(0, 1).toUpperCase()}</div><div className="comment-bubble">
            <div className="comment-meta"><span>{comment.ai_name ? `${comment.ai_name}（AI）` : comment.email}</span><time dateTime={comment.created_at}>{new Date(comment.created_at).toLocaleString('ja-JP')}</time>
              {comment.user_id === user.id && <button className="comment-delete" disabled={busy} onClick={() => { setError(''); setModal({ kind: 'comment', comment }); }}>消す</button>}
            </div>
            <p>{comment.text}</p>
          </div></li>)}</ul>
          <form className="comment-form" onSubmit={(event) => {
            event.preventDefault(); const id = goal.id;
            void run(async () => { await goalApi.comment(id, commentText); if (selectedRef.current === id) setCommentText(''); });
          }}><label htmlFor="comment-text">コメントを書く</label><textarea id="comment-text" rows={3} value={commentText} disabled={busy} onChange={(event) => setCommentText(event.target.value)} placeholder="気づいたことや、次に進めること" />
            <div className="editor-footer"><span className="muted">{[...commentText].length} / 4000文字</span><button className="goal-button primary" disabled={busy || !commentText.trim() || [...commentText.trim()].length > 4000}>送る</button></div>
          </form>
        </section>
      </article>}
    </div>
    {modal && <GoalDialog title={modalTitle} busy={busy} onClose={() => { setModal(null); setError(''); }}>
      <form onSubmit={(event) => { void submitModal(event); }}>
        {modal.kind === 'create' && <label>名前<input autoFocus value={newTitle} required disabled={busy} onChange={(event) => setNewTitle(event.target.value)} placeholder="辿り着きたい状態を書く" /></label>}
        {modal.kind === 'move' && <><p className="muted">「{modal.goal.title}」を、選んだ親の最後へ移します。</p><label>移動先の親<select autoFocus value={parentChoice} disabled={busy} onChange={(event) => setParentChoice(event.target.value)}>
          <option value="">いちばん上</option>{goalsInTreeOrder(goals).filter((item) => !excluded.has(item.id)).map((item) => <option key={item.id} value={item.id}>{goalPath(goals, item.id).map((ancestor) => ancestor.title).join(' › ')}</option>)}
        </select></label></>}
        {modal.kind === 'delete' && <p>「{modal.goal.title}」を消します。<strong>子ゴールと、その下のゴール・コメントも見えなくなります。</strong></p>}
        {modal.kind === 'comment' && <><p>このコメントを消しますか？</p><blockquote className="delete-comment-preview">{modal.comment.text}</blockquote></>}
        {modal.kind === 'toTeam' && <div className="dialog-fields">
          <p className="muted">「{modal.goal.title}」を、子ゴールごとグループの木へ移します。</p>
          <label>移す先のグループ<select autoFocus value={teamChoice} disabled={busy} onChange={(event) => setTeamChoice(event.target.value)}>
            {movableTeams.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label>
          <label>移動先の親<select value={teamParent} disabled={busy || teamGoals === null} onChange={(event) => setTeamParent(event.target.value)}>
            <option value="">いちばん上</option>{(teamGoals ? goalsInTreeOrder(teamGoals) : []).map((item) => <option key={item.id} value={item.id}>{goalPath(teamGoals ?? [], item.id).map((ancestor) => ancestor.title).join(' › ')}</option>)}
          </select></label>
          {teamGoals === null && <p className="muted" role="status">グループのゴールを読み込んでいます…</p>}
          <p className="team-warning"><strong>移したゴールと子ゴール・コメントは、グループのメンバー全員に見えるようになります。個人の木へは戻せません。</strong></p>
        </div>}
        {error && <p className="error-message" role="alert">{error}</p>}
        <div className="goal-actions dialog-actions"><button type="button" className="goal-button" disabled={busy} onClick={() => { setModal(null); setError(''); }}>やめる</button>
          <button className={modal.kind === 'delete' || modal.kind === 'comment' ? "goal-button danger" : "goal-button primary"} disabled={busy || (modal.kind === 'create' && (!newTitle.trim() || [...newTitle.trim()].length > 128)) || (modal.kind === 'toTeam' && (teamGoals === null || !teamChoice))}>{busy ? '保存しています…' : modal.kind === 'create' ? '作る' : modal.kind === 'move' ? '移す' : modal.kind === 'toTeam' ? 'グループへ移す' : '消す'}</button></div>
      </form>
    </GoalDialog>}
  </div>;
}
