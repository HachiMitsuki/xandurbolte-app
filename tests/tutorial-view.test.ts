import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { markConnectReturn, markSigningReturn, takeConnectReturn } from '../src/client/connect-return';
import { GuideScreen } from '../src/client/GuideScreen';
import { GuideSettings } from '../src/client/GuideSettings';
import { isTutorialHash, sectionFromHash, tutorialHash } from '../src/client/nav-view';
import { TutorialCardContent } from '../src/client/Tutorial';
import { autoStep, cardPosition, goalFromHash, nextTour, readTutorialDone, returnPlace, saveTutorialDone, scrollBlock, startTour, tourTargets,
  tutorialCard, tutorialGoal, type CardContext, type Tour } from '../src/client/tutorial-view';

function memoryStorage() {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, values };
}
const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
const goalId = '11111111-2222-4333-8444-555555555555';
const tour = (step: number, change: Partial<Tour> = {}): Tour => ({ ...startTour(1, step, false, '#/today'), place: '#/somewhere', ...change });

describe('チュートリアルを自動で出す人', () => {
  it('途中の人（1〜5）にだけ、その続きから出す。見終わった人・飛ばした人・前からの人には出さない', () => {
    for (const step of [1, 2, 3, 4, 5]) expect(autoStep(step, false)).toBe(step);
    expect(autoStep(0, false)).toBeNull();
    expect(autoStep(null, false)).toBeNull();
  });
  it('この端末で終えた控えがあれば、サーバーへ届いていなくても出し直さない。控えは人ごと', () => {
    const storage = memoryStorage();
    expect(readTutorialDone(storage, 'a')).toBe(false);
    saveTutorialDone(storage, 'a');
    expect(readTutorialDone(storage, 'a')).toBe(true);
    expect(readTutorialDone(storage, 'b')).toBe(false);
    expect(autoStep(3, true)).toBeNull();
  });
  it('localStorage が使えない・例外を出す端末でも止まらない', () => {
    expect(readTutorialDone(null, 'a')).toBe(false);
    expect(readTutorialDone(broken, 'a')).toBe(false);
    expect(() => saveTutorialDone(broken, 'a')).not.toThrow();
  });
  it('「Claude とつなぐ」の窓は、前から登録している人にだけ出す', () => {
    expect(readFileSync(new URL('../src/client/App.tsx', import.meta.url), 'utf8')).toContain('if (!user || user.tutorial_step !== null || !shouldCheckSetup(');
  });
});

describe('チュートリアルの進み方', () => {
  it('「次へ」と「もどる」は 1〜5 の中で動き、できたことの知らせは消える', () => {
    expect(nextTour(tour(1, { note: 'x' }), { kind: 'next' })).toMatchObject({ step: 2, note: '', place: '' });
    expect(nextTour(tour(5), { kind: 'next' }).step).toBe(5);
    expect(nextTour(tour(3), { kind: 'back' }).step).toBe(2);
    expect(nextTour(tour(1), { kind: 'back' }).step).toBe(1);
  });
  it('実際に作る・入れると次へ進む', () => {
    expect(nextTour(tour(1), { kind: 'goal', id: 'g1', child: false })).toMatchObject({ step: 2, goalId: 'g1', sample: false, note: 'ゴールができました' });
    expect(nextTour(tour(2, { sample: true }), { kind: 'goal', id: 'g2', child: true })).toMatchObject({ step: 3, goalId: 'g2', sample: false, note: '小さなゴールができました' });
    expect(nextTour(tour(2, { goalId: 'g1' }), { kind: 'goal', id: 'g3', child: false })).toMatchObject({ step: 2, goalId: 'g3', place: '#/goals/g3' });
    expect(nextTour(tour(3), { kind: 'today' })).toMatchObject({ step: 4, note: '今日のToDoに入りました' });
  });
  it('案内していない操作では進まない', () => {
    expect(nextTour(tour(4), { kind: 'goal', id: 'g', child: false })).toMatchObject({ step: 4, goalId: null });
    expect(nextTour(tour(2), { kind: 'today' }).step).toBe(2);
  });
  it('つながりの様子と復旧コードは覚えるだけで、画面は動かさない', () => {
    expect(nextTour(tour(4, { connectMissing: true }), { kind: 'connect', view: 'testing' })).toMatchObject({ step: 4, connectView: 'testing', connectMissing: false });
    expect(nextTour(tour(4, { note: 'x' }), { kind: 'connect', view: 'idle' }).note).toBe('x');
    expect(nextTour(tour(4, { note: 'x', connectView: 'code' }), { kind: 'connect', view: 'testing' }).note).toBe('');
    expect(nextTour(tour(5), { kind: 'recovery' })).toMatchObject({ step: 5, recoveryMade: true });
    expect(nextTour(tour(2), { kind: 'place', place: '#/goals/g', goalId: 'g', sample: true })).toMatchObject({ place: '#/goals/g', goalId: 'g', sample: true });
  });
  it('終わったら、招待の人はグループへ、設定から見直した人は設定へ、ほかは今日のToDoへ戻る', () => {
    expect(returnPlace('#/teams/t1', false)).toBe('#/teams/t1');
    expect(returnPlace('#/teams', false)).toBe('#/today');
    expect(returnPlace('#/settings', true)).toBe('#/settings');
    expect(returnPlace('#/settings', false)).toBe('#/today');
    expect(returnPlace(tutorialHash, true)).toBe('#/today');
  });
  it('開くゴールは、自分で作った新しい物が先。無ければ「PCとつなぐ」を例にする', () => {
    const goals = [{ id: 'pc', created_at: '3', completed_at: null }, { id: 'old', created_at: '1', completed_at: null },
      { id: 'new', created_at: '2', completed_at: null }, { id: 'done', created_at: '4', completed_at: '5' }];
    expect(tutorialGoal(goals, 'pc')).toEqual({ id: 'new', sample: false });
    expect(tutorialGoal(goals.slice(0, 1), 'pc')).toEqual({ id: 'pc', sample: true });
    expect(tutorialGoal([], null)).toBeNull();
    expect(goalFromHash('#/goals/abc')).toBe('abc');
    expect(goalFromHash('#/goals')).toBeNull();
  });
});

describe('光らせる場所', () => {
  it('ゴールの操作は個人のゴールの画面でだけ探す（グループの木にも同じボタンがある）', () => {
    expect(tourTargets(1, null, false, '#/goals')).toEqual(['create-goal']);
    expect(tourTargets(1, null, false, '#/teams/t1')).toEqual([]);
    expect(tourTargets(3, null, false, '#/goals/g')).toEqual(['today', 'today-in']);
  });
  it('つなぐ欄は、押す前はボタン、始まったあとは欄の全体。スマホの幅では指示文のボタンを光らせない', () => {
    expect(tourTargets(4, 'idle', false, '')[1]).toBe('connect-copy');
    expect(tourTargets(4, 'idle', true, '')).not.toContain('connect-copy');
    for (const view of ['waiting-machine', 'not-seen', 'testing', 'done', 'failed'] as const) expect(tourTargets(4, view, false, '')).toEqual(['connect']);
  });
  it('候補の名前は、どれも実際の画面に付いている', () => {
    const source = ['GoalTree', 'GoalScreen', 'ConnectPanel', 'ConnectStart', 'AiScreen', 'RecoveryCodeSettings']
      .map((name) => readFileSync(new URL(`../src/client/${name}.tsx`, import.meta.url), 'utf8')).join('\n').match(/data-tour=(?:"[^"]+"|\{[^}]+\})/g)!.join('\n');
    const names = [1, 2, 3, 4, 5].flatMap((step) => tourTargets(step, null, false, '#/goals'));
    expect(names).toHaveLength(11);
    for (const name of names) expect(source).toMatch(new RegExp(`["']${name}["']`));
  });
});

describe('カードの文', () => {
  const base: CardContext = { target: null, connectView: null, connectMissing: false, sample: false, recoveryMade: false, narrow: false };
  const text = (step: number, change: Partial<CardContext> = {}) => { const card = tutorialCard(step, { ...base, ...change }); return `${card.title}|${card.body}|${card.hint}`; };
  it('5 枚の題', () => {
    expect([1, 2, 3, 4, 5].map((step) => tutorialCard(step, base).title))
      .toEqual(['ゴールを作る', '小さなゴールを足す', '今日やる物を選ぶ', 'AI に頼む（使う人だけ）', '復旧コードを控える']);
  });
  it('光る場所が無いときは「光っている」と書かない', () => {
    for (const step of [1, 2, 3, 4, 5]) expect(text(step)).not.toContain('光っている');
    expect(text(1, { target: 'create-goal' })).toContain('光っている「＋ 上のゴール」');
    expect(text(4, { target: 'connect-copy' })).toContain('光っている「指示文をコピー」');
  });
  it('例を見せているとき・もう入っているとき', () => {
    expect(text(2, { sample: true })).toContain('例として');
    expect(text(3, { target: 'today-in' })).toContain('もう今日のToDoに入っています');
  });
  it('メニューの呼び方は、広い画面とスマホの幅で変える', () => {
    expect(text(3)).toContain('左のメニューの「今日のToDo」');
    expect(text(3, { narrow: true })).toContain('下のメニューの「今日」');
  });
  it('AI の画面は、今の様子に合わせる', () => {
    expect(text(4, { target: 'connect-desktop', connectView: 'code' })).toContain('セットアップを始める（パソコン版）');
    expect(text(4, { target: 'connect', connectView: 'code' })).toContain('自分の Claude Code の入力欄に貼って');
    expect(text(4, { target: 'connect', connectView: 'preparing' })).toContain('準備中');
    expect(text(4, { connectMissing: true })).toContain('『PCとつなぐ』ゴールを作る');
    expect(text(4, { target: 'connect', narrow: true, connectView: 'idle' })).toContain('パソコンでこの画面を開いて');
    expect(text(4, { target: 'connect', connectView: 'testing' })).toContain('つながりを確かめています');
    expect(text(4, { target: 'connect', connectView: 'waiting-machine' })).toContain('つながりを確かめています');
    expect(text(4, { target: 'connect', connectView: 'failed' })).toContain('まだつながっていません');
    expect(text(4, { target: 'connect', connectView: 'not-seen' })).toContain('まだつながっていません');
    expect(text(4, { target: 'connect', connectView: 'done' })).toMatch(/^つながりました\|/);
  });
  it('押してほしいボタンがほかにある間は「次へ」を控えめにする', () => {
    const waiting = (step: number, change: Partial<CardContext> = {}) => Boolean(tutorialCard(step, { ...base, ...change }).waiting);
    expect([waiting(1), waiting(2), waiting(3, { target: 'today' }), waiting(4, { target: 'connect-copy' }), waiting(5, { target: 'recovery' })]).toEqual([true, true, true, true, true]);
    expect([waiting(3, { target: 'today-in' }), waiting(4, { target: 'connect', narrow: true }), waiting(4, { target: 'connect', connectView: 'done' }),
      waiting(5, { target: 'recovery-has' }), waiting(5, { recoveryMade: true })]).toEqual([false, false, false, false, false]);
  });
  it('復旧コードは、作る前・作ってある・作った直後で変える', () => {
    expect(text(5, { target: 'recovery' })).toContain('「復旧コードを作る」を押し');
    expect(text(5, { target: 'recovery-has' })).toContain('もう作ってある');
    expect(text(5, { recoveryMade: true })).toContain('この画面を離れると、もう見られません');
  });
  it('どの画面にも「飛ばす」があり、「もどる」は 2 枚目から、最後は「おわる」', () => {
    const noop = () => {};
    const render = (step: number, canGoBack = step > 1, elsewhere = false, note = '') => renderToStaticMarkup(createElement(TutorialCardContent, {
      step, card: tutorialCard(step, base), note, elsewhere, canGoBack, onNext: noop, onBack: noop, onSkip: noop, onEnd: noop, onOpenPlace: noop }));
    for (const step of [1, 2, 3, 4, 5]) {
      expect(render(step)).toContain('飛ばす');
      expect(render(step)).toContain(`${step} / 5`);
      expect(render(step).includes('もどる')).toBe(step > 1);
      expect(render(step).includes('おわる</button>')).toBe(step === 5);
    }
    expect(render(5, false)).not.toContain('もどる');
    expect(render(2, true, true)).toContain('案内の画面へ戻る');
    expect(render(2, true, false, 'ゴールができました')).toContain('ゴールができました');
  });
});

describe('カードの置き場所', () => {
  const card = { width: 360, height: 220 }, wide = { width: 1280, height: 800, bottom: 0 }, phone = { width: 375, height: 667, bottom: 56 };
  const box = (left: number, top: number, width: number, height: number) => ({ left, top, right: left + width, bottom: top + height });
  it('下に入れば下、入らなければ上、どちらもだめなら横', () => {
    expect(cardPosition(box(300, 100, 100, 40), card, wide)).toEqual({ left: 300, top: 150, clear: true });
    expect(cardPosition(box(300, 700, 100, 40), card, wide)).toEqual({ left: 300, top: 470, clear: true });
    expect(cardPosition(box(100, 100, 300, 600), card, wide)).toEqual({ left: 410, top: 100, clear: true });
    expect(cardPosition(box(700, 100, 500, 600), card, wide)).toEqual({ left: 330, top: 100, clear: true });
  });
  it('光る場所が無い・大きすぎるときは右下。スマホの幅でもはみ出さず、下のメニューに隠れない', () => {
    expect(cardPosition(null, card, wide)).toEqual({ left: 908, top: 568, clear: true });
    expect(cardPosition(box(0, 0, 1280, 800), card, wide)).toEqual({ left: 908, top: 568, clear: false });
    expect(cardPosition(null, { width: 351, height: 220 }, phone)).toEqual({ left: 12, top: 379, clear: true });
    expect(cardPosition(box(330, 100, 40, 40), { width: 351, height: 220 }, phone)).toEqual({ left: 12, top: 150, clear: true });
  });
  it('大きい場所は上に寄せ、カードの入る所を空ける', () => {
    expect(scrollBlock(40, 220, wide)).toBe('center');
    expect(scrollBlock(400, 220, wide)).toBe('start');
  });
});

describe('つないだあとに戻る所', () => {
  const at = new Date('2026-12-25T00:00:00.000Z'), later = (minutes: number) => new Date(at.getTime() + minutes * 60_000);
  it('控えたゴールへ 1 回だけ戻る', () => {
    const storage = memoryStorage();
    expect(takeConnectReturn(storage, at)).toBeNull();
    markConnectReturn(storage, goalId, at);
    expect(takeConnectReturn(storage, later(5))).toBe(goalId);
    expect(takeConnectReturn(storage, later(5))).toBeNull();
  });
  it('古い控え・壊れた控え・使えない localStorage では、今までどおり今日のToDoへ', () => {
    const storage = memoryStorage();
    markConnectReturn(storage, goalId, at);
    expect(takeConnectReturn(storage, later(61))).toBeNull();
    for (const text of ['{', 'null', '{"goal":"../x","at":"2026-12-25T00:00:00.000Z"}', `{"goal":"${goalId}"}`, `{"goal":"${goalId}","at":"x"}`]) {
      storage.setItem('xandurbolte.connect-return.v1', text);
      expect(takeConnectReturn(storage, at)).toBeNull();
    }
    expect(takeConnectReturn(null, at)).toBeNull();
    expect(takeConnectReturn(broken, at)).toBeNull();
    expect(() => markConnectReturn(broken, goalId, at)).not.toThrow();
  });
  it('ゴールの画面で署名を始めたときだけ、署名のあとにそのゴールへ戻る', () => {
    const storage = memoryStorage();
    markSigningReturn(storage, `#/goals/${goalId}`, at);
    expect(takeConnectReturn(storage, later(5))).toBe(goalId);
    for (const hash of ['', '#/today', '#/goals', '#/goals/../x', `#/teams/${goalId}/goals/${goalId}`]) {
      markSigningReturn(storage, hash, at);
      expect(takeConnectReturn(storage, at)).toBeNull();
    }
  });
});

describe('もう一度見る入口', () => {
  it('設定と使い方の案内にある', () => {
    const settings = renderToStaticMarkup(createElement(GuideSettings, { onReplay: vi.fn() }));
    expect(settings).toContain('チュートリアルをもう一度見る');
    expect(settings).toContain('href="#/guide"');
    expect(renderToStaticMarkup(createElement(GuideScreen))).toContain(`href="${tutorialHash}"`);
    expect(isTutorialHash('#/tutorial')).toBe(true);
    expect(isTutorialHash('#/tutorials')).toBe(false);
    expect(sectionFromHash(tutorialHash)).toBe('今日のToDo');
  });
});
