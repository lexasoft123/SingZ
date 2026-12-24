//! Release gates for a dependency graph that is not shippable yet.
//!
//! Shared by `build.rs` and, under test, the crate (see `build_config.rs` for the same pattern).
//! The official-GPUI migration branch builds against unpatched vendored crates and a local
//! UIKit checkout; either is fine for development and must never reach a release build.
use std::{fs, path::Path};

/// What `SINGZ_UIKIT_SOURCE` records. A git source is the production case. A package without a
/// `source` line is a path dependency (the migration branch's local UIKit override): allowed
/// outside release builds and labelled as such, refused in release.
pub fn uikit_source(lock: &str, release: bool) -> Result<String, String> {
    let package = lock
        .split("[[package]]")
        .find(|package| package.lines().any(|line| line == "name = \"singz-uikit\""))
        .ok_or("Cargo.lock must list singz-uikit")?;
    let source = package
        .lines()
        .find_map(|line| line.strip_prefix("source = \""))
        .and_then(|line| line.strip_suffix('"'));
    match source {
        Some(source) => Ok(source.to_owned()),
        None if release => Err("singz-uikit resolves to a local path override, not a pinned git revision. \
            The override exists only for the GPUI migration branch; commit the UIKit change to singz-ui, \
            pin that revision in Cargo.toml and relock before building release."
            .to_owned()),
        None => Ok("path-override (local UIKit checkout; not releasable)".to_owned()),
    }
}

/// Vendored crates whose SingZ patch has not been ported to the pinned archive
/// (`scripts/gpui-vendor.py` stamps them `<archive sha>:pending:<tree hash>`).
pub fn pending_vendor_crates(vendor: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(vendor) else { return Vec::new() };
    let mut names: Vec<String> = entries
        .flatten()
        .filter(|entry| {
            fs::read_to_string(entry.path().join(".singz-vendor-stamp"))
                .map(|stamp| stamp.trim().split(':').nth(1) == Some("pending"))
                .unwrap_or(false)
        })
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

pub fn refuse_pending_vendor(vendor: &Path, release: bool) -> Result<(), String> {
    let pending = pending_vendor_crates(vendor);
    if release && !pending.is_empty() {
        return Err(format!(
            "Vendored GPUI crates without their SingZ patch ({}): the build would lack required behavior. \
             Port each patch (scripts/gpui-vendor.py --update-patch <crate>) before a release build.",
            pending.join(", ")
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const GIT: &str = "[[package]]\nname = \"singz-uikit\"\nversion = \"0.1.0\"\nsource = \"git+https://example.invalid/singz-ui.git?rev=abc#abc\"\n";
    const PATH: &str = "[[package]]\nname = \"other\"\nversion = \"1.0.0\"\n\n[[package]]\nname = \"singz-uikit\"\nversion = \"0.1.0\"\ndependencies = [\"anyhow\"]\n";

    #[test]
    fn git_pinned_uikit_is_recorded_in_every_profile() {
        for release in [false, true] {
            assert_eq!(
                uikit_source(GIT, release).unwrap(),
                "git+https://example.invalid/singz-ui.git?rev=abc#abc"
            );
        }
    }

    #[test]
    fn path_override_builds_for_development_but_never_for_release() {
        assert!(uikit_source(PATH, false).unwrap().starts_with("path-override"));
        assert!(uikit_source(PATH, true).unwrap_err().contains("local path override"));
    }

    #[test]
    fn a_lock_without_uikit_is_refused_even_in_development() {
        assert!(uikit_source("[[package]]\nname = \"other\"\n", false).is_err());
    }

    #[test]
    fn pending_vendor_crates_block_release_only() {
        let dir = std::env::temp_dir().join(format!("singz-build-graph-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        for (name, stamp) in [("gpui", "aa:pending:cc\n"), ("done", "aa:bb:cc\n"), ("plain", "")] {
            fs::create_dir_all(dir.join(name)).unwrap();
            if !stamp.is_empty() {
                fs::write(dir.join(name).join(".singz-vendor-stamp"), stamp).unwrap();
            }
        }
        assert_eq!(pending_vendor_crates(&dir), vec!["gpui".to_owned()]);
        assert!(refuse_pending_vendor(&dir, false).is_ok());
        let error = refuse_pending_vendor(&dir, true).unwrap_err();
        assert!(error.contains("(gpui)"), "{error}");
        fs::write(dir.join("gpui").join(".singz-vendor-stamp"), "aa:bb:cc\n").unwrap();
        assert!(refuse_pending_vendor(&dir, true).is_ok());
        fs::remove_dir_all(&dir).unwrap();
        assert!(pending_vendor_crates(&dir).is_empty(), "a missing vendor dir has nothing pending");
    }
}
