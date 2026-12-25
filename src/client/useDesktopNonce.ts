import { useEffect, useState } from 'react';
import { desktopNonce } from './desktop-connect';

/** パソコン版（新しい版）の中だけ、合言葉が返る。差し込みは読み込みのあとなので出来事を聞く。 */
export function useDesktopNonce(): string | null {
  const [nonce, setNonce] = useState<string | null>(() => desktopNonce());
  useEffect(() => {
    const sync = () => setNonce(desktopNonce());
    window.addEventListener('xandurbolte-desktop', sync); sync();
    return () => window.removeEventListener('xandurbolte-desktop', sync);
  }, []);
  return nonce;
}
