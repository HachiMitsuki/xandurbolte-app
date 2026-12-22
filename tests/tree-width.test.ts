import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { TreeResizer } from '../src/client/TreeResizer';
import { clampTreeWidth, maxTreeWidth, readTreeWidth } from '../src/client/tree-width';

it('保存した幅は有効な整数だけ読み、壊れた値や未保存ならふだんの幅にする', () => {
  for (const value of [null, '', '壊れ', '480px', '239', '-1', '480.5', 'Infinity', '9007199254740992']) {
    expect(readTreeWidth(value)).toBeNull();
  }
  expect(readTreeWidth('240')).toBe(240);
  expect(readTreeWidth('720')).toBe(720);
});

it('動かした幅は整数に丸め、木に 240px、中身に 320px を残す', () => {
  expect(clampTreeWidth(100, 1000)).toBe(240);
  expect(clampTreeWidth(480.6, 1000)).toBe(481);
  expect(clampTreeWidth(900, 1000)).toBe(671);
  expect(maxTreeWidth(569)).toBe(240);
  expect(maxTreeWidth(390)).toBe(240);
});

it('木の境目は名前があり、キーで選べる', () => {
  const html = renderToStaticMarkup(createElement(TreeResizer));
  expect(html).toContain('role="separator"');
  expect(html).toContain('aria-label="ゴールの木の幅"');
  expect(html).toMatch(/tabindex="0"/i);
});
