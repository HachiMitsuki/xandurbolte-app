import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Goal } from '../src/shared/goals';
import type { TeamInvitationRecord } from '../src/server/stores/types';
import { sqliteStores } from './today-sqlite';

describe('グループのD1制約・読み取り範囲・batch', () => {
  let fixture: ReturnType<typeof sqliteStores>;
  const now = '2026-11-24T00:00:00.000Z', later = '2026-12-01T00:00:00.000Z';
  const hash = (seed: string) => [...seed].map((c) => c.charCodeAt(0).toString(16)).join('').padEnd(64, '0');
  const invitation = (id: string): TeamInvitationRecord => ({ id, team_id: 'team', token_hash: hash(id), role: 'editor', created_by: 'owner',
    created_at: now, expires_at: later, used_at: null, used_by: null, revoked_at: null });
  const goal = (id: string, extra: Partial<Goal> = {}): Goal => ({
    id, user_id: 'owner', parent_id: null, title: id, ideal: '', body: '', status: 'none', due_date: null, completed_at: null, sort_order: 0,
    created_at: now, updated_at: now, deleted_at: null, last_ai_at: null, last_ai_name: null, team_id: null, assignee_user_id: null,
    updated_by_user_id: null, ...extra,
  });
  const run = (sql: string, ...values: (string | number | null)[]) => fixture.sqlite.prepare(sql).run(...values);
  const rows = (sql: string, ...values: (string | number | null)[]) => fixture.sqlite.prepare(sql).all(...values);
  function plans() {
    const lines = fixture.queries.flatMap((query) => fixture.sqlite.prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
      .all(...query.values).map((row) => String(row.detail)));
    fixture.queries.length = 0;
    return lines;
  }
  function bulkGoals(count: number, prefix: string, teamId: string | null, parentId: string | null) {
    run(`WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < ?)
      INSERT INTO goals (id, user_id, team_id, parent_id, title, sort_order, created_at, updated_at)
      SELECT ? || n, 'owner', ?, ?, '無関係', n, ?, ? FROM numbers`, count, prefix, teamId, parentId, now, now);
  }

  beforeEach(async () => {
    fixture = sqliteStores();
    for (const id of ['owner', 'member']) {
      await fixture.stores.users.create({ id, email: `${id}@example.com`, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now });
    }
    await fixture.stores.teams.create({ id: 'team', name: '家族', created_by: 'owner', created_at: now, deleted_at: null },
      { team_id: 'team', user_id: 'owner', role: 'admin', display_name: '持ち主', joined_at: now, invitation_id: null });
    fixture.queries.length = 0;
  });
  afterEach(() => fixture.close());

  it('名前・役割・招待の形・外部キー・一意と、足した欄・索引を守る', async () => {
    expect(rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'groups'")).toEqual([]);
    for (const name of ['', ' ', ' 家族 ', '名'.repeat(65)]) expect(() => run('UPDATE teams SET name = ?', name)).toThrow('CHECK');
    for (const name of ['', ' 人 ', '名'.repeat(65)]) expect(() => run('UPDATE team_members SET display_name = ?', name)).toThrow('CHECK');
    expect(() => run("UPDATE team_members SET role = 'owner'")).toThrow('CHECK');
    expect(() => run(`INSERT INTO team_members (team_id, user_id, role, display_name, joined_at) VALUES ('team', 'owner', 'viewer', '重複', ?)`, now)).toThrow('UNIQUE');
    expect(() => run(`INSERT INTO team_members (team_id, user_id, role, display_name, joined_at) VALUES ('team', 'missing', 'viewer', 'x', ?)`, now)).toThrow('FOREIGN KEY');
    await fixture.stores.teams.createInvitation(invitation('first'));
    await expect(fixture.stores.teams.createInvitation({ ...invitation('second'), token_hash: hash('first') })).rejects.toThrow('UNIQUE');
    for (const [column, value] of [['role', 'admin'], ['token_hash', 'not-a-hash'], ['token_hash', 'A'.repeat(64)]]) {
      expect(() => run(`UPDATE team_invitations SET ${column} = ?`, value!)).toThrow('CHECK');
    }
    await fixture.stores.goals.create(goal('personal'));
    for (const column of ['team_id', 'assignee_user_id', 'updated_by_user_id']) {
      expect(() => run(`UPDATE goals SET ${column} = 'missing' WHERE id = 'personal'`)).toThrow('FOREIGN KEY');
    }
    const columns = rows('PRAGMA table_info(goals)').filter((row) => ['team_id', 'assignee_user_id', 'updated_by_user_id'].includes(String(row.name)));
    expect(columns.map((row) => [row.name, row.notnull, row.dflt_value])).toEqual([
      ['team_id', 0, null], ['assignee_user_id', 0, null], ['updated_by_user_id', 0, null],
    ]);
    expect(rows("SELECT team_id, assignee_user_id, updated_by_user_id FROM goals WHERE id = 'personal'")).toEqual([
      { team_id: null, assignee_user_id: null, updated_by_user_id: null },
    ]);
    for (const [index, names] of [
      ['idx_goals_team_parent_sort', ['team_id', 'parent_id', 'sort_order']], ['idx_team_members_user', ['user_id']],
      ['idx_team_invitations_team_created', ['team_id', 'created_at']],
    ] as const) expect(rows(`PRAGMA index_info(${index})`).map((row) => row.name)).toEqual(names);
    expect(rows('PRAGMA table_info(team_members)').filter((row) => Number(row.pk) > 0).map((row) => row.name)).toEqual(['team_id', 'user_id']);
  });

  it('グループの一覧は team_id の索引で1回、所属は主キーで1行だけ読み、個人の一覧の索引も変えない', async () => {
    bulkGoals(300, 'team-', 'team', null);
    bulkGoals(5, 'mine-', null, null);
    fixture.queries.length = 0;
    expect(await fixture.stores.teamGoals.listGoals('team')).toHaveLength(300);
    expect(fixture.queries).toHaveLength(1);
    let lines = plans();
    expect(lines.filter((line) => /SEARCH g USING INDEX idx_goals_team_parent_sort \(team_id=\?\)/.test(line)), lines.join('\n')).toHaveLength(1);
    expect(lines.some((line) => /SCAN (?:goals|g)\b|TEMP B-TREE/.test(line)), lines.join('\n')).toBe(false);

    expect(await fixture.stores.teams.findMembership('team', 'owner')).toMatchObject({ role: 'admin', team_name: '家族' });
    lines = plans();
    expect(lines.some((line) => /SEARCH m USING INDEX sqlite_autoindex_team_members_1 \(team_id=\? AND user_id=\?\)/.test(line)), lines.join('\n')).toBe(true);
    expect(lines.some((line) => /SEARCH t USING INDEX sqlite_autoindex_teams_1 \(id=\?\)/.test(line)), lines.join('\n')).toBe(true);
    expect(lines.some((line) => /SCAN/.test(line)), lines.join('\n')).toBe(false);

    expect((await fixture.stores.teams.listForUser('owner')).map((team) => team.id)).toEqual(['team']);
    lines = plans();
    expect(lines.some((line) => /SEARCH m USING INDEX idx_team_members_user \(user_id=\?\)/.test(line)), lines.join('\n')).toBe(true);

    // 同じ人のグループのゴールが多くても、個人の一覧は所有者の索引のまま、個人の行だけを返す。
    expect((await fixture.stores.goals.listVisible('owner')).map((item) => item.id)).toEqual(['mine-1', 'mine-2', 'mine-3', 'mine-4', 'mine-5']);
    lines = plans();
    expect(lines.filter((line) => /SEARCH g USING INDEX idx_goals_user_parent_sort \(user_id=\?\)/.test(line)), lines.join('\n')).toHaveLength(1);
    expect(lines.some((line) => /idx_goals_team_parent_sort|SCAN (?:goals|g)\b/.test(line)), lines.join('\n')).toBe(false);
  });

  it('4200件の無関係なグループのゴールがあっても、1件の確認は主キーで親だけをたどる', async () => {
    await fixture.stores.teamGoals.create(goal('root', { team_id: 'team' }));
    await fixture.stores.teamGoals.create(goal('middle', { team_id: 'team', parent_id: 'root' }));
    await fixture.stores.teamGoals.create(goal('target', { team_id: 'team', parent_id: 'middle', updated_by_user_id: 'owner' }));
    bulkGoals(4200, 'unrelated-', 'team', 'root');
    fixture.queries.length = 0;
    expect(await fixture.stores.teamGoals.findGoal('team', 'target')).toMatchObject({ id: 'target', updated_by_name: '持ち主', assignee_name: null });
    expect(fixture.queries).toHaveLength(1);
    const lines = plans();
    expect(lines.filter((line) => /SEARCH (?:goals|g) USING INDEX .* \(id=\?\)/.test(line)), lines.join('\n')).toHaveLength(3);
    expect(lines.some((line) => /SCAN (?:goals|g)\b|SEARCH (?:goals|g).*(?:team_id|user_id)=/.test(line)), lines.join('\n')).toBe(false);
    expect(await fixture.stores.teamGoals.findGoal('other-team', 'target')).toBeNull();
    expect(await fixture.stores.goals.findVisible('owner', 'target')).toBeNull();
  });

  it('招待の消費・登録・グループ作成・移し替え・本文更新は、途中で失敗すると同じbatchの全部を取り消す', async () => {
    await fixture.stores.teams.createInvitation(invitation('accept'));
    await fixture.stores.teams.createInvitation(invitation('signup'));
    run(`CREATE TRIGGER reject_member BEFORE INSERT ON team_members WHEN NEW.user_id <> 'owner' BEGIN SELECT RAISE(ABORT, 'member failed'); END`);
    await expect(fixture.stores.teams.acceptInvitation(hash('accept'), 'member', '入る人', now)).rejects.toThrow('member failed');
    await expect(fixture.stores.teams.registerWithInvitation({ id: 'new-user', email: 'new@example.com', password_hash: '', password_salt: '',
      password_iterations: 100000, created_at: now }, hash('signup'), '新しい人', now)).rejects.toThrow('member failed');
    expect(rows('SELECT id, used_at, used_by FROM team_invitations ORDER BY id')).toEqual([
      { id: 'accept', used_at: null, used_by: null }, { id: 'signup', used_at: null, used_by: null },
    ]);
    expect(rows("SELECT id FROM users WHERE id = 'new-user' OR email = 'new@example.com'")).toEqual([]);
    await expect(fixture.stores.teams.create({ id: 'second', name: '2つ目', created_by: 'member', created_at: now, deleted_at: null },
      { team_id: 'second', user_id: 'member', role: 'admin', display_name: '作る人', joined_at: now, invitation_id: null })).rejects.toThrow('member failed');
    expect(rows("SELECT id FROM teams WHERE id = 'second'")).toEqual([]);
    run('DROP TRIGGER reject_member');
    expect(await fixture.stores.teams.acceptInvitation(hash('accept'), 'member', '入る人', now)).toBe(true);
    expect(rows("SELECT used_by FROM team_invitations WHERE id = 'accept'")).toEqual([{ used_by: 'member' }]);

    for (const id of ['before', 'moving', 'after']) await fixture.stores.goals.create(goal(id));
    await fixture.stores.goals.create(goal('moving-child', { parent_id: 'moving' }));
    run(`CREATE TRIGGER reject_sibling BEFORE UPDATE OF sort_order ON goals WHEN NEW.id = 'after' BEGIN SELECT RAISE(ABORT, 'sibling failed'); END`);
    await expect(fixture.stores.teamGoals.moveFromPersonal('owner', 'moving', 'team', null,
      [{ id: 'before', sort_order: 0 }, { id: 'after', sort_order: 1 }], now)).rejects.toThrow('sibling failed');
    expect(rows('SELECT id, team_id, parent_id, sort_order FROM goals ORDER BY id')).toEqual([
      { id: 'after', team_id: null, parent_id: null, sort_order: 2 }, { id: 'before', team_id: null, parent_id: null, sort_order: 0 },
      { id: 'moving', team_id: null, parent_id: null, sort_order: 1 }, { id: 'moving-child', team_id: null, parent_id: 'moving', sort_order: 0 },
    ]);
    run('DROP TRIGGER reject_sibling');

    await fixture.stores.teamGoals.create(goal('team-goal', { team_id: 'team', body: '前の本文' }));
    run(`CREATE TRIGGER reject_goal BEFORE UPDATE ON goals WHEN NEW.id = 'team-goal' BEGIN SELECT RAISE(ABORT, 'goal failed'); END`);
    await expect(fixture.stores.teamGoals.update('team', 'team-goal', { body: '新しい本文' }, later, 'owner')).rejects.toThrow('goal failed');
    expect(rows("SELECT body FROM goal_body_versions WHERE goal_id = 'team-goal'")).toEqual([]);
    expect(rows("SELECT body, updated_by_user_id FROM goals WHERE id = 'team-goal'")).toEqual([{ body: '前の本文', updated_by_user_id: null }]);
  });

  it('深い個人の木も1つの文で子孫ごと移し、移動元の兄弟を同じbatchで詰める', async () => {
    await fixture.stores.goals.create(goal('first'));
    await fixture.stores.goals.create(goal('chain-0'));
    await fixture.stores.goals.create(goal('last'));
    for (let i = 1; i < 300; i++) run(`INSERT INTO goals (id, user_id, parent_id, title, created_at, updated_at) VALUES (?, 'owner', ?, ?, ?, ?)`,
      `chain-${i}`, `chain-${i - 1}`, `chain-${i}`, now, now);
    run(`INSERT INTO goals (id, user_id, parent_id, title, created_at, updated_at, deleted_at) VALUES ('deleted-child', 'owner', 'chain-0', 'x', ?, ?, ?)`, now, now, now);
    await fixture.stores.teamGoals.create(goal('existing', { team_id: 'team' }));
    fixture.queries.length = 0;
    expect(await fixture.stores.teamGoals.moveFromPersonal('owner', 'chain-0', 'team', null,
      [{ id: 'first', sort_order: 0 }, { id: 'last', sort_order: 1 }], later)).toBe(true);
    expect(fixture.queries).toHaveLength(4);
    const lines = plans();
    expect(lines.some((line) => /SEARCH g USING INDEX idx_goals_user_parent_sort \(user_id=\? AND parent_id=\?\)/.test(line)), lines.join('\n')).toBe(true);
    expect(lines.some((line) => /SCAN (?:goals|g)\b/.test(line)), lines.join('\n')).toBe(false);
    expect(rows("SELECT count(*) AS total FROM goals WHERE id GLOB 'chain-*' AND team_id = 'team' AND updated_by_user_id = 'owner' AND updated_at = ?", later))
      .toEqual([{ total: 300 }]);
    expect(rows("SELECT id, team_id, parent_id, sort_order FROM goals WHERE id IN ('chain-0', 'first', 'last', 'existing', 'deleted-child') ORDER BY id")).toEqual([
      { id: 'chain-0', team_id: 'team', parent_id: null, sort_order: 1 },
      { id: 'deleted-child', team_id: null, parent_id: 'chain-0', sort_order: 0 },
      { id: 'existing', team_id: 'team', parent_id: null, sort_order: 0 },
      { id: 'first', team_id: null, parent_id: null, sort_order: 0 },
      { id: 'last', team_id: null, parent_id: null, sort_order: 1 },
    ]);
    expect((await fixture.stores.teamGoals.listGoals('team')).length).toBe(301);
    expect((await fixture.stores.goals.listVisible('owner')).map((item) => item.id)).toEqual(['first', 'last']);
  });
});
