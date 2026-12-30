//! Hidden Melody journey using real training controls and native PCM replay.
use super::{activate, capture, header_training, key, tab_to, *};
use crate::training_domain::{Kind, MelodyLevel, Task};
use crate::training_run::Phase;
use anyhow::Context as _;
use serde_json::{Value, json};

const CARD: &str = "training-exercise-7";
const LEVEL: &str = "training-melody-level";
const START: &str = "training-start";

#[cfg(target_os = "macos")]
fn activate_accessibility() {
    use std::ffi::{CStr, c_char, c_void};
    type Object = *mut c_void;
    #[link(name = "objc")]
    unsafe extern "C" {
        fn objc_getClass(name: *const c_char) -> Object;
        fn sel_registerName(name: *const c_char) -> Object;
        fn objc_msgSend();
    }

    // Query only this process's own hidden window. AppKit activates the
    // adapter as it does in the route audit, with no global accessibility or
    // window focus changes. Sending an object-valued message to nil is safe.
    unsafe {
        let object_message: unsafe extern "C" fn(Object, Object) -> Object =
            std::mem::transmute(objc_msgSend as *const ());
        let send = |receiver, selector: &CStr| {
            object_message(receiver, sel_registerName(selector.as_ptr()))
        };
        let app = send(
            objc_getClass(c"NSApplication".as_ptr()),
            c"sharedApplication",
        );
        let window = send(send(app, c"windows"), c"firstObject");
        let view = send(window, c"contentView");
        send(view, c"accessibilityChildren");
    }
}

#[cfg(not(target_os = "macos"))]
fn activate_accessibility() {}

fn tree(w: &Window) -> anyhow::Result<Value> {
    Ok(serde_json::from_str(
        &w.debug_a11y_tree_json()
            .ok_or_else(|| anyhow::anyhow!("Missing rendered accessibility tree"))?,
    )?)
}

fn named(tree: &Value, role: &str, label: &str) -> anyhow::Result<()> {
    anyhow::ensure!(
        tree["nodes"].as_object().is_some_and(|nodes| nodes
            .values()
            .any(|node| node["aria"]["role"] == role && node["aria"]["label"] == label)),
        "Missing rendered {role} named {label:?}"
    );
    Ok(())
}

fn bounds(screen: &training::TrainingScreen, id: &str) -> anyhow::Result<[f32; 4]> {
    let b = screen
        .bounds(id)
        .ok_or_else(|| anyhow::anyhow!("Missing rendered {id}"))?;
    Ok([
        b.left().into(),
        b.top().into(),
        b.size.width.into(),
        b.size.height.into(),
    ])
}

async fn wait_for(
    handle: AnyWindowHandle,
    view: &Entity<Player>,
    cx: &mut AsyncApp,
    description: &str,
    seconds: u64,
    mut predicate: impl FnMut(&Player, &Window, &App) -> anyhow::Result<bool>,
) -> anyhow::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(seconds);
    loop {
        if handle.update(cx, |_, w, app| -> anyhow::Result<bool> {
            ui_training_run::draw(w, app);
            let player = view.read(app);
            anyhow::ensure!(
                !w.is_visible() && !w.is_window_active() && player.notice.is_none(),
                "Melody test left the hidden route: {:?}",
                player.notice
            );
            if let Some(run) = &player.practice {
                anyhow::ensure!(run.error.is_none(), "Melody run error: {:?}", run.error);
            }
            predicate(player, w, app)
        })?? {
            return Ok(());
        }
        anyhow::ensure!(
            Instant::now() < deadline,
            "Timed out waiting for {description}"
        );
        cx.background_executor()
            .timer(Duration::from_millis(25))
            .await;
    }
}

fn save_grid(
    view: &Entity<Player>,
    w: &mut Window,
    app: &mut App,
    out: &std::path::Path,
    tag: &str,
) -> anyhow::Result<()> {
    ui_training_run::draw(w, app);
    let player = view.read(app);
    let screen = player.training.read(app);
    let run = screen.run.as_ref().unwrap();
    let grid = run.melody_grid.as_ref().unwrap();
    let aria = tree(w)?;
    std::fs::write(
        out.join(format!("{tag}.tree.json")),
        serde_json::to_vec_pretty(&aria)?,
    )?;
    let figure = bounds(screen, "training-melody-grid")?;
    named(
        &aria,
        "Figure",
        &crate::i18n::t("training.exercise.melody.label"),
    )?;
    named(&aria, "Label", &run.prompt.targets[run.target].note_name)?;
    let rows = grid
        .rows
        .iter()
        .map(|row| bounds(screen, &format!("training-melody-row-{}", row.midi)))
        .collect::<anyhow::Result<Vec<_>>>()?;
    let dots = grid
        .notes
        .iter()
        .enumerate()
        .map(|(i, _)| bounds(screen, &format!("training-melody-dot-{i}")))
        .collect::<anyhow::Result<Vec<_>>>()?;
    let row_labels = grid
        .rows
        .iter()
        .filter(|row| row.label.is_some())
        .map(|row| bounds(screen, &format!("training-melody-row-label-{}", row.midi)))
        .collect::<anyhow::Result<Vec<_>>>()?;
    let interval_labels = grid
        .notes
        .iter()
        .enumerate()
        .filter(|(_, note)| note.interval.is_some())
        .map(|(i, _)| bounds(screen, &format!("training-melody-interval-label-{i}")))
        .collect::<anyhow::Result<Vec<_>>>()?;
    let note_labels = grid
        .notes
        .iter()
        .enumerate()
        .map(|(i, _)| bounds(screen, &format!("training-melody-note-label-{i}")))
        .collect::<anyhow::Result<Vec<_>>>()?;
    let current = bounds(screen, "training-run-current-target")?;
    let guidance = bounds(screen, "training-run-guidance")?;
    let dock = bounds(screen, "training-run-dock")?;
    anyhow::ensure!(
        figure[1] + figure[3] <= current[1] + 1.,
        "Melody grid obscures the current note"
    );
    anyhow::ensure!(
        guidance[1] + guidance[3] <= dock[1] + 1.,
        "Melody pitch guidance overlaps its controls: {guidance:?}, {dock:?}"
    );
    let ring = if run.target_locked {
        None
    } else {
        Some(bounds(screen, "training-melody-current-ring")?)
    };
    let snapshot = json!({
        "figure":figure, "rows":rows, "dots":dots, "ring":ring, "currentNoteBounds":current,
        "rowLabels":row_labels, "intervalLabels":interval_labels, "noteLabels":note_labels,
        "active":run.target, "matchedCount":run.target + usize::from(run.target_locked),
        "targetMidi":run.prompt.targets.iter().map(|target| target.midi).collect::<Vec<_>>(),
        "intervals":grid.notes.iter().map(|note| note.interval).collect::<Vec<_>>(),
        "scale":w.scale_factor(), "viewport":[f32::from(w.viewport_size().width), f32::from(w.viewport_size().height)],
    });
    std::fs::write(
        out.join(format!("{tag}.grid.json")),
        serde_json::to_vec_pretty(&snapshot)?,
    )?;
    w.render_to_image()?.save(out.join(format!("{tag}.png")))?;
    Ok(())
}

fn start_through_overlapping_footer(view: &Entity<Player>, w: &mut Window, cx: &mut App) -> anyhow::Result<()> {
    let scroll = |dy, w: &mut Window, cx: &mut App| {
        w.dispatch_event(PlatformInput::Scroll(ScrollEvent {
            position: point(px(895.), px(480.)),
            delta: ScrollDelta::Pixels(point(px(0.), dy)),
            ..Default::default()
        }), cx);
        ui_training_run::draw(w, cx);
    };
    scroll(px(2500.), w, cx);
    let measure = |cx: &App, id| view.read(cx).training.read(cx).bounds(id)
        .with_context(|| format!("Missing control {id}"));
    let start = measure(cx, START)?;
    let slider = measure(cx, "training-volume")?;
    scroll(start.center().y - slider.center().y, w, cx);
    let slider = measure(cx, "training-volume")?;
    let position = point(start.center().x,
        (start.top().max(slider.top()) + start.bottom().min(slider.bottom())) / 2.);
    anyhow::ensure!(start.contains(&position) && slider.contains(&position),
        "The footer did not overlap the volume track: Start {start:?}, volume {slider:?}");
    let volume = |cx: &App| view.read(cx).training.read(cx).practice_settings().1;
    anyhow::ensure!(volume(cx) == 0.65, "Unexpected volume before pointer regression");
    w.dispatch_event(PlatformInput::MouseMove(MouseMoveEvent {
        position, pressed_button: None, modifiers: Modifiers::default(),
    }), cx);
    ui_training_run::draw(w, cx);
    w.dispatch_event(PlatformInput::MouseDown(MouseDownEvent {
        position, button: MouseButton::Left, click_count: 1, ..Default::default()
    }), cx);
    anyhow::ensure!(volume(cx) == 0.65 && view.read(cx).practice.is_none(),
        "Start mouse-down changed the covered volume slider or started the run");
    w.dispatch_event(PlatformInput::MouseUp(MouseUpEvent {
        position, button: MouseButton::Left, click_count: 1, ..Default::default()
    }), cx);
    anyhow::ensure!(volume(cx) == 0.65, "Start release changed volume");
    Ok(())
}

async fn journey(
    handle: AnyWindowHandle,
    view: &Entity<Player>,
    out: &std::path::Path,
    mode: &str,
    cx: &mut AsyncApp,
) -> anyhow::Result<()> {
    let blocked = mode == "blocked";
    let restore = mode == "restore";
    anyhow::ensure!(
        blocked || restore || mode == "practice",
        "Unknown Melody test mode"
    );
    std::fs::create_dir_all(out)?;
    ui_training_run::settle_whats_new(handle, view, cx).await?;
    handle.update(cx, |_, w, _| w.resize(size(px(1060.), px(640.))))?;
    wait_for(
        handle,
        view,
        cx,
        "startup, profile, and accessibility",
        15,
        |p, w, app| {
            if !w.is_a11y_active() {
                activate_accessibility();
            }
            Ok(w.viewport_size() == size(px(1060.), px(640.))
                && p.training_store_revision > 0
                && p.backend.is_some()
                && p.mic_prefs_valid
                && w.is_a11y_active()
                && p.training.read(app).audio_available_for_test())
        },
    )
    .await?;
    if restore {
        handle.update(cx, |_, _, app| -> anyhow::Result<()> {
            let p = view.read(app);
            let screen = p.training.read(app);
            let saved = screen.profile().0;
            anyhow::ensure!(
                screen.exercise == training::Exercise::Melody
                    && saved.exercise == Kind::Melody
                    && saved.melody_length == Some(7)
                    && saved.melody_level == Some(MelodyLevel::Wide)
                    && saved.task_mode == Task::Imitate,
                "Did not restore active Melody settings: {saved:?}"
            );
            let store = p.training_store.as_ref().unwrap().snapshot();
            anyhow::ensure!(
                store.receipts.len() == 1
                    && store.receipts[0].exercise == Kind::Melody
                    && store.aggregate.sessions == 1,
                "Melody history disappeared after reopening"
            );
            std::fs::write(
                out.join("restored.json"),
                serde_json::to_vec_pretty(&saved)?,
            )?;
            Ok(())
        })??;
    }
    handle.update(cx, |_, w, app| header_training(view, w, app))??;
    handle.update(cx, |_, w, app| -> anyhow::Result<()> {
        tab_to(view, w, app, CARD)?;
        let screen = view.read(app).training.read(app);
        let aria = tree(w)?;
        let label = crate::i18n::t("training.exercise.melody.label");
        let description = crate::i18n::t("training.melody.help");
        named(&aria, "Button", &format!("{label} — {description}"))?;
        let cue = bounds(screen, "training-melody-cue")?;
        std::fs::write(
            out.join("home.json"),
            serde_json::to_vec_pretty(&json!({
                "label":label,"description":description,"cueBounds":cue,"scale":w.scale_factor(),
            }))?,
        )?;
        std::fs::write(
            out.join("home.tree.json"),
            serde_json::to_vec_pretty(&aria)?,
        )?;
        capture(view, w, app, out, "home")?;
        key(w, app, "enter");
        Ok(())
    })??;
    handle.update(cx, |_, w, app| -> anyhow::Result<()> {
        tab_to(view, w, app, LEVEL)?;
        let aria = tree(w)?;
        std::fs::write(
            out.join("setup.tree.json"),
            serde_json::to_vec_pretty(&aria)?,
        )?;
        named(&aria, "ComboBox", &crate::i18n::t("training.melody.level"))?;
        named(&aria, "Group", &crate::i18n::t("training.melody.length"))?;
        let screen = view.read(app).training.read(app);
        let order = screen.keyboard_state(w, app)["focusOrder"]
            .as_array()
            .unwrap()
            .clone();
        for index in 0..3 {
            let task = format!("training-task-{index}");
            anyhow::ensure!(
                order.iter().any(|id| id == &task) == (!blocked && index == 0),
                "Incorrect Melody task availability for {task}"
            );
        }
        capture(view, w, app, out, "setup")
    })??;
    if restore {
        return Ok(());
    }

    handle.update(cx, |_, w, app| -> anyhow::Result<()> {
        activate(view, w, app, LEVEL, "space")?;
        key(w, app, "end");
        key(w, app, "enter");
        let read = |app: &App| view.read(app).training.read(app).config(String::new());
        anyhow::ensure!(
            read(app).melody_level == Some(MelodyLevel::Chromatic),
            "Keyboard level selection did not commit"
        );
        activate(view, w, app, "training-melody-length-7", "space")?;
        anyhow::ensure!(
            read(app).melody_length == Some(7),
            "Keyboard length 7 did not commit"
        );
        activate(view, w, app, "training-melody-length-3", "enter")?;
        activate(view, w, app, LEVEL, "enter")?;
        key(w, app, "home");
        key(w, app, "enter");
        let setup = read(app);
        anyhow::ensure!(
            setup.kind == Kind::Melody
                && setup.task == Task::Imitate
                && setup.melody_level == Some(MelodyLevel::FirstPhrases)
                && setup.melody_length == Some(3),
            "Wrong settings after Melody keyboard setup: {setup:?}"
        );
        if blocked {
            ui_training_run::button(view, w, app, START)?;
            key(w, app, "enter");
            key(w, app, "space");
            Ok(())
        } else {
            Ok(())
        }
    })??;
    if blocked {
        cx.background_executor()
            .timer(Duration::from_millis(300))
            .await;
        return handle.update(cx, |_, w, app| -> anyhow::Result<()> {
            let p = view.read(app);
            let order = p.training.read(app).keyboard_state(w, app);
            anyhow::ensure!(
                !order["focusOrder"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|id| id == START)
                    && p.practice.is_none()
                    && p.mic_intent.is_none()
                    && p.training_test.is_none(),
                "Microphone absence admitted a Melody start"
            );
            capture(view, w, app, out, "blocked")
        })?;
    }

    handle.update(cx, |_, w, _| w.resize(size(px(1280.), px(820.))))?;
    wait_for(handle, view, cx, "sticky setup viewport", 10, |_, w, _| {
        Ok(w.viewport_size() == size(px(1280.), px(820.)))
    }).await?;
    handle.update(cx, |_, w, app| start_through_overlapping_footer(view, w, app))??;
    handle.update(cx, |_, _, app| -> anyhow::Result<()> {
        anyhow::ensure!(view.read(app).practice.is_some(), "Start release did not start the run");
        Ok(())
    })??;
    handle.update(cx, |_, w, _| w.resize(size(px(1060.), px(640.))))?;

    let mut countdowns = Vec::new();
    wait_for(
        handle,
        view,
        cx,
        "Melody reference to finish",
        25,
        |p, _, app| {
            let screen = p.training.read(app);
            let Some(run) = &screen.run else {
                return Ok(false);
            };
            // Before the helper receipt the screen can only show a placeholder.
            if run.phase == Phase::Cue
                && p.training_last.as_ref().is_some_and(|cue| Some(cue.generation) == p.training_test)
            {
                let seconds = run.countdown.context("Scheduled Melody cue has no countdown")?;
                anyhow::ensure!(
                    seconds >= 1 && countdowns.last().is_none_or(|last| seconds <= *last),
                    "Melody cue countdown rose or reached zero: {countdowns:?} -> {seconds}"
                );
                if countdowns.last() != Some(&seconds) {
                    countdowns.push(seconds);
                }
            }
            if run.phase == Phase::Respond {
                anyhow::ensure!(
                    run.countdown.is_none() && countdowns.len() >= 2 && countdowns.last() == Some(&1),
                    "Melody countdown did not reach 1 and clear on Respond: {countdowns:?}"
                );
                Ok(true)
            } else {
                Ok(false)
            }
        },
    )
    .await?;
    handle.update(cx, |_, w, app| -> anyhow::Result<()> {
        let p = view.read(app);
        let run = p.practice.as_ref().unwrap();
        let cue = p.training_last.as_ref().unwrap();
        let midi = run
            .displayed_prompt()
            .targets
            .iter()
            .map(|target| target.midi)
            .collect::<Vec<_>>();
        let cue_midi = cue.notes.iter().map(|note| note.midi).collect::<Vec<_>>();
        anyhow::ensure!(
            cue_midi.len() == 9 && cue_midi[3..6] == midi && cue_midi[6..9] == midi,
            "Native cue did not play tonic context then play the chosen melody twice"
        );
        anyhow::ensure!(
            (cue.notes[0].end - 0.70).abs() < 0.001
                && (cue.notes[3].start - 0.88).abs() < 0.001
                && (cue.notes[6].start - 3.21).abs() < 0.001,
            "Native Melody timing changed: {:?}",
            cue.notes
        );
        anyhow::ensure!(
            p.mic_view.fixture && p.mic_view.owner == training_capture::TRAINING_OWNER,
            "Melody captured outside native replay"
        );
        save_grid(view, w, app, out, "respond")
    })??;
    let mut locked = vec![];
    wait_for(
        handle,
        view,
        cx,
        "three locks and summary",
        30,
        |p, _, _| {
            let run = p.practice.as_ref().unwrap();
            if run.phase == Phase::Completing && locked.last() != Some(&run.target) {
                locked.push(run.target);
            }
            Ok(run.phase == Phase::Summary || run.phase == Phase::Completing && run.target == 0)
        },
    )
    .await?;
    anyhow::ensure!(locked == [0], "Did not see first target lock: {locked:?}");
    handle.update(cx, |_, w, app| save_grid(view, w, app, out, "first-lock"))??;
    wait_for(
        handle,
        view,
        cx,
        "three locks and summary",
        30,
        |p, _, _| {
            let run = p.practice.as_ref().unwrap();
            if run.phase == Phase::Completing && locked.last() != Some(&run.target) {
                locked.push(run.target);
            }
            Ok(run.phase == Phase::Summary)
        },
    )
    .await?;
    anyhow::ensure!(
        locked == [0, 1, 2],
        "Targets did not lock in order: {locked:?}"
    );
    wait_for(handle, view, cx, "durable Melody result", 10, |p, _, _| {
        let stored = p.training_store.as_ref().unwrap().snapshot();
        anyhow::ensure!(
            stored.error().is_none(),
            "Melody receipt failed: {:?}",
            stored.error()
        );
        Ok(stored.pending == 0
            && stored.receipts.len() == 1
            && stored.receipts[0].exercise == Kind::Melody)
    })
    .await?;
    handle.update(cx, |_, w, app| -> anyhow::Result<()> {
        let p = view.read(app);
        let run = p.practice.as_ref().unwrap();
        let training_session::Response::Vocal(notes) = &run.session.results()[0].response else {
            anyhow::bail!("Melody completion has no vocal scores");
        };
        anyhow::ensure!(
            notes.len() == 3
                && notes
                    .iter()
                    .all(|note| note.classification == training_session::Classification::OnTarget),
            "Melody summary did not contain three on-target notes: {notes:?}"
        );
        anyhow::ensure!(
            run.snapshot().correct == 1,
            "Melody summary did not count the completed prompt"
        );
        let screen = p.training.read(app);
        let summary = screen.feedback_ui_state();
        std::fs::write(
            out.join("summary.json"),
            serde_json::to_vec_pretty(&summary)?,
        )?;
        capture(view, w, app, out, "summary")?;
        tab_to(view, w, app, "training-run-back")?;
        key(w, app, "enter");
        Ok(())
    })??;
    wait_for(
        handle,
        view,
        cx,
        "return to Training Home",
        10,
        |p, _, app| Ok(p.practice.is_none() && p.training.read(app).route == training::Route::Home),
    )
    .await?;
    handle.update(cx, |_, w, app| {
        activate(view, w, app, "training-progress", "enter")
    })??;
    wait_for(
        handle,
        view,
        cx,
        "Melody Progress screen",
        10,
        |p, _, app| Ok(p.training.read(app).route == training::Route::Progress),
    )
    .await?;
    handle.update(cx, |_, w, app| -> anyhow::Result<()> {
        ui_training_run::draw(w, app);
        w.dispatch_event(
            PlatformInput::Scroll(ScrollEvent {
                position: point(px(750.), px(450.)),
                delta: ScrollDelta::Pixels(point(px(0.), px(-2500.))),
                ..Default::default()
            }),
            app,
        );
        capture(view, w, app, out, "history")?;
        std::fs::write(
            out.join("history.tree.json"),
            serde_json::to_vec_pretty(&tree(w)?)?,
        )?;
        activate(view, w, app, "training-back", "enter")?;
        activate(view, w, app, CARD, "enter")?;
        activate(view, w, app, "training-melody-length-7", "space")?;
        activate(view, w, app, LEVEL, "enter")?;
        key(w, app, "end");
        key(w, app, "up");
        key(w, app, "enter");
        Ok(())
    })??;
    wait_for(
        handle,
        view,
        cx,
        "non-default Melody setup saved",
        10,
        |p, _, _| {
            let stored = p.training_store.as_ref().unwrap().snapshot();
            Ok(stored.preferences.exercise == Kind::Melody
                && stored.preferences.melody_length == Some(7)
                && stored.preferences.melody_level == Some(MelodyLevel::Wide))
        },
    )
    .await
}

pub(super) fn run(
    handle: AnyWindowHandle,
    view: Entity<Player>,
    out: PathBuf,
    mode: String,
    cx: &mut App,
) {
    cx.spawn(
        async move |cx| match journey(handle, &view, &out, &mode, cx).await {
            Ok(()) => {
                eprintln!("TRAINING_MELODY {mode} passed");
                let _ = cx.update(|app| app.quit());
            }
            Err(error) => {
                eprintln!("TRAINING_MELODY {mode} failed: {error:#}");
                std::process::exit(1);
            }
        },
    )
    .detach();
}
