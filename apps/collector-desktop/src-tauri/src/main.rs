#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod auth;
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
    auth: auth::AuthState,
    captures: inbox_commands::Captures,
    git: git_commands::GitState,
    uploads: local_upload::UploadState,
    float_dock: windows::FloatDockState,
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
    account_label: Option<String>,
    git_generation: u64,
}

fn settings_view(state: &Desktop, saved: Settings) -> Result<SettingsView, String> {
    let (token_configured, git_generation) = state.git.status(&saved.input.api_url)?;
    let account_label = if token_configured {
        let db = state.db()?;
        settings::load_auth(&db)?
            .filter(|auth| auth.api_url == saved.input.api_url && !auth.account_label.is_empty())
            .map(|auth| auth.account_label)
    } else {
        None
    };
    Ok(SettingsView {
        saved,
        token_configured,
        account_label,
        git_generation,
    })
}

#[tauri::command]
async fn get_settings(state: State<'_, Desktop>) -> Result<SettingsView, String> {
    let saved = {
        let db = state.db()?;
        settings::load(&db)?
    };
    settings_view(&state, saved)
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
        if api_changed {
            settings::clear_auth(&db)?;
            state.auth.cancel();
        }
        if git_changed {
            state.git.settings_changed(api_changed)?;
        }
        if api_changed {
            state.uploads.settings_changed(true)?;
        }
        drop(db);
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
            let saved = settings::load(&db)?;
            let enabled = saved.input.floating_enabled;
            let desktop = Desktop {
                db: Mutex::new(db),
                auth: auth::AuthState::default(),
                captures: inbox_commands::Captures::new(data),
                git: git_commands::GitState::default(),
                uploads: local_upload::UploadState::default(),
                float_dock: windows::FloatDockState::new(saved.dock_edge.as_deref()),
            };
            windows::report(auth::hydrate_saved_auth(&desktop));
            app.manage(desktop);
            // Create views only after IPC state exists, including when restoring the float.
            for config in &app.config().app.windows {
                WebviewWindowBuilder::from_config(app.handle(), config)?.build()?;
            }
            windows::setup_tray(app)?;
            windows::start_dock_watcher(app.handle().clone());
            if enabled {
                windows::report(windows::show_float(app.handle()));
            }
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                windows::report(windows::hide(window.app_handle(), window.label()));
            }
            WindowEvent::Moved(_) if window.label() == "capture" => {
                windows::on_float_moved(window.app_handle());
            }
            _ => {}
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
            auth::start_web_login,
            auth::cancel_web_login,
            auth::set_collector_token,
            auth::logout_collector,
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
            windows::set_float_active,
            windows::get_float_state,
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
