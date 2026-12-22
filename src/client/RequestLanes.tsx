import { useEffect, useRef, useState } from 'react';
import { boardLimit, type OpenRequestBoard, type OpenRequestItem } from '../shared/claude-requests';
import { androidSigning } from './android-push';
import { ApiError, claudeApi, pushApi } from './api';
import { signingHint, signOnDesktop } from './desktop-signing';
import { startPolling } from './polling';
import { collapsedValue, laneFirst, laneHeading, laneNames, laneRows, requestTime, type Lane, type LaneFlags } from './request-lanes-view';
import { RequestStatusBadge } from './StatusBadge';
import { requestLook } from './status-view';
import { openRequest } from './useAndroidPush';
import { useSigning, viaNote } from './useSigning';

type Props = ReturnType<typeof useSigning> & {
  board: OpenRequestBoard | null;
  home: boolean;
  now: number;
  failed: boolean;
  signError: string;
  busy: boolean;
  collapsed: LaneFlags;
  expanded: LaneFlags;
  onToggle: (lane: Lane) => void;
  onMore: (lane: Lane) => void;
  onOpen: (row: OpenRequestItem) => void;
  onSign: (id: string) => void;
  onRetry: () => void;
};

export function RequestLanesView(props: Props) {
  const { board, home, failed, signError, canSign, phoneSign } = props;
  const ready = canSign || phoneSign === 'ready';
  if (!failed && !signError && !board?.requests.length) return null;
  return <section className={home ? 'request-lanes' : 'request-lanes compact'} aria-label="依頼の状態">
    {failed && <div className="error-message" role="alert">依頼の状態を読み込めませんでした。{board && '最後に読めたときの状態です。'}
      <button className="goal-button" onClick={props.onRetry}>読み直す</button></div>}
    {signError && <div className="error-message" role="alert">{signError}</div>}
    {board && (Object.keys(laneNames) as Lane[]).map((lane) => {
      const expanded = !!props.expanded[lane], collapsed = lane !== 'signing' && !!props.collapsed[lane];
      const first = laneFirst(lane, home), { rows, more, limited } = laneRows(board, lane, expanded, first);
      if (!rows.length) return null;
      const heading = laneHeading(board, lane);
      const beside = !home && lane === 'signing';
      const moreButton = more > 0 && <button className="goal-button" aria-expanded={expanded} onClick={() => props.onMore(lane)}>
        {expanded ? first + ' 件に戻す' : 'ほか ' + more + ' 件を出す'}</button>;
      return <section key={lane} className={'request-lane lane-' + lane + (collapsed ? ' folded' : '')}>
        <h2>{lane === 'signing' ? heading : <button aria-expanded={!collapsed} onClick={() => props.onToggle(lane)}>
          {heading} {collapsed ? '▾' : '▴'}</button>}</h2>
        {beside && moreButton}
        {!collapsed && <>
          {lane === 'signing' && <p>{ready ? '「署名する」を押すと、先に全文が出ます。確かめて署名すると、AI が動き始めます。' : signingHint(phoneSign)}</p>}
          <ul>{rows.map((row) => {
            const kind = row.is_reply ? '返事' : '依頼', note = row.summary || requestLook(row).hint;
            return <li key={row.id}>
              <div className="lane-detail">
                <button className="lane-goal" aria-label={row.goal_title + 'の依頼を開く'} onClick={() => props.onOpen(row)}>
                  <span>{row.goal_title}</span></button>
                <div>{lane === 'running' && <RequestStatusBadge request={row} />}
                  {lane === 'signing' && <>{kind} · {row.written_by ?? '書いた人は不明'}{viaNote(row.written_via)} · </>}
                  {row.machine_name} · <time dateTime={row.since}>{requestTime(row, props.now)}</time></div>
                {note && <p className="lane-summary">{note}</p>}
              </div>
              {lane === 'signing' && ready && <button className="goal-button primary" disabled={props.busy}
                aria-label={row.goal_title + 'の' + kind + 'に署名する'} onClick={() => props.onSign(row.id)}>署名する</button>}
              {lane === 'waiting' && <button className="goal-button" aria-label={row.goal_title + 'の依頼に返事をする'}
                onClick={() => props.onOpen(row)}>返事をする</button>}
            </li>;
          })}</ul>
          {!beside && moreButton}
          {limited && <p>{lane === 'running' && '状態ごとに'}新しい {boardLimit} 件だけ出しています</p>}
        </>}
      </section>;
    })}
  </section>;
}

// 「今日のToDo」では開いておき、ほかの画面では見出しと件数だけにする（ゴールの一覧などが下へ押し出されないように）。
// 開け閉めは、この 2 つを分けてこの端末に覚える。
const storageKey = (lane: Lane, home: boolean) => 'request-lanes.collapsed.' + (home ? '' : 'other.') + lane;
function readCollapsed(home: boolean): LaneFlags {
  const read = (lane: Lane) => {
    try { return collapsedValue(localStorage.getItem(storageKey(lane, home)), !home); } catch { return !home; }
  };
  return { waiting: read('waiting'), running: read('running') };
}

const loadTimeout = 20_000;

function visit(row: OpenRequestItem) {
  openRequest({ goal_id: row.goal_id, team_id: row.team_id ?? '', request_id: row.id, seq: '' }, row.status === 'waiting');
  // 進行中の行は見るだけ。押した直後に届いた「終わった」の知らせまで見たことにしない。
  if (row.status !== 'signing' && row.status !== 'waiting') return;
  void pushApi.seen({ request_id: row.id }).then(() => window.dispatchEvent(new Event('notice-inbox-changed'))).catch(() => {});
}

export function RequestLanes({ section }: { section: string }) {
  const home = section === '今日のToDo';
  const signing = useSigning();
  const [board, setBoard] = useState<OpenRequestBoard | null>(null);
  const [failed, setFailed] = useState(false);
  const [signError, setSignError] = useState('');
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [expanded, setExpanded] = useState<LaneFlags>({});
  const [folds, setFolds] = useState(() => ({ home: readCollapsed(true), other: readCollapsed(false) }));
  const place = home ? 'home' : 'other', collapsed = folds[place];
  // 開いた「ほか n 件」は、ほかの画面まで持ち越さない（移った先の中身を隠さないように）。
  useEffect(() => setExpanded({}), [section]);
  const [revision, setRevision] = useState(0);
  const interval = useRef(60_000);
  const refresh = () => setRevision((v) => v + 1);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    window.addEventListener('notice-inbox-changed', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('notice-inbox-changed', refresh);
    };
  }, []);
  useEffect(() => {
    // 読み直し前の通信が後から届いても、新しい表示を戻さない。
    let active = true;
    const controller = startPolling({
      interval: () => interval.current,
      paused: () => false,
      load: async () => {
        // 返事の来ない通信を待ち続けると、署名待ちがあるのに何も出ないままになる。待つのをやめて、読めなかったと出す。
        const next = await Promise.race([claudeApi.open(),
          new Promise<never>((_, reject) => window.setTimeout(() => reject(new Error('timeout')), loadTimeout))]);
        if (!active) return;
        const { signing, running, queued } = next.counts;
        interval.current = signing || running || queued ? 30_000 : 60_000;
        setBoard(next); setNow(Date.now()); setFailed(false);
      },
      onError: (cause) => {
        // ログインが切れたら、前の人の依頼を残さない。
        if (cause instanceof ApiError && cause.status === 401) setBoard(null);
        setFailed(true);
      },
    });
    return () => { active = false; controller.stop(); };
  }, [revision]);

  function toggle(lane: Lane) {
    const value = !collapsed[lane];
    setFolds({ ...folds, [place]: { ...collapsed, [lane]: value } });
    try { localStorage.setItem(storageKey(lane, home), String(value)); } catch { /* 保存できなくても画面ではたためる。 */ }
  }
  async function sign(id: string) {
    setBusy(true); setSignError('');
    try {
      if (signing.canSign) await signOnDesktop(id);
      else if (signing.phoneSign === 'ready') androidSigning()?.openSign(id);
    } catch (cause) {
      setSignError(cause instanceof Error ? cause.message : '署名の画面を開けませんでした。');
      refresh();
    } finally { setBusy(false); }
  }
  return <RequestLanesView {...signing} board={board} home={home} now={now} failed={failed} signError={signError} busy={busy}
    collapsed={collapsed} expanded={expanded} onToggle={toggle} onMore={(lane) => setExpanded({ ...expanded, [lane]: !expanded[lane] })}
    onOpen={visit} onSign={sign} onRetry={refresh} />;
}
