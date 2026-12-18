//! WebView2（画面を出す Windows の部品）の置き場の食い違いを、起動の最初に直す（Windows だけ）。
//!
//! WebView2 は、登録簿（レジストリ）の `pv`（版）と `location`（置き場）から `置き場\版\msedgewebview2.exe` を探す。
//! Windows サンドボックスでは、登録簿は 158.0.4370.61 なのに、置き場には 159.0.4402.55 のフォルダしか無く、
//! パソコン版が「Could not find the WebView2 Runtime」で開けなかった（2026-12-18 に確かめた）。
//! Microsoft の入れ直しの道具（ブートストラッパー）も失敗したので、入れる側では直せない。
//!
//! そこで、登録簿が指すフォルダに本体が無いときだけ、実際にある一番新しい版のフォルダを
//! 環境変数 `WEBVIEW2_BROWSER_EXECUTABLE_FOLDER`（WebView2 が読む公式の指定）で教える。
//! 登録簿どおりに本体がある PC（ふつうの PC）では何もしない。どこにも本体が無いときも何もしない
//! （入れる側が WebView2 を落として入れる。それでも無ければ Tauri の文がそのまま出る）。

use std::path::{Path, PathBuf};

/// WebView2 が読む「この置き場を使って」の環境変数。
const FOLDER_ENV: &str = "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER";
/// WebView2 の本体の名前。
const EXE: &str = "msedgewebview2.exe";
/// 登録簿の場所（WebView2 の決まった番号）。
const CLIENT_KEY: &str = r"Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";

/// 登録簿に書いてある WebView2 の 1 件。
#[derive(Debug, Clone, PartialEq, Eq)]
struct Registered {
    version: String,
    location: Option<PathBuf>,
}

/// 起動の最初（窓や別の動きを始める前）に 1 回だけ呼ぶ。
pub(crate) fn fix_folder_mismatch() {
    if std::env::var_os(FOLDER_ENV).is_some() {
        return; // 使う人が自分で指定しているときは触らない
    }
    let registered = read_registered();
    let bases = base_folders(&registered);
    if let Some(folder) = choose_folder(&registered, &bases, &|p: &Path| p.is_file(), &version_folders) {
        // 窓も別の動きもまだ始めていない（ほかに読み書きする人がいない）ときに呼ぶ。
        std::env::set_var(FOLDER_ENV, &folder);
    }
}

/// 登録簿から、全員用（64 ビットの Windows では WOW6432Node）・全員用・自分用の順に読む。
fn read_registered() -> Vec<Registered> {
    use windows_registry::{CURRENT_USER, LOCAL_MACHINE};
    let candidates = [
        (LOCAL_MACHINE, format!(r"SOFTWARE\WOW6432Node\{CLIENT_KEY}")),
        (LOCAL_MACHINE, format!(r"SOFTWARE\{CLIENT_KEY}")),
        (CURRENT_USER, format!(r"SOFTWARE\{CLIENT_KEY}")),
    ];
    candidates
        .iter()
        .filter_map(|(root, path)| {
            let key = root.open(path).ok()?;
            let version = key.get_string("pv").ok()?.trim().to_string();
            if version.is_empty() {
                return None;
            }
            let location = key
                .get_string("location")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from);
            Some(Registered { version, location })
        })
        .collect()
}

/// 探す置き場: 登録簿に書いてある置き場と、決まった 2 か所（全員用・自分用）。同じ物は 1 回だけ。
fn base_folders(registered: &[Registered]) -> Vec<PathBuf> {
    let mut bases: Vec<PathBuf> = registered.iter().filter_map(|r| r.location.clone()).collect();
    if let Some(dir) = std::env::var_os("ProgramFiles(x86)") {
        bases.push(PathBuf::from(dir).join(r"Microsoft\EdgeWebView\Application"));
    }
    if let Some(dir) = std::env::var_os("LOCALAPPDATA") {
        bases.push(PathBuf::from(dir).join(r"Microsoft\EdgeWebView\Application"));
    }
    let mut unique: Vec<PathBuf> = Vec::new();
    for base in bases {
        let lower = base.to_string_lossy().to_lowercase();
        if !unique.iter().any(|u| u.to_string_lossy().to_lowercase() == lower) {
            unique.push(base);
        }
    }
    unique
}

/// 置き場の中のフォルダの名前（版の候補）を返す。読めなければ空。
fn version_folders(base: &Path) -> Vec<String> {
    std::fs::read_dir(base)
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
                .filter_map(|e| e.file_name().into_string().ok())
                .collect()
        })
        .unwrap_or_default()
}

/// 「158.0.4370.61」のような版を数の並びにする。版の形でなければ None。
fn parse_version(name: &str) -> Option<Vec<u32>> {
    let parts: Vec<u32> = name.split('.').map(|p| p.parse::<u32>().ok()).collect::<Option<_>>()?;
    (parts.len() == 4).then_some(parts)
}

/// 指定が要るときだけ、使うフォルダを返す。
/// - 登録簿のどれか 1 件でも `置き場\版\msedgewebview2.exe` があれば、WebView2 は自分で見つけられるので None
/// - 無ければ、置き場の中で本体がある一番新しい版のフォルダを返す（どこにも無ければ None）
fn choose_folder(
    registered: &[Registered],
    bases: &[PathBuf],
    has_exe: &dyn Fn(&Path) -> bool,
    list_versions: &dyn Fn(&Path) -> Vec<String>,
) -> Option<PathBuf> {
    let registered_ok = registered.iter().any(|r| {
        r.location
            .as_ref()
            .is_some_and(|loc| has_exe(&loc.join(&r.version).join(EXE)))
            || bases.iter().any(|base| has_exe(&base.join(&r.version).join(EXE)))
    });
    if registered_ok {
        return None;
    }
    let mut best: Option<(Vec<u32>, PathBuf)> = None;
    for base in bases {
        for name in list_versions(base) {
            let Some(version) = parse_version(&name) else { continue };
            let folder = base.join(&name);
            if !has_exe(&folder.join(EXE)) {
                continue;
            }
            if best.as_ref().map_or(true, |(v, _)| version > *v) {
                best = Some((version, folder));
            }
        }
    }
    best.map(|(_, folder)| folder)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{HashMap, HashSet};

    const BASE: &str = r"C:\Program Files (x86)\Microsoft\EdgeWebView\Application";
    const USER_BASE: &str = r"C:\Users\u\AppData\Local\Microsoft\EdgeWebView\Application";

    fn reg(version: &str, location: Option<&str>) -> Registered {
        Registered { version: version.into(), location: location.map(PathBuf::from) }
    }

    /// 置き場ごとのフォルダ名と、本体がある版の組で、作りものの PC を作る。
    fn run(registered: &[Registered], folders: &[(&str, &[&str])], with_exe: &[&str]) -> Option<PathBuf> {
        let map: HashMap<PathBuf, Vec<String>> = folders
            .iter()
            .map(|(base, names)| (PathBuf::from(base), names.iter().map(|n| n.to_string()).collect()))
            .collect();
        let exes: HashSet<PathBuf> = with_exe.iter().map(|p| PathBuf::from(p).join(EXE)).collect();
        let bases = vec![PathBuf::from(BASE), PathBuf::from(USER_BASE)];
        choose_folder(registered, &bases, &|p| exes.contains(p), &|b| map.get(b).cloned().unwrap_or_default())
    }

    #[test]
    fn sandbox_stale_registry_points_to_the_folder_that_exists() {
        // 2026-12-18 の Windows サンドボックスと同じ形
        let found = run(
            &[reg("158.0.4370.61", Some(BASE))],
            &[(BASE, &["159.0.4402.55", "SetupMetrics"])],
            &[&format!(r"{BASE}\159.0.4402.55")],
        );
        assert_eq!(found, Some(PathBuf::from(BASE).join("159.0.4402.55")));
    }

    #[test]
    fn normal_pc_is_left_alone() {
        let found = run(
            &[reg("159.0.4402.55", Some(BASE))],
            &[(BASE, &["159.0.4402.55", "160.0.1.1"])],
            &[&format!(r"{BASE}\159.0.4402.55"), &format!(r"{BASE}\160.0.1.1")],
        );
        assert_eq!(found, None);
    }

    #[test]
    fn registered_folder_without_location_value_is_found_in_the_usual_place() {
        let found = run(&[reg("159.0.4402.55", None)], &[(BASE, &["159.0.4402.55"])], &[&format!(r"{BASE}\159.0.4402.55")]);
        assert_eq!(found, None);
    }

    #[test]
    fn nothing_anywhere_is_left_to_the_installer() {
        assert_eq!(run(&[], &[], &[]), None);
        assert_eq!(run(&[reg("158.0.4370.61", Some(BASE))], &[(BASE, &["SetupMetrics"])], &[]), None);
    }

    #[test]
    fn picks_the_newest_folder_that_really_has_the_exe() {
        let found = run(
            &[reg("150.0.0.1", Some(BASE))],
            &[(BASE, &["157.0.1.1", "161.0.1.1", "not-a-version"]), (USER_BASE, &["159.0.1.1"])],
            // 161 は本体が無い（入れかけ）ので選ばない
            &[&format!(r"{BASE}\157.0.1.1"), &format!(r"{USER_BASE}\159.0.1.1")],
        );
        assert_eq!(found, Some(PathBuf::from(USER_BASE).join("159.0.1.1")));
    }

    #[test]
    fn missing_registry_but_folder_exists_is_pointed_at() {
        let found = run(&[], &[(USER_BASE, &["159.0.1.1"])], &[&format!(r"{USER_BASE}\159.0.1.1")]);
        assert_eq!(found, Some(PathBuf::from(USER_BASE).join("159.0.1.1")));
    }

    #[test]
    fn version_numbers_compare_as_numbers() {
        assert!(parse_version("159.0.4402.55") > parse_version("159.0.999.9"));
        assert_eq!(parse_version("SetupMetrics"), None);
        assert_eq!(parse_version("1.2.3"), None);
    }
}
