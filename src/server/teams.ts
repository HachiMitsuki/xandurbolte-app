import { Hono, type Context } from 'hono';
import type { AppEnv } from './app';
import type { Goal, GoalPatch } from '../shared/goals';
import { TRANSCRIBE_CHUNK_MAX_SECONDS, TRANSCRIBE_DAILY_SECONDS, teamRoles, type InvitationRole, type TeamComment, type TranscribeResult, type TeamGoalUpdate, type TeamInvitation, type TeamListItem, type TeamRole } from '../shared/teams';
import type { TeamMembership } from './stores/types';
import {
  createMinutes, deleteMinutes, getMinutes, listMinutes, messageError, minutesFieldsError, missingMessage, missingMinutes, postMessage, readMessages,
  readMinutesInput, RecordFailure, updateMinutes,
} from './team-records';
import { japanDay, runTranscription, wavSeconds } from './transcribe';
import { logUnexpectedError } from './database-errors';
import { isObject, readGoalPatch, validDate, validText } from './goal-validation';
import { hashApiKey } from './keys';
import { freeGoalLimit, freeRequestHourlyLimit, freeTeamLimit, goalLimitMessage, isSignupOpen, isTrusted, teamLimitMessage } from './access';
import { backgroundPush, type PushRuntime } from './push-routes';
import { checkRequestLimit, createClaudeRequest, RequestFailure, requestBoxInvalidMessage, requestEffortInvalidMessage, requestModelRequiredMessage } from './claude-service';
import { anyMachineValue, appAuthor, checkCommandGuide, isRequestEffort, isRequestModel } from '../shared/claude-requests';

export const INVITATION_DAYS = 7;
const rank: Record<TeamRole, number> = { viewer: 1, editor: 2, admin: 3 };
const missingTeam = { error: 'グループが見つかりません。' };
const missing = { error: 'グループのゴールまたはコメントが見つかりません。' };
const forbidden = { error: 'この操作をする権限がありません。' };
const lastAdmin = { error: 'グループには管理者が1人以上必要です。最後の管理者は、役割を変えることも外すこともできません。' };
/** 無効・期限切れ・使用済み・取り消し済みを区別せず同じ404にする。 */
export const invalidInvitation = { error: '招待リンクが無効です。期限切れ・使用済み・取り消し済みの可能性があります。' };
export const displayNameError = { error: '招待リンクと、前後の空白を除いて1〜64文字の表示名を指定してください。' };

/** 招待リンクの秘密。`xbi_`＋乱数32バイトのbase64url（43字）。作ったときだけ返す。 */
export function newInvitationSecret(): string {
  return 'xbi_' + btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
/** 形の正しい招待だけ、鍵と同じSHA-256の16進にする。形が違えば null（無効と同じ扱い）。 */
export async function invitationTokenHash(token: string): Promise<string | null> {
  return /^xbi_[A-Za-z0-9_-]{43}$/.test(token) ? hashApiKey(token) : null;
}
/** グループの名前と表示名は前後の空白を除いて1〜64文字（Unicodeのコードポイント）。 */
export function readTeamText(value: unknown): string | null {
  return typeof value === 'string' && validText(value.trim(), 1, 64) ? value.trim() : null;
}
/** 0 以上の整数の文字列だけ読む。無ければ undefined、形が違えば null。 */
function readSeq(value: string | undefined): number | undefined | null {
  if (value === undefined) return undefined;
  return /^(0|[1-9][0-9]{0,14})$/.test(value) ? Number(value) : null;
}
const onlyKeys = (data: Record<string, unknown>, keys: string[]) => Object.keys(data).every((key) => keys.includes(key));
const listItem = (m: TeamMembership): TeamListItem => ({ id: m.team_id, name: m.team_name, role: m.role, display_name: m.display_name, created_at: m.team_created_at,
  last_message_seq: m.team_last_message_seq, last_read_seq: m.last_read_seq });
const memberView = (m: TeamMembership) => ({ user_id: m.user_id, display_name: m.display_name, role: m.role, joined_at: m.joined_at });

function readTeamGoalPatch(value: unknown): (GoalPatch & { assignee_user_id?: string | null }) | null {
  if (!isObject(value)) return null;
  const { assignee_user_id: assignee, ...rest } = value;
  const patch = readGoalPatch(rest);
  if (!patch || !('assignee_user_id' in value)) return patch;
  if (assignee !== null && (typeof assignee !== 'string' || !assignee)) return null;
  return { ...patch, assignee_user_id: assignee };
}

export function createTeamRoutes(now: () => Date, runtime: PushRuntime = {}) {
  const app = new Hono<AppEnv>();
  // メンバーでない・削除したグループは404、役割が足りなければ403。所属は主キーで1行だけ読む。
  async function member(c: Context<AppEnv>, teamId: string, minimum: TeamRole): Promise<{ ok: TeamMembership } | { response: Response }> {
    const found = await c.get('stores').teams.findMembership(teamId, c.get('goalUser')!.id);
    if (!found) return { response: c.json(missingTeam, 404) };
    if (rank[found.role] < rank[minimum]) return { response: c.json(forbidden, 403) };
    return { ok: found };
  }

  app.get('/teams', async (c) => c.json({ teams: await c.get('stores').teams.listForUser(c.get('goalUser')!.id) }));

  app.post('/teams', async (c) => {
    const data: unknown = await c.req.json().catch(() => null);
    const name = isObject(data) && onlyKeys(data, ['name', 'display_name']) ? readTeamText(data.name) : null;
    const displayName = isObject(data) ? readTeamText(data.display_name) : null;
    if (!name || !displayName) return c.json({ error: 'グループの名前と自分の表示名を、それぞれ前後の空白を除いて1〜64文字で入力してください。' }, 400);
    const userId = c.get('goalUser')!.id, timestamp = now().toISOString();
    // 許可していない人だけ、作れるグループの数に上限がある（0 は上限なし）。数えることと作ることは 1 回の書き込み。
    const teamLimit = isSignupOpen(c.env) && !isTrusted(c.env, c.get('goalUser')!.email) ? freeTeamLimit(c.env) : 0;
    const team = { id: crypto.randomUUID(), name, created_by: userId, created_at: timestamp, deleted_at: null };
    const admin = { team_id: team.id, user_id: userId, role: 'admin' as const, display_name: displayName, joined_at: timestamp, invitation_id: null };
    if (!await c.get('stores').teams.create(team, admin, teamLimit)) return c.json({ error: teamLimitMessage(teamLimit) }, 400);
    const created: TeamListItem = { id: team.id, name, role: 'admin', display_name: displayName, created_at: timestamp, last_message_seq: 0, last_read_seq: 0 };
    return c.json({ team: created }, 201);
  });

  app.patch('/teams/:id', async (c) => {
    const result = await member(c, c.req.param('id'), 'admin');
    if ('response' in result) return result.response;
    const data: unknown = await c.req.json().catch(() => null);
    const name = isObject(data) && onlyKeys(data, ['name']) ? readTeamText(data.name) : null;
    if (!name) return c.json({ error: 'グループの名前を前後の空白を除いて1〜64文字で入力してください。' }, 400);
    if (!await c.get('stores').teams.rename(result.ok.team_id, name)) return c.json(missingTeam, 404);
    return c.json({ team: { ...listItem(result.ok), name } });
  });

  app.delete('/teams/:id', async (c) => {
    const result = await member(c, c.req.param('id'), 'admin');
    if ('response' in result) return result.response;
    // 印を付けるだけ。以後はグループもその中身も全員に404。
    return await c.get('stores').teams.softDelete(result.ok.team_id, now().toISOString()) ? c.body(null, 204) : c.json(missingTeam, 404);
  });

  app.get('/teams/:id/members', async (c) => {
    const result = await member(c, c.req.param('id'), 'viewer');
    if ('response' in result) return result.response;
    // メールアドレスは管理者が見る一覧にだけ付ける。
    return c.json({ members: await c.get('stores').teams.listMembers(result.ok.team_id, result.ok.role === 'admin') });
  });

  app.patch('/teams/:id/members/:userId', async (c) => {
    const result = await member(c, c.req.param('id'), 'admin');
    if ('response' in result) return result.response;
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || !onlyKeys(data, ['role']) || !teamRoles.includes(data.role as TeamRole)) {
      return c.json({ error: '役割は admin・editor・viewer のどれかを指定してください。' }, 400);
    }
    const stores = c.get('stores'), teamId = result.ok.team_id, userId = c.req.param('userId');
    const changed = await stores.teams.setRole(teamId, userId, data.role as TeamRole);
    if (changed === 'missing') return c.json({ error: 'メンバーが見つかりません。' }, 404);
    if (changed === 'last_admin') return c.json(lastAdmin, 400);
    const updated = await stores.teams.findMembership(teamId, userId);
    return updated ? c.json({ member: memberView(updated) }) : c.json({ error: 'メンバーが見つかりません。' }, 404);
  });

  app.delete('/teams/:id/members/:userId', async (c) => {
    const result = await member(c, c.req.param('id'), 'viewer');
    if ('response' in result) return result.response;
    const userId = c.req.param('userId');
    // 自分の脱退は誰でもできる。ほかの人を外せるのは管理者だけ。
    if (userId !== result.ok.user_id && result.ok.role !== 'admin') return c.json(forbidden, 403);
    const changed = await c.get('stores').teams.removeMember(result.ok.team_id, userId);
    if (changed === 'missing') return c.json({ error: 'メンバーが見つかりません。' }, 404);
    return changed === 'last_admin' ? c.json(lastAdmin, 400) : c.body(null, 204);
  });

  app.patch('/teams/:id/me', async (c) => {
    const result = await member(c, c.req.param('id'), 'viewer');
    if ('response' in result) return result.response;
    const data: unknown = await c.req.json().catch(() => null);
    const displayName = isObject(data) && onlyKeys(data, ['display_name']) ? readTeamText(data.display_name) : null;
    if (!displayName) return c.json({ error: '表示名を前後の空白を除いて1〜64文字で入力してください。' }, 400);
    if (!await c.get('stores').teams.setDisplayName(result.ok.team_id, result.ok.user_id, displayName)) return c.json(missingTeam, 404);
    return c.json({ member: { ...memberView(result.ok), display_name: displayName } });
  });

  app.get('/teams/:id/invitations', async (c) => {
    const result = await member(c, c.req.param('id'), 'admin');
    if ('response' in result) return result.response;
    return c.json({ invitations: await c.get('stores').teams.listInvitations(result.ok.team_id) });
  });

  app.post('/teams/:id/invitations', async (c) => {
    const result = await member(c, c.req.param('id'), 'admin');
    if ('response' in result) return result.response;
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || !onlyKeys(data, ['role']) || (data.role !== 'editor' && data.role !== 'viewer')) {
      return c.json({ error: '招待する役割は editor か viewer を指定してください。' }, 400);
    }
    const secret = newInvitationSecret(), created = now();
    const invitation: TeamInvitation = { id: crypto.randomUUID(), role: data.role as InvitationRole, created_at: created.toISOString(),
      expires_at: new Date(created.getTime() + INVITATION_DAYS * 24 * 60 * 60 * 1000).toISOString(), used_at: null, used_by_name: null, revoked_at: null };
    await c.get('stores').teams.createInvitation({ id: invitation.id, team_id: result.ok.team_id, token_hash: await hashApiKey(secret),
      role: invitation.role, created_by: result.ok.user_id, created_at: invitation.created_at, expires_at: invitation.expires_at,
      used_at: null, used_by: null, revoked_at: null });
    return c.json({ invitation, secret }, 201);
  });

  app.delete('/teams/:id/invitations/:invId', async (c) => {
    const result = await member(c, c.req.param('id'), 'admin');
    if ('response' in result) return result.response;
    const revoked = await c.get('stores').teams.revokeInvitation(result.ok.team_id, c.req.param('invId'), now().toISOString());
    return revoked ? c.body(null, 204) : c.json({ error: '取り消せる招待が見つかりません。' }, 404);
  });

  // ログインしていなくても、招待リンクの中身（グループ名・役割・期限）だけは読める。
  app.post('/invitations/peek', async (c) => {
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || typeof data.token !== 'string') return c.json({ error: '招待リンクを指定してください。' }, 400);
    const hash = await invitationTokenHash(data.token);
    const invitation = hash ? await c.get('stores').teams.findUsableInvitation(hash, now().toISOString()) : null;
    if (!invitation) return c.json(invalidInvitation, 404);
    return c.json({ team: { name: invitation.team_name }, role: invitation.role, expires_at: invitation.expires_at });
  });

  app.post('/invitations/accept', async (c) => {
    const data: unknown = await c.req.json().catch(() => null);
    const displayName = isObject(data) ? readTeamText(data.display_name) : null;
    if (!isObject(data) || typeof data.token !== 'string' || !displayName) return c.json(displayNameError, 400);
    const stores = c.get('stores'), userId = c.get('goalUser')!.id, timestamp = now().toISOString();
    const hash = await invitationTokenHash(data.token);
    const invitation = hash ? await stores.teams.findUsableInvitation(hash, timestamp) : null;
    if (!hash || !invitation) return c.json(invalidInvitation, 404);
    const alreadyMember = { error: 'すでにこのグループのメンバーです。招待リンクは使っていません。' };
    if (await stores.teams.findMembership(invitation.team_id, userId)) return c.json(alreadyMember, 409);
    if (!await stores.teams.acceptInvitation(hash, userId, displayName, timestamp)) {
      // 同時に使われた・取り消された・同時に入った場合。招待が今も使えてメンバーなら409、それ以外は404。
      const still = await stores.teams.findUsableInvitation(hash, timestamp);
      return still && await stores.teams.findMembership(still.team_id, userId) ? c.json(alreadyMember, 409) : c.json(invalidInvitation, 404);
    }
    const joined = await stores.teams.findMembership(invitation.team_id, userId);
    return joined ? c.json({ team: listItem(joined) }, 201) : c.json(missingTeam, 404);
  });

  app.get('/teams/:id/goals', async (c) => {
    const result = await member(c, c.req.param('id'), 'viewer');
    if ('response' in result) return result.response;
    return c.json({ goals: await c.get('stores').teamGoals.listGoals(result.ok.team_id) });
  });

  app.post('/teams/:id/goals', async (c) => {
    const result = await member(c, c.req.param('id'), 'editor');
    if ('response' in result) return result.response;
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || !onlyKeys(data, ['parent_id', 'title']) || typeof data.title !== 'string' || !validText(data.title.trim(), 1, 128)
      || (data.parent_id !== undefined && data.parent_id !== null && typeof data.parent_id !== 'string')) {
      return c.json({ error: '名前は前後の空白を除いて1〜128文字で入力してください。親は同じグループのゴールのIDかnullを指定してください。' }, 400);
    }
    const store = c.get('stores').teamGoals, teamId = result.ok.team_id, userId = result.ok.user_id;
    const parentId = data.parent_id as string | null | undefined ?? null;
    if (parentId !== null && !await store.findGoal(teamId, parentId)) return c.json(missing, 404);
    // 個人のゴールと同じ上限（作った人の合計）。数えることと作ることは store.create の 1 回の書き込み。
    const goalLimit = isSignupOpen(c.env) && !isTrusted(c.env, c.get('goalUser')!.email) ? freeGoalLimit(c.env) : 0;
    const timestamp = now().toISOString();
    const goal: Goal = {
      id: crypto.randomUUID(), user_id: userId, team_id: teamId, parent_id: parentId, title: data.title.trim(),
      ideal: '', body: '', status: 'none', due_date: null, completed_at: null, sort_order: 0,
      created_at: timestamp, updated_at: timestamp, deleted_at: null, last_ai_at: null, last_ai_name: null,
      assignee_user_id: null, updated_by_user_id: userId,
    };
    if (!await store.create(goal, goalLimit)) return c.json({ error: goalLimitMessage(goalLimit) }, 400);
    return c.json({ goal: await store.findGoal(teamId, goal.id) }, 201);
  });

  app.get('/teams/:id/goals/:goalId', async (c) => {
    const result = await member(c, c.req.param('id'), 'viewer');
    if ('response' in result) return result.response;
    const goal = await c.get('stores').teamGoals.findGoal(result.ok.team_id, c.req.param('goalId'));
    return goal ? c.json({ goal }) : c.json(missing, 404);
  });

  app.patch('/teams/:id/goals/:goalId', async (c) => {
    const result = await member(c, c.req.param('id'), 'editor');
    if ('response' in result) return result.response;
    const stores = c.get('stores'), teamId = result.ok.team_id, id = c.req.param('goalId');
    const goal = await stores.teamGoals.findGoal(teamId, id);
    if (!goal) return c.json(missing, 404);
    const data = readTeamGoalPatch(await c.req.json().catch(() => null));
    if (!data) return c.json({ error: '名前は1〜128文字、理想は4000文字、本文は100000文字以内で入力してください。状態・完了・期限・担当者の指定も確認してください。期限は実在する日付（YYYY-MM-DD）です。' }, 400);
    if (typeof data.assignee_user_id === 'string' && !await stores.teams.findMembership(teamId, data.assignee_user_id)) {
      return c.json({ error: '担当者はこのグループのメンバーから選んでください。' }, 400);
    }
    const { completed, ...fields } = data;
    const patch: TeamGoalUpdate = fields;
    const timestamp = now().toISOString();
    if (completed !== undefined) patch.completed_at = completed ? goal.completed_at ?? timestamp : null;
    await stores.teamGoals.update(teamId, id, patch, timestamp, result.ok.user_id);
    return c.json({ goal: await stores.teamGoals.findGoal(teamId, id) });
  });

  app.delete('/teams/:id/goals/:goalId', async (c) => {
    const result = await member(c, c.req.param('id'), 'admin');
    if ('response' in result) return result.response;
    const store = c.get('stores').teamGoals, teamId = result.ok.team_id, id = c.req.param('goalId');
    if (!await store.findGoal(teamId, id)) return c.json(missing, 404);
    await store.softDelete(teamId, id, now().toISOString(), result.ok.user_id);
    return c.body(null, 204);
  });

  app.post('/teams/:id/goals/:goalId/move', async (c) => {
    const result = await member(c, c.req.param('id'), 'editor');
    if ('response' in result) return result.response;
    const store = c.get('stores').teamGoals, teamId = result.ok.team_id, id = c.req.param('goalId');
    const goal = await store.findGoal(teamId, id);
    if (!goal) return c.json(missing, 404);
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || !(data.parent_id === null || typeof data.parent_id === 'string')
      || !Number.isSafeInteger(data.index) || (data.index as number) < 0) {
      return c.json({ error: '移動先の親と、0以上の整数の位置を指定してください。' }, 400);
    }
    // 個人の移動と同じ決まり。木の材料は team_id の索引で1回だけ読む。
    const goals = await store.listGoals(teamId);
    const byId = new Map(goals.map((item) => [item.id, item]));
    if (data.parent_id !== null && !byId.has(data.parent_id)) return c.json(missing, 404);
    let ancestor = data.parent_id;
    while (ancestor !== null) {
      if (ancestor === id) return c.json({ error: '自分自身や自分の子孫の下へは移せません。' }, 400);
      ancestor = byId.get(ancestor)!.parent_id;
    }
    const siblings = goals.filter((item) => item.parent_id === data.parent_id && item.id !== id);
    if ((data.index as number) > siblings.length) return c.json({ error: '移動位置が兄弟の数を超えています。' }, 400);
    siblings.splice(data.index as number, 0, goal);
    const orders = siblings.map((item, sort_order) => ({ id: item.id, sort_order }));
    if (goal.parent_id !== data.parent_id) {
      orders.push(...goals.filter((item) => item.parent_id === goal.parent_id && item.id !== id)
        .map((item, sort_order) => ({ id: item.id, sort_order })));
    }
    await store.move(teamId, id, data.parent_id, orders, now().toISOString(), result.ok.user_id);
    return c.json({ goal: await store.findGoal(teamId, id) });
  });

  app.get('/teams/:id/goals/:goalId/comments', async (c) => {
    const result = await member(c, c.req.param('id'), 'viewer');
    if ('response' in result) return result.response;
    const store = c.get('stores').teamGoals, teamId = result.ok.team_id, id = c.req.param('goalId');
    if (!await store.findGoal(teamId, id)) return c.json(missing, 404);
    return c.json({ comments: await store.listComments(teamId, id) });
  });

  app.post('/teams/:id/goals/:goalId/comments', async (c) => {
    // 見るだけの人（viewer）もコメントは書ける。
    const result = await member(c, c.req.param('id'), 'viewer');
    if ('response' in result) return result.response;
    const store = c.get('stores').teamGoals, teamId = result.ok.team_id, id = c.req.param('goalId');
    if (!await store.findGoal(teamId, id)) return c.json(missing, 404);
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || typeof data.text !== 'string' || !validText(data.text.trim(), 1, 4000)) {
      return c.json({ error: 'コメントは前後の空白を除いて1〜4000文字で入力してください。' }, 400);
    }
    const comment: TeamComment = { id: crypto.randomUUID(), goal_id: id, user_id: result.ok.user_id, display_name: result.ok.display_name,
      text: data.text.trim(), created_at: now().toISOString(), ai_name: null };
    const { display_name: _name, ...saved } = comment;
    await store.createComment(saved);
    return c.json({ comment }, 201);
  });

  app.delete('/teams/:id/comments/:commentId', async (c) => {
    const result = await member(c, c.req.param('id'), 'viewer');
    if ('response' in result) return result.response;
    const store = c.get('stores').teamGoals, teamId = result.ok.team_id;
    const comment = await store.findComment(c.req.param('commentId'));
    if (!comment || comment.user_id !== result.ok.user_id || !await store.findGoal(teamId, comment.goal_id)) return c.json(missing, 404);
    await store.softDeleteComment(result.ok.user_id, comment.id, now().toISOString());
    return c.body(null, 204);
  });

  // チャット（1 グループに 1 部屋）。見るだけの人も、ゴールのコメントと同じく読んで書ける。
  // after を付けた読み直しは、所属の確かめで読んだグループの最後の番号と同じなら、発言の表を読まずに空で返す。
  const failure = (c: Context<AppEnv>, cause: unknown) => {
    if (!(cause instanceof RecordFailure)) throw cause;
    return c.json({ error: cause.message, ...(cause.latest ? { minutes: cause.latest } : {}) }, cause.status);
  };
  app.get('/teams/:id/messages', async (c) => {
    const result = await member(c, c.req.param('id'), 'viewer');
    if ('response' in result) return result.response;
    const after = readSeq(c.req.query('after')), before = readSeq(c.req.query('before'));
    if (after === null || before === null || (after !== undefined && before !== undefined)) {
      return c.json({ error: 'after と before は、どちらか1つを0以上の整数で指定してください。' }, 400);
    }
    return c.json(await readMessages(c.get('stores'), result.ok, { after, before }));
  });

  app.post('/teams/:id/messages', async (c) => {
    const result = await member(c, c.req.param('id'), 'viewer');
    if ('response' in result) return result.response;
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || !onlyKeys(data, ['text'])) return c.json({ error: messageError }, 400);
    try { return c.json({ message: await postMessage(c.get('stores'), result.ok, data.text, null, now().toISOString()) }, 201); }
    catch (cause) { return failure(c, cause); }
  });

  // 自分の発言と、管理する人は誰の発言でも消せる。行は消さず印を付ける。
  app.delete('/teams/:id/messages/:messageId', async (c) => {
    const result = await member(c, c.req.param('id'), 'viewer');
    if ('response' in result) return result.response;
    const store = c.get('stores').teamMessages, m = result.ok;
    const found = await store.find(m.team_id, c.req.param('messageId'));
    if (!found || found.deleted_at !== null || (found.user_id !== m.user_id && m.role !== 'admin')) return c.json({ error: missingMessage }, 404);
    await store.softDelete(m.team_id, found.id, now().toISOString());
    return c.body(null, 204);
  });

  // 読んだ所を進める（戻さない）。グループの最後の番号より先には進めない。
  app.put('/teams/:id/messages/read', async (c) => {
    const result = await member(c, c.req.param('id'), 'viewer');
    if ('response' in result) return result.response;
    const data: unknown = await c.req.json().catch(() => null);
    const seq = isObject(data) && onlyKeys(data, ['seq']) && Number.isSafeInteger(data.seq) && (data.seq as number) >= 0 ? data.seq as number : null;
    if (seq === null) return c.json({ error: 'seq に0以上の整数を指定してください。' }, 400);
    const m = result.ok, target = Math.min(seq, m.team_last_message_seq);
    if (target > m.last_read_seq) await c.get('stores').teamMessages.markRead(m.team_id, m.user_id, target);
    return c.body(null, 204);
  });

  // 議事録。メンバーなら読め、作る・直す・文字起こしは書ける人以上、消すのは作った人か管理する人。自動の読み直しはしない。
  app.get('/teams/:id/minutes', async (c) => {
    const result = await member(c, c.req.param('id'), 'viewer');
    if ('response' in result) return result.response;
    const heldOn = c.req.query('before_held_on'), id = c.req.query('before_id');
    if ((heldOn === undefined) !== (id === undefined) || (heldOn !== undefined && (!validDate(heldOn) || !id))) {
      return c.json({ error: 'before_held_on と before_id は、両方そろえて指定してください。' }, 400);
    }
    return c.json(await listMinutes(c.get('stores'), result.ok, heldOn !== undefined ? { held_on: heldOn, id: id! } : null));
  });
  app.post('/teams/:id/minutes', async (c) => {
    const result = await member(c, c.req.param('id'), 'viewer');
    if ('response' in result) return result.response;
    const input = readMinutesInput(await c.req.json().catch(() => null), true);
    if (!input) return c.json({ error: minutesFieldsError }, 400);
    try { return c.json({ minutes: await createMinutes(c.get('stores'), result.ok, input.fields, null, now().toISOString()) }, 201); }
    catch (cause) { return failure(c, cause); }
  });
  app.get('/teams/:id/minutes/:minutesId', async (c) => {
    const result = await member(c, c.req.param('id'), 'viewer');
    if ('response' in result) return result.response;
    try { return c.json({ minutes: await getMinutes(c.get('stores'), result.ok, c.req.param('minutesId')) }); }
    catch (cause) { return failure(c, cause); }
  });
  app.patch('/teams/:id/minutes/:minutesId', async (c) => {
    const result = await member(c, c.req.param('id'), 'viewer');
    if ('response' in result) return result.response;
    const input = readMinutesInput(await c.req.json().catch(() => null), false);
    if (!input) return c.json({ error: `${minutesFieldsError}読んだときの版（version）も送ってください。` }, 400);
    try { return c.json({ minutes: await updateMinutes(c.get('stores'), result.ok, c.req.param('minutesId'), input.fields, input.version, null, now().toISOString()) }); }
    catch (cause) { return failure(c, cause); }
  });
  app.delete('/teams/:id/minutes/:minutesId', async (c) => {
    const result = await member(c, c.req.param('id'), 'viewer');
    if ('response' in result) return result.response;
    try { await deleteMinutes(c.get('stores'), result.ok, c.req.param('minutesId'), now().toISOString()); return c.body(null, 204); }
    catch (cause) { return failure(c, cause); }
  });
  // 1 回に 120 秒までの WAV（16kHz・1ch・16bit）を base64 で受け、文字だけを返す。保存はしない（画面が本文に足して保存する）。
  // 先に使う秒数を数え、グループごと・日本時間の 1 日の上限を超えるなら Workers AI を呼ばない。
  app.post('/teams/:id/minutes/:minutesId/transcribe', async (c) => {
    const result = await member(c, c.req.param('id'), 'editor');
    if ('response' in result) return result.response;
    // 文字起こしは持ち主の Workers AI の費用がかかる。登録を開いたサーバーでは、許可した人だけ。
    if (!isTrusted(c.env, c.get('goalUser')!.email)) return c.json({ error: '文字起こしは、持ち主が許可した人だけが使えます。' }, 403);
    const stores = c.get('stores'), m = result.ok;
    if (!await stores.teamMinutes.find(m.team_id, c.req.param('minutesId'))) return c.json({ error: missingMinutes }, 404);
    const data: unknown = await c.req.json().catch(() => null);
    const seconds = isObject(data) && onlyKeys(data, ['audio']) ? wavSeconds(data.audio) : null;
    if (seconds === null || !isObject(data)) {
      return c.json({ error: `音は 16kHz・1ch・16bit の WAV を base64 にして、1回に${TRANSCRIBE_CHUNK_MAX_SECONDS}秒までで送ってください。` }, 400);
    }
    const ai = c.env?.AI;
    if (!ai) return c.json({ error: '文字起こしの設定（Workers AI）がまだありません。' }, 503);
    const day = japanDay(now().toISOString());
    if (!await stores.teamMinutes.addTranscriptionSeconds(m.team_id, day, seconds, TRANSCRIBE_DAILY_SECONDS)) {
      return c.json({ error: `このグループの今日の文字起こしは上限（${TRANSCRIBE_DAILY_SECONDS / 60}分）に達しました。明日（日本時間）また使えます。` }, 429);
    }
    let text: string;
    try { text = await runTranscription(ai, data.audio as string); }
    catch (cause) { logUnexpectedError(cause); return c.json({ error: '文字起こしに失敗しました。しばらくしてからもう一度お試しください。' }, 502); }
    const used = await stores.teamMinutes.transcriptionSeconds(m.team_id, day);
    const body: TranscribeResult = { text, used_seconds: used, limit_seconds: TRANSCRIBE_DAILY_SECONDS };
    return c.json(body);
  });

  // Claude への依頼は頼んだ本人にだけ見える。一覧は自分の依頼だけで、ほかのメンバーの依頼は出ない。
  app.get('/teams/:id/goals/:goalId/claude-requests', async (c) => {
    const result = await member(c, c.req.param('id'), 'viewer');
    if ('response' in result) return result.response;
    const stores = c.get('stores'), id = c.req.param('goalId');
    if (!await stores.teamGoals.findGoal(result.ok.team_id, id)) return c.json(missing, 404);
    return c.json({ requests: await stores.claudeRequests.listVisible(result.ok.user_id, id) });
  });

  // 依頼できるのは書ける人以上で、使えるのは自分のパソコンだけ。返事・取り消しは /api/claude-requests/:id/* を使う。
  app.post('/teams/:id/goals/:goalId/claude-requests', async (c) => {
    const result = await member(c, c.req.param('id'), 'editor');
    if ('response' in result) return result.response;
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || !onlyKeys(data, ['machine_id', 'text', 'model', 'effort', 'check_command', 'box'])
      || !validText(data.machine_id, 1, 200) || !validText(data.text, 0, 4000)) return c.json({ error: 'パソコンと4000文字以内の本文を指定してください。' }, 400);
    if (data.box !== undefined && typeof data.box !== 'boolean') return c.json({ error: requestBoxInvalidMessage }, 400);
    if (!isRequestModel(data.model)) return c.json({ error: requestModelRequiredMessage }, 400);
    if (data.effort !== undefined && data.effort !== null && !isRequestEffort(data.effort)) return c.json({ error: requestEffortInvalidMessage }, 400);
    if (data.check_command !== undefined && data.check_command !== null && typeof data.check_command !== 'string') return c.json({ error: checkCommandGuide }, 400);
    try {
      // このグループのゴールだけ（別のグループ・個人のゴールは見つからない扱い）。
      // machine_id が 'any' なら「どのパソコンでもよい」（パソコンの ID は UUID なので重ならない）。
      const stores = c.get('stores'), user = c.get('goalUser')!, timestamp = now().toISOString();
      const quota = await checkRequestLimit(stores, user.id, timestamp, isTrusted(c.env, user.email) ? 0 : freeRequestHourlyLimit(c.env));
      const request = await createClaudeRequest(stores, user, c.req.param('goalId'), data.machine_id === anyMachineValue ? null : data.machine_id, data.text, data.model, appAuthor,
        timestamp, null, result.ok.team_id, isRequestEffort(data.effort) ? data.effort : null,
        typeof data.check_command === 'string' && data.check_command.trim() !== '' ? data.check_command : null, data.box === true, quota);
      if (request.status === 'signing') backgroundPush(c, request.updated_at, runtime, true);
      return c.json({ request }, 201);
    } catch (cause) {
      if (cause instanceof RequestFailure) return c.json({ error: cause.message }, cause.status);
      throw cause;
    }
  });

  // 個人のゴールを、その個人の子孫ごとグループへ移す。戻す窓口は作らない。
  app.post('/goals/:id/move-to-team', async (c) => {
    const stores = c.get('stores'), userId = c.get('goalUser')!.id, id = c.req.param('id');
    const goal = await stores.goals.findVisible(userId, id);
    if (!goal) return c.json({ error: 'ゴールが見つかりません。' }, 404);
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || !onlyKeys(data, ['team_id', 'parent_id']) || typeof data.team_id !== 'string' || !data.team_id
      || !(data.parent_id === null || typeof data.parent_id === 'string')) {
      return c.json({ error: '移す先のグループのIDと、親（そのグループのゴールのIDかnull）を指定してください。' }, 400);
    }
    const teamId = data.team_id, parentId = data.parent_id;
    const result = await member(c, teamId, 'editor');
    if ('response' in result) return result.response;
    if (parentId !== null && !await stores.teamGoals.findGoal(teamId, parentId)) return c.json(missing, 404);
    // 移動元の兄弟を0から詰め直す。親があれば (user_id, parent_id) の索引で兄弟だけを読む。
    const siblings = (goal.parent_id === null ? (await stores.goals.listVisible(userId)).filter((item) => item.parent_id === null)
      : await stores.goals.listChildren(userId, goal.parent_id)).filter((item) => item.id !== id);
    const moved = await stores.teamGoals.moveFromPersonal(userId, id, teamId, parentId,
      siblings.map((item, sort_order) => ({ id: item.id, sort_order })), now().toISOString());
    if (!moved) return c.json({ error: 'ゴールを移せませんでした。ゴール・グループ・親を確認してください。' }, 400);
    return c.json({ goal: await stores.teamGoals.findGoal(teamId, id) });
  });
  return app;
}
