import { localDate } from './today-view';

export function keyScopeLabel(canRequest: 0 | 1): string {
  return canRequest ? '依頼も出せる' : '読み書きだけ';
}

export function keyNotice(canRequest: 0 | 1): string {
  return canRequest ? '鍵を持つ AI は、あなたのゴールを読み書きでき、つないだパソコンに依頼も出せます。'
    : '鍵を持つ AI は、あなたのゴールを読み書きできます。';
}

export function keyExpiryLabel(value: string | null, now = new Date()): string {
  if (value === null) return '期限なし';
  const expiry = new Date(value);
  return expiry <= now ? '期限切れ' : expiry.toLocaleDateString('ja-JP');
}

export function lastUsedLabel(value: string | null, now = new Date()): string {
  if (value === null) return 'まだ使っていません';
  const minutes = Math.max(0, Math.floor((now.getTime() - Date.parse(value)) / 60_000));
  if (minutes < 1) return 'たった今';
  if (minutes < 60) return `${minutes} 分前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 時間前`;
  return `${Math.floor(minutes / 1440)} 日前`;
}

export function aiTimeLabel(value: string, now = new Date()): string {
  const date = new Date(value);
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  return localDate(date) === localDate(now) ? time : `${localDate(date)} ${time}`;
}

/** Claude Code に打つ 1 行。鍵入りなので画面に出すだけで、どこにも保存しない。 */
export const mcpAddCommand = (origin: string, secret: string) =>
  `claude mcp add --scope user --transport http xandurbolte ${origin}/mcp --header "Authorization: Bearer ${secret}"`;
