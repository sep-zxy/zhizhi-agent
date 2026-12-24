use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::{net::IpAddr, path::PathBuf};
use tauri::Url;
use zhizhi_collector_core::git::validate_repo_label;

#[derive(Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    pub input: SettingsInput,
    pub git_path: Option<PathBuf>,
    pub position: Option<[i32; 2]>,
    pub dock_edge: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredAuth {
    pub api_url: String,
    pub token: String,
    pub account_label: String,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettingsInput {
    pub floating_enabled: bool,
    pub api_url: String,
    pub site_url: String,
    pub default_alias: String,
    #[serde(default)]
    pub auto_upload: bool,
    #[serde(default)]
    pub upload_on_drop: bool,
}

pub fn ensure_table(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS collector_settings (
             id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL
         ) STRICT;
         CREATE TABLE IF NOT EXISTS collector_auth (
             id INTEGER PRIMARY KEY CHECK (id = 1),
             api_url TEXT NOT NULL,
             token TEXT NOT NULL,
             account_label TEXT NOT NULL DEFAULT ''
         ) STRICT;",
    )
}

/// Where the collector token actually lives: the operating system credential
/// store (macOS Keychain, Windows Credential Manager, Secret Service on
/// Linux). SQLite only keeps non-secret metadata.
pub trait CredentialStore {
    fn get(&self) -> Result<Option<String>, String>;
    fn set(&self, token: &str) -> Result<(), String>;
    fn delete(&self) -> Result<(), String>;
}

const CREDENTIAL_SERVICE: &str = "top.gldhn.zhizhi.collector";
const CREDENTIAL_USER: &str = "collector-token";

pub struct OsCredentialStore;

impl OsCredentialStore {
    fn entry() -> Result<keyring::Entry, String> {
        keyring::Entry::new(CREDENTIAL_SERVICE, CREDENTIAL_USER)
            .map_err(|_| "无法访问系统凭据存储。".to_owned())
    }
}

impl CredentialStore for OsCredentialStore {
    fn get(&self) -> Result<Option<String>, String> {
        match Self::entry()?.get_password() {
            Ok(token) => Ok(Some(token)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err("无法读取系统凭据存储中的采集令牌。".into()),
        }
    }

    fn set(&self, token: &str) -> Result<(), String> {
        Self::entry()?
            .set_password(token)
            .map_err(|_| "无法把采集令牌存入系统凭据存储。".to_owned())
    }

    fn delete(&self) -> Result<(), String> {
        match Self::entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err("无法清除系统凭据存储中的采集令牌。".into()),
        }
    }
}

fn purge_plaintext_pages(db: &Connection) {
    // secure_delete zeroes freed content; VACUUM rewrites the file so a
    // migrated or cleared plaintext token does not linger in free pages.
    let _ = db.execute_batch("PRAGMA secure_delete = ON; VACUUM;");
}

pub fn load_auth(db: &Connection) -> Result<Option<StoredAuth>, String> {
    load_auth_with(db, &OsCredentialStore)
}

pub fn load_auth_with(
    db: &Connection,
    store: &dyn CredentialStore,
) -> Result<Option<StoredAuth>, String> {
    let row = db.query_row(
        "SELECT api_url, token, account_label FROM collector_auth WHERE id = 1",
        [],
        |row| {
            Ok(StoredAuth {
                api_url: row.get(0)?,
                token: row.get(1)?,
                account_label: row.get(2)?,
            })
        },
    );
    let mut auth = match row {
        Ok(auth) => auth,
        Err(rusqlite::Error::QueryReturnedNoRows) => return Ok(None),
        Err(_) => return Err("无法读取采集器登录信息。".into()),
    };
    if auth.token.is_empty() {
        match store.get()? {
            Some(token) => {
                auth.token = token;
                return Ok(Some(auth));
            }
            None => return Ok(None),
        }
    }
    // Legacy row from before credential-store storage: move the plaintext
    // token into the OS store, blank the column, and rewrite the file so
    // the plaintext does not survive in free pages.
    store.set(&auth.token)?;
    db.execute_batch(
        "PRAGMA secure_delete = ON;
         UPDATE collector_auth SET token = '' WHERE id = 1;",
    )
    .map_err(|_| "无法迁移采集器登录信息。".to_owned())?;
    purge_plaintext_pages(db);
    Ok(Some(auth))
}

pub fn save_auth(db: &Connection, auth: &StoredAuth) -> Result<(), String> {
    save_auth_with(db, &OsCredentialStore, auth)
}

pub fn save_auth_with(
    db: &Connection,
    store: &dyn CredentialStore,
    auth: &StoredAuth,
) -> Result<(), String> {
    store.set(&auth.token)?;
    db.execute(
        "INSERT INTO collector_auth (id, api_url, token, account_label) VALUES (1, ?1, '', ?2)
         ON CONFLICT (id) DO UPDATE SET
           api_url = excluded.api_url,
           token = '',
           account_label = excluded.account_label",
        [&auth.api_url, &auth.account_label],
    )
    .map_err(|_| "无法保存采集器登录信息。".to_owned())?;
    purge_plaintext_pages(db);
    Ok(())
}

pub fn clear_auth(db: &Connection) -> Result<(), String> {
    clear_auth_with(db, &OsCredentialStore)
}

pub fn clear_auth_with(db: &Connection, store: &dyn CredentialStore) -> Result<(), String> {
    store.delete()?;
    db.execute_batch(
        "PRAGMA secure_delete = ON;
         DELETE FROM collector_auth WHERE id = 1;",
    )
    .map_err(|_| "无法清除采集器登录信息。".to_owned())?;
    purge_plaintext_pages(db);
    Ok(())
}

pub fn load(db: &Connection) -> Result<Settings, String> {
    let value = db.query_row(
        "SELECT value FROM collector_settings WHERE id = 1",
        [],
        |row| row.get::<_, String>(0),
    );
    match value {
        Ok(value) => serde_json::from_str(&value).map_err(|_| "无法读取采集器设置。".into()),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(Settings::default()),
        Err(_) => Err("无法读取采集器设置。".into()),
    }
}

pub fn save(db: &Connection, current: &Settings) -> Result<(), String> {
    let error = || "无法保存采集器设置。".to_owned();
    let value = serde_json::to_string(current).map_err(|_| error())?;
    db.execute(
        "INSERT INTO collector_settings (id, value) VALUES (1, ?1)
         ON CONFLICT (id) DO UPDATE SET value = excluded.value",
        [value],
    )
    .map_err(|_| error())?;
    Ok(())
}

pub fn validate(mut input: SettingsInput) -> Result<SettingsInput, String> {
    for field in [&mut input.api_url, &mut input.site_url] {
        let value = field.trim();
        *field = if value.is_empty() {
            String::new()
        } else {
            origin(value)?.origin().ascii_serialization()
        };
    }
    input.default_alias = input.default_alias.trim().to_owned();
    if !input.default_alias.is_empty() {
        validate_repo_label(&input.default_alias)?;
    }
    Ok(input)
}

fn is_private_network(addr: IpAddr) -> bool {
    match addr {
        IpAddr::V4(v4) => {
            let [a, b, _, _] = v4.octets();
            v4.is_loopback()
                || a == 10
                || (a == 172 && (16..=31).contains(&b))
                || (a == 192 && b == 168)
                || (a == 169 && b == 254)
                || (a == 100 && (64..=127).contains(&b))
        }
        IpAddr::V6(v6) => {
            let [first, ..] = v6.segments();
            v6.is_loopback()
                || (first & 0xfe00) == 0xfc00
                || (first & 0xffc0) == 0xfe80
                || v6
                    .to_ipv4_mapped()
                    .is_some_and(|v4| is_private_network(IpAddr::V4(v4)))
        }
    }
}

pub fn origin(value: &str) -> Result<Url, String> {
    let help = || {
        "请输入 HTTPS 服务地址，不带路径、账号、查询参数或锚点。本机回环或私有局域网 IP 可使用 HTTP（明文，仅限可信网络）。"
            .to_owned()
    };
    if value.len() > 1024 || value.chars().any(char::is_control) {
        return Err(help());
    }
    let (scheme, raw) = value.split_once("://").ok_or_else(help)?;
    let authority = raw.strip_suffix('/').unwrap_or(raw);
    if authority.is_empty() || authority.contains(['/', '\\', '@', '?', '#']) {
        return Err(help());
    }
    let url = Url::parse(value).map_err(|_| help())?;
    if !scheme.eq_ignore_ascii_case(url.scheme()) || !url.has_host() {
        return Err(help());
    }
    // Check the entered host, before URL parsing canonicalizes shorthand IPv4 forms.
    let host = match authority.strip_prefix('[') {
        Some(ipv6) => ipv6.split_once(']').map(|(host, _)| host),
        None => authority.split(':').next(),
    };
    let local_network = host
        .and_then(|host| host.parse::<IpAddr>().ok())
        .is_some_and(is_private_network);
    if !(url.scheme() == "https" || (url.scheme() == "http" && local_network)) {
        return Err(help());
    }
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_have_a_local_default_and_persist_window_position() {
        let db = Connection::open_in_memory().unwrap();
        ensure_table(&db).unwrap();
        let mut settings = load(&db).unwrap();
        assert!(!settings.input.floating_enabled);
        settings.position = Some([-400, 12]);
        save(&db, &settings).unwrap();
        assert_eq!(load(&db).unwrap().position, Some([-400, 12]));
    }

    #[test]
    fn existing_settings_keep_auto_upload_disabled() {
        let parsed: SettingsInput = serde_json::from_str(
            r#"{"floatingEnabled":true,"apiUrl":"","siteUrl":"","defaultAlias":""}"#,
        )
        .unwrap();
        assert!(parsed.floating_enabled);
        assert!(!parsed.auto_upload);
        assert!(!parsed.upload_on_drop);
    }

    #[test]
    fn service_addresses_are_origins_and_http_is_limited_to_local_networks() {
        for valid in [
            "https://example.invalid/",
            "http://127.0.0.1:3080",
            "http://[::1]:3080",
            "http://192.168.1.10:3080",
            "http://10.0.0.5:3080",
            "http://172.20.1.2:3080",
            "http://169.254.10.1:3080",
            "http://100.64.0.1:3080",
            "http://[fd00::1]:3080",
            "http://[fe80::1]:3080",
            "http://[::ffff:192.168.1.10]:3080",
        ] {
            assert!(origin(valid).is_ok(), "{valid}");
        }
        for invalid in [
            "http://example.invalid",
            "http://localhost:3080",
            "http://127.1:3080",
            "http://0x7f000001:3080",
            "http://8.8.8.8:3080",
            "http://172.32.0.1:3080",
            "http://192.169.0.1:3080",
            "http://100.128.0.1:3080",
            "http://[2001:db8::1]:3080",
            "file:///notes.txt",
            "https://user@example.invalid",
            "https://@example.invalid",
            "https://example.invalid/custom",
            "https://example.invalid/./",
            "https://example.invalid/?token=mock",
        ] {
            assert!(origin(invalid).is_err(), "{invalid}");
        }
    }
    #[derive(Default)]
    struct MemoryStore(std::sync::Mutex<Option<String>>);

    impl CredentialStore for MemoryStore {
        fn get(&self) -> Result<Option<String>, String> {
            Ok(self.0.lock().unwrap().clone())
        }
        fn set(&self, token: &str) -> Result<(), String> {
            *self.0.lock().unwrap() = Some(token.to_owned());
            Ok(())
        }
        fn delete(&self) -> Result<(), String> {
            *self.0.lock().unwrap() = None;
            Ok(())
        }
    }

    fn file_contains(path: &std::path::Path, needle: &str) -> bool {
        let bytes = std::fs::read(path).unwrap();
        bytes
            .windows(needle.len())
            .any(|window| window == needle.as_bytes())
    }

    #[test]
    fn token_is_kept_out_of_the_database_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("collector.sqlite3");
        let token = format!("zzpat_{}", "S".repeat(43));
        let store = MemoryStore::default();
        {
            let db = Connection::open(&path).unwrap();
            ensure_table(&db).unwrap();
            save_auth_with(
                &db,
                &store,
                &StoredAuth {
                    api_url: "https://example.invalid".into(),
                    token: token.clone(),
                    account_label: "fixture".into(),
                },
            )
            .unwrap();
            let loaded = load_auth_with(&db, &store).unwrap().unwrap();
            assert_eq!(loaded.token, token);
        }
        assert!(
            !file_contains(&path, &token),
            "plaintext token must not appear in the SQLite file"
        );
    }

    #[test]
    fn legacy_plaintext_token_is_migrated_and_purged_from_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("collector.sqlite3");
        let token = format!("zzpat_{}", "L".repeat(43));
        let store = MemoryStore::default();
        {
            let db = Connection::open(&path).unwrap();
            ensure_table(&db).unwrap();
            db.execute(
                "INSERT INTO collector_auth (id, api_url, token, account_label)
                 VALUES (1, 'https://example.invalid', ?1, 'fixture')",
                [&token],
            )
            .unwrap();
        }
        assert!(file_contains(&path, &token), "fixture starts as plaintext");
        {
            let db = Connection::open(&path).unwrap();
            let loaded = load_auth_with(&db, &store).unwrap().unwrap();
            assert_eq!(loaded.token, token);
            assert_eq!(store.get().unwrap().as_deref(), Some(token.as_str()));
            let column: String = db
                .query_row("SELECT token FROM collector_auth WHERE id = 1", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(column, "");
        }
        assert!(
            !file_contains(&path, &token),
            "migrated plaintext token must not remain in the SQLite file"
        );
    }
}
