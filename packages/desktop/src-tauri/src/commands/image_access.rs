// Local images are rendered through a custom `foliraimg` protocol instead of
// Tauri's asset protocol. The asset protocol has one fixed scope, so the only
// way to keep its reach from covering the whole disk is to validate every
// request here, against the directories the editor currently has open.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

use tauri::http::{header, Response, StatusCode};
use tauri::{AppHandle, Manager, State};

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
    pub fn set_roots(&self, roots: Vec<String>) -> Result<(), String> {
        let mut next = Vec::new();
        for root in roots {
            let Ok(canonical) = std::fs::canonicalize(root.trim()) else {
                continue;
            };
            if canonical.is_dir() {
                next.push(canonical);
            }
        }
        let mut state = self.state.write().map_err(|_| "image access lock poisoned")?;
        state.roots = next;
        Ok(())
    }

    pub fn allow_file(&self, path: &str) -> Result<(), String> {
        let canonical = std::fs::canonicalize(path.trim())
            .map_err(|error| format!("cannot resolve selected image: {error}"))?;
        if !canonical.is_file() {
            return Err(format!("selected image is not a file: {path}"));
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

#[tauri::command]
pub fn image_access_set_roots(
    access: State<'_, ImageAccess>,
    roots: Vec<String>,
) -> Result<(), String> {
    access.set_roots(roots)
}

#[tauri::command]
pub fn image_access_allow_file(
    access: State<'_, ImageAccess>,
    path: String,
) -> Result<(), String> {
    access.allow_file(&path)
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
        access
            .set_roots(vec![dir.join("assets").to_string_lossy().into_owned()])
            .unwrap();
        assert!(access.allows(&inside));
        assert!(!access.allows(&outside));
        assert!(access.allowed_upload_path(&inside).is_some());
        assert!(access.allowed_upload_path(&outside).is_none());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn explicit_file_allowance_is_canonical() {
        let dir = scratch("file");
        let image = dir.join("selected.png");
        fs::write(&image, [1u8, 2, 3]).unwrap();
        let access = ImageAccess::default();
        assert!(!access.allows(&image));
        access.allow_file(&image.to_string_lossy()).unwrap();
        assert!(access.allows(&image));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn non_image_files_are_not_uploadable() {
        let dir = scratch("not-image");
        let text = dir.join("note.txt");
        fs::write(&text, b"not an image").unwrap();
        let access = ImageAccess::default();
        access
            .set_roots(vec![dir.to_string_lossy().into_owned()])
            .unwrap();
        assert!(access.allows(&text));
        assert!(access.allowed_upload_path(&text).is_none());
        let _ = fs::remove_dir_all(dir);
    }
}
