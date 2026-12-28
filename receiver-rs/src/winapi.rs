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
        Shell::{
            AssocQueryStringW, ShellExecuteExW, ASSOCF_INIT_IGNOREUNKNOWN, ASSOCF_IS_PROTOCOL, ASSOCSTR, ASSOCSTR_COMMAND,
            ASSOCSTR_FRIENDLYAPPNAME, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW,
        },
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
/// The PATH saved for the machine (`machine`) or for the user: what a newly opened window and the scheduled task get.
/// `%…%` is expanded with this process's variables (RegGetValueW does it for REG_EXPAND_SZ). None when it is not
/// there or cannot be read. Only the folder list comes in; nothing is written.
pub fn saved_path(machine: bool) -> Option<std::ffi::OsString> {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ};
    let (root, key) = if machine {
        (HKEY_LOCAL_MACHINE, "SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment")
    } else {
        (HKEY_CURRENT_USER, "Environment")
    };
    let (key, name) = (wide(key), wide("Path"));
    let mut buf: Vec<u16> = vec![0; 8192];
    // The expanded size is only known after a try: grow and try again (a few times at most).
    for _ in 0..4 {
        let mut bytes = u32::try_from(buf.len() * 2).ok()?;
        let status = unsafe {
            RegGetValueW(root, key.as_ptr(), name.as_ptr(), RRF_RT_REG_SZ, null_mut(), buf.as_mut_ptr().cast(), &mut bytes)
        };
        match status {
            ERROR_SUCCESS => {
                let text = &buf[..(bytes as usize / 2).min(buf.len())];
                let end = text.iter().position(|&c| c == 0).unwrap_or(text.len());
                return Some(std::ffi::OsString::from_wide(&text[..end]));
            }
            ERROR_MORE_DATA => buf = vec![0; (bytes as usize / 2).max(buf.len()) * 2],
            _ => return None,
        }
    }
    None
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
    fn name(dir: &Path, default: &Path) -> Result<String> {
        let path = std::path::absolute(dir).map_err(|_| ())?;
        let default = std::path::absolute(default).map_err(|_| ())?;
        let mut name = format!("Local\\XandurbolteReceiver-{}", sid()?);
        if path.to_string_lossy().trim_end_matches('\\').to_lowercase()
            != default.to_string_lossy().trim_end_matches('\\').to_lowercase()
        {
            name.push_str(&format!("-{:016x}", util::fnv_path(&path)));
        }
        Ok(name)
    }
    pub fn running(dir: &Path, default: &Path) -> bool {
        let Ok(name) = Self::name(dir, default) else { return false };
        let h = Handle(unsafe { OpenMutexW(SYNCHRONIZE, 0, wide(name).as_ptr()) });
        !h.0.is_null()
    }
    pub fn acquire(dir: &Path, default: &Path) -> Result<Self> {
        let name = Self::name(dir, default)?;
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
/// アプリを消したあとに登録だけが残ったパソコン（開くコマンドの実行ファイルが無い）も「入っていない」とみなす
/// （開いても必ず失敗する。開く所でもエラーの窓を出させないが、先に分かる物は開かない）。
pub fn desktop_app_installed() -> bool {
    link_registered("claude")
}
fn link_registered(scheme: &str) -> bool {
    match assoc_text(scheme, ASSOCSTR_COMMAND, Some("open")) {
        // 開くコマンドがあれば、その実行ファイルがあるかを見る（場所がドライブから書かれていない形は Windows が探すので、ここでは「ある」）。
        Some(command) => command_program(&command, |name| std::env::var(name).ok()).is_none_or(|program| program.is_file()),
        None => assoc_text(scheme, ASSOCSTR_FRIENDLYAPPNAME, None).is_some(),
    }
}
/// リンクの種類（scheme）を開く設定の文字（開くコマンド・開くアプリの名前）。無い・空なら None。
/// ASSOCF_INIT_IGNOREUNKNOWN で「アプリの選択」への逃げ道を数えない。
fn assoc_text(scheme: &str, kind: ASSOCSTR, verb: Option<&str>) -> Option<String> {
    let scheme = wide(scheme);
    let verb = verb.map(wide);
    let verb = verb.as_ref().map_or(null(), |v| v.as_ptr());
    let flags = ASSOCF_IS_PROTOCOL | ASSOCF_INIT_IGNOREUNKNOWN;
    let mut length = 0u32;
    if unsafe { AssocQueryStringW(flags, kind, scheme.as_ptr(), verb, null_mut(), &mut length) } < 0 || length <= 1 {
        return None;
    }
    let mut buffer = vec![0u16; length as usize];
    if unsafe { AssocQueryStringW(flags, kind, scheme.as_ptr(), verb, buffer.as_mut_ptr(), &mut length) } < 0 {
        return None;
    }
    let end = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
    let text = String::from_utf16_lossy(&buffer[..end]);
    (!text.trim().is_empty()).then_some(text)
}
/// 開くコマンド（例: `"C:\Users\a\AppData\Local\AnthropicClaude\claude.exe" "%1"`）から実行ファイルの場所を取り出す。
/// 引用符の中、引用符が無ければ「.exe」まで（空白を含む場所がそのまま書かれることがある）、それも無ければ最初の空白まで。
/// `%LOCALAPPDATA%` のような書き方は環境変数で置き換える。ドライブ（`C:\`）か `\\server\` から始まらない場所は None
/// （`claude.exe` だけなどは Windows が探す場所を決めるので、ここでは「無い」と決めない）。
fn command_program(command: &str, env: impl Fn(&str) -> Option<String>) -> Option<std::path::PathBuf> {
    let command = command.trim_start();
    let program = if let Some(quoted) = command.strip_prefix('"') {
        quoted.split('"').next().unwrap_or("")
    } else {
        // ASCII の小文字にしても長さは変わらないので、見つけた位置をそのまま元の文字に使える。
        match command.to_ascii_lowercase().find(".exe") {
            Some(end) => &command[..end + 4],
            None => command.split_whitespace().next().unwrap_or(""),
        }
    };
    let program = expand_variables(program.trim(), &env);
    let path = Path::new(&program);
    path.is_absolute().then(|| path.to_path_buf())
}
/// `%NAME%` を環境変数の値に置き換える。値の無い名前は、そのまま残す。
fn expand_variables(text: &str, env: &impl Fn(&str) -> Option<String>) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        match after.find('%').filter(|&end| end > 0).and_then(|end| env(&after[..end]).map(|value| (end, value))) {
            Some((end, value)) => {
                out.push_str(&value);
                rest = &after[end + 1..];
            }
            None => {
                out.push('%');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}
/// 会話を Claude のデスクトップアプリで開く。先に desktop_app_installed で確かめてから呼ぶ。
pub fn open_session(session: &str) -> Result<()> {
    shell_open(&format!("claude://resume?session={session}"))
}
/// リンクを開く。SEE_MASK_FLAG_NO_UI で、開けなかったときに Windows がエラーの窓を出さない。
/// 登録だけが残ったリンクを ShellExecuteExW で開くと、この指定が無ければリンクを題にした窓が出て、閉じるまで戻らなかった。
/// 指定ありでは 0.4 秒で失敗が返った（2026-12-18 にこのパソコンで確かめた。0.2.3 までの ShellExecuteW〈親の窓なし〉は、
/// 指定が無くても窓を出さずに失敗が返った）。開くアプリがまったく無いときの「アプリの選択」の窓は、この指定では
/// 止まらなかった（同じ日に確かめた）ので、先に desktop_app_installed で確かめるのが本筋。
/// SEE_MASK_NOASYNC は、開き終わるまで待ってから戻る（すぐ終わる `--once` でも開く処理が途中で切れないように）。
fn shell_open(link: &str) -> Result<()> {
    let verb = wide("open");
    let file = wide(link);
    let mut info = SHELLEXECUTEINFOW {
        cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_FLAG_NO_UI | SEE_MASK_NOASYNC,
        lpVerb: verb.as_ptr(),
        lpFile: file.as_ptr(),
        nShow: SW_SHOWNORMAL,
        ..Default::default()
    };
    if unsafe { ShellExecuteExW(&mut info) } == 0 {
        Err(())
    } else {
        Ok(())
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
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteTreeW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_WRITE, REG_OPTION_VOLATILE,
        REG_SZ,
    };

    /// 試しのためだけのリンクの種類を、このユーザーの登録簿（HKCU\Software\Classes）に作り、終わったら消す。
    /// 消し損ねても再起動で消える形（REG_OPTION_VOLATILE）で作る。
    struct TempScheme(String);
    impl TempScheme {
        fn new(command: &str) -> Self {
            let scheme = format!("xandurbolte-test-{}", unique().unwrap());
            let root = format!(r"Software\Classes\{scheme}");
            set_value(&root, None, &format!("URL:{scheme}"));
            set_value(&root, Some("URL Protocol"), "");
            set_value(&format!(r"{root}\shell\open\command"), None, command);
            Self(scheme)
        }
    }
    impl Drop for TempScheme {
        fn drop(&mut self) {
            unsafe {
                RegDeleteTreeW(HKEY_CURRENT_USER, wide(format!(r"Software\Classes\{}", self.0)).as_ptr());
            }
        }
    }
    fn set_value(key: &str, name: Option<&str>, value: &str) {
        let mut handle: HKEY = null_mut();
        let name = name.map(wide);
        let data = wide(value);
        unsafe {
            let created = RegCreateKeyExW(
                HKEY_CURRENT_USER,
                wide(key).as_ptr(),
                0,
                null(),
                REG_OPTION_VOLATILE,
                KEY_WRITE,
                null(),
                &mut handle,
                null_mut(),
            );
            assert_eq!(created, 0);
            let written = RegSetValueExW(
                handle,
                name.as_ref().map_or(null(), |n| n.as_ptr()),
                0,
                REG_SZ,
                data.as_ptr().cast(),
                (data.len() * 2) as u32,
            );
            RegCloseKey(handle);
            assert_eq!(written, 0);
        }
    }
    const GONE: &str = r#""C:\xandurbolte-missing-dir\missing-app.exe" "%1""#;

    #[test]
    fn link_registered_tells_a_missing_scheme_from_a_present_one() {
        // https はどの Windows にも開くアプリ（Edge）がある。無い名前は「アプリの選択」に逃げても false。
        assert!(link_registered("https"));
        assert!(!link_registered("xandurbolte-no-such-scheme-test"));
    }

    #[test]
    fn link_registered_says_no_when_the_program_is_gone() {
        // アプリを消したあとに登録だけが残った形（開くコマンドの実行ファイルが無い）は「無い」。
        let gone = TempScheme::new(GONE);
        assert!(!link_registered(&gone.0));
        // 実行ファイルがあれば「ある」（開きはしない）。
        let system = std::env::var("SystemRoot").unwrap();
        let present = TempScheme::new(&format!(r#""{system}\System32\cmd.exe" /c exit "%1""#));
        assert!(link_registered(&present.0));
    }

    #[test]
    fn opening_a_link_whose_program_is_gone_shows_no_dialog() {
        // ShellExecuteExW で SEE_MASK_FLAG_NO_UI が無いと、ここでリンクを題にした窓が出て、閉じるまで戻らない（2026-12-18 に確かめた）。
        // 5 秒で戻らなければ、窓が出ている（失敗）。
        let gone = TempScheme::new(GONE);
        let link = format!("{}://resume?session=x", gone.0);
        let (send, receive) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = send.send(shell_open(&link));
        });
        let result = receive
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("opening did not return: Windows is showing a dialog");
        assert!(result.is_err());
    }

    #[test]
    fn command_program_reads_the_program_part() {
        let env = |name: &str| name.eq_ignore_ascii_case("LOCALAPPDATA").then(|| r"C:\Users\a\AppData\Local".to_owned());
        let path = |s: &str| Some(std::path::PathBuf::from(s));
        let app = r"C:\Users\a\AppData\Local\AnthropicClaude\claude.exe";
        assert_eq!(command_program(r#""C:\Users\a\AppData\Local\AnthropicClaude\claude.exe" "%1""#, env), path(app));
        assert_eq!(command_program(r#"  "%LOCALAPPDATA%\AnthropicClaude\claude.exe" "%1""#, env), path(app));
        assert_eq!(command_program(r#"%LocalAppData%\AnthropicClaude\claude.exe %1"#, env), path(app));
        // 引用符の無い、空白を含む場所は「.exe」まで（大文字でも）
        assert_eq!(
            command_program(r#"C:\Program Files\Claude\Claude.EXE --protocol "%1""#, env),
            path(r"C:\Program Files\Claude\Claude.EXE")
        );
        assert_eq!(command_program(r#"\\server\share\claude.exe "%1""#, env), path(r"\\server\share\claude.exe"));
        // ドライブから書かれていない形・値の無い環境変数は決めない（Windows が探す）
        assert_eq!(command_program(r#"claude.exe "%1""#, env), None);
        assert_eq!(command_program("rundll32 url.dll,FileProtocolHandler %1", env), None);
        assert_eq!(command_program(r#""%NOT_SET_FOR_TEST%\claude.exe" "%1""#, env), None);
        assert_eq!(command_program("", env), None);
    }

    /// Claude アプリが入ったパソコンで手で回す（入っていない機械では失敗するので普段は飛ばす）:
    /// cargo test --locked -- --ignored desktop_app_found_where_installed
    #[test]
    #[ignore]
    fn desktop_app_found_where_installed() {
        assert!(desktop_app_installed());
    }
}
