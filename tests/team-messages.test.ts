import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { createMemoryStores } from '../src/server/stores/memory';
import { createSession } from '../src/server/session';
import type { Stores } from '../src/server/stores/types';
import type { TeamMessage, TeamMessagePage } from '../src/shared/teams';
import { applyMigration, migrationFiles, sqliteStores } from './today-sqlite';

const origin = 'https://xandurbolte.example';
type Who = 'admin' | 'editor' | 'viewer' | 'outsider' | '';

describe.each(['memory', 'D1 SQL'] as const)('グループのチャット (%s)', (kind) => {
  let stores: Stores;
  let app: ReturnType<typeof createApp>;
  let fixture: ReturnType<typeof sqliteStores> | undefined;
  let now: Date;
  const cookies: Record<string, string> = {};

  beforeEach(async () => {
    now = new Date('2026-11-27T00:00:00.000Z');
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now });
    for (const id of ['admin', 'editor', 'viewer', 'outsider']) {
      await stores.users.create({ id, email: `${id}@example.com`, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
      cookies[id] = `xb_session=${await createSession(stores.sessions, id, now)}`;
    }
    cookies[''] = '';
  });
  afterEach(() => fixture?.close());

  function api(path: string, method = 'GET', body?: unknown, who: Who = 'admin') {
    return app.request(`${origin}/api/${path}`, {
      method, headers: { Cookie: cookies[who]!, Origin: origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, { ALLOWED_EMAILS: '' });
  }
  async function call(path: string, method: string, body: unknown, who: Who, status: number): Promise<any> {
    const response = await api(path, method, body, who);
    expect(response.status, `${method} ${path} (${who})`).toBe(status);
    return status === 204 ? null : response.json();
  }
  async function setupTeam(name = '家族'): Promise<string> {
    const team = (await call('teams', 'POST', { name, display_name: '管理する人' }, 'admin', 201)).team;
    for (const role of ['editor', 'viewer'] as const) {
      const { secret } = await call(`teams/${team.id}/invitations`, 'POST', { role }, 'admin', 201);
      await call('invitations/accept', 'POST', { token: secret, display_name: `${role}さん` }, role, 201);
    }
    return team.id;
  }
  const send = async (teamId: string, text: string, who: Who = 'admin'): Promise<TeamMessage> =>
    (await call(`teams/${teamId}/messages`, 'POST', { text }, who, 201)).message;
  const read = (teamId: string, query = '', who: Who = 'admin'): Promise<TeamMessagePage> =>
    call(`teams/${teamId}/messages${query}`, 'GET', undefined, who, 200);
  const listed = async (who: Who) => (await call('teams', 'GET', undefined, who, 200)).teams;

  it('見るだけの人も含めメンバーは送って読め、番号は1から順に付き、名前はグループの表示名', async () => {
    const teamId = await setupTeam();
    expect(await read(teamId)).toEqual({ messages: [], last_seq: 0, read_seq: 0, has_more: false });
    const first = await send(teamId, '  こんにちは  ');
    expect(first).toEqual({ id: expect.any(String), seq: 1, user_id: 'admin', display_name: '管理する人', text: 'こんにちは',
      created_at: now.toISOString(), deleted: false, ai_name: null });
    await send(teamId, '見るだけの人から', 'viewer');
    await send(teamId, '書ける人から', 'editor');
    const page = await read(teamId, '', 'viewer');
    expect(page.messages.map((m) => [m.seq, m.display_name, m.text])).toEqual([
      [1, '管理する人', 'こんにちは'], [2, 'viewerさん', '見るだけの人から'], [3, 'editorさん', '書ける人から']]);
    expect(page).toMatchObject({ last_seq: 3, read_seq: 2, has_more: false });
    expect(JSON.stringify(page)).not.toContain('@example.com');
  });

  it('メンバーでない人・ログインしていない人・削除したグループ・ほかのグループの発言には届かない', async () => {
    const teamId = await setupTeam(), otherTeam = await setupTeam('仕事');
    const message = await send(teamId, '家族だけの話');
    for (const [method, path, body] of [['GET', 'messages', undefined], ['POST', 'messages', { text: 'x' }],
      ['DELETE', `messages/${message.id}`, undefined], ['PUT', 'messages/read', { seq: 1 }]] as const) {
      await call(`teams/${teamId}/${path}`, method, body, 'outsider', 404);
      await call(`teams/${teamId}/${path}`, method, body, '', 401);
    }
    // ほかのグループの住所からは、この発言を読むことも消すこともできない。
    expect((await read(otherTeam)).messages).toEqual([]);
    await call(`teams/${otherTeam}/messages/${message.id}`, 'DELETE', undefined, 'admin', 404);
    expect((await listed('outsider'))).toEqual([]);
    await call(`teams/${teamId}`, 'DELETE', undefined, 'admin', 204);
    await call(`teams/${teamId}/messages`, 'GET', undefined, 'admin', 404);
    await call(`teams/${teamId}/messages`, 'POST', { text: '消したあと' }, 'admin', 404);
    // 個人のゴールの一覧には何も混ざらない。
    expect((await call('goals', 'GET', undefined, 'admin', 200)).goals).toEqual([]);
  });

  it('after は新しい分だけ、before は前の分を50件ずつ返し、残りがあれば has_more', async () => {
    const teamId = await setupTeam();
    for (let i = 1; i <= 55; i++) await send(teamId, `発言 ${i}`, i % 2 ? 'admin' : 'editor');
    const latest = await read(teamId);
    expect(latest.messages.map((m) => m.seq)).toEqual(Array.from({ length: 50 }, (_, i) => i + 6));
    expect(latest).toMatchObject({ last_seq: 55, has_more: true });
    const older = await read(teamId, '?before=6');
    expect(older.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(older.has_more).toBe(false);
    const newer = await read(teamId, '?after=3');
    expect(newer.messages.map((m) => m.seq)).toEqual(Array.from({ length: 50 }, (_, i) => i + 4));
    expect(newer.has_more).toBe(true);
    expect((await read(teamId, '?after=53')).messages.map((m) => m.seq)).toEqual([54, 55]);
    expect(await read(teamId, '?after=55')).toEqual({ messages: [], last_seq: 55, read_seq: 55, has_more: false });
    expect((await read(teamId, '?after=999')).messages).toEqual([]);
    for (const query of ['?after=-1', '?after=1.5', '?after=abc', '?before=01', '?after=1&before=3', '?after=']) {
      await call(`teams/${teamId}/messages${query}`, 'GET', undefined, 'admin', 400);
    }
  });

  it('文字数と形を確かめ、余分な欄は受け付けない', async () => {
    const teamId = await setupTeam();
    for (const body of [{ text: '' }, { text: '   ' }, { text: 'あ'.repeat(2001) }, { text: 1 }, {}, { text: 'x', ai_name: 'AI' }, null]) {
      await call(`teams/${teamId}/messages`, 'POST', body, 'admin', 400);
    }
    expect((await send(teamId, '𠀋'.repeat(2000))).text).toHaveLength(4000);
    expect((await read(teamId)).last_seq).toBe(1);
  });

  it('自分の発言と、管理する人は誰の発言でも消せ、消した発言は本文を返さない', async () => {
    const teamId = await setupTeam();
    const mine = await send(teamId, '書ける人の発言', 'editor');
    const admins = await send(teamId, '管理する人の発言', 'admin');
    const viewers = await send(teamId, '見るだけの人の発言', 'viewer');
    await call(`teams/${teamId}/messages/${admins.id}`, 'DELETE', undefined, 'editor', 404);
    await call(`teams/${teamId}/messages/${mine.id}`, 'DELETE', undefined, 'viewer', 404);
    await call(`teams/${teamId}/messages/${mine.id}`, 'DELETE', undefined, 'editor', 204);
    await call(`teams/${teamId}/messages/${mine.id}`, 'DELETE', undefined, 'editor', 404);
    await call(`teams/${teamId}/messages/${viewers.id}`, 'DELETE', undefined, 'admin', 204);
    await call(`teams/${teamId}/messages/missing`, 'DELETE', undefined, 'admin', 404);
    const page = await read(teamId, '', 'editor');
    expect(page.messages.map((m) => [m.seq, m.deleted, m.text])).toEqual([[1, true, null], [2, false, '管理する人の発言'], [3, true, null]]);
    expect(JSON.stringify(page)).not.toContain('書ける人の発言');
  });

  it('一覧に最後の番号と読んだ所が出て、読んだ所は最後の番号を超えず戻らない', async () => {
    const teamId = await setupTeam();
    await send(teamId, '1');
    await send(teamId, '2');
    expect((await listed('admin'))[0]).toMatchObject({ id: teamId, last_message_seq: 2, last_read_seq: 2 });
    expect((await listed('editor'))[0]).toMatchObject({ last_message_seq: 2, last_read_seq: 0 });
    await call(`teams/${teamId}/messages/read`, 'PUT', { seq: 1 }, 'editor', 204);
    expect((await listed('editor'))[0].last_read_seq).toBe(1);
    await call(`teams/${teamId}/messages/read`, 'PUT', { seq: 0 }, 'editor', 204);
    expect((await listed('editor'))[0].last_read_seq).toBe(1);
    await call(`teams/${teamId}/messages/read`, 'PUT', { seq: 99 }, 'editor', 204);
    expect((await listed('editor'))[0].last_read_seq).toBe(2);
    expect((await read(teamId, '', 'editor')).read_seq).toBe(2);
    for (const body of [{ seq: -1 }, { seq: 1.5 }, { seq: '1' }, {}, { seq: 1, extra: true }]) {
      await call(`teams/${teamId}/messages/read`, 'PUT', body, 'editor', 400);
    }
    // 抜けて入り直した人は、読んだ所が 0 からになる。
    const editor = (await call(`teams/${teamId}/members`, 'GET', undefined, 'admin', 200)).members.find((m: any) => m.user_id === 'editor');
    await call(`teams/${teamId}/members/${editor.user_id}`, 'DELETE', undefined, 'admin', 204);
    const { secret } = await call(`teams/${teamId}/invitations`, 'POST', { role: 'editor' }, 'admin', 201);
    await call('invitations/accept', 'POST', { token: secret, display_name: '戻った人' }, 'editor', 201);
    expect((await listed('editor'))[0]).toMatchObject({ last_message_seq: 2, last_read_seq: 0 });
    // 抜けた人の発言は名前が null になる。
    const page = await read(teamId);
    expect(page.messages.every((m) => m.display_name === '管理する人')).toBe(true);
  });

  if (kind === 'D1 SQL') {
    it('新しい分が無い読み直しは発言の表を読まず、一覧は (team_id, seq) の索引で読む', async () => {
      const teamId = await setupTeam();
      for (let i = 0; i < 3; i++) await send(teamId, `発言 ${i}`);
      fixture!.queries.length = 0;
      await read(teamId, '?after=3');
      expect(fixture!.queries.some((q) => q.sql.includes('team_messages'))).toBe(false);
      expect(fixture!.queries.some((q) => q.sql.includes('team_members m JOIN teams t'))).toBe(true);
      for (const query of ['', '?after=1', '?before=3']) {
        fixture!.queries.length = 0;
        await read(teamId, query);
        const plans = fixture!.queries.filter((q) => q.sql.includes('FROM team_messages')).flatMap((q) =>
          fixture!.sqlite.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.values).map((row) => String(row.detail)));
        expect(plans.length, query).toBeGreaterThan(0);
        expect(plans.every((detail) => detail.includes('idx_team_messages_team_seq') && !detail.includes('TEMP B-TREE')), plans.join('\n')).toBe(true);
      }
    });

    it('表の制約: 番号はグループの中で一意・本文の形・外部キー', async () => {
      const teamId = await setupTeam();
      await send(teamId, '一つ目');
      const run = (sql: string, ...values: (string | number | null)[]) => fixture!.sqlite.prepare(sql).run(...values);
      const insert = `INSERT INTO team_messages (id, team_id, seq, user_id, text, created_at) VALUES (?, ?, ?, ?, ?, ?)`;
      expect(() => run(insert, 'dup', teamId, 1, 'admin', 'x', now.toISOString())).toThrow('UNIQUE');
      for (const text of ['', ' x', 'あ'.repeat(2001)]) expect(() => run(insert, 'bad', teamId, 9, 'admin', text, now.toISOString())).toThrow('CHECK');
      expect(() => run(insert, 'zero', teamId, 0, 'admin', 'x', now.toISOString())).toThrow('CHECK');
      expect(() => run(insert, 'fk', 'missing', 9, 'admin', 'x', now.toISOString())).toThrow('FOREIGN KEY');
      expect(() => run('UPDATE teams SET last_message_seq = -1')).toThrow('CHECK');
      expect(() => run('UPDATE team_members SET last_read_seq = -1')).toThrow('CHECK');
    });
  }
});

describe('0010 を当てても今のグループと個人のデータは変わらない', () => {
  it('今ある行は書き換えず、足した欄は 0 になる', () => {
    const fixture = sqliteStores(migrationFiles.filter((file) => file !== '0010_team_messages.sql'));
    try {
      const run = (sql: string, ...values: (string | number | null)[]) => fixture.sqlite.prepare(sql).run(...values);
      const ts = '2026-11-27T00:00:00.000Z';
      run('INSERT INTO users (id, email, password_hash, password_salt, password_iterations, created_at) VALUES (?, ?, ?, ?, 100000, ?)', 'owner', 'owner@example.com', 'hash', 'salt', ts);
      run('INSERT INTO teams (id, name, created_by, created_at) VALUES (?, ?, ?, ?)', 'team', '家族', 'owner', ts);
      run(`INSERT INTO team_members (team_id, user_id, role, display_name, joined_at) VALUES ('team', 'owner', 'admin', '持ち主', ?)`, ts);
      run(`INSERT INTO goals (id, user_id, parent_id, title, sort_order, created_at, updated_at) VALUES ('personal', 'owner', NULL, '個人', 0, ?, ?)`, ts, ts);
      run(`INSERT INTO goals (id, user_id, team_id, parent_id, title, sort_order, created_at, updated_at) VALUES ('shared', 'owner', 'team', NULL, '共有', 0, ?, ?)`, ts, ts);
      const tables = ['users', 'goals', 'goal_comments', 'today_todos', 'teams', 'team_members', 'team_invitations'];
      const dump = () => Object.fromEntries(tables.map((t) => [t, fixture.sqlite.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]));
      const before = dump();
      applyMigration(fixture.sqlite, '0010_team_messages.sql');
      const after = dump();
      expect(after.teams).toEqual(before.teams!.map((row) => ({ ...row, last_message_seq: 0 })));
      expect(after.team_members).toEqual(before.team_members!.map((row) => ({ ...row, last_read_seq: 0 })));
      for (const t of tables.filter((name) => name !== 'teams' && name !== 'team_members')) expect(after[t], t).toEqual(before[t]);
      expect(fixture.sqlite.prepare('SELECT count(*) AS total FROM team_messages').get()).toEqual({ total: 0 });
    } finally { fixture.close(); }
  });
});
