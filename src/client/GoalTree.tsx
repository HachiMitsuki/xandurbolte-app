import { useEffect, useMemo, useState, type DragEvent, type ReactNode } from 'react';
import type { GoalSummary } from '../shared/goals';

export const goalMark = (goal: GoalSummary) => goal.completed_at ? '●' : goal.status === 'doing' ? '◐' : '○';
export const goalState = (goal: GoalSummary) => goal.completed_at ? '完了' : goal.status === 'doing' ? '進行中' : 'まだ';
export function goalPath(goals: GoalSummary[], id: string): GoalSummary[] {
  const byId = new Map(goals.map((goal) => [goal.id, goal]));
  const path: GoalSummary[] = [];
  const seen = new Set<string>();
  let goal = byId.get(id);
  while (goal && !seen.has(goal.id)) {
    seen.add(goal.id); path.unshift(goal);
    goal = goal.parent_id ? byId.get(goal.parent_id) : undefined;
  }
  return path;
}

export function goalsInTreeOrder(goals: GoalSummary[]): GoalSummary[] {
  const children = new Map<string | null, GoalSummary[]>();
  for (const goal of goals) {
    const siblings = children.get(goal.parent_id) ?? [];
    siblings.push(goal);
    children.set(goal.parent_id, siblings);
  }
  for (const siblings of children.values()) siblings.sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
  const ordered: GoalSummary[] = [];
  const pending = [...children.get(null) ?? []].reverse();
  while (pending.length) {
    const goal = pending.pop()!;
    ordered.push(goal);
    const descendants = children.get(goal.id) ?? [];
    for (let i = descendants.length - 1; i >= 0; i--) pending.push(descendants[i]!);
  }
  return ordered;
}

export function descendantIds(goals: GoalSummary[], id: string): Set<string> {
  const children = new Map<string, string[]>();
  for (const goal of goals) if (goal.parent_id) children.set(goal.parent_id, [...children.get(goal.parent_id) ?? [], goal.id]);
  const found = new Set<string>();
  const pending = [id];
  while (pending.length) {
    const next = pending.pop()!;
    if (found.has(next)) continue;
    found.add(next); pending.push(...children.get(next) ?? []);
  }
  return found;
}

interface Props {
  goals: GoalSummary[];
  selected: string | null;
  busy: boolean;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onMove: (id: string, parentId: string | null, index: number) => Promise<boolean>;
  /** false なら作る・ドラッグを出さない（グループの見るだけの人）。省略時は今までどおり true。 */
  canEdit?: boolean;
  /** 行の名前の右に足す物（グループの子の完了数など）。省略時は何も足さない。 */
  rowExtra?: (goal: GoalSummary) => ReactNode;
}

export function GoalTree({ goals, selected, busy, onSelect, onCreate, onMove, canEdit = true, rowExtra }: Props) {
  const [query, setQuery] = useState('');
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const [dragged, setDragged] = useState<string | null>(null);
  const [over, setOver] = useState('');
  useEffect(() => {
    if (!selected) return;
    setClosed((current) => {
      const next = new Set(current);
      for (const ancestor of goalPath(goals, selected).slice(0, -1)) next.delete(ancestor.id);
      return next;
    });
  }, [goals, selected]);
  const children = useMemo(() => {
    const map = new Map<string | null, GoalSummary[]>();
    for (const goal of goals) map.set(goal.parent_id, [...map.get(goal.parent_id) ?? [], goal]);
    for (const group of map.values()) group.sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
    return map;
  }, [goals]);
  const visible = useMemo(() => {
    if (!query.trim()) return null;
    const ids = new Set<string>();
    for (const goal of goals) if (goal.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())) {
      for (const ancestor of goalPath(goals, goal.id)) ids.add(ancestor.id);
    }
    return ids;
  }, [goals, query]);
  const rows: { goal: GoalSummary; depth: number }[] = [];
  const pending = (children.get(null) ?? []).map((goal) => ({ goal, depth: 0 })).reverse();
  while (pending.length) {
    const row = pending.pop()!;
    if (visible && !visible.has(row.goal.id)) continue;
    rows.push(row);
    if (visible || !closed.has(row.goal.id)) pending.push(...(children.get(row.goal.id) ?? []).map((goal) => ({ goal, depth: row.depth + 1 })).reverse());
  }
  const excluded = dragged ? descendantIds(goals, dragged) : new Set<string>();
  function dropProps(key: string, parentId: string | null, targetId: string | null = null, after = false) {
    const allowed = !busy && dragged !== null && !excluded.has(parentId ?? '') && targetId !== dragged;
    return {
      onDragOver(event: DragEvent) {
        if (!allowed) return;
        event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'move'; setOver(key);
      },
      onDragLeave() { if (over === key) setOver(''); },
      onDrop(event: DragEvent) {
        event.preventDefault(); event.stopPropagation();
        if (!allowed || !dragged) return;
        const siblings = (children.get(parentId) ?? []).filter((goal) => goal.id !== dragged);
        const index = targetId === null ? siblings.length : siblings.findIndex((goal) => goal.id === targetId) + (after ? 1 : 0);
        void onMove(dragged, parentId, index);
        if (parentId) setClosed((current) => { const next = new Set(current); next.delete(parentId); return next; });
        setDragged(null); setOver('');
      },
    };
  }
  return <aside className="goal-tree" aria-label="ゴールの木">
    <div className="tree-heading"><h1>ゴール</h1><span>{goals.length}</span></div>
    <label htmlFor="goal-search" className="visually-hidden">ゴール名で絞る</label>
    <input id="goal-search" type="search" placeholder="名前で絞る" value={query} onChange={(event) => setQuery(event.target.value)} />
    {canEdit && <button className="goal-button add-root" onClick={onCreate} disabled={busy}>＋ 上のゴール</button>}
    <p className="tree-hint">○ まだ　◐ 進行中　● 完了</p>
    <ul className="tree-list" aria-label="ゴール一覧">
      {rows.map(({ goal, depth }) => <li key={goal.id}>
        <div className={`drop-gap ${over === `before-${goal.id}` ? 'drop-active' : ''}`} {...dropProps(`before-${goal.id}`, goal.parent_id, goal.id)} />
        <div className={`tree-row ${selected === goal.id ? 'selected' : ''} ${over === goal.id ? 'drop-active' : ''} ${dragged === goal.id ? 'dragging' : ''}`}
          style={{ paddingInlineStart: 4 + Math.min(depth, 7) * 14 }} draggable={!busy && canEdit}
          onDragStart={(event) => {
            if (!canEdit || window.matchMedia('(max-width: 768px)').matches) { event.preventDefault(); return; }
            event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', goal.id); setDragged(goal.id);
          }} onDragEnd={() => { setDragged(null); setOver(''); }} {...dropProps(goal.id, goal.id)}>
          {(children.get(goal.id)?.length ?? 0) > 0 ? <button className="tree-toggle" aria-label={`${goal.title}の子を${closed.has(goal.id) ? '開く' : '閉じる'}`}
            aria-expanded={visible ? true : !closed.has(goal.id)} disabled={Boolean(visible)}
            onClick={() => setClosed((current) => { const next = new Set(current); if (next.has(goal.id)) next.delete(goal.id); else next.add(goal.id); return next; })}>
            {visible || !closed.has(goal.id) ? '▾' : '▸'}</button> : <span className="tree-toggle" />}
          <button className={rowExtra ? 'tree-select has-extra' : 'tree-select'} onClick={() => onSelect(goal.id)} disabled={busy} aria-current={selected === goal.id ? 'page' : undefined}>
            <span className="goal-status-mark" aria-label={goalState(goal)}>{goalMark(goal)}</span><span>{goal.title}</span>{rowExtra?.(goal)}
          </button>
        </div>
        <div className={`drop-gap ${over === `after-${goal.id}` ? 'drop-active' : ''}`} {...dropProps(`after-${goal.id}`, goal.parent_id, goal.id, true)} />
      </li>)}
    </ul>
    {rows.length === 0 && <p className="muted tree-empty">{query ? '合うゴールがありません。' : canEdit ? '最初のゴールを作りましょう。' : 'まだゴールがありません。'}</p>}
    {dragged && <div className={`root-drop ${over === 'root' ? 'drop-active' : ''}`} {...dropProps('root', null)}>いちばん上の最後へ</div>}
    {canEdit && <p className="tree-hint desktop-hint">つまんで移動できます。行の上で子に、行の間で並べ替え。</p>}
  </aside>;
}
