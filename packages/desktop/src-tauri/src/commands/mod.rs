pub mod atomic_write;
pub mod attachment;
pub mod boot;
pub mod cmd;
pub mod drafts;
pub mod fs;
pub mod glob;
pub mod history;
pub mod image_access;
pub mod markdown;
pub mod paths;
pub mod picgo;
pub mod picgo_core;
pub mod picgo_shared;
pub mod project;
pub mod search;
pub mod watcher;

/// Keep each filesystem fixture isolated, even when the system temp directory
/// is inaccessible or a second test process is running the same case.
#[cfg(test)]
pub(crate) fn test_dir() -> tempfile::TempDir {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("target");
    std::fs::create_dir_all(&root).expect("create test root");
    tempfile::tempdir_in(root).expect("create isolated test directory")
}
