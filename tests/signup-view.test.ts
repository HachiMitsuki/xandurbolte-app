import { describe, expect, it } from 'vitest';
import type { AuthConfig } from '../src/shared/auth';
import {
  buildCredentials, needsTermsConsent, normalizeAuthConfig, registerBlockedReason, restrictedConfig, safeTermsUrl, serverAddress, termsRequiredText,
} from '../src/client/signup-view';

const open: AuthConfig = { signup: 'open', terms_url: '/legal.html' };
const base = { email: 'a@example.com', password: '1234567890' };

describe('登録の設定の読み取り', () => {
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
  it('open の登録は accept_terms: true を足す（招待付きにも）', () => {
    expect(buildCredentials(open, 'register', base)).toEqual({ ...base, accept_terms: true });
    const invited = { ...base, invite: 'tok', display_name: 'はち' };
    expect(buildCredentials(open, 'register', invited)).toEqual({ ...invited, accept_terms: true });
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
