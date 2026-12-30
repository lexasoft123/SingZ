//! Real native commands and ordinary Save workers held at the project writer lease.
use super::*;
use anyhow::ensure;
use serde_json::Value;
use std::path::{Path, PathBuf};

fn read_project(dir: &Path) -> anyhow::Result<Value> {
    Ok(serde_json::from_slice(&std::fs::read(
        dir.join("project.json"),
    )?)?)
}

pub(super) fn run(handle: AnyWindowHandle, view: Entity<Player>, root: PathBuf, cx: &mut App) {
    cx.spawn(async move |cx| {
        let result: anyhow::Result<()> = async {
            let case = std::fs::read_to_string(root.join("case"))?;
            if case.starts_with("interrupted-") {
                let attempt = if case == "interrupted-corrupt-media" {
                    std::fs::read_to_string(root.join("attempt"))?.parse::<u8>()?
                } else {
                    0
                };
                let exhausted = case == "interrupted-exhausted" || attempt == 3;
                let copy = root.join("prefs/source-work/999999-2-2");
                let full = i18n::shown_path(&copy);
                let short = diagnostics::short_path(&copy);
                let message = i18n::tv("app.save.recoveryExhausted", &[("folder",
                    if short == "999999-2-2" { full } else { short })]);
                if attempt == 4 {
                    let cache_lock = root.join("prefs/source-work/.cache.lock");
                    until(handle, &view, cx, "Startup did not inspect the cache", |_| cache_lock.is_file()).await?;
                    cx.background_executor().timer(Duration::from_millis(250)).await;
                    handle.update(cx, |_, _, cx| {
                        let p = view.read(cx);
                        ensure!(p.native_epoch == 0 && p.notice.as_ref().is_none_or(|notice| !notice.contains(&message)),
                            "Startup retried the exhausted copy");
                        Ok::<_, anyhow::Error>(())
                    })??;
                    return save_case_result(&root, &serde_json::json!({"exhausted": false}));
                }
                until(handle, &view, cx, "Interrupted Save did not report its startup result", |p| {
                    if exhausted {
                        p.notice.as_ref().is_some_and(|notice| notice.contains(&message))
                    } else {
                        p.native_epoch > 0 && !p.loading && p.project.is_none()
                            && p.notice.as_ref().is_none_or(|notice| !notice.contains(&message))
                    }
                }).await?;
                return save_case_result(&root, &serde_json::json!({"exhausted":exhausted}));
            }
            if case.starts_with("export")
                || case.starts_with("first-save-")
                || matches!(
                    case.as_str(),
                    "model-blocker"
                        | "model-after"
                        | "helper-failure"
                        | "rename-guard"
                        | "import-guard"
                )
            {
                return review_cases(handle, &view, &root, &case, cx).await;
            }
            let project = root.join("library/Fixture");
            let next = root.join("library/Other");
            let initial = read_project(&project)?;
            let lease = project_publish::lock(&project)?;
            macro_rules! wait {
                ($p:ident, $condition:expr) => {{
                    let deadline = Instant::now() + Duration::from_secs(12);
                    loop {
                        cx.background_executor()
                            .timer(Duration::from_millis(20))
                            .await;
                        if handle.update(cx, |_, _, app| {
                            let $p = view.read(app);
                            $condition
                        })? {
                            break;
                        }
                        ensure!(
                            Instant::now() < deadline,
                            "{case}: {}",
                            stringify!($condition)
                        );
                    }
                }};
            }
            handle.update(cx, |_, window, cx| {
                ensure!(
                    !window.is_visible() && !window.is_window_active(),
                    "Test window activated"
                );
                view.update(cx, |p, cx| p.open_project(project.clone(), cx));
                Ok::<_, anyhow::Error>(())
            })??;
            wait!(
                p,
                !p.loading && p.project.as_ref().is_some_and(|s| s.dir == project)
            );

            let seq = handle.update(cx, |_, _, cx| {
                view.update(cx, |p, cx| {
                    if case != "automatic" {
                        // Start with an actual unsaved mix change to prove the first write committed.
                        p.set_lane_mix(0, 71, false, false, cx);
                        p.save_project(cx);
                        ensure!(p.saving, "Save did not start or wait for the export");
                    }
                    Ok::<_, anyhow::Error>(p.edit_seq)
                })
            })??;
            if case == "automatic" {
                wait!(p, p.saving && p.metronome_flight.metronome_save_waiting);
            }

            handle.update(cx, |_, window, cx| -> anyhow::Result<()> {
                if matches!(case.as_str(), "add" | "rename-draft") || case.starts_with("editor-tracks-") {
                    ui_custom_tracks::press(&view, window, cx, "add")?;
                    if case == "rename-draft" {
                        let slot = view.read(cx).project.as_ref().unwrap().custom_tracks()[0].slot;
                        ui_custom_tracks::press(&view, window, cx, &format!("edit-{slot}"))?;
                        let input = view.read(cx).track_name_input.clone();
                        input.update(cx, |input, cx| input.replace_all("Draft through Add", window, cx));
                        ensure!(view.read(cx).track_rename.is_some(), "Could not open rename during Save");
                    } else if case.starts_with("editor-tracks-") {
                        view.update(cx, |p, cx| {
                            p.open_lyrics_editor_intent(cx);
                            ensure!(p.lyrics_editor_open && p.has_queued_track_edits(), "Editor did not open over queued Add");
                            Ok::<_, anyhow::Error>(())
                        })?;
                    }
                    return Ok(());
                }
                if case == "rename" {
                    let slot = view.read(cx).project.as_ref().unwrap().custom_tracks()[0].slot;
                    ui_custom_tracks::press(&view, window, cx, &format!("edit-{slot}"))?;
                    ensure!(
                        view.read(cx).track_rename.is_some(),
                        "Track rename did not open during Save"
                    );
                    ui_training_run::draw(window, cx);
                    let input = view.read(cx).track_name_input.clone();
                    input.update(cx, |input, cx| input.replace_all("Late label", window, cx));
                    window.dispatch_keystroke(Keystroke::parse("enter").unwrap(), cx);
                    return Ok(());
                }
                if case == "remove" {
                    let slot = view.read(cx).project.as_ref().unwrap().custom_tracks()[0].slot;
                    ui_custom_tracks::press(&view, window, cx, &format!("remove-{slot}"))?;
                    return Ok(());
                }
                view.update(cx, |p, cx| {
                    use transport::TransportEvent::{Tempo, Transpose};
                    if matches!(
                        case.as_str(),
                        "tempo" | "switch" | "superseded" | "failure" | "automatic"
                    ) {
                        p.native_transport(Tempo(1.15), cx);
                        p.native_transport(Tempo(1.25), cx);
                    }
                    if matches!(case.as_str(), "transpose") {
                        p.native_transport(Transpose(-3), cx);
                        p.native_transport(Transpose(4), cx);
                    }
                    if matches!(case.as_str(), "carry") {
                        let mut desired = p.carry.clone();
                        desired.enabled = true;
                        desired.config.period_sec = 15;
                        p.change_carry(desired.clone(), cx);
                        desired.config.period_sec = 20;
                        p.change_carry(desired, cx);
                    }
                    if matches!(case.as_str(), "switch" | "superseded" | "failure") {
                        let slot = p.project.as_ref().unwrap().custom_tracks()[0].slot;
                        p.remove_custom_track(slot, cx);
                    }
                    if case == "switch" {
                        p.open_project(next.clone(), cx);
                        ensure!(
                            p.saving && p.project.as_ref().unwrap().dir == project,
                            "Switch crossed the active writer"
                        );
                    }
                    Ok(())
                })
            })??;
            if case.starts_with("editor-tracks-quit") || case == "editor-tracks-close" {
                handle.update(cx, |_, w, cx| {
                    ui_training_run::draw(w, cx);
                    let editor = view.read(cx).lyrics_editor.read(cx);
                    let input = editor.input(editor.rows()[0].id)
                        .ok_or_else(|| anyhow::anyhow!("Lyrics draft input is missing"))?;
                    input.update(cx, |input, cx| input.replace_all("Unsaved lyrics at Quit", w, cx));
                    Ok::<_, anyhow::Error>(())
                })??;
                handle.update(cx, |_, _, cx| view.update(cx, |p, cx| {
                    ensure!(p.lyrics_editor.read(cx).dirty && p.saving && p.has_queued_track_edits(),
                        "Quit fixture lacks the dirty lyrics or queued Add");
                    let exit = if case == "editor-tracks-close" {
                        desktop_actions::DesktopExit::Close(handle)
                    } else {
                        desktop_actions::DesktopExit::Quit
                    };
                    p.request_desktop_exit(exit, cx);
                    ensure!(!p.lyrics_editor_open && p.exit_after_save.is_some(),
                        "Quit waited for the user to close the lyrics editor");
                    if case == "editor-tracks-quit-helper" {
                        p.backend.as_ref().unwrap().fail_owned_audio(p.native_epoch)?;
                    }
                    Ok::<_, anyhow::Error>(())
                }))??;
                if case == "editor-tracks-quit-helper" {
                    wait!(p, p.tracks_audio_failed);
                }
                save_case_result(&root, &initial)?;
                drop(lease);
                if case == "editor-tracks-quit-repeat" {
                    let deadline = Instant::now() + Duration::from_secs(2);
                    loop {
                        let applied = handle.update(cx, |_, _, cx| view.update(cx, |p, cx| {
                            p.poll_backend(cx);
                            if !p.saving || !p.save_edits.saving_editor_tracks { return false; }
                            p.notice = Some(Notice::error("Unrelated fixture error"));
                            p.set_lane_mix(0, 62, false, false, cx);
                            p.add_custom_tracks(vec![root.join("picked/After exit.wav")], cx);
                            p.request_desktop_exit(desktop_actions::DesktopExit::Quit, cx);
                            true
                        }))?;
                        if applied { break; }
                        ensure!(Instant::now() < deadline, "Did not edit during the leaving Save");
                        cx.background_executor().timer(Duration::from_millis(5)).await;
                    }
                }
                if case == "editor-tracks-close" {
                    let deadline = Instant::now() + Duration::from_secs(5);
                    while handle.update(cx, |_, _, _| ()).is_ok() {
                        ensure!(Instant::now() < deadline, "Close left the window open");
                        cx.background_executor().timer(Duration::from_millis(20)).await;
                    }
                }
                return Ok(());
            }
            if case == "editor-tracks-switch" {
                handle.update(cx, |_, _, cx| view.update(cx, |p, cx| {
                    p.notice = Some(Notice::error("Existing fixture error"));
                    p.open_source(next.clone(), cx);
                    ensure!(p.notice.as_ref().is_some_and(|notice| notice.is_error()
                        && notice.contains("Existing fixture error")
                        && notice.contains(&i18n::t("app.tracks.closeLyricsToOpen"))),
                        "Incoming Open did not append its prompt to the existing error");
                    Ok::<_, anyhow::Error>(())
                }))??;
            }
            match case.as_str() {
                "tempo" | "switch" | "superseded" | "failure" | "automatic" => {
                    wait!(p, p.saving && p.tempo == 1.25)
                }
                "transpose" => wait!(p, p.saving && p.transpose == 4),
                "carry" => wait!(
                    p,
                    p.saving && p.carry.enabled && p.carry.config.period_sec == 20
                ),
                "rename" => wait!(
                    p,
                    p.saving
                        && p.project.as_ref().unwrap().custom_tracks()[0].label == "Late label"
                ),
                "add" | "remove" | "rename-draft" | "editor-tracks-switch" => {
                    // Draw and poll with the FS lease held, so a replace dispatched
                    // before reanchoring would be observable in the native flight.
                    cx.background_executor()
                        .timer(Duration::from_millis(150))
                        .await;
                    handle.update(cx, |_, _, cx| {
                        let p = view.read(cx);
                        ensure!(
                            p.saving
                                && p.tracks_flight.tracks_pending.is_none()
                                && p.project.as_ref().unwrap().custom_tracks().len() == 1,
                            "Track replacement crossed the active writer"
                        );
                        Ok::<_, anyhow::Error>(())
                    })??;
                }
                _ => anyhow::bail!("Unknown case {case}"),
            }
            ensure!(
                initial == read_project(&project)?,
                "Writer changed bytes while fenced"
            );
            if case == "failure" {
                let mut other = initial.clone();
                other["externalWriter"] = true.into();
                std::fs::write(project.join("project.json"), serde_json::to_vec(&other)?)?;
            }
            if case == "superseded" {
                // An internal Open can admit a new epoch immediately. The old
                // writer still owns its snapshot and will issue a late receipt.
                handle.update(cx, |_, _, cx| {
                    view.update(cx, |p, cx| p.open_project_now(next.clone(), cx));
                })?;
                wait!(
                    p,
                    !p.loading && p.project.as_ref().is_some_and(|s| s.dir == next)
                );
                ensure!(
                    initial == read_project(&project)?,
                    "Old Save settled before the switch"
                );
            }
            drop(lease);

            if case == "editor-tracks-switch" {
                wait!(p, !p.saving);
                handle.update(cx, |_, w, cx| {
                    let p = view.read(cx);
                    ensure!(p.lyrics_editor_open && p.has_queued_track_edits()
                        && p.tracks_flight.tracks_pending.is_none() && p.notice.is_some()
                        && p.project.as_ref().is_some_and(|song| song.dir == project),
                        "The pending Add was dropped or applied before the lyrics editor closed");
                    ui_training_run::draw(w, cx);
                    w.dispatch_keystroke(Keystroke::parse("escape").unwrap(), cx);
                    ui_training_run::draw(w, cx);
                    w.dispatch_keystroke(Keystroke::parse("escape").unwrap(), cx);
                    Ok::<_, anyhow::Error>(())
                })??;
                save_case_result(&root, &initial)?;
                wait!(p, !p.loading && p.project.as_ref().is_some_and(|song| song.dir == next));
                ensure!(read_project(&project)?["settings"]["custom"].as_array().is_some_and(|lanes| lanes.len() == 2),
                    "Navigation lost the queued Add from the previous song");
                ensure!(read_project(&next)?["settings"]["custom"].as_array().is_some_and(|lanes| lanes.len() == 1),
                    "Navigation applied the queued Add to the new song");
                return Ok(());
            }

            if matches!(case.as_str(), "switch" | "superseded") {
                wait!(
                    p,
                    !p.loading && !p.saving && p.project.as_ref().is_some_and(|s| s.dir == next)
                );
                if case == "superseded" {
                    wait!(_p, read_project(&project).is_ok_and(|raw| raw != initial));
                    // Give the old writer's asynchronous receipt a poll after publication.
                    cx.background_executor()
                        .timer(Duration::from_millis(150))
                        .await;
                }
                handle.update(cx, |_, _, cx| {
                    let p = view.read(cx);
                    ensure!(
                        p.tempo == 1.
                            && p.transpose == 0
                            && p.edit_seq == p.saved_seq
                            && p.project.as_ref().unwrap().custom_tracks().len() == 1,
                        "Old song's wishes reached the new song"
                    );
                    Ok::<_, anyhow::Error>(())
                })??;
            } else {
                wait!(
                    p,
                    !p.saving
                        && !p.rate_busy()
                        && p.tracks_flight.tracks_pending.is_none()
                        && p.carry_flight.carry.is_none()
                        && p.edit_seq > p.saved_seq
                        && match case.as_str() {
                            "add" | "rename-draft" => p.project.as_ref().unwrap().custom_tracks().len() == 2,
                            "remove" | "failure" =>
                                p.project.as_ref().unwrap().custom_tracks().is_empty(),
                            _ => true,
                        }
                );
            }
            if case == "rename-draft" {
                handle.update(cx, |_, w, cx| {
                    let p = view.read(cx);
                    ensure!(p.track_rename.is_some() && p.track_name_input.read(cx).value() == "Draft through Add",
                        "Queued Add closed the surviving lane's rename field or lost the draft");
                    ui_training_run::draw(w, cx);
                    w.dispatch_keystroke(Keystroke::parse("enter").unwrap(), cx);
                    Ok::<_, anyhow::Error>(())
                })??;
                wait!(p, p.track_rename.is_none() && p.project.as_ref().unwrap().custom_tracks()[0].label == "Draft through Add");
            }
            let raw = read_project(&project)?;
            if case == "failure" {
                ensure!(
                    raw["externalWriter"] == true,
                    "Stale Save replaced another writer's bytes"
                );
                handle.update(cx, |_, _, cx| {
                    let p = view.read(cx);
                    ensure!(
                        p.saved_seq == 0
                            && p.tempo == 1.25
                            && p.notice.as_ref().is_some_and(|notice| notice.is_error()),
                        "Failed Save lost the edit or its error"
                    );
                    Ok::<_, anyhow::Error>(())
                })??;
            } else {
                let settings = &raw["settings"];
                ensure!(
                    settings["tempo"] == 1.
                        && settings["transpose"] == 0
                        && settings["training"]["on"].is_null()
                        && settings["custom"]
                            .as_array()
                            .is_some_and(|lanes| lanes.len() == 1)
                        && settings["custom"][0]["label"] == "Harmony",
                    "Later controls entered the Save snapshot: {settings}"
                );
                if case == "automatic" {
                    ensure!(
                        settings["melody"]["detVersion"] == 4,
                        "Automatic analysis did not save"
                    );
                } else {
                    ensure!(
                        settings["tracks"]["vocals"]["volume"] == 0.71,
                        "First Save did not persist its mix"
                    );
                }
                if !matches!(case.as_str(), "switch" | "superseded") {
                    handle.update(cx, |_, _, cx| {
                        view.update(cx, |p, cx| {
                            if case != "automatic" {
                                ensure!(p.saved_seq == seq, "Wrong saved revision");
                            }
                            p.save_project(cx);
                            Ok::<_, anyhow::Error>(())
                        })
                    })??;
                    wait!(p, !p.saving && p.saved_seq == p.edit_seq);
                    let settings = read_project(&project)?["settings"].clone();
                    match case.as_str() {
                        "tempo" | "automatic" => ensure!(settings["tempo"] == 1.25),
                        "transpose" => ensure!(settings["transpose"] == 4),
                        "carry" => ensure!(
                            settings["training"]["on"] == true
                                && settings["training"]["periodSec"] == 20
                        ),
                        "add" => ensure!(
                            settings["custom"]
                                .as_array()
                                .is_some_and(|lanes| lanes.len() == 2)
                        ),
                        "rename" => ensure!(settings["custom"][0]["label"] == "Late label"),
                        "rename-draft" => ensure!(settings["custom"][0]["label"] == "Draft through Add"
                            && settings["custom"].as_array().unwrap().len() == 2),
                        "remove" => ensure!(
                            settings["custom"]
                                .as_array()
                                .is_none_or(|lanes| lanes.is_empty())
                        ),
                        _ => unreachable!(),
                    }
                }
            }
            std::fs::write(root.join("result.json"), serde_json::to_vec(&raw)?)?;
            Ok(())
        }
        .await;
        match result {
            Ok(()) => {
                if !std::fs::read_to_string(root.join("case"))
                    .is_ok_and(|case| case.starts_with("export-quit") || case.starts_with("editor-tracks-quit")
                        || matches!(case.as_str(), "first-save-tracks-quit" | "first-save-editor-quit-hanging" | "export-working-quit-timeout"))
                {
                    let _ = cx.update(|cx| cx.quit());
                }
            }
            Err(error) => {
                eprintln!("During Save failed: {error:#}");
                let _ = view.update(cx, |p, _| {
                    p.backend.take();
                    p.microphone.take();
                });
                std::process::exit(1);
            }
        }
    })
    .detach();
}

async fn until(
    handle: AnyWindowHandle,
    view: &Entity<Player>,
    cx: &mut AsyncApp,
    label: &str,
    ready: impl Fn(&Player) -> bool,
) -> anyhow::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(12);
    loop {
        cx.background_executor()
            .timer(Duration::from_millis(20))
            .await;
        if handle.update(cx, |_, _, cx| ready(view.read(cx)))? {
            return Ok(());
        }
        ensure!(Instant::now() < deadline, "{label}");
    }
}

fn save_case_result(root: &Path, raw: &Value) -> anyhow::Result<()> {
    std::fs::write(root.join("result.json"), serde_json::to_vec(raw)?)?;
    Ok(())
}

async fn review_cases(
    handle: AnyWindowHandle,
    view: &Entity<Player>,
    root: &Path,
    case: &str,
    cx: &mut AsyncApp,
) -> anyhow::Result<()> {
    let project = root.join("library/Fixture");
    let other = root.join("library/Other");
    let working = case.starts_with("export-working") || case.starts_with("first-save-");
    let external = root.join("working");
    let opened = if working || case == "import-guard" {
        &external
    } else {
        &project
    };

    handle.update(cx, |_, window, cx| {
        ensure!(
            !window.is_visible() && !window.is_window_active(),
            "Test window activated"
        );
        view.update(cx, |p, cx| {
            if working {
                let target = if case.starts_with("first-save-tracks-") || case == "first-save-delete-rollback" {
                    None
                } else {
                    let (_, fingerprint) = project_store::read(&project, "project.json")?;
                    Some(source_jobs::Target {
                        dir: project.clone(),
                        fingerprint,
                        lyrics_fingerprint: lyrics_store::identity(&project)?,
                    })
                };
                p.open_source_output(
                    source_jobs::Output {
                        publication_hash: None,
                        path: external.clone(),
                        working: true,
                        target,
                    },
                    None,
                    cx,
                );
            } else {
                p.open_project(opened.clone(), cx);
            }
            Ok::<_, anyhow::Error>(())
        })
    })??;
    until(handle, view, cx, "Fixture did not open", |p| {
        !p.loading
            && p.source_working == working
            && p.project.as_ref().is_some_and(|s| &s.dir == opened)
    })
    .await?;
    if case.starts_with("export") {
        return export_case(handle, view, root, &project, &other, case, cx).await;
    }

    if case.starts_with("first-save-carry") {
        return first_save_carry(
            handle,
            view,
            root,
            &project,
            case.ends_with("-read-failed"),
            cx,
        )
        .await;
    }
    if case.starts_with("first-save-rate") {
        return first_save_rate_failed(
            handle, view, root, &project, &other, case.ends_with("-dispatch-failed"), cx,
        )
        .await;
    }
    if case.starts_with("first-save-tracks-") {
        return first_save_tracks(handle, view, root, case, cx).await;
    }
    if case == "first-save-editor-quit-hanging" {
        handle.update(cx, |_, _, cx| view.update(cx, |p, cx| {
            p.open_lyrics_editor_intent(cx);
            ensure!(p.lyrics_editor_open, "Could not open the editor for the exit fixture");
            // Reproduce the exit ownership boundary with a real source writer.
            p.lyrics_editor_open = false;
            p.save_project(cx);
            p.add_custom_tracks(vec![root.join("picked/Second harmony.wav")], cx);
            p.lyrics_editor_open = true;
            ensure!(p.source_saving && p.has_queued_track_edits(), "Save did not hold the queued Add");
            Ok::<_, anyhow::Error>(())
        }))??;
        until(handle, view, cx, "Working Save did not reach the held writer", |p| {
            p.source_saving && root.join("writer.ready").is_file()
        }).await?;
        save_case_result(root, &read_project(&external)?)?;
        handle.update(cx, |_, _, cx| view.update(cx, |p, cx| {
            p.metronome_flight.metronome_save_requested = true;
            p.request_desktop_exit(desktop_actions::DesktopExit::Quit, cx);
        }))?;
        return Ok(());
    }
    if case == "first-save-delete-rollback" {
        return first_save_delete_rollback(handle, view, root, cx).await;
    }

    let lease = project_publish::lock(opened)?;
    handle.update(cx, |_, _, cx| {
        view.update(cx, |p, cx| {
            p.set_lane_mix(0, 71, false, false, cx);
            p.save_project(cx);
            ensure!(p.saving, "Ordinary Save did not start");
            if case == "model-blocker" {
                need_lyrics_model(p, cx);
                p.add_custom_tracks(vec![root.join("picked/Second harmony.wav")], cx);
                ensure!(
                    !p.has_save_edits() && p.notice.is_some(),
                    "Add must be refused while the lyrics model prompt is open"
                );
                return Ok(());
            }
            p.add_custom_tracks(vec![root.join("picked/Second harmony.wav")], cx);
            ensure!(p.has_save_edits(), "Add was not held behind Save");
            match case {
                "model-after" => need_lyrics_model(p, cx),
                "helper-failure" => p
                    .backend
                    .as_ref()
                    .unwrap()
                    .fail_owned_audio(p.native_epoch)?,
                "rename-guard" | "import-guard" => {
                    // Step the callers at the receipt/replay boundary without allowing the
                    // poller to consume the held Add between the two UI actions.
                    let epoch = p.native_epoch;
                    p.saving = false;
                    if case == "rename-guard" {
                        p.rename_title("Unexpected rename".into(), cx);
                        ensure!(
                            p.native_epoch == epoch
                                && p.rename_pending.is_none()
                                && p.rename_error.read(cx).visible(),
                            "Rename displaced a queued track edit"
                        );
                    } else {
                        p.open_library_import(cx);
                        ensure!(
                            p.library_import_open,
                            "Could not open import for the external fixture"
                        );
                        p.start_library_import(project_import::Mode::Copy, cx);
                        ensure!(
                            p.native_epoch == epoch
                                && p.import_pending.is_none()
                                && p.notice
                                    .as_ref()
                                    .is_some_and(|notice| notice.contains("before adding it")),
                            "Import displaced a queued track edit or gave no refusal"
                        );
                        p.notice = None;
                    }
                    p.saving = true;
                }
                _ => unreachable!(),
            }
            Ok::<_, anyhow::Error>(())
        })
    })??;
    if case == "helper-failure" {
        until(
            handle,
            view,
            cx,
            "The owned audio helper did not fail",
            |p| p.tracks_audio_failed,
        )
        .await?;
    }
    drop(lease);
    if case == "model-blocker" {
        until(
            handle,
            view,
            cx,
            "Save did not settle behind the model prompt",
            |p| !p.saving,
        )
        .await?;
    } else if matches!(case, "rename-guard" | "import-guard") {
        until(
            handle,
            view,
            cx,
            "The held Add did not survive refused operations",
            |p| {
                !p.saving
                    && !p.has_save_edits()
                    && p.project.as_ref().unwrap().custom_tracks().len() == 2
            },
        )
        .await?;
    } else {
        until(
            handle,
            view,
            cx,
            "The blocked Add was not retired with a notice",
            |p| {
                !p.saving
                    && !p.has_save_edits()
                    && p.notice.as_ref().is_some_and(|notice| {
                        notice.contains(&i18n::t("app.tracks.queuedNotApplied"))
                    })
            },
        )
        .await?;
        handle.update(cx, |_, _, cx| {
            view.update(cx, |p, cx| {
                ensure!(
                    p.project.as_ref().unwrap().custom_tracks().len() == 1,
                    "The blocked Add was applied"
                );
                p.notice = None;
                p.open_project(other.clone(), cx);
                Ok::<_, anyhow::Error>(())
            })
        })??;
        until(
            handle,
            view,
            cx,
            "Navigation stayed blocked after the Add was retired",
            |p| !p.loading && p.project.as_ref().is_some_and(|s| s.dir == other),
        )
        .await?;
    }
    save_case_result(root, &read_project(opened)?)
}

fn need_lyrics_model(player: &mut Player, cx: &mut Context<Player>) {
    player.sidebar_resolved(
        Err(lyrics_align::Failure::NeedsModel(vec![
            lyrics_align::NeedModel {
                id: "aligner".into(),
                size_mb: 1,
                required_files: vec![],
                flavor: model_catalog::Flavor::host(),
            },
        ])),
        cx,
    );
}

async fn export_case(
    handle: AnyWindowHandle,
    view: &Entity<Player>,
    root: &Path,
    project: &Path,
    other: &Path,
    case: &str,
    cx: &mut AsyncApp,
) -> anyhow::Result<()> {
    let initial = read_project(project)?;
    handle.update(cx, |_, _, cx| {
        view.update(cx, |p, cx| {
            let custom = p.project.as_ref().unwrap().custom_tracks();
            p.open_stem_export(cx);
            p.stem_export_picker_paths
                .push_back(Some(root.join("export")));
            p.start_stem_export(
                stem_export::Mode::Stems,
                stem_export::Format::Wav,
                vec![custom[0].id.clone()],
                cx,
            );
        })
    })?;
    until(
        handle,
        view,
        cx,
        "Export did not reach its encoder gate",
        |p| p.stem_export_job.is_some() && root.join("encode.ready").exists(),
    )
    .await?;
    handle.update(cx, |_, _, cx| {
        view.update(cx, |p, cx| {
            p.set_lane_mix(0, 71, false, false, cx);
            p.save_project(cx);
            ensure!(
                !p.save_in_flight() && p.metronome_flight.metronome_save_requested,
                "Save did not wait for the export"
            );
            if case != "export-working-rename" {
                p.request_tempo(1.25, cx);
                if case != "export-quit-rate" {
                    p.request_transpose(4, cx);
                }
            }
            Ok::<_, anyhow::Error>(())
        })
    })??;
    if case == "export-quit-rate" {
        let gate = root.join("rate.gate");
        until(
            handle,
            view,
            cx,
            "The native tempo receipt was not held",
            |p| p.rate_busy() && gate.with_extension("ready").exists(),
        )
        .await?;
        save_case_result(root, &initial)?;
        handle.update(cx, |_, _, cx| {
            view.update(cx, |p, cx| {
                p.request_desktop_exit(desktop_actions::DesktopExit::Quit, cx);
                // Step the Save dispatch at the handoff from the export's queue to
                // the pending rate command, with the native receipt still held.
                p.metronome_flight.metronome_save_requested = false;
                p.save_project(cx);
                ensure!(
                    p.transport_flight.native_rate_save_requested,
                    "The pending rate did not acquire the queued Save"
                );
                // A previous attempt at this handoff could also leave this notice.
                p.notice = Some(Notice::error(
                    "Queued Save failed: The Save could not be started.",
                ));
                Ok::<_, anyhow::Error>(())
            })
        })??;
        cx.background_executor()
            .timer(Duration::from_millis(100))
            .await;
        std::fs::remove_file(gate)?;
        return Ok(());
    }
    if case != "export-working-rename" {
        until(
            handle,
            view,
            cx,
            "Native tempo and transpose did not apply while the export was held",
            |p| {
                p.stem_export_job.is_some()
                    && !p.rate_busy()
                    && p.tempo == 1.25
                    && p.transpose == 4
                    && p.last_playback_status
                        .as_ref()
                        .is_some_and(|status| status.rate == 1.25 && status.transpose == 4)
            },
        )
        .await?;
        handle.update(cx, |_, _, cx| {
            view.update(cx, |p, cx| {
                let mut desired = p.carry.clone();
                desired.enabled = true;
                desired.config.period_sec = 20;
                p.change_carry(desired, cx);
            })
        })?;
        until(
            handle,
            view,
            cx,
            "Carry did not apply while the export was held",
            |p| p.stem_export_job.is_some() && p.carry.enabled && p.carry.config.period_sec == 20,
        )
        .await?;
    }
    handle.update(cx, |_, window, cx| {
        view.update(cx, |p, cx| {
            p.set_lane_mix(0, 42, false, false, cx);
            let slot = p.project.as_ref().unwrap().custom_tracks()[0].slot;
            if case == "export" {
                p.add_custom_tracks(vec![root.join("picked/Second harmony.wav")], cx);
                ensure!(
                    !p.has_save_edits() && p.notice.is_some(),
                    "Add was not explicitly refused during the export wait"
                );
                p.notice = None;
                p.remove_custom_track(slot, cx);
                ensure!(
                    !p.has_save_edits() && p.notice.is_some(),
                    "Remove was not explicitly refused during the export wait"
                );
                p.notice = None;
            }
            if case == "export-working-rename" {
                p.begin_track_name(slot, window, cx);
                ensure!(
                    p.track_rename.is_some(),
                    "Track rename was refused during the export wait"
                );
                p.track_name_input
                    .update(cx, |input, cx| input.replace_all("Late label", window, cx));
                p.commit_track_name(cx);
                ensure!(
                    p.lane_label(slot).as_ref() == "Late label",
                    "Track rename did not apply during the export wait"
                );
            }
            if case == "export-switch" {
                p.save_project(cx);
                p.open_project(other.to_owned(), cx);
                ensure!(
                    p.project.as_ref().unwrap().dir == project
                        && p.metronome_flight.metronome_save_requested,
                    "Navigation escaped the queued Save"
                );
            }
            Ok::<_, anyhow::Error>(())
        })
    })??;
    ensure!(
        initial == read_project(project)?,
        "The project changed before the export retired"
    );
    if case.starts_with("export-quit") || case == "export-working-quit-timeout" {
        save_case_result(root, &initial)?;
        if case == "export-quit-editor" {
            handle.update(cx, |_, _, cx| {
                view.update(cx, |p, cx| {
                    p.open_lyrics_editor_intent(cx);
                    ensure!(
                        p.lyrics_editor_open && p.lyrics_flight.lyrics_editor_pending.is_none(),
                        "The idle lyrics editor did not open before Quit"
                    );
                    Ok::<_, anyhow::Error>(())
                })
            })??;
        }
        handle.update(cx, |_, _, cx| {
            view.update(cx, |p, cx| {
                p.request_desktop_exit(desktop_actions::DesktopExit::Quit, cx)
            })
        })?;
        if case == "export-quit-slow-retirement" {
            cx.background_executor().timer(Duration::from_millis(3300)).await;
            handle.update(cx, |_, _, cx| {
                let p = view.read(cx);
                ensure!(p.exit_after_save.is_some() && p.stem_export_save_conflicts()
                    && p.has_queued_project_save() && !p.save_in_flight(),
                    "Quit abandoned its queued Save while the cancelled export still owned the inputs");
                Ok::<_, anyhow::Error>(())
            })??;
            std::fs::remove_file(root.join("encode.gate"))?;
        }
        // Python verifies the durable write after the actual process exit.
        return Ok(());
    }

    std::fs::remove_file(root.join("encode.gate"))?;
    if case == "export-switch" {
        until(
            handle,
            view,
            cx,
            "Navigation did not follow the queued Save",
            |p| !p.loading && p.project.as_ref().is_some_and(|s| s.dir == other) && p.tempo == 1.,
        )
        .await?;
    } else {
        until(
            handle,
            view,
            cx,
            "Queued export Save did not settle with its live revision",
            |p| {
                !p.save_in_flight()
                    && !p.source_working
                    && p.saved_seq == p.edit_seq
                    && p.project.as_ref().is_some_and(|s| s.dir == project)
            },
        )
        .await?;
    }
    let raw = read_project(project)?;
    let settings = &raw["settings"];
    ensure!(
        settings["tracks"]["vocals"]["volume"] == 0.42
            && settings["custom"]
                .as_array()
                .is_some_and(|tracks| tracks.len() == 1),
        "Queued Save did not write the live mix"
    );
    if case != "export-working-rename" {
        ensure!(
            settings["tempo"] == 1.25
                && settings["transpose"] == 4
                && settings["training"]["periodSec"] == 20
                && settings["training"]["on"] == true,
            "Queued Save did not write the live timing and Carry edits"
        );
    }
    if case == "export-working-rename" {
        ensure!(
            settings["custom"][0]["label"] == "Late label",
            "The published track label is stale"
        );
        handle.update(cx, |_, window, cx| {
            ui_training_run::draw(window, cx);
            let p = view.read(cx);
            let slot = p.project.as_ref().unwrap().custom_tracks()[0].slot;
            ensure!(
                p.lane_label(slot).as_ref() == "Late label",
                "The published label did not survive on screen"
            );
            Ok::<_, anyhow::Error>(())
        })??;
    }
    save_case_result(root, &raw)
}

async fn first_save_rate_failed(
    handle: AnyWindowHandle,
    view: &Entity<Player>,
    root: &Path,
    project: &Path,
    other: &Path,
    fail_dispatch: bool,
    cx: &mut AsyncApp,
) -> anyhow::Result<()> {
    let writer = root.join("writer.gate");
    let reader = root.join("reader.gate");
    let rate = root.join("rate.gate");
    let rate_ready = rate.with_extension("ready");
    let save_key = if cfg!(target_os = "macos") { "cmd-s" } else { "ctrl-s" };
    handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.save_project(cx)))?;
    until(handle, view, cx, "First Save did not reach its writer gate", |p| {
        p.source_saving && writer.with_extension("ready").exists()
    }).await?;
    handle.update(cx, |_, window, cx| {
        view.update(cx, |p, cx| p.request_tempo(1.25, cx));
        ui_training_run::draw(window, cx);
        window.dispatch_keystroke(Keystroke::parse(save_key).unwrap(), cx);
        ensure!(view.read(cx).transport_flight.native_rate_save_requested,
            "The Save shortcut did not queue behind the rate receipt");
        Ok::<_, anyhow::Error>(())
    })??;
    until(handle, view, cx, "Native tempo receipt was not held", |p| {
        p.rate_busy() && rate_ready.exists()
    }).await?;

    if fail_dispatch {
        std::fs::remove_file(&rate)?;
        until(handle, view, cx, "The queued Save did not reach the metronome slot", |p| {
            p.tempo == 1.25 && p.metronome_flight.metronome_save_requested
        }).await?;
        std::fs::remove_file(&writer)?;
    } else {
        handle.update(cx, |_, _, cx| view.update(cx, |p, _| {
            p.source_publication_fault = Some(root.join("publication-fault.json"));
        }))?;
        std::fs::remove_file(&writer)?;
        until(handle, view, cx, "Writer did not finish behind the held rate", |p| {
            p.source_saving && p.rate_busy()
                && p.source_service.as_ref().is_some_and(|service| !service.snapshot().busy)
        }).await?;
        std::fs::remove_file(&rate_ready)?;
        std::fs::remove_file(&rate)?;
        until(handle, view, cx, "Published read did not hold the queued Save", |p| {
            reader.with_extension("ready").exists() && p.transport_flight.native_rate_save_requested
                && !p.rate_busy() && p.tempo == 1.25
        }).await?;
        std::fs::write(&rate, b"hold transpose receipt")?;
        handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.request_transpose(4, cx)))?;
        until(handle, view, cx, "Native transpose receipt was not held", |p| {
            p.rate_busy() && rate_ready.exists()
        }).await?;
        handle.update(cx, |_, _, cx| view.update(cx, |p, cx| {
            p.open_project(other.to_path_buf(), cx);
            ensure!(p.transport_flight.native_rate_navigation.is_some(),
                "Open did not queue behind the rate receipt");
            Ok::<_, anyhow::Error>(())
        }))??;
        std::fs::remove_file(&reader)?;
    }

    let primary_error = if fail_dispatch {
        "Native publication dispatch refused by test"
    } else {
        "publication could not be adopted"
    };
    until(handle, view, cx, "Publication failure did not surface", |p| {
        p.tracks_audio_failed && p.source_publication.is_some()
            && p.notice.as_ref().is_some_and(|notice| notice.contains(primary_error))
    }).await?;
    let (retired, header_dirty, manual_refused) = handle.update(cx, |_, window, cx| {
        ui_training_run::draw(window, cx);
        let p = view.read(cx);
        ensure!(fail_dispatch || (p.rate_busy() && rate.exists()),
            "The read failed after the held rate receipt was released");
        let line = i18n::t("carryLine.queuedSaveDidNotRun");
        let retired = !p.has_queued_project_save() && !p.metronome_flight.metronome_save_waiting
            && p.notice.as_ref().is_some_and(|notice| notice.to_string().matches(&line).count() == 1);
        let header_dirty = p.edit_seq > p.saved_seq && p.header.read(cx).shows_unsaved_dot();
        window.dispatch_keystroke(Keystroke::parse("escape").unwrap(), cx);
        ensure!(view.read(cx).notice.is_none(), "Escape did not dismiss the publication failure");
        let mut manual_refused = true;
        if fail_dispatch {
            ui_training_run::draw(window, cx);
            window.dispatch_keystroke(Keystroke::parse(save_key).unwrap(), cx);
            let p = view.read(cx);
            manual_refused = p.source_job.is_none() && !p.has_queued_project_save()
                && p.notice.as_ref().is_some_and(|notice| notice.contains("Retry the output route in Settings"));
            ui_training_run::draw(window, cx);
            window.dispatch_keystroke(Keystroke::parse("escape").unwrap(), cx);
            view.update(cx, |p, cx| p.open_project(other.to_path_buf(), cx));
        }
        Ok::<_, anyhow::Error>((retired, header_dirty, manual_refused))
    })??;
    if !fail_dispatch {
        std::fs::remove_file(&rate)?;
    }
    until(handle, view, cx, "Queued Save or rate navigation blocked opening another song", |p| {
        !p.loading && p.project.as_ref().is_some_and(|s| s.dir == other)
            && p.source_publication.is_none() && !p.has_queued_project_save()
    }).await?;
    ensure!(retired, "Queued Save was not retired with one notice line");
    ensure!(header_dirty, "The failed queued Save did not leave the header showing unsaved edits");
    ensure!(manual_refused, "A new Save after failed dispatch did not explain how to retry");
    let metadata = project.join(if fail_dispatch { "project.json" } else { "project.json.ui-test-held" });
    let first: Value = serde_json::from_slice(&std::fs::read(metadata)?)?;
    let settings = &first["settings"];
    ensure!(settings["tempo"].as_f64() == Some(1.0) && settings["transpose"].as_i64() == Some(0),
        "The first writer stored tempo {} and transpose {} instead of the original values",
        settings["tempo"], settings["transpose"]);
    save_case_result(root, &first)
}

async fn first_save_carry(
    handle: AnyWindowHandle,
    view: &Entity<Player>,
    root: &Path,
    project: &Path,
    fail_read: bool,
    cx: &mut AsyncApp,
) -> anyhow::Result<()> {
    let writer = root.join("writer.gate");
    let reader = root.join("reader.gate");
    handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.save_project(cx)))?;
    until(
        handle,
        view,
        cx,
        "First Save did not reach its writer gate",
        |p| p.source_saving && writer.with_extension("ready").exists(),
    )
    .await?;
    let popover_opened = handle.update(cx, |_, _, cx| {
        view.update(cx, |p, cx| {
            p.toggle_carry_popover(cx);
            let mut desired = p.carry.clone();
            desired.enabled = true;
            desired.config.period_sec = 15;
            p.change_carry(desired, cx);
            if fail_read {
                p.source_publication_fault = Some(root.join("publication-fault.json"));
            }
            p.carry_open
        })
    })?;
    std::fs::remove_file(&writer)?;
    until(
        handle,
        view,
        cx,
        "First Save did not reach its publication reader gate",
        |p| p.source_publication.is_some() && reader.with_extension("ready").exists(),
    )
    .await?;
    if fail_read {
        return first_save_carry_failed_read(handle, view, root, project, &reader, cx).await;
    }
    handle.update(cx, |_, _, cx| {
        view.update(cx, |p, cx| {
            let mut desired = p.carry.clone();
            desired.enabled = true;
            desired.config.period_sec = 20;
            p.change_carry(desired, cx);
        })
    })?;
    let first = read_project(project)?;
    ensure!(
        first["settings"]["training"]["on"].is_null()
            && first["settings"]["training"]["periodSec"] == 10,
        "Carry entered the already-running first Save"
    );
    std::fs::remove_file(&reader)?;
    until(
        handle,
        view,
        cx,
        "Carry was not applied as an unsaved edit after publication",
        |p| {
            !p.source_working
                && p.source_publication.is_none()
                && p.audio_recovery.is_none()
                && p.carry.enabled
                && p.carry.config.period_sec == 20
                && p.carry_flight.carry.is_none()
                && p.edit_seq > p.saved_seq
        },
    )
    .await?;
    ensure!(
        popover_opened,
        "Carry popover did not open during the first Save"
    );
    ensure!(
        read_project(project)? == first,
        "Applying Carry rewrote the first Save"
    );
    handle.update(cx, |_, window, cx| {
        ui_training_run::draw(window, cx);
        ensure!(
            view.read(cx).header.read(cx).shows_unsaved_dot(),
            "The accepted Carry edit did not show the unsaved dot"
        );
        Ok::<_, anyhow::Error>(())
    })??;
    handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.save_project(cx)))?;
    until(handle, view, cx, "The next Save did not settle", |p| {
        !p.saving && p.edit_seq == p.saved_seq
    })
    .await?;
    let second = read_project(project)?;
    ensure!(
        second["settings"]["training"]["on"] == true
            && second["settings"]["training"]["periodSec"] == 20,
        "The next Save did not persist Carry"
    );
    save_case_result(root, &second)
}

async fn first_save_carry_failed_read(
    handle: AnyWindowHandle,
    view: &Entity<Player>,
    root: &Path,
    project: &Path,
    reader: &Path,
    cx: &mut AsyncApp,
) -> anyhow::Result<()> {
    ensure!(
        root.join("publication-fault.json").is_file(),
        "Publication metadata was not quarantined"
    );
    let held = project.join("project.json.ui-test-held");
    let first: Value = serde_json::from_slice(&std::fs::read(held)?)?;
    ensure!(
        first["settings"]["training"]["on"].is_null(),
        "The in-flight writer persisted the held Carry edit"
    );
    std::fs::remove_file(reader)?;
    until(
        handle,
        view,
        cx,
        "The publication reader did not report the fault",
        |p| {
            p.source_publication.is_some()
                && p.tracks_audio_failed
                && p.notice
                    .as_ref()
                    .is_some_and(|notice| notice.contains("publication could not be adopted"))
        },
    )
    .await?;
    let refusal = i18n::tv(
        "app.native.trainingNotApplied",
        &[("error", i18n::t("player.failure.providerFailure"))],
    );
    let other = root.join("library/Other");
    handle.update(cx, |_, window, cx| {
        let p = view.read(cx);
        ensure!(
            !p.has_save_edits()
                && !p.carry.enabled
                && p.notice
                    .as_ref()
                    .is_some_and(|notice| notice.contains(&refusal)),
            "Failed publication left the held Carry edit queued without a retirement notice"
        );
        view.update(cx, |p, cx| {
            let mut desired = p.carry.clone();
            desired.enabled = true;
            desired.config.period_sec = 20;
            p.change_carry(desired, cx);
            ensure!(
                !p.has_save_edits() && p.carry_flight.carry.is_none(),
                "The failed publication accepted another Carry edit"
            );
            Ok::<_, anyhow::Error>(())
        })?;
        ui_training_run::draw(window, cx);
        window.dispatch_keystroke(Keystroke::parse("escape").unwrap(), cx);
        view.update(cx, |p, cx| {
            ensure!(
                p.notice.is_none(),
                "Escape did not dismiss the publication failure notice"
            );
            p.open_project(other.clone(), cx);
            Ok::<_, anyhow::Error>(())
        })
    })??;
    until(
        handle,
        view,
        cx,
        "The publication fault blocked navigation",
        |p| {
            !p.loading
                && !p.has_save_edits()
                && !p.carry.enabled
                && p.source_publication.is_none()
                && p.project.as_ref().is_some_and(|song| song.dir == other)
        },
    )
    .await?;
    save_case_result(root, &read_project(&other)?)
}

async fn queue_first_save_tracks(
    handle: AnyWindowHandle,
    view: &Entity<Player>,
    cx: &mut AsyncApp,
    case: &str,
) -> anyhow::Result<()> {
    let lanes = handle.update(cx, |_, _, cx| {
        view.read(cx).project.as_ref().unwrap().custom_tracks()
    })?;
    let keep = lanes
        .iter()
        .find(|lane| lane.id == "custom-harmony")
        .unwrap()
        .slot;
    let remove = lanes
        .iter()
        .find(|lane| lane.id == "custom-spare")
        .unwrap()
        .slot;
    for label in ["Intermediate harmony", "Final harmony"] {
        handle.update(cx, |_, window, cx| {
            ui_custom_tracks::press(view, window, cx, &format!("edit-{keep}"))?;
            ensure!(
                view.read(cx).track_rename.is_some(),
                "{case}: rename control did not open during first Save"
            );
            ui_training_run::draw(window, cx);
            let input = view.read(cx).track_name_input.clone();
            input.update(cx, |input, cx| input.replace_all(label, window, cx));
            window.dispatch_keystroke(Keystroke::parse("enter").unwrap(), cx);
            Ok::<_, anyhow::Error>(())
        })??;
        until(
            handle,
            view,
            cx,
            &format!("{case}: queued rename was not visible after Enter"),
            |p| p.track_rename.is_none() && p.lane_label(keep).as_str() == label,
        )
        .await?;
    }
    handle.update(cx, |_, window, cx| {
        ui_custom_tracks::press(view, window, cx, &format!("remove-{remove}"))?;
        ui_custom_tracks::press(view, window, cx, "add")?;
        let p = view.read(cx);
        ensure!(
            p.save_edits.tracks.len() == 4 && p.tracks_flight.tracks_pending.is_none(),
            "{case}: track edits did not queue behind first Save"
        );
        ensure!(
            p.project.as_ref().unwrap().custom_tracks() == lanes,
            "{case}: queued edits mutated the working project before adoption"
        );
        Ok(())
    })?
}

async fn first_save_delete_rollback(
    handle: AnyWindowHandle,
    view: &Entity<Player>,
    root: &Path,
    cx: &mut AsyncApp,
) -> anyhow::Result<()> {
    let working = root.join("working");
    let library = root.join("library");
    handle.update(cx, |_, _, cx| view.update(cx, |p, cx| {
        p.source_publication_fault = Some(root.join("publication-fault.json"));
        p.save_project(cx);
    }))?;
    std::fs::remove_file(root.join("writer.gate"))?;
    std::fs::remove_file(root.join("reader.gate"))?;
    until(handle, view, cx, "First Save did not fail its publication read", |p| {
        p.source_publication_failure().is_some()
    }).await?;
    let receipt: Value = serde_json::from_slice(&std::fs::read(root.join("publication-fault.json"))?)?;
    let published = PathBuf::from(receipt["publishedDir"].as_str()
        .ok_or_else(|| anyhow::anyhow!("Missing published directory in the writer receipt"))?);
    std::fs::rename(published.join("project.json.ui-test-held"), published.join("project.json"))?;
    handle.update(cx, |_, _, cx| view.update(cx, |p, cx| {
        p.screen = Screen::Library;
        p.notice = None;
        p.begin_project_delete(published.clone(), cx);
    }))?;
    until(handle, view, cx, "Published project could not be inspected for deletion", |p| {
        p.delete_target.as_ref().is_some_and(|target| target.dir == published)
    }).await?;
    // The genuine Delete worker must refuse a tree that changed after inspection.
    std::fs::write(published.join("changed-after-review.txt"), b"keep this project")?;
    handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.confirm_project_delete(cx)))?;
    until(handle, view, cx, "Failed Delete did not restore the working document", |p| {
        !p.loading && p.delete_flight.delete.is_none() && p.source_working
            && p.project.as_ref().is_some_and(|song| song.dir == working)
    }).await?;
    handle.update(cx, |_, _, cx| view.update(cx, |p, cx| {
        p.set_lane_mix(0, 71, false, false, cx);
        p.save_project(cx);
    }))?;
    until(handle, view, cx, "Retry Save did not settle", |p| {
        !p.save_in_flight() && !p.source_working
    }).await?;
    let raw = read_project(&published)?;
    ensure!(raw["settings"]["tracks"]["vocals"]["volume"] == 0.71
        && std::fs::read(published.join("changed-after-review.txt"))? == b"keep this project"
        && std::fs::read_dir(library)?.filter_map(Result::ok).filter(|entry| entry.path().is_dir()).count() == 3,
        "Retry Save made a second folder instead of updating the published target");
    save_case_result(root, &raw)
}

async fn first_save_tracks(
    handle: AnyWindowHandle,
    view: &Entity<Player>,
    root: &Path,
    case: &str,
    cx: &mut AsyncApp,
) -> anyhow::Result<()> {
    let working = root.join("working");
    let library = root.join("library");
    let project = library.join("New song");
    let other = library.join("Other");
    let writer = root.join("writer.gate");
    let reader = root.join("reader.gate");
    let initial = read_project(&working)?;
    let fail_write = case.ends_with("-write-failed");
    let fail_read = case.ends_with("-read-failed");
    let cancelled = case.ends_with("-cancelled");
    let quit = case.ends_with("-quit");
    let during_read = case.ends_with("-read") || fail_read || quit;

    handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.save_project(cx)))?;
    until(
        handle,
        view,
        cx,
        "First Save did not reach its writer gate",
        |p| p.source_saving && writer.with_extension("ready").exists(),
    )
    .await?;
    if !during_read {
        queue_first_save_tracks(handle, view, cx, case).await?;
    }
    if fail_read {
        handle.update(cx, |_, _, cx| {
            view.update(cx, |p, _| {
                p.source_publication_fault = Some(root.join("publication-fault.json"));
            })
        })?;
    }
    let retired_library = root.join("library-held");
    if fail_write {
        std::fs::rename(&library, &retired_library)?;
        std::fs::write(&library, b"First Save cannot make a directory here")?;
    }
    if cancelled {
        handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.cancel_source(cx)))?;
    }
    std::fs::remove_file(&writer)?;

    if fail_write || cancelled {
        until(
            handle,
            view,
            cx,
            "Track edits did not drain into the retained working copy",
            |p| {
                !p.source_saving
                    && p.source_publication.is_none()
                    && p.source_working
                    && !p.source_writer_busy()
                    && !p.has_save_edits()
                    && p.tracks_flight.tracks_pending.is_none()
                    && p.edit_seq > p.saved_seq
            },
        )
        .await?;
        ensure!(
            read_project(&working)? == initial,
            "Queued edits wrote to the working copy"
        );
        if fail_write {
            std::fs::remove_file(&library)?;
            std::fs::rename(&retired_library, &library)?;
        }
        ensure!(
            !project.exists(),
            "Failed or cancelled Save published a project"
        );
        handle.update(cx, |_, _, cx| {
            view.update(cx, |p, cx| {
                if fail_write {
                    ensure!(
                        p.notice
                            .as_ref()
                            .is_some_and(|notice| notice.contains("save")),
                        "Writer failure was not reported"
                    );
                }
                check_first_save_track_labels(p)?;
                p.notice = None;
                p.save_project(cx);
                Ok::<_, anyhow::Error>(())
            })
        })??;
    }

    until(
        handle,
        view,
        cx,
        "First Save did not reach its publication reader gate",
        |p| p.source_publication_reading() && reader.with_extension("ready").exists(),
    )
    .await?;
    let metadata = project.join(if fail_read {
        "project.json.ui-test-held"
    } else {
        "project.json"
    });
    let first: Value = serde_json::from_slice(&std::fs::read(&metadata)?)?;
    if !fail_write && !cancelled {
        let custom = first["settings"]["custom"].as_array().unwrap();
        ensure!(
            custom.len() == 2
                && custom.iter().any(|lane| lane["label"] == "Harmony")
                && custom.iter().any(|lane| lane["label"] == "Spare"),
            "Late edits entered the first Save"
        );
        ensure!(
            custom
                .iter()
                .all(|lane| project.join(lane["file"].as_str().unwrap()).is_file()),
            "The first Save lost a pre-existing custom audio file"
        );
    }
    if during_read {
        queue_first_save_tracks(handle, view, cx, case).await?;
    }
    if quit {
        save_case_result(root, &first)?;
        handle.update(cx, |_, _, cx| {
            view.update(cx, |p, cx| {
                p.request_desktop_exit(desktop_actions::DesktopExit::Quit, cx);
                ensure!(
                    p.exit_after_save.is_some(),
                    "Quit did not wait for the publication read"
                );
                Ok::<_, anyhow::Error>(())
            })
        })??;
        std::fs::remove_file(&reader)?;
        return Ok(());
    }
    if fail_read {
        handle.update(cx, |_, _, cx| {
            view.update(cx, |p, cx| {
                p.open_project(other.clone(), cx);
                ensure!(
                    p.metronome_flight.metronome_navigation.is_some(),
                    "Open did not defer behind the queued track edits"
                );
                Ok::<_, anyhow::Error>(())
            })
        })??;
        std::fs::remove_file(&reader)?;
        let refusal = i18n::t("app.tracks.queuedNotApplied");
        until(
            handle,
            view,
            cx,
            "Failed read did not retire tracks with a notice",
            |p| {
                p.source_publication_failure().is_some()
                    && !p.has_save_edits()
                    && p.notice
                        .as_ref()
                        .is_some_and(|notice| notice.to_string().matches(&refusal).count() == 1)
            },
        )
        .await?;
        handle.update(cx, |_, window, cx| {
            ui_training_run::draw(window, cx);
            window.dispatch_keystroke(Keystroke::parse("escape").unwrap(), cx);
        })?;
        until(
            handle,
            view,
            cx,
            "Failed publication blocked deferred Open",
            |p| {
                !p.loading
                    && p.source_publication.is_none()
                    && !p.has_save_edits()
                    && p.project.as_ref().is_some_and(|song| song.dir == other)
            },
        )
        .await?;
        std::fs::rename(metadata, project.join("project.json"))?;
    } else {
        if !fail_write && !cancelled {
            let relative = "picked/Working harmony.wav";
            ensure!(
                project.join(relative).is_file() && read_project(&working)? == initial,
                "First Save did not copy the queued Add source or changed the working metadata"
            );
            // Simulate retirement before replay. Only a remapped Add can succeed.
            std::fs::remove_file(working.join(relative))?;
        }
        std::fs::remove_file(&reader)?;
        until(
            handle,
            view,
            cx,
            "Publication or track edits did not settle",
            |p| {
                !p.source_working
                    && p.source_publication.is_none()
                    && p.audio_recovery.is_none()
                    && !p.has_save_edits()
                    && p.tracks_flight.tracks_pending.is_none()
            },
        )
        .await?;
        handle.update(cx, |_, window, cx| {
            ui_training_run::draw(window, cx);
            view.update(cx, |p, cx| {
                check_first_save_track_labels(p)?;
                if !fail_write && !cancelled {
                    ensure!(
                        p.edit_seq > p.saved_seq && p.header.read(cx).shows_unsaved_dot(),
                        "Replayed edits did not show the unsaved dot"
                    );
                    let refusal = format!(
                        "Missing harmony.wav: {}",
                        i18n::t("main.error.couldNotReadFile")
                    );
                    ensure!(
                        p.notice
                            .as_ref()
                            .is_some_and(|notice| notice.contains(&refusal)),
                        "Missing remapped audio was not refused with the existing notice"
                    );
                    ensure!(
                        read_project(&project)? == first,
                        "Replaying track edits rewrote the first Save"
                    );
                    p.notice = None;
                    p.save_project(cx);
                }
                Ok::<_, anyhow::Error>(())
            })
        })??;
        until(
            handle,
            view,
            cx,
            "Save containing the track edits did not finish",
            |p| !p.saving && p.edit_seq == p.saved_seq,
        )
        .await?;
        handle.update(cx, |_, _, cx| {
            view.update(cx, |p, cx| p.open_project(other.clone(), cx))
        })?;
        until(
            handle,
            view,
            cx,
            "Open after saving track edits did not finish",
            |p| !p.loading && p.project.as_ref().is_some_and(|song| song.dir == other),
        )
        .await?;
    }

    let saved = read_project(&project)?;
    let audio_files = saved["settings"]["custom"]
        .as_array()
        .unwrap()
        .iter()
        .map(|lane| {
            let path = project.join(lane["file"].as_str().unwrap());
            let bytes = std::fs::read(&path)?;
            Ok((path, bytes))
        })
        .collect::<std::io::Result<Vec<_>>>()?;
    handle.update(cx, |_, _, cx| {
        view.update(cx, |p, cx| p.open_project(project.clone(), cx))
    })?;
    until(handle, view, cx, "Saved project did not reopen", |p| {
        !p.loading && p.project.as_ref().is_some_and(|song| song.dir == project)
    })
    .await?;
    handle.update(cx, |_, _, cx| {
        let p = view.read(cx);
        if fail_read {
            let lanes = p.project.as_ref().unwrap().custom_tracks();
            ensure!(
                lanes.len() == 2
                    && lanes
                        .iter()
                        .any(|lane| lane.label == "Harmony" && lane.file.is_file())
                    && lanes
                        .iter()
                        .any(|lane| lane.label == "Spare" && lane.file.is_file()),
                "Failed publication changed the reopened tracks"
            );
        } else {
            check_first_save_track_labels(p)?;
            ensure!(
                p.project
                    .as_ref()
                    .unwrap()
                    .custom_tracks()
                    .iter()
                    .all(|lane| lane.file.starts_with(&project) && lane.file.is_file()),
                "Reopen did not load the saved audio files"
            );
        }
        Ok::<_, anyhow::Error>(())
    })??;
    ensure!(
        read_project(&project)? == saved,
        "Reopening changed the saved metadata"
    );
    for (path, bytes) in audio_files {
        ensure!(
            std::fs::read(path)? == bytes,
            "Reopening changed a saved custom audio file"
        );
    }
    save_case_result(root, &saved)
}

fn check_first_save_track_labels(p: &Player) -> anyhow::Result<()> {
    let custom = p.project.as_ref().unwrap().custom_tracks();
    let mut labels: Vec<_> = custom.iter().map(|lane| lane.label.as_str()).collect();
    labels.sort_unstable();
    ensure!(
        labels == ["Final harmony", "Second harmony", "Working harmony"],
        "Queued rename, removal and Add did not apply in order: {labels:?}"
    );
    Ok(())
}
