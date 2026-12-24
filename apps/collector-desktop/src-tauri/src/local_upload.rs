use crate::{git_upload, inbox, settings, Desktop};
use reqwest::{header, Client, StatusCode, Url};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Mutex, MutexGuard},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager, State};

const PATH: &str = "/api/v1/ingest/local-file";
const MAX_RESPONSE_BYTES: usize = 4 * 1024;
pub(crate) const MAX_FILE_BYTES: usize = 10 * 1024 * 1024;
const MAX_TITLE_CHARS: usize = 200;

const UNKNOWN: &str = "无法确认知枝是否已收到这份资料。请先到知枝来源页核对，不要直接重发。";
const NO_TOKEN: &str = "请先在设置中通过网页登录知枝账号。";
const NO_API: &str = "请先保存知枝 API 地址。";
const NO_PROVIDER: &str = "知枝尚未配置解析模型，未生成草稿。请先在知枝服务端配置解析模型。";
const MODEL_FAILED: &str = "知枝的解析模型请求失败，未生成草稿。请稍后重试。";
const TIMED_OUT: &str = "知枝解析超时，未生成草稿。请稍后重试或拆分资料。";
const SERVER_FAILED: &str = "知枝处理请求失败，未生成草稿。请稍后重试。";
const REJECTED: &str = "知枝拒绝了这份资料，未生成草稿。请检查标题和文件内容。";
const TOO_LARGE: &str = "资料超过 10 MiB 上传上限，仅保存在本机收件箱。";
const TOO_LARGE_REMOTE: &str = "资料超过知枝 10 MiB 上传上限，未生成草稿。";
const TOKEN_REJECTED: &str = "知枝登录凭据已失效或被撤销，请重新通过网页登录。";
const NO_ENDPOINT: &str = "此 API 地址没有知枝本地上传入口。请核对服务地址和版本。";
const RATE_LIMITED: &str = "知枝暂时限制了请求，请稍后重试。";
const REDIRECTED: &str = "知枝返回了重定向。采集器没有跟随，请核对 API 地址。";
const BUILD_FAILED: &str = "无法创建上传请求，没有发送资料。";
const CLIENT_FAILED: &str = "无法初始化知枝上传连接。";
const READ_FAILED: &str = "无法读取本机资料，未上传。";
const CONFIG_FAILED: &str = "无法读取采集器设置。";
const MISSING_ITEM: &str = "资料已从本机收件箱删除，未上传。";
const UNSUPPORTED_KIND: &str = "这份本机资料类型不支持上传。";

pub(crate) fn authorization(token: &str) -> Result<header::HeaderValue, String> {
    let valid = token.strip_prefix("zzpat_").is_some_and(|suffix| {
        suffix.len() == 43
            && suffix
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    });
    let error = "请输入知枝的桌面上传令牌（zzpat_ 开头）。";
    if !valid {
        return Err(error.into());
    }
    let mut value = header::HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| error)?;
    value.set_sensitive(true);
    Ok(value)
}

pub(crate) fn percent_encode(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(*byte, b'-' | b'.' | b'_' | b'~') {
            encoded.push(char::from(*byte));
        } else {
            encoded.push('%');
            encoded.push_str(&format!("{byte:02X}"));
        }
    }
    encoded
}

fn upload_title(title: &str) -> String {
    let clean = title
        .chars()
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .collect::<String>();
    let normalized = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut result = String::new();
    let mut units = 0;
    for character in normalized.chars() {
        let next = units + character.len_utf16();
        if next > MAX_TITLE_CHARS {
            break;
        }
        units = next;
        result.push(character);
    }
    if result.is_empty() {
        "本地资料".into()
    } else {
        result
    }
}

fn content_type(kind: &str) -> Option<&'static str> {
    match kind {
        "text" | "txt" => Some("text/plain"),
        "md" => Some("text/markdown"),
        "png" => Some("image/png"),
        "jpg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum UploadStatus {
    Queued,
    Uploading,
    Saved,
    Failed,
    Unknown,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UploadRecord {
    item_id: i64,
    title: String,
    kind: String,
    size_bytes: i64,
    status: UploadStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    updated_at: i64,
}

impl UploadRecord {
    fn queued(item: &inbox::InboxItem) -> Self {
        Self {
            item_id: item.id,
            title: item.title.clone(),
            kind: item.kind.clone(),
            size_bytes: item.size_bytes,
            status: UploadStatus::Queued,
            source_id: None,
            message: Some("等待上传…".into()),
            updated_at: now_millis(),
        }
    }

    fn failed(item: &inbox::InboxItem, message: &str) -> Self {
        Self {
            item_id: item.id,
            title: item.title.clone(),
            kind: item.kind.clone(),
            size_bytes: item.size_bytes,
            status: UploadStatus::Failed,
            source_id: None,
            message: Some(message.into()),
            updated_at: now_millis(),
        }
    }
}

#[derive(Default)]
pub(crate) struct UploadState {
    session: Mutex<UploadSession>,
}

#[derive(Default)]
struct UploadSession {
    token: Option<(String, header::HeaderValue)>,
    records: HashMap<i64, UploadRecord>,
    queue: VecDeque<i64>,
    draining: bool,
}

impl UploadState {
    fn session(&self) -> Result<MutexGuard<'_, UploadSession>, String> {
        self.session
            .lock()
            .map_err(|_| "上传队列状态不可用。".to_owned())
    }

    pub(crate) fn status(&self, target: &str) -> Result<bool, String> {
        Ok(self
            .session()?
            .token
            .as_ref()
            .is_some_and(|(api, _)| api == target))
    }

    pub(crate) fn settings_changed(&self, changed_origin: bool) -> Result<(), String> {
        if changed_origin {
            self.session()?.token = None;
        }
        Ok(())
    }

    pub(crate) fn set_token(
        &self,
        target: String,
        token: Option<header::HeaderValue>,
    ) -> Result<(), String> {
        self.session()?.token = token.map(|value| (target, value));
        Ok(())
    }

    fn token_for(&self, target: &str) -> Result<Option<header::HeaderValue>, String> {
        Ok(self
            .session()?
            .token
            .as_ref()
            .filter(|(api, _)| api == target)
            .map(|(_, value)| value.clone()))
    }

    pub(crate) fn list(&self) -> Result<Vec<UploadRecord>, String> {
        let mut records: Vec<_> = self.session()?.records.values().cloned().collect();
        records.sort_by(|left, right| {
            right
                .updated_at
                .cmp(&left.updated_at)
                .then_with(|| right.item_id.cmp(&left.item_id))
        });
        Ok(records)
    }

    fn enqueue(&self, record: UploadRecord) -> Result<(UploadRecord, bool), String> {
        let mut session = self.session()?;
        if let Some(existing) = session.records.get(&record.item_id) {
            if matches!(
                existing.status,
                UploadStatus::Queued | UploadStatus::Uploading | UploadStatus::Saved
            ) {
                return Ok((existing.clone(), false));
            }
        }
        session.records.insert(record.item_id, record.clone());
        session.queue.push_back(record.item_id);
        let start = !session.draining;
        if start {
            session.draining = true;
        }
        Ok((record, start))
    }

    fn record_failed(&self, record: UploadRecord) -> Result<UploadRecord, String> {
        let mut session = self.session()?;
        session.records.insert(record.item_id, record.clone());
        Ok(record)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Delivery {
    Saved { source_id: String },
    Failed { message: &'static str },
    Unknown { message: &'static str },
}

impl Delivery {
    fn failed(message: &'static str) -> Self {
        Self::Failed { message }
    }
}

fn rejected(status: StatusCode) -> Delivery {
    let message = match status {
        StatusCode::BAD_REQUEST
        | StatusCode::UNSUPPORTED_MEDIA_TYPE
        | StatusCode::UNPROCESSABLE_ENTITY => REJECTED,
        StatusCode::PAYLOAD_TOO_LARGE => TOO_LARGE_REMOTE,
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => TOKEN_REJECTED,
        StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED => NO_ENDPOINT,
        StatusCode::TOO_MANY_REQUESTS => RATE_LIMITED,
        status if status.is_redirection() => REDIRECTED,
        _ => return Delivery::Unknown { message: UNKNOWN },
    };
    Delivery::Failed { message }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DraftResult {
    source_id: String,
}

#[derive(Deserialize)]
struct ErrorEnvelope {
    error: ErrorDetail,
}

#[derive(Deserialize)]
struct ErrorDetail {
    code: String,
}

fn server_failure(status: StatusCode, bytes: &[u8]) -> Delivery {
    let code = serde_json::from_slice::<ErrorEnvelope>(bytes)
        .ok()
        .map(|envelope| envelope.error.code);
    let message = match (status, code.as_deref()) {
        (StatusCode::SERVICE_UNAVAILABLE, Some("PLUGIN_UNAVAILABLE")) => NO_PROVIDER,
        (StatusCode::BAD_GATEWAY, Some("LLM_PROVIDER_ERROR")) => MODEL_FAILED,
        (StatusCode::GATEWAY_TIMEOUT, Some("LLM_PROVIDER_ERROR")) => TIMED_OUT,
        (StatusCode::INTERNAL_SERVER_ERROR, Some("INTERNAL_ERROR")) => SERVER_FAILED,
        _ => return Delivery::Unknown { message: UNKNOWN },
    };
    Delivery::Failed { message }
}

fn saved(bytes: &[u8]) -> Delivery {
    match serde_json::from_slice::<DraftResult>(bytes) {
        Ok(DraftResult { source_id })
            if source_id.strip_prefix("src_").is_some_and(|id| {
                id.len() == 19
                    && id
                        .bytes()
                        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
            }) =>
        {
            Delivery::Saved { source_id }
        }
        _ => Delivery::Unknown { message: UNKNOWN },
    }
}

fn request(
    client: &Client,
    mut origin: Url,
    token: header::HeaderValue,
    mime: &'static str,
    title: &str,
    filename: Option<&str>,
    payload: Vec<u8>,
) -> reqwest::Result<reqwest::Request> {
    origin.set_path(PATH);
    let mut builder = client
        .post(origin)
        .header(header::AUTHORIZATION, token)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT, "application/json")
        .header("x-zhizhi-title", percent_encode(title));
    if let Some(filename) = filename {
        builder = builder.header("x-zhizhi-filename", percent_encode(filename));
    }
    builder.body(payload).build()
}

async fn read_body(reply: &mut reqwest::Response) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    loop {
        match reply.chunk().await {
            Ok(None) => return Some(bytes),
            Ok(Some(part)) if part.len() <= MAX_RESPONSE_BYTES - bytes.len() => {
                bytes.extend_from_slice(&part)
            }
            _ => return None,
        }
    }
}

async fn send(
    client: &Client,
    origin: Url,
    token: header::HeaderValue,
    mime: &'static str,
    title: &str,
    filename: Option<&str>,
    payload: Vec<u8>,
) -> Delivery {
    let Ok(request) = request(client, origin, token, mime, title, filename, payload) else {
        return Delivery::Failed {
            message: BUILD_FAILED,
        };
    };
    let Ok(mut reply) = client.execute(request).await else {
        return Delivery::Unknown { message: UNKNOWN };
    };
    let status = reply.status();
    if status == StatusCode::CREATED {
        return match read_body(&mut reply).await {
            Some(bytes) => saved(&bytes),
            None => Delivery::Unknown { message: UNKNOWN },
        };
    }
    if matches!(
        status,
        StatusCode::INTERNAL_SERVER_ERROR
            | StatusCode::BAD_GATEWAY
            | StatusCode::SERVICE_UNAVAILABLE
            | StatusCode::GATEWAY_TIMEOUT
    ) {
        return match read_body(&mut reply).await {
            Some(bytes) => server_failure(status, &bytes),
            None => Delivery::Unknown { message: UNKNOWN },
        };
    }
    rejected(status)
}

struct Prepared {
    origin: Url,
    token: header::HeaderValue,
    mime: &'static str,
    title: String,
    filename: Option<String>,
    body: Vec<u8>,
}

fn prepare(app: &AppHandle, record: &UploadRecord) -> Result<Prepared, Delivery> {
    if record.size_bytes > MAX_FILE_BYTES as i64 {
        return Err(Delivery::failed(TOO_LARGE));
    }
    let state = app.state::<Desktop>();
    let db = state.db().map_err(|_| Delivery::failed(READ_FAILED))?;
    let current = settings::load(&db).map_err(|_| Delivery::failed(CONFIG_FAILED))?;
    if current.input.api_url.is_empty() {
        return Err(Delivery::failed(NO_API));
    }
    let origin = settings::origin(&current.input.api_url).map_err(|_| Delivery::failed(NO_API))?;
    let token = state
        .uploads
        .token_for(&current.input.api_url)
        .map_err(|_| Delivery::failed(READ_FAILED))?
        .ok_or_else(|| Delivery::failed(NO_TOKEN))?;
    let item = inbox::get(&db, record.item_id).map_err(|_| Delivery::failed(MISSING_ITEM))?;
    if item.size_bytes > MAX_FILE_BYTES as i64 {
        return Err(Delivery::failed(TOO_LARGE));
    }
    let mime = content_type(&item.kind).ok_or_else(|| Delivery::failed(UNSUPPORTED_KIND))?;
    let body = inbox::read_body(&db, record.item_id).map_err(|_| Delivery::failed(READ_FAILED))?;
    if body.len() > MAX_FILE_BYTES {
        return Err(Delivery::failed(TOO_LARGE));
    }
    let title = upload_title(&item.title);
    let filename = (item.kind != "text").then(|| title.clone());
    Ok(Prepared {
        origin,
        token,
        mime,
        title,
        filename,
        body,
    })
}

fn emit(app: &AppHandle, record: &UploadRecord) {
    if app.emit("upload-status", record).is_err() {
        eprintln!("Could not notify windows about upload status");
    }
}

fn finish(app: &AppHandle, item_id: i64, delivery: Delivery) {
    let state = app.state::<Desktop>();
    let Ok(mut session) = state.uploads.session() else {
        return;
    };
    let Some(record) = session.records.get_mut(&item_id) else {
        return;
    };
    record.updated_at = now_millis();
    match delivery {
        Delivery::Saved { source_id } => {
            record.status = UploadStatus::Saved;
            record.source_id = Some(source_id);
            record.message = Some("已生成知枝草稿。".into());
        }
        Delivery::Failed { message } => {
            record.status = UploadStatus::Failed;
            record.source_id = None;
            record.message = Some(message.into());
        }
        Delivery::Unknown { message } => {
            record.status = UploadStatus::Unknown;
            record.source_id = None;
            record.message = Some(message.into());
        }
    }
    let record = record.clone();
    drop(session);
    emit(app, &record);
}

async fn process_one(app: &AppHandle, record: UploadRecord) {
    let delivery = match prepare(app, &record) {
        Ok(prepared) => match git_upload::client() {
            Ok(client) => {
                send(
                    &client,
                    prepared.origin,
                    prepared.token,
                    prepared.mime,
                    &prepared.title,
                    prepared.filename.as_deref(),
                    prepared.body,
                )
                .await
            }
            Err(_) => Delivery::failed(CLIENT_FAILED),
        },
        Err(delivery) => delivery,
    };
    finish(app, record.item_id, delivery);
}

fn start_worker(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        drain(app).await;
    });
}

async fn drain(app: AppHandle) {
    loop {
        let next = {
            let state = app.state::<Desktop>();
            let Ok(mut session) = state.uploads.session() else {
                return;
            };
            loop {
                match session.queue.pop_front() {
                    Some(id) => {
                        if let Some(record) = session.records.get_mut(&id) {
                            if record.status == UploadStatus::Queued {
                                record.status = UploadStatus::Uploading;
                                record.source_id = None;
                                record.message = Some("正在上传并解析…".into());
                                record.updated_at = now_millis();
                                break Some(record.clone());
                            }
                        }
                    }
                    None => {
                        session.draining = false;
                        break None;
                    }
                }
            }
        };
        let Some(record) = next else {
            break;
        };
        emit(&app, &record);
        process_one(&app, record).await;
    }
}

pub(crate) fn auto_enqueue(app: &AppHandle, item: &inbox::InboxItem, force_upload: bool) {
    let state = app.state::<Desktop>();
    let current = {
        let Ok(db) = state.db() else {
            return;
        };
        match settings::load(&db) {
            Ok(current) => current,
            Err(_) => return,
        }
    };
    if !force_upload && !current.input.upload_on_drop {
        return;
    }
    if !state
        .uploads
        .status(&current.input.api_url)
        .unwrap_or(false)
    {
        if force_upload {
            emit(app, &UploadRecord::failed(item, "未登录，已存本机"));
        }
        return;
    }
    if item.size_bytes > MAX_FILE_BYTES as i64 {
        if let Ok(record) = state
            .uploads
            .record_failed(UploadRecord::failed(item, TOO_LARGE))
        {
            emit(app, &record);
        }
        return;
    }
    match state.uploads.enqueue(UploadRecord::queued(item)) {
        Ok((record, start)) => {
            emit(app, &record);
            if start {
                start_worker(app.clone());
            }
        }
        Err(_) => {}
    }
}

fn upload_ready(state: &Desktop) -> Result<(), String> {
    let current = {
        let db = state.db()?;
        settings::load(&db)?
    };
    if current.input.api_url.is_empty() {
        return Err(NO_API.into());
    }
    settings::origin(&current.input.api_url).map_err(|_| NO_API.to_owned())?;
    if !state.uploads.status(&current.input.api_url)? {
        return Err(NO_TOKEN.into());
    }
    Ok(())
}

fn enqueue_manual(app: &AppHandle, state: &Desktop, item_id: i64) -> Result<UploadRecord, String> {
    upload_ready(state)?;
    let item = {
        let db = state.db()?;
        inbox::get(&db, item_id)?
    };
    if item.size_bytes > MAX_FILE_BYTES as i64 {
        return Err(TOO_LARGE.into());
    }
    let (record, start) = state.uploads.enqueue(UploadRecord::queued(&item))?;
    emit(app, &record);
    if start {
        start_worker(app.clone());
    }
    Ok(record)
}

#[tauri::command]
pub(crate) async fn set_upload_token(
    state: State<'_, Desktop>,
    target: String,
    token: Option<String>,
) -> Result<(), String> {
    let current = {
        let db = state.db()?;
        settings::load(&db)?
    };
    if target != current.input.api_url {
        return Err("知枝 API 地址已变化，请重新核对后输入令牌。".into());
    }
    let value = match token {
        Some(token) => {
            settings::origin(&target).map_err(|_| NO_API.to_owned())?;
            Some(authorization(token.trim())?)
        }
        None => None,
    };
    state.uploads.set_token(target, value)
}

#[tauri::command]
pub(crate) async fn upload_item(
    app: AppHandle,
    state: State<'_, Desktop>,
    item_id: i64,
) -> Result<UploadRecord, String> {
    enqueue_manual(&app, state.inner(), item_id)
}

#[tauri::command]
pub(crate) async fn retry_upload(
    app: AppHandle,
    state: State<'_, Desktop>,
    item_id: i64,
) -> Result<UploadRecord, String> {
    enqueue_manual(&app, state.inner(), item_id)
}

#[tauri::command]
pub(crate) async fn list_uploads(state: State<'_, Desktop>) -> Result<Vec<UploadRecord>, String> {
    state.uploads.list()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_tokens_and_encodes_headers_and_titles() {
        assert!(authorization("github-token").is_err());
        assert!(authorization(&format!("zzpat_{}", "x".repeat(43)))
            .unwrap()
            .is_sensitive());
        assert_eq!(
            percent_encode("周会 记录.md"),
            "%E5%91%A8%E4%BC%9A%20%E8%AE%B0%E5%BD%95.md"
        );
        assert_eq!(upload_title("  \n 知枝\t上传  "), "知枝 上传");
        assert_eq!(
            upload_title(&"\u{1f9ea}".repeat(150))
                .encode_utf16()
                .count(),
            200
        );
    }

    #[test]
    fn request_uses_the_local_file_endpoint_and_keeps_raw_bytes() {
        let client = git_upload::client().unwrap();
        let origin = settings::origin("https://fixture.invalid").unwrap();
        let token = authorization(&format!("zzpat_{}", "x".repeat(43))).unwrap();
        let body = b"\x89PNG\r\n\x1a\nfixture".to_vec();
        let built = request(
            &client,
            origin,
            token,
            "image/png",
            "笔记截图",
            Some("笔记截图.png"),
            body.clone(),
        )
        .unwrap();
        assert_eq!(built.method(), &reqwest::Method::POST);
        assert_eq!(
            built.url().as_str(),
            "https://fixture.invalid/api/v1/ingest/local-file"
        );
        assert_eq!(built.headers()[header::CONTENT_TYPE], "image/png");
        assert_eq!(
            built.headers()["x-zhizhi-title"],
            percent_encode("笔记截图").as_str()
        );
        assert_eq!(
            built.headers()["x-zhizhi-filename"],
            percent_encode("笔记截图.png").as_str()
        );
        assert!(built.headers()[header::AUTHORIZATION].is_sensitive());
        assert_eq!(
            built.body().and_then(reqwest::Body::as_bytes),
            Some(body.as_slice())
        );

        let text_request = request(
            &client,
            settings::origin("https://fixture.invalid").unwrap(),
            authorization(&format!("zzpat_{}", "x".repeat(43))).unwrap(),
            "text/plain",
            "粘贴文字",
            None,
            b"text".to_vec(),
        )
        .unwrap();
        assert!(!text_request.headers().contains_key("x-zhizhi-filename"));
    }

    #[test]
    fn classifies_responses_without_retrying_unknown_outcomes() {
        for status in [
            StatusCode::BAD_REQUEST,
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            StatusCode::UNPROCESSABLE_ENTITY,
            StatusCode::PAYLOAD_TOO_LARGE,
            StatusCode::UNAUTHORIZED,
            StatusCode::FORBIDDEN,
            StatusCode::NOT_FOUND,
            StatusCode::METHOD_NOT_ALLOWED,
            StatusCode::TOO_MANY_REQUESTS,
            StatusCode::FOUND,
        ] {
            assert!(matches!(rejected(status), Delivery::Failed { .. }));
        }
        assert!(matches!(
            rejected(StatusCode::BAD_GATEWAY),
            Delivery::Unknown { .. }
        ));
        assert!(matches!(
            saved(br#"{"sourceId":"src_0123456789012345678"}"#),
            Delivery::Saved { .. }
        ));
        assert!(matches!(
            saved(br#"{"sourceId":"not-a-source-id"}"#),
            Delivery::Unknown { .. }
        ));

        let envelope =
            |code: &str| format!(r#"{{"error":{{"code":"{code}","message":"hidden"}}}}"#);
        assert!(matches!(
            server_failure(StatusCode::SERVICE_UNAVAILABLE, envelope("PLUGIN_UNAVAILABLE").as_bytes()),
            Delivery::Failed { message } if message == NO_PROVIDER
        ));
        assert!(matches!(
            server_failure(StatusCode::BAD_GATEWAY, envelope("LLM_PROVIDER_ERROR").as_bytes()),
            Delivery::Failed { message } if message == MODEL_FAILED
        ));
        assert!(matches!(
            server_failure(StatusCode::GATEWAY_TIMEOUT, envelope("LLM_PROVIDER_ERROR").as_bytes()),
            Delivery::Failed { message } if message == TIMED_OUT
        ));
        assert!(matches!(
            server_failure(StatusCode::INTERNAL_SERVER_ERROR, envelope("INTERNAL_ERROR").as_bytes()),
            Delivery::Failed { message } if message == SERVER_FAILED
        ));
        assert!(matches!(
            server_failure(StatusCode::BAD_GATEWAY, b"<html>gateway</html>"),
            Delivery::Unknown { .. }
        ));
    }

    #[test]
    fn queue_deduplicates_active_items_and_orders_retries() {
        let state = UploadState::default();
        let record = |item_id: i64, status: UploadStatus, updated_at: i64| UploadRecord {
            item_id,
            title: format!("资料 {item_id}"),
            kind: "text".into(),
            size_bytes: 3,
            status,
            source_id: None,
            message: None,
            updated_at,
        };
        let (first, start) = state.enqueue(record(1, UploadStatus::Queued, 1)).unwrap();
        assert!(start);
        assert_eq!(first.status, UploadStatus::Queued);
        let (duplicate, start) = state.enqueue(record(1, UploadStatus::Queued, 2)).unwrap();
        assert!(!start);
        assert_eq!(duplicate.status, UploadStatus::Queued);
        let (second, start) = state.enqueue(record(2, UploadStatus::Queued, 3)).unwrap();
        assert!(!start);
        assert_eq!(second.item_id, 2);
        let (saved, start) = state.enqueue(record(2, UploadStatus::Queued, 4)).unwrap();
        assert!(!start);
        assert_eq!(saved.item_id, 2);
        let records = state.list().unwrap();
        assert_eq!(records.len(), 2);
    }
}
