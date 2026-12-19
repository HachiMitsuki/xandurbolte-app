import type { ClaudeRequest } from '../../shared/claude-requests';
import { unknownWriter, type SigningDraft } from '../../shared/request-signing';
import { anyMachineLabel } from '../../shared/claude-requests';

export function signingDraft(r: ClaudeRequest, machineName: string, goalTitle: string,
  team: SigningDraft['team']): SigningDraft {
  // 返事の宛先は、依頼が動いたパソコン（「どれでも」の依頼でも、claim で決まった物）。受け取り役は返事の any を断る（docs §2・§4）。
  const reply = r.pending_text !== null;
  const anyRequest = !reply && r.target === 'any';
  return {
    request_id: r.id, kind: reply ? 'reply' : 'request', account_id: r.user_id,
    target: anyRequest ? 'any' : r.machine_id, machine_name: anyRequest ? anyMachineLabel : machineName,
    goal_id: r.goal_id, goal_title: goalTitle, team, requested_by: r.requested_by, text: r.pending_text ?? r.text,
    check_command: r.check_command, model: r.model, effort: r.effort, request_text: r.text, created_at: r.created_at,
    // 返事だけ: 署名済みの元の依頼の文字列そのもの。端末はここから元の依頼文を出し、その SHA-256 を返事に入れる（docs §2）。
    request_payload: !reply || r.signed_request === null ? null : (JSON.parse(r.signed_request) as { payload: string }).payload,
    // 署名する文を書いた人と口。返事は依頼した人でなく返事を書いた人（本人の依頼に AI が返事を書いたとき、本人の文と出さない）。
    written_by: reply ? r.pending_by ?? unknownWriter : r.requested_by,
    written_via: reply ? r.pending_via ?? 'unknown' : r.requested_via,
  };
}

export const offerCutoff = (now: string) => new Date(Date.parse(now) - 86400000).toISOString();
