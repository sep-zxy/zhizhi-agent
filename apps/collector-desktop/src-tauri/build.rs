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
    "start_web_login",
    "cancel_web_login",
    "set_collector_token",
    "logout_collector",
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
    "set_float_active",
    "get_float_state",
];

fn main() {
    let manifest = tauri_build::AppManifest::new().commands(COMMANDS);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("build Tauri capabilities");
}
