//! Local recovery snapshots. A source path is opaque metadata: these commands
//! never open it or use it as a destination, even when loading an old record.

use crate::paths::DataRoot;
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, BufWriter, ErrorKind, Write};
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    version: u8,
    id: String,
    filename: String,
    pathname: Option<String>,
    markdown: String,
    updated_at: u64,
    line_ending: LineEnding,
    trim_trailing_newline: u8,
    source_version: Option<SourceVersion>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum LineEnding {
    Lf,
    Crlf,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct SourceVersion {
    mtime_ms: f64,
    size: u64,
}

#[derive(Default, Serialize)]
pub struct DraftList {
    drafts: Vec<Draft>,
    unreadable: usize,
}

fn validate_id(id: &str) -> io::Result<()> {
    let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
    let valid = match id.len() {
        32 => id.bytes().all(hex),
        36 => id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            14 => b == b'4',
            19 => matches!(b, b'8' | b'9' | b'a' | b'b'),
            _ => hex(b),
        }),
        _ => false,
    };
    if !valid {
        return Err(io::Error::new(ErrorKind::InvalidInput, "invalid draft ID"));
    }
    Ok(())
}

impl Draft {
    fn validate(&self) -> io::Result<()> {
        validate_id(&self.id)?;
        if self.version != 1 || self.trim_trailing_newline > 3 {
            return Err(io::Error::new(ErrorKind::InvalidData, "unsupported draft"));
        }
        Ok(())
    }
}

pub(super) fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        metadata.is_symlink()
    }
}

pub(super) fn open_no_follow(path: &Path, directory: bool) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
            FILE_SHARE_WRITE,
        };
        let mut flags = FILE_FLAG_OPEN_REPARSE_POINT;
        if directory {
            flags |= FILE_FLAG_BACKUP_SEMANTICS;
            // Pin the directory across staging and replacement.
            options.share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE);
        }
        options.custom_flags(flags);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(
            libc::O_NOFOLLOW
                | if directory {
                    libc::O_DIRECTORY
                } else {
                    libc::O_NONBLOCK
                },
        );
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    let expected_type = if directory {
        metadata.is_dir()
    } else {
        metadata.is_file()
    };
    if is_link(&metadata) || !expected_type {
        return Err(io::Error::new(
            ErrorKind::InvalidData,
            "invalid draft entry",
        ));
    }
    Ok(file)
}

struct Directory {
    path: PathBuf,
    _handle: File,
}

impl Directory {
    fn open(root: &Path, create: bool) -> io::Result<Option<Self>> {
        let path = root.canonicalize()?.join("drafts");
        if create {
            #[cfg(unix)]
            let result = {
                use std::os::unix::fs::DirBuilderExt;
                fs::DirBuilder::new().mode(0o700).create(&path)
            };
            #[cfg(not(unix))]
            let result = fs::create_dir(&path);
            match result {
                Ok(()) => {}
                Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e),
            }
        }
        match fs::symlink_metadata(&path) {
            Err(e) if !create && e.kind() == ErrorKind::NotFound => return Ok(None),
            Ok(m) if m.is_dir() && !is_link(&m) => {}
            Ok(_) => {
                return Err(io::Error::new(
                    ErrorKind::InvalidData,
                    "invalid drafts directory",
                ))
            }
            Err(e) => return Err(e),
        }
        let handle = open_no_follow(&path, true)?;
        #[cfg(target_os = "linux")]
        let path = {
            use std::os::fd::AsRawFd;
            PathBuf::from(format!("/proc/self/fd/{}", handle.as_raw_fd()))
        };
        Ok(Some(Self {
            path,
            _handle: handle,
        }))
    }

    fn sync(&self) {
        #[cfg(unix)]
        let _ = self._handle.sync_all();
    }

    fn target(&self, id: &str) -> io::Result<PathBuf> {
        validate_id(id)?;
        let target = self.path.join(format!("{id}.json"));
        match fs::symlink_metadata(&target) {
            Ok(m) if m.is_file() && !is_link(&m) => Ok(target),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(target),
            Ok(_) => Err(io::Error::new(
                ErrorKind::InvalidData,
                "invalid draft target",
            )),
            Err(e) => Err(e),
        }
    }
}

/// Unlike the normal document writer, which deliberately follows symlinks,
/// persist replaces the directory entry itself. Only a completed, synced JSON
/// file is ever made visible under the final name.
fn stage(directory: &Directory, draft: &Draft) -> io::Result<NamedTempFile> {
    let mut temp = tempfile::Builder::new()
        .prefix(".draft-")
        .suffix(".tmp")
        .tempfile_in(&directory.path)?;
    {
        let mut writer = BufWriter::new(temp.as_file_mut());
        serde_json::to_writer(&mut writer, draft)?;
        writer.flush()?;
    }
    temp.as_file().sync_all()?;
    Ok(temp)
}

fn write(root: &Path, draft: &Draft) -> io::Result<()> {
    draft.validate()?;
    let dir = Directory::open(root, true)?.ok_or(ErrorKind::NotFound)?;
    let target = dir.target(&draft.id)?;
    stage(&dir, draft)?.persist(target).map_err(|e| e.error)?;
    dir.sync();
    Ok(())
}

fn remove(root: &Path, id: &str) -> io::Result<()> {
    validate_id(id)?;
    let Some(dir) = Directory::open(root, false)? else {
        return Ok(());
    };
    match fs::remove_file(dir.target(id)?) {
        Ok(()) => dir.sync(),
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    Ok(())
}

fn read(dir: &Directory, id: &str) -> io::Result<Draft> {
    let file = open_no_follow(&dir.target(id)?, false)?;
    let draft: Draft = serde_json::from_reader(BufReader::new(file))?;
    draft.validate()?;
    if draft.id != id {
        return Err(io::Error::new(ErrorKind::InvalidData, "draft ID mismatch"));
    }
    Ok(draft)
}

fn list(root: &Path) -> io::Result<DraftList> {
    let mut result = DraftList::default();
    let Some(dir) = Directory::open(root, false)? else {
        return Ok(result);
    };
    for entry in fs::read_dir(&dir.path)? {
        let Ok(entry) = entry else {
            result.unreadable += 1;
            continue;
        };
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let Some(id) = name.strip_suffix(".json") else {
            continue;
        };
        match read(&dir, id) {
            Ok(draft) => result.drafts.push(draft),
            Err(_) => result.unreadable += 1,
        }
    }
    result
        .drafts
        .sort_by_key(|d| std::cmp::Reverse(d.updated_at));
    Ok(result)
}

async fn run<T: Send + 'static>(
    job: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(job)
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn draft_write(data: tauri::State<'_, DataRoot>, draft: Draft) -> Result<(), String> {
    let root = data.dir.clone();
    run(move || write(&root, &draft)).await
}

#[tauri::command]
pub async fn draft_remove(data: tauri::State<'_, DataRoot>, id: String) -> Result<(), String> {
    let root = data.dir.clone();
    run(move || remove(&root, &id)).await
}

#[tauri::command]
pub async fn draft_list(data: tauri::State<'_, DataRoot>) -> Result<DraftList, String> {
    let root = data.dir.clone();
    run(move || list(&root)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::test_dir;

    const A: &str = "b858d944-913d-41f4-a46a-426614174000";
    const B: &str = "0123456789abcdef0123456789abcdef";

    fn sample(id: &str, markdown: &str) -> Draft {
        Draft {
            version: 1,
            id: id.to_owned(),
            filename: "未命名.md".into(),
            pathname: None,
            markdown: markdown.to_owned(),
            updated_at: 1_700_000_000_000,
            line_ending: LineEnding::Crlf,
            trim_trailing_newline: 2,
            source_version: None,
        }
    }

    #[test]
    fn independent_drafts_round_trip_without_touching_the_source() {
        let root = test_dir();
        let root = root.path();
        let source = root.join("原文.md");
        fs::write(&source, "disk").unwrap();
        let mut named = sample(A, "标题\r\n未保存");
        named.pathname = Some(source.to_string_lossy().into_owned());
        named.source_version = Some(SourceVersion {
            mtime_ms: 1234.5,
            size: 4,
        });
        named.updated_at += 1;
        remove(root, A).unwrap();
        assert!(!root.join("drafts").exists());
        write(root, &sample(A, "previous")).unwrap();
        write(root, &sample(B, "")).unwrap();
        write(root, &named).unwrap();
        let result = list(root).unwrap();
        assert_eq!(result.unreadable, 0);
        assert_eq!(result.drafts.len(), 2);
        let json = serde_json::to_value(&result.drafts[0]).unwrap();
        assert_eq!(json["markdown"], "标题\r\n未保存");
        assert_eq!(json["lineEnding"], "crlf");
        assert_eq!(json["trimTrailingNewline"], 2);
        assert_eq!(json["sourceVersion"]["mtimeMs"], 1234.5);
        assert_eq!(json["updatedAt"], named.updated_at);
        assert_eq!(result.drafts[1].markdown, "");
        remove(root, A).unwrap();
        remove(root, A).unwrap();
        assert_eq!(list(root).unwrap().drafts[0].id, B);
        assert_eq!(fs::read_to_string(&source).unwrap(), "disk");
    }

    #[test]
    fn invalid_ids_and_versions_never_touch_disk() {
        let root = test_dir();
        for id in [
            "",
            "../note",
            r"..\note",
            "C:note",
            "draft.json",
            "0123456789ABCDEF0123456789ABCDEF",
            "b858d944-913d-11f4-a46a-426614174000",
            "b858d944-913d-41f4-146a-426614174000",
        ] {
            assert!(write(root.path(), &sample(id, "x")).is_err());
            assert!(remove(root.path(), id).is_err());
        }
        let mut draft = sample(A, "hello");
        draft.version = 2;
        assert!(write(root.path(), &draft).is_err());
        assert!(!root.path().join("drafts").exists());
    }

    #[test]
    fn bad_records_stay_on_disk_and_do_not_hide_the_good_one() {
        let root = test_dir();
        let root = root.path();
        write(root, &sample(A, "intact")).unwrap();
        let dir = root.join("drafts");
        let mismatch = dir.join(format!("{B}.json"));
        fs::copy(dir.join(format!("{A}.json")), &mismatch).unwrap();
        fs::write(dir.join(format!("{}.json", "b".repeat(32))), b"{").unwrap();
        let mut unknown = sample(&"a".repeat(32), "new format");
        unknown.version = 2;
        fs::write(
            dir.join(format!("{}.json", unknown.id)),
            serde_json::to_vec(&unknown).unwrap(),
        )
        .unwrap();
        fs::write(dir.join("bad-name.json"), b"{}").unwrap();
        fs::write(dir.join(".draft-interrupted.tmp"), b"{").unwrap();
        let result = list(root).unwrap();
        assert_eq!(result.unreadable, 4);
        assert_eq!(result.drafts.len(), 1);
        assert_eq!(result.drafts[0].markdown, "intact");
        assert!(mismatch.exists());
    }

    #[cfg(windows)]
    #[test]
    fn windows_junction_cannot_redirect_drafts_without_developer_mode() {
        // Directory junctions do not require the symlink creation privilege.
        // All names are fixed and relative to this test's private directory.
        let root = test_dir();
        let external = root.path().join("elsewhere");
        fs::create_dir(&external).unwrap();
        let cmd = PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32")
            .join("cmd.exe");
        let output = std::process::Command::new(cmd)
            .current_dir(root.path())
            .args(["/d", "/c", "mklink", "/J", "drafts", "elsewhere"])
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        assert!(list(root.path()).is_err());
        assert!(write(root.path(), &sample(A, "draft")).is_err());
        assert!(remove(root.path(), A).is_err());
        assert_eq!(fs::read_dir(&external).unwrap().count(), 0);
        fs::remove_dir(root.path().join("drafts")).unwrap();
    }

    #[cfg(any(windows, unix))]
    #[test]
    fn links_cannot_redirect_the_directory_or_a_record() {
        #[cfg(unix)]
        use std::os::unix::fs::{symlink as symlink_dir, symlink as symlink_file};
        #[cfg(windows)]
        use std::os::windows::fs::{symlink_dir, symlink_file};
        let root = test_dir();
        let outside = test_dir();
        let dir = root.path().join("drafts");
        let draft = sample(A, "inside");
        let external = outside.path().join("outside.json");
        fs::write(
            &external,
            serde_json::to_vec(&sample(A, "outside")).unwrap(),
        )
        .unwrap();
        let result = symlink_dir(outside.path(), &dir);
        #[cfg(windows)]
        if matches!(&result, Err(e) if e.raw_os_error() == Some(1314)) {
            eprintln!("creating symbolic links requires Windows Developer Mode");
            return;
        }
        result.unwrap();
        assert!(list(root.path()).is_err());
        assert!(write(root.path(), &draft).is_err());
        assert!(remove(root.path(), A).is_err());
        #[cfg(windows)]
        fs::remove_dir(&dir).unwrap();
        #[cfg(unix)]
        fs::remove_file(&dir).unwrap();
        fs::create_dir(&dir).unwrap();
        symlink_file(&external, dir.join(format!("{A}.json"))).unwrap();
        assert_eq!(list(root.path()).unwrap().unreadable, 1);
        assert!(write(root.path(), &draft).is_err());
        assert!(remove(root.path(), A).is_err());
        assert_eq!(
            fs::read(external).unwrap(),
            serde_json::to_vec(&sample(A, "outside")).unwrap()
        );
    }

    #[test]
    fn abrupt_exit_during_replacement_preserves_previous_snapshot() {
        const CHILD: &str = "FOLIRA_TEST_DRAFT_CRASH_DIRECTORY";
        if let Some(root) = std::env::var_os(CHILD) {
            let root = Path::new(&root);
            write(root, &sample(A, "committed")).unwrap();
            let dir = Directory::open(root, false).unwrap().unwrap();
            let _pending = stage(&dir, &sample(A, "uncommitted")).unwrap();
            // Leave the temp file and exit without unwinding or running Drop.
            std::process::exit(42);
        }
        let root = test_dir();
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "commands::drafts::tests::abrupt_exit_during_replacement_preserves_previous_snapshot"])
            .env(CHILD, root.path())
            .status()
            .unwrap();
        assert_eq!(status.code(), Some(42));
        let recovered = list(root.path()).unwrap();
        assert_eq!(recovered.unreadable, 0);
        assert_eq!(recovered.drafts.len(), 1);
        assert_eq!(recovered.drafts[0].markdown, "committed");
    }
}
