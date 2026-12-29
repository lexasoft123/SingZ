//! Advisory desktop waveform cache and measurement worker. Each job is tied
//! to the descriptor identity from the admitted native lane transaction.
use crate::diagnostics::{Level, log};
use crate::project_store::fingerprint as sha256;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Seek, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

const PER_SECOND: usize = 1000;
const MIN_PEAKS: usize = 2400;
const MAX_PEAKS: usize = 400_000;
const ENVELOPE: usize = 96;
const CACHE_DIRECTORY: &str = "lane-measure-cache-v1";
const CACHE_MAGIC: &[u8; 8] = b"SZLMC001";
const ALGORITHM: &str = "singz.native.lane-measure.float32le";
const MAX_HEADER: usize = 4096;
const METADATA: usize = 32;
const MAX_PAYLOAD: usize = METADATA + 4 * (MAX_PEAKS + ENVELOPE);
const MAX_FILE: usize = 12 + MAX_HEADER + MAX_PAYLOAD;
const MAX_CACHE_BYTES: u64 = 256 * 1024 * 1024;
const MAX_CACHE_ENTRIES: usize = 512;
static ACTIVE_SCAN: Mutex<Option<Child>> = Mutex::new(None);

pub(super) fn retire_scan() {
    let mut active = ACTIVE_SCAN.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(mut child) = active.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Source {
    pub path: PathBuf,
    pub stamp: String,
}

pub(super) struct Measure {
    pub peaks: Vec<f32>,
    pub duration: f64,
}

type Reading = (usize, Source, Measure);

struct Job {
    lanes: Vec<(usize, Source)>,
    cancelled: Arc<AtomicBool>,
    readings: async_channel::Sender<Reading>,
}

// One scan at a time and at most one waiting song. A worker sends the finished
// lanes progressively and the GPUI task sleeps until there is something to draw.
pub(super) fn schedule(
    lanes: Vec<(usize, Source)>,
    cancelled: Arc<AtomicBool>,
) -> async_channel::Receiver<Reading> {
    static WORKER: OnceLock<async_channel::Sender<Job>> = OnceLock::new();
    let (readings, receiver) = async_channel::bounded(1);
    let worker = WORKER.get_or_init(|| {
        let (jobs, queue) = async_channel::bounded::<Job>(1);
        let _ = thread::Builder::new()
            .name("waveform-measure".into())
            .spawn(move || {
                while let Ok(job) = queue.recv_blocking() {
                    let directory = crate::audio_devices::directory().join(CACHE_DIRECTORY);
                    let started = Instant::now();
                    let (mut hits, mut measured, mut failed) = (0, 0, 0);
                    for (slot, source) in job.lanes {
                        if job.cancelled.load(Ordering::Acquire) || job.readings.is_closed() {
                            break;
                        }
                        match load(&directory, &source, &job.cancelled) {
                            Ok((measure, cached)) => {
                                if cached { hits += 1 } else { measured += 1 }
                                if job.cancelled.load(Ordering::Acquire)
                                    || job.readings.send_blocking((slot, source, measure)).is_err()
                                {
                                    break;
                                }
                            }
                            // This lane keeps its coarse row. The reason never names the file.
                            Err(error) if !job.cancelled.load(Ordering::Acquire) => {
                                failed += 1;
                                log("dsp", &format!("waveform of lane {} not measured: {error}", slot + 1), Level::Warn);
                            }
                            Err(_) => break,
                        }
                    }
                    if !job.cancelled.load(Ordering::Acquire) {
                        log("dsp", &format!(
                            "waveforms ready · disk cache {hits} hits · {measured} measured · {failed} failed · {} ms",
                            started.elapsed().as_millis()
                        ), if failed > 0 { Level::Warn } else { Level::Info });
                    }
                    if measured > 0 {
                        prune(&directory);
                    }
                }
            });
        jobs
    });
    let _ = worker.force_send(Job {
        lanes,
        cancelled,
        readings,
    });
    receiver
}

fn bucket_count(duration: f64) -> usize {
    ((duration * PER_SECOND as f64).round() as usize).clamp(MIN_PEAKS, MAX_PEAKS)
}

fn policy() -> Value {
    json!({
        "version": 1, "algorithm": ALGORITHM,
        "peaksPerSecond": PER_SECOND, "minimumPeaks": MIN_PEAKS, "maximumPeaks": MAX_PEAKS,
    })
}

fn cache_key(source: &Source) -> Result<String> {
    let path = source.path.canonicalize()?;
    let path = path.to_str().context("Waveform source path is not UTF-8")?;
    let fields = source
        .stamp
        .split(':')
        .map(str::parse::<u64>)
        .collect::<Result<Vec<_>, _>>()?;
    let [dev, ino, size, mtime_sec, mtime_ns, ctime_sec, ctime_ns, _] = fields[..] else {
        anyhow::bail!("Invalid waveform source stamp");
    };
    let mut identity = policy();
    identity["source"] = if cfg!(unix) {
        // Same field order and nanosecond identity as Electron's cache.
        let ns = |sec: u64, nanos: u64| {
            (i128::from(sec as i64) * 1_000_000_000 + i128::from(nanos)).to_string()
        };
        json!({
            "canonicalPath": path, "size": size.to_string(),
            "mtimeNs": ns(mtime_sec, mtime_ns), "ctimeNs": ns(ctime_sec, ctime_ns),
            "dev": dev.to_string(), "ino": ino.to_string(),
        })
    } else {
        // Native Windows descriptor stamps use FILETIME and a volume/file ID.
        json!({ "canonicalPath": path, "nativeWindowsStamp": source.stamp })
    };
    Ok(sha256(&serde_json::to_vec(&identity)?))
}

/// The measurement, and whether it came from the disk cache.
fn load(directory: &Path, source: &Source, cancelled: &AtomicBool) -> Result<(Measure, bool)> {
    let key = cache_key(source)?;
    let target = directory.join(&key);
    if let Ok(measure) = read_cache(&target, &key) {
        return Ok((measure, true));
    }
    // Both apps can use a cache in the configured profile. A normal native
    // launch can also reuse the sibling Electron profile's compatible entry.
    if cfg!(unix) && std::env::var_os("SINGZ_GPUI_CONFIG_DIR").is_none() {
        if let Some(parent) = directory.parent().and_then(Path::parent) {
            for name in ["SingZ", "singz"] {
                if let Ok(measure) =
                    read_cache(&parent.join(name).join(CACHE_DIRECTORY).join(&key), &key)
                {
                    return Ok((measure, true));
                }
            }
        }
    }
    let bytes = scan(&source.path, &source.stamp, cancelled)?;
    let measure = decode_payload(&bytes)?;
    if !cancelled.load(Ordering::Acquire) {
        // The cache is advisory: a full disk only costs the next open a new scan.
        let _ = write_cache(&target, &key, &bytes);
    }
    Ok((measure, false))
}

fn read_cache(path: &Path, key: &str) -> Result<Measure> {
    let info = path.symlink_metadata()?;
    ensure!(
        info.is_file() && info.len() <= MAX_FILE as u64,
        "Invalid waveform cache entry"
    );
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let bytes = read_bounded(options.open(path)?, MAX_FILE)?;
    ensure!(
        bytes.starts_with(CACHE_MAGIC) && bytes.len() >= 12,
        "Invalid waveform cache magic"
    );
    let length = u32::from_le_bytes(bytes[8..12].try_into()?) as usize;
    ensure!(
        (1..=MAX_HEADER).contains(&length) && bytes.len() >= 12 + length,
        "Invalid waveform cache header"
    );
    let header: Value = serde_json::from_slice(&bytes[12..12 + length])?;
    let payload = &bytes[12 + length..];
    ensure!(
        policy()
            .as_object()
            .unwrap()
            .iter()
            .all(|(name, value)| header[name] == *value)
            && header["key"] == key
            && header["payloadBytes"] == payload.len()
            && header["envelopeCount"] == ENVELOPE
            && header["sha256"] == sha256(payload),
        "Waveform cache entry failed identity or checksum validation"
    );
    let measure = decode_payload(payload)?;
    ensure!(
        header["peakCount"] == measure.peaks.len(),
        "Invalid waveform cache count"
    );
    Ok(measure)
}

fn decode_payload(payload: &[u8]) -> Result<Measure> {
    ensure!(
        (METADATA..=MAX_PAYLOAD).contains(&payload.len()),
        "Invalid waveform payload size"
    );
    let rate = u32::from_le_bytes(payload[..4].try_into()?);
    let channels = u32::from_le_bytes(payload[4..8].try_into()?);
    let frames = u64::from_le_bytes(payload[8..16].try_into()?);
    let duration = f64::from_le_bytes(payload[16..24].try_into()?);
    let rms = f64::from_le_bytes(payload[24..32].try_into()?);
    let expected = frames as f64 / f64::from(rate);
    ensure!(
        (8000..=768000).contains(&rate)
            && (1..=64).contains(&channels)
            && frames > 0
            && duration.is_finite()
            && duration > 0.
            && (expected - duration).abs() <= expected.max(1.) * 1e-12
            && rms.is_finite()
            && rms >= 0.,
        "Invalid waveform metadata"
    );
    let count = bucket_count(duration);
    ensure!(
        payload.len() == METADATA + (count + ENVELOPE) * 4,
        "Invalid waveform bucket count"
    );
    let mut peaks = Vec::with_capacity(count);
    for (index, word) in payload[METADATA..].chunks_exact(4).enumerate() {
        let peak = f32::from_le_bytes(word.try_into()?);
        ensure!(
            peak.is_finite() && peak >= 0. && (index < count || peak <= 1.),
            "Invalid waveform amplitude"
        );
        if index < count {
            peaks.push(peak);
        }
    }
    let scale = super::peak_scale(&peaks);
    for peak in &mut peaks {
        *peak = (f64::from(*peak) * scale).min(1.) as f32;
    }
    Ok(Measure { peaks, duration })
}

fn write_cache(path: &Path, key: &str, payload: &[u8]) -> Result<()> {
    let parent = path.parent().context("No waveform cache directory")?;
    fs::create_dir_all(parent)?;
    let (temp, mut file) = temporary(parent)?;
    let mut header = policy();
    header["key"] = key.into();
    header["peakCount"] = ((payload.len() - METADATA) / 4 - ENVELOPE).into();
    header["envelopeCount"] = ENVELOPE.into();
    header["payloadBytes"] = payload.len().into();
    header["sha256"] = sha256(payload).into();
    let header = serde_json::to_vec(&header)?;
    file.write_all(CACHE_MAGIC)?;
    file.write_all(&(header.len() as u32).to_le_bytes())?;
    file.write_all(&header)?;
    file.write_all(payload)?;
    drop(file);
    fs::rename(&temp.0, path)?;
    Ok(())
}

fn prune(directory: &Path) {
    let Ok(items) = fs::read_dir(directory) else {
        return;
    };
    let mut files = items
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let name = name.to_str()?;
            if name.len() != 64
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            {
                return None;
            }
            let info = entry.path().symlink_metadata().ok()?;
            info.is_file()
                .then(|| (info.modified().ok(), info.len(), entry.path()))
        })
        .collect::<Vec<_>>();
    files.sort_unstable();
    let mut total: u64 = files.iter().map(|(_, size, _)| size).sum();
    let mut count = files.len();
    for (_, size, path) in files {
        if total <= MAX_CACHE_BYTES && count <= MAX_CACHE_ENTRIES {
            break;
        }
        if fs::remove_file(path).is_ok() {
            total -= size;
            count -= 1;
        }
    }
}

struct Temporary(PathBuf);
impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn temporary(directory: &Path) -> Result<(Temporary, File)> {
    let random = getrandom::u64().map_err(|error| anyhow::anyhow!("{error}"))?;
    let path = directory.join(format!(".singz-waveform-{random:016x}.tmp"));
    let mut options = OpenOptions::new();
    options.read(true).write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(&path)?;
    Ok((Temporary(path), file))
}

fn read_bounded(file: File, maximum: usize) -> Result<Vec<u8>> {
    let info = file.metadata()?;
    let length = info.len();
    ensure!(
        info.is_file() && length <= maximum as u64,
        "Invalid waveform file"
    );
    let mut bytes = Vec::with_capacity(length as usize);
    file.take(length + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 == length,
        "Waveform file changed while reading"
    );
    Ok(bytes)
}

fn scan(path: &Path, expected_stamp: &str, cancelled: &AtomicBool) -> Result<Vec<u8>> {
    ensure!(
        !cancelled.load(Ordering::Acquire),
        "Waveform measure superseded"
    );
    let (_temp, mut file) = temporary(&std::env::temp_dir())?;
    let mut command = Command::new(crate::audio_devices::helper());
    command
        .arg("--measure-waveform")
        .arg(path)
        .arg(expected_stamp)
        .stdin(Stdio::piped())
        .stdout(file.try_clone()?)
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW, as for playback.
    }
    {
        let mut active = ACTIVE_SCAN.lock().unwrap_or_else(|error| error.into_inner());
        ensure!(!cancelled.load(Ordering::Acquire), "Waveform measure superseded");
        *active = Some(command.spawn()?);
    }
    // Keep an outer bound even if a decoder stops checking its own deadline.
    let deadline = Instant::now() + Duration::from_secs(46);
    loop {
        let mut active = ACTIVE_SCAN.lock().unwrap_or_else(|error| error.into_inner());
        let child = active.as_mut().context("Native waveform measure retired")?;
        match child.try_wait() {
            Ok(Some(status)) => {
                *active = None;
                ensure!(status.success(), "Native waveform measure failed");
                break;
            }
            Ok(None) if !cancelled.load(Ordering::Acquire) && Instant::now() < deadline => {
                drop(active);
                thread::sleep(Duration::from_millis(8));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                *active = None;
                anyhow::bail!("Native waveform measure cancelled or timed out");
            }
        }
    }
    file.rewind()?;
    read_bounded(file, MAX_PAYLOAD)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn payload(duration: u32, peak: f32) -> Vec<u8> {
        let mut bytes = vec![0; METADATA + 4 * (bucket_count(f64::from(duration)) + ENVELOPE)];
        bytes[..4].copy_from_slice(&48_000u32.to_le_bytes());
        bytes[4..8].copy_from_slice(&2u32.to_le_bytes());
        bytes[8..16].copy_from_slice(&(48_000 * u64::from(duration)).to_le_bytes());
        bytes[16..24].copy_from_slice(&f64::from(duration).to_le_bytes());
        bytes[METADATA + 4000..METADATA + 4004].copy_from_slice(&peak.to_le_bytes());
        bytes
    }

    #[test]
    fn desktop_resolution_keeps_a_quiet_attack_in_its_own_millisecond() {
        let measure = decode_payload(&payload(12, 0.07)).unwrap();
        assert_eq!(measure.peaks.len(), 12_000);
        assert_eq!(&measure.peaks[999..1002], &[0., 0.2, 0.]);
        assert_eq!(decode_payload(&payload(12, 0.7)).unwrap().peaks[1000], 1.);
        assert_eq!(bucket_count(0.01), 2400);
        assert_eq!(bucket_count(600.), 400_000);
        // A 96-bucket RMS packet can't pass for the desktop payload.
        let mut rms_only = payload(12, 0.07);
        rms_only.truncate(METADATA + ENVELOPE * 4);
        assert!(decode_payload(&rms_only).is_err());
    }

    #[test]
    fn reopens_a_disk_measure_with_the_same_scale_and_rejects_bad_checksums() {
        let location = std::env::temp_dir().join(format!(
            "singz-waveform-test-{:016x}",
            getrandom::u64().unwrap()
        ));
        fs::create_dir(&location).unwrap();
        let path = location.join("entry");
        let key = "test-key";
        write_cache(&path, key, &payload(8, 0.14)).unwrap();
        let hit = read_cache(&path, key).unwrap();
        assert_eq!(hit.peaks.len(), 8_000);
        assert_eq!(hit.peaks[1000], 0.4);
        assert!(read_cache(&path, "other-source").is_err());
        let mut corrupt = fs::read(&path).unwrap();
        *corrupt.last_mut().unwrap() ^= 1;
        fs::write(&path, corrupt).unwrap();
        assert!(read_cache(&path, key).is_err());
        fs::remove_dir_all(location).unwrap();
    }
}
