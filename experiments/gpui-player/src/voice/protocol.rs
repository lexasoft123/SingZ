//! Additive ADR 0019 line protocol. Epoch/serial are local reader tags, not wire
//! fields: the integration actor must tag a reply with the process that read it.
use super::{Result, invalid};
use serde_json::Value;
use std::path::PathBuf;

#[derive(Clone, Debug, PartialEq)]
pub enum Command {
    Permission {
        request: bool,
    },
    Inputs,
    CaptureBegin {
        generation: u64,
        uid: String,
        channel: u32,
    },
    CaptureEnd(u64),
    CaptureStats,
    TakeStart {
        generation: u64,
        take_id: String,
        dir: PathBuf,
    },
    TakeFinish(u64),
    TakeCancel(u64),
    Presentation(u64),
    MonitorAvailability {
        uid: String,
        channel: u32,
    },
    MonitorBegin {
        generation: u64,
        uid: String,
        channel: u32,
        gain_db: f64,
    },
    MonitorGain(f64),
    MonitorEnd(u64),
    MonitorStatus,
    BuffersBegin(u32),
    BuffersAdd {
        uid: String,
        frames: u32,
    },
    BuffersApply,
    Buffers,
    #[cfg(feature = "ui-tests")]
    TestClick(u32),
    #[cfg(feature = "ui-tests")]
    TestInputLoss,
}
fn generation(n: u64) -> Result<u64> {
    if n == 0 {
        Err(invalid("Invalid capture generation"))
    } else {
        Ok(n)
    }
}
fn uid_token(uid: &str) -> Result<String> {
    if uid.contains('\0') || uid.len() > 1800 {
        return Err(invalid("Invalid device UID"));
    }
    if uid.is_empty() {
        return Ok("-".into());
    }
    Ok(uid.as_bytes().iter().map(|b| format!("{b:02x}")).collect())
}
fn quote(path: &std::path::Path) -> Result<String> {
    let s = path
        .to_str()
        .ok_or_else(|| invalid("Non UTF-8 take path"))?;
    if s.contains(['\n', '\r', '\0']) {
        return Err(invalid("Invalid take path"));
    }
    // C++ std::quoted: backslash and quote are the only escapes.
    Ok(format!(
        "\"{}\"",
        s.replace('\\', "\\\\").replace('"', "\\\"")
    ))
}
fn gain(n: f64) -> Result<f64> {
    if !n.is_finite() || !(-60. ..=36.).contains(&n) {
        return Err(invalid("Invalid monitor gain"));
    }
    Ok(n)
}
impl Command {
    pub fn line(&self) -> Result<String> {
        Ok(match self {
            Self::Permission { request } => if *request {
                "mic-permission request"
            } else {
                "mic-permission"
            }
            .into(),
            Self::Inputs => "inputs".into(),
            Self::CaptureBegin {
                generation: g,
                uid,
                channel,
            } => format!(
                "capture-begin {} {} {channel}",
                generation(*g)?,
                uid_token(uid)?
            ),
            Self::CaptureEnd(g) => format!("capture-end {}", generation(*g)?),
            Self::CaptureStats => "capture-stats".into(),
            Self::TakeStart {
                generation: g,
                take_id,
                dir,
            } => {
                if !super::sidecar::valid_id(take_id) {
                    return Err(invalid("Invalid take id"));
                }
                format!("take-start {} {take_id} {}", generation(*g)?, quote(dir)?)
            }
            Self::TakeFinish(g) => format!("take-finish {}", generation(*g)?),
            Self::TakeCancel(g) => format!("take-cancel {}", generation(*g)?),
            Self::Presentation(host) => format!("presentation {host}"),
            Self::MonitorAvailability { uid, channel } => {
                format!("monitor-availability {} {channel}", uid_token(uid)?)
            }
            Self::MonitorBegin {
                generation: g,
                uid,
                channel,
                gain_db,
            } => format!(
                "monitor-begin {} {} {channel} {}",
                generation(*g)?,
                uid_token(uid)?,
                gain(*gain_db)?
            ),
            Self::MonitorGain(db) => format!("monitor-gain {}", gain(*db)?),
            Self::MonitorEnd(g) => format!("monitor-end {}", generation(*g)?),
            Self::MonitorStatus => "monitor-status".into(),
            Self::BuffersBegin(n) => format!("buffers-begin {n}"),
            Self::BuffersAdd { uid, frames } => format!("buffers-add {} {frames}", uid_token(uid)?),
            Self::BuffersApply => "buffers-apply".into(),
            Self::Buffers => "buffers".into(),
            #[cfg(feature = "ui-tests")]
            Self::TestClick(milliseconds) => format!("test-voice-click {milliseconds}"),
            #[cfg(feature = "ui-tests")]
            Self::TestInputLoss => "test-voice-input-loss".into(),
        })
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Ticket {
    pub epoch: u64,
    pub serial: u64,
}
pub struct Reply {
    pub ticket: Ticket,
    pub body: Value,
}
/// Implement only on the existing integration actor. This must neither spawn a
/// second live audio helper nor perform IO on GPUI's foreground executor.
pub trait Helper {
    fn exchange(&mut self, ticket: Ticket, command: &Command) -> Result<Reply>;
}
pub struct Client<H> {
    helper: H,
    epoch: u64,
    serial: u64,
}
impl<H> Client<H> {
    pub(crate) fn with_helper<T>(self, helper: T) -> Client<T> {
        Client { helper, epoch: self.epoch, serial: self.serial }
    }
}
impl<H: Helper> Client<H> {
    pub fn new(helper: H, epoch: u64) -> Self {
        Self {
            helper,
            epoch,
            serial: 0,
        }
    }
    pub fn helper(&self) -> &H {
        &self.helper
    }
    pub fn helper_mut(&mut self) -> &mut H {
        &mut self.helper
    }
    pub fn call(&mut self, command: Command) -> Result<Value> {
        command.line()?;
        self.serial = self
            .serial
            .checked_add(1)
            .ok_or_else(|| invalid("Voice serial exhausted"))?;
        let ticket = Ticket {
            epoch: self.epoch,
            serial: self.serial,
        };
        let reply = self.helper.exchange(ticket, &command)?;
        if reply.ticket != ticket {
            return Err(invalid("Stale voice reply"));
        }
        if !reply.body.is_object() {
            return Err(invalid("Invalid voice reply"));
        }
        Ok(reply.body)
    }
}
pub fn require_ok(value: &Value) -> Result<()> {
    if value["ok"] == true {
        Ok(())
    } else {
        // Keep typed reasons, but never propagate a helper's path-bearing detail.
        let reason = value["reason"].as_str().filter(|s| {
            !s.is_empty() && s.len() <= 64 && s.bytes().all(|c| c.is_ascii_lowercase() || c == b'-')
        });
        Err(invalid(reason.unwrap_or("voice-command-failed")))
    }
}
pub fn counter(value: &Value, key: &str) -> Result<u64> {
    value[key]
        .as_u64()
        .or_else(|| value[key].as_str().and_then(|s| s.parse().ok()))
        .ok_or_else(|| invalid("Invalid voice counter"))
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fake {
        epoch: u64,
        serial: Option<u64>,
    }
    impl Helper for Fake {
        fn exchange(&mut self, ticket: Ticket, _: &Command) -> Result<Reply> {
            Ok(Reply {
                ticket: Ticket {
                    epoch: self.epoch,
                    serial: self.serial.unwrap_or(ticket.serial),
                },
                body: serde_json::json!({"ok":true}),
            })
        }
    }
    #[test]
    fn fences_retired_epoch_and_wrong_serial() {
        assert!(
            Client::new(
                Fake {
                    epoch: 1,
                    serial: None
                },
                2
            )
            .call(Command::CaptureStats)
            .is_err()
        );
        assert!(
            Client::new(
                Fake {
                    epoch: 2,
                    serial: Some(0)
                },
                2
            )
            .call(Command::CaptureStats)
            .is_err()
        );
        assert!(
            Client::new(
                Fake {
                    epoch: 2,
                    serial: None
                },
                2
            )
            .call(Command::CaptureStats)
            .is_ok()
        );
    }
    #[test]
    fn encodes_tokens_and_cpp_quoted_paths() {
        assert_eq!(
            Command::CaptureBegin {
                generation: 1,
                uid: "Mic é".into(),
                channel: 0
            }
            .line()
            .unwrap(),
            "capture-begin 1 4d696320c3a9 0"
        );
        assert_eq!(
            Command::TakeStart {
                generation: 2,
                take_id: "take".into(),
                dir: PathBuf::from("C:\\Song \"é\"")
            }
            .line()
            .unwrap(),
            "take-start 2 take \"C:\\\\Song \\\"é\\\"\""
        );
        assert!(
            Command::TakeStart {
                generation: 2,
                take_id: "bad\ntake".into(),
                dir: "/tmp".into()
            }
            .line()
            .is_err()
        );
        assert!(Command::CaptureEnd(0).line().is_err());
    }
}
