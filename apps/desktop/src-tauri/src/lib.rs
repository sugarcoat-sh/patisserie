//! The desktop app: the web app in a window (Tauri's own webview, nothing bundled), and the local
//! environment the user installs from it when they add a server on this computer. Closing the
//! window keeps the servers running, behind the tray icon; quitting from there stops them, and their
//! threads with them.
//!
//! The web app sees all of this as window.patisserieDesktop (bridge.js), whose calls arrive here, by
//! name, at `desktop_call`. Servers are the supervisor's (supervisor.rs); installing and updating the
//! environment is environment.rs's; the app's own updates are updates.rs's.

mod environment;
#[cfg(test)]
mod install_test;
mod paths;
mod runtimes;
mod shell_path;
mod supervisor;
mod updates;

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::image::Image;
use tauri::menu::{IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use url::Url;

use environment::{Environment, HARNESSES};
use paths::Paths;
use supervisor::Supervisor;
use updates::Updates;

const STATE_EVENT: &str = "patisserie:state";
/// The app checks for updates (its own and the environment's) this long after starting, then this often
const FIRST_CHECK: Duration = Duration::from_secs(15);
const CHECK_EVERY: Duration = Duration::from_secs(6 * 60 * 60);
/// A supervisor that keeps dying is started again this many times
const MAX_CRASHES: u32 = 3;

pub struct Desktop {
    app: AppHandle,
    paths: Paths,
    environment: Environment,
    supervisor: Supervisor,
    updates: Updates,
    /// The account the web app says servers belong to; None until it has said
    account: Mutex<Option<Value>>,
    quitting: AtomicBool,
    crashes: AtomicU32,
    /// What the tray menu was last built from, so it's only built again when that changes
    tray_shows: Mutex<String>,
}

impl Desktop {
    fn new(app: &AppHandle) -> tauri::Result<Arc<Self>> {
        let paths = Paths::new(&app.path().config_dir()?);
        let changed = {
            let app = app.clone();
            Arc::new(move || {
                if let Some(desktop) = app.try_state::<Arc<Desktop>>() {
                    desktop.changed();
                }
            }) as Arc<dyn Fn() + Send + Sync>
        };
        let crashed = {
            let app = app.clone();
            Arc::new(move || {
                if let Some(desktop) = app.try_state::<Arc<Desktop>>() {
                    let desktop = desktop.inner().clone();
                    tauri::async_runtime::spawn(async move { desktop.supervisor_crashed().await });
                }
            }) as Arc<dyn Fn() + Send + Sync>
        };
        Ok(Arc::new(Self {
            app: app.clone(),
            environment: Environment::new(paths.clone(), changed.clone()),
            supervisor: Supervisor::new(paths.clone(), changed, crashed),
            updates: Updates::new(app.package_info().version.to_string()),
            paths,
            account: Mutex::new(None),
            quitting: AtomicBool::new(false),
            crashes: AtomicU32::new(0),
            tray_shows: Mutex::new(String::new()),
        }))
    }

    fn state(&self) -> Value {
        let (account, servers) = match self.supervisor.state() {
            Some(state) => (state["account"].clone(), state["servers"].clone()),
            None => {
                let saved = self.saved();
                let account = self.account.lock().unwrap().clone().unwrap_or_else(|| saved["account"].clone());
                (account, self.saved_servers(&saved))
            }
        };
        json!({
            "account": account,
            "servers": servers,
            "environment": self.environment.state(),
            "update": self.updates.state(),
            "platform": if cfg!(target_os = "macos") { "darwin" } else { std::env::consts::OS },
            "hostname": gethostname::gethostname().to_string_lossy(),
            "home": std::env::var("HOME").unwrap_or_default(),
            // What this app's API offers, for a web app newer or older than it: 2 has the environment and harness
            // choice, 3 revealing and opening files (revealPath, openPath), 4 the antigravity harness
            "api": 4,
        })
    }

    /// servers.json, as the supervisor keeps it ({ account, servers })
    fn saved(&self) -> Value {
        std::fs::read(self.paths.servers()).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_else(|| json!({ "account": null, "servers": [] }))
    }

    /// The servers set up, when the supervisor isn't running to say more: stopped
    fn saved_servers(&self, saved: &Value) -> Value {
        let installed = self.environment.installed_harnesses();
        let servers = saved["servers"].as_array().cloned().unwrap_or_default();
        Value::Array(
            servers
                .into_iter()
                .map(|mut server| {
                    let harnesses = match server.get("harnesses").and_then(Value::as_array) {
                        Some(picked) => picked.iter().filter(|harness| harness.as_str().is_some_and(|harness| installed.iter().any(|installed| installed == harness))).cloned().collect(),
                        None => installed.iter().map(|harness| json!(harness)).collect(),
                    };
                    server["harnesses"] = Value::Array(harnesses);
                    server["status"] = json!("stopped");
                    server
                })
                .collect(),
        )
    }

    fn changed(&self) {
        let _ = self.app.emit(STATE_EVENT, self.state());
        self.update_tray();
    }

    async fn call(self: Arc<Self>, name: &str, args: Vec<Value>) -> Result<Value, String> {
        let arg = |index: usize| args.get(index).cloned().unwrap_or(Value::Null);
        match name {
            "state" => Ok(self.state()),
            "setAccount" => {
                let account = arg(0);
                *self.account.lock().unwrap() = Some(account.clone());
                if self.supervisor.running().await {
                    self.supervisor.call("setAccount", json!([account])).await?;
                }
                self.changed();
                Ok(Value::Null)
            }
            "detectRuntimes" => Ok(runtimes::detect().await),
            "installEnvironment" => {
                self.install(harness_list(&arg(0))?, false).await?;
                Ok(Value::Null)
            }
            "updateEnvironment" => {
                self.install(Vec::new(), true).await?;
                Ok(Value::Null)
            }
            "addServer" => {
                let server = arg(0);
                let mut server = server;
                // From a web app older than the choice: all there were then, as servers offered before
                if server.get("harnesses").is_none_or(Value::is_null) {
                    server["harnesses"] = json!(["claude", "codex", "pi"]);
                }
                let harnesses = harness_list(&server["harnesses"])?;
                if harnesses.is_empty() {
                    return Err("Pick at least one harness".into());
                }
                self.install(harnesses, false).await?;
                self.supervisor.call("add", json!([server])).await
            }
            "updateServer" => {
                let patch = arg(1);
                if let Some(harnesses) = patch.get("harnesses") {
                    self.install(harness_list(harnesses)?, false).await?;
                }
                self.supervisor_for(name).await?;
                self.supervisor.call("update", json!([arg(0), patch])).await
            }
            "removeServer" => {
                if self.supervisor.running().await {
                    self.supervisor.call("remove", json!([arg(0)])).await
                } else {
                    self.forget(arg(0).as_str().unwrap_or_default())?;
                    Ok(Value::Null)
                }
            }
            "startServer" => {
                self.supervisor_for(name).await?;
                self.supervisor.call("start", json!([arg(0)])).await
            }
            "stopServer" => match self.supervisor.running().await {
                true => self.supervisor.call("stop", json!([arg(0)])).await,
                false => Ok(Value::Null),
            },
            "logs" => match self.supervisor.running().await {
                true => self.supervisor.call("logs", json!([arg(0)])).await,
                false => Ok(json!("")),
            },
            "chooseFolder" => Ok(self.choose_folder(arg(0).as_str()).await.map(Value::String).unwrap_or(Value::Null)),
            "showInFolder" => {
                let path = arg(0);
                let path = path.as_str().ok_or("No folder")?;
                tauri_plugin_opener::open_path(path, None::<&str>).map_err(|error| error.to_string())?;
                Ok(Value::Null)
            }
            // A file an agent mentioned, on this computer: shown in the file manager, or opened in its app
            "revealPath" => {
                let path = arg(0);
                let path = path.as_str().ok_or("No file")?.to_owned();
                tauri::async_runtime::spawn_blocking(move || tauri_plugin_opener::reveal_item_in_dir(path))
                    .await
                    .map_err(|error| error.to_string())?
                    .map_err(|error| error.to_string())?;
                Ok(Value::Null)
            }
            "openPath" => {
                let path = arg(0);
                let path = path.as_str().ok_or("No file")?;
                tauri_plugin_opener::open_path(path, None::<&str>).map_err(|error| error.to_string())?;
                Ok(Value::Null)
            }
            "openExternal" => {
                let url = Url::parse(arg(0).as_str().unwrap_or_default()).map_err(|error| error.to_string())?;
                if !matches!(url.scheme(), "http" | "https") {
                    return Err("Only web links open from here".into());
                }
                tauri_plugin_opener::open_url(url.as_str(), None::<&str>).map_err(|error| error.to_string())?;
                Ok(Value::Null)
            }
            "checkForUpdates" => {
                let changed = || self.changed();
                let (app, environment) = tokio::join!(
                    async {
                        if self.updates.state().status == "off" { Ok(()) } else { self.updates.check(&self.app, &changed).await }
                    },
                    self.environment.check(),
                );
                app.and(environment)?;
                Ok(Value::Null)
            }
            "installUpdate" => {
                if self.updates.state().status != "ready" {
                    return Err("There’s no update ready".into());
                }
                tauri::async_runtime::spawn(self.clone().quit(true));
                Ok(Value::Null)
            }
            _ => Err(format!("No such call: {name}")),
        }
    }

    /// Installs what's missing (the environment, these harnesses), or the newer version (`upgrade`),
    /// then makes sure the supervisor runs, with what's installed
    async fn install(&self, wanted: Vec<String>, upgrade: bool) -> Result<(), String> {
        let _one_at_a_time = self.environment.lock.lock().await;
        if !upgrade && self.environment.has(&wanted) {
            drop(_one_at_a_time);
            return self.start_supervisor().await;
        }
        let result = self.install_locked(&wanted, upgrade).await;
        if let Err(error) = &result {
            self.environment.log(&format!("Failed: {error}"));
        }
        self.environment.reset_state(result.as_ref().err().cloned());
        drop(_one_at_a_time);
        // Whatever happened, the servers run on whatever's installed
        if self.environment.installed().is_some() {
            self.crashes.store(0, Ordering::SeqCst);
            let started = self.start_supervisor().await;
            result.clone().and(started)?;
        }
        result
    }

    async fn install_locked(&self, wanted: &[String], upgrade: bool) -> Result<(), String> {
        let installed = self.environment.installed();
        let mut harnesses: Vec<String> = wanted.iter().filter(|harness| !installed.as_ref().is_some_and(|installed| installed.harnesses.contains(harness))).cloned().collect();
        if installed.is_none() || upgrade {
            let (manifest, url) = self.environment.fetch_manifest().await?;
            let newer = installed.as_ref().is_none_or(|installed| installed.version != manifest.version);
            if newer {
                let staged = self.environment.stage(manifest, url).await?;
                // The servers stop while the new version goes in, and start again on it
                self.supervisor.stop().await;
                self.environment.swap(staged)?;
                if upgrade {
                    // At the versions that go with the new one
                    harnesses = self.environment.installed_harnesses();
                    harnesses.extend(wanted.iter().filter(|harness| !harnesses.contains(harness)).cloned().collect::<Vec<_>>());
                }
            }
        }
        self.environment.install_harnesses(&harnesses).await
    }

    async fn start_supervisor(&self) -> Result<(), String> {
        if self.environment.installed().is_none() {
            return Ok(());
        }
        let harnesses = self.environment.installed_harnesses();
        if self.supervisor.running().await {
            self.supervisor.call("setInstalled", json!([harnesses])).await?;
            return Ok(());
        }
        let account = self.account.lock().unwrap().clone();
        self.supervisor.start(&harnesses, account).await
    }

    /// The supervisor, started if need be, for a call that needs one
    async fn supervisor_for(&self, call: &str) -> Result<(), String> {
        if self.environment.installed().is_none() {
            return Err(match call {
                "startServer" => "Install the local environment first: servers run on it".into(),
                _ => "The local environment isn’t installed".into(),
            });
        }
        self.start_supervisor().await
    }

    async fn supervisor_crashed(self: Arc<Self>) {
        if self.quitting.load(Ordering::SeqCst) {
            return;
        }
        let crashes = self.crashes.fetch_add(1, Ordering::SeqCst) + 1;
        self.environment.log(&format!("The supervisor stopped unexpectedly ({crashes})"));
        if crashes > MAX_CRASHES {
            self.environment.reset_state(Some(format!("The local environment keeps stopping: see {}", self.paths.log().display())));
            return;
        }
        tokio::time::sleep(Duration::from_secs(3 * u64::from(crashes))).await;
        if !self.quitting.load(Ordering::SeqCst) {
            if let Err(error) = self.start_supervisor().await {
                self.environment.log(&format!("Couldn’t start it again: {error}"));
            }
        }
    }

    /// Removing a server without the environment there: its settings and data go (it has no containers running)
    fn forget(&self, id: &str) -> Result<(), String> {
        let mut saved = self.saved();
        if let Some(servers) = saved["servers"].as_array_mut() {
            servers.retain(|server| server["id"].as_str() != Some(id));
        }
        std::fs::write(self.paths.servers(), format!("{}\n", serde_json::to_string_pretty(&saved).unwrap_or_default())).map_err(|error| error.to_string())?;
        if !id.is_empty() && !id.contains('/') && !id.contains("..") {
            let _ = std::fs::remove_dir_all(self.paths.data.join("servers").join(id));
        }
        self.changed();
        Ok(())
    }

    async fn choose_folder(&self, start: Option<&str>) -> Option<String> {
        let (sender, chosen) = tokio::sync::oneshot::channel();
        let mut dialog = self.app.dialog().file();
        if let Some(start) = start.filter(|start| !start.is_empty()) {
            dialog = dialog.set_directory(start);
        }
        if let Some(window) = self.app.get_webview_window("main") {
            dialog = dialog.set_parent(&window);
        }
        dialog.pick_folder(move |folder| {
            let _ = sender.send(folder);
        });
        let folder = chosen.await.ok().flatten()?;
        folder.into_path().ok().map(|path| path.display().to_string())
    }

    /// Stops the servers (and their threads), then quits; with an update downloaded, it goes in
    /// first, and `restart` starts the new version
    async fn quit(self: Arc<Self>, restart: bool) {
        if self.quitting.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Some(tray) = self.app.tray_by_id("main") {
            let _ = tray.set_tooltip(Some("Patisserie — stopping servers…"));
        }
        self.supervisor.stop().await;
        let updated = self.updates.install().unwrap_or_else(|error| {
            eprintln!("Couldn’t install the update: {error}");
            false
        });
        if restart && updated {
            self.app.restart();
        }
        self.app.exit(0);
    }

    fn update_tray(&self) {
        let Some(tray) = self.app.tray_by_id("main") else { return };
        let state = self.state();
        let servers = state["servers"].as_array().cloned().unwrap_or_default();
        let update = self.updates.state();
        let shows = json!([servers.iter().map(|server| [&server["id"], &server["name"], &server["status"], &server["activity"]]).collect::<Vec<_>>(), update.status, update.version]).to_string();
        {
            let mut last = self.tray_shows.lock().unwrap();
            if *last == shows {
                return;
            }
            *last = shows;
        }
        match self.tray_menu(&servers, &update) {
            Ok(menu) => {
                let _ = tray.set_menu(Some(menu));
            }
            Err(error) => eprintln!("Couldn’t build the tray menu: {error}"),
        }
        let running = servers.iter().filter(|server| server["status"] == "running").count();
        let _ = tray.set_tooltip(Some(format!("Patisserie — {running} of {} servers running", servers.len())));
    }

    fn tray_menu(&self, servers: &[Value], update: &updates::UpdateState) -> tauri::Result<Menu<tauri::Wry>> {
        let app = &self.app;
        let menu = Menu::new(app)?;
        menu.append(&MenuItem::with_id(app, "open", "Open Patisserie", true, None::<&str>)?)?;
        menu.append(&PredefinedMenuItem::separator(app)?)?;
        if update.status == "ready" {
            let label = format!("Restart to update to {}", update.version.clone().unwrap_or_default());
            menu.append(&MenuItem::with_id(app, "install-update", label, true, None::<&str>)?)?;
            menu.append(&PredefinedMenuItem::separator(app)?)?;
        }
        if servers.is_empty() {
            menu.append(&MenuItem::new(app, "No servers on this computer", false, None::<&str>)?)?;
        }
        for server in servers {
            let id = server["id"].as_str().unwrap_or_default();
            let status = server["status"].as_str().unwrap_or("stopped");
            let words = server["activity"].as_str().map(str::to_string).unwrap_or_else(|| status_words(status).to_string());
            let toggle = if matches!(status, "running" | "starting") {
                MenuItem::with_id(app, format!("stop:{id}"), "Stop", true, None::<&str>)?
            } else {
                MenuItem::with_id(app, format!("start:{id}"), "Start", status != "stopping", None::<&str>)?
            };
            let workspace = MenuItem::with_id(app, format!("workspace:{id}"), "Open workspace", true, None::<&str>)?;
            let items: [&dyn IsMenuItem<tauri::Wry>; 2] = [&toggle, &workspace];
            menu.append(&Submenu::with_items(app, format!("{} — {words}", server["name"].as_str().unwrap_or_default()), true, &items)?)?;
        }
        menu.append(&PredefinedMenuItem::separator(app)?)?;
        let running = servers.iter().any(|server| matches!(server["status"].as_str(), Some("running" | "starting")));
        menu.append(&MenuItem::with_id(app, "quit", if running { "Quit (stops servers and their threads)" } else { "Quit" }, true, None::<&str>)?)?;
        Ok(menu)
    }

    fn on_menu(self: Arc<Self>, id: &str) {
        let (action, server) = id.split_once(':').unwrap_or((id, ""));
        let server = server.to_string();
        match action {
            "open" => show_window(&self.app),
            "quit" => {
                tauri::async_runtime::spawn(self.quit(false));
            }
            "install-update" => {
                tauri::async_runtime::spawn(self.quit(true));
            }
            "start" | "stop" => {
                let call = if action == "start" { "startServer" } else { "stopServer" };
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = self.clone().call(call, vec![json!(server)]).await {
                        self.app.dialog().message(error).title("Patisserie").show(|_| {});
                    }
                });
            }
            "workspace" => {
                let state = self.state();
                let workspace = state["servers"].as_array().and_then(|servers| servers.iter().find(|entry| entry["id"] == server.as_str())).and_then(|entry| entry["workspace"].as_str());
                if let Some(workspace) = workspace {
                    let _ = tauri_plugin_opener::open_path(workspace, None::<&str>);
                }
            }
            _ => {}
        }
    }

    /// The app's updates and the environment's, shortly after starting and every few hours
    fn check_periodically(self: Arc<Self>) {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(FIRST_CHECK).await;
            loop {
                let changed = || self.changed();
                if self.updates.state().status != "off" {
                    let _ = self.updates.check(&self.app, &changed).await;
                }
                if let Err(error) = self.environment.check().await {
                    self.environment.log(&format!("Couldn’t check for a newer environment: {error}"));
                }
                tokio::time::sleep(CHECK_EVERY).await;
            }
        });
    }
}

fn status_words(status: &str) -> &'static str {
    match status {
        "starting" => "Starting…",
        "running" => "Running",
        "stopping" => "Stopping…",
        "error" => "Stopped (error)",
        _ => "Stopped",
    }
}

fn harness_list(value: &Value) -> Result<Vec<String>, String> {
    let Some(list) = value.as_array() else { return Err("Expected a list of harnesses".into()) };
    list.iter()
        .map(|harness| match harness.as_str() {
            Some(harness) if HARNESSES.contains(&harness) => Ok(harness.to_string()),
            _ => Err(format!("{harness} isn’t a harness: {} are", HARNESSES.join(", "))),
        })
        .collect()
}

#[tauri::command]
async fn desktop_call(desktop: State<'_, Arc<Desktop>>, name: String, args: Vec<Value>) -> Result<Value, String> {
    desktop.inner().clone().call(&name, args).await
}

fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    if let Err(error) = create_window(app) {
        eprintln!("Couldn’t open the window: {error}");
    }
}

/// The web app the window shows: the hosted one, not a copy inside the app, so it's always the
/// current one. PATISSERIE_WEB_URL when the app runs (a local `vite` in development, say), else the
/// one built in (the same variable when it was built), else the hosted app: the published one
/// (https://patisserie.sugarcoat.sh) in a release build, the development server in a debug build
pub(crate) fn web_url() -> Url {
    const HOSTED: &str = if cfg!(debug_assertions) { "https://www.patisserie.harvmaster.com/" } else { "https://patisserie.sugarcoat.sh/" };
    let configured = std::env::var("PATISSERIE_WEB_URL").ok().filter(|url| !url.trim().is_empty()).or(option_env!("PATISSERIE_WEB_URL").map(str::to_string));
    configured
        .and_then(|url| match Url::parse(url.trim()) {
            Ok(url) if matches!(url.scheme(), "http" | "https") => Some(url),
            _ => {
                eprintln!("PATISSERIE_WEB_URL isn’t an http(s) URL ({url}): using {HOSTED}");
                None
            }
        })
        .unwrap_or_else(|| Url::parse(HOSTED).expect("a URL"))
}

/// The web app itself: anything else opens in the browser. macOS and Linux ask about its frames too,
/// and about:srcdoc is one it filled itself: a page an agent shows in the conversation
fn is_app(url: &Url, web: &Url) -> bool {
    url.origin() == web.origin() || matches!(url.as_str(), "about:blank" | "about:srcdoc")
}

/// Only the web app's origin may call the app (desktop_call) and hear its state: the bridge's
/// calls, nothing else. Tauri refuses any command from a remote page that no capability grants
fn allow_web_app(app: &AppHandle) -> tauri::Result<()> {
    app.add_capability(
        tauri::ipc::CapabilityBuilder::new("web-app")
            .remote(web_url().origin().ascii_serialization())
            .window("main")
            .permission("allow-desktop-call")
            .permission("core:event:allow-listen")
            .permission("core:event:allow-unlisten"),
    )
}

fn open_elsewhere(url: &Url) {
    if matches!(url.scheme(), "http" | "https") {
        let _ = tauri_plugin_opener::open_url(url.as_str(), None::<&str>);
    }
}

fn create_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let web = web_url();
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(web.clone()))
        .title("Patisserie")
        .inner_size(1280.0, 860.0)
        .min_inner_size(380.0, 500.0)
        .background_color(tauri::window::Color(10, 10, 10, 255))
        .initialization_script(include_str!("bridge.js"))
        // Files dropped on the window go to the page (the composer takes them as attachments):
        // Tauri's own drop handling would take them first, and the page would never see them
        .disable_drag_drop_handler()
        // Links to elsewhere open in the browser
        .on_navigation(move |url| {
            if is_app(url, &web) {
                return true;
            }
            open_elsewhere(url);
            false
        })
        .on_new_window(|url, _features| {
            open_elsewhere(&url);
            NewWindowResponse::Deny
        })
        .build()?;

    // Closing the window doesn't quit: the servers live on in the tray
    let hide = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = hide.hide();
        }
    });

    #[cfg(target_os = "linux")]
    allow_webrtc(&window)?;
    Ok(window)
}

/// WebKitGTK leaves WebRTC (how the app reaches servers) and the microphone (dictation) off
#[cfg(target_os = "linux")]
fn allow_webrtc(window: &WebviewWindow) -> tauri::Result<()> {
    window.with_webview(|webview| {
        use webkit2gtk::glib::prelude::Cast;
        use webkit2gtk::{PermissionRequestExt, SettingsExt, UserMediaPermissionRequest, WebViewExt};
        let view = webview.inner();
        if let Some(settings) = view.settings() {
            settings.set_enable_webrtc(true);
            settings.set_enable_media_stream(true);
        }
        view.connect_permission_request(|_, request| {
            if request.downcast_ref::<UserMediaPermissionRequest>().is_some() {
                request.allow();
                return true;
            }
            false
        });
    })
}

fn create_tray(app: &AppHandle) -> tauri::Result<()> {
    let icon = if cfg!(target_os = "macos") { Image::from_bytes(include_bytes!("../../assets/trayTemplate@2x.png"))? } else { Image::from_bytes(include_bytes!("../../assets/tray.png"))? };
    let menu = Menu::with_items(app, &[&MenuItem::with_id(app, "open", "Open Patisserie", true, None::<&str>)?])?;
    TrayIconBuilder::with_id("main")
        .icon(icon)
        .icon_as_template(cfg!(target_os = "macos"))
        .tooltip("Patisserie")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_window(tray.app_handle());
            }
        })
        .on_menu_event(|app, event| {
            if let Some(desktop) = app.try_state::<Arc<Desktop>>() {
                desktop.inner().clone().on_menu(event.id().as_ref());
            }
        })
        .build(app)?;
    Ok(())
}

pub fn run() {
    shell_path::adopt();

    let mut builder = tauri::Builder::default()
        // First: a second start just shows this one's window
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_window(app)))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());
    // Only in builds made to update themselves: the plugin needs its settings (tools/dist.mjs adds them)
    if option_env!("PATISSERIE_UPDATE_PUBKEY").is_some_and(|key| !key.is_empty()) {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }

    let app = builder
        .invoke_handler(tauri::generate_handler![desktop_call])
        .setup(|app| {
            let desktop = Desktop::new(app.handle())?;
            app.manage(desktop.clone());
            create_tray(app.handle())?;
            allow_web_app(app.handle())?;
            create_window(app.handle())?;
            desktop.update_tray();
            // Servers set to start with the app start with the supervisor
            let starting = desktop.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = starting.start_supervisor().await {
                    starting.environment.reset_state(Some(error));
                }
            });
            desktop.check_periodically();
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("the app to build");

    app.run(|app, event| match event {
        // Quitting (the menu, ⌘Q) stops the servers first
        RunEvent::ExitRequested { api, .. } => {
            let desktop = app.state::<Arc<Desktop>>().inner().clone();
            if !desktop.quitting.load(Ordering::SeqCst) {
                api.prevent_exit();
                tauri::async_runtime::spawn(desktop.quit(false));
            }
        }
        // macOS: the Dock icon, clicked with no window showing
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show_window(app),
        _ => {}
    });
}
