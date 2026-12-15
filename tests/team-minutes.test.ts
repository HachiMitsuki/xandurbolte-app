import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { createMemoryStores } from '../src/server/stores/memory';
import { createSession } from '../src/server/session';
import type { Stores } from '../src/server/stores/types';
import { TRANSCRIBE_DAILY_SECONDS, type TeamMinutes } from '../src/shared/teams';
import { TRANSCRIBE_MODEL, wavSeconds } from '../src/server/transcribe';
import { applyMigration, migrationFiles, sqliteStores } from './today-sqlite';

const origin = 'https://xandurbolte.example';
type Who = 'admin' | 'editor' | 'viewer' | 'outsider' | '';

/** 16kHz・1ch・16bit の無音の WAV を base64 で作る。 */
export function wav(seconds: number, { rate = 16000, channels = 1, bits = 16 } = {}): string {
  const dataBytes = Math.round(seconds * rate * channels * (bits / 8));
  const bytes = new Uint8Array(44 + dataBytes), view = new DataView(bytes.buffer);
  const tag = (offset: number, text: string) => [...text].forEach((ch, i) => { bytes[offset + i] = ch.charCodeAt(0); });
  tag(0, 'RIFF'); view.setUint32(4, 36 + dataBytes, true); tag(8, 'WAVE'); tag(12, 'fmt '); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, channels, true); view.setUint32(24, rate, true);
  view.setUint32(28, rate * channels * (bits / 8), true); view.setUint16(32, channels * (bits / 8), true); view.setUint16(34, bits, true);
  tag(36, 'data'); view.setUint32(40, dataBytes, true);
  let raw = '';
  for (let i = 0; i < bytes.length; i += 0x8000) raw += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(raw);
}

describe('WAV の長さを読む', () => {
  it('16kHz・1ch・16bit だけを受け、秒を切り上げ、120秒を超える物と壊れた物は null', () => {
    expect(wavSeconds(wav(1))).toBe(1);
    expect(wavSeconds(wav(1.2))).toBe(2);
    expect(wavSeconds(wav(120))).toBe(120);
    expect(wavSeconds(wav(121))).toBeNull();
    expect(wavSeconds(wav(1, { rate: 44100 }))).toBeNull();
    expect(wavSeconds(wav(1, { channels: 2 }))).toBeNull();
    expect(wavSeconds(wav(1, { bits: 8 }))).toBeNull();
    expect(wavSeconds(wav(0))).toBeNull();
    for (const value of ['', 'abc', '!!!!', btoa('RIFF0000WAVE'), 1, null]) expect(wavSeconds(value)).toBeNull();
  });
});

describe.each(['memory', 'D1 SQL'] as const)('グループの議事録 (%s)', (kind) => {
  let stores: Stores;
  let app: ReturnType<typeof createApp>;
  let fixture: ReturnType<typeof sqliteStores> | undefined;
  let now: Date;
  let ai: { run: (model: string, input: Record<string, unknown>) => Promise<unknown> } | undefined;
  let aiCalls: { model: string; input: Record<string, unknown> }[];
  const cookies: Record<string, string> = {};

  beforeEach(async () => {
    now = new Date('2026-11-27T00:00:00.000Z');
    aiCalls = [];
    ai = { run: async (model, input) => { aiCalls.push({ model, input }); return { text: ' 決めたことは三つです。 ' }; } };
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
    }, { ALLOWED_EMAILS: '', ...(ai ? { AI: ai } : {}) });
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
  const create = async (teamId: string, fields: Record<string, unknown> = {}, who: Who = 'editor'): Promise<TeamMinutes> =>
    (await call(`teams/${teamId}/minutes`, 'POST', { title: '定例', held_on: '2026-11-27', ...fields }, who, 201)).minutes;

  it('書ける人が作り、メンバーは読め、見るだけの人は作れず、メンバーでない人には届かない', async () => {
    const teamId = await setupTeam();
    const minutes = await create(teamId, { title: '  定例会  ', attendees: ' 管理する人、editorさん ', body: '## 決めたこと\n- 来週までに見積もり' });
    expect(minutes).toEqual({ id: expect.any(String), title: '定例会', held_on: '2026-11-27', goal_id: null, updated_at: now.toISOString(),
      updated_by_name: 'editorさん', last_ai_name: null, version: 1, attendees: '管理する人、editorさん', body: '## 決めたこと\n- 来週までに見積もり',
      created_by: 'editor', created_by_name: 'editorさん', created_at: now.toISOString(), updated_by: 'editor', last_ai_at: null });
    expect((await call(`teams/${teamId}/minutes/${minutes.id}`, 'GET', undefined, 'viewer', 200)).minutes).toEqual(minutes);
    const list = await call(`teams/${teamId}/minutes`, 'GET', undefined, 'viewer', 200);
    expect(list).toEqual({ minutes: [{ id: minutes.id, title: '定例会', held_on: '2026-11-27', goal_id: null, updated_at: now.toISOString(),
      updated_by_name: 'editorさん', last_ai_name: null, version: 1 }], has_more: false });
    expect(JSON.stringify(list)).not.toContain('見積もり');
    await call(`teams/${teamId}/minutes`, 'POST', { title: 'x', held_on: '2026-11-27' }, 'viewer', 403);
    await call(`teams/${teamId}/minutes/${minutes.id}`, 'PATCH', { version: 1, title: 'x' }, 'viewer', 403);
    for (const [method, path, body] of [['GET', 'minutes', undefined], ['POST', 'minutes', { title: 'x', held_on: '2026-11-27' }],
      ['GET', `minutes/${minutes.id}`, undefined], ['PATCH', `minutes/${minutes.id}`, { version: 1, title: 'x' }],
      ['DELETE', `minutes/${minutes.id}`, undefined], ['POST', `minutes/${minutes.id}/transcribe`, { audio: wav(1) }]] as const) {
      await call(`teams/${teamId}/${path}`, method, body, 'outsider', 404);
      await call(`teams/${teamId}/${path}`, method, body, '', 401);
    }
    const otherTeam = await setupTeam('仕事');
    await call(`teams/${otherTeam}/minutes/${minutes.id}`, 'GET', undefined, 'admin', 404);
    await call(`teams/${otherTeam}/minutes/${minutes.id}`, 'PATCH', { version: 1, title: 'x' }, 'admin', 404);
    expect((await call(`teams/${otherTeam}/minutes`, 'GET', undefined, 'admin', 200)).minutes).toEqual([]);
    await call(`teams/${teamId}`, 'DELETE', undefined, 'admin', 204);
    await call(`teams/${teamId}/minutes/${minutes.id}`, 'GET', undefined, 'admin', 404);
    expect((await call('goals', 'GET', undefined, 'admin', 200)).goals).toEqual([]);
  });

  it('直すときは読んだ版を送り、間に別の人が直していれば 409 と今の中身を返す', async () => {
    const teamId = await setupTeam();
    const minutes = await create(teamId);
    const first = (await call(`teams/${teamId}/minutes/${minutes.id}`, 'PATCH', { version: 1, body: '一人目の本文' }, 'editor', 200)).minutes;
    expect(first).toMatchObject({ version: 2, body: '一人目の本文', updated_by_name: 'editorさん' });
    const conflict = await call(`teams/${teamId}/minutes/${minutes.id}`, 'PATCH', { version: 1, body: '二人目の本文' }, 'admin', 409);
    expect(conflict.minutes).toMatchObject({ version: 2, body: '一人目の本文' });
    expect((await call(`teams/${teamId}/minutes/${minutes.id}`, 'PATCH', { version: 2, body: '二人目の本文', held_on: '2026-11-26' }, 'admin', 200)).minutes)
      .toMatchObject({ version: 3, body: '二人目の本文', held_on: '2026-11-26', updated_by_name: '管理する人' });
    await call(`teams/${teamId}/minutes/missing`, 'PATCH', { version: 1, title: 'x' }, 'admin', 404);
  });

  it('形を確かめ、つなぐゴールは同じグループのゴールだけ', async () => {
    const teamId = await setupTeam(), otherTeam = await setupTeam('仕事');
    for (const body of [{ held_on: '2026-11-27' }, { title: '定例' }, { title: '', held_on: '2026-11-27' }, { title: 'あ'.repeat(129), held_on: '2026-11-27' },
      { title: '定例', held_on: '2026-02-30' }, { title: '定例', held_on: '27/11/2026' }, { title: '定例', held_on: '2026-11-27', attendees: 'あ'.repeat(1001) },
      { title: '定例', held_on: '2026-11-27', body: 'あ'.repeat(100001) }, { title: '定例', held_on: '2026-11-27', extra: 1 },
      { title: '定例', held_on: '2026-11-27', goal_id: '' }, { title: '定例', held_on: '2026-11-27', version: 1 }, null]) {
      await call(`teams/${teamId}/minutes`, 'POST', body, 'editor', 400);
    }
    const minutes = await create(teamId);
    for (const body of [{ title: 'x' }, { version: 0, title: 'x' }, { version: '1', title: 'x' }, { version: 1, title: '' }]) {
      await call(`teams/${teamId}/minutes/${minutes.id}`, 'PATCH', body, 'editor', 400);
    }
    const goal = (await call(`teams/${teamId}/goals`, 'POST', { title: 'グループのゴール', parent_id: null }, 'admin', 201)).goal;
    const foreign = (await call(`teams/${otherTeam}/goals`, 'POST', { title: '別のグループ', parent_id: null }, 'admin', 201)).goal;
    const personal = (await call('goals', 'POST', { title: '個人', parent_id: null }, 'admin', 201)).goal;
    for (const id of [foreign.id, personal.id, 'missing']) {
      await call(`teams/${teamId}/minutes`, 'POST', { title: '定例', held_on: '2026-11-27', goal_id: id }, 'editor', 400);
      await call(`teams/${teamId}/minutes/${minutes.id}`, 'PATCH', { version: 1, goal_id: id }, 'editor', 400);
    }
    expect((await create(teamId, { goal_id: goal.id })).goal_id).toBe(goal.id);
    expect((await call(`teams/${teamId}/minutes/${minutes.id}`, 'PATCH', { version: 1, goal_id: goal.id }, 'editor', 200)).minutes.goal_id).toBe(goal.id);
    expect((await call(`teams/${teamId}/minutes/${minutes.id}`, 'PATCH', { version: 2, goal_id: null }, 'editor', 200)).minutes.goal_id).toBeNull();
  });

  it('一覧は新しい日から50件ずつで、続きは前の頁の最後の行から読む', async () => {
    const teamId = await setupTeam();
    for (let i = 1; i <= 55; i++) await create(teamId, { title: `第${i}回`, held_on: `2026-${String(Math.ceil(i / 28)).padStart(2, '0')}-${String(((i - 1) % 28) + 1).padStart(2, '0')}` });
    const first = await call(`teams/${teamId}/minutes`, 'GET', undefined, 'viewer', 200);
    expect(first.minutes).toHaveLength(50);
    expect(first.has_more).toBe(true);
    expect(first.minutes[0].title).toBe('第55回');
    const last = first.minutes.at(-1);
    const second = await call(`teams/${teamId}/minutes?before_held_on=${last.held_on}&before_id=${last.id}`, 'GET', undefined, 'viewer', 200);
    expect(second.minutes.map((m: any) => m.title)).toEqual(['第5回', '第4回', '第3回', '第2回', '第1回']);
    expect(second.has_more).toBe(false);
    for (const query of ['?before_held_on=2026-01-01', '?before_id=x', '?before_held_on=bad&before_id=x', '?before_held_on=2026-01-01&before_id=']) {
      await call(`teams/${teamId}/minutes${query}`, 'GET', undefined, 'viewer', 400);
    }
  });

  it('作った人と管理する人が消せ、消した議事録は一覧にも 1 件にも出ない', async () => {
    const teamId = await setupTeam();
    const mine = await create(teamId, {}, 'editor'), admins = await create(teamId, { title: '管理する人の' }, 'admin');
    await call(`teams/${teamId}/minutes/${admins.id}`, 'DELETE', undefined, 'editor', 404);
    await call(`teams/${teamId}/minutes/${mine.id}`, 'DELETE', undefined, 'viewer', 403);
    await call(`teams/${teamId}/minutes/${mine.id}`, 'DELETE', undefined, 'editor', 204);
    await call(`teams/${teamId}/minutes/${admins.id}`, 'DELETE', undefined, 'admin', 204);
    await call(`teams/${teamId}/minutes/${mine.id}`, 'GET', undefined, 'admin', 404);
    await call(`teams/${teamId}/minutes/${mine.id}`, 'PATCH', { version: 1, title: 'x' }, 'admin', 404);
    expect((await call(`teams/${teamId}/minutes`, 'GET', undefined, 'admin', 200)).minutes).toEqual([]);
  });

  it('文字起こしは書ける人以上で、Workers AI に日本語で渡し、文字だけを返して保存はしない', async () => {
    const teamId = await setupTeam();
    const minutes = await create(teamId);
    const result = await call(`teams/${teamId}/minutes/${minutes.id}/transcribe`, 'POST', { audio: wav(2) }, 'editor', 200);
    expect(result).toEqual({ text: '決めたことは三つです。', used_seconds: 2, limit_seconds: TRANSCRIBE_DAILY_SECONDS });
    expect(aiCalls).toEqual([{ model: TRANSCRIBE_MODEL, input: { audio: wav(2), language: 'ja', vad_filter: true } }]);
    expect((await call(`teams/${teamId}/minutes/${minutes.id}`, 'GET', undefined, 'editor', 200)).minutes).toMatchObject({ body: '', version: 1 });
    await call(`teams/${teamId}/minutes/${minutes.id}/transcribe`, 'POST', { audio: wav(1) }, 'viewer', 403);
    for (const body of [{ audio: wav(121) }, { audio: wav(1, { rate: 48000 }) }, { audio: 'xyz' }, {}, { audio: wav(1), extra: 1 }]) {
      await call(`teams/${teamId}/minutes/${minutes.id}/transcribe`, 'POST', body, 'editor', 400);
    }
    await call(`teams/${teamId}/minutes/missing/transcribe`, 'POST', { audio: wav(1) }, 'editor', 404);
    expect(aiCalls).toHaveLength(1);
  });

  it('1 日の上限を超える分は Workers AI を呼ばずに 429、失敗は 502、設定が無ければ 503', async () => {
    const teamId = await setupTeam();
    const minutes = await create(teamId);
    await stores.teamMinutes.addTranscriptionSeconds(teamId, '2026-11-27', TRANSCRIBE_DAILY_SECONDS - 2, TRANSCRIBE_DAILY_SECONDS);
    await call(`teams/${teamId}/minutes/${minutes.id}/transcribe`, 'POST', { audio: wav(2) }, 'editor', 200);
    await call(`teams/${teamId}/minutes/${minutes.id}/transcribe`, 'POST', { audio: wav(1) }, 'editor', 429);
    expect(aiCalls).toHaveLength(1);
    // 日本時間で次の日になれば、また使える。
    now = new Date('2026-11-27T15:00:00.000Z');
    ai = { run: async () => { throw new Error('AI down'); } };
    await call(`teams/${teamId}/minutes/${minutes.id}/transcribe`, 'POST', { audio: wav(1) }, 'editor', 502);
    ai = { run: async () => ({ unexpected: true }) };
    await call(`teams/${teamId}/minutes/${minutes.id}/transcribe`, 'POST', { audio: wav(1) }, 'editor', 502);
    ai = undefined;
    await call(`teams/${teamId}/minutes/${minutes.id}/transcribe`, 'POST', { audio: wav(1) }, 'editor', 503);
  });

  if (kind === 'D1 SQL') {
    it('一覧は (team_id, held_on, id) の索引で読み、並べ替えのための一時の表を作らない', async () => {
      const teamId = await setupTeam();
      const a = await create(teamId);
      await create(teamId, { held_on: '2026-11-20' });
      for (const query of ['', `?before_held_on=2026-11-27&before_id=${a.id}`]) {
        fixture!.queries.length = 0;
        await call(`teams/${teamId}/minutes${query}`, 'GET', undefined, 'admin', 200);
        const plans = fixture!.queries.filter((q) => q.sql.includes('FROM team_minutes')).flatMap((q) =>
          fixture!.sqlite.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.values).map((row) => String(row.detail)));
        expect(plans.length, query).toBeGreaterThan(0);
        expect(plans.every((d) => d.includes('idx_team_minutes_team_held') && !d.includes('TEMP B-TREE')), plans.join('\n')).toBe(true);
      }
    });
    it('使った秒数は 1 文で足し、上限を超えるときは足さない', async () => {
      const teamId = await setupTeam();
      expect(await stores.teamMinutes.addTranscriptionSeconds(teamId, '2026-11-27', 10, 15)).toBe(true);
      expect(await stores.teamMinutes.addTranscriptionSeconds(teamId, '2026-11-27', 6, 15)).toBe(false);
      expect(await stores.teamMinutes.addTranscriptionSeconds(teamId, '2026-11-27', 5, 15)).toBe(true);
      expect(await stores.teamMinutes.addTranscriptionSeconds(teamId, '2026-11-28', 16, 15)).toBe(false);
      expect(await stores.teamMinutes.transcriptionSeconds(teamId, '2026-11-27')).toBe(15);
      expect(await stores.teamMinutes.transcriptionSeconds(teamId, '2026-11-28')).toBe(0);
    });
  }
});

describe('0011 を当てても今のデータは変わらない', () => {
  it('今ある行は書き換えない', () => {
    const fixture = sqliteStores(migrationFiles.filter((file) => file !== '0011_team_minutes.sql'));
    try {
      const run = (sql: string, ...values: (string | number | null)[]) => fixture.sqlite.prepare(sql).run(...values);
      const ts = '2026-11-27T00:00:00.000Z';
      run('INSERT INTO users (id, email, password_hash, password_salt, password_iterations, created_at) VALUES (?, ?, ?, ?, 100000, ?)', 'owner', 'owner@example.com', 'hash', 'salt', ts);
      run('INSERT INTO teams (id, name, created_by, created_at) VALUES (?, ?, ?, ?)', 'team', '家族', 'owner', ts);
      run(`INSERT INTO team_members (team_id, user_id, role, display_name, joined_at) VALUES ('team', 'owner', 'admin', '持ち主', ?)`, ts);
      run(`INSERT INTO team_messages (id, team_id, seq, user_id, text, created_at) VALUES ('m1', 'team', 1, 'owner', 'こんにちは', ?)`, ts);
      run(`INSERT INTO goals (id, user_id, parent_id, title, sort_order, created_at, updated_at) VALUES ('personal', 'owner', NULL, '個人', 0, ?, ?)`, ts, ts);
      const tables = ['users', 'goals', 'goal_comments', 'today_todos', 'teams', 'team_members', 'team_messages'];
      const dump = () => Object.fromEntries(tables.map((t) => [t, fixture.sqlite.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]));
      const before = dump();
      applyMigration(fixture.sqlite, '0011_team_minutes.sql');
      expect(dump()).toEqual(before);
    } finally { fixture.close(); }
  });
});
