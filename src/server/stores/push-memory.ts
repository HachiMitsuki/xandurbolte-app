import { MemoryAccount, removeOwned } from './account-memory';
import { pushSendingLeaseSeconds, type PushDeliveryStatus, type PushDevice, type PushInboxEvent } from '../../shared/push';
import { isVouchable, vouchWaitMinutes, type ClaudeRequest } from '../../shared/claude-requests';
import { reminderNo } from '../push-schedule';
import { addMinutes } from './claude-d1';
import type { MemoryRequestEvent } from './claude-memory';
import { memoryGoalAccessible, type MemoryGoalState } from './goals-memory';
import type { MachineRecord, PushClaim, PushStore } from './types';

type Device = PushDevice & { user_id: string; token: string };
type Outbox = Pick<PushClaim, 'id' | 'purpose' | 'reminder_no' | 'attempts' | 'queued_at'> & {
  event: MemoryRequestEvent;
  status: PushDeliveryStatus;
  next: string;
  lease: string | null;
  last_error: string | null;
  sent_at: string | null;
};
function publicDevice({ user_id: _user, token: _token, ...device }: Device) { return device; }

export function createMemoryPushStore(state: MemoryGoalState, events: MemoryRequestEvent[],
  requests: Map<string, ClaudeRequest>, machines: Map<string, MachineRecord>, account = new MemoryAccount()): PushStore {
  const devices = new Map<string, Device>();
  const rows: Outbox[] = [];
  account.cleanup.push(({ id }) => {
    removeOwned(devices, id);
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.event.user_id === id) rows.splice(i, 1);
  });
  let cursor = 0, until = '1970-01-01T00:00:00.000Z';
  const active = (user: string, at?: string) => [...devices.values()].filter((d) =>
    d.user_id === user && !d.disabled_at && (!at || d.created_at <= at));
  const latest = (event: MemoryRequestEvent) => !events.some((e) =>
    e.request_id === event.request_id && e.kind === 'waiting' && e.seq > event.seq);
  const details = (e: MemoryRequestEvent): PushInboxEvent => {
    const goal = state.goals.get(e.goal_id);
    return { seq: e.seq, request_id: e.request_id, goal_id: e.goal_id, goal_title: goal?.title ?? '', team_id: goal?.team_id ?? null,
      machine_name: machines.get(e.machine_id)?.name ?? '', kind: e.kind, summary: e.summary, created_at: e.created_at,
      request_status: requests.get(e.request_id)?.status ?? null };
  };
  const enqueue = (event: MemoryRequestEvent, reminder_no: number, now: string, next = now) => {
    if (rows.some((row) => row.event === event && row.reminder_no === reminder_no)) return;
    rows.push({ id: rows.length + 1, event, purpose: reminder_no ? 'reminder' : 'event', reminder_no, attempts: 0,
      queued_at: now, next, lease: null, status: 'pending', last_error: null, sent_at: null });
  };
  return {
    async registerDevice(userId, platform, token, now) {
      const old = devices.get(token);
      if (old && old.user_id !== userId && old.disabled_at === null) return null;
      const device: Device = old?.user_id === userId && !old.disabled_at ? old : {
        id: crypto.randomUUID(), user_id: userId, platform, token, created_at: now, updated_at: now,
        disabled_at: null, disabled_reason: null, last_sent_at: null,
      };
      device.updated_at = now;
      devices.set(token, device);
      return publicDevice(device);
    },
    async removeDevice(userId, token, now) {
      const d = devices.get(token);
      if (d?.user_id === userId) await this.disableDevice(d.id, 'removed', now);
    },
    async listDevices(userId) {
      return [...devices.values()].filter((d) => d.user_id === userId)
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id)).map(publicDevice);
    },
    async destinations(userId, createdBy) {
      return active(userId, createdBy).map(({ id, token }) => ({ id, token }));
    },
    async sweepEvents(now) {
      const before = rows.length;
      for (const e of events) {
        if (e.seq <= cursor) continue;
        if (!e.seen_at && active(e.user_id, e.created_at).length) {
          const r = requests.get(e.request_id);
          const wait = e.kind === 'signing' && r && isVouchable(r) && state.goals.get(r.goal_id)?.team_id === null
            && machines.get(r.machine_id)?.vouch === 1;
          enqueue(e, 0, now, wait ? addMinutes(now, vouchWaitMinutes) : now);
        }
        cursor = e.seq;
      }
      return rows.length - before;
    },
    async scheduleReminders(now) {
      const before = rows.length;
      for (const e of events) {
        if (e.kind !== 'waiting' || requests.get(e.request_id)?.status !== 'waiting' || !latest(e) || !active(e.user_id, e.created_at).length) continue;
        const no = reminderNo(e.created_at, e.seen_at, now);
        if (no !== null) enqueue(e, no, now);
      }
      return rows.length - before;
    },
    async claimDue(now, limit) {
      // 選んでから印を付けるまで await を挟まない。
      return rows.filter((r) => (r.status === 'pending' && r.next <= now) || (r.status === 'sending' && r.lease! < now))
        .sort((a, b) => a.next.localeCompare(b.next) || a.id - b.id).slice(0, limit).map((r) => {
          r.status = 'sending';
          r.lease = addMinutes(now, pushSendingLeaseSeconds / 60);
          const e = r.event;
          return { ...details(e), id: r.id, user_id: e.user_id, purpose: r.purpose, reminder_no: r.reminder_no,
            attempts: ++r.attempts, queued_at: r.queued_at, seen_at: e.seen_at,
            visible: memoryGoalAccessible(state, e.user_id, e.goal_id) && (r.purpose === 'event' || latest(e)) };
        });
    },
    async finishDelivery(id, result) {
      const row = rows[id - 1];
      if (!row || row.status !== 'sending' || row.attempts !== result.attempts) return;
      row.status = result.status;
      row.next = result.nextAttemptAt ?? result.now;
      row.lease = null;
      row.last_error = result.error ?? null;
      row.sent_at = result.status === 'sent' ? result.now : null;
    },
    async touchDevice(id, now) {
      const d = [...devices.values()].find((device) => device.id === id);
      if (d && !d.disabled_at) d.last_sent_at = now;
    },
    async disableDevice(id, reason, now) {
      const d = [...devices.values()].find((device) => device.id === id);
      if (d && !d.disabled_at) Object.assign(d, { disabled_at: now, disabled_reason: reason, updated_at: now });
    },
    async markSeen(userId, { seqs, requestId }, now) {
      const picked = events.filter((e) => e.user_id === userId && !e.seen_at && (seqs?.includes(e.seq) || requestId === e.request_id));
      for (const e of picked) e.seen_at = now;
      return picked.length;
    },
    async listUnseen(userId, limit) {
      const selected = events.filter((e) => e.user_id === userId && !e.seen_at && memoryGoalAccessible(state, userId, e.goal_id)).reverse();
      return { events: selected.slice(0, limit).map(details), more: selected.length > limit };
    },
    async tickLease(now, seconds) {
      if (until >= now) return false;
      until = addMinutes(now, seconds / 60);
      return true;
    },
    async status(userId, now) {
      const mine = rows.filter((r) => r.event.user_id === userId);
      const since = addMinutes(now, -1440);
      return { devices: await this.listDevices(userId), failed_24h: mine.filter((r) => r.status === 'failed' && r.next >= since).length,
        pending: mine.filter((r) => r.status === 'pending' || r.status === 'sending').length };
    },
    async usersWithDevices() {
      return [...new Set([...devices.values()].filter((d) => !d.disabled_at).map((d) => d.user_id))];
    },
    async eventPushStatus(userId, seqs) {
      return new Map(rows.filter((r) => r.event.user_id === userId && r.purpose === 'event' && seqs.includes(r.event.seq))
        .map((r) => [r.event.seq, r.status]));
    },
  };
}
