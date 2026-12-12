import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GoalSummary } from '../src/shared/goals';
import { GoalTree } from '../src/client/GoalTree';
import { GoalEditor } from '../src/client/GoalEditor';
import { childProgress, progressLabel } from '../src/client/team-view';

function goal(id: string, parent_id: string | null, sort_order: number, completed_at: string | null = null): GoalSummary {
  return {
    id, title: `名前${id}`, parent_id, sort_order, user_id: 'owner', status: 'none', due_date: null, completed_at,
    created_at: '2026-11-20T00:00:00.000Z', updated_at: '2026-11-20T00:00:00.000Z', deleted_at: null, last_ai_at: null, last_ai_name: null,
    team_id: null, assignee_user_id: null, updated_by_user_id: null,
  };
}
const goals = [goal('A', null, 0), goal('B', 'A', 0, '2026-11-20T01:00:00.000Z'), goal('C', 'A', 1)];
const base = { goals, selected: null, busy: false, onSelect: () => {}, onCreate: () => {}, onMove: async () => true };
const count = (html: string, part: string) => html.split(part).length - 1;

// 共通の部品に足した設定は、省略すると今までと同じ物を描く（個人の画面の見た目を変えない）。
describe('共通の木と編集の部品', () => {
  it('設定を省略した個人の木は、作る・ドラッグ・案内を今までどおり出し、行に余計な物を足さない', () => {
    const html = renderToStaticMarkup(createElement(GoalTree, base));
    expect(html).toBe(renderToStaticMarkup(createElement(GoalTree, { ...base, canEdit: true })));
    expect(html).toContain('＋ 上のゴール');
    expect(html).toContain('つまんで移動できます。');
    expect(count(html, 'draggable="true"')).toBe(3);
    expect(count(html, 'class="tree-select"')).toBe(3);
    expect(html).not.toContain('has-extra');
    expect(html).not.toContain('tree-progress');
    expect(html).toContain('<span>名前A</span></button>');
  });

  it('見るだけの人の木は、作る・ドラッグ・ドラッグの案内を出さず、子の完了数を行に出す', () => {
    const progress = childProgress(goals);
    const html = renderToStaticMarkup(createElement(GoalTree, {
      ...base, canEdit: false,
      rowExtra: (item: GoalSummary) => { const counts = progress.get(item.id); return counts ? createElement('span', { className: 'tree-progress' }, progressLabel(counts)) : null; },
    }));
    expect(html).not.toContain('＋ 上のゴール');
    expect(html).not.toContain('つまんで移動できます。');
    expect(html).not.toContain('draggable="true"');
    expect(count(html, 'draggable="false"')).toBe(3);
    expect(count(html, '<span class="tree-progress">1/2</span>')).toBe(1);
    expect(count(html, 'tree-select has-extra')).toBe(3);
    expect(renderToStaticMarkup(createElement(GoalTree, { ...base, goals: [], canEdit: false }))).toContain('まだゴールがありません。');
    expect(renderToStaticMarkup(createElement(GoalTree, { ...base, goals: [] }))).toContain('最初のゴールを作りましょう。');
  });

  it('読むだけの編集欄は「直す」を出さず、省略すると今までどおり「直す」を出す', () => {
    const props = { label: '本文', value: '# 見出し', max: 100000, multiline: true, busy: false, onSave: async () => true, children: createElement('p', null, '中身') };
    const editable = renderToStaticMarkup(createElement(GoalEditor, props));
    expect(editable).toContain('直す');
    expect(editable).toContain('中身');
    const readOnly = renderToStaticMarkup(createElement(GoalEditor, { ...props, readOnly: true }));
    expect(readOnly).not.toContain('直す');
    expect(readOnly).toBe('<div class="goal-editor-display body-display"><p>中身</p></div>');
    expect(renderToStaticMarkup(createElement(GoalEditor, { ...props, label: '名前', readOnly: true }))).toBe('<div class="goal-editor-display"><h1><p>中身</p></h1></div>');
  });
});
