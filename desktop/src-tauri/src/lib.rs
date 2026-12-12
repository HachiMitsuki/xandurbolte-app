#[cfg(desktop)]
use std::{fs, io};

#[cfg(desktop)]
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::NewWindowResponse,
    Manager, WindowEvent,
};
use tauri::{AppHandle, WebviewUrl, WebviewWindowBuilder};
#[cfg(desktop)]
use tauri_plugin_autostart::ManagerExt as AutostartExt;
use tauri_plugin_opener::OpenerExt;
#[cfg(desktop)]
use tauri_plugin_window_state::{AppHandleExt, StateFlags};

#[cfg(desktop)]
const APP_NAME: &str = "Xandurbolte";
const MAIN_WINDOW: &str = "main";
const APP_URL: &str = "https://xandurbolte.pages.dev/";
const APP_HOST: &str = "xandurbolte.pages.dev";

#[cfg(desktop)]
fn window_state_flags() -> StateFlags {
    // 表示・非表示と最小化を除き、位置・大きさ・最大化だけを記憶する。
    StateFlags::POSITION | StateFlags::SIZE | StateFlags::MAXIMIZED
}

#[cfg(desktop)]
fn show_main_window(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        window.show()?;
        if window.is_minimized()? {
            window.unminimize()?;
        }
        window.set_focus()?;
    }
    Ok(())
}

#[cfg(desktop)]
fn show_or_log(app: &AppHandle) {
    if show_main_window(app).is_err() {
        eprintln!("Xandurbolte の窓を表示できませんでした。");
    }
}

#[cfg(desktop)]
fn initialize_autostart(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let config_dir = app.path().app_config_dir()?;
    fs::create_dir_all(&config_dir)?;
    let marker = config_dir.join("autostart-initialized");

    // 印を先に確保し、初回の一度だけ登録する。利用者が外した設定は戻さない。
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(marker)
    {
        Ok(_) => app.autolaunch().enable()?,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error.into()),
    }
    Ok(())
}

#[cfg(desktop)]
fn sync_autostart_menu(app: &AppHandle, item: &CheckMenuItem<tauri::Wry>) {
    // メニューを開く際も、プラグインから登録状態を読み直す。
    match app.autolaunch().is_enabled() {
        Ok(enabled) => {
            if item.set_checked(enabled).is_err() {
                eprintln!("自動起動のチェック表示を更新できませんでした。");
            }
            let _ = item.set_enabled(true);
        }
        Err(_) => {
            let _ = item.set_enabled(false);
            eprintln!("自動起動の登録状態を確認できませんでした。");
        }
    }
}

#[cfg(desktop)]
fn toggle_autostart(app: &AppHandle, item: &CheckMenuItem<tauri::Wry>) {
    let autolaunch = app.autolaunch();
    let result = autolaunch.is_enabled().and_then(|enabled| {
        if enabled {
            autolaunch.disable()
        } else {
            autolaunch.enable()
        }
    });
    if result.is_err() {
        eprintln!("自動起動の設定を変更できませんでした。");
    }
    // 項目の見た目だけを反転せず、操作後の実際の登録状態にそろえる。
    sync_autostart_menu(app, item);
}

fn open_external(app: &AppHandle, url: &tauri::Url) {
    // Web・メール・電話のリンクだけを OS に渡し、ファイルやスクリプトは開かない。
    if matches!(url.scheme(), "https" | "http" | "mailto" | "tel")
        && app.opener().open_url(url.as_str(), None::<&str>).is_err()
    {
        // アドレスには私的な情報が含まれ得るため、ログには残さない。
        eprintln!("外部のリンクを開けませんでした。");
    }
}

#[cfg(desktop)]
fn create_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "開く", true, None::<&str>)?;
    let autostart = CheckMenuItem::with_id(
        app,
        "autostart",
        "ログイン時に起動",
        true,
        false,
        None::<&str>,
    )?;
    sync_autostart_menu(app, &autostart);
    let quit = MenuItem::with_id(app, "quit", "終了", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &autostart, &quit])?;
    let icon = app
        .default_window_icon()
        .expect("先に npm run icon でアプリのアイコンを生成してください。")
        .clone();
    let autostart_for_click = autostart.clone();

    TrayIconBuilder::with_id("main-tray")
        .icon(icon)
        .tooltip(APP_NAME)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "open" => show_or_log(app),
            "autostart" => toggle_autostart(app, &autostart),
            "quit" => {
                if app.save_window_state(window_state_flags()).is_err() {
                    eprintln!("窓の位置と大きさを保存できませんでした。");
                }
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(move |tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } => show_or_log(tray.app_handle()),
            TrayIconEvent::Click {
                button: MouseButton::Right,
                ..
            } => sync_autostart_menu(tray.app_handle(), &autostart_for_click),
            _ => {}
        })
        .build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(desktop)]
    let autostart_launch = std::env::args_os().any(|arg| arg == "--autostart");

    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder
        // 二重起動の判定をほかのプラグインより先に登録する。
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_or_log(app);
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--autostart"]),
        ))
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(window_state_flags())
                .build(),
        );

    builder
        .plugin(
            // 遠隔ページからの権限呼び出しを避け、リンクの処理は Rust に統一する。
            tauri_plugin_opener::Builder::default()
                .open_js_links_on_click(false)
                .build(),
        )
        .setup(move |app| {
            #[cfg(desktop)]
            if initialize_autostart(app.handle()).is_err() {
                eprintln!("自動起動の初期設定に失敗しました。トレイから設定してください。");
            }

            let navigation_app = app.handle().clone();
            #[cfg(desktop)]
            let new_window_app = app.handle().clone();
            let window =
                WebviewWindowBuilder::new(app, MAIN_WINDOW, WebviewUrl::External(APP_URL.parse()?));
            #[cfg(desktop)]
            let window = window
                .title(APP_NAME)
                .inner_size(1280.0, 840.0)
                .min_inner_size(360.0, 600.0)
                .center()
                // 記憶した位置を戻してから表示し、自動起動では非表示のままにする。
                .visible(false)
                .focused(false);
            let window = window.on_navigation(move |url| {
                // 似た名前のドメインや別ポートも許可せず、本番の HTTPS だけを表示する。
                if url.scheme() == "https"
                    && url.host_str() == Some(APP_HOST)
                    && url.port_or_known_default() == Some(443)
                {
                    true
                } else {
                    open_external(&navigation_app, url);
                    false
                }
            });
            #[cfg(mobile)]
            window.build()?;

            #[cfg(desktop)]
            {
                let window = window
                    .on_new_window(move |url, _features| {
                        // 同じサイトへのリンクも含め、別窓の要求は既定のブラウザへ渡す。
                        open_external(&new_window_app, &url);
                        NewWindowResponse::Deny
                    })
                    .build()?;

                let close_window = window.clone();
                window.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        if close_window
                            .app_handle()
                            .save_window_state(window_state_flags())
                            .is_err()
                        {
                            eprintln!("窓の位置と大きさを保存できませんでした。");
                        }
                        if close_window.hide().is_err() {
                            eprintln!("窓を隠せませんでした。");
                        }
                    }
                });

                create_tray(app.handle())?;
                if autostart_launch {
                    window.hide()?;
                } else {
                    show_main_window(app.handle())?;
                }
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("Xandurbolte を起動できませんでした。");
}
