//! 「セットアップを始める」（前の名前は「このパソコンで受け取る」）ボタンの受け口（パソコン版・Windows）。
//!
//! 守りの考え方:
//! - サーバーのページには権限を渡さない。ここの命令は、アプリの中のページ（`desktop/dist/connect.html`）からだけ呼べる。
//! - サーバーの住所は、ページから受け取らず、保存した物（`ServerState`）だけを使う。
//! - 書かれたリンクで他人の鍵を押し込まれないよう、「その場限りの合言葉」が付いた移動だけを受け入れる。
//!   合言葉は起動のたびに作り、サーバーのページを読み終えるたびにそのページへ差し込み、1 回使ったら作り直す。
//! - 鍵はメモリにだけ置く。ファイルにも記録にも書かない。

use std::{
    ffi::OsStr,
    io::{self, Read},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};

use serde::Serialize;
use tauri::{AppHandle, Manager, Url};

use crate::server;

pub const CONNECT_PATH: &str = "/desktop-connect";
const CODE_PREFIX: &str = "xbc_";
const CODE_BODY_LEN: usize = 43;
const NONCE_HEX_LEN: usize = 64;
const SETUP_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const INSTALL_TIMEOUT: Duration = Duration::from_secs(10 * 60);
pub(crate) const OUTPUT_LIMIT: u64 = 1024 * 1024;
pub(crate) const RECEIVER_FILE: &str = "xandurbolte-receiver.exe";
/// 公式の入れ方（Windows の PowerShell の 1 行）。出典: https://code.claude.com/docs/en/setup
const CLAUDE_INSTALL_COMMAND: &str = "irm https://claude.ai/install.ps1 | iex";

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;

// ---------- 合言葉と鍵の形 ----------

fn is_code(text: &str) -> bool {
    text.len() == CODE_PREFIX.len() + CODE_BODY_LEN
        && text.starts_with(CODE_PREFIX)
        && text[CODE_PREFIX.len()..]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn is_nonce(text: &str) -> bool {
    text.len() == NONCE_HEX_LEN
        && text
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// 乱数 32 バイトを 16 進 64 字にした合言葉。乱数が取れなければ None（その場合は何も受け入れない）。
pub fn new_nonce() -> Option<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).ok()?;
    Some(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// 長さが同じなら、どこで違っても同じ時間で比べる。
pub fn constant_time_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.bytes()
        .zip(b.bytes())
        .fold(0u8, |acc, (x, y)| acc | (x ^ y))
        == 0
}

/// サーバーのページへ差し込む文。合言葉は 16 進だけなので、文字列に入れても壊れない。
pub fn injection_script(nonce: &str) -> Option<String> {
    is_nonce(nonce).then(|| {
        let features = if cfg!(windows) {
            "v: 3, sign: true, setup: true"
        } else {
            "v: 1"
        };
        format!(
            "window.__XANDURBOLTE_DESKTOP__ = Object.freeze({{ {features}, nonce: '{nonce}' }}); window.dispatchEvent(new Event('xandurbolte-desktop'));"
        )
    })
}

#[derive(Debug, PartialEq, Eq)]
pub enum Navigation {
    /// 「つなぐ」の道ではない（ふつうの移動として扱う）。
    NotConnect,
    /// 道は /desktop-connect だが、形が合わない。止めるだけ。
    Malformed,
    /// 形は合っている。合言葉が合うかは別に確かめる。
    Candidate { code: String, nonce: String },
}

/// 保存したサーバーの住所で、道が /desktop-connect のとき、`#code=…&n=…` にぴったり合うか見る。
pub fn judge_navigation(url: &Url, server: &Url) -> Navigation {
    if !server::is_server_url(url, server) || url.path() != CONNECT_PATH {
        return Navigation::NotConnect;
    }
    if url.query().is_some() {
        return Navigation::Malformed;
    }
    let Some(fragment) = url.fragment() else {
        return Navigation::Malformed;
    };
    let Some(rest) = fragment.strip_prefix("code=") else {
        return Navigation::Malformed;
    };
    let Some((code, nonce)) = rest.split_once("&n=") else {
        return Navigation::Malformed;
    };
    if is_code(code) && is_nonce(nonce) {
        Navigation::Candidate {
            code: code.to_string(),
            nonce: nonce.to_string(),
        }
    } else {
        Navigation::Malformed
    }
}

// ---------- 状態（メモリだけ） ----------

pub struct ConnectState {
    nonce: Mutex<Option<String>>,
    code: Mutex<Option<String>>,
    /// 直前の確かめで Claude Code の導入か更新が必要だったときだけ許す。
    no_claude: AtomicBool,
    running: AtomicBool,
}

fn wipe(text: String) {
    let mut bytes = text.into_bytes();
    bytes.fill(0);
    std::hint::black_box(&bytes);
}

impl ConnectState {
    pub fn new() -> Self {
        Self {
            nonce: Mutex::new(new_nonce()),
            code: Mutex::new(None),
            no_claude: AtomicBool::new(false),
            running: AtomicBool::new(false),
        }
    }

    pub fn current_nonce(&self) -> Option<String> {
        self.nonce.lock().ok().and_then(|guard| guard.clone())
    }

    /// 接続・署名で共用。照合と交換をまとめて行い、同じ合言葉を二度使わせない。
    pub fn consume_nonce(&self, nonce: &str) -> bool {
        let Ok(mut guard) = self.nonce.lock() else {
            return false;
        };
        let matched = guard
            .as_deref()
            .is_some_and(|current| constant_time_eq(current, nonce));
        if !matched {
            return false;
        }
        *guard = new_nonce();
        true
    }

    pub fn accept(&self, code: String, nonce: &str) -> bool {
        if !self.consume_nonce(nonce) {
            return false;
        }
        self.set_code(Some(code));
        self.no_claude.store(false, Ordering::SeqCst);
        true
    }

    fn set_code(&self, code: Option<String>) {
        if let Ok(mut guard) = self.code.lock() {
            if let Some(old) = guard.take() {
                wipe(old);
            }
            *guard = code;
        }
    }

    pub fn clear(&self) {
        self.set_code(None);
        self.no_claude.store(false, Ordering::SeqCst);
    }

    fn code(&self) -> Option<String> {
        self.code.lock().ok().and_then(|guard| guard.clone())
    }

    pub fn has_code(&self) -> bool {
        self.code.lock().ok().is_some_and(|guard| guard.is_some())
    }

    pub(crate) fn allow_install(&self, needed: bool) {
        self.no_claude.store(needed, Ordering::SeqCst);
    }
}

// ---------- 受け取り役の出力 ----------

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SetupOutcome {
    pub ok: bool,
    pub reason: String,
    pub message: String,
}

fn is_reason_code(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= 40
        && text
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// 最後の空でない行が `RESULT=OK` か `RESULT=NG <code>`。NG のときは、その前の空でない行が日本語の 1 行。
pub fn parse_setup_output(text: &str) -> Option<SetupOutcome> {
    let mut lines = text.lines().map(str::trim).filter(|line| !line.is_empty());
    let last = lines.next_back()?;
    if last == "RESULT=OK" {
        return Some(SetupOutcome {
            ok: true,
            reason: "ok".into(),
            message: String::new(),
        });
    }
    let reason = last.strip_prefix("RESULT=NG ")?.trim();
    if !is_reason_code(reason) {
        return None;
    }
    let message = lines
        .next_back()
        .filter(|line| {
            !line.starts_with("RESULT=")
                && !line.contains("CHALLENGE")
                && !line.contains("SIGNATURE")
                && !line.contains(CODE_PREFIX)
                && !line.contains('{')
                && !line.split(|c: char| !c.is_ascii_alphanumeric() && !"-_+/".contains(c))
                    .any(|part| part.len() >= 43)
        })
        .unwrap_or("受け取り役を入れられませんでした。")
        .to_string();
    Some(SetupOutcome {
        ok: false,
        reason: reason.to_string(),
        message,
    })
}

pub(crate) fn failure(reason: &str, message: &str) -> SetupOutcome {
    SetupOutcome {
        ok: false,
        reason: reason.into(),
        message: message.into(),
    }
}

// ---------- 外の物を動かす ----------

pub(crate) struct Finished {
    pub success: bool,
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

fn read_limited(reader: impl Read + Send + 'static) -> std::sync::mpsc::Receiver<String> {
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buffer = Vec::new();
        let mut reader = reader.take(OUTPUT_LIMIT + 1);
        if reader.read_to_end(&mut buffer).is_ok() && reader.limit() != 0 {
            let _ = send.send(String::from_utf8_lossy(&buffer).into_owned());
        } else {
            // 途中で切れた行を結果として扱わない。
            let _ = send.send(String::new());
            let _ = io::copy(&mut reader.into_inner(), &mut io::sink());
        }
    });
    receive
}

#[cfg(windows)]
pub(crate) fn hide_window(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    command.creation_flags(CREATE_NO_WINDOW);
}
#[cfg(not(windows))]
pub(crate) fn hide_window(_command: &mut Command) {}

/// 窓を出さず・標準入力は空で動かし、出力を読み、時間が来たら止める。シェルは通さない。
pub(crate) fn run_hidden(mut command: Command, timeout: Duration) -> io::Result<Option<Finished>> {
    hide_window(&mut command);
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let out = child.stdout.take().map(read_limited);
    let err = child.stderr.take().map(read_limited);
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {}
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
        }
        if started.elapsed() >= timeout {
            let _ = child.kill();
            let _ = child.wait();
            return Ok(None);
        }
        std::thread::sleep(Duration::from_millis(200));
    };
    // 孫が出力先を引き継いだままでも、終了を待ち続けない。
    let receive = |pipe: Option<std::sync::mpsc::Receiver<String>>| {
        pipe?.recv_timeout(timeout.saturating_sub(started.elapsed())).ok()
    };
    let (Some(stdout), Some(stderr)) = (receive(out), receive(err)) else {
        return Ok(None);
    };
    Ok(Some(Finished {
        success: status.success(),
        code: status.code(),
        stdout,
        stderr,
    }))
}

/// Windows が、落ちたプログラムに付ける終わりの番号（0xC0000005 など）なら、画面に出す文にする。
pub(crate) fn crash(code: Option<i32>) -> Option<String> {
    let code = code? as u32;
    (code >> 28 == 0xC).then(|| format!("途中で落ちました（0x{code:08X}）"))
}

pub(crate) fn receiver_path() -> io::Result<PathBuf> {
    let exe = std::env::current_exe()?;
    let dir = exe
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no parent"))?;
    Ok(dir.join(RECEIVER_FILE))
}

/// `claude.exe` を PATH から探し、無ければ `<ホーム>\.local\bin\claude.exe` を見る（受け取り役と同じ順・`.ps1` は使わない）。
pub fn find_claude(
    path_var: Option<&OsStr>,
    profile: Option<&Path>,
    exists: impl Fn(&Path) -> bool,
) -> Option<PathBuf> {
    if let Some(path_var) = path_var {
        for dir in std::env::split_paths(path_var) {
            let candidate = dir.join("claude.exe");
            if !dir.as_os_str().is_empty() && exists(&candidate) {
                return Some(candidate);
            }
        }
    }
    let candidate = profile?.join(".local").join("bin").join("claude.exe");
    exists(&candidate).then_some(candidate)
}

// ---------- 命令（アプリの中のページからだけ） ----------

#[derive(Serialize)]
pub struct ConnectStatusOut {
    pending: bool,
    server: Option<String>,
}

/// 画面から: 鍵を持っているか・つなぎ先（鍵は返さない）。
#[tauri::command]
pub fn connect_status(app: AppHandle) -> ConnectStatusOut {
    ConnectStatusOut {
        pending: app.state::<ConnectState>().has_code(),
        server: app
            .state::<server::ServerState>()
            .get()
            .map(|url| url.to_string()),
    }
}

fn run_setup(app: &AppHandle, protect: bool) -> SetupOutcome {
    let state = app.state::<ConnectState>();
    let Some(code) = state.code() else {
        return failure(
            "no-code",
            "つなぐ鍵がありません。Yuirelay に戻って、もう一度ボタンを押してください。",
        );
    };
    let Some(saved) = app.state::<server::ServerState>().get() else {
        wipe(code);
        return failure("no-server", "つなぎ先が決まっていません。");
    };
    let missing = "受け取り役が見つかりませんでした。パソコン版を入れ直してください。";
    let path = match receiver_path() {
        Ok(path) if path.is_file() => path,
        _ => {
            wipe(code);
            return failure("no-receiver", missing);
        }
    };
    let mut command = Command::new(path);
    command
        .arg("--setup")
        .arg("--server")
        .arg(saved.as_str())
        .arg("--code")
        .arg(&code);
    if protect {
        command.arg("--require-signature");
    }
    wipe(code);
    match run_hidden(command, SETUP_TIMEOUT) {
        Ok(Some(finished)) => parse_setup_output(&finished.stdout)
            .or_else(|| parse_setup_output(&finished.stderr))
            .unwrap_or_else(|| match crash(finished.code) {
                Some(why) => failure("crashed", &format!("受け取り役が、{why}。")),
                None => failure(
                    "no-result",
                    "受け取り役の結果を読み取れませんでした。もう一度お試しください。",
                ),
            }),
        Ok(None) => failure(
            "timeout",
            "5 分たっても終わらなかったため止めました。もう一度お試しください。",
        ),
        Err(_) => failure("launch-failed", "受け取り役を動かせませんでした。"),
    }
}

/// 画面から: 受け取り役を `--setup` で動かす（裏のスレッド・5 分で打ち切り）。
#[tauri::command]
pub async fn connect_run(app: AppHandle, protect: bool) -> Result<SetupOutcome, String> {
    let state = app.state::<ConnectState>();
    if state.running.swap(true, Ordering::SeqCst) {
        return Ok(failure(
            "busy",
            "いま動かしています。終わるまでお待ちください。",
        ));
    }
    let worker = app.clone();
    state.allow_install(false);
    let outcome = tauri::async_runtime::spawn_blocking(move || run_setup(&worker, protect))
        .await
        .unwrap_or_else(|_| failure("launch-failed", "受け取り役を動かせませんでした。"));
    // 鍵の後始末: OK と使えない鍵のときだけ消す。引き換え前の失敗なら同じ鍵でやり直せる。
    if outcome.ok || outcome.reason == "code-unusable" {
        state.set_code(None);
    }
    state.allow_install(matches!(outcome.reason.as_str(), "no-claude" | "claude-too-old"));
    state.running.store(false, Ordering::SeqCst);
    let result = Ok(outcome);
    crate::setup::note_outcome(&app, "setup", &result);
    result
}

#[derive(Serialize)]
pub struct InstallOut {
    ok: bool,
}

/// 直前の確かめの結果を一度だけ使い、公式の入れ方の出力は返さない。
#[tauri::command]
pub async fn connect_install_claude(app: AppHandle) -> Result<InstallOut, String> {
    let state = app.state::<ConnectState>();
    if !state.no_claude.swap(false, Ordering::SeqCst) {
        return Err("いまは Claude Code を入れられません。".into());
    }
    let ok = tauri::async_runtime::spawn_blocking(|| {
        let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
        let shell = PathBuf::from(root)
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        let mut command = Command::new(shell);
        command.args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            CLAUDE_INSTALL_COMMAND,
        ]);
        matches!(run_hidden(command, INSTALL_TIMEOUT), Ok(Some(done)) if done.success)
    })
    .await
    .unwrap_or(false);
    Ok(InstallOut { ok })
}

// ---------- 保存された PATH（新しく開いた窓が受け取る物） ----------
//
// パソコン版の PATH は、パソコン版を開いたときのまま変わらない。パソコン版を開いたあとに Claude Code を
// PATH の新しい置き場（winget の Links など）へ入れると、ログインの窓が claude.exe を見つけられなかった
// （受け取り役 0.3.1 の `--setup` は、2026-12-18 のサンドボックスの Codex で同じことが起きたので先に直した）。
// そこで受け取り役と同じく、Windows に保存された PATH（全員用・自分用）を登録簿から読み、今の PATH の後ろに足して探す。
// 読むだけで、登録簿にもパソコン版自身の PATH にも書かない。

/// Windows の環境変数の値の上限（字数）。これ以上の PATH は子に渡せないので、足さずに今のままにする。
const PATH_LIMIT: usize = 32_767;

/// `%名前%` を環境変数の値に置き換える（Windows の ExpandEnvironmentStrings と同じ考え）。
/// 名前が無い・閉じていない `%` は、そのまま残す。登録簿の全員用の PATH は `%SystemRoot%\system32` の形で保存されている。
#[cfg_attr(not(windows), allow(dead_code))]
pub fn expand_env(text: &str, lookup: impl Fn(&str) -> Option<String>) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        let Some(end) = after.find('%') else {
            out.push_str(&rest[start..]);
            return out;
        };
        let name = &after[..end];
        match (!name.is_empty()).then(|| lookup(name)).flatten() {
            Some(value) => out.push_str(&value),
            // 置き換えられない `%名前%` は、そのまま残す。
            None => out.push_str(&rest[start..start + end + 2]),
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    out
}

/// 今の PATH のフォルダのあとに、保存された PATH のフォルダのうちまだ無い物を足す（大文字小文字と末尾の `\` は
/// 区別しない＝Windows と同じ）。今のフォルダが先なので、前に見つかっていた物は今までどおり先に見つかる。
/// 足す物が無いとき・上限を超えるときは None（今の PATH のまま使う）。受け取り役の `merge_path` と同じ決まり。
pub fn merge_path(current: &OsStr, saved: &[std::ffi::OsString]) -> Option<std::ffi::OsString> {
    let same = |p: &Path| {
        p.to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .to_lowercase()
    };
    let mut dirs: Vec<PathBuf> = std::env::split_paths(current)
        .filter(|d| !d.as_os_str().is_empty())
        .collect();
    let mut seen: std::collections::HashSet<String> = dirs.iter().map(|d| same(d)).collect();
    let before = dirs.len();
    for dir in saved.iter().flat_map(std::env::split_paths) {
        if !dir.as_os_str().is_empty() && seen.insert(same(&dir)) {
            dirs.push(dir);
        }
    }
    if dirs.len() == before {
        return None;
    }
    std::env::join_paths(dirs)
        .ok()
        .filter(|merged| merged.to_string_lossy().chars().map(char::len_utf16).sum::<usize>() < PATH_LIMIT)
}

/// 登録簿の全員用・自分用の PATH（`%…%` は今の環境変数で置き換える）。読めない物は飛ばす。
#[cfg(windows)]
fn saved_paths() -> Vec<std::ffi::OsString> {
    use windows_registry::{CURRENT_USER, LOCAL_MACHINE};
    let lookup = |name: &str| std::env::var(name).ok();
    [
        (
            LOCAL_MACHINE,
            r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
        ),
        (CURRENT_USER, "Environment"),
    ]
    .iter()
    .filter_map(|(root, path)| root.open(path).ok()?.get_string("Path").ok())
    .map(|raw| expand_env(&raw, lookup).into())
    .collect()
}
#[cfg(not(windows))]
fn saved_paths() -> Vec<std::ffi::OsString> {
    Vec::new()
}

/// ログインの窓で動かす claude.exe と、その窓に渡す PATH（足す物が無ければ None＝パソコン版と同じ PATH）。
/// 今の PATH に保存された PATH を足してから探すので、パソコン版を開いたあとに入れた Claude Code も見つかる。
pub fn login_target(
    current: &OsStr,
    saved: &[std::ffi::OsString],
    profile: Option<&Path>,
    exists: impl Fn(&Path) -> bool,
) -> Option<(PathBuf, Option<std::ffi::OsString>)> {
    let merged = merge_path(current, saved);
    let claude = find_claude(Some(merged.as_deref().unwrap_or(current)), profile, exists)?;
    Some((claude, merged))
}

/// 画面から: 見える窓で `claude auth login` を始める（待たずに返す）。
#[tauri::command]
pub fn connect_login() -> Result<(), String> {
    let current = std::env::var_os("PATH").unwrap_or_default();
    let profile = std::env::var_os("USERPROFILE").map(PathBuf::from);
    let (claude, merged) = login_target(&current, &saved_paths(), profile.as_deref(), |path| {
        path.is_file()
    })
    .ok_or_else(|| "Claude Code が見つかりませんでした。".to_string())?;
    let mut command = Command::new(claude);
    command.args(["auth", "login"]);
    // ログインの窓にも、新しく開いた窓と同じ PATH を渡す（パソコン版自身の PATH は変えない）。
    if let Some(merged) = merged {
        command.env("PATH", merged);
    }
    run_visible(command).map_err(|_| "ログインの窓を開けませんでした。".to_string())
}

pub(crate) fn run_visible(mut command: Command) -> io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NEW_CONSOLE);
    }
    command.spawn().map(|_| ())
}

/// 画面から: 鍵を消す。
#[tauri::command]
pub fn connect_clear(app: AppHandle) {
    app.state::<ConnectState>().clear();
}

#[cfg(test)]
mod tests {
    use super::*;

    // 試し用の見せかけの鍵（43 字）。
    const CODE: &str = concat!("xbc", "_", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    const NONCE: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const BASE: &str = "https://xandurbolte-app.pages.dev";

    fn server() -> Url {
        Url::parse("https://xandurbolte-app.pages.dev/").unwrap()
    }
    fn judge(text: &str) -> Navigation {
        judge_navigation(&Url::parse(text).unwrap(), &server())
    }

    #[test]
    fn 形がぴったり合う移動だけ候補にする() {
        let ok = format!("{BASE}/desktop-connect#code={CODE}&n={NONCE}");
        assert_eq!(
            judge(&ok),
            Navigation::Candidate {
                code: CODE.into(),
                nonce: NONCE.into()
            }
        );
        for bad in [
            format!("{BASE}/desktop-connect#code={CODE}&n={NONCE}x"),
            format!("{BASE}/desktop-connect#code={CODE}&n={}", &NONCE[..63]),
            format!(
                "{BASE}/desktop-connect#code={CODE}&n={}",
                NONCE.to_uppercase()
            ),
            format!("{BASE}/desktop-connect#n={NONCE}&code={CODE}"),
            format!("{BASE}/desktop-connect#code={CODE}x&n={NONCE}"),
            format!("{BASE}/desktop-connect?a=1#code={CODE}&n={NONCE}"),
            format!("{BASE}/desktop-connect#code={CODE}"),
            format!("{BASE}/desktop-connect"),
            format!("{BASE}/desktop-connect#code=xbc_short&n={NONCE}"),
        ] {
            assert_eq!(judge(&bad), Navigation::Malformed, "{bad}");
        }
    }

    #[test]
    fn 道が違う物と別のサーバーは_つなぐ移動ではない() {
        let tail = format!("#code={CODE}&n={NONCE}");
        assert_eq!(
            judge(&format!("{BASE}/desktop-connect/{tail}")),
            Navigation::NotConnect
        );
        assert_eq!(judge(&format!("{BASE}/{tail}")), Navigation::NotConnect);
        assert_eq!(
            judge(&format!("https://evil.example/desktop-connect{tail}")),
            Navigation::NotConnect
        );
        assert_eq!(
            judge(&format!(
                "http://xandurbolte-app.pages.dev/desktop-connect{tail}"
            )),
            Navigation::NotConnect
        );
    }

    #[test]
    fn 合言葉は64字の16進で作り_毎回違う() {
        let a = new_nonce().unwrap();
        let b = new_nonce().unwrap();
        assert!(is_nonce(&a) && is_nonce(&b));
        assert_ne!(a, b);
    }

    #[test]
    fn 合言葉が合うときだけ鍵を置き_1回で作り直す() {
        let state = ConnectState::new();
        let nonce = state.current_nonce().unwrap();
        assert!(!state.accept(CODE.into(), NONCE));
        assert!(!state.has_code());
        assert_eq!(state.current_nonce().as_deref(), Some(nonce.as_str()));
        assert!(state.accept(CODE.into(), &nonce));
        assert!(state.has_code());
        assert_ne!(state.current_nonce().unwrap(), nonce);
        // 同じ合言葉は 2 回使えない
        assert!(!state.accept("xbc_other".into(), &nonce));
        assert_eq!(state.code().as_deref(), Some(CODE));
        state.clear();
        assert!(!state.has_code());
    }

    #[test]
    fn 長さ一定の比較() {
        assert!(constant_time_eq("abc", "abc"));
        assert!(!constant_time_eq("abc", "abd"));
        assert!(!constant_time_eq("abc", "abcd"));
    }

    #[test]
    fn 差し込む文は16進の合言葉だけ() {
        let script = injection_script(NONCE).unwrap();
        assert!(
            script.contains("Object.freeze")
                && script.contains(NONCE)
                && script.contains("xandurbolte-desktop")
        );
        assert!(injection_script("x'; alert(1); '").is_none());
        assert_eq!(script.contains("v: 3"), cfg!(windows));
        assert_eq!(script.contains("setup: true"), cfg!(windows));
        assert_eq!(script.contains("sign: true"), cfg!(windows));
    }

    #[test]
    fn 受け取り役の出力を読む() {
        let ok = parse_setup_output("途中の行\r\nRESULT=OK\r\n\r\n").unwrap();
        assert!(ok.ok && ok.reason == "ok");
        let ng =
            parse_setup_output("a\nClaude Code が見つかりません。\n\nRESULT=NG no-claude\n").unwrap();
        assert_eq!(
            ng,
            SetupOutcome {
                ok: false,
                reason: "no-claude".into(),
                message: "Claude Code が見つかりません。".into()
            }
        );
        let lone = parse_setup_output("RESULT=NG code-unusable").unwrap();
        assert_eq!(lone.reason, "code-unusable");
        assert!(!lone.message.is_empty());
        // 最後の行でない RESULT・形の違う物は読まない
        assert!(parse_setup_output("RESULT=OK\nあとから出た行").is_none());
        assert!(parse_setup_output("RESULT=NG Bad_Code").is_none());
        assert!(parse_setup_output("RESULT=NG").is_none());
        assert!(parse_setup_output("").is_none());
    }

    #[test]
    fn claude_は_path_のあとホームの下を探す() {
        let sep = if cfg!(windows) { ";" } else { ":" };
        let path_var = std::ffi::OsString::from(format!(
            "{}{}{}",
            Path::new("a").display(),
            sep,
            Path::new("b").display()
        ));
        let in_b = Path::new("b").join("claude.exe");
        assert_eq!(
            find_claude(Some(&path_var), Some(Path::new("home")), |p| p == in_b),
            Some(in_b.clone())
        );
        let in_home = Path::new("home")
            .join(".local")
            .join("bin")
            .join("claude.exe");
        assert_eq!(
            find_claude(Some(&path_var), Some(Path::new("home")), |p| p == in_home),
            Some(in_home)
        );
        // claude.cmd や claude.ps1 は見ない
        assert_eq!(
            find_claude(Some(&path_var), Some(Path::new("home")), |p| p
                .extension()
                .is_some_and(|e| e == "ps1" || e == "cmd")),
            None
        );
        assert_eq!(find_claude(None, None, |_| true), None);
    }

    #[test]
    fn 環境変数の置き換えは_名前が無い物と閉じていない物を残す() {
        let lookup = |name: &str| match name.to_ascii_lowercase().as_str() {
            "systemroot" => Some(r"C:\Windows".to_string()),
            "localappdata" => Some(r"C:\Users\u\AppData\Local".to_string()),
            _ => None,
        };
        assert_eq!(
            expand_env(r"%SystemRoot%\system32;%LOCALAPPDATA%\Microsoft\WinGet\Links", lookup),
            r"C:\Windows\system32;C:\Users\u\AppData\Local\Microsoft\WinGet\Links"
        );
        assert_eq!(expand_env(r"%NOPE%\bin;C:\a", lookup), r"%NOPE%\bin;C:\a");
        assert_eq!(expand_env(r"C:\100%\x", lookup), r"C:\100%\x");
        assert_eq!(expand_env("%%", lookup), "%%");
        assert_eq!(expand_env("%NOPE%%SystemRoot%", lookup), r"%NOPE%C:\Windows");
        assert_eq!(expand_env(r"C:\日本語\%SystemRoot%", lookup), r"C:\日本語\C:\Windows");
        assert_eq!(expand_env("", lookup), "");
    }

    /// 保存された PATH は今の PATH の後ろに足す: 今のフォルダは先・順のまま、同じフォルダは足さない
    /// （大文字小文字と末尾の `\` は区別しない）、新しい物が無ければ何も変えない。受け取り役と同じ決まり。
    #[cfg(windows)]
    #[test]
    fn 保存された_path_は今の_path_の後ろに足す() {
        use std::ffi::OsString;
        let current = OsString::from(r"C:\Own\bin;C:\Windows\System32;;C:\Tools\");
        let machine = OsString::from(r"c:\windows\system32\;C:\Program Files\nodejs");
        let user = OsString::from(r"C:\Users\u\AppData\Local\Microsoft\WinGet\Links;C:\TOOLS");
        let merged = merge_path(&current, &[machine.clone(), user]).expect("2 つ新しい");
        let dirs: Vec<PathBuf> = std::env::split_paths(&merged).collect();
        let want = [
            r"C:\Own\bin",
            r"C:\Windows\System32",
            r"C:\Tools\",
            r"C:\Program Files\nodejs",
            r"C:\Users\u\AppData\Local\Microsoft\WinGet\Links",
        ];
        assert_eq!(dirs, want.map(PathBuf::from));
        assert_eq!(
            merge_path(&current, &[machine]).map(|m| std::env::split_paths(&m).count()),
            Some(4)
        );
        assert_eq!(merge_path(&current, &[OsString::from(r"c:\own\BIN\;;")]), None);
        assert_eq!(merge_path(&current, &[]), None);
        // Windows の変数に入らない長さになるときは足さない（今の PATH のまま）
        let long = OsString::from(format!(r"C:\{}", "x".repeat(PATH_LIMIT)));
        assert_eq!(merge_path(&current, &[long]), None);
    }

    /// パソコン版を開いたあとに入れた Claude Code（保存された PATH にだけある置き場）を、ログインの窓が見つける。
    /// 窓に渡す PATH も足した物。前から見つかる物は前と同じ物を選び、窓の PATH も変えない。
    #[cfg(windows)]
    #[test]
    fn ログインの窓は_開いたあとに入れた_claude_code_も見つける() {
        use std::ffi::OsString;
        let current = OsString::from(r"C:\Windows\System32;C:\Old");
        let links = Path::new(r"C:\Users\u\AppData\Local\Microsoft\WinGet\Links");
        let saved = [
            OsString::from(r"C:\Windows\System32"),
            OsString::from(links.as_os_str()),
        ];
        let in_links = links.join("claude.exe");
        let (claude, path) =
            login_target(&current, &saved, Some(Path::new("home")), |p| p == in_links).expect("見つかる");
        assert_eq!(claude, in_links);
        let path = path.expect("窓にも足した PATH を渡す");
        assert_eq!(
            std::env::split_paths(&path).collect::<Vec<_>>(),
            [r"C:\Windows\System32", r"C:\Old", links.to_str().unwrap()].map(PathBuf::from)
        );
        // 今の PATH にあるときは、そちらが先（前と同じ物を選ぶ）
        let in_old = Path::new(r"C:\Old").join("claude.exe");
        let (claude, _) = login_target(&current, &saved, None, |p| p == in_old || p == in_links).unwrap();
        assert_eq!(claude, in_old);
        // 保存された PATH に新しい物が無ければ、窓の PATH は変えない
        let (_, path) = login_target(&current, &saved[..1], None, |p| p == in_old).unwrap();
        assert_eq!(path, None);
        // どこにも無ければ見つからない（ホームの下も見たうえで）
        assert_eq!(login_target(&current, &saved, Some(Path::new("home")), |_| false), None);
    }

    /// 本物の登録簿: 全員用の PATH を `%SystemRoot%` を置き換えて読める（Windows は REG_EXPAND_SZ で保存する）。
    #[cfg(windows)]
    #[test]
    fn 本物の登録簿から全員用の_path_を置き換えて読む() {
        let saved: Vec<String> = saved_paths()
            .iter()
            .map(|p| p.to_string_lossy().to_lowercase())
            .collect();
        let root = std::env::var("SystemRoot").unwrap().to_lowercase();
        let machine = saved.first().expect("全員用の PATH");
        assert!(machine.contains(&format!("{root}\\system32")), "{machine}");
        assert!(!machine.contains("%systemroot%"), "{machine}");
    }
}
