fn main() {
    // The app's own command, as a permission (allow-desktop-call) that a capability can grant: the
    // window shows a remote page, which Tauri lets call only what a capability names (lib.rs, allow_web_app)
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&["desktop_call"])))
        .expect("the Tauri build step");
}
