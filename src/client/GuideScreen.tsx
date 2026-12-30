import { useEffect, useRef } from 'react';
import guide from '../../GUIDE.md?raw';
import { GoalMarkdown } from './GoalEditor';
import { tutorialHash } from './nav-view';

/** もくじに出す見出し（## の行）。並びは、画面に出る h2 と同じ。 */
export const guideHeadings = [...guide.matchAll(/^## (.+?)\r?$/gm)].map((found) => found[1]!);

/**
 * 使い方の案内（2026-12-21・ゴール 8314247d。アプリの中だけで全部読める形にしたのは 2026-12-30・ゴール 618c3a98）。
 * ログインしていなくても `#/guide` で開ける。ログインしていれば、メニューを残したまま同じ中身を出す（inside）。
 * 原稿の正本はリポジトリ直下の GUIDE.md で、組み立てのときに中身を取り込む
 * （GitHub で読む人と画面で読む人に、同じ文を見せるため。写しを 2 つ持つと、片方だけ直してずれる）。
 * 表示は本文と同じ GoalMarkdown なので、HTML やスクリプトは動かない。
 */
export function GuideScreen({ inside = false }: { inside?: boolean }) {
  const page = useRef<HTMLDivElement>(null);
  useEffect(() => { window.scrollTo(0, 0); }, []);
  // もくじはリンクにしない。住所の # は画面の切り替えに使っているため。
  function show(selector: string, index = 0) {
    const heading = page.current?.querySelectorAll<HTMLElement>(selector)[index];
    if (!heading) return;
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    heading.scrollIntoView({ block: 'start' });
  }
  const body = <div className={`guide-page${inside ? ' guide-inside' : ''}`} ref={page}>
    <nav className="guide-back" aria-label="案内のほかへ">{!inside && <a href="#/today">← Yuirelay にもどる</a>}
      <a href={tutorialHash}>画面を見ながら使い方を見る（チュートリアル）</a></nav>
    <nav className="guide-toc" aria-labelledby="guide-toc-title"><h2 id="guide-toc-title">もくじ</h2>
      <ul>{guideHeadings.map((heading, index) => <li key={heading}><button type="button" onClick={() => show('.guide-article h2', index)}>{heading}</button></li>)}</ul></nav>
    <article className="guide-article"><GoalMarkdown body={guide} />
      <button type="button" className="guide-top" onClick={() => show('#guide-toc-title')}>↑ もくじへもどる</button></article>
  </div>;
  return inside ? body : <main>{body}</main>;
}
