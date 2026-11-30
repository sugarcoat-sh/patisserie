use std::collections::HashSet;
use std::process::{Command, Stdio};
use std::time::Duration;

/// Apps opened from the Dock, Finder or a desktop launcher get a bare PATH (/usr/bin:/bin…), without
/// where Docker, Apple's `container`, Homebrew or nvm put their programs. Take the PATH the user's
/// login shell sets up, as a terminal would, plus the usual places in case that fails. Everything the
/// app starts (the supervisor, its servers, their threads) inherits it.
pub fn adopt() {
    let shell = std::env::var("SHELL").ok().filter(|shell| !shell.is_empty()).unwrap_or_else(|| "/bin/sh".into());
    let from_shell = login_shell_path(&shell).unwrap_or_default();
    let home = std::env::var("HOME").unwrap_or_default();
    let usual = ["/opt/homebrew/bin".to_string(), "/usr/local/bin".into(), format!("{home}/.local/bin"), "/usr/bin".into(), "/bin".into(), "/usr/sbin".into(), "/sbin".into()];
    let current = std::env::var("PATH").unwrap_or_default();
    let mut seen = HashSet::new();
    let parts: Vec<String> = from_shell
        .split(':')
        .chain(current.split(':'))
        .map(str::to_string)
        .chain(usual)
        .filter(|part| !part.is_empty() && seen.insert(part.clone()))
        .collect();
    std::env::set_var("PATH", parts.join(":"));
}

fn login_shell_path(shell: &str) -> Option<String> {
    const MARKER: &str = "__PATISSERIE_PATH__";
    let mut child = Command::new(shell)
        .args(["-ilc", &format!("printf '{MARKER}%s{MARKER}' \"$PATH\"")])
        .env("DISABLE_AUTO_UPDATE", "true")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    // A shell that hangs: the usual places will have to do
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let output = child.wait_with_output().ok()?;
    String::from_utf8_lossy(&output.stdout).split(MARKER).nth(1).map(str::to_string)
}
