import { guideHash } from './nav-view';

/** 設定のいちばん上。チュートリアルと案内を、ログインしたあとからも開けるようにする。 */
export function GuideSettings({ onReplay }: { onReplay: () => void }) {
  return <section className="notification-settings" aria-labelledby="guide-settings-title">
    <div className="section-heading"><h2 id="guide-settings-title">使い方</h2></div>
    <p>はじめに出るチュートリアルと、はじめ方からやめ方までの案内があります。案内は、メニューの「使い方」（スマホでは画面の上）からも開けます。</p>
    <div className="goal-actions">
      <button type="button" className="goal-button" onClick={onReplay}>チュートリアルをもう一度見る</button>
      <a className="goal-button" href={guideHash} target="_blank" rel="noopener noreferrer">使い方の案内を読む</a>
    </div>
  </section>;
}
