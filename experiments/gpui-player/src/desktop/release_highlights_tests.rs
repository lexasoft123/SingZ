use super::*;

#[test]
fn native_release_version_accepts_prereleases_with_semver_precedence() {
    assert!(valid_version("0.27.0-beta.2"));
    assert!(!valid_version("0.27.0-"));
    assert_eq!(compare("0.27.0-beta.2", "0.27.0"), Ordering::Less);
}
/// The latest bundled release, which a plain release build reports as its running
/// version. Acknowledgement and locale logic is driven with it instead of
/// `CURRENT_VERSION`: a hyphenated test build is never announced (see
/// `hyphenated_test_build_is_never_announced_but_still_baselines_a_fresh_install`).
fn bundled_release() -> &'static str {
    &content().version
}
struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "singz-release-highlights-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, AtomicOrdering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(path.canonicalize().unwrap())
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn bundled_current_version_matches_the_actual_desktop_package() {
    let package: Value = serde_json::from_str(include_str!("../../../../package.json")).unwrap();
    assert_eq!(CURRENT_VERSION, package["version"]);
    // Mirrors scripts/check-release-highlights.cjs: a release bundles its own
    // highlights, while a -suffixed test build may bundle older ones but never newer.
    match CURRENT_VERSION.split_once('-') {
        None => assert_eq!(CURRENT_VERSION, content().version),
        Some((base, _)) => assert_ne!(compare(&content().version, base), Ordering::Greater),
    }
    assert!(content().releases.iter().any(|release| release.version == content().version));
}
#[test]
fn hyphenated_test_build_is_never_announced_but_still_baselines_a_fresh_install() {
    // Mirrors Electron: validReleaseVersion rejects a -suffix, so a test build shows
    // no automatic or manual notes for itself and cannot acknowledge any, while a
    // fresh install still records its version as the baseline. The literal keeps the
    // test meaningful once CURRENT_VERSION is a plain release again.
    assert_eq!(
        notes(CURRENT_VERSION, None, "en").is_some(),
        !CURRENT_VERSION.contains('-'),
        "only a plain release announces itself"
    );
    let mut builds = vec!["99.0.0-beta.2"];
    if CURRENT_VERSION.contains('-') {
        builds.push(CURRENT_VERSION);
    }
    for build in builds {
        // Bundled releases newer than the saved 0.26.1 and not newer than the build
        // exist, so only the suffix keeps them out of the automatic announcement.
        assert!(content().releases.iter().any(|release| {
            compare(&release.version, "0.26.1") == Ordering::Greater
                && compare(&release.version, build) != Ordering::Greater
        }));
        assert!(notes(build, None, "en").is_none(), "manual {build}");
        assert!(notes(build, Some("0.26.1"), "en").is_none(), "automatic {build}");
        let fresh = Fixture::new();
        assert_eq!(load(&fresh.0, build, false).unwrap().seen.as_deref(), Some(build));
        assert!(notes(build, Some(build), "en").is_none());
        let returning = Fixture::new();
        let saved = br#"{"version":1,"releaseNotesSeen":"0.26.1","keep":true}"#;
        fs::write(returning.0.join(NAME), saved).unwrap();
        assert_eq!(
            acknowledge(&returning.0, build, build).unwrap_err().to_string(),
            "Release notes are unavailable"
        );
        assert_eq!(fs::read(returning.0.join(NAME)).unwrap(), saved);
        let worker = Fixture::new();
        fs::write(worker.0.join("audio.json"), b"{}").unwrap();
        let service = Service::start(worker.0.clone(), build);
        service.acknowledge().unwrap();
        let view = service.view.clone();
        drop(service);
        let snapshot = view.lock().unwrap().clone();
        assert!(snapshot.state.seen.is_none(), "{build}");
        assert_eq!(snapshot.error.as_deref(), Some("Release notes are unavailable"));
        assert!(!worker.0.join(NAME).exists());
    }
    let fresh = Fixture::new();
    drop(Service::new(fresh.0.clone()));
    assert_eq!(
        load(&fresh.0, announced_version(), true).unwrap().seen.as_deref(),
        Some(announced_version())
    );
}
#[test]
fn announced_version_is_the_running_version_unless_a_ui_tests_build_names_a_plain_one() {
    const NAME: &str = "SINGZ_GPUI_RELEASE_ANNOUNCED_VERSION";
    const TEST: &str = "release_highlights::tests::announced_version_is_the_running_version_unless_a_ui_tests_build_names_a_plain_one";
    if let Some(value) = std::env::var_os(NAME) {
        // Child process: the answer is cached once per process, so each value needs its own.
        let value = value.into_string().unwrap();
        let expected = if cfg!(feature = "ui-tests") && plain_release(&value) {
            value.as_str()
        } else {
            CURRENT_VERSION
        };
        assert_eq!(announced_version(), expected);
        return;
    }
    assert_eq!(announced_version(), CURRENT_VERSION);
    for value in ["0.26.7", "99.0.0", "0.26.7-beta.1", "0.26.7+build", "0.26", ""] {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([TEST, "--exact"])
            .env(NAME, value)
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(output.status.success(), "{value:?}: {stdout}");
        assert!(stdout.contains("1 passed"), "{value:?} did not run the child: {stdout}");
    }
}
#[test]
fn first_launch_manual_reopen_and_pre_feature_install_follow_desktop_rules() {
    let release = bundled_release();
    let f = Fixture::new();
    let fresh = load(&f.0, release, false).unwrap();
    assert_eq!(fresh.seen.as_deref(), Some(release));
    assert!(notes(release, fresh.seen.as_deref(), "en").is_none());
    assert!(notes(release, None, "en").is_some());
    let returning = Fixture::new();
    let state = load(&returning.0, release, true).unwrap();
    assert!(state.seen.is_none());
    assert!(notes(release, state.seen.as_deref(), "en").is_some());
    let seen = acknowledge(&returning.0, release, release).unwrap();
    assert_eq!(seen.seen.as_deref(), Some(release));
    assert!(
        notes(
            release,
            load(&returning.0, release, true)
                .unwrap()
                .seen
                .as_deref(),
            "en"
        )
        .is_none()
    );
}
#[test]
fn skipped_releases_are_newest_first_and_desktop_never_adopts_mobile_only_highlights() {
    let notes = notes("0.26.5", Some("0.26.1"), "en").unwrap();
    assert_eq!(
        notes
            .entries
            .iter()
            .map(|entry| entry.version.as_str())
            .collect::<Vec<_>>(),
        vec!["0.26.5", "0.26.4", "0.26.3", "0.26.2"]
    );
    let ids: Vec<_> = notes
        .entries
        .iter()
        .flat_map(|entry| &entry.highlights)
        .map(|item| item.id.as_str())
        .collect();
    assert!(ids.contains(&"song-output"));
    assert!(ids.contains(&"desktop-training"));
    for mobile in ["practice-flow", "duo", "android-cues"] {
        assert!(!ids.contains(&mobile));
    }
    assert!(
        notes
            .entries
            .iter()
            .flat_map(|entry| &entry.highlights)
            .all(|item| !item.desktop_only)
    );
    assert_eq!(
        notes.url,
        "https://github.com/lexasoft123/SingZ/releases/tag/v0.26.5"
    );
}
#[test]
fn malformed_previous_is_current_only_and_malformed_current_is_unavailable() {
    let release = bundled_release();
    // Without this the equality below would compare two `None`s.
    assert!(notes(release, None, "en").is_some());
    for invalid in ["", "v0.26.5", "0.26", " 0.26.5", "0.26.5\n", "٠.٢٦.٥"] {
        assert!(!valid_version(invalid));
        assert!(notes(invalid, None, "en").is_none());
        assert_eq!(
            notes(release, Some(invalid), "en"),
            notes(release, None, "en")
        );
    }
    assert!(valid_version("0.26.5-beta.1"));
    assert!(valid_version("00.026.005"));
    assert!(notes("00.026.005", None, "en").is_none());
    let padded_current = release
        .split('.')
        .map(|part| format!("00{part}"))
        .collect::<Vec<_>>()
        .join(".");
    assert!(notes(release, Some(&padded_current), "en").is_none());
}
#[test]
fn locale_resolution_preserves_supported_translations_and_falls_back_to_english() {
    let release = bundled_release();
    let title = |locale| {
        notes("0.26.5", None, locale).unwrap().entries[0].highlights[0]
            .title
            .clone()
    };
    assert_eq!(title("ru_RU"), "Громкость для каждой песни");
    assert_eq!(title("zh-Hant-HK"), title("zh-TW"));
    assert_eq!(title("zh-Hans-CN"), title("zh-CN"));
    assert_eq!(title("zh-US"), title("en"));
    assert_eq!(title("fr-FR"), title("en"));
    assert_eq!(title("tl-PH"), title("fil"));
    assert_eq!(title("in-ID"), title("id"));
    for locale in [
        "en", "ru", "zh-CN", "zh-TW", "hi", "ja", "ko", "th", "id", "vi", "fil", "ms", "tr",
    ] {
        assert!(
            notes(release, None, locale)
                .unwrap()
                .entries
                .iter()
                .flat_map(|entry| &entry.highlights)
                .all(|item| !item.title.is_empty() && !item.description.is_empty())
        );
    }
}
#[test]
fn acknowledgement_is_monotonic_across_downgrades_and_preserves_foreign_fields() {
    let release = bundled_release();
    let f = Fixture::new();
    fs::write(
        f.0.join(NAME),
        br#"{"version":1,"releaseNotesSeen":"0.26.4","future":{"large":1234567890123456789}}"#,
    )
    .unwrap();
    assert_eq!(
        acknowledge(&f.0, "0.26.3", "0.26.3")
            .unwrap()
            .seen
            .as_deref(),
        Some("0.26.4")
    );
    acknowledge(&f.0, release, release).unwrap();
    let raw = read(&f.0).unwrap().raw;
    assert_eq!(raw["future"]["large"], json!(1234567890123456789u64));
    assert!(notes("0.26.3", Some(release), "en").is_none());
    assert!(notes("0.26.3", None, "en").is_some());
}
#[test]
fn unavailable_or_wrong_running_release_cannot_be_acknowledged() {
    let release = bundled_release();
    let f = Fixture::new();
    for (current, seen) in [
        (release, "0.26.4"),
        ("99.0.0", "99.0.0"),
        ("bad", "bad"),
    ] {
        assert!(acknowledge(&f.0, current, seen).is_err());
        assert!(!f.0.join(NAME).exists());
    }
}
#[test]
fn invalid_saved_version_can_be_repaired_but_malformed_documents_are_not_overwritten() {
    let release = bundled_release();
    let f = Fixture::new();
    fs::write(
        f.0.join(NAME),
        br#"{"version":1,"releaseNotesSeen":"legacy","keep":true}"#,
    )
    .unwrap();
    assert_eq!(
        load(&f.0, release, true).unwrap().seen.as_deref(),
        Some("legacy")
    );
    acknowledge(&f.0, release, release).unwrap();
    assert_eq!(read(&f.0).unwrap().raw["keep"], true);
    for broken in [
        b"{broken".as_slice(),
        br#"{"version":2,"releaseNotesSeen":"future"}"#.as_slice(),
        br#"{"releaseNotesSeen":42}"#.as_slice(),
    ] {
        fs::write(f.0.join(NAME), broken).unwrap();
        assert!(load(&f.0, release, false).is_err());
        assert!(acknowledge(&f.0, release, release).is_err());
        assert_eq!(fs::read(f.0.join(NAME)).unwrap(), broken);
    }
}
#[test]
fn busy_lease_refuses_before_write_then_retry_is_durable_and_cleans_temps() {
    let release = bundled_release();
    let f = Fixture::new();
    let held = lease(&f.0).unwrap();
    assert!(acknowledge(&f.0, release, release).is_err());
    assert!(!f.0.join(NAME).exists());
    drop(held);
    acknowledge(&f.0, release, release).unwrap();
    assert_eq!(
        load(&f.0, release, true).unwrap().seen.as_deref(),
        Some(release)
    );
    assert!(fs::read_dir(&f.0).unwrap().all(|entry| {
        !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".tmp")
    }));
}
#[cfg(unix)]
#[test]
fn linked_state_and_lock_are_refused_without_writing_the_target() {
    let release = bundled_release();
    let f = Fixture::new();
    let foreign = f.0.join("foreign");
    fs::write(&foreign, b"private").unwrap();
    std::os::unix::fs::symlink(&foreign, f.0.join(NAME)).unwrap();
    assert!(load(&f.0, release, false).is_err());
    assert!(acknowledge(&f.0, release, release).is_err());
    assert_eq!(fs::read(&foreign).unwrap(), b"private");
    fs::remove_file(f.0.join(NAME)).unwrap();
    fs::remove_file(f.0.join(".release-highlights.lock")).unwrap();
    std::os::unix::fs::symlink(&foreign, f.0.join(".release-highlights.lock")).unwrap();
    assert!(acknowledge(&f.0, release, release).is_err());
    assert!(!f.0.join(NAME).exists());
    assert_eq!(fs::read(foreign).unwrap(), b"private");
}
#[test]
fn worker_distinguishes_fresh_and_pre_feature_native_installs_and_flushes_ack_on_drop() {
    let release = bundled_release();
    let fresh = Fixture::new();
    let service = Service::start(fresh.0.clone(), release);
    drop(service);
    assert_eq!(
        load(&fresh.0, release, true)
            .unwrap()
            .seen
            .as_deref(),
        Some(release)
    );
    let old = Fixture::new();
    fs::write(old.0.join("audio.json"), b"{}").unwrap();
    let service = Service::start(old.0.clone(), release);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while !service.snapshot().loaded {
        assert!(std::time::Instant::now() < deadline);
        std::thread::yield_now();
    }
    assert!(service.snapshot().state.seen.is_none());
    assert!(service.snapshot().error.is_none());
    service.acknowledge().unwrap();
    drop(service);
    assert_eq!(
        load(&old.0, release, true).unwrap().seen.as_deref(),
        Some(release)
    );
    assert_eq!(fs::read(old.0.join("audio.json")).unwrap(), b"{}");
}
#[test]
fn serialized_domain_uses_source_wire_names_and_lowercase_icons() {
    let release = bundled_release();
    let notes = notes(release, None, "en").unwrap();
    let raw = serde_json::to_value(&notes).unwrap();
    let item = &raw["entries"][0]["highlights"][0];
    assert_eq!(item["icon"], "controls");
    assert_eq!(item["desktopOnly"], false);
    assert!(item.get("desktop_only").is_none());
    assert_eq!(serde_json::from_value::<ReleaseNotes>(raw).unwrap(), notes);
}
#[test]
fn external_state_changes_refuse_publication_and_leave_no_private_temporary() {
    let release = bundled_release();
    for initially_present in [false, true] {
        let f = Fixture::new();
        if initially_present {
            acknowledge(&f.0, "0.26.3", "0.26.3").unwrap();
        }
        let captured = read(&f.0).unwrap();
        let external = br#"{"version":1,"releaseNotesSeen":"9.0.0","foreign":"newer"}"#;
        fs::write(f.0.join(NAME), external).unwrap();
        assert!(publish(&f.0, captured, release).is_err());
        assert_eq!(fs::read(f.0.join(NAME)).unwrap(), external);
        assert!(fs::read_dir(&f.0).unwrap().all(|entry| {
            !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .ends_with(".tmp")
        }));
    }
}
#[test]
fn oversized_metadata_is_rejected_without_repair_or_unbounded_read() {
    let release = bundled_release();
    let f = Fixture::new();
    File::create(f.0.join(NAME))
        .unwrap()
        .set_len(LIMIT + 1)
        .unwrap();
    assert!(load(&f.0, release, false).is_err());
    assert!(acknowledge(&f.0, release, release).is_err());
    assert_eq!(fs::metadata(f.0.join(NAME)).unwrap().len(), LIMIT + 1);
}
#[test]
fn concurrently_accepted_versions_never_roll_a_newer_acknowledgement_back() {
    let release = bundled_release();
    let f = Fixture::new();
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(3));
    let mut workers = vec![];
    for version in ["0.26.3", release] {
        let dir = f.0.clone();
        let barrier = barrier.clone();
        workers.push(std::thread::spawn(move || {
            barrier.wait();
            acknowledge(&dir, version, version).ok().map(|_| version)
        }));
    }
    barrier.wait();
    let successes: Vec<_> = workers
        .into_iter()
        .filter_map(|worker| worker.join().unwrap())
        .collect();
    assert!(!successes.is_empty());
    let expected = successes.into_iter().max_by(|a, b| compare(a, b)).unwrap();
    assert_eq!(
        load(&f.0, release, true).unwrap().seen.as_deref(),
        Some(expected)
    );
}
#[test]
fn version_comparison_matches_javascript_number_rounding_for_large_components() {
    assert_eq!(
        compare("9007199254740992.0.0", "9007199254740993.0.0"),
        Ordering::Equal
    );
    assert_eq!(compare("0.026.005", "0.26.5"), Ordering::Equal);
    let huge = "9".repeat(400);
    assert_eq!(
        compare(&format!("{huge}.2.0"), &format!("{huge}.1.0")),
        Ordering::Greater
    );
}
