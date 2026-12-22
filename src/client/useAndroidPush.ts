import { useEffect } from 'react';
import { androidOpenEvent, androidTokenEvent, type PushOpenTarget } from '../shared/push';
import { androidBridge, parseOpenTarget, targetHash } from './android-push';
import { pushApi } from './api';
import { isPageHidden } from './polling';
import { setRequestFocus } from './request-focus';

export function openRequest(target: PushOpenTarget, reply = false) {
  setRequestFocus(target.request_id, reply);
  window.location.hash = targetHash(target);
}

export function useAndroidPush(userId?: string) {
  useEffect(() => {
    if (!userId) return;
    const bridge = androidBridge();
    if (!bridge) return;
    const register = () => {
      const token = bridge.pushToken();
      if (token) void pushApi.registerDevice(token).catch(() => {});
    };
    const open = () => {
      const target = parseOpenTarget(bridge.takeOpenTarget());
      if (!target) return;
      openRequest(target);
      if (target.seq) void pushApi.seen({ seqs: [Number(target.seq)] })
        .then(() => window.dispatchEvent(new Event('notice-inbox-changed'))).catch(() => {});
    };
    const resume = () => { if (!isPageHidden()) open(); };
    window.addEventListener(androidTokenEvent, register);
    window.addEventListener(androidOpenEvent, open);
    document.addEventListener('visibilitychange', resume);
    register();
    open();
    return () => {
      window.removeEventListener(androidTokenEvent, register);
      window.removeEventListener(androidOpenEvent, open);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [userId]);
}

export async function removeAndroidDevice() {
  const token = androidBridge()?.pushToken();
  if (token) await pushApi.removeDevice(token).catch(() => {});
}
