import { describe, expect, it } from 'vitest';
import type { AuthConfig } from '../src/shared/auth';
import { termsVersion } from '../src/shared/terms';
import {
  buildCredentials, needsTermsConsent, normalizeAuthConfig, registerBlockedReason, restrictedConfig, safeTermsUrl, serverAddress, termsRequiredText,
} from '../src/client/signup-view';

const open: AuthConfig = { signup: 'open', terms_url: '/legal.html' };
const base = { email: 'a@example.com', password: '1234567890' };

describe('登録の設定の読み取り', () => {
  it('open で正しい形のサイトキーだけを受け取る', () => {
    const valid = { ...open, turnstile_site_key: 'Aa0_' + '-'.repeat(96) };
    expect(normalizeAuthConfig(valid)).toStrictEqual(valid);
    expect(normalizeAuthConfig({ ...valid, signup: 'restricted' })).toStrictEqual(restrictedConfig);
    for (const key of [null, 123, '', 'a b', 'a/b', 'a'.repeat(101)]) {
      expect(normalizeAuthConfig({ ...open, turnstile_site_key: key })).toStrictEqual(open);
    }
  });
  it('open の返事はそのまま使う', () => {
    expect(normalizeAuthConfig({ signup: 'open', terms_url: '/legal.html' })).toEqual(open);
  });
  it.each([null, undefined, 'open', 42, {}, { signup: 'closed' }, { signup: 'restricted', terms_url: '/x' }])('読めない・open でない返事は restricted: %j', (data) => {
    expect(normalizeAuthConfig(data)).toEqual(restrictedConfig);
  });
  it.each(['https://evil.example/', '//evil.example/', 'javascript:alert(1)', '', 5, null])('規約の住所が外や変な形なら既定に戻す: %j', (url) => {
    expect(safeTermsUrl(url)).toBe('/legal.html');
    expect(normalizeAuthConfig({ signup: 'open', terms_url: url }).terms_url).toBe('/legal.html');
  });
});

describe('同意の判断', () => {
  it('open の登録だけ同意が要る', () => {
    expect(needsTermsConsent(open, 'register')).toBe(true);
    expect(needsTermsConsent(open, 'login')).toBe(false);
    expect(needsTermsConsent(restrictedConfig, 'register')).toBe(false);
  });
  it('同意が無ければ止めて文を返し、あれば通す', () => {
    expect(registerBlockedReason(open, 'register', false)).toBe(termsRequiredText);
    expect(termsRequiredText).toBe('利用規約とプライバシーの案内に同意してください。');
    expect(registerBlockedReason(open, 'register', true)).toBeNull();
    expect(registerBlockedReason(open, 'login', false)).toBeNull();
    expect(registerBlockedReason(restrictedConfig, 'register', false)).toBeNull();
  });
});

describe('送る本文', () => {
  it('確認が必要な登録は完了まで待ち、登録のときだけ結果を送る', () => {
    const config = { ...open, turnstile_site_key: 'site' };
    expect(registerBlockedReason(config, 'register', false)).toBe(termsRequiredText);
    expect(registerBlockedReason(config, 'register', true, '')).toBe('人間かどうかの確かめが終わるまで待ってください。');
    expect(registerBlockedReason(config, 'register', true, 'sample')).toBeNull();
    expect(registerBlockedReason(config, 'login', false)).toBeNull();
    expect(buildCredentials(config, 'register', base, 'sample')).toStrictEqual({ ...base, accept_terms: true, terms_version: termsVersion, turnstile_token: 'sample' });
    expect(buildCredentials(config, 'register', base, '')).toStrictEqual({ ...base, accept_terms: true, terms_version: termsVersion });
    expect(buildCredentials(config, 'login', base, 'sample')).toStrictEqual(base);
  });
  it('open の登録は同意と版を足す（招待付きにも）', () => {
    expect(buildCredentials(open, 'register', base)).toEqual({ ...base, accept_terms: true, terms_version: termsVersion });
    const invited = { ...base, invite: 'tok', display_name: 'はち' };
    expect(buildCredentials(open, 'register', invited)).toEqual({ ...invited, accept_terms: true, terms_version: termsVersion });
  });
  it('restricted とログインは足さない', () => {
    expect(buildCredentials(restrictedConfig, 'register', base)).toEqual(base);
    expect(buildCredentials(open, 'login', base)).toEqual(base);
    expect('accept_terms' in buildCredentials(restrictedConfig, 'register', base)).toBe(false);
  });
});

describe('サーバーの住所', () => {
  it('末尾に / を 1 つ付ける', () => {
    expect(serverAddress('https://xandurbolte.pages.dev')).toBe('https://xandurbolte.pages.dev/');
    expect(serverAddress('https://xandurbolte.pages.dev/')).toBe('https://xandurbolte.pages.dev/');
    expect(serverAddress('http://localhost:8788')).toBe('http://localhost:8788/');
  });
});
