import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createApp } from '../src/server/app';
import { createSession } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores } from '../src/server/stores/types';
import { anyMachineLabel, type ClaudeRequest, type CreatedMachine } from '../src/shared/claude-requests';
import { sha256Hex, signerFingerprint, signerKeyId, unknownWriter, validSignerKey, type SigningDraft } from '../src/shared/request-signing';
import { defaultRequestText } from '../src/server/claude-service';
import { readSignature } from '../src/server/request-signing';
import { signingDraft } from '../src/server/stores/signing';
import { desktopSignUrl, signingNonce, submitSigningHash, takeSigningHash } from '../src/client/desktop-signing';
import { applyMigration, migrationFiles, sqliteStores } from './today-sqlite';

const { n, e } = JSON.parse(readFileSync(new URL('../receiver-rs/src/testdata/test-signers.json', import.meta.url), 'utf8')).keys[0] as { n: string; e: string };
const key_id = 'fe22d40d324e630e1d1b946145379dede416a0a3706243112714e9e720f301e2';
const fingerprint = 'FE22-D40D-324E-630E-1D1B';
const offer = { name: '家の端末', kty: 'RSA', n, e };
// Node の Buffer を使わない（画面側の型の検査は Node の型を読まないため）。
const base64url = (data: Uint8Array) => btoa(String.fromCharCode(...data)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const textBase64url = (text: string) => base64url(new TextEncoder().encode(text));
const bytes = (...values: number[]) => base64url(Uint8Array.from(values));
const modulus = (size: number) => base64url(new Uint8Array(size).fill(255));
const signature = modulus(256);
const origin = 'https://xandurbolte.example';
const timestamp = '2026-12-19T06:00:00.000Z';

it('§1 の公開鍵・指紋と一致し、n は先頭ゼロなしの base64url の整数、e は 65537 だけ', async () => {
  assert.equal(await signerKeyId(n, e), key_id);
  assert.equal(signerFingerprint(key_id), fingerprint);
  assert.ok(validSignerKey(n, e));
  assert.ok(validSignerKey(modulus(256), 'AQAB'));
  assert.ok(validSignerKey(modulus(512), 'AQAB'));
  for (const bad of [modulus(255), modulus(513), bytes(0, ...new Array<number>(255).fill(1)), n + '=', n.slice(0, -1) + '/', '']) {
    assert.equal(validSignerKey(bad, e), false);
  }
  // 3 や 2^32-1 も奇数の正しい指数だが断る（e を変えて指紋を作り直せないように）。
  for (const bad of [bytes(3), bytes(255, 255, 255, 255), bytes(0, 1, 0, 1), bytes(0), bytes(1), bytes(2), bytes(4), bytes(0, 3), bytes(1, 2, 3, 4, 5), 'Ax', 'A', '', 'Aw==', 'AQAB=']) {
    assert.equal(validSignerKey(n, bad), false);
  }
});

it('0022 は既存の依頼、通知の参照、削除済みの末尾を含む通し番号を保つ', async () => {
  const db = sqliteStores(migrationFiles.slice(0, migrationFiles.indexOf('0022_request_signing.sql')));
  try {
    await db.stores.users.create({ id: 'owner', email: 'owner@example.com', password_hash: '', password_salt: '', password_iterations: 100000, created_at: timestamp });
    db.sqlite.exec(`
      INSERT INTO goals(id, user_id, title, created_at, updated_at) VALUES ('g','owner','題','t','t');
      INSERT INTO machines(id, user_id, name, key_hash, created_at) VALUES ('m','owner','PC',lower(hex(randomblob(32))),'t');
      INSERT INTO claude_requests(id,user_id,goal_id,machine_id,requested_by,created_at,updated_at,target,model,effort,check_command)
        VALUES ('r','owner','g','m','本人','t','t','any','opus','high','npm test');
      INSERT INTO claude_requests(id,user_id,goal_id,machine_id,requested_by,status,pending_text,created_at,updated_at)
        VALUES ('ai','owner','g','m','claude duet','queued','続き','t','t'),('test','owner','g','m','サンダーボルト（つながりの確かめ）','done',NULL,'t','t');
      INSERT INTO request_events(seq,user_id,request_id,goal_id,machine_id,kind,summary,created_at,seen_at)
        VALUES (8,'owner','r','g','m','done','結果','t','t'),(9,'owner','r','g','m','done','結果','t',NULL);
      DELETE FROM request_events WHERE seq = 9;
      INSERT INTO push_outbox(user_id,event_seq,purpose,status,next_attempt_at,created_at) VALUES ('owner',8,'event','pending','t','t');
    `);
    const row = (id: string) => db.sqlite.prepare('SELECT * FROM claude_requests WHERE id = ?').get(id);
    const before = row('r');
    applyMigration(db.sqlite, '0022_request_signing.sql');
    assert.deepEqual({ ...row('r') }, { ...before, signed_request: null, signed_reply: null, requested_via: 'app', pending_by: null, pending_via: null });
    // 既存の依頼の口は決まった名前から戻す。既存の返事を書いた人は記録が無いので null。
    assert.deepEqual(db.sqlite.prepare('SELECT id, requested_via, pending_text, pending_by, pending_via FROM claude_requests ORDER BY id').all().map((r) => ({ ...r })), [
      { id: 'ai', requested_via: 'ai', pending_text: '続き', pending_by: null, pending_via: null },
      { id: 'r', requested_via: 'app', pending_text: null, pending_by: null, pending_via: null },
      { id: 'test', requested_via: 'auto', pending_text: null, pending_by: null, pending_via: null },
    ]);
    assert.equal(db.sqlite.prepare('SELECT seen_at FROM request_events JOIN push_outbox ON seq = event_seq').get()?.seen_at, 't');
    db.sqlite.exec("INSERT INTO request_events(user_id,request_id,goal_id,machine_id,kind,summary,created_at) VALUES ('owner','r','g','m','signing','待ち','t')");
    assert.equal(db.sqlite.prepare('SELECT max(seq) AS seq FROM request_events').get()?.seq, 10);
    assert.deepEqual(db.sqlite.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { db.close(); }
});

it('下書きの書いた人: 依頼は依頼した人、返事は返事を書いた人。記録が無い返事は unknown', () => {
  const base: ClaudeRequest = { id: 'r', user_id: 'owner', goal_id: 'g', machine_id: 'm', target: 'any', lease_until: null, stale_notified_at: null,
    text: '依頼', model: 'opus', effort: null, requested_by: '本人', requested_via: 'app', status: 'signing', pending_text: null, pending_by: null,
    pending_via: null, signed_request: null, signed_reply: null, claude_session_id: null, result: null, error: null, created_at: timestamp,
    updated_at: timestamp, started_at: null, finished_at: null, check_command: null, check_status: null, check_output: null, check_attempts: 0, box: 0 };
  const written = (r: ClaudeRequest) => { const d = signingDraft(r, 'PC', '題', null); return [d.kind, d.requested_by, d.written_by, d.written_via]; };
  const signed_request = JSON.stringify({ payload: '{}', signature, key_id });
  assert.deepEqual(written(base), ['request', '本人', '本人', 'app']);
  assert.deepEqual(written({ ...base, requested_by: 'claude duet', requested_via: 'ai' }), ['request', 'claude duet', 'claude duet', 'ai']);
  assert.deepEqual(written({ ...base, signed_request, pending_text: '続き', pending_by: 'claude duet', pending_via: 'ai' }), ['reply', '本人', 'claude duet', 'ai']);
  // この欄ができる前に入った返事（書いた人が null）。本人の文として出さない。
  assert.deepEqual(written({ ...base, signed_request, pending_text: '続き' }), ['reply', '本人', unknownWriter, 'unknown']);
});

describe('署名の無い古い依頼への返事の下書き', () => {
  const sample = JSON.parse(readFileSync(new URL('./fixtures/legacy-reply-signing.json', import.meta.url), 'utf8')) as { draft: SigningDraft; payload: string };
  // 0022 より前の依頼（モデルの欄もまだ無い）に、AI の鍵から返事が来た形。
  const old: ClaudeRequest = { id: sample.draft.request_id, user_id: sample.draft.account_id, goal_id: sample.draft.goal_id, machine_id: sample.draft.target,
    target: 'machine', lease_until: null, stale_notified_at: null, text: '調べて\n"引用"', model: null, effort: null, requested_by: '本人', requested_via: 'app',
    status: 'signing', pending_text: 'Q1 は A で\n進めて', pending_by: 'claude duet', pending_via: 'ai', signed_request: null, signed_reply: null,
    claude_session_id: crypto.randomUUID(), result: '質問', error: null, created_at: '2026-11-20T05:00:00.000Z', updated_at: timestamp,
    started_at: null, finished_at: null, check_command: null, check_status: null, check_output: null, check_attempts: 0, box: 0 };

  it('元の依頼とまとめた 1 件の新しい依頼になる（端末と受け取り役のテストと同じ見本）', () => {
    assert.deepEqual(signingDraft(old, '仕事用', '調査', null), sample.draft);
    const signed = { payload: sample.payload, signature, key_id };
    assert.deepEqual(readSignature(signed, old, new Date(timestamp)), signed);
    // 見せた文と違う物・返事だけに押した物は受け取らない。
    for (const patch of [{ text: old.pending_text }, { text: old.text }, { kind: 'reply', reply_id: crypto.randomUUID() }, { model: null }, { target: 'any' }]) {
      assert.equal(readSignature({ ...signed, payload: JSON.stringify({ ...JSON.parse(sample.payload), ...patch }) }, old, new Date(timestamp)), null);
    }
  });

  it('元の依頼か返事のどちらかを AI が書いていれば AI の文として、両方が本人でも注意つきで出す', () => {
    const written = (patch: Partial<ClaudeRequest>) => {
      const d = signingDraft({ ...old, ...patch }, 'PC', '題', null);
      assert.equal(d.requested_by, d.written_by);
      return [d.written_by, d.written_via];
    };
    const app = { pending_by: '本人', pending_via: 'app' } as const, ai = { requested_by: 'claude duet', requested_via: 'ai' } as const;
    assert.deepEqual(written(app), ['本人', 'auto']);
    assert.deepEqual(written({ ...app, ...ai }), ['claude duet', 'ai']);
    assert.deepEqual(written({ pending_by: '本人' }), ['本人', 'ai']);
    assert.deepEqual(written({ pending_by: null, pending_via: null }), [unknownWriter, 'ai']);
    const text = signingDraft({ ...old, ...app, ...ai }, 'PC', '題', null).text;
    assert.ok(text.startsWith('前の依頼への返事です（返事を書いた人: 本人）。\n\nQ1 は A で'));
    assert.ok(text.includes('〈頼んだ人: claude duet・AI の鍵〉'));
  });

  it('4000 字に収める。切るのは元の依頼だけで、返事は切らない', () => {
    const text = (patch: Partial<ClaudeRequest>) => signingDraft({ ...old, ...patch }, 'PC', '題', null).text;
    const long = text({ text: '😀'.repeat(4000), pending_text: '返'.repeat(3000) });
    assert.equal([...long].length, 4000);
    assert.ok(long.includes('返'.repeat(3000)));
    assert.ok(long.endsWith(`😀…（長いので途中で切りました。全文は list_claude_requests で依頼 ID ${old.id} を読んでください）`));
    const room = 4000 - [...text({ text: '字' })].length + 1;
    assert.ok(text({ text: '字'.repeat(room) }).endsWith('字'.repeat(room)));
    assert.equal([...text({ text: '字'.repeat(room + 1) })].length, 4000);
    assert.ok(text({ text: '', pending_text: '' }).includes('（空）'));
    assert.ok(text({ text: '' }).endsWith(defaultRequestText));
  });
});

describe.each(['memory', 'D1 SQL'] as const)('依頼の署名 (%s)', (kind) => {
  let fixture: ReturnType<typeof sqliteStores> | undefined, stores: Stores, app: ReturnType<typeof createApp>;
  const background: Promise<unknown>[] = [];
  let now: Date, cookie: string, other: string, pc: CreatedMachine, ai: string, goal: string;

  function api(path: string, method = 'GET', body?: unknown, who = cookie, bearer?: string) {
    return app.request(origin + '/api/' + path, { method, headers: { Cookie: who, Origin: origin, 'Content-Type': 'application/json',
      ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  async function call(path: string, method = 'GET', body?: unknown, who = cookie, bearer?: string) {
    const response = await api(path, method, body, who, bearer);
    assert.ok(response.ok, method + ' ' + path + ' ' + response.status);
    return response.status === 204 ? null : response.json();
  }
  const machine = (path: string, body?: unknown) => call('machine/' + path, body === undefined ? 'GET' : 'POST', body, '', pc.secret);
  const enable = () => call('signing', 'PUT', { required: true });
  const drafts = async (): Promise<SigningDraft[]> => (await call('signing/drafts')).drafts;
  const create = async (path = 'goals/' + goal, machine_id = pc.machine.id) =>
    (await call(path + '/claude-requests', 'POST', { machine_id, text: '点検😀', model: 'sonnet', effort: 'high', check_command: 'npm test' })).request;
  const stored = (id: string) => stores.claudeRequests.findVisible('owner', id);
  const sign = (id: string, body: unknown) => api('claude-requests/' + id + '/signature', 'POST', body);
  const finish = (id: string) => machine('requests/' + id + '/finish', { status: 'waiting', result: '質問', claude_session_id: crypto.randomUUID() });
  const reply = async (id: string, text: string) => (await call('claude-requests/' + id + '/reply', 'POST', { text })).request;
  const envelope = (payload: object) => ({ payload: JSON.stringify(payload), signature, key_id });
  async function content(draft: SigningDraft) {
    const { kind, request_id, account_id, target, machine_name, goal_id, goal_title, team, requested_by, text, check_command, model, effort } = draft;
    return kind === 'request'
      ? { v: 1, kind, request_id, account_id, target, machine_name, goal_id, goal_title, team, requested_by, text, check_command, model, effort, signed_at: now.toISOString() }
      : { v: 1, kind, request_id, reply_id: crypto.randomUUID(), account_id, target, request_sha256: await sha256Hex(draft.request_payload!), text, signed_at: now.toISOString() };
  }
  async function mcp(name: string, args: object) {
    const response = await app.request(origin + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + ai, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const result = JSON.parse((await response.json()).result.content[0].text);
    assert.equal(result.message, '署名待ちです。本人が署名の端末で中身を見て署名すると動きます。');
    assert.equal(result.request.status, 'signing');
    return result.request.id as string;
  }

  beforeEach(async () => {
    now = new Date(timestamp);
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now, background: (task) => background.push(task) });
    for (const id of ['owner', 'other']) await stores.users.create({ id, email: id + '@example.com', password_hash: '', password_salt: '', password_iterations: 100000, created_at: timestamp });
    cookie = 'xb_session=' + await createSession(stores.sessions, 'owner', now);
    other = 'xb_session=' + await createSession(stores.sessions, 'other', now);
    goal = (await call('goals', 'POST', { title: '点検' })).goal.id;
    pc = await call('machines', 'POST', { name: '自宅' });
    ai = (await call('keys', 'POST', { name: 'AI' })).secret;
  });
  afterEach(async () => {
    await Promise.all(background.splice(0));
    fixture?.close();
  });

  it('署名待ちをスマホへの送信予定に入れ、設定を切っても待っている物は勝手に渡さない', async () => {
    await stores.pushes.registerDevice('owner', 'android', crypto.randomUUID(), timestamp);
    await enable();
    const r = await create();
    await Promise.all(background);
    const row = (await stores.pushes.listUnseen('owner', 1)).events[0]!;
    assert.equal(row.kind, 'signing');
    assert.equal(row.summary, '署名待ち: 点検');
    assert.equal((await stores.pushes.eventPushStatus('owner', [row.seq])).get(row.seq), 'pending');
    assert.deepEqual(await call('signing', 'PUT', { required: false }), { required: false });
    assert.equal(await machine('claim', {}), null);
    assert.equal((await stored(r.id))?.status, 'signing');
    assert.equal((await create()).status, 'queued');
  });

  it('パソコン版の戻り先から見本と署名を送り、指紋を出して通常のリンクを残す', async () => {
    await enable();
    const r = await create();
    const signed = envelope(await content((await drafts())[0]!));
    const api = {
      offer: (body: unknown) => call('signer-offers', 'POST', body),
      sign: (id: string, body: unknown) => call('claude-requests/' + id + '/signature', 'POST', body),
    };
    const history = { state: null, replaceState(_data: unknown, _unused: string, url?: string | URL | null) { replaced = url; } };
    let replaced: string | URL | null | undefined;
    const loc = { hash: '#/settings', pathname: '/', search: '?view=1' };
    assert.equal(takeSigningHash(loc, history), null);
    assert.equal(replaced, undefined);
    for (const [name, value] of [['signer-offer', offer], ['signed', { request_id: r.id, ...signed }]] as const) {
      loc.hash = '#xb-' + name + '=' + textBase64url(JSON.stringify(value));
      const hash = takeSigningHash(loc, history);
      assert.equal(replaced, '/?view=1');
      assert.ok((await submitSigningHash(hash!, api)).includes(fingerprint));
    }
    assert.equal((await stored(r.id))?.status, 'queued');
    assert.equal((await call('signer-offers')).offers.length, 1);
    await expect(submitSigningHash('#xb-signed=!', api)).rejects.toThrow();
  });

  it('依頼を新しい順に50件まで返す', async () => {
    await enable();
    const ids: string[] = [];
    for (let i = 0; i < 51; i++) {
      now = new Date(now.getTime() + 1000);
      ids.unshift((await create()).id);
    }
    assert.deepEqual((await drafts()).map((r) => r.request_id), ids.slice(0, 50));
  });

  it('既定は署名なし。依頼も返事もそのまま取り出せる', async () => {
    assert.deepEqual(await call('signing'), { required: false });
    const r = await create();
    assert.equal(r.status, 'queued');
    assert.equal((await machine('claim', {})).signed_request, null);
    await finish(r.id);
    assert.equal((await reply(r.id, '続き')).status, 'queued');
    assert.equal((await machine('claim', {})).signed_reply, null);
    assert.deepEqual(await drafts(), []);
  });

  it('署名待ちの依頼と返事を端末に渡し、同じ文字列の署名を claim に付ける', async () => {
    assert.deepEqual(await enable(), { required: true });
    assert.equal((await call('signing', 'GET', undefined, other)).required, false);
    const r = await create(undefined, 'any');
    assert.equal(r.status, 'signing');
    assert.equal(await machine('claim', {}), null);
    assert.deepEqual(await machine('heartbeat', { running: 0, ids: [r.id] }), { extended: 0 });
    assert.deepEqual((await call('signing/drafts', 'GET', undefined, other)).drafts, []);
    const draft = (await drafts())[0]!;
    assert.deepEqual(draft, { request_id: r.id, kind: 'request', account_id: 'owner', target: 'any', machine_name: anyMachineLabel,
      goal_id: goal, goal_title: '点検', team: null, requested_by: '本人', text: '点検😀', check_command: 'npm test', model: 'sonnet',
      effort: 'high', request_text: '点検😀', request_payload: null, created_at: timestamp, written_by: '本人', written_via: 'app' });
    const nonce = 'a'.repeat(64);
    assert.equal(signingNonce({ __XANDURBOLTE_DESKTOP__: { nonce } }), null);
    assert.equal(signingNonce({ __XANDURBOLTE_DESKTOP__: { nonce, sign: true } }), nonce);
    assert.equal(desktopSignUrl(origin, nonce, draft), origin + '/desktop-sign?nonce=' + nonce + '&draft=' + textBase64url(JSON.stringify(draft)));
    const first = envelope(await content(draft));
    const accepted = await sign(r.id, first);
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json()).fingerprint, fingerprint);
    assert.equal((await stored(r.id))?.status, 'queued');
    assert.equal((await sign(r.id, first)).status, 400);
    assert.equal((await stores.goalComments.list(goal)).filter((c) => c.text === `署名を受け取りました（端末 ${fingerprint}・パソコンで確かめます）`).length, 1);
    const claimed = await machine('claim', { running: 0 });
    assert.deepEqual(claimed.signed_request, first);
    assert.equal(claimed.signed_reply, null);
    await finish(r.id);
    assert.equal((await reply(r.id, '返事')).status, 'signing');
    assert.equal((await stored(r.id))?.lease_until, null);
    assert.equal(await machine('claim', {}), null);
    const next = (await drafts())[0]!;
    assert.deepEqual(next, { ...draft, kind: 'reply', text: '返事', target: pc.machine.id, machine_name: pc.machine.name, request_payload: first.payload });
    const payload = await content(next);
    // 元の依頼に結ばない返事（別の依頼の SHA-256・無い）も断る。
    for (const patch of [{ text: '別' }, { kind: 'request' }, { target: 'any' }, { reply_id: 'bad' }, { request_sha256: '0'.repeat(64) }, { request_sha256: undefined }]) {
      assert.equal((await sign(r.id, envelope({ ...payload, ...patch }))).status, 400);
      assert.equal((await stored(r.id))?.status, 'signing');
    }
    const second = envelope(payload);
    assert.equal((await sign(r.id, second)).status, 200);
    const resumed = await machine('claim', {});
    assert.deepEqual(resumed.signed_request, first);
    assert.deepEqual(resumed.signed_reply, second);
    await finish(r.id);
    assert.equal((await reply(r.id, 'もう一回')).signed_reply, null);
    const events = (await stores.requestEvents.list('owner', { afterSeq: null, unreadOnly: true, limit: 20 })).events;
    assert.equal(events.filter((event) => event.kind === 'signing' && event.summary === '署名待ち: 点検').length, 3);
    assert.equal(await stores.requestEvents.notifyStale('owner', '2027-01-01T00:00:00.000Z', { before: '', after: '' }), 0);
  });

  it('別の人の署名、二重送信、取り消し後の到着で余分なコメントや実行が増えない', async () => {
    await enable();
    const r = await create();
    const signed = envelope(await content((await drafts())[0]!));
    assert.equal((await api('claude-requests/' + r.id + '/signature', 'POST', signed, other)).status, 404);
    const results = await Promise.all([sign(r.id, signed), sign(r.id, signed)]);
    assert.deepEqual(results.map((response) => response.status).sort(), [200, 400]);
    assert.equal((await machine('claim', {})).id, r.id);
    assert.equal(await machine('claim', {}), null);
    await finish(r.id);
    await reply(r.id, '');
    const draft = (await drafts())[0]!;
    assert.equal(draft.kind, 'reply');
    const late = envelope(await content(draft));
    await call('claude-requests/' + r.id + '/cancel', 'POST', {});
    await reply(r.id, '別の返事');
    assert.equal((await sign(r.id, late)).status, 400);
    assert.equal((await stored(r.id))?.pending_text, '別の返事');
    assert.equal((await stores.goalComments.list(goal)).filter((c) => c.text === `署名を受け取りました（端末 ${fingerprint}・パソコンで確かめます）`).length, 1);
    assert.equal(await machine('claim', {}), null);
  });

  it('署名の無い古い依頼への返事も署名待ちにし、まとめて署名した 1 件を新しい依頼として渡す', async () => {
    const plain = await create();
    assert.equal(plain.status, 'queued');
    assert.equal((await machine('claim', {})).signed_request, null);
    await finish(plain.id);
    await enable();
    // 画面・AI の鍵のどちらの返事も、署名するまでパソコンに渡らない。取り消すと元の「返事待ち」に戻る。
    assert.equal((await reply(plain.id, '続けて')).status, 'signing');
    assert.equal(await machine('claim', {}), null);
    await call('claude-requests/' + plain.id + '/cancel', 'POST', {});
    assert.deepEqual([(await stored(plain.id))?.status, (await stored(plain.id))?.pending_text], ['waiting', null]);
    assert.equal(await mcp('reply_claude_request', { request_id: plain.id, text: 'AI の返事' }), plain.id);
    assert.equal(await machine('claim', {}), null);
    const draft = (await drafts())[0]!;
    assert.deepEqual([draft.kind, draft.target, draft.machine_name, draft.request_payload], ['request', pc.machine.id, pc.machine.name, null]);
    assert.deepEqual([draft.written_by, draft.written_via, draft.check_command, draft.model, draft.effort], ['AI', 'ai', 'npm test', 'sonnet', 'high']);
    assert.ok(draft.text.includes('AI の返事') && draft.text.endsWith('点検😀'));
    // 知らせ箱に入る（スマホの「署名する」もここから）。
    const events = (await stores.requestEvents.list('owner', { afterSeq: null, unreadOnly: true, limit: 20 })).events;
    assert.equal(events.filter((event) => event.kind === 'signing' && event.request_id === plain.id).length, 2);
    // 返事だけ・元の依頼だけに押した署名は受け取らない。
    const payload = await content(draft);
    for (const patch of [{ text: 'AI の返事' }, { text: '点検😀' }, { kind: 'reply', reply_id: crypto.randomUUID() }]) {
      assert.equal((await sign(plain.id, envelope({ ...payload, ...patch }))).status, 400);
    }
    assert.equal(await machine('claim', {}), null);
    const first = envelope(payload);
    assert.equal((await sign(plain.id, first)).status, 200);
    assert.deepEqual(await drafts(), []);
    // 元の依頼と返事の欄はそのまま残る（署名した文が長くて切れても、全文を読める）。
    const saved = await stored(plain.id);
    assert.deepEqual([saved?.status, saved?.text, saved?.pending_text, saved?.result], ['queued', '点検😀', 'AI の返事', '質問']);
    const claimed = await machine('claim', {});
    assert.deepEqual([claimed.id, claimed.signed_request, claimed.signed_reply], [plain.id, first, null]);
    await finish(plain.id);
    // 次の返事からは、まとめて署名した依頼に結んだふつうの返事になる。
    assert.equal((await reply(plain.id, '次の返事')).status, 'signing');
    const next = (await drafts())[0]!;
    assert.deepEqual([next.kind, next.text, next.request_payload], ['reply', '次の返事', first.payload]);
    const second = envelope(await content(next));
    assert.equal((await sign(plain.id, second)).status, 200);
    const resumed = await machine('claim', {});
    assert.deepEqual([resumed.signed_request, resumed.signed_reply], [first, second]);
    await finish(plain.id);
    // 設定を切ってからの返事には、前の署名を付けない（付けると「すでに受け取りました」で断られる）。
    await call('signing', 'PUT', { required: false });
    assert.equal((await reply(plain.id, '署名なしの返事')).status, 'queued');
    const unsigned = await machine('claim', {});
    assert.deepEqual([unsigned.id, unsigned.signed_request, unsigned.signed_reply], [plain.id, null, null]);
  });

  it('モデルの欄ができる前の依頼も、まとめた返事のあと、次の返事まで署名できる', async () => {
    const plain = await create();
    await machine('claim', {});
    await finish(plain.id);
    const id = crypto.randomUUID(), comment = (await stores.goalComments.list(goal))[0]!;
    assert.ok(await stores.claudeRequests.create({ ...(await stored(plain.id))!, id, model: null, effort: null }, { ...comment, id: crypto.randomUUID() }));
    assert.equal((await machine('claim', {})).id, id);
    await finish(id);
    await enable();
    await reply(id, '続けて');
    const draft = (await drafts())[0]!;
    assert.deepEqual([draft.request_id, draft.kind, draft.model, draft.effort], [id, 'request', 'opus', null]);
    assert.equal((await stored(id))?.model, null);
    assert.equal((await sign(id, envelope(await content(draft)))).status, 200);
    assert.equal((await stored(id))?.model, 'opus');
    assert.equal((await machine('claim', {})).model, 'opus');
    await finish(id);
    await reply(id, '次の返事');
    const next = (await drafts())[0]!;
    assert.deepEqual([next.kind, next.model], ['reply', 'opus']);
    assert.equal((await sign(id, envelope(await content(next)))).status, 200);
  });

  it('古い依頼への長すぎる返事は、書き込む前に断る（署名を求めないときは今までどおり）', async () => {
    const plain = await create();
    await machine('claim', {});
    await finish(plain.id);
    await enable();
    const before = { ...await stored(plain.id) }, comments = (await stores.goalComments.list(goal)).length;
    const refused = await api('claude-requests/' + plain.id + '/reply', 'POST', { text: '字'.repeat(4000) });
    assert.equal(refused.status, 400);
    const over = Number(/、(\d+) 文字以上短くするか、新しい依頼として/.exec((await refused.json()).error)?.[1]);
    assert.deepEqual({ ...await stored(plain.id) }, before);
    assert.equal((await stores.goalComments.list(goal)).length, comments);
    // 案内の文字数だけ短くすると通り、端末の上限（4000 字）に収まる。
    assert.equal((await reply(plain.id, '字'.repeat(4000 - over))).status, 'signing');
    assert.equal([...(await drafts())[0]!.text].length, 4000);
    await call('claude-requests/' + plain.id + '/cancel', 'POST', {});
    await call('signing', 'PUT', { required: false });
    assert.equal((await reply(plain.id, '字'.repeat(4000))).status, 'queued');
  });

  it('設定を切ったあとの返事も、受け取り役が断らない形で渡す', async () => {
    await enable();
    // 署名つきで動いた依頼に、設定を切ってから返事 → 元の依頼の署名も付けない（付けると「すでに受け取りました」で断られる）。
    const r = await create();
    assert.equal(r.status, 'signing');
    assert.equal((await sign(r.id, envelope(await content((await drafts())[0]!)))).status, 200);
    assert.ok((await machine('claim', {})).signed_request);
    await finish(r.id);
    await call('signing', 'PUT', { required: false });
    assert.equal((await reply(r.id, '署名なしの返事')).status, 'queued');
    const resumed = await machine('claim', {});
    assert.equal(resumed.id, r.id);
    assert.equal(resumed.signed_request, null);
    assert.equal(resumed.signed_reply, null);
  });

  it('内容・時刻・形式がずれたらすべて400。状態もコメントも変えない', async () => {
    await enable();
    const r = await create(), payload = await content((await drafts())[0]!);
    const valid = envelope(payload);
    const invalid = [{ v: 2 }, { kind: 'reply' }, { request_id: '別' }, { account_id: 'other' }, { target: 'any' },
      { goal_id: '別' }, { text: '別' }, { check_command: null }, { model: 'opus' }, { effort: null },
      { signed_at: new Date(now.getTime() - 600001).toISOString() }, { signed_at: new Date(now.getTime() + 600001).toISOString() },
      { signed_at: '不明' }].map((patch) => envelope({ ...payload, ...patch }));
    for (const bad of [...invalid, { ...valid, payload: 'not JSON' }, { ...valid, payload: valid.payload.padEnd(20001) },
      { ...valid, signature: 'a'.repeat(299) }, { ...valid, signature: 'a'.repeat(701) }, { ...valid, signature: signature + '=' },
      { ...valid, key_id: 'a'.repeat(63) }, { ...valid, key_id: 'z'.repeat(64) }]) {
      assert.equal((await sign(r.id, bad)).status, 400);
      assert.deepEqual({ ...await stored(r.id) }, r);
    }
    assert.equal((await stores.goalComments.list(goal)).length, 1);
    assert.equal(await machine('claim', {}), null);
  });

  it('グループと MCP も署名待ち。依頼と返事をそれぞれ取り消せる', async () => {
    await enable();
    const team = (await call('teams', 'POST', { name: '家族', display_name: '私' })).team;
    const path = 'teams/' + team.id + '/goals';
    const g = (await call(path, 'POST', { title: '買い物', parent_id: null })).goal;
    const r = await create(path + '/' + g.id);
    assert.equal(r.status, 'signing');
    const draft = (await drafts())[0]!;
    assert.deepEqual(draft.team, { id: team.id, name: team.name });
    assert.equal(await machine('claim', {}), null);
    assert.equal((await sign(r.id, envelope(await content(draft)))).status, 200);
    await machine('claim', {});
    await finish(r.id);
    assert.equal((await reply(r.id, 'グループの返事')).status, 'signing');
    assert.equal(await machine('claim', {}), null);
    const cancel = (id: string) => call('claude-requests/' + id + '/cancel', 'POST', {});
    await cancel(r.id);
    assert.equal((await stored(r.id))?.status, 'waiting');
    assert.equal((await stored(r.id))?.pending_text, null);
    await mcp('reply_claude_request', { request_id: r.id, text: 'AI の返事' });
    now = new Date(now.getTime() + 1000);
    const id = await mcp('create_claude_request', { goal_id: goal, text: 'AI の依頼', model: 'opus' });
    assert.deepEqual((await drafts()).map((d) => d.text), ['AI の依頼', 'AI の返事']);
    assert.equal(await machine('claim', {}), null);
    await cancel(id);
    assert.equal((await stored(id))?.status, 'canceled');
    await cancel(r.id);
    assert.deepEqual(await drafts(), []);
  });

  it('AI が書いた返事・依頼は、書いた鍵の名前と AI の口を下書きに出す（依頼した人や鍵の名前の字で取り違えない）', async () => {
    await enable();
    // 鍵の名前は自由なので「本人」とも付けられる。名前でなく口（ai）で AI の文だと分かるようにする。
    const pretender = (await call('keys', 'POST', { name: '本人' })).secret;
    const tool = async (secret: string, name: string, args: object) => JSON.parse((await (await app.request(origin + '/mcp', { method: 'POST',
      headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).json()).result.content[0].text);
    const r = await create();
    assert.deepEqual((await stored(r.id))?.requested_via, 'app');
    assert.equal((await sign(r.id, envelope(await content((await drafts())[0]!)))).status, 200);
    await machine('claim', {});
    await finish(r.id);
    // 本人の依頼に、「本人」という名前の AI の鍵が返事を書く → 下書きは返事を書いた鍵と ai（依頼した人の「本人」・app を出さない）。
    assert.equal((await tool(pretender, 'reply_claude_request', { request_id: r.id, text: 'AI の返事' })).request.status, 'signing');
    const aiReply = (await drafts())[0]!;
    assert.equal(aiReply.kind, 'reply');
    assert.equal(aiReply.requested_by, '本人');
    assert.deepEqual([aiReply.text, aiReply.written_by, aiReply.written_via], ['AI の返事', '本人', 'ai']);
    assert.deepEqual([(await stored(r.id))?.pending_by, (await stored(r.id))?.pending_via], ['本人', 'ai']);
    // 取り消すと返事を書いた人も消える。画面からの返事は app。
    await call('claude-requests/' + r.id + '/cancel', 'POST', {});
    assert.deepEqual([(await stored(r.id))?.pending_text, (await stored(r.id))?.pending_by, (await stored(r.id))?.pending_via], [null, null, null]);
    await reply(r.id, '本人の返事');
    assert.deepEqual([(await drafts())[0]!.written_by, (await drafts())[0]!.written_via], ['本人', 'app']);
    assert.equal((await sign(r.id, envelope(await content((await drafts())[0]!)))).status, 200);
    await machine('claim', {});
    await finish(r.id);
    // 動き終わると返事を書いた人も消える。
    assert.deepEqual([(await stored(r.id))?.pending_by, (await stored(r.id))?.pending_via], [null, null]);
    // AI の鍵からの新しい依頼は、依頼した人も書いた人も鍵の名前で、口は ai。
    now = new Date(now.getTime() + 1000);
    const id = (await tool(ai, 'create_claude_request', { goal_id: goal, text: 'AI の依頼', model: 'opus' })).request.id as string;
    assert.equal((await stored(id))?.requested_via, 'ai');
    const aiRequest = (await drafts()).find((d) => d.request_id === id)!;
    assert.deepEqual([aiRequest.kind, aiRequest.requested_by, aiRequest.written_by, aiRequest.written_via], ['request', 'AI', 'AI', 'ai']);
  });

  it('見本の大きさ、形、名前を検査し、本人の新しい10件だけを24時間読める', async () => {
    for (const patch of [{ name: '' }, { name: '字'.repeat(61) }, { kty: 'EC' }, { n: 'a' }, { n: modulus(513) }, { e: bytes(4) }, { e: 3 }]) {
      assert.equal((await api('signer-offers', 'POST', { ...offer, ...patch })).status, 400);
    }
    assert.deepEqual(await machine('me'), { machine_id: pc.machine.id, user_id: 'owner', name: '自宅' });
    await call('signer-offers', 'POST', offer, other);
    assert.deepEqual(await machine('signer-offers'), { offers: [] });
    for (let i = 0; i < 11; i++) {
      const { offer: saved } = await call('signer-offers', 'POST', { ...offer, name: 'PC' + i });
      assert.deepEqual(saved, { id: saved.id, name: 'PC' + i, key_id, fingerprint, created_at: timestamp });
    }
    const { offers } = await call('signer-offers');
    assert.deepEqual(offers.map((o: { name: string }) => o.name), Array.from({ length: 10 }, (_, i) => 'PC' + (10 - i)));
    const list = await machine('signer-offers');
    assert.equal(list.offers.length, 10);
    assert.deepEqual(list.offers[0], { ...offer, name: 'PC10', id: offers[0].id, key_id, created_at: timestamp });
    assert.deepEqual(await machine('signer-offers'), list);
    const path = 'signer-offers/' + offers[0].id;
    assert.equal((await api(path, 'DELETE', undefined, other)).status, 404);
    await call(path, 'DELETE');
    now = new Date(now.getTime() + 86400000 - 1);
    assert.equal((await machine('signer-offers')).offers.length, 9);
    now = new Date(now.getTime() + 1);
    assert.deepEqual(await machine('signer-offers'), { offers: [] });
    assert.deepEqual(await call('signer-offers'), { offers: [] });
  });

  it('AI の鍵・OAuth と画面、受け取り役の窓口を分ける', async () => {
    for (const bearer of [ai, 'xbo_' + 'a'.repeat(43)]) {
      for (const [method, path] of [['GET', 'signing'], ['PUT', 'signing'], ['GET', 'signing/drafts'], ['POST', 'claude-requests/id/signature'],
        ['POST', 'signer-offers'], ['GET', 'signer-offers'], ['DELETE', 'signer-offers/id'], ['GET', 'machine/me'], ['GET', 'machine/signer-offers']] as const) {
        assert.equal((await api(path, method, method === 'POST' || method === 'PUT' ? {} : undefined, '', bearer)).status, 401);
      }
    }
    assert.equal((await api('machine/me')).status, 401);
    assert.equal((await api('signing', 'PUT', { required: true }, cookie, ai)).status, 401);
  });
});
