//! Private GPUI data only; never use the project or Electron profile as a store.
//! Clones share per-song serialization and the active/finalizing take fence.
use super::{
    Result, invalid,
    sidecar::{self, Effect, Sidecar, valid_id, validate_effects},
};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, OnceLock},
    time::{Duration, SystemTime},
};

pub(crate) const SIDECAR_MAX: u64 = 4 * 1024 * 1024;
pub(crate) const IMPORT_JOURNAL: &str = ".import-journal";
pub(crate) const IMPORT_PENDING: &str = "pending.json";
const STALE_SIDECAR_AGE: Duration = Duration::from_secs(5 * 60);
#[derive(Debug)]
pub(crate) struct ImportSongBusy;
impl std::fmt::Display for ImportSongBusy {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str("Song has a recording or finalizing take")
    }
}
impl std::error::Error for ImportSongBusy {}

#[derive(Default)]
struct Song {
    active: HashSet<String>,
}
#[derive(Default)]
struct Shared {
    songs: Mutex<HashMap<String, Arc<Mutex<Song>>>>,
}
static STORES: OnceLock<Mutex<HashMap<PathBuf, Arc<Shared>>>> = OnceLock::new();
#[derive(Clone)]
pub struct Store {
    root: PathBuf,
    shared: Arc<Shared>,
}
fn lock<T>(mutex: &Mutex<T>) -> Result<MutexGuard<'_, T>> {
    mutex.lock().map_err(|_| invalid("Take lock poisoned"))
}
pub(super) fn regular(path: &Path) -> Result<fs::Metadata> {
    let m = fs::symlink_metadata(path)?;
    if !m.is_file() || m.file_type().is_symlink() {
        return Err(invalid("Invalid take file"));
    }
    Ok(m)
}
fn directory(path: &Path) -> Result<()> {
    // The owned data directory is canonicalized once. Check each component
    // beneath it explicitly, allowing aliases in the caller's parent path.
    let m = fs::symlink_metadata(path)?;
    if !m.is_dir() || m.file_type().is_symlink() {
        return Err(invalid("Invalid take directory"));
    }
    Ok(())
}
fn mkdir(path: &Path) -> Result<()> {
    if !path.exists() {
        let parent = path.parent().ok_or_else(|| invalid("Invalid take root"))?;
        if !parent.exists() {
            mkdir(parent)?;
        }
        directory(parent)?;
        match fs::create_dir(path) {
            Ok(()) => (),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
            Err(e) => return Err(e.into()),
        }
    }
    directory(path)
}
impl Store {
    /// `data_dir` is the application's owned data directory, never a song path.
    pub fn new(data_dir: impl AsRef<Path>) -> Result<Self> {
        let data_dir = data_dir.as_ref();
        if !data_dir.is_absolute() {
            return Err(invalid("Take root must be absolute"));
        }
        fs::create_dir_all(data_dir)?;
        let root = data_dir.canonicalize()?.join("voice-takes");
        mkdir(&root)?;
        let shared = lock(STORES.get_or_init(|| Mutex::new(HashMap::new())))?
            .entry(root.clone())
            .or_default()
            .clone();
        Ok(Self { root, shared })
    }
    pub fn root(&self) -> &Path {
        &self.root
    }
    pub(super) fn has_take_or_capture(&self, song: &str) -> Result<bool> {
        let shared = self.song_lock(song)?;
        if !lock(&shared)?.active.is_empty() {
            return Ok(true);
        }
        match self.song_dir(song, false) {
            Ok(dir) => {
                for entry in fs::read_dir(dir)? {
                    let name = entry?.file_name();
                    let name = Path::new(&name);
                    if matches!(name.extension().and_then(|ext| ext.to_str()), Some("wav" | "json"))
                        && name.file_stem().and_then(|stem| stem.to_str()).is_some_and(valid_id)
                    {
                        return Ok(true);
                    }
                }
                Ok(false)
            }
            Err(error) if error.downcast_ref::<std::io::Error>()
                .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound) => Ok(false),
            Err(error) => Err(error),
        }
    }
    fn song_lock(&self, song: &str) -> Result<Arc<Mutex<Song>>> {
        if !valid_id(song) {
            return Err(invalid("Invalid song id"));
        }
        Ok(lock(&self.shared.songs)?
            .entry(song.into())
            .or_default()
            .clone())
    }
    /// Import publication and replay share the native per-song fence. The
    /// callback may receive a missing directory for an atomic first publish.
    pub fn with_song_lock<T>(
        &self,
        song: &str,
        action: impl FnOnce(&Path) -> Result<T>,
    ) -> Result<T> {
        let shared = self.song_lock(song)?;
        let guard = lock(&shared)?;
        if !guard.active.is_empty() {
            return Err(ImportSongBusy.into());
        }
        directory(&self.root)?;
        action(&self.root.join(song))
    }
    pub fn song_dir(&self, song: &str, create: bool) -> Result<PathBuf> {
        if !valid_id(song) {
            return Err(invalid("Invalid song id"));
        }
        directory(&self.root)?;
        let pending = self.root.join(IMPORT_JOURNAL).join(song).join(IMPORT_PENDING);
        match fs::symlink_metadata(pending) {
            Ok(_) => return Err(invalid("Take import is still publishing this song")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
        let dir = self.root.join(song);
        if create {
            mkdir(&dir)?;
        } else {
            directory(&dir)?;
        }
        Ok(dir)
    }
    pub fn reserve(&self, song: &str, take: &str) -> Result<Reservation> {
        if !valid_id(take) {
            return Err(invalid("Invalid take id"));
        }
        let shared = self.song_lock(song)?;
        let mut state = lock(&shared)?;
        let dir = self.song_dir(song, true)?;
        if state.active.contains(take)
            || ["wav", "json"]
                .iter()
                .any(|ext| fs::symlink_metadata(dir.join(format!("{take}.{ext}"))).is_ok())
        {
            return Err(invalid("Take already exists"));
        }
        state.active.insert(take.into());
        Ok(Reservation {
            store: self.clone(),
            song: song.into(),
            take: take.into(),
        })
    }
    pub fn read(&self, song: &str, take: &str) -> Result<Sidecar> {
        let shared = self.song_lock(song)?;
        let state = lock(&shared)?;
        if state.active.contains(take) {
            return Err(invalid("Take is recording or finalizing"));
        }
        self.read_locked(song, take)
    }
    fn read_locked(&self, song: &str, take: &str) -> Result<Sidecar> {
        if !valid_id(take) {
            return Err(invalid("Invalid take id"));
        }
        let path = self.song_dir(song, false)?.join(format!("{take}.json"));
        let metadata = match regular(&path) {
            Ok(m) => m,
            Err(e)
                if e.downcast_ref::<std::io::Error>()
                    .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound) =>
            {
                let wav = wav_info(&path.with_extension("wav"))?;
                return Sidecar::recovered(
                    song,
                    take,
                    wav.rate,
                    wav.frames,
                    wav.bytes,
                    &wav.created_at,
                );
            }
            Err(e) => return Err(e),
        };
        if metadata.len() > SIDECAR_MAX {
            return Err(invalid("Take sidecar too large"));
        }
        let s = Sidecar::parse(&fs::read(path)?)?;
        if s.song_id() != song || s.take_id() != take {
            return Err(invalid("Take identity mismatch"));
        }
        Ok(s)
    }
    fn publish_locked(&self, sidecar: &Sidecar) -> Result<()> {
        let dir = self.song_dir(sidecar.song_id(), true)?;
        let dest = dir.join(format!("{}.json", sidecar.take_id()));
        if fs::symlink_metadata(&dest).is_ok() {
            regular(&dest)?;
        }
        let mut entropy = [0u8; 16];
        getrandom::fill(&mut entropy).map_err(|_| invalid("Take entropy unavailable"))?;
        let suffix: String = entropy.iter().map(|b| format!("{b:02x}")).collect();
        let temp = dir.join(format!(".{suffix}.tmp"));
        let result = (|| {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temp)?;
            let bytes = sidecar.bytes()?;
            if bytes.len() as u64 > SIDECAR_MAX {
                return Err(invalid("Take sidecar too large"));
            }
            file.write_all(&bytes)?;
            file.sync_all()?;
            drop(file);
            sidecar::replace(&temp, &dest)?;
            #[cfg(unix)]
            File::open(&dir)?.sync_all()?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(temp);
        }
        result
    }
    pub fn set_effects(&self, song: &str, take: &str, effects: &[Effect]) -> Result<()> {
        validate_effects(effects)?;
        self.edit(song, take, |v| {
            v["effects"] = serde_json::to_value(effects).unwrap()
        })
    }
    pub fn move_take(&self, song: &str, take: &str, user_offset_sec: f64) -> Result<()> {
        if !user_offset_sec.is_finite() || user_offset_sec.abs() > 36000. {
            return Err(invalid("Invalid take offset"));
        }
        self.edit(song, take, |v| {
            let offset = user_offset_sec.max(-v["startPositionSec"].as_f64().unwrap());
            if offset == 0. {
                v.as_object_mut().unwrap().remove("userOffsetSec");
            } else {
                v["userOffsetSec"] = serde_json::json!(offset);
            }
        })
    }
    fn edit(
        &self,
        song: &str,
        take: &str,
        edit: impl FnOnce(&mut serde_json::Value),
    ) -> Result<()> {
        let shared = self.song_lock(song)?;
        let state = lock(&shared)?;
        if state.active.contains(take) {
            return Err(invalid("Take is recording or finalizing"));
        }
        let sidecar = self.read_locked(song, take)?.edit(edit)?;
        self.publish_locked(&sidecar)
    }
    /// Skip reserved takes through start, finalize and cancel. Compute recovered
    /// summaries in memory so listing never publishes recovery metadata.
    pub fn list(&self, song: &str) -> Result<Vec<super::sidecar::Summary>> {
        let shared = self.song_lock(song)?;
        let state = lock(&shared)?;
        let dir = match self.song_dir(song, false) {
            Ok(d) => d,
            Err(e)
                if e.downcast_ref::<std::io::Error>()
                    .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound) =>
            {
                return Ok(vec![]);
            }
            Err(e) => return Err(e),
        };
        self.sweep_stale_sidecars(&dir, &state);
        let mut result = Vec::new();
        for entry in fs::read_dir(&dir)? {
            let path = entry?.path();
            if path.extension().and_then(|s| s.to_str()) != Some("wav") {
                continue;
            }
            let Some(take) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if !valid_id(take) || state.active.contains(take) {
                continue;
            }
            let Ok(wav) = wav_info(&path) else { continue };
            let side_path = dir.join(format!("{take}.json"));
            let sidecar = if fs::symlink_metadata(side_path).is_ok() {
                match self.read_locked(song, take) {
                    Ok(s) => s,
                    Err(_) => continue,
                }
            } else {
                Sidecar::recovered(song, take, wav.rate, wav.frames, wav.bytes, &wav.created_at)?
            };
            // A recovered placeholder may predate the final header or complete samples.
            let sidecar = if sidecar.value()["status"] == "recovered" {
                sidecar.edit(|v| {
                    if v["sampleRate"].as_f64() != Some(wav.rate as f64) {
                        v.as_object_mut().unwrap().remove("anchors");
                        v["timelineApproximate"] = true.into();
                    }
                    if let Some(a) = v
                        .get_mut("anchors")
                        .and_then(serde_json::Value::as_array_mut)
                    {
                        a.retain(|p| p["takeFrame"].as_u64().is_some_and(|f| f <= wav.frames));
                    }
                    if v["anchors"].as_array().is_some_and(|a| a.is_empty()) {
                        v.as_object_mut().unwrap().remove("anchors");
                    }
                    v["sampleRate"] = wav.rate.into();
                    v["durationSec"] = serde_json::json!(wav.frames as f64 / wav.rate as f64);
                    v["audio"]["byteSize"] = wav.bytes.into();
                })?
            } else {
                sidecar
            };
            result.push(sidecar.summary()?);
        }
        result.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        Ok(result)
    }

    /// Discover takes whose writer died before finalizing a WAV header.
    /// Recovery itself stays on the native file-only job.
    pub(crate) fn interrupted(&self, song: &str) -> Result<Vec<String>> {
        let shared = self.song_lock(song)?;
        let state = lock(&shared)?;
        let dir = match self.song_dir(song, false) {
            Ok(dir) => dir,
            Err(error) if not_found(&error) => return Ok(Vec::new()),
            Err(error) => return Err(error),
        };
        let mut interrupted = Vec::new();
        for entry in fs::read_dir(dir)? {
            let path = entry?.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("wav") {
                continue;
            }
            let Some(id) = path.file_stem().and_then(|id| id.to_str()) else { continue; };
            if !valid_id(id) || state.active.contains(id) {
                continue;
            }
            if wav_info(&path).is_ok_and(|wav| wav.frames > 0 && !wav.header_complete) {
                interrupted.push(id.into());
            }
        }
        interrupted.sort();
        Ok(interrupted)
    }

    /// Only repair a raw take in the owned store after its reservation is gone.
    pub(crate) fn recover_header(
        &self,
        song: &str,
        take: &str,
        repair: impl FnOnce(&Path) -> Result<(u64, u32)>,
    ) -> Result<WavInfo> {
        if !valid_id(take) { return Err(invalid("Invalid take id")); }
        let shared = self.song_lock(song)?;
        let state = lock(&shared)?;
        if state.active.contains(take) { return Err(invalid("Take is still recording or finalizing")); }
        let path = self.song_dir(song, false)?.join(format!("{take}.wav"));
        let before = wav_info(&path)?;
        if before.header_complete { return Ok(before); }
        let (frames, rate) = repair(&path)?;
        let after = wav_info(&path)?;
        if !after.header_complete || after.frames != frames || after.rate != rate {
            return Err(invalid("Invalid take recovery receipt"));
        }
        Ok(after)
    }
    pub fn remove(&self, song: &str, take: &str) -> Result<()> {
        if !valid_id(take) {
            return Err(invalid("Invalid take id"));
        }
        let shared = self.song_lock(song)?;
        let state = lock(&shared)?;
        if state.active.contains(take) {
            return Err(invalid("Take is recording or finalizing"));
        }
        let dir = match self.song_dir(song, false) {
            Ok(dir) => dir,
            Err(e) if not_found(&e) => return Ok(()),
            Err(e) => return Err(e),
        };
        // Cache metadata, rather than a filename prefix, identifies this take.
        let cache = dir.join(".conform");
        if cache.exists() {
            directory(&cache)?;
            for entry in fs::read_dir(&cache)? {
                let path = entry?.path();
                if path.extension().and_then(|e| e.to_str()) != Some("json") {
                    continue;
                }
                if !regular(&path).is_ok_and(|m| m.len() <= 1024) {
                    continue;
                }
                let Some(record) = fs::read(&path)
                    .ok()
                    .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
                else {
                    continue;
                };
                if record["version"] == super::conform::VERSION
                    && record["takeId"] == take
                    && record["key"]
                        .as_str()
                        .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                {
                    remove_file(&path.with_extension("wav"))?;
                    remove_file(&path)?;
                }
            }
        }
        // A crash after the first unlink must leave metadata without audio,
        // never audio without its placement/effects metadata.
        remove_file(&dir.join(format!("{take}.wav")))?;
        remove_file(&dir.join(format!("{take}.json")))
    }
    fn sweep_stale_sidecars(&self, dir: &Path, state: &Song) {
        // A temp name has no take id. While any reservation is active, leave
        // all temps alone; publication and this sweep hold the same song lock.
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries {
            let Ok(entry) = entry else { continue };
            let path = entry.path();
            let Ok(meta) = regular(&path) else { continue };
            let old = meta
                .modified()
                .ok()
                .and_then(|modified| SystemTime::now().duration_since(modified).ok())
                .is_some_and(|age| age > STALE_SIDECAR_AGE);
            if !old {
                continue;
            }
            let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            let temporary = name
                .strip_prefix('.')
                .and_then(|s| s.strip_suffix(".tmp"))
                .is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()));
            if temporary && state.active.is_empty() {
                let _ = remove_file(&path);
                continue;
            }
            if path.extension().and_then(|s| s.to_str()) != Some("json") || meta.len() > SIDECAR_MAX
            {
                continue;
            }
            let Some(take) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if !valid_id(take) || state.active.contains(take) {
                continue;
            }
            // Only our provisional recovered records, with no possible audio,
            // are eligible. Preserve complete/foreign/invalid sidecars.
            if let Err(e) = fs::symlink_metadata(path.with_extension("wav")) {
                if e.kind() == std::io::ErrorKind::NotFound {
                    if let Ok(sidecar) = fs::read(&path)
                        .map_err(anyhow::Error::from)
                        .and_then(|b| Sidecar::parse(&b))
                    {
                        if sidecar.take_id() == take
                            && sidecar.song_id()
                                == dir.file_name().and_then(|s| s.to_str()).unwrap_or("")
                            && sidecar.value()["status"] == "recovered"
                        {
                            let _ = remove_file(&path);
                        }
                    }
                }
            }
        }
    }
    /// Visible clips only. Stream bounded chunks and keep at most 20,000 peaks;
    /// no raw PCM or waveform rasterization belongs in a list/UI-thread read.
    pub fn peaks(&self, song: &str, take: &str, maximum: usize) -> Result<Peaks> {
        if !valid_id(take) || maximum == 0 || maximum > 20_000 {
            return Err(invalid("Invalid take peaks request"));
        }
        let shared = self.song_lock(song)?;
        let state = lock(&shared)?;
        if state.active.contains(take) {
            return Err(invalid("Take is recording or finalizing"));
        }
        let path = self.song_dir(song, false)?.join(format!("{take}.wav"));
        wav_peaks(&path, maximum, 0)
    }
}

/// Read the same bounded envelope from a finished take or a pinned conform.
/// A conform is aligned to the song, so its prefix before placement is silent.
pub(crate) fn wav_peaks(path: &Path, maximum: usize, first_frame: u64) -> Result<Peaks> {
    let wav = wav_info(path)?;
    let first_frame = first_frame.min(wav.frames);
    let frame_count = wav.frames - first_frame;
    let step = (wav.rate as f64 * 0.01).round().max(1.) as u64;
    let step = step.max(frame_count.div_ceil(maximum as u64)).max(1);
    let mut peaks = vec![0f32; frame_count.div_ceil(step) as usize];
    let mut file = File::open(path)?;
    file.seek(SeekFrom::Start(44 + first_frame * 2))?;
    let mut buffer = [0u8; 64 * 1024];
    let mut frame = 0;
    while frame < frame_count {
        let bytes = ((frame_count - frame) * 2).min(buffer.len() as u64) as usize;
        file.read_exact(&mut buffer[..bytes])?;
        for sample in buffer[..bytes].chunks_exact(2) {
            let magnitude =
                i16::from_le_bytes([sample[0], sample[1]]).unsigned_abs() as f32 / 32768.;
            let peak = &mut peaks[(frame / step) as usize];
            *peak = peak.max(magnitude);
            frame += 1;
        }
    }
    Ok(Peaks {
        step_sec: step as f64 / wav.rate as f64,
        duration_sec: frame_count as f64 / wav.rate as f64,
        peaks,
    })
}
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Peaks {
    pub step_sec: f64,
    pub duration_sec: f64,
    pub peaks: Vec<f32>,
}
fn remove_file(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => {
            regular(path)?;
            fs::remove_file(path)?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(e) => return Err(e.into()),
    }
    Ok(())
}
fn not_found(e: &anyhow::Error) -> bool {
    e.downcast_ref::<std::io::Error>()
        .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound)
}
/// Keeps the fence until the owner releases the reservation after finalization
/// or cancellation. A failed publication leaves the previous sidecar in place.
pub struct Reservation {
    store: Store,
    song: String,
    take: String,
}
impl Reservation {
    pub fn dir(&self) -> Result<PathBuf> {
        self.store.song_dir(&self.song, false)
    }
    pub fn publish(&self, sidecar: &Sidecar) -> Result<()> {
        if sidecar.song_id() != self.song || sidecar.take_id() != self.take {
            return Err(invalid("Take reservation mismatch"));
        }
        let shared = self.store.song_lock(&self.song)?;
        let _guard = lock(&shared)?;
        self.store.publish_locked(sidecar)
    }
    pub fn cancel_files(&self) -> Result<()> {
        let shared = self.store.song_lock(&self.song)?;
        let _guard = lock(&shared)?;
        let dir = self.dir()?;
        remove_file(&dir.join(format!("{}.wav", self.take)))?;
        remove_file(&dir.join(format!("{}.json", self.take)))
    }
}
impl Drop for Reservation {
    fn drop(&mut self) {
        if let Ok(shared) = self.store.song_lock(&self.song) {
            if let Ok(mut state) = shared.lock() {
                state.active.remove(&self.take);
            }
        }
    }
}
#[derive(Debug)]
pub struct WavInfo {
    pub rate: u32,
    pub frames: u64,
    pub bytes: u64,
    pub created_at: String,
    pub header_complete: bool,
}
pub fn wav_info(path: &Path) -> Result<WavInfo> {
    let meta = regular(path)?;
    if meta.len() < 44 || meta.len() > u32::MAX as u64 + 8 {
        return Err(invalid("Invalid take WAV size"));
    }
    let mut h = [0u8; 44];
    File::open(path)?.read_exact(&mut h)?;
    let u16_at = |n| u16::from_le_bytes(h[n..n + 2].try_into().unwrap());
    let u32_at = |n| u32::from_le_bytes(h[n..n + 4].try_into().unwrap());
    let rate = u32_at(24);
    if &h[..4] != b"RIFF"
        || &h[8..16] != b"WAVEfmt "
        || &h[36..40] != b"data"
        || u32_at(16) != 16
        || u16_at(20) != 1
        || u16_at(22) != 1
        || u16_at(32) != 2
        || u16_at(34) != 16
        || !(8000..=192000).contains(&rate)
        || u32_at(28) != rate * 2
    {
        return Err(invalid("Invalid mono PCM16 take WAV"));
    }
    let available = meta.len() - 44;
    let declared = u32_at(40) as u64;
    let data = if declared == 0 || declared > available {
        available
    } else {
        declared
    } & !1;
    let date: chrono::DateTime<chrono::Utc> = meta.modified()?.into();
    Ok(WavInfo {
        rate,
        frames: data / 2,
        bytes: meta.len(),
        created_at: date.to_rfc3339(),
        header_complete: declared == available && u32_at(4) as u64 == meta.len() - 8,
    })
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    pub fn scratch() -> PathBuf {
        let mut b = [0u8; 16];
        getrandom::fill(&mut b).unwrap();
        let p = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("singz-wp3-{:x}", u128::from_le_bytes(b)));
        fs::create_dir(&p).unwrap();
        p
    }
    fn unfinalized_fixture() -> Vec<u8> {
        let mut bytes = include_bytes!("../../tests/fixtures/voice-takes/orphan.wav").to_vec();
        bytes[4..8].copy_from_slice(&36u32.to_le_bytes());
        bytes[40..44].fill(0);
        bytes
    }

    #[test]
    fn recover_header_refuses_an_active_reservation() {
        let root = scratch();
        let store = Store::new(&root).unwrap();
        let reservation = store.reserve("song", "take").unwrap();
        let path = reservation.dir().unwrap().join("take.wav");
        fs::write(&path, unfinalized_fixture()).unwrap();
        assert!(!wav_info(&path).unwrap().header_complete);
        let error = store
            .recover_header("song", "take", |_| panic!("active take reached repair"))
            .unwrap_err();
        assert_eq!(error.to_string(), "Take is still recording or finalizing");
        drop(reservation);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn recover_header_does_not_launch_the_helper_for_a_complete_wav() {
        let root = scratch();
        let store = Store::new(&root).unwrap();
        let path = store.song_dir("song", true).unwrap().join("take.wav");
        let bytes = include_bytes!("../../tests/fixtures/voice-takes/orphan.wav");
        fs::write(&path, bytes).unwrap();
        let result = store
            .recover_header("song", "take", |_| panic!("complete WAV reached repair"))
            .unwrap();
        assert!(result.header_complete);
        assert_eq!((result.frames, result.rate), (480, 48_000));
        assert_eq!(fs::read(path).unwrap(), bytes);
        fs::remove_dir_all(root).unwrap();
    }

    fn reject_recovery_receipt(frames: u64, rate: u32) {
        let root = scratch();
        let store = Store::new(&root).unwrap();
        let path = store.song_dir("song", true).unwrap().join("take.wav");
        let bytes = include_bytes!("../../tests/fixtures/voice-takes/orphan.wav");
        fs::write(&path, unfinalized_fixture()).unwrap();
        let before = wav_info(&path).unwrap();
        assert!(!before.header_complete);
        assert_eq!((before.frames, before.rate), (480, 48_000));

        let error = store.recover_header("song", "take", |repair_path| {
            assert_eq!(repair_path, path);
            fs::write(repair_path, bytes)?;
            Ok((frames, rate))
        }).unwrap_err();
        assert_eq!(error.to_string(), "Invalid take recovery receipt");
        assert!(wav_info(&path).unwrap().header_complete);
        assert_eq!(fs::read(path).unwrap(), bytes);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn recover_header_rejects_a_receipt_with_the_wrong_frame_count() {
        reject_recovery_receipt(481, 48_000);
    }

    #[test]
    fn recover_header_rejects_a_receipt_with_the_wrong_sample_rate() {
        reject_recovery_receipt(480, 44_100);
    }

    #[test]
    fn interrupted_lists_only_repairable_unfinished_wavs_with_no_writer() {
        let root = scratch();
        let store = Store::new(&root).unwrap();
        let mut unfinished = include_bytes!("../../tests/fixtures/voice-takes/orphan.wav").to_vec();
        unfinished[4..8].fill(0);
        unfinished[40..44].fill(0);
        let reservation = store.reserve("song", "unfinished").unwrap();
        let dir = reservation.dir().unwrap();
        let path = dir.join("unfinished.wav");
        fs::write(&path, &unfinished).unwrap();
        fs::write(dir.join("empty.wav"), &unfinished[..44]).unwrap();
        fs::write(dir.join("complete.wav"), include_bytes!("../../tests/fixtures/voice-takes/orphan.wav")).unwrap();
        assert!(store.interrupted("song").unwrap().is_empty());
        drop(reservation);
        assert_eq!(store.interrupted("song").unwrap(), ["unfinished"]);
        assert_eq!(fs::read(path).unwrap(), unfinished);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn wav_without_sidecar_lists_recovered_and_does_not_mutate_source() {
        let root = scratch();
        let store = Store::new(&root).unwrap();
        let dir = store.song_dir("song", true).unwrap();
        let bytes = include_bytes!("../../tests/fixtures/voice-takes/orphan.wav");
        fs::write(dir.join("orphan.wav"), bytes).unwrap();
        let takes = store.list("song").unwrap();
        assert_eq!(takes.len(), 1);
        assert_eq!(takes[0].status, "recovered");
        assert_eq!(takes[0].duration_sec, 0.01);
        let peaks = store.peaks("song", "orphan", 1).unwrap();
        assert_eq!(peaks.peaks, vec![16000. / 32768.]);
        assert_eq!(peaks.step_sec, 0.01);
        assert!(!dir.join("orphan.json").exists());
        assert_eq!(fs::read(dir.join("orphan.wav")).unwrap(), bytes);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn list_races_start_finalize_and_cancel_without_touching_reserved_takes() {
        let root = scratch();
        let writer = Store::new(&root).unwrap();
        let reader = Store::new(&root).unwrap();
        let wav = include_bytes!("../../tests/fixtures/voice-takes/orphan.wav");
        let provisional =
            Sidecar::recovered("song", "take", 48000, 0, 0, "2026-12-17T00:00:00Z").unwrap();
        let finished = provisional
            .edit(|v| v["status"] = "complete".into())
            .unwrap();
        let old = SystemTime::now() - STALE_SIDECAR_AGE - Duration::from_secs(60);

        std::thread::scope(|scope| {
            let (query, pending) = std::sync::mpsc::channel::<()>();
            let (reply, listed) = std::sync::mpsc::channel();
            scope.spawn(move || {
                for () in pending {
                    reply.send(reader.list("song").unwrap()).unwrap();
                }
            });
            let list = || {
                query.send(()).unwrap();
                listed.recv_timeout(Duration::from_secs(5)).unwrap()
            };

            let reservation = writer.reserve("song", "take").unwrap();
            let dir = reservation.dir().unwrap();
            let side_path = dir.join("take.json");
            let wav_path = dir.join("take.wav");
            let age_sidecar = || {
                OpenOptions::new()
                    .write(true)
                    .open(&side_path)
                    .unwrap()
                    .set_modified(old)
                    .unwrap();
            };

            // Start has published its recovery record but hasn't opened the WAV.
            reservation.publish(&provisional).unwrap();
            age_sidecar();
            assert!(list().is_empty());
            assert_eq!(fs::read(&side_path).unwrap(), provisional.bytes().unwrap());

            // Native finish wrote the WAV header while the sidecar is still provisional.
            fs::write(&wav_path, wav).unwrap();
            assert!(list().is_empty());
            assert_eq!(fs::read(&side_path).unwrap(), provisional.bytes().unwrap());
            reservation.publish(&finished).unwrap();
            drop(reservation);
            assert_eq!(list()[0].status, "complete");
            assert_eq!(fs::read(&side_path).unwrap(), finished.bytes().unwrap());
            writer.remove("song", "take").unwrap();

            // Native cancel has removed the WAV, while the owner still holds the fence.
            let reservation = writer.reserve("song", "take").unwrap();
            reservation.publish(&provisional).unwrap();
            fs::write(&wav_path, wav).unwrap();
            assert!(list().is_empty());
            fs::remove_file(&wav_path).unwrap();
            age_sidecar();
            assert!(list().is_empty());
            assert_eq!(fs::read(&side_path).unwrap(), provisional.bytes().unwrap());
            reservation.cancel_files().unwrap();
            drop(reservation);
            assert!(list().is_empty());
            assert!(!side_path.exists());
            assert!(!wav_path.exists());
        });
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "subprocess for windows_sidecar_survives_200ms_sharing_violation"]
    fn hold_sidecar_open_in_subprocess() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = PathBuf::from(std::env::var_os("SINGZ_WP8_LOCK_FIXTURE").unwrap());
        // Share reads and writes, but deny deletion/replacement while open.
        let file = OpenOptions::new()
            .read(true)
            .share_mode(0x0001 | 0x0002)
            .open(dir.join("take.json"))
            .unwrap();
        fs::write(dir.join("holding"), []).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !dir.join("replace").exists() {
            assert!(std::time::Instant::now() < deadline, "Publisher did not arrive");
            std::thread::sleep(Duration::from_millis(1));
        }
        std::thread::sleep(Duration::from_millis(200));
        drop(file);
    }

    #[cfg(windows)]
    #[test]
    fn windows_sidecar_survives_200ms_sharing_violation() {
        let root = scratch();
        let store = Store::new(&root).unwrap();
        let reservation = store.reserve("song", "take").unwrap();
        let dir = reservation.dir().unwrap();
        let wav = include_bytes!("../../tests/fixtures/voice-takes/orphan.wav");
        let provisional =
            Sidecar::recovered("song", "take", 48000, 0, 0, "2026-12-17T00:00:00Z").unwrap();
        let finished = Sidecar::recovered(
            "song", "take", 48000, 480, wav.len() as u64, "2026-12-17T00:00:00Z",
        )
        .unwrap()
        .edit(|v| v["status"] = "complete".into())
        .unwrap();
        reservation.publish(&provisional).unwrap();
        fs::write(dir.join("take.wav"), wav).unwrap();
        let mut holder = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--ignored",
                "--exact",
                "voice::store::tests::hold_sidecar_open_in_subprocess",
            ])
            .env("SINGZ_WP8_LOCK_FIXTURE", &dir)
            .spawn()
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !dir.join("holding").exists() {
            if std::time::Instant::now() >= deadline {
                let _ = holder.kill();
                holder.wait().unwrap();
                panic!("Sidecar holder did not start");
            }
            assert!(
                holder.try_wait().unwrap().is_none(),
                "Sidecar holder exited early"
            );
            std::thread::sleep(Duration::from_millis(1));
        }
        let probe = dir.join("replace-probe");
        fs::write(&probe, b"unpublished").unwrap();
        let blocked = fs::rename(&probe, dir.join("take.json"));
        fs::write(dir.join("replace"), []).unwrap();
        let result = reservation.publish(&finished);
        assert!(holder.wait().unwrap().success());
        assert!(matches!(blocked.unwrap_err().raw_os_error(), Some(5 | 32 | 33)));
        result.unwrap();
        drop(reservation);
        assert_eq!(store.read("song", "take").unwrap(), finished);
        let listed = store.list("song").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].status, "complete");
        assert_eq!(fs::read(dir.join("take.wav")).unwrap(), wav);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reserve_fences_list_edit_remove_and_preserves_effects_on_move() {
        let root = scratch();
        let store = Store::new(&root).unwrap();
        let s = Sidecar::parse(include_bytes!(
            "../../tests/fixtures/voice-takes/electron-complete.json"
        ))
        .unwrap();
        let reservation = store.reserve(s.song_id(), s.take_id()).unwrap();
        fs::write(
            reservation
                .dir()
                .unwrap()
                .join(format!("{}.wav", s.take_id())),
            include_bytes!("../../tests/fixtures/voice-takes/orphan.wav"),
        )
        .unwrap();
        reservation.publish(&s).unwrap();
        assert!(store.list(s.song_id()).unwrap().is_empty());
        assert!(store.remove(s.song_id(), s.take_id()).is_err());
        assert!(
            store
                .clone()
                .move_take(s.song_id(), s.take_id(), 1.)
                .is_err()
        );
        drop(reservation);
        store.move_take(s.song_id(), s.take_id(), 1.).unwrap();
        assert_eq!(
            store
                .read(s.song_id(), s.take_id())
                .unwrap()
                .effects()
                .unwrap(),
            s.effects().unwrap()
        );
        assert_eq!(
            store.read(s.song_id(), s.take_id()).unwrap().value()["startPositionSec"],
            s.value()["startPositionSec"]
        );
        assert!(store.reserve(s.song_id(), s.take_id()).is_err());
        assert!(store.song_dir("../escape", true).is_err());
        fs::remove_dir_all(root).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn refuses_symlink_songs_and_files() {
        let root = scratch();
        let store = Store::new(&root).unwrap();
        std::os::unix::fs::symlink(&root, store.root().join("linked")).unwrap();
        assert!(store.song_dir("linked", true).is_err());
        let dir = store.song_dir("song", true).unwrap();
        std::os::unix::fs::symlink(dir.join("elsewhere"), dir.join("take.wav")).unwrap();
        assert!(store.reserve("song", "take").is_err());
        fs::remove_dir_all(root).unwrap();
    }
    fn saved_fixture(store: &Store) -> Sidecar {
        let s = Sidecar::parse(include_bytes!(
            "../../tests/fixtures/voice-takes/electron-complete.json"
        ))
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
        s
    }
    #[test]
    fn independently_opened_stores_share_reservation_and_song_locks() {
        let root = scratch();
        let first = Store::new(&root).unwrap();
        let second = Store::new(&root).unwrap();
        let s = saved_fixture(&first);
        let active = first.reserve(s.song_id(), "active").unwrap();
        assert!(second.reserve(s.song_id(), "active").is_err());
        assert!(second.remove(s.song_id(), "active").is_err());
        assert!(second.move_take(s.song_id(), "active", 1.).is_err());
        assert!(second.with_song_lock(s.song_id(), |_| Ok(())).is_err());
        let song = first.song_lock(s.song_id()).unwrap();
        let guard = song.lock().unwrap();
        assert!(second.song_lock(s.song_id()).unwrap().try_lock().is_err());
        drop(guard);
        drop(active);
        assert!(second.reserve(s.song_id(), "active").is_ok());
        fs::remove_dir_all(root).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn symlinked_data_ancestor_is_canonicalized_but_owned_components_are_not_followed() {
        let root = scratch();
        let real = root.join("real");
        fs::create_dir(&real).unwrap();
        std::os::unix::fs::symlink(&real, root.join("alias")).unwrap();
        let alias = Store::new(root.join("alias/data")).unwrap();
        let direct = Store::new(real.join("data")).unwrap();
        assert_eq!(alias.root(), direct.root());
        let reservation = alias.reserve("song", "take").unwrap();
        assert!(direct.reserve("song", "take").is_err());
        drop(reservation);
        let other_data = root.join("other");
        fs::create_dir(&other_data).unwrap();
        std::os::unix::fs::symlink(alias.root(), other_data.join("voice-takes")).unwrap();
        assert!(Store::new(other_data).is_err());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn remove_missing_song_is_idempotent() {
        let root = scratch();
        let store = Store::new(&root).unwrap();
        store.remove("absent", "take").unwrap();
        store.remove("absent", "take").unwrap();
        assert!(!store.root().join("absent").exists());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn malformed_or_unreadable_cache_records_do_not_prevent_take_removal() {
        let root = scratch();
        let store = Store::new(&root).unwrap();
        let s = saved_fixture(&store);
        let dir = store.song_dir(s.song_id(), false).unwrap();
        let cache = dir.join(".conform");
        fs::create_dir(&cache).unwrap();
        fs::write(cache.join("invalid.json"), b"{").unwrap();
        fs::write(cache.join("wrong-shape.json"), b"[]").unwrap();
        fs::create_dir(cache.join("unreadable.json")).unwrap();
        let valid = cache.join(format!("{}.json", "a".repeat(16)));
        fs::write(&valid, serde_json::to_vec(&serde_json::json!({"version":super::super::conform::VERSION,"key":"a".repeat(64),"takeId":s.take_id()})).unwrap()).unwrap();
        fs::write(
            valid.with_extension("wav"),
            include_bytes!("../../tests/fixtures/voice-takes/orphan.wav"),
        )
        .unwrap();
        store.remove(s.song_id(), s.take_id()).unwrap();
        assert!(!dir.join(format!("{}.wav", s.take_id())).exists());
        assert!(!dir.join(format!("{}.json", s.take_id())).exists());
        assert!(cache.join("invalid.json").exists());
        assert!(!valid.exists());
        assert!(!valid.with_extension("wav").exists());
        fs::remove_dir_all(root).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn symlinked_cache_record_is_skipped_without_touching_its_target() {
        let root = scratch();
        let store = Store::new(&root).unwrap();
        let s = saved_fixture(&store);
        let dir = store.song_dir(s.song_id(), false).unwrap();
        let cache = dir.join(".conform");
        fs::create_dir(&cache).unwrap();
        let target = root.join("target.json");
        fs::write(&target, b"private fixture").unwrap();
        std::os::unix::fs::symlink(&target, cache.join("linked.json")).unwrap();
        store.remove(s.song_id(), s.take_id()).unwrap();
        assert_eq!(fs::read(target).unwrap(), b"private fixture");
        assert!(
            fs::symlink_metadata(cache.join("linked.json"))
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert!(store.list(s.song_id()).unwrap().is_empty());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn remove_unlinks_audio_before_sidecar_so_an_interruption_cannot_resurrect_it() {
        let root = scratch();
        let store = Store::new(&root).unwrap();
        let s = saved_fixture(&store);
        let dir = store.song_dir(s.song_id(), false).unwrap();
        let sidecar = dir.join(format!("{}.json", s.take_id()));
        // Force failure at the metadata unlink, leaving the observable state of
        // a crash between unlinks. The audio must already be gone.
        fs::remove_file(&sidecar).unwrap();
        fs::create_dir(&sidecar).unwrap();
        assert!(store.remove(s.song_id(), s.take_id()).is_err());
        assert!(!dir.join(format!("{}.wav", s.take_id())).exists());
        assert!(store.list(s.song_id()).unwrap().is_empty());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn set_effects_is_durable_validated_and_fenced_by_a_reservation() {
        let root = scratch();
        let store = Store::new(&root).unwrap();
        let s = saved_fixture(&store);
        let original = s.value().clone();
        let mut effects = s.effects().unwrap();
        effects[0].enabled = true;
        store
            .set_effects(s.song_id(), s.take_id(), &effects)
            .unwrap();
        let reopened = Store::new(&root).unwrap();
        let changed = reopened.read(s.song_id(), s.take_id()).unwrap();
        assert_eq!(changed.effects().unwrap(), effects);
        assert_eq!(changed.value()["anchors"], original["anchors"]);
        assert_eq!(
            changed.value()["startPositionSec"],
            original["startPositionSec"]
        );
        let invalid = vec![effects[0].clone(), effects[0].clone()];
        assert!(
            store
                .set_effects(s.song_id(), s.take_id(), &invalid)
                .is_err()
        );
        assert_eq!(store.read(s.song_id(), s.take_id()).unwrap(), changed);
        let active = store.reserve("song-active", "take").unwrap();
        active
            .publish(
                &Sidecar::recovered("song-active", "take", 48000, 0, 0, "2026-12-17T00:00:00Z")
                    .unwrap(),
            )
            .unwrap();
        assert!(
            reopened
                .set_effects("song-active", "take", &effects)
                .is_err()
        );
        drop(active);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn stale_temp_and_orphan_provisionals_are_swept_only_after_age_and_reservation_fences() {
        let root = scratch();
        let store = Store::new(&root).unwrap();
        let dir = store.song_dir("song", true).unwrap();
        let old = SystemTime::now() - STALE_SIDECAR_AGE - Duration::from_secs(60);
        let temporary = dir.join(format!(".{}.tmp", "a".repeat(32)));
        fs::write(&temporary, b"unfinished").unwrap();
        OpenOptions::new().write(true).open(&temporary).unwrap().set_modified(old).unwrap();
        let fresh = dir.join(format!(".{}.tmp", "b".repeat(32)));
        fs::write(&fresh, b"fresh").unwrap();
        let unknown = dir.join(".keep.tmp");
        fs::write(&unknown, b"keep").unwrap();
        OpenOptions::new().write(true).open(&unknown).unwrap().set_modified(old).unwrap();
        let provisional =
            Sidecar::recovered("song", "orphan", 48000, 0, 0, "2026-12-17T00:00:00Z").unwrap();
        let active = store.reserve("song", "active").unwrap();
        let active_sidecar = provisional
            .edit(|v| {
                v["takeId"] = "active".into();
                v["audio"]["fileName"] = "active.wav".into();
            })
            .unwrap();
        active.publish(&active_sidecar).unwrap();
        let active_path = dir.join("active.json");
        OpenOptions::new().write(true).open(&active_path).unwrap().set_modified(old).unwrap();
        fs::write(dir.join("orphan.json"), provisional.bytes().unwrap()).unwrap();
        OpenOptions::new()
            .write(true)
            .open(dir.join("orphan.json"))
            .unwrap()
            .set_modified(old)
            .unwrap();
        let complete = provisional
            .edit(|v| {
                v["takeId"] = "complete".into();
                v["audio"]["fileName"] = "complete.wav".into();
                v["status"] = "complete".into();
            })
            .unwrap();
        fs::write(dir.join("complete.json"), complete.bytes().unwrap()).unwrap();
        OpenOptions::new()
            .write(true)
            .open(dir.join("complete.json"))
            .unwrap()
            .set_modified(old)
            .unwrap();
        store.list("song").unwrap();
        assert!(temporary.exists());
        assert!(active_path.exists());
        assert!(!dir.join("orphan.json").exists());
        drop(active);
        Store::new(&root).unwrap().list("song").unwrap();
        assert!(!temporary.exists());
        assert!(!active_path.exists());
        assert!(fresh.exists());
        assert!(unknown.exists());
        assert!(dir.join("complete.json").exists());
        fs::remove_dir_all(root).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn non_removable_stale_temp_does_not_break_listing_saved_takes() {
        use std::os::unix::fs::PermissionsExt;
        let root = scratch();
        let store = Store::new(&root).unwrap();
        let s = saved_fixture(&store);
        let dir = store.song_dir(s.song_id(), false).unwrap();
        let stale = dir.join(format!(".{}.tmp", "c".repeat(32)));
        fs::write(&stale, b"unfinished").unwrap();
        OpenOptions::new()
            .write(true)
            .open(&stale)
            .unwrap()
            .set_modified(SystemTime::now() - STALE_SIDECAR_AGE - Duration::from_secs(60))
            .unwrap();
        let permissions = fs::metadata(&dir).unwrap().permissions();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o500)).unwrap();
        let cannot_remove = remove_file(&stale).is_err();
        let listed = store.list(s.song_id());
        // Restore before asserting so even a failed regression cleans up safely.
        fs::set_permissions(&dir, permissions).unwrap();
        assert!(
            cannot_remove,
            "fixture must actually refuse removing the stale temp"
        );
        let listed = listed.unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].take_id, s.take_id());
        assert!(stale.exists());
        fs::remove_dir_all(root).unwrap();
    }
}
