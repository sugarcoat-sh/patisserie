use std::time::Duration;

use serde_json::{json, Value};
use tokio::process::Command;

/// Which ways of running threads this computer has (as apps/orchestrator/src/runtimes/detect.ts
/// says it): here, so the installer can offer them before there's anything installed
pub async fn detect() -> Value {
    let (apple, docker) = tokio::join!(apple(), docker());
    json!([apple, docker, { "id": "host", "available": true }])
}

async fn apple() -> Value {
    if !cfg!(target_os = "macos") {
        return unavailable("apple", "Only on macOS");
    }
    if !apple_capable() {
        return unavailable("apple", "Needs macOS 26 or later on Apple silicon");
    }
    match run("container", &["--version"]).await {
        Ok(version) => json!({ "id": "apple", "available": true, "version": version.trim() }),
        Err(_) => unavailable("apple", "The container tool isn’t installed"),
    }
}

async fn docker() -> Value {
    match run("docker", &["version", "--format", "{{.Server.Version}}"]).await {
        Ok(version) => json!({ "id": "docker", "available": true, "version": version.trim() }),
        Err(missing) => unavailable("docker", if missing { "Docker isn’t installed" } else { "Docker is installed but not running" }),
    }
}

fn unavailable(id: &str, reason: &str) -> Value {
    json!({ "id": id, "available": false, "reason": reason })
}

/// Apple's containers need macOS 26 (Darwin 25) on Apple silicon
fn apple_capable() -> bool {
    if !cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        return false;
    }
    let release = std::process::Command::new("uname").arg("-r").output().map(|output| String::from_utf8_lossy(&output.stdout).into_owned()).unwrap_or_default();
    release.split('.').next().and_then(|major| major.trim().parse::<u32>().ok()).is_some_and(|major| major >= 25)
}

/// stdout when it succeeds; Err(true) when the program isn't there at all
async fn run(program: &str, args: &[&str]) -> Result<String, bool> {
    let output = Command::new(program).args(args).kill_on_drop(true).output();
    match tokio::time::timeout(Duration::from_secs(15), output).await {
        Ok(Ok(output)) if output.status.success() => Ok(String::from_utf8_lossy(&output.stdout).into_owned()),
        Ok(Err(error)) => Err(error.kind() == std::io::ErrorKind::NotFound),
        _ => Err(false),
    }
}
