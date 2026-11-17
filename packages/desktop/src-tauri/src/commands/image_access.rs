// Local images are rendered through a custom `foliraimg` protocol instead of
// Tauri's asset protocol. The asset protocol has one fixed scope, so the only
// way to keep its reach from covering the whole disk is to validate every
// request here, against the directories the editor currently has open.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

use tauri::http::{header, Response, StatusCode};
use tauri::{AppHandle, Manager};

use super::paths::is_image_path;

#[derive(Default)]
struct ImageAccessState {
    native_documents: HashSet<PathBuf>,
    open_files: HashSet<PathBuf>,
    open_roots: Vec<PathBuf>,
    project_roots: Vec<PathBuf>,
    config_roots: Vec<PathBuf>,
    data_roots: Vec<PathBuf>,
    files: HashSet<PathBuf>,
}

/// Directories and explicitly selected files the editor may show or upload.
///
/// Roots are grouped by the operation that granted them so closing a document
/// or switching projects can revoke exactly that grant instead of growing a
/// process-lifetime allowlist.
#[derive(Default)]
pub struct ImageAccess {
    state: RwLock<ImageAccessState>,
}

fn canonical_dir(path: &Path) -> Option<PathBuf> {
    let canonical = std::fs::canonicalize(path).ok()?;
    canonical.is_dir().then_some(canonical)
}

const MARKDOWN_EXTENSIONS: [&str; 10] = [
    "md", "markdown", "mdown", "mkd", "mkdn", "mdwn", "mdtxt", "mdtext", "text", "txt",
];

fn is_markdown_file(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| MARKDOWN_EXTENSIONS.contains(&extension.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

impl ImageAccess {
    /// Replace the watched tab set with the documents that were actually read.
    /// A caller cannot nominate a new directory here: only files previously
    /// recorded by `record_open_file` survive the filter.
    pub fn record_open_files(&self, files: &[String]) {
        let mut next_files = HashSet::new();
        let mut next_roots = Vec::new();
        if let Ok(state) = self.state.read() {
            for file in files {
                let Ok(canonical) = std::fs::canonicalize(file) else {
                    continue;
                };
                if !state.open_files.contains(&canonical) {
                    continue;
                }
                if let Some(parent) = canonical.parent().and_then(canonical_dir) {
                    if !next_roots.contains(&parent) {
                        next_roots.push(parent);
                    }
                }
                next_files.insert(canonical);
            }
        }
        if let Ok(mut state) = self.state.write() {
            state.open_files = next_files;
            state.open_roots = next_roots;
        }
    }

    /// Remember a path that a native picker, native menu, CLI launch or the
    /// persisted session snapshot selected.
    pub fn authorize_document(&self, file: &str) {
        let Ok(canonical) = std::fs::canonicalize(file) else {
            return;
        };
        if !is_markdown_file(&canonical) {
            return;
        }
        let parent = canonical.parent().and_then(canonical_dir);
        if let Ok(mut state) = self.state.write() {
            state.native_documents.insert(canonical.clone());
            state.open_files.insert(canonical);
            if let Some(parent) = parent {
                if !state.open_roots.contains(&parent) {
                    state.open_roots.push(parent);
                }
            }
        }
    }

    pub fn is_native_document(&self, file: &str) -> bool {
        let Ok(canonical) = std::fs::canonicalize(file) else {
            return false;
        };
        self.state
            .read()
            .map(|state| state.native_documents.contains(&canonical))
            .unwrap_or(false)
    }

    /// Record one document actually read from disk.
    pub fn record_open_file(&self, file: &str) {
        let Ok(canonical) = std::fs::canonicalize(file) else {
            return;
        };
        if !is_markdown_file(&canonical) {
            return;
        }
        let Some(parent) = canonical.parent().and_then(canonical_dir) else {
            return;
        };
        if let Ok(mut state) = self.state.write() {
            state.open_files.insert(canonical);
            if !state.open_roots.contains(&parent) {
                state.open_roots.push(parent);
            }
        }
    }

    /// Replace the watched project root; `None` clears it.
    pub fn record_project(&self, root: Option<&str>) {
        let next = root
            .and_then(|root| canonical_dir(Path::new(root)))
            .into_iter()
            .collect();
        if let Ok(mut state) = self.state.write() {
            state.project_roots = next;
        }
    }

    /// Replace the configured-image-folder grant read from preferences.
    pub fn record_config_root(&self, root: Option<&Path>) {
        let next = root.and_then(canonical_dir).into_iter().collect();
        if let Ok(mut state) = self.state.write() {
            state.config_roots = next;
        }
    }

    pub fn record_data_root(&self, root: &Path) {
        let Some(canonical) = canonical_dir(root) else {
            return;
        };
        if let Ok(mut state) = self.state.write() {
            if !state.data_roots.contains(&canonical) {
                state.data_roots.push(canonical);
            }
        }
    }

    pub fn clear_open_files(&self) {
        if let Ok(mut state) = self.state.write() {
            state.open_files.clear();
            state.open_roots.clear();
            state.native_documents.clear();
        }
    }

    /// Record a directory Rust itself selected through a native dialog.
    pub fn record_directory(&self, directory: &Path) {
        let Some(canonical) = canonical_dir(directory) else {
            return;
        };
        if let Ok(mut state) = self.state.write() {
            if !state.open_roots.contains(&canonical) {
                state.open_roots.push(canonical);
            }
        }
    }

    pub fn allow_file(&self, path: &Path) -> Result<(), String> {
        let canonical = std::fs::canonicalize(path)
            .map_err(|error| format!("cannot resolve selected image: {error}"))?;
        if !canonical.is_file() {
            return Err(format!("selected image is not a file: {}", path.display()));
        }
        let mut state = self.state.write().map_err(|_| "image access lock poisoned")?;
        state.files.insert(canonical);
        Ok(())
    }

    /// Resolve a path once, then check the canonical result. Callers must use
    /// the returned path rather than their input: checking one spelling and
    /// reading another leaves a local swap window.
    fn allowed_path(&self, path: &Path) -> Option<PathBuf> {
        let canonical = std::fs::canonicalize(path).ok()?;
        let state = self.state.read().ok()?;
        if state.files.contains(&canonical) {
            return Some(canonical);
        }
        let roots = state
            .open_roots
            .iter()
            .chain(state.project_roots.iter())
            .chain(state.config_roots.iter())
            .chain(state.data_roots.iter());
        if roots.into_iter().any(|root| path_is_under(&canonical, root)) {
            return Some(canonical);
        }
        None
    }

    fn allows(&self, path: &Path) -> bool {
        self.allowed_path(path).is_some()
    }

    /// An upload path must be a readable image inside the same allowlist. This
    /// is deliberately checked again in Rust: the renderer decides what to
    /// show, but PicGo is handed the path natively and must not be a confused
    /// deputy for arbitrary files.
    pub fn allowed_upload_path(&self, path: &Path) -> Option<PathBuf> {
        let canonical = self.allowed_path(path)?;
        (canonical.is_file() && is_image_path(&canonical)).then_some(canonical)
    }
}

#[cfg(windows)]
fn path_is_under(path: &Path, root: &Path) -> bool {
    let path = path.to_string_lossy().to_lowercase();
    let root = root.to_string_lossy().to_lowercase();
    path == root
        || (path.starts_with(&root)
            && path
                .as_bytes()
                .get(root.len())
                .is_some_and(|byte| *byte == b'\\' || *byte == b'/'))
}

#[cfg(not(windows))]
fn path_is_under(path: &Path, root: &Path) -> bool {
    path.starts_with(root)
}

/// Read the configured image folder from the app's own preferences file.
///
/// The renderer cannot nominate a directory here; it can only ask Rust to
/// re-read the setting the user already persisted.
#[tauri::command]
pub fn image_access_sync_preferences(app: AppHandle) -> Result<(), String> {
    let Some(data) = app.try_state::<crate::paths::DataRoot>() else {
        return Ok(());
    };
    let Ok(contents) = std::fs::read_to_string(data.preferences()) else {
        return Ok(());
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&contents) else {
        return Ok(());
    };
    let Some(folder) = value.get("imageFolderPath").and_then(|value| value.as_str()) else {
        return Ok(());
    };
    let prefix = folder.split("${filename}").next().unwrap_or(folder);
    let candidate = if folder.contains("${filename}") {
        // `/pictures/${filename}` authorizes the configured parent folder, not
        // the whole placeholder expression.
        Path::new(prefix)
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from(prefix))
    } else {
        PathBuf::from(folder)
    };
    if candidate.is_absolute() {
        app.state::<ImageAccess>().record_config_root(Some(&candidate));
    }
    Ok(())
}

/// Authorize a file the native dialog actually returned.
#[tauri::command]
pub async fn pick_image_path(app: AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;

    let file = app
        .dialog()
        .file()
        .add_filter(
            "Images",
            &["png", "jpg", "jpeg", "gif", "svg", "webp", "bmp", "ico"],
        )
        .blocking_pick_file()?;
    let path = file.into_path().ok()?;
    let access = app.state::<ImageAccess>();
    access.allow_file(&path).ok()?;
    Some(path.to_string_lossy().into_owned())
}

/// The app creates attachment copies itself; this only accepts an image that
/// lives under the app data root or an already authorized directory.
#[tauri::command]
pub fn image_access_allow_local_copy(
    app: AppHandle,
    path: String,
) -> Result<(), String> {
    let canonical = std::fs::canonicalize(&path)
        .map_err(|error| format!("cannot resolve local image copy: {error}"))?;
    if !is_image_path(&canonical) {
        return Err("local attachment is not an image file".to_string());
    }
    let data = app.try_state::<crate::paths::DataRoot>();
    let under_data = data
        .and_then(|data| std::fs::canonicalize(&data.dir).ok())
        .is_some_and(|root| path_is_under(&canonical, &root));
    if !under_data && !app.state::<ImageAccess>().allows(&canonical) {
        return Err("local attachment is outside the app data root".to_string());
    }
    app.state::<ImageAccess>()
        .allow_file(Path::new(&canonical))?;
    Ok(())
}

/// Native Open File dialog: the selection authorizes that document's directory.
#[tauri::command]
pub async fn pick_markdown_file(app: AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;

    let file = app
        .dialog()
        .file()
        .add_filter(
            "Markdown",
            &["md", "markdown", "mdown", "mkd", "mkdn", "mdwn", "mdtxt", "mdtext", "text", "txt"],
        )
        .blocking_pick_file()?;
    let path = file.into_path().ok()?;
    app.state::<ImageAccess>()
        .authorize_document(&path.to_string_lossy());
    Some(path.to_string_lossy().into_owned())
}

/// Native project folder dialog: the selection authorizes the project tree.
#[tauri::command]
pub async fn pick_project_folder(app: AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;

    let folder = app.dialog().file().blocking_pick_folder()?;
    let path = folder.into_path().ok()?;
    app.state::<ImageAccess>().record_project(Some(&path.to_string_lossy()));
    Some(path.to_string_lossy().into_owned())
}

/// Re-authorize the project recorded in the app's own session snapshot.
#[tauri::command]
pub fn image_access_restore_session_project(app: AppHandle) -> Result<(), String> {
    let Some(data) = app.try_state::<crate::paths::DataRoot>() else {
        return Ok(());
    };
    let preferences = std::fs::read_to_string(data.preferences())
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok());
    let start_up = preferences
        .as_ref()
        .and_then(|value| value.get("startUpAction"))
        .and_then(|value| value.as_str())
        .unwrap_or("restoreAll");
    // Mirror resolveStartupPlan in the renderer: the session decides the
    // project for restore/open-last-folder, `folder` uses the configured
    // default, and `blank` selects neither.
    let use_session_project = matches!(start_up, "restoreAll" | "openLastFolder" | "lastSession");
    if use_session_project {
        if let Ok(contents) = std::fs::read_to_string(data.dir.join("session.json")) {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&contents) {
                if let Some(project) = value.get("project").and_then(|value| value.as_str()) {
                    app.state::<ImageAccess>().record_project(Some(project));
                }
                if start_up == "restoreAll" {
                    if let Some(tabs) = value.get("tabs").and_then(|value| value.as_array()) {
                        for tab in tabs.iter().filter_map(|tab| tab.as_str()) {
                            app.state::<ImageAccess>().authorize_document(tab);
                        }
                    }
                }
            }
        }
    } else if start_up == "folder" {
        if let Some(directory) = preferences
            .as_ref()
            .and_then(|value| value.get("defaultDirectoryToOpen"))
            .and_then(|value| value.as_str())
        {
            app.state::<ImageAccess>().record_project(Some(directory));
        }
    }
    Ok(())
}

/// Native Save As: the dialog selection authorizes its own directory.
#[tauri::command]
pub async fn pick_save_path(
    app: AppHandle,
    default_path: Option<String>,
) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;

    let mut builder = app.dialog().file();
    builder = builder.add_filter(
        "Markdown",
        &["md", "markdown", "mdown", "mkd", "mkdn", "mdwn", "mdtxt", "mdtext", "text", "txt"],
    );
    if let Some(default_path) = default_path {
        let path = PathBuf::from(&default_path);
        if path.is_absolute() {
            if let Some(parent) = path.parent() {
                builder = builder.set_directory(parent);
            }
            if let Some(name) = path.file_name().and_then(|name| name.to_str()) {
                builder = builder.set_file_name(name);
            }
        } else {
            builder = builder.set_file_name(&default_path);
        }
    }
    let file = builder.blocking_save_file()?;
    let path = file.into_path().ok()?;
    if let Some(parent) = path.parent() {
        app.state::<ImageAccess>().record_directory(parent);
    }
    Some(path.to_string_lossy().into_owned())
}

/// Serve one preview request. `convertFileSrc(path, 'foliraimg')` puts the
/// percent-encoded absolute path in the URL path.
pub fn handle_image_request(
    app: &AppHandle,
    request: tauri::http::Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let encoded = request.uri().path().trim_start_matches('/');
    let Ok(decoded) = percent_encoding::percent_decode_str(encoded).decode_utf8() else {
        return error_response(StatusCode::BAD_REQUEST, "image path is not UTF-8");
    };
    let path = Path::new(decoded.as_ref());
    let access = app.state::<ImageAccess>();
    let Some(path) = access.allowed_path(path) else {
        return error_response(StatusCode::FORBIDDEN, "image path is not authorized");
    };
    if !is_image_path(&path) {
        return error_response(StatusCode::NOT_FOUND, "path is not an image file");
    }
    let Ok(bytes) = std::fs::read(&path) else {
        return error_response(StatusCode::NOT_FOUND, "image file cannot be read");
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type(&path))
        .header(header::CACHE_CONTROL, "no-store")
        .body(bytes)
        .unwrap_or_else(|_| error_response(StatusCode::INTERNAL_SERVER_ERROR, "response error"))
}

fn content_type(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("svg") => "image/svg+xml",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        Some("ico") => "image/x-icon",
        Some("tif" | "tiff") => "image/tiff",
        Some("avif") => "image/avif",
        _ => "image/png",
    }
}

fn error_response(status: StatusCode, detail: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(detail.as_bytes().to_vec())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn scratch(name: &str) -> PathBuf {
        // A sandboxed Windows test process can be denied writes in the user's
        // temp directory; keep test files in the crate's target tree.
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("image-access-test-{name}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    #[test]
    fn roots_allow_descendants_and_reject_siblings() {
        let dir = scratch("roots");
        let inside = dir.join("assets").join("image.png");
        let outside = dir.join("sibling").join("secret.png");
        fs::create_dir_all(inside.parent().unwrap()).unwrap();
        fs::create_dir_all(outside.parent().unwrap()).unwrap();
        fs::write(&inside, [1u8]).unwrap();
        fs::write(&outside, [2u8]).unwrap();

        let access = ImageAccess::default();
        access.record_config_root(Some(&dir.join("assets")));
        assert!(access.allows(&inside));
        assert!(!access.allows(&outside));
        assert!(access.allowed_upload_path(&inside).is_some());
        assert!(access.allowed_upload_path(&outside).is_none());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn open_document_directories_are_trusted() {
        let dir = scratch("open-files");
        let document = dir.join("docs").join("note.md");
        let image = dir.join("docs").join("assets").join("image.png");
        fs::create_dir_all(image.parent().unwrap()).unwrap();
        fs::write(&document, b"# note").unwrap();
        fs::write(&image, [1u8]).unwrap();

        let access = ImageAccess::default();
        access.record_open_file(document.to_string_lossy().as_ref());
        assert!(access.allows(&image));
        assert!(access.allowed_upload_path(&image).is_some());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn closing_a_document_revokes_its_directory() {
        let dir = scratch("revoke");
        let document = dir.join("note.md");
        let image = dir.join("assets").join("image.png");
        fs::create_dir_all(image.parent().unwrap()).unwrap();
        fs::write(&document, b"# note").unwrap();
        fs::write(&image, [1u8]).unwrap();

        let access = ImageAccess::default();
        access.record_open_file(document.to_string_lossy().as_ref());
        assert!(access.allows(&image));
        access.clear_open_files();
        assert!(!access.allows(&image));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn closing_a_project_revokes_its_root() {
        let dir = scratch("project-revoke");
        let image = dir.join("assets").join("image.png");
        fs::create_dir_all(image.parent().unwrap()).unwrap();
        fs::write(&image, [1u8]).unwrap();

        let access = ImageAccess::default();
        access.record_project(Some(dir.to_string_lossy().as_ref()));
        assert!(access.allows(&image));
        access.record_project(None);
        assert!(!access.allows(&image));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn watch_open_files_cannot_nominate_unread_documents() {
        let dir = scratch("watch-unread");
        let document = dir.join("docs").join("note.md");
        let image = dir.join("docs").join("assets").join("image.png");
        fs::create_dir_all(image.parent().unwrap()).unwrap();
        fs::write(&document, b"# note").unwrap();
        fs::write(&image, [1u8]).unwrap();

        let access = ImageAccess::default();
        // A direct watch call for a document Rust never read grants nothing.
        access.record_open_files(&[document.to_string_lossy().into_owned()]);
        assert!(!access.allows(&image));

        access.record_open_file(document.to_string_lossy().as_ref());
        access.record_open_files(&[document.to_string_lossy().into_owned()]);
        assert!(access.allows(&image));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn documents_require_native_authorization_before_reading() {
        let dir = scratch("native-doc");
        let document = dir.join("note.md");
        fs::write(&document, b"# note").unwrap();

        let access = ImageAccess::default();
        assert!(!access.is_native_document(document.to_string_lossy().as_ref()));
        access.authorize_document(document.to_string_lossy().as_ref());
        assert!(access.is_native_document(document.to_string_lossy().as_ref()));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn open_file_watch_ignores_non_markdown_paths() {
        let dir = scratch("non-markdown-watch");
        let image = dir.join("image.png");
        fs::write(&image, [1u8]).unwrap();

        let access = ImageAccess::default();
        access.record_open_files(&[image.to_string_lossy().into_owned()]);
        assert!(!access.allows(&image));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn explicit_file_allowance_is_canonical() {
        let dir = scratch("file");
        let image = dir.join("selected.png");
        fs::write(&image, [1u8, 2, 3]).unwrap();
        let access = ImageAccess::default();
        assert!(!access.allows(&image));
        access.allow_file(&image).unwrap();
        assert!(access.allows(&image));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn non_image_files_are_not_uploadable() {
        let dir = scratch("not-image");
        let text = dir.join("note.txt");
        fs::write(&text, b"not an image").unwrap();
        let access = ImageAccess::default();
        access.record_config_root(Some(&dir));
        assert!(access.allows(&text));
        assert!(access.allowed_upload_path(&text).is_none());
        let _ = fs::remove_dir_all(dir);
    }
}
