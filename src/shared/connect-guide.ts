/**
 * 「つなぐ」の案内の文。「PCとつなぐ」パネル・「パソコンを足す」・はじめの窓・「PCとつなぐ」ゴールの本文で、同じ言い方にそろえる。
 *
 * 指示文を貼る先は Claude Code だけ。Codex の人には、Windows のパソコン版の「セットアップを始める」（2026-12-27 までは「このパソコンで受け取る」）だけを案内する。
 * 2026-12-18 の試し（Claude Code の無い Windows サンドボックス・Codex 0.179.0）で、Codex に指示文を貼る道は
 * Codex 側に 2 回止められ（Windows の守りが外へのダウンロードを止め、外しても AI が常駐ソフトを断った）、
 * パソコン版のボタンの道は通ったため（はちみつきさんの判断「指示文が失敗するなら、その項目を消せばいい」）。
 * Mac にはパソコン版が無いので、Codex だけの Mac はつなぐ道が無い。そのことは隠さずに書く。
 */

/** パソコン版の中だけに出るボタンの名前。 */
export const desktopButtonLabel = 'セットアップを始める';

/** 指示文の道の 1 行目（パソコンを足すときも同じ手順）。 */
export const pasteLead = '① 下のボタンで指示文をコピー　② 自分の Claude Code に貼る。AI が受け取り役を入れます（PowerShell を開く必要はありません）。';

/** 指示文をコピーできたとき。forOther は「パソコンを足す」（足したいパソコンで貼る）。 */
export const copiedNote = (forOther = false) =>
  `コピーしました。${forOther ? '足したいパソコン' : '自分'}の Claude Code に貼ってください（Codex には貼らないでください）。`;

/** パソコン版の中で、ボタンの下に出す文。 */
export const desktopSetupNote =
  '受け取り役・依頼の署名・照合を、順番に入れます。コマンドは打ちません。あなたがするのは、Claude へのログインと、Windows Hello（PIN・指紋・顔）の確認だけです。途中で閉じても、続きから始められます。Codex を使う人もこちらです（照合は Codex では使えません）。';

/** 前のパソコン版（0.3 まで）の中で出す文。署名と照合は入らないので、入ると書かない。 */
export const desktopButtonNote =
  'パソコン版が、このパソコンに受け取り役を入れます。Codex を使う人はこちらです（Claude Code が無く Codex があるパソコンでは、依頼を Codex で動かします）。PowerShell は開きません。';

/** Codex に指示文を貼らない理由。 */
export const codexPasteStopped = 'Codex に指示文を貼ると、Codex の安全の仕組みに止められて入れられません';

/** Mac で Codex だけの人には、いまはつなぐ道が無い。 */
export const codexMacNote = 'Mac にはパソコン版が無いので、Codex だけの Mac はいまはつなげません（Claude Code を入れれば、指示文でつなげます）。';

/** ふつうのブラウザで開いているとき（ボタンが出ない）の、Codex の人への案内。 */
export const codexBrowserNote =
  `Codex を使う人は、指示文ではなく、Windows のパソコン版でこの画面を開き「${desktopButtonLabel}」を押してください（${codexPasteStopped}）。${codexMacNote}`;

/** 「パソコンを足す」の 2 つ目の手順（パソコン版のボタン）。 */
export const addByDesktopStep =
  `足したいパソコンでパソコン版（Windows）を開き、この画面の「${desktopButtonLabel}」を押す。Codex を使うパソコンは、こちらだけです（${codexPasteStopped}）。`;
