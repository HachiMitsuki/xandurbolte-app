//! Runs a request with Codex (`codex exec --json`) for people who have Codex but not Claude Code.
//!
//! What Codex prints (one JSON per line) and how it fails were read from a real run (codex-cli 0.153.4, Windows);
//! see receiver-rs/README.md "Codex で動かす". The prompt goes in through standard input, never as an argument,
//! and a key is only handed to the child through an environment variable.
#[cfg(windows)]
use crate::claude;
use crate::{util::*, winapi};
use serde_json::Value;
use std::{
    io::{Read, Write},
    path::Path,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

/// The environment variable that carries the AI key to Codex (the MCP setting only names it).
const KEY_ENV: &str = "XANDURBOLTE_AI_KEY";

pub fn is_codex(config: &Record) -> bool {
    s(config, "runner") == "codex"
}
/// Windows starts only an .exe or a .cmd (npm's codex.cmd); macOS runs the file as it is.
#[cfg(target_os = "macos")]
pub fn command(path: &str) -> Result<Command> {
    if Path::new(path).is_file() {
        Ok(Command::new(path))
    } else {
        Err(())
    }
}
#[cfg(windows)]
pub fn command(path: &str) -> Result<Command> {
    match claude::extension(path).as_str() {
        "exe" | "cmd" => Ok(Command::new(path)),
        _ => Err(()),
    }
}
/// A model name given by hand in config.json (`codex_model`): only a plain name is passed on.
fn model_name(t: &str) -> bool {
    (1..=64).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}
/// How Codex is closed in (2026-12-19, goal 6d2bebe2). By default `--sandbox workspace-write`: the commands Codex
/// runs may write only in the working folder (and the temp folders), and the network is off (Codex's default for
/// workspace-write). `codex exec` never asks, so an action the sandbox does not allow fails and Codex is told so.
/// Only `config.json` on this PC can change it, never the server: `"codex_sandbox": "read-only"` closes it more, and
/// `"off"` goes back to the old way (`--dangerously-bypass-approvals-and-sandbox`: no sandbox, no approvals).
/// Anything else, or nothing, is the default.
pub fn sandbox_args(config: &Record) -> Vec<String> {
    match s(config, "codex_sandbox") {
        "off" => vec!["--dangerously-bypass-approvals-and-sandbox".into()],
        "read-only" => vec!["--sandbox".into(), "read-only".into()],
        _ => vec!["--sandbox".into(), "workspace-write".into()],
    }
}
/// The request's `model` (haiku / sonnet / ...) is a Claude name and is never passed to Codex.
pub fn args(config: &Record, request: &Record, mcp_url: Option<&str>) -> Vec<String> {
    let mut args: Vec<String> = ["exec", "--json", "--skip-git-repo-check"].map(String::from).into();
    // Before `resume`: the official docs say -C and --sandbox must come before it to apply to a resumed session.
    args.extend(sandbox_args(config));
    args.push("-C".into());
    args.push(s(config, "working_directory").into());
    if model_name(s(config, "codex_model")) {
        args.extend(["-m".into(), s(config, "codex_model").into()]);
    }
    if effort(s(request, "effort")) {
        args.extend(["-c".into(), format!("model_reasoning_effort=\"{}\"", s(request, "effort"))]);
    }
    if let Some(url) = mcp_url {
        // With a sandbox, `codex exec` refuses an MCP tool that would need an approval (a tool without readOnlyHint,
        // such as add_comment: "MCP tool call requires approval, but approval policy is never", openai/codex issue
        // 24135). The door's tools act on the server, not on this PC, so they are approved, as they were without one.
        args.extend([
            "-c".into(),
            format!("mcp_servers.xandurbolte.url=\"{url}\""),
            "-c".into(),
            format!("mcp_servers.xandurbolte.bearer_token_env_var=\"{KEY_ENV}\""),
            "-c".into(),
            "mcp_servers.xandurbolte.default_tools_approval_mode=\"approve\"".into(),
        ]);
    }
    if uuid(s(request, "claude_session_id")) {
        args.extend(["resume".into(), s(request, "claude_session_id").into()]);
    }
    args.push("-".into());
    args
}

/// Codex's own words when its login does not work (seen or known forms). Only the start is read.
pub fn login_failure(text: &str) -> bool {
    let head = text.chars().take(600).collect::<String>().to_lowercase();
    [
        "not logged in",
        "codex login",
        "please log in",
        "login required",
        "token_expired",
        "refresh_token",
        "401 unauthorized",
        "\"status\":401",
        "status 401",
    ]
    .iter()
    .any(|w| head.contains(w))
}
/// Seen: `The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.` (code model_not_found).
pub fn model_unavailable(text: &str) -> bool {
    let t = text.to_lowercase();
    t.contains("model_not_found") || (t.contains("model") && t.contains("not supported"))
}
#[cfg(windows)]
pub const LOGIN_EXPIRED: &str = "このパソコンの Codex（codex コマンド）のログインが切れています。PowerShell などのターミナルで codex login をしてから、依頼をもう一度送ってください。";
#[cfg(target_os = "macos")]
pub const LOGIN_EXPIRED: &str = "このパソコンの Codex（codex コマンド）のログインが切れています。この Mac の「ターミナル」アプリで codex login をしてから、依頼をもう一度送ってください。";
pub const MODEL_UNAVAILABLE: &str = "このパソコンの Codex の設定にあるモデルが、このアカウントでは使えません。Codex の設定（ユーザーのフォルダの .codex/config.toml の model）を使えるモデルに直すか消してから、依頼をもう一度送ってください。";

fn clean(text: &str, secrets: &[&str]) -> String {
    secrets.iter().fold(text.to_owned(), |t, k| sanitize(&t, k))
}
fn explained(line: &str, raw: &str, session: &str, secrets: &[&str]) -> Value {
    let raw = limit_text(clean(raw, secrets).trim(), 2000);
    payload("failed", &format!("{line}\n\n（Codex のエラー: {raw}）"), session, Some(line))
}
/// Reads what `codex exec --json` printed. `secrets` (the PC key and the AI key) never reach the result.
pub fn parse_events(stdout: &str, stderr: &str, exit_ok: bool, request: &Record, secrets: &[&str]) -> Value {
    let (mut thread_id, mut message, mut completed, mut failure, mut error_event) =
        (String::new(), None::<String>, false, None::<String>, None::<String>);
    let mut any = false;
    for line in stdout.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line.trim().trim_start_matches('\u{feff}')) else {
            continue;
        };
        if !v.is_object() {
            continue;
        }
        any = true;
        let text = |p: &Value| p.as_str().map(str::to_owned);
        match v["type"].as_str().unwrap_or("") {
            "thread.started" => thread_id = text(&v["thread_id"]).unwrap_or(thread_id),
            // item.type == "error" is only a warning: it is not read as a failure.
            "item.completed" if v["item"]["type"] == "agent_message" => {
                message = text(&v["item"]["text"]).or(message);
            }
            "turn.completed" => completed = true,
            "turn.failed" => failure = text(&v["error"]["message"]).or(Some(String::new())),
            "error" => error_event = text(&v["message"]).or(error_event),
            _ => {}
        }
    }
    let session = if uuid(&thread_id) { thread_id.as_str() } else { s(request, "claude_session_id") };
    if !any {
        return if login_failure(stderr) {
            explained(LOGIN_EXPIRED, stderr, session, secrets)
        } else {
            failed(session, "Codex could not run or returned no events.")
        };
    }
    if completed && failure.is_none() && exit_ok {
        // The server takes "done" / "waiting" only with a conversation ID (a UUID), as Claude's side does.
        if session.is_empty() {
            return failed("", "Codex returned no thread ID.");
        }
        let text = message.unwrap_or_default();
        let status = if waiting(&text) { "waiting" } else { "done" };
        return payload(status, &limit_text(&clean(&text, secrets), 20000), session, None);
    }
    let why = failure
        .filter(|f| !f.is_empty())
        .or(error_event)
        .unwrap_or_else(|| limit_text(stderr.trim(), 2000));
    if login_failure(&why) {
        return explained(LOGIN_EXPIRED, &why, session, secrets);
    }
    if model_unavailable(&why) {
        return explained(MODEL_UNAVAILABLE, &why, session, secrets);
    }
    let shown = message.unwrap_or(why);
    payload("failed", &limit_text(&clean(&shown, secrets), 20000), session, Some("Codex reported an execution error."))
}

pub fn invoke(config: &Record, dir: &Path, request: &Record, key: &str) -> Value {
    let session = s(request, "claude_session_id");
    // A reply to an ID that is not a UUID is not started as a new thread (it would lose the conversation).
    if !session_ok(session) {
        return failed("", BAD_SESSION);
    }
    let fallback = || failed(session, "Codex could not run or returned no events.");
    let run = || -> Result<Value> {
        // The AI key is saved by --setup only when Codex has no xandurbolte door of its own.
        let ai_key = winapi::read_protected(&dir.join("ai-key.dpapi")).ok().filter(|k| !k.0.is_empty());
        let url = format!("{}/mcp", s(config, "url").trim_end_matches('/'));
        let mut cmd = command(s(config, "codex_path"))?;
        no_window(&mut cmd);
        cmd.args(args(config, request, ai_key.as_ref().map(|_| url.as_str())))
            .current_dir(s(config, "working_directory"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(k) = &ai_key {
            cmd.env(KEY_ENV, &k.0);
        }
        let mut child = cmd.spawn().map_err(|_| ())?;
        let mut stdin = child.stdin.take().ok_or(())?;
        let mut stdout = child.stdout.take().ok_or(())?;
        let mut stderr = child.stderr.take().ok_or(())?;
        let prompt = s(request, "prompt").to_owned();
        thread::spawn(move || {
            let _ = stdin.write_all(prompt.as_bytes());
        });
        let out = thread::spawn(move || {
            let mut bytes = Vec::new();
            stdout.read_to_end(&mut bytes).map(|_| bytes).map_err(|_| ())
        });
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
                let secrets: Vec<&str> = [Some(key), ai_key.as_ref().map(|k| k.0.as_str())].into_iter().flatten().collect();
                Ok(parse_events(&String::from_utf8_lossy(&raw), &String::from_utf8_lossy(&head), code.success(), request, &secrets))
            }
            Err(timeout) => {
                winapi::kill_tree(child.id());
                let _ = child.kill();
                let stopped = Instant::now();
                while matches!(child.try_wait(), Ok(None)) && stopped.elapsed() < Duration::from_secs(10) {
                    thread::sleep(Duration::from_millis(100));
                }
                if timeout {
                    Ok(failed(session, "Codex timed out after 60 minutes."))
                } else {
                    Err(())
                }
            }
        }
    };
    run().unwrap_or_else(|_| fallback())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ID: &str = "01a284c0-9ef6-71a2-a6a6-b936489d6171";
    fn rec(v: Value) -> Record {
        record(v).unwrap()
    }
    fn config() -> Record {
        rec(json!({"working_directory": "C:\\work", "runner": "codex"}))
    }
    fn s_(v: &[String]) -> Vec<&str> {
        v.iter().map(String::as_str).collect()
    }
    const BASE: [&str; 7] = ["exec", "--json", "--skip-git-repo-check", "--sandbox", "workspace-write", "-C", "C:\\work"];

    #[test]
    fn sandbox_is_on_by_default_and_only_config_json_changes_it() {
        let a = args(&config(), &rec(json!({})), None);
        assert_eq!(s_(&a)[3..5], ["--sandbox", "workspace-write"]);
        assert!(!a.iter().any(|x| x.contains("dangerously")), "{a:?}");
        let mut c = config();
        for (value, want) in [
            ("read-only", vec!["--sandbox", "read-only"]),
            ("off", vec!["--dangerously-bypass-approvals-and-sandbox"]),
            ("workspace-write", vec!["--sandbox", "workspace-write"]),
            ("danger-full-access", vec!["--sandbox", "workspace-write"]),
            ("OFF", vec!["--sandbox", "workspace-write"]),
            ("", vec!["--sandbox", "workspace-write"]),
        ] {
            put(&mut c, "codex_sandbox", value);
            let a = args(&c, &rec(json!({})), None);
            assert_eq!(s_(&a)[3..3 + want.len()], want[..], "{value}");
            assert_eq!(s_(&a)[3 + want.len()..5 + want.len()], ["-C", "C:\\work"], "{value}");
        }
        // The request (from the server) cannot open it: only config.json is read.
        let a = args(&config(), &rec(json!({"codex_sandbox": "off", "sandbox": "off"})), None);
        assert_eq!(s_(&a)[3..5], ["--sandbox", "workspace-write"]);
        // A resumed thread gets the same sandbox, written before `resume`.
        let a = args(&config(), &rec(json!({"claude_session_id": ID})), None);
        let resume = a.iter().position(|x| x == "resume").unwrap();
        assert!(a.iter().position(|x| x == "--sandbox").unwrap() < resume);
    }
    #[test]
    fn a_reply_to_an_id_that_is_not_a_uuid_fails_before_codex_starts() {
        for bad in ["abc", "--dangerously-bypass-approvals-and-sandbox", "01a284c0-9ef6-71a2-a6a6-b936489d617", "-c"] {
            let v = invoke(&config(), Path::new("."), &rec(json!({"claude_session_id": bad, "prompt": "x"})), "xbm_none");
            assert_eq!((v["status"].as_str(), v["error"].as_str()), (Some("failed"), Some(BAD_SESSION)), "{bad}");
            assert!(v["claude_session_id"].is_null(), "{bad}");
        }
        // a thread ID that is not a UUID is not reported as the conversation: a reply keeps the one it resumed
        let out = ok_events("OK").replace(ID, "--not-a-uuid");
        let v = parse_events(&out, "", true, &rec(json!({"claude_session_id": ID})), &[]);
        assert_eq!((v["status"].as_str(), v["claude_session_id"].as_str()), (Some("done"), Some(ID)));
        // and a new run without a usable thread ID fails (the server takes done / waiting only with an ID)
        for out in [ok_events("OK").replace(ID, "--not-a-uuid"), ok_events("質問\n【返事待ち】").replace(ID, "")] {
            let v = parse_events(&out, "", true, &rec(json!({})), &[]);
            assert_eq!((v["status"].as_str(), v["error"].as_str()), (Some("failed"), Some("Codex returned no thread ID.")));
            assert!(v["claude_session_id"].is_null());
        }
    }

    #[test]
    fn args_for_a_new_request_and_a_resume() {
        let a = args(&config(), &rec(json!({"prompt": "x", "model": "opus"})), None);
        let mut want = BASE.to_vec();
        want.push("-");
        assert_eq!(s_(&a), want, "the Claude model name is not passed");
        let a = args(&config(), &rec(json!({"claude_session_id": ID, "effort": "high"})), None);
        let mut want = BASE.to_vec();
        want.extend(["-c", "model_reasoning_effort=\"high\"", "resume", ID, "-"]);
        assert_eq!(s_(&a), want);
        // a session id that is not a UUID is not resumed
        let a = args(&config(), &rec(json!({"claude_session_id": "abc"})), None);
        assert!(!a.contains(&"resume".to_owned()));
    }
    #[test]
    fn args_effort_mcp_and_model() {
        assert!(!args(&config(), &rec(json!({"effort": "max"})), None).iter().any(|a| a.contains("effort")));
        let a = args(&config(), &rec(json!({})), Some("https://x.example/mcp"));
        let joined = a.join(" ");
        assert!(joined.contains("-c mcp_servers.xandurbolte.url=\"https://x.example/mcp\""));
        assert!(joined.contains("-c mcp_servers.xandurbolte.bearer_token_env_var=\"XANDURBOLTE_AI_KEY\""));
        // the door's tools are approved (with a sandbox, exec refuses a tool that needs an approval)
        assert!(joined.contains("-c mcp_servers.xandurbolte.default_tools_approval_mode=\"approve\""));
        assert!(!joined.contains("xbk_"));
        // without the door of the receiver, nothing about xandurbolte is passed (Codex's own door is left as it is)
        assert!(!args(&config(), &rec(json!({})), None).join(" ").contains("mcp_servers"));
        let mut c = config();
        put(&mut c, "codex_model", "gpt-6-astra");
        let a = args(&c, &rec(json!({})), None);
        assert_eq!(s_(&a)[7..9], ["-m", "gpt-6-astra"]);
        for bad in ["bad model", "a;b", "", "x\"y"] {
            put(&mut c, "codex_model", bad);
            assert!(!args(&c, &rec(json!({})), None).contains(&"-m".to_owned()), "{bad}");
        }
    }
    fn ok_events(text: &str) -> String {
        format!(
            "{}\n{}\n{}\n{}\n",
            json!({"type":"thread.started","thread_id":ID}),
            json!({"type":"turn.started"}),
            json!({"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":text}}),
            json!({"type":"turn.completed","usage":{}}),
        )
    }
    #[test]
    fn success_done_and_waiting() {
        let v = parse_events(&ok_events("OK"), "", true, &rec(json!({})), &[]);
        assert_eq!((v["status"].as_str(), v["result"].as_str(), v["claude_session_id"].as_str()), (Some("done"), Some("OK"), Some(ID)));
        assert!(v["error"].is_null());
        let v = parse_events(&ok_events("質問です\n【返事待ち】"), "", true, &rec(json!({})), &[]);
        assert_eq!(v["status"], "waiting");
    }
    #[test]
    fn a_warning_item_is_not_a_failure() {
        let out = format!(
            "{}{}\n",
            ok_events("OK").replace(
                "{\"type\":\"turn.started\"}",
                &json!({"type":"item.completed","item":{"id":"item_9","type":"error","message":"Model metadata for `x` not found."}}).to_string()
            ),
            "not json at all"
        );
        assert_eq!(parse_events(&out, "", true, &rec(json!({})), &[])["status"], "done");
    }
    #[test]
    fn model_not_available_uses_the_real_lines() {
        let msg = "{\"type\":\"error\",\"status\":400,\"error\":{\"type\":\"invalid_request_error\",\"message\":\"The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.\",\"code\":\"model_not_found\"}}";
        let out = [
            json!({"type":"thread.started","thread_id":"01a284c0-4dcb-7f70-82b0-bc185789c3c7"}).to_string(),
            json!({"type":"item.completed","item":{"id":"item_0","type":"error","message":"Model metadata for `gpt-6.3-astra` not found. Defaulting to fallback metadata; ..."}}).to_string(),
            json!({"type":"turn.started"}).to_string(),
            json!({"type":"error","message":msg}).to_string(),
            json!({"type":"turn.failed","error":{"message":msg}}).to_string(),
        ]
        .join("\n");
        let v = parse_events(&out, "", false, &rec(json!({})), &[]);
        assert_eq!((v["status"].as_str(), v["error"].as_str()), (Some("failed"), Some(MODEL_UNAVAILABLE)));
        assert!(v["result"].as_str().unwrap().starts_with(MODEL_UNAVAILABLE));
        assert!(v["result"].as_str().unwrap().contains("Codex のエラー"));
    }
    #[test]
    fn login_failure_and_no_events() {
        let out = json!({"type":"turn.failed","error":{"message":"unexpected status 401 Unauthorized: token_expired"}}).to_string();
        let v = parse_events(&out, "", false, &rec(json!({})), &[]);
        assert_eq!(v["error"].as_str(), Some(LOGIN_EXPIRED));
        let v = parse_events("", "Not logged in. Run codex login", false, &rec(json!({})), &[]);
        assert_eq!(v["error"].as_str(), Some(LOGIN_EXPIRED));
        let v = parse_events("", "boom", false, &rec(json!({"claude_session_id": ID})), &[]);
        assert_eq!(v["error"].as_str(), Some("Codex could not run or returned no events."));
        assert_eq!(v["claude_session_id"].as_str(), Some(ID));
        assert!(login_failure("Please log in") && !login_failure("all fine") && !login_failure(&format!("{}codex login", "a".repeat(700))));
        assert!(model_unavailable("The model is not supported") && model_unavailable("MODEL_NOT_FOUND") && !model_unavailable("boom"));
    }
    #[test]
    fn other_failure_keeps_the_last_message_and_hides_keys() {
        let out = [
            json!({"type":"thread.started","thread_id":ID}).to_string(),
            json!({"type":"item.completed","item":{"type":"agent_message","text":"途中 xbm_SECRET と xbk_OTHER"}}).to_string(),
            json!({"type":"turn.failed","error":{"message":"something broke xbm_SECRET"}}).to_string(),
        ]
        .join("\n");
        let v = parse_events(&out, "", false, &rec(json!({})), &["xbm_SECRET", "xbk_OTHER"]);
        assert_eq!(v["error"].as_str(), Some("Codex reported an execution error."));
        let result = v["result"].as_str().unwrap();
        assert!(result.contains("途中") && !result.contains("SECRET") && !result.contains("OTHER"), "{result}");
        let v = parse_events(&ok_events("key xbm_SECRET"), "", true, &rec(json!({})), &["xbm_SECRET"]);
        assert_eq!(v["result"].as_str(), Some("key [redacted]"));
        // turn.completed with exit code 1 is not a success
        assert_eq!(parse_events(&ok_events("OK"), "", false, &rec(json!({})), &[])["status"], "failed");
    }
    #[test]
    fn is_codex_reads_the_runner() {
        assert!(is_codex(&config()));
        assert!(!is_codex(&rec(json!({"runner": "claude"}))) && !is_codex(&rec(json!({}))));
    }

    /// Runs the real Codex of this computer once. Not run by default (`cargo test real_codex_probe -- --ignored`).
    #[test]
    #[ignore]
    fn real_codex_probe() {
        let tmp = std::env::temp_dir().join("xb-codex-probe");
        std::fs::create_dir_all(&tmp).unwrap();
        let path = std::env::var_os("PATH")
            .and_then(|p| {
                std::env::split_paths(&p).flat_map(|d| [d.join("codex.exe"), d.join("codex.cmd")]).find(|f| f.is_file())
            })
            .expect("codex is not on PATH");
        let config = rec(json!({
            "url": "https://x.example", "working_directory": tmp.display().to_string(),
            "runner": "codex", "codex_path": path.display().to_string(), "codex_model": "gpt-6-astra"
        }));
        let request = rec(json!({"id": "t", "prompt": "Reply with only the word OK."}));
        let v = invoke(&config, &tmp, &request, "xbm_none");
        assert_eq!(v["status"], "done", "{v}");
    }
    /// Runs the real Codex once with the AI door handed over the way the receiver does (-c and an environment
    /// variable, through codex.cmd when that is what is on PATH) and a `"`-quoted effort. Needs XB_PROBE_URL (the
    /// server origin) and XB_PROBE_AI_KEY (an AI key; never printed). Not run by default:
    /// `cargo test real_codex_door_probe -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn real_codex_door_probe() {
        let (Ok(url), Ok(key)) = (std::env::var("XB_PROBE_URL"), std::env::var("XB_PROBE_AI_KEY")) else {
            panic!("set XB_PROBE_URL and XB_PROBE_AI_KEY");
        };
        let tmp = std::env::temp_dir().join("xb-codex-door-probe");
        std::fs::create_dir_all(&tmp).unwrap();
        winapi::write_protected(&tmp.join("ai-key.dpapi"), &key).unwrap();
        let path = std::env::var_os("PATH")
            .and_then(|p| {
                std::env::split_paths(&p).flat_map(|d| [d.join("codex.exe"), d.join("codex.cmd")]).find(|f| f.is_file())
            })
            .expect("codex is not on PATH");
        let config = rec(json!({
            "url": url, "working_directory": tmp.display().to_string(),
            "runner": "codex", "codex_path": path.display().to_string(), "codex_model": "gpt-6-astra"
        }));
        // XB_PROBE_PROMPT (optional) asks for something else, such as one write; then only "done" is checked.
        let custom = std::env::var("XB_PROBE_PROMPT").ok();
        let prompt = custom.clone().unwrap_or_else(|| "Call the MCP tool list_machines of the server named xandurbolte exactly once. Reply with only the number of machines it returned (digits only). If you could not call it, reply with only NOTOOL followed by the reason in one line.".into());
        let request = rec(json!({"id": "t", "effort": "low", "prompt": prompt}));
        let v = invoke(&config, &tmp, &request, "xbm_none");
        let _ = std::fs::remove_file(tmp.join("ai-key.dpapi"));
        let shown = v.to_string();
        assert!(!shown.contains(&key), "the AI key leaked into the result");
        println!("{shown}");
        assert_eq!(v["status"], "done", "{shown}");
        let result = v["result"].as_str().unwrap_or("").trim();
        if custom.is_none() {
            assert!(!result.is_empty() && result.chars().all(|c| c.is_ascii_digit()), "{shown}");
        } else {
            assert!(!result.contains("NOTOOL"), "{shown}");
        }
    }
}
