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
                if std::fs::read_to_string(root.join("case")).as_deref().ok() != Some("export-quit")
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
    let working = case.starts_with("export-working");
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
                p.request_transpose(4, cx);
            }
            Ok::<_, anyhow::Error>(())
        })
    })??;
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
    if case == "export-quit" {
        save_case_result(root, &initial)?;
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
