// npm run bench:d1 で一緒に動く。使い捨てのローカル D1（本物の D1 と同じ仕組みを手元で動かす。保存しない・本番にはつながない）で、
// 照合OKの取り出し（docs/request-signing.md §10）が、同時に来ても・本人の署名とぶつかっても 1 回だけ通ることを確かめる。通常の npm test には含めない。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy } from 'wrangler';
import { createClaudeRequest, registerMachine } from '../src/server/claude-service';
import { createApp } from '../src/server/app';
import { createD1Stores } from '../src/server/stores/d1';
import type { Stores } from '../src/server/stores/types';
import type { ClaudeRequest } from '../src/shared/claude-requests';

const origin = 'https://xandurbolte.example';
const migrationsDir = new URL('../migrations/', import.meta.url);

describe('本物の D1（手元・使い捨て）で、照合の取り出しは 1 回だけ', () => {
  let mf: { dispose: () => Promise<void> }, raw: any, stores: Stores, app: ReturnType<typeof createApp>, machineId: string, secret: string;
  const now = new Date('2026-12-23T03:00:00.000Z'), at = now.toISOString();
  const user = { id: 'owner', email: 'owner@example.com' };

  beforeAll(async () => {
    const configPath = fileURLToPath(new URL('../wrangler.toml', import.meta.url));
    const proxy = await getPlatformProxy<{ DB: unknown }>({ configPath, persist: false, remoteBindings: false });
    mf = proxy; raw = proxy.env.DB;
    for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
      const text = readFileSync(new URL(file, migrationsDir), 'utf8').split(/\r?\n/).filter((l) => !l.trim().startsWith('--')).join('\n');
      for (const statement of text.split(/;\s*(?:\r?\n|$)/).map((s) => s.trim()).filter((s) => s && !/^PRAGMA/i.test(s))) await raw.prepare(statement).run();
    }
    stores = createD1Stores(raw);
    app = createApp({ stores, now: () => now });
    await stores.users.create({ ...user, password_hash: '', password_salt: '', password_iterations: 100000, created_at: at });
    await stores.signing.setRequired(user.id, true);
    await raw.prepare("INSERT INTO goals (id, user_id, title, created_at, updated_at) VALUES ('goal', 'owner', '調べもの', ?, ?)").bind(at, at).run();
    const made = await registerMachine(stores, user.id, '事務所PC', at);
    machineId = made.machine.id; secret = made.secret;
  }, 120_000);
  afterAll(async () => { await mf?.dispose(); });

  const create = (via: 'ai' | 'app' = 'ai') => createClaudeRequest(stores, user, 'goal', machineId, '相場を調べて', 'haiku', { name: 'Duet', via }, at, null);
  const take = (r: ClaudeRequest) => app.request(`${origin}/api/machine/requests/${r.id}/vouch`, { method: 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ updated_at: r.updated_at, running: 0, capacity: 3, vouch: true }) });
  const count = async (sql: string, id: string) => (await raw.prepare(sql).bind(id).first()).n as number;
  const comments = () => count("SELECT COUNT(*) AS n FROM goal_comments WHERE goal_id = ? AND text LIKE '照合OK%'", 'goal');

  it('同時に 10 回 → 1 回だけ。コメントは 1 件・署名待ちの知らせは見た印つき', async () => {
    const r = await create(), before = await comments();
    const statuses = (await Promise.all(Array.from({ length: 10 }, () => take(r)))).map((x) => x.status).sort();
    expect(statuses).toEqual([200, ...Array(9).fill(404)]);
    expect(await comments()).toBe(before + 1);
    expect(await count('SELECT COUNT(*) AS n FROM request_events WHERE request_id = ? AND seen_at IS NULL', r.id)).toBe(0);
    expect(await stores.claudeRequests.findVisible(user.id, r.id)).toMatchObject({ status: 'running', signed_request: null });
  }, 60_000);

  it('本人の署名と同時 → どちらか片方だけ。画面からの依頼は通らず、コメントも付かない', async () => {
    for (let i = 0; i < 5; i++) {
      const r = await create();
      const signed = stores.signing.accept({ ...r }, { payload: '{}', signature: 'a'.repeat(342), key_id: 'f'.repeat(64) },
        { id: crypto.randomUUID(), goal_id: 'goal', ...{ user_id: user.id, email: user.email }, text: '署名しました', created_at: at, deleted_at: null, ai_name: null });
      const [response, accepted] = await Promise.all([take(r), signed]);
      expect(Number(response.status === 200) + Number(accepted)).toBe(1);
      expect((await stores.claudeRequests.findVisible(user.id, r.id))!.status).toBe(accepted ? 'queued' : 'running');
    }
    const screen = await create('app'), before = await comments();
    expect((await take(screen)).status).toBe(404);
    expect(await comments()).toBe(before);
    expect(await count('SELECT COUNT(*) AS n FROM request_events WHERE request_id = ? AND seen_at IS NULL', screen.id)).toBe(1);
  }, 60_000);
});
