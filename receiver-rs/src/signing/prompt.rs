use super::{Result, BAD_FIELDS, TEMPLATE};
use crate::util::invisible;
use serde_json::Value;

fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

/// JavaScript strings may contain unpaired surrogates. Rust strings cannot.
/// Only repair escapes in display names, and only after the original bytes have been verified.
pub(super) fn parse_fields(raw: &str) -> Result<Value> {
    if let Ok(fields) = serde_json::from_str(raw) {
        return Ok(fields);
    }
    fn escape(bytes: &[u8]) -> Option<u16> {
        let hex = bytes.strip_prefix(b"\\u")?.get(..4)?;
        if !hex.iter().all(u8::is_ascii_hexdigit) {
            return None;
        }
        u16::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()
    }
    let bytes = raw.as_bytes();
    let mut cleaned = Vec::with_capacity(bytes.len());
    let mut i = 0;
    let mut keep = 0;
    let mut name_value = false;
    while i < bytes.len() {
        if bytes[i] != b'"' {
            if !bytes[i].is_ascii_whitespace() && bytes[i] != b':' {
                name_value = false;
            }
            i += 1;
            continue;
        }
        let start = i;
        i += 1;
        while i < bytes.len() && bytes[i] != b'"' {
            if bytes[i] != b'\\' {
                i += 1;
                continue;
            }
            if name_value {
                if let Some(code @ 0xd800..=0xdfff) = escape(&bytes[i..]) {
                    if code < 0xdc00 && matches!(escape(&bytes[i + 6..]), Some(0xdc00..=0xdfff)) {
                        i += 12;
                    } else {
                        cleaned.extend_from_slice(&bytes[keep..i]);
                        i += 6;
                        keep = i;
                    }
                    continue;
                }
            }
            i += 2;
        }
        if i >= bytes.len() {
            return Err(BAD_FIELDS);
        }
        name_value = matches!(
            &raw[start + 1..i],
            "machine_name" | "goal_title" | "requested_by" | "name"
        ) && raw[i + 1..].trim_start().starts_with(':');
        i += 1;
    }
    cleaned.extend_from_slice(&bytes[keep..]);
    serde_json::from_slice(&cleaned).map_err(|_| BAD_FIELDS)
}

fn field(text: &str) -> String {
    let mut clean = String::new();
    let mut in_break = false;
    for c in text.chars() {
        if c.is_control() || matches!(c, '\u{2028}' | '\u{2029}') {
            if !in_break {
                clean.push(' ');
            }
            in_break = true;
        } else if !invisible(c) {
            clean.push(c);
            in_break = false;
        }
    }
    clean.trim().to_owned()
}

fn prefix(text: &str, mut units: usize) -> &str {
    for (at, c) in text.char_indices() {
        let Some(left) = units.checked_sub(c.len_utf16()) else {
            return &text[..at];
        };
        units = left;
    }
    text
}

/// Mirrors buildRequestPrompt. The server counts the condition after "/goal " in UTF-16 units.
pub(crate) fn build(request: &Value, id: &str, reply: Option<&str>, resume: bool) -> Result<String> {
    let template: Value = serde_json::from_str(TEMPLATE).map_err(|_| BAD_FIELDS)?;
    let t = |key: &str| template[key].as_str().ok_or(BAD_FIELDS);
    let r = |key: &str| request[key].as_str().ok_or(BAD_FIELDS);
    let label = |key: &str| template["labels"][key].as_str().ok_or(BAD_FIELDS);
    let mut head = String::new();
    let mut body;
    let mut tail = String::new();
    if let Some(answer) = reply.filter(|_| resume) {
        head.push_str(t("reply_prefix")?);
        body = answer.to_owned();
    } else {
        for key in ["requested_by", "machine_name"] {
            head.push_str(label(key)?);
            head.push_str(&field(r(key)?));
            head.push('\n');
        }
        if let Some(model) = request["model"].as_str() {
            head.push_str(label("model")?);
            head.push_str(template["model_labels"][model].as_str().ok_or(BAD_FIELDS)?);
            if let Some(effort) = request["effort"].as_str() {
                head.push_str(t("effort_before")?);
                head.push_str(effort);
                head.push_str(t("effort_after")?);
            }
            head.push('\n');
        }
        head.push_str(label("goal_title")?);
        head.push_str(&field(r("goal_title")?));
        head.push('\n');
        head.push_str(label("goal_id")?);
        head.push_str(r("goal_id")?);
        head.push('\n');
        let team = &request["team"];
        if !team.is_null() {
            head.push_str(t("team_line_before")?);
            head.push_str(&field(team["name"].as_str().ok_or(BAD_FIELDS)?));
            head.push_str(t("team_line_middle")?);
            head.push_str(team["id"].as_str().ok_or(BAD_FIELDS)?);
            head.push_str(t("team_line_after")?);
        }
        if let Some(check) = request["check_command"].as_str().filter(|v| !v.is_empty()) {
            head.push_str(t("check_line_before")?);
            head.push_str(check);
            head.push_str(t("check_line_after")?);
        }
        head.push_str(label("text")?);
        let original = r("text")?;
        body = if original.is_empty() {
            t("default_request_text")?
        } else {
            original
        }
        .to_owned();
        if let Some(answer) = reply {
            body.push_str("\n\n");
            body.push_str(t("reply_without_session_line")?);
            body.push_str(if answer.is_empty() {
                t("empty_reply_text")?
            } else {
                answer
            });
        }
        tail.push_str("\n\n");
        tail.push_str(t("request_instructions")?);
    }
    tail.push_str("\n\n");
    tail.push_str(t("goal_condition")?);
    let limit = template["prompt_limit"].as_u64().ok_or(BAD_FIELDS)? as usize;
    let left = limit.checked_sub(units(&head) + units(&tail)).ok_or(BAD_FIELDS)?;
    if units(&body) > left {
        let marker = format!("{}{id}{}", t("truncation_before")?, t("truncation_after")?);
        let remaining = left.checked_sub(units(&marker)).ok_or(BAD_FIELDS)?;
        body.truncate(prefix(&body, remaining).len());
        body.push_str(&marker);
    }
    Ok(format!("{}{head}{body}{tail}", t("goal_command")?))
}

#[test]
fn header_keeps_whole_characters() {
    assert_eq!(prefix("あ🦀い", 2), "あ");
    assert_eq!(prefix("あ🦀い", 3), "あ🦀");
    assert_eq!(field("a\n\u{202e}\tb"), "a b");
    let names = parse_fields(r#"{"goal_title":"a\ud800b\ud83e\udd80\udc00","name":"\\ud800"}"#).unwrap();
    assert_eq!(names["goal_title"], "ab🦀");
    assert_eq!(names["name"], r"\ud800");
    assert!(parse_fields(r#"{"text":"a\ud800b"}"#).is_err());
}
