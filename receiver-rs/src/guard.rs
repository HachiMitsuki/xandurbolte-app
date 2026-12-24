//! Classify the request's changes without reading the filesystem.
use serde_json::Value;

#[derive(Default)]
pub struct Change {
    pub name: String,
    pub before: Option<Vec<u8>>,
    pub after: Option<Vec<u8>>,
}

fn normalize(name: &str) -> String {
    name.split('/').map(|p| p.trim_end_matches([' ', '.']).to_ascii_lowercase()).collect::<Vec<_>>().join("/")
}

pub fn package(name: &str) -> bool {
    normalize(name).rsplit('/').next() == Some("package.json")
}

fn settings_path(part: &str) -> bool {
    matches!(part, ".claude" | ".codex" | ".husky" | ".githooks")
        || part.split_once('~').is_some_and(|(base, n)| {
            matches!(base, "claude" | "codex") && !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())
        })
}

fn scripts(bytes: Option<&[u8]>) -> Result<Option<Value>, serde_json::Error> {
    let Some(bytes) = bytes else { return Ok(None) };
    let mut value: Value = serde_json::from_slice(bytes)?;
    Ok(value.as_object_mut().and_then(|obj| obj.remove("scripts")))
}

pub fn held(changes: &[Change], hooks: Option<&str>) -> Vec<String> {
    let hooks = hooks.map(normalize);
    let mut found = Vec::new();
    for c in changes {
        let path = normalize(&c.name);
        let file = path.rsplit('/').next().unwrap_or_default();
        if path.split('/').any(settings_path)
            || hooks.as_ref().is_some_and(|h| h.is_empty() || path == *h || path.starts_with(&format!("{h}/")))
            || matches!(file, ".mcp.json" | ".pre-commit-config.yaml" | ".pre-commit-config.yml"
                | "lefthook.yml" | "lefthook.yaml" | ".lefthook.yml" | ".lefthook.yaml")
            || (file == "package.json"
                && !matches!((scripts(c.before.as_deref()), scripts(c.after.as_deref())), (Ok(a), Ok(b)) if a == b))
        {
            found.push(c.name.clone());
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_and_aliases() {
        for name in [
            ".Claude/settings.json", "sub/.claude/x", ".claude./x", "CLAUDE~1/x", "codex~2/x",
            ".CODEX . /x", "sub/.claude", ".codex", ".husky/pre-commit", "a/.githooks/x",
            ".pre-commit-config.yaml", ".pre-commit-config.yml", "lefthook.yml", "lefthook.yaml",
            ".lefthook.yml", ".lefthook.yaml", "sub/.mcp.json", "TOOLS/git/x",
            "claude/notes.md", "docs/.claudeignore", "tools/github/x", "docs/lefthook.txt",
        ] {
            let change = Change { name: name.into(), ..Default::default() };
            let safe = matches!(name, "claude/notes.md" | "docs/.claudeignore" | "tools/github/x" | "docs/lefthook.txt");
            assert_eq!(held(&[change], Some("tools/git")).is_empty(), safe, "{name}");
        }
    }

    #[test]
    fn package_scripts() {
        let with = Some(r#"{"scripts":{"test":"a"}}"#);
        let without = Some("{}");
        for (before, after, block) in [
            (None, with, true), (with, None, true), (None, without, false), (without, None, false),
            (with, Some(r#"{"scripts":{"test":"b"}}"#), true),
            (with, Some(r#"{"name":"new", "scripts": {"test":"a"}}"#), false),
            (without, Some(r#"{"scripts":null}"#), true), (Some("{"), without, true), (with, Some("!"), true),
        ] {
            let c = Change {
                name: "sub/package.json".into(),
                before: before.map(|s| s.as_bytes().to_vec()),
                after: after.map(|s| s.as_bytes().to_vec()),
            };
            assert_eq!(!held(&[c], None).is_empty(), block);
        }
    }
}
