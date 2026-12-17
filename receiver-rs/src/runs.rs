use crate::{sessions, util::*, winapi};
use serde_json::{json, Value};
use std::{fs, path::Path};

pub fn read(path: &Path) -> Result<(Vec<Record>, bool)> {
    if !path.is_file() {
        return Ok((vec![], false));
    }
    let text = fs::read_to_string(path).map_err(|_| ())?;
    // An empty file reads as no runs in PowerShell (ConvertFrom-Json gives nothing), not as a broken file.
    if text.trim_start_matches('\u{feff}').trim().is_empty() {
        return Ok((vec![], false));
    }
    let Ok(value) = serde_json::from_str(text.trim_start_matches('\u{feff}')) else {
        if let Ok(id) = winapi::unique() {
            let _ = winapi::move_file(path, &suffix(path, &format!(".bad-{id}")), false);
        }
        return Ok((vec![], true));
    };
    Ok((
        list(value)
            .into_iter()
            .filter(|r| {
                r.get("id").is_some_and(Value::is_string)
                    && r.get("session").is_some_and(Value::is_string)
                    && (s(r, "session").is_empty() || uuid(s(r, "session")))
            })
            .collect(),
        false,
    ))
}
pub fn read_kept(path: &Path) -> Vec<Record> {
    read_json(path)
        .map(list)
        .unwrap_or_default()
        .into_iter()
        .filter(|r| uuid(s(r, "session")) && l(r, "launcher_pid") > 0)
        .collect()
}
pub fn base(request: &Record, kind: &str, now: i64, known: Vec<String>) -> Record {
    record(json!({"id":s(request,"id"),"kind":kind,"session":s(request,"claude_session_id"),"sent_ms":now,"last_poll_ms":now,"busy_seconds":0.0,"seen_working":false,"last_active":"","idle_since_ms":0,"errors":0,"opened_ms":now,"known_pids":known,"watch_ms":0,"launcher_pid":0,"launcher_start":"","remote_pid":""})).unwrap_or_default()
}
pub fn candidates<'a>(run: &Record, entries: &'a [Record], cwd: &str) -> Vec<&'a Record> {
    let known: Vec<_> = run
        .get("known_pids")
        .and_then(Value::as_array)
        .map(|a| a.iter().map(scalar_string).collect())
        .unwrap_or_default();
    entries
        .iter()
        .filter(|e| {
            !known.contains(&e.get("pid").map(scalar_string).unwrap_or_default())
                && s(e, "cwd").trim_end_matches('\\').to_lowercase() == cwd.trim_end_matches('\\').to_lowercase()
                && l(e, "startedAt") >= l(run, "opened_ms") - 2000
                && uuid(s(e, "sessionId"))
        })
        .collect()
}
pub fn find_session(run: &Record, entries: &[Record], taken: &[String], cwd: &str) -> Option<String> {
    candidates(run, entries, cwd)
        .into_iter()
        .find(|e| !taken.iter().any(|t| t == s(e, "sessionId")))
        .map(|e| s(e, "sessionId").to_owned())
}
pub fn busy_limit(config: &Record) -> f64 {
    config.get("busy_limit_minutes").filter(|v| v.is_number()).map(number).filter(|m| *m >= 1.0).unwrap_or(0.0) * 60.0
}
#[derive(Debug, PartialEq)]
pub enum Poll {
    Pending,
    Finish(Value),
    Reply(String),
}
pub fn update(run: &mut Record, entries: &[Record], taken: &[String], cwd: &str, limit: f64, now: i64) -> Poll {
    if s(run, "session").is_empty() {
        put(run, "last_poll_ms", now);
        if let Some(found) = find_session(run, entries, taken, cwd) {
            put(run, "session", found);
            put(run, "watch_ms", now);
            return Poll::Pending;
        }
        return if now - l(run, "opened_ms") < 600000 {
            Poll::Pending
        } else {
            Poll::Finish(failed("", "The desktop app did not start the session."))
        };
    }
    let status =
        entries.iter().find(|e| s(e, "sessionId") == s(run, "session")).map(|e| s(e, "status")).unwrap_or("gone");
    let gap = ((now - l(run, "last_poll_ms")) as f64 / 1000.0).clamp(0.0, 10.0);
    put(run, "last_poll_ms", now);
    if status != "idle" && status != "gone" {
        put(run, "seen_working", true);
        put(run, "idle_since_ms", 0);
        put(run, "last_active", status);
        if status != "waiting" {
            let busy = n(run, "busy_seconds") + gap;
            put(run, "busy_seconds", busy);
        }
        return if limit <= 0.0 || n(run, "busy_seconds") < limit {
            Poll::Pending
        } else {
            Poll::Finish(failed(
                s(run, "session"),
                &format!("Claude timed out after {} minutes.", (limit / 60.0).round_ties_even() as i64),
            ))
        };
    }
    let since = if l(run, "watch_ms") > 0 { l(run, "watch_ms") } else { l(run, "sent_ms") };
    if !yes(run, "seen_working") && now - since <= 30000 {
        return Poll::Pending;
    }
    if l(run, "idle_since_ms") == 0 {
        put(run, "idle_since_ms", now);
        return Poll::Pending;
    }
    if now - l(run, "idle_since_ms") < 5000 {
        return Poll::Pending;
    }
    Poll::Reply(status.into())
}
pub fn reply_payload(run: &Record, status: &str, reply: Option<&str>, key: &str) -> Value {
    let session = s(run, "session");
    if status == "gone" && s(run, "last_active") == "waiting" {
        let text = reply
            .map(|t| format!("{}\n\n{WAIT_NOTE}\n\n{MARKER}", t.trim_end()))
            .unwrap_or_else(|| format!("{WAIT_NOTE}\n\n{MARKER}"));
        return payload("waiting", &limit_text(&sanitize(&text, key), 20000), session, None);
    }
    let Some(reply) = reply else {
        return failed(session, "Claude returned no reply.");
    };
    let text = sanitize(reply, key);
    payload(if waiting(&text) { "waiting" } else { "done" }, &limit_text(&text, 20000), session, None)
}
pub fn resolve(poll: Poll, run: &Record, home: &Path, key: &str) -> Result<Option<Value>> {
    match poll {
        Poll::Pending => Ok(None),
        Poll::Finish(p) => Ok(Some(p)),
        Poll::Reply(status) => Ok(Some(reply_payload(
            run,
            &status,
            sessions::read_reply(home, s(run, "session"), l(run, "sent_ms"))?.as_deref(),
            key,
        ))),
    }
}
pub fn launcher_alive(run: &Record) -> bool {
    l(run, "launcher_pid") > 0
        && winapi::process_stamp(l(run, "launcher_pid") as u32).unwrap_or_default() == s(run, "launcher_start")
}
pub fn stop(run: &Record) {
    if launcher_alive(run) {
        winapi::kill_tree(l(run, "launcher_pid") as u32);
    }
}
pub fn kept_entry(run: &Record, now: i64) -> Record {
    record(json!({"session":s(run,"session"),"launcher_pid":l(run,"launcher_pid"),"launcher_start":s(run,"launcher_start"),"remote_pid":s(run,"remote_pid"),"active_ms":now})).unwrap_or_default()
}
// Pure selection: unknown state and active consoles can never be selected for closure.
pub fn select_kept(mut kept: Vec<Record>, entries: &[Record], alive: &[bool], now: i64) -> (Vec<Record>, Vec<Record>) {
    let mut remaining = Vec::new();
    let mut closed = Vec::new();
    for (mut entry, alive) in kept.drain(..).zip(alive) {
        if !alive {
            continue;
        }
        let state =
            entries.iter().find(|e| e.get("pid").map(scalar_string).unwrap_or_default() == s(&entry, "remote_pid"));
        let idle = state.is_some_and(|e| s(e, "status") == "idle");
        if state.is_some() && !idle {
            put(&mut entry, "active_ms", now);
        }
        if idle && now - l(&entry, "active_ms") >= 86400000 {
            closed.push(entry);
        } else {
            remaining.push((entry, idle));
        }
    }
    let mut indices: Vec<_> = (0..remaining.len()).filter(|i| remaining[*i].1).collect();
    indices.sort_by_key(|i| l(&remaining[*i].0, "active_ms"));
    let remove: Vec<_> = indices.into_iter().take(remaining.len().saturating_sub(5)).collect();
    let mut left = Vec::new();
    for (i, (mut entry, _)) in remaining.into_iter().enumerate() {
        entry.remove("idle");
        if remove.contains(&i) {
            closed.push(entry);
        } else {
            left.push(entry);
        }
    }
    (left, closed)
}
