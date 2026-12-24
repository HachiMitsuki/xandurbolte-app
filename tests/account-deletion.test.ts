import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { hashPassword } from '../src/server/password';
import { createSession, newSession } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores } from '../src/server/stores/types';
import { sqliteStores } from './today-sqlite';

const origin = 'https://yuirelay.example', now = new Date('2026-12-24T00:00:00Z');
const password = 'test deletion only', stored = await hashPassword(password);
const body = { password, confirm: '  OWNER@Example.com ' };

describe.each(['memory', 'D1'])('アカウント削除 %s', kind => {
  let fixture: ReturnType<typeof sqliteStores> | undefined, stores: Stores, app: ReturnType<typeof createApp>;
  const cookies: Record<string, string> = {};
  beforeEach(async () => {
    fixture = kind === 'D1' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now });
    for (const id of ['owner', 'other']) {
      await stores.users.create({ id, email: id + '@example.com', password_hash: stored.hash, password_salt: stored.salt,
        password_iterations: stored.iterations, created_at: now.toISOString() });
      cookies[id] = 'xb_session=' + await createSession(stores.sessions, id, now);
    }
  });
  afterEach(() => fixture?.close());

  function api(path: string, data?: unknown, who = 'owner', headers: Record<string, string> = {}) {
    return app.request(origin + '/api/' + path, {
      method: data === undefined ? 'GET' : 'POST', body: JSON.stringify(data),
      headers: { Cookie: cookies[who] ?? '', Origin: origin, 'Content-Type': 'application/json', ...headers },
    }, { ALLOWED_EMAILS: 'owner@example.com,other@example.com' });
  }
  async function call(path: string, data?: unknown, who = 'owner'): Promise<any> {
    const res = await api(path, data, who);
    expect(res.status, path).toBe(data === undefined ? 200 : 201);
    return res.json();
  }
  const team = async (name: string) => (await call('teams', { name, display_name: '管理者' })).team.id as string;
  async function join(id: string) {
    const invite = await call(`teams/${id}/invitations`, { role: 'editor' });
    await call('invitations/accept', { token: invite.secret, display_name: '仲間' }, 'other');
  }
  function tool(secret: string, goal_id: string) {
    return app.request(origin + '/mcp', { method: 'POST',
      headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_goal', arguments: { goal_id } } }),
    });
  }

  it('最後の管理者を守り、引き継いだ共有ゴールと他人の記録を残す', async () => {
    const id = await team('共有'), path = 'teams/' + id;
    const solo = await team('自分だけ');
    const soloGoal = (await call(`teams/${solo}/goals`, { parent_id: null, title: '一人' })).goal;
    const personal = (await call('goals', { title: '親', parent_id: null })).goal;
    await call('goals', { title: '子', parent_id: personal.id });
    const root = (await call(path + '/goals', { title: '共有の親', parent_id: null })).goal;
    const goal = path + '/goals/' + root.id;
    await call(path + '/invitations', { role: 'viewer' });
    const snapshot = await stores.users.deletionInfo('owner');
    expect(snapshot.blocking_teams).toEqual([]);
    await join(id);
    const child = (await call(path + '/goals', { title: '共有の子', parent_id: root.id }, 'other')).goal;
    const keys: Record<string, string> = {}, machines: Record<string, string> = {};
    for (const who of ['owner', 'other']) {
      keys[who] = (await call('keys', { name: 'AI' }, who)).secret;
      const pc = await call('machines', { name: 'PC' }, who);
      machines[who] = pc.secret;
      await call(goal + '/comments', { text: who }, who);
      await call(path + '/messages', { text: who }, who);
      await call('today', { goal_id: root.id }, who);
      await call(goal + '/claude-requests', { machine_id: pc.machine.id, model: 'opus', text: '確認' }, who);
      await call(path + '/minutes', { title: who, held_on: '2026-12-24', goal_id: root.id }, who);
    }
    const blocking_teams = [{ id, name: '共有', members: 1 }];
    const info = await call('account/deletion');
    expect(info).toEqual({ counts: { goals: 2, comments: 2, messages: 1, requests: 1, machines: 1, keys: 1,
      passkeys: 0, sole_teams: [{ id: solo, name: '自分だけ' }] }, blocking_teams, running_requests: 1 });
    expect(await stores.users.deleteAccount('owner', stored.hash, now.toISOString())).toBe('blocked');
    const blocked = await api('account/delete', body);
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ blocking_teams });
    expect(await call('account/deletion')).toEqual(info);
    expect(await stores.teams.setRole(id, 'other', 'admin')).toBe('ok');
    const read = (path: string) => call(path, undefined, 'other');
    const authoredMinutes = (await read(path + '/minutes')).minutes.find((row: { title: string }) => row.title === 'owner');
    const before = await Promise.all([read('today'), read(goal + '/claude-requests')]);
    const res = await api('account/delete', body);
    expect(res.status).toBe(204);
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(await stores.users.findById('owner')).toBeNull();
    expect(await stores.teamGoals.findGoal(solo, soloGoal.id)).toBeNull();
    expect(await stores.teams.findMembership(solo, 'owner')).toBeNull();
    expect(await stores.users.deletionInfo('owner')).toMatchObject({ counts: { goals: 0, comments: 0, messages: 0,
      requests: 0, machines: 0, keys: 0, sole_teams: [] } });
    expect((await read(goal)).goal).toMatchObject({ user_id: 'other', updated_by_user_id: null });
    expect((await read(path + '/goals/' + child.id)).goal.parent_id).toBe(root.id);
    expect((await read(path + '/goals')).goals).toHaveLength(2);
    expect((await read(path + '/messages')).messages).toMatchObject([{ text: 'other' }]);
    expect((await read(goal + '/comments')).comments).toMatchObject([{ user_id: 'other' }, { user_id: 'other' }]);
    expect((await read(path + '/minutes')).minutes).toHaveLength(2);
    expect(await stores.teamMinutes.find(id, authoredMinutes.id)).toMatchObject({ created_by: null, updated_by: null, goal_id: root.id });
    expect((await stores.teams.listInvitations(id)).find(row => !row.used_at)?.revoked_at).toBe(now.toISOString());
    expect(await Promise.all([read('today'), read(goal + '/claude-requests')])).toEqual(before);
    const result = await (await tool(keys.other!, root.id)).json();
    expect(JSON.parse(result.result.content[0].text).goal).toMatchObject({ id: root.id, user_id: 'other' });
    expect((await api('account/deletion')).status).toBe(401);
    expect((await tool(keys.owner!, root.id)).status).toBe(401);
    expect((await api('machine/claim', {}, '', { Authorization: 'Bearer ' + machines.owner })).status).toBe(401);

    if (fixture) {
      const db = fixture.sqlite;
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(db.prepare('SELECT id FROM teams WHERE id=?').get(solo)).toBeUndefined();
      expect(db.prepare('SELECT id FROM goals WHERE id=?').get(soloGoal.id)).toBeUndefined();
      const refs = db.prepare(`SELECT m.name AS tbl, f."from" AS col FROM sqlite_master m
        JOIN pragma_foreign_key_list(m.name) f WHERE m.type='table' AND f."table"='users'
        UNION SELECT m.name, c.name FROM sqlite_master m JOIN pragma_table_info(m.name) c
        WHERE m.type='table' AND c.name='user_id'`).all();
      expect(refs.length).toBeGreaterThan(0);
      for (const { tbl, col } of refs) {
        expect(db.prepare(`SELECT 1 FROM "${tbl}" WHERE "${col}"=?`).get('owner'), `${tbl}.${col}`).toBeUndefined();
      }
    }
    const registered = await call('auth/register', { email: 'owner@example.com', password }, '');
    expect(registered.user.id).not.toBe('owner');
  });

  it('セッション・送信元・入力欄と本人確認の回数を確かめる', async () => {
    for (const [path, data] of [['account/deletion', undefined], ['account/delete', body]] as const) {
      expect((await api(path, data, '')).status).toBe(401);
      expect((await api(path, data, 'owner', { Origin: 'https://other.example' })).status).toBe(403);
      for (const name of ['keys', 'machines']) {
        const { secret } = await call(name, { name: path.endsWith('delete') ? '二' : '一' });
        expect((await api(path, data, 'owner', { Authorization: 'Bearer ' + secret })).status).toBe(401);
      }
    }
    expect((await api('account/delete', { ...body, id: 'other' })).status).toBe(400);
    expect((await api('account/delete', { ...body, confirm: 'other@example.com' })).status).toBe(400);
    for (let i = 0; i < 5; i++) expect((await api('account/delete', { ...body, password: 'wrong' })).status).toBe(403);
    const res = await api('account/delete', body);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(await stores.users.findById('owner')).not.toBeNull();
  });

  it('削除済みでもほかの人がいるグループは残し、管理者がいなければ残った人に渡す', async () => {
    const shared = await team('以前の共有'), solo = await team('以前の個人用');
    await join(shared);
    for (const id of [shared, solo]) {
      await call(`teams/${id}/goals`, { title: '記録', parent_id: null });
      await stores.teams.softDelete(id, now.toISOString());
    }
    expect(await stores.users.deleteAccount('owner', stored.hash, now.toISOString())).toBe('deleted');
    expect(await stores.teamGoals.listGoals(shared)).toHaveLength(1);
    expect(await stores.teamGoals.listGoals(solo)).toHaveLength(0);
    if (fixture) {
      expect(fixture.sqlite.prepare('SELECT user_id FROM goals WHERE team_id=?').get(shared)).toMatchObject({ user_id: 'other' });
      expect(fixture.sqlite.prepare('SELECT id FROM teams WHERE id=?').get(solo)).toBeUndefined();
    }
  });

  it('確認後にパスワードが変われば単独グループも消さない', async () => {
    const id = await team('残す');
    const { session } = await newSession('owner', now);
    expect(await stores.users.changePassword(stored.hash, await hashPassword('another password'), session)).toBe(true);
    expect(await stores.users.deleteAccount('owner', stored.hash, now.toISOString())).toBe('conflict');
    expect(await stores.teams.findMembership(id, 'owner')).not.toBeNull();
    expect(await stores.users.findById('owner')).not.toBeNull();
  });

  it.runIf(kind === 'D1')('最後の文で失敗しても先に消したグループを戻す', async () => {
    const id = await team('戻す');
    fixture!.sqlite.exec("CREATE TRIGGER fail_delete BEFORE DELETE ON users BEGIN SELECT RAISE(ABORT, 'stop deletion'); END");
    await expect(stores.users.deleteAccount('owner', stored.hash, now.toISOString())).rejects.toThrow('stop deletion');
    expect(await stores.teams.findMembership(id, 'owner')).not.toBeNull();
  });
});
