#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod git_commands;
mod git_upload;
mod inbox;
mod inbox_commands;
mod local_upload;
mod settings;
mod windows;

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use settings::{Settings, SettingsInput};
use std::{
    fs,
    sync::{Mutex, MutexGuard},
};
use tauri::{AppHandle, Manager, State, WebviewWindowBuilder, WindowEvent};

struct Desktop {
    db: Mutex<Connection>,
    captures: inbox_commands::Captures,
    git: git_commands::GitState,
    uploads: local_upload::UploadState,
}

impl Desktop {
    fn db(&self) -> Result<MutexGuard<'_, Connection>, String> {
        self.db.lock().map_err(|_| "inbox_storage".into())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SettingsView {
    #[serde(flatten)]
    saved: Settings,
    token_configured: bool,
    upload_token_configured: bool,
    git_generation: u64,
}

fn settings_view(state: &Desktop, saved: Settings) -> Result<SettingsView, String> {
    let (token_configured, git_generation) = state.git.status(&saved.input.api_url)?;
    let upload_token_configured = state.uploads.status(&saved.input.api_url)?;
    Ok(SettingsView {
        saved,
        token_configured,
        upload_token_configured,
        git_generation,
    })
}

#[tauri::command]
async fn get_settings(state: State<'_, Desktop>) -> Result<SettingsView, String> {
    let db = state.db()?;
    settings_view(&state, settings::load(&db)?)
}

#[tauri::command]
async fn save_settings(
    app: AppHandle,
    state: State<'_, Desktop>,
    input: SettingsInput,
) -> Result<SettingsView, String> {
    let input = settings::validate(input)?;
    let (view, float_changed) = {
        let db = state.db()?;
        let mut saved = settings::load(&db)?;
        let float_changed = input.floating_enabled != saved.input.floating_enabled;
        let api_changed = input.api_url != saved.input.api_url;
        let git_changed = api_changed
            || input.default_alias != saved.input.default_alias
            || input.auto_upload != saved.input.auto_upload;
        saved.input = input;
        settings::save(&db, &saved)?;
        if git_changed {
            state.git.settings_changed(api_changed)?;
        }
        if api_changed {
            state.uploads.settings_changed(true)?;
        }
        (settings_view(&state, saved)?, float_changed)
    };
    if float_changed {
        if view.saved.input.floating_enabled {
            windows::show_float(&app)?;
        } else {
            windows::hide(&app, "capture")?;
        }
    }
    Ok(view)
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum ServicePage {
    Health,
    Sources,
}

#[tauri::command]
async fn open_service_page(state: State<'_, Desktop>, page: ServicePage) -> Result<(), String> {
    let saved = settings::load(&*state.db()?)?;
    let (site, path) = match page {
        ServicePage::Health => (saved.input.api_url, "/api/v1/health"),
        ServicePage::Sources => {
            let site = if saved.input.site_url.is_empty() {
                saved.input.api_url
            } else {
                saved.input.site_url
            };
            (site, "/sources")
        }
    };
    let mut url = settings::origin(&site).map_err(|_| "请先保存知枝服务地址。")?;
    url.set_path(path);
    tauri_plugin_opener::open_url(url.as_str(), None::<&str>)
        .map_err(|_| "无法打开知枝来源页。".into())
}

#[tauri::command]
fn show_inbox(app: AppHandle) -> Result<(), String> {
    windows::show_inbox(&app)
}

#[tauri::command]
fn hide_float(app: AppHandle) -> Result<(), String> {
    windows::hide(&app, "capture")
}

fn main() {
    let navigation = tauri::plugin::Builder::<_, ()>::new("collector-navigation")
        .on_navigation(|_, url| {
            if tauri::is_dev()
                && url.scheme() == "http"
                && url.host_str() == Some("127.0.0.1")
                && url.port() == Some(1420)
            {
                return true;
            }
            matches!(
                (url.scheme(), url.host_str()),
                ("tauri", Some("localhost")) | ("http", Some("tauri.localhost"))
            ) && url.port().is_none()
        })
        .build();
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            windows::report(windows::show_main(app));
        }))
        .plugin(navigation)
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data = app.path().app_local_data_dir()?;
            let mut directory = fs::DirBuilder::new();
            directory.recursive(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                directory.mode(0o700);
            }
            directory
                .create(&data)
                .map_err(|_| "无法创建本机收件箱目录。")?;
            let db = inbox::open(&data.join("collector.sqlite3"))?;
            settings::ensure_table(&db).map_err(|_| "无法初始化采集器设置。")?;
            let enabled = settings::load(&db)?.input.floating_enabled;
            app.manage(Desktop {
                db: Mutex::new(db),
                captures: inbox_commands::Captures::new(data),
                git: git_commands::GitState::default(),
                uploads: local_upload::UploadState::default(),
            });
            // Create views only after IPC state exists, including when restoring the float.
            for config in &app.config().app.windows {
                WebviewWindowBuilder::from_config(app.handle(), config)?.build()?;
            }
            windows::setup_tray(app)?;
            if enabled {
                windows::report(windows::show_float(app.handle()));
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                windows::report(windows::hide(window.app_handle(), window.label()));
            }
        })
        .invoke_handler(tauri::generate_handler![
            inbox_commands::begin_capture,
            inbox_commands::capture_chunk,
            inbox_commands::finish_capture,
            inbox_commands::abort_capture,
            inbox_commands::list_inbox,
            inbox_commands::get_entry,
            inbox_commands::read_inbox_chunk,
            inbox_commands::delete_entry,
            inbox_commands::export_entry,
            get_settings,
            save_settings,
            open_service_page,
            git_commands::choose_git,
            git_commands::clear_git,
            git_commands::check_git,
            git_commands::choose_repositories,
            git_commands::remove_repository,
            git_commands::list_commits,
            git_commands::preview_git,
            git_commands::set_git_token,
            git_commands::upload_git_preview,
            git_commands::prepare_git_batch,
            git_commands::upload_git_batch,
            git_commands::cancel_git,
            local_upload::set_upload_token,
            local_upload::upload_item,
            local_upload::retry_upload,
            local_upload::list_uploads,
            show_inbox,
            hide_float,
        ])
        .build(tauri::generate_context!())
        .expect("启动知枝采集器失败")
        .run(|app, event| match event {
            tauri::RunEvent::ExitRequested { .. } => {
                windows::report(windows::remember_float_position(app));
                if let Some(state) = app.try_state::<Desktop>() {
                    windows::report(state.git.cancel());
                }
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => windows::report(windows::show_main(app)),
            _ => {}
        });
}
