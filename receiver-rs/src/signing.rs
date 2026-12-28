use crate::{
    check, safebox, vouch,
    util::{self, atomic, now_ms, s, uuid, Record},
};
use ring::{digest, signature};
use serde_json::{json, Value};
use std::path::Path;

type Result<T> = std::result::Result<T, &'static str>;
const BAD_KEY: &str = "署名用の公開鍵が正しくありません。";
const BAD_SIGNATURE: &str = "依頼の署名が一致しません。";
const DAY: i64 = 86_400_000;

pub(crate) fn encode(bytes: &[u8]) -> String {
    const LETTERS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut text = String::new();
    for chunk in bytes.chunks(3) {
        let mut word = [0; 4];
        word[1..=chunk.len()].copy_from_slice(chunk);
        let word = u32::from_be_bytes(word);
        for i in 0..=chunk.len() {
            text.push(LETTERS[((word >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    text
}

/// RFC 4648 §5, unpadded. A nonzero tail would give the same bytes another spelling.
pub(crate) fn decode(text: &str) -> Option<Vec<u8>> {
    if text.len() % 4 == 1 {
        return None;
    }
    let mut bytes = Vec::with_capacity(text.len() / 4 * 3 + 2);
    let (mut bits, mut pending) = (0u16, 0);
    for c in text.bytes() {
        let value = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return None,
        };
        bits = (bits << 6) | u16::from(value);
        pending += 6;
        if pending >= 8 {
            pending -= 8;
            bytes.push((bits >> pending) as u8);
            bits &= (1 << pending) - 1;
        }
    }
    (bits == 0).then_some(bytes)
}

pub(crate) struct PublicKey {
    n: Vec<u8>,
    e: Vec<u8>,
    pub(crate) id: String,
}

impl PublicKey {
    pub(crate) fn parse(jwk: &Value) -> Result<Self> {
        let n = jwk["n"].as_str().ok_or(BAD_KEY)?;
        let e = jwk["e"].as_str().ok_or(BAD_KEY)?;
        // e is 65537 (AQAB) only: a free e would let anyone grind key_id (the fingerprint) without a new n.
        if jwk["kty"] != "RSA" || n.len() > 683 || e != "AQAB" {
            return Err(BAD_KEY);
        }
        let id = sha256(format!("xandurbolte-signer-v1:{n}:{e}").as_bytes());
        let n = decode(n).ok_or(BAD_KEY)?;
        let e = decode(e).ok_or(BAD_KEY)?;
        if !(256..=512).contains(&n.len()) || n[0] == 0 {
            return Err(BAD_KEY);
        }
        Ok(Self { n, e, id })
    }

    pub(crate) fn verify(&self, payload: &[u8], sig: &str) -> Result<()> {
        if sig.len() > 683 {
            return Err(BAD_SIGNATURE);
        }
        let sig = decode(sig).ok_or(BAD_SIGNATURE)?;
        signature::RsaPublicKeyComponents { n: &self.n, e: &self.e }
            .verify(&signature::RSA_PKCS1_2048_8192_SHA256, payload, &sig)
            .map_err(|_| BAD_SIGNATURE)
    }
}

pub(crate) fn sha256(bytes: &[u8]) -> String {
    digest::digest(&digest::SHA256, bytes)
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub(crate) fn fingerprint(id: &str) -> String {
    id.as_bytes()
        .chunks_exact(4)
        .take(5)
        .map(|group| String::from_utf8_lossy(group).to_ascii_uppercase())
        .collect::<Vec<_>>()
        .join("-")
}

#[cfg(test)]
pub(crate) mod tests;

mod commands;
pub(crate) use commands::terminal;
pub use commands::{protect, run, Command, Unsigned};

const STORE_ERROR: &str = "署名の記録を読み書きできません。ファイルを確認してください。";
const CONFIG_ERROR: &str = "config.json の署名設定を確認できません。";

pub(crate) fn load(path: &Path) -> Result<Record> {
    match std::fs::read_to_string(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Record::new()),
        Ok(text) => serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|_| STORE_ERROR),
        Err(_) => Err(STORE_ERROR),
    }
}

fn save(path: &Path, data: &Record) -> Result<()> {
    let bytes = serde_json::to_vec_pretty(data).map_err(|_| STORE_ERROR)?;
    atomic(path, &bytes).map_err(|_| STORE_ERROR)
}

fn required(config: &Record) -> Result<bool> {
    match config.get("require_signature") {
        None => Ok(false),
        Some(v) => v.as_bool().ok_or(CONFIG_ERROR),
    }
}

pub(crate) fn signers(store: &Record) -> Result<&[Value]> {
    if store.is_empty() {
        return Ok(&[]);
    }
    if store.get("version") != Some(&json!(1)) || !uuid(s(store, "account_id")) || !uuid(s(store, "machine_id")) {
        return Err(STORE_ERROR);
    }
    store
        .get("signers")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .ok_or(STORE_ERROR)
}

pub(crate) fn trusted_key(entry: &Value) -> Result<PublicKey> {
    let key = PublicKey::parse(entry)?;
    if entry["key_id"] != key.id {
        return Err(BAD_KEY);
    }
    Ok(key)
}

const BAD_FIELDS: &str = "署名した依頼の欄が正しくありません。";
const NO_TEAM: &str = "グループのゴールの依頼なので、このパソコンは動かしませんでした。グループのゴールの文は、ほかの人も書けるためです。受けるときは、このパソコンで受け取り役を --team-goals on で 1 回動かしてから、もう一度頼んでください。";
const NO_SIGNATURE: &str = "署名の無い依頼なので、このパソコンは動かしませんでした。";
const REPLAY: &str = "この署名の依頼はすでに受け取りました。";
const BINDING: &str = "verified_signature";
const TEMPLATE: &str = include_str!("../../src/shared/request-prompt.json");
pub(crate) mod prompt;

#[test]
fn shared_prompts() {
    let data: Value = serde_json::from_str(include_str!("../../tests/fixtures/request-prompts.json")).unwrap();
    let cases = data.as_array().unwrap();
    assert_eq!(cases.len(), 13);
    for case in cases {
        let r = &case["input"];
        let result = prompt::build(
            r,
            r["id"].as_str().unwrap(),
            r["reply_text"].as_str(),
            r["session"].is_string(),
        )
        .unwrap();
        assert_eq!(result, case["prompt"].as_str().unwrap(), "{}", case["name"]);
    }
}

fn string<'a>(object: &'a Value, name: &str) -> Result<&'a str> {
    object[name].as_str().ok_or(BAD_FIELDS)
}

fn request_fields(fields: &Value) -> Result<()> {
    if !uuid(string(fields, "goal_id")?) || !util::cli_model(string(fields, "model")?) {
        return Err(BAD_FIELDS);
    }
    for name in ["requested_by", "goal_title", "machine_name"] {
        string(fields, name)?;
    }
    let team = fields.get("team").ok_or(BAD_FIELDS)?;
    if !team.is_null() {
        if !uuid(string(team, "id")?) {
            return Err(BAD_FIELDS);
        }
        string(team, "name")?;
    }
    let effort = fields.get("effort").ok_or(BAD_FIELDS)?;
    let check = fields.get("check_command").ok_or(BAD_FIELDS)?;
    if (!effort.is_null() && !effort.as_str().is_some_and(util::effort))
        || (!check.is_null()
            && !check
                .as_str()
                .is_some_and(|c| !c.chars().any(util::invisible) && crate::check::allowed(c)))
    {
        return Err(BAD_FIELDS);
    }
    Ok(())
}

/// `fresh`: the signed time must be within 7 days before and 10 minutes after now. The original request of a reply is
/// checked without it (a conversation can wait for a reply longer than 7 days; the reply itself is fresh and marked).
fn verify(store: &Record, envelope: &Value, id: &str, kind: &str, now: i64, fresh: bool) -> Result<Value> {
    let key_id = string(envelope, "key_id")?;
    let entry = signers(store)?
        .iter()
        .find(|item| item["key_id"] == key_id)
        .ok_or("このパソコンで信頼していない鍵です。")?;
    let payload = string(envelope, "payload")?;
    if payload.encode_utf16().count() > 20_000 {
        return Err(BAD_FIELDS);
    }
    // Verify the original bytes before parsing, without reserializing any signed fields.
    trusted_key(entry)?.verify(payload.as_bytes(), string(envelope, "signature")?)?;
    let fields = prompt::parse_fields(payload)?;
    if fields["v"].as_u64() != Some(1) || fields["kind"] != kind {
        return Err("署名の版または依頼の種類が違います。");
    }
    if !uuid(id) || fields["request_id"] != id {
        return Err("署名した依頼の ID が違います。");
    }
    if fields["account_id"] != s(store, "account_id") {
        return Err("署名したアカウントが違います。");
    }
    let target = string(&fields, "target")?;
    if !(target == s(store, "machine_id") || (kind == "request" && target == "any")) {
        return Err("署名の宛先がこのパソコンと違います。");
    }
    let issued = util::parse_time(string(&fields, "signed_at")?).ok_or(BAD_FIELDS)?;
    if fresh && (issued < now - 7 * DAY || issued > now + 600_000) {
        return Err("署名の時刻が過去7日から10分先までの範囲外です。");
    }
    let body = string(&fields, "text")?;
    if body.contains('\0') || body.chars().count() > 4000 {
        return Err(BAD_FIELDS);
    }
    if kind == "request" {
        request_fields(&fields)?;
    } else if !uuid(string(&fields, "reply_id")?) {
        return Err(BAD_FIELDS);
    }
    Ok(fields)
}

pub(crate) fn seen(dir: &Path, mark: &str) -> Result<bool> {
    Ok(load(&dir.join("signed-seen.json"))?.contains_key(mark))
}

pub(crate) fn mark_seen(dir: &Path, mark: &str, signed_at: &str, now: i64) -> Result<()> {
    let path = dir.join("signed-seen.json");
    let mut seen = load(&path)?;
    let mut valid = true;
    seen.retain(|_, timestamp| {
        let Some(ms) = timestamp.as_str().and_then(util::parse_time) else {
            valid = false;
            return true;
        };
        ms >= now - 8 * DAY
    });
    if !valid {
        return Err(STORE_ERROR);
    }
    if seen.contains_key(mark) {
        return Err(REPLAY);
    }
    util::put(&mut seen, mark, signed_at);
    save(&path, &seen)
}

// The file is an object of UUID -> UUID, in order of last use. serde_json's default
// Map sorts keys, so keep the member order from the file when enforcing the 500-entry limit.
fn sessions(path: &Path) -> Result<Vec<(String, String)>> {
    let raw = match std::fs::read_to_string(path) {
        Ok(data) => data,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(_) => return Err(STORE_ERROR),
    };
    let raw = raw.trim_start_matches('\u{feff}').trim();
    let mut map: Record = serde_json::from_str(raw).map_err(|_| STORE_ERROR)?;
    if map.is_empty() {
        return Ok(vec![]);
    }
    let mut pairs = Vec::new();
    for member in raw[1..raw.len() - 1].split(',') {
        let (name, _) = member.split_once(':').ok_or(STORE_ERROR)?;
        let id: String = serde_json::from_str(name).map_err(|_| STORE_ERROR)?;
        let Some(Value::String(session)) = map.remove(&id) else {
            return Err(STORE_ERROR);
        };
        if !uuid(&id) || !uuid(&session) {
            return Err(STORE_ERROR);
        }
        pairs.push((id, session));
    }
    Ok(pairs)
}

pub(crate) fn receiver_session(dir: &Path, id: &str) -> bool {
    ["signed-sessions.json", vouch::SESSIONS, "box-sessions.json"].iter().any(|name| {
        sessions(&dir.join(name)).map_or(true, |pairs| pairs.iter().any(|(_, sid)| sid.eq_ignore_ascii_case(id)))
    })
}

pub fn verified(request: &Record) -> bool {
    util::yes(request, BINDING)
}

pub fn inherit(source: &Record, dest: &mut Record) {
    for flag in [BINDING, "vouched"] {
        if util::yes(source, flag) {
            util::put(dest, flag, true);
        }
    }
}

/// The conversation kept for a request in a file of `save_session`.
pub fn session_of(path: &Path, id: &str) -> Result<Option<String>> {
    Ok(sessions(path)?.into_iter().find(|(key, _)| key == id).map(|(_, session)| session))
}
pub fn remember(dir: &Path, source: &Record, result: &Value) -> util::Result<()> {
    let id = s(source, "id");
    let file = if util::yes(source, "vouched") {
        vouch::SESSIONS
    } else if verified(source) {
        "signed-sessions.json"
    } else {
        return Ok(());
    };
    if !uuid(id) {
        return Ok(());
    }
    let Some(session) = result["claude_session_id"].as_str().filter(|id| uuid(id)) else {
        return Ok(());
    };
    save_session(&dir.join(file), id, session)
}
/// Keeps the newest 500 pairs of request and conversation, separately for signatures, vouches and the box.
pub fn save_session(path: &Path, id: &str, session: &str) -> util::Result<()> {
    let mut pairs = sessions(path).map_err(|_| ())?;
    if pairs.last().is_some_and(|(k, v)| k == id && v == session) && pairs.len() <= 500 {
        return Ok(());
    }
    pairs.retain(|(k, _)| k != id);
    pairs.push((id.to_owned(), session.to_owned()));
    let members: Vec<_> = pairs
        .iter()
        .skip(pairs.len().saturating_sub(500))
        .map(|(k, v)| format!(r#""{k}":"{v}""#))
        .collect();
    atomic(path, format!("{{{}}}", members.join(",\n")).as_bytes())
}

/// All runners share this entry point. Only a validated claim reaches the launch callback.
pub fn dispatch<T>(dir: &Path, mut request: Record, launch: impl FnOnce(Record) -> T) -> std::result::Result<T, Value> {
    util::mark_bad_session(&mut request);
    prepare(dir, &mut request).map_err(|reason| util::failed("", reason))?;
    Ok(launch(request))
}

/// The receiver rereads the switch at claim time so a running instance sees --signature-mode.
fn prepare(dir: &Path, request: &mut Record) -> Result<()> {
    let (config, store) = crate::owner::admitted(dir, request.get("guarded"))?;
    request.remove("guarded");
    request.remove(BINDING);
    request.remove("vouched");
    let require = required(&config)?;
    let team_allowed = crate::settings::team_goals(&config);
    if !team_allowed && util::yes(request, "team") {
        return Err(NO_TEAM);
    }
    let original = request.get("signed_request").filter(|v| !v.is_null());
    let reply = request.get("signed_reply").filter(|v| !v.is_null());
    if original.is_none() && reply.is_none() {
        // Asked for the box: it runs there or not at all, whatever this PC does with other unsigned requests.
        if util::yes(request, "box") {
            if !safebox::enabled(&config) {
                return Err(safebox::NOT_ACCEPTED);
            }
            *request = safebox::admit(dir, request)?;
            return Ok(());
        }
        if vouch::enabled(&config) {
            if let Some(local) = vouch::admit(dir, request, now_ms())? {
                *request = local;
                return Ok(());
            }
        }
        if require {
            return Err(NO_SIGNATURE);
        }
        request.remove("matched_vouch");
        // Said before the AI starts, not after an hour of work when the check would have run.
        let command = s(request, "check_command").trim();
        let why = check::refusal(&config, command, check::free_for_unsigned(&config));
        if let Some(why) = why.filter(|_| !command.is_empty()) {
            return Err(why);
        }
        return if request.get("prompt").is_some_and(Value::is_string) {
            Ok(())
        } else {
            Err(BAD_FIELDS)
        };
    }
    let id = s(request, "id");
    let now = now_ms();
    let original = original.ok_or("返事に元の依頼の署名がありません。")?;
    let root = verify(&store, original, id, "request", now, reply.is_none())?;
    if !team_allowed && !root["team"].is_null() {
        return Err(NO_TEAM);
    }
    let reply = reply.map(|r| verify(&store, r, id, "reply", now, true)).transpose()?;
    // The reply is bound to the exact signed original (docs §2): a server cannot show one request's
    // text on the signing screen and attach the reply to another signed request.
    if let Some(r) = &reply {
        if r["request_sha256"] != sha256(string(original, "payload")?.as_bytes()) {
            return Err("返事の署名が元の依頼と結び付いていません。");
        }
    }
    let (mark, signed_at, answer, session) = if let Some(r) = &reply {
        let session = session_of(&dir.join("signed-sessions.json"), id)?.unwrap_or_default();
        (
            format!("reply:{id}:{}", string(r, "reply_id")?),
            string(r, "signed_at")?,
            Some(string(r, "text")?),
            session,
        )
    } else {
        (
            format!("request:{id}"),
            string(&root, "signed_at")?,
            None,
            String::new(),
        )
    };
    let prompt = prompt::build(&root, id, answer, !session.is_empty())?;
    let mut verified = util::record(json!({
        "id":id,"prompt":prompt,"goal":{"id":root["goal_id"],"title":root["goal_title"]},
        "model":root["model"],"effort":root["effort"],"check_command":root["check_command"],"claude_session_id":session
    }))
    .map_err(|_| BAD_FIELDS)?;
    mark_seen(dir, &mark, signed_at, now)?;
    util::put(&mut verified, BINDING, true);
    *request = verified;
    Ok(())
}
