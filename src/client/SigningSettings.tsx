import { useEffect, useState } from 'react';
import type { OfferSummary } from '../shared/request-signing';
import { ApiError, signingApi } from './api';

const message = (cause: unknown) => cause instanceof ApiError ? cause.message : '通信できませんでした。もう一度お試しください。';

export function SigningSettings() {
  const [required, setRequired] = useState<boolean | null>(null);
  const [offers, setOffers] = useState<OfferSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    setBusy(true);
    setError('');
    void Promise.all([signingApi.get(), signingApi.offers()]).then(([setting, list]) => {
      if (active) { setRequired(setting.required); setOffers(list.offers); }
    }).catch((cause) => { if (active) setError(message(cause)); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [revision]);

  async function change(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }

  return <section className="notification-settings" aria-busy={busy}>
    <h2>依頼の署名</h2>
    <p>署名を求めると、AI からの依頼も返事も、あなたが Windows のパソコン版で中身を見て署名するまで動きません。</p>
    <label><input type="checkbox" disabled={busy || required === null} checked={required ?? false}
      onChange={(event) => {
        const checked = event.target.checked;
        void change(async () => setRequired((await signingApi.set(checked)).required));
      }} /> 依頼に署名を求める</label>
    <p className="field-hint">ここで切っても、受け取り役が署名を求めているパソコンでは、署名のない依頼は動きません。</p>
    <h3>届いている見本</h3>
    <p>受け取るパソコンごとに、署名する端末と指紋が同じか見比べてから許可してください。見本は24時間で消えます。ここで消しても、許可済みの端末は外れません。</p>
    {error && <p role="alert" className="error-message">{error}</p>}
    {required !== null && (offers.length === 0 ? <p>見本はまだありません。</p> :
      <ul>{offers.map((offer) => <li key={offer.id}>
        <strong>{offer.name}</strong><p>指紋　<code>{offer.fingerprint}</code></p>
        <button className="goal-button" disabled={busy} aria-label={offer.name + 'の見本を消す'}
          onClick={() => void change(async () => {
            await signingApi.remove(offer.id);
            setOffers((rows) => rows.filter((row) => row.id !== offer.id));
          })}>見本を消す</button>
      </li>)}</ul>)}
    <button className="goal-button" disabled={busy} onClick={() => setRevision((v) => v + 1)}>更新</button>
  </section>;
}
