import type { RequestEvent, RequestEventPage } from '../../shared/claude-requests';

/**
 * 知らせ箱で、たどった知らせ（limit + 1 件まで・見えるかの印つき）から返す形を作る。D1 版とメモリー版で同じ決まりにする。
 * newest は「新しい側から」たどったとき。返す知らせはいつも古い順。
 * 見えなくなった知らせ（グループを抜けたなど）は返さないが、たどった番号には数える（last_seq まで既読にすれば次から出ない）。
 */
export function requestEventPage(rows: (RequestEvent & { visible: boolean })[], newest: boolean, limit: number): RequestEventPage {
  const walked = [...rows].sort((a, b) => newest ? b.seq - a.seq : a.seq - b.seq);
  const window = walked.slice(0, limit);
  const events = window.filter((row) => row.visible).sort((a, b) => a.seq - b.seq)
    .map(({ visible: _visible, ...event }) => event);
  return { events, last_seq: window.length ? Math.max(...window.map((row) => row.seq)) : null, has_more: walked.length > limit };
}
