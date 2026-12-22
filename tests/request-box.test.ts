import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { createSession } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores } from '../src/server/stores/types';
import { anyMachineValue, type ClaimedRequest, type ClaudeRequest, type CreatedMachine, type Machine } from '../src/shared/claude-requests';
import type { CreatedApiKey } from '../src/shared/keys';
import type { Goal } from '../src/shared/goals';
import { sqliteStores } from './today-sqlite';

// 箱（docs/request-signing.md §9）。署名なしで動く依頼は、箱を受け付けているパソコンにだけ、箱の印を付けて渡す。
// 守りそのもの（コマンドも外のファイルも使えない）は受け取り役の側にあり、receiver-rs のテストで確かめる。
const origin = 'https://xandurbolte.example';
const session = '11111111-1111-4111-8111-111111111111';
describe.each(['memory', 'D1 SQL'] as const)('箱の依頼 (%s)', (kind) => {
  let stores: Stores, app: ReturnType<typeof createApp>, fixture: ReturnType<typeof sqliteStores> | undefined;
  let cookie: string, home: CreatedMachine, office: CreatedMachine, key: CreatedApiKey, goal: Goal, now: Date;
  function api(path: string, method = 'GET', body?: unknown) {
    return app.request(`${origin}/api/${path}`, { method, headers: { Cookie: cookie, Origin: origin,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  const machine = (path: string, body: unknown, secret: string) => app.request(`${origin}/api/machine/${path}`, { method: 'POST', headers: {
    Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const boxed = { running: 0, capacity: 3, box: true }, plain = { running: 0, capacity: 3 };
  async function claim(pc: CreatedMachine, body: unknown): Promise<ClaimedRequest | null> {
    const response = await machine('claim', body, pc.secret);
    if (response.status === 204) return null;
    expect(response.status).toBe(200); return response.json();
  }
  const send = (body: Record<string, unknown>) => api(`goals/${goal.id}/claude-requests`, 'POST', { machine_id: office.machine.id, text: '相場を調べて', model: 'haiku', ...body });
  async function create(body: Record<string, unknown> = {}): Promise<ClaudeRequest> {
    const response = await send({ box: true, ...body });
    expect(response.status, await response.clone().text()).toBe(201); return (await response.json()).request;
  }
  async function refused(body: Record<string, unknown>, message: string) {
    const response = await send(body);
    expect(response.status).toBe(400); expect((await response.json()).error).toContain(message);
  }
  async function tool(name: string, args: Record<string, unknown> = {}) {
    const response = await app.request(`${origin}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${key.secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const { result } = await response.json();
    return { error: result.isError === true, text: result.content[0].text as string };
  }
  const box = async (pc: CreatedMachine) => ((await (await api('machines')).json()).machines as Machine[]).find((m) => m.id === pc.machine.id)!.box;
  beforeEach(async () => {
    now = new Date('2026-12-22T06:00:00.000Z');
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now });
    await stores.users.create({ id: 'owner', email: 'owner@example.com', password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
    cookie = `xb_session=${await createSession(stores.sessions, 'owner', now)}`;
    home = await (await api('machines', 'POST', { name: '自宅PC' })).json();
    office = await (await api('machines', 'POST', { name: '事務所PC' })).json();
    goal = (await (await api('goals', 'POST', { title: '調べもの\n偽の行', parent_id: null })).json()).goal;
    key = await (await api('keys', 'POST', { name: 'claude duet' })).json();
  });
  afterEach(() => fixture?.close());

  it('箱を受け付けると知らせたパソコンにだけ頼める。知らせが止まれば受け付けていない扱いに戻る', async () => {
    expect(await box(office)).toBe(0);
    await refused({ box: true }, '受け付けているパソコンではありません');
    await refused({ box: true, machine_id: anyMachineValue }, '受け付けているパソコンではありません');
    expect((await tool('create_claude_request', { goal_id: goal.id, machine: '事務所PC', text: '調べて', model: 'haiku', box: true })))
      .toMatchObject({ error: true, text: expect.stringContaining('受け付けているパソコンではありません') });
    expect((await machine('heartbeat', { ids: [], ...boxed }, office.secret)).status).toBe(200);
    expect([await box(office), await box(home)]).toEqual([1, 0]);
    expect((await create({ machine_id: anyMachineValue })).machine_id).toBe(office.machine.id);
    // true 以外は受け付けていない扱い。古い受け取り役（空の体）も同じ。
    for (const body of [{ ...plain, box: 'true' }, { ...plain, box: 1 }, plain, {}]) {
      await claim(office, boxed);
      expect(await box(office)).toBe(1);
      await machine('claim', body, office.secret);
      expect(await box(office)).toBe(0);
    }
  });

  it('署名を求める設定でも署名待ちにならず、箱の印と短い依頼文で渡る。ふつうの依頼は今までどおり署名待ち', async () => {
    await claim(office, boxed);
    await stores.signing.setRequired('owner', true);
    const made = await tool('create_claude_request', { goal_id: goal.id, machine: '事務所PC', text: '相場を調べて', model: 'haiku', effort: 'low', box: true });
    expect(made.error, made.text).toBe(false);
    const { request } = JSON.parse(made.text) as { request: ClaudeRequest };
    expect(request).toMatchObject({ box: 1, status: 'queued', signed_request: null });
    expect((await (await send({ text: 'ふつうの依頼' })).json()).request).toMatchObject({ box: 0, status: 'signing' });
    const claimed = await claim(office, boxed);
    expect(claimed).toMatchObject({ id: request.id, box: true, model: 'haiku', effort: 'low', signed_request: null, signed_reply: null,
      claude_session_id: null, check_command: null });
    expect(claimed!.prompt).toBe('頼んだ人: claude duet\nゴール名: 調べもの 偽の行\n頼まれたこと: 相場を調べて');
    expect(await claim(office, boxed)).toBeNull();
    const comments = await stores.goalComments.list(goal.id);
    expect(comments.some((c) => c.text.includes('・箱）: 相場を調べて'))).toBe(true);
  });

  it('箱を受け付けていない受け取り役には渡さない。ふつうの依頼の渡し方は変わらない', async () => {
    await claim(office, boxed);
    const waiting = await create();
    const usual = await create({ box: undefined, text: 'ふつう' });
    const claimed = await claim(office, plain);
    expect(claimed).toMatchObject({ id: usual.id });
    expect(claimed).not.toHaveProperty('box');
    expect(claimed!.prompt).toContain('mcp__xandurbolte__');
    expect(await claim(office, {})).toBeNull();
    expect(await claim(home, boxed)).toBeNull();
    expect((await claim(office, boxed))!.id).toBe(waiting.id);
  });

  it('返事の続きも署名なしで同じ箱へ。受け付けをやめたあとの返事は断る', async () => {
    await claim(office, boxed);
    const request = await create();
    await claim(office, boxed);
    expect((await machine(`requests/${request.id}/finish`, { status: 'waiting', result: '質問\n【返事待ち】', claude_session_id: session, error: null }, office.secret)).status).toBe(204);
    await stores.signing.setRequired('owner', true);
    expect((await (await api(`claude-requests/${request.id}/reply`, 'POST', { text: 'A で' })).json()).request).toMatchObject({ status: 'queued', box: 1 });
    expect(await claim(office, plain)).toBeNull();
    const claimed = await claim(office, boxed);
    expect(claimed).toMatchObject({ id: request.id, box: true, claude_session_id: session, prompt: '[Xandurbolte からの返事] A で' });
    expect((await machine(`requests/${request.id}/finish`, { status: 'done', result: '終わり', claude_session_id: session, error: null }, office.secret)).status).toBe(204);
    await claim(office, plain);
    const late = await api(`claude-requests/${request.id}/reply`, 'POST', { text: '続けて' });
    expect(late.status).toBe(400);
    expect((await late.json()).error).toContain('受け付けているパソコンではありません');
  });

  it('箱に入れられない頼み方は断る', async () => {
    await claim(office, boxed);
    await refused({ box: true, check_command: 'npm test' }, '確かめコマンドを付けられません');
    await refused({ box: true, text: ' \n' }, '頼む内容を書いてください');
    for (const bad of ['true', 1, null]) await refused({ box: bad }, 'true か false');
    expect((await tool('create_claude_request', { goal_id: goal.id, text: '調べて', model: 'haiku', check: 'npm test', box: true })).text).toContain('確かめコマンドを付けられません');
    expect((await stores.claudeRequests.listVisible('owner', goal.id))).toHaveLength(0);
  });

  it('「どれでも」の箱の依頼は、空いていても箱を受け付けていないパソコンには譲らない', async () => {
    await claim(office, boxed);
    await claim(home, plain);
    const first = await create({ machine_id: anyMachineValue });
    expect((await claim(office, { ...boxed, running: 1 }))!.id).toBe(first.id);
    // 箱を受け付けている空いたパソコンがあれば、今までどおり譲る。
    await claim(home, boxed);
    const second = await create({ machine_id: anyMachineValue });
    expect(await claim(office, { ...boxed, running: 1 })).toBeNull();
    expect((await claim(home, boxed))!.id).toBe(second.id);
  });

  it('グループのゴールからも同じ決まりで頼める', async () => {
    await claim(office, boxed);
    const team = (await (await api('teams', 'POST', { name: 'グループ', display_name: '本人の名' })).json()).team as { id: string };
    const shared = (await (await api(`teams/${team.id}/goals`, 'POST', { title: '共有', parent_id: null })).json()).goal as Goal;
    const path = `teams/${team.id}/goals/${shared.id}/claude-requests`;
    const body = { machine_id: office.machine.id, text: '調べて', model: 'haiku' };
    expect((await api(path, 'POST', { ...body, box: 'yes' })).status).toBe(400);
    // 箱を受け付けていても、ほかの人のパソコンには出せない（ふつうの依頼と同じ）。
    await stores.users.create({ id: 'other', email: 'other@example.com', password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
    const mine = cookie; cookie = `xb_session=${await createSession(stores.sessions, 'other', now)}`;
    const theirs: CreatedMachine = await (await api('machines', 'POST', { name: '他人のPC' })).json();
    cookie = mine;
    await claim(theirs, boxed);
    expect((await api(path, 'POST', { ...body, machine_id: theirs.machine.id, box: true })).status).toBe(404);
    expect((await send({ machine_id: theirs.machine.id, box: true })).status).toBe(404);
    const response = await api(path, 'POST', { ...body, box: true });
    expect(response.status, await response.clone().text()).toBe(201);
    expect((await claim(office, boxed))).toMatchObject({ box: true, prompt: '頼んだ人: 本人\nゴール名: 共有\n頼まれたこと: 調べて' });
  });
});
