//! Read selected local Git objects without invoking repository helpers or fetching objects.

mod brief;
mod diff;
mod process;
mod text;

use regex::Regex;
use serde::Serialize;
use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        LazyLock,
    },
};

use process::{Location, Reader};
use text::{clip, nul_records, trim, units, Payload, MAX_COMMITS, MAX_MESSAGE};

const REPO_ROOT: &str = "Select a local repository root, linked worktree root, or bare repository.";
const HISTORY: &str = "Could not read complete local history for the selected range.";
const LOG: &[&str] = &[
    "log",
    "--no-show-signature",
    "--no-notes",
    "--no-decorate",
    "--no-patch",
    "--no-use-mailmap",
    "--no-follow",
    "--no-ext-diff",
    "--no-textconv",
    "--encoding=UTF-8",
    "-z",
];

/// A selectable commit on the current local history, with its full object ID.
#[derive(Debug, Serialize)]
pub struct Commit {
    pub id: String,
    pub subject: String,
}

/// Select a user-trusted executable or probe known local installation directories.
pub fn find_git(configured: Option<&Path>, cancel: &AtomicBool) -> Result<PathBuf, String> {
    process::find(configured, cancel)
}

/// Validate an already trimmed alias against the shared payload rules.
pub fn validate_repo_label(value: &str) -> Result<(), String> {
    text::label(value)
}

/// List recent commits reachable from HEAD, using only local objects.
pub fn recent_commits(git: &Path, repo: &Path, cancel: &AtomicBool) -> Result<Vec<Commit>, String> {
    let repo = Repository::open(git, repo, cancel)?;
    let head = repo.resolve(
        "HEAD",
        "Could not resolve HEAD to an existing local commit.",
    )?;
    let count = format!("--max-count={MAX_COMMITS}");
    let mut args = LOG.to_vec();
    args.extend([
        "--topo-order",
        count.as_str(),
        "--format=tformat:%H%x00%s",
        &head,
        "--",
    ]);
    let bytes = repo.read.read(&args, HISTORY)?;
    let records = nul_records(&bytes)?;
    let pairs = records.chunks_exact(2);
    if records.is_empty() || pairs.len() > MAX_COMMITS || !pairs.remainder().is_empty() {
        return Err(HISTORY.into());
    }
    let mut commits = Vec::with_capacity(pairs.len());
    for pair in pairs {
        let id = std::str::from_utf8(pair[0]).map_err(|_| HISTORY)?;
        if !repo.is_oid(id) {
            return Err(HISTORY.into());
        }
        commits.push(Commit {
            id: id.into(),
            subject: clip(&String::from_utf8_lossy(pair[1]), MAX_MESSAGE).into(),
        });
    }
    repo.read.check()?;
    Ok(commits)
}

/// Produce the exact, bounded UTF-8 JSON preview for a committed ancestor range.
pub fn preview(
    git: &Path,
    repo: &Path,
    from: &str,
    to: &str,
    label: Option<&str>,
    cancel: &AtomicBool,
) -> Result<Vec<u8>, String> {
    let label = label
        .or_else(|| repo.file_name().and_then(|name| name.to_str()))
        .map(trim)
        .unwrap_or_default();
    let repo = Repository::open(git, repo, cancel)?;
    validate_repo_label(label)?;
    let from = repo.resolve(
        from,
        "From must resolve unambiguously to a single existing commit.",
    )?;
    let to = repo.resolve(
        to,
        "To must resolve unambiguously to a single existing commit.",
    )?;
    if from == to {
        return Err("Select two different commits in the same repository.".into());
    }
    repo.read.read(
        &["merge-base", "--is-ancestor", &from, &to],
        "From must be an ancestor of To in the available local history.",
    )?;
    let range = format!("{from}..{to}");
    let payload = Payload {
        repo_label: label.into(),
        commit_messages: repo.messages(&range)?,
        filtered_diff: diff::collect(&repo, &from, &to)?,
        project_brief: brief::collect(&repo, &to)?,
        commit_range: range,
    };
    let json = payload.json()?;
    repo.read.check()?;
    Ok(json)
}

struct Repository<'a> {
    read: Reader<'a>,
    common: PathBuf,
    oid_len: usize,
}

impl<'a> Repository<'a> {
    fn open(git: &Path, path: &Path, cancel: &'a AtomicBool) -> Result<Self, String> {
        if cancel.load(Ordering::Relaxed) {
            return Err("Git collection was cancelled.".into());
        }
        let git = process::executable(git).ok_or("Choose a trusted local Git executable.")?;
        let root = local_directory(path)?;
        let dot_git = root.join(".git");
        let (git_dir, work_tree) = match metadata(&dot_git)? {
            Some(meta) if meta.is_dir() => (local_directory(&dot_git)?, Some(root.clone())),
            Some(meta) if meta.is_file() => {
                (directory_pointer(&dot_git, "gitdir: ")?, Some(root.clone()))
            }
            None => (root.clone(), None),
            _ => return Err(REPO_ROOT.into()),
        };
        if !metadata(&git_dir.join("HEAD"))?.is_some_and(|meta| meta.is_file()) {
            return Err(REPO_ROOT.into());
        }
        let commondir = git_dir.join("commondir");
        let common = match metadata(&commondir)? {
            Some(meta) if meta.is_file() => directory_pointer(&commondir, "")?,
            None => git_dir.clone(),
            _ => return Err(REPO_ROOT.into()),
        };
        let bare = if work_tree.is_none() { "true" } else { "false" };
        let read = Reader::new(
            git,
            Some(Location {
                git_dir,
                common_dir: common.clone(),
                work_tree,
            }),
            cancel,
        );
        let info = read.read(
            &[
                "rev-parse",
                "--show-prefix",
                "--is-bare-repository",
                "--is-shallow-repository",
                "--show-object-format",
            ],
            REPO_ROOT,
        )?;
        let info = std::str::from_utf8(&info).map_err(|_| REPO_ROOT)?;
        let oid_len = match info.split('\n').collect::<Vec<_>>().as_slice() {
            ["", actual, "false", "sha1", ""] if *actual == bare => 40,
            ["", actual, "false", "sha256", ""] if *actual == bare => 64,
            ["", _, "true", _, ""] => return Err("Shallow history cannot establish a complete range; select a repository with complete local history.".into()),
            _ => return Err(REPO_ROOT.into()),
        };
        Ok(Self {
            read,
            common,
            oid_len,
        })
    }

    fn resolve(&self, revision: &str, failure: &str) -> Result<String, String> {
        static LOOKUP: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"(?i)@\{(?:push|u|upstream|-[0-9]+)\}").unwrap());
        if revision.is_empty()
            || units(revision) > 1024
            || revision.starts_with('-')
            || revision.contains("..")
            || revision.contains(':')
            || revision.chars().any(char::is_control)
            || LOOKUP.is_match(revision)
        {
            return Err(failure.into());
        }
        let peel = format!("{revision}^{{commit}}");
        let bytes = self.read.limited(
            &["rev-parse", "--verify", "--end-of-options", &peel],
            None,
            4096,
            failure,
            failure,
        )?;
        let id = std::str::from_utf8(&bytes)
            .map_err(|_| failure)?
            .strip_suffix('\n')
            .ok_or(failure)?;
        if !self.is_oid(id) {
            return Err(failure.into());
        }
        Ok(id.into())
    }

    fn is_oid(&self, oid: &str) -> bool {
        oid.len() == self.oid_len
            && oid
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    }

    fn messages(&self, range: &str) -> Result<Vec<String>, String> {
        let count = format!("--max-count={}", MAX_COMMITS + 1);
        let bytes = self
            .read
            .read(&["rev-list", "--topo-order", &count, range, "--"], HISTORY)?;
        let commits: Vec<_> = std::str::from_utf8(&bytes)
            .map_err(|_| HISTORY)?
            .lines()
            .collect();
        if commits.len() > MAX_COMMITS {
            return Err(format!(
                "The range exceeds {MAX_COMMITS} commits; choose a smaller range."
            ));
        }
        if commits.is_empty() || !commits.iter().all(|id| self.is_oid(id)) {
            return Err(HISTORY.into());
        }
        let mut args = LOG.to_vec();
        args.extend(["--no-walk=unsorted", "--format=tformat:%B"]);
        args.extend(commits.iter().copied());
        args.push("--");
        let bytes = self
            .read
            .read(&args, "Could not read the selected commit messages.")?;
        let messages = nul_records(&bytes)?;
        if messages.len() != commits.len() {
            return Err("Git returned incomplete commit messages.".into());
        }
        Ok(messages
            .into_iter()
            .map(|msg| clip(trim(&String::from_utf8_lossy(msg)), MAX_MESSAGE).into())
            .collect())
    }
}

fn local_directory(path: &Path) -> Result<PathBuf, String> {
    if !process::local_absolute(path) {
        return Err(REPO_ROOT.into());
    }
    let path = path.canonicalize().map_err(|_| REPO_ROOT)?;
    if !process::local_absolute(&path) || !path.is_dir() {
        return Err(REPO_ROOT.into());
    }
    Ok(path)
}

fn metadata(path: &Path) -> Result<Option<fs::Metadata>, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(REPO_ROOT.into()),
    }
}

fn directory_pointer(file: &Path, prefix: &str) -> Result<PathBuf, String> {
    const POINTER_LIMIT: usize = 32 * 1024;
    let mut bytes = Vec::new();
    fs::File::open(file)
        .map_err(|_| REPO_ROOT)?
        .take(POINTER_LIMIT as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| REPO_ROOT)?;
    if bytes.len() > POINTER_LIMIT {
        return Err(REPO_ROOT.into());
    }
    let pointer = std::str::from_utf8(&bytes).map_err(|_| REPO_ROOT)?;
    let pointer = pointer
        .trim_end_matches(['\r', '\n'])
        .strip_prefix(prefix)
        .ok_or(REPO_ROOT)?;
    if pointer.is_empty() || pointer.contains(['\0', '\r', '\n']) {
        return Err(REPO_ROOT.into());
    }
    let path = Path::new(pointer);
    if process::local_absolute(path) {
        local_directory(path)
    } else if !path.has_root()
        && !matches!(
            path.components().next(),
            Some(std::path::Component::Prefix(_))
        )
    {
        local_directory(&file.parent().ok_or(REPO_ROOT)?.join(path))
    } else {
        Err(REPO_ROOT.into())
    }
}
