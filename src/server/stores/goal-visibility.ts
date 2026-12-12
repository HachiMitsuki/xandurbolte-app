type GoalLink = { id: string; parent_id: string | null; sort_order: number };

export const compareGoalOrder = (a: Pick<GoalLink, 'id' | 'sort_order'>, b: Pick<GoalLink, 'id' | 'sort_order'>) =>
  a.sort_order - b.sort_order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// 所有者・削除条件で絞った行を受け取り、根につながるものだけを返す。
// 親が欠けた枝と循環は根から到達できない。深い木でもコールスタックを使わない。
export function filterReachableGoals<T extends GoalLink>(rows: T[]): T[] {
  const children = new Map<string | null, T[]>();
  for (const row of rows) {
    const siblings = children.get(row.parent_id) ?? [];
    siblings.push(row);
    children.set(row.parent_id, siblings);
  }
  const pending = [...(children.get(null) ?? [])], result: T[] = [];
  const seen = new Set<string>();
  while (pending.length) {
    const row = pending.pop()!;
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    result.push(row);
    for (const child of children.get(row.id) ?? []) pending.push(child);
  }
  return result.sort(compareGoalOrder);
}
