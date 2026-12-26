import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ClaudeRequest } from '../src/shared/claude-requests';
import type { GoalComment } from '../src/shared/goals';
import type { MachineRecord } from '../src/server/stores/types';
import { sqliteStores } from './today-sqlite';
import { seedGoalBoundaries } from './goal-boundaries';

describe('Claude依頼の可視性とD1の読み取り範囲', () => {
  let fixture: ReturnType<typeof sqliteStores>, ids: string[];
  const now = '2026-11-06T00:00:00.000Z', later = '2026-11-06T01:00:00.000Z';
  const machine = (userId = 'owner'): MachineRecord => ({ id: `machine-${userId}`, user_id: userId, name: 'PC',
    key_hash: (userId === 'owner' ? '1' : '2').repeat(64), created_at: now, last_seen_at: null, paused: 0, revoked_at: null, running_count: 0, capacity: 1, box: 0, vouch: 0 });
  const comment = (userId: string, goalId: string): GoalComment => ({ id: crypto.randomUUID(), user_id: userId,
    goal_id: goalId, email: `${userId}@example.com`, text: '変更', created_at: later, deleted_at: null, ai_name: 'Claude' });
  const request = (userId: string, goalId: string, id = `${userId}-${goalId}`): ClaudeRequest => ({
    id, user_id: userId, goal_id: goalId, machine_id: machine(userId).id, target: 'machine', lease_until: null, stale_notified_at: null, text: '依頼', model: 'sonnet', effort: null, requested_by: '本人', requested_via: 'app', status: 'queued',
    check_command: null, check_status: null, check_output: null, check_attempts: 0, box: 0,
    signed_request: null, signed_reply: null, pending_text: null, pending_by: null, pending_via: null, claude_session_id: null, result: null, error: null, created_at: now, updated_at: now, started_at: null, finished_at: null,
  });
  function read(id: string) { return fixture.sqlite.prepare('SELECT * FROM claude_requests WHERE id = ?').get(id); }
  function plans() {
    const lines = fixture.queries.flatMap((query) => fixture.sqlite.prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
      .all(...query.values).map((row) => String(row.detail)));
    expect(lines.some((line) => /SCAN (?:goals|g)\b|SEARCH (?:goals|g).*user_id=/.test(line)), lines.join('\n')).toBe(false);
    expect(lines.some((line) => /SEARCH g USING INDEX .* \(id=\?\)/.test(line)), lines.join('\n')).toBe(true);
    fixture.queries.length = 0;
    return lines;
  }
  async function visible(userId: string) {
    const result = new Set((await fixture.stores.goals.listVisible(userId)).map((goal) => goal.id));
    fixture.queries.length = 0;
    return result;
  }
  beforeEach(async () => {
    fixture = sqliteStores();
    for (const id of ['owner', 'other']) {
      await fixture.stores.users.create({ id, email: `${id}@example.com`, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now });
      await fixture.stores.machines.create(machine(id));
    }
    ids = await seedGoalBoundaries(fixture.stores, now, fixture);
    // 隠れたゴールへの既存依頼も残っている状態を再現する。
    for (const userId of ['owner', 'other']) for (const goalId of ids) {
      const r = request(userId, goalId);
      fixture.sqlite.prepare(`INSERT INTO claude_requests (id, user_id, goal_id, machine_id, text, requested_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(r.id, r.user_id, r.goal_id, r.machine_id, r.text, r.requested_by, now, now);
    }
    fixture.queries.length = 0;
  });
  afterEach(() => fixture.close());

  it('listVisibleの指定あり・なしとfindVisibleが木全体の可視集合と一致し、祖先だけを読む', async () => {
    // 20件制限は可視性を調べた後に適用する。同じゴールが種で重複しても一覧は重複しない。
    for (let i = 0; i < 25; i++) fixture.sqlite.prepare(`INSERT INTO claude_requests
      (id, user_id, goal_id, machine_id, requested_by, created_at, updated_at) VALUES (?, 'owner', 'child', 'machine-owner', '本人', ?, ?)`)
      .run(`extra-${i.toString().padStart(2, '0')}`, later, later);
    for (const userId of ['owner', 'other', 'unknown']) {
      const allowed = await visible(userId);
      const oldRows = fixture.sqlite.prepare(`SELECT r.*, m.name AS machine_name FROM claude_requests r JOIN machines m ON m.id = r.machine_id
        WHERE r.user_id = ? ORDER BY r.created_at DESC, r.id DESC`).all(userId).filter((row) => allowed.has(String(row.goal_id)));
      expect(await fixture.stores.claudeRequests.listVisible(userId)).toEqual(oldRows.slice(0, 20)); plans();
      for (const id of [...ids, 'missing', "root' OR 1=1 --"]) {
        expect(await fixture.stores.claudeRequests.listVisible(userId, id)).toEqual(oldRows.filter((row) => row.goal_id === id)); plans();
        const requestId = `${userId === 'unknown' ? 'owner' : userId}-${id}`;
        expect(await fixture.stores.claudeRequests.findVisible(userId, requestId))
          .toEqual(allowed.has(id) ? read(requestId) : null); plans();
      }
    }
  });

  it.each(['create', 'reply', 'cancel', 'finish'] as const)('%sは旧方式で見える依頼だけを変更し、隠れた依頼・コメント・AI印を変えない', async (operation) => {
    for (const userId of ['owner', 'other']) {
      const allowed = await visible(userId);
      for (const goalId of ids) {
        const id = `${userId}-${goalId}`, c = comment(userId, goalId);
        if (operation === 'reply' || operation === 'finish') fixture.sqlite.prepare('UPDATE claude_requests SET status = ? WHERE id = ?')
          .run(operation === 'reply' ? 'waiting' : 'running', id);
        const before = read(id), beforeGoal = fixture.sqlite.prepare('SELECT * FROM goals WHERE id = ?').get(goalId);
        const store = fixture.stores.claudeRequests;
        const saved = operation === 'create' ? await store.create(request(userId, goalId, `new-${id}`), c)
          : operation === 'reply' ? await store.reply(userId, id, '返事', { name: '本人', via: 'app' }, c)
          : operation === 'cancel' ? await store.cancel(userId, id, later)
          : await store.finish(machine(userId), id, { status: 'done', result: '結果', claude_session_id: 'session', error: null }, c, '結果');
        expect(saved, `${operation}: ${userId}: ${goalId}`).toBe(allowed.has(goalId)); plans();
        if (!allowed.has(goalId)) {
          expect(read(id)).toEqual(before);
          expect(read(`new-${id}`)).toBeUndefined();
          expect(fixture.sqlite.prepare('SELECT * FROM goals WHERE id = ?').get(goalId)).toEqual(beforeGoal);
        } else {
          expect(read(operation === 'create' ? `new-${id}` : id)).toMatchObject({
            status: operation === 'cancel' ? 'canceled' : operation === 'finish' ? 'done' : 'queued',
            updated_at: operation === 'create' ? now : later,
          });
        }
        const added = fixture.sqlite.prepare('SELECT * FROM goal_comments WHERE id = ?').get(c.id);
        expect(added !== undefined).toBe(allowed.has(goalId) && operation !== 'cancel');
        // 知らせ箱は結果を返せた依頼にだけ 1 件入る（隠れた依頼・ほかの操作では入らない）。
        expect(fixture.sqlite.prepare('SELECT count(*) AS n FROM request_events WHERE request_id = ?').get(id)?.n)
          .toBe(operation === 'finish' && allowed.has(goalId) ? 1 : 0);
      }
    }
  });

  it('claimは利用者とパソコンの待ち依頼だけを起点にし、古い順・空集合・非表示だけの集合を扱う', async () => {
    for (const userId of ['owner', 'other']) {
      const allowed = await visible(userId);
      const before = fixture.sqlite.prepare('SELECT * FROM claude_requests WHERE user_id = ? ORDER BY created_at, id').all(userId);
      const expected = before.filter((row) => allowed.has(String(row.goal_id)));
      for (const row of expected) {
        const claimed = await fixture.stores.claudeRequests.claim(machine(userId), later);
        expect(claimed).toEqual({ ...row, status: 'running', started_at: later, updated_at: later });
        const lines = plans();
        expect(lines.some((line) => line.includes('idx_claude_requests_user_status_created')), lines.join('\n')).toBe(true);
      }
      expect(await fixture.stores.claudeRequests.claim(machine(userId), later)).toBeNull(); plans();
      for (const row of before.filter((row) => !allowed.has(String(row.goal_id)))) expect(read(String(row.id))).toEqual(row);
    }
    fixture.sqlite.exec('DELETE FROM claude_requests');
    expect(await fixture.stores.claudeRequests.claim(machine(), later)).toBeNull(); plans();
  });

  it('4200件の無関係な枝があっても依頼の操作はgoalsの主キーだけを探す', async () => {
    fixture.sqlite.prepare(`WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 4200)
      INSERT INTO goals (id, user_id, parent_id, title, created_at, updated_at)
      SELECT 'unrelated-' || n, 'owner', 'root', '無関係', ?, ? FROM numbers`).run(now, now);
    await fixture.stores.claudeRequests.listVisible('owner'); plans();
    await fixture.stores.claudeRequests.listVisible('owner', 'grandchild'); plans();
    await fixture.stores.claudeRequests.findVisible('owner', 'owner-grandchild'); plans();
    expect(await fixture.stores.claudeRequests.claim(machine(), later)).not.toBeNull(); plans();
  });
});
