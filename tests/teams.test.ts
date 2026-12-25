import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app';
import { createMemoryStores } from '../src/server/stores/memory';
import { createSession } from '../src/server/session';
import { hashApiKey } from '../src/server/keys';
import { invalidInvitation } from '../src/server/teams';
import type { Stores } from '../src/server/stores/types';
import type { GoalSummary } from '../src/shared/goals';
import type { CreatedTeamInvitation, TeamComment, TeamGoal, TeamListItem, TeamMember } from '../src/shared/teams';
import { sqliteStores } from './today-sqlite';

const origin = 'https://xandurbolte.example';
const day = 24 * 60 * 60 * 1000;
type Who = 'admin' | 'editor' | 'viewer' | 'outsider' | 'other' | '';

describe.each(['memory', 'D1 SQL'] as const)('グループ (%s)', (kind) => {
  let stores: Stores;
  let app: ReturnType<typeof createApp>;
  let fixture: ReturnType<typeof sqliteStores> | undefined;
  let now: Date;
  let allowedEmails: string;
  const cookies: Record<string, string> = {};

  beforeEach(async () => {
    now = new Date('2026-11-24T00:00:00.000Z');
    allowedEmails = '';
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now });
    for (const id of ['admin', 'editor', 'viewer', 'outsider', 'other']) {
      await stores.users.create({ id, email: `${id}@example.com`, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
      cookies[id] = `xb_session=${await createSession(stores.sessions, id, now)}`;
    }
    cookies[''] = '';
  });
  afterEach(() => { vi.restoreAllMocks(); fixture?.close(); });

  function api(path: string, method = 'GET', body?: unknown, who: Who = 'admin', headers: Record<string, string> = {}) {
    return app.request(`${origin}/api/${path}`, {
      method, headers: { Cookie: cookies[who]!, Origin: origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, { ALLOWED_EMAILS: allowedEmails });
  }
  async function call(path: string, method: string, body: unknown, who: Who, status: number): Promise<any> {
    const response = await api(path, method, body, who);
    expect(response.status, `${method} ${path} (${who})`).toBe(status);
    return status === 204 ? null : response.json();
  }
  async function newTeam(name = '家族', who: Who = 'admin', displayName = '管理する人'): Promise<TeamListItem> {
    return (await call('teams', 'POST', { name, display_name: displayName }, who, 201)).team;
  }
  async function invite(teamId: string, role: 'editor' | 'viewer' = 'editor', who: Who = 'admin'): Promise<CreatedTeamInvitation> {
    return call(`teams/${teamId}/invitations`, 'POST', { role }, who, 201);
  }
  async function join(teamId: string, who: Who, role: 'editor' | 'viewer' = 'editor', displayName = `${who}さん`) {
    const { secret } = await invite(teamId, role);
    return call('invitations/accept', 'POST', { token: secret, display_name: displayName }, who, 201);
  }
  // 管理者・編集する人・見る人の3人がいるグループ。
  async function setupTeam(): Promise<string> {
    const team = await newTeam();
    await join(team.id, 'editor', 'editor');
    await join(team.id, 'viewer', 'viewer');
    return team.id;
  }
  async function teamGoal(teamId: string, title = 'グループのゴール', parent_id: string | null = null, who: Who = 'admin'): Promise<TeamGoal> {
    return (await call(`teams/${teamId}/goals`, 'POST', { title, parent_id }, who, 201)).goal;
  }
  const peek = (token: string) => app.request(`${origin}/api/invitations/peek`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
  });
  const randomToken = () => `xbi_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;

  it('作った人が admin になり、一覧・名前の変更・削除ができ、削除後は中身も全員に404', async () => {
    const team = await newTeam('  家族  ', 'admin', '  はちみつき  ');
    expect(team).toEqual({ id: expect.any(String), name: '家族', role: 'admin', display_name: 'はちみつき', created_at: now.toISOString(),
      last_message_seq: 0, last_read_seq: 0 });
    expect((await call('teams', 'GET', undefined, 'admin', 200)).teams).toEqual([team]);
    expect((await call('teams', 'GET', undefined, 'outsider', 200)).teams).toEqual([]);
    for (const body of [{ name: '', display_name: 'a' }, { name: 'a', display_name: ' ' }, { name: '名'.repeat(65), display_name: 'a' },
      { name: 'a' }, { name: 'a', display_name: 'a', extra: 1 }, { name: 5, display_name: 'a' }, [], null]) {
      expect((await api('teams', 'POST', body)).status).toBe(400);
    }
    expect((await newTeam('😀'.repeat(64), 'admin', '😀'.repeat(64))).name).toBe('😀'.repeat(64));
    await join(team.id, 'editor', 'editor');
    expect((await api(`teams/${team.id}`, 'PATCH', { name: '変更' }, 'editor')).status).toBe(403);
    expect((await api(`teams/${team.id}`, 'PATCH', { name: '' })).status).toBe(400);
    expect((await call(`teams/${team.id}`, 'PATCH', { name: '  新しい名前  ' }, 'admin', 200)).team).toEqual({ ...team, name: '新しい名前' });
    const goal = await teamGoal(team.id);
    const pending = await invite(team.id);
    expect((await api(`teams/${team.id}`, 'DELETE', undefined, 'editor')).status).toBe(403);
    expect((await api(`teams/${team.id}`, 'DELETE')).status).toBe(204);
    expect((await call('teams', 'GET', undefined, 'admin', 200)).teams.map((item: TeamListItem) => item.id)).not.toContain(team.id);
    expect((await call('teams', 'GET', undefined, 'editor', 200)).teams).toEqual([]);
    for (const who of ['admin', 'editor'] as const) for (const [path, method, body] of [
      [`teams/${team.id}`, 'PATCH', { name: '戻す' }], [`teams/${team.id}`, 'DELETE', undefined], [`teams/${team.id}/members`, 'GET', undefined],
      [`teams/${team.id}/goals`, 'GET', undefined], [`teams/${team.id}/goals/${goal.id}`, 'GET', undefined],
      [`teams/${team.id}/goals`, 'POST', { title: '追加' }], [`teams/${team.id}/invitations`, 'GET', undefined],
    ] as const) expect((await api(path, method, body, who)).status, `${who} ${method} ${path}`).toBe(404);
    expect((await peek(pending.secret)).status).toBe(404);
    expect((await api('invitations/accept', 'POST', { token: pending.secret, display_name: '名前' }, 'outsider')).status).toBe(404);
  });

  it('メンバーでない人・別グループのゴールは404、viewer は作る・直す・移動・削除で403でコメントは書ける', async () => {
    const teamId = await setupTeam();
    const goal = await teamGoal(teamId);
    const otherTeam = await newTeam('別', 'other', 'ほか');
    const foreign = await teamGoal(otherTeam.id, '別のゴール', null, 'other');
    const routes = (id: string, goalId: string) => [
      [`teams/${id}`, 'PATCH', { name: 'x' }], [`teams/${id}`, 'DELETE', undefined], [`teams/${id}/members`, 'GET', undefined],
      [`teams/${id}/members/admin`, 'PATCH', { role: 'viewer' }], [`teams/${id}/members/admin`, 'DELETE', undefined], [`teams/${id}/me`, 'PATCH', { display_name: 'x' }],
      [`teams/${id}/invitations`, 'GET', undefined], [`teams/${id}/invitations`, 'POST', { role: 'viewer' }], [`teams/${id}/invitations/x`, 'DELETE', undefined],
      [`teams/${id}/goals`, 'GET', undefined], [`teams/${id}/goals`, 'POST', { title: 'x' }], [`teams/${id}/goals/${goalId}`, 'GET', undefined],
      [`teams/${id}/goals/${goalId}`, 'PATCH', { title: 'x' }], [`teams/${id}/goals/${goalId}`, 'DELETE', undefined],
      [`teams/${id}/goals/${goalId}/move`, 'POST', { parent_id: null, index: 0 }], [`teams/${id}/goals/${goalId}/comments`, 'GET', undefined],
      [`teams/${id}/goals/${goalId}/comments`, 'POST', { text: 'x' }], [`teams/${id}/comments/x`, 'DELETE', undefined],
    ] as const;
    for (const [path, method, body] of routes(teamId, goal.id)) expect((await api(path, method, body, 'outsider')).status, `${method} ${path}`).toBe(404);
    for (const [path, method, body] of routes('missing-team', goal.id)) expect((await api(path, method, body, 'admin')).status, `${method} ${path}`).toBe(404);
    // 自分のグループの窓口でも、別のグループのゴールは見つからない。
    for (const [path, method, body] of routes(teamId, foreign.id).filter(([path]) => path.includes(foreign.id))) {
      expect((await api(path, method, body, 'admin')).status, `${method} ${path}`).toBe(404);
    }
    expect((await api(`teams/${teamId}/goals`, 'POST', { title: '子', parent_id: foreign.id })).status).toBe(404);
    expect((await api(`teams/${teamId}/goals/${goal.id}/move`, 'POST', { parent_id: foreign.id, index: 0 })).status).toBe(404);
    expect((await call(`teams/${otherTeam.id}/goals/${foreign.id}`, 'GET', undefined, 'other', 200)).goal.title).toBe('別のゴール');

    for (const [path, method, body] of [
      [`teams/${teamId}/goals`, 'POST', { title: 'x' }], [`teams/${teamId}/goals/${goal.id}`, 'PATCH', { title: 'x' }],
      [`teams/${teamId}/goals/${goal.id}/move`, 'POST', { parent_id: null, index: 0 }], [`teams/${teamId}/goals/${goal.id}`, 'DELETE', undefined],
    ] as const) expect((await api(path, method, body, 'viewer')).status, `${method} ${path}`).toBe(403);
    expect((await call(`teams/${teamId}/goals/${goal.id}`, 'GET', undefined, 'viewer', 200)).goal.title).toBe('グループのゴール');
    expect((await call(`teams/${teamId}/goals`, 'GET', undefined, 'viewer', 200)).goals).toHaveLength(1);
    expect((await call(`teams/${teamId}/goals/${goal.id}/comments`, 'POST', { text: '見る人のコメント' }, 'viewer', 201)).comment.display_name).toBe('viewerさん');

    // editor は作る・直す・移動はできるが、削除・招待・メンバー管理・グループの変更は403。
    for (const [path, method, body] of [
      [`teams/${teamId}/goals/${goal.id}`, 'DELETE', undefined], [`teams/${teamId}/invitations`, 'GET', undefined],
      [`teams/${teamId}/invitations`, 'POST', { role: 'viewer' }], [`teams/${teamId}/invitations/x`, 'DELETE', undefined],
      [`teams/${teamId}/members/viewer`, 'PATCH', { role: 'editor' }], [`teams/${teamId}/members/viewer`, 'DELETE', undefined],
      [`teams/${teamId}`, 'PATCH', { name: 'x' }], [`teams/${teamId}`, 'DELETE', undefined],
    ] as const) expect((await api(path, method, body, 'editor')).status, `${method} ${path}`).toBe(403);
    const child = await teamGoal(teamId, '子', goal.id, 'editor');
    expect((await call(`teams/${teamId}/goals/${child.id}`, 'PATCH', { title: '直した' }, 'editor', 200)).goal.title).toBe('直した');
    expect((await call(`teams/${teamId}/goals/${child.id}/move`, 'POST', { parent_id: null, index: 0 }, 'editor', 200)).goal.parent_id).toBeNull();
    expect((await call(`teams/${teamId}/goals`, 'GET', undefined, 'admin', 200)).goals.map((item: GoalSummary) => item.id)).toEqual([child.id, goal.id]);
    expect((await api(`teams/${teamId}/goals/${child.id}`, 'DELETE')).status).toBe(204);
  });

  it('メンバー一覧のメールアドレスは admin だけに返し、外された人・抜けた人は404', async () => {
    const teamId = await setupTeam();
    const goal = await teamGoal(teamId);
    const asAdmin: TeamMember[] = (await call(`teams/${teamId}/members`, 'GET', undefined, 'admin', 200)).members;
    expect(asAdmin).toEqual([
      { user_id: 'admin', display_name: '管理する人', role: 'admin', joined_at: now.toISOString(), email: 'admin@example.com' },
      { user_id: 'editor', display_name: 'editorさん', role: 'editor', joined_at: now.toISOString(), email: 'editor@example.com' },
      { user_id: 'viewer', display_name: 'viewerさん', role: 'viewer', joined_at: now.toISOString(), email: 'viewer@example.com' },
    ]);
    for (const who of ['editor', 'viewer'] as const) {
      const response = await api(`teams/${teamId}/members`, 'GET', undefined, who);
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain('@example.com');
      expect(JSON.parse(text).members).toEqual(asAdmin.map(({ email: _email, ...member }) => member));
    }
    expect((await api(`teams/${teamId}/members/editor`, 'DELETE')).status).toBe(204);
    expect((await api(`teams/${teamId}/members/viewer`, 'DELETE', undefined, 'viewer')).status).toBe(204);
    for (const who of ['editor', 'viewer'] as const) {
      expect((await call('teams', 'GET', undefined, who, 200)).teams).toEqual([]);
      for (const [path, method, body] of [
        [`teams/${teamId}/goals`, 'GET', undefined], [`teams/${teamId}/goals/${goal.id}`, 'GET', undefined],
        [`teams/${teamId}/goals/${goal.id}/comments`, 'POST', { text: 'x' }], [`teams/${teamId}/members`, 'GET', undefined],
        [`teams/${teamId}/me`, 'PATCH', { display_name: 'x' }],
      ] as const) expect((await api(path, method, body, who)).status, `${who} ${method} ${path}`).toBe(404);
    }
    expect((await call(`teams/${teamId}/members`, 'GET', undefined, 'admin', 200)).members.map((m: TeamMember) => m.user_id)).toEqual(['admin']);
    expect((await api(`teams/${teamId}/members/editor`, 'DELETE')).status).toBe(404);
    expect((await api(`teams/${teamId}/members/editor`, 'PATCH', { role: 'viewer' })).status).toBe(404);
    // 外された人も、新しい招待でもう一度入れる。
    await join(teamId, 'editor', 'viewer', '戻った人');
    expect((await call(`teams/${teamId}/goals/${goal.id}`, 'GET', undefined, 'editor', 200)).goal.id).toBe(goal.id);
  });

  it('最後の admin は降格・脱退・外すことができず、admin が2人なら降格できる', async () => {
    const teamId = await setupTeam();
    for (const [path, method, body] of [
      [`teams/${teamId}/members/admin`, 'PATCH', { role: 'editor' }], [`teams/${teamId}/members/admin`, 'PATCH', { role: 'viewer' }],
      [`teams/${teamId}/members/admin`, 'DELETE', undefined],
    ] as const) expect((await api(path, method, body)).status, `${method} ${path}`).toBe(400);
    expect((await call(`teams/${teamId}/members/admin`, 'PATCH', { role: 'admin' }, 'admin', 200)).member.role).toBe('admin');
    for (const role of ['owner', '', null, 1]) expect((await api(`teams/${teamId}/members/editor`, 'PATCH', { role })).status).toBe(400);
    const promoted = (await call(`teams/${teamId}/members/editor`, 'PATCH', { role: 'admin' }, 'admin', 200)).member;
    expect(promoted).toEqual({ user_id: 'editor', display_name: 'editorさん', role: 'admin', joined_at: now.toISOString() });
    expect((await call(`teams/${teamId}/members/admin`, 'PATCH', { role: 'viewer' }, 'admin', 200)).member.role).toBe('viewer');
    expect((await api(`teams/${teamId}/members/editor`, 'DELETE', undefined, 'editor')).status).toBe(400);
    expect((await api(`teams/${teamId}/members/editor`, 'PATCH', { role: 'editor' }, 'editor')).status).toBe(400);
    expect((await api(`teams/${teamId}/members/viewer`, 'DELETE', undefined, 'admin')).status).toBe(403);
    expect((await api(`teams/${teamId}/members/admin`, 'DELETE', undefined, 'editor')).status).toBe(204);
    expect((await call(`teams/${teamId}/members`, 'GET', undefined, 'editor', 200)).members.map((m: TeamMember) => [m.user_id, m.role]))
      .toEqual([['editor', 'admin'], ['viewer', 'viewer']]);
  });

  it('自分の表示名は本人が変えられ、コメントと一覧に反映する', async () => {
    const teamId = await setupTeam();
    const goal = await teamGoal(teamId);
    await call(`teams/${teamId}/goals/${goal.id}/comments`, 'POST', { text: 'こんにちは' }, 'viewer', 201);
    for (const display_name of ['', ' ', '名'.repeat(65), 1, null]) expect((await api(`teams/${teamId}/me`, 'PATCH', { display_name }, 'viewer')).status).toBe(400);
    expect((await call(`teams/${teamId}/me`, 'PATCH', { display_name: '  新しい名前  ' }, 'viewer', 200)).member)
      .toEqual({ user_id: 'viewer', display_name: '新しい名前', role: 'viewer', joined_at: now.toISOString() });
    expect((await call(`teams/${teamId}/goals/${goal.id}/comments`, 'GET', undefined, 'admin', 200)).comments[0].display_name).toBe('新しい名前');
    expect((await call('teams', 'GET', undefined, 'viewer', 200)).teams[0].display_name).toBe('新しい名前');
    expect((await call('teams', 'GET', undefined, 'admin', 200)).teams[0].display_name).toBe('管理する人');
  });

  it('招待リンクは xbi_ ＋43字で作ったときだけ返し、保存はSHA-256だけ・期限は7日', async () => {
    const team = await newTeam();
    const save = vi.spyOn(stores.teams, 'createInvitation');
    const created = await invite(team.id, 'viewer');
    expect(created.secret).toMatch(/^xbi_[A-Za-z0-9_-]{43}$/);
    expect(atob(created.secret.slice(4).replace(/-/g, '+').replace(/_/g, '/') + '=').length).toBe(32);
    expect(created.invitation).toEqual({ id: expect.any(String), role: 'viewer', created_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 7 * day).toISOString(), used_at: null, used_by_name: null, revoked_at: null });
    const stored = save.mock.calls[0]![0];
    expect(stored.token_hash).toBe(await hashApiKey(created.secret));
    expect(JSON.stringify(stored)).not.toContain(created.secret);
    if (fixture) expect(JSON.stringify(fixture.sqlite.prepare('SELECT * FROM team_invitations').all())).not.toContain(created.secret);
    const listing = await api(`teams/${team.id}/invitations`);
    expect(await listing.text()).not.toContain(created.secret);
    for (const role of ['admin', 'owner', null]) expect((await api(`teams/${team.id}/invitations`, 'POST', { role })).status).toBe(400);
    const peeked = await peek(created.secret);
    expect(peeked.status).toBe(200);
    expect(await peeked.json()).toEqual({ team: { name: '家族' }, role: 'viewer', expires_at: created.invitation.expires_at });
    // 期限ちょうどから切れる。
    now = new Date(now.getTime() + 7 * day - 1);
    expect((await peek(created.secret)).status).toBe(200);
    now = new Date(now.getTime() + 1);
    expect((await peek(created.secret)).status).toBe(404);
    expect((await api('invitations/accept', 'POST', { token: created.secret, display_name: '遅い人' }, 'outsider')).status).toBe(404);
    expect((await call('teams', 'GET', undefined, 'outsider', 200)).teams).toEqual([]);
  });

  it('招待は1回だけ使え、使用済み・取り消し済み・期限切れ・でたらめは同じ404', async () => {
    const team = await newTeam();
    const used = await invite(team.id, 'editor');
    const joined = await call('invitations/accept', 'POST', { token: used.secret, display_name: '  入った人  ' }, 'outsider', 201);
    expect(joined).toEqual({ team: { id: team.id, name: '家族', role: 'editor', display_name: '入った人', created_at: team.created_at,
      last_message_seq: 0, last_read_seq: 0 } });
    const revoked = await invite(team.id, 'viewer');
    expect((await api(`teams/${team.id}/invitations/${revoked.invitation.id}`, 'DELETE')).status).toBe(204);
    expect((await api(`teams/${team.id}/invitations/${revoked.invitation.id}`, 'DELETE')).status).toBe(404);
    expect((await api(`teams/${team.id}/invitations/${used.invitation.id}`, 'DELETE')).status).toBe(404);
    const expired = await invite(team.id, 'viewer');
    const alsoExpired = await invite(team.id, 'viewer');
    now = new Date(now.getTime() + 7 * day);
    const freshAfter = await invite(team.id, 'viewer');
    for (const token of [used.secret, revoked.secret, expired.secret, alsoExpired.secret, randomToken(), 'xbi_short', 'xbk_' + used.secret.slice(4), '']) {
      const response = await peek(token);
      expect(response.status, token).toBe(404);
      expect(await response.json()).toEqual(invalidInvitation);
      const accepted = await api('invitations/accept', 'POST', { token, display_name: '名前' }, 'other');
      expect(accepted.status, token).toBe(404);
      expect(await accepted.json()).toEqual(invalidInvitation);
    }
    expect((await peek(freshAfter.secret)).status).toBe(200);
    const listed = (await call(`teams/${team.id}/invitations`, 'GET', undefined, 'admin', 200)).invitations;
    expect(listed.map((item: { id: string }) => item.id)).toEqual([freshAfter.invitation.id, ...[alsoExpired, expired, revoked, used]
      .map((item) => item.invitation.id).sort().reverse()]);
    expect(listed.find((item: { id: string }) => item.id === used.invitation.id)).toMatchObject({ used_at: team.created_at, used_by_name: '入った人', revoked_at: null });
    expect(listed.find((item: { id: string }) => item.id === revoked.invitation.id)).toMatchObject({ used_at: null, used_by_name: null, revoked_at: team.created_at });
    for (const body of [{ token: freshAfter.secret }, { token: freshAfter.secret, display_name: ' ' }, { token: 1, display_name: 'a' }, {}]) {
      expect((await api('invitations/accept', 'POST', body, 'other')).status).toBe(400);
    }
    expect((await app.request(`${origin}/api/invitations/peek`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(400);
  });

  it('すでにメンバーなら409で招待を消費せず、同じリンクを2人が同時に使うと1人だけ入れる', async () => {
    const team = await newTeam();
    const created = await invite(team.id, 'viewer');
    const mine = await api('invitations/accept', 'POST', { token: created.secret, display_name: '自分' }, 'admin');
    expect(mine.status).toBe(409);
    expect((await peek(created.secret)).status).toBe(200);
    const responses = await Promise.all((['outsider', 'other'] as const).map((who) =>
      api('invitations/accept', 'POST', { token: created.secret, display_name: who }, who)));
    expect(responses.map((response) => response.status).sort()).toEqual([201, 404]);
    const members: TeamMember[] = (await call(`teams/${team.id}/members`, 'GET', undefined, 'admin', 200)).members;
    expect(members).toHaveLength(2);
    expect((await peek(created.secret)).status).toBe(404);
    const winner = members.find((member) => member.user_id !== 'admin')!.user_id as Who;
    expect((await call('teams', 'GET', undefined, winner, 200)).teams.map((item: TeamListItem) => item.role)).toEqual(['viewer']);
  });

  it('招待付きの登録は許可リストに無いメールでも通り、重複メール・無効な招待では何も起きない', async () => {
    const team = await newTeam();
    const register = (body: unknown) => app.request(`${origin}/api/auth/register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body),
    }, { ALLOWED_EMAILS: allowedEmails });
    const credentials = { email: ' New@Example.com ', password: 'test-password-only' };
    expect((await register(credentials)).status).toBe(403);
    expect((await register({ ...credentials, invite: null })).status).toBe(403);
    const created = await invite(team.id, 'viewer');
    for (const body of [{ ...credentials, invite: created.secret }, { ...credentials, invite: created.secret, display_name: ' ' },
      { ...credentials, invite: 1, display_name: '新しい人' }, { email: 'x', password: 'short', invite: created.secret, display_name: '新しい人' }]) {
      expect((await register(body)).status).toBe(400);
    }
    for (const invite of [randomToken(), 'xbi_short', '']) {
      const response = await register({ ...credentials, invite, display_name: '新しい人' });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual(invalidInvitation);
    }
    expect(await stores.users.findByEmail('new@example.com')).toBeNull();
    // 重複したメールでは409で、招待は消費しない。
    const duplicate = await register({ email: 'OUTSIDER@example.com', password: 'test-password-only', invite: created.secret, display_name: '重複' });
    expect(duplicate.status).toBe(409);
    expect(duplicate.headers.has('set-cookie')).toBe(false);
    expect((await peek(created.secret)).status).toBe(200);
    const registered = await register({ ...credentials, invite: created.secret, display_name: '  新しい人  ' });
    expect(registered.status).toBe(201);
    const body = await registered.json();
    expect(body).toEqual({ user: { id: expect.any(String), email: 'new@example.com', trusted: true, connect_goal_id: null, connect_goal_offered: false, tutorial_step: 1 } });
    const cookie = registered.headers.get('set-cookie')!.split(';')[0]!;
    const teams = await app.request(`${origin}/api/teams`, { headers: { Cookie: cookie } });
    expect((await teams.json()).teams).toEqual([{ id: team.id, name: '家族', role: 'viewer', display_name: '新しい人', created_at: team.created_at,
      last_message_seq: 0, last_read_seq: 0 }]);
    expect((await peek(created.secret)).status).toBe(404);
    expect((await register({ email: 'second@example.com', password: 'test-password-only', invite: created.secret, display_name: '2人目' })).status).toBe(404);
    expect(await stores.users.findByEmail('second@example.com')).toBeNull();
    // 許可リストのメールと招待なしの登録は今のまま。
    allowedEmails = 'allowed@example.com';
    expect((await register({ email: 'allowed@example.com', password: 'test-password-only' })).status).toBe(201);
  });

  it('グループのゴールの作成・読み取り・更新・担当者・最後に直した人は表示名で返し、メールを含めない', async () => {
    const teamId = await setupTeam();
    const response = await api(`teams/${teamId}/goals`, 'POST', { title: '  みんなのゴール  ' }, 'editor');
    expect(response.status).toBe(201);
    const text = await response.text();
    expect(text).not.toContain('@example.com');
    const goal: TeamGoal = JSON.parse(text).goal;
    expect(goal).toMatchObject({ title: 'みんなのゴール', team_id: teamId, user_id: 'editor', parent_id: null, sort_order: 0, ideal: '', body: '',
      updated_by_user_id: 'editor', updated_by_name: 'editorさん', assignee_user_id: null, assignee_name: null });
    expect((await teamGoal(teamId, '2つ目')).sort_order).toBe(1);
    for (const body of [{ title: '' }, { title: '名'.repeat(129) }, { title: 'a', parent_id: 1 }, { title: 'a', extra: true }]) {
      expect((await api(`teams/${teamId}/goals`, 'POST', body)).status).toBe(400);
    }
    const patched = await call(`teams/${teamId}/goals/${goal.id}`, 'PATCH', { ideal: '理想', body: '# 本文', status: 'doing',
      due_date: '2028-02-29', completed: true, assignee_user_id: 'viewer' }, 'admin', 200);
    expect(patched.goal).toMatchObject({ ideal: '理想', body: '# 本文', status: 'doing', due_date: '2028-02-29', completed_at: now.toISOString(),
      assignee_user_id: 'viewer', assignee_name: 'viewerさん', updated_by_user_id: 'admin', updated_by_name: '管理する人' });
    expect(JSON.stringify(patched)).not.toContain('@example.com');
    for (const patch of [{ assignee_user_id: 'outsider' }, { assignee_user_id: 'missing' }]) {
      expect((await api(`teams/${teamId}/goals/${goal.id}`, 'PATCH', patch)).status).toBe(400);
    }
    for (const patch of [{ assignee_user_id: 1 }, { assignee_user_id: '' }, { title: '' }, { team_id: null }, { parent_id: null }, { updated_by_user_id: 'x' }]) {
      expect((await api(`teams/${teamId}/goals/${goal.id}`, 'PATCH', patch)).status).toBe(400);
    }
    const cleared = (await call(`teams/${teamId}/goals/${goal.id}`, 'PATCH', { assignee_user_id: null, completed: false }, 'editor', 200)).goal;
    expect(cleared).toMatchObject({ assignee_user_id: null, assignee_name: null, completed_at: null, updated_by_name: 'editorさん' });
    // 本文が変わったときだけ前の版を残し、最新20件にする。
    expect((await stores.goals.listBodyVersions(goal.id)).map((version) => version.body)).toEqual(['']);
    for (let i = 1; i <= 21; i++) await call(`teams/${teamId}/goals/${goal.id}`, 'PATCH', { body: `版${i}` }, 'editor', 200);
    await call(`teams/${teamId}/goals/${goal.id}`, 'PATCH', { body: '版21', title: '本文は同じ' }, 'editor', 200);
    const history = await stores.goals.listBodyVersions(goal.id);
    expect(history.map((version) => version.body)).toEqual(Array.from({ length: 20 }, (_, i) => `版${20 - i}`));
    expect(history.every((version) => version.source === null)).toBe(true);
    const list: GoalSummary[] = (await call(`teams/${teamId}/goals`, 'GET', undefined, 'viewer', 200)).goals;
    for (const item of list) { expect(item).not.toHaveProperty('body'); expect(item).not.toHaveProperty('ideal'); }
    // 最後に直した人が抜けたら名前は null になる（メールは出さない）。
    expect((await api(`teams/${teamId}/members/editor`, 'DELETE', undefined, 'editor')).status).toBe(204);
    expect((await call(`teams/${teamId}/goals/${goal.id}`, 'GET', undefined, 'viewer', 200)).goal).toMatchObject({ updated_by_user_id: 'editor', updated_by_name: null });
  });

  it('admin の削除で子孫も見えなくなり、削除したゴールはどの窓口でも404', async () => {
    const teamId = await setupTeam();
    const parent = await teamGoal(teamId, '親');
    const child = await teamGoal(teamId, '子', parent.id);
    const grandchild = await teamGoal(teamId, '孫', child.id);
    const comment: TeamComment = (await call(`teams/${teamId}/goals/${child.id}/comments`, 'POST', { text: '記録' }, 'admin', 201)).comment;
    expect((await api(`teams/${teamId}/goals/${parent.id}`, 'DELETE')).status).toBe(204);
    expect((await call(`teams/${teamId}/goals`, 'GET', undefined, 'admin', 200)).goals).toEqual([]);
    for (const goal of [parent, child, grandchild]) for (const [suffix, method, body] of [
      ['', 'GET', undefined], ['', 'PATCH', { title: 'x' }], ['', 'DELETE', undefined], ['/move', 'POST', { parent_id: null, index: 0 }],
      ['/comments', 'GET', undefined], ['/comments', 'POST', { text: 'x' }],
    ] as const) expect((await api(`teams/${teamId}/goals/${goal.id}${suffix}`, method, body)).status, `${method} ${goal.title}${suffix}`).toBe(404);
    expect((await api(`teams/${teamId}/comments/${comment.id}`, 'DELETE')).status).toBe(404);
    expect((await api(`teams/${teamId}/goals`, 'POST', { title: 'x', parent_id: child.id })).status).toBe(404);
  });

  it('グループの中の移動は兄弟を詰め、自分と子孫の下・範囲外は400', async () => {
    const teamId = await setupTeam();
    const root = await teamGoal(teamId, '親');
    const [a, b, c] = [await teamGoal(teamId, 'A', root.id), await teamGoal(teamId, 'B', root.id), await teamGoal(teamId, 'C', root.id)];
    const grandchild = await teamGoal(teamId, '孫', a!.id);
    const list = async () => (await call(`teams/${teamId}/goals`, 'GET', undefined, 'viewer', 200)).goals as GoalSummary[];
    const moved = (await call(`teams/${teamId}/goals/${c!.id}/move`, 'POST', { parent_id: root.id, index: 0 }, 'editor', 200)).goal;
    expect(moved).toMatchObject({ updated_by_user_id: 'editor', updated_by_name: 'editorさん' });
    expect((await list()).filter((goal) => goal.parent_id === root.id).map((goal) => [goal.id, goal.sort_order])).toEqual([[c!.id, 0], [a!.id, 1], [b!.id, 2]]);
    await call(`teams/${teamId}/goals/${a!.id}/move`, 'POST', { parent_id: null, index: 0 }, 'editor', 200);
    expect((await list()).filter((goal) => goal.parent_id === root.id).map((goal) => goal.sort_order)).toEqual([0, 1]);
    expect((await list()).filter((goal) => goal.parent_id === null).map((goal) => [goal.id, goal.sort_order])).toEqual([[a!.id, 0], [root.id, 1]]);
    for (const parent_id of [a!.id, grandchild.id]) expect((await api(`teams/${teamId}/goals/${a!.id}/move`, 'POST', { parent_id, index: 0 })).status).toBe(400);
    for (const index of [-1, 0.5, 99, '0', null]) expect((await api(`teams/${teamId}/goals/${a!.id}/move`, 'POST', { parent_id: null, index })).status).toBe(400);
    expect((await api(`teams/${teamId}/goals/${a!.id}/move`, 'POST', { parent_id: 'missing', index: 0 })).status).toBe(404);
  });

  it('グループのコメントは表示名で返し、viewer も書け、自分のコメントだけ消せる', async () => {
    const teamId = await setupTeam();
    const goal = await teamGoal(teamId);
    const response = await api(`teams/${teamId}/goals/${goal.id}/comments`, 'POST', { text: '  見る人より  ' }, 'viewer');
    expect(response.status).toBe(201);
    const comment: TeamComment = (await response.json()).comment;
    expect(comment).toEqual({ id: expect.any(String), goal_id: goal.id, user_id: 'viewer', display_name: 'viewerさん', text: '見る人より',
      created_at: now.toISOString(), ai_name: null });
    const listing = await api(`teams/${teamId}/goals/${goal.id}/comments`, 'GET', undefined, 'editor');
    const text = await listing.text();
    expect(text).not.toContain('@example.com');
    expect(JSON.parse(text).comments).toEqual([comment]);
    for (const body of [{ text: '' }, { text: '文'.repeat(4001) }, { text: null }]) expect((await api(`teams/${teamId}/goals/${goal.id}/comments`, 'POST', body)).status).toBe(400);
    expect((await api(`teams/${teamId}/comments/${comment.id}`, 'DELETE', undefined, 'admin')).status).toBe(404);
    expect((await api(`teams/${teamId}/comments/${comment.id}`, 'DELETE', undefined, 'viewer')).status).toBe(204);
    expect((await api(`teams/${teamId}/comments/${comment.id}`, 'DELETE', undefined, 'viewer')).status).toBe(404);
    expect((await call(`teams/${teamId}/goals/${goal.id}/comments`, 'GET', undefined, 'viewer', 200)).comments).toEqual([]);
    // 抜けた人のコメントは残り、名前は null になる。
    const kept = (await call(`teams/${teamId}/goals/${goal.id}/comments`, 'POST', { text: '残る' }, 'editor', 201)).comment;
    await call(`teams/${teamId}/members/editor`, 'DELETE', undefined, 'admin', 204);
    expect((await call(`teams/${teamId}/goals/${goal.id}/comments`, 'GET', undefined, 'viewer', 200)).comments).toEqual([{ ...kept, display_name: null }]);
  });

  it('個人のゴールを子孫ごとグループへ移せるのは持ち主で editor 以上だけ', async () => {
    const teamId = await setupTeam();
    const target = await teamGoal(teamId, '移す先');
    await teamGoal(teamId, '先にいる子', target.id);
    const personal = async (title: string, parent_id: string | null = null, who: Who = 'editor') =>
      (await call('goals', 'POST', { title, parent_id }, who, 201)).goal;
    const first = await personal('前');
    const root = await personal('移すゴール');
    const child = await personal('子', root.id);
    const grandchild = await personal('孫', child.id);
    const last = await personal('後');
    const viewerGoal = await personal('見る人の個人', null, 'viewer');
    const outsiderGoal = await personal('外の人の個人', null, 'outsider');
    const otherTeam = await newTeam('別', 'other', 'ほか');
    const foreign = await teamGoal(otherTeam.id, '別のゴール', null, 'other');
    expect((await api(`goals/${viewerGoal.id}/move-to-team`, 'POST', { team_id: teamId, parent_id: null }, 'viewer')).status).toBe(403);
    expect((await api(`goals/${outsiderGoal.id}/move-to-team`, 'POST', { team_id: teamId, parent_id: null }, 'outsider')).status).toBe(404);
    expect((await api(`goals/${root.id}/move-to-team`, 'POST', { team_id: teamId, parent_id: null }, 'admin')).status).toBe(404);
    expect((await api(`goals/${root.id}/move-to-team`, 'POST', { team_id: teamId, parent_id: foreign.id }, 'editor')).status).toBe(404);
    expect((await api(`goals/${root.id}/move-to-team`, 'POST', { team_id: otherTeam.id, parent_id: null }, 'editor')).status).toBe(404);
    for (const body of [{ team_id: teamId }, { team_id: '', parent_id: null }, { team_id: teamId, parent_id: 1 }, { team_id: teamId, parent_id: null, extra: 1 }]) {
      expect((await api(`goals/${root.id}/move-to-team`, 'POST', body, 'editor')).status).toBe(400);
    }
    expect((await call('goals', 'GET', undefined, 'editor', 200)).goals.map((goal: GoalSummary) => goal.id).sort())
      .toEqual([first.id, root.id, child.id, grandchild.id, last.id].sort());
    now = new Date('2026-11-24T01:00:00.000Z');
    const moved = (await call(`goals/${root.id}/move-to-team`, 'POST', { team_id: teamId, parent_id: target.id }, 'editor', 200)).goal;
    expect(moved).toMatchObject({ id: root.id, team_id: teamId, parent_id: target.id, sort_order: 1, user_id: 'editor',
      updated_by_user_id: 'editor', updated_by_name: 'editorさん', updated_at: now.toISOString() });
    const teamList: GoalSummary[] = (await call(`teams/${teamId}/goals`, 'GET', undefined, 'viewer', 200)).goals;
    expect(teamList.filter((goal) => [root.id, child.id, grandchild.id].includes(goal.id)).map((goal) => [goal.id, goal.team_id, goal.parent_id]))
      .toEqual(expect.arrayContaining([[root.id, teamId, target.id], [child.id, teamId, root.id], [grandchild.id, teamId, child.id]]));
    expect(teamList).toHaveLength(5);
    const remaining: GoalSummary[] = (await call('goals', 'GET', undefined, 'editor', 200)).goals;
    expect(remaining.map((goal) => [goal.id, goal.sort_order])).toEqual([[first.id, 0], [last.id, 1]]);
    for (const id of [root.id, child.id, grandchild.id]) expect((await api(`goals/${id}`, 'GET', undefined, 'editor')).status).toBe(404);
    expect((await api(`goals/${root.id}/move-to-team`, 'POST', { team_id: teamId, parent_id: null }, 'editor')).status).toBe(404);
    // 移したゴールは viewer も読め、admin なら消せる。
    expect((await call(`teams/${teamId}/goals/${grandchild.id}`, 'GET', undefined, 'viewer', 200)).goal.title).toBe('孫');
    // いちばん上へ移すと最上位の兄弟の最後に入る。
    const top = (await call(`goals/${last.id}/move-to-team`, 'POST', { team_id: teamId, parent_id: null }, 'editor', 200)).goal;
    expect(top).toMatchObject({ parent_id: null, sort_order: 1 });
    expect((await call('goals', 'GET', undefined, 'editor', 200)).goals.map((goal: GoalSummary) => [goal.id, goal.sort_order])).toEqual([[first.id, 0]]);
  });

  it('全窓口で未ログインは401、共通の Origin・Content-Type の検査も効く', async () => {
    const teamId = await setupTeam();
    for (const [path, method, body] of [
      ['teams', 'GET', undefined], ['teams', 'POST', { name: 'x', display_name: 'x' }], [`teams/${teamId}`, 'PATCH', { name: 'x' }],
      [`teams/${teamId}`, 'DELETE', undefined], [`teams/${teamId}/members`, 'GET', undefined], [`teams/${teamId}/members/admin`, 'PATCH', { role: 'admin' }],
      [`teams/${teamId}/members/admin`, 'DELETE', undefined], [`teams/${teamId}/me`, 'PATCH', { display_name: 'x' }],
      [`teams/${teamId}/invitations`, 'GET', undefined], [`teams/${teamId}/invitations`, 'POST', { role: 'viewer' }],
      [`teams/${teamId}/invitations/x`, 'DELETE', undefined], ['invitations/accept', 'POST', { token: 'x', display_name: 'x' }],
      [`teams/${teamId}/goals`, 'GET', undefined], [`teams/${teamId}/goals`, 'POST', { title: 'x' }], [`teams/${teamId}/goals/x`, 'GET', undefined],
      [`teams/${teamId}/goals/x`, 'PATCH', { title: 'x' }], [`teams/${teamId}/goals/x`, 'DELETE', undefined],
      [`teams/${teamId}/goals/x/move`, 'POST', { parent_id: null, index: 0 }], [`teams/${teamId}/goals/x/comments`, 'GET', undefined],
      [`teams/${teamId}/goals/x/comments`, 'POST', { text: 'x' }], [`teams/${teamId}/comments/x`, 'DELETE', undefined],
      ['goals/x/move-to-team', 'POST', { team_id: teamId, parent_id: null }],
    ] as const) expect((await api(path, method, body, '')).status, `${method} ${path}`).toBe(401);
    for (const path of ['teams', 'invitations/peek', 'invitations/accept', `teams/${teamId}/goals`]) {
      expect((await api(path, 'POST', { title: 'x' }, 'admin', { Origin: 'https://other.example' })).status).toBe(403);
      expect((await api(path, 'POST', { title: 'x' }, 'admin', { 'Content-Type': 'text/plain' })).status).toBe(415);
    }
    expect((await api(`teams/${teamId}`, 'DELETE', undefined, 'admin', { Origin: 'null' })).status).toBe(403);
  });
});
