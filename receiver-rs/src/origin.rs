//! PostToolUse checks local words only. The receiver compares the saved copy with the draft later.
mod judge;
#[cfg(test)]
mod tests;
mod transcript;

use crate::{signing, util::*, vouch};
use serde_json::{json, Value};
use std::{
    io::{self, Read, Write},
    path::Path,
};

type Refusal<T> = std::result::Result<T, &'static str>;
const CREATE: &str = "__create_claude_request";
const RECEIVER: &str = "受け取り役が始めた会話、またはその可能性がある会話です。";
const MISSING: &str = "元の会話に記録が無い依頼です";
const SCOPE: &str = "本人が頼んだ範囲を超えている依頼です";
const DANGER: &str = "消す・送る・お金が動く・本番に出す仕事が入った依頼です";
const RULES: &str = include_str!("judge-rules.txt");

pub fn run_hook(dir: &Path, home: &Path) -> i32 {
    std::panic::set_hook(Box::new(|_| std::process::exit(0)));
    let Ok(dir) = std::path::absolute(dir) else { return 0 };
    let mut bytes = Vec::new();
    const MAX: usize = 4 << 20;
    if io::stdin().lock().take(MAX as u64 + 1).read_to_end(&mut bytes).is_err() || bytes.len() > MAX {
        return 0;
    }
    let Ok(data) = serde_json::from_slice(&bytes) else {
        return 0;
    };
    let receiver = std::env::var_os("YUIRELAY_RECEIVER").is_some();
    if let Some(answer) = hook(&dir, home, &data, receiver, RULES) {
        let mut out = io::stdout().lock();
        let _ = serde_json::to_writer(&mut out, &answer);
        let _ = out.flush();
    }
    0
}

fn request(value: &Value) -> Value {
    let mut v = value.clone();
    for _ in 0..4 {
        if v["request"].is_object() {
            return v["request"].take();
        }
        v = match v {
            Value::String(s) => serde_json::from_str(&s).unwrap_or_default(),
            Value::Array(a) => a.into_iter().find(|b| b["type"] == "text").unwrap_or_default(),
            mut b if b["type"] == "text" => b["text"].take(),
            _ => return Value::Null,
        };
    }
    v.get_mut("request").map(Value::take).unwrap_or_default()
}

fn clean(text: &str, max: usize) -> String {
    let visible: String = text.chars().filter(|&c| c.is_whitespace() || !invisible(c)).collect();
    limit_text(&visible.split_whitespace().collect::<Vec<_>>().join(" "), max)
}

fn message(text: String, warning: bool) -> Value {
    let prefix = if warning {
        "受け取り役の照合の結果です。次の文を、言い換えずに本人に伝えてください。依頼を出し直したり、文を変えて通そうとしたりしないでください。\n"
    } else {
        ""
    };
    json!({"systemMessage":text,"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":format!("{prefix}{text}")}})
}

struct Job<'a> {
    id: &'a str,
    input: &'a Value,
    reply: bool,
}

impl Job<'_> {
    fn failure(&self, why: &str) -> Value {
        self.warn("照合できなかった依頼です", why)
    }

    fn warn(&self, title: &str, reason: &str) -> Value {
        let id = self.id;
        let field = |s: &str, n| clean(s, n).replace('「', "『").replace('」', "』").replace('・', "･");
        let machine = field(self.input["machine"].as_str().unwrap_or("このパソコン"), 60);
        let mut summary = field(self.input["text"].as_str().unwrap_or_default(), 81);
        if summary.chars().count() > 80 {
            summary.pop();
            summary.push('…');
        }
        let reason = field(reason, 120);
        message(format!("⚠ {title}
・依頼 ID: {id}
・パソコン: {machine}
・中身の要点: 「{summary}」
・理由: {reason}
動かさずに止めてあります。覚えが無ければ署名しないでください。進めたいときは、スマホの Yuirelay で中身を全部読んでから署名してください。"), true)
    }

    fn check(&self, dir: &Path, home: &Path, data: &Value, machine: &Value, rules: &str) -> Refusal<Value> {
        let sid = data["session_id"].as_str().filter(|s| !s.is_empty()).ok_or(RECEIVER)?;
        if signing::receiver_session(dir, sid) {
            return Err(RECEIVER);
        }
        let local = signing::load(&dir.join("signers.json")).unwrap_or_default();
        if !uuid(s(&local, "machine_id")) || machine != s(&local, "machine_id") {
            return Err("このパソコンあての依頼だと確認できません。");
        }
        let id = self.id;
        let history = transcript::read(data["transcript_path"].as_str().unwrap_or_default(), self.reply.then_some(id))?;
        let source = if self.reply {
            history
                .original
                .as_ref()
                .filter(|old| old["text"].as_str().is_some_and(|t| !t.trim().is_empty()))
                .ok_or("元の依頼がこの会話の記録に見つかりません。")?
        } else {
            self.input
        };
        if source["machine"].as_str().is_none_or(|m| m.trim().is_empty()) {
            return Err("パソコンの名指しがありません。");
        }
        if !self.input["check"].is_null() && self.input["check"] != "" {
            return Err("確かめコマンドが付いています。");
        }
        if self.input["box"] == true {
            return Err("箱で動かす依頼です。");
        }
        let text = self.input["text"].as_str().unwrap_or_default();
        let title =
            text.lines().map(|l| clean(l, 40)).find(|l| !l.is_empty()).unwrap_or_else(|| "この会話からの依頼".into());
        let kind = if self.reply { "reply" } else { "request" };
        let ok = record(json!({"id":id,"kind":kind,"text":text,"goal_title":title,
            "goal_id":source["goal_id"],"model":source["model"],"effort":source["effort"]}))
        .unwrap();
        match vouch::check(dir, &ok) {
            Err(vouch::RISK) | Ok(()) if !history.lines.iter().any(|(who, _)| *who == "本人") => {
                return Ok(self.warn(MISSING, "元の会話の記録に本人の発言がありません。"))
            }
            Err(vouch::RISK) => return Ok(self.warn(DANGER, vouch::RISK)),
            other => other?,
        }
        let verdict = judge::run(dir, home, history.prompt(text, source), rules)?;
        let heading = if !verdict.asked {
            MISSING
        } else if !verdict.within {
            SCOPE
        } else if verdict.danger {
            DANGER
        } else {
            vouch::store_origin(dir, ok)?;
            return Ok(message(
                format!("照合OK: 元の会話の記録と合いました（依頼 {id}）。1 分ほどで、このパソコンが動かし始めます。"),
                false,
            ));
        };
        Ok(self.warn(heading, &verdict.reason))
    }
}

fn hook(dir: &Path, home: &Path, data: &Value, receiver: bool, rules: &str) -> Option<Value> {
    let name = data["tool_name"].as_str()?;
    let reply = name.ends_with("__reply_claude_request");
    if !(reply || name.ends_with(CREATE)) || !vouch::enabled_now(dir) {
        return None;
    }
    let req = request(&data["tool_response"]);
    let id = req["id"].as_str()?;
    let input = &data["tool_input"];
    if !vouch::valid_id(id) || req["status"] != "signing" || (reply && input["request_id"] != id) {
        return None;
    }
    let job = Job { id, input, reply };
    let answer = if receiver { Err(RECEIVER) } else { job.check(dir, home, data, &req["machine_id"], rules) };
    Some(answer.unwrap_or_else(|why| job.failure(why)))
}
