use crate::{sessions, util::*, winapi};
use serde_json::Value;
#[cfg(windows)]
use std::env;
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

/// Every run is started in auto mode (`--permission-mode auto`, 2026-12-18; bypassPermissions before): a classifier
/// checks each action instead of letting everything through. These settings go with it (`--settings`), so that
/// nobody is ever waited for: an action that would show a permission prompt is denied instead, Claude is told that
/// nobody can approve it, and the run goes on to its answer. Without them a hidden console (remote run) showed the
/// prompt and waited for good (seen 2026-12-18 with Claude Code 2.1.352: after three blocks in a row auto mode falls
/// back to prompting, and the session stayed "waiting" for 200 s until it was stopped). A headless run (-p) did not
/// wait even without them; the same file is passed there too so that both kinds behave the same.
/// The setting is read only from user, managed and `--settings` files (not from a project's .claude folder).
pub const SETTINGS: &str = "{\"permissions\":{\"denyInsteadOfPrompting\":true}}";
pub const SETTINGS_FILE: &str = "claude-settings.json";

/// The `--settings` file in the receiver's folder: written when it is missing or holds anything else, then reused.
/// A file rather than the JSON text itself, so that no quoting (Windows command line, pwsh -File, claude.ps1) can
/// change it on the way.
pub fn settings_file(dir: &Path) -> Result<PathBuf> {
    let mut deny = Vec::new();
    owner_deny(dir, &mut deny)?;
    if deny.is_empty() {
        return write_settings(dir, SETTINGS_FILE, SETTINGS);
    }
    let settings = serde_json::json!({"permissions":{"denyInsteadOfPrompting":true,"deny":deny}});
    write_settings(dir, SETTINGS_FILE, &settings.to_string())
}

/// A path as a permission rule takes it (`//c/Users/...`).
fn rule_path(path: &Path) -> Result<String> {
    let path = std::path::absolute(path).map_err(|_| ())?;
    let path = path.to_str().ok_or(())?.trim_start_matches(r"\\?\").replace('\\', "/");
    Ok(if cfg!(windows) && path.as_bytes().get(1) == Some(&b':') {
        format!("//{}{}", path[..1].to_ascii_lowercase(), &path[2..])
    } else {
        format!("//{}", path.trim_start_matches('/'))
    })
}

/// On a PC whose settings the owner signed (owner.rs), a run may not touch the receiver. Another spelling gets past
/// this, so it is only the first net: the signed settings and Windows Hello are what stops it.
pub fn owner_deny(dir: &Path, deny: &mut Vec<String>) -> Result<()> {
    if !dir.join("owner.json").exists()
        && !read_record(&dir.join("config.json")).is_ok_and(|c| c.contains_key("owner_check")) {
        return Ok(());
    }
    deny.push(format!("Edit({}/**)", rule_path(dir)?));
    deny.push(format!("Edit({})", rule_path(&crate::remote::path())?));
    for shell in ["Bash", "PowerShell"] {
        deny.push(format!("{shell}(*xandurbolte-receiver*)"));
    }
    Ok(())
}

pub fn request_settings(dir: &Path, request: &Record) -> Result<PathBuf> {
    if yes(request, "vouched") {
        crate::vouch::run_settings(dir)
    } else {
        settings_file(dir)
    }
}

pub fn write_settings(dir: &Path, name: &str, contents: &str) -> Result<PathBuf> {
    let path = dir.join(name);
    if fs::read_to_string(&path).ok().as_deref() != Some(contents) {
        // Written beside and renamed over, so a run starting at the same moment never reads a half-written file.
        let tmp = dir.join(format!("{name}.{}.tmp", std::process::id()));
        let written = fs::write(&tmp, contents).and_then(|_| fs::rename(&tmp, &path));
        if written.is_err() {
            let _ = fs::remove_file(&tmp);
            return Err(());
        }
    }
    Ok(path)
}

/// PowerShell 7 is only used on Windows (to run claude.ps1 and the check commands); macOS never needs it.
#[cfg(target_os = "macos")]
pub fn pwsh(_config: &Record) -> Option<PathBuf> {
    None
}
#[cfg(windows)]
pub fn pwsh(config: &Record) -> Option<PathBuf> {
    if !s(config, "pwsh_path").is_empty() {
        let path = PathBuf::from(s(config, "pwsh_path"));
        return path.is_file().then_some(path);
    }
    let path = PathBuf::from(env::var_os("LOCALAPPDATA").unwrap_or_default()).join("Microsoft\\WindowsApps\\pwsh.exe");
    if path.is_file() {
        return Some(path);
    }
    env::split_paths(&env::var_os("PATH").unwrap_or_default()).map(|p| p.join("pwsh.exe")).find(|p| p.is_file())
}
pub fn extension(path: &str) -> String {
    Path::new(path).extension().unwrap_or_default().to_string_lossy().to_ascii_lowercase()
}
pub fn command(config: &Record, path: &str, interactive: bool) -> Result<Command> {
    let mut cmd = launcher(config, path, interactive)?;
    cmd.env("YUIRELAY_RECEIVER", "1");
    Ok(cmd)
}
/// macOS: Claude Code is a plain program (no .exe / .ps1 split), so the file is started as it is.
#[cfg(target_os = "macos")]
fn launcher(_config: &Record, path: &str, _interactive: bool) -> Result<Command> {
    if Path::new(path).is_file() {
        Ok(Command::new(path))
    } else {
        Err(())
    }
}
#[cfg(windows)]
fn launcher(config: &Record, path: &str, interactive: bool) -> Result<Command> {
    match extension(path).as_str() {
        "exe" => Ok(Command::new(path)),
        "ps1" => {
            let mut c = Command::new(pwsh(config).ok_or(())?);
            c.arg("-NoProfile");
            if !interactive {
                c.arg("-NonInteractive");
            }
            c.args(["-File", path]);
            Ok(c)
        }
        _ => Err(()),
    }
}
/// `settings` is the path from `settings_file`.
pub fn args(request: &Record, remote: bool, settings: &Path) -> Vec<String> {
    let mut args: Vec<String> =
        if remote { vec![] } else { vec!["-p".into(), "--output-format".into(), "json".into()] };
    args.extend([
        "--permission-mode".into(),
        "auto".into(),
        "--settings".into(),
        settings.to_string_lossy().into_owned(),
    ]);
    if cli_model(s(request, "model")) {
        args.extend(["--model".into(), s(request, "model").into()]);
    }
    // Passed on every run, replies (--resume) included: the docs do not say a resumed session keeps the effort.
    // A launch --effort beats settings.json modelSettings, so the request's choice wins over the per-model default.
    if effort(s(request, "effort")) {
        args.extend(["--effort".into(), s(request, "effort").into()]);
    }
    // Only a UUID follows --resume (2026-12-19): an ID such as `--dangerously-skip-permissions` would be read as an
    // option. `invoke` fails a request with any other ID before Claude starts (see BAD_SESSION).
    if uuid(s(request, "claude_session_id")) {
        args.extend(["--resume".into(), s(request, "claude_session_id").into()]);
    }
    if remote {
        args.extend(["--remote-control".into(), remote_name(request)]);
    } else {
        let title = title(request);
        if !title.is_empty() {
            args.extend(["--name".into(), format!("【Xandurbolte】{title}")]);
        }
    }
    args.extend(["--".into(), s(request, "prompt").into()]);
    args
}
/// What Claude Code says when its login does not work. Seen: `Failed to authenticate: OAuth session expired and
/// could not be refreshed` (the MacBook on 2026-12-17, and Windows with a made-up expired login), `Not logged in ·
/// Please run /login` (no login); known forms: `Invalid API key · Please run /login`, `OAuth token has expired`,
/// `API Error: 401 … authentication_error`. Only the start is read: a long text is Claude's own answer.
pub fn login_failure(text: &str) -> bool {
    let head = text.chars().take(600).collect::<String>().to_lowercase();
    [
        "failed to authenticate",
        "authentication_error",
        "please run /login",
        "not logged in",
        "invalid api key",
        "oauth token has expired",
        "oauth token revoked",
        "oauth session expired",
        "could not be refreshed",
        "api error: 401",
    ]
    .iter()
    .any(|w| head.contains(w))
}
/// The line a request that failed on the login gets (as its error, and first in its result): the raw English error
/// alone did not tell anyone that the terminal login, not the app's, had run out.
#[cfg(windows)]
pub const LOGIN_EXPIRED: &str = "このパソコンのターミナル版 Claude Code（claude コマンド）のログインが切れています（Claude のアプリのログインとは別です）。このパソコンの PowerShell などのターミナルで claude auth login をしてから、依頼をもう一度送ってください。";
#[cfg(target_os = "macos")]
pub const LOGIN_EXPIRED: &str = "このパソコンのターミナル版 Claude Code（claude コマンド）のログインが切れています（Claude のアプリのログインとは別です）。この Mac の「ターミナル」アプリで claude auth login をしてから、依頼をもう一度送ってください。";
fn login_payload(raw: &str, session: &str, key: &str) -> Value {
    let raw = limit_text(sanitize(raw, key).trim(), 2000);
    payload("failed", &format!("{LOGIN_EXPIRED}\n\n（Claude Code のエラー: {raw}）"), session, Some(LOGIN_EXPIRED))
}
/// A hidden-console (remote control) run that never started. Remote control needs the full `claude auth login`
/// (a long-lived token is not enough), so with no such login saved (Windows: `.credentials.json`, see
/// `sessions::full_login`) the login is the likely reason and the line says what to do.
pub fn remote_start_error(no_login: bool) -> String {
    const NOT_STARTED: &str = "Claude did not start in the hidden console.";
    if no_login {
        format!("{LOGIN_EXPIRED}（{NOT_STARTED}）")
    } else {
        NOT_STARTED.to_owned()
    }
}
/// When Claude printed no JSON: a failed run whose output says the login does not work gets the login line;
/// anything else stays the usual "could not run" failure (None).
pub fn not_json_login(stdout: &str, stderr: &str, exit_ok: bool, request: &Record, key: &str) -> Option<Value> {
    let text = [stderr.trim(), stdout.trim()].into_iter().find(|t| login_failure(t))?;
    (!exit_ok).then(|| login_payload(text, s(request, "claude_session_id"), key))
}
pub fn parse_output(raw: &str, exit_ok: bool, request: &Record, key: &str) -> Result<Value> {
    let v: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|_| ())?;
    let result = sanitize(v.get("result").and_then(Value::as_str).ok_or(())?, key);
    let is_error = v.get("is_error").and_then(Value::as_bool).ok_or(())?;
    let session = v
        .get("session_id")
        .and_then(Value::as_str)
        .filter(|s| uuid(s))
        .unwrap_or(s(request, "claude_session_id"));
    if (!exit_ok || is_error) && login_failure(&result) {
        return Ok(login_payload(&result, session, key));
    }
    let error = if !exit_ok || is_error {
        Some("Claude reported an execution error.")
    } else if session.is_empty() {
        Some("Claude returned no session ID.")
    } else {
        None
    };
    Ok(payload(
        if error.is_some() {
            "failed"
        } else if waiting(&result) {
            "waiting"
        } else {
            "done"
        },
        &limit_text(&result, 20000),
        session,
        error,
    ))
}
pub fn invoke(config: &Record, dir: &Path, request: &Record, key: &str) -> Value {
    if !session_ok(s(request, "claude_session_id")) {
        return failed("", BAD_SESSION);
    }
    let fallback = || failed(s(request, "claude_session_id"), "Claude could not run or returned invalid JSON.");
    let run = || -> Result<Value> {
        let settings = request_settings(dir, request)?;
        let mut cmd = command(config, s(config, "claude_path"), false)?;
        no_window(&mut cmd);
        cmd.args(args(request, false, &settings)).current_dir(s(config, "working_directory"));
        collect(cmd, request, key)
    };
    run().unwrap_or_else(|_| fallback())
}
/// Runs a headless Claude (`-p --output-format json`) to its end, at most 60 minutes, and reads its answer.
pub fn collect(mut cmd: Command, request: &Record, key: &str) -> Result<Value> {
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|_| ())?;
    let mut stdout = child.stdout.take().ok_or(())?;
    let mut stderr = child.stderr.take().ok_or(())?;
    let out = thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout.read_to_end(&mut bytes).map(|_| bytes).map_err(|_| ())
    });
    // The start of the error output is kept only to tell a login failure printed instead of JSON.
    let err = thread::spawn(move || {
        let mut head = Vec::new();
        (&mut stderr).take(16384).read_to_end(&mut head).map_err(|_| ())?;
        std::io::copy(&mut stderr, &mut std::io::sink()).map(|_| head).map_err(|_| ())
    });
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(code)) => break Ok(code),
            Ok(None) if start.elapsed() < Duration::from_secs(3600) => thread::sleep(Duration::from_millis(100)),
            Ok(None) => break Err(true),
            Err(_) => break Err(false),
        }
    };
    match status {
        Ok(code) => {
            let raw = out.join().map_err(|_| ())??;
            let head = err.join().map_err(|_| ())??;
            let raw = String::from_utf8_lossy(&raw);
            parse_output(&raw, code.success(), request, key).or_else(|()| {
                not_json_login(&raw, &String::from_utf8_lossy(&head), code.success(), request, key).ok_or(())
            })
        }
        Err(timeout) => {
            winapi::kill_tree(child.id());
            let _ = child.kill();
            let stopped = Instant::now();
            while matches!(child.try_wait(), Ok(None)) && stopped.elapsed() < Duration::from_secs(10) {
                thread::sleep(Duration::from_millis(100));
            }
            // Pipe readers own their handles and drain asynchronously even if a child resists termination.
            if timeout {
                Ok(failed(s(request, "claude_session_id"), "Claude timed out after 60 minutes."))
            } else {
                Err(())
            }
        }
    }
}
pub fn remote_job(config_dir: &Path, path: &Path, home: &Path) -> Result<i32> {
    let raw = winapi::read_protected(path)?;
    let job = record(serde_json::from_str(&raw.0).map_err(|_| ())?)?;
    std::fs::remove_file(path).map_err(|_| ())?;
    // Only pwsh_path is consulted; this command never opens the machine key or log.
    let config = read_record(&config_dir.join("config.json")).unwrap_or_default();
    let mut cmd = command(&config, s(&job, "claude"), true)?;
    cmd.current_dir(s(&job, "cwd"));
    if sessions::full_login(home, now_ms()) {
        cmd.env_remove("CLAUDE_CODE_OAUTH_TOKEN");
    }
    let arguments = job.get("args").and_then(Value::as_array).ok_or(())?;
    for argument in arguments {
        cmd.arg(argument.as_str().ok_or(())?);
    }
    cmd.status().map(|s| s.code().unwrap_or(1)).map_err(|_| ())
}
