use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use tauri::State;

// ---- Feature modules (one per work stream; keep alphabetical) ----
mod cleanup;
mod clone;
mod compare;
mod ai;
mod gh;
mod hub;
mod maintenance;
mod manage;
mod operation;
mod queries;
mod rebase;
mod watch;
mod workspace;
#[cfg(test)]
mod test_support;

struct AppState {
    repo_root: Mutex<PathBuf>,
    /// Set while a clone runs; `cancel_clone` flips it.
    clone_cancel: Mutex<Option<std::sync::Arc<std::sync::atomic::AtomicBool>>>,
    /// Watches the open repository; replaced when another one opens.
    watcher: Mutex<Option<watch::RepoWatcher>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStatus {
    path: String,
    index: String,
    worktree: String,
    group: FileGroup,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FileGroup {
    Staged,
    Unstaged,
    Untracked,
    Conflicted,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Branch {
    name: String,
    current: bool,
    upstream: Option<String>,
    upstream_gone: bool,
    ahead: u32,  // vs upstream; 0 when there is no upstream
    behind: u32, // vs upstream
    last_commit_unix: i64,
    last_commit_relative: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StashEntry {
    name: String,
    message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Worktree {
    path: String,
    head: String,
    branch: Option<String>,
    detached: bool,
    bare: bool,
    current: bool,
    main: bool,
    locked: bool,
    lock_reason: Option<String>,
    prunable: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryState {
    root: String,
    git_dir: String,
    current_branch: Option<String>,
    head: String,
    merging: bool,
    rebasing: bool,
    cherry_picking: bool,
    reverting: bool,
    /// The operation the repository is paused in (see `operation::Markers::operation`).
    operation: Option<operation::Operation>,
    files: Vec<FileStatus>,
    branches: Vec<Branch>,
    remotes: Vec<String>,
    remote_urls: std::collections::BTreeMap<String, String>,
    remote_branches: Vec<String>,
    tags: Vec<String>,
    worktrees: Vec<Worktree>,
    stashes: Vec<StashEntry>,
    user_name: Option<String>,
    user_email: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitNode {
    hash: String,
    short_hash: String,
    parents: Vec<String>,
    refs: Vec<String>,
    author: String,
    email: String,
    timestamp: i64,
    relative_date: String,
    subject: String,
    body_summary: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitGraph {
    commits: Vec<CommitNode>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitFileChange {
    status: String,
    path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetail {
    hash: String,
    short_hash: String,
    parents: Vec<String>,
    refs: Vec<String>,
    author: String,
    email: String,
    date: String,
    relative_date: String,
    subject: String,
    body: String,
    files: Vec<CommitFileChange>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitAction {
    kind: String,
    path: Option<String>,
    message: Option<String>,
    branch: Option<String>,
    target: Option<String>,
    remote: Option<String>,
    mode: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitResult {
    ok: bool,
    stdout: String,
    stderr: String,
    code: i32,
    refresh: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictFile {
    path: String,
    base: Option<String>,
    ours: Option<String>,
    theirs: Option<String>,
    working: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    path: String,
    staged: bool,
    diff: String,
    binary: bool,
}

#[tauri::command(async)]
fn get_repository_state(state: State<'_, AppState>) -> Result<RepositoryState, String> {
    let root = active_repo(&state)?;
    repository_state(&root)
}

/// The repository's own git directory. In a linked worktree `.git` is a file
/// pointing at `<main>/.git/worktrees/<name>`, which is where that worktree's
/// MERGE_HEAD and rebase state live, so `root.join(".git")` is wrong there.
pub(crate) fn git_dir(root: &Path) -> PathBuf {
    git_optional(root, &["rev-parse", "--absolute-git-dir"])
        .ok()
        .flatten()
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join(".git"))
}

/// Working-tree status plus the in-progress merge/rebase flags: the part of
/// the state that changes on every save, refreshed on its own when only the
/// working tree changed.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeStatus {
    current_branch: Option<String>,
    head: String,
    merging: bool,
    rebasing: bool,
    cherry_picking: bool,
    reverting: bool,
    operation: Option<operation::Operation>,
    files: Vec<FileStatus>,
}

#[tauri::command(async)]
fn get_worktree_status(state: State<'_, AppState>) -> Result<WorktreeStatus, String> {
    let root = active_repo(&state)?;
    worktree_status(&root, &git_dir(&root))
}

fn worktree_status(root: &Path, git_dir: &Path) -> Result<WorktreeStatus, String> {
    // One `status --branch` call yields the branch, HEAD and every file.
    // --no-optional-locks: don't rewrite the index's stat cache. A read that
    // writes would wake the file watcher and refresh forever.
    let out = git(root, &["--no-optional-locks", "status", "--porcelain=v2", "--branch"])?;
    let mut current_branch = None;
    let mut head = "unborn".to_string();
    for line in out.lines() {
        if let Some(name) = line.strip_prefix("# branch.head ") {
            current_branch = (name != "(detached)").then(|| name.to_string());
        } else if let Some(oid) = line.strip_prefix("# branch.oid ") {
            if oid != "(initial)" {
                head = oid.chars().take(7).collect();
            }
        }
    }
    let markers = operation::markers(git_dir);
    Ok(WorktreeStatus {
        current_branch,
        head,
        merging: markers.merge,
        rebasing: markers.rebase,
        cherry_picking: markers.cherry_pick,
        reverting: markers.revert,
        operation: markers.operation(),
        files: parse_status(&out),
    })
}

/// Branches, remote branches and tags from a single `for-each-ref`.
struct Refs {
    branches: Vec<Branch>,
    remote_branches: Vec<String>,
    tags: Vec<String>,
}

const REFS_FORMAT: &str = "--format=%(refname)%09%(HEAD)%09%(refname:lstrip=2)%09%(upstream:short)%09%(upstream:track,nobracket)%09%(committerdate:unix)%09%(committerdate:relative)%09%(creatordate:unix)";

fn parse_refs(out: &str) -> Refs {
    let mut branch_lines = Vec::new();
    let mut remote_branches = Vec::new();
    let mut tags: Vec<(i64, String)> = Vec::new();
    for line in out.lines() {
        let Some((refname, rest)) = line.split_once('\t') else {
            continue;
        };
        let fields: Vec<&str> = rest.split('\t').collect();
        if fields.len() < 7 {
            continue;
        }
        if refname.starts_with("refs/heads/") {
            // parse_branches reads `git branch --format` lines: the same
            // fields minus the refname and creator date.
            branch_lines.push(fields[..6].join("\t"));
        } else if refname.starts_with("refs/remotes/") {
            if !fields[1].ends_with("/HEAD") {
                remote_branches.push(fields[1].to_string());
            }
        } else if refname.starts_with("refs/tags/") {
            tags.push((fields[6].trim().parse().unwrap_or(0), fields[1].to_string()));
        }
    }
    // Newest tag first, as `git tag --sort=-creatordate` listed them.
    tags.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    Refs {
        branches: parse_branches(&branch_lines.join("\n")),
        remote_branches,
        tags: tags.into_iter().map(|(_, name)| name).collect(),
    }
}

pub(crate) fn joined<T>(handle: std::thread::ScopedJoinHandle<'_, Result<T, String>>) -> Result<T, String> {
    handle.join().map_err(|_| "git worker panicked".to_string())?
}

fn remote_names(remote_v: &str) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for line in remote_v.lines() {
        if let Some((name, _)) = line.split_once('\t') {
            if !names.iter().any(|existing| existing == name) {
                names.push(name.to_string());
            }
        }
    }
    names
}

fn repository_state(root: &Path) -> Result<RepositoryState, String> {
    let git_dir = git_dir(root);
    // The reads are independent, so run them side by side: a refresh costs
    // one git round trip of latency instead of one per query.
    let (status, refs, remote_v, worktrees, stashes, identity) = std::thread::scope(|scope| {
        let status = scope.spawn(|| worktree_status(root, &git_dir));
        let refs = scope.spawn(|| git(root, &["for-each-ref", REFS_FORMAT, "refs/heads", "refs/remotes", "refs/tags"]));
        let remote_v = scope.spawn(|| git(root, &["remote", "-v"]));
        let worktrees = scope.spawn(|| git(root, &["worktree", "list", "--porcelain"]));
        let stashes = scope.spawn(|| git(root, &["stash", "list"]));
        let identity = scope.spawn(|| git_optional(root, &["config", "--get-regexp", "^user\\.(name|email)$"]));
        Ok::<_, String>((
            joined(status)?,
            joined(refs)?,
            joined(remote_v)?,
            joined(worktrees)?,
            joined(stashes)?,
            joined(identity)?,
        ))
    })?;
    let refs = parse_refs(&refs);
    let identity = identity.unwrap_or_default();
    // --get-regexp lists every scope (system, global, local); the last one wins.
    let config_value = |key: &str| {
        identity
            .lines()
            .rev()
            .find_map(|line| line.strip_prefix(key).map(|value| value.trim().to_string()))
            .filter(|value| !value.is_empty())
    };

    Ok(RepositoryState {
        root: root.display().to_string(),
        git_dir: git_dir.display().to_string(),
        current_branch: status.current_branch,
        head: status.head,
        merging: status.merging,
        rebasing: status.rebasing,
        cherry_picking: status.cherry_picking,
        reverting: status.reverting,
        operation: status.operation,
        files: status.files,
        branches: refs.branches,
        remotes: remote_names(&remote_v),
        remote_urls: parse_remote_urls(&remote_v),
        remote_branches: refs.remote_branches,
        tags: refs.tags,
        worktrees: parse_worktrees(&worktrees, root),
        stashes: parse_stashes(&stashes),
        user_name: config_value("user.name "),
        user_email: config_value("user.email "),
    })
}

#[tauri::command(async)]
fn get_commit_graph(state: State<'_, AppState>, limit: usize, skip: Option<usize>) -> Result<CommitGraph, String> {
    let root = active_repo(&state)?;
    commit_graph_page(&root, limit, skip.unwrap_or(0))
}

/// Shared by the graph, compare and rebase logs so `parse_commit_graph` reads all three.
const COMMIT_LOG_FORMAT: &str = "%H%x1f%P%x1f%D%x1f%an%x1f%ae%x1f%ct%x1f%ar%x1f%s%x1f%b%x1e";

#[cfg(test)]
fn commit_graph(root: &Path, limit: usize) -> Result<CommitGraph, String> {
    commit_graph_page(root, limit, 0)
}

/// Upper bound on one page. The UI pages in as you scroll and, on refresh,
/// re-reads everything already loaded in one call, so this caps how much
/// history a single refresh can carry (~430 bytes of IPC JSON per commit).
const GRAPH_PAGE_MAX: usize = 20_000;

/// One page of the graph: `limit` commits after skipping the newest `skip`.
/// Pages line up because the order (--date-order over --all) is stable.
fn commit_graph_page(root: &Path, limit: usize, skip: usize) -> Result<CommitGraph, String> {
    let limit = limit.clamp(1, GRAPH_PAGE_MAX).to_string();
    let skip = format!("--skip={skip}");
    let format_arg = format!("--format={COMMIT_LOG_FORMAT}");
    // Exclude refs/stash: its synthetic two/three-parent commits render as bogus merges.
    // --date-order, not --topo-order: topo order runs each branch's commits
    // together, so parallel work stacks up branch by branch instead of
    // interleaving by when it happened.
    let out = git(
        root,
        &[
            "log",
            "--exclude=refs/stash",
            "--all",
            "--date-order",
            &format_arg,
            &skip,
            "-n",
            &limit,
        ],
    )?;

    Ok(CommitGraph {
        commits: parse_commit_graph(&out),
    })
}

#[tauri::command(async)]
fn get_commit_detail(state: State<'_, AppState>, hash: String) -> Result<CommitDetail, String> {
    let root = active_repo(&state)?;
    commit_detail(&root, &hash)
}

fn commit_detail(root: &Path, hash: &str) -> Result<CommitDetail, String> {
    validate_ref_arg(hash)?;
    let meta = git(
        root,
        &[
            "show",
            "--no-patch",
            // "10/09/2026 @ 11:42", in the viewer's time zone.
            "--date=format-local:%d/%m/%Y @ %H:%M",
            "--format=%H%x1f%P%x1f%D%x1f%an%x1f%ae%x1f%ad%x1f%ar%x1f%s%x1f%b",
            hash,
        ],
    )?;
    let fields: Vec<&str> = meta.split('\u{1f}').collect();
    if fields.len() != 9 {
        return Err("unable to parse commit metadata".to_string());
    }

    let parents: Vec<String> = fields[1]
        .split_whitespace()
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
        .collect();

    // `git show --name-status` prints nothing for merge commits, so diff
    // against the first parent explicitly; root commits keep `git show`.
    let name_status = if let Some(parent) = parents.first() {
        git(root, &["diff", "--name-status", parent, hash])?
    } else {
        git(root, &["show", "--name-status", "--format=", hash])?
    };

    Ok(CommitDetail {
        hash: fields[0].to_string(),
        short_hash: fields[0].chars().take(8).collect(),
        parents,
        refs: fields[2]
            .split(',')
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned)
            .collect(),
        author: fields[3].to_string(),
        email: fields[4].to_string(),
        date: fields[5].to_string(),
        relative_date: fields[6].to_string(),
        subject: fields[7].to_string(),
        body: fields[8].trim().to_string(),
        files: parse_name_status(&name_status),
    })
}

#[tauri::command(async)]
fn get_commit_tree(state: State<'_, AppState>, hash: String) -> Result<Vec<String>, String> {
    let root = active_repo(&state)?;
    commit_tree(&root, &hash)
}

/// Every file in the commit's tree, for the detail panel's "View all files".
fn commit_tree(root: &Path, hash: &str) -> Result<Vec<String>, String> {
    validate_ref_arg(hash)?;
    let out = git(root, &["ls-tree", "-r", "-z", "--name-only", hash])?;
    Ok(out
        .split('\0')
        .map(|path| path.trim_matches('\n'))
        .filter(|path| !path.is_empty())
        .map(ToOwned::to_owned)
        .collect())
}

#[tauri::command(async)]
fn get_commit_file_diff(
    state: State<'_, AppState>,
    hash: String,
    path: String,
) -> Result<FileDiff, String> {
    let root = active_repo(&state)?;
    commit_file_diff(&root, &hash, path)
}

fn commit_file_diff(root: &Path, hash: &str, path: String) -> Result<FileDiff, String> {
    validate_ref_arg(hash)?;
    validate_repo_relative_path(&path)?;

    // Diff against the first parent so merge commits show real hunks;
    // `git show` alone suppresses merge diffs. Root commits have no parent.
    let parent = git_optional(root, &["rev-parse", &format!("{hash}^")])?;
    let diff = if let Some(parent) = parent {
        git_optional(root, &["diff", &parent, hash, "--", &path])?.unwrap_or_default()
    } else {
        git_optional(root, &["show", "--format=", hash, "--", &path])?.unwrap_or_default()
    };

    Ok(FileDiff {
        path,
        staged: false,
        binary: diff.contains("Binary files") || diff.contains("GIT binary patch"),
        diff,
    })
}

#[tauri::command(async)]
fn run_git_action(state: State<'_, AppState>, action: GitAction) -> Result<GitResult, String> {
    let root = active_repo(&state)?;
    run_action(&root, &action)
}

fn run_action(root: &Path, action: &GitAction) -> Result<GitResult, String> {
    if matches!(action.kind.as_str(), "worktreeRemove" | "worktreeRemoveForce") {
        let target = Path::new(action.path.as_deref().unwrap_or_default());
        if canonical_or_self(root) == canonical_or_self(target) {
            return Err(
                "cannot remove the worktree that is currently open; switch to another worktree first"
                    .to_string(),
            );
        }
    }
    if let Some(result) = manage::run_extended(root, action)? {
        return Ok(result);
    }
    let args = action_args(action)?;
    if matches!(action.kind.as_str(), "pull" | "pullMerge" | "pullRebase") {
        return pull(root, &args);
    }
    if let Some(input) = action_stdin(action) {
        return Ok(run_git_with_stdin(root, &args, &input));
    }
    // No terminal is attached, so `merge --continue` / `rebase --continue`
    // would otherwise try to launch an editor: for `merge --continue` to
    // confirm the merge commit message, and for `rebase --continue` on any
    // step that needs one (a reword, or a squash's combined message left
    // mid-sequence by a conflict). An env var beats an inherited
    // `GIT_EDITOR`, which `-c core.editor=true` (kept on mergeContinue's own
    // args below) does not override.
    if action.kind == "rebaseSkip" {
        // The skipped step's reword/squash-message amend must not run on
        // whatever commit HEAD is after the skip.
        rebase::drop_amend_for_skipped_step(root)?;
    }
    if runs_without_editor(&action.kind) {
        return Ok(run_git_env(root, &args, &[("GIT_EDITOR", "true")]));
    }
    Ok(run_git(root, &args))
}

/// Action kinds that continue a paused sequence and so may commit (and want
/// a message for) the next step. A skip continues the sequence too, and a
/// sequence started with `-e` would otherwise ask for an editor.
fn runs_without_editor(kind: &str) -> bool {
    matches!(
        kind,
        "mergeContinue"
            | "rebaseContinue"
            | "rebaseSkip"
            | "cherryPickContinue"
            | "cherryPickSkip"
            | "revertContinue"
            | "revertSkip"
            | "amContinue"
            | "amSkip"
    )
}

/// Pull as two steps, fetch then merge (or rebase), instead of `git pull`:
/// a failed fetch is reported as a fetch failure with nothing merged, and the
/// merge step names exactly what it integrates.
/// - With an upstream, fetch the upstream's remote and integrate the upstream
///   (an upstream on the local repository, remote ".", skips the fetch).
/// - Without one, fetch `remote` and integrate `remote/<branch>` when it
///   exists, then track it from now on, as `push -u` would.
/// `args` is `["pull", <flag>, <remote>]`; the flag picks the mode.
fn pull(root: &Path, args: &[&str]) -> Result<GitResult, String> {
    let (flag, remote) = (args[1], args[2]);
    let Some(branch) = git_optional(root, &["symbolic-ref", "--quiet", "--short", "HEAD"])? else {
        return Ok(command_error("cannot pull with a detached HEAD; check out a branch first"));
    };
    let upstream = git_optional(root, &["rev-parse", "--symbolic-full-name", "@{upstream}"])?;
    let fetch_remote = match &upstream {
        Some(_) => git_optional(root, &["config", "--get", &format!("branch.{branch}.remote")])?
            .unwrap_or_else(|| remote.to_string()),
        None => remote.to_string(),
    };

    let mut fetched = String::new();
    if fetch_remote != "." {
        let fetch = run_git(root, &["fetch", "--", &fetch_remote]);
        if !fetch.ok {
            return Ok(GitResult {
                stderr: format!("Fetching from {fetch_remote} failed, so nothing was merged.\n{}", fetch.stderr.trim()),
                ..fetch
            });
        }
        fetched = fetch.stderr.trim().to_string();
    }

    let target = match &upstream {
        Some(full) => full.clone(),
        None => {
            let remote_ref = format!("refs/remotes/{remote}/{branch}");
            if git_optional(root, &["rev-parse", "--verify", "--quiet", &remote_ref])?.is_none() {
                return Ok(command_error(format!(
                    "'{branch}' has no upstream and {remote} has no branch named '{branch}'; push the branch first"
                )));
            }
            remote_ref
        }
    };

    let mut result = match flag {
        "--ff-only" => run_git(root, &["merge", "--ff-only", &target]),
        "--no-rebase" => run_git(root, &["merge", "--no-edit", &target]),
        // `git rebase` with no argument rebases onto the upstream using its
        // fork point, as `pull --rebase` does; name the target only when
        // there is no upstream to fall back on.
        "--rebase" if upstream.is_some() => run_git(root, &["rebase"]),
        "--rebase" => run_git(root, &["rebase", &target]),
        other => return Err(format!("unsupported pull mode: {other}")),
    };
    if !fetched.is_empty() {
        result.stdout = format!("{fetched}\n{}", result.stdout);
    }
    if result.ok && upstream.is_none() {
        let upstream = format!("{remote}/{branch}");
        run_git(root, &["branch", &format!("--set-upstream-to={upstream}")]);
    }
    Ok(result)
}

fn canonical_or_self(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

#[tauri::command(async)]
fn get_conflict_file(state: State<'_, AppState>, path: String) -> Result<ConflictFile, String> {
    let root = active_repo(&state)?;
    conflict_file(&root, path)
}

fn conflict_file(root: &Path, path: String) -> Result<ConflictFile, String> {
    validate_repo_relative_path(&path)?;
    let working = fs::read_to_string(root.join(&path)).map_err(|err| err.to_string())?;

    Ok(ConflictFile {
        path: path.clone(),
        base: git_optional(root, &["show", &format!(":1:{path}")])?,
        ours: git_optional(root, &["show", &format!(":2:{path}")])?,
        theirs: git_optional(root, &["show", &format!(":3:{path}")])?,
        working,
    })
}

#[tauri::command(async)]
fn get_file_diff(state: State<'_, AppState>, path: String, staged: bool) -> Result<FileDiff, String> {
    let root = active_repo(&state)?;
    file_diff(&root, path, staged)
}

fn file_diff(root: &Path, path: String, staged: bool) -> Result<FileDiff, String> {
    validate_repo_relative_path(&path)?;
    let diff = if staged {
        git_optional(root, &["diff", "--cached", "--", &path])?.unwrap_or_default()
    } else {
        git_optional(root, &["diff", "--", &path])?.unwrap_or_default()
    };

    let diff = if diff.is_empty() && !staged && root.join(&path).is_file() {
        render_untracked_file_diff(root, &path)?
    } else {
        diff
    };

    Ok(FileDiff {
        path,
        staged,
        binary: diff.contains("Binary files") || diff.contains("GIT binary patch"),
        diff,
    })
}

#[tauri::command(async)]
fn get_file_content(state: State<'_, AppState>, path: String, staged: bool) -> Result<String, String> {
    let root = active_repo(&state)?;
    file_content(&root, path, staged)
}

fn file_content(root: &Path, path: String, staged: bool) -> Result<String, String> {
    validate_repo_relative_path(&path)?;
    if staged {
        git_optional(root, &["show", &format!(":{path}")])
            .map(|content| content.unwrap_or_default())
    } else {
        fs::read_to_string(root.join(path)).map_err(|err| err.to_string())
    }
}

#[tauri::command(async)]
fn get_file_blame(state: State<'_, AppState>, path: String) -> Result<String, String> {
    let root = active_repo(&state)?;
    file_blame(&root, &path)
}

fn file_blame(root: &Path, path: &str) -> Result<String, String> {
    validate_repo_relative_path(path)?;
    git(root, &["blame", "--date=short", "--", path])
}

#[tauri::command(async)]
fn get_file_history(state: State<'_, AppState>, path: String) -> Result<String, String> {
    let root = active_repo(&state)?;
    file_history(&root, &path)
}

fn file_history(root: &Path, path: &str) -> Result<String, String> {
    validate_repo_relative_path(path)?;
    git(
        root,
        &[
            "log",
            "--date=relative",
            "--format=%h  %ar  %an  %s",
            "--",
            path,
        ],
    )
}

#[tauri::command(async)]
fn apply_hunk(state: State<'_, AppState>, patch: String, mode: String) -> Result<GitResult, String> {
    let root = active_repo(&state)?;
    apply_hunk_patch(&root, &patch, &mode)
}

fn hunk_args(mode: &str) -> Result<Vec<&'static str>, String> {
    match mode {
        "stage" => Ok(vec!["apply", "--cached", "-"]),
        "unstage" => Ok(vec!["apply", "--cached", "--reverse", "-"]),
        "discard" => Ok(vec!["apply", "--reverse", "-"]),
        other => Err(format!("unsupported hunk mode: {other}")),
    }
}

fn apply_hunk_patch(root: &Path, patch: &str, mode: &str) -> Result<GitResult, String> {
    let args = hunk_args(mode)?;
    Ok(run_git_with_stdin(root, &args, patch))
}

#[tauri::command(async)]
fn set_repository_path(state: State<'_, AppState>, path: String) -> Result<RepositoryState, String> {
    let root = discover_repo_root(Path::new(&path))?;
    open_root(&state, root)
}

/// Makes `root` the open repository: reads its state first, and only stores the root
/// once that read succeeded, so a failed open leaves the previous repository active.
pub(crate) fn open_root(state: &State<'_, AppState>, root: PathBuf) -> Result<RepositoryState, String> {
    let repository = commit_root(&state.repo_root, root.clone())?;
    maintenance::start(&root);
    Ok(repository)
}

/// The decision inside `open_root`, apart from Tauri's `State` so tests can drive it.
fn commit_root(slot: &Mutex<PathBuf>, root: PathBuf) -> Result<RepositoryState, String> {
    let repository = repository_state(&root)?;
    *slot.lock().map_err(|_| "repository state lock is poisoned".to_string())? = root;
    Ok(repository)
}

#[tauri::command(async)]
fn open_terminal(state: State<'_, AppState>) -> Result<GitResult, String> {
    let root = active_repo(&state)?;
    Ok(run_command(
        Command::new("open")
            .args(["-a", "Terminal"])
            .arg(&root)
            .current_dir(&root),
        true,
    ))
}

#[tauri::command(async)]
fn pick_repository_folder(prompt: Option<String>) -> Result<Option<String>, String> {
    let prompt = prompt.unwrap_or_else(|| "Select a repository folder".to_string());
    // Passed as an argv item rather than spliced into the script, so the
    // prompt text never needs AppleScript escaping.
    let result = run_command(
        Command::new("osascript").args([
            "-e",
            "on run argv\ntry\nset chosenFolder to choose folder with prompt (item 1 of argv)\nreturn POSIX path of chosenFolder\non error number -128\nreturn \"\"\nend try\nend run",
            &prompt,
        ]),
        false,
    );

    if result.ok {
        let path = result.stdout.trim();
        Ok((!path.is_empty()).then_some(path.to_string()))
    } else if result.stderr.contains("User canceled.") || result.code == -128 {
        Ok(None)
    } else {
        Err(if result.stderr.trim().is_empty() {
            "unable to open folder picker".to_string()
        } else {
            result.stderr
        })
    }
}

#[tauri::command(async)]
fn create_repository(state: State<'_, AppState>, path: String) -> Result<RepositoryState, String> {
    let root = PathBuf::from(path);
    fs::create_dir_all(&root).map_err(|err| err.to_string())?;
    let result = run_git(&root, &["init"]);
    if !result.ok {
        return Err(result.stderr);
    }
    let root = discover_repo_root(&root)?;
    open_root(&state, root)
}

#[tauri::command(async)]
fn save_conflict_resolution(
    state: State<'_, AppState>,
    path: String,
    content: String,
) -> Result<GitResult, String> {
    let root = active_repo(&state)?;
    validate_repo_relative_path(&path)?;
    fs::write(root.join(path), content).map_err(|err| err.to_string())?;
    Ok(GitResult {
        ok: true,
        stdout: String::new(),
        stderr: String::new(),
        code: 0,
        refresh: true,
    })
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(AppState {
            // No repository until the UI opens one: a build-time default would
            // point every installed copy at the build machine's checkout.
            repo_root: Mutex::new(PathBuf::new()),
            clone_cancel: Mutex::new(None),
            watcher: Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![
            get_repository_state,
            get_worktree_status,
            home_dir,
            get_commit_graph,
            get_commit_detail,
            get_commit_tree,
            get_commit_file_diff,
            run_git_action,
            set_repository_path,
            open_terminal,
            pick_repository_folder,
            create_repository,
            apply_hunk,
            get_file_diff,
            get_file_content,
            get_file_blame,
            get_file_history,
            get_conflict_file,
            save_conflict_resolution,
            // ---- stream commands (stubs land in Stage 0; bodies per stream) ----
            cleanup::get_branch_cleanup,
            clone::clone_repository,
            clone::cancel_clone,
            clone::inspect_clone_target,
            clone::existing_checkouts,
            clone::list_remote_branches,
            compare::get_ref_compare,
            compare::get_ref_file_diff,
            gh::gh_status,
            gh::gh_repo_list,
            gh::gh_repo_parent,
            rebase::get_rebase_plan,
            rebase::run_interactive_rebase,
            watch::watch_repository,
            queries::check_conflicts,
            queries::get_base_branch,
            queries::get_stash_detail,
            queries::get_stash_file_diff,
            queries::get_reflog,
            queries::get_file_history_entries,
            queries::get_blame_lines,
            queries::list_files,
            manage::checkout_with_autostash,
            manage::get_repo_config,
            manage::set_config,
            manage::get_commit_signature,
            manage::make_patch,
            manage::apply_patch,
            manage::write_text_file,
            manage::read_text_file,
            manage::open_external,
            manage::launch_tool,
            manage::pick_save_path,
            manage::pick_open_file,
            hub::gh_pr_list,
            hub::gh_my_prs,
            hub::gh_pr_create,
            hub::gh_pr_checkout,
            hub::gh_issue_list,
            hub::issue_branch,
            hub::share_patch,
            hub::fetch_shared_patch,
            hub::open_url,
            ai::ai_status,
            ai::ai_set_key,
            ai::ai_commit_message,
            ai::ai_explain_commit,
            ai::ai_resolve_conflicts,
            workspace::workspace_status,
            workspace::workspace_run,
        ])
        .run(tauri::generate_context!())
        .expect("error while running kGit");
}

fn active_repo(state: &State<'_, AppState>) -> Result<PathBuf, String> {
    let root = state
        .repo_root
        .lock()
        .map(|root| root.clone())
        .map_err(|_| "repository state lock is poisoned".to_string())?;
    if root.as_os_str().is_empty() {
        return Err("No repository is open".to_string());
    }
    Ok(root)
}

/// The user's home directory, for default clone and create locations.
#[tauri::command]
fn home_dir() -> Option<String> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(|home| PathBuf::from(home).display().to_string())
}

fn discover_repo_root(path: &Path) -> Result<PathBuf, String> {
    let result = run_git(path, &["rev-parse", "--show-toplevel"]);
    if result.ok {
        Ok(PathBuf::from(result.stdout.trim()))
    } else {
        Err(result.stderr.trim().to_string())
    }
}

/// The branch feature work is measured against: origin/HEAD's target if the
/// remote advertises one, else a local `main`/`master`, else the current branch.
pub(crate) fn default_base_branch(root: &Path) -> Result<String, String> {
    if let Some(head) = git_optional(root, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])? {
        if let Some(local) = head.strip_prefix("origin/") {
            if git_optional(root, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{local}")])?.is_some() {
                return Ok(local.to_string());
            }
            return Ok(head);
        }
    }
    for candidate in ["main", "master"] {
        if git_optional(root, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{candidate}")])?.is_some() {
            return Ok(candidate.to_string());
        }
    }
    git_optional(root, &["branch", "--show-current"])?
        .ok_or_else(|| "unable to determine a base branch".to_string())
}

fn git(root: &Path, args: &[&str]) -> Result<String, String> {
    let result = run_git(root, args);
    if result.ok {
        Ok(result.stdout.trim_end().to_string())
    } else {
        Err(if result.stderr.trim().is_empty() {
            format!("git {:?} failed with exit code {}", args, result.code)
        } else {
            result.stderr
        })
    }
}

fn git_optional(root: &Path, args: &[&str]) -> Result<Option<String>, String> {
    let result = run_git(root, args);
    if result.ok {
        let value = result.stdout.trim_end().to_string();
        Ok((!value.is_empty()).then_some(value))
    } else {
        Ok(None)
    }
}

fn run_git(root: &Path, args: &[&str]) -> GitResult {
    run_git_env(root, args, &[])
}

/// Like `run_git`, but with extra environment variables for this one call.
/// Used by interactive rebase (GIT_SEQUENCE_EDITOR / GIT_EDITOR).
fn run_git_env(root: &Path, args: &[&str], env: &[(&str, &str)]) -> GitResult {
    let mut command = Command::new("git");
    command.args(args).current_dir(root).envs(git_env());
    for (key, value) in env {
        command.env(key, value);
    }
    run_command(&mut command, true)
}

/// Environment for every git call made in a repository:
/// - no terminal is attached, so fail fast instead of waiting on a prompt;
/// - git's own auto-gc and auto-maintenance are off, because they can stall an
///   action for seconds midway. kGit runs maintenance itself, in the
///   background, when a repository is opened (`maintenance::start`).
/// The settings go through `GIT_CONFIG_COUNT` rather than `-c`, so argument
/// lists stay as they are, and any count already in the environment is
/// extended instead of replaced.
pub(crate) fn git_env() -> Vec<(String, String)> {
    let base: usize = std::env::var("GIT_CONFIG_COUNT").ok().and_then(|value| value.parse().ok()).unwrap_or(0);
    let mut env = vec![("GIT_TERMINAL_PROMPT".to_string(), "0".to_string())];
    let settings = [("gc.auto", "0"), ("maintenance.auto", "0")];
    for (offset, (key, value)) in settings.iter().enumerate() {
        env.push((format!("GIT_CONFIG_KEY_{}", base + offset), key.to_string()));
        env.push((format!("GIT_CONFIG_VALUE_{}", base + offset), value.to_string()));
    }
    env.push(("GIT_CONFIG_COUNT".to_string(), (base + settings.len()).to_string()));
    env
}

fn run_command(command: &mut Command, refresh: bool) -> GitResult {
    match command.output() {
        Ok(output) => result_from_output(output, refresh),
        Err(err) => command_error(err),
    }
}

fn run_git_with_stdin(root: &Path, args: &[&str], stdin: &str) -> GitResult {
    let spawn = Command::new("git")
        .args(args)
        .current_dir(root)
        .envs(git_env())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();

    let child = match spawn {
        Ok(child) => child,
        Err(err) => return command_error(err),
    };

    match wait_with_input(child, stdin.as_bytes()) {
        Ok(output) => result_from_output(output, true),
        Err(err) => command_error(err),
    }
}

/// Feeds `input` to the child's stdin on its own thread while the output is drained,
/// then reaps it. A write error (git exited early) is not an error by itself: git's own
/// output says why.
pub(crate) fn wait_with_input(mut child: std::process::Child, input: &[u8]) -> std::io::Result<std::process::Output> {
    let stdin = child.stdin.take();
    std::thread::scope(|scope| {
        let writer = stdin.map(|mut stdin| {
            scope.spawn(move || {
                // Dropping `stdin` at the end closes the pipe, so the child sees EOF.
                let _ = stdin.write_all(input);
            })
        });
        let output = child.wait_with_output();
        if let Some(writer) = writer {
            let _ = writer.join();
        }
        output
    })
}

fn result_from_output(output: std::process::Output, refresh: bool) -> GitResult {
    GitResult {
        ok: output.status.success(),
        stdout: String::from_utf8_lossy(&output.stdout).to_string(),
        stderr: String::from_utf8_lossy(&output.stderr).to_string(),
        code: output.status.code().unwrap_or(-1),
        refresh,
    }
}

fn command_error(err: impl std::fmt::Display) -> GitResult {
    GitResult {
        ok: false,
        stdout: String::new(),
        stderr: err.to_string(),
        code: -1,
        refresh: false,
    }
}

// Every `GitAction.kind` the backend accepts. The frontend's GIT_ACTION_KINDS
// is checked against this list, so keep it in step with `action_args` and
// `manage::extended_args`. Only tests read it on this side.
#[cfg_attr(not(test), allow(dead_code))]
// action-kinds:begin
pub(crate) const ACTION_KINDS: &[&str] = &[
    "stage", "unstage", "discard", "cleanUntracked", "commit", "commitAmend", "checkoutBranch", "createBranch",
    "deleteBranch", "deleteBranchForce", "branchAt", "checkoutRemote", "checkoutCommit", "createTag", "deleteTag",
    "fetch", "fetchAll", "pull", "pullMerge", "pullRebase", "push", "forcePush", "stashCreate", "stashApply", "stashPop",
    "stashDrop", "merge", "rebase", "mergeContinue", "mergeAbort", "rebaseContinue", "rebaseAbort", "cherryPick",
    "revert", "reset", "markResolved", "worktreeAdd", "worktreeRemove", "worktreeRemoveForce", "worktreePrune",
    "renameBranch", "setUpstream", "unsetUpstream", "pushBranch", "deleteRemoteBranch", "pushTo", "stashBranch",
    "mergeNoFf", "mergeFfOnly", "mergeSquash", "stashPush", "createAnnotatedTag", "pushTag", "pushAllTags",
    "deleteRemoteTag", "addRemote", "removeRemote", "renameRemote", "setRemoteUrl", "fetchRemote", "worktreeLock",
    "worktreeUnlock", "lfsInstall", "lfsTrack", "lfsUntrack", "lfsPull", "lfsFetch", "lfsPushAll", "lfsPrune",
    "sparseSet", "sparseDisable", "sparseReapply", "submoduleUpdate", "submoduleSync", "submoduleAdd",
    "submoduleDeinit", "submoduleRemove", "ignorePath", "discardAll",
    "rebaseSkip", "cherryPickContinue", "cherryPickAbort", "cherryPickSkip", "revertContinue", "revertAbort",
    "revertSkip", "amContinue", "amAbort", "amSkip",
];
// action-kinds:end

/// What an action feeds git on stdin, for the actions whose `action_args`
/// read it: a commit message, or one NUL-terminated pathspec.
fn action_stdin(action: &GitAction) -> Option<String> {
    match action.kind.as_str() {
        "commit" | "commitAmend" => action.message.clone(),
        "stage" | "unstage" | "markResolved" => action.path.as_ref().map(|path| format!("{path}\0")),
        _ => None,
    }
}

fn action_args(action: &GitAction) -> Result<Vec<&str>, String> {
    let path = action.path.as_deref();
    let branch = action.branch.as_deref();
    let target = action.target.as_deref();
    let remote = action.remote.as_deref().unwrap_or("origin");
    let message = action.message.as_deref();

    let args = match action.kind.as_str() {
        // Paths and messages go on stdin (see `action_stdin`): no argument
        // length limit, and nothing in them can be read as an option.
        "stage" => {
            required(path, "path")?;
            vec!["add", "--pathspec-from-file=-", "--pathspec-file-nul"]
        }
        "unstage" => {
            required(path, "path")?;
            vec!["restore", "--staged", "--pathspec-from-file=-", "--pathspec-file-nul"]
        }
        "discard" => vec!["restore", "--", required(path, "path")?],
        "cleanUntracked" => vec!["clean", "-f", "--", required(path, "path")?],
        "commit" => {
            required(message, "message")?;
            vec!["commit", "--file=-"]
        }
        "commitAmend" => {
            required(message, "message")?;
            vec!["commit", "--amend", "--file=-"]
        }
        "checkoutBranch" => vec!["checkout", required(branch, "branch")?],
        "createBranch" => {
            let mut args = vec!["checkout", "-b", required(branch, "branch")?];
            if let Some(target) = target.filter(|value| !value.trim().is_empty()) {
                args.push(target);
            }
            args
        }
        "deleteBranch" => vec!["branch", "-d", required(branch, "branch")?],
        "deleteBranchForce" => vec!["branch", "-D", required(branch, "branch")?],
        // Create without checking out: how undo restores a deleted branch.
        "branchAt" => vec!["branch", required(branch, "branch")?, required(target, "target")?],
        "checkoutRemote" => vec!["checkout", "--track", required(target, "target")?],
        "checkoutCommit" => vec!["checkout", "--detach", required(target, "target")?],
        "createTag" => {
            let mut args = vec!["tag", required(branch, "branch")?];
            if let Some(target) = target.filter(|value| !value.trim().is_empty()) {
                args.push(target);
            }
            args
        }
        "deleteTag" => vec!["tag", "-d", required(branch, "branch")?],
        "fetch" => vec!["fetch", remote],
        "fetchAll" => vec!["fetch", "--all", "--prune"],
        "pull" => vec!["pull", "--ff-only", remote],
        "pullMerge" => vec!["pull", "--no-rebase", remote],
        "pullRebase" => vec!["pull", "--rebase", remote],
        "push" => vec!["push", "-u", remote, "HEAD"],
        "forcePush" => vec!["push", "--force-with-lease", remote, "HEAD"],
        "stashCreate" => vec!["stash", "push", "-u", "-m", message.unwrap_or("kGit stash")],
        "stashApply" => vec!["stash", "apply", required(target, "target")?],
        "stashPop" => vec!["stash", "pop", required(target, "target")?],
        "stashDrop" => vec!["stash", "drop", required(target, "target")?],
        "merge" => vec!["merge", required(target, "target")?],
        "rebase" => vec!["rebase", required(target, "target")?],
        // No terminal is attached, so a plain `merge --continue` would block
        // on (or, non-interactively, refuse for) an editor to confirm the
        // merge commit message; accept the default message instead.
        "mergeContinue" => vec!["-c", "core.editor=true", "merge", "--continue"],
        "mergeAbort" => vec!["merge", "--abort"],
        "rebaseContinue" => vec!["rebase", "--continue"],
        "rebaseAbort" => vec!["rebase", "--abort"],
        "rebaseSkip" => vec!["rebase", "--skip"],
        // The same editor guard as mergeContinue: continuing commits the
        // resolved step with git's prepared message.
        "cherryPickContinue" => vec!["-c", "core.editor=true", "cherry-pick", "--continue"],
        "cherryPickAbort" => vec!["cherry-pick", "--abort"],
        "cherryPickSkip" => vec!["cherry-pick", "--skip"],
        "revertContinue" => vec!["-c", "core.editor=true", "revert", "--continue"],
        "revertAbort" => vec!["revert", "--abort"],
        "revertSkip" => vec!["revert", "--skip"],
        "amContinue" => vec!["am", "--continue"],
        "amAbort" => vec!["am", "--abort"],
        "amSkip" => vec!["am", "--skip"],
        "cherryPick" => vec!["cherry-pick", required(target, "target")?],
        "revert" => vec!["revert", "--no-edit", required(target, "target")?],
        "reset" => vec![
            "reset",
            reset_flag(action.mode.as_deref())?,
            required(target, "target")?,
        ],
        "markResolved" => {
            required(path, "path")?;
            vec!["add", "--pathspec-from-file=-", "--pathspec-file-nul"]
        }
        "worktreeAdd" => match action.mode.as_deref().unwrap_or("checkout") {
            // Check out an existing branch into a new worktree directory.
            "checkout" => vec![
                "worktree",
                "add",
                required(path, "path")?,
                required(branch, "branch")?,
            ],
            // Create a new branch (optionally from a base ref) in the new worktree.
            "new" => {
                let mut args = vec![
                    "worktree",
                    "add",
                    "-b",
                    required(branch, "branch")?,
                    required(path, "path")?,
                ];
                if let Some(target) = target.filter(|value| !value.trim().is_empty()) {
                    args.push(target);
                }
                args
            }
            "detach" => vec![
                "worktree",
                "add",
                "--detach",
                required(path, "path")?,
                required(target, "target")?,
            ],
            other => return Err(format!("unsupported worktree add mode: {other}")),
        },
        "worktreeRemove" => vec!["worktree", "remove", required(path, "path")?],
        "worktreeRemoveForce" => {
            vec!["worktree", "remove", "--force", required(path, "path")?]
        }
        "worktreePrune" => vec!["worktree", "prune", "-v"],
        unknown => return Err(format!("unknown git action: {unknown}")),
    };

    if let Some(path) = path {
        // Worktree directories live outside the repository, so they get their
        // own validation instead of the repo-relative check.
        if matches!(
            action.kind.as_str(),
            "worktreeAdd" | "worktreeRemove" | "worktreeRemoveForce"
        ) {
            validate_worktree_path(path)?;
        } else {
            validate_repo_relative_path(path)?;
        }
    }
    for value in [branch, target, action.remote.as_deref()].into_iter().flatten() {
        validate_ref_arg(value)?;
    }
    Ok(args)
}

fn required<'a>(value: Option<&'a str>, name: &str) -> Result<&'a str, String> {
    value
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| format!("{name} is required"))
}

fn reset_flag(mode: Option<&str>) -> Result<&'static str, String> {
    match mode.unwrap_or("mixed") {
        "soft" => Ok("--soft"),
        "mixed" => Ok("--mixed"),
        "hard" => Ok("--hard"),
        other => Err(format!("unsupported reset mode: {other}")),
    }
}

fn validate_ref_arg(value: &str) -> Result<(), String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return Err(format!("invalid ref argument: {value:?}"));
    }
    Ok(())
}

fn parse_name_status(out: &str) -> Vec<CommitFileChange> {
    out.lines()
        .filter_map(|line| {
            let mut parts = line.split('\t');
            let status = parts.next()?.trim();
            if status.is_empty() {
                return None;
            }
            // Renames/copies list "R100\told\tnew" — show the new path.
            let path = parts.next_back()?.trim();
            if path.is_empty() {
                return None;
            }
            Some(CommitFileChange {
                status: status.chars().take(1).collect(),
                path: path.to_string(),
            })
        })
        .collect()
}

fn validate_worktree_path(path: &str) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return Err(format!("invalid worktree path: {path:?}"));
    }
    if !Path::new(trimmed).is_absolute() {
        return Err("worktree path must be absolute".to_string());
    }
    Ok(())
}

fn validate_repo_relative_path(path: &str) -> Result<(), String> {
    let candidate = Path::new(path);
    if candidate.is_absolute()
        || candidate
            .components()
            .any(|part| matches!(part, Component::ParentDir | Component::RootDir | Component::Prefix(_)))
    {
        return Err("path must stay inside the repository".to_string());
    }
    Ok(())
}

fn render_untracked_file_diff(root: &Path, path: &str) -> Result<String, String> {
    let content = fs::read_to_string(root.join(path))
        .map_err(|_| "No text diff available for this file".to_string())?;
    let mut diff = format!("diff --git a/{path} b/{path}\nnew file mode 100644\n--- /dev/null\n+++ b/{path}\n");
    for line in content.lines() {
        diff.push('+');
        diff.push_str(line);
        diff.push('\n');
    }
    if content.ends_with('\n') {
        return Ok(diff);
    }
    diff.push_str("\\ No newline at end of file\n");
    Ok(diff)
}

fn parse_status(out: &str) -> Vec<FileStatus> {
    out.lines()
        .flat_map(|line| {
            if let Some(path) = line.strip_prefix("? ") {
                return vec![FileStatus {
                    path: path.to_string(),
                    index: "?".to_string(),
                    worktree: "?".to_string(),
                    group: FileGroup::Untracked,
                }];
            }

            let parts: Vec<&str> = line.split_whitespace().collect();
            match parts.first().copied() {
                Some("1") | Some("2") if parts.len() >= 9 => {
                    let xy = parts[1];
                    // "1" lines: path starts at field 8. "2" (rename/copy) lines carry an
                    // extra score field ("R100") at 8, then "newpath<TAB>oldpath" — show
                    // the new path only.
                    let path = if parts[0] == "2" {
                        line.split('\t')
                            .next()
                            .and_then(|head| {
                                let fields: Vec<&str> = head.split_whitespace().collect();
                                (fields.len() >= 10).then(|| fields[9..].join(" "))
                            })
                            .unwrap_or_else(|| parts[8..].join(" "))
                    } else {
                        parts[8..].join(" ")
                    };
                    let index = xy.chars().next().unwrap_or('.');
                    let worktree = xy.chars().nth(1).unwrap_or('.');
                    let mut files = Vec::new();

                    if index != '.' {
                        files.push(FileStatus {
                            path: path.clone(),
                            index: index.to_string(),
                            worktree: ".".to_string(),
                            group: FileGroup::Staged,
                        });
                    }
                    if worktree != '.' {
                        files.push(FileStatus {
                            path,
                            index: ".".to_string(),
                            worktree: worktree.to_string(),
                            group: FileGroup::Unstaged,
                        });
                    }
                    files
                }
                Some("u") if parts.len() >= 11 => vec![FileStatus {
                    path: parts[10..].join(" "),
                    index: "U".to_string(),
                    worktree: "U".to_string(),
                    group: FileGroup::Conflicted,
                }],
                _ => Vec::new(),
            }
        })
        .collect()
}

fn parse_branches(out: &str) -> Vec<Branch> {
    out.lines()
        .filter_map(|line| {
            let mut parts = line.split('\t');
            let head = parts.next()?;
            let name = parts.next()?.to_string();
            // Detached HEAD emits a "(HEAD detached at abc1234)" pseudo-branch.
            if name.starts_with('(') {
                return None;
            }
            let upstream = parts
                .next()
                .filter(|value| !value.is_empty())
                .map(ToOwned::to_owned);
            let (upstream_gone, ahead, behind) = parse_track(parts.next().unwrap_or(""));
            let last_commit_unix = parts.next().unwrap_or("0").trim().parse().unwrap_or(0);
            let last_commit_relative = parts.next().unwrap_or("").to_string();
            Some(Branch {
                current: head == "*",
                name,
                upstream,
                upstream_gone,
                ahead,
                behind,
                last_commit_unix,
                last_commit_relative,
            })
        })
        .collect()
}

/// Parses `%(upstream:track,nobracket)`: empty when in sync, `gone` when the
/// upstream ref was deleted, otherwise `ahead N`, `behind M`, or
/// `ahead N, behind M`. Returns `(upstream_gone, ahead, behind)`.
fn parse_track(field: &str) -> (bool, u32, u32) {
    let field = field.trim();
    if field.is_empty() {
        return (false, 0, 0);
    }
    if field == "gone" {
        return (true, 0, 0);
    }
    let mut ahead = 0u32;
    let mut behind = 0u32;
    for part in field.split(',') {
        let part = part.trim();
        if let Some(value) = part.strip_prefix("ahead ") {
            ahead = value.trim().parse().unwrap_or(0);
        } else if let Some(value) = part.strip_prefix("behind ") {
            behind = value.trim().parse().unwrap_or(0);
        }
    }
    (false, ahead, behind)
}

fn parse_stashes(out: &str) -> Vec<StashEntry> {
    out.lines()
        .filter_map(|line| {
            let (name, message) = line.split_once(':')?;
            Some(StashEntry {
                name: name.to_string(),
                message: message.trim_start().to_string(),
            })
        })
        .collect()
}

fn parse_worktrees(out: &str, current_root: &Path) -> Vec<Worktree> {
    let current = current_root
        .canonicalize()
        .unwrap_or_else(|_| current_root.to_path_buf());

    out.split("\n\n")
        .filter(|block| !block.trim().is_empty())
        .enumerate()
        .filter_map(|(index, block)| {
            let mut worktree = Worktree {
                path: String::new(),
                head: String::new(),
                branch: None,
                detached: false,
                bare: false,
                current: false,
                main: index == 0,
                locked: false,
                lock_reason: None,
                prunable: false,
            };
            for line in block.lines() {
                if let Some(path) = line.strip_prefix("worktree ") {
                    worktree.path = path.to_string();
                } else if let Some(head) = line.strip_prefix("HEAD ") {
                    worktree.head = head.chars().take(8).collect();
                } else if let Some(branch) = line.strip_prefix("branch ") {
                    worktree.branch = Some(
                        branch
                            .strip_prefix("refs/heads/")
                            .unwrap_or(branch)
                            .to_string(),
                    );
                } else if line == "detached" {
                    worktree.detached = true;
                } else if line == "bare" {
                    worktree.bare = true;
                } else if line == "locked" || line.starts_with("locked ") {
                    worktree.locked = true;
                    worktree.lock_reason = line
                        .strip_prefix("locked ")
                        .map(str::trim)
                        .filter(|reason| !reason.is_empty())
                        .map(ToOwned::to_owned);
                } else if line == "prunable" || line.starts_with("prunable ") {
                    worktree.prunable = true;
                }
            }
            if worktree.path.is_empty() {
                return None;
            }
            let path = Path::new(&worktree.path);
            worktree.current =
                path.canonicalize().unwrap_or_else(|_| path.to_path_buf()) == current;
            Some(worktree)
        })
        .collect()
}

/// `git remote -v` lists a fetch and a push URL per remote; the fetch URL wins.
fn parse_remote_urls(out: &str) -> std::collections::BTreeMap<String, String> {
    let mut urls = std::collections::BTreeMap::new();
    for line in out.lines() {
        let Some((name, rest)) = line.split_once('\t') else {
            continue;
        };
        if let Some(url) = rest.strip_suffix(" (fetch)") {
            urls.insert(name.to_string(), url.to_string());
        } else if let Some(url) = rest.strip_suffix(" (push)") {
            urls.entry(name.to_string()).or_insert_with(|| url.to_string());
        }
    }
    urls
}

fn parse_commit_graph(out: &str) -> Vec<CommitNode> {
    out.split('\u{1e}')
        .filter_map(|record| {
            let record = record.trim_matches('\n');
            if record.trim().is_empty() {
                return None;
            }
            let fields: Vec<&str> = record.split('\u{1f}').collect();
            if fields.len() != 9 {
                return None;
            }
            Some(CommitNode {
                hash: fields[0].to_string(),
                short_hash: fields[0].chars().take(8).collect(),
                parents: fields[1]
                    .split_whitespace()
                    .filter(|value| !value.is_empty())
                    .map(ToOwned::to_owned)
                    .collect(),
                refs: fields[2]
                    .split(',')
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(ToOwned::to_owned)
                    .collect(),
                author: fields[3].to_string(),
                email: fields[4].to_string(),
                timestamp: fields[5].trim().parse().unwrap_or(0),
                relative_date: fields[6].to_string(),
                subject: fields[7].to_string(),
                body_summary: summarize_commit_body(fields[8]),
            })
        })
        .collect()
}

fn summarize_commit_body(body: &str) -> String {
    body.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<&str>>()
        .join(" ")
        .chars()
        .take(180)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_porcelain_v2_status_groups() {
        let out = "\
1 .M N... 100644 100644 100644 abc abc README.md
1 A. N... 000000 100644 100644 000 abc src/main.ts
? notes.txt
u UU N... 100644 100644 100644 100644 a b c d conflicted.txt";
        let files = parse_status(out);

        assert_eq!(files.len(), 4);
        assert_eq!(files[0].group, FileGroup::Unstaged);
        assert_eq!(files[1].group, FileGroup::Staged);
        assert_eq!(files[2].group, FileGroup::Untracked);
        assert_eq!(files[3].group, FileGroup::Conflicted);
    }

    #[test]
    fn parses_porcelain_v2_rename_with_new_path() {
        let out = "2 R. N... 100644 100644 100644 df967b df967b R100 renamed.txt\told.txt";
        let files = parse_status(out);

        assert_eq!(files.len(), 1);
        assert_eq!(files[0].group, FileGroup::Staged);
        assert_eq!(files[0].path, "renamed.txt");
        assert_eq!(files[0].index, "R");
    }

    #[test]
    fn drops_detached_head_pseudo_branch() {
        let out = "*\t(HEAD detached at 7d24eb3)\t\t\t0\t\n \tmain\torigin/main\t\t1700000000\t2 days ago";
        let branches = parse_branches(out);

        assert_eq!(branches.len(), 1);
        assert_eq!(branches[0].name, "main");
        assert!(!branches[0].current);
    }

    #[test]
    fn splits_partially_staged_files_into_both_sections() {
        let out = "1 MM N... 100644 100644 100644 abc def src/lib.rs";
        let files = parse_status(out);

        assert_eq!(files.len(), 2);
        assert_eq!(files[0].group, FileGroup::Staged);
        assert_eq!(files[1].group, FileGroup::Unstaged);
    }

    #[test]
    fn serializes_file_groups_for_typescript() {
        assert_eq!(serde_json::to_string(&FileGroup::Staged).unwrap(), "\"staged\"");
        assert_eq!(
            serde_json::to_string(&FileGroup::Unstaged).unwrap(),
            "\"unstaged\""
        );
    }

    #[test]
    fn parses_branch_format() {
        let out = "*\tmain\torigin/main\t\t1700000000\t2 days ago\n \tfeature\t\tgone\t1690000000\t3 months ago\n \ttopic\torigin/topic\tahead 3, behind 1\t1680000000\t4 months ago";
        let branches = parse_branches(out);

        assert_eq!(branches.len(), 3);
        assert!(branches[0].current);
        assert_eq!(branches[0].upstream.as_deref(), Some("origin/main"));
        assert!(!branches[0].upstream_gone);
        assert_eq!(branches[0].last_commit_unix, 1700000000);
        assert_eq!(branches[0].last_commit_relative, "2 days ago");
        assert!(!branches[1].current);
        assert!(branches[1].upstream_gone);
        assert_eq!(branches[1].ahead, 0);
        assert_eq!(branches[1].behind, 0);
        assert!(!branches[2].upstream_gone);
        assert_eq!(branches[2].ahead, 3);
        assert_eq!(branches[2].behind, 1);
    }

    #[test]
    fn rejects_paths_outside_repo() {
        assert!(validate_repo_relative_path("../secret").is_err());
        assert!(validate_repo_relative_path("/tmp/file").is_err());
        assert!(validate_repo_relative_path("src/main.rs").is_ok());
    }

    #[test]
    fn builds_safe_action_args() {
        let action = GitAction {
            kind: "reset".to_string(),
            path: None,
            message: None,
            branch: None,
            target: Some("HEAD~1".to_string()),
            remote: None,
            mode: Some("soft".to_string()),
        };

        assert_eq!(action_args(&action).unwrap(), vec!["reset", "--soft", "HEAD~1"]);
    }

    #[test]
    fn rejects_option_like_ref_arguments() {
        let action = GitAction {
            kind: "checkoutBranch".to_string(),
            path: None,
            message: None,
            branch: Some("--force".to_string()),
            target: None,
            remote: None,
            mode: None,
        };

        assert!(action_args(&action).is_err());
        assert!(validate_ref_arg("main").is_ok());
        assert!(validate_ref_arg("stash@{0}").is_ok());
        assert!(validate_ref_arg("-d").is_err());
        assert!(validate_ref_arg("  ").is_err());
    }

    #[test]
    fn builds_create_branch_with_start_point() {
        let action = GitAction {
            kind: "createBranch".to_string(),
            path: None,
            message: None,
            branch: Some("feature/x".to_string()),
            target: Some("abc123".to_string()),
            remote: None,
            mode: None,
        };

        assert_eq!(
            action_args(&action).unwrap(),
            vec!["checkout", "-b", "feature/x", "abc123"]
        );
    }

    #[test]
    fn parses_name_status_with_renames() {
        let out = "M\tsrc/App.svelte\nA\tsrc/lib/new.ts\nR100\told/name.ts\tnew/name.ts\nD\tgone.txt";
        let files = parse_name_status(out);

        assert_eq!(files.len(), 4);
        assert_eq!(files[0].status, "M");
        assert_eq!(files[0].path, "src/App.svelte");
        assert_eq!(files[2].status, "R");
        assert_eq!(files[2].path, "new/name.ts");
        assert_eq!(files[3].status, "D");
    }

    #[test]
    fn builds_amend_commit_args() {
        let action = GitAction {
            kind: "commitAmend".to_string(),
            path: None,
            message: Some("summary\n\ndescription".to_string()),
            branch: None,
            target: None,
            remote: None,
            mode: None,
        };

        assert_eq!(action_args(&action).unwrap(), vec!["commit", "--amend", "--file=-"]);
        assert_eq!(action_stdin(&action).as_deref(), Some("summary\n\ndescription"));
    }

    fn action(kind: &str) -> GitAction {
        GitAction {
            kind: kind.to_string(),
            path: None,
            message: None,
            branch: None,
            target: None,
            remote: None,
            mode: None,
        }
    }

    #[test]
    fn add_and_restore_actions_terminate_options_with_double_dash() {
        // Regression: a file whose name begins with `-` must reach git as an
        // operand, never as an option. Paths are either after `--` or on
        // stdin as a NUL-terminated pathspec, never in the argument list.
        let cases = [
            ("stage", vec!["add", "--pathspec-from-file=-", "--pathspec-file-nul"]),
            ("unstage", vec!["restore", "--staged", "--pathspec-from-file=-", "--pathspec-file-nul"]),
            ("discard", vec!["restore", "--", "-rf"]),
            ("markResolved", vec!["add", "--pathspec-from-file=-", "--pathspec-file-nul"]),
        ];
        for (kind, expected) in cases {
            let mut act = action(kind);
            act.path = Some("-rf".to_string());
            assert_eq!(action_args(&act).unwrap(), expected, "kind {kind}");
            if kind != "discard" {
                assert_eq!(action_stdin(&act).as_deref(), Some("-rf\0"), "kind {kind}");
            }
        }
    }

    #[test]
    fn clean_untracked_keeps_double_dash_separator() {
        let mut act = action("cleanUntracked");
        act.path = Some("junk.tmp".to_string());
        assert_eq!(
            action_args(&act).unwrap(),
            vec!["clean", "-f", "--", "junk.tmp"]
        );
    }

    #[test]
    fn push_and_pull_default_to_origin_and_reject_bad_remotes() {
        let mut push = action("push");
        assert_eq!(action_args(&push).unwrap(), vec!["push", "-u", "origin", "HEAD"]);
        push.remote = Some("upstream".to_string());
        assert_eq!(
            action_args(&push).unwrap(),
            vec!["push", "-u", "upstream", "HEAD"]
        );
        push.remote = Some("--exec=evil".to_string());
        assert!(action_args(&push).is_err(), "option-like remote must be rejected");

        let force = action("forcePush");
        assert_eq!(
            action_args(&force).unwrap(),
            vec!["push", "--force-with-lease", "origin", "HEAD"]
        );

        let pull = action("pull");
        assert_eq!(action_args(&pull).unwrap(), vec!["pull", "--ff-only", "origin"]);
        assert_eq!(
            action_args(&action("pullMerge")).unwrap(),
            vec!["pull", "--no-rebase", "origin"]
        );
        assert_eq!(
            action_args(&action("pullRebase")).unwrap(),
            vec!["pull", "--rebase", "origin"]
        );
    }

    #[test]
    fn branch_at_creates_without_checkout_and_rejects_options() {
        let mut restore = action("branchAt");
        assert!(action_args(&restore).is_err(), "branch and target are required");
        restore.branch = Some("old".to_string());
        restore.target = Some("1a2b3c4".to_string());
        assert_eq!(action_args(&restore).unwrap(), vec!["branch", "old", "1a2b3c4"]);
        restore.target = Some("--force".to_string());
        assert!(action_args(&restore).is_err(), "option-like target must be rejected");
    }

    #[test]
    fn parses_remote_urls_preferring_fetch() {
        let out = "origin\tgit@github.com:octo-org/kgit.git (fetch)\n\
origin\tgit@github.com:octo-org/kgit.git (push)\n\
mirror\thttps://push.example.com/kgit.git (push)\n\
mirror\thttps://example.com/kgit.git (fetch)\n";
        let urls = parse_remote_urls(out);
        assert_eq!(urls.len(), 2);
        assert_eq!(urls["origin"], "git@github.com:octo-org/kgit.git");
        assert_eq!(urls["mirror"], "https://example.com/kgit.git");
    }

    #[test]
    fn stash_actions_require_their_target() {
        for kind in ["stashApply", "stashPop", "stashDrop"] {
            assert!(action_args(&action(kind)).is_err(), "kind {kind} needs a target");
        }
        let mut apply = action("stashApply");
        apply.target = Some("stash@{0}".to_string());
        assert_eq!(action_args(&apply).unwrap(), vec!["stash", "apply", "stash@{0}"]);
    }

    #[test]
    fn reset_rejects_unknown_mode() {
        let mut act = action("reset");
        act.target = Some("HEAD".to_string());
        act.mode = Some("nuclear".to_string());
        assert!(action_args(&act).is_err());
    }

    #[test]
    fn every_listed_action_kind_is_known() {
        for kind in ACTION_KINDS {
            let action = action(kind);
            if *kind == "ignorePath" {
                // Handled in `manage::run_extended` (a file write), not by either arg builder.
                assert!(matches!(manage::extended_args(&action), Ok(None)));
                continue;
            }
            let extended = manage::extended_args(&action);
            if let Err(err) = &extended {
                assert!(!err.starts_with("unknown git action"), "{kind}: {err}");
            }
            if matches!(extended, Ok(Some(_)) | Err(_)) {
                continue;
            }
            if let Err(err) = action_args(&action) {
                assert!(!err.starts_with("unknown git action"), "{kind}: {err}");
            }
        }
    }

    #[test]
    fn action_kinds_are_unique() {
        let unique: std::collections::HashSet<&str> = ACTION_KINDS.iter().copied().collect();
        assert_eq!(unique.len(), ACTION_KINDS.len());
        assert_eq!(ACTION_KINDS.len(), 89);
    }

    #[test]
    fn unknown_action_kind_is_rejected() {
        assert!(action_args(&action("rm -rf /")).is_err());
    }

    #[test]
    fn required_arguments_are_enforced() {
        // commit without a message, branch ops without a branch, etc.
        assert!(action_args(&action("commit")).is_err());
        assert!(action_args(&action("checkoutBranch")).is_err());
        assert!(action_args(&action("createTag")).is_err());
        assert!(action_args(&action("merge")).is_err());
        // whitespace-only values count as missing
        let mut blank = action("checkoutBranch");
        blank.branch = Some("   ".to_string());
        assert!(action_args(&blank).is_err());
    }

    #[test]
    fn validate_repo_relative_path_blocks_traversal_variants() {
        assert!(validate_repo_relative_path("a/../../etc/passwd").is_err());
        assert!(validate_repo_relative_path("./../secret").is_err());
        assert!(validate_repo_relative_path("nested/ok/path.rs").is_ok());
        assert!(validate_repo_relative_path("").is_ok());
    }
}

// End-to-end tests that drive the real git CLI in throwaway repositories.
#[cfg(test)]
mod git_integration_tests {
    use super::*;
    // Explicit (non-glob) imports so these shadow same-named items pulled in
    // by `use super::*` above (notably the crate's own `run()` entry point).
    use super::test_support::{
        act, commit_all, head_subject, ok_action, run, write_file, TempRepo, REPO_COUNTER,
    };
    use std::sync::atomic::Ordering;

    #[test]
    fn reports_status_groups_from_a_real_repository() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");

        write_file(repo.path(), "a.txt", "two\n");
        write_file(repo.path(), "b.txt", "new\n");
        run(repo.path(), &["add", "b.txt"]);

        let state = repository_state(repo.path()).unwrap();
        assert_eq!(state.current_branch.as_deref(), Some("main"));
        assert!(!state.merging);
        assert!(state
            .files
            .iter()
            .any(|file| file.path == "a.txt" && file.group == FileGroup::Unstaged));
        assert!(state
            .files
            .iter()
            .any(|file| file.path == "b.txt" && file.group == FileGroup::Staged));
    }

    #[test]
    fn reports_staged_rename_under_its_new_path() {
        let repo = TempRepo::new();
        write_file(repo.path(), "old.txt", "content\n");
        commit_all(repo.path(), "init");
        run(repo.path(), &["mv", "old.txt", "new.txt"]);

        let state = repository_state(repo.path()).unwrap();
        let staged: Vec<_> = state
            .files
            .iter()
            .filter(|file| file.group == FileGroup::Staged)
            .collect();
        assert_eq!(staged.len(), 1, "files: {:?}", state.files);
        assert_eq!(staged[0].path, "new.txt");
    }

    #[test]
    fn lists_stashes_tags_and_remote_state() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");
        run(repo.path(), &["tag", "v1.0.0"]);
        write_file(repo.path(), "a.txt", "dirty\n");
        run(repo.path(), &["stash", "push", "-m", "wip work"]);

        let state = repository_state(repo.path()).unwrap();
        assert_eq!(state.tags, vec!["v1.0.0".to_string()]);
        assert_eq!(state.stashes.len(), 1);
        assert_eq!(state.stashes[0].name, "stash@{0}");
        assert!(state.stashes[0].message.contains("wip work"));
        assert_eq!(state.user_name.as_deref(), Some("Test User"));
    }

    #[test]
    fn merge_commit_detail_diffs_against_first_parent() {
        let repo = TempRepo::new();
        write_file(repo.path(), "base.txt", "base\n");
        commit_all(repo.path(), "base");
        run(repo.path(), &["checkout", "-b", "feature"]);
        write_file(repo.path(), "feature.txt", "feature\n");
        commit_all(repo.path(), "feature work");
        run(repo.path(), &["checkout", "main"]);
        write_file(repo.path(), "main.txt", "main\n");
        commit_all(repo.path(), "main work");
        run(repo.path(), &["merge", "--no-ff", "feature", "-m", "merge feature"]);

        let head = git(repo.path(), &["rev-parse", "HEAD"]).unwrap();
        let detail = commit_detail(repo.path(), &head).unwrap();
        assert_eq!(detail.subject, "merge feature");
        assert_eq!(detail.parents.len(), 2);
        assert!(
            detail
                .files
                .iter()
                .any(|file| file.path == "feature.txt" && file.status == "A"),
            "merge detail files: {:?}",
            detail.files
        );

        let diff = commit_file_diff(repo.path(), &head, "feature.txt".to_string()).unwrap();
        assert!(diff.diff.contains("+feature"), "diff: {}", diff.diff);
    }

    #[test]
    fn commit_graph_skips_stash_refs_and_orders_topologically() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "first");
        write_file(repo.path(), "a.txt", "two\n");
        commit_all(repo.path(), "second");
        write_file(repo.path(), "a.txt", "dirty\n");
        run(repo.path(), &["stash", "push", "-m", "noise"]);

        let graph = commit_graph(repo.path(), 50).unwrap();
        assert_eq!(graph.commits.len(), 2, "stash refs must not appear");
        assert_eq!(graph.commits[0].subject, "second");
        assert_eq!(graph.commits[1].subject, "first");
        assert_eq!(graph.commits[0].parents.len(), 1);
        assert!(graph.commits[0].refs.iter().any(|r| r.contains("main")));
        assert_eq!(graph.commits[0].email, "test@kgit.dev");
    }

    #[test]
    fn commit_graph_interleaves_branches_by_commit_date() {
        let repo = TempRepo::new();
        let commit_at = |message: &str, unix: i64| {
            write_file(repo.path(), "log.txt", message);
            run(repo.path(), &["add", "-A"]);
            let date = format!("{unix} +0000");
            let result = run_git_env(
                repo.path(),
                &["commit", "-m", message],
                &[("GIT_AUTHOR_DATE", &date), ("GIT_COMMITTER_DATE", &date)],
            );
            assert!(result.ok, "commit failed: {}", result.stderr);
        };
        let base = 1_767_261_600;
        commit_at("base", base);
        run(repo.path(), &["checkout", "-b", "side"]);
        commit_at("side one", base + 3600);
        run(repo.path(), &["checkout", "main"]);
        commit_at("main one", base + 7200);
        run(repo.path(), &["checkout", "side"]);
        commit_at("side two", base + 10800);

        let graph = commit_graph(repo.path(), 50).unwrap();
        let subjects: Vec<&str> = graph.commits.iter().map(|c| c.subject.as_str()).collect();
        // --topo-order would have kept "side two" and "side one" together.
        assert_eq!(subjects, vec!["side two", "main one", "side one", "base"]);
        assert_eq!(graph.commits[1].timestamp, base + 7200);
    }

    #[test]
    fn commit_tree_lists_every_file_at_that_commit() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "first");
        std::fs::create_dir_all(repo.path().join("docs")).unwrap();
        write_file(repo.path(), "docs/b.md", "two\n");
        commit_all(repo.path(), "second");

        let first = git(repo.path(), &["rev-parse", "HEAD~1"]).unwrap();
        assert_eq!(commit_tree(repo.path(), first.trim()).unwrap(), vec!["a.txt"]);
        assert_eq!(commit_tree(repo.path(), "HEAD").unwrap(), vec!["a.txt", "docs/b.md"]);
        assert!(commit_tree(repo.path(), "--output=x").is_err());
    }

    #[test]
    fn commit_graph_is_empty_for_a_fresh_repository() {
        let repo = TempRepo::new();
        let graph = commit_graph(repo.path(), 50).unwrap();
        assert!(graph.commits.is_empty());

        let state = repository_state(repo.path()).unwrap();
        assert_eq!(state.head, "unborn");
        assert!(state.files.is_empty());
    }

    #[test]
    fn conflict_exposes_base_ours_theirs_and_merging_state() {
        let repo = TempRepo::new();
        write_file(repo.path(), "file.txt", "base\n");
        commit_all(repo.path(), "base");
        run(repo.path(), &["checkout", "-b", "feature"]);
        write_file(repo.path(), "file.txt", "theirs\n");
        commit_all(repo.path(), "theirs");
        run(repo.path(), &["checkout", "main"]);
        write_file(repo.path(), "file.txt", "ours\n");
        commit_all(repo.path(), "ours");

        let merge = run_git(repo.path(), &["merge", "feature"]);
        assert!(!merge.ok, "merge must conflict");

        let state = repository_state(repo.path()).unwrap();
        assert!(state.merging);
        assert_eq!(state.operation, Some(operation::Operation::Merge));
        assert!(state
            .files
            .iter()
            .any(|file| file.path == "file.txt" && file.group == FileGroup::Conflicted));

        let conflict = conflict_file(repo.path(), "file.txt".to_string()).unwrap();
        assert_eq!(conflict.base.as_deref(), Some("base"));
        assert_eq!(conflict.ours.as_deref(), Some("ours"));
        assert_eq!(conflict.theirs.as_deref(), Some("theirs"));
        assert!(conflict.working.contains("<<<<<<<"));

        // Resolve, mark resolved, and confirm the conflict clears.
        fs::write(repo.path().join("file.txt"), "resolved\n").unwrap();
        run(repo.path(), &["add", "file.txt"]);
        let state = repository_state(repo.path()).unwrap();
        assert!(!state
            .files
            .iter()
            .any(|file| file.group == FileGroup::Conflicted));
    }

    #[test]
    fn detached_head_yields_no_phantom_branch() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "first");
        run(repo.path(), &["checkout", "--detach", "HEAD"]);

        let state = repository_state(repo.path()).unwrap();
        assert!(state.current_branch.is_none());
        assert_eq!(state.branches.len(), 1);
        assert_eq!(state.branches[0].name, "main");
        assert!(!state.branches[0].current);
    }

    #[test]
    fn untracked_file_diff_renders_synthetic_patch() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");
        write_file(repo.path(), "notes.md", "hello\nworld\n");

        let diff = render_untracked_file_diff(repo.path(), "notes.md").unwrap();
        assert!(diff.contains("--- /dev/null"));
        assert!(diff.contains("+hello"));
        assert!(diff.contains("+world"));
        assert!(!diff.contains("\\ No newline at end of file"));
    }

    // ---- success paths for the action dispatcher ----

    #[test]
    fn stage_then_commit_advances_head_and_cleans_tree() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");

        write_file(repo.path(), "b.txt", "content\n");
        let mut stage = act("stage");
        stage.path = Some("b.txt".to_string());
        ok_action(repo.path(), &stage);
        assert!(repository_state(repo.path())
            .unwrap()
            .files
            .iter()
            .any(|f| f.path == "b.txt" && f.group == FileGroup::Staged));

        let mut commit = act("commit");
        commit.message = Some("add b".to_string());
        ok_action(repo.path(), &commit);

        assert_eq!(head_subject(repo.path()), "add b");
        assert!(repository_state(repo.path()).unwrap().files.is_empty());
    }

    #[test]
    fn unstage_and_discard_return_file_to_pristine_state() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");

        write_file(repo.path(), "a.txt", "two\n");
        run(repo.path(), &["add", "a.txt"]);

        let mut unstage = act("unstage");
        unstage.path = Some("a.txt".to_string());
        ok_action(repo.path(), &unstage);
        assert!(repository_state(repo.path())
            .unwrap()
            .files
            .iter()
            .all(|f| f.group != FileGroup::Staged));

        let mut discard = act("discard");
        discard.path = Some("a.txt".to_string());
        ok_action(repo.path(), &discard);
        assert!(repository_state(repo.path()).unwrap().files.is_empty());
        assert_eq!(fs::read_to_string(repo.path().join("a.txt")).unwrap(), "one\n");
    }

    #[test]
    fn clean_untracked_removes_the_file() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");
        write_file(repo.path(), "junk.tmp", "garbage\n");

        let mut clean = act("cleanUntracked");
        clean.path = Some("junk.tmp".to_string());
        ok_action(repo.path(), &clean);
        assert!(!repo.path().join("junk.tmp").exists());
    }

    #[test]
    fn amend_rewrites_the_head_commit_message() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "typo");

        let mut amend = act("commitAmend");
        amend.message = Some("fixed message".to_string());
        ok_action(repo.path(), &amend);
        assert_eq!(head_subject(repo.path()), "fixed message");
    }

    #[test]
    fn branch_lifecycle_create_checkout_and_delete() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");

        let mut create = act("createBranch");
        create.branch = Some("feature".to_string());
        ok_action(repo.path(), &create);
        assert_eq!(
            repository_state(repo.path()).unwrap().current_branch.as_deref(),
            Some("feature")
        );

        let mut checkout = act("checkoutBranch");
        checkout.branch = Some("main".to_string());
        ok_action(repo.path(), &checkout);

        let mut delete = act("deleteBranch");
        delete.branch = Some("feature".to_string());
        ok_action(repo.path(), &delete);
        assert!(repository_state(repo.path())
            .unwrap()
            .branches
            .iter()
            .all(|b| b.name != "feature"));
    }

    #[test]
    fn tag_create_and_delete_round_trip() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");

        let mut create = act("createTag");
        create.branch = Some("v1.0.0".to_string());
        ok_action(repo.path(), &create);
        assert_eq!(repository_state(repo.path()).unwrap().tags, vec!["v1.0.0"]);

        let mut delete = act("deleteTag");
        delete.branch = Some("v1.0.0".to_string());
        ok_action(repo.path(), &delete);
        assert!(repository_state(repo.path()).unwrap().tags.is_empty());
    }

    #[test]
    fn stash_create_apply_and_drop_round_trip() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");
        write_file(repo.path(), "a.txt", "dirty\n");

        let mut create = act("stashCreate");
        create.message = Some("wip".to_string());
        ok_action(repo.path(), &create);
        assert!(repository_state(repo.path()).unwrap().files.is_empty());
        assert_eq!(repository_state(repo.path()).unwrap().stashes.len(), 1);

        let mut apply = act("stashApply");
        apply.target = Some("stash@{0}".to_string());
        ok_action(repo.path(), &apply);
        assert_eq!(fs::read_to_string(repo.path().join("a.txt")).unwrap(), "dirty\n");

        let mut drop = act("stashDrop");
        drop.target = Some("stash@{0}".to_string());
        ok_action(repo.path(), &drop);
        assert!(repository_state(repo.path()).unwrap().stashes.is_empty());
    }

    #[test]
    fn cherry_pick_and_revert_apply_and_undo_a_change() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "base\n");
        commit_all(repo.path(), "base");
        run(repo.path(), &["checkout", "-b", "feature"]);
        write_file(repo.path(), "feature.txt", "feature\n");
        commit_all(repo.path(), "feature commit");
        let feature_hash = git(repo.path(), &["rev-parse", "HEAD"]).unwrap();
        run(repo.path(), &["checkout", "main"]);

        let mut pick = act("cherryPick");
        pick.target = Some(feature_hash);
        ok_action(repo.path(), &pick);
        assert!(repo.path().join("feature.txt").exists());

        let head = git(repo.path(), &["rev-parse", "HEAD"]).unwrap();
        let mut revert = act("revert");
        revert.target = Some(head);
        ok_action(repo.path(), &revert);
        assert!(!repo.path().join("feature.txt").exists());
    }

    #[test]
    fn reset_modes_move_head_and_control_the_index() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "first");
        write_file(repo.path(), "a.txt", "two\n");
        commit_all(repo.path(), "second");

        // soft: HEAD moves back, change stays staged.
        let mut soft = act("reset");
        soft.target = Some("HEAD~1".to_string());
        soft.mode = Some("soft".to_string());
        ok_action(repo.path(), &soft);
        assert_eq!(head_subject(repo.path()), "first");
        assert!(repository_state(repo.path())
            .unwrap()
            .files
            .iter()
            .any(|f| f.group == FileGroup::Staged));

        // hard: index and worktree return to HEAD.
        let mut hard = act("reset");
        hard.target = Some("HEAD".to_string());
        hard.mode = Some("hard".to_string());
        ok_action(repo.path(), &hard);
        assert!(repository_state(repo.path()).unwrap().files.is_empty());
    }

    #[test]
    fn merge_fast_forward_advances_head() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "base");
        run(repo.path(), &["checkout", "-b", "feature"]);
        write_file(repo.path(), "b.txt", "two\n");
        commit_all(repo.path(), "feature work");
        run(repo.path(), &["checkout", "main"]);

        let mut merge = act("merge");
        merge.target = Some("feature".to_string());
        ok_action(repo.path(), &merge);
        assert_eq!(head_subject(repo.path()), "feature work");
    }

    #[test]
    fn rebase_replays_commits_onto_target() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "base");
        run(repo.path(), &["checkout", "-b", "feature"]);
        write_file(repo.path(), "feature.txt", "f\n");
        commit_all(repo.path(), "feature work");
        run(repo.path(), &["checkout", "main"]);
        write_file(repo.path(), "main.txt", "m\n");
        commit_all(repo.path(), "main work");
        run(repo.path(), &["checkout", "feature"]);

        let mut rebase = act("rebase");
        rebase.target = Some("main".to_string());
        ok_action(repo.path(), &rebase);
        // feature now sits on top of main work.
        let parents = git(repo.path(), &["log", "--format=%s"]).unwrap();
        assert!(parents.contains("main work"));
        assert_eq!(head_subject(repo.path()), "feature work");
    }

    #[test]
    fn checkout_remote_tracks_and_checkout_commit_detaches() {
        // Build an "origin" by cloning so a remote-tracking branch exists.
        let origin = TempRepo::new();
        write_file(origin.path(), "a.txt", "one\n");
        commit_all(origin.path(), "init");
        run(origin.path(), &["checkout", "-b", "released"]);
        write_file(origin.path(), "b.txt", "two\n");
        commit_all(origin.path(), "release work");
        run(origin.path(), &["checkout", "main"]);

        let clone_dir =
            std::env::temp_dir().join(format!("kgit-clone-{}", std::process::id()));
        fs::remove_dir_all(&clone_dir).ok();
        run(
            std::env::temp_dir().as_path(),
            &[
                "clone",
                origin.path().to_str().unwrap(),
                clone_dir.to_str().unwrap(),
            ],
        );

        let mut track = act("checkoutRemote");
        track.target = Some("origin/released".to_string());
        ok_action(&clone_dir, &track);
        assert_eq!(
            repository_state(&clone_dir).unwrap().current_branch.as_deref(),
            Some("released")
        );

        let head = git(&clone_dir, &["rev-parse", "HEAD"]).unwrap();
        let mut detach = act("checkoutCommit");
        detach.target = Some(head);
        ok_action(&clone_dir, &detach);
        assert!(repository_state(&clone_dir).unwrap().current_branch.is_none());

        fs::remove_dir_all(&clone_dir).ok();
    }

    // ---- hunk staging, file content, blame, history, conflict save ----

    #[test]
    fn apply_hunk_stages_then_unstages_a_patch() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\ntwo\nthree\n");
        commit_all(repo.path(), "init");
        write_file(repo.path(), "a.txt", "one\nCHANGED\nthree\n");

        let patch = git(repo.path(), &["diff", "--", "a.txt"]).unwrap() + "\n";

        let staged = apply_hunk_patch(repo.path(), &patch, "stage").unwrap();
        assert!(staged.ok, "stage failed: {}", staged.stderr);
        assert!(repository_state(repo.path())
            .unwrap()
            .files
            .iter()
            .any(|f| f.group == FileGroup::Staged));

        let staged_patch = git(repo.path(), &["diff", "--cached", "--", "a.txt"]).unwrap() + "\n";
        let unstaged = apply_hunk_patch(repo.path(), &staged_patch, "unstage").unwrap();
        assert!(unstaged.ok, "unstage failed: {}", unstaged.stderr);
        assert!(repository_state(repo.path())
            .unwrap()
            .files
            .iter()
            .all(|f| f.group != FileGroup::Staged));
    }

    #[test]
    fn apply_hunk_rejects_unknown_mode() {
        assert!(hunk_args("frobnicate").is_err());
    }

    #[test]
    fn file_content_reads_staged_and_working_versions() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "committed\n");
        commit_all(repo.path(), "init");
        write_file(repo.path(), "a.txt", "working\n");

        assert_eq!(
            file_content(repo.path(), "a.txt".to_string(), true).unwrap(),
            "committed"
        );
        assert_eq!(
            file_content(repo.path(), "a.txt".to_string(), false).unwrap(),
            "working\n"
        );
    }

    #[test]
    fn blame_and_history_report_the_authoring_commit() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "line\n");
        commit_all(repo.path(), "first change");
        write_file(repo.path(), "a.txt", "line\nmore\n");
        commit_all(repo.path(), "second change");

        let blame = file_blame(repo.path(), "a.txt").unwrap();
        assert!(blame.contains("Test User"));
        assert!(blame.contains("line"));

        let history = file_history(repo.path(), "a.txt").unwrap();
        assert!(history.contains("first change"));
        assert!(history.contains("second change"));
    }

    #[test]
    fn file_diff_shows_staged_and_untracked_changes() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");

        // Untracked file: synthetic new-file patch on the unstaged side.
        write_file(repo.path(), "new.txt", "fresh\n");
        let untracked = file_diff(repo.path(), "new.txt".to_string(), false).unwrap();
        assert!(untracked.diff.contains("+fresh"));
        assert!(!untracked.binary);

        // Staged edit shows on the staged side.
        write_file(repo.path(), "a.txt", "two\n");
        run(repo.path(), &["add", "a.txt"]);
        let staged = file_diff(repo.path(), "a.txt".to_string(), true).unwrap();
        assert!(staged.diff.contains("+two"));
    }

    #[test]
    fn save_conflict_resolution_writes_working_file() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");

        conflict_write(repo.path(), "a.txt", "resolved contents\n");
        assert_eq!(
            fs::read_to_string(repo.path().join("a.txt")).unwrap(),
            "resolved contents\n"
        );
    }

    // Mirror of save_conflict_resolution's core without the Tauri State.
    fn conflict_write(root: &Path, path: &str, content: &str) {
        validate_repo_relative_path(path).unwrap();
        fs::write(root.join(path), content).unwrap();
    }

    // ---- repository discovery, creation, cloning ----

    #[test]
    fn discover_repo_root_finds_toplevel_from_subdirectory() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");
        fs::create_dir_all(repo.path().join("nested/deep")).unwrap();

        let found = discover_repo_root(&repo.path().join("nested/deep")).unwrap();
        // Compare canonicalized paths (temp dirs may be symlinked, e.g. /var vs /private/var).
        assert_eq!(
            fs::canonicalize(&found).unwrap(),
            fs::canonicalize(repo.path()).unwrap()
        );
    }

    #[test]
    fn discover_repo_root_errors_outside_any_repository() {
        let dir = std::env::temp_dir().join(format!("kgit-notrepo-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        assert!(discover_repo_root(&dir).is_err());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn clone_from_a_local_source_reproduces_history() {
        let origin = TempRepo::new();
        write_file(origin.path(), "a.txt", "one\n");
        commit_all(origin.path(), "seed");

        let target = std::env::temp_dir().join(format!("kgit-clonetgt-{}", std::process::id()));
        fs::remove_dir_all(&target).ok();
        let parent = target.parent().unwrap();
        let result = run_git(
            parent,
            &["clone", "--", origin.path().to_str().unwrap(), target.to_str().unwrap()],
        );
        assert!(result.ok, "clone failed: {}", result.stderr);

        let state = repository_state(&target).unwrap();
        assert!(state.remotes.iter().any(|r| r == "origin"));
        assert_eq!(head_subject(&target), "seed");
        fs::remove_dir_all(&target).ok();
    }

    // ---- failure paths: "what happens if they fail" ----

    #[test]
    fn commit_with_nothing_staged_fails_cleanly() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");

        let mut commit = act("commit");
        commit.message = Some("empty".to_string());
        let result = run_action(repo.path(), &commit).unwrap();
        assert!(!result.ok, "expected failure with a clean tree");
        assert!(!result.stdout.is_empty() || !result.stderr.is_empty());
        // A failed action still asks the UI to refresh so state stays accurate.
        assert!(result.refresh);
    }

    #[test]
    fn deleting_an_unmerged_branch_fails_until_forced() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");
        run(repo.path(), &["checkout", "-b", "feature"]);
        write_file(repo.path(), "b.txt", "two\n");
        commit_all(repo.path(), "unmerged work");
        run(repo.path(), &["checkout", "main"]);

        let mut delete = act("deleteBranch");
        delete.branch = Some("feature".to_string());
        let safe = run_action(repo.path(), &delete).unwrap();
        assert!(!safe.ok, "unmerged branch must not delete with -d");
        assert!(repository_state(repo.path())
            .unwrap()
            .branches
            .iter()
            .any(|b| b.name == "feature"));

        let mut force = act("deleteBranchForce");
        force.branch = Some("feature".to_string());
        ok_action(repo.path(), &force);
        assert!(repository_state(repo.path())
            .unwrap()
            .branches
            .iter()
            .all(|b| b.name != "feature"));
    }

    #[test]
    fn checking_out_a_missing_branch_reports_an_error() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");

        let mut checkout = act("checkoutBranch");
        checkout.branch = Some("does-not-exist".to_string());
        let result = run_action(repo.path(), &checkout).unwrap();
        assert!(!result.ok);
        assert!(result.stderr.to_lowercase().contains("did not match")
            || result.stderr.to_lowercase().contains("invalid reference")
            || !result.stderr.is_empty());
    }

    #[test]
    fn fast_forward_pull_fails_when_histories_diverge() {
        let origin = TempRepo::new();
        write_file(origin.path(), "a.txt", "one\n");
        commit_all(origin.path(), "seed");

        let clone_dir = std::env::temp_dir().join(format!("kgit-pull-{}", std::process::id()));
        fs::remove_dir_all(&clone_dir).ok();
        run(
            std::env::temp_dir().as_path(),
            &["clone", origin.path().to_str().unwrap(), clone_dir.to_str().unwrap()],
        );
        // A plain clone has no local identity; this test commits into it directly.
        run(&clone_dir, &["config", "user.email", "test@kgit.dev"]);
        run(&clone_dir, &["config", "user.name", "Test User"]);
        run(&clone_dir, &["config", "commit.gpgsign", "false"]);

        // Diverge: origin gets a commit, clone gets a different one.
        write_file(origin.path(), "a.txt", "origin change\n");
        commit_all(origin.path(), "origin work");
        write_file(&clone_dir, "a.txt", "local change\n");
        commit_all(&clone_dir, "local work");

        let pull = act("pull");
        let result = run_action(&clone_dir, &pull).unwrap();
        assert!(!result.ok, "ff-only pull must refuse to merge divergent history");

        fs::remove_dir_all(&clone_dir).ok();
    }

    #[test]
    fn pull_works_on_a_branch_without_an_upstream() {
        let origin = TempRepo::new();
        write_file(origin.path(), "a.txt", "one\n");
        commit_all(origin.path(), "seed");
        run(origin.path(), &["branch", "feature"]);

        let clone_dir = std::env::temp_dir().join(format!("kgit-pull-noup-{}", std::process::id()));
        fs::remove_dir_all(&clone_dir).ok();
        run(
            std::env::temp_dir().as_path(),
            &["clone", origin.path().to_str().unwrap(), clone_dir.to_str().unwrap()],
        );
        // A local branch that tracks nothing, like one made with `git branch`.
        run(&clone_dir, &["checkout", "--no-track", "-b", "feature", "origin/feature"]);

        run(origin.path(), &["checkout", "feature"]);
        write_file(origin.path(), "a.txt", "two\n");
        commit_all(origin.path(), "origin work");
        run(&clone_dir, &["fetch", "origin"]);

        let result = run_action(&clone_dir, &act("pull")).unwrap();
        assert!(result.ok, "pull failed: {}", result.stderr);
        assert_eq!(fs::read_to_string(clone_dir.join("a.txt")).unwrap(), "two\n");
        let upstream = run(&clone_dir, &["rev-parse", "--abbrev-ref", "@{upstream}"]);
        assert_eq!(upstream.stdout.trim(), "origin/feature", "pull should set the upstream");

        // Every pull mode handles a branch without an upstream.
        for kind in ["pull", "pullMerge", "pullRebase"] {
            run(&clone_dir, &["branch", "--unset-upstream"]);
            let result = run_action(&clone_dir, &act(kind)).unwrap();
            assert!(result.ok, "{kind} failed: {}", result.stderr);
        }

        // No same-named branch on the remote: a clear error, not git's.
        run(&clone_dir, &["checkout", "-b", "local-only"]);
        let result = run_action(&clone_dir, &act("pull")).unwrap();
        assert!(!result.ok);
        assert!(result.stderr.contains("no upstream"), "{}", result.stderr);

        fs::remove_dir_all(&clone_dir).ok();
    }

    #[test]
    fn pull_fetches_first_and_reports_a_failed_fetch_on_its_own() {
        let origin = TempRepo::new();
        write_file(origin.path(), "a.txt", "one\n");
        commit_all(origin.path(), "seed");
        let clone_dir = std::env::temp_dir().join(format!("kgit-pull-fetch-{}", std::process::id()));
        fs::remove_dir_all(&clone_dir).ok();
        run(
            std::env::temp_dir().as_path(),
            &["clone", origin.path().to_str().unwrap(), clone_dir.to_str().unwrap()],
        );
        // New upstream work the clone has not fetched: the pull fetches it.
        write_file(origin.path(), "a.txt", "two\n");
        commit_all(origin.path(), "origin work");
        for kind in ["pull", "pullMerge", "pullRebase"] {
            let result = run_action(&clone_dir, &act(kind)).unwrap();
            assert!(result.ok, "{kind} failed: {}", result.stderr);
        }
        assert_eq!(fs::read_to_string(clone_dir.join("a.txt")).unwrap(), "two\n");

        // An unreachable remote: the error says the fetch failed and nothing merged.
        run(&clone_dir, &["remote", "set-url", "origin", "/definitely/not/a/remote"]);
        let result = run_action(&clone_dir, &act("pull")).unwrap();
        assert!(!result.ok);
        assert!(result.stderr.contains("nothing was merged"), "{}", result.stderr);
        fs::remove_dir_all(&clone_dir).ok();
    }

    #[test]
    fn commit_messages_go_through_stdin_verbatim() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "a\n");
        let mut stage = act("stage");
        stage.path = Some("a.txt".to_string());
        assert!(run_action(repo.path(), &stage).unwrap().ok);
        let mut commit = act("commit");
        // Starts like an option and spans lines: neither may change it.
        commit.message = Some("--amend is not a flag here\n\nbody line".to_string());
        let result = run_action(repo.path(), &commit).unwrap();
        assert!(result.ok, "{}", result.stderr);
        let message = run(repo.path(), &["log", "-1", "--format=%B"]).stdout;
        assert_eq!(message.trim_end(), "--amend is not a flag here\n\nbody line");
    }

    #[test]
    fn conflicting_merge_can_be_aborted() {
        let repo = TempRepo::new();
        write_file(repo.path(), "file.txt", "base\n");
        commit_all(repo.path(), "base");
        run(repo.path(), &["checkout", "-b", "feature"]);
        write_file(repo.path(), "file.txt", "theirs\n");
        commit_all(repo.path(), "theirs");
        run(repo.path(), &["checkout", "main"]);
        write_file(repo.path(), "file.txt", "ours\n");
        commit_all(repo.path(), "ours");

        let mut merge = act("merge");
        merge.target = Some("feature".to_string());
        let result = run_action(repo.path(), &merge).unwrap();
        assert!(!result.ok, "merge should conflict");
        assert!(repository_state(repo.path()).unwrap().merging);

        let abort = act("mergeAbort");
        ok_action(repo.path(), &abort);
        assert!(!repository_state(repo.path()).unwrap().merging);
        assert_eq!(fs::read_to_string(repo.path().join("file.txt")).unwrap(), "ours\n");
    }

    #[test]
    fn conflicting_merge_can_be_resolved_and_continued() {
        let repo = TempRepo::new();
        write_file(repo.path(), "file.txt", "base\n");
        commit_all(repo.path(), "base");
        run(repo.path(), &["checkout", "-b", "feature"]);
        write_file(repo.path(), "file.txt", "theirs\n");
        commit_all(repo.path(), "theirs");
        run(repo.path(), &["checkout", "main"]);
        write_file(repo.path(), "file.txt", "ours\n");
        commit_all(repo.path(), "ours");

        let mut merge = act("merge");
        merge.target = Some("feature".to_string());
        assert!(!run_action(repo.path(), &merge).unwrap().ok);

        // Resolve via markResolved, then continue.
        fs::write(repo.path().join("file.txt"), "resolved\n").unwrap();
        let mut resolved = act("markResolved");
        resolved.path = Some("file.txt".to_string());
        ok_action(repo.path(), &resolved);

        let cont = act("mergeContinue");
        let result = run_action(repo.path(), &cont).unwrap();
        assert!(result.ok, "merge --continue failed: {}", result.stderr);
        assert!(!repository_state(repo.path()).unwrap().merging);
        assert_eq!(repository_state(repo.path()).unwrap().head.len() >= 4, true);
    }

    /// main and `feature` both change file.txt from "base"; HEAD is main.
    /// Returns the hash of feature's commit.
    fn diverged_file(root: &Path) -> String {
        write_file(root, "file.txt", "base\n");
        commit_all(root, "base");
        run(root, &["checkout", "-b", "feature"]);
        write_file(root, "file.txt", "theirs\n");
        commit_all(root, "theirs");
        let theirs = git(root, &["rev-parse", "HEAD"]).unwrap();
        run(root, &["checkout", "main"]);
        write_file(root, "file.txt", "ours\n");
        commit_all(root, "ours");
        theirs
    }

    #[test]
    fn conflicting_cherry_pick_reports_the_operation() {
        let repo = TempRepo::new();
        let theirs = diverged_file(repo.path());
        assert!(!run_git(repo.path(), &["cherry-pick", &theirs]).ok, "cherry-pick must conflict");
        let state = repository_state(repo.path()).unwrap();
        assert!(state.cherry_picking);
        assert!(!state.merging && !state.rebasing && !state.reverting);
        assert_eq!(state.operation, Some(operation::Operation::CherryPick));
        let status = worktree_status(repo.path(), &git_dir(repo.path())).unwrap();
        assert_eq!(status.operation, Some(operation::Operation::CherryPick));
    }

    #[test]
    fn conflicting_revert_reports_the_operation() {
        let repo = TempRepo::new();
        write_file(repo.path(), "file.txt", "one\n");
        commit_all(repo.path(), "one");
        write_file(repo.path(), "file.txt", "two\n");
        commit_all(repo.path(), "two");
        write_file(repo.path(), "file.txt", "three\n");
        commit_all(repo.path(), "three");
        assert!(!run_git(repo.path(), &["revert", "--no-edit", "HEAD~1"]).ok, "revert must conflict");
        let state = repository_state(repo.path()).unwrap();
        assert!(state.reverting);
        assert!(!state.merging && !state.rebasing && !state.cherry_picking);
        assert_eq!(state.operation, Some(operation::Operation::Revert));
    }

    fn current_operation(root: &Path) -> Option<operation::Operation> {
        repository_state(root).unwrap().operation
    }

    /// A conflicting cherry-pick of feature's commit onto main.
    fn paused_cherry_pick(root: &Path) {
        let theirs = diverged_file(root);
        let mut pick = act("cherryPick");
        pick.target = Some(theirs);
        assert!(!run_action(root, &pick).unwrap().ok, "cherry-pick must conflict");
        assert_eq!(current_operation(root), Some(operation::Operation::CherryPick));
    }

    /// A conflicting revert of the middle of three edits to one line.
    fn paused_revert(root: &Path) {
        for content in ["one", "two", "three"] {
            write_file(root, "file.txt", &format!("{content}\n"));
            commit_all(root, content);
        }
        let mut revert = act("revert");
        revert.target = Some("HEAD~1".to_string());
        assert!(!run_action(root, &revert).unwrap().ok, "revert must conflict");
        assert_eq!(current_operation(root), Some(operation::Operation::Revert));
    }

    fn resolve_file(root: &Path) {
        fs::write(root.join("file.txt"), "resolved\n").unwrap();
        let mut stage = act("stage");
        stage.path = Some("file.txt".to_string());
        ok_action(root, &stage);
    }

    #[test]
    fn conflicting_cherry_pick_can_be_aborted() {
        let repo = TempRepo::new();
        paused_cherry_pick(repo.path());
        ok_action(repo.path(), &act("cherryPickAbort"));
        assert_eq!(current_operation(repo.path()), None);
        assert_eq!(head_subject(repo.path()), "ours");
        assert_eq!(fs::read_to_string(repo.path().join("file.txt")).unwrap(), "ours\n");
    }

    #[test]
    fn conflicting_cherry_pick_can_be_resolved_and_continued() {
        let repo = TempRepo::new();
        paused_cherry_pick(repo.path());
        resolve_file(repo.path());
        ok_action(repo.path(), &act("cherryPickContinue"));
        assert_eq!(head_subject(repo.path()), "theirs");
        assert_eq!(current_operation(repo.path()), None);
        assert!(!repository_state(repo.path()).unwrap().cherry_picking);
    }

    #[test]
    fn conflicting_cherry_pick_can_be_skipped() {
        let repo = TempRepo::new();
        paused_cherry_pick(repo.path());
        ok_action(repo.path(), &act("cherryPickSkip"));
        assert_eq!(current_operation(repo.path()), None);
        assert_eq!(head_subject(repo.path()), "ours");
    }

    #[test]
    fn conflicting_revert_can_be_aborted() {
        let repo = TempRepo::new();
        paused_revert(repo.path());
        ok_action(repo.path(), &act("revertAbort"));
        assert_eq!(current_operation(repo.path()), None);
        assert_eq!(head_subject(repo.path()), "three");
        assert_eq!(fs::read_to_string(repo.path().join("file.txt")).unwrap(), "three\n");
    }

    #[test]
    fn conflicting_revert_can_be_resolved_and_continued() {
        let repo = TempRepo::new();
        paused_revert(repo.path());
        resolve_file(repo.path());
        ok_action(repo.path(), &act("revertContinue"));
        assert_eq!(head_subject(repo.path()), "Revert \"two\"");
        assert_eq!(current_operation(repo.path()), None);
        assert!(!repository_state(repo.path()).unwrap().reverting);
    }

    #[test]
    fn conflicting_revert_can_be_skipped() {
        let repo = TempRepo::new();
        paused_revert(repo.path());
        ok_action(repo.path(), &act("revertSkip"));
        assert_eq!(current_operation(repo.path()), None);
        assert_eq!(head_subject(repo.path()), "three");
    }

    #[test]
    fn every_continue_and_skip_runs_without_an_editor() {
        for kind in [
            "mergeContinue",
            "rebaseContinue",
            "rebaseSkip",
            "cherryPickContinue",
            "cherryPickSkip",
            "revertContinue",
            "revertSkip",
            "amContinue",
            "amSkip",
        ] {
            assert!(runs_without_editor(kind), "{kind} must run with GIT_EDITOR=true");
        }
        for kind in ["commit", "rebaseAbort", "cherryPickAbort", "revertAbort", "amAbort"] {
            assert!(!runs_without_editor(kind), "{kind} does not continue a sequence");
        }
    }

    #[test]
    fn rebase_step_can_be_skipped() {
        let repo = TempRepo::new();
        diverged_file(repo.path());
        run(repo.path(), &["checkout", "feature"]);
        let mut rebase = act("rebase");
        rebase.target = Some("main".to_string());
        assert!(!run_action(repo.path(), &rebase).unwrap().ok, "rebase must conflict");
        assert_eq!(current_operation(repo.path()), Some(operation::Operation::Rebase));
        ok_action(repo.path(), &act("rebaseSkip"));
        assert_eq!(current_operation(repo.path()), None);
        // feature's only commit was skipped, so it now sits on main's tip.
        assert_eq!(head_subject(repo.path()), "ours");
        assert_eq!(repository_state(repo.path()).unwrap().current_branch.as_deref(), Some("feature"));
    }

    #[test]
    fn paused_am_can_be_aborted() {
        let repo = TempRepo::new();
        let theirs = diverged_file(repo.path());
        let patches = repo.path().join(".git").join("kgit-test-patches");
        let patches_arg = patches.display().to_string();
        run(repo.path(), &["format-patch", "-1", &theirs, "-o", &patches_arg]);
        let patch = fs::read_dir(&patches).unwrap().next().unwrap().unwrap().path();
        let applied = run_git(repo.path(), &["am", "-3", &patch.display().to_string()]);
        assert!(!applied.ok, "am must conflict");

        let state = repository_state(repo.path()).unwrap();
        assert_eq!(state.operation, Some(operation::Operation::Am));
        assert!(!state.rebasing, "a paused am is not a rebase");

        ok_action(repo.path(), &act("amAbort"));
        assert_eq!(current_operation(repo.path()), None);
        assert_eq!(head_subject(repo.path()), "ours");
    }

    #[test]
    fn stdin_larger_than_a_pipe_buffer_does_not_deadlock() {
        let repo = TempRepo::new();
        write_file(repo.path(), ".gitignore", "ignored/\n");
        commit_all(repo.path(), "init");
        let input: String = (0..20_000).map(|n| format!("ignored/file-{n}\n")).collect();
        let root = repo.path().to_path_buf();
        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let result = run_git_with_stdin(&root, &["check-ignore", "--stdin", "--no-index"], &input);
            let _ = sender.send(result);
        });
        let result = receiver
            .recv_timeout(std::time::Duration::from_secs(60))
            .expect("check-ignore with a large stdin must not deadlock");
        assert!(result.ok, "{}", result.stderr);
        assert_eq!(result.stdout.lines().count(), 20_000);
    }

    #[test]
    fn stdin_write_failure_still_reports_gits_own_error() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");
        let input = "x".repeat(8 * 1024 * 1024);
        let result = run_git_with_stdin(repo.path(), &["rev-parse", "--verify", "refs/heads/does-not-exist"], &input);
        assert!(!result.ok);
        assert_ne!(result.code, -1, "git ran and exited: {}", result.stderr);
        assert!(!result.stderr.to_lowercase().contains("broken pipe"), "{}", result.stderr);
        assert!(result.stderr.contains("fatal"), "expected git's own message, got: {}", result.stderr);
    }

    #[test]
    fn applying_a_corrupt_hunk_fails_without_touching_the_index() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");

        let bogus = "diff --git a/a.txt b/a.txt\n@@ -99,3 +99,3 @@\n-nonexistent\n+garbage\n";
        let result = apply_hunk_patch(repo.path(), bogus, "stage").unwrap();
        assert!(!result.ok, "corrupt patch must not apply");
        assert!(repository_state(repo.path()).unwrap().files.is_empty());
    }

    #[test]
    fn actions_reject_option_injection_and_traversal_before_running() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");

        // Ref argument that looks like an option is rejected up front.
        let mut evil_branch = act("checkoutBranch");
        evil_branch.branch = Some("--orphan".to_string());
        assert!(run_action(repo.path(), &evil_branch).is_err());

        // Path escaping the repo is rejected up front.
        let mut evil_path = act("stage");
        evil_path.path = Some("../outside.txt".to_string());
        assert!(run_action(repo.path(), &evil_path).is_err());
    }

    #[test]
    fn a_file_named_like_an_option_is_staged_as_a_path() {
        // Regression for the `--` separator fix: a real file called `-a.txt`
        // must be added as a pathspec, not interpreted as `git add -a`.
        let repo = TempRepo::new();
        write_file(repo.path(), "keep.txt", "keep\n");
        commit_all(repo.path(), "init");
        write_file(repo.path(), "-a.txt", "tricky\n");

        let mut stage = act("stage");
        stage.path = Some("-a.txt".to_string());
        let result = run_action(repo.path(), &stage).unwrap();
        assert!(result.ok, "staging a dash-named file failed: {}", result.stderr);
        assert!(repository_state(repo.path())
            .unwrap()
            .files
            .iter()
            .any(|f| f.path == "-a.txt" && f.group == FileGroup::Staged));
    }

    #[test]
    fn parses_worktree_porcelain_metadata() {
        let out = "\
worktree /repos/kgit
HEAD 1111111111111111111111111111111111111111
branch refs/heads/main

worktree /repos/kgit-review
HEAD 2222222222222222222222222222222222222222
branch refs/heads/feature/review
locked demo machine

worktree /repos/kgit-old
HEAD 3333333333333333333333333333333333333333
detached
prunable gitdir file points to non-existent location
";
        let worktrees = parse_worktrees(out, Path::new("/repos/kgit-review"));

        assert_eq!(worktrees.len(), 3);
        assert_eq!(worktrees[0].path, "/repos/kgit");
        assert_eq!(worktrees[0].branch.as_deref(), Some("main"));
        assert_eq!(worktrees[0].head, "11111111");
        assert!(worktrees[0].main);
        assert!(!worktrees[0].current);

        assert_eq!(worktrees[1].branch.as_deref(), Some("feature/review"));
        assert!(worktrees[1].locked);
        assert_eq!(worktrees[1].lock_reason.as_deref(), Some("demo machine"));
        assert!(worktrees[1].current);
        assert!(!worktrees[1].main);

        assert!(worktrees[2].detached);
        assert!(worktrees[2].branch.is_none());
        assert!(worktrees[2].prunable);
        assert!(!worktrees[2].locked);
    }

    #[test]
    fn builds_worktree_action_args() {
        let mut add = act("worktreeAdd");
        add.path = Some("/repos/kgit-fix".to_string());
        add.branch = Some("fix/lanes".to_string());
        assert_eq!(
            action_args(&add).unwrap(),
            vec!["worktree", "add", "/repos/kgit-fix", "fix/lanes"]
        );

        add.mode = Some("new".to_string());
        add.target = Some("main".to_string());
        assert_eq!(
            action_args(&add).unwrap(),
            vec!["worktree", "add", "-b", "fix/lanes", "/repos/kgit-fix", "main"]
        );

        let mut detach = act("worktreeAdd");
        detach.mode = Some("detach".to_string());
        detach.path = Some("/repos/kgit-v1".to_string());
        detach.target = Some("v0.1.0".to_string());
        assert_eq!(
            action_args(&detach).unwrap(),
            vec!["worktree", "add", "--detach", "/repos/kgit-v1", "v0.1.0"]
        );

        let mut remove = act("worktreeRemove");
        remove.path = Some("/repos/kgit-fix".to_string());
        assert_eq!(
            action_args(&remove).unwrap(),
            vec!["worktree", "remove", "/repos/kgit-fix"]
        );
        remove.kind = "worktreeRemoveForce".to_string();
        assert_eq!(
            action_args(&remove).unwrap(),
            vec!["worktree", "remove", "--force", "/repos/kgit-fix"]
        );

        assert_eq!(
            action_args(&act("worktreePrune")).unwrap(),
            vec!["worktree", "prune", "-v"]
        );
    }

    #[test]
    fn rejects_unsafe_worktree_paths() {
        let mut add = act("worktreeAdd");
        add.branch = Some("fix/lanes".to_string());

        add.path = Some("relative/dir".to_string());
        assert!(action_args(&add).is_err(), "relative paths must be rejected");

        add.path = Some("--force".to_string());
        assert!(action_args(&add).is_err(), "option-like paths must be rejected");

        add.path = Some("  ".to_string());
        assert!(action_args(&add).is_err(), "blank paths must be rejected");

        let mut add = act("worktreeAdd");
        add.path = Some("/repos/kgit-fix".to_string());
        assert!(action_args(&add).is_err(), "branch is required");
    }

    #[test]
    fn worktree_add_list_remove_and_prune_roundtrip() {
        let repo = TempRepo::new();
        write_file(repo.path(), "README.md", "hello\n");
        commit_all(repo.path(), "init");

        let linked = std::env::temp_dir().join(format!(
            "kgit-test-wt-{}-{}",
            std::process::id(),
            REPO_COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        let linked_str = linked.display().to_string();

        // Add a worktree on a new branch cut from main.
        let mut add = act("worktreeAdd");
        add.mode = Some("new".to_string());
        add.branch = Some("feature/wt".to_string());
        add.path = Some(linked_str.clone());
        add.target = Some("main".to_string());
        let result = run_action(repo.path(), &add).unwrap();
        assert!(result.ok, "worktree add failed: {}", result.stderr);

        let state = repository_state(repo.path()).unwrap();
        assert_eq!(state.worktrees.len(), 2);
        let entry = state
            .worktrees
            .iter()
            .find(|w| w.branch.as_deref() == Some("feature/wt"))
            .expect("linked worktree listed");
        assert!(!entry.main);
        assert!(!entry.current);

        // The linked worktree is itself a usable repository root.
        let linked_state = repository_state(&linked).unwrap();
        assert_eq!(linked_state.current_branch.as_deref(), Some("feature/wt"));
        assert!(
            linked_state.worktrees.iter().any(|w| w.current && !w.main),
            "linked worktree should mark itself current"
        );

        // Removing the worktree that is currently open must be refused.
        let mut remove_self = act("worktreeRemove");
        remove_self.path = Some(linked_str.clone());
        assert!(run_action(&linked, &remove_self).is_err());

        // Removing it from the main worktree succeeds.
        let result = run_action(repo.path(), &remove_self).unwrap();
        assert!(result.ok, "worktree remove failed: {}", result.stderr);
        assert_eq!(repository_state(repo.path()).unwrap().worktrees.len(), 1);

        // A worktree whose directory vanished shows up as prunable, and prune clears it.
        let mut add = act("worktreeAdd");
        add.branch = Some("feature/wt".to_string());
        add.path = Some(linked_str.clone());
        let result = run_action(repo.path(), &add).unwrap();
        assert!(result.ok, "re-add failed: {}", result.stderr);
        fs::remove_dir_all(&linked).expect("delete worktree dir");

        let state = repository_state(repo.path()).unwrap();
        assert!(
            state.worktrees.iter().any(|w| w.prunable),
            "missing directory should be prunable"
        );

        let result = run_action(repo.path(), &act("worktreePrune")).unwrap();
        assert!(result.ok, "prune failed: {}", result.stderr);
        assert_eq!(repository_state(repo.path()).unwrap().worktrees.len(), 1);
    }

    // ---- default_base_branch ----

    #[test]
    fn default_base_branch_is_main_on_a_fresh_repo() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");

        assert_eq!(default_base_branch(repo.path()).unwrap(), "main");
    }

    #[test]
    fn default_base_branch_stays_main_after_switching_branches() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");
        run(repo.path(), &["checkout", "-b", "other"]);

        assert_eq!(default_base_branch(repo.path()).unwrap(), "main");
    }

    #[test]
    fn default_base_branch_falls_back_to_current_branch_without_main_or_master() {
        let dir = std::env::temp_dir().join(format!("kgit-test-trunk-{}", std::process::id()));
        fs::create_dir_all(&dir).expect("create temp repo dir");
        run(&dir, &["init", "-b", "trunk"]);
        run(&dir, &["config", "user.email", "test@kgit.dev"]);
        run(&dir, &["config", "user.name", "Test User"]);
        run(&dir, &["config", "commit.gpgsign", "false"]);
        write_file(&dir, "a.txt", "one\n");
        commit_all(&dir, "init");

        assert_eq!(default_base_branch(&dir).unwrap(), "trunk");

        fs::remove_dir_all(&dir).ok();
    }
}

#[cfg(test)]
mod state_tests {
    use super::*;

    #[test]
    fn a_failed_open_keeps_the_previous_root() {
        let previous = TempRepo::new();
        let slot = Mutex::new(previous.path().to_path_buf());
        let not_a_repo = std::env::temp_dir().join(format!(
            "kgit-not-a-repo-{}-{}",
            std::process::id(),
            REPO_COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        ));
        fs::create_dir_all(&not_a_repo).unwrap();
        let result = commit_root(&slot, not_a_repo.clone());
        fs::remove_dir_all(&not_a_repo).ok();
        assert!(result.is_err());
        assert_eq!(*slot.lock().unwrap(), previous.path());
    }

    #[test]
    fn a_successful_open_replaces_the_root() {
        let previous = TempRepo::new();
        let next = TempRepo::new();
        let slot = Mutex::new(previous.path().to_path_buf());
        let state = commit_root(&slot, next.path().to_path_buf()).unwrap();
        assert_eq!(state.root, next.path().display().to_string());
        assert_eq!(*slot.lock().unwrap(), next.path());
    }

    #[test]
    fn graph_pages_line_up_without_gaps_or_overlap() {
        let repo = TempRepo::new();
        for index in 0..7 {
            write_file(repo.path(), "a.txt", &format!("{index}\n"));
            commit_all(repo.path(), &format!("c{index}"));
        }
        let all = commit_graph_page(repo.path(), 100, 0).unwrap().commits;
        let first = commit_graph_page(repo.path(), 3, 0).unwrap().commits;
        let second = commit_graph_page(repo.path(), 3, 3).unwrap().commits;
        let rest = commit_graph_page(repo.path(), 3, 6).unwrap().commits;
        let paged: Vec<String> = first.iter().chain(&second).chain(&rest).map(|c| c.hash.clone()).collect();
        assert_eq!(paged, all.iter().map(|c| c.hash.clone()).collect::<Vec<_>>());
        assert_eq!(rest.len(), 1);
    }
    use crate::test_support::{commit_all, run, write_file, TempRepo, REPO_COUNTER};
    use std::sync::atomic::Ordering;

    #[test]
    fn parse_refs_splits_branches_remotes_and_tags() {
        let out = [
            "refs/heads/main\t*\tmain\torigin/main\tahead 1\t1700000000\t2 days ago\t1700000000",
            "refs/heads/topic\t \ttopic\t\t\t1690000000\t3 months ago\t1690000000",
            "refs/remotes/origin/HEAD\t \torigin/HEAD\t\t\t0\t\t0",
            "refs/remotes/origin/main\t \torigin/main\t\t\t1700000000\t2 days ago\t1700000000",
            "refs/tags/v1\t \tv1\t\t\t1600000000\tlong ago\t1600000000",
            "refs/tags/v2\t \tv2\t\t\t1650000000\tlong ago\t1650000000",
        ]
        .join("\n");
        let refs = parse_refs(&out);
        assert_eq!(refs.branches.len(), 2);
        assert!(refs.branches[0].current);
        assert_eq!(refs.branches[0].ahead, 1);
        assert_eq!(refs.remote_branches, vec!["origin/main"]);
        assert_eq!(refs.tags, vec!["v2", "v1"]);
    }

    #[test]
    fn remote_names_keep_first_seen_order_without_duplicates() {
        let out = "origin\tgit@x:a.git (fetch)\norigin\tgit@x:a.git (push)\nupstream\tgit@x:b.git (fetch)";
        assert_eq!(remote_names(out), vec!["origin", "upstream"]);
    }

    #[test]
    fn state_reports_identity_and_branch_names_with_slashes() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");
        run(repo.path(), &["branch", "feature/deep/name"]);
        let state = repository_state(repo.path()).unwrap();
        assert_eq!(state.user_email.as_deref(), Some("test@kgit.dev"));
        assert!(state.branches.iter().any(|b| b.name == "feature/deep/name"));
        assert_eq!(state.head.len(), 7);
        assert_eq!(state.current_branch.as_deref(), Some("main"));
    }

    #[test]
    fn merge_in_progress_is_reported_inside_a_linked_worktree() {
        let repo = TempRepo::new();
        write_file(repo.path(), "file.txt", "base\n");
        commit_all(repo.path(), "base");
        run(repo.path(), &["branch", "other"]);
        write_file(repo.path(), "file.txt", "main side\n");
        commit_all(repo.path(), "main side");

        let linked = std::env::temp_dir().join(format!(
            "kgit-test-wt-merge-{}-{}",
            std::process::id(),
            REPO_COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        run(repo.path(), &["worktree", "add", &linked.display().to_string(), "other"]);
        write_file(&linked, "file.txt", "other side\n");
        commit_all(&linked, "other side");
        assert!(!run_git(&linked, &["merge", "main"]).ok, "merge must conflict");

        // `.git` is a file in a linked worktree; the state must still see MERGE_HEAD.
        assert!(linked.join(".git").is_file());
        let state = repository_state(&linked).unwrap();
        assert!(state.merging, "merge banner must show in a linked worktree");
        assert!(!repository_state(repo.path()).unwrap().merging);

        run(&linked, &["merge", "--abort"]);
        run(repo.path(), &["worktree", "remove", "--force", &linked.display().to_string()]);
    }

    #[test]
    fn worktree_status_matches_the_full_state() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");
        write_file(repo.path(), "a.txt", "two\n");
        let quick = worktree_status(repo.path(), &git_dir(repo.path())).unwrap();
        let full = repository_state(repo.path()).unwrap();
        assert_eq!(quick.files.len(), full.files.len());
        assert_eq!(quick.head, full.head);
        assert_eq!(quick.current_branch, full.current_branch);
    }
}
