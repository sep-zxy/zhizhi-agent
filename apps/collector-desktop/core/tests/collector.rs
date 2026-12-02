use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::AtomicBool,
};

use serde_json::Value;
use tempfile::TempDir;
use zhizhi_collector_core::git::{find_git, preview, recent_commits, validate_repo_label};

struct Fixture {
    temp: TempDir,
    repo: PathBuf,
    git: PathBuf,
}

fn git_at(git: &Path, repo: &Path, args: &[&str], input: Option<&[u8]>) -> String {
    let mut command = Command::new(git);
    command.current_dir(repo).args(args).env_clear().envs([
        ("LC_ALL", "C"),
        ("GIT_CONFIG_NOSYSTEM", "1"),
        ("GIT_CONFIG_GLOBAL", "/dev/null"),
        ("GIT_ATTR_NOSYSTEM", "1"),
        ("GIT_ALLOW_PROTOCOL", ""),
        ("GIT_AUTHOR_NAME", "Synthetic Author"),
        ("GIT_AUTHOR_EMAIL", "fixture-author@example.invalid"),
        ("GIT_COMMITTER_NAME", "Synthetic Author"),
        ("GIT_COMMITTER_EMAIL", "fixture-author@example.invalid"),
        ("GIT_AUTHOR_DATE", "2026-01-01T00:00:00Z"),
        ("GIT_COMMITTER_DATE", "2026-01-01T00:00:00Z"),
    ]);
    #[cfg(windows)]
    if let Some(root) = std::env::var_os("SystemRoot") {
        command.env("SystemRoot", root);
    }
    let mut child = command
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    if let Some(input) = input {
        child.stdin.take().unwrap().write_all(input).unwrap();
    }
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "fixture setup failed: {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().into()
}

impl Fixture {
    fn new(format: &str) -> Self {
        let configured = std::env::var_os("ZHIZHI_TEST_GIT");
        let git = find_git(configured.as_deref().map(Path::new), &AtomicBool::new(false))
            .expect("These synthetic fixtures require a compatible Git; set ZHIZHI_TEST_GIT to its trusted absolute path if needed");
        let temp = tempfile::Builder::new()
            .prefix("synthetic git collector ")
            .tempdir()
            .unwrap();
        let repo = temp.path().join("synthetic repo");
        fs::create_dir(&repo).unwrap();
        let fixture = Self { temp, repo, git };
        fixture.git(&[
            "init",
            "--quiet",
            "--template=",
            "--initial-branch=main",
            &format!("--object-format={format}"),
        ]);
        fixture.git(&["config", "core.autocrlf", "false"]);
        fixture
    }

    fn git(&self, args: &[&str]) -> String {
        git_at(&self.git, &self.repo, args, None)
    }

    fn put(&self, path: &str, data: impl AsRef<[u8]>) {
        let path = self.repo.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, data).unwrap();
    }

    fn commit(&self, message: &str) -> String {
        self.git(&["add", "-A"]);
        self.commit_index(message)
    }

    fn commit_index(&self, message: &str) -> String {
        self.git(&[
            "commit",
            "--quiet",
            "--no-gpg-sign",
            "--allow-empty",
            "--allow-empty-message",
            "-m",
            message,
        ]);
        self.git(&["rev-parse", "HEAD"])
    }

    fn preview(&self, from: &str, to: &str) -> Result<Vec<u8>, String> {
        preview(
            &self.git,
            &self.repo,
            from,
            to,
            None,
            &AtomicBool::new(false),
        )
    }
}

fn decoded(bytes: &[u8]) -> Value {
    serde_json::from_slice(bytes).unwrap()
}

#[test]
fn matches_the_shared_typescript_preview_golden() {
    let f = Fixture::new("sha1");
    f.put("README.md", "# Fixture project\n\nFixture README body\n");
    f.put("src/main.txt", "first line\n");
    let from = f.commit("base");
    f.put("src/main.txt", "second line\n");
    f.put("dist/not-in-preview.txt", "synthetic build\n");
    let to = f.commit("Set value\n\nA synthetic note.");
    let preview = preview(
        &f.git,
        &f.repo,
        &from,
        &to,
        Some("Fixture alias"),
        &AtomicBool::new(false),
    )
    .unwrap();
    assert_eq!(
        decoded(&preview),
        decoded(include_bytes!("fixtures/git-preview.json"))
    );
}

#[test]
fn filters_committed_net_changes_and_builds_only_a_minimal_brief() {
    let f = Fixture::new("sha1");
    f.put(
        "README.md",
        "# Synthetic project\n\nDOCUMENT BODY\n```sh\n# not a heading\n```\n## Architecture ###\n",
    );
    f.put("package.json", r#"{"scripts":{"preview":"SCRIPT BODY"},"dependencies":{"@fixture/dep":"DEPENDENCY VALUE"},"devDependencies":{"fixture-tool":"^1.0.0"}}"#);
    f.put(
        ".gitattributes",
        "base-attr.txt -diff\nmode-only.txt -diff\nsrc/** diff=fixture\nlate-binary.txt diff\n",
    );
    f.put("src/app.ts", "const value = \"base\"\n");
    f.put("base-attr.txt", "excluded by base attribute\n");
    f.put("mode-only.txt", "");
    f.put("swap [literal].txt", "old regular file\n");
    f.put("collapse [literal].txt/ok.ts", "independent old child\n");
    f.put("collapse [literal].txt/id_rsa", "excluded old child\n");
    f.put("delete-me.ts", "plain file moved to a filtered path\n");
    let from = f.commit("base message not included");
    f.git(&["tag", "-a", "base", "-m", "tag annotation not included"]);
    f.put("src/app.ts", "INTERMEDIATE ONLY\n");
    let intermediate = f.commit("Intermediate commit\n\nSynthetic body");

    f.put("src/app.ts", "const value = \"<review>&\u{202e}\"\n");
    f.put("app/．ＥＮＶ.local", "synthetic dotenv\n");
    f.put(
        "app/ＮＯＤＥ＿ＭＯＤＵＬＥＳ/vendor.ts",
        "synthetic package\n",
    );
    f.put("dist/bundle.js", "synthetic build\n");
    f.put("pnpm-lock.yaml", "synthetic lockfile\n");
    f.put(".npmrc", "synthetic config\n");
    f.put(
        "nested/service-account.json",
        "synthetic credential filename\n",
    );
    f.put("image．ＰＮＧ", "looks like text\n");
    let mut late_binary = vec![b'A'; 9000];
    late_binary.push(0);
    f.put("late-binary.txt", late_binary);
    f.put("invalid-utf8", [0xff, 0xfe]);
    f.put("base-attr.txt", "still excluded by base attribute\n");
    f.put("nested/end-attr.txt", "excluded by target attribute\n");
    f.put("nested/.gitattributes", "end-attr.txt -diff\n");
    f.put("driver-binary.txt", "text marked as binary by its driver\n");
    f.put(".gitattributes", "mode-only.txt -diff\nsrc/** diff=fixture\nlate-binary.txt diff\ndriver-binary.txt diff=fixture-binary\n");
    fs::remove_file(f.repo.join("swap [literal].txt")).unwrap();
    f.put("swap [literal].txt/ok.ts", "independent regular file\n");
    f.put(
        "swap [literal].txt/id_rsa",
        "cannot leak through ancestor pathspec\n",
    );
    fs::remove_dir_all(f.repo.join("collapse [literal].txt")).unwrap();
    f.put("collapse [literal].txt", "new regular file\n");
    fs::remove_file(f.repo.join("delete-me.ts")).unwrap();
    f.put("nested/.env", "plain file moved to a filtered path\n");
    f.git(&["add", "-A"]);
    f.git(&["update-index", "--chmod=+x", "mode-only.txt"]);
    let symlink = git_at(
        &f.git,
        &f.repo,
        &["hash-object", "-w", "--stdin"],
        Some(b"synthetic-link-target\n"),
    );
    f.git(&[
        "update-index",
        "--add",
        "--cacheinfo",
        &format!("120000,{symlink},fake-symlink"),
    ]);
    f.git(&[
        "update-index",
        "--add",
        "--cacheinfo",
        &format!("160000,{from},fake-submodule"),
    ]);
    let prefix = "Final \"quoted\" \u{1b}[31m ";
    let title = format!("{prefix}{}", "x".repeat(299 - prefix.len()));
    let to = f.commit_index(&format!("{title}😀"));
    f.git(&["config", "diff.external", "synthetic-helper-does-not-exist"]);
    f.git(&[
        "config",
        "diff.fixture.textconv",
        "synthetic-helper-does-not-exist",
    ]);
    f.git(&[
        "config",
        "diff.fixture.command",
        "synthetic-helper-does-not-exist",
    ]);
    f.git(&["config", "diff.fixture-binary.binary", "true"]);
    f.git(&["config", "diff.renames", "true"]);
    f.git(&["config", "log.showSignature", "true"]);
    f.git(&["config", "diff.orderFile", "synthetic no such file"]);
    f.put("README.md", "# Uncommitted heading\n");
    f.put("package.json", r#"{"dependencies":{"local-only":"1"}}"#);
    f.put("src/app.ts", "not an endpoint\n");
    f.put(".gitattributes", "* -diff\n");
    f.git(&["add", ".gitattributes"]);

    let cancel = AtomicBool::new(false);
    let commits = recent_commits(&f.git, &f.repo, &cancel).unwrap();
    assert_eq!(
        commits
            .iter()
            .map(|commit| commit.id.as_str())
            .collect::<Vec<_>>(),
        [&to[..], &intermediate[..], &from[..]]
    );
    assert_eq!(commits[1].subject, "Intermediate commit");

    let records_before =
        ["HEAD", "index", "config"].map(|file| fs::read(f.repo.join(".git").join(file)).unwrap());
    let bytes = preview(
        &f.git,
        &f.repo,
        "base",
        "HEAD",
        Some(" Synthetic alias "),
        &cancel,
    )
    .unwrap();
    let json = decoded(&bytes);
    assert_eq!(json.as_object().unwrap().len(), 5);
    assert_eq!(json["repoLabel"], "Synthetic alias");
    assert_eq!(json["commitRange"], format!("{from}..{to}").as_str());
    assert_eq!(
        json["commitMessages"],
        serde_json::json!([title, "Intermediate commit\n\nSynthetic body"])
    );
    let raw = std::str::from_utf8(&bytes).unwrap();
    assert!(
        raw.contains("\\u001b")
            && raw.contains("\\u202e")
            && raw.contains("\\u003creview\\u003e\\u0026")
    );
    assert!(!raw.contains("fixture-author@example.invalid") && !raw.contains("tag annotation"));
    assert!(bytes.len() <= 256 * 1024);
    let diff = json["filteredDiff"].as_str().unwrap();
    for expected in [
        "diff --git a/src/app.ts b/src/app.ts",
        "+const value",
        "-old regular file",
        "+independent regular file",
        "-independent old child",
        "+new regular file",
        "-plain file moved",
    ] {
        assert!(diff.contains(expected), "{expected}");
    }
    for omitted in [
        "dotenv",
        "synthetic package",
        "dist/",
        "pnpm-lock",
        ".npmrc",
        "service-account",
        "image",
        "binary",
        "invalid-utf8",
        "base-attr.txt",
        "end-attr.txt",
        "mode-only.txt",
        "id_rsa",
        "fake-symlink",
        "fake-submodule",
        "INTERMEDIATE ONLY",
        "not an endpoint",
        "rename from",
    ] {
        assert!(!diff.contains(omitted), "{omitted}");
    }
    let brief = json["projectBrief"].as_str().unwrap();
    for expected in [
        "src/",
        "Synthetic project",
        "Architecture",
        "@fixture/dep",
        "fixture-tool",
    ] {
        assert!(brief.contains(expected), "{expected}");
    }
    for omitted in [
        "DOCUMENT BODY",
        "not a heading",
        "SCRIPT BODY",
        "DEPENDENCY VALUE",
        "Uncommitted",
        "local-only",
        ".npmrc",
        "pnpm-lock",
        "fake-symlink",
        "fake-submodule",
        "dist/",
    ] {
        assert!(!brief.contains(omitted), "{omitted}");
    }
    assert_eq!(
        records_before,
        ["HEAD", "index", "config"].map(|file| fs::read(f.repo.join(".git").join(file)).unwrap())
    );
}

#[test]
fn rejects_invalid_ambiguous_and_unrelated_revisions() {
    let f = Fixture::new("sha1");
    let base = f.commit("base");
    f.put("change.txt", "main branch\n");
    let head = f.commit("main");
    let blob = f.git(&["rev-parse", "HEAD:change.txt"]);
    f.git(&["branch", "ambiguous", &head]);
    f.git(&["tag", "ambiguous", &base]);
    f.git(&["switch", "--quiet", "-c", "side", &base]);
    f.put("side.txt", "side branch\n");
    let side = f.commit("side");
    for from in [
        &blob[..],
        "ambiguous",
        "missing",
        "--help",
        "HEAD:change.txt",
        "@{-1}",
        "HEAD@{upstream}",
        "HEAD~..HEAD",
    ] {
        assert!(
            f.preview(from, &head)
                .unwrap_err()
                .contains("single existing commit"),
            "{from}"
        );
    }
    assert!(f
        .preview(&base, &base)
        .unwrap_err()
        .contains("two different commits"));
    assert!(f.preview(&head, &base).unwrap_err().contains("ancestor"));
    assert!(f.preview(&head, &side).unwrap_err().contains("ancestor"));
    assert!(f.preview("HEAD", &head).unwrap_err().contains("ancestor"));
}

#[test]
fn sha256_and_linked_worktree_and_bare_repository() {
    let f = Fixture::new("sha256");
    let from = f.commit("base");
    f.put("source.txt", "selected change\n");
    let to = f.commit("");
    let worktree = f.temp.path().join("linked worktree");
    f.git(&[
        "worktree",
        "add",
        "--quiet",
        "--detach",
        worktree.to_str().unwrap(),
        &to,
    ]);
    let cancel = AtomicBool::new(false);
    let data = decoded(&preview(&f.git, &worktree, "HEAD~1", &to[..12], None, &cancel).unwrap());
    assert_eq!(data["repoLabel"], "linked worktree");
    assert_eq!(data["commitRange"], format!("{from}..{to}").as_str());
    assert_eq!(data["commitMessages"], serde_json::json!([""]));
    assert_eq!(from.len(), 64);
    assert_eq!(to.len(), 64);
    assert!(recent_commits(&f.git, &worktree, &cancel).unwrap()[0]
        .subject
        .is_empty());
    fs::create_dir(worktree.join("child")).unwrap();
    assert!(recent_commits(&f.git, &worktree.join("child"), &cancel).is_err());

    // Repurpose the fixture's object database as a bare repo without performing a clone or a fetch.
    f.git(&["config", "core.bare", "true"]);
    let bare = f.repo.join(".git");
    assert_eq!(recent_commits(&f.git, &bare, &cancel).unwrap()[0].id, to);
    let data =
        decoded(&preview(&f.git, &bare, &from, &to, Some("Synthetic bare"), &cancel).unwrap());
    assert_eq!(data["repoLabel"], "Synthetic bare");
    assert!(data["filteredDiff"]
        .as_str()
        .unwrap()
        .contains("+selected change"));
}

#[test]
fn refuses_shallow_and_missing_objects_without_fetching() {
    let f = Fixture::new("sha1");
    let from = f.commit("base");
    f.put("source.txt", "selected change\n");
    f.put(".gitattributes", "source.txt diff\n");
    let to = f.commit("target");
    let git_dir = f.repo.join(".git");
    fs::write(git_dir.join("shallow"), format!("{to}\n")).unwrap();
    assert!(f
        .preview(&from, &to)
        .unwrap_err()
        .contains("Shallow history"));
    assert!(recent_commits(&f.git, &f.repo, &AtomicBool::new(false))
        .unwrap_err()
        .contains("Shallow history"));
    fs::remove_file(git_dir.join("shallow")).unwrap();
    f.git(&["config", "remote.fixture.promisor", "true"]);
    f.git(&[
        "config",
        "remote.fixture.url",
        "synthetic-nonexistent-remote",
    ]);
    f.git(&["config", "remote.fixture.partialclonefilter", "blob:none"]);

    for path in ["source.txt", ".gitattributes"] {
        let blob = f.git(&["rev-parse", &format!("HEAD:{path}")]);
        let loose = git_dir.join("objects").join(&blob[..2]).join(&blob[2..]);
        let content = fs::read(&loose).unwrap();
        fs::remove_file(&loose).unwrap();
        assert!(f
            .preview(&from, &to)
            .unwrap_err()
            .contains("local diff blobs"));
        assert!(!loose.exists() && !git_dir.join("FETCH_HEAD").exists());
        fs::write(loose, content).unwrap();
    }
    fs::create_dir_all(git_dir.join("info")).unwrap();
    fs::write(git_dir.join("info/attributes"), "* diff\n").unwrap();
    assert!(f.preview(&from, &to).unwrap_err().contains("override"));
}

#[test]
fn accepts_sixty_commits_and_rejects_sixty_one() {
    let f = Fixture::new("sha1");
    let from = f.commit("base");
    f.put("source.txt", "one net change\n");
    let mut to = f.commit("first");
    let tree = f.git(&["rev-parse", "HEAD^{tree}"]);
    for _ in 1..60 {
        to = f.git(&["commit-tree", &tree, "-p", &to, "-m", "synthetic commit"]);
    }
    let data = decoded(&f.preview(&from, &to).unwrap());
    assert_eq!(data["commitMessages"].as_array().unwrap().len(), 60);
    let excessive = f.git(&["commit-tree", &tree, "-p", &to, "-m", "overflow"]);
    assert!(f
        .preview(&from, &excessive)
        .unwrap_err()
        .contains("exceeds 60 commits"));
}

#[test]
fn rejects_empty_filtered_patches_oversized_output_and_cancelled_requests() {
    let f = Fixture::new("sha1");
    let from = f.commit("base");
    f.put(".env", "synthetic excluded content\n");
    let excluded = f.commit("excluded only");
    assert!(f
        .preview(&from, &excluded)
        .unwrap_err()
        .contains("No reviewable text changes"));
    f.put("large.txt", format!("{}\n", "x".repeat(96_000)));
    let large = f.commit("large");
    assert!(f
        .preview(&excluded, &large)
        .unwrap_err()
        .contains("filtered diff is too large"));
    f.put("expands-in-json.txt", format!("{}\n", "<".repeat(50_000)));
    let escaped = f.commit("escaping adds bytes");
    assert!(f
        .preview(&large, &escaped)
        .unwrap_err()
        .contains("JSON preview exceeds the byte limit"));
    let cancel = AtomicBool::new(true);
    assert!(preview(&f.git, &f.repo, &large, &escaped, None, &cancel)
        .unwrap_err()
        .contains("cancelled"));
    assert!(recent_commits(&f.git, &f.repo, &cancel)
        .unwrap_err()
        .contains("cancelled"));
    assert!(find_git(Some(Path::new("git")), &AtomicBool::new(false)).is_err());
    assert!(find_git(Some(&f.git), &cancel)
        .unwrap_err()
        .contains("cancelled"));
    assert!(validate_repo_label(&format!("zzpat_{}", "x".repeat(43))).is_err());
}
