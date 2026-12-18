use crate::util::{self, Result, Secret};
use std::{
    ffi::c_void,
    fs,
    mem::{size_of, zeroed},
    os::windows::ffi::OsStrExt,
    path::Path,
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::*,
    Security::{Authorization::ConvertSidToStringSidW, Cryptography::*, *},
    Storage::FileSystem::*,
    System::{Diagnostics::ToolHelp::*, Threading::*},
    UI::{
        Shell::{AssocQueryStringW, ShellExecuteW, ASSOCF_INIT_IGNOREUNKNOWN, ASSOCF_IS_PROTOCOL, ASSOCSTR_COMMAND, ASSOCSTR_FRIENDLYAPPNAME},
        WindowsAndMessaging::{SW_HIDE, SW_SHOWNORMAL},
    },
};

pub fn wide(s: impl AsRef<std::ffi::OsStr>) -> Vec<u16> {
    s.as_ref().encode_wide().chain(Some(0)).collect()
}
pub struct Handle(pub HANDLE);
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                CloseHandle(self.0);
            }
        }
    }
}
pub fn move_file(from: &Path, to: &Path, replace: bool) -> Result<()> {
    unsafe {
        if MoveFileExW(wide(from).as_ptr(), wide(to).as_ptr(), if replace { MOVEFILE_REPLACE_EXISTING } else { 0 }) == 0
        {
            Err(())
        } else {
            Ok(())
        }
    }
}
pub fn missing() -> bool {
    matches!(unsafe { GetLastError() }, ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND)
}
pub fn unique() -> Result<String> {
    let mut bytes = [0u8; 16];
    unsafe {
        if BCryptGenRandom(null_mut(), bytes.as_mut_ptr(), 16, BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0 {
            return Err(());
        }
    }
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}
pub fn protect(text: &str) -> Result<String> {
    let mut plain: Vec<u8> = text.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let input = CRYPT_INTEGER_BLOB { cbData: plain.len().try_into().map_err(|_| ())?, pbData: plain.as_mut_ptr() };
    let mut output = unsafe { zeroed() };
    let ok =
        unsafe { CryptProtectData(&input, null(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut output) };
    for b in &mut plain {
        unsafe {
            std::ptr::write_volatile(b, 0);
        }
    }
    if ok == 0 {
        return Err(());
    }
    let encoded = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    unsafe {
        LocalFree(output.pbData as *mut c_void);
    }
    Ok(encoded)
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
    let input = CRYPT_INTEGER_BLOB { cbData: bytes.len().try_into().map_err(|_| ())?, pbData: bytes.as_mut_ptr() };
    let mut output = unsafe { zeroed() };
    if unsafe { CryptUnprotectData(&input, null_mut(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut output) }
        == 0
    {
        return Err(());
    }
    let data = unsafe { std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize) };
    let mut units: Vec<u16> = data.chunks_exact(2).map(|b| u16::from_le_bytes([b[0], b[1]])).collect();
    let decoded = if data.len() % 2 == 0 { String::from_utf16(&units).map(Secret).map_err(|_| ()) } else { Err(()) };
    for b in data {
        unsafe {
            std::ptr::write_volatile(b, 0);
        }
    }
    for u in &mut units {
        unsafe {
            std::ptr::write_volatile(u, 0);
        }
    }
    unsafe {
        LocalFree(output.pbData as *mut c_void);
    }
    decoded
}
pub fn read_protected(path: &Path) -> Result<Secret> {
    unprotect(&fs::read_to_string(path).map_err(|_| ())?)
}
pub fn write_protected(path: &Path, text: &str) -> Result<()> {
    util::atomic(path, protect(text)?.as_bytes())
}
fn sid() -> Result<String> {
    unsafe {
        let mut token = null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(());
        }
        let token = Handle(token);
        let mut length = 0;
        GetTokenInformation(token.0, TokenUser, null_mut(), 0, &mut length);
        if length == 0 {
            return Err(());
        }
        let mut buf = vec![0usize; (length as usize).div_ceil(size_of::<usize>())];
        if GetTokenInformation(token.0, TokenUser, buf.as_mut_ptr().cast(), length, &mut length) == 0 {
            return Err(());
        }
        let user = &*(buf.as_ptr() as *const TOKEN_USER);
        let mut text = null_mut();
        if ConvertSidToStringSidW(user.User.Sid, &mut text) == 0 {
            return Err(());
        }
        let mut len = 0;
        while *text.add(len) != 0 {
            len += 1;
        }
        let result = String::from_utf16(std::slice::from_raw_parts(text, len)).map_err(|_| ());
        LocalFree(text.cast());
        result
    }
}
pub struct Mutex(Handle);
impl Mutex {
    pub fn acquire(dir: &Path, default: &Path) -> Result<Self> {
        let path = std::path::absolute(dir).map_err(|_| ())?;
        let default = std::path::absolute(default).map_err(|_| ())?;
        let mut name = format!("Local\\XandurbolteReceiver-{}", sid()?);
        if path.to_string_lossy().trim_end_matches('\\').to_lowercase()
            != default.to_string_lossy().trim_end_matches('\\').to_lowercase()
        {
            name.push_str(&format!("-{:016x}", util::fnv_path(&path)));
        }
        unsafe {
            let h = Handle(CreateMutexW(null(), 0, wide(name).as_ptr()));
            if h.0.is_null() {
                return Err(());
            }
            match WaitForSingleObject(h.0, 0) {
                WAIT_OBJECT_0 | WAIT_ABANDONED => Ok(Self(h)),
                _ => Err(()),
            }
        }
    }
}
impl Drop for Mutex {
    fn drop(&mut self) {
        unsafe {
            ReleaseMutex(self.0 .0);
        }
    }
}
pub fn process_stamp(pid: u32) -> Option<String> {
    unsafe {
        let h = Handle(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid));
        if h.0.is_null() {
            return None;
        }
        // A process that has exited but whose object another program still holds open is gone for
        // PowerShell's Get-Process, so it has no start stamp here either (a kept console is then forgotten).
        let mut code = 0;
        if GetExitCodeProcess(h.0, &mut code) == 0 || code != STILL_ACTIVE as u32 {
            return None;
        }
        let (mut created, mut exited, mut kernel, mut user) = (zeroed(), zeroed(), zeroed(), zeroed());
        if GetProcessTimes(h.0, &mut created, &mut exited, &mut kernel, &mut user) == 0 {
            return None;
        }
        Some((((created.dwHighDateTime as u64) << 32) | created.dwLowDateTime as u64).to_string())
    }
}
pub fn process_alive(pid: u32) -> bool {
    unsafe {
        let h = Handle(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid));
        if h.0.is_null() {
            // PowerShell's Get-Process -Id only asks whether the process exists: one this user may not
            // open (higher integrity, say) still exists, so a working session is not taken for ended.
            return GetLastError() == ERROR_ACCESS_DENIED;
        }
        let mut code = 0;
        GetExitCodeProcess(h.0, &mut code) != 0 && code == STILL_ACTIVE as u32
    }
}
pub fn process_tree(root: u32) -> Vec<u32> {
    unsafe {
        let snap = Handle(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
        let mut edges = Vec::new();
        let mut e: PROCESSENTRY32W = zeroed();
        e.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        if snap.0 != INVALID_HANDLE_VALUE && Process32FirstW(snap.0, &mut e) != 0 {
            loop {
                edges.push((e.th32ParentProcessID, e.th32ProcessID));
                if Process32NextW(snap.0, &mut e) == 0 {
                    break;
                }
            }
        }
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
}
pub fn kill_tree(pid: u32) {
    for id in process_tree(pid) {
        unsafe {
            let h = Handle(OpenProcess(PROCESS_TERMINATE, 0, id));
            if !h.0.is_null() {
                TerminateProcess(h.0, 1);
            }
        }
    }
}
pub fn quote(t: &str) -> String {
    let mut result = String::from("\"");
    let mut slashes = 0;
    for c in t.chars() {
        if c == '\\' {
            slashes += 1;
            continue;
        }
        if c == '"' {
            result.push_str(&"\\".repeat(slashes * 2 + 1));
        } else {
            result.push_str(&"\\".repeat(slashes));
        }
        slashes = 0;
        result.push(c);
    }
    result.push_str(&"\\".repeat(slashes * 2));
    result.push('"');
    result
}
pub fn hidden_console(exe: &Path, args: &[String], cwd: &Path) -> Result<u32> {
    unsafe {
        let command = std::iter::once(exe.to_string_lossy().into_owned())
            .chain(args.iter().cloned())
            .map(|s| quote(&s))
            .collect::<Vec<_>>()
            .join(" ");
        let mut command = wide(command);
        let mut startup: STARTUPINFOW = zeroed();
        startup.cb = size_of::<STARTUPINFOW>() as u32;
        startup.dwFlags = STARTF_USESHOWWINDOW;
        startup.wShowWindow = SW_HIDE as u16;
        let mut process = zeroed();
        if CreateProcessW(
            wide(exe).as_ptr(),
            command.as_mut_ptr(),
            null(),
            null(),
            0,
            CREATE_NEW_CONSOLE,
            null(),
            wide(cwd).as_ptr(),
            &startup,
            &mut process,
        ) == 0
        {
            return Err(());
        }
        let _process = Handle(process.hProcess);
        let _thread = Handle(process.hThread);
        Ok(process.dwProcessId)
    }
}
/// claude:// のリンクを開くアプリ（Claude のデスクトップアプリ）が入っているか。
/// 入っていないパソコンで開くと、Windows が「アプリの選択」の窓を出す（依頼が終わるたびに出てしまう。
/// 2026-12-18 に Windows サンドボックスで確かめた）。ASSOCF_INIT_IGNOREUNKNOWN で「アプリの選択」への逃げ道を数えない。
/// ストア版（MSIX）の Claude アプリは「開くコマンド」を持たない（AppX の起動）ので、「開くアプリの名前」でも確かめる。
pub fn desktop_app_installed() -> bool {
    link_registered("claude")
}
fn link_registered(scheme: &str) -> bool {
    let query = |kind, verb: Option<&str>| {
        let mut length = 0u32;
        let verb = verb.map(wide);
        let result = unsafe {
            AssocQueryStringW(
                ASSOCF_IS_PROTOCOL | ASSOCF_INIT_IGNOREUNKNOWN,
                kind,
                wide(scheme).as_ptr(),
                verb.as_ref().map_or(null(), |v| v.as_ptr()),
                null_mut(),
                &mut length,
            )
        };
        result >= 0 && length > 1
    };
    query(ASSOCSTR_COMMAND, Some("open")) || query(ASSOCSTR_FRIENDLYAPPNAME, None)
}
pub fn open_session(session: &str) -> Result<()> {
    unsafe {
        let result = ShellExecuteW(
            null_mut(),
            wide("open").as_ptr(),
            wide(format!("claude://resume?session={session}")).as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        );
        if result as isize <= 32 {
            Err(())
        } else {
            Ok(())
        }
    }
}
/// Makes `link` (a folder that must not exist yet) a directory junction to the folder `target`, so that whatever
/// runs in a per-request worktree sees and changes the real folder (data git does not hold). A junction needs no
/// special rights, unlike a symbolic link. Removed with `remove_link`, never by deleting a tree: some tools follow
/// a junction when they delete (`git worktree remove` deleted the target's files in a test on 2026-12-18).
pub fn junction(link: &Path, target: &Path) -> Result<()> {
    const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;
    const FSCTL_SET_REPARSE_POINT: u32 = 0x0009_00A4;
    let target = std::path::absolute(target).map_err(|_| ())?;
    let print: Vec<u16> = target.as_os_str().encode_wide().collect();
    if print.is_empty() || !target.is_dir() {
        return Err(());
    }
    let mut subst: Vec<u16> = r"\??\".encode_utf16().collect();
    subst.extend(&print);
    // REPARSE_DATA_BUFFER (MountPointReparseBuffer): the two names, each ending in a NUL.
    let names = (subst.len() + 1 + print.len() + 1) * 2;
    let data = 8 + names;
    if data > 16 * 1024 - 8 {
        return Err(());
    }
    let mut buf: Vec<u8> = Vec::with_capacity(8 + data);
    buf.extend(IO_REPARSE_TAG_MOUNT_POINT.to_le_bytes());
    buf.extend((data as u16).to_le_bytes());
    buf.extend(0u16.to_le_bytes());
    buf.extend(0u16.to_le_bytes());
    buf.extend(((subst.len() * 2) as u16).to_le_bytes());
    buf.extend(((subst.len() * 2 + 2) as u16).to_le_bytes());
    buf.extend(((print.len() * 2) as u16).to_le_bytes());
    for unit in subst.iter().chain(&[0]).chain(&print).chain(&[0]) {
        buf.extend(unit.to_le_bytes());
    }
    fs::create_dir(link).map_err(|_| ())?;
    let set = unsafe {
        let h = Handle(CreateFileW(
            wide(link).as_ptr(),
            GENERIC_WRITE,
            0,
            null(),
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
            null_mut(),
        ));
        let mut returned = 0u32;
        h.0 != INVALID_HANDLE_VALUE
            && windows_sys::Win32::System::IO::DeviceIoControl(
                h.0,
                FSCTL_SET_REPARSE_POINT,
                buf.as_ptr().cast(),
                buf.len() as u32,
                null_mut(),
                0,
                &mut returned,
                null_mut(),
            ) != 0
    };
    if !set {
        let _ = fs::remove_dir(link);
        return Err(());
    }
    Ok(())
}
/// Removes a junction or a symbolic link to a folder without touching what it points to (RemoveDirectoryW deletes
/// the link itself). Anything that is not a link is left alone and reported as an error.
pub fn remove_link(link: &Path) -> Result<()> {
    if !fs::symlink_metadata(link).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(());
    }
    fs::remove_dir(link).or_else(|_| fs::remove_file(link)).map_err(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn link_registered_tells_a_missing_scheme_from_a_present_one() {
        // https はどの Windows にも開くアプリ（Edge）がある。無い名前は「アプリの選択」に逃げても false。
        assert!(link_registered("https"));
        assert!(!link_registered("xandurbolte-no-such-scheme-test"));
    }

    /// Claude アプリが入ったパソコンで手で回す（入っていない機械では失敗するので普段は飛ばす）:
    /// cargo test --locked -- --ignored desktop_app_found_where_installed
    #[test]
    #[ignore]
    fn desktop_app_found_where_installed() {
        assert!(desktop_app_installed());
    }
}
