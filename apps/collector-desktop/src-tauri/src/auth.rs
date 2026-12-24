use crate::{git_upload, settings, windows, Desktop};
use reqwest::{header, Client};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::{ErrorKind, Read, Write},
    net::{TcpListener, TcpStream},
    sync::atomic::{AtomicU64, Ordering},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager, State};

const LOGIN_TIMEOUT: Duration = Duration::from_secs(180);
const MAX_REQUEST_BYTES: usize = 16 * 1024;
const LOGOUT_PATH: &str = "/api/v1/collector/logout";
const DESKTOP_AUTH_TOKEN_PATH: &str = "/api/v1/collector/desktop-auth/token";

#[derive(Default)]
pub(crate) struct AuthState {
    generation: AtomicU64,
}

impl AuthState {
    fn next_generation(&self) -> u64 {
        self.generation.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub(crate) fn cancel(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
    }

    fn is_current(&self, gen: u64) -> bool {
        self.generation.load(Ordering::SeqCst) == gen
    }
}

fn random_base64url(bytes: usize) -> Result<String, String> {
    let mut buf = vec![0u8; bytes];
    getrandom::fill(&mut buf).map_err(|_| "无法生成安全的登录随机数。".to_owned())?;
    Ok(base64url(&buf))
}

fn base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(ALPHABET[(n >> 18) as usize & 63] as char);
        out.push(ALPHABET[(n >> 12) as usize & 63] as char);
        if chunk.len() > 1 {
            out.push(ALPHABET[(n >> 6) as usize & 63] as char);
        }
        if chunk.len() > 2 {
            out.push(ALPHABET[n as usize & 63] as char);
        }
    }
    out
}

fn challenge_for(verifier: &str) -> String {
    base64url(&Sha256::digest(verifier.as_bytes()))
}

fn fingerprint(challenge: &str) -> String {
    let head: String = challenge.chars().take(8).collect::<String>().to_uppercase();
    format!("{}-{}", &head[..4], &head[4..])
}

fn device_name() -> String {
    let raw = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_default();
    let cleaned: String = raw
        .chars()
        .filter(|ch| !ch.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(60)
        .collect();
    if cleaned.is_empty() {
        "本机设备".into()
    } else {
        cleaned
    }
}

pub(crate) fn hydrate_saved_auth(state: &Desktop) -> Result<(), String> {
    let (api_url, stored) = {
        let db = state.db()?;
        let saved = settings::load(&db)?;
        let stored = settings::load_auth(&db)?;
        (saved.input.api_url, stored)
    };
    if let Some(auth) = stored {
        if !api_url.is_empty() && auth.api_url == api_url {
            if let Ok(header_value) = git_upload::authorization(auth.token.trim()) {
                state
                    .git
                    .set_token(api_url.clone(), Some(header_value.clone()))?;
                state.uploads.set_token(api_url, Some(header_value))?;
                return Ok(());
            }
        }
    }
    Ok(())
}

pub(crate) fn apply_unified_token(
    state: &Desktop,
    target: String,
    token: Option<String>,
    account_label: String,
) -> Result<(), String> {
    let saved = {
        let db = state.db()?;
        settings::load(&db)?
    };
    if target != saved.input.api_url {
        return Err("知枝 API 地址已变化，请重新核对后再登录。".into());
    }
    match token {
        Some(raw) => {
            let trimmed = raw.trim().to_owned();
            settings::origin(&target).map_err(|_| "请先保存知枝 API 地址。")?;
            let header_value = git_upload::authorization(&trimmed)?;
            {
                let db = state.db()?;
                settings::save_auth(
                    &db,
                    &settings::StoredAuth {
                        api_url: target.clone(),
                        token: trimmed,
                        account_label: sanitize_account_label(&account_label),
                    },
                )?;
            }
            state
                .git
                .set_token(target.clone(), Some(header_value.clone()))?;
            state.uploads.set_token(target, Some(header_value))?;
        }
        None => {
            {
                let db = state.db()?;
                settings::clear_auth(&db)?;
            }
            state.git.set_token(target.clone(), None)?;
            state.uploads.set_token(target, None)?;
        }
    }
    Ok(())
}

fn sanitize_account_label(raw: &str) -> String {
    raw.chars()
        .filter(|ch| !ch.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(60)
        .collect()
}

fn percent_decode_form(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hi = (bytes[i + 1] as char).to_digit(16);
                let lo = (bytes[i + 2] as char).to_digit(16);
                if let (Some(h), Some(l)) = (hi, lo) {
                    out.push(((h << 4) | l) as u8);
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            byte => {
                out.push(byte);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_form_body(body: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in body.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        map.insert(percent_decode_form(key), percent_decode_form(value));
    }
    map
}

fn read_http_request(stream: &mut TcpStream) -> Option<String> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 2048];
    let mut expected_total: Option<usize> = None;
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if buffer.len() + n > MAX_REQUEST_BYTES {
                    return None;
                }
                buffer.extend_from_slice(&chunk[..n]);
                if expected_total.is_none() {
                    if let Some(pos) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                        let header_end = pos + 4;
                        let headers = String::from_utf8_lossy(&buffer[..pos]);
                        let content_length = headers
                            .lines()
                            .skip(1)
                            .find_map(|line| {
                                let (name, value) = line.split_once(':')?;
                                if name.eq_ignore_ascii_case("content-length") {
                                    value.trim().parse::<usize>().ok()
                                } else {
                                    None
                                }
                            })
                            .unwrap_or(0);
                        if header_end + content_length > MAX_REQUEST_BYTES {
                            return None;
                        }
                        expected_total = Some(header_end + content_length);
                    }
                }
                if let Some(total) = expected_total {
                    if buffer.len() >= total {
                        break;
                    }
                }
            }
            Err(err)
                if err.kind() == ErrorKind::WouldBlock || err.kind() == ErrorKind::TimedOut =>
            {
                break;
            }
            Err(_) => return None,
        }
    }
    String::from_utf8(buffer).ok()
}

fn write_html_response(stream: &mut TcpStream, status: &str, title: &str, message: &str) {
    let html = format!(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>{title}</title>\
         <style>body{{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f6f1;color:#172922;font:15px/1.6 system-ui,sans-serif;}}\
         main{{max-width:420px;padding:28px 32px;border:1px solid #b4c2b2;border-radius:12px;background:#fffdf9;text-align:center;}}\
         h1{{margin:0 0 10px;font-size:20px;color:#1f5e47;}}p{{margin:0;color:#495b53;}}</style>\
         </head><body><main><h1>{title}</h1><p>{message}</p></main></body></html>"
    );
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'\r\nConnection: close\r\n\r\n{html}",
        html.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

enum CallbackOutcome {
    Success { code: String, account: String },
    BadRequest(&'static str),
}

fn handle_callback_request(raw: &str, expected_state: &str) -> CallbackOutcome {
    let Some((head, body)) = raw.split_once("\r\n\r\n") else {
        return CallbackOutcome::BadRequest("请求格式无效，请回到桌面采集器重试。");
    };
    let request_line = head.lines().next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");
    if method != "POST" || (path != "/callback" && !path.starts_with("/callback?")) {
        return CallbackOutcome::BadRequest("无效的登录回调请求。");
    }
    let fields = parse_form_body(body);
    let state = fields.get("state").map(String::as_str).unwrap_or("");
    if state != expected_state {
        return CallbackOutcome::BadRequest("登录状态校验失败，请回到知枝桌面采集器重新发起登录。");
    }
    // The callback carries only a one-time code. The token is minted by the
    // server after this process proves it holds the session verifier, so a
    // forged authorization link cannot deliver a token to another client.
    let code = fields.get("code").map(String::as_str).unwrap_or("").trim();
    if code.len() != 43
        || !code
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return CallbackOutcome::BadRequest("未收到有效的知枝授权码，请重试。");
    }
    let account = fields.get("account").cloned().unwrap_or_default();
    CallbackOutcome::Success {
        code: code.to_owned(),
        account,
    }
}

async fn exchange_code(
    api_url: &str,
    code: &str,
    verifier: &str,
) -> Result<(String, String), String> {
    let mut url = settings::origin(api_url).map_err(|_| "知枝 API 地址无效。".to_owned())?;
    url.set_path(DESKTOP_AUTH_TOKEN_PATH);
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| "无法连接知枝服务兑换授权码。".to_owned())?;
    let payload = serde_json::json!({ "code": code, "verifier": verifier }).to_string();
    let response = client
        .post(url)
        .header(header::CONTENT_TYPE, "application/json")
        .body(payload)
        .send()
        .await
        .map_err(|_| "无法连接知枝服务兑换授权码。".to_owned())?;
    if !response.status().is_success() {
        return Err("授权码已过期或已被使用，请重新发起登录。".into());
    }
    let text = response
        .text()
        .await
        .map_err(|_| "知枝服务返回的授权结果无效。".to_owned())?;
    let body: serde_json::Value =
        serde_json::from_str(&text).map_err(|_| "知枝服务返回的授权结果无效。".to_owned())?;
    let token = body
        .get("token")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_owned();
    git_upload::authorization(&token)?;
    let account = body
        .get("accountLabel")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_owned();
    Ok((token, account))
}

#[tauri::command]
pub(crate) async fn start_web_login(
    app: AppHandle,
    state: State<'_, Desktop>,
) -> Result<String, String> {
    let saved = {
        let db = state.db()?;
        settings::load(&db)?
    };
    let api_url = saved.input.api_url.clone();
    settings::origin(&api_url).map_err(|_| "请先保存知枝 API 地址。")?;
    let web_base = if saved.input.site_url.is_empty() {
        api_url.clone()
    } else {
        saved.input.site_url.clone()
    };
    let mut login_url = settings::origin(&web_base).map_err(|_| "请先保存有效的知枝服务地址。")?;

    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|_| "无法启动本机登录回调监听端口。".to_owned())?;
    let port = listener
        .local_addr()
        .map_err(|_| "无法获取本机登录回调端口。".to_owned())?
        .port();
    listener
        .set_nonblocking(true)
        .map_err(|_| "无法配置本机登录回调监听。".to_owned())?;

    let nonce = random_base64url(32)?;
    // The verifier never leaves this process. The browser only carries its
    // SHA-256 challenge, binding the authorization to this desktop session.
    let verifier = random_base64url(32)?;
    let challenge = challenge_for(&verifier);
    let started = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or(0);
    login_url.set_path("/desktop-auth");
    login_url
        .query_pairs_mut()
        .append_pair("port", &port.to_string())
        .append_pair("state", &nonce)
        .append_pair("challenge", &challenge)
        .append_pair("device", &device_name())
        .append_pair("started", &started.to_string());

    let gen = state.auth.next_generation();
    let app_handle = app.clone();
    thread::spawn(move || {
        let deadline = Instant::now() + LOGIN_TIMEOUT;
        while Instant::now() < deadline {
            let Some(desktop) = app_handle.try_state::<Desktop>() else {
                return;
            };
            if !desktop.auth.is_current(gen) {
                return;
            }
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let Some(raw) = read_http_request(&mut stream) else {
                        write_html_response(
                            &mut stream,
                            "400 Bad Request",
                            "登录未完成",
                            "未收到完整的登录回调请求，请回到知枝桌面采集器重试。",
                        );
                        continue;
                    };
                    match handle_callback_request(&raw, &nonce) {
                        CallbackOutcome::Success { code, account } => {
                            let exchanged = tauri::async_runtime::block_on(exchange_code(
                                &api_url, &code, &verifier,
                            ));
                            let result = exchanged.and_then(|(token, exchanged_account)| {
                                let label = if exchanged_account.is_empty() {
                                    account
                                } else {
                                    exchanged_account
                                };
                                apply_unified_token(
                                    desktop.inner(),
                                    api_url.clone(),
                                    Some(token),
                                    label,
                                )
                            });
                            match result {
                                Ok(()) => {
                                    write_html_response(
                                        &mut stream,
                                        "200 OK",
                                        "登录成功",
                                        "已连接知枝桌面采集器，现在可以关闭此标签页并返回桌面应用。",
                                    );
                                    let _ = app_handle.emit_to("main", "auth-changed", ());
                                    windows::report(windows::show_main(&app_handle));
                                    return;
                                }
                                Err(_) => {
                                    write_html_response(
                                        &mut stream,
                                        "409 Conflict",
                                        "登录未完成",
                                        "授权兑换失败或知枝 API 地址已变更，请回到桌面采集器重新发起登录。",
                                    );
                                    return;
                                }
                            }
                        }
                        CallbackOutcome::BadRequest(message) => {
                            write_html_response(
                                &mut stream,
                                "400 Bad Request",
                                "登录未完成",
                                message,
                            );
                        }
                    }
                }
                Err(err) if err.kind() == ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(100));
                }
                Err(_) => return,
            }
        }
    });

    tauri_plugin_opener::open_url(login_url.as_str(), None::<&str>)
        .map_err(|_| "无法打开浏览器进行网页登录。".to_owned())?;
    Ok(fingerprint(&challenge))
}

#[tauri::command]
pub(crate) fn cancel_web_login(state: State<'_, Desktop>) {
    state.auth.cancel();
}

#[tauri::command]
pub(crate) async fn set_collector_token(
    app: AppHandle,
    state: State<'_, Desktop>,
    target: String,
    token: Option<String>,
) -> Result<(), String> {
    state.auth.cancel();
    apply_unified_token(state.inner(), target, token, String::new())?;
    let _ = app.emit_to("main", "auth-changed", ());
    Ok(())
}

#[tauri::command]
pub(crate) async fn logout_collector(
    app: AppHandle,
    state: State<'_, Desktop>,
) -> Result<(), String> {
    state.auth.cancel();
    let (api_url, stored) = {
        let db = state.db()?;
        let saved = settings::load(&db)?;
        let stored = settings::load_auth(&db)?;
        (saved.input.api_url, stored)
    };
    if let Some(auth) = stored {
        if let (Ok(mut url), Ok(header_value)) = (
            settings::origin(&auth.api_url),
            git_upload::authorization(auth.token.trim()),
        ) {
            url.set_path(LOGOUT_PATH);
            if let Ok(client) = Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(5))
                .build()
            {
                let _ = client
                    .post(url)
                    .header(header::AUTHORIZATION, header_value)
                    .send()
                    .await;
            }
        }
    }
    {
        let db = state.db()?;
        settings::clear_auth(&db)?;
    }
    state.git.set_token(api_url.clone(), None)?;
    state.uploads.set_token(api_url, None)?;
    let _ = app.emit_to("main", "auth-changed", ());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn challenge_is_sha256_of_the_verifier() {
        // RFC 7636 appendix B test vector.
        assert_eq!(
            challenge_for("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        assert_eq!(random_base64url(32).unwrap().len(), 43);
    }

    #[test]
    fn parses_form_encoded_callback_and_rejects_bad_state() {
        let valid_code = "A".repeat(43);
        let body = format!(
            "state=abc123state&code={valid_code}&account=%E7%9F%A5%E6%9E%9D%E7%94%A8%E6%88%B7"
        );
        let req = format!(
            "POST /callback HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        match handle_callback_request(&req, "abc123state") {
            CallbackOutcome::Success { code, account } => {
                assert_eq!(code, valid_code);
                assert_eq!(account, "知枝用户");
            }
            CallbackOutcome::BadRequest(msg) => panic!("unexpected error: {msg}"),
        }
        assert!(matches!(
            handle_callback_request(&req, "wrong-state"),
            CallbackOutcome::BadRequest(_)
        ));
    }
}
