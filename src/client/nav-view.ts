// 左のメニュー（スマホは下のタブ）の並びと、住所（hash）からどの欄を開くかの決まり。
export const sections = ['今日のToDo', 'ゴール', 'グループ', 'AI の口', '設定'] as const;
export type Section = typeof sections[number];

export const sectionPaths: Record<Section, string> = {
  '今日のToDo': '/today', 'ゴール': '/goals', 'グループ': '/teams', 'AI の口': '/ai', '設定': '/settings',
};
export const sectionIcons: Record<Section, string> = {
  '今日のToDo': '✓', 'ゴール': '◎', 'グループ': '◇', 'AI の口': '↗', '設定': '⚙',
};
/** スマホの下のタブは幅が狭いので、長い名前だけ縮める。 */
export const mobileLabel = (section: Section) => section === '今日のToDo' ? '今日' : section;

/** 初めての人の案内（GUIDE.md）を開く住所。ログインしていなくても開ける。 */
export const guideHash = '#/guide';
/** 左のメニュー（スマホは画面の上）に出す、案内の入口の名前。 */
export const guideLabel = '使い方';
export const isGuideHash = (hash: string) => /^#\/guide\/?$/.test(hash);

/** 使い方のチュートリアルを、もう一度見る住所。 */
export const tutorialHash = '#/tutorial';
export const isTutorialHash = (hash: string) => /^#\/tutorial\/?$/.test(hash);

export const adminHash = '#/admin';
export const isAdminHash = (hash: string) => hash === adminHash;

export function sectionFromHash(hash: string): Section {
  if (/^#\/goals(?:\/|$)/.test(hash)) return 'ゴール';
  // 招待を受ける画面（#/join/…）もグループの欄で開く。
  if (/^#\/(?:teams|join)(?:\/|$)/.test(hash)) return 'グループ';
  if (hash === '#/ai') return 'AI の口';
  if (hash === '#/settings' || isAdminHash(hash)) return '設定';
  return '今日のToDo';
}
