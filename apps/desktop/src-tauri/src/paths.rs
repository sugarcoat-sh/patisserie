use std::path::{Path, PathBuf};

/// Where the app keeps things. `data` is the folder the Electron app used (its userData), so servers
/// set up before carry over: servers.json, each server's keys and state, the harness cache
#[derive(Clone)]
pub struct Paths {
    pub data: PathBuf,
    /// The local environment: Node, the package, what's installed
    pub environment: PathBuf,
}

impl Paths {
    /// `config_dir`: ~/.config on Linux, ~/Library/Application Support on macOS
    pub fn new(config_dir: &Path) -> Self {
        let data = config_dir.join("Patisserie");
        Self { environment: data.join("environment"), data }
    }

    pub fn node_dir(&self) -> PathBuf {
        self.environment.join("node")
    }

    pub fn node(&self) -> PathBuf {
        self.node_dir().join("bin").join("node")
    }

    /// The package: the supervisor, the orchestrator, meshd, the thread image's build folder
    pub fn package(&self) -> PathBuf {
        self.environment.join("package")
    }

    pub fn supervisor(&self) -> PathBuf {
        self.package().join("supervisor.mjs")
    }

    /// What's installed: versions, harnesses, and the manifest they came from
    pub fn installed(&self) -> PathBuf {
        self.environment.join("installed.json")
    }

    /// Installing's and the supervisor's own output
    pub fn log(&self) -> PathBuf {
        self.environment.join("environment.log")
    }

    /// Harness CLIs (an npm folder), shared with meshd (MESHD_HARNESS_DIR)
    pub fn harnesses(&self) -> PathBuf {
        self.data.join("harnesses")
    }

    pub fn servers(&self) -> PathBuf {
        self.data.join("servers.json")
    }

    /// PATH for the environment's programs: its Node first, so `node` and `npm` are its own
    pub fn path_with_node(&self) -> String {
        let node_bin = self.node_dir().join("bin");
        match std::env::var("PATH") {
            Ok(path) if !path.is_empty() => format!("{}:{}", node_bin.display(), path),
            _ => node_bin.display().to_string(),
        }
    }
}
