//! つなぐサーバーの住所（入力の整え・サーバーかどうかの確かめ・保存・開いてよい住所の判定）。
//!
//! 住所を保存する命令（`save_server_url` など）は、アプリの中に入っている小さなページ
//! （`desktop/dist/`）からだけ呼べる。サーバーのページには権限を渡さない
//! （`capabilities/default.json` は `local: true` のまま）。

use std::{fs, io, sync::Mutex, time::Duration};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Url};

use crate::MAIN_WINDOW;

const CONFIG_FILE: &str = "server.json";
const PROBE_PATH: &str = "api/auth/me";
const PROBE_BODY_LIMIT: usize = 64 * 1024;
const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
/// サーバーが「データベースがつながっていません」と返すときの文（`src/server/app.ts`）。
const DB_NOT_CONNECTED: &str = "データベースがつながっていません";

#[derive(Serialize, Deserialize)]
struct StoredServer {
    url: String,
}

/// いま保存している、つなぎ先のサーバー（`https://ドメイン/` の形）。
#[derive(Default)]
pub struct ServerState(Mutex<Option<Url>>);

impl ServerState {
    pub fn new(url: Option<Url>) -> Self {
        Self(Mutex::new(url))
    }

    pub fn get(&self) -> Option<Url> {
        self.0.lock().ok().and_then(|guard| guard.clone())
    }

    fn set(&self, url: Url) {
        if let Ok(mut guard) = self.0.lock() {
            *guard = Some(url);
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum AddressError {
    Empty,
    Malformed,
    NotHttps,
    HasPort,
}

impl AddressError {
    pub fn message(&self) -> &'static str {
        match self {
            Self::Empty => "住所を入れてください。",
            Self::Malformed => {
                "住所の形が正しくありません。https:// から始まる住所を入れてください。"
            }
            Self::NotHttps => "https:// で始まる住所だけ使えます。",
            Self::HasPort => "ポート番号つきの住所は使えません。",
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum ProbeError {
    Unreachable,
    NotXandurbolte,
    NotReady,
    Unavailable,
}

impl ProbeError {
    pub fn message(&self) -> &'static str {
        match self {
            Self::Unreachable => {
                "サーバーにつなげませんでした。住所とネットワークを確かめてください。"
            }
            Self::NotXandurbolte => {
                "この住所は Xandurbolte のサーバーではないようです。住所をもう一度確かめてください。"
            }
            Self::NotReady => {
                "このサーバーはまだ準備中です（データベースがつながっていません）。用意した人に確かめてください。"
            }
            Self::Unavailable => {
                "このサーバーは今うまく動いていません。しばらくしてからもう一度お試しください。"
            }
        }
    }
}

/// 手元の試し専用（`insecure-local-test`）で、http の localhost だけを通す。
fn is_loopback_test_address(url: &Url) -> bool {
    cfg!(feature = "insecure-local-test")
        && url.scheme() == "http"
        && matches!(url.host_str(), Some("localhost" | "127.0.0.1"))
}

/// 入れられた住所を `https://ドメイン/` の形に整える。
/// 道（/xxx）・`?`・`#` は落とす。https だけ・ポート番号なし・ID やパスワードなし。
pub fn normalize(input: &str) -> Result<Url, AddressError> {
    let text = input.trim();
    if text.is_empty() {
        return Err(AddressError::Empty);
    }
    if !text.contains("://") {
        return Err(AddressError::Malformed);
    }
    let parsed = Url::parse(text).map_err(|_| AddressError::Malformed)?;
    if is_loopback_test_address(&parsed) {
        let host = parsed.host_str().ok_or(AddressError::Malformed)?;
        let port = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
        return Url::parse(&format!("http://{host}{port}/")).map_err(|_| AddressError::Malformed);
    }
    if parsed.scheme() != "https" {
        return Err(AddressError::NotHttps);
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(AddressError::Malformed);
    }
    let host = parsed
        .host_str()
        .filter(|host| !host.is_empty())
        .ok_or(AddressError::Malformed)?;
    // 443 は既定の番号なので url は port() を None にする。ほかの番号は使わない。
    if parsed.port().is_some() {
        return Err(AddressError::HasPort);
    }
    Url::parse(&format!("https://{host}/")).map_err(|_| AddressError::Malformed)
}

/// 窓が開いてよい、つなぎ先のサーバーの住所か（似た名前のドメインや別ポートは許さない）。
pub fn is_server_url(url: &Url, server: &Url) -> bool {
    url.scheme() == server.scheme()
        && url.host_str() == server.host_str()
        && url.port_or_known_default() == server.port_or_known_default()
}

/// アプリの中に入っているページ（最初に住所を入れる画面）か。
pub fn is_local_page(url: &Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => url.host_str() == Some("tauri.localhost"),
        _ => false,
    }
}

/// アプリの中に入っているページの住所（Windows は `http://tauri.localhost/`）。
pub fn local_page_url() -> Url {
    local_page("index.html")
}

/// アプリの中に入っているページ（`desktop/dist/` の中の名前）の住所。
pub fn local_page(name: &str) -> Url {
    let text = if cfg!(windows) {
        format!("http://tauri.localhost/{name}")
    } else {
        format!("tauri://localhost/{name}")
    };
    Url::parse(&text).expect("固定の住所なので必ず読める")
}

fn config_path(app: &AppHandle) -> tauri::Result<std::path::PathBuf> {
    Ok(app.path().app_config_dir()?.join(CONFIG_FILE))
}

/// 保存してある住所を読む。無い・壊れている・今の決まりに合わないときは None。
pub fn load(app: &AppHandle) -> Option<Url> {
    let path = config_path(app).ok()?;
    let text = fs::read_to_string(path).ok()?;
    let stored: StoredServer = serde_json::from_str(&text).ok()?;
    normalize(&stored.url).ok()
}

fn store(app: &AppHandle, server: &Url) -> Result<(), Box<dyn std::error::Error>> {
    let path = config_path(app)?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let text = serde_json::to_string(&StoredServer {
        url: server.to_string(),
    })?;
    // 途中で止まっても半端なファイルが残らないよう、いったん別名で書いてから置き換える。
    let temp = path.with_extension("json.tmp");
    fs::write(&temp, text)?;
    fs::rename(&temp, &path).or_else(|error| {
        // 置き換えに失敗したときは、後始末をしてから元のエラーを返す。
        let _ = fs::remove_file(&temp);
        Err::<(), io::Error>(error)
    })?;
    Ok(())
}

fn ensure_crypto_provider() {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        // 先に誰かが入れていたら失敗するだけなので、結果は見ない（更新の部品も同じ呼び方）。
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
}

/// `/api/auth/me` に 1 回つなぎ、Xandurbolte のサーバーか確かめる。
/// ログインしていないので、正しいサーバーなら 401 と `{"error": "..."}` が返る。
pub async fn probe(server: &Url) -> Result<(), ProbeError> {
    ensure_crypto_provider();
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(PROBE_TIMEOUT)
        .user_agent(concat!("Xandurbolte-Desktop/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|_| ProbeError::Unreachable)?;
    let url = server
        .join(PROBE_PATH)
        .map_err(|_| ProbeError::Unreachable)?;
    let mut response = client
        .get(url)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|_| ProbeError::Unreachable)?;
    let status = response.status().as_u16();
    let is_json = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.to_ascii_lowercase().contains("json"));

    // 返事が大きくても、読むのは先頭の 64KB まで。
    let mut body: Vec<u8> = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| ProbeError::Unreachable)?
    {
        body.extend_from_slice(&chunk);
        if body.len() > PROBE_BODY_LIMIT {
            return Err(ProbeError::NotXandurbolte);
        }
    }
    judge_probe(status, is_json, &body)
}

fn judge_probe(status: u16, is_json: bool, body: &[u8]) -> Result<(), ProbeError> {
    let value: Option<serde_json::Value> = if is_json {
        serde_json::from_slice(body).ok()
    } else {
        None
    };
    let Some(value) = value else {
        return Err(ProbeError::NotXandurbolte);
    };
    let error_text = value.get("error").and_then(|error| error.as_str());
    match status {
        401 if error_text.is_some() => Ok(()),
        200 if value.get("user").is_some() => Ok(()),
        503 => match error_text {
            Some(text) if text.contains(DB_NOT_CONNECTED) => Err(ProbeError::NotReady),
            Some(_) => Err(ProbeError::Unavailable),
            None => Err(ProbeError::NotXandurbolte),
        },
        _ => Err(ProbeError::NotXandurbolte),
    }
}

/// つなぐ先の窓（main）を、その住所へ移す。
pub fn navigate_main(app: &AppHandle, url: &Url) -> Result<(), String> {
    let window = app
        .get_webview_window(MAIN_WINDOW)
        .ok_or_else(|| "窓が見つかりませんでした。".to_string())?;
    window
        .navigate(url.clone())
        .map_err(|_| "窓を切り替えられませんでした。".to_string())
}

/// 最初に住所を入れる画面（またはつなぐ先を変える画面）を窓に出す。
pub fn open_setup_page(app: &AppHandle) {
    if navigate_main(app, &local_page_url()).is_err() {
        eprintln!("住所を入れる画面を開けませんでした。");
    }
    crate::show_or_log(app);
}

/// 画面から: 保存してある住所（無ければ null）。
#[tauri::command]
pub fn get_server_url(state: tauri::State<'_, ServerState>) -> Option<String> {
    state.get().map(|url| url.to_string())
}

/// 画面から: 住所を整え・確かめ・保存し、窓をその住所へ移す。成功したら整えた住所を返す。
#[tauri::command]
pub async fn save_server_url(app: AppHandle, url: String) -> Result<String, String> {
    let server = normalize(&url).map_err(|error| error.message().to_string())?;
    probe(&server)
        .await
        .map_err(|error| error.message().to_string())?;
    store(&app, &server)
        .map_err(|_| "住所を保存できませんでした。もう一度お試しください。".to_string())?;
    app.state::<ServerState>().set(server.clone());
    navigate_main(&app, &server)?;
    Ok(server.to_string())
}

/// 画面から:「やめる」。今のつなぎ先へ戻る（保存してある住所が無ければ何もしない）。
#[tauri::command]
pub fn return_to_server(app: AppHandle) -> Result<(), String> {
    match app.state::<ServerState>().get() {
        Some(server) => navigate_main(&app, &server),
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn n(text: &str) -> Result<String, AddressError> {
        normalize(text).map(|url| url.to_string())
    }

    #[test]
    fn 住所は_https_ドメインだけの形に整える() {
        assert_eq!(n("https://xandurbolte-app.pages.dev"), Ok("https://xandurbolte-app.pages.dev/".into()));
        assert_eq!(n("  https://Example.COM/  "), Ok("https://example.com/".into()));
        assert_eq!(n("https://example.com/a/b?x=1#top"), Ok("https://example.com/".into()));
        assert_eq!(n("https://example.com:443/"), Ok("https://example.com/".into()));
    }

    #[test]
    fn 空と形の違いと_http_とポート番号と_id_は断る() {
        assert_eq!(n(""), Err(AddressError::Empty));
        assert_eq!(n("   "), Err(AddressError::Empty));
        assert_eq!(n("xandurbolte-app.pages.dev"), Err(AddressError::Malformed));
        assert_eq!(n("https://"), Err(AddressError::Malformed));
        assert_eq!(n("http://example.com"), Err(AddressError::NotHttps));
        assert_eq!(n("ftp://example.com"), Err(AddressError::NotHttps));
        assert_eq!(n("https://example.com:8443/"), Err(AddressError::HasPort));
        assert_eq!(n("https://user:pw@example.com/"), Err(AddressError::Malformed));
        assert_eq!(n("https://user@example.com/"), Err(AddressError::Malformed));
    }

    #[test]
    fn 開いてよいのは保存した住所だけ() {
        let server = Url::parse("https://xandurbolte-app.pages.dev/").unwrap();
        let ok = |text: &str| is_server_url(&Url::parse(text).unwrap(), &server);
        assert!(ok("https://xandurbolte-app.pages.dev/"));
        assert!(ok("https://xandurbolte-app.pages.dev/#/goals"));
        assert!(ok("https://xandurbolte-app.pages.dev:443/api/x"));
        assert!(!ok("http://xandurbolte-app.pages.dev/"));
        assert!(!ok("https://xandurbolte-app.pages.dev:8443/"));
        assert!(!ok("https://xandurbolte-app.pages.dev.evil.example/"));
        assert!(!ok("https://evil-xandurbolte-app.pages.dev/"));
        assert!(!ok("https://xandurbolte.pages.dev/"));
    }

    #[test]
    fn アプリの中のページだけを内側と見なす() {
        assert!(is_local_page(&Url::parse("http://tauri.localhost/index.html").unwrap()));
        assert!(is_local_page(&Url::parse("tauri://localhost/").unwrap()));
        assert!(!is_local_page(&Url::parse("https://example.com/").unwrap()));
        assert!(!is_local_page(&Url::parse("http://localhost:8788/").unwrap()));
        assert!(!is_local_page(&Url::parse("file:///C:/x.html").unwrap()));
    }

    #[test]
    fn サーバーかどうかの判定() {
        let json = "{\"error\":\"ログインしてください。\"}";
        assert_eq!(judge_probe(401, true, json.as_bytes()), Ok(()));
        assert_eq!(judge_probe(200, true, br#"{"user":{"id":"x"}}"#), Ok(()));
        // ふつうのサイト: 404 の HTML、または何でも 200 で返す HTML
        assert_eq!(judge_probe(404, false, b"<html></html>"), Err(ProbeError::NotXandurbolte));
        assert_eq!(judge_probe(200, false, b"<html></html>"), Err(ProbeError::NotXandurbolte));
        // JSON でも Xandurbolte の形ではない
        assert_eq!(judge_probe(401, true, br#"{"message":"no"}"#), Err(ProbeError::NotXandurbolte));
        assert_eq!(judge_probe(200, true, br#"{"ok":true}"#), Err(ProbeError::NotXandurbolte));
        // D1 が未接続のサーバーと、そのほかの 503
        let not_ready = "{\"error\":\"データベースがつながっていません。Cloudflare の設定で…\"}";
        assert_eq!(judge_probe(503, true, not_ready.as_bytes()), Err(ProbeError::NotReady));
        let other = "{\"error\":\"表の更新に失敗しました。\"}";
        assert_eq!(judge_probe(503, true, other.as_bytes()), Err(ProbeError::Unavailable));
    }
}
