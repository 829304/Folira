use super::*;
use crate::commands::test_dir;

#[test]
fn missing_primary_index_during_save_keeps_previous_versions() {
    let tmp = test_dir();
    let root = tmp.path();
    let file = root.join("note.md");
    save(root, &file, b"first", "manual").unwrap();
    let index = root.join("history-index");
    let offline = root.join("offline");
    fs::rename(&index, &offline).unwrap();
    fs::write(&index, "blocked").unwrap();
    assert!(save(root, &file, b"second", "manual").unwrap());
    fs::remove_file(index.clone()).unwrap();
    fs::rename(offline, index).unwrap();
    assert_eq!(bodies(root, &file), ["second", "first"]);
    assert!(save(root, &file, b"third", "manual").unwrap());
    assert_eq!(bodies(root, &file), ["third", "second", "first"]);
}

#[test]
fn browsing_or_saving_does_not_prune_other_documents_inline() {
    let tmp = test_dir();
    let root = tmp.path();
    let path = root.join("doc.md");
    let other = base(root).unwrap().join(digest(b"other"));
    directory(&other).unwrap();
    record(&other, "stale", "manual", 1).unwrap();
    save(root, &path, b"hello", "manual").unwrap();
    let dir = base(root).unwrap().join(document_key(root, &path).unwrap());
    trim(&dir, now(), None);
    assert_eq!(versions(&other).unwrap().len(), 1);
    assert_eq!(
        prune(&base(root).unwrap(), now(), MAX_BYTES)
            .unwrap()
            .removed,
        1
    );
}

#[test]
fn unavailable_archive_cannot_break_document_identity() {
    let tmp = test_dir();
    let root = tmp.path();
    let file = root.join("one.md");
    save(root, &file, b"one", "manual").unwrap();
    save(root, &file, b"two", "manual").unwrap();
    let history = root.join("history");
    let backup = root.join("unmounted");
    fs::rename(&history, &backup).unwrap();
    fs::write(&history, "unavailable").unwrap();
    assert!(!save(root, &file, b"three", "manual").unwrap());
    fs::remove_file(&history).unwrap();
    fs::rename(backup, history).unwrap();
    assert_eq!(bodies(root, &file), ["two", "one"]);
    save(root, &file, b"four", "manual").unwrap();
    assert_eq!(bodies(root, &file), ["four", "three", "two", "one"]);
}

#[test]
fn published_binding_survives_exit_before_old_key_cleanup() {
    let tmp = test_dir();
    let root = tmp.path();
    let path = root.join("test.md");
    save(root, &path, b"one", "manual").unwrap();
    let doc = lookup(root, &identity(&path).unwrap()).unwrap();
    super::super::atomic_write::write_checked(&path, b"two", |temp, _| {
        bind(root, &identity(temp)?, &doc)
    })
    .unwrap();
    // Simulate restart immediately after rename. No in-memory state.
    assert_eq!(bodies(root, &path), ["one"]);
    let result = super::super::atomic_write::write_checked(&path, b"three", |temp, _| {
        bind(root, &identity(temp)?, &doc)?;
        Err(conflict())
    });
    assert!(result.is_err());
    assert_eq!(fs::read(&path).unwrap(), b"two");
    assert_eq!(bodies(root, &path), ["one"]);
}

#[test]
fn restore_refreshes_duplicate_even_when_both_versions_expire() {
    let tmp = test_dir();
    let root = tmp.path();
    let dir = root.join(digest(b"note"));
    directory(&dir).unwrap();
    record(&dir, "chosen", "manual", 1).unwrap();
    record(&dir, "current", "manual", 2).unwrap();
    let id = versions(&dir).unwrap()[1].id.clone();
    assert_eq!(
        checkpoint(&dir, &id, "current", 31 * DAY).unwrap(),
        "chosen"
    );
    let protected = versions(&dir).unwrap();
    assert_eq!(protected.len(), 1);
    assert_eq!(protected[0].kind, "restore");
    record(&dir, "old", "manual", 31 * DAY + 1).unwrap();
    let old = versions(&dir).unwrap()[0].id.clone();
    checkpoint(&dir, &old, "current", 32 * DAY).unwrap();
    let newest = versions(&dir).unwrap();
    prune(root, 32 * DAY, newest[0].size).unwrap();
    assert_eq!(read(&dir, &newest[0].id).unwrap(), "current");
}

#[test]
fn auto_save_checks_bytes_even_for_same_length_off_and_throttled_edits() {
    let tmp = test_dir();
    let path = tmp.path().join("test.md");
    save(tmp.path(), &path, b"first", "auto").unwrap();
    let expected = disk_hash(&path).unwrap();
    fs::write(&path, b"other").unwrap();
    for kind in ["auto", "off"] {
        assert!(save_checked(tmp.path(), &path, b"next", kind, Some(&expected), true).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"other");
    }
    save(tmp.path(), &path, b"next", "manual").unwrap();
    assert_eq!(bodies(tmp.path(), &path), ["next", "other", "first"]);
    fs::remove_file(&path).unwrap();
    assert!(save_checked(tmp.path(), &path, b"new", "auto", Some(&expected), true).is_err());
    assert!(!path.exists());
}

#[test]
fn disabled_content_is_not_backfilled_after_reenable_or_move() {
    let tmp = test_dir();
    let root = tmp.path();
    let path = root.join("test.md");
    save(root, &path, b"old", "manual").unwrap();
    save(root, &path, b"private", "off").unwrap();
    let dest = root.join("moved.md");
    fs::rename(path, &dest).unwrap();
    save(root, &dest, b"public", "manual").unwrap();
    assert_eq!(bodies(root, &dest), ["public", "old"]);
}

#[test]
fn invalid_original_is_not_overwritten() {
    let tmp = test_dir();
    let path = tmp.path().join("test.md");
    fs::write(&path, [0, 0, 0, 0]).unwrap();
    assert!(save(tmp.path(), &path, b"new", "manual").is_err());
    assert_eq!(fs::read(&path).unwrap(), [0, 0, 0, 0]);
}

#[test]
fn cleanup_reports_residuals_and_handles_only_its_own_temps() {
    let tmp = test_dir();
    let root = tmp.path();
    let dir = root.join(digest(b"doc"));
    directory(&dir).unwrap();
    fs::write(dir.join("unrelated"), "keep").unwrap();
    fs::write(dir.join(".folira-history-abc.tmp"), "temp").unwrap();
    record(&dir, "old", "manual", 1).unwrap();
    let summary = prune(root, 10, 0).unwrap();
    assert_eq!(
        (summary.removed, summary.unknown, summary.failed),
        (2, 1, 0)
    );
    assert!(dir.join("unrelated").exists());
}

#[cfg(windows)]
#[test]
fn a_locked_expired_version_does_not_block_other_documents() {
    use std::os::windows::fs::OpenOptionsExt;
    let tmp = test_dir();
    let root = tmp.path();
    let dir = root.join(digest(b"stale"));
    directory(&dir).unwrap();
    record(&dir, "stale", "manual", 1).unwrap();
    let file = dir.join(format!("{}.gz", versions(&dir).unwrap()[0].id));
    let _hold = fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(file)
        .unwrap();
    let active = root.join(digest(b"active"));
    directory(&active).unwrap();
    record(&active, "live", "manual", now()).unwrap();
    assert_eq!(prune(root, now(), MAX_BYTES).unwrap().failed, 1);
    assert_eq!(
        read(&active, &versions(&active).unwrap()[0].id).unwrap(),
        "live"
    );
    assert_eq!(prune(root, now(), 0).unwrap().failed, 1);
    assert!(versions(&active).unwrap().is_empty());
}

#[test]
fn preview_pages_have_a_bounded_size_and_preserve_surrogate_pairs() {
    let text = format!("{}😀正文", "a".repeat(65535));
    let first = preview(&text, 0);
    assert_eq!(first.pages, 2);
    assert_eq!(first.text + &preview(&text, 1).text, text);
}

fn bodies(root: &Path, path: &Path) -> Vec<String> {
    let dir = base(root).unwrap().join(document_key(root, path).unwrap());
    versions(&dir)
        .unwrap()
        .iter()
        .map(|v| read(&dir, &v.id).unwrap())
        .collect()
}

#[test]
fn first_overwrite_and_subsequent_atomic_saves_keep_previous_text() {
    let tmp = test_dir();
    let root = tmp.path();
    let path = root.join("note.md");
    fs::write(&path, "标题\r\n初稿").unwrap();
    for text in ["二稿", "二稿", ""] {
        assert!(save(root, &path, text.as_bytes(), "manual").unwrap());
    }
    assert_eq!(bodies(root, &path), ["", "二稿", "标题\n初稿"]);
    assert_eq!(fs::read(&path).unwrap(), b"");
    assert!(save(root, &path, b"private", "off").unwrap());
    assert_eq!(bodies(root, &path), ["", "二稿", "标题\n初稿"]);
}

#[test]
fn move_save_as_and_path_reuse_do_not_mix_versions() {
    let tmp = test_dir();
    let root = tmp.path();
    let a = root.join("a.md");
    let b = root.join("b.md");
    save(root, &a, b"first", "manual").unwrap();
    let copy = root.join("copy.md");
    save(root, &copy, b"independent", "manual").unwrap();
    assert_eq!(bodies(root, &copy), ["independent"]);
    moving(root, a.to_str().unwrap(), b.to_str().unwrap(), || {
        fs::rename(&a, &b).map_err(|e| e.to_string())
    })
    .unwrap();
    assert_eq!(bodies(root, &b), ["first"]);
    fs::remove_file(&b).unwrap();
    fs::write(&b, "replacement").unwrap();
    assert!(!base(root).unwrap().join(identity(&b).unwrap()).exists());
}

#[test]
fn invalid_history_target_never_blocks_an_ordinary_save() {
    let tmp = test_dir();
    let root = tmp.path();
    let file = root.join("x.md");
    fs::write(root.join("history"), "unrelated").unwrap();
    assert!(!save(root, &file, b"saved", "manual").unwrap());
    assert_eq!(fs::read(file).unwrap(), b"saved");
    assert_eq!(fs::read(root.join("history")).unwrap(), b"unrelated");
    assert!(save(root, root, b"bad", "manual").is_err());
}

#[test]
fn auto_interval_integrity_and_clear_are_scoped() {
    let tmp = test_dir();
    let root = tmp.path();
    let dir = root.join(digest(b"id"));
    directory(&dir).unwrap();
    for (at, body) in [(1, "one"), (10, "two"), (300001, "three")] {
        record(&dir, body, "auto", at).unwrap()
    }
    let versions_before = versions(&dir).unwrap();
    assert_eq!(versions_before.len(), 2);
    assert!(read(&dir, "../../other").is_err());
    let last = &versions_before[0].id;
    fs::write(dir.join(format!("{last}.gz")), b"broken").unwrap();
    assert!(read(&dir, last).is_err());
    assert_eq!(read(&dir, &versions_before[1].id).unwrap(), "one");
    fs::write(dir.join("keep.txt"), b"keep").unwrap();
    prune(root, 300001, 0).unwrap();
    assert!(versions(&dir).unwrap().is_empty());
    assert!(dir.join("keep.txt").exists());
}

#[test]
fn retention_by_age_count_and_bytes() {
    let tmp = test_dir();
    let root = tmp.path();
    let dir = root.join(digest(b"id"));
    directory(&dir).unwrap();
    for i in 1..=102 {
        record(&dir, &i.to_string(), "manual", i).unwrap()
    }
    prune(root, 102, MAX_BYTES).unwrap();
    let list = versions(&dir).unwrap();
    assert_eq!(list.len(), 100);
    prune(root, 102, list[0].size).unwrap();
    assert_eq!(versions(&dir).unwrap().len(), 1);
    prune(root, 31 * DAY, MAX_BYTES).unwrap();
    assert!(versions(&dir).unwrap().is_empty());
}

#[test]
fn listing_requires_native_access() {
    let tmp = test_dir();
    let path = tmp.path().join("test.md");
    fs::write(&path, "document").unwrap();
    let access = ImageAccess::default();
    let file = path.to_str().unwrap();
    assert!(allowed(&access, file).is_err());
    access.record_directory(tmp.path());
    assert!(allowed(&access, file).is_err());
    access.history_target(&tmp.path().join("other.md"));
    assert!(allowed(&access, file).is_err());
    access.history_target(&tmp.path().join("test"));
    assert!(allowed(&access, file).is_ok());
    let access = ImageAccess::default();
    access.authorize_document(file);
    assert!(allowed(&access, file).is_ok());
}

#[test]
fn exported_snapshot_cannot_overwrite_an_existing_file() {
    let tmp = test_dir();
    let copy = tmp.path().join("copy.md");
    export_copy(&copy, "笔记").unwrap();
    assert!(export_copy(&copy, "replace").is_err());
    assert_eq!(fs::read_to_string(&copy).unwrap(), "笔记");
}

#[test]
fn throttled_writes_still_update_the_document_and_preserve_history() {
    let tmp = test_dir();
    let path = tmp.path().join("auto.md");
    for body in ["one", "two", "three"] {
        assert!(save(tmp.path(), &path, body.as_bytes(), "auto").unwrap());
    }
    assert_eq!(bodies(tmp.path(), &path), ["one"]);
    assert_eq!(fs::read_to_string(&path).unwrap(), "three");
    assert!(save(tmp.path(), &path, b"four", "manual").unwrap());
    assert_eq!(bodies(tmp.path(), &path), ["four", "three", "one"]);
}
