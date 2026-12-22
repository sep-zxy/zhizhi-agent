use std::{collections::BTreeSet, str};

use super::{
    brief::tree_entry,
    process::METADATA_BYTES,
    text::{
        binary_extension, include_path, nul_records, regular_mode, text_blob, units,
        MAX_BODY_BYTES, MAX_DIFF,
    },
    Repository,
};

const DIFF: &[&str] = &[
    "diff-tree",
    "-r",
    "--no-commit-id",
    "--no-renames",
    "--no-relative",
    "--no-ext-diff",
    "--no-textconv",
    "--ignore-submodules=none",
    "--submodule=short",
    "-O/dev/null",
    "--diff-algorithm=myers",
    "--no-indent-heuristic",
];
const COMPARE: &str = "Could not compare the selected commits using local Git objects.";
const DIFF_LIMIT: &str = "The filtered diff is too large; choose a smaller range.";
const BLOB_LIMIT: &str =
    "The changed files exceed the local text scan limit; choose a smaller range.";
const BLOB_ERROR: &str =
    "Could not inspect local diff blobs; all required objects must be present locally.";
const PATH_ERROR: &str = "Git returned unexpected or incomplete diff paths.";
const BLOB_BYTES: usize = 8 * 1024 * 1024;
const ARGV_BYTES: usize = 8_000; // Leave room for Windows argument quoting.

struct Change<'a> {
    path: &'a str,
    blobs: Vec<&'a str>,
    deleted: bool,
}

fn regular_changes<'a>(repo: &Repository<'_>, bytes: &'a [u8]) -> Result<Vec<Change<'a>>, String> {
    const ERROR: &str = "Git returned unexpected diff metadata.";
    let records = nul_records(bytes)?;
    let pairs = records.chunks_exact(2);
    if !pairs.remainder().is_empty() {
        return Err(ERROR.into());
    }
    let mut changes = Vec::new();
    for pair in pairs {
        let header = str::from_utf8(pair[0]).map_err(|_| ERROR)?;
        let fields: Vec<_> = header.split(' ').collect();
        let &[old_mode, new_mode, old_oid, new_oid, status] = fields.as_slice() else {
            return Err(ERROR.into());
        };
        let old_mode = old_mode.strip_prefix(':').ok_or(ERROR)?;
        let absent = |id: &str| id.bytes().all(|byte| byte == b'0');
        let valid_mode =
            |mode: &str| mode.len() == 6 && mode.bytes().all(|b| (b'0'..=b'7').contains(&b));
        if !valid_mode(old_mode)
            || !valid_mode(new_mode)
            || !repo.is_oid(old_oid)
            || !repo.is_oid(new_oid)
            || absent(old_oid) != (old_mode == "000000")
            || absent(new_oid) != (new_mode == "000000")
            || !matches!(status, "A" | "D" | "M" | "T")
            || pair[1].is_empty()
        {
            return Err(ERROR.into());
        }
        let Ok(path) = str::from_utf8(pair[1]) else {
            continue; // An undecodable path cannot become a pathspec or appear in the preview.
        };
        if include_path(path)
            && !binary_extension(path)
            && [old_mode, new_mode]
                .into_iter()
                .all(|mode| mode == "000000" || regular_mode(mode))
        {
            changes.push(Change {
                path,
                blobs: [old_oid, new_oid]
                    .into_iter()
                    .filter(|id| !absent(id))
                    .collect(),
                deleted: new_mode == "000000",
            });
        }
    }
    Ok(changes)
}

fn batches<'a>(paths: impl IntoIterator<Item = &'a str>) -> Result<Vec<Vec<&'a str>>, String> {
    let mut batches = Vec::new();
    let mut current = Vec::new();
    let mut cost = 0;
    for path in paths {
        let size = 2 * path.len() + 48;
        if size > ARGV_BYTES {
            return Err("A changed path is too long to preview safely.".into());
        }
        if cost + size > ARGV_BYTES {
            batches.push(std::mem::take(&mut current));
            cost = 0;
        }
        current.push(path);
        cost += size;
    }
    if !current.is_empty() {
        batches.push(current);
    }
    Ok(batches)
}

fn attribute_blobs(
    repo: &Repository<'_>,
    from: &str,
    to: &str,
    changes: &[Change<'_>],
    oids: &mut BTreeSet<String>,
) -> Result<(), String> {
    if changes.is_empty() {
        return Ok(());
    }
    // info/attributes would override both committed trees, and cannot be disabled by --attr-source.
    let info = repo.common.join("info");
    if super::metadata(&info)?.is_some_and(|meta| !meta.is_dir())
        || super::metadata(&info.join("attributes"))?
            .is_some_and(|meta| !meta.is_file() || meta.len() > 0)
    {
        return Err("Repository-local info/attributes can override committed attributes; use a repository without attribute overrides.".into());
    }
    let mut paths = BTreeSet::from([".gitattributes".to_owned()]);
    let mut path_bytes = 0;
    for change in changes {
        for (index, _) in change.path.match_indices('/') {
            let path = format!("{}/.gitattributes", &change.path[..index]);
            if !paths.contains(&path) {
                path_bytes += path.len();
                if path_bytes > METADATA_BYTES {
                    return Err(DIFF_LIMIT.into());
                }
                paths.insert(path);
            }
        }
    }
    // Git treats a missing attribute blob as absent; verify the required blobs before diffing.
    for batch in batches(paths.iter().map(String::as_str))? {
        for at in [from, to] {
            let mut args = vec![
                "--literal-pathspecs",
                "ls-tree",
                "-z",
                "--full-tree",
                at,
                "--",
            ];
            args.extend(batch.iter().copied());
            let result = repo.read.read(&args, BLOB_ERROR)?;
            for raw in nul_records(&result)? {
                let entry = tree_entry(repo, raw)?;
                if entry.kind == "blob" && batch.iter().any(|path| path.as_bytes() == entry.path) {
                    oids.insert(entry.oid.to_owned());
                }
            }
        }
    }
    Ok(())
}

fn local_text_blobs<'a>(
    repo: &Repository<'_>,
    oids: &'a BTreeSet<String>,
) -> Result<BTreeSet<&'a str>, String> {
    if oids.is_empty() {
        return Ok(BTreeSet::new());
    }
    let mut input = Vec::new();
    for id in oids {
        input.extend_from_slice(id.as_bytes());
        input.push(b'\n');
    }
    let headers = repo.read.limited(
        &["cat-file", "--batch-check"],
        Some(&input),
        METADATA_BYTES,
        BLOB_ERROR,
        BLOB_LIMIT,
    )?;
    let headers = str::from_utf8(&headers)
        .map_err(|_| BLOB_ERROR)?
        .strip_suffix('\n')
        .ok_or(BLOB_ERROR)?;
    let headers: Vec<_> = headers.split('\n').collect();
    if headers.len() != oids.len() {
        return Err(BLOB_ERROR.into());
    }
    let mut budget = 0usize;
    let mut sizes = Vec::new();
    for (line, id) in headers.iter().zip(oids) {
        let size = line
            .strip_prefix(id.as_str())
            .and_then(|rest| rest.strip_prefix(" blob "))
            .ok_or(BLOB_ERROR)?;
        let size = size.parse::<usize>().map_err(|_| BLOB_ERROR)?;
        budget = budget.saturating_add(line.len() + 2).saturating_add(size);
        if budget > BLOB_BYTES {
            return Err(BLOB_LIMIT.into());
        }
        sizes.push(size);
    }
    let data = repo.read.limited(
        &["cat-file", "--batch"],
        Some(&input),
        budget,
        BLOB_ERROR,
        BLOB_LIMIT,
    )?;
    let mut offset = 0;
    let mut text_oids = BTreeSet::new();
    for ((id, line), size) in oids.iter().zip(headers).zip(sizes) {
        let start = offset + line.len() + 1;
        let end = start + size;
        if data.get(offset..start - 1) != Some(line.as_bytes())
            || data.get(start - 1) != Some(&b'\n')
            || data.get(end) != Some(&b'\n')
        {
            return Err(BLOB_ERROR.into());
        }
        if text_blob(&data[start..end]).is_some() {
            text_oids.insert(id.as_str());
        }
        offset = end + 1;
    }
    if offset != data.len() {
        return Err(BLOB_ERROR.into());
    }
    Ok(text_oids)
}

fn exact_pathspecs(paths: &[&str]) -> Vec<String> {
    paths
        .iter()
        .flat_map(|path| {
            [
                format!(":(top,literal){path}"),
                format!(":(top,exclude,literal){path}/"),
            ]
        })
        .collect()
}

fn diff_output(
    repo: &Repository<'_>,
    at: &str,
    range: [&str; 2],
    paths: &[&str],
    patch_limit: Option<usize>,
) -> Result<Vec<u8>, String> {
    let attr = format!("--attr-source={at}");
    let pathspecs = exact_pathspecs(paths);
    let mut args = vec![attr.as_str()];
    args.extend_from_slice(DIFF);
    args.extend(["--numstat", "-z"]);
    if patch_limit.is_some() {
        args.extend([
            "--patch",
            "--no-color",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--unified=3",
            "--inter-hunk-context=0",
        ]);
    }
    args.extend([range[0], range[1], "--"]);
    args.extend(pathspecs.iter().map(String::as_str));
    let limit = patch_limit.map_or(METADATA_BYTES, |limit| limit + ARGV_BYTES);
    repo.read.limited(&args, None, limit, COMPARE, DIFF_LIMIT)
}

fn text_paths<'a, 'b>(
    mut bytes: &'b [u8],
    paths: &[&'a str],
) -> Result<(Vec<&'a str>, &'b [u8]), String> {
    let mut remaining: BTreeSet<_> = paths.iter().copied().collect();
    let mut text = Vec::new();
    for _ in paths {
        let end = bytes.iter().position(|byte| *byte == 0).ok_or(PATH_ERROR)?;
        let record = str::from_utf8(&bytes[..end]).map_err(|_| PATH_ERROR)?;
        let mut fields = record.splitn(3, '\t');
        let added = fields.next().ok_or(PATH_ERROR)?;
        let removed = fields.next().ok_or(PATH_ERROR)?;
        let path = remaining
            .take(fields.next().ok_or(PATH_ERROR)?)
            .ok_or(PATH_ERROR)?;
        let numeric =
            |field: &str| !field.is_empty() && field.bytes().all(|byte| byte.is_ascii_digit());
        match (added, removed) {
            ("-", "-") => (),
            (a, r) if numeric(a) && numeric(r) => text.push(path),
            _ => return Err(PATH_ERROR.into()),
        }
        bytes = &bytes[end + 1..];
    }
    Ok((text, bytes))
}

pub(super) fn collect(repo: &Repository<'_>, from: &str, to: &str) -> Result<String, String> {
    let mut args = DIFF.to_vec();
    args.extend(["--raw", "-z", "--no-abbrev", from, to, "--"]);
    let raw = repo
        .read
        .limited(&args, None, METADATA_BYTES, COMPARE, DIFF_LIMIT)?;
    let changes = regular_changes(repo, &raw)?;
    let mut oids = changes
        .iter()
        .flat_map(|change| change.blobs.iter())
        .map(|&oid| oid.to_owned())
        .collect();
    attribute_blobs(repo, from, to, &changes, &mut oids)?;
    let text = local_text_blobs(repo, &oids)?;
    let mut filtered = String::new();
    let mut length = 0;
    // Separate additions and deletions so descendant exclusions cannot hide eligible files.
    for deleted in [true, false] {
        let paths = changes
            .iter()
            .filter(|change| {
                change.deleted == deleted && change.blobs.iter().all(|id| text.contains(id))
            })
            .map(|change| change.path);
        for batch in batches(paths)? {
            let base = diff_output(repo, from, [from, to], &batch, None)?;
            let (base, rest) = text_paths(&base, &batch)?;
            if !rest.is_empty() {
                return Err(PATH_ERROR.into());
            }
            if base.is_empty() {
                continue;
            }
            let head = diff_output(repo, to, [from, to], &base, None)?;
            let (head, rest) = text_paths(&head, &base)?;
            if !rest.is_empty() {
                return Err(PATH_ERROR.into());
            }
            if head.is_empty() {
                continue;
            }
            let remaining = MAX_BODY_BYTES - filtered.len();
            let output = diff_output(repo, to, [from, to], &head, Some(remaining))?;
            // Verify the actual patch's path set, not just a separate classification command.
            let (verified, patch) = text_paths(&output, &head)?;
            let patch = patch.strip_prefix(b"\0").ok_or(PATH_ERROR)?;
            if verified.len() != head.len() || !patch.starts_with(b"diff --git ") {
                return Err(PATH_ERROR.into());
            }
            let patch = str::from_utf8(patch).map_err(|_| COMPARE)?;
            length += units(patch);
            if patch.len() > remaining || length > MAX_DIFF {
                return Err(DIFF_LIMIT.into());
            }
            filtered.push_str(patch);
        }
    }
    if filtered.is_empty() {
        return Err("No reviewable text changes remain after filtering.".into());
    }
    Ok(filtered)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numstat_cannot_admit_an_unselected_path() {
        let (paths, remainder) =
            text_paths(b"1\t0\tline\nbreak.txt\0\0patch", &["line\nbreak.txt"]).unwrap();
        assert_eq!(paths, ["line\nbreak.txt"]);
        assert_eq!(remainder, b"\0patch");
        assert!(text_paths(b"1\t0\tdir/id_rsa\0", &["dir"]).is_err());
    }
}
