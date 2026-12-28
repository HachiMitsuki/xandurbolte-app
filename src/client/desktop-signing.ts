import { isSessionId } from '../shared/claude-requests';
import type { AndroidSigningState } from '../shared/push';
import type { SigningDraft } from '../shared/request-signing';
import { ApiError, signingApi } from './api';
import { markSigningReturn } from './connect-return';
import { desktopNonce } from './desktop-connect';
import { setupStorage } from './setup-view';

export function signingNonce(target: object | undefined = typeof window === 'undefined' ? undefined : window) {
  const desktop = (target as { __XANDURBOLTE_DESKTOP__?: { sign?: unknown } } | undefined)?.__XANDURBOLTE_DESKTOP__;
  return desktop?.sign === true ? desktopNonce(target) : null;
}

/** 署名のボタンを出せないときの案内（phone は Android 版の署名の様子・対応していなければ null）。 */
export function signingHint(phone: AndroidSigningState | null) {
  if (phone === 'nokey') return '設定の「依頼の署名」で、このスマホを署名の端末にしてから署名してください';
  if (phone === 'unavailable') return 'このスマホでは署名できません。Windows のパソコン版で署名してください';
  return 'Windows のパソコン版か、Android 版（Pixel など）で署名してください';
}

export function desktopSignUrl(origin: string, nonce: string, draft: SigningDraft) {
  const bytes = new TextEncoder().encode(JSON.stringify(draft));
  const encoded = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${origin}/desktop-sign?nonce=${encodeURIComponent(nonce)}&draft=${encoded}`;
}

export async function signOnDesktop(id: string) {
  const { drafts } = await signingApi.drafts();
  const draft = drafts.find((row) => row.request_id === id);
  const nonce = signingNonce();
  if (!nonce) throw new ApiError('Windows のパソコン版で署名してください。', 400);
  if (!draft) throw new ApiError('署名待ちの一覧にありません。更新して、ほかの署名待ちがあれば先に進めてください。', 400);
  markSigningReturn(setupStorage(), window.location.hash, new Date());
  window.location.assign(desktopSignUrl(window.location.origin, nonce, draft));
}

export function takeSigningHash(loc: Pick<Location, 'hash' | 'pathname' | 'search'>, history: Pick<History, 'state' | 'replaceState'>) {
  const { hash } = loc;
  if (!/^#xb-(signed|signer-offer)=/.test(hash)) return null;
  // 先に住所と履歴から消して、再読み込みで二重に送らない。
  history.replaceState(history.state, '', loc.pathname + loc.search);
  return hash;
}

export async function submitSigningHash(hash: string, api: Pick<typeof signingApi, 'offer' | 'sign'> = signingApi): Promise<string> {
  const invalid = new ApiError('パソコン版から届いた内容を読み取れませんでした。', 400);
  const match = /^#xb-(signed|signer-offer)=([A-Za-z0-9_-]+)$/.exec(hash);
  if (!match) throw invalid;
  let data: unknown;
  try {
    const bytes = atob(match[2]!.replace(/-/g, '+').replace(/_/g, '/'));
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes, (c) => c.charCodeAt(0))));
  } catch { throw invalid; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw invalid;
  if (match[1] === 'signer-offer') {
    const { offer } = await api.offer(data);
    return `署名の見本が届きました。端末の指紋は ${offer.fingerprint} です。`;
  }
  const { request_id, ...signed } = data as Record<string, unknown>;
  if (!isSessionId(request_id)) throw invalid;
  const { fingerprint } = await api.sign(request_id, signed);
  return `署名を受け取りました。端末の指紋は ${fingerprint} です。`;
}
