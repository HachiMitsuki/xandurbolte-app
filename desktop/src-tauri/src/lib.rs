#[cfg(desktop)]
mod connect;
#[cfg(windows)]
mod icon_refresh;
#[cfg(desktop)]
mod server;
#[cfg(desktop)]
mod setup;
#[cfg(desktop)]
mod sign;
#[cfg(mobile)]
mod sign {
    // スマホ版には Windows の部品も合言葉も持ち込まない。
    #[tauri::command]
    pub fn sign_confirm() -> Result<(), String> {
        Err("この端末では署名できません".into())
    }
}
#[cfg(desktop)]
mod updates;
#[cfg(windows)]
mod webview2;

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
pub(crate) const APP_NAME: &str = "Yuirelay";
pub(crate) const MAIN_WINDOW: &str = "main";
// スマホ版は今回の対象外（作らない・確かめない）。組み立てが壊れないよう、新しい本番の住所を固定で残すだけ。
#[cfg(mobile)]
const MOBILE_APP_URL: &str = "https://yuirelay.pages.dev/";
#[cfg(mobile)]
const MOBILE_APP_HOST: &str = "yuirelay.pages.dev";

#[cfg(desktop)]
pub(crate) fn window_state_flags() -> StateFlags {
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
pub(crate) fn show_or_log(app: &AppHandle) {
    if show_main_window(app).is_err() {
        eprintln!("Yuirelay の窓を表示できませんでした。");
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
    let version = MenuItem::with_id(
        app,
        "version",
        format!("{APP_NAME} {}", app.package_info().version),
        false,
        None::<&str>,
    )?;
    let open = MenuItem::with_id(app, "open", "開く", true, None::<&str>)?;
    let update = MenuItem::with_id(app, "update", "更新を確かめる", true, None::<&str>)?;
    let change = MenuItem::with_id(app, "change", "つなぐ先を変える", true, None::<&str>)?;
    #[cfg(windows)]
    let setup = MenuItem::with_id(app, "setup", "セットアップ", true, None::<&str>)?;
    #[cfg(windows)]
    let signer = MenuItem::with_id(app, "signer", "依頼の署名", true, None::<&str>)?;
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
    let menu = Menu::with_items(
        app,
        &[
            &version,
            &open,
            &update,
            &change,
            #[cfg(windows)]
            &setup,
            #[cfg(windows)]
            &signer,
            &autostart,
            &quit,
        ],
    )?;
    let icon = app
        .default_window_icon()
        .expect("アプリのアイコン（src-tauri/icons/）が見つかりません。リポジトリの物を戻してください。")
        .clone();
    let autostart_for_click = autostart.clone();

    TrayIconBuilder::with_id("main-tray")
        .icon(icon)
        .tooltip(APP_NAME)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "open" => show_or_log(app),
            "update" => updates::check_manually(app.clone()),
            "change" => server::open_setup_page(app),
            #[cfg(windows)]
            "setup" => {
                if server::navigate_main(app, &server::local_page("connect.html")).is_err() {
                    eprintln!("セットアップの画面を開けませんでした。");
                }
                show_or_log(app);
            }
            #[cfg(windows)]
            "signer" => {
                if server::navigate_main(app, &server::local_page("signer.html")).is_err() {
                    eprintln!("依頼の署名の画面を開けませんでした。");
                }
                show_or_log(app);
            }
            "autostart" => toggle_autostart(app, &autostart),
            "quit" => {
                app.state::<setup::OwnerState>().clear();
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
    // WebView2 の登録簿と置き場が食い違っているときだけ、実際にある置き場を教える（窓を作る前に）。
    #[cfg(windows)]
    webview2::fix_folder_mismatch();
    #[cfg(desktop)]
    let autostart_launch = std::env::args_os().any(|arg| arg == "--autostart");

    let builder = tauri::Builder::default();
    #[cfg(mobile)]
    let builder = builder.invoke_handler(tauri::generate_handler![sign::sign_confirm]);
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
        )
        // 更新の確かめ・入れ替えと案内の窓は Rust の側だけで使う（capabilities に権限を足さない）。
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        // 住所の保存などの命令。アプリの中のページ（local）からだけ呼べる。
        .invoke_handler(tauri::generate_handler![
            server::get_server_url,
            server::save_server_url,
            server::return_to_server,
            connect::connect_status,
            connect::connect_run,
            connect::connect_install_claude,
            connect::connect_login,
            connect::connect_clear,
            setup::setup_status,
            setup::owner_begin,
            setup::owner_confirm,
            setup::owner_cancel,
            setup::origin_hook,
            setup::vouch_consent_window,
            setup::checker_text,
            setup::open_hello_settings,
            sign::signer_status,
            sign::signer_create,
            sign::signer_offer,
            sign::sign_leave,
            sign::sign_pending,
            sign::sign_confirm
        ]);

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
            #[cfg(windows)]
            icon_refresh::refresh_after_update(app.handle());

            let navigation_app = app.handle().clone();
            #[cfg(desktop)]
            let new_window_app = app.handle().clone();
            // つなぎ先が決まっていれば、その住所を開く。無ければ（初回）アプリの中の住所入力の画面を開く。
            #[cfg(desktop)]
            let start_url = {
                let saved = server::load(app.handle());
                app.manage(server::ServerState::new(saved.clone()));
                app.manage(connect::ConnectState::new());
                app.manage(setup::OwnerState::default());
                app.manage(sign::SignState::default());
                match saved {
                    Some(server) => WebviewUrl::External(server),
                    None => WebviewUrl::App("index.html".into()),
                }
            };
            #[cfg(mobile)]
            let start_url = WebviewUrl::External(MOBILE_APP_URL.parse()?);
            let window = WebviewWindowBuilder::new(app, MAIN_WINDOW, start_url);
            #[cfg(desktop)]
            let window = window
                .title(APP_NAME)
                .inner_size(1280.0, 840.0)
                .min_inner_size(360.0, 600.0)
                .center()
                // 記憶した位置を戻してから表示し、自動起動では非表示のままにする。
                .visible(false)
                .focused(false);
            // 保存したサーバーのページを読み終えるたびに、「その場限りの合言葉」をそのページへ差し込む。
            // 合言葉が付いた移動だけを受け入れるため（書かれたリンクでは合言葉を知り得ない）。
            #[cfg(desktop)]
            let window = window.on_page_load(|webview, payload| {
                if !matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                    return;
                }
                let app = webview.app_handle();
                let on_server = app
                    .try_state::<server::ServerState>()
                    .and_then(|state| state.get())
                    .is_some_and(|saved| server::is_server_url(payload.url(), &saved));
                if !on_server {
                    return;
                }
                let script = app
                    .try_state::<connect::ConnectState>()
                    .and_then(|state| state.current_nonce())
                    .and_then(|nonce| connect::injection_script(&nonce));
                if let Some(script) = script {
                    if webview.eval(script).is_err() {
                        eprintln!("パソコン版の目印をページに渡せませんでした。");
                    }
                }
            });
            let window = window.on_navigation(move |url| {
                #[cfg(desktop)]
                if url.path() == sign::SIGN_PATH {
                    if cfg!(windows)
                        && navigation_app
                            .state::<server::ServerState>()
                            .get()
                            .is_some_and(|saved| {
                                navigation_app.state::<sign::SignState>().accept(
                                    url,
                                    saved,
                                    &navigation_app.state::<connect::ConnectState>(),
                                )
                            })
                    {
                        let app = navigation_app.clone();
                        tauri::async_runtime::spawn(async move {
                            if server::navigate_main(&app, &server::local_page("sign.html"))
                                .is_err()
                            {
                                app.state::<sign::SignState>().clear();
                                eprintln!("署名の画面を開けませんでした。");
                            }
                        });
                    }
                    return false;
                }
                // 「セットアップを始める」の移動: 合言葉が合ったときだけ受け入れ、窓はアプリの中の画面へ移す。
                // 形が合わない・合言葉が違うときは止めるだけ（ブラウザにも渡さない・何も記録しない）。
                #[cfg(desktop)]
                if let Some(saved) = navigation_app
                    .try_state::<server::ServerState>()
                    .and_then(|state| state.get())
                {
                    match connect::judge_navigation(url, &saved) {
                        connect::Navigation::NotConnect => {}
                        connect::Navigation::Malformed => return false,
                        connect::Navigation::Candidate { code, nonce } => {
                            let accepted = navigation_app
                                .try_state::<connect::ConnectState>()
                                .is_some_and(|state| state.accept(code, &nonce));
                            if accepted {
                                // この中で直接移すと固まる恐れがあるので、あとから移す。
                                let app = navigation_app.clone();
                                tauri::async_runtime::spawn(async move {
                                    if server::navigate_main(
                                        &app,
                                        &server::local_page("connect.html"),
                                    )
                                    .is_err()
                                    {
                                        eprintln!("つなぐ画面を開けませんでした。");
                                    }
                                });
                            }
                            return false;
                        }
                    }
                }
                // アプリの中の画面と、保存したつなぎ先（https・443 だけ）以外は窓に出さず、ブラウザへ渡す。
                // 似た名前のドメインや別ポートも許可しない。
                #[cfg(desktop)]
                let allowed = server::is_local_page(url)
                    || navigation_app
                        .try_state::<server::ServerState>()
                        .and_then(|state| state.get())
                        .is_some_and(|saved| server::is_server_url(url, &saved));
                #[cfg(mobile)]
                let allowed = url.scheme() == "https"
                    && url.host_str() == Some(MOBILE_APP_HOST)
                    && url.port_or_known_default() == Some(443);
                if allowed {
                    #[cfg(desktop)]
                    navigation_app.state::<setup::OwnerState>().clear();
                    #[cfg(desktop)]
                    if url != &server::local_page("sign.html") {
                        navigation_app.state::<sign::SignState>().clear();
                    }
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
                        if url.path() != sign::SIGN_PATH {
                            open_external(&new_window_app, &url);
                        }
                        NewWindowResponse::Deny
                    })
                    .build()?;

                let close_window = window.clone();
                window.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        close_window.state::<setup::OwnerState>().clear();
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
                updates::start_background(app.handle());
                if autostart_launch {
                    window.hide()?;
                } else {
                    show_main_window(app.handle())?;
                }
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("Yuirelay を起動できませんでした。");
}
