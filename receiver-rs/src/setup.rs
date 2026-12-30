//! `--setup` / `--uninstall`: the receiver installs and removes itself (no PowerShell needed).
//!
//! Everything that depends on the OS (where Claude Code is, how the key is stored, how the resident task is
//! registered, the default folders) sits behind the `Platform` trait; `Windows` (scheduled task) and `Mac`
//! (launchd LaunchAgent) are written.
//! The order of the steps and the reason codes are in receiver-rs/README.md. A key (xbc_ / xbm_ / xbk_) is never
//! printed, logged or put in an error text.
use crate::{
    claude, codex, http,
    util::{self, Record, Result, Secret},
    winapi,
};
use serde_json::{json, Value};
use std::{
    env,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

/// The name of the resident job: the scheduled task name on Windows, the launchd label on macOS.
#[cfg(windows)]
pub const DEFAULT_TASK: &str = "Xandurbolte Receiver";
#[cfg(target_os = "macos")]
pub const DEFAULT_TASK: &str = "com.xandurbolte.receiver";
#[cfg(windows)]
pub const EXE_NAME: &str = "xandurbolte-receiver.exe";
#[cfg(target_os = "macos")]
pub const EXE_NAME: &str = "xandurbolte-receiver";
/// The name the build gives the program. A PC that was moved from the PowerShell receiver by hand (December 2026)
/// still runs it under this name.
#[cfg(windows)]
pub const BUILT_NAME: &str = "xandurbolte-receiver-rs.exe";
#[cfg(target_os = "macos")]
pub const BUILT_NAME: &str = "xandurbolte-receiver-rs";
const MCP_NAME: &str = "xandurbolte";

#[derive(Clone, PartialEq)]
pub struct SetupArgs {
    pub server: String,
    pub code: String,
    pub name: Option<String>,
    pub workdir: Option<PathBuf>,
    pub no_mcp: bool,
    pub require_signature: bool,
    pub task_name: String,
    /// `claude` or `codex`; None picks Claude Code when it is there, else Codex.
    pub runner: Option<String>,
}
impl Default for SetupArgs {
    fn default() -> Self {
        Self {
            server: String::new(),
            code: String::new(),
            name: None,
            workdir: None,
            no_mcp: false,
            require_signature: false,
            task_name: DEFAULT_TASK.into(),
            runner: None,
        }
    }
}
// The connect code must never reach a debug print.
impl std::fmt::Debug for SetupArgs {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SetupArgs").field("server", &self.server).field("code", &"<hidden>").finish_non_exhaustive()
    }
}
#[derive(Debug, Clone, PartialEq)]
pub struct UninstallArgs {
    pub remove_config: bool,
    pub task_name: String,
}
impl Default for UninstallArgs {
    fn default() -> Self {
        Self { remove_config: false, task_name: DEFAULT_TASK.into() }
    }
}

/// What the login check of the terminal Claude Code found.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Login {
    /// A short real call went through.
    Ok,
    /// Not logged in, or the saved login has run out and cannot be refreshed: `--setup` stops.
    No,
    /// The short call failed for another reason (no answer in time, a usage limit, the network): `--setup` goes on
    /// with a note (a request that fails later still says what to do, see `claude::login_failure`).
    Unsure,
    /// Codex only: the model in the Codex settings cannot be used with this account: `--setup` stops.
    NoModel,
}

/// Everything OS-specific. Tests use a fake.
pub trait Platform {
    fn computer_name(&self) -> String;
    fn default_workdir(&self) -> PathBuf;
    fn current_exe(&self) -> Result<PathBuf>;
    /// claude.exe on PATH, then the claude.ps1 next to a claude.cmd on PATH, then ~/.local/bin/claude.exe.
    fn find_claude(&self) -> Option<PathBuf>;
    fn pwsh_available(&self) -> bool;
    /// codex.exe (then codex.cmd) on PATH, then where the official installer puts it, on Windows; `codex` on PATH and
    /// the usual folders on macOS.
    fn find_codex(&self) -> Option<PathBuf>;
    /// Called once before `find_claude` / `find_codex`. Windows adds the PATH saved for the machine and the user
    /// (see `add_saved_path`); macOS does nothing.
    fn refresh_path(&self) {}
    /// The login of Codex, checked the way the resident will use it (see `check_codex_login`).
    fn codex_login(&self, codex: &Path) -> Login;
    /// `codex mcp get xandurbolte` exits with 0.
    fn codex_mcp_exists(&self, codex: &Path) -> bool;
    /// The login of the terminal Claude Code, checked the way the resident will use it (see `check_login`).
    fn claude_login(&self, claude: &Path) -> Login;
    /// `claude mcp get xandurbolte` exits with 0.
    fn mcp_exists(&self, claude: &Path) -> bool;
    fn mcp_add(&self, claude: &Path, url: &str, key: &str) -> bool;
    fn mcp_remove(&self, claude: &Path) -> bool;
    fn write_key(&self, path: &Path, key: &str) -> Result<()>;
    fn read_key(&self, path: &Path) -> Result<Secret>;
    #[cfg_attr(target_os = "macos", allow(dead_code))] // only the Windows task XML names a user
    fn task_user(&self) -> String;
    fn task_exists(&self, name: &str) -> bool;
    fn task_create(&self, name: &str, xml: &str) -> Result<()>;
    fn task_end(&self, name: &str) -> bool;
    fn task_delete(&self, name: &str) -> bool;
    fn task_run(&self, name: &str) -> bool;
    /// Stops the resident receiver started from exactly this exe (not this process). Ending the task alone can leave it running.
    fn stop_installed(&self, exe: &Path);
}

/// (reason code, one Japanese line: what happened + what to do next). Codes are ASCII on purpose: PowerShell can
/// garble Japanese, so the last line `RESULT=NG <code>` is what a caller reads.
#[cfg(windows)]
const TASK_FAILED: &str = "常駐の予定（ログオン時に受け取り役を起動する設定）を作れませんでした。入れかけた物は元に戻しました。指示文をもう一度コピーして貼ってください。";
#[cfg(target_os = "macos")]
const TASK_FAILED: &str = "常駐の設定（ログインしたときに受け取り役を自動で起動する launchd の設定）を作れませんでした。入れかけた物は元に戻しました。指示文をもう一度コピーして貼ってください。";
/// The receiver runs the terminal Claude Code (`claude`), whose login is not the one of the Claude desktop app
/// (2026-12-17: logged in to the app on a MacBook, the terminal login had run out, every request failed).
#[cfg(windows)]
const NOT_LOGGED_IN: &str = "このパソコンのターミナル版 Claude Code（claude コマンド）のログインが切れているか、ログインしていません（Claude のアプリのログインとは別です）。PowerShell などのターミナルで claude auth login をしてログインしてから、指示文をもう一度貼ってください（30 分を過ぎたら、Yuirelay でコピーし直してください）。";
#[cfg(target_os = "macos")]
const NOT_LOGGED_IN: &str = "このパソコンのターミナル版 Claude Code（claude コマンド）のログインが切れているか、ログインしていません（Claude のアプリのログインとは別です）。Mac の「ターミナル」アプリで claude auth login をしてログインしてから、指示文をもう一度貼ってください（30 分を過ぎたら、Yuirelay でコピーし直してください）。";
// Codex: the way to connect is the desktop app's button "セットアップを始める" only (2026-12-18: the instruction text
// pasted into Codex was stopped by Codex twice; the button worked). So the Codex lines point back to the button, not
// to pasting the instruction text again. macOS has no desktop app: there the lines only say to try again.
#[cfg(windows)]
const NO_CLAUDE: &str = "Claude Code も Codex も見つかりません。Claude Code を公式の入れ方（https://code.claude.com/docs/en/setup ）で入れてログインしてから、Yuirelay で指示文をもう一度コピーして貼ってください。Codex を使うときは、Codex を入れて codex login をしてから、パソコン版の「セットアップを始める」をもう一度押してください（指示文は Codex に貼っても止められます）。";
#[cfg(target_os = "macos")]
const NO_CLAUDE: &str = "Claude Code も Codex も見つかりません。Claude Code を公式の入れ方（https://code.claude.com/docs/en/setup ）で入れてログインしてから、Yuirelay で指示文をもう一度コピーして貼ってください（Mac で Codex だけを使ってつなぐ道は、いまはありません）。";
#[cfg(windows)]
const CODEX_NOT_LOGGED_IN: &str = "このパソコンの Codex（codex コマンド）にログインしていないか、ログインが切れています。PowerShell などのターミナルで codex login をしてから、Yuirelay に戻って、パソコン版の「セットアップを始める」をもう一度押してください。";
#[cfg(target_os = "macos")]
const CODEX_NOT_LOGGED_IN: &str = "このパソコンの Codex（codex コマンド）にログインしていないか、ログインが切れています。Mac の「ターミナル」アプリで codex login をしてから、やり直してください（つなぐ鍵はまだ使われていません）。";
#[cfg(windows)]
const CODEX_MODEL_UNAVAILABLE: &str = "このパソコンの Codex の設定にあるモデルが、このアカウントでは使えません。Codex の設定（ユーザーのフォルダの .codex/config.toml の model）を使えるモデルに直すか消してから、Yuirelay に戻って、パソコン版の「セットアップを始める」をもう一度押してください。";
#[cfg(target_os = "macos")]
const CODEX_MODEL_UNAVAILABLE: &str = "このパソコンの Codex の設定にあるモデルが、このアカウントでは使えません。Codex の設定（ユーザーのフォルダの .codex/config.toml の model）を使えるモデルに直すか消してから、やり直してください（つなぐ鍵はまだ使われていません）。";
const CODEX_LOGIN_UNSURE: &str = "注意: Codex を短く動かしてログインを確かめましたが、ログイン以外の理由で確かめきれませんでした。このまま続けます。テストの依頼が失敗したら、ターミナルで codex login をしてください。";
const LOGIN_UNSURE: &str = "注意: ターミナル版 Claude Code を短く動かしてログインを確かめましたが、ログイン以外の理由（時間切れ・使用量の上限・ネットなど）で確かめきれませんでした。このまま続けます。テストの依頼が失敗したら、ターミナルで claude auth login をしてください。";
pub const REASONS: &[(&str, &str)] = &[
    ("bad-server", "サーバーの住所が正しくありません（https で始まる住所だけ使えます）。Yuirelay の画面で指示文をもう一度コピーして貼ってください。"),
    ("bad-code", "指示文のつなぐ鍵の形が正しくありません。Yuirelay の画面で指示文をもう一度コピーして貼ってください。"),
    ("bad-args", "指定した内容（パソコンの名前や引数）が正しくありません。名前は前後の空白を除いて 1〜64 文字にして、指示文をもう一度コピーして貼ってください。"),
    ("already-installed", "このパソコンにはもう受け取り役が入っています。入れ直すときは、先に --uninstall --remove-config で外してください。"),
    ("no-claude", NO_CLAUDE),
    // Only with `--runner codex` (typed by hand; neither the instruction text nor the desktop app passes it).
    ("no-codex", "Codex が見つかりません。Codex を入れて codex login をしてから、やり直してください（つなぐ鍵はまだ使われていません）。"),
    // Never given on macOS (PowerShell is not used there).
    ("no-pwsh", "Claude Code の起動に PowerShell 7（pwsh）が要りますが見つかりません。PowerShell 7 を入れるか、Claude Code を公式の入れ方（https://code.claude.com/docs/en/setup ）で入れ直してから、指示文をもう一度コピーして貼ってください。"),
    ("claude-not-logged-in", NOT_LOGGED_IN),
    ("codex-not-logged-in", CODEX_NOT_LOGGED_IN),
    ("codex-model-unavailable", CODEX_MODEL_UNAVAILABLE),
    ("workdir-failed", "作業フォルダを使えません（作れない・フォルダではない）。--workdir で別のフォルダを指定するか、フォルダの場所を確かめてから、指示文をもう一度コピーして貼ってください。"),
    ("copy-failed", "受け取り役の実行ファイルを設定フォルダへ写せませんでした。フォルダの場所・空き容量・他のプログラムが使っていないかを確かめて、指示文をもう一度コピーして貼ってください。"),
    ("name-taken", "同じ名前のパソコンがすでに登録されています。--name で別の名前を指定し、Yuirelay で指示文をもう一度コピーして貼ってください。"),
    ("code-unusable", "この指示文のつなぐ鍵は使えません（期限切れ・使用済み・作り直し済み）。Yuirelay の画面で指示文をもう一度コピーしてください。"),
    ("machine-limit", "つなげるパソコンの数が上限に達しています。Yuirelay の画面の「パソコン」で、使っていないパソコンを外してから、指示文をもう一度コピーして貼ってください（つなぐ鍵はまだ使われていません）。"),
    ("network", "サーバーとうまくやり取りできませんでした。ネットのつながりを確かめ、Yuirelay の画面で指示文をもう一度コピーしてやり直してください。"),
    ("save-failed", "パソコンの鍵と設定を保存できませんでした。入れかけた物は元に戻しました。フォルダの場所を確かめ、指示文をもう一度コピーして貼ってください。"),
    ("mcp-failed", "AI の口（Claude Code から Yuirelay を使う設定）を足せませんでした。入れかけた物は元に戻しました。指示文をもう一度コピーして貼るか、--no-mcp を付けてやり直してください。"),
    ("task-failed", TASK_FAILED),
    ("first-contact-failed", "サーバーへの最初の連絡に失敗しました。入れかけた物は元に戻しました。ネットのつながりを確かめ、Yuirelay で指示文をもう一度コピーして貼ってください。"),
    ("remove-failed", "鍵や設定のファイルを消せませんでした。受け取り役のプログラムが動いていないか確かめて、もう一度 --uninstall を実行してください。"),
];
pub fn reason(code: &str) -> &'static str {
    REASONS.iter().find(|(c, _)| *c == code).map(|(_, text)| *text).unwrap_or("")
}
fn say(out: &mut dyn Write, line: &str) {
    let _ = writeln!(out, "{line}");
    let _ = out.flush();
}
fn finish_ng(out: &mut dyn Write, code: &str) -> i32 {
    say(out, reason(code));
    say(out, &format!("RESULT=NG {code}"));
    1
}
/// Used by main for argument mistakes that parse_args catches before any step runs.
pub fn print_bad_args(out: &mut dyn Write) {
    let _ = finish_ng(out, "bad-args");
}

fn wipe(bytes: &mut [u8]) {
    for b in bytes {
        unsafe { std::ptr::write_volatile(b, 0) };
    }
}
fn origin_url(o: &http::Origin) -> String {
    let host = if o.host.contains(':') { format!("[{}]", o.host) } else { o.host.clone() };
    let default = if o.secure { 443 } else { 80 };
    format!("{}://{host}{}", if o.secure { "https" } else { "http" }, if o.port == default { String::new() } else { format!(":{}", o.port) })
}
fn code_shape(code: &str) -> bool {
    code.strip_prefix("xbc_").is_some_and(|v| v.len() == 43 && util::token(v, 43))
}
fn ai_key_shape(key: &str) -> bool {
    key.strip_prefix("xbk_").is_some_and(|v| v.len() == 43 && util::token(v, 43))
}
/// The receiver in this folder: the name `--setup` gives it, or the built name when only that one is there.
/// The desktop app looks in the same order (desktop/src-tauri/src/setup.rs).
pub(crate) fn resident(dir: &Path) -> PathBuf {
    let (usual, built) = (dir.join(EXE_NAME), dir.join(BUILT_NAME));
    if !usual.is_file() && built.is_file() {
        built
    } else {
        usual
    }
}
pub(crate) fn same_path(a: &Path, b: &Path) -> bool {
    let norm = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf()).to_string_lossy().to_lowercase();
    norm(a) == norm(b)
}
fn xml_escape(t: &str) -> String {
    t.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&apos;")
}
/// The scheduled task: at logon of this user, interactive, limited rights, no second copy, no time limit, runs on
/// battery, restarts up to 3 times 1 minute apart. The receiver is started through `conhost.exe --headless`
/// (started directly, a black console window would stay on screen; see README).
#[cfg(windows)]
pub fn task_xml(user: &str, exe: &Path, config_dir: Option<&Path>, workdir: &Path) -> String {
    let mut arguments = format!("--headless \"{}\"", exe.display());
    if let Some(dir) = config_dir {
        arguments.push_str(&format!(" --config-dir \"{}\"", dir.display()));
    }
    let user = xml_escape(user);
    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Xandurbolte receiver (installed by --setup)</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>{user}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>{user}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>false</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>conhost.exe</Command>
      <Arguments>{}</Arguments>
      <WorkingDirectory>{}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"#,
        xml_escape(&arguments),
        xml_escape(&workdir.display().to_string())
    )
}

/// A launchd label: letters, digits, dot, underscore and hyphen, 1 to 128 characters. Checked on macOS, where the
/// label becomes a file name and a launchctl argument.
#[cfg_attr(windows, allow(dead_code))]
fn label_ok(label: &str) -> bool {
    (1..=128).contains(&label.len()) && label.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}
/// The launchd LaunchAgent (a property list): starts at login, starts again 60 seconds after a failed end, keeps
/// the PATH of the shell that ran `--setup` (launchd's own PATH is short, and a Claude Code installed with npm
/// would not find node), writes no output files (the receiver keeps its own log in the config folder).
#[cfg_attr(windows, allow(dead_code))]
fn launch_agent_plist(label: &str, exe: &Path, config_dir: Option<&Path>, workdir: &Path, path_env: &str) -> String {
    let mut arguments = format!("    <string>{}</string>\n", xml_escape(&exe.display().to_string()));
    if let Some(dir) = config_dir {
        arguments.push_str(&format!(
            "    <string>--config-dir</string>\n    <string>{}</string>\n",
            xml_escape(&dir.display().to_string())
        ));
    }
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{label}</string>
  <key>ProgramArguments</key>
  <array>
{arguments}  </array>
  <key>WorkingDirectory</key>
  <string>{workdir}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>60</integer>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>{path}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>/dev/null</string>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
"#,
        label = xml_escape(label),
        workdir = xml_escape(&workdir.display().to_string()),
        path = xml_escape(path_env),
    )
}
/// The definition of the resident job in the form of this OS (the scheduled task XML or the LaunchAgent plist).
fn task_definition(p: &dyn Platform, label: &str, exe: &Path, config_dir: Option<&Path>, workdir: &Path) -> String {
    #[cfg(windows)]
    {
        let _ = label;
        task_xml(&p.task_user(), exe, config_dir, workdir)
    }
    #[cfg(target_os = "macos")]
    {
        let _ = p;
        launch_agent_plist(label, exe, config_dir, workdir, &env::var("PATH").unwrap_or_default())
    }
}
/// Creates the config folder (and what is missing above it). On macOS a new folder is private (0700): the key and
/// the copies of requests inside are protected by the folder and file permissions, not by encryption.
fn make_config_dir(dir: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        std::fs::create_dir_all(dir)
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        let existed = dir.exists();
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
        if !existed {
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
        }
        Ok(())
    }
}

/// What `--setup` has changed so far, so that a failure after the key was spent can put everything back.
struct Undo<'a> {
    p: &'a dyn Platform,
    dir: &'a Path,
    task: &'a str,
    origin: Option<http::Origin>,
    machine_key: Option<Secret>,
    created_dir: bool,
    created_workdir: Option<PathBuf>,
    copied_exe: Option<PathBuf>,
    wrote_key: bool,
    wrote_ai_key: bool,
    wrote_config: bool,
    mcp_claude: Option<PathBuf>,
    task_created: bool,
}
impl Undo<'_> {
    /// Does everything it can; a failing part does not stop the rest.
    fn rollback(&mut self) {
        if let (Some(origin), Some(key)) = (&self.origin, &self.machine_key) {
            let _ = http::post(origin, "/api/machine/unregister", &key.0, &json!({}));
        }
        if let Some(claude) = &self.mcp_claude {
            self.p.mcp_remove(claude);
        }
        if self.task_created {
            self.p.task_delete(self.task);
        }
        if self.wrote_key {
            let _ = std::fs::remove_file(self.dir.join("key.dpapi"));
        }
        if self.wrote_ai_key {
            let _ = std::fs::remove_file(self.dir.join("ai-key.dpapi"));
        }
        if self.wrote_config {
            let _ = std::fs::remove_file(self.dir.join("config.json"));
        }
        if let Some(exe) = &self.copied_exe {
            remove_with_retry(exe);
        }
        if self.created_dir {
            let _ = std::fs::remove_dir(self.dir);
        }
        if let Some(work) = &self.created_workdir {
            let _ = std::fs::remove_dir(work);
        }
        self.machine_key = None;
    }
}
fn remove_with_retry(path: &Path) -> bool {
    for _ in 0..10 {
        match std::fs::remove_file(path) {
            Ok(()) => return true,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return true,
            Err(_) => thread::sleep(Duration::from_millis(300)),
        }
    }
    false
}
fn valid_name(name: &str) -> bool {
    (1..=64).contains(&name.chars().count()) && !name.chars().any(char::is_control)
}

pub fn setup(p: &dyn Platform, default_dir: &Path, dir: &Path, args: SetupArgs, out: &mut dyn Write) -> i32 {
    let code = Secret(args.code.clone());
    let mut undo = Undo {
        p,
        dir,
        task: &args.task_name,
        origin: None,
        machine_key: None,
        created_dir: false,
        created_workdir: None,
        copied_exe: None,
        wrote_key: false,
        wrote_ai_key: false,
        wrote_config: false,
        mcp_claude: None,
        task_created: false,
    };
    match run_setup(p, default_dir, dir, &args, &code, &mut undo, out) {
        Ok(name) => {
            say(out, &format!("つながりました（{name}）。Yuirelay の画面に戻ってください。1〜2 分で緑になります。"));
            say(out, "RESULT=OK");
            0
        }
        Err((failure, _)) => {
            undo.rollback();
            finish_ng(out, failure)
        }
    }
}
type Step<T> = std::result::Result<T, (&'static str, bool)>;
fn run_setup(
    p: &dyn Platform,
    default_dir: &Path,
    dir: &Path,
    args: &SetupArgs,
    code: &Secret,
    undo: &mut Undo,
    out: &mut dyn Write,
) -> Step<String> {
    // 1. arguments
    if cfg!(target_os = "macos") && !label_ok(&args.task_name) {
        return Err(("bad-args", false));
    }
    let origin = http::Origin::parse(&args.server).map_err(|_| ("bad-server", false))?;
    if !code_shape(&code.0) {
        return Err(("bad-code", false));
    }
    let name = args.name.clone().unwrap_or_else(|| p.computer_name());
    let name = name.trim().to_owned();
    if !valid_name(&name) {
        return Err(("bad-args", false));
    }
    // 2. already installed (the key is not used)
    if dir.join("config.json").exists() || dir.join("key.dpapi").exists() || dir.join("owner.json").exists() {
        return Err(("already-installed", false));
    }
    // 3. the AI of this PC: Claude Code (the way it always was), or Codex when asked for (`--runner codex`) or when
    // there is no Claude Code. Nothing changes for a PC that has Claude Code and no `--runner`.
    // First, also look where a newly opened window would (an AI installed after our caller was opened).
    p.refresh_path();
    let (tool, use_codex) = match args.runner.as_deref() {
        Some("codex") => (p.find_codex().ok_or(("no-codex", false))?, true),
        Some(_) => (p.find_claude().ok_or(("no-claude", false))?, false),
        None => match p.find_claude() {
            Some(c) => (c, false),
            None => (p.find_codex().ok_or(("no-claude", false))?, true),
        },
    };
    if !use_codex && claude::extension(&tool.to_string_lossy()) == "ps1" && !p.pwsh_available() {
        return Err(("no-pwsh", false));
    }
    // 4. logged in (the terminal Claude Code or Codex; the desktop app's login is separate). Before the connect
    // code is spent, so the same instruction text still works after `claude auth login` / `codex login`.
    if use_codex {
        match p.codex_login(&tool) {
            Login::Ok => {}
            Login::No => return Err(("codex-not-logged-in", false)),
            Login::NoModel => return Err(("codex-model-unavailable", false)),
            Login::Unsure => say(out, CODEX_LOGIN_UNSURE),
        }
    } else {
        match p.claude_login(&tool) {
            Login::Ok => {}
            Login::No | Login::NoModel => return Err(("claude-not-logged-in", false)),
            Login::Unsure => say(out, LOGIN_UNSURE),
        }
    }
    // 4b. Is the AI door (MCP) already set? Ask the server for an AI key only when it is missing: a key that is
    // never used would otherwise stay in the user's key list on the server.
    let need_mcp = !args.no_mcp
        && !if use_codex { p.codex_mcp_exists(&tool) } else { p.mcp_exists(&tool) };
    // 5. working folder
    let workdir = std::path::absolute(args.workdir.clone().unwrap_or_else(|| p.default_workdir()))
        .map_err(|_| ("workdir-failed", false))?;
    if !workdir.exists() {
        std::fs::create_dir_all(&workdir).map_err(|_| ("workdir-failed", false))?;
        undo.created_workdir = Some(workdir.clone());
    }
    if !workdir.is_dir() {
        return Err(("workdir-failed", false));
    }
    // 6. copy myself into the config folder
    undo.created_dir = !dir.exists();
    make_config_dir(dir).map_err(|_| ("copy-failed", false))?;
    let target = dir.join(EXE_NAME);
    let me = p.current_exe().map_err(|_| ("copy-failed", false))?;
    if !same_path(&me, &target) {
        std::fs::copy(&me, &target).map_err(|_| ("copy-failed", false))?;
        undo.copied_exe = Some(target.clone());
    }
    // 7. spend the connect code
    undo.origin = Some(origin.clone());
    let ai_key_wanted = need_mcp;
    let mut machine_key = None;
    let mut ai_key: Option<Secret> = None;
    let mut final_name = name.clone();
    for attempt in 1..=9usize {
        final_name = if attempt == 1 {
            name.clone()
        } else {
            format!("{}（{attempt}）", name.chars().take(61).collect::<String>())
        };
        let body = json!({"code": code.0, "name": final_name, "ai_key": ai_key_wanted});
        let (status, mut bytes) = http::post(&origin, "/api/machine-connect", "", &body).map_err(|_| ("network", false))?;
        let reply: Option<Value> = serde_json::from_slice(&bytes).ok();
        wipe(&mut bytes);
        match status {
            201 => {
                let reply = reply.ok_or(("network", false))?;
                let secret = reply["secret"].as_str().filter(|s| util::machine_key(s)).ok_or(("network", false))?;
                machine_key = Some(Secret(secret.to_owned()));
                ai_key = reply["ai_key"].as_str().filter(|k| ai_key_shape(k)).map(|k| Secret(k.to_owned()));
                break;
            }
            409 if attempt < 9 => continue,
            409 => return Err(("name-taken", false)),
            403 => return Err(("machine-limit", false)),
            404 => return Err(("code-unusable", false)),
            400 => return Err(("bad-args", false)),
            _ => return Err(("network", false)),
        }
    }
    let machine_key = machine_key.ok_or(("name-taken", false))?;
    undo.machine_key = Some(Secret(machine_key.0.clone()));
    // From here a failure rolls everything back.
    // 8. key and config
    p.write_key(&dir.join("key.dpapi"), &machine_key.0).map_err(|_| ("save-failed", true))?;
    undo.wrote_key = true;
    let mut config = if use_codex {
        json!({"url": origin_url(&origin), "working_directory": workdir.display().to_string(), "runner": "codex", "codex_path": tool.display().to_string()})
    } else {
        json!({"url": origin_url(&origin), "working_directory": workdir.display().to_string(), "claude_path": tool.display().to_string()})
    };
    config["max_parallel"] = json!(2);
    config["busy_limit_minutes"] = json!(60);
    config["team_goals"] = json!(false);
    if args.require_signature {
        config["require_signature"] = json!(true);
    }
    let config = util::record(config).map_err(|_| ("save-failed", true))?;
    let bytes = serde_json::to_vec_pretty(&config).map_err(|_| ("save-failed", true))?;
    util::atomic(&dir.join("config.json"), &bytes).map_err(|_| ("save-failed", true))?;
    undo.wrote_config = true;
    // 9. the AI door (MCP). Claude Code: added to its settings. Codex: the key is only saved here, and the receiver
    // hands it to Codex (an environment variable) when it runs one; the Codex settings file is not touched.
    if !args.no_mcp {
        if !need_mcp {
            say(
                out,
                if use_codex {
                    "AI の口（xandurbolte）は Codex にもう設定されているので、そのままにしました。"
                } else {
                    "AI の口（xandurbolte）はもう設定されているので、そのままにしました。"
                },
            );
        } else if use_codex {
            let key = ai_key.as_ref().ok_or(("mcp-failed", true))?;
            p.write_key(&dir.join("ai-key.dpapi"), &key.0).map_err(|_| ("mcp-failed", true))?;
            undo.wrote_ai_key = true;
            say(out, "AI の口（xandurbolte）は、受け取り役が Codex を動かすときにだけ付けます（Codex の設定ファイルは変えません）。");
        } else {
            let key = ai_key.as_ref().ok_or(("mcp-failed", true))?;
            if !p.mcp_add(&tool, &format!("{}/mcp", origin_url(&origin)), &key.0) {
                return Err(("mcp-failed", true));
            }
            undo.mcp_claude = Some(tool.clone());
        }
    }
    drop(ai_key);
    // 10. resident task
    let config_dir = (!same_path(dir, default_dir)).then_some(dir);
    let xml = task_definition(p, &args.task_name, &target, config_dir, &workdir);
    p.task_create(&args.task_name, &xml).map_err(|_| ("task-failed", true))?;
    undo.task_created = true;
    // 11. first contact
    let capacity = crate::receiver::capacity(&config);
    let mut body = json!({"ids": [], "running": 0, "capacity": capacity});
    if args.require_signature {
        // The server looks at this in the first contact only (docs/in-app-setup.md section 7).
        body["sign"] = json!(true);
    }
    match http::post(&origin, "/api/machine/heartbeat", &machine_key.0, &body) {
        Ok((200, _)) => {}
        _ => return Err(("first-contact-failed", true)),
    }
    // 12. start the resident (a failure is not fatal)
    if !p.task_run(&args.task_name) {
        say(out, "常駐の起動は次のログオンで始まります（今すぐ動かせませんでした）。");
    }
    if use_codex {
        say(out, "依頼はこのパソコンの Codex で動きます（モデルは Codex の設定のまま。Yuirelay で選ぶモデルは使いません）。");
    }
    Ok(final_name)
}

pub fn uninstall(p: &dyn Platform, dir: &Path, args: &UninstallArgs, out: &mut dyn Write) -> i32 {
    if cfg!(target_os = "macos") && !label_ok(&args.task_name) {
        return finish_ng(out, "bad-args");
    }
    if p.task_exists(&args.task_name) {
        p.task_end(&args.task_name);
        p.task_delete(&args.task_name);
        if p.task_exists(&args.task_name) {
            return finish_ng(out, "task-failed");
        }
    }
    let programs = [EXE_NAME, BUILT_NAME].map(|name| dir.join(name));
    for exe in &programs {
        p.stop_installed(exe);
    }
    if args.remove_config {
        let key_path = dir.join("key.dpapi");
        let config_path = dir.join("config.json");
        let origin = util::read_record(&config_path)
            .ok()
            .and_then(|c| http::Origin::parse(util::s(&c, "url")).ok());
        if let Ok(key) = p.read_key(&key_path) {
            let sent = origin
                .as_ref()
                .is_some_and(|o| matches!(http::post(o, "/api/machine/unregister", &key.0, &json!({})), Ok((204, _))));
            if !sent {
                say(out, "注意: サーバーに「このパソコンを外す」を知らせられませんでした。Yuirelay の画面でパソコンを外してください。");
            }
        }
        let ai_key_path = dir.join("ai-key.dpapi");
        for path in [&key_path, &ai_key_path, &config_path] {
            if path.exists() && !remove_with_retry(path) {
                return finish_ng(out, "remove-failed");
            }
        }
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            let known = matches!(name.as_ref(), "owner.json" | "signers.json" | "signed-seen.json" | "signed-sessions.json"
                | "box-sessions.json" | "desktop-runs.json" | "finish.dpapi" | "remote-kept.json"
                | "claude-settings.json" | "owner.lock" | "vouch.lock" | "receiver.lock")
                || (name.starts_with("vouch-") && (name.ends_with(".json") || name.ends_with(".dpapi")));
            if known && entry.path().is_file() && !remove_with_retry(&entry.path()) {
                return finish_ng(out, "remove-failed");
            }
        }
        for exe in &programs {
            let running_self = p.current_exe().is_ok_and(|me| same_path(&me, exe));
            if exe.exists() && !running_self && !remove_with_retry(exe) {
                return finish_ng(out, "remove-failed");
            }
        }
        let _ = std::fs::remove_dir(dir);
    }
    say(out, "RESULT=OK");
    0
}

// ---------------------------------------------------------------- Windows

/// The Platform of the OS this build is for.
#[cfg(windows)]
pub fn native() -> Windows {
    Windows
}
#[cfg(target_os = "macos")]
pub fn native() -> Mac {
    Mac
}

#[cfg(windows)]
pub struct Windows;
#[cfg(windows)]
fn env_path(name: &str) -> PathBuf {
    PathBuf::from(env::var_os(name).unwrap_or_default())
}
/// `--setup` only: adds the folders of the PATH saved for the machine and for the user (what a newly opened window
/// and the scheduled task get) after the folders of this process's own PATH. A program opened before Codex or
/// Claude Code was installed (the desktop app, a terminal left open) still hands down the old PATH: on 2026-12-18 in
/// a Windows Sandbox, the desktop app's button did not find a Codex installed after the app was opened ("Claude Code
/// も Codex も見つかりません" until the app was reopened). The login checks (children) get the same PATH. The
/// process's own folders stay first, so what was found before is still found first.
#[cfg(windows)]
fn add_saved_path() {
    let current = env::var_os("PATH").unwrap_or_default();
    let saved: Vec<std::ffi::OsString> = [winapi::saved_path(true), winapi::saved_path(false)].into_iter().flatten().collect();
    if let Some(merged) = merge_path(&current, &saved) {
        env::set_var("PATH", merged);
    }
}
/// Windows keeps a variable's value under 32,767 characters; a longer one makes `env::set_var` panic (no
/// `RESULT=` line). The PATH is then left as it was.
#[cfg(windows)]
const PATH_LIMIT: usize = 32_767;
/// The folders of `current`, then the folders of `saved` not in it yet (letter case and a trailing `\` ignored, as
/// Windows does). None when nothing is added or the result would be too long (the PATH is left exactly as it was).
#[cfg(windows)]
pub fn merge_path(current: &std::ffi::OsStr, saved: &[std::ffi::OsString]) -> Option<std::ffi::OsString> {
    use std::os::windows::ffi::OsStrExt;
    let same = |p: &Path| p.to_string_lossy().trim_end_matches(['\\', '/']).to_lowercase();
    let mut dirs: Vec<PathBuf> = env::split_paths(current).filter(|d| !d.as_os_str().is_empty()).collect();
    let mut seen: std::collections::HashSet<String> = dirs.iter().map(|d| same(d)).collect();
    let before = dirs.len();
    for dir in saved.iter().flat_map(env::split_paths) {
        if !dir.as_os_str().is_empty() && seen.insert(same(&dir)) {
            dirs.push(dir);
        }
    }
    if dirs.len() == before {
        return None;
    }
    env::join_paths(dirs).ok().filter(|merged| merged.encode_wide().count() < PATH_LIMIT)
}
/// Where the official Windows installer of Codex puts it (README of https://github.com/openai/codex: the
/// `install.ps1` line; seen in a Windows Sandbox on 2026-12-18 with codex-cli 0.179.0). Looked at after PATH, like
/// `~/.local/bin/claude.exe` for Claude Code, in case the installer could not add it to PATH.
#[cfg(windows)]
fn codex_installed_path() -> PathBuf {
    env_path("LOCALAPPDATA").join("Programs").join("OpenAI").join("Codex").join("bin").join("codex.exe")
}
/// codex.exe, then codex.cmd, in the PATH folders `dirs`; then `installed` (where the official installer puts it).
#[cfg(windows)]
fn find_codex_in(dirs: &[PathBuf], installed: PathBuf, is_file: impl Fn(&Path) -> bool) -> Option<PathBuf> {
    ["codex.exe", "codex.cmd"]
        .iter()
        .find_map(|name| dirs.iter().map(|d| d.join(name)).find(|p| is_file(p)))
        .or_else(|| Some(installed).filter(|p| is_file(p)))
}
/// Runs a program with no window, no input and no output kept; None when it cannot start or runs out of time.
fn run_quiet(mut cmd: Command, seconds: u64) -> Option<i32> {
    util::no_window(&mut cmd);
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    let mut child = cmd.spawn().ok()?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.code(),
            Ok(None) if start.elapsed() < Duration::from_secs(seconds) => thread::sleep(Duration::from_millis(100)),
            _ => {
                winapi::kill_tree(child.id());
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}
fn claude_run(claude: &Path, args: &[&str]) -> Option<i32> {
    let mut cmd = claude::command(&Record::new(), &claude.to_string_lossy(), false).ok()?;
    cmd.args(args);
    run_quiet(cmd, 60)
}
fn codex_run(codex_path: &Path, args: &[&str]) -> Option<i32> {
    let mut cmd = codex::command(&codex_path.to_string_lossy()).ok()?;
    cmd.args(args);
    run_quiet(cmd, 60)
}
/// Like `run_quiet`, but keeps what the program printed: (ended with 0, standard output, standard error).
/// None when it cannot start or runs out of time.
fn run_capture(mut cmd: Command, seconds: u64) -> Option<(bool, String, String)> {
    util::no_window(&mut cmd);
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().ok()?;
    let (tx, rx) = mpsc::channel::<(bool, Vec<u8>)>();
    for (is_out, mut pipe) in [
        (true, child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>)),
        (false, child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>)),
    ]
    .into_iter()
    .filter_map(|(is_out, pipe)| pipe.map(|p| (is_out, p)))
    {
        let tx = tx.clone();
        thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = pipe.read_to_end(&mut bytes);
            let _ = tx.send((is_out, bytes));
        });
    }
    drop(tx);
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if start.elapsed() < Duration::from_secs(seconds) => thread::sleep(Duration::from_millis(100)),
            _ => {
                winapi::kill_tree(child.id());
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    // A program started by Claude Code (a hook) may keep the pipes open after it ends: wait a little, not forever.
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let until = Instant::now() + Duration::from_secs(10);
    for _ in 0..2 {
        match rx.recv_timeout(until.saturating_duration_since(Instant::now())) {
            Ok((true, bytes)) => out = bytes,
            Ok((false, bytes)) => err = bytes,
            Err(_) => break,
        }
    }
    Some((status.success(), String::from_utf8_lossy(&out).into_owned(), String::from_utf8_lossy(&err).into_owned()))
}

/// Login variables the resident may not get. launchd gives a LaunchAgent none of the shell's variables (only the
/// PATH written in the plist); a Windows scheduled task gets only the variables saved for the user or the machine.
/// A login that works here only through such a variable (set in a shell profile, or handed down by the program that
/// runs the AI) would not work for the resident, so the check leaves them out.
const LOGIN_ENV: &[&str] = &["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];
/// Is the variable saved for the user or the machine (so the scheduled task gets it too)? Only `reg query`'s exit
/// code is read: the value never comes into this program.
#[cfg(windows)]
fn saved_variable(name: &str) -> bool {
    let reg = env_path("SystemRoot").join("System32").join("reg.exe");
    ["HKCU\\Environment", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"].iter().any(|key| {
        let mut cmd = Command::new(&reg);
        cmd.args(["query", key, "/v", name]);
        run_quiet(cmd, 30) == Some(0)
    })
}
#[cfg(target_os = "macos")]
fn saved_variable(_: &str) -> bool {
    false
}
fn as_resident(cmd: &mut Command) {
    for name in LOGIN_ENV {
        if env::var_os(name).is_some() && !saved_variable(name) {
            cmd.env_remove(name);
        }
    }
}
/// The prompt of the short real call. Plain ASCII words: it goes through PowerShell when Claude Code is claude.ps1.
const PROBE: &str = "Reply with only the word OK.";
/// The login of the terminal Claude Code, the way the resident will use it.
/// `claude auth status` comes first (quick, catches "never logged in"), but it only reads what is saved: a login that
/// has run out and can no longer be refreshed still passes it (exit 0, loggedIn true; seen on a MacBook on
/// 2026-12-17 and made again on Windows with a made-up expired login). So one short real call follows (Haiku, not
/// kept as a session, in the temp folder), which needs a login that still works. Measured: 1 second when the login
/// is gone, 8 seconds when it works (with the user's hooks).
fn check_login(claude: &Path) -> Login {
    let command = |args: &[&str]| -> Option<Command> {
        let mut cmd = claude::command(&Record::new(), &claude.to_string_lossy(), false).ok()?;
        cmd.args(args);
        as_resident(&mut cmd);
        Some(cmd)
    };
    let Some(status) = command(&["auth", "status"]) else {
        return Login::No;
    };
    if run_quiet(status, 60) != Some(0) {
        return Login::No;
    }
    let Some(mut call) =
        command(&["-p", "--output-format", "json", "--model", "haiku", "--no-session-persistence", "--", PROBE])
    else {
        return Login::Unsure;
    };
    call.current_dir(env::temp_dir());
    match run_capture(call, 60) {
        Some((ended_ok, out, err)) => login_from_probe(ended_ok, &out, &err),
        None => Login::Unsure,
    }
}
/// Reads the short real call: a reply without an error is Ok; a login error (in the JSON result, or printed
/// instead of JSON) is No; anything else is Unsure.
pub fn login_from_probe(ended_ok: bool, stdout: &str, stderr: &str) -> Login {
    let reply: Option<Value> = serde_json::from_str(stdout.trim_start_matches('\u{feff}').trim()).ok();
    let field = |name: &str| reply.as_ref().and_then(|v| v.get(name));
    if ended_ok && field("is_error").and_then(Value::as_bool) == Some(false) {
        return Login::Ok;
    }
    let result = field("result").and_then(Value::as_str).unwrap_or("");
    if claude::login_failure(result) || claude::login_failure(stderr) || (reply.is_none() && claude::login_failure(stdout)) {
        Login::No
    } else {
        Login::Unsure
    }
}
/// The login of Codex, the way the resident will use it: `codex login status` (quick, only reads what is saved),
/// then one short real call (not kept as a session, in the temp folder).
fn check_codex_login(codex_path: &Path) -> Login {
    let command = |args: &[&str]| -> Option<Command> {
        let mut cmd = codex::command(&codex_path.to_string_lossy()).ok()?;
        cmd.args(args);
        Some(cmd)
    };
    let Some(status) = command(&["login", "status"]) else {
        return Login::No;
    };
    if run_quiet(status, 60) != Some(0) {
        return Login::No;
    }
    let tmp = env::temp_dir();
    let Some(call) = command(&["exec", "--json", "--skip-git-repo-check", "--ephemeral", "-C", &tmp.to_string_lossy(), PROBE])
    else {
        return Login::Unsure;
    };
    match run_capture(call, 120) {
        Some((ended_ok, out, err)) => login_from_codex_probe(ended_ok, &out, &err),
        None => Login::Unsure,
    }
}
/// Reads the short real call of Codex: a finished turn is Ok; a model that cannot be used is NoModel; a login error
/// is No; anything else is Unsure.
pub fn login_from_codex_probe(ended_ok: bool, stdout: &str, stderr: &str) -> Login {
    if stdout.contains("\"turn.completed\"") {
        return Login::Ok;
    }
    let reply = codex::parse_events(stdout, stderr, ended_ok, &Record::new(), &[]);
    match reply["error"].as_str() {
        Some(e) if e == codex::MODEL_UNAVAILABLE => Login::NoModel,
        Some(e) if e == codex::LOGIN_EXPIRED => Login::No,
        _ => Login::Unsure,
    }
}
#[cfg(windows)]
fn schtasks(args: &[&str]) -> Option<i32> {
    let mut cmd = Command::new(env_path("SystemRoot").join("System32").join("schtasks.exe"));
    cmd.args(args);
    run_quiet(cmd, 60)
}
#[cfg(windows)]
impl Platform for Windows {
    fn computer_name(&self) -> String {
        env::var("COMPUTERNAME").unwrap_or_default()
    }
    fn default_workdir(&self) -> PathBuf {
        env_path("USERPROFILE").join("xandurbolte-work")
    }
    fn current_exe(&self) -> Result<PathBuf> {
        env::current_exe().map_err(|_| ())
    }
    fn find_claude(&self) -> Option<PathBuf> {
        let path = env::var_os("PATH").unwrap_or_default();
        let dirs: Vec<PathBuf> = env::split_paths(&path).collect();
        if let Some(found) = dirs.iter().map(|d| d.join("claude.exe")).find(|p| p.is_file()) {
            return Some(found);
        }
        if let Some(found) =
            dirs.iter().filter(|d| d.join("claude.cmd").is_file()).map(|d| d.join("claude.ps1")).find(|p| p.is_file())
        {
            return Some(found);
        }
        Some(env_path("USERPROFILE").join(".local").join("bin").join("claude.exe")).filter(|p| p.is_file())
    }
    fn pwsh_available(&self) -> bool {
        claude::pwsh(&Record::new()).is_some()
    }
    fn find_codex(&self) -> Option<PathBuf> {
        let path = env::var_os("PATH").unwrap_or_default();
        let dirs: Vec<PathBuf> = env::split_paths(&path).collect();
        find_codex_in(&dirs, codex_installed_path(), Path::is_file)
    }
    fn refresh_path(&self) {
        add_saved_path()
    }
    fn codex_login(&self, codex: &Path) -> Login {
        check_codex_login(codex)
    }
    fn codex_mcp_exists(&self, codex: &Path) -> bool {
        codex_run(codex, &["mcp", "get", MCP_NAME]) == Some(0)
    }
    fn claude_login(&self, claude: &Path) -> Login {
        check_login(claude)
    }
    fn mcp_exists(&self, claude: &Path) -> bool {
        claude_run(claude, &["mcp", "get", MCP_NAME]) == Some(0)
    }
    fn mcp_add(&self, claude: &Path, url: &str, key: &str) -> bool {
        let header = Secret(format!("Authorization: Bearer {key}"));
        claude_run(claude, &["mcp", "add", "--scope", "user", "--transport", "http", MCP_NAME, url, "--header", &header.0])
            == Some(0)
    }
    fn mcp_remove(&self, claude: &Path) -> bool {
        claude_run(claude, &["mcp", "remove", MCP_NAME, "--scope", "user"]) == Some(0)
    }
    fn write_key(&self, path: &Path, key: &str) -> Result<()> {
        winapi::write_protected(path, key)
    }
    fn read_key(&self, path: &Path) -> Result<Secret> {
        winapi::read_protected(path)
    }
    fn task_user(&self) -> String {
        format!("{}\\{}", env::var("USERDOMAIN").unwrap_or_default(), env::var("USERNAME").unwrap_or_default())
    }
    fn task_exists(&self, name: &str) -> bool {
        schtasks(&["/Query", "/TN", name]) == Some(0)
    }
    fn task_create(&self, name: &str, xml: &str) -> Result<()> {
        let file = env::temp_dir().join(format!("xandurbolte-task-{}.xml", winapi::unique()?));
        let mut bytes = vec![0xff, 0xfe];
        bytes.extend(xml.encode_utf16().flat_map(u16::to_le_bytes));
        std::fs::write(&file, bytes).map_err(|_| ())?;
        let ok = schtasks(&["/Create", "/TN", name, "/XML", &file.to_string_lossy(), "/F"]) == Some(0);
        let _ = std::fs::remove_file(&file);
        if ok {
            Ok(())
        } else {
            Err(())
        }
    }
    fn task_end(&self, name: &str) -> bool {
        schtasks(&["/End", "/TN", name]) == Some(0)
    }
    fn task_delete(&self, name: &str) -> bool {
        schtasks(&["/Delete", "/TN", name, "/F"]) == Some(0)
    }
    fn task_run(&self, name: &str) -> bool {
        schtasks(&["/Run", "/TN", name]) == Some(0)
    }
    fn stop_installed(&self, exe: &Path) {
        use std::mem::{size_of, zeroed};
        use windows_sys::Win32::{
            Foundation::CloseHandle,
            System::{
                Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS},
                Threading::{OpenProcess, QueryFullProcessImageNameW, TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE},
            },
        };
        let mut pids = Vec::new();
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            let mut e: PROCESSENTRY32W = zeroed();
            e.dwSize = size_of::<PROCESSENTRY32W>() as u32;
            if !snap.is_null() && snap as isize != -1 && Process32FirstW(snap, &mut e) != 0 {
                loop {
                    pids.push(e.th32ProcessID);
                    if Process32NextW(snap, &mut e) == 0 {
                        break;
                    }
                }
            }
            if !snap.is_null() && snap as isize != -1 {
                CloseHandle(snap);
            }
            for pid in pids.into_iter().filter(|p| *p != std::process::id()) {
                let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, 0, pid);
                if h.is_null() {
                    continue;
                }
                let mut buf = [0u16; 1024];
                let mut len = buf.len() as u32;
                if QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut len) != 0
                    && same_path(Path::new(&String::from_utf16_lossy(&buf[..len as usize])), exe)
                {
                    TerminateProcess(h, 1);
                }
                CloseHandle(h);
            }
        }
        thread::sleep(Duration::from_millis(300));
    }
}

// ---------------------------------------------------------------- macOS

#[cfg(target_os = "macos")]
pub struct Mac;
#[cfg(target_os = "macos")]
fn home() -> PathBuf {
    PathBuf::from(env::var_os("HOME").unwrap_or_default())
}
/// The standard output of a program (trimmed); None when it cannot start or fails.
#[cfg(target_os = "macos")]
fn output_of(program: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(program).args(args).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    (out.status.success() && !text.is_empty()).then_some(text)
}
#[cfg(target_os = "macos")]
fn launchctl(args: &[&str]) -> Option<i32> {
    let mut cmd = Command::new("/bin/launchctl");
    cmd.args(args);
    run_quiet(cmd, 60)
}
#[cfg(target_os = "macos")]
fn is_program(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}
#[cfg(target_os = "macos")]
fn agent_plist(label: &str) -> PathBuf {
    home().join("Library/LaunchAgents").join(format!("{label}.plist"))
}
#[cfg(target_os = "macos")]
fn service(label: &str) -> String {
    format!("gui/{}/{label}", winapi::uid())
}
#[cfg(target_os = "macos")]
impl Platform for Mac {
    fn computer_name(&self) -> String {
        output_of("/usr/sbin/scutil", &["--get", "ComputerName"])
            .or_else(|| output_of("/bin/hostname", &["-s"]))
            .unwrap_or_default()
    }
    fn default_workdir(&self) -> PathBuf {
        home().join("xandurbolte-work")
    }
    fn current_exe(&self) -> Result<PathBuf> {
        env::current_exe().map_err(|_| ())
    }
    fn find_claude(&self) -> Option<PathBuf> {
        let path = env::var_os("PATH").unwrap_or_default();
        env::split_paths(&path)
            .map(|d| d.join("claude"))
            .chain([
                home().join(".local/bin/claude"),
                PathBuf::from("/opt/homebrew/bin/claude"),
                PathBuf::from("/usr/local/bin/claude"),
                // The old local install. The shell finds it through an alias, so it is never on PATH.
                home().join(".claude/local/claude"),
            ])
            .find(|p| is_program(p))
    }
    fn pwsh_available(&self) -> bool {
        true
    }
    fn find_codex(&self) -> Option<PathBuf> {
        let path = env::var_os("PATH").unwrap_or_default();
        env::split_paths(&path)
            .map(|d| d.join("codex"))
            .chain([
                home().join(".local/bin/codex"),
                PathBuf::from("/opt/homebrew/bin/codex"),
                PathBuf::from("/usr/local/bin/codex"),
            ])
            .find(|p| is_program(p))
    }
    fn codex_login(&self, codex: &Path) -> Login {
        check_codex_login(codex)
    }
    fn codex_mcp_exists(&self, codex: &Path) -> bool {
        codex_run(codex, &["mcp", "get", MCP_NAME]) == Some(0)
    }
    fn claude_login(&self, claude: &Path) -> Login {
        check_login(claude)
    }
    fn mcp_exists(&self, claude: &Path) -> bool {
        claude_run(claude, &["mcp", "get", MCP_NAME]) == Some(0)
    }
    fn mcp_add(&self, claude: &Path, url: &str, key: &str) -> bool {
        let header = Secret(format!("Authorization: Bearer {key}"));
        claude_run(claude, &["mcp", "add", "--scope", "user", "--transport", "http", MCP_NAME, url, "--header", &header.0])
            == Some(0)
    }
    fn mcp_remove(&self, claude: &Path) -> bool {
        claude_run(claude, &["mcp", "remove", MCP_NAME, "--scope", "user"]) == Some(0)
    }
    fn write_key(&self, path: &Path, key: &str) -> Result<()> {
        winapi::write_protected(path, key)
    }
    fn read_key(&self, path: &Path) -> Result<Secret> {
        winapi::read_protected(path)
    }
    fn task_user(&self) -> String {
        String::new()
    }
    fn task_exists(&self, name: &str) -> bool {
        // A plist that is left but not loaded would start again at the next login, so it counts too.
        launchctl(&["print", &service(name)]) == Some(0) || agent_plist(name).exists()
    }
    fn task_create(&self, name: &str, plist: &str) -> Result<()> {
        let file = agent_plist(name);
        std::fs::create_dir_all(file.parent().ok_or(())?).map_err(|_| ())?;
        std::fs::write(&file, plist).map_err(|_| ())?;
        // Like `schtasks /F`: an older job of the same label is replaced.
        let _ = launchctl(&["bootout", &service(name)]);
        if launchctl(&["bootstrap", &format!("gui/{}", winapi::uid()), &file.to_string_lossy()]) == Some(0) {
            Ok(())
        } else {
            let _ = std::fs::remove_file(&file);
            Err(())
        }
    }
    fn task_end(&self, name: &str) -> bool {
        launchctl(&["kill", "SIGTERM", &service(name)]) == Some(0)
    }
    fn task_delete(&self, name: &str) -> bool {
        let _ = launchctl(&["bootout", &service(name)]);
        let removed = match std::fs::remove_file(agent_plist(name)) {
            Ok(()) => true,
            Err(e) => e.kind() == std::io::ErrorKind::NotFound,
        };
        removed
    }
    fn task_run(&self, name: &str) -> bool {
        launchctl(&["kickstart", &service(name)]) == Some(0)
    }
    fn stop_installed(&self, exe: &Path) {
        let Some(list) = output_of("/bin/ps", &["-A", "-o", "pid=,comm="]) else {
            return;
        };
        let me = std::process::id();
        // comm is the path of the program (it may contain spaces, as "Application Support" does).
        let pids: Vec<u32> = list
            .lines()
            .filter_map(|line| {
                let line = line.trim_start();
                let (pid, comm) = line.split_once(char::is_whitespace)?;
                let pid = pid.parse::<u32>().ok()?;
                (pid != me && same_path(Path::new(comm.trim()), exe)).then_some(pid)
            })
            .collect();
        for pid in &pids {
            winapi::signal(*pid, 15);
        }
        thread::sleep(Duration::from_millis(500));
        for pid in pids {
            if winapi::process_alive(pid) {
                winapi::signal(pid, 9);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        cell::RefCell,
        ffi::OsString,
        fs,
        io::Read,
        net::TcpListener,
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Mutex,
        },
    };

    const CODE: &str = "xbc_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const MACHINE: &str = "xbm_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
    const AI: &str = "xbk_CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";

    /// `--setup` adds the saved PATH after its own: its own folders stay first and in order, a folder already there is
    /// not added again (letter case and a trailing `\` ignored), and nothing changes when nothing is new.
    #[cfg(windows)]
    #[test]
    fn the_saved_path_is_added_after_the_process_path() {
        let current = OsString::from(r"C:\Own\bin;C:\Windows\System32;;C:\Tools\");
        let machine = OsString::from(r"c:\windows\system32\;C:\Program Files\nodejs");
        let user = OsString::from(r"C:\Users\u\AppData\Local\Programs\OpenAI\Codex\bin;C:\TOOLS");
        let merged = merge_path(&current, &[machine.clone(), user]).expect("two folders are new");
        let dirs: Vec<PathBuf> = env::split_paths(&merged).collect();
        let want = [
            r"C:\Own\bin",
            r"C:\Windows\System32",
            r"C:\Tools\",
            r"C:\Program Files\nodejs",
            r"C:\Users\u\AppData\Local\Programs\OpenAI\Codex\bin",
        ];
        assert_eq!(dirs, want.map(PathBuf::from));
        assert_eq!(merge_path(&current, &[machine]).map(|m| env::split_paths(&m).count()), Some(4));
        assert_eq!(merge_path(&current, &[OsString::from(r"c:\own\BIN\;;")]), None);
        assert_eq!(merge_path(&current, &[]), None);
        // Too long for a Windows variable: left as it was (setting it would panic before `RESULT=`).
        let long = OsString::from(format!(r"C:\{}", "x".repeat(PATH_LIMIT)));
        assert_eq!(merge_path(&current, &[long]), None);
    }
    /// Every `--setup` path refreshes PATH before Claude Code or Codex is looked for (Claude Code, Codex only,
    /// `--runner codex`, and neither found).
    #[test]
    fn path_is_refreshed_before_the_ai_is_looked_for() {
        let cases: [(&str, fn(&Temp) -> FakePlatform, Option<&str>); 4] = [
            ("claude", |t| FakePlatform::new(&t.0), None),
            ("codex only", codex_only, None),
            ("runner codex", |t| FakePlatform::new(&t.0), Some("codex")),
            ("neither", |t| FakePlatform { claude: None, codex: None, ..FakePlatform::new(&t.0) }, None),
        ];
        for (name, make, runner) in cases {
            let t = Temp::new();
            let fake = good_server();
            let p = make(&t);
            let mut a = args(&fake);
            a.runner = runner.map(str::to_owned);
            run(&p, &t.0.join("cfg"), a);
            assert!(*p.refreshed.borrow(), "{name}: not refreshed");
            assert!(!*p.found_before_refresh.borrow(), "{name}: looked before refreshing");
        }
    }
    /// The machine's saved PATH is read with `%SystemRoot%` expanded (Windows saves it as REG_EXPAND_SZ).
    #[cfg(windows)]
    #[test]
    fn the_saved_machine_path_is_read_expanded() {
        let saved = winapi::saved_path(true).expect("the machine PATH").to_string_lossy().to_lowercase();
        let root = env::var("SystemRoot").unwrap().to_lowercase();
        assert!(saved.contains(&format!("{root}\\system32")), "{saved}");
        assert!(!saved.contains("%systemroot%"), "{saved}");
    }
    /// After PATH (codex.exe, then codex.cmd), Codex is looked for where its official Windows installer puts it.
    #[cfg(windows)]
    #[test]
    fn codex_is_also_looked_for_where_its_installer_puts_it() {
        let installed = codex_installed_path();
        assert!(installed.starts_with(env_path("LOCALAPPDATA")), "{}", installed.display());
        assert!(installed.ends_with(r"Programs\OpenAI\Codex\bin\codex.exe"), "{}", installed.display());
        let dirs = [PathBuf::from(r"C:\a"), PathBuf::from(r"C:\npm")];
        let there = |files: &'static [&'static str]| move |p: &Path| files.iter().any(|f| p == Path::new(f));
        let inst = PathBuf::from(r"C:\inst\codex.exe");
        // only where the installer puts it: found
        assert_eq!(find_codex_in(&dirs, inst.clone(), there(&[r"C:\inst\codex.exe"])), Some(inst.clone()));
        // on PATH: PATH wins (codex.exe before codex.cmd, whatever the folder order)
        let both = there(&[r"C:\inst\codex.exe", r"C:\npm\codex.cmd", r"C:\npm\codex.exe"]);
        assert_eq!(find_codex_in(&dirs, inst.clone(), both), Some(PathBuf::from(r"C:\npm\codex.exe")));
        assert_eq!(
            find_codex_in(&dirs, inst.clone(), there(&[r"C:\npm\codex.cmd"])),
            Some(PathBuf::from(r"C:\npm\codex.cmd"))
        );
        // nowhere: not found
        assert_eq!(find_codex_in(&dirs, inst, there(&[])), None);
    }
    /// The Codex lines point back to the desktop app's button, not to pasting the instruction text into Codex again.
    #[test]
    fn codex_lines_do_not_ask_to_paste_the_instruction_text_again() {
        for code in ["no-codex", "codex-not-logged-in", "codex-model-unavailable"] {
            let line = reason(code);
            assert!(!line.contains("指示文"), "{code}: {line}");
            assert!(line.contains("codex"), "{code}: {line}");
            if cfg!(windows) && code != "no-codex" {
                assert!(line.contains("「セットアップを始める」をもう一度押してください"), "{code}: {line}");
            }
        }
        let none = reason("no-claude");
        assert!(none.contains("指示文をもう一度コピーして貼ってください"), "{none}");
        if cfg!(windows) {
            assert!(none.contains("Codex を使うときは") && none.contains("「セットアップを始める」をもう一度押してください"), "{none}");
        } else {
            assert!(none.contains("Mac で Codex だけを使ってつなぐ道は、いまはありません"), "{none}");
        }
    }

    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            let root = env::current_dir().unwrap().join("target");
            fs::create_dir_all(&root).unwrap();
            let path = root.join(format!("setup-test-{}", winapi::unique().unwrap()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            if self.0.file_name().unwrap().to_string_lossy().starts_with("setup-test-") {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
    }

    #[derive(Clone, Debug)]
    struct Seen {
        path: String,
        auth: bool,
        body: String,
    }
    struct Fake {
        port: u16,
        seen: Arc<Mutex<Vec<Seen>>>,
        stop: Arc<AtomicBool>,
    }
    impl Drop for Fake {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
        }
    }
    impl Fake {
        fn paths(&self) -> Vec<String> {
            self.seen.lock().unwrap().iter().map(|s| s.path.clone()).collect()
        }
        fn server(&self) -> String {
            format!("http://127.0.0.1:{}", self.port)
        }
    }
    /// A tiny HTTP server: `handler(path, n)` (n = how many times this path was called, from 1) → (status, body).
    fn serve(handler: impl Fn(&str, usize) -> (u16, String) + Send + 'static) -> Fake {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::<Seen>::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let (seen2, stop2) = (seen.clone(), stop.clone());
        thread::spawn(move || {
            while !stop2.load(Ordering::SeqCst) {
                let Ok((mut stream, _)) = listener.accept() else {
                    thread::sleep(Duration::from_millis(5));
                    continue;
                };
                stream.set_nonblocking(false).unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut data = Vec::new();
                let mut buf = [0u8; 4096];
                let (head, body) = loop {
                    let n = stream.read(&mut buf).unwrap_or(0);
                    data.extend_from_slice(&buf[..n]);
                    if let Some(i) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&data[..i]).to_string();
                        let want = head
                            .lines()
                            .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
                            .unwrap_or(0);
                        if data.len() >= i + 4 + want {
                            break (head, String::from_utf8_lossy(&data[i + 4..i + 4 + want]).to_string());
                        }
                    }
                    if n == 0 {
                        break (String::new(), String::new());
                    }
                };
                let path = head.split_whitespace().nth(1).unwrap_or("").to_owned();
                let auth = head.to_ascii_lowercase().contains("authorization:");
                let count = {
                    let mut s = seen2.lock().unwrap();
                    s.push(Seen { path: path.clone(), auth, body });
                    s.iter().filter(|x| x.path == path).count()
                };
                let (status, reply) = handler(&path, count);
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                    reply.len()
                );
            }
        });
        Fake { port, seen, stop }
    }
    fn good_server() -> Fake {
        serve(|path, _| match path {
            "/api/machine-connect" => (201, json!({"machine":{"id":"x","name":"n"},"secret":MACHINE,"ai_key":AI}).to_string()),
            "/api/machine/heartbeat" => (200, "{\"extended\":0}".into()),
            "/api/machine/unregister" => (204, String::new()),
            _ => (404, "{}".into()),
        })
    }

    struct FakePlatform {
        root: PathBuf,
        claude: Option<PathBuf>,
        codex: Option<PathBuf>,
        codex_login: Login,
        codex_mcp_exists: bool,
        pwsh: bool,
        login: Login,
        mcp_exists: bool,
        mcp_add_ok: bool,
        task_create_ok: bool,
        task_present: RefCell<bool>,
        events: RefCell<Vec<String>>,
        xml: RefCell<String>,
        /// `refresh_path` was called / Claude Code or Codex was looked for before it (kept out of `events`).
        refreshed: RefCell<bool>,
        found_before_refresh: RefCell<bool>,
    }
    impl FakePlatform {
        fn new(root: &Path) -> Self {
            fs::write(root.join("me.exe"), b"exe").unwrap();
            Self {
                root: root.to_path_buf(),
                claude: Some(PathBuf::from("C:\\fake\\claude.exe")),
                codex: Some(PathBuf::from("C:\\fake\\codex.cmd")),
                codex_login: Login::Ok,
                codex_mcp_exists: false,
                pwsh: true,
                login: Login::Ok,
                mcp_exists: false,
                mcp_add_ok: true,
                task_create_ok: true,
                task_present: RefCell::new(false),
                events: RefCell::new(vec![]),
                xml: RefCell::new(String::new()),
                refreshed: RefCell::new(false),
                found_before_refresh: RefCell::new(false),
            }
        }
        fn looked(&self) {
            if !*self.refreshed.borrow() {
                *self.found_before_refresh.borrow_mut() = true;
            }
        }
        fn log(&self, e: &str) {
            self.events.borrow_mut().push(e.to_owned());
        }
        fn events(&self) -> Vec<String> {
            self.events.borrow().clone()
        }
    }
    impl Platform for FakePlatform {
        fn computer_name(&self) -> String {
            "FAKE-PC".into()
        }
        fn default_workdir(&self) -> PathBuf {
            self.root.join("default-work")
        }
        fn current_exe(&self) -> Result<PathBuf> {
            Ok(self.root.join("me.exe"))
        }
        fn find_claude(&self) -> Option<PathBuf> {
            self.looked();
            self.claude.clone()
        }
        fn refresh_path(&self) {
            *self.refreshed.borrow_mut() = true;
        }
        fn pwsh_available(&self) -> bool {
            self.pwsh
        }
        fn find_codex(&self) -> Option<PathBuf> {
            self.looked();
            self.codex.clone()
        }
        fn codex_login(&self, _: &Path) -> Login {
            self.log("codex_auth");
            self.codex_login
        }
        fn codex_mcp_exists(&self, _: &Path) -> bool {
            self.log("codex_mcp_get");
            self.codex_mcp_exists
        }
        fn claude_login(&self, _: &Path) -> Login {
            self.log("auth");
            self.login
        }
        fn mcp_exists(&self, _: &Path) -> bool {
            self.log("mcp_get");
            self.mcp_exists
        }
        fn mcp_add(&self, _: &Path, url: &str, key: &str) -> bool {
            assert!(url.ends_with("/mcp"));
            assert_eq!(key, AI);
            self.log("mcp_add");
            self.mcp_add_ok
        }
        fn mcp_remove(&self, _: &Path) -> bool {
            self.log("mcp_remove");
            true
        }
        fn write_key(&self, path: &Path, key: &str) -> Result<()> {
            self.log("write_key");
            fs::write(path, format!("protected:{}", key.len())).map_err(|_| ())
        }
        fn read_key(&self, path: &Path) -> Result<Secret> {
            fs::read_to_string(path).map(|_| Secret(MACHINE.into())).map_err(|_| ())
        }
        fn task_user(&self) -> String {
            "PC\\me".into()
        }
        fn task_exists(&self, _: &str) -> bool {
            *self.task_present.borrow()
        }
        fn task_create(&self, _: &str, xml: &str) -> Result<()> {
            self.log("task_create");
            *self.xml.borrow_mut() = xml.to_owned();
            if self.task_create_ok {
                *self.task_present.borrow_mut() = true;
                Ok(())
            } else {
                Err(())
            }
        }
        fn task_end(&self, _: &str) -> bool {
            self.log("task_end");
            true
        }
        fn task_delete(&self, _: &str) -> bool {
            self.log("task_delete");
            *self.task_present.borrow_mut() = false;
            true
        }
        fn task_run(&self, _: &str) -> bool {
            self.log("task_run");
            true
        }
        fn stop_installed(&self, _: &Path) {
            self.log("stop");
        }
    }
    fn args(fake: &Fake) -> SetupArgs {
        SetupArgs { server: fake.server(), code: CODE.into(), name: Some("試しのPC".into()), ..SetupArgs::default() }
    }
    fn run(p: &FakePlatform, dir: &Path, a: SetupArgs) -> (i32, String) {
        let mut out = Vec::new();
        let code = setup(p, &p.root.join("default-dir"), dir, a, &mut out);
        let text = String::from_utf8(out).unwrap();
        for prefix in ["xbc_", "xbm_", "xbk_"] {
            assert!(!text.contains(prefix), "a key leaked into the output");
        }
        (code, text)
    }
    fn last(text: &str) -> &str {
        text.trim_end().lines().last().unwrap()
    }

    #[test]
    fn setup_requires_signing_from_first_heartbeat() {
        let t = Temp::new();
        let fake = good_server();
        let dir = t.0.join("cfg");
        let mut a = args(&fake);
        a.require_signature = true;
        assert_eq!(run(&FakePlatform::new(&t.0), &dir, a).0, 0);
        assert!(util::yes(&util::read_record(&dir.join("config.json")).unwrap(), "require_signature"));
        let beat: Value = serde_json::from_str(&fake.seen.lock().unwrap()[1].body).unwrap();
        assert_eq!(beat["sign"], true);
    }

    #[test]
    fn installs_normally() {
        let t = Temp::new();
        let fake = good_server();
        let p = FakePlatform::new(&t.0);
        let dir = t.0.join("cfg");
        let mut a = args(&fake);
        a.workdir = Some(t.0.join("work"));
        let (code, text) = run(&p, &dir, a);
        assert_eq!(code, 0, "{text}");
        assert_eq!(last(&text), "RESULT=OK");
        assert!(text.contains("つながりました（試しのPC）"));
        assert!(dir.join("key.dpapi").is_file() && dir.join(EXE_NAME).is_file() && t.0.join("work").is_dir());
        let config = util::read_record(&dir.join("config.json")).unwrap();
        assert_eq!(util::s(&config, "url"), fake.server());
        assert_eq!(util::s(&config, "claude_path"), "C:\\fake\\claude.exe");
        assert_eq!(config.len(), 6);
        assert_eq!(config["max_parallel"], 2);
        assert_eq!(config["busy_limit_minutes"], 60);
        assert_eq!(config["team_goals"], false);
        assert_eq!(p.events(), ["auth", "mcp_get", "write_key", "mcp_add", "task_create", "task_run"]);
        let seen = fake.seen.lock().unwrap().clone();
        assert_eq!(fake.paths(), ["/api/machine-connect", "/api/machine/heartbeat"]);
        assert!(!seen[0].auth && seen[1].auth);
        let sent: Value = serde_json::from_str(&seen[0].body).unwrap();
        assert_eq!((sent["name"].as_str(), sent["ai_key"].as_bool()), (Some("試しのPC"), Some(true)));
        let beat: Value = serde_json::from_str(&seen[1].body).unwrap();
        assert_eq!(beat, json!({"ids": [], "running": 0, "capacity": 2}));
    }

    #[test]
    fn name_taken_gets_a_number() {
        let t = Temp::new();
        let fake = serve(|path, n| match (path, n) {
            ("/api/machine-connect", 1) => (409, "{}".into()),
            ("/api/machine-connect", _) => (201, json!({"secret": MACHINE, "ai_key": AI}).to_string()),
            _ => (200, "{}".into()),
        });
        let p = FakePlatform::new(&t.0);
        let (code, text) = run(&p, &t.0.join("cfg"), args(&fake));
        assert_eq!(code, 0, "{text}");
        assert!(text.contains("つながりました（試しのPC（2））"));
        let seen = fake.seen.lock().unwrap().clone();
        assert!(seen[1].body.contains("試しのPC（2）") && seen[1].body.contains(CODE));
    }

    #[test]
    fn every_name_taken_stops_with_name_taken() {
        let t = Temp::new();
        let fake = serve(|_, _| (409, "{}".into()));
        let p = FakePlatform::new(&t.0);
        let dir = t.0.join("cfg");
        let (code, text) = run(&p, &dir, args(&fake));
        assert_eq!((code, last(&text)), (1, "RESULT=NG name-taken"));
        assert_eq!(fake.paths().len(), 9);
        assert!(!dir.exists(), "the folder made by this run is gone");
    }

    #[test]
    fn unusable_code_changes_nothing() {
        let t = Temp::new();
        let fake = serve(|_, _| (404, "{}".into()));
        let p = FakePlatform::new(&t.0);
        let dir = t.0.join("cfg");
        let (code, text) = run(&p, &dir, args(&fake));
        assert_eq!((code, last(&text)), (1, "RESULT=NG code-unusable"));
        assert!(text.contains("もう一度コピー"));
        assert!(!dir.exists());
        assert_eq!(fake.paths(), ["/api/machine-connect"]);
    }

    #[test]
    fn machine_limit_keeps_the_code() {
        let t = Temp::new();
        let fake = serve(|_, _| (403, "{}".into()));
        let p = FakePlatform::new(&t.0);
        let dir = t.0.join("cfg");
        let (code, text) = run(&p, &dir, args(&fake));
        assert_ne!(code, 0);
        assert_eq!(last(&text), "RESULT=NG machine-limit");
        assert!(text.contains("つなぐ鍵はまだ使われていません"));
        assert!(!dir.join("config.json").exists());
    }

    #[test]
    fn network_failures_are_network() {
        let t = Temp::new();
        let p = FakePlatform::new(&t.0);
        let dead = serve(|_, _| (200, "{}".into()));
        let mut a = args(&dead);
        let port = dead.port;
        drop(dead);
        thread::sleep(Duration::from_millis(100));
        a.server = format!("http://127.0.0.1:{port}");
        assert_eq!(last(&run(&p, &t.0.join("cfg"), a).1), "RESULT=NG network");
        for (status, body) in [(500, "{}".to_string()), (201, "not json".to_string()), (201, json!({"secret": "bad"}).to_string())] {
            let fake = serve(move |_, _| (status, body.clone()));
            assert_eq!(last(&run(&p, &t.0.join("cfg"), args(&fake)).1), "RESULT=NG network");
        }
    }

    #[test]
    fn already_installed_calls_nothing() {
        let t = Temp::new();
        let fake = good_server();
        let p = FakePlatform::new(&t.0);
        let dir = t.0.join("cfg");
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("key.dpapi"), "x").unwrap();
        let (code, text) = run(&p, &dir, args(&fake));
        assert_eq!((code, last(&text)), (1, "RESULT=NG already-installed"));
        assert!(fake.paths().is_empty() && p.events().is_empty());
        assert!(dir.join("key.dpapi").exists());
    }

    #[test]
    fn argument_checks_come_first() {
        let t = Temp::new();
        let fake = good_server();
        let p = FakePlatform::new(&t.0);
        let dir = t.0.join("cfg");
        let cases: [(&str, Box<dyn Fn(&mut SetupArgs)>); 6] = [
            ("bad-server", Box::new(|a| a.server = "http://example.com".into())),
            ("bad-server", Box::new(|a| a.server = "https://example.com/path".into())),
            ("bad-code", Box::new(|a| a.code = "xbc_short".into())),
            ("bad-code", Box::new(|a| a.code = CODE.replace("xbc_", "xbm_"))),
            ("bad-args", Box::new(|a| a.name = Some("   ".into()))),
            ("bad-args", Box::new(|a| a.name = Some("あ".repeat(65)))),
        ];
        for (expect, change) in cases {
            let mut a = args(&fake);
            change(&mut a);
            let (code, text) = run(&p, &dir, a);
            assert_eq!((code, last(&text)), (1, format!("RESULT=NG {expect}").as_str()));
        }
        assert!(fake.paths().is_empty() && p.events().is_empty() && !dir.exists());
        let mut a = args(&fake);
        a.name = Some("  前後の空白  ".into());
        assert_eq!(run(&p, &dir, a).0, 0);
        assert!(fake.seen.lock().unwrap()[0].body.contains("\"前後の空白\""));
    }

    #[test]
    fn claude_problems_stop_before_the_code_is_used() {
        let t = Temp::new();
        let fake = good_server();
        let dir = t.0.join("cfg");
        let mut p = FakePlatform::new(&t.0);
        p.claude = None;
        p.codex = None;
        assert_eq!(last(&run(&p, &dir, args(&fake)).1), "RESULT=NG no-claude");
        let mut p = FakePlatform::new(&t.0);
        p.claude = Some(PathBuf::from("C:\\fake\\claude.ps1"));
        p.pwsh = false;
        assert_eq!(last(&run(&p, &dir, args(&fake)).1), "RESULT=NG no-pwsh");
        let mut p = FakePlatform::new(&t.0);
        p.login = Login::No;
        let (code, text) = run(&p, &dir, args(&fake));
        assert_eq!((code, last(&text)), (1, "RESULT=NG claude-not-logged-in"));
        // One Japanese line that says which login (the terminal one, not the app's) and what to type.
        let line = text.trim_end().lines().rev().nth(1).unwrap();
        assert!(line.contains("ターミナル版 Claude Code") && line.contains("claude auth login"), "{line}");
        assert!(line.contains("アプリのログインとは別") && line.contains("指示文をもう一度貼って"), "{line}");
        assert!(fake.paths().is_empty() && !dir.exists(), "the connect code is not spent");
        assert_eq!(p.events(), ["auth"]);
    }

    #[test]
    fn an_unsure_login_check_goes_on_with_a_note() {
        let t = Temp::new();
        let fake = good_server();
        let mut p = FakePlatform::new(&t.0);
        p.login = Login::Unsure;
        let (code, text) = run(&p, &t.0.join("cfg"), args(&fake));
        assert_eq!((code, last(&text)), (0, "RESULT=OK"), "{text}");
        assert!(text.starts_with("注意: ターミナル版 Claude Code を短く動かして"), "{text}");
        assert!(text.contains("claude auth login"));
        assert_eq!(p.events(), ["auth", "mcp_get", "write_key", "mcp_add", "task_create", "task_run"]);
    }

    /// The short real call, with what Claude Code 2.1.351 printed on 2026-12-17 (Windows, a scratch config folder;
    /// the MacBook's failed requests carried the same `result`).
    #[test]
    fn the_short_call_tells_a_dead_login_from_other_failures() {
        let reply = |is_error: bool, result: &str| {
            json!({"type": "result", "subtype": "success", "is_error": is_error, "result": result, "session_id": "s"}).to_string()
        };
        // works
        assert_eq!(login_from_probe(true, &reply(false, "OK"), ""), Login::Ok);
        assert_eq!(login_from_probe(true, &format!("\u{feff}{}\r\n", reply(false, "OK")), ""), Login::Ok);
        // a saved login that ran out (`auth status` still said loggedIn: true, exit 0)
        let expired = reply(true, "Failed to authenticate: OAuth session expired and could not be refreshed");
        assert_eq!(login_from_probe(false, &expired, ""), Login::No);
        // never logged in
        assert_eq!(login_from_probe(false, &reply(true, "Not logged in · Please run /login"), ""), Login::No);
        assert_eq!(login_from_probe(false, &reply(true, "Invalid API key · Please run /login"), ""), Login::No);
        assert_eq!(
            login_from_probe(false, &reply(true, r#"Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error"}}"#), ""),
            Login::No
        );
        // printed instead of JSON
        assert_eq!(login_from_probe(false, "", "Error: OAuth token has expired. Please run /login"), Login::No);
        assert_eq!(login_from_probe(false, "Not logged in · Please run /login\n", ""), Login::No);
        // other failures do not stop the setup
        assert_eq!(login_from_probe(false, &reply(true, "Claude AI usage limit reached|1797530000"), ""), Login::Unsure);
        assert_eq!(login_from_probe(false, &reply(true, "API Error: 529 Overloaded"), ""), Login::Unsure);
        assert_eq!(login_from_probe(false, "", "error: unknown option '--no-session-persistence'"), Login::Unsure);
        assert_eq!(login_from_probe(true, "not json", ""), Login::Unsure);
        assert_eq!(login_from_probe(false, "", ""), Login::Unsure);
        // ended with 0 but said it failed
        assert_eq!(login_from_probe(true, &expired, ""), Login::No);
    }

    /// Runs the real check against the Claude Code of this computer. Not run by default (it calls Claude once).
    /// `XB_LOGIN_EXPECT=ok|no cargo test real_login_check -- --ignored`; a scratch `CLAUDE_CONFIG_DIR` (empty, or with
    /// a made-up expired `.credentials.json`) makes the `no` cases without touching the real login.
    #[test]
    #[ignore]
    fn real_login_check() {
        let claude = native().find_claude().expect("Claude Code is not on this computer");
        let expect = match env::var("XB_LOGIN_EXPECT").as_deref() {
            Ok("ok") => Login::Ok,
            Ok("no") => Login::No,
            _ => panic!("set XB_LOGIN_EXPECT to ok or no"),
        };
        let start = Instant::now();
        assert_eq!(check_login(&claude), expect);
        eprintln!("check_login took {} ms", start.elapsed().as_millis());
    }

    fn codex_only(t: &Temp) -> FakePlatform {
        let mut p = FakePlatform::new(&t.0);
        p.claude = None;
        p
    }
    #[test]
    fn codex_only_pc_installs_with_codex_and_saves_the_ai_key() {
        let t = Temp::new();
        let fake = good_server();
        let p = codex_only(&t);
        let dir = t.0.join("cfg");
        let (code, text) = run(&p, &dir, args(&fake));
        assert_eq!(code, 0, "{text}");
        assert!(text.contains("依頼はこのパソコンの Codex で動きます"));
        assert!(text.contains("Codex の設定ファイルは変えません"));
        let config = util::read_record(&dir.join("config.json")).unwrap();
        assert_eq!(util::s(&config, "runner"), "codex");
        assert_eq!(util::s(&config, "codex_path"), "C:\\fake\\codex.cmd");
        assert!(config.get("claude_path").is_none() && config.get("in_app").is_none() && config.get("remote_control").is_none());
        assert_eq!(config.len(), 7);
        assert_eq!(config["max_parallel"], 2);
        assert_eq!(config["busy_limit_minutes"], 60);
        assert_eq!(config["team_goals"], false);
        assert!(dir.join("ai-key.dpapi").is_file() && dir.join("key.dpapi").is_file());
        assert_eq!(p.events(), ["codex_auth", "codex_mcp_get", "write_key", "write_key", "task_create", "task_run"]);
        assert!(fake.seen.lock().unwrap()[0].body.contains("\"ai_key\":true"));
    }
    #[test]
    fn codex_with_its_own_door_asks_for_no_ai_key() {
        let t = Temp::new();
        let fake = good_server();
        let mut p = codex_only(&t);
        p.codex_mcp_exists = true;
        let dir = t.0.join("cfg");
        let (code, text) = run(&p, &dir, args(&fake));
        assert_eq!(code, 0, "{text}");
        assert!(text.contains("Codex にもう設定されている"));
        assert!(fake.seen.lock().unwrap()[0].body.contains("\"ai_key\":false"));
        assert!(!dir.join("ai-key.dpapi").exists());
    }
    #[test]
    fn runner_codex_wins_even_when_claude_is_there_and_claude_wins_without_it() {
        let t = Temp::new();
        let fake = good_server();
        let p = FakePlatform::new(&t.0);
        let mut a = args(&fake);
        a.runner = Some("codex".into());
        let dir = t.0.join("cfg");
        assert_eq!(run(&p, &dir, a).0, 0);
        assert_eq!(util::s(&util::read_record(&dir.join("config.json")).unwrap(), "runner"), "codex");
        assert!(!p.events().contains(&"auth".to_string()));
        // no --runner and Claude Code present: Claude, as before
        let t = Temp::new();
        let fake = good_server();
        let p = FakePlatform::new(&t.0);
        let dir = t.0.join("cfg");
        assert_eq!(run(&p, &dir, args(&fake)).0, 0);
        assert!(util::read_record(&dir.join("config.json")).unwrap().get("runner").is_none());
        // --runner claude without Claude Code stops, even with Codex there
        let t = Temp::new();
        let fake = good_server();
        let p = codex_only(&t);
        let mut a = args(&fake);
        a.runner = Some("claude".into());
        assert_eq!(last(&run(&p, &t.0.join("cfg"), a).1), "RESULT=NG no-claude");
        // --runner codex without Codex
        let t = Temp::new();
        let mut p = FakePlatform::new(&t.0);
        p.codex = None;
        let mut a = args(&fake);
        a.runner = Some("codex".into());
        assert_eq!(last(&run(&p, &t.0.join("cfg"), a).1), "RESULT=NG no-codex");
    }
    #[test]
    fn codex_login_problems_stop_before_the_code_is_used() {
        for (login, expect) in [(Login::No, "codex-not-logged-in"), (Login::NoModel, "codex-model-unavailable")] {
            let t = Temp::new();
            let fake = good_server();
            let mut p = codex_only(&t);
            p.codex_login = login;
            let dir = t.0.join("cfg");
            let (code, text) = run(&p, &dir, args(&fake));
            assert_eq!((code, last(&text)), (1, format!("RESULT=NG {expect}").as_str()));
            assert!(fake.paths().is_empty() && !dir.exists(), "the connect code is not spent");
            assert_eq!(p.events(), ["codex_auth"]);
        }
        let t = Temp::new();
        let fake = good_server();
        let mut p = codex_only(&t);
        p.codex_login = Login::Unsure;
        let (code, text) = run(&p, &t.0.join("cfg"), args(&fake));
        assert_eq!(code, 0, "{text}");
        assert!(text.starts_with("注意: Codex を短く動かして"), "{text}");
    }
    #[test]
    fn codex_probe_is_read_like_a_request() {
        let ok = "{\"type\":\"thread.started\",\"thread_id\":\"a\"}\n{\"type\":\"turn.completed\",\"usage\":{}}\n";
        assert_eq!(login_from_codex_probe(true, ok, ""), Login::Ok);
        let msg = "{\"type\":\"error\",\"status\":400,\"error\":{\"message\":\"The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.\",\"code\":\"model_not_found\"}}";
        let bad = format!("{}\n{}\n", json!({"type":"error","message":msg}), json!({"type":"turn.failed","error":{"message":msg}}));
        assert_eq!(login_from_codex_probe(false, &bad, ""), Login::NoModel);
        assert_eq!(login_from_codex_probe(false, "", "Not logged in"), Login::No);
        assert_eq!(login_from_codex_probe(false, "", "network down"), Login::Unsure);
    }
    #[test]
    fn mcp_already_there_is_left_alone_and_no_mcp_skips_it() {
        let t = Temp::new();
        let fake = good_server();
        let mut p = FakePlatform::new(&t.0);
        p.mcp_exists = true;
        let (code, text) = run(&p, &t.0.join("cfg"), args(&fake));
        assert_eq!(code, 0, "{text}");
        assert_eq!(p.events(), ["auth", "mcp_get", "write_key", "task_create", "task_run"]);
        // MCP is already there, so no AI key is asked for (it would stay unused on the server).
        assert!(fake.seen.lock().unwrap()[0].body.contains("\"ai_key\":false"));
        let t2 = Temp::new();
        let fake2 = good_server();
        let p2 = FakePlatform::new(&t2.0);
        let mut a = args(&fake2);
        a.no_mcp = true;
        assert_eq!(run(&p2, &t2.0.join("cfg"), a).0, 0);
        assert_eq!(p2.events(), ["auth", "write_key", "task_create", "task_run"]);
        assert!(fake2.seen.lock().unwrap()[0].body.contains("\"ai_key\":false"));
    }

    #[test]
    fn missing_ai_key_or_failed_add_rolls_back() {
        let t = Temp::new();
        let fake = serve(|path, _| match path {
            "/api/machine-connect" => (201, json!({"secret": MACHINE}).to_string()),
            _ => (204, String::new()),
        });
        let p = FakePlatform::new(&t.0);
        let dir = t.0.join("cfg");
        let (code, text) = run(&p, &dir, args(&fake));
        assert_eq!((code, last(&text)), (1, "RESULT=NG mcp-failed"));
        assert_eq!(fake.paths(), ["/api/machine-connect", "/api/machine/unregister"]);
        assert!(!dir.exists());
        let t = Temp::new();
        let fake = good_server();
        let mut p = FakePlatform::new(&t.0);
        p.mcp_add_ok = false;
        let (_, text) = run(&p, &t.0.join("cfg"), args(&fake));
        assert_eq!(last(&text), "RESULT=NG mcp-failed");
        assert!(!p.events().contains(&"mcp_remove".to_string()), "nothing was added, so nothing to remove");
    }

    #[test]
    fn task_failure_rolls_everything_back() {
        let t = Temp::new();
        let fake = good_server();
        let mut p = FakePlatform::new(&t.0);
        p.task_create_ok = false;
        let dir = t.0.join("cfg");
        let mut a = args(&fake);
        a.workdir = Some(t.0.join("work"));
        let (code, text) = run(&p, &dir, a);
        assert_eq!((code, last(&text)), (1, "RESULT=NG task-failed"));
        assert_eq!(fake.paths(), ["/api/machine-connect", "/api/machine/unregister"]);
        assert!(fake.seen.lock().unwrap()[1].auth);
        assert!(p.events().contains(&"mcp_remove".to_string()));
        assert!(!dir.exists(), "key, config, copied exe and the folder are gone");
        assert!(!t.0.join("work").exists(), "the working folder this run made is gone");
        assert!(text.contains("もう一度コピー") || text.contains("もう一度"));
    }

    #[test]
    fn first_contact_failure_rolls_back_the_task_too() {
        let t = Temp::new();
        let fake = serve(|path, _| match path {
            "/api/machine-connect" => (201, json!({"secret": MACHINE, "ai_key": AI}).to_string()),
            "/api/machine/heartbeat" => (500, "{}".into()),
            _ => (204, String::new()),
        });
        let p = FakePlatform::new(&t.0);
        let dir = t.0.join("cfg");
        let (code, text) = run(&p, &dir, args(&fake));
        assert_eq!((code, last(&text)), (1, "RESULT=NG first-contact-failed"));
        assert_eq!(fake.paths().last().unwrap(), "/api/machine/unregister");
        assert!(p.events().contains(&"task_delete".to_string()) && !dir.exists());
    }

    #[test]
    fn running_from_the_config_folder_does_not_copy_or_delete_itself() {
        let t = Temp::new();
        let fake = serve(|path, _| match path {
            "/api/machine-connect" => (201, json!({"secret": MACHINE, "ai_key": AI}).to_string()),
            "/api/machine/heartbeat" => (500, "{}".into()),
            _ => (204, String::new()),
        });
        let dir = t.0.join("cfg");
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join(EXE_NAME), b"exe").unwrap();
        let mut p = FakePlatform::new(&t.0);
        p.root = t.0.clone();
        // me.exe lives in root; make the "current exe" the one in the config folder instead.
        struct Same(FakePlatform, PathBuf);
        impl Platform for Same {
            fn current_exe(&self) -> Result<PathBuf> {
                Ok(self.1.clone())
            }
            fn computer_name(&self) -> String { self.0.computer_name() }
            fn default_workdir(&self) -> PathBuf { self.0.default_workdir() }
            fn find_claude(&self) -> Option<PathBuf> { self.0.find_claude() }
            fn pwsh_available(&self) -> bool { self.0.pwsh_available() }
            fn find_codex(&self) -> Option<PathBuf> { self.0.find_codex() }
            fn codex_login(&self, c: &Path) -> Login { self.0.codex_login(c) }
            fn codex_mcp_exists(&self, c: &Path) -> bool { self.0.codex_mcp_exists(c) }
            fn claude_login(&self, c: &Path) -> Login { self.0.claude_login(c) }
            fn mcp_exists(&self, c: &Path) -> bool { self.0.mcp_exists(c) }
            fn mcp_add(&self, c: &Path, u: &str, k: &str) -> bool { self.0.mcp_add(c, u, k) }
            fn mcp_remove(&self, c: &Path) -> bool { self.0.mcp_remove(c) }
            fn write_key(&self, p: &Path, k: &str) -> Result<()> { self.0.write_key(p, k) }
            fn read_key(&self, p: &Path) -> Result<Secret> { self.0.read_key(p) }
            fn task_user(&self) -> String { self.0.task_user() }
            fn task_exists(&self, n: &str) -> bool { self.0.task_exists(n) }
            fn task_create(&self, n: &str, x: &str) -> Result<()> { self.0.task_create(n, x) }
            fn task_end(&self, n: &str) -> bool { self.0.task_end(n) }
            fn task_delete(&self, n: &str) -> bool { self.0.task_delete(n) }
            fn task_run(&self, n: &str) -> bool { self.0.task_run(n) }
            fn stop_installed(&self, e: &Path) { self.0.stop_installed(e) }
        }
        let same = Same(p, dir.join(EXE_NAME));
        let mut out = Vec::new();
        let code = setup(&same, &t.0.join("default-dir"), &dir, args(&fake), &mut out);
        assert_eq!(code, 1);
        assert!(dir.join(EXE_NAME).is_file(), "the running exe is kept on rollback");
    }

    #[cfg(windows)]
    #[test]
    fn task_xml_has_the_agreed_settings() {
        let exe = Path::new("C:\\Users\\a & b\\cfg\\xandurbolte-receiver.exe");
        let work = Path::new("C:\\work <dir>");
        let xml = task_xml("PC\\me", exe, None, work);
        for needle in [
            "<Command>conhost.exe</Command>",
            "--headless &quot;C:\\Users\\a &amp; b\\cfg\\xandurbolte-receiver.exe&quot;</Arguments>",
            "<WorkingDirectory>C:\\work &lt;dir&gt;</WorkingDirectory>",
            "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
            "<Interval>PT1M</Interval>",
            "<Count>3</Count>",
            "<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
            "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
            "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
            "<LogonTrigger>",
            "<UserId>PC\\me</UserId>",
            "<LogonType>InteractiveToken</LogonType>",
            "<RunLevel>LeastPrivilege</RunLevel>",
        ] {
            assert!(xml.contains(needle), "missing: {needle}");
        }
        assert!(!xml.contains("--config-dir"));
        let with = task_xml("PC\\me", exe, Some(Path::new("D:\\my cfg")), work);
        assert!(with.contains("--config-dir &quot;D:\\my cfg&quot;</Arguments>"));
    }

    #[test]
    fn config_dir_flag_appears_only_for_a_non_default_folder() {
        let t = Temp::new();
        let fake = good_server();
        let p = FakePlatform::new(&t.0);
        assert_eq!(run(&p, &t.0.join("cfg"), args(&fake)).0, 0);
        assert!(p.xml.borrow().contains("--config-dir"));
        let t = Temp::new();
        let fake = good_server();
        let p = FakePlatform::new(&t.0);
        let mut out = Vec::new();
        let dir = t.0.join("default-dir");
        assert_eq!(setup(&p, &dir, &dir, args(&fake), &mut out), 0);
        assert!(!p.xml.borrow().contains("--config-dir"));
    }

    #[test]
    fn every_reason_code_has_a_japanese_line_and_ascii_code() {
        let used = [
            "bad-server", "bad-code", "bad-args", "already-installed", "no-claude", "no-codex", "no-pwsh", "claude-not-logged-in",
            "codex-not-logged-in", "codex-model-unavailable",
            "workdir-failed", "copy-failed", "name-taken", "code-unusable", "machine-limit", "network", "save-failed", "mcp-failed",
            "task-failed", "first-contact-failed", "remove-failed",
        ];
        for code in used {
            let text = reason(code);
            assert!(!text.is_empty(), "{code}");
            assert!(text.chars().any(|c| !c.is_ascii()), "{code} has a Japanese line");
        }
        for (code, text) in REASONS {
            assert!(code.is_ascii() && used.contains(code), "{code}");
            assert!(text.ends_with('。'), "{code}");
        }
        assert_eq!(REASONS.len(), used.len());
    }

    #[test]
    fn removes_receiver_data_and_keeps_unknown_files() {
        let t = Temp::new();
        let p = FakePlatform::new(&t.0);
        let dir = t.0.join("cfg");
        fs::create_dir_all(&dir).unwrap();
        let files = ["signers.json", "owner.json", "vouch-window.json", "vouch-test.dpapi", "claude-settings.json", "owner.lock"];
        for file in files { fs::write(dir.join(file), "{}").unwrap(); }
        fs::write(dir.join("notes.json"), "keep").unwrap();
        let args = UninstallArgs { remove_config: true, ..UninstallArgs::default() };
        assert_eq!(uninstall(&p, &dir, &args, &mut Vec::new()), 0);
        for file in files { assert!(!dir.join(file).exists()); }
        assert_eq!(fs::read_to_string(dir.join("notes.json")).unwrap(), "keep");
    }

    #[test]
    fn a_receiver_under_the_built_name_is_found_and_removed() {
        let t = Temp::new();
        let mut p = FakePlatform::new(&t.0);
        *p.task_present.get_mut() = true;
        let dir = t.0.join("cfg");
        fs::create_dir_all(&dir).unwrap();
        assert_eq!(resident(&dir), dir.join(EXE_NAME), "nothing there: the name --setup gives");
        fs::write(dir.join(BUILT_NAME), "exe").unwrap();
        assert_eq!(resident(&dir), dir.join(BUILT_NAME));
        fs::write(dir.join(EXE_NAME), "exe").unwrap();
        assert_eq!(resident(&dir), dir.join(EXE_NAME), "both there: the usual name");
        let args = UninstallArgs { remove_config: true, ..UninstallArgs::default() };
        assert_eq!(uninstall(&p, &dir, &args, &mut Vec::new()), 0);
        assert!(!dir.exists(), "no program is left under either name");
    }

    #[test]
    fn uninstall_removes_the_task_and_with_remove_config_the_files() {
        let t = Temp::new();
        let fake = good_server();
        let p = FakePlatform::new(&t.0);
        let dir = t.0.join("cfg");
        assert_eq!(run(&p, &dir, args(&fake)).0, 0);
        fs::write(dir.join("receiver.log"), "x").unwrap();
        let mut out = Vec::new();
        let plain = UninstallArgs { remove_config: false, ..UninstallArgs::default() };
        assert_eq!(uninstall(&p, &dir, &plain, &mut out), 0);
        assert!(dir.join("key.dpapi").exists(), "no --remove-config keeps the files");
        assert!(!*p.task_present.borrow());
        // run again with the task back, now removing the config
        *p.task_present.borrow_mut() = true;
        let mut out = Vec::new();
        let all = UninstallArgs { remove_config: true, ..UninstallArgs::default() };
        assert_eq!(uninstall(&p, &dir, &all, &mut out), 0);
        let text = String::from_utf8(out).unwrap();
        assert_eq!(text.trim(), "RESULT=OK");
        assert_eq!(fake.paths().last().unwrap(), "/api/machine/unregister");
        assert!(!dir.join("key.dpapi").exists() && !dir.join("config.json").exists() && !dir.join(EXE_NAME).exists());
        assert!(dir.join("receiver.log").exists(), "other files are left alone");
        // Codex: the saved AI key goes with the config
        let t = Temp::new();
        let fake = good_server();
        let p = codex_only(&t);
        let dir = t.0.join("cfg");
        assert_eq!(run(&p, &dir, args(&fake)).0, 0);
        assert!(dir.join("ai-key.dpapi").exists());
        let mut out = Vec::new();
        assert_eq!(uninstall(&p, &dir, &all, &mut out), 0);
        assert!(!dir.join("ai-key.dpapi").exists());
    }

    #[test]
    fn parse_setup_arguments() {
        let parse = |a: &[&str]| crate::parse_args(a.iter().map(OsString::from).collect(), PathBuf::from("fixture"));
        let ok = parse(&["--setup", "--server", "https://x.example", "--code", CODE, "--no-mcp", "--task-name", "T"]).unwrap();
        match ok.mode {
            crate::Mode::Setup(a) => {
                assert_eq!((a.server.as_str(), a.code.as_str(), a.no_mcp, a.task_name.as_str()), ("https://x.example", CODE, true, "T"));
                assert_eq!(a.name, None);
            }
            other => panic!("{other:?}"),
        }
        assert!(!format!("{:?}", parse(&["--setup", "--server", "https://x.example", "--code", CODE]).unwrap().mode).contains("xbc_"));
        let un = parse(&["--uninstall", "--remove-config", "--config-dir", "D:\\x"]).unwrap();
        assert_eq!(un.mode, crate::Mode::Uninstall(UninstallArgs { remove_config: true, task_name: DEFAULT_TASK.into() }));
        assert_eq!(un.dir, PathBuf::from("D:\\x"));
        let codex = parse(&["--setup", "--server", "https://x.example", "--code", CODE, "--runner", "codex"]).unwrap();
        match codex.mode {
            crate::Mode::Setup(a) => assert_eq!(a.runner.as_deref(), Some("codex")),
            other => panic!("{other:?}"),
        }
        for bad in [
            &["--setup", "--server", "https://x.example", "--code", CODE, "--runner", "foo"][..],
            &["--runner", "codex"],
            &["--uninstall", "--runner", "codex"],
            &["--setup", "--server", "https://x.example", "--code", CODE, "--runner"],
            &["--setup"][..],
            &["--setup", "--server", "https://x.example"],
            &["--setup", "--code", CODE],
            &["--setup", "--server", "a", "--server", "b", "--code", CODE],
            &["--setup", "--server", "https://x.example", "--code", CODE, "--uninstall"],
            &["--setup", "--server", "https://x.example", "--code", CODE, "--check"],
            &["--setup", "--server", "https://x.example", "--code", CODE, "--once"],
            &["--setup", "--server", "https://x.example", "--code", CODE, "--remove-config"],
            &["--server", "https://x.example"],
            &["--uninstall", "--server", "https://x.example"],
            &["--uninstall", "--no-mcp"],
            &["--remove-config"],
            &["--check", "--task-name", "T"],
            &["--setup", "--server", "https://x.example", "--code"],
            &["--uninstall", "--bogus"],
        ] {
            assert!(parse(bad).is_err(), "{bad:?}");
        }
    }
}

#[cfg(all(test, target_os = "macos"))] // MACTEST
mod mac_tests {
    use super::*;

    #[test]
    fn launchd_label_shape() {
        for good in ["com.xandurbolte.receiver", "com.xandurbolte.receiver-trial", "a", "A_b-1.c"] {
            assert!(label_ok(good), "{good}");
        }
        for bad in ["", "has space", "a/b", "a;b", "日本語", "..\\x", &"a".repeat(129)] {
            assert!(!label_ok(bad), "{bad}");
        }
        assert!(label_ok(DEFAULT_TASK));
    }
    #[test]
    fn plist_has_the_agreed_keys_and_escapes() {
        let exe = Path::new("/Users/a & b/Library/Application Support/xandurbolte-receiver/xandurbolte-receiver");
        let work = Path::new("/Users/a & b/work <dir>");
        let plist = launch_agent_plist("com.x.r", exe, None, work, "/opt/a&b/bin:/usr/bin");
        for needle in [
            "<key>Label</key>\n  <string>com.x.r</string>",
            "<string>/Users/a &amp; b/Library/Application Support/xandurbolte-receiver/xandurbolte-receiver</string>",
            "<key>WorkingDirectory</key>\n  <string>/Users/a &amp; b/work &lt;dir&gt;</string>",
            "<key>RunAtLoad</key>\n  <true/>",
            "<key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>",
            "<key>ThrottleInterval</key>\n  <integer>60</integer>",
            "<key>PATH</key>\n    <string>/opt/a&amp;b/bin:/usr/bin</string>",
            "<key>StandardOutPath</key>\n  <string>/dev/null</string>",
            "<key>StandardErrorPath</key>\n  <string>/dev/null</string>",
            "<key>ProcessType</key>\n  <string>Background</string>",
        ] {
            assert!(plist.contains(needle), "missing: {needle}\n{plist}");
        }
        assert!(!plist.contains("--config-dir"));
        let with = launch_agent_plist("com.x.r", exe, Some(Path::new("/tmp/my cfg")), work, "/usr/bin");
        assert!(with.contains("<string>--config-dir</string>\n    <string>/tmp/my cfg</string>"));
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn bad_labels_stop_before_anything_happens() {
        let mut out = Vec::new();
        let un = UninstallArgs { remove_config: false, task_name: "bad name".into() };
        assert_eq!(uninstall(&Mac, Path::new("/nonexistent"), &un, &mut out), 1);
        assert!(String::from_utf8(out).unwrap().ends_with("RESULT=NG bad-args\n"));
    }
}
