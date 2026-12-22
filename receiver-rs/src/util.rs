use serde_json::{json, Map, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

pub type Record = Map<String, Value>;
pub type Result<T> = std::result::Result<T, ()>;
pub const MARKER: &str = "【返事待ち】";
pub const WAIT_NOTE: &str =
    "アプリの会話が、答えを待ったまま閉じられました。続きは、この依頼への返事で送ってください。";
pub fn record(v: Value) -> Result<Record> {
    v.as_object().cloned().ok_or(())
}
pub fn s<'a>(v: &'a Record, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}
pub fn number(v: &Value) -> f64 {
    v.as_f64().or_else(|| v.as_str()?.trim().parse().ok()).unwrap_or(0.0)
}
pub fn n(v: &Record, k: &str) -> f64 {
    v.get(k).map(number).unwrap_or(0.0)
}
pub fn long(v: &Value) -> i64 {
    v.as_i64().unwrap_or_else(|| number(v).round_ties_even() as i64)
}
pub fn l(v: &Record, k: &str) -> i64 {
    v.get(k).map(long).unwrap_or(0)
}
pub fn yes(v: &Record, k: &str) -> bool {
    v.get(k) == Some(&Value::Bool(true))
}
pub fn put(v: &mut Record, k: &str, value: impl Into<Value>) {
    v.insert(k.into(), value.into());
}
pub fn scalar_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        Value::Number(n) if n.is_f64() => n.as_f64().unwrap_or_default().to_string(),
        _ => v.to_string(),
    }
}
pub fn read_json(path: &Path) -> Result<Value> {
    let t = fs::read_to_string(path).map_err(|_| ())?;
    serde_json::from_str(t.trim_start_matches('\u{feff}')).map_err(|_| ())
}
pub fn read_record(path: &Path) -> Result<Record> {
    record(read_json(path)?)
}
pub fn suffix(path: &Path, ending: &str) -> PathBuf {
    let mut p = path.as_os_str().to_owned();
    p.push(ending);
    p.into()
}
pub fn atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let tmp = suffix(path, ".tmp");
    fs::write(&tmp, bytes).map_err(|_| ())?;
    crate::winapi::move_file(&tmp, path, true)
}
/// Starts no console window for a child program (Windows only; macOS has no console windows to hide).
pub fn no_window(cmd: &mut std::process::Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = cmd;
}
pub fn save_records(path: &Path, records: &[Record]) -> Result<()> {
    atomic(path, &serde_json::to_vec(records).map_err(|_| ())?)
}
pub fn list(v: Value) -> Vec<Record> {
    match v {
        Value::Array(a) => a.into_iter().filter_map(|v| record(v).ok()).collect(),
        Value::Object(m) => vec![m],
        _ => vec![],
    }
}
pub fn files(path: &Path) -> Result<Vec<PathBuf>> {
    fs::read_dir(path).map_err(|_| ())?.map(|e| e.map(|e| e.path()).map_err(|_| ())).collect()
}
pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as i64
}
pub fn token(t: &str, max: usize) -> bool {
    !t.is_empty() && t.len() <= max && t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
pub fn uuid(t: &str) -> bool {
    t.len() == 36
        && t.bytes()
            .enumerate()
            .all(|(i, b)| if [8, 13, 18, 23].contains(&i) { b == b'-' } else { b.is_ascii_hexdigit() })
}
/// A request's conversation ID is either empty (a new conversation) or a UUID (a reply that resumes one). The ID
/// follows `--resume` / `resume` on the AI's command line, so anything else (such as `--dangerously-skip-permissions`)
/// is never passed: the request fails with BAD_SESSION before the AI starts (2026-12-19; the server also accepts and
/// hands out only UUIDs).
pub fn session_ok(t: &str) -> bool {
    t.is_empty() || uuid(t)
}
pub const BAD_SESSION: &str = "The conversation ID is not a UUID, so the reply was not run.";
/// A claimed request whose conversation ID is there but not a string (a number, a list...) would read as empty
/// (`s`) and start a new conversation. It is turned into a text that is not a UUID, so every way of running it
/// (in-app and hidden console refuse it, headless fails with BAD_SESSION) treats it like any other bad ID.
pub fn mark_bad_session(request: &mut Record) {
    if request.get("claude_session_id").is_some_and(|v| !v.is_null() && !v.is_string()) {
        put(request, "claude_session_id", "not-a-string");
    }
}
pub fn inapp_id(t: &str) -> bool {
    token(t, 80)
}
pub fn task_id(t: &str) -> bool {
    t.strip_prefix("xandurbolte-").is_some_and(|v| {
        !v.is_empty()
            && v.len() <= 52
            && v.bytes().enumerate().all(|(i, b)| b.is_ascii_lowercase() || b.is_ascii_digit() || (i > 0 && b == b'-'))
    })
}
pub fn app_session(t: &str) -> bool {
    t.strip_prefix("local_").is_some_and(|v| v.len() == 36 && v.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'))
}
pub fn machine_key(t: &str) -> bool {
    t.strip_prefix("xbm_").is_some_and(|v| v.len() == 43 && token(v, 43))
}
// Models the in-app path can run: the Claude app has one scheduled task per model, and there is none for haiku.
pub fn model(t: &str) -> bool {
    matches!(t, "sonnet" | "opus" | "fable")
}
// Models passed to Claude Code as --model (an alias that follows the latest version). The same list as the
// server (src/shared/claude-requests.ts) and the PowerShell receiver. Anything else keeps Claude Code's default.
pub fn cli_model(t: &str) -> bool {
    t == "haiku" || model(t)
}
// How hard Claude thinks, passed as --effort. A request without it (or made before the field) passes nothing,
// so Claude Code's own setting stays in charge, as before.
pub fn effort(t: &str) -> bool {
    matches!(t, "low" | "medium" | "high" | "xhigh")
}
pub fn limit_text(t: &str, max: usize) -> String {
    t.chars().take(max).collect()
}
/// Unicode Cc, Cf, Zl and Zp (including supplementary-plane format characters): characters that are not seen but can
/// break a line or turn the text around. Used for window names and, since 2026-12-19, to refuse a check command.
pub fn invisible(c: char) -> bool {
    c.is_control()
        || matches!(c as u32,
        0xad|0x600..=0x605|0x61c|0x6dd|0x70f|0x890..=0x891|0x8e2|0x180e|0x200b..=0x200f|
        0x2028..=0x202e|0x2060..=0x2064|0x2066..=0x206f|0xfeff|0xfff9..=0xfffb|0x110bd|0x110cd|
        0x13430..=0x1343f|0x1bca0..=0x1bca3|0x1d173..=0x1d17a|0xe0001|0xe0020..=0xe007f)
}
pub fn clean_title(t: &str) -> String {
    let text: String = t.chars().filter(|&c| !invisible(c)).collect();
    limit_text(text.trim(), 80)
}
pub fn title(r: &Record) -> String {
    r.get("goal").and_then(|g| g.get("title")).and_then(Value::as_str).map(clean_title).unwrap_or_default()
}
pub fn remote_name(r: &Record) -> String {
    let mut t = title(r);
    if t.is_empty() {
        t = format!("Claude {}", limit_text(s(r, "id"), 8));
    }
    format!("【Xandurbolte】{t}")
}
pub fn sanitize(t: &str, key: &str) -> String {
    let t = if key.is_empty() { t.to_owned() } else { t.replace(key, "[redacted]") };
    t.replace('\0', "")
}
pub fn waiting(t: &str) -> bool {
    t.trim_end().rsplit('\n').next().unwrap_or("").trim() == MARKER
}
pub fn payload(status: &str, result: &str, session: &str, error: Option<&str>) -> Value {
    json!({"status":status,"result":result,"claude_session_id":if session.is_empty() {Value::Null} else {json!(session)},"error":error})
}
pub fn failed(session: &str, error: &str) -> Value {
    payload("failed", "", session, Some(error))
}
pub fn normalize_payload(p: &Value) -> Value {
    let mut v = payload(
        p["status"].as_str().unwrap_or("failed"),
        p["result"].as_str().unwrap_or(""),
        p["claude_session_id"].as_str().unwrap_or(""),
        p["error"].as_str(),
    );
    // The check result (stage 4) rides along only in its known shape; a failed check only with a failed status.
    let check = &p["check"];
    let status = check["status"].as_str().filter(|s| matches!(*s, "passed" | "failed"));
    let attempts = check["attempts"].as_i64().filter(|n| (1..=9).contains(n));
    if let (Some(status), Some(attempts)) = (status, attempts) {
        if status == "passed" || v["status"] == "failed" {
            v["check"] =
                json!({"status": status, "output": limit_text(check["output"].as_str().unwrap_or(""), 4000), "attempts": attempts});
        }
    }
    v
}
/// Adds a check result to a payload. A failed check turns the payload into a failure that keeps Claude's reply.
pub fn with_check(p: &Value, passed: bool, output: &str, attempts: i64, error: &str) -> Value {
    let base = if passed {
        p.clone()
    } else {
        payload("failed", p["result"].as_str().unwrap_or(""), p["claude_session_id"].as_str().unwrap_or(""), Some(error))
    };
    let mut v = normalize_payload(&base);
    v["check"] = json!({"status": if passed {"passed"} else {"failed"}, "output": limit_text(output, 4000), "attempts": attempts});
    v
}
pub fn escape(t: &str) -> String {
    let mut out = String::new();
    for b in t.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

// Gregorian conversion, independent of locale, time zone and additional crates.
fn civil(days: i64) -> (i64, i64, i64) {
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let mut y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    y += i64::from(m <= 2);
    (y, m, d)
}
pub fn format_ticks(ticks: i64) -> String {
    let seconds = ticks.div_euclid(10_000_000);
    let (y, m, d) = civil(seconds.div_euclid(86400));
    let sod = seconds.rem_euclid(86400);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:07}Z",
        sod / 3600,
        sod / 60 % 60,
        sod % 60,
        ticks.rem_euclid(10_000_000)
    )
}
pub fn utc_now() -> String {
    format_ticks((SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos() / 100) as i64)
}
pub fn parse_time(t: &str) -> Option<i64> {
    let b = t.as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let part = |a, z| t.get(a..z)?.parse::<i64>().ok();
    let (year, m, d, h, min, sec) =
        (part(0, 4)?, part(5, 7)?, part(8, 10)?, part(11, 13)?, part(14, 16)?, part(17, 19)?);
    if year < 1 || h < 0 || min < 0 || sec < 0 {
        return None;
    }
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let months = [31, if leap { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if !(1..=12).contains(&m) || d < 1 || d > months[(m - 1) as usize] || h > 23 || min > 59 || sec > 59 {
        return None;
    }
    let mut pos = 19;
    let mut ms = 0;
    if b.get(pos) == Some(&b'.') {
        pos += 1;
        let start = pos;
        while b.get(pos).is_some_and(u8::is_ascii_digit) {
            if pos - start < 3 {
                ms = ms * 10 + (b[pos] - b'0') as i64;
            }
            pos += 1;
        }
        if pos == start {
            return None;
        }
        for _ in pos - start..3 {
            ms *= 10;
        }
    }
    let offset = match b.get(pos) {
        Some(b'Z') if pos + 1 == b.len() => 0,
        Some(sign @ (b'+' | b'-')) if pos + 6 == b.len() && b[pos + 3] == b':' => {
            let hh = part(pos + 1, pos + 3)?;
            let mm = part(pos + 4, pos + 6)?;
            if hh > 14 || mm > 59 {
                return None;
            }
            (hh * 60 + mm) * 60 * if *sign == b'+' { 1 } else { -1 }
        }
        _ => return None,
    };
    let y = year - i64::from(m <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = m + if m > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    Some(
        ((era * 146097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719468) * 86400 + h * 3600 + min * 60 + sec - offset)
            * 1000
            + ms,
    )
}
#[cfg(windows)] // only the Windows mutex name needs it
pub fn fnv_path(path: &Path) -> u64 {
    // FNV-1a over UTF-8 bytes of the lowercase absolute path.
    path.to_string_lossy()
        .to_lowercase()
        .bytes()
        .fold(0xcbf29ce484222325, |h, b| (h ^ b as u64).wrapping_mul(0x100000001b3))
}

pub struct Secret(pub String);
impl Drop for Secret {
    fn drop(&mut self) {
        unsafe {
            for b in self.0.as_bytes_mut() {
                std::ptr::write_volatile(b, 0);
            }
        }
    }
}
