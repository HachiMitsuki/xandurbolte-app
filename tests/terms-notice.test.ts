import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TermsNoticeText } from '../src/client/TermsNotice';
import { buildCredentials } from '../src/client/signup-view';
import { createApp, type Bindings } from '../src/server/app';
import { hashPassword } from '../src/server/password';
import { createSession } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores } from '../src/server/stores/types';
import { termsDateText, termsVersion, usageReviewText } from '../src/shared/terms';
import { sqliteStores } from './today-sqlite';

const origin = 'https://example.com', path = 'terms-notice';
const start = Date.parse('2027-01-15T00:00:00+09:00'), oldVersion = '2026-12-01';
const password = crypto.randomUUID(), stored = await hashPassword(password);
const current = { version: termsVersion };

describe.each(['memory', 'D1 SQL'] as const)('規約の知らせ (%s)', (kind) => {
  let fixture: ReturnType<typeof sqliteStores> | undefined, stores: Stores, app: ReturnType<typeof createApp>;
  let now: Date, owner: string, target: string, env: Partial<Bindings>;
  async function login(id: string) {
    await stores.users.create({ id, email: id + '@example.com', password_hash: stored.hash, password_salt: stored.salt,
      password_iterations: stored.iterations, created_at: now.toISOString(), terms_accepted_at: now.toISOString() });
    return 'xb_session=' + await createSession(stores.sessions, id, now);
  }
  beforeEach(async () => {
    now = new Date(start - 1000);
    env = { SIGNUP_MODE: 'open' };
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now });
    owner = await login('owner');
    target = await login('target');
  });
  afterEach(() => { vi.restoreAllMocks(); fixture?.close(); });

  const send = (route: string, cookie: string, data?: unknown, headers: Record<string, string> = {}) =>
    app.request(origin + '/api/' + route, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: JSON.stringify(data),
    }, env);
  async function notice(cookie: string, show: boolean) {
    const response = await send(path, cookie);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ show, version: termsVersion });
  }
  const recorded = (id: string) => stores.terms.consentedAt(id, termsVersion);
  function checkVia(id: string, via: 'signup' | 'notice') {
    if (fixture) expect(fixture.sqlite.prepare('SELECT via FROM terms_consents WHERE user_id = ? AND version = ?')
      .get(id, termsVersion)).toEqual({ via });
  }
  async function register(extra: Record<string, unknown>) {
    const response = await send('auth/register', '', { email: 'guest@example.com', password, accept_terms: true, ...extra });
    expect(response.status).toBe(201);
    const { user } = await response.json() as { user: { id: string } };
    return { id: user.id, cookie: response.headers.get('Set-Cookie')!.split(';')[0]! };
  }

  it('登録を開くか管理者の画面を入れたときだけ、管理者本人にも知らせる。読むだけなら残らない', async () => {
    await notice(target, true);
    env = {};
    await notice(target, false);
    env = { ADMIN_VIEW_USER_ID: '  ' };
    await notice(target, false);
    env = { ADMIN_VIEW_USER_ID: ' owner ' };
    await notice(owner, true);
    await notice(target, true);
    await stores.terms.consent('target', oldVersion, now.toISOString(), 'signup');
    await notice(target, true);
    expect(await recorded('target')).toBeNull();
    expect(await recorded('owner')).toBeNull();
    await stores.terms.consent('target', termsVersion, now.toISOString(), 'notice');
    await notice(target, false);
  });

  it('今の版に同意した本人だけ、初回の日時と知らせからの同意が残る', async () => {
    const first = now.toISOString(), save = vi.spyOn(stores.terms, 'consent');
    for (let i = 0; i < 2; i++) {
      const response = await send(path, target, current);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ consented_at: first });
      now = new Date(now.getTime() + 1000);
    }
    expect(save).toHaveBeenCalledWith('target', termsVersion, first, 'notice');
    checkVia('target', 'notice');
    expect(await recorded('target')).toBe(first);
    expect(await recorded('owner')).toBeNull();
    await notice(target, false);
    await notice(owner, true);
  });

  it('古い版、余分な欄、型違いを断り、だれの同意も足さない', async () => {
    const response = await send(path, target, { version: oldVersion });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: '規約が新しくなっています。画面を開き直してください。' });
    for (const data of [{}, null, [], { version: 1 }, { ...current, user_id: 'owner' }]) {
      expect((await send(path, target, data)).status).toBe(400);
    }
    expect(await recorded('target')).toBeNull();
    expect(await recorded('owner')).toBeNull();
    expect(await stores.terms.consentedAt('target', oldVersion)).toBeNull();
  });

  it('読むときも同意するときも、ログインした画面からだけ受け付ける', async () => {
    for (const data of [undefined, current]) {
      expect((await send(path, '', data)).status).toBe(401);
      for (const Authorization of ['', 'Bearer invalid']) {
        expect((await send(path, target, data, { Authorization })).status).toBe(401);
      }
      expect((await send(path, target, data, { Origin: 'https://other.example.com' })).status).toBe(403);
    }
    expect((await send(path, target, current, { 'Content-Type': 'text/plain' })).status).toBe(415);
    expect(await recorded('target')).toBeNull();
  });

  it('同意の記録に失敗したら知らせは残り、送信し直せる', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(stores.terms, 'consent').mockRejectedValueOnce(new Error('write failed'));
    expect((await send(path, target, current)).status).toBe(500);
    await notice(target, true);
    expect((await send(path, target, current)).status).toBe(200);
    await notice(target, false);
  });

  it.each([false, true])('今の版を見て登録したら登録時の同意が残り、知らせは出ない（招待あり %s）', async (invited) => {
    const save = vi.spyOn(stores.terms, 'consent');
    const extra: Record<string, unknown> = { terms_version: termsVersion };
    if (invited) {
      const created = await send('teams', owner, { name: '家族', display_name: '持ち主' });
      const { team } = await created.json() as { team: { id: string } };
      const invite = await send(`teams/${team.id}/invitations`, owner, { role: 'editor' });
      extra.invite = (await invite.json() as { secret: string }).secret;
      expect(typeof extra.invite).toBe('string');
      extra.display_name = '客';
    }
    const { id, cookie } = await register(extra);
    expect(save).toHaveBeenCalledWith(id, termsVersion, now.toISOString(), 'signup');
    checkVia(id, 'signup');
    expect(await recorded(id)).toBe(now.toISOString());
    await notice(cookie, false);
  });

  it.each([undefined, oldVersion])('古い画面でも登録は通し、今の版の知らせを出す（版 %s）', async (version) => {
    const save = vi.spyOn(stores.terms, 'consent');
    const { id, cookie } = await register({ terms_version: version });
    expect(save).not.toHaveBeenCalled();
    expect(await recorded(id)).toBeNull();
    await notice(cookie, true);
  });

  it('登録を開いていないときに版が送られても、登録時の同意を付けない', async () => {
    env = { ALLOWED_EMAILS: 'guest@example.com', ADMIN_VIEW_USER_ID: 'owner' };
    const { id, cookie } = await register({ terms_version: termsVersion });
    expect(await recorded(id)).toBeNull();
    await notice(cookie, true);
  });

  it('同意を残せなくても登録とログインは成功し、知らせが出る', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const save = vi.spyOn(stores.terms, 'consent').mockRejectedValueOnce(new Error('write failed'));
    const { id, cookie } = await register({ terms_version: termsVersion });
    expect(save).toHaveBeenCalledTimes(1);
    expect(await recorded(id)).toBeNull();
    await notice(cookie, true);
  });

  it('管理者は、本人の同意と改定日の両方がそろったときだけ中身を開ける', async () => {
    env = { ADMIN_VIEW_USER_ID: ' owner ' };
    const unlocked = await send('admin/unlock', owner, { password });
    expect(unlocked.status).toBe(200);
    const { token } = await unlocked.json() as { token: string };
    const check = async (status: number) => {
      for (const what of ['goals', 'requests']) {
        const response = await send('admin/users/target/' + what, owner, undefined, { 'X-Admin-View': token });
        expect(response.status).toBe(status);
      }
    };
    await notice(target, true);
    await check(403);
    expect((await send(path, target, current)).status).toBe(200);
    await check(403);
    now = new Date(start);
    await check(200);
  });
});

it('日本時間の改定日を境に文が替わり、全文は別のタブで開く', () => {
  const render = (now: Date) => renderToStaticMarkup(createElement(TermsNoticeText, { now, termsUrl: '/terms.html' }));
  expect(render(new Date(start - 1))).toContain('2027年1月15日から、利用規約とプライバシーの案内が変わります。');
  const after = render(new Date(start));
  expect(after).toContain('2027年1月15日から、利用規約とプライバシーの案内が変わりました。');
  // 窓に出すのは、変わる日・決めた文・全文へのリンクだけ。
  expect(after).toBe('<p>2027年1月15日から、利用規約とプライバシーの案内が変わりました。</p>'
    + `<p>${usageReviewText}</p>`
    + '<p><a href="/terms.html" target="_blank" rel="noopener noreferrer">全文を読む</a></p>');
});

it('登録画面が見せた版を同意と一緒に送る', () => {
  const base = { email: 'guest@example.com', password };
  const data = buildCredentials({ signup: 'open', terms_url: '/legal.html' }, 'register', base);
  expect(data.accept_terms).toBe(true);
  expect(data.terms_version).toBe(termsVersion);
});

// 規約・知らせの窓・登録画面・案内のどれかだけを直すと、使用者が読んだ文と実際の扱いがずれるため。
const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
it('決めた文が、規約・知らせの窓・登録画面・案内・README で 1 字も違わない', () => {
  expect(usageReviewText).toBe('安心してお使いいただくため、不正利用の防止、不具合の調査、サービスの改善を目的に、運営者がゴールや依頼などの利用内容を確認し、参考にすることがあります。広告、販売、AIの学習には使いません。');
  const legal = read('public/legal.html').replace(/<[^>]+>/g, '');
  expect(legal).toContain(`（改定: ${termsDateText}）`);
  expect(legal).toContain(`${termsDateText}に変わる所`);
  for (const text of [legal, read('README.md')]) expect(text).toContain(usageReviewText);
  expect(read('GUIDE.md')).toContain(usageReviewText.replace(/。$/, ''));
  expect(read('src/client/App.tsx')).toContain('{usageReviewText}</p>');
});

it('規約は、同意しない人・やめ方・確認の記録・グループの扱いを、サーバーの動きのとおりに書いている', () => {
  const legal = read('public/legal.html').replace(/<[^>]+>/g, '');
  for (const part of ['前から登録している人は、同意しなくても今までどおり使えます', '同意をやめたいときは、「6 連絡先」へ頼んでください', '日時と対象を記録に残します',
    'グループの内容やコメントなど、個人のゴールと依頼のほかのものは、これまでどおり', '必要なときだけ見ます', '使い続けただけでは、同意したことになりません']) {
    expect(legal).toContain(part);
  }
});

it('使う人が読む所に、やめると決めた言い方が残っていない', () => {
  for (const path of ['public/legal.html', 'GUIDE.md', 'README.md', 'src/shared/terms.ts', 'src/client/TermsNotice.tsx', 'src/client/App.tsx']) {
    expect(read(path), path).not.toMatch(/管理者(?:（[^）]*）)?[がは、]*[^。\n]{0,40}見(?:る|ます|た|られ)|疑いがなく|管理者用の画面|見るもの|一覧に出るもの/);
  }
});
