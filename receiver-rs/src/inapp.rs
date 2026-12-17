use crate::{util::*, winapi};
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

pub fn write_json(path: &Path, value: &Value) -> Result<()> {
    fs::create_dir_all(path.parent().ok_or(())?).map_err(|_| ())?;
    let tmp = suffix(path, &format!(".{}.tmp", winapi::unique()?));
    let result = (|| {
        fs::write(&tmp, serde_json::to_vec(value).map_err(|_| ())?).map_err(|_| ())?;
        winapi::move_file(&tmp, path, true)
    })();
    let _ = fs::remove_file(tmp);
    result
}
pub fn optional(path: &Path) -> Record {
    read_record(path).unwrap_or_default()
}
pub fn listener(dir: &Path, now: i64) -> bool {
    let v = optional(&dir.join("listener.json"));
    v.get("at_ms").and_then(Value::as_i64).is_some_and(|at| now.saturating_sub(at) <= 90000)
}
pub fn line(out: &mut impl Write, text: &str) -> Result<()> {
    out.write_all(text.as_bytes()).and_then(|_| out.write_all(b"\r\n")).and_then(|_| out.flush()).map_err(|_| ())
}
fn prompt(out: &mut impl Write, text: &str) -> Result<()> {
    line(out, "XB-PROMPT-BEGIN")?;
    out.write_all(text.as_bytes()).map_err(|_| ())?;
    line(out, "")?;
    line(out, "XB-PROMPT-END")
}
pub fn take_job(
    dir: &Path,
    model_name: &str,
    session: &str,
    pid: &str,
    home: &Path,
    out: &mut impl Write,
) -> Result<()> {
    if !model(model_name) {
        return Err(());
    }
    if dir.is_dir() {
        let prefix = format!("job-{model_name}-");
        let mut jobs: Vec<_> = files(dir)?
            .into_iter()
            .filter(|p| {
                p.is_file()
                    && p.file_name().is_some_and(|n| {
                        let n = n.to_string_lossy();
                        n.starts_with(&prefix) && n.ends_with(".dpapi")
                    })
            })
            .collect();
        jobs.sort_by_key(|p| fs::metadata(p).and_then(|m| m.modified()).ok());
        for path in jobs {
            let name = path.file_name().ok_or(())?.to_string_lossy();
            let id = &name[prefix.len()..name.len() - 6];
            if !inapp_id(id) {
                return Err(());
            }
            let claim = suffix(&path, &format!(".taking-{}", winapi::unique()?));
            if winapi::move_file(&path, &claim, false).is_err() {
                continue;
            }
            let text = winapi::read_protected(&claim);
            let removed = fs::remove_file(&claim).map_err(|_| ());
            let text = text?;
            removed?;
            let job = record(serde_json::from_str(&text.0).map_err(|_| ())?)?;
            if s(&job, "id") != id || s(&job, "model") != model_name || !job.get("prompt").is_some_and(Value::is_string)
            {
                return Err(());
            }
            let mut current = if uuid(session) { session.to_owned() } else { String::new() };
            if current.is_empty() && !pid.is_empty() && pid.bytes().all(|b| b.is_ascii_digit()) {
                let entry = optional(&home.join("sessions").join(format!("{pid}.json")));
                if uuid(s(&entry, "sessionId")) {
                    current = s(&entry, "sessionId").to_owned();
                }
            }
            write_json(
                &dir.join(format!("taken-{id}.json")),
                &json!({"id":id,"session":current,"pid":pid,"at_ms":now_ms()}),
            )?;
            line(out, &format!("XB-JOB id={id} model={model_name}"))?;
            if !s(&job, "title").is_empty() {
                line(out, &format!("XB-TITLE {}", s(&job, "title")))?;
            }
            prompt(out, s(&job, "prompt"))?;
            return Ok(());
        }
    }
    line(out, "XB-NO-JOB")
}
pub fn take_reply(dir: &Path, id: &str, pid: &str, out: &mut impl Write) -> Result<()> {
    if !inapp_id(id) {
        return Err(());
    }
    let path = dir.join(format!("reply-{id}.dpapi"));
    let taken = suffix(&path, ".taken");
    if winapi::move_file(&path, &taken, false).is_err() {
        if winapi::missing() {
            return line(out, "XB-NO-REPLY");
        }
        return Err(());
    }
    let raw = winapi::read_protected(&taken)?;
    let reply = record(serde_json::from_str(&raw.0).map_err(|_| ())?)?;
    if s(&reply, "id") != id
        || !model(s(&reply, "model"))
        || !reply.get("prompt").is_some_and(Value::is_string)
        || !uuid(s(&reply, "claude_session_id"))
        || !app_session(s(&reply, "app_session"))
    {
        return Err(());
    }
    write_json(
        &dir.join(format!("taken-{id}.json")),
        &json!({"id":id,"session":s(&reply,"claude_session_id"),"pid":pid,"at_ms":now_ms()}),
    )?;
    line(out, &format!("XB-REPLY id={id} session={}", s(&reply, "app_session")))?;
    prompt(out, s(&reply, "prompt"))
}
pub fn ack(dir: &Path, id: &str, result: &str, out: &mut impl Write) -> Result<()> {
    if !inapp_id(id) || !matches!(result, "started" | "busy" | "sent" | "failed") {
        return Err(());
    }
    write_json(&dir.join(format!("ack-{id}.json")), &json!({"id":id,"result":result,"at_ms":now_ms()}))?;
    line(out, &format!("XB-ACK id={id} result={result}"))
}
pub fn remove_files(dir: &Path, id: &str) {
    if !inapp_id(id) {
        return;
    }
    let bases = vec![
        format!("reply-{id}.dpapi"),
        format!("job-sonnet-{id}.dpapi"),
        format!("job-opus-{id}.dpapi"),
        format!("job-fable-{id}.dpapi"),
        format!("trigger-{id}.json"),
        format!("taken-{id}.json"),
        format!("ack-{id}.json"),
    ];
    for path in files(dir).unwrap_or_default() {
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        if bases.iter().any(|b| name == *b || name.strip_prefix(b).is_some_and(|tail| tail.starts_with('.'))) {
            let _ = fs::remove_file(path);
        }
    }
}
pub fn withdraw(path: &Path) -> Result<Option<Record>> {
    let withdrawn = suffix(path, &format!(".withdrawn-{}", winapi::unique()?));
    if winapi::move_file(path, &withdrawn, false).is_err() {
        return if winapi::missing() { Ok(None) } else { Err(()) };
    }
    let result = (|| record(serde_json::from_str(&winapi::read_protected(&withdrawn)?.0).map_err(|_| ())?))();
    let removed = fs::remove_file(withdrawn).map_err(|_| ());
    let result = result?;
    removed?;
    Ok(Some(result))
}
pub fn valid_trigger(t: &Record, name: &str, now: i64) -> bool {
    inapp_id(s(t, "id"))
        && name == format!("trigger-{}.json", s(t, "id"))
        && t.get("at_ms").and_then(Value::as_i64).is_some_and(|at| now.saturating_sub(at) <= 300000)
        && match s(t, "action") {
            "run" => task_id(s(t, "task")),
            "send" => app_session(s(t, "app_session")),
            _ => false,
        }
}
pub fn watch(dir: &Path, seconds: u64, out: &mut impl Write) -> Result<()> {
    let listener_path = dir.join("listener.json");
    let old = optional(&listener_path);
    let pid = std::process::id();
    let now = now_ms();
    if let (Some(at), Some(other)) = (old.get("at_ms").and_then(Value::as_i64), old.get("pid").and_then(Value::as_i64))
    {
        if other > 0
            && other <= i32::MAX as i64
            && other != pid as i64
            && now.abs_diff(at) <= 15000
            && winapi::process_stamp(other as u32).is_some_and(|stamp| stamp == s(&old, "start"))
        {
            return line(out, "XB-ALREADY");
        }
    }
    let start = winapi::process_stamp(pid).unwrap_or_default();
    let timer = Instant::now();
    let mut heartbeat = None;
    loop {
        let elapsed = timer.elapsed();
        let now = now_ms();
        if heartbeat.is_none_or(|last| elapsed.saturating_sub(last) >= Duration::from_secs(4)) {
            write_json(&listener_path, &json!({"pid":pid,"start":start,"at_ms":now}))?;
            heartbeat = Some(elapsed);
        }
        let mut triggers: Vec<(PathBuf, Record)> = Vec::new();
        for path in files(dir)? {
            let name = path.file_name().unwrap_or_default().to_string_lossy();
            if !name.starts_with("trigger-") || !name.ends_with(".json") {
                continue;
            }
            let trigger = optional(&path);
            if !valid_trigger(&trigger, &name, now) {
                let _ = fs::remove_file(path);
                continue;
            }
            triggers.push((path, trigger));
        }
        triggers.sort_by_key(|(_, t)| l(t, "at_ms"));
        for (path, t) in triggers {
            if winapi::move_file(&path, &suffix(&path, ".sent"), false).is_err() {
                continue;
            }
            let text = if s(&t, "action") == "run" {
                format!("XB-RUN task={} id={}", s(&t, "task"), s(&t, "id"))
            } else {
                format!("XB-SEND session={} id={}", s(&t, "app_session"), s(&t, "id"))
            };
            line(out, &text)?;
        }
        if timer.elapsed() >= Duration::from_secs(seconds) {
            break;
        }
        thread::sleep(Duration::from_secs(1));
        if timer.elapsed() >= Duration::from_secs(seconds) {
            break;
        }
    }
    line(out, "XB-REARM")
}
pub fn stdout_error() {
    let _ = line(&mut io::stdout().lock(), "XB-ERROR");
}
