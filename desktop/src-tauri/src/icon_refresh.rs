//! 版が変わって最初に開いたとき、Windows にアイコンの絵を読み直してもらう（Windows だけ）。
//!
//! エクスプローラーは、アイコンの絵を exe の場所ごとに覚えている。更新は同じ場所の exe を入れ替えるので、
//! 0.3.4 から 0.3.6 に上げても、デスクトップの絵が前の「X」のまま残った（2026-12-22 に Windows サンドボックスで確かめた）。
//!
//! インストーラーの差し込み（NSIS の hook）で直さない理由: インストーラーは 32 ビットで、32 ビットのプログラムから
//! 同じ合図を出しても絵は替わらなかった（64 ビットからは毎回替わった）。そのため、64 ビットのアプリ本体から出す。

use std::{fs, path::Path};

use tauri::{AppHandle, Manager};
use windows::Win32::UI::Shell::{SHChangeNotify, SHCNE_ASSOCCHANGED, SHCNF_FLUSH};

/// 最後に合図を出した版を書いておくファイル（アプリの設定用フォルダの中）。
const MARKER: &str = "icon-refreshed-version";

/// 起動のときに 1 回呼ぶ。同じ版では 2 度目から何もしない。
pub(crate) fn refresh_after_update(app: &AppHandle) {
    let Ok(config_dir) = app.path().app_config_dir() else {
        return;
    };
    let version = app.package_info().version.to_string();
    // 合図は受け取られるまで待つので、窓を出すのを遅らせないよう別の流れで出す。
    std::thread::spawn(move || {
        let marker = config_dir.join(MARKER);
        if !needs_refresh(&marker, &version) {
            return;
        }
        // SAFETY: 渡す値は決まった定数だけで、項目の指定（ポインター）は使わない。
        unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_FLUSH, None, None) };
        // 書けなくても困らない（次に開いたとき、もう 1 回合図を出すだけ）。
        let _ = fs::create_dir_all(&config_dir).and_then(|()| fs::write(&marker, &version));
    });
}

/// 前に合図を出した版と違うか（まだ無い・読めないときも出す）。
fn needs_refresh(marker: &Path, version: &str) -> bool {
    fs::read_to_string(marker).map_or(true, |saved| saved.trim() != version)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refreshes_only_once_per_version() {
        let dir = std::env::temp_dir().join(format!("yuirelay-icon-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let marker = dir.join(MARKER);
        assert!(needs_refresh(&marker, "0.3.6"), "印が無いときは出す");
        fs::write(&marker, "0.3.6\n").unwrap();
        assert!(!needs_refresh(&marker, "0.3.6"), "同じ版では出さない");
        assert!(needs_refresh(&marker, "0.3.7"), "版が変わったら出す");
        fs::remove_dir_all(&dir).unwrap();
    }
}
