import type { PublicUser } from '../shared/auth';
import { anyMachineLabel, checkCommandProblem, checkOutputMax, requestEffortGuide, requestEfforts, requestEventSummaryLines, requestEventSummaryMax, requestLeaseMinutes, requestModelGuide, requestModelLabels, requestModels, type CheckResult, type ClaudeRequest, type FinishRequest, type Machine, type RequestEffort, type RequestModel } from '../shared/claude-requests';
import type { GoalComment } from '../shared/goals';
import type { Stores } from './stores/types';
import { isObject, validText } from './goal-validation';
import { hashApiKey } from './keys';
import { canWrite, findGoalAccess, viewerOnlyMessage } from './goal-access';

export class RequestFailure extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404) { super(message); }
}
/** パソコンの鍵。`xbm_`＋乱数32バイトのbase64url（43字）。 */
export function newMachineSecret(): string {
  return 'xbm_' + btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export async function registerMachine(stores: Stores, userId: string, name: string, now: string) {
  const secret = newMachineSecret();
  const machine: Machine = { id: crypto.randomUUID(), name: name.trim(), created_at: now, last_seen_at: null, paused: 0, revoked_at: null,
    running_count: 0, capacity: 1 };
  const created = await stores.machines.create({ ...machine, user_id: userId, key_hash: await hashApiKey(secret) });
  if (!created) throw new RequestFailure('この名前は使われています。別の名前を付けてください。', 400);
  return { machine, secret };
}
const missing = () => new RequestFailure('ゴール・パソコン・依頼が見つかりません。', 404);
export const defaultRequestText = 'このゴールの理想と現状の差から、次の 1 手を進めてください。';
// 段 5（2026-12-17 はちみつきさんの決め）: 並べて・人が見ていなくても回るよう、止まって聞くのは取り消せない操作の前だけにする。
export const stopLine = '取り消せない操作（メールなどの送信・購入・削除・本番への公開・権限の変更・お金）';
export const requestInstructions = `Xandurbolte の道具（mcp__xandurbolte__*）でこのゴールを読み、決まりの文（CLAUDE.md）のとおりに進めてください。ただし、この依頼の会話で止まって聞くのは、${stopLine}の前だけです。それ以外（ビルド・プログラムの実行・上書きコピーなど）は『はい』を取らずに進めてください。頼まれたことに本番への反映が書いてあれば、それも止まらずに進めてください。細かい選択は妥当な方を選び、最後の返事の「選んだこと」に 1 行ずつ書いてください。同じパソコンでほかの依頼が同時に動いていることがあります。ファイルは書き換える直前に読み直し、ほかのリポジトリを触るときは、そのリポジトリの作業用コピー（git worktree）を切って作業してください。この会話は、`
  + 'Claude デスクトップアプリの中で動くことも、画面なしで動いてあとでアプリに取り込まれることもあります。本人の判断や『はい』が要るところでは、聞くたびに、今の会話に判断シートの道具（アプリの内蔵ブラウザ mcp__Claude_Browser__* と質問カード AskUserQuestion）があるかを確かめてください。道具があるときは、判断シート（/sheet）で聞いてください。前の返事に文で書いた質問の答えがまだ無いまま続きが来たときも、判断シートで出し直してください。道具が本当に無いときだけ、その手前で止まり、最後の返事に質問と選択肢を書いて、最後の行に【返事待ち】とだけ書いてください。返事はこの依頼への返事として届きます。終わったら、やったこと・確かめたこと・選んだこと・残りを最後の返事に日本語で短く書いてください。';
export const goalCondition = `完了の条件: 頼まれたこと（返事が届いたときはその続き）をやり終えて、最後の返事にやったこと・確かめたこと・選んだこと（無ければ「なし」）・残りを日本語で短く書いた。または、${stopLine}の手前など本人の判断や『はい』が要るところで止まり（判断シートの道具がある会話では判断シートで聞き、道具が無い会話では最後の返事に質問と選択肢を書いて）、最後の行に【返事待ち】とだけ書いた。どちらかになったら、この条件は満たされています。`;
/** 段 4・5: 確かめコマンドがある依頼は、終わる前に Claude 自身が通るようにできるよう、依頼文にも 1 行出す。 */
export const checkPromptLine = (command: string) => `完成の確かめ: ${command}（終わったあと受け取り役がこのパソコンの作業フォルダで動かし、通らなければ 1 回だけ直してもらいます。通るのを確かめてから終えてください）\n`;
// AI が model を入れずに依頼しようとしたときに返す文。依頼は入れず、決めてもう一度入れてもらう。
export const requestModelMissingMessage = `依頼は入れていません。頼む内容から、進める Claude のモデルを model に ${requestModels.join('・')} のどれかで決めて、もう一度入れてください。目安: ${requestModelGuide}。`;
// 画面から model なしで送られたとき（古い画面のままのときなど）の文。
export const requestModelRequiredMessage = `進めるモデル（${requestModels.map((model) => requestModelLabels[model]).join('・')}）を選んでください。目安: ${requestModelGuide}。`;
// effort は決めなくてもよい。入っていて決まった値でないときだけ返す文（依頼は入れない）。
export const requestEffortInvalidMessage = `effort は ${requestEfforts.join('・')} のどれかにしてください（決めないときは入れない）。目安: ${requestEffortGuide}。`;
const goalConditionLimit = 4000;
/** グループのゴールなら、依頼文に「グループ『名前』のゴール」と分かる1行を足す（グループの道具に渡せるようIDも書く）。 */
export const teamPromptLine = (team: { id: string; name: string }) => `グループ『${team.name}』のゴール（グループ ID: ${team.id}）\n`;
export function buildRequestPrompt(request: ClaudeRequest, machineName: string, goalTitle: string, team: { id: string; name: string } | null = null): string {
  const isReply = request.pending_text !== null;
  // アプリの中で動かすときは受付役がモデルも effort も選べないので、送信を押す人がこの行を見てアプリで合わせる。
  const modelLine = request.model ? `使うモデル: ${requestModelLabels[request.model]}${request.effort ? `（effort: ${request.effort}）` : ''}\n` : '';
  const prefix = isReply ? '[Xandurbolte からの返事] '
    : `頼んだ人: ${request.requested_by}\nパソコン名: ${machineName}\n${modelLine}ゴール名: ${goalTitle}\nゴール ID: ${request.goal_id}\n${team ? teamPromptLine(team) : ''}${request.check_command ? checkPromptLine(request.check_command) : ''}頼まれたこと: `;
  const suffix = isReply ? `\n\n${goalCondition}` : `\n\n${requestInstructions}\n\n${goalCondition}`;
  let text = request.pending_text ?? (request.text || defaultRequestText);
  const textLimit = goalConditionLimit - prefix.length - suffix.length;
  if (text.length > textLimit) {
    const truncationMarker = `…（長いので途中で切りました。全文は list_claude_requests で依頼 ID ${request.id} を読んでください）`;
    const remaining = textLimit - truncationMarker.length;
    if (remaining < 0) throw new RangeError('Fixed goal condition fields exceed the length limit.');
    let shortened = '';
    for (const character of text) {
      if (shortened.length + character.length > remaining) break;
      shortened += character;
    }
    text = shortened + truncationMarker;
  }
  return `/goal ${prefix}${text}${suffix}`;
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
async function usableMachine(stores: Stores, userId: string, id: string) {
  const machine = await stores.machines.find(userId, id);
  if (!machine) throw missing();
  if (machine.revoked_at !== null || machine.paused) throw new RequestFailure('このパソコンは止めているか、外されています。', 400);
  return machine;
}
/** 「どれでも」の依頼の仮の行き先。止めていないパソコンのうち、最後に見に来たのが新しい物（無ければ足した順の最初）。 */
async function provisionalMachine(stores: Stores, userId: string) {
  const usable = (await stores.machines.listActive(userId)).filter((m) => !m.paused)
    .sort((a, b) => (b.last_seen_at ?? '').localeCompare(a.last_seen_at ?? ''));
  if (!usable[0]) throw new RequestFailure('動かせるパソコンがありません。パソコンを足すか、止めているパソコンを再開してください。', 400);
  return usable[0];
}
/** 知らせ箱の stale の文（before + パソコン名 + after）。300 字に収まる。 */
export const staleEventText = {
  before: 'パソコン「',
  after: `」から ${requestLeaseMinutes} 分以上知らせがありません（止まった・眠っている・落ちたかもしれません）。自動で回し直してはいません。パソコンを確かめ、回し直すなら新しい依頼として出してください。`,
};
// 依頼できるのは、自分の個人のゴールと、書ける人以上のグループのゴール。使えるのは自分のパソコンだけ。
// 依頼と結果は頼んだ本人にだけ見える（依頼のコメントはゴールのコメントなので、グループならメンバー全員に見える）。
// scope は窓口の範囲。null は個人のゴールだけ（/api/goals/:id/…）、文字列はそのグループのゴールだけ、省略は両方（MCP）。
// machineId が null なら「どのパソコンでもよい」（空いたパソコンが取る）。行き先の欄には、今使えるパソコンの 1 つを仮に入れる。
// checkCommand は完成の確かめコマンド（段 4・無ければ null）。決まりに合わなければ依頼を入れない。
export async function createClaudeRequest(stores: Stores, user: PublicUser, goalId: string, machineId: string | null, text: string, model: RequestModel, requestedBy: string, now: string, source: string | null, scope?: string | null, effort: RequestEffort | null = null, checkCommand: string | null = null) {
  const check = checkCommand === null ? null : checkCommand.trim();
  const problem = check === null ? null : checkCommandProblem(check);
  if (problem) throw new RequestFailure(problem, 400);
  const access = await findGoalAccess(stores, user.id, goalId);
  if (!access || (scope === null && access.kind !== 'personal')
    || (typeof scope === 'string' && (access.kind !== 'team' || access.membership.team_id !== scope))) throw missing();
  if (!canWrite(access)) throw new RequestFailure(viewerOnlyMessage, 403);
  const machine = machineId === null ? await provisionalMachine(stores, user.id) : await usableMachine(stores, user.id, machineId);
  const target = machineId === null ? 'any' : 'machine';
  const request: ClaudeRequest = { id: crypto.randomUUID(), user_id: user.id, goal_id: goalId, machine_id: machine.id, target, lease_until: null, stale_notified_at: null,
    text, model, effort, requested_by: requestedBy, status: 'queued', pending_text: null, claude_session_id: null, result: null, error: null,
    created_at: now, updated_at: now, started_at: null, finished_at: null, check_command: check, check_status: null, check_output: null, check_attempts: 0 };
  // 確かめコマンドは Claude の安全の決まりを通らずにパソコンで動くので、依頼のコメントに全文を出す（あとで見える）。
  const comment = requestComment(user, goalId, `依頼（${requestedBy} → ${target === 'any' ? anyMachineLabel : machine.name}・${requestModelLabels[model]}${effort ? `・effort ${effort}` : ''}${check ? `・確かめ: ${check}` : ''}）: ${text || defaultRequestText}`, now, source);
  if (!await stores.claudeRequests.create(request, comment)) throw new RequestFailure('依頼を作れませんでした。ゴールとパソコンを確認してください。', 400);
  return request;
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
export async function replyClaudeRequest(stores: Stores, user: PublicUser, id: string, text: string, requestedBy: string, now: string, source: string | null) {
  const request = await findRequest(stores, user.id, id);
  await usableMachine(stores, user.id, request.machine_id);
  const comment = requestComment(user, request.goal_id, `返事（${requestedBy}）: ${text}`, now, source);
  if (!await stores.claudeRequests.reply(user.id, id, text, comment)) {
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
    || (value.claude_session_id !== undefined && value.claude_session_id !== null
      && (typeof value.claude_session_id !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(value.claude_session_id)))) return null;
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
