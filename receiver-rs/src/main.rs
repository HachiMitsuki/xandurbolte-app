// Built for Windows and macOS only (anything else does not compile on purpose).
#![cfg(any(windows, target_os = "macos"))]
mod check;
mod claude;
mod codex;
mod hello;
mod hook;
mod http;
mod inapp;
mod origin;
mod owner;
mod receiver;
mod remote;
mod runs;
mod safebox;
mod sessions;
mod guard;
mod settings;
mod setup;
mod signing;
#[cfg(all(test, windows))]
mod tests;
mod util;
mod vouch;
mod worktree;
// The OS layer keeps the name `winapi` on every OS so that the callers (receiver.rs, inapp.rs ...) stay unchanged;
// only the file behind the name differs (macos.rs has the same functions built on libc, ps, curl and launchd).
#[cfg(windows)]
mod winapi;
#[cfg(target_os = "macos")]
#[path = "macos.rs"]
mod winapi;

use std::{
    env,
    ffi::OsString,
    io::{self, Write},
    path::{Path, PathBuf},
    thread,
    time::Duration,
};
use util::*;

#[derive(Debug, PartialEq)]
enum Mode {
    Receiver,
    Signing(signing::Command),
    VouchHook,
    VouchOrigin,
    VouchWindow,
    Check,
    Remote(PathBuf),
    Box(PathBuf),
    Watch(u64),
    TakeJob(String),
    TakeReply(String),
    Ack(String, String),
    Setup(setup::SetupArgs),
    Status(bool),
    Owner(owner::Op, String),
    OriginHook(bool),
    Consent,
    Protect,
    Uninstall(setup::UninstallArgs),
    Settings(&'static str, bool),
}
struct Options {
    dir: PathBuf,
    once: bool,
    mode: Mode,
}
#[cfg(windows)]
fn default_dir() -> PathBuf {
    PathBuf::from(env::var_os("LOCALAPPDATA").unwrap_or_default()).join("xandurbolte-receiver")
}
#[cfg(target_os = "macos")]
fn default_dir() -> PathBuf {
    PathBuf::from(env::var_os("HOME").unwrap_or_default()).join("Library/Application Support/xandurbolte-receiver")
}
fn parse_args(args: Vec<OsString>, default: PathBuf) -> std::result::Result<Options, bool> {
    let app = args.iter().any(|a| {
        matches!(a.to_str(), Some("--watch-in-app" | "--take-job" | "--take-reply" | "--in-app-ack" | "--ack-result"))
    });
    let mut dir = default;
    let mut once = false;
    let mut modes = Vec::new();
    let mut ack = None;
    let mut seconds = 1740;
    let mut watch_seconds = false;
    let (mut server, mut code, mut pc_name, mut workdir, mut task_name) = (None, None, None, None, None);
    let (mut no_mcp, mut remove_config) = (false, false);
    let (mut require, mut login) = (false, false);
    let mut runner: Option<String> = None;
    let mut seen = std::collections::HashSet::new();
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        let name = arg.to_str().ok_or(app)?;
        if !seen.insert(name.to_owned()) {
            return Err(app);
        }
        let mut value = || args.next().filter(|s| !s.is_empty()).ok_or(app);
        match name {
            "--config-dir" => dir = PathBuf::from(value()?),
            "--once" => once = true,
            "--check" => modes.push(Mode::Check),
            "--signers" => modes.push(Mode::Signing(signing::Command::List)),
            "--vouch-hook" => modes.push(Mode::VouchHook),
            "--vouch-origin" => modes.push(Mode::VouchOrigin),
            "--vouch-window" => modes.push(Mode::VouchWindow),
            "--vouch" => {
                let on = match value()?.to_str() {
                    Some("on") => true,
                    Some("off") => false,
                    _ => return Err(app),
                };
                modes.push(Mode::Signing(signing::Command::Vouch(on)));
            }
            "--trust-signers" => modes.push(Mode::Signing(signing::Command::Trust)),
            "--untrust-signer" => {
                let prefix = value()?.into_string().map_err(|_| app)?;
                modes.push(Mode::Signing(signing::Command::Remove(prefix)));
            }
            "--signature-mode" => {
                let mode = match value()?.to_str() {
                    Some("require") => signing::Unsigned::Refuse,
                    Some("box") => signing::Unsigned::Box,
                    Some("allow") => signing::Unsigned::Run,
                    _ => return Err(app),
                };
                modes.push(Mode::Signing(signing::Command::Mode(mode)));
            }
            "--check-mode" => {
                let free = match value()?.to_str() {
                    Some("free") => true,
                    Some("strict") => false,
                    _ => return Err(app),
                };
                modes.push(Mode::Signing(signing::Command::FreeCheck(free)));
            }
            "--remote-job" => modes.push(Mode::Remote(PathBuf::from(value()?))),
            "--box-job" => modes.push(Mode::Box(PathBuf::from(value()?))),
            "--watch-in-app" => modes.push(Mode::Watch(1740)),
            "--watch-seconds" => {
                seconds = value()?
                    .to_str()
                    .and_then(|s| s.parse::<u64>().ok())
                    .filter(|n| *n <= i32::MAX as u64)
                    .ok_or(app)?;
                watch_seconds = true;
            }
            "--take-job" => modes.push(Mode::TakeJob(value()?.into_string().map_err(|_| app)?)),
            "--take-reply" => modes.push(Mode::TakeReply(value()?.into_string().map_err(|_| app)?)),
            "--in-app-ack" => modes.push(Mode::Ack(value()?.into_string().map_err(|_| app)?, String::new())),
            "--ack-result" => ack = Some(value()?.into_string().map_err(|_| app)?),
            "--require-signature" => require = true,
            "--login" => login = true,
            "--setup-status" => modes.push(Mode::Status(false)),
            "--owner" => modes.push(Mode::Owner(owner::Op::parse(value()?.to_str().ok_or(app)?).ok_or(app)?, setup::DEFAULT_TASK.into())),
            "--origin-hook" => modes.push(Mode::OriginHook(match value()?.to_str() {
                Some("on") => true,
                Some("off") => false,
                _ => return Err(app),
            })),
            "--vouch-consent" => modes.push(Mode::Consent),
            "--protect" => modes.push(Mode::Protect),
            "--setup" => modes.push(Mode::Setup(Default::default())),
            "--uninstall" => modes.push(Mode::Uninstall(Default::default())),
            "--server" => server = Some(value()?.into_string().map_err(|_| app)?),
            "--code" => code = Some(value()?.into_string().map_err(|_| app)?),
            "--name" => pc_name = Some(value()?.into_string().map_err(|_| app)?),
            "--workdir" => workdir = Some(PathBuf::from(value()?)),
            "--task-name" => task_name = Some(value()?.into_string().map_err(|_| app)?),
            "--runner" => runner = Some(value()?.into_string().map_err(|_| app)?),
            "--no-mcp" => no_mcp = true,
            "--remove-config" => remove_config = true,
            "--merge-config" | "--team-goals" => {
                let key = if name == "--merge-config" { "merge_config_changes" } else { "team_goals" };
                let on = match value()?.to_str() {
                    Some("on") => true,
                    Some("off") => false,
                    _ => return Err(app),
                };
                modes.push(Mode::Settings(key, on));
            }
            _ => return Err(false),
        }
    }
    if modes.len() > 1 {
        return Err(app);
    }
    let mut mode = modes.pop().unwrap_or(Mode::Receiver);
    match &mut mode {
        Mode::Watch(n) => *n = seconds,
        Mode::Ack(_, result) => *result = ack.take().ok_or(true)?,
        Mode::Status(probe) => *probe = std::mem::take(&mut login),
        Mode::Owner(_, task) => {
            if let Some(t) = task_name.take() {
                *task = t;
            }
        }
        Mode::Setup(a) => {
            a.require_signature = std::mem::take(&mut require);
            a.server = server.take().ok_or(app)?;
            a.code = code.take().ok_or(app)?;
            a.name = pc_name.take();
            a.workdir = workdir.take();
            a.no_mcp = std::mem::take(&mut no_mcp);
            a.runner = runner.take();
            if a.runner.as_deref().is_some_and(|r| !matches!(r, "claude" | "codex")) {
                return Err(app);
            }
            if let Some(t) = task_name.take() {
                a.task_name = t;
            }
        }
        Mode::Uninstall(a) => {
            a.remove_config = std::mem::take(&mut remove_config);
            if let Some(t) = task_name.take() {
                a.task_name = t;
            }
        }
        _ => {}
    }
    // Options of --setup / --uninstall left over (used without their mode, or with the wrong one).
    if server.is_some()
        || code.is_some()
        || pc_name.is_some()
        || workdir.is_some()
        || task_name.is_some()
        || require || login
        || no_mcp
        || runner.is_some()
        || remove_config
    {
        return Err(app);
    }
    if ack.is_some() || (watch_seconds && !matches!(mode, Mode::Watch(_))) || (once && !matches!(mode, Mode::Receiver))
    {
        return Err(app);
    }
    Ok(Options { dir, once, mode })
}
fn check(dir: &Path, home: &Path, out: &mut impl Write) -> i32 {
    let loaded = read_record(&dir.join("config.json"));
    let config = loaded.clone().unwrap_or_default();
    let config_ok = loaded.is_ok();
    let url_ok = http::Origin::parse(s(&config, "url")).is_ok();
    let key_ok = winapi::read_protected(&dir.join("key.dpapi")).is_ok_and(|key| machine_key(&key.0));
    let is_codex = codex::is_codex(&config);
    // Windows starts Claude through an .exe or a .ps1; macOS runs any file that is there.
    // Codex: an .exe or a .cmd on Windows, any file on macOS.
    let launcher_ok = if is_codex {
        Path::new(s(&config, "codex_path")).is_file()
            && (cfg!(target_os = "macos")
                || matches!(claude::extension(s(&config, "codex_path")).as_str(), "exe" | "cmd"))
    } else {
        Path::new(s(&config, "claude_path")).is_file()
            && (cfg!(target_os = "macos")
                || matches!(claude::extension(s(&config, "claude_path")).as_str(), "exe" | "ps1"))
    };
    // PowerShell is not used on macOS, so it is never a reason to fail there (nor with Codex).
    let pwsh_ok = cfg!(target_os = "macos") || (config_ok && claude::pwsh(&config).is_some());
    let sessions_ok = std::fs::read_dir(home.join("sessions")).is_ok_and(|mut files| files.all(|e| e.is_ok()));
    let listener = inapp::listener(&dir.join("in-app"), now_ms());
    let login = sessions::full_login(home, now_ms());
    let mode = if is_codex {
        "headless"
    } else if yes(&config, "in_app") && listener {
        "in_app"
    } else if yes(&config, "remote_control") {
        "remote_control"
    } else {
        "headless"
    };
    for (name, ok) in [
        ("config", config_ok),
        ("url", url_ok),
        ("key", key_ok),
        (if is_codex { "codex_path" } else { "claude_path" }, launcher_ok),
        ("pwsh", pwsh_ok),
        ("sessions", sessions_ok),
        ("in_app_listener", listener),
        ("full_login", login),
    ] {
        if inapp::line(out, &format!("CHECK {name}={}", if ok { "OK" } else { "NG" })).is_err() {
            return 1;
        }
    }
    for field in settings::describe(config_ok.then_some(&config)).split_whitespace() {
        if inapp::line(out, &format!("CHECK {field}")).is_err() {
            return 1;
        }
    }
    if inapp::line(out, &format!("CHECK mode={mode}")).is_err() {
        return 1;
    }
    if inapp::line(out, &format!("CHECK runner={}", if is_codex { "codex" } else { "claude" })).is_err() {
        return 1;
    }
    if is_codex {
        return i32::from(!(config_ok && url_ok && key_ok && launcher_ok));
    }
    i32::from(
        !(config_ok
            && url_ok
            && key_ok
            && launcher_ok
            && sessions_ok
            && (claude::extension(s(&config, "claude_path")) != "ps1" || pwsh_ok)),
    )
}
fn forbidden(mode: &Mode, from_ai: bool) -> bool {
    from_ai && matches!(mode, Mode::Setup(_) | Mode::Uninstall(_) | Mode::Settings(..) | Mode::Owner(..)
        | Mode::OriginHook(_) | Mode::Consent | Mode::Protect | Mode::Signing(_))
        && !matches!(mode, Mode::Signing(signing::Command::List))
}

fn run(options: Options) -> i32 {
    if forbidden(&options.mode, env::var_os("YUIRELAY_RECEIVER").is_some()) {
        return owner::finish(Err("from-ai"));
    }
    let home = sessions::home();
    let app = options.dir.join("in-app");
    // App, remote-job and check dispatch precede ALL receiver initialization.
    let result = match &options.mode {
        Mode::Status(login) => return owner::status(&options.dir, *login),
        Mode::Owner(op, task) => return owner::run(&options.dir, *op, task),
        Mode::OriginHook(on) => return owner::finish(hook::set(&home, &options.dir, *on)),
        Mode::Consent => return vouch::consent(&options.dir, &home).unwrap_or(1),
        Mode::Protect => return signing::protect(&options.dir, &home),
        Mode::Signing(command) => return signing::run(&options.dir, command),
        Mode::VouchHook => return vouch::run_hook(&options.dir),
        Mode::VouchOrigin => return origin::run_hook(&options.dir, &home),
        Mode::VouchWindow => return vouch::window(&options.dir, &home).unwrap_or(1),
        Mode::Setup(a) => {
            return setup::setup(&setup::native(), &default_dir(), &options.dir, a.clone(), &mut io::stdout().lock())
        }
        Mode::Uninstall(a) => {
            return owner::uninstall(&options.dir, a, false)
        }
        Mode::Settings(key, on) => return settings::run(&options.dir, key, *on),
        Mode::Check => return check(&options.dir, &home, &mut io::stdout().lock()),
        Mode::Remote(path) => return claude::remote_job(&options.dir, path, &home).unwrap_or(1),
        Mode::Box(path) => return safebox::job(&options.dir, path).unwrap_or(1),
        Mode::Watch(seconds) => inapp::watch(&app, *seconds, &mut io::stdout().lock()),
        Mode::TakeJob(model) => inapp::take_job(
            &app,
            model,
            &env::var("CLAUDE_CODE_SESSION_ID").unwrap_or_default(),
            &env::var("CLAUDE_PID").unwrap_or_default(),
            &home,
            &mut io::stdout().lock(),
        ),
        Mode::TakeReply(id) => {
            inapp::take_reply(&app, id, &env::var("CLAUDE_PID").unwrap_or_default(), &mut io::stdout().lock())
        }
        Mode::Ack(id, result) => inapp::ack(&app, id, result, &mut io::stdout().lock()),
        Mode::Receiver => {
            let result = (|| -> Result<i32> {
                let _mutex = winapi::Mutex::acquire(&options.dir, &default_dir())?;
                // Absolute paths are passed to children whose working directory differs from ours.
                let mut receiver = receiver::Receiver::load(std::path::absolute(&options.dir).map_err(|_| ())?, home)?;
                loop {
                    let mut ok = receiver.cycle(options.once);
                    if options.once {
                        // Waiting for the watched runs to end keeps their leases alive too (a trial run can take longer than 15 minutes).
                        loop {
                            let running = receiver.read_runs()?;
                            if !ok || running.is_empty() {
                                break;
                            }
                            receiver.keep_alive(&running);
                            thread::sleep(Duration::from_secs(1));
                            ok = receiver.complete()?;
                        }
                        return Ok(i32::from(!ok));
                    }
                    receiver.wait();
                }
            })();
            return match result {
                Ok(code) => code,
                Err(()) => {
                    receiver::Log::new(&options.dir).write(receiver::STOPPED);
                    1
                }
            };
        }
    };
    if result.is_err() {
        inapp::stdout_error();
        1
    } else {
        0
    }
}
fn main() {
    // Even an unexpected panic must not disclose a prompt, credential or response.
    std::panic::set_hook(Box::new(|_| {}));
    let args: Vec<OsString> = env::args_os().skip(1).collect();
    let installer = args.iter().any(|a| matches!(a.to_str(), Some("--setup" | "--uninstall")));
    let desktop = args.iter().any(|a| matches!(a.to_str(), Some("--owner" | "--origin-hook")));
    let code = match parse_args(args, default_dir()) {
        Ok(options) => run(options),
        Err(app) => {
            if desktop {
                owner::finish(Err("bad-args"));
            } else if installer {
                setup::print_bad_args(&mut io::stdout().lock());
            } else if app {
                inapp::stdout_error();
            }
            1
        }
    };
    std::process::exit(code);
}
