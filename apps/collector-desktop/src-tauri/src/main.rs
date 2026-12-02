#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod git_commands;
mod inbox;
mod settings;
mod windows;

use inbox::{InboxEntry, InboxItem};
use rusqlite::Connection;
use serde::Deserialize;
use settings::{Settings, SettingsInput};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    sync::{Mutex, MutexGuard},
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::DialogExt;

struct Desktop {
    db: Mutex<Connection>,
    git: git_commands::GitState,
}

impl Desktop {
    fn db(&self) -> Result<MutexGuard<'_, Connection>, String> {
        self.db.lock().map_err(|_| "inbox_storage".into())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CaptureInput {
    filename: Option<String>,
    bytes: Vec<u8>,
}

#[tauri::command]
async fn capture(
    app: AppHandle,
    state: State<'_, Desktop>,
    input: CaptureInput,
) -> Result<InboxItem, String> {
    let item = inbox::add(&mut *state.db()?, input.filename.as_deref(), &input.bytes)?;
    if app.emit_to("main", "inbox-changed", ()).is_err() {
        eprintln!("Could not notify the inbox window about a saved item");
    }
    Ok(item)
}

#[tauri::command]
async fn list_inbox(
    state: State<'_, Desktop>,
    before: Option<i64>,
) -> Result<Vec<InboxItem>, String> {
    inbox::list(&*state.db()?, before)
}

#[tauri::command]
async fn get_entry(state: State<'_, Desktop>, id: i64) -> Result<InboxEntry, String> {
    inbox::get(&*state.db()?, id)
}

#[tauri::command]
async fn edit_entry(
    state: State<'_, Desktop>,
    id: i64,
    title: String,
    text: String,
) -> Result<InboxEntry, String> {
    inbox::edit(&mut *state.db()?, id, &title, &text)
}

#[tauri::command]
async fn delete_entry(state: State<'_, Desktop>, id: i64) -> Result<(), String> {
    inbox::delete(&*state.db()?, id)
}

#[tauri::command]
async fn export_entry(app: AppHandle, state: State<'_, Desktop>, id: i64) -> Result<bool, String> {
    let entry = inbox::get(&*state.db()?, id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let extension = if entry.item.kind == "md" { "md" } else { "txt" };
        let Some(path) = app
            .dialog()
            .file()
            .set_title("导出本机资料")
            .set_file_name(format!("知枝资料-{id}.{extension}"))
            .blocking_save_file()
        else {
            return Ok(false);
        };
        let path = path.into_path().map_err(|_| "inbox_export_failed")?;
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    "inbox_export_exists"
                } else {
                    "inbox_export_failed"
                }
            })?;
        if file
            .write_all(entry.text.as_bytes())
            .and_then(|()| file.sync_all())
            .is_err()
        {
            drop(file);
            if fs::remove_file(path).is_err() {
                return Err("inbox_export_partial".into());
            }
            return Err("inbox_export_failed".into());
        }
        Ok(true)
    })
    .await
    .map_err(|_| "inbox_export_failed")?
}

#[tauri::command]
async fn get_settings(state: State<'_, Desktop>) -> Result<Settings, String> {
    settings::load(&*state.db()?)
}

#[tauri::command]
async fn save_settings(
    app: AppHandle,
    state: State<'_, Desktop>,
    input: SettingsInput,
) -> Result<Settings, String> {
    let input = settings::validate(input)?;
    let (saved, changed) = {
        let db = state.db()?;
        let mut saved = settings::load(&db)?;
        let changed = input.floating_enabled != saved.input.floating_enabled;
        saved.input = input;
        settings::save(&db, &saved)?;
        (saved, changed)
    };
    if changed {
        if saved.input.floating_enabled {
            windows::show_float(&app)?;
        } else {
            windows::hide(&app, "capture")?;
        }
    }
    Ok(saved)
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
                git: git_commands::GitState::default(),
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
            capture,
            list_inbox,
            get_entry,
            edit_entry,
            delete_entry,
            export_entry,
            get_settings,
            save_settings,
            open_service_page,
            git_commands::choose_git,
            git_commands::clear_git,
            git_commands::check_git,
            git_commands::choose_repository,
            git_commands::list_commits,
            git_commands::preview_git,
            git_commands::cancel_git,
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
