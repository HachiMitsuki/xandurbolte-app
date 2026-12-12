import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GoalMarkdown } from '../src/client/GoalEditor';

describe('ゴール本文のMarkdown表示', () => {
  it('本文のHTML・イベントハンドラ・javascriptリンクを実行可能な要素にしない', () => {
    const html = renderToStaticMarkup(createElement(GoalMarkdown, { body: [
      '<img src=x onerror=alert(1)>', '<script>alert(1)</script>', '[リンク](javascript:alert%281%29)',
    ].join('\n\n') }));
    expect(html).not.toMatch(/<script\b/i);
    expect(html).not.toMatch(/<img\b/i);
    expect(html).not.toMatch(/href="javascript:/i);
    expect(html).toContain('&lt;script&gt;');
  });

  it('GFMの表・チェック項目・取り消し線を表示する', () => {
    const html = renderToStaticMarkup(createElement(GoalMarkdown, { body: '| 項目 | 状態 |\n| --- | --- |\n| 計画 | 済 |\n\n- [x] ~~完了~~' }));
    expect(html).toContain('<table>');
    expect(html).toContain('<th>項目</th>');
    expect(html).toContain('<td>済</td>');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('<del>完了</del>');
  });
});
