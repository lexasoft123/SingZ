//! Hidden macOS shell regressions using production window input and its AccessKit tree.
use super::{
    ui_accessibility_routes::native_ax,
    ui_training_run::{click, click_button, draw, settle_whats_new},
    *,
};
use std::{path::PathBuf, time::Duration};

fn key(window: &mut Window, cx: &mut App, value: &'static str) {
    let stroke = Keystroke::parse(value).unwrap();
    window.dispatch_keystroke(stroke.clone(), cx);
    window.dispatch_event(PlatformInput::KeyUp(KeyUpEvent { keystroke: stroke }), cx);
}

fn role_for(window: &Window, label: &str) -> anyhow::Result<Option<String>> {
    anyhow::ensure!(
        !window.is_visible() && !window.is_window_active(),
        "Shell test activated the window"
    );
    let tree: serde_json::Value = serde_json::from_str(
        &window
            .debug_a11y_tree_json()
            .ok_or_else(|| anyhow::anyhow!("Missing accessibility tree"))?,
    )?;
    let nodes = tree["nodes"]
        .as_object()
        .ok_or_else(|| anyhow::anyhow!("Missing accessibility nodes"))?;
    Ok(nodes
        .values()
        .find(|node| node["aria"]["label"] == label)
        .and_then(|node| node["aria"]["role"].as_str())
        .map(str::to_owned))
}

fn check_case(case: &'static str, result: anyhow::Result<()>, failures: &mut Vec<&'static str>) {
    match result {
        Ok(()) => eprintln!("PASS {case}"),
        Err(error) => {
            eprintln!("FAIL {case}: {error:#}");
            failures.push(case);
        }
    }
}

pub(super) fn run(handle: AnyWindowHandle, view: Entity<Player>, out: PathBuf, cx: &mut App) {
    cx.set_global(text_context_menu::MenuCapture::default());
    cx.spawn(async move |cx| {
        let result: anyhow::Result<()> = async {
            std::fs::create_dir_all(&out)?;
            let library = std::env::var_os("SINGZ_GPUI_PROJECTS_ROOT").map(PathBuf::from)
                .ok_or_else(|| anyhow::anyhow!("An isolated project root is required"))?;
            handle.update(cx, |_, window, cx| {
                window.resize(size(px(1280.), px(800.)));
                native_ax();
                draw(window, cx);
                view.read(cx).backend.as_ref().expect("native catalog backend").catalog();
            })?;
            macro_rules! until {
                ($player:ident, $window:ident, $app:ident => $ready:expr) => {{
                    let deadline = Instant::now() + Duration::from_secs(8);
                    loop {
                        if handle.update(cx, |_, $window, $app| {
                            draw($window, $app);
                            let $player = view.read($app);
                            $ready
                        })? { break; }
                        anyhow::ensure!(Instant::now() < deadline, "Shell test timed out: {}", stringify!($ready));
                        cx.background_executor().timer(Duration::from_millis(20)).await;
                    }
                }};
            }
            until!(p, w, app => w.is_a11y_active() && p.library.read(app).long_state()["projects"] == 7);
            settle_whats_new(handle, &view, cx).await?;
            let mut failures = Vec::new();
            let notices = handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
                for (notice, role, setting) in [
                    (Notice::error("Shell error specimen"), "Alert", "Assertive"),
                    (Notice::information("Shell information specimen"), "Status", "Polite"),
                ] {
                    view.update(cx, |p, cx| { p.notice = Some(notice.clone()); cx.notify(); });
                    draw(w, cx);
                    // The notice also names its dialog. Its live region has a value.
                    let tree: serde_json::Value = serde_json::from_str(&w.debug_a11y_tree_json().unwrap())?;
                    let live = tree["nodes"].as_object().unwrap().values()
                        .find(|node| node["aria"]["value"].as_str() == Some(&*notice));
                    anyhow::ensure!(
                        live.is_some_and(|node| node["aria"]["role"] == role
                            && node["aria"]["live"] == setting),
                        "{notice} should announce as {role} with {setting} live setting, got {live:?}"
                    );
                }
                view.update(cx, |p, cx| { p.notice = None; cx.notify(); });
                Ok(())
            })?;
            check_case("KBA-05", notices, &mut failures);
            let training_error = handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
                let message = "Shell training save error";
                view.update(cx, |p, cx| {
                    p.notice = None;
                    p.screen = Screen::Training;
                    p.training.update(cx, |training, cx| training.set_history(
                        Arc::new(training_store::Snapshot {
                            loaded: true,
                            completion_error: Some(message.into()),
                            ..Default::default()
                        }), cx));
                    cx.notify();
                });
                draw(w, cx);
                let announcement = i18n::tv("app.training.saveError", &[("error", message.into())]);
                let role = role_for(w, &announcement)?;
                anyhow::ensure!(role.as_deref() == Some("Alert"), "Training save error should announce with Alert, got {role:?}");
                Ok(())
            })?;
            check_case("KBA-05 training save", training_error, &mut failures);
            let drag = handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
                view.update(cx, |p, cx| { p.notice = None; p.screen = Screen::Library; cx.notify(); });
                draw(w, cx);
                let path = out.join("transport-only.wav");
                let position = point(px(150.), px(150.));
                let label = i18n::t("app.drop.release");
                anyhow::ensure!(role_for(w, &label)?.is_none(), "File hint displayed before drag");
                let enter = || PlatformInput::FileDrop(FileDropEvent::Entered {
                    position, paths: ExternalPaths([path.clone()].into_iter().collect()),
                });
                // Verify the settled frame while keeping the drag local to the hidden window.
                let reduced = cx.reduce_motion();
                cx.set_reduce_motion(true);
                w.dispatch_event(enter(), cx);
                draw(w, cx);
                anyhow::ensure!(role_for(w, &label)?.is_some(), "File hint missing after drag enter");
                let image = w.render_to_image()?;
                cx.set_reduce_motion(reduced);
                image.save(out.join("file-drag-1280.png"))?;
                let accent_pixels = image.enumerate_pixels().filter(|(x, y, pixel)| {
                    x.abs_diff(image.width() / 2) < 290
                        && y.abs_diff(image.height() / 2) < 32
                        && pixel[0] > 220 && (110..205).contains(&pixel[1]) && pixel[2] < 100
                }).count();
                anyhow::ensure!(accent_pixels > 10, "The centered drag instruction did not paint");
                w.dispatch_event(PlatformInput::FileDrop(FileDropEvent::Pending {
                    position: point(px(640.), px(320.)),
                }), cx);
                draw(w, cx);
                anyhow::ensure!(role_for(w, &label)?.is_some(), "File hint disappeared crossing nested content");
                w.dispatch_event(PlatformInput::FileDrop(FileDropEvent::Exited), cx);
                draw(w, cx);
                anyhow::ensure!(role_for(w, &label)?.is_none(), "File hint persisted after window exit");
                w.dispatch_event(enter(), cx);
                // GPUI translates Submit to this event after activating the OS window.
                // Dispatch the same drop event locally to keep the test window hidden.
                w.dispatch_event(PlatformInput::MouseUp(MouseUpEvent {
                    position, button: MouseButton::Left, click_count: 1, ..Default::default()
                }), cx);
                draw(w, cx);
                anyhow::ensure!(role_for(w, &label)?.is_none(), "File hint persisted after drop");
                Ok(())
            })?;
            check_case("LIBRARY-01", drag, &mut failures);
            handle.update(cx, |_, w, cx| {
                w.dispatch_event(PlatformInput::FileDrop(FileDropEvent::Exited), cx);
            })?;
            until!(p, _w, _app => !p.loading && p.source_job.is_none());

            handle.update(cx, |_, w, cx| {
                view.update(cx, |p, cx| { p.notice = None; p.loaded_song = true; p.song_title = "Original".into(); p.screen = Screen::Player; cx.notify(); });
                view.read(cx).focus_handle.clone().focus(w, cx);
                draw(w, cx);
                key(w, cx, "cmd-f");
            })?;
            until!(p, w, app => p.screen == Screen::Library && p.library.read(app).search_focused(w, app));
            let mut search = handle.update(cx, |_, w, cx| {
                key(w, cx, "0");
                role_for(w, &i18n::t("library.dropScreen.searchPlaceholder"))
            })?.and_then(|role| {
                anyhow::ensure!(role.is_some(), "Search not exposed at seven projects");
                Ok(())
            });
            until!(p, _w, app => p.library.read(app).long_state()["matches"] == 1);
            let removed = library.join("Shell fixture 6");
            std::fs::remove_file(removed.join("project.json"))?;
            std::fs::remove_dir(&removed)?;
            handle.update(cx, |_, _, cx| view.read(cx).backend.as_ref().unwrap().catalog())?;
            until!(p, _w, app => p.library.read(app).long_state()["projects"] == 6);
            search = search.and(handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
                let state = view.read(cx).library.read(cx).long_state();
                anyhow::ensure!(state["query"] == "" && state["matches"] == 6, "Hidden field retained its filter: {state}");
                anyhow::ensure!(role_for(w, &i18n::t("library.dropScreen.searchPlaceholder"))?.is_none(), "Search still exposed at six projects");
                view.update(cx, |p, cx| { p.screen = Screen::Player; p.focus_player = true; cx.notify(); });
                draw(w, cx);
                key(w, cx, "cmd-f");
                draw(w, cx);
                anyhow::ensure!(view.read(cx).screen == Screen::Player, "Cmd+F navigated with the search field hidden");
                Ok(())
            })?);
            check_case("LIBRARY-02", search, &mut failures);

            for (shift, title) in [(false, "Forward rename"), (true, "Reverse rename")] {
                handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
                    view.update(cx, |p, cx| { p.screen = Screen::Player; p.notice = None; cx.notify(); });
                    draw(w, cx);
                    let pencil = view.read(cx).header.read(cx).rename_bounds.get()
                        .ok_or_else(|| anyhow::anyhow!("Missing title pencil"))?;
                    click(w, cx, pencil.center());
                    Ok(())
                })??;
                until!(p, w, app => p.header.read(app).title_input_focused(w, app));
                if !shift {
                    handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
                        let header = view.read(cx).header.read(cx);
                        let editor = header.guides.get("title-editor")
                            .ok_or_else(|| anyhow::anyhow!("Missing title editor bounds"))?;
                        click_button(w, cx, point(editor.left() + px(12.), editor.center().y), MouseButton::Right);
                        Ok(())
                    })??;
                    let menu = handle.update(cx, |_, _, cx| -> anyhow::Result<()> {
                        let menus = text_context_menu::MenuCapture::take(cx);
                        anyhow::ensure!(menus.len() == 1, "Right-click did not request one text edit menu");
                        let labels = menus[0].items.iter().map(|item| match item {
                            MenuItem::Action { name, .. } => name.as_str(),
                            _ => "",
                        }).collect::<Vec<_>>();
                        anyhow::ensure!(labels == [i18n::t("app.edit.cut"), i18n::t("library.logPanel.copy"), i18n::t("app.edit.paste")], "Text edit menu items: {labels:?}");
                        Ok(())
                    })?;
                    check_case("KBA-04 edit field", menu, &mut failures);
                }
                handle.update(cx, |_, w, cx| {
                    let input = view.read(cx).header.read(cx).title_state();
                    input.update(cx, |state, cx| state.set_value(title, w, cx));
                    key(w, cx, if shift { "shift-tab" } else { "tab" });
                })?;
                handle.update(cx, |_, w, cx| draw(w, cx))?;
                let renamed = handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
                    let p = view.read(cx);
                    anyhow::ensure!(!p.header.read(cx).title_input_focused(w, cx)
                        && w.focused(cx).is_some(), "Tab did not move local focus to another control");
                    anyhow::ensure!(p.song_title.as_str() == title && !p.header.read(cx).is_editing(), "Title did not commit on {}Tab", if shift { "Shift+" } else { "" });
                    Ok(())
                })?;
                check_case(if shift { "LIBRARY-03 Shift+Tab" } else { "LIBRARY-03 Tab" }, renamed, &mut failures);
            }

            // This shell fixture has no audio graph. Mount the actual Carry
            // popover, as the accessibility audit does, then use the real
            // header keyboard action so an outside click cannot dismiss it.
            handle.update(cx, |_, w, cx| {
                view.update(cx, |p, cx| {
                    p.carry_open = true;
                    p.carry_popover.update(cx, |popover, cx| popover.on_open(cx));
                    cx.notify();
                });
                draw(w, cx);
            })?;
            handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
                let p = view.read(cx);
                anyhow::ensure!(p.carry_open && !p.backdrop_clock.is_open(), "Carry popover did not open over the live backdrop");
                let opener = p.header.read(cx).downloads_focus_for_test();
                opener.focus(w, cx);
                key(w, cx, "enter");
                Ok(())
            })??;
            until!(p, _w, app => p.downloads.read(app).is_open());
            let downloads = handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
                let p = view.read(cx);
                anyhow::ensure!(!p.carry_open, "Carry popover survived opening Downloads");
                anyhow::ensure!(p.backdrop_clock.is_open(), "Downloads did not freeze the backdrop");
                let frozen = p.display_position();
                view.update(cx, |p, cx| { p.playhead.seek(frozen + 5.); cx.notify(); });
                draw(w, cx);
                let p = view.read(cx);
                anyhow::ensure!(p.playhead.position() != frozen && p.display_position() == frozen,
                    "Transport advanced the presentation clock behind Downloads");
                Ok(())
            })?;
            check_case("Downloads dismisses popovers and freezes backdrop", downloads, &mut failures);
            handle.update(cx, |_, w, cx| key(w, cx, "escape"))?;
            until!(p, _w, app => !p.downloads.read(app).is_open() && !p.backdrop_clock.is_open());
            anyhow::ensure!(failures.is_empty(), "Shell regressions failed: {failures:?}");
            Ok(())
        }.await;
        if let Err(error) = result {
            eprintln!("Shell parity test: {error:#}");
            std::process::exit(1);
        }
        let _ = cx.update(|cx| cx.quit());
    }).detach();
}
