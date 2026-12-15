//! パソコン版の自動更新。
//!
//! 取りに行く先は、つなぎ先のサーバー（`保存した住所 + downloads/latest.json`）。
//! 署名の確かめは Tauri の更新機能の中で行い、切ることはできない。
//! 確かめと入れ替えは Rust の側だけで行い、Web の画面には更新の権限を渡さない。

use std::time::Duration;

use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::{Update, UpdaterExt};
use tauri_plugin_window_state::{AppHandleExt, StateFlags};

use crate::{server::ServerState, window_state_flags, APP_NAME, MAIN_WINDOW};

const FIRST_CHECK_DELAY: Duration = Duration::from_secs(20);
const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const MANIFEST_PATH: &str = "downloads/latest.json";

enum CheckError {
    NoServer,
    Failed,
}

async fn find_update(app: &AppHandle) -> Result<Option<Update>, CheckError> {
    let server = app
        .state::<ServerState>()
        .get()
        .ok_or(CheckError::NoServer)?;
    let endpoint = server
        .join(MANIFEST_PATH)
        .map_err(|_| CheckError::Failed)?;
    let updater = app
        .updater_builder()
        .endpoints(vec![endpoint])
        .and_then(|builder| builder.build())
        .map_err(|_| CheckError::Failed)?;
    updater.check().await.map_err(|_| CheckError::Failed)
}

async fn install(app: &AppHandle, update: Update) -> Result<(), ()> {
    // 入れ替えが始まるとアプリが終わるので、窓の位置と大きさを先に保存する。
    let flags: StateFlags = window_state_flags();
    if app.save_window_state(flags).is_err() {
        eprintln!("窓の位置と大きさを保存できませんでした。");
    }
    update
        .download_and_install(|_received, _total| {}, || {})
        .await
        .map_err(|_| ())
}

fn window_is_visible(app: &AppHandle) -> bool {
    app.get_webview_window(MAIN_WINDOW)
        .and_then(|window| window.is_visible().ok())
        .unwrap_or(false)
}

fn show_message(app: &AppHandle, kind: MessageDialogKind, text: String) {
    // 呼び出しは非同期の作業の中なので、答えを待つ形で出してよい。
    let _ = app
        .dialog()
        .message(text)
        .title(APP_NAME)
        .kind(kind)
        .buttons(MessageDialogButtons::Ok)
        .blocking_show();
}

/// 起動の約 20 秒後と、そのあと 6 時間ごとに確かめる。
/// 起動直後は見つけたらすぐ入れ替える。2 回目からは、窓を隠しているときだけ確かめて入れ替える
/// （使っている最中に勝手に閉じて開き直さないため）。
pub fn start_background(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut first = true;
        loop {
            tokio::time::sleep(if first { FIRST_CHECK_DELAY } else { CHECK_INTERVAL }).await;
            let at_startup = first;
            first = false;
            if !at_startup && window_is_visible(&app) {
                continue;
            }
            match find_update(&app).await {
                Ok(Some(update)) => {
                    if install(&app, update).await.is_err() {
                        eprintln!("更新を入れられませんでした。");
                    }
                }
                Ok(None) => {}
                Err(CheckError::NoServer) => {}
                Err(CheckError::Failed) => eprintln!("更新を確かめられませんでした。"),
            }
        }
    });
}

/// トレイの「更新を確かめる」。結果を小さな案内の窓で知らせ、新しい版があれば入れ替える。
pub fn check_manually(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        match find_update(&app).await {
            Err(CheckError::NoServer) => show_message(
                &app,
                MessageDialogKind::Info,
                "つなぎ先がまだ決まっていません。".to_string(),
            ),
            Err(CheckError::Failed) => show_message(
                &app,
                MessageDialogKind::Error,
                "更新を確かめられませんでした。ネットワークとつなぎ先を確かめて、もう一度お試しください。"
                    .to_string(),
            ),
            Ok(None) => show_message(
                &app,
                MessageDialogKind::Info,
                format!("最新の版です（{}）。", app.package_info().version),
            ),
            Ok(Some(update)) => {
                show_message(
                    &app,
                    MessageDialogKind::Info,
                    format!(
                        "新しい版 {} を入れます。進み具合の窓が出て、終わると自動でもう一度開きます。",
                        update.version
                    ),
                );
                if install(&app, update).await.is_err() {
                    show_message(
                        &app,
                        MessageDialogKind::Error,
                        "更新を入れられませんでした。しばらくしてからもう一度お試しください。"
                            .to_string(),
                    );
                }
            }
        }
    });
}
