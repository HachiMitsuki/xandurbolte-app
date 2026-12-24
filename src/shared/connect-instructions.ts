import { codexMacNote, desktopButtonLabel } from './connect-guide';

/** receiver.json（受け取り役の配布の目録）の形。files は片方だけのこともある。 */
export interface ReceiverFile { file: string; sha256: string }
export interface ReceiverManifest {
  version: string;
  files: { 'windows-x64'?: ReceiverFile; 'macos-universal'?: ReceiverFile };
}
export interface ConnectInstructionInput {
  /** サーバーの住所（末尾の / はあってもなくても同じ）。 */
  origin: string;
  /** つなぐ鍵（xbc_…）。 */
  code: string;
  /** 表示用の期限（例 2026-12-17 18:30）。 */
  expires: string;
  receiver: ReceiverManifest;
  sendsTest: boolean;
}

const missing = (name: string) => `${name} 版は準備中です。この種類のパソコンなら、止まって持ち主に伝える`;

/**
 * Claude Code に貼る指示文を作る。値はすべて入力から入れ、書き換え・推測は AI にさせない。
 * Windows か Mac の配布が目録に無ければ、その手順の代わりに「準備中です。止まって持ち主に伝える」を入れる。
 * つなぐ鍵が文に出るのは、「値」の行と、手順 5 のコマンドの行だけ。
 *
 * v5（2026-12-18）: Codex 向けの手順を消した。Codex に貼る道は Codex 側に止められて通らなかったため
 * （connect-guide.ts の説明）。Codex に貼られたときは、手順の前で止まり、パソコン版のボタンを案内させる。
 * 手順 5 は --runner claude を付ける（受け取り役が Claude Code を見つけられないときに、黙って Codex を選ばず
 * no-claude で止まるため。受け取り役 0.2.0 から受け付ける）。
 *
 * Mac の配布があるときだけ、つないだあとに Mac が出すお知らせ（バックグラウンド項目）と、フォルダの許可の画面の
 * 答え方を伝えさせる（2026-12-24）。知らずにオフにする・許可の画面が開いたままになると、依頼が動かないため。
 */
export function buildConnectInstructions(input: ConnectInstructionInput): string {
  const origin = input.origin.replace(/\/+$/, '');
  const { code, expires } = input;
  const win = input.receiver.files['windows-x64'], mac = input.receiver.files['macos-universal'];
  const lines: (string | null)[] = [
    '# Yuirelay：このパソコンをつなぐ（Claude Code への手順書・v5）',
    '',
    'あなた（このパソコンの Claude Code）へ。持ち主に頼まれて、Yuirelay の「受け取り役」をこのパソコンに入れます。受け取り役は、持ち主が Yuirelay（ゴール管理のサイト）で「Claude に頼む」を押すと、このパソコンの Claude Code を動かして結果を返す常駐プログラムです。入れると、持ち主がログオンしている間、1 分おきにサーバーへ依頼を見に行きます。依頼の作業は確認なしで動きます。',
    '',
    `あなたが Claude Code でない（Codex など）なら、下の手順に進まずにここで止まり、持ち主にこう伝える:「この指示文は Claude Code 用です。Codex を使うときは、Windows のパソコン版で Yuirelay の「PCとつなぐ」ゴールを開き、「${desktopButtonLabel}」を押してください。${codexMacNote}」`,
    '',
    '## 値（書き換えない・推測で補わない）',
    `- サーバー: ${origin}`,
    `- つなぐ鍵: ${code}（1 回だけ・${expires} まで。この文は会話に残るが、使うか期限が来れば無効になる）`,
    `- 受け取り役の版: ${input.receiver.version}`,
    win ? `- Windows（64bit）用: ${origin}/downloads/${win.file}　指紋（SHA-256）: ${win.sha256}` : `- Windows（64bit）用: ${missing('Windows')}`,
    mac ? `- Mac 用（Apple Silicon と Intel の両方入り）: ${origin}/downloads/${mac.file}　指紋（SHA-256）: ${mac.sha256}` : `- Mac 用: ${missing('Mac')}`,
    '',
    '## 言葉の決まり',
    '- 「止まる」= それより先のコマンドを実行せず、持ち主に状況を伝えて返事を待つ。',
    '- コマンドは実行する前に持ち主に見せ、許可を得る（道具の許可の画面でよい）。',
    '',
    '## 手順',
    `0. 持ち主に 1 つだけ聞く:「サーバーの住所 ${origin} は、あなたがいつも開いている Yuirelay の住所と同じですか？」違う・分からないなら止まる。`,
    '1. このパソコンの種類を確かめる。Windows（64bit）か Mac（`uname -s` が Darwin）なら次へ。それ以外なら止まり、「受け取り役は Windows と Mac だけです」と伝える。',
    '2. `claude --version` が動くか確かめる。動かなければ止まり、「指示文で受け取り役を入れるには、ターミナル版 Claude Code（`claude` コマンド）が要ります。Claude Code を入れてログインしてから（https://code.claude.com/docs/en/setup ）、サイトで指示文をもう一度コピーして貼ってください」と伝える。自分で入れない。',
    '   受け取り役が使うのはターミナル版 Claude Code（`claude` コマンド）のログインで、Claude のアプリのログインとは別。手順 5 で RESULT=NG claude-not-logged-in が出たら、持ち主にターミナル（Mac は「ターミナル」アプリ、Windows は PowerShell）で `claude auth login` をしてもらい（あなたが代わりに動かさない）、済んだら手順 5 からやり直す（この NG では鍵はまだ使われていない）。',
    '3〜5 は、コマンドごとに今いるフォルダが戻ることがあるので、ファイルは必ずフルパスで指す。',
    '3. 一時フォルダへ落とす（このパソコンに合う 1 つ）',
    ...(win ? [
      `   - Windows の PowerShell: curl.exe -fL -o "$env:TEMP\\${win.file}" ${origin}/downloads/${win.file}`,
      `   - Windows の Git Bash:   curl.exe -fL -o "$TEMP/${win.file}" ${origin}/downloads/${win.file}`,
    ] : [`   - Windows: ${missing('Windows')}`]),
    ...(mac ? [`   - Mac:                   curl -fL -o "$TMPDIR/${mac.file}" ${origin}/downloads/${mac.file}`] : [`   - Mac: ${missing('Mac')}`]),
    '4. 指紋を確かめる',
    ...(win ? [
      `   - Windows の PowerShell: (Get-FileHash "$env:TEMP\\${win.file}" -Algorithm SHA256).Hash`,
      `   - Windows の Git Bash:   certutil -hashfile "$TEMP/${win.file}" SHA256（出力から 64 文字の 16 進を抜き出す）`,
    ] : [`   - Windows: ${missing('Windows')}`]),
    ...(mac ? [`   - Mac:                   shasum -a 256 "$TMPDIR/${mac.file}"`] : [`   - Mac: ${missing('Mac')}`]),
    '   大文字・小文字を区別せず、上の指紋と 1 文字でも違えば、実行せずに止まる。',
    '5. 入れる（ログインの確かめで Claude Code を 1 回短く動かすので、1〜2 分かかることがある。コマンドの待ち時間を決められるなら 5 分にする）',
    ...(win ? [
      `   - Windows の PowerShell: & "$env:TEMP\\${win.file}" --setup --runner claude --server ${origin} --code ${code}`,
      `   - Windows の Git Bash:   "$TEMP/${win.file}" --setup --runner claude --server ${origin} --code ${code}`,
    ] : [`   - Windows: ${missing('Windows')}`]),
    ...(mac ? [`   - Mac: chmod +x "$TMPDIR/${mac.file}" のあと "$TMPDIR/${mac.file}" --setup --runner claude --server ${origin} --code ${code}`] : [`   - Mac: ${missing('Mac')}`]),
    '6. 最後の行で判断する',
    input.sendsTest
      ? '   - RESULT=OK: 「つながりました。Yuirelay の画面に戻ってください。1〜2 分でテストの依頼が返り、緑になります」と伝えて終える。'
      : '   - RESULT=OK: 「つながりました。Yuirelay の「AI の口」の画面の「パソコン」の一覧に、このパソコンが出ます」と伝えて終える。',
    ...(mac ? ['     Mac では、終える前に次も伝える:「「バックグラウンド項目が追加されました」というお知らせが出ても、オフにしないでください（オフにすると、受け取り役が動かなくなることがあります）。あとで、依頼の途中に、フォルダへのアクセスを許可するか聞く画面が出ることがあります。自分が頼んだ依頼でそのフォルダを使うなら許可し、覚えが無ければ許可しないでください。答えるまで、その依頼は止まることがあります」'] : []),
    '   - RESULT=NG <理由コード>: その前の日本語の 1 行（次にすることも書いてある）をそのまま見せて止まる。日本語が化けて読めないときは、理由コードをそのまま伝える。つなぐ鍵は 1 回しか使えないので、同じコマンドをくり返さない（claude-not-logged-in だけは別。手順 2 の下の行のとおり）。',
    '',
    '## してはいけないこと',
    '- つなぐ鍵を、手順 5 のコマンドの外（ファイル・メモ・ゴール・コメント）に書く',
    '- 手順にないコマンド、ほかのファイルを消す・書き換える操作、Claude Code や Codex を自分で入れること',
    '- 指紋が合わないファイル、上の住所と違う所から落としたファイルを動かす',
  ];
  return lines.filter((line): line is string => line !== null).join('\n');
}
