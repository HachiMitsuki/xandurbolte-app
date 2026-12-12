import type { Goal } from '../shared/goals';
import type { TeamGoal, TeamRef } from '../shared/teams';
import type { Stores, TeamMembership } from './stores/types';

/** 個人のゴールか、本人がメンバーのグループのゴール（所属つき）。 */
export type GoalAccess =
  | { kind: 'personal'; goal: Goal }
  | { kind: 'team'; goal: TeamGoal; membership: TeamMembership };

export const viewerOnlyMessage = 'このグループでは見るだけの権限です。';

/**
 * AI の口・今日のToDo・Claude への依頼で、ゴールを ID だけで探す。
 * 個人のゴールは今までと同じ1回の読み取り（findVisible）で決まり、個人で見つからないときだけ、
 * そのゴールのグループでの所属（主キーで1行ずつ）とグループの中の親（主キーでたどる）を確かめる。
 * メンバーでない・抜けた・グループを消した・削除した祖先の下は、今までと同じく null（見つからない）。
 */
export async function findGoalAccess(stores: Stores, userId: string, goalId: string): Promise<GoalAccess | null> {
  const goal = await stores.goals.findVisible(userId, goalId);
  if (goal) return { kind: 'personal', goal };
  const membership = await stores.teams.findMembershipForGoal(userId, goalId);
  if (!membership) return null;
  const teamGoal = await stores.teamGoals.findGoal(membership.team_id, goalId);
  return teamGoal ? { kind: 'team', goal: teamGoal, membership } : null;
}

/** 書ける人以上（個人のゴールは持ち主なので常に書ける）。見るだけの人はコメントと自分の今日のToDoだけ。 */
export const canWrite = (access: GoalAccess) => access.kind === 'personal' || access.membership.role !== 'viewer';
export const teamRef = (membership: TeamMembership): TeamRef => ({ id: membership.team_id, name: membership.team_name, role: membership.role });
