use super::*;
use crate::{http, winapi, owner, hook, remote, hello};
use std::io::{self, Write};

#[derive(Debug, PartialEq)]
pub enum Command {
    List,
    Trust,
    Remove(String),
    Mode(Unsigned),
    Vouch(bool),
    /// `--check-mode free|strict`: what the check command of an unsigned request may be (check.rs).
    FreeCheck(bool),
}
/// What this PC does with a request that has no signature (`--signature-mode`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Unsigned {
    /// `require`: refused.
    Refuse,
    /// `box`: refused, except a request made for the box, which runs in it (safebox.rs).
    Box,
    /// `allow`: runs like a signed one.
    Run,
}

#[cfg(windows)]
pub(crate) fn terminal() -> bool {
    use windows_sys::Win32::System::Console::{GetConsoleMode, GetStdHandle, STD_INPUT_HANDLE};
    let mut mode = 0;
    unsafe { GetConsoleMode(GetStdHandle(STD_INPUT_HANDLE), &mut mode) != 0 }
}

#[cfg(target_os = "macos")]
pub(crate) fn terminal() -> bool {
    unsafe extern "C" {
        fn isatty(fd: i32) -> i32;
    }
    unsafe { isatty(0) == 1 }
}

pub fn run(dir: &Path, cmd: &Command) -> i32 {
    if !terminal() {
        eprintln!("標準入力が端末のときだけ署名の設定を扱えます。");
        return 1;
    }
    match execute(dir, cmd) {
        Ok(()) => 0,
        Err(message) => {
            eprintln!("{message}");
            1
        }
    }
}

fn execute(dir: &Path, cmd: &Command) -> Result<()> {
    let mut state = owner::State::load(dir).map_err(|_| CONFIG_ERROR)?;
    let config = &mut state.config;
    if let Command::Mode(mode) = cmd {
        if *mode == Unsigned::Box {
            safebox::supported(config)?;
        }
        // A receiver from before the box only knows require_signature, so with `box` it refuses every unsigned request.
        util::put(config, "require_signature", *mode != Unsigned::Run);
        if *mode == Unsigned::Box {
            util::put(config, "unsigned_box", true);
        } else {
            config.shift_remove("unsigned_box");
        }
        state.terminal(dir, operation(cmd), false).map_err(owner::reason)?;
        println!("{}", describe(dir, &state.config)?);
        return Ok(());
    }
    if let Command::Vouch(on) = cmd {
        if *on {
            if !util::yes(config, "require_signature") {
                return Err("先に --signature-mode require か box にしてください。");
            }
            vouch::supported(config)?;
            util::put(config, "vouch", true);
        } else {
            config.shift_remove("vouch");
        }
        state.terminal(dir, operation(cmd), false).map_err(owner::reason)?;
        println!("{}", describe(dir, &state.config)?);
        if *on {
            println!("Claude Code の会話から出した依頼も照合するときは、README の「元の会話の照合」のフックを、自分の Claude Code の設定に足してください。");
        }
        return Ok(());
    }
    if let Command::FreeCheck(free) = cmd {
        if *free {
            util::put(config, "unsigned_check", "free");
        } else {
            config.shift_remove("unsigned_check");
        }
        state.terminal(dir, operation(cmd), false).map_err(owner::reason)?;
        println!("{}", describe(dir, &state.config)?);
        return Ok(());
    }
    let store = &mut state.store;
    let entries = signers(store)?;
    match cmd {
        Command::Mode(_) | Command::FreeCheck(_) | Command::Vouch(_) => unreachable!(),
        Command::List => {
            println!("{} / 登録数 {}", describe(dir, config)?, entries.len());
            for entry in entries {
                let key = trusted_key(entry)?;
                println!("{}  {}  {}", label(entry), fingerprint(&key.id), key.id);
            }
            Ok(())
        }
        Command::Remove(prefix) => {
            let index = select(entries, prefix)?;
            let mut kept = entries.to_vec();
            let removed = kept.remove(index);
            util::put(store, "signers", kept);
            state.terminal(dir, "remove", true).map_err(owner::reason)?;
            println!("登録を解除しました。{}", fingerprint(&trusted_key(&removed)?.id));
            Ok(())
        }
        Command::Trust => trust(dir, &mut state),
    }
}

fn describe(dir: &Path, config: &Record) -> Result<String> {
    let place = if safebox::enabled(config) { "（箱の依頼だけは、署名なしでも箱の中で動かします）" } else { "" };
    let check = if check::free_for_unsigned(config) { "自由" } else { "決まった形だけ" };
    let status = if !vouch::enabled(config) {
        "受け付けない"
    } else if vouch::receiving(dir, now_ms()) {
        "受け付ける（受け口は動いている）"
    } else {
        "受け付ける（受け口はまだ動いていない）"
    };
    Ok(format!("require_signature = {}{place} / 署名の無い依頼の確かめコマンド = {check} / 照合OK = {status}", required(config)?))
}

fn select(entries: &[Value], input: &str) -> Result<usize> {
    let prefix = input.trim().replace('-', "").to_ascii_lowercase();
    if !(8..=64).contains(&prefix.len()) || !prefix.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("指紋か key_id の先頭8字以上を指定してください。");
    }
    let mut found = None;
    for (i, entry) in entries.iter().enumerate() {
        if trusted_key(entry)?.id.starts_with(&prefix) && found.replace(i).is_some() {
            return Err("複数の鍵が該当します。もっと長く指定してください。");
        }
    }
    found.ok_or("該当する鍵がありません。")
}

fn label(entry: &Value) -> String {
    util::clean_title(entry["name"].as_str().unwrap_or_default())
}

/// The last 8 characters are hidden here and must be read from the signing device's own screen,
/// so they cannot be copied from this terminal (32 bits checked by machine, the first 12 by eye).
fn masked(id: &str) -> String {
    let shown = fingerprint(id);
    format!("{}-????-????", &shown[..14])
}

fn confirmed(id: &str, input: &str) -> bool {
    let typed: String = input.trim().chars().filter(|c| *c != '-' && *c != ' ').collect();
    typed.eq_ignore_ascii_case(&id[12..20])
}

fn confirm(id: &str) -> Result<bool> {
    const FAILED: &str = "端末で確認できませんでした。";
    print!("署名する端末の画面に出ている指紋の、最後の 8 字（? の所）を入力してください（空欄で見送り）> ");
    io::stdout().flush().map_err(|_| FAILED)?;
    let mut line = String::new();
    io::stdin().read_line(&mut line).map_err(|_| FAILED)?;
    Ok(confirmed(id, &line))
}

fn operation(cmd: &Command) -> &'static str {
    match cmd {
        Command::Mode(_) => "signature-mode",
        Command::FreeCheck(_) => "check-mode",
        Command::Vouch(true) => "vouch-on",
        Command::Vouch(false) => "vouch-off",
        _ => unreachable!(),
    }
}

fn trust(dir: &Path, state: &mut owner::State) -> Result<()> {
    let config = &state.config;
    const FETCH: &str = "パソコンの情報か署名用の公開鍵を取得できません。";
    let origin = http::Origin::parse(s(config, "url")).map_err(|_| CONFIG_ERROR)?;
    let secret = winapi::read_protected(&dir.join("key.dpapi")).map_err(|_| FETCH)?;
    if !util::machine_key(&secret.0) {
        return Err(FETCH);
    }
    let me = http::get(&origin, "/api/machine/me", &secret.0).map_err(|_| FETCH)?;
    let offers = http::get(&origin, "/api/machine/signer-offers", &secret.0).map_err(|_| FETCH)?;
    register_with(state.store.clone(), &me, &offers, confirm, |store| {
        state.store = store.clone();
        state.terminal(dir, "trust", true).map_err(owner::reason)
    })
}

#[cfg(test)]
fn register(path: &Path, store: Record, me: &Value, offers: &Value, ask: impl FnMut(&str) -> Result<bool>) -> Result<()> {
    register_with(store, me, offers, ask, |store| save(path, store))
}

fn register_with(
    mut store: Record,
    me: &Value,
    offers: &Value,
    mut ask: impl FnMut(&str) -> Result<bool>,
    mut commit: impl FnMut(&Record) -> Result<()>,
) -> Result<()> {
    const FETCH: &str = "公開鍵かパソコンの情報が正しくありません。";
    let mut entries = signers(&store)?.to_vec();
    let initial = store.is_empty();
    for (field, remote) in [("account_id", "user_id"), ("machine_id", "machine_id")] {
        let id = me[remote].as_str().filter(|t| uuid(t)).ok_or(FETCH)?;
        if !initial && s(&store, field) != id {
            return Err("登録済みのアカウントまたはパソコンと一致しません。");
        }
        util::put(&mut store, field, id);
    }
    util::put(&mut store, "version", 1);
    let offers = offers["offers"].as_array().ok_or(FETCH)?;
    println!("届いた公開鍵は {} 件です。", offers.len());
    for offer in offers {
        let Ok(key) = PublicKey::parse(offer) else {
            eprintln!("{BAD_KEY}");
            continue;
        };
        if offer["key_id"] != key.id {
            eprintln!("{BAD_KEY}");
            continue;
        }
        if entries.iter().any(|e| e["key_id"] == key.id) {
            continue;
        }
        let name = label(offer);
        let date = offer["created_at"]
            .as_str()
            .filter(|t| util::parse_time(t).is_some())
            .ok_or(FETCH)?;
        if name.is_empty() {
            return Err(FETCH);
        }
        println!("名前 {name}\n指紋 {}（最初の 12 字が端末と同じか見比べる）\n届いた時刻 {date}", masked(&key.id));
        if !ask(&key.id)? {
            println!("登録を見送りました。");
            continue;
        }
        entries.push(json!({
            "key_id":key.id, "name":name, "added_at":util::utc_now(),
            "kty":"RSA","n":offer["n"],"e":offer["e"]
        }));
        util::put(&mut store, "signers", entries.clone());
        commit(&store)?;
        println!("登録しました。");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{parse_args, Mode};
    use std::path::PathBuf;

    #[test]
    fn vouch_switch_checks_require_and_preserves_the_other_settings() {
        let f = super::super::tests::Fixture::new();
        let dir = &f.dir;
        let path = dir.join("config.json");
        std::fs::write(&path, "{}").unwrap();
        assert_eq!(execute(dir, &Command::Vouch(true)), Err("先に --signature-mode require か box にしてください。"));
        std::fs::write(&path, r#"{"require_signature":true,"runner":"codex"}"#).unwrap();
        assert!(execute(dir, &Command::Vouch(true)).is_err());
        assert!(!load(&path).unwrap().contains_key("vouch"));
        std::fs::write(&path, r#"{"require_signature":true,"vouch":true,"unsigned_box":true}"#).unwrap();
        assert!(describe(dir, &load(&path).unwrap()).unwrap().ends_with("照合OK = 受け付ける（受け口はまだ動いていない）"));
        execute(dir, &Command::Vouch(false)).unwrap();
        let config = load(&path).unwrap();
        assert!(safebox::enabled(&config) && !config.contains_key("vouch"));
        assert!(describe(dir, &config).unwrap().ends_with("照合OK = 受け付けない"));
    }

    #[cfg(windows)]
    #[test]
    fn vouch_on_probes_remote_control_options() {
        let f = super::super::tests::Fixture::new();
        let dir = &f.dir;
        let path = dir.join("config.json");
        let fake = dir.join("fake-claude.ps1");
        let shell = crate::claude::pwsh(&Record::new()).or_else(check::windows_powershell).unwrap();
        let config = json!({"require_signature":true, "working_directory":dir, "claude_path":fake, "pwsh_path":shell});
        std::fs::write(&path, config.to_string()).unwrap();
        std::fs::write(&fake, "'--spawn --capacity --settings-other'").unwrap();
        assert!(execute(dir, &Command::Vouch(true)).is_err());
        std::fs::write(&fake, "if (($args -join ' ') -eq 'remote-control --help') {'--spawn --settings --capacity'}").unwrap();
        execute(dir, &Command::Vouch(true)).unwrap();
        assert!(vouch::enabled_now(dir));
    }

    #[test]
    fn trusts_only_confirmed_keys_and_pins_machine_and_user() {
        let f = super::super::tests::Fixture::new();
        let path = f.dir.join("offers-test.json");
        let original = load(&f.dir.join("signers.json")).unwrap();
        let mut offer = signers(&original).unwrap()[0].clone();
        offer["created_at"] = json!(util::utc_now());
        let me = json!({"machine_id":original["machine_id"],"user_id":original["account_id"]});
        let offers = json!({"offers":[offer]});
        // Only the hidden last 8 characters count; the shown part and the old 4-character answer are refused.
        assert_eq!(masked(&signers(&original).unwrap()[0]["key_id"].as_str().unwrap()), "FE22-D40D-324E-????-????");
        for wrong in ["FE22", "1d1b\n", "FE22-D40D-324E", "630E-1D1C", "630E1D1"] {
            register(&path, Record::new(), &me, &offers, |id| Ok(confirmed(id, wrong))).unwrap();
            assert!(!path.exists(), "{wrong}");
        }
        register(&path, Record::new(), &me, &offers, |id| Ok(confirmed(id, "630e-1d1b\n"))).unwrap();
        let store = load(&path).unwrap();
        assert_eq!(store["account_id"], me["user_id"]);
        assert_eq!(store["machine_id"], me["machine_id"]);
        let entry = &signers(&store).unwrap()[0];
        assert_eq!(entry["n"], offer["n"]);
        assert!(entry["added_at"].is_string());
        register(&path, store.clone(), &me, &offers, |_| panic!("asked twice")).unwrap();
        for field in ["machine_id", "user_id"] {
            let mut different = me.clone();
            different[field] = json!("88888888-8888-4888-8888-888888888888");
            assert!(register(&path, store.clone(), &different, &offers, |_| panic!("wrong account")).is_err());
        }
        assert_eq!(load(&path).unwrap(), store);
    }

    #[test]
    fn parses_only_one_signing_command() {
        let parse = |args: &str| parse_args(args.split_whitespace().map(Into::into).collect(), PathBuf::default());
        for (args, expected) in [
            ("--signers", Command::List),
            ("--vouch on", Command::Vouch(true)),
            ("--vouch off", Command::Vouch(false)),
            ("--trust-signers", Command::Trust),
            ("--untrust-signer FE22-D40D", Command::Remove("FE22-D40D".into())),
            ("--signature-mode require", Command::Mode(Unsigned::Refuse)),
            ("--signature-mode box", Command::Mode(Unsigned::Box)),
            ("--signature-mode allow", Command::Mode(Unsigned::Run)),
            ("--check-mode free", Command::FreeCheck(true)),
            ("--check-mode strict", Command::FreeCheck(false)),
        ] {
            assert_eq!(parse(args).unwrap().mode, Mode::Signing(expected));
        }
        for args in [
            "--signers --once",
            "--vouch",
            "--vouch yes",
            "--vouch on --once",
            "--vouch-hook --vouch-window",
            "--signers --trust-signers",
            "--untrust-signer",
            "--signature-mode yes",
            "--check-mode",
            "--check-mode off",
            "--check-mode free --once",
        ] {
            assert!(parse(args).is_err());
        }
    }

    #[test]
    fn removal_requires_unique_prefix_and_preserves_settings() {
        let f = super::super::tests::Fixture::new();
        let dir = &f.dir;
        let path = dir.join("signers.json");
        let store = load(&path).unwrap();
        let entries = signers(&store).unwrap();
        assert_eq!(select(entries, "fe22d40d"), Ok(0));
        assert_eq!(select(entries, "FE22-D40D-324E-630E-1D1B"), Ok(0));
        assert!(select(entries, "FE22D40").is_err());
        assert!(select(entries, "12345678").is_err());
        assert!(select(&[entries[0].clone(), entries[0].clone()], "FE22-D40D").is_err());
        execute(dir, &Command::Remove("FE22-D40D".into())).unwrap();
        assert!(signers(&load(&path).unwrap()).unwrap().is_empty());
        let path = dir.join("config.json");
        std::fs::write(&path, r#"{"runner":"codex"}"#).unwrap();
        for (mode, require) in [(Unsigned::Refuse, true), (Unsigned::Run, false)] {
            // Both switch the box off.
            let mut settings = load(&path).unwrap();
            util::put(&mut settings, "unsigned_box", true);
            save(&path, &settings).unwrap();
            execute(dir, &Command::Mode(mode)).unwrap();
            let settings = load(&path).unwrap();
            assert_eq!(settings["runner"], "codex");
            assert_eq!(required(&settings), Ok(require));
            assert!(!settings.contains_key("unsigned_box"));
        }
        // The form of the check commands is a setting of its own: the signature settings stay as they are.
        execute(dir, &Command::Mode(Unsigned::Refuse)).unwrap();
        for free in [true, false] {
            execute(dir, &Command::FreeCheck(free)).unwrap();
            let settings = load(&path).unwrap();
            assert_eq!(check::free_for_unsigned(&settings), free);
            assert_eq!((settings["runner"].as_str(), required(&settings)), (Some("codex"), Ok(true)));
        }
        // The box is not switched on for Codex, nor without a Claude Code that knows it; the settings stay as they are.
        for config in [r#"{"runner":"codex"}"#, r#"{"claude_path":"C:\\none\\claude.exe"}"#, "{}"] {
            std::fs::write(&path, config).unwrap();
            assert!(execute(dir, &Command::Mode(Unsigned::Box)).is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), config);
        }
    }
}


pub fn protect(dir: &Path, home: &Path) -> i32 {
    if !terminal() {
        eprintln!("端末でご本人が操作してください。");
        return 1;
    }
    match guide(dir, home) {
        Ok(()) => 0,
        Err(message) => { eprintln!("{message}"); 1 }
    }
}

fn ask(text: &str) -> Result<bool> {
    loop {
        print!("{text} (y/n) > ");
        io::stdout().flush().map_err(|_| CONFIG_ERROR)?;
        let mut line = String::new();
        if io::stdin().read_line(&mut line).unwrap_or(0) == 0 { return Err("ここで中止しました。") }
        match line.trim().to_ascii_lowercase().as_str() {
            "y" => return Ok(true),
            "n" => return Ok(false),
            _ => {}
        }
    }
}

fn guide(dir: &Path, home: &Path) -> Result<()> {
    if matches!(hello::key(), hello::Found::Key(_)) {
        println!("このパソコンでは、パソコン版の画面からできます。トレイの「セットアップ」を開いてください。");
        return Ok(());
    }
    let load = || owner::State::load(dir).map_err(owner::reason);
    let mut state = load()?;
    if signers(&state.store)?.is_empty() {
        execute(dir, &Command::Trust)?;
        state = load()?;
        if signers(&state.store)?.is_empty() {
            return Err("先に署名する端末から鍵の見本を送ってください。");
        }
    }
    if !required(&state.config)? {
        execute(dir, &Command::Mode(Unsigned::Refuse))?;
        state = load()?;
    }
    if crate::codex::is_codex(&state.config) { return Ok(()) }
    if !vouch::enabled(&state.config) || !remote::allowed(&state.config) {
        if !ask("Claude Code のリモート操作と受け口のフォルダを許可し、照合できた依頼を署名なしで動かしますか？")? {
            return Ok(());
        }
        vouch::supported(&state.config)?;
        util::put(&mut state.config, "vouch", true);
        state.terminal_change(dir, "vouch-on", false, true).map_err(owner::reason)?;
    }
    if hook::state(home, dir) == "off" {
        println!("Claude Code の設定の PostToolUse に次を足します。\n{}", serde_json::to_string_pretty(&hook::entry(dir).map_err(owner::reason)?).map_err(|_| CONFIG_ERROR)?);
        if ask("足しますか？（このパソコンの Claude Code の会話から出した依頼を、その場で照合します）")? {
            hook::set(home, dir, true).map_err(owner::reason)?;
        }
    }
    Ok(())
}

