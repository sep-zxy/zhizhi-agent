use crate::{
    git_upload::{self, Delivery},
    settings, Desktop,
};
use reqwest::header::HeaderValue;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    future::Future,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, MutexGuard,
    },
};
use tauri::{AppHandle, Emitter, State, Url};
use tauri_plugin_dialog::DialogExt;
use zhizhi_collector_core::git::{self, Commit};

const BUSY: &str = "另一项 Git 操作正在进行。";
const FAILED: &str = "Git 操作未完成，请重试。";
const STALE: &str = "预览或设置已变更，请重新采集并确认。";
const MAX_REPOS: usize = 16;

#[derive(Default)]
pub(crate) struct GitState {
    session: Mutex<Session>,
    running: Mutex<Option<Arc<AtomicBool>>>,
}

#[derive(Default)]
struct Session {
    serial: u32,
    generation: u64,
    repos: BTreeMap<u32, Repository>,
    token: Option<(String, HeaderValue)>,
    batch: Option<Batch>,
}

struct Repository {
    path: PathBuf,
    preview: Option<Preview>,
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

impl Session {
    fn id(&mut self) -> Result<u32, String> {
        self.serial = self.serial.checked_add(1).ok_or(FAILED)?;
        Ok(self.serial)
    }

    fn repo(&self, id: u32) -> Result<&Repository, String> {
        self.repos
            .get(&id)
            .ok_or_else(|| "请先选择本机 Git 仓库。".into())
    }

    fn invalidate(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.batch = None;
        for repo in self.repos.values_mut() {
            repo.preview = None;
        }
    }

    fn context(&self, settings: &settings::Settings, batch: bool) -> Result<SendContext, String> {
        if batch && !settings.input.auto_upload {
            return Err("请先在设置中开启「采集后自动上传」。".into());
        }
        let origin =
            settings::origin(&settings.input.api_url).map_err(|_| "请先保存知枝 API 地址。")?;
        if !self
            .token
            .as_ref()
            .is_some_and(|(api, _)| api == &settings.input.api_url)
        {
            return Err("请先在设置中通过网页登录知枝账号。".into());
        }
        Ok(SendContext {
            origin,
            generation: self.generation,
        })
    }

    fn take_preview(
        &mut self,
        repo_id: u32,
        preview_id: u32,
        target: &str,
    ) -> Result<String, String> {
        let slot = &mut self.repos.get_mut(&repo_id).ok_or(STALE)?.preview;
        if !slot
            .as_ref()
            .is_some_and(|preview| preview.id == preview_id && preview.target == target)
        {
            return Err(STALE.into());
        }
        Ok(slot.take().ok_or(STALE)?.raw)
    }

    fn take_batch(&mut self, id: u32, context: &SendContext) -> Result<Batch, String> {
        if !self
            .batch
            .as_ref()
            .is_some_and(|batch| batch.id == id && &batch.context == context)
        {
            return Err(STALE.into());
        }
        self.batch.take().ok_or_else(|| STALE.into())
    }
}

impl GitState {
    fn session(&self) -> Result<MutexGuard<'_, Session>, String> {
        self.session.lock().map_err(|_| FAILED.into())
    }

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

    pub(crate) fn settings_changed(&self, changed_origin: bool) -> Result<(), String> {
        let mut session = self.session()?;
        if changed_origin {
            session.token = None;
        }
        session.invalidate();
        Ok(())
    }

    pub(crate) fn set_token(
        &self,
        target: String,
        token: Option<HeaderValue>,
    ) -> Result<(), String> {
        let mut session = self.session()?;
        session.token = token.map(|value| (target, value));
        session.invalidate();
        Ok(())
    }

    pub(crate) fn status(&self, target: &str) -> Result<(bool, u64), String> {
        let session = self.session()?;
        Ok((
            session.token.as_ref().is_some_and(|(api, _)| api == target),
            session.generation,
        ))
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
    if current.git_path.as_ref() != Some(&path) {
        current.git_path = Some(path.clone());
        settings::save(&db, &current)?;
        state.git.settings_changed(false)?;
    }
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[tauri::command]
pub(crate) async fn clear_git(state: State<'_, Desktop>) -> Result<(), String> {
    let _job = state.git.start()?;
    let db = state.db()?;
    let mut current = settings::load(&db)?;
    if current.git_path.take().is_some() {
        settings::save(&db, &current)?;
        state.git.settings_changed(false)?;
    }
    Ok(())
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

#[derive(Serialize)]
pub(crate) struct RepoChoice {
    id: u32,
    path: String,
}

#[tauri::command]
pub(crate) async fn choose_repositories(
    app: AppHandle,
    state: State<'_, Desktop>,
) -> Result<Vec<RepoChoice>, String> {
    let _job = state.git.start()?;
    let choices = tauri::async_runtime::spawn_blocking(move || {
        let picks = app
            .dialog()
            .file()
            .set_title("选择本机 Git 仓库根目录（可多选）")
            .blocking_pick_folders()
            .unwrap_or_default();
        picks
            .into_iter()
            .map(|path| {
                let path = path.into_path().map_err(|_| FAILED)?;
                let label = path.to_string_lossy().into_owned();
                let canonical = path
                    .canonicalize()
                    .map_err(|_| "无法打开所选目录，请重新选择。")?;
                Ok::<_, String>((canonical, label))
            })
            .collect::<Result<Vec<_>, _>>()
    })
    .await
    .map_err(|_| FAILED)??;
    let mut session = state.git.session()?;
    let mut existing: BTreeSet<_> = session
        .repos
        .values()
        .map(|repo| repo.path.clone())
        .collect();
    let picked = choices.len();
    let distinct: Vec<_> = choices
        .into_iter()
        .filter(|(path, _)| existing.insert(path.clone()))
        .collect();
    if picked > 0 && distinct.is_empty() {
        return Err("所选仓库已在当前列表中。".into());
    }
    if existing.len() > MAX_REPOS {
        return Err(format!(
            "一次会话最多选择 {MAX_REPOS} 个仓库，可移除不用的仓库。"
        ));
    }
    let mut added = Vec::new();
    for (path, label) in distinct {
        let id = session.id()?;
        session.repos.insert(
            id,
            Repository {
                path,
                preview: None,
            },
        );
        added.push(RepoChoice { id, path: label });
    }
    Ok(added)
}

#[tauri::command]
pub(crate) fn remove_repository(state: State<'_, Desktop>, repo_id: u32) -> Result<(), String> {
    let _job = state.git.start()?;
    let mut session = state.git.session()?;
    session.repos.remove(&repo_id);
    session.batch = None;
    Ok(())
}

#[tauri::command]
pub(crate) async fn list_commits(
    state: State<'_, Desktop>,
    repo_id: u32,
) -> Result<Vec<Commit>, String> {
    let job = state.git.start()?;
    let cancel = Arc::clone(&job.cancel);
    let repo = state.git.session()?.repo(repo_id)?.path.clone();
    let path = settings::load(&*state.db()?)?.git_path;
    tauri::async_runtime::spawn_blocking(move || {
        let git = git::find_git(path.as_deref(), &cancel)?;
        git::recent_commits(&git, &repo, &cancel)
    })
    .await
    .map_err(|_| FAILED)?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PreviewInput {
    repo_id: u32,
    from: String,
    to: String,
    label: Option<String>,
}

fn collect(
    git: &Path,
    repo: &Path,
    input: &PreviewInput,
    default_alias: &str,
    cancel: &AtomicBool,
) -> Result<Vec<u8>, String> {
    let label = input
        .label
        .as_deref()
        .map(str::trim)
        .filter(|label| !label.is_empty())
        .or_else(|| (!default_alias.is_empty()).then_some(default_alias));
    git::preview(git, repo, input.from.trim(), input.to.trim(), label, cancel)
}

#[derive(Clone, Serialize)]
pub(crate) struct Preview {
    id: u32,
    raw: String,
    target: String,
}

#[tauri::command]
pub(crate) async fn preview_git(
    state: State<'_, Desktop>,
    input: PreviewInput,
) -> Result<Preview, String> {
    let job = state.git.start()?;
    let cancel = Arc::clone(&job.cancel);
    let repo_id = input.repo_id;
    let (current, repo, generation) = {
        let db = state.db()?;
        let current = settings::load(&db)?;
        let mut session = state.git.session()?;
        let repo = session.repos.get_mut(&repo_id).ok_or(STALE)?;
        repo.preview = None;
        (current, repo.path.clone(), session.generation)
    };
    let alias = current.input.default_alias;
    let path = current.git_path;
    let raw = tauri::async_runtime::spawn_blocking(move || {
        let git = git::find_git(path.as_deref(), &cancel)?;
        let bytes = collect(&git, &repo, &input, &alias, &cancel)?;
        String::from_utf8(bytes).map_err(|_| FAILED.to_owned())
    })
    .await
    .map_err(|_| FAILED)??;
    let mut session = state.git.session()?;
    if job.cancel.load(Ordering::Relaxed) {
        return Err("已取消 Git 采集。".into());
    }
    if session.generation != generation {
        return Err(STALE.into());
    }
    let preview = Preview {
        id: session.id()?,
        raw,
        target: current.input.api_url,
    };
    session.repos.get_mut(&repo_id).ok_or(STALE)?.preview = Some(preview.clone());
    Ok(preview)
}

#[tauri::command]
pub(crate) async fn set_git_token(
    state: State<'_, Desktop>,
    target: String,
    token: Option<String>,
) -> Result<(), String> {
    let db = state.db()?;
    let saved = settings::load(&db)?;
    if target != saved.input.api_url {
        return Err("知枝 API 地址已变化，请重新核对后输入令牌。".into());
    }
    let value = match token {
        Some(token) => {
            settings::origin(&target).map_err(|_| "请先保存知枝 API 地址。")?;
            Some((target, git_upload::authorization(token.trim())?))
        }
        None => None,
    };
    let mut session = state.git.session()?;
    session.token = value;
    session.invalidate();
    Ok(())
}

#[derive(Clone, PartialEq, Eq)]
struct SendContext {
    origin: Url,
    generation: u64,
}

fn delivery_token(
    state: &Desktop,
    context: &SendContext,
    batch: bool,
) -> Result<HeaderValue, String> {
    let db = state.db()?;
    let current = settings::load(&db)?;
    let session = state.git.session()?;
    if &session.context(&current, batch)? != context {
        return Err(STALE.into());
    }
    let (_, header) = session.token.as_ref().ok_or(STALE)?;
    Ok(header.clone())
}

#[tauri::command]
pub(crate) async fn upload_git_preview(
    state: State<'_, Desktop>,
    repo_id: u32,
    preview_id: u32,
    target: String,
) -> Result<Delivery, String> {
    let _job = state.git.start()?;
    let client = git_upload::client()?;
    let (context, raw) = {
        let db = state.db()?;
        let current = settings::load(&db)?;
        let mut session = state.git.session()?;
        let context = session.context(&current, false)?;
        if current.input.api_url != target {
            return Err(STALE.into());
        }
        let raw = session.take_preview(repo_id, preview_id, &target)?;
        (context, raw)
    };
    let token = delivery_token(&state, &context, false)?;
    Ok(git_upload::send(&client, context.origin, token, raw.into_bytes()).await)
}

struct Batch {
    id: u32,
    context: SendContext,
    rows: Vec<(u32, Vec<u8>)>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BatchReview {
    id: Option<u32>,
    target: String,
    rows: Vec<BatchRow>,
    rejected: Vec<RejectedRepo>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Scope {
    repo_label: String,
    commit_range: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BatchPayload {
    #[serde(flatten)]
    scope: Scope,
    commit_messages: Vec<String>,
    filtered_diff: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BatchRow {
    repo_id: u32,
    #[serde(flatten)]
    scope: Scope,
    size_bytes: usize,
    commit_count: usize,
    diff_lines: usize,
    changed_files: usize,
    raw: String,
}

fn batch_row(repo_id: u32, bytes: &[u8]) -> Result<BatchRow, String> {
    let payload: BatchPayload = serde_json::from_slice(bytes).map_err(|_| FAILED)?;
    let raw = std::str::from_utf8(bytes).map_err(|_| FAILED)?.to_owned();
    Ok(BatchRow {
        repo_id,
        scope: payload.scope,
        size_bytes: bytes.len(),
        commit_count: payload.commit_messages.len(),
        diff_lines: payload.filtered_diff.lines().count(),
        changed_files: payload
            .filtered_diff
            .lines()
            .filter(|line| line.starts_with("diff --git "))
            .count(),
        raw,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RejectedRepo {
    repo_id: u32,
    message: String,
}

#[tauri::command]
pub(crate) async fn prepare_git_batch(
    state: State<'_, Desktop>,
    inputs: Vec<PreviewInput>,
) -> Result<BatchReview, String> {
    let job = state.git.start()?;
    let cancel = Arc::clone(&job.cancel);
    if inputs.is_empty() || inputs.len() > MAX_REPOS {
        return Err("请选择要采集的仓库。".into());
    }
    let (picked, current, context) = {
        let db = state.db()?;
        let current = settings::load(&db)?;
        let mut session = state.git.session()?;
        let context = session.context(&current, true)?;
        session.batch = None;
        let mut ids = BTreeSet::new();
        let mut picked = Vec::new();
        for input in inputs {
            if !ids.insert(input.repo_id) {
                return Err("同一仓库不能在一个批次重复上传。".into());
            }
            picked.push((session.repo(input.repo_id)?.path.clone(), input));
        }
        (picked, current, context)
    };
    let target = current.input.api_url;
    let path = current.git_path;
    let alias = current.input.default_alias;
    let (rows, ready, rejected) = tauri::async_runtime::spawn_blocking(move || {
        let git = git::find_git(path.as_deref(), &cancel)?;
        let mut rows = Vec::new();
        let mut ready = Vec::new();
        let mut rejected = Vec::new();
        for (repo, input) in picked {
            if cancel.load(Ordering::Relaxed) {
                return Err("已取消 Git 采集，没有发送任何资料。".into());
            }
            let repo_id = input.repo_id;
            match collect(&git, &repo, &input, &alias, &cancel) {
                Ok(bytes) => {
                    rows.push(batch_row(repo_id, &bytes)?);
                    ready.push((repo_id, bytes));
                }
                Err(message) => rejected.push(RejectedRepo { repo_id, message }),
            }
        }
        if cancel.load(Ordering::Relaxed) {
            return Err("已取消 Git 采集，没有发送任何资料。".into());
        }
        Ok::<_, String>((rows, ready, rejected))
    })
    .await
    .map_err(|_| FAILED)??;
    let mut session = state.git.session()?;
    if job.cancel.load(Ordering::Relaxed) {
        return Err("已取消 Git 采集，没有发送任何资料。".into());
    }
    if session.generation != context.generation {
        return Err(STALE.into());
    }
    let id = if ready.is_empty() {
        None
    } else {
        let id = session.id()?;
        session.batch = Some(Batch {
            id,
            context,
            rows: ready,
        });
        Some(id)
    };
    Ok(BatchReview {
        id,
        target,
        rows,
        rejected,
    })
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RepoDelivery {
    repo_id: u32,
    #[serde(flatten)]
    delivery: Delivery,
}

async fn dispatch_batch<F, Fut>(
    rows: Vec<(u32, Vec<u8>)>,
    mut send: F,
    mut progress: impl FnMut(&RepoDelivery),
) -> Vec<RepoDelivery>
where
    F: FnMut(Vec<u8>) -> Fut,
    Fut: Future<Output = Delivery>,
{
    let mut paused = false;
    let mut reports = Vec::new();
    for (repo_id, bytes) in rows {
        let delivery = if paused {
            Delivery::NotSent {
                message: "批次已暂停，未发送。",
            }
        } else {
            send(bytes).await
        };
        paused |= delivery.stops_batch();
        let report = RepoDelivery { repo_id, delivery };
        progress(&report);
        reports.push(report);
    }
    reports
}

#[tauri::command]
pub(crate) async fn upload_git_batch(
    app: AppHandle,
    state: State<'_, Desktop>,
    id: u32,
    target: String,
) -> Result<Vec<RepoDelivery>, String> {
    let job = state.git.start()?;
    let client = git_upload::client()?;
    let batch = {
        let db = state.db()?;
        let current = settings::load(&db)?;
        let mut session = state.git.session()?;
        let context = session.context(&current, true)?;
        if current.input.api_url != target {
            return Err(STALE.into());
        }
        let batch = session.take_batch(id, &context)?;
        for (repo_id, _) in &batch.rows {
            if let Some(repo) = session.repos.get_mut(repo_id) {
                repo.preview = None;
            }
        }
        batch
    };
    let context = &batch.context;
    let desktop = &*state;
    let client = &client;
    let cancel = &job.cancel;
    let reports = dispatch_batch(
        batch.rows,
        |bytes| async move {
            if cancel.load(Ordering::Relaxed) {
                return Delivery::NotSent {
                    message: "已停止发送剩余仓库。",
                };
            }
            let Ok(token) = delivery_token(desktop, context, true) else {
                return Delivery::NotSent {
                    message: "地址、令牌或自动上传设置已变化，未发送。",
                };
            };
            if cancel.load(Ordering::Relaxed) {
                return Delivery::NotSent {
                    message: "已停止发送剩余仓库。",
                };
            }
            git_upload::send(client, context.origin.clone(), token, bytes).await
        },
        |report| {
            if app.emit_to("main", "git-delivery", report).is_err() {
                eprintln!("Could not notify the main window of Git delivery progress");
            }
        },
    )
    .await;
    Ok(reports)
}

#[tauri::command]
pub(crate) fn cancel_git(state: State<'_, Desktop>) -> Result<(), String> {
    state.git.cancel()?;
    state.git.session()?.batch = None;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_can_only_be_taken_once_for_its_exact_target() {
        let mut session = Session::default();
        let raw = "{\n  \"synthetic\": true\n}\n".to_owned();
        session.repos.insert(
            1,
            Repository {
                path: PathBuf::from("synthetic"),
                preview: Some(Preview {
                    id: 2,
                    raw: raw.clone(),
                    target: "https://fixture.invalid".into(),
                }),
            },
        );
        assert!(session.take_preview(1, 2, "https://other.invalid").is_err());
        assert_eq!(
            session
                .take_preview(1, 2, "https://fixture.invalid")
                .unwrap(),
            raw
        );
        assert!(session
            .take_preview(1, 2, "https://fixture.invalid")
            .is_err());
    }

    #[test]
    fn batch_rows_include_payload_summary_for_review() {
        let raw = concat!(
            r#"{"repoLabel":"fixture","commitRange":"aaa..bbb","#,
            r#""commitMessages":["one","two"],"#,
            r#""filteredDiff":"diff --git a/x b/x\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/y b/y\n+new\n","#,
            r#""projectBrief":"brief"}"#
        );
        let row = batch_row(7, raw.as_bytes()).unwrap();
        let value = serde_json::to_value(&row).unwrap();
        assert_eq!(value["repoId"], 7);
        assert_eq!(value["repoLabel"], "fixture");
        assert_eq!(value["commitRange"], "aaa..bbb");
        assert_eq!(value["sizeBytes"], raw.len());
        assert_eq!(value["commitCount"], 2);
        assert_eq!(value["diffLines"], 6);
        assert_eq!(value["changedFiles"], 2);
        assert_eq!(value["raw"], raw);
    }

    #[test]
    fn batch_needs_opt_in_and_cannot_be_reused_after_settings_change() {
        let state = GitState::default();
        let mut saved = settings::Settings::default();
        saved.input.api_url = "https://fixture.invalid".into();
        let mut session = state.session().unwrap();
        session.token = Some((
            saved.input.api_url.clone(),
            HeaderValue::from_static("mock"),
        ));
        assert!(session.context(&saved, true).is_err());
        saved.input.auto_upload = true;
        let context = session.context(&saved, true).unwrap();
        session.batch = Some(Batch {
            id: 1,
            context: context.clone(),
            rows: vec![(7, vec![1, 2, 3])],
        });
        assert!(session.take_batch(2, &context).is_err());
        assert_eq!(
            session.take_batch(1, &context).unwrap().rows,
            vec![(7, vec![1, 2, 3])]
        );
        assert!(session.take_batch(1, &context).is_err());
        session.batch = Some(Batch {
            id: 2,
            context: context.clone(),
            rows: vec![],
        });
        drop(session);

        state.settings_changed(true).unwrap();
        let mut session = state.session().unwrap();
        assert!(session.token.is_none());
        assert!(session.take_batch(2, &context).is_err());
        assert!(session.context(&saved, true).is_err());
    }

    #[test]
    fn batch_continues_after_a_single_rejection_but_stops_after_unknown_delivery() {
        let mut attempted = Vec::new();
        let reports = tauri::async_runtime::block_on(dispatch_batch(
            vec![(1, vec![1]), (2, vec![2]), (3, vec![3]), (4, vec![4])],
            |bytes| {
                attempted.push(bytes[0]);
                std::future::ready(match bytes[0] {
                    1 => Delivery::Rejected {
                        message: "rejected",
                    },
                    2 => Delivery::Saved {
                        source_id: "synthetic-id".into(),
                    },
                    _ => Delivery::Unknown { message: "unknown" },
                })
            },
            |_| (),
        ));
        assert_eq!(attempted, [1, 2, 3]);
        assert!(matches!(reports[3].delivery, Delivery::NotSent { .. }));
    }
}
