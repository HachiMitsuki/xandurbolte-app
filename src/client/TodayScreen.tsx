import { Fragment, useEffect, useRef, useState } from 'react';
import type { GoalSummary } from '../shared/goals';
import type { TeamListItem } from '../shared/teams';
import type { TodayTodo } from '../shared/today';
import { ApiError, goalApi, teamApi, todayApi } from './api';
import { GoalDialog } from './GoalDialog';
import { goalPath, goalsInTreeOrder } from './GoalTree';
import type { TodayState } from './useTodayTodos';
import { localDate, todayMoveIndex, todayRows } from './today-view';
import { canCompleteTodo, todoHash } from './team-view';

const message = (cause: unknown) => cause instanceof ApiError ? cause.message : '処理に失敗しました。もう一度お試しください。';

// グループのゴールの行にはグループ名の札を出し、押すとそのグループの画面でゴールを開く。
// 親の道筋は個人の木から作るので、グループのゴールの行はグループ名だけを見出しにする（グループの木は読まない）。
export function TodayScreen({ today, teams = [] }: { today: TodayState; teams?: TeamListItem[] }) {
  const [goals, setGoals] = useState<GoalSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [showCompleted, setShowCompleted] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [date, setDate] = useState(() => new Date());
  const mounted = useRef(true);
  const locked = useRef(false);
  const request = useRef(0);
  const refreshToday = today.refresh;

  async function refresh() {
    const number = ++request.current;
    const [index] = await Promise.all([goalApi.list(), refreshToday()]);
    if (mounted.current && number === request.current) setGoals(index.goals);
  }
  useEffect(() => {
    mounted.current = true;
    setLoading(true);
    void refresh().catch((cause: unknown) => { if (mounted.current) setError(message(cause)); })
      .finally(() => { if (mounted.current) setLoading(false); });
    return () => { mounted.current = false; request.current++; };
  }, [refreshToday]);
  useEffect(() => {
    const updateDate = () => setDate(new Date());
    const timer = window.setInterval(updateDate, 30_000);
    window.addEventListener('focus', updateDate);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', updateDate); };
  }, []);

  async function run(action: () => Promise<unknown>): Promise<boolean> {
    if (locked.current) return false;
    locked.current = true; setBusy(true); setError('');
    try {
      await action();
      try { await refresh(); }
      catch (cause) { if (mounted.current) setError(`操作は保存されましたが、表示の更新に失敗しました。${message(cause)}`); }
      return true;
    } catch (cause) { if (mounted.current) setError(message(cause)); return false; }
    finally { locked.current = false; if (mounted.current) setBusy(false); }
  }
  const { pending, completed } = todayRows(today.todos, date);
  const disabled = busy || loading || today.loading;
  const registered = new Set(today.todos.map((row) => row.goal_id));
  const candidates = goalsInTreeOrder(goals).filter((goal) => !goal.completed_at && !registered.has(goal.id)
    && goal.title.toLocaleLowerCase('ja-JP').includes(query.trim().toLocaleLowerCase('ja-JP')));
  const parentPath = (parentId: string | null) => parentId ? goalPath(goals, parentId).map((goal) => goal.title).join(' › ') : 'いちばん上のゴール';
  const context = (row: TodayTodo) => row.team_id ? `グループ「${row.team_name}」のゴール` : parentPath(row.parent_id);
  const sameContext = (a: TodayTodo | undefined, b: TodayTodo) => a !== undefined && a.team_id === b.team_id && a.parent_id === b.parent_id;

  function renderRows(rows: TodayTodo[]) {
    return rows.map((row, index) => {
      // 見るだけの人のグループのゴールは、完了の印を変えられない（ToDo から外す・並べ替えはできる）。
      const completable = canCompleteTodo(row, teams);
      return <Fragment key={row.goal_id}>
      {!sameContext(rows[index - 1], row) && <h2 className="today-context">{context(row)}</h2>}
      <div className={`today-row ${row.completed_at ? 'is-completed' : ''}`}>
        <input className="today-check" type="checkbox" checked={row.completed_at !== null} disabled={disabled || !completable}
          aria-label={`${row.title}の${row.completed_at ? '完了を取り消す' : '完了'}${completable ? '' : '（見るだけの権限なので変えられません）'}`}
          onChange={(event) => {
            const completed = event.target.checked;
            void run(() => row.team_id ? teamApi.patchGoal(row.team_id, row.goal_id, { completed }) : goalApi.patch(row.goal_id, { completed }));
          }} />
        <div className="today-goal"><a href={todoHash(row)}>{row.title}</a>
          {row.team_id ? <a className="team-badge" href={todoHash(row)} aria-label={`グループ「${row.team_name}」でこのゴールを開く`}>◇ {row.team_name}</a>
            : row.parent_id && <span className="today-parent">{goals.find((goal) => goal.id === row.parent_id)?.title}</span>}
        </div>
        <div className="today-meta"><span className={`today-status ${row.status === 'doing' ? 'doing' : ''}`}>
          {row.completed_at ? '● 完了' : row.status === 'doing' ? '◐ 進行中' : '○ まだ'}</span>
          {row.due_date && <time className={`today-due ${!row.completed_at && row.due_date < localDate(date) ? 'overdue' : ''}`} dateTime={row.due_date}>期限 {row.due_date}</time>}
        </div>
        <div className="today-actions">
          {([-1, 1] as const).map((direction) => <button key={direction} className="goal-button" aria-label={`${row.title}を${direction === -1 ? '上' : '下'}へ`}
            disabled={disabled || !rows[index + direction]} onClick={() => {
              const adjacent = rows[index + direction];
              if (adjacent) void run(() => todayApi.move(row.goal_id, todayMoveIndex(today.todos, adjacent.goal_id)));
            }}>{direction === -1 ? '↑' : '↓'}</button>)}
          <button className="goal-button" aria-label={`${row.title}を今日のToDoから外す`} disabled={disabled} onClick={() => { void run(() => todayApi.remove(row.goal_id)); }}>✕</button>
        </div>
      </div>
    </Fragment>;
    });
  }

  return <section className="today-screen" aria-labelledby="today-title" aria-busy={disabled}>
    <header className="today-heading"><div><p className="eyebrow">理想に向かう、今日の一歩。</p><h1 id="today-title">今日のToDo <time dateTime={localDate(date)}>{localDate(date)}（{'日月火水木金土'[date.getDay()]}）</time></h1></div>
      <button className="goal-button" aria-pressed={showCompleted} onClick={() => setShowCompleted(!showCompleted)}>{showCompleted ? '終わった物を隠す' : '終わった物も見る'}</button>
    </header>
    {(loading || today.loading) && <p className="muted" role="status">今日のToDoを読み込んでいます…</p>}
    {(error || today.error) && !searchOpen && <div className="error-message" role="alert">{error || today.error} <button className="goal-button" disabled={disabled} onClick={() => {
      setError(''); setLoading(true); void refresh().catch((cause: unknown) => setError(message(cause))).finally(() => setLoading(false));
    }}>読み直す</button></div>}
    {!loading && !today.loading && !error && !today.error && pending.length === 0 && (!showCompleted || completed.length === 0) && <div className="today-empty"><span className="empty-mark" aria-hidden="true">✓</span><h2>今日やることを入れましょう</h2><p className="muted">ゴールから、今日進めたい一歩を選べます。</p></div>}
    {renderRows(pending)}
    {showCompleted && <section className="today-completed" aria-labelledby="today-completed-title"><h2 id="today-completed-title">今日終わった物 <span>{completed.length}</span></h2>
      {completed.length ? renderRows(completed) : <p className="muted">今日終わった物はまだありません。</p>}
    </section>}
    <button className="goal-button today-add" disabled={disabled || !!error || !!today.error} onClick={() => { setQuery(''); setSearchOpen(true); }}>＋ ゴールを探して今日に入れる</button>
    {searchOpen && <GoalDialog title="ゴールを探して今日に入れる" busy={busy} onClose={() => { setSearchOpen(false); setError(''); }}>
      <label htmlFor="today-search">ゴール名で探す<input id="today-search" autoFocus type="search" value={query} placeholder="名前の一部を入力" disabled={busy} onChange={(event) => setQuery(event.target.value)} /></label>
      {(error || today.error) && <p className="error-message" role="alert">{error || today.error}</p>}
      <ul className="today-search-results">{candidates.map((goal) => <li key={goal.id}><button disabled={disabled} onClick={() => {
        void run(() => todayApi.add(goal.id)).then((saved) => { if (saved && mounted.current) setSearchOpen(false); });
      }}><span>{goal.title}</span><small>{parentPath(goal.parent_id)}</small></button></li>)}</ul>
      {!candidates.length && <p className="muted">追加できるゴールが見つかりません。</p>}
    </GoalDialog>}
  </section>;
}
