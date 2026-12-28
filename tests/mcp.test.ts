import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app';
import { createMemoryStores } from '../src/server/stores/memory';
import { createSession } from '../src/server/session';
import { hashApiKey } from '../src/server/keys';
import { callTool, type GoalWriteResult, ToolFailure } from '../src/server/mcp-tools';
import type { Stores } from '../src/server/stores/types';
import type { CreatedApiKey } from '../src/shared/keys';
import type { CreatedMachine } from '../src/shared/claude-requests';
import type { Goal, GoalSummary, GoalComment } from '../src/shared/goals';
import type { TodayTodo } from '../src/shared/today';
import { sqliteStores } from './today-sqlite';
import { seedGoalBoundaries } from './goal-boundaries';

const origin = 'https://xandurbolte.example';
describe.each(['memory', 'D1 SQL'] as const)('AI の口 (%s)', (kind) => {
  let stores: Stores;
  let app: ReturnType<typeof createApp>;
  let fixture: ReturnType<typeof sqliteStores> | undefined;
  let ownerCookie: string;
  let otherCookie: string;
  let credential: CreatedApiKey;
  let now: Date;
  beforeEach(async () => {
    now = new Date('2026-11-02T00:00:00.000Z');
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now });
    for (const id of ['owner', 'other']) await stores.users.create({ id, email: `${id}@example.com`,
      password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
    ownerCookie = `xb_session=${await createSession(stores.sessions, 'owner', now)}`;
    otherCookie = `xb_session=${await createSession(stores.sessions, 'other', now)}`;
    credential = await newKey();
  });
  afterEach(() => { vi.restoreAllMocks(); fixture?.close(); });
  function api(path: string, method = 'GET', body?: unknown, cookie = ownerCookie, headers: Record<string, string> = {}) {
    return app.request(`${origin}/api/${path}`, { method, headers: { Cookie: cookie, Origin: origin,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  async function newKey(name = '試験の Claude Code', cookie = ownerCookie): Promise<CreatedApiKey> {
    const response = await api('keys', 'POST', { name }, cookie);
    expect(response.status).toBe(201);
    return response.json();
  }
  function send(body: unknown, headers: Record<string, string> = {}) {
    return app.request(`${origin}/mcp`, { method: 'POST', headers: {
      Authorization: `Bearer ${credential.secret}`, 'Content-Type': 'application/json', ...headers,
    }, body: JSON.stringify(body) });
  }
  const rpc = (method: string, params?: unknown) => send({ jsonrpc: '2.0', id: 1, method, ...(params === undefined ? {} : { params }) });
  async function call(name: string, args: Record<string, unknown> = {}) {
    const response = await rpc('tools/call', { name, arguments: args });
    expect(response.status).toBe(200);
    return response.json();
  }
  async function value(name: string, args: Record<string, unknown> = {}) {
    const data = await call(name, args);
    expect(data.error).toBeUndefined();
    expect(data.result.isError).toBeUndefined();
    expect(data.result.content).toHaveLength(1);
    expect(data.result.content[0].type).toBe('text');
    return JSON.parse(data.result.content[0].text);
  }
  async function create(args: Record<string, unknown> = {}): Promise<GoalWriteResult> { return (await value('create_goal', { title: 'ゴール', ...args })).goal; }
  async function humanGoal(title = '人のゴール', parent_id: string | null = null, cookie = ownerCookie): Promise<Goal> {
    return (await (await api('goals', 'POST', { title, parent_id }, cookie)).json()).goal;
  }

  it('鍵の権限・期限は指定した型と日数だけ受け取る', async () => {
    for (const fields of [{ can_request: null }, { can_request: 1 }, { can_request: 'false' },
      { expires_days: '30' }, { expires_days: 0 }, { expires_days: 31 }, { expires_days: true }]) {
      expect((await api('keys', 'POST', { name: '試験', ...fields })).status).toBe(400);
    }
    expect(await stores.apiKeys.listActive('owner')).toEqual([credential.key]);
    for (const days of [30, 90, 365, null]) {
      const response = await api('keys', 'POST', { name: '試験', can_request: true, expires_days: days });
      expect(response.status).toBe(201);
      const { key } = await response.json();
      expect(key).toMatchObject({ can_request: 1, expires_at: days && new Date(+now + days * 86_400_000).toISOString() });
      await api('keys/' + key.id, 'DELETE');
    }
  });

  it('読み書きだけの鍵はゴールを扱えるが、依頼・返事・登録は引数の検証前に断る', async () => {
    credential = await (await api('keys', 'POST', { name: '制限', can_request: false })).json();
    expect(credential.key).toMatchObject({ can_request: 0, expires_at: null });
    const goal = await create();
    expect((await value('get_goal', { goal_id: goal.id })).goal.title).toBe('ゴール');
    const owner = (await stores.users.findById('owner'))!;
    const names = (await (await rpc('tools/list')).json()).result.tools.map((t: { name: string }) => t.name);
    for (const name of ['create_claude_request', 'reply_claude_request', 'register_machine']) {
      expect(names).not.toContain(name);
      await expect(callTool(stores, owner, '制限', now.toISOString(), name, {}, { canRequest: false })).rejects.toBeInstanceOf(ToolFailure);
      const denied = await call(name);
      expect(denied.result.isError).toBe(true);
      expect(denied.result.content[0].text).toContain('この鍵は読み書きだけの鍵');
    }
    expect((await call('register_machine', { name: 'PC' })).result.isError).toBe(true);
    expect(await value('list_machines')).toEqual({ machines: [] });
    expect(await value('list_claude_requests')).toEqual({ requests: [] });
  });

  it('期限の直前まで通り、期限ちょうどからは利用時刻を更新しない', async () => {
    credential = await (await api('keys', 'POST', { name: '期限', expires_days: 30 })).json();
    now = new Date(Date.parse(credential.key.expires_at!) - 1);
    expect((await rpc('tools/list')).status).toBe(200);
    const touch = vi.spyOn(stores.apiKeys, 'touch');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 2; i++) {
      now = new Date(+now + 1);
      const response = await rpc('tools/list');
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'この鍵は期限が切れています。Yuirelay の「AI の口」で新しい鍵を作ってください。' });
    }
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ reason: 'key_expired' }));
    expect(touch).not.toHaveBeenCalled();
  });

  it('register_machineは鍵を一度返し、SHA-256だけ保存し、一覧に出てclaimできる', async () => {
    const save = vi.spyOn(stores.machines, 'create');
    const created: CreatedMachine = await value('register_machine', { name: '  自分のPC 😀  ' });
    expect(/^xbm_[A-Za-z0-9_-]{43}$/.test(created.secret)).toBe(true);
    expect(created.machine).toEqual({ id: expect.any(String), name: '自分のPC 😀', created_at: now.toISOString(),
      last_seen_at: null, paused: 0, revoked_at: null, running_count: 0, capacity: 1, box: 0, vouch: 0 });
    expect(save).toHaveBeenCalledTimes(1);
    const stored = save.mock.calls[0]![0];
    expect(Object.keys(stored).sort()).toEqual(['id', 'user_id', 'name', 'key_hash', 'created_by_key_id', 'created_at', 'last_seen_at', 'paused', 'revoked_at', 'running_count', 'capacity', 'box', 'vouch'].sort());
    expect(stored.user_id).toBe('owner');
    expect(stored.created_by_key_id).toBe(credential.key.id);
    expect(/^[a-f0-9]{64}$/.test(stored.key_hash)).toBe(true);
    expect(stored.key_hash === await hashApiKey(created.secret)).toBe(true);
    expect(JSON.stringify(stored).includes(created.secret)).toBe(false);
    expect(await stores.machines.findActiveByHash(await hashApiKey(created.secret))).toEqual(fixture ? { ...stored, guard_key: null, guard_at: null } : stored);
    if (fixture) expect(JSON.stringify(fixture.sqlite.prepare('SELECT * FROM machines').all()).includes(created.secret)).toBe(false);
    expect(await value('list_machines')).toEqual({ machines: [created.machine] });
    expect(await (await api('machines')).json()).toEqual({ machines: [created.machine] });
    expect(await (await api('machines', 'GET', undefined, otherCookie)).json()).toEqual({ machines: [] });
    const claim = await app.request(`${origin}/api/machine/claim`, { method: 'POST', headers: {
      Authorization: `Bearer ${created.secret}`, 'Content-Type': 'application/json',
    }, body: '{}' });
    expect(claim.status).toBe(204);
  });

  it('AI の鍵を取り消すと、その鍵で足したパソコンだけが両方の一覧から消え、claim も通らない', async () => {
    const linked: CreatedMachine = await value('register_machine', { name: 'AI の PC' });
    const screen: CreatedMachine = await (await api('machines', 'POST', { name: '画面の PC' })).json();
    expect((await stores.machines.find('owner', screen.machine.id))?.created_by_key_id).toBeNull();
    const keyId = credential.key.id;
    credential = await newKey('別の AI');
    const other: CreatedMachine = await value('register_machine', { name: '別の AI の PC' });
    expect((await api(`keys/${keyId}`, 'DELETE')).status).toBe(204);
    expect((await stores.machines.find('owner', linked.machine.id))?.revoked_at).toBe(now.toISOString());
    for (const list of [await value('list_machines'), await (await api('machines')).json()]) {
      expect(list.machines).toHaveLength(2);
      expect(list.machines).toEqual(expect.arrayContaining([screen.machine, other.machine]));
    }
    const claim = (pc: CreatedMachine) => app.request(`${origin}/api/machine/claim`, { method: 'POST',
      headers: { Authorization: `Bearer ${pc.secret}`, 'Content-Type': 'application/json' }, body: '{}' });
    expect((await claim(linked)).status).toBe(401);
    expect((await claim(screen)).status).toBe(204);
    expect((await claim(other)).status).toBe(204);
  });

  if (kind === 'D1 SQL') it('AI の鍵だけを SQL で取り消してもパソコンの鍵は通らない', async () => {
    const pc: CreatedMachine = await value('register_machine', { name: 'PC' });
    fixture!.sqlite.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ?').run(now.toISOString(), credential.key.id);
    expect((await stores.machines.find('owner', pc.machine.id))?.revoked_at).toBeNull();
    expect(await stores.machines.findActiveByHash(await hashApiKey(pc.secret))).toBeNull();
  });

  it('register_machineの同名は画面と共通で拒否し、取り消した名前もisError', async () => {
    const created: CreatedMachine = await value('register_machine', { name: '同じPC' });
    expect((await api('machines', 'POST', { name: '同じPC' })).status).toBe(400);
    for (const revoked of [false, true]) {
      if (revoked) expect((await api(`machines/${created.machine.id}`, 'DELETE')).status).toBe(204);
      const duplicate = await call('register_machine', { name: '  同じPC  ' });
      expect(duplicate.error).toBeUndefined();
      expect(duplicate.result).toEqual({ isError: true, content: [{ type: 'text',
        text: JSON.stringify({ error: 'この名前は使われています。別の名前を付けてください。' }) }] });
    }
    expect((await api('machines', 'POST', { name: '同じPC' }, otherCookie)).status).toBe(201);
  });

  it('register_machineの名前・型・余分な引数の違反は-32602で保存しない', async () => {
    const save = vi.spyOn(stores.machines, 'create');
    for (const args of [{}, { name: 'PC', extra: true }, ...['', ' \n ', '名'.repeat(65), '😀'.repeat(65), '名\0', 1, null].map((name) => ({ name }))]) {
      const result = await call('register_machine', args);
      expect(result.error.code).toBe(-32602);
      expect(result.result).toBeUndefined();
    }
    expect(save).not.toHaveBeenCalled();
  });

  it('register_machineは前後の空白を除いて1文字と64文字のUnicode名を受け付ける', async () => {
    for (const name of ['あ', '😀'.repeat(64)]) {
      const created: CreatedMachine = await value('register_machine', { name: `  ${name}  ` });
      expect(created.machine.name).toBe(name);
    }
  });

  it('鍵は一度だけ返し、保管庫にはSHA-256だけを渡す。自分の一覧に秘密やhashを含めない', async () => {
    const save = vi.spyOn(stores.apiKeys, 'create');
    const created = await newKey('  名前 😀  ');
    expect(/^xbk_[A-Za-z0-9_-]{43}$/.test(created.secret)).toBe(true);
    expect(created.secret === credential.secret).toBe(false);
    expect(created.key).toEqual({ id: expect.any(String), name: '名前 😀', created_at: now.toISOString(), last_used_at: null, can_request: 1, expires_at: null, machine_id: null });
    const stored = save.mock.calls[0]![0];
    expect(Object.keys(stored).sort()).toEqual(['id', 'user_id', 'name', 'key_hash', 'created_at', 'last_used_at', 'can_request', 'expires_at', 'machine_id', 'revoked_at'].sort());
    expect(JSON.stringify(stored).includes(created.secret)).toBe(false);
    expect(/^[a-f0-9]{64}$/.test(stored.key_hash)).toBe(true);
    expect(stored.key_hash === await hashApiKey(created.secret)).toBe(true);
    if (fixture) expect(JSON.stringify(fixture.sqlite.prepare('SELECT * FROM api_keys').all()).includes(created.secret)).toBe(false);
    const listing = await (await api('keys')).json();
    expect(listing.keys).toHaveLength(2);
    for (const key of listing.keys) expect(Object.keys(key).sort()).toEqual(['id', 'name', 'created_at', 'last_used_at', 'can_request', 'expires_at', 'machine_id'].sort());
    expect((await (await api('keys', 'GET', undefined, otherCookie)).json()).keys).toEqual([]);
    expect((await api(`keys/${created.key.id}`, 'DELETE')).status).toBe(204);
    expect((await (await api('keys')).json()).keys).toEqual([credential.key]);
  });

  it('他人の鍵・存在しない鍵は取り消せず、2度目の取り消しも404', async () => {
    const other = await newKey('別の鍵', otherCookie);
    for (const id of [other.key.id, 'missing']) expect((await api(`keys/${id}`, 'DELETE')).status).toBe(404);
    expect(await stores.apiKeys.findActiveByHash(await hashApiKey(other.secret))).not.toBeNull();
    expect((await api(`keys/${credential.key.id}`, 'DELETE')).status).toBe(204);
    expect((await api(`keys/${credential.key.id}`, 'DELETE')).status).toBe(404);
  });

  it('鍵管理にもログイン・期限・Origin・JSON・名前の検査が効く', async () => {
    const expired = `xb_session=${await createSession(stores.sessions, 'owner', new Date('2026-01-01T00:00:00Z'))}`;
    for (const cookie of ['', expired]) for (const [path, method, body] of [
      ['keys', 'GET', undefined], ['keys', 'POST', { name: '鍵' }], [`keys/${credential.key.id}`, 'DELETE', undefined],
    ] as const) expect((await api(path, method, body, cookie)).status).toBe(401);
    for (const [path, method, body] of [['keys', 'POST', { name: '鍵' }], [`keys/${credential.key.id}`, 'DELETE', {}]] as const) {
      for (const Origin of ['https://other.example', 'null']) expect((await api(path, method, body, ownerCookie, { Origin })).status).toBe(403);
      expect((await api(path, method, body, ownerCookie, { 'Content-Type': 'text/plain' })).status).toBe(415);
    }
    for (const name of ['', ' \n ', '名'.repeat(65), '名\0', 1, null]) expect((await api('keys', 'POST', { name })).status).toBe(400);
    expect((await api('keys', 'POST', { name: '😀'.repeat(64) })).status).toBe(201);
    expect((await api(`keys/${credential.key.id}`, 'DELETE', undefined, ownerCookie, { 'Content-Type': 'text/plain' })).status).toBe(204);
  });

  it('鍵なし・不正・別方式・取り消した鍵は401、Bearer challengeを返す', async () => {
    const wrong = await newKey();
    await api(`keys/${wrong.key.id}`, 'DELETE');
    const random = `xbk_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
    for (const Authorization of ['', `Bearer ${random}`, `Basic ${credential.secret}`, `Bearer ${wrong.secret}`]) {
      const response = await send({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization, Cookie: ownerCookie });
      expect(response.status).toBe(401);
      expect(response.headers.get('WWW-Authenticate')).toBe('Bearer');
    }
  });

  it('使うたびにlast_used_atが進み、同じOriginは受理、他のOriginは403', async () => {
    expect((await (await api('keys')).json()).keys[0].last_used_at).toBeNull();
    now = new Date('2026-11-02T01:02:03Z');
    expect((await rpc('ping')).status).toBe(200);
    expect((await (await api('keys')).json()).keys[0].last_used_at).toBe(now.toISOString());
    now = new Date('2026-11-02T02:02:03Z');
    expect((await send({ jsonrpc: '2.0', id: 2, method: 'ping' }, { Origin: origin })).status).toBe(200);
    expect((await (await api('keys')).json()).keys[0].last_used_at).toBe(now.toISOString());
    for (const Origin of ['https://other.example', 'null']) expect((await send({ jsonrpc: '2.0', id: 3, method: 'ping' }, { Origin })).status).toBe(403);
  });

  it('initializeの版交渉・capabilities・serverInfo、sessionを発行しない', async () => {
    for (const protocolVersion of ['2025-06-18', '2025-03-26', '2024-11-05', 'unknown']) {
      const response = await rpc('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '1' } });
      expect(response.headers.get('Content-Type')).toContain('application/json');
      expect(response.headers.get('Mcp-Session-Id')).toBeNull();
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.json()).toEqual({ jsonrpc: '2.0', id: 1, result: {
        protocolVersion: protocolVersion === 'unknown' ? '2025-06-18' : protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'xandurbolte', title: 'Yuirelay', version: '1.0.0' },
        instructions: 'Yuirelay（ユイリレー。前の名前は Xandurbolte・サンダーボルト）のゴール・今日のToDo・コメント・Claude への依頼を読み書きする道具です。「Yuirelay」「サンダーボルト」と言われたら、この道具を使ってください。',
      } });
    }
    expect((await (await rpc('initialize', {})).json()).result.protocolVersion).toBe('2025-06-18');
  });

  it('pingは空object、notificationsは202で本文なし、GET・DELETEは405', async () => {
    expect(await (await rpc('ping')).json()).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
    for (const method of ['notifications/initialized', 'notifications/cancelled', 'notifications/unknown']) {
      const response = await send({ jsonrpc: '2.0', method });
      expect(response.status).toBe(202);
      expect(await response.text()).toBe('');
      expect(response.headers.get('Mcp-Session-Id')).toBeNull();
    }
    for (const method of ['GET', 'DELETE', 'PUT']) {
      const response = await app.request(`${origin}/mcp`, { method });
      expect(response.status).toBe(405);
      expect(response.headers.get('Allow')).toBe('POST');
      expect(response.headers.get('Content-Type')).toContain('application/json');
    }
  });

  it('tools/listに29道具のJSON Schemaと日本語説明があり、消す道具はない', async () => {
    const data = await (await rpc('tools/list')).json();
    expect(data.jsonrpc).toBe('2.0');
    expect(data.id).toBe(1);
    const names: string[] = data.result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toHaveLength(30);
    expect(names).toEqual(['list_today_todos', 'list_teams', 'get_goal', 'get_goal_tree', 'search_goals', 'list_comments', 'create_goal', 'update_goal', 'write_goal_body', 'complete_goal', 'add_comment', 'add_today_todo', 'remove_today_todo', 'list_machines', 'register_machine', 'create_claude_request', 'list_claude_requests', 'list_team_messages', 'post_team_message', 'list_team_minutes', 'get_team_minutes', 'write_team_minutes', 'reply_claude_request', 'list_request_events', 'mark_request_events_read', 'get_request_overview', 'get_signing_gist', 'ask_grok', 'get_grok_reply', 'answer_grok_question']);
    expect(data.result.tools.find((tool: { name: string }) => tool.name === 'register_machine')).toMatchObject({
      description: expect.stringContaining('鍵は 1 回だけ返る。会話・記録・コメントに書かない'),
      inputSchema: { properties: { name: { type: 'string', minLength: 1, maxLength: 64 } }, required: ['name'] },
    });
    expect(names.some((name) => /delete|destroy/.test(name))).toBe(false);
    for (const tool of data.result.tools) {
      expect(tool.description).toMatch(/[ぁ-んァ-ヶ一-龠]/);
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.inputSchema.additionalProperties).toBe(false);
      for (const field of Object.values(tool.inputSchema.properties) as { description: string }[]) expect(field.description).toMatch(/[ぁ-んァ-ヶ一-龠]/);
    }
  });

  it('壊れたJSONは-32700、配列・不正envelopeは-32600、未知methodは-32601', async () => {
    const malformed = await app.request(`${origin}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${credential.secret}`, 'Content-Type': 'application/json' }, body: '{' });
    expect(await malformed.json()).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32700 } });
    for (const data of [[], [{ jsonrpc: '2.0', id: 1, method: 'ping' }], null, 5, {}, { jsonrpc: '1.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: {}, method: 'ping' }]) {
      expect((await (await send(data)).json()).error.code).toBe(-32600);
    }
    expect(await (await send({ jsonrpc: '2.0', id: 'request-id', method: 'missing' })).json()).toMatchObject({ id: 'request-id', error: { code: -32601 } });
    expect((await (await send({ jsonrpc: '2.0', id: 0, method: 'ping' })).json()).id).toBe(0);
  });

  it('知らない道具・引数の型・範囲・状態・期限・余計な欄は-32602', async () => {
    const cases: [string, unknown][] = [
      ['unknown', {}], ['get_goal', {}], ['get_goal', { goal_id: '' }], ['get_goal', []], ['get_goal', null],
      ['get_goal_tree', { max_depth: 0 }], ['get_goal_tree', { max_depth: 21 }], ['get_goal_tree', { max_depth: 1.5 }],
      ['search_goals', { query: '' }], ['search_goals', { query: '字'.repeat(101) }], ['search_goals', { query: '文', limit: 51 }],
      ['search_goals', { query: '文', limit: 0 }], ['list_today_todos', { include_completed_today: 'true' }],
      ['create_goal', { title: ' \n ' }], ['create_goal', { title: '字'.repeat(129) }], ['create_goal', { title: '文', ideal: '字'.repeat(4001) }],
      ['create_goal', { title: '文', body: '字'.repeat(100001) }], ['create_goal', { title: '文', completed: 1 }],
      ['create_goal', { title: '文', status: 'done' }], ['create_goal', { title: '文', due_date: '2026-02-29' }],
      ['update_goal', { goal_id: 'id', due_date: '0000-01-01' }], ['update_goal', { goal_id: 'id', completed: true }],
      ['update_goal', { goal_id: 'id', body: '' }], ['update_goal', { goal_id: 'id', last_ai_name: '偽装' }],
      ['write_goal_body', { goal_id: 'id', mode: 'unknown', markdown: '' }], ['write_goal_body', { goal_id: 'id', mode: 'append', markdown: 1 }],
      ['add_comment', { goal_id: 'id', text: ' \n ' }], ['add_comment', { goal_id: 'id', text: '字'.repeat(4001) }],
      ['complete_goal', { goal_id: 'id', undo: null }], ['get_goal', { goal_id: 'id', extra: true }],
    ];
    for (const [name, args] of cases) expect((await (await rpc('tools/call', { name, arguments: args })).json()).error.code).toBe(-32602);
    expect((await (await rpc('tools/call', {})).json()).error.code).toBe(-32602);
  });

  it('全項目を持つゴールを作り、更新・完了と取消・コメント・ToDoの全道具が動く', async () => {
    const root = await create({ title: '  親  ', ideal: '理想', body: '# 本文', status: 'doing', due_date: '2028-02-29', completed: true });
    expect(root).toMatchObject({ title: '親', status: 'doing', due_date: '2028-02-29', completed_at: now.toISOString(), last_ai_name: credential.key.name, last_ai_at: now.toISOString() });
    expect((await value('get_goal', { goal_id: root.id })).goal).toMatchObject({ ideal: '理想', body: '# 本文' });
    await value('complete_goal', { goal_id: root.id, undo: true });
    await value('add_today_todo', { goal_id: root.id });
    const child = await create({ parent_id: root.id, title: '子' });
    const grandchild = await create({ parent_id: child.id, title: '孫' });
    expect((await value('list_today_todos')).todos.map((todo: TodayTodo) => todo.goal_id)).toEqual([root.id, child.id, grandchild.id]);
    await value('update_goal', { goal_id: child.id, title: '変更', ideal: '新しい理想', status: 'doing', due_date: '2026-11-30' });
    const updated = (await value('update_goal', { goal_id: child.id, due_date: null })).goal;
    expect(updated).toMatchObject({ title: '変更', status: 'doing', due_date: null });
    expect((await value('get_goal', { goal_id: child.id })).goal.ideal).toBe('新しい理想');
    const comment = (await value('add_comment', { goal_id: child.id, text: '  コメント  ' })).comment;
    expect(comment).toMatchObject({ text: 'コメント', ai_name: credential.key.name });
    expect((await value('list_comments', { goal_id: child.id })).comments).toEqual([comment]);
    const detail = await value('get_goal', { goal_id: child.id });
    expect(detail.goal).toMatchObject({ id: child.id, ideal: '新しい理想', body: '', last_ai_name: credential.key.name });
    expect(detail.parent_path.map((goal: GoalSummary) => goal.id)).toEqual([root.id]);
    expect(detail.children.map((goal: GoalSummary) => goal.id)).toEqual([grandchild.id]);
    expect(detail.comments).toEqual([comment]);
    expect(detail.in_today).toBe(true);
    const before = (await value('list_today_todos')).todos;
    await value('add_today_todo', { goal_id: child.id });
    expect((await value('list_today_todos')).todos).toEqual(before);
    expect((await value('complete_goal', { goal_id: child.id })).goal.completed_at).toBe(now.toISOString());
    expect((await value('complete_goal', { goal_id: child.id, undo: true })).goal.completed_at).toBeNull();
    expect(await value('remove_today_todo', { goal_id: child.id })).toEqual({ removed: true });
    expect((await value('get_goal', { goal_id: child.id })).in_today).toBe(false);
    expect((await call('remove_today_todo', { goal_id: child.id })).result.isError).toBe(true);
  });

  it('4つの書き込みは全文を含まない1000文字未満の結果と保存後のUnicode文字数を返し、get_goalは全文を返す', async () => {
    const initialIdeal = '理'.repeat(3999) + '😀';
    const updatedIdeal = '更新した理想🚀';
    const initialBody = '文'.repeat(98999) + '😀';
    const appendedBody = `${initialBody}\n\n追記🚀`;
    const replacedBody = '替'.repeat(99499) + '🚀';
    const steps = [
      { name: 'create_goal', args: { title: '短い返事', ideal: initialIdeal, body: initialBody },
        ideal: initialIdeal, body: initialBody, idealLength: 4000, bodyLength: 99000, completed: false },
      { name: 'update_goal', args: { ideal: updatedIdeal },
        ideal: updatedIdeal, body: initialBody, idealLength: 7, bodyLength: 99000, completed: false },
      { name: 'write_goal_body', args: { mode: 'append', markdown: '追記🚀' },
        ideal: updatedIdeal, body: appendedBody, idealLength: 7, bodyLength: 99005, completed: false },
      { name: 'write_goal_body', args: { mode: 'replace', markdown: replacedBody },
        ideal: updatedIdeal, body: replacedBody, idealLength: 7, bodyLength: 99500, completed: false },
      { name: 'complete_goal', args: {},
        ideal: updatedIdeal, body: replacedBody, idealLength: 7, bodyLength: 99500, completed: true },
      { name: 'complete_goal', args: { undo: true },
        ideal: updatedIdeal, body: replacedBody, idealLength: 7, bodyLength: 99500, completed: false },
    ];
    let goalId: string | undefined;
    for (const step of steps) {
      now = new Date(now.getTime() + 1000);
      const response = await call(step.name, { ...(goalId === undefined ? {} : { goal_id: goalId }), ...step.args });
      expect(response.error).toBeUndefined();
      expect(response.result.isError).toBeUndefined();
      expect(response.result.content).toHaveLength(1);
      expect(response.result.content[0].type).toBe('text');
      const text: string = response.result.content[0].text;
      expect(text.length).toBeLessThan(1000);
      const result: { goal: GoalWriteResult } = JSON.parse(text);
      expect(result.goal).not.toHaveProperty('ideal');
      expect(result.goal).not.toHaveProperty('body');
      goalId = result.goal.id;
      const saved = await stores.goals.findVisible('owner', goalId);
      expect(saved).not.toBeNull();
      const { ideal, body, ...summary } = saved!;
      expect(ideal).toBe(step.ideal);
      expect(body).toBe(step.body);
      expect(summary.completed_at).toBe(step.completed ? now.toISOString() : null);
      expect([...ideal]).toHaveLength(step.idealLength);
      expect([...body]).toHaveLength(step.bodyLength);
      expect([...body].length).toBeGreaterThanOrEqual(99000);
      expect(result).toEqual({ goal: { ...summary, ideal_length: step.idealLength, body_length: step.bodyLength } });
      // Compare JSON-escaped strings too, so newlines in appended Markdown cannot hide a full-text leak.
      for (const content of [ideal, body]) expect(text).not.toContain(JSON.stringify(content).slice(1, -1));
      expect((await value('get_goal', { goal_id: goalId })).goal).toEqual(saved);
    }
  });

  it('木の根・深さ・完了指定、名前・理想・本文の検索と親の道筋・件数', async () => {
    const root = await create({ title: '検索 親' });
    const child = await create({ title: '子', parent_id: root.id, ideal: '検索 理想' });
    const grandchild = await create({ title: '孫', parent_id: child.id, body: '検索 本文' });
    const completed = await create({ title: '検索 完了', completed: true });
    expect((await value('get_goal_tree')).goals[0].children[0].children[0].id).toBe(grandchild.id);
    expect((await value('get_goal_tree', { max_depth: 1 })).goals[0].children).toEqual([]);
    expect((await value('get_goal_tree', { goal_id: child.id, max_depth: 2 })).goals[0].children[0].id).toBe(grandchild.id);
    expect((await value('get_goal_tree', { goal_id: completed.id })).goals).toEqual([]);
    expect((await value('get_goal_tree', { include_completed: true })).goals).toHaveLength(2);
    const results = (await value('search_goals', { query: '検索' })).goals;
    expect(results).toHaveLength(3);
    expect(results.find((goal: GoalSummary) => goal.id === grandchild.id).parent_path.map((goal: GoalSummary) => goal.id)).toEqual([root.id, child.id]);
    expect((await value('search_goals', { query: '検索', include_completed: true })).goals).toHaveLength(4);
    expect((await value('search_goals', { query: '検索', limit: 1 })).goals).toHaveLength(1);
    expect((await value('search_goals', { query: '%' })).goals).toEqual([]);
    let parent = grandchild;
    for (let i = 0; i < 4; i++) parent = await create({ parent_id: parent.id });
    let node = (await value('get_goal_tree')).goals[0];
    let depth = 1;
    while (node.children.length) { depth++; node = node.children[0]; }
    expect(depth).toBe(5);
  });

  it('今日の完了だけを任意表示し、日本時間の日付境界を使う', async () => {
    now = new Date('2026-11-02T14:59:59Z');
    const yesterday = await create({ completed: true }); await value('add_today_todo', { goal_id: yesterday.id });
    now = new Date('2026-11-02T15:00:01Z');
    const today = await create({ completed: true }); await value('add_today_todo', { goal_id: today.id });
    const pending = await create(); await value('add_today_todo', { goal_id: pending.id });
    expect((await value('list_today_todos')).todos.map((todo: TodayTodo) => todo.goal_id)).toEqual([pending.id]);
    expect((await value('list_today_todos', { include_completed_today: true })).todos.map((todo: TodayTodo) => todo.goal_id)).toEqual([today.id, pending.id]);
  });

  it('木・検索・詳細でゴール一覧を重ねて読まず、本文検索と完了した親の道筋を保つ', async () => {
    const root = await create({ title: '完了した親', completed: true });
    const child = await create({ title: '子', parent_id: root.id, body: 'Needle 本文' });
    await create({ title: '小文字', parent_id: root.id, ideal: 'needle 理想' });
    await value('add_today_todo', { goal_id: child.id });
    const listing = vi.spyOn(stores.goals, 'listVisible');
    const todoListing = vi.spyOn(stores.todayTodos, 'listVisible');
    const search = vi.spyOn(stores.goals, 'searchVisible');
    const find = vi.spyOn(stores.goals, 'findVisible');
    let queryOffset = fixture?.queries.length ?? 0;
    const checkTreeReads = (count: number) => {
      if (!fixture) return;
      expect(fixture.queries.slice(queryOffset).filter(({ sql }) => /FROM goals g WHERE g\.user_id = \? AND g\.deleted_at IS NULL/.test(sql))).toHaveLength(count);
      queryOffset = fixture.queries.length;
    };

    expect((await value('get_goal_tree', { goal_id: child.id })).goals[0].id).toBe(child.id);
    expect(listing).not.toHaveBeenCalled();
    expect(find).toHaveBeenCalledExactlyOnceWith('owner', child.id);
    checkTreeReads(0);
    listing.mockClear();

    const result = (await value('search_goals', { query: 'Needle', limit: 1 })).goals;
    expect(search).toHaveBeenCalledTimes(1);
    expect(listing).not.toHaveBeenCalled();
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe(child.id);
    expect(result[0].parent_path.map((goal: GoalSummary) => goal.id)).toEqual([root.id]);
    for (const summary of [result[0], ...result[0].parent_path]) {
      expect(summary).not.toHaveProperty('body');
      expect(summary).not.toHaveProperty('ideal');
      expect(summary).not.toHaveProperty('matches_query');
    }
    checkTreeReads(1);

    const detail = await value('get_goal', { goal_id: child.id });
    expect(listing).not.toHaveBeenCalled();
    expect(todoListing).not.toHaveBeenCalled();
    expect(detail.in_today).toBe(true);
    expect(detail.parent_path.map((goal: GoalSummary) => goal.id)).toEqual([root.id]);
    checkTreeReads(0);
  });

  it('詳細と指定した部分木は境界データで旧方式と同じ値を返し、祖先・子・ToDoの索引だけを読む', async () => {
    const ids = await seedGoalBoundaries(stores, now.toISOString(), fixture);
    const completed = await create({ title: '完了した枝', parent_id: 'child', completed: true });
    await create({ title: '完了した枝の下', parent_id: completed.id });
    const sibling = await create({ title: '兄弟', parent_id: 'child' });
    await value('add_comment', { goal_id: 'child', text: 'コメント' });
    for (const id of ids) await stores.todayTodos.add('owner', id, now.toISOString());
    await stores.todayTodos.add('other', sibling.id, now.toISOString());
    const all = await stores.goals.listVisible('owner');
    const todos = await stores.todayTodos.listVisible('owner');
    const oldPath = (goal: GoalSummary) => {
      const path: GoalSummary[] = [];
      let parentId = goal.parent_id;
      while (parentId !== null) {
        const parent = all.find((item) => item.id === parentId)!;
        path.unshift(parent); parentId = parent.parent_id;
      }
      return path;
    };
    const oldTree = (id: string | undefined, includeCompleted: boolean, maxDepth = 5) => {
      const visible = all.filter((goal) => includeCompleted || !goal.completed_at);
      type Node = GoalSummary & { children: Node[] };
      const branch = (goal: GoalSummary, depth: number): Node => ({ ...goal,
        children: depth >= maxDepth ? [] : visible.filter((child) => child.parent_id === goal.id).map((child) => branch(child, depth + 1)),
      });
      return { goals: visible.filter((goal) => id === undefined ? goal.parent_id === null : goal.id === id).map((goal) => branch(goal, 1)) };
    };
    const listing = vi.spyOn(stores.goals, 'listVisible');
    const todoListing = vi.spyOn(stores.todayTodos, 'listVisible');
    function checkPlans() {
      if (!fixture) return [];
      const lines = fixture.queries.flatMap((query) => fixture!.sqlite.prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
        .all(...query.values).map((row) => String(row.detail)));
      expect(lines.some((line) => /SCAN (?:goals|g)\b/.test(line)), lines.join('\n')).toBe(false);
      return lines;
    }
    for (const id of [...ids, completed.id, sibling.id, 'not-found']) {
      const summary = all.find((goal) => goal.id === id);
      if (!summary) {
        for (const name of ['get_goal', 'get_goal_tree']) {
          if (fixture) fixture.queries.length = 0;
          expect((await call(name, { goal_id: id })).result.isError).toBe(true);
          checkPlans();
        }
        continue;
      }
      const goal = await stores.goals.findVisible('owner', id);
      const comments = await stores.goalComments.list(id);
      if (fixture) fixture.queries.length = 0;
      expect(await value('get_goal', { goal_id: id })).toEqual({ goal, team: null, parent_path: oldPath(summary),
        children: all.filter((child) => child.parent_id === id), comments: comments.slice(-50).reverse(),
        in_today: todos.some((todo) => todo.goal_id === id) });
      const lines = checkPlans();
      if (fixture) {
        expect(lines.some((line) => /SEARCH g USING INDEX idx_goals_user_parent_sort \(user_id=\? AND parent_id=\?\)/.test(line))).toBe(true);
        expect(lines.some((line) => /SEARCH today_todos USING COVERING INDEX .* \(user_id=\? AND goal_id=\?\)/.test(line))).toBe(true);
        const ancestorQuery = fixture.queries.find((query) => query.sql.includes('seeds(id)'))!;
        const ancestorPlan = fixture.sqlite.prepare(`EXPLAIN QUERY PLAN ${ancestorQuery.sql}`).all(...ancestorQuery.values).map((row) => String(row.detail));
        expect(ancestorPlan.filter((line) => /SEARCH g USING INDEX .* \(id=\?\)/.test(line))).toHaveLength(3);
        expect(ancestorPlan.some((line) => /SEARCH (?:goals|g).*user_id=/.test(line))).toBe(false);
      }
      for (const includeCompleted of [false, true]) for (const maxDepth of [undefined, 1, 2, 20]) {
        if (fixture) fixture.queries.length = 0;
        expect(await value('get_goal_tree', { goal_id: id, include_completed: includeCompleted,
          ...(maxDepth === undefined ? {} : { max_depth: maxDepth }) })).toEqual(oldTree(id, includeCompleted, maxDepth));
        const subtreePlan = checkPlans();
        if (fixture) expect(subtreePlan.some((line) => /SEARCH g USING INDEX idx_goals_user_parent_sort \(user_id=\? AND parent_id=\?\)/.test(line))).toBe(true);
      }
    }
    expect(listing).not.toHaveBeenCalled();
    expect(todoListing).not.toHaveBeenCalled();
    for (const includeCompleted of [false, true]) for (const maxDepth of [1, 2, 20]) {
      expect(await value('get_goal_tree', { include_completed: includeCompleted, max_depth: maxDepth })).toEqual(oldTree(undefined, includeCompleted, maxDepth));
    }
    expect(listing).toHaveBeenCalledTimes(6);
  });

  it('他人のゴール・削除済み・削除した先祖の子孫は全道具で見つからない扱い', async () => {
    const own = await create({ title: '境界 自分' });
    const other = await humanGoal('境界 他人', null, otherCookie);
    const parent = await humanGoal('境界 消す');
    const child = await humanGoal('境界 子', parent.id);
    const grandchild = await humanGoal('境界 孫', child.id);
    await api('today', 'POST', { goal_id: other.id }, otherCookie);
    for (const goal of [parent, child, grandchild]) { await api('today', 'POST', { goal_id: goal.id }); await api(`goals/${goal.id}/comments`, 'POST', { text: '隠す' }); }
    await api(`goals/${parent.id}`, 'DELETE');
    for (const hidden of [other, parent, child, grandchild]) {
      for (const [name, args] of [
        ['get_goal', {}], ['get_goal_tree', {}], ['list_comments', {}], ['update_goal', { title: '変更' }],
        ['write_goal_body', { mode: 'replace', markdown: '変更' }], ['complete_goal', {}], ['add_comment', { text: '変更' }],
        ['add_today_todo', {}], ['remove_today_todo', {}],
      ] as const) {
        const result = await call(name, { goal_id: hidden.id, ...args });
        expect(result.error).toBeUndefined();
        expect(result.result.isError).toBe(true);
        expect(JSON.parse(result.result.content[0].text).error).toMatch(/見つかりません/);
      }
      expect((await call('create_goal', { parent_id: hidden.id, title: '変更' })).result.isError).toBe(true);
    }
    expect((await value('search_goals', { query: '境界', include_completed: true })).goals.map((goal: GoalSummary) => goal.id)).toEqual([own.id]);
    expect((await value('get_goal_tree', { include_completed: true })).goals.map((goal: GoalSummary) => goal.id)).toEqual([own.id]);
    expect((await value('list_today_todos', { include_completed_today: true })).todos).toEqual([]);
    expect((await stores.goals.findVisible('other', other.id))?.title).toBe('境界 他人');
  });

  it('AIの各書き込みでlast_aiを更新し、人の更新はAIの印を偽装しない', async () => {
    const goal = await humanGoal();
    expect(goal.last_ai_at).toBeNull();
    for (const [name, args] of [
      ['update_goal', { title: '更新' }], ['write_goal_body', { mode: 'replace', markdown: '本文' }],
      ['complete_goal', {}], ['complete_goal', { undo: true }], ['add_comment', { text: 'コメント' }],
      ['add_today_todo', {}], ['remove_today_todo', {}],
    ] as const) {
      now = new Date(now.getTime() + 1000);
      await value(name, { goal_id: goal.id, ...args });
      expect(await stores.goals.findVisible('owner', goal.id)).toMatchObject({ last_ai_name: credential.key.name, last_ai_at: now.toISOString() });
    }
    await api(`goals/${goal.id}`, 'PATCH', { body: '人の本文' });
    expect((await stores.goals.listBodyVersions(goal.id))[0]?.source).toBeNull();
    expect((await (await api(`goals/${goal.id}/comments`, 'POST', { text: '人のコメント' })).json()).comment.ai_name).toBeNull();
    expect((await api(`goals/${goal.id}`, 'PATCH', { last_ai_name: '偽装' })).status).toBe(400);
    expect((await stores.goals.findVisible('owner', goal.id))?.last_ai_name).toBe(credential.key.name);
  });

  it('appendとreplaceは前の版と鍵の名前を保存し、空本文・同じ本文・最新20件を扱う', async () => {
    const goal = await create();
    await value('write_goal_body', { goal_id: goal.id, mode: 'append', markdown: '最初' });
    await value('write_goal_body', { goal_id: goal.id, mode: 'append', markdown: '追記' });
    expect((await value('get_goal', { goal_id: goal.id })).goal.body).toBe('最初\n\n追記');
    await value('write_goal_body', { goal_id: goal.id, mode: 'replace', markdown: '置換' });
    expect((await stores.goals.listBodyVersions(goal.id)).map((item) => [item.body, item.source])).toEqual([
      ['最初\n\n追記', credential.key.name], ['最初', credential.key.name], ['', credential.key.name],
    ]);
    await value('write_goal_body', { goal_id: goal.id, mode: 'replace', markdown: '置換' });
    expect((await stores.goals.listBodyVersions(goal.id))[0]?.body).toBe('置換');
    for (let i = 0; i < 22; i++) await value('write_goal_body', { goal_id: goal.id, mode: 'replace', markdown: `版${i}` });
    const history = await stores.goals.listBodyVersions(goal.id);
    expect(history).toHaveLength(20);
    expect(history.map((item) => item.body)).toEqual(Array.from({ length: 20 }, (_, i) => `版${20 - i}`));
  });

  it('追記で本文の上限を超えるとisError、本文・履歴・AI時刻を変えない', async () => {
    const goal = await create({ body: '文'.repeat(99999) });
    now = new Date(now.getTime() + 1000);
    const result = await call('write_goal_body', { goal_id: goal.id, mode: 'append', markdown: '追記' });
    expect(result.error).toBeUndefined();
    expect(result.result.isError).toBe(true);
    expect(JSON.parse(result.result.content[0].text).error).toContain('100000');
    expect((await stores.goals.findVisible('owner', goal.id))?.body.length).toBe(99999);
    expect((await stores.goals.findVisible('owner', goal.id))?.last_ai_at).toBe(goal.last_ai_at);
    expect(await stores.goals.listBodyVersions(goal.id)).toEqual([]);
  });

  it('get_goalは削除していない最新50コメント、一覧は全件を返す', async () => {
    const goal = await create();
    const comments: GoalComment[] = [];
    for (let i = 0; i < 53; i++) {
      now = new Date(now.getTime() + 1000);
      comments.push((await value('add_comment', { goal_id: goal.id, text: `記録${i}` })).comment);
    }
    await api(`comments/${comments[52]!.id}`, 'DELETE');
    expect((await value('get_goal', { goal_id: goal.id })).comments.map((comment: GoalComment) => comment.text)).toEqual(Array.from({ length: 50 }, (_, i) => `記録${51 - i}`));
    expect((await value('list_comments', { goal_id: goal.id })).comments).toHaveLength(52);
  });

  it('道具内の保存失敗はJSON-RPCエラーではなく日本語isError、内部情報を漏らさない', async () => {
    const goal = await create();
    vi.spyOn(stores.goals, 'update').mockRejectedValueOnce(new Error('internal database failure'));
    const result = await call('update_goal', { goal_id: goal.id, title: '変更' });
    expect(result.error).toBeUndefined();
    expect(result.result.isError).toBe(true);
    expect(JSON.parse(result.result.content[0].text).error).toBe('道具の処理に失敗しました。しばらくしてからもう一度お試しください。');
  });
});
