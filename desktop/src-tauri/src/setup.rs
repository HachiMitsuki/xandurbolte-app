//! 受け取り役の出力から、確認に必要な欄だけを画面に返す。
mod owner;
pub use owner::*;

use crate::{
    connect::{self, ConnectState, SetupOutcome},
    server, sign,
};
use serde::{Deserialize, Serialize};
use std::{
    path::PathBuf,
    process::Command,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;

const LAUNCH: &str = "受け取り役を動かせませんでした。";
const STATUS_ERROR: &str = "今の様子を確かめられませんでした。もう一度お試しください。";
const TIMEOUT: Duration = Duration::from_secs(90);

fn installed() -> Result<PathBuf, String> {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .filter(|dir| dir.is_absolute())
        .map(|dir| {
            dir.join("xandurbolte-receiver")
                .join(connect::RECEIVER_FILE)
        })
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

fn status_at(path: PathBuf, check_login: bool, timeout: Duration) -> Option<Status> {
    let mut command = Command::new(path);
    command.arg("--setup-status");
    if check_login {
        command.arg("--login");
    }
    let result = connect::run_hidden(command, timeout).ok()??;
    if !result.success {
        return None;
    }
    serde_json::from_str(&result.stdout)
        .ok()
        .filter(|status: &Status| status.v == 1)
}

fn read_status(check_login: bool) -> Result<(Status, bool), String> {
    let start = Instant::now();
    let local = installed().ok().filter(|path| path.is_file());
    let old = local.is_some();
    if let Some(path) = local {
        if let Some(status) = status_at(path, check_login, Duration::from_secs(60)) {
            return Ok((status, false));
        }
    }
    status_at(
        bundled()?,
        check_login,
        TIMEOUT.saturating_sub(start.elapsed()),
    )
    .map(|status| (status, old))
    .ok_or_else(|| STATUS_ERROR.into())
}

#[tauri::command]
pub async fn setup_status(app: AppHandle, check_login: bool) -> Result<SetupStatus, String> {
    let state = app.state::<ConnectState>();
    state.allow_install(false);
    let (status, old_receiver) =
        tauri::async_runtime::spawn_blocking(move || read_status(check_login))
            .await
            .map_err(|_| STATUS_ERROR)??;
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
pub async fn origin_hook(on: bool) -> Result<SetupOutcome, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut command = Command::new(installed()?);
        command.args(["--origin-hook", if on { "on" } else { "off" }]);
        let result = connect::run_hidden(command, TIMEOUT)
            .map_err(|_| LAUNCH)?
            .ok_or("時間がかかりすぎたため、止めました。")?;
        connect::parse_setup_output(&result.stdout)
            .or_else(|| connect::parse_setup_output(&result.stderr))
            .ok_or_else(|| STATUS_ERROR.to_string())
    })
    .await
    .map_err(|_| LAUNCH)?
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
