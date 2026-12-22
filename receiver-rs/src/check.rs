//! Stage 4: the completion check command of a request. After Claude's conversation ends with a result, the
//! receiver runs the command in the working directory with the shell (PowerShell 7 on Windows, or Windows
//! PowerShell 5.1 when PowerShell 7 is not installed; /bin/sh on macOS;
//! 10 minutes at most). Exit code 0
//! passes. A failure asks the same conversation for one fix; a second failure fails the request.
//!
//! The command comes from whoever holds an API key (for example Claude Duet) and runs outside Claude's safety
//! hooks, so only checking tools are allowed: the same rules as `checkCommandProblem` in
//! src/shared/claude-requests.ts (the server checks first; this side checks again before running anything).
use crate::{util::*, winapi};
use std::{
    io::Read,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub const TIMEOUT: Duration = Duration::from_secs(600);
/// How much of the output (its end, in characters) is kept, shown to Claude and sent to the server.
pub const TAIL: usize = 2000;

fn unquote(word: &str) -> &str {
    let word = word.strip_prefix(['\'', '"']).unwrap_or(word);
    word.strip_suffix(['\'', '"']).unwrap_or(word)
}
/// True when the command follows the rules (one line, at most 500 characters, no shell operators, an
/// allowed first word and, for npm, cargo and git, an allowed subcommand).
pub fn allowed(command: &str) -> bool {
    let text = command.trim();
    let length = text.chars().count();
    if !(1..=500).contains(&length) {
        return false;
    }
    // `invisible` also refuses U+0085, U+2028 / U+2029 and the direction marks (2026-12-19): the command is shown in
    // the head of the prompt, where such a character could fake a line.
    if text.chars().any(|c| matches!(c, ';' | '|' | '&' | '`' | '$' | '(' | ')' | '<' | '>') || invisible(c)) {
        return false;
    }
    if text.matches('\'').count() % 2 != 0 || text.matches('"').count() % 2 != 0 {
        return false;
    }
    let words: Vec<String> = text.split_whitespace().map(|w| unquote(w).to_lowercase()).collect();
    let (first, rest) = (words[0].as_str(), &words[1..]);
    let has = |names: &[&str]| rest.iter().any(|w| names.contains(&w.as_str()));
    match first {
        "test-path" | "pytest" => true,
        "node" => {
            !has(&["-e", "--eval", "-p", "--print", "-r", "--require", "--import", "-i", "--interactive"])
                && rest.first().is_some_and(|w| {
                    w == "--test" || w.ends_with(".js") || w.ends_with(".mjs") || w.ends_with(".cjs")
                })
        }
        "python" | "py" => {
            if has(&["-c"]) {
                return false;
            }
            match rest.iter().position(|w| w == "-m") {
                Some(i) => rest.get(i + 1).is_some_and(|m| m == "pytest" || m == "unittest"),
                None => rest.first().is_some_and(|w| w.ends_with(".py")),
            }
        }
        "npm" => {
            !has(&[
                "install", "i", "add", "ci", "uninstall", "remove", "rm", "un", "update", "up", "publish", "unpublish", "exec",
                "x", "link", "login", "logout", "adduser", "token", "config", "set", "pkg", "deprecate", "owner", "access",
            ]) && has(&["test", "t", "run", "run-script"])
        }
        "cargo" => {
            !has(&["install", "uninstall", "publish", "login", "logout", "owner", "yank", "add", "remove", "run", "update"])
                && has(&["test", "check", "build", "clippy", "fmt"])
        }
        "git" => {
            let mut i = 0;
            let mut sub = None;
            while i < rest.len() {
                let w = rest[i].as_str();
                if w == "-c" {
                    i += 2;
                    continue;
                }
                if !w.starts_with('-') {
                    sub = Some(w);
                    break;
                }
                i += 1;
            }
            sub.is_some_and(|s| matches!(s, "diff" | "status" | "log" | "show"))
        }
        _ => false,
    }
}
/// The PowerShell script around an allowed command. Test-Path prints True/False and exits 0 either way, so its
/// answer becomes the exit code. Anything else fails on a non-zero native exit code or a failed cmdlet.
#[cfg(windows)]
pub fn script(command: &str) -> String {
    let command = command.trim();
    let head = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n$global:LASTEXITCODE = 0\n";
    let first = command.split_whitespace().next().map(|w| unquote(w).to_lowercase()).unwrap_or_default();
    if first == "test-path" {
        format!("{head}if (-not ({command})) {{ 'Test-Path: False'; exit 1 }}\n'Test-Path: True'")
    } else {
        format!("{head}{command}\n$ok = $?\nif ($LASTEXITCODE) {{ exit $LASTEXITCODE }}\nif (-not $ok) {{ exit 1 }}")
    }
}
/// Removes terminal colour codes and control characters except line breaks and tabs.
pub fn clean(text: &str) -> String {
    let mut out = String::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                while let Some(&n) = chars.peek() {
                    chars.next();
                    if ('@'..='~').contains(&n) {
                        break;
                    }
                }
            }
            continue;
        }
        if c == '\r' {
            continue;
        }
        if c.is_control() && c != '\n' && c != '\t' {
            continue;
        }
        out.push(c);
    }
    out
}
/// The last `TAIL` characters of the output.
pub fn tail(text: &str) -> String {
    let text = clean(text);
    let count = text.chars().count();
    let tail: String = text.chars().skip(count.saturating_sub(TAIL)).collect();
    tail.trim().to_owned()
}
pub struct Outcome {
    pub passed: bool,
    pub code: i32,
    pub tail: String,
}
fn not_run(why: &str) -> Outcome {
    Outcome { passed: false, code: -1, tail: why.into() }
}
#[cfg(windows)]
const SHELL_MISSING: &str = "PowerShell（PowerShell 7 も Windows PowerShell も）が見つからないので、確かめを動かせませんでした。";
#[cfg(windows)]
const SHELL_FAILED: &str = "確かめを動かせませんでした（PowerShell を起動できない）。";
#[cfg(target_os = "macos")]
const SHELL_MISSING: &str = "シェル（/bin/sh）が見つからないので、確かめを動かせませんでした。";
#[cfg(target_os = "macos")]
const SHELL_FAILED: &str = "確かめを動かせませんでした（シェルを起動できない）。";
/// Windows PowerShell 5.1, which every Windows 10 and 11 has. Used when PowerShell 7 is not installed
/// (a clean Windows has no pwsh: seen in Windows Sandbox on 2026-12-18). The wrapping script works in both.
#[cfg(windows)]
pub fn windows_powershell() -> Option<std::path::PathBuf> {
    let root = std::env::var_os("SystemRoot")?;
    let path = std::path::PathBuf::from(root).join("System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    path.is_file().then_some(path)
}
/// The program that runs the command. Windows: PowerShell 7 with a wrapping script, or Windows PowerShell 5.1
/// when PowerShell 7 is not there.
#[cfg(windows)]
fn shell(config: &Record, command: &str) -> Option<Command> {
    let mut cmd = Command::new(crate::claude::pwsh(config).or_else(windows_powershell)?);
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &script(command)]);
    Some(cmd)
}
/// macOS: /bin/sh -c with the command as it is. Not a login shell, so no personal shell settings are read and
/// the run behaves the same on every Mac. The rules in `allowed` (no operators, only checking tools) still apply.
#[cfg(target_os = "macos")]
fn shell(_config: &Record, command: &str) -> Option<Command> {
    let sh = std::path::Path::new("/bin/sh");
    if !sh.is_file() {
        return None;
    }
    let mut cmd = Command::new(sh);
    cmd.args(["-c", command.trim()]);
    Some(cmd)
}
/// Runs the command (after checking the rules again) and returns whether it passed and the end of its output.
pub fn run(config: &Record, command: &str, key: &str) -> Outcome {
    if !allowed(command) {
        return not_run("確かめコマンドが受け取り役の決まりに合わないので、動かしていません。");
    }
    let Some(mut cmd) = shell(config, command) else {
        return not_run(SHELL_MISSING);
    };
    no_window(&mut cmd);
    cmd.current_dir(s(config, "working_directory"))
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUTF8", "1")
        .env("NO_COLOR", "1")
        .env("FORCE_COLOR", "0")
        .env_remove("CLAUDE_CODE_OAUTH_TOKEN")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let Ok(mut child) = cmd.spawn() else {
        return not_run(SHELL_FAILED);
    };
    let read = |pipe: Option<Box<dyn Read + Send>>| {
        thread::spawn(move || {
            let mut bytes = Vec::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_end(&mut bytes);
            }
            bytes
        })
    };
    let out = read(child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let err = read(child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if start.elapsed() < TIMEOUT => thread::sleep(Duration::from_millis(200)),
            _ => break None,
        }
    };
    if status.is_none() {
        winapi::kill_tree(child.id());
        let _ = child.kill();
        let stopped = Instant::now();
        while matches!(child.try_wait(), Ok(None)) && stopped.elapsed() < Duration::from_secs(10) {
            thread::sleep(Duration::from_millis(100));
        }
    }
    let mut bytes = out.join().unwrap_or_default();
    bytes.extend(err.join().unwrap_or_default());
    let mut text = tail(&sanitize(&String::from_utf8_lossy(&bytes), key));
    let Some(status) = status else {
        text.push_str("\n（10 分で終わらなかったので止めました）");
        return Outcome { passed: false, code: -1, tail: text };
    };
    let code = status.code().unwrap_or(-1);
    Outcome { passed: code == 0, code, tail: text }
}
/// The message sent to the same conversation when the first check fails.
pub fn fix_prompt(command: &str, code: i32, tail: &str) -> String {
    format!(
        "[Xandurbolte の確かめ] 完成の確かめコマンド `{}` を受け取り役が動かしたところ、通りませんでした（終わりの番号 {code}）。\n出力の最後:\n```\n{}\n```\nこの確かめが通るように直してください。確かめはこのあと受け取り役がもう一度だけ動かします。終わったら、やったこと・確かめたこと・残りを最後の返事に日本語で短く書いてください。",
        command.trim(),
        if tail.is_empty() { "（出力なし）" } else { tail }
    )
}
