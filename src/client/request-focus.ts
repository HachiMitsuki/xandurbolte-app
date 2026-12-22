import { isPushId } from './android-push';

const key = 'xandurbolte.request-focus';
const listeners = new Set<() => void>();
let replyTarget: string | null = null;
export const wantsReply = (id: string) => replyTarget === id;
let pending: string | null | undefined;

export function requestFocus(): string | null {
  if (pending !== undefined) return pending;
  try {
    const saved = sessionStorage.getItem(key);
    return isPushId(saved) ? saved : null;
  } catch { return null; }
}

export function setRequestFocus(id: string | null, reply = false) {
  replyTarget = reply ? id : null;
  pending = id;
  try {
    if (id) sessionStorage.setItem(key, id);
    else sessionStorage.removeItem(key);
  } catch { /* 保存できないときは、この画面の中だけで覚える。 */ }
  listeners.forEach((notify) => notify());
}

export function subscribeRequestFocus(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}
