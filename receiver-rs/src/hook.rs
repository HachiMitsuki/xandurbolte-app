use crate::{remote, setup, util::Record};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

type Result<T> = std::result::Result<T, &'static str>;
const INVALID: &str = "hook-unreadable";
const FAILED: &str = "hook-failed";
const EVENT: &str = "PostToolUse";
const MATCHER: &str = "mcp__.*__(create|reply)_claude_request";

pub fn entry(dir: &Path) -> Result<Value> {
    let dir = std::path::absolute(dir).map_err(|_| FAILED)?;
    let default = std::path::absolute(crate::default_dir()).map_err(|_| FAILED)?;
    let mut args = vec!["--vouch-origin"];
    if !setup::same_path(&dir, &default) {
        args.extend(["--config-dir", dir.to_str().ok_or(FAILED)?]);
    }
    Ok(json!({"matcher":MATCHER, "hooks":[{"type":"command",
        "command":setup::resident(&dir).to_str().ok_or(FAILED)?, "args":args, "timeout":120}]}))
}

fn ours(item: &Value) -> bool {
    let Some(command) = item["command"].as_str() else {
        return false;
    };
    let file = command
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    matches!(
        file.as_str(),
        "xandurbolte-receiver" | "xandurbolte-receiver.exe" | "xandurbolte-receiver-rs" | "xandurbolte-receiver-rs.exe"
    ) && item["type"] == "command"
        && item["args"]
            .as_array()
            .is_some_and(|a| a.iter().any(|v| v == "--vouch-origin"))
}

fn validate(data: &Record) -> Result<()> {
    let Some(hooks) = data.get("hooks") else { return Ok(()) };
    for event in hooks.as_object().ok_or(INVALID)?.values() {
        for group in event.as_array().ok_or(INVALID)? {
            if group.get("matcher").is_some_and(|v| !v.is_string()) {
                return Err(INVALID);
            }
            for item in group["hooks"].as_array().ok_or(INVALID)? {
                if !item["type"].is_string()
                    || (item["type"] == "command" && !item["command"].is_string())
                    || item
                        .get("args")
                        .is_some_and(|a| !a.as_array().is_some_and(|a| a.iter().all(Value::is_string)))
                {
                    return Err(INVALID);
                }
            }
        }
    }
    Ok(())
}

pub fn file(home: &Path) -> PathBuf {
    home.join("settings.json")
}

/// The hook of the receiver in this folder, under any of its names (another folder may have its own).
fn of(item: &Value, dir: &Path) -> bool {
    ours(item) && item["command"].as_str().and_then(|c| Path::new(c).parent()).is_some_and(|p| setup::same_path(p, dir))
}

/// Whether the settings hold such a hook. The test gets the group's matcher and the hook.
fn any(data: &Record, test: impl Fn(&Value, &Value) -> bool) -> bool {
    data.get("hooks").and_then(|h| h[EVENT].as_array()).is_some_and(|groups| {
        groups.iter().any(|g| g["hooks"].as_array().is_some_and(|a| a.iter().any(|i| test(&g["matcher"], i))))
    })
}

pub fn state(home: &Path, dir: &Path) -> &'static str {
    let Some(data) = remote::read(&file(home)).filter(|data| validate(data).is_ok()) else {
        return "unreadable";
    };
    // One that names the other program of this folder does not count: `set` writes it anew.
    let resident = setup::resident(dir);
    let works = |i: &Value| of(i, dir) && setup::same_path(Path::new(i["command"].as_str().unwrap_or_default()), &resident);
    if any(&data, |matcher, i| matcher == MATCHER && works(i)) {
        "on"
    } else {
        "off"
    }
}

/// Takes the hook of this folder away with the receiver. Nothing is written when there is none.
pub fn remove(home: &Path, dir: &Path) -> Result<()> {
    let data = remote::read(&file(home)).filter(|data| validate(data).is_ok());
    if data.is_some_and(|data| !any(&data, |_, i| of(i, dir))) {
        return Ok(());
    }
    change(home, dir, false, |item| of(item, dir))
}

pub fn set(home: &Path, dir: &Path, on: bool) -> Result<()> {
    change(home, dir, on, ours)
}

fn change(home: &Path, dir: &Path, on: bool, ours: impl Fn(&Value) -> bool) -> Result<()> {
    let desired = entry(dir)?;
    remote::edit(&file(home), INVALID, FAILED, |data| {
        validate(data)?;
        if !on
            && !data.get("hooks").is_some_and(|h| {
                h[EVENT].as_array().is_some_and(|groups| {
                    groups
                        .iter()
                        .any(|g| g["hooks"].as_array().is_some_and(|a| a.iter().any(&ours)))
                })
            })
        {
            return Ok(());
        }
        let hooks = data
            .entry("hooks")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or(INVALID)?;
        let groups = hooks
            .entry(EVENT)
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or(INVALID)?;
        let mut added = false;
        groups.retain_mut(|group| {
            let matching = group["matcher"] == MATCHER;
            let Some(items) = group["hooks"].as_array_mut() else {
                return true;
            };
            if items.is_empty() {
                return true;
            }
            items.retain_mut(|item| {
                if !ours(item) {
                    return true;
                }
                if on && matching && !added {
                    *item = desired["hooks"][0].clone();
                    added = true;
                    return true;
                }
                false
            });
            !items.is_empty()
        });
        if on && !added {
            groups.push(desired);
        }
        if groups.is_empty() {
            hooks.shift_remove(EVENT);
        }
        if hooks.is_empty() {
            data.shift_remove("hooks");
        }
        Ok(())
    })
}
