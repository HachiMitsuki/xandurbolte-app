use crate::{util::*, winapi};
use std::{
    env, fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    time::SystemTime,
};

pub fn home() -> PathBuf {
    // The user's home folder: USERPROFILE on Windows, HOME on macOS.
    let user = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env::var_os(user).unwrap_or_default()).join(".claude"))
}
pub fn entries(home: &Path, entrypoint: &str) -> Result<Vec<Record>> {
    let dir = home.join("sessions");
    if !dir.is_dir() {
        return Ok(vec![]);
    }
    let mut result = Vec::new();
    for path in files(&dir)? {
        if path.extension().and_then(|v| v.to_str()) != Some("json") {
            continue;
        }
        let Ok(e) = read_record(&path) else {
            continue;
        };
        if !entrypoint.is_empty() && s(&e, "entrypoint") != entrypoint {
            continue;
        }
        if entrypoint == "claude-desktop" && !s(&e, "hostSessionId").to_ascii_lowercase().starts_with("local_") {
            continue;
        }
        let pid = l(&e, "pid");
        if pid <= 0 || pid > u32::MAX as i64 || !winapi::process_alive(pid as u32) {
            continue;
        }
        if !s(&e, "procStart").is_empty()
            && winapi::process_stamp(pid as u32).is_some_and(|stamp| stamp != s(&e, "procStart"))
        {
            continue;
        }
        result.push(e);
    }
    Ok(result)
}
pub fn full_login(home: &Path, now: i64) -> bool {
    let Ok(raw) = fs::read_to_string(home.join(".credentials.json")) else {
        return false;
    };
    let raw = Secret(raw);
    let Ok(mut v) = serde_json::from_str::<serde_json::Value>(raw.0.trim_start_matches('\u{feff}')) else {
        return false;
    };
    let oauth = &v["claudeAiOauth"];
    let present = oauth["refreshToken"].as_str().is_some_and(|s| !s.is_empty());
    let expiry = &oauth["refreshTokenExpiresAt"];
    let until = match expiry {
        serde_json::Value::Null => Some(0),
        serde_json::Value::Number(_) => Some(long(expiry)),
        serde_json::Value::String(s) if s.trim().is_empty() => Some(0),
        serde_json::Value::String(s) => {
            s.trim().parse::<f64>().ok().filter(|n| n.is_finite()).map(|n| n.round_ties_even() as i64)
        }
        serde_json::Value::Bool(b) => Some(i64::from(*b)),
        _ => None,
    };
    // Wipe parsed credential strings as well as the input buffer.
    fn wipe(v: &mut serde_json::Value) {
        match v {
            serde_json::Value::String(s) => {
                drop(Secret(std::mem::take(s)));
            }
            serde_json::Value::Array(a) => a.iter_mut().for_each(wipe),
            serde_json::Value::Object(o) => o.values_mut().for_each(wipe),
            _ => {}
        }
    }
    wipe(&mut v);
    present && until.is_some_and(|until| until <= 0 || until > now)
}
pub fn read_reply(home: &Path, session: &str, since: i64) -> Result<Option<String>> {
    let projects = home.join("projects");
    let mut path = None;
    for folder in files(&projects)? {
        if !folder.is_dir() {
            continue;
        }
        let candidate = folder.join(format!("{session}.jsonl"));
        if candidate.is_file() {
            path = Some(candidate);
            break;
        }
    }
    let Some(path) = path else {
        return Ok(None);
    };
    let mut reader = BufReader::new(fs::File::open(path).map_err(|_| ())?);
    let mut reply = None;
    let mut raw = Vec::new();
    loop {
        raw.clear();
        if reader.read_until(b'\n', &mut raw).map_err(|_| ())? == 0 {
            break;
        }
        // Like PowerShell's ReadAllLines: bytes that are not UTF-8 are replaced, never fatal (a line
        // being written at this moment must not make the whole transcript unreadable).
        let decoded = String::from_utf8_lossy(&raw);
        let line = decoded.trim_end_matches(['\n', '\r']);
        if !line.contains("\"type\":\"assistant\"") {
            continue;
        }
        let Some(timestamp) = line.split_once("\"timestamp\":\"").and_then(|(_, s)| s.split_once('"').map(|(s, _)| s))
        else {
            continue;
        };
        if !parse_time(timestamp).is_some_and(|at| at >= since) {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        let Some(content) = v["message"]["content"].as_array() else {
            continue;
        };
        let text = content
            .iter()
            .filter(|v| v["type"].as_str().is_some_and(|s| s.eq_ignore_ascii_case("text")))
            .map(|v| scalar_string(&v["text"]))
            .collect::<Vec<_>>()
            .join("\r\n");
        if !text.trim().is_empty() {
            reply = Some(text.trim().to_owned());
        }
    }
    Ok(reply)
}
/// The folder a conversation was started in, read from its transcript (each line carries `cwd`). A reply resumes the
/// conversation (`--resume`), which Claude Code looks up by the folder it runs in, so a reply must run there again:
/// the per-request worktree for a request that ran in one, the working folder for one that ran before worktrees.
/// None when the transcript is not on this PC or names no folder.
pub fn session_cwd(home: &Path, session: &str) -> Option<String> {
    if !uuid(session) {
        return None;
    }
    let path = files(&home.join("projects"))
        .ok()?
        .into_iter()
        .filter(|f| f.is_dir())
        .map(|f| f.join(format!("{session}.jsonl")))
        .find(|p| p.is_file())?;
    let reader = BufReader::new(fs::File::open(path).ok()?);
    for line in reader.split(b'\n').take(400) {
        let line = line.ok()?;
        let Ok(v) = serde_json::from_slice::<serde_json::Value>(&line) else {
            continue;
        };
        if let Some(cwd) = v["cwd"].as_str().filter(|c| !c.is_empty()) {
            return Some(cwd.to_owned());
        }
    }
    None
}
/// The Claude desktop app is only supported on Windows; on macOS there is no app store to look in.
#[cfg(target_os = "macos")]
pub fn app_stores() -> Vec<PathBuf> {
    Vec::new()
}
#[cfg(windows)]
pub fn app_stores() -> Vec<PathBuf> {
    let mut stores =
        vec![PathBuf::from(env::var_os("APPDATA").unwrap_or_default()).join("Claude").join("claude-code-sessions")];
    let packaged = PathBuf::from(env::var_os("LOCALAPPDATA").unwrap_or_default()).join("Claude-Data");
    if let Ok(dirs) = files(&packaged) {
        stores.extend(dirs.into_iter().filter(|p| p.is_dir()).map(|p| p.join("claude-code-sessions")));
    }
    stores
}
pub fn find_app_session(stores: &[PathBuf], session: &str) -> Result<Option<String>> {
    if !uuid(session) {
        return Ok(None);
    }
    let mut found = None;
    let mut newest = SystemTime::UNIX_EPOCH;
    for store in stores {
        if !store.is_dir() {
            continue;
        }
        let mut pending = vec![store.clone()];
        while let Some(dir) = pending.pop() {
            for path in files(&dir)? {
                if path.is_dir() {
                    if !fs::symlink_metadata(&path).map_err(|_| ())?.file_type().is_symlink() {
                        pending.push(path);
                    }
                    continue;
                }
                let name = path.file_name().unwrap_or_default().to_string_lossy();
                if !name.to_ascii_lowercase().starts_with("local_") || !name.to_ascii_lowercase().ends_with(".json") {
                    continue;
                }
                let Ok(meta) = read_record(&path) else {
                    continue;
                };
                let Ok(at) = fs::metadata(&path).and_then(|m| m.modified()) else {
                    continue;
                };
                if !yes(&meta, "isArchived")
                    && s(&meta, "cliSessionId") == session
                    && app_session(s(&meta, "sessionId"))
                    && at > newest
                {
                    newest = at;
                    found = Some(s(&meta, "sessionId").to_owned());
                }
            }
        }
    }
    Ok(found)
}
