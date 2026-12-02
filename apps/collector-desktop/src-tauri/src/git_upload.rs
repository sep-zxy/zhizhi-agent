use reqwest::{header, Client, StatusCode, Url};
use serde::{Deserialize, Serialize};
use std::time::Duration;

const PATH: &str = "/api/v1/ingest/git-summary";
const MAX_RESPONSE_BYTES: usize = 4 * 1024;
const UNKNOWN: &str = "无法确认是否已生成草稿。请先到知枝来源页核对，不要直接重发。";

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
    if reply.status() != StatusCode::CREATED {
        return rejected(reply.status());
    }
    let mut bytes = Vec::new();
    loop {
        match reply.chunk().await {
            Ok(None) => return saved(&bytes),
            Ok(Some(part)) if part.len() <= MAX_RESPONSE_BYTES - bytes.len() => {
                bytes.extend_from_slice(&part)
            }
            _ => return Delivery::Unknown { message: UNKNOWN },
        }
    }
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
}
