use crate::{
    check, codex,
    hello::{self, Found, HelloKey},
    hook, http, remote, sessions, settings,
    setup::{self, Platform},
    signing::{self, PublicKey},
    util::{self, put, s, yes, Record},
    vouch, winapi,
};
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, BufRead, Read, Write},
    path::{Path, PathBuf},
    sync::mpsc,
    thread,
    time::Duration,
};

type Result<T> = std::result::Result<T, &'static str>;
const SAVE: &str = "save-failed";
const CHANGED: &str = "changed-meanwhile";
const NEEDED: &str = "owner-needed";
const UNAVAILABLE: &str = "hello-unavailable";
const MISSING: &str = "no-hello-key";
const BAD: &str = "bad-signature";
const STOPPED: &str = "このパソコンの署名の設定が、本人の確認なしに変わっています。依頼は動かしませんでした。パソコン版のトレイの「セットアップ」を開いて、確かめてください。";

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Guard {
    Open,
    Ok,
    Changed,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Op {
    Protect,
    On,
    Off,
    Unprotect,
    Uninstall,
}

impl Op {
    pub fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "protect" => Self::Protect,
            "vouch-on" => Self::On,
            "vouch-off" => Self::Off,
            "unprotect" => Self::Unprotect,
            "uninstall" => Self::Uninstall,
            _ => return None,
        })
    }
    fn name(self) -> &'static str {
        match self {
            Self::Protect => "protect",
            Self::On => "vouch-on",
            Self::Off => "vouch-off",
            Self::Unprotect => "unprotect",
            Self::Uninstall => "uninstall",
        }
    }
}

trait Auth {
    fn key(&self) -> Found {
        hello::key()
    }
    fn sign(&self, payload: &str) -> Result<String>;
}

pub(crate) struct Terminal;
impl Auth for Terminal {
    #[cfg(test)]
    fn key(&self) -> Found {
        tests::key(0)
    }
    fn sign(&self, payload: &str) -> Result<String> {
        #[cfg(test)]
        {
            Ok(tests::sign(payload))
        }
        #[cfg(not(test))]
        {
            hello::sign(payload)
        }
    }
}

struct Desktop;
impl Auth for Desktop {
    fn sign(&self, payload: &str) -> Result<String> {
        let mut out = io::stdout().lock();
        writeln!(out, "CHALLENGE {}", signing::encode(payload.as_bytes()))
            .and_then(|_| out.flush())
            .map_err(|_| "canceled")?;
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let mut line = String::new();
            if io::stdin().lock().take(1024).read_line(&mut line).is_ok() {
                let _ = tx.send(line);
            }
        });
        let line = rx.recv_timeout(Duration::from_secs(300)).map_err(|_| "canceled")?;
        signature(&line)
    }
}

fn signature(line: &str) -> Result<String> {
    line.trim_end_matches(['\r', '\n'])
        .strip_prefix("SIGNATURE ")
        .filter(|v| util::token(v, 683) && signing::decode(v).is_some_and(|b| (256..=512).contains(&b.len())))
        .map(str::to_owned)
        .ok_or("canceled")
}

fn public(found: Found) -> Result<(HelloKey, PublicKey)> {
    match found {
        Found::None => Err(MISSING),
        Found::Unavailable => Err(UNAVAILABLE),
        Found::Key(key) => {
            let parsed = PublicKey::parse(&json!({"kty":"RSA","n":key.n,"e":key.e})).map_err(|_| UNAVAILABLE)?;
            Ok((key, parsed))
        }
    }
}

fn lock(dir: &Path) -> Result<fs::File> {
    let f = fs::File::options()
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join("owner.lock"))
        .map_err(|_| SAVE)?;
    f.lock().map_err(|_| SAVE)?;
    Ok(f)
}

const FILES: [&str; 3] = ["signers.json", "config.json", "owner.json"];
type Raw = [Option<Vec<u8>>; 3];

fn read(dir: &Path) -> Result<Raw> {
    let mut raw = [None, None, None];
    for (file, data) in FILES.iter().zip(&mut raw) {
        match fs::read(dir.join(file)) {
            Ok(bytes) => *data = Some(bytes),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return Err(SAVE),
        }
    }
    Ok(raw)
}

fn parse(bytes: &Option<Vec<u8>>) -> Result<Record> {
    let data = bytes.as_deref().ok_or(SAVE)?;
    serde_json::from_slice(data.strip_prefix(b"\xef\xbb\xbf").unwrap_or(data)).map_err(|_| SAVE)
}

pub(crate) struct State {
    raw: Raw,
    pub config: Record,
    pub store: Record,
}

impl State {
    /// What is left of an installation, for taking it away: unreadable files count as empty.
    fn leftovers(dir: &Path) -> Result<Self> {
        let _lock = lock(dir)?;
        let raw = read(dir)?;
        let config = parse(&raw[1]).unwrap_or_default();
        let store = parse(&raw[0]).unwrap_or_default();
        Ok(Self { raw, config, store })
    }

    pub fn load(dir: &Path) -> Result<Self> {
        if !dir.is_dir() {
            return Err("not-installed");
        }
        let _lock = lock(dir)?;
        let raw = read(dir)?;
        let config = parse(&raw[1]).map_err(|_| "not-installed")?;
        let store = if raw[0].is_none() {
            Record::new()
        } else {
            parse(&raw[0])?
        };
        Ok(Self { raw, config, store })
    }

    fn sealed(&self) -> bool {
        self.raw[2].is_some() || self.config.contains_key("owner_check")
    }

    fn verified(&self, key: &PublicKey) -> Option<Value> {
        let owner = parse(&self.raw[2]).ok()?;
        let text = s(&owner, "payload");
        key.verify(text.as_bytes(), s(&owner, "signature")).ok()?;
        let payload: Value = serde_json::from_str(text).ok()?;
        (payload["v"] == 1
            && payload["kind"] == "owner"
            && payload["op"] != "unprotect"
            && payload["op"] != "uninstall")
            .then_some(payload)
    }

    fn matches(&self, key: &PublicKey) -> bool {
        yes(&self.config, "owner_check")
            && self.verified(key).is_some_and(|p| {
                p["account_id"] == s(&self.store, "account_id")
                    && p["machine_id"] == s(&self.store, "machine_id")
                    && self.snapshot().is_ok_and(|now| now == p["settings"])
            })
    }

    fn check(&self, auth: &impl Auth) -> Guard {
        if !self.sealed() {
            return Guard::Open;
        }
        match public(auth.key()) {
            Ok((_, key)) if self.matches(&key) => Guard::Ok,
            Err(UNAVAILABLE) if !cfg!(all(target_os = "macos", not(feature = "insecure-test-hello"))) => Guard::Unknown,
            _ => Guard::Changed,
        }
    }

    /// The protections as the receiver reads them (docs/in-app-setup.md section 3). The desktop app shows every one
    /// of these and refuses fields it does not know.
    fn snapshot(&self) -> Result<Value> {
        let mut signers = Vec::new();
        for entry in signing::signers(&self.store).map_err(|_| SAVE)? {
            let key = signing::trusted_key(entry).map_err(|_| SAVE)?;
            signers.push(json!({"key_id":key.id, "name":entry["name"].as_str().ok_or(SAVE)?}));
        }
        let config = &self.config;
        Ok(json!({
            "require_signature":yes(config,"require_signature"),
            "unsigned_box":yes(config,"unsigned_box"),
            "unsigned_check":if check::free_for_unsigned(config) {"free"} else {"strict"},
            "vouch":yes(config,"vouch"),
            "merge_config_changes":yes(config,"merge_config_changes"),
            "team_goals":settings::team_goals(config),
            "signers":signers
        }))
    }

    fn challenge(&self, auth: &impl Auth, key: &PublicKey, op: &str) -> Result<Record> {
        let settings = match self.snapshot() {
            // Broken settings must not keep the receiver on this PC.
            Err(_) if op == Op::Uninstall.name() => json!({"require_signature":false,"unsigned_box":false,
                "unsigned_check":"strict","vouch":false,"merge_config_changes":false,"team_goals":false,"signers":[]}),
            settings => settings?,
        };
        let payload = json!({"v":1,"kind":"owner","op":op,
            "account_id":s(&self.store,"account_id"),"machine_id":s(&self.store,"machine_id"),
            "nonce":winapi::unique().map_err(|_| SAVE)?,"at":millis(),"settings":settings})
        .to_string();
        let signature = auth.sign(&payload)?;
        key.verify(payload.as_bytes(), &signature).map_err(|_| BAD)?;
        util::record(json!({"version":1,"payload":payload,"signature":signature})).map_err(|_| SAVE)
    }

    fn unchanged(&self, dir: &Path) -> Result<fs::File> {
        let file = lock(dir)?;
        if read(dir)? != self.raw {
            return Err(CHANGED);
        }
        Ok(file)
    }

    pub fn terminal(&mut self, dir: &Path, op: &str, store: bool) -> Result<()> {
        self.terminal_change(dir, op, store, false)
    }

    pub fn terminal_change(&mut self, dir: &Path, op: &str, store: bool, allow: bool) -> Result<()> {
        let seal = if self.sealed() {
            let (_, key) = public(Terminal.key())?;
            let old = Self {
                raw: self.raw.clone(),
                config: parse(&self.raw[1])?,
                store: parse(&self.raw[0])?,
            };
            if !old.matches(&key) {
                return Err(NEEDED);
            }
            Some(self.challenge(&Terminal, &key, op)?)
        } else {
            None
        };
        self.commit(dir, seal, allow, store, || Ok(()))
    }

    /// `tell`: the last step before the files, when nothing here can fail any more but the disk.
    fn commit(
        &mut self,
        dir: &Path,
        seal: Option<Record>,
        allow: bool,
        update_store: bool,
        tell: impl FnOnce() -> Result<()>,
    ) -> Result<()> {
        let _lock = self.unchanged(dir)?;
        let mut next = self.raw.clone();
        // `unprotect` has already taken the mark out of `config`: it has to go from the file too.
        let sealed = self.sealed() || parse(&self.raw[1]).is_ok_and(|c| yes(&c, "owner_check"));
        if sealed || seal.is_some() || update_store {
            next[0] = Some(serde_json::to_vec_pretty(&self.store).map_err(|_| SAVE)?);
        }
        if sealed || seal.is_some() || !update_store {
            next[1] = Some(serde_json::to_vec_pretty(&self.config).map_err(|_| SAVE)?);
        }
        next[2] = seal
            .map(|s| serde_json::to_vec_pretty(&s))
            .transpose()
            .map_err(|_| SAVE)?;
        let undo = allow.then(|| remote::allow(&self.config)).transpose()?;
        let result = tell().and_then(|()| {
            if read(dir).is_ok_and(|raw| raw == self.raw) {
                write(dir, &self.raw, &next)
            } else {
                Err(CHANGED)
            }
        });
        if let Err(e) = result {
            if let Some(undo) = undo {
                undo.rollback()?;
            }
            return Err(e);
        }
        self.raw = next;
        Ok(())
    }
}

fn millis() -> String {
    format!("{}Z", &util::format_ticks(util::now_ms() * 10_000)[..23])
}

fn replace(path: &Path, data: &Option<Vec<u8>>) -> Result<()> {
    if let Some(bytes) = data {
        util::atomic(path, bytes).map_err(|_| SAVE)
    } else {
        fs::remove_file(path).map_err(|_| SAVE)
    }
}

fn write(dir: &Path, before: &Raw, after: &Raw) -> Result<()> {
    for (i, name) in FILES.iter().enumerate() {
        if before[i] == after[i] {
            continue;
        }
        if replace(&dir.join(name), &after[i]).is_err() {
            for j in (0..i).rev() {
                if before[j] != after[j] {
                    let _ = replace(&dir.join(FILES[j]), &before[j]);
                }
            }
            return Err(SAVE);
        }
    }
    Ok(())
}

pub fn guard(dir: &Path) -> Guard {
    State::load(dir).map_or(Guard::Changed, |state| state.check(&Terminal))
}

pub fn checked(dir: &Path) -> Result<(Record, Record)> {
    admitted(dir, None)
}

/// `guarded`: what the server says about this PC with a request. Every file here can be deleted by a program of the
/// same user, and a PC without them looks like one that was never protected; the server still knows. It is only
/// believed when it asks for more.
pub fn admitted(dir: &Path, guarded: Option<&Value>) -> Result<(Record, Record)> {
    let state = State::load(dir).map_err(|_| "署名の設定を読み取れません。設定を確認してください。")?;
    let expected = guarded.filter(|v| !v.is_null());
    match state.check(&Terminal) {
        Guard::Changed => Err(STOPPED),
        Guard::Open if expected.is_some() => Err(STOPPED),
        Guard::Ok if expected.is_some_and(|n| !matches!(Terminal.key(), Found::Key(key) if *n == key.n)) => Err(STOPPED),
        Guard::Unknown => Err("Windows Hello の鍵をまだ読めないので、依頼は動かしませんでした。しばらく待ってから、もう一度頼んでください。"),
        _ => Ok((state.config, state.store)),
    }
}

/// Asks the server who this PC is, or shows it what the owner just signed: it then keeps the key of this PC (or
/// forgets it, `unprotect`) and answers with the key it holds.
fn server(dir: &Path, config: &Record, signed: Option<&Record>) -> Result<Value> {
    let origin = http::Origin::parse(s(config, "url")).map_err(|_| "not-installed")?;
    let secret = winapi::read_protected(&dir.join("key.dpapi")).map_err(|_| "not-installed")?;
    if !util::machine_key(&secret.0) {
        return Err("not-installed");
    }
    let Some(signed) = signed else {
        return http::get(&origin, "/api/machine/me", &secret.0).map_err(|_| "network");
    };
    match http::post(&origin, "/api/machine/guard", &secret.0, &json!(signed)) {
        Ok((200, body)) => serde_json::from_slice(&body).map_err(|_| "network"),
        Ok((403, _)) => Err("other-key"),
        Ok((409, _)) => Err("clock"),
        // A server from before 1.28 remembers nothing.
        Ok((404, _)) => Ok(json!({"guarded":signed["key"]})),
        _ => Err("network"),
    }
}

fn register(state: &mut State, hello: &HelloKey, key: &PublicKey, me: &Value) -> Result<()> {
    let guarded = me.get("guarded").filter(|v| !v.is_null());
    if guarded.is_some_and(|n| *n != hello.n) {
        return Err("other-key");
    }
    let mut entries = signing::signers(&state.store).map_err(|_| SAVE)?.to_vec();
    if (state.sealed() && !state.matches(key)) || (guarded.is_some() && !state.sealed()) {
        // Somebody else changed the settings: back to what the owner last confirmed, or to the strict side.
        let previous = state.verified(key).map(|p| p["settings"].clone()).unwrap_or_default();
        let known = previous["signers"].as_array();
        entries.retain(|e| {
            known.is_some_and(|keys| keys.iter().any(|old| old["key_id"] == e["key_id"]))
                && signing::trusted_key(e).is_ok()
        });
        for name in ["unsigned_box", "merge_config_changes", "team_goals"] {
            put(&mut state.config, name, previous[name] == true);
        }
        let free = previous["unsigned_check"] == "free";
        put(&mut state.config, "unsigned_check", if free { "free" } else { "strict" });
    }
    for (field, remote) in [("account_id", "user_id"), ("machine_id", "machine_id")] {
        let id = me
            .get(remote)
            .or_else(|| me.get(field))
            .and_then(Value::as_str)
            .filter(|id| util::uuid(id))
            .ok_or("network")?;
        if state.store.get(field).is_some_and(|value| value != id) {
            return Err("other-account");
        }
        put(&mut state.store, field, id);
    }
    if !entries.iter().any(|e| e["key_id"] == key.id) {
        let name = util::clean_title(&format!("{} のパソコン版", setup::native().computer_name()));
        entries.push(json!({"kty":"RSA","n":hello.n,"e":hello.e,"key_id":key.id,"name":name,"added_at":millis()}));
    }
    put(&mut state.store, "version", 1);
    put(&mut state.store, "signers", entries);
    Ok(())
}

fn change(
    dir: &Path,
    op: Op,
    auth: &impl Auth,
    server: impl Fn(&Path, &Record, Option<&Record>) -> Result<Value>,
) -> Result<()> {
    if !dir.join("config.json").is_file() {
        return Err("not-installed");
    }
    let mut state = State::load(dir)?;
    if matches!(op, Op::On | Op::Off) && !state.sealed() {
        return Err(NEEDED);
    }
    let (hello, key) = public(auth.key())?;
    let allow = op == Op::On || (op == Op::Protect && !codex::is_codex(&state.config));
    if matches!(op, Op::On | Op::Off) && !state.matches(&key) {
        return Err(NEEDED);
    }
    if allow {
        if op == Op::On && !yes(&state.config, "require_signature") {
            return Err(NEEDED);
        }
        vouch::supported(&state.config).map_err(|_| "claude-too-old")?;
    }
    match op {
        Op::Protect => {
            let me = server(dir, &state.config, None)?;
            register(&mut state, &hello, &key, &me)?;
            put(&mut state.config, "require_signature", true);
            put(&mut state.config, "owner_check", true);
        }
        Op::Unprotect => {
            let me = server(dir, &state.config, None)?;
            if me.get("guarded").is_some_and(|n| !n.is_null() && *n != hello.n) {
                return Err("other-key");
            }
            put(&mut state.config, "require_signature", false);
            state.config.shift_remove("owner_check");
        }
        Op::On | Op::Off => {}
        Op::Uninstall => return Err(NEEDED),
    }
    if allow {
        put(&mut state.config, "vouch", true);
    } else {
        state.config.shift_remove("vouch");
    }
    let seal = state.challenge(auth, &key, op.name())?;
    let mut signed = seal.clone();
    put(&mut signed, "key", hello.n.as_str());
    let config = state.config.clone();
    let tell = || match server(dir, &config, Some(&signed)) {
        Ok(held) if op == Op::Unprotect || held["guarded"] == hello.n.as_str() => Ok(()),
        Ok(_) => Err("other-key"),
        // The stricter side needs no network: the server knows this PC since it was protected.
        Err("network") if op == Op::Off => Ok(()),
        Err(code) => Err(code),
    };
    if op != Op::Unprotect {
        // The server first. Had a program of this PC given it another key before, it could take the protections away
        // with that key later: nothing is written then.
        return state.commit(dir, Some(seal), allow, true, tell);
    }
    // Here this PC comes first: stopped half way, the server still asks for the seal and nothing runs. The other way
    // round this PC would look protected while the server had already forgotten it.
    let before = state.raw.clone();
    state.commit(dir, None, false, true, || Ok(()))?;
    match tell() {
        // Whether the server heard it is not known.
        Err("network") => Err("half-way"),
        Err(code) => {
            let _lock = state.unchanged(dir)?;
            write(dir, &state.raw, &before)?;
            Err(code)
        }
        Ok(()) => Ok(()),
    }
}

pub fn run(dir: &Path, op: Op, task: &str) -> i32 {
    if op == Op::Uninstall {
        return uninstall(
            dir,
            &setup::UninstallArgs {
                remove_config: true,
                task_name: task.into(),
            },
            true,
        );
    }
    finish(change(dir, op, &Desktop, server))
}

fn authorize_remove(dir: &Path, desktop: bool, auth: &impl Auth) -> Result<()> {
    if !dir.join("owner.json").try_exists().map_err(|_| SAVE)?
        && !dir.join("config.json").try_exists().map_err(|_| SAVE)?
    {
        return Ok(());
    }
    let state = State::leftovers(dir)?;
    if !state.sealed() {
        return Ok(());
    }
    let found = auth.key();
    if matches!(found, Found::None) {
        return Ok(());
    }
    if !desktop {
        return Err(NEEDED);
    }
    let (_, key) = public(found)?;
    state.challenge(auth, &key, Op::Uninstall.name())?;
    state.unchanged(dir).map(drop)
}

pub fn uninstall(dir: &Path, args: &setup::UninstallArgs, desktop: bool) -> i32 {
    if let Err(code) = authorize_remove(dir, desktop, &Desktop) {
        return finish(Err(code));
    }
    // The hook in the user's own Claude Code settings would call a program that is gone. Only the one of this folder.
    if args.remove_config && hook::remove(&sessions::home(), dir).is_err() {
        println!("注意: Claude Code の設定から、照合のフックを外せませんでした。settings.json の --vouch-origin の行を消してください。");
    }
    if !desktop {
        return setup::uninstall(&setup::native(), dir, args, &mut io::stdout().lock());
    }
    let mut out = Vec::new();
    let result = setup::uninstall(&setup::native(), dir, args, &mut out);
    if result == 0 {
        let _ = io::stdout().write_all(&out);
        return 0;
    }
    match String::from_utf8_lossy(&out).lines().last() {
        Some("RESULT=NG bad-args") => finish(Err("bad-args")),
        Some("RESULT=NG task-failed") => finish(Err("task-failed")),
        _ => finish(Err("remove-failed")),
    }
}

/// The Claude Code or Codex of this PC: the one in config.json, or before the setup the one `--setup` would take.
fn tool(p: &impl Platform, config: Option<&Record>) -> (&'static str, Option<PathBuf>) {
    if let Some(config) = config {
        let codex = codex::is_codex(config);
        let path = PathBuf::from(s(config, if codex { "codex_path" } else { "claude_path" }));
        return (if codex { "codex" } else { "claude" }, path.is_file().then_some(path));
    }
    p.refresh_path();
    match (p.find_claude(), p.find_codex()) {
        (Some(claude), _) => ("claude", Some(claude)),
        (None, Some(codex)) => ("codex", Some(codex)),
        (None, None) => ("none", None),
    }
}

/// Whether Claude Code has the remote control the vouch window needs. Runs it, so only with `--login`.
fn remote_control(config: Option<&Record>, claude: &Path) -> bool {
    let mut config = config.cloned().unwrap_or_default();
    put(&mut config, "claude_path", claude.to_string_lossy());
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let _ = tx.send(vouch::remote_control(&config).is_ok());
    });
    rx.recv_timeout(Duration::from_secs(20)).unwrap_or(false)
}

fn report(dir: &Path, home: &Path, login: bool, auth: &impl Auth, p: &impl Platform) -> Value {
    let installed = ["config.json", "key.dpapi"].iter().any(|file| dir.join(file).exists());
    let state = installed.then(|| State::load(dir).ok()).flatten();
    let config = state.as_ref().map(|s| &s.config);
    let guard = match state.as_ref().map(|s| s.check(auth)) {
        Some(Guard::Open) => "open",
        Some(Guard::Ok) => "ok",
        Some(Guard::Unknown) => "unknown",
        Some(Guard::Changed) => "changed",
        // Only a half installed folder has no config.json; one that cannot be read stops every request.
        None if installed && dir.join("config.json").exists() => "changed",
        None => "open",
    };
    let (hello_key, key) = match auth.key() {
        Found::None => ("no", None),
        found => public(found).map_or(("unavailable", None), |(_, key)| ("yes", Some(key))),
    };
    let entries = state.as_ref().and_then(|s| signing::signers(&s.store).ok()).unwrap_or_default();
    let ids: Vec<(String, &str)> = entries
        .iter()
        .filter_map(|e| Some((signing::trusted_key(e).ok()?.id, e["name"].as_str()?)))
        .collect();
    let (runner, path) = tool(p, config);
    let entry = hook::entry(dir).ok().and_then(|e| serde_json::to_string_pretty(&e).ok());
    let mut result = json!({
        "v":1,
        "version":env!("CARGO_PKG_VERSION"),
        "installed":installed,
        "running":winapi::Mutex::running(dir,&crate::default_dir()),
        "runner":runner,
        "claude":runner == "claude" && path.is_some(),
        "require_signature":config.is_some_and(|c| yes(c,"require_signature")),
        "vouch":config.is_some_and(vouch::enabled),
        "guard":guard,
        "hello_key":hello_key,
        "key_registered":key.is_some_and(|key| ids.iter().any(|(id, _)| *id == key.id)),
        "signers":ids.iter().map(|(id, name)| json!({"name":name,"fingerprint":signing::fingerprint(id)})).collect::<Vec<_>>(),
        "window":config.map_or("off", |c| vouch::state(dir, c, util::now_ms())),
        "hook":hook::state(home, dir),
        "hook_file":hook::file(home).to_string_lossy(),
        "hook_entry":entry.unwrap_or_default()
    });
    if let (true, Some(path)) = (login, path) {
        let checked = if runner == "codex" {
            p.codex_login(&path)
        } else {
            result["vouch_supported"] = json!(remote_control(config, &path));
            p.claude_login(&path)
        };
        result["login"] = json!(match checked {
            setup::Login::Ok => "ok",
            setup::Login::No => "no",
            setup::Login::Unsure | setup::Login::NoModel => "unsure",
        });
    }
    result
}

pub fn status(dir: &Path, login: bool) -> i32 {
    println!("{}", report(dir, &sessions::home(), login, &Desktop, &setup::native()));
    0
}

const REASONS: &[(&str, &str)] = &[
    (
        "task-failed",
        "常駐の設定を外せません。パソコンを再起動してもう一度押してください。",
    ),
    (
        "remove-failed",
        "受け取り役のファイルを消せません。パソコンを再起動してもう一度押してください。",
    ),
    (
        "bad-args",
        "指定した内容を確認できません。パソコン版を更新してもう一度お試しください。",
    ),
    (
        "from-ai",
        "受け取り役が動かした AI からは、設定を変えられません。パソコン版のトレイの「セットアップ」から、ご本人が操作してください。",
    ),
    (
        NEEDED,
        "この操作には Windows Hello の本人確認が要ります。パソコン版のトレイの「セットアップ」から進めてください。",
    ),
    (
        "not-installed",
        "受け取り役が入っていません。Yuirelay の画面で「セットアップを始める」を押してください。",
    ),
    (
        MISSING,
        "このパソコンに署名の鍵がありません。パソコン版のトレイの「セットアップ」から作ってください。",
    ),
    (
        UNAVAILABLE,
        "Windows Hello を使えません。Windows のサインイン設定を確認してからやり直してください。",
    ),
    (
        "canceled",
        "本人確認を中止しました。続けるときはもう一度ボタンを押してください。",
    ),
    (
        BAD,
        "本人確認の署名が一致しません。パソコン版を開き直してやり直してください。",
    ),
    (
        CHANGED,
        "確認中に設定が変わりました。画面を開き直して内容を確かめてください。",
    ),
    (
        "other-account",
        "登録したアカウントかパソコンが違います。パソコン版で接続先を確認してください。",
    ),
    (
        "other-key",
        "前の Windows Hello の鍵で守られています。「変える・外す」の「このパソコンを外す」を押してから、もう一度セットアップしてください。",
    ),
    (
        "clock",
        "パソコンの時計がずれているので、本人確認を受け付けられません。Windows の設定の「日付と時刻」で「今すぐ同期」を押してから、もう一度お試しください。",
    ),
    (
        "half-way",
        "このパソコンの設定は外しましたが、サーバーに伝わったか分かりません。依頼が動かなければ、「署名と照合を入れる」を押してから、もう一度「署名必須をやめる」を押してください。",
    ),
    (
        "network",
        "通信できません。ネットのつながりを確認してもう一度押してください。",
    ),
    (
        "claude-too-old",
        "照合の受け口を使えません。Claude Code を更新してからやり直してください。",
    ),
    (
        "remote-failed",
        "リモート操作の許可を保存できません。Claude Code を閉じてもう一度押してください。",
    ),
    (
        SAVE,
        "設定を保存できません。設定フォルダの空き容量と書き込み許可を確認してください。",
    ),
    (
        "hook-unreadable",
        "Claude Code の設定を読めません。設定ファイルの書き方を確認してください。",
    ),
    (
        "hook-failed",
        "会話の照合を設定できません。Claude Code を閉じてもう一度押してください。",
    ),
];

pub fn reason(code: &str) -> &'static str {
    REASONS
        .iter()
        .find(|(c, _)| *c == code)
        .map_or("設定を確認してやり直してください。", |(_, text)| text)
}

pub fn finish(result: Result<()>) -> i32 {
    match result {
        Ok(()) => {
            println!("RESULT=OK");
            0
        }
        Err(code) => {
            println!("{}\nRESULT=NG {code}", reason(code));
            1
        }
    }
}

#[cfg(test)]
mod tests;
