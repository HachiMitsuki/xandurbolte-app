import { androidBridgeName, type AndroidPushBridge, type AndroidSigningBridge, type PushOpenTarget } from '../shared/push';
import { todoHash } from './team-view';

function safely<T>(read: () => T, fallback: T): T {
  try { return read(); } catch { return fallback; }
}

export function androidBridge(): AndroidPushBridge | null {
  return safely(() => {
    const bridge = (window as Window & { [androidBridgeName]?: AndroidPushBridge })[androidBridgeName];
    if (!bridge || typeof bridge.pushToken !== 'function' || typeof bridge.pushConfigured !== 'function'
      || typeof bridge.notificationsEnabled !== 'function' || typeof bridge.requestNotificationPermission !== 'function'
      || typeof bridge.openNotificationSettings !== 'function' || typeof bridge.takeOpenTarget !== 'function') return null;
    return {
      pushToken: () => safely(() => bridge.pushToken(), ''),
      pushConfigured: () => safely(() => bridge.pushConfigured(), false),
      notificationsEnabled: () => safely(() => bridge.notificationsEnabled(), false),
      requestNotificationPermission: () => safely(() => bridge.requestNotificationPermission(), undefined),
      openNotificationSettings: () => safely(() => bridge.openNotificationSettings(), undefined),
      takeOpenTarget: () => safely(() => bridge.takeOpenTarget(), ''),
    };
  }, null);
}

// 署名の窓口は署名に対応した Android 版にだけある（通知の窓口とは別に確かめる）。
export function androidSigning(): AndroidSigningBridge | null {
  return safely(() => {
    const bridge = (window as Window & { [androidBridgeName]?: Partial<AndroidSigningBridge> })[androidBridgeName];
    if (!bridge || typeof bridge.signingState !== 'function' || typeof bridge.openSign !== 'function'
      || typeof bridge.openSigner !== 'function') return null;
    const methods = bridge as AndroidSigningBridge;
    return {
      signingState: () => safely(() => {
        const state: unknown = methods.signingState();
        return state === 'ready' || state === 'nokey' ? state : 'unavailable';
      }, 'unavailable'),
      openSign: (requestId: string) => { if (isPushId(requestId)) safely(() => methods.openSign(requestId), undefined); },
      openSigner: () => safely(() => methods.openSigner(), undefined),
    };
  }, null);
}

export const isPushId = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id);

export function parseOpenTarget(text: string): PushOpenTarget | null {
  try {
    const { goal_id, request_id, team_id, seq } = JSON.parse(text);
    if (!isPushId(goal_id) || !isPushId(request_id) || (team_id !== '' && !isPushId(team_id))
      || typeof seq !== 'string' || !/^\d{0,15}$/.test(seq)) return null;
    return { goal_id, request_id, team_id, seq };
  } catch { return null; }
}

export const targetHash = (target: PushOpenTarget) => todoHash(target);
