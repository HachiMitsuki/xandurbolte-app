import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { PublicUser } from '../shared/auth';
import { TEAM_MESSAGE_MAX, type TeamMessage } from '../shared/teams';
import { ApiError, teamApi } from './api';
import { GoalDialog } from './GoalDialog';
import { startPolling } from './polling';
import { TeamBar } from './TeamBar';
import { mergeMessages, messageTime, teamListHash } from './team-view';
import type { TeamsState } from './useTeams';

const message = (error: unknown) => error instanceof ApiError ? error.message : '処理に失敗しました。もう一度お試しください。';
/** 開いている間だけ、この間隔で新しい発言があるかを聞く。新しい発言が無ければサーバーは発言の表を読まない。 */
export const CHAT_POLL_MS = 60_000;

// グループに 1 部屋のチャット。開いたときに最新 50 件を読み、そのあとは画面が見えている間だけ 60 秒ごと・
// 送ったとき・画面に戻ったときに「新しい分」だけを読む（隠れている間は止まる）。
export function TeamChatScreen({ user, teamId, teams }: { user: PublicUser; teamId: string; teams: TeamsState }) {
  const [messages, setMessages] = useState<TeamMessage[]>([]);
  const [hasOlder, setHasOlder] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [missing, setMissing] = useState(false);
  const [text, setText] = useState('');
  const [removing, setRemoving] = useState<TeamMessage | null>(null);
  const lastSeq = useRef(0), readSeq = useRef(0), opened = useRef(false), sending = useRef(false), mounted = useRef(true);
  const poller = useRef<ReturnType<typeof startPolling> | null>(null);
  const list = useRef<HTMLOListElement>(null);
  const stickToBottom = useRef(true);

  const team = teams.teams.find((item) => item.id === teamId);
  const role = team?.role ?? null;

  /** 読んだ所を進める。進める分があるときだけ送る。 */
  async function markRead() {
    if (lastSeq.current <= readSeq.current) return;
    const seq = lastSeq.current;
    readSeq.current = seq;
    teams.markRead(teamId, seq, seq);
    await teamApi.markRead(teamId, seq).catch(() => {});
  }
  async function fetchNew() {
    if (!opened.current) {
      const page = await teamApi.messages(teamId);
      if (!mounted.current) return;
      opened.current = true;
      setMessages(page.messages); setHasOlder(page.has_more);
      lastSeq.current = page.last_seq; readSeq.current = page.read_seq;
    } else {
      // 新しい分が 50 件を超えていても、続けて読み切る（多くても数回）。
      for (let round = 0; round < 10; round++) {
        const page = await teamApi.messages(teamId, { after: lastSeq.current });
        if (!mounted.current) return;
        if (page.messages.length) setMessages((current) => mergeMessages(current, page.messages));
        lastSeq.current = Math.max(lastSeq.current, page.messages.at(-1)?.seq ?? page.last_seq);
        if (!page.has_more) break;
      }
    }
    setError('');
    await markRead();
  }

  useEffect(() => {
    mounted.current = true;
    const polling = startPolling({
      load: async () => { try { await fetchNew(); } finally { if (mounted.current) setLoading(false); } },
      interval: () => CHAT_POLL_MS,
      paused: () => sending.current,
      onError: (cause) => {
        if (!opened.current && cause instanceof ApiError && cause.status === 404) setMissing(true);
        else setError(message(cause));
      },
    });
    poller.current = polling;
    return () => { mounted.current = false; polling.stop(); poller.current = null; };
  }, [teamId]);

  // いちばん下を見ているときだけ、新しい発言で下までついていく。
  useEffect(() => {
    const element = list.current;
    if (element && stickToBottom.current) element.scrollTop = element.scrollHeight;
  }, [messages]);

  async function send(event?: FormEvent) {
    event?.preventDefault();
    const body = text.trim();
    if (sending.current || !body || [...body].length > TEAM_MESSAGE_MAX) return;
    sending.current = true; setBusy(true); setError('');
    try {
      const { message: sent } = await teamApi.sendMessage(teamId, body);
      setText('');
      stickToBottom.current = true;
      setMessages((current) => mergeMessages(current, [sent]));
      // 間に届いたほかの人の発言も読む。送った分はもう読んだ所に入っている。
      await fetchNew();
      lastSeq.current = Math.max(lastSeq.current, sent.seq); readSeq.current = Math.max(readSeq.current, sent.seq);
      teams.markRead(teamId, sent.seq, sent.seq);
      poller.current?.refreshed(true);
    } catch (cause) { setError(message(cause)); }
    finally { sending.current = false; if (mounted.current) setBusy(false); }
  }
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // 日本語の変換中の Enter では送らない。Ctrl（Mac は ⌘）＋Enter で送る。
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); }
  }
  async function loadOlder() {
    const first = messages[0];
    if (!first || busy) return;
    setBusy(true); setError('');
    stickToBottom.current = false;
    try {
      const page = await teamApi.messages(teamId, { before: first.seq });
      setMessages((current) => mergeMessages(current, page.messages)); setHasOlder(page.has_more);
    } catch (cause) { setError(message(cause)); }
    finally { if (mounted.current) setBusy(false); }
  }
  async function remove() {
    if (!removing) return;
    setBusy(true); setError('');
    try {
      await teamApi.removeMessage(teamId, removing.id);
      setMessages((current) => current.map((m) => m.id === removing.id ? { ...m, deleted: true, text: null } : m));
      setRemoving(null);
    } catch (cause) { setError(message(cause)); }
    finally { if (mounted.current) setBusy(false); }
  }

  if (missing) return <section className="empty-state team-missing" aria-labelledby="team-missing-title">
    <span className="empty-mark" aria-hidden="true">◇</span>
    <h2 id="team-missing-title">グループが見つかりません</h2>
    <p>このグループから抜けたか、グループが消された可能性があります。</p>
    <a className="goal-button" href={teamListHash}>グループの一覧へ</a>
  </section>;

  const length = [...text.trim()].length;
  return <div className="team-chat-screen" aria-busy={busy}>
    <TeamBar teamId={teamId} teamName={team?.name ?? 'グループ'} role={role} current="chat" />
    <section className="team-chat" aria-labelledby="chat-title">
      <h1 id="chat-title" className="visually-hidden">チャット</h1>
      <ol className="chat-messages" ref={list} aria-live="polite" aria-relevant="additions"
        onScroll={(event) => { const el = event.currentTarget; stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}>
        {hasOlder && <li className="chat-older"><button className="goal-button" disabled={busy} onClick={() => { void loadOlder(); }}>前の発言を読む</button></li>}
        {loading && <li className="muted" role="status">チャットを読み込んでいます…</li>}
        {!loading && messages.length === 0 && !error && <li className="chat-empty muted">まだ発言はありません。最初のひとことをどうぞ。</li>}
        {messages.map((m) => {
          const mine = m.user_id === user.id;
          const author = m.ai_name ? `${m.ai_name}（AI）` : m.display_name ?? '抜けた人';
          return <li key={m.id} className={`chat-message ${mine && !m.ai_name ? 'mine' : ''}`}>
            <div className="comment-avatar" aria-hidden="true">{m.ai_name ? 'AI' : [...(m.display_name ?? '?')][0]}</div>
            <div className="comment-bubble">
              <div className="comment-meta"><span>{author}</span><time dateTime={m.created_at}>{messageTime(m.created_at)}</time></div>
              {m.deleted ? <p className="muted">この発言は消されました。</p> : <p>{m.text}</p>}
              {!m.deleted && (mine || role === 'admin') && <button className="comment-delete" disabled={busy} onClick={() => { setError(''); setRemoving(m); }}>消す</button>}
            </div>
          </li>;
        })}
      </ol>
      {error && !removing && <p className="error-message" role="alert">{error} <button className="goal-button" disabled={busy} onClick={() => { void fetchNew().catch((cause: unknown) => setError(message(cause))); }}>読み直す</button></p>}
      <form className="chat-form" onSubmit={(event) => { void send(event); }}>
        <label htmlFor="chat-text" className="visually-hidden">発言を書く</label>
        <textarea id="chat-text" rows={2} value={text} disabled={busy} onKeyDown={onKeyDown} onChange={(event) => setText(event.target.value)}
          placeholder="メッセージを書く（Ctrl＋Enter で送る）" />
        <div className="editor-footer"><span className="muted">{length} / {TEAM_MESSAGE_MAX}文字・新しい発言は開いている間 1 分ごとに届きます</span>
          <button className="goal-button primary" disabled={busy || length === 0 || length > TEAM_MESSAGE_MAX}>送る</button></div>
      </form>
    </section>
    {removing && <GoalDialog title="発言を消す" busy={busy} onClose={() => { setRemoving(null); setError(''); }}>
      <p>この発言を消しますか？ メンバー全員から本文が見えなくなります。</p>
      <blockquote className="delete-comment-preview">{removing.text}</blockquote>
      {error && <p className="error-message" role="alert">{error}</p>}
      <div className="goal-actions dialog-actions"><button type="button" className="goal-button" disabled={busy} onClick={() => { setRemoving(null); setError(''); }}>やめる</button>
        <button className="goal-button primary" disabled={busy} onClick={() => { void remove(); }}>{busy ? '消しています…' : '消す'}</button></div>
    </GoalDialog>}
  </div>;
}
