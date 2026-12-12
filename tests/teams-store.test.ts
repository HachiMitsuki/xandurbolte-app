import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores, TeamInvitationRecord, UserRecord } from '../src/server/stores/types';
import type { Goal } from '../src/shared/goals';
import { sqliteStores } from './today-sqlite';

// 窓口の事前確認をすり抜けた場合（同時の操作）でも、保管庫の条件付きの書き込みが決まりを守る。
describe.each(['memory', 'D1 SQL'] as const)('グループの保管庫の決まり (%s)', (kind) => {
  let stores: Stores;
  let fixture: ReturnType<typeof sqliteStores> | undefined;
  const now = '2026-11-24T00:00:00.000Z', later = '2026-12-08T00:00:00.000Z';
  const user = (id: string): UserRecord => ({ id, email: `${id}@example.com`, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now });
  const invitation = (id: string, teamId = 'team', extra: Partial<TeamInvitationRecord> = {}): TeamInvitationRecord => ({
    // 試験用のIDを16進にした、IDごとに違う64桁の値。
    id, team_id: teamId, token_hash: [...id].map((c) => c.charCodeAt(0).toString(16)).join('').padEnd(64, '0'), role: 'editor', created_by: 'admin', created_at: now,
    expires_at: later, used_at: null, used_by: null, revoked_at: null, ...extra,
  });
  const goal = (id: string, extra: Partial<Goal> = {}): Goal => ({
    id, user_id: 'admin', parent_id: null, title: id, ideal: '', body: '', status: 'none', due_date: null, completed_at: null, sort_order: 0,
    created_at: now, updated_at: now, deleted_at: null, last_ai_at: null, last_ai_name: null, team_id: null, assignee_user_id: null,
    updated_by_user_id: null, ...extra,
  });

  beforeEach(async () => {
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    for (const id of ['admin', 'member', 'viewer', 'outsider']) await stores.users.create(user(id));
    for (const team of ['team', 'other']) {
      await stores.teams.create({ id: team, name: team, created_by: 'admin', created_at: now, deleted_at: null },
        { team_id: team, user_id: 'admin', role: 'admin', display_name: '管理', joined_at: now, invitation_id: null });
    }
    await stores.teams.createInvitation(invitation('member-invite'));
    expect(await stores.teams.acceptInvitation(invitation('member-invite').token_hash, 'member', '入った人', now)).toBe(true);
    await stores.teams.createInvitation(invitation('viewer-invite', 'team', { role: 'viewer' }));
    expect(await stores.teams.acceptInvitation(invitation('viewer-invite').token_hash, 'viewer', '見る人', now)).toBe(true);
  });
  afterEach(() => fixture?.close());

  it('すでにメンバー・削除したグループ・期限ちょうど・取り消し済みでは招待を消費しない', async () => {
    const hash = invitation('open').token_hash;
    await stores.teams.createInvitation(invitation('open'));
    expect(await stores.teams.acceptInvitation(hash, 'member', '二度目', now)).toBe(false);
    expect(await stores.teams.acceptInvitation(hash, 'outsider', '外の人', later)).toBe(false);
    expect(await stores.teams.findUsableInvitation(hash, now)).toMatchObject({ id: 'open', team_id: 'team', team_name: 'team', role: 'editor' });
    expect(await stores.teams.revokeInvitation('other', 'open', now)).toBe(false);
    await stores.teams.createInvitation(invitation('elsewhere', 'other'));
    expect(await stores.teams.softDelete('other', now)).toBe(true);
    expect(await stores.teams.acceptInvitation(invitation('elsewhere').token_hash, 'outsider', '外の人', now)).toBe(false);
    expect(await stores.teams.findUsableInvitation(invitation('elsewhere').token_hash, now)).toBeNull();
    expect(await stores.teams.revokeInvitation('team', 'open', now)).toBe(true);
    expect(await stores.teams.acceptInvitation(hash, 'outsider', '外の人', now)).toBe(false);
    expect(await stores.teams.listForUser('outsider')).toEqual([]);
    expect((await stores.teams.listMembers('team', false)).map((m) => m.user_id)).toEqual(['admin', 'member', 'viewer']);
  });

  it('同じ招待を2人が同時に使っても1人だけ入る', async () => {
    await stores.users.create(user('second'));
    await stores.teams.createInvitation(invitation('race'));
    const hash = invitation('race').token_hash;
    const results = await Promise.all(['outsider', 'second'].map((id) => stores.teams.acceptInvitation(hash, id, id, now)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await stores.teams.listMembers('team', false)).filter((m) => ['outsider', 'second'].includes(m.user_id))).toHaveLength(1);
    expect(await stores.teams.findUsableInvitation(hash, now)).toBeNull();
  });

  it('招待付きの登録は、重複メールでは招待を消費せず、無効な招待ではユーザーを作らない', async () => {
    await stores.teams.createInvitation(invitation('signup', 'team', { role: 'viewer' }));
    const hash = invitation('signup').token_hash;
    expect(await stores.teams.registerWithInvitation({ ...user('dup'), email: 'outsider@example.com' }, hash, '重複', now)).toBe('duplicate');
    expect(await stores.users.findById('dup')).toBeNull();
    expect(await stores.teams.findUsableInvitation(hash, now)).not.toBeNull();
    expect(await stores.teams.registerWithInvitation(user('late'), hash, '遅い', later)).toBe('invalid');
    expect(await stores.users.findById('late')).toBeNull();
    expect(await stores.teams.registerWithInvitation(user('fresh'), hash, '新しい', now)).toBe('created');
    expect(await stores.users.findById('fresh')).toMatchObject({ email: 'fresh@example.com' });
    expect(await stores.teams.findMembership('team', 'fresh')).toMatchObject({ role: 'viewer', display_name: '新しい', invitation_id: 'signup' });
    expect(await stores.teams.registerWithInvitation(user('again'), hash, '2回目', now)).toBe('invalid');
    expect(await stores.users.findById('again')).toBeNull();
  });

  it('最後の管理者の降格・削除は保管庫でも止まり、いない人は missing', async () => {
    expect(await stores.teams.setRole('team', 'admin', 'editor')).toBe('last_admin');
    expect(await stores.teams.removeMember('team', 'admin')).toBe('last_admin');
    expect(await stores.teams.setRole('team', 'outsider', 'editor')).toBe('missing');
    expect(await stores.teams.removeMember('team', 'outsider')).toBe('missing');
    expect(await stores.teams.setRole('team', 'member', 'admin')).toBe('ok');
    expect(await stores.teams.setRole('team', 'admin', 'viewer')).toBe('ok');
    expect(await stores.teams.removeMember('team', 'member')).toBe('last_admin');
    expect(await stores.teams.removeMember('team', 'admin')).toBe('ok');
    expect(await stores.teams.findMembership('team', 'admin')).toBeNull();
  });

  it('個人のゴールの移し替えは、持ち主・editor 以上・同じグループの親のときだけ起き、それ以外は何も変えない', async () => {
    await stores.goals.create(goal('mine'));
    await stores.goals.create(goal('mine-child', { parent_id: 'mine' }));
    await stores.goals.create(goal('viewer-own', { user_id: 'viewer' }));
    await stores.teamGoals.create(goal('in-other', { team_id: 'other' }));
    const before = await stores.goals.listVisible('admin');
    for (const [userId, goalId, teamId, parentId] of [
      ['viewer', 'viewer-own', 'team', null], ['outsider', 'mine', 'team', null], ['member', 'mine', 'team', null],
      ['admin', 'mine', 'team', 'in-other'], ['admin', 'mine', 'missing', null],
    ] as const) expect(await stores.teamGoals.moveFromPersonal(userId, goalId, teamId, parentId, [], now), `${userId} ${goalId}`).toBe(false);
    expect(await stores.goals.listVisible('admin')).toEqual(before);
    expect(await stores.teamGoals.listGoals('team')).toEqual([]);
    expect(await stores.teamGoals.moveFromPersonal('admin', 'mine', 'team', null, [], now)).toBe(true);
    expect((await stores.teamGoals.listGoals('team')).map((g) => [g.id, g.team_id, g.updated_by_user_id])).toEqual([
      ['mine', 'team', 'admin'], ['mine-child', 'team', 'admin'],
    ]);
    expect(await stores.goals.listVisible('admin')).toEqual([]);
    expect(await stores.teamGoals.moveFromPersonal('admin', 'mine', 'team', null, [], now)).toBe(false);
  });
});
