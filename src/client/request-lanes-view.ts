import type { OpenRequestBoard, OpenRequestItem } from '../shared/claude-requests';

export const laneNames = { signing: '署名待ち', waiting: '返事待ち', running: '進行中' };
export type Lane = keyof typeof laneNames;
export type LaneFlags = Partial<Record<Lane, boolean>>;
// 覚えた値が無い・壊れているときは、その画面のふだんの形（fallback）にする。
export const collapsedValue = (value: string | null, fallback: boolean) => value === 'true' || (value !== 'false' && fallback);

/** 最初に出す件数。署名待ちは、今日のToDo のほかの画面では新しい 1 件だけにする（開いた画面の中身を隠さないように）。 */
export const laneFirst = (lane: Lane, home: boolean) => lane === 'signing' && !home ? 1 : 3;

export function laneHeading({ counts }: OpenRequestBoard, lane: Lane) {
  const queued = lane === 'running' && counts.queued ? '順番待ち ' + counts.queued + ' 件' : '';
  return [counts[lane] ? laneNames[lane] + ' ' + counts[lane] + ' 件' : '', queued].filter(Boolean).join('　');
}

export function laneRows(board: OpenRequestBoard, lane: Lane, expanded: boolean, first: number) {
  const rows = board.requests.filter((r) => r.status === lane);
  const queued = lane === 'running' ? board.counts.queued : 0;
  if (queued) rows.push(...board.requests.filter((r) => r.status === 'queued'));
  return { rows: expanded ? rows : rows.slice(0, first), more: Math.max(0, rows.length - first),
    limited: board.counts[lane] + queued > rows.length };
}

export function requestTime({ status, since }: Pick<OpenRequestItem, 'status' | 'since'>, now: number) {
  const minutes = Math.max(0, Math.floor((now - Date.parse(since)) / 60_000));
  const running = status === 'running';
  if (!minutes) return running ? '1 分未満' : 'たった今';
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  const duration = hours >= 24 ? Math.floor(hours / 24) + ' 日'
    : hours ? hours + ' 時間' + (rest ? ' ' + rest + ' 分' : '') : minutes + ' 分';
  return duration + (running ? '経過' : '前から');
}
