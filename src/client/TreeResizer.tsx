import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { clampTreeWidth, maxTreeWidth, minTreeWidth, readTreeWidth } from './tree-width';

const key = 'goals.tree-width';

export function TreeResizer() {
  const bar = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x: number; width: number; original: string } | null>(null);
  const [range, setRange] = useState({ now: minTreeWidth, max: minTreeWidth });

  function measure() {
    const node = bar.current!;
    const max = maxTreeWidth(node.parentElement!.clientWidth);
    const now = node.offsetWidth ? node.previousElementSibling!.getBoundingClientRect().width : minTreeWidth;
    setRange({ now: Math.round(now), max });
  }

  function showWidth(value: string) {
    const { style } = bar.current!.parentElement!;
    if (style.getPropertyValue('--tree-width') === value) return;
    style.setProperty('--tree-width', value);
    measure();
  }

  function resize(width: number | null, save: boolean) {
    const value = width === null ? null : clampTreeWidth(width, bar.current!.parentElement!.clientWidth);
    const start = drag.current;
    // 窓の端で動かなかったときや元の位置に戻ったときは、広い窓での設定を残す。
    if (value === (start?.width ?? range.now)) {
      if (start) showWidth(start.original);
      return;
    }
    showWidth(value === null ? '' : value + 'px');
    if (!save) return;
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, String(value));
    } catch { /* 保存できなくても、この画面では幅を変えられる。 */ }
  }

  function stop(e: PointerEvent<HTMLDivElement>, cancel: boolean) {
    const start = drag.current;
    if (start?.id !== e.pointerId) return;
    // 動かさずに離したときは何も変えない（掴んでいる間に窓の幅が変わっても、覚えた幅を失わないように）。
    if (cancel || e.clientX === start.x) showWidth(start.original);
    else resize(start.width + e.clientX - start.x, true);
    drag.current = null;
    e.currentTarget.classList.remove('dragging');
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  }

  useLayoutEffect(() => {
    const node = bar.current!, screen = node.parentElement!;
    try {
      const saved = readTreeWidth(localStorage.getItem(key));
      if (saved !== null) screen.style.setProperty('--tree-width', saved + 'px');
    } catch { /* 読めないときはふだんの幅にする。 */ }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(screen);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  return <div ref={bar} className="tree-resizer" role="separator" aria-orientation="vertical" aria-label="ゴールの木の幅"
    tabIndex={0} aria-valuemin={minTreeWidth} aria-valuemax={range.max} aria-valuenow={range.now}
    title="つまむか ← → で幅を変える（2 回押すか Enter で元に戻る）"
    onPointerDown={(e) => {
      if (e.button !== 0 || drag.current) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      e.currentTarget.classList.add('dragging');
      const original = e.currentTarget.parentElement!.style.getPropertyValue('--tree-width');
      drag.current = { id: e.pointerId, x: e.clientX, width: range.now, original };
    }}
    onPointerMove={(e) => {
      const start = drag.current;
      if (start?.id !== e.pointerId) return;
      if ((e.buttons & 1) === 0) stop(e, false);
      else resize(start.width + e.clientX - start.x, false);
    }}
    onPointerUp={(e) => stop(e, false)}
    onPointerCancel={(e) => stop(e, true)}
    onLostPointerCapture={(e) => stop(e, true)}
    onDoubleClick={() => resize(null, true)}
    onKeyDown={(e) => {
      if (drag.current || !['ArrowLeft', 'ArrowRight', 'Enter'].includes(e.key)) return;
      e.preventDefault();
      resize(e.key === 'Enter' ? null : range.now + (e.key === 'ArrowLeft' ? -24 : 24), true);
    }} />;
}
