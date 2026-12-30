#[derive(Clone)]
pub struct HelloKey {
    pub n: String,
    pub e: String,
}

pub enum Found {
    Key(HelloKey),
    None,
    Unavailable,
}

pub use platform::key;
#[cfg(any(not(test), feature = "insecure-test-hello"))]
pub use platform::sign;

#[cfg(all(target_os = "macos", not(feature = "insecure-test-hello")))]
mod platform {
    use super::*;
    pub fn key() -> Found {
        Found::Unavailable
    }
    #[cfg(not(test))]
    pub fn sign(_: &str) -> Result<String, &'static str> {
        Err("hello-unavailable")
    }
}

#[cfg(all(windows, not(feature = "insecure-test-hello")))]
mod platform {
    use super::*;
    use crate::signing::encode;
    use std::sync::OnceLock;
    use windows::{
        core::{Result as WinResult, HSTRING},
        Security::{
            Credentials::{KeyCredential, KeyCredentialManager as Manager, KeyCredentialStatus as Status},
            Cryptography::{Core::CryptographicPublicKeyBlobType, CryptographicBuffer},
        },
        Win32::System::{
            Com::CoIncrementMTAUsage,
            WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED},
        },
    };

    /// The key the desktop app makes and signs requests with (desktop/src-tauri/src/sign/hello.rs).
    const NAME: &str = "Xandurbolte 依頼の署名";
    const FAILED: &str = "hello-unavailable";

    fn open() -> Result<KeyCredential, &'static str> {
        let supported = Manager::IsSupportedAsync()
            .and_then(|op| op.join())
            .map_err(|_| FAILED)?;
        if !supported {
            return Err(FAILED);
        }
        let result = Manager::OpenAsync(&HSTRING::from(NAME))
            .and_then(|op| op.join())
            .map_err(|_| FAILED)?;
        match result.Status().map_err(|_| FAILED)? {
            Status::Success => result.Credential().map_err(|_| FAILED),
            Status::NotFound => Err("no-hello-key"),
            _ => Err(FAILED),
        }
    }

    /// The windows crate remembers the entry points of the Windows parts for the life of the process. After the last
    /// `RoUninitialize` Windows unloads those parts, and the next read jumped into the hole (0xc0000005): so they are
    /// held once and never given back.
    fn hold() -> Result<(), &'static str> {
        static HELD: OnceLock<()> = OnceLock::new();
        if HELD.get().is_none() {
            unsafe { CoIncrementMTAUsage() }.map_err(|_| FAILED)?;
            let _ = HELD.set(());
        }
        Ok(())
    }

    fn with_key<T>(f: impl FnOnce(KeyCredential) -> WinResult<T>) -> Result<T, &'static str> {
        hold()?;
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(|_| FAILED)?;
        let result = open().and_then(|key| f(key).map_err(|_| FAILED));
        unsafe { RoUninitialize() };
        result
    }

    fn parse(data: &[u8]) -> Option<HelloKey> {
        if data.len() < 24 || &data[..4] != b"RSA1" {
            return None;
        }
        let len = |i| u32::from_le_bytes(data[i..i + 4].try_into().unwrap()) as usize;
        let (e, n) = (len(8), len(12));
        if e > 8 || n > 513 || data.len() != 24 + e + n {
            return None;
        }
        let uint = |bytes: &[u8]| encode(&bytes[bytes.iter().position(|&b| b != 0).unwrap_or(bytes.len())..]);
        Some(HelloKey {
            n: uint(&data[24 + e..]),
            e: uint(&data[24..24 + e]),
        })
    }

    pub fn key() -> Found {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let value = with_key(|key| {
                let blob = key.RetrievePublicKeyWithBlobType(CryptographicPublicKeyBlobType::BCryptPublicKey)?;
                let mut bytes = windows::core::Array::new();
                CryptographicBuffer::CopyToByteArray(&blob, &mut bytes)?;
                Ok(parse(&bytes))
            });
            let _ = tx.send(match value {
                Ok(Some(key)) => Found::Key(key),
                Err("no-hello-key") => Found::None,
                _ => Found::Unavailable,
            });
        });
        rx.recv_timeout(std::time::Duration::from_secs(10))
            .unwrap_or(Found::Unavailable)
    }

    #[cfg(not(test))]
    pub fn sign(text: &str) -> Result<String, &'static str> {
        let result = with_key(|key| {
            let buf = CryptographicBuffer::CreateFromByteArray(text.as_bytes())?;
            let op = key.RequestSignAsync(&buf)?.join()?;
            if op.Status()? != Status::Success {
                return Ok(None);
            }
            let mut bytes = windows::core::Array::new();
            CryptographicBuffer::CopyToByteArray(&op.Result()?, &mut bytes)?;
            Ok(Some(encode(&bytes)))
        })?;
        result.ok_or("canceled")
    }
}

#[cfg(feature = "insecure-test-hello")]
mod platform {
    use super::*;
    use crate::{signing::encode, util::suffix};
    use ring::{
        rand::SystemRandom,
        signature::{KeyPair, RsaKeyPair, RSA_PKCS1_SHA256},
    };
    use std::{fs, path::PathBuf};

    fn pair(signing: bool) -> Result<RsaKeyPair, &'static str> {
        let path = PathBuf::from(std::env::var_os("XB_TEST_HELLO_KEY").ok_or("hello-unavailable")?);
        if !suffix(&path, ".created").is_file() {
            return Err("no-hello-key");
        }
        if signing && suffix(&path, ".cancel").exists() {
            return Err("canceled");
        }
        let der = fs::read(path).map_err(|_| "hello-unavailable")?;
        RsaKeyPair::from_pkcs8(&der).map_err(|_| "hello-unavailable")
    }

    pub fn key() -> Found {
        let pair = match pair(false) {
            Ok(pair) => pair,
            Err("no-hello-key") => return Found::None,
            _ => return Found::Unavailable,
        };
        // ring emits PKCS#1, a sequence of the modulus and exponent.
        let der = pair.public_key().as_ref();
        let component = |data: &[u8]| -> Option<(usize, usize)> {
            let extra = match *data.get(1)? {
                0x81 => 1,
                0x82 => 2,
                _ => 0,
            };
            let len = data
                .get(1..2 + extra)?
                .iter()
                .skip(usize::from(extra != 0))
                .fold(0usize, |n, b| n * 256 + usize::from(*b));
            Some((2 + extra, len))
        };
        let parse = || {
            let (offset, _) = component(der)?;
            let (head, len) = component(der.get(offset..)?)?;
            let end = offset + head + len;
            let n = der.get(offset + head..end)?;
            let (head, len) = component(der.get(end..)?)?;
            let e = der.get(end + head..end + head + len)?;
            Some(HelloKey {
                n: encode(n.strip_prefix(&[0]).unwrap_or(n)),
                e: encode(e),
            })
        };
        parse().map_or(Found::Unavailable, Found::Key)
    }

    pub fn sign(text: &str) -> Result<String, &'static str> {
        let pair = pair(true)?;
        let mut sig = vec![0; pair.public().modulus_len()];
        pair.sign(&RSA_PKCS1_SHA256, &SystemRandom::new(), text.as_bytes(), &mut sig)
            .map_err(|_| "canceled")?;
        Ok(encode(&sig))
    }
}

#[cfg(all(test, windows, not(feature = "insecure-test-hello")))]
mod tests {
    use super::*;

    /// The real Windows Hello, not the fake one of the other tests. Reading the public key asks the user nothing.
    /// The receiver reads it on every poll: 0.6.0 crashed on the second read of a process (0xc0000005).
    #[test]
    fn the_real_key_can_be_read_again_in_one_process() {
        let read = || match key() {
            Found::Key(key) => format!("{}:{}", key.n, key.e),
            Found::None => "none".into(),
            Found::Unavailable => "unavailable".into(),
        };
        let first = read();
        for _ in 0..5 {
            assert!(read() == first);
        }
        println!("real key: {}", first.contains(':'));
    }
}
