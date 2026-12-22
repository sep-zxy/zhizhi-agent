use rusqlite::{
    blob::ZeroBlob, params, params_from_iter, Connection, OpenFlags, Row, TransactionBehavior,
    MAIN_DB,
};
use serde::Serialize;
use std::{
    fs::File,
    io::{self, Read, Seek, SeekFrom, Write},
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

pub const CHUNK_BYTES: usize = 64 * 1024;
pub const MAX_TOTAL_BYTES: u64 = 100 * 1024 * 1024;
const MAX_TITLE_UNITS: usize = 256;
const UTF8_BOM: &[u8] = b"\xef\xbb\xbf";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxItem {
    pub id: i64,
    pub title: String,
    pub kind: String,
    pub size_bytes: i64,
    pub created_at: i64,
}

#[derive(Debug)]
pub struct Draft {
    title: String,
    kind: &'static str,
    edit_id: Option<i64>,
}

impl Draft {
    pub fn new(filename: Option<&str>, edit: Option<(i64, &str)>) -> Result<Self, String> {
        Self::with_title(filename, None, edit)
    }

    pub fn with_title(
        filename: Option<&str>,
        title: Option<&str>,
        edit: Option<(i64, &str)>,
    ) -> Result<Self, String> {
        let title = title.map(str::trim).filter(|value| !value.is_empty());
        let (title, kind, edit_id) = match (filename, title, edit) {
            (Some(_), _, Some(_)) | (_, Some(_), Some(_)) | (Some(_), Some(_), None) => {
                return Err("inbox_invalid_transfer".into());
            }
            (None, Some(title), None) => {
                validate_title(title)?;
                (title, "text", None)
            }
            (None, None, Some((id, title))) => {
                validate_title(title)?;
                (title, "text", Some(id))
            }
            (Some(filename), None, None) => {
                let (title, kind) = file_metadata(filename)?;
                (title, kind, None)
            }
            (None, None, None) => ("纯文本", "text", None),
        };
        Ok(Self {
            title: title.to_owned(),
            kind,
            edit_id,
        })
    }

    pub fn is_edit(&self) -> bool {
        self.edit_id.is_some()
    }
}

pub fn open(path: &Path) -> Result<Connection, String> {
    let mut conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(storage_error)?;
    conn.execute_batch(
        "PRAGMA trusted_schema = OFF;
         PRAGMA synchronous = EXTRA;
         PRAGMA encoding = 'UTF-8';",
    )
    .map_err(storage_error)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(storage_error)?;
    let version: i64 = tx
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(storage_error)?;
    match version {
        0 => migrate(&tx).map_err(storage_error)?,
        1 => (),
        _ => return Err("inbox_storage".into()),
    }
    tx.commit().map_err(storage_error)?;
    Ok(conn)
}

fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    let legacy: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'inbox_items')",
        [],
        |row| row.get(0),
    )?;
    if legacy {
        conn.execute_batch("ALTER TABLE inbox_items RENAME TO inbox_items_v0;")?;
    }
    // SQLite's incremental BLOB API cannot open a table with generated columns.
    conn.execute_batch(
        "CREATE TABLE inbox_items (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             title TEXT NOT NULL,
             kind TEXT NOT NULL CHECK (kind IN ('text', 'txt', 'md', 'png', 'jpg', 'webp')),
             size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes = length(body)),
             created_at INTEGER NOT NULL,
             body BLOB NOT NULL
         ) STRICT;",
    )?;
    if legacy {
        // Keep the old sequence rather than the maximum surviving ID from the copy.
        conn.execute_batch(
            "INSERT INTO inbox_items (id, title, kind, size_bytes, created_at, body)
             SELECT id, title, kind, size_bytes, created_at, CAST(body AS BLOB) FROM inbox_items_v0;
             DELETE FROM sqlite_sequence WHERE name = 'inbox_items'
               AND EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'inbox_items_v0');
             UPDATE sqlite_sequence SET name = 'inbox_items' WHERE name = 'inbox_items_v0';
             DROP TABLE inbox_items_v0;",
        )?;
    }
    conn.execute_batch("PRAGMA user_version = 1;")
}

pub fn capacity(conn: &Connection, draft: &Draft) -> Result<u64, String> {
    let old_size = if let Some(id) = draft.edit_id {
        let item = get(conn, id)?;
        require_text(&item.kind)?;
        item.size_bytes
    } else {
        0
    };
    let total: i64 = conn
        .query_row(
            "SELECT COALESCE(SUM(size_bytes), 0) FROM inbox_items",
            [],
            |row| row.get(0),
        )
        .map_err(storage_error)?;
    let used = u64::try_from(total - old_size).map_err(|_| "inbox_storage".to_owned())?;
    Ok(MAX_TOTAL_BYTES.saturating_sub(used))
}

/// The caller owns the staging file exclusively across validation and copying.
pub fn save(
    conn: &mut Connection,
    draft: Draft,
    file: &mut File,
    received: u64,
) -> Result<InboxItem, String> {
    check_transfer_size(file, received)?;
    file.rewind().map_err(transfer_error)?;
    let mut header = [0; 33];
    let header_len = received.min(header.len() as u64) as usize;
    let header = &mut header[..header_len];
    file.read_exact(header).map_err(transfer_error)?;
    let start = if matches!(draft.kind, "txt" | "md") && header.starts_with(UTF8_BOM) {
        UTF8_BOM.len() as u64
    } else {
        0
    };
    let size = received - start;
    if size > MAX_TOTAL_BYTES {
        return Err("inbox_quota_exceeded".into());
    }

    let mut buf = vec![0; CHUNK_BYTES + 3];
    if is_text(draft.kind) {
        file.seek(SeekFrom::Start(start)).map_err(transfer_error)?;
        validate_text(file, size as usize, &mut buf)?;
    } else if !valid_image(draft.kind, header, size) {
        return Err("inbox_invalid_image".into());
    }
    file.seek(SeekFrom::Start(start)).map_err(transfer_error)?;

    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(storage_error)?;
    if size > capacity(&tx, &draft)? {
        return Err("inbox_quota_exceeded".into());
    }
    let sql_size = i32::try_from(size).map_err(|_| "inbox_quota_exceeded")?;
    let body = ZeroBlob(sql_size);
    let item = if let Some(id) = draft.edit_id {
        tx.query_one(
            "UPDATE inbox_items SET title = ?1, size_bytes = ?2, body = ?3 WHERE id = ?4
             RETURNING id, title, kind, size_bytes, created_at",
            params![draft.title, sql_size, body, id],
            read_item,
        )
        .map_err(lookup_error)?
    } else {
        let elapsed = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| "inbox_clock".to_owned())?;
        let created_at =
            i64::try_from(elapsed.as_millis()).map_err(|_| "inbox_clock".to_owned())?;
        tx.query_one(
            "INSERT INTO inbox_items (title, kind, size_bytes, created_at, body)
             VALUES (?1, ?2, ?3, ?4, ?5) RETURNING id, title, kind, size_bytes, created_at",
            params![draft.title, draft.kind, sql_size, created_at, body],
            read_item,
        )
        .map_err(storage_error)?
    };
    let size = size as usize;
    let mut blob = tx
        .blob_open(MAIN_DB, c"inbox_items", c"body", item.id, false)
        .map_err(storage_error)?;
    if blob.len() != size {
        return Err("inbox_storage".into());
    }
    for offset in (0..size).step_by(CHUNK_BYTES) {
        let chunk = &mut buf[..(size - offset).min(CHUNK_BYTES)];
        file.read_exact(chunk).map_err(transfer_error)?;
        blob.write_at(chunk, offset).map_err(storage_error)?;
    }
    check_transfer_size(file, received)?;
    blob.close().map_err(storage_error)?;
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

pub fn get(conn: &Connection, id: i64) -> Result<InboxItem, String> {
    conn.query_row(
        "SELECT id, title, kind, size_bytes, created_at FROM inbox_items WHERE id = ?1",
        [id],
        read_item,
    )
    .map_err(lookup_error)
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

pub fn read_chunk(conn: &Connection, id: i64, offset: usize) -> Result<Vec<u8>, String> {
    require_text(&get(conn, id)?.kind)?;
    let blob = conn
        .blob_open(MAIN_DB, c"inbox_items", c"body", id, true)
        .map_err(storage_error)?;
    let mut bytes = vec![0; blob.len().saturating_sub(offset).min(CHUNK_BYTES)];
    blob.read_at_exact(&mut bytes, offset)
        .map_err(storage_error)?;
    Ok(bytes)
}

pub fn read_body(conn: &Connection, id: i64) -> Result<Vec<u8>, String> {
    get(conn, id)?;
    let blob = conn
        .blob_open(MAIN_DB, c"inbox_items", c"body", id, true)
        .map_err(storage_error)?;
    let mut bytes = vec![0; blob.len()];
    blob.read_at_exact(&mut bytes, 0).map_err(storage_error)?;
    Ok(bytes)
}

pub fn write_to(conn: &Connection, id: i64, target: &mut impl Write) -> Result<(), String> {
    get(conn, id)?;
    let mut blob = conn
        .blob_open(MAIN_DB, c"inbox_items", c"body", id, true)
        .map_err(storage_error)?;
    let len = blob.len() as u64;
    if io::copy(&mut blob, target).map_err(|_| "inbox_export_failed".to_owned())? != len {
        return Err("inbox_export_failed".into());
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
    let kind = match (stem.is_empty(), ext.to_ascii_lowercase().as_str()) {
        (false, "txt") => "txt",
        (false, "md") => "md",
        (false, "png") => "png",
        (false, "jpg" | "jpeg") => "jpg",
        (false, "webp") => "webp",
        _ => return Err("inbox_unsupported_extension".into()),
    };
    Ok((title, kind))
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

fn is_text(kind: &str) -> bool {
    matches!(kind, "text" | "txt" | "md")
}

fn require_text(kind: &str) -> Result<(), String> {
    if !is_text(kind) {
        return Err("inbox_not_text".into());
    }
    Ok(())
}

fn validate_text(file: &mut File, mut remaining: usize, buf: &mut [u8]) -> Result<(), String> {
    let mut pending = 0;
    let mut blank = true;
    let mut has_control = false;
    while remaining > 0 {
        let read = remaining.min(CHUNK_BYTES);
        let end = pending + read;
        file.read_exact(&mut buf[pending..end])
            .map_err(transfer_error)?;
        remaining -= read;
        let text = match std::str::from_utf8(&buf[..end]) {
            Ok(text) => text,
            Err(error) if error.error_len().is_none() && remaining > 0 => {
                std::str::from_utf8(&buf[..error.valid_up_to()])
                    .map_err(|_| "inbox_invalid_utf8".to_owned())?
            }
            Err(_) => return Err("inbox_invalid_utf8".into()),
        };
        blank = blank && text.trim().is_empty();
        has_control = has_control
            || text
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r'));
        let valid = text.len();
        pending = end - valid;
        buf.copy_within(valid..end, 0);
    }
    if has_control {
        return Err("inbox_binary_text".into());
    }
    if blank {
        return Err("inbox_empty_text".into());
    }
    Ok(())
}

fn valid_image(kind: &str, header: &[u8], size: u64) -> bool {
    // shortcut: identify raster containers only; a decoder must do its own validation.
    match kind {
        "png" => header.len() >= 33 && header.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR"),
        "jpg" => header.strip_prefix(b"\xff\xd8\xff").is_some_and(|rest| {
            matches!(
                rest.iter().copied().find(|&byte| byte != 0xff),
                Some(0xc0..=0xcf | 0xdb..=0xdf | 0xe0..=0xef | 0xf8 | 0xfe)
            )
        }),
        "webp" if header.len() >= 20 && &header[..4] == b"RIFF" && &header[8..12] == b"WEBP" => {
            let riff_size = u64::from(u32::from_le_bytes(header[4..8].try_into().unwrap()));
            let chunk_size = u64::from(u32::from_le_bytes(header[16..20].try_into().unwrap()));
            riff_size + 8 == size
                && 20 + chunk_size + (chunk_size % 2) <= size
                && match &header[12..16] {
                    b"VP8 " => chunk_size >= 10,
                    b"VP8L" => chunk_size >= 5,
                    b"VP8X" => chunk_size == 10,
                    _ => false,
                }
        }
        _ => false,
    }
}

fn check_transfer_size(file: &File, received: u64) -> Result<(), String> {
    if file.metadata().map_err(transfer_error)?.len() != received {
        return Err("inbox_invalid_transfer".into());
    }
    Ok(())
}

fn transfer_error(_: io::Error) -> String {
    "inbox_invalid_transfer".into()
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

    const LEGACY_SQL: &str = "CREATE TABLE inbox_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('text', 'txt', 'md')),
        size_bytes INTEGER GENERATED ALWAYS AS (length(CAST(body AS BLOB))) STORED
            NOT NULL CHECK (size_bytes BETWEEN 1 AND 262144),
        created_at INTEGER NOT NULL,
        body TEXT NOT NULL
    ) STRICT;";

    fn staged(bytes: &[u8]) -> File {
        let mut file = tempfile::tempfile().unwrap();
        file.write_all(bytes).unwrap();
        file
    }

    fn submit(conn: &mut Connection, draft: Draft, bytes: &[u8]) -> Result<InboxItem, String> {
        save(conn, draft, &mut staged(bytes), bytes.len() as u64)
    }

    fn add(
        conn: &mut Connection,
        filename: Option<&str>,
        bytes: &[u8],
    ) -> Result<InboxItem, String> {
        submit(conn, Draft::new(filename, None)?, bytes)
    }

    fn edit(
        conn: &mut Connection,
        id: i64,
        title: &str,
        bytes: &[u8],
    ) -> Result<InboxItem, String> {
        submit(conn, Draft::new(None, Some((id, title)))?, bytes)
    }

    fn export(conn: &Connection, id: i64) -> Vec<u8> {
        let mut bytes = Vec::new();
        write_to(conn, id, &mut bytes).unwrap();
        bytes
    }

    #[test]
    fn imports_text_and_strips_only_the_first_file_bom() {
        let mut conn = open(Path::new(":memory:")).unwrap();
        let text = "\u{feff}  知枝\t🧪\r\n正文\n  ";
        let with_bom = format!("\u{feff}{text}");
        for (filename, title, kind, input) in [
            (None, "纯文本", "text", text),
            (
                Some(r"C:\private\记录.Md"),
                "记录.Md",
                "md",
                with_bom.as_str(),
            ),
            (
                Some("/private/记录.TXT"),
                "记录.TXT",
                "txt",
                with_bom.as_str(),
            ),
            (Some("C:记录.tXt"), "记录.tXt", "txt", with_bom.as_str()),
        ] {
            let item = add(&mut conn, filename, input.as_bytes()).unwrap();
            assert_eq!(item.title, title);
            assert_eq!(item.kind, kind);
            assert_eq!(item.size_bytes, text.len() as i64);
            assert_eq!(read_chunk(&conn, item.id, 0).unwrap(), text.as_bytes());
        }
    }

    #[test]
    fn pasted_text_keeps_provided_title_and_rejects_invalid_combinations() {
        let mut conn = open(Path::new(":memory:")).unwrap();
        let draft = Draft::with_title(None, Some("  第一行标题  "), None).unwrap();
        let item = submit(&mut conn, draft, "正文内容".as_bytes()).unwrap();
        assert_eq!(item.title, "第一行标题");
        assert_eq!(item.kind, "text");
        assert_eq!(
            Draft::with_title(Some("a.txt"), Some("标题"), None).unwrap_err(),
            "inbox_invalid_transfer"
        );
        assert_eq!(
            Draft::with_title(None, Some("bad\0title"), None).unwrap_err(),
            "inbox_invalid_title"
        );
        assert_eq!(
            Draft::with_title(None, Some("   "), None).unwrap().title,
            "纯文本"
        );
    }

    #[test]
    fn rejects_invalid_metadata_text_and_transfer_lengths() {
        let mut conn = open(Path::new(":memory:")).unwrap();
        let cases: &[(Option<&str>, &[u8], &str)] = &[
            (None, b"", "inbox_empty_text"),
            (None, "\t \r\n\u{3000}".as_bytes(), "inbox_empty_text"),
            (None, b"bad\x00text", "inbox_binary_text"),
            (None, b"\xff", "inbox_invalid_utf8"),
            (None, b"\xc0\xaf", "inbox_invalid_utf8"),
            (None, b"\xed\xa0\x80", "inbox_invalid_utf8"),
            (Some("a.txt"), UTF8_BOM, "inbox_empty_text"),
            (Some("a.txt"), b"\xef\xbb\xbf\xff", "inbox_invalid_utf8"),
            (Some("a.md.exe"), b"text", "inbox_unsupported_extension"),
            (Some("a.svg"), b"<svg/>", "inbox_unsupported_extension"),
            (Some("a.md/"), b"text", "inbox_invalid_title"),
            (Some("bad\0.md"), b"text", "inbox_invalid_title"),
        ];
        for &(filename, bytes, error) in cases {
            assert_eq!(add(&mut conn, filename, bytes).unwrap_err(), error);
        }
        for received in [3, 5] {
            let mut file = staged(b"text");
            let draft = Draft::new(None, None).unwrap();
            assert_eq!(
                save(&mut conn, draft, &mut file, received).unwrap_err(),
                "inbox_invalid_transfer"
            );
        }
        assert_eq!(
            Draft::new(Some("x.md"), Some((1, "x"))).unwrap_err(),
            "inbox_invalid_transfer"
        );
        assert!(list(&conn, None).unwrap().is_empty());
    }

    #[test]
    fn edits_large_text_and_checks_utf8_across_chunk_boundaries() {
        let mut conn = open(Path::new(":memory:")).unwrap();
        let item = add(&mut conn, Some("notes.md"), b"old").unwrap();
        let title = "😀".repeat(MAX_TITLE_UNITS / 2);
        let prefix = " ".repeat(CHUNK_BYTES - 1);
        let text = format!("{prefix}🧪{}\r\n", "知枝".repeat(CHUNK_BYTES));
        let saved = edit(&mut conn, item.id, &title, text.as_bytes()).unwrap();
        assert_eq!(saved.title, title);
        assert_eq!(saved.id, item.id);
        assert_eq!(saved.kind, item.kind);
        assert_eq!(saved.created_at, item.created_at);
        assert_eq!(saved.size_bytes, text.len() as i64);
        let mut readback = Vec::new();
        for offset in (0..text.len()).step_by(CHUNK_BYTES) {
            readback.extend(read_chunk(&conn, item.id, offset).unwrap());
        }
        assert_eq!(readback, text.as_bytes());
        for offset in [text.len(), usize::MAX] {
            assert!(read_chunk(&conn, item.id, offset).unwrap().is_empty());
        }
        for (suffix, error) in [
            (&b"\xf0\x9f\xff"[..], "inbox_invalid_utf8"),
            (&b"\xf0\x9f"[..], "inbox_invalid_utf8"),
            ("\u{009f}".as_bytes(), "inbox_binary_text"),
            ("\u{3000}".as_bytes(), "inbox_empty_text"),
        ] {
            let mut bytes = prefix.as_bytes().to_vec();
            bytes.extend_from_slice(suffix);
            assert_eq!(
                edit(&mut conn, item.id, "Failed", &bytes).unwrap_err(),
                error
            );
        }
        assert_eq!(
            edit(&mut conn, item.id, &(title.clone() + "!"), b"x").unwrap_err(),
            "inbox_invalid_title"
        );
        assert_eq!(get(&conn, item.id).unwrap().title, title);
        assert_eq!(export(&conn, item.id), text.as_bytes());
    }

    #[test]
    fn preserves_original_raster_bytes_and_rejects_mismatched_signatures() {
        let mut conn = open(Path::new(":memory:")).unwrap();
        let icon = include_bytes!("../icons/icon.png");
        let (start, end) = icon.split_at(icon.len() - 12);
        let mut png = start.to_vec();
        // Insert a synthetic ancillary chunk immediately before IEND.
        let payload_size: u32 = 3 * 1024 * 1024 + 3;
        png.extend_from_slice(&payload_size.to_be_bytes());
        png.extend_from_slice(b"ziZi");
        png.resize(png.len() + payload_size as usize, 0xa5);
        png.extend_from_slice(&0x33b04177u32.to_be_bytes());
        png.extend_from_slice(end);
        let jpeg = b"\xff\xd8\xff\xe0\0\x10JFIF\0\x01\x01\0\0\x01\0\x01\0\0\xff\xd9";
        let webp = b"RIFF\x12\0\0\0WEBPVP8L\x05\0\0\0\x2f\0\0\0\0\0";
        for (name, kind, bytes) in [
            (r"C:\private\test.PNG", "png", png.as_slice()),
            ("test.JpEg", "jpg", jpeg.as_slice()),
            ("test.webp", "webp", webp.as_slice()),
        ] {
            let item = add(&mut conn, Some(name), bytes).unwrap();
            assert!(item.title.starts_with("test."));
            assert_eq!(item.kind, kind);
            assert_eq!(item.size_bytes, bytes.len() as i64);
            assert_eq!(export(&conn, item.id), bytes);
            assert_eq!(read_chunk(&conn, item.id, 0).unwrap_err(), "inbox_not_text");
            let draft = Draft::new(None, Some((item.id, "Failed"))).unwrap();
            assert_eq!(capacity(&conn, &draft).unwrap_err(), "inbox_not_text");
            assert_eq!(
                submit(&mut conn, draft, b"x").unwrap_err(),
                "inbox_not_text"
            );
        }
        for (name, bytes) in [
            ("svg.png", b"<svg/>".as_slice()),
            ("html.jpg", b"<!doctype html>".as_slice()),
            ("png.jpg", &png[..33]),
            ("short.png", &png[..8]),
            ("short.webp", &webp[..webp.len() - 1]),
        ] {
            assert_eq!(
                add(&mut conn, Some(name), bytes).unwrap_err(),
                "inbox_invalid_image"
            );
        }
        assert_eq!(list(&conn, None).unwrap().len(), 3);
    }

    #[test]
    fn quota_counts_net_stored_bytes_and_is_rechecked_on_save() {
        let mut conn = open(Path::new(":memory:")).unwrap();
        conn.execute(
            "INSERT INTO inbox_items (title, kind, size_bytes, created_at, body)
             VALUES ('Existing raster', 'png', ?1, 0, zeroblob(?1))",
            [i64::try_from(MAX_TOTAL_BYTES - 5).unwrap()],
        )
        .unwrap();
        let old = add(&mut conn, None, b"old").unwrap();
        let pending = Draft::new(None, None).unwrap();
        assert_eq!(capacity(&conn, &pending).unwrap(), 2);
        let fill = add(&mut conn, Some("last.txt"), "\u{feff}é".as_bytes()).unwrap();
        assert_eq!(fill.size_bytes, 2);
        assert_eq!(
            submit(&mut conn, pending, b"x").unwrap_err(),
            "inbox_quota_exceeded"
        );
        assert_eq!(
            capacity(&conn, &Draft::new(None, Some((old.id, "x"))).unwrap()).unwrap(),
            3
        );
        assert_eq!(
            edit(&mut conn, old.id, "Same size", "枝".as_bytes())
                .unwrap()
                .size_bytes,
            3
        );
        assert_eq!(
            edit(&mut conn, old.id, "Too big", "🧪".as_bytes()).unwrap_err(),
            "inbox_quota_exceeded"
        );
        assert_eq!(export(&conn, old.id), "枝".as_bytes());
        edit(&mut conn, old.id, "Smaller", b"x").unwrap();
        delete(&conn, fill.id).unwrap();
        assert_eq!(
            capacity(&conn, &Draft::new(None, None).unwrap()).unwrap(),
            4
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
            edit(&mut conn, cursor, "Gone", b"text").unwrap_err(),
            "inbox_not_found"
        );
        assert_eq!(delete(&conn, cursor).unwrap_err(), "inbox_not_found");
    }

    #[test]
    fn failed_blob_open_rolls_back_zero_blobs_and_reopening_keeps_commits() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("inbox.sqlite3");
        let id = {
            let mut conn = open(&path).unwrap();
            let item = add(&mut conn, Some("notes.md"), b"before").unwrap();
            conn.execute_batch("CREATE INDEX block_writable_blob ON inbox_items (body);")
                .unwrap();
            assert_eq!(
                edit(&mut conn, item.id, "Failed", b"after").unwrap_err(),
                "inbox_storage"
            );
            assert_eq!(add(&mut conn, None, b"new").unwrap_err(), "inbox_storage");
            item.id
        };
        {
            let mut conn = open(&path).unwrap();
            assert_eq!(list(&conn, None).unwrap().len(), 1);
            assert_eq!(get(&conn, id).unwrap().title, "notes.md");
            assert_eq!(export(&conn, id), b"before");
            conn.execute_batch("DROP INDEX block_writable_blob;")
                .unwrap();
            edit(&mut conn, id, "Saved", b"after").unwrap();
        }
        let conn = open(&path).unwrap();
        assert_eq!(get(&conn, id).unwrap().title, "Saved");
        assert_eq!(export(&conn, id), b"after");
        delete(&conn, id).unwrap();
        drop(conn);
        assert!(list(&open(&path).unwrap(), None).unwrap().is_empty());
    }

    #[test]
    fn migrates_legacy_bytes_metadata_settings_and_deleted_high_ids() {
        for keep_rows in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("legacy.sqlite3");
            let settings = r#"{"position":[-12,3]}"#;
            let text = "\u{feff}正文\t🧪\r\n";
            {
                let conn = Connection::open(&path).unwrap();
                conn.execute_batch(LEGACY_SQL).unwrap();
                conn.execute_batch(
                    "CREATE TABLE collector_settings (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL) STRICT;",
                ).unwrap();
                conn.execute("INSERT INTO collector_settings VALUES (1, ?1)", [settings])
                    .unwrap();
                for (id, kind) in [(7, "text"), (8, "txt"), (9, "md"), (918, "md")] {
                    conn.execute(
                        "INSERT INTO inbox_items (id, title, kind, created_at, body) VALUES (?1, '旧标题', ?2, 1234, ?3)",
                        params![id, kind, text],
                    ).unwrap();
                }
                if keep_rows {
                    delete(&conn, 918).unwrap();
                } else {
                    conn.execute_batch("DELETE FROM inbox_items;").unwrap();
                }
            }
            {
                let conn = open(&path).unwrap();
                let items = list(&conn, None).unwrap();
                let expected = if keep_rows {
                    &[(9, "md"), (8, "txt"), (7, "text")][..]
                } else {
                    &[]
                };
                assert_eq!(items.len(), expected.len());
                for (item, &(id, kind)) in items.iter().zip(expected) {
                    assert_eq!(item.id, id);
                    assert_eq!(item.title, "旧标题");
                    assert_eq!(item.kind, kind);
                    assert_eq!(item.created_at, 1234);
                    assert_eq!(item.size_bytes, text.len() as i64);
                    assert_eq!(export(&conn, id), text.as_bytes());
                }
                let saved: String = conn
                    .query_row(
                        "SELECT value FROM collector_settings WHERE id = 1",
                        [],
                        |row| row.get(0),
                    )
                    .unwrap();
                assert_eq!(saved, settings);
                assert_eq!(user_version(&conn), 1);
            }
            let mut conn = open(&path).unwrap();
            assert_eq!(add(&mut conn, None, b"new").unwrap().id, 919);
        }
    }

    #[test]
    fn failed_migration_and_unknown_version_leave_disk_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("legacy.sqlite3");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(LEGACY_SQL).unwrap();
            conn.execute_batch(
                "PRAGMA ignore_check_constraints = ON;
                 INSERT INTO inbox_items (title, kind, created_at, body) VALUES ('Legacy', 'md', 1234, '');",
            ).unwrap();
        }
        assert_eq!(open(&path).unwrap_err(), "inbox_storage");
        {
            let conn = Connection::open(&path).unwrap();
            assert_eq!(user_version(&conn), 0);
            let body_type: String = conn
                .query_row(
                    "SELECT typeof(body) FROM inbox_items WHERE id = 1",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(body_type, "text");
            conn.execute_batch("UPDATE inbox_items SET body = 'fixed'; PRAGMA user_version = 2;")
                .unwrap();
        }
        assert_eq!(open(&path).unwrap_err(), "inbox_storage");
        let conn = Connection::open(&path).unwrap();
        assert_eq!(user_version(&conn), 2);
        let body: String = conn
            .query_row("SELECT body FROM inbox_items WHERE id = 1", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(body, "fixed");
    }

    fn user_version(conn: &Connection) -> i64 {
        conn.query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap()
    }
}
