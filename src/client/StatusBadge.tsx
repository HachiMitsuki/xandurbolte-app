import type { ClaudeRequest, Machine } from '../shared/claude-requests';
import type { GoalSummary } from '../shared/goals';
import { goalTone, goalToneLabels, machineLook, requestLook, requestSummary, stalledLabel, yourTurnLabel, type GoalTone, type RequestTone } from './status-view';

// 状態の札とアイコン。決まりは status-view.ts、色と動きは styles.css の「状態の見た目」。
// アイコンは文字（○◐●）でなく SVG で描く。文字は端末のフォントで太さや大きさが変わり、色も付けにくいため。

const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;

/** 依頼の札のアイコン。active は回る輪（CSS で回す。動きを減らす設定では止まった 4 分の 3 の輪になる）。 */
export function RequestIcon({ tone, request }: { tone: RequestTone; request?: Pick<ClaudeRequest, 'status'> }) {
  if (tone === 'active') return <span className="status-spinner" aria-hidden="true" />;
  return <svg className="status-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">{(() => {
    switch (tone) {
      // 順番待ち: 時計
      case 'wait': return <><circle cx="8" cy="8" r="5.8" {...stroke} /><path d="M8 4.9V8l2.1 1.4" {...stroke} /></>;
      // あなたの番: 署名はペン、返事は吹き出し
      case 'turn': return request?.status === 'signing'
        ? <path d="M10.6 2.9l2.5 2.5-7.2 7.2-3.1.6.6-3.1z" {...stroke} />
        : <path d="M2.8 3.6h10.4v7H7.6l-3.1 2.4v-2.4H2.8z" {...stroke} />;
      // 知らせが無い: 三角の注意
      case 'stalled': return <><path d="M8 2.6l5.9 10.3H2.1z" {...stroke} /><path d="M8 6.6v2.8M8 11.1v.1" {...stroke} /></>;
      case 'done': return <path d="M3.4 8.4l3 3 6.2-6.8" {...stroke} strokeWidth={2.2} />;
      case 'fail': return <path d="M4.4 4.4l7.2 7.2M11.6 4.4l-7.2 7.2" {...stroke} strokeWidth={2.2} />;
      default: return <><circle cx="8" cy="8" r="5.8" {...stroke} /><path d="M4.3 11.7l7.4-7.4" {...stroke} /></>;
    }
  })()}</svg>;
}

export function MachineStatusBadge({ machine }: { machine: Pick<Machine, 'paused' | 'last_seen_at'> }) {
  const look = machineLook(machine);
  return <span className={`status-badge tone-${look.tone}`} title={look.description}>
    {look.icon === 'warning' ? <RequestIcon tone="stalled" /> :
      <svg className="status-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        {look.icon === 'pause' ? <path d="M5.5 3.5v9M10.5 3.5v9" {...stroke} strokeWidth={2.5} />
          : <circle cx="8" cy="8" r="4" fill="currentColor" />}
      </svg>}
    {look.label}<span className="visually-hidden">{look.description}</span>
  </span>;
}

/** 依頼の状態の札。言葉＋アイコン＋色と枠で分け、あなたの番なら横に「あなたの番」を添える。 */
export function RequestStatusBadge({ request }: { request: Pick<ClaudeRequest, 'status' | 'stale_notified_at'> }) {
  const look = requestLook(request);
  return <span className="status-line">
    <strong className={`status-badge tone-${look.tone}`} title={look.description}>
      <RequestIcon tone={look.tone} request={request} /><span className="visually-hidden">{look.group}: </span>{look.label}
    </strong>
    {look.yourTurn && <span className="turn-tag">{yourTurnLabel}</span>}
  </span>;
}

/** 依頼の内わけ（進行中 2・待機中 3 など）。札と同じ色・アイコンを使い、どの札がどの分けかを覚えられるようにする。 */
export function RequestSummary({ requests }: { requests: Pick<ClaudeRequest, 'status' | 'stale_notified_at'>[] }) {
  const { items, yourTurn, stalled } = requestSummary(requests);
  if (items.length === 0) return null;
  return <ul className="request-summary" aria-label="依頼の内わけ">
    {items.map((item) => <li key={item.group} className={`status-badge summary-badge tone-${item.tone}`}>
      {/* 待機中はあなたの番があっても時計（色だけ「あなたの番」にする）。署名・返事のどちらの絵かは 1 件ずつの札で見る。 */}
      <RequestIcon tone={item.tone === 'turn' ? 'wait' : item.tone} />{item.group}<span className="summary-count">{item.count}</span>
      {item.group === '待機中' && yourTurn > 0 && <span className="summary-note">うち{yourTurnLabel} {yourTurn}</span>}
      {item.group === '進行中' && stalled > 0 && <span className="summary-note">うち{stalledLabel} {stalled}</span>}
    </li>)}
  </ul>;
}

/** ゴールの状態の印。まだ＝点線の丸、進行中＝再生、完了＝チェック。いつも飾りで、読み上げは横の言葉に任せる。 */
export function GoalStatusIcon({ tone }: { tone: GoalTone }) {
  return <svg className="goal-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
    {tone === 'done' ? <path d="M3.4 8.4l3 3 6.2-6.8" {...stroke} strokeWidth={2.4} />
      : tone === 'doing' ? <path d="M5.2 3.3v9.4l7.6-4.7z" fill="currentColor" stroke="currentColor" strokeWidth={1.2} strokeLinejoin="round" />
        : <circle cx="8" cy="8" r="5.6" {...stroke} strokeWidth={2} strokeDasharray="2.4 2.3" />}
  </svg>;
}

/** 状態の欄（「状態 進行中」「完了」）の言葉の横に置く印。言葉が横にあるので読み上げない。 */
export function GoalStatusMark({ goal, tone: given }: { goal?: Pick<GoalSummary, 'status' | 'completed_at'>; tone?: GoalTone }) {
  const tone = given ?? (goal ? goalTone(goal) : 'none');
  return <span className={`goal-mark goal-${tone}`} aria-hidden="true"><GoalStatusIcon tone={tone} /></span>;
}

/**
 * ゴールの状態の札（言葉入り・丸い形・3 つとも同じ幅）。ゴールの木・子ゴール・今日の ToDo・グループの最近の一覧に出す。
 * 前の小さな印だけでは「小さくて分かりづらい」と言われたため、言葉を札の中に書く（2026-12-21 はちみつきさんが案 A を選んだ）。
 * 読み上げは札の言葉（まだ・進行中・完了）で、前の印の読み上げと同じ言葉。動かさない。
 * 言葉は span に入れ、名前の 1 行目と字の下の線（ベースライン）でそろえられるようにする。
 */
export function GoalStatusBadge({ goal, tone: given }: { goal?: Pick<GoalSummary, 'status' | 'completed_at'>; tone?: GoalTone }) {
  const tone = given ?? (goal ? goalTone(goal) : 'none');
  return <span className={`goal-pill goal-pill-${tone}`}><GoalStatusIcon tone={tone} /><span className="goal-pill-text">{goalToneLabels[tone]}</span></span>;
}
