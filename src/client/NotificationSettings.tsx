import { useEffect, useState } from 'react';
import { androidTokenEvent, type PushStatus } from '../shared/push';
import { androidBridge } from './android-push';
import { pushApi } from './api';
import { isPageHidden } from './polling';

export function NotificationSettings() {
  const [status, setStatus] = useState<PushStatus | null>(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');
  const [revision, setRevision] = useState(0);
  const bridge = androidBridge();
  const android = !!bridge;

  useEffect(() => {
    let active = true;
    void pushApi.status().then((data) => {
      if (active) { setStatus(data); setError(false); }
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [revision]);

  useEffect(() => {
    if (!android) return;
    const refresh = () => { if (!isPageHidden()) setRevision((value) => value + 1); };
    window.addEventListener('focus', refresh);
    window.addEventListener(androidTokenEvent, refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      window.removeEventListener(androidTokenEvent, refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [android]);

  async function test() {
    setBusy(true);
    setResult('');
    try {
      const { sent, failed, reason } = await pushApi.test();
      setResult(`${sent} 台に送りました。${failed} 台に送れませんでした。${reason ? '通知の設定と端末の登録を確認してください。' : ''}`);
      setRevision((value) => value + 1);
    } catch { setResult('通知を試せませんでした。もう一度お試しください。'); }
    finally { setBusy(false); }
  }

  return <section className="notification-settings">
    <div className="section-heading"><h2>スマホへの通知</h2>
      <button className="goal-button" onClick={() => setRevision((value) => value + 1)}>更新</button>
    </div>
    {bridge ? <>
      <h3>このスマホ</h3>
      <p>アプリの通知設定　{bridge.pushConfigured() ? 'あり' : 'なし'}<br />
        通知の許可　{bridge.notificationsEnabled() ? 'あり' : 'なし'}<br />
        通知の受け取りに必要な番号　{bridge.pushToken() ? '取得済み' : '未取得'}</p>
      <div className="notice-actions">
        <button className="goal-button" onClick={() => bridge.requestNotificationPermission()}>通知を許可する</button>
        <button className="goal-button" onClick={() => bridge.openNotificationSettings()}>スマホの通知の設定を開く</button>
        <button className="goal-button primary" disabled={busy} onClick={test}>通知を試す</button>
      </div>
      <p role="status">{busy ? '送っています…' : result}</p>
    </> : <p>通知は Android 版のアプリで受け取れます。</p>}
    {error ? <p role="alert">通知の設定を読み込めませんでした。</p> : !status ? <p>読み込んでいます…</p> : <>
      <p>サーバーに通知用の鍵が{status.configured ? '入っています' : '入っていません'}。</p>
      <h3>登録されている端末</h3>
      {!status.devices.length && <p>まだありません。</p>}
      <ul>{status.devices.map((device) => <li key={device.id}>
        <strong>Android</strong>　登録日時　{new Date(device.created_at).toLocaleString('ja-JP')}<br />
        最後に送った日時　{device.last_sent_at ? new Date(device.last_sent_at).toLocaleString('ja-JP') : 'まだ送っていません'}
        {device.disabled_at && <p>通知を停止中（{device.disabled_reason === 'removed' ? '登録を解除しました'
          : device.disabled_reason === 'unregistered' ? 'この端末にはもう届けられません' : '理由は不明です'}）</p>}
      </li>)}</ul>
    </>}
  </section>;
}
