//! The app's own updates (the window, not the environment, which updates itself: environment.rs),
//! with Tauri's updater. Where they come from is one setting, the feed: a folder holding, for each
//! platform and kind of install, `update-<os>-<arch>-<bundle>.json` (as tools/dist.mjs writes them)
//! and what they point to. A build bakes one in (PATISSERIE_UPDATE_FEED, with the public key that
//! checks updates, PATISSERIE_UPDATE_PUBKEY, when it's built); PATISSERIE_UPDATE_FEED when the app runs
//! overrides it, for trying one out. No feed: no updates, and the app says so.
//!
//! Updates download by themselves and install when the user says (restart now) or on their next
//! quit. Either way the servers stop first, like any quit.

use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Runtime};
use tauri_plugin_updater::{Update, UpdaterExt};
use url::Url;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UpdateState {
    pub status: &'static str,
    pub current: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked_at: Option<u64>,
}

pub struct Updates {
    state: Mutex<UpdateState>,
    endpoint: Option<(Url, String)>,
    downloaded: Mutex<Option<(Update, Vec<u8>)>>,
}

impl Updates {
    pub fn new(current: String) -> Self {
        let (endpoint, reason) = match configuration() {
            Ok(endpoint) => (Some(endpoint), None),
            Err(reason) => (None, Some(reason)),
        };
        let state = UpdateState { status: if endpoint.is_some() { "idle" } else { "off" }, current, version: None, progress: None, reason, error: None, checked_at: None };
        Self { state: Mutex::new(state), endpoint, downloaded: Mutex::new(None) }
    }

    pub fn state(&self) -> UpdateState {
        self.state.lock().unwrap().clone()
    }

    fn set(&self, change: impl FnOnce(&mut UpdateState), on_change: &(dyn Fn() + Send + Sync)) {
        change(&mut self.state.lock().unwrap());
        on_change();
    }

    /// Looks for one, and downloads it if there is
    pub async fn check<R: Runtime>(&self, app: &AppHandle<R>, on_change: &(dyn Fn() + Send + Sync)) -> Result<(), String> {
        let Some((endpoint, pubkey)) = self.endpoint.clone() else {
            return Err(self.state().reason.unwrap_or_else(|| "Updates are off".into()));
        };
        if matches!(self.state().status, "checking" | "downloading" | "ready") {
            return Ok(());
        }
        self.set(|state| { state.status = "checking"; state.error = None; }, on_change);
        let found = async {
            let updater = app.updater_builder().endpoints(vec![endpoint]).map_err(|error| error.to_string())?.pubkey(pubkey).build().map_err(|error| error.to_string())?;
            updater.check().await.map_err(|error| error.to_string())
        }
        .await;
        let update = match found {
            Ok(Some(update)) => update,
            Ok(None) => {
                self.set(|state| { state.status = "idle"; state.version = None; state.checked_at = Some(now()); }, on_change);
                return Ok(());
            }
            Err(error) => {
                self.set(|state| { state.status = "error"; state.error = Some(error.clone()); }, on_change);
                return Err(error);
            }
        };
        let version = update.version.clone();
        self.set(|state| { state.status = "downloading"; state.version = Some(version); state.progress = Some(0); state.checked_at = Some(now()); }, on_change);
        let mut received = 0usize;
        let mut last = 0u8;
        let bytes = update
            .download(
                |chunk, total| {
                    received += chunk;
                    if let Some(total) = total.filter(|total| *total > 0) {
                        let percent = (received as u64 * 100 / total).min(100) as u8;
                        if percent != last {
                            last = percent;
                            self.set(|state| state.progress = Some(percent), on_change);
                        }
                    }
                },
                || {},
            )
            .await;
        match bytes {
            Ok(bytes) => {
                *self.downloaded.lock().unwrap() = Some((update, bytes));
                self.set(|state| { state.status = "ready"; state.progress = None; }, on_change);
                Ok(())
            }
            Err(error) => {
                let error = error.to_string();
                self.set(|state| { state.status = "error"; state.progress = None; state.error = Some(error.clone()); }, on_change);
                Err(error)
            }
        }
    }

    /// Puts the downloaded update in place of this app; it runs from the next start. The caller has stopped the servers
    pub fn install(&self) -> Result<bool, String> {
        let Some((update, bytes)) = self.downloaded.lock().unwrap().take() else { return Ok(false) };
        update.install(bytes).map_err(|error| error.to_string())?;
        Ok(true)
    }
}

fn configuration() -> Result<(Url, String), String> {
    let feed = std::env::var("PATISSERIE_UPDATE_FEED").ok().filter(|feed| !feed.trim().is_empty()).or(option_env!("PATISSERIE_UPDATE_FEED").map(str::to_string));
    let Some(feed) = feed else { return Err("This build doesn’t get updates".into()) };
    let Some(pubkey) = option_env!("PATISSERIE_UPDATE_PUBKEY").filter(|key| !key.trim().is_empty()) else {
        return Err("This build has no key to check updates with".into());
    };
    if cfg!(debug_assertions) && std::env::var("PATISSERIE_UPDATE_DEV").as_deref() != Ok("1") {
        return Err("Updates are for the packaged app".into());
    }
    // Tauri's updater fills in {{target}} (linux, darwin), {{arch}} (x86_64, aarch64) and {{bundle_type}} (appimage, deb, app)
    let endpoint = format!("{}/update-{{{{target}}}}-{{{{arch}}}}-{{{{bundle_type}}}}.json", feed.trim().trim_end_matches('/'));
    let endpoint = Url::parse(&endpoint).map_err(|error| format!("The update feed isn’t a URL ({feed}): {error}"))?;
    Ok((endpoint, pubkey.to_string()))
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|elapsed| elapsed.as_millis() as u64).unwrap_or_default()
}
