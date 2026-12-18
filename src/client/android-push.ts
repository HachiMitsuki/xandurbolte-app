import { androidBridgeName, type AndroidPushBridge, type PushOpenTarget } from '../shared/push';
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
