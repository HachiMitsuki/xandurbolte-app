//! Windows Hello の操作はすべて spawn_blocking の中で完結させる。
#[cfg(any(windows, test))]
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

pub struct PublicKey {
    pub n: String,
    pub e: String,
}

#[cfg(any(windows, test))]
const INVALID: &str = "Windows Hello の鍵の見本を読み取れませんでした。";

/// BCRYPT_RSAKEY_BLOB のヘッダーはリトルエンディアン、直後の e と n はビッグエンディアン。
#[cfg(any(windows, test))]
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

#[cfg(windows)]
mod platform {
    use super::*;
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
        Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED},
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
            Status::UserCanceled => Err("Windows Hello の確認を取り消しました。".into()),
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

    pub(super) fn run(create: bool, payload: Option<String>) -> Result<Option<Outcome>, String> {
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

#[cfg(windows)]
pub async fn run(create: bool, payload: Option<String>) -> Result<Option<Outcome>, String> {
    tauri::async_runtime::spawn_blocking(move || platform::run(create, payload))
        .await
        .map_err(|_| "Windows Hello の処理を終えられませんでした。".to_string())?
}

#[cfg(not(windows))]
pub async fn run(_: bool, _: Option<String>) -> Result<Option<Outcome>, String> {
    Err("この端末では署名できません".into())
}

#[cfg(test)]
mod tests {
    use super::*;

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
