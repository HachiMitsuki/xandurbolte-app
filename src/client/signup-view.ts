import type { AuthConfig } from '../shared/auth';
import { termsVersion } from '../shared/terms';

/** 設定が読めなかったときの既定。今までの画面（許可リストか招待だけ）と同じ。 */
export const restrictedConfig: AuthConfig = { signup: 'restricted', terms_url: '/legal.html' };

export const termsRequiredText = '利用規約とプライバシーの案内に同意してください。';

/** 規約の住所は同じサーバーの中の道だけ使う。外の住所や変な形なら既定に戻す。 */
export function safeTermsUrl(url: unknown): string {
  return typeof url === 'string' && /^\/[A-Za-z0-9._\-/]*$/.test(url) && !url.startsWith('//') ? url : restrictedConfig.terms_url;
}

/** GET /api/auth/config の返事を安全な形にする。読めない・形が違うときは restricted（今までの画面）。 */
export function normalizeAuthConfig(data: unknown): AuthConfig {
  if (!data || typeof data !== 'object') return restrictedConfig;
  const record = data as Record<string, unknown>;
  if (record.signup !== 'open') return restrictedConfig;
  const config: AuthConfig = { signup: 'open', terms_url: safeTermsUrl(record.terms_url) };
  const key = record.turnstile_site_key;
  if (typeof key === 'string' && /^[0-9A-Za-z_-]{1,100}$/.test(key)) config.turnstile_site_key = key;
  return config;
}

/** 同意の欄を出すのは、登録を開いているサーバーの登録モードだけ。 */
export function needsTermsConsent(config: AuthConfig, mode: 'login' | 'register'): boolean {
  return config.signup === 'open' && mode === 'register';
}

/** 登録を送ってよいか。同意が要るのに無ければ、画面で止めるための文を返す。送ってよければ null。 */
export function registerBlockedReason(config: AuthConfig, mode: 'login' | 'register', accepted: boolean, token?: string): string | null {
  if (!needsTermsConsent(config, mode)) return null;
  if (!accepted) return termsRequiredText;
  return config.turnstile_site_key && !token ? '人間かどうかの確かめが終わるまで待ってください。' : null;
}

/** 登録・ログインで送る本文。open の登録だけ同意と画面に出した版を足す（招待付きにも足す）。 */
export function buildCredentials(
  config: AuthConfig, mode: 'login' | 'register', base: { email: string; password: string; invite?: string; display_name?: string },
  token?: string,
): typeof base & { accept_terms?: true; terms_version?: string; turnstile_token?: string } {
  if (!needsTermsConsent(config, mode)) return base;
  return { ...base, accept_terms: true, terms_version: termsVersion, ...(token ? { turnstile_token: token } : {}) };
}

/** パソコン版アプリの最初の画面に入れる、サーバーの住所。 */
export function serverAddress(origin: string): string {
  return origin.endsWith('/') ? origin : `${origin}/`;
}

export const copyDoneText = 'コピーしました';
export const copyFailText = '選んでコピーしてください';
