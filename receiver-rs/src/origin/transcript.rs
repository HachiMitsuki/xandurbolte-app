use super::{request, Refusal, CREATE, RECEIVER};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    fs::File,
    io::{BufRead, BufReader},
};

#[derive(Default)]
pub(super) struct History {
    pub lines: VecDeque<(&'static str, String)>,
    pub original: Option<Value>,
    size: usize,
    ai: String,
}

fn tail(s: &str, n: usize) -> &str {
    &s[s.char_indices().rev().nth(n - 1).map_or(0, |(i, _)| i)..]
}

fn strip(mut text: &str) -> String {
    let mut out = String::new();
    while let Some((before, tag)) = text.split_once('<') {
        out.push_str(before);
        let pasted = tag.starts_with("pasted_content");
        if !pasted && !tag.starts_with("system-reminder") {
            out.push('<');
            text = tag;
            continue;
        }
        let Some((open, body)) = tag.split_once('>') else { return out };
        let pair = if open == "pasted_content" {
            body.rsplit_once("</pasted_content>")
        } else {
            body.split_once(&format!("</{open}>"))
        };
        let (inside, rest) = pair.unwrap_or((body, ""));
        if pasted {
            out.push_str(&format!("（貼り付けた文 {} 字・本人の言葉ではない）", inside.chars().count()));
        }
        text = rest;
    }
    out.push_str(text);
    out
}

impl History {
    fn push(&mut self, who: &'static str, text: String) {
        self.size += text.chars().count();
        self.lines.push_back((who, text));
        while self.lines.len() > 60 || self.size > 24000 {
            self.size -= self.lines.pop_front().unwrap().1.chars().count();
        }
    }

    fn context(&mut self, text: &str) {
        if !text.is_empty() {
            if !self.ai.is_empty() {
                self.ai.push('\n');
            }
            self.ai.push_str(text);
            self.ai = tail(&self.ai, 1500).to_owned();
        }
    }

    fn say(&mut self, who: &'static str, mut text: String) {
        if text.chars().count() > 4000 {
            text = format!("{}…{}", crate::util::limit_text(&text, 2000), tail(&text, 2000));
        }
        if !self.ai.is_empty() {
            let ai = std::mem::take(&mut self.ai);
            self.push("AI", ai);
        }
        self.push(who, text);
    }

    fn card(&mut self, row: &Value) {
        if !matches!(row["entrypoint"].as_str(), Some("cli" | "claude-desktop")) {
            return;
        }
        let Some(answers) = row["toolUseResult"]["answers"].as_object() else { return };
        for (q, a) in answers {
            let answer = match a {
                Value::String(t) => t.clone(),
                Value::Array(items) if items.iter().all(Value::is_string) => {
                    items.iter().filter_map(Value::as_str).collect::<Vec<_>>().join("、")
                }
                _ => continue,
            };
            if !answer.trim().is_empty() {
                self.context(&format!("質問カード: {q}"));
                self.say("本人", format!("（質問カードの答え）{answer}"));
            }
        }
    }

    pub fn prompt(&self, text: &str, source: &Value) -> String {
        let mut prompt = String::from("会話の記録:\n");
        for (who, line) in &self.lines {
            prompt.push_str(&format!("{}\n", json!({"who":who,"text":line})));
        }
        let mut job = match &self.original {
            Some(old) => json!({"kind":"返事（前に出した依頼の続き）","前の依頼":old["text"],"text":text}),
            None => json!({"kind":"依頼","text":text}),
        };
        job["パソコン"] = source["machine"].clone();
        job["ゴールID"] = source["goal_id"].clone();
        format!("{prompt}\n依頼:\n{job}\n")
    }
}

const UNREADABLE: &str = "元の会話の記録を読めません。";

pub(super) fn read(path: &str, reply: Option<&str>) -> Refusal<History> {
    let file = File::open(path).map_err(|_| UNREADABLE)?;
    let mut history = History::default();
    let mut pending = HashMap::new();
    let mut cards = std::collections::HashSet::new();
    for line in BufReader::new(file).split(b'\n') {
        let Ok(row) = serde_json::from_slice::<Value>(&line.map_err(|_| UNREADABLE)?) else {
            continue;
        };
        if row["isMeta"] == true || row["isSidechain"] == true {
            continue;
        }
        let a = &row["attachment"];
        let queued = a["type"] == "queued_command" && a["commandMode"] == "prompt";
        let (info, content) = match row["type"].as_str() {
            Some("user" | "assistant") => (&row, &row["message"]["content"]),
            Some("attachment") if queued && a["isMeta"] != true && a["isSidechain"] != true => (a, &a["prompt"]),
            _ => continue,
        };
        let blocks = content.as_array().map_or(&[][..], Vec::as_slice);
        let mut parts: Vec<_> = content.as_str().into_iter().collect();
        let mut media = String::new();
        let mut valid = true;
        for b in blocks {
            match b["type"].as_str() {
                Some("text") if b["text"].is_string() => parts.push(b["text"].as_str().unwrap()),
                Some("image") => media.push_str("（画像）"),
                Some("document") => media.push_str("（書類）"),
                _ => valid = false,
            }
            if row["type"] == "assistant" && b["type"] == "tool_use" {
                let Some(key) = b["id"].as_str().filter(|s| !s.is_empty()) else { continue };
                if b["name"] == "AskUserQuestion" {
                    cards.insert(key.to_owned());
                } else if reply.is_some() && b["name"].as_str().is_some_and(|n| n.ends_with(CREATE)) {
                    pending.insert(key.to_owned(), b["input"].clone());
                }
            } else if row["type"] == "user" && b["type"] == "tool_result" {
                let Some(key) = b["tool_use_id"].as_str() else { continue };
                let card = cards.remove(key);
                let old = pending.remove(key);
                if b["is_error"] == true {
                    continue;
                }
                if card {
                    history.card(&row);
                }
                if let (Some(id), Some(input)) = (reply, old) {
                    if request(&b["content"])["id"] == id {
                        history.original = Some(input);
                    }
                }
            }
        }
        let mut text = strip(&parts.join("\n"));
        if row["type"] == "assistant" {
            history.context(&text);
            continue;
        }
        if parts.iter().any(|p| receiver(p)) || receiver(&text) {
            return Err(RECEIVER);
        }
        let trimmed = text.trim_start();
        let tag = matches!(trimmed.as_bytes(), [b'<', b'a'..=b'z', ..]);
        if !valid || trimmed.is_empty() || tag {
            continue;
        }
        if let Some(who) = speaker(&row, info) {
            text.push_str(&media);
            history.say(who, text);
        }
    }
    Ok(history)
}

fn receiver(text: &str) -> bool {
    let t = text.trim_start();
    let t = t.strip_prefix("/goal ").unwrap_or(t).trim_start();
    ["【受け取り役から】", "[Xandurbolte から", "[Yuirelay から"].iter().any(|prefix| t.starts_with(prefix))
}

fn speaker(row: &Value, info: &Value) -> Option<&'static str> {
    if row["isCompactSummary"] == true || row["entrypoint"] == "sdk-cli" {
        return None;
    }
    let typed = row["entrypoint"] == "cli"
        && row["type"] == "user"
        && row["promptSource"] == "typed"
        && row.get("sentAtMs").is_none();
    let trusted = [row, info].iter().all(|v| {
        v["textNotTyped"] != true && v["mayBeFromLink"] != true && v.get("turnOrigin").is_none_or(|o| o == "human")
    });
    // CLI 2.1.357 can omit origin even for locally typed prompts.
    if info["origin"].is_null() {
        return (typed && trusted && row["turnOrigin"] == "human").then_some("本人");
    }
    if info["origin"]["kind"] != "human" {
        return None;
    }
    let direct = typed || row["entrypoint"] == "claude-desktop";
    Some(if direct && trusted { "本人" } else { "本人か分からない" })
}
