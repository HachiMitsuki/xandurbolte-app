import { useEffect, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { dueChipLabel } from './due-view';

const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;

function EditIcon() {
  return <svg className="status-icon" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M10.6 2.9l2.5 2.5-7.2 7.2-3.1.6.6-3.1zM9 4.5L11.5 7" {...stroke} />
  </svg>;
}

function CalendarIcon() {
  return <svg className="status-icon" viewBox="0 0 16 16" aria-hidden="true">
    <rect x="2" y="3.5" width="12" height="10" rx="2" {...stroke} />
    <path d="M5 2v3M11 2v3M2 7h12" {...stroke} />
  </svg>;
}

function showDatePicker(input: HTMLInputElement | null) {
  try { input?.showPicker?.(); } catch { /* 開けないブラウザでは日付を直接入力できる。 */ }
}

export function GoalMarkdown({ body }: { body: string }) {
  return <div className="goal-markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{
    table: ({ children }) => <div className="markdown-table-scroll" tabIndex={0} role="region" aria-label="本文の表（横にスクロールできます）"><table>{children}</table></div>,
  }}>{body}</ReactMarkdown></div>;
}

export function GoalDueDate({ value, busy, onSave }: { value: string | null; busy: boolean; onSave: (value: string | null) => Promise<boolean> }) {
  const [editing, setEditing] = useState(false);
  const typed = useRef(false);
  const savedOrPending = useRef(value ?? '');
  useEffect(() => {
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
  if (editing) return <label className="goal-chip due-chip">期限
    <input ref={showDatePicker} autoFocus type="date" aria-label="期限" min="0001-01-01" max="9999-12-31"
      defaultValue={value ?? ''} disabled={busy}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.currentTarget.value = savedOrPending.current;
          setEditing(false);
        } else if (event.key === 'Enter') {
          event.preventDefault();
          event.currentTarget.blur();
        } else {
          typed.current = true;
        }
      }}
      onClick={() => { typed.current = false; }}
      onChange={(event) => {
        // カレンダーで選んだ日はすぐ保存し、直接入力は Enter か欄を離れるまで待つ。
        const { value, validity } = event.currentTarget;
        if (!typed.current && value && validity.valid) {
          void save(value);
          setEditing(false);
        }
      }}
      onBlur={(event) => {
        if (event.currentTarget.validity.valid) void save(event.currentTarget.value);
        setEditing(false);
      }} />
  </label>;
  return <span className="due-chip">
    <button type="button" className="goal-button goal-chip" disabled={busy} onClick={() => { typed.current = false; setEditing(true); }}>
      {value ? <><CalendarIcon />期限 {dueChipLabel(value)}</> : '＋ 期限を決める'}
    </button>
    {value && <button type="button" className="goal-button clear-date" aria-label="期限を消す" disabled={busy} onClick={() => { void save(''); }}>×</button>}
  </span>;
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
    if (label === '本文') return <div className="goal-editor-display body-display"><button className="goal-button edit-body" disabled={busy} onClick={edit}><EditIcon />直す</button>{children}</div>;
    const control = <button className="inline-edit" disabled={busy} aria-label={`${label}を直す`} onClick={edit}>{children}<span className="edit-hint"><EditIcon />直す</span></button>;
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
