import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { AdminGoal, AdminPage, AdminRequest, AdminUser, AdminViewLog } from '../shared/admin';
import { requestStatusLabels } from '../shared/claude-requests';
import { adminApi, ApiError } from './api';
import { adminHash } from './nav-view';
import { getPasskey, passkeyErrorMessage, passkeySupported } from './passkey';

type Unlock = Awaited<ReturnType<typeof adminApi.unlock>>;
type Access = { token: string; close: () => void };
const time = (iso: string) => new Date(iso).toLocaleString('ja-JP');
// 見た記録と見比べられるように、カードにも同じ番号を出す。
const shortId = (id: string) => id.slice(0, 8);
const labels = { unlock: '本人確認', users: '使用者の一覧', goals: '個人のゴール', requests: 'Claude への依頼' };

function useAdminStatus() {
  const [admin, setAdmin] = useState<boolean | null>(null);
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(async () => {
      if (!active) return;
      const result = await adminApi.status().catch(() => null);
      if (active) setAdmin(result?.admin === true);
    });
    return () => { active = false; };
  }, []);
  return admin;
}

export function AdminEntry() {
  if (!useAdminStatus()) return null;
  return <section className="notification-settings">
    <h2>管理者の画面</h2>
    <p>使用者のゴールと Claude への依頼を、見るだけで確かめる画面です。開くときに、もう一度本人確認をします。</p>
    <a className="goal-button" href={adminHash}>開く</a>
  </section>;
}

function UnlockForm({ open }: { open: (value: Unlock) => void }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function verify(passkey: boolean) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      open(passkey ? await adminApi.passkey(await getPasskey(await adminApi.options())) : await adminApi.unlock(password));
    } catch (cause) { setError(passkeyErrorMessage(cause, 'login')); }
    finally { setBusy(false); }
  }
  return <form className="passkey-form" aria-busy={busy} onSubmit={(event) => { event.preventDefault(); void verify(false); }}>
    <p>開いた日時と、だれの何を見たかが記録に残ります。15 分たつと自動で閉じます。</p>
    <label htmlFor="admin-password">今のパスワード</label>
    <input id="admin-password" type="password" autoComplete="current-password" maxLength={200} required
      disabled={busy} value={password} onChange={(event) => setPassword(event.target.value)} />
    <div className="notice-actions">
      <button className="goal-button primary" disabled={busy}>確かめて開く</button>
      {passkeySupported() && <button type="button" className="goal-button" disabled={busy} onClick={() => void verify(true)}>パスキーで開く</button>}
    </div>
    {error && <p role="alert" className="error-message">{error}</p>}
  </form>;
}

export function AdminScreen() {
  const admin = useAdminStatus();
  // 印はこの画面だけに持つ。閉じると一覧・中身・記録を持つ子もすべて外れる。
  const [unlock, setUnlock] = useState<Unlock | null>(null);
  const close = useCallback(() => setUnlock(null), []);
  useEffect(() => {
    if (!unlock) return;
    // この端末の時計はずれていることがあるので、サーバーの時刻と比べず、受け取ってから 15 分で閉じる（期限を決めるのはサーバー）。
    const expires = Date.now() + 15 * 60_000;
    const check = () => { if (Date.now() >= expires) close(); };
    const timer = window.setTimeout(close, 15 * 60_000);
    document.addEventListener('visibilitychange', check);
    window.addEventListener('pagehide', close);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('pagehide', close);
    };
  }, [unlock, close]);
  return <section className="notification-settings admin-screen">
    <h1>管理者の画面</h1>
    {admin === null ? <p>読み込み中…</p> : !admin ? <p>この画面は開けません。</p>
      : unlock ? <Users token={unlock.token} close={close} /> : <UnlockForm open={setUnlock} />}
  </section>;
}

function readError(cause: unknown, close: () => void) {
  if (cause instanceof ApiError) {
    const data = cause.data;
    if (cause.status === 401 || (cause.status === 403 && data && typeof data === 'object' && 'unlock' in data && data.unlock === true)) close();
    return cause.message;
  }
  return '読み込めませんでした。';
}

// 最初の 1 回と「もっと見る」でだけ読む。切り替える前の返事は新しい一覧に混ぜない。
function Pages<T>({ load, close, render, more }: {
  load: (offset: number) => Promise<AdminPage<T>>; close: () => void; render: (items: T[]) => ReactNode; more: string;
}) {
  const [items, setItems] = useState<T[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [pageStart, setPageStart] = useState({ offset: 0 });
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(async () => {
      if (!active) return;
      setBusy(true);
      setError('');
      try {
        const page = await load(pageStart.offset);
        if (!active) return;
        setItems((previous) => [...previous, ...page.items]);
        setHasMore(page.more);
      } catch (cause) {
        const message = readError(cause, close);
        if (active) setError(message);
      }
      finally { if (active) setBusy(false); }
    });
    return () => { active = false; };
  }, [pageStart, load, close]);
  return <>
    {render(items)}
    {error && <p role="alert" className="error-message">{error}</p>}
    {busy ? <p className="muted">読み込み中…</p> : !error && !items.length && <p>まだありません。</p>}
    {(hasMore || error) && <button className="goal-button" disabled={busy}
      onClick={() => setPageStart({ offset: items.length })}>{error ? 'もう一度読む' : more}</button>}
  </>;
}

export function AdminUserRow({ user, termsDate, select }: { user: AdminUser; termsDate: string; select: () => void }) {
  const label = user.state === 'unnotified' ? '未通知' : user.state === 'waiting' ? termsDate + 'から見られます'
    : user.last_goal_at ? 'ゴールの最後の変更 ' + time(user.last_goal_at) : 'ゴールはまだありません';
  const row = <><strong>{user.email}</strong>
    <span className="muted">登録日 {new Date(user.created_at).toLocaleDateString('ja-JP')}</span><span>{label}</span></>;
  return <li>{user.state === 'viewable' ? <button className="goal-button admin-user" onClick={select}>{row}</button>
    : <div className="admin-user">{row}</div>}</li>;
}

function Logs({ token, close }: Access) {
  const [logs, setLogs] = useState<AdminViewLog[] | null>(null);
  const [error, setError] = useState('');
  async function read() {
    setLogs(null);
    setError('');
    try { setLogs((await adminApi.logs(token)).logs); }
    catch (cause) { setError(readError(cause, close)); }
  }
  return <details onToggle={(event) => { if (event.currentTarget.open) void read(); }}>
    <summary>見た記録（新しい順）</summary>
    {error ? <p role="alert">{error}</p> : logs === null ? <p>読み込み中…</p> : <ul>{logs.map((log) =>
      <li key={log.id}>{time(log.viewed_at)}　{log.target_user_id && (log.target_email ?? '退会した人')}　{labels[log.what]}
        {log.item_ids.length > 0 && <span className="muted">（{log.item_ids.length} 件。番号 {log.item_ids.map(shortId).join('・')}）</span>}</li>)}</ul>}
  </details>;
}

function Users({ token, close }: Access) {
  const [selected, setSelected] = useState<AdminUser | null>(null);
  const [termsDate, setTermsDate] = useState('');
  const load = useCallback(async (offset: number) => {
    const data = await adminApi.users(token, offset);
    setTermsDate(data.terms_date);
    return data.page;
  }, [token]);
  if (selected) return <UserDetails token={token} close={close} user={selected} back={() => setSelected(null)} />;
  return <>
    <p className="field-hint">「未通知」は、規約の知らせにまだ同意していない人です。中身は出しません。</p>
    <p className="field-hint">グループの中身（ゴール・コメント・チャット・議事録）と、個人のゴールのコメントは、この画面に出しません。</p>
    <Pages load={load} close={close} more="もっと見る" render={(users) => <ul>{users.map((user) =>
      <AdminUserRow key={user.id} user={user} termsDate={termsDate} select={() => setSelected(user)} />)}</ul>} />
    <Logs token={token} close={close} />
  </>;
}

function UserDetails({ token, close, user, back }: Access & { user: AdminUser; back: () => void }) {
  const [requests, setRequests] = useState(true);
  const loadRequests = useCallback((offset: number) => adminApi.requests(token, user.id, offset), [token, user.id]);
  const loadGoals = useCallback((offset: number) => adminApi.goals(token, user.id, offset), [token, user.id]);
  return <>
    <p><button className="goal-button" onClick={back}>← 一覧にもどる</button></p>
    <h2>{user.email}</h2>
    <div className="notice-actions">
      <button className="goal-button" aria-pressed={requests} onClick={() => setRequests(true)}>Claude への依頼</button>
      <button className="goal-button" aria-pressed={!requests} onClick={() => setRequests(false)}>個人のゴール</button>
    </div>
    {requests ? <Pages key="requests" close={close} more="もっと前の分を見る" load={loadRequests}
      render={(rows) => rows.map((request) => <RequestCard key={request.id} request={request} />)} />
      : <Pages key="goals" close={close} more="もっと前の分を見る" load={loadGoals}
        render={(rows) => rows.map((goal) => <AdminGoalCard key={goal.id} goal={goal} />)} />}
  </>;
}

// 本文は文字のまま出す。画像を外のサーバーから読むと、書いた人に管理者が今見たことや回線が分かってしまう。
function TextField({ label, text }: { label: string; text: string | null }) {
  return text ? <><strong>{label}</strong><p>{text}</p></> : null;
}

export function AdminGoalCard({ goal }: { goal: AdminGoal }) {
  return <article>
    <h3>{goal.title}{goal.completed_at && '（完了）'}</h3>
    <p className="muted">最後の変更 {time(goal.updated_at)}　番号 {shortId(goal.id)}</p>
    <TextField label="理想" text={goal.ideal} />
    <TextField label="本文" text={goal.body} />
  </article>;
}

function RequestCard({ request }: { request: AdminRequest }) {
  return <article>
    <h3>{request.goal_title}</h3>
    <strong>{requestStatusLabels[request.status]}</strong>
    <p className="muted">頼んだ日時 {time(request.created_at)}{request.finished_at && '　終わった日時 ' + time(request.finished_at)}　番号 {shortId(request.id)}</p>
    <TextField label="頼んだ文" text={request.text} />
    <TextField label="返事の文" text={request.pending_text} />
    <TextField label="結果" text={request.result} />
    <TextField label="失敗の理由" text={request.error} />
  </article>;
}
