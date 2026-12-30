use crate::{
    sessions,
    util::{self, suffix, Record},
    vouch, winapi,
};
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

type Result<T> = std::result::Result<T, &'static str>;
const FAILED: &str = "remote-failed";
const TRUST: &str = "hasTrustDialogAccepted";
/// Not in the public documentation: what Claude Code 2.1.358 writes after its "Enable Remote Control?" question.
/// The setup screen therefore waits until the window runs, and opens it visibly when it does not.
const CONSENT: &str = "remoteDialogSeen";

/// The lock Claude Code itself takes on these files (a folder `<file>.lock`, renewed while it is held).
struct Lock(PathBuf);
const STALE: Duration = Duration::from_secs(20);

impl Lock {
    fn acquire(path: &Path) -> io::Result<Self> {
        let name = suffix(path, ".lock");
        let until = Instant::now() + Duration::from_secs(5);
        loop {
            match fs::create_dir(&name) {
                Ok(()) => return Ok(Self(name)),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists && Instant::now() < until => {
                    let left = fs::metadata(&name).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok());
                    if left.is_some_and(|age| age > STALE) {
                        let _ = fs::remove_dir(&name);
                    }
                    std::thread::sleep(Duration::from_millis(50))
                }
                Err(e) => return Err(e),
            }
        }
    }
}

impl Drop for Lock {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.0);
    }
}

fn bytes(path: &Path) -> io::Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(data) => Ok(Some(data)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn parse(raw: Option<&[u8]>) -> Option<Record> {
    let raw = raw.unwrap_or(b"{}");
    serde_json::from_slice(raw.strip_prefix(b"\xef\xbb\xbf").unwrap_or(raw)).ok()
}

pub fn read(path: &Path) -> Option<Record> {
    parse(bytes(path).ok()?.as_deref())
}

fn replace(path: &Path, data: &[u8]) -> util::Result<()> {
    let tmp = suffix(path, &format!(".{}.tmp", winapi::unique()?));
    let mut options = fs::File::options();
    options.write(true).create_new(true);
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&tmp).map_err(|_| ())?;
    let result = file.write_all(data).map_err(|_| ());
    drop(file);
    result
        .and_then(|_| winapi::move_file(&tmp, path, true))
        .inspect_err(|_| {
            let _ = fs::remove_file(tmp);
        })
}

pub fn edit(
    path: &Path,
    invalid: &'static str,
    failed: &'static str,
    change: impl FnOnce(&mut Record) -> Result<()>,
) -> Result<()> {
    update(path, invalid, failed, true, change)
}

fn update(
    path: &Path,
    invalid: &'static str,
    failed: &'static str,
    backup: bool,
    change: impl FnOnce(&mut Record) -> Result<()>,
) -> Result<()> {
    fs::create_dir_all(path.parent().ok_or(failed)?).map_err(|_| failed)?;
    // A link (dotfiles kept elsewhere) stays a link: the file it points to is the one replaced.
    let real = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let path = real.as_path();
    let _lock = Lock::acquire(path).map_err(|_| failed)?;
    let raw = bytes(path).map_err(|_| invalid)?;
    let before = parse(raw.as_deref()).ok_or(invalid)?;
    let mut after = before.clone();
    change(&mut after)?;
    if after == before {
        return Ok(());
    }
    let data = serde_json::to_vec_pretty(&after).map_err(|_| failed)?;
    if let Some(original) = raw.as_ref().filter(|_| backup) {
        replace(&suffix(path, ".yuirelay-backup"), original).map_err(|_| failed)?;
    }
    if bytes(path).map_err(|_| failed)? != raw {
        return Err(failed);
    }
    replace(path, &data).map_err(|_| failed)
}

pub fn path() -> PathBuf {
    let home = sessions::home();
    if std::env::var_os("CLAUDE_CONFIG_DIR").is_some_and(|s| !s.is_empty()) {
        home.join(".claude.json")
    } else {
        home.with_file_name(".claude.json")
    }
}

fn project(config: &Record) -> Result<String> {
    let dir = std::path::absolute(vouch::inbox(config).map_err(|_| FAILED)?).map_err(|_| FAILED)?;
    let root = dir.ancestors().find(|d| d.join(".git").exists()).unwrap_or(&dir);
    let text = root.to_str().ok_or(FAILED)?;
    Ok(text.trim_start_matches(r"\\?\").replace('\\', "/"))
}

pub fn allowed(config: &Record) -> bool {
    let (Ok(name), Some(data)) = (project(config), read(&path())) else {
        return false;
    };
    data.get(CONSENT) == Some(&Value::Bool(true)) && data.get("projects").is_some_and(|p| p[&name][TRUST] == true)
}

pub struct Undo {
    path: PathBuf,
    name: String,
    before: Record,
}

fn object<'a>(parent: &'a mut Record, key: &str) -> Result<&'a mut Record> {
    parent
        .entry(key)
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or(FAILED)
}

pub fn allow(config: &Record) -> Result<Undo> {
    grant(path(), project(config)?)
}

fn grant(path: PathBuf, name: String) -> Result<Undo> {
    let mut before = Record::new();
    // No copy is kept: this file can hold a key of Claude Code.
    update(&path, FAILED, FAILED, false, |data| {
        before = data.clone();
        let project = object(object(data, "projects")?, &name)?;
        util::put(project, TRUST, true);
        util::put(data, CONSENT, true);
        Ok(())
    })?;
    Ok(Undo { path, name, before })
}

fn restore(data: &mut Record, key: &str, previous: Option<&Value>) {
    if util::yes(data, key) {
        if let Some(value) = previous {
            util::put(data, key, value.clone());
        } else {
            data.shift_remove(key);
        }
    }
}

impl Undo {
    pub fn rollback(self) -> Result<()> {
        update(&self.path, FAILED, FAILED, false, |data| {
            restore(data, CONSENT, self.before.get(CONSENT));
            let original = self.before.get("projects");
            let old = original.and_then(|p| p.get(&self.name));
            if let Some(projects) = data.get_mut("projects").and_then(Value::as_object_mut) {
                if let Some(p) = projects.get_mut(&self.name).and_then(Value::as_object_mut) {
                    restore(p, TRUST, old.and_then(|p| p.get(TRUST)));
                    if p.is_empty() && old.is_none() {
                        projects.shift_remove(&self.name);
                    }
                }
                if projects.is_empty() && original.is_none() {
                    data.shift_remove("projects");
                }
            }
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{hook, setup, signing::tests::Fixture};

    #[test]
    fn permissions_preserve_order_and_concurrent_edits() {
        let f = Fixture::new();
        let path = f.dir.join(".claude.json");
        let original = br#"{ "z":1,"projects":{"dir":{"z":1,"a":2}},"a":true }"#;
        fs::write(&path, original).unwrap();
        let undo = grant(path.clone(), "dir".into()).unwrap();
        assert!(!suffix(&path, ".yuirelay-backup").exists());
        let data = fs::read(&path).unwrap();
        grant(path.clone(), "dir".into()).unwrap();
        assert_eq!(fs::read(&path).unwrap(), data);
        let mut later = read(&path).unwrap();
        later["projects"]["dir"]["later"] = json!(42);
        fs::write(&path, serde_json::to_vec(&later).unwrap()).unwrap();
        undo.rollback().unwrap();
        let text = serde_json::to_string(&read(&path).unwrap()).unwrap();
        assert_eq!(text, r#"{"z":1,"projects":{"dir":{"z":1,"a":2,"later":42}},"a":true}"#);
        assert!(!suffix(&path, ".lock").exists());
    }

    #[test]
    fn hook_preserves_neighbours_and_replaces_only_our_command() {
        let f = Fixture::new();
        let dir = &f.dir;
        let path = dir.join("settings.json");
        let other = json!({"type":"command","command":"other.exe","args":["--vouch-origin"]});
        let mut old = hook::entry(dir).unwrap();
        old["hooks"][0]["command"] = json!("old/xandurbolte-receiver-rs.exe");
        old["hooks"].as_array_mut().unwrap().push(other.clone());
        let original = json!({"z":0,"hooks":{"PostToolUse":[old]},"a":1}).to_string();
        fs::write(&path, &original).unwrap();
        hook::set(dir, dir, true).unwrap();
        assert_eq!(fs::read_to_string(suffix(&path, ".yuirelay-backup")).unwrap(), original);
        let added = fs::read(&path).unwrap();
        hook::set(dir, dir, true).unwrap();
        assert_eq!(fs::read(&path).unwrap(), added);
        assert_eq!(hook::state(dir, dir), "on");
        assert_eq!(hook::state(dir, &dir.join("another")), "off");
        hook::remove(dir, &dir.join("another")).unwrap();
        assert_eq!(fs::read(&path).unwrap(), added);
        hook::remove(dir, dir).unwrap();
        assert_eq!(hook::state(dir, dir), "off");
        hook::set(dir, dir, true).unwrap();
        hook::set(dir, dir, false).unwrap();
        let remaining = read(&path).unwrap();
        assert_eq!(remaining.keys().collect::<Vec<_>>(), ["z", "hooks", "a"]);
        assert_eq!(remaining["hooks"]["PostToolUse"][0]["hooks"], json!([other]));
        fs::remove_file(&path).unwrap();
        hook::set(dir, dir, true).unwrap();
        hook::set(dir, dir, false).unwrap();
        assert!(read(&path).unwrap().is_empty());
    }

    #[test]
    fn hook_calls_the_program_that_is_there() {
        let f = Fixture::new();
        let (home, dir) = (f.dir.as_path(), f.dir.join("receiver"));
        fs::create_dir(&dir).unwrap();
        let command = || read(&home.join("settings.json")).unwrap()["hooks"]["PostToolUse"][0]["hooks"][0]["command"].clone();
        fs::write(dir.join(setup::BUILT_NAME), "").unwrap();
        hook::set(home, &dir, true).unwrap();
        assert_eq!(command(), json!(dir.join(setup::BUILT_NAME)));
        assert_eq!(hook::state(home, &dir), "on");
        // Renamed later: the old command would call nothing, so it is not "on", and adding it again mends it.
        fs::rename(dir.join(setup::BUILT_NAME), dir.join(setup::EXE_NAME)).unwrap();
        assert_eq!(hook::state(home, &dir), "off");
        hook::set(home, &dir, true).unwrap();
        assert_eq!(command(), json!(dir.join(setup::EXE_NAME)));
        // Taking the receiver away also takes a hook under its other name.
        fs::rename(dir.join(setup::EXE_NAME), dir.join(setup::BUILT_NAME)).unwrap();
        hook::remove(home, &dir).unwrap();
        assert!(read(&home.join("settings.json")).unwrap().is_empty());
        // No settings file: nothing is made.
        fs::remove_file(home.join("settings.json")).unwrap();
        hook::remove(home, &dir).unwrap();
        assert!(!home.join("settings.json").exists());
    }

    #[test]
    fn unreadable_files_are_never_replaced() {
        let f = Fixture::new();
        let a = f.dir.join("settings.json");
        let b = f.dir.join(".claude.json");
        for data in [
            "{",
            "[]",
            r#"{"hooks":[],"projects":false}"#,
            r#"{"hooks":{"PostToolUse":[{}]},"projects":null}"#,
        ] {
            fs::write(&a, data).unwrap();
            fs::write(&b, data).unwrap();
            assert_eq!(hook::state(&f.dir, &f.dir), "unreadable");
            assert_eq!(hook::set(&f.dir, &f.dir, true), Err("hook-unreadable"));
            assert!(grant(b.clone(), "test".into()).is_err());
            for path in [&a, &b] {
                assert_eq!(fs::read_to_string(path).unwrap(), data);
                assert!(!suffix(path, ".yuirelay-backup").exists());
            }
        }
    }
}
