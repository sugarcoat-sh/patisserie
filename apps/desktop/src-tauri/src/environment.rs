//! The local environment: what servers on this computer run on, downloaded and installed by the app
//! when the user first adds one, rather than shipped with it. From a feed (a folder on the web, or on
//! disk in development) holding a manifest; tools/environment.mjs builds both and says what's in them.
//!
//!   <data>/environment/node/          Node.js, from nodejs.org (checked against the manifest)
//!   <data>/environment/package/       the supervisor, orchestrator and meshd, `npm install`ed here
//!   <data>/environment/installed.json what's installed, and the manifest it came from
//!   <data>/harnesses/                 the harnesses picked, an npm folder meshd also installs into
//!
//! Installing is additive and one at a time: the base when it's missing, then whichever harnesses
//! asked for aren't there yet. A new version is staged beside the old one and swapped in, so a failed
//! update leaves the old one working. Stopping and starting the supervisor around the swap is the
//! caller's (lib.rs).

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use url::Url;

use crate::paths::Paths;

pub const HARNESSES: [&str; 4] = ["claude", "codex", "pi", "antigravity"];

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Manifest {
    pub version: String,
    pub package: Download,
    pub node: NodeRelease,
    /// Each harness: the npm packages (with versions) installing it means
    pub harnesses: BTreeMap<String, Vec<String>>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Download {
    /// Relative to the manifest, or absolute
    pub url: String,
    pub sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct NodeRelease {
    pub version: String,
    /// By "<os>-<arch>", as Node names them: darwin-arm64, linux-x64…
    pub platforms: BTreeMap<String, Download>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Installed {
    pub version: String,
    pub node: String,
    pub harnesses: Vec<String>,
    /// The manifest the base came from: the harness versions that go with it
    pub manifest: Manifest,
    /// Where it came from, to resolve the manifest's relative URLs
    pub manifest_url: String,
}

/// What the web app sees (EnvironmentState in src/shared/api.ts)
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentState {
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub harnesses: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub update: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unavailable: Option<String>,
}

/// A base downloaded and unpacked beside the installed one, ready to swap in
pub struct Staged {
    manifest: Manifest,
    manifest_url: Url,
    node: Option<PathBuf>,
    package: PathBuf,
}

pub struct Environment {
    paths: Paths,
    feed: Result<Url>,
    client: reqwest::Client,
    state: Mutex<EnvironmentState>,
    on_change: Arc<dyn Fn() + Send + Sync>,
    /// One install at a time
    pub lock: tokio::sync::Mutex<()>,
}

pub type Result<T> = std::result::Result<T, String>;

impl Environment {
    pub fn new(paths: Paths, on_change: Arc<dyn Fn() + Send + Sync>) -> Self {
        let feed = feed();
        let client = reqwest::Client::builder()
            .user_agent(concat!("Patisserie/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(30))
            .build()
            .expect("an HTTP client");
        let environment = Self { paths, feed, client, state: Mutex::new(EnvironmentState::default()), on_change, lock: tokio::sync::Mutex::new(()) };
        environment.reset_state(None);
        environment
    }

    pub fn state(&self) -> EnvironmentState {
        self.state.lock().unwrap().clone()
    }

    pub fn installed(&self) -> Option<Installed> {
        let installed: Installed = serde_json::from_slice(&fs::read(self.paths.installed()).ok()?).ok()?;
        (self.paths.node().exists() && self.paths.supervisor().exists()).then_some(installed)
    }

    pub fn installed_harnesses(&self) -> Vec<String> {
        self.installed().map(|installed| installed.harnesses).unwrap_or_default()
    }

    /// Is everything `wanted` already there?
    pub fn has(&self, wanted: &[String]) -> bool {
        self.installed().is_some_and(|installed| wanted.iter().all(|harness| installed.harnesses.contains(harness)))
    }

    /// The state from what's on disk, keeping an update found earlier; `error` from what just failed
    pub fn reset_state(&self, error: Option<String>) {
        let installed = self.installed();
        let mut state = self.state.lock().unwrap();
        let update = state.update.clone().filter(|update| installed.as_ref().is_some_and(|installed| &installed.version != update));
        *state = EnvironmentState {
            status: match (&installed, &error) {
                (Some(_), _) => "ready",
                (None, Some(_)) => "error",
                (None, None) => "missing",
            },
            version: installed.as_ref().map(|installed| installed.version.clone()),
            harnesses: installed.map(|installed| installed.harnesses).unwrap_or_default(),
            error,
            update,
            unavailable: self.feed.as_ref().err().cloned(),
            ..Default::default()
        };
        drop(state);
        (self.on_change)();
    }

    fn set(&self, change: impl FnOnce(&mut EnvironmentState)) {
        change(&mut self.state.lock().unwrap());
        (self.on_change)();
    }

    fn step(&self, step: &str) {
        self.log(&format!("— {step}"));
        self.set(|state| {
            state.status = "installing";
            state.step = Some(step.to_string());
            state.progress = None;
            state.error = None;
        });
    }

    pub async fn fetch_manifest(&self) -> Result<(Manifest, Url)> {
        let url = manifest_url(self.feed.as_ref().map_err(Clone::clone)?);
        let bytes = self.fetch(&url).await.map_err(|error| format!("Couldn’t get the environment’s manifest ({url}): {error}"))?;
        let manifest: Manifest = serde_json::from_slice(&bytes).map_err(|error| format!("The environment’s manifest ({url}) isn’t valid: {error}"))?;
        Ok((manifest, url))
    }

    /// Looks for a newer version: one the feed has that isn't the one installed
    pub async fn check(&self) -> Result<()> {
        let Some(installed) = self.installed() else { return Ok(()) };
        let (manifest, _) = self.fetch_manifest().await?;
        let update = (manifest.version != installed.version).then_some(manifest.version);
        self.set(|state| state.update = update);
        Ok(())
    }

    /// Downloads and unpacks the base (Node if its version changed, and the package) beside what's installed
    pub async fn stage(&self, manifest: Manifest, manifest_url: Url) -> Result<Staged> {
        fs::create_dir_all(&self.paths.environment).map_err(|error| error.to_string())?;
        let installed = self.installed();
        let downloads = self.paths.environment.join("downloads");
        let _ = fs::remove_dir_all(&downloads);
        fs::create_dir_all(&downloads).map_err(|error| error.to_string())?;

        let node = if installed.as_ref().is_some_and(|installed| installed.node == manifest.node.version) && self.paths.node().exists() {
            None
        } else {
            let platform = platform();
            let release = manifest.node.platforms.get(&platform).ok_or_else(|| format!("The environment has no Node.js for {platform}"))?;
            self.step(&format!("Downloading Node.js {}", manifest.node.version));
            let archive = downloads.join("node.tar.gz");
            self.download(&resolve(&manifest_url, &release.url)?, &release.sha256, &archive).await?;
            self.step(&format!("Unpacking Node.js {}", manifest.node.version));
            let staged = self.paths.environment.join("node.new");
            extract(&archive, &staged).await?;
            Some(staged)
        };

        self.step(&format!("Downloading the environment ({})", manifest.version));
        let archive = downloads.join("package.tgz");
        self.download(&resolve(&manifest_url, &manifest.package.url)?, &manifest.package.sha256, &archive).await?;
        let package = self.paths.environment.join("package.new");
        extract(&archive, &package).await?;

        self.step("Installing the environment’s dependencies");
        let node_dir = node.clone().unwrap_or_else(|| self.paths.node_dir());
        self.npm(&node_dir, &package, &["install", "--omit=dev", "--no-audit", "--no-fund", "--no-package-lock"]).await?;
        let _ = fs::remove_dir_all(&downloads);
        Ok(Staged { manifest, manifest_url, node, package })
    }

    /// Puts a staged base in place of the installed one. The supervisor must be stopped
    pub fn swap(&self, staged: Staged) -> Result<Installed> {
        let replace = |from: &Path, to: &Path| -> std::io::Result<()> {
            let old = to.with_extension("old");
            let _ = fs::remove_dir_all(&old);
            if to.exists() {
                fs::rename(to, &old)?;
            }
            fs::rename(from, to)?;
            let _ = fs::remove_dir_all(&old);
            Ok(())
        };
        if let Some(node) = &staged.node {
            replace(node, &self.paths.node_dir()).map_err(|error| format!("Couldn’t put Node.js in place: {error}"))?;
        }
        replace(&staged.package, &self.paths.package()).map_err(|error| format!("Couldn’t put the environment in place: {error}"))?;
        let harnesses = self.installed().map(|installed| installed.harnesses).unwrap_or_default();
        let installed = Installed {
            version: staged.manifest.version.clone(),
            node: staged.manifest.node.version.clone(),
            harnesses,
            manifest: staged.manifest,
            manifest_url: staged.manifest_url.to_string(),
        };
        self.save(&installed)?;
        Ok(installed)
    }

    /// Installs these harnesses (again, at the installed manifest's versions, if they're there)
    pub async fn install_harnesses(&self, harnesses: &[String]) -> Result<()> {
        if harnesses.is_empty() {
            return Ok(());
        }
        let mut installed = self.installed().ok_or("The environment isn’t installed")?;
        let mut packages = Vec::new();
        for harness in harnesses {
            let wanted = installed.manifest.harnesses.get(harness).ok_or_else(|| format!("This environment doesn’t have {harness}"))?;
            packages.extend(wanted.iter().cloned());
        }
        let dir = self.paths.harnesses();
        fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
        if !dir.join("package.json").exists() {
            fs::write(dir.join("package.json"), "{ \"private\": true }\n").map_err(|error| error.to_string())?;
        }
        // A harness with no npm packages (the Antigravity CLI) is installed by its server, with its
        // maker's own installer, the first time it's used: there's nothing to download here
        if !packages.is_empty() {
            self.step(&format!("Installing {}", harnesses.iter().map(|harness| display_name(harness)).collect::<Vec<_>>().join(" and ")));
            let mut args = vec!["install", "--no-audit", "--no-fund"];
            args.extend(packages.iter().map(String::as_str));
            self.npm(&self.paths.node_dir(), &dir, &args).await?;
        }
        for harness in harnesses {
            if !installed.harnesses.contains(harness) {
                installed.harnesses.push(harness.clone());
            }
        }
        installed.harnesses.sort_by_key(|harness| HARNESSES.iter().position(|known| known == harness));
        self.save(&installed)
    }

    fn save(&self, installed: &Installed) -> Result<()> {
        let json = serde_json::to_vec_pretty(installed).map_err(|error| error.to_string())?;
        fs::write(self.paths.installed(), json).map_err(|error| format!("Couldn’t save what’s installed: {error}"))
    }

    async fn npm(&self, node_dir: &Path, cwd: &Path, args: &[&str]) -> Result<()> {
        let node = node_dir.join("bin").join("node");
        let npm = node_dir.join("lib").join("node_modules").join("npm").join("bin").join("npm-cli.js");
        let path = format!("{}:{}", node_dir.join("bin").display(), std::env::var("PATH").unwrap_or_default());
        self.log(&format!("$ npm {} (in {})", args.join(" "), cwd.display()));
        let output = Command::new(&node)
            .arg(&npm)
            .args(args)
            .current_dir(cwd)
            .env("PATH", path)
            .env("npm_config_update_notifier", "false")
            .env("npm_config_fund", "false")
            .stdin(std::process::Stdio::null())
            .kill_on_drop(true)
            .output()
            .await
            .map_err(|error| format!("Couldn’t run npm: {error}"))?;
        self.log(&String::from_utf8_lossy(&output.stdout));
        self.log(&String::from_utf8_lossy(&output.stderr));
        if output.status.success() {
            return Ok(());
        }
        let stderr = String::from_utf8_lossy(&output.stderr);
        let tail: Vec<&str> = stderr.lines().filter(|line| !line.trim().is_empty()).collect();
        Err(format!("npm {} failed: {}", args[0], tail[tail.len().saturating_sub(6)..].join("\n")))
    }

    /// Downloads to `to`, checking its SHA-256, with progress in the state
    async fn download(&self, url: &Url, sha256: &str, to: &Path) -> Result<()> {
        self.log(&format!("  {url}"));
        let mut hasher = Sha256::new();
        if url.scheme() == "file" {
            let from = url.to_file_path().map_err(|_| format!("Not a file: {url}"))?;
            let bytes = tokio::fs::read(&from).await.map_err(|error| format!("{}: {error}", from.display()))?;
            hasher.update(&bytes);
            tokio::fs::write(to, &bytes).await.map_err(|error| error.to_string())?;
        } else {
            let response = self.client.get(url.clone()).send().await.and_then(|response| response.error_for_status()).map_err(|error| format!("Couldn’t download {url}: {error}"))?;
            let total = response.content_length();
            let mut file = tokio::fs::File::create(to).await.map_err(|error| error.to_string())?;
            let mut stream = response.bytes_stream();
            let mut received: u64 = 0;
            let mut reported = Instant::now();
            while let Some(chunk) = stream.next().await {
                let chunk = chunk.map_err(|error| format!("The download of {url} broke off: {error}"))?;
                hasher.update(&chunk);
                file.write_all(&chunk).await.map_err(|error| error.to_string())?;
                received += chunk.len() as u64;
                if let Some(total) = total.filter(|total| *total > 0) {
                    if reported.elapsed() > Duration::from_millis(150) {
                        reported = Instant::now();
                        let percent = (received * 100 / total).min(100) as u8;
                        self.set(|state| state.progress = Some(percent));
                    }
                }
            }
            file.flush().await.map_err(|error| error.to_string())?;
        }
        let actual = hex::encode(hasher.finalize());
        if !actual.eq_ignore_ascii_case(sha256) {
            return Err(format!("{url} isn’t what the manifest says it should be (SHA-256 {actual}, not {sha256})"));
        }
        Ok(())
    }

    async fn fetch(&self, url: &Url) -> std::result::Result<Vec<u8>, String> {
        if url.scheme() == "file" {
            let path = url.to_file_path().map_err(|_| "not a file path".to_string())?;
            return tokio::fs::read(&path).await.map_err(|error| error.to_string());
        }
        let response = self.client.get(url.clone()).timeout(Duration::from_secs(60)).send().await.and_then(|response| response.error_for_status()).map_err(|error| error.to_string())?;
        response.bytes().await.map(|bytes| bytes.to_vec()).map_err(|error| error.to_string())
    }

    pub fn log(&self, text: &str) {
        if text.trim().is_empty() {
            return;
        }
        let _ = fs::create_dir_all(&self.paths.environment);
        if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(self.paths.log()) {
            let _ = writeln!(file, "{}", text.trim_end());
        }
    }
}

pub fn display_name(harness: &str) -> &str {
    match harness {
        "claude" => "Claude Code",
        "codex" => "Codex",
        "pi" => "pi",
        "antigravity" => "Antigravity",
        other => other,
    }
}

/// Where the environment comes from: PATISSERIE_ENVIRONMENT_FEED when the app runs, else the one
/// built in (the same variable when it was built), else, in development, tools/environment.mjs's output
fn feed() -> std::result::Result<Url, String> {
    let configured = std::env::var("PATISSERIE_ENVIRONMENT_FEED").ok().filter(|feed| !feed.trim().is_empty()).or(option_env!("PATISSERIE_ENVIRONMENT_FEED").map(str::to_string));
    if let Some(feed) = configured {
        let feed = feed.trim();
        if feed.starts_with('/') {
            return Url::from_directory_path(feed).map_err(|_| format!("PATISSERIE_ENVIRONMENT_FEED isn’t a folder: {feed}"));
        }
        return Url::parse(feed).map_err(|error| format!("PATISSERIE_ENVIRONMENT_FEED isn’t a URL ({feed}): {error}"));
    }
    if cfg!(debug_assertions) {
        let built = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().join("build").join("environment");
        return Url::from_directory_path(built).map_err(|_| "No environment feed".to_string());
    }
    Err("This build has nowhere to download the local environment from".into())
}

/// The feed is a folder (manifest.json in it) or the manifest itself
fn manifest_url(feed: &Url) -> Url {
    if feed.path().ends_with(".json") {
        return feed.clone();
    }
    let mut folder = feed.clone();
    if !folder.path().ends_with('/') {
        folder.set_path(&format!("{}/", folder.path()));
    }
    folder.join("manifest.json").expect("a URL")
}

fn resolve(manifest: &Url, url: &str) -> Result<Url> {
    manifest.join(url).map_err(|error| format!("A bad URL in the manifest ({url}): {error}"))
}

/// This computer, as Node names platforms
pub fn platform() -> String {
    let os = if cfg!(target_os = "macos") { "darwin" } else { std::env::consts::OS };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    };
    format!("{os}-{arch}")
}

/// Unpacks a .tar.gz into `to` (replacing it), without its top folder (node-v…/, package/)
async fn extract(archive: &Path, to: &Path) -> Result<()> {
    let (archive, to) = (archive.to_path_buf(), to.to_path_buf());
    tokio::task::spawn_blocking(move || extract_sync(&archive, &to).map_err(|error| format!("Couldn’t unpack {}: {error}", archive.display())))
        .await
        .map_err(|error| error.to_string())?
}

fn extract_sync(archive: &Path, to: &Path) -> std::io::Result<()> {
    let _ = fs::remove_dir_all(to);
    fs::create_dir_all(to)?;
    let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(fs::File::open(archive)?));
    tar.set_preserve_permissions(true);
    tar.set_overwrite(true);
    for entry in tar.entries()? {
        let mut entry = entry?;
        let kind = entry.header().entry_type();
        if kind.is_pax_global_extensions() || kind.is_pax_local_extensions() || kind.is_gnu_longname() || kind.is_gnu_longlink() {
            continue;
        }
        let path = entry.path()?.into_owned();
        let inner: PathBuf = path.components().skip(1).collect();
        if inner.as_os_str().is_empty() {
            continue;
        }
        if inner.components().any(|component| !matches!(component, Component::Normal(_))) {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, format!("an unsafe path: {}", path.display())));
        }
        let target = to.join(&inner);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        entry.unpack(&target)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_urls() {
        let folder = Url::parse("https://example.com/patisserie/environment").unwrap();
        assert_eq!(manifest_url(&folder).as_str(), "https://example.com/patisserie/environment/manifest.json");
        let manifest = Url::parse("https://example.com/env/stable.json").unwrap();
        assert_eq!(manifest_url(&manifest), manifest);
        assert_eq!(resolve(&manifest, "meshd-1.tgz").unwrap().as_str(), "https://example.com/env/meshd-1.tgz");
        assert_eq!(resolve(&manifest, "https://nodejs.org/dist/x.tar.gz").unwrap().as_str(), "https://nodejs.org/dist/x.tar.gz");
    }
}
