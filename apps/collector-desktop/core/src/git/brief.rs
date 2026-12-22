use std::{collections::BTreeSet, str, sync::LazyLock};

use regex::Regex;
use serde_json::Value;

use super::{
    text::{
        binary_extension, clip, include_path, nul_records, regular_mode, text_blob, trim, units,
        MAX_BRIEF,
    },
    Repository,
};

const BLOB_BYTES: usize = 64 * 1024;
const TOP_NAMES: usize = 24;
const HEADINGS: usize = 8;
const DEPENDENCIES: usize = 24;
static PLAIN_NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[\p{L}\p{N}._ @+()-]{1,100}$").unwrap());
static NPM_NAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:@[a-zA-Z0-9._-]+/)?[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$").unwrap()
});

pub(super) struct TreeEntry<'a> {
    pub mode: &'a str,
    pub oid: &'a str,
    pub kind: &'a str,
    pub path: &'a [u8],
}

pub(super) fn tree_entry<'a>(
    repo: &Repository<'_>,
    record: &'a [u8],
) -> Result<TreeEntry<'a>, String> {
    const ERROR: &str = "Git returned unexpected project tree metadata.";
    let tab = record.iter().position(|byte| *byte == b'\t').ok_or(ERROR)?;
    let fields: Vec<_> = str::from_utf8(&record[..tab])
        .map_err(|_| ERROR)?
        .split(' ')
        .collect();
    let &[mode, kind, oid] = fields.as_slice() else {
        return Err(ERROR.into());
    };
    let path = &record[tab + 1..];
    if !matches!(kind, "blob" | "tree" | "commit")
        || mode.len() != 6
        || !mode.bytes().all(|b| (b'0'..=b'7').contains(&b))
        || !repo.is_oid(oid)
        || path.is_empty()
    {
        return Err(ERROR.into());
    }
    Ok(TreeEntry {
        mode,
        oid,
        kind,
        path,
    })
}

fn small_text(repo: &Repository<'_>, oid: &str) -> Result<Option<String>, String> {
    const ERROR: &str = "Could not read a project brief file from local Git objects.";
    let size = repo
        .read
        .limited(&["cat-file", "-s", oid], None, 4096, ERROR, ERROR)?;
    let size = str::from_utf8(&size)
        .map_err(|_| ERROR)?
        .strip_suffix('\n')
        .ok_or(ERROR)?;
    let size = size.parse::<usize>().map_err(|_| ERROR)?;
    if size > BLOB_BYTES {
        return Ok(None);
    }
    let blob = repo
        .read
        .limited(&["cat-file", "blob", oid], None, size, ERROR, ERROR)?;
    if blob.len() != size {
        return Err(ERROR.into());
    }
    Ok(text_blob(&blob).map(str::to_owned))
}

fn headings(markdown: &str) -> Vec<&str> {
    static FENCE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^ {0,3}(`{3,}|~{3,})(.*)$").unwrap());
    static TITLE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^ {0,3}#{1,6}[ \t]+(.+)$").unwrap());
    static END: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[ \t]+#+[ \t]*$").unwrap());
    let mut results = Vec::new();
    let mut fence = "";
    for line in markdown.lines() {
        if let Some(marker) = FENCE.captures(line) {
            let opening = marker.get(1).unwrap().as_str();
            if fence.is_empty() {
                fence = opening;
            } else if opening.starts_with(fence) && trim(&marker[2]).is_empty() {
                fence = "";
            }
        } else if fence.is_empty() {
            if let Some(title) = TITLE.captures(line) {
                let title = title.get(1).unwrap().as_str();
                let title = trim(
                    END.find(title)
                        .map_or(title, |suffix| &title[..suffix.start()]),
                );
                if !title.is_empty() {
                    results.push(clip(title, 120));
                    if results.len() == HEADINGS {
                        break;
                    }
                }
            }
        }
    }
    results
}

fn dependency_names(manifest: &Value) -> Vec<&str> {
    let mut names = BTreeSet::new();
    for field in [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies",
    ] {
        if let Some(group) = manifest.get(field).and_then(Value::as_object) {
            names.extend(
                group
                    .keys()
                    .map(String::as_str)
                    .filter(|name| units(name) <= 100 && NPM_NAME.is_match(name)),
            );
        }
    }
    names.into_iter().take(DEPENDENCIES).collect()
}

pub(super) fn collect(repo: &Repository<'_>, to: &str) -> Result<String, String> {
    let tree = repo.read.read(
        &["ls-tree", "-z", "--full-tree", to, "--"],
        "Could not read the target project tree from local Git objects.",
    )?;
    let mut names = Vec::new();
    let mut readme = None;
    let mut manifest = None;
    for record in nul_records(&tree)? {
        let entry = tree_entry(repo, record)?;
        let Ok(name) = str::from_utf8(entry.path) else {
            continue;
        };
        if name.contains('/') || !include_path(name) {
            continue;
        }
        let directory = entry.mode == "040000";
        let regular = regular_mode(entry.mode);
        if names.len() < TOP_NAMES
            && PLAIN_NAME.is_match(name)
            && (directory || (regular && !binary_extension(name)))
        {
            names.push(if directory {
                format!("{name}/")
            } else {
                name.to_owned()
            });
        }
        if regular {
            if readme.is_none()
                && (name.eq_ignore_ascii_case("readme.md")
                    || name.eq_ignore_ascii_case("readme.markdown"))
            {
                readme = Some(entry.oid);
            }
            if name == "package.json" {
                manifest = Some(entry.oid);
            }
        }
    }
    let mut lines = Vec::new();
    if !names.is_empty() {
        lines.push(format!("Top level: {}", names.join(", ")));
    }
    if let Some(oid) = readme {
        if let Some(readme) = small_text(repo, oid)? {
            let titles = headings(&readme);
            if !titles.is_empty() {
                lines.push("README headings:".into());
                lines.extend(titles.into_iter().map(|title| format!("- {title}")));
            }
        }
    }
    if let Some(oid) = manifest {
        if let Some(manifest) = small_text(repo, oid)? {
            if let Ok(manifest) = serde_json::from_str(&manifest) {
                let names = dependency_names(&manifest);
                if !names.is_empty() {
                    lines.push(format!("Dependency names: {}", names.join(", ")));
                }
            }
        }
    }
    Ok(clip(&lines.join("\n"), MAX_BRIEF).into())
}
