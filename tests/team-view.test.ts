import { describe, expect, it } from 'vitest';
import type { GoalSummary } from '../src/shared/goals';
import type { TeamInvitation, TeamListItem, TeamMember } from '../src/shared/teams';
import {
  assigneeOptions, canCompleteTodo, childProgress, dateTimeLabel, invalidInvitationText, invitationPeekText, invitationState, inviteLink, memberName,
  parseTeamHash, progressDescription, progressLabel, recentGoals, roleLabels, teamHash, teamPermissions, teamSettingsHash,
  todoHash, validTeamText, writableTeams,
} from '../src/client/team-view';
import { mobileLabel, sectionFromHash, sectionPaths, sections } from '../src/client/nav-view';

function goal(id: string, parent_id: string | null, extra: Partial<GoalSummary> = {}): GoalSummary {
  return {
    id, title: id, parent_id, sort_order: 0, user_id: 'owner', status: 'none', due_date: null, completed_at: null,
    created_at: '2026-11-20T00:00:00.000Z', updated_at: '2026-11-20T00:00:00.000Z', deleted_at: null, last_ai_at: null, last_ai_name: null,
    team_id: 'team', assignee_user_id: null, updated_by_user_id: null, ...extra,
  };
}
const member = (user_id: string, display_name: string, role: TeamMember['role'] = 'editor'): TeamMember => ({ user_id, display_name, role, joined_at: '2026-11-01T00:00:00.000Z' });
const team = (id: string, role: TeamListItem['role']): TeamListItem => ({ id, name: id, role, display_name: '私', created_at: '2026-11-01T00:00:00.000Z', last_message_seq: 0, last_read_seq: 0 });

describe('グループの住所（hash）を読む', () => {
  it('一覧・木・選んだゴール・設定・招待を読み分ける', () => {
    expect(parseTeamHash('#/teams')).toEqual({ kind: 'list' });
    expect(parseTeamHash('#/teams/')).toEqual({ kind: 'list' });
    expect(parseTeamHash('#/teams/t1')).toEqual({ kind: 'team', teamId: 't1', goalId: null });
    expect(parseTeamHash('#/teams/t1/goals/g1')).toEqual({ kind: 'team', teamId: 't1', goalId: 'g1' });
    expect(parseTeamHash('#/teams/t1/settings')).toEqual({ kind: 'settings', teamId: 't1' });
    const secret = `xbi_${'A1b2-_'.repeat(7)}x`;
    expect(parseTeamHash(`#/join/${secret}`)).toEqual({ kind: 'join', token: secret });
  });

  it('グループの住所でない物・形の崩れた物は null。符号化した ID は戻して読む', () => {
    for (const hash of ['', '#', '#/today', '#/goals/g1', '#/ai', '#/settings', '#/teams/t1/goals', '#/teams/t1/goals/g1/x', '#/teams/t1/other', '#/join', '#/join/', '#/join/a/b', '#/teams/%E0%A4%A']) {
      expect(parseTeamHash(hash), hash).toBeNull();
    }
    expect(parseTeamHash('#/teams/t%201/goals/g%201')).toEqual({ kind: 'team', teamId: 't 1', goalId: 'g 1' });
  });

  it('住所を作る関数と読む関数が往復する。招待リンクは # の後ろだけに合言葉を置く', () => {
    expect(teamHash('t1')).toBe('#/teams/t1');
    expect(teamHash('t1', 'g1')).toBe('#/teams/t1/goals/g1');
    expect(teamSettingsHash('t1')).toBe('#/teams/t1/settings');
    expect(parseTeamHash(teamHash('t 1'))).toEqual({ kind: 'team', teamId: 't 1', goalId: null });
    expect(parseTeamHash(teamHash('t1', 'g/1'))).toEqual({ kind: 'team', teamId: 't1', goalId: 'g/1' });
    expect(parseTeamHash(teamSettingsHash('t?1'))).toEqual({ kind: 'settings', teamId: 't?1' });
    const link = inviteLink('https://example.com/', 'xbi_abc-_DEF');
    expect(link).toBe('https://example.com/#/join/xbi_abc-_DEF');
    expect(link).not.toContain('?');
    expect(parseTeamHash(new URL(link).hash)).toEqual({ kind: 'join', token: 'xbi_abc-_DEF' });
  });
});

describe('左のメニューの並びと欄の選び方', () => {
  it('並びは 今日のToDo・ゴール・グループ・AI の口・設定。スマホは今日だけ縮める', () => {
    expect([...sections]).toEqual(['今日のToDo', 'ゴール', 'グループ', 'AI の口', '設定']);
    expect(sections.map(mobileLabel)).toEqual(['今日', 'ゴール', 'グループ', 'AI の口', '設定']);
    expect(sectionPaths['グループ']).toBe('/teams');
  });

  it('グループと招待の住所はグループの欄、今までの住所は今までどおり', () => {
    expect(sectionFromHash('#/teams')).toBe('グループ');
    expect(sectionFromHash('#/teams/t1/goals/g1')).toBe('グループ');
    expect(sectionFromHash('#/teams/t1/settings')).toBe('グループ');
    expect(sectionFromHash('#/join/xbi_x')).toBe('グループ');
    expect(sectionFromHash('#/goals')).toBe('ゴール');
    expect(sectionFromHash('#/goals/g1')).toBe('ゴール');
    expect(sectionFromHash('#/ai')).toBe('AI の口');
    expect(sectionFromHash('#/settings')).toBe('設定');
    for (const hash of ['', '#', '#/today', '#/teamsx', '#/goalsx', '#/unknown']) expect(sectionFromHash(hash), hash).toBe('今日のToDo');
  });
});

describe('権限ごとにできること', () => {
  it('見るだけの人はコメントだけ、書ける人は消す以外、管理する人は全部', () => {
    expect(teamPermissions('viewer')).toEqual({ canEdit: false, canDelete: false, canComment: true, canManage: false });
    expect(teamPermissions('editor')).toEqual({ canEdit: true, canDelete: false, canComment: true, canManage: false });
    expect(teamPermissions('admin')).toEqual({ canEdit: true, canDelete: true, canComment: true, canManage: true });
    expect(teamPermissions(null)).toEqual({ canEdit: false, canDelete: false, canComment: false, canManage: false });
    expect(roleLabels).toEqual({ admin: '管理する人', editor: '書ける人', viewer: '見るだけの人' });
  });

  it('今日のToDoの行は、グループのゴールならグループの画面を開き、完了にできるのは書ける人以上だけ', () => {
    expect(todoHash({ goal_id: 'g 1', team_id: null })).toBe('#/goals/g%201');
    expect(todoHash({ goal_id: 'g1', team_id: 't1' })).toBe('#/teams/t1/goals/g1');
    expect(parseTeamHash(todoHash({ goal_id: 'g/1', team_id: 't 1' }))).toEqual({ kind: 'team', teamId: 't 1', goalId: 'g/1' });
    const teams = [team('a', 'viewer'), team('b', 'editor'), team('c', 'admin')];
    expect([null, 'a', 'b', 'c', 'gone'].map((team_id) => canCompleteTodo({ team_id }, teams))).toEqual([true, false, true, true, false]);
  });

  it('グループへ移せるのは書ける人以上のグループだけ', () => {
    expect(writableTeams([team('a', 'viewer'), team('b', 'editor'), team('c', 'admin')]).map((item) => item.id)).toEqual(['b', 'c']);
    expect(writableTeams([team('a', 'viewer')])).toEqual([]);
  });
});

describe('子の完了数', () => {
  it('直接の子だけを数え、孫は数えない。子が無いゴールは出さない', () => {
    const goals = [goal('A', null), goal('B', 'A', { completed_at: '2026-11-20T01:00:00.000Z' }), goal('C', 'A'), goal('D', 'C', { completed_at: '2026-11-20T01:00:00.000Z' }), goal('E', null)];
    const progress = childProgress(goals);
    expect(progress.get('A')).toEqual({ done: 1, total: 2 });
    expect(progress.get('C')).toEqual({ done: 1, total: 1 });
    expect(progress.has('B')).toBe(false);
    expect(progress.has('E')).toBe(false);
    expect(progressLabel(progress.get('A')!)).toBe('1/2');
    expect(progressDescription({ done: 3, total: 5 })).toBe('子ゴール 5 件のうち 3 件完了');
  });
});

describe('最近更新されたゴールと名前', () => {
  const members = [member('u1', 'さくら'), member('u2', 'ゆう')];
  it('新しく直された順に 5 件。直した人の名前はメンバー一覧から引き、いない人は「抜けた人」', () => {
    const goals = Array.from({ length: 7 }, (_, index) => goal(`g${index}`, null, {
      updated_at: new Date(Date.UTC(2026, 10, 20, index)).toISOString(), updated_by_user_id: index === 6 ? 'gone' : index % 2 ? 'u1' : 'u2',
    }));
    const recent = recentGoals(goals, members);
    expect(recent.map((row) => row.goal.id)).toEqual(['g6', 'g5', 'g4', 'g3', 'g2']);
    expect(recent.map((row) => row.by)).toEqual(['抜けた人', 'さくら', 'ゆう', 'さくら', 'ゆう']);
    expect(recentGoals(goals, members, 2)).toHaveLength(2);
    expect(goals.map((item) => item.id)).toEqual(['g0', 'g1', 'g2', 'g3', 'g4', 'g5', 'g6']);
  });

  it('同じ時刻は ID の順。直した人が無ければ null', () => {
    const same = '2026-11-20T00:00:00.000Z';
    expect(recentGoals([goal('b', null, { updated_at: same }), goal('a', null, { updated_at: same })], members).map((row) => [row.goal.id, row.by])).toEqual([['a', null], ['b', null]]);
    expect(memberName(members, null)).toBeNull();
    expect(memberName(members, 'u2')).toBe('ゆう');
    expect(memberName(members, 'nobody')).toBe('抜けた人');
  });

  it('担当の選択肢は「なし」＋メンバー。今の担当が抜けた人なら選べない印を残す', () => {
    expect(assigneeOptions(members, null)).toEqual([{ value: '', label: 'なし' }, { value: 'u1', label: 'さくら' }, { value: 'u2', label: 'ゆう' }]);
    expect(assigneeOptions(members, 'u1')).toHaveLength(3);
    expect(assigneeOptions(members, 'gone').at(-1)).toEqual({ value: 'gone', label: '抜けた人', disabled: true });
  });
});

describe('招待の状態と案内の文', () => {
  const base: TeamInvitation = { id: 'i', role: 'editor', created_at: '2026-11-20T00:00:00.000Z', expires_at: '2026-11-27T00:00:00.000Z', used_at: null, used_by_name: null, revoked_at: null };
  it('未使用・使用済み（誰）・期限切れ（ちょうどで切れる）・取り消しを分け、取り消せるのは未使用だけ', () => {
    const before = new Date('2026-11-26T23:59:59.999Z'), at = new Date('2026-11-27T00:00:00.000Z');
    expect(invitationState(base, before)).toEqual({ kind: 'unused', label: '未使用', revocable: true });
    expect(invitationState(base, at)).toEqual({ kind: 'expired', label: '期限切れ', revocable: false });
    expect(invitationState({ ...base, used_at: '2026-11-21T00:00:00.000Z', used_by_name: 'ゆう' }, at)).toEqual({ kind: 'used', label: '使用済み（ゆう）', revocable: false });
    expect(invitationState({ ...base, used_at: '2026-11-21T00:00:00.000Z' }, before).label).toBe('使用済み（抜けた人）');
    expect(invitationState({ ...base, revoked_at: '2026-11-21T00:00:00.000Z' }, before)).toEqual({ kind: 'revoked', label: '取り消し', revocable: false });
  });

  it('招待の案内は グループ名・権限の名前・期限（端末の時刻）を出す', () => {
    const expires = new Date(2026, 11, 1, 9, 5).toISOString();
    expect(dateTimeLabel(expires)).toBe('2026-12-01 09:05');
    expect(invitationPeekText({ team: { name: '家族' }, role: 'viewer', expires_at: expires })).toBe('『家族』に招待されています（見るだけの人・期限 2026-12-01 09:05）');
    expect(invalidInvitationText).toBe('この招待リンクは使えません（使用済み・期限切れ・取り消し済みのどれか）');
  });

  it('グループ名と表示名は前後の空白を除いて1〜64文字（絵文字も1文字）', () => {
    expect(validTeamText('  さくら  ')).toBe(true);
    expect(validTeamText('   ')).toBe(false);
    expect(validTeamText('😀'.repeat(64))).toBe(true);
    expect(validTeamText('あ'.repeat(65))).toBe(false);
  });
});
