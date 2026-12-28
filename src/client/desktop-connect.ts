/** パソコン版（Windows）の中だけで使える「セットアップを始める」ボタンの部品。 */

const nonceShape = /^[0-9a-f]{64}$/;
const codeShape = /^xbc_[A-Za-z0-9_-]{43}$/;
export const desktopConnectPath = '/desktop-connect';

/** パソコン版が、読み込み終わったページへ差し込む「その場限りの合言葉」。無ければ（ふつうのブラウザ・古いパソコン版）null。 */
export function desktopNonce(target: object | undefined = typeof window === 'undefined' ? undefined : window): string | null {
  const value = (target as { __XANDURBOLTE_DESKTOP__?: unknown } | undefined)?.__XANDURBOLTE_DESKTOP__;
  if (!value || typeof value !== 'object') return null;
  const nonce = (value as { nonce?: unknown }).nonce;
  return typeof nonce === 'string' && nonceShape.test(nonce) ? nonce : null;
}

/** 署名と照合まで入れるセットアップの画面を持つパソコン版か（0.4 から目印が付く）。 */
export function desktopHasSetup(target: object | undefined = typeof window === 'undefined' ? undefined : window): boolean {
  const value = (target as { __XANDURBOLTE_DESKTOP__?: { setup?: unknown } } | undefined)?.__XANDURBOLTE_DESKTOP__;
  return value?.setup === true && desktopNonce(target) !== null;
}

/** パソコン版へ渡す移動先。鍵と合言葉の形が違えば null（#以降はサーバーには送られない）。 */
export function desktopConnectUrl(code: string, nonce: string): string | null {
  if (!codeShape.test(code) || !nonceShape.test(nonce)) return null;
  return `${desktopConnectPath}#code=${code}&n=${nonce}`;
}

/** ふつうのブラウザや古いパソコン版で /desktop-connect が開いたとき、# 以降（鍵）を住所と履歴から消す。 */
export function scrubDesktopConnectLocation(loc: { pathname: string }, history: { replaceState(data: unknown, unused: string, url?: string | null): void }): boolean {
  if (loc.pathname !== desktopConnectPath) return false;
  history.replaceState(null, '', '/');
  return true;
}
