import { useEffect, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

export function GoalMarkdown({ body }: { body: string }) {
  return <div className="goal-markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{
    table: ({ children }) => <div className="markdown-table-scroll" tabIndex={0} role="region" aria-label="本文の表（横にスクロールできます）"><table>{children}</table></div>,
  }}>{body}</ReactMarkdown></div>;
}

export function GoalDueDate({ value, busy, onSave }: { value: string | null; busy: boolean; onSave: (value: string | null) => Promise<boolean> }) {
  const [draft, setDraft] = useState(value ?? '');
  const savedOrPending = useRef(value ?? '');
  useEffect(() => {
    setDraft(value ?? '');
    savedOrPending.current = value ?? '';
  }, [value]);
  async function save(next: string) {
    if (next === savedOrPending.current) return;
    const previous = savedOrPending.current;
    savedOrPending.current = next;
    let saved = false;
    try { saved = await onSave(next || null); }
    finally {
      if (!saved && savedOrPending.current === next) savedOrPending.current = previous;
    }
  }
  return <label className="goal-chip due-chip">期限 <input type="date" aria-label="期限" min="0001-01-01" max="9999-12-31" value={draft} disabled={busy}
    onChange={(event) => {
      const next = event.target.value;
      setDraft(next);
      if (next && event.target.validity.valid) void save(next);
    }} onBlur={(event) => {
      if (event.target.validity.valid) void save(event.target.value);
    }} /></label>;
}

interface Props {
  label: string;
  value: string;
  max: number;
  multiline?: boolean;
  required?: boolean;
  busy: boolean;
  children: ReactNode;
  onSave: (value: string) => Promise<boolean>;
  /** true なら「直す」を出さず、中身だけを見せる（グループの見るだけの人）。省略時は今までどおり。 */
  readOnly?: boolean;
}

export function GoalEditor({ label, value, max, multiline, required, busy, children, onSave, readOnly }: Props) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  if (readOnly) return <div className={label === '本文' ? 'goal-editor-display body-display' : 'goal-editor-display'}>{label === '名前' ? <h1>{children}</h1> : children}</div>;
  if (!editing) {
    const edit = () => { setDraft(value); setEditing(true); };
    if (label === '本文') return <div className="goal-editor-display body-display"><button className="goal-button edit-body" disabled={busy} onClick={edit}>直す</button>{children}</div>;
    const control = <button className="inline-edit" disabled={busy} aria-label={`${label}を直す`} onClick={edit}>{children}<span className="edit-hint">直す</span></button>;
    return <div className="goal-editor-display">{label === '名前' ? <h1>{control}</h1> : control}</div>;
  }
  const length = [...(required ? draft.trim() : draft)].length;
  const valid = length <= max && (!required || length > 0);
  return <form className="goal-editor" onSubmit={(event) => { event.preventDefault(); if (valid && !busy) void onSave(draft).then((saved) => { if (saved) setEditing(false); }); }}>
    <label>{label}
      {multiline ? <textarea autoFocus rows={label === '本文' ? 16 : 4} value={draft} onChange={(event) => setDraft(event.target.value)} disabled={busy} />
        : <input autoFocus value={draft} onChange={(event) => setDraft(event.target.value)} required={required} disabled={busy} />}
    </label>
    <div className="editor-footer"><span className={valid ? 'muted' : 'error-message'}>{length.toLocaleString()} / {max.toLocaleString()}文字</span>
      <div className="goal-actions"><button className="goal-button primary" disabled={busy || !valid}>保存</button><button className="goal-button" type="button" disabled={busy} onClick={() => setEditing(false)}>やめる</button></div>
    </div>
  </form>;
}
