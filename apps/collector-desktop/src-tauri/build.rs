const COMMANDS: &[&str] = &[
    "begin_capture",
    "capture_chunk",
    "finish_capture",
    "abort_capture",
    "list_inbox",
    "get_entry",
    "read_inbox_chunk",
    "delete_entry",
    "export_entry",
    "get_settings",
    "save_settings",
    "choose_git",
    "clear_git",
    "check_git",
    "open_service_page",
    "choose_repositories",
    "remove_repository",
    "list_commits",
    "preview_git",
    "set_git_token",
    "upload_git_preview",
    "prepare_git_batch",
    "upload_git_batch",
    "cancel_git",
    "set_upload_token",
    "upload_item",
    "retry_upload",
    "list_uploads",
    "show_inbox",
    "hide_float",
];

fn main() {
    let manifest = tauri_build::AppManifest::new().commands(COMMANDS);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("build Tauri capabilities");
}
