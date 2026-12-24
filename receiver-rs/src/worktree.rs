//! Per-request work folders (git worktree), 2026-12-18 (Xandurbolte goal faf31a28-231f-4a28-ab19-f122cf821ae2).
//!
//! Until now every request of a PC ran in its one working folder, so two requests in the same repository could
//! change the same files at once, and stage 3 (1.5.0) capped how many ran. Now each request that runs in a hidden
//! console (remote control) gets its own worktree of the working folder, on its own branch:
//!   <working folder>\.claude\worktrees\xb-<first 8 of the request id>   branch xb/<first 8>
//! (`.claude/worktrees` is where Claude Code and the desktop app keep theirs: git leaves it out and the folder is
//! trusted with the working folder, so Claude asks nothing there.)
//!
//! Data that git does not hold (ignored folders and files: accounting data, nested repositories, .dev.vars ...) is
//! not in a worktree; stage 3 gave up worktrees for that reason. Each such folder gets a junction (macOS: a symbolic
//! link) to the same folder of the working folder and each such file a hard link, so a run sees and changes the
//! real data. Files that are new but not yet committed are not linked (the run is told to read them in the working
//! folder): a link there would be committed by the run and collide with the original when merged back.
//!
//! When a run is done, its changes are committed in the worktree and merged into the working folder. Files of the
//! working folder that are changed but not committed and that the run changed too are committed first (git refuses
//! to merge over them; a diary line of another conversation is the usual case). A merge that conflicts is aborted
//! at once: the branch and the folder stay and the result says so first, for the coordinator to merge by hand.
//!
//! A worktree is removed only when nothing runs in it any more (a conversation kept open for the app is in it) and
//! only after every link is removed and checked gone: `git worktree remove` deleted the files behind a junction in
//! a test on 2026-12-18. Until then the worktree is locked (`git worktree lock`): git then refuses to remove it,
//! even with `--force`, so neither a person nor another tool deletes the data through it by mistake.
use crate::{guard, sessions, util::*, winapi};
use serde_json::{json, Value};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

/// The list of worktrees in the receiver's folder (paths and states only, nothing secret).
pub const FILE: &str = "worktrees.json";
const LOCK: &str = "xandurbolte-receiver: 本体へのリンクが中にあるので git worktree remove で消さない（リンクの先の本体のデータまで消える）。受け取り役がリンクを外してから片付ける";
/// Folders git leaves out that a run may make by itself again (installs, caches). They do not keep a finished
/// worktree from being removed; anything else git leaves out does (it may be work nobody can get back).
const REBUILDABLE: [&str; 5] = ["node_modules", "__pycache__", ".pytest_cache", ".wrangler", ".venv"];

pub const LOG_READY: &str = "Worktree ready.";
pub const LOG_MERGED: &str = "Worktree merged.";
pub const LOG_CONFLICT: &str = "Worktree merge conflict; branch kept.";
pub const LOG_KEPT: &str = "Worktree kept with unmerged work.";
pub const LOG_CLEANED: &str = "Worktree cleaned.";
pub const LOG_HELD: &str = "Worktree kept; it changes settings.";
pub const LOG_LEFT: &str = "Worktree left in place; check it by hand.";

/// Per-request worktrees are on unless config.json says `"worktrees": false`.
pub fn enabled(config: &Record) -> bool {
    config.get("worktrees") != Some(&Value::Bool(false))
}

struct Out {
    ok: bool,
    code: Option<i32>,
    out: Vec<u8>,
    err: String,
}
/// Runs git in `dir`. English messages (they are read), no prompt, no optional locks (a status must not take the
/// index lock that a merge of another program needs), paths as they are. Stopped after 5 minutes.
fn git(config: &Record, dir: &Path, args: &[&str]) -> Result<Out> {
    let program = Some(s(config, "git_path")).filter(|p| !p.is_empty() && Path::new(p).is_file()).unwrap_or("git");
    let mut cmd = Command::new(program);
    no_window(&mut cmd);
    cmd.arg("-C")
        .arg(dir)
        .args(["-c", "core.quotepath=false", "-c", "core.longpaths=true"])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("LC_ALL", "C")
        .env("LANG", "C")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|_| ())?;
    let mut stdout = child.stdout.take().ok_or(())?;
    let mut stderr = child.stderr.take().ok_or(())?;
    let out = thread::spawn(move || {
        let mut b = Vec::new();
        stdout.read_to_end(&mut b).map(|_| b)
    });
    let err = thread::spawn(move || {
        let mut b = Vec::new();
        let _ = stderr.read_to_end(&mut b);
        b
    });
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if start.elapsed() < Duration::from_secs(300) => thread::sleep(Duration::from_millis(20)),
            _ => break None,
        }
    };
    if status.is_none() {
        winapi::kill_tree(child.id());
        let _ = child.kill();
        let _ = child.wait();
    }
    let out = out.join().map_err(|_| ())?.map_err(|_| ())?;
    let err = String::from_utf8_lossy(&err.join().unwrap_or_default()).into_owned();
    Ok(Out { ok: status.is_some_and(|s| s.success()), code: status.and_then(|s| s.code()), out, err })
}
fn ok(config: &Record, dir: &Path, args: &[&str]) -> bool {
    git(config, dir, args).is_ok_and(|o| o.ok)
}
fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).trim().to_owned()
}
/// Items of a `-z` listing.
fn items(bytes: &[u8]) -> Vec<String> {
    bytes.split(|b| *b == 0).filter(|b| !b.is_empty()).map(|b| String::from_utf8_lossy(b).into_owned()).collect()
}
/// A path of git (always `/`) under `base`.
fn join(base: &Path, rel: &str) -> PathBuf {
    rel.split('/').filter(|p| !p.is_empty()).fold(base.to_path_buf(), |p, part| p.join(part))
}
/// The same folder? (Windows: `\` or `/`, any case; both: a trailing separator does not count.)
pub fn same_path(a: impl AsRef<Path>, b: impl AsRef<Path>) -> bool {
    let norm = |p: &Path| {
        let t = p.to_string_lossy().replace('\\', "/");
        let t = t.trim_end_matches('/').to_owned();
        if cfg!(windows) {
            t.to_lowercase()
        } else {
            t
        }
    };
    norm(a.as_ref()) == norm(b.as_ref())
}
/// The same folder, also when one of the two goes through a link. Why: git names the real folder
/// (`rev-parse --show-toplevel`), and so does Claude Code for a conversation's folder, while the setting may name
/// it through a link (macOS: `/var` is a link to `/private/var`; Windows: a junction). Without this, the check
/// "the working folder is the top of a git repository" failed on macOS (2026-12-18, the Mac build of 0.3.0).
fn same_folder(a: impl AsRef<Path>, b: impl AsRef<Path>) -> bool {
    let (a, b) = (a.as_ref(), b.as_ref());
    same_path(a, b) || matches!((fs::canonicalize(a), fs::canonicalize(b)), (Ok(x), Ok(y)) if same_path(&x, &y))
}
/// `path` is `folder` or inside it (also through a link: the deepest folder of `path` that exists is compared
/// by its real path).
fn inside(path: &str, folder: &Path) -> bool {
    let within = |p: &Path, f: &Path| p.ancestors().any(|a| same_path(a, f));
    if within(Path::new(path), folder) {
        return true;
    }
    let Ok(real) = fs::canonicalize(folder) else {
        return false;
    };
    Path::new(path).ancestors().find_map(|a| fs::canonicalize(a).ok()).is_some_and(|p| within(&p, &real))
}
fn is_ancestor(config: &Record, main: &Path, commit: &str, of: &str) -> bool {
    git(config, main, &["merge-base", "--is-ancestor", commit, of]).is_ok_and(|o| o.code == Some(0))
}

#[derive(Debug, Clone, PartialEq)]
pub struct Link {
    pub rel: String,
    pub dir: bool,
}
fn links_of(entry: &Record) -> Vec<Link> {
    entry
        .get("links")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|v| {
                    let rel = v["rel"].as_str().filter(|r| !r.is_empty())?;
                    Some(Link { rel: rel.to_owned(), dir: v["dir"] == Value::Bool(true) })
                })
                .collect()
        })
        .unwrap_or_default()
}
fn links_value(links: &[Link]) -> Value {
    Value::Array(links.iter().map(|l| json!({"rel": l.rel, "dir": l.dir})).collect())
}
pub fn read_all(dir: &Path) -> Vec<Record> {
    read_json(&dir.join(FILE))
        .map(list)
        .unwrap_or_default()
        .into_iter()
        .filter(|e| uuid(s(e, "id")) && !s(e, "path").is_empty() && !s(e, "main").is_empty())
        .collect()
}
fn save_all(dir: &Path, all: &[Record]) -> Result<()> {
    save_records(&dir.join(FILE), all)
}

/// Ignored entries that are not linked: the worktrees themselves and a `.claude` that holds nothing git keeps (git
/// lists it as one entry; a link to it would hold the worktree itself and loop), and lock files.
fn skipped(rel: &str) -> bool {
    let lower = rel.to_lowercase();
    lower == ".claude" || lower == ".claude/worktrees" || lower.starts_with(".claude/worktrees/") || lower.ends_with(".lock")
}
/// Links every entry git leaves out of the working folder (`ls-files --others --ignored --directory`: a wholly
/// ignored folder is one entry) into the worktree: a folder by a junction, a file by a hard link. Entries already
/// in `links` or already there are kept as they are, so this also adds what was made since (a reply).
fn link_data(config: &Record, main: &Path, path: &Path, links: &mut Vec<Link>) -> Result<()> {
    let listed = git(config, main, &["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"])?;
    if !listed.ok {
        return Err(());
    }
    for raw in items(&listed.out) {
        let rel = raw.trim_end_matches('/').to_owned();
        if rel.is_empty() || skipped(&rel) || links.iter().any(|l| l.rel == rel) {
            continue;
        }
        let (src, dst) = (join(main, &rel), join(path, &rel));
        if fs::symlink_metadata(&dst).is_ok() {
            continue;
        }
        // A link in the working folder is linked to as what it points to.
        let Ok(meta) = fs::metadata(&src) else {
            continue;
        };
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|_| ())?;
        }
        if meta.is_dir() {
            winapi::junction(&dst, &src)?;
        } else {
            fs::hard_link(&src, &dst).map_err(|_| ())?;
        }
        links.push(Link { rel, dir: meta.is_dir() });
    }
    Ok(())
}
/// The same bytes? Only used to tell whether a hard-linked file was replaced inside the worktree.
fn same_content(a: &Path, b: &Path) -> bool {
    match (fs::metadata(a), fs::metadata(b)) {
        (Ok(x), Ok(y)) if x.len() == y.len() && x.len() <= 512 * 1024 * 1024 => {
            matches!((fs::read(a), fs::read(b)), (Ok(p), Ok(q)) if p == q)
        }
        _ => false,
    }
}
/// Removes the links of a worktree (never what they point to). Returns the entries that could not be removed safely:
/// a folder link that is no longer a link, or a file whose content differs from the working folder's and is not
/// older (a tool wrote it anew instead of through the link: that content exists only here).
fn unlink(main: &Path, path: &Path, links: &[Link]) -> Vec<String> {
    let mut problems = Vec::new();
    for link in links {
        let dst = join(path, &link.rel);
        let Ok(meta) = fs::symlink_metadata(&dst) else {
            continue;
        };
        let removed = if link.dir {
            meta.file_type().is_symlink() && winapi::remove_link(&dst).is_ok()
        } else {
            let src = join(main, &link.rel);
            let older = matches!((meta.modified(), fs::metadata(&src).and_then(|m| m.modified())), (Ok(w), Ok(m)) if w <= m);
            !meta.file_type().is_symlink() && (same_content(&dst, &src) || older) && fs::remove_file(&dst).is_ok()
        };
        if !removed {
            problems.push(link.rel.clone());
        }
    }
    problems
}
/// Any link (junction or symbolic link) left anywhere in the folder? Links are not followed. A folder that cannot be
/// read counts as a link (the worst case): the worktree is then not removed.
pub fn has_links(path: &Path) -> bool {
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            return true;
        };
        for entry in entries {
            let Ok(entry) = entry else {
                return true;
            };
            let Ok(meta) = fs::symlink_metadata(entry.path()) else {
                return true;
            };
            if meta.file_type().is_symlink() {
                return true;
            }
            if meta.is_dir() {
                stack.push(entry.path());
            }
        }
    }
    false
}
fn literal(paths: &[String]) -> Vec<String> {
    paths.iter().map(|p| format!(":(literal){p}")).collect()
}
fn names(paths: &[String]) -> String {
    let shown: Vec<String> = paths.iter().take(5).map(|p| {
        p.replace(|c: char| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'), "�")
    }).collect();
    let more = if paths.len() > 5 { format!(" ほか {} 個", paths.len() - 5) } else { String::new() };
    format!("{}{more}", shown.join("、"))
}

/// The worktrees folder must be left out of the working folder's git, or its sync would see each worktree as a new
/// folder (git adds a folder with its own `.git` as a nested repository). Most repositories already leave
/// `.claude/worktrees` out (Claude Code keeps its worktrees there); otherwise one line goes into the repository's own
/// exclude file (`.git/info/exclude`: on this PC only, never committed).
fn ensure_ignored(config: &Record, main: &Path) -> bool {
    let ignored =
        || git(config, main, &["check-ignore", "-q", "--no-index", ".claude/worktrees/xb-0/x"]).is_ok_and(|o| o.code == Some(0));
    if ignored() {
        return true;
    }
    let Some(exclude) = git(config, main, &["rev-parse", "--git-path", "info/exclude"]).ok().filter(|o| o.ok) else {
        return false;
    };
    let exclude = main.join(text(&exclude.out));
    let mut content = fs::read_to_string(&exclude).unwrap_or_default();
    if !content.is_empty() && !content.ends_with('\n') {
        content.push('\n');
    }
    content.push_str("# xandurbolte-receiver: per-request worktrees\n/.claude/worktrees/\n");
    exclude.parent().is_some_and(|p| fs::create_dir_all(p).is_ok()) && fs::write(&exclude, content).is_ok() && ignored()
}

pub struct Ready {
    pub entry: Record,
    /// Made (or made again) for this run: the run is told where it is.
    pub fresh: bool,
}
/// Gives the request its worktree: the one it already has (a reply, or a fix after a failed check), or a new one.
/// None runs the request in the working folder as before: worktrees switched off, the working folder is not the top
/// of a git repository or has no branch checked out, a reply to a conversation that did not start in this request's
/// worktree (`--resume` must run where it started), or anything failed (then nothing is left half made).
pub fn prepare(dir: &Path, home: &Path, config: &Record, request: &Record) -> Option<Ready> {
    let id = s(request, "id");
    if !enabled(config) || !uuid(id) {
        return None;
    }
    let main = PathBuf::from(s(config, "working_directory"));
    if !main.is_dir() {
        return None;
    }
    let short = &id[..8];
    let path = main.join(".claude").join("worktrees").join(format!("xb-{short}"));
    let p = path.to_string_lossy().into_owned();
    let branch = format!("xb/{short}");
    let mut all = read_all(dir);
    if let Some(i) = all.iter().position(|e| s(e, "id") == id) {
        if Path::new(s(&all[i], "path")).join(".git").is_file() {
            let mut entry = all[i].clone();
            let mut links = links_of(&entry);
            let linked = link_data(config, Path::new(s(&entry, "main")), Path::new(s(&entry, "path")), &mut links);
            put(&mut entry, "links", links_value(&links));
            if linked.is_err() {
                all[i] = entry;
                let _ = save_all(dir, &all);
                return None;
            }
            put(&mut entry, "state", "active");
            all[i] = entry.clone();
            save_all(dir, &all).ok()?;
            return Some(Ready { entry, fresh: false });
        }
        // The folder is gone (removed by hand): forget it and make it again.
        all.remove(i);
        save_all(dir, &all).ok()?;
        let _ = git(config, &main, &["worktree", "prune"]);
    }
    let session = s(request, "claude_session_id");
    if !session.is_empty() && !sessions::session_cwd(home, session).is_some_and(|cwd| same_folder(&cwd, &path)) {
        return None;
    }
    let top = git(config, &main, &["rev-parse", "--show-toplevel"]).ok().filter(|o| o.ok)?;
    let base = git(config, &main, &["symbolic-ref", "-q", "--short", "HEAD"]).ok().filter(|o| o.ok)?;
    let base = text(&base.out);
    if !same_folder(text(&top.out), &main)
        || base.is_empty()
        || fs::symlink_metadata(&path).is_ok()
        || !ensure_ignored(config, &main)
    {
        return None;
    }
    let existed = ok(config, &main, &["rev-parse", "-q", "--verify", &format!("refs/heads/{branch}")]);
    let added = if !existed {
        ok(config, &main, &["worktree", "add", "-b", &branch, &p, "HEAD"])
    } else if is_ancestor(config, &main, &branch, "HEAD") {
        // Left over and already merged: start again from the latest commit (nothing is lost).
        ok(config, &main, &["worktree", "add", "-B", &branch, &p, "HEAD"])
    } else {
        // Work of an earlier run of this request that was never merged: go on from it.
        ok(config, &main, &["worktree", "add", &p, &branch])
    };
    if !added {
        let _ = git(config, &main, &["worktree", "prune"]);
        return None;
    }
    let mut links = Vec::new();
    let locked = ok(config, &main, &["worktree", "lock", "--reason", LOCK, &p]);
    let entry = record(json!({"id": id, "path": p, "branch": branch, "base": base,
        "main": main.to_string_lossy(), "links": [], "state": "active", "created_ms": now_ms()}))
    .ok()?;
    if locked && link_data(config, &main, &path, &mut links).is_ok() {
        let mut entry = entry;
        put(&mut entry, "links", links_value(&links));
        all.push(entry.clone());
        if save_all(dir, &all).is_ok() {
            return Some(Ready { entry, fresh: true });
        }
    }
    // Never run with data missing: undo, and the request runs in the working folder as before.
    let problems = unlink(&main, &path, &links);
    if problems.is_empty() && !has_links(&path) {
        let _ = git(config, &main, &["worktree", "unlock", &p]);
        if ok(config, &main, &["worktree", "remove", "--force", &p]) && !existed {
            let _ = git(config, &main, &["branch", "-D", &branch]);
        }
    }
    None
}
/// What a fresh worktree tells the run, before the request's own text.
pub fn prompt_note(entry: &Record) -> String {
    let links = links_of(entry);
    let examples: Vec<&str> = links.iter().take(3).map(|l| l.rel.as_str()).collect();
    let data = if links.is_empty() {
        "- git に入っていないデータ（記録しないフォルダ・ファイル）は、本体にはありません。".to_owned()
    } else {
        format!(
            "- git に入っていないデータ（{} か所。例: {}）は、本体へのリンクです。ここで読み書きすると本体のデータそのものが変わります。",
            links.len(),
            examples.join("、")
        )
    };
    format!(
        "【受け取り役から】この依頼は、作業用フォルダ {path}（git worktree・枝 {branch}）で動いています。同じパソコンのほかの依頼と同時に動いても、ぶつからないようにするためです。\n\
         - 本体 {main} の最後の記録（コミット）から作りました。本体でまだ記録していない新しい変更や新しいファイルを見たいときは、本体のファイルを読んでください（書き換えはこのフォルダで）。\n\
         {data}\n\
         - 終わったら受け取り役が、このフォルダの変更を記録して本体に取り込み、片付けます。自動で動く設定を変えた場合などは、取り込まずに枝に残すことがあります。自分で本体へ取り込んだり、このフォルダを消したり（git worktree remove・git clean など）しないでください。リンクの先にある本体のデータまで消えます。\n\n",
        path = s(entry, "path"),
        branch = s(entry, "branch"),
        main = s(entry, "main"),
    )
}

fn output(config: &Record, dir: &Path, args: &[&str]) -> Result<Vec<u8>> {
    let out = git(config, dir, args)?;
    out.ok.then_some(out.out).ok_or(())
}

fn hooks_path(config: &Record, main: &Path) -> Result<Option<String>> {
    let out = git(config, main, &["config", "-z", "--path", "--get", "core.hooksPath"])?;
    if out.code == Some(1) && out.err.is_empty() {
        return Ok(None);
    }
    if !out.ok {
        return Err(());
    }
    let raw = std::str::from_utf8(&out.out).map_err(|_| ())?.strip_suffix('\0').ok_or(())?;
    let mut path = PathBuf::new();
    for part in main.join(raw).components() {
        match part {
            std::path::Component::ParentDir => { path.pop(); }
            _ => path.push(part),
        }
    }
    // Also recognize an absolute path through a different spelling of the repository root.
    for root in path.ancestors() {
        if same_folder(root, main) {
            let rel = path.strip_prefix(root).map_err(|_| ())?;
            return Ok(Some(rel.to_str().ok_or(())?.replace('\\', "/")));
        }
    }
    Ok(None)
}

fn tip(config: &Record, entry: &Record) -> Result<String> {
    let branch = format!("refs/heads/{}", s(entry, "branch"));
    let bytes = output(config, Path::new(s(entry, "main")), &["rev-parse", "--verify", &branch])?;
    Ok(text(&bytes))
}

// Compare the merge base to the staged result before commit, then to the exact commit we will merge.
fn inspect(config: &Record, entry: &Record, revision: Option<&str>) -> Result<Vec<String>> {
    let main = Path::new(s(entry, "main"));
    let path = Path::new(s(entry, "path"));
    let end = match revision {
        Some(oid) => oid.to_owned(),
        None => tip(config, entry)?,
    };
    let base = text(&output(config, main, &["merge-base", "--all", "HEAD", &end])?);
    if base.lines().count() != 1 {
        return Err(());
    }
    let changes = changes_since(config, path, &base, revision)?;
    Ok(guard::held(&changes, hooks_path(config, main)?.as_deref()))
}

fn changes_since(config: &Record, path: &Path, base: &str, revision: Option<&str>) -> Result<Vec<guard::Change>> {
    let mut args = vec!["diff", "--no-ext-diff", "--name-status", "-z", "--no-renames", "--ignore-submodules=none"];
    if let Some(oid) = revision {
        args.extend([base, oid, "--"]);
    } else {
        args.extend(["--cached", base, "--"]);
    }
    let bytes = output(config, path, &args)?;
    let mut fields = std::str::from_utf8(&bytes).map_err(|_| ())?.split_terminator('\0');
    let mut changes = Vec::new();
    while let Some(status) = fields.next() {
        let name = fields.next().ok_or(())?;
        let mut change = guard::Change { name: name.into(), ..Default::default() };
        if guard::package(name) {
            let blob = |rev: &str| output(config, path, &["cat-file", "blob", &format!("{rev}:{name}")]);
            if status != "A" {
                change.before = Some(blob(base)?);
            }
            if status != "D" {
                change.after = Some(blob(revision.unwrap_or(""))?);
            }
        }
        changes.push(change);
    }
    Ok(changes)
}

fn check_changes(dir: &Path, config: &Record, entry: &Record, revision: Option<&str>) -> Option<Vec<String>> {
    if crate::settings::merge_now(dir) {
        return None;
    }
    match inspect(config, entry, revision) {
        Ok(paths) if paths.is_empty() => None,
        result => Some(result.unwrap_or_default()),
    }
}

/// Commits what the run changed in the worktree (the links left out by name, even if someone made git see them).
/// Some lists the changes to hold; an empty list means the check failed.
fn commit(dir: &Path, config: &Record, entry: &Record, title: &str) -> Result<Option<Vec<String>>> {
    let path = Path::new(s(entry, "path"));
    // Only links git does not leave out are named (git add fails when a path it ignores is named, even to exclude it).
    let links = links_of(entry);
    // Even staging can run a post-index-change hook before the new index has been checked.
    let mut args = Vec::new();
    if !crate::settings::merge_now(dir) {
        args.extend(["-c", "core.hooksPath=/dev/null"].map(String::from));
    }
    args.extend(["add", "-A", "--", "."].map(String::from));
    // Named without a trailing slash: git refuses `name/` when the link is a symbolic link (macOS: "beyond a symbolic
    // link", 128). Without it git looks at the disk for a folder-only pattern (`data/`): a junction counts as a folder
    // (ignored, as before), a symbolic link does not (not ignored: then left out by name below).
    for link in &links {
        match git(config, path, &["check-ignore", "-q", "--", &link.rel])?.code {
            Some(0) => {}
            Some(1) => args.push(format!(":(exclude,literal){}", link.rel)),
            _ => return Err(()),
        }
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    if !git(config, path, &refs)?.ok {
        return Err(());
    }
    let held = check_changes(dir, config, entry, None);
    match git(config, path, &["diff", "--cached", "--quiet", "--ignore-submodules=none"])?.code {
        Some(0) => return Ok(held),
        Some(1) => {}
        _ => return Err(()),
    }
    let id = s(entry, "id");
    let message = format!("依頼 {}: {}\n\nXandurbolte の依頼 {id} の作業用フォルダの変更（受け取り役が記録）", &id[..8], title);
    let mut args = Vec::new();
    if held.is_some() {
        args.extend(["-c", "core.hooksPath=/dev/null"]);
    }
    args.extend(["commit", "-q", "-m", &message]);
    if git(config, path, &args)?.ok {
        Ok(held)
    } else {
        Err(())
    }
}
#[derive(Debug, PartialEq)]
pub enum Merge {
    /// Merged; how many files the run changed.
    Merged(usize),
    /// Nothing to merge (already in the working folder's branch).
    Nothing,
    /// Not merged; why, in Japanese, for the result.
    Conflict(String),
    Held(Vec<String>),
}
/// A merge, cherry-pick, revert or rebase of someone else is half done in the working folder.
fn half_done(config: &Record, main: &Path) -> Result<bool> {
    for name in ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"] {
        match git(config, main, &["rev-parse", "-q", "--verify", name])?.code {
            Some(0) => return Ok(true),
            Some(1) => {}
            _ => return Err(()),
        }
    }
    for name in ["rebase-merge", "rebase-apply"] {
        let path = output(config, main, &["rev-parse", "--git-path", name])?;
        if main.join(text(&path)).try_exists().map_err(|_| ())? {
            return Ok(true);
        }
    }
    Ok(false)
}
/// Merges the worktree's branch into the working folder's branch (the one checked out when the worktree was made).
fn merge(dir: &Path, config: &Record, entry: &Record, title: &str) -> Merge {
    match commit(dir, config, entry, title) {
        Err(()) => return Merge::Conflict("作業用フォルダの変更を記録（コミット）できなかった".into()),
        Ok(Some(paths)) => return Merge::Held(paths),
        Ok(None) => {}
    }
    let main = Path::new(s(entry, "main"));
    let base = s(entry, "base");
    let Ok(branch) = tip(config, entry) else { return Merge::Held(Vec::new()) };
    if let Some(paths) = check_changes(dir, config, entry, Some(&branch)) {
        return Merge::Held(paths);
    }
    let current = git(config, main, &["symbolic-ref", "-q", "--short", "HEAD"]).map(|o| text(&o.out)).unwrap_or_default();
    if current != base {
        return Merge::Conflict(format!("本体の枝が「{base}」から「{current}」に変わっていた"));
    }
    let Ok(busy) = half_done(config, main) else { return Merge::Held(Vec::new()) };
    if busy {
        return Merge::Conflict("本体で、ほかの取り込み（merge・rebase など）が途中だった".into());
    }
    match git(config, main, &["merge-base", "--is-ancestor", &branch, "HEAD"]).map(|o| o.code) {
        Ok(Some(0)) => return Merge::Nothing,
        Ok(Some(1)) => {}
        _ => return Merge::Held(Vec::new()),
    }
    let Ok(diff) = output(config, main, &["diff", "--name-only", "-z", "--no-renames", &format!("HEAD...{branch}")]) else {
        return Merge::Held(Vec::new());
    };
    let Ok(status) = output(config, main, &["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]) else {
        return Merge::Held(Vec::new());
    };
    let changed = items(&diff);
    let dirty: Vec<String> = items(&status).into_iter().filter_map(|i| i.get(3..).map(str::to_owned)).collect();
    let overlap: Vec<String> = changed.iter().filter(|c| dirty.contains(c)).cloned().collect();
    let id = s(entry, "id");
    if !overlap.is_empty() {
        // git refuses to merge over files that are changed but not committed: commit just those first.
        let message = format!("受け取り役: 依頼 {} を取り込む前に、本体のまだ記録していない変更を記録", &id[..8]);
        let paths = literal(&overlap);
        let mut add = vec!["add", "-A", "--"];
        add.extend(paths.iter().map(String::as_str));
        let mut commit = vec!["commit", "-q", "--only", "-m", &message, "--"];
        commit.extend(paths.iter().map(String::as_str));
        if !(ok(config, main, &add) && ok(config, main, &commit)) {
            return Merge::Conflict(format!(
                "取り込む前に、本体のまだ記録していない変更（{}）を記録できなかった",
                names(&overlap)
            ));
        }
    }
    let message = format!("依頼 {} を取り込む: {}", &id[..8], title);
    for attempt in 0..6 {
        let result = git(config, main, &["merge", "--no-edit", "-m", &message, &branch]);
        if result.as_ref().is_ok_and(|o| o.ok) {
            return Merge::Merged(changed.len());
        }
        if ok(config, main, &["rev-parse", "-q", "--verify", "MERGE_HEAD"]) {
            let files = git(config, main, &["diff", "--name-only", "-z", "--diff-filter=U"])
                .map(|o| items(&o.out))
                .unwrap_or_default();
            let _ = git(config, main, &["merge", "--abort"]);
            return Merge::Conflict(format!("ぶつかったファイル: {}", if files.is_empty() { "不明".into() } else { names(&files) }));
        }
        let error = result.map(|o| o.err).unwrap_or_default();
        if error.contains("index.lock") && attempt < 5 {
            thread::sleep(Duration::from_secs(5));
            continue;
        }
        let first: Vec<&str> = error.lines().map(str::trim).filter(|l| !l.is_empty()).take(4).collect();
        return Merge::Conflict(format!("git が取り込みを断った: {}", limit_text(&first.join(" / "), 400)));
    }
    Merge::Conflict("本体の git がほかの作業で使われたままだった".into())
}
fn note_merged(entry: &Record, files: usize) -> String {
    format!(
        "【取り込み】この依頼の作業用フォルダ（枝 {}）の変更（{files} 個のファイル）を、本体（{}）に取り込みました。",
        s(entry, "branch"),
        s(entry, "main")
    )
}
fn note_held(entry: &Record, paths: &[String]) -> String {
    let why = if paths.is_empty() {
        "この依頼の変更を確認できなかった".to_owned()
    } else {
        format!("この依頼は、次から自動で動く設定（{}）を変えた", names(paths))
    };
    format!(
        "【取り込まずに残しました】{why}ので、本体（{main}）に自動では取り込みませんでした。変更は枝 {branch}（作業用フォルダ {path}）に残しています。中身を見て、よければ本体で git merge {branch} を行ってください（取り込めば、作業用フォルダは受け取り役が片付けます。このフォルダを自分で消さないでください。中のリンクの先にある本体のデータまで消えます）。いつも自動で取り込むパソコンにするときは、受け取り役を --merge-config on で 1 回動かします。",
        main = s(entry, "main"),
        branch = s(entry, "branch"),
        path = s(entry, "path"),
    )
}
fn note_conflict(entry: &Record, why: &str) -> String {
    format!(
        "【取り込みでぶつかりました】この依頼の変更を、本体（{main}）に自動で取り込めませんでした（{why}）。変更は枝 {branch}（作業用フォルダ {path}）に残しています。まとめ役が本体で git merge {branch} を行い、ぶつかった所を直してください。取り込めば、作業用フォルダは受け取り役が片付けます（このフォルダを自分で消さないでください。中のリンクの先にある本体のデータまで消えます）。",
        main = s(entry, "main"),
        branch = s(entry, "branch"),
        path = s(entry, "path"),
    )
}
fn note_failed(entry: &Record) -> String {
    format!(
        "【作業用フォルダ】失敗する前の変更を、枝 {}（作業用フォルダ {}）に残しています。本体には取り込んでいません。要る変更なら、まとめ役が本体で git merge {} を行ってください。",
        s(entry, "branch"),
        s(entry, "path"),
        s(entry, "branch")
    )
}
/// Puts a note before the result (so that it is in the inbox summary, which reads the first lines) or after it.
fn with_note(payload: &Value, note: &str, first: bool) -> Value {
    let mut v = payload.clone();
    let result = payload["result"].as_str().unwrap_or("").trim().to_owned();
    let text = if result.is_empty() {
        note.to_owned()
    } else if first {
        limit_text(&format!("{note}\n\n{result}"), 20000)
    } else {
        let room = 20000usize.saturating_sub(note.chars().count() + 2);
        format!("{}\n\n{note}", limit_text(&result, room))
    };
    v["result"] = json!(text);
    v
}
/// After a run of a request in a worktree: done → commit and merge (a conflict keeps the branch and says so first in
/// the result); waiting → nothing (a reply goes on there); failed → commit, and say so when the branch holds work the
/// working folder does not have. The worktree is removed later by `sweep`, when nothing runs in it.
pub fn finish(dir: &Path, config: &Record, id: &str, payload: &Value, title: &str) -> (Value, Option<&'static str>) {
    let mut all = read_all(dir);
    let Some(i) = all.iter().position(|e| s(e, "id") == id) else {
        return (payload.clone(), None);
    };
    let mut entry = all[i].clone();
    let main = PathBuf::from(s(&entry, "main"));
    let (result, state, log) = match payload["status"].as_str().unwrap_or("") {
        "done" => match merge(dir, config, &entry, title) {
            Merge::Merged(files) => (with_note(payload, &note_merged(&entry, files), false), "merge", Some(LOG_MERGED)),
            Merge::Nothing => (payload.clone(), "merge", None),
            Merge::Held(paths) => (with_note(payload, &note_held(&entry, &paths), true), "keep", Some(LOG_HELD)),
            Merge::Conflict(why) => (with_note(payload, &note_conflict(&entry, &why), true), "keep", Some(LOG_CONFLICT)),
        },
        "waiting" => (payload.clone(), "waiting", None),
        _ => {
            let _ = commit(dir, config, &entry, title);
            if is_ancestor(config, &main, s(&entry, "branch"), "HEAD") {
                (payload.clone(), "merge", None)
            } else {
                (with_note(payload, &note_failed(&entry), false), "keep", Some(LOG_KEPT))
            }
        }
    };
    put(&mut entry, "state", state);
    all[i] = entry;
    let _ = save_all(dir, &all);
    (result, log)
}
/// A run that could not start in its worktree (it falls back to the working folder): remove the worktree later.
pub fn abandon(dir: &Path, id: &str) {
    let mut all = read_all(dir);
    if let Some(entry) = all.iter_mut().find(|e| s(e, "id") == id && s(e, "state") == "active") {
        put(entry, "state", "merge");
        let _ = save_all(dir, &all);
    }
}
/// Removes a worktree whose work is in the working folder: links first (and checked gone), then the folder with
/// `git worktree remove` without force (it refuses when anything is left), then the merged branch.
fn cleanup(config: &Record, entry: &Record) -> Result<()> {
    let (main, path, p) = (Path::new(s(entry, "main")), Path::new(s(entry, "path")), s(entry, "path"));
    if !unlink(main, path, &links_of(entry)).is_empty() || has_links(path) {
        return Err(());
    }
    let left = git(config, path, &["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"])?;
    let kept = items(&left.out).into_iter().any(|rel| !rel.split('/').any(|part| REBUILDABLE.contains(&part)));
    let status = git(config, path, &["status", "--porcelain", "-z", "--untracked-files=all"])?;
    if !left.ok || kept || !status.ok || !status.out.is_empty() {
        return Err(());
    }
    let _ = git(config, main, &["worktree", "unlock", p]);
    if !ok(config, main, &["worktree", "remove", p]) {
        return Err(());
    }
    let _ = git(config, main, &["branch", "-d", s(entry, "branch")]);
    Ok(())
}
/// Every cycle: tidies the worktrees that nothing runs in. `merge` (the run is over): what changed since the result
/// (a conversation that went on in the app) is committed and merged the same way, then the worktree is removed.
/// `keep` (not merged): removed once the coordinator has merged its branch. A worktree that cannot be removed safely
/// becomes `left` and stays as it is (the log says so once). `running` are the ids of the runs still watched.
pub fn sweep(dir: &Path, home: &Path, config: &Record, running: &[String]) -> Vec<&'static str> {
    let mut logs = Vec::new();
    let mut all = read_all(dir);
    if !all.iter().any(|e| matches!(s(e, "state"), "merge" | "keep")) {
        return logs;
    }
    // Whatever cannot be read counts as in use: nothing is removed under a conversation.
    let Ok(sessions) = sessions::entries(home, "") else {
        return logs;
    };
    let mut changed = false;
    let mut i = 0;
    while i < all.len() {
        let entry = all[i].clone();
        let (id, state) = (s(&entry, "id"), s(&entry, "state"));
        let (main, path, branch) = (PathBuf::from(s(&entry, "main")), PathBuf::from(s(&entry, "path")), s(&entry, "branch"));
        if running.iter().any(|r| r == id) || !matches!(state, "merge" | "keep") {
            i += 1;
            continue;
        }
        if fs::symlink_metadata(&path).is_err() {
            // Removed by hand: forget it (and its branch when that is merged).
            let _ = git(config, &main, &["worktree", "prune"]);
            let _ = git(config, &main, &["branch", "-d", branch]);
            all.remove(i);
            changed = true;
            continue;
        }
        if sessions.iter().any(|e| inside(s(e, "cwd"), &path)) {
            i += 1;
            continue;
        }
        if state == "merge" {
            let result = merge(dir, config, &entry, "あとからの変更");
            if matches!(result, Merge::Conflict(_) | Merge::Held(_)) {
                put(&mut all[i], "state", "keep");
                logs.push(if matches!(result, Merge::Held(_)) { LOG_HELD } else { LOG_CONFLICT });
                changed = true;
                i += 1;
                continue;
            }
        } else if !is_ancestor(config, &main, branch, "HEAD") {
            i += 1;
            continue;
        }
        changed = true;
        if cleanup(config, &entry).is_ok() {
            all.remove(i);
            logs.push(LOG_CLEANED);
        } else {
            put(&mut all[i], "state", "left");
            logs.push(LOG_LEFT);
            i += 1;
        }
    }
    if changed {
        let _ = save_all(dir, &all);
    }
    logs
}
/// The folder a run of this request works in: its worktree when it has one, else the working folder.
pub fn cwd_of(run: &Record, config: &Record) -> String {
    let cwd = s(run, "cwd");
    if cwd.is_empty() {
        s(config, "working_directory").to_owned()
    } else {
        cwd.to_owned()
    }
}

#[cfg(test)]
mod tests {
    //! Real git in temporary folders (never the PC's own working folder). Skipped where git is not installed.
    use super::*;

    struct Temp(PathBuf);
    impl Temp {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!("xb-wt-{tag}-{}-{}", std::process::id(), now_ms()));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            // Links first, so that nothing is ever deleted through one.
            remove_links(&self.0);
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn remove_links(dir: &Path) {
        let Ok(entries) = fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let path = entry.path();
            match fs::symlink_metadata(&path) {
                Ok(m) if m.file_type().is_symlink() => {
                    let _ = winapi::remove_link(&path);
                }
                Ok(m) if m.is_dir() => remove_links(&path),
                _ => {}
            }
        }
    }
    fn sh(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git").arg("-C").arg(dir).args(["-c", "core.quotepath=false"]).args(args).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }
    fn have_git() -> bool {
        Command::new("git").arg("--version").output().is_ok_and(|o| o.status.success())
    }
    const A: &str = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
    const B: &str = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
    /// A working folder like the real one: tracked files, an ignored data folder, an ignored secret file, a nested
    /// repository and a diary; `.claude/worktrees` is NOT left out (prepare must do it in .git/info/exclude).
    struct Fixture {
        _t: Temp,
        main: PathBuf,
        dir: PathBuf,
        home: PathBuf,
        config: Record,
    }
    fn fixture(tag: &str) -> Fixture {
        let t = Temp::new(tag);
        let (main, dir, home) = (t.0.join("作業場"), t.0.join("receiver"), t.0.join("home"));
        for d in [&main, &dir, &home.join("sessions"), &home.join("projects")] {
            fs::create_dir_all(d).unwrap();
        }
        sh(&main, &["init", "-q", "-b", "main"]);
        sh(&main, &["config", "user.email", "test@example.com"]);
        sh(&main, &["config", "user.name", "test"]);
        sh(&main, &["config", "core.autocrlf", "false"]);
        fs::write(main.join(".gitignore"), "データ/\n.dev.vars\nnested/\n*.log\nnode_modules/\n").unwrap();
        fs::write(main.join("README.md"), "readme\n").unwrap();
        fs::write(main.join("shared.md"), (1..=10).map(|i| format!("line {i}\n")).collect::<String>()).unwrap();
        fs::create_dir_all(main.join("days")).unwrap();
        fs::write(main.join("days/2026-12-18.md"), "- 09:00 start\n").unwrap();
        sh(&main, &["add", "-A"]);
        sh(&main, &["commit", "-q", "-m", "init"]);
        fs::create_dir_all(main.join("データ/月次")).unwrap();
        fs::write(main.join("データ/月次/通帳.csv"), "日付,金額\n12/18,1000\n").unwrap();
        fs::write(main.join(".dev.vars"), "TOKEN=only-for-test\n").unwrap();
        fs::create_dir_all(main.join("nested")).unwrap();
        sh(&main.join("nested"), &["init", "-q", "-b", "main"]);
        fs::write(main.join("nested/bot.js"), "// bot\n").unwrap();
        let config = record(json!({"working_directory": main.to_string_lossy()})).unwrap();
        Fixture { _t: t, main, dir, home, config }
    }
    fn request(id: &str) -> Record {
        record(json!({"id": id, "prompt": "test", "goal": {"title": "試し"}})).unwrap()
    }
    fn done(text: &str) -> Value {
        payload("done", text, "cccccccc-3333-4333-8333-cccccccccccc", None)
    }

    #[test]
    fn staged_and_recorded_blobs_use_the_same_rules() {
        if !have_git() {
            return;
        }
        let t = Temp::new("blobs");
        let p = &t.0;
        let config = Record::new();
        sh(p, &["init", "-q", "--template="]);
        sh(p, &["config", "core.hooksPath", "./tools/checks"]);
        assert_eq!(hooks_path(&config, p).unwrap().as_deref(), Some("tools/checks"));
        sh(p, &["config", "core.hooksPath", p.join("local").to_str().unwrap()]);
        assert_eq!(hooks_path(&config, p).unwrap().as_deref(), Some("local"));
        sh(p, &["config", "core.hooksPath", "../elsewhere"]);
        assert_eq!(hooks_path(&config, p).unwrap(), None);
        let file = p.join("package.json");
        fs::write(&file, r#"{"scripts":{"test":"old"}}"#).unwrap();
        sh(p, &["add", "package.json"]);
        let base = sh(p, &["write-tree"]);
        fs::write(&file, r#"{"scripts":{"test":"new"}}"#).unwrap();
        sh(p, &["add", "package.json"]);
        let end = sh(p, &["write-tree"]);
        fs::write(&file, r#"{"scripts":{"test":"old"}}"#).unwrap();
        for revision in [None, Some(end.as_str())] {
            let changes = changes_since(&config, p, &base, revision).unwrap();
            assert_eq!(guard::held(&changes, None), ["package.json"]);
        }
        sh(p, &["add", "package.json"]);
        assert!(changes_since(&config, p, &base, None).unwrap().is_empty());
    }

    #[test]
    fn held_names_stay_on_one_line() {
        let paths = ["a\nb", "\r", "\t", "\u{2028}", "\x1b", "hidden"].map(String::from);
        assert_eq!(names(&paths), "a�b、�、�、�、� ほか 1 個");
    }

    #[test]
    fn settings_stay_on_the_branch_without_running_hooks() {
        if !have_git() {
            return;
        }
        for (tag, status) in [("hold", "done"), ("failed-hooks", "failed")] {
            let f = fixture(tag);
            let a = prepare(&f.dir, &f.home, &f.config, &request(A)).unwrap();
            let path = Path::new(s(&a.entry, "path"));
            fs::create_dir_all(path.join(".claude")).unwrap();
            fs::write(path.join(".claude/settings.json"), "{}").unwrap();
            sh(&f.main, &["config", "core.hooksPath", ".husky"]);
            fs::create_dir(path.join(".husky")).unwrap();
            for hook in ["pre-commit", "post-commit", "post-index-change"] {
                let file = path.join(".husky").join(hook);
                fs::write(&file, "#!/bin/sh\necho fired >> fired\n").unwrap();
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
                }
            }
            let result = if status == "done" { done("answer") } else { failed("", "error") };
            let (r, log) = finish(&f.dir, &f.config, A, &result, "A");
            assert!(!path.join("fired").exists() && !f.main.join("fired").exists());
            assert_eq!(s(&read_all(&f.dir)[0], "state"), "keep");
            assert!(!f.main.join(".claude/settings.json").exists());
            assert_eq!(sh(&f.main, &["show", "xb/aaaaaaaa:.claude/settings.json"]), "{}");
            if status == "done" {
                assert_eq!(log, Some(LOG_HELD));
                let note = r["result"].as_str().unwrap();
                assert!(note.starts_with("【取り込まずに残しました】") && note.contains(".claude/settings.json"));
                assert!(note.ends_with("\n\nanswer"));
                assert!(sweep(&f.dir, &f.home, &f.config, &[]).is_empty());
                sh(&f.main, &["-c", "core.hooksPath=/dev/null", "merge", "--ff-only", "xb/aaaaaaaa"]);
                assert_eq!(sweep(&f.dir, &f.home, &f.config, &[]), [LOG_CLEANED]);
                assert!(!path.exists());
            }
        }
    }

    #[test]
    fn sweep_checks_later_changes_and_reads_the_switch_again() {
        if !have_git() {
            return;
        }
        for (tag, allow) in [("later", false), ("allowed", true)] {
            let f = fixture(tag);
            let a = prepare(&f.dir, &f.home, &f.config, &request(A)).unwrap();
            let path = Path::new(s(&a.entry, "path"));
            let cfg = f.dir.join("config.json");
            fs::write(&cfg, "{}").unwrap();
            fs::write(path.join("package.json"), r#"{"scripts":{"test":"a"}}"#).unwrap();
            if allow {
                fs::write(&cfg, r#"{"merge_config_changes":true}"#).unwrap();
                assert_eq!(finish(&f.dir, &f.config, A, &done("answer"), "A").1, Some(LOG_MERGED));
                fs::write(&cfg, r#"{"merge_config_changes":false}"#).unwrap();
            } else {
                sh(path, &["add", "package.json"]);
                sh(path, &["commit", "-qm", "scripts"]);
                assert_eq!(finish(&f.dir, &f.config, A, &done("answer"), "A").1, Some(LOG_HELD));
                assert!(!f.main.join("package.json").exists());
                continue;
            }
            sh(&f.main, &["config", "core.hooksPath", "./tools/checks"]);
            fs::create_dir_all(path.join("tools/checks")).unwrap();
            fs::write(path.join("tools/checks/pre-commit"), "test").unwrap();
            assert_eq!(sweep(&f.dir, &f.home, &f.config, &[]), [LOG_HELD]);
            assert!(sweep(&f.dir, &f.home, &f.config, &[]).is_empty());
            assert_eq!(s(&read_all(&f.dir)[0], "state"), "keep");
            assert!(!f.main.join("tools/checks/pre-commit").exists());
            assert_eq!(sh(path, &["show", "HEAD:tools/checks/pre-commit"]), "test");
        }
    }

    #[test]
    fn main_only_settings_do_not_block_the_request() {
        if !have_git() {
            return;
        }
        let f = fixture("main-only");
        let a = prepare(&f.dir, &f.home, &f.config, &request(A)).unwrap();
        let path = Path::new(s(&a.entry, "path"));
        fs::write(f.main.join(".claude/settings.json"), "{}").unwrap();
        sh(&f.main, &["add", ".claude/settings.json"]);
        sh(&f.main, &["commit", "-qm", "local settings"]);
        fs::write(path.join("package.json"), r#"{"name":"app"}"#).unwrap();
        assert_eq!(finish(&f.dir, &f.config, A, &done("answer"), "A").1, Some(LOG_MERGED));
        assert!(f.main.join("package.json").exists());
        assert!(f.main.join(".claude/settings.json").exists());
    }

    #[test]
    fn a_junction_reads_through_and_removing_it_keeps_the_target() {
        let t = Temp::new("junction");
        let (target, link) = (t.0.join("本体のデータ"), t.0.join("リンク"));
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("a.csv"), "x").unwrap();
        winapi::junction(&link, &target).unwrap();
        assert_eq!(fs::read_to_string(link.join("a.csv")).unwrap(), "x");
        fs::write(link.join("b.csv"), "y").unwrap();
        assert_eq!(fs::read_to_string(target.join("b.csv")).unwrap(), "y");
        assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert!(has_links(&t.0));
        winapi::remove_link(&link).unwrap();
        assert!(!link.exists() && target.join("a.csv").is_file() && target.join("b.csv").is_file());
        assert!(!has_links(&t.0));
        // Not a link: left alone.
        assert!(winapi::remove_link(&target).is_err() && target.is_dir());
        assert!(winapi::junction(&t.0.join("x"), &t.0.join("no-such-folder")).is_err());
    }

    #[test]
    fn a_locked_worktree_is_not_removed_by_git_even_with_force() {
        if !have_git() {
            return;
        }
        let f = fixture("lock");
        let ready = prepare(&f.dir, &f.home, &f.config, &request(A)).expect("worktree");
        let path = s(&ready.entry, "path").to_owned();
        for args in [vec!["worktree", "remove", &path], vec!["worktree", "remove", "--force", &path]] {
            assert!(!git(&f.config, &f.main, &args).unwrap().ok);
        }
        assert!(f.main.join("データ/月次/通帳.csv").is_file(), "the data behind the junction is still there");
        assert!(Path::new(&path).join("README.md").is_file());
    }

    /// The trial of the goal: two requests of the same repository side by side, each in its own worktree, both see
    /// the data git does not hold, both are merged back (one over a file the working folder changed but did not
    /// commit), and cleaning up keeps every piece of that data.
    #[test]
    fn two_requests_of_one_repository_run_side_by_side_and_merge_back() {
        if !have_git() {
            return;
        }
        let f = fixture("pair");
        let a = prepare(&f.dir, &f.home, &f.config, &request(A)).expect("worktree for A");
        let b = prepare(&f.dir, &f.home, &f.config, &request(B)).expect("worktree for B");
        assert!(a.fresh && b.fresh);
        let (pa, pb) = (PathBuf::from(s(&a.entry, "path")), PathBuf::from(s(&b.entry, "path")));
        assert_ne!(pa, pb);
        assert!(same_path(&pa, f.main.join(".claude/worktrees/xb-aaaaaaaa")));
        assert_eq!(s(&a.entry, "branch"), "xb/aaaaaaaa");
        // .claude/worktrees was not left out: prepare put it in .git/info/exclude.
        assert!(fs::read_to_string(f.main.join(".git/info/exclude")).unwrap().contains("/.claude/worktrees/"));
        assert_eq!(sh(&f.main, &["status", "--porcelain"]), "");
        // Both see the data git does not hold, live.
        for p in [&pa, &pb] {
            assert_eq!(fs::read_to_string(p.join("データ/月次/通帳.csv")).unwrap(), "日付,金額\n12/18,1000\n");
            assert_eq!(fs::read_to_string(p.join(".dev.vars")).unwrap(), "TOKEN=only-for-test\n");
            assert!(p.join("nested/bot.js").is_file() && p.join("nested/.git").is_dir());
        }
        let note = prompt_note(&a.entry);
        assert!(note.contains(&pa.to_string_lossy().into_owned()) && note.contains("xb/aaaaaaaa") && note.contains("3 か所"));
        // They work at the same time: A writes a new file, a line of the shared file and new data; B other lines.
        fs::write(pa.join("a.txt"), "from A\n").unwrap();
        fs::write(pa.join("データ/月次/A の集計.csv"), "A\n").unwrap();
        fs::write(pb.join("b.txt"), "from B\n").unwrap();
        let edit = |p: &Path, line: usize, to: &str| {
            let text: Vec<String> = fs::read_to_string(p.join("shared.md")).unwrap().lines().map(String::from).collect();
            let text: Vec<String> = text.into_iter().enumerate().map(|(i, l)| if i + 1 == line { to.into() } else { l }).collect();
            fs::write(p.join("shared.md"), text.join("\n") + "\n").unwrap();
        };
        edit(&pa, 2, "line 2 by A");
        edit(&pb, 9, "line 9 by B");
        // Meanwhile the working folder changes line 5 and does not commit it (another conversation).
        edit(&f.main, 5, "line 5 in the working folder");
        assert_eq!(fs::read_to_string(f.main.join("データ/月次/A の集計.csv")).unwrap(), "A\n");

        let (ra, log) = finish(&f.dir, &f.config, A, &done("A の結果"), "試し A");
        assert_eq!(log, Some(LOG_MERGED), "{}", ra["result"]);
        let text = ra["result"].as_str().unwrap();
        assert!(text.starts_with("A の結果") && text.contains("【取り込み】") && text.contains("2 個のファイル"), "{text}");
        let (rb, log) = finish(&f.dir, &f.config, B, &done("B の結果"), "試し B");
        assert_eq!(log, Some(LOG_MERGED), "{}", rb["result"]);
        let shared = fs::read_to_string(f.main.join("shared.md")).unwrap();
        assert!(shared.contains("line 2 by A") && shared.contains("line 9 by B") && shared.contains("line 5 in the working folder"));
        assert!(f.main.join("a.txt").is_file() && f.main.join("b.txt").is_file());
        assert_eq!(sh(&f.main, &["status", "--porcelain"]), "", "nothing half merged or left uncommitted");
        assert!(sh(&f.main, &["log", "--format=%s"]).contains("を取り込む前に、本体のまだ記録していない変更を記録"));

        // Nothing runs there any more: both are cleaned up, and every piece of data is still in the working folder.
        let logs = sweep(&f.dir, &f.home, &f.config, &[]);
        assert_eq!(logs, [LOG_CLEANED, LOG_CLEANED]);
        assert!(!pa.exists() && !pb.exists());
        assert_eq!(sh(&f.main, &["branch", "--list", "xb/*"]), "");
        assert_eq!(fs::read_to_string(f.main.join("データ/月次/通帳.csv")).unwrap(), "日付,金額\n12/18,1000\n");
        assert_eq!(fs::read_to_string(f.main.join("データ/月次/A の集計.csv")).unwrap(), "A\n");
        assert_eq!(fs::read_to_string(f.main.join(".dev.vars")).unwrap(), "TOKEN=only-for-test\n");
        assert!(f.main.join("nested/bot.js").is_file() && f.main.join("nested/.git").is_dir());
        assert!(read_all(&f.dir).is_empty());
    }

    #[test]
    fn a_conflict_is_aborted_and_kept_until_the_coordinator_merges_it() {
        if !have_git() {
            return;
        }
        let f = fixture("conflict");
        let a = prepare(&f.dir, &f.home, &f.config, &request(A)).unwrap();
        let b = prepare(&f.dir, &f.home, &f.config, &request(B)).unwrap();
        fs::write(PathBuf::from(s(&a.entry, "path")).join("README.md"), "by A\n").unwrap();
        fs::write(PathBuf::from(s(&b.entry, "path")).join("README.md"), "by B\n").unwrap();
        assert_eq!(finish(&f.dir, &f.config, A, &done("A"), "A").1, Some(LOG_MERGED));
        let (rb, log) = finish(&f.dir, &f.config, B, &done("B の結果"), "B");
        assert_eq!(log, Some(LOG_CONFLICT));
        let text = rb["result"].as_str().unwrap();
        assert!(text.starts_with("【取り込みでぶつかりました】") && text.contains("README.md") && text.contains("git merge xb/bbbbbbbb"), "{text}");
        assert!(text.ends_with("B の結果"));
        // The working folder is as A left it, with no merge half done.
        assert_eq!(fs::read_to_string(f.main.join("README.md")).unwrap(), "by A\n");
        assert!(git(&f.config, &f.main, &["rev-parse", "-q", "--verify", "MERGE_HEAD"]).map(|o| !o.ok).unwrap());
        // Kept (A is cleaned up) until the coordinator merges B; then cleaned up too.
        assert_eq!(sweep(&f.dir, &f.home, &f.config, &[]), [LOG_CLEANED]);
        let pb = PathBuf::from(s(&b.entry, "path"));
        assert!(pb.join("README.md").is_file() && pb.join("データ").is_dir());
        assert_eq!(sweep(&f.dir, &f.home, &f.config, &[]), Vec::<&str>::new());
        sh(&f.main, &["merge", "-q", "-X", "ours", "xb/bbbbbbbb", "-m", "まとめ役がつなぎ直す"]);
        assert_eq!(sweep(&f.dir, &f.home, &f.config, &[]), [LOG_CLEANED]);
        assert!(!pb.exists() && f.main.join("データ/月次/通帳.csv").is_file());
    }

    #[test]
    fn nothing_is_removed_under_a_conversation_or_over_work_git_does_not_hold() {
        if !have_git() {
            return;
        }
        let f = fixture("inuse");
        let a = prepare(&f.dir, &f.home, &f.config, &request(A)).unwrap();
        let b = prepare(&f.dir, &f.home, &f.config, &request(B)).unwrap();
        let (pa, pb) = (PathBuf::from(s(&a.entry, "path")), PathBuf::from(s(&b.entry, "path")));
        finish(&f.dir, &f.config, A, &done("A"), "A");
        finish(&f.dir, &f.config, B, &done("B"), "B");
        // A conversation still open in A (this test process stands in for it); B made a file git leaves out.
        let pid = std::process::id();
        fs::write(f.home.join(format!("sessions/{pid}.json")),
            json!({"pid": pid, "sessionId": "dddddddd-4444-4444-8444-dddddddddddd", "cwd": pa.join("sub"), "status": "idle", "entrypoint": "cli"}).to_string()).unwrap();
        fs::create_dir_all(pb.join("node_modules/x")).unwrap();
        fs::write(pb.join("node_modules/x/i.js"), "").unwrap();
        fs::write(pb.join("run.log"), "made by the run").unwrap();
        assert_eq!(sweep(&f.dir, &f.home, &f.config, &[]), [LOG_LEFT]);
        assert!(pa.join("データ").is_dir(), "A is in use: untouched, links and all");
        assert!(pb.join("run.log").is_file(), "B keeps the file only it has");
        assert!(!pb.join("データ").exists(), "B's links are gone (so it can be deleted by hand safely)");
        assert!(f.main.join("データ/月次/通帳.csv").is_file());
        // Left alone from now on.
        assert_eq!(sweep(&f.dir, &f.home, &f.config, &[]), Vec::<&str>::new());
        fs::remove_file(f.home.join(format!("sessions/{pid}.json"))).unwrap();
        assert_eq!(sweep(&f.dir, &f.home, &f.config, &[]), [LOG_CLEANED]);
        assert!(!pa.exists());
        // A run still watched is never touched.
        let c = prepare(&f.dir, &f.home, &f.config, &request("cccccccc-3333-4333-8333-cccccccccccc")).unwrap();
        abandon(&f.dir, "cccccccc-3333-4333-8333-cccccccccccc");
        assert_eq!(sweep(&f.dir, &f.home, &f.config, &["cccccccc-3333-4333-8333-cccccccccccc".into()]), Vec::<&str>::new());
        assert!(Path::new(s(&c.entry, "path")).is_dir());
    }

    #[test]
    fn waiting_keeps_the_worktree_for_the_reply_and_failed_work_is_kept() {
        if !have_git() {
            return;
        }
        let f = fixture("reply");
        let a = prepare(&f.dir, &f.home, &f.config, &request(A)).unwrap();
        let pa = PathBuf::from(s(&a.entry, "path"));
        fs::write(pa.join("half.txt"), "half\n").unwrap();
        let waiting = payload("waiting", "どちらにしますか？\n\n【返事待ち】", "eeeeeeee-5555-4555-8555-eeeeeeeeeeee", None);
        let (r, log) = finish(&f.dir, &f.config, A, &waiting, "A");
        assert_eq!((r, log), (waiting.clone(), None), "the marker stays the last line");
        assert_eq!(sweep(&f.dir, &f.home, &f.config, &[]), Vec::<&str>::new());
        // The reply resumes the conversation in the same worktree (its transcript says it started there).
        let session = "eeeeeeee-5555-4555-8555-eeeeeeeeeeee";
        fs::create_dir_all(f.home.join("projects/x")).unwrap();
        fs::write(f.home.join(format!("projects/x/{session}.jsonl")), format!("{}\n", json!({"type": "user", "cwd": pa}))).unwrap();
        let mut reply = request(A);
        put(&mut reply, "claude_session_id", session);
        let again = prepare(&f.dir, &f.home, &f.config, &reply).unwrap();
        assert!(!again.fresh && same_path(s(&again.entry, "path"), &pa) && pa.join("half.txt").is_file());
        // It fails with work in it: the work stays on the branch and the result says where.
        let (r, log) = finish(&f.dir, &f.config, A, &failed(session, "Claude reported an execution error."), "A");
        assert_eq!(log, Some(LOG_KEPT));
        assert!(r["result"].as_str().unwrap().contains("xb/aaaaaaaa") && r["status"] == "failed");
        assert!(!f.main.join("half.txt").exists());
        assert_eq!(sweep(&f.dir, &f.home, &f.config, &[]), Vec::<&str>::new());
        // A failure without work is simply cleaned up.
        let b = prepare(&f.dir, &f.home, &f.config, &request(B)).unwrap();
        assert_eq!(finish(&f.dir, &f.config, B, &failed("", "x"), "B").1, None);
        assert_eq!(sweep(&f.dir, &f.home, &f.config, &[]), [LOG_CLEANED]);
        assert!(!Path::new(s(&b.entry, "path")).exists());
    }

    #[test]
    fn older_conversations_and_folders_without_git_stay_in_the_working_folder() {
        if !have_git() {
            return;
        }
        let f = fixture("legacy");
        // A reply to a conversation that started in the working folder (before worktrees): runs there.
        let session = "ffffffff-6666-4666-8666-ffffffffffff";
        fs::write(f.home.join(format!("projects/{session}.jsonl")), "").unwrap();
        fs::create_dir_all(f.home.join("projects/main")).unwrap();
        fs::write(f.home.join(format!("projects/main/{session}.jsonl")), format!("{}\n", json!({"cwd": f.main}))).unwrap();
        let mut reply = request(A);
        put(&mut reply, "claude_session_id", session);
        assert!(prepare(&f.dir, &f.home, &f.config, &reply).is_none());
        // A reply whose conversation is not on this PC: the working folder too.
        put(&mut reply, "claude_session_id", "99999999-6666-4666-8666-ffffffffffff");
        assert!(prepare(&f.dir, &f.home, &f.config, &reply).is_none());
        // Switched off.
        let mut off = f.config.clone();
        put(&mut off, "worktrees", false);
        assert!(prepare(&f.dir, &f.home, &off, &request(A)).is_none());
        // Not a git repository, or a folder inside one (not its top).
        let plain = f.main.parent().unwrap().join("plain");
        fs::create_dir_all(&plain).unwrap();
        let mut other = f.config.clone();
        put(&mut other, "working_directory", plain.to_string_lossy().into_owned());
        assert!(prepare(&f.dir, &f.home, &other, &request(A)).is_none());
        put(&mut other, "working_directory", f.main.join("days").to_string_lossy().into_owned());
        assert!(prepare(&f.dir, &f.home, &other, &request(A)).is_none());
        assert!(read_all(&f.dir).is_empty() && !f.main.join(".claude").exists());
    }

    /// macOS: temp folders are under `/var`, a link to `/private/var`, and git and Claude Code name the real
    /// folder. The 0.3.0 Mac build failed here (prepare said "not the top of a repository"). A junction does the
    /// same on Windows (git names the real folder there too).
    #[test]
    fn a_working_folder_reached_through_a_link_still_gets_worktrees() {
        if !have_git() {
            return;
        }
        let f = fixture("linked");
        let link = f.main.parent().unwrap().join("リンク越しの作業場");
        winapi::junction(&link, &f.main).unwrap();
        let mut config = f.config.clone();
        put(&mut config, "working_directory", link.to_string_lossy().into_owned());
        let a = prepare(&f.dir, &f.home, &config, &request(A)).expect("a worktree through the link");
        let pa = PathBuf::from(s(&a.entry, "path"));
        assert!(pa.join("README.md").is_file() && pa.join("データ/月次/通帳.csv").is_file());
        finish(&f.dir, &config, A, &done("A"), "A");
        // A conversation open in it, recorded by its real folder: still counts as inside, so it is not removed.
        let real = f.main.join(".claude").join("worktrees").join("xb-aaaaaaaa");
        assert!(inside(&real.join("sub").to_string_lossy(), &pa));
        let pid = std::process::id();
        let session = f.home.join(format!("sessions/{pid}.json"));
        fs::write(&session, json!({"pid": pid, "sessionId": "dddddddd-4444-4444-8444-dddddddddddd", "cwd": real, "status": "idle", "entrypoint": "cli"}).to_string()).unwrap();
        assert_eq!(sweep(&f.dir, &f.home, &config, &[]), Vec::<&str>::new());
        assert!(pa.join("データ").is_dir());
        fs::remove_file(&session).unwrap();
        assert_eq!(sweep(&f.dir, &f.home, &config, &[]), [LOG_CLEANED]);
        assert!(!pa.exists() && f.main.join("データ/月次/通帳.csv").is_file());
        winapi::remove_link(&link).unwrap();
        assert!(f.main.join("README.md").is_file());
    }

    /// macOS links a folder by a symbolic link (`winapi::junction` there), and git answers `name/` beyond a symbolic
    /// link with an error (128), so the 0.3.1 Mac build could not commit any run (the test step failed). Windows makes
    /// the same with a folder symbolic link (needs Developer Mode or an administrator; skipped when it cannot be made).
    #[cfg(windows)]
    #[test]
    fn a_folder_linked_by_a_symbolic_link_is_committed_around_and_merged() {
        if !have_git() {
            return;
        }
        let f = fixture("symlink");
        let a = prepare(&f.dir, &f.home, &f.config, &request(A)).expect("worktree");
        let pa = PathBuf::from(s(&a.entry, "path"));
        let link = pa.join("データ");
        winapi::remove_link(&link).unwrap();
        if std::os::windows::fs::symlink_dir(f.main.join("データ"), &link).is_err() {
            return;
        }
        fs::write(pa.join("a.txt"), "from A\n").unwrap();
        fs::write(pa.join("データ/月次/A の集計.csv"), "A\n").unwrap();
        let (ra, log) = finish(&f.dir, &f.config, A, &done("A の結果"), "試し A");
        assert_eq!(log, Some(LOG_MERGED), "{}", ra["result"]);
        assert!(f.main.join("a.txt").is_file());
        assert_eq!(fs::read_to_string(f.main.join("データ/月次/A の集計.csv")).unwrap(), "A\n");
        // The link itself is never recorded, in the branch or in the working folder.
        assert_eq!(sh(&f.main, &["ls-tree", "-r", "--name-only", "xb/aaaaaaaa", "--", "データ"]), "");
        assert_eq!(sh(&f.main, &["ls-files", "--", "データ"]), "");
        assert_eq!(sh(&f.main, &["status", "--porcelain"]), "");
    }

    #[test]
    fn cwd_of_a_run_and_same_path() {
        let config = record(json!({"working_directory": "D:\\作業場"})).unwrap();
        assert_eq!(cwd_of(&record(json!({})).unwrap(), &config), "D:\\作業場");
        assert_eq!(cwd_of(&record(json!({"cwd": "D:\\作業場\\.claude\\worktrees\\xb-1"})).unwrap(), &config), "D:\\作業場\\.claude\\worktrees\\xb-1");
        assert!(same_path("D:/作業場/", "d:\\作業場") == cfg!(windows));
        assert!(inside("D:\\作業場\\.claude\\worktrees\\xb-1\\sub", Path::new("D:\\作業場\\.claude\\worktrees\\xb-1")) == cfg!(windows));
        assert!(!inside("D:\\作業場", Path::new("D:\\作業場\\.claude\\worktrees\\xb-1")));
    }
}
