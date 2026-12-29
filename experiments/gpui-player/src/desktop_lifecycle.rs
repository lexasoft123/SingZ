//! Native window creation is shared by startup and macOS Dock reopen.
use super::*;
use desktop_actions::DesktopExit;
use desktop_window_state::{Bounds as SavedBounds, DisplaySnapshot, StateStore, WindowSnapshot};
use std::sync::atomic::{AtomicBool, Ordering};
use std::{cell::RefCell, future::Future, rc::Rc};

static FIRST_FRAME_DONE: AtomicBool = AtomicBool::new(false);
static STARTUP_CONSUMED: AtomicBool = AtomicBool::new(false);

pub(super) fn startup_args() -> std::vec::IntoIter<std::ffi::OsString> {
    if STARTUP_CONSUMED.swap(true, Ordering::Relaxed) {
        Vec::new().into_iter()
    } else {
        std::env::args_os().skip(1).collect::<Vec<_>>().into_iter()
    }
}

/// The view of the one live window, the services bound to each new view, and
/// the work that must run once for the whole process.
struct CurrentView<V: 'static> {
    view: Option<WeakEntity<V>>,
    /// The native window the view lives in. An upgradeable `WeakEntity` is not proof
    /// that the window is open: the Kit's open result keeps the view alive after the
    /// window has been removed. Only a registered window is.
    window: Option<AnyWindowHandle>,
    installed: Option<Rc<dyn Fn(&Entity<V>, &mut App)>>,
}
impl<V: 'static> Default for CurrentView<V> {
    fn default() -> Self {
        Self { view: None, window: None, installed: None }
    }
}
impl<V: 'static> Global for CurrentView<V> {}

/// Run `hook` for every view installed from now on, startup and reopen alike.
pub(super) fn on_view_installed<V: 'static>(
    cx: &mut App,
    hook: impl Fn(&Entity<V>, &mut App) + 'static,
) {
    cx.default_global::<CurrentView<V>>().installed = Some(Rc::new(hook));
}

/// Make `view` the live window's view and run the installed hook for it. Called
/// where the window is built, not when the open request resolves: the window
/// may already be closed by then, and its services must still be bound to it.
fn install_view<V: 'static>(view: &Entity<V>, window: &Window, cx: &mut App) {
    let current = cx.default_global::<CurrentView<V>>();
    current.view = Some(view.downgrade());
    current.window = Some(window.window_handle());
    if let Some(hook) = current.installed.clone() {
        let view = view.downgrade();
        cx.defer(move |cx| {
            // Not for a window closed (or a Quit latched) since it was built.
            if let Some(view) = view.upgrade().filter(|view| is_current_live(cx, view)) {
                hook(&view, cx);
            }
        });
    }
}

/// The live window's view, or `None` between the last Close and the next open,
/// including the interval in which the closed window's view is still referenced.
pub(super) fn current_view<V: 'static>(cx: &App) -> Option<Entity<V>> {
    let current = cx.try_global::<CurrentView<V>>()?;
    let window = current.window?;
    if cx.global::<WindowRequest>().quit || !cx.windows().contains(&window) {
        return None;
    }
    current.view.as_ref()?.upgrade()
}

/// Whether `view` is the current view of a registered window. Anything that
/// consumes one-shot state (a crash notice) must check this first.
pub(super) fn is_current_live<V: 'static>(cx: &App, view: &Entity<V>) -> bool {
    current_view::<V>(cx).is_some_and(|current| current.entity_id() == view.entity_id())
}

/// Call `tick` on `view` every `period` for as long as it lives. The task is
/// owned by the view, so it stops, without another wake-up, when the view is
/// released; `released` then runs once.
pub(super) fn poll_while_alive<V: 'static>(
    view: &Entity<V>,
    cx: &mut App,
    period: std::time::Duration,
    tick: impl Fn(&mut V, &mut Context<V>) + 'static,
    released: impl FnOnce() + 'static,
) {
    view.update(cx, |_, cx| {
        let task = cx.spawn(async move |this, cx| loop {
            cx.background_executor().timer(period).await;
            if this.update(cx, |view, cx| tick(view, cx)).is_err() {
                break;
            }
        });
        cx.on_release(move |_, _| {
            drop(task);
            released();
        })
        .detach();
    });
}

/// Run `hook` once per process, however many windows ask. The flag is set when
/// the hook runs, not when it is registered: a window closed before its first
/// frame leaves the hook for the next window.
pub(super) fn once_per_process(flag: &AtomicBool, hook: impl FnOnce()) {
    if !flag.swap(true, Ordering::AcqRel) {
        hook();
    }
}

/// Run `hook` when the application quits. Registered on the application, not on a
/// player: it must run after the last window has closed too.
pub(super) fn on_quit_run(cx: &mut App, mut hook: impl FnMut() + 'static) {
    cx.on_app_quit(move |_| {
        hook();
        std::future::ready(())
    })
    .detach();
}

/// Run `hook` on the window's next frame unless another window's frame already ran it,
/// or Quit has been latched: a window built before Quit is only closed a task later, and
/// its frame must not start migration or the updater meanwhile.
fn on_first_frame(window: &Window, done: &'static AtomicBool, hook: fn()) {
    window.on_next_frame(move |_, cx| {
        if cx.try_global::<WindowRequest>().is_some_and(|request| request.quit) {
            return;
        }
        once_per_process(done, hook)
    });
}

/// The one window request in flight, whether a reopen waits behind it, and whether
/// the application is quitting.
#[derive(Default)]
struct WindowRequest {
    /// Kept until the platform has answered, or the native task was dropped before it
    /// ran: a request admitted earlier could open a second window.
    pending: Option<Task<()>>,
    /// Drops the native task of the request in flight (see [`request`]).
    abort: Option<Box<dyn FnOnce()>>,
    /// Latched by Quit, never reset: no window may open once the application
    /// is quitting, and a window the platform already opened is closed again.
    quit: bool,
    /// A Dock reopen refused behind the request in flight; run when it finishes
    /// (it opens a window only if none remains).
    reopen: Option<Box<dyn FnOnce(&mut App)>>,
}
impl Global for WindowRequest {}

/// The native task of the request in flight and the waker of the task awaiting it.
struct Native<T> {
    task: Option<Task<anyhow::Result<T>>>,
    waker: Option<std::task::Waker>,
}

/// Start one asynchronous window request and report its outcome to `done`.
/// Returns `false`, doing nothing, while an earlier request is in flight or the
/// application is quitting. `done` does not run for a request cancelled by Quit.
///
/// Two boundaries: GPUI registers the window (and runs the build closure) when its
/// native task runs, and `done` runs a task later. In between the window exists and
/// may already be closed; per-window work belongs in the build closure, window-bound
/// work in `done` after a liveness check.
///
/// `open` should return GPUI's own native task (see [`open_native`]): [`cancel_open`]
/// drops it synchronously, and a native task dropped before it ran never runs, so no
/// window is built and no Player is constructed. A task nested inside another (the Kit
/// wrapper's) is dropped only when its waiter is cleaned up, after the native task may
/// already have run; the window it made is then closed again at completion.
fn request<T: Unpin + 'static>(
    cx: &mut App,
    open: impl FnOnce(&mut App) -> Task<anyhow::Result<T>> + 'static,
    done: impl FnOnce(anyhow::Result<T>, &mut App) + 'static,
) -> bool {
    let state = cx.global::<WindowRequest>();
    if state.quit || state.pending.is_some() {
        return false;
    }
    let before = cx.windows();
    let native = Rc::new(RefCell::new(Native { task: None, waker: None }));
    let task = cx.spawn({
        let native = native.clone();
        async move |cx| {
            // A request cancelled before it runs makes no platform request at all.
            let opening = cx.update(|cx| (!cx.global::<WindowRequest>().quit).then(|| open(cx)));
            let result = match opening {
                Some(opening) => {
                    native.borrow_mut().task = Some(opening);
                    std::future::poll_fn(|task_cx| {
                        let mut native = native.borrow_mut();
                        native.waker = Some(task_cx.waker().clone());
                        match native.task.as_mut() {
                            Some(task) => std::pin::Pin::new(task).poll(task_cx).map(Some),
                            None => std::task::Poll::Ready(None), // dropped by a cancel
                        }
                    })
                    .await
                }
                None => None,
            };
            cx.update(|cx| {
                // Clear the slot first: `done` may request again (retry after an error).
                cx.global_mut::<WindowRequest>().abort = None;
                if let Some(finished) = cx.global_mut::<WindowRequest>().pending.take() {
                    finished.detach();
                }
                if cx.global::<WindowRequest>().quit {
                    // Cancelled after the platform had already opened the window: close it.
                    cx.global_mut::<WindowRequest>().reopen = None;
                    for window in cx.windows() {
                        if !before.contains(&window) {
                            let _ = window.update(cx, |_, window, _| window.remove_window());
                        }
                    }
                    return;
                }
                if let Some(result) = result {
                    done(result, cx);
                }
                // A reopen that arrived while this request was finishing: `reopen_with`
                // runs again now and opens a window only if the one produced is gone.
                if let Some(reopen) = cx.global_mut::<WindowRequest>().reopen.take() {
                    reopen(cx);
                }
            });
        }
    });
    let state = cx.global_mut::<WindowRequest>();
    state.pending = Some(task);
    state.abort = Some(Box::new(move || {
        let mut native = native.borrow_mut();
        native.task = None;
        if let Some(waker) = native.waker.take() {
            waker.wake();
        }
    }));
    true
}

/// Latch the quit state and cancel the request in flight, if any: its native task is
/// dropped, so a window not yet built is never built, and a window already built is
/// closed when the request finishes. `done` is never called for it. Returns whether a
/// request was in flight.
pub(super) fn cancel_open(cx: &mut App) -> bool {
    let state = cx.global_mut::<WindowRequest>();
    state.quit = true;
    state.reopen = None;
    let abort = state.abort.take();
    let in_flight = state.pending.is_some();
    if let Some(abort) = abort {
        abort();
    }
    in_flight
}

/// Open a window the way `gpui_kit::open_window` does (a Base Root around the view),
/// but return GPUI's own task, which cancels by being dropped.
fn open_native<V: Render>(
    options: WindowOptions,
    cx: &mut App,
    build: impl FnOnce(&mut Window, &mut App) -> Entity<V> + 'static,
) -> Task<anyhow::Result<WindowHandle<gpui_kit::base::Root>>> {
    cx.open_window(options, move |window, cx| {
        let view = build(window, cx);
        cx.new(|cx| gpui_kit::base::Root::new(view, window, cx))
    })
}

actions!(desktop, [DesktopSettings, DesktopClose, DesktopQuit]);

fn desktop_key_bindings(target_os: &str) -> Vec<KeyBinding> {
    if target_os == "macos" {
        vec![
            KeyBinding::new("cmd-q", DesktopQuit, None),
            KeyBinding::new("cmd-w", DesktopClose, None),
            KeyBinding::new("cmd-,", DesktopSettings, None),
        ]
    } else {
        vec![KeyBinding::new("ctrl-,", DesktopSettings, None)]
    }
}

/// Whether key presses hide the mouse cursor until it moves. macOS apps do
/// that; on Windows and Linux the cursor stays, as in Electron.
pub(super) fn install_cursor_policy(cx: &mut App) {
    if cfg!(not(target_os = "macos")) {
        cx.set_cursor_hide_mode(CursorHideMode::Never);
    }
}

pub(super) fn install_actions(cx: &mut App) {
    cx.set_global(CurrentView::<Player>::default());
    cx.set_global(WindowRequest::default());
    cx.on_action(|_: &DesktopQuit, cx| {
        cx.defer(|cx| {
            if let Some(view) = current_view::<Player>(cx) {
                view.update(cx, |view, cx| view.request_desktop_exit(DesktopExit::Quit, cx));
            } else {
                DesktopExit::Quit.apply(cx);
            }
        });
    });
    // Quit from the Dock menu or the OS does not pass through `DesktopQuit`.
    cx.on_app_quit(|cx| {
        cancel_open(cx);
        std::future::ready(())
    })
    .detach();
    cx.on_action(|_: &DesktopSettings, cx| {
        if let Some(view) = current_view::<Player>(cx).map(|view| view.downgrade()) {
            // Global actions also run inside a window's input dispatch. Reenter
            // that window only after GPUI has returned it to the application.
            cx.defer(move |cx| {
                let _ = view.update_in(cx, |view, window, cx| {
                    view.open_desktop_settings(window, cx)
                });
            });
        }
    });
    cx.on_action(|_: &DesktopClose, cx| {
        if let Some(view) = current_view::<Player>(cx).map(|view| view.downgrade()) {
            cx.defer(move |cx| {
                let _ = view.update_in(cx, |view, window, cx| {
                    view.request_desktop_exit(DesktopExit::Close(window.window_handle()), cx);
                });
            });
        }
    });
    cx.bind_keys(desktop_key_bindings(std::env::consts::OS));
    install_menus(cx);
}

#[cfg(not(target_os = "macos"))]
pub(super) fn install_menus(_: &mut App) {}

/// The macOS application menu in the current UI language. The locale arrives
/// after startup, so the caller that applies a locale change must call this
/// again; `set_menus` replaces the whole bar.
#[cfg(target_os = "macos")]
pub(super) fn install_menus(cx: &mut App) {
    use crate::i18n::t;
    cx.set_menus([
        Menu::new("SingZ").items([
            MenuItem::action(t("main.menu.settings"), DesktopSettings),
            MenuItem::separator(),
            MenuItem::os_submenu("Services", SystemMenuType::Services),
            MenuItem::separator(),
            MenuItem::action(t("main.menu.quit"), DesktopQuit),
        ]),
        Menu::new(t("main.menu.window"))
            .items([MenuItem::action(t("main.menu.closeWindow"), DesktopClose)]),
    ]);
}

fn saved(bounds: Bounds<Pixels>) -> SavedBounds {
    SavedBounds {
        x: f32::from(bounds.origin.x) as f64,
        y: f32::from(bounds.origin.y) as f64,
        width: f32::from(bounds.size.width) as f64,
        height: f32::from(bounds.size.height) as f64,
    }
}

pub(super) fn observe(store: &mut StateStore, window: &Window, cx: &App) {
    // Fullscreen is temporary and must not replace the normal frame.
    if window.is_fullscreen() || matches!(window.window_bounds(), WindowBounds::Fullscreen(_)) {
        return;
    }
    store.observe(
        WindowSnapshot {
            normal: saved(window.window_bounds().get_bounds()),
            display_uuid: window
                .display(cx)
                .and_then(|d| d.uuid().ok())
                .map(|id| id.to_string()),
            maximized: window.is_maximized(),
        },
        Instant::now(),
    );
}

/// Open the player window and report the outcome to `done`; see [`request`].
pub(super) fn open_player_window(
    cx: &mut App,
    done: impl FnOnce(anyhow::Result<(AnyWindowHandle, Entity<Player>)>, &mut App) + 'static,
) -> bool {
    let built = Rc::new(RefCell::new(None));
    let sink = built.clone();
    request(cx, move |cx| player_window(cx, sink), move |opened, cx| {
        done(
            opened.map(|window| {
                let player = built.borrow_mut().take().expect("the build closure ran");
                (window.into(), player)
            }),
            cx,
        )
    })
}

/// The native window task. The player is delivered through `built` when the window is
/// built, and the task is GPUI's own so that a cancel drops it before it runs.
fn player_window(
    cx: &mut App,
    built: Rc<RefCell<Option<Entity<Player>>>>,
) -> Task<anyhow::Result<WindowHandle<gpui_kit::base::Root>>> {
    let background = std::env::var_os("SINGZ_GPUI_BACKGROUND").is_some();
    let mut store = StateStore::load(&audio_devices::directory());
    let primary = cx.primary_display().map(|d| d.id());
    let displays = cx.displays();
    let snapshots = displays
        .iter()
        .filter_map(|display| {
            Some(DisplaySnapshot {
                uuid: display.uuid().ok()?.to_string(),
                visible: saved(display.visible_bounds()),
                primary: Some(display.id()) == primary,
            })
        })
        .collect::<Vec<_>>();
    let resolved = store.resolve(&snapshots);
    let display_id = displays
        .iter()
        .find(|d| d.uuid().ok().map(|id| id.to_string()) == resolved.display_uuid)
        .map(|d| d.id());
    let normal = Bounds {
        origin: point(px(resolved.normal.x as f32), px(resolved.normal.y as f32)),
        size: size(
            px(resolved.normal.width as f32),
            px(resolved.normal.height as f32),
        ),
    };
    // Seed the normal frame before a maximized window can publish its frame.
    store.observe(
        WindowSnapshot {
            normal: resolved.normal,
            display_uuid: resolved.display_uuid,
            maximized: resolved.maximized,
        },
        Instant::now(),
    );
    open_native(
        WindowOptions {
            focus: !background,
            show: !background,
            display_id,
            window_min_size: Some(size(px(940.), px(600.))),
            window_bounds: Some(if resolved.maximized {
                WindowBounds::Maximized(normal)
            } else {
                WindowBounds::Windowed(normal)
            }),
            ..window_chrome::options()
        },
        cx,
        move |window, cx| {
            window.set_layout_precision(LayoutPrecision::CssPixels);
            let view = cx.new(|cx| {
                let mut player = Player::new(window, cx);
                player.desktop_window_state = Some(store);
                player
            });
            #[cfg(feature = "ui-tests")]
            super::ui_whats_new::establish_startup_route(&view, window, cx);
            let close_view = view.downgrade();
            window.on_window_should_close(cx, move |window, cx| {
                close_view
                    .update(cx, |player, cx| {
                        player.request_desktop_exit(DesktopExit::Close(window.window_handle()), cx);
                    })
                    .is_err()
            });
            // Installed where the window is built, not when the task resolves:
            // the Settings and Close commands, the updater and the crash notice
            // must find a window that exists even if it closes before then.
            install_view(&view, window, cx);
            *built.borrow_mut() = Some(view.clone());
            // Registered for every window, and run once: a window closed before its
            // first frame leaves the hooks for the next one.
            on_first_frame(window, &FIRST_FRAME_DONE, || {
                migrate::after_first_frame();
                updater_host::after_first_frame();
            });
            view
        },
    )
}

/// The application reopen callback uses this same path; no test-only factory.
pub(super) fn reopen(cx: &mut App) {
    reopen_with(cx, |cx| player_window(cx, Rc::default()));
}

/// Open a window through `open` when the application has none and none is
/// already opening. Returns whether a request was started; a reopen refused
/// behind the request in flight is kept and honoured if no window remains.
fn reopen_with<T: Unpin + 'static>(
    cx: &mut App,
    open: impl FnOnce(&mut App) -> Task<anyhow::Result<T>> + 'static,
) -> bool {
    let state = cx.global::<WindowRequest>();
    if state.quit || !cx.windows().is_empty() {
        return false;
    }
    if state.pending.is_some() {
        // The request in flight may yet produce a window that is closed before it
        // finishes; keep the reopen for that moment instead of dropping it.
        cx.global_mut::<WindowRequest>().reopen = Some(Box::new(move |cx| {
            reopen_with(cx, open);
        }));
        return false;
    }
    request(cx, open, |opened, _| {
        if let Err(error) = opened {
            diagnostics::event(
                "app",
                format!("Could not reopen window: {error}"),
                diagnostics::Level::Error,
            );
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    // The Kit's glob import carries GPUI's `test` macro; keep the built-in attribute.
    use core::prelude::v1::test;
    use gpui_kit::base::Root;
    use std::{cell::Cell, time::Duration};

    struct Blank;
    impl Render for Blank {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            div()
        }
    }

    fn context(seed: u64) -> gpui_kit::TestAppContext {
        let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(seed), None);
        cx.update(|cx| cx.set_global(WindowRequest::default()));
        cx
    }

    type Opened = anyhow::Result<WindowHandle<Root>>;

    /// What the native open did: whether the request reached the platform and how many
    /// window builds (Player constructions, each followed by the view installation) ran.
    #[derive(Default)]
    struct Probe {
        called: Cell<bool>,
        builds: Cell<u32>,
    }

    /// A window request made as production makes it: GPUI's own native task.
    fn probe_open(probe: &Rc<Probe>) -> impl FnOnce(&mut App) -> Task<Opened> + 'static {
        let probe = probe.clone();
        move |cx| {
            probe.called.set(true);
            open_native(WindowOptions::default(), cx, move |window, cx| {
                probe.builds.set(probe.builds.get() + 1);
                let view = cx.new(|_| Blank);
                install_view(&view, window, cx);
                view
            })
        }
    }
    fn open_blank(cx: &mut App) -> Task<Opened> {
        probe_open(&Rc::default())(cx)
    }

    /// A window built the way `player_window` builds it: the view is installed in the
    /// build closure and also held in a cell until the request reports, as `built` is.
    fn open_installed(held: &Rc<RefCell<Option<Entity<Blank>>>>) -> impl FnOnce(&mut App) -> Task<Opened> + 'static {
        let held = held.clone();
        move |cx| {
            open_native(WindowOptions::default(), cx, move |window, cx| {
                let view = cx.new(|_| Blank);
                install_view(&view, window, cx);
                *held.borrow_mut() = Some(view.clone());
                view
            })
        }
    }
    fn release(held: &Rc<RefCell<Option<Entity<Blank>>>>) -> impl FnOnce(Opened, &mut App) + 'static {
        let held = held.clone();
        move |_, _| {
            held.borrow_mut().take();
        }
    }

    /// The Kit's own wrapper nests a second task around the native one; a cancel
    /// cannot stop that task, so the window it makes is closed at completion.
    fn kit_open(cx: &mut App) -> Task<anyhow::Result<AnyWindowHandle>> {
        let opened = gpui_kit::open_window(WindowOptions::default(), cx, |_, cx| cx.new(|_| Blank));
        cx.spawn(async move |_| Ok(opened.await?.0))
    }

    /// Run single tasks until `reached` holds: the tests need the exact moments
    /// between the wrapper's task and the platform's, which `run_until_parked` skips.
    fn step_until(cx: &gpui_kit::TestAppContext, what: &str, mut reached: impl FnMut(&gpui_kit::TestAppContext) -> bool) {
        for _ in 0..10_000 {
            if reached(cx) {
                return;
            }
            assert!(cx.executor().tick(), "ran out of work before: {what}");
        }
        panic!("never reached: {what}");
    }

    type Outcomes = Rc<RefCell<Vec<Result<(), String>>>>;

    fn record<T: 'static>(outcomes: &Outcomes) -> impl FnOnce(anyhow::Result<T>, &mut App) + 'static {
        let outcomes = outcomes.clone();
        move |result, _| outcomes.borrow_mut().push(result.map(|_| ()).map_err(|e| e.to_string()))
    }

    fn close(cx: &gpui_kit::TestAppContext, window: AnyWindowHandle) {
        cx.update(|cx| window.update(cx, |_, window, _| window.remove_window()).unwrap());
    }

    fn in_flight(cx: &gpui_kit::TestAppContext) -> bool {
        cx.update(|cx| cx.global::<WindowRequest>().pending.is_some())
    }

    #[test]
    fn typing_hides_the_cursor_only_on_macos() {
        let cx = context(7000);
        let mode = cx.update(|cx| {
            install_cursor_policy(cx);
            cx.cursor_hide_mode()
        });
        assert_eq!(mode == CursorHideMode::Never, cfg!(not(target_os = "macos")));
    }

    #[test]
    fn startup_request_reports_its_window_once() {
        let cx = context(7001);
        let outcomes = Outcomes::default();
        assert!(cx.update(|cx| request(cx, open_blank, record(&outcomes))));
        // The window does not exist until the task resolves.
        assert!(cx.windows().is_empty() && outcomes.borrow().is_empty());
        cx.run_until_parked();
        assert_eq!(*outcomes.borrow(), [Ok(())]);
        assert_eq!(cx.windows().len(), 1);
        assert!(!in_flight(&cx), "a finished request leaves nothing to cancel");
        cx.run_until_parked();
        assert_eq!(outcomes.borrow().len(), 1);
    }

    #[test]
    fn a_request_in_flight_refuses_another() {
        let cx = context(7002);
        let (first, second) = (Outcomes::default(), Outcomes::default());
        assert!(cx.update(|cx| request(cx, open_blank, record(&first))));
        let refused = cx.update(|cx| request(cx, |_| panic!("must not open"), record::<()>(&second)));
        assert!(!refused);
        cx.run_until_parked();
        assert_eq!((first.borrow().len(), second.borrow().len()), (1, 0));
        assert_eq!(cx.windows().len(), 1);
        // The slot is free again once the first request has finished.
        assert!(cx.update(|cx| request(cx, open_blank, record(&second))));
        cx.run_until_parked();
        assert_eq!(second.borrow().len(), 1);
    }

    #[test]
    fn dock_reopen_while_the_window_is_opening_does_not_duplicate_it() {
        let cx = context(7003);
        let outcomes = Outcomes::default();
        // Startup and an immediate Dock reopen, before either window exists.
        cx.update(|cx| {
            assert!(request(cx, open_blank, record(&outcomes)));
            assert!(cx.windows().is_empty());
            assert!(!reopen_with(cx, open_blank), "reopen must wait for the pending window");
        });
        cx.run_until_parked();
        assert_eq!(cx.windows().len(), 1, "the waiting reopen must not add a second window");
        // The startup request kept its place: a reopen that replaced it would have
        // cancelled it, and the startup completion would never have run.
        assert_eq!(*outcomes.borrow(), [Ok(())]);
        // With a window present, reopen does nothing.
        assert!(!cx.update(|cx| reopen_with(cx, open_blank)));
        cx.run_until_parked();
        assert_eq!(cx.windows().len(), 1);
    }

    #[test]
    fn reopen_after_the_last_window_closes_opens_one_and_only_one() {
        let cx = context(7004);
        let outcomes = Outcomes::default();
        cx.update(|cx| request(cx, open_blank, record(&outcomes)));
        cx.run_until_parked();
        let window = cx.windows()[0];
        close(&cx, window);
        cx.run_until_parked();
        assert!(cx.windows().is_empty());
        cx.update(|cx| {
            assert!(reopen_with(cx, open_blank));
            assert!(!reopen_with(cx, open_blank));
        });
        cx.run_until_parked();
        assert_eq!(cx.windows().len(), 1);
    }

    #[test]
    fn cancelling_before_the_request_runs_opens_no_window_and_reports_nothing() {
        let cx = context(7005);
        let (outcomes, probe) = (Outcomes::default(), Rc::<Probe>::default());
        cx.update(|cx| {
            assert!(request(cx, probe_open(&probe), record(&outcomes)));
            assert!(cancel_open(cx));
        });
        cx.run_until_parked();
        assert!(!probe.called.get(), "no platform request may be made after the cancel");
        assert!(cx.windows().is_empty());
        assert!(outcomes.borrow().is_empty(), "a cancelled request must not call back");
        assert!(!in_flight(&cx));
        // Quit is final: nothing may open behind it.
        assert!(!cx.update(|cx| reopen_with(cx, open_blank)));
        assert!(!cx.update(|cx| request(cx, open_blank, record(&outcomes))));
        cx.run_until_parked();
        assert!(cx.windows().is_empty());
    }

    /// Review r1 BLOCKER 1 and r2 RISK: the platform request is made, its native task is
    /// queued but has not run. Quit must stop it, so no window is built and no Player
    /// constructed or installed.
    #[test]
    fn a_native_open_queued_before_quit_never_builds_a_window() {
        let cx = context(7009);
        let (outcomes, probe, installs) = (Outcomes::default(), Rc::<Probe>::default(), Rc::new(Cell::new(0)));
        cx.update(|cx| {
            let installs = installs.clone();
            on_view_installed::<Blank>(cx, move |_, _| installs.set(installs.get() + 1));
            request(cx, probe_open(&probe), record(&outcomes))
        });
        step_until(&cx, "the platform request is made", |_| probe.called.get());
        assert!(cx.windows().is_empty() && probe.builds.get() == 0, "the build must still be queued");
        assert!(cx.update(cancel_open));
        cx.run_until_parked();
        assert_eq!(probe.builds.get(), 0, "a Player was constructed after Quit was latched");
        assert_eq!(installs.get(), 0, "services were installed for a cancelled window");
        assert!(cx.windows().is_empty(), "the cancelled request left a window behind");
        assert!(outcomes.borrow().is_empty(), "a cancelled request must not call back");
        assert!(!in_flight(&cx), "the slot is freed");
    }

    /// Review r1 BLOCKER 1, second half: a reopen in the same update as the cancel.
    #[test]
    fn quit_and_reopen_at_the_platform_boundary_never_leave_two_windows() {
        let cx = context(7010);
        let (outcomes, probe) = (Outcomes::default(), Rc::<Probe>::default());
        cx.update(|cx| request(cx, probe_open(&probe), record(&outcomes)));
        step_until(&cx, "the platform request is made", |_| probe.called.get());
        let reopened = cx.update(|cx| {
            cancel_open(cx);
            reopen_with(cx, open_blank)
        });
        assert!(!reopened);
        cx.run_until_parked();
        assert!(cx.windows().is_empty(), "{} windows survived Quit", cx.windows().len());
    }

    /// The native result committed before Quit: the window is built, the request has not
    /// reported yet. Quit closes it and never reports.
    #[test]
    fn a_cancel_after_the_window_was_built_closes_it_and_never_reports() {
        let cx = context(7018);
        let (outcomes, probe) = (Outcomes::default(), Rc::<Probe>::default());
        cx.update(|cx| request(cx, probe_open(&probe), record(&outcomes)));
        step_until(&cx, "the window is built but not yet reported", |cx| !cx.windows().is_empty());
        assert!(outcomes.borrow().is_empty());
        assert!(cx.update(cancel_open));
        cx.run_until_parked();
        assert!(cx.windows().is_empty(), "the committed window survived Quit");
        assert!(outcomes.borrow().is_empty());
        assert!(!in_flight(&cx));
    }

    /// The Kit's nested task cannot be stopped by a cancel; the window it makes late is
    /// still closed.
    #[test]
    fn a_window_made_late_by_a_nested_open_task_is_closed() {
        let cx = context(7019);
        let outcomes = Outcomes::default();
        let called = Rc::new(Cell::new(false));
        let nested = {
            let called = called.clone();
            move |cx: &mut App| {
                called.set(true);
                kit_open(cx)
            }
        };
        cx.update(|cx| request(cx, nested, record(&outcomes)));
        step_until(&cx, "the nested open was made", |_| called.get());
        cx.update(cancel_open);
        cx.run_until_parked();
        assert!(cx.windows().is_empty(), "the late window of a nested task survived Quit");
        assert!(outcomes.borrow().is_empty());
    }

    /// Quit from the Dock menu or the OS reaches the app's quit observers, not `DesktopQuit`.
    #[test]
    fn a_platform_quit_cancels_the_request_in_flight() {
        let cx = context(7011);
        let (outcomes, probe) = (Outcomes::default(), Rc::<Probe>::default());
        cx.update(|cx| {
            install_actions(cx);
            request(cx, probe_open(&probe), record(&outcomes))
        });
        step_until(&cx, "the platform request is made", |_| probe.called.get());
        cx.update(|cx| cx.shutdown());
        cx.run_until_parked();
        assert!(cx.windows().is_empty(), "a platform Quit left a window behind");
        assert!(outcomes.borrow().is_empty());
        assert_eq!(probe.builds.get(), 0);
    }

    /// Review r1 RISK 1: the window is registered before the request resolves, and may be
    /// closed in between; the Dock reopen that follows must not be lost.
    #[test]
    fn a_reopen_after_a_close_before_completion_is_not_lost() {
        let cx = context(7012);
        let outcomes = Outcomes::default();
        cx.update(|cx| request(cx, open_blank, record(&outcomes)));
        step_until(&cx, "the window is registered but not yet reported", |cx| !cx.windows().is_empty());
        assert!(outcomes.borrow().is_empty(), "the gap this test is about has closed");
        let window = cx.windows()[0];
        close(&cx, window);
        step_until(&cx, "the close takes effect", |cx| cx.windows().is_empty());
        assert!(!cx.update(|cx| reopen_with(cx, open_blank)), "refused behind the request in flight");
        cx.run_until_parked();
        assert_eq!(cx.windows().len(), 1, "the reopen requested while no window existed was dropped");
    }

    #[test]
    fn a_reopen_refused_behind_a_surviving_window_is_discarded() {
        let cx = context(7013);
        let outcomes = Outcomes::default();
        cx.update(|cx| request(cx, open_blank, record(&outcomes)));
        step_until(&cx, "the window is registered but not yet reported", |cx| !cx.windows().is_empty());
        assert!(!cx.update(|cx| reopen_with(cx, open_blank)));
        cx.run_until_parked();
        assert_eq!(cx.windows().len(), 1, "a reopen kept for a window that survived opened a second one");
    }

    #[test]
    fn a_failed_request_is_reported_and_can_be_retried() {
        let cx = context(7006);
        let outcomes = Outcomes::default();
        let failing = |_: &mut App| Task::ready(Err::<(), _>(anyhow::anyhow!("no display")));
        assert!(cx.update(|cx| request(cx, failing, record(&outcomes))));
        cx.run_until_parked();
        assert_eq!(*outcomes.borrow(), [Err("no display".to_owned())]);
        assert!(cx.windows().is_empty());
        assert!(cx.update(|cx| reopen_with(cx, open_blank)), "the failure must not wedge the slot");
        cx.run_until_parked();
        assert_eq!(cx.windows().len(), 1);
    }

    #[test]
    fn the_completion_may_start_the_retry_itself() {
        let cx = context(7007);
        let outcomes = Outcomes::default();
        let retry = outcomes.clone();
        let failing = |_: &mut App| Task::ready(Err::<WindowHandle<Root>, _>(anyhow::anyhow!("transient")));
        cx.update(|cx| {
            request(cx, failing, move |result: Opened, cx: &mut App| {
                assert!(result.is_err());
                assert!(request(cx, open_blank, record(&retry)), "the slot is free inside the callback");
            })
        });
        cx.run_until_parked();
        assert_eq!(*outcomes.borrow(), [Ok(())]);
        assert_eq!(cx.windows().len(), 1);
    }

    // ---- services follow the live window (review r1 BLOCKER 2, r2 BLOCKER) --------

    #[test]
    fn the_poll_follows_the_player_across_close_and_reopen_and_stops_with_it() {
        let cx = context(7014);
        let held = Rc::<RefCell<Option<Entity<Blank>>>>::default();
        let ticks: Rc<RefCell<Vec<EntityId>>> = Rc::default();
        let released = Rc::new(Cell::new(0));
        cx.update(|cx| {
            let (ticks, released) = (ticks.clone(), released.clone());
            on_view_installed::<Blank>(cx, move |view, cx| {
                let (ticks, released) = (ticks.clone(), released.clone());
                let id = view.entity_id();
                poll_while_alive(view, cx, Duration::from_secs(1), move |_, _| ticks.borrow_mut().push(id), move || released.set(released.get() + 1));
            });
            request(cx, open_installed(&held), release(&held))
        });
        cx.run_until_parked();
        let first = cx.update(|cx| current_view::<Blank>(cx).unwrap().entity_id());
        cx.executor().advance_clock(Duration::from_secs(2));
        cx.run_until_parked();
        assert!(ticks.borrow().contains(&first) && released.get() == 0);
        let window = cx.windows()[0];
        close(&cx, window);
        cx.run_until_parked();
        assert_eq!(released.get(), 1, "the busy flag must be cleared when the player goes");
        let seen = ticks.borrow().len();
        cx.executor().advance_clock(Duration::from_secs(5));
        cx.run_until_parked();
        assert_eq!(ticks.borrow().len(), seen, "the released player's poll kept running");
        assert!(cx.update(|cx| current_view::<Blank>(cx)).is_none());
        // Dock reopen: the new player is polled.
        assert!(cx.update(|cx| reopen_with(cx, open_installed(&held))));
        cx.run_until_parked();
        let second = cx.update(|cx| current_view::<Blank>(cx).unwrap().entity_id());
        assert_ne!(first, second);
        cx.executor().advance_clock(Duration::from_secs(2));
        cx.run_until_parked();
        assert!(ticks.borrow().contains(&second), "the reopened player was never polled");
    }

    /// The same delivery routine as main.rs: one-shot state consumed only by the live player.
    fn deliverer(pending: &Rc<Cell<bool>>, delivered: &Rc<RefCell<Vec<EntityId>>>) -> Rc<dyn Fn(&Entity<Blank>, &mut App)> {
        let (pending, delivered) = (pending.clone(), delivered.clone());
        Rc::new(move |view: &Entity<Blank>, cx: &mut App| {
            if !pending.get() || !is_current_live(cx, view) {
                return;
            }
            pending.set(false);
            delivered.borrow_mut().push(view.entity_id());
        })
    }

    #[test]
    fn a_notice_with_no_window_waits_for_the_next_player() {
        let cx = context(7015);
        let held = Rc::<RefCell<Option<Entity<Blank>>>>::default();
        let (pending, delivered): (_, Rc<RefCell<Vec<EntityId>>>) = (Rc::new(Cell::new(false)), Rc::default());
        let deliver = deliverer(&pending, &delivered);
        cx.update(|cx| {
            let on_new = deliver.clone();
            on_view_installed::<Blank>(cx, move |view, cx| on_new(view, cx));
            request(cx, open_installed(&held), release(&held))
        });
        cx.run_until_parked();
        let event = |cx: &gpui_kit::TestAppContext| {
            let deliver = deliver.clone();
            cx.update(|cx| {
                if let Some(view) = current_view::<Blank>(cx) {
                    deliver(&view, cx)
                }
            })
        };
        let first = cx.update(|cx| current_view::<Blank>(cx).unwrap().entity_id());
        pending.set(true);
        event(&cx);
        assert_eq!(*delivered.borrow(), [first]);
        let window = cx.windows()[0];
        close(&cx, window);
        cx.run_until_parked();
        // A panic with no window: nothing to deliver to, and nothing lost.
        pending.set(true);
        event(&cx);
        assert_eq!(delivered.borrow().len(), 1);
        assert!(pending.get(), "the notice must stay pending across the window gap");
        assert!(cx.update(|cx| reopen_with(cx, open_installed(&held))));
        cx.run_until_parked();
        let second = cx.update(|cx| current_view::<Blank>(cx).unwrap().entity_id());
        assert_eq!(*delivered.borrow(), [first, second], "the reopened player never got the notice");
    }

    /// Review r2 BLOCKER: the window is closed, but the open result still references its
    /// view, so the weak handle upgrades. The closed player must not take the notice.
    #[test]
    fn a_notice_is_not_consumed_by_a_player_closed_before_the_open_completes() {
        let cx = context(7020);
        let held = Rc::<RefCell<Option<Entity<Blank>>>>::default();
        let (pending, delivered): (_, Rc<RefCell<Vec<EntityId>>>) = (Rc::new(Cell::new(false)), Rc::default());
        let deliver = deliverer(&pending, &delivered);
        cx.update(|cx| {
            let on_new = deliver.clone();
            on_view_installed::<Blank>(cx, move |view, cx| on_new(view, cx));
            request(cx, open_installed(&held), release(&held))
        });
        step_until(&cx, "the window is registered but the request has not reported", |cx| {
            !cx.windows().is_empty() && held.borrow().is_some()
        });
        let window = cx.windows()[0];
        close(&cx, window);
        step_until(&cx, "the close takes effect", |cx| cx.windows().is_empty());
        let stale = cx.update(|cx| cx.global::<CurrentView<Blank>>().view.as_ref().and_then(|view| view.upgrade()));
        let stale = stale.expect("precondition: the closed window's view is still referenced and upgradeable");
        assert!(held.borrow().is_some(), "precondition: the request has not reported yet");
        // A background panic now, through each route main.rs has to the delivery routine.
        pending.set(true);
        cx.update(|cx| {
            assert!(current_view::<Blank>(cx).is_none(), "a closed window's view was offered as the live player");
            deliver(&stale, cx); // the entity observer and the installed hook hold the entity
        });
        assert!(delivered.borrow().is_empty(), "the closed player consumed the notice");
        assert!(pending.get(), "the notice must stay pending for the next window");
        cx.update(|cx| reopen_with(cx, open_installed(&held)));
        cx.run_until_parked();
        let second = cx.update(|cx| current_view::<Blank>(cx).unwrap().entity_id());
        assert_ne!(second, stale.entity_id());
        assert_eq!(*delivered.borrow(), [second], "the reopened player never got the notice");
    }

    // ---- first-frame hooks and quit (review r1 RISKs 1 and 2) -----------------------

    static FRAME_TEST_FLAG: AtomicBool = AtomicBool::new(false);
    static FRAME_TEST_RUNS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

    #[test]
    fn the_first_frame_hook_survives_a_window_closed_before_its_first_frame() {
        let cx = context(7016);
        let register = |cx: &gpui_kit::TestAppContext| {
            cx.update(|cx| {
                cx.open_window(WindowOptions::default(), |window, cx| {
                    on_first_frame(window, &FRAME_TEST_FLAG, || {
                        FRAME_TEST_RUNS.fetch_add(1, Ordering::SeqCst);
                    });
                    cx.new(|_| Blank)
                })
                .detach();
            });
            cx.run_until_parked();
            cx.windows()[0]
        };
        let first = register(&cx);
        // The window goes away before its first frame is delivered.
        close(&cx, first);
        cx.run_until_parked();
        assert_eq!(FRAME_TEST_RUNS.load(Ordering::SeqCst), 0);
        let second = register(&cx);
        cx.update(|cx| second.update(cx, |_, window, cx| window.simulate_next_frame(cx)).unwrap());
        assert_eq!(FRAME_TEST_RUNS.load(Ordering::SeqCst), 1, "the next window never ran the hook");
        // Once per process, however many windows follow.
        close(&cx, second);
        cx.run_until_parked();
        let third = register(&cx);
        cx.update(|cx| third.update(cx, |_, window, cx| window.simulate_next_frame(cx)).unwrap());
        assert_eq!(FRAME_TEST_RUNS.load(Ordering::SeqCst), 1);
    }

    static QUIT_FRAME_FLAG: AtomicBool = AtomicBool::new(false);
    static QUIT_FRAME_RUNS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

    /// Review r3 RISK: the window was built before Quit and is closed a task later; a frame
    /// delivered in between must not start migration or the updater.
    #[test]
    fn a_window_built_before_quit_does_not_run_its_first_frame_hook() {
        let cx = context(7021);
        let outcomes = Outcomes::default();
        cx.update(|cx| {
            request(
                cx,
                |cx| {
                    open_native(WindowOptions::default(), cx, |window, cx| {
                        on_first_frame(window, &QUIT_FRAME_FLAG, || {
                            QUIT_FRAME_RUNS.fetch_add(1, Ordering::SeqCst);
                        });
                        cx.new(|_| Blank)
                    })
                },
                record(&outcomes),
            )
        });
        step_until(&cx, "the window is built but not yet reported", |cx| !cx.windows().is_empty());
        assert!(cx.update(cancel_open));
        let window = cx.windows()[0];
        cx.update(|cx| window.update(cx, |_, window, cx| window.simulate_next_frame(cx)).unwrap());
        assert_eq!(QUIT_FRAME_RUNS.load(Ordering::SeqCst), 0, "a Quit-latched window ran its first-frame startup hook");
        assert!(!QUIT_FRAME_FLAG.load(Ordering::SeqCst), "and it must not claim the process-wide flag either");
        cx.run_until_parked();
        assert!(cx.windows().is_empty() && outcomes.borrow().is_empty());
    }

    #[test]
    fn the_quit_hook_runs_after_the_last_window_has_closed() {
        let cx = context(7017);
        let quits = Rc::new(Cell::new(0));
        cx.update(|cx| {
            let quits = quits.clone();
            on_quit_run(cx, move || quits.set(quits.get() + 1));
            request(cx, open_blank, |_, _| {})
        });
        cx.run_until_parked();
        let window = cx.windows()[0];
        close(&cx, window);
        cx.run_until_parked();
        assert!(cx.windows().is_empty());
        cx.update(|cx| cx.shutdown());
        assert_eq!(quits.get(), 1, "a Quit with no window skipped the application's quit hook");
    }
    #[test]
    fn settings_is_in_each_desktop_platform_keymap() {
        for (os, shortcut) in [
            ("macos", "cmd-,"),
            ("windows", "ctrl-,"),
            ("linux", "ctrl-,"),
        ] {
            let bindings = desktop_key_bindings(os);
            let binding = bindings
                .iter()
                .find(|binding| binding.action().as_any().is::<DesktopSettings>());
            let expected = KeyBinding::new(shortcut, DesktopSettings, None);
            assert_eq!(
                binding.map(KeyBinding::keystrokes),
                Some(expected.keystrokes()),
                "{os}"
            );
        }
    }
}
