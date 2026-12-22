import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import assert from 'node:assert/strict';
import { createApp } from '../src/server/app';
import { createSession } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores } from '../src/server/stores/types';
import { anyMachineLabel, type CreatedMachine, type OpenRequestBoard } from '../src/shared/claude-requests';
import { sha256Hex, type SigningDraft } from '../src/shared/request-signing';
import { sqliteStores } from './today-sqlite';

const key_id = 'a'.repeat(64);
const signature = btoa('x'.repeat(256)).replace(/=+$/, '');
const origin = 'https://xandurbolte.example';
const timestamp = '2026-12-19T06:00:00.000Z';

describe.each(['memory', 'D1 SQL'] as const)('依頼の状態 (%s)', (kind) => {
  let fixture: ReturnType<typeof sqliteStores> | undefined, stores: Stores, app: ReturnType<typeof createApp>;
  const background: Promise<unknown>[] = [];
  let now: Date, cookie: string, other: string, pc: CreatedMachine, ai: string, goal: string;

  function api(path: string, method = 'GET', body?: unknown, who = cookie, bearer?: string) {
    return app.request(origin + '/api/' + path, { method, headers: { Cookie: who, Origin: origin, 'Content-Type': 'application/json',
      ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  async function call(path: string, method = 'GET', body?: unknown, who = cookie, bearer?: string) {
    const response = await api(path, method, body, who, bearer);
    assert.ok(response.ok, method + ' ' + path + ' ' + response.status);
    return response.status === 204 ? null : response.json();
  }
  const machine = (path: string, body?: unknown) => call('machine/' + path, body === undefined ? 'GET' : 'POST', body, '', pc.secret);
  const enable = () => call('signing', 'PUT', { required: true });
  const drafts = async (): Promise<SigningDraft[]> => (await call('signing/drafts')).drafts;
  const create = async () =>
    (await call('goals/' + goal + '/claude-requests', 'POST', { machine_id: pc.machine.id, text: '点検😀\n\n次\n最後\n非表示の本文', model: 'sonnet', effort: 'high' })).request;
  const sign = (id: string, body: unknown) => api('claude-requests/' + id + '/signature', 'POST', body);
  const finish = (id: string) => machine('requests/' + id + '/finish', { status: 'done', result: '非表示の結果\n\n質問\n【返事待ち】', claude_session_id: crypto.randomUUID() });
  const envelope = (payload: object) => ({ payload: JSON.stringify(payload), signature, key_id });
  async function content(draft: SigningDraft) {
    const { kind, request_id, account_id, target, machine_name, goal_id, goal_title, team, requested_by, text, check_command, model, effort } = draft;
    return kind === 'request'
      ? { v: 1, kind, request_id, account_id, target, machine_name, goal_id, goal_title, team, requested_by, text, check_command, model, effort, signed_at: now.toISOString() }
      : { v: 1, kind, request_id, reply_id: crypto.randomUUID(), account_id, target, request_sha256: await sha256Hex(draft.request_payload!), text, signed_at: now.toISOString() };
  }
  async function mcp(name: string, args: object) {
    const response = await app.request(origin + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + ai, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const result = JSON.parse((await response.json()).result.content[0].text);
    assert.equal(result.message, '署名待ちです。本人が署名の端末で中身を見て署名すると動きます。');
    assert.equal(result.request.status, 'signing');
    return result.request.id as string;
  }

  beforeEach(async () => {
    now = new Date(timestamp);
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now, background: (task) => background.push(task) });
    for (const id of ['owner', 'other']) await stores.users.create({ id, email: id + '@example.com', password_hash: '', password_salt: '', password_iterations: 100000, created_at: timestamp });
    cookie = 'xb_session=' + await createSession(stores.sessions, 'owner', now);
    other = 'xb_session=' + await createSession(stores.sessions, 'other', now);
    goal = (await call('goals', 'POST', { title: '点検' })).goal.id;
    pc = await call('machines', 'POST', { name: '自宅' });
    ai = (await call('keys', 'POST', { name: 'AI' })).secret;
  });
  afterEach(async () => {
    await Promise.all(background.splice(0));
    fixture?.close();
  });

  const path = 'claude-requests/open';
  async function board(): Promise<OpenRequestBoard> {
    const data = await call(path);
    expect(JSON.stringify(data)).not.toMatch(/signed_request|signed_reply|payload|非表示/);
    return data;
  }
  it('見たあとも残り、署名・受け取り・質問・返事の順に移る', async () => {
    await enable();
    const { id } = await create();
    const first = await board();
    expect(first.checked_at).toBe(timestamp);
    expect(first.requests).toEqual([{ id, goal_id: goal, goal_title: '点検', team_id: null, machine_name: '自宅',
      status: 'signing', written_by: '本人', written_via: 'app', summary: '点検😀\n次\n最後…', since: timestamp,
      is_reply: false, stale_notified_at: null }]);
    await call('push/seen', 'POST', { request_id: id });
    expect(await board()).toEqual(first);
    expect((await sign(id, envelope(await content((await drafts())[0]!)))).status).toBe(200);
    expect((await board()).requests[0]).toMatchObject({ status: 'queued', written_by: null, written_via: null, summary: '' });
    now = new Date(now.getTime() + 60_000);
    await machine('claim', { running: 0 });
    expect((await board()).requests[0]).toMatchObject({ status: 'running', since: now.toISOString(), summary: '' });
    await finish(id);
    expect((await board()).requests[0]).toMatchObject({ status: 'waiting', summary: '質問' });
    await mcp('reply_claude_request', { request_id: id, text: '答え' });
    expect((await board()).requests[0]).toMatchObject({ status: 'signing', is_reply: true, written_by: 'AI', written_via: 'ai', summary: '答え' });
    expect((await sign(id, envelope(await content((await drafts())[0]!)))).status).toBe(200);
    expect((await board()).requests[0]).toMatchObject({ status: 'queued', is_reply: true });
    await machine('claim', {});
    await finish(id);
    await call('claude-requests/' + id + '/close', 'POST', {});
    expect((await board()).requests).toEqual([]);
  });

  // 枠の「書いた人・宛先・文の頭」が、署名の画面に出る物（下書き）と食い違うと、別の物に署名させてしまう。
  async function sameAsDrafts() {
    const rows = (await board()).requests.filter((r) => r.status === 'signing'), signs = await drafts();
    expect(rows.map((r) => r.id)).toEqual(signs.map((d) => d.request_id));
    rows.forEach((row, i) => {
      const d = signs[i]!;
      expect([row.written_by, row.written_via, row.machine_name, row.is_reply]).toEqual([d.written_by, d.written_via, d.machine_name, d.kind === 'reply']);
      const head = row.summary.replace(/…$/, '').split('\n');
      expect(d.text.split('\n').filter((line) => line.trim()).slice(0, head.length).map((line) => line.trim())).toEqual(head);
    });
    return rows;
  }
  it('署名待ちの中身は、署名の画面に出る下書きと同じ', async () => {
    // 署名を求める前に AI が頼んで終わった依頼。本人が返事をすると、AI の元の依頼とまとめて 1 件の依頼に署名する。
    const made = await app.request(origin + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + ai, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_claude_request', arguments: { goal_id: goal, machine: '自宅', text: 'AI の依頼', model: 'sonnet' } } }) });
    const legacy = JSON.parse((await made.json()).result.content[0].text).request.id as string;
    await machine('claim', {});
    await finish(legacy);
    await enable();
    await call('claude-requests/' + legacy + '/reply', 'POST', { text: '本人の返事' });
    const [merged] = await sameAsDrafts();
    expect(merged).toMatchObject({ id: legacy, is_reply: false, written_by: 'AI', written_via: 'ai' });
    expect(merged!.summary).toMatch(/^前の依頼への返事です.*\n本人の返事\n.*元の依頼.*…$/);
    // ふつうの依頼・「どれでも」の依頼・返事が混ざっても同じ。同じ時刻に入った物の並びも同じ。
    await create();
    await call('goals/' + goal + '/claude-requests', 'POST', { machine_id: 'any', text: 'どれでも', model: 'sonnet' });
    expect((await sameAsDrafts()).map((r) => r.machine_name)).toContain(anyMachineLabel);
  });

  it('取り消し・完了で消える', async () => {
    await call('claude-requests/' + (await create()).id + '/cancel', 'POST', {});
    expect((await board()).requests).toEqual([]);
    const { id } = await create();
    await machine('claim', {});
    await machine('requests/' + id + '/finish', { status: 'done', result: '完了', claude_session_id: crypto.randomUUID() });
    expect((await board()).requests).toEqual([]);
  });

  it('状態別に新しい50件まで返し、総数は減らさない', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 51; i++) ids.push((await create()).id);
    await enable();
    const { id } = await create();
    const data = await board();
    expect(data.counts).toEqual({ signing: 1, queued: 51, running: 0, waiting: 0 });
    expect(data.requests.map((r) => r.id)).toEqual([id, ...ids.reverse().slice(0, 50)]);
  });

  it('同じグループの仲間の依頼は出ず、グループを抜けた人には自分の依頼も出ない', async () => {
    const { team } = await call('teams', 'POST', { name: '家族', display_name: '私' });
    const { secret } = await call('teams/' + team.id + '/invitations', 'POST', { role: 'editor' });
    await call('invitations/accept', 'POST', { token: secret, display_name: '家の人' }, other);
    const shared = (await call('teams/' + team.id + '/goals', 'POST', { title: '買い物', parent_id: null })).goal.id;
    const ask = async (who: string, machine_id: string) => (await call('teams/' + team.id + '/goals/' + shared + '/claude-requests', 'POST',
      { machine_id, text: '作業', model: 'sonnet' }, who)).request.id as string;
    const mine = await ask(cookie, pc.machine.id);
    const theirs = await ask(other, (await call('machines', 'POST', { name: '家の人のPC' }, other)).machine.id);
    const seen = async (who: string) => (await call(path, 'GET', undefined, who) as OpenRequestBoard).requests.map((r) => [r.id, r.team_id]);
    expect(await seen(cookie)).toEqual([[mine, team.id]]);
    expect(await seen(other)).toEqual([[theirs, team.id]]);
    // 「見るだけ」になった人には、進められない署名待ちを出さない（出すと、進められる物が枠から押し出される）。動いている・順番待ちは残る。
    await call('signing', 'PUT', { required: true }, other);
    await ask(other, (await call('machines', 'GET', undefined, other)).machines[0].id);
    expect(await seen(other)).toHaveLength(2);
    await call('teams/' + team.id + '/members/other', 'PATCH', { role: 'viewer' });
    expect(await seen(other)).toEqual([[theirs, team.id]]);
    await call('teams/' + team.id + '/members/other', 'DELETE');
    expect(await seen(other)).toEqual([]);
    expect(await seen(cookie)).toEqual([[mine, team.id]]);
  });

  it('本人の画面だけに見え、消したゴールは出ない', async () => {
    await create();
    expect((await board()).requests).toHaveLength(1);
    expect((await call(path, 'GET', undefined, other)).requests).toEqual([]);
    expect((await api(path, 'GET', undefined, '')).status).toBe(401);
    expect((await api(path, 'GET', undefined, '', ai)).status).toBe(401);
    await stores.goals.softDelete('owner', goal, timestamp);
    expect((await board()).requests).toEqual([]);
  });
});
