import { anyMachineLabel, type ClaudeRequest, type OpenRequestItem } from '../shared/claude-requests';
import { signingDraft } from './stores/signing';

const summaryLines = 3, summaryMax = 200;

/** 枠に出す文の一部。署名待ちは文の頭で、続きがあれば必ず「…」を付ける（全文だと思わせない）。返事待ちは最後の質問だけ。 */
export function openRequestSummary(status: OpenRequestItem['status'], source: string | null) {
  if (!source || (status !== 'signing' && status !== 'waiting')) return '';
  const lines = source.trim().split(/\r?\n/).map((line) => line.trim());
  if (status === 'waiting') {
    // 返事待ちの結果は、最後の行が「【返事待ち】」で、その手前の段落が質問（受け取り役の決まり）。
    if (lines.at(-1) === '【返事待ち】') lines.pop();
    while (lines.at(-1) === '') lines.pop();
  }
  const filled = lines.filter(Boolean);
  const text = (status === 'signing' ? filled.slice(0, summaryLines) : lines.slice(lines.lastIndexOf('') + 1)).join('\n');
  const chars = [...text];
  const more = status === 'signing' && filled.length > summaryLines;
  return more || chars.length > summaryMax ? chars.slice(0, summaryMax - 1).join('') + '…' : text;
}

/** machine_name は、依頼が結び付いているパソコンの名前（「どれでも」かどうかは boardItem が見る）。 */
export type BoardRow = ClaudeRequest & Pick<OpenRequestItem, 'goal_title' | 'team_id' | 'machine_name'>;

// 明示した欄だけを画面へ返す。署名の封筒や全文は含めない。
export function boardItem(r: BoardRow, status: OpenRequestItem['status']): OpenRequestItem {
  // 署名待ちは、署名の画面に出る下書きと同じ物から作る（書いた人・宛先・文が、署名の画面と食い違わないように。
  // 署名の無い古い依頼への返事は、元の依頼とまとめた 1 件の依頼になる）。
  const draft = status === 'signing' ? signingDraft(r, r.machine_name, r.goal_title, null) : null;
  return { id: r.id, goal_id: r.goal_id, goal_title: r.goal_title, team_id: r.team_id, status, stale_notified_at: r.stale_notified_at,
    machine_name: draft?.machine_name ?? (r.target === 'any' ? anyMachineLabel : r.machine_name),
    is_reply: draft ? draft.kind === 'reply' : r.pending_text !== null,
    written_by: draft?.written_by ?? null, written_via: draft?.written_via ?? null,
    since: status === 'running' ? r.started_at ?? r.updated_at : r.updated_at,
    summary: openRequestSummary(status, draft ? draft.text : r.result) };
}