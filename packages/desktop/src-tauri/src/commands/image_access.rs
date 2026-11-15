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
    roots: Vec<PathBuf>,
    files: HashSet<PathBuf>,
}

/// Directories and explicitly selected files the renderer may show or upload.
///
/// Roots are directory trees; `files` is the exact-file allowance used when the
/// user picks or drops an image outside an opened document/project folder.
#[derive(Default)]
pub struct ImageAccess {
    state: RwLock<ImageAccessState>,
}

impl ImageAccess {
    fn push_root(&self, root: &Path) {
        let Ok(canonical) = std::fs::canonicalize(root) else {
            return;
        };
        if !canonical.is_dir() {
            return;
        }
        if let Ok(mut state) = self.state.write() {
            if !state.roots.contains(&canonical) {
                state.roots.push(canonical);
            }
        }
    }

    /// Record the directory behind a document the editor actually opened.
    pub fn record_open_files(&self, files: &[String]) {
        for file in files {
            let Ok(canonical) = std::fs::canonicalize(file) else {
                continue;
            };
            if let Some(parent) = canonical.parent() {
                self.push_root(parent);
            }
        }
    }

    /// Record a project root the sidebar natively scanned and watched.
    pub fn record_project(&self, root: &str) {
        self.push_root(Path::new(root));
    }

    pub fn record_root(&self, root: &Path) {
        self.push_root(root);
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
        if state
            .roots
            .iter()
            .any(|root| path_is_under(&canonical, root))
        {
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
        app.state::<ImageAccess>().record_root(&candidate);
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
        access.record_root(&dir.join("assets"));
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
        access.record_open_files(&[document.to_string_lossy().into_owned()]);
        assert!(access.allows(&image));
        assert!(access.allowed_upload_path(&image).is_some());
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
        access.record_root(&dir);
        assert!(access.allows(&text));
        assert!(access.allowed_upload_path(&text).is_none());
        let _ = fs::remove_dir_all(dir);
    }
}
