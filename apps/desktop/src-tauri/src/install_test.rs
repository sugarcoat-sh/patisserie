//! The installer and the supervisor, end to end, without a window: installs the environment from
//! the feed (in development, tools/environment.mjs's output) into a fresh folder, with Codex only,
//! then has the supervisor run a server without containers, then adds Antigravity to that server, as
//! Settings does. Downloads Node.js and npm packages, so:
//!
//!   npm run environment && cargo test -- --ignored --nocapture

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};

use crate::environment::Environment;
use crate::paths::Paths;
use crate::supervisor::Supervisor;

#[tokio::test(flavor = "multi_thread")]
#[ignore = "downloads Node.js and npm packages"]
async fn installs_codex_only_and_runs_a_server_then_adds_antigravity() {
    let root = std::env::temp_dir().join(format!("patisserie-install-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let paths = Paths::new(&root);
    let workspace = root.join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();

    let environment = Environment::new(paths.clone(), Arc::new(|| {}));
    assert_eq!(environment.state().status, "missing");
    let (manifest, url) = environment.fetch_manifest().await.expect("the manifest");
    let staged = environment.stage(manifest.clone(), url).await.expect("staged");
    environment.swap(staged).expect("swapped");
    environment.install_harnesses(&["codex".into()]).await.expect("Codex installed");
    environment.reset_state(None);

    let state = environment.state();
    println!("installed: {state:?}");
    assert_eq!(state.status, "ready");
    assert_eq!(state.version.as_deref(), Some(manifest.version.as_str()));
    assert_eq!(state.harnesses, vec!["codex".to_string()]);
    assert!(paths.node().exists(), "Node is there");
    assert!(paths.harnesses().join("node_modules/.bin/codex").exists(), "Codex is there");
    assert!(paths.package().join("node_modules/node-datachannel").exists(), "WebRTC is installed for this platform");
    assert!(!paths.package().join("node_modules/@anthropic-ai/claude-agent-sdk").exists(), "Claude isn't, not having been picked");
    assert!(!paths.harnesses().join("node_modules/@anthropic-ai/claude-agent-sdk").exists());

    let supervisor = Supervisor::new(paths.clone(), Arc::new(|| {}), Arc::new(|| panic!("the supervisor crashed")));
    supervisor.start(&["codex".into()], None).await.expect("the supervisor started");
    assert_eq!(supervisor.state().unwrap()["servers"], json!([]));

    let account = json!({ "pubkey": "a".repeat(64), "relays": ["ws://127.0.0.1:9"] });
    supervisor.call("setAccount", json!([account])).await.expect("account set");
    let refused = supervisor.call("add", json!([{ "name": "Claude", "runtime": "host", "workspace": workspace, "autoStart": true, "harnesses": ["claude"] }])).await;
    assert_eq!(refused.unwrap_err(), "Not installed yet: claude");

    let server = supervisor.call("add", json!([{ "name": "Test", "runtime": "host", "workspace": workspace, "autoStart": true, "harnesses": ["codex"] }])).await.expect("added");
    let id = server["id"].as_str().unwrap().to_string();
    let logs = running(&supervisor, &id, "(host; codex)").await;
    assert!(!logs.contains("antigravity"));

    // Antigravity has nothing to download here (its server installs it with Google's installer), so
    // adding it to the environment runs no npm install
    environment.install_harnesses(&["antigravity".into()]).await.expect("Antigravity added");
    environment.reset_state(None);
    assert_eq!(environment.state().harnesses, vec!["codex".to_string(), "antigravity".to_string()]);
    assert!(!std::fs::read_to_string(paths.log()).unwrap_or_default().contains("Antigravity"), "no npm install for it");
    supervisor.call("setInstalled", json!([["codex", "antigravity"]])).await.expect("told what's installed");
    // The running server, given it as well, restarts to offer it
    supervisor.call("update", json!([id, { "harnesses": ["codex", "antigravity"] }])).await.expect("updated");
    running(&supervisor, &id, "(host; codex, antigravity)").await;

    supervisor.stop().await;
    assert!(!supervisor.running().await);
    let saved: Value = serde_json::from_slice(&std::fs::read(paths.servers()).unwrap()).unwrap();
    assert_eq!(saved["servers"][0]["harnesses"], json!(["codex", "antigravity"]));
    let _ = std::fs::remove_dir_all(&root);
}

/// Waits for the server to run, having started with these harnesses (in its logs), and returns its logs
async fn running(supervisor: &Supervisor, id: &str, started: &str) -> String {
    let mut status = Value::Null;
    let mut logs = String::new();
    for _ in 0..120 {
        status = supervisor.state().unwrap()["servers"][0]["status"].clone();
        logs = supervisor.call("logs", json!([id])).await.unwrap().as_str().unwrap_or_default().to_string();
        if status == "error" || (status == "running" && logs.contains(started)) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    println!("server: {}\nlogs:\n{logs}", supervisor.state().unwrap()["servers"][0]);
    assert_eq!(status, "running");
    assert!(logs.contains(started), "started {started}");
    logs
}
