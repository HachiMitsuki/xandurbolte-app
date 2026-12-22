//! Stage 4: the completion check command of a request. After Claude's conversation ends with a result, the
//! receiver runs the command in the working directory with the shell (PowerShell 7 on Windows, or Windows
//! PowerShell 5.1 when PowerShell 7 is not installed; /bin/sh on macOS;
//! 10 minutes at most). Exit code 0
//! passes. A failure asks the same conversation for one fix; a second failure fails the request.
//!
//! The command comes from whoever holds an API key (for example Claude Duet) and runs outside Claude's safety
//! hooks, so only checking tools are allowed, and only in the narrow form when nobody signed it (rules.rs). It is
//! split into words here and each word is passed on as it is: the shell reads no expression, variable or operator.
use crate::{codex, util::*, winapi};
use std::{
    io::Read,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub(crate) mod rules;
pub use rules::{allowed, only_looks, simple, words};

pub const TIMEOUT: Duration = Duration::from_secs(600);
/// How much of the output (its end, in characters) is kept, shown to Claude and sent to the server.
pub const TAIL: usize = 2000;

/// True when a request without a signature may bring any command of the free form (`"unsigned_check": "free"` in
/// config.json, written by `--check-mode`). Only this PC can say so, never the server.
pub fn free_for_unsigned(config: &Record) -> bool {
    s(config, "unsigned_check") == "free"
}
/// Why the check command of a request does not run, or None. `free`: signed, or `free_for_unsigned`.
pub fn refusal(config: &Record, command: &str, free: bool) -> Option<&'static str> {
    if !allowed(command) {
        Some("確かめコマンドが受け取り役の決まりに合わないので、動かしていません。")
    } else if free {
        None
    } else if !simple(command) {
        Some(UNSIGNED)
    } else if codex::is_codex(config) && s(config, "codex_sandbox") != "off" && !only_looks(command) {
        // Codex is closed in and the check is not: a test that Codex wrote would run outside with everything this
        // user may do, so an unsigned request could leave the sandbox with `npm test`.
        Some(CLOSED_IN)
    } else {
        None
    }
}
const UNSIGNED: &str = "署名の無い依頼なので、この確かめコマンドは動かしませんでした。署名が無いときに使えるのは、npm test・npm run（名前に test・check・build などが入る物）・cargo test・pytest・node --test・git diff・Test-Path などを、作業フォルダの中の物に、決まった指定だけで使う形です（unittest は tests/test_a.py のようにファイルで書く）。自由に書くには、Yuirelay の設定で「依頼に署名を求める」を入れて署名するか、このパソコンで受け取り役に --check-mode free を打ってください。";
const CLOSED_IN: &str = "署名の無い依頼なので、この確かめコマンドは動かしませんでした。このパソコンの Codex は囲いの中で動きますが、確かめは囲いの外で動くので、署名が無いときは、ファイルがあるかの確かめ（Test-Path）だけを使えます。npm test などを使うには、Yuirelay の設定で「依頼に署名を求める」を入れて署名するか、このパソコンで受け取り役に --check-mode free を打ってください。";
/// The PowerShell script around the words of an allowed command. Test-Path prints True/False and exits 0 either way,
/// so its answer becomes the exit code. Anything else fails on a non-zero native exit code or a failed cmdlet.
#[cfg(windows)]
pub fn script(words: &[String]) -> String {
    let command = rules::line(words);
    let head = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n$global:LASTEXITCODE = 0\n";
    if command.starts_with("test-path") {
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
fn shell(config: &Record, words: &[String]) -> Option<Command> {
    let mut cmd = Command::new(crate::claude::pwsh(config).or_else(windows_powershell)?);
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &script(words)]);
    Some(cmd)
}
/// macOS: /bin/sh -c with the quoted words (a `*` is not filled in, as on Windows; node --test reads it itself, pytest does not).
/// Not a login shell, so no personal shell settings are read and the run behaves the same on every Mac.
#[cfg(target_os = "macos")]
fn shell(_config: &Record, words: &[String]) -> Option<Command> {
    let sh = std::path::Path::new("/bin/sh");
    if !sh.is_file() {
        return None;
    }
    let mut cmd = Command::new(sh);
    cmd.args(["-c", &rules::sh_line(words)]);
    Some(cmd)
}
/// Runs the command (after checking the rules again) and returns whether it passed and the end of its output.
pub fn run(config: &Record, command: &str, free: bool, key: &str) -> Outcome {
    if let Some(why) = refusal(config, command, free) {
        return not_run(why);
    }
    let Some(mut cmd) = words(command).and_then(|words| shell(config, &words)) else {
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
