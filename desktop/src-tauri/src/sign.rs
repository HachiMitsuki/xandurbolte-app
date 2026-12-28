//! 署名内容とつなぎ先は Rust 側で保持し、画面から署名用の文字列や URL は受け取らない。
pub(crate) mod hello;
mod protocol;
#[cfg(test)]
mod tests;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::Utc;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, Url};
use uuid::Uuid;

use crate::{connect::ConnectState, server};
use hello::PublicKey;
use protocol::Draft;

const NO_KEY: &str = "鍵がありません。トレイの「依頼の署名」から、この端末を登録してください。";
const NO_SERVER: &str = "先に、つなぐサーバーを決めてください。";

pub(crate) fn key_id(key: &PublicKey) -> String {
    // §1 の n と e は base64url の表記のまま使う。
    let text = format!("xandurbolte-signer-v1:{}:{}", key.n, key.e);
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

pub(crate) fn fingerprint(id: &str) -> String {
    (0..20)
        .step_by(4)
        .map(|i| id[i..i + 4].to_ascii_uppercase())
        .collect::<Vec<_>>()
        .join("-")
}

fn server_url(app: &AppHandle) -> Result<Url, String> {
    app.state::<server::ServerState>()
        .get()
        .ok_or_else(|| NO_SERVER.into())
}

fn result_url(mut server: Url, tag: &str, value: &impl Serialize) -> Result<Url, String> {
    let bytes = serde_json::to_vec(value).map_err(|_| "送る内容をまとめられませんでした。")?;
    server.set_fragment(Some(&format!("{tag}={}", URL_SAFE_NO_PAD.encode(bytes))));
    Ok(server)
}

#[derive(Serialize)]
struct Offer {
    name: String,
    kty: &'static str,
    n: String,
    e: String,
}

#[derive(Serialize)]
pub struct SignerInfo {
    fingerprint: String,
    key_id: String,
}

fn info(key: &PublicKey) -> SignerInfo {
    let key_id = key_id(key);
    SignerInfo {
        fingerprint: fingerprint(&key_id),
        key_id,
    }
}

#[tauri::command]
pub async fn signer_status() -> Result<Option<SignerInfo>, String> {
    Ok(hello::run(false, None).await?.map(|out| info(&out.key)))
}

#[tauri::command]
pub async fn signer_create() -> Result<SignerInfo, String> {
    Ok(info(&hello::run(true, None).await?.ok_or(NO_KEY)?.key))
}

#[tauri::command]
pub async fn signer_offer(app: AppHandle, key_id_shown: String) -> Result<(), String> {
    let server = server_url(&app)?;
    let key = hello::run(false, None).await?.ok_or(NO_KEY)?.key;
    if key_id(&key) != key_id_shown || server_url(&app)? != server {
        return Err("鍵かつなぎ先が変わりました。もう一度開いてください。".into());
    }
    let computer =
        std::env::var("COMPUTERNAME").map_err(|_| "パソコンの名前が分かりませんでした。")?;
    let offer = Offer {
        name: format!("{computer} のパソコン版"),
        kty: "RSA",
        n: key.n,
        e: key.e,
    };
    server::navigate_main(&app, &result_url(server, "xb-signer-offer", &offer)?)
}

#[tauri::command]
pub fn sign_leave(app: AppHandle) -> Result<(), String> {
    app.state::<SignState>().clear();
    let url = app
        .state::<server::ServerState>()
        .get()
        .unwrap_or_else(server::local_page_url);
    server::navigate_main(&app, &url)
}

pub const SIGN_PATH: &str = "/desktop-sign";
const NO_DRAFT: &str = "署名待ちの内容が変わりました。Yuirelay に戻って開き直してください。";

/// この道への移動は成否にかかわらず止める。正しい依頼だけ合言葉を消費する。
fn judge_navigation(url: &Url, saved: &Url, connect: &ConnectState) -> Option<Draft> {
    if url.path() != SIGN_PATH
        || !server::is_server_url(url, saved)
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let (nonce, data) = url.query()?.strip_prefix("nonce=")?.split_once("&draft=")?;
    if nonce.len() != 64 || data.len() > 256 * 1024 {
        return None;
    }
    let draft = protocol::parse_draft(&URL_SAFE_NO_PAD.decode(data).ok()?)?;
    connect.consume_nonce(nonce).then_some(draft)
}

#[derive(Clone, Serialize)]
pub struct Preview {
    id: String,
    draft: Draft,
    /// 返事のとき、署名済みの元の依頼から取り出した依頼文（画面はこれを出す）。
    request_text: Option<String>,
    /// 返事のとき、署名済みの元の依頼から取り出した、元の依頼を出した人（返事を書いた人とは別に出す）。
    request_by: Option<String>,
    /// 画面に出す確かめコマンド・モデル・effort。返事なら署名済みの元の依頼の物（受け取り役が実際に使う物）。
    settings: protocol::Settings,
    /// 画面に出すゴール名とグループ名。返事なら署名済みの元の依頼の物（受け取り役が依頼文に入れる物）。
    goal: protocol::Goal,
    /// 依頼文が空のとき、受け取り役が代わりに使う決まった文（画面に「空」とだけ出さず、実際に動く文を見せる）。
    default_text: String,
}

/// 受け取り役（receiver-rs）・サーバーと同じ決まった文の置き場から読む（`src/shared/request-prompt.json`）。
fn default_request_text() -> String {
    let template: serde_json::Value =
        serde_json::from_str(include_str!("../../../src/shared/request-prompt.json"))
            .unwrap_or_default();
    template["default_request_text"]
        .as_str()
        .unwrap_or("（決まった文を読めませんでした）")
        .to_owned()
}

struct Pending {
    preview: Preview,
    server: Url,
    busy: bool,
}

#[derive(Default)]
pub struct SignState(Mutex<Option<Pending>>);

impl SignState {
    pub fn clear(&self) {
        if let Ok(mut slot) = self.0.lock() {
            *slot = None;
        }
    }

    pub fn accept(&self, url: &Url, saved: Url, connect: &ConnectState) -> bool {
        let Ok(mut slot) = self.0.lock() else {
            return false;
        };
        if slot.is_some() {
            return false;
        }
        let Some(draft) = judge_navigation(url, &saved, connect) else {
            return false;
        };
        *slot = Some(Pending {
            preview: Preview {
                id: Uuid::new_v4().to_string(),
                request_text: draft.original_request_text(),
                request_by: draft.original_requested_by(),
                settings: draft.settings(),
                goal: draft.goal(),
                default_text: default_request_text(),
                draft,
            },
            server: saved,
            busy: false,
        });
        true
    }

    // 画面に出したものと同じ 1 件だけを確保する。失敗時にはもう一度試せる。
    fn begin(&self, id: &str, server: &Url) -> Result<Draft, String> {
        let mut slot = self.0.lock().map_err(|_| NO_DRAFT)?;
        let pending = slot
            .as_mut()
            .filter(|p| p.preview.id == id && &p.server == server && !p.busy)
            .ok_or(NO_DRAFT)?;
        pending.busy = true;
        Ok(pending.preview.draft.clone())
    }

    fn finish(&self, id: &str, success: bool) -> Result<(), String> {
        let mut slot = self.0.lock().map_err(|_| NO_DRAFT)?;
        let pending = slot
            .as_mut()
            .filter(|p| p.preview.id == id && p.busy)
            .ok_or(NO_DRAFT)?;
        pending.busy = false;
        if success {
            *slot = None;
        }
        Ok(())
    }
}

#[tauri::command]
pub fn sign_pending(state: tauri::State<'_, SignState>) -> Result<Preview, String> {
    let slot = state.0.lock().map_err(|_| NO_DRAFT)?;
    slot.as_ref()
        .map(|p| p.preview.clone())
        .ok_or_else(|| NO_DRAFT.into())
}

#[derive(Serialize)]
struct Signed {
    request_id: String,
    payload: String,
    signature: String,
    key_id: String,
}

async fn sign(draft: Draft) -> Result<Signed, String> {
    let payload = draft.payload(Utc::now(), Uuid::new_v4)?;
    let outcome = hello::run(false, Some(payload.clone()))
        .await?
        .ok_or(NO_KEY)?;
    Ok(Signed {
        request_id: draft.request_id,
        payload,
        signature: outcome.signature.ok_or("署名を受け取れませんでした。")?,
        key_id: key_id(&outcome.key),
    })
}

#[tauri::command]
pub async fn sign_confirm(app: AppHandle, id: String) -> Result<(), String> {
    let state = app.state::<SignState>();
    let server = server_url(&app)?;
    let draft = state.begin(&id, &server)?;
    let result = sign(draft).await;
    state.finish(&id, result.is_ok())?;
    let signed = result?;
    if server_url(&app)? != server {
        return Err(NO_DRAFT.into());
    }
    server::navigate_main(&app, &result_url(server, "xb-signed", &signed)?)
}
