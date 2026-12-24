use crate::{signing, util::*};
use std::path::Path;

pub fn merge_now(dir: &Path) -> bool {
    read_record(&dir.join("config.json")).is_ok_and(|c| yes(&c, "merge_config_changes"))
}

pub fn team_goals(config: &Record) -> bool {
    config.get("team_goals").is_none_or(|v| v.as_bool() == Some(true))
}

pub fn describe(config: Option<&Record>) -> String {
    let state = |on| if on { "on" } else { "off" };
    format!(
        "merge_config_changes={} team_goals={}",
        state(config.is_some_and(|c| yes(c, "merge_config_changes"))),
        state(config.is_some_and(team_goals))
    )
}

fn update(dir: &Path, key: &str, on: bool) -> Result<String> {
    let path = dir.join("config.json");
    let mut config = read_record(&path)?;
    put(&mut config, key, on);
    atomic(&path, &serde_json::to_vec_pretty(&config).map_err(|_| ())?)?;
    Ok(describe(Some(&config)))
}

pub fn run(dir: &Path, key: &str, on: bool) -> i32 {
    if !signing::terminal() {
        eprintln!("標準入力が端末のときだけ設定を変えられます。");
        return 1;
    }
    match update(dir, key, on) {
        Ok(line) => {
            println!("{line}");
            0
        }
        Err(()) => {
            eprintln!("config.json を読み書きできません。");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn switches_preserve_other_fields() {
        let dir = std::env::temp_dir().join(format!("xb-switches-{}-{}", std::process::id(), now_ms()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("config.json");
        assert!(!merge_now(&dir));
        fs::write(&path, "broken").unwrap();
        assert!(!merge_now(&dir));
        assert!(update(&dir, "team_goals", true).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "broken");
        fs::write(&path, r#"{"max_parallel":7}"#).unwrap();
        assert_eq!(describe(Some(&read_record(&path).unwrap())), "merge_config_changes=off team_goals=on");
        for (flag, key) in [("--team-goals", "team_goals"), ("--merge-config", "merge_config_changes")] {
            let parse = |arg: &str| crate::parse_args(vec![flag.into(), arg.into()], dir.clone());
            assert!(parse("yes").is_err());
            for (arg, on) in [("on", true), ("off", false)] {
                assert_eq!(parse(arg).unwrap().mode, crate::Mode::Settings(key, on));
                let line = update(&dir, key, on).unwrap();
                assert!(line.contains(&format!("{key}={arg}")));
                let c = read_record(&path).unwrap();
                assert_eq!(c["max_parallel"], 7);
                assert_eq!(team_goals(&c), key == "team_goals" && on);
                assert_eq!(merge_now(&dir), key == "merge_config_changes" && on);
            }
        }
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
