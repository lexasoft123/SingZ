//! The one way to a system file panel, the browser or Finder/Explorer.
//!
//! The remote-controlled test mode (ui_remote.rs) clicks anything on a hidden window; there a
//! panel or browser would appear on the screen of whoever is working, so it gets an answer instead.
use crate::gpui::{App, PathPromptOptions};
use std::{future::Future, path::{Path, PathBuf}};

#[cfg(feature = "ui-tests")]
fn answered(what: &str) -> Option<Option<Vec<PathBuf>>> {
    std::env::var_os("SINGZ_GPUI_REMOTE")?;
    eprintln!("UI_REMOTE kept a system window closed: {what}");
    Some(crate::ui_remote::take_pick())
}
#[cfg(not(feature = "ui-tests"))]
fn answered(_what: &str) -> Option<Option<Vec<PathBuf>>> {
    None
}

pub fn prompt_for_paths(cx: &App, options: PathPromptOptions)
    -> impl Future<Output = Result<anyhow::Result<Option<Vec<PathBuf>>>, impl std::error::Error + use<>>> + use<>
{
    let answer = answered("open panel").map(|paths| paths.map(|mut paths| {
        if !options.multiple { paths.truncate(1); }
        paths
    }));
    let panel = answer.is_none().then(|| cx.prompt_for_paths(options));
    async move {
        match panel {
            Some(panel) => panel.await,
            None => Ok(Ok(answer.flatten())),
        }
    }
}

pub fn prompt_for_new_path(cx: &App, directory: &Path, suggested: Option<&str>)
    -> impl Future<Output = Result<anyhow::Result<Option<PathBuf>>, impl std::error::Error + use<>>> + use<>
{
    let answer = answered("save panel");
    let panel = answer.is_none().then(|| cx.prompt_for_new_path(directory, suggested));
    async move {
        match panel {
            Some(panel) => panel.await,
            None => Ok(Ok(answer.flatten().and_then(|paths| paths.into_iter().next()))),
        }
    }
}

pub fn open_url(cx: &App, url: &str) {
    if answered("link").is_none() {
        cx.open_url(url);
    }
}

pub fn reveal_path(cx: &App, path: &Path) {
    if answered("show in folder").is_none()
        && std::env::var_os("SINGZ_GPUI_BACKGROUND").is_none()
    {
        cx.reveal_path(path);
    }
}
