use super::*;

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        Self::under(std::env::temp_dir())
    }

    fn under(parent: PathBuf) -> Self {
        let path = parent.join(format!(
            "singz-voice-map-{}",
            crate::drive_http::random_id().unwrap()
        ));
        fs::create_dir(&path).unwrap();
        Self(path.canonicalize().unwrap())
    }

    fn dir(&self, name: &str) -> PathBuf {
        let path = self.0.join(name);
        fs::create_dir(&path).unwrap();
        path
    }

    fn store(&self) -> Store {
        Store::new(self.0.join("profile"))
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn publish(store: &Store, from: &Path, staged: &Path, to: &Path, kind: Kind) {
    let transfer = store.begin(from, staged, to, kind).unwrap();
    crate::project_rename::exclusive_move(staged, to).unwrap();
    Transfer::published(Some(transfer));
}

#[test]
fn ownership_survives_replacement_and_two_successive_reuses_stay_separate() {
    let f = Fixture::new();
    let store = f.store();
    let a = f.dir("A");
    let b = f.0.join("B");
    let c = f.0.join("C");
    let original = store.resolve(&a).unwrap();
    assert!(!store.0.exists(), "A legacy lookup wrote profile data");

    publish(&store, &a, &a, &b, Kind::Move);
    let unrelated = f.dir("A");
    let new_owner = store.resolve(&unrelated).unwrap();
    assert_ne!(new_owner, original);
    publish(&store, &a, &a, &c, Kind::Move);
    assert_ne!(store.resolve(&f.dir("A")).unwrap(), new_owner);
    assert_eq!(store.resolve(&c).unwrap(), new_owner);

    // Keep the older inode live so the replacement necessarily has a new file ID.
    fs::rename(&b, f.0.join("Backup")).unwrap();
    let replacement = f.dir("B");
    assert_ne!(identity(&replacement), identity(&f.0.join("Backup")));
    assert_eq!(f.store().resolve(&replacement).unwrap(), original);
}

#[test]
fn a_reserved_path_reclaims_its_owner_after_return_inside_or_outside_the_app() {
    for outside in [false, true] {
        let f = Fixture::new();
        let store = f.store();
        let a = f.dir("A");
        let b = f.0.join("B");
        let owner = store.resolve(&a).unwrap();
        publish(&store, &a, &a, &b, Kind::Move);
        if outside {
            fs::rename(&b, &a).unwrap();
        } else {
            publish(&store, &b, &b, &a, Kind::Move);
        }
        assert_eq!(store.resolve(&a).unwrap(), owner);
        assert_ne!(store.resolve(&f.dir("B")).unwrap(), owner);
    }
}

#[test]
fn case_only_rename_and_rollback_use_the_actual_spelling() {
    let f = Fixture::under(
        std::env::var_os("SINGZ_TAKES_CASE_TEST_ROOT")
            .map_or_else(std::env::temp_dir, PathBuf::from),
    );
    let store = f.store();
    let a = f.dir("Case song");
    let b = f.0.join("CASE SONG");
    let insensitive = b.exists();
    eprintln!("case-insensitive fixture: {insensitive}");
    let owner = store.resolve(&a).unwrap();

    let rollback = store.begin(&a, &a, &b, Kind::Move).unwrap();
    crate::project_rename::exclusive_move(&a, &b).unwrap();
    assert_eq!(
        store.resolve(&b).unwrap(),
        owner,
        "Published case change did not project ownership"
    );
    crate::project_rename::exclusive_move(&b, &a).unwrap();
    drop(rollback);
    assert_eq!(store.resolve(&a).unwrap(), owner);
    assert!(store.read(MAP).unwrap().unwrap().pending.is_empty());

    publish(&store, &a, &a, &b, Kind::Move);
    assert_eq!(f.store().resolve(&b).unwrap(), owner);
    if insensitive {
        assert!(!store.read(MAP).unwrap().unwrap().folders.contains_key(&a));
        assert_eq!(resolve_with_profile(&store, &a), owner);
    } else {
        assert_ne!(store.resolve(&f.dir("Case song")).unwrap(), owner);
    }
}

#[test]
fn composed_publication_uses_the_canonical_spelling_for_confirmation_and_recovery() {
    for recovering in [false, true] {
        let f = Fixture::new();
        let store = f.store();
        let from = f.dir("Before");
        let to = f.0.join("Чайка й ё é");
        let owner = store.resolve(&from).unwrap();
        let mut transfer = store.begin(&from, &from, &to, Kind::Move).unwrap();
        crate::project_rename::exclusive_move(&from, &to).unwrap();
        let actual = to.canonicalize().unwrap();
        eprintln!("Filesystem changed Unicode spelling: {}", actual != to);
        if recovering {
            transfer.publication.take();
            assert_eq!(store.resolve(&actual).unwrap(), owner);
            store.recover().unwrap();
        } else {
            Transfer::published(Some(transfer));
        }
        assert_eq!(store.resolve(&actual).unwrap(), owner);
        let map = store.read(MAP).unwrap().unwrap();
        assert!(map.pending.is_empty());
        assert!(matches!(map.folders.get(&actual), Some(Entry::Owner { id }) if id == &owner));
    }
}

#[test]
fn projection_and_recovery_apply_the_oldest_pending_publication_first() {
    let f = Fixture::new();
    let store = f.store();
    let from = f.dir("Previous location");
    let older_stage = f.dir("Older staging");
    let newer_stage = f.dir("Newer staging");
    let older = f.0.join("Older destination");
    let newer = f.0.join("Newer destination");
    let _older = store
        .begin(&from, &older_stage, &older, Kind::CopyBackedMove)
        .unwrap();
    let _newer = store
        .begin(&from, &newer_stage, &newer, Kind::CopyBackedMove)
        .unwrap();
    fs::rename(older_stage, &older).unwrap();
    fs::rename(newer_stage, &newer).unwrap();
    let newer_identity = identity(&newer);

    let mut projected = store.read(MAP).unwrap().unwrap();
    projected.project(&from);
    assert!(
        matches!(projected.folders.get(&from), Some(Entry::Reserved { directory, .. })
        if *directory == newer_identity)
    );
    store.recover().unwrap();
    assert!(
        matches!(store.read(MAP).unwrap().unwrap().folders.get(&from),
        Some(Entry::Reserved { directory, .. }) if *directory == newer_identity)
    );
}

#[test]
fn second_first_save_prepares_a_distinct_id_even_before_the_first_confirms() {
    let f = Fixture::new();
    let store = f.store();
    let from = f.dir("Working");
    let a_stage = f.dir("First staging");
    let b_stage = f.dir("Second staging");
    let a = f.0.join("First save");
    let b = f.0.join("Second save");
    let original = store.resolve(&from).unwrap();
    let first = store.begin(&from, &a_stage, &a, Kind::FirstSave).unwrap();
    let second = store.begin(&from, &b_stage, &b, Kind::FirstSave).unwrap();
    fs::rename(a_stage, &a).unwrap();
    fs::rename(b_stage, &b).unwrap();
    Transfer::published(Some(first));
    Transfer::published(Some(second));
    assert_eq!(store.resolve(&a).unwrap(), original);
    assert_ne!(store.resolve(&b).unwrap(), original);
}

fn resolve_with_profile(store: &Store, path: &Path) -> String {
    Store::with_test_profile(store.0.clone(), || resolve(path).unwrap())
}

#[test]
fn copy_uses_the_plain_id_else_a_fresh_one_for_a_reused_path() {
    let f = Fixture::new();
    let store = f.store();
    let from = f.dir("Original");
    let to = f.0.join("Copy");
    let moved = f.0.join("Renamed copy");
    let original = store.resolve(&from).unwrap();
    let plain = legacy_path(&to).unwrap();
    publish(&store, &from, &f.dir("First stage"), &to, Kind::Copy);
    assert_eq!(store.resolve(&to).unwrap(), plain);
    assert_eq!(store.resolve(&from).unwrap(), original);
    publish(&store, &to, &to, &moved, Kind::Move);
    publish(&store, &from, &f.dir("Next stage"), &to, Kind::Copy);
    assert_ne!(store.resolve(&to).unwrap(), plain);
    assert_ne!(store.resolve(&to).unwrap(), original);
    assert_eq!(store.resolve(&moved).unwrap(), plain);
    assert_eq!(store.resolve(&from).unwrap(), original);
}

#[test]
fn copy_leaves_a_plain_id_already_owned_at_another_path_alone() {
    let f = Fixture::new();
    let store = f.store();
    let from = f.dir("Original");
    let another = f.dir("Other owner");
    let to = f.0.join("Copy destination");
    let plain = legacy_path(&to).unwrap();
    store
        .change(|map| {
            map.folders
                .insert(another.clone(), Entry::Owner { id: plain.clone() });
            Ok(((), true))
        })
        .unwrap();
    publish(&store, &from, &f.dir("Staged copy"), &to, Kind::Copy);
    assert_ne!(store.resolve(&to).unwrap(), plain);
    assert_eq!(store.resolve(&another).unwrap(), plain);
}

#[test]
fn copy_backed_move_owns_the_takes_even_when_the_original_remains() {
    let f = Fixture::new();
    let store = f.store();
    let from = f.dir("Original");
    let to = f.0.join("Destination");
    let original = store.resolve(&from).unwrap();
    publish(&store, &from, &f.dir("Staging"), &to, Kind::CopyBackedMove);
    assert!(from.is_dir());
    assert_eq!(f.store().resolve(&to).unwrap(), original);
    assert_ne!(f.store().resolve(&from).unwrap(), original);
}

#[test]
fn startup_recovers_publications_and_preserves_unmounted_or_unrelated_paths() {
    let f = Fixture::new();
    let store = f.store();
    let from = f.dir("First working copy");
    let to = f.0.join("Published");
    let staging = f.dir("Staging");
    let original = store.resolve(&from).unwrap();
    let first = store.begin(&from, &staging, &to, Kind::FirstSave).unwrap();
    let unavailable = f.dir("Mount");
    let unplugged = store
        .begin(
            &from,
            &staging,
            &unavailable.join("Published"),
            Kind::FirstSave,
        )
        .unwrap();
    let unrelated = f.0.join("Unrelated");
    let replaced = store
        .begin(&from, &f.dir("Another stage"), &unrelated, Kind::Copy)
        .unwrap();
    let old = store.read(MAP).unwrap().unwrap();
    assert_eq!(old.pending.len(), 3);
    store
        .change(|map| {
            for publication in &mut map.pending {
                publication.writer_pid = None;
            }
            Ok(((), true))
        })
        .unwrap();
    fs::rename(&unavailable, f.0.join("Temporarily offline")).unwrap();
    fs::rename(staging, &to).unwrap();
    f.dir("Unrelated");

    store.recover().unwrap();
    assert_eq!(store.resolve(&to).unwrap(), original);
    assert!(
        !store
            .read(MAP)
            .unwrap()
            .unwrap()
            .folders
            .contains_key(&from)
    );
    assert_eq!(
        store.resolve(&unrelated).unwrap(),
        legacy_path(&unrelated).unwrap()
    );
    assert_eq!(store.read(MAP).unwrap().unwrap().pending.len(), 2);
    // Keep the recovered writer's persisted state, simulating process death.
    std::mem::forget((first, unplugged, replaced));
    fs::rename(f.0.join("Temporarily offline"), unavailable).unwrap();
    store.recover().unwrap();
    assert_eq!(store.read(MAP).unwrap().unwrap().pending.len(), 1);
}

#[test]
fn another_process_can_start_between_pending_write_and_rename() {
    if let Some(path) = std::env::var_os("SINGZ_TAKES_TEST_RECOVER_PROFILE") {
        Store::new(path.into()).recover().unwrap();
        return;
    }
    let f = Fixture::new();
    let store = f.store();
    let from = f.dir("Original");
    let to = f.0.join("Destination");
    let original = store.resolve(&from).unwrap();
    let pending = store.begin(&from, &from, &to, Kind::Move).unwrap();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "voice::song_map::tests::another_process_can_start_between_pending_write_and_rename",
            "--exact",
            "--nocapture",
        ])
        .env("SINGZ_TAKES_TEST_RECOVER_PROFILE", &store.0)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
    assert_eq!(store.read(MAP).unwrap().unwrap().pending.len(), 1);
    // Even if a stale journal copy was retired, the active writer still
    // carries the full transaction in memory and can publish it.
    store
        .change(|map| {
            map.pending.clear();
            Ok(((), true))
        })
        .unwrap();
    fs::rename(&from, &to).unwrap();
    Transfer::published(Some(pending));
    assert_eq!(f.store().resolve(&to).unwrap(), original);
}

#[test]
fn writer_waits_for_a_short_lease_then_times_out_at_two_seconds() {
    let f = Fixture::new();
    let store = f.store();
    let locked = store.lock().unwrap();
    let worker = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(1));
        drop(locked);
    });
    let started = Instant::now();
    let lease = store.lock().unwrap();
    assert!(started.elapsed() >= Duration::from_millis(850));
    worker.join().unwrap();

    let started = Instant::now();
    let error = store.lock().err().unwrap();
    assert!(error.to_string().contains("Timed out"));
    assert!(started.elapsed() >= Duration::from_secs(2));
    drop(lease);
}

#[test]
fn writer_retries_when_windows_temporarily_denies_sharing_the_lock_file() {
    let f = Fixture::new();
    let store = f.store();
    let mut opens = 0;
    let lease = store.lock_with(true, |path| {
        opens += 1;
        if opens == 1 {
            return Err(std::io::Error::from_raw_os_error(32));
        }
        OpenOptions::new().read(true).write(true).create_new(true).open(path)
    }).unwrap();
    assert_eq!(opens, 2);
    drop(lease);
}

#[test]
fn stale_unpublished_first_save_does_not_claim_the_working_copys_owner() {
    let f = Fixture::new();
    let store = f.store();
    let from = f.dir("Working");
    let staged = f.dir("Staged");
    let to = f.0.join("Saved");
    let owner = store.resolve(&from).unwrap();
    let pending = store.begin(&from, &staged, &to, Kind::FirstSave).unwrap();
    store.change(|map| {
        assert!(map.claimed_elsewhere(&owner, &from), "The live writer owns its pending publication");
        map.pending[0].writer_pid = None;
        assert!(!map.claimed_elsewhere(&owner, &from), "An abandoned reservation stole the original take ID");
        Ok(((), true))
    }).unwrap();
    let retry = store.begin(&from, &staged, &f.0.join("Retry"), Kind::FirstSave).unwrap();
    assert_eq!(retry.publication.as_ref().unwrap().id, owner);
    drop(retry);
    fs::create_dir(&to).unwrap();
    let map = store.read(MAP).unwrap().unwrap();
    assert!(matches!(map.pending[0].state(false).unwrap(), PublicationState::Unverified));
    assert!(map.claimed_elsewhere(&owner, &from), "An unverified destination must retain its reservation");
    #[cfg(unix)]
    {
        let file = f.0.join("Unavailable parent");
        fs::write(&file, b"not a directory").unwrap();
        let mut map = store.read(MAP).unwrap().unwrap();
        map.pending[0].to = file.join("Destination");
        assert!(map.pending[0].state(false).is_err());
        assert!(map.claimed_elsewhere(&owner, &from), "An unreadable destination must retain its reservation");
    }
    fs::remove_dir(&to).unwrap();
    fs::rename(staged, to).unwrap();
    let map = store.read(MAP).unwrap().unwrap();
    assert!(map.claimed_elsewhere(&owner, &from), "A published folder retains its take ID before reconciliation");
    drop(pending);
}

#[test]
fn damaged_map_is_archived_with_or_without_a_last_good_version() {
    for last_good in [false, true] {
        let f = Fixture::new();
        let store = f.store();
        let from = f.dir("Before");
        let to = f.0.join("After");
        let owner = store.resolve(&from).unwrap();
        if last_good {
            publish(&store, &from, &from, &to, Kind::Move);
        } else {
            fs::create_dir(&store.0).unwrap();
            fs::rename(&from, &to).unwrap();
        }
        let damaged = b"damaged map fixture";
        fs::write(store.0.join(MAP), damaged).unwrap();
        assert_eq!(
            store.resolve(&to).unwrap(),
            if last_good {
                owner.clone()
            } else {
                legacy_path(&to).unwrap()
            }
        );
        store.recover().unwrap();
        assert_eq!(
            store.resolve(&to).unwrap(),
            if last_good {
                owner
            } else {
                legacy_path(&to).unwrap()
            }
        );
        let archives: Vec<_> = fs::read_dir(&store.0)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("voice-song-map.damaged-")
            })
            .collect();
        assert_eq!(archives.len(), 1);
        assert_eq!(fs::read(archives[0].path()).unwrap(), damaged);
    }
}

#[test]
fn two_damaged_maps_are_archived_once_and_leave_a_writable_empty_map() {
    let f = Fixture::new();
    let store = f.store();
    fs::create_dir(&store.0).unwrap();
    let primary = b"damaged primary";
    let backup = b"damaged backup";
    fs::write(store.0.join(MAP), primary).unwrap();
    fs::write(store.0.join(BACKUP), backup).unwrap();

    let archives = || {
        let mut files: Vec<_> = fs::read_dir(&store.0)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| {
                path.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with("voice-song-map.damaged-")
            })
            .map(|path| fs::read(path).unwrap())
            .collect();
        files.sort();
        files
    };
    for _ in 0..2 {
        store.recover().unwrap();
        assert!(store.read(MAP).unwrap().unwrap().folders.is_empty());
        assert_eq!(archives(), vec![backup.to_vec(), primary.to_vec()]);
    }
    let from = f.dir("Before");
    let to = f.0.join("After");
    let owner = store.resolve(&from).unwrap();
    publish(&store, &from, &from, &to, Kind::Move);
    assert_eq!(store.resolve(&to).unwrap(), owner);
    assert_eq!(archives(), vec![backup.to_vec(), primary.to_vec()]);
}
