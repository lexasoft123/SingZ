//! Reuse the desktop OAuth application configuration without executing Node.
//! This is application configuration, never access/refresh tokens or account data.
use std::{env, fs, path::PathBuf};
mod build_config;
mod build_graph;
mod build_i18n;

/// A `player.voice.*` or `settings.buffer.*` key that GPUI source names but the shared
/// dictionary lacks would render as the raw key: fail the build instead.
fn check_referenced_i18n_keys(
    dictionaries: &std::collections::BTreeMap<String, std::collections::BTreeMap<String, String>>,
) {
    let src = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("src");
    println!("cargo:rerun-if-changed={}", src.display());
    let english = &dictionaries["en"];
    let mut missing = vec![];
    let mut pending = vec![src];
    while let Some(directory) = pending.pop() {
        for entry in fs::read_dir(&directory).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                pending.push(path);
            } else if path.extension().is_some_and(|e| e == "rs")
                // Its negative control names a key that must not exist.
                && path.file_name().is_some_and(|name| name != "i18n_tests.rs")
            {
                println!("cargo:rerun-if-changed={}", path.display());
                let Ok(text) = fs::read_to_string(&path) else { continue };
                for key in build_i18n::referenced_keys(&text) {
                    if !english.contains_key(&key) {
                        missing.push(format!("{}: {key}", path.display()));
                    }
                }
            }
        }
    }
    assert!(
        missing.is_empty(),
        "Source names i18n keys the shared dictionary lacks:\n{}",
        missing.join("\n")
    );
}

/// Explorer, shortcuts and the installer show the program's first icon; GPUI
/// loads icon 1 for its windows and the taskbar.
fn embed_windows_icon() {
    let icon = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("../../build/icon.ico");
    println!("cargo:rerun-if-changed={}", icon.display());
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    assert!(icon.is_file(), "Missing app icon: {}", icon.display());
    let script = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("app-icon.rc");
    let path = icon.display().to_string().replace('\\', "\\\\");
    // rc.exe reads the script in the system's code page unless it names one.
    fs::write(&script, format!("#pragma code_page(65001)\n1 ICON \"{path}\"\n")).unwrap();
    embed_resource::compile(&script, embed_resource::NONE)
        .manifest_required()
        .expect("Could not embed the app icon");
}

fn main() {
    embed_windows_icon();
    let i18n_root =
        PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("../../src/shared/i18n");
    println!("cargo:rerun-if-changed=build_i18n.rs");
    println!("cargo:rerun-if-changed={}", i18n_root.display());
    let dictionaries = build_i18n::extract(&i18n_root)
        .expect("Source i18n dictionaries must remain literal string objects");
    check_referenced_i18n_keys(&dictionaries);
    let source = fs::read_to_string(i18n_root.join("index.ts")).unwrap();
    let menu = source.split_once("export const LOCALES:").unwrap().1;
    let (_, entries) = menu.split_once("= [").unwrap();
    let entries = entries.split_once(']').unwrap().0;
    let mut order = String::from("[Self::System,");
    for entry in entries.split("{ value: '").skip(1) {
        let tag = entry.split_once('\'').unwrap().0;
        let mut variant = String::new();
        for part in tag.split('-') {
            let mut letters = part.chars();
            variant.extend(letters.next().unwrap().to_uppercase());
            variant.extend(letters.map(|c| c.to_ascii_lowercase()));
        }
        order.push_str(&format!("Self::Locale(Locale::{variant}),"));
    }
    order.push(']');
    fs::write(
        PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("language-menu-order.rs"),
        order,
    ).unwrap();
    fs::write(
        PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("i18n.json"),
        serde_json::to_vec(&dictionaries).unwrap(),
    )
    .unwrap();
    println!("cargo:rerun-if-changed=build_config.rs");
    let root = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("../..");
    embed_source_commit(&root);
    generate_detector_versions(&root);
    embed_analyzer_source_hash(&root);
    // `PROFILE` is "release" for release and for profiles inheriting it (qualify).
    let release = env::var("PROFILE").as_deref() == Ok("release");
    embed_uikit_source(release);
    refuse_unported_vendor(release);
    for directive in build_config::rerun_directives(&root) {
        println!("{directive}");
    }
    let canonical = build_config::read_source(&root.join(build_config::CANONICAL_PATH));
    let legacy = build_config::read_source(&root.join(build_config::LEGACY_PATH));
    let selected = build_config::select(&canonical, &legacy);
    // Canonical wins once present but is unwatched while absent (see
    // build_config::rerun_directives), so say how to pick it up later.
    if matches!(canonical, build_config::Input::Missing) {
        println!("cargo:warning=mobile/gdrive.config.json is absent: after adding it, run 'touch experiments/gpui-player/build_config.rs' to embed it");
    }
    let required =
        env::var_os(build_config::REQUIRE_ENV).as_deref() == Some(std::ffi::OsStr::new("1"));
    if let Err(message) = build_config::require_config(required, &selected) {
        panic!("{message}");
    }
    let output = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let destination = output.join("drive-config.json");
    fs::write(&destination, selected.config_json.as_bytes())
        .expect("Could not write baked Drive application configuration");
    fs::write(
        output.join("drive-config-metadata.json"),
        selected.metadata_json(),
    )
    .expect("Could not write safe Drive build metadata");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(destination, fs::Permissions::from_mode(0o600)).unwrap();
    }
}

fn embed_source_commit(root: &std::path::Path) {
    let Ok(result) = std::process::Command::new("git")
        .current_dir(root)
        .args(["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir", "HEAD"])
        .output()
    else { return; };
    if !result.status.success() { return; }
    let Ok(paths) = std::str::from_utf8(&result.stdout) else { return; };
    let mut lines = paths.lines();
    let (Some(top), Some(git_dir), Some(common_dir), Some(commit)) =
        (lines.next(), lines.next(), lines.next(), lines.next()) else { return; };
    if root.canonicalize().ok() != std::path::Path::new(top).canonicalize().ok()
        || !matches!(commit.len(), 40 | 64) || !commit.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return;
    }
    let head = PathBuf::from(git_dir).join("HEAD");
    println!("cargo:rerun-if-changed={}", head.display());
    if let Ok(value) = fs::read_to_string(&head)
        && let Some(reference) = value.trim().strip_prefix("ref: ")
    {
        let common = PathBuf::from(common_dir);
        let loose = common.join(reference);
        let packed = common.join("packed-refs");
        if loose.is_file() {
            println!("cargo:rerun-if-changed={}", loose.display());
        } else {
            if packed.is_file() {
                println!("cargo:rerun-if-changed={}", packed.display());
            }
            if let Some(parent) = loose.ancestors().skip(1).find(|path| path.is_dir()) {
                println!("cargo:rerun-if-changed={}", parent.display());
            }
        }
    }
    println!("cargo:rustc-env=GPUI_SOURCE_COMMIT={commit}");
}

// Use the same established source fingerprint as the native helper producer.
// A missing tool/source tree leaves the diagnostic unchecked; it never makes
// analyzer execution dependent on having a checkout on the singer's machine.
fn embed_analyzer_source_hash(root: &std::path::Path) {
    for input in [
        "zcore",
        "zdsp",
        "third_party/native",
        "tools/native",
        "cmake",
        "CMakeLists.txt",
        "scripts/vendor-analyze.sh",
        "scripts/analyze-source-hash.sh",
    ] {
        println!("cargo:rerun-if-changed={}", root.join(input).display());
    }
    // A bare "bash" makes Windows search System32 before PATH, where hosted
    // runners keep the WSL launcher; it fails silently with no distro.
    let mut command = std::process::Command::new(posix_bash());
    if cfg!(windows) {
        command.args(["-c", "export PATH=\"/usr/bin:$PATH\"; root=$(cygpath -u \"$1\") || exit; exec bash \"$root/scripts/analyze-source-hash.sh\" \"$root\"", "gpui-analyze-hash"])
            .arg(root);
    } else {
        command
            .arg(root.join("scripts/analyze-source-hash.sh"))
            .arg(root);
    }
    let hash = command
        .output()
        .ok()
        .filter(|out| out.status.success())
        .and_then(|out| String::from_utf8(out.stdout).ok())
        .map(|hash| hash.trim().to_owned())
        .filter(|hash| {
            hash.len() == 40
                && hash
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        });
    if let Some(hash) = hash {
        println!("cargo:rustc-env=SINGZ_EXPECTED_ANALYZE_SOURCE_HASH={hash}");
    } else {
        println!("cargo:rustc-env=SINGZ_EXPECTED_ANALYZE_SOURCE_HASH=");
        println!(
            "cargo:warning=Analyzer source fingerprint unavailable; runtime provenance will be unchecked"
        );
    }
}

// The accessibility receipt names the shared UIKit actually compiled: the locked git source, not a sibling checkout.
// The build graph rejects local UIKit path overrides in release builds.
fn embed_uikit_source(release: bool) {
    println!("cargo:rerun-if-changed=Cargo.lock");
    let lock = fs::read_to_string("Cargo.lock").expect("Cargo.lock must be readable");
    let source = build_graph::uikit_source(&lock, release).unwrap_or_else(|message| panic!("{message}"));
    println!("cargo:rustc-env=SINGZ_UIKIT_SOURCE={source}");
}

// Vendored GPUI crates still "patch pending" (scripts/gpui-vendor.py) lack SingZ behavior: no release build.
fn refuse_unported_vendor(release: bool) {
    let vendor = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("vendor");
    println!("cargo:rerun-if-changed=vendor-patches/vendor.lock");
    for name in build_graph::pending_vendor_crates(&vendor) {
        println!("cargo:warning=vendored GPUI crate {name} is patch pending (unpatched upstream sources)");
    }
    if let Ok(entries) = fs::read_dir(&vendor) {
        for entry in entries.flatten() {
            // Only real stamps: a path that does not exist makes Cargo rerun this script on every build.
            let stamp = entry.path().join(".singz-vendor-stamp");
            if stamp.is_file() {
                println!("cargo:rerun-if-changed={}", stamp.display());
            }
        }
    }
    if let Err(message) = build_graph::refuse_pending_vendor(&vendor, release) {
        panic!("{message}");
    }
}

// Detector stamps belong to the native implementation, not to this port.
fn generate_detector_versions(root: &std::path::Path) {
    let headers = root.join("zcore/include/zcore/legacy");
    let output = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    for (detector, header, name) in [
        ("beat", "beats.h", "kBeatDetectVersion"),
        ("key", "analysis.h", "kKeyDetectVersion"),
        ("pitch", "melody.h", "kPitchDetectVersion"),
    ] {
        let path = headers.join(header);
        println!("cargo:rerun-if-changed={}", path.display());
        let source = fs::read_to_string(&path).unwrap_or_else(|err| {
            panic!(
                "Cannot read detector version header {}: {err}",
                path.display()
            )
        });
        let declarations: Vec<_> = source
            .lines()
            .map(|line| line.split("//").next().unwrap().trim())
            .filter_map(|line| line.strip_prefix("constexpr int "))
            .filter_map(|line| line.split_once('='))
            .filter(|(lhs, _)| lhs.trim() == name)
            .collect();
        let version = match declarations.as_slice() {
            [(_, rhs)] => rhs.trim().strip_suffix(';').and_then(|s| s.trim().parse::<u64>().ok()),
            _ => None,
        }.unwrap_or_else(|| panic!("Missing or invalid detector constant {name} in {}: expected one constexpr int {name} = <unsigned integer>;", path.display()));
        fs::write(
            output.join(format!("{detector}_detector_version.rs")),
            format!("pub(crate) const VERSION: u64 = {version};\n"),
        )
        .expect("Could not write generated detector version");
    }
}

/// The first bash on PATH that is not the Windows System32 WSL launcher.
fn posix_bash() -> PathBuf {
    if !cfg!(windows) {
        return PathBuf::from("bash");
    }
    let system32 = env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
        .join("System32");
    let system32 = fs::canonicalize(&system32).unwrap_or(system32);
    env::var_os("PATH")
        .iter()
        .flat_map(env::split_paths)
        .map(|dir| dir.join("bash.exe"))
        .find(|candidate| {
            candidate.is_file()
                && candidate
                    .parent()
                    .map(|dir| fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf()))
                    .is_none_or(|dir| dir != system32)
        })
        .unwrap_or_else(|| PathBuf::from("bash"))
}
