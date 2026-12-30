use super::*;
use crate::{
    audio_devices::{Device, Inventory},
    training_domain::{Kind, Task},
};

#[derive(Debug)]
pub(super) struct VoiceImportStop;
impl std::fmt::Display for VoiceImportStop {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str("interrupted voice take migration")
    }
}
impl std::error::Error for VoiceImportStop {}

const VOICE_DIR: &str = "voice-takes";
const IMPORT_NEW_SONG: &str = "new-song";
const IMPORT_EXISTING_SONG: &str = "existing-song";
const COMPLETE_TAKE: &str = "711a02de-c0d5-4922-adbd-1e4d7b662f8a";
const RECOVERED_TAKE: &str = "bd4e750a-16e6-41f0-81d0-d31cd350f44c";
const COLLIDING_TAKE: &str = "93de3c0e-bf4a-48ba-82f5-f96340dedd5e";
const ORPHAN_TAKE: &str = "0b4b73de-ac12-4aa3-8530-b6c247b1826d";
const WAV_FIXTURE: &[u8] = include_bytes!("../../tests/fixtures/voice-takes/orphan.wav");

fn voice_wav() -> Vec<u8> {
    let mut wav = WAV_FIXTURE.to_vec();
    // Cross a copy-buffer boundary so an interrupted visible WAV can have a
    // valid header and still be missing samples.
    wav.resize(44 + 128 * 1024, 0);
    let len = wav.len() as u32;
    wav[4..8].copy_from_slice(&(len - 8).to_le_bytes());
    wav[40..44].copy_from_slice(&(len - 44).to_le_bytes());
    wav
}

fn write_take(dir: &Path, song: &str, id: &str, status: Option<&str>, wav: &[u8]) {
    let dir = dir.join(VOICE_DIR).join(song);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join(format!("{id}.wav")), wav).unwrap();
    if let Some(status) = status {
        let mut sidecar: Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/voice-takes/electron-complete.json"
        ))
        .unwrap();
        sidecar["takeId"] = json!(id);
        sidecar["songId"] = json!(song);
        sidecar["status"] = json!(status);
        sidecar["audio"]["fileName"] = json!(format!("{id}.wav"));
        sidecar["audio"]["byteSize"] = json!(wav.len());
        fs::write(
            dir.join(format!("{id}.json")),
            serde_json::to_vec_pretty(&sidecar).unwrap(),
        )
        .unwrap();
    }
}

fn voice_fixture() -> Fixture {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    f.import(); // A C-40 receipt may already exist when WP10 ships.
    let wav = voice_wav();
    write_take(
        &f.profile,
        IMPORT_NEW_SONG,
        COMPLETE_TAKE,
        Some("complete"),
        &wav,
    );
    write_take(&f.profile, IMPORT_NEW_SONG, ORPHAN_TAKE, None, &wav);
    write_take(
        &f.profile,
        IMPORT_EXISTING_SONG,
        RECOVERED_TAKE,
        Some("recovered"),
        &wav,
    );
    write_take(
        &f.profile,
        IMPORT_EXISTING_SONG,
        COLLIDING_TAKE,
        Some("complete"),
        &wav,
    );
    write_take(
        &f.config,
        IMPORT_EXISTING_SONG,
        COLLIDING_TAKE,
        Some("partial-device-lost"),
        WAV_FIXTURE,
    );
    let origin = f.profile.join(VOICE_DIR).join(IMPORT_NEW_SONG);
    for (id, sidecar) in [
        ("malformed", b"{bad".as_slice()),
        ("future", b"{\"version\":2}"),
    ] {
        write_take(&f.profile, IMPORT_NEW_SONG, id, None, &wav);
        fs::write(origin.join(format!("{id}.json")), sidecar).unwrap();
    }
    fs::copy(
        origin.join(format!("{COMPLETE_TAKE}.json")),
        origin.join("sidecar-only.json"),
    )
    .unwrap();
    fs::create_dir(origin.join(".conform")).unwrap();
    fs::write(origin.join(".conform/example.wav"), &wav).unwrap();
    fs::write(origin.join("recording.wav.tmp"), b"unfinished").unwrap();
    f
}

fn expected_voice_files(f: &Fixture) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut expected = bytes(&f.config.join(VOICE_DIR));
    for (song, take, has_sidecar) in [
        (IMPORT_NEW_SONG, COMPLETE_TAKE, true),
        (IMPORT_NEW_SONG, ORPHAN_TAKE, false),
        (IMPORT_EXISTING_SONG, RECOVERED_TAKE, true),
    ] {
        for ext in if has_sidecar {
            &["wav", "json"][..]
        } else {
            &["wav"][..]
        } {
            let path = PathBuf::from(song).join(format!("{take}.{ext}"));
            expected.insert(
                path.clone(),
                fs::read(f.profile.join(VOICE_DIR).join(path)).unwrap(),
            );
        }
    }
    expected
}

fn assert_voice_finished(f: &Fixture, expected: &BTreeMap<PathBuf, Vec<u8>>) {
    let root = f.config.join(VOICE_DIR);
    assert_eq!(&bytes(&root), expected);
    assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
    let receipt = &f.raw("migration.json")["items"]["voice-takes"];
    assert_eq!(
        receipt,
        &json!({
            "outcome": "import",
            "reason": "validated-source",
            "voice_counts": {"songs": 2, "takes": 3, "skipped": 3, "kept-native": 1}
        })
    );
    let store = crate::voice::store::Store::new(&f.config).unwrap();
    let new = store.list(IMPORT_NEW_SONG).unwrap();
    assert_eq!(new.len(), 2);
    assert!(
        new.iter()
            .any(|take| take.take_id == COMPLETE_TAKE && take.status == "complete")
    );
    assert!(
        new.iter()
            .any(|take| take.take_id == ORPHAN_TAKE && take.status == "recovered")
    );
    let existing = store.list(IMPORT_EXISTING_SONG).unwrap();
    assert_eq!(existing.len(), 2);
    assert!(
        existing
            .iter()
            .any(|take| take.take_id == COLLIDING_TAKE && take.status == "partial-device-lost")
    );
    assert!(
        existing
            .iter()
            .any(|take| take.take_id == RECOVERED_TAKE && take.status == "recovered")
    );
    assert_eq!(&bytes(&root), expected);
}

fn root_for(f: &Fixture) -> PathBuf {
    f.config.join(VOICE_DIR)
}

fn ample_space(_: &Path) -> Result<u64> {
    Ok(u64::MAX)
}

#[test]
fn voice_import_copies_valid_takes_once_and_keeps_native_collision() {
    let f = voice_fixture();
    let source_before = bytes(&f.profile);
    let expected = expected_voice_files(&f);
    assert_eq!(
        finish_voice(&f.config, &f.profiles, &ample_space, &|_, _| Ok(())).unwrap(),
        1
    );
    assert_voice_finished(&f, &expected);
    let all_before = bytes(&f.config);
    finish_voice(
        &f.config,
        &f.profiles,
        &|_| panic!("terminal receipt probed"),
        &|_, _| panic!("terminal receipt performed a filesystem mutation"),
    )
    .unwrap();
    assert_eq!(bytes(&f.config), all_before);
    assert_eq!(bytes(&f.profile), source_before);
}

#[test]
fn voice_import_keeps_a_native_take_created_during_staging() {
    let f = voice_fixture();
    let destination = root_for(&f).join(IMPORT_EXISTING_SONG);
    let wav_name = format!("{RECOVERED_TAKE}.wav");
    let store = crate::voice::store::Store::new(&f.config).unwrap();
    let inserted = std::cell::Cell::new(false);
    finish_voice(&f.config, &f.profiles, &ample_space, &|op, path| {
        if op == "copy-write"
            && path.file_name().unwrap() == wav_name.as_str()
            && !inserted.replace(true)
        {
            store.with_song_lock(IMPORT_EXISTING_SONG, |_| {
                write_take(
                    &f.config,
                    IMPORT_EXISTING_SONG,
                    RECOVERED_TAKE,
                    Some("partial-device-lost"),
                    WAV_FIXTURE,
                );
                Ok(())
            })?;
        }
        Ok(())
    })
    .unwrap();
    assert!(inserted.get());
    assert_eq!(fs::read(destination.join(wav_name)).unwrap(), WAV_FIXTURE);
    assert_eq!(
        store
            .read(IMPORT_EXISTING_SONG, RECOVERED_TAKE)
            .unwrap()
            .value()["status"],
        "partial-device-lost"
    );
    assert_eq!(
        f.raw("migration.json")["items"]["voice-takes"]["voice_counts"],
        json!({"songs": 1, "takes": 2, "skipped": 3, "kept-native": 2})
    );
}

#[test]
fn voice_import_defers_a_native_recording_without_delaying_other_songs() {
    let f = voice_fixture();
    let expected = expected_voice_files(&f);
    let store = crate::voice::store::Store::new(&f.config).unwrap();
    let recording = store.reserve(IMPORT_EXISTING_SONG, "recording").unwrap();
    finish_voice(&f.config, &f.profiles, &ample_space, &|_, _| Ok(())).unwrap();
    assert_eq!(store.list(IMPORT_EXISTING_SONG).unwrap().len(), 1);
    assert_eq!(store.list(IMPORT_NEW_SONG).unwrap().len(), 2);
    let receipt = &f.raw("migration.json")["items"]["voice-takes"];
    assert_eq!(receipt["outcome"], "retry-later");
    assert_eq!(receipt["reason"], "native-take-active");
    drop(recording);
    finish_voice(&f.config, &f.profiles, &ample_space, &|_, _| Ok(())).unwrap();
    assert_voice_finished(&f, &expected);
}

#[test]
fn voice_import_recovers_after_each_filesystem_mutation() {
    use std::cell::Cell;
    let uninterrupted = voice_fixture();
    let total = Cell::new(0);
    finish_voice(
        &uninterrupted.config,
        &uninterrupted.profiles,
        &ample_space,
        &|_, _| {
            total.set(total.get() + 1);
            Ok(())
        },
    )
    .unwrap();
    assert!(total.get() > 25);
    let final_receipt = uninterrupted.raw("migration.json");
    for stop in 1..=total.get() {
        let f = voice_fixture();
        let expected = expected_voice_files(&f);
        let source_before = bytes(&f.profile);
        let operations = Cell::new(0);
        let point = std::cell::RefCell::new(None);
        let result = finish_voice(&f.config, &f.profiles, &ample_space, &|op, path| {
            operations.set(operations.get() + 1);
            if operations.get() == stop {
                point.replace(Some(format!("{op} {}", path.display())));
                return Err(VoiceImportStop.into());
            }
            Ok(())
        });
        assert!(
            result.unwrap_err().is::<VoiceImportStop>(),
            "checkpoint {stop}"
        );
        let label = point.into_inner().unwrap();
        let store = crate::voice::store::Store::new(&f.config).unwrap();
        for song in [IMPORT_NEW_SONG, IMPORT_EXISTING_SONG] {
            let summaries = match store.list(song) {
                Ok(summaries) => summaries,
                Err(error) => {
                    assert!(
                        root_for(&f)
                            .join(crate::voice::store::IMPORT_JOURNAL)
                            .join(song)
                            .join(crate::voice::store::IMPORT_PENDING)
                            .is_file(),
                        "{label} unexpectedly blocked listing {song}: {error}"
                    );
                    continue;
                }
            };
            for take in summaries {
                let path = PathBuf::from(song).join(format!("{}.wav", take.take_id));
                assert_eq!(
                    &fs::read(root_for(&f).join(&path)).unwrap(),
                    &expected[&path],
                    "{label} exposed incomplete or overwritten audio"
                );
                let sidecar = path.with_extension("json");
                if let Some(original) = expected.get(&sidecar) {
                    assert_eq!(
                        &fs::read(root_for(&f).join(sidecar)).unwrap(),
                        original,
                        "{label} exposed audio before its sidecar"
                    );
                }
            }
        }
        finish_voice(&f.config, &f.profiles, &ample_space, &|_, _| Ok(())).unwrap();
        assert_voice_finished(&f, &expected);
        assert_eq!(
            f.raw("migration.json"),
            final_receipt,
            "restart changed the receipt after {label}"
        );
        assert_eq!(
            bytes(&f.profile),
            source_before,
            "source changed after {label}"
        );
    }
}

#[test]
fn voice_import_low_space_copies_nothing_and_caps_retries() {
    let f = voice_fixture();
    let takes_before = bytes(&root_for(&f));
    let source_before = bytes(&f.profile);
    for attempt in 1..=20 {
        finish_voice(
            &f.config,
            &f.profiles,
            &|volume| {
                assert_eq!(volume, root_for(&f));
                Ok(1024 * 1024 * 1024)
            },
            &|_, _| Ok(()),
        )
        .unwrap();
        assert_eq!(bytes(&root_for(&f)), takes_before);
        assert_eq!(fs::read_dir(root_for(&f)).unwrap().count(), 1);
        let record = f.raw("migration.json");
        let entry = &record["items"]["voice-takes"];
        assert_eq!(record["voice_attempts"], attempt);
        if attempt < 20 {
            assert_eq!(entry["outcome"], "retry-later");
            assert_eq!(entry["reason"], "insufficient-space");
        } else {
            assert_eq!(entry["outcome"], "skip-invalid");
            assert_eq!(entry["reason"], "insufficient-space-after-20-launches");
        }
    }
    finish_voice(
        &f.config,
        &f.profiles,
        &|_| panic!("retry cap was ignored"),
        &|_, _| Ok(()),
    )
    .unwrap();
    assert_eq!(bytes(&f.profile), source_before);
}

#[test]
fn voice_import_defers_entire_growing_song_and_completes_other_songs() {
    use std::cell::Cell;
    let f = voice_fixture();
    let expected = expected_voice_files(&f);
    let mut source_before = bytes(&f.profile);
    let path = PathBuf::from(VOICE_DIR)
        .join(IMPORT_NEW_SONG)
        .join(format!("{COMPLETE_TAKE}.wav"));
    let modified = Cell::new(false);
    finish_voice(&f.config, &f.profiles, &ample_space, &|op, target| {
        if op == "copy-write" && target.file_name() == path.file_name() && !modified.replace(true) {
            OpenOptions::new()
                .append(true)
                .open(f.profile.join(&path))?
                .write_all(&[0, 0])?;
        }
        Ok(())
    })
    .unwrap();
    assert!(modified.get());
    source_before.get_mut(&path).unwrap().extend([0, 0]);
    assert_eq!(bytes(&f.profile), source_before);
    assert!(!root_for(&f).join(IMPORT_NEW_SONG).exists());
    assert!(
        root_for(&f)
            .join(IMPORT_EXISTING_SONG)
            .join(format!("{RECOVERED_TAKE}.json"))
            .is_file()
    );
    let receipt = &f.raw("migration.json")["items"]["voice-takes"];
    assert_eq!(receipt["outcome"], "retry-later");
    assert_eq!(receipt["reason"], "source-changing");
    assert_eq!(receipt["voice_counts"]["takes"], 1);
    source_before
        .get_mut(&path)
        .unwrap()
        .truncate(voice_wav().len());
    fs::write(f.profile.join(&path), &source_before[&path]).unwrap();
    finish_voice(&f.config, &f.profiles, &ample_space, &|_, _| Ok(())).unwrap();
    assert_voice_finished(&f, &expected);
    assert_eq!(bytes(&f.profile), source_before);
}

#[test]
fn voice_import_resumes_a_merge_with_electron_offline() {
    let f = voice_fixture();
    let expected = expected_voice_files(&f);
    let result = finish_voice(&f.config, &f.profiles, &ample_space, &|op, path| {
        if op == "rename"
            && path
                == root_for(&f)
                    .join(IMPORT_EXISTING_SONG)
                    .join(format!("{RECOVERED_TAKE}.wav"))
        {
            return Err(VoiceImportStop.into());
        }
        Ok(())
    });
    assert!(result.unwrap_err().is::<VoiceImportStop>());
    let store = crate::voice::store::Store::new(&f.config).unwrap();
    assert!(store.list(IMPORT_EXISTING_SONG).is_err());
    let offline = f.profile.with_file_name("offline");
    fs::rename(&f.profile, &offline).unwrap();
    let source_before = bytes(&offline);

    finish_voice(&f.config, &f.profiles, &ample_space, &|_, _| Ok(())).unwrap();
    let library = store.list(IMPORT_EXISTING_SONG).unwrap();
    assert!(library.iter().any(|take| take.take_id == RECOVERED_TAKE));
    let imported = PathBuf::from(IMPORT_EXISTING_SONG).join(format!("{RECOVERED_TAKE}.json"));
    assert_eq!(
        fs::read(root_for(&f).join(&imported)).unwrap(),
        expected[&imported]
    );
    let receipt = &f.raw("migration.json")["items"]["voice-takes"];
    assert_eq!(receipt["outcome"], "retry-later");
    assert_eq!(receipt["reason"], "source-profile-unavailable");
    assert_eq!(bytes(&offline), source_before);

    fs::rename(&offline, &f.profile).unwrap();
    finish_voice(&f.config, &f.profiles, &ample_space, &|_, _| Ok(())).unwrap();
    assert_voice_finished(&f, &expected);
    assert_eq!(bytes(&f.profile), source_before);
}

#[test]
fn voice_import_skips_oversized_wav_before_probing_space() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    f.import();
    write_take(&f.profile, IMPORT_NEW_SONG, ORPHAN_TAKE, None, WAV_FIXTURE);
    let wav = f
        .profile
        .join(VOICE_DIR)
        .join(IMPORT_NEW_SONG)
        .join(format!("{ORPHAN_TAKE}.wav"));
    OpenOptions::new()
        .write(true)
        .open(&wav)
        .unwrap()
        .set_len(4 * 1024 * 1024 * 1024 + 1)
        .unwrap();
    finish_voice(
        &f.config,
        &f.profiles,
        &|_| panic!("oversized file entered the space budget"),
        &|_, _| Ok(()),
    )
    .unwrap();
    assert_eq!(fs::read_dir(root_for(&f)).unwrap().count(), 0);
    let receipt = &f.raw("migration.json")["items"]["voice-takes"];
    assert_eq!(receipt["outcome"], "skip-invalid");
    assert_eq!(receipt["voice_counts"]["skipped"], 1);
    assert_eq!(fs::metadata(wav).unwrap().len(), 4 * 1024 * 1024 * 1024 + 1);
}

struct Fixture {
    root: PathBuf,
    config: PathBuf,
    profiles: Vec<PathBuf>,
    profile: PathBuf,
    library: PathBuf,
}
impl Fixture {
    fn new(platform: source::Platform, identity: &str) -> Self {
        Self::with_audio_policy(platform, identity, cfg!(windows))
    }
    fn with_audio_policy(platform: source::Platform, identity: &str, windows: bool) -> Self {
        let root = std::env::temp_dir().join(format!(
            "c40-{}-{}",
            std::process::id(),
            SERIAL.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let home = root.join("home");
        fs::create_dir_all(&home).unwrap();
        let appdata = root.join("Roaming");
        let profiles = source::profiles(platform, &home, Some(&appdata));
        let profile = profiles
            .iter()
            .find(|p| p.file_name().unwrap() == identity)
            .unwrap()
            .clone();
        fs::create_dir_all(&profile).unwrap();
        let config = root.join("native");
        let library = root.join("Songs");
        fs::create_dir(&library).unwrap();
        let f = Self {
            root,
            config,
            profiles,
            profile,
            library,
        };
        f.write("settings.json",json!({"projectsRoot":f.library,"language":"ru","releaseNotesSeen":"0.10.0","qwenOfferDismissed":true,"gdrive":{"refreshToken":"DO-NOT-COPY"},"gdriveDirty":{"seq":999}}));
        f.write(
            "window-state.json",
            json!({"x":-100000,"y":-100000,"width":1100,"height":720,"maximized":true}),
        );
        let mut prefs = crate::training_progress::Preferences::default();
        prefs.notation = "movable-do".into();
        f.write(
            "training-preferences.json",
            json!({"formatVersion":1,"preferences":prefs}),
        );
        let receipt = crate::training_progress::tests::complete(
            Kind::Note,
            Task::Imitate,
            1,
            "electron-session",
            false,
        );
        f.write(
            &format!(
                "training-receipts/{}.json",
                crate::project_store::fingerprint(receipt.session_id.as_bytes())
            ),
            serde_json::to_value(receipt).unwrap(),
        );
        f.write("native-handover.json",json!({"formatVersion":1,"product":"desktop","audio":{"nativeOutputUid":playback_uid(windows),"outputId":"chromium-hash","nativeInputUid":"mic","inputChannel":1,"nativeMonitorOutputUid":"speaker","nativeMonitorOutputChannels":[1,0],"monitorGainDb":-12},"karaoke":true,"metronome":{"click":true,"countInBars":1,"volume":0.4,"accent":false,"grid":true},"trainingControls":{"formatVersion":1,"sound":2,"volume":0.8,"tolerance":2,"focus":1,"program":null}}));
        f
    }
    fn write(&self, name: &str, value: Value) {
        let path = self.profile.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, serde_json::to_vec(&value).unwrap()).unwrap();
    }
    fn import(&self) -> Record {
        run(&self.config, &self.profiles, &inventory)
            .unwrap()
            .expect("Importer must record this Electron fixture")
    }
    fn raw(&self, name: &str) -> Value {
        serde_json::from_slice(&fs::read(self.config.join(name)).unwrap()).unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}
fn playback_uid(windows: bool) -> &'static str {
    if windows { "wasapi:speaker" } else { "speaker" }
}
fn inventory() -> Result<Inventory> {
    inventory_for(cfg!(windows))
}
fn inventory_for(windows: bool) -> Result<Inventory> {
    let mut inventory = Inventory {
        devices: vec![
            Device {
                uid: "speaker".into(),
                label: "Speaker".into(),
                inputs: 0,
                outputs: 2,
                input_probe_busy: false,
                output_probe_busy: false,
                ..Default::default()
            },
            Device {
                uid: "mic".into(),
                label: "Mic".into(),
                inputs: 2,
                outputs: 0,
                input_probe_busy: false,
                output_probe_busy: false,
                ..Default::default()
            },
        ],
        default_output: playback_uid(windows).into(),
        default_input: "mic".into(),
    };
    if windows {
        // Real Windows inventory has a separate provider-scoped playback row;
        // the raw speaker row above belongs to independent monitoring.
        let mut playback = inventory.devices[0].clone();
        playback.uid = playback_uid(true).into();
        inventory.devices.push(playback);
    }
    Ok(inventory)
}
// Exercise the Windows fixture contract even on macOS/Linux: playback is
// provider-scoped, while WASAPI capture and independent monitor IDs stay raw.
#[test]
fn windows_audio_fixture_imports_scoped_playback_and_raw_capture() {
    let f = Fixture::with_audio_policy(source::Platform::Windows, "SingZ", true);
    let devices = inventory_for(true).unwrap();
    let handover: Value =
        serde_json::from_slice(&fs::read(f.profile.join("native-handover.json")).unwrap()).unwrap();
    let output = handover["audio"]["nativeOutputUid"].as_str().unwrap();
    crate::audio_devices::validate_output_uid(crate::audio_devices::Provider::Wasapi, output, true)
        .expect("Windows fixture playback must satisfy the production UID policy");
    assert!(
        devices
            .devices
            .iter()
            .any(|d| d.uid == output && d.outputs == 2)
    );
    assert!(
        devices
            .devices
            .iter()
            .any(|d| d.uid == "speaker" && d.outputs == 2)
    );
    run(&f.config, &f.profiles, &|| Ok(devices.clone())).unwrap();
    let audio = f.raw("audio.json");
    assert_eq!(audio["outputUid"], "wasapi:speaker");
    assert_eq!(audio["inputUid"], "mic");
    assert!(audio.get("monitorOutputUid").is_none());
    assert!(audio.get("monitorOutputChannels").is_none());
}
fn bytes(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    fn visit(root: &Path, p: &Path, out: &mut BTreeMap<PathBuf, Vec<u8>>) {
        if let Ok(entries) = fs::read_dir(p) {
            for entry in entries {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    visit(root, &path, out)
                } else {
                    out.insert(
                        path.strip_prefix(root).unwrap().to_owned(),
                        fs::read(path).unwrap(),
                    );
                }
            }
        }
    }
    let mut out = BTreeMap::new();
    visit(root, root, &mut out);
    out
}
fn complete_profile(platform: source::Platform, identity: &str) {
    let f = Fixture::new(platform, identity);
    let before = bytes(&f.profile);
    let library_before = bytes(&f.library);
    let record = f.import();
    assert_eq!(record.profile, identity);
    assert_eq!(f.raw("library.json")["projectsRoot"], json!(f.library));
    assert_eq!(f.raw("language.json")["language"], "ru");
    assert_eq!(
        f.raw("release-highlights.json")["releaseNotesSeen"],
        "0.10.0"
    );
    let window = f.raw("window-state-native.json");
    assert_eq!(
        window["normal"],
        json!({"x":0.0,"y":0.0,"width":1100.0,"height":720.0})
    );
    assert_eq!(window["maximized"], true);
    assert_eq!(f.raw("audio.json")["inputUid"], "mic");
    assert_eq!(
        f.raw("audio.json")["outputUid"],
        playback_uid(cfg!(windows))
    );
    assert_eq!(f.raw("audio.json")["karaoke"], true);
    assert_eq!(f.raw("metronome.json")["volume"], 0.4);
    assert_eq!(f.raw("training-controls.json")["sound"], 2);
    assert_eq!(
        f.raw("training-preferences.json")["preferences"]["notation"],
        "movable-do"
    );
    assert_eq!(
        crate::training_store::load_receipts(&f.config)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(record.qwen_offer_dismissed, Some(true));
    assert!(
        !String::from_utf8(fs::read(f.config.join("migration.json")).unwrap())
            .unwrap()
            .contains("DO-NOT-COPY")
    );
    assert!(!f.config.join("gdrive").exists());
    assert_eq!(bytes(&f.profile), before);
    assert_eq!(bytes(&f.library), library_before);
}
macro_rules! profile_test {
    ($name:ident,$platform:ident,$identity:literal) => {
        #[test]
        fn $name() {
            complete_profile(source::Platform::$platform, $identity)
        }
    };
}
profile_test!(mac_packaged_profile, Mac, "SingZ");
profile_test!(mac_development_profile, Mac, "singz");
profile_test!(mac_driver_profile, Mac, "Electron");
profile_test!(windows_packaged_profile, Windows, "SingZ");
profile_test!(windows_development_profile, Windows, "singz");
profile_test!(windows_driver_profile, Windows, "Electron");
#[test]
fn rerun_keeps_native_and_source_bytes_even_after_electron_changes() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    f.import();
    let native = bytes(&f.config);
    f.write(
        "settings.json",
        json!({"language":"ja","projectsRoot":f.root}),
    );
    let electron = bytes(&f.profile);
    f.import();
    assert_eq!(bytes(&f.config), native);
    assert_eq!(bytes(&f.profile), electron);
}
#[test]
fn corrupt_settings_retry_other_items_succeed_then_recover() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    fs::write(f.profile.join("settings.json"), b"{\"language\":").unwrap();
    let r = f.import();
    assert_eq!(r.items["language"].outcome, Outcome::RetryLater);
    assert!(!f.config.join("language.json").exists());
    assert_eq!(f.raw("audio.json")["inputUid"], "mic");
    f.write("settings.json", json!({"language":"ja"}));
    assert_eq!(f.import().items["language"].outcome, Outcome::Import);
    assert_eq!(f.raw("language.json")["language"], "ja");
}
#[test]
fn preserves_native_choices_and_unknown_fields() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    fs::create_dir_all(&f.config).unwrap();
    fs::write(
        f.config.join("language.json"),
        br#"{"version":1,"language":"ja","future":true}"#,
    )
    .unwrap();
    fs::write(
        f.config.join("audio.json"),
        br#"{"outputUid":"native-choice","future":true}"#,
    )
    .unwrap();
    let lang = fs::read(f.config.join("language.json")).unwrap();
    let r = f.import();
    assert_eq!(r.items["language"].outcome, Outcome::KeptNative);
    assert_eq!(r.items["audio"].outcome, Outcome::KeptNative);
    assert_eq!(fs::read(f.config.join("language.json")).unwrap(), lang);
    assert_eq!(f.raw("audio.json")["future"], true);
    assert_eq!(f.raw("audio.json")["outputUid"], "native-choice");
}
#[test]
fn defaults_can_be_replaced_and_legacy_training_upgrades() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    fs::create_dir_all(&f.config).unwrap();
    fs::write(
        f.config.join("language.json"),
        br#"{"version":1,"language":"system","extra":4}"#,
    )
    .unwrap();
    f.write("training-preferences.json",json!({"formatVersion":1,"preferences":{"formatVersion":1,"range":{"lowMidi":45,"highMidi":75},"notation":"movable-do","taskMode":"imitate","direction":"both","intervalSizes":[2,3],"chordDegrees":[1,3,5]}}));
    f.import();
    assert_eq!(f.raw("language.json")["language"], "ru");
    assert_eq!(f.raw("language.json")["extra"], 4);
    assert_eq!(
        f.raw("training-preferences.json")["preferences"]["range"]["lowMidi"],
        45
    );
}
#[test]
fn missing_export_is_recorded_and_never_reimported() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    fs::remove_file(f.profile.join("native-handover.json")).unwrap();
    let r = f.import();
    assert_eq!(r.items["audio"].reason, "handover-absent");
    assert!(!f.config.join("audio.json").exists());
    f.write(
        "native-handover.json",
        json!({"formatVersion":1,"product":"desktop","karaoke":true}),
    );
    let native = bytes(&f.config);
    f.import();
    assert_eq!(bytes(&f.config), native);
}
#[test]
fn unknown_export_version_is_skipped_without_using_its_fields() {
    let f = Fixture::new(source::Platform::Windows, "SingZ");
    f.write("native-handover.json",json!({"formatVersion":999,"product":"desktop","audio":{"nativeInputUid":"mic"},"karaoke":true}));
    let r = f.import();
    assert_eq!(
        r.items["audio"].reason,
        "handover-unsupported-version-or-product"
    );
    assert!(!f.config.join("audio.json").exists());
}
#[test]
fn stale_devices_and_chromium_ids_are_never_native_routes() {
    let f = Fixture::new(source::Platform::Windows, "SingZ");
    f.write("native-handover.json",json!({"formatVersion":1,"product":"desktop","audio":{"outputId":"speaker","inputId":"mic","nativeInputUid":"gone","nativeMonitorOutputUid":"gone"}}));
    f.import();
    let audio = f.raw("audio.json");
    assert!(audio.get("outputUid").is_none());
    assert!(audio.get("inputUid").is_none());
    assert!(audio.get("monitorOutputUid").is_none());
}
#[test]
fn invalid_roots_are_skipped_and_packaged_profile_wins() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    for other in f.profiles.iter().skip(1) {
        fs::create_dir_all(other).unwrap();
        fs::write(other.join("settings.json"), br#"{"language":"ja"}"#).unwrap();
    }
    f.write(
        "settings.json",
        json!({"language":"ru","projectsRoot":"relative"}),
    );
    let r = f.import();
    assert_eq!(r.items["library"].outcome, Outcome::SkipInvalid);
    assert_eq!(f.raw("language.json")["language"], "ru");
    assert!(!f.config.join("library.json").exists());
}
#[test]
fn missing_library_is_not_created() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    let root = f.root.join("not-created");
    f.write("settings.json", json!({"projectsRoot":root}));
    let r = f.import();
    assert_eq!(r.items["library"].outcome, Outcome::RetryLater);
    assert!(!root.exists());
}
#[test]
fn box_is_ignored_even_when_it_has_a_complete_profile() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    let box_path = f.profile.with_file_name("SingZ Box");
    fs::rename(&f.profile, &box_path).unwrap();
    // An empty driver profile records skips; Box's valid preferences must not win.
    fs::create_dir_all(&f.profiles[2]).unwrap();
    let r = f.import();
    assert_eq!(r.profile, "Electron");
    assert!(!f.config.join("language.json").exists());
    assert_eq!(r.items["language"].outcome, Outcome::SkipInvalid);
}
#[cfg(unix)]
#[test]
fn linked_source_is_never_opened_and_can_retry() {
    use std::os::unix::fs::symlink;
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    let target = f.root.join("external.json");
    fs::write(&target, br#"{"language":"ja"}"#).unwrap();
    fs::remove_file(f.profile.join("settings.json")).unwrap();
    symlink(&target, f.profile.join("settings.json")).unwrap();
    let r = f.import();
    assert_eq!(r.items["language"].outcome, Outcome::RetryLater);
    assert!(!f.config.join("language.json").exists());
    assert_eq!(fs::read(target).unwrap(), br#"{"language":"ja"}"#);
}
#[test]
fn corrupt_receipt_does_not_hide_compatible_receipts() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    fs::write(
        f.profile
            .join("training-receipts")
            .join(format!("{}.json", "a".repeat(64))),
        b"{",
    )
    .unwrap();
    let before = bytes(&f.profile);
    let r = f.import();
    assert_eq!(r.items["training-receipts"].outcome, Outcome::RetryLater);
    assert_eq!(
        crate::training_store::load_receipts(&f.config)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(bytes(&f.profile), before);
}
#[test]
fn config_alias_into_electron_is_refused_before_any_write() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    f.import(); // control proves the importer is enabled
    let before = bytes(&f.profile);
    assert!(run(&f.profile, &f.profiles, &inventory).is_err());
    assert_eq!(bytes(&f.profile), before);
}
#[cfg(unix)]
#[test]
fn linked_native_receipt_directory_cannot_write_electron() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    f.import();
    let other = f.root.join("native-alias");
    fs::create_dir(&other).unwrap();
    std::os::unix::fs::symlink(
        f.profile.join("training-receipts"),
        other.join("training-receipts"),
    )
    .unwrap();
    let before = bytes(&f.profile);
    assert!(run(&other, &f.profiles, &inventory).is_err());
    assert_eq!(bytes(&f.profile), before);
}
#[test]
fn oversized_settings_retry_without_touching_electron() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    fs::write(
        f.profile.join("settings.json"),
        vec![b' '; 4 * 1024 * 1024 + 1],
    )
    .unwrap();
    let before = bytes(&f.profile);
    let r = f.import();
    assert_eq!(r.items["language"].outcome, Outcome::RetryLater);
    assert_eq!(bytes(&f.profile), before);
}
#[test]
fn unknown_handover_fields_are_ignored_and_invalid_channels_fall_back() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    let mut raw: Value =
        serde_json::from_slice(&fs::read(f.profile.join("native-handover.json")).unwrap()).unwrap();
    raw["future"] = true.into();
    raw["audio"]["inputChannel"] = 999.into();
    raw["audio"]["nativeMonitorOutputChannels"] = json!([0, 0]);
    raw["trainingControls"]["future"] = true.into();
    f.write("native-handover.json", raw);
    f.import();
    assert_eq!(f.raw("audio.json")["inputChannel"], 0);
    assert!(f.raw("audio.json").get("monitorOutputUid").is_none());
    assert_eq!(f.raw("training-controls.json")["sound"], 2);
}
#[test]
fn existing_default_audio_and_metronome_allow_import_and_keep_unknown_fields() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    fs::create_dir_all(&f.config).unwrap();
    fs::write(
        f.config.join("audio.json"),
        br#"{"outputUid":"","inputUid":"","inputChannel":0,"future":9}"#,
    )
    .unwrap();
    let mut met = serde_json::to_value(crate::beat::Metronome::default()).unwrap();
    met["version"] = 1.into();
    met["future"] = 9.into();
    fs::write(
        f.config.join("metronome.json"),
        serde_json::to_vec(&met).unwrap(),
    )
    .unwrap();
    let r = f.import();
    assert_eq!(r.items["audio"].outcome, Outcome::Import);
    assert_eq!(r.items["metronome"].outcome, Outcome::Import);
    assert_eq!(f.raw("audio.json")["future"], 9);
    assert_eq!(f.raw("audio.json")["inputUid"], "mic");
    assert_eq!(f.raw("metronome.json")["future"], 9);
    assert_eq!(f.raw("metronome.json")["click"], true);
}
#[test]
fn native_library_release_training_and_window_are_retained() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    fs::create_dir_all(&f.config).unwrap();
    let native_library = f.root.join("native-songs");
    fs::create_dir(&native_library).unwrap();
    fs::write(
        f.config.join("library.json"),
        serde_json::to_vec(&json!({"projectsRoot":native_library})).unwrap(),
    )
    .unwrap();
    fs::write(
        f.config.join("release-highlights.json"),
        br#"{"version":1,"releaseNotesSeen":"0.26.7"}"#,
    )
    .unwrap();
    let mut prefs = crate::training_progress::Preferences::default();
    prefs.notation = "scale-degrees".into();
    fs::write(
        f.config.join("training-preferences.json"),
        serde_json::to_vec(&json!({"formatVersion":1,"preferences":prefs})).unwrap(),
    )
    .unwrap();
    fs::write(
        f.config.join("window-state-native.json"),
        br#"{"version":1,"normal":{"x":10,"y":20,"width":1240,"height":820},"maximized":false}"#,
    )
    .unwrap();
    let before = bytes(&f.config);
    let r = f.import();
    for key in ["library", "release-notes", "training-preferences", "window"] {
        assert_eq!(r.items[key].outcome, Outcome::KeptNative);
    }
    let after = bytes(&f.config);
    for (path, original) in before {
        assert_eq!(after[&path], original);
    }
}
#[test]
fn no_desktop_profile_is_a_durable_first_run_outcome() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    fs::rename(&f.profile, f.profile.with_file_name("SingZ Box")).unwrap();
    let r = f.import();
    assert_eq!(r.items["language"].reason, "desktop-profile-absent");
    let before = bytes(&f.config);
    fs::create_dir_all(&f.profile).unwrap();
    f.write("settings.json", json!({"language":"ja"}));
    f.import();
    assert_eq!(bytes(&f.config), before);
    assert!(!f.config.join("language.json").exists());
}
#[test]
fn completed_import_survives_removal_of_electron_profile() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    let first = f.import();
    let before = bytes(&f.config);
    fs::remove_dir_all(&f.profile).unwrap();
    assert_eq!(f.import(), first);
    assert_eq!(bytes(&f.config), before);
}
#[test]
fn adoption_never_copies_an_existing_native_library() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    f.import();
    let old = f.root.join("old-native-library");
    fs::create_dir(&old).unwrap();
    fs::write(old.join("keep.txt"), b"never relocate me").unwrap();
    let before = bytes(&old);
    let config = crate::project_library::Config {
        home: f.root.clone(),
        default_root: old.clone(),
        preferences: f.root.join("second-native/library.json"),
        override_root: None,
        one_drive: None,
    };
    crate::project_library::import_root(&config, &f.library).unwrap();
    assert_eq!(bytes(&old), before);
    assert!(!f.library.join("keep.txt").exists());
    assert!(bytes(&f.library).is_empty());
}
#[test]
fn receipt_collision_keeps_native_history_and_records_retry() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    let mut receipt = crate::training_progress::tests::complete(
        Kind::Note,
        Task::Imitate,
        1,
        "electron-session",
        false,
    );
    receipt.completed_at += 1;
    crate::training_store::record(&f.config, &receipt).unwrap();
    let before = bytes(&f.config.join("training-receipts"));
    let r = f.import();
    assert_eq!(r.items["training-receipts"].outcome, Outcome::RetryLater);
    assert_eq!(bytes(&f.config.join("training-receipts")), before);
    assert_eq!(
        crate::training_store::load_receipts(&f.config).unwrap(),
        vec![receipt]
    );
}

#[test]
fn review_large_electron_settings_imports_without_copying_secrets() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    let mut settings: Value =
        serde_json::from_slice(&fs::read(f.profile.join("settings.json")).unwrap()).unwrap();
    settings["gdriveDirty"]["dirs"] = json!({"long-path": "x".repeat(300*1024)});
    f.write("settings.json", settings);
    let before = bytes(&f.profile);
    let record = f.import();
    assert_eq!(record.items["language"].outcome, Outcome::Import);
    assert_eq!(f.raw("language.json")["language"], "ru");
    assert_eq!(bytes(&f.profile), before);
    assert!(fs::metadata(f.config.join("migration.json")).unwrap().len() < 16384);
}
#[cfg(unix)]
#[test]
fn review_symlinked_ancestor_is_supported_but_final_links_stay_refused() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    let alias = f.root.join("linked-home");
    std::os::unix::fs::symlink(f.profile.parent().unwrap(), &alias).unwrap();
    let record = run(&f.config, &[alias.join("SingZ")], &inventory)
        .unwrap()
        .unwrap();
    assert_eq!(record.items["language"].outcome, Outcome::Import);
    let real = f.root.join("real-native");
    fs::create_dir(&real).unwrap();
    let config_alias = f.root.join("config-ancestor");
    std::os::unix::fs::symlink(&real, &config_alias).unwrap();
    assert!(run(&config_alias.join("native"), &f.profiles, &inventory).is_ok());
}
#[test]
fn review_unmounted_library_retries_then_imports_when_available() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    let root = f.root.join("external-volume/Songs");
    f.write("settings.json", json!({"projectsRoot":root}));
    assert_eq!(f.import().items["library"].outcome, Outcome::RetryLater);
    assert!(!root.exists());
    fs::create_dir_all(&root).unwrap();
    assert_eq!(f.import().items["library"].outcome, Outcome::Import);
    assert_eq!(f.raw("library.json")["projectsRoot"], json!(root));
}
#[test]
fn review_library_retry_budget_is_terminal_after_twenty_launches() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    f.write(
        "settings.json",
        json!({"projectsRoot":f.root.join("absent")}),
    );
    let mut record = serde_json::to_value(f.import()).unwrap();
    record["items"]["library"] = json!({"outcome":"retry-later","reason":"library-unavailable"});
    record["library_attempts"] = 19.into();
    fs::write(
        f.config.join("migration.json"),
        serde_json::to_vec(&record).unwrap(),
    )
    .unwrap();
    let record = f.import();
    assert_eq!(record.items["library"].outcome, Outcome::SkipInvalid);
    assert_eq!(
        record.items["library"].reason,
        "library-unavailable-after-20-launches"
    );
}
#[test]
fn review_library_probe_executes_off_the_calling_thread() {
    let caller = std::thread::current().id();
    let result = root_probe(PathBuf::from("/fixture"), move |root| {
        assert_ne!(std::thread::current().id(), caller);
        Ok(root)
    });
    assert!(result.is_ok());
}
#[test]
fn review_library_probe_deadline_discards_late_result() {
    let start = std::time::Instant::now();
    let result = root_probe(PathBuf::from("/fixture"), |root| {
        std::thread::sleep(std::time::Duration::from_secs(3));
        Ok(root)
    });
    assert!(start.elapsed() < std::time::Duration::from_millis(2800));
    assert!(result.is_err());
}
#[test]
fn review_before_window_does_not_query_audio_inventory() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    let queried = std::cell::Cell::new(false);
    let record = run_before_window(&f.config, &f.profiles, &|| {
        queried.set(true);
        inventory()
    })
    .unwrap()
    .unwrap();
    assert!(!queried.get());
    assert_eq!(record.items["audio"].outcome, Outcome::RetryLater);
    assert!(!f.config.join("audio.json").exists() || f.raw("audio.json").get("inputUid").is_none());
    assert_eq!(finish_audio(&f.config, &f.profiles, &inventory).unwrap(), 1);
    assert_eq!(f.raw("audio.json")["inputUid"], "mic");
    let raced = Fixture::new(source::Platform::Mac, "SingZ");
    run_before_window(&raced.config, &raced.profiles, &inventory).unwrap();
    finish_audio(&raced.config, &raced.profiles, &|| {
        fs::write(
            raced.config.join("audio.json"),
            br#"{"outputUid":"singer-choice"}"#,
        )?;
        inventory()
    })
    .unwrap();
    assert_eq!(raced.raw("audio.json")["outputUid"], "singer-choice");
    assert!(raced.raw("audio.json").get("inputUid").is_none());
}
#[test]
fn review_changed_profile_candidates_preserve_history_and_pending_items() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    let mut record = f.import();
    record.items.insert(
        "audio".into(),
        Entry::new(Outcome::RetryLater, "pending-audio"),
    );
    fs::write(
        f.config.join("migration.json"),
        serde_json::to_vec(&record).unwrap(),
    )
    .unwrap();
    let before = bytes(&f.config);
    let other = f.root.join("other-config/Electron");
    let result = run(&f.config, &[other], &inventory).unwrap().unwrap();
    assert_eq!(result, record);
    assert_eq!(bytes(&f.config), before);
}
#[test]
fn review_imported_window_is_centered_on_the_native_display() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    f.import();
    let window = crate::desktop_window_state::StateStore::load(&f.config).resolve(&[
        crate::desktop_window_state::DisplaySnapshot {
            uuid: "primary".into(),
            visible: crate::desktop_window_state::Bounds {
                x: 0.,
                y: 0.,
                width: 2000.,
                height: 1200.,
            },
            primary: true,
        },
    ]);
    assert_eq!(window.normal.x, 450.);
    assert_eq!(window.normal.y, 240.);
    let mut store = crate::desktop_window_state::StateStore::load(&f.config);
    store.observe(
        crate::desktop_window_state::WindowSnapshot {
            normal: window.normal,
            display_uuid: window.display_uuid,
            maximized: window.maximized,
        },
        std::time::Instant::now(),
    );
    assert!(store.flush());
    let normal = f.raw("window-state-native.json")["normal"].clone();
    assert_eq!(normal["x"], 450.);
    assert_eq!(normal["y"], 240.);
}
#[test]
fn review_stray_receipt_files_do_not_block_history() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    f.write("training-receipts/.DS_Store", json!({}));
    let record = f.import();
    assert_eq!(record.items["training-receipts"].outcome, Outcome::Import);
    assert_eq!(
        crate::training_store::load_receipts(&f.config)
            .unwrap()
            .len(),
        1
    );
}
#[test]
fn review_summary_counts_only_new_imports_in_this_run() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    let (_, first) = run_fresh(&f.config, &f.profiles, &inventory).unwrap();
    assert!(first > 0);
    let (_, again) = run_fresh(&f.config, &f.profiles, &inventory).unwrap();
    assert_eq!(again, 0);
}
// C-44 round trip: the committed fixture is exactly what the Electron writer
// (src/main/native-handover-file.ts) produced, checked by tests/unit/native-handover.test.ts.
#[test]
fn electron_writer_export_is_imported_with_its_exact_values() {
    let f = Fixture::new(source::Platform::Mac, "SingZ");
    fs::write(
        f.profile.join("native-handover.json"),
        include_bytes!("../../tests/fixtures/electron-native-handover.json"),
    )
    .unwrap();
    let r = f.import();
    for item in ["audio", "metronome", "karaoke", "training-controls"] {
        assert_eq!(r.items[item].outcome, Outcome::Import, "{item}");
    }
    let audio = f.raw("audio.json");
    assert_eq!(audio["inputUid"], "mic");
    assert_eq!(audio["inputChannel"], 1);
    assert!(audio.get("monitorOutputUid").is_none());
    assert!(audio.get("monitorOutputChannels").is_none());
    assert!(audio.get("voiceMonitorGainDb").is_none());
    assert_eq!(audio["karaoke"], true);
    let met = f.raw("metronome.json");
    assert_eq!(
        (met["click"].clone(), met["countInBars"].clone(), met["volume"].clone(), met["accent"].clone(), met["grid"].clone()),
        (json!(true), json!(1), json!(0.4), json!(false), json!(true))
    );
    let controls = f.raw("training-controls.json");
    assert_eq!(controls["sound"], 2);
    assert_eq!(controls["volume"].as_f64().map(|v| (v * 100.).round()), Some(80.));
    assert_eq!(controls["tolerance"], 2);
    assert_eq!(controls["focus"], 0);
    assert_eq!(controls["program"], json!({"level":1,"startedAt":1700000000000u64}));
}
