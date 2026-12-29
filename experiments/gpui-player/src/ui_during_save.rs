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
                if case == "add" {
                    ui_custom_tracks::press(&view, window, cx, "add")?;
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
                "add" | "remove" => {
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
                            "add" => p.project.as_ref().unwrap().custom_tracks().len() == 2,
                            "remove" | "failure" =>
                                p.project.as_ref().unwrap().custom_tracks().is_empty(),
                            _ => true,
                        }
                );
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
                    .is_ok_and(|case| case.starts_with("export-quit"))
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
                let (_, fingerprint) = project_store::read(&project, "project.json")?;
                let target = source_jobs::Target {
                    dir: project.clone(),
                    fingerprint,
                    lyrics_fingerprint: lyrics_store::identity(&project)?,
                };
                p.open_source_output(
                    source_jobs::Output {
                        publication_hash: None,
                        path: external.clone(),
                        working: true,
                        target: Some(target),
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
    if case.starts_with("export-quit") {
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
