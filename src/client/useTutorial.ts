import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionUser } from '../shared/auth';
import { connectApi, goalApi, tutorialApi } from './api';
import { setupStorage } from './setup-view';
import { createTutorialSaver } from './tutorial-save';
import { autoStep, goalFromHash, isTeamHash, nextTour, readTutorialDone, resumeStep, returnPlace, saveTutorialDone, startTour, tutorialGoal,
  type Tour, type TutorialEvent } from './tutorial-view';

/** 戻るボタンに履歴を積まずに、画面を移す。 */
function open(place: string) {
  if (place && window.location.hash !== place) window.location.replace(place);
}

/** 今の画面が案内する場所を決める。決められないときも、近い画面を開いて止まらない。 */
async function findPlace(tour: Tour, connectGoalId: string | null) {
  if (tour.step === 1) return { place: '#/goals' };
  if (tour.step === 5) return { place: '#/settings' };
  if (tour.step === 4) {
    const id = await connectApi.status().then((status) => status.goal_id).catch(() => connectGoalId);
    return id ? { place: `#/goals/${id}`, connectMissing: false } : { place: '#/ai', connectMissing: true };
  }
  const shown = goalFromHash(window.location.hash);
  if (shown && shown !== connectGoalId) return { place: `#/goals/${shown}`, goalId: shown, sample: false };
  if (tour.goalId) return { place: `#/goals/${tour.goalId}` };
  const goal = await goalApi.list().then(({ goals }) => tutorialGoal(goals, connectGoalId)).catch(() => null);
  return goal ? { place: `#/goals/${goal.id}`, goalId: goal.id, sample: goal.sample } : { place: '#/goals' };
}

/**
 * 使い方のチュートリアルの進み具合。ready は、始めてよいとき（「PCとつなぐ」ゴールの用意が済み、招待や案内の画面でない）。
 * requested は、住所 #/tutorial で「見たい」と頼まれたとき。
 */
export function useTutorial(user: SessionUser | null, { ready, requested, onStep }: {
  ready: boolean; requested: boolean; onStep: (step: number) => void;
}) {
  const [tour, setTour] = useState<Tour | null>(null);
  const [notice, setNotice] = useState('');
  const runs = useRef(0);
  const [saver] = useState(() => createTutorialSaver(tutorialApi.save, setupStorage()));
  const userId = user?.id, saved = user?.tutorial_step ?? null, connectGoalId = user?.connect_goal_id ?? null;

  function start(step: number, replay: boolean, returnTo: string) {
    setNotice('');
    setTour(startTour(++runs.current, step, replay, returnTo));
  }
  function save(step: number) {
    onStep(step);
    // 届かなくても使い続けられる。端末の控えと「済み」の印で、次に開いたときに送り直す。
    if (userId) saver.save(userId, step);
  }

  useEffect(() => { saver.setUser(userId ?? null); setTour(null); setNotice(''); }, [userId]);

  useEffect(() => {
    if (!userId || !ready || (tour && !requested)) return;
    const doneHere = readTutorialDone(setupStorage(), userId);
    if (saved && doneHere) save(0);
    const pending = resumeStep(setupStorage(), userId, saved);
    const step = autoStep(pending ?? saved, doneHere);
    if (pending && step) save(step);
    if (step || requested) start(step ?? 1, step === null, returnPlace(window.location.hash, step === null));
  }, [userId, saved, ready, requested]);

  useEffect(() => {
    if (!tour) return;
    let active = true;
    void findPlace(tour, connectGoalId).then((found) => {
      if (!active) return;
      open(found.place);
      setTour((current) => current && nextTour(current, { kind: 'place', ...found }));
    });
    return () => { active = false; };
  }, [tour?.run, tour?.step]);

  useEffect(() => {
    if (tour && !tour.replay && tour.step !== saved) save(tour.step);
  }, [tour?.run, tour?.step]);

  const report = useCallback((event: TutorialEvent) => setTour((current) => current && nextTour(current, event)), []);

  function finish(skipped: boolean) {
    if (!tour || !userId) return;
    if (!tour.replay) {
      saveTutorialDone(setupStorage(), userId);
      save(0);
      if (skipped) setNotice('チュートリアルを閉じました。「設定」の「使い方」から、いつでももう一度見られます。');
    }
    setTour(null);
    // 作ったばかりの復旧コードは、画面を離れると二度と見られないので動かさない。
    if (!tour.recoveryMade && (!skipped || isTeamHash(tour.returnTo))) open(tour.returnTo);
    document.getElementById('main')?.focus({ preventScroll: true });
  }

  return {
    tour, notice, report,
    closeNotice: () => setNotice(''),
    openPlace: () => open(tour?.place ?? ''),
    next: () => setTour((current) => current && nextTour(current, { kind: 'next' })),
    back: () => setTour((current) => current && nextTour(current, { kind: 'back' })),
    skip: () => finish(true),
    end: () => finish(false),
    /** 途中の人が押したら、その続きの扱いのまま 1 枚目から。終わった人には、記録を変えずに見せる。 */
    replay: () => start(1, tour ? tour.replay : !saved, tour?.returnTo ?? returnPlace(window.location.hash, true)),
  };
}
