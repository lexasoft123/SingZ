//! Per-item policy, deliberately independent of filesystem and host environment.
use serde::{Deserialize, Serialize};
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(super) enum Outcome {
    Import,
    KeptNative,
    SkipInvalid,
    RetryLater,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Entry {
    pub outcome: Outcome,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice_counts: Option<VoiceCounts>,
}
impl Entry {
    pub fn new(outcome: Outcome, reason: &str) -> Self {
        Self {
            outcome,
            reason: reason.into(),
            voice_counts: None,
        }
    }
    pub fn terminal(&self) -> bool {
        #[cfg(test)]
        if std::env::var_os("C40_IGNORE_RECORDED").is_some() {
            return false;
        }
        self.outcome != Outcome::RetryLater
    }
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(super) struct VoiceCounts {
    pub songs: u32,
    pub takes: u32,
    pub skipped: u32,
    pub kept_native: u32,
}

impl VoiceCounts {
    pub fn add(&mut self, other: Self) {
        self.songs += other.songs;
        self.takes += other.takes;
        self.skipped += other.skipped;
        self.kept_native += other.kept_native;
    }

    pub fn entry(self, retry: Option<&str>, attempts: u8) -> Entry {
        let (outcome, reason) = match retry {
            Some(reason) if attempts < 20 => (Outcome::RetryLater, reason.to_owned()),
            Some(reason) => (Outcome::SkipInvalid, format!("{reason}-after-20-launches")),
            None if self.takes > 0 => (Outcome::Import, "validated-source".into()),
            None if self.kept_native > 0 => (Outcome::KeptNative, "native-takes-exist".into()),
            None => (Outcome::SkipInvalid, "no-valid-voice-takes".into()),
        };
        Entry {
            outcome,
            reason,
            voice_counts: Some(self),
        }
    }
}
pub(super) fn decide(
    recorded: Option<&Entry>,
    native_nondefault: bool,
    source_valid: Option<bool>,
) -> Option<Entry> {
    if recorded.is_some_and(Entry::terminal) {
        return None;
    }
    Some(if native_nondefault {
        Entry::new(Outcome::KeptNative, "native-value")
    } else {
        match source_valid {
            Some(true) => Entry::new(Outcome::Import, "validated-source"),
            Some(false) => Entry::new(Outcome::SkipInvalid, "missing-or-invalid-value"),
            None => Entry::new(Outcome::RetryLater, "source-unreadable-or-changing"),
        }
    })
}
