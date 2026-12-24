import { useEffect, useRef, useState } from 'react';
import { initialTheme, watchTheme } from './theme';

declare global {
  interface Window {
    turnstile?: {
      render(element: HTMLElement, options: {
        sitekey: string; action: 'signup'; language: 'ja'; size: 'flexible'; theme: 'auto' | 'light' | 'dark';
        callback(token: string): void;
        'expired-callback'(): void;
        'error-callback'(): void;
        'timeout-callback'(): void;
      }): string;
      reset(id: string): void;
      remove(id: string): void;
    };
  }
}

let loading: Promise<NonNullable<Window['turnstile']>> | undefined;

function loadTurnstile() {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  // 登録画面を開き直しても、読み込み中のスクリプトを共有する。
  return loading ??= new Promise<NonNullable<Window['turnstile']>>((resolve, reject) => {
    const script = document.createElement('script');
    const fail = () => {
      script.remove();
      loading = undefined;
      reject(new Error('Turnstile'));
    };
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.onload = () => window.turnstile ? resolve(window.turnstile) : fail();
    script.onerror = fail;
    document.head.appendChild(script);
  });
}

export function TurnstileBox({ siteKey, onToken, resetCount }: {
  siteKey: string; onToken: (token: string) => void; resetCount: number;
}) {
  const box = useRef<HTMLDivElement>(null);
  const widget = useRef<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [{ pref }, setTheme] = useState(initialTheme);
  useEffect(() => watchTheme(window, setTheme), []);

  useEffect(() => {
    let active = true;
    const update = (token: string) => { if (active) onToken(token); };
    const clear = () => update('');
    void loadTurnstile().then((api) => {
      if (!active || !box.current) return;
      widget.current = api.render(box.current, {
        sitekey: siteKey, action: 'signup', language: 'ja', size: 'flexible', theme: pref === 'system' ? 'auto' : pref,
        callback: update, 'expired-callback': clear, 'error-callback': clear, 'timeout-callback': clear,
      });
    }).catch(() => { if (active) setFailed(true); });
    return () => {
      active = false;
      onToken('');
      if (widget.current !== null) window.turnstile?.remove(widget.current);
      widget.current = null;
    };
  }, [siteKey, onToken, attempt, pref]);

  useEffect(() => {
    if (widget.current !== null) window.turnstile?.reset(widget.current);
  }, [resetCount]);

  return <>
    <div ref={box} />
    {failed && <div role="alert">
      <p className="error-message">人間かどうかの確かめを読み込めませんでした。通信か、広告を止める機能を確かめて、もう一度お試しください。</p>
      <button type="button" onClick={() => { setFailed(false); setAttempt((n) => n + 1); }}>やり直す</button>
    </div>}
  </>;
}
