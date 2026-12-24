import { useEffect, useState, type ReactNode } from 'react';
import { termsDateText, termsInEffect, termsVersion, usageReviewText } from '../shared/terms';
import { ApiError, termsNoticeApi } from './api';
import { GoalDialog } from './GoalDialog';

export function TermsNoticeText({ termsUrl, now }: { termsUrl: string; now: Date }) {
  return <>
    <p>{termsDateText}から、利用規約とプライバシーの案内が{termsInEffect(now) ? '変わりました' : '変わります'}。</p>
    <p>{usageReviewText}</p>
    <p><a href={termsUrl} target="_blank" rel="noopener noreferrer">全文を読む</a></p>
  </>;
}

/** children は、ほかの窓。重ねると後の窓が知らせを隠すので、知らせが要らないと分かったあとか、閉じたあとに出す。 */
export function TermsNotice({ termsUrl, children }: { termsUrl: string; children?: ReactNode }) {
  const [checked, setChecked] = useState(false);
  const [version, setVersion] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(async () => {
      if (!active) return;
      const notice = await termsNoticeApi.get().catch(() => null);
      if (!active) return;
      if (notice?.show === true && typeof notice.version === 'string') setVersion(notice.version);
      setChecked(true);
    });
    return () => { active = false; };
  }, []);

  if (version === null) return checked ? <>{children}</> : null;
  const close = () => setVersion(null);
  // 画面を開いたまま規約が替わっても、見せていない版に同意したことにしない。
  async function consent() {
    if (busy || version !== termsVersion) return;
    setBusy(true);
    setError('');
    try {
      await termsNoticeApi.consent(termsVersion);
      close();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : '同意を記録できませんでした。もう一度お試しください。');
    } finally { setBusy(false); }
  }

  return <GoalDialog title="規約が変わりました" busy={busy} onClose={close}>
    {version === termsVersion ? <TermsNoticeText termsUrl={termsUrl} now={new Date()} />
      : <p role="alert">規約が新しくなっています。画面を開き直してください。</p>}
    {error && <p className="error-message" role="alert">{error}</p>}
    <div className="goal-actions dialog-actions">
      <button className="goal-button" type="button" disabled={busy} onClick={close}>あとで</button>
      {version === termsVersion && <button className="goal-button primary" type="button" disabled={busy}
        onClick={() => void consent()}>{busy ? '記録しています…' : '同意する'}</button>}
    </div>
  </GoalDialog>;
}
