import type { ClaudeRequest } from '../../shared/claude-requests';
import { unknownWriter, type SigningDraft } from '../../shared/request-signing';
import { anyMachineLabel, isLegacyReply } from '../../shared/claude-requests';
import { legacyReplyText } from '../claude-service';

/** モデルの欄ができる前の依頼への返事を署名するときのモデル（端末も受け取り役も、モデルの無い依頼は断る）。署名の画面に出る。 */
export const legacyRequestModel = 'opus';

export function signingDraft(r: ClaudeRequest, machineName: string, goalTitle: string,
  team: SigningDraft['team']): SigningDraft {
  // 返事の宛先は、依頼が動いたパソコン（「どれでも」の依頼でも、claim で決まった物）。受け取り役は返事の any を断る（docs §2・§4）。
  const anyRequest = r.pending_text === null && r.target === 'any';
  const base = {
    request_id: r.id, account_id: r.user_id,
    target: anyRequest ? 'any' : r.machine_id, machine_name: anyRequest ? anyMachineLabel : machineName,
    goal_id: r.goal_id, goal_title: goalTitle, team, check_command: r.check_command, model: r.model, effort: r.effort,
    request_text: r.text, created_at: r.created_at,
  };
  if (isLegacyReply(r)) {
    // 元の依頼に署名が無い返事は、元の依頼とまとめて 1 件の新しい依頼にする（legacyReplyText）。元の依頼も返事も中に入るので、
    // どちらかを AI などが書いていれば、その人と口を出す（端末が「AI が書いた」と注意を出す）。返事の口の記録が無い物は本人の文にしない。
    // 両方が本人でも auto（端末は「自動で作りました。中身を確かめて」と出す）。まとめた文はサーバーが作った物で、
    // 0022 より前の依頼の「本人」は名前から戻しただけ（「本人」という名前の鍵かもしれない）なので、注意なしにはしない。
    const author = r.pending_via !== 'app' ? { name: r.pending_by ?? unknownWriter, via: r.pending_via ?? 'ai' as const }
      : { name: r.requested_by, via: r.requested_via === 'app' ? 'auto' as const : r.requested_via };
    return { ...base, kind: 'request', text: legacyReplyText(r), model: r.model ?? legacyRequestModel, request_payload: null,
      requested_by: author.name, written_by: author.name, written_via: author.via };
  }
  const reply = r.pending_text !== null;
  return {
    ...base, kind: reply ? 'reply' : 'request', requested_by: r.requested_by, text: r.pending_text ?? r.text,
    // 返事だけ: 署名済みの元の依頼の文字列そのもの。端末はここから元の依頼文を出し、その SHA-256 を返事に入れる（docs §2）。
    request_payload: !reply ? null : (JSON.parse(r.signed_request!) as { payload: string }).payload,
    // 署名する文を書いた人と口。返事は依頼した人でなく返事を書いた人（本人の依頼に AI が返事を書いたとき、本人の文と出さない）。
    written_by: reply ? r.pending_by ?? unknownWriter : r.requested_by,
    written_via: reply ? r.pending_via ?? 'unknown' : r.requested_via,
  };
}

export const offerCutoff = (now: string) => new Date(Date.parse(now) - 86400000).toISOString();
