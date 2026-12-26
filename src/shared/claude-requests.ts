import prompt from './request-prompt.json';
import type { SignedRequest } from './request-signing';

export interface Machine {
  id: string;
  name: string;
  created_at: string;
  last_seen_at: string | null;
  paused: 0 | 1;
  revoked_at: string | null;
  /** 受け取り役が最後に送った「今動かしている件数」（古い受け取り役は送らないので 0）。 */
  running_count: number;
  /** 受け取り役が最後に送った「同時に動かす上限」（古い受け取り役は送らないので 1）。 */
  capacity: number;
  /** 受け取り役が最後に「箱の依頼を受け付けている」と送ったか（受け付けるかを決めるのはパソコンの設定）。 */
  box: 0 | 1;
  /** 照合OKを受け付けるか。決めるのはパソコンの設定。 */
  vouch: 0 | 1;
}

export interface CreatedMachine { machine: Machine; secret: string }
export type RequestStatus = 'signing' | 'queued' | 'running' | 'waiting' | 'done' | 'failed' | 'canceled';
// 依頼を進める Claude のモデル。受付役は画面なしで動かすとき `claude --model <この値>` に渡す（別名なので最新の版を指す）。
// 小さい順（haiku が軽く、fable が重い）。Claude Max の 5 時間枠を食わないよう、手を動かす仕事は軽いモデルで頼む。
export const requestModels = ['haiku', 'sonnet', 'opus', 'fable'] as const;
export type RequestModel = typeof requestModels[number];
export const requestModelLabels: Record<RequestModel, string> = prompt.model_labels;
export const isRequestModel = (value: unknown): value is RequestModel => typeof value === 'string' && (requestModels as readonly string[]).includes(value);
export const requestModelHints: Record<RequestModel, string> = {
  haiku: 'ちょっとした書き換え（語句の置き換え・書式直し・抜き出し）',
  sonnet: '調べもの・まとめ・簡単な直し・決まった手順の作業・ふつうの実装',
  opus: '設計・込み入った不具合・大きめのコード変更',
  fable: 'いちばん難しい判断・失敗できない大事な作業',
};
export const requestModelGuide = requestModels.map((model) => `${requestModelLabels[model]}＝${requestModelHints[model]}`).join('／');
// 依頼を進める Claude の考える深さ（effort）。決めなくてもよい（決めないと Claude Code の今の設定のまま）。
// 受付役は `claude --effort <この値>` に渡す。考える系（設計・調査）は高く、手を動かす系（実装・修正）は低めに。
export const requestEfforts = ['low', 'medium', 'high', 'xhigh'] as const;
export type RequestEffort = typeof requestEfforts[number];
export const isRequestEffort = (value: unknown): value is RequestEffort => typeof value === 'string' && (requestEfforts as readonly string[]).includes(value);
export const requestEffortHints: Record<RequestEffort, string> = {
  low: 'ちょっとした書き換え',
  medium: 'ふつうの実装・修正・調べもの',
  high: '設計・込み入った不具合',
  xhigh: 'いちばん難しい作業',
};
export const requestEffortGuide = requestEfforts.map((effort) => `${effort}＝${requestEffortHints[effort]}`).join('／');
/**
 * 依頼の行き先。machine は名指しのパソコンだけが取る。any は「どのパソコンでもよい」（空いたパソコンが取る）。
 * any の依頼の machine_id は、取り出されるまで仮のパソコン（頼んだ時点で使えるパソコンの 1 つ）。取り出した時点で machine に戻る。
 */
export type RequestTarget = 'machine' | 'any';
/**
 * 依頼文・返事の文がどの口から来たか（署名の画面で「誰が・どこから書いたか」を出すため。docs/request-signing.md §3）。
 * app＝本人がログインしてアプリの画面で書いた／ai＝AI の鍵（MCP。名前は鍵の名前）／auto＝Yuirelay が作った（パソコンとつなぐテスト。署名の下書きでは、古い依頼への返事をまとめた文も）。
 * 鍵の名前は自由に付けられる（「本人」とも付けられる）ので、名前の文字では見分けない。
 */
export type RequestVia = 'app' | 'ai' | 'auto';
export const requestVias: readonly RequestVia[] = ['app', 'ai', 'auto'];
/** 書いた人の名前（依頼した人・返事を書いた人）と口。 */
export interface RequestAuthor { name: string; via: RequestVia }
/** アプリの画面から本人が書いたとき。 */
export const appAuthor: RequestAuthor = { name: '本人', via: 'app' };
/** 「どのパソコンでもよい」を選ぶときの値（画面の選択肢・HTTP の machine_id）。 */
export const anyMachineValue = 'any';
export const anyMachineLabel = 'どれでも（空いたパソコン）';
/**
 * 箱（docs/request-signing.md §9）。署名の無い依頼を、コマンド・外のファイル・つないだ道具を使えない形で動かす。
 * サーバーやログインを乗っ取られて偽の依頼が来ても、パソコンの中身に手が届かないようにするため、守りは受け取り役の側にある。
 */
export const requestBoxGuide = '箱の中の Claude が使えるのは、その依頼だけの空のフォルダと Web 検索だけ。コマンド・パソコンの中のファイル・ゴールの本文・Yuirelay などのつないだ道具は使えないので、材料は頼む内容に全部書く。向くのは、Web の調べもの・文章の下書き・渡した文のまとめ。署名は要らない';
/** 先取りの期限（分）。受け取り役の 60 秒ごとの「生きている」知らせで延びる。過ぎたら知らせ箱に stale を出す。 */
export const requestLeaseMinutes = 15;
/** 「どれでも」の依頼を譲る相手として数える、最後に見に来てからの時間（分）。 */
export const freeMachineWindowMinutes = 3;
/*
 * アカウント全体で同時に動かす依頼の上限（段 3 の 3 件）は、2026-12-18 に外した（ゴール faf31a28-231f-4a28-ab19-f122cf821ae2）。
 * はちみつきさんが「使用量やパソコンの重さは考えなくてよい」と決めたため。同じリポジトリの依頼は、受け取り役が依頼ごとの
 * 作業用フォルダ（git worktree）で動かすので、同じファイルを同時に書き換えない。パソコンごとの上限は受け取り役の設定 max_parallel
 * を書いたときだけ効く（書かなければ上限なし）。
 */
/**
 * 受け取り役が送る capacity（表は 1〜3 しか持てない）のうち「3 件以上・上限なし」を表す値。上限を書いていない受け取り役（0.3.0 から）は
 * これを送る。見回り（request-overview.ts）は、capacity がこれより小さいパソコンだけを「動かせる数がいっぱい」と言う。
 */
export const unlimitedCapacity = 3;
/**
 * 完成の確かめコマンド（段 4）。依頼に 1 行で書くと、Claude の会話が終わったあとに受け取り役がそのパソコンの作業フォルダで
 * PowerShell 7 から 10 分まで動かし、終わりの番号が 0 なら合格。落ちたら同じ会話に 1 回だけ直させ、また落ちたら失敗にして
 * 知らせ箱に check_failed を入れる。Claude の安全の決まり（フック）を通らずに動くので、確かめに使う道具だけを許す。
 * 受け取り役（receiver-rs/src/check/rules.rs の allowed）も同じ決まりで確かめてから、語に分けて文字のまま渡す（PowerShell の
 * 書き方は効かない）。署名の無い依頼では、受け取り役がさらに狭い形（同じファイルの simple）だけを動かす。そこを広げられるのは
 * パソコンの持ち主だけ（--check-mode free）なので、サーバーは狭い形かどうかを見ない。見本は tests/fixtures/check-commands.json。
 */
export const checkCommandMax = 500;
export const checkOutputMax = 4000;
export const checkCommandGuide = '1 行・500 字まで。先頭は npm（test・run）・node（.js などのファイルか --test）・cargo（test・check・build・clippy・fmt）・pytest・python（.py のファイルか -m pytest・-m unittest）・Test-Path・git（diff・status・log・show）のどれか。; | & ` $ ( ) < > と改行・見えない文字は使えない。入れる・消す・送る物は書かない。例: npm test、cargo test --offline、Test-Path projects\\成果物.xlsx、git diff --exit-code。署名の無い依頼では、作業フォルダの中の物（D:\\ などから始まる場所と .. は不可）を、よく使う指定だけで確かめる形に限る（合わなければ、パソコンが動かす前に理由を返す）';
const checkForbidden = /[;|&`$()<>\u0000-\u001f\u007f]/;
// 見えない文字（2026-12-19）: 制御文字（U+0085 など Cc）・書式（向きの上書き・ゼロ幅など Cf）・行と段落の区切り（U+2028・U+2029）・
// 対になっていないサロゲート。確かめコマンドは依頼文の頭の行に入るので、偽の行や見た目の乱れを作れないようにする。受け取り役も同じ。
const checkInvisible = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u;
/** 語に分ける。引用符はまとめる印で、語には残さない。\ はふつうの字（Windows の場所）。閉じていなければ null。受け取り役の words と同じ。 */
function checkWords(text: string): string[] | null {
  const words: string[] = [];
  let word: string | null = null, quote = '';
  for (const c of text) {
    if (quote) { if (c === quote) quote = ''; else word += c; }
    else if (c === "'" || c === '"') { quote = c; word ??= ''; }
    else if (/\s/.test(c)) { if (word !== null) words.push(word); word = null; }
    else word = (word ?? '') + c;
  }
  if (word !== null) words.push(word);
  return quote ? null : words;
}
/** 確かめコマンドが決まりに合わないとき、その理由（日本語）を返す。合えば null。 */
export function checkCommandProblem(command: string): string | null {
  const text = command.trim();
  const bad = (why: string) => `確かめコマンドは使えません（${why}）。${checkCommandGuide}`;
  if (text.length < 1 || text.length > checkCommandMax) return bad('長さ');
  if (checkForbidden.test(text) || checkInvisible.test(text)) return bad('使えない記号か改行');
  const words = checkWords(text);
  if (!words) return bad('引用符が閉じていない');
  const [first, ...rest] = words.map((word) => word.replace(/[A-Z]/g, (c) => c.toLowerCase()));
  const has = (...names: string[]) => rest.some((word) => names.includes(word));
  switch (first) {
    case 'test-path': case 'pytest': return null;
    case 'node':
      // `--test` では `--import=x` も `--import x` と同じ node の指定（ファイルを動かすときは、後ろの = つきの語はそのファイルへの指定）。
      if ((rest[0] === '--test' ? rest.map((word) => word.split('=')[0]!) : rest)
        .some((word) => ['-e', '--eval', '-p', '--print', '-r', '--require', '--import', '-i', '--interactive'].includes(word))) return bad('node で書いた式は動かせない');
      return rest[0] !== undefined && (rest[0] === '--test' || /\.(c|m)?js$/.test(rest[0])) ? null : bad('node はファイルか --test');
    case 'python': case 'py': {
      if (has('-c')) return bad('python -c は動かせない');
      const module = rest.indexOf('-m');
      if (module >= 0) return ['pytest', 'unittest'].includes(rest[module + 1] ?? '') ? null : bad('python -m は pytest か unittest だけ');
      return rest[0] !== undefined && /\.py$/.test(rest[0]) ? null : bad('python は .py のファイル');
    }
    case 'npm':
      if (has('install', 'i', 'add', 'ci', 'uninstall', 'remove', 'rm', 'un', 'update', 'up', 'publish', 'unpublish', 'exec', 'x', 'link', 'login', 'logout', 'adduser', 'token', 'config', 'set', 'pkg', 'deprecate', 'owner', 'access')) return bad('npm で入れる・消す・送る物');
      return has('test', 't', 'run', 'run-script') ? null : bad('npm は test か run');
    case 'cargo':
      if (has('install', 'uninstall', 'publish', 'login', 'logout', 'owner', 'yank', 'add', 'remove', 'run', 'update')) return bad('cargo で入れる・送る・動かす物');
      return has('test', 'check', 'build', 'clippy', 'fmt') ? null : bad('cargo は test・check・build・clippy・fmt');
    case 'git': {
      let sub: string | undefined;
      for (let i = 0; i < rest.length; i++) {
        const word = rest[i]!;
        if (word === '-c' || word === '-C') { i++; continue; }
        if (word.startsWith('-')) continue;
        sub = word; break;
      }
      return sub !== undefined && ['diff', 'status', 'log', 'show'].includes(sub) ? null : bad('git は diff・status・log・show');
    }
    default: return bad('先頭の語');
  }
}
/** 受け取り役が返す確かめの結果（finish の check）。attempts は確かめを動かした回数（1 か 2）。 */
export interface CheckResult {
  status: 'passed' | 'failed';
  output: string;
  attempts: number;
}
export interface ClaudeRequest {
  id: string;
  user_id: string;
  goal_id: string;
  machine_id: string;
  target: RequestTarget;
  /** 先取りの期限。新しい受け取り役が取った依頼にだけ入る（古い受け取り役・まだ取られていない依頼は null）。 */
  lease_until: string | null;
  /** 期限切れ（stale）の知らせを出した時刻。期限が延びたら null に戻る。 */
  stale_notified_at: string | null;
  text: string;
  // モデルの欄ができる前の依頼は null。
  model: RequestModel | null;
  // effort の欄ができる前の依頼と、決めなかった依頼は null（Claude Code の今の設定のまま動く）。
  effort: RequestEffort | null;
  requested_by: string;
  /** 依頼文がどの口から来たか（requested_by は名前だけで、AI の鍵にも「本人」と付けられるため）。 */
  requested_via: RequestVia;
  status: RequestStatus;
  pending_text: string | null;
  /** pending_text（返事）を書いた人と口。返事が無いときは null。この欄ができる前（0022 より前）の返事も null。 */
  pending_by: string | null;
  pending_via: RequestVia | null;
  signed_request: string | null;
  /**
   * 今の返事の署名。署名の無い元の依頼への返事（isLegacyReply）は、元の依頼とまとめて 1 件の新しい依頼として署名するので、
   * signed_request と同じ文字列が入る（次の返事からは、その署名済みの依頼に結べる）。
   */
  signed_reply: string | null;
  claude_session_id: string | null;
  result: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
  /** 完成の確かめコマンド（段 4）。無い依頼は null（今までどおり Claude の返事で終わる）。 */
  check_command: string | null;
  /** 確かめの結果。まだ・確かめの無い依頼・古い受け取り役は null。 */
  check_status: 'passed' | 'failed' | null;
  /** 確かめの出力の最後（伏せ字を通した後・4000 字まで）。 */
  check_output: string | null;
  /** 確かめを動かした回数（0〜2。落ちて直させたら 2）。 */
  check_attempts: number;
  /** 箱の依頼か（requestBoxGuide）。1 なら署名を求めず、箱を受け付けているパソコンだけが取る。 */
  box: 0 | 1;
}

/** 照合を待ってからスマホに署名待ちを知らせる。 */
export const vouchWaitMinutes = 6;

// 本人の入力と署名で始めた会話は署名のまま。「どれでも」は照合先が決まらず、確かめコマンドは Claude の安全の決まりの外で動く。
// グループはほかの人も本文を書けるので、ゴールを読む所で除く。
export function isVouchable(r: ClaudeRequest) {
  return r.status === 'signing' && r.target === 'machine' && r.box === 0 && r.check_command === null
    && r.model !== null && r.signed_request === null && (r.pending_text === null ? r.requested_via : r.pending_via) === 'ai';
}

export interface ClaudeRequestView extends ClaudeRequest { machine_name: string }
/** 元の依頼に署名が無い返事か（署名の仕組みが入る前か、「依頼に署名を求める」が切のとき、照合OKで動いたときなど）。 */
export const isLegacyReply = (request: Pick<ClaudeRequest, 'pending_text' | 'signed_request'>) =>
  request.pending_text !== null && request.signed_request === null;
export interface ClaimedRequest {
  signed_request: SignedRequest | null;
  signed_reply: SignedRequest | null;
  id: string;
  goal: { id: string; title: string };
  model: RequestModel | null;
  effort: RequestEffort | null;
  prompt: string;
  claude_session_id: string | null;
  machine_name: string;
  /** 完成の確かめコマンド（段 4）。古い受け取り役は読まない（確かめずに今までどおり終わる）。 */
  check_command: string | null;
  /** 箱の依頼のときだけ true（箱を受け付けている受け取り役にしか渡さない）。 */
  box?: true;
}
/**
 * 会話の ID（Claude Code の会話・Codex のスレッド）は UUID の形だけ通す（2026-12-19・ゴール 6d2bebe2）。
 * 受け取り役はこの ID を `--resume` の後ろに置くので、`--` で始まる文字などが入ると起動のオプションとして読まれるおそれがある。
 * Claude Code も Codex も UUID を返す（受け取り役のテストの実例: 01a284c0-9ef6-71a2-a6a6-b936489d6171）。
 */
export const isSessionId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
export interface FinishRequest {
  status: 'done' | 'waiting' | 'failed';
  result: string;
  claude_session_id: string | null;
  error: string | null;
  /** 確かめの結果（段 4）。確かめコマンドのある依頼で、新しい受け取り役だけが送る（無い・null は確かめていない）。 */
  check?: CheckResult | null;
}
export const teamFinishMessages: Record<FinishRequest['status'], string> = {
  done: '依頼が終わりました。結果は、頼んだ人だけに見えます（このゴールの「Claude への依頼」）。',
  waiting: '依頼が返事を待っています。質問は、頼んだ人だけに見えます（このゴールの「Claude への依頼」）。',
  failed: '依頼が失敗しました。くわしくは、頼んだ人だけに見えます（このゴールの「Claude への依頼」）。',
};
export const requestStatusLabels: Record<RequestStatus, string> = {
  // queued は「待ち」だと何を待っているか分からないため「順番待ち」（2026-12-21・パソコンが受け取るのを待っている）。
  signing: '署名待ち', queued: '順番待ち', running: '動いている', waiting: '返事待ち', done: '終わった', failed: '失敗', canceled: '取り消し',
};
// 知らせ箱（段 1）。依頼が終わった・返事待ちになった・失敗したときに、パソコンが結果を返したのと同じ書き込みで 1 件入る。
// stale（段 2）は、動いている依頼の先取りの期限（15 分）が過ぎたとき（パソコンから知らせが無い）に 1 回だけ入る。
// check_failed（段 4）は、完成の確かめコマンドが 2 回とも通らなかったとき（failed の代わりに入る）。
export type RequestEventKind = 'signing' | 'done' | 'waiting' | 'failed' | 'stale' | 'check_failed';
export const requestEventKindLabels: Record<RequestEventKind, string> = { signing: '署名待ち', done: '終わった', waiting: '返事待ち', failed: '失敗', stale: 'パソコンから知らせが無い', check_failed: '確かめが通らない' };
/** 知らせに入れる「結果の最初の数行」の上限（行と文字。文字は絵文字も 1 字）。 */
export const requestEventSummaryLines = 3;
export const requestEventSummaryMax = 300;
export interface RequestEvent {
  seen_at: string | null;
  /** MCP で返すときに送信予定の表から足す。 */
  push?: import('./push').PushDeliveryStatus | null;
  /** 知らせの通し番号。読んだ印は、この番号まで、で付ける。 */
  seq: number;
  request_id: string;
  goal_id: string;
  goal_title: string;
  machine_name: string;
  kind: RequestEventKind;
  /** 結果の最初の数行（空の行を飛ばして 3 行・300 字まで）。全文は依頼の欄にある。 */
  summary: string;
  created_at: string;
  read_at: string | null;
}
export interface RequestEventPage {
  events: RequestEvent[];
  /** 今回たどった中でいちばん大きい番号（無ければ null）。mark_request_events_read の up_to_seq に渡す。 */
  last_seq: number | null;
  /** 同じ条件で、まだ先（古い順なら新しい側・新しい順なら古い側）に知らせがある。 */
  has_more: boolean;
}

// 段 6: Duet などが定期の見回りで 1 回呼ぶ get_request_overview。知らせ箱（まだ読んでいない物の数）と、
// 待っている・動いている依頼、パソコンの様子をまとめ、人に伝えることを短い文（attention）にする。読んだ印は付けない。
/** 待ちの依頼がこの分数より長く取られていなければ、伝えることに出す（既定）。 */
export const overviewQueuedMinutes = 15;
/** 見回りで一度に返す、待っている・動いている依頼の数の上限。 */
export const overviewRequestsMax = 50;
/** まだ終わっていない依頼（待ち・動いている）。見回りの材料。 */
export interface OpenRequest {
  id: string;
  goal_id: string;
  goal_title: string;
  machine_id: string;
  /** 行き先のパソコンの名前（「どれでも」でまだ取られていない物は「どれでも」）。 */
  machine_name: string;
  target: RequestTarget;
  status: 'queued' | 'running';
  model: RequestModel | null;
  effort: RequestEffort | null;
  /** 返事で続けるために待っている物。 */
  is_reply: boolean;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  lease_until: string | null;
}
export function signingVia(via: RequestVia | null): 'ai' | 'app' {
  return via === 'app' ? 'app' : 'ai';
}

export interface SigningRequest {
  via: 'ai' | 'app';
  id: string;
  machine_name: string;
  is_reply: boolean;
  updated_at: string;
  vouch: boolean;
}
export interface RequestOverview {
  push: { devices: number; failed_24h: number; pending: number };
  checked_at: string;
  /** 人に伝えること（日本語の短い文）。空なら伝えることは無い。 */
  attention: string[];
  /** 知らせ箱のまだ読んでいない物。中身は list_request_events で読み、伝えたら mark_request_events_read。 */
  unread: { count: number; more: boolean; by_kind: Partial<Record<RequestEventKind, number>> };
  signing: { request_id: string; machine_name: string; is_reply: boolean; via: SigningRequest['via']; minutes: number; vouch: boolean }[];
  running: { request_id: string; goal_id: string; goal_title: string; machine_name: string; model: RequestModel | null; effort: RequestEffort | null;
    minutes: number; alive: boolean | null }[];
  queued: { request_id: string; goal_id: string; goal_title: string; machine_name: string; is_reply: boolean; minutes: number; long: boolean }[];
  machines: { name: string; paused: boolean; online: boolean; last_seen_minutes: number | null; running_count: number; capacity: number }[];
}

export const boardLimit = 50;
export const boardStatuses = ['signing', 'waiting', 'running', 'queued'] as const;
export interface OpenRequestItem {
  id: string;
  goal_id: string;
  goal_title: string;
  team_id: string | null;
  machine_name: string;
  status: typeof boardStatuses[number];
  stale_notified_at: string | null;
  is_reply: boolean;
  written_by: string | null;
  written_via: RequestVia | 'unknown' | null;
  summary: string;
  since: string;
}
export interface OpenRequestBoard {
  checked_at: string;
  counts: Record<OpenRequestItem['status'], number>;
  requests: OpenRequestItem[];
}
