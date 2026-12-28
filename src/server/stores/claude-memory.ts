import { MemoryAccount, removeOwned } from './account-memory';
import { boardItem } from '../request-board';
import { legacyRequestModel, offerCutoff, signingDraft } from './signing';
import type { SignerOffer } from '../../shared/request-signing';
import { anyMachineLabel, boardLimit, boardStatuses, freeMachineWindowMinutes, isLegacyReply, isVouchable, overviewRequestsMax, requestLeaseMinutes, signingVia, type ClaudeRequest, type RequestEvent } from '../../shared/claude-requests';
import type { GoalComment } from '../../shared/goals';
import type { ApiKeyRecord, MachineConnectCodeRecord, MachineRecord, Stores, UserRecord } from './types';
import { memoryGoalAccessible, type MemoryGoalState } from './goals-memory';
import { requestEventPage } from './request-events';
import { addMinutes, finishEventKind, heartbeatIdsMax } from './claude-d1';
import { createMemoryPushStore } from './push-memory';

export type MemoryRequestEvent = Omit<RequestEvent, 'goal_title' | 'machine_name' | 'push'> & { user_id: string; machine_id: string };

export function publicMachine({ user_id: _user, key_hash: _hash, created_by_key_id: _keyId, guard_key: _guard, guard_at: _at, ...machine }: MachineRecord) { return machine; }

/** 依頼の対象は、頼んだ本人の個人のゴールか、本人がメンバーのグループのゴール（D1版と同じ決まり）。 */
export function createMemoryClaudeStores(goals: Pick<Stores, 'goalComments'>, state: MemoryGoalState, users: Map<string, UserRecord>,
  keys: Map<string, ApiKeyRecord>, machines: Map<string, MachineRecord>, account = new MemoryAccount()): Pick<Stores, 'signing' | 'machines' | 'machineConnectCodes' | 'claudeRequests' | 'requestEvents' | 'pushes'> {
  const required = (userId: string) => users.get(userId)?.signing_required === 1;
  const offers = new Map<string, SignerOffer[]>();
  const { requests } = account;
  const events: MemoryRequestEvent[] = [];
  const pushes = createMemoryPushStore(state, events, requests, machines, account);
  let lastEventSeq = 0;
  type CodeState = MachineConnectCodeRecord & { used_at: string | null; machine_id: string | null; announced_at: string | null; revoked_at: string | null; test_request_id: string | null };
  const codes = new Map<string, CodeState>();
  account.cleanup.push(({ id, goals }) => {
    offers.delete(id);
    removeOwned(codes, id);
    for (const code of codes.values()) if (code.goal_id && goals.has(code.goal_id)) code.goal_id = null;
    for (const [key, row] of requests) if (row.user_id === id || goals.has(row.goal_id)) requests.delete(key);
    for (let i = events.length - 1; i >= 0; i--) if (events[i]!.user_id === id) events.splice(i, 1);
  });
  const copy = <T>(value: T | undefined): T | null => value ? { ...value } : null;
  const available = (userId: string, id: string) => {
    const machine = machines.get(id);
    return machine?.user_id === userId && machine.revoked_at === null && machine.paused === 0;
  };
  const countCreatedSince = (userId: string, since: string) =>
    [...requests.values()].filter((r) => r.user_id === userId && r.created_at > since && r.requested_via !== 'auto').length;
  // write は作る・返事・受け取る。グループのゴールなら書ける人以上だけ。
  const visible = (userId: string, id: string, write = false) => {
    const request = requests.get(id);
    return request?.user_id === userId && memoryGoalAccessible(state, userId, request.goal_id, write) ? request : null;
  };
  // 個人のゴールの AI の印は goalComments が付ける。グループのゴールは AI の印だけを付ける（D1版と同じ）。
  const saveComment = async (comment: GoalComment) => {
    await goals.goalComments.create(comment);
    const goal = state.goals.get(comment.goal_id);
    if (goal && goal.team_id !== null && comment.ai_name !== null) Object.assign(goal, { last_ai_at: comment.created_at, last_ai_name: comment.ai_name });
  };
  const signingEvent = (r: ClaudeRequest) => {
    if (r.status !== 'signing') return;
    events.push({ seq: ++lastEventSeq, user_id: r.user_id, request_id: r.id, goal_id: r.goal_id, machine_id: r.machine_id,
      kind: 'signing', summary: '署名待ち: ' + state.goals.get(r.goal_id)!.title, created_at: r.updated_at, seen_at: null, read_at: null });
  };
  return {
    pushes,
    signing: {
      async required(userId) { return required(userId); },
      async setRequired(userId, value) {
        const user = users.get(userId);
        if (user) user.signing_required = value ? 1 : 0;
      },
      async addOffer(userId, offer) {
        offers.set(userId, [{ ...offer }, ...(offers.get(userId) ?? [])]
          .sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 10));
      },
      async offers(userId, now) {
        const cutoff = offerCutoff(now);
        const live = (offers.get(userId) ?? []).filter((o) => o.created_at > cutoff);
        offers.set(userId, live);
        return live.map((o) => ({ ...o }));
      },
      async deleteOffer(userId, id) {
        const mine = offers.get(userId) ?? [];
        const index = mine.findIndex((o) => o.id === id);
        if (index === -1) return false;
        mine.splice(index, 1);
        return true;
      },
      async drafts(userId) {
        return [...requests.values()].reverse().filter((r) => r.status === 'signing' && visible(userId, r.id, true))
          .sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 50).map((r) => {
            const goal = state.goals.get(r.goal_id)!;
            const team = goal.team_id ? state.teams.get(goal.team_id) : null;
            return signingDraft(r, machines.get(r.machine_id)!.name, goal.title, team ? { id: team.id, name: team.name } : null);
          });
      },
      async accept(draft, signed, comment) {
        const r = visible(draft.user_id, draft.id, true);
        if (r?.status !== 'signing' || r.pending_text !== draft.pending_text || r.updated_at !== draft.updated_at) return false;
        const before = { ...r };
        const envelope = JSON.stringify(signed);
        // 署名の無い元の依頼への返事は、まとめて署名した 1 件を両方の欄に入れる（D1 と同じ）。
        if (isLegacyReply(r)) Object.assign(r, { signed_request: envelope, signed_reply: envelope, model: r.model ?? legacyRequestModel });
        else r[r.pending_text === null ? 'signed_request' : 'signed_reply'] = envelope;
        r.status = 'queued';
        r.updated_at = comment.created_at;
        try { await saveComment(comment); } catch (cause) { Object.assign(r, before); throw cause; }
        await pushes.markSeen(r.user_id, { requestId: r.id }, comment.created_at);
        return true;
      },
    },
    machineConnectCodes: {
      async issue(code, now) {
        for (const c of codes.values()) if (c.user_id === code.user_id && c.used_at === null && c.revoked_at === null && c.expires_at > now) c.revoked_at = now;
        if ([...codes.values()].some((c) => c.token_hash === code.token_hash)) throw new Error('Duplicate code');
        codes.set(code.id, { ...code, used_at: null, machine_id: null, announced_at: null, revoked_at: null, test_request_id: null });
      },
      async ownerEmail(tokenHash, now) {
        const code = [...codes.values()].find((c) => c.token_hash === tokenHash && !c.used_at && !c.revoked_at && c.expires_at > now);
        return code ? users.get(code.user_id)?.email ?? null : null;
      },
      // 確かめから追加まで await をはさまない（同時の引き換えでも 1 回だけ。D1 版の 1 回の batch と同じ）。
      async redeem(tokenHash, machine, now, limit = 0) {
        const code = [...codes.values()].find((c) => c.token_hash === tokenHash);
        if (!code || code.used_at !== null || code.revoked_at !== null || !(code.expires_at > now)) return 'invalid';
        if (limit > 0 && [...machines.values()].filter((m) => m.user_id === code.user_id && m.revoked_at === null).length >= limit) return 'limited';
        if ([...machines.values()].some((m) => m.user_id === code.user_id && m.name === machine.name)) return 'duplicate';
        if (machines.has(machine.id) || [...machines.values()].some((m) => m.key_hash === machine.key_hash)) throw new Error('Duplicate machine');
        machines.set(machine.id, { ...machine, user_id: code.user_id });
        code.used_at = now; code.machine_id = machine.id;
        return 'created';
      },
      async takeAnnouncement(machineId, now) {
        const code = [...codes.values()].find((c) => c.machine_id === machineId && c.goal_id !== null && c.announced_at === null);
        if (!code) return null;
        code.announced_at = now;
        return { goal_id: code.goal_id!, code_id: code.id };
      },
      async setTestRequest(codeId, requestId) { const code = codes.get(codeId); if (code) code.test_request_id = requestId; },
      async findByTestRequest(requestId) {
        const code = [...codes.values()].find((c) => c.test_request_id === requestId && c.goal_id !== null);
        return code ? { user_id: code.user_id, goal_id: code.goal_id! } : null;
      },
      async statusForGoal(userId, goalId, now) {
        const mine = [...codes.values()].filter((c) => c.user_id === userId && c.goal_id === goalId);
        const code = mine.filter((c) => c.used_at === null && c.revoked_at === null && c.expires_at > now)
          .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))[0];
        const used = mine.filter((c) => c.used_at !== null && c.machine_id !== null && machines.has(c.machine_id))
          .sort((a, b) => b.used_at!.localeCompare(a.used_at!) || b.id.localeCompare(a.id))[0];
        const machine = used ? machines.get(used.machine_id!)! : null;
        const live = used && machine && machine.revoked_at === null ? used : null;
        return { code_expires_at: code?.expires_at ?? null, code_id: live?.id ?? null, test_request_id: live?.test_request_id ?? null,
          machine: live && machine ? { id: machine.id, name: machine.name, last_seen_at: machine.last_seen_at, added_at: live.used_at!, paused: machine.paused } : null };
      },
    },
    machines: {
      async listActive(userId) { return [...machines.values()].filter((m) => m.user_id === userId && m.revoked_at === null)
        .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)).map(publicMachine); },
      async find(userId, id) { const m = machines.get(id); return m?.user_id === userId ? copy(m) : null; },
      async findActiveByHash(hash) {
        const machine = [...machines.values()].find((m) => m.key_hash === hash && m.revoked_at === null);
        if (machine?.created_by_key_id != null) {
          const key = keys.get(machine.created_by_key_id);
          if (!key || key.user_id !== machine.user_id || key.revoked_at !== null) return null;
        }
        return copy(machine);
      },
      async create(machine, limit = 0) {
        if (limit > 0 && [...machines.values()].filter((m) => m.user_id === machine.user_id && m.revoked_at === null).length >= limit) return false;
        if ([...machines.values()].some((m) => m.user_id === machine.user_id && m.name === machine.name)) return false;
        if (machines.has(machine.id) || [...machines.values()].some((m) => m.key_hash === machine.key_hash)) throw new Error('Duplicate machine');
        machines.set(machine.id, { ...machine }); return true;
      },
      async touch(id, now, load = null) {
        const m = machines.get(id); if (!m || m.revoked_at !== null) return;
        m.last_seen_at = now;
        m.box = load?.box ? 1 : 0;
        m.vouch = load?.vouch ? 1 : 0;
        if (load) Object.assign(m, { running_count: load.running, capacity: load.capacity });
      },
      async keepGuard(id, key, at) {
        const m = machines.get(id);
        if (m && m.revoked_at === null && !m.guard_key && (m.guard_at ?? '') < at) Object.assign(m, { guard_key: key, guard_at: at });
        return m?.guard_key ?? null;
      },
      async releaseGuard(id, key, at) { const m = machines.get(id); if (m?.guard_key === key && (m.guard_at ?? '') < at) Object.assign(m, { guard_key: null, guard_at: at }); },
      async hasGuard(userId) { return [...machines.values()].some((m) => m.user_id === userId && !!m.guard_key); },
      async pause(userId, id, paused) {
        const m = machines.get(id); if (!m || m.user_id !== userId || m.revoked_at !== null) return false;
        m.paused = paused; return true;
      },
      async revoke(userId, id, now) {
        const m = machines.get(id); if (!m || m.user_id !== userId || m.revoked_at !== null) return false;
        m.revoked_at = now;
        for (const key of keys.values()) {
          if (key.user_id === userId && key.machine_id === id && key.revoked_at === null) key.revoked_at = now;
        }
        return true;
      },
    },
    claudeRequests: {
      async listVisible(userId, goalId) {
        const rows = [...requests.values()].filter((r) => r.user_id === userId && memoryGoalAccessible(state, userId, r.goal_id)
          && (goalId === undefined || r.goal_id === goalId))
          .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
        return (goalId === undefined ? rows.slice(0, 20) : rows).map((r) => ({ ...r,
          machine_name: r.target === 'any' ? anyMachineLabel : machines.get(r.machine_id)!.name }));
      },
      async listBoard(userId) {
        const counts = { signing: 0, waiting: 0, running: 0, queued: 0 };
        const rows = [...requests.values()].reverse().filter((r) => r.user_id === userId && Object.hasOwn(counts, r.status)
          && memoryGoalAccessible(state, userId, r.goal_id, r.status === 'signing' || r.status === 'waiting'));
        const items = boardStatuses.flatMap((status) => {
          const group = rows.filter((r) => r.status === status);
          counts[status] = group.length;
          return group.sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, boardLimit).map((r) => {
            const goal = state.goals.get(r.goal_id)!;
            return boardItem({ ...r, goal_title: goal.title, team_id: goal.team_id, machine_name: machines.get(r.machine_id)!.name }, status);
          });
        });
        return { counts, requests: items };
      },
      async listOpen(userId) {
        return [...requests.values()].filter((r) => r.user_id === userId && (r.status === 'queued' || r.status === 'running')
          && memoryGoalAccessible(state, userId, r.goal_id))
          .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)).slice(0, overviewRequestsMax)
          .map((r) => ({ id: r.id, goal_id: r.goal_id, goal_title: state.goals.get(r.goal_id)!.title, machine_id: r.machine_id,
            machine_name: r.target === 'any' ? anyMachineLabel : machines.get(r.machine_id)!.name, target: r.target,
            status: r.status as 'queued' | 'running', model: r.model, effort: r.effort, is_reply: r.pending_text !== null,
            created_at: r.created_at, updated_at: r.updated_at, started_at: r.started_at, lease_until: r.lease_until }));
      },
      async listSigning(userId) {
        return [...requests.values()].filter((r) => r.status === 'signing' && visible(userId, r.id, true))
          .sort((a, b) => a.updated_at.localeCompare(b.updated_at) || a.id.localeCompare(b.id)).slice(0, overviewRequestsMax)
          .map((r) => ({ id: r.id, machine_name: r.target === 'any' ? anyMachineLabel : machines.get(r.machine_id)!.name,
            is_reply: r.pending_text !== null, via: signingVia(r.pending_text === null ? r.requested_via : r.pending_via), updated_at: r.updated_at,
            vouch: isVouchable(r) && state.goals.get(r.goal_id)?.team_id === null && machines.get(r.machine_id)?.vouch === 1 }));
      },
      async findVisible(userId, id) { return copy(visible(userId, id) ?? undefined); },
      async countCreatedSince(userId, since) { return countCreatedSince(userId, since); },
      async create(request, comment, quota) {
        if (quota && countCreatedSince(request.user_id, quota.since) >= quota.limit) return false;
        if (!memoryGoalAccessible(state, request.user_id, request.goal_id, true) || !available(request.user_id, request.machine_id)) return false;
        const r: ClaudeRequest = { ...request, status: request.box !== 1 && required(request.user_id) ? 'signing' : 'queued' };
        requests.set(request.id, r);
        try { await saveComment(comment); }
        catch (cause) { requests.delete(request.id); throw cause; }
        signingEvent(r);
        return true;
      },
      async reply(userId, id, text, by, comment) {
        const r = visible(userId, id, true);
        if (!r || !['waiting', 'done'].includes(r.status) || !available(userId, r.machine_id)) return false;
        const before = { ...r };
        // 署名の無い古い依頼への返事も署名待ちにする（D1 と同じ・docs §2）。返事を書いた人と口は依頼した人と別に残す。
        Object.assign(r, { pending_text: text, pending_by: by.name, pending_via: by.via, signed_reply: null,
          status: r.box !== 1 && required(userId) ? 'signing' : 'queued',
          lease_until: null, stale_notified_at: null, updated_at: comment.created_at, started_at: null, finished_at: null });
        try { await saveComment(comment); } catch (cause) { Object.assign(r, before); throw cause; }
        await pushes.markSeen(userId, { requestId: id }, comment.created_at);
        signingEvent(r);
        return true;
      },
      async close(userId, id, comment) {
        const r = visible(userId, id, true);
        if (!r || r.status !== 'waiting') return false;
        const before = { ...r };
        Object.assign(r, { status: 'done', updated_at: comment.created_at, finished_at: comment.created_at });
        try { await saveComment(comment); } catch (cause) { Object.assign(r, before); throw cause; }
        await pushes.markSeen(userId, { requestId: id }, comment.created_at);
        return true;
      },
      async cancel(userId, id, now) {
        const r = visible(userId, id);
        if (!r || (r.status !== 'queued' && r.status !== 'signing')) return false;
        if (r.status === 'signing' && r.pending_text !== null) {
          Object.assign(r, { status: 'waiting', updated_at: now, pending_text: null, pending_by: null, pending_via: null });
          return true;
        }
        Object.assign(r, { status: 'canceled', updated_at: now, finished_at: now }); return true;
      },
      async claim(machine, now, load = null) {
        if (!available(machine.user_id, machine.id)) return null;
        const freeSince = addMinutes(now, -freeMachineWindowMinutes);
        const otherFree = (box: 0 | 1) => [...machines.values()].some((o) => (box === 0 || o.box === 1) && o.user_id === machine.user_id && o.id !== machine.id && o.paused === 0
          && o.revoked_at === null && o.running_count === 0 && o.last_seen_at !== null && o.last_seen_at > freeSince);
        const takesAny = (box: 0 | 1) => (load?.running ?? 0) === 0 || !otherFree(box);
        const r = [...requests.values()].filter((r) => r.user_id === machine.user_id && r.status === 'queued' && (r.box === 0 || load?.box === true)
          && ((r.target === 'machine' && r.machine_id === machine.id) || (r.target === 'any' && takesAny(r.box)))
          && memoryGoalAccessible(state, machine.user_id, r.goal_id, true))
          .sort((a, b) => Number(b.target === 'machine') - Number(a.target === 'machine') || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))[0];
        if (!r) return null;
        Object.assign(r, { status: 'running', machine_id: machine.id, target: 'machine', started_at: now, updated_at: now, finished_at: null,
          lease_until: load ? addMinutes(now, requestLeaseMinutes) : null, stale_notified_at: null });
        const m = machines.get(machine.id)!;
        if (load) m.running_count = Math.min(m.running_count + 1, 99);
        return { ...r };
      },
      async claimVouched(machine, id, updatedAt, comment, now, load) {
        const r = visible(machine.user_id, id, true);
        if (!r || r.machine_id !== machine.id || r.updated_at !== updatedAt || !isVouchable(r)
          || state.goals.get(r.goal_id)?.team_id !== null || !available(machine.user_id, machine.id)) return null;
        const before = { ...r };
        Object.assign(r, { status: 'running', started_at: now, updated_at: now, finished_at: null,
          lease_until: addMinutes(now, requestLeaseMinutes), stale_notified_at: null });
        try { await saveComment(comment); } catch (cause) { Object.assign(r, before); throw cause; }
        await pushes.markSeen(r.user_id, { requestId: id }, now);
        const m = machines.get(machine.id)!;
        if (load) m.running_count = Math.min(m.running_count + 1, 99);
        return { ...r };
      },
      async heartbeat(machine, ids, now) {
        if (machines.get(machine.id)?.revoked_at !== null) return 0;
        let changed = 0;
        for (const id of [...new Set(ids)].slice(0, heartbeatIdsMax)) {
          const r = requests.get(id);
          if (r?.user_id !== machine.user_id || r.machine_id !== machine.id || r.status !== 'running') continue;
          Object.assign(r, { lease_until: addMinutes(now, requestLeaseMinutes), stale_notified_at: null }); changed++;
        }
        return changed;
      },
      async finish(machine, id, data, comment, summary, brief) {
        const r = visible(machine.user_id, id);
        if (!r || r.machine_id !== machine.id || r.status !== 'running' || machines.get(machine.id)?.revoked_at !== null) return false;
        if ([...summary].length < 1 || [...summary].length > 300) throw new Error('CHECK constraint failed: summary');
        if (data.check && [...data.check.output].length > 4000) throw new Error('CHECK constraint failed: check_output');
        const before = { ...r };
        if (brief && state.goals.get(r.goal_id)?.team_id) comment = { ...comment, text: brief };
        const { check, ...result } = data;
        // 確かめの結果は送られたときだけ書き換える（D1 版と同じ）。
        Object.assign(r, result, check ? { check_status: check.status, check_output: check.output, check_attempts: check.attempts } : {},
          { pending_text: null, pending_by: null, pending_via: null, updated_at: comment.created_at, finished_at: comment.created_at });
        try { await saveComment(comment); } catch (cause) { Object.assign(r, before); throw cause; }
        // 結果を保存できたときだけ知らせ箱に 1 件（D1 版と同じ）。
        events.push({ seq: ++lastEventSeq, user_id: machine.user_id, request_id: id, goal_id: r.goal_id, machine_id: machine.id,
          kind: finishEventKind(data), summary, created_at: comment.created_at, read_at: null, seen_at: null });
        return true;
      },
    },
    requestEvents: {
      async list(userId, { afterSeq, unreadOnly, limit }) {
        const newest = afterSeq === null && !unreadOnly;
        const walked = events.filter((e) => e.user_id === userId && e.seq > (afterSeq ?? 0) && (!unreadOnly || e.read_at === null))
          .sort((a, b) => newest ? b.seq - a.seq : a.seq - b.seq).slice(0, limit + 1);
        return requestEventPage(walked.map(({ user_id: _user, machine_id: machineId, ...e }) => ({ ...e,
          goal_title: state.goals.get(e.goal_id)?.title ?? '', machine_name: machines.get(machineId)?.name ?? '',
          visible: memoryGoalAccessible(state, userId, e.goal_id) })), newest, limit);
      },
      async markRead(userId, upToSeq, now) {
        const unread = events.filter((e) => e.user_id === userId && e.read_at === null && e.seq <= upToSeq);
        for (const e of unread) e.read_at = now;
        return unread.length;
      },
      async notifyStale(userId, now, text) {
        const stale = [...requests.values()].filter((r) => r.user_id === userId && r.status === 'running' && r.lease_until !== null
          && r.lease_until < now && r.stale_notified_at === null)
          .sort((a, b) => a.lease_until!.localeCompare(b.lease_until!) || a.id.localeCompare(b.id));
        for (const r of stale) {
          r.stale_notified_at = now;
          events.push({ seq: ++lastEventSeq, user_id: userId, request_id: r.id, goal_id: r.goal_id, machine_id: r.machine_id, kind: 'stale',
            summary: [...`${text.before}${machines.get(r.machine_id)?.name ?? ''}${text.after}`].slice(0, 300).join(''), created_at: now, read_at: null, seen_at: null });
        }
        return stale.length;
      },
    },
  };
}
