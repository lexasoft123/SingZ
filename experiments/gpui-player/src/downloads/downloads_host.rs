//! The downloads worker owns both child clients and the flow. No helper lock,
//! filesystem call, pipe or encoded metadata crosses onto the GPUI thread.
use downloads_core::flow::{Action, Helpers, Issue, State, TorrentFlow};
use downloads_core::site::{Cancellation, SiteClient};
use downloads_core::{DownloadState, EngineClient, Queue, ReadyFile};
use std::{
    path::{Path, PathBuf},
    sync::{OnceLock, mpsc::{self, RecvTimeoutError}},
    time::{Duration, Instant},
};

pub(super) enum Request {
    Probe,
    Open {
        id: u64,
        downloads: bool,
        cancel: Cancellation,
    },
    Action {
        id: u64,
        action: Action,
        cancel: Cancellation,
    },
    Close,
}

pub(super) enum Update {
    Progress(u64, State),
    ActionDone(u64, State, Option<ReadyFile>),
    PollStarted(u64, String),
    PollDone(u64, State),
}

pub(super) fn spawn(
    config: PathBuf,
    update: async_channel::Sender<Update>,
) -> std::io::Result<mpsc::Sender<Request>> {
    let (sender, incoming) = mpsc::channel();
    std::thread::Builder::new()
        .name("downloads".into())
        .spawn(move || run(config, incoming, update))?;
    Ok(sender)
}

fn error(key: &'static str) -> Issue {
    Issue {
        key,
        detail: String::new(),
    }
}

const SUPPORTED: bool = cfg!(any(target_os = "macos", windows));

fn helper_paths(executable: &Path) -> Option<(PathBuf, PathBuf)> {
    let suffix = std::env::consts::EXE_SUFFIX;
    let engine = executable.with_file_name(format!("singz-gpui-torrent{suffix}"));
    let site = executable.with_file_name(format!("singz-gpui-site{suffix}"));
    (engine.is_file() && site.is_file()).then_some((engine, site))
}

pub(crate) fn available() -> bool {
    static AVAILABLE: OnceLock<bool> = OnceLock::new();
    *AVAILABLE.get_or_init(|| SUPPORTED
        && std::env::current_exe().ok().and_then(|path| helper_paths(&path)).is_some())
}

fn helpers(config: &Path) -> Result<TorrentFlow<Helpers>, Issue> {
    if !SUPPORTED {
        return Err(error("unsupported"));
    }
    let executable = std::env::current_exe().map_err(|_| error("engineMissing"))?;
    let (engine, site) = helper_paths(&executable).ok_or_else(|| error("engineMissing"))?;
    #[cfg(target_os = "macos")]
    if !crate::migrate::await_download_handover() {
        return Err(error("handover"));
    }
    let root = config.join("torrent-downloads");
    let engine = EngineClient::new(engine, root.clone()).with_registration(register);
    let site = SiteClient::new(site, root).with_registration(register);
    #[cfg(all(feature = "ui-tests", target_os = "macos"))]
    let site = if std::env::var_os("SINGZ_GPUI_DOWNLOADS_E2E").is_some() {
        let origin =
            std::env::var("SINGZ_GPUI_DOWNLOADS_SITE_ORIGIN").map_err(|_| error("unknown"))?;
        let challenge = std::env::var("SINGZ_GPUI_DOWNLOADS_CHALLENGE_ORIGIN").ok();
        let home = std::env::var_os("SINGZ_GPUI_DOWNLOADS_SITE_HOME")
            .map(PathBuf::from)
            .ok_or_else(|| error("unknown"))?;
        let program = executable.with_file_name("singz-gpui-site");
        site.with_test_origin(program, origin, challenge, home)
    } else {
        site
    };
    Ok(TorrentFlow::new(Helpers { engine, site }))
}

fn register(
    child: &std::process::Child,
) -> std::io::Result<Box<dyn downloads_core::ChildRegistration>> {
    Ok(Box::new(crate::process_registry::Registration::new(child)?))
}

pub(super) fn transferring(state: DownloadState) -> bool {
    matches!(state, DownloadState::Downloading | DownloadState::Verifying)
}

fn active(queue: &Queue) -> bool {
    !queue.paused
        && (queue.downloads.iter().any(|job| transferring(job.state))
            || queue
                .downloads
                .iter()
                .find(|job| job.state != DownloadState::Complete)
                .is_some_and(|job| job.state == DownloadState::Queued))
}

fn run(config: PathBuf, incoming: mpsc::Receiver<Request>, update: async_channel::Sender<Update>) {
    let mut copies = super::imports::Copies::new(&config);
    let flow = helpers(&config);
    let mut flow = match flow {
        Ok(flow) => flow,
        Err(issue) => {
            for request in incoming {
                if let Request::Open { id, .. } = request {
                    let state = State {
                        error: Some(issue.clone()),
                        ..State::default()
                    };
                    if update
                        .send_blocking(Update::ActionDone(id, state, None))
                        .is_err()
                    {
                        break;
                    }
                }
            }
            return;
        }
    };
    let mut visible = false;
    let mut poll_id = 0;
    let mut next_poll = Instant::now();
    loop {
        let should_poll = visible || active(&flow.state.queue);
        let wait = if should_poll {
            next_poll.saturating_duration_since(Instant::now())
        } else {
            Duration::from_secs(1)
        };
        match incoming.recv_timeout(wait) {
            Ok(Request::Open {
                id,
                downloads,
                cancel,
            }) => {
                if cancel.cancelled() {
                    continue;
                }
                visible = true;
                action(
                    &mut flow,
                    &update,
                    id,
                    Action::Initialize { downloads },
                    &cancel,
                    &mut copies,
                );
                next_poll = Instant::now() + Duration::from_secs(1);
            }
            Ok(Request::Action {
                id,
                action: operation,
                cancel,
            }) => {
                if cancel.cancelled() {
                    continue;
                }
                action(&mut flow, &update, id, operation, &cancel, &mut copies);
                next_poll = Instant::now() + Duration::from_secs(1);
            }
            Ok(Request::Close) => {
                visible = false;
                if flow.state.queue.downloads.is_empty() {
                    flow.transport.engine.shutdown();
                }
                next_poll = Instant::now() + Duration::from_millis(1500);
            }
            Ok(Request::Probe) => {
                if visible || !config.join("torrent-downloads/queue.bencode").is_file() {
                    continue;
                }
                poll_id += 1;
                poll(&mut flow, &update, poll_id);
                if flow.state.queue.downloads.is_empty() {
                    flow.transport.engine.shutdown();
                }
                next_poll = Instant::now() + Duration::from_millis(1500);
            }
            Err(RecvTimeoutError::Disconnected) => {
                drop(copies);
                return;
            }
            Err(RecvTimeoutError::Timeout) => {
                flow.transport.site.retire_if_idle();
                if !should_poll {
                    continue;
                }
                poll_id += 1;
                poll(&mut flow, &update, poll_id);
                if !visible && flow.state.queue.downloads.is_empty() {
                    flow.transport.engine.shutdown();
                }
                next_poll = Instant::now()
                    + if visible {
                        Duration::from_secs(1)
                    } else {
                        Duration::from_millis(1500)
                    };
            }
        }
    }
}

fn action(
    flow: &mut TorrentFlow<Helpers>,
    update: &async_channel::Sender<Update>,
    id: u64,
    operation: Action,
    cancel: &Cancellation,
    copies: &mut super::imports::Copies,
) {
    #[cfg(all(feature = "ui-tests", target_os = "macos"))]
    let connect_fixture = matches!(
        &operation,
        Action::Resume | Action::AddSelected | Action::AddSong(_)
    );
    let name = match &operation {
        Action::Initialize { .. } => "initialize",
        Action::Poll => "poll",
        Action::Account => "account",
        Action::Connect => "connect",
        Action::OpenCheck { .. } => "check sign-in",
        Action::Logout => "logout",
        Action::Browse | Action::Downloads => "view",
        Action::Kind(_) | Action::Format(_) => "filter",
        Action::SongSearch { .. } | Action::MoreSongs => "search songs",
        Action::ReleaseSearch(_) | Action::MoreReleases => "search releases",
        Action::Choose(_) | Action::Select(_) => "select",
        Action::AddSelected | Action::AddSong(_) => "add",
        Action::Pause => "pause",
        Action::Resume => "resume",
        Action::Cancel(_) => "cancel",
        Action::Remove(_) => "remove",
        Action::Open(_) => "open",
    };
    let started = Instant::now();
    let file = flow.dispatch(operation, cancel, |state| {
        let _ = update.send_blocking(Update::Progress(id, state.clone()));
    });
    #[cfg(all(feature = "ui-tests", target_os = "macos"))]
    if connect_fixture
        && flow.state.error.is_none()
        && std::env::var_os("SINGZ_GPUI_DOWNLOADS_E2E").is_some()
        && let Ok(port) = std::env::var("SINGZ_GPUI_DOWNLOADS_PEER")
        && let Ok(port) = port.parse()
        && let Err(failure) = flow.transport.engine.test_connect(port)
    {
        flow.state.error = Some(Issue::from_error(failure));
    }
    let file = file.and_then(|ready| match copies.copy(ready, cancel) {
        Ok(copy) => Some(copy),
        Err(failure) if !cancel.cancelled() => {
            crate::diagnostics::failure("torrent", crate::diagnostics::Level::Warn, "could not copy download for import", &failure);
            flow.state.error = Some(error("unknown"));
            None
        }
        Err(_) => None,
    });
    if name != "poll" {
        let outcome = if cancel.cancelled() { "cancelled" } else if flow.state.error.is_some() { "failed" } else { "completed" };
        crate::diagnostics::info("torrent", format!("{name} {outcome} · {} queued · {:.1} ms",
            flow.state.queue.downloads.len(), crate::diagnostics::elapsed_ms(started)));
    }
    let _ = update.send_blocking(Update::ActionDone(id, flow.state.clone(), file));
}

fn poll(flow: &mut TorrentFlow<Helpers>, update: &async_channel::Sender<Update>, id: u64) {
    if let Some(job) = flow
        .state
        .queue
        .downloads
        .iter()
        .find(|job| transferring(job.state))
    {
        let _ = update.send_blocking(Update::PollStarted(id, job.name.clone()));
    }
    flow.dispatch(Action::Poll, &Cancellation::default(), |_| {});
    let _ = update.send_blocking(Update::PollDone(id, flow.state.clone()));
}
