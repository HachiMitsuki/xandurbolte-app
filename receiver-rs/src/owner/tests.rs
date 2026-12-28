use super::*;
use crate::{
    claude,
    signing::tests::{self as fixture, Fixture},
    util::record,
};

pub(super) fn key(index: usize) -> Found {
    let (jwk, _) = fixture::key(index);
    Found::Key(HelloKey {
        n: jwk["n"].as_str().unwrap().into(),
        e: jwk["e"].as_str().unwrap().into(),
    })
}

struct Fake<F>(F);
impl<F: Fn(&str) -> String> Auth for Fake<F> {
    fn key(&self) -> Found {
        key(0)
    }
    fn sign(&self, text: &str) -> Result<String> {
        Ok((self.0)(text))
    }
}
pub(super) fn sign(text: &str) -> String {
    fixture::sign(&fixture::key(0).1, text.as_bytes())
}

fn machine(dir: &Path, _: &Record, signed: Option<&Record>) -> Result<Value> {
    if let Some(signed) = signed {
        return Ok(json!({"guarded":signed["key"]}));
    }
    let store = signing::load(&dir.join("signers.json")).unwrap();
    Ok(json!({"user_id":store["account_id"],"machine_id":store["machine_id"]}))
}

fn pc() -> Fixture {
    let f = Fixture::new();
    fs::write(
        f.dir.join("config.json"),
        r#"{"runner":"codex","require_signature":false}"#,
    )
    .unwrap();
    f
}

fn protect(dir: &Path) {
    change(dir, Op::Protect, &Fake(sign), machine).unwrap();
    assert_eq!(guard(dir), Guard::Ok);
}

#[test]
fn rejects_foreign_replayed_and_modified_challenges_without_writing() {
    let f = pc();
    let dir = &f.dir;
    let original = read(dir).unwrap();
    let replay = std::cell::RefCell::new(String::new());
    let attempt = |signer: &dyn Fn(&str) -> String| {
        assert_eq!(change(dir, Op::Protect, &Fake(signer), machine), Err(BAD));
        assert!(read(dir).unwrap() == original);
    };
    attempt(&|text| {
        *replay.borrow_mut() = sign(text);
        fixture::sign(&fixture::key(1).1, text.as_bytes())
    });
    attempt(&|_| replay.borrow().clone());
    attempt(&|text| sign(&text.replace("\"protect\"", "\"unprotect\"")));
    attempt(&|text| sign(&text.replace("\"require_signature\":true", "\"require_signature\":false")));
    for line in ["", "SIGNATURE ", "SIGNATURE a b", "a", "SIGNATURE=AAAA", "SIGNATURE +/\n"] {
        assert_eq!(signature(line), Err("canceled"));
    }
}

#[test]
fn concurrent_edits_survive_confirmation() {
    for name in ["config.json", "signers.json"] {
        let f = pc();
        protect(&f.dir);
        let dir = &f.dir;
        let mut expected = read(dir).unwrap();
        let index = FILES.iter().position(|&file| file == name).unwrap();
        expected[index].as_mut().unwrap().push(b' ');
        let signer = |text: &str| {
            let _free = lock(dir).unwrap();
            fs::write(dir.join(name), expected[index].as_ref().unwrap()).unwrap();
            sign(text)
        };
        assert_eq!(change(dir, Op::Off, &Fake(signer), machine), Err(CHANGED));
        assert!(read(dir).unwrap() == expected);
    }
}

fn extra(dir: &Path) {
    let mut store = signing::load(&dir.join("signers.json")).unwrap();
    let (mut jwk, _) = fixture::key(1);
    jwk["key_id"] = json!(PublicKey::parse(&jwk).unwrap().id);
    jwk["name"] = json!("extra");
    store["signers"].as_array_mut().unwrap().push(jwk);
    fs::write(dir.join("signers.json"), serde_json::to_vec(&store).unwrap()).unwrap();
}

#[test]
fn tampering_stops_even_signed_launch() {
    for field in [
        "require_signature",
        "vouch",
        "unsigned_check",
        "signers",
        "owner.json",
        "owner_check",
    ] {
        let f = pc();
        let dir = &f.dir;
        protect(dir);
        match field {
            "owner.json" => fs::remove_file(dir.join(field)).unwrap(),
            "signers" => extra(dir),
            _ => {
                let path = dir.join("config.json");
                let mut config = util::read_record(&path).unwrap();
                match field {
                    "owner_check" => {
                        config.shift_remove(field);
                    }
                    "unsigned_check" => put(&mut config, field, "free"),
                    _ => put(&mut config, field, field == "vouch"),
                }
                fs::write(path, serde_json::to_vec(&config).unwrap()).unwrap();
            }
        }
        assert_eq!(guard(dir), Guard::Changed, "{field}");
        for claim in [f.claim(), json!({"prompt":"test"})] {
            assert!(signing::dispatch(dir, record(claim).unwrap(), |_| panic!("launched")).is_err());
        }
    }
}

#[test]
fn repair_removes_injected_keys() {
    for missing in [false, true] {
        let f = pc();
        let dir = &f.dir;
        protect(dir);
        extra(dir);
        if missing {
            fs::remove_file(dir.join("owner.json")).unwrap();
        }
        assert_eq!(guard(dir), Guard::Changed);
        assert_eq!(change(dir, Op::Off, &Fake(sign), machine), Err(NEEDED));
        protect(dir);
        assert_eq!(signing::signers(&State::load(dir).unwrap().store).unwrap().len(), 1);
        signing::dispatch(dir, record(f.claim()).unwrap(), |_| ()).unwrap();
        change(dir, Op::Unprotect, &Fake(sign), machine).unwrap();
        assert_eq!(guard(dir), Guard::Open);
    }
}

#[test]
fn rollback_restores_bytes_and_absence() {
    for existing in [false, true] {
        let f = pc();
        let dir = &f.dir;
        let account = machine(dir, &Record::new(), None).unwrap();
        if existing {
            protect(dir);
        } else {
            fs::remove_file(dir.join("signers.json")).unwrap();
        }
        let original = read(dir).unwrap();
        fs::create_dir(dir.join("owner.json.tmp")).unwrap();
        let next = [Some(vec![1]), Some(vec![2]), Some(vec![3])];
        assert_eq!(write(dir, &original, &next), Err(SAVE));
        assert!(read(dir).unwrap() == original);
        assert_eq!(change(dir, Op::Protect, &Fake(sign), |_, _, signed| Ok(signed.map_or(account.clone(), |s| json!({"guarded":s["key"]})))), Err(SAVE));
        assert!(read(dir).unwrap() == original);
    }
}

#[test]
fn open_and_protected_claude_settings() {
    let f = pc();
    let dir = &f.dir;
    assert_eq!(guard(dir), Guard::Open);
    let normal = Record::new();
    let vouched = record(json!({"vouched":true})).unwrap();
    let read = |request| fs::read_to_string(claude::request_settings(dir, request).unwrap()).unwrap();
    assert_eq!(read(&normal), claude::SETTINGS);
    let old = read(&vouched);
    assert!(old.starts_with(r#"{"permissions":{"deny":["#));
    assert!(old.ends_with(r#"],"denyInsteadOfPrompting":true}}"#));
    signing::dispatch(dir, record(json!({"prompt":"ok"})).unwrap(), |_| ()).unwrap();
    protect(dir);
    for request in [&normal, &vouched] {
        let text = read(request);
        assert!(text.contains("Edit(//") && text.contains(".claude.json)"));
        assert!(text.contains("Bash(*xandurbolte-receiver*)") && text.contains("PowerShell(*xandurbolte-receiver*)"));
    }
}

#[test]
fn from_ai_and_argument_boundaries() {
    let parse = |args: &str| crate::parse_args(args.split_whitespace().map(Into::into).collect(), "dummy".into());
    for args in [
        "--setup --server local --code dummy --require-signature",
        "--uninstall",
        "--protect",
        "--owner protect --task-name test",
        "--origin-hook off",
        "--vouch-consent",
        "--team-goals on",
        "--trust-signers",
        "--vouch on",
        "--signature-mode require",
        "--check-mode strict",
    ] {
        let mode = parse(args).unwrap().mode;
        assert!(crate::forbidden(&mode, true), "{args}");
        assert!(!crate::forbidden(&mode, false));
    }
    for args in ["--setup-status --login", "--signers", "--vouch-origin"] {
        assert!(!crate::forbidden(&parse(args).unwrap().mode, true));
    }
    for args in [
        "--login",
        "--require-signature",
        "--setup-status --task-name a",
        "--origin-hook yes",
        "--owner on",
        "--owner protect --login",
        "--vouch-consent --protect",
        "--owner uninstall --remove-config",
    ] {
        assert!(parse(args).is_err());
    }
}

#[cfg(feature = "insecure-test-hello")]
#[test]
fn fake_hello_protect_status() {
    let f = pc();
    if std::env::var_os("XB_TEST_OWNER_CHILD").is_none() {
        let data: Value = serde_json::from_str(include_str!("../testdata/test-signers.json")).unwrap();
        let encoded = data["keys"][0]["pkcs8"]
            .as_str()
            .unwrap()
            .trim_end_matches('=')
            .replace('+', "-")
            .replace('/', "_");
        let path = f.dir.join("trial.der");
        fs::write(&path, signing::decode(&encoded).unwrap()).unwrap();
        use std::process::{Command, Stdio};
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "owner::tests::fake_hello_protect_status", "--nocapture"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .env("XB_TEST_OWNER_CHILD", "1")
            .env("XB_TEST_HELLO_KEY", &path)
            .env("CLAUDE_CONFIG_DIR", &f.dir)
            .spawn()
            .unwrap();
        let mut challenged = false;
        for line in io::BufReader::new(child.stdout.take().unwrap()).lines() {
            let line = line.unwrap();
            if let Some((_, text)) = line.split_once("CHALLENGE ") {
                let text = &String::from_utf8(signing::decode(text).unwrap()).unwrap();
                assert!(!challenged);
                challenged = true;
                let body: Value = serde_json::from_str(text).unwrap();
                assert!(body["op"] == "protect" && body["settings"]["require_signature"] == true);
                writeln!(child.stdin.take().unwrap(), "SIGNATURE {}", sign(text)).unwrap();
            }
        }
        assert!(child.wait().unwrap().success());
        assert!(challenged);
        return;
    }
    struct TestHello;
    impl Auth for TestHello {
        fn sign(&self, text: &str) -> Result<String> {
            hello::sign(text)
        }
    }
    let path = std::path::PathBuf::from(std::env::var_os("XB_TEST_HELLO_KEY").unwrap());
    assert!(matches!(hello::key(), Found::None));
    fs::write(util::suffix(&path, ".created"), "").unwrap();
    fs::write(f.dir.join("key.dpapi"), "").unwrap();
    change(&f.dir, Op::Protect, &Desktop, machine).unwrap();
    let status = report(&f.dir, &f.dir, false, &TestHello, &setup::native());
    assert_eq!(status["guard"], "ok");
    assert_eq!(status["hello_key"], "yes");
    assert_eq!(status["key_registered"], true);
    change(&f.dir, Op::Off, &TestHello, machine).unwrap();
    fs::write(util::suffix(&path, ".cancel"), "").unwrap();
    assert_eq!(change(&f.dir, Op::Off, &TestHello, machine), Err("canceled"));
}

#[test]
fn registers_local_key_once_and_checks_account() {
    let f = pc();
    let dir = &f.dir;
    let me = machine(dir, &Record::new(), None).unwrap();
    fs::remove_file(dir.join("signers.json")).unwrap();
    change(dir, Op::Protect, &Fake(sign), |_, _, signed| Ok(signed.map_or(me.clone(), |s| json!({"guarded":s["key"]})))).unwrap();
    let state = State::load(dir).unwrap();
    let items = signing::signers(&state.store).unwrap();
    assert_eq!(items.len(), 1);
    assert!(items[0]["name"].as_str().unwrap().ends_with("のパソコン版"));
    assert_eq!(items[0]["added_at"].as_str().unwrap().len(), 24);
    let before = state.raw;
    let mut other = me;
    other["user_id"] = other["machine_id"].clone();
    assert_eq!(
        change(dir, Op::Protect, &Fake(sign), |_, _, _| Ok(other.clone())),
        Err("other-account")
    );
    assert!(read(dir).unwrap() == before);
    protect(dir);
    assert_eq!(signing::signers(&State::load(dir).unwrap().store).unwrap().len(), 1);
}

#[test]
fn terminal_reseals_changes_and_uninstall_checks_key_availability() {
    struct Missing(bool);
    impl Auth for Missing {
        fn key(&self) -> Found {
            if self.0 {
                Found::None
            } else {
                Found::Unavailable
            }
        }
        fn sign(&self, _: &str) -> Result<String> {
            panic!("unexpected confirmation")
        }
    }
    let f = pc();
    let dir = &f.dir;
    assert_eq!(authorize_remove(dir, false, &Missing(false)), Ok(()));
    protect(dir);
    let mut state = State::load(dir).unwrap();
    put(&mut state.config, "team_goals", true);
    state.terminal(dir, "team_goals", false).unwrap();
    assert_eq!(guard(dir), Guard::Ok);
    assert_eq!(state.check(&Missing(true)), Guard::Changed);
    if cfg!(windows) {
        assert_eq!(state.check(&Missing(false)), Guard::Unknown);
    }
    assert_eq!(authorize_remove(dir, false, &Fake(sign)), Err(NEEDED));
    assert_eq!(authorize_remove(dir, false, &Missing(false)), Err(NEEDED));
    assert_eq!(authorize_remove(dir, true, &Missing(false)), Err(UNAVAILABLE));
    assert_eq!(authorize_remove(dir, false, &Missing(true)), Ok(()));
    assert_eq!(authorize_remove(dir, true, &Fake(sign)), Ok(()));
}

/// The words of docs/in-app-setup.md section 2: the desktop app reads exactly these.
#[test]
fn status_line_has_the_agreed_fields() {
    let f = pc();
    let dir = &f.dir;
    let look = || report(dir, dir, false, &Fake(sign), &setup::native());
    let before = look();
    assert!(before["installed"] == true && before["guard"] == "open" && before["runner"] == "codex");
    protect(dir);
    let status = look();
    for (field, value) in [
        ("v", json!(1)),
        ("running", json!(false)),
        ("claude", json!(false)),
        ("require_signature", json!(true)),
        ("vouch", json!(false)),
        ("guard", json!("ok")),
        ("hello_key", json!("yes")),
        ("key_registered", json!(true)),
        ("window", json!("off")),
        ("hook", json!("off")),
    ] {
        assert_eq!(status[field], value, "{field}");
    }
    let signer = status["signers"][0].as_object().unwrap();
    assert_eq!(signer.keys().collect::<Vec<_>>(), ["name", "fingerprint"]);
    assert_eq!(signer["fingerprint"].as_str().unwrap().len(), 24);
    assert!(status["hook_file"].as_str().unwrap().ends_with("settings.json"));
    assert!(status["hook_entry"].as_str().unwrap().contains("--vouch-origin"));
    assert!(status.get("login").is_none() && status.get("vouch_supported").is_none());
    assert!(!status.to_string().contains("key.dpapi"));
    fs::write(dir.join("config.json"), "{").unwrap();
    assert_eq!(look()["guard"], "changed");
}

/// What the desktop app shows and signs (desktop/src-tauri/src/setup.rs `Challenge`), field by field.
#[test]
fn the_signed_text_is_the_agreed_one() {
    let f = pc();
    let seen = std::cell::RefCell::new(String::new());
    let signer = |text: &str| {
        *seen.borrow_mut() = text.to_owned();
        sign(text)
    };
    change(&f.dir, Op::Protect, &Fake(signer), machine).unwrap();
    let text = seen.borrow().clone();
    let body: Value = serde_json::from_str(&text).unwrap();
    let keys = |v: &Value| v.as_object().unwrap().keys().cloned().collect::<Vec<_>>();
    assert_eq!(keys(&body), ["v", "kind", "op", "account_id", "machine_id", "nonce", "at", "settings"]);
    assert_eq!(
        keys(&body["settings"]),
        ["require_signature", "unsigned_box", "unsigned_check", "vouch", "merge_config_changes", "team_goals", "signers"]
    );
    assert_eq!(keys(&body["settings"]["signers"][0]), ["key_id", "name"]);
    assert_eq!(body["settings"]["unsigned_check"], "strict");
    assert_eq!(body["at"].as_str().unwrap().len(), 24);
    let kept = util::read_record(&f.dir.join("owner.json")).unwrap();
    assert!(kept["version"] == 1 && s(&kept, "payload") == text);
}

#[test]
fn a_run_cannot_change_how_its_own_work_is_merged() {
    let f = pc();
    let dir = &f.dir;
    protect(dir);
    let path = dir.join("config.json");
    let mut config = util::read_record(&path).unwrap();
    put(&mut config, "merge_config_changes", true);
    fs::write(&path, serde_json::to_vec(&config).unwrap()).unwrap();
    assert!(!settings::merge_now(dir));
    let mut state = State::load(dir).unwrap();
    assert_eq!(state.terminal(dir, "merge_config_changes", false), Err(NEEDED));
    config.shift_remove("merge_config_changes");
    fs::write(&path, serde_json::to_vec(&config).unwrap()).unwrap();
    let mut state = State::load(dir).unwrap();
    put(&mut state.config, "merge_config_changes", true);
    state.terminal(dir, "merge_config_changes", false).unwrap();
    assert!(settings::merge_now(dir));
}

/// A receiver whose files are broken can still be taken away, but not without the owner.
#[test]
fn a_broken_protected_pc_can_be_removed_by_its_owner() {
    let f = pc();
    let dir = &f.dir;
    protect(dir);
    for file in ["config.json", "signers.json"] {
        fs::write(dir.join(file), "{").unwrap();
    }
    assert_eq!(guard(dir), Guard::Changed);
    assert_eq!(authorize_remove(dir, false, &Fake(sign)), Err(NEEDED));
    let other = |text: &str| fixture::sign(&fixture::key(1).1, text.as_bytes());
    assert_eq!(authorize_remove(dir, true, &Fake(other)), Err(BAD));
    assert_eq!(authorize_remove(dir, true, &Fake(sign)), Ok(()));
}

fn tamper(dir: &Path, change: impl Fn(&mut Record)) {
    let path = dir.join("config.json");
    let mut config = util::read_record(&path).unwrap();
    change(&mut config);
    fs::write(path, serde_json::to_vec(&config).unwrap()).unwrap();
}

fn own() -> String {
    let Found::Key(key) = key(0) else { unreachable!() };
    key.n
}

/// Every mark in the folder can be deleted by a program of the same user. The server still knows.
#[test]
fn deleting_every_mark_does_not_open_a_protected_pc() {
    let f = pc();
    let dir = &f.dir;
    protect(dir);
    let run = |claim: Value| signing::dispatch(dir, record(claim).unwrap(), |r| assert!(r.get("guarded").is_none()));
    let mut signed = f.claim();
    signed["guarded"] = json!(own());
    run(signed.clone()).unwrap();
    extra(dir);
    fs::remove_file(dir.join("owner.json")).unwrap();
    tamper(dir, |c| {
        c.shift_remove("owner_check");
        put(c, "require_signature", false);
        put(c, "team_goals", true);
        put(c, "unsigned_check", "free");
    });
    assert_eq!(guard(dir), Guard::Open);
    let refused = |claim| signing::dispatch(dir, record(claim).unwrap(), |_| panic!("launched")).is_err();
    for claim in [json!({"prompt":"x","guarded":own()}), json!({"prompt":"x","guarded":"other"}), signed] {
        assert!(refused(claim));
    }
    // A server that says nothing: a PC that was never protected.
    run(json!({"prompt":"x"})).unwrap();
    // The owner puts it right with the ordinary button: only this PC's key and the strict settings are left.
    let holds = |key: String| {
        move |dir: &Path, c: &Record, r: Option<&Record>| {
            let mut me = machine(dir, c, r)?;
            me["guarded"] = json!(key);
            Ok(me)
        }
    };
    let known = holds(own());
    change(dir, Op::Protect, &Fake(sign), known).unwrap();
    let state = State::load(dir).unwrap();
    assert_eq!(state.check(&Fake(sign)), Guard::Ok);
    assert_eq!(signing::signers(&state.store).unwrap().len(), 1);
    assert!(!settings::team_goals(&state.config) && !check::free_for_unsigned(&state.config));
    // Protected, but by another key than the one the server remembers.
    assert!(refused(json!({"prompt":"x","guarded":"other"})));
    assert_eq!(change(dir, Op::Protect, &Fake(sign), holds("other".into())), Err("other-key"));
}

/// A program of this PC gave the server its own key just before: nothing may be written as if this PC were safe.
#[test]
fn a_key_that_came_first_stops_the_protection() {
    let f = pc();
    let dir = &f.dir;
    let before = read(dir).unwrap();
    let taken = |answer: Result<Value>| {
        move |dir: &Path, c: &Record, r: Option<&Record>| if r.is_some() { answer.clone() } else { machine(dir, c, r) }
    };
    for (answer, code) in [
        (Ok(json!({"guarded":"other"})), "other-key"),
        (Ok(json!({"guarded":null})), "other-key"),
        (Err("other-key"), "other-key"),
        (Err("network"), "network"),
    ] {
        assert_eq!(change(dir, Op::Protect, &Fake(sign), taken(answer)), Err(code));
        assert!(read(dir).unwrap() == before);
    }
    protect(dir);
    // The stricter side does not wait for the network, but never goes on beside another key.
    change(dir, Op::Off, &Fake(sign), taken(Err("network"))).unwrap();
    assert_eq!(change(dir, Op::Off, &Fake(sign), taken(Err("other-key"))), Err("other-key"));
}

#[test]
fn repair_returns_to_the_settings_the_owner_confirmed() {
    for lost in [false, true] {
        let f = pc();
        let dir = &f.dir;
        tamper(dir, |c| put(c, "team_goals", true));
        protect(dir);
        tamper(dir, |c| {
            put(c, "unsigned_check", "free");
            put(c, "unsigned_box", true);
            put(c, "merge_config_changes", true);
        });
        if lost {
            fs::remove_file(dir.join("owner.json")).unwrap();
        }
        assert_eq!(guard(dir), Guard::Changed);
        protect(dir);
        let now = State::load(dir).unwrap().snapshot().unwrap();
        assert_eq!(now["unsigned_check"], "strict");
        assert!(now["unsigned_box"] == false && now["merge_config_changes"] == false);
        // The confirmed text is the only proof of the looser choice.
        assert_eq!(now["team_goals"], !lost);
    }
}

/// Ending the protections: whatever goes wrong on the way, this PC never looks protected while the server forgot it.
#[test]
fn the_end_of_the_protections_falls_on_the_strict_side() {
    let f = pc();
    let dir = &f.dir;
    protect(dir);
    let before = read(dir).unwrap();
    let down = |_: &Path, _: &Record, _: Option<&Record>| Err("network");
    assert_eq!(change(dir, Op::Unprotect, &Fake(sign), down), Err("network"));
    let other = |_: &Path, _: &Record, _: Option<&Record>| Ok(json!({"guarded":"other"}));
    assert_eq!(change(dir, Op::Unprotect, &Fake(sign), other), Err("other-key"));
    assert!(read(dir).unwrap() == before);
    // The server is only told when the seal is already gone, and with the text the owner signed.
    let answer = |answer: Result<Value>| {
        move |dir: &Path, c: &Record, signed: Option<&Record>| {
            let Some(signed) = signed else { return machine(dir, c, None) };
            assert_eq!(guard(dir), Guard::Open);
            let body: Value = serde_json::from_str(s(signed, "payload")).unwrap();
            assert!(body["op"] == "unprotect" && s(signed, "signature") == sign(s(signed, "payload")));
            assert_eq!(s(signed, "key"), own());
            answer.clone()
        }
    };
    for code in ["other-key", "clock"] {
        assert_eq!(change(dir, Op::Unprotect, &Fake(sign), answer(Err(code))), Err(code));
        assert!(read(dir).unwrap() == before && guard(dir) == Guard::Ok);
    }
    // Not heard: the server goes on asking for the seal, and the same buttons put it right.
    assert_eq!(change(dir, Op::Unprotect, &Fake(sign), answer(Err("network"))), Err("half-way"));
    assert_eq!(guard(dir), Guard::Open);
    assert!(admitted(dir, Some(&json!(own()))).is_err() && admitted(dir, None).is_ok());
    protect(dir);
    change(dir, Op::Unprotect, &Fake(sign), answer(Ok(json!({"guarded":null})))).unwrap();
    assert_eq!(guard(dir), Guard::Open);
    // Only the mark is left of the seal: it goes as well.
    protect(dir);
    fs::remove_file(dir.join("owner.json")).unwrap();
    change(dir, Op::Unprotect, &Fake(sign), machine).unwrap();
    assert_eq!(guard(dir), Guard::Open);
    // Settings that change meanwhile: the server hears nothing.
    protect(dir);
    let edits = |dir: &Path, c: &Record, signed: Option<&Record>| {
        assert!(signed.is_none());
        tamper(dir, |c| put(c, "team_goals", true));
        machine(dir, c, signed)
    };
    assert_eq!(change(dir, Op::Unprotect, &Fake(sign), edits), Err(CHANGED));
}
