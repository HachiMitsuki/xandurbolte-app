//! Windows Hello の操作はすべて spawn_blocking の中で完結させる。
#[cfg(any(windows, test, feature = "insecure-local-test"))]
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

pub(crate) const CANCELED: &str = "Windows Hello の確認を取り消しました。";

pub struct PublicKey {
    pub n: String,
    pub e: String,
}

#[cfg(any(windows, test, feature = "insecure-local-test"))]
const INVALID: &str = "Windows Hello の鍵の見本を読み取れませんでした。";

/// BCRYPT_RSAKEY_BLOB のヘッダーはリトルエンディアン、直後の e と n はビッグエンディアン。
#[cfg(any(all(windows, not(feature = "insecure-local-test")), test))]
fn public_key(blob: &[u8]) -> Result<PublicKey, String> {
    fn encode(bytes: &[u8]) -> Result<String, String> {
        let start = bytes.iter().position(|&b| b != 0).ok_or(INVALID)?;
        Ok(URL_SAFE_NO_PAD.encode(&bytes[start..]))
    }

    if blob.len() < 24 || &blob[..4] != b"RSA1" || blob[16..24] != [0; 8] {
        return Err(INVALID.into());
    }
    let field = |offset| u32::from_le_bytes(blob[offset..offset + 4].try_into().unwrap()) as usize;
    let (bits, e_len, n_len) = (field(4), field(8), field(12));
    let data = &blob[24..];
    if e_len > data.len() || n_len != data.len() - e_len || bits.div_ceil(8) != n_len {
        return Err(INVALID.into());
    }
    let (e, n) = data.split_at(e_len);
    Ok(PublicKey {
        n: encode(n)?,
        e: encode(e)?,
    })
}

#[cfg(all(windows, not(feature = "insecure-local-test")))]
mod platform {
    use super::*;
    use std::sync::OnceLock;
    use windows::{
        core::{Array, HSTRING},
        Security::{
            Credentials::{
                KeyCredentialCreationOption, KeyCredentialManager, KeyCredentialRetrievalResult,
                KeyCredentialStatus as Status,
            },
            Cryptography::{Core::CryptographicPublicKeyBlobType, CryptographicBuffer},
        },
        Storage::Streams::IBuffer,
        Win32::System::{
            Com::CoIncrementMTAUsage,
            WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED},
        },
    };

    const NAME: &str = "Xandurbolte 依頼の署名";
    const UNAVAILABLE: &str =
        "Windows Hello を使えません。Windows の設定でサインイン方法を確かめてください。";

    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            // SAFETY: RoInitialize が成功した同じスレッドで、一度だけ解放する。
            unsafe { RoUninitialize() }
        }
    }

    fn win<T>(result: windows::core::Result<T>) -> Result<T, String> {
        result.map_err(|_| UNAVAILABLE.to_string())
    }

    fn check(status: Status) -> Result<(), String> {
        match status {
            Status::Success => Ok(()),
            Status::UserCanceled => Err(CANCELED.into()),
            Status::UserPrefersPassword => Err("Windows Hello で本人確認をしてください。".into()),
            Status::SecurityDeviceLocked => {
                Err("鍵がロックされています。しばらく待ってからやり直してください。".into())
            }
            _ => Err(UNAVAILABLE.into()),
        }
    }

    fn open(name: &HSTRING) -> Result<KeyCredentialRetrievalResult, String> {
        win(win(KeyCredentialManager::OpenAsync(name))?.join())
    }

    fn bytes(buffer: &IBuffer) -> Result<Array<u8>, String> {
        let mut result = Array::new();
        win(CryptographicBuffer::CopyToByteArray(buffer, &mut result))?;
        Ok(result)
    }

    /// windows クレートは部品の入口を覚え続けるので、最後の RoUninitialize で部品が片付くと、次に使うときに
    /// 0xc0000005 で落ちる（受け取り役 0.6.0 で起きた）。1 回だけ押さえて、アプリが終わるまで放さない。
    fn hold() -> Result<(), String> {
        static HELD: OnceLock<()> = OnceLock::new();
        if HELD.get().is_none() {
            // SAFETY: 使っている数を 1 つ増やすだけ。返る印は、放さないので捨てる。
            win(unsafe { CoIncrementMTAUsage() })?;
            let _ = HELD.set(());
        }
        Ok(())
    }

    pub(super) fn run(create: bool, payload: Option<String>) -> Result<Option<Outcome>, String> {
        hold()?;
        // SAFETY: この同期処理の間だけワーカーを WinRT 用に初期化する。
        win(unsafe { RoInitialize(RO_INIT_MULTITHREADED) })?;
        let _apartment = Apartment;
        if !win(win(KeyCredentialManager::IsSupportedAsync())?.join())? {
            return Err(UNAVAILABLE.into());
        }
        let name = HSTRING::from(NAME);
        let mut result = open(&name)?;
        if win(result.Status())? == Status::NotFound {
            if !create {
                return Ok(None);
            }
            result = win(win(KeyCredentialManager::RequestCreateAsync(
                &name,
                KeyCredentialCreationOption::FailIfExists,
            ))?
            .join())?;
            if win(result.Status())? == Status::CredentialAlreadyExists {
                result = open(&name)?;
            }
        }
        check(win(result.Status())?)?;
        let credential = win(result.Credential())?;
        let buffer = win(credential
            .RetrievePublicKeyWithBlobType(CryptographicPublicKeyBlobType::BCryptPublicKey))?;
        let key = public_key(&bytes(&buffer)?)?;
        // 見本を取ったのと同じ鍵で、JSON の UTF-8 をそのまま渡す。
        let signature = if let Some(text) = payload {
            let input = win(CryptographicBuffer::CreateFromByteArray(text.as_bytes()))?;
            let signed = win(win(credential.RequestSignAsync(&input))?.join())?;
            check(win(signed.Status())?)?;
            let data = bytes(&win(signed.Result())?)?;
            if data.is_empty() {
                return Err("Windows Hello から署名を受け取れませんでした。".into());
            }
            Some(URL_SAFE_NO_PAD.encode(&*data))
        } else {
            None
        };
        Ok(Some(Outcome { key, signature }))
    }
}

pub struct Outcome {
    pub key: PublicKey,
    pub signature: Option<String>,
}

#[cfg(feature = "insecure-local-test")]
mod platform {
    use super::*;
    use ring::{
        rand::SystemRandom,
        signature::{KeyPair, RsaKeyPair, RSA_PKCS1_SHA256},
    };
    use std::{fs, path::PathBuf};

    // ring が検証して書き出した公開部分（PKCS#1）の整数だけを使う。
    fn components(der: &[u8]) -> Option<PublicKey> {
        fn field(input: &mut &[u8], tag: u8) -> Option<Vec<u8>> {
            let [kind, len, rest @ ..] = *input else {
                return None;
            };
            if *kind != tag {
                return None;
            }
            let (length, data) = match (*len, rest) {
                (0x82, [a, b, data @ ..]) => (u16::from_be_bytes([*a, *b]) as usize, data),
                (0x81, [a, data @ ..]) => (*a as usize, data),
                (n @ 0..=127, data) => (n as usize, data),
                _ => return None,
            };
            let (value, rest) = data.split_at_checked(length)?;
            *input = rest;
            Some(value.to_vec())
        }
        let sequence = field(&mut &der[..], 0x30)?;
        let mut fields = sequence.as_slice();
        let mut integer = || {
            let bytes = field(&mut fields, 2)?;
            Some(URL_SAFE_NO_PAD.encode(bytes.strip_prefix(&[0]).unwrap_or(&bytes)))
        };
        Some(PublicKey {
            n: integer()?,
            e: integer()?,
        })
    }

    pub(super) fn run(create: bool, payload: Option<String>) -> Result<Option<Outcome>, String> {
        let path = std::env::var_os("XB_TEST_HELLO_KEY").ok_or("Windows Hello を使えません。")?;
        let marker = |suffix: &str| {
            let mut name = path.clone();
            name.push(suffix);
            PathBuf::from(name)
        };
        if (create || payload.is_some()) && marker(".cancel").exists() {
            return Err(CANCELED.into());
        }
        let pair =
            RsaKeyPair::from_pkcs8(&fs::read(&path).map_err(|_| INVALID)?).map_err(|_| INVALID)?;
        let created = marker(".created");
        if !created.is_file() {
            if !create {
                return Ok(None);
            }
            fs::File::create_new(created).map_err(|_| INVALID)?;
        }
        let key = components(pair.public_key().as_ref()).ok_or(INVALID)?;
        let signature = if let Some(text) = payload {
            let mut bytes = vec![0; pair.public().modulus_len()];
            pair.sign(
                &RSA_PKCS1_SHA256,
                &SystemRandom::new(),
                text.as_bytes(),
                &mut bytes,
            )
            .map_err(|_| "署名できませんでした。")?;
            Some(URL_SAFE_NO_PAD.encode(bytes))
        } else {
            None
        };
        Ok(Some(Outcome { key, signature }))
    }
}

#[cfg(any(windows, feature = "insecure-local-test"))]
pub async fn run(create: bool, payload: Option<String>) -> Result<Option<Outcome>, String> {
    tauri::async_runtime::spawn_blocking(move || platform::run(create, payload))
        .await
        .map_err(|_| "Windows Hello の処理を終えられませんでした。".to_string())?
}

#[cfg(not(any(windows, feature = "insecure-local-test")))]
pub async fn run(_: bool, _: Option<String>) -> Result<Option<Outcome>, String> {
    Err("この端末では署名できません".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 本物の Windows Hello。公開の鍵を読むだけなので、本人には何も聞かない。
    #[cfg(all(windows, not(feature = "insecure-local-test")))]
    #[test]
    fn 本物の鍵を同じプログラムの中で何度も読める() {
        let read = || match platform::run(false, None) {
            Ok(Some(out)) => format!("{}:{}", out.key.n, out.key.e),
            Ok(None) => "none".into(),
            Err(message) => message,
        };
        let first = read();
        for _ in 0..5 {
            assert!(read() == first);
        }
        println!("本物の鍵: {}", first.contains(':'));
    }

    #[test]
    fn 見本の先頭のゼロだけを外して順序を保つ() {
        let mut blob = b"RSA1".to_vec();
        for value in [32u32, 4, 4, 0, 0] {
            blob.extend(value.to_le_bytes());
        }
        blob.extend([0, 1, 0, 1, 0, 255, 254, 0]);
        let key = public_key(&blob).unwrap();
        assert_eq!(key.e, "AQAB");
        assert_eq!(key.n, "__4A");
        for len in 0..blob.len() {
            assert!(public_key(&blob[..len]).is_err());
        }
        blob[8..12].fill(255);
        assert!(public_key(&blob).is_err());
        blob[8..12].copy_from_slice(&4u32.to_le_bytes());
        blob[3] = b'2';
        assert!(public_key(&blob).is_err());
    }
}
