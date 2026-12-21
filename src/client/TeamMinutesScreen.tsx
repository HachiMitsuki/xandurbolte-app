import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { GoalSummary } from '../shared/goals';
import {
  MINUTES_ATTENDEES_MAX, MINUTES_BODY_MAX, MINUTES_TITLE_MAX, type TeamMinutes, type TeamMinutesPatch, type TeamMinutesSummary,
} from '../shared/teams';
import { ApiError, teamApi } from './api';
import { decodeToMono, encodeWav, MAX_FILE_BYTES, splitSamples, toBase64 } from './audio-chunks';
import { GoalDialog } from './GoalDialog';
import { GoalEditor, GoalMarkdown } from './GoalEditor';
import { goalPath, goalsInTreeOrder } from './GoalTree';
import { aiTimeLabel } from './ai-view';
import { TeamBar } from './TeamBar';
import { actionCandidates, hasUnread, teamHash, teamListHash, teamMinutesHash, teamPermissions } from './team-view';
import { localDate } from './today-view';
import type { TeamsState } from './useTeams';

const message = (error: unknown) => error instanceof ApiError ? error.message : '処理に失敗しました。もう一度お試しください。';
/** 録音は 1 分ごとに区切り、区切るたびに文字起こしへ送る（長い会議でもブラウザの記憶を使い切らない）。 */
const RECORD_SEGMENT_MS = 60_000;
/** 文字起こしの結果は、この数の区切りごとと最後に本文へ保存する。 */
const SAVE_EVERY = 5;
const today = () => localDate(new Date());

// 議事録。一覧は開いたときだけ読み、自動では読み直さない。1 件は開いたときに読む。
// 書ける人以上は、作る・直す・文字起こし・決めたことをゴールにする。消すのは作った人と管理する人。
export function TeamMinutesScreen({ userId, teamId, minutesId, teams }: { userId: string; teamId: string; minutesId: string | null; teams: TeamsState }) {
  const team = teams.teams.find((item) => item.id === teamId);
  const role = team?.role ?? null;
  const can = teamPermissions(role);
  const [missing, setMissing] = useState(false);
  return missing ? <section className="empty-state team-missing" aria-labelledby="team-missing-title">
    <span className="empty-mark" aria-hidden="true">◇</span><h2 id="team-missing-title">グループが見つかりません</h2>
    <p>このグループから抜けたか、グループが消された可能性があります。</p><a className="goal-button" href={teamListHash}>グループの一覧へ</a>
  </section> : <div className="team-minutes-screen">
    <TeamBar teamId={teamId} teamName={team?.name ?? 'グループ'} role={role} current="minutes" unread={!!team && hasUnread(team)} />
    {minutesId
      ? <MinutesDetail key={minutesId} userId={userId} teamId={teamId} minutesId={minutesId} canEdit={can.canEdit} isAdmin={role === 'admin'} />
      : <MinutesList teamId={teamId} canEdit={can.canEdit} onMissing={() => setMissing(true)} />}
  </div>;
}

function MinutesList({ teamId, canEdit, onMissing }: { teamId: string; canEdit: boolean; onMissing: () => void }) {
  const [items, setItems] = useState<TeamMinutesSummary[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');
  const [heldOn, setHeldOn] = useState(today());
  useEffect(() => {
    let active = true;
    teamApi.minutesList(teamId).then((page) => { if (active) { setItems(page.minutes); setHasMore(page.has_more); } })
      .catch((cause: unknown) => { if (!active) return; if (cause instanceof ApiError && cause.status === 404) onMissing(); else setError(message(cause)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [teamId]);
  async function more() {
    const last = items.at(-1);
    if (!last) return;
    setBusy(true); setError('');
    try { const page = await teamApi.minutesList(teamId, last); setItems((current) => [...current, ...page.minutes]); setHasMore(page.has_more); }
    catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }
  async function create(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      const { minutes } = await teamApi.createMinutes(teamId, { title, held_on: heldOn });
      window.location.hash = teamMinutesHash(teamId, minutes.id);
    } catch (cause) { setError(message(cause)); setBusy(false); }
  }
  return <section className="minutes-list-screen" aria-labelledby="minutes-title" aria-busy={busy || loading}>
    <header className="ai-heading"><div><p className="eyebrow">ミーティングの記録</p><h1 id="minutes-title">議事録</h1></div>
      {canEdit && <button className="goal-button primary" disabled={busy} onClick={() => { setTitle(''); setHeldOn(today()); setError(''); setCreating(true); }}>＋ 議事録を作る</button>}
    </header>
    <p className="ai-intro">録音・録画のファイルや、その場の録音から文字起こしができます。決めたことは、グループのゴールにできます。</p>
    {loading && <p className="muted" role="status">議事録を読み込んでいます…</p>}
    {error && !creating && <p className="error-message" role="alert">{error}</p>}
    {!loading && items.length === 0 && !error && <div className="today-empty"><span className="empty-mark" aria-hidden="true">◇</span><h2>議事録はまだありません</h2>
      <p className="muted">{canEdit ? '「＋ 議事録を作る」から始めましょう。' : '書ける人が作ると、ここに並びます。'}</p></div>}
    {items.length > 0 && <ul className="team-list minutes-list">{items.map((item) => <li key={item.id}>
      <a className="team-card" href={teamMinutesHash(teamId, item.id)}>
        <span className="team-card-name">{item.title}</span><span className="role-badge"><time dateTime={item.held_on}>{item.held_on}</time></span>
        <small>最後に直した人: {item.last_ai_name ? `${item.last_ai_name}（AI）` : item.updated_by_name ?? '—'}・<time dateTime={item.updated_at}>{aiTimeLabel(item.updated_at)}</time></small>
      </a>
    </li>)}</ul>}
    {hasMore && <button className="goal-button" disabled={busy} onClick={() => { void more(); }}>もっと前の議事録を読む</button>}
    {creating && <GoalDialog title="議事録を作る" busy={busy} onClose={() => { setCreating(false); setError(''); }}>
      <form onSubmit={(event) => { void create(event); }}>
        <div className="dialog-fields">
          <label htmlFor="minutes-new-title">題<input id="minutes-new-title" autoFocus required value={title} disabled={busy} onChange={(event) => setTitle(event.target.value)} placeholder="例: 週の定例" /></label>
          <label htmlFor="minutes-new-date">開いた日<input id="minutes-new-date" type="date" required value={heldOn} disabled={busy} onChange={(event) => setHeldOn(event.target.value)} /></label>
        </div>
        {error && <p className="error-message" role="alert">{error}</p>}
        <div className="goal-actions dialog-actions"><button type="button" className="goal-button" disabled={busy} onClick={() => { setCreating(false); setError(''); }}>やめる</button>
          <button className="goal-button primary" disabled={busy || !title.trim() || [...title.trim()].length > MINUTES_TITLE_MAX || !heldOn}>{busy ? '作っています…' : '作る'}</button></div>
      </form>
    </GoalDialog>}
  </section>;
}

type Modal = { kind: 'delete' } | { kind: 'goals'; candidates: string[] } | null;

function MinutesDetail({ userId, teamId, minutesId, canEdit, isAdmin }: { userId: string; teamId: string; minutesId: string; canEdit: boolean; isAdmin: boolean }) {
  const [minutes, setMinutes] = useState<TeamMinutes | null>(null);
  const [goals, setGoals] = useState<GoalSummary[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [modal, setModal] = useState<Modal>(null);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [parent, setParent] = useState('');
  const latest = useRef<TeamMinutes | null>(null);
  const mounted = useRef(true);
  const show = (value: TeamMinutes) => { latest.current = value; setMinutes(value); };

  useEffect(() => {
    mounted.current = true;
    teamApi.minutes(teamId, minutesId).then((data) => { if (mounted.current) show(data.minutes); })
      .catch((cause: unknown) => { if (mounted.current) setError(message(cause)); })
      .finally(() => { if (mounted.current) setLoading(false); });
    return () => { mounted.current = false; };
  }, [teamId, minutesId]);

  /** 読んだ版で直す。間に別の人が直していたら、今の中身に入れ替えて知らせる。 */
  async function patch(fields: TeamMinutesPatch): Promise<boolean> {
    const current = latest.current;
    if (!current) return false;
    setBusy(true); setError('');
    try { show((await teamApi.patchMinutes(teamId, current.id, current.version, fields)).minutes); return true; }
    catch (cause) {
      const fresh = cause instanceof ApiError && cause.status === 409 ? (cause.data as { minutes?: TeamMinutes } | null)?.minutes : undefined;
      if (fresh) show(fresh);
      setError(message(cause));
      return false;
    } finally { if (mounted.current) setBusy(false); }
  }
  /** 文字起こしの結果を本文の最後に足す。ほかの人が直していたら、今の本文に足し直す（1 回だけ）。 */
  async function appendBody(text: string): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = latest.current;
      if (!current) return false;
      const body = current.body ? `${current.body}\n\n${text}` : text;
      if ([...body].length > MINUTES_BODY_MAX) { setError(`本文が${MINUTES_BODY_MAX}文字を超えるため、文字起こしを足せません。`); return false; }
      try { show((await teamApi.patchMinutes(teamId, current.id, current.version, { body })).minutes); return true; }
      catch (cause) {
        const fresh = cause instanceof ApiError && cause.status === 409 ? (cause.data as { minutes?: TeamMinutes } | null)?.minutes : undefined;
        if (!fresh) { setError(message(cause)); return false; }
        show(fresh);
      }
    }
    setError('ほかの人が続けて直しているため、文字起こしを足せませんでした。もう一度お試しください。');
    return false;
  }
  async function loadGoals(): Promise<GoalSummary[]> {
    if (goals) return goals;
    const data = await teamApi.goals(teamId);
    setGoals(data.goals);
    return data.goals;
  }
  async function openGoals() {
    if (!minutes) return;
    setError('');
    try {
      await loadGoals();
      const candidates = actionCandidates(minutes.body);
      setPicked(new Set(candidates.map((_, index) => index)));
      setParent(minutes.goal_id ?? '');
      setModal({ kind: 'goals', candidates });
    } catch (cause) { setError(message(cause)); }
  }
  async function makeGoals(event: FormEvent) {
    event.preventDefault();
    if (modal?.kind !== 'goals' || !minutes) return;
    setBusy(true); setError('');
    const titles = modal.candidates.filter((_, index) => picked.has(index));
    const link = `議事録「${minutes.title}」（${minutes.held_on}）から作りました: ${window.location.origin}/${teamMinutesHash(teamId, minutes.id)}`;
    let made = 0;
    try {
      for (const title of titles) {
        const { goal } = await teamApi.createGoal(teamId, parent || null, title);
        await teamApi.patchGoal(teamId, goal.id, { body: link });
        made++;
      }
      setGoals(null);
      setModal(null);
      setNotice(`${made}件のゴールを作りました。`);
    } catch (cause) { setError(`${made}件まで作りました。${message(cause)}`); }
    finally { if (mounted.current) setBusy(false); }
  }
  async function remove() {
    if (!minutes) return;
    setBusy(true); setError('');
    try { await teamApi.removeMinutes(teamId, minutes.id); window.location.hash = teamMinutesHash(teamId); }
    catch (cause) { setError(message(cause)); setBusy(false); }
  }
  async function linkGoal(goalId: string) { await patch({ goal_id: goalId || null }); }

  const back = <a className="goal-button back-to-tree" href={teamMinutesHash(teamId)}>← 議事録の一覧</a>;
  if (loading) return <section className="minutes-detail">{back}<p className="muted" role="status">議事録を読み込んでいます…</p></section>;
  if (!minutes) return <section className="minutes-detail">{back}<p className="error-message" role="alert">{error || '議事録が見つかりません。'}</p></section>;
  const canDelete = canEdit && (minutes.created_by === userId || isAdmin);
  const linked = minutes.goal_id ? goals?.find((goal) => goal.id === minutes.goal_id) : undefined;
  return <section className="minutes-detail" aria-busy={busy}>
    {back}
    <div className="goal-title"><GoalEditor label="題" value={minutes.title} max={MINUTES_TITLE_MAX} required busy={busy} readOnly={!canEdit} onSave={(title) => patch({ title })}><span>{minutes.title}</span></GoalEditor></div>
    <div className="goal-chips">
      {canEdit
        ? <label className="goal-chip minutes-date-chip">開いた日 <input type="date" aria-label="開いた日" value={minutes.held_on} disabled={busy} required
          onChange={(event) => { if (event.target.value && event.target.validity.valid) void patch({ held_on: event.target.value }); }} /></label>
        : <span className="goal-chip">開いた日 {minutes.held_on}</span>}
      <span className="goal-chip updated-stamp">最後に直した人: {minutes.updated_by_name ?? '—'}・<time dateTime={minutes.updated_at}>{aiTimeLabel(minutes.updated_at)}</time></span>
      {minutes.last_ai_at && <span className="goal-chip ai-stamp">最後に AI が書いた: {aiTimeLabel(minutes.last_ai_at)}（{minutes.last_ai_name}）</span>}
      {minutes.goal_id && <a className="goal-chip" href={teamHash(teamId, minutes.goal_id)}>つないだゴール{linked ? `: ${linked.title}` : 'を開く'}</a>}
    </div>
    {error && !modal && <p className="error-message" role="alert">{error}</p>}
    {notice && <p className="muted" role="status">{notice}</p>}
    {canEdit && <div className="goal-actions main-actions">
      <button className="goal-button primary" disabled={busy} onClick={() => { setNotice(''); void openGoals(); }}>決めたことをゴールにする</button>
      {goals === null
        ? <button className="goal-button" disabled={busy} onClick={() => { void loadGoals().catch((cause: unknown) => setError(message(cause))); }}>ゴールをつなぐ</button>
        : <label className="goal-chip">つなぐゴール <select aria-label="つなぐゴール" value={minutes.goal_id ?? ''} disabled={busy} onChange={(event) => { void linkGoal(event.target.value); }}>
          <option value="">なし</option>{goalsInTreeOrder(goals).map((goal) => <option key={goal.id} value={goal.id}>{goalPath(goals, goal.id).map((g) => g.title).join(' › ')}</option>)}
        </select></label>}
      {canDelete && <button className="goal-button danger" disabled={busy} onClick={() => { setError(''); setModal({ kind: 'delete' }); }}>消す</button>}
    </div>}
    <section className="goal-section" aria-labelledby="attendees-title"><h2 id="attendees-title">出た人</h2>
      <GoalEditor label="出た人" value={minutes.attendees} max={MINUTES_ATTENDEES_MAX} busy={busy} readOnly={!canEdit} onSave={(attendees) => patch({ attendees })}>
        <span className={minutes.attendees ? '' : 'muted'}>{minutes.attendees || (canEdit ? '出た人を書く（例: さくら、たろう）' : 'まだ書かれていません。')}</span>
      </GoalEditor>
    </section>
    {canEdit && <Transcriber teamId={teamId} minutesId={minutes.id} busy={busy} onText={appendBody} />}
    <section className="goal-section" aria-labelledby="minutes-body-title"><h2 id="minutes-body-title">本文</h2>
      <GoalEditor label="本文" value={minutes.body} max={MINUTES_BODY_MAX} multiline busy={busy} readOnly={!canEdit} onSave={(body) => patch({ body })}>
        {minutes.body ? <GoalMarkdown body={minutes.body} /> : <p className="muted">{canEdit ? '話したこと・決めたこと・宿題を書きましょう。「- 」で始まる行は、ゴールにできます。' : '本文はまだ書かれていません。'}</p>}
      </GoalEditor>
    </section>
    {modal?.kind === 'delete' && <GoalDialog title="議事録を消す" busy={busy} onClose={() => { setModal(null); setError(''); }}>
      <p>「{minutes.title}」を消します。メンバー全員から見えなくなります。</p>
      {error && <p className="error-message" role="alert">{error}</p>}
      <div className="goal-actions dialog-actions"><button type="button" className="goal-button" disabled={busy} onClick={() => { setModal(null); setError(''); }}>やめる</button>
        <button className="goal-button danger" disabled={busy} onClick={() => { void remove(); }}>{busy ? '消しています…' : '消す'}</button></div>
    </GoalDialog>}
    {modal?.kind === 'goals' && <GoalDialog title="決めたことをゴールにする" busy={busy} onClose={() => { setModal(null); setError(''); }}>
      <form onSubmit={(event) => { void makeGoals(event); }}>
        {modal.candidates.length === 0
          ? <p className="muted">本文に「- 」「* 」「1. 」で始まる行がありません。決めたことや宿題を、その形で本文に書いてください。</p>
          : <><p className="muted">本文の「- 」などで始まる行です。選んだ行を、それぞれグループのゴールにします（本文にこの議事録へのリンクが入ります）。</p>
            <ul className="minutes-candidates">{modal.candidates.map((text, index) => <li key={index}><label>
              <input type="checkbox" checked={picked.has(index)} disabled={busy} onChange={(event) => {
                setPicked((current) => { const next = new Set(current); if (event.target.checked) next.add(index); else next.delete(index); return next; });
              }} /> {text}</label></li>)}</ul>
            <label>入れる場所<select value={parent} disabled={busy} onChange={(event) => setParent(event.target.value)}>
              <option value="">いちばん上</option>{goalsInTreeOrder(goals ?? []).map((goal) => <option key={goal.id} value={goal.id}>{goalPath(goals ?? [], goal.id).map((g) => g.title).join(' › ')}</option>)}
            </select></label></>}
        {error && <p className="error-message" role="alert">{error}</p>}
        <div className="goal-actions dialog-actions"><button type="button" className="goal-button" disabled={busy} onClick={() => { setModal(null); setError(''); }}>やめる</button>
          <button className="goal-button primary" disabled={busy || picked.size === 0 || modal.candidates.length === 0}>{busy ? '作っています…' : `${picked.size}件をゴールにする`}</button></div>
      </form>
    </GoalDialog>}
  </section>;
}

/**
 * 文字起こし。ファイルは画面の中で 16kHz・1ch に直して 1 分ずつ送る。録音は 1 分ごとに区切って、録りながら送る。
 * 結果は「## 文字起こし」の見出しを付けて、何区切りかごとに本文へ足す。
 */
function Transcriber({ teamId, minutesId, busy, onText }: { teamId: string; minutesId: string; busy: boolean; onText: (text: string) => Promise<boolean> }) {
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const [recording, setRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const buffer = useRef<string[]>([]), sent = useRef(0), headerAdded = useRef(false), queue = useRef<Promise<void>>(Promise.resolve());
  const recorder = useRef<{ stop: () => void } | null>(null);
  const canRecord = typeof window !== 'undefined' && 'MediaRecorder' in window && !!navigator.mediaDevices?.getUserMedia;
  useEffect(() => () => recorder.current?.stop(), []);

  async function flush() {
    if (!buffer.current.length) return true;
    const header = headerAdded.current ? '' : `## 文字起こし（${new Date().toLocaleString('ja-JP')}）\n\n`;
    const text = header + buffer.current.join('\n');
    const saved = await onText(text);
    if (saved) { buffer.current = []; headerAdded.current = true; }
    return saved;
  }
  async function sendChunk(chunk: string) {
    const result = await teamApi.transcribe(teamId, minutesId, chunk);
    sent.current++;
    if (result.text) buffer.current.push(result.text);
    setStatus(`${sent.current}分ぶんを文字にしました（今日のこのグループの残り約${Math.max(0, Math.floor((result.limit_seconds - result.used_seconds) / 60))}分）`);
    if (sent.current % SAVE_EVERY === 0) await flush();
  }
  function reset() { buffer.current = []; sent.current = 0; headerAdded.current = false; setError(''); }

  async function fromFile(file: File) {
    reset();
    if (file.size > MAX_FILE_BYTES) { setError('ファイルが大きすぎます（200MB まで）。音だけのファイルにするか、分けてください。'); return; }
    setWorking(true); setStatus('ファイルを読んでいます…');
    try {
      let samples: Float32Array;
      try { samples = await decodeToMono(file); }
      catch { setError('このファイルの音を読めませんでした。60分までの音声か動画（mp3・m4a・wav・mp4・webm など）で試してください。'); return; }
      const parts = splitSamples(samples);
      setStatus(`全部で${parts.length}分ぶんを文字にします…`);
      for (const part of parts) await sendChunk(toBase64(encodeWav(part)));
      if (await flush()) setStatus(`${sent.current}分ぶんの文字起こしを本文に足しました。`);
    } catch (cause) {
      await flush().catch(() => false);
      setError(`${sent.current}分ぶんまで文字にしました。${message(cause)}`);
    } finally { setWorking(false); }
  }

  async function startRecording() {
    reset();
    let stream: MediaStream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch { setError('マイクを使えませんでした。ブラウザ（アプリ）でマイクを許可してください。'); return; }
    let stopped = false, current: MediaRecorder | null = null, timer: number | undefined, clock: number | undefined;
    const started = Date.now();
    const segment = () => {
      const chunks: Blob[] = [];
      const media = new MediaRecorder(stream);
      current = media;
      media.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
      media.onstop = () => {
        const blob = new Blob(chunks, { type: media.mimeType });
        // 区切りごとに順番に文字にする（録音は止めずに続ける）。
        queue.current = queue.current.then(async () => {
          try { for (const part of splitSamples(await decodeToMono(blob))) await sendChunk(toBase64(encodeWav(part))); }
          catch (cause) { setError(`${sent.current}分ぶんまで文字にしました。${message(cause)}`); }
        });
        if (!stopped) segment();
      };
      media.start();
      timer = window.setTimeout(() => media.stop(), RECORD_SEGMENT_MS);
    };
    recorder.current = {
      stop: () => {
        if (stopped) return;
        stopped = true; window.clearTimeout(timer); window.clearInterval(clock);
        if (current && current.state !== 'inactive') current.stop();
        stream.getTracks().forEach((track) => track.stop());
        setRecording(false); setWorking(true); setStatus('残りを文字にしています…');
        queue.current = queue.current.then(async () => {
          if (await flush()) setStatus(`${sent.current}分ぶんの文字起こしを本文に足しました。`);
          setWorking(false);
        });
      },
    };
    clock = window.setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    setElapsed(0); setRecording(true); setStatus('録音しています。1 分ごとに文字にしていきます。');
    segment();
  }

  const minutesLabel = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`;
  return <section className="goal-section transcriber" aria-labelledby="transcribe-title"><h2 id="transcribe-title">文字起こし</h2>
    <p className="muted">録音・録画のファイルを選ぶか、その場で録音します。音は 1 分ずつに分けて文字にし、本文の最後に足します。ファイルは保存しません。</p>
    <div className="goal-actions">
      <label className={`goal-button ${working || recording || busy ? 'disabled' : ''}`}>ファイルから文字起こし
        <input type="file" accept="audio/*,video/*" className="visually-hidden" disabled={working || recording || busy}
          onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void fromFile(file); }} /></label>
      {canRecord && (recording
        ? <button className="goal-button primary" onClick={() => recorder.current?.stop()}>■ 録音を止める（{minutesLabel}）</button>
        : <button className="goal-button" disabled={working || busy} onClick={() => { void startRecording(); }}>● 録音して文字起こし</button>)}
    </div>
    {status && <p className="muted" role="status">{status}</p>}
    {error && <p className="error-message" role="alert">{error}</p>}
  </section>;
}
