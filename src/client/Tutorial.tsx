import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { tutorialSteps } from '../shared/tutorial';
import { cardPosition, scrollBlock, tourTargets, tutorialCard, type Box, type Tour, type TourTarget, type TutorialCard } from './tutorial-view';

/** 光る場所が見つからないとき、画面の読み込みを待つ長さ。 */
const patience = 1200;
/** 見つけたあと、画面の残りが読み込まれて送れるようになるのを待つ長さ。これを過ぎたら、人のスクロールに任せる。 */
const settling = 2000;

interface Spot {
  target: TourTarget | null;
  ring: Box | null;
  card: { left: number; top: number } | null;
  narrow: boolean;
  /** 別の画面へ移っていて、案内する場所が見えない。 */
  elsewhere: boolean;
  /** 「ゴールを作る」などの窓が開いている間は隠す。 */
  covered: boolean;
}
const hidden: Spot = { target: null, ring: null, card: null, narrow: false, elsewhere: false, covered: false };

function visibleTarget(names: TourTarget[]) {
  for (const name of names) {
    const element = document.querySelector(`[data-tour="${name}"]`);
    if (element && element.getClientRects().length > 0) return { name, element };
  }
  return null;
}
/** 光る枠。復旧コードの箱だけは字が端まであるので、広めに囲む。 */
function boxOf({ name, element }: { name: TourTarget; element: Element }): Box {
  const { left, top, right, bottom } = element.getBoundingClientRect(), pad = name === 'recovery-code' ? 12 : 4;
  return { left: left - pad, top: top - pad, right: right + pad, bottom: bottom + pad };
}

interface Actions { onNext: () => void; onBack: () => void; onSkip: () => void; onEnd: () => void; onOpenPlace: () => void }

export function TutorialCardContent({ step, card, note, elsewhere, canGoBack, nextRef, onNext, onBack, onSkip, onEnd, onOpenPlace }: Actions & {
  step: number; card: TutorialCard; note: string; elsewhere: boolean; canGoBack: boolean; nextRef?: React.Ref<HTMLButtonElement>;
}) {
  const last = step === tutorialSteps;
  return <>
    <div className="tour-top"><span aria-label={`${tutorialSteps} 枚のうち ${step} 枚目`}>{step} / {tutorialSteps}</span>
      <button type="button" className="tour-skip" onClick={onSkip}>飛ばす</button></div>
    <h2 id="tour-title">{card.title}</h2>
    {note && <p className="tour-note" role="status"><span aria-hidden="true">✓ </span>{note}</p>}
    <p id="tour-body">{card.body}</p>
    {elsewhere && <p className="tour-elsewhere">いま別の画面が開いています。<button type="button" className="goal-button" onClick={onOpenPlace}>案内の画面へ戻る</button></p>}
    {card.hint && !elsewhere && <p className="muted">{card.hint}</p>}
    <div className="goal-actions tour-actions">
      {canGoBack && <button type="button" className="goal-button" onClick={onBack}>もどる</button>}
      <button type="button" className={card.waiting || elsewhere ? 'goal-button' : 'goal-button primary'} ref={nextRef} onClick={last ? onEnd : onNext}>{last ? 'おわる' : '次へ'}</button>
    </div>
  </>;
}

/**
 * 使い方のチュートリアル。実際のボタンを光らせ、そのそばにカードを出す。下の画面はふつうに押せる（窓で塞がない）。
 * 場所は画面の読み込みやスクロールで動くので、短い間隔で見直して追いかける。
 */
export function Tutorial({ tour, ...actions }: Actions & { tour: Tour }) {
  const { step, connectView, place } = tour;
  const card = useRef<HTMLDivElement>(null), next = useRef<HTMLButtonElement>(null);
  const [spot, setSpot] = useState(hidden);
  const shown = useRef(''), focused = useRef(''), lostAt = useRef<number | null>(null), foundAt = useRef(0);
  const key = `${tour.run}:${step}`;

  function look() {
    if (!card.current) return;
    const narrow = window.innerWidth <= 768;
    const tabs = narrow ? document.querySelector('.sidebar nav')?.getBoundingClientRect().height ?? 0 : 0;
    const view = { width: document.documentElement.clientWidth, height: window.innerHeight, bottom: tabs };
    const size = { width: card.current.offsetWidth, height: card.current.offsetHeight };
    const covered = document.querySelector('dialog[open]') !== null;
    const found = visibleTarget(tourTargets(step, connectView, narrow, window.location.hash));
    if (found && !covered) {
      const fresh = shown.current !== `${key}:${found.name}`;
      if (fresh) { shown.current = `${key}:${found.name}`; foundAt.current = Date.now(); }
      if (fresh || (Date.now() - foundAt.current < settling && !cardPosition(boxOf(found), size, view).clear)) {
        found.element.scrollIntoView({ block: scrollBlock(found.element.getBoundingClientRect().height, size.height, view), behavior: 'auto' });
      }
    }
    if (found) lostAt.current = null;
    else lostAt.current ??= Date.now();
    const waiting = lostAt.current !== null && Date.now() - lostAt.current < patience;
    const ring = found ? boxOf(found) : null;
    const elsewhere = !found && !waiting && place !== '' && window.location.hash !== place;
    setSpot((before) => {
      const after: Spot = waiting ? { ...before, ring: null, narrow, covered }
        : { target: found?.name ?? null, ring, card: cardPosition(ring, size, view), narrow, elsewhere, covered };
      return JSON.stringify(after) === JSON.stringify(before) ? before : after;
    });
  }
  // 文の長さが変わるとカードの高さも変わるので、描き直すたびに置き直す。
  useLayoutEffect(look);
  useEffect(() => {
    const timer = window.setInterval(look, 200);
    window.addEventListener('scroll', look, true);
    window.addEventListener('resize', look);
    return () => { window.clearInterval(timer); window.removeEventListener('scroll', look, true); window.removeEventListener('resize', look); };
  });

  const visible = spot.card !== null && !spot.covered;
  // キーボードだけでも進めるように、画面が変わるたびに「次へ」を選んでおく。
  useEffect(() => {
    if (!visible || focused.current === key) return;
    focused.current = key;
    next.current?.focus({ preventScroll: true });
  }, [visible, key]);

  const { onSkip } = actions;
  useEffect(() => {
    const pressed = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || document.querySelector('dialog[open]')) return;
      if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]')) return;
      onSkip();
    };
    document.addEventListener('keydown', pressed);
    return () => document.removeEventListener('keydown', pressed);
  }, [onSkip]);

  return <>
    {spot.ring && !spot.covered && <div className="tour-ring" aria-hidden="true" style={{ left: spot.ring.left, top: spot.ring.top,
      width: spot.ring.right - spot.ring.left, height: spot.ring.bottom - spot.ring.top }} />}
    <div className="tour-card" role="dialog" aria-labelledby="tour-title" aria-describedby="tour-body" ref={card}
      style={{ left: spot.card?.left ?? 0, top: spot.card?.top ?? 0, visibility: visible ? 'visible' : 'hidden' }}>
      <TutorialCardContent step={step} card={tutorialCard(step, { ...tour, target: spot.target, narrow: spot.narrow })} note={tour.note}
        elsewhere={spot.elsewhere} canGoBack={step > 1 && !tour.recoveryMade} nextRef={next} {...actions} />
    </div>
  </>;
}
