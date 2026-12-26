import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { createClaudeRequest, requestComment, closeClaudeRequest, replyClaudeRequest } from '../src/server/claude-service';
import { callTool } from '../src/server/mcp-tools';
import { deliverDue, fcmConfig, pushData, pushTick, testPush, type PushOptions } from '../src/server/push';
import { reminderNo } from '../src/server/push-schedule';
import { addMinutes } from '../src/server/stores/claude-d1';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores } from '../src/server/stores/types';
import { appAuthor, type RequestEventPage, type RequestOverview } from '../src/shared/claude-requests';
import { applyMigration, insertOldUser, migrationFiles, sqliteStores } from './today-sqlite';

const now = '2026-12-18T00:00:00.000Z';
const at = (minutes: number) => addMinutes(now, minutes);
const user = { id: 'owner', email: 'owner@example.com' };
const base64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const keys = crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256', modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]) }, true, ['sign', 'verify']);
async function settings() {
  const bytes = await crypto.subtle.exportKey('pkcs8', (await keys).privateKey);
  return fcmConfig({ FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: 'demo', client_email: 'push@example.com',
    private_key: '-----BEGIN PRIVATE KEY-----\n' + base64(bytes) + '\n-----END PRIVATE KEY-----\n' }) });
}

async function createUsers(stores: Stores) {
  for (const id of ['owner', 'other']) await stores.users.create({ id, email: id + '@example.com', password_hash: '',
    password_salt: '', password_iterations: 100000, created_at: now });
}

async function setup(stores: Stores) {
  await stores.goals.create({ id: 'goal', user_id: user.id, parent_id: null, title: '題', ideal: '', body: '', status: 'none', due_date: null,
    completed_at: null, sort_order: 0, created_at: now, updated_at: now, deleted_at: null, last_ai_at: null, last_ai_name: null,
    team_id: null, assignee_user_id: null, updated_by_user_id: null });
  const machine = { id: 'machine', user_id: user.id, name: 'PC', key_hash: 'a'.repeat(64), created_at: now,
    last_seen_at: null, paused: 0 as const, revoked_at: null, running_count: 0, capacity: 1, box: 0 as const, vouch: 0 as const };
  await stores.machines.create(machine);
  async function create(status: 'waiting' | 'done' | 'running' = 'done', time = now) {
    const req = await createClaudeRequest(stores, user, 'goal', machine.id, '作業', 'opus', appAuthor, time, null);
    await stores.claudeRequests.claim(machine, time, { running: 0, capacity: 1 });
    if (status !== 'running') assert.ok(await stores.claudeRequests.finish(machine, req.id,
      { status, result: '結果', claude_session_id: 's', error: null }, requestComment(user, 'goal', '結果', time, null), '結果'));
    return req.id;
  }
  const counters = { auth: 0, sent: 0, status: 200, retry: '', unregistered: false };
  const options: PushOptions = { stores, now, config: await settings(), fetch: async (url) => {
    if (String(url).includes('oauth2')) {
      counters.auth++;
      return Response.json({ access_token: crypto.randomUUID(), expires_in: 3600 });
    }
    counters.sent++;
    const error = counters.unregistered ? { details: [{ errorCode: 'UNREGISTERED' }] } : {};
    return Response.json({ error }, { status: counters.status, headers: counters.retry ? { 'Retry-After': counters.retry } : {} });
  } };
  const p = stores.pushes;
  const register = async (time = now) => {
    const device = await p.registerDevice(user.id, 'android', crypto.randomUUID(), time);
    assert.ok(device);
    return device;
  };
  const tick = (minutes = 0) => pushTick({ ...options, now: at(minutes) });
  const status = async () => (await p.eventPushStatus(user.id, [1])).get(1);
  return { p, register, options, create, tick, status, counters };
}

it('表の更新時点の末尾から始める', async () => {
  const db = sqliteStores(migrationFiles.slice(0, migrationFiles.indexOf('0021_push_notify.sql')));
  try {
    // 当時の表へ直接入れる。今の依頼作成は 0022 の署名設定を読む。
    for (const id of ['owner', 'other']) insertOldUser(db.sqlite, id, now);
    db.sqlite.prepare("INSERT INTO request_events(user_id, request_id, goal_id, machine_id, kind, summary, created_at) VALUES ('owner','old','goal','machine','done','結果',?)").run(now);
    for (const file of migrationFiles.slice(migrationFiles.indexOf('0021_push_notify.sql'))) applyMigration(db.sqlite, file);
    const { create, register, p } = await setup(db.stores);
    await register();
    assert.equal(await p.sweepEvents(now), 0);
    await create();
    assert.equal(await p.sweepEvents(now), 1);
    assert.equal((await p.claimDue(now, 5))[0]!.seq, 2);
  } finally { db.close(); }
});

it('最新の回だけを選び、見た時刻から数え直し、知らせから 7 日で終わる', () => {
  for (const [minutes, no] of [[29, null], [30, 1], [119, 1], [120, 2], [480, 3], [1440, 11], [4300, 12],
    [7 * 1440, 17], [7 * 1440 + 1, null]] as const) assert.equal(reminderNo(now, null, at(minutes)), no);
  assert.equal(reminderNo(now, at(60), at(1499)), null);
  assert.equal(reminderNo(now, at(60), at(1500)), 11);
  assert.equal(reminderNo(now, at(60), at(7 * 1440 + 1)), null);
});

for (const kind of ['memory', 'D1 SQL']) describe('スマホ通知 ' + kind, () => {
  async function run(work: (data: Awaited<ReturnType<typeof setup>>, db?: ReturnType<typeof sqliteStores>) => Promise<void>) {
    const db = kind === 'memory' ? undefined : sqliteStores();
    const stores = db?.stores ?? createMemoryStores();
    try {
      await createUsers(stores);
      await work(await setup(stores), db);
    }
    finally { db?.close(); }
  }
  it('登録前の知らせを除き、同時に送っても 1 回', () => run(async ({ p, register, create, counters, options }) => {
    await create('waiting', at(-60));
    await register();
    await create();
    assert.equal(await p.sweepEvents(now), 1);
    assert.equal(await p.sweepEvents(now), 0);
    assert.equal(await p.scheduleReminders(now), 0);
    await Promise.all([deliverDue(options), deliverDue(options)]);
    assert.equal(counters.sent, 1);
    assert.equal(counters.auth, 1);
  }));
  it('期限切れを取り直す。古い送り手の結果は上書きしない', () => run(async ({ p, register, create, status }) => {
    await register(); await create(); await p.sweepEvents(now);
    const first = (await p.claimDue(now, 1))[0]!;
    assert.equal((await p.claimDue(at(2), 1)).length, 0);
    const second = (await p.claimDue(at(3), 1))[0]!;
    assert.equal(second.attempts, 2);
    await p.finishDelivery(first.id, { attempts: 1, now, status: 'failed' });
    assert.equal(await status(), 'sending');
    await p.finishDelivery(second.id, { attempts: 2, now, status: 'sent' });
    assert.equal(await status(), 'sent');
  }));
  for (const [http, retry, seconds] of [[503, '', 60], [429, '120', 120], [429, '', 60], [401, '', 60], [403, '', 60]] as const) {
    it(`${http} のあと ${seconds} 秒待つ`, () => run(async ({ register, create, tick, counters, options, status }, db) => {
      await register(); await create();
      counters.status = http; counters.retry = retry;
      await tick();
      assert.equal(await status(), 'pending');
      if (db) assert.equal(db.sqlite.prepare('SELECT last_error FROM push_outbox').get()?.last_error, 'http_' + http);
      counters.status = 200;
      await deliverDue({ ...options, now: at((seconds - 1) / 60) });
      assert.equal(counters.sent, 1);
      await deliverDue({ ...options, now: at(seconds / 60) });
      assert.equal(await status(), 'sent');
      assert.equal(counters.auth, http === 401 ? 2 : 1);
    }));
  }
  it('鍵なしは待ち、24 時間で断念する', () => run(async ({ register, create, tick, options, status, counters }, db) => {
    await register(); await create();
    options.config = null;
    await tick();
    assert.equal(await status(), 'pending');
    if (db) assert.equal(db.sqlite.prepare('SELECT last_error FROM push_outbox').get()?.last_error, 'no_config');
    options.config = await settings();
    await tick(1441);
    assert.equal(await status(), 'failed');
    assert.equal(counters.sent, 0);
    assert.equal((await options.stores.pushes.status(user.id, at(1441))).failed_24h, 1);
  }));
  for (const code of [400, 404]) it(`${code}・登録解除の端末だけを止める`, () => run(async ({ p, register, create, tick, counters, status }) => {
    await register(); await create();
    counters.status = code;
    counters.unregistered = code === 400;
    await tick();
    assert.equal(await status(), 'skipped');
    assert.equal((await p.listDevices(user.id))[0]!.disabled_reason, 'unregistered');
  }));
  it('400 で端末は残し、MCP で失敗と見た印を伝える', () => run(async ({ p, register, create, tick, counters, options }) => {
    await register(); await create();
    counters.status = 400;
    await tick();
    assert.equal(await p.markSeen('other', { seqs: [1] }, now), 0);
    assert.equal(await p.markSeen(user.id, { seqs: [1] }, now), 1);
    const tool = (name: string) => callTool(options.stores, user, 'duet', now, name, {});
    const event = (await tool('list_request_events') as RequestEventPage).events[0]!;
    assert.equal(event.push, 'failed');
    assert.equal(event.seen_at, now);
    assert.equal(event.read_at, null);
    const overview = await tool('get_request_overview') as RequestOverview;
    assert.deepEqual(overview.push, { devices: 1, failed_24h: 1, pending: 0 });
    assert.ok(overview.attention.some((text) => text.includes('スマホへの通知が 1 件')));
  }));
  it('見た後は日ごと。返事の後は予約済みの分も送らない', () => run(async ({ p, register, create, tick, counters, options }) => {
    await register(); const id = await create('waiting'); await tick();
    assert.equal(await p.scheduleReminders(at(30)), 1);
    await p.markSeen(user.id, { requestId: id }, at(31));
    await tick(60);
    assert.equal(counters.sent, 1);
    await tick(1471);
    assert.equal(counters.sent, 2);
    assert.equal(await p.scheduleReminders(at(3000)), 1);
    await replyClaudeRequest(options.stores, user, id, '続き', appAuthor, at(3001), null);
    await tick(3002);
    assert.equal(counters.sent, 2);
  }));
  it('済みの依頼と見た知らせは送らない', () => run(async ({ p, register, create, tick, counters, options }) => {
    await register(); const id = await create('waiting');
    await p.sweepEvents(now);
    await p.scheduleReminders(at(120));
    await closeClaudeRequest(options.stores, user, id, at(121));
    await tick(122);
    assert.equal(counters.sent, 0);
    assert.equal((await p.status(user.id, at(122))).pending, 0);
  }));
  it('ゴールが見えなくなったら一覧にも送信にも出さない', () => run(async ({ p, register, create, options, tick, counters, status }) => {
    await register(); await create();
    await options.stores.goals.softDelete(user.id, 'goal', at(1));
    assert.deepEqual(await p.listUnseen(user.id, 10), { events: [], more: false });
    await tick(2);
    assert.equal(await status(), 'skipped');
    assert.equal(counters.sent, 0);
  }));
  it('複数台の一部だけが成功しても送信済み。例外の文を保存しない', () => run(async ({ register, create, options, tick, status }, db) => {
    await register(); await register(); await create();
    const send = options.fetch;
    let n = 0;
    options.fetch = async (url, init) => {
      if (String(url).includes('fcm.') && ++n === 1) throw new Error('private');
      return send(url, init);
    };
    await tick();
    assert.equal(n, 2);
    assert.equal(await status(), 'sent');
    if (db) assert.equal(db.sqlite.prepare('SELECT last_error FROM push_outbox').get()?.last_error, null);
  }));
  it('MCP の返事でもその依頼だけを見たことにする', () => run(async ({ p, options, create }) => {
    const id = await create('waiting');
    const keep = await create();
    await callTool(options.stores, user, 'duet', at(1), 'reply_claude_request', { request_id: id, text: '続き' });
    assert.deepEqual((await p.listUnseen(user.id, 10)).events.map((e) => e.request_id), [keep]);
    const { events } = await options.stores.requestEvents.list(user.id, { afterSeq: null, unreadOnly: true, limit: 10 });
    assert.equal(events[0]!.seen_at, at(1));
    assert.equal(events[0]!.read_at, null);
  }));
  it('リマインドの題・本文を絵文字の途中で切らない', () => run(async ({ p, register, create }) => {
    await register(); await create('waiting');
    await p.scheduleReminders(at(480));
    const rows = await p.claimDue(at(480), 5);
    assert.equal(rows.length, 1);
    const data = pushData({ ...rows[0]!, goal_title: '😀'.repeat(150), summary: '😀'.repeat(500) });
    assert.equal(data.type, 'reminder');
    assert.equal([...data.title].length, 100);
    assert.ok(data.title.startsWith('まだ返事待ち: ') && data.title.endsWith('😀'));
    assert.equal(data.body, '😀'.repeat(400));
  }));
  it('見回りで stale は 1 回、試しの通知はすべての端末に送る', () => run(async ({ register, create, tick, options, counters }) => {
    await register(); await register(); await create('running');
    await tick(16); await tick(17);
    assert.equal(counters.sent, 2);
    assert.equal((await testPush(options, user.id)).sent, 2);
    assert.equal(counters.sent, 4);
  }));
});
