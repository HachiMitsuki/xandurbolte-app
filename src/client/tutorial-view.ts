import { tutorialSteps } from '../shared/tutorial';
import type { GoalSummary } from '../shared/goals';
import type { ConnectView } from './connect-view';
import type { setupStorage } from './setup-view';

// 使い方のチュートリアルの、画面の部品から切り離した決まり（出す人・進み方・文・カードの置き場所）。

type Store = ReturnType<typeof setupStorage>;
const doneKey = (userId: string) => `xandurbolte.tutorial.v1:${userId}`;
/** この端末で見終わったか飛ばしたか。サーバーへ届かなかったときに、出し直さず送り直すための控え。 */
export function readTutorialDone(storage: Store, userId: string): boolean {
  try { return storage?.getItem(doneKey(userId)) === 'done'; } catch { return false; }
}
export function saveTutorialDone(storage: Store, userId: string): void {
  try { storage?.setItem(doneKey(userId), 'done'); } catch { /* 記憶できなくても画面は止めない */ }
}

const stepKey = (userId: string) => `xandurbolte.tutorial-step.v1:${userId}`;
/** まだサーバーへ届いたと確かめていない番号（1〜5）。無ければ・おかしければ null。 */
export function readPendingStep(storage: Store, userId: string): number | null {
  try {
    const value = storage?.getItem(stepKey(userId)) ?? '';
    return /^[1-9][0-9]*$/.test(value) && Number(value) <= tutorialSteps ? Number(value) : null;
  } catch { return null; }
}
/** null で消す（空文字を入れる）。 */
export function savePendingStep(storage: Store, userId: string, step: number | null): void {
  try { storage?.setItem(stepKey(userId), step === null ? '' : String(step)); } catch { /* 記憶できなくても画面は止めない */ }
}
/** 始めるときに使う控え。サーバーの番号が 0 か null（別の端末で見終わった・前からの人）なら、控えは消して使わない。 */
export function resumeStep(storage: Store, userId: string, saved: number | null): number | null {
  if (saved) return readPendingStep(storage, userId);
  savePendingStep(storage, userId, null);
  return null;
}

export interface Tour {
  /** 始めるたびに変わる番号。同じ画面から始め直しても、行き先を開き直すため。 */
  run: number;
  step: number;
  /** 設定などから、もう一度見ている。どこまで見たかは残さない。 */
  replay: boolean;
  returnTo: string;
  /** 今の画面が案内する場所の住所。まだ決めていない間は空。 */
  place: string;
  goalId: string | null;
  /** 自分で作ったゴールが無いので、「PCとつなぐ」を例に見せている。 */
  sample: boolean;
  /** 直前にできたことの 1 行。 */
  note: string;
  connectView: ConnectView | null;
  /** 「PCとつなぐ」ゴールが無いので、「AI の口」を案内している。 */
  connectMissing: boolean;
  recoveryMade: boolean;
}
export type TutorialEvent =
  | { kind: 'goal'; id: string; child: boolean }
  | { kind: 'today' }
  | { kind: 'connect'; view: ConnectView }
  | { kind: 'recovery' };
type Move = { kind: 'next' } | { kind: 'back' }
  | { kind: 'place'; place: string; goalId?: string; sample?: boolean; connectMissing?: boolean };

/** 自動で出すなら、出す画面の番号。前から登録している人（null）と、見終わった人（0）には出さない。 */
export const autoStep = (step: number | null, doneHere: boolean) => step && !doneHere ? step : null;

export const isTeamHash = (hash: string) => /^#\/teams\/[^/]+/.test(hash);
/** 終わったあとに戻る所。招待で入った人はグループへ、設定から見直した人は設定へ。 */
export const returnPlace = (hash: string, replay: boolean) => isTeamHash(hash) || (replay && hash === '#/settings') ? hash : '#/today';

export function startTour(run: number, step: number, replay: boolean, returnTo: string): Tour {
  return { run, step, replay, returnTo, place: '', goalId: null, sample: false, note: '', connectView: null, connectMissing: false, recoveryMade: false };
}

export function nextTour(tour: Tour, event: TutorialEvent | Move): Tour {
  const to = (step: number, change: Partial<Tour> = {}): Tour => ({ ...tour, step, place: '', note: '', ...change });
  switch (event.kind) {
    case 'next': return tour.step < tutorialSteps ? to(tour.step + 1) : tour;
    case 'back': return tour.step > 1 ? to(tour.step - 1) : tour;
    case 'goal': {
      const goal = { goalId: event.id, sample: false };
      if (tour.step === 1) return to(2, { ...goal, note: 'ゴールができました' });
      if (tour.step === 2) return event.child ? to(3, { ...goal, note: '小さなゴールができました' })
        : { ...tour, ...goal, place: `#/goals/${event.id}` };
      return tour;
    }
    case 'today': return tour.step === 3 ? to(4, { note: '今日のToDoに入りました' }) : tour;
    // つながりの様子が変わったら、前の画面でできたことの知らせは片付ける。
    case 'connect': return { ...tour, connectView: event.view, connectMissing: false, note: tour.connectView && tour.connectView !== event.view ? '' : tour.note };
    case 'recovery': return { ...tour, recoveryMade: true, note: '' };
    case 'place': {
      const { kind: _kind, ...change } = event;
      return { ...tour, ...change };
    }
  }
}

export const goalFromHash = (hash: string) => /^#\/goals\/([^/]+)$/.exec(hash)?.[1] ?? null;
/** 「小さなゴールを足す」「今日やる物を選ぶ」で開くゴール。自分で作った新しい物を先に、無ければ「PCとつなぐ」を例にする。 */
export function tutorialGoal(goals: Pick<GoalSummary, 'id' | 'created_at' | 'completed_at'>[], connectGoalId: string | null) {
  const own = goals.filter((goal) => goal.id !== connectGoalId && !goal.completed_at).sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  if (own) return { id: own.id, sample: false };
  return goals.some((goal) => goal.id === connectGoalId) ? { id: connectGoalId!, sample: true } : null;
}

export type TourTarget = 'create-goal' | 'create-child' | 'today' | 'today-in' | 'connect-desktop' | 'connect-copy' | 'connect'
  | 'connect-restore' | 'recovery-code' | 'recovery' | 'recovery-has';
/** 光らせる場所（data-tour）の候補。画面に見えている最初の物を使う。 */
export function tourTargets(step: number, view: ConnectView | null, narrow: boolean, hash: string): TourTarget[] {
  // グループの木にも同じボタンがあるので、個人のゴールの画面でだけ探す。
  if (step <= 3 && !/^#\/goals(?:\/|$)/.test(hash)) return [];
  if (step === 1) return ['create-goal'];
  if (step === 2) return ['create-child'];
  if (step === 3) return ['today', 'today-in'];
  if (step === 5) return ['recovery-code', 'recovery', 'recovery-has'];
  if (view && ['waiting-machine', 'not-seen', 'testing', 'done', 'failed'].includes(view)) return ['connect'];
  // 指示文はパソコンの AI に貼る物なので、スマホの幅では押す所を光らせない。
  if (narrow || view === 'code') return ['connect-desktop', 'connect', 'connect-restore'];
  return ['connect-desktop', 'connect-copy', 'connect', 'connect-restore'];
}

export interface CardContext extends Pick<Tour, 'connectView' | 'connectMissing' | 'sample' | 'recoveryMade'> {
  target: TourTarget | null;
  narrow: boolean;
}
export interface TutorialCard {
  title: string; body: string; hint: string;
  /** この画面で押してほしいボタンがほかにある。「次へ」を控えめな色にして、どちらを押すか迷わないようにする。 */
  waiting?: boolean;
}

export function tutorialCard(step: number, { target, connectView, connectMissing, sample, recoveryMade, narrow }: CardContext): TutorialCard {
  const lit = target ? '光っている' : '';
  const menu = narrow ? '下のメニュー' : '左のメニュー';
  const example = '例として、はじめからある「PCとつなぐ」のゴールを開いています。';
  if (step === 1) return {
    title: 'ゴールを作る',
    body: `ゴールには、「こうなったらうれしい」を書きます。${lit}「＋ 上のゴール」（いちばん大きなゴール）を押し、名前を書いて「作る」を押してください。`,
    hint: '例: 部屋がすっきり片付いている。あとで作るなら「次へ」。', waiting: true,
  };
  if (step === 2) return {
    title: '小さなゴールを足す',
    body: `大きなゴールは、下に小さなゴールを足すと進めやすくなります。${lit}「＋ 子ゴール」を押すと足せます。`,
    hint: `${sample ? example : '例: 机の上を片付ける。'}あとで足すなら「次へ」。`, waiting: true,
  };
  if (step === 3) {
    const listed = `入れた物は、${menu}の「${narrow ? '今日' : '今日のToDo'}」に並びます。`;
    return {
      title: '今日やる物を選ぶ',
      body: target === 'today-in' ? `このゴールは、もう今日のToDoに入っています。${listed}`
        : `今日やるゴールを開いて、${lit}「今日のToDoに入れる」を押します。${listed}`,
      hint: target === 'today-in' ? '' : `${sample ? example : ''}あとで選ぶなら「次へ」。`, waiting: target !== 'today-in',
    };
  }
  if (step === 4) return connectCard();
  return {
    title: '復旧コードを控える',
    body: recoveryMade ? 'コードができました。この画面を離れると、もう見られません。控え終わったら「おわる」を押してください。'
      : target === 'recovery-has' ? 'パスワードを忘れたとき、このコードで新しいパスワードに変えられます。もう作ってあるので、控えた紙などが手元にあるかを確かめてください。'
        : 'パスワードを忘れたとき、このコードで新しいパスワードに変えられます。今のパスワードを入れて「復旧コードを作る」を押し、出たコードを紙などに控えてください。',
    hint: recoveryMade ? '' : `困ったときは、${narrow ? '画面の上' : '左のメニュー'}の「使い方」を開いてください。このチュートリアルも、「設定」のいちばん上からもう一度見られます。`,
    waiting: !recoveryMade && target !== 'recovery-has',
  };

  function connectCard(): TutorialCard {
    if (connectView === 'done') return { title: 'つながりました', hint: '',
      body: 'パソコンの AI とつながりました。ゴールの画面の下のほうにある「Claude に頼む」から、仕事を頼めます。' };
    if (connectView === 'waiting-machine' || connectView === 'testing') return { title: 'つながりを確かめています', hint: '',
      body: `パソコンが見つかりました。1〜2 分で、${lit}欄が緑の「つながりました」に変わります。待たずに「次へ」を押してもかまいません。` };
    if (connectView === 'not-seen' || connectView === 'failed') return { title: 'まだつながっていません', hint: '',
      body: `${lit}欄に、見るところが書いてあります。あとで直すなら「次へ」を押してください。` };
    const how = connectMissing ? 'つなぐときは、この画面の「『PCとつなぐ』ゴールを作る」から始めます。'
      : target === 'connect-desktop' ? 'つなぐときは、光っている「セットアップを始める（パソコン版）」を押し、出てくる案内に沿って進めます。'
        : connectView === 'preparing' ? '今はまだ準備中なので、あとでつないでください。'
          : narrow ? 'つなぐ操作は、パソコンでこの画面を開いて行います。'
            : connectView === 'code' ? 'コピーした文を、自分の Claude Code の入力欄に貼って送ってください。つながると、この欄が変わります。'
              : `つなぐときは、${lit}「指示文をコピー」から始めます。`;
    return { title: 'AI に頼む（使う人だけ）',
      body: `パソコンの AI（Claude Code など）とつなぐと、ゴールの画面から仕事を頼めます。${how}`,
      hint: `使わない人と、あとでつなぐ人は「次へ」。${connectMissing ? '' : `この画面は、${menu}の「ゴール」にある「PCとつなぐ」から、いつでも開けます。`}`,
      waiting: target === 'connect-desktop' || target === 'connect-copy' };
  }
}

export interface Box { left: number; top: number; right: number; bottom: number }
interface Size { width: number; height: number }
/** 見えている広さ。bottom は、スマホの下のメニューに隠れる高さ。 */
export interface View extends Size { bottom: number }
const edge = 12, gap = 10;

/** カードを置く所。光る場所に重ならない所を下・上・右・左の順に探し、無ければ画面の右下（狭い画面では下）に重ねて置く（clear が false）。 */
export function cardPosition(target: Box | null, card: Size, view: View): { left: number; top: number; clear: boolean } {
  const floor = view.height - view.bottom - edge;
  const x = (left: number) => Math.max(edge, Math.min(left, view.width - card.width - edge));
  const y = (top: number) => Math.max(edge, Math.min(top, floor - card.height));
  const corner = { left: x(view.width), top: y(view.height), clear: !target };
  if (!target) return corner;
  const below = target.bottom + gap, above = target.top - gap - card.height;
  if (below >= edge && below + card.height <= floor) return { left: x(target.left), top: below, clear: true };
  if (above >= edge && target.top <= floor) return { left: x(target.left), top: above, clear: true };
  const right = target.right + gap, left = target.left - gap - card.width;
  if (right + card.width <= view.width - edge) return { left: right, top: y(target.top), clear: true };
  if (left >= edge) return { left, top: y(target.top), clear: true };
  return corner;
}
/** 光る場所を画面のどこへ送るか。真ん中に置くとカードが入らない大きさなら、上に寄せる。 */
export const scrollBlock = (targetHeight: number, cardHeight: number, view: View): 'center' | 'start' =>
  (view.height - view.bottom - targetHeight) / 2 < cardHeight + gap + edge ? 'start' : 'center';
