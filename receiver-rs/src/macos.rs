//! The macOS side of the OS layer. main.rs loads this file under the name `winapi` (see the comment there), so the
//! callers use the same names as on Windows. Only the standard library, the system's own C functions (declared
//! below by hand: no extra crate) and the programs that every Mac has (`/bin/ps`, `/usr/bin/open`) are used.
//!
//! Secrets are NOT encrypted here. `protect` only turns the text into hex (the same file shape as on Windows) and
//! the protection is the file permission: files 0600, the folder 0700 (see README "Mac"). Why: Windows DPAPI can be
//! opened by any program of the same user too, so it only helps when the disk of a powered-off PC is read; on a Mac
//! FileVault does that job. The keychain (`security` command) can be read by any program of the same user with the
//! same command, so it would not protect more. One simple rule for every stored thing is easier to explain.
use crate::util::{self, Result, Secret};
use std::{
    cell::Cell,
    ffi::{c_char, c_int, CString},
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::unix::{
        ffi::OsStrExt,
        fs::OpenOptionsExt,
        io::AsRawFd,
        process::CommandExt,
    },
    path::Path,
    process::{Command, Stdio},
    thread,
};

extern "C" {
    fn getuid() -> u32;
    fn flock(fd: c_int, operation: c_int) -> c_int;
    fn kill(pid: i32, signal: c_int) -> c_int;
    fn renamex_np(from: *const c_char, to: *const c_char, flags: u32) -> c_int;
}
const LOCK_EX: c_int = 2;
const LOCK_NB: c_int = 4;
const SIGKILL: c_int = 9;
const EPERM: i32 = 1;
const ENOTSUP: i32 = 45;
const RENAME_EXCL: u32 = 0x4;

thread_local! {
    static MISSING: Cell<bool> = const { Cell::new(false) };
}

fn rename_no_clobber(from: &Path, to: &Path) -> std::io::Result<()> {
    let (a, b) = (CString::new(from.as_os_str().as_bytes())?, CString::new(to.as_os_str().as_bytes())?);
    // The system refuses (EEXIST) in one step when the target is there, so two programs cannot both win.
    if unsafe { renamex_np(a.as_ptr(), b.as_ptr(), RENAME_EXCL) } == 0 {
        return Ok(());
    }
    let error = std::io::Error::last_os_error();
    if error.raw_os_error() != Some(ENOTSUP) {
        return Err(error);
    }
    // A disk that cannot do it atomically: look first, then rename.
    if fs::symlink_metadata(to).is_ok() {
        return Err(std::io::ErrorKind::AlreadyExists.into());
    }
    fs::rename(from, to)
}
pub fn move_file(from: &Path, to: &Path, replace: bool) -> Result<()> {
    let result = if replace { fs::rename(from, to) } else { rename_no_clobber(from, to) };
    match result {
        Ok(()) => Ok(()),
        Err(e) => {
            MISSING.with(|m| m.set(e.kind() == std::io::ErrorKind::NotFound));
            Err(())
        }
    }
}
/// Whether the last failed `move_file` of this thread was "the file is not there".
pub fn missing() -> bool {
    MISSING.with(Cell::get)
}
pub fn unique() -> Result<String> {
    let mut bytes = [0u8; 16];
    File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut bytes)).map_err(|_| ())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}
fn wipe(bytes: &mut [u8]) {
    for b in bytes {
        unsafe { std::ptr::write_volatile(b, 0) };
    }
}
/// "Protects" a text: hex only (see the top of this file).
pub fn protect(text: &str) -> Result<String> {
    Ok(text.bytes().map(|b| format!("{b:02x}")).collect())
}
pub fn unprotect(hex: &str) -> Result<Secret> {
    let hex = hex.trim_start_matches('\u{feff}').trim();
    if hex.len() % 2 != 0 || hex.is_empty() || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(());
    }
    let mut bytes: Vec<u8> = (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).map_err(|_| ()))
        .collect::<Result<_>>()?;
    let text = match String::from_utf8(bytes.clone()) {
        Ok(text) => Ok(Secret(text)),
        Err(_) => Err(()),
    };
    wipe(&mut bytes);
    text
}
pub fn read_protected(path: &Path) -> Result<Secret> {
    unprotect(&fs::read_to_string(path).map_err(|_| ())?)
}
/// Writes with permission 0600 from the first byte (a temporary file made with 0600, then renamed over the target).
pub fn write_protected(path: &Path, text: &str) -> Result<()> {
    let tmp = util::suffix(path, ".tmp");
    // A leftover of an earlier crash could have other permissions; create_new also refuses a symbolic link.
    let _ = fs::remove_file(&tmp);
    let hex = Secret(protect(text)?);
    let written = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .and_then(|mut f| f.write_all(hex.0.as_bytes()).and_then(|_| f.flush()));
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
        return Err(());
    }
    let moved = move_file(&tmp, path, true);
    if moved.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    moved
}

/// One receiver per config folder: an exclusive `flock` on `receiver.lock`, held while this value lives.
pub struct Mutex(#[allow(dead_code)] File);
impl Mutex {
    pub fn running(dir: &Path, _default: &Path) -> bool {
        let Ok(state) = fs::read_to_string(dir.join("receiver.lock")) else { return false };
        let Some((pid, stamp)) = state.split_once('\n') else { return false };
        pid.parse().ok().and_then(process_stamp).is_some_and(|start| start == stamp)
    }
    pub fn acquire(dir: &Path, _default: &Path) -> Result<Self> {
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .mode(0o600)
            .open(dir.join("receiver.lock"))
            .map_err(|_| ())?;
        if unsafe { flock(file.as_raw_fd(), LOCK_EX | LOCK_NB) } != 0 {
            return Err(());
        }
        let pid = std::process::id();
        if let Some(start) = process_stamp(pid) {
            file.set_len(0).map_err(|_| ())?;
            write!(&file, "{pid}\n{start}").map_err(|_| ())?;
        }
        // Closing the file (Drop) lets go of the lock, also when the process dies. Child programs do not inherit
        // it (Rust opens files close-on-exec).
        Ok(Self(file))
    }
}

/// The number of the user running this program (launchd's `gui/<uid>` domain).
pub fn uid() -> u32 {
    unsafe { getuid() }
}
/// Sends a signal (15 = ask to end, 9 = end now); false when it could not be sent.
pub fn signal(pid: u32, signal: i32) -> bool {
    i32::try_from(pid).is_ok_and(|pid| pid > 1 && unsafe { kill(pid, signal) } == 0)
}
pub fn process_alive(pid: u32) -> bool {
    let Ok(pid) = i32::try_from(pid) else {
        return false;
    };
    // Signal 0 only asks. EPERM means "it exists but is not yours", which still counts as alive.
    unsafe { kill(pid, 0) == 0 || std::io::Error::last_os_error().raw_os_error() == Some(EPERM) }
}
fn ps(args: &[&str]) -> Option<String> {
    let out = Command::new("/bin/ps")
        .args(args)
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}
/// The start time text of the process (ps lstart); None when it is not there.
pub fn process_stamp(pid: u32) -> Option<String> {
    let text = ps(&["-o", "lstart=", "-p", &pid.to_string()])?;
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_owned())
}
/// The process and everything below it, children before parents (the root last), like on Windows.
pub fn tree_order(edges: &[(u32, u32)], root: u32) -> Vec<u32> {
    let mut stack = vec![root];
    let mut order = Vec::new();
    while let Some(pid) = stack.pop() {
        if order.contains(&pid) {
            continue;
        }
        order.push(pid);
        stack.extend(edges.iter().filter(|(p, c)| *p == pid && *c != pid).map(|(_, c)| *c));
    }
    order.reverse();
    order
}
/// Reads `ps -A -o pid=,ppid=` lines into (parent, child) pairs.
pub fn parse_edges(text: &str) -> Vec<(u32, u32)> {
    text.lines()
        .filter_map(|line| {
            let mut words = line.split_whitespace();
            let pid = words.next()?.parse::<u32>().ok()?;
            let parent = words.next()?.parse::<u32>().ok()?;
            Some((parent, pid))
        })
        .collect()
}
pub fn process_tree(root: u32) -> Vec<u32> {
    let edges = ps(&["-A", "-o", "pid=,ppid="]).map(|t| parse_edges(&t)).unwrap_or_default();
    tree_order(&edges, root)
}
pub fn kill_tree(pid: u32) {
    for id in process_tree(pid) {
        if let Ok(id) = i32::try_from(id) {
            if id > 1 {
                unsafe {
                    kill(id, SIGKILL);
                }
            }
        }
    }
}
/// Starts a program with no window and no input or output, in its own process group, and returns its number.
pub fn hidden_console(exe: &Path, args: &[String], cwd: &Path) -> Result<u32> {
    let mut child = Command::new(exe)
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(|_| ())?;
    let pid = child.id();
    // Nobody else waits for it: collect it when it ends so that it does not stay as a zombie.
    thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(pid)
}
/// Windows では「アプリの選択」の窓を避けるために確かめる。Mac の open は開くアプリが無いと
/// 窓を出さずに失敗で終わる（推測・未確認）ので、今までどおり開いてみる。
pub fn desktop_app_installed() -> bool {
    true
}
pub fn open_session(session: &str) -> Result<()> {
    let status = Command::new("/usr/bin/open")
        .arg(format!("claude://resume?session={session}"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|_| ())?;
    if status.success() {
        Ok(())
    } else {
        Err(())
    }
}
/// macOS has no junctions: a symbolic link to the folder does the same job for a per-request worktree (git treats
/// it as a link and never deletes through it, but it is still removed with `remove_link` first, as on Windows).
pub fn junction(link: &Path, target: &Path) -> Result<()> {
    let target = std::path::absolute(target).map_err(|_| ())?;
    if !target.is_dir() {
        return Err(());
    }
    std::os::unix::fs::symlink(&target, link).map_err(|_| ())
}
/// Removes a symbolic link without touching what it points to. Anything that is not a link is left alone.
pub fn remove_link(link: &Path) -> Result<()> {
    if !fs::symlink_metadata(link).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(());
    }
    fs::remove_file(link).map_err(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protect_and_unprotect_round_trip() {
        for text in ["xbm_abc", "日本語 \u{1F600} text", "a"] {
            let hex = protect(text).unwrap();
            assert!(hex.bytes().all(|b| b.is_ascii_hexdigit()) && hex.len() == text.len() * 2);
            assert_eq!(unprotect(&hex).unwrap().0, text);
        }
        assert_eq!(unprotect("\u{feff}6162\n").unwrap().0, "ab");
        for bad in ["", "abc", "zz", "ff"] {
            assert!(unprotect(bad).is_err(), "{bad}");
        }
    }
    #[test]
    fn written_files_are_0600_and_replace_the_old_one() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("xb-mac-test-{}", unique().unwrap()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("key.dpapi");
        write_protected(&path, "one").unwrap();
        write_protected(&path, "two").unwrap();
        assert_eq!(read_protected(&path).unwrap().0, "two");
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        assert!(!dir.join("key.dpapi.tmp").exists());
        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn move_without_replace_refuses_an_existing_target_and_knows_missing() {
        let dir = std::env::temp_dir().join(format!("xb-mac-test-{}", unique().unwrap()));
        fs::create_dir(&dir).unwrap();
        let (a, b) = (dir.join("a"), dir.join("b"));
        fs::write(&a, "a").unwrap();
        fs::write(&b, "b").unwrap();
        assert!(move_file(&a, &b, false).is_err() && !missing());
        assert_eq!(fs::read_to_string(&b).unwrap(), "b");
        assert!(move_file(&dir.join("nothing"), &dir.join("c"), false).is_err() && missing());
        assert!(move_file(&a, &b, true).is_ok() && fs::read_to_string(&b).unwrap() == "a");
        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn lock_is_exclusive_per_folder() {
        let dir = std::env::temp_dir().join(format!("xb-mac-test-{}", unique().unwrap()));
        fs::create_dir(&dir).unwrap();
        let first = Mutex::acquire(&dir, &dir).unwrap();
        assert!(Mutex::acquire(&dir, &dir).is_err());
        drop(first);
        // The other tests start programs at the same time. Between fork and exec such a child still holds a copy of
        // the open lock file, so the lock is free a moment after the drop (2026-12-28 on GitHub's Mac), not at once.
        let until = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while Mutex::acquire(&dir, &dir).is_err() {
            assert!(std::time::Instant::now() < until, "the lock is never let go");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn process_tree_puts_children_first_and_the_root_last() {
        // 1 -> 2 -> 4, 1 -> 3, and 9 is not related.
        let edges = [(1, 2), (2, 4), (1, 3), (8, 9), (5, 5)];
        let order = tree_order(&edges, 1);
        assert_eq!(order.last(), Some(&1));
        assert!(order.len() == 4 && !order.contains(&9));
        let pos = |n| order.iter().position(|x| *x == n).unwrap();
        assert!(pos(4) < pos(2) && pos(2) < pos(1) && pos(3) < pos(1));
        assert_eq!(tree_order(&edges, 5), [5]);
        assert_eq!(parse_edges("  10   1\n 11 10\nbad\n"), [(1, 10), (10, 11)]);
    }
    #[test]
    fn this_process_is_alive_and_has_a_stamp() {
        assert!(process_alive(std::process::id()));
        assert!(process_stamp(std::process::id()).is_some());
        assert!(process_stamp(u32::MAX - 1).is_none());
    }
}
