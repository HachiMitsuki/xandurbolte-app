use super::*;
use serde_json::{json, Value};
use std::{fs, time::Instant};

const SESSION: &str = "01234567-89ab-cdef-0123-456789abcdef";
struct Temp {
    path: PathBuf,
    root: PathBuf,
}
impl Temp {
    fn new() -> Self {
        let root = env::current_dir().unwrap().join("target");
        fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let path = root.join(format!("receiver-test-{}", winapi::unique().unwrap()));
        fs::create_dir(&path).unwrap();
        Self { path, root }
    }
    fn join(&self, p: &str) -> PathBuf {
        self.path.join(p)
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        if let Ok(path) = self.path.canonicalize() {
            if path.parent() == Some(self.root.as_path())
                && path.file_name().unwrap_or_default().to_string_lossy().starts_with("receiver-test-")
            {
                let _ = fs::remove_dir_all(path);
            }
        }
    }
}
fn rec(v: Value) -> Record {
    record(v).unwrap()
}

/// Manual interop check with PowerShell (not run by default): writes a DPAPI file the way the receiver does,
/// to the path in XB_INTEROP_OUT, and reads back the file in XB_INTEROP_IN (written by PowerShell's
/// ConvertFrom-SecureString) expecting the text in XB_INTEROP_EXPECT.
/// Run: cargo test --offline interop_with_powershell -- --ignored
#[test]
#[ignore]
fn interop_with_powershell() {
    let text = "Xandurbolte interop \u{3042}\u{1F600} test";
    if let Ok(out) = env::var("XB_INTEROP_OUT") {
        winapi::write_protected(Path::new(&out), text).unwrap();
    }
    if let (Ok(input), Ok(expect)) = (env::var("XB_INTEROP_IN"), env::var("XB_INTEROP_EXPECT")) {
        let secret = winapi::read_protected(Path::new(&input)).unwrap();
        assert_eq!(secret.0.as_str(), expect);
    }
}
fn request() -> Record {
    rec(json!({"id":"req-1","prompt":"test only","model":"sonnet","claude_session_id":SESSION,"goal":{"title":"test"}}))
}
fn run_record() -> Record {
    runs::base(&request(), "desktop", 100000, vec![])
}
fn entry(status: &str) -> Record {
    rec(json!({"sessionId":SESSION,"pid":123,"status":status,"cwd":"D:\\work\\","startedAt":100000}))
}
fn poll(run: &mut Record, status: Option<&str>, now: i64, limit: f64) -> runs::Poll {
    let entries: Vec<_> = status.map(entry).into_iter().collect();
    runs::update(run, &entries, &[], "d:\\WORK", limit, now)
}

#[test]
fn validators_and_scalar_limits() {
    assert!(uuid(SESSION));
    for bad in ["", "../file", "01234567-89ab-cdef-0123-456789abcdeg", &format!("{SESSION}\n")] {
        assert!(!uuid(bad));
    }
    for valid in ["a", "A_9-", &"a".repeat(80)] {
        assert!(inapp_id(valid));
    }
    for bad in ["", "x/y", "x.y", "x\n", &"a".repeat(81)] {
        assert!(!inapp_id(bad));
    }
    assert!(task_id("xandurbolte-a"));
    assert!(task_id(&format!("xandurbolte-{}", "a".repeat(52))));
    for bad in [
        "xandurbolte-",
        "xandurbolte-A",
        "xandurbolte--a",
        "xandurbolte-a\n",
        &format!("xandurbolte-{}", "a".repeat(53)),
    ] {
        assert!(!task_id(bad));
    }
    assert!(app_session(&format!("local_{SESSION}")));
    assert!(app_session(&format!("local_{}", "-".repeat(36))));
    assert!(!app_session(&format!("LOCAL_{SESSION}")));
    assert!(!app_session(&format!("local_{SESSION}\n")));
    let key = format!("xbm_{}", "a".repeat(43));
    assert!(machine_key(&key));
    assert!(!machine_key(&(key + "\n")));
    assert!(!machine_key(&format!("xbm_{}", "a".repeat(42))));
    assert!(token(&"a".repeat(200), 200));
    assert!(!token(&"a".repeat(201), 200));
    assert!(!token("a\n", 200));
    assert!(model("fable"));
    assert!(!model("Sonnet"));
    // haiku goes to Claude Code, but not to the in-app path (no scheduled task for it).
    assert!(!model("haiku"));
    for m in ["haiku", "sonnet", "opus", "fable"] {
        assert!(cli_model(m));
    }
    assert!(!cli_model("Haiku") && !cli_model("") && !cli_model("opus[1m]"));
    for e in ["low", "medium", "high", "xhigh"] {
        assert!(effort(e));
    }
    assert!(!effort("max") && !effort("XHIGH") && !effort("") && !effort("high "));
    assert_eq!(limit_text("a😀𠮷z", 3), "a😀𠮷");
    assert_eq!(limit_text("😀", 0), "");
}
#[test]
fn title_removes_unicode_categories() {
    assert_eq!(clean_title(" \0A\n\u{ad}\u{200d}\u{2028}\u{2029}\u{e0001}\u{e0061}\u{13430}😀 B\t "), "A😀 B");
    assert_eq!(clean_title(&"😀".repeat(81)).chars().count(), 80);
    assert_eq!(clean_title("e\u{301}"), "e\u{301}");
    let mut r = request();
    r.insert("goal".into(), json!({"title":"\n\u{feff}"}));
    assert_eq!(remote_name(&r), "【Xandurbolte】Claude req-1");
}
#[test]
fn time_roundtrip_and_o_shape() {
    assert_eq!(format_ticks(0), "1970-01-01T00:00:00.0000000Z");
    assert_eq!(format_ticks(-1), "1969-12-31T23:59:59.9999999Z");
    let t = "2026-12-11T06:21:04.1234567Z";
    assert_eq!(format_ticks(parse_time(t).unwrap() * 10000 + 4567), t);
    assert_eq!(parse_time("2026-12-11T15:21:04.123+09:00"), parse_time(t));
    assert_eq!(parse_time("2024-02-29T00:00:00Z"), Some(1709164800000));
    for bad in ["bad", "2025-02-29T00:00:00Z", "2026-01-01T24:00:00Z", "2026-01-01T00:00:00.Z"] {
        assert_eq!(parse_time(bad), None);
    }
    let now = utc_now();
    assert_eq!(now.len(), 28);
    assert_eq!(&now[19..20], ".");
    assert!(now[20..27].bytes().all(|b| b.is_ascii_digit()));
    assert!(now.ends_with('Z'));
}
#[test]
fn url_validation_matches_reference_cases() {
    for valid in [
        "https://example.com",
        "HTTPS://Example.com/",
        "https://example.com:8443/",
        "https://example.com/a/../",
        "http://localhost:8080",
        "http://127.0.0.2",
        "http://127.1",
        "http://2130706433",
        "http://[::1]:8000",
        "http://[::ffff:127.0.0.1]",
        "http://[::127.0.0.1]",
        "https://example.com//../",
        "http://loopback",
        "https://example.com:0/",
    ] {
        assert!(http::Origin::parse(valid).is_ok(), "{valid}");
    }
    for invalid in [
        "",
        "/relative",
        "ftp://localhost",
        "http://example.com",
        "http://localhost.evil",
        "http://localhost.",
        "https://user:pass@example.com",
        "https://example.com?q=1",
        "https://example.com?",
        "https://example.com#",
        "https://example.com/api",
        "https://example.com//",
        "https://example.com/%2e",
        "https://example.com:65536",
        "https://example.com:abc",
        "https://",
        "https://[invalid]",
        "https://a b",
        "https://a..b",
        "https://!foo",
        "http://[::ffff:127.0.0.2]",
    ] {
        assert!(http::Origin::parse(invalid).is_err(), "{invalid}");
    }
    let o = http::Origin::parse("http://127.1:82").unwrap();
    assert_eq!((o.host.as_str(), o.port, o.secure), ("127.0.0.1", 82, false));
    assert_eq!(escape("a/b ?日本"), "a%2Fb%20%3F%E6%97%A5%E6%9C%AC");
}
#[test]
fn payload_waiting_errors_redaction_and_empty_session() {
    let mut req = request();
    put(&mut req, "claude_session_id", "");
    let output =
        json!({"result":"before key\u{0000}\r\n 【返事待ち】 \r\n","is_error":false,"session_id":SESSION}).to_string();
    let p = claude::parse_output(&output, true, &req, "key").unwrap();
    assert_eq!(p["status"], "waiting");
    assert_eq!(p["result"], "before [redacted]\r\n 【返事待ち】 \r\n");
    assert_eq!(p.as_object().unwrap().len(), 4);
    let p = claude::parse_output(r#"{"result":"ok","is_error":false,"session_id":""}"#, true, &req, "").unwrap();
    assert!(p["claude_session_id"].is_null());
    assert_eq!(p["error"], "Claude returned no session ID.");
    let p = claude::parse_output(&output, false, &req, "").unwrap();
    assert_eq!(p["status"], "failed");
    assert_eq!(p["error"], "Claude reported an execution error.");
    for raw in ["[]", "{}", r#"{"result":1,"is_error":false}"#, r#"{"result":"x","is_error":"false"}"#] {
        assert!(claude::parse_output(raw, true, &req, "").is_err());
    }
    let long = format!("{}\n{MARKER}", "😀".repeat(20001));
    let p =
        claude::parse_output(&json!({"result":long,"is_error":false,"session_id":SESSION}).to_string(), true, &req, "")
            .unwrap();
    assert_eq!(p["status"], "waiting");
    assert_eq!(p["result"].as_str().unwrap().chars().count(), 20000);
    assert!(normalize_payload(&json!({"status":"done","result":"","claude_session_id":"","extra":true}))
        ["claude_session_id"]
        .is_null());
    let mut run = run_record();
    put(&mut run, "last_active", "waiting");
    let p = runs::reply_payload(&run, "gone", None, "");
    assert_eq!(p["status"], "waiting");
    assert_eq!(p["result"], format!("{WAIT_NOTE}\n\n{MARKER}"));
    assert_eq!(runs::reply_payload(&run, "idle", None, "")["error"], "Claude returned no reply.");
    assert_eq!(runs::reply_payload(&run, "idle", Some("text\n【返事待ち】"), "")["status"], "waiting");
}
/// 2026-12-17 MacBook: three requests failed with only `Failed to authenticate: OAuth session expired and could not
/// be refreshed` and `Claude reported an execution error.` (the inbox shows the error first).
#[test]
fn a_dead_login_says_so_in_japanese() {
    let req = request();
    let raw = "Failed to authenticate: OAuth session expired and could not be refreshed";
    let output = json!({"type":"result","subtype":"success","is_error":true,"result":raw,"session_id":SESSION}).to_string();
    for exit_ok in [false, true] {
        let p = claude::parse_output(&output, exit_ok, &req, "").unwrap();
        assert_eq!(p["status"], "failed");
        assert_eq!(p["error"], claude::LOGIN_EXPIRED);
        let error = p["error"].as_str().unwrap();
        assert!(error.contains("ターミナル版 Claude Code") && error.contains("claude auth login"), "{error}");
        assert!(error.contains("アプリのログインとは別"), "{error}");
        let result = p["result"].as_str().unwrap();
        assert!(result.starts_with(claude::LOGIN_EXPIRED), "{result}");
        assert!(result.contains(raw), "the raw error is kept below: {result}");
        assert_eq!(p["claude_session_id"], SESSION);
    }
    // The key never reaches the result, even inside an error text.
    let leaky = json!({"result":"Not logged in · Please run /login (key)","is_error":true,"session_id":SESSION}).to_string();
    let p = claude::parse_output(&leaky, false, &req, "key").unwrap();
    assert_eq!(p["error"], claude::LOGIN_EXPIRED);
    assert!(!p["result"].as_str().unwrap().contains("key)") && p["result"].as_str().unwrap().contains("[redacted]"));
    // Other failures and normal answers are as before.
    let other = json!({"result":"API Error: 529 Overloaded","is_error":true,"session_id":SESSION}).to_string();
    assert_eq!(claude::parse_output(&other, false, &req, "").unwrap()["error"], "Claude reported an execution error.");
    let talk = json!({"result":"The docs say: please run /login when the session is gone.","is_error":false,"session_id":SESSION}).to_string();
    assert_eq!(claude::parse_output(&talk, true, &req, "").unwrap()["status"], "done");
    // A long answer that only mentions the words late is not a login failure.
    let long = format!("{}Failed to authenticate", "あ".repeat(700));
    let late = json!({"result":long,"is_error":true,"session_id":SESSION}).to_string();
    assert_eq!(claude::parse_output(&late, false, &req, "").unwrap()["error"], "Claude reported an execution error.");
}
#[test]
fn a_dead_login_printed_instead_of_json_says_so_too() {
    let req = request();
    let p = claude::not_json_login("", "Error: Not logged in · Please run /login\n", false, &req, "").unwrap();
    assert_eq!((p["status"].as_str(), p["error"].as_str()), (Some("failed"), Some(claude::LOGIN_EXPIRED)));
    assert!(p["result"].as_str().unwrap().contains("Not logged in"));
    assert!(claude::not_json_login("Failed to authenticate: OAuth session expired", "", false, &req, "").is_some());
    // Not a login failure, or the run ended with 0: the usual "could not run" stays.
    assert!(claude::not_json_login("", "TypeError: x is undefined", false, &req, "").is_none());
    assert!(claude::not_json_login("", "Not logged in", true, &req, "").is_none());
}
#[test]
fn a_remote_run_that_never_started_points_at_the_login_when_none_is_saved() {
    assert_eq!(claude::remote_start_error(false), "Claude did not start in the hidden console.");
    let line = claude::remote_start_error(true);
    assert!(line.starts_with(claude::LOGIN_EXPIRED) && line.contains("Claude did not start in the hidden console."), "{line}");
}
#[test]
fn desktop_grace_idle_confirmation_and_discovery() {
    let mut run = run_record();
    assert_eq!(poll(&mut run, Some("idle"), 130000, 0.0), runs::Poll::Pending);
    assert_eq!(l(&run, "idle_since_ms"), 0);
    assert_eq!(poll(&mut run, Some("idle"), 130001, 0.0), runs::Poll::Pending);
    assert_eq!(poll(&mut run, Some("idle"), 135000, 0.0), runs::Poll::Pending);
    assert_eq!(poll(&mut run, Some("idle"), 135001, 0.0), runs::Poll::Reply("idle".into()));
    let mut run = run_record();
    put(&mut run, "session", "");
    let entries = vec![entry("idle")];
    assert_eq!(runs::update(&mut run, &entries, &[], "d:\\work", 0.0, 102000), runs::Poll::Pending);
    assert_eq!(s(&run, "session"), SESSION);
    assert_eq!(l(&run, "watch_ms"), 102000);
    let mut new_run = run_record();
    put(&mut new_run, "session", "");
    assert_eq!(runs::find_session(&new_run, &entries, &[SESSION.into()], "d:\\work"), None);
    assert_eq!(runs::update(&mut new_run, &[], &[], "d:\\work", 0.0, 699999), runs::Poll::Pending);
    assert!(
        matches!(runs::update(&mut new_run,&[],&[],"d:\\work",0.0,700000),runs::Poll::Finish(p) if p["claude_session_id"].is_null())
    );
}
#[test]
fn desktop_waiting_busy_limit_gap_and_idle_reset() {
    let mut run = run_record();
    assert_eq!(poll(&mut run, Some("busy"), 101000, 60.0), runs::Poll::Pending);
    assert_eq!(n(&run, "busy_seconds"), 1.0);
    assert_eq!(poll(&mut run, Some("waiting"), 9000000, 60.0), runs::Poll::Pending);
    assert_eq!(n(&run, "busy_seconds"), 1.0);
    assert!(yes(&run, "seen_working"));
    assert_eq!(poll(&mut run, Some("busy"), 9100000, 60.0), runs::Poll::Pending);
    assert_eq!(n(&run, "busy_seconds"), 11.0);
    assert_eq!(poll(&mut run, Some("idle"), 9101000, 60.0), runs::Poll::Pending);
    poll(&mut run, Some("busy"), 9102000, 60.0);
    assert_eq!(l(&run, "idle_since_ms"), 0);
    put(&mut run, "busy_seconds", 59.0);
    assert!(
        matches!(poll(&mut run,Some("busy"),9103000,60.0),runs::Poll::Finish(p) if p["error"]=="Claude timed out after 1 minutes.")
    );
    assert_eq!(runs::busy_limit(&rec(json!({"busy_limit_minutes":"2"}))), 0.0);
    assert_eq!(runs::busy_limit(&rec(json!({"busy_limit_minutes":1.5}))), 90.0);
}
#[test]
fn kept_consoles_expiry_limit_and_unknown_protection() {
    let now = 100000000;
    let kept:Vec<_>=(0..8).map(|i|rec(json!({"session":SESSION,"launcher_pid":i+1,"launcher_start":"1","remote_pid":i.to_string(),"active_ms":now-1000+i}))).collect();
    let entries: Vec<_> = (0..8).map(|i| rec(json!({"pid":i,"status":if i==0 {"busy"} else {"idle"}}))).collect();
    let (left, closed) = runs::select_kept(kept.clone(), &entries, &[true; 8], now);
    assert_eq!(left.len(), 5);
    assert_eq!(closed.iter().map(|r| s(r, "remote_pid")).collect::<Vec<_>>(), vec!["1", "2", "3"]);
    assert_eq!(l(&left[0], "active_ms"), now);
    let mut kept = kept[..3].to_vec();
    put(&mut kept[0], "active_ms", now - 86400000);
    put(&mut kept[1], "active_ms", now - 86400000);
    put(&mut kept[2], "active_ms", now - 86400000);
    let (left, closed) = runs::select_kept(kept, &entries[..2], &[true; 3], now);
    assert_eq!(closed.len(), 1);
    assert_eq!(s(&closed[0], "remote_pid"), "1");
    assert_eq!(left.len(), 2);
    let (left, closed) = runs::select_kept(left, &[], &[false, true], now);
    assert_eq!(left.len(), 1);
    assert!(closed.is_empty());
}
#[test]
fn transcript_last_valid_reply_with_crlf_and_time_filter() {
    let tmp = Temp::new();
    fs::create_dir_all(tmp.join("projects/project")).unwrap();
    let path = tmp.join(&format!("projects/project/{SESSION}.jsonl"));
    let lines = [
        r#"{"type":"assistant","timestamp":"2026-12-11T00:00:00Z","message":{"content":[{"type":"text","text":"old"}]}}"#,
        r#"{"type":"assistant","timestamp":"bad","message":{"content":[{"type":"text","text":"bad"}]}}"#,
        r#"{"type":"user","timestamp":"2026-12-11T02:00:00Z","message":{"content":[{"type":"text","text":"user"}]}}"#,
        r#"{"type":"assistant","timestamp":"2026-12-11T02:00:00Z","message":{"content":[{"type":"text","text":" first "},{"type":"tool_use"},{"type":"text","text":"second "}]}}"#,
        r#"{"type":"assistant","timestamp":"2026-12-11T03:00:00Z","message":{"content":[{"type":"text","text":"  "}]}}"#,
        r#"{"type":"assistant","timestamp":"2026-12-11T04:00:00Z","broken""#,
    ];
    fs::write(&path, lines.join("\n")).unwrap();
    assert_eq!(
        sessions::read_reply(&tmp.path, SESSION, parse_time("2026-12-11T01:00:00Z").unwrap()).unwrap(),
        Some("first \r\nsecond".into())
    );
    assert_eq!(sessions::read_reply(&tmp.path, SESSION, parse_time("2026-12-12T00:00:00Z").unwrap()).unwrap(), None);
    // A line that is not valid UTF-8 (being written right now) does not make the transcript unreadable.
    let mut bytes = lines.join("\r\n").into_bytes();
    bytes.extend_from_slice(b"\r\n{\"type\":\"assistant\",\"timestamp\":\"2026-12-11T05:00:00Z\",\xff\xfe\r\n");
    bytes.extend_from_slice(
        br#"{"type":"assistant","timestamp":"2026-12-11T06:00:00Z","message":{"content":[{"type":"text","text":"after"}]}}"#,
    );
    fs::write(&path, bytes).unwrap();
    assert_eq!(
        sessions::read_reply(&tmp.path, SESSION, parse_time("2026-12-11T01:00:00Z").unwrap()).unwrap(),
        Some("after".into())
    );
}
#[test]
fn process_alive_and_stamp_follow_get_process() {
    // This process: alive, with a start stamp. A finished child whose handle is still held open
    // (by std's Child here): gone and without a stamp, like PowerShell's Get-Process -Id.
    assert!(winapi::process_alive(std::process::id()));
    assert!(winapi::process_stamp(std::process::id()).is_some());
    let mut child = std::process::Command::new("cmd.exe").args(["/c", "exit", "0"]).spawn().unwrap();
    let pid = child.id();
    child.wait().unwrap();
    assert!(!winapi::process_alive(pid));
    assert!(winapi::process_stamp(pid).is_none());
    drop(child);
}
#[test]
fn dpapi_utf16_hex_roundtrip_and_atomic_replacement() {
    let tmp = Temp::new();
    let text = "test-only 😀 日本語\0\r\n";
    let protected = winapi::protect(text).unwrap_or_else(|_| {
        panic!("DPAPI protection failed (Windows status {}).", unsafe {
            windows_sys::Win32::Foundation::GetLastError()
        })
    });
    assert!(protected.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
    assert_eq!(winapi::unprotect(&protected).unwrap().0, text);
    let path = tmp.join("dummy.dpapi");
    winapi::write_protected(&path, text).unwrap();
    winapi::write_protected(&path, "replacement").unwrap();
    assert_eq!(winapi::read_protected(&path).unwrap().0, "replacement");
    assert!(!suffix(&path, ".tmp").exists());
    assert!(winapi::unprotect("xyz").is_err());
    assert!(winapi::unprotect("00").is_err());
    let source = tmp.join("source");
    let dest = tmp.join("dest");
    fs::write(&source, "source").unwrap();
    fs::write(&dest, "dest").unwrap();
    assert!(winapi::move_file(&source, &dest, false).is_err());
    assert_eq!(fs::read_to_string(&dest).unwrap(), "dest");
    assert!(source.exists());
}
#[test]
fn inapp_take_job_reply_ack_roundtrip_no_listener() {
    let tmp = Temp::new();
    let dir = tmp.join("in-app");
    let mut out = Vec::new();
    inapp::take_job(&dir, "sonnet", "", "", &tmp.path, &mut out).unwrap();
    assert_eq!(out, b"XB-NO-JOB\r\n");
    fs::create_dir(&dir).unwrap();
    let prompt = "日本語\r\nline\n";
    winapi::write_protected(
        &dir.join("job-sonnet-job1.dpapi"),
        &json!({"id":"job1","model":"sonnet","prompt":prompt,"title":"title"}).to_string(),
    )
    .unwrap();
    out.clear();
    inapp::take_job(&dir, "sonnet", SESSION, "123", &tmp.path, &mut out).unwrap();
    assert_eq!(
        String::from_utf8(out.clone()).unwrap(),
        format!("XB-JOB id=job1 model=sonnet\r\nXB-TITLE title\r\nXB-PROMPT-BEGIN\r\n{prompt}\r\nXB-PROMPT-END\r\n")
    );
    assert!(!dir.join("job-sonnet-job1.dpapi").exists());
    assert_eq!(s(&read_record(&dir.join("taken-job1.json")).unwrap(), "session"), SESSION);
    out.clear();
    inapp::ack(&dir, "job1", "started", &mut out).unwrap();
    assert_eq!(out, b"XB-ACK id=job1 result=started\r\n");
    winapi::write_protected(&dir.join("reply-job2.dpapi"),&json!({"id":"job2","model":"fable","prompt":prompt,"claude_session_id":SESSION,"app_session":format!("local_{SESSION}")}).to_string()).unwrap();
    out.clear();
    inapp::take_reply(&dir, "job2", "123", &mut out).unwrap();
    assert!(out.starts_with(format!("XB-REPLY id=job2 session=local_{SESSION}\r\n").as_bytes()));
    assert!(dir.join("reply-job2.dpapi.taken").exists());
    out.clear();
    inapp::take_reply(&dir, "missing", "", &mut out).unwrap();
    assert_eq!(out, b"XB-NO-REPLY\r\n");
    out.clear();
    inapp::ack(&dir, "job2", "sent", &mut out).unwrap();
    assert_eq!(s(&read_record(&dir.join("ack-job2.json")).unwrap(), "result"), "sent");
    assert!(inapp::withdraw(&dir.join("job-sonnet-job1.dpapi")).unwrap().is_none());
    assert!(inapp::withdraw(&dir.join("reply-job2.dpapi.taken")).unwrap().is_some());
    inapp::remove_files(&dir, "job1");
    assert!(!dir.join("taken-job1.json").exists());
    assert!(dir.join("ack-job2.json").exists());
    assert!(!tmp.join("receiver.log").exists());
    assert!(!tmp.join("key.dpapi").exists());
    assert!(!dir.join("listener.json").exists());
}
#[test]
fn inapp_trigger_validation_and_listener_boundaries() {
    let tmp = Temp::new();
    let t = rec(json!({"id":"a","action":"run","task":"xandurbolte-sonnet","at_ms":1000}));
    assert!(inapp::valid_trigger(&t, "trigger-a.json", 301000));
    assert!(!inapp::valid_trigger(&t, "trigger-a.json", 301001));
    assert!(!inapp::valid_trigger(&t, "trigger-b.json", 1000));
    inapp::write_json(&tmp.join("listener.json"), &json!({"at_ms":1000})).unwrap();
    assert!(inapp::listener(&tmp.path, 91000));
    assert!(!inapp::listener(&tmp.path, 91001));
    inapp::write_json(&tmp.join("listener.json"), &json!({"at_ms":"1000"})).unwrap();
    assert!(!inapp::listener(&tmp.path, 1000));
}
#[test]
fn state_files_bom_numbers_unknown_fields_and_bad_archive() {
    let tmp = Temp::new();
    let path = tmp.join("desktop-runs.json");
    let run =
        rec(json!({"id":"a","session":"","sent_ms":"1234","watch_ms":1234.0,"busy_seconds":"1.5","future":{"x":1}}));
    fs::write(&path, format!("\u{feff}{}", json!([run]))).unwrap();
    let (mut all, bad) = runs::read(&path).unwrap();
    assert!(!bad);
    assert_eq!(l(&all[0], "sent_ms"), 1234);
    assert_eq!(l(&all[0], "watch_ms"), 1234);
    assert_eq!(n(&all[0], "busy_seconds"), 1.5);
    put(&mut all[0], "errors", 1);
    save_records(&path, &all).unwrap();
    assert_eq!(read_json(&path).unwrap()[0]["future"]["x"], 1);
    save_records(&path, &[]).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "[]");
    // An empty file is no runs (as in PowerShell), not a broken file to set aside.
    fs::write(&path, "\u{feff} \r\n").unwrap();
    let (all, bad) = runs::read(&path).unwrap();
    assert!(all.is_empty() && !bad && path.exists());
    fs::write(&path, "broken").unwrap();
    let (all, bad) = runs::read(&path).unwrap();
    assert!(all.is_empty() && bad);
    assert!(!path.exists());
    assert!(files(&tmp.path).unwrap().iter().any(|p| p.file_name().unwrap().to_string_lossy().contains(".bad-")));
}
#[test]
fn cli_dispatch_validation_and_command_arguments() {
    let parse = |a: &[&str]| parse_args(a.iter().map(OsString::from).collect(), PathBuf::from("fixture"));
    assert_eq!(parse(&[]).unwrap().mode, Mode::Receiver);
    assert_eq!(parse(&["--vouch-hook"]).unwrap().mode, Mode::VouchHook);
    assert_eq!(parse(&["--vouch-window"]).unwrap().mode, Mode::VouchWindow);
    assert_eq!(parse(&["--watch-in-app"]).unwrap().mode, Mode::Watch(1740));
    assert_eq!(parse(&["--watch-in-app", "--watch-seconds", "0"]).unwrap().mode, Mode::Watch(0));
    for args in [
        &["--take-job", "sonnet", "--take-reply", "x"][..],
        &["--ack-result", "sent"],
        &["--in-app-ack", "x"],
        &["--watch-in-app", "--watch-seconds", "-1"],
    ] {
        assert!(matches!(parse(args), Err(true)));
    }
    assert!(matches!(parse(&["--unknown"]), Err(false)));
    assert!(matches!(parse(&["--check", "--once"]), Err(false)));
    let mut req = request();
    put(&mut req, "prompt", "text \"quoted\" \\ $value");
    let settings = Path::new("C:\\Users\\a b\\AppData\\Local\\xandurbolte-receiver\\claude-settings.json");
    let args = claude::args(&req, false, settings);
    assert_eq!(&args[..5], ["-p", "--output-format", "json", "--permission-mode", "auto"]);
    assert_eq!(args.last().unwrap(), s(&req, "prompt"));
    // Auto mode, never bypass, and the deny-instead-of-prompting settings file, for headless and remote runs alike
    // (replies with --resume included), before the "--" that ends the options.
    for remote in [false, true] {
        let args = claude::args(&req, remote, settings);
        let end = args.iter().position(|a| a == "--").unwrap();
        let mode = args.iter().position(|a| a == "--permission-mode").unwrap();
        assert_eq!(args[mode + 1], "auto");
        let at = args.iter().position(|a| a == "--settings").unwrap();
        assert_eq!(args[at + 1], settings.to_string_lossy());
        assert!(mode < end && at < end);
        assert!(!args[..end]
            .iter()
            .any(|a| a == "bypassPermissions" || a == "--dangerously-skip-permissions" || a == "--allow-dangerously-skip-permissions"));
        assert!(args.contains(&"--resume".into()));
    }
    assert!(args.contains(&"--resume".into()));
    // No effort in the request (or a request made before the field): no --effort, as before.
    assert!(!args.contains(&"--effort".into()));
    let pair = |args: &[String], flag: &str| args.iter().position(|a| a == flag).map(|i| args[i + 1].clone());
    assert_eq!(pair(&args, "--model").as_deref(), Some("sonnet"));
    // haiku and xhigh reach Claude Code, before the "--" that ends the options; replies (--resume) keep them.
    put(&mut req, "model", "haiku");
    put(&mut req, "effort", "xhigh");
    for remote in [false, true] {
        let args = claude::args(&req, remote, settings);
        let end = args.iter().position(|a| a == "--").unwrap();
        assert_eq!(pair(&args, "--model").as_deref(), Some("haiku"));
        assert_eq!(pair(&args, "--effort").as_deref(), Some("xhigh"));
        assert!(args.iter().position(|a| a == "--effort").unwrap() < end);
        assert!(args.contains(&"--resume".into()));
    }
    // Unknown values are left out rather than passed on, so Claude Code keeps its default.
    put(&mut req, "model", "gpt");
    put(&mut req, "effort", "max");
    let args = claude::args(&req, false, settings);
    assert!(!args.contains(&"--model".into()) && !args.contains(&"--effort".into()));
    req.insert("effort".into(), Value::Null);
    assert!(!claude::args(&req, false, settings).contains(&"--effort".into()));
    assert_eq!(winapi::quote("a b\\"), "\"a b\\\\\"");
    assert_eq!(winapi::quote("a\"b"), "\"a\\\"b\"");
}
#[test]
fn only_a_uuid_conversation_id_follows_resume() {
    // 2026-12-19 (goal 6d2bebe2): an ID like an option must never reach Claude Code's command line.
    let settings = Path::new("C:\\x\\claude-settings.json");
    let mut req = request();
    for bad in ["--dangerously-skip-permissions", "id_1", "01234567-89ab-cdef-0123-456789abcde", "x01234567-89ab-cdef-0123-456789abcdef"] {
        put(&mut req, "claude_session_id", bad);
        assert!(!session_ok(bad), "{bad}");
        for remote in [false, true] {
            let args = claude::args(&req, remote, settings);
            assert!(!args.contains(&"--resume".into()) && !args.contains(&bad.to_owned()), "{bad} {args:?}");
        }
        // the run fails before Claude starts (no new conversation for a reply), and the bad ID is not sent back
        let tmp = Temp::new();
        let v = claude::invoke(&rec(json!({"claude_path": "C:\\none\\claude.exe"})), &tmp.path, &req, "");
        assert_eq!((v["status"].as_str(), v["error"].as_str()), (Some("failed"), Some(BAD_SESSION)), "{bad}");
        assert!(v["claude_session_id"].is_null(), "{bad}");
        assert!(!tmp.path.join(claude::SETTINGS_FILE).exists(), "nothing was prepared for a run");
    }
    for good in [SESSION, "01234567-89AB-CDEF-0123-456789ABCDEF", ""] {
        assert!(session_ok(good), "{good}");
    }
    put(&mut req, "claude_session_id", SESSION);
    let args = claude::args(&req, false, settings);
    let at = args.iter().position(|a| a == "--resume").unwrap();
    assert_eq!(args[at + 1], SESSION);
    // Claude's own answer: only a UUID is taken as the conversation
    put(&mut req, "claude_session_id", "");
    let p = claude::parse_output(r#"{"result":"ok","is_error":false,"session_id":"--evil"}"#, true, &req, "").unwrap();
    assert!(p["claude_session_id"].is_null());
    assert_eq!(p["error"], "Claude returned no session ID.");
}
#[test]
fn settings_file_holds_deny_instead_of_prompting() {
    let tmp = Temp::new();
    // Written when missing; the content is the JSON Claude Code reads with --settings.
    let path = claude::settings_file(&tmp.path).unwrap();
    assert_eq!(path, tmp.join(claude::SETTINGS_FILE));
    let v: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(v, json!({"permissions": {"denyInsteadOfPrompting": true}}));
    // Anything else in the file (an edit by hand, an older content) is put back; the same content is left alone.
    fs::write(&path, "{\"permissions\":{\"denyInsteadOfPrompting\":false}}").unwrap();
    claude::settings_file(&tmp.path).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), claude::SETTINGS);
    let before = fs::metadata(&path).unwrap().modified().unwrap();
    std::thread::sleep(std::time::Duration::from_millis(20));
    claude::settings_file(&tmp.path).unwrap();
    assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), before);
    // No temporary file is left beside it.
    let names: Vec<String> = fs::read_dir(&tmp.path).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    assert_eq!(names, [claude::SETTINGS_FILE]);
    // A folder that cannot hold the file is an error, never a run without the settings.
    assert!(claude::settings_file(&tmp.join("missing-folder")).is_err());
}
#[test]
fn check_is_read_only_and_only_emits_check_lines() {
    let tmp = Temp::new();
    fs::create_dir(tmp.join("sessions")).unwrap();
    fs::write(tmp.join("dummy.exe"), b"").unwrap();
    let config = json!({"url":"https://example.invalid","claude_path":tmp.join("dummy.exe"),"pwsh_path":tmp.join("missing.exe"),"in_app":false,"remote_control":true});
    fs::write(tmp.join("config.json"), config.to_string()).unwrap();
    winapi::write_protected(&tmp.join("key.dpapi"), &format!("xbm_{}", "x".repeat(43))).unwrap();
    let before: Vec<_> =
        files(&tmp.path).unwrap().iter().map(|p| (p.clone(), fs::metadata(p).unwrap().modified().unwrap())).collect();
    let mut out = Vec::new();
    assert_eq!(check(&tmp.path, &tmp.path, &mut out), 0);
    let text = String::from_utf8(out).unwrap();
    assert!(text.lines().all(|l| l.starts_with("CHECK ")));
    assert!(text.contains("CHECK mode=remote_control"));
    assert!(text.contains("CHECK full_login=NG"));
    assert_eq!(files(&tmp.path).unwrap().len(), before.len());
    for (p, time) in before {
        assert_eq!(fs::metadata(p).unwrap().modified().unwrap(), time);
    }
    assert!(!tmp.join("receiver.log").exists());
}
#[test]
fn fixed_log_rotation_timestamp_and_no_dynamic_messages() {
    let tmp = Temp::new();
    let path = tmp.join("receiver.log");
    fs::write(&path, vec![b'x'; 1048576]).unwrap();
    let mut log = receiver::Log::new(&tmp.path);
    let before = Instant::now();
    log.write("No request.");
    assert!(log.last >= before);
    let text = fs::read_to_string(&path).unwrap();
    assert!(text.ends_with("Z No request.\r\n"));
    assert_eq!(text.len(), 42);
    log.write("not an approved message");
    assert_eq!(fs::read_to_string(&path).unwrap(), text);
}
#[test]
fn process_stamp_and_fnv_are_stable() {
    let stamp = winapi::process_stamp(std::process::id()).unwrap();
    assert!(stamp.parse::<u64>().unwrap() > 116444736000000000);
    assert!(winapi::process_alive(std::process::id()));
    assert_eq!(fnv_path(Path::new("D:\\Work")), fnv_path(Path::new("d:\\work")));
    assert_ne!(fnv_path(Path::new("D:\\Work")), fnv_path(Path::new("D:\\Trial")));
}

#[test]
fn session_registry_checks_process_identity_and_entrypoint() {
    let tmp = Temp::new();
    fs::create_dir(tmp.join("sessions")).unwrap();
    let pid = std::process::id();
    let stamp = winapi::process_stamp(pid).unwrap();
    let base = json!({"pid":pid,"procStart":stamp,"sessionId":SESSION,"entrypoint":"claude-desktop","hostSessionId":format!("local_{SESSION}")});
    fs::write(tmp.join("sessions/valid.json"), base.to_string()).unwrap();
    let mut wrong = base.clone();
    wrong["procStart"] = json!("1");
    fs::write(tmp.join("sessions/stale.json"), wrong.to_string()).unwrap();
    wrong = base.clone();
    wrong["entrypoint"] = json!("cli");
    fs::write(tmp.join("sessions/cli.json"), wrong.to_string()).unwrap();
    wrong = base;
    wrong["hostSessionId"] = json!("remote_session");
    fs::write(tmp.join("sessions/foreign.json"), wrong.to_string()).unwrap();
    assert_eq!(sessions::entries(&tmp.path, "claude-desktop").unwrap().len(), 1);
    assert_eq!(sessions::entries(&tmp.path, "cli").unwrap().len(), 1);
    assert_eq!(sessions::entries(&tmp.path, "").unwrap().len(), 3);
}

#[test]
fn app_session_store_and_login_only_use_fixture_files() {
    let tmp = Temp::new();
    fs::create_dir_all(tmp.join("store/nested")).unwrap();
    let app = format!("local_{SESSION}");
    fs::write(
        tmp.join("store/nested/local_test.json"),
        json!({"sessionId":app,"cliSessionId":SESSION,"isArchived":false}).to_string(),
    )
    .unwrap();
    assert_eq!(sessions::find_app_session(&[tmp.join("store")], SESSION).unwrap(), Some(app.clone()));
    fs::write(
        tmp.join("store/nested/local_test.json"),
        json!({"sessionId":app,"cliSessionId":SESSION,"isArchived":true}).to_string(),
    )
    .unwrap();
    assert!(sessions::find_app_session(&[tmp.join("store")], SESSION).unwrap().is_none());
    for (expiry, expected) in [
        (json!(1001), true),
        (json!(1000), false),
        (Value::Null, true),
        (json!("1002"), true),
        (json!("invalid"), false),
    ] {
        fs::write(
            tmp.join(".credentials.json"),
            json!({"claudeAiOauth":{"refreshToken":"test-only-placeholder","refreshTokenExpiresAt":expiry}})
                .to_string(),
        )
        .unwrap();
        assert_eq!(sessions::full_login(&tmp.path, 1000), expected);
    }
}

#[test]
fn empty_app_command_ack_and_claim_collision_without_dpapi() {
    let tmp = Temp::new();
    let dir = tmp.join("in-app");
    let mut out = Vec::new();
    inapp::take_job(&dir, "fable", "", "", &tmp.path, &mut out).unwrap();
    assert_eq!(out, b"XB-NO-JOB\r\n");
    out.clear();
    inapp::take_reply(&dir, "missing", "", &mut out).unwrap();
    assert_eq!(out, b"XB-NO-REPLY\r\n");
    out.clear();
    inapp::ack(&dir, "test-1", "busy", &mut out).unwrap();
    assert_eq!(out, b"XB-ACK id=test-1 result=busy\r\n");
    assert_eq!(s(&read_record(&dir.join("ack-test-1.json")).unwrap(), "result"), "busy");
    let source = dir.join("reply-collision.dpapi");
    let taken = suffix(&source, ".taken");
    fs::write(&source, "source").unwrap();
    fs::write(&taken, "claimed").unwrap();
    out.clear();
    assert!(inapp::take_reply(&dir, "collision", "", &mut out).is_err());
    assert!(out.is_empty());
    assert_eq!(fs::read_to_string(source).unwrap(), "source");
    assert_eq!(fs::read_to_string(taken).unwrap(), "claimed");
    assert!(!tmp.join("receiver.log").exists());
    assert!(!tmp.join("key.dpapi").exists());
}

#[test]
fn check_missing_config_reports_failure_without_creating_files() {
    let tmp = Temp::new();
    let mut out = Vec::new();
    assert_eq!(check(&tmp.path, &tmp.path, &mut out), 1);
    let text = String::from_utf8(out).unwrap();
    assert!(text.lines().all(|line| line.starts_with("CHECK ")));
    assert!(text.contains("CHECK config=NG"));
    assert!(text.contains("CHECK key=NG"));
    assert!(files(&tmp.path).unwrap().is_empty());
}

/// The same file as tests/check-command.test.ts: `allowed` is what the server says too, `simple` is only here.
#[test]
fn check_command_rules_match_the_server() {
    use crate::check::{allowed, simple};
    let data: Value = serde_json::from_str(include_str!("../../tests/fixtures/check-commands.json")).unwrap();
    for (list, free, strict) in [("simple", true, true), ("signed_only", true, false), ("refused", false, false)] {
        let commands = data[list].as_array().unwrap();
        assert!(commands.len() > 20, "{list}");
        for command in commands {
            let command = command.as_str().unwrap();
            assert_eq!((allowed(command), simple(command)), (free, strict), "{list}: {command}");
        }
    }
    assert!(!allowed(&"x".repeat(501)));
}
/// What was checked is what runs: each word reaches the program as it is, and nothing in it is PowerShell or sh.
#[test]
fn check_words_reach_the_shell_as_they_are() {
    use crate::check::{rules::sh_line, script, words};
    let split = |t: &str| words(t).unwrap();
    assert_eq!(split(" npm  run 'a b' c\"d e\"f \"\" "), ["npm", "run", "a b", "cd ef", ""]);
    assert_eq!(split("Test-Path 'D:\\作業 場\\a.txt'"), ["Test-Path", "D:\\作業 場\\a.txt"]);
    assert_eq!(words("npm test 'a"), None);
    let line = |t: &str| script(&split(t)).lines().nth(2).unwrap().to_owned();
    assert_eq!(line("GIT log -1"), "git 'log' '-1'");
    assert_eq!(line("npm test @{a=calc} -- \"it's\""), "npm 'test' '@{a=calc}' '--' 'it''s'");
    // PowerShell ends a string at a curly quote as well.
    assert_eq!(line("npm test \u{2019}x\u{2018}"), "npm 'test' '\u{2019}\u{2019}x\u{2018}\u{2018}'");
    assert_eq!(line("Test-Path 'a b' -PathType Leaf"), "if (-not (test-path 'a b' -PathType 'Leaf')) { 'Test-Path: False'; exit 1 }");
    assert_eq!(line("Test-Path a.txt -PathType:Leaf"), "if (-not (test-path 'a.txt' -PathType 'Leaf')) { 'Test-Path: False'; exit 1 }");
    assert_eq!(sh_line(&split("npm test \"it's\" *.js")), r"'npm' 'test' 'it'\''s' '*.js'");
    // sh has no Test-Path.
    let found = "; then echo 'Test-Path: True'; else echo 'Test-Path: False'; exit 1; fi";
    assert_eq!(sh_line(&split("Test-Path 'a\\b c.txt'")), format!("if test -e 'a/b c.txt'{found}"));
    assert_eq!(sh_line(&split("Test-Path -LiteralPath a -PathType:Container")), format!("if test -d 'a'{found}"));
    for other in ["Test-Path", "Test-Path a b", "Test-Path a -Credential x", "Test-Path a -PathType x"] {
        assert!(sh_line(&split(other)).ends_with("exit 1") && !sh_line(&split(other)).starts_with("if"), "{other}");
    }
}
/// An unsigned request with a command of the free form is refused when it is claimed, before the AI starts.
#[test]
fn an_unsigned_check_command_is_refused_before_the_run() {
    let tmp = Temp::new();
    let ask = |config: &str, command: Value| {
        std::fs::write(tmp.join("config.json"), config).unwrap();
        signing::dispatch(&tmp.path, rec(json!({"id": SESSION, "prompt": "p", "check_command": command})), |_| ())
    };
    assert!(ask("{}", json!("npm test")).is_ok());
    assert!(ask("{}", Value::Null).is_ok());
    assert!(ask("{}", json!("")).is_ok());
    let refused = ask("{}", json!("npm --script-shell=evil.cmd test")).unwrap_err();
    assert_eq!(refused["status"], "failed");
    assert!(refused["error"].as_str().unwrap().contains("--check-mode free"), "{refused}");
    // Only the setting of this PC opens it, and the rules of the free form still hold.
    let free = r#"{"unsigned_check":"free"}"#;
    assert!(ask(free, json!("npm --script-shell=evil.cmd test")).is_ok());
    assert!(ask(free, json!("npm install x")).is_err());
    assert!(ask(r#"{"unsigned_check":true}"#, json!("git -c a.b=c diff")).is_err());
    // Codex is closed in, the check is not: without a signature only a check that starts nothing of the folder.
    let codex = r#"{"runner":"codex"}"#;
    assert!(ask(codex, json!("npm test")).unwrap_err()["error"].as_str().unwrap().contains("囲い"));
    assert!(ask(codex, json!("Test-Path dist/a.js")).is_ok());
    assert!(ask(codex, json!("git diff --exit-code")).is_err());
    assert!(ask(r#"{"runner":"codex","unsigned_check":"free"}"#, json!("npm test")).is_ok());
    assert!(ask(r#"{"runner":"codex","codex_sandbox":"off"}"#, json!("npm test")).is_ok());
}
#[test]
fn a_session_id_that_is_not_a_string_is_marked_bad() {
    for value in [json!(123), json!(["01234567-89ab-cdef-0123-456789abcdef"]), json!({"id": SESSION}), json!(true)] {
        let mut req = rec(json!({"id": "r", "prompt": "p", "claude_session_id": value}));
        mark_bad_session(&mut req);
        assert!(!session_ok(s(&req, "claude_session_id")), "{value}");
    }
    for value in [json!(null), json!(""), json!(SESSION), json!("--evil")] {
        let mut req = rec(json!({"id": "r", "prompt": "p", "claude_session_id": value.clone()}));
        mark_bad_session(&mut req);
        assert_eq!(req["claude_session_id"], value, "strings and null are left as they are (checked later)");
    }
    let mut req = rec(json!({"id": "r", "prompt": "p"}));
    mark_bad_session(&mut req);
    assert!(!req.contains_key("claude_session_id"));
}
#[test]
fn check_script_output_and_fix_prompt() {
    use crate::check::{clean, fix_prompt, script, tail, words, TAIL};
    let path = script(&words("Test-Path a.txt").unwrap());
    assert!(path.starts_with("[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n"));
    assert!(path.contains("if (-not (test-path 'a.txt')) { 'Test-Path: False'; exit 1 }"));
    let npm = script(&words(" npm test ").unwrap());
    assert!(npm.contains("\nnpm 'test'\n$ok = $?\nif ($LASTEXITCODE) { exit $LASTEXITCODE }\nif (-not $ok) { exit 1 }"));
    assert_eq!(clean("\u{1b}[31mFAIL\u{1b}[0m a\r\nb\u{7}\tc"), "FAIL a\nb\tc");
    let long = format!("{}END", "x".repeat(2500));
    let end = tail(&long);
    assert_eq!(end.chars().count(), TAIL);
    assert!(end.ends_with("END"));
    let prompt = fix_prompt(" npm test ", 1, "boom");
    assert!(prompt.starts_with("[Xandurbolte の確かめ]"));
    assert!(prompt.contains("`npm test`") && prompt.contains("終わりの番号 1") && prompt.contains("```\nboom\n```"));
    assert!(fix_prompt("npm test", 1, "").contains("（出力なし）"));
}
#[test]
fn payload_keeps_only_a_valid_check() {
    use crate::util::{normalize_payload, payload, with_check};
    let done = payload("done", "ok", "11111111-2222-4333-8444-555555555555", None);
    let passed = with_check(&done, true, "12 passed", 1, "");
    assert_eq!(passed["status"], "done");
    assert_eq!(normalize_payload(&passed)["check"], json!({"status": "passed", "output": "12 passed", "attempts": 1}));
    let failed = with_check(&done, false, "boom", 2, "twice");
    assert_eq!((failed["status"].as_str(), failed["result"].as_str(), failed["error"].as_str()), (Some("failed"), Some("ok"), Some("twice")));
    assert_eq!(normalize_payload(&failed)["check"], json!({"status": "failed", "output": "boom", "attempts": 2}));
    for bad in [
        json!({"status": "ok", "output": "", "attempts": 1}),
        json!({"status": "passed", "output": "", "attempts": 0}),
        json!({"status": "passed", "output": "", "attempts": 10}),
        json!("passed"),
        json!({"status": "failed", "output": "", "attempts": 1}),
    ] {
        let mut p = done.clone();
        p["check"] = bad;
        assert!(normalize_payload(&p).get("check").is_none());
    }
    assert!(normalize_payload(&done).get("check").is_none());
}
#[test]
#[ignore = "runs PowerShell 7 on this PC"]
fn check_run_uses_exit_codes_and_test_path() {
    use crate::check::run;
    let config = rec(json!({"working_directory": env!("CARGO_MANIFEST_DIR")}));
    assert!(run(&config, "Test-Path Cargo.toml", false, "").passed);
    let missing = run(&config, "Test-Path no-such-file.txt", false, "");
    assert!(!missing.passed && missing.tail.contains("Test-Path: False"));
    assert!(!run(&config, "git diff --no-index --exit-code Cargo.toml README.md", true, "").passed);
    assert!(!run(&config, "npm install x", true, "").passed);
}
/// A clean Windows has no PowerShell 7: the check falls back to Windows PowerShell 5.1, which every Windows has.
#[test]
fn check_run_falls_back_to_windows_powershell_without_pwsh() {
    use crate::check::{run, windows_powershell};
    assert!(windows_powershell().is_some(), "Windows PowerShell 5.1 should be on every Windows");
    let tmp = Temp::new();
    let config =
        rec(json!({"working_directory": env!("CARGO_MANIFEST_DIR"), "pwsh_path": tmp.join("missing-pwsh.exe")}));
    let found = run(&config, "Test-Path Cargo.toml", false, "");
    assert!(found.passed, "{}", found.tail);
    assert!(found.tail.contains("Test-Path: True"), "{}", found.tail);
    let missing = run(&config, "Test-Path no-such-file.txt", false, "");
    assert!(!missing.passed && missing.tail.contains("Test-Path: False"), "{}", missing.tail);
}
/// 2026-12-18 (goal faf31a28): no limit unless config.json sets max_parallel (stage 3 had 2 by default).
#[test]
fn no_limit_by_default_and_max_parallel_still_limits_when_set() {
    use crate::receiver::{at_capacity, limit};
    let default = limit(&rec(json!({})));
    assert_eq!(default, None);
    for running in [0, 1, 2, 3, 10, 99] {
        assert!(!at_capacity(running, default));
    }
    let one = limit(&rec(json!({"max_parallel": 1})));
    assert!(!at_capacity(0, one));
    assert!(at_capacity(1, one));
    let five = limit(&rec(json!({"max_parallel": 5})));
    assert!(!at_capacity(4, five));
    assert!(at_capacity(5, five));
    // Not a whole number from 1: no limit (as if not written).
    for bad in [json!(0), json!(-1), json!(2.5), json!("3"), Value::Null] {
        assert_eq!(limit(&rec(json!({ "max_parallel": bad }))), None);
    }
}
#[test]
fn claim_and_heartbeat_bodies_carry_load_and_only_request_ids() {
    use crate::receiver::{capacity, claim_body, heartbeat_body};
    // The server takes 1 to 3; 3 is "3 or more", which a PC without a limit sends.
    assert_eq!(capacity(&rec(json!({}))), 3);
    assert_eq!(capacity(&rec(json!({"max_parallel": 1}))), 1);
    assert_eq!(capacity(&rec(json!({"max_parallel": 2}))), 2);
    assert_eq!(capacity(&rec(json!({"max_parallel": 3}))), 3);
    assert_eq!(capacity(&rec(json!({"max_parallel": 8}))), 3);
    for bad in [json!(0), json!(-1), json!(2.5), json!("3"), Value::Null] {
        assert_eq!(capacity(&rec(json!({ "max_parallel": bad }))), 3);
    }
    assert_eq!(claim_body(0, 2, false, false), json!({"running": 0, "capacity": 2}));
    assert_eq!(claim_body(150, 1, false, false), json!({"running": 99, "capacity": 1}));
    // Said only by a PC that runs unsigned requests in the box.
    assert_eq!(claim_body(0, 2, true, false), json!({"running": 0, "capacity": 2, "box": true}));
    assert_eq!(heartbeat_body(&[], 0, 2, true, false), json!({"ids": [], "running": 0, "capacity": 2, "box": true}));
    assert_eq!(claim_body(1, 2, false, true), json!({"running":1,"capacity":2,"vouch":true}));
    assert_eq!(heartbeat_body(&[], 0, 2, true, true), json!({"ids":[],"running":0,"capacity":2,"box":true,"vouch":true}));
    let many: Vec<String> = (0..25).map(|i| format!("{i:08}-0000-0000-0000-000000000000")).collect();
    let mut ids: Vec<&str> = many.iter().map(String::as_str).collect();
    ids.insert(0, "inapp-token");
    ids.insert(1, "");
    let body = heartbeat_body(&ids, 2, 3, false, false);
    assert_eq!(body["running"], json!(2));
    assert_eq!(body["capacity"], json!(3));
    let sent = body["ids"].as_array().unwrap();
    assert_eq!(sent.len(), 20);
    assert_eq!(sent[0], json!(many[0]));
    assert!(sent.iter().all(|id| uuid(id.as_str().unwrap())));
    assert_eq!(heartbeat_body(&[SESSION], 1, 2, false, false), json!({"ids": [SESSION], "running": 1, "capacity": 2}));
}
#[test]
fn beat_ids_keep_every_watched_request_and_the_blocking_one() {
    use crate::receiver::beat_ids;
    let watched = vec!["w-1".to_owned(), "w-2".to_owned()];
    assert_eq!(beat_ids(&watched, "b-1"), ["w-1", "w-2", "b-1"]);
    // An in-app fallback is already one of the watched runs: sent once.
    assert_eq!(beat_ids(&watched, "w-2"), ["w-1", "w-2"]);
    assert_eq!(beat_ids(&[], "b-1"), ["b-1"]);
    assert_eq!(beat_ids(&["".to_owned(), "w-1".to_owned(), "w-1".to_owned()], ""), ["w-1"]);
}

/// 2026-12-21 (goal 9e3aec3a-8f06-4864-b52e-1bb6cde63d71): a stand-in for the server and the starts of
/// `claim_while_room`. `queue` is what the server hands out in order (then 204; an id "reject" is a refused
/// claim). Each start acts as `start_as`: "remote" is watched at once (its conversation is found later by the
/// process tree of its console), "inapp" waits for its conversation, "headless" is done when the start returns,
/// "unsent" could not send its result.
struct Burst {
    queue: std::collections::VecDeque<Record>,
    runs: Vec<Record>,
    start_as: &'static str,
    claims: Vec<usize>,
    started: Vec<String>,
    notes: Vec<&'static str>,
    beats: Vec<usize>,
}
fn burst_run(id: &str, kind: &str, session: &str) -> Record {
    runs::base(&rec(json!({"id": id, "claude_session_id": session})), kind, now_ms(), vec![])
}
impl Burst {
    fn new(watched: usize, queued: usize, start_as: &'static str) -> Self {
        Self {
            queue: (0..queued).map(|i| rec(json!({"id": format!("queued-{i}"), "prompt": "test only"}))).collect(),
            runs: (0..watched).map(|i| burst_run(&format!("watched-{i}"), "remote", SESSION)).collect(),
            start_as,
            claims: vec![],
            started: vec![],
            notes: vec![],
            beats: vec![],
        }
    }
    fn hand_out(&mut self, ids: &[&str]) {
        self.queue = ids.iter().map(|id| rec(json!({"id": id, "prompt": "test only"}))).collect();
    }
    fn go(&mut self, max: Option<u64>, until: Instant) -> bool {
        let running = self.runs.clone();
        receiver::claim_while_room(self, max, running, until).unwrap()
    }
}
impl receiver::Claims for Burst {
    fn claim(&mut self, running: usize) -> Result<receiver::Claimed> {
        self.claims.push(running);
        Ok(match self.queue.pop_front() {
            None => receiver::Claimed::Nothing,
            Some(r) if s(&r, "id") == "reject" => receiver::Claimed::Rejected,
            Some(r) => receiver::Claimed::Request(r),
        })
    }
    fn start(&mut self, request: Record, watched: &[String]) -> Result<bool> {
        let ids: Vec<String> = self.runs.iter().map(|r| s(r, "id").to_owned()).collect();
        assert_eq!(watched, ids, "a start is told every watched run (the heartbeat of a headless run carries them)");
        let id = s(&request, "id").to_owned();
        self.started.push(id.clone());
        match self.start_as {
            "remote" => self.runs.push(burst_run(&id, "remote", "")),
            "inapp" => self.runs.push(burst_run(&id, "inapp", "")),
            "unsent" => return Ok(false),
            _ => {}
        }
        Ok(true)
    }
    fn watched(&mut self) -> Result<Vec<Record>> {
        Ok(self.runs.clone())
    }
    fn beat(&mut self, running: &[Record]) {
        self.beats.push(running.len());
    }
    fn note(&mut self, line: &'static str) {
        self.notes.push(line);
    }
}
fn later() -> Instant {
    Instant::now() + Duration::from_secs(600)
}
/// Until 2026-12-21 a cycle claimed one request and the next claim came a minute later: on the office PC
/// (max_parallel 10) 3 requests sent together started at 12:44, 12:45 and 12:46.
#[test]
fn claims_go_on_while_there_is_room_and_stop_at_max_parallel() {
    // 7 watched, max_parallel 10, 5 waiting: 3 start one after another, the other 2 are not claimed at all.
    let mut b = Burst::new(7, 5, "remote");
    assert!(b.go(Some(10), later()));
    assert_eq!(b.started, ["queued-0", "queued-1", "queued-2"]);
    assert_eq!(b.claims, [7, 8, 9], "each claim carries the count of the watched runs as it is then");
    assert_eq!(b.notes, ["At capacity."]);
    assert_eq!(b.queue.len(), 2, "the 2 others stay with the server for another PC or a free place");
    assert_eq!(b.beats, [8, 9, 10], "the leases are kept alive between claims");
    assert_eq!(b.runs.len(), 10);
    // Already full: no claim, as before.
    let mut full = Burst::new(10, 2, "remote");
    assert!(full.go(Some(10), later()));
    assert!(full.claims.is_empty() && full.started.is_empty());
    assert_eq!(full.notes, ["At capacity."]);
    // max_parallel 1 with nothing watched: one request, then full.
    let mut one = Burst::new(0, 3, "remote");
    assert!(one.go(Some(1), later()));
    assert_eq!((one.started.len(), one.claims.clone(), one.notes.clone()), (1, vec![0], vec!["At capacity."]));
}
#[test]
fn claims_go_on_until_nothing_waits() {
    for max in [Some(10), None] {
        let mut b = Burst::new(0, 4, "remote");
        assert!(b.go(max, later()));
        assert_eq!(b.started, ["queued-0", "queued-1", "queued-2", "queued-3"]);
        assert_eq!(b.claims, [0, 1, 2, 3, 4]);
        assert_eq!(b.notes, ["No request."]);
    }
    // Nothing waits: one claim, as before.
    let mut idle = Burst::new(2, 0, "remote");
    assert!(idle.go(Some(10), later()));
    assert_eq!((idle.claims.clone(), idle.notes.clone()), (vec![2], vec!["No request."]));
    assert!(idle.beats.is_empty(), "the cycle sent its heartbeat before the claims");
    // A refused claim ends the cycle as failed, as before.
    let mut refused = Burst::new(0, 0, "remote");
    refused.hand_out(&["queued-0", "reject", "queued-1"]);
    assert!(!refused.go(Some(10), later()));
    assert_eq!(refused.started, ["queued-0"]);
    assert_eq!(refused.notes, ["Claim rejected."]);
}
#[test]
fn a_request_already_watched_is_never_started_twice() {
    // The server hands out a request this PC watches: it is not started again, and the claims stop.
    let mut b = Burst::new(1, 0, "remote");
    b.hand_out(&["queued-0", "watched-0", "queued-1"]);
    assert!(b.go(Some(10), later()));
    assert_eq!(b.started, ["queued-0"]);
    assert_eq!(b.notes, ["Already watched; not started again."]);
    assert_eq!(b.claims, [1, 2]);
    assert_eq!(b.queue.len(), 1);
    // The request started a moment ago comes again: not started again either.
    let mut again = Burst::new(0, 0, "remote");
    again.hand_out(&["queued-0", "queued-0"]);
    assert!(again.go(None, later()));
    assert_eq!(again.started, ["queued-0"]);
    assert_eq!(again.notes, ["Already watched; not started again."]);
    let ids: Vec<&str> = again.runs.iter().map(|r| s(r, "id")).collect();
    assert_eq!(ids, ["queued-0"], "one run per request");
}
#[test]
fn claims_stop_after_a_headless_run_a_run_waiting_for_its_conversation_or_the_time() {
    // Headless: the loop was blocked (up to an hour), so the watched runs are looked at before the next claim.
    let mut headless = Burst::new(1, 3, "headless");
    assert!(headless.go(Some(10), later()));
    assert_eq!((headless.started.len(), headless.claims.clone()), (1, vec![1]));
    assert!(headless.notes.is_empty());
    // A new in-app run takes the first new conversation of its folder: nothing is claimed until it has one.
    let mut inapp = Burst::new(0, 3, "inapp");
    assert!(inapp.go(Some(10), later()));
    assert_eq!((inapp.started.len(), inapp.claims.clone()), (1, vec![0]));
    // A result that could not be sent ends the cycle as failed.
    let mut unsent = Burst::new(0, 3, "unsent");
    assert!(!unsent.go(Some(10), later()));
    assert_eq!((unsent.started.len(), unsent.claims.clone()), (1, vec![0]));
    // Past the time of the claims (worktrees made slowly on a busy disk): one request in this cycle.
    let mut slow = Burst::new(0, 3, "remote");
    assert!(slow.go(Some(10), Instant::now()));
    assert_eq!((slow.started.len(), slow.claims.clone()), (1, vec![0]));
    assert!(slow.notes.is_empty());
}
#[test]
fn only_runs_found_by_their_folder_hold_claims_back() {
    use crate::receiver::waits_for_session;
    assert!(!waits_for_session(&[]));
    // A hidden console's run is found by the process tree of its console: it does not hold claims back.
    assert!(!waits_for_session(&[burst_run("a", "remote", ""), burst_run("b", "inapp", SESSION)]));
    // The box reports its conversation with its result.
    assert!(!waits_for_session(&[burst_run("a", "box", "")]));
    assert!(waits_for_session(&[burst_run("a", "remote", SESSION), burst_run("b", "inapp", "")]));
    assert!(waits_for_session(&[burst_run("c", "desktop", "")]));
}

/// A local HTTP server for receiver tests (127.0.0.1 only, never the network). It hands out `request` on the
/// first claim and 204 after, answers heartbeats with 200 and finishes with `finish` (a status line such as
/// "204 No Content"), and records every call.
struct FakeServer {
    port: u16,
    calls: std::sync::Arc<std::sync::Mutex<Vec<(String, Value)>>>,
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}
impl FakeServer {
    fn start(request: Value, finish: &'static str) -> Self {
        use std::io::{Read, Write};
        use std::sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let calls = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let (log, flag) = (calls.clone(), stop.clone());
        let thread = std::thread::spawn(move || {
            let mut handed = false;
            while !flag.load(Ordering::Relaxed) {
                let Ok((mut stream, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(10));
                    continue;
                };
                stream.set_nonblocking(false).unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut raw = Vec::new();
                let mut chunk = [0u8; 4096];
                let head_end = loop {
                    if let Some(at) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        break at + 4;
                    }
                    let n = stream.read(&mut chunk).unwrap_or(0);
                    if n == 0 {
                        break raw.len();
                    }
                    raw.extend_from_slice(&chunk[..n]);
                };
                let head = String::from_utf8_lossy(&raw[..head_end]).to_string();
                let length = head
                    .lines()
                    .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
                    .unwrap_or(0);
                while raw.len() < head_end + length {
                    let n = stream.read(&mut chunk).unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&chunk[..n]);
                }
                let path = head.split_whitespace().nth(1).unwrap_or("").to_owned();
                let body = serde_json::from_slice(&raw[head_end..]).unwrap_or(Value::Null);
                log.lock().unwrap().push((path.clone(), body));
                let (status, reply) = if (path == "/api/machine/me" || path.ends_with("/vouch"))
                    && head.starts_with("GET ") && length == 0
                {
                    ("200 OK", request.to_string())
                } else if path.ends_with("/vouch") && head.starts_with("POST ") {
                    ("200 OK", r#"{"prompt":"wrong","model":"opus"}"#.to_owned())
                } else if path == "/api/machine/claim" && !handed && request.get("request_id").is_none() {
                    handed = true;
                    ("200 OK", request.to_string())
                } else if path == "/api/machine/claim" {
                    ("204 No Content", String::new())
                } else if path.ends_with("/finish") {
                    (finish, String::new())
                } else if path == "/api/machine/heartbeat" {
                    ("200 OK", "{\"ok\":true}".to_owned())
                } else {
                    ("404 Not Found", String::new())
                };
                let _ = stream.write_all(
                    format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}", reply.len())
                        .as_bytes(),
                );
            }
        });
        Self { port, calls, stop, thread: Some(thread) }
    }
    fn calls(&self) -> Vec<(String, Value)> {
        self.calls.lock().unwrap().clone()
    }
}
impl Drop for FakeServer {
    fn drop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

#[test]
fn signer_get_has_no_body_and_returns_json() {
    let me = json!({"user_id":"test","machine_id":SESSION});
    let server = FakeServer::start(me.clone(), "204 No Content");
    let origin = http::Origin::parse(&format!("http://127.0.0.1:{}", server.port)).unwrap();
    assert_eq!(http::get(&origin, "/api/machine/me", "test").unwrap(), me);
    assert!(http::get(&origin, "/api/machine/signer-offers", "test").is_err());
}

/// 2026-12-17 (Codex review of stage 2): while one request runs headless (`claude -p` blocks the loop for up
/// to an hour), the heartbeats must keep EVERY watched request alive, not only the blocking one. Before the fix
/// the side thread sent only the headless request, so a run watched in a hidden console lost its lease after
/// 15 minutes and the inbox called it stale. Here a run is watched (a busy session of this test process), the
/// fake server hands out a second request, a fake Claude (PowerShell 7, as on both PCs) takes 3 seconds,
/// and the side thread beats every 0.3 seconds: every heartbeat after the claim must carry both requests.
const WATCHED: &str = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const WATCHED_SESSION: &str = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
/// A receiver (headless form, capacity 2) talking to the fake server on `port`, that already watches one run
/// in a hidden console whose Claude (this test process) is busy. The fake Claude is `fake-claude.ps1` in `tmp`.
fn receiver_watching_one_run(tmp: &Temp, port: u16) -> receiver::Receiver {
    let config = json!({
        "url": format!("http://127.0.0.1:{port}"), "claude_path": tmp.join("fake-claude.ps1"),
        "working_directory": tmp.path, "remote_control": false, "in_app": false, "run_in_desktop": false,
        "open_in_desktop": false, "max_parallel": 2
    });
    fs::write(tmp.join("config.json"), config.to_string()).unwrap();
    winapi::write_protected(&tmp.join("key.dpapi"), &format!("xbm_{}", "x".repeat(43))).unwrap();
    let home = tmp.join("home");
    fs::create_dir_all(home.join("sessions")).unwrap();
    let pid = std::process::id();
    fs::write(
        home.join(format!("sessions/{pid}.json")),
        json!({"pid": pid, "procStart": winapi::process_stamp(pid).unwrap(), "sessionId": WATCHED_SESSION,
            "status": "busy", "entrypoint": "cli", "cwd": tmp.path})
        .to_string(),
    )
    .unwrap();
    let mut watched =
        runs::base(&rec(json!({"id": WATCHED, "claude_session_id": WATCHED_SESSION})), "remote", now_ms(), vec![]);
    put(&mut watched, "remote_pid", pid.to_string());
    save_records(&tmp.join("desktop-runs.json"), &[watched]).unwrap();
    receiver::Receiver::load(tmp.path.clone(), home).unwrap()
}
#[test]
fn headless_run_keeps_every_watched_lease_alive() {
    const BLOCKING: &str = "cccccccc-3333-4333-8333-cccccccccccc";
    const BLOCKING_SESSION: &str = "dddddddd-4444-4444-8444-dddddddddddd";
    let tmp = Temp::new();
    let probe = rec(json!({}));
    if claude::pwsh(&probe).is_none() {
        eprintln!("skipped: PowerShell 7 (pwsh.exe) was not found on this PC");
        return;
    }
    let server = FakeServer::start(
        json!({"id": BLOCKING, "prompt": "test only", "model": "haiku", "effort": "low", "goal": {"title": "heartbeat test"}}),
        "204 No Content",
    );
    fs::write(
        tmp.join("fake-claude.ps1"),
        format!("Start-Sleep -Seconds 3\n'{{\"result\":\"heartbeat test done\",\"is_error\":false,\"session_id\":\"{BLOCKING_SESSION}\"}}'\n"),
    )
    .unwrap();
    let mut receiver = receiver_watching_one_run(&tmp, server.port);
    receiver.beat_every = Duration::from_millis(300);
    assert!(receiver.cycle(false));

    let calls = server.calls();
    let paths: Vec<&str> = calls.iter().map(|(p, _)| p.as_str()).collect();
    let claim = paths.iter().position(|p| *p == "/api/machine/claim").expect("claimed");
    assert_eq!(calls[claim].1, json!({"running": 1, "capacity": 2}));
    // The cycle's own heartbeat before the claim carries the watched run.
    assert!(calls[..claim].iter().any(|(p, b)| p == "/api/machine/heartbeat" && b["ids"] == json!([WATCHED])));
    let during: Vec<&Value> =
        calls[claim..].iter().filter(|(p, _)| p == "/api/machine/heartbeat").map(|(_, b)| b).collect();
    assert!(during.len() >= 3, "heartbeats while the headless run blocked: {}", during.len());
    for body in &during {
        assert_eq!(body["ids"], json!([WATCHED, BLOCKING]));
        assert_eq!(body["running"], json!(2));
    }
    let finish = format!("/api/machine/requests/{BLOCKING}/finish");
    let sent = calls.iter().find(|(p, _)| *p == finish).expect("finished");
    assert_eq!(sent.1["status"], "done");
    assert_eq!(sent.1["claude_session_id"], BLOCKING_SESSION);
    // The watched run is still watched (its Claude is busy), and no finish was sent for it.
    assert!(!paths.iter().any(|p| p.contains(WATCHED)));
    assert_eq!(receiver.read_runs().unwrap().len(), 1);
    // 2026-12-21: after a headless run the cycle ends without claiming again (the watched runs come first).
    assert_eq!(paths.iter().filter(|p| **p == "/api/machine/claim").count(), 1);
}
/// 2026-12-21: the claim of the receiver itself, against the local fake server: a request, then nothing waits;
/// each claim carries the count it is given. An answer without an id is an error (the cycle fails, as before).
#[test]
fn the_receiver_claims_a_request_then_hears_that_nothing_waits() {
    use crate::receiver::{Claimed, Claims};
    const QUEUED: &str = "cccccccc-3333-4333-8333-cccccccccccc";
    let tmp = Temp::new();
    let server = FakeServer::start(json!({"id": QUEUED, "prompt": "test only"}), "204 No Content");
    let mut receiver = receiver_watching_one_run(&tmp, server.port);
    assert!(matches!(receiver.claim(1).unwrap(), Claimed::Request(r) if s(&r, "id") == QUEUED));
    assert!(matches!(receiver.claim(2).unwrap(), Claimed::Nothing));
    let bodies: Vec<Value> =
        server.calls().into_iter().filter(|(p, _)| p == "/api/machine/claim").map(|(_, b)| b).collect();
    assert_eq!(bodies, [json!({"running": 1, "capacity": 2}), json!({"running": 2, "capacity": 2})]);
    let other = Temp::new();
    let no_id = FakeServer::start(json!({"prompt": "test only"}), "204 No Content");
    let mut receiver = receiver_watching_one_run(&other, no_id.port);
    assert!(receiver.claim(1).is_err());
}

#[test]
fn vouch_get_post_and_launch_only_on_match() {
    const ID: &str = "cccccccc-3333-4333-8333-cccccccccccc";
    for matches in [false, true] {
        let tmp = Temp::new();
        let draft = json!({"request_id":ID,"kind":"request","goal_id":WATCHED,"goal_title":"renamed",
            "text":if matches {"local words  \r\n"} else {"wrong"},"model":"haiku","effort":null,"updated_at":"revision"});
        let server = FakeServer::start(draft, "204 No Content");
        let mut receiver = receiver_watching_one_run(&tmp, server.port);
        let config = &mut receiver.config;
        put(config, "require_signature", true);
        put(config, "vouch", true);
        put(config, "in_app", true);
        put(config, "unsigned_box", true);
        let shell = claude::pwsh(config).or_else(check::windows_powershell).unwrap();
        put(config, "pwsh_path", shell.to_string_lossy().as_ref());
        fs::write(tmp.join("config.json"), serde_json::to_vec(config).unwrap()).unwrap();
        fs::write(tmp.join("fake-claude.ps1"), format!(
            "if (($args -join ' ') -notlike '*vouch-run-settings.json*--model haiku*local words*' -or ($args -join ' ') -like '*wrong*') {{exit 1}}\n'{{\"result\":\"ran\",\"is_error\":false,\"session_id\":\"{SESSION}\"}}'\n"
        )).unwrap();
        let prompt = format!("照合OK\n依頼: {ID}\n種類: 依頼\nゴール: {WATCHED} local\nモデル: haiku\neffort: なし\n危ない操作: なし\n本文ここから\nlocal words\n本文ここまで");
        vouch::hook(&tmp.path, json!({"prompt":prompt}).to_string().as_bytes(), now_ms());
        assert!(receiver.cycle(true));
        assert!(!tmp.join("vouch-window.json").exists());
        assert!(vouch::waiting(&tmp.path, now_ms()).is_empty());
        let calls = server.calls();
        let path = format!("/api/machine/requests/{ID}/vouch");
        let vouches: Vec<_> = calls.iter().filter(|(p, _)| *p == path).map(|(_, b)| b).collect();
        assert_eq!(vouches[0], &Value::Null);
        let log = fs::read_to_string(tmp.join("receiver.log")).unwrap();
        let finish = calls.iter().find(|(p, _)| p.ends_with("/finish"));
        if matches {
            assert_eq!(vouches.len(), 2);
            assert_eq!(vouches[1], &json!({"updated_at":"revision","running":1,"capacity":2,"box":true}));
            assert_eq!(finish.unwrap().1["result"], "ran");
            assert!(log.contains("Vouched request taken.") && !log.contains("In-app"));
            assert_eq!(read_json(&tmp.join(vouch::SESSIONS)).unwrap()[ID], SESSION);
            assert!(!tmp.join("signed-sessions.json").exists());
        } else {
            assert_eq!(vouches.len(), 1);
            assert!(finish.is_none());
            assert!(log.contains("Vouch does not match; left for signing.") && !log.contains("Request started."));
            assert!(calls.iter().any(|(p, _)| p == "/api/machine/claim"));
        }
    }
}
/// 2026-12-17 (review of the fix above): a result that cannot be sent yet (the server answers 503) ends every
/// cycle early. The heartbeat used to come after that point, so the other watched runs went stale in 15 minutes
/// while one finish kept failing. Now it comes first. (No PowerShell needed: nothing is claimed.)
#[test]
fn a_result_that_cannot_be_sent_does_not_stop_the_other_heartbeats() {
    const STUCK: &str = "eeeeeeee-5555-4555-8555-eeeeeeeeeeee";
    let tmp = Temp::new();
    let server = FakeServer::start(json!({}), "503 Service Unavailable");
    let mut receiver = receiver_watching_one_run(&tmp, server.port);
    let payload = payload("done", "ok", "ffffffff-6666-4666-8666-ffffffffffff", None);
    winapi::write_protected(&tmp.join("finish.dpapi"), &json!({"id": STUCK, "payload": payload}).to_string()).unwrap();
    assert!(!receiver.cycle(false));
    let calls = server.calls();
    let paths: Vec<&str> = calls.iter().map(|(p, _)| p.as_str()).collect();
    assert!(paths.contains(&format!("/api/machine/requests/{STUCK}/finish").as_str()));
    assert!(!paths.contains(&"/api/machine/claim"));
    let beats: Vec<&Value> = calls.iter().filter(|(p, _)| p == "/api/machine/heartbeat").map(|(_, b)| b).collect();
    assert_eq!(beats.len(), 1);
    assert_eq!(beats[0]["ids"], json!([WATCHED]));
    assert!(tmp.join("finish.dpapi").exists(), "the result is kept to retry");
}
/// 2026-12-18: on a PC without the Claude desktop app, opening `claude://resume` after a request made Windows show
/// a dialog every time (seen in Windows Sandbox with receiver 0.2.1). The app is checked first, and when it is
/// missing nothing is opened at all; the log line says so.
#[test]
fn the_desktop_app_is_not_opened_when_it_is_missing() {
    let mut opened = false;
    let note = receiver::open_in_desktop(
        || false,
        || {
            opened = true;
            Ok(())
        },
    );
    assert_eq!(note, "Desktop app not installed; not opened.");
    assert!(!opened, "nothing may be opened when the app is missing");
    assert_eq!(receiver::open_in_desktop(|| true, || Ok(())), "Opened in desktop app.");
    assert_eq!(receiver::open_in_desktop(|| true, || Err(())), "Desktop app open failed.");
    // Every line it returns is one receiver.log accepts (the log drops any other text).
    let tmp = Temp::new();
    let mut log = receiver::Log::new(&tmp.path);
    for line in ["Desktop app not installed; not opened.", "Opened in desktop app.", "Desktop app open failed."] {
        let before = log.revision;
        log.write(line);
        assert_eq!(log.revision, before + 1, "{line}");
    }
}
/// The box end to end except for the hidden console (it starts this program, which is the test runner here): a claim
/// without a signature, the job with a stand-in for Claude Code, the result, and a reply to the same conversation.
#[test]
fn a_box_request_runs_with_its_limits_and_goes_on_with_a_reply() {
    const BOXED: &str = "cccccccc-3333-4333-8333-cccccccccccc";
    let tmp = Temp::new();
    if claude::pwsh(&rec(json!({}))).is_none() {
        eprintln!("skipped: PowerShell 7 (pwsh.exe) was not found on this PC");
        return;
    }
    // Answers with its own folder and arguments.
    fs::write(
        tmp.join("fake-claude.ps1"),
        format!("[Console]::OutputEncoding = [Text.Encoding]::UTF8\n$said = \"$(Get-Location)`n$($args -join ' ')\"\nSet-Content -LiteralPath note.txt -Value x\n@{{result=$said;is_error=$false;session_id='{SESSION}'}} | ConvertTo-Json -Compress\n"),
    )
    .unwrap();
    let config = json!({"claude_path": tmp.join("fake-claude.ps1"), "require_signature": true, "unsigned_box": true});
    fs::write(tmp.join("config.json"), config.to_string()).unwrap();
    let mut claim = json!({"id": BOXED, "box": true, "prompt": "test only", "model": "haiku", "effort": "low", "goal": {"title": "t"}});
    for resumed in [false, true] {
        if resumed {
            claim["claude_session_id"] = json!(SESSION);
        }
        let request = signing::dispatch(&tmp.path, rec(claim.clone()), |r| r).unwrap();
        let settings = claude::settings_file(&tmp.path).unwrap();
        let folder = tmp.join("box").join(BOXED);
        fs::create_dir_all(&folder).unwrap();
        let path = tmp.join("box-job-test.dpapi");
        let job = json!({"id": BOXED, "claude": tmp.join("fake-claude.ps1"), "args": safebox::args(&request, &settings)});
        winapi::write_protected(&path, &job.to_string()).unwrap();
        assert_eq!(safebox::job(&tmp.path, &path), Ok(0));
        assert!(!path.exists(), "the job file goes before Claude starts");
        let run = runs::base(&request, "box", now_ms(), vec![]);
        let got = safebox::poll(&tmp.path, &run, "", now_ms()).unwrap().expect("finished");
        assert_eq!(got["status"], "done", "{got}");
        let said = got["result"].as_str().unwrap();
        let mut lines = said.lines();
        assert!(lines.next().unwrap().ends_with(&format!("\\box\\{BOXED}")), "{said}");
        assert!(lines.next().unwrap().contains("--restricted --safe-mode --strict-mcp-config"), "{said}");
        assert_eq!(said.contains(&format!("--resume {SESSION}")), resumed, "{said}");
        assert!(said.contains("【箱に残したファイル】1 個"), "{said}");
        safebox::remember(&tmp.path, BOXED, &got);
        safebox::finished(&tmp.path, BOXED);
    }
    // A job file that is not for a request ID never names a folder or a file.
    let path = tmp.join("box-job-test.dpapi");
    winapi::write_protected(&path, &json!({"id": "..\\outside", "claude": "x", "args": []}).to_string()).unwrap();
    assert!(safebox::job(&tmp.path, &path).is_err());
}
/// When the box cannot start (here: this test runner is not the receiver's program, and Claude Code is missing) the
/// request fails with the reason; it is never run the usual way.
#[test]
fn a_box_that_cannot_start_fails_the_request() {
    const BOXED: &str = "cccccccc-3333-4333-8333-cccccccccccc";
    let tmp = Temp::new();
    let server = FakeServer::start(json!({"id": BOXED, "box": true, "prompt": "test only", "goal": {"title": "t"}}), "204 No Content");
    let mut receiver = receiver_watching_one_run(&tmp, server.port);
    let mut config = read_record(&tmp.join("config.json")).unwrap();
    put(&mut config, "require_signature", true);
    put(&mut config, "unsigned_box", true);
    fs::write(tmp.join("config.json"), Value::Object(config).to_string()).unwrap();
    // A file where the box folder belongs.
    fs::write(tmp.join("box"), "x").unwrap();
    assert!(receiver.cycle(false));
    let calls = server.calls();
    let claim = calls.iter().find(|(p, _)| p == "/api/machine/claim").expect("claimed");
    assert_eq!(claim.1, json!({"running": 1, "capacity": 2, "box": true}));
    let finish = format!("/api/machine/requests/{BOXED}/finish");
    let sent = calls.iter().find(|(p, _)| *p == finish).expect("finished");
    assert_eq!((sent.1["status"].as_str(), sent.1["error"].as_str()), (Some("failed"), Some(safebox::UNAVAILABLE)));
    assert_eq!(receiver.read_runs().unwrap().len(), 1, "only the run watched before");
    let log = fs::read_to_string(tmp.join("receiver.log")).unwrap();
    assert!(log.contains("Box run unavailable; not started.") && !log.contains("Request started."), "{log}");
}
