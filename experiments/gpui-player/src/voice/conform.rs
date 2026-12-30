//! Offline conform requests and one-shot execution. Never use the live helper's
//! command loop for DSP. The ordered effects participate in every request/key.
use super::{
    Result, invalid,
    sidecar::{self, Effect, Sidecar, number, validate_effects},
    store::{Store, regular, wav_info},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

pub const VERSION: &str = "take-conform-3";
pub const BUDGET: Duration = Duration::from_secs(8 * 60);
const MAX_BYTES: u64 = 8 * 1024 * 1024 * 1024;
const MAX_ENTRIES: usize = 8;
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConformAnchor {
    pub take_frame: u64,
    pub project_frame: f64,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Setting {
    pub take_frame: u64,
    pub transpose_semitones: f64,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub anchors: Vec<ConformAnchor>,
    pub settings: Vec<Setting>,
    pub effects: Vec<Effect>,
    pub output_rate: u32,
    pub song_duration_project_frames: u64,
    pub start_position_sec: f64,
    pub user_offset_sec: f64,
}
#[derive(Clone, Debug)]
pub struct Options {
    pub output_rate: u32,
    pub song_duration_project_frames: u64,
    pub effects: Option<Vec<Effect>>,
}
pub fn prepare(sidecar: &Sidecar, frames: u64, options: &Options) -> Result<Request> {
    let v = sidecar.value();
    let rate = sidecar.sample_rate() as f64;
    if frames == 0
        || frames > 14400 * sidecar.sample_rate() as u64
        || !(8000..=192000).contains(&options.output_rate)
        || options.song_duration_project_frames > 36000 * options.output_rate as u64
    {
        return Err(invalid("Invalid conform duration or rate"));
    }
    let start = number(v, "startPositionSec")?;
    let offset = v["userOffsetSec"].as_f64().unwrap_or(0.);
    if start.abs() > 36000. || offset.abs() > 36000. {
        return Err(invalid("Invalid conform placement"));
    }
    let legacy = v.get("anchors").is_none();
    let duration = frames as f64 / rate;
    let mut anchors = if let Some(points) = sidecar.anchors()? {
        points
            .into_iter()
            .map(|a| ConformAnchor {
                take_frame: a.take_frame,
                project_frame: a.project_frame as f64,
            })
            .collect()
    } else {
        vec![ConformAnchor {
            take_frame: 0,
            project_frame: (start * rate).round(),
        }]
    };
    let mut settings: Vec<Setting> = vec![];
    let mut last_time = 0.;
    let mut project = start;
    let mut tempo = number(&v["settings"][0], "tempo")?;
    for (i, point) in v["settings"].as_array().unwrap().iter().enumerate() {
        let at = number(point, "atSec")?;
        if at < 0. || at > 14400. || (i > 0 && at <= last_time) || (!legacy && at > duration) {
            return Err(invalid("Invalid conform settings"));
        }
        let end = if legacy { at.min(duration) } else { at };
        let frame = (end * rate).round() as u64;
        if i == 0 || end < duration || !legacy {
            if settings.last().is_some_and(|s| s.take_frame >= frame) {
                return Err(invalid("Settings collapse to same sample"));
            }
            settings.push(Setting {
                take_frame: frame,
                transpose_semitones: number(point, "transposeSemitones")?,
            });
        }
        if legacy {
            project += (end - last_time).max(0.) * tempo;
            if frame > anchors.last().unwrap().take_frame {
                anchors.push(ConformAnchor {
                    take_frame: frame,
                    project_frame: (project * rate).round(),
                });
            }
            tempo = number(point, "tempo")?;
            if at >= duration {
                last_time = end;
                break;
            }
        }
        last_time = end;
    }
    if legacy && last_time < duration {
        anchors.push(ConformAnchor {
            take_frame: frames,
            project_frame: ((project + (duration - last_time) * tempo) * rate).round(),
        });
    }
    if anchors
        .iter()
        .any(|a| a.take_frame > frames || a.project_frame.abs() > 36000. * rate)
    {
        return Err(invalid("Invalid conform anchors"));
    }
    if anchors.last().unwrap().take_frame < frames {
        let last = anchors.last().unwrap();
        let ratio = if anchors.len() > 1 {
            let prev = &anchors[anchors.len() - 2];
            (last.project_frame - prev.project_frame) / (last.take_frame - prev.take_frame) as f64
        } else {
            tempo
        };
        anchors.push(ConformAnchor {
            take_frame: frames,
            project_frame: last.project_frame + (frames - last.take_frame) as f64 * ratio,
        });
    }
    if anchors.len() < 2
        || anchors.len() > sidecar::ANCHORS_MAX
        || anchors.windows(2).any(|a| {
            if a[1].take_frame <= a[0].take_frame {
                return true;
            }
            let ratio = (a[1].project_frame - a[0].project_frame)
                / (a[1].take_frame - a[0].take_frame) as f64;
            !ratio.is_finite() || !(0.2..=5.).contains(&ratio)
        })
    {
        return Err(invalid("Invalid conform stretch ratio"));
    }
    let effects = options.effects.clone().unwrap_or(sidecar.effects()?);
    validate_effects(&effects)?;
    Ok(Request {
        anchors,
        settings,
        effects,
        output_rate: options.output_rate,
        song_duration_project_frames: options.song_duration_project_frames,
        start_position_sec: start,
        user_offset_sec: offset,
    })
}
pub fn cache_key(song: &str, take: &str, raw_identity: &str, request: &Request) -> Result<String> {
    // Rust has its own private cache; request semantics, not byte-for-byte JSON
    // number formatting, are shared with Electron's cache.
    let bytes = serde_json::to_vec(&json!([VERSION, song, take, raw_identity, request]))?;
    Ok(Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}
fn identity(path: &Path) -> Result<String> {
    let m = regular(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(format!(
            "{}:{}:{}:{}:{}:{}:{}",
            m.dev(),
            m.ino(),
            m.len(),
            m.mtime(),
            m.mtime_nsec(),
            m.ctime(),
            m.ctime_nsec()
        ))
    }
    #[cfg(not(unix))]
    {
        Ok(format!(
            "{}:{:?}:{:?}",
            m.len(),
            m.modified()?,
            m.created()?
        ))
    }
}
#[derive(Clone, Default)]
pub struct Cancellation(Arc<AtomicBool>);
impl Cancellation {
    pub fn cancel(&self) {
        self.0.store(true, Ordering::Release);
    }
    pub fn check(&self) -> Result<()> {
        if self.0.load(Ordering::Acquire) {
            Err(invalid("cancelled"))
        } else {
            Ok(())
        }
    }
}
pub trait Runner {
    fn run(&self, raw: &Path, temp: &Path, request: &Request, cancel: &Cancellation) -> Result<()>;
}
/// Native runner; uses the existing helper executable in its one-shot mode,
/// never replacing or blocking the process that owns active capture/playback.
pub struct OneShot {
    pub executable: PathBuf,
}
struct Child {
    child: std::process::Child,
    registration: crate::process_registry::Registration,
    reaped: bool,
}
impl Child {
    fn adopt(mut child: std::process::Child) -> Result<Self> {
        let registration = match crate::process_registry::Registration::new(&child) {
            Ok(registration) => registration,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error.into());
            }
        };
        Ok(Self { child, registration, reaped: false })
    }

    fn try_wait(&mut self) -> Result<Option<std::process::ExitStatus>> {
        let status = self.registration.try_wait(&mut self.child)?;
        self.reaped = status.is_some();
        Ok(status)
    }
}
impl Drop for Child {
    fn drop(&mut self) {
        if !self.reaped {
            let _ = self.child.kill();
            let _ = self.registration.wait(&mut self.child);
        }
    }
}
struct Cleanup(PathBuf);
impl Drop for Cleanup {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
impl Runner for OneShot {
    fn run(&self, raw: &Path, temp: &Path, request: &Request, cancel: &Cancellation) -> Result<()> {
        self.run_with_clock(raw, temp, request, cancel, |started| started.elapsed())
    }
}
impl OneShot {
    // The test clock advances through the unchanged production eight-minute
    // budget; callers cannot lower the budget or alter the timeout policy.
    fn run_with_clock(
        &self,
        raw: &Path,
        temp: &Path,
        request: &Request,
        cancel: &Cancellation,
        elapsed: impl Fn(Instant) -> Duration,
    ) -> Result<()> {
        cancel.check()?;
        let parent = temp
            .parent()
            .ok_or_else(|| invalid("Invalid conform temporary path"))?;
        let request_path = parent.join("request.json");
        let receipt_path = parent.join("receipt.json");
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&request_path)?;
        file.write_all(&serde_json::to_vec(request)?)?;
        file.sync_all()?;
        drop(file);
        let stdout = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&receipt_path)?;
        let mut child = Child::adopt(crate::process_registry::windowless(&self.executable)
            .arg("--conform")
            .arg(raw)
            .arg(temp)
            .arg(&request_path)
            .stdin(Stdio::null())
            .stdout(stdout)
            .stderr(Stdio::piped())
            .spawn()?)?;
        if let Some(stderr) = child.child.stderr.take() {
            crate::diagnostics::child_stderr("voice-take", stderr);
        }
        let started = Instant::now();
        loop {
            cancel.check()?;
            if elapsed(started) >= BUDGET {
                return Err(invalid("timeout"));
            }
            if let Some(status) = child.try_wait()? {
                if !status.success() {
                    return Err(invalid("conform-error"));
                }
                break;
            }
            if regular(&receipt_path)?.len() > 64 * 1024 {
                return Err(invalid("Invalid conform receipt"));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        if regular(&receipt_path)?.len() > 64 * 1024 {
            return Err(invalid("Invalid conform receipt"));
        }
        let receipt: Value = serde_json::from_slice(&fs::read(receipt_path)?)?;
        super::protocol::require_ok(&receipt)?;
        cancel.check()
    }
}

/// File-only sister invocation to conform. The store holds the take fence until
/// this child has exited and the repaired header has been independently read.
pub(crate) fn recover_header(executable: &Path, path: &Path) -> Result<(u64, u32)> {
    let mut child = Child::adopt(crate::process_registry::windowless(executable)
        .arg("--recover-take")
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?)?;
    if let Some(stderr) = child.child.stderr.take() {
        crate::diagnostics::child_stderr("voice-take", stderr);
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    let status = loop {
        if let Some(status) = child.try_wait()? { break status; }
        if Instant::now() >= deadline { return Err(invalid("Take header recovery timed out")); }
        std::thread::sleep(Duration::from_millis(5));
    };
    if !status.success() { return Err(invalid("Take header recovery failed")); }
    let mut bytes = vec![];
    child.child.stdout.take().ok_or_else(|| invalid("Missing take recovery receipt"))?
        .take(1025).read_to_end(&mut bytes)?;
    if bytes.len() > 1024 { return Err(invalid("Oversized take recovery receipt")); }
    let receipt: Value = serde_json::from_slice(&bytes)?;
    super::protocol::require_ok(&receipt)?;
    Ok((
        super::protocol::counter(&receipt, "frames")?,
        u32::try_from(super::protocol::counter(&receipt, "sampleRate")?)?,
    ))
}
#[derive(Default)]
struct Jobs {
    latest: HashMap<String, Cancellation>,
    pins: HashMap<PathBuf, usize>,
    serial: HashMap<String, Arc<Mutex<()>>>,
}
#[derive(Clone)]
pub struct Conformer {
    store: Store,
    jobs: Arc<Mutex<Jobs>>,
}
pub struct Conformed {
    pub path: PathBuf,
    pub key: String,
    pub duration_frames: u64,
    pub placement_frame: i64,
    pub cached: bool,
    jobs: Arc<Mutex<Jobs>>,
}
impl Drop for Conformed {
    fn drop(&mut self) {
        let mut jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(count) = jobs.pins.get_mut(&self.path) {
            *count -= 1;
            if *count == 0 {
                jobs.pins.remove(&self.path);
            }
        }
    }
}
impl Conformer {
    pub fn new(store: Store) -> Self {
        Self {
            store,
            jobs: Arc::new(Mutex::new(Jobs::default())),
        }
    }
    pub fn cancel(&self, song: &str) {
        if let Some(job) = self
            .jobs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .latest
            .remove(song)
        {
            job.cancel();
        }
    }
    /// Run on a background worker; a newer call for the song cancels this call.
    /// Returned entries stay pinned until their lane lease is dropped.
    pub fn conform(
        &self,
        song: &str,
        take: &str,
        options: &Options,
        runner: &impl Runner,
    ) -> Result<Conformed> {
        self.conform_cancellable(song, take, options, runner, Cancellation::default())
    }

    pub(crate) fn conform_cancellable(
        &self,
        song: &str,
        take: &str,
        options: &Options,
        runner: &impl Runner,
        token: Cancellation,
    ) -> Result<Conformed> {
        token.check()?;
        let sidecar = self.store.read(song, take)?;
        let dir = self.store.song_dir(song, false)?;
        let raw = dir.join(format!("{take}.wav"));
        let before = identity(&raw)?;
        let wav = wav_info(&raw)?;
        if wav.rate != sidecar.sample_rate() {
            return Err(invalid("Conform sample rate mismatch"));
        }
        let request = prepare(&sidecar, wav.frames, options)?;
        let key = cache_key(song, take, &before, &request)?;
        let serial = {
            let mut jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
            token.check()?;
            if !jobs.latest.contains_key(song) && jobs.latest.len() >= 4 {
                return Err(invalid("Conform queue full"));
            }
            if let Some(previous) = jobs.latest.insert(song.into(), token.clone()) {
                previous.cancel();
            }
            jobs.serial.entry(song.into()).or_default().clone()
        };
        // Drain the cancelled predecessor before starting another native DSP
        // process for this song. Superseded queued calls fail before spawning.
        let _serial = serial.lock().unwrap_or_else(|e| e.into_inner());
        let result = (|| {
            let cache = dir.join(".conform");
            match fs::create_dir(&cache) {
                Ok(()) => (),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
                Err(e) => return Err(e.into()),
            }
            let meta = fs::symlink_metadata(&cache)?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(invalid("Invalid conform cache"));
            }
            // Serialize publication/prune with job replacement/pins. Native work
            // is outside this lock so cancellation remains immediate.
            let mut jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
            token.check()?;
            let mut chosen = None;
            for n in [16, 32, 48, 64] {
                let path = cache.join(format!("{}.wav", &key[..n]));
                let record = read_record(&path.with_extension("json"));
                if record
                    .as_ref()
                    .is_some_and(|r| r["key"] == key && r["takeId"] == take)
                {
                    if valid_cached(&path, options).is_ok() {
                        chosen = Some((path, true));
                        break;
                    }
                }
                if fs::symlink_metadata(&path).is_err()
                    && fs::symlink_metadata(path.with_extension("json")).is_err()
                    && chosen.is_none()
                {
                    chosen = Some((path, false));
                }
            }
            let (path, cached) = chosen.ok_or_else(|| invalid("Conform key collision"))?;
            *jobs.pins.entry(path.clone()).or_default() += 1;
            drop(jobs);
            // A lease removes the pin on every error path too.
            let mut lease = Conformed {
                path,
                key: key.clone(),
                duration_frames: 0,
                placement_frame: ((request.start_position_sec + request.user_offset_sec)
                    * options.output_rate as f64)
                    .round() as i64,
                cached,
                jobs: self.jobs.clone(),
            };
            if cached {
                lease.duration_frames = wav_info(&lease.path)?.frames;
                // Pruning uses record access time, matching Electron's utimes.
                let _ = OpenOptions::new()
                    .write(true)
                    .open(lease.path.with_extension("json"))
                    .and_then(|file| file.set_modified(std::time::SystemTime::now()));
            }
            if !cached {
                let staging = cache.join(format!(".job-{}", super::new_take_id()?));
                fs::create_dir(&staging)?;
                let _cleanup = Cleanup(staging.clone());
                let temp = staging.join("output.wav");
                runner.run(&raw, &temp, &request, &token)?;
                token.check()?;
                valid_cached(&temp, options)?;
                // Windows FlushFileBuffers needs a writable handle.
                OpenOptions::new().write(true).open(&temp)?.sync_all()?;
                // Refuse publication if another operation edited placement/FX/raw.
                if identity(&raw)? != before
                    || self.store.read(song, take)?.value() != sidecar.value()
                {
                    return Err(invalid("Take changed during conform"));
                }
                let _guard = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
                token.check()?;
                // Exclusive publication: never replace an existing/pinned WAV.
                fs::hard_link(&temp, &lease.path)?;
                let record = json!({"version":VERSION,"key":key,"takeId":take});
                let record_temp = staging.join("record.json");
                let mut file = OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .open(&record_temp)?;
                file.write_all(&serde_json::to_vec(&record)?)?;
                file.sync_all()?;
                drop(file);
                // Publish completed metadata in one exclusive operation. An
                // interrupted publish leaves only a cache miss, never a partial
                // JSON record that could be mistaken for a hit.
                if let Err(e) = fs::hard_link(&record_temp, lease.path.with_extension("json")) {
                    let _ = fs::remove_file(&lease.path);
                    return Err(e.into());
                }
                #[cfg(unix)]
                File::open(&cache)?.sync_all()?;
                lease.duration_frames = wav_info(&lease.path)?.frames;
            }
            self.prune(&cache)?;
            token.check()?;
            Ok(lease)
        })();
        let mut jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        if jobs
            .latest
            .get(song)
            .is_some_and(|current| Arc::ptr_eq(&current.0, &token.0))
        {
            jobs.latest.remove(song);
        }
        result
    }
    fn prune(&self, cache: &Path) -> Result<()> {
        let jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        let mut entries = vec![];
        let mut bytes = 0;
        for entry in fs::read_dir(cache)? {
            let path = entry?.path();
            if path.extension().and_then(|e| e.to_str()) != Some("wav") {
                continue;
            }
            let m = regular(&path)?;
            bytes += m.len();
            let accessed = regular(&path.with_extension("json"))
                .and_then(|record| Ok(record.modified()?))
                .unwrap_or(m.modified()?);
            entries.push((accessed, path, m.len()));
        }
        entries.sort_by_key(|e| e.0);
        let mut count = entries.len();
        for (_, path, size) in entries {
            if count <= MAX_ENTRIES && bytes <= MAX_BYTES {
                break;
            }
            if jobs.pins.contains_key(&path) {
                continue;
            }
            fs::remove_file(&path)?;
            if path.with_extension("json").exists() {
                fs::remove_file(path.with_extension("json"))?;
            }
            count -= 1;
            bytes -= size;
        }
        if count > MAX_ENTRIES || bytes > MAX_BYTES {
            return Err(invalid("Conform cache full"));
        }
        Ok(())
    }
}
fn read_record(path: &Path) -> Option<Value> {
    if regular(path).ok()?.len() > 1024 {
        return None;
    }
    let v: Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    if v["version"] != VERSION {
        return None;
    }
    Some(v)
}
fn valid_cached(path: &Path, options: &Options) -> Result<()> {
    let wav = wav_info(path)?;
    if wav.rate != options.output_rate
        || wav.frames > options.song_duration_project_frames
        || wav.bytes > MAX_BYTES
        || !wav.header_complete
    {
        return Err(invalid("Invalid conformed WAV"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sidecar() -> Sidecar {
        Sidecar::parse(include_bytes!(
            "../../tests/fixtures/voice-takes/electron-complete.json"
        ))
        .unwrap()
    }
    fn options() -> Options {
        Options {
            output_rate: 48000,
            song_duration_project_frames: 480,
            effects: None,
        }
    }
    #[test]
    fn bypass_is_carried_in_request_and_cache_key() {
        let bypass = sidecar();
        let enabled = bypass
            .edit(|v| v["effects"][0]["enabled"] = true.into())
            .unwrap();
        let a = prepare(&enabled, 48000, &options()).unwrap();
        let b = prepare(&bypass, 48000, &options()).unwrap();
        assert!(a.effects[0].enabled);
        assert!(!b.effects[0].enabled);
        assert_eq!(b.effects[0].params.manual_offset_semitones, 2.);
        assert_ne!(
            cache_key("song", "take", "file", &a).unwrap(),
            cache_key("song", "take", "file", &b).unwrap()
        );
        assert_eq!(b.effects, bypass.effects().unwrap());
    }
    #[test]
    fn request_agrees_with_typescript_validator_fixture() {
        let s = Sidecar::parse(include_bytes!(
            "../../tests/fixtures/voice-takes/gpui-sidecar.json"
        ))
        .unwrap();
        let expected: Request = serde_json::from_slice(include_bytes!(
            "../../tests/fixtures/voice-takes/gpui-conform-request.json"
        ))
        .unwrap();
        assert_eq!(
            prepare(
                &s,
                48000,
                &Options {
                    output_rate: 48000,
                    song_duration_project_frames: 960000,
                    effects: None
                }
            )
            .unwrap(),
            expected
        );
    }
    #[test]
    fn legacy_timeline_clamps_settings_to_wav_extent() {
        let s = sidecar().edit(|v| { v.as_object_mut().unwrap().remove("anchors");
            v["settings"] = json!([{"atSec":0,"tempo":0.5,"transposeSemitones":0},{"atSec":3,"tempo":2,"transposeSemitones":2}]); }).unwrap();
        let r = prepare(&s, 48000, &options()).unwrap();
        assert_eq!(r.settings.len(), 1);
        assert_eq!(r.anchors.last().unwrap().project_frame, 600000.);
        assert_eq!(r.effects, s.effects().unwrap());
    }
    struct Fake;
    impl Runner for Fake {
        fn run(&self, _: &Path, temp: &Path, _: &Request, cancel: &Cancellation) -> Result<()> {
            cancel.check()?;
            fs::write(
                temp,
                include_bytes!("../../tests/fixtures/voice-takes/orphan.wav"),
            )?;
            Ok(())
        }
    }
    fn stored_fixture(store: &Store) -> Sidecar {
        let s = sidecar().edit(|v| {
            v["durationSec"] = json!(0.01);
            v["anchors"] = json!([{"takeFrame":0,"projectFrame":576000},{"takeFrame":480,"projectFrame":576480}]);
        }).unwrap();
        let reservation = store.reserve(s.song_id(), s.take_id()).unwrap();
        reservation.publish(&s).unwrap();
        fs::write(
            reservation
                .dir()
                .unwrap()
                .join(format!("{}.wav", s.take_id())),
            include_bytes!("../../tests/fixtures/voice-takes/orphan.wav"),
        )
        .unwrap();
        s
    }
    #[test]
    fn newer_song_job_fences_old_result_and_removes_temporary_files() {
        struct Held(
            std::sync::mpsc::Sender<()>,
            Mutex<std::sync::mpsc::Receiver<()>>,
        );
        impl Runner for Held {
            fn run(&self, _: &Path, temp: &Path, _: &Request, _: &Cancellation) -> Result<()> {
                self.0.send(())?;
                self.1.lock().unwrap().recv()?;
                fs::write(
                    temp,
                    include_bytes!("../../tests/fixtures/voice-takes/orphan.wav"),
                )?;
                Ok(())
            }
        }
        let root = super::super::store::tests::scratch();
        let store = Store::new(&root).unwrap();
        let s = stored_fixture(&store);
        let c = Conformer::new(store.clone());
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let other = c.clone();
        let song = s.song_id().to_owned();
        let take = s.take_id().to_owned();
        let old = std::thread::spawn(move || {
            other.conform(
                &song,
                &take,
                &options(),
                &Held(entered_tx, Mutex::new(release_rx)),
            )
        });
        entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        let old_token = c
            .jobs
            .lock()
            .unwrap()
            .latest
            .get(s.song_id())
            .unwrap()
            .clone();
        let newest = c.clone();
        let song = s.song_id().to_owned();
        let take = s.take_id().to_owned();
        let new = std::thread::spawn(move || newest.conform(&song, &take, &options(), &Fake));
        let deadline = Instant::now() + Duration::from_secs(2);
        while !old_token.0.load(Ordering::Acquire) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(1));
        }
        let cancelled = old_token.0.load(Ordering::Acquire);
        release_tx.send(()).unwrap();
        assert!(old.join().unwrap().is_err());
        assert!(
            cancelled,
            "replacement must cancel the predecessor before starting DSP"
        );
        let new = new.join().unwrap().unwrap();
        assert_eq!(fs::read_dir(new.path.parent().unwrap()).unwrap().count(), 2);
        drop(new);
        fs::remove_dir_all(root).unwrap();
    }
    #[cfg(unix)]
    fn ready_pid(marker: &Path) -> Option<libc::pid_t> {
        fs::read_to_string(marker)
            .ok()?
            .trim()
            .parse::<libc::pid_t>()
            .ok()
            .filter(|pid| *pid > 0)
    }
    #[cfg(unix)]
    #[test]
    fn cancelling_one_shot_reaps_process_and_removes_staging() {
        use std::os::unix::fs::PermissionsExt;
        let root = super::super::store::tests::scratch();
        let store = Store::new(&root).unwrap();
        let s = stored_fixture(&store);
        let c = Conformer::new(store.clone());
        let script = root.join("fake-conform.py");
        fs::write(&script, "#!/usr/bin/python3\nimport sys,time,os\nmarker=sys.argv[2]+'.started'\nwith open(marker+'.tmp','w') as f: f.write(str(os.getpid()))\nos.rename(marker+'.tmp',marker)\nwhile True: time.sleep(0.01)\n").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o700)).unwrap();
        let worker = c.clone();
        let song = s.song_id().to_owned();
        let take = s.take_id().to_owned();
        let join = std::thread::spawn(move || {
            worker.conform(&song, &take, &options(), &OneShot { executable: script })
        });
        let marker = store
            .song_dir(s.song_id(), false)
            .unwrap()
            .join(format!("{}.wav.started", s.take_id()));
        let deadline = Instant::now() + Duration::from_secs(5);
        while ready_pid(&marker).is_none() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        c.cancel(s.song_id());
        let result = join.join().unwrap();
        assert!(
            ready_pid(&marker).is_some(),
            "one-shot must publish a complete PID before cancellation"
        );
        assert!(result.is_err());
        let pid = ready_pid(&marker).expect("ready marker must contain a complete PID");
        assert_eq!(
            unsafe { libc::kill(pid, 0) },
            -1,
            "cancelled helper was not reaped"
        );
        assert_eq!(
            fs::read_dir(store.song_dir(s.song_id(), false).unwrap().join(".conform"))
                .unwrap()
                .count(),
            0
        );
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn pre_cancelled_take_does_not_stage_a_conform() {
        let root = super::super::store::tests::scratch();
        let store = Store::new(&root).unwrap();
        let take = stored_fixture(&store);
        let conformer = Conformer::new(store.clone());
        let token = Cancellation::default();
        token.cancel();
        assert!(conformer.conform_cancellable(take.song_id(), take.take_id(), &options(), &Fake, token).is_err());
        assert!(!store.song_dir(take.song_id(), false).unwrap().join(".conform").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn publishes_bounded_cache_with_pinned_lease_and_cleans_staging() {
        let root = super::super::store::tests::scratch();
        let store = Store::new(&root).unwrap();
        let s = sidecar().edit(|v| { v["durationSec"] = json!(0.01); v["anchors"] = json!([{"takeFrame":0,"projectFrame":576000},{"takeFrame":480,"projectFrame":576480}]); }).unwrap();
        let reservation = store.reserve(s.song_id(), s.take_id()).unwrap();
        reservation.publish(&s).unwrap();
        fs::write(
            reservation
                .dir()
                .unwrap()
                .join(format!("{}.wav", s.take_id())),
            include_bytes!("../../tests/fixtures/voice-takes/orphan.wav"),
        )
        .unwrap();
        drop(reservation);
        let c = Conformer::new(store.clone());
        let first = c
            .conform(s.song_id(), s.take_id(), &options(), &Fake)
            .unwrap();
        assert!(!first.cached);
        let next = c
            .conform(s.song_id(), s.take_id(), &options(), &Fake)
            .unwrap();
        assert!(next.cached);
        assert_eq!(first.path, next.path);
        assert_eq!(
            fs::read_dir(first.path.parent().unwrap()).unwrap().count(),
            2
        );
        drop(first);
        drop(next);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn shorter_than_song_output_publishes_and_cache_hit_reports_actual_frames_and_refreshes_lru() {
        let root = super::super::store::tests::scratch();
        let store = Store::new(&root).unwrap();
        let s = sidecar()
            .edit(|v| {
                v["startPositionSec"] = json!(0);
                v["durationSec"] = json!(0.01);
                v["userOffsetSec"] = json!(0);
                v["anchors"] =
                    json!([{"takeFrame":0,"projectFrame":0},{"takeFrame":480,"projectFrame":480}]);
            })
            .unwrap();
        let reservation = store.reserve(s.song_id(), s.take_id()).unwrap();
        reservation.publish(&s).unwrap();
        fs::write(
            reservation
                .dir()
                .unwrap()
                .join(format!("{}.wav", s.take_id())),
            include_bytes!("../../tests/fixtures/voice-takes/orphan.wav"),
        )
        .unwrap();
        drop(reservation);
        let options = Options {
            output_rate: 48000,
            song_duration_project_frames: 48000,
            effects: None,
        };
        let c = Conformer::new(store);
        let rendered = c
            .conform(s.song_id(), s.take_id(), &options, &Fake)
            .unwrap();
        assert!(!rendered.cached);
        assert_eq!(rendered.duration_frames, 480);
        let record = rendered.path.with_extension("json");
        let old = std::time::SystemTime::now() - Duration::from_secs(600);
        OpenOptions::new()
            .write(true)
            .open(&record)
            .unwrap()
            .set_modified(old)
            .unwrap();
        OpenOptions::new()
            .write(true)
            .open(&rendered.path)
            .unwrap()
            .set_modified(old)
            .unwrap();
        let before_hit = std::time::SystemTime::now();
        struct MustHit;
        impl Runner for MustHit {
            fn run(&self, _: &Path, _: &Path, _: &Request, _: &Cancellation) -> Result<()> {
                panic!("a valid short cache entry must be reused")
            }
        }
        let hit = c
            .conform(s.song_id(), s.take_id(), &options, &MustHit)
            .unwrap();
        assert!(hit.cached);
        assert_eq!(hit.duration_frames, 480);
        assert_eq!(hit.path, rendered.path);
        assert!(regular(&record).unwrap().modified().unwrap() >= before_hit);
        // The bound still rejects an output longer than the song.
        assert!(
            valid_cached(
                &hit.path,
                &Options {
                    song_duration_project_frames: 479,
                    ..options
                }
            )
            .is_err()
        );
        let kept = hit.path.clone();
        let cache = kept.parent().unwrap().to_path_buf();
        drop(hit);
        drop(rendered);
        // The reused entry's old WAV timestamp must not make it the LRU victim:
        // cache access refreshes its record, while eight other entries are old.
        for n in 1..=8 {
            let prefix = format!("{n:016x}");
            let path = cache.join(format!("{prefix}.wav"));
            fs::write(
                &path,
                include_bytes!("../../tests/fixtures/voice-takes/orphan.wav"),
            )
            .unwrap();
            let record = path.with_extension("json");
            fs::write(
                &record,
                serde_json::to_vec(
                    &json!({"version":VERSION,"takeId":"other","key":prefix.repeat(4)}),
                )
                .unwrap(),
            )
            .unwrap();
            for path in [&path, &record] {
                OpenOptions::new()
                    .write(true)
                    .open(path)
                    .unwrap()
                    .set_modified(old + Duration::from_secs(60))
                    .unwrap();
            }
        }
        c.prune(&cache).unwrap();
        assert!(
            kept.exists(),
            "a just-accessed cached take must survive LRU pruning"
        );
        assert_eq!(
            fs::read_dir(cache)
                .unwrap()
                .filter(|e| e
                    .as_ref()
                    .unwrap()
                    .path()
                    .extension()
                    .is_some_and(|s| s == "wav"))
                .count(),
            8
        );
        fs::remove_dir_all(root).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn one_shot_timeout_uses_full_budget_reaps_child_and_cleans_staging() {
        use std::os::unix::fs::PermissionsExt;
        struct TimeoutRunner {
            runner: OneShot,
            marker: PathBuf,
        }
        impl Runner for TimeoutRunner {
            fn run(
                &self,
                raw: &Path,
                temp: &Path,
                request: &Request,
                cancel: &Cancellation,
            ) -> Result<()> {
                self.runner.run_with_clock(raw, temp, request, cancel, |_| {
                    if ready_pid(&self.marker).is_some() {
                        BUDGET
                    } else {
                        Duration::ZERO
                    }
                })
            }
        }
        let root = super::super::store::tests::scratch();
        let store = Store::new(&root).unwrap();
        let s = stored_fixture(&store);
        let script = root.join("fake-timeout.py");
        fs::write(&script, "#!/usr/bin/python3\nimport sys,time,os\nmarker=sys.argv[2]+'.started'\nwith open(marker+'.tmp','w') as f: f.write(str(os.getpid()))\nos.rename(marker+'.tmp',marker)\nwhile True: time.sleep(0.01)\n").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o700)).unwrap();
        let marker = store
            .song_dir(s.song_id(), false)
            .unwrap()
            .join(format!("{}.wav.started", s.take_id()));
        let c = Conformer::new(store.clone());
        let result = c.conform(
            s.song_id(),
            s.take_id(),
            &options(),
            &TimeoutRunner {
                runner: OneShot { executable: script },
                marker: marker.clone(),
            },
        );
        assert_eq!(result.err().unwrap().to_string(), "timeout");
        let pid = ready_pid(&marker).expect("ready marker must contain a complete PID");
        assert_eq!(
            unsafe { libc::kill(pid, 0) },
            -1,
            "timed-out one-shot was not reaped"
        );
        assert_eq!(
            fs::read_dir(store.song_dir(s.song_id(), false).unwrap().join(".conform"))
                .unwrap()
                .count(),
            0
        );
        assert_eq!(store.read(s.song_id(), s.take_id()).unwrap(), s);
        fs::remove_dir_all(root).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn valid_cache_hit_survives_failure_to_refresh_record_mtime() {
        use std::os::unix::fs::PermissionsExt;
        let root = super::super::store::tests::scratch();
        let store = Store::new(&root).unwrap();
        let s = stored_fixture(&store);
        let c = Conformer::new(store);
        let first = c
            .conform(s.song_id(), s.take_id(), &options(), &Fake)
            .unwrap();
        let record = first.path.with_extension("json");
        let permissions = fs::metadata(&record).unwrap().permissions();
        fs::set_permissions(&record, fs::Permissions::from_mode(0o400)).unwrap();
        let cannot_write = OpenOptions::new().write(true).open(&record).is_err();
        let hit = c.conform(s.song_id(), s.take_id(), &options(), &Fake);
        fs::set_permissions(&record, permissions).unwrap();
        assert!(
            cannot_write,
            "fixture must actually refuse the record refresh open"
        );
        let hit = hit.unwrap();
        assert!(hit.cached);
        assert_eq!(hit.path, first.path);
        assert_eq!(hit.duration_frames, 480);
        drop(hit);
        drop(first);
        fs::remove_dir_all(root).unwrap();
    }
}
