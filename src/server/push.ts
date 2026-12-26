import { requestEventKindLabels } from '../shared/claude-requests';
import {
  pushBodyMax, pushGiveUpMinutes, pushRateLimitMinSeconds, pushRetryMinutes, pushTickSeconds, pushTitleMax, type PushData,
} from '../shared/push';
import { staleEventText } from './claude-service';
import { isObject } from './goal-validation';
import { reminderNo } from './push-schedule';
import type { DeliveryResult, PushClaim, PushError, Stores } from './stores/types';

type Config = { projectId: string; clientEmail: string; privateKey: string };
export interface PushOptions {
  stores: Stores;
  now: string;
  config: Config | null;
  fetch: typeof fetch;
}
const oauthUrl = 'https://oauth2.googleapis.com/token';
const encoder = new TextEncoder();
const pem = /^-----BEGIN PRIVATE KEY-----\s+([A-Za-z0-9+/=\s]+)-----END PRIVATE KEY-----\s*$/;
function decodeKey(key: string) {
  const encoded = pem.exec(key)?.[1];
  if (!encoded) throw new Error('Invalid key format');
  return Uint8Array.from(atob(encoded.replace(/\s/g, '')), (c) => c.charCodeAt(0));
}

export function fcmConfig(env?: { FCM_SERVICE_ACCOUNT_JSON?: string }): Config | null {
  if (!env?.FCM_SERVICE_ACCOUNT_JSON) return null;
  try {
    const raw: unknown = JSON.parse(env.FCM_SERVICE_ACCOUNT_JSON);
    if (!isObject(raw)) return null;
    const { project_id: projectId, client_email: clientEmail, private_key: privateKey } = raw;
    if (typeof projectId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(projectId)
      || typeof clientEmail !== 'string' || !/^[^@\s]+@[^@\s]+$/.test(clientEmail)
      || typeof privateKey !== 'string' || decodeKey(privateKey)[0] !== 0x30) return null;
    return { projectId, clientEmail, privateKey };
  } catch { return null; }
}

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
async function assertion(config: Config, iat: number) {
  const encode = (value: object) => base64url(encoder.encode(JSON.stringify(value)));
  const unsigned = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({
    iss: config.clientEmail, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: oauthUrl, iat, exp: iat + 3600,
  });
  const key = await crypto.subtle.importKey('pkcs8', decodeKey(config.privateKey),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(unsigned));
  return unsigned + '.' + base64url(new Uint8Array(signature));
}

// 応答を読み終わるまでを 10 秒に収める。通信先の本文・例外は呼び出し元に渡さない。
type Failure = { error: PushError; retryMs?: number };
async function timed<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T | Failure> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<Failure>((resolve) => {
      timer = setTimeout(() => { resolve({ error: 'timeout' }); controller.abort(); }, 10000);
    });
    return await Promise.race([timeout, work(controller.signal)]);
  } catch { return { error: 'network' }; }
  finally { if (timer !== undefined) clearTimeout(timer); }
}

type Access = { token: string; expires: number };
const cache = new WeakMap<typeof fetch, { config: Config; access: Access }>();
async function accessToken(config: Config, send: typeof fetch, now: number): Promise<Access | Failure> {
  const cached = cache.get(send);
  if (cached && cached.config.projectId === config.projectId && cached.config.clientEmail === config.clientEmail
    && cached.config.privateKey === config.privateKey && cached.access.expires > now + 300000) return cached.access;
  let jwt: string;
  try { jwt = await assertion(config, Math.floor(now / 1000)); }
  catch { return { error: 'no_config' }; }
  const result = await timed<Access | Failure>(async (signal) => {
    const response = await send(oauthUrl, { method: 'POST', redirect: 'manual', signal,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }).toString() });
    if (!response.ok) return { error: 'oauth' };
    const value: unknown = await response.json();
    if (!isObject(value) || typeof value.access_token !== 'string' || !value.access_token) return { error: 'oauth' };
    const seconds = typeof value.expires_in === 'number' ? Math.min(value.expires_in, 3600) : 3600;
    return { token: value.access_token, expires: now + seconds * 1000 };
  });
  if ('token' in result) cache.set(send, { config, access: result });
  return result;
}

function retryAfter(value: string | null, now: number) {
  const ms = value && /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value ?? '') - now;
  return Number.isFinite(ms) && ms > 0 ? ms : pushRateLimitMinSeconds * 1000;
}
function unregistered(value: unknown) {
  if (!isObject(value) || !isObject(value.error)) return false;
  const { status, errorCode, details } = value.error;
  return status === 'UNREGISTERED' || errorCode === 'UNREGISTERED'
    || (Array.isArray(details) && details.some((d) => isObject(d) && d.errorCode === 'UNREGISTERED'));
}
// https://firebase.google.com/docs/cloud-messaging/error-codes
function sendMessage(options: PushOptions, access: Access, token: string, data: PushData) {
  const url = `https://fcm.googleapis.com/v1/projects/${options.config!.projectId}/messages:send`;
  return timed<Failure | null>(async (signal) => {
    const send = options.fetch;
    const response = await send(url, { method: 'POST', redirect: 'manual', signal,
      headers: { Authorization: `Bearer ${access.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { token, data, android: { priority: 'HIGH', ttl: '86400s', collapse_key: data.tag } } }) });
    if (response.status === 200) return null;
    if (response.status === 401 && cache.get(options.fetch)?.access === access) cache.delete(options.fetch);
    if (response.status === 404 || unregistered(await response.json().catch(() => null))) return { error: 'unregistered' };
    const error: PushError = `http_${response.status}`;
    return response.status === 429 ? { error, retryMs: retryAfter(response.headers.get('Retry-After'), Date.parse(options.now)) } : { error };
  });
}

export function pushData(row: PushClaim): PushData {
  const reminder = row.purpose === 'reminder';
  const label = reminder ? 'まだ返事待ち' : requestEventKindLabels[row.kind];
  return { type: reminder ? 'reminder' : 'request_event', seq: String(row.seq), request_id: row.request_id, goal_id: row.goal_id,
    // D1 の LEFT JOIN ではゴールが見つからないと題が null になるので、通知の題と本文が空にならないようにする。
    team_id: row.team_id ?? '', kind: row.kind, title: [...`${label}: ${row.goal_title || 'ゴール'}`].slice(0, pushTitleMax).join(''),
    body: [...(row.summary?.trim() ? row.summary : '開いて確かめてください。')].slice(0, pushBodyMax).join(''), tag: 'request-' + row.request_id };
}

type SendResult = { sent: number; failed: number; reason?: PushError | 'no_device'; retryMs?: number };
// 同じ見回りの中だけ取得中の Promise を共有する。別のリクエストとは取得済みの値だけを共有する。
function sender(options: PushOptions) {
  const { config, now, stores: { pushes } } = options;
  let auth: Promise<Access | Failure> | undefined;
  return async (userId: string, data: PushData, createdBy?: string): Promise<SendResult> => {
    const devices = await pushes.destinations(userId, createdBy);
    if (!devices.length) return { sent: 0, failed: 0, reason: 'no_device' as const };
    const access = config ? await (auth ??= accessToken(config, options.fetch, Date.parse(now))) : { error: 'no_config' as const };
    if ('error' in access) return { sent: 0, failed: devices.length, reason: access.error };
    // 鍵を取得している間のログアウト・持ち主の交代を反映する。
    const current = await pushes.destinations(userId, createdBy);
    if (!current.length) return { sent: 0, failed: 0, reason: 'no_device' as const };
    const results = await Promise.all(current.map(async (device) => {
      const result = await sendMessage(options, access, device.token, data);
      // 端末の記録だけが失敗しても、受け付け済みの通知を送り直さない。
      if (!result) await safely(() => pushes.touchDevice(device.id, now), undefined);
      else if (result.error === 'unregistered') await safely(() => pushes.disableDevice(device.id, 'unregistered', now), undefined);
      return result;
    }));
    const failures = results.filter((f): f is Failure => f !== null);
    const sent = results.length - failures.length;
    if (sent) return { sent, failed: failures.length };
    const failure = failures.find((f) => f.error === 'http_400')
      ?? failures.sort((a, b) => (b.retryMs ?? 0) - (a.retryMs ?? 0)).find((f) => f.error !== 'unregistered')
      ?? failures[0]!;
    return { sent, failed: failures.length, reason: failure.error, retryMs: failure.retryMs };
  };
}

export async function testPush(options: PushOptions, userId: string) {
  const { sent, failed, reason } = await sender(options)(userId, {
    type: 'test', seq: '', request_id: '', goal_id: '', team_id: '', kind: '', title: '通知のテスト', body: '通知を受け取れました。', tag: 'test',
  });
  return { sent, failed, reason };
}

async function deliver(row: PushClaim, send: ReturnType<typeof sender>, now: string): Promise<DeliveryResult> {
  const base = { attempts: row.attempts, now };
  if (row.purpose === 'event' && row.kind === 'signing' && row.request_status !== 'signing') return { ...base, status: 'skipped' };
  if (!row.visible || (row.purpose === 'event' ? !!row.seen_at : row.request_status !== 'waiting'
    || reminderNo(row.created_at, row.seen_at, now) !== row.reminder_no)) return { ...base, status: 'skipped' };
  // 日ごとのリマインドには、その回を作ってからの 24 時間を使う。
  const deadline = Date.parse(row.purpose === 'event' ? row.created_at : row.queued_at) + pushGiveUpMinutes * 60000;
  const time = Date.parse(now);
  if (time >= deadline) return { ...base, status: 'failed', error: 'expired' };
  const result = await send(row.user_id, pushData(row), row.created_at);
  if (result.sent) return { ...base, status: 'sent' };
  const error = result.reason;
  if (!error || error === 'no_device') return { ...base, status: 'skipped' };
  if (error === 'unregistered') return { ...base, status: 'skipped', error };
  if (error === 'http_400') return { ...base, status: 'failed', error };
  const backoff = pushRetryMinutes[Math.min(row.attempts, pushRetryMinutes.length) - 1]! * 60000;
  const delay = Math.max(backoff, result.retryMs ?? 0);
  return { ...base, status: 'pending', error, nextAttemptAt: new Date(Math.min(deadline, time + delay)).toISOString() };
}

export const pushFailure = () => console.error('スマホ通知の処理に失敗しました。');
async function safely<T>(run: () => Promise<T>, fallback: T): Promise<T> {
  try { return await run(); } catch { pushFailure(); return fallback; }
}

export async function deliverDue(options: PushOptions, limit = 5) {
  const { stores: { pushes }, now } = options;
  const counts = { sent: 0, failed: 0, skipped: 0, pending: 0 };
  const send = sender(options);
  const rows = await safely(() => pushes.claimDue(now, limit), []);
  await Promise.all(rows.map((row) => safely(async () => {
    const result = await deliver(row, send, now);
    await pushes.finishDelivery(row.id, result);
    counts[result.status]++;
  }, undefined)));
  return counts;
}

export async function pushTick(options: PushOptions, immediate = false) {
  const { stores, now } = options;
  const { pushes } = stores;
  if (!immediate && !await safely(() => pushes.tickLease(now, pushTickSeconds), false)) return { status: 'busy' as const };
  let stale = 0;
  if (!immediate) {
    for (const user of await safely(() => pushes.usersWithDevices(), [])) {
      stale += await safely(() => stores.requestEvents.notifyStale(user, now, staleEventText), 0);
    }
  }
  const events = await safely(() => pushes.sweepEvents(now), 0);
  const reminders = immediate ? 0 : await safely(() => pushes.scheduleReminders(now), 0);
  return { status: 'ok' as const, stale, events, reminders, ...await deliverDue(options) };
}
