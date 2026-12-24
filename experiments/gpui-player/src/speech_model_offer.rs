//! Qwen3-ASR replaced Whisper. Someone who transcribed lyrics with an earlier
//! SingZ still has a Whisper model and no Qwen: offer the new one once, at
//! launch, and remove the old one when the new one is installed (Electron:
//! `models:qwen-offer` and `removeWhisperIfQwenReady`).
use crate::diagnostics::{self, Level};
use std::{fs, path::Path};

const NAME: &str = "speech-model-offer.json";

/// `ggml-….bin`, or its partial download: nothing else in the folder is named so.
fn whisper(name: &str) -> Option<bool> {
    let rest = name.strip_prefix("ggml-")?;
    let (rest, partial) = rest.strip_suffix(".part").map_or((rest, false), |rest| (rest, true));
    rest.strip_suffix(".bin").filter(|label| !label.is_empty()).map(|_| partial)
}

fn whisper_files(models: &Path) -> Vec<(String, bool)> {
    let Ok(entries) = fs::read_dir(models) else { return Vec::new() };
    entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            whisper(&name).map(|partial| (name, partial))
        })
        .collect()
}

/// What the old model means now. `qwen` is `None` when nobody can tell: no
/// speech model in this catalog, or its install is running or unsettled.
/// True: a Whisper model is there and its successor is not.
pub(crate) fn settle(models: &Path, qwen: Option<bool>) -> bool {
    match qwen {
        Some(true) => {
            for (name, _) in whisper_files(models) {
                match fs::remove_file(models.join(&name)) {
                    Ok(()) => diagnostics::event("models", format!("Removed {name}: lyrics use Qwen3-ASR now"), Level::Info),
                    // An older SingZ can hold it open on Windows; a later launch gets it.
                    Err(error) => diagnostics::event("models", format!("Could not remove {name} yet: {error}"), Level::Warn),
                }
            }
            false
        }
        Some(false) => whisper_files(models).iter().any(|(_, partial)| !partial),
        None => false,
    }
}

/// Shown before, here or in the Electron app this profile was imported from.
pub(crate) fn dismissed(config: &Path) -> bool {
    config.join(NAME).exists() || crate::migrate::qwen_offer_dismissed(config)
}

pub(crate) fn dismiss(config: &Path) -> anyhow::Result<()> {
    crate::updater_state::write_atomic(&config.join(NAME), b"{\"dismissed\":true}\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!("singz-speech-offer-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn the_old_model_is_offered_a_successor_and_removed_only_after_it() {
        let models = folder("settle");
        let old = ["ggml-large-v3-turbo.bin", "ggml-medium.bin.part"];
        let others = ["ggml-.bin", "ggml-large.bin.bak", "my-ggml-large.bin", "Qwen3-ASR-1.7B-Q8_0.gguf"];
        for name in old.iter().chain(&others) {
            fs::write(models.join(name), b"model").unwrap();
        }
        fs::create_dir(models.join("ggml-folder.bin")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(models.join("Qwen3-ASR-1.7B-Q8_0.gguf"), models.join("ggml-link.bin")).unwrap();
        let present = |name: &str| models.join(name).exists();
        assert!(settle(&models, Some(false)));
        assert!(!settle(&models, None));
        assert!(old.iter().all(|name| present(name)), "removed before Qwen was installed");
        assert!(!settle(&models, Some(true)));
        assert!(!old.iter().any(|name| present(name)), "the old model is still there");
        assert!(others.iter().all(|name| present(name)) && present("ggml-folder.bin"), "removed something else");
        #[cfg(unix)]
        assert!(present("ggml-link.bin"), "removed a link to another file");
        fs::remove_dir_all(models).unwrap();
    }

    #[test]
    fn a_partial_or_missing_whisper_model_is_no_reason_to_ask() {
        let models = folder("partial");
        assert!(!settle(&models, Some(false)));
        fs::write(models.join("ggml-medium.bin.part"), b"model").unwrap();
        assert!(!settle(&models, Some(false)));
        assert!(!settle(&models.join("missing"), Some(false)));
        fs::remove_dir_all(models).unwrap();
    }

    #[test]
    fn a_dismissal_is_remembered_here_and_from_electron() {
        let config = folder("dismiss");
        assert!(!dismissed(&config));
        for (saved, expected) in [("true", true), ("false", false)] {
            fs::write(
                config.join("migration.json"),
                format!(r#"{{"version":1,"profile":"SingZ","items":{{}},"qwen_offer_dismissed":{saved}}}"#),
            )
            .unwrap();
            assert_eq!(dismissed(&config), expected);
        }
        dismiss(&config).unwrap();
        assert!(dismissed(&config));
        fs::remove_dir_all(config).unwrap();
    }
}
