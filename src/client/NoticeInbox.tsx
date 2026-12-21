import { useEffect, useRef, useState } from 'react';
import { requestEventKindLabels } from '../shared/claude-requests';
import { RequestStatusBadge } from './StatusBadge';
import type { PushInbox } from '../shared/push';
import { pushApi } from './api';
import { isPageHidden, startPolling } from './polling';
import { openRequest } from './useAndroidPush';

export function NoticeInbox() {
  const [{ events, more }, setInbox] = useState<PushInbox>({ events: [], more: false });
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const version = useRef(0);

  useEffect(() => {
    const controller = startPolling({
      interval: () => 60_000,
      paused: () => false,
      load: async () => {
        const current = ++version.current;
        const inbox = await pushApi.inbox();
        if (current === version.current) {
          setInbox(inbox);
          setError('');
        }
      },
      onError: () => setError('知らせを読み込めませんでした。'),
    });
    const refresh = () => setRevision((value) => value + 1);
    window.addEventListener('notice-inbox-changed', refresh);
    return () => {
      version.current++;
      controller.stop();
      window.removeEventListener('notice-inbox-changed', refresh);
    };
  }, [revision]);

  async function mark(seqs: number[]) {
    setBusy(true);
    setError('');
    try {
      await pushApi.seen({ seqs });
      version.current++;
      if (more && !isPageHidden()) setRevision((value) => value + 1);
      setInbox((prev) => ({ ...prev, events: prev.events.filter((row) => !seqs.includes(row.seq)) }));
    } catch { setError('「見た」を保存できませんでした。もう一度お試しください。'); }
    finally { setBusy(false); }
  }

  if (!events.length) return null;
  return <aside className="notice-inbox" aria-label="見ていない知らせ">
    <div className="notice-actions">
      <button className="goal-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        見ていない知らせ <span className="turn-tag">{events.length} 件{more && '以上'}</span> {expanded ? '▴' : '▾'}
      </button>
      {expanded && <button className="goal-button" disabled={busy} onClick={() => void mark(events.map((row) => row.seq))}>すべて見た</button>}
    </div>
    {error && <p className="error-message" role="alert">{error}</p>}
    {expanded && <>
      {more && <p>このほかにも知らせがあります。「すべて見た」は表示中の分だけに付きます。</p>}
      <ul>{events.map((row) => <li key={row.seq}>
        <strong>{requestEventKindLabels[row.kind]} · {row.goal_title}</strong>
        <div>{row.machine_name} · <time dateTime={row.created_at}>{new Date(row.created_at).toLocaleString('ja-JP')}</time></div>
        <span className="notice-status">
          今の状態　{row.request_status ? <RequestStatusBadge request={{ status: row.request_status, stale_notified_at: null }} /> : '不明'}
        </span>
        {row.summary && <p>{row.summary}</p>}
        <div className="notice-actions">
          <button className="goal-button" disabled={busy} onClick={() => {
            setExpanded(false);
            openRequest({ goal_id: row.goal_id, team_id: row.team_id ?? '', request_id: row.request_id, seq: String(row.seq) });
            void mark([row.seq]);
          }}>開く</button>
          <button className="goal-button" disabled={busy} onClick={() => void mark([row.seq])}>見た</button>
        </div>
      </li>)}</ul>
    </>}
  </aside>;
}
