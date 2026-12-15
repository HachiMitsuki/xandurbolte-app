import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sqliteStores } from './today-sqlite';
import { createD1Stores } from '../src/server/stores/d1';
import { hashApiKey } from '../src/server/keys';
import { createClaudeRequest, replyClaudeRequest, requestComment } from '../src/server/claude-service';
import type { MachineRecord } from '../src/server/stores/types';
import type { ClaudeRequest } from '../src/shared/claude-requests';
import type { Goal } from '../src/shared/goals';

describe('Claude requests D1 constraints and transactions', () => {
  let fixture: ReturnType<typeof sqliteStores>, machine: MachineRecord;
  const user = { id: 'owner', email: 'owner@example.com' }, now = '2026-11-05T00:00:00.000Z';
  const goal: Goal = { id: 'goal', user_id: user.id, parent_id: null, title: 'ゴール', ideal: '', body: '', status: 'none', due_date: null,
    completed_at: null, sort_order: 0, created_at: now, updated_at: now, deleted_at: null, last_ai_at: null, last_ai_name: null,
    team_id: null, assignee_user_id: null, updated_by_user_id: null };
  const create = () => createClaudeRequest(fixture.stores, user, goal.id, machine.id, '作業', 'opus', '本人', now, null);
  const finish = (request: ClaudeRequest) => fixture.stores.claudeRequests.finish(machine, request.id,
    { status: 'done', result: '結果', claude_session_id: 'session', error: null }, requestComment(user, goal.id, '結果', now, 'Claude（PC）'));
  beforeEach(async () => {
    fixture = sqliteStores();
    await fixture.stores.users.create({ ...user, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now });
    await fixture.stores.goals.create(goal);
    machine = { id: 'machine', user_id: user.id, name: 'PC', key_hash: await hashApiKey(crypto.randomUUID()), created_at: now,
      last_seen_at: null, paused: 0, revoked_at: null };
    await fixture.stores.machines.create(machine);
  });
  afterEach(() => fixture.close());

  it('enforces names, hashes, status, lengths, foreign keys and required indices', async () => {
    await expect(fixture.stores.machines.create({ ...machine, id: 'duplicate', name: 'PC2' })).rejects.toThrow('UNIQUE');
    expect(await fixture.stores.machines.create({ ...machine, id: 'duplicate', key_hash: await hashApiKey(crypto.randomUUID()) })).toBe(false);
    for (const name of ['', ' ', ' PC ', '字'.repeat(65)]) expect(() => fixture.sqlite.prepare('UPDATE machines SET name = ? WHERE id = ?').run(name, machine.id)).toThrow('CHECK');
    expect(() => fixture.sqlite.prepare('UPDATE machines SET paused = 2').run()).toThrow('CHECK');
    expect(() => fixture.sqlite.prepare('UPDATE machines SET key_hash = ?').run('not-a-hash')).toThrow('CHECK');
    const request = await create();
    for (const [column, invalid] of [
      ['text', 'a'.repeat(4001)], ['pending_text', 'a'.repeat(4001)], ['result', 'a'.repeat(20001)],
      ['status', 'unknown'], ['requested_by', ''], ['requested_by', 'a'.repeat(65)], ['model', 'turbo'], ['model', 'Opus'], ['model', ''],
      ['effort', 'max'], ['effort', 'High'], ['effort', ''],
    ]) expect(() => fixture.sqlite.prepare(`UPDATE claude_requests SET ${column} = ? WHERE id = ?`).run(invalid!, request.id)).toThrow('CHECK');
    expect(fixture.sqlite.prepare('SELECT model FROM claude_requests WHERE id = ?').get(request.id)?.model).toBe('opus');
    // モデルの欄ができる前の依頼（NULL）も読める。
    fixture.sqlite.prepare('UPDATE claude_requests SET model = NULL WHERE id = ?').run(request.id);
    expect((await fixture.stores.claudeRequests.findVisible(user.id, request.id))?.model).toBeNull();
    fixture.sqlite.prepare("UPDATE claude_requests SET model = 'opus' WHERE id = ?").run(request.id);
    // haiku と effort（4 つ）は通る。effort の欄ができる前・決めなかった依頼は NULL のまま読める。
    for (const model of ['haiku', 'sonnet', 'opus', 'fable']) fixture.sqlite.prepare('UPDATE claude_requests SET model = ? WHERE id = ?').run(model, request.id);
    for (const effort of ['low', 'medium', 'high', 'xhigh']) fixture.sqlite.prepare('UPDATE claude_requests SET effort = ? WHERE id = ?').run(effort, request.id);
    expect((await fixture.stores.claudeRequests.findVisible(user.id, request.id))).toMatchObject({ model: 'fable', effort: 'xhigh' });
    fixture.sqlite.prepare('UPDATE claude_requests SET effort = NULL WHERE id = ?').run(request.id);
    expect((await fixture.stores.claudeRequests.findVisible(user.id, request.id))?.effort).toBeNull();
    fixture.sqlite.prepare("UPDATE claude_requests SET model = 'opus' WHERE id = ?").run(request.id);
    for (const column of ['user_id', 'machine_id', 'goal_id']) expect(() => fixture.sqlite.prepare(`UPDATE claude_requests SET ${column} = 'missing' WHERE id = ?`).run(request.id)).toThrow('FOREIGN KEY');
    expect(fixture.sqlite.prepare('PRAGMA index_info(idx_claude_requests_machine_status_created)').all().map((r) => r.name)).toEqual(['machine_id', 'status', 'created_at']);
    expect(fixture.sqlite.prepare('PRAGMA index_info(idx_claude_requests_goal_created)').all().map((r) => r.name)).toEqual(['goal_id', 'created_at']);
    expect((await createD1Stores(fixture.db).claudeRequests.listVisible(user.id))[0]?.id).toBe(request.id);
    fixture.sqlite.prepare('DELETE FROM users WHERE id = ?').run(user.id);
    for (const table of ['machines', 'claude_requests']) expect(fixture.sqlite.prepare(`SELECT count(*) AS total FROM ${table}`).get()?.total).toBe(0);
  });

  it('rolls back request creation and replies if their comment cannot be saved', async () => {
    fixture.sqlite.exec("CREATE TRIGGER reject_comment BEFORE INSERT ON goal_comments BEGIN SELECT RAISE(ABORT, 'comment failed'); END");
    await expect(create()).rejects.toThrow('comment failed');
    expect(await fixture.stores.claudeRequests.listVisible(user.id)).toEqual([]);
    fixture.sqlite.exec('DROP TRIGGER reject_comment');
    const request = await create(); await fixture.stores.claudeRequests.claim(machine, now); await finish(request);
    const before = await fixture.stores.claudeRequests.findVisible(user.id, request.id);
    fixture.sqlite.exec("CREATE TRIGGER reject_comment BEFORE INSERT ON goal_comments BEGIN SELECT RAISE(ABORT, 'comment failed'); END");
    await expect(replyClaudeRequest(fixture.stores, user, request.id, '返事', '本人', now, null)).rejects.toThrow('comment failed');
    expect(await fixture.stores.claudeRequests.findVisible(user.id, request.id)).toEqual(before);
    expect(await fixture.stores.goalComments.list(goal.id)).toHaveLength(2);
  });

  it('rolls back finish, result and comment if the AI stamp cannot be saved', async () => {
    const request = await create(); await fixture.stores.claudeRequests.claim(machine, now);
    fixture.sqlite.exec("CREATE TRIGGER reject_stamp BEFORE UPDATE ON goals BEGIN SELECT RAISE(ABORT, 'stamp failed'); END");
    await expect(finish(request)).rejects.toThrow('stamp failed');
    expect(await fixture.stores.claudeRequests.findVisible(user.id, request.id)).toMatchObject({ status: 'running', result: null, finished_at: null });
    expect(await fixture.stores.goalComments.list(goal.id)).toHaveLength(1);
    fixture.sqlite.exec('DROP TRIGGER reject_stamp');
    expect(await finish(request)).toBe(true);
    expect(await fixture.stores.goalComments.list(goal.id)).toHaveLength(2);
  });

  it('rechecks paused and revoked state in the atomic claim with a stale machine record', async () => {
    await create();
    await fixture.stores.machines.pause(user.id, machine.id, 1);
    expect(await fixture.stores.claudeRequests.claim(machine, now)).toBeNull();
    await fixture.stores.machines.pause(user.id, machine.id, 0);
    await fixture.stores.machines.revoke(user.id, machine.id, now);
    expect(await fixture.stores.claudeRequests.claim(machine, now)).toBeNull();
  });
});
