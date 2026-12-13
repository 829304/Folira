//! Snapshots use a stable document key, independently of atomic file replacements.
use super::drafts::{is_link, open_no_follow};
use super::image_access::ImageAccess;
use crate::paths::DataRoot;
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

#[cfg(test)]
#[path = "history_tests.rs"]
mod tests;

const MAX_BYTES: u64 = 500 * 1024 * 1024;
const MAX_TEXT: u64 = 64 * 1024 * 1024;
const MAX_COUNT: usize = 100;
const DAY: u64 = 86_400_000;
static LOCK: Mutex<()> = Mutex::new(());

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub(super) fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn identity(path: &Path) -> io::Result<String> {
    let file = fs::File::open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    #[cfg(windows)]
    let native = {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        // SAFETY: the handle remains owned by file and info is a writable output buffer.
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(io::Error::last_os_error());
        }
        (
            info.dwVolumeSerialNumber,
            info.nFileIndexHigh,
            info.nFileIndexLow,
        )
    };
    #[cfg(unix)]
    let native = {
        use std::os::unix::fs::MetadataExt;
        (meta.dev(), meta.ino())
    };
    let birth = meta
        .created()
        .or_else(|_| meta.modified())?
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    Ok(digest(format!("{native:?}:{birth}").as_bytes()))
}

fn directory(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    let result = {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(path)
    };
    #[cfg(not(unix))]
    let result = fs::create_dir(path);
    if let Err(e) = result {
        if e.kind() != io::ErrorKind::AlreadyExists {
            return Err(e);
        }
    }
    open_no_follow(path, true).map(drop)
}
fn base(root: &Path) -> io::Result<PathBuf> {
    let dir = root.join("history");
    directory(&dir)?;
    Ok(dir)
}
// One immutable history directory per document. The small lookup record
// lives outside the archive so a temporarily unavailable archive cannot
// break continuity. The new file's key is published before rename. Until
// rename succeeds readers still see the old key. No path-only fallback.
#[derive(serde::Deserialize, Serialize, Clone)]
struct Binding {
    document: String,
    private: bool,
}
// Both locations contain only the native-id -> document-id mapping. One
// unavailable directory must not sever the chain on the next atomic save.
const INDEXES: [&str; 2] = ["history-index", "history-index-backup"];
fn lookup(root: &Path, key: &str) -> io::Result<Binding> {
    let mut failure = None;
    for name in INDEXES {
        match read_binding(&root.join(name), key) {
            Ok(Some(binding)) => return Ok(binding),
            Ok(None) => (),
            Err(e) => failure = Some(e),
        }
    }
    if let Some(err) = failure {
        return Err(err);
    }
    Ok(Binding {
        document: key.to_owned(),
        private: false,
    })
}
fn read_binding(index: &Path, key: &str) -> io::Result<Option<Binding>> {
    if !index.try_exists()? {
        return Ok(None);
    }
    let _pin = open_no_follow(&index, true)?;
    let file = match open_no_follow(&index.join(key), false) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let binding: Binding = serde_json::from_reader(file.take(1024))?;
    if !hex(&binding.document) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(Some(binding))
}
fn bind(root: &Path, key: &str, binding: &Binding) -> io::Result<()> {
    let primary = write_binding(&root.join(INDEXES[0]), key, binding);
    let backup = write_binding(&root.join(INDEXES[1]), key, binding);
    primary.or(backup)
}
fn write_binding(dir: &Path, key: &str, binding: &Binding) -> io::Result<()> {
    directory(&dir)?;
    let _pin = open_no_follow(&dir, true)?;
    let mut temp = tempfile::Builder::new()
        .prefix(".binding-")
        .tempfile_in(&dir)?;
    serde_json::to_writer(&mut temp, &binding)?;
    temp.as_file().sync_all()?;
    temp.persist(dir.join(key)).map_err(|e| e.error)?;
    #[cfg(unix)]
    _pin.sync_all()?;
    Ok(())
}
fn forget(root: &Path, key: &str) {
    for index in INDEXES {
        let dir = root.join(index);
        if let Ok(_pin) = open_no_follow(&dir, true) {
            let _ = fs::remove_file(dir.join(key));
        }
    }
}
fn document_key(root: &Path, path: &Path) -> io::Result<String> {
    Ok(lookup(root, &identity(path)?)?.document)
}
fn disk_hash(path: &Path) -> io::Result<String> {
    let mut file = fs::File::open(path)?;
    let mut hash = Sha256::new();
    io::copy(&mut file, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}
fn stamp(path: &Path) -> io::Result<String> {
    Ok(format!("{}:{}", identity(path)?, disk_hash(path)?))
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    id: String,
    time: u64,
    kind: String,
    size: u64,
}

fn parse_version(id: &str, size: u64) -> Option<Version> {
    let mut fields = id.split('-');
    let time = fields.next()?.parse::<u64>().ok()?;
    let kind = fields.next()?;
    let hash = fields.next()?;
    if fields.next().is_some()
        || time > 8_640_000_000_000_000
        || !hex(hash)
        || !matches!(kind, "manual" | "auto" | "before" | "restore")
    {
        return None;
    }
    Some(Version {
        id: id.into(),
        time,
        kind: kind.into(),
        size,
    })
}

fn versions(dir: &Path) -> io::Result<Vec<Version>> {
    let _pin = open_no_follow(dir, true)?;
    let mut list = vec![];
    for item in fs::read_dir(dir)? {
        let item = item?;
        let name = item.file_name();
        let Some(id) = name.to_str().and_then(|s| s.strip_suffix(".gz")) else {
            continue;
        };
        let Ok(meta) = fs::symlink_metadata(item.path()) else {
            continue;
        };
        if meta.is_file() && !is_link(&meta) {
            if let Some(version) = parse_version(id, meta.len()) {
                list.push(version)
            }
        }
    }
    list.sort_by_key(|v| std::cmp::Reverse(v.time));
    Ok(list)
}
fn read(dir: &Path, id: &str) -> io::Result<String> {
    let _pin = open_no_follow(dir, true)?;
    if parse_version(id, 0).is_none() {
        return Err(io::ErrorKind::NotFound.into());
    }
    let file = open_no_follow(&dir.join(format!("{id}.gz")), false)?;
    let mut body = String::new();
    GzDecoder::new(file)
        .take(MAX_TEXT + 1)
        .read_to_string(&mut body)?;
    if body.len() as u64 > MAX_TEXT || !id.ends_with(&digest(body.as_bytes())) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(body)
}
fn record(dir: &Path, text: &str, kind: &str, at: u64) -> io::Result<()> {
    if text.len() as u64 > MAX_TEXT {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let _pin = open_no_follow(dir, true)?;
    let list = versions(dir)?;
    let hash = digest(text.as_bytes());
    if let Some(last) = list.first() {
        if kind != "restore" && last.id.ends_with(&hash) && read(dir, &last.id).is_ok() {
            return Ok(());
        }
        if kind == "auto"
            && list
                .iter()
                .any(|v| v.kind == "auto" && at.saturating_sub(v.time) < 300_000)
        {
            return Ok(());
        }
    }
    let time = list
        .first()
        .map_or(at, |v| at.max(v.time.saturating_add(1)));
    let mut temp = tempfile::Builder::new()
        .prefix(".folira-history-")
        .suffix(".tmp")
        .tempfile_in(dir)?;
    let mut encoder = GzEncoder::new(&mut temp, Compression::fast());
    encoder.write_all(text.as_bytes())?;
    encoder.finish()?;
    temp.as_file().sync_all()?;
    temp.persist_noclobber(dir.join(format!("{time}-{kind}-{hash}.gz")))
        .map_err(|e| e.error)?;
    Ok(())
}

#[derive(Default, Serialize)]
pub struct Cleanup {
    removed: usize,
    failed: usize,
    unknown: usize,
}

fn discard_file(path: &Path, report: &mut Cleanup) {
    match fs::remove_file(path) {
        Ok(()) => report.removed += 1,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(_) => report.failed += 1,
    }
}

// Normal operations only enumerate the selected document. Background
// maintenance never holds the document write lock across a global scan.
fn trim(dir: &Path, at: u64, protect: Option<&str>) {
    if let Ok(list) = versions(dir) {
        for (i, v) in list.into_iter().enumerate() {
            if Some(v.id.as_str()) != protect
                && (i >= MAX_COUNT || at.saturating_sub(v.time) > 30 * DAY)
            {
                let _ = fs::remove_file(dir.join(format!("{}.gz", v.id)));
            }
        }
    }
}

fn prune(base: &Path, at: u64, limit: u64) -> io::Result<Cleanup> {
    let _pin = open_no_follow(base, true)?;
    let mut report = Cleanup::default();
    let mut kept = Vec::new();
    let clear = limit == 0;
    for item in fs::read_dir(base)? {
        let Ok(item) = item else {
            report.unknown += 1;
            continue;
        };
        if !item.file_name().to_str().is_some_and(hex) {
            report.unknown += 1;
            continue;
        }
        let dir = item.path();
        let Ok(_pin) = open_no_follow(&dir, true) else {
            report.unknown += 1;
            continue;
        };
        let Ok(items) = fs::read_dir(&dir) else {
            report.unknown += 1;
            continue;
        };
        let mut list = vec![];
        for item in items {
            let Ok(item) = item else {
                report.unknown += 1;
                continue;
            };
            let path = item.path();
            let name = item.file_name();
            let name = name.to_string_lossy();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                report.unknown += 1;
                continue;
            };
            if !meta.is_file() || is_link(&meta) {
                report.unknown += 1;
                continue;
            }
            if name.starts_with(".folira-history-") && name.ends_with(".tmp") {
                if clear
                    || meta
                        .modified()
                        .ok()
                        .and_then(|m| m.elapsed().ok())
                        .is_some_and(|age| age.as_secs() > 86400)
                {
                    discard_file(&path, &mut report);
                }
                continue;
            }
            let Some(v) = name
                .strip_suffix(".gz")
                .and_then(|id| parse_version(id, meta.len()))
            else {
                report.unknown += 1;
                continue;
            };
            if clear {
                discard_file(&path, &mut report)
            } else {
                list.push((v.time, v.size, path))
            }
        }
        list.sort_by_key(|v| std::cmp::Reverse(v.0));
        for (i, v) in list.into_iter().enumerate() {
            if i >= MAX_COUNT || at.saturating_sub(v.0) > 30 * DAY {
                discard_file(&v.2, &mut report)
            } else {
                kept.push(v)
            }
        }
    }
    // A checkpoint created during this pass is protected even if the
    // clock has moved back and older records have future timestamps.
    kept.sort_by_key(|v| std::cmp::Reverse(v.0));
    let mut used = 0u64;
    for (time, size, path) in kept {
        let protected = at.saturating_sub(time) < 60_000
            && path
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|name| name.contains("-restore-"));
        if !protected && used.saturating_add(size) > limit {
            let Ok(_pin) = open_no_follow(path.parent().unwrap(), true) else {
                report.unknown += 1;
                continue;
            };
            discard_file(&path, &mut report)
        } else {
            used += size
        }
    }
    Ok(report)
}

static MAINTENANCE: Mutex<()> = Mutex::new(());
static QUOTA: Mutex<(u64, u64, bool)> = Mutex::new((0, 0, false));
fn schedule(root: &Path, written: u64) {
    if cfg!(test) {
        return;
    }
    let mut state = QUOTA.lock().unwrap_or_else(|e| e.into_inner());
    state.1 = state.1.saturating_add(written);
    if state.2 || (now().saturating_sub(state.0) < 60_000 && state.1 < 16 * 1024 * 1024) {
        return;
    }
    *state = (now(), 0, true);
    let root = root.to_owned();
    if std::thread::Builder::new()
        .name("local-history-cleanup".into())
        .spawn(move || {
            let _gate = MAINTENANCE.lock().unwrap_or_else(|e| e.into_inner());
            if let Ok(dir) = base(&root) {
                let _ = prune(&dir, now(), MAX_BYTES);
            }
            QUOTA.lock().unwrap_or_else(|e| e.into_inner()).2 = false;
        })
        .is_err()
    {
        state.2 = false
    }
}

#[cfg(test)]
fn save(root: &Path, path: &Path, bytes: &[u8], kind: &str) -> io::Result<bool> {
    let expected = disk_hash(path).ok();
    save_checked(root, path, bytes, kind, expected.as_deref(), false)
}

fn conflict() -> io::Error {
    io::Error::other("history-conflict")
}

fn save_checked(
    root: &Path,
    path: &Path,
    bytes: &[u8],
    kind: &str,
    expected: Option<&str>,
    automatic: bool,
) -> io::Result<bool> {
    let old = match identity(path) {
        Ok(id) => Some(id),
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(e),
    };
    let previous = old.as_deref().map(|key| lookup(root, key)).transpose();
    let can_archive = previous.is_ok();
    let previous = previous.unwrap_or(None);
    let skip_before = previous.as_ref().is_some_and(|v| v.private) || kind == "off" || !can_archive;
    // The bytes compared to the editor baseline are also the bytes we
    // decode for the pre-save copy. A failed read must never mean "new".
    let existing = if old.is_some() {
        Some(fs::read(path)?)
    } else {
        None
    };
    let hash = existing.as_deref().map(digest);
    if automatic && (expected.is_none() || expected != hash.as_deref()) {
        return Err(conflict());
    }
    let auto_versions = previous
        .as_ref()
        .filter(|_| kind == "auto")
        .and_then(|v| {
            let dir = root.join("history");
            let _pin = open_no_follow(&dir, true).ok()?;
            versions(&dir.join(&v.document)).ok()
        })
        .unwrap_or_default();
    let skip = kind == "off"
        || auto_versions
            .iter()
            .any(|v| v.kind == "auto" && now().saturating_sub(v.time) < 300_000);
    let before = if let Some(raw) = existing.as_deref() {
        if !skip_before && (!skip && auto_versions.is_empty() || !automatic && kind == "manual") {
            if raw.len() as u64 > MAX_TEXT {
                return Err(io::Error::other("history-unreadable"));
            }
            Some(
                super::markdown::decode_document(raw, "document.md", "lf", false)
                    .map_err(|_| io::Error::other("history-unreadable"))?
                    .markdown,
            )
        } else {
            None
        }
    } else {
        None
    };
    let mut staged = None;
    let mut linked = false;
    let mut document = String::new();
    let result = super::atomic_write::write_checked(path, bytes, |temp, target| {
        let new = identity(temp)?;
        document = previous
            .as_ref()
            .map(|b| b.document.clone())
            .unwrap_or_else(|| new.clone());
        let next = Binding {
            document: document.clone(),
            private: kind == "off",
        };
        if can_archive {
            linked = bind(root, &new, &next).is_ok();
            if linked {
                staged = Some(new)
            }
        }
        if identity(target).ok() != old || (old.is_some() && disk_hash(target).ok() != hash) {
            return Err(conflict());
        }
        Ok(())
    });
    if let Err(e) = result {
        if let Some(key) = staged {
            forget(root, &key)
        }
        return Err(e);
    }
    let archive = || -> io::Result<()> {
        let actual = identity(path)?;
        if !can_archive {
            return Err(io::Error::other("history index unavailable"));
        }
        if !linked || staged.as_ref() != Some(&actual) {
            bind(
                root,
                &actual,
                &Binding {
                    document: document.clone(),
                    private: kind == "off",
                },
            )?;
        }
        if let Some(key) = old.as_ref().filter(|k| **k != actual) {
            forget(root, key)
        }
        if skip {
            return Ok(());
        }
        let dir = base(root)?.join(document);
        directory(&dir)?;
        let time = now();
        if let Some(body) = before {
            record(&dir, &body, "before", time)?
        }
        let text = std::str::from_utf8(bytes.strip_prefix(&[239, 187, 191]).unwrap_or(bytes))
            .map_err(io::Error::other)?;
        record(&dir, &text.replace("\r\n", "\n"), kind, time)?;
        trim(&dir, time, None);
        schedule(
            root,
            bytes.len() as u64 + existing.as_ref().map_or(0, |b| b.len() as u64),
        );
        Ok(())
    };
    if let Err(err) = archive() {
        eprintln!("[history] {err}");
        return Ok(false);
    }
    Ok(true)
}

fn checkpoint(dir: &Path, id: &str, markdown: &str, at: u64) -> io::Result<String> {
    let chosen = read(dir, id)?;
    // Never deduplicate a restore against a version nearing expiry.
    record(dir, markdown, "restore", at)?;
    let newest = versions(dir)?
        .into_iter()
        .next()
        .ok_or(io::ErrorKind::NotFound)?;
    trim(dir, at, Some(&newest.id));
    if newest.kind != "restore" || read(dir, &newest.id)? != markdown {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(chosen)
}

pub(super) fn moving(
    root: &Path,
    src: &str,
    dest: &str,
    action: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let _lock = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let old = super::image_access::ImageAccess::moving_document(Path::new(src))
        .and_then(|p| identity(&p).ok());
    action()?;
    if let Some(old) = old {
        if let Ok(new) = identity(Path::new(dest)) {
            if old != new {
                if let Err(e) = lookup(root, &old)
                    .and_then(|binding| bind(root, &new, &binding))
                    .map(|_| forget(root, &old))
                {
                    eprintln!("[history] move: {e}")
                }
            }
        }
    }
    Ok(())
}

async fn run<T: Send + 'static>(
    job: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        job()
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    archived: bool,
    disk_hash: String,
}

#[tauri::command]
pub async fn write_file(
    root: tauri::State<'_, DataRoot>,
    access: tauri::State<'_, ImageAccess>,
    path: String,
    data: super::fs::FileWriteData,
    history: Option<String>,
    expected_hash: Option<String>,
    automatic: Option<bool>,
) -> Result<Option<Receipt>, String> {
    let Some(kind) = history.filter(|k| matches!(k.as_str(), "manual" | "auto" | "off")) else {
        return super::fs::write_file(path, data).map(|_| None);
    };
    let root = root.dir.clone();
    let automatic = kind == "auto" || automatic.unwrap_or(false);
    let allowed = access.history_allowed(&path);
    run(move || {
        let path = Path::new(&path);
        let bytes = data.into_bytes();
        let archived = if !allowed && path.try_exists()? {
            if automatic {
                return Err(conflict());
            }
            super::atomic_write::write_atomic(path, &bytes)?;
            kind == "off"
        } else {
            save_checked(
                &root,
                path,
                &bytes,
                &kind,
                expected_hash.as_deref(),
                automatic,
            )?
        };
        Ok(Some(Receipt {
            archived,
            disk_hash: digest(&bytes),
        }))
    })
    .await
}
fn allowed(access: &ImageAccess, path: &str) -> Result<String, String> {
    if !access.history_allowed(path) {
        return Err("Document is not authorized".into());
    }
    identity(Path::new(path)).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn history_stamp(
    access: tauri::State<'_, ImageAccess>,
    path: String,
) -> Result<String, String> {
    allowed(&access, &path)?;
    tauri::async_runtime::spawn_blocking(move || stamp(Path::new(&path)))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn history_list(
    root: tauri::State<'_, DataRoot>,
    access: tauri::State<'_, ImageAccess>,
    path: String,
) -> Result<Vec<Version>, String> {
    allowed(&access, &path)?;
    let root = root.dir.clone();
    run(move || {
        let dir = base(&root)?.join(document_key(&root, Path::new(&path))?);
        schedule(&root, 0);
        if !dir.try_exists()? {
            return Ok(vec![]);
        }
        trim(&dir, now(), None);
        versions(&dir)
    })
    .await
}

#[derive(Serialize)]
pub struct Preview {
    text: String,
    pages: usize,
}

fn preview(text: &str, page: usize) -> Preview {
    // Same UTF-16 offsets as JS string.slice. A pair straddling a boundary
    // belongs to the previous page, never emit half a Unicode character.
    const PAGE: usize = 65536;
    let mut length = 0;
    let mut chunk = String::new();
    for ch in text.chars() {
        if length / PAGE == page {
            chunk.push(ch)
        }
        length += ch.len_utf16();
    }
    Preview {
        text: chunk,
        pages: length.div_ceil(PAGE).max(1),
    }
}

#[tauri::command]
pub async fn history_read(
    root: tauri::State<'_, DataRoot>,
    access: tauri::State<'_, ImageAccess>,
    path: String,
    id: String,
    page: usize,
) -> Result<Preview, String> {
    allowed(&access, &path)?;
    let root = root.dir.clone();
    // Large previews run outside the write queue. Atomic immutable files
    // either verify or report a stale selection if cleanup has won.
    tauri::async_runtime::spawn_blocking(move || -> io::Result<Preview> {
        let text = read(
            &base(&root)?.join(document_key(&root, Path::new(&path))?),
            &id,
        )?;
        Ok(preview(&text, page))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn history_checkpoint(
    root: tauri::State<'_, DataRoot>,
    access: tauri::State<'_, ImageAccess>,
    path: String,
    id: String,
    markdown: String,
    expected_stamp: String,
) -> Result<String, String> {
    allowed(&access, &path)?;
    let root = root.dir.clone();
    run(move || {
        let path = Path::new(&path);
        if stamp(path)? != expected_stamp {
            return Err(conflict());
        }
        let dir = base(&root)?.join(document_key(&root, path)?);
        let text = checkpoint(&dir, &id, &markdown, now())?;
        if stamp(path)? != expected_stamp {
            return Err(conflict());
        }
        schedule(&root, markdown.len() as u64);
        Ok(text)
    })
    .await
}
#[tauri::command]
pub async fn history_export(
    app: tauri::AppHandle,
    root: tauri::State<'_, DataRoot>,
    access: tauri::State<'_, ImageAccess>,
    path: String,
    id: String,
) -> Result<(), String> {
    allowed(&access, &path)?;
    let root = root.dir.clone();
    let source = path.clone();
    let text = run(move || {
        read(
            &base(&root)?.join(document_key(&root, Path::new(&source))?),
            &id,
        )
    })
    .await?;
    let stem = Path::new(&path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("document");
    let Some(mut dest) =
        super::image_access::choose_document_path(&app, Some(format!("{stem}-history.md")))
    else {
        return Ok(());
    };
    if dest.extension().is_none() {
        dest.set_extension("md");
    }
    run(move || export_copy(&dest, &text)).await
}

fn export_copy(dest: &Path, text: &str) -> io::Result<()> {
    let mut file =
        tempfile::NamedTempFile::new_in(dest.parent().ok_or(io::ErrorKind::InvalidInput)?)?;
    file.write_all(text.as_bytes())?;
    file.as_file().sync_all()?;
    file.persist_noclobber(dest).map_err(|e| e.error)?;
    Ok(())
}

#[tauri::command]
pub async fn history_clear(root: tauri::State<'_, DataRoot>) -> Result<Cleanup, String> {
    let root = root.dir.clone();
    run(move || {
        let _gate = MAINTENANCE.lock().unwrap_or_else(|e| e.into_inner());
        prune(&base(&root)?, now(), 0)
    })
    .await
}
