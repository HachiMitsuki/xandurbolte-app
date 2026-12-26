import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { createMemoryStores } from '../src/server/stores/memory';
import { createSession } from '../src/server/session';
import { goalCondition, requestInstructions } from '../src/server/claude-service';
import type { MachineRecord, Stores } from '../src/server/stores/types';
import type { ClaudeRequest, CreatedMachine } from '../src/shared/claude-requests';
import type { Goal, GoalSummary } from '../src/shared/goals';
import type { CreatedApiKey } from '../src/shared/keys';
import type { TeamComment, TeamGoal } from '../src/shared/teams';
import type { TodayTodo } from '../src/shared/today';
import { sqliteStores } from './today-sqlite';

const origin = 'https://xandurbolte.example';
type Who = 'admin' | 'editor' | 'viewer' | 'outsider';
const viewerOnly = 'このグループでは見るだけの権限です。';

// グループのゴールを、AI の口（MCP）・今日のToDo・Claude への依頼で、その人の権限の範囲で使う。
describe.each(['memory', 'D1 SQL'] as const)('グループのゴールと AI の口・今日のToDo・依頼 (%s)', (kind) => {
  let stores: Stores;
  let app: ReturnType<typeof createApp>;
  let fixture: ReturnType<typeof sqliteStores> | undefined;
  let now: Date;
  let teamId: string;
  const cookies: Record<string, string> = {};
  const keys: Record<string, CreatedApiKey> = {};
  const pcs: Record<string, CreatedMachine> = {};

  function api(path: string, method = 'GET', body?: unknown, who: Who = 'admin') {
    return app.request(`${origin}/api/${path}`, {
      method, headers: { Cookie: cookies[who]!, Origin: origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  async function call(path: string, method: string, body: unknown, who: Who, status: number): Promise<any> {
    const response = await api(path, method, body, who);
    expect(response.status, `${method} ${path} (${who})`).toBe(status);
    return status === 204 ? null : response.json();
  }
  async function tool(who: Who, name: string, args: Record<string, unknown> = {}) {
    const response = await app.request(`${origin}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${keys[who]!.secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    expect(response.status).toBe(200);
    const data = await response.json();
    if (data.error) return { code: data.error.code as number, isError: true, value: undefined, text: '' };
    const text: string = data.result.content[0].text;
    return { code: 0, isError: data.result.isError === true, value: JSON.parse(text), text };
  }
  async function value(who: Who, name: string, args: Record<string, unknown> = {}) {
    const result = await tool(who, name, args);
    expect(result.isError, `${name} (${who}): ${JSON.stringify(result.value)}`).toBe(false);
    return result.value;
  }
  function machine(who: Who, path: string, body: unknown = {}) {
    return app.request(`${origin}/api/machine/${path}`, { method: 'POST', headers: {
      Authorization: `Bearer ${pcs[who]!.secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }
  const finish = (who: Who, id: string, result = '終わりました') =>
    machine(who, `requests/${id}/finish`, { status: 'done', result, claude_session_id: '44444444-4444-4444-8444-444444444444', error: null });
  async function join(who: Who, role: 'editor' | 'viewer') {
    const { secret } = await call(`teams/${teamId}/invitations`, 'POST', { role }, 'admin', 201);
    await call('invitations/accept', 'POST', { token: secret, display_name: `${who}さん` }, who, 201);
  }
  async function teamGoal(title: string, parentId: string | null = null, who: Who = 'admin'): Promise<TeamGoal> {
    return (await call(`teams/${teamId}/goals`, 'POST', { title, parent_id: parentId }, who, 201)).goal;
  }
  async function today(who: Who): Promise<TodayTodo[]> { return (await call('today', 'GET', undefined, who, 200)).todos; }
  const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
  const tick = () => { now = new Date(now.getTime() + 1000); };

  beforeEach(async () => {
    now = new Date('2026-11-24T00:00:00.000Z');
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now });
    for (const id of ['admin', 'editor', 'viewer', 'outsider'] as const) {
      await stores.users.create({ id, email: `${id}@example.com`, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
      cookies[id] = `xb_session=${await createSession(stores.sessions, id, now)}`;
      keys[id] = await call('keys', 'POST', { name: `${id}の鍵` }, id, 201);
      pcs[id] = await call('machines', 'POST', { name: `${id}のPC` }, id, 201);
    }
    teamId = (await call('teams', 'POST', { name: '家族', display_name: '管理する人' }, 'admin', 201)).team.id;
    await join('editor', 'editor');
    await join('viewer', 'viewer');
  });
  afterEach(() => fixture?.close());

  it('list_teams と、メンバーなら読める get_goal・木・検索。道筋と子はグループの中だけで、メールアドレスは返さない', async () => {
    expect(await value('viewer', 'list_teams')).toEqual({ teams: [{ id: teamId, name: '家族', role: 'viewer', display_name: 'viewerさん' }] });
    expect(await value('outsider', 'list_teams')).toEqual({ teams: [] });
    const root = (await value('admin', 'create_goal', { title: '根 needle', team_id: teamId })).goal;
    expect(root).toMatchObject({ team_id: teamId, user_id: 'admin', parent_id: null, updated_by_user_id: 'admin', last_ai_name: 'adminの鍵' });
    const child = (await value('editor', 'create_goal', { title: '子', parent_id: root.id, ideal: '理想 needle' })).goal;
    const grandchild = (await value('editor', 'create_goal', { title: '孫', parent_id: child.id, body: '本文 needle' })).goal;
    tick();
    await value('admin', 'add_comment', { goal_id: child.id, text: 'AI のコメント' });
    tick();
    await call(`teams/${teamId}/goals/${child.id}/comments`, 'POST', { text: '人のコメント' }, 'viewer', 201);
    const adminPersonal = (await value('admin', 'create_goal', { title: '個人 needle' })).goal;

    const detail = await tool('viewer', 'get_goal', { goal_id: child.id });
    expect(detail.isError).toBe(false);
    expect(detail.text).not.toContain('@example.com');
    expect(detail.value.team).toEqual({ id: teamId, name: '家族', role: 'viewer' });
    expect(detail.value.goal).toMatchObject({ id: child.id, ideal: '理想 needle', team_id: teamId, updated_by_user_id: 'editor', updated_by_name: 'editorさん' });
    expect(ids(detail.value.parent_path)).toEqual([root.id]);
    expect(ids(detail.value.children)).toEqual([grandchild.id]);
    expect(detail.value.comments.map((c: TeamComment) => [c.user_id, c.display_name, c.ai_name, c.text])).toEqual([
      ['viewer', 'viewerさん', null, '人のコメント'], ['admin', '管理する人', 'adminの鍵', 'AI のコメント']]);
    for (const comment of detail.value.comments) expect(comment).not.toHaveProperty('email');
    expect(detail.value.in_today).toBe(false);
    expect((await value('admin', 'get_goal', { goal_id: adminPersonal.id })).team).toBeNull();
    const listed = await tool('editor', 'list_comments', { goal_id: child.id });
    expect(listed.text).not.toContain('@example.com');
    expect(listed.value.comments.map((c: TeamComment) => c.display_name)).toEqual(['管理する人', 'viewerさん']);

    const tree = (await value('viewer', 'get_goal_tree', { team_id: teamId })).goals;
    expect(ids(tree)).toEqual([root.id]);
    expect(ids(tree[0].children)).toEqual([child.id]);
    expect(ids(tree[0].children[0].children)).toEqual([grandchild.id]);
    expect(ids((await value('viewer', 'get_goal_tree', { goal_id: child.id })).goals[0].children)).toEqual([grandchild.id]);
    expect((await value('viewer', 'get_goal_tree', { goal_id: child.id, team_id: teamId, max_depth: 1 })).goals).toEqual([
      expect.objectContaining({ id: child.id, children: [] })]);
    // team_id を渡さない木と検索は、今までどおり個人のゴールだけ。
    expect(ids((await value('admin', 'get_goal_tree')).goals)).toEqual([adminPersonal.id]);
    expect(ids((await value('admin', 'search_goals', { query: 'needle' })).goals)).toEqual([adminPersonal.id]);
    expect((await value('viewer', 'search_goals', { query: 'needle' })).goals).toEqual([]);
    const found = (await value('viewer', 'search_goals', { query: 'needle', team_id: teamId })).goals;
    expect(ids(found).sort()).toEqual([root.id, child.id, grandchild.id].sort());
    expect(ids(found.find((goal: GoalSummary) => goal.id === grandchild.id).parent_path)).toEqual([root.id, child.id]);
    for (const goal of found) { expect(goal).not.toHaveProperty('body'); expect(goal).not.toHaveProperty('ideal'); }
    expect((await value('viewer', 'search_goals', { query: 'needle', team_id: teamId, limit: 1 })).goals).toHaveLength(1);

    // 別のグループ・個人のゴールと team_id が合わないときは見つからない。
    const otherTeam = (await call('teams', 'POST', { name: '別', display_name: 'ほか' }, 'admin', 201)).team;
    for (const args of [{ goal_id: child.id, team_id: otherTeam.id }, { goal_id: adminPersonal.id, team_id: teamId }]) {
      expect((await tool('admin', 'get_goal_tree', args)).value.error).toMatch(/見つかりません/);
    }
    for (const [name, args] of [['get_goal', { goal_id: child.id }], ['list_comments', { goal_id: child.id }], ['get_goal_tree', { goal_id: child.id }],
      ['get_goal_tree', { team_id: teamId }], ['search_goals', { query: 'needle', team_id: teamId }], ['get_goal_tree', { team_id: otherTeam.id }]] as const) {
      const result = await tool(name === 'get_goal_tree' && 'team_id' in args && args.team_id === otherTeam.id ? 'viewer' : 'outsider', name, args);
      expect(result.isError, name).toBe(true);
      expect(result.value.error, name).toMatch(/見つかりません/);
    }
  });

  it('見るだけの人は MCP で書けず日本語の isError、コメントと自分の今日のToDoはでき、ゴールの中身は変わらない', async () => {
    const root = await teamGoal('根');
    const before = await stores.teamGoals.findGoal(teamId, root.id);
    for (const [name, args] of [
      ['create_goal', { title: 'x', team_id: teamId }], ['create_goal', { title: 'x', parent_id: root.id }],
      ['update_goal', { goal_id: root.id, title: 'x' }], ['update_goal', { goal_id: root.id, assignee_user_id: 'viewer' }],
      ['write_goal_body', { goal_id: root.id, mode: 'append', markdown: 'x' }], ['complete_goal', { goal_id: root.id }],
      ['create_claude_request', { goal_id: root.id, machine: 'viewerのPC', text: '', model: 'opus' }], ['create_claude_request', { goal_id: root.id, machine: 'missing', text: '', model: 'opus' }],
    ] as const) {
      const result = await tool('viewer', name, args);
      expect(result.isError, name).toBe(true);
      expect(result.value, name).toEqual({ error: viewerOnly });
    }
    expect(await stores.teamGoals.findGoal(teamId, root.id)).toEqual(before);
    expect(await stores.teamGoals.listGoals(teamId)).toHaveLength(1);
    expect(await stores.goals.listBodyVersions(root.id)).toEqual([]);
    expect((await call(`teams/${teamId}/goals/${root.id}/claude-requests`, 'GET', undefined, 'viewer', 200)).requests).toEqual([]);

    tick();
    const comment = (await value('viewer', 'add_comment', { goal_id: root.id, text: '  見る人のAI  ' })).comment;
    expect(comment).toEqual({ id: expect.any(String), goal_id: root.id, user_id: 'viewer', display_name: 'viewerさん', text: '見る人のAI',
      created_at: now.toISOString(), ai_name: 'viewerの鍵' });
    expect((await value('admin', 'list_comments', { goal_id: root.id })).comments).toEqual([comment]);
    expect((await call(`teams/${teamId}/goals/${root.id}/comments`, 'GET', undefined, 'editor', 200)).comments).toEqual([comment]);
    // AI のコメントは AI の印だけを付け、最後に直した人・更新時刻は変えない。
    expect(await stores.teamGoals.findGoal(teamId, root.id)).toEqual({ ...before!, last_ai_at: now.toISOString(), last_ai_name: 'viewerの鍵' });
    const stamped = await stores.teamGoals.findGoal(teamId, root.id);

    tick();
    const todo = (await value('viewer', 'add_today_todo', { goal_id: root.id })).todo;
    expect(todo).toEqual({ goal_id: root.id, sort_order: 0, added_at: now.toISOString(), title: '根', parent_id: null, status: 'none', due_date: null,
      completed_at: null, team_id: teamId, team_name: '家族' });
    expect((await value('viewer', 'add_today_todo', { goal_id: root.id })).todo).toEqual(todo);
    expect((await value('viewer', 'get_goal', { goal_id: root.id })).in_today).toBe(true);
    expect((await value('viewer', 'list_today_todos')).todos).toEqual([todo]);
    expect((await value('admin', 'list_today_todos')).todos).toEqual([]);
    expect(await value('viewer', 'remove_today_todo', { goal_id: root.id })).toEqual({ removed: true });
    expect((await tool('viewer', 'remove_today_todo', { goal_id: root.id })).isError).toBe(true);
    // 自分の今日のToDoに入れる・外すだけで、グループのゴールには印を付けない。
    expect(await stores.teamGoals.findGoal(teamId, root.id)).toEqual(stamped);
  });

  it('書ける人は MCP で作る・直す・担当・本文・完了ができ、最後に直した人は鍵の持ち主、AI の印と本文の版は鍵の名前', async () => {
    const root = (await value('editor', 'create_goal', { title: '根', team_id: teamId, ideal: '理想', body: '最初', status: 'doing', due_date: '2028-02-29' })).goal;
    expect(root).toMatchObject({ team_id: teamId, user_id: 'editor', updated_by_user_id: 'editor', last_ai_name: 'editorの鍵', last_ai_at: now.toISOString(),
      status: 'doing', due_date: '2028-02-29', ideal_length: 2, body_length: 2 });
    expect(root).not.toHaveProperty('body');
    expect(root).not.toHaveProperty('ideal');
    tick();
    const updated = (await value('admin', 'update_goal', { goal_id: root.id, title: '  直した  ', assignee_user_id: 'viewer' })).goal;
    expect(updated).toMatchObject({ title: '直した', assignee_user_id: 'viewer', assignee_name: 'viewerさん', updated_by_user_id: 'admin',
      updated_by_name: '管理する人', last_ai_name: 'adminの鍵', last_ai_at: now.toISOString(), updated_at: now.toISOString() });
    for (const assignee of ['outsider', 'missing']) {
      expect((await tool('admin', 'update_goal', { goal_id: root.id, assignee_user_id: assignee })).value).toEqual({ error: '担当者はこのグループのメンバーから選んでください。' });
    }
    expect((await value('editor', 'update_goal', { goal_id: root.id, assignee_user_id: null })).goal).toMatchObject({ assignee_user_id: null, assignee_name: null });
    for (const args of [{ goal_id: root.id, assignee_user_id: '' }, { goal_id: root.id, assignee_user_id: 1 }, { goal_id: root.id, team_id: teamId }]) {
      expect((await tool('admin', 'update_goal', args)).code).toBe(-32602);
    }
    expect((await tool('admin', 'create_goal', { title: 'x', team_id: '' })).code).toBe(-32602);

    tick();
    await value('editor', 'write_goal_body', { goal_id: root.id, mode: 'append', markdown: '追記' });
    await value('editor', 'write_goal_body', { goal_id: root.id, mode: 'replace', markdown: '最初\n\n追記' });
    expect((await value('viewer', 'get_goal', { goal_id: root.id })).goal).toMatchObject({ body: '最初\n\n追記', updated_by_user_id: 'editor', last_ai_name: 'editorの鍵' });
    // AI は呼び出しごとに前の版を残す（同じ本文でも）。
    expect((await stores.goals.listBodyVersions(root.id)).map((version) => [version.body, version.source])).toEqual([
      ['最初\n\n追記', 'editorの鍵'], ['最初', 'editorの鍵']]);
    expect((await value('editor', 'complete_goal', { goal_id: root.id })).goal.completed_at).toBe(now.toISOString());
    expect((await value('editor', 'complete_goal', { goal_id: root.id, undo: true })).goal.completed_at).toBeNull();
    // 人の編集は AI の版の印を付けない。
    await call(`teams/${teamId}/goals/${root.id}`, 'PATCH', { body: '人の本文' }, 'admin', 200);
    expect((await stores.goals.listBodyVersions(root.id))[0]).toMatchObject({ body: '最初\n\n追記', source: null });

    const otherTeam = (await call('teams', 'POST', { name: '別', display_name: 'ほか' }, 'editor', 201)).team;
    expect((await tool('editor', 'create_goal', { title: 'x', parent_id: root.id, team_id: otherTeam.id })).value.error).toMatch(/見つかりません/);
    const child = (await value('editor', 'create_goal', { title: '子', parent_id: root.id, team_id: teamId })).goal;
    expect(child).toMatchObject({ parent_id: root.id, team_id: teamId, updated_by_user_id: 'editor' });
    const top = (await value('editor', 'create_goal', { title: '別のいちばん上', team_id: otherTeam.id })).goal;
    expect(top).toMatchObject({ parent_id: null, team_id: otherTeam.id, sort_order: 0 });
    const mine = (await value('editor', 'create_goal', { title: '個人' })).goal;
    expect(mine).toMatchObject({ team_id: null, updated_by_user_id: null });
    expect((await tool('editor', 'update_goal', { goal_id: mine.id, assignee_user_id: 'editor' })).value).toEqual({ error: '担当者はグループのゴールだけに付けられます。' });
    expect(ids((await call(`teams/${teamId}/goals`, 'GET', undefined, 'viewer', 200)).goals).sort()).toEqual([root.id, child.id].sort());
    expect(ids((await call('goals', 'GET', undefined, 'editor', 200)).goals)).toEqual([mine.id]);

    // 外された人・消したグループのゴールは見つからない扱い。
    await call(`teams/${teamId}/members/editor`, 'DELETE', undefined, 'admin', 204);
    for (const [name, args] of [['get_goal', { goal_id: root.id }], ['update_goal', { goal_id: root.id, title: 'x' }],
      ['add_comment', { goal_id: root.id, text: 'x' }], ['add_today_todo', { goal_id: root.id }], ['create_goal', { title: 'x', team_id: teamId }]] as const) {
      expect((await tool('editor', name, args)).value.error, name).toMatch(/見つかりません/);
    }
    await call(`teams/${teamId}`, 'DELETE', undefined, 'admin', 204);
    expect((await tool('admin', 'get_goal', { goal_id: root.id })).value.error).toMatch(/見つかりません/);
    expect((await value('admin', 'list_teams')).teams).toEqual([]);
  });

  it('今日のToDo: メンバーなら入れられグループ名が付き、子の自動追加は作った本人だけ。抜ける・外される・グループを消すと出ない', async () => {
    const root = await teamGoal('根');
    for (const who of ['admin', 'editor', 'viewer'] as const) expect((await api('today', 'POST', { goal_id: root.id }, who)).status).toBe(201);
    expect(await today('viewer')).toEqual([{ goal_id: root.id, sort_order: 0, added_at: now.toISOString(), title: '根', parent_id: null, status: 'none',
      due_date: null, completed_at: null, team_id: teamId, team_name: '家族' }]);
    for (const [path, method, body] of [['today', 'POST', { goal_id: root.id }], [`today/${root.id}`, 'DELETE', undefined],
      ['today/move', 'POST', { goal_id: root.id, index: 0 }]] as const) expect((await api(path, method, body, 'outsider')).status).toBe(404);

    const child = await teamGoal('人の子', root.id, 'editor');
    expect((await today('editor')).map((row) => row.goal_id)).toEqual([root.id, child.id]);
    expect((await today('admin')).map((row) => row.goal_id)).toEqual([root.id]);
    const viaMcp = (await value('admin', 'create_goal', { title: 'AI の子', parent_id: root.id })).goal;
    expect((await today('admin')).map((row) => row.goal_id)).toEqual([root.id, viaMcp.id]);
    expect((await today('editor')).map((row) => row.goal_id)).toEqual([root.id, child.id]);
    expect((await call('today/move', 'POST', { goal_id: child.id, index: 0 }, 'editor', 200)).todos.map((row: TodayTodo) => row.goal_id)).toEqual([child.id, root.id]);
    await call(`teams/${teamId}/goals/${root.id}`, 'PATCH', { completed: true }, 'editor', 200);
    expect((await today('viewer'))[0]).toMatchObject({ goal_id: root.id, completed_at: now.toISOString() });
    await call(`teams/${teamId}`, 'PATCH', { name: '新しい名前' }, 'admin', 200);
    expect((await today('viewer'))[0]!.team_name).toBe('新しい名前');

    // 抜けた人（自分で）・外された人の ToDo からは出ず、追加・解除・並べ替えも見つからない扱い。
    await call(`teams/${teamId}/members/viewer`, 'DELETE', undefined, 'viewer', 204);
    await call(`teams/${teamId}/members/editor`, 'DELETE', undefined, 'admin', 204);
    for (const who of ['viewer', 'editor'] as const) {
      expect(await today(who)).toEqual([]);
      expect((await value(who, 'list_today_todos', { include_completed_today: true })).todos).toEqual([]);
      for (const [path, method, body] of [['today', 'POST', { goal_id: root.id }], [`today/${root.id}`, 'DELETE', undefined],
        ['today/move', 'POST', { goal_id: root.id, index: 0 }]] as const) expect((await api(path, method, body, who)).status, `${who} ${path}`).toBe(404);
    }
    // 招待でもう一度入れば、残っていた行がまた見える。
    await join('viewer', 'viewer');
    expect((await today('viewer')).map((row) => row.goal_id)).toEqual([root.id]);

    // 個人のゴールをグループへ移すと、ToDo の行はグループのゴールとして見える。
    const personal = (await call('goals', 'POST', { title: '個人' }, 'admin', 201)).goal as Goal;
    await call('today', 'POST', { goal_id: personal.id }, 'admin', 201);
    expect((await today('admin')).at(-1)).toMatchObject({ goal_id: personal.id, team_id: null, team_name: null });
    await call(`goals/${personal.id}/move-to-team`, 'POST', { team_id: teamId, parent_id: null }, 'admin', 200);
    expect((await today('admin')).at(-1)).toMatchObject({ goal_id: personal.id, team_id: teamId, team_name: '新しい名前' });
    const kept = (await call('goals', 'POST', { title: '残る個人' }, 'admin', 201)).goal as Goal;
    await call('today', 'POST', { goal_id: kept.id }, 'admin', 201);
    await call(`teams/${teamId}`, 'DELETE', undefined, 'admin', 204);
    expect((await today('admin')).map((row) => row.goal_id)).toEqual([kept.id]);
    expect(await today('viewer')).toEqual([]);
  });

  it('Claude への依頼: 書ける人は自分のパソコンで頼め、結果の全文は本人だけに見える', async () => {
    const goal = await teamGoal('調べるゴール');
    const path = `teams/${teamId}/goals/${goal.id}/claude-requests`;
    expect(await call(path, 'POST', { machine_id: pcs.viewer!.machine.id, text: '', model: 'opus' }, 'viewer', 403)).toEqual({ error: 'この操作をする権限がありません。' });
    for (const [method, body] of [['GET', undefined], ['POST', { machine_id: pcs.outsider!.machine.id, text: '', model: 'opus' }]] as const) {
      expect((await api(path, method, body, 'outsider')).status).toBe(404);
      expect((await api(`goals/${goal.id}/claude-requests`, method, body, 'editor')).status).toBe(404);
    }
    expect((await api(path, 'POST', { machine_id: pcs.admin!.machine.id, text: '', model: 'opus' }, 'editor')).status).toBe(404);
    for (const body of [{ machine_id: pcs.editor!.machine.id }, { machine_id: pcs.editor!.machine.id, text: '', extra: 1 }, { machine_id: 1, text: '', model: 'opus' },
      { machine_id: pcs.editor!.machine.id, text: '', model: 'opus', effort: 'max' }]) {
      expect((await api(path, 'POST', body, 'editor')).status).toBe(400);
    }
    const request: ClaudeRequest = (await call(path, 'POST', { machine_id: pcs.editor!.machine.id, text: '調べて', model: 'opus', effort: 'high' }, 'editor', 201)).request;
    expect(request).toMatchObject({ user_id: 'editor', goal_id: goal.id, requested_by: '本人', status: 'queued', model: 'opus', effort: 'high' });
    expect((await call(`teams/${teamId}/goals/${goal.id}/comments`, 'GET', undefined, 'viewer', 200)).comments).toEqual([expect.objectContaining({
      user_id: 'editor', display_name: 'editorさん', text: '依頼（本人 → editorのPC・Opus・effort high）: 調べて', ai_name: null })]);
    // ほかのメンバーには、依頼の一覧にも1件読みにも出ず、返事・取り消しもできない。
    expect(ids((await call(path, 'GET', undefined, 'editor', 200)).requests)).toEqual([request.id]);
    for (const who of ['admin', 'viewer'] as const) {
      expect((await call(path, 'GET', undefined, who, 200)).requests).toEqual([]);
      expect((await value(who, 'list_claude_requests', { goal_id: goal.id })).requests).toEqual([]);
      expect((await value(who, 'list_claude_requests')).requests).toEqual([]);
      expect(await stores.claudeRequests.findVisible(who, request.id)).toBeNull();
      for (const action of ['reply', 'cancel']) expect((await api(`claude-requests/${request.id}/${action}`, 'POST', { text: '' }, who)).status).toBe(404);
      expect((await tool(who, 'reply_claude_request', { request_id: request.id, text: '' })).isError).toBe(true);
    }

    const claimed = await (await machine('editor', 'claim')).json();
    expect(claimed).toEqual({ team: true, signed_request: null, signed_reply: null, id: request.id, goal: { id: goal.id, title: goal.title }, machine_name: 'editorのPC', model: 'opus', effort: 'high', claude_session_id: null, check_command: null,
      prompt: `/goal 頼んだ人: 本人\nパソコン名: editorのPC\n使うモデル: Opus（effort: high）\nゴール名: ${goal.title}\nゴール ID: ${goal.id}\nグループ『家族』のゴール（グループ ID: ${teamId}）\n頼まれたこと: 調べて\n\n${requestInstructions}\n\n${goalCondition}` });
    expect((await machine('admin', 'claim')).status).toBe(204);
    tick();
    expect((await finish('editor', request.id)).status).toBe(204);
    expect((await call(`teams/${teamId}/goals/${goal.id}/comments`, 'GET', undefined, 'viewer', 200)).comments.at(-1)).toEqual({ id: expect.any(String),
      goal_id: goal.id, user_id: 'editor', display_name: 'editorさん', text: '依頼が終わりました。結果は、頼んだ人だけに見えます（このゴールの「Claude への依頼」）。', created_at: now.toISOString(), ai_name: 'Claude（editorのPC）' });
    expect(await stores.teamGoals.findGoal(teamId, goal.id)).toMatchObject({ last_ai_name: 'Claude（editorのPC）', last_ai_at: now.toISOString(),
      updated_by_user_id: 'admin', updated_at: goal.updated_at });
    expect((await call(path, 'GET', undefined, 'editor', 200)).requests[0]).toMatchObject({ status: 'done', result: '終わりました', machine_name: 'editorのPC' });
    expect((await call(path, 'GET', undefined, 'admin', 200)).requests).toEqual([]);

    tick();
    const viaMcp = (await value('editor', 'create_claude_request', { goal_id: goal.id, machine: 'editorのPC', text: 'MCPから', model: 'opus' })).request;
    expect(viaMcp).toMatchObject({ requested_by: 'editorの鍵', user_id: 'editor' });
    expect(ids((await value('editor', 'list_claude_requests', { goal_id: goal.id })).requests)).toEqual([viaMcp.id, request.id]);
    expect(ids((await value('editor', 'list_claude_requests')).requests)).toEqual([viaMcp.id, request.id]);
    expect((await call(`claude-requests/${request.id}/reply`, 'POST', { text: '続けて' }, 'editor', 200)).request).toMatchObject({ status: 'queued', pending_text: '続けて' });
    // 見るだけの人になると、返事も新しい依頼もできず、待ちの依頼は受付役に渡らない。自分の依頼は読めて取り消せる。
    await call(`teams/${teamId}/members/editor`, 'PATCH', { role: 'viewer' }, 'admin', 200);
    expect((await machine('editor', 'claim')).status).toBe(204);
    expect(await call(`claude-requests/${request.id}/reply`, 'POST', { text: 'もう一度' }, 'editor', 403)).toEqual({ error: viewerOnly });
    expect((await tool('editor', 'create_claude_request', { goal_id: goal.id, machine: 'editorのPC', text: '', model: 'opus' })).value).toEqual({ error: viewerOnly });
    expect(ids((await call(path, 'GET', undefined, 'editor', 200)).requests)).toEqual([viaMcp.id, request.id]);
    expect((await api(`claude-requests/${viaMcp.id}/cancel`, 'POST', {}, 'editor')).status).toBe(204);
    await call(`teams/${teamId}/members/editor`, 'PATCH', { role: 'editor' }, 'admin', 200);
    expect((await (await machine('editor', 'claim')).json()).id).toBe(request.id);
  });

  it.each([
    ['done', '非公開の結果', null, 'passed', '依頼が終わりました。結果は、頼んだ人だけに見えます（このゴールの「Claude への依頼」）。\n確かめ: 合格'],
    ['waiting', '非公開の質問', null, null, '依頼が返事を待っています。質問は、頼んだ人だけに見えます（このゴールの「Claude への依頼」）。'],
    ['failed', '', '非公開のエラー', 'failed', '依頼が失敗しました。くわしくは、頼んだ人だけに見えます（このゴールの「Claude への依頼」）。\n確かめ: 不合格'],
  ] as const)('グループの %s は定型文だけを共有する', async (status, result, error, checkStatus, message) => {
    const goal = await teamGoal('調査');
    const base = `teams/${teamId}/goals/${goal.id}`;
    const path = base + '/claude-requests';
    const { request } = await call(path, 'POST', { machine_id: pcs.editor!.machine.id, text: '調査して', model: 'opus', check_command: 'npm test' }, 'editor', 201);
    expect((await machine('editor', 'claim')).status).toBe(200);
    tick();
    const check = checkStatus && { status: checkStatus, attempts: 2, output: '非公開の出力' };
    expect((await machine('editor', `requests/${request.id}/finish`, {
      status, result, error, check, claude_session_id: '44444444-4444-4444-8444-444444444444',
    })).status).toBe(204);
    const args = { goal_id: goal.id };
    for (const who of ['admin', 'viewer'] as const) {
      for (const page of [await call(base + '/comments', 'GET', undefined, who, 200), await value(who, 'list_comments', args)]) {
        expect(page.comments.map((c: { text: string }) => c.text)).toContain(message);
        expect(JSON.stringify(page)).not.toContain('非公開');
      }
      expect((await call(path, 'GET', undefined, who, 200)).requests).toEqual([]);
      expect((await value(who, 'list_claude_requests', args)).requests).toEqual([]);
      expect((await value(who, 'list_request_events')).events).toEqual([]);
    }
    for (const page of [await call(path, 'GET', undefined, 'editor', 200), await value('editor', 'list_claude_requests', args)]) {
      expect(page.requests[0]).toMatchObject({ status, result, error, check_output: check?.output ?? null });
    }
  });

  it('Claude への依頼: 頼んだ人が抜けた・外された・グループが消えたあとは、結果を返せず依頼も読めない。見るだけになっても結果は返せる', async () => {
    const goal = await teamGoal('ゴール');
    const path = `teams/${teamId}/goals/${goal.id}/claude-requests`;
    const first: ClaudeRequest = (await call(path, 'POST', { machine_id: pcs.editor!.machine.id, text: '1', model: 'opus' }, 'editor', 201)).request;
    expect((await machine('editor', 'claim')).status).toBe(200);
    await call(`teams/${teamId}/members/editor`, 'PATCH', { role: 'viewer' }, 'admin', 200);
    expect((await finish('editor', first.id)).status).toBe(204);
    await call(`teams/${teamId}/members/editor`, 'PATCH', { role: 'editor' }, 'admin', 200);

    const second: ClaudeRequest = (await call(path, 'POST', { machine_id: pcs.editor!.machine.id, text: '2', model: 'opus' }, 'editor', 201)).request;
    expect((await machine('editor', 'claim')).status).toBe(200);
    const commentsBefore = ids(await stores.teamGoals.listComments(teamId, goal.id)).sort();
    await call(`teams/${teamId}/members/editor`, 'DELETE', undefined, 'admin', 204);
    const rejected = await finish('editor', second.id);
    expect(rejected.status).toBe(404);
    expect(await rejected.json()).toEqual({ error: '依頼が見つかりません。' });
    // 結果のコメントは増えない（抜けた人のコメントの表示名は null になる）。
    expect(ids(await stores.teamGoals.listComments(teamId, goal.id)).sort()).toEqual(commentsBefore);
    expect((await stores.teamGoals.listComments(teamId, goal.id)).every((comment) => comment.display_name === null)).toBe(true);
    expect(await stores.claudeRequests.findVisible('editor', second.id)).toBeNull();
    expect((await value('editor', 'list_claude_requests')).requests).toEqual([]);
    for (const action of ['reply', 'cancel']) expect((await api(`claude-requests/${first.id}/${action}`, 'POST', { text: '' }, 'editor')).status).toBe(404);
    // もう一度入れば、今の「ゴールがまた見えるようになったとき」と同じく続きを返せる。
    await join('editor', 'editor');
    expect((await finish('editor', second.id)).status).toBe(204);
    await call(`teams/${teamId}`, 'DELETE', undefined, 'admin', 204);
    expect((await value('editor', 'list_claude_requests')).requests).toEqual([]);
    expect(await stores.claudeRequests.findVisible('editor', first.id)).toBeNull();
  });

  it('個人のゴールは同じグループのメンバーにも一切出ない（MCP・今日のToDo・依頼・グループの窓口）', async () => {
    await teamGoal('グループ needle');
    const secret = (await call('goals', 'POST', { title: '秘密 needle' }, 'admin', 201)).goal as Goal;
    await call(`goals/${secret.id}/comments`, 'POST', { text: '秘密のコメント' }, 'admin', 201);
    await call(`goals/${secret.id}/claude-requests`, 'POST', { machine_id: pcs.admin!.machine.id, text: '秘密の依頼', model: 'opus' }, 'admin', 201);
    for (const who of ['editor', 'viewer', 'outsider'] as const) {
      for (const [name, args] of [['get_goal', { goal_id: secret.id }], ['get_goal_tree', { goal_id: secret.id }], ['list_comments', { goal_id: secret.id }],
        ['add_comment', { goal_id: secret.id, text: 'x' }], ['add_today_todo', { goal_id: secret.id }], ['update_goal', { goal_id: secret.id, title: 'x' }],
        ['create_goal', { title: 'x', parent_id: secret.id }], ['list_claude_requests', { goal_id: secret.id }],
        ['create_claude_request', { goal_id: secret.id, machine: `${who}のPC`, text: '', model: 'opus' }]] as const) {
        const result = await tool(who, name, args);
        expect(result.isError, `${who} ${name}`).toBe(true);
        expect(result.value.error, `${who} ${name}`).toMatch(/見つかりません/);
      }
      const search = await tool(who, 'search_goals', { query: 'needle', ...(who === 'outsider' ? {} : { team_id: teamId }) });
      expect(search.text, who).not.toContain(secret.id);
      expect((await api('today', 'POST', { goal_id: secret.id }, who)).status).toBe(404);
      expect((await api(`teams/${teamId}/goals/${secret.id}`, 'GET', undefined, who)).status).toBe(404);
      expect((await api(`teams/${teamId}/goals/${secret.id}/claude-requests`, 'GET', undefined, who)).status).toBe(404);
      expect((await api(`goals/${secret.id}`, 'GET', undefined, who)).status).toBe(404);
    }
    expect((await call(`teams/${teamId}/goals`, 'GET', undefined, 'viewer', 200)).goals.map((goal: GoalSummary) => goal.id)).not.toContain(secret.id);
    expect((await value('admin', 'get_goal', { goal_id: secret.id })).team).toBeNull();
  });
  it('チャットと議事録の道具は鍵の持ち主の権限で動き、書き込みの返事は短く、メンバーでない人には見つからない', async () => {
    const sent = (await value('viewer', 'post_team_message', { team_id: teamId, text: '  AI からのお知らせ  ' })).message;
    expect(sent).toEqual({ id: expect.any(String), seq: 1, text_length: 10, created_at: now.toISOString() });
    await call(`teams/${teamId}/messages`, 'POST', { text: '人の発言' }, 'admin', 201);
    const page = await value('editor', 'list_team_messages', { team_id: teamId });
    expect(page.messages.map((m: any) => [m.seq, m.display_name, m.ai_name, m.text])).toEqual([[1, 'viewerさん', 'viewerの鍵', 'AI からのお知らせ'], [2, '管理する人', null, '人の発言']]);
    expect(page.last_seq).toBe(2);
    expect((await value('editor', 'list_team_messages', { team_id: teamId, after_seq: 1 })).messages.map((m: any) => m.seq)).toEqual([2]);
    expect((await value('editor', 'list_team_messages', { team_id: teamId, after_seq: 2 })).messages).toEqual([]);
    expect((await value('editor', 'list_team_messages', { team_id: teamId, limit: 1 })).messages.map((m: any) => m.seq)).toEqual([2]);
    expect(JSON.stringify(page)).not.toContain('@example.com');
    for (const name of ['list_team_messages', 'list_team_minutes']) {
      expect((await tool('outsider', name, { team_id: teamId })).value).toEqual({ error: 'グループが見つかりません。' });
    }
    expect((await tool('outsider', 'post_team_message', { team_id: teamId, text: 'x' })).value).toEqual({ error: 'グループが見つかりません。' });
    expect((await tool('admin', 'post_team_message', { team_id: teamId, text: 'あ'.repeat(2001) })).code).toBe(-32602);

    expect((await tool('viewer', 'write_team_minutes', { team_id: teamId, title: '定例', held_on: '2026-11-24' })).value).toEqual({ error: viewerOnly });
    expect((await tool('editor', 'write_team_minutes', { team_id: teamId, title: '定例' })).isError).toBe(true);
    expect((await tool('editor', 'write_team_minutes', { team_id: teamId, title: '定例', held_on: '2026-02-30' })).isError).toBe(true);
    const created = (await value('editor', 'write_team_minutes', { team_id: teamId, title: '定例', held_on: '2026-11-24', body: '## 文字起こし\nこんにちは' })).minutes;
    expect(created).toMatchObject({ title: '定例', held_on: '2026-11-24', version: 1, body_length: 14, last_ai_name: 'editorの鍵', created_by_name: 'editorさん' });
    expect(created).not.toHaveProperty('body');
    tick();
    const appended = (await value('admin', 'write_team_minutes', { team_id: teamId, minutes_id: created.id, body_mode: 'append', body: '## 決めたこと\n- 来週まで' })).minutes;
    expect(appended).toMatchObject({ version: 2, last_ai_name: 'adminの鍵', updated_by_name: '管理する人' });
    const full = (await value('viewer', 'get_team_minutes', { team_id: teamId, minutes_id: created.id })).minutes;
    expect(full.body).toBe('## 文字起こし\nこんにちは\n\n## 決めたこと\n- 来週まで');
    expect((await value('viewer', 'list_team_minutes', { team_id: teamId })).minutes.map((m: any) => m.id)).toEqual([created.id]);
    expect((await value('admin', 'write_team_minutes', { team_id: teamId, minutes_id: created.id, body: '置き換え' })).minutes.body_length).toBe(4);
    expect((await tool('admin', 'get_team_minutes', { team_id: teamId, minutes_id: 'missing' })).value).toEqual({ error: '議事録が見つかりません。' });
    expect((await tool('outsider', 'get_team_minutes', { team_id: teamId, minutes_id: created.id })).value).toEqual({ error: 'グループが見つかりません。' });
    expect((await tool('admin', 'write_team_minutes', { team_id: teamId, minutes_id: created.id, body_mode: 'append', body: 'あ'.repeat(100000) })).isError).toBe(true);
  });
});

describe('グループのゴールの AI・ToDo・依頼の D1 の読み取り', () => {
  let fixture: ReturnType<typeof sqliteStores>;
  const now = '2026-11-24T00:00:00.000Z';
  const machine: MachineRecord = { id: 'pc', user_id: 'member', name: 'PC', key_hash: '1'.repeat(64), created_at: now, last_seen_at: null, paused: 0, revoked_at: null, running_count: 0, capacity: 1, box: 0, vouch: 0 };
  const run = (sql: string, ...values: (string | number | null)[]) => fixture.sqlite.prepare(sql).run(...values);
  function plans() {
    const lines = fixture.queries.flatMap((query) => fixture.sqlite.prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
      .all(...query.values).map((row) => String(row.detail)));
    fixture.queries.length = 0;
    // どの別名でも goals を全部なめず、グループの木（team_id の索引だけの探し方）も読まない。
    expect(lines.some((line) => /SCAN (?:goals|g|tg)\b/.test(line)), lines.join('\n')).toBe(false);
    expect(lines.some((line) => /idx_goals_team_parent_sort \(team_id=\?\)$/.test(line)), lines.join('\n')).toBe(false);
    return lines;
  }
  beforeEach(async () => {
    fixture = sqliteStores();
    for (const id of ['owner', 'member']) {
      await fixture.stores.users.create({ id, email: `${id}@example.com`, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now });
    }
    await fixture.stores.teams.create({ id: 'team', name: '家族', created_by: 'owner', created_at: now, deleted_at: null },
      { team_id: 'team', user_id: 'owner', role: 'admin', display_name: '持ち主', joined_at: now, invitation_id: null });
    run(`INSERT INTO team_members (team_id, user_id, role, display_name, joined_at) VALUES ('team', 'member', 'editor', '仲間', ?)`, now);
    const chain = ['root', 'level-1', 'level-2', 'target'];
    chain.forEach((id, index) => run(`INSERT INTO goals (id, user_id, team_id, parent_id, title, created_at, updated_at) VALUES (?, 'owner', 'team', ?, ?, ?, ?)`,
      id, index === 0 ? null : chain[index - 1]!, id, now, now));
    run(`WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 4200)
      INSERT INTO goals (id, user_id, team_id, parent_id, title, created_at, updated_at) SELECT 'unrelated-' || n, 'owner', 'team', 'root', '無関係', ?, ? FROM numbers`, now, now);
    run(`INSERT INTO goals (id, user_id, parent_id, title, created_at, updated_at) VALUES ('mine', 'member', NULL, '個人', ?, ?)`, now, now);
    await fixture.stores.machines.create(machine);
    fixture.queries.length = 0;
  });
  afterEach(() => fixture.close());

  it('今日のToDoは入っている行から親だけを主キーでたどり、個人と合わせて1つの文で読む', async () => {
    for (const id of ['target', 'mine', 'level-1']) await fixture.stores.todayTodos.add('member', id, now);
    fixture.queries.length = 0;
    expect((await fixture.stores.todayTodos.listVisible('member')).map((row) => [row.goal_id, row.team_id, row.team_name]))
      .toEqual([['target', 'team', '家族'], ['mine', null, null], ['level-1', 'team', '家族']]);
    expect(fixture.queries).toHaveLength(1);
    const lines = plans();
    expect(lines.filter((line) => /SEARCH tg USING INDEX sqlite_autoindex_goals_1 \(id=\?\)/.test(line)).length, lines.join('\n')).toBeGreaterThanOrEqual(2);
    expect(lines.some((line) => /SEARCH tm USING (?:COVERING )?INDEX sqlite_autoindex_team_members_1 \(team_id=\? AND user_id=\?\)/.test(line)), lines.join('\n')).toBe(true);
    expect(lines.some((line) => /SEARCH tt USING INDEX sqlite_autoindex_teams_1 \(id=\?\)/.test(line)), lines.join('\n')).toBe(true);
    // 抜けたら出ない（個人の行は残る）。
    run("DELETE FROM team_members WHERE user_id = 'member'");
    expect((await fixture.stores.todayTodos.listVisible('member')).map((row) => row.goal_id)).toEqual(['mine']);
  });

  it('ゴールの所属・1件・道筋・子・依頼の一覧と受け取りも、主キーと (team_id, parent_id) の索引だけを読む', async () => {
    expect(await fixture.stores.teams.findMembershipForGoal('member', 'target')).toMatchObject({ team_id: 'team', role: 'editor', team_name: '家族' });
    let lines = plans();
    expect(lines).toEqual(expect.arrayContaining([expect.stringMatching(/SEARCH tg USING INDEX sqlite_autoindex_goals_1 \(id=\?\)/),
      expect.stringMatching(/SEARCH m USING (?:COVERING )?INDEX sqlite_autoindex_team_members_1 \(team_id=\? AND user_id=\?\)/),
      expect.stringMatching(/SEARCH t USING INDEX sqlite_autoindex_teams_1 \(id=\?\)/)]));
    expect(await fixture.stores.teams.findMembershipForGoal('member', 'mine')).toBeNull();
    expect(await fixture.stores.teams.findMembershipForGoal('stranger', 'target')).toBeNull();
    plans();
    expect((await fixture.stores.teamGoals.listAncestors('team', 'target')).map((goal) => goal.id).sort()).toEqual(['level-1', 'level-2', 'root']);
    plans();
    expect((await fixture.stores.teamGoals.listChildren('team', 'level-2')).map((goal) => goal.id)).toEqual(['target']);
    lines = plans();
    expect(lines.some((line) => /SEARCH g USING INDEX idx_goals_team_parent_sort \(team_id=\? AND parent_id=\?\)/.test(line)), lines.join('\n')).toBe(true);
    expect((await fixture.stores.teamGoals.listSubtree('team', 'level-1', false, 20)).map((goal) => goal.id)).toEqual(['level-1', 'level-2', 'target']);
    plans();

    run(`INSERT INTO claude_requests (id, user_id, goal_id, machine_id, text, requested_by, created_at, updated_at) VALUES ('r1', 'member', 'target', 'pc', '', '本人', ?, ?)`, now, now);
    expect((await fixture.stores.claudeRequests.listVisible('member')).map((row) => row.id)).toEqual(['r1']);
    lines = plans();
    // 個人とグループの両方で使う種（依頼のゴール）は1回だけ作り、依頼の表を種のために読み直さない。
    expect(lines.filter((line) => /MATERIALIZE seeds/.test(line)), lines.join('\n')).toHaveLength(1);
    // 段 2 で (user_id, status) の索引が増え、種は全部なめず利用者の行だけを探す。どちらでも依頼の表を読むのは 1 回。
    expect(lines.filter((line) => /(?:SCAN|SEARCH) claude_requests\b/.test(line)), lines.join('\n')).toHaveLength(1);
    expect((await fixture.stores.claudeRequests.listVisible('member', 'target')).map((row) => row.id)).toEqual(['r1']);
    plans();
    expect(await fixture.stores.claudeRequests.listVisible('owner', 'target')).toEqual([]);
    plans();
    expect(await fixture.stores.claudeRequests.findVisible('member', 'r1')).toMatchObject({ id: 'r1' });
    plans();
    run("UPDATE team_members SET role = 'viewer' WHERE user_id = 'member'");
    expect(await fixture.stores.claudeRequests.claim(machine, now)).toBeNull();
    plans();
    run("UPDATE team_members SET role = 'editor' WHERE user_id = 'member'");
    expect(await fixture.stores.claudeRequests.claim(machine, now)).toMatchObject({ id: 'r1', status: 'running' });
    lines = plans();
    // 段 2 から「どれでも」の依頼も見るので、利用者と状態の索引（user_id, status）から読む。
    expect(lines.some((line) => line.includes('idx_claude_requests_user_status_created')), lines.join('\n')).toBe(true);
  });
});
