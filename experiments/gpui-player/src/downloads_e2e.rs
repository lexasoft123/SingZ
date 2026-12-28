//! Drives production controls in the hidden GPUI window. The Python parent
//! owns the temporary local web fixtures and the loopback seeder.
use super::*;
use crate::{Player, Screen, ui_training_run::draw};
use anyhow::{Context as _, Result, ensure};
use serde_json::json;
use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

fn key(window: &mut Window, cx: &mut App, name: &'static str) {
    let stroke = Keystroke::parse(name).unwrap();
    window.dispatch_keystroke(stroke.clone(), cx);
    window.dispatch_event(PlatformInput::KeyUp(KeyUpEvent { keystroke: stroke }), cx);
    draw(window, cx);
}

fn press(view: &Entity<Player>, window: &mut Window, cx: &mut App, id: &str) -> Result<()> {
    draw(window, cx);
    let downloads = view.read(cx).downloads.read(cx);
    let focus = downloads
        .bindings
        .get(id)
        .cloned()
        .with_context(|| format!("Missing download control {id}"))?;
    ensure!(
        downloads.tab_order.contains(&focus),
        "Download control {id} is disabled"
    );
    focus.focus(window, cx);
    key(window, cx, "enter");
    Ok(())
}

fn tab_to(view: &Entity<Player>, window: &mut Window, cx: &mut App, id: &str) -> Result<()> {
    let stops = view.read(cx).downloads.read(cx).tab_order.len();
    for _ in 0..stops {
        key(window, cx, "tab");
        if view.read(cx).downloads.read(cx).bindings.get(id).is_some_and(|focus| focus.is_focused(window)) {
            return Ok(());
        }
    }
    anyhow::bail!("Tab did not reach Downloads control {id}")
}

fn header(view: &Entity<Player>, window: &mut Window, cx: &mut App) -> Result<()> {
    draw(window, cx);
    for _ in 0..50 {
        key(window, cx, "tab");
        if view
            .read(cx)
            .header
            .read(cx)
            .focused_control(window)
            .as_deref()
            == Some("header-downloads")
        {
            key(window, cx, "enter");
            return Ok(());
        }
    }
    anyhow::bail!("Title-bar Downloads did not receive Tab focus")
}

fn enter(view: &Entity<Player>, field: Field, value: &str, window: &mut Window, cx: &mut App) {
    let input = view.read(cx).downloads.read(cx).inputs[field as usize].clone();
    input.update(cx, |input, cx| {
        input.set_value("", window, cx);
        input.focus(window, cx);
    });
    write(window, cx, "@");
    assert_eq!(input.read(cx).value().as_ref(), "@", "An Option character did not reach the field");
    input.update(cx, |input, cx| input.set_value("", window, cx));
    write(window, cx, value);
    assert_eq!(input.read(cx).value().as_ref(), value, "Typed text did not reach the field");
    key(window, cx, "enter");
}

/// Real key presses: a value set by program would hide a dialog that swallows them.
fn write(window: &mut Window, cx: &mut App, text: &str) {
    draw(window, cx);
    for c in text.chars() {
        let stroke = Keystroke {
            modifiers: Modifiers { alt: c == '@', ..Default::default() },
            key: if c == ' ' { "space".into() } else { c.to_lowercase().to_string() },
            key_char: Some(c.to_string()),
        };
        window.dispatch_keystroke(stroke.clone(), cx);
        window.dispatch_event(PlatformInput::KeyUp(KeyUpEvent { keystroke: stroke }), cx);
        draw(window, cx);
    }
}

fn snapshot(
    view: &Entity<Player>,
    window: &mut Window,
    cx: &mut App,
    directory: &Path,
    case: &str,
) -> Result<()> {
    draw(window, cx);
    ensure!(
        !window.is_visible() && !window.is_window_active(),
        "Downloads window acquired global focus"
    );
    let player = view.read(cx);
    let view = player.downloads.read(cx);
    let output = directory.join(format!(
        "{case}-{}",
        f32::from(window.viewport_size().width) as u32
    ));
    window
        .render_to_image()?
        .save(output.with_extension("png"))?;
    let report = json!({
        "case": case, "viewport": [f32::from(window.viewport_size().width), f32::from(window.viewport_size().height)],
        "scale": window.scale_factor(), "locale": i18n::current().as_str(), "phase": format!("{:?}", view.state.page),
        "busy": view.busy(), "focusInside": view.focus_inside(window, cx),
        "keyboardModality": window.last_input_was_keyboard(),
        "focusedControl": view.bindings.iter().find(|(_, focus)| focus.is_focused(window)).map(|(id, _)| id),
        "a11y": window.debug_a11y_tree_json().and_then(|tree| serde_json::from_str::<serde_json::Value>(&tree).ok()),
        "jobs": view.state.queue.downloads.iter().map(|job| json!({"index": job.index, "state": format!("{:?}", job.state), "done": job.done})).collect::<Vec<_>>(),
    });
    fs::write(
        output.with_extension("json"),
        serde_json::to_vec_pretty(&report)?,
    )?;
    Ok(())
}

async fn capture(
    handle: AnyWindowHandle,
    view: &Entity<Player>,
    cx: &mut AsyncApp,
    out: &Path,
    case: &str,
) -> Result<()> {
    for (width, height) in [(1280., 800.), (1060., 640.)] {
        let requested = size(px(width), px(height));
        handle.update(cx, |_, w, cx| {
            w.resize(requested);
            draw(w, cx);
        })?;
        let until = Instant::now() + Duration::from_secs(5);
        loop {
            let ready = handle.update(cx, |_, w, cx| {
                crate::ui_accessibility_routes::native_ax();
                draw(w, cx);
                w.viewport_size() == requested && w.is_a11y_active()
            })?;
            if ready {
                break;
            }
            ensure!(
                Instant::now() < until,
                "Downloads viewport or AX adapter did not settle at {width}x{height}"
            );
            cx.background_executor()
                .timer(Duration::from_millis(25))
                .await;
        }
        handle.update(cx, |_, w, cx| snapshot(view, w, cx, out, case))??;
    }
    Ok(())
}

fn audio_health(player: &Player) -> Result<(u64, u64, u64)> {
    let status = player
        .transport_flight
        .timing_status
        .as_ref()
        .context("No audio status")?;
    ensure!(
        status.playing && status.observed_master_gain == Some(0.),
        "Audio budget needs muted playback"
    );
    status
        .observed_download_audio
        .context("The audio helper omitted callback counters")
}

async fn wait(
    handle: AnyWindowHandle,
    owner: &Entity<Player>,
    cx: &mut AsyncApp,
    limit: u64,
    step: &str,
    condition: impl Fn(&Player, &DownloadsView) -> bool,
) -> Result<()> {
    let end = Instant::now() + Duration::from_secs(limit);
    loop {
        if handle.update(cx, |_, window, cx| {
            let player = owner.read(cx);
            let view = player.downloads.read(cx);
            let reached = condition(player, view);
            if reached {
                draw(window, cx);
            }
            reached
        })? {
            return Ok(());
        }
        if Instant::now() >= end {
            let state = handle.update(cx, |_, _, cx| {
                owner.read(cx).downloads.read(cx).state.clone()
            })?;
            anyhow::bail!(
                "Downloads step {step} timed out: page {:?}, issue {:?}, jobs {:?}",
                state.page,
                state.error.map(|issue| issue.key),
                state
                    .queue
                    .downloads
                    .iter()
                    .map(|job| (job.index, job.state, job.done))
                    .collect::<Vec<_>>()
            );
        }
        cx.background_executor()
            .timer(Duration::from_millis(25))
            .await;
    }
}

pub(crate) fn run(handle: AnyWindowHandle, view: Entity<Player>, out: PathBuf, cx: &mut App) {
    cx.spawn(async move |cx| {
        let result: Result<()> = async {
            fs::create_dir_all(&out)?;
            let phase = std::env::var("SINGZ_GPUI_DOWNLOADS_PHASE")?;
            crate::ui_training_run::settle_whats_new(handle, &view, cx).await?;
            macro_rules! watch {
                ($secs:literal, $label:literal, $p:ident, $d:ident => $predicate:expr) => {
                    wait(handle, &view, cx, $secs, $label, |$p, $d| $predicate).await?
                };
            }
            macro_rules! press {
                ($id:expr) => { handle.update(cx, |_, w, cx| press(&view, w, cx, $id))?? };
            }
            macro_rules! shot {
                ($name:expr) => { capture(handle, &view, cx, &out, $name).await? };
            }
            macro_rules! enter {
                ($field:expr, $value:expr) => { handle.update(cx, |_, w, cx| enter(&view, $field, $value, w, cx))? };
            }
            if phase == "start" {
                handle.update(cx, |_, w, cx| header(&view, w, cx))??;
                watch!(25, "sign-in required", _p, d => d.open && !d.busy() && d.state.page == Page::Account && !d.state.connected && d.state.error.is_none());
                shot!("account");
                handle.update(cx, |_, w, cx| -> Result<()> {
                    for action in ["tab", "tab", "tab", "tab", "shift-tab", "shift-tab"] {
                        key(w, cx, action);
                        ensure!(view.read(cx).downloads.read(cx).focus_inside(w, cx), "Tab escaped Downloads");
                    }
                    key(w, cx, "escape");
                    Ok(())
                })??;
                watch!(5, "Escape closes Downloads", _p, d => !d.open);
                handle.update(cx, |_, w, cx| -> Result<()> {
                    ensure!(view.read(cx).header.read(cx).focused_control(w).as_deref() == Some("header-downloads"), "Downloads did not restore opener focus");
                    key(w, cx, "enter");
                    Ok(())
                })??;
                watch!(25, "reopen account", _p, d => d.open && !d.busy() && d.state.page == Page::Account);
                press!("downloads-connect");
                watch!(45, "challenge sign-in", _p, d => !d.busy() && d.state.connected && d.state.page == Page::Search);
                shot!("songs-empty");
                handle.update(cx, |_, w, cx| key(w, cx, "escape"))?;
                watch!(5, "close connected Downloads", _p, d => !d.open);
                handle.update(cx, |_, w, cx| header(&view, w, cx))??;
                watch!(25, "open a fresh connected Songs dialog", _p, d => d.open && !d.busy() &&
                    d.state.connected && d.state.page == Page::Search);
                // Type as soon as the dialog is ready. Clicking or manually focusing
                // Artist here would hide an autofocus or keyboard-admission regression.
                handle.update(cx, |_, w, cx| -> Result<()> {
                    write(w, cx, "Fixture");
                    let d = view.read(cx).downloads.read(cx);
                    ensure!(d.value(Field::Artist, cx) == "Fixture", "Artist lost keys on open");
                    key(w, cx, "tab");
                    write(w, cx, "first");
                    let d = view.read(cx).downloads.read(cx);
                    ensure!(d.value(Field::Title, cx) == "first", "Tab did not reach Title");
                    key(w, cx, "enter");
                    Ok(())
                })??;
                watch!(45, "artist and song", _p, d => !d.busy() && d.state.songs.as_ref().is_some_and(|songs| songs.match_count == 1));
                let before_artist_enter = handle.update(cx, |_, w, cx| -> Result<u64> {
                    draw(w, cx);
                    let d = view.read(cx).downloads.read(cx);
                    ensure!(d.inputs[Field::Artist as usize].read(cx).focus_handle(cx).is_focused(w),
                        "Title Enter did not return focus to Artist after the search");
                    let serial = d.serial;
                    key(w, cx, "enter");
                    Ok(serial)
                })??;
                watch!(45, "search from Artist Enter", _p, d => d.serial > before_artist_enter &&
                    !d.busy() && d.state.songs.as_ref().is_some_and(|songs| songs.match_count == 1));
                handle.update(cx, |_, w, cx| -> Result<()> {
                    draw(w, cx);
                    let d = view.read(cx).downloads.read(cx);
                    ensure!(d.inputs[Field::Artist as usize].read(cx).focus_handle(cx).is_focused(w),
                        "Artist Enter did not regain focus after the search");
                    Ok(())
                })??;
                shot!("song-result");
                handle.update(cx, |_, w, cx| -> Result<()> {
                    tab_to(&view, w, cx, "downloads-mode-song")?;
                    for (index, id) in ["downloads-mode-song", "downloads-mode-release", "downloads-format-mp3", "downloads-format-all"].into_iter().enumerate() {
                        if index != 0 { key(w, cx, "tab"); }
                        let d = view.read(cx).downloads.read(cx);
                        ensure!(w.last_input_was_keyboard() && d.bindings[id].is_focused(w), "Tab did not focus {id}");
                        snapshot(&view, w, cx, &out, id)?;
                    }
                    tab_to(&view, w, cx, "downloads-find-song")?;
                    key(w, cx, "enter");
                    let d = view.read(cx).downloads.read(cx);
                    ensure!(d.busy() && d.scope.is_focused(w), "Busy song search did not move focus from Find to the dialog scope");
                    key(w, cx, "tab");
                    let d = view.read(cx).downloads.read(cx);
                    ensure!(d.busy() && d.bindings["downloads-close"].is_focused(w), "Tab did not reach Close while the search was pending");
                    key(w, cx, "escape");
                    Ok(())
                })??;
                watch!(5, "Escape closes before the search reply", p, d => !d.open && p.screen == Screen::Library);
                handle.update(cx, |_, w, cx| -> Result<()> {
                    // The title-bar event opens through a deferred subscriber. Enter the
                    // same production opener here to observe its initial state before polling.
                    view.update(cx, |player, cx| player.open_downloads(false, w, cx));
                    let d = view.read(cx).downloads.read(cx);
                    ensure!(d.open && d.busy(), "Reopening did not start an account request");
                    ensure!(d.state.connected, "Opening dropped the last known sign-in state before the reply");
                    Ok(())
                })??;
                watch!(25, "reopen after cancelling a search", _p, d => d.open && !d.busy() && d.state.connected && d.state.page == Page::Search);
                enter!(Field::Artist, "Paged Fixture");
                enter!(Field::Title, "first");
                watch!(45, "first batch of paged songs", _p, d => !d.busy() &&
                    d.state.songs.as_ref().is_some_and(|songs| songs.match_count == 10 && songs.has_more));
                let first_offset = handle.update(cx, |_, w, cx| -> Result<_> {
                    draw(w, cx);
                    let scroll = view.read(cx).downloads.read(cx).scroll.clone();
                    let max = scroll.max_offset().y;
                    ensure!(max > px(80.), "Paged song results did not overflow the dialog");
                    w.dispatch_event(PlatformInput::Scroll(ScrollEvent {
                        position: scroll.bounds().center(),
                        delta: ScrollDelta::Pixels(point(px(0.), -max)),
                        ..Default::default()
                    }), cx);
                    draw(w, cx);
                    let offset = scroll.offset().y;
                    ensure!(offset < px(-80.), "Search more did not start below the fold: offset {offset:?}, max {max:?}");
                    press(&view, w, cx, "downloads-more-songs")?;
                    Ok(offset)
                })??;
                watch!(45, "second batch of paged songs", _p, d => !d.busy() &&
                    d.state.songs.as_ref().is_some_and(|songs| songs.match_count == 20 && songs.has_more));
                let dragged_offset = handle.update(cx, |_, w, cx| -> Result<_> {
                    draw(w, cx);
                    let d = view.read(cx).downloads.read(cx);
                    ensure!(d.bindings["downloads-more-songs"].is_focused(w) && w.last_input_was_keyboard(),
                        "The remaining Search more button did not regain keyboard focus");
                    let offset = d.scroll.offset().y;
                    ensure!(offset <= first_offset, "Refocusing Search more moved up the results");
                    snapshot(&view, w, cx, &out, "search-more-restored-focus")?;
                    key(w, cx, "enter");
                    let d = view.read(cx).downloads.read(cx);
                    ensure!(d.busy(), "The next search reply arrived before the scrollbar drag");
                    let scroll = d.scroll.clone();
                    let bounds = scroll.bounds();
                    let max = scroll.max_offset().y;
                    let thumb = bounds.size.height * (bounds.size.height / (bounds.size.height + max));
                    let thumb_top = bounds.top() + (-scroll.offset().y / max) * (bounds.size.height - thumb);
                    let card_width = (w.viewport_size().width * 0.94).min(px(980.));
                    let start = point((w.viewport_size().width + card_width) / 2. - px(6.), thumb_top + thumb / 2.);
                    let end = point(start.x, start.y - px(70.));
                    w.dispatch_event(PlatformInput::MouseDown(MouseDownEvent {
                        button: MouseButton::Left, position: start, click_count: 1, ..Default::default()
                    }), cx);
                    let pressed_offset = scroll.offset().y;
                    w.dispatch_event(PlatformInput::MouseMove(MouseMoveEvent {
                        pressed_button: Some(MouseButton::Left), position: end, ..Default::default()
                    }), cx);
                    w.dispatch_event(PlatformInput::MouseUp(MouseUpEvent {
                        button: MouseButton::Left, position: end, click_count: 1, ..Default::default()
                    }), cx);
                    draw(w, cx);
                    let dragged = scroll.offset().y;
                    ensure!(dragged > pressed_offset + px(80.), "Dragging the scrollbar did not move up the results");
                    Ok(dragged)
                })??;
                watch!(45, "third batch of paged songs", _p, d => !d.busy() &&
                    d.state.songs.as_ref().is_some_and(|songs| songs.match_count == 30 && songs.has_more));
                let more_offset = handle.update(cx, |_, w, cx| -> Result<_> {
                    draw(w, cx);
                    let d = view.read(cx).downloads.read(cx);
                    let after = d.scroll.offset().y;
                    ensure!(after == dragged_offset, "The reply moved the scrollbar from {dragged_offset:?} to {after:?}");
                    ensure!(d.scope.is_focused(w), "The reply restored focus to Search more after a scrollbar drag");
                    fs::write(out.join("search-more-drag.json"), serde_json::to_vec_pretty(&json!({
                        "afterDrag": f32::from(dragged_offset), "afterReply": f32::from(after),
                        "scopeFocused": true
                    }))?)?;
                    let scroll = d.scroll.clone();
                    snapshot(&view, w, cx, &out, "search-more-after-scrollbar-drag")?;
                    w.dispatch_event(PlatformInput::Scroll(ScrollEvent {
                        position: scroll.bounds().center(),
                        delta: ScrollDelta::Pixels(point(px(0.), -scroll.max_offset().y)),
                        ..Default::default()
                    }), cx);
                    draw(w, cx);
                    let offset = scroll.offset().y;
                    press(&view, w, cx, "downloads-more-songs")?;
                    Ok(offset)
                })??;
                watch!(45, "last batch of paged songs", _p, d => !d.busy() &&
                    d.state.songs.as_ref().is_some_and(|songs| songs.match_count == 31 && !songs.has_more));
                handle.update(cx, |_, w, cx| -> Result<()> {
                    draw(w, cx);
                    let d = view.read(cx).downloads.read(cx);
                    let after = d.scroll.offset().y;
                    ensure!(after == more_offset, "Search more moved the scroll offset from {more_offset:?} to {after:?}");
                    ensure!(d.scope.is_focused(w), "Focus escaped the Downloads scope after Search more went away");
                    let scope_focused = d.scope.is_focused(w);
                    let viewport = d.scroll.bounds();
                    let first_visible = d.tab_order.iter().zip(d.tab_bounds.borrow().iter())
                        .find(|(_, area)| area.is_some_and(|bounds| bounds.bottom() > viewport.top() && bounds.top() < viewport.bottom()))
                        .map(|(focus, _)| focus.clone()).context("No result control was visible")?;
                    key(w, cx, "tab");
                    ensure!(first_visible.is_focused(w), "Tab did not enter the visible results after pagination");
                    ensure!(view.read(cx).downloads.read(cx).scroll.offset().y < px(-80.),
                        "Tab jumped to the top of the results");
                    fs::write(out.join("search-more-scroll.json"), serde_json::to_vec_pretty(&json!({
                        "before": f32::from(more_offset), "after": f32::from(after),
                        "scopeFocused": scope_focused, "tabReachedFirstVisible": true
                    }))?)?;
                    Ok(())
                })??;
                shot!("search-more-scrolled");
                press!("downloads-mode-release");
                watch!(5, "release mode", _p, d => !d.busy() && d.state.kind == SearchKind::Releases);
                enter!(Field::Query, "Browser check");
                watch!(30, "browser check needed", _p, d => !d.busy() && d.state.connected &&
                    d.state.error.as_ref().is_some_and(|issue| issue.key == "challenge"));
                shot!("challenge");
                press!("downloads-open-check");
                watch!(5, "check opened", _p, d => d.busy() && d.state.error.is_none());
                fs::write(out.join("solve-check"), b"complete synthetic check")?;
                watch!(20, "check finished", _p, d => !d.busy() && d.state.connected && d.state.error.is_none());
                enter!(Field::Query, "Expired");
                watch!(45, "expired session notice", _p, d => !d.busy() && d.state.error.as_ref().is_some_and(|issue| issue.key == "sessionExpired"));
                shot!("expired");
                press!("downloads-expired-sign-in");
                watch!(45, "sign in again", _p, d => !d.busy() && d.state.connected);
                enter!(Field::Query, "Nothing");
                watch!(45, "no releases", _p, d => !d.busy() && d.state.searched && d.state.releases.is_empty() && d.state.error.is_none());
                shot!("no-releases");
                handle.update(cx, |_, w, cx| key(w, cx, "escape"))?;
                watch!(5, "close after a release search", _p, d => !d.open);
                handle.update(cx, |_, w, cx| header(&view, w, cx))??;
                watch!(25, "reopen after a release search", _p, d => d.open && !d.busy() && d.state.connected);
                handle.update(cx, |_, _, cx| -> Result<()> {
                    let d = view.read(cx).downloads.read(cx);
                    ensure!(d.state.kind == SearchKind::Songs && d.state.listing.is_none()
                        && d.state.releases.is_empty() && d.state.songs.is_none(),
                        "Reopening restored the previous view or search results");
                    ensure!(Field::ALL.into_iter().all(|field| d.value(field, cx).is_empty()),
                        "Reopening restored the previous search text");
                    Ok(())
                })??;
                press!("downloads-mode-release");
                watch!(5, "release mode after reopening", _p, d => !d.busy() && d.state.kind == SearchKind::Releases);
                enter!(Field::Query, "Fixture");
                watch!(45, "release results", _p, d => !d.busy() && d.state.releases.len() == 1);
                press!("downloads-release-77001");
                watch!(45, "choose a release", _p, d => !d.busy() && d.state.listing.as_ref().is_some_and(|(_, listing)| listing.files.len() == 2));
                shot!("release-files");
                press!("downloads-file-1");
                watch!(5, "select second file", _p, d => !d.busy() && d.state.selected == Some(1));
                press!("downloads-add-selected");
                watch!(55, "queue second file", _p, d => !d.busy() && d.state.page == Page::Downloads && d.state.queue.downloads.len() == 1);
                press!("downloads-cancel-77001-1");
                watch!(10, "cancel second file", _p, d => !d.busy() && d.state.queue.downloads.is_empty());
                shot!("queue-empty");
                press!("downloads-find");
                watch!(5, "return to release", _p, d => !d.busy() && d.state.page == Page::Search && d.state.listing.is_some());
                press!("downloads-file-0");
                watch!(5, "select first file", _p, d => !d.busy() && d.state.selected == Some(0));
                press!("downloads-add-selected");
                watch!(50, "loopback payload transfer", _p, d => !d.busy() && d.state.queue.downloads.iter().any(|job| job.index == 0 && job.done > 0 && job.state == DownloadState::Downloading));
                shot!("transferring");
                press!("downloads-queue-control");
                watch!(12, "pause", _p, d => !d.busy() && d.state.queue.paused && d.state.queue.downloads[0].done > 0);
                shot!("paused");
                let done = handle.update(cx, |_, _, cx| view.read(cx).downloads.read(cx).state.queue.downloads[0].done)?;
                press!("downloads-queue-control");
                wait(handle, &view, cx, 20, "resume without restart", |_, d| !d.busy() && !d.state.queue.paused && d.state.queue.downloads.iter().any(|job| job.done > done && job.state == DownloadState::Downloading)).await?;
                fs::write(out.join("restarted-progress"), done.to_string())?;
            } else if phase == "resume" {
                let audio = std::env::var_os("SINGZ_GPUI_DOWNLOADS_AUDIO_BASELINE").map(PathBuf::from);
                if let Some(path) = audio.as_ref() {
                    handle.update(cx, |_, _, cx| view.update(cx, |player, cx| player.open_source(path.clone(), cx)))?;
                    watch!(55, "load muted baseline", p, _d => p.loaded_song && !p.loading && p.screen == Screen::Player);
                    handle.update(cx, |_, _, cx| view.update(cx, |player, cx| player.native_transport(crate::transport::TransportEvent::Play, cx)))?;
                    watch!(15, "muted audio callback", p, _d => audio_health(p).is_ok());
                }
                watch!(25, "lazy startup queue badge", _p, d => d.badge == Badge::Paused && !d.open);
                crate::ui_training_run::settle_whats_new(handle, &view, cx).await?;
                handle.update(cx, |_, w, cx| header(&view, w, cx))??;
                watch!(25, "paused with remaining bytes after restart", _p, d => !d.busy() && d.state.connected && d.state.queue.paused && d.state.queue.downloads.iter().any(|job| job.done > 0 && job.done < job.size));
                let site_idle = Instant::now();
                fs::write(out.join("site-last-request"), b"account complete")?;
                shot!("restart-paused");
                let audio_baseline = if audio.is_some() {
                    let start = handle.update(cx, |_, _, cx| audio_health(view.read(cx)))??;
                    cx.background_executor().timer(Duration::from_secs(3)).await;
                    let idle = handle.update(cx, |_, _, cx| audio_health(view.read(cx)))??;
                    ensure!(idle.0 > start.0, "Muted baseline never rendered a callback");
                    Some((start, idle))
                } else { None };
                press!("downloads-queue-control");
                watch!(85, "Ready", _p, d => !d.busy() && d.state.queue.downloads.iter().any(|job| job.state == DownloadState::Complete));
                if let Some((start, idle)) = audio_baseline {
                    let transfer = handle.update(cx, |_, _, cx| audio_health(view.read(cx)))??;
                    fs::write(out.join("audio-counters.json"), serde_json::to_vec_pretty(&json!({"fields":["callbacks","xruns","deadlineMisses"],"baselineStart":start,"baselineEnd":idle,"transferEnd":transfer}))?)?;
                    ensure!(transfer.0 > idle.0 && transfer.1 == idle.1 && transfer.2 == idle.2, "Native playback added xruns or deadline misses during the transfer");
                }
                press!("downloads-find");
                watch!(5, "return to search with a Ready job", _p, d => !d.busy() && d.state.page == Page::Search);
                press!("downloads-show-queue");
                watch!(5, "return to Ready queue", _p, d => !d.busy() && d.state.page == Page::Downloads);
                handle.update(cx, |_, w, cx| -> Result<()> {
                    let player = view.read(cx);
                    let d = player.downloads.read(cx);
                    ensure!(d.bindings["downloads-open-77001-0"].is_focused(w),
                        "The Ready queue did not focus Open in SingZ");
                    key(w, cx, "tab");
                    let d = view.read(cx).downloads.read(cx);
                    ensure!(d.bindings["downloads-remove-77001-0"].is_focused(w),
                        "Tab did not advance to the Ready job's Remove action");
                    key(w, cx, "shift-tab");
                    let d = view.read(cx).downloads.read(cx);
                    ensure!(w.last_input_was_keyboard() && d.bindings["downloads-open-77001-0"].is_focused(w),
                        "Shift-Tab did not return keyboard focus to Open in SingZ");
                    Ok(())
                })??;
                shot!("ready");
                handle.update(cx, |_, w, cx| key(w, cx, "enter"))?;
                watch!(55, "audio opened through source import", p, d => !d.open && !p.loading && p.loaded_song
                    && p.project.is_some() && p.screen == Screen::Player && p.song_title.to_lowercase().contains("first"));
                let title = handle.update(cx, |_, _, cx| view.read(cx).song_title.to_string())?;
                fs::write(out.join("opened-song"), title)?;
                let remaining = Duration::from_secs(64).saturating_sub(site_idle.elapsed());
                if !remaining.is_zero() { cx.background_executor().timer(remaining).await; }
            } else if phase == "idle" {
                cx.background_executor().timer(Duration::from_secs(5)).await;
                handle.update(cx, |_, _, cx| {
                    let d = view.read(cx).downloads.read(cx);
                    ensure!(!d.open && d.badge == Badge::Idle, "Idle launch opened Downloads unexpectedly");
                    Ok::<_, anyhow::Error>(())
                })??;
                handle.update(cx, |_, _, cx| view.update(cx, |p, cx| {
                    p.downloads.update(cx, |d, cx| {
                        d.open = true;
                        d.state.page = Page::Downloads;
                        d.state.queue.downloads.push(Download {
                            release: "77001".into(), index: 0, name: "Fixture.wav".into(), size: 100,
                            done: 99, speed: 0, state: DownloadState::Downloading, error: String::new(),
                        });
                        d.update_from_host(Update::PollStarted(1, "Fixture.wav".into()), cx);
                        d.request_default_focus(cx);
                    });
                    cx.notify();
                }))?;
                watch!(5, "finishing during blocked poll", _p, d => d.badge == Badge::Finishing("Fixture.wav".into()) && d.state.error.is_none());
                shot!("finishing");
                handle.update(cx, |_, _, cx| view.update(cx, |p, cx| {
                    p.downloads.update(cx, |d, cx| {
                        let mut complete = d.state.clone();
                        complete.queue.downloads[0].state = DownloadState::Complete;
                        d.update_from_host(Update::PollDone(1, complete), cx);
                    });
                }))?;
                watch!(5, "finishing cleared on queue reply", _p, d => d.badge == Badge::Ready(1));
            } else { anyhow::bail!("Unknown downloads test phase"); }
            fs::write(out.join("passed"), phase)?;
            Ok(())
        }.await;
        if let Err(error) = result {
            eprintln!("DOWNLOADS_E2E: {error:#}");
            let _ = fs::write(out.join("error"), format!("{error:#}"));
            let _ = handle.update(cx, |_, window, cx| snapshot(&view, window, cx, &out, "failure"));
        }
        let _ = cx.update(|cx| cx.quit());
    }).detach();
}
