use crate::util::{Result, Secret};
use std::net::{IpAddr, Ipv4Addr};
#[cfg(windows)]
use std::{
    ffi::c_void,
    mem::size_of,
    ptr::{null, null_mut},
};
#[cfg(windows)]
use windows_sys::Win32::Networking::WinHttp::*;
#[cfg(windows)]
use crate::winapi::wide;

#[derive(Debug, Clone)]
pub struct Origin {
    pub host: String,
    pub port: u16,
    pub secure: bool,
}
impl Origin {
    pub fn parse(text: &str) -> Result<Self> {
        // System.Uri trims surrounding whitespace and canonicalizes dot path segments.
        let text = text.trim();
        let (scheme, rest) = text.split_once("://").ok_or(())?;
        let secure = match scheme.to_ascii_lowercase().as_str() {
            "https" => true,
            "http" => false,
            _ => return Err(()),
        };
        if rest.contains(['@', '?', '#', '\\']) || rest.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err(());
        }
        let (authority, path) = rest.split_once('/').map(|(a, p)| (a, format!("/{p}"))).unwrap_or((rest, "/".into()));
        let mut segments = Vec::new();
        let mut parts = path.split('/').skip(1).peekable();
        while let Some(segment) = parts.next() {
            match segment {
                "." => {
                    if parts.peek().is_none() {
                        segments.push("");
                    }
                }
                ".." => {
                    segments.pop();
                    if parts.peek().is_none() {
                        segments.push("");
                    }
                }
                p => segments.push(p),
            }
        }
        if segments != [""] {
            return Err(());
        }
        let (host, port) = if let Some(v) = authority.strip_prefix('[') {
            let (host, tail) = v.split_once(']').ok_or(())?;
            if !matches!(host.parse::<IpAddr>(), Ok(IpAddr::V6(_))) {
                return Err(());
            }
            (host, if tail.is_empty() { None } else { Some(tail.strip_prefix(':').ok_or(())?) })
        } else {
            if authority.matches(':').count() > 1 {
                return Err(());
            }
            authority.rsplit_once(':').map(|(h, p)| (h, Some(p))).unwrap_or((authority, None))
        };
        if host.is_empty()
            || host.starts_with('.')
            || host.contains("..")
            || host.chars().any(|c| !c.is_alphanumeric() && !matches!(c, '.' | '-' | '_' | ':'))
        {
            return Err(());
        }
        let port = match port {
            Some("") | None => {
                if secure {
                    443
                } else {
                    80
                }
            }
            Some(p) if p.bytes().all(|b| b.is_ascii_digit()) => p.parse::<u16>().map_err(|_| ())?,
            _ => return Err(()),
        };
        let ip = host.parse::<IpAddr>().ok().or_else(|| ipv4_legacy(host).map(IpAddr::V4));
        let loopback = host.eq_ignore_ascii_case("localhost")
            || host.eq_ignore_ascii_case("loopback")
            || ip.is_some_and(|ip| {
                ip.is_loopback() || matches!(ip,IpAddr::V6(v) if v.to_ipv4().is_some_and(|v|v==Ipv4Addr::LOCALHOST))
            });
        if !secure && !loopback {
            return Err(());
        }
        Ok(Self {
            host: ip.map(|v| v.to_string()).unwrap_or_else(|| {
                if host.eq_ignore_ascii_case("loopback") {
                    "localhost".into()
                } else {
                    host.to_lowercase()
                }
            }),
            port,
            secure,
        })
    }
}
fn ipv4_legacy(host: &str) -> Option<Ipv4Addr> {
    let fields: Vec<_> = host.split('.').collect();
    if fields.is_empty() || fields.len() > 4 {
        return None;
    }
    let mut parts = Vec::new();
    for p in fields {
        let v = if p.starts_with("0x") || p.starts_with("0X") {
            u64::from_str_radix(&p[2..], 16).ok()?
        } else if p.starts_with('0') && p.len() > 1 {
            u64::from_str_radix(&p[1..], 8).ok()?
        } else {
            p.parse().ok()?
        };
        parts.push(v);
    }
    let last = *parts.last()?;
    let limit = 1u64 << (8 * (5 - parts.len()));
    if last >= limit {
        return None;
    }
    let mut address = 0u64;
    for p in &parts[..parts.len() - 1] {
        if *p > 255 {
            return None;
        }
        address = address * 256 + p;
    }
    address = (address << (8 * (5 - parts.len()))) | last;
    Some(Ipv4Addr::from(address as u32))
}
#[cfg(windows)]
struct Internet(*mut c_void);
#[cfg(windows)]
impl Drop for Internet {
    fn drop(&mut self) {
        unsafe {
            WinHttpCloseHandle(self.0);
        }
    }
}
#[cfg(windows)]
fn handle(p: *mut c_void) -> Result<Internet> {
    if p.is_null() {
        Err(())
    } else {
        Ok(Internet(p))
    }
}
pub fn post(origin: &Origin, path: &str, key: &str, body: &serde_json::Value) -> Result<(u32, Vec<u8>)> {
    request(origin, path, key, Some(body))
}
pub fn get(origin: &Origin, path: &str, key: &str) -> Result<serde_json::Value> {
    let (200, bytes) = request(origin, path, key, None)? else { return Err(()) };
    serde_json::from_slice(&bytes).map_err(|_| ())
}
#[cfg(windows)]
fn request(origin: &Origin, path: &str, key: &str, body: Option<&serde_json::Value>) -> Result<(u32, Vec<u8>)> {
    unsafe {
        let session = handle(WinHttpOpen(
            wide("Xandurbolte receiver").as_ptr(),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            null(),
            null(),
            0,
        ))?;
        if WinHttpSetTimeouts(session.0, 45000, 45000, 45000, 45000) == 0 {
            return Err(());
        }
        let connection = handle(WinHttpConnect(session.0, wide(&origin.host).as_ptr(), origin.port, 0))?;
        let request = handle(WinHttpOpenRequest(
            connection.0,
            wide(if body.is_some() { "POST" } else { "GET" }).as_ptr(),
            wide(path).as_ptr(),
            null(),
            null(),
            null(),
            if origin.secure { WINHTTP_FLAG_SECURE } else { 0 },
        ))?;
        let flags = WINHTTP_DISABLE_REDIRECTS;
        if WinHttpSetOption(
            request.0,
            WINHTTP_OPTION_DISABLE_FEATURE,
            (&flags as *const u32).cast(),
            size_of::<u32>() as u32,
        ) == 0
        {
            return Err(());
        }
        // An empty key sends no Authorization line (the unauthenticated /api/machine-connect call).
        let auth = if key.is_empty() { String::new() } else { format!("Authorization: Bearer {key}\r\n") };
        let headers = Secret(format!("{auth}Content-Type: application/json; charset=utf-8\r\n"));
        let mut wh = wide(&headers.0);
        let data = body.map(serde_json::to_vec).transpose().map_err(|_| ())?.unwrap_or_default();
        let size = data.len().try_into().map_err(|_| ())?;
        let ptr = if data.is_empty() { null() } else { data.as_ptr().cast() };
        let sent = WinHttpSendRequest(request.0, wh.as_ptr(), (wh.len() - 1) as u32, ptr, size, size, 0);
        for c in &mut wh {
            std::ptr::write_volatile(c, 0);
        }
        if sent == 0 || WinHttpReceiveResponse(request.0, null_mut()) == 0 {
            return Err(());
        }
        let mut status = 0u32;
        let mut size = size_of::<u32>() as u32;
        if WinHttpQueryHeaders(
            request.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            null(),
            (&mut status as *mut u32).cast(),
            &mut size,
            null_mut(),
        ) == 0
        {
            return Err(());
        }
        let mut body = Vec::new();
        loop {
            let mut buffer = [0u8; 8192];
            let mut read = 0;
            if WinHttpReadData(request.0, buffer.as_mut_ptr().cast(), buffer.len() as u32, &mut read) == 0 {
                return Err(());
            }
            if read == 0 {
                break;
            }
            body.extend_from_slice(&buffer[..read as usize]);
        }
        Ok((status, body))
    }
}

// ---------------------------------------------------------------- macOS: /usr/bin/curl

/// One value of a curl config file: in double quotes, with `\` and `"` escaped. A line break cannot be carried
/// (it would start a new setting), so it is refused.
#[cfg_attr(windows, allow(dead_code))]
fn curl_quote(text: &str) -> Result<String> {
    if text.contains(['\n', '\r']) {
        return Err(());
    }
    Ok(format!("\"{}\"", text.replace('\\', "\\\\").replace('"', "\\\"")))
}
/// The whole curl config for one request. Everything, the key included, is given to curl on its standard input
/// (`-K -`), never as a command-line argument (arguments of a program can be listed by other programs).
/// No `location` setting: a redirect is not followed. Proxies follow the environment, as WinHTTP's automatic one.
#[cfg_attr(windows, allow(dead_code))]
fn curl_config(origin: &Origin, path: &str, key: &str, json: &str) -> Result<String> {
    // A body starting with @ would make curl read a file of that name.
    if json.starts_with('@') {
        return Err(());
    }
    let host = if origin.host.contains(':') { format!("[{}]", origin.host) } else { origin.host.clone() };
    let url = format!("{}://{host}:{}{path}", if origin.secure { "https" } else { "http" }, origin.port);
    // Serialized JSON is never empty. An empty body selects GET.
    let method = if json.is_empty() { "GET" } else { "POST" };
    let mut text = format!("url = {}\nrequest = \"{method}\"\n", curl_quote(&url)?);
    // An empty key sends no Authorization line (the unauthenticated /api/machine-connect call).
    if !key.is_empty() {
        text.push_str(&format!("header = {}\n", curl_quote(&format!("Authorization: Bearer {key}"))?));
    }
    text.push_str("header = \"Content-Type: application/json; charset=utf-8\"\n");
    if !json.is_empty() {
        text.push_str(&format!("data-binary = {}\n", curl_quote(json)?));
    }
    // The last line of the output is the status number (after a line break that the body cannot be mistaken for).
    text.push_str("max-time = 45\nconnect-timeout = 45\nproto = \"=https,http\"\nsilent\nshow-error\nwrite-out = \"\\n%{http_code}\"\n");
    Ok(text)
}
/// Splits curl's output (body, a line break, the status number) at the last line break.
#[cfg_attr(windows, allow(dead_code))]
fn split_status(mut output: Vec<u8>) -> Result<(u32, Vec<u8>)> {
    let at = output.iter().rposition(|b| *b == b'\n').ok_or(())?;
    let status = std::str::from_utf8(&output[at + 1..]).map_err(|_| ())?.trim().parse::<u32>().map_err(|_| ())?;
    output.truncate(at);
    Ok((status, output))
}
#[cfg(target_os = "macos")]
fn request(origin: &Origin, path: &str, key: &str, body: Option<&serde_json::Value>) -> Result<(u32, Vec<u8>)> {
    use std::{
        io::Write,
        process::{Command, Stdio},
    };
    // Both can hold a secret (the key; the connect code in a body): overwritten with zeros when dropped.
    let json = Secret(body.map(serde_json::to_string).transpose().map_err(|_| ())?.unwrap_or_default());
    let config = Secret(curl_config(origin, path, key, &json.0)?);
    // -q first: a ~/.curlrc of the user must not change how this call behaves.
    let mut child = Command::new("/usr/bin/curl")
        .args(["-q", "-K", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| ())?;
    {
        let mut stdin = child.stdin.take().ok_or(())?;
        if stdin.write_all(config.0.as_bytes()).is_err() {
            let _ = child.kill();
            let _ = child.wait();
            return Err(());
        }
    }
    let output = child.wait_with_output().map_err(|_| ())?;
    if !output.status.success() {
        return Err(());
    }
    split_status(output.stdout)
}

#[cfg(all(test, target_os = "macos"))] // MACTEST
mod tests {
    use super::*;

    fn origin(text: &str) -> Origin {
        Origin::parse(text).unwrap()
    }
    #[test]
    fn curl_config_escapes_and_keeps_the_key_out_when_empty() {
        let o = origin("https://example.com");
        let text = curl_config(&o, "/api/x", "xbm_KEY", "{\"a\":\"b\\\\c\"}").unwrap();
        assert!(text.contains("url = \"https://example.com:443/api/x\"\n"));
        assert!(text.contains("header = \"Authorization: Bearer xbm_KEY\"\n"));
        assert!(text.contains("data-binary = \"{\\\"a\\\":\\\"b\\\\\\\\c\\\"}\"\n"), "{text}");
        assert!(text.contains("write-out = \"\\n%{http_code}\"\n") && !text.contains("location"));
        assert!(text.contains("proto = \"=https,http\"") && text.contains("max-time = 45"));
        let none = curl_config(&o, "/api/machine-connect", "", "{}").unwrap();
        assert!(!none.contains("Authorization"));
        let v6 = curl_config(&origin("http://[::1]:8788"), "/", "", "{}").unwrap();
        assert!(v6.contains("url = \"http://[::1]:8788/\""));
    }
    #[test]
    fn curl_config_refuses_line_breaks_and_file_bodies() {
        let o = origin("https://example.com");
        assert!(curl_config(&o, "/", "", "{\n}").is_err());
        assert!(curl_config(&o, "/", "k\r", "{}").is_err());
        assert!(curl_config(&o, "/", "", "@/etc/passwd").is_err());
    }
    #[test]
    fn status_is_split_at_the_last_line_break() {
        assert_eq!(split_status(b"{\"a\":1}\n201".to_vec()), Ok((201, b"{\"a\":1}".to_vec())));
        assert_eq!(split_status(b"\n204".to_vec()), Ok((204, Vec::new())));
        assert!(split_status(b"no status".to_vec()).is_err());
        assert!(split_status(b"body\nabc".to_vec()).is_err());
    }
}
