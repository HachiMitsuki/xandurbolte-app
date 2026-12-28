import { useEffect, useState } from 'react';
import type { OfferSummary } from '../shared/request-signing';
import { ApiError, signingApi } from './api';
import { androidSigning } from './android-push';
import { desktopHasSetup } from './desktop-connect';
import { isPageHidden } from './polling';

const message = (cause: unknown) => cause instanceof ApiError ? cause.message : '通信できませんでした。もう一度お試しください。';

export function SigningSettings() {
  const [required, setRequired] = useState<boolean | null>(null);
  const [offers, setOffers] = useState<OfferSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  // Android 版の署名の様子（署名に対応していない版・ほかの環境は null）。
  const [phone, setPhone] = useState(() => androidSigning()?.signingState() ?? null);
  useEffect(() => {
    if (!androidSigning()) return;
    // 登録の画面（アプリの中）から戻ったら、鍵の有無と届いた見本を読み直す。
    const sync = () => {
      if (isPageHidden()) return;
      setPhone(androidSigning()?.signingState() ?? null);
      setRevision((v) => v + 1);
    };
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, []);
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
    <div className="section-heading"><h2>依頼の署名</h2>
      <button className="goal-button" disabled={busy} onClick={() => setRevision((v) => v + 1)}>更新</button>
    </div>
    <p>署名を求めると、AI からの依頼も返事も、あなたが Windows のパソコン版か Android 版（Pixel など）で中身を見て署名するまで動きません。</p>
    {desktopHasSetup() && <p className="field-hint">このパソコンで受け取る依頼の署名と照合は、画面右下の時計の近くにある Yuirelay のアイコンを右クリックし、「セットアップ」から入れる・やめる・外すことができます。</p>}
    {phone !== null && <>
      <h3>このスマホ</h3>
      {phone === 'unavailable'
        ? <p className="field-hint">このスマホでは署名できません（鍵を守る専用の部品 StrongBox と、指紋か顔の登録が要ります）。</p>
        : <>
          <p>{phone === 'ready'
            ? 'このスマホは署名の鍵を持っています。指紋を見る・見本を届け直すときは下のボタンから。'
            : '署名の鍵をこのスマホの中に作り、見本をサーバーに届けます。署名するたびに指紋か顔で確かめます。'}</p>
          <button className="goal-button primary" onClick={() => androidSigning()?.openSigner()}>
            {phone === 'ready' ? 'このスマホの署名の鍵を見る' : 'このスマホで署名できるようにする'}</button>
        </>}
    </>}
    <label className="check-row"><input type="checkbox" disabled={busy || required === null} checked={required ?? false}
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
        <button className="goal-button danger" disabled={busy} aria-label={offer.name + 'の見本を消す'}
          onClick={() => void change(async () => {
            await signingApi.remove(offer.id);
            setOffers((rows) => rows.filter((row) => row.id !== offer.id));
          })}>見本を消す</button>
      </li>)}</ul>)}
  </section>;
}
