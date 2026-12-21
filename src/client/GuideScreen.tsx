import guide from '../../GUIDE.md?raw';
import { GoalMarkdown } from './GoalEditor';

/**
 * 初めての人の案内（Windows のパソコン版・2026-12-21・ゴール 8314247d）。
 * ログインしていなくても `#/guide` で開ける。原稿の正本はリポジトリ直下の GUIDE.md で、組み立てのときに中身を取り込む
 * （GitHub で読む人と画面で読む人に、同じ文を見せるため。写しを 2 つ持つと、片方だけ直してずれる）。
 * 表示は本文と同じ GoalMarkdown なので、HTML やスクリプトは動かない。
 */
export function GuideScreen() {
  return <main className="guide-page">
    <nav className="guide-back" aria-label="もどる"><a href="#/today">← Xandurbolte にもどる</a></nav>
    <article className="guide-article"><GoalMarkdown body={guide} /></article>
  </main>;
}
