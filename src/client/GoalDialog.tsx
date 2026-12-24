import { useEffect, useId, useRef, type ReactNode } from 'react';

export function GoalDialog({ title, busy, onClose, children }: { title: string; busy: boolean; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog className="goal-dialog" ref={ref} aria-labelledby={titleId} aria-busy={busy}
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}>
    <div className="dialog-heading"><h2 id={titleId}>{title}</h2><button className="goal-button" type="button" aria-label="閉じる" disabled={busy} onClick={onClose}>×</button></div>
    {children}
  </dialog>;
}
