// Local images are rendered through a custom `foliraimg` protocol instead of
// Tauri's asset protocol. The asset protocol has one fixed scope, so the only
// way to keep its reach from covering the whole disk is to validate every
// request here, against the directories the editor currently has open.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Condvar, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};

use tauri::http::{header, Response, StatusCode};
use tauri::{AppHandle, Manager};

use super::paths::is_image_path;
use super::project::MARKDOWN_EXTENSIONS;

#[cfg(test)]
pub(crate) static TEST_STATE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Default)]
struct ImageAccessState {
    native_documents: HashSet<PathBuf>,
    history_targets: HashSet<PathBuf>,
    open_files: HashSet<PathBuf>,
    open_roots: Vec<PathBuf>,
    /// Native Save-As target directories, kept apart from tab roots so a
    /// subsequent watch_open_files refresh cannot revoke them.
    save_roots: Vec<PathBuf>,
    project_roots: Vec<PathBuf>,
    /// The path selected by the startup plan. It becomes a project root only
    /// when `watch_project` reports that this exact directory opened.
    pending_project: Option<PathBuf>,
    /// Directories named by this process's command line. One-shot credentials;
    /// removed as soon as one becomes the current project.
    pending_project_dirs: Vec<PathBuf>,
    current_project: Option<PathBuf>,
    startup_mismatch: bool,
    restore_ready: bool,
    image_folder_override: Option<PathBuf>,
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

pub(super) fn is_markdown_file(path: &Path) -> bool {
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

    // Image-directory grants are broader than document access. Only the
    // chosen save target (including the editor's implicit .md) gets history.
    pub(super) fn history_target(&self, path: &Path) {
        let mut target = path.to_path_buf();
        if target.extension().is_none() {
            target.set_extension("md");
        }
        let Some(parent) = target.parent().and_then(canonical_dir) else {
            return;
        };
        if let (Some(name), Ok(mut state)) = (target.file_name(), self.state.write()) {
            state.history_targets.insert(parent.join(name));
        }
    }

    pub(super) fn history_allowed(&self, file: &str) -> bool {
        let Ok(path) = std::fs::canonicalize(file) else {
            return false;
        };
        is_markdown_file(&path)
            && self.state.read().is_ok_and(|state| {
                state.native_documents.contains(&path)
                    || state.open_files.contains(&path)
                    || state.history_targets.contains(&path)
                    || state
                        .project_roots
                        .iter()
                        .any(|root| path.starts_with(root))
            })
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

    /// Capture the identity before rename removes it. Moving a symlink moves
    /// the link, not the document it resolves to.
    pub(super) fn moving_document(path: &Path) -> Option<PathBuf> {
        if !is_markdown_file(path) || !path.symlink_metadata().ok()?.is_file() {
            return None;
        }
        path.canonicalize().ok()
    }

    /// Apply only after the filesystem move succeeded. Generic move_path can
    /// transfer a live document within its existing directory, never across
    /// directories. Only the native Move To dialog can choose a new root.
    pub(super) fn document_moved(&self, source: &Path, dest: &Path, picked: bool) {
        let destination = Self::moving_document(dest).filter(|path| {
            (picked || source.parent() == path.parent())
                && dest.parent().and_then(canonical_dir).as_deref() == path.parent()
        });
        let Ok(mut state) = self.state.write() else {
            return;
        };
        if state.history_targets.remove(source) {
            if let Some(path) = &destination {
                state.history_targets.insert(path.clone());
            }
        }
        let trusted = state.native_documents.remove(source);
        let open = state.open_files.remove(source);
        let saved = source
            .parent()
            .is_some_and(|parent| state.save_roots.iter().any(|root| root == parent));
        // A session-only open file still owns a root that must be released.
        if !open && !trusted && !saved && !picked {
            return;
        }
        let transfer = (trusted && open) || picked;
        if transfer {
            if let Some(path) = &destination {
                state.native_documents.insert(path.clone());
                state.open_files.insert(path.clone());
            }
        }
        state.open_roots = state
            .open_files
            .iter()
            .filter_map(|path| path.parent().map(Path::to_owned))
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        drop(state);
        #[cfg(windows)]
        if trusted || saved || picked {
            native_store::document_moved(source, destination.as_deref(), transfer);
        }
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

    /// Defer a startup project until the renderer confirms it opened.
    pub fn begin_startup_project(&self, root: &str) {
        let Some(canonical) = canonical_dir(Path::new(root)) else {
            return;
        };
        if let Ok(mut state) = self.state.write() {
            state.pending_project = Some(canonical);
        }
    }

    /// Register a command-line directory for this process only.
    pub fn remember_pending_directory(&self, path: &Path) {
        let Some(canonical) = canonical_dir(path) else {
            return;
        };
        if let Ok(mut state) = self.state.write() {
            if !state.pending_project_dirs.contains(&canonical) {
                state.pending_project_dirs.push(canonical);
            }
        }
    }

    /// A native folder picker/menu selection is already a user action; it
    /// becomes the current project immediately.
    pub fn activate_project(&self, root: &str) {
        let Some(canonical) = canonical_dir(Path::new(root)) else {
            return;
        };
        if let Ok(mut state) = self.state.write() {
            state.project_roots = vec![canonical.clone()];
            state.current_project = Some(canonical.clone());
            state.pending_project = None;
            state
                .pending_project_dirs
                .retain(|directory| directory != &canonical);
        }
    }

    /// Confirm that a trusted startup/CLI directory actually opened. This is
    /// the only place the renderer's `watch_project` call may extend the
    /// allowlist, and the credential is consumed on success.
    pub fn activate_pending_project(&self, path: &Path) -> bool {
        let Some(canonical) = canonical_dir(path) else {
            return false;
        };
        if let Ok(mut state) = self.state.write() {
            let pending = state.pending_project.as_ref() == Some(&canonical);
            let cli = state
                .pending_project_dirs
                .iter()
                .any(|dir| dir == &canonical);
            let current = state.current_project.as_ref() == Some(&canonical);
            if !(pending || cli || current) {
                return false;
            }
            state.project_roots = vec![canonical.clone()];
            state.current_project = Some(canonical.clone());
            if pending {
                state.pending_project = None;
            }
            state
                .pending_project_dirs
                .retain(|directory| directory != &canonical);
        }
        true
    }

    pub fn restore_ready(&self) -> bool {
        self.state
            .read()
            .map(|state| state.restore_ready)
            .unwrap_or(false)
    }

    pub fn startup_mismatch(&self) -> bool {
        self.state
            .read()
            .map(|state| state.startup_mismatch)
            .unwrap_or(false)
    }

    /// Release the project grant. Returns whether a project was actually
    /// active, so only that case clears the persisted current-project record.
    pub fn clear_project(&self) -> bool {
        if let Ok(mut state) = self.state.write() {
            let had_grant = state.current_project.is_some()
                || state.pending_project.is_some()
                || !state.pending_project_dirs.is_empty();
            state.project_roots.clear();
            state.current_project = None;
            state.pending_project = None;
            state.pending_project_dirs.clear();
            return had_grant;
        }
        false
    }

    pub fn clear_project_matching(&self, expected: &Path) -> bool {
        let Some(canonical) = canonical_dir(expected) else {
            return false;
        };
        let Ok(mut state) = self.state.write() else {
            return false;
        };
        let current_matches = state.current_project.as_ref() == Some(&canonical);
        let pending_matches = state.pending_project.as_ref() == Some(&canonical);
        let pending_dir_matches = state.pending_project_dirs.iter().any(|directory| {
            canonical_dir(directory).is_some_and(|directory| directory == canonical)
        });
        if !current_matches && !pending_matches && !pending_dir_matches {
            return false;
        }
        if current_matches {
            state.project_roots.clear();
            state.current_project = None;
        }
        if pending_matches {
            state.pending_project = None;
        }
        if pending_dir_matches {
            state.pending_project_dirs.retain(|directory| {
                canonical_dir(directory).map_or(true, |directory| directory != canonical)
            });
        }
        true
    }

    pub fn forget_project(&self) {
        self.clear_project();
    }

    /// Replace the configured-image-folder grant read from preferences.
    pub fn record_config_root(&self, root: Option<&Path>) {
        let next = root.and_then(canonical_dir).into_iter().collect();
        if let Ok(mut state) = self.state.write() {
            state.config_roots = next;
        }
    }

    /// A folder chosen while startup restore is still scanning wins over the
    /// snapshot it read before the picker ran.
    pub fn remember_runtime_image_folder(&self, root: &Path) {
        let Some(canonical) = canonical_dir(root) else {
            return;
        };
        if let Ok(mut state) = self.state.write() {
            state.image_folder_override = Some(canonical.clone());
            state.config_roots = vec![canonical];
        }
    }

    pub fn record_startup_image_folder(&self, root: &Path) {
        let Some(canonical) = canonical_dir(root) else {
            return;
        };
        if let Ok(mut state) = self.state.write() {
            if state.image_folder_override.is_none() {
                state.config_roots = vec![canonical];
            }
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
            if !state.save_roots.contains(&canonical) {
                state.save_roots.push(canonical);
            }
        }
    }

    pub fn allow_file(&self, path: &Path) -> Result<(), String> {
        let canonical = std::fs::canonicalize(path)
            .map_err(|error| format!("cannot resolve selected image: {error}"))?;
        if !canonical.is_file() {
            return Err(format!("selected image is not a file: {}", path.display()));
        }
        let mut state = self
            .state
            .write()
            .map_err(|_| "image access lock poisoned")?;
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
            .chain(state.save_roots.iter())
            .chain(state.project_roots.iter())
            .chain(state.config_roots.iter())
            .chain(state.data_roots.iter());
        if roots
            .into_iter()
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

    /// Convert a Windows extended-length path to the spelling used in
    /// Markdown: `\\?\E:\...` -> `E:\...`, `\\?\UNC\server\share` ->
    /// `\\server\share`. Other platforms return the path unchanged.
    fn display_path(path: &Path) -> String {
        let text = path.to_string_lossy();
        if let Some(rest) = text.strip_prefix("\\\\?\\UNC\\") {
            return format!("\\\\{}", rest);
        }
        if let Some(rest) = text.strip_prefix("\\\\?\\") {
            return rest.to_string();
        }
        text.into_owned()
    }

    /// Exact files restored from the native grant. The renderer mirrors this
    /// list so `imagePreviewSrc` can build a protocol URL after a restart.
    pub fn granted_files(&self) -> Vec<String> {
        self.state
            .read()
            .map(|state| {
                state
                    .files
                    .iter()
                    .map(|path| ImageAccess::display_path(path))
                    .collect()
            })
            .unwrap_or_default()
    }
}

#[tauri::command]
pub fn image_access_ready(app: AppHandle) -> bool {
    app.state::<ImageAccess>().restore_ready()
}

/// Waits without blocking the window thread; the bridge calls this before it
/// hydrates file grants or reads the startup mismatch flag.
#[tauri::command]
pub async fn image_access_wait_ready(app: AppHandle) -> bool {
    tauri::async_runtime::spawn_blocking(move || {
        if app.state::<ImageAccess>().restore_ready() {
            return true;
        }
        // The preview gates wait on the same signal, so readiness has one
        // source instead of one poll loop per caller.
        restore_signal().wait_ready(IMAGE_REQUEST_TIMEOUT)
    })
    .await
    .unwrap_or(false)
}

#[tauri::command]
pub fn image_access_startup_mismatch(app: AppHandle) -> bool {
    app.state::<ImageAccess>().startup_mismatch()
}

#[tauri::command]
pub fn image_access_files(app: AppHandle) -> Vec<String> {
    app.state::<ImageAccess>().granted_files()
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
    remember_file(&path);
    Some(path.to_string_lossy().into_owned())
}

/// The app creates attachment copies itself; this only accepts an image that
/// lives under the app data root or an already authorized directory.
#[tauri::command]
pub fn image_access_allow_local_copy(app: AppHandle, path: String) -> Result<(), String> {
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
        .add_filter("Markdown", &MARKDOWN_EXTENSIONS)
        .blocking_pick_file()?;
    let path = file.into_path().ok()?;
    app.state::<ImageAccess>()
        .authorize_document(&path.to_string_lossy());
    remember_document(&path);
    Some(path.to_string_lossy().into_owned())
}

/// Native default-directory picker for the startup "folder" mode. Kept apart
/// from the current project so opening project B cannot change what A will be
/// authorized as after restart.
#[tauri::command]
pub async fn pick_default_directory(app: AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;

    let folder = app.dialog().file().blocking_pick_folder()?;
    let path = folder.into_path().ok()?;
    remember_default_directory(&path);
    Some(path.to_string_lossy().into_owned())
}

/// Native project folder dialog: the selection authorizes the project tree.
#[tauri::command]
pub async fn pick_project_folder(app: AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;

    let folder = app.dialog().file().blocking_pick_folder()?;
    let path = folder.into_path().ok()?;
    app.state::<ImageAccess>()
        .activate_project(&path.to_string_lossy());
    remember_project(&path);
    Some(path.to_string_lossy().into_owned())
}

/// Native image-folder picker: this is the only way the settings path gets a
/// config root, so rewriting preferences.json cannot authorize a directory.
#[tauri::command]
pub async fn pick_image_folder(app: AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;

    let folder = app.dialog().file().blocking_pick_folder()?;
    let path = folder.into_path().ok()?;
    app.state::<ImageAccess>()
        .remember_runtime_image_folder(&path);
    remember_image_folder(&path);
    Some(path.to_string_lossy().into_owned())
}

pub(super) fn choose_document_path(
    app: &AppHandle,
    default_path: Option<String>,
) -> Option<PathBuf> {
    use tauri_plugin_dialog::DialogExt;

    let mut builder = app.dialog().file();
    builder = builder.add_filter("Markdown", &MARKDOWN_EXTENSIONS);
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
    builder.blocking_save_file()?.into_path().ok()
}

/// Native Save As: the dialog selection authorizes its own directory.
#[tauri::command]
pub async fn pick_save_path(app: AppHandle, default_path: Option<String>) -> Option<String> {
    let path = choose_document_path(&app, default_path)?;
    if let Some(parent) = path.parent() {
        app.state::<ImageAccess>().record_directory(parent);
        app.state::<ImageAccess>().history_target(&path);
        remember_save_dir(parent);
        remember_save_document(&path);
    }
    Some(path.to_string_lossy().into_owned())
}

/// Serve one preview request. `convertFileSrc(path, 'foliraimg')` puts the
/// percent-encoded absolute path in the URL path.
pub fn handle_image_request(
    app: &AppHandle,
    request: tauri::http::Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    let encoded = request.uri().path().trim_start_matches('/');
    let Ok(decoded) = percent_encoding::percent_decode_str(encoded).decode_utf8() else {
        responder.respond(error_response(
            StatusCode::BAD_REQUEST,
            "image path is not UTF-8",
        ));
        return;
    };
    // The protocol callback runs on the WebView thread, so it only decodes and
    // hands off; authorization and reads belong to the image threads below.
    let job = ImageJob {
        app: app.clone(),
        path: PathBuf::from(decoded.as_ref()),
        responder,
        deadline: Instant::now() + IMAGE_REQUEST_TIMEOUT,
    };
    match image_pipeline().admit(job) {
        Ok(()) => {}
        // Admission never waits: a full queue is answered now, leaving the
        // protocol thread free instead of stalling it until a reader is idle.
        Err(mpsc::TrySendError::Full(job)) => job.responder.respond(error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "image queue is full",
        )),
        Err(mpsc::TrySendError::Disconnected(job)) => job.responder.respond(error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "image worker stopped",
        )),
    }
}

/// A request's whole budget, counted from arrival so time spent queued (or
/// parked) cannot extend it. Restore can stay pending forever, and a preview
/// the renderer has given up on must not keep the pipeline occupied.
const IMAGE_REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

/// Four readers are the concurrency bound for file reads.
const READ_WORKERS: usize = 4;

/// Bounded handoffs: a request beyond these depths is refused with 503 rather
/// than buffered without limit, and nothing that accepts a request waits on a
/// full queue. The depths are generous enough for a screen of images loading
/// at once.
const INBOX_DEPTH: usize = 64;
const READ_QUEUE_DEPTH: usize = 64;
const PENDING_LIMIT: usize = 64;

/// One preview request, from arrival to response.
struct ImageJob {
    app: AppHandle,
    path: PathBuf,
    responder: tauri::UriSchemeResponder,
    deadline: Instant,
}

impl PendingRequest for ImageJob {
    fn deadline(&self) -> Instant {
        self.deadline
    }
}

/// A request parked until restore reports ready.
trait PendingRequest: Send + 'static {
    /// The instant after which the request must be refused rather than served.
    fn deadline(&self) -> Instant;

    fn expired(&self) -> bool {
        self.deadline() <= Instant::now()
    }
}

/// Callbacks that let one pipeline implementation serve both the app and the
/// tests; the queues, threads and routing are the same code in both.
struct PipelineHooks<J> {
    authorized: Arc<dyn Fn(&J) -> bool + Send + Sync>,
    refuse: Arc<dyn Fn(J, Refusal) + Send + Sync>,
    serve: Arc<dyn Fn(J) + Send + Sync>,
}

/// The fixed request pipeline: one inbox, one dispatcher, four readers and one
/// restore waiter over the gate.
struct Pipeline<J> {
    inbox: mpsc::SyncSender<J>,
    gate: Arc<RestoreGate<J>>,
}

impl<J: PendingRequest> Pipeline<J> {
    /// Start the fixed threads. The queue depths bound buffered requests; a
    /// full queue is reported back to the caller instead of being waited on.
    fn spawn(
        inbox_depth: usize,
        read_depth: usize,
        workers: usize,
        gate: RestoreGate<J>,
        hooks: PipelineHooks<J>,
    ) -> Self {
        let (inbox, inbox_receiver) = mpsc::sync_channel::<J>(inbox_depth.max(1));
        let (read_queue, read_receiver) = mpsc::sync_channel::<J>(read_depth.max(1));
        let gate = Arc::new(gate);

        let read_receiver = Arc::new(Mutex::new(read_receiver));
        for _ in 0..workers {
            let read_receiver = read_receiver.clone();
            let serve = hooks.serve.clone();
            std::thread::spawn(move || run_read_worker(read_receiver, serve));
        }
        // The waiter is the only thread that blocks on restore, so requests
        // that arrive before it opens park there instead of on a reader.
        {
            let gate = gate.clone();
            let read_queue = read_queue.clone();
            let authorized = hooks.authorized.clone();
            let refuse = hooks.refuse.clone();
            std::thread::spawn(move || run_restore_waiter(gate, read_queue, authorized, refuse));
        }
        {
            let gate = gate.clone();
            let read_queue = read_queue.clone();
            let authorized = hooks.authorized;
            let refuse = hooks.refuse;
            std::thread::spawn(move || {
                run_dispatcher(inbox_receiver, read_queue, gate, authorized, refuse)
            });
        }
        Self { inbox, gate }
    }

    /// Hand one request to the pipeline without blocking.
    fn admit(&self, job: J) -> Result<(), mpsc::TrySendError<J>> {
        self.inbox.try_send(job)
    }

    fn open_restore(&self) {
        self.gate.open();
    }
}

/// The one consumer of the inbox: every request is adjudicated here, in
/// arrival order, without ever waiting for restore or for a free reader.
fn run_dispatcher<J: PendingRequest>(
    inbox: mpsc::Receiver<J>,
    read_queue: mpsc::SyncSender<J>,
    gate: Arc<RestoreGate<J>>,
    authorized: Arc<dyn Fn(&J) -> bool + Send + Sync>,
    refuse: Arc<dyn Fn(J, Refusal) + Send + Sync>,
) {
    while let Ok(job) = inbox.recv() {
        let mut is_authorized = |job: &J| authorized(job);
        let mut expired = |job: &J| job.expired();
        let mut handoff = |job: J| try_handoff(&read_queue, job);
        let mut refuse_job = |job: J, refusal: Refusal| refuse(job, refusal);
        route_request(
            job,
            &mut is_authorized,
            &mut expired,
            &gate,
            &mut handoff,
            &mut refuse_job,
        );
    }
}

/// Readers take requests only after the dispatcher or waiter authorized them.
fn run_read_worker<J>(
    receiver: Arc<Mutex<mpsc::Receiver<J>>>,
    serve: Arc<dyn Fn(J) + Send + Sync>,
) {
    loop {
        let job = match receiver.lock() {
            Ok(receiver) => receiver.recv(),
            Err(_) => return,
        };
        let Ok(job) = job else {
            return;
        };
        serve(job);
    }
}

/// Waits on the shared restore signal and settles every request parked before
/// it opened: authorized paths go to the readers, the rest are refused.
fn run_restore_waiter<J: PendingRequest>(
    gate: Arc<RestoreGate<J>>,
    read_queue: mpsc::SyncSender<J>,
    authorized: Arc<dyn Fn(&J) -> bool + Send + Sync>,
    refuse: Arc<dyn Fn(J, Refusal) + Send + Sync>,
) {
    loop {
        match gate.wait_for_open() {
            GateWake::Expired(jobs) => {
                for job in jobs {
                    refuse(job, Refusal::TimedOut);
                }
            }
            GateWake::Ready(jobs) => {
                for job in jobs {
                    let mut is_authorized = |job: &J| authorized(job);
                    let mut handoff = |job: J| try_handoff(&read_queue, job);
                    let mut refuse_job = |job: J, refusal: Refusal| refuse(job, refusal);
                    settle_after_restore(job, &mut is_authorized, &mut handoff, &mut refuse_job);
                }
                return;
            }
            GateWake::Broken => return,
        }
    }
}

/// Hand a request to the readers. The request comes back when the bounded
/// reader queue is full, so the caller answers it instead of blocking the
/// dispatcher, which would delay every later request.
fn try_handoff<J>(read_queue: &mpsc::SyncSender<J>, job: J) -> Result<(), (J, Refusal)> {
    match read_queue.try_send(job) {
        Ok(()) => Ok(()),
        Err(mpsc::TrySendError::Full(job)) => Err((job, Refusal::Busy)),
        Err(mpsc::TrySendError::Disconnected(job)) => Err((job, Refusal::Stopped)),
    }
}

fn refuse_job(job: ImageJob, refusal: Refusal) {
    job.responder.respond(refusal_response(refusal));
}

fn refusal_response(refusal: Refusal) -> Response<Vec<u8>> {
    match refusal {
        Refusal::TimedOut => error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "image access restore timed out",
        ),
        Refusal::Busy => error_response(StatusCode::SERVICE_UNAVAILABLE, "image queue is full"),
        Refusal::Stopped => error_response(StatusCode::SERVICE_UNAVAILABLE, "image worker stopped"),
        Refusal::Unauthorized => {
            error_response(StatusCode::FORBIDDEN, "image path is not authorized")
        }
    }
}

/// Authorization at the reader: a grant can be revoked while a request waits
/// for a reader, so the decision is repeated immediately before the read. An
/// `Err` is always the 403 refusal, never a path to serve.
fn reader_allowed_path(access: &ImageAccess, path: &Path) -> Result<PathBuf, Refusal> {
    access.allowed_path(path).ok_or(Refusal::Unauthorized)
}

/// One reader: the only slow step it holds is the read itself, which is what
/// keeps the pool at four concurrent file reads.
fn serve_image_job(job: ImageJob) {
    // Anything that waited out its deadline is refused before touching disk.
    if job.expired() {
        job.responder.respond(error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "image read timed out",
        ));
        return;
    }
    // A grant can be revoked or a path retargeted after dispatch, so the
    // canonical path is resolved and checked again right before the read.
    let app = job.app.clone();
    let access = app.state::<ImageAccess>();
    let path = match reader_allowed_path(&access, &job.path) {
        Ok(path) => path,
        Err(refusal) => {
            job.responder.respond(refusal_response(refusal));
            return;
        }
    };
    // Canonicalization is filesystem I/O of its own, so the deadline is
    // checked once more here. `serve_image` is the only step left without one,
    // because `std::fs::read` cannot be given a timeout.
    if job.expired() {
        job.responder.respond(error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "image read timed out",
        ));
        return;
    }
    job.responder.respond(serve_image(&path));
}

/// Why a request was refused instead of served.
#[derive(Debug, PartialEq, Eq)]
enum Refusal {
    /// It waited for restore past its deadline.
    TimedOut,
    /// A bounded queue is full, so it was refused rather than buffered.
    Busy,
    /// The reader pool is gone.
    Stopped,
    /// Restore finished and the path is still not authorized.
    Unauthorized,
}

/// Route one request without doing any I/O: the caller supplies authorization
/// and the effects. Generic over the job so the ordering is testable without a
/// live `AppHandle` or URI responder.
fn route_request<J: PendingRequest>(
    job: J,
    authorized: &mut impl FnMut(&J) -> bool,
    expired: &mut impl FnMut(&J) -> bool,
    gate: &RestoreGate<J>,
    read: &mut impl FnMut(J) -> Result<(), (J, Refusal)>,
    refuse: &mut impl FnMut(J, Refusal),
) {
    // Authorization comes first: a path the allowlist already covers reaches a
    // reader no matter how many other requests are waiting for restore.
    if authorized(&job) {
        return deliver(job, read, refuse);
    }
    if expired(&job) {
        refuse(job, Refusal::TimedOut);
        return;
    }
    // `park` re-reads readiness under the gate lock, so a request that races
    // the open is settled here rather than parked after the waiter drained.
    match gate.park(job) {
        Parking::Parked => {}
        Parking::Open(job) | Parking::Broken(job) => {
            settle_after_restore(job, authorized, read, refuse)
        }
        Parking::Full(job) => refuse(job, Refusal::Busy),
    }
}

/// Answer the request here when the readers cannot take it now.
fn deliver<J>(
    job: J,
    read: &mut impl FnMut(J) -> Result<(), (J, Refusal)>,
    refuse: &mut impl FnMut(J, Refusal),
) {
    if let Err((job, refusal)) = read(job) {
        refuse(job, refusal);
    }
}

/// Settle a request now that restore has finished. Authorization is checked
/// again here because restore is what grants the paths these requests were
/// waiting for; refusing on the pre-restore answer would break restored images.
fn settle_after_restore<J>(
    job: J,
    authorized: &mut impl FnMut(&J) -> bool,
    read: &mut impl FnMut(J) -> Result<(), (J, Refusal)>,
    refuse: &mut impl FnMut(J, Refusal),
) {
    if authorized(&job) {
        deliver(job, read, refuse);
    } else {
        refuse(job, Refusal::Unauthorized);
    }
}

/// The process-wide restore-ready latch. The bridge and every preview gate wait
/// on this one signal, so opening it is the single transition from "restore may
/// still grant paths" to "the allowlist is final".
struct RestoreSignal {
    ready: Mutex<bool>,
    /// Also carries the gates' park notifications: a waiter woken here re-reads
    /// the flag and the parked requests under the same readiness lock, so an
    /// open cannot be missed.
    wake: Condvar,
}

impl RestoreSignal {
    fn new() -> Self {
        Self {
            ready: Mutex::new(false),
            wake: Condvar::new(),
        }
    }

    fn open(&self) {
        if let Ok(mut ready) = self.ready.lock() {
            *ready = true;
            self.wake.notify_all();
        }
    }

    /// Wait for restore or for `timeout` to pass; returns whether it is open.
    /// Every caller shares this one condition variable instead of polling.
    fn wait_ready(&self, timeout: Duration) -> bool {
        let Ok(mut ready) = self.ready.lock() else {
            return false;
        };
        let deadline = Instant::now() + timeout;
        while !*ready {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return false;
            }
            match self.wake.wait_timeout(ready, remaining) {
                Ok((next, timeout)) => {
                    ready = next;
                    if timeout.timed_out() && !*ready {
                        return false;
                    }
                }
                Err(_) => return false,
            }
        }
        true
    }
}

/// The shared signal for this process.
fn restore_signal() -> Arc<RestoreSignal> {
    static SIGNAL: OnceLock<Arc<RestoreSignal>> = OnceLock::new();
    SIGNAL
        .get_or_init(|| Arc::new(RestoreSignal::new()))
        .clone()
}

/// Close the shared signal again so a test can exercise the pre-restore window.
/// Tests that touch it hold `TEST_STATE_LOCK`, which the restore tests also hold.
#[cfg(test)]
fn reset_restore_signal() {
    if let Ok(mut ready) = restore_signal().ready.lock() {
        *ready = false;
    }
}

#[cfg(test)]
fn restore_signal_ready() -> bool {
    restore_signal()
        .ready
        .lock()
        .map(|ready| *ready)
        .unwrap_or(false)
}

/// The shared restore latch for preview requests: the process signal plus the
/// bounded set of requests parked before it opened.
struct RestoreGate<J> {
    signal: Arc<RestoreSignal>,
    jobs: Mutex<Vec<J>>,
    pending_limit: usize,
}

/// What the restore waiter learned when it woke up.
enum GateWake<J> {
    /// Restore is still pending; these requests ran out of time while parked.
    Expired(Vec<J>),
    /// Restore is ready; these requests were parked before it became ready.
    Ready(Vec<J>),
    /// The gate mutex was poisoned, so the waiter stops instead of panicking.
    Broken,
}

/// What the gate did with a request that cannot be authorized yet.
enum Parking<J> {
    /// The gate holds it; the waiter will settle it.
    Parked,
    /// Restore already opened, so the caller settles it now.
    Open(J),
    /// `pending_limit` requests are already parked: refuse instead of growing.
    Full(J),
    /// The gate lock is poisoned; settle the request now rather than lose it.
    Broken(J),
}

impl<J> RestoreGate<J> {
    fn new() -> Self {
        Self::on_signal(restore_signal(), PENDING_LIMIT)
    }

    fn on_signal(signal: Arc<RestoreSignal>, pending_limit: usize) -> Self {
        Self {
            signal,
            jobs: Mutex::new(Vec::new()),
            pending_limit,
        }
    }

    #[cfg(test)]
    fn with_limit(pending_limit: usize) -> Self {
        Self::on_signal(Arc::new(RestoreSignal::new()), pending_limit)
    }

    fn open(&self) {
        self.signal.open();
    }

    /// How many requests are parked. Tests use it to wait until a request has
    /// been adjudicated before changing the allowlist again.
    #[cfg(test)]
    fn pending(&self) -> usize {
        self.jobs.lock().map(|jobs| jobs.len()).unwrap_or(0)
    }
}

impl<J: PendingRequest> RestoreGate<J> {
    /// Park a request that cannot be authorized yet. A request is handed back
    /// when restore already opened (or the lock is unusable) so the caller can
    /// settle it instead of losing it; at the cap it is refused instead of
    /// growing the pending list.
    fn park(&self, job: J) -> Parking<J> {
        let Ok(ready) = self.signal.ready.lock() else {
            return Parking::Broken(job);
        };
        if *ready {
            return Parking::Open(job);
        }
        let Ok(mut jobs) = self.jobs.lock() else {
            return Parking::Broken(job);
        };
        if jobs.len() >= self.pending_limit {
            return Parking::Full(job);
        }
        jobs.push(job);
        drop(jobs);
        // The waiter inspects `ready` and the parked list under this same lock,
        // so a push here cannot be missed by a concurrent open.
        self.signal.wake.notify_all();
        Parking::Parked
    }

    /// Wait for restore, handing back requests as they pass their deadline so a
    /// stalled restore cannot hold them forever. Once ready, takes everything
    /// still parked.
    fn wait_for_open(&self) -> GateWake<J> {
        let Ok(mut ready) = self.signal.ready.lock() else {
            return GateWake::Broken;
        };
        let Ok(mut jobs) = self.jobs.lock() else {
            return GateWake::Broken;
        };
        loop {
            let expired = take_expired(&mut *jobs);
            if !expired.is_empty() {
                return GateWake::Expired(expired);
            }
            if *ready {
                return GateWake::Ready(std::mem::take(&mut *jobs));
            }
            let next = jobs
                .iter()
                .map(PendingRequest::deadline)
                .min()
                .map(|deadline| deadline.saturating_duration_since(Instant::now()));
            // `park` needs the job lock to add work, so release it before
            // blocking; the readiness lock stays held so no open is missed.
            drop(jobs);
            ready = match next {
                Some(wait) => match self.signal.wake.wait_timeout(ready, wait) {
                    Ok((ready, _)) => ready,
                    Err(_) => return GateWake::Broken,
                },
                None => match self.signal.wake.wait(ready) {
                    Ok(ready) => ready,
                    Err(_) => return GateWake::Broken,
                },
            };
            jobs = match self.jobs.lock() {
                Ok(jobs) => jobs,
                Err(_) => return GateWake::Broken,
            };
        }
    }
}

fn take_expired<J: PendingRequest>(jobs: &mut Vec<J>) -> Vec<J> {
    let mut expired = Vec::new();
    let mut index = 0;
    while index < jobs.len() {
        if jobs[index].deadline() <= Instant::now() {
            expired.push(jobs.swap_remove(index));
        } else {
            index += 1;
        }
    }
    expired
}

/// The pipeline every preview request shares.
fn image_pipeline() -> &'static Pipeline<ImageJob> {
    static PIPELINE: OnceLock<Pipeline<ImageJob>> = OnceLock::new();
    PIPELINE.get_or_init(|| {
        Pipeline::spawn(
            INBOX_DEPTH,
            READ_QUEUE_DEPTH,
            READ_WORKERS,
            RestoreGate::new(),
            PipelineHooks {
                authorized: Arc::new(|job: &ImageJob| {
                    job.app
                        .state::<ImageAccess>()
                        .allowed_path(&job.path)
                        .is_some()
                }),
                refuse: Arc::new(refuse_job),
                serve: Arc::new(serve_image_job),
            },
        )
    })
}

pub(crate) fn mark_restore_ready() {
    image_pipeline().open_restore();
}

fn serve_image(path: &Path) -> Response<Vec<u8>> {
    if !is_image_path(path) {
        return error_response(StatusCode::NOT_FOUND, "path is not an image file");
    }
    // A grant can cover a directory or device whose name looks like an image;
    // only a regular file is read. `std::fs::read` has no timeout, so this is
    // the last cheap rejection before a read that unresponsive media can stall.
    match std::fs::metadata(path) {
        Ok(metadata) if metadata.is_file() => {}
        _ => return error_response(StatusCode::NOT_FOUND, "image file cannot be read"),
    }
    let Ok(bytes) = std::fs::read(path) else {
        return error_response(StatusCode::NOT_FOUND, "image file cannot be read");
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type(path))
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

/// Match the renderer's `resolveStartupPlan`: retired modes restore the
/// session, `blank` stays blank, and unknown values fall back to restoring.
pub fn normalize_startup_action(action: &str) -> &'static str {
    match action {
        "folder" => "folder",
        "openLastFolder" => "openLastFolder",
        "blank" => "blank",
        _ => "restoreAll",
    }
}

/// Native selections remembered outside the renderer's writable files.
///
/// Windows DPAPI encrypts a small grant file under the current user. The
/// renderer can overwrite or delete the file but cannot produce a valid blob,
/// so session/preferences rewrites cannot authorize directories after restart.
#[cfg(windows)]
mod native_store {
    use super::ImageAccess;
    use crate::commands::atomic_write::write_atomic;
    use serde::{Deserialize, Serialize};
    use std::path::{Path, PathBuf};
    use std::sync::{Mutex, OnceLock};
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB,
    };

    static STATE_DIR: OnceLock<PathBuf> = OnceLock::new();
    static STATE_LOCK: Mutex<()> = Mutex::new(());
    const ENTROPY: &[u8] = b"Folira.ImageAccess.v1";

    #[derive(Default, Serialize, Deserialize)]
    struct NativeState {
        #[serde(default)]
        project: Option<String>,
        #[serde(default)]
        default_directory: Option<String>,
        #[serde(default)]
        documents: Vec<String>,
        #[serde(default)]
        image_folder: Option<String>,
        #[serde(default)]
        save_dirs: Vec<String>,
        #[serde(default)]
        save_documents: Vec<String>,
        #[serde(default)]
        files: Vec<String>,
    }

    fn state_path() -> Option<PathBuf> {
        STATE_DIR
            .get()
            .map(|dir| dir.join("image-access-state.bin"))
    }

    fn protect(data: &[u8]) -> Option<Vec<u8>> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: data.len() as u32,
            pbData: data.as_ptr() as *mut u8,
        };
        let entropy = CRYPT_INTEGER_BLOB {
            cbData: ENTROPY.len() as u32,
            pbData: ENTROPY.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        let ok = unsafe {
            CryptProtectData(
                &input,
                std::ptr::null(),
                &entropy,
                std::ptr::null(),
                std::ptr::null(),
                0,
                &mut output,
            )
        };
        if ok == 0 || output.pbData.is_null() {
            return None;
        }
        let bytes =
            unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
        unsafe { LocalFree(output.pbData as *mut std::ffi::c_void) };
        Some(bytes)
    }

    fn unprotect(data: &[u8]) -> Option<Vec<u8>> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: data.len() as u32,
            pbData: data.as_ptr() as *mut u8,
        };
        let entropy = CRYPT_INTEGER_BLOB {
            cbData: ENTROPY.len() as u32,
            pbData: ENTROPY.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                &entropy,
                std::ptr::null(),
                std::ptr::null(),
                0,
                &mut output,
            )
        };
        if ok == 0 || output.pbData.is_null() {
            return None;
        }
        let bytes =
            unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
        unsafe { LocalFree(output.pbData as *mut std::ffi::c_void) };
        Some(bytes)
    }

    fn load() -> NativeState {
        let Some(path) = state_path() else {
            return NativeState::default();
        };
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return NativeState::default();
            }
            Err(error) => {
                eprintln!("[native_store] cannot read {}: {error}", path.display());
                return NativeState::default();
            }
        };
        let Some(plain) = unprotect(&bytes) else {
            eprintln!("[native_store] cannot decrypt {}", path.display());
            return NativeState::default();
        };
        match serde_json::from_slice(&plain) {
            Ok(state) => state,
            Err(error) => {
                eprintln!("[native_store] corrupt {}: {error}", path.display());
                NativeState::default()
            }
        }
    }

    fn save(state: &NativeState) {
        let Some(path) = state_path() else {
            return;
        };
        let Ok(plain) = serde_json::to_vec(state) else {
            return;
        };
        let Some(sealed) = protect(&plain) else {
            eprintln!("[native_store] cannot encrypt the access record");
            return;
        };
        if let Err(error) = write_atomic(&path, &sealed) {
            eprintln!("[native_store] cannot write {}: {error}", path.display());
        }
    }

    /// Serialize the read-modify-write so two native selections cannot lose one
    /// another's update.
    fn update(change: impl FnOnce(&mut NativeState)) {
        let _guard = STATE_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let mut state = load();
        change(&mut state);
        save(&state);
    }

    pub fn init(dir: &Path) {
        let _ = STATE_DIR.set(dir.to_path_buf());
    }

    pub fn remember_project(path: &Path) {
        let next = path.to_string_lossy().into_owned();
        update(|state| state.project = Some(next));
    }

    pub fn remember_default_directory(path: &Path) {
        let next = path.to_string_lossy().into_owned();
        update(|state| state.default_directory = Some(next));
    }

    pub fn remember_document(path: &Path) {
        let Ok(canonical) = std::fs::canonicalize(path) else {
            return;
        };
        if !super::is_markdown_file(&canonical) {
            return;
        }
        let next = canonical.to_string_lossy().into_owned();
        update(|state| {
            if !state.documents.iter().any(|entry| entry == &next) {
                state.documents.insert(0, next);
                state.documents.truncate(64);
            }
        });
    }

    pub(super) fn document_moved(source: &Path, dest: Option<&Path>, transfer: bool) {
        update(|state| {
            let was_saved = state
                .save_documents
                .iter()
                .any(|path| Path::new(path) == source);
            state.documents.retain(|path| Path::new(path) != source);
            state
                .save_documents
                .retain(|path| Path::new(path) != source);
            if let Some(dest) = dest.filter(|_| transfer || was_saved) {
                state.documents.retain(|path| Path::new(path) != dest);
                state
                    .documents
                    .insert(0, dest.to_string_lossy().into_owned());
                state.documents.truncate(64);
            }
        });
    }

    pub fn remember_image_folder(path: &Path) {
        let next = path.to_string_lossy().into_owned();
        update(|state| state.image_folder = Some(next));
    }

    pub fn remember_file(path: &Path) {
        let Ok(canonical) = std::fs::canonicalize(path) else {
            return;
        };
        if !super::is_image_path(&canonical) {
            return;
        }
        let next = canonical.to_string_lossy().into_owned();
        update(|state| {
            if !state.files.iter().any(|entry| entry == &next) {
                state.files.insert(0, next);
                state.files.truncate(64);
            }
        });
    }

    pub fn remember_save_dir(path: &Path) {
        let next = path.to_string_lossy().into_owned();
        update(|state| {
            if !state.save_dirs.iter().any(|entry| entry == &next) {
                state.save_dirs.insert(0, next);
                state.save_dirs.truncate(32);
            }
        });
    }

    pub fn remember_save_document(path: &Path) {
        // A new Save-As target does not exist yet; canonicalize the parent and
        // keep the requested filename instead of dropping the record.
        let Some(parent) = path.parent().and_then(super::canonical_dir) else {
            return;
        };
        let Some(name) = path.file_name() else {
            return;
        };
        let candidate = parent.join(name);
        if !super::is_markdown_file(Path::new(name)) {
            return;
        }
        let next = candidate.to_string_lossy().into_owned();
        update(|state| {
            if !state.save_documents.iter().any(|entry| entry == &next) {
                state.save_documents.insert(0, next);
                state.save_documents.truncate(64);
            }
        });
    }

    pub fn forget_project() {
        update(|state| state.project = None);
    }

    fn read_bounded_bytes(path: &Path, limit: u64) -> Option<Vec<u8>> {
        use std::io::Read;

        let file = std::fs::File::open(path).ok()?;
        let mut bytes = Vec::new();
        file.take(limit.saturating_add(1))
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() as u64 > limit {
            return None;
        }
        Some(bytes)
    }

    fn read_bounded(path: &Path, limit: u64) -> Option<String> {
        String::from_utf8(read_bounded_bytes(path, limit)?).ok()
    }

    fn file_url_to_path(url: &str) -> PathBuf {
        #[cfg(windows)]
        {
            let rest = url.trim_start_matches('/');
            if rest.as_bytes().get(1) == Some(&b':') {
                return PathBuf::from(rest);
            }
            return PathBuf::from(format!("\\\\{}", rest.replace('/', "\\")));
        }
        #[cfg(not(windows))]
        {
            PathBuf::from(url)
        }
    }

    /// Extract real Markdown image destinations. Code blocks, HTML comments and
    /// inline code never produce an Image event; titles do not hide the target.
    fn markdown_image_targets(text: &str, document: &Path) -> Vec<PathBuf> {
        use pulldown_cmark::{Event, Parser, Tag};

        let mut targets = Vec::new();
        for event in Parser::new(text) {
            let Event::Start(Tag::Image { dest_url, .. }) = event else {
                continue;
            };
            let raw = dest_url.as_ref();
            if raw.is_empty()
                || raw.starts_with("data:")
                || raw.starts_with("http://")
                || raw.starts_with("https://")
            {
                continue;
            }
            let Ok(decoded) = percent_encoding::percent_decode_str(raw).decode_utf8() else {
                continue;
            };
            let raw = decoded.as_ref();
            let candidate = if let Some(file_url) = raw.strip_prefix("file://") {
                file_url_to_path(file_url)
            } else if Path::new(raw).is_absolute() {
                PathBuf::from(raw)
            } else {
                document
                    .parent()
                    .unwrap_or_else(|| Path::new("."))
                    .join(raw)
            };
            if let Ok(canonical) = std::fs::canonicalize(candidate) {
                targets.push(canonical);
            }
        }
        targets
    }

    pub fn restore(
        access: &ImageAccess,
        start_up: &str,
        expected_project: Option<&str>,
        expected_image_folder: Option<&str>,
    ) {
        let state = load();
        let project = match start_up {
            "folder" => state.default_directory.as_deref(),
            "restoreAll" | "openLastFolder" | "lastSession" => state.project.as_deref(),
            _ => None,
        };
        let expected = expected_project
            .and_then(|path| super::canonical_dir(Path::new(path)))
            .map(|path| path.to_string_lossy().into_owned());
        let trusted = expected.as_deref().is_some_and(|expected| {
            [project, state.default_directory.as_deref()]
                .into_iter()
                .flatten()
                .any(|candidate| {
                    super::canonical_dir(Path::new(candidate))
                        .is_some_and(|candidate| candidate.to_string_lossy() == expected)
                })
        });
        if trusted {
            if let Some(expected) = expected.as_deref() {
                access.begin_startup_project(expected);
            }
        } else if expected.is_some() {
            eprintln!("[native_store] startup project is not in the native grant");
            if let Ok(mut state) = access.state.write() {
                state.startup_mismatch = true;
            }
        }
        let session_tabs: Vec<std::path::PathBuf> = if start_up == "restoreAll" {
            const MAX_SESSION_JSON: u64 = 1024 * 1024;
            const MAX_TABS: usize = 64;
            let mut seen = std::collections::HashSet::new();
            let session_path = STATE_DIR
                .get()
                .map(|dir| dir.join("session.json"))
                .unwrap_or_default();
            read_bounded(&session_path, MAX_SESSION_JSON)
                .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
                .and_then(|value| value.get("tabs").and_then(|tabs| tabs.as_array()).cloned())
                .unwrap_or_default()
                .iter()
                .take(MAX_TABS)
                .filter_map(|tab| tab.as_str())
                .filter_map(|tab| std::fs::canonicalize(tab).ok())
                .filter(|tab| seen.insert(tab.clone()))
                .collect()
        } else {
            Vec::new()
        };
        let native_documents: std::collections::HashSet<PathBuf> = state
            .documents
            .iter()
            .filter_map(|document| std::fs::canonicalize(document).ok())
            .collect();
        let trusted_project_root = if trusted {
            expected
                .as_deref()
                .and_then(|root| super::canonical_dir(Path::new(root)))
        } else {
            None
        };
        let save_documents: std::collections::HashSet<PathBuf> = state
            .save_documents
            .iter()
            .filter_map(|document| std::fs::canonicalize(document).ok())
            .collect();
        // Sidebar opens under a restored project and Save-As documents under a
        // remembered save directory are trusted entries too, not just native
        // picker files.
        let trusted_tabs: Vec<PathBuf> = session_tabs
            .into_iter()
            .filter(|tab| {
                if !super::is_markdown_file(tab)
                    || !std::fs::metadata(tab).map(|m| m.is_file()).unwrap_or(false)
                {
                    return false;
                }
                native_documents.contains(tab)
                    || save_documents.contains(tab)
                    || trusted_project_root
                        .as_ref()
                        .is_some_and(|root| super::path_is_under(tab, root))
            })
            .collect();
        if start_up == "restoreAll" {
            for tab in &trusted_tabs {
                access.authorize_document(&tab.to_string_lossy());
            }
        }
        // The global image folder is a user setting, not session state; blank
        // startup still needs it for previews and PicGo uploads. Only restore
        // it when the persisted native choice still matches the preference.
        let expected_folder = expected_image_folder
            .map(|folder| folder.split("${filename}").next().unwrap_or(folder))
            .and_then(|folder| super::canonical_dir(Path::new(folder)));
        let folder_matches = state.image_folder.as_deref().is_some_and(|folder| {
            let folder = super::canonical_dir(Path::new(folder));
            folder.is_some() && folder == expected_folder
        });
        if folder_matches {
            if let Some(folder) = state.image_folder.as_deref() {
                access.record_startup_image_folder(Path::new(folder));
            }
        } else if expected_folder.is_some() || state.image_folder.is_some() {
            eprintln!("[native_store] image folder does not match the preference");
            if let Ok(mut state) = access.state.write() {
                state.startup_mismatch = true;
            }
        }
        if start_up == "restoreAll" {
            // Parse each trusted document once, with per-document and total
            // read limits, and collect actual Markdown image destinations.
            const MAX_DOCUMENT_TEXT: u64 = 2 * 1024 * 1024;
            const MAX_TOTAL_TEXT: u64 = 8 * 1024 * 1024;
            let mut targets = std::collections::HashSet::new();
            let mut total = 0u64;
            for tab in &trusted_tabs {
                let remaining = MAX_TOTAL_TEXT.saturating_sub(total);
                if remaining == 0 {
                    break;
                }
                let limit = MAX_DOCUMENT_TEXT.min(remaining);
                let Some(bytes) = read_bounded_bytes(tab, limit) else {
                    continue;
                };
                total = total.saturating_add(bytes.len() as u64);
                let (text, _) = crate::commands::markdown::decode_text(&bytes, None);
                for target in markdown_image_targets(&text, tab) {
                    targets.insert(target);
                }
            }
            for directory in &state.save_dirs {
                let directory_path = Path::new(directory);
                let canonical = super::canonical_dir(directory_path);
                let used_by_tab = canonical.as_ref().is_some_and(|directory| {
                    trusted_tabs
                        .iter()
                        .any(|tab| super::path_is_under(tab, directory))
                });
                let referenced = canonical.as_ref().is_some_and(|directory| {
                    targets
                        .iter()
                        .any(|target| super::path_is_under(target, directory))
                });
                if used_by_tab || referenced {
                    access.record_directory(directory_path);
                }
            }
            for file in &state.files {
                if let Ok(canonical) = std::fs::canonicalize(file) {
                    if targets.contains(&canonical) {
                        let _ = access.allow_file(Path::new(file));
                    }
                }
            }
        }
        if let Ok(mut state) = access.state.write() {
            state.restore_ready = true;
        }
        super::mark_restore_ready();
    }

    #[cfg(test)]
    mod tests {
        use super::markdown_image_targets;

        #[test]
        fn markdown_targets_percent_decode() {
            let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("target")
                .join("markdown-targets-encoded");
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let document = dir.join("doc.md");
            std::fs::write(&document, b"# doc").unwrap();
            let real = dir.join("a b.png");
            std::fs::write(&real, [1u8]).unwrap();
            let targets = markdown_image_targets("![space](a%20b.png)", &document);
            assert!(targets.contains(&std::fs::canonicalize(&real).unwrap()));
            let _ = std::fs::remove_dir_all(dir);
        }

        #[test]
        fn markdown_targets_ignore_code_and_keep_titles() {
            let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("target")
                .join("markdown-targets");
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let document = dir.join("doc.md");
            std::fs::write(&document, b"# doc").unwrap();
            let real = dir.join("real.png");
            let code = dir.join("code.png");
            std::fs::write(&real, [1u8]).unwrap();
            std::fs::write(&code, [1u8]).unwrap();
            let text = "![real](real.png \"caption\")\n\n```\n![code](code.png)\n```\n";
            let targets = markdown_image_targets(text, &document);
            assert!(targets.contains(&std::fs::canonicalize(&real).unwrap()));
            assert!(!targets.contains(&std::fs::canonicalize(&code).unwrap()));
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

#[cfg(windows)]
pub use native_store::{
    forget_project, init, remember_default_directory, remember_document, remember_file,
    remember_image_folder, remember_project, remember_save_dir, remember_save_document, restore,
};

#[cfg(not(windows))]
pub fn init(_dir: &std::path::Path) {}
#[cfg(not(windows))]
pub fn remember_project(_path: &std::path::Path) {}
#[cfg(not(windows))]
pub fn remember_default_directory(_path: &std::path::Path) {}
#[cfg(not(windows))]
pub fn remember_document(_path: &std::path::Path) {}
#[cfg(not(windows))]
pub fn remember_image_folder(_path: &std::path::Path) {}
#[cfg(not(windows))]
pub fn remember_file(_path: &std::path::Path) {}
#[cfg(not(windows))]
pub fn remember_save_dir(_path: &std::path::Path) {}
#[cfg(not(windows))]
pub fn remember_save_document(_path: &std::path::Path) {}
#[cfg(not(windows))]
pub fn forget_project() {}
#[cfg(not(windows))]
pub fn restore(
    access: &ImageAccess,
    _start_up: &str,
    _expected_project: Option<&str>,
    _expected_image_folder: Option<&str>,
) {
    if let Ok(mut state) = access.state.write() {
        state.restore_ready = true;
    }
    mark_restore_ready();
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

    #[cfg(windows)]
    #[test]
    fn display_paths_handle_drive_and_unc_prefixes() {
        assert_eq!(
            ImageAccess::display_path(Path::new(r"\\?\E:\pics\a.png")),
            r"E:\pics\a.png"
        );
        assert_eq!(
            ImageAccess::display_path(Path::new(r"\\?\UNC\server\share\a.png")),
            r"\\server\share\a.png"
        );
    }

    #[test]
    fn startup_actions_keep_blank_distinct() {
        assert_eq!(super::normalize_startup_action("blank"), "blank");
        assert_eq!(super::normalize_startup_action("folder"), "folder");
        assert_eq!(
            super::normalize_startup_action("openLastFolder"),
            "openLastFolder"
        );
        assert_eq!(super::normalize_startup_action("lastSession"), "restoreAll");
        assert_eq!(super::normalize_startup_action("unexpected"), "restoreAll");
    }

    #[test]
    fn releasing_one_pending_directory_keeps_the_other() {
        let first = scratch("pending-release-first");
        let second = scratch("pending-release-second");
        let access = ImageAccess::default();
        access.remember_pending_directory(&first);
        access.remember_pending_directory(&second);
        assert!(access.clear_project_matching(&first));
        assert!(access.activate_pending_project(&second));
        let _ = fs::remove_dir_all(first);
        let _ = fs::remove_dir_all(second);
    }

    #[test]
    fn runtime_image_folder_wins_over_startup_snapshot() {
        let first = scratch("folder-old");
        let second = scratch("folder-new");
        let access = ImageAccess::default();
        let second_image = second.join("a.png");
        let first_image = first.join("a.png");
        fs::write(&second_image, [1u8]).unwrap();
        fs::write(&first_image, [1u8]).unwrap();
        access.remember_runtime_image_folder(&second);
        access.record_startup_image_folder(&first);
        assert!(access.allows(&second_image));
        assert!(!access.allows(&first_image));
        let _ = fs::remove_dir_all(first);
        let _ = fs::remove_dir_all(second);
    }

    #[test]
    fn release_only_matches_the_closing_project() {
        let first = scratch("release-first");
        let second = scratch("release-second");
        let access = ImageAccess::default();
        access.begin_startup_project(&second.to_string_lossy());
        assert!(!access.clear_project_matching(&first));
        assert!(access.clear_project_matching(&second));
        let _ = fs::remove_dir_all(first);
        let _ = fs::remove_dir_all(second);
    }

    #[test]
    fn pending_cli_directory_is_consumed_once() {
        let dir = scratch("pending-cli");
        let access = ImageAccess::default();
        assert!(!access.activate_pending_project(&dir));
        access.remember_pending_directory(&dir);
        assert!(access.activate_pending_project(&dir));
        access.forget_project();
        assert!(!access.activate_pending_project(&dir));
        let _ = fs::remove_dir_all(dir);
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

    #[cfg(windows)]
    #[test]
    fn dpapi_restore_authorizes_native_project() {
        let _guard = super::TEST_STATE_LOCK.lock().unwrap();
        let dir = scratch("registry-restore");
        let image = dir.join("image.png");
        fs::write(&image, [1u8]).unwrap();
        super::init(&dir);
        super::remember_project(&dir);
        let document = dir.join("docs").join("note.md");
        fs::create_dir_all(document.parent().unwrap()).unwrap();
        fs::write(&document, b"# note").unwrap();
        let session = dir.join("session.json");
        fs::write(
            &session,
            serde_json::json!({"version": 1, "tabs": [document.to_string_lossy()]}).to_string(),
        )
        .unwrap();
        super::remember_document(&document);

        let blocked = ImageAccess::default();
        super::restore(&blocked, "blank", None, None);
        assert!(!blocked.allows(&image));
        let access = ImageAccess::default();
        super::restore(
            &access,
            "restoreAll",
            Some(dir.to_string_lossy().as_ref()),
            None,
        );
        assert!(access.restore_ready());
        assert!(access.activate_pending_project(&dir));
        assert!(access.allows(&image));
        let tabs = ImageAccess::default();
        super::restore(
            &tabs,
            "restoreAll",
            Some(dir.to_string_lossy().as_ref()),
            None,
        );
        assert!(tabs.activate_pending_project(&dir));
        assert!(tabs.allows(&image));

        // Startup mode chooses the matching record: `folder` uses the default
        // directory while restore/open-last-folder uses the current project.
        let default_dir = dir.join("default");
        let project_dir = dir.join("project");
        fs::create_dir_all(&default_dir).unwrap();
        fs::create_dir_all(&project_dir).unwrap();
        let default_image = default_dir.join("image.png");
        let project_image = project_dir.join("image.png");
        fs::write(&default_image, [1u8]).unwrap();
        fs::write(&project_image, [1u8]).unwrap();
        super::remember_default_directory(&default_dir);
        super::remember_project(&project_dir);

        let folder = ImageAccess::default();
        super::restore(
            &folder,
            "folder",
            Some(default_dir.to_string_lossy().as_ref()),
            None,
        );
        assert!(folder.activate_pending_project(&default_dir));
        assert!(folder.allows(&default_image));
        assert!(!folder.allows(&project_image));

        let restored = ImageAccess::default();
        super::restore(
            &restored,
            "restoreAll",
            Some(project_dir.to_string_lossy().as_ref()),
            None,
        );
        assert!(restored.activate_pending_project(&project_dir));
        assert!(restored.allows(&project_image));
        assert!(!restored.allows(&default_image));

        // The plan says A while the stored current project is B; A is also the
        // native default, so A may activate after the actual watch, but B must
        // not be authorized just because it is the stored project.
        let mismatched = ImageAccess::default();
        super::restore(
            &mismatched,
            "restoreAll",
            Some(default_dir.to_string_lossy().as_ref()),
            None,
        );
        assert!(!mismatched.allows(&project_image));
        assert!(mismatched.activate_pending_project(&default_dir));
        assert!(mismatched.allows(&default_image));
        assert!(!mismatched.allows(&project_image));

        super::forget_project();
        let after_close = ImageAccess::default();
        super::restore(
            &after_close,
            "restoreAll",
            Some(project_dir.to_string_lossy().as_ref()),
            None,
        );
        assert!(!after_close.activate_pending_project(&project_dir));
        assert!(!after_close.allows(&project_image));
        let still_default = ImageAccess::default();
        super::restore(
            &still_default,
            "folder",
            Some(default_dir.to_string_lossy().as_ref()),
            None,
        );
        assert!(still_default.activate_pending_project(&default_dir));
        assert!(still_default.allows(&default_image));

        let saved_dir = dir.join("saved");
        fs::create_dir_all(&saved_dir).unwrap();
        let saved_image = saved_dir.join("image.png");
        fs::write(&saved_image, [1u8]).unwrap();
        super::remember_save_dir(&saved_dir);
        super::remember_file(&saved_image);
        super::remember_image_folder(&default_dir);
        let blank = ImageAccess::default();
        super::restore(
            &blank,
            "blank",
            None,
            Some(default_dir.to_string_lossy().as_ref()),
        );
        assert!(!blank.allows(&saved_image));
        assert!(blank.allows(&default_image));
        let mismatched_folder = ImageAccess::default();
        super::restore(
            &mismatched_folder,
            "blank",
            None,
            Some(project_dir.to_string_lossy().as_ref()),
        );
        assert!(!mismatched_folder.allows(&default_image));
        assert!(mismatched_folder.startup_mismatch());

        fs::write(dir.join("image-access-state.bin"), b"not a protected state").unwrap();
        let corrupt = ImageAccess::default();
        super::restore(
            &corrupt,
            "folder",
            Some(default_dir.to_string_lossy().as_ref()),
            Some(default_dir.to_string_lossy().as_ref()),
        );
        assert!(!corrupt.activate_pending_project(&default_dir));
        assert!(!corrupt.allows(&default_image));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn save_as_directory_survives_open_file_refresh() {
        let dir = scratch("save-root");
        let save_dir = dir.join("new");
        fs::create_dir_all(&save_dir).unwrap();
        let image = save_dir.join("image.png");
        fs::write(&image, [1u8]).unwrap();
        let document = dir.join("docs").join("note.md");
        fs::create_dir_all(document.parent().unwrap()).unwrap();
        fs::write(&document, b"# note").unwrap();

        let access = ImageAccess::default();
        access.record_directory(&save_dir);
        access.record_open_file(document.to_string_lossy().as_ref());
        access.record_open_files(&[document.to_string_lossy().into_owned()]);
        assert!(access.allows(&image));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn documents_require_native_authorization_before_reading() {
        let dir = scratch("native-doc");
        let document = dir.join("docs").join("note.md");
        fs::create_dir_all(document.parent().unwrap()).unwrap();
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

    /// A request waiting for restore used to occupy one of the four readers.
    /// Four waiting requests must not stop an authorized image from being read.
    #[test]
    fn authorized_request_is_not_starved_by_parked_requests() {
        let mut pipeline = FakePipeline::new();
        pipeline.allowed.push("authorized");
        for name in ["waiting-1", "waiting-2", "waiting-3", "waiting-4"] {
            pipeline.dispatch(FakeJob::live(name));
        }
        assert!(pipeline.read.is_empty());
        assert!(pipeline.refused.is_empty());

        pipeline.dispatch(FakeJob::live("authorized"));
        assert_eq!(pipeline.read, ["authorized"]);

        // Restore opens: the four requests that were parked have no grant, and
        // are refused instead of holding a reader.
        pipeline.gate.open();
        pipeline.settle();
        assert_eq!(pipeline.refused.len(), 4);
        assert!(pipeline
            .refused
            .iter()
            .all(|(_, refusal)| *refusal == Refusal::Unauthorized));
    }

    /// Restore is what grants these paths, so a parked request must be checked
    /// again after it finishes rather than refused on the earlier answer.
    #[test]
    fn restore_rechecks_parked_requests() {
        let mut pipeline = FakePipeline::new();
        pipeline.dispatch(FakeJob::live("restored-image"));
        assert!(pipeline.read.is_empty());

        pipeline.allowed.push("restored-image");
        pipeline.gate.open();
        pipeline.settle();
        assert_eq!(pipeline.read, ["restored-image"]);
        assert!(pipeline.refused.is_empty());
    }

    /// A parked request is timed out from the deadline it arrived with, not
    /// from when it was parked, and the waiter must wake for it instead of
    /// hanging the suite.
    #[test]
    fn parked_request_expires_at_its_arrival_deadline() {
        let mut pipeline = FakePipeline::new();
        let job = FakeJob::after("slow", Duration::from_millis(20));
        let deadline = job.deadline;
        pipeline.dispatch(job);

        // The wait runs on another thread so a regression fails the bounded
        // receive instead of blocking the whole test binary.
        let gate = pipeline.gate.clone();
        let (wake_tx, wake_rx) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = wake_tx.send(gate.wait_for_open());
        });
        let wake = wake_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("the waiter must wake when the arrival deadline passes");
        match wake {
            GateWake::Expired(jobs) => {
                assert_eq!(jobs.len(), 1);
                assert_eq!(jobs[0].name, "slow");
                // Parking did not restart the clock.
                assert_eq!(jobs[0].deadline, deadline);
            }
            GateWake::Ready(_) | GateWake::Broken => {
                panic!("expected the parked request to expire")
            }
        }
        assert!(pipeline.read.is_empty());
    }

    /// The deadline is stamped on arrival, so a request that was already past
    /// it when dispatched is refused instead of being parked or read.
    #[test]
    fn deadline_starts_at_arrival_not_dispatch() {
        let mut pipeline = FakePipeline::new();
        let job = FakeJob::after("late-on-arrival", Duration::from_millis(10));
        std::thread::sleep(Duration::from_millis(20));
        pipeline.dispatch(job);
        assert_eq!(pipeline.refused, [("late-on-arrival", Refusal::TimedOut)]);
        assert!(pipeline.read.is_empty());
    }

    /// An already-expired request is refused without being parked.
    #[test]
    fn expired_request_is_refused_before_parking() {
        let mut pipeline = FakePipeline::new();
        pipeline.dispatch(FakeJob::after("late", Duration::ZERO));
        assert_eq!(pipeline.refused, [("late", Refusal::TimedOut)]);
    }

    /// The acceptance scenario against the process-wide signal: four requests
    /// parked in the shared restore gate must not delay an already-authorized
    /// image, and opening that same signal must settle the parked four by the
    /// authorization that is final at that point.
    #[test]
    fn shared_restore_signal_serves_authorized_image_while_four_are_parked() {
        let _guard = super::TEST_STATE_LOCK.lock().unwrap();
        super::reset_restore_signal();

        let granted_dir = scratch("shared-signal-granted");
        let waiting_dir = scratch("shared-signal-waiting");
        let granted_image = granted_dir.join("granted.png");
        fs::write(&granted_image, [1u8]).unwrap();
        let waiting_images: Vec<PathBuf> = (0..4)
            .map(|index| {
                let path = waiting_dir.join(format!("waiting-{index}.png"));
                fs::write(&path, [2u8]).unwrap();
                path
            })
            .collect();

        let access = Arc::new(ImageAccess::default());
        access.activate_project(&granted_dir.to_string_lossy());
        let stage = AccessPipeline::spawn(access.clone());

        for path in &waiting_images {
            stage.admit(path);
        }
        stage.admit(&granted_image);

        // Restore is still pending: the four parked requests must not keep the
        // already-authorized image out of a reader.
        assert!(!super::restore_signal_ready());
        match stage.served.recv_timeout(Duration::from_secs(5)) {
            Ok(path) => assert_eq!(path, granted_image),
            Err(error) => panic!("authorized image was not served before restore: {error}"),
        }
        assert!(!super::restore_signal_ready());
        assert!(stage.refused.try_recv().is_err());

        // One parked path becomes authorized while restore is still pending.
        // Opening the real shared signal must settle all four: the newly
        // granted one is served, the other three are refused.
        access.allow_file(&waiting_images[2]).unwrap();
        super::mark_restore_ready();
        assert!(super::restore_signal_ready());

        match stage.served.recv_timeout(Duration::from_secs(5)) {
            Ok(path) => assert_eq!(path, waiting_images[2]),
            Err(error) => panic!("restore-granted image was not served: {error}"),
        }
        let mut refused = Vec::new();
        for _ in 0..3 {
            refused.push(
                stage
                    .refused
                    .recv_timeout(Duration::from_secs(5))
                    .expect("the shared signal must settle every parked request"),
            );
        }
        assert!(refused
            .iter()
            .all(|(_, refusal)| *refusal == Refusal::Unauthorized));
        assert!(stage.served.try_recv().is_err());
        let refused_paths: HashSet<PathBuf> = refused.into_iter().map(|(path, _)| path).collect();
        let expected: HashSet<PathBuf> = waiting_images
            .iter()
            .filter(|path| path.as_path() != waiting_images[2].as_path())
            .cloned()
            .collect();
        assert_eq!(refused_paths, expected);
    }

    /// Revocation while a request waits for restore must never fall through to
    /// a read: the restore re-check refuses it, and after restore the revoked
    /// path is still refused instead of being handed to a reader.
    #[test]
    fn revoked_grant_is_refused_while_restore_is_pending() {
        let _guard = super::TEST_STATE_LOCK.lock().unwrap();
        super::reset_restore_signal();

        let dir = scratch("pending-revocation");
        let image = dir.join("image.png");
        fs::write(&image, [1u8]).unwrap();
        let access = Arc::new(ImageAccess::default());
        let stage = AccessPipeline::spawn(access.clone());

        stage.admit(&image);
        // The request must already be parked as unauthorized before the grant
        // happens; otherwise it could legitimately be served while granted.
        stage.wait_until_parked(1);
        // Grant, then revoke, while the request is parked waiting for restore.
        access.activate_project(&dir.to_string_lossy());
        assert!(access.allows(&image));
        access.clear_project();
        assert!(!access.allows(&image));

        super::mark_restore_ready();
        match stage.refused.recv_timeout(Duration::from_secs(5)) {
            Ok((path, refusal)) => {
                assert_eq!(path, image);
                assert_eq!(refusal, Refusal::Unauthorized);
            }
            Err(error) => panic!("the revoked request was not refused: {error}"),
        }
        assert!(stage.served.try_recv().is_err());

        // Once restore is ready the revoked path is still refused and never
        // handed to a reader.
        stage.admit(&image);
        match stage.refused.recv_timeout(Duration::from_secs(5)) {
            Ok((path, refusal)) => {
                assert_eq!(path, image);
                assert_eq!(refusal, Refusal::Unauthorized);
            }
            Err(error) => panic!("the revoked request was not refused after restore: {error}"),
        }
        assert!(stage.served.try_recv().is_err());
    }

    /// A grant revoked after dispatch must be refused at the reader, which is
    /// the last check before `fs::read`, so a stale authorization cannot serve.
    #[test]
    fn reader_refuses_a_revoked_grant() {
        let dir = scratch("reader-revoked");
        let image = dir.join("image.png");
        fs::write(&image, [1u8]).unwrap();
        let access = ImageAccess::default();
        access.activate_project(&dir.to_string_lossy());
        assert!(super::reader_allowed_path(&access, &image).is_ok());
        access.clear_project();
        assert_eq!(
            super::reader_allowed_path(&access, &image),
            Err(Refusal::Unauthorized)
        );
    }

    /// A preview pipeline wired to the process-wide restore signal and to a
    /// real `ImageAccess`, with the reader sink replaced by a channel so the
    /// test can observe where each request goes.
    struct AccessPipeline {
        access: Arc<ImageAccess>,
        pipeline: Pipeline<AccessJob>,
        served: mpsc::Receiver<PathBuf>,
        refused: mpsc::Receiver<(PathBuf, Refusal)>,
    }

    impl AccessPipeline {
        fn spawn(access: Arc<ImageAccess>) -> Self {
            let (served_tx, served) = mpsc::channel::<PathBuf>();
            let (refused_tx, refused) = mpsc::channel::<(PathBuf, Refusal)>();
            let pipeline = Pipeline::spawn(
                8,
                8,
                READ_WORKERS,
                RestoreGate::on_signal(super::restore_signal(), 8),
                PipelineHooks {
                    authorized: Arc::new(|job: &AccessJob| {
                        job.access.allowed_path(&job.path).is_some()
                    }),
                    refuse: {
                        let refused_tx = refused_tx.clone();
                        Arc::new(move |job: AccessJob, refusal: Refusal| {
                            let _ = refused_tx.send((job.path, refusal));
                        })
                    },
                    serve: {
                        let served_tx = served_tx.clone();
                        Arc::new(move |job: AccessJob| {
                            let _ = served_tx.send(job.path);
                        })
                    },
                },
            );
            Self {
                access,
                pipeline,
                served,
                refused,
            }
        }

        fn admit(&self, path: &Path) {
            let job = AccessJob {
                access: self.access.clone(),
                path: path.to_path_buf(),
                deadline: Instant::now() + Duration::from_secs(120),
            };
            assert!(
                self.pipeline.admit(job).is_ok(),
                "the test inbox must accept the request"
            );
        }

        /// Wait until the dispatcher has parked the request. Without this, the
        /// dispatcher could adjudicate a request after a later allowlist change
        /// and turn a revoked path into a served one.
        fn wait_until_parked(&self, expected: usize) {
            let deadline = Instant::now() + Duration::from_secs(5);
            while self.pipeline.gate.pending() < expected {
                assert!(
                    Instant::now() < deadline,
                    "the request was not parked before the allowlist changed"
                );
                std::thread::sleep(Duration::from_millis(2));
            }
        }
    }

    /// A request stand-in that authorizes against a real `ImageAccess`, so the
    /// shared-signal tests exercise the same allowlist code as production.
    struct AccessJob {
        access: Arc<ImageAccess>,
        path: PathBuf,
        deadline: Instant,
    }

    impl PendingRequest for AccessJob {
        fn deadline(&self) -> Instant {
            self.deadline
        }
    }

    /// The bounded reader queue reports a request back instead of blocking the
    /// dispatcher, which is what keeps later authorized requests moving.
    #[test]
    fn full_reader_queue_hands_the_request_back() {
        let (read_queue, receiver) = mpsc::sync_channel::<FakeJob>(1);
        assert!(try_handoff(&read_queue, FakeJob::live("first")).is_ok());
        match try_handoff(&read_queue, FakeJob::live("second")) {
            Err((job, Refusal::Busy)) => assert_eq!(job.name, "second"),
            _ => panic!("a full reader queue must hand the request back"),
        }

        // Draining one request frees the buffer again: saturation is a refusal
        // for the moment, not a permanently stuck queue.
        receiver
            .recv_timeout(Duration::from_secs(5))
            .expect("the buffered request must still be in the queue");
        assert!(try_handoff(&read_queue, FakeJob::live("third")).is_ok());
    }

    /// Admission is non-blocking as well: a full inbox returns the request so
    /// the protocol callback can answer 503 instead of waiting for space.
    #[test]
    fn full_inbox_hands_the_request_back() {
        let (sender, receiver) = mpsc::sync_channel::<FakeJob>(1);
        let pipeline = Pipeline {
            inbox: sender,
            gate: Arc::new(RestoreGate::with_limit(PENDING_LIMIT)),
        };
        assert!(pipeline.admit(FakeJob::live("first")).is_ok());
        match pipeline.admit(FakeJob::live("second")) {
            Err(mpsc::TrySendError::Full(job)) => assert_eq!(job.name, "second"),
            _ => panic!("a full inbox must refuse the request"),
        }
        drop(receiver);
    }

    /// Parked requests are capped too: past the limit the next one is refused
    /// instead of growing the pending list.
    #[test]
    fn parked_requests_are_capped() {
        let mut pipeline = FakePipeline::capped(2);
        pipeline.dispatch(FakeJob::live("waiting-1"));
        pipeline.dispatch(FakeJob::live("waiting-2"));
        pipeline.dispatch(FakeJob::live("overflow"));
        assert_eq!(pipeline.refused, [("overflow", Refusal::Busy)]);
        assert!(pipeline.read.is_empty());
    }

    /// The real pipeline runs its own threads and channels here: with four
    /// requests parked for restore, an authorized request still reaches a
    /// reader, and the parked ones are refused once restore opens.
    #[test]
    fn real_pipeline_serves_authorized_request_while_four_are_parked() {
        let (served_tx, served_rx) = mpsc::channel::<&'static str>();
        let (refused_tx, refused_rx) = mpsc::channel::<(&'static str, Refusal)>();
        let pipeline = Pipeline::spawn(
            8,
            4,
            READ_WORKERS,
            RestoreGate::with_limit(8),
            PipelineHooks {
                authorized: Arc::new(|job: &FakeJob| job.name == "authorized"),
                refuse: {
                    let refused_tx = refused_tx.clone();
                    Arc::new(move |job: FakeJob, refusal: Refusal| {
                        let _ = refused_tx.send((job.name, refusal));
                    })
                },
                serve: {
                    let served_tx = served_tx.clone();
                    Arc::new(move |job: FakeJob| {
                        let _ = served_tx.send(job.name);
                    })
                },
            },
        );

        for name in ["waiting-1", "waiting-2", "waiting-3", "waiting-4"] {
            assert!(pipeline.admit(FakeJob::live(name)).is_ok());
        }
        assert!(pipeline.admit(FakeJob::live("authorized")).is_ok());

        // Four parked requests must not delay the authorized one: a reader
        // serves it while restore is still closed.
        match served_rx.recv_timeout(Duration::from_secs(10)) {
            Ok(name) => assert_eq!(name, "authorized"),
            Err(error) => panic!("authorized request was not served: {error}"),
        }
        assert!(served_rx.try_recv().is_err());
        assert!(refused_rx.try_recv().is_err());

        pipeline.open_restore();
        let mut refused = Vec::new();
        for _ in 0..4 {
            refused.push(
                refused_rx
                    .recv_timeout(Duration::from_secs(10))
                    .expect("the waiter must settle every parked request"),
            );
        }
        assert!(refused
            .iter()
            .all(|(_, refusal)| *refusal == Refusal::Unauthorized));
    }

    /// A request stand-in: the routing code only needs an identity and a
    /// deadline to decide where it goes.
    struct FakeJob {
        name: &'static str,
        deadline: Instant,
    }

    impl FakeJob {
        fn live(name: &'static str) -> Self {
            Self::after(name, Duration::from_secs(120))
        }

        fn after(name: &'static str, wait: Duration) -> Self {
            Self {
                name,
                deadline: Instant::now() + wait,
            }
        }
    }

    impl PendingRequest for FakeJob {
        fn deadline(&self) -> Instant {
            self.deadline
        }
    }

    /// Stands in for the dispatcher, the reader sink and the restore waiter so
    /// the routing code runs without a Tauri app or URI responder.
    struct FakePipeline {
        allowed: Vec<&'static str>,
        read: Vec<&'static str>,
        refused: Vec<(&'static str, Refusal)>,
        gate: Arc<RestoreGate<FakeJob>>,
    }

    impl FakePipeline {
        fn new() -> Self {
            Self::capped(PENDING_LIMIT)
        }

        fn capped(pending_limit: usize) -> Self {
            Self {
                allowed: Vec::new(),
                read: Vec::new(),
                refused: Vec::new(),
                gate: Arc::new(RestoreGate::with_limit(pending_limit)),
            }
        }

        fn dispatch(&mut self, job: FakeJob) {
            let FakePipeline {
                allowed,
                read,
                refused,
                gate,
            } = self;
            let mut authorized = |job: &FakeJob| allowed.contains(&job.name);
            let mut expired = |job: &FakeJob| job.expired();
            let mut handoff = |job: FakeJob| -> Result<(), (FakeJob, Refusal)> {
                read.push(job.name);
                Ok(())
            };
            let mut refuse = |job: FakeJob, refusal: Refusal| refused.push((job.name, refusal));
            route_request(
                job,
                &mut authorized,
                &mut expired,
                &**gate,
                &mut handoff,
                &mut refuse,
            );
        }

        fn settle(&mut self) {
            loop {
                let wake = self.gate.wait_for_open();
                match wake {
                    GateWake::Expired(jobs) => {
                        for job in jobs {
                            self.refused.push((job.name, Refusal::TimedOut));
                        }
                    }
                    GateWake::Ready(jobs) => {
                        for job in jobs {
                            self.settle_one(job);
                        }
                        return;
                    }
                    GateWake::Broken => panic!("restore gate is unusable"),
                }
            }
        }

        fn settle_one(&mut self, job: FakeJob) {
            let FakePipeline {
                allowed,
                read,
                refused,
                gate: _,
            } = self;
            let mut authorized = |job: &FakeJob| allowed.contains(&job.name);
            let mut handoff = |job: FakeJob| -> Result<(), (FakeJob, Refusal)> {
                read.push(job.name);
                Ok(())
            };
            let mut refuse = |job: FakeJob, refusal: Refusal| refused.push((job.name, refusal));
            settle_after_restore(job, &mut authorized, &mut handoff, &mut refuse);
        }
    }
}
