use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use std::{
    io::{BufRead, BufReader, Read, Write},
    process::{Child, Stdio},
    sync::{mpsc, Mutex},
    thread,
};
use uuid::Uuid;

const STALE: &str = "確認の時間が切れたか、内容が変わりました。もう一度お試しください。";
const INVALID: &str = "受け取り役から届いた確認の内容を読み取れませんでした。";
const LIMIT: Duration = Duration::from_secs(300);

type Input = BufReader<std::io::Take<Box<dyn Read + Send>>>;

struct Pipes {
    input: Input,
    output: Box<dyn Write + Send>,
    /// 子が終わったときの番号。
    ended: mpsc::Receiver<Option<i32>>,
}

impl Pipes {
    fn new(
        input: impl Read + Send + 'static,
        output: impl Write + Send + 'static,
        ended: mpsc::Receiver<Option<i32>>,
    ) -> Self {
        let reader: Box<dyn Read + Send> = Box::new(input);
        Self {
            input: BufReader::new(reader.take(connect::OUTPUT_LIMIT + 1)),
            output: Box::new(output),
            ended,
        }
    }
}

/// 受け取り役が落ちて話が途切れたときは、「時間が切れた」でなく、そう言う。
fn blame(ended: &mpsc::Receiver<Option<i32>>, message: String) -> String {
    let code = ended.recv_timeout(Duration::from_secs(1)).ok().flatten();
    connect::crash(code).map_or(message, |why| format!("受け取り役が、{why}。"))
}

// 読み取りや本人確認が止まっても、子の終了を待つ係は止めない。
fn supervise(mut child: Child, stop: mpsc::Receiver<()>, ended: mpsc::Sender<Option<i32>>) {
    let until = Instant::now() + LIMIT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let _ = ended.send(status.code());
                return;
            }
            Ok(None) if Instant::now() < until => {
                if let Err(mpsc::RecvTimeoutError::Timeout) =
                    stop.recv_timeout(Duration::from_millis(100))
                {
                    continue;
                }
            }
            _ => {}
        }
        let _ = child.kill();
        let _ = child.wait();
        return;
    }
}

fn start(op: Op, stop: mpsc::Receiver<()>) -> Result<Pipes, String> {
    let path = if op == Op::Uninstall {
        bundled()?
    } else {
        installed()?
    };
    let mut cmd = Command::new(path);
    connect::hide_window(&mut cmd);
    let mut child = cmd
        .args(["--owner", op.name()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| LAUNCH)?;
    let input = child.stdout.take();
    let output = child.stdin.take();
    let (tell, ended) = mpsc::channel();
    thread::spawn(move || supervise(child, stop, tell));
    Ok(Pipes::new(
        input.ok_or(LAUNCH)?,
        output.ok_or(LAUNCH)?,
        ended,
    ))
}

struct Pending {
    payload: String,
    key_id: String,
    pipes: Pipes,
}

struct Session {
    id: String,
    expires: Instant,
    // 送信側がなくなれば、署名待ちでも子を止める。
    _stop: mpsc::Sender<()>,
    pending: Option<Pending>,
}

#[derive(Default)]
pub struct OwnerState(Mutex<Option<Session>>);

impl OwnerState {
    pub fn clear(&self) {
        if let Ok(mut slot) = self.0.lock() {
            *slot = None;
        }
    }

    fn replace(&self) -> Result<(String, mpsc::Receiver<()>), String> {
        let (tx, rx) = mpsc::channel();
        let id = Uuid::new_v4().to_string();
        *self.0.lock().map_err(|_| STALE)? = Some(Session {
            id: id.clone(),
            expires: Instant::now() + LIMIT,
            _stop: tx,
            pending: None,
        });
        Ok((id, rx))
    }

    fn with<T>(&self, id: &str, f: impl FnOnce(&mut Session) -> T) -> Result<T, String> {
        let mut slot = self.0.lock().map_err(|_| STALE)?;
        if slot.as_ref().is_some_and(|s| Instant::now() >= s.expires) {
            *slot = None;
        }
        let active = slot.as_mut().filter(|s| s.id == id).ok_or(STALE)?;
        Ok(f(active))
    }

    fn take(&self, id: &str) -> Result<Pending, String> {
        self.with(id, |s| s.pending.take())?
            .ok_or_else(|| STALE.into())
    }

    fn finish(&self, id: &str) {
        if let Ok(mut slot) = self.0.lock() {
            if slot.as_ref().is_some_and(|s| s.id == id) {
                *slot = None;
            }
        }
    }
}

impl Drop for OwnerState {
    fn drop(&mut self) {
        self.clear();
    }
}

#[tauri::command]
pub fn owner_cancel(state: tauri::State<'_, OwnerState>) {
    state.clear();
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum Begin {
    Done(SetupOutcome),
    Review(Preview),
}

enum First {
    Done(SetupOutcome),
    Review(Challenge, String),
}

fn read_first(input: &mut impl BufRead, op: Op) -> Result<First, String> {
    let mut line = String::new();
    let mut previous = String::new();
    loop {
        line.clear();
        if input.read_line(&mut line).map_err(|_| INVALID)? == 0 {
            return Err(STALE.into());
        }
        let text = line.trim_end_matches(['\r', '\n']);
        if let Some(encoded) = text.strip_prefix("CHALLENGE ") {
            let bytes = URL_SAFE_NO_PAD.decode(encoded).map_err(|_| INVALID)?;
            // 署名するのは、ここで確かめて画面に要約を出した、この文そのもの。
            let payload = String::from_utf8(bytes).map_err(|_| INVALID)?;
            let challenge = Challenge::parse(&payload, op)?;
            return Ok(First::Review(challenge, payload));
        }
        if text.starts_with("RESULT=") {
            return connect::parse_setup_output(&format!("{previous}\n{text}"))
                .map(First::Done)
                .ok_or_else(|| INVALID.into());
        }
        if !text.trim().is_empty() {
            previous = text.to_owned();
        }
    }
}

async fn prepare(
    state: &OwnerState,
    id: &str,
    op: Op,
    stop: mpsc::Receiver<()>,
) -> Result<Begin, String> {
    let (pipes, first) = tauri::async_runtime::spawn_blocking(move || {
        let mut pipes = start(op, stop)?;
        let first =
            read_first(&mut pipes.input, op).map_err(|message| blame(&pipes.ended, message))?;
        if pipes.input.get_ref().limit() == 0 {
            return Err(INVALID.into());
        }
        Ok::<_, String>((pipes, first))
    })
    .await
    .map_err(|_| LAUNCH)??;
    state.with(id, |_| ())?;
    match first {
        First::Done(result) => Ok(Begin::Done(result)),
        First::Review(challenge, payload) => {
            let key = sign::hello::run(false, None)
                .await?
                .ok_or("署名の鍵がありません。")?
                .key;
            let key_id = sign::key_id(&key);
            let preview = challenge.preview(id, &key_id);
            state.with(id, |s| {
                s.pending = Some(Pending {
                    payload,
                    key_id,
                    pipes,
                })
            })?;
            Ok(Begin::Review(preview))
        }
    }
}

#[tauri::command]
pub async fn owner_begin(app: AppHandle, op: Op) -> Result<Begin, String> {
    let state = app.state::<OwnerState>();
    let (id, stop) = state.replace()?;
    let result = prepare(&state, &id, op, stop).await;
    if !matches!(result, Ok(Begin::Review(_))) {
        state.finish(&id);
    }
    match &result {
        Ok(Begin::Review(_)) => {}
        Ok(Begin::Done(out)) => note_outcome(&app, op.name(), &Ok(out.clone())),
        Err(message) => note(&app, op.name(), message),
    }
    result
}

fn send(mut pipes: Pipes, signature: String) -> Result<SetupOutcome, String> {
    writeln!(pipes.output, "SIGNATURE {signature}")
        .map_err(|_| blame(&pipes.ended, STALE.into()))?;
    drop(pipes.output);
    let mut result = String::new();
    pipes
        .input
        .read_to_string(&mut result)
        .map_err(|_| INVALID)?;
    if pipes.input.get_ref().limit() == 0 {
        return Err(INVALID.into());
    }
    connect::parse_setup_output(&result).ok_or_else(|| blame(&pipes.ended, STALE.into()))
}

async fn confirm(state: &OwnerState, id: &str, pending: Pending) -> Result<SetupOutcome, String> {
    let signed = match sign::hello::run(false, Some(pending.payload)).await {
        Err(message) if message == sign::hello::CANCELED => {
            return Ok(connect::failure("canceled", &message));
        }
        result => result?.ok_or(STALE)?,
    };
    if sign::key_id(&signed.key) != pending.key_id {
        return Err(STALE.into());
    }
    let signature = signed.signature.ok_or(STALE)?;
    state.with(id, |_| ())?;
    tauri::async_runtime::spawn_blocking(move || send(pending.pipes, signature))
        .await
        .map_err(|_| STALE)?
}

#[tauri::command]
pub async fn owner_confirm(app: AppHandle, id: String) -> Result<SetupOutcome, String> {
    let state = app.state::<OwnerState>();
    let pending = state.take(&id)?;
    let result = confirm(&state, &id, pending).await;
    state.finish(&id);
    note_outcome(&app, "owner", &result);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn sample() -> serde_json::Value {
        serde_json::json!({
            "v": 1, "kind": "owner", "op": "protect", "account_id": "A", "machine_id": "M", "nonce": "例", "at": "T",
            "settings": {"require_signature": true, "unsigned_box": false, "unsigned_check": "strict", "vouch": true,
                "merge_config_changes": false, "team_goals": false, "signers": [{"key_id": "a".repeat(64), "name": "端末"}]}
        })
    }

    fn first(value: serde_json::Value) -> Result<First, String> {
        read_first(
            &mut Cursor::new(format!(
                "CHALLENGE {}\r\n",
                URL_SAFE_NO_PAD.encode(value.to_string())
            )),
            Op::Protect,
        )
    }

    #[test]
    fn 本文は変えずに保持して確認用の欄だけを返す() {
        let First::Review(challenge, payload) = first(sample()).unwrap() else {
            panic!()
        };
        assert!(payload == sample().to_string());
        let preview = challenge.preview("id", &"a".repeat(64));
        let shown = serde_json::to_value(preview).unwrap();
        assert_eq!(shown["signers"][0]["name"], "端末");
        for field in ["nonce", "payload", "key_id", "signature", "machine_id"] {
            assert!(shown.get(field).is_none());
            assert!(shown["signers"][0].get(field).is_none());
        }
    }

    #[test]
    fn 別の操作や知らない欄や長すぎる文を断る() {
        for (field, bad) in [
            ("v", 2.into()),
            ("op", "uninstall".into()),
            ("kind", "request".into()),
            ("extra", true.into()),
            ("at", "字".repeat(20_001).into()),
            ("machine_id", "".into()),
        ] {
            let mut value = sample();
            value[field] = bad;
            assert!(first(value).is_err());
        }
        for (field, bad) in [
            ("extra", true.into()),
            ("unsigned_check", "loose".into()),
            ("vouch", serde_json::Value::Null),
        ] {
            let mut value = sample();
            value["settings"][field] = bad;
            assert!(first(value).is_err());
        }
        let mut nested = sample();
        nested["settings"]["signers"][0]["extra"] = true.into();
        assert!(first(nested).is_err());
        // 符号にしていない文は、前の形でも受け付けない。
        let plain = format!("CHALLENGE {}\n", sample());
        assert!(read_first(&mut Cursor::new(plain), Op::Protect).is_err());
    }

    #[test]
    fn 確認のない結果と署名後の結果を読む() {
        let first = read_first(&mut Cursor::new("RESULT=OK\r\n"), Op::Uninstall).unwrap();
        assert!(matches!(first, First::Done(out) if out.ok));
        let pipes = Pipes::new(
            Cursor::new("取り消しました。\nRESULT=NG canceled\n"),
            Vec::new(),
            mpsc::channel().1,
        );
        let out = send(pipes, String::new()).unwrap();
        assert!(!out.ok && out.reason == "canceled");
        // 答えの前に受け取り役が落ちた（0xC0000005）。ほかの終わり方は、今までの文のまま。
        for (code, crashed) in [(Some(-1073741819), true), (Some(1), false), (None, false)] {
            let (tell, ended) = mpsc::channel();
            tell.send(code).unwrap();
            let text = send(Pipes::new(std::io::empty(), Vec::new(), ended), String::new())
                .err()
                .unwrap();
            assert_eq!(text.contains("途中で落ちました（0xC0000005）"), crashed);
            assert_eq!(text == STALE, !crashed);
        }
    }

    #[test]
    fn 表示した一件だけ一度使えて取り消しと次の操作で子に終了を知らせる() {
        let state = OwnerState::default();
        let (old, stop) = state.replace().unwrap();
        let (id, cancel) = state.replace().unwrap();
        assert!(matches!(
            stop.try_recv(),
            Err(mpsc::TryRecvError::Disconnected)
        ));
        state
            .with(&id, |s| {
                s.pending = Some(Pending {
                    payload: String::new(),
                    key_id: String::new(),
                    pipes: Pipes::new(std::io::empty(), std::io::sink(), mpsc::channel().1),
                })
            })
            .unwrap();
        assert!(state.take(&old).is_err());
        state.finish(&old);
        assert!(state.take(&id).is_ok());
        assert!(state.take(&id).is_err());
        state.clear();
        assert!(matches!(
            cancel.try_recv(),
            Err(mpsc::TryRecvError::Disconnected)
        ));
        assert!(state.with(&id, |_| ()).is_err());
    }
}
