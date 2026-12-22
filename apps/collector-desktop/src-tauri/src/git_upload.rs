use reqwest::{header, Client, StatusCode, Url};
use serde::{Deserialize, Serialize};
use std::time::Duration;

const PATH: &str = "/api/v1/ingest/git-summary";
const MAX_RESPONSE_BYTES: usize = 4 * 1024;
const UNKNOWN: &str = "无法确认是否已生成草稿。请先到知枝来源页核对，不要直接重发。";
const NO_PROVIDER: &str = "知枝尚未配置解析模型，未生成草稿。请先在知枝服务端配置解析模型。";
const MODEL_FAILED: &str = "知枝的解析模型请求失败，未生成草稿。请稍后重试。";
const TIMED_OUT: &str = "知枝生成摘要超时，未生成草稿。请稍后重试或缩小提交范围。";
const SERVER_FAILED: &str = "知枝处理请求失败，未生成草稿。请稍后重试。";

pub(crate) fn authorization(token: &str) -> Result<header::HeaderValue, String> {
    let valid = token.strip_prefix("zzpat_").is_some_and(|suffix| {
        suffix.len() == 43
            && suffix
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    });
    let error = "请输入知枝的 Git 采集令牌（zzpat_ 开头）。";
    if !valid {
        return Err(error.into());
    }
    let mut value = header::HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| error)?;
    value.set_sensitive(true);
    Ok(value)
}

pub(crate) fn client() -> Result<Client, String> {
    Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(70))
        .build()
        .map_err(|_| "无法初始化知枝上传连接。".into())
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub(crate) enum Delivery {
    Saved {
        #[serde(rename = "sourceId")]
        source_id: String,
    },
    Rejected {
        message: &'static str,
    },
    Paused {
        message: &'static str,
    },
    Unknown {
        message: &'static str,
    },
    NotSent {
        message: &'static str,
    },
}

impl Delivery {
    pub(crate) fn stops_batch(&self) -> bool {
        !matches!(self, Self::Saved { .. } | Self::Rejected { .. })
    }
}

fn rejected(status: StatusCode) -> Delivery {
    let message = match status {
        StatusCode::BAD_REQUEST
        | StatusCode::PAYLOAD_TOO_LARGE
        | StatusCode::UNPROCESSABLE_ENTITY => {
            return Delivery::Rejected {
                message: "知枝拒绝了这份 Git 材料。请核对提交范围和服务版本。",
            };
        }
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            "知枝没有接受采集令牌。请检查令牌是否已过期或撤销。"
        }
        StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED => {
            "此 API 地址没有知枝 Git 采集入口。请核对服务地址和版本。"
        }
        StatusCode::TOO_MANY_REQUESTS => "知枝暂时限制了请求，未发送其余仓库。",
        status if status.is_redirection() => "知枝返回了重定向。采集器没有跟随，请核对 API 地址。",
        _ => return Delivery::Unknown { message: UNKNOWN },
    };
    Delivery::Paused { message }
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
    Delivery::Paused { message }
}

fn saved(bytes: &[u8]) -> Delivery {
    let result = serde_json::from_slice::<DraftResult>(bytes).ok();
    match result {
        Some(DraftResult { source_id })
            if source_id.strip_prefix("src_").is_some_and(|id| {
                id.len() == 19
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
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
    payload: Vec<u8>,
) -> reqwest::Result<reqwest::Request> {
    origin.set_path(PATH);
    client
        .post(origin)
        .header(header::AUTHORIZATION, token)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::ACCEPT, "application/json")
        .body(payload)
        .build()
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

// The endpoint and authorization are derived only from the saved, confirmed API origin.
pub(crate) async fn send(
    client: &Client,
    origin: Url,
    token: header::HeaderValue,
    payload: Vec<u8>,
) -> Delivery {
    let Ok(request) = request(client, origin, token, payload) else {
        return Delivery::NotSent {
            message: "无法创建上传请求，没有发送资料。",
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_keeps_the_reviewed_bytes_and_uses_the_git_endpoint() {
        let client = client().unwrap();
        let origin = crate::settings::origin("https://fixture.invalid").unwrap();
        let token = authorization(&format!("zzpat_{}", "x".repeat(43))).unwrap();
        let reviewed = "{\n  \"repoLabel\": \"合成仓库\"\n}\n".as_bytes();
        let request = request(&client, origin, token, reviewed.to_vec()).unwrap();
        assert_eq!(request.method(), &reqwest::Method::POST);
        assert_eq!(
            request.url().as_str(),
            "https://fixture.invalid/api/v1/ingest/git-summary"
        );
        assert_eq!(request.headers()[header::CONTENT_TYPE], "application/json");
        assert!(request.headers()[header::AUTHORIZATION].is_sensitive());
        assert_eq!(
            request.body().and_then(reqwest::Body::as_bytes),
            Some(reviewed)
        );
    }

    #[test]
    fn verifies_the_token_and_classifies_ambiguous_results_without_retrying() {
        assert!(authorization("github-token").is_err());
        assert!(authorization(&format!("zzpat_{}", "x".repeat(43)))
            .unwrap()
            .is_sensitive());
        assert!(!rejected(StatusCode::BAD_REQUEST).stops_batch());
        for status in [
            StatusCode::UNAUTHORIZED,
            StatusCode::FOUND,
            StatusCode::GATEWAY_TIMEOUT,
        ] {
            assert!(rejected(status).stops_batch());
        }
        assert!(matches!(
            saved(br#"{"sourceId":"src_0123456789012345678"}"#),
            Delivery::Saved { .. }
        ));
        assert!(matches!(
            saved(br#"{"sourceId":"not-a-source-id"}"#),
            Delivery::Unknown { .. }
        ));
    }

    #[test]
    fn recognizes_structured_server_failures_but_not_ambiguous_errors() {
        let envelope =
            |code: &str| format!(r#"{{"error":{{"code":"{code}","message":"hidden"}}}}"#);
        assert!(matches!(
            server_failure(StatusCode::SERVICE_UNAVAILABLE, envelope("PLUGIN_UNAVAILABLE").as_bytes()),
            Delivery::Paused { message } if message == NO_PROVIDER
        ));
        assert!(matches!(
            server_failure(StatusCode::BAD_GATEWAY, envelope("LLM_PROVIDER_ERROR").as_bytes()),
            Delivery::Paused { message } if message == MODEL_FAILED
        ));
        assert!(matches!(
            server_failure(StatusCode::GATEWAY_TIMEOUT, envelope("LLM_PROVIDER_ERROR").as_bytes()),
            Delivery::Paused { message } if message == TIMED_OUT
        ));
        assert!(matches!(
            server_failure(StatusCode::INTERNAL_SERVER_ERROR, envelope("INTERNAL_ERROR").as_bytes()),
            Delivery::Paused { message } if message == SERVER_FAILED
        ));
        for (status, body) in [
            (
                StatusCode::BAD_GATEWAY,
                br#"<html>bad gateway</html>"#.as_slice(),
            ),
            (
                StatusCode::SERVICE_UNAVAILABLE,
                br#"{"error":{"code":"INTERNAL_ERROR"}}"#.as_slice(),
            ),
            (
                StatusCode::GATEWAY_TIMEOUT,
                br#"{"error":{"code":"PLUGIN_UNAVAILABLE"}}"#.as_slice(),
            ),
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                br#"{"error":{"code":"LLM_PROVIDER_ERROR"}}"#.as_slice(),
            ),
        ] {
            assert!(matches!(
                server_failure(status, body),
                Delivery::Unknown { .. }
            ));
        }
    }
}
