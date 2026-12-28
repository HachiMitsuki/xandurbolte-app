use crate::{
    check, claude, codex,
    http::{self, Origin},
    inapp, runs, safebox, sessions, signing,
    util::*,
    vouch, winapi, worktree,
};
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

pub const STOPPED: &str = "Receiver stopped; check configuration or running instance.";
/// 依頼のあとに会話を Claude のデスクトップアプリで開き、receiver.log に残す文を返す。
/// アプリが無いと判断したら開かない（開くと Windows が「アプリの選択」やエラーの窓を出し、依頼のたびに人が閉じることになる）。
pub fn open_in_desktop(installed: impl FnOnce() -> bool, open: impl FnOnce() -> Result<()>) -> &'static str {
    if !installed() {
        "Desktop app not installed; not opened."
    } else if open().is_ok() {
        "Opened in desktop app."
    } else {
        "Desktop app open failed."
    }
}
pub struct Log {
    path: PathBuf,
    pub last: Instant,
    pub revision: u64,
}
impl Log {
    pub fn new(dir: &Path) -> Self {
        Self { path: dir.join("receiver.log"), last: Instant::now(), revision: 0 }
    }
    pub fn write(&mut self, message: &'static str) {
        // This allowlist is the only entry to receiver.log; no dynamic data is accepted.
        if !matches!(
            message,
            STOPPED
                | "Finish sent."
                | "Finish rejected; protected result archived."
                | "Finish unavailable; will retry."
                | "Finish connection failed; will retry."
                | "No request."
                | "Claim rejected."
                | "Request started."
                | "Request finished; result saved."
                | "Cycle failed."
                | "Desktop run unavailable; running headless."
                | "Desktop runs file unreadable; set aside."
                | "Desktop run finished."
                | "Remote run unavailable; running headless."
                | "Remote run watching."
                | "Kept console closed."
                | "In-app listener not running; using the usual way."
                | "In-app run triggered."
                | "In-app run unavailable; using the usual way."
                | "In-app run not taken; using the usual way."
                | "In-app job taken."
                | "In-app reply sent."
                | "Opened in desktop app."
                | "Desktop app not installed; not opened."
                | "Desktop app open failed."
                | "Heartbeat failed."
                | "At capacity."
                | "Already watched; not started again."
                | "Check passed."
                | "Check failed; asking for a fix."
                | "Check failed."
                | "Box run started."
                | "Box run unavailable; not started."
                | "Box run finished."
                | "Vouch window started."
                | "Vouch window stopped."
                | "Vouch window unavailable."
                | "Vouch does not match; left for signing."
                | "Vouched request taken."
                | worktree::LOG_READY
                | worktree::LOG_MERGED
                | worktree::LOG_CONFLICT
                | worktree::LOG_KEPT
                | worktree::LOG_CLEANED
                | worktree::LOG_LEFT
                | worktree::LOG_HELD
        ) {
            return;
        }
        self.last = Instant::now();
        self.revision = self.revision.wrapping_add(1);
        let line = format!("{} {message}\r\n", utc_now());
        let _ = (|| -> std::io::Result<()> {
            if fs::metadata(&self.path).is_ok_and(|m| m.len() + line.len() as u64 > 1048576) {
                fs::write(&self.path, b"")?;
            }
            OpenOptions::new().create(true).append(true).open(&self.path)?.write_all(line.as_bytes())
        })();
    }
}
/// How many requests this PC runs at once. No limit since 2026-12-18 (はちみつき decided that usage and the load of
/// the PC do not matter; stage 3 of 2026-12-17 had 2 by default): each request in a hidden console runs in its own
/// worktree (worktree.rs), so requests of the same repository no longer change the same files. A PC whose requests
/// share something there is only one of (a browser, the GPU, the screen) can still set `max_parallel` (1 or more).
pub fn limit(config: &Record) -> Option<u64> {
    config.get("max_parallel").and_then(Value::as_u64).filter(|n| *n >= 1)
}
/// The capacity sent to the server with every claim and heartbeat. The server takes 1 to 3 and tells "full" only
/// below 3, so a PC without a limit sends 3 (= 3 or more) and a limit above 3 is sent as 3 too.
pub fn capacity(config: &Record) -> u64 {
    limit(config).map_or(3, |n| n.min(3))
}
/// True when this PC already watches as many requests as its `max_parallel`; it then does not claim another.
/// Without a limit it never is.
pub fn at_capacity(running: usize, limit: Option<u64>) -> bool {
    limit.is_some_and(|n| running as u64 >= n)
}
/// The claim body: how many requests this PC is running now and its capacity. The server yields a request
/// meant for any PC to a free PC when this one is already running something. `unsigned_box`: this PC runs requests
/// without a signature in the box (safebox.rs); said only when it does, so nothing changes for the other PCs.
pub fn claim_body(running: usize, capacity: u64, unsigned_box: bool, receiving: bool) -> Value {
    let mut body = json!({"running": running.min(99), "capacity": capacity});
    if unsigned_box {
        body["box"] = json!(true);
    }
    if receiving {
        body["vouch"] = json!(true);
    }
    body
}
/// The heartbeat body: the requests this PC still watches (their lease moves 15 minutes ahead) and its load.
pub fn heartbeat_body(ids: &[&str], running: usize, capacity: u64, unsigned_box: bool, receiving: bool) -> Value {
    let ids: Vec<&str> = ids.iter().copied().filter(|id| uuid(id)).take(20).collect();
    let mut body = claim_body(running, capacity, unsigned_box, receiving);
    body["ids"] = json!(ids);
    body
}
/// Sends one heartbeat. A server without the endpoint (404, before stage 2) is not a failure.
fn send_heartbeat(origin: &Origin, key: &str, body: &Value) -> bool {
    matches!(http::post(origin, "/api/machine/heartbeat", key, body), Ok((200 | 404, _)))
}
/// What a heartbeat must carry while the loop blocks on one request (a headless run up to an hour, a check
/// command up to 10 minutes): every request this PC watches AND the blocking one (a headless run is not in
/// desktop-runs.json). Until 2026-12-17 the headless side thread sent only the blocking request, so a run in a
/// hidden console lost its lease after 15 minutes and the inbox called a healthy request stale (Codex review
/// of stage 2). Empty ids are dropped and each id is sent once.
pub fn beat_ids(watched: &[String], blocking: &str) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for id in watched.iter().map(String::as_str).chain(std::iter::once(blocking)) {
        if !id.is_empty() && !ids.iter().any(|known| known == id) {
            ids.push(id.to_owned());
        }
    }
    ids
}
/// True while a run waits to be told apart by its new conversation in a way that needs every other new
/// conversation to belong to someone else: a desktop or in-app run takes the first new conversation of its folder
/// (`runs::find_session`), so no request is claimed meanwhile. A run in a hidden console is told apart by the
/// process tree of its own console (`update_remote`), so it does not hold claims back (2026-12-21: before, each
/// new run held the next claim for a minute). A box run reports its conversation itself (safebox.rs).
pub fn waits_for_session(running: &[Record]) -> bool {
    running.iter().any(|r| s(r, "session").is_empty() && !matches!(s(r, "kind"), "remote" | "box"))
}
/// One answer of the server to a claim.
pub enum Claimed {
    /// 204: no request waits.
    Nothing,
    /// Any other status than 200 and 204.
    Rejected,
    /// 200: a request (it has a string id).
    Request(Record),
}
/// What `claim_while_room` needs from the receiver. A trait so the loop is tested without a server or a Claude.
pub trait Claims {
    /// Asks the server for one request; `running` (the requests this PC watches now) goes with the claim.
    fn claim(&mut self, running: usize) -> Result<Claimed>;
    /// Starts a claimed request (its signature is checked first). Ok(false) ends the cycle (a result could not be sent).
    fn start(&mut self, request: Record, watched: &[String]) -> Result<bool>;
    /// The requests this PC watches now (desktop-runs.json).
    fn watched(&mut self) -> Result<Vec<Record>>;
    /// Keeps the leases of the watched requests alive (at most every 50 seconds).
    fn beat(&mut self, running: &[Record]);
    /// Writes a line of receiver.log.
    fn note(&mut self, line: &'static str);
}
/// The claims of one cycle: one request after another while this PC has room (2026-12-21, goal
/// 9e3aec3a-8f06-4864-b52e-1bb6cde63d71). Before, a cycle claimed one request and the next claim came 60 seconds
/// after the last log line (`wait`), so requests sent together started a minute apart each. The claims stop when
/// - this PC watches as many requests as its `max_parallel` (`At capacity.`) or nothing waits (`No request.`);
///   the log line keeps the one-minute rhythm of `wait` (it waits 60 seconds after the last log line);
/// - the server hands out a request this PC already watches: it is never started a second time;
/// - the request just started is not watched afterwards (it ran headless and is done, its signature was refused,
///   it could not start): a headless run blocked the loop, so the watched runs are looked at first;
/// - a run waits for its conversation in a way that needs the others to be told apart first (`waits_for_session`);
/// - the claims went on past `until` (worktrees made slowly on a busy disk): the finished runs are looked at first.
///
/// Between claims the leases are kept alive, and every claim carries the count of the watched runs as it is now.
/// Ok(false): the cycle ends as failed (the claim was rejected, or a result could not be sent).
pub fn claim_while_room(r: &mut impl Claims, max: Option<u64>, mut running: Vec<Record>, until: Instant) -> Result<bool> {
    loop {
        if at_capacity(running.len(), max) {
            r.note("At capacity.");
            return Ok(true);
        }
        let request = match r.claim(running.len())? {
            Claimed::Nothing => {
                r.note("No request.");
                return Ok(true);
            }
            Claimed::Rejected => {
                r.note("Claim rejected.");
                return Ok(false);
            }
            Claimed::Request(request) => request,
        };
        let id = s(&request, "id").to_owned();
        let watched: Vec<String> = running.iter().map(|w| s(w, "id").to_owned()).collect();
        if watched.contains(&id) {
            r.note("Already watched; not started again.");
            return Ok(true);
        }
        if !r.start(request, &watched)? {
            return Ok(false);
        }
        running = r.watched()?;
        if !running.iter().any(|w| s(w, "id") == id) || waits_for_session(&running) || Instant::now() >= until {
            return Ok(true);
        }
        r.beat(&running);
    }
}
pub struct Receiver {
    pub dir: PathBuf,
    pub home: PathBuf,
    pub config: Record,
    origin: Origin,
    key: Secret,
    pub log: Log,
    // The local copy compared before the successful POST. Never taken from the server.
    matched_vouch: Option<Record>,
    waiting_for_owner: bool,
    /// When the last heartbeat went out. A cycle can repeat every second while a new run is being identified,
    /// so heartbeats are spaced at least 50 seconds apart.
    beat: Option<Instant>,
    /// How often the side thread of `beat_while` sends a heartbeat: 60 seconds (tests shorten it).
    pub beat_every: Duration,
    /// How long the claims of one cycle may go on (`claim_while_room`): 2 minutes. Making a worktree takes 3 to
    /// 18 seconds; on a busy disk up to 5 minutes, and the finished runs must not wait for a whole row of them.
    pub claim_for: Duration,
}
pub enum Outcome {
    Pending,
    Finish(Value),
    Replace(Record),
}
impl Receiver {
    pub fn load(dir: PathBuf, home: PathBuf) -> Result<Self> {
        let config = read_record(&dir.join("config.json"))?;
        let origin = Origin::parse(s(&config, "url"))?;
        let key = winapi::read_protected(&dir.join("key.dpapi"))?;
        if !machine_key(&key.0) {
            return Err(());
        }
        let log = Log::new(&dir);
        Ok(Self {
            dir,
            home,
            config,
            origin,
            key,
            log,
            matched_vouch: None,
            waiting_for_owner: false,
            beat: None,
            beat_every: Duration::from_secs(60),
            claim_for: Duration::from_secs(120),
        })
    }
    fn path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }
    /// Runs one request with the AI of this PC: Codex when config.json says `"runner": "codex"`, Claude Code otherwise.
    fn run_ai(&self, request: &Record) -> Value {
        if codex::is_codex(&self.config) {
            codex::invoke(&self.config, &self.dir, request, &self.key.0)
        } else {
            claude::invoke(&self.config, &self.dir, request, &self.key.0)
        }
    }
    /// Runs `work` while a side thread keeps the heartbeat for `ids` going every `beat_every` (60 seconds). Used
    /// where the loop blocks for long: a headless run (up to an hour) and a check command (up to 10 minutes).
    /// `ids` must hold every watched request, not only the blocking one (see `beat_ids`): the loop does not
    /// send its own heartbeat while it is blocked.
    fn beat_while<T>(&self, ids: &[String], work: impl FnOnce() -> T) -> T {
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (origin, key, flag) = (self.origin.clone(), Secret(self.key.0.clone()), stop.clone());
        let (ids, capacity, dir) = (ids.to_vec(), capacity(&self.config), self.dir.clone());
        let every = self.beat_every;
        let tick = every.min(Duration::from_secs(1));
        let beat = thread::spawn(move || {
            let mut last = Instant::now();
            while !flag.load(std::sync::atomic::Ordering::Relaxed) {
                thread::sleep(tick);
                if last.elapsed() >= every {
                    last = Instant::now();
                    // The box is asked each time: `--signature-mode` may have changed it since the work began.
                    let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
                    let body = heartbeat_body(&refs, ids.len(), capacity, safebox::enabled_now(&dir), vouch::receiving(&dir, now_ms()));
                    let _ = send_heartbeat(&origin, &key.0, &body);
                }
            }
        });
        let result = work();
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        let _ = beat.join();
        result
    }
    /// Stage 4: a remote run that ended with a result and carries a check command. Passing finishes the request
    /// with the check result; the first failure resumes the same conversation once with the output (the
    /// replacement run is watched like a reply); a second failure finishes the request as failed.
    fn after_check(&mut self, run: &Record, payload: Value, ids: &[String]) -> Outcome {
        let command = s(run, "check").to_owned();
        let attempt = l(run, "check_attempts").clamp(0, 8) + 1;
        // The check runs where the run worked: its worktree (before the merge) or the working folder.
        let config = self.config_for(run);
        let free = self.free_check(run);
        let result = self.beat_while(ids, || check::run(&config, &command, free, &self.key.0));
        if result.passed {
            self.log.write("Check passed.");
            return Outcome::Finish(with_check(&payload, true, &result.tail, attempt, ""));
        }
        if attempt < 2 && s(run, "kind") == "remote" {
            let session = payload["claude_session_id"].as_str().filter(|s| uuid(s)).unwrap_or(s(run, "session")).to_owned();
            let fix = record(json!({"id": s(run, "id"), "prompt": check::fix_prompt(&command, result.code, &result.tail),
                "model": s(run, "model"), "effort": s(run, "effort"), "claude_session_id": session,
                "goal": {"title": s(run, "goal_title")}, "check_command": command}))
            .unwrap_or_default();
            if uuid(s(&fix, "claude_session_id")) {
                if let Some(mut next) = self.start_remote(&fix, true) {
                    put(&mut next, "check_attempts", attempt);
                    self.log.write("Check failed; asking for a fix.");
                    return Outcome::Replace(next);
                }
            }
        }
        self.log.write("Check failed.");
        let error = if attempt >= 2 {
            "The check command failed twice (the second time after asking Claude for a fix)."
        } else {
            "The check command failed and Claude could not be asked for a fix."
        };
        Outcome::Finish(with_check(&payload, false, &result.tail, attempt, error))
    }
    /// Whether the check command of this request may be of the free form (check.rs). Read from config.json each time,
    /// so that a running receiver sees `--check-mode`.
    fn free_check(&self, request: &Record) -> bool {
        signing::verified(request)
            || crate::owner::checked(&self.dir).is_ok_and(|(config, _)| check::free_for_unsigned(&config))
    }
    fn app(&self) -> PathBuf {
        self.path("in-app")
    }
    /// The configuration with the folder a run works in (its worktree, or the working folder) as working_directory.
    fn config_for(&self, run: &Record) -> Record {
        let mut config = self.config.clone();
        put(&mut config, "working_directory", worktree::cwd_of(run, &self.config));
        config
    }
    /// A finished run of a request that ran in its worktree: commit and merge into the working folder (worktree.rs).
    /// The result gets a note when it was merged, and the note first when it was not (for the coordinator).
    fn settle(&mut self, run: &Record, payload: Value) -> Value {
        if !yes(run, "worktree") {
            return payload;
        }
        let (payload, log) = worktree::finish(&self.dir, &self.config, s(run, "id"), &payload, s(run, "goal_title"));
        if let Some(log) = log {
            self.log.write(log);
        }
        payload
    }
    pub fn read_runs(&mut self) -> Result<Vec<Record>> {
        let (runs, bad) = runs::read(&self.path("desktop-runs.json"))?;
        if bad {
            self.log.write("Desktop runs file unreadable; set aside.");
        }
        Ok(runs)
    }
    fn save_runs(&self, r: &[Record]) -> Result<()> {
        save_records(&self.path("desktop-runs.json"), r)
    }
    fn remove_run(&mut self, id: &str) {
        let _ = (|| {
            let r = self.read_runs()?;
            let left: Vec<_> = r.iter().filter(|r| s(r, "id") != id).cloned().collect();
            if left.len() != r.len() {
                self.save_runs(&left)?;
            }
            Ok::<_, ()>(())
        })();
    }
    fn save_outbox(&self, source: &Record, payload: &Value) -> Result<()> {
        // Save the result before updating the session index. A failed index write can then
        // be retried by send_outbox without launching the same signed request a second time.
        let mut saved = record(json!({"id":s(source,"id"),"payload":normalize_payload(payload)}))?;
        signing::inherit(source, &mut saved);
        winapi::write_protected(&self.path("finish.dpapi"), &Value::Object(saved).to_string())
    }
    pub fn send_outbox(&mut self) -> bool {
        let path = self.path("finish.dpapi");
        if !path.exists() {
            return true;
        }
        let result = (|| -> Result<bool> {
            let text = winapi::read_protected(&path)?;
            let saved = record(serde_json::from_str(&text.0).map_err(|_| ())?)?;
            signing::remember(&self.dir, &saved, saved.get("payload").ok_or(())?)?;
            let (status, _) = http::post(
                &self.origin,
                &format!("/api/machine/requests/{}/finish", escape(s(&saved, "id"))),
                &self.key.0,
                &normalize_payload(saved.get("payload").ok_or(())?),
            )?;
            match status {
                204 => {
                    fs::remove_file(&path).map_err(|_| ())?;
                    self.remove_run(s(&saved, "id"));
                    self.log.write("Finish sent.");
                    Ok(true)
                }
                400 | 404 => {
                    winapi::move_file(
                        &path,
                        &self.path(&format!("finish-rejected-{}.dpapi", winapi::unique()?)),
                        false,
                    )?;
                    self.remove_run(s(&saved, "id"));
                    self.log.write("Finish rejected; protected result archived.");
                    Ok(false)
                }
                _ => {
                    self.log.write("Finish unavailable; will retry.");
                    Ok(false)
                }
            }
        })();
        match result {
            Ok(ok) => ok,
            Err(()) => {
                self.log.write("Finish connection failed; will retry.");
                false
            }
        }
    }
    fn close_kept(&mut self, session: &str) -> Result<()> {
        let path = self.path("remote-kept.json");
        let kept = runs::read_kept(&path);
        let mut left = Vec::new();
        let mut changed = false;
        for entry in kept {
            if s(&entry, "session") == session {
                runs::stop(&entry);
                changed = true;
            } else {
                left.push(entry);
            }
        }
        if changed {
            save_records(&path, &left)?;
            self.log.write("Kept console closed.");
        }
        Ok(())
    }
    fn add_kept(&self, run: &Record) {
        let path = self.path("remote-kept.json");
        let mut kept = runs::read_kept(&path);
        kept.retain(|r| l(r, "launcher_pid") != l(run, "launcher_pid"));
        kept.push(runs::kept_entry(run, now_ms()));
        if save_records(&path, &kept).is_err() {
            runs::stop(run);
        }
    }
    fn update_kept(&mut self) -> Result<()> {
        let path = self.path("remote-kept.json");
        let kept = runs::read_kept(&path);
        if kept.is_empty() {
            return Ok(());
        }
        let entries = sessions::entries(&self.home, "cli")?;
        let alive: Vec<_> = kept.iter().map(runs::launcher_alive).collect();
        let (left, closed) = runs::select_kept(kept, &entries, &alive, now_ms());
        for r in &closed {
            runs::stop(r);
        }
        save_records(&path, &left)?;
        if !closed.is_empty() {
            self.log.write("Kept console closed.");
        }
        Ok(())
    }
    fn start_remote(&mut self, request: &Record, no_save: bool) -> Option<Record> {
        let resume = s(request, "claude_session_id");
        if !resume.is_empty() && !uuid(resume) {
            return None;
        }
        if !resume.is_empty() {
            let _ = self.close_kept(resume);
        }
        // Each request runs in its own worktree (worktree.rs), so requests of the same repository run side by side;
        // without one (switched off, not a git repository, a reply to an older conversation) in the working folder.
        let place = worktree::prepare(&self.dir, &self.home, &self.config, request);
        let cwd = place.as_ref().map_or_else(|| s(&self.config, "working_directory").to_owned(), |p| s(&p.entry, "path").to_owned());
        let mut told = request.clone();
        // A new conversation in a kept worktree (a signed reply to a request that ran on a vouch) has not read the note.
        if let Some(ready) = place.as_ref().filter(|p| p.fresh || resume.is_empty()) {
            put(&mut told, "prompt", format!("{}{}", worktree::prompt_note(&ready.entry), s(request, "prompt")));
        }
        if place.is_some() {
            self.log.write(worktree::LOG_READY);
        }
        let mut job_path = None;
        let mut launcher = None;
        let result = (|| -> Result<Record> {
            let claude_path = s(&self.config, "claude_path");
            if !matches!(claude::extension(claude_path).as_str(), "ps1" | "exe") {
                return Err(());
            }
            let known = sessions::entries(&self.home, "cli")?
                .iter()
                .map(|e| e.get("pid").map(scalar_string).unwrap_or_default())
                .collect();
            let settings = claude::request_settings(&self.dir, request)?;
            let path = self.path(&format!("remote-job-{}.dpapi", winapi::unique()?));
            job_path = Some(path.clone());
            winapi::write_protected(&path,&json!({"claude":claude_path,"cwd":cwd,"args":claude::args(&told,true,&settings)}).to_string())?;
            let now = now_ms();
            let exe = std::env::current_exe().map_err(|_| ())?;
            let pid = winapi::hidden_console(
                &exe,
                &[
                    "--config-dir".into(),
                    self.dir.to_string_lossy().into_owned(),
                    "--remote-job".into(),
                    path.to_string_lossy().into_owned(),
                ],
                Path::new(&cwd),
            )?;
            launcher = Some(pid);
            let mut run = runs::base(request, "remote", now, known);
            signing::inherit(request, &mut run);
            put(&mut run, "launcher_pid", pid);
            put(&mut run, "launcher_start", winapi::process_stamp(pid).unwrap_or_default());
            // Where the run works (its conversation is told apart by this folder) and whether it is a worktree.
            put(&mut run, "cwd", cwd.as_str());
            put(&mut run, "worktree", place.is_some());
            put(&mut run, "goal_title", title(request));
            // Stage 4: what a fix of a failed check needs to resume the same conversation the same way.
            let command = request.get("check_command").and_then(Value::as_str).unwrap_or("").trim();
            if !command.is_empty() {
                put(&mut run, "check", command);
                put(&mut run, "check_attempts", 0);
                put(&mut run, "model", s(request, "model"));
                put(&mut run, "effort", s(request, "effort"));
                put(&mut run, "goal_title", title(request));
            }
            if !no_save {
                let mut all = self.read_runs()?;
                all.push(run.clone());
                self.save_runs(&all)?;
            }
            Ok(run)
        })();
        match result {
            Ok(run) => {
                self.log.write("Remote run watching.");
                Some(run)
            }
            Err(()) => {
                if let Some(pid) = launcher {
                    winapi::kill_tree(pid);
                }
                if let Some(path) = job_path {
                    let _ = fs::remove_file(path);
                }
                // The headless fallback runs in the working folder: the unused worktree is removed later.
                if place.is_some() {
                    worktree::abandon(&self.dir, s(request, "id"));
                }
                self.log.write("Remote run unavailable; running headless.");
                None
            }
        }
    }
    fn update_desktop(&self, run: &mut Record, entries: &[Record], taken: &[String]) -> Result<Option<Value>> {
        let cwd = worktree::cwd_of(run, &self.config);
        let poll = runs::update(run, entries, taken, &cwd, runs::busy_limit(&self.config), now_ms());
        runs::resolve(poll, run, &self.home, &self.key.0)
    }
    fn update_remote(&self, run: &mut Record, entries: &[Record], taken: &[String]) -> Result<Option<Value>> {
        let now = now_ms();
        if s(run, "remote_pid").is_empty() {
            put(run, "last_poll_ms", now);
            let alive = runs::launcher_alive(run);
            if alive {
                let tree = winapi::process_tree(l(run, "launcher_pid") as u32);
                let cwd = worktree::cwd_of(run, &self.config);
                let found = runs::candidates(run, entries, &cwd)
                    .into_iter()
                    .find(|e| tree.contains(&(l(e, "pid") as u32)));
                if let Some(entry) = found {
                    put(run, "remote_pid", entry.get("pid").map(scalar_string).unwrap_or_default());
                    put(run, "session", s(entry, "sessionId"));
                    put(run, "watch_ms", now);
                    return Ok(None);
                }
            }
            if alive && now - l(run, "opened_ms") < 120000 {
                return Ok(None);
            }
            runs::stop(run);
            let no_login = cfg!(windows) && !sessions::full_login(&self.home, now);
            return Ok(Some(failed(s(run, "session"), &claude::remote_start_error(no_login))));
        }
        let own: Vec<_> = entries
            .iter()
            .filter(|e| e.get("pid").map(scalar_string).unwrap_or_default() == s(run, "remote_pid"))
            .cloned()
            .collect();
        let payload = self.update_desktop(run, &own, taken)?;
        if payload.is_some() {
            if own.iter().any(|e| s(e, "status") == "idle") && runs::launcher_alive(run) {
                self.add_kept(run);
            } else {
                runs::stop(run);
            }
        }
        Ok(payload)
    }
    fn start_inapp(&mut self, request: &Record) -> Option<Record> {
        if !inapp::listener(&self.app(), now_ms()) {
            return None;
        }
        let (id, model, session) = (s(request, "id"), s(request, "model"), s(request, "claude_session_id"));
        if !inapp_id(id) || !crate::util::model(model) || (!session.is_empty() && !uuid(session)) {
            return None;
        }
        let result = (|| -> Result<Option<Record>> {
            let (mut app, mut task, mut known) = (String::new(), String::new(), vec![]);
            if !session.is_empty() {
                app = sessions::find_app_session(&sessions::app_stores(), session)?.unwrap_or_default();
                if !app_session(&app) {
                    return Ok(None);
                }
            } else {
                task = self
                    .config
                    .get("in_app_tasks")
                    .and_then(|v| v.get(model))
                    .and_then(Value::as_str)
                    .filter(|s| task_id(s))
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("xandurbolte-{model}"));
                known = sessions::entries(&self.home, "claude-desktop")?
                    .iter()
                    .map(|e| e.get("pid").map(scalar_string).unwrap_or_default())
                    .collect();
            }
            let dir = self.app();
            fs::create_dir_all(&dir).map_err(|_| ())?;
            let now = now_ms();
            let goal_title = request.get("goal").and_then(|v| v.get("title")).map(scalar_string).unwrap_or_default();
            let mut job = json!({
                "id":id, "model":model, "effort":s(request,"effort"), "prompt":s(request,"prompt"),
                "goal_title":goal_title, "claude_session_id":session
            });
            if signing::verified(request) {
                job["check_command"] = request.get("check_command").cloned().unwrap_or_default();
            }
            let trigger = if !session.is_empty() {
                job["app_session"] = json!(app);
                winapi::write_protected(&dir.join(format!("reply-{id}.dpapi")), &job.to_string())?;
                json!({"id":id,"action":"send","app_session":app,"at_ms":now})
            } else {
                job["title"] = json!(remote_name(request));
                winapi::write_protected(&dir.join(format!("job-{model}-{id}.dpapi")), &job.to_string())?;
                json!({"id":id,"action":"run","task":task,"at_ms":now})
            };
            inapp::write_json(&dir.join(format!("trigger-{id}.json")), &trigger)?;
            let mut run = runs::base(request, "inapp", now, known);
            signing::inherit(request, &mut run);
            put(&mut run, "mode", if session.is_empty() { "new" } else { "reply" });
            put(&mut run, "model", model);
            put(&mut run, "task", task);
            put(&mut run, "app_session", app);
            put(&mut run, "inapp", "triggered");
            let mut all = self.read_runs()?;
            all.push(run.clone());
            self.save_runs(&all)?;
            self.log.write("In-app run triggered.");
            Ok(Some(run))
        })();
        match result {
            Ok(run) => run,
            Err(()) => {
                inapp::remove_files(&self.app(), id);
                self.log.write("In-app run unavailable; using the usual way.");
                None
            }
        }
    }
    /// `ids`: every watched request (this one included), kept alive while a headless fallback blocks the loop.
    fn fallback(&mut self, job: Record, ids: &[String]) -> Outcome {
        // The effort rides along in the job file so a run that falls back to the usual way still gets --effort.
        let mut request = job;
        let goal = json!({"title":s(&request,"goal_title")});
        put(&mut request, "goal", goal);
        inapp::remove_files(&self.app(), s(&request, "id"));
        self.log.write("In-app run not taken; using the usual way.");
        if yes(&self.config, "remote_control") {
            if let Some(run) = self.start_remote(&request, true) {
                return Outcome::Replace(run);
            }
        }
        // Headless blocks the loop (up to an hour); before 2026-12-17 nothing kept any lease alive here.
        Outcome::Finish(self.headless(&request, ids))
    }
    fn update_inapp(&mut self, run: &mut Record, taken: &[String], ids: &[String]) -> Result<Outcome> {
        let id = s(run, "id").to_owned();
        if !inapp_id(&id) || !model(s(run, "model")) {
            return Err(());
        }
        let dir = self.app();
        let now = now_ms();
        let mut ack = inapp::optional(&dir.join(format!("ack-{id}.json")));
        if s(&ack, "id") != id {
            ack.clear();
        }
        if s(run, "mode") == "new" && s(run, "session").is_empty() {
            let job = inapp::optional(&dir.join(format!("taken-{id}.json")));
            let mut session = String::new();
            if s(&job, "id") == id {
                if uuid(s(&job, "session")) {
                    session = s(&job, "session").to_owned();
                } else if s(&job, "session").is_empty() {
                    session = runs::find_session(
                        run,
                        &sessions::entries(&self.home, "claude-desktop")?,
                        taken,
                        s(&self.config, "working_directory"),
                    )
                    .unwrap_or_default();
                }
            }
            if !session.is_empty() {
                put(run, "session", session);
                put(run, "watch_ms", now);
                put(run, "inapp", "taken");
                self.log.write("In-app job taken.");
                return Ok(Outcome::Pending);
            }
            let wait = if s(&ack, "result") == "started" { 240000 } else { 90000 };
            if matches!(s(&ack, "result"), "busy" | "failed") || now - l(run, "opened_ms") > wait {
                if let Some(job) = inapp::withdraw(&dir.join(format!("job-{}-{id}.dpapi", s(run, "model"))))? {
                    return Ok(self.fallback(job, ids));
                }
                if now - l(run, "opened_ms") > 300000 {
                    inapp::remove_files(&dir, &id);
                    return Ok(Outcome::Finish(failed("", "The in-app run was taken but its session was not found.")));
                }
            }
            return Ok(Outcome::Pending);
        }
        if s(run, "mode") == "reply" && s(run, "inapp") == "triggered" {
            let mut sent = s(&ack, "result") == "sent";
            let path = dir.join(format!("reply-{id}.dpapi"));
            if matches!(s(&ack, "result"), "busy" | "failed") {
                let job = match inapp::withdraw(&path)? {
                    Some(job) => Some(job),
                    None => inapp::withdraw(&suffix(&path, ".taken"))?,
                };
                if let Some(job) = job {
                    return Ok(self.fallback(job, ids));
                }
            } else if !sent && now - l(run, "opened_ms") > 90000 {
                if let Some(job) = inapp::withdraw(&path)? {
                    return Ok(self.fallback(job, ids));
                }
                sent = true;
            }
            if sent {
                put(run, "inapp", "sent");
                put(run, "sent_ms", now);
                put(run, "watch_ms", now);
                self.log.write("In-app reply sent.");
            }
            return Ok(Outcome::Pending);
        }
        let own: Vec<_> =
            sessions::entries(&self.home, "")?.into_iter().filter(|e| s(e, "sessionId") == s(run, "session")).collect();
        match self.update_desktop(run, &own, taken)? {
            Some(p) => {
                inapp::remove_files(&dir, &id);
                Ok(Outcome::Finish(p))
            }
            None => Ok(Outcome::Pending),
        }
    }
    pub fn complete(&mut self) -> Result<bool> {
        let mut all = self.read_runs()?;
        if all.is_empty() {
            return Ok(true);
        }
        if self.path("finish.dpapi").exists() {
            return Ok(false);
        }
        let desktop = sessions::entries(&self.home, "claude-desktop")?;
        let console =
            if all.iter().any(|r| s(r, "kind") == "remote") { sessions::entries(&self.home, "cli")? } else { vec![] };
        let mut ok = true;
        let mut index = 0;
        while index < all.len() {
            let taken: Vec<_> = all.iter().map(|r| s(r, "session").to_owned()).filter(|s| !s.is_empty()).collect();
            let ids: Vec<String> = all.iter().map(|r| s(r, "id").to_owned()).collect();
            let run = &mut all[index];
            let updated = if s(run, "kind") == "inapp" {
                self.update_inapp(run, &taken, &ids)
            } else {
                let result = match s(run, "kind") {
                    "remote" => self.update_remote(run, &console, &taken),
                    "box" => safebox::poll(&self.dir, run, &self.key.0, now_ms()),
                    _ => self.update_desktop(run, &desktop, &taken),
                };
                result.map(|p| p.map(Outcome::Finish).unwrap_or(Outcome::Pending))
            };
            let outcome = match updated {
                Ok(outcome) => {
                    put(run, "errors", 0);
                    outcome
                }
                Err(()) => {
                    let count = l(run, "errors").saturating_add(1);
                    put(run, "errors", count);
                    if count >= 30 {
                        Outcome::Finish(failed(s(run, "session"), "Lost track of the desktop session."))
                    } else {
                        Outcome::Pending
                    }
                }
            };
            // Stage 4: a result of a run with a check command is checked before it is sent (waiting and failed
            // results are sent as they are; a reply later brings the check back).
            let outcome = match outcome {
                Outcome::Finish(payload) if !s(run, "check").is_empty() && payload["status"] == "done" => {
                    let snapshot = run.clone();
                    self.after_check(&snapshot, payload, &ids)
                }
                other => other,
            };
            match outcome {
                Outcome::Pending => {
                    index += 1;
                }
                Outcome::Replace(mut replacement) => {
                    signing::inherit(run, &mut replacement);
                    all[index] = replacement;
                    self.save_runs(&all)?;
                    index += 1;
                }
                Outcome::Finish(payload) => {
                    // A run in its own worktree is committed and merged into the working folder first (worktree.rs).
                    let payload = self.settle(run, payload);
                    if s(run, "kind") == "box" {
                        safebox::remember(&self.dir, s(run, "id"), &payload);
                    }
                    self.save_outbox(run, &payload)?;
                    if s(run, "kind") == "box" {
                        safebox::finished(&self.dir, s(run, "id"));
                        self.log.write("Box run finished.");
                    } else {
                        self.log.write("Desktop run finished.");
                    }
                    all.remove(index);
                    self.save_runs(&all)?;
                    self.log.write("Request finished; result saved.");
                    if !self.send_outbox() {
                        ok = false;
                        break;
                    }
                }
            }
        }
        self.save_runs(&all)?;
        Ok(ok)
    }
    pub fn cycle(&mut self, once: bool) -> bool {
        // The watched leases first: the steps below can end this cycle early (a result that cannot be sent yet
        // keeps the cycle from going on), and the other runs must not look stale meanwhile (2026-12-17 review).
        if let Ok(running) = self.read_runs() {
            self.keep_alive(&running);
        }
        let sent = self.send_outbox();
        let before = self.log.revision;
        let ready = sent && self.complete().unwrap_or_else(|()| {
            self.log.write("Cycle failed.");
            false
        });
        let completed = before != self.log.revision;
        let guard = crate::owner::guard(&self.dir);
        if guard == crate::owner::Guard::Unknown {
            if !self.waiting_for_owner {
                self.log.write("Owner verification unavailable. Claims paused.");
                self.waiting_for_owner = true;
            }
            if let Ok(running) = self.read_runs() { self.keep_alive(&running); }
            return ready;
        }
        self.waiting_for_owner = false;
        if !once && guard != crate::owner::Guard::Changed {
            // The terminal can change the switch while this receiver is running.
            // One that cannot be read right now says nothing about the switch.
            if let Some(line) =
                read_record(&self.path("config.json")).ok().and_then(|c| vouch::keep_window(&self.dir, &c, now_ms()))
            {
                self.log.write(line);
            }
        }
        if !ready || completed {
            return ready;
        }
        let running = match self.read_runs() {
            Ok(r) => r,
            Err(()) => {
                self.log.write("Cycle failed.");
                return false;
            }
        };
        if waits_for_session(&running) {
            return true;
        }
        let watched: Vec<String> = running.iter().map(|r| s(r, "id").to_owned()).collect();
        let _ = self.update_kept();
        // Worktrees nothing runs in any more are merged (what changed later) and removed (worktree.rs).
        for log in worktree::sweep(&self.dir, &self.home, &self.config, &watched) {
            self.log.write(log);
        }
        // One request after another while there is room (claim_while_room), not one a minute.
        let max = limit(&self.config);
        let until = Instant::now() + self.claim_for;
        match claim_while_room(self, max, running, until) {
            Ok(ok) => ok,
            Err(()) => {
                self.log.write("Cycle failed.");
                false
            }
        }
    }
    /// A request without a signature (safebox.rs). There is no other way to run it: when the box cannot start, the
    /// request fails instead of running with the rights of this PC.
    fn start_box(&mut self, request: &Record) -> Result<bool> {
        let started = safebox::start(&self.dir, &self.config, request).and_then(|run| {
            let mut all = self.read_runs()?;
            all.push(run.clone());
            self.save_runs(&all).inspect_err(|()| runs::stop(&run))
        });
        if started.is_ok() {
            self.log.write("Box run started.");
            return Ok(true);
        }
        self.save_outbox(request, &failed(s(request, "claude_session_id"), safebox::UNAVAILABLE))?;
        self.log.write("Box run unavailable; not started.");
        Ok(self.send_outbox())
    }
    fn start_request(&mut self, request: Record, watched: &[String]) -> Result<bool> {
        if yes(&request, "box") {
            return self.start_box(&request);
        }
        self.log.write("Request started.");
        // Codex only runs headless: in_app / remote_control / run_in_desktop are not looked at.
        let codex_run = codex::is_codex(&self.config);
        if codex_run && yes(&request, "vouched") {
            // The runner in config.json may have changed since this process started.
            self.save_outbox(&request, &failed("", "照合OKは Codex では動かせません。"))?;
            return Ok(self.send_outbox());
        }
        if !codex_run && !yes(&request, "vouched") && yes(&self.config, "in_app") {
            if !inapp::listener(&self.app(), now_ms()) {
                self.log.write("In-app listener not running; using the usual way.");
            } else if self.start_inapp(&request).is_some() {
                return Ok(true);
            }
        }
        if !codex_run {
            if yes(&self.config, "remote_control") {
                if self.start_remote(&request, false).is_some() {
                    return Ok(true);
                }
            } else if yes(&self.config, "run_in_desktop") {
                self.log.write("Desktop run unavailable; running headless.");
            }
        }
        let payload = self.headless(&request, watched);
        self.save_outbox(&request, &payload)?;
        self.log.write("Request finished; result saved.");
        let sent = self.send_outbox();
        let session = payload["claude_session_id"].as_str().unwrap_or("");
        if !codex_run
            && !yes(&self.config, "remote_control")
            && self.config.get("open_in_desktop") != Some(&Value::Bool(false))
            && uuid(session)
        {
            self.log.write(open_in_desktop(winapi::desktop_app_installed, || winapi::open_session(session)));
        }
        Ok(sent)
    }
    fn headless(&mut self, request: &Record, watched: &[String]) -> Value {
        // A headless run blocks this loop (up to an hour), so a side thread keeps the heartbeat going, for the
        // runs watched in hidden consoles too (their leases would run out in 15 minutes otherwise).
        // Stage 4: with a check command, a result is checked; a failure resumes the conversation once to fix it.
        let ids = beat_ids(watched, s(request, "id"));
        let (payload, verdict) = self.beat_while(&ids, || {
            let first = self.run_ai(request);
            let command = request.get("check_command").and_then(Value::as_str).unwrap_or("").trim();
            if command.is_empty() || first["status"] != "done" {
                return (first, None);
            }
            let free = self.free_check(request);
            let checked = check::run(&self.config, command, free, &self.key.0);
            if checked.passed {
                return (with_check(&first, true, &checked.tail, 1, ""), Some(true));
            }
            let session = first["claude_session_id"].as_str().filter(|s| uuid(s)).unwrap_or("").to_owned();
            if session.is_empty() {
                let error = "The check command failed and Claude could not be asked for a fix.";
                return (with_check(&first, false, &checked.tail, 1, error), Some(false));
            }
            let mut fix = request.clone();
            put(&mut fix, "claude_session_id", session);
            put(&mut fix, "prompt", check::fix_prompt(command, checked.code, &checked.tail));
            let second = self.run_ai(&fix);
            if second["status"] != "done" {
                // Waiting goes back as it is (a reply brings the check back); a failure keeps the first output.
                let failed = second["status"] == "failed";
                return if failed {
                    (with_check(&second, false, &checked.tail, 1, "Claude failed while fixing the check."), Some(false))
                } else {
                    (second, None)
                };
            }
            let again = check::run(&self.config, command, free, &self.key.0);
            let error = "The check command failed twice (the second time after asking Claude for a fix).";
            (with_check(&second, again.passed, &again.tail, 2, error), Some(again.passed))
        });
        match verdict {
            Some(true) => self.log.write("Check passed."),
            Some(false) => self.log.write("Check failed."),
            None => {}
        }
        payload
    }
    /// Tells the server the watched requests are alive, so their lease does not run out (15 minutes) and the
    /// inbox does not say this PC went quiet. At most every 50 seconds; success writes nothing, so the log
    /// revision stays the same. Called every cycle and by `--once` while it waits for its runs to end.
    pub fn keep_alive(&mut self, running: &[Record]) {
        if (!running.is_empty() || self.waiting_for_owner) && self.beat.is_none_or(|t| t.elapsed() >= Duration::from_secs(50)) {
            self.beat = Some(Instant::now());
            let ids: Vec<&str> = running.iter().map(|r| s(r, "id")).collect();
            let body = heartbeat_body(
                &ids, running.len(), capacity(&self.config), safebox::enabled_now(&self.dir), vouch::receiving(&self.dir, now_ms()),
            );
            if !send_heartbeat(&self.origin, &self.key.0, &body) {
                self.log.write("Heartbeat failed.");
            }
        }
    }
    pub fn wait(&mut self) {
        loop {
            thread::sleep(Duration::from_secs(1));
            if !self.path("finish.dpapi").exists() {
                let _ = self.complete();
            }
            if self.log.last.elapsed() >= pace() {
                break;
            }
        }
    }
}
/// Time between two visits: one minute. Only the test build of scripts/sandbox/auto-setup-check.ps1 can shorten it.
fn pace() -> Duration {
    #[cfg(feature = "insecure-test-hello")]
    if let Some(seconds) = std::env::var("XB_TEST_PACE_SECONDS").ok().and_then(|s| s.parse().ok()) {
        return Duration::from_secs(seconds);
    }
    Duration::from_secs(60)
}
impl Claims for Receiver {
    fn claim(&mut self, running: usize) -> Result<Claimed> {
        self.matched_vouch = None;
        let receiving = vouch::receiving(&self.dir, now_ms());
        let load = claim_body(running, capacity(&self.config), safebox::enabled_now(&self.dir), receiving);
        if vouch::enabled_now(&self.dir) {
            for ok in vouch::waiting(&self.dir, now_ms()) {
                let id = s(&ok, "id");
                let path = format!("/api/machine/requests/{id}/vouch");
                let Ok(draft) = http::get(&self.origin, &path, &self.key.0) else { continue };
                if !vouch::matches(&ok, &draft) {
                    vouch::discard_if_unchanged(&self.dir, &ok);
                    self.log.write("Vouch does not match; left for signing.");
                    continue;
                }
                let Some(updated) = draft.get("updated_at").filter(|v| !v.is_null()) else { continue };
                // The whole load: the server writes what this PC takes (the box too) from every visit.
                let mut body = load.clone();
                body["updated_at"] = updated.clone();
                if let Ok((200, taken)) = http::post(&self.origin, &path, &self.key.0, &body) {
                    self.log.write("Vouched request taken.");
                    let taken: Value = serde_json::from_slice(&taken).unwrap_or_default();
                    let request = record(json!({"id":id,"guarded":taken["guarded"]}))?;
                    self.matched_vouch = Some(ok);
                    return Ok(Claimed::Request(request));
                }
            }
        }
        let (status, body) = http::post(&self.origin, "/api/machine/claim", &self.key.0, &load)?;
        match status {
            204 => Ok(Claimed::Nothing),
            200 => {
                let request = record(serde_json::from_slice(&body).map_err(|_| ())?)?;
                request.get("id").and_then(Value::as_str).ok_or(())?;
                Ok(Claimed::Request(request))
            }
            _ => Ok(Claimed::Rejected),
        }
    }
    fn start(&mut self, mut request: Record, watched: &[String]) -> Result<bool> {
        let id = s(&request, "id").to_owned();
        // Overwrite even on ordinary claims: a server cannot skip the GET/POST by returning a pending ID.
        put(&mut request, "matched_vouch", self.matched_vouch.take().map(Value::Object));
        let dir = self.dir.clone();
        match signing::dispatch(&dir, request, |r| self.start_request(r, watched)) {
            Ok(result) => result,
            Err(failure) => {
                self.save_outbox(&record(json!({"id":id}))?, &failure)?;
                self.log.write("Claim rejected.");
                Ok(self.send_outbox())
            }
        }
    }
    fn watched(&mut self) -> Result<Vec<Record>> {
        self.read_runs()
    }
    fn beat(&mut self, running: &[Record]) {
        self.keep_alive(running);
    }
    fn note(&mut self, line: &'static str) {
        self.log.write(line);
    }
}
