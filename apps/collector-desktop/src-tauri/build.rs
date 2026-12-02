const COMMANDS: &[&str] = &[
    "capture",
    "list_inbox",
    "get_entry",
    "edit_entry",
    "delete_entry",
    "export_entry",
    "get_settings",
    "save_settings",
    "choose_git",
    "clear_git",
    "check_git",
    "open_service_page",
    "choose_repository",
    "list_commits",
    "preview_git",
    "cancel_git",
    "show_inbox",
    "hide_float",
];

fn main() {
    let manifest = tauri_build::AppManifest::new().commands(COMMANDS);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("build Tauri capabilities");
}
