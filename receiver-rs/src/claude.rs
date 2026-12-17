use crate::{sessions, util::*, winapi};
use serde_json::Value;
#[cfg(windows)]
use std::env;
use std::{
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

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
/// macOS: Claude Code is a plain program (no .exe / .ps1 split), so the file is started as it is.
#[cfg(target_os = "macos")]
pub fn command(_config: &Record, path: &str, _interactive: bool) -> Result<Command> {
    if Path::new(path).is_file() {
        Ok(Command::new(path))
    } else {
        Err(())
    }
}
#[cfg(windows)]
pub fn command(config: &Record, path: &str, interactive: bool) -> Result<Command> {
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
pub fn args(request: &Record, remote: bool) -> Vec<String> {
    let mut args: Vec<String> =
        if remote { vec![] } else { vec!["-p".into(), "--output-format".into(), "json".into()] };
    args.extend(["--permission-mode".into(), "bypassPermissions".into()]);
    if cli_model(s(request, "model")) {
        args.extend(["--model".into(), s(request, "model").into()]);
    }
    // Passed on every run, replies (--resume) included: the docs do not say a resumed session keeps the effort.
    // A launch --effort beats settings.json modelSettings, so the request's choice wins over the per-model default.
    if effort(s(request, "effort")) {
        args.extend(["--effort".into(), s(request, "effort").into()]);
    }
    if !s(request, "claude_session_id").is_empty() {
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
pub fn parse_output(raw: &str, exit_ok: bool, request: &Record, key: &str) -> Result<Value> {
    let v: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|_| ())?;
    let result = sanitize(v.get("result").and_then(Value::as_str).ok_or(())?, key);
    let is_error = v.get("is_error").and_then(Value::as_bool).ok_or(())?;
    let session = v
        .get("session_id")
        .and_then(Value::as_str)
        .filter(|s| token(s, 200))
        .unwrap_or(s(request, "claude_session_id"));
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
pub fn invoke(config: &Record, request: &Record, key: &str) -> Value {
    let fallback = || failed(s(request, "claude_session_id"), "Claude could not run or returned invalid JSON.");
    let run = || -> Result<Value> {
        let mut cmd = command(config, s(config, "claude_path"), false)?;
        no_window(&mut cmd);
        cmd.args(args(request, false))
            .current_dir(s(config, "working_directory"))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|_| ())?;
        let mut stdout = child.stdout.take().ok_or(())?;
        let mut stderr = child.stderr.take().ok_or(())?;
        let out = thread::spawn(move || {
            let mut bytes = Vec::new();
            stdout.read_to_end(&mut bytes).map(|_| bytes).map_err(|_| ())
        });
        let err = thread::spawn(move || std::io::copy(&mut stderr, &mut std::io::sink()).map(|_| ()).map_err(|_| ()));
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
                err.join().map_err(|_| ())??;
                parse_output(&String::from_utf8_lossy(&raw), code.success(), request, key)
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
    };
    run().unwrap_or_else(|_| fallback())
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
