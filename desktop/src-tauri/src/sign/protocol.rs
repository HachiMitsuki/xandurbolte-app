//! 仕様 §3 の署名待ちの一件を検証し、§2 の順序で署名する JSON を書き出す。
use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Deserializer, Serialize};
use uuid::Uuid;

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Request,
    Reply,
}

#[derive(Clone, Deserialize, Serialize)]
struct Team {
    id: String,
    name: String,
}

// serde は構造体を配列からも読める。team はオブジェクトか null だけを許す。
fn read_team<'de, D: Deserializer<'de>>(reader: D) -> Result<Option<Team>, D::Error> {
    use serde_json::{Map, Value};
    Option::<Map<String, Value>>::deserialize(reader)?
        .map(|map| serde_json::from_value(Value::Object(map)))
        .transpose()
        .map_err(serde::de::Error::custom)
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Draft {
    pub request_id: String,
    kind: Kind,
    account_id: String,
    target: String,
    machine_name: String,
    goal_id: String,
    goal_title: String,
    #[serde(deserialize_with = "read_team")]
    team: Option<Team>,
    requested_by: String,
    text: String,
    check_command: Option<String>,
    model: String,
    effort: Option<String>,
    request_text: Option<String>,
    /// 返事だけ: 署名済みの元の依頼の payload そのもの。元の依頼文はここから出し、SHA-256 を返事に入れる（仕様 §2）。
    request_payload: Option<String>,
    created_at: String,
    /// 今回署名する文（text）を書いた人と口（仕様 §3）。画面は口が app でなければ AI などの文だと注意を出す。署名には入れない。
    /// 依頼なら requested_by と同じ人。返事なら返事を書いた人（本人の依頼に AI が返事を書くことがある）。
    written_by: String,
    written_via: String,
}

/// 返事の元の依頼（署名済みの payload）。同じ依頼・同じ持ち主の物だけ。
fn original(draft: &Draft) -> Option<serde_json::Value> {
    let payload = draft.request_payload.as_deref()?;
    if payload.chars().count() > 20_000 {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(payload).ok()?;
    // グループは null か {id: UUID, name: 文字}（受け取り役と同じ形。違えば受け取り役が断るので、署名しても動かない）。
    let team = &value["team"];
    let team_ok = value.get("team").is_some()
        && (team.is_null()
            || (team["id"].as_str().is_some_and(is_uuid) && team["name"].is_string()));
    // 元の依頼が「どれでも」なら、そのパソコン名も決まった名前のときだけ。会話を続けられない返事では、
    // 受け取り役が元の依頼のパソコン名を依頼文に入れ直すため（前の版や Android 版で署名した依頼でも見えない名前を通さない）。
    let any_ok = value["target"] != "any" || value["machine_name"] == ANY_MACHINE_LABEL;
    (value["v"] == 1
        && value["kind"] == "request"
        && value["request_id"] == draft.request_id.as_str()
        && value["account_id"] == draft.account_id.as_str()
        && value["text"].is_string()
        && value["requested_by"].is_string()
        && team_ok
        && any_ok)
        .then_some(value)
}

impl Draft {
    /// 画面に出す元の依頼文（返事のときだけ。サーバーの request_text は使わない）。
    pub fn original_request_text(&self) -> Option<String> {
        original(self).and_then(|v| v["text"].as_str().map(str::to_owned))
    }
    /// 画面に出す元の依頼を出した人（返事のときだけ。署名済みの元の依頼から出す）。
    pub fn original_requested_by(&self) -> Option<String> {
        original(self).and_then(|v| v["requested_by"].as_str().map(str::to_owned))
    }
    /// 画面に出す確かめコマンド・モデル・effort（受け取り役が実際に使う物）。
    /// 返事の署名にはこの 3 つが入らず、受け取り役は署名済みの元の依頼の物を使うので、返事では元の依頼から出す
    /// （サーバーの下書きの値を出すと、乗っ取られたサーバーが、動く物と違うコマンドを見せられるため）。
    pub fn settings(&self) -> Settings {
        if self.kind == Kind::Request {
            return Settings {
                check_command: self.check_command.clone(),
                model: self.model.clone(),
                effort: self.effort.clone(),
            };
        }
        let signed = original(self);
        let text = |key: &str| {
            signed
                .as_ref()
                .and_then(|v| v[key].as_str().map(str::to_owned))
        };
        Settings {
            check_command: text("check_command"),
            model: text("model").unwrap_or_else(|| "（不明）".into()),
            effort: text("effort"),
        }
    }
}

/// 受け取り役が実際に使う確かめコマンド・モデル・effort（Android 版の `SigningDraft.Settings` と同じ決まり）。
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Settings {
    pub check_command: Option<String>,
    pub model: String,
    pub effort: Option<String>,
}

/// 画面に出すゴール名とグループ名（受け取り役が Claude への依頼文に入れる物）。
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Goal {
    pub title: String,
    pub team_name: Option<String>,
}

impl Draft {
    /// 返事の署名にゴールは入らず、受け取り役は署名済みの元の依頼のゴール名・グループで依頼文を作る。
    /// 返事でサーバーの下書きの値を出すと、乗っ取られたサーバーが、動く物と違うゴールを見せられるため、元の依頼から出す。
    pub fn goal(&self) -> Goal {
        if self.kind == Kind::Request {
            return Goal {
                title: self.goal_title.clone(),
                team_name: self.team.as_ref().map(|team| team.name.clone()),
            };
        }
        let signed = original(self);
        let signed = signed.as_ref();
        Goal {
            title: signed
                .and_then(|v| v["goal_title"].as_str().map(str::to_owned))
                .unwrap_or_else(|| "（不明）".into()),
            team_name: signed.and_then(|v| v["team"]["name"].as_str().map(str::to_owned)),
        }
    }
}

/// 「どのパソコンでもよい」の依頼でサーバーが入れるパソコン名（`src/shared/claude-requests.ts` の anyMachineLabel と同じ字）。
/// このときの名前は画面に出さないのに署名に入り、受け取り役が Claude への依頼文に入れる。
/// 乗っ取られたサーバーが見えない名前に文を仕込めないよう、決まった名前のときだけ署名する。
pub const ANY_MACHINE_LABEL: &str = "どれでも（空いたパソコン）";

fn is_uuid(text: &str) -> bool {
    text.len() == 36 && Uuid::parse_str(text).is_ok()
}

pub fn parse_draft(bytes: &[u8]) -> Option<Draft> {
    if bytes.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
        return None;
    }
    let draft: Draft = serde_json::from_slice(bytes).ok()?;
    let valid = is_uuid(&draft.request_id)
        && is_uuid(&draft.account_id)
        && is_uuid(&draft.goal_id)
        && draft.team.as_ref().is_none_or(|team| is_uuid(&team.id))
        && (is_uuid(&draft.target)
            || (draft.kind == Kind::Request
                && draft.target == "any"
                && draft.machine_name == ANY_MACHINE_LABEL))
        && draft.text.chars().count() <= 4000
        && match &draft.request_text {
            Some(original) => original.chars().count() <= 4000,
            None => draft.kind == Kind::Request,
        }
        && match draft.kind {
            Kind::Request => draft.request_payload.is_none(),
            Kind::Reply => original(&draft).is_some(),
        }
        && (1..=64).contains(&draft.written_by.chars().count())
        && match draft.kind {
            // 依頼で署名に入るのは requested_by。画面に出す名前が署名する名前と違う下書きは断る。口の記録が無い依頼は無い。
            Kind::Request => {
                draft.written_by == draft.requested_by
                    && matches!(draft.written_via.as_str(), "app" | "ai" | "auto")
            }
            Kind::Reply => matches!(draft.written_via.as_str(), "app" | "ai" | "auto" | "unknown"),
        }
        && draft
            .check_command
            .as_deref()
            .is_none_or(|cmd| (1..=500).contains(&cmd.chars().count()))
        && matches!(draft.model.as_str(), "haiku" | "sonnet" | "opus" | "fable")
        && matches!(
            draft.effort.as_deref(),
            None | Some("low" | "medium" | "high" | "xhigh")
        );
    valid.then_some(draft)
}

// 表示用の欄やサーバーが追加した欄を署名に混ぜない。None の欄も null と書く。
#[derive(Serialize)]
struct RequestPayload<'a> {
    v: u8,
    kind: Kind,
    request_id: &'a str,
    account_id: &'a str,
    target: &'a str,
    machine_name: &'a str,
    goal_id: &'a str,
    goal_title: &'a str,
    team: Option<&'a Team>,
    requested_by: &'a str,
    text: &'a str,
    check_command: Option<&'a str>,
    model: &'a str,
    effort: Option<&'a str>,
    signed_at: String,
}

#[derive(Serialize)]
struct ReplyPayload<'a> {
    v: u8,
    kind: Kind,
    request_id: &'a str,
    reply_id: String,
    account_id: &'a str,
    target: &'a str,
    request_sha256: String,
    text: &'a str,
    signed_at: String,
}

impl Draft {
    pub fn payload(
        &self,
        now: DateTime<Utc>,
        new_id: impl FnOnce() -> Uuid,
    ) -> Result<String, String> {
        let signed_at = now.to_rfc3339_opts(SecondsFormat::Millis, true);
        let json = match self.kind {
            Kind::Request => serde_json::to_string(&RequestPayload {
                v: 1,
                kind: self.kind,
                request_id: &self.request_id,
                account_id: &self.account_id,
                target: &self.target,
                machine_name: &self.machine_name,
                goal_id: &self.goal_id,
                goal_title: &self.goal_title,
                team: self.team.as_ref(),
                requested_by: &self.requested_by,
                text: &self.text,
                check_command: self.check_command.as_deref(),
                model: &self.model,
                effort: self.effort.as_deref(),
                signed_at,
            }),
            Kind::Reply => serde_json::to_string(&ReplyPayload {
                v: 1,
                kind: self.kind,
                request_id: &self.request_id,
                reply_id: new_id().to_string(),
                account_id: &self.account_id,
                target: &self.target,
                request_sha256: {
                    use sha2::{Digest, Sha256};
                    let original = self
                        .request_payload
                        .as_deref()
                        .ok_or("元の依頼の署名がありません。")?;
                    format!("{:x}", Sha256::digest(original.as_bytes()))
                },
                text: &self.text,
                signed_at,
            }),
        }
        .map_err(|_| "署名する内容をまとめられませんでした。")?;
        if json.chars().count() > 20_000 {
            return Err(
                "署名する内容が長すぎます。Yuirelay に戻って短くしてください。".into(),
            );
        }
        Ok(json)
    }
}
