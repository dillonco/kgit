// Live updates: watch the open repository's working tree and git directory
// and tell the UI what kind of thing changed, so it refreshes only that part
// (status for an edited file, refs for a fetch or a commit made elsewhere).
//
// Loop safety: kGit's own reads must not write into the watched tree, or each
// refresh would trigger the next. `worktree_status` runs `status` with
// `--no-optional-locks` (no index stat refresh), and lock files are ignored.

use super::*;
use notify_debouncer_mini::{new_debouncer, notify::RecursiveMode, DebounceEventResult, Debouncer};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

pub(crate) type RepoWatcher = Debouncer<notify_debouncer_mini::notify::RecommendedWatcher>;

/// Payload of the `repo-changed` event.
#[derive(Debug, Clone, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct RepoChange {
    pub root: String,
    /// A tracked or untracked (not ignored) working-tree file changed.
    pub worktree: bool,
    /// The index changed (stage, unstage, or a commit made elsewhere).
    pub index: bool,
    /// HEAD, a branch, tag, remote ref, stash or merge/rebase state changed.
    pub refs: bool,
}

impl RepoChange {
    fn any(&self) -> bool {
        self.worktree || self.index || self.refs
    }
}

/// Which part of the UI a changed git-dir path invalidates.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum GitPathKind {
    Index,
    Refs,
}

/// What a changed path inside a git directory means for the UI, or None when
/// it is noise (objects, lock files, logs written alongside a ref update).
pub(crate) fn classify_git_path(relative: &Path) -> Option<GitPathKind> {
    let text = relative.to_string_lossy().replace('\\', "/");
    if text.ends_with(".lock") || text.starts_with("objects/") || text.starts_with("lfs/") {
        return None;
    }
    if text == "index" || (text.starts_with("worktrees/") && text.ends_with("/index")) {
        return Some(GitPathKind::Index);
    }
    // Operation markers come from the detector's own list, so a marker the
    // state reads know about can never be missed here.
    let is_marker = operation::MARKER_PATHS
        .iter()
        .any(|marker| text == *marker || text.starts_with(&format!("{marker}/")));
    if is_marker
        || text == "HEAD"
        || text == "ORIG_HEAD"
        || text == "FETCH_HEAD"
        || text == "packed-refs"
        || text.starts_with("refs/")
        || text.starts_with("worktrees/")
    {
        return Some(GitPathKind::Refs);
    }
    None
}

/// Folds one debounced batch of changed paths into a RepoChange. Working-tree
/// paths that git ignores (build output, node_modules) are dropped with one
/// `git check-ignore` call for the whole batch.
pub(crate) fn summarize(root: &Path, git_dirs: &[PathBuf], paths: &[PathBuf]) -> RepoChange {
    let mut change = RepoChange {
        root: root.display().to_string(),
        ..RepoChange::default()
    };
    let mut worktree_paths = Vec::new();
    'paths: for path in paths {
        for git_dir in git_dirs {
            if let Ok(relative) = path.strip_prefix(git_dir) {
                match classify_git_path(relative) {
                    Some(GitPathKind::Index) => change.index = true,
                    Some(GitPathKind::Refs) => change.refs = true,
                    None => {}
                }
                continue 'paths;
            }
        }
        if let Ok(relative) = path.strip_prefix(root) {
            // A nested `.git` belongs to a submodule or another repository.
            if relative.components().any(|part| part.as_os_str() == ".git") {
                continue;
            }
            if !relative.as_os_str().is_empty() {
                worktree_paths.push(relative.to_string_lossy().to_string());
            }
        }
    }
    if !worktree_paths.is_empty() {
        let ignored = run_git_with_stdin(root, &["check-ignore", "--stdin", "--no-index"], &worktree_paths.join("\n"));
        let ignored: std::collections::HashSet<&str> = ignored.stdout.lines().collect();
        change.worktree = worktree_paths.iter().any(|path| !ignored.contains(path.as_str()));
    }
    change
}

/// Starts watching `root` (replacing any earlier watcher). Changes arrive on
/// the frontend as `repo-changed` events, debounced to one per 250ms burst.
pub(crate) fn start(app: AppHandle, root: &Path) -> Result<RepoWatcher, String> {
    let git_dir = git_dir(root);
    // A linked worktree keeps its branches and tags in the main repository's
    // common dir, so watch that too or commits made there go unnoticed.
    let common = git_optional(root, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?
        .map(PathBuf::from)
        .unwrap_or_else(|| git_dir.clone());
    let mut git_dirs = vec![git_dir.clone()];
    if common != git_dir {
        git_dirs.push(common.clone());
    }
    let watched_root = root.to_path_buf();
    let dirs = git_dirs.clone();
    let mut debouncer = new_debouncer(Duration::from_millis(250), move |result: DebounceEventResult| {
        let Ok(events) = result else { return };
        let paths: Vec<PathBuf> = events.into_iter().map(|event| event.path).collect();
        let change = summarize(&watched_root, &dirs, &paths);
        if change.any() {
            let _ = app.emit("repo-changed", change);
        }
    })
    .map_err(|err| format!("unable to watch the repository: {err}"))?;
    let watcher = debouncer.watcher();
    watcher
        .watch(root, RecursiveMode::Recursive)
        .map_err(|err| format!("unable to watch {}: {err}", root.display()))?;
    for dir in &git_dirs {
        // Inside the root already for a normal repository; watching it again is harmless.
        if !dir.starts_with(root) {
            watcher
                .watch(dir, RecursiveMode::Recursive)
                .map_err(|err| format!("unable to watch {}: {err}", dir.display()))?;
        }
    }
    Ok(debouncer)
}

/// Watches the open repository; called by the UI after it opens one.
#[tauri::command(async)]
pub fn watch_repository(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let root = active_repo(&state)?;
    // Starting can be slow, so it runs with no lock held. Another repository
    // may open meanwhile and run its own call; whichever call reaches the
    // slot decides with the active root read *inside* the slot's critical
    // section, so a stale call can neither overwrite nor clear a newer
    // repository's watcher.
    //
    // Lock order: `watcher`, then `repo_root` (taken briefly by
    // `active_repo`). Nothing else takes both, so there is no inversion.
    let started = start(app, &root);
    let mut slot = match state.watcher.lock() {
        Ok(slot) => slot,
        Err(_) => {
            return match started {
                Ok(_) => Err("watcher lock is poisoned".to_string()),
                Err(err) => Err(err),
            }
        }
    };
    let active = active_repo(&state).ok();
    let update = slot_update(&root, active.as_deref(), started.is_ok());
    let (result, discarded) = match started {
        Ok(watcher) if update == SlotUpdate::Install => {
            *slot = Some(watcher);
            (Ok(()), None)
        }
        Ok(watcher) => (Ok(()), Some(watcher)),
        Err(err) => {
            if update == SlotUpdate::Clear {
                *slot = None;
            }
            (Err(err), None)
        }
    };
    drop(slot);
    // A watcher prepared for a repository that is no longer open is dropped
    // here, outside the lock.
    drop(discarded);
    result
}

/// What `watch_repository` does to the watcher slot once its start finished.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SlotUpdate {
    /// Store the new watcher, replacing whatever was there.
    Install,
    /// Leave the slot as it is (and drop any new watcher).
    Keep,
    /// Empty the slot.
    Clear,
}

/// Decide the slot update for a watcher prepared for `prepared_root` whose
/// start `started` (or failed), given the repository open right now. Only a
/// call for the still-active repository may touch the slot: a stale one
/// would otherwise replace or clear the newer repository's watcher. Pure.
fn slot_update(prepared_root: &Path, active_root: Option<&Path>, started: bool) -> SlotUpdate {
    let still_active = active_root == Some(prepared_root);
    match (still_active, started) {
        (true, true) => SlotUpdate::Install,
        // The previous watcher belongs to the same root but is now stale or
        // broken; don't leave it firing for a repository we failed to watch.
        (true, false) => SlotUpdate::Clear,
        (false, _) => SlotUpdate::Keep,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{commit_all, write_file, TempRepo};

    #[test]
    fn git_dir_paths_classify_into_index_refs_or_noise() {
        assert_eq!(classify_git_path(Path::new("index")), Some(GitPathKind::Index));
        assert_eq!(classify_git_path(Path::new("HEAD")), Some(GitPathKind::Refs));
        assert_eq!(classify_git_path(Path::new("refs/heads/main")), Some(GitPathKind::Refs));
        assert_eq!(classify_git_path(Path::new("refs/remotes/origin/main")), Some(GitPathKind::Refs));
        assert_eq!(classify_git_path(Path::new("rebase-merge/done")), Some(GitPathKind::Refs));
        assert_eq!(classify_git_path(Path::new("worktrees/wt/index")), Some(GitPathKind::Index));
        assert_eq!(classify_git_path(Path::new("index.lock")), None);
        assert_eq!(classify_git_path(Path::new("refs/heads/main.lock")), None);
        assert_eq!(classify_git_path(Path::new("objects/ab/cdef")), None);
    }

    #[test]
    fn a_watcher_started_for_the_active_root_is_installed() {
        let a = Path::new("/repos/a");
        assert_eq!(slot_update(a, Some(a), true), SlotUpdate::Install);
    }

    #[test]
    fn a_watcher_started_for_a_root_no_longer_active_keeps_the_slot() {
        let (a, c) = (Path::new("/repos/a"), Path::new("/repos/c"));
        assert_eq!(slot_update(a, Some(c), true), SlotUpdate::Keep);
        assert_eq!(slot_update(a, None, true), SlotUpdate::Keep);
    }

    #[test]
    fn a_failed_start_for_the_active_root_clears_the_slot() {
        let a = Path::new("/repos/a");
        assert_eq!(slot_update(a, Some(a), false), SlotUpdate::Clear);
    }

    #[test]
    fn a_failed_start_for_a_stale_root_leaves_the_slot_alone() {
        let (b, c) = (Path::new("/repos/b"), Path::new("/repos/c"));
        assert_eq!(slot_update(b, Some(c), false), SlotUpdate::Keep);
        assert_eq!(slot_update(b, None, false), SlotUpdate::Keep);
    }

    #[test]
    fn sequencer_and_rebase_head_count_as_ref_changes() {
        assert_eq!(classify_git_path(Path::new("sequencer")), Some(GitPathKind::Refs));
        assert_eq!(classify_git_path(Path::new("sequencer/todo")), Some(GitPathKind::Refs));
        assert_eq!(classify_git_path(Path::new("REBASE_HEAD")), Some(GitPathKind::Refs));
        assert_eq!(classify_git_path(Path::new("rebase-apply/applying")), Some(GitPathKind::Refs));
        assert_eq!(classify_git_path(Path::new("sequencer/todo.lock")), None);
        assert_eq!(classify_git_path(Path::new("sequencerish")), None);
    }

    #[test]
    fn summarize_drops_ignored_files_and_reports_the_rest() {
        let repo = TempRepo::new();
        write_file(repo.path(), ".gitignore", "build/\n");
        commit_all(repo.path(), "init");
        let root = repo.path().canonicalize().unwrap();
        let git = root.join(".git");
        fs::create_dir_all(root.join("build")).unwrap();

        let ignored_only = summarize(&root, &[git.clone()], &[root.join("build/out.o")]);
        assert!(!ignored_only.worktree);

        let edited = summarize(&root, &[git.clone()], &[root.join("build/out.o"), root.join("src.rs")]);
        assert!(edited.worktree);
        assert!(!edited.refs);

        let committed = summarize(&root, &[git.clone()], &[git.join("index"), git.join("refs/heads/main")]);
        assert!(committed.index && committed.refs && !committed.worktree);

        let noise = summarize(&root, &[git.clone()], &[git.join("objects/aa/bb"), git.join("index.lock")]);
        assert!(!noise.any());
    }

    #[test]
    fn status_reads_do_not_touch_the_index() {
        let repo = TempRepo::new();
        write_file(repo.path(), "a.txt", "one\n");
        commit_all(repo.path(), "init");
        let index = repo.path().join(".git/index");
        let before = fs::metadata(&index).unwrap().modified().unwrap();
        std::thread::sleep(Duration::from_millis(1100));
        // Touch the file without changing it: a plain `git status` would
        // rewrite the index to refresh its stat cache.
        write_file(repo.path(), "a.txt", "one\n");
        worktree_status(repo.path(), &git_dir(repo.path())).unwrap();
        let after = fs::metadata(&index).unwrap().modified().unwrap();
        assert_eq!(before, after, "status must not rewrite the index");
    }
}
