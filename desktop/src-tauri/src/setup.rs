//! 受け取り役の出力から、確認に必要な欄だけを画面に返す。
mod owner;
pub use owner::*;

use crate::{
    connect::{self, ConnectState, SetupOutcome},
    server, sign,
};
use serde::{Deserialize, Serialize};
use std::{
    io::Write as _,
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;

const LAUNCH: &str = "受け取り役を動かせませんでした。";
const STATUS_ERROR: &str = "今の様子を確かめられませんでした。もう一度お試しください。";
const TIMEOUT: Duration = Duration::from_secs(90);

/// このフォルダの受け取り役。手で入れ替えてきたパソコンは、組み立てたときの名前のまま動いている。
/// 探す順は、受け取り役の `setup::resident`（receiver-rs/src/setup.rs）と同じ。
fn resident(dir: &Path) -> PathBuf {
    let usual = dir.join(connect::RECEIVER_FILE);
    let built = dir.join("xandurbolte-receiver-rs.exe");
    if !usual.is_file() && built.is_file() {
        built
    } else {
        usual
    }
}

fn installed() -> Result<PathBuf, String> {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .filter(|dir| dir.is_absolute())
        .map(|dir| resident(&dir.join("xandurbolte-receiver")))
        .ok_or_else(|| LAUNCH.into())
}

fn bundled() -> Result<PathBuf, String> {
    connect::receiver_path().map_err(|_| LAUNCH.into())
}

#[derive(Deserialize, Serialize)]
struct Device {
    name: String,
    fingerprint: String,
}

/// 受け取り役の `--setup-status` の JSON（docs/in-app-setup.md §2）。ここに無い欄は画面へ渡さない。
#[derive(Deserialize, Serialize)]
struct Status {
    v: u8,
    version: String,
    installed: bool,
    running: bool,
    runner: String,
    claude: bool,
    login: Option<String>,
    require_signature: bool,
    vouch: bool,
    vouch_supported: Option<bool>,
    guard: String,
    hello_key: String,
    key_registered: bool,
    signers: Vec<Device>,
    window: String,
    hook: String,
    hook_file: String,
    hook_entry: String,
}

impl Status {
    /// Claude Code を公式の入れ方で入れる（新しくする）必要があるか。
    fn needs_claude(&self) -> bool {
        self.runner != "codex" && (!self.claude || self.vouch_supported == Some(false))
    }
}

#[derive(Serialize)]
pub struct SetupStatus {
    #[serde(flatten)]
    status: Status,
    pending: bool,
    server: Option<String>,
    old_receiver: bool,
}

/// 失敗の理由を、時刻つきで 1 行残す（Windows では `%LOCALAPPDATA%\<識別子>\logs\setup.log`）。
/// 鍵・合言葉・受け取り役の答えの中身は書かない。
fn note(app: &AppHandle, what: &str, why: &str) {
    if let Ok(dir) = app.path().app_log_dir() {
        let _ = note_in(&dir, what, why);
    }
}

fn note_in(dir: &Path, what: &str, why: &str) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join("setup.log");
    let full = std::fs::metadata(&path).is_ok_and(|file| file.len() > 256 * 1024);
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(!full)
        .truncate(full)
        .open(path)?;
    let now = chrono::Local::now().format("%Y-%m-%dT%H:%M:%S%:z");
    let why = why.split_whitespace().collect::<Vec<_>>().join(" ");
    writeln!(file, "{now} {what} NG {why}")
}

/// 本人が取り消した物は、失敗として残さない。
pub(crate) fn note_outcome(app: &AppHandle, what: &str, result: &Result<SetupOutcome, String>) {
    match result {
        Ok(out) if out.ok || out.reason == "canceled" => {}
        Ok(out) => note(app, what, &format!("{} {}", out.reason, out.message)),
        Err(message) => note(app, what, message),
    }
}

/// 今の様子を読めなかった理由。受け取り役の答えの中身は写さない。
enum Unread {
    Crashed(String),
    Other(String),
}

impl Unread {
    fn text(self) -> String {
        match self {
            Self::Crashed(text) | Self::Other(text) => text,
        }
    }
}

fn status_at(path: PathBuf, check_login: bool, timeout: Duration) -> Result<Status, Unread> {
    let mut command = Command::new(path);
    command.arg("--setup-status");
    if check_login {
        command.arg("--login");
    }
    match connect::run_hidden(command, timeout) {
        Ok(Some(done)) => parse_status(&done),
        Ok(None) => Err(Unread::Other(format!(
            "{} 秒たっても答えませんでした",
            timeout.as_secs()
        ))),
        Err(error) => Err(Unread::Other(match error.raw_os_error() {
            Some(code) => format!("動かせませんでした（Windows の番号 {code}）"),
            None => "動かせませんでした".into(),
        })),
    }
}

fn parse_status(done: &connect::Finished) -> Result<Status, Unread> {
    if let Some(why) = connect::crash(done.code) {
        return Err(Unread::Crashed(why));
    }
    if !done.success {
        let code = done.code.map_or("なし".into(), |code| code.to_string());
        return Err(Unread::Other(format!("失敗しました（終わりの番号 {code}）")));
    }
    let status: Status = serde_json::from_str(&done.stdout).map_err(|error| {
        let text = error.to_string();
        // 足りない欄の名前だけは出す。ほかの文は、答えの中身を含むことがある。
        let place = if text.starts_with("missing field") {
            text
        } else {
            format!("{} 字のうち {} 字目", done.stdout.len(), error.column())
        };
        Unread::Other(format!("答えを読み取れませんでした（{place}）"))
    })?;
    if status.v != 1 {
        return Err(Unread::Other(format!("答えの形が違います（v={}）", status.v)));
    }
    Ok(status)
}

/// 入っている受け取り役に聞き、だめならアプリの中の物に聞く。2 つ目の値は「入っている物が前の版」。
fn read_status(local: Option<PathBuf>, inside: PathBuf, check_login: bool) -> Result<(Status, bool), String> {
    let start = Instant::now();
    let mut why = String::new();
    let old = local.is_some();
    if let Some(path) = local {
        match status_at(path, check_login, Duration::from_secs(60)) {
            Ok(status) => return Ok((status, false)),
            // 落ちるのは前の版だからではない。「前の版なので外してください」とは案内しない。
            Err(Unread::Crashed(text)) => return Err(format!("入っている受け取り役が、{text}。")),
            Err(other) => why = format!("入っている受け取り役が、{}。", other.text()),
        }
    }
    status_at(inside, check_login, TIMEOUT.saturating_sub(start.elapsed()))
        .map(|status| (status, old))
        .map_err(|error| format!("{why}アプリの中の受け取り役が、{}。", error.text()))
}

fn status_error(why: &str) -> String {
    format!("{STATUS_ERROR}\n理由: {why}")
}

#[tauri::command]
pub async fn setup_status(app: AppHandle, check_login: bool) -> Result<SetupStatus, String> {
    let state = app.state::<ConnectState>();
    state.allow_install(false);
    let read = tauri::async_runtime::spawn_blocking(move || {
        let local = installed().ok().filter(|path| path.is_file());
        read_status(local, bundled()?, check_login)
    })
    .await
    .unwrap_or_else(|_| Err("アプリの中の処理が止まりました。".into()));
    let (status, old_receiver) = read.map_err(|why| {
        note(&app, "status", &why);
        status_error(&why)
    })?;
    state.allow_install(!old_receiver && status.needs_claude());
    Ok(SetupStatus {
        status,
        old_receiver,
        pending: state.has_code(),
        server: app
            .state::<server::ServerState>()
            .get()
            .map(|url| url.to_string()),
    })
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Op {
    Protect,
    VouchOn,
    VouchOff,
    Unprotect,
    Uninstall,
}

impl Op {
    fn name(self) -> &'static str {
        match self {
            Self::Protect => "protect",
            Self::VouchOn => "vouch-on",
            Self::VouchOff => "vouch-off",
            Self::Unprotect => "unprotect",
            Self::Uninstall => "uninstall",
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Signer {
    key_id: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    require_signature: bool,
    unsigned_box: bool,
    unsigned_check: String,
    vouch: bool,
    merge_config_changes: bool,
    team_goals: bool,
    signers: Vec<Signer>,
}

/// 本人が署名する文（docs/in-app-setup.md §3）。知らない欄があれば、見せていない物に署名させないために断る。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Challenge {
    v: u8,
    kind: String,
    op: Op,
    account_id: String,
    machine_id: String,
    nonce: String,
    at: String,
    settings: Settings,
}

/// 画面に見せる要約。署名する文そのものは渡さない。
#[derive(Serialize)]
pub struct Preview {
    id: String,
    op: Op,
    require_signature: bool,
    unsigned_box: bool,
    loose_check: bool,
    vouch: bool,
    merge_config_changes: bool,
    team_goals: bool,
    signers: Vec<Device>,
    fingerprint: String,
}

impl Challenge {
    fn parse(payload: &str, op: Op) -> Result<Self, String> {
        let error = "守りの設定の内容を確かめられませんでした。";
        if payload.chars().count() > 20_000 {
            return Err(error.into());
        }
        let value: Self = serde_json::from_str(payload).map_err(|_| error)?;
        let key = |id: &str| id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit());
        let settings = &value.settings;
        if value.v != 1
            || value.kind != "owner"
            || value.op != op
            || value.nonce.is_empty()
            || value.at.is_empty()
            // 設定が壊れたパソコンを外すときだけは、誰の物かが分からないままでよい。
            || (op != Op::Uninstall && (value.account_id.is_empty() || value.machine_id.is_empty()))
            || !matches!(settings.unsigned_check.as_str(), "strict" | "free")
            || !settings.signers.iter().all(|signer| key(&signer.key_id))
        {
            return Err(error.into());
        }
        Ok(value)
    }

    fn preview(self, id: &str, key_id: &str) -> Preview {
        let settings = self.settings;
        Preview {
            id: id.into(),
            op: self.op,
            require_signature: settings.require_signature,
            unsigned_box: settings.unsigned_box,
            loose_check: settings.unsigned_check == "free",
            vouch: settings.vouch,
            merge_config_changes: settings.merge_config_changes,
            team_goals: settings.team_goals,
            signers: settings
                .signers
                .into_iter()
                .map(|signer| Device {
                    fingerprint: sign::fingerprint(&signer.key_id),
                    name: signer.name,
                })
                .collect(),
            fingerprint: sign::fingerprint(key_id),
        }
    }
}

/// 足す中身は画面で見せて、本人がボタンを押したときだけ動く。足しても外しても守りは弱まらない
/// （照合OKが出なければ署名待ちに戻るだけ）ので、Windows Hello は求めない。
#[tauri::command]
pub async fn origin_hook(app: AppHandle, on: bool) -> Result<SetupOutcome, String> {
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut command = Command::new(installed()?);
        command.args(["--origin-hook", if on { "on" } else { "off" }]);
        let result = connect::run_hidden(command, TIMEOUT)
            .map_err(|_| LAUNCH)?
            .ok_or("時間がかかりすぎたため、止めました。")?;
        connect::parse_setup_output(&result.stdout)
            .or_else(|| connect::parse_setup_output(&result.stderr))
            .ok_or_else(|| match connect::crash(result.code) {
                Some(why) => status_error(&format!("入っている受け取り役が、{why}。")),
                None => status_error("受け取り役の結果を読み取れませんでした。"),
            })
    })
    .await
    .unwrap_or_else(|_| Err(LAUNCH.into()));
    note_outcome(&app, "origin-hook", &result);
    result
}

#[tauri::command]
pub fn vouch_consent_window() -> Result<(), String> {
    let mut command = Command::new(installed()?);
    command.arg("--vouch-consent");
    connect::run_visible(command).map_err(|_| "許可の窓を開けませんでした。".into())
}

#[tauri::command]
pub fn checker_text() -> &'static str {
    include_str!("../../../docs/照合する係の手順.md")
}

#[tauri::command]
pub fn open_hello_settings(app: AppHandle) -> Result<(), String> {
    app.opener()
        .open_url("ms-settings:signinoptions", None::<&str>)
        .map_err(|_| "Windows の設定を開けませんでした。".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> serde_json::Value {
        serde_json::json!({
            "v":1, "version":"0.6.0", "installed":true, "running":true, "runner":"claude", "claude":true,
            "login":"ok", "require_signature":true, "vouch":true, "vouch_supported":true, "guard":"ok",
            "hello_key":"yes", "key_registered":true, "signers":[{"name":"端末", "fingerprint":"例", "extra":true}],
            "window":"receiving", "hook":"off", "hook_file":"settings.json", "hook_entry":"{}", "extra":42
        })
    }

    #[test]
    fn 状態は決まった欄だけを返す() {
        let mut input = sample();
        let status: Status = serde_json::from_value(input.clone()).unwrap();
        let output = serde_json::to_value(status).unwrap();
        assert!(output.get("extra").is_none());
        assert!(output["signers"][0].get("extra").is_none());
        input["installed"] = "true".into();
        assert!(serde_json::from_value::<Status>(input).is_err());
    }

    fn finished(code: Option<i32>, stdout: &str) -> connect::Finished {
        connect::Finished {
            success: code == Some(0),
            code,
            stdout: stdout.into(),
            stderr: String::new(),
        }
    }

    #[test]
    fn 読めなかった理由は答えの中身を写さずに言う() {
        let why = |code, stdout: &str| match parse_status(&finished(code, stdout)) {
            Ok(_) => panic!(),
            Err(why) => why.text(),
        };
        assert!(parse_status(&finished(Some(0), &sample().to_string())).is_ok());
        assert_eq!(
            why(Some(0xC000_0005_u32 as i32), ""),
            "途中で落ちました（0xC0000005）"
        );
        assert_eq!(why(Some(2), ""), "失敗しました（終わりの番号 2）");
        assert_eq!(why(Some(-1), ""), "失敗しました（終わりの番号 -1）");
        let mut input = sample();
        input["v"] = 2.into();
        assert_eq!(why(Some(0), &input.to_string()), "答えの形が違います（v=2）");
        input["installed"] = "ひみつ".into();
        let text = why(Some(0), &input.to_string());
        assert!(text.starts_with("答えを読み取れませんでした（") && !text.contains("ひみつ"));
        input.as_object_mut().unwrap().remove("installed");
        assert!(why(Some(0), &input.to_string()).contains("missing field `installed`"));
    }

    /// 本物のプログラムを、落ちたときの番号で終わらせる。
    #[cfg(windows)]
    #[test]
    fn 入っている受け取り役が落ちたら前の版とは言わない() {
        let dir = std::env::temp_dir().join(format!("xb-status-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let program = |name: &str, body: &str| {
            let path = dir.join(name);
            std::fs::write(&path, format!("@echo off\r\n{body}\r\n")).unwrap();
            path
        };
        let answer = dir.join("answer.json");
        std::fs::write(&answer, sample().to_string()).unwrap();
        let good = program("good.cmd", "type \"%~dp0answer.json\"");
        let dead = program("dead.cmd", "exit -1073741819");
        let past = program("past.cmd", "exit 2");
        let read = |local: Option<&PathBuf>, inside: &PathBuf| {
            read_status(local.cloned(), inside.clone(), false).map(|(_, old)| old)
        };
        assert_eq!(read(Some(&good), &dead), Ok(false));
        assert_eq!(read(Some(&past), &good), Ok(true));
        assert_eq!(read(None, &good), Ok(false));
        assert_eq!(
            read(Some(&dead), &good),
            Err("入っている受け取り役が、途中で落ちました（0xC0000005）。".into())
        );
        assert_eq!(
            read(Some(&past), &dir.join("none.exe")),
            Err("入っている受け取り役が、失敗しました（終わりの番号 2）。アプリの中の受け取り役が、動かせませんでした（Windows の番号 2）。".into())
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn 理由は_1_行ずつ足して大きくなりすぎたら始めから書く() {
        let dir = std::env::temp_dir().join(format!("xb-note-{}", uuid::Uuid::new_v4()));
        note_in(&dir, "status", "一つ目\n理由").unwrap();
        note_in(&dir, "setup", "二つ目").unwrap();
        let path = dir.join("setup.log");
        let text = std::fs::read_to_string(&path).unwrap();
        assert_eq!(text.lines().count(), 2);
        assert!(text.contains(" status NG 一つ目 理由\n") && text.ends_with(" setup NG 二つ目\n"));
        std::fs::write(&path, vec![b'x'; 256 * 1024 + 1]).unwrap();
        note_in(&dir, "status", "三つ目").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap().lines().count(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn 受け取り役は実際にある方の名前で探す() {
        let dir = std::env::temp_dir().join(format!("xb-resident-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let (usual, built) = (
            dir.join("xandurbolte-receiver.exe"),
            dir.join("xandurbolte-receiver-rs.exe"),
        );
        assert_eq!(resident(&dir), usual);
        std::fs::write(&built, "").unwrap();
        assert_eq!(resident(&dir), built);
        std::fs::write(&usual, "").unwrap();
        assert_eq!(resident(&dir), usual);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn 公式の入れ方を動かしてよいのは無いか古いときだけ() {
        let needs = |runner: &str, claude: bool, supported: Option<bool>| {
            let mut input = sample();
            input["runner"] = runner.into();
            input["claude"] = claude.into();
            input["vouch_supported"] = supported.into();
            serde_json::from_value::<Status>(input)
                .unwrap()
                .needs_claude()
        };
        assert!(needs("none", false, None));
        assert!(needs("claude", true, Some(false)));
        assert!(!needs("claude", true, Some(true)));
        assert!(!needs("claude", true, None));
        assert!(!needs("codex", false, None));
    }
}
