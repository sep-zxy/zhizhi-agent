use crate::{inbox, Desktop};
use inbox::{Draft, InboxItem, CHUNK_BYTES};
use serde::Deserialize;
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::PathBuf,
    sync::{
        atomic::{AtomicU32, Ordering},
        Mutex,
    },
};
use tauri::{ipc, AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

const STORAGE: &str = "inbox_storage";
const INVALID: &str = "inbox_invalid_transfer";

pub(crate) struct Captures {
    directory: PathBuf,
    serial: AtomicU32,
    active: Mutex<HashMap<String, Transfer>>,
}

struct Transfer {
    id: u32,
    draft: Draft,
    file: File,
    size: u64,
    received: u64,
}

impl Captures {
    pub(crate) fn new(directory: PathBuf) -> Self {
        Self {
            directory,
            serial: AtomicU32::new(1),
            active: Mutex::new(HashMap::new()),
        }
    }
}

impl Transfer {
    fn append(&mut self, offset: u64, bytes: &[u8]) -> Result<(), String> {
        if offset != self.received
            || bytes.is_empty()
            || bytes.len() > CHUNK_BYTES
            || bytes.len() as u64 > self.size - self.received
        {
            return Err(INVALID.into());
        }
        self.file.write_all(bytes).map_err(|_| STORAGE)?;
        self.received += bytes.len() as u64;
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Edit {
    id: i64,
    title: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CaptureInput {
    filename: Option<String>,
    #[serde(default)]
    title: Option<String>,
    size: u64,
    edit: Option<Edit>,
}

#[tauri::command]
pub(crate) async fn begin_capture(
    state: State<'_, Desktop>,
    window: WebviewWindow,
    input: CaptureInput,
) -> Result<u32, String> {
    if input.edit.is_some() && window.label() != "main" {
        return Err(INVALID.into());
    }
    let edit = input
        .edit
        .as_ref()
        .map(|edit| (edit.id, edit.title.as_str()));
    let draft = Draft::with_title(input.filename.as_deref(), input.title.as_deref(), edit)?;
    let capacity = inbox::capacity(&*state.db()?, &draft)?;
    if input.size == 0 {
        return Err("inbox_empty_text".into());
    }
    // A UTF-8 BOM, if present on an imported text file, is not stored.
    if input.size > capacity + 3 {
        return Err("inbox_quota_exceeded".into());
    }
    let captures = &state.captures;
    let id = captures
        .serial
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |id| id.checked_add(1))
        .map_err(|_| STORAGE)?;
    let mut active = captures.active.lock().map_err(|_| STORAGE)?;
    let file = tempfile::tempfile_in(&captures.directory).map_err(|_| STORAGE)?;
    // A reload can start over without owning the previous page's temporary file.
    active.insert(
        window.label().into(),
        Transfer {
            id,
            draft,
            file,
            size: input.size,
            received: 0,
        },
    );
    Ok(id)
}

#[tauri::command]
pub(crate) async fn capture_chunk(
    state: State<'_, Desktop>,
    window: WebviewWindow,
    request: ipc::Request<'_>,
) -> Result<(), String> {
    fn number<T: std::str::FromStr>(request: &ipc::Request<'_>, name: &str) -> Result<T, String> {
        request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse().ok())
            .ok_or_else(|| INVALID.into())
    }
    let id: u32 = number(&request, "x-zhizhi-transfer")?;
    let offset: u64 = number(&request, "x-zhizhi-offset")?;
    let mut active = state.captures.active.lock().map_err(|_| STORAGE)?;
    let transfer = active
        .get_mut(window.label())
        .filter(|entry| entry.id == id)
        .ok_or(INVALID)?;
    let result = (|| match request.body() {
        ipc::InvokeBody::Raw(bytes) => transfer.append(offset, bytes),
        // Tauri may fall back to postMessage on a WebView that blocks the raw protocol.
        ipc::InvokeBody::Json(value) => {
            let values = value
                .as_array()
                .filter(|v| v.len() <= CHUNK_BYTES)
                .ok_or(INVALID)?;
            let bytes: Vec<_> = values
                .iter()
                .map(|value| {
                    value
                        .as_u64()
                        .and_then(|value| u8::try_from(value).ok())
                        .ok_or(INVALID)
                })
                .collect::<Result<_, _>>()?;
            transfer.append(offset, &bytes)
        }
    })();
    if result.is_err() {
        active.remove(window.label());
    }
    result
}

#[tauri::command]
pub(crate) async fn abort_capture(
    state: State<'_, Desktop>,
    window: WebviewWindow,
    id: u32,
) -> Result<(), String> {
    let mut active = state.captures.active.lock().map_err(|_| STORAGE)?;
    if active
        .get(window.label())
        .is_some_and(|entry| entry.id == id)
    {
        active.remove(window.label());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn finish_capture(
    app: AppHandle,
    window: WebviewWindow,
    id: u32,
) -> Result<InboxItem, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Desktop>();
        let mut transfer = {
            let mut active = state.captures.active.lock().map_err(|_| STORAGE)?;
            if !active
                .get(window.label())
                .is_some_and(|entry| entry.id == id)
            {
                return Err(INVALID.into());
            }
            active.remove(window.label()).ok_or(INVALID)?
        };
        if transfer.received != transfer.size {
            return Err(INVALID.into());
        }
        let is_edit = transfer.draft.is_edit();
        let item = inbox::save(
            &mut *state.db()?,
            transfer.draft,
            &mut transfer.file,
            transfer.received,
        )?;
        if app.emit_to("main", "inbox-changed", ()).is_err() {
            eprintln!("Could not notify the inbox window about a saved item");
        }
        let from_float = window.label() == "capture";
        if !is_edit {
            crate::local_upload::auto_enqueue(&app, &item, from_float);
        }
        Ok(item)
    })
    .await
    .map_err(|_| STORAGE)?
}

#[tauri::command]
pub(crate) async fn list_inbox(
    state: State<'_, Desktop>,
    before: Option<i64>,
) -> Result<Vec<InboxItem>, String> {
    inbox::list(&*state.db()?, before)
}

#[tauri::command]
pub(crate) async fn get_entry(state: State<'_, Desktop>, id: i64) -> Result<InboxItem, String> {
    inbox::get(&*state.db()?, id)
}

#[tauri::command]
pub(crate) async fn read_inbox_chunk(
    state: State<'_, Desktop>,
    id: i64,
    offset: usize,
) -> Result<ipc::Response, String> {
    Ok(ipc::Response::new(inbox::read_chunk(
        &*state.db()?,
        id,
        offset,
    )?))
}

#[tauri::command]
pub(crate) async fn delete_entry(state: State<'_, Desktop>, id: i64) -> Result<(), String> {
    inbox::delete(&*state.db()?, id)
}

#[tauri::command]
pub(crate) async fn export_entry(app: AppHandle, id: i64) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Desktop>();
        let entry = inbox::get(&*state.db()?, id)?;
        let extension = if entry.kind == "text" {
            "txt"
        } else {
            &entry.kind
        };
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
            .map_err(|error| {
                if error.kind() == io::ErrorKind::AlreadyExists {
                    "inbox_export_exists"
                } else {
                    "inbox_export_failed"
                }
            })?;
        let result = (|| {
            inbox::write_to(&*state.db()?, id, &mut file)?;
            file.sync_all()
                .map_err(|_| "inbox_export_failed".to_owned())
        })();
        if result.is_err() {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_replayed_gapped_and_oversized_transfer_chunks() {
        let mut transfer = Transfer {
            id: 1,
            draft: Draft::new(None, None).unwrap(),
            file: tempfile::tempfile().unwrap(),
            size: CHUNK_BYTES as u64 + 1,
            received: 0,
        };
        assert!(transfer.append(1, b"x").is_err());
        assert!(transfer.append(0, &vec![b'x'; CHUNK_BYTES + 1]).is_err());
        transfer.append(0, &vec![b'x'; CHUNK_BYTES]).unwrap();
        assert!(transfer.append(0, b"x").is_err());
        assert!(transfer.append(CHUNK_BYTES as u64, b"xx").is_err());
        transfer.append(CHUNK_BYTES as u64, b"x").unwrap();
        assert_eq!(transfer.received, transfer.size);
    }
}
