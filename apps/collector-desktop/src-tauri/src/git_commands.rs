use crate::{settings, Desktop};
use serde::Deserialize;
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;
use zhizhi_collector_core::git::{self, Commit};

const BUSY: &str = "另一项 Git 操作正在进行。";
const FAILED: &str = "Git 操作未完成，请重试。";

#[derive(Default)]
pub(crate) struct GitState {
    repo: Mutex<Option<PathBuf>>,
    running: Mutex<Option<Arc<AtomicBool>>>,
}

struct Job<'a> {
    slot: &'a Mutex<Option<Arc<AtomicBool>>>,
    cancel: Arc<AtomicBool>,
}

impl Drop for Job<'_> {
    fn drop(&mut self) {
        if let Ok(mut slot) = self.slot.lock() {
            *slot = None;
        }
    }
}

impl GitState {
    fn start(&self) -> Result<Job<'_>, String> {
        let mut slot = self.running.lock().map_err(|_| FAILED)?;
        if slot.is_some() {
            return Err(BUSY.into());
        }
        let cancel = Arc::new(AtomicBool::new(false));
        *slot = Some(Arc::clone(&cancel));
        Ok(Job {
            slot: &self.running,
            cancel,
        })
    }

    pub(crate) fn cancel(&self) -> Result<(), String> {
        if let Some(cancel) = &*self.running.lock().map_err(|_| FAILED)? {
            cancel.store(true, Ordering::Relaxed);
        }
        Ok(())
    }

    fn selected(&self) -> Result<PathBuf, String> {
        self.repo
            .lock()
            .map_err(|_| FAILED)?
            .clone()
            .ok_or_else(|| "请先选择本机 Git 仓库。".into())
    }
}

#[tauri::command]
pub(crate) async fn choose_git(
    app: AppHandle,
    state: State<'_, Desktop>,
) -> Result<Option<String>, String> {
    let job = state.git.start()?;
    let cancel = Arc::clone(&job.cancel);
    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("选择可信 Git 安装目录中的 Git 程序")
            .blocking_pick_file()
    })
    .await
    .map_err(|_| FAILED)?;
    let Some(picked) = picked else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|_| FAILED)?;
    let path = tauri::async_runtime::spawn_blocking(move || git::find_git(Some(&path), &cancel))
        .await
        .map_err(|_| FAILED)??;
    let db = state.db()?;
    let mut current = settings::load(&db)?;
    current.git_path = Some(path.clone());
    settings::save(&db, &current)?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[tauri::command]
pub(crate) async fn clear_git(state: State<'_, Desktop>) -> Result<(), String> {
    let _job = state.git.start()?;
    let db = state.db()?;
    let mut current = settings::load(&db)?;
    current.git_path = None;
    settings::save(&db, &current)
}

#[tauri::command]
pub(crate) async fn check_git(state: State<'_, Desktop>) -> Result<String, String> {
    let job = state.git.start()?;
    let cancel = Arc::clone(&job.cancel);
    let path = settings::load(&*state.db()?)?.git_path;
    tauri::async_runtime::spawn_blocking(move || git::find_git(path.as_deref(), &cancel))
        .await
        .map_err(|_| FAILED)?
        .map(|git| git.to_string_lossy().into_owned())
}

#[tauri::command]
pub(crate) async fn choose_repository(
    app: AppHandle,
    state: State<'_, Desktop>,
) -> Result<Option<String>, String> {
    let _job = state.git.start()?;
    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("选择本机 Git 仓库根目录")
            .blocking_pick_folder()
    })
    .await
    .map_err(|_| FAILED)?;
    let Some(picked) = picked else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|_| FAILED)?;
    let label = path.to_string_lossy().into_owned();
    *state.git.repo.lock().map_err(|_| FAILED)? = Some(path);
    Ok(Some(label))
}

#[tauri::command]
pub(crate) async fn list_commits(state: State<'_, Desktop>) -> Result<Vec<Commit>, String> {
    let job = state.git.start()?;
    let cancel = Arc::clone(&job.cancel);
    let repo = state.git.selected()?;
    let path = settings::load(&*state.db()?)?.git_path;
    tauri::async_runtime::spawn_blocking(move || {
        let git = git::find_git(path.as_deref(), &cancel)?;
        git::recent_commits(&git, &repo, &cancel)
    })
    .await
    .map_err(|_| FAILED)?
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PreviewInput {
    from: String,
    to: String,
    label: Option<String>,
}

#[tauri::command]
pub(crate) async fn preview_git(
    state: State<'_, Desktop>,
    input: PreviewInput,
) -> Result<String, String> {
    let job = state.git.start()?;
    let cancel = Arc::clone(&job.cancel);
    let repo = state.git.selected()?;
    let current = settings::load(&*state.db()?)?;
    let label = input
        .label
        .as_deref()
        .filter(|value| !value.trim().is_empty())
        .map(str::to_owned)
        .or_else(|| {
            (!current.input.default_alias.is_empty()).then_some(current.input.default_alias)
        });
    tauri::async_runtime::spawn_blocking(move || {
        let git = git::find_git(current.git_path.as_deref(), &cancel)?;
        let bytes = git::preview(
            &git,
            &repo,
            input.from.trim(),
            input.to.trim(),
            label.as_deref(),
            &cancel,
        )?;
        String::from_utf8(bytes).map_err(|_| FAILED.into())
    })
    .await
    .map_err(|_| FAILED)?
}

#[tauri::command]
pub(crate) fn cancel_git(state: State<'_, Desktop>) -> Result<(), String> {
    state.git.cancel()
}
