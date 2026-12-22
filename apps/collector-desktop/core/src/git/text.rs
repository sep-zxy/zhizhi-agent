use regex::Regex;
use serde::Serialize;
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

// Payload names, limits and credential rules mirror packages/shared/contracts/src/git-collector.ts.
pub(super) const MAX_BODY_BYTES: usize = 256 * 1024;
pub(super) const MAX_COMMITS: usize = 60;
pub(super) const MAX_MESSAGE: usize = 300;
pub(super) const MAX_DIFF: usize = 96_000;
pub(super) const MAX_BRIEF: usize = 4_000;

static CREDENTIAL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"zzpat_[A-Za-z0-9_-]{43}|-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----").unwrap()
});
static LABEL_BLOCKED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[/\\:\p{Cc}\p{Cf}]").unwrap());
static UNSAFE_DISPLAY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[<>&\x7f-\x9f\p{Cf}\p{Zl}\p{Zp}]").unwrap());

const EXCLUDED: &[&str] = &[
    ".aws",
    ".azure",
    ".bundle",
    ".cache",
    ".docker",
    ".git",
    ".git-crypt",
    ".gnupg",
    ".gradle",
    ".kube",
    ".next",
    ".nuxt",
    ".output",
    ".pnpm-store",
    ".ssh",
    ".svelte-kit",
    ".terraform",
    ".tox",
    ".turbo",
    ".venv",
    ".yarn",
    "__pycache__",
    "bower_components",
    "build",
    "coverage",
    "deps",
    "dist",
    "node_modules",
    "out",
    "target",
    "third_party",
    "vendor",
    "venv",
    ".authinfo",
    ".dockercfg",
    ".dockerconfigjson",
    ".envrc",
    ".gitattributes",
    ".gitconfig",
    ".git-credentials",
    ".gitmodules",
    ".htpasswd",
    ".lfsconfig",
    ".netrc",
    ".npmrc",
    ".pgpass",
    ".pypirc",
    "go.sum",
    "local.settings.json",
    "npm-shrinkwrap.json",
    "package.resolved",
    "settings.local.json",
];
static EXCLUDED_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?:^|\.)env(?:$|[._-])|^id_(?:rsa|dsa|ecdsa|ed25519)(?:$|[._-])|",
        r"(?:^|[._-])(?:secrets?|credentials?|creds?|passwords?|tokens?|private[._-]?keys?|service[._-]?accounts?)(?:$|[._-])|",
        r"\.(?:pem|key|p12|pfx|ppk|jks|keystore|kdbx|tfvars|tfstate)(?:$|\.)|",
        r"(?:[.-]lock(?:$|\.)|\.lockb$|\.lockfile$|\.min\.(?:js|css)$|\.map$)"
    )).unwrap()
});
const BINARY_EXTENSIONS: &[&str] = &[
    "7z", "a", "avi", "bin", "bmp", "class", "dat", "dll", "dylib", "exe", "gif", "gz", "ico",
    "jar", "jpeg", "jpg", "mov", "mp3", "mp4", "o", "otf", "pdf", "png", "so", "tar", "ttf",
    "wasm", "wav", "webm", "webp", "woff", "woff2", "xz", "zip",
];

pub(super) fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

pub(super) fn clip(text: &str, limit: usize) -> &str {
    let mut length = 0;
    for (offset, ch) in text.char_indices() {
        length += ch.len_utf16();
        if length > limit {
            return &text[..offset];
        }
    }
    text
}

fn js_whitespace(ch: char) -> bool {
    matches!(ch, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
        | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

pub(super) fn trim(text: &str) -> &str {
    text.trim_matches(js_whitespace)
}

fn safe_text(text: &str) -> bool {
    !text.contains('\0') && !CREDENTIAL.is_match(text)
}

pub(super) fn label(value: &str) -> Result<(), String> {
    if value.is_empty()
        || value != trim(value)
        || units(value) > 120
        || LABEL_BLOCKED.is_match(value)
        || !safe_text(value)
    {
        return Err(
            "Use a plain project alias of 1 to 120 characters, not a path, URL or credential."
                .into(),
        );
    }
    Ok(())
}

fn normalized(part: &str) -> String {
    part.nfkc().collect::<String>().to_lowercase()
}

fn filename(part: &str) -> &str {
    part.trim_start_matches(js_whitespace)
        .trim_end_matches(|ch| js_whitespace(ch) || ch == '.')
}

pub(super) fn include_path(path: &str) -> bool {
    path.split('/').all(|part| {
        let part = normalized(part);
        let name = filename(&part);
        !name.is_empty()
            && !name.contains(['/', '\\', ':', '\u{fffd}'])
            && !EXCLUDED.contains(&name)
            && !EXCLUDED_PATTERN.is_match(name)
    })
}

pub(super) fn binary_extension(path: &str) -> bool {
    let part = normalized(path.rsplit('/').next().unwrap_or_default());
    filename(&part)
        .rsplit_once('.')
        .is_some_and(|(_, ext)| BINARY_EXTENSIONS.contains(&ext))
}

pub(super) fn regular_mode(mode: &str) -> bool {
    matches!(mode, "100644" | "100755")
}

pub(super) fn text_blob(bytes: &[u8]) -> Option<&str> {
    if bytes
        .iter()
        .any(|&byte| matches!(byte, 0..=8 | 14..=31 | 127))
    {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    Some(text.strip_prefix('\u{feff}').unwrap_or(text))
}

pub(super) fn nul_records(bytes: &[u8]) -> Result<Vec<&[u8]>, String> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let bytes = bytes
        .strip_suffix(b"\0")
        .ok_or("Git returned incomplete metadata.")?;
    Ok(bytes.split(|byte| *byte == 0).collect())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Payload {
    pub repo_label: String,
    pub commit_range: String,
    pub commit_messages: Vec<String>,
    pub filtered_diff: String,
    pub project_brief: String,
}

impl Payload {
    pub fn json(self) -> Result<Vec<u8>, String> {
        label(&self.repo_label)?;
        if !(1..=MAX_COMMITS).contains(&self.commit_messages.len())
            || self
                .commit_messages
                .iter()
                .any(|msg| units(msg) > MAX_MESSAGE || !safe_text(msg))
            || trim(&self.filtered_diff).is_empty()
            || units(&self.filtered_diff) > MAX_DIFF
            || !safe_text(&self.filtered_diff)
            || units(&self.project_brief) > MAX_BRIEF
            || !safe_text(&self.project_brief)
        {
            return Err(
                "The filtered preview does not satisfy the shared payload contract.".into(),
            );
        }
        let plain = serde_json::to_string_pretty(&self)
            .map_err(|_| "Could not serialize the Git preview.")?;
        // Preserve the decoded value while escaping terminal/HTML and Unicode format controls.
        let mut json = UNSAFE_DISPLAY
            .replace_all(&plain, |m: &regex::Captures<'_>| {
                m[0].encode_utf16()
                    .map(|unit| format!("\\u{unit:04x}"))
                    .collect::<String>()
            })
            .into_owned();
        json.push('\n');
        if json.len() > MAX_BODY_BYTES {
            return Err("The JSON preview exceeds the byte limit; choose a smaller range.".into());
        }
        Ok(json.into_bytes())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_rules_use_normalized_components_and_suffixes() {
        for path in [
            "src/．ＥＮＶ.local",
            "src/ＮＯＤＥ＿ＭＯＤＵＬＥＳ/ok.ts",
            "x/CREDS .",
            "x／.env",
            "x/�",
        ] {
            assert!(!include_path(path), "{path}");
        }
        assert!(binary_extension("assets/icon．ＰＮＧ ."));
        assert!(include_path("source/[literal].rs"));
        assert!(text_blob(b"good\xff").is_none());
        assert!(text_blob(b"line\x1b").is_none());
    }

    #[test]
    fn label_checks_utf16_and_known_credential_shapes() {
        assert!(label(&"😀".repeat(60)).is_ok());
        assert!(label(&"😀".repeat(61)).is_err());
        assert!(label(&format!("zzpat_{}", "x".repeat(43))).is_err());
        for value in [
            " local ",
            "local\u{202e}",
            "local/repo",
            "local\0",
            "-----BEGIN PRIVATE KEY-----",
        ] {
            assert!(label(value).is_err(), "{value:?}");
        }
        assert_eq!(clip("abc😀", 4), "abc");
        assert_eq!(clip("abc😀", 5), "abc😀");
    }

    #[test]
    fn json_byte_limit_includes_escaped_characters_and_final_newline() {
        let payload = |diff: String| Payload {
            repo_label: "fixture".into(),
            commit_range: format!("{}..{}", "0".repeat(40), "1".repeat(40)),
            commit_messages: vec!["".into()],
            filtered_diff: diff,
            project_brief: String::new(),
        };
        let overhead = payload("x".into()).json().unwrap().len() - 1;
        let chars = (MAX_BODY_BYTES - overhead) / 6;
        let tail = (MAX_BODY_BYTES - overhead) % 6;
        let diff = "<".repeat(chars) + &"x".repeat(tail);
        let preview = payload(diff.clone()).json().unwrap();
        assert_eq!(preview.len(), MAX_BODY_BYTES);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&preview).unwrap()["filteredDiff"],
            diff.as_str()
        );
        assert!(payload(diff + "x").json().is_err());
        let at_field_limit = "😀".repeat(MAX_DIFF / 2);
        assert!(payload(at_field_limit.clone()).json().is_ok());
        assert!(payload(at_field_limit + "x").json().is_err());
    }
}
