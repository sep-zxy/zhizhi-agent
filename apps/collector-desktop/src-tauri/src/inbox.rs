use rusqlite::{
    params, params_from_iter, Connection, OpenFlags, Row, Transaction, TransactionBehavior,
};
use serde::Serialize;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_ITEM_BYTES: usize = 256 * 1024;
const MAX_TITLE_UNITS: usize = 256;
const MAX_TOTAL_BYTES: i64 = 100 * 1024 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxItem {
    pub id: i64,
    pub title: String,
    pub kind: String,
    pub size_bytes: i64,
    pub created_at: i64,
}

#[derive(Debug, Serialize)]
pub struct InboxEntry {
    #[serde(flatten)]
    pub item: InboxItem,
    pub text: String,
}

pub fn open(path: &Path) -> Result<Connection, String> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(storage_error)?;
    conn.execute_batch(&format!(
        "PRAGMA trusted_schema = OFF;
         PRAGMA synchronous = EXTRA;
         PRAGMA encoding = 'UTF-8';
         CREATE TABLE IF NOT EXISTS inbox_items (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             title TEXT NOT NULL,
             kind TEXT NOT NULL CHECK (kind IN ('text', 'txt', 'md')),
             size_bytes INTEGER GENERATED ALWAYS AS (length(CAST(body AS BLOB))) STORED
                 NOT NULL CHECK (size_bytes BETWEEN 1 AND {MAX_ITEM_BYTES}),
             created_at INTEGER NOT NULL,
             body TEXT NOT NULL
         ) STRICT;"
    ))
    .map_err(storage_error)?;
    Ok(conn)
}

pub fn add(
    conn: &mut Connection,
    filename: Option<&str>,
    bytes: &[u8],
) -> Result<InboxItem, String> {
    if bytes.len() > MAX_ITEM_BYTES {
        return Err("inbox_item_too_large".into());
    }
    let (title, kind, bytes) = match filename {
        Some(name) => {
            let (title, kind) = file_metadata(name)?;
            (
                title,
                kind,
                bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes),
            )
        }
        None => ("纯文本", "text", bytes),
    };
    let text = std::str::from_utf8(bytes).map_err(|_| "inbox_invalid_utf8".to_owned())?;
    validate_body(text)?;
    let elapsed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "inbox_clock".to_owned())?;
    let created_at = i64::try_from(elapsed.as_millis()).map_err(|_| "inbox_clock".to_owned())?;

    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(storage_error)?;
    check_budget(&tx, 0, text.len() as i64)?;
    let item = tx
        .query_row(
            "INSERT INTO inbox_items (title, kind, created_at, body) VALUES (?1, ?2, ?3, ?4)
             RETURNING id, title, kind, size_bytes, created_at",
            params![title, kind, created_at, text],
            read_item,
        )
        .map_err(storage_error)?;
    tx.commit().map_err(storage_error)?;
    Ok(item)
}

pub fn list(conn: &Connection, before: Option<i64>) -> Result<Vec<InboxItem>, String> {
    let sql = if before.is_some() {
        "SELECT id, title, kind, size_bytes, created_at FROM inbox_items
         WHERE id < ?1 ORDER BY id DESC LIMIT 100"
    } else {
        "SELECT id, title, kind, size_bytes, created_at FROM inbox_items
         ORDER BY id DESC LIMIT 100"
    };
    let mut stmt = conn.prepare(sql).map_err(storage_error)?;
    let items = stmt
        .query_map(params_from_iter(before), read_item)
        .map_err(storage_error)?;
    items
        .collect::<rusqlite::Result<_>>()
        .map_err(storage_error)
}

pub fn get(conn: &Connection, id: i64) -> Result<InboxEntry, String> {
    conn.query_row(
        "SELECT id, title, kind, size_bytes, created_at, body FROM inbox_items WHERE id = ?1",
        [id],
        read_entry,
    )
    .map_err(lookup_error)
}

pub fn edit(conn: &mut Connection, id: i64, title: &str, text: &str) -> Result<InboxEntry, String> {
    validate_title(title)?;
    validate_body(text)?;

    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(storage_error)?;
    let old_size = tx
        .query_row(
            "SELECT size_bytes FROM inbox_items WHERE id = ?1",
            [id],
            |row| row.get(0),
        )
        .map_err(lookup_error)?;
    check_budget(&tx, old_size, text.len() as i64)?;
    let entry = tx
        .query_row(
            "UPDATE inbox_items SET title = ?1, body = ?2 WHERE id = ?3
             RETURNING id, title, kind, size_bytes, created_at, body",
            params![title, text, id],
            read_entry,
        )
        .map_err(storage_error)?;
    tx.commit().map_err(storage_error)?;
    Ok(entry)
}

pub fn delete(conn: &Connection, id: i64) -> Result<(), String> {
    let changed = conn
        .execute("DELETE FROM inbox_items WHERE id = ?1", [id])
        .map_err(storage_error)?;
    if changed == 0 {
        return Err("inbox_not_found".into());
    }
    Ok(())
}

fn file_metadata(name: &str) -> Result<(&str, &'static str), String> {
    let name = match name.as_bytes() {
        [drive, b':', ..] if drive.is_ascii_alphabetic() => &name[2..],
        _ => name,
    };
    let title = name.rsplit(['/', '\\']).next().unwrap_or(name);
    validate_title(title)?;
    let Some((stem, ext)) = title.rsplit_once('.') else {
        return Err("inbox_unsupported_extension".into());
    };
    if !stem.is_empty() && ext.eq_ignore_ascii_case("txt") {
        Ok((title, "txt"))
    } else if !stem.is_empty() && ext.eq_ignore_ascii_case("md") {
        Ok((title, "md"))
    } else {
        Err("inbox_unsupported_extension".into())
    }
}

fn validate_title(title: &str) -> Result<(), String> {
    if title.encode_utf16().take(MAX_TITLE_UNITS + 1).count() > MAX_TITLE_UNITS
        || title.trim().is_empty()
        || title.chars().any(char::is_control)
    {
        return Err("inbox_invalid_title".into());
    }
    Ok(())
}

fn validate_body(text: &str) -> Result<(), String> {
    if text.len() > MAX_ITEM_BYTES {
        return Err("inbox_item_too_large".into());
    }
    if text
        .chars()
        .any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r'))
    {
        return Err("inbox_binary_text".into());
    }
    if text.trim().is_empty() {
        return Err("inbox_empty_text".into());
    }
    Ok(())
}

fn check_budget(tx: &Transaction<'_>, old_size: i64, new_size: i64) -> Result<(), String> {
    let total: i64 = tx
        .query_row(
            "SELECT COALESCE(SUM(size_bytes), 0) FROM inbox_items",
            [],
            |row| row.get(0),
        )
        .map_err(storage_error)?;
    if total - old_size > MAX_TOTAL_BYTES - new_size {
        return Err("inbox_quota_exceeded".into());
    }
    Ok(())
}

fn read_item(row: &Row<'_>) -> rusqlite::Result<InboxItem> {
    Ok(InboxItem {
        id: row.get(0)?,
        title: row.get(1)?,
        kind: row.get(2)?,
        size_bytes: row.get(3)?,
        created_at: row.get(4)?,
    })
}

fn read_entry(row: &Row<'_>) -> rusqlite::Result<InboxEntry> {
    Ok(InboxEntry {
        item: read_item(row)?,
        text: row.get(5)?,
    })
}

fn storage_error(_: rusqlite::Error) -> String {
    "inbox_storage".into()
}

fn lookup_error(error: rusqlite::Error) -> String {
    match error {
        rusqlite::Error::QueryReturnedNoRows => "inbox_not_found".into(),
        other => storage_error(other),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::PathBuf};

    #[test]
    fn imports_plain_text_and_files_without_losing_text_or_storing_paths() {
        let mut conn = open(Path::new(":memory:")).unwrap();
        let text = "  知枝\t🧪\r\n正文\n  ";
        let pasted = add(&mut conn, None, text.as_bytes()).unwrap();
        assert_eq!(pasted.kind, "text");
        assert_eq!(pasted.size_bytes, text.len() as i64);
        assert_eq!(get(&conn, pasted.id).unwrap().text, text);

        let with_bom = format!("\u{feff}{text}");
        for (name, title, kind, input) in [
            (
                r"C:\private\notes\记录.Md",
                "记录.Md",
                "md",
                with_bom.as_str(),
            ),
            ("/private/notes/记录.TXT", "记录.TXT", "txt", text),
            ("C:记录.tXt", "记录.tXt", "txt", text),
        ] {
            let item = add(&mut conn, Some(name), input.as_bytes()).unwrap();
            assert_eq!(item.title, title);
            assert_eq!(item.kind, kind);
            assert_eq!(item.size_bytes, text.len() as i64);
            assert_eq!(get(&conn, item.id).unwrap().text, text);
        }
    }

    #[test]
    fn rejects_invalid_imports_without_saving() {
        let mut conn = open(Path::new(":memory:")).unwrap();
        let cases: &[(Option<&str>, &[u8], &str)] = &[
            (None, b"", "inbox_empty_text"),
            (None, "\t \r\n\u{3000}".as_bytes(), "inbox_empty_text"),
            (None, b"bad\x00text", "inbox_binary_text"),
            (None, "bad\u{009f}text".as_bytes(), "inbox_binary_text"),
            (None, b"\xff", "inbox_invalid_utf8"),
            (Some("a.txt"), b"\xef\xbb\xbf", "inbox_empty_text"),
            (Some("a.txt"), b"\xef\xbb\xbf\xff", "inbox_invalid_utf8"),
            (Some("a.md.exe"), b"text", "inbox_unsupported_extension"),
            (Some("a.md/"), b"text", "inbox_invalid_title"),
            (Some("bad\0.md"), b"text", "inbox_invalid_title"),
        ];
        for &(filename, bytes, error) in cases {
            assert_eq!(add(&mut conn, filename, bytes).unwrap_err(), error);
        }
        assert!(list(&conn, None).unwrap().is_empty());
    }

    #[test]
    fn title_limit_matches_the_editor_and_rejects_overlong_titles() {
        let mut conn = open(Path::new(":memory:")).unwrap();
        let item = add(&mut conn, None, b"text").unwrap();
        let title = "😀".repeat(MAX_TITLE_UNITS / 2);
        assert_eq!(
            edit(&mut conn, item.id, &title, "text").unwrap().item.title,
            title
        );
        assert_eq!(
            edit(&mut conn, item.id, &(title + "!"), "text").unwrap_err(),
            "inbox_invalid_title"
        );
    }

    #[test]
    fn enforces_byte_limits_before_stripping_bom_and_on_edits() {
        let mut conn = open(Path::new(":memory:")).unwrap();
        let max_text = "é".repeat(MAX_ITEM_BYTES / 2);
        let file_text = &max_text[..MAX_ITEM_BYTES - 4];
        let mut bytes = b"\xef\xbb\xbf".to_vec();
        bytes.extend_from_slice(file_text.as_bytes());
        bytes.push(b'x');
        assert_eq!(bytes.len(), MAX_ITEM_BYTES);
        let item = add(&mut conn, Some("limit.md"), &bytes).unwrap();
        assert_eq!(get(&conn, item.id).unwrap().text, format!("{file_text}x"));
        bytes.push(b'!');
        assert_eq!(
            add(&mut conn, Some("limit.md"), &bytes).unwrap_err(),
            "inbox_item_too_large"
        );
        let edited = edit(&mut conn, item.id, "Renamed", &max_text).unwrap();
        assert_eq!(edited.text, max_text);
        assert_eq!(edited.item.size_bytes, MAX_ITEM_BYTES as i64);
        assert_eq!(edited.item.id, item.id);
        assert_eq!(edited.item.created_at, item.created_at);
        assert_eq!(edited.item.kind, item.kind);

        for (title, text, error) in [
            ("Failed", format!("{max_text}x"), "inbox_item_too_large"),
            ("Failed", "  \n".to_owned(), "inbox_empty_text"),
            ("Failed", "bad\0text".to_owned(), "inbox_binary_text"),
            ("   ", "valid".to_owned(), "inbox_invalid_title"),
        ] {
            assert_eq!(edit(&mut conn, item.id, title, &text).unwrap_err(), error);
        }
        let saved = get(&conn, item.id).unwrap();
        assert_eq!(saved.item.title, "Renamed");
        assert_eq!(saved.text, max_text);
        assert_eq!(list(&conn, None).unwrap().len(), 1);
    }

    #[test]
    fn budget_counts_replacement_bytes_and_frees_space_on_shrink_or_delete() {
        let mut conn = open(Path::new(":memory:")).unwrap();
        let chunk = "x".repeat(MAX_ITEM_BYTES);
        for _ in 1..(MAX_TOTAL_BYTES as usize / MAX_ITEM_BYTES) {
            add(&mut conn, None, chunk.as_bytes()).unwrap();
        }
        let full = add(&mut conn, None, chunk.as_bytes()).unwrap();
        assert_eq!(
            add(&mut conn, None, b"x").unwrap_err(),
            "inbox_quota_exceeded"
        );
        edit(&mut conn, full.id, "Same size", &chunk).unwrap();
        edit(&mut conn, full.id, "Shrunk", "x").unwrap();
        let fill = add(&mut conn, None, &chunk.as_bytes()[1..]).unwrap();
        assert_eq!(
            edit(&mut conn, full.id, "Failed", "é").unwrap_err(),
            "inbox_quota_exceeded"
        );
        let saved = get(&conn, full.id).unwrap();
        assert_eq!(saved.item.title, "Shrunk");
        assert_eq!(saved.text, "x");
        delete(&conn, fill.id).unwrap();
        edit(&mut conn, full.id, "Full again", &chunk).unwrap();
        assert_eq!(
            add(&mut conn, None, b"x").unwrap_err(),
            "inbox_quota_exceeded"
        );
    }

    #[test]
    fn paginates_newest_first_even_if_cursor_is_deleted() {
        let mut conn = open(Path::new(":memory:")).unwrap();
        let ids: Vec<_> = (0..102)
            .map(|_| add(&mut conn, None, b"text").unwrap().id)
            .collect();
        let first = list(&conn, None).unwrap();
        assert!(first
            .iter()
            .map(|item| item.id)
            .eq(ids[2..].iter().rev().copied()));
        let cursor = first.last().unwrap().id;
        delete(&conn, cursor).unwrap();
        delete(&conn, ids[101]).unwrap();
        assert!(add(&mut conn, None, b"new").unwrap().id > ids[101]);
        let rest = list(&conn, Some(cursor)).unwrap();
        assert!(rest.iter().map(|item| item.id).eq([ids[1], ids[0]]));
        assert!(list(&conn, Some(ids[0])).unwrap().is_empty());
        assert_eq!(get(&conn, cursor).unwrap_err(), "inbox_not_found");
        assert_eq!(
            edit(&mut conn, cursor, "Gone", "text").unwrap_err(),
            "inbox_not_found"
        );
        assert_eq!(delete(&conn, cursor).unwrap_err(), "inbox_not_found");
    }

    #[test]
    fn storage_failure_rolls_back_edit_and_does_not_expose_details() {
        let mut conn = open(Path::new(":memory:")).unwrap();
        let item = add(&mut conn, None, b"old text").unwrap();
        conn.execute_batch(
            "CREATE TRIGGER fail_edit AFTER UPDATE ON inbox_items
             BEGIN SELECT RAISE(FAIL, 'private details'); END;",
        )
        .unwrap();
        assert_eq!(
            edit(&mut conn, item.id, "Failed", "new text").unwrap_err(),
            "inbox_storage"
        );
        let saved = get(&conn, item.id).unwrap();
        assert_eq!(saved.item.title, item.title);
        assert_eq!(saved.text, "old text");
        conn.execute_batch("DROP TRIGGER fail_edit;").unwrap();
        edit(&mut conn, item.id, "Saved", "new text").unwrap();
    }

    #[test]
    fn reopens_committed_edits_and_deletions() {
        struct TempDir(PathBuf);
        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let dir = std::env::temp_dir().join(format!(
            "zhizhi-inbox-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        let dir = TempDir(dir);
        let path = dir.0.join("inbox.sqlite3");
        let item = {
            let mut conn = open(&path).unwrap();
            let item = add(&mut conn, Some("notes.md"), b"before").unwrap();
            edit(&mut conn, item.id, "After", "知枝\n").unwrap();
            item
        };
        assert!(item.created_at > 0);
        {
            let conn = open(&path).unwrap();
            let saved = get(&conn, item.id).unwrap();
            assert_eq!(saved.item.created_at, item.created_at);
            assert_eq!(saved.item.title, "After");
            assert_eq!(saved.text, "知枝\n");
            delete(&conn, item.id).unwrap();
        }
        assert!(list(&open(&path).unwrap(), None).unwrap().is_empty());
    }
}
