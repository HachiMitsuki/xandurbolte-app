import { useSigning, viaNote } from './useSigning';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { anyMachineLabel, anyMachineValue, isRequestEffort, isRequestModel, requestEffortHints, requestEfforts, requestBoxGuide, requestModelHints, requestModelLabels, requestModels, type ClaudeRequestView, type Machine, type RequestEffort, type RequestModel } from '../shared/claude-requests';
import { RequestStatusBadge, RequestSummary } from './StatusBadge';
import { requestLook } from './status-view';
import { ApiError, claudeApi, machineApi } from './api';
import { requestFocus, setRequestFocus, subscribeRequestFocus, wantsReply } from './request-focus';
import { signingHint, signOnDesktop } from './desktop-signing';
import { androidSigning } from './android-push';
import { GoalDialog } from './GoalDialog';
import { isPageHidden, requestPollingInterval, startPolling } from './polling';

const message = (cause: unknown) => cause instanceof ApiError ? cause.message : '通信できませんでした。もう一度お試しください。';
export function RequestReply({ request, busy, onReply }: {
  request: Pick<ClaudeRequestView, 'id' | 'status'>;
  busy: boolean;
  onReply: (text: string) => Promise<boolean>;
}) {
  const [text, setText] = useState('');
  const [expanded, setExpanded] = useState(false);
  const continuation = request.status === 'done';
  if (!continuation && request.status !== 'waiting') return null;
  if (continuation && !expanded) return <button className="goal-button request-reply" disabled={busy} onClick={() => setExpanded(true)}>続けて頼む</button>;

  const reset = () => { setText(''); setExpanded(false); };
  const length = [...text].length;
  const id = 'reply-' + request.id;
  return <form className="request-reply" onSubmit={(event) => {
    event.preventDefault();
    void onReply(text).then((saved) => { if (saved) reset(); });
  }}>
    <label htmlFor={id}>{continuation ? 'この会話で続けて頼む' : 'この会話に返事をする'}</label>
    <textarea id={id} autoFocus={continuation} rows={2} value={text} disabled={busy} onChange={(e) => setText(e.target.value)} placeholder="質問への答えや、続けて頼むこと" />
    <div className="editor-footer"><span className="muted">{length} / 4000文字</span>
      <div className="goal-actions">
        <button className="goal-button primary" disabled={busy || !text.trim() || length > 4000}>{continuation ? '送る' : '返事を送る'}</button>
        {continuation && <button type="button" className="goal-button" disabled={busy} onClick={reset}>やめる</button>}
      </div>
    </div>
  </form>;
}

// 依頼と結果は頼んだ本人にだけ見える。teamId を渡すとグループのゴールの窓口を使う（書ける人以上だけが出す）。
export function GoalClaudeRequests({ goalId, teamId = null, onChanged }: { goalId: string; teamId?: string | null; onChanged: () => Promise<void> }) {
  const { canSign, phoneSign } = useSigning();
  const [requests, setRequests] = useState<ClaudeRequestView[]>([]);
  const [focused, setFocused] = useState<string | null>(null);
  const pending = useSyncExternalStore(subscribeRequestFocus, requestFocus);
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (!pending || requestFocus() !== pending) return;
    const index = requests.findIndex((request) => request.id === pending);
    if (index < 0) return;
    const card = list.current?.children.item(index);
    if (!card) return;
    setFocused(pending);
    // 長い依頼でも、上の返事待ちからは入力欄が見える位置に移る。
    const reply = wantsReply(pending) && card.querySelector('.request-reply textarea');
    (reply || card).scrollIntoView({ block: 'center' });
    setRequestFocus(null);
  }, [pending, requests]);
  const [machines, setMachines] = useState<Machine[]>([]);
  const [open, setOpen] = useState(false);
  const [machineId, setMachineId] = useState('');
  // 毎回、頼む内容に合わせて選んでもらう（前の選択を残さない）。
  const [model, setModel] = useState<RequestModel | ''>('');
  // effort（考える深さ）は決めなくてよい。空のときは指定なしで送る。
  const [effort, setEffort] = useState<RequestEffort | ''>('');
  // 箱の中で動かすか（箱を受け付けているパソコンを選んだときだけ出す）。
  const [box, setBox] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const mounted = useRef(false), locked = useRef(false), number = useRef(0);
  const previous = useRef('');
  const latestRequests = useRef<ClaudeRequestView[]>([]);
  const polling = useRef<ReturnType<typeof startPolling> | null>(null);
  const machineNumber = useRef(0);
  const changed = useRef(onChanged);
  changed.current = onChanged;
  async function refreshMachines(selectOnly = false) {
    if (isPageHidden()) return;
    const current = ++machineNumber.current;
    const { machines: pcs } = await machineApi.list();
    if (!mounted.current || current !== machineNumber.current) return;
    setMachines(pcs);
    if (selectOnly) {
      const available = pcs.filter((m) => !m.paused && !m.revoked_at);
      setMachineId((selected) => available.some((m) => m.id === selected) || (selected === anyMachineValue && available.length > 1) ? selected
        : available.length === 1 ? available[0]!.id : '');
    }
  }
  async function refresh(withMachines = false) {
    if (isPageHidden()) return;
    const current = ++number.current;
    const [rows] = await Promise.all([claudeApi.list(goalId, teamId), withMachines ? refreshMachines() : undefined]);
    if (!mounted.current || current !== number.current || isPageHidden()) return;
    latestRequests.current = rows.requests;
    setRequests(rows.requests); setLoading(false);
    polling.current?.refreshed(withMachines);
    const signature = JSON.stringify(rows.requests);
    const hasChanges = previous.current !== '' && signature !== previous.current;
    previous.current = signature;
    if (hasChanges) {
      // 操作中は answer が保存後に知らせるので、二重に読み直さない。
      if (!locked.current) window.dispatchEvent(new Event('notice-inbox-changed'));
      await changed.current();
    }
  }
  useEffect(() => {
    mounted.current = true;
    const controller = startPolling({
      load: (reason) => refresh(reason !== 'timer'),
      interval: () => requestPollingInterval(latestRequests.current),
      paused: () => locked.current,
      onError: (cause) => { if (mounted.current) { setError(message(cause)); setLoading(false); } },
    });
    polling.current = controller;
    return () => { mounted.current = false; number.current++; machineNumber.current++; controller.stop(); polling.current = null; };
  }, [goalId, teamId]);
  async function run(action: () => Promise<unknown>): Promise<boolean> {
    if (locked.current) return false;
    locked.current = true; number.current++; setBusy(true); setError('');
    try {
      await action();
      try { await refresh(); } catch (cause) { if (mounted.current) setError(`保存しましたが表示を更新できません。${message(cause)}`); }
      return true;
    } catch (cause) { if (mounted.current) setError(message(cause)); return false; }
    finally { locked.current = false; if (mounted.current) setBusy(false); }
  }
  async function answer(action: () => Promise<unknown>) {
    const saved = await run(action);
    if (saved) window.dispatchEvent(new Event('notice-inbox-changed'));
    return saved;
  }
  const available = machines.filter((m) => !m.paused && !m.revoked_at);
  // 箱の依頼は、受け付けているパソコンだけが取る（「どれでも」なら、そのうちのどれか）。一度付けた印は、受け付けるパソコンが無くなっても黙って外さず、送信を止める（ふつうの依頼に変わらないように）。
  const boxOffered = available.some((m) => m.box === 1 && (m.id === machineId || machineId === anyMachineValue));
  return <section className="goal-section claude-requests" aria-labelledby="claude-requests-title" aria-busy={busy}>
    <div className="section-heading"><h2 id="claude-requests-title">Claude への依頼</h2>
      <div className="goal-actions">
        <button className="goal-button" disabled={busy} onClick={() => { setError(''); void refresh().catch((cause) => setError(message(cause))); }}>更新</button>
        <button className="goal-button primary" disabled={busy || loading} onClick={() => {
          setMachineId(available.length === 1 ? available[0]!.id : ''); setModel(''); setEffort(''); setBox(false); setText(''); setError(''); setOpen(true);
          void refreshMachines(true).catch((cause) => { if (mounted.current) setError(message(cause)); });
        }}>Claude に頼む</button>
      </div>
    </div>
    {error && !open && <p role="alert" className="error-message">{error}</p>}
    {requests.length > 0 && <div className="request-toolbar"><RequestSummary requests={requests} /></div>}
    {loading && <p role="status" className="muted">依頼を読み込んでいます…</p>}
    {!loading && requests.length === 0 && <p className="muted">依頼はまだありません。使うパソコンを選んで、Claude に頼めます。</p>}
    {teamId && <p className="field-hint">ここに出るのは自分の依頼だけです。依頼と結果のコメントは、グループのメンバー全員に見えます。</p>}
    <ul ref={list} className="request-list">{requests.map((request) => { const look = requestLook(request); return <li key={request.id} className={`request-card card-${look.tone}${focused === request.id ? ' request-focus' : ''}`}>
      <div className="request-meta"><RequestStatusBadge request={request} />
        <span>{request.machine_name}</span><span>モデル: {request.model ? requestModelLabels[request.model] : '指定なし'}</span>{request.effort && <span>effort: {request.effort}</span>}{request.box === 1 && <span title={requestBoxGuide}>箱の中</span>}<span>頼んだ人: {request.requested_by}{viaNote(request.requested_via)}</span>
        <time dateTime={request.updated_at} title="最後に変わった時刻">{new Date(request.updated_at).toLocaleString('ja-JP')}</time></div>
      <p className="request-text">{request.text || 'ゴールから次の1手を進める'}</p>
      {look.hint && <p className="request-hint">{look.hint}</p>}
      {request.result && <details><summary>結果: {[...request.result].slice(0, 120).join('')}{[...request.result].length > 120 ? '…' : ''}</summary><pre>{request.result}</pre></details>}
      {request.error && <p className="error-message">{request.error}</p>}
      {/* 返事を書いた人は依頼した人と別のことがある（本人の依頼に AI の鍵が返事を書くなど）。 */}
      {request.pending_text !== null && <p className="muted request-text">送った返事{request.pending_by
        ? `（${request.pending_by}${viaNote(request.pending_via)}）` : ''}: {request.pending_text}</p>}
      <RequestReply key={request.status} request={request} busy={busy} onReply={(reply) => answer(() => claudeApi.reply(request.id, reply))} />
      {request.status === 'waiting' && <button className="goal-button" disabled={busy} onClick={() => { void answer(() => claudeApi.close(request.id)); }}>済みにする（アプリで答えた）</button>}
      {request.status === 'signing' && (canSign
        ? <button className="goal-button primary" disabled={busy} onClick={() => void run(() => signOnDesktop(request.id))}>このパソコンで署名</button>
        : phoneSign === 'ready'
          ? <button className="goal-button primary" disabled={busy} onClick={() => androidSigning()?.openSign(request.id)}>このスマホで署名</button>
          : <p className="field-hint">{signingHint(phoneSign)}</p>)}
      {(request.status === 'queued' || request.status === 'signing') && <button className="goal-button danger" disabled={busy}
        onClick={() => void answer(() => claudeApi.cancel(request.id))}>
        {request.status === 'signing' && request.pending_text !== null ? '返事を取り消す' : '依頼を取り消す'}</button>}
    </li>; })}</ul>
    {open && <GoalDialog title="Claude に頼む" busy={busy} onClose={() => setOpen(false)}>
      <form onSubmit={(event) => {
        event.preventDefault(); if (!isRequestModel(model)) return;
        void answer(() => claudeApi.create(goalId, machineId, text, model, teamId, isRequestEffort(effort) ? effort : null, box)).then((saved) => { if (saved && mounted.current) setOpen(false); });
      }}>
        <label>動かすパソコン<select autoFocus required value={machineId} disabled={busy} onChange={(e) => setMachineId(e.target.value)}>
          <option value="">選んでください</option>{available.length > 1 && <option value={anyMachineValue}>{anyMachineLabel}</option>}
          {available.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select></label>
        {machineId === anyMachineValue && <p className="field-hint">空いているパソコンが先に取ります。そのパソコンにしか無いデータ・道具を使う依頼は、パソコンを名指ししてください。</p>}
        {available.length === 0 && <p className="muted">使えるパソコンがありません。「AI の口」でパソコンを足すか、再開してください。</p>}
        <label>進めるモデル<select required value={model} disabled={busy} aria-describedby="request-model-hint" onChange={(e) => setModel(isRequestModel(e.target.value) ? e.target.value : '')}>
          <option value="">頼む内容に合わせて選んでください</option>{requestModels.map((m) => <option key={m} value={m}>{requestModelLabels[m]}（{requestModelHints[m]}）</option>)}
        </select></label>
        <p id="request-model-hint" className="field-hint">画面なしで動くときはこのモデルで動きます。アプリの中で動くときは、送信を押す前にアプリのモデルをこれに合わせてください。</p>
        <label>考える深さ（effort・決めなくてもよい）<select value={effort} disabled={busy} aria-describedby="request-effort-hint" onChange={(e) => setEffort(isRequestEffort(e.target.value) ? e.target.value : '')}>
          <option value="">決めない（Claude Code の今の設定のまま）</option>{requestEfforts.map((e) => <option key={e} value={e}>{e}（{requestEffortHints[e]}）</option>)}
        </select></label>
        <p id="request-effort-hint" className="field-hint">考える系（設計・調べもの）は高く、手を動かす系（実装・修正）は低めにすると、Claude の使用枠を食いにくくなります。アプリの中で動くときは、送信を押す前にアプリの effort もこれに合わせてください。</p>
        {(boxOffered || box) && <><label className="check-row"><input type="checkbox" checked={box} disabled={busy} aria-describedby="request-box-hint" onChange={(e) => setBox(e.target.checked)} />箱の中で動かす（署名なし・調べもの向け）</label>
          <p id="request-box-hint" className="field-hint">{requestBoxGuide}。</p>
          {box && !boxOffered && <p role="alert" className="error-message">選んだパソコンは、箱の依頼を受け付けていません。別のパソコンを選ぶか、「箱の中で動かす」を外してください（外すと、ふつうの依頼として動きます）。</p>}</>}
        <label>ひとこと<textarea rows={4} value={text} disabled={busy} onChange={(e) => setText(e.target.value)} placeholder={box ? '頼むことと材料を書いてください' : '空なら、ゴールの理想と現状から次の1手を進めます'} /></label>
        <p className="field-hint">{[...text].length} / 4000文字。パソコンが依頼を受け取ると動きはじめます。</p>
        {error && <p role="alert" className="error-message">{error}</p>}
        <div className="goal-actions dialog-actions"><button type="button" className="goal-button" disabled={busy} onClick={() => setOpen(false)}>やめる</button>
          <button className="goal-button primary" disabled={busy || !(available.some((m) => m.id === machineId) || (machineId === anyMachineValue && available.length > 1)) || !isRequestModel(model) || (box && (!boxOffered || !text.trim())) || [...text].length > 4000}>{busy ? '送っています…' : '送る'}</button></div>
      </form>
    </GoalDialog>}
  </section>;
}
