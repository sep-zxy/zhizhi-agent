use std::{
    ffi::OsString,
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

#[cfg(windows)]
use std::{
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        process::CommandExt,
    },
    path::{Component, Prefix},
};

const COMMAND_TIMEOUT: Duration = Duration::from_secs(10);
const COLLECTION_TIMEOUT: Duration = Duration::from_secs(30);
const READ_LIMIT: &str = "Git output exceeded the read limit; choose a smaller range.";
pub(super) const METADATA_BYTES: usize = 1024 * 1024;

#[cfg(target_os = "macos")]
const INSTALLS: &[(&str, &str)] = &[
    ("/opt/homebrew", "bin/git"),
    ("/usr/local", "bin/git"),
    ("/opt/local", "bin/git"),
    ("/Library/Developer/CommandLineTools", "usr/bin/git"),
    ("/Applications/Xcode.app/Contents/Developer", "usr/bin/git"),
];
#[cfg(windows)]
const INSTALLS: &[(&str, &str)] = &[
    ("C:/Program Files", "Git/mingw64/bin/git.exe"),
    ("C:/Program Files", "Git/clangarm64/bin/git.exe"),
    ("C:/Program Files (x86)", "Git/mingw32/bin/git.exe"),
];
#[cfg(not(any(windows, target_os = "macos")))]
const INSTALLS: &[(&str, &str)] = &[("/usr", "bin/git"), ("/usr/local", "bin/git")];

pub(super) fn local_absolute(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    #[cfg(windows)]
    {
        matches!(path.components().next(), Some(Component::Prefix(p))
            if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
    }
    #[cfg(not(windows))]
    {
        !path.as_os_str().as_encoded_bytes().starts_with(b"//")
    }
}

pub(super) fn executable(path: &Path) -> Option<PathBuf> {
    if !local_absolute(path) {
        return None;
    }
    let path = path.canonicalize().ok()?;
    if !local_absolute(&path) {
        return None;
    }
    let meta = fs::metadata(&path).ok()?;
    if !meta.is_file() {
        return None;
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::MetadataExt;
        if fs::metadata("/usr/bin/git")
            .is_ok_and(|stub| (stub.dev(), stub.ino()) == (meta.dev(), meta.ino()))
        {
            return None; // Apple's stub can open an installation dialog.
        }
    }
    #[cfg(windows)]
    {
        if !path.extension()?.eq_ignore_ascii_case("exe") {
            return None;
        }
        // Bypass the Git for Windows launcher so cancellation kills Git itself.
        let parent = path.parent()?;
        if path.file_name()?.eq_ignore_ascii_case("git.exe")
            && parent.file_name().is_some_and(|name| {
                name.eq_ignore_ascii_case("cmd") || name.eq_ignore_ascii_case("bin")
            })
        {
            let root = parent.parent()?;
            for bin in ["mingw64/bin", "clangarm64/bin", "mingw32/bin"] {
                if let Ok(native) = root.join(bin).join("git.exe").canonicalize() {
                    if local_absolute(&native) && native.starts_with(root) && native.is_file() {
                        return Some(native);
                    }
                }
            }
        }
    }
    Some(path)
}

const UNSUPPORTED: &str = "Choose a local Git executable that supports --attr-source and --no-lazy-fetch (Git 2.45 or later recommended).";

fn supported(git: &Path, cancel: &AtomicBool, deadline: Instant) -> Result<(), String> {
    let probe = Reader {
        git: git.to_owned(),
        location: None,
        cancel,
        deadline,
    };
    let stdout = probe.limited(
        &["--attr-source=HEAD", "--version"],
        None,
        4096,
        UNSUPPORTED,
        UNSUPPORTED,
    )?;
    if !stdout.starts_with(b"git version ") {
        return Err(UNSUPPORTED.into());
    }
    Ok(())
}

pub(super) fn find(configured: Option<&Path>, cancel: &AtomicBool) -> Result<PathBuf, String> {
    let deadline = Instant::now() + COMMAND_TIMEOUT;
    check_until(cancel, deadline)?;
    if let Some(path) = configured {
        let git = executable(path).ok_or(UNSUPPORTED)?;
        supported(&git, cancel, deadline)?;
        return Ok(git);
    }
    for (root, relative) in INSTALLS {
        check_until(cancel, deadline)?;
        let root = Path::new(root);
        let Some(git) = executable(&root.join(relative)) else {
            continue;
        };
        let Ok(root) = root.canonicalize() else {
            continue;
        };
        if git.starts_with(root) && supported(&git, cancel, deadline).is_ok() {
            return Ok(git);
        }
    }
    check_until(cancel, deadline)?;
    Err(UNSUPPORTED.into())
}

fn check_until(cancel: &AtomicBool, deadline: Instant) -> Result<(), String> {
    if cancel.load(Ordering::Relaxed) {
        return Err("Git collection was cancelled.".into());
    }
    if Instant::now() >= deadline {
        return Err("Git exceeded the time limit; choose a smaller range.".into());
    }
    Ok(())
}

pub(super) struct Location {
    pub git_dir: PathBuf,
    pub common_dir: PathBuf,
    pub work_tree: Option<PathBuf>,
}

pub(super) struct Reader<'a> {
    git: PathBuf,
    location: Option<Location>,
    cancel: &'a AtomicBool,
    deadline: Instant,
}

impl<'a> Reader<'a> {
    pub fn new(git: PathBuf, location: Option<Location>, cancel: &'a AtomicBool) -> Self {
        Self {
            git,
            location,
            cancel,
            deadline: Instant::now() + COLLECTION_TIMEOUT,
        }
    }

    pub fn check(&self) -> Result<(), String> {
        check_until(self.cancel, self.deadline)
    }

    pub fn read(&self, args: &[&str], failure: &str) -> Result<Vec<u8>, String> {
        self.limited(args, None, METADATA_BYTES, failure, READ_LIMIT)
    }

    pub fn limited(
        &self,
        args: &[&str],
        input: Option<&[u8]>,
        limit: usize,
        failure: &str,
        overflow: &str,
    ) -> Result<Vec<u8>, String> {
        let deadline = self.deadline.min(Instant::now() + COMMAND_TIMEOUT);
        check_until(self.cancel, deadline)?;
        let install_dir = self.git.parent().ok_or(failure)?;
        let mut command = Command::new(&self.git);
        command
            .current_dir(install_dir)
            .env_clear()
            .envs([
                ("LC_ALL", "C"),
                ("GIT_CONFIG_NOSYSTEM", "1"),
                ("GIT_CONFIG_GLOBAL", "/dev/null"),
                ("GIT_ATTR_NOSYSTEM", "1"),
                ("GIT_GRAFT_FILE", "/dev/null"),
                ("GIT_ALLOW_PROTOCOL", ""),
                ("GIT_TERMINAL_PROMPT", "0"),
                ("GIT_IMPLICIT_WORK_TREE", "0"),
            ])
            .args([
                "--no-pager",
                "--no-optional-locks",
                "--no-replace-objects",
                "--no-lazy-fetch",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.commitGraph=false",
                "-c",
                "core.quotePath=true",
                "-c",
                "core.warnAmbiguousRefs=true",
                "-c",
                "core.attributesFile=/dev/null",
                "-c",
                "advice.graftFileDeprecated=false",
                "-c",
                "diff.suppressBlankEmpty=false",
                "-c",
                "diff.mnemonicPrefix=false",
                "-c",
                "diff.noprefix=false",
            ]);
        #[cfg(windows)]
        {
            if let Some(root) = std::env::var_os("SystemRoot") {
                command.env("SystemRoot", root);
            }
            command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        if let Some(location) = &self.location {
            // Tree diffs can consult the index to reuse live files. Point Git at a missing index.
            let index = install_dir.join("zhizhi-collector.no-index");
            if !fs::symlink_metadata(&index).is_err_and(|err| err.kind() == io::ErrorKind::NotFound)
            {
                return Err(failure.into());
            }
            command.env("GIT_INDEX_FILE", git_path(&index));
            command.arg(path_option("--git-dir=", &location.git_dir));
            if location.common_dir != location.git_dir {
                command.env("GIT_COMMON_DIR", git_path(&location.common_dir));
            }
            if let Some(work_tree) = &location.work_tree {
                command.arg(path_option("--work-tree=", work_tree));
            }
        }
        let mut child = command
            .args(args)
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|_| failure)?;

        // Drain both pipes while writing stdin. Waiting before draining can deadlock on a full pipe.
        let result = (|| {
            let mut stdout =
                Some(drain(child.stdout.take().ok_or(failure)?, limit).map_err(|_| failure)?);
            let mut stderr =
                Some(drain(child.stderr.take().ok_or(failure)?, 0).map_err(|_| failure)?);
            let mut stdin = if let Some(input) = input {
                let mut pipe = child.stdin.take().ok_or(failure)?;
                let input = input.to_vec();
                Some(
                    thread::Builder::new()
                        .spawn(move || pipe.write_all(&input))
                        .map_err(|_| failure)?,
                )
            } else {
                None
            };
            let mut output = Vec::new();
            loop {
                check_until(self.cancel, deadline)?;
                if let Some(bytes) = finished(&mut stdout, failure)? {
                    if bytes.len() > limit {
                        return Err(overflow.into());
                    }
                    output = bytes;
                }
                if finished(&mut stderr, failure)?.is_some_and(|bytes| !bytes.is_empty()) {
                    // Fail closed on warnings without exposing paths, config or object contents.
                    return Err(failure.into());
                }
                let _ = finished(&mut stdin, failure)?;
                if let Some(status) = child.try_wait().map_err(|_| failure)? {
                    if stdout.is_none() && stderr.is_none() && stdin.is_none() {
                        return if status.success() {
                            Ok(output)
                        } else {
                            Err(failure.into())
                        };
                    }
                }
                thread::sleep(Duration::from_millis(5));
            }
        })();
        if result.is_err() {
            let _ = child.kill();
            let _ = child.wait();
        }
        result
    }
}

fn git_path(path: &Path) -> OsString {
    #[cfg(windows)]
    if matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::VerbatimDisk(_)))
    {
        // Keep verbatim paths for native filesystem calls; Git expects a drive path.
        let plain: Vec<_> = path.as_os_str().encode_wide().skip(4).collect();
        return OsString::from_wide(&plain);
    }
    path.as_os_str().to_owned()
}

fn path_option(flag: &str, path: &Path) -> OsString {
    let mut option = OsString::from(flag);
    option.push(git_path(path));
    option
}

fn drain(
    pipe: impl Read + Send + 'static,
    limit: usize,
) -> io::Result<JoinHandle<io::Result<Vec<u8>>>> {
    thread::Builder::new().spawn(move || {
        let mut bytes = Vec::new();
        pipe.take((limit + 1) as u64).read_to_end(&mut bytes)?;
        Ok(bytes)
    })
}

fn finished<T>(
    slot: &mut Option<JoinHandle<io::Result<T>>>,
    failure: &str,
) -> Result<Option<T>, String> {
    if slot.as_ref().is_some_and(JoinHandle::is_finished) {
        let handle = slot.take().ok_or(failure)?;
        return handle
            .join()
            .map_err(|_| failure)?
            .map(Some)
            .map_err(|_| failure.into());
    }
    Ok(None)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn git_for_windows_gets_drive_paths_not_verbatim_or_unc() {
        let local = Path::new(r"\\?\C:\synthetic repo\.git");
        assert!(local_absolute(local));
        assert_eq!(
            path_option("--git-dir=", local),
            OsString::from(r"--git-dir=C:\synthetic repo\.git")
        );
        for remote in [
            r"\\?\UNC\fixture\share",
            r"\\fixture\share",
            r"C:relative",
            r"\relative",
        ] {
            assert!(!local_absolute(Path::new(remote)));
        }
    }
}
