use super::*;
use ring::{
    rand::SystemRandom,
    signature::{RsaKeyPair, RSA_PKCS1_SHA256},
};

fn encode(bytes: &[u8]) -> String {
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

fn key(i: usize) -> (Value, RsaKeyPair) {
    let data: Value = serde_json::from_str(include_str!("../testdata/test-signers.json")).unwrap();
    let k = &data["keys"][i];
    let der = k["pkcs8"]
        .as_str()
        .unwrap()
        .trim_end_matches('=')
        .replace('+', "-")
        .replace('/', "_");
    let pair = RsaKeyPair::from_pkcs8(&decode(&der).unwrap()).unwrap();
    (json!({"kty":"RSA","n":k["n"],"e":k["e"]}), pair)
}

fn sign(pair: &RsaKeyPair, bytes: &[u8]) -> String {
    let mut signature = vec![0; pair.public().modulus_len()];
    pair.sign(&RSA_PKCS1_SHA256, &SystemRandom::new(), bytes, &mut signature)
        .unwrap();
    encode(&signature)
}

#[test]
fn unpadded_base64url_and_key_bounds() {
    for invalid in ["0", "AB", "AAB", "A==", "+/", " AA", "AA\n", "AQAB="] {
        assert!(decode(invalid).is_none());
    }
    assert_eq!(decode("-_8"), Some(vec![251, 255]));
    let (mut jwk, _) = key(0);
    for (size, first, valid) in [
        (255, 1, false),
        (256, 0, false),
        (256, 1, true),
        (512, 255, true),
        (513, 1, false),
    ] {
        jwk["n"] = json!(encode(&vec![first; size]));
        assert_eq!(PublicKey::parse(&jwk).is_ok(), valid);
    }
    jwk["n"] = json!(encode(&[255; 256]));
    // Only 65537: other odd exponents (3, 2^32-1) are refused too, so key_id cannot be ground through e.
    for (e, valid) in [
        ("", false),
        ("AQ", false),
        ("Ag", false),
        ("Aw", false),
        ("BA", false),
        ("_____w", false),
        ("AQAAAAE", false),
        ("AAEAAQ", false),
        ("AQAB", true),
    ] {
        jwk["e"] = json!(e);
        assert_eq!(PublicKey::parse(&jwk).is_ok(), valid);
    }
    jwk["e"] = json!("AQAB");
    jwk["kty"] = json!("EC");
    assert!(PublicKey::parse(&jwk).is_err());
}

#[test]
fn fingerprint_matches_first_test_key() {
    let public = PublicKey::parse(&key(0).0).unwrap();
    assert_eq!(
        public.id,
        "fe22d40d324e630e1d1b946145379dede416a0a3706243112714e9e720f301e2"
    );
    assert_eq!(fingerprint(&public.id), "FE22-D40D-324E-630E-1D1B");
}

#[test]
fn verifies_original_bytes_with_trusted_key_only() {
    let (jwk, pair) = key(0);
    let public = PublicKey::parse(&jwk).unwrap();
    let data = "依頼1".as_bytes();
    let sig = sign(&pair, data);
    public.verify(data, &sig).unwrap();
    assert!(public.verify("依頼2".as_bytes(), &sig).is_err());
    assert!(public.verify(data, &sign(&key(1).1, data)).is_err());
    let mut changed = decode(&sig).unwrap();
    changed[0] ^= 1;
    assert!(public.verify(data, &encode(&changed)).is_err());
}

use std::{fs, path::PathBuf};

const ACCOUNT: &str = "44444444-4444-4444-8444-444444444444";
const ID: &str = "11111111-1111-4111-8111-111111111111";
const SESSION: &str = "22222222-2222-4222-8222-222222222222";
const MACHINE: &str = "33333333-3333-4333-8333-333333333333";

pub(super) struct Fixture {
    pub(super) dir: PathBuf,
    original: Value,
    pair: RsaKeyPair,
    id: String,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn envelope(key_id: &str, pair: &RsaKeyPair, fields: &Value) -> Value {
    let payload = serde_json::to_string_pretty(fields).unwrap();
    let signature = sign(pair, payload.as_bytes());
    json!({"payload":payload,"signature":signature,"key_id":key_id})
}

impl Fixture {
    pub(super) fn new() -> Self {
        let (jwk, pair) = key(0);
        let id = PublicKey::parse(&jwk).unwrap().id;
        let dir = PathBuf::from("target").join(format!("signing-test-{}", crate::winapi::unique().unwrap()));
        fs::create_dir(&dir).unwrap();
        let dir = dir.canonicalize().unwrap();
        fs::write(dir.join("config.json"), r#"{"require_signature":true}"#).unwrap();
        let store = json!({"version":1,"account_id":ACCOUNT,"machine_id":MACHINE,"signers":[{"key_id":id,"kty":"RSA","n":jwk["n"],"e":jwk["e"],"name":"test","added_at":util::utc_now()}]});
        fs::write(dir.join("signers.json"), store.to_string()).unwrap();
        let original = json!({"v":1,"kind":"request","request_id":ID,"account_id":ACCOUNT,"target":"any",
            "signed_at":util::utc_now(),"text":"signed text","model":"opus","effort":"high",
            "check_command":"cargo test","goal_title":"verified","goal_id":SESSION,"machine_name":"pc","team":null,"requested_by":"user"});
        Self {
            dir,
            original,
            pair,
            id,
        }
    }
    fn signed(&self, fields: &Value) -> Value {
        envelope(&self.id, &self.pair, fields)
    }
    fn claim(&self) -> Value {
        json!({"id":ID,"prompt":"wrong","model":"haiku","effort":"low","goal":{"title":"wrong"},
            "claude_session_id":MACHINE,"check_command":"npm test","signed_request":self.signed(&self.original)})
    }
    fn reply(&self, target: &str) -> Value {
        self.reply_to(self.claim(), json!({"target":target}))
    }
    /// A signed reply bound (request_sha256) to the claim's signed_request as it is now; `changes` overrides fields.
    fn reply_to(&self, mut claim: Value, changes: Value) -> Value {
        let hash = sha256(claim["signed_request"]["payload"].as_str().unwrap().as_bytes());
        let mut fields = json!({"v":1,"kind":"reply","request_id":ID,"account_id":ACCOUNT,"target":MACHINE,
            "request_sha256":hash,"signed_at":util::utc_now(),"reply_id":SESSION,"text":"answer"});
        for (k, v) in changes.as_object().unwrap() {
            fields[k] = v.clone();
        }
        claim["signed_reply"] = self.signed(&fields);
        claim
    }
    fn reject(&self, claim: Value) {
        let before = load(&self.dir.join("signed-seen.json")).unwrap();
        let rejected = dispatch(&self.dir, util::record(claim).unwrap(), |_| panic!("AI launched")).unwrap_err();
        assert_eq!(rejected["status"], "failed");
        assert!(rejected["error"].as_str().is_some_and(|msg| !msg.is_empty()));
        assert!(rejected["claude_session_id"].is_null());
        assert_eq!(before, load(&self.dir.join("signed-seen.json")).unwrap());
    }
    fn accept(&self, claim: Value) -> Record {
        dispatch(&self.dir, util::record(claim).unwrap(), |request| request).unwrap()
    }
}

#[test]
fn verifies_before_dispatch_and_rejects_replays() {
    let f = Fixture::new();
    let claim = f.claim();
    let r = f.accept(claim.clone());
    assert!(s(&r, "prompt").contains("signed text"));
    assert!(!s(&r, "prompt").contains("wrong"));
    assert_eq!(s(&r, "model"), "opus");
    assert_eq!(s(&r, "effort"), "high");
    assert_eq!(s(&r, "check_command"), "cargo test");
    assert_eq!(s(&r, "claude_session_id"), "");
    assert_eq!(util::title(&r), "verified");
    assert_eq!(load(&f.dir.join("signed-seen.json")).unwrap().len(), 1);
    f.reject(claim);
}

#[test]
fn invalid_envelopes_never_start_ai() {
    let f = Fixture::new();
    let (jwk, other) = key(1);
    let mut untrusted = f.claim();
    untrusted["signed_request"] = envelope(&PublicKey::parse(&jwk).unwrap().id, &other, &f.original);
    f.reject(untrusted);
    let mut changed = f.claim();
    let sig = &mut changed["signed_request"]["signature"];
    let mut raw = decode(sig.as_str().unwrap()).unwrap();
    raw[0] ^= 1;
    *sig = json!(encode(&raw));
    f.reject(changed);
    let mut changed = f.claim();
    let payload = &mut changed["signed_request"]["payload"];
    *payload = json!(payload.as_str().unwrap().replace("signed text", "signed Text"));
    f.reject(changed);
    for (name, value) in [
        ("v", json!(2)),
        ("kind", json!("reply")),
        ("request_id", json!(MACHINE)),
        ("target", json!(SESSION)),
        ("account_id", json!("elsewhere")),
        ("signed_at", json!(util::format_ticks((now_ms() - 7 * DAY - 1) * 10000))),
        ("signed_at", json!(util::format_ticks((now_ms() + 660000) * 10000))),
        ("signed_at", json!(42)),
        ("text", json!(true)),
        ("model", json!(1)),
        ("effort", json!([])),
        ("check_command", json!({})),
        ("goal_title", json!(false)),
        ("goal_id", json!("not-a-uuid")),
        ("team", json!({"id":ID,"name":false})),
        ("requested_by", json!(null)),
        ("machine_name", json!(42)),
        ("model", json!("unknown")),
        ("effort", json!("max")),
        ("text", json!("x".repeat(4001))),
    ] {
        let mut fields = f.original.clone();
        fields[name] = value;
        let mut claim = f.claim();
        claim["signed_request"] = f.signed(&fields);
        f.reject(claim);
    }
}

#[test]
fn reply_rechecks_original_and_resumes_only_local_session() {
    let f = Fixture::new();
    let root = f.accept(f.claim());
    f.reject(f.reply("any"));
    f.reject(f.reply(SESSION));
    let mut wrong = f.reply(MACHINE);
    wrong["signed_request"]["signature"] = json!("bad");
    f.reject(wrong);
    let mut missing = f.reply(MACHINE);
    missing["signed_request"] = Value::Null;
    f.reject(missing);
    let mut run = Record::new();
    util::put(&mut run, "id", ID);
    inherit(&root, &mut run);
    remember(&f.dir, &run, &json!({"claude_session_id":"bad"})).unwrap();
    assert!(!f.dir.join("signed-sessions.json").exists());
    remember(&f.dir, &run, &json!({"claude_session_id":SESSION})).unwrap();
    let claim = f.reply(MACHINE);
    let reply = f.accept(claim.clone());
    assert_eq!(s(&reply, "claude_session_id"), SESSION);
    assert!(s(&reply, "prompt").contains("answer"));
    f.reject(claim);
}

#[test]
fn a_fresh_reply_to_an_old_request_runs_but_an_old_reply_does_not() {
    // A conversation can wait for a reply longer than 7 days: only the reply's own time is checked.
    let f = Fixture::new();
    let mut old = f.original.clone();
    old["signed_at"] = json!(util::format_ticks((now_ms() - 30 * DAY) * 10000));
    let mut alone = f.claim();
    alone["signed_request"] = f.signed(&old);
    let claim = f.reply_to(alone.clone(), json!({}));
    assert!(s(&f.accept(claim), "prompt").contains("answer"));
    // The same old request alone is refused, and so is an old reply.
    f.reject(alone);
    let stale = f.reply_to(f.claim(), json!({"signed_at":util::format_ticks((now_ms() - 8 * DAY) * 10000),"reply_id":MACHINE}));
    f.reject(stale);
}

#[test]
fn a_reply_is_bound_to_the_exact_signed_original() {
    let f = Fixture::new();
    // Another signed request with the same ID (different text): its reply does not fit this original.
    let mut other = f.original.clone();
    other["text"] = json!("another request");
    let mut swapped = f.claim();
    swapped["signed_request"] = f.signed(&other);
    let bound_to_other = f.reply_to(swapped, json!({}));
    let mut claim = f.claim();
    claim["signed_reply"] = bound_to_other["signed_reply"].clone();
    f.reject(claim);
    for hash in [json!(null), json!(""), json!("0".repeat(64)), json!(42)] {
        f.reject(f.reply_to(f.claim(), json!({"request_sha256":hash})));
    }
    let mut missing = f.reply_to(f.claim(), json!({}));
    let mut fields: Value = serde_json::from_str(missing["signed_reply"]["payload"].as_str().unwrap()).unwrap();
    fields.as_object_mut().unwrap().remove("request_sha256");
    missing["signed_reply"] = f.signed(&fields);
    f.reject(missing);
    assert!(s(&f.accept(f.reply(MACHINE)), "prompt").contains("answer"));
}

#[test]
fn missing_session_never_uses_server_id() {
    let f = Fixture::new();
    let reply = f.accept(f.reply(MACHINE));
    assert_eq!(s(&reply, "claude_session_id"), "");
    assert!(s(&reply, "prompt").contains("signed text"));
    assert!(s(&reply, "prompt").contains("answer"));
    let seen = load(&f.dir.join("signed-seen.json")).unwrap();
    assert_eq!(seen.len(), 1);
    assert!(seen.contains_key(&format!("reply:{ID}:{SESSION}")));
}

/// A reply to a request that ran without a signature (docs §2): the server has the device sign the reply and the old
/// request as one new request, and hands it over as such. The sample is the one the server and the devices are tested with.
#[test]
fn a_signed_reply_to_an_unsigned_request_runs_once_as_a_new_conversation() {
    let f = Fixture::new();
    let sample: Value = serde_json::from_str(include_str!("../../../tests/fixtures/legacy-reply-signing.json")).unwrap();
    let mut fields: Value = serde_json::from_str(sample["payload"].as_str().unwrap()).unwrap();
    fields["signed_at"] = json!(util::utc_now());
    let mut claim = f.claim();
    claim["signed_request"] = f.signed(&fields);
    claim["signed_reply"] = Value::Null;
    let run = f.accept(claim.clone());
    // Not the conversation the server names: the old one was never verified here.
    assert_eq!(s(&run, "claude_session_id"), "");
    assert_eq!(s(&run, "model"), "opus");
    assert!(s(&run, "prompt").contains(fields["text"].as_str().unwrap()));
    f.reject(claim.clone());
    // From here on it is a signed request like any other: the next reply is bound to it.
    let next = f.accept(f.reply_to(claim, json!({})));
    assert!(s(&next, "prompt").contains("answer"));
}

#[test]
fn team_switch_checks_both_sources_before_launch() {
    let f = Fixture::new();
    let path = f.dir.join("config.json");
    let unsigned = json!({"id":ID,"prompt":"test","team":true});
    fs::write(&path, "{}").unwrap();
    f.accept(unsigned.clone());
    fs::write(&path, r#"{"team_goals":false}"#).unwrap();
    let mut server = f.claim();
    server["team"] = json!(true);
    let mut signed = f.claim();
    let mut fields = f.original.clone();
    fields["team"] = json!({"id":ID,"name":"team"});
    signed["signed_request"] = f.signed(&fields);
    signed["team"] = json!(false);
    for claim in [unsigned, json!({"team":true,"box":true}), server, signed.clone()] {
        let result = dispatch(&f.dir, util::record(claim).unwrap(), |_| panic!("AI launched")).unwrap_err();
        assert_eq!(result["status"], "failed");
        assert_eq!(result["error"], NO_TEAM);
    }
    f.accept(json!({"id":ID,"prompt":"personal","team":false}));
    fs::write(&path, r#"{"team_goals":true}"#).unwrap();
    f.accept(signed);
}

#[test]
fn switch_applies_to_unsigned_claims_only() {
    let f = Fixture::new();
    let unsigned = json!({"id":ID,"prompt":"old","claude_session_id":SESSION,"verified_signature":true,"vouched":true});
    f.reject(unsigned.clone());
    fs::write(f.dir.join("config.json"), r#"{"require_signature":false}"#).unwrap();
    let r = f.accept(unsigned);
    assert_eq!(s(&r, "prompt"), "old");
    assert!(!r.contains_key("vouched"));
    assert_eq!(s(&r, "claude_session_id"), SESSION);
    assert!(!r.contains_key(BINDING));
    let mut broken = f.claim();
    broken["signed_request"] = json!(false);
    f.reject(broken);
}

#[test]
fn seen_prunes_after_eight_days_and_corruption_stops_claims() {
    let f = Fixture::new();
    let now = now_ms();
    let old = util::format_ticks((now - 8 * DAY - 1) * 10000);
    let fresh = util::format_ticks((now - 8 * DAY) * 10000);
    mark_seen(&f.dir, "old", &old, now).unwrap();
    mark_seen(&f.dir, "fresh", &fresh, now).unwrap();
    mark_seen(&f.dir, "current", &util::utc_now(), now).unwrap();
    let path = f.dir.join("signed-seen.json");
    let seen = load(&path).unwrap();
    assert!(!seen.contains_key("old"));
    assert!(seen.contains_key("fresh"));
    assert_eq!(mark_seen(&f.dir, "current", &util::utc_now(), now), Err(REPLAY));
    fs::write(&path, "{").unwrap();
    assert_eq!(prepare(&f.dir, &mut util::record(f.claim()).unwrap()), Err(STORE_ERROR));
    assert_eq!(fs::read_to_string(path).unwrap(), "{");
}

#[test]
fn replay_marks_use_ids_even_after_resigning() {
    let f = Fixture::new();
    let mut fields = f.original.clone();
    fields["target"] = json!(MACHINE);
    fields["text"] = json!("");
    fields["effort"] = Value::Null;
    fields["check_command"] = Value::Null;
    let mut claim = f.claim();
    claim["signed_request"] = f.signed(&fields);
    let accepted = dispatch(&f.dir, util::record(claim).unwrap(), |r| {
        let seen = load(&f.dir.join("signed-seen.json")).unwrap();
        assert_eq!(seen[&format!("request:{ID}")], fields["signed_at"]);
        r
    })
    .unwrap();
    assert!(accepted["effort"].is_null());
    assert!(accepted["check_command"].is_null());
    f.reject(f.claim());
    let reply = f.reply(MACHINE);
    f.accept(reply.clone());
    let mut changed = reply;
    let mut fields: Value = serde_json::from_str(changed["signed_reply"]["payload"].as_str().unwrap()).unwrap();
    fields["text"] = json!("another");
    changed["signed_reply"] = f.signed(&fields);
    f.reject(changed.clone());
    fields["reply_id"] = json!(MACHINE);
    changed["signed_reply"] = f.signed(&fields);
    f.accept(changed);
    let seen = load(&f.dir.join("signed-seen.json")).unwrap();
    assert_eq!(seen.len(), 3);
    assert_eq!(seen[&format!("reply:{ID}:{SESSION}")], fields["signed_at"]);
}

#[test]
fn signed_sessions_keep_latest_five_hundred_in_file_order() {
    let f = Fixture::new();
    let path = f.dir.join("signed-sessions.json");
    let id = |n: u32| format!("{n:08x}-1111-4111-8111-111111111111");
    let entries: Vec<_> = (1..=500).rev().map(|n| format!(r#""{}":"{SESSION}""#, id(n))).collect();
    fs::write(&path, format!("{{{}}}", entries.join(","))).unwrap();
    let mut run = util::record(json!({"id":id(499)})).unwrap();
    util::put(&mut run, BINDING, true);
    remember(&f.dir, &run, &json!({"claude_session_id":MACHINE})).unwrap();
    for n in [501, 502] {
        util::put(&mut run, "id", id(n));
        remember(&f.dir, &run, &json!({"claude_session_id":SESSION})).unwrap();
    }
    let latest = load(&path).unwrap();
    assert_eq!(latest.len(), 500);
    assert_eq!(latest[&id(499)], MACHINE);
    assert!(!latest.contains_key(&id(500)));
    assert!(!latest.contains_key(&id(498)));
    assert_eq!(latest[&id(502)], SESSION);
}

#[test]
fn rejects_incomplete_fields_and_unwritable_replay_file() {
    let f = Fixture::new();
    for name in [
        "model",
        "effort",
        "team",
        "text",
        "check_command",
        "goal_title",
        "goal_id",
        "machine_name",
        "requested_by",
    ] {
        let mut payload = f.original.clone();
        payload.as_object_mut().unwrap().remove(name);
        let mut claim = f.claim();
        claim["signed_request"] = f.signed(&payload);
        f.reject(claim);
    }
    let mut reply = f.reply(MACHINE);
    let mut fields: Value = serde_json::from_str(reply["signed_reply"]["payload"].as_str().unwrap()).unwrap();
    fields["reply_id"] = json!("bad");
    reply["signed_reply"] = f.signed(&fields);
    f.reject(reply);
    fs::create_dir(f.dir.join("signed-seen.json.tmp")).unwrap();
    f.reject(f.claim());
}

/// A request without a signature runs with the rights of this PC only under `allow`; one made for the box runs in the
/// box or not at all (safebox.rs).
#[test]
fn an_unsigned_request_reaches_the_box_only_when_it_asks_and_this_pc_agrees() {
    let f = Fixture::new();
    let plain = json!({"id":ID,"prompt":"look it up","model":"haiku","effort":"low","goal":{"title":"t"}});
    let mut boxed = plain.clone();
    boxed["box"] = json!(true);
    let set = |config: Value| std::fs::write(f.dir.join("config.json"), config.to_string()).unwrap();
    // `require`, `allow`, half a setting and Codex: no box, and never the usual way instead.
    for config in [
        json!({"require_signature":true}),
        json!({"require_signature":false}),
        json!({"unsigned_box":true}),
        json!({"require_signature":true,"unsigned_box":true,"runner":"codex"}),
    ] {
        set(config);
        f.reject(boxed.clone());
    }
    set(json!({"require_signature":true,"unsigned_box":true}));
    // Without the mark an unsigned request is refused as before, also when the mark is not a plain true.
    f.reject(plain.clone());
    for mark in [json!(false), json!("true"), json!(1), json!(null)] {
        let mut other = plain.clone();
        other["box"] = mark;
        f.reject(other);
    }
    let r = f.accept(boxed.clone());
    assert!(util::yes(&r, "box") && !verified(&r));
    assert!(s(&r, "prompt").starts_with("【受け取り役から】") && s(&r, "prompt").ends_with("look it up"));
    for (field, value) in [("check_command", json!("npm test")), ("claude_session_id", json!(SESSION))] {
        let mut bad = boxed.clone();
        bad[field] = value;
        f.reject(bad);
    }
    // A signed request runs the usual way: the mark of the server does not reach it, and a broken signature is
    // refused instead of falling into the box.
    let mut signed = f.claim();
    signed["box"] = json!(true);
    let mut broken = signed.clone();
    broken["signed_request"]["signature"] = json!("bad");
    f.reject(broken);
    let r = f.accept(signed);
    assert!(verified(&r) && !r.contains_key("box"));
}

#[test]
fn vouch_dispatch_uses_local_words_and_keeps_signatures_separate() {
    let f = Fixture::new();
    let dir = &f.dir;
    fs::write(dir.join("config.json"), r#"{"require_signature":true,"vouch":true}"#).unwrap();
    let claim = json!({"id":ID,"prompt":"wrong","model":"opus","goal":{"title":"wrong"},"check_command":"npm test",
        "claude_session_id":MACHINE,"effort":"low","vouched":true,"verified_signature":true});
    let refused = |id: &str| {
        let mut forged = claim.clone();
        forged["id"] = json!(id);
        let result = dispatch(dir, util::record(forged).unwrap(), |_| panic!("launched")).unwrap_err();
        assert_eq!(result["error"], NO_SIGNATURE);
    };
    let send = |kind: &str, now| {
        let prompt = format!("照合OK\n依頼: {ID}\n種類: {kind}\nゴール: {SESSION} local\nモデル: sonnet\neffort: high\n危ない操作: なし\n本文ここから\nlocal text\n本文ここまで");
        vouch::hook(dir, json!({"prompt":prompt}).to_string().as_bytes(), now)
    };
    refused(ID);
    send("依頼", now_ms() - 31 * 60_000);
    refused(ID);
    send("依頼", now_ms());
    refused(MACHINE);
    let r = f.accept(claim.clone());
    assert!(!verified(&r) && util::yes(&r, "vouched"));
    assert_eq!(r["goal"], json!({"id":SESSION,"title":"local"}));
    assert_eq!((s(&r, "model"), s(&r, "effort"), s(&r, "claude_session_id")), ("sonnet","high",""));
    assert!(r["check_command"].is_null());
    let prompt = s(&r, "prompt");
    assert!(prompt.starts_with("【受け取り役から】") && !prompt.contains("wrong"));
    for part in ["照合OK（Remote Control から届いた）", "このパソコン", "local text"] {
        assert!(prompt.contains(part));
    }
    refused(ID);
    send("依頼", now_ms());
    f.reject(claim.clone());
    let seen = load(&dir.join("signed-seen.json")).unwrap();
    assert!(seen.contains_key(&format!("vouched:{ID}")) && !seen.contains_key(&format!("request:{ID}")));

    let mut run = util::record(json!({"id":ID})).unwrap();
    inherit(&r, &mut run);
    remember(dir, &run, &json!({"claude_session_id":SESSION})).unwrap();
    assert!(!dir.join("signed-sessions.json").exists());
    let signed = f.accept(f.reply(MACHINE));
    assert!(verified(&signed) && !signed.contains_key("vouched"));
    assert_eq!(s(&signed, "claude_session_id"), "");
    remember(dir, &signed, &json!({"claude_session_id":MACHINE})).unwrap();
    send("返事", now_ms());
    let reply = f.accept(claim.clone());
    assert_eq!(s(&reply, "claude_session_id"), SESSION);
    assert!(s(&reply, "prompt").starts_with("【受け取り役から】") && s(&reply, "prompt").contains("local text"));
    assert!(!verified(&reply) && util::yes(&reply, "vouched"));
    refused(ID);
    fs::remove_file(dir.join(vouch::SESSIONS)).unwrap();
    let answer = send("返事", now_ms());
    assert!(answer["reason"].as_str().unwrap().contains("返事は端末で署名してください"));
    refused(ID);
}
