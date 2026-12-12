// グループのチャットと議事録の決まり。画面の窓口（teams.ts）と AI の口（mcp-tools.ts）の両方から使う。
import {
  MINUTES_ATTENDEES_MAX, MINUTES_BODY_MAX, MINUTES_TITLE_MAX, TEAM_MESSAGE_MAX, TEAM_MESSAGE_PAGE, TEAM_MINUTES_PAGE,
  type TeamMessage, type TeamMessagePage, type TeamMinutes, type TeamMinutesPage, type TeamMinutesSummary,
} from '../shared/teams';
import type { Stores, TeamMembership, TeamMessageRecord, TeamMinutesFields, TeamMinutesRecord, TeamMinutesRow } from './stores/types';
import { isObject, validDate, validText } from './goal-validation';

export class RecordFailure extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409 | 429 | 502 | 503, readonly latest?: TeamMinutes) { super(message); }
}
export const viewerOnly = 'このグループでは見るだけの権限です。';
export const missingMessage = '発言が見つかりません。';
export const missingMinutes = '議事録が見つかりません。';
export const messageError = `発言は前後の空白を除いて1〜${TEAM_MESSAGE_MAX}文字で入力してください。`;
const onlyKeys = (data: Record<string, unknown>, keys: string[]) => Object.keys(data).every((key) => keys.includes(key));
const writeable = (m: TeamMembership) => { if (m.role === 'viewer') throw new RecordFailure(viewerOnly, 403); };

/** 名前は記録があるときだけ、所属の表から 1 回で読む（記録ごとには読まない）。 */
async function memberNames(stores: Stores, teamId: string, needed: boolean): Promise<Map<string, string>> {
  return needed ? new Map((await stores.teams.listMembers(teamId, false)).map((m) => [m.user_id, m.display_name])) : new Map();
}

// ---- チャット ----

/** 消した発言は本文を返さない。 */
export async function messageViews(stores: Stores, teamId: string, records: TeamMessageRecord[]): Promise<TeamMessage[]> {
  const names = await memberNames(stores, teamId, records.length > 0);
  return records.map((r) => ({ id: r.id, seq: r.seq, user_id: r.user_id, display_name: names.get(r.user_id) ?? null,
    text: r.deleted_at === null ? r.text : null, created_at: r.created_at, deleted: r.deleted_at !== null, ai_name: r.ai_name }));
}

/**
 * 発言を読む。after を渡したとき、所属の確かめで読んだグループの最後の番号と同じなら発言の表を読まずに空で返す。
 * after も before も無ければ最新の分。
 */
export async function readMessages(stores: Stores, m: TeamMembership, query: { after?: number; before?: number; limit?: number }): Promise<TeamMessagePage> {
  const last = m.team_last_message_seq, limit = Math.min(query.limit ?? TEAM_MESSAGE_PAGE, TEAM_MESSAGE_PAGE);
  const page = async (records: TeamMessageRecord[], hasMore: boolean): Promise<TeamMessagePage> =>
    ({ messages: await messageViews(stores, m.team_id, records), last_seq: last, read_seq: m.last_read_seq, has_more: hasMore });
  if (query.after !== undefined && query.after >= last) return page([], false);
  if (query.after !== undefined) {
    const rows = await stores.teamMessages.after(m.team_id, query.after, limit + 1);
    return page(rows.slice(0, limit), rows.length > limit);
  }
  const rows = query.before !== undefined ? await stores.teamMessages.before(m.team_id, query.before, limit + 1)
    : await stores.teamMessages.latest(m.team_id, limit + 1);
  return page(rows.slice(-limit), rows.length > limit);
}

export async function postMessage(stores: Stores, m: TeamMembership, text: unknown, aiName: string | null, now: string): Promise<TeamMessage> {
  if (typeof text !== 'string' || !validText(text.trim(), 1, TEAM_MESSAGE_MAX)) throw new RecordFailure(messageError, 400);
  const record = { id: crypto.randomUUID(), team_id: m.team_id, user_id: m.user_id, text: text.trim(), created_at: now, ai_name: aiName };
  const seq = await stores.teamMessages.create(record);
  if (seq === null) throw new RecordFailure('グループが見つかりません。', 404);
  return { id: record.id, seq, user_id: m.user_id, display_name: m.display_name, text: record.text, created_at: now, deleted: false, ai_name: aiName };
}

// ---- 議事録 ----

/** 議事録の欄を読む。creating なら title と held_on が要る。形が違えば null。 */
export function readMinutesFields(value: Record<string, unknown>, creating: boolean): TeamMinutesFields | null {
  const fields: TeamMinutesFields = {};
  if ('title' in value || creating) {
    if (typeof value.title !== 'string' || !validText(value.title.trim(), 1, MINUTES_TITLE_MAX)) return null;
    fields.title = value.title.trim();
  }
  if ('held_on' in value || creating) {
    if (!validDate(value.held_on)) return null;
    fields.held_on = value.held_on;
  }
  if ('attendees' in value) {
    if (!validText(value.attendees, 0, MINUTES_ATTENDEES_MAX)) return null;
    fields.attendees = value.attendees.trim();
  }
  if ('body' in value) {
    if (!validText(value.body, 0, MINUTES_BODY_MAX)) return null;
    fields.body = value.body;
  }
  if ('goal_id' in value) {
    if (value.goal_id !== null && (typeof value.goal_id !== 'string' || !value.goal_id)) return null;
    fields.goal_id = value.goal_id;
  }
  return fields;
}
export const minutesFieldsError = `題（1〜${MINUTES_TITLE_MAX}文字）・開いた日（YYYY-MM-DD）・出た人（${MINUTES_ATTENDEES_MAX}文字以内）・本文（${MINUTES_BODY_MAX}文字以内）・つなぐゴールを確かめてください。`;

function summary(r: TeamMinutesRow, names: Map<string, string>): TeamMinutesSummary {
  return { id: r.id, title: r.title, held_on: r.held_on, goal_id: r.goal_id, updated_at: r.updated_at,
    updated_by_name: r.updated_by ? names.get(r.updated_by) ?? null : null, last_ai_name: r.last_ai_name, version: r.version };
}
async function full(stores: Stores, r: TeamMinutesRecord): Promise<TeamMinutes> {
  const names = await memberNames(stores, r.team_id, true);
  return { ...summary(r, names), attendees: r.attendees, body: r.body, created_by: r.created_by,
    created_by_name: r.created_by ? names.get(r.created_by) ?? null : null, created_at: r.created_at, updated_by: r.updated_by, last_ai_at: r.last_ai_at };
}

/** 新しい日から。before は前の頁の最後の行（held_on と id）。 */
export async function listMinutes(stores: Stores, m: TeamMembership, before: { held_on: string; id: string } | null): Promise<TeamMinutesPage> {
  const rows = await stores.teamMinutes.list(m.team_id, before, TEAM_MINUTES_PAGE + 1);
  const shown = rows.slice(0, TEAM_MINUTES_PAGE);
  const names = await memberNames(stores, m.team_id, shown.some((r) => r.updated_by));
  return { minutes: shown.map((r) => summary(r, names)), has_more: rows.length > TEAM_MINUTES_PAGE };
}

export async function getMinutes(stores: Stores, m: TeamMembership, id: string): Promise<TeamMinutes> {
  const found = await stores.teamMinutes.find(m.team_id, id);
  if (!found) throw new RecordFailure(missingMinutes, 404);
  return full(stores, found);
}

/** つなぐゴールは同じグループの、根までつながるゴールだけ。 */
async function checkGoal(stores: Stores, teamId: string, goalId: string | null | undefined) {
  if (goalId && !await stores.teamGoals.findGoal(teamId, goalId)) throw new RecordFailure('つなぐゴールが、このグループに見つかりません。', 400);
}

export async function createMinutes(stores: Stores, m: TeamMembership, fields: TeamMinutesFields, aiName: string | null, now: string): Promise<TeamMinutes> {
  writeable(m);
  await checkGoal(stores, m.team_id, fields.goal_id);
  const record: TeamMinutesRecord = { id: crypto.randomUUID(), team_id: m.team_id, title: fields.title!, held_on: fields.held_on!,
    attendees: fields.attendees ?? '', body: fields.body ?? '', goal_id: fields.goal_id ?? null, created_by: m.user_id, updated_by: m.user_id,
    created_at: now, updated_at: now, deleted_at: null, version: 1, last_ai_at: aiName ? now : null, last_ai_name: aiName };
  await stores.teamMinutes.create(record);
  return full(stores, record);
}

/** version が今の版と違えば 409 で、今の中身を添えて返す。version が null なら版を見ない（AI の口）。 */
export async function updateMinutes(stores: Stores, m: TeamMembership, id: string, fields: TeamMinutesFields, version: number | null,
  aiName: string | null, now: string): Promise<TeamMinutes> {
  writeable(m);
  await checkGoal(stores, m.team_id, fields.goal_id);
  const result = await stores.teamMinutes.update(m.team_id, id, fields, version, now, m.user_id, aiName);
  if (result === 'missing') throw new RecordFailure(missingMinutes, 404);
  if (result === 'conflict') {
    const latest = await stores.teamMinutes.find(m.team_id, id);
    throw new RecordFailure('ほかの人が先に直しました。今の中身を読み直したので、もう一度直してください。', 409, latest ? await full(stores, latest) : undefined);
  }
  return getMinutes(stores, m, id);
}

/** 作った人（書ける人以上）と、管理する人が消せる。 */
export async function deleteMinutes(stores: Stores, m: TeamMembership, id: string, now: string): Promise<void> {
  writeable(m);
  const found = await stores.teamMinutes.find(m.team_id, id);
  if (!found || (found.created_by !== m.user_id && m.role !== 'admin')) throw new RecordFailure(missingMinutes, 404);
  await stores.teamMinutes.softDelete(m.team_id, id, now);
}

export function readMinutesInput(data: unknown, creating: boolean): { fields: TeamMinutesFields; version: number | null } | null {
  if (!isObject(data) || !onlyKeys(data, ['title', 'held_on', 'attendees', 'body', 'goal_id', ...(creating ? [] : ['version'])])) return null;
  const fields = readMinutesFields(data, creating);
  if (!fields) return null;
  if (creating) return { fields, version: null };
  if (!Number.isSafeInteger(data.version) || (data.version as number) < 1) return null;
  return { fields, version: data.version as number };
}
