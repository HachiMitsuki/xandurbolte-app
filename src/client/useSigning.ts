import { useEffect, useState } from 'react';
import type { RequestVia } from '../shared/claude-requests';
import { androidSigning } from './android-push';
import { signingNonce } from './desktop-signing';
import { isPageHidden } from './polling';

// 名前の後ろに付ける口の印。鍵の名前は自由（「本人」とも付けられる）なので、AI の鍵から来た物は名前とは別に印を付ける。
export const viaNote = (via: RequestVia | 'unknown' | null) => via === 'ai' ? '・AI の鍵' : via === 'auto' ? '・自動' : '';

export function useSigning() {
  const [canSign, setCanSign] = useState(() => signingNonce() !== null);
  // Android 版の署名の様子（署名に対応していない版・ほかの環境は null）。登録の画面から戻ったときに読み直す。
  const [phoneSign, setPhoneSign] = useState(() => androidSigning()?.signingState() ?? null);
  useEffect(() => {
    const sync = () => {
      setCanSign(signingNonce() !== null);
      if (!isPageHidden()) setPhoneSign(androidSigning()?.signingState() ?? null);
    };
    window.addEventListener('xandurbolte-desktop', sync);
    document.addEventListener('visibilitychange', sync);
    sync();
    return () => {
      window.removeEventListener('xandurbolte-desktop', sync);
      document.removeEventListener('visibilitychange', sync);
    };
  }, []);
  return { canSign, phoneSign };
}
