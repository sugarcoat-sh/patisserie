//! The environment's supervisor (supervisor/ in the package): a Node process that runs the servers
//! on this computer. The app starts it once the environment is installed, and talks to it over its
//! stdin and stdout, a JSON message a line (supervisor/main.ts has the protocol). Its stderr goes to
//! the environment's log. When the app goes, its stdin closes, and it stops the servers and exits.

use std::collections::HashMap;
use std::fs::OpenOptions;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{oneshot, watch};

use crate::paths::Paths;

type Reply = std::result::Result<Value, String>;

/// Long enough for every server to stop its thread containers
const STOP_ALL_TIMEOUT: Duration = Duration::from_secs(60);

struct Process {
    stdin: ChildStdin,
    exited: watch::Receiver<bool>,
    kill: Option<oneshot::Sender<()>>,
}

#[derive(Default)]
struct Shared {
    pending: Mutex<HashMap<u64, oneshot::Sender<Reply>>>,
    /// What it last said its state is ({ account, servers }), while it runs
    state: Mutex<Option<Value>>,
    /// Stopping on purpose: not a crash
    stopping: AtomicBool,
}

pub struct Supervisor {
    paths: Paths,
    process: tokio::sync::Mutex<Option<Process>>,
    shared: Arc<Shared>,
    next_id: AtomicU64,
    on_change: Arc<dyn Fn() + Send + Sync>,
    /// Told when it exits without being asked to
    on_crash: Arc<dyn Fn() + Send + Sync>,
}

impl Supervisor {
    pub fn new(paths: Paths, on_change: Arc<dyn Fn() + Send + Sync>, on_crash: Arc<dyn Fn() + Send + Sync>) -> Self {
        Self { paths, process: tokio::sync::Mutex::new(None), shared: Arc::default(), next_id: AtomicU64::new(1), on_change, on_crash }
    }

    /// Its last state ({ account, servers }), while it runs
    pub fn state(&self) -> Option<Value> {
        self.shared.state.lock().unwrap().clone()
    }

    pub async fn running(&self) -> bool {
        self.process.lock().await.as_ref().is_some_and(|process| !*process.exited.borrow())
    }

    /// Starts it, if it isn't running, offering these harnesses. It starts with the account it saved
    /// (and its servers set to start with it); `account` is the one the web app has said since, if it has
    pub async fn start(&self, harnesses: &[String], account: Option<Value>) -> Result<(), String> {
        {
            let mut process = self.process.lock().await;
            if process.as_ref().is_some_and(|process| !*process.exited.borrow()) {
                return Ok(());
            }
            *process = Some(self.spawn(harnesses)?);
        }
        let state = self.call("state", json!([])).await?;
        *self.shared.state.lock().unwrap() = Some(state);
        (self.on_change)();
        if let Some(account) = account {
            self.call("setAccount", json!([account])).await?;
        }
        Ok(())
    }

    fn spawn(&self, harnesses: &[String]) -> Result<Process, String> {
        let log = OpenOptions::new().create(true).append(true).open(self.paths.log()).map_err(|error| error.to_string())?;
        let mut child = Command::new(self.paths.node())
            .arg(self.paths.supervisor())
            .current_dir(self.paths.package())
            .env("PATISSERIE_DATA", &self.paths.data)
            .env("PATISSERIE_HARNESSES", harnesses.join(","))
            .env("PATH", self.paths.path_with_node())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::from(log))
            .kill_on_drop(true)
            .spawn()
            .map_err(|error| format!("Couldn’t start the local environment: {error}"))?;
        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        self.shared.stopping.store(false, Ordering::SeqCst);

        let shared = self.shared.clone();
        let on_change = self.on_change.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
                if let Some(id) = message.get("id").and_then(Value::as_u64) {
                    let reply = match message.get("error") {
                        Some(error) if !error.is_null() => Err(error.as_str().map(str::to_string).unwrap_or_else(|| error.to_string())),
                        _ => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
                    };
                    if let Some(sender) = shared.pending.lock().unwrap().remove(&id) {
                        let _ = sender.send(reply);
                    }
                } else if message.get("event").and_then(Value::as_str) == Some("state") {
                    *shared.state.lock().unwrap() = message.get("state").cloned();
                    on_change();
                }
            }
        });

        let (exited_tx, exited) = watch::channel(false);
        let (kill, killed) = oneshot::channel::<()>();
        let shared = self.shared.clone();
        let on_change = self.on_change.clone();
        let on_crash = self.on_crash.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = child.wait() => {}
                _ = killed => {
                    let _ = child.kill().await;
                }
            }
            for (_, sender) in shared.pending.lock().unwrap().drain() {
                let _ = sender.send(Err("The local environment stopped".into()));
            }
            *shared.state.lock().unwrap() = None;
            let _ = exited_tx.send(true);
            on_change();
            if !shared.stopping.load(Ordering::SeqCst) {
                on_crash();
            }
        });

        Ok(Process { stdin, exited, kill: Some(kill) })
    }

    pub async fn call(&self, method: &str, params: Value) -> Reply {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (sender, reply) = oneshot::channel();
        self.shared.pending.lock().unwrap().insert(id, sender);
        let line = format!("{}\n", json!({ "id": id, "method": method, "params": params }));
        {
            let mut process = self.process.lock().await;
            let written = match process.as_mut() {
                Some(process) if !*process.exited.borrow() => process.stdin.write_all(line.as_bytes()).await.map_err(|error| error.to_string()),
                _ => Err("The local environment isn’t running".to_string()),
            };
            if let Err(error) = written {
                self.shared.pending.lock().unwrap().remove(&id);
                return Err(error);
            }
        }
        reply.await.map_err(|_| "The local environment stopped".to_string())?
    }

    /// Stops the servers (and their threads), then the supervisor
    pub async fn stop(&self) {
        if !self.running().await {
            return;
        }
        self.shared.stopping.store(true, Ordering::SeqCst);
        if tokio::time::timeout(STOP_ALL_TIMEOUT, self.call("stopAll", json!([]))).await.is_err() {
            eprintln!("The servers took too long to stop");
        }
        let Some(mut process) = self.process.lock().await.take() else { return };
        // Closing stdin is its cue to exit
        let _ = process.stdin.shutdown().await;
        drop(process.stdin);
        let mut exited = process.exited.clone();
        if tokio::time::timeout(Duration::from_secs(10), exited.wait_for(|exited| *exited)).await.is_err() {
            if let Some(kill) = process.kill.take() {
                let _ = kill.send(());
            }
            let _ = tokio::time::timeout(Duration::from_secs(5), exited.wait_for(|exited| *exited)).await;
        }
    }
}
