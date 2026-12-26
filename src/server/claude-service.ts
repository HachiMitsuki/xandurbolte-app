import { machineLimitMessage, requestLimitMessage } from './access';
import prompt from '../shared/request-prompt.json';
import type { PublicUser } from '../shared/auth';
import { anyMachineLabel, checkCommandProblem, checkOutputMax, isLegacyReply, isSessionId, requestEffortGuide, requestEfforts, requestEventSummaryLines, requestEventSummaryMax, requestLeaseMinutes, requestModelGuide, requestModelLabels, requestModels, type CheckResult, type ClaudeRequest, type FinishRequest, type Machine, type RequestAuthor, type RequestEffort, type RequestModel } from '../shared/claude-requests';
import type { GoalComment } from '../shared/goals';
import { unknownWriter } from '../shared/request-signing';
import type { Stores } from './stores/types';
import { isObject, validText } from './goal-validation';
import { hashApiKey } from './keys';
import { canWrite, findGoalAccess, viewerOnlyMessage } from './goal-access';

export class RequestFailure extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 429) { super(message); }
}
/** パソコンの鍵。`xbm_`＋乱数32バイトのbase64url（43字）。 */
export function newMachineSecret(): string {
  return 'xbm_' + btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export async function registerMachine(stores: Stores, userId: string, name: string, now: string, createdByKeyId: string | null = null, limit = 0) {
  const secret = newMachineSecret();
  const machine: Machine = { id: crypto.randomUUID(), name: name.trim(), created_at: now, last_seen_at: null, paused: 0, revoked_at: null,
    running_count: 0, capacity: 1, box: 0, vouch: 0 };
  const created = await stores.machines.create({ ...machine, user_id: userId, key_hash: await hashApiKey(secret), created_by_key_id: createdByKeyId }, limit);
  if (!created && limit > 0 && (await stores.machines.listActive(userId)).length >= limit) {
    throw new RequestFailure(machineLimitMessage(limit), 403);
  }
  if (!created) throw new RequestFailure('この名前は使われています。別の名前を付けてください。', 400);
  return { machine, secret };
}
const missing = () => new RequestFailure('ゴール・パソコン・依頼が見つかりません。', 404);
export const defaultRequestText = prompt.default_request_text;
export const stopLine = prompt.stop_line;
export const dataNotOrdersLine = prompt.data_not_orders_line;
export const requestInstructions = prompt.request_instructions;
export const goalCondition = prompt.goal_condition;
export const checkPromptLine = (command: string) => prompt.check_line_before + command + prompt.check_line_after;
// AI が model を入れずに依頼しようとしたときに返す文。依頼は入れず、決めてもう一度入れてもらう。
export const requestModelMissingMessage = `依頼は入れていません。頼む内容から、進める Claude のモデルを model に ${requestModels.join('・')} のどれかで決めて、もう一度入れてください。目安: ${requestModelGuide}。`;
// 画面から model なしで送られたとき（古い画面のままのときなど）の文。
export const requestModelRequiredMessage = `進めるモデル（${requestModels.map((model) => requestModelLabels[model]).join('・')}）を選んでください。目安: ${requestModelGuide}。`;
// effort は決めなくてもよい。入っていて決まった値でないときだけ返す文（依頼は入れない）。
export const requestEffortInvalidMessage = `effort は ${requestEfforts.join('・')} のどれかにしてください（決めないときは入れない）。目安: ${requestEffortGuide}。`;
export const requestBoxInvalidMessage = 'box（箱の中で動かすか）は true か false にしてください。';
const goalConditionLimit = prompt.prompt_limit;
/** 続ける会話の ID が無い返事を、新しい会話の依頼文に添えるときの見出し（buildRequestPrompt）。 */
export const replyWithoutSessionLine = prompt.reply_without_session_line;
/**
 * 依頼文の頭の 1 行に入れる名前（ゴール名・グループ名・頼んだ人・パソコン名）から、改行と制御文字を除く（2026-12-19・ゴール 6d2bebe2）。
 * グループのゴール名は書ける人以上のメンバーが付けられるので、改行と偽の「頼まれたこと:」を入れられると、別の人が出した依頼の文に混ざるため。
 * 見えない書式の文字（ゼロ幅・向きの上書きなど Cf）は消し、改行・タブなどの制御文字（Cc・Zl・Zp）は続けて 1 つの空白にする。保存した名前は変えない。
 */
export function promptField(text: string): string {
  // 対になっていないサロゲート（Cs）も消す（受け取り役の JSON の読み取りで失敗しうるため）。ZWJ（Cf）が消えるので、つないだ絵文字は分かれて見える。
  return text.replace(/[\p{Cf}\p{Cs}]/gu, '').replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();
}
/** グループのゴールなら、依頼文に「グループ『名前』のゴール」と分かる1行を足す（グループの道具に渡せるようIDも書く）。 */
export const teamPromptLine = (team: { id: string; name: string }) =>
  prompt.team_line_before + promptField(team.name) + prompt.team_line_middle + team.id + prompt.team_line_after;
/**
 * 箱の依頼の文。道具・作業用フォルダ・判断シートの決まり文句は箱の中では当てはまらないので付けない
 * （箱で何ができるかは、受け取り役が自分の言葉で前に付ける。サーバーの文に頼ると、乗っ取られたときに書き換えられるため）。
 */
export function buildBoxPrompt(request: ClaudeRequest, goalTitle: string): string {
  if (request.pending_text !== null && isSessionId(request.claude_session_id)) return prompt.reply_prefix + request.pending_text;
  const { labels } = prompt;
  return labels.requested_by + promptField(request.requested_by) + '\n' + labels.goal_title + promptField(goalTitle) + '\n' + labels.text + request.text
    + (request.pending_text === null ? '' : `\n\n${prompt.reply_without_session_line}${request.pending_text}`);
}
export function buildRequestPrompt(request: ClaudeRequest, machineName: string, goalTitle: string, team: { id: string; name: string } | null = null): string {
  // 返事は、続ける会話の ID（UUID の形）があるときだけ返事の短い文にする。無いとき（決まりより前に入った形の違う ID。claim は
  // 受け取り役に渡さない）は受け取り役が新しい会話で始めるので、新しい依頼と同じ頭と決まり文句に、元の依頼と返事を並べる。
  const isReply = request.pending_text !== null && isSessionId(request.claude_session_id);
  // アプリの中で動かすときは受付役がモデルも effort も選べないので、送信を押す人がこの行を見てアプリで合わせる。
  const { labels } = prompt;
  const effort = request.effort ? prompt.effort_before + request.effort + prompt.effort_after : '';
  const modelLine = request.model ? labels.model + requestModelLabels[request.model] + effort + '\n' : '';
  const prefix = isReply ? prompt.reply_prefix
    : labels.requested_by + promptField(request.requested_by) + '\n' + labels.machine_name + promptField(machineName) + '\n'
      + modelLine + labels.goal_title + promptField(goalTitle) + '\n' + labels.goal_id + request.goal_id + '\n'
      + (team ? teamPromptLine(team) : '') + (request.check_command ? checkPromptLine(request.check_command) : '') + labels.text;
  const suffix = isReply ? `\n\n${goalCondition}` : `\n\n${requestInstructions}\n\n${goalCondition}`;
  let text = isReply ? request.pending_text! : request.pending_text === null ? (request.text || defaultRequestText)
    : `${request.text || defaultRequestText}\n\n${replyWithoutSessionLine}${request.pending_text || prompt.empty_reply_text}`;
  const textLimit = goalConditionLimit - prefix.length - suffix.length;
  if (text.length > textLimit) {
    const truncationMarker = prompt.truncation_before + request.id + prompt.truncation_after;
    const remaining = textLimit - truncationMarker.length;
    if (remaining < 0) throw new RangeError('Fixed goal condition fields exceed the length limit.');
    let shortened = '';
    for (const character of text) {
      if (shortened.length + character.length > remaining) break;
      shortened += character;
    }
    text = shortened + truncationMarker;
  }
  return prompt.goal_command + prefix + text + suffix;
}
/** 依頼文・返事の上限（字の数。画面・MCP・表・署名する端末・受け取り役で同じ）。 */
const requestTextMax = 4000;
/**
 * 署名の無い元の依頼への返事（isLegacyReply）を署名するときの依頼文。返事の署名は元の依頼の署名に結ぶので、元の依頼に署名が
 * 無いと結べない。そこで元の依頼と返事を 1 件の新しい依頼の文にまとめ、本人が全文を見て署名する（docs/request-signing.md §2）。
 * 受け取り役は 4000 字を超えた依頼文を後ろから切るので、今回やることの返事を先に置く。長いときに切るのも元の依頼の方だけ
 * （返事だけで超えるときは切らずに長いまま返す。replyClaudeRequest が先に断る）。
 */
export function legacyReplyText(request: Pick<ClaudeRequest, 'id' | 'text' | 'requested_by' | 'requested_via' | 'pending_text' | 'pending_by' | 'pending_via'>): string {
  // 鍵の名前は「本人」とも付けられるので、本人がアプリの画面で書いた物でなければ口も書く（口の記録が無い物は名前がそう言う）。
  const writer = (name: string | null, via: ClaudeRequest['pending_via']) =>
    promptField(name ?? unknownWriter) + (via === 'ai' ? '・AI の鍵' : via === 'auto' ? '・自動' : '');
  const head = `前の依頼への返事です（返事を書いた人: ${writer(request.pending_by, request.pending_via)}）。\n\n${request.pending_text || prompt.empty_reply_text}\n\n`
    + `（前の会話は続けられないので、新しい会話で始めます。前の結果は、このゴールの list_claude_requests の依頼 ID ${request.id} にあります。元の依頼〈頼んだ人: ${writer(request.requested_by, request.requested_via)}〉:）\n`;
  const marker = [...(prompt.truncation_before + request.id + prompt.truncation_after)];
  const original = [...(request.text || defaultRequestText)], room = requestTextMax - [...head].length;
  // 切った印より短い元の依頼は切らない（切ると長くなるため）。
  const kept = original.length <= Math.max(room, marker.length) ? original : [...original.slice(0, Math.max(0, room - marker.length)), ...marker];
  return head + kept.join('');
}
export function commentText(text: string): string {
  const trimmed = text.trim();
  const suffix = '…（続きは依頼の欄）';
  return [...trimmed].length > 4000 ? [...trimmed].slice(0, 4000 - [...suffix].length).join('') + suffix : trimmed;
}
export function requestComment(user: PublicUser, goalId: string, text: string, now: string, source: string | null): GoalComment {
  return { id: crypto.randomUUID(), goal_id: goalId, user_id: user.id, email: user.email,
    text: commentText(text), created_at: now, deleted_at: null, ai_name: source };
}
export async function findRequest(stores: Stores, userId: string, id: string) {
  const request = await stores.claudeRequests.findVisible(userId, id);
  if (!request) throw missing();
  return request;
}
const boxNotAccepted = '箱（署名なし）の依頼を受け付けているパソコンではありません。受け付けるには、そのパソコンで本人が受け取り役に --signature-mode box を打ちます。箱を使わない依頼としてなら出せます。';
async function usableMachine(stores: Stores, userId: string, id: string, box = false) {
  const machine = await stores.machines.find(userId, id);
  if (!machine) throw missing();
  if (machine.revoked_at !== null || machine.paused) throw new RequestFailure('このパソコンは止めているか、外されています。', 400);
  if (box && machine.box !== 1) throw new RequestFailure(boxNotAccepted, 400);
  return machine;
}
/** 「どれでも」の依頼の仮の行き先。止めていないパソコンのうち、最後に見に来たのが新しい物（無ければ足した順の最初）。 */
async function provisionalMachine(stores: Stores, userId: string, box: boolean) {
  const usable = (await stores.machines.listActive(userId)).filter((m) => !m.paused)
    .sort((a, b) => (b.last_seen_at ?? '').localeCompare(a.last_seen_at ?? ''));
  if (!usable[0]) throw new RequestFailure('動かせるパソコンがありません。パソコンを足すか、止めているパソコンを再開してください。', 400);
  const machine = box ? usable.find((m) => m.box === 1) : usable[0];
  if (!machine) throw new RequestFailure(boxNotAccepted, 400);
  return machine;
}
/** 知らせ箱の stale の文（before + パソコン名 + after）。300 字に収まる。 */
export const staleEventText = {
  before: 'パソコン「',
  after: `」から ${requestLeaseMinutes} 分以上知らせがありません（止まった・眠っている・落ちたかもしれません）。自動で回し直してはいません。パソコンを確かめ、回し直すなら新しい依頼として出してください。`,
};
export async function checkRequestLimit(stores: Stores, userId: string, now: string, limit = 0) {
  if (!limit) return;
  const since = new Date(Date.parse(now) - 3600000).toISOString();
  if (await stores.claudeRequests.countCreatedSince(userId, since) >= limit) throw new RequestFailure(requestLimitMessage(limit), 429);
  return { since, limit };
}

// 依頼できるのは、自分の個人のゴールと、書ける人以上のグループのゴール。使えるのは自分のパソコンだけ。
// 依頼と結果は頼んだ本人にだけ見える（依頼のコメントはゴールのコメントなので、グループならメンバー全員に見える）。
// scope は窓口の範囲。null は個人のゴールだけ（/api/goals/:id/…）、文字列はそのグループのゴールだけ、省略は両方（MCP）。
// machineId が null なら「どのパソコンでもよい」（空いたパソコンが取る）。行き先の欄には、今使えるパソコンの 1 つを仮に入れる。
// checkCommand は完成の確かめコマンド（段 4・無ければ null）。決まりに合わなければ依頼を入れない。
// box は箱の依頼（requestBoxGuide）。署名を求める設定でも署名待ちにしない。
// by は頼んだ人の名前と口（画面は appAuthor・MCP は鍵の名前と ai・つながりのテストは auto）。口は署名の画面で AI の文かを出すのに使う。
export async function createClaudeRequest(stores: Stores, user: PublicUser, goalId: string, machineId: string | null, text: string, model: RequestModel, by: RequestAuthor, now: string, source: string | null, scope?: string | null, effort: RequestEffort | null = null, checkCommand: string | null = null, box = false, quota?: { since: string; limit: number }) {
  const requestedBy = by.name;
  const check = checkCommand === null ? null : checkCommand.trim();
  const problem = check === null ? null : checkCommandProblem(check);
  if (problem) throw new RequestFailure(problem, 400);
  // 確かめコマンドは箱の外で動くので、箱の依頼には付けられない（受け取り役も断る）。
  if (box && check !== null) throw new RequestFailure('箱の依頼には確かめコマンドを付けられません（箱の外で動くため）。', 400);
  if (box && text.trim() === '') throw new RequestFailure('箱の依頼は、頼む内容を書いてください（箱の中からはゴールの本文を読めません）。', 400);
  const access = await findGoalAccess(stores, user.id, goalId);
  if (!access || (scope === null && access.kind !== 'personal')
    || (typeof scope === 'string' && (access.kind !== 'team' || access.membership.team_id !== scope))) throw missing();
  if (!canWrite(access)) throw new RequestFailure(viewerOnlyMessage, 403);
  const machine = machineId === null ? await provisionalMachine(stores, user.id, box) : await usableMachine(stores, user.id, machineId, box);
  const target = machineId === null ? 'any' : 'machine';
  const request: ClaudeRequest = { id: crypto.randomUUID(), user_id: user.id, goal_id: goalId, machine_id: machine.id, target, lease_until: null, stale_notified_at: null,
    text, model, effort, requested_by: requestedBy, requested_via: by.via, status: 'queued', signed_request: null, signed_reply: null,
    pending_text: null, pending_by: null, pending_via: null, claude_session_id: null, result: null, error: null,
    created_at: now, updated_at: now, started_at: null, finished_at: null, check_command: check, check_status: null, check_output: null, check_attempts: 0, box: box ? 1 : 0 };
  // 確かめコマンドは Claude の安全の決まりを通らずにパソコンで動くので、依頼のコメントに全文を出す（あとで見える）。
  const comment = requestComment(user, goalId, `依頼（${requestedBy} → ${target === 'any' ? anyMachineLabel : machine.name}・${requestModelLabels[model]}${effort ? `・effort ${effort}` : ''}${box ? '・箱' : ''}${check ? `・確かめ: ${check}` : ''}）: ${text || defaultRequestText}`, now, source);
  if (!await stores.claudeRequests.create(request, comment, quota)) {
    if (quota) await checkRequestLimit(stores, user.id, now, quota.limit);
    throw new RequestFailure('依頼を作れませんでした。ゴールとパソコンを確認してください。', 400);
  }
  return findRequest(stores, user.id, request.id);
}
export async function closeClaudeRequest(stores: Stores, user: PublicUser, id: string, now: string) {
  const request = await findRequest(stores, user.id, id);
  const comment = requestComment(user, request.goal_id, '本人が済みにしました（アプリなど別の所で答えた）', now, null);
  if (!await stores.claudeRequests.close(user.id, id, comment)) {
    const access = await findGoalAccess(stores, user.id, request.goal_id);
    if (access && !canWrite(access)) throw new RequestFailure(viewerOnlyMessage, 403);
    throw new RequestFailure('返事待ちの依頼だけ済みにできます。', 400);
  }
}
export async function replyClaudeRequest(stores: Stores, user: PublicUser, id: string, text: string, by: RequestAuthor, now: string, source: string | null) {
  const request = await findRequest(stores, user.id, id);
  await usableMachine(stores, user.id, request.machine_id, request.box === 1);
  const next = { ...request, pending_text: text, pending_by: by.name, pending_via: by.via };
  // 元の依頼に署名が無い返事は、元の依頼とまとめて署名する。端末と受け取り役の上限に入らない長さは、書き込む前に断る。
  const over = isLegacyReply(next) && request.box === 0 ? [...legacyReplyText(next)].length - requestTextMax : 0;
  if (over > 0 && await stores.signing.required(user.id)) {
    throw new RequestFailure(`この依頼は署名の無い古い依頼なので、返事は元の依頼とまとめて署名します。返事が長すぎるので、${over} 文字以上短くするか、新しい依頼として出してください。`, 400);
  }
  const comment = requestComment(user, request.goal_id, `返事（${by.name}）: ${text}`, now, source);
  if (!await stores.claudeRequests.reply(user.id, id, text, by, comment)) {
    // 保管庫の条件付きの書き込みが書ける人以上を確かめる。断られたときだけ、見るだけの人になったせいかを調べて文を分ける。
    const access = await findGoalAccess(stores, user.id, request.goal_id);
    if (access && !canWrite(access)) throw new RequestFailure(viewerOnlyMessage, 403);
    throw new RequestFailure('返事待ちか、終わった依頼に返事を送ってください。', 400);
  }
  return findRequest(stores, user.id, id);
}
/**
 * 知らせ箱に入れる「結果の最初の数行」。空の行を飛ばした最初の 3 行を、合わせて 300 字（絵文字も 1 字）までにする。
 * 失敗のときは失敗の文を先に使う（結果は途中までの出力のことがあるため）。どちらも空なら、結果のコメントと同じ決まった文。
 */
export function requestEventSummary(data: FinishRequest, checkCommand: string | null = null): string {
  const result = data.result.trim(), error = data.error?.trim() ?? '';
  // 確かめが通らなかったときは、コマンドと出力の最後を先に出す（何が落ちたかが知らせだけで分かるように）。
  const checkFailed = data.check?.status === 'failed'
    ? `確かめ（${checkCommand ?? '確かめコマンド'}）が ${data.check.attempts} 回とも通りませんでした。出力の最後: ${data.check.output.trim().split(/\r?\n/).filter((line) => line.trim() !== '').slice(-2).join(' / ') || '（なし）'}`
    : '';
  const source = checkFailed || (data.status === 'failed' ? error || result : result || error)
    || (data.status === 'failed' ? '実行に失敗しました。' : '実行が終わりました。');
  const lines = source.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '').slice(0, requestEventSummaryLines);
  const chars = [...lines.join('\n')];
  return chars.length > requestEventSummaryMax ? chars.slice(0, requestEventSummaryMax - 1).join('') + '…' : chars.join('');
}
/** 結果のコメントの先頭に付ける確かめの 1 行（落ちたときは出力の最後も付ける）。確かめが無ければ空。 */
export function checkCommentText(check: CheckResult | null, command: string | null): string {
  if (!check) return '';
  const name = command ? `確かめ（${command}）` : '確かめ';
  if (check.status === 'passed') return `${name}: 合格${check.attempts > 1 ? `（落ちたので直させて ${check.attempts} 回目で合格）` : ''}\n\n`;
  return `${name}: ${check.attempts} 回とも不合格。出力の最後:\n${check.output.trim() || '（なし）'}\n\n`;
}
function readCheck(value: unknown): CheckResult | null | undefined {
  if (value === undefined || value === null) return null;
  if (!isObject(value) || Object.keys(value).some((k) => !['status', 'output', 'attempts'].includes(k))
    || !['passed', 'failed'].includes(value.status as string) || !validText(value.output, 0, checkOutputMax)
    || !Number.isSafeInteger(value.attempts) || (value.attempts as number) < 1 || (value.attempts as number) > 9) return undefined;
  return { status: value.status as CheckResult['status'], output: value.output as string, attempts: value.attempts as number };
}
export function readFinish(value: unknown): FinishRequest | null {
  if (!isObject(value) || Object.keys(value).some((k) => !['status', 'result', 'claude_session_id', 'error', 'check'].includes(k))
    || !['done', 'waiting', 'failed'].includes(value.status as string) || !validText(value.result, 0, 20000)
    || (value.error !== undefined && value.error !== null && !validText(value.error, 0, 4000))
    // 会話の ID は UUID の形だけ（受け取り役が次の返事で --resume の後ろに置くため）。
    || (value.claude_session_id !== undefined && value.claude_session_id !== null && !isSessionId(value.claude_session_id))) return null;
  const status = value.status as FinishRequest['status'];
  const session = value.claude_session_id as string | null | undefined ?? null;
  if (status !== 'failed' && !session) return null;
  // 確かめが落ちたのに「終わった」は受け取らない（受け取り役は落ちたら failed で返す）。
  const check = readCheck(value.check);
  if (check === undefined || (check?.status === 'failed' && status !== 'failed')) return null;
  const waiting = value.result.trimEnd().split(/\r?\n/).at(-1)?.trim() === '【返事待ち】';
  return { status: status === 'done' && waiting ? 'waiting' : status, result: value.result,
    claude_session_id: session, error: value.error as string | null | undefined ?? null, check };
}
