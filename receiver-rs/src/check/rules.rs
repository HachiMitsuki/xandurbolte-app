//! Which check commands may run, and how their words reach the shell.
//!
//! Two forms:
//! - `allowed`: the free form (a checking tool first, no shell operators). For a signed request, whose command the
//!   owner read before signing, and for a PC whose owner chose it (`--check-mode free`). The same rules as
//!   `checkCommandProblem` in src/shared/claude-requests.ts; the server uses them for every request.
//! - `simple`: what a request without a signature may run. Known checks with known options, inside the working
//!   folder. A list of what is allowed, not of what is refused: `git -c diff.external=x diff`, `npm init x test`,
//!   `cargo --config x test`, `node --test --import=data:x` and `pytest --basetemp=x` all passed the refused words.
//!
//! The examples for both, and for the server, are in tests/fixtures/check-commands.json.
use crate::util::invisible;

/// Splits a command into words. Quotes group and are removed; a backslash is an ordinary character (Windows paths).
/// None: a quote is left open. What was checked is what runs: `line` and `sh_line` pass on exactly these words.
pub fn words(text: &str) -> Option<Vec<String>> {
    let (mut out, mut word, mut inside, mut quote) = (Vec::new(), String::new(), false, None);
    for c in text.chars() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => word.push(c),
            None if c == '\'' || c == '"' => {
                quote = Some(c);
                inside = true;
            }
            None if c.is_whitespace() => {
                if inside {
                    out.push(std::mem::take(&mut word));
                    inside = false;
                }
            }
            None => {
                word.push(c);
                inside = true;
            }
        }
    }
    if inside {
        out.push(word);
    }
    quote.is_none().then_some(out)
}
/// True when the command follows the rules of the free form (one line, at most 500 characters, no shell operators,
/// an allowed first word and, for npm, cargo and git, an allowed subcommand).
pub fn allowed(command: &str) -> bool {
    let text = command.trim();
    // Counted like the server does (an emoji is 2).
    let length = text.encode_utf16().count();
    if !(1..=500).contains(&length) {
        return false;
    }
    // `invisible` also refuses U+0085, U+2028 / U+2029 and the direction marks (2026-12-19): the command is shown in
    // the head of the prompt, where such a character could fake a line.
    if text.chars().any(|c| matches!(c, ';' | '|' | '&' | '`' | '$' | '(' | ')' | '<' | '>') || invisible(c)) {
        return false;
    }
    let Some(words) = words(text) else { return false };
    let words: Vec<String> = words.iter().map(|w| w.to_ascii_lowercase()).collect();
    let Some((first, rest)) = words.split_first() else { return false };
    let has = |names: &[&str]| rest.iter().any(|w| names.contains(&w.as_str()));
    match first.as_str() {
        "test-path" | "pytest" => true,
        "node" => {
            let code = ["-e", "--eval", "-p", "--print", "-r", "--require", "--import", "-i", "--interactive"];
            let refused = |w: &String| code.contains(&w.as_str());
            match rest.first().map(String::as_str) {
                // `--import=x` is the same option as `--import x`.
                Some("--test") => !rest.iter().any(|w| code.contains(&w.split('=').next().unwrap_or_default())),
                Some(w) => script_file(w, &[".js", ".mjs", ".cjs"]) && !rest.iter().any(refused),
                None => false,
            }
        }
        "python" | "py" => {
            if has(&["-c"]) {
                return false;
            }
            match rest.iter().position(|w| w == "-m") {
                Some(i) => rest.get(i + 1).is_some_and(|m| m == "pytest" || m == "unittest"),
                None => rest.first().is_some_and(|w| script_file(w, &[".py"])),
            }
        }
        "npm" => {
            !has(&[
                "install", "i", "add", "ci", "uninstall", "remove", "rm", "un", "update", "up", "publish", "unpublish", "exec",
                "x", "link", "login", "logout", "adduser", "token", "config", "set", "pkg", "deprecate", "owner", "access",
            ]) && has(&["test", "t", "run", "run-script"])
        }
        "cargo" => {
            !has(&["install", "uninstall", "publish", "login", "logout", "owner", "yank", "add", "remove", "run", "update"])
                && has(&["test", "check", "build", "clippy", "fmt"])
        }
        "git" => {
            let mut rest = rest.iter().map(String::as_str);
            loop {
                match rest.next() {
                    Some("-c") => _ = rest.next(),
                    Some(w) if w.starts_with('-') => {}
                    sub => break sub.is_some_and(|s| matches!(s, "diff" | "status" | "log" | "show")),
                }
            }
        }
        _ => false,
    }
}
fn script_file(word: &str, endings: &[&str]) -> bool {
    endings.iter().any(|e| word.ends_with(e))
}

/// True when the command may run without a signature (see the top of this file).
pub fn simple(command: &str) -> bool {
    let Some(words) = words(command.trim()).filter(|_| allowed(command)) else { return false };
    let first = words[0].to_ascii_lowercase();
    // `%` and `^` mean something to a .cmd file (npm.cmd). git is a program and uses them (--format=%h, HEAD^).
    // Braces and brackets are patterns that npm's test tools and `node --test` fill in: `{..,x}/other` leaves the
    // folder. pytest has brackets in its names (test_a[1]) and reads no patterns; git has HEAD@{1}.
    // Windows PowerShell 5.1 loses the end of a word with a space that ends with `\`, and the next word would become
    // options (not of Test-Path, which is no other program).
    let strange = |w: &str| {
        w.contains(['"', '\'', '!', '?'])
            || (first != "test-path" && w.ends_with('\\') && w.contains(char::is_whitespace))
            || (first != "git" && w.contains(['%', '^', '{', '}']))
            || (matches!(first.as_str(), "npm" | "node") && w.contains(['[', ']']))
    };
    if words.iter().any(|w| !inside(w) || strange(w)) {
        return false;
    }
    let rest: Vec<&str> = words[1..].iter().map(String::as_str).collect();
    let rest = rest.as_slice();
    match first.as_str() {
        "npm" => npm(rest),
        "node" => node(rest),
        "cargo" => cargo(rest),
        "pytest" => pytest(rest),
        "python" | "py" => python(rest),
        "git" => git(rest),
        "test-path" => test_path(rest),
        _ => false,
    }
}
/// True for a command that starts nothing the working folder names. Not git: the settings in .git can name programs
/// (core.fsmonitor), and whether the sandbox of Codex keeps .git read-only depends on its version and on the folder.
pub fn only_looks(command: &str) -> bool {
    words(command).is_some_and(|words| words.first().is_some_and(|w| w.eq_ignore_ascii_case("test-path")))
}
/// True when nothing in the word points outside the working folder: no drive, no path from the root, no other PC
/// (`\\server` also hands the sign-in of this PC to that server), no `..`, no address and no code in a `data:` one.
fn inside(word: &str) -> bool {
    if word.is_empty() {
        return false;
    }
    let drive = |part: &str| {
        let b = part.as_bytes();
        b.len() > 1 && b[0].is_ascii_alphabetic() && b[1] == b':' && b.get(2) != Some(&b':')
    };
    let data = |part: &str| part.get(..5).is_some_and(|p| p.eq_ignore_ascii_case("data:"));
    if word.split('=').any(|part| drive(part) || data(part)) {
        return false;
    }
    // npm drops the spaces around a value before it reads it as a folder.
    word.split(['=', ',', '@', ':']).map(str::trim).all(|part| {
        // Windows drops spaces and dots at the end of a name, so `.. ` and `...` are looked at as well. A `.` in the
        // middle can be half of `\.\.`, which a pattern on macOS reads as `..`.
        let up = |(i, p): (usize, &str)| p.starts_with('.') && p.chars().all(|c| c == '.' || c == ' ') && (p.len() > 1 || i > 0);
        !part.starts_with(['/', '\\', '~']) && !part.split(['/', '\\']).enumerate().any(up)
    })
}
/// Reads the options. `flags` stand alone and match as a whole; `values` take a value (after `=`, or the next word).
/// Returns the other words, or None for an option that is not listed (or a value that is missing).
fn plain<'a>(words: &[&'a str], flags: &[&str], values: &[&str]) -> Option<Vec<&'a str>> {
    let mut out = vec![];
    let mut words = words.iter().copied();
    while let Some(word) = words.next() {
        if !word.starts_with('-') {
            out.push(word);
        } else if !flags.contains(&word) {
            let (name, value) = word.split_once('=').map_or((word, None), |(n, v)| (n, Some(v)));
            if !values.contains(&name) {
                return None;
            }
            value.or_else(|| words.next()).filter(|v| !v.is_empty() && !v.starts_with('-'))?;
        }
    }
    Some(out)
}
/// True when every value given to the option `name` (after `=`, or the next word) passes.
fn values_of(words: &[&str], name: &str, ok: impl Fn(&str) -> bool) -> bool {
    words.iter().enumerate().all(|(i, w)| match w.strip_prefix(name) {
        Some("") => words.get(i + 1).is_some_and(|v| ok(v)),
        Some(rest) => rest.strip_prefix('=').is_none_or(&ok),
        None => true,
    })
}
/// The words before and after the first `--`.
fn split<'a, 'b>(words: &'b [&'a str]) -> (&'b [&'a str], &'b [&'a str]) {
    match words.iter().position(|w| *w == "--") {
        Some(i) => (&words[..i], &words[i + 1..]),
        None => (words, &[]),
    }
}
/// The name of a script (npm) or of a file (node, python) says that it checks something, and not that it sends,
/// deletes or installs. It says nothing about what is inside: see "残る穴" in receiver-rs/README.md.
fn named(name: &str) -> bool {
    let name = name.to_lowercase();
    let checks = [
        "test", "check", "verif", "valid", "lint", "spec", "type", "tsc", "build", "format", "fmt", "cover", "e2e", "unit",
        "audit", "テスト", "確", "検", "チェック",
    ];
    let acts = [
        "deploy", "publish", "release", "upload", "migrat", "remote", "delete", "remove", "install", "reset", "clean", "prod",
        "push", "send", "drop", "purge", "destroy", "rollback", "本番", "公開", "送信", "削除",
    ];
    checks.iter().any(|w| name.contains(w)) && !acts.iter().any(|w| name.contains(w))
}
/// A file of the project itself, not one that came with a package (npm's own npm-cli.js would install things) nor one
/// in a hidden folder (.yarn/releases/yarn.cjs, .venv).
fn own_file(path: &str, endings: &[&str]) -> bool {
    let lower = path.to_ascii_lowercase();
    !path.starts_with('-')
        && script_file(&lower, endings)
        && named(path)
        && !lower.split(['/', '\\']).any(|p| {
            (p.starts_with('.') && p != ".")
                || matches!(p.trim_end_matches([' ', '.']), "node_modules" | "site-packages" | "dist-packages" | "venv" | "env")
        })
}
fn npm(words: &[&str]) -> bool {
    let (own, passed) = split(words);
    let flags = ["-s", "--silent", "--if-present", "--offline", "--workspaces", "--include-workspace-root", "--ignore-scripts"];
    let names = plain(own, &flags, &["--prefix", "--workspace", "-w"]);
    // What follows `--` goes to the test tool of the project: which tests, and how to show them.
    let shown = [
        "--run", "--silent", "--verbose", "--coverage", "--no-coverage", "--bail", "--ci", "--runInBand", "--passWithNoTests",
        "--watch=false", "--no-watch", "--no-color",
    ];
    let filters = ["-t", "--testNamePattern", "--testPathPattern", "--reporter", "--bail", "--maxWorkers", "--project", "--testTimeout"];
    let script = match names.as_deref() {
        Some(["test" | "t" | "tst", ..]) => true,
        Some(["run" | "run-script", name, ..]) => named(name),
        _ => false,
    };
    // Another name would be a file or a package for the test tool to load.
    let reporters = ["default", "basic", "verbose", "dot", "json", "junit", "tap", "tap-flat", "spec", "list", "min", "line"];
    script && plain(passed, &shown, &filters).is_some() && values_of(passed, "--reporter", |v| reporters.contains(&v))
}
fn node(words: &[&str]) -> bool {
    match words {
        ["--test", rest @ ..] => {
            // Only the reporters of node itself: another name would load that file or package.
            let flags = [
                "--test-only", "--experimental-strip-types", "--experimental-test-coverage", "--enable-source-maps", "--no-warnings",
                "--test-reporter=spec", "--test-reporter=tap", "--test-reporter=dot",
            ];
            let values = ["--test-name-pattern", "--test-skip-pattern", "--test-concurrency", "--test-timeout", "--test-shard"];
            plain(rest, &flags, &values).is_some()
        }
        [file, ..] => own_file(file, &[".js", ".mjs", ".cjs"]),
        [] => false,
    }
}
fn python(words: &[&str]) -> bool {
    // `py -3.12`: which Python. The others change nothing but the output and what is read at the start.
    let version = |w: &str| w.strip_prefix("-3").is_some_and(|v| v.chars().all(|c| c == '.' || c.is_ascii_digit()));
    let start = words.iter().position(|w| !(version(w) || matches!(*w, "-u" | "-B" | "-E" | "-s"))).unwrap_or(words.len());
    match &words[start..] {
        ["-m", "pytest", rest @ ..] => pytest(rest),
        ["-m", "unittest", rest @ ..] => {
            let flags = ["-v", "-q", "-f", "-b", "-c", "--verbose", "--quiet", "--failfast", "--buffer", "--catch", "--locals"];
            let values = ["-s", "-t", "-p", "-k", "--start-directory", "--top-level-directory", "--pattern", "--durations"];
            let Some(names) = plain(rest, &flags, &values) else { return false };
            // unittest imports a name it does not find in the folder and calls what it names: `install x pip.main`
            // runs pip. So: files, or `discover` (which counts only as the first word) in a folder that is written
            // like one. `test...` is let through because `-s tests` is how everybody writes it.
            let file = |v: &str| {
                let v = v.to_ascii_lowercase();
                v.ends_with(".py") && (v.contains(['/', '\\']) || (v.starts_with("test") && v.matches('.').count() == 1))
            };
            let folder = |v: &str| v == "." || v.contains(['/', '\\']) || v.to_ascii_lowercase().starts_with("test");
            values_of(rest, "-s", folder)
                && values_of(rest, "--start-directory", folder)
                && match rest.first() {
                    Some(&"discover") => names.get(1).is_none_or(|v| folder(v)),
                    _ => names.iter().all(|w| file(w)),
                }
        }
        [file, ..] => own_file(file, &[".py"]),
        [] => false,
    }
}
/// Not `--basetemp` (it empties the folder), `--junitxml`, `--log-file`, `--debug` (they write over files),
/// `--pastebin` (it sends the result away), `-p`, `-c`, `-o` and `@file` (they bring more options or code).
fn pytest(words: &[&str]) -> bool {
    let short = |w: &str| {
        w.strip_prefix('-').is_some_and(|s| {
            let letters = s.strip_prefix('r').map_or(s, |r| if r.chars().all(|c| c.is_ascii_alphabetic()) { "q" } else { "" });
            !letters.is_empty() && letters.chars().all(|c| "qvxsl".contains(c))
        })
    };
    // argparse opens every word that starts with `@`, a value as well, and reads more options from that file.
    if words.iter().any(|w| w.starts_with('@')) {
        return false;
    }
    let words: Vec<&str> = words.iter().copied().filter(|w| !short(w)).collect();
    let flags = [
        "--quiet", "--verbose", "--exitfirst", "--lf", "--last-failed", "--ff", "--failed-first", "--co", "--collect-only",
        "--no-header", "--no-summary", "--disable-warnings", "--strict-markers", "--strict-config", "--showlocals",
        "--capture=no", "--color=no", "--cov", "--no-cov",
    ];
    let values = ["-k", "-m", "-n", "--maxfail", "--tb", "--durations", "--timeout", "--cov", "--cov-fail-under"];
    plain(&words, &flags, &values).is_some()
}
/// Not `--config` (it can name the program that runs the tests), `+toolchain` (it can download one), `--target-dir`,
/// `--fix`, a subcommand that is not cargo's own, nor `-C` after `--` of clippy (it can name the linker).
fn cargo(words: &[&str]) -> bool {
    let (own, passed) = split(words);
    let flags = [
        "-q", "--quiet", "-v", "-vv", "--verbose", "--offline", "--locked", "--frozen", "--release", "-r", "--all", "--workspace",
        "--lib", "--bins", "--tests", "--examples", "--benches", "--doc", "--all-targets", "--all-features",
        "--no-default-features", "--no-run", "--no-fail-fast", "--keep-going", "--no-deps", "--check",
    ];
    let values = [
        "--manifest-path", "--bin", "--test", "--example", "--bench", "--features", "-F", "--package", "-p", "--exclude",
        "--profile", "-j", "--jobs", "--message-format", "--color",
    ];
    let jobs = |w: &str| w.strip_prefix("-j").is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
    let own: Vec<&str> = own.iter().copied().filter(|w| !jobs(w)).collect();
    let Some(names) = plain(&own, &flags, &values) else { return false };
    match names.as_slice() {
        ["test", ..] => {
            let flags = ["--nocapture", "--no-capture", "--ignored", "--include-ignored", "--exact", "--list", "-q", "--quiet", "--show-output"];
            plain(passed, &flags, &["--test-threads", "--skip", "--color", "--format"]).is_some()
        }
        ["clippy"] => {
            // -D warnings, -Dwarnings, -W clippy::all. Only names: rustc reads more options from `@file`.
            let name = |w: &&str| w.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | ':'));
            passed.iter().all(name)
                && (plain(passed, &[], &["-D", "-W", "-A", "-F"]).is_some_and(|names| names.is_empty())
                    || passed.iter().all(|w| w.len() > 2 && matches!(w.get(..2), Some("-D" | "-W" | "-A" | "-F"))))
        }
        ["fmt"] => plain(passed, &["--check", "-l"], &[]).is_some_and(|names| names.is_empty()),
        ["check" | "build"] => passed.is_empty(),
        _ => false,
    }
}
/// Not `-c` and `--ext-diff` (they start another program), `--output` (it writes over a file), `--no-index` (it reads
/// any file) nor anything else that is not listed. Capital and small letters differ: `-C` is the folder.
fn git(words: &[&str]) -> bool {
    let words = words.strip_prefix(&["--no-pager"]).unwrap_or(words);
    let words = match words {
        ["-C", folder, rest @ ..] if !folder.starts_with('-') => rest,
        _ => words,
    };
    let [sub, rest @ ..] = words else { return false };
    if !matches!(*sub, "diff" | "status" | "log" | "show") {
        return false;
    }
    let (own, paths) = split(rest);
    let count = |w: &str| w.strip_prefix('-').is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
    let own: Vec<&str> = own.iter().copied().filter(|w| !count(w)).collect();
    let flags = [
        "--exit-code", "--quiet", "-q", "--check", "--stat", "--shortstat", "--numstat", "--summary", "--name-only", "--name-status",
        "--cached", "--staged", "--merge-base", "-w", "--ignore-all-space", "--ignore-space-change", "-b", "-p", "--patch",
        "--no-patch", "-s", "-sb", "--short", "--branch", "--porcelain", "--porcelain=v1", "--porcelain=v2", "--ignored", "-uno", "-unormal",
        "-uall", "--oneline", "--graph", "--decorate", "--no-decorate", "--all", "--merges", "--no-merges", "--first-parent",
        "--reverse", "--abbrev-commit", "--follow", "--no-color",
    ];
    let values = [
        "-n", "--max-count", "--unified", "--diff-filter", "--untracked-files", "--format", "--pretty", "--date", "--since",
        "--until", "--after", "--before", "--author", "--grep", "--color",
    ];
    plain(&own, &flags, &values).is_some() && !paths.iter().any(|p| p.starts_with('-'))
}
/// A name before `:` is another drive of PowerShell (`HKLM:`, `Env:`).
fn test_path(words: &[&str]) -> bool {
    let words: Vec<String> = words.iter().map(|w| if w.starts_with('-') { w.to_ascii_lowercase() } else { (*w).to_owned() }).collect();
    let words: Vec<&str> = words.iter().map(String::as_str).collect();
    let paths = words.iter().filter(|w| !w.starts_with('-')).count();
    paths > 0
        && !words.iter().any(|w| w.contains(':'))
        && plain(&words, &["-isvalid"], &["-path", "-literalpath", "-pathtype", "-include", "-exclude"]).is_some()
}

/// `-PathType:Leaf` of Test-Path as two words. Quoted as one, PowerShell would not see a parameter in it.
fn parameters(words: &[String]) -> Vec<String> {
    let name = |w: &str| w.strip_prefix('-').is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_alphabetic()));
    let mut out = vec![];
    for word in words {
        match word.split_once(':') {
            Some((n, value)) if name(n) && !value.is_empty() && words[0].eq_ignore_ascii_case("test-path") => {
                out.extend([n.to_owned(), value.to_owned()]);
            }
            _ => out.push(word.clone()),
        }
    }
    out
}
/// The command as PowerShell reads it: the first word is one of the known tools (written here, not copied), every
/// other word is a literal string, so nothing in it is an expression, a variable, a wildcard or a redirection.
/// PowerShell closes a string at the curly quotes too, so those are doubled like `'`.
#[cfg(windows)]
pub fn line(words: &[String]) -> String {
    let words = parameters(words);
    let first = words[0].to_ascii_lowercase();
    let mut out = first.clone();
    for word in &words[1..] {
        out.push(' ');
        // A cmdlet reads a quoted '-PathType' as a path, so its parameter names (letters only) stay bare.
        if first == "test-path" && word.strip_prefix('-').is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_alphabetic())) {
            out.push_str(word);
            continue;
        }
        out.push('\'');
        for c in word.chars() {
            out.push(c);
            if matches!(c, '\'' | '\u{2018}'..='\u{201b}') {
                out.push(c);
            }
        }
        out.push('\'');
    }
    out
}
/// The same for /bin/sh, where only `'` closes a string. sh has no Test-Path, so its question goes to `test`.
#[cfg(any(test, target_os = "macos"))]
pub fn sh_line(words: &[String]) -> String {
    let quote = |w: &str| format!("'{}'", w.replace('\'', "'\\''"));
    if !words[0].eq_ignore_ascii_case("test-path") {
        return words.iter().map(|w| quote(w)).collect::<Vec<_>>().join(" ");
    }
    let words = parameters(words);
    let (mut path, mut kind, mut rest) = (None, "-e", words[1..].iter());
    let mut known = true;
    while let Some(word) = rest.next() {
        let value = match word.to_ascii_lowercase().as_str() {
            "-path" | "-literalpath" => rest.next(),
            "-pathtype" => {
                kind = match rest.next().map(|v| v.to_ascii_lowercase()).as_deref() {
                    Some("any") => "-e",
                    Some("leaf") => "-f",
                    Some("container") => "-d",
                    _ => return NOT_KNOWN.to_owned(),
                };
                continue;
            }
            w if w.starts_with('-') => None,
            _ => Some(word),
        };
        known &= value.is_some() && path.is_none();
        path = value;
    }
    match path {
        Some(path) if known => {
            let path = quote(&path.replace('\\', "/"));
            format!("if test {kind} {path}; then echo 'Test-Path: True'; else echo 'Test-Path: False'; exit 1; fi")
        }
        _ => NOT_KNOWN.to_owned(),
    }
}
#[cfg(any(test, target_os = "macos"))]
const NOT_KNOWN: &str = "echo 'Mac の Test-Path は、場所 1 つと -PathType だけを使えます。'; exit 1";
