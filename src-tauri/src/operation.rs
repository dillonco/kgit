// The one place that decides which sequencer operation a repository is paused
// in. The state reads, the interactive-rebase preflight and the file watcher
// all go through here, so they cannot disagree about what "in progress" means.

use serde::Serialize;
use std::fs;
use std::path::Path;

/// The single operation the repository is paused in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Operation {
    Merge,
    Rebase,
    Am,
    CherryPick,
    Revert,
}

/// Which sequencer markers exist in a (per-worktree) git dir.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Markers {
    pub merge: bool,
    pub rebase: bool,
    pub am: bool,
    pub cherry_pick: bool,
    pub revert: bool,
}

/// File and directory names inside a git dir whose change means the operation state moved.
pub(crate) const MARKER_PATHS: &[&str] = &[
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "REBASE_HEAD",
    "rebase-merge",
    "rebase-apply",
    "sequencer",
];

/// The first command of `sequencer/todo`, which is all that is left of a
/// multi-commit cherry-pick or revert once git has committed the step that
/// stopped (for example after a conflict was resolved with a plain commit).
fn sequencer_command(git_dir: &Path) -> Option<String> {
    let todo = fs::read_to_string(git_dir.join("sequencer").join("todo")).ok()?;
    let line = todo
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with('#'))?;
    line.split_whitespace().next().map(ToOwned::to_owned)
}

pub(crate) fn markers(git_dir: &Path) -> Markers {
    let am = git_dir.join("rebase-apply").join("applying").exists();
    let rebase = git_dir.join("rebase-merge").exists() || (git_dir.join("rebase-apply").exists() && !am);
    let command = sequencer_command(git_dir);
    let command = command.as_deref();
    Markers {
        merge: git_dir.join("MERGE_HEAD").exists(),
        rebase,
        am,
        cherry_pick: git_dir.join("CHERRY_PICK_HEAD").exists() || matches!(command, Some("pick" | "p")),
        revert: git_dir.join("REVERT_HEAD").exists() || command == Some("revert"),
    }
}

impl Markers {
    /// The outermost sequencer wins, so its `--continue` is the right command.
    pub(crate) fn operation(&self) -> Option<Operation> {
        if self.rebase {
            Some(Operation::Rebase)
        } else if self.am {
            Some(Operation::Am)
        } else if self.merge {
            Some(Operation::Merge)
        } else if self.cherry_pick {
            Some(Operation::CherryPick)
        } else if self.revert {
            Some(Operation::Revert)
        } else {
            None
        }
    }
}

pub(crate) fn detect(git_dir: &Path) -> Option<Operation> {
    markers(git_dir).operation()
}

#[cfg(test)]
mod tests {
    use super::{detect, markers, Markers, Operation};
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicUsize, Ordering};

    static COUNTER: AtomicUsize = AtomicUsize::new(0);

    /// A scratch directory standing in for a git dir; markers are written by hand.
    struct FakeGitDir(PathBuf);

    impl FakeGitDir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "kgit-operation-{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::SeqCst)
            ));
            fs::create_dir_all(&dir).unwrap();
            FakeGitDir(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }

        fn file(&self, relative: &str, content: &str) -> &Self {
            let path = self.0.join(relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
            self
        }

        fn dir(&self, relative: &str) -> &Self {
            fs::create_dir_all(self.0.join(relative)).unwrap();
            self
        }
    }

    impl Drop for FakeGitDir {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).ok();
        }
    }

    #[test]
    fn no_markers_is_idle() {
        let dir = FakeGitDir::new();
        assert_eq!(markers(dir.path()), Markers::default());
        assert_eq!(detect(dir.path()), None);
    }

    #[test]
    fn merge_head_is_a_merge() {
        let dir = FakeGitDir::new();
        dir.file("MERGE_HEAD", "abc\n");
        assert!(markers(dir.path()).merge);
        assert_eq!(detect(dir.path()), Some(Operation::Merge));
    }

    #[test]
    fn rebase_merge_dir_is_a_rebase() {
        let dir = FakeGitDir::new();
        dir.dir("rebase-merge");
        assert!(markers(dir.path()).rebase);
        assert_eq!(detect(dir.path()), Some(Operation::Rebase));
    }

    #[test]
    fn rebase_apply_without_applying_is_a_rebase() {
        let dir = FakeGitDir::new();
        dir.dir("rebase-apply");
        assert_eq!(detect(dir.path()), Some(Operation::Rebase));
    }

    #[test]
    fn am_is_not_a_rebase() {
        let dir = FakeGitDir::new();
        dir.file("rebase-apply/applying", "");
        let found = markers(dir.path());
        assert!(found.am);
        assert!(!found.rebase);
        assert_eq!(detect(dir.path()), Some(Operation::Am));
    }

    #[test]
    fn cherry_pick_head_is_a_cherry_pick() {
        let dir = FakeGitDir::new();
        dir.file("CHERRY_PICK_HEAD", "abc\n");
        assert!(markers(dir.path()).cherry_pick);
        assert_eq!(detect(dir.path()), Some(Operation::CherryPick));
    }

    #[test]
    fn revert_head_is_a_revert() {
        let dir = FakeGitDir::new();
        dir.file("REVERT_HEAD", "abc\n");
        assert!(markers(dir.path()).revert);
        assert_eq!(detect(dir.path()), Some(Operation::Revert));
    }

    #[test]
    fn rebase_wins_over_merge_and_cherry_pick() {
        let dir = FakeGitDir::new();
        dir.dir("rebase-merge").file("MERGE_HEAD", "abc\n").file("CHERRY_PICK_HEAD", "def\n");
        let found = markers(dir.path());
        assert!(found.rebase && found.merge && found.cherry_pick);
        assert_eq!(found.operation(), Some(Operation::Rebase));
    }

    #[test]
    fn am_wins_over_merge_and_merge_over_cherry_pick_and_revert() {
        let both = Markers { am: true, merge: true, ..Markers::default() };
        assert_eq!(both.operation(), Some(Operation::Am));
        let both = Markers { merge: true, cherry_pick: true, revert: true, ..Markers::default() };
        assert_eq!(both.operation(), Some(Operation::Merge));
        let both = Markers { cherry_pick: true, revert: true, ..Markers::default() };
        assert_eq!(both.operation(), Some(Operation::CherryPick));
    }

    #[test]
    fn sequencer_todo_alone_reports_cherry_pick() {
        let dir = FakeGitDir::new();
        dir.file("sequencer/todo", "\n# comment\npick 1234567 next change\npick 89abcde another\n");
        let found = markers(dir.path());
        assert!(found.cherry_pick && !found.revert);
        assert_eq!(detect(dir.path()), Some(Operation::CherryPick));

        let short = FakeGitDir::new();
        short.file("sequencer/todo", "p 1234567 next change\n");
        assert_eq!(detect(short.path()), Some(Operation::CherryPick));
    }

    #[test]
    fn sequencer_todo_alone_reports_revert() {
        let dir = FakeGitDir::new();
        dir.file("sequencer/todo", "revert 1234567 undo a change\n");
        let found = markers(dir.path());
        assert!(found.revert && !found.cherry_pick);
        assert_eq!(detect(dir.path()), Some(Operation::Revert));
    }

    #[test]
    fn an_empty_sequencer_todo_is_idle() {
        let dir = FakeGitDir::new();
        dir.file("sequencer/todo", "# nothing left\n\n");
        assert_eq!(detect(dir.path()), None);
    }

    #[test]
    fn operation_serializes_for_typescript() {
        let json = serde_json::to_string(&[
            Operation::Merge,
            Operation::Rebase,
            Operation::Am,
            Operation::CherryPick,
            Operation::Revert,
        ])
        .unwrap();
        assert_eq!(json, r#"["merge","rebase","am","cherryPick","revert"]"#);
        assert_eq!(serde_json::to_string(&None::<Operation>).unwrap(), "null");
    }
}
