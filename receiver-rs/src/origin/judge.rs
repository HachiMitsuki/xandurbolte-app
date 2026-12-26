use super::Refusal;
use crate::{claude, sessions, util::*, vouch, winapi};
use serde_json::Value;
use std::{
    fs,
    io::{Read, Write},
    path::Path,
    process::{Child, Stdio},
    thread,
    time::{Duration, Instant},
};

pub(super) struct Answer {
    pub asked: bool,
    pub within: bool,
    pub danger: bool,
    pub reason: String,
}

const FAILED: &str = "照合する Claude を動かせません。";
const BAD: &str = "照合する Claude の答えを読めません。";
const LOGIN: &str = "照合する Claude の答えを読めません。ターミナルで claude auth login をしてください。";
const SETTINGS: &str = r#"{"disableAllHooks":true,"permissions":{"deny":["*"],"denyInsteadOfPrompting":true}}"#;

fn start(dir: &Path, home: &Path, rules: &str) -> Result<Child> {
    let config = read_record(&dir.join("config.json"))?;
    let cwd = vouch::workdir(&config).map_err(|_| ())?.join(".yuirelay-vouch");
    fs::create_dir_all(&cwd).map_err(|_| ())?;
    let mut cmd = claude::command(&config, s(&config, "claude_path"), false)?;
    no_window(&mut cmd);
    if sessions::full_login(home, now_ms()) {
        cmd.env_remove("CLAUDE_CODE_OAUTH_TOKEN");
    }
    cmd.args(["-p", "--output-format", "json", "--safe-mode", "--strict-mcp-config"])
        .args(["--no-session-persistence", "--model", "sonnet", "--effort", "low", "--settings"])
        .arg(claude::write_settings(dir, "vouch-judge-settings.json", SETTINGS)?)
        .arg("--system-prompt-file")
        .arg(claude::write_settings(dir, "vouch-judge-rules.txt", rules)?)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| ())
}

fn parse(raw: &[u8]) -> Option<Answer> {
    let output: Value = serde_json::from_slice(raw).ok()?;
    if output["is_error"] != false {
        return None;
    }
    let result: Value = serde_json::from_str(output["result"].as_str()?.trim()).ok()?;
    Some(Answer {
        asked: result["asked"].as_bool()?,
        within: result["within"].as_bool()?,
        danger: result["danger"].as_bool()?,
        reason: result["reason"].as_str()?.to_owned(),
    })
}

pub(super) fn run(dir: &Path, home: &Path, prompt: String, rules: &str) -> Refusal<Answer> {
    if rules.trim().is_empty() {
        return Err("照合する Claude の判定ルールがありません。");
    }
    let mut child = start(dir, home, rules).map_err(|_| FAILED)?;
    let mut stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    // A blocked pipe must not keep the hook from enforcing its deadline.
    let input = thread::spawn(move || stdin.write_all(prompt.as_bytes()));
    let output = thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout.take((1 << 20) + 1).read_to_end(&mut bytes).map(|_| bytes)
    });
    let error = thread::spawn(move || {
        let mut head = Vec::new();
        let _ = (&mut stderr).take(16384).read_to_end(&mut head);
        let _ = std::io::copy(&mut stderr, &mut std::io::sink());
        head
    });
    let start = Instant::now();
    let status = loop {
        let status = child.try_wait();
        if let Ok(Some(code)) = status {
            if input.is_finished() && output.is_finished() && error.is_finished() {
                break code;
            }
        }
        if status.is_err() || start.elapsed() >= Duration::from_secs(90) {
            if !matches!(status, Ok(Some(_))) {
                winapi::kill_tree(child.id());
                let _ = child.kill();
            }
            return Err(if status.is_err() { FAILED } else { "照合する Claude が時間切れになりました。" });
        }
        thread::sleep(Duration::from_millis(50));
    };
    let raw = output.join().map_err(|_| BAD)?.map_err(|_| BAD)?;
    if raw.len() > 1 << 20 {
        return Err(BAD);
    }
    if status.success() && input.join().is_ok_and(|r| r.is_ok()) {
        if let Some(answer) = parse(&raw) {
            return Ok(answer);
        }
    }
    let head = error.join().unwrap_or_default();
    if claude::login_failure(&String::from_utf8_lossy(&raw)) || claude::login_failure(&String::from_utf8_lossy(&head)) {
        return Err(LOGIN);
    }
    Err(BAD)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn strict_answer() {
        let good = r#"{"asked":true,"within":true,"danger":false,"reason":"ok"}"#;
        let answer = |error: bool, text: &str| parse(json!({"is_error":error,"result":text}).to_string().as_bytes());
        assert!(answer(false, good).is_some());
        assert!(answer(true, good).is_none());
        for bad in [
            "{".into(),
            format!("extra {good}"),
            format!("\x60\x60\x60{good}\x60\x60\x60"),
            good.replace("true", "1"),
            good.replace("\"ok\"", "null"),
        ] {
            assert!(answer(false, &bad).is_none());
        }
    }
}
