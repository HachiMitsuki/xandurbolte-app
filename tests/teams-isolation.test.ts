import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { createMemoryStores } from '../src/server/stores/memory';
import { createSession } from '../src/server/session';
import type { Stores } from '../src/server/stores/types';
import type { CreatedMachine, ClaudeRequest } from '../src/shared/claude-requests';
import type { Goal, GoalSummary } from '../src/shared/goals';
import type { CreatedApiKey } from '../src/shared/keys';
import type { TeamComment, TeamGoal } from '../src/shared/teams';
import type { TodayTodo } from '../src/shared/today';
import { sqliteStores } from './today-sqlite';

const origin = 'https://xandurbolte.example';

// 自分が作ったグループのゴールも、個人の窓口（/api/goals/…）には出ず、そこから書き換えられない。
// 今日のToDo・Claude への依頼・MCP はメンバーのグループのゴールを扱うが、境界の形（個人のゴールの下のグループのゴール・
// グループのゴールの下の個人のゴール）と他人の個人のゴールはどこにも出ず、メンバーでない人にはグループのゴールも出ない。
describe.each(['memory', 'D1 SQL'] as const)('個人の窓口はグループのゴールを扱わず、境界の形はどこにも出ない (%s)', (kind) => {
  let stores: Stores;
  let app: ReturnType<typeof createApp>;
  let fixture: ReturnType<typeof sqliteStores> | undefined;
  let now: Date;
  const cookies: Record<string, string> = {};
  let key: CreatedApiKey, machine: CreatedMachine;
  let teamId: string, personal: Goal, personalChild: Goal, otherPersonal: Goal;
  let teamRoot: TeamGoal, teamChild: TeamGoal, moved: Goal, movedChild: Goal, teamComment: TeamComment;
  let sunk: Goal, crossChild: Goal;
  let runningOnMoved: ClaudeRequest, queuedOnMoved: ClaudeRequest, queuedOnSunk: ClaudeRequest;

  function api(path: string, method = 'GET', body?: unknown, who = 'owner') {
    return app.request(`${origin}/api/${path}`, {
      method, headers: { Cookie: cookies[who]!, Origin: origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  async function call(path: string, method: string, body: unknown, status: number, who = 'owner'): Promise<any> {
    const response = await api(path, method, body, who);
    expect(response.status, `${method} ${path}`).toBe(status);
    return status === 204 ? null : response.json();
  }
  function machineCall(path: string, body: unknown) {
    return app.request(`${origin}/api/machine/${path}`, { method: 'POST', headers: {
      Authorization: `Bearer ${machine.secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }
  async function tool(name: string, args: Record<string, unknown> = {}, secret = key.secret) {
    const response = await app.request(`${origin}/mcp`, { method: 'POST', headers: {
      Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.error, name).toBeUndefined();
    return { isError: data.result.isError === true, value: JSON.parse(data.result.content[0].text) };
  }
  // moved はグループの最上位、movedChild・teamChild はグループのゴールの子。
  // sunk はグループのゴールの下に入った個人のゴール、crossChild は個人のゴールの下にあるグループのゴール（どちらも不整合な形の境界）。
  const hidden = () => [teamRoot.id, teamChild.id, moved.id, movedChild.id, otherPersonal.id, sunk.id, crossChild.id];
  // 持ち主がメンバーのグループのゴール（今日のToDo・依頼・MCP では扱える）と、どこにも出ない境界の形・他人の個人のゴール。
  const ownTeamGoals = () => [teamRoot.id, teamChild.id, moved.id, movedChild.id];
  const boundaries = () => [otherPersonal.id, sunk.id, crossChild.id];
  // グループ側の行が個人の窓口からの操作で変わっていないことを確かめるための写し。
  async function teamSnapshot() {
    const goals = await Promise.all([teamRoot, teamChild, moved, movedChild].map((goal) => stores.teamGoals.findGoal(teamId, goal.id)));
    const rows = fixture?.sqlite.prepare(`SELECT * FROM goals WHERE id IN (${hidden().map(() => '?').join(', ')}) ORDER BY id`).all(...hidden());
    return { goals, rows, comments: await stores.teamGoals.listComments(teamId, teamRoot.id), today: await stores.todayTodos.contains('owner', moved.id) };
  }

  beforeEach(async () => {
    now = new Date('2026-11-24T00:00:00.000Z');
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now });
    for (const id of ['owner', 'other']) {
      await stores.users.create({ id, email: `${id}@example.com`, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
      cookies[id] = `xb_session=${await createSession(stores.sessions, id, now)}`;
    }
    key = await call('keys', 'POST', { name: '試験の鍵' }, 201);
    machine = await call('machines', 'POST', { name: 'PC' }, 201);
    personal = (await call('goals', 'POST', { title: '個人の根 needle' }, 201)).goal;
    personalChild = (await call('goals', 'POST', { title: '個人の子 needle', parent_id: personal.id }, 201)).goal;
    otherPersonal = (await call('goals', 'POST', { title: '他人の個人 needle' }, 201, 'other')).goal;
    moved = (await call('goals', 'POST', { title: '移すゴール needle' }, 201)).goal;
    sunk = (await call('goals', 'POST', { title: '潜る個人 needle' }, 201)).goal;
    await call('today', 'POST', { goal_id: sunk.id }, 201);
    movedChild = (await call('goals', 'POST', { title: '移す子 needle', parent_id: moved.id }, 201)).goal;
    await call('today', 'POST', { goal_id: moved.id }, 201);
    await call('today', 'POST', { goal_id: personal.id }, 201);
    runningOnMoved = (await call(`goals/${moved.id}/claude-requests`, 'POST', { machine_id: machine.machine.id, text: '動いている', model: 'opus' }, 201)).request;
    expect((await machineCall('claim', {})).status).toBe(200);
    queuedOnMoved = (await call(`goals/${movedChild.id}/claude-requests`, 'POST', { machine_id: machine.machine.id, text: '待ち', model: 'opus' }, 201)).request;
    teamId = (await call('teams', 'POST', { name: '家族', display_name: '持ち主' }, 201)).team.id;
    teamRoot = (await call(`teams/${teamId}/goals`, 'POST', { title: 'グループの根 needle' }, 201)).goal;
    teamChild = (await call(`teams/${teamId}/goals`, 'POST', { title: 'グループの子 needle', parent_id: teamRoot.id }, 201)).goal;
    await call(`teams/${teamId}/goals/${teamRoot.id}`, 'PATCH', { ideal: 'needle', body: 'needle' }, 200);
    teamComment = (await call(`teams/${teamId}/goals/${teamRoot.id}/comments`, 'POST', { text: 'グループのコメント' }, 201)).comment;
    queuedOnSunk = (await call(`goals/${sunk.id}/claude-requests`, 'POST', { machine_id: machine.machine.id, text: '潜る前', model: 'opus' }, 201)).request;
    await call(`goals/${moved.id}/move-to-team`, 'POST', { team_id: teamId, parent_id: null }, 200);
    // 窓口では作れない形を保管庫へ直接入れ、祖先側の確認も効いていることを確かめる。
    await stores.goals.move('owner', sunk.id, teamRoot.id, [], now.toISOString());
    crossChild = { ...teamRoot, id: crypto.randomUUID(), parent_id: personal.id, title: '個人の下のグループ needle' };
    await stores.teamGoals.create(crossChild);
  });
  afterEach(() => fixture?.close());

  it('個人の一覧・1件・コメント・依頼の欄には出ない。今日のToDoと依頼は、メンバーのグループのゴールだけを続けて扱う', async () => {
    expect((await call('goals', 'GET', undefined, 200)).goals.map((goal: GoalSummary) => goal.id).sort()).toEqual([personal.id, personalChild.id].sort());
    // 移したゴールの ToDo の行はグループのゴールとして見え、潜った個人（sunk）の行は出ない。
    expect((await call('today', 'GET', undefined, 200)).todos.map((todo: TodayTodo) => [todo.goal_id, todo.team_id, todo.team_name]))
      .toEqual([[moved.id, teamId, '家族'], [personal.id, null, null]]);
    for (const id of hidden()) {
      expect((await api(`goals/${id}`)).status, id).toBe(404);
      expect((await api(`goals/${id}/comments`)).status, id).toBe(404);
      expect((await api(`goals/${id}/claude-requests`)).status, id).toBe(404);
    }
    // 移したゴールの依頼は、頼んだ人がメンバーのままなので、グループのゴールの依頼として続く。境界の形の依頼は出ない。
    const claimed = await machineCall('claim', {});
    expect(claimed.status).toBe(200);
    expect((await claimed.json()).id).toBe(queuedOnMoved.id);
    expect((await machineCall('claim', {})).status).toBe(204);
    for (const action of ['reply', 'cancel']) expect((await api(`claude-requests/${queuedOnSunk.id}/${action}`, 'POST', { text: '返事' })).status).toBe(404);
    expect(await stores.claudeRequests.findVisible('owner', queuedOnSunk.id)).toBeNull();
    const finish = await machineCall(`requests/${runningOnMoved.id}/finish`, { status: 'done', result: '結果', claude_session_id: '33333333-3333-4333-8333-333333333333' });
    expect(finish.status).toBe(204);
    expect((await tool('list_claude_requests')).value.requests.map((request: ClaudeRequest) => request.id).sort())
      .toEqual([runningOnMoved.id, queuedOnMoved.id].sort());
    // 結果のコメントはグループのゴールのコメントとして残る（書いた人は頼んだ本人）。
    expect((await stores.teamGoals.listComments(teamId, moved.id)).filter((comment) => comment.ai_name !== null))
      .toEqual([expect.objectContaining({ user_id: 'owner', display_name: '持ち主', ai_name: 'Claude（PC）', text: '依頼が終わりました。結果は、頼んだ人だけに見えます（このゴールの「Claude への依頼」）。' })]);
  });

  it('個人の窓口から書き換え・移動・削除・コメント・依頼ができず、境界の形はToDoにも入らない', async () => {
    const before = await teamSnapshot();
    for (const id of hidden()) {
      for (const [suffix, method, body] of [
        ['', 'PATCH', { title: '書き換え', body: '書き換え' }], ['/move', 'POST', { parent_id: null, index: 0 }], ['', 'DELETE', undefined],
        ['/comments', 'POST', { text: 'コメント' }], ['/claude-requests', 'POST', { machine_id: machine.machine.id, text: '依頼', model: 'opus' }],
        ['/move-to-team', 'POST', { team_id: teamId, parent_id: null }],
      ] as const) expect((await api(`goals/${id}${suffix}`, method, body)).status, `${method} ${id}${suffix}`).toBe(404);
      expect((await api('goals', 'POST', { title: '子', parent_id: id })).status).toBe(404);
      expect((await api(`goals/${personal.id}/move`, 'POST', { parent_id: id, index: 0 })).status).toBe(404);
    }
    for (const id of boundaries()) {
      expect((await api('today', 'POST', { goal_id: id })).status).toBe(404);
      expect((await api(`today/${id}`, 'DELETE')).status).toBe(404);
      expect((await api('today/move', 'POST', { goal_id: id, index: 0 })).status).toBe(404);
    }
    expect((await api(`comments/${teamComment.id}`, 'DELETE')).status).toBe(404);
    expect(await teamSnapshot()).toEqual(before);
    expect((await call(`teams/${teamId}/goals/${teamRoot.id}/comments`, 'GET', undefined, 200)).comments).toEqual([teamComment]);
    // 個人の最上位に足すゴールの並びは、グループの最上位を数えない。
    expect((await call('goals', 'POST', { title: '新しい個人' }, 201)).goal.sort_order).toBe(1);
  });

  it('MCPでは境界の形と他人の個人のゴールは見つからず、メンバーでない人にはグループのゴールも見つからない。何も変わらない', async () => {
    const before = await teamSnapshot();
    const collect = (nodes: (GoalSummary & { children: GoalSummary[] })[]): string[] =>
      nodes.flatMap((node) => [node.id, ...collect(node.children as (GoalSummary & { children: GoalSummary[] })[])]);
    // team_id を渡さない木と検索は、今までどおり個人のゴールだけ。
    expect(collect((await tool('get_goal_tree', { include_completed: true, max_depth: 20 })).value.goals).sort()).toEqual([personal.id, personalChild.id].sort());
    expect((await tool('search_goals', { query: 'needle', include_completed: true, limit: 50 })).value.goals.map((goal: GoalSummary) => goal.id).sort())
      .toEqual([personal.id, personalChild.id].sort());
    expect((await tool('list_today_todos', { include_completed_today: true })).value.todos.map((todo: TodayTodo) => todo.goal_id)).toEqual([moved.id, personal.id]);
    expect((await tool('get_goal', { goal_id: personal.id })).value.children.map((goal: GoalSummary) => goal.id)).toEqual([personalChild.id]);
    // グループの木と検索に、境界の形（個人の下のグループのゴール）は出ない。
    expect(collect((await tool('get_goal_tree', { team_id: teamId, include_completed: true, max_depth: 20 })).value.goals).sort())
      .toEqual(ownTeamGoals().sort());
    expect((await tool('search_goals', { query: 'needle', team_id: teamId, include_completed: true, limit: 50 })).value.goals.map((goal: GoalSummary) => goal.id).sort())
      .toEqual(ownTeamGoals().sort());
    const otherKey: CreatedApiKey = await call('keys', 'POST', { name: '他人の鍵' }, 201, 'other');
    const goalTools = (id: string) => [
      ['get_goal', { goal_id: id }], ['get_goal_tree', { goal_id: id }], ['list_comments', { goal_id: id }],
      ['create_goal', { title: '子', parent_id: id }], ['update_goal', { goal_id: id, title: '書き換え' }],
      ['write_goal_body', { goal_id: id, mode: 'replace', markdown: '書き換え' }], ['complete_goal', { goal_id: id }],
      ['add_comment', { goal_id: id, text: 'コメント' }], ['add_today_todo', { goal_id: id }], ['remove_today_todo', { goal_id: id }],
      ['create_claude_request', { goal_id: id, machine: 'PC', text: '依頼', model: 'opus' }], ['list_claude_requests', { goal_id: id }],
    ] as const;
    for (const id of boundaries().filter((id) => id !== otherPersonal.id)) for (const [name, args] of goalTools(id)) {
      const result = await tool(name, args);
      expect(result.isError, `${name} ${id}`).toBe(true);
      expect(result.value.error, `${name} ${id}`).toMatch(/見つかりません/);
    }
    for (const id of [otherPersonal.id, ...ownTeamGoals(), sunk.id, crossChild.id]) for (const [name, args] of goalTools(id)) {
      // 他人の個人のゴールは持ち主の鍵で、グループのゴールはメンバーでない人の鍵で、どれも見つからない。
      const secret = id === otherPersonal.id ? key.secret : otherKey.secret;
      const result = await tool(name, args, secret);
      expect(result.isError, `${name} ${id}`).toBe(true);
      expect(result.value.error, `${name} ${id}`).toMatch(/見つかりません/);
    }
    for (const [name, args] of [['get_goal_tree', { team_id: teamId }], ['search_goals', { query: 'needle', team_id: teamId }],
      ['create_goal', { title: '外から', team_id: teamId }]] as const) {
      const result = await tool(name, args, otherKey.secret);
      expect(result.isError, name).toBe(true);
      expect(result.value.error, name).toMatch(/見つかりません/);
    }
    expect((await tool('list_teams', {}, otherKey.secret)).value).toEqual({ teams: [] });
    expect((await tool('list_today_todos', {}, otherKey.secret)).value.todos).toEqual([]);
    expect((await tool('reply_claude_request', { request_id: queuedOnSunk.id, text: '返事' })).isError).toBe(true);
    for (const request of [runningOnMoved, queuedOnMoved]) expect((await tool('reply_claude_request', { request_id: request.id, text: '返事' }, otherKey.secret)).isError).toBe(true);
    expect(collect((await tool('get_goal_tree', { goal_id: personal.id, include_completed: true, max_depth: 20 })).value.goals).sort())
      .toEqual([personal.id, personalChild.id].sort());
    expect(await teamSnapshot()).toEqual(before);
    expect((await call('goals', 'GET', undefined, 200)).goals.map((goal: GoalSummary) => goal.id).sort()).toEqual([personal.id, personalChild.id].sort());
  });
});
