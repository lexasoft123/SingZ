use gpui_kit::{AppContext, Context, Subscription, Window};
use std::future::Future;

#[cfg(any(target_os = "linux", target_os = "windows"))]
pub(super) fn observe<T: 'static>(window: &mut Window, cx: &Context<T>) -> Subscription {
    observe_with(window, cx, read_system_preference)
}

fn observe_with<T: 'static, F: Future<Output = bool> + Send + 'static>(
    window: &mut Window,
    cx: &Context<T>,
    read: fn() -> F,
) -> Subscription {
    // Sample on startup and each activation. Coalesce queued activations and
    // keep reads ordered, including when a desktop command is slow to answer.
    let (refresh, pending) = async_channel::bounded(1);
    let _ = refresh.try_send(());
    let activation = cx.observe_window_activation(window, move |_, window, _| {
        if window.is_window_active() {
            let _ = refresh.try_send(());
        }
    });
    let task = cx.spawn(async move |entity, cx| {
        while pending.recv().await.is_ok() {
            let reduced = cx.background_spawn(read()).await;
            if entity
                .update(cx, |_, cx| cx.set_reduce_motion(reduced))
                .is_err()
            {
                break;
            }
        }
    });
    Subscription::new(move || drop((activation, task)))
}

#[cfg(target_os = "windows")]
async fn read_system_preference() -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SPI_GETCLIENTAREAANIMATION, SystemParametersInfoW,
    };

    let mut animations_enabled = 0i32;
    // SPI_GETCLIENTAREAANIMATION writes a Win32 BOOL into the supplied buffer.
    let success = unsafe {
        SystemParametersInfoW(
            SPI_GETCLIENTAREAANIMATION,
            0,
            (&mut animations_enabled as *mut i32).cast(),
            0,
        )
    };
    success != 0 && animations_enabled == 0
}

#[cfg(target_os = "linux")]
async fn read_system_preference() -> bool {
    use std::time::Duration;

    let read = async {
        let output = async_process::Command::new("gsettings")
            .args(["get", "org.gnome.desktop.interface", "enable-animations"])
            .kill_on_drop(true)
            .output()
            .await;
        gsettings_requests_reduced_motion(output)
    };
    futures_lite::future::race(read, async {
        async_io::Timer::after(Duration::from_secs(2)).await;
        false
    })
    .await
}

#[cfg(any(test, target_os = "linux"))]
fn gsettings_requests_reduced_motion(output: std::io::Result<std::process::Output>) -> bool {
    output.is_ok_and(|output| {
        output.status.success()
            && std::str::from_utf8(&output.stdout).is_ok_and(|value| value.trim() == "false")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui_kit::{IntoElement, Render, TestAppContext, div};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct Probe {
        _observer: Subscription,
    }

    impl Render for Probe {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            div()
        }
    }

    #[test]
    fn reduced_motion_refreshes_at_startup_and_when_the_window_activates() {
        static READS: AtomicUsize = AtomicUsize::new(0);
        let mut cx = TestAppContext::single();
        let (_, cx) = cx.add_window_view(|window, cx| Probe {
            _observer: observe_with(window, cx, || async {
                READS.fetch_add(1, Ordering::SeqCst) == 0
            }),
        });
        cx.run_until_parked();
        assert!(cx.update(|_, app| app.reduce_motion()));

        cx.deactivate_window();
        assert_eq!(READS.load(Ordering::SeqCst), 1);
        cx.update(|window, _| window.activate_window());
        cx.run_until_parked();
        assert_eq!(READS.load(Ordering::SeqCst), 2);
        assert!(!cx.update(|_, app| app.reduce_motion()));
    }

    #[cfg(unix)]
    #[test]
    fn gsettings_must_explicitly_disable_animations() {
        use std::{
            os::unix::process::ExitStatusExt,
            process::{ExitStatus, Output},
        };

        let result = |stdout: &[u8], code| {
            Ok(Output {
                status: ExitStatus::from_raw(code),
                stdout: stdout.to_vec(),
                stderr: vec![],
            })
        };
        assert!(gsettings_requests_reduced_motion(result(b"false\n", 0)));
        assert!(!gsettings_requests_reduced_motion(result(b"true\n", 0)));
        assert!(!gsettings_requests_reduced_motion(result(b"", 0)));
        assert!(!gsettings_requests_reduced_motion(result(b"false\n", 256)));
        assert!(!gsettings_requests_reduced_motion(Err(
            std::io::ErrorKind::NotFound.into()
        )));
    }
}
