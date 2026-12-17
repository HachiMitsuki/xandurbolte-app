import { describe, expect, it } from 'vitest';
import { connectView, isWaitingView } from '../src/client/connect-view';
import type { ConnectStatus } from '../src/shared/connect-goal';

const now = new Date('2026-12-17T10:00:00.000Z');
const base: ConnectStatus = { goal_id: 'g', code: null, machine: null, test: null };
const machine = (seen: boolean, added = '2026-12-17T09:59:00.000Z') => ({ id: 'm', name: '家のPC', seen, added_at: added });
describe('つなぐパネルの状態', () => {
  it('表の各行どおりに決まる', () => {
    expect(connectView(base, false, null, now)).toBe('preparing');
    expect(connectView(base, true, null, now)).toBe('idle');
    expect(connectView({ ...base, code: { expires_at: '2026-12-17T10:20:00.000Z' } }, true, null, now)).toBe('code');
    expect(connectView(base, true, '2026-12-17T09:50:00.000Z', now)).toBe('expired');
    expect(connectView({ ...base, machine: machine(false) }, true, null, now)).toBe('waiting-machine');
    expect(connectView({ ...base, machine: machine(false, '2026-12-17T09:57:00.000Z') }, true, null, now)).toBe('not-seen');
    expect(connectView({ ...base, machine: machine(true), test: { id: 't', status: 'queued', error: null } }, true, null, now)).toBe('testing');
    expect(connectView({ ...base, machine: machine(true), test: { id: 't', status: 'done', error: null } }, true, null, now)).toBe('done');
    expect(connectView({ ...base, machine: machine(true), test: { id: 't', status: 'failed', error: 'x' } }, true, null, now)).toBe('failed');
  });
  it('配布が無くても、つながったあとの状態は隠さない。待つ状態だけ読み直す', () => {
    expect(connectView({ ...base, machine: machine(true), test: { id: 't', status: 'done', error: null } }, false, null, now)).toBe('done');
    expect(isWaitingView('testing') && isWaitingView('code') && !isWaitingView('done') && !isWaitingView('idle')).toBe(true);
  });
});
