import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sqliteStores } from './today-sqlite';
import { createD1Stores } from '../src/server/stores/d1';
import { hashApiKey } from '../src/server/keys';
import { createClaudeRequest, replyClaudeRequest, requestComment } from '../src/server/claude-service';
import type { MachineRecord } from '../src/server/stores/types';
import { appAuthor, type ClaudeRequest } from '../src/shared/claude-requests';
import type { Goal } from '../src/shared/goals';

describe('Claude requests D1 constraints and transactions', () => {
  let fixture: ReturnType<typeof sqliteStores>, machine: MachineRecord;
  const user = { id: 'owner', email: 'owner@example.com' }, now = '2026-11-05T00:00:00.000Z';
  const goal: Goal = { id: 'goal', user_id: user.id, parent_id: null, title: 'ゴール', ideal: '', body: '', status: 'none', due_date: null,
    completed_at: null, sort_order: 0, created_at: now, updated_at: now, deleted_at: null, last_ai_at: null, last_ai_name: null,
    team_id: null, assignee_user_id: null, updated_by_user_id: null };
  const create = () => createClaudeRequest(fixture.stores, user, goal.id, machine.id, '作業', 'opus', appAuthor, now, null);
  const finish = (request: ClaudeRequest) => fixture.stores.claudeRequests.finish(machine, request.id,
    { status: 'done', result: '結果', claude_session_id: 'session', error: null }, requestComment(user, goal.id, '結果', now, 'Claude（PC）'), '結果');
  beforeEach(async () => {
    fixture = sqliteStores();
    await fixture.stores.users.create({ ...user, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now });
    await fixture.stores.goals.create(goal);
    machine = { id: 'machine', user_id: user.id, name: 'PC', key_hash: await hashApiKey(crypto.randomUUID()), created_at: now,
      last_seen_at: null, paused: 0, revoked_at: null, running_count: 0, capacity: 1, box: 0, vouch: 0 };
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
    await expect(replyClaudeRequest(fixture.stores, user, request.id, '返事', appAuthor, now, null)).rejects.toThrow('comment failed');
    expect(await fixture.stores.claudeRequests.findVisible(user.id, request.id)).toEqual(before);
    expect(await fixture.stores.goalComments.list(goal.id)).toHaveLength(2);
  });

  it('rolls back finish, result and comment if the AI stamp cannot be saved', async () => {
    const request = await create(); await fixture.stores.claudeRequests.claim(machine, now);
    fixture.sqlite.exec("CREATE TRIGGER reject_stamp BEFORE UPDATE ON goals BEGIN SELECT RAISE(ABORT, 'stamp failed'); END");
    await expect(finish(request)).rejects.toThrow('stamp failed');
    expect(await fixture.stores.claudeRequests.findVisible(user.id, request.id)).toMatchObject({ status: 'running', result: null, finished_at: null });
    expect(await fixture.stores.goalComments.list(goal.id)).toHaveLength(1);
    expect(fixture.sqlite.prepare('SELECT count(*) AS n FROM request_events').get()?.n).toBe(0);
    fixture.sqlite.exec('DROP TRIGGER reject_stamp');
    expect(await finish(request)).toBe(true);
    expect(await fixture.stores.goalComments.list(goal.id)).toHaveLength(2);
    expect(fixture.sqlite.prepare('SELECT count(*) AS n FROM request_events').get()?.n).toBe(1);
  });

  it('知らせ箱に入れられないときは、結果もコメントも戻す（結果だけ入って知らせが無い、を作らない）', async () => {
    const request = await create(); await fixture.stores.claudeRequests.claim(machine, now);
    fixture.sqlite.exec("CREATE TRIGGER reject_event BEFORE INSERT ON request_events BEGIN SELECT RAISE(ABORT, 'event failed'); END");
    await expect(finish(request)).rejects.toThrow('event failed');
    expect(await fixture.stores.claudeRequests.findVisible(user.id, request.id)).toMatchObject({ status: 'running', result: null, finished_at: null });
    expect(await fixture.stores.goalComments.list(goal.id)).toHaveLength(1);
    fixture.sqlite.exec('DROP TRIGGER reject_event');
    // 長すぎる・空の知らせは表の決まりで断られ、同じく全部戻る。
    for (const summary of ['', '字'.repeat(301)]) {
      await expect(fixture.stores.claudeRequests.finish(machine, request.id, { status: 'done', result: '結果', claude_session_id: 's', error: null },
        requestComment(user, goal.id, '結果', now, 'Claude（PC）'), summary)).rejects.toThrow('CHECK');
      expect(await fixture.stores.goalComments.list(goal.id)).toHaveLength(1);
    }
    expect(await finish(request)).toBe(true);
    expect(fixture.sqlite.prepare('SELECT user_id, request_id, goal_id, machine_id, kind, summary, created_at, read_at FROM request_events').all())
      .toEqual([{ user_id: user.id, request_id: request.id, goal_id: goal.id, machine_id: machine.id, kind: 'done', summary: '結果', created_at: now, read_at: null }]);
  });

  it('知らせ箱の表: 種類の決まり・索引・持ち主を消すと消える・依頼の表とは外部キーでつながない・読む文は索引を使う', async () => {
    const request = await create(); await fixture.stores.claudeRequests.claim(machine, now); await finish(request);
    for (const [column, invalid] of [['kind', 'unknown'], ['kind', 'Done'], ['kind', 'running'], ['summary', ''], ['summary', '字'.repeat(301)]]) {
      expect(() => fixture.sqlite.prepare(`UPDATE request_events SET ${column} = ?`).run(invalid!)).toThrow('CHECK');
    }
    // あとの段の種類は今から受け付ける（表の作り直しを避けるため）。
    for (const kindName of ['waiting', 'failed', 'check_failed', 'stale', 'merge_conflict', 'limit', 'done']) fixture.sqlite.prepare('UPDATE request_events SET kind = ?').run(kindName);
    expect(fixture.sqlite.prepare('PRAGMA index_info(idx_request_events_user_seq)').all().map((r) => r.name)).toEqual(['user_id', 'seq']);
    expect(fixture.sqlite.prepare('PRAGMA index_info(idx_request_events_user_unread)').all().map((r) => r.name)).toEqual(['user_id', 'read_at', 'seq']);
    expect(fixture.sqlite.prepare('PRAGMA foreign_key_list(request_events)').all().map((r) => r.table)).toEqual(['users']);
    // 読んでいない物だけを読む文・既読にする文は、読んだ行をたどらない索引を使う。
    const plan = (sql: string, ...values: (string | number)[]) => fixture.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values).map((r) => String(r.detail));
    fixture.queries.length = 0;
    await fixture.stores.requestEvents.list(user.id, { afterSeq: null, unreadOnly: true, limit: 20 });
    const listPlan = fixture.queries.flatMap((q) => plan(q.sql, ...(q.values as (string | number)[])));
    expect(listPlan.some((line) => /USING (?:COVERING )?INDEX idx_request_events_user_unread \(user_id=\? AND read_at=\? AND seq>\?\)/.test(line)), listPlan.join('\n')).toBe(true);
    expect(listPlan.some((line) => /SCAN (?:goals|g|request_events)\b/.test(line)), listPlan.join('\n')).toBe(false);
    fixture.queries.length = 0;
    expect(await fixture.stores.requestEvents.markRead(user.id, 1, now)).toBe(1);
    const markPlan = fixture.queries.flatMap((q) => plan(q.sql, ...(q.values as (string | number)[])));
    expect(markPlan.some((line) => /INDEX idx_request_events_user_unread \(user_id=\? AND read_at=\? AND seq<\?\)/.test(line)), markPlan.join('\n')).toBe(true);
    // 依頼の表を作り直しても（0013 のように DROP しても）知らせ箱は止めない・消えない。
    fixture.sqlite.exec('CREATE TABLE claude_requests_copy AS SELECT * FROM claude_requests; DROP TABLE claude_requests; ALTER TABLE claude_requests_copy RENAME TO claude_requests');
    expect(fixture.sqlite.prepare('SELECT count(*) AS n FROM request_events').get()?.n).toBe(1);
    fixture.sqlite.prepare('DELETE FROM users WHERE id = ?').run(user.id);
    expect(fixture.sqlite.prepare('SELECT count(*) AS n FROM request_events').get()?.n).toBe(0);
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
