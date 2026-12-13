// PicGo-Core transport — run the npm `picgo` CLI for one upload.
//
// The HTTP transport in `picgo.rs` needs the PicGo desktop app running. The
// same project also publishes PicGo-Core, a CLI an editor user can configure
// without the GUI: each upload is one short-lived child process
//
//     picgo upload <absolute image path> --format json
//
// 3.x is the floor. It is the first release whose `upload` command can emit a
// machine-readable JSON array (older versions print loosely structured lines),
// and its Node.js requirement (20.19+) is what the ESM loader this CLI relies
// on needs. A 3.x `--version` plus an `upload --help` that names `--format`
// identify the executable before it is ever asked to upload anything.
//
// The process is started without a shell. Windows `.cmd`/`.bat` shims cannot
// be executed directly, so they go through `cmd.exe /d /s /c` with every
// argument quoted for cmd's parser; `.exe` files and Unix scripts are started
// directly. Probes and uploads are time-boxed, and a timeout kills the whole
// process tree (via the absolute `%SystemRoot%\System32\taskkill.exe` on
// Windows, or `libc::kill` on the CLI's own process group on Unix) so no node
// process is left behind.
//
// Nothing here executes a renderer-chosen path: the only Core file that can be
// probed is the one returned by `pick_picgo_core_path`, and an upload additionally
// has to match the path and content hash captured by a ready probe. On Windows
// the probe holds the launcher open read-only (no write/delete sharing) only
// while it verifies, then releases it, so installs and upgrades are never
// blocked for the whole app lifetime; each upload reacquires that lock and
// re-fingerprints before spawning, keeping the lock until the process exits.
// (`picgo_core_session_status` re-reads the fingerprint without executing, so a
// stale ready record is reported as not-ready.)
// Standard npm layouts include the package manifest, CLI and main bundle.
// Transitive dependencies and user plugins remain managed by PicGo.
//
// Renderer-facing failure codes from this module: coreNotConfigured,
// coreNotReady, coreNotExecutable, coreSpawnFailed, coreTimeout, coreExit,
// coreNoUrl, coreConfig, coreNetwork, coreUploadFailed, authRequired. Shared
// source failures keep the codes from `picgo_shared.rs` (unsupportedSource,
// writeFailed, invalidUrl, …).

use super::picgo_shared::{
    authorized_upload_source, excerpt, test_png_request, validate_url, PicgoUploadError,
    PicgoUploadRequest,
};
use serde::Serialize;
use serde_json::Value;
use std::ffi::OsStr;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri_plugin_dialog::DialogExt;

/// `--version`/`upload --help` must answer quickly; they are the settings
/// panel's "is this thing usable" check.
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// An upload leaves the machine, so this is the image host's timer, not the
/// local process startup's.
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(60);

/// JSON output is a 3.0.0 feature.
const MINIMUM_VERSION: (u64, u64, u64) = (3, 0, 0);

/// Enough for a JSON/error transcript; a plugin that prints more than this is
/// talking to nobody, and the cap keeps a runaway process from filling memory.
const OUTPUT_CAP: usize = 1024 * 1024;

const POLL_INTERVAL: Duration = Duration::from_millis(15);

/// How long the pipes are drained after the child has exited.
///
/// A plugin or grandchild can inherit the child's stdout/stderr and keep the
/// pipe open after the CLI itself exits; waiting for EOF there would stall an
/// upload that already finished. Output read so far is kept when this expires.
const DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

/// Without this a GUI build flashes a console window for every probe/upload
/// (and for the `taskkill` used on timeout).
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// taskkill normally exits in milliseconds; a hung one must not hold the
/// timeout path open — the direct child kill is the fallback.
#[cfg(windows)]
const TASKKILL_TIMEOUT: Duration = Duration::from_secs(5);

/// After killing a hung taskkill, give it this long to be reaped. Waiting
/// unbounded here would turn a hung helper into a hung upload.
#[cfg(windows)]
const TASKKILL_REAP_TIMEOUT: Duration = Duration::from_secs(1);

/// Result of the settings-panel probe.
///
/// `version` is set whenever the executable reported a parseable version; it
/// is present for `unsupportedVersion` so the panel can say "3.2.0 is too
/// old". `detail` is only set for a non-ready status.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PicgoCoreProbeStatus {
    Ready,
    PathInvalid,
    RuntimeMissing,
    UnsupportedVersion,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PicgoCoreProbe {
    pub status: PicgoCoreProbeStatus,
    // Omitted rather than `null`: the bridge types both as optional strings.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    // CLI output is local only. It can include tokens, paths and plugin logs.
    #[serde(skip)]
    pub detail: Option<String>,
}

/// The process-local picker/probe state of one Core path.
///
/// The settings panel is rebuilt (settings window, reload) while the Rust
/// process keeps its picker selection and probe result; this lets the panel
/// recover that state without executing the CLI again. `version` is present
/// only when `ready`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PicgoCoreSessionStatus {
    pub selected: bool,
    pub ready: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

/// How the Core program can be launched on this platform.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CoreKind {
    /// A native executable (Windows `.exe`, Unix node script with a shebang).
    Executable,
    /// An npm-generated Windows shim that cmd.exe has to interpret. Never
    /// constructed on Unix, where npm installs a shebang script instead.
    #[allow(dead_code)]
    BatchScript,
}

/// Why a Core process could not even be started.
#[derive(Debug)]
enum CoreLaunchError {
    /// The program or its interpreter does not exist (spawn ENOENT).
    Missing(String),
    /// The file exists but this process may not execute it (EACCES/EPERM), or
    /// it is not a Core launcher this module can run safely.
    NotExecutable(String),
    /// A path token that cannot be passed through cmd.exe quoting.
    Unsafe(String),
    /// Any other spawn failure.
    Failed(String),
}

impl CoreLaunchError {
    fn detail(&self) -> String {
        match self {
            Self::Missing(detail)
            | Self::NotExecutable(detail)
            | Self::Unsafe(detail)
            | Self::Failed(detail) => detail.clone(),
        }
    }

    fn into_upload_error(self) -> PicgoUploadError {
        match self {
            Self::Missing(detail) | Self::Failed(detail) => {
                PicgoUploadError::new("coreSpawnFailed", detail)
            }
            Self::NotExecutable(detail) | Self::Unsafe(detail) => {
                PicgoUploadError::new("coreNotExecutable", detail)
            }
        }
    }
}

/// One finished (or timed out) child process.
#[derive(Debug)]
struct CoreRun {
    timed_out: bool,
    success: bool,
    code: Option<i32>,
    stdout: String,
    stderr: String,
    /// Set when a timeout could not kill the whole process tree.
    kill_warning: Option<String>,
    /// A pipe was still open [`DRAIN_TIMEOUT`] after the child exited, so the
    /// captured output may be incomplete.
    output_stalled: bool,
}

impl CoreRun {
    fn code_text(&self) -> String {
        self.code
            .map(|code| code.to_string())
            .unwrap_or_else(|| "a signal".to_string())
    }

    fn transcript(&self) -> String {
        let mut text = format!("{}\n{}", self.stdout, self.stderr);
        if self.timed_out {
            text.push_str("\n(timed out)");
        }
        if let Some(warning) = &self.kill_warning {
            text.push_str(&format!("\n(process tree kill failed: {warning})"));
        }
        if self.output_stalled {
            text.push_str("\n(output pipe stayed open after the child exited)");
        }
        text
    }
}

/// The one PicGo-Core path the native picker selected.
///
/// `picgo_core_probe` executes its argument (`--version`, `upload --help`), so
/// it must only ever run a file the user chose in the OS file dialog. The
/// renderer cannot supply an arbitrary executable: it gets this path back from
/// `pick_picgo_core_path` and can only probe that exact file.
#[derive(Default)]
struct SelectedCores {
    path: Mutex<Option<PathBuf>>,
}

impl SelectedCores {
    #[cfg(test)]
    fn select(&self, path: &Path) -> Option<PathBuf> {
        let canonical = std::fs::canonicalize(path).ok()?;
        if let Ok(mut slot) = self.path.lock() {
            *slot = Some(canonical.clone());
        }
        Some(canonical)
    }

    fn selected(&self) -> Option<PathBuf> {
        self.path.lock().ok().and_then(|slot| slot.clone())
    }

    /// Whether this canonical path is the picked one (no filesystem access).
    fn is_selected(&self, path: &Path) -> bool {
        self.selected().as_deref() == Some(path)
    }

    /// Canonicalize `raw` and accept it only if it is the picked file.
    fn matches(&self, raw: &str) -> Option<PathBuf> {
        let canonical = std::fs::canonicalize(raw.trim()).ok()?;
        self.is_selected(&canonical).then_some(canonical)
    }
}

fn selected_cores() -> &'static SelectedCores {
    static SELECTED: OnceLock<SelectedCores> = OnceLock::new();
    SELECTED.get_or_init(SelectedCores::default)
}

/// Record the path returned by the native picker and drop any earlier ready
/// state: a different file (or the same file re-picked) must be probed again.
#[cfg(test)]
fn accept_picked_path(
    selected: &SelectedCores,
    ready: &ReadyCores,
    path: &Path,
) -> Option<PathBuf> {
    let canonical = selected.select(path)?;
    ready.clear();
    Some(canonical)
}

/// A read-only handle on the verified launcher.
///
/// On Windows the handle is opened with `FILE_SHARE_READ` only, so no other
/// process can open the launcher for writing or rename/delete it while the
/// handle lives. That is what makes "the file that was verified" and "the file
/// that will be executed" the same file: replacing the launcher behind the same
/// path is impossible until the ready record (and every in-flight upload that
/// cloned this `Arc`) is dropped.
///
/// Unix has no std share-mode equivalent; there the before/after fingerprint
/// checks are the detection, which leaves the documented residual race.
struct LauncherLock {
    #[cfg(windows)]
    handle: std::os::windows::io::RawHandle,
}

#[cfg(windows)]
impl Drop for LauncherLock {
    fn drop(&mut self) {
        // Closing the last handle is what releases the sharing restriction.
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.handle);
        }
    }
}

// The handle is never used after creation except to be closed; sharing it
// across the registry and upload threads is safe.
#[cfg(windows)]
unsafe impl Send for LauncherLock {}
#[cfg(windows)]
unsafe impl Sync for LauncherLock {}

impl std::fmt::Debug for LauncherLock {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("LauncherLock")
    }
}

/// Open the launcher read-only with no write or delete sharing.
#[cfg(windows)]
fn lock_launcher(path: &Path) -> Result<LauncherLock, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{GENERIC_READ, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_READ, OPEN_EXISTING,
    };

    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    wide.push(0);
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            GENERIC_READ,
            FILE_SHARE_READ,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(format!(
            "cannot lock the PicGo-Core launcher: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(LauncherLock { handle })
}

#[cfg(not(windows))]
struct LauncherLock;

#[cfg(not(windows))]
fn lock_launcher(_path: &Path) -> Result<LauncherLock, String> {
    Ok(LauncherLock)
}

/// The path whose probe last came back `ready`, plus the content fingerprint
/// captured during that probe. No OS handle is stored: the probe releases its
/// lock on return, so reinstalling/upgrading/removing the CLI is not blocked
/// for the life of the process. An upload reacquires the share-read lock and
/// re-checks the fingerprint before spawning.
struct ReadyCore {
    path: PathBuf,
    fingerprint: [u8; 32],
    revoked: Arc<AtomicBool>,
    /// Version reported by the probe; surfaced by `picgo_core_session_status`
    /// only after that command re-verifies the fingerprint (no execution).
    version: String,
}

/// The verified Core file, remembered for the next upload.
#[derive(Default)]
struct ReadyCores {
    state: Mutex<ProbeState>,
}

#[derive(Default)]
struct ProbeState {
    generation: u64,
    record: Option<ReadyCore>,
}

/// A probe may outlive the preferences panel that started it. A later pick or
/// probe supersedes both its success and its failure, even for the same file.
#[derive(Clone, Copy)]
struct ProbeTicket<'a> {
    owner: &'a ReadyCores,
    generation: u64,
}

impl ProbeTicket<'_> {
    fn publish(self, record: Option<ReadyCore>) -> bool {
        let Ok(mut state) = self.owner.state.lock() else {
            return false;
        };
        if state.generation != self.generation {
            return false;
        }
        state.record = record;
        true
    }
}

/// A ready record matched against the renderer's path.
///
/// Carries no lock: `upload_with_snapshot` acquires the lock, re-fingerprints
/// under it, and holds it until the child process has finished.
#[derive(Debug)]
struct ReadySnapshot {
    path: PathBuf,
    fingerprint: [u8; 32],
    revoked: Arc<AtomicBool>,
}

impl ReadyCores {
    fn begin_probe(&self) -> ProbeTicket<'_> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.generation = state.generation.wrapping_add(1);
        ProbeTicket {
            owner: self,
            generation: state.generation,
        }
    }

    fn clear(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.generation = state.generation.wrapping_add(1);
            state.record = None;
        }
    }

    /// The fingerprint and version recorded by the probe for this canonical
    /// path. Registry lookup only — the caller decides whether to re-read.
    fn record_for(&self, path: &Path) -> Option<([u8; 32], String, Arc<AtomicBool>)> {
        self.state.lock().ok().and_then(|state| {
            state
                .record
                .as_ref()
                .filter(|record| record.path == path)
                .map(|record| {
                    (
                        record.fingerprint,
                        record.version.clone(),
                        record.revoked.clone(),
                    )
                })
        })
    }

    /// Resolve the path the renderer supplied, insisting it is still the exact
    /// file the probe verified.
    fn require(&self, raw: &str) -> Result<ReadySnapshot, PicgoUploadError> {
        let path = raw.trim();
        if path.is_empty() {
            return Err(PicgoUploadError::new(
                "coreNotConfigured",
                "the PicGo-Core path is empty; choose and probe it in the settings first",
            ));
        }
        let canonical = std::fs::canonicalize(path).map_err(|error| {
            PicgoUploadError::new(
                "coreNotConfigured",
                format!("the PicGo-Core path cannot be opened: {error}"),
            )
        })?;
        let Some((ready_path, fingerprint, revoked)) = self.state.lock().ok().and_then(|state| {
            state.record.as_ref().map(|record| {
                (
                    record.path.clone(),
                    record.fingerprint,
                    record.revoked.clone(),
                )
            })
        }) else {
            return Err(PicgoUploadError::new(
                "coreNotConfigured",
                "PicGo-Core has not been verified yet; probe it in the settings first",
            ));
        };
        if ready_path != canonical || revoked.load(Ordering::Acquire) {
            return Err(PicgoUploadError::new(
                "coreNotReady",
                format!(
                    "a different PicGo-Core path was verified; probe {} again",
                    canonical.display()
                ),
            ));
        }
        Ok(ReadySnapshot {
            path: canonical,
            fingerprint,
            revoked,
        })
    }
}

/// Run one upload for a snapshot: acquire the launcher lock, verify the bytes
/// under it, spawn while holding it, and release it after the process ends.
///
/// This is also the upload path's testable core: the probe released its lock, so
/// a launcher replaced after the probe is caught here as `coreNotReady` instead
/// of being executed.
fn upload_with_snapshot(
    snapshot: &ReadySnapshot,
    image_path: &str,
    timeout: Duration,
) -> Result<String, PicgoUploadError> {
    let _lock = lock_launcher(&snapshot.path).map_err(|detail| {
        snapshot.revoked.store(true, Ordering::Release);
        PicgoUploadError::new(
            "coreNotReady",
            format!("cannot lock the PicGo-Core launcher for upload: {detail}"),
        )
    })?;
    let current = content_fingerprint(&snapshot.path).map_err(|error| {
        snapshot.revoked.store(true, Ordering::Release);
        PicgoUploadError::new(
            "coreNotReady",
            format!("cannot re-read the verified PicGo-Core file: {error}"),
        )
    })?;
    if current != snapshot.fingerprint || snapshot.revoked.load(Ordering::Acquire) {
        snapshot.revoked.store(true, Ordering::Release);
        return Err(PicgoUploadError::new(
            "coreNotReady",
            "the PicGo-Core file changed after it was probed; probe it again",
        ));
    }
    run_upload_process(&snapshot.path, image_path, timeout)
}

fn ready_cores() -> &'static ReadyCores {
    static READY: OnceLock<ReadyCores> = OnceLock::new();
    READY.get_or_init(ReadyCores::default)
}

/// Include the standard npm local/global shim targets. Unix symlinks have
/// already been canonicalized to picgo/bin/picgo by the native picker.
fn content_fingerprint(path: &Path) -> std::io::Result<[u8; 32]> {
    use sha2::{Digest, Sha256};
    let mut digest = Sha256::new();
    let mut add = |file: &Path| -> std::io::Result<()> {
        let meta = std::fs::metadata(file)?;
        if !meta.is_file() {
            return Err(std::io::Error::other("expected a regular Core file"));
        }
        let mut input = std::fs::File::open(file)?;
        digest.update(meta.len().to_le_bytes());
        let mut buf = [0; 16384];
        loop {
            let n = input.read(&mut buf)?;
            if n == 0 {
                break;
            }
            digest.update(&buf[..n]);
        }
        Ok(())
    };
    add(path)?;
    if let Some(parent) = path.parent() {
        let name = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_ascii_lowercase();
        let root = if path.ends_with("picgo/bin/picgo") {
            parent.parent().map(Path::to_path_buf)
        } else if matches!(name.as_str(), "picgo.cmd" | "picgo.bat" | "picgo") {
            if parent.ends_with(".bin") {
                parent.parent().map(|dir| dir.join("picgo"))
            } else {
                Some(parent.join("node_modules/picgo"))
            }
        } else {
            None
        };
        if let Some(root) = root {
            if root.try_exists()? {
                add(&root.join("package.json"))?;
                add(&root.join("bin/picgo"))?;
                for bundle in ["dist/index.cjs.js", "dist/index.js"] {
                    let file = root.join(bundle);
                    if file.try_exists()? {
                        add(&file)?;
                    }
                }
            }
        }
    }
    Ok(digest.finalize().into())
}

// Dialog completion alone must never replace the active grant. A live
// panel claims its exact native selection once when starting the probe.
#[derive(Default)]
struct PendingPick {
    generation: u64,
    staged: Option<(String, PathBuf)>,
}

impl PendingPick {
    fn begin(&mut self) -> u64 {
        self.generation = self.generation.wrapping_add(1);
        self.staged = None;
        self.generation
    }

    fn stage(&mut self, generation: u64, canonical: PathBuf) -> Option<CorePick> {
        if self.generation != generation {
            return None;
        }
        let path = launch_path(&canonical).to_str()?.to_owned();
        let mut bytes = [0; 16];
        getrandom::fill(&mut bytes).ok()?;
        let ticket = format!("{:032x}", u128::from_le_bytes(bytes));
        self.staged = Some((ticket.clone(), canonical));
        Some(CorePick { path, ticket })
    }

    fn claim(
        &mut self,
        ticket: &str,
        raw: &str,
        selected: &SelectedCores,
        ready: &ReadyCores,
    ) -> bool {
        if self.staged.as_ref().map(|(id, _)| id.as_str()) != Some(ticket) {
            return false;
        }
        let Some((_, path)) = self.staged.take() else {
            return false;
        };
        if launch_path(&path).to_str() != Some(raw)
            || std::fs::canonicalize(&path).ok().as_ref() != Some(&path)
        {
            return false;
        }
        let Ok(mut active) = selected.path.lock() else {
            return false;
        };
        ready.clear();
        *active = Some(path);
        true
    }
}

#[derive(Serialize)]
pub struct CorePick {
    path: String,
    ticket: String,
}

static PENDING_PICK: Mutex<PendingPick> = Mutex::new(PendingPick {
    generation: 0,
    staged: None,
});

#[tauri::command]
pub async fn pick_picgo_core_path(app: tauri::AppHandle) -> Option<CorePick> {
    let generation = PENDING_PICK.lock().ok()?.begin();
    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    let builder = app.dialog().file();
    #[cfg(windows)]
    let builder = builder.add_filter("PicGo-Core", &["exe", "cmd", "bat"]);
    builder.pick_file(move |chosen| {
        let _ = sender.blocking_send(chosen);
    });
    let chosen = receiver.recv().await.flatten()?;
    let path = chosen.into_path().ok()?;
    let canonical = std::fs::canonicalize(path).ok()?;
    PENDING_PICK.lock().ok()?.stage(generation, canonical)
}

/// Probe a user-selected PicGo-Core path.
///
/// This executes the path (`--version`, then `upload --help`), so it is also
/// what arms the upload gate: only a ready result lets `picgo_core_upload`
/// run this same executable.
#[tauri::command]
pub async fn picgo_core_probe(path: String, ticket: Option<String>) -> PicgoCoreProbe {
    let selected = selected_cores();
    if let Some(ticket) = ticket {
        let claimed = PENDING_PICK
            .lock()
            .is_ok_and(|mut pending| pending.claim(&ticket, &path, selected, ready_cores()));
        if !claimed {
            return PicgoCoreProbe {
                status: PicgoCoreProbeStatus::PathInvalid,
                version: None,
                detail: None,
            };
        }
    }
    // Claim the ticket before scheduling work: an older slow worker must never
    // become the newest probe just because the pool started it later.
    let ready = ready_cores().begin_probe();
    tauri::async_runtime::spawn_blocking(move || run_probe(&path, selected, ready, PROBE_TIMEOUT))
        .await
        .unwrap_or_else(|_| {
            probe_failure(
                ready,
                PicgoCoreProbeStatus::PathInvalid,
                None,
                "the PicGo-Core probe stopped unexpectedly",
            )
        })
}

/// Upload one image through PicGo-Core.
#[tauri::command]
pub async fn picgo_core_upload(
    app: tauri::AppHandle,
    request: PicgoUploadRequest,
    core_path: String,
) -> Result<String, PicgoUploadError> {
    // The gate runs before any temp file is created: an unverified executable
    // must not get as far as being handed an image path. `core` also holds a
    // reference to the Windows read lock for the whole upload.
    let core = ready_cores().require(&core_path)?;
    let source = authorized_upload_source(&app, &request)?;
    // Blocking child-process management is kept off the async worker. The
    // source — and any decoded temp file — lives inside the closure until the
    // child has finished reading it, and `core` stays alive there so the
    // launcher handle is held while the process is spawned and runs.
    tauri::async_runtime::spawn_blocking(move || {
        // The probe released its lock; the upload reacquires it, re-fingerprints
        // the launcher under the lock (temp-source prep may have taken a
        // moment), and holds it until the child process has finished.
        upload_with_snapshot(&core, &source.path, UPLOAD_TIMEOUT)
    })
    .await
    .map_err(|_| {
        PicgoUploadError::new(
            "coreSpawnFailed",
            "the PicGo-Core upload task stopped unexpectedly",
        )
    })?
}

/// Upload the embedded 1x1 PNG through the real Core path, for the settings
/// panel's "test upload" button. Success creates a real object on the host.
#[tauri::command]
pub async fn picgo_core_test_upload(
    app: tauri::AppHandle,
    core_path: String,
) -> Result<String, PicgoUploadError> {
    picgo_core_upload(app, test_png_request(), core_path).await
}

/// Report what the picker and the probe already established for a path.
///
/// Read-only and side-effect free: it canonicalizes the argument, looks up both
/// process-global registries, and re-reads the launcher's fingerprint before
/// claiming `ready` (so a changed launcher is reported stale). The executable
/// is never started. The fingerprint read is filesystem work, so the whole
/// check runs off the command thread; the JS invoke contract is unchanged.
/// The panel uses this to recover its state after a window rebuild.
#[tauri::command]
pub async fn picgo_core_session_status(path: String) -> PicgoCoreSessionStatus {
    tauri::async_runtime::spawn_blocking(move || {
        session_status(&path, selected_cores(), ready_cores())
    })
    .await
    .unwrap_or_else(|_| PicgoCoreSessionStatus {
        selected: false,
        ready: false,
        version: None,
    })
}

fn session_status(
    raw: &str,
    selected: &SelectedCores,
    ready: &ReadyCores,
) -> PicgoCoreSessionStatus {
    let Some(canonical) = std::fs::canonicalize(raw.trim()).ok() else {
        return PicgoCoreSessionStatus {
            selected: false,
            ready: false,
            version: None,
        };
    };
    let selected = selected.is_selected(&canonical);
    // The record can be older than the file (the probe releases its lock so a
    // reinstall can proceed). Re-read the bytes before claiming ready; a
    // changed/unreadable launcher is reported as selected-but-not-ready.
    let Some((fingerprint, version, revoked)) = ready.record_for(&canonical) else {
        return PicgoCoreSessionStatus {
            selected,
            ready: false,
            version: None,
        };
    };
    let current = content_fingerprint(&canonical).ok();
    if current != Some(fingerprint) {
        revoked.store(true, Ordering::Release);
    }
    let fresh = selected && !revoked.load(Ordering::Acquire);
    PicgoCoreSessionStatus {
        selected,
        ready: fresh,
        version: fresh.then_some(version),
    }
}

/// Run one upload and turn its output into the uploaded URL.
fn run_upload_process(
    core: &Path,
    image_path: &str,
    timeout: Duration,
) -> Result<String, PicgoUploadError> {
    let kind =
        core_kind(core).map_err(|detail| PicgoUploadError::new("coreNotExecutable", detail))?;
    // cmd.exe expands `%NAME%` and (with delayed expansion) `!NAME!` in batch
    // arguments; neither can be escaped on the command line. Refuse the image
    // path up front with a source error instead of letting cmd mangle it.
    if kind == CoreKind::BatchScript {
        if let Some(character) = image_path.chars().find(|ch| matches!(ch, '%' | '!')) {
            return Err(PicgoUploadError::new(
                "rejected",
                format!(
                    "the image path contains `{character}`, which cmd.exe would expand; rename the file before uploading: {}",
                    excerpt(image_path)
                ),
            ));
        }
    }
    // The authorized path is canonical (and on Windows therefore an extended
    // `\\?\` path). External programs, especially cmd.exe, do not accept that
    // spelling, so the CLI gets the ordinary display path.
    let image = launch_path(Path::new(image_path));
    let image = image.to_string_lossy();
    let args = ["upload", image.as_ref(), "--format", "json"];
    let run = run_core(core, kind, &args, timeout).map_err(CoreLaunchError::into_upload_error)?;
    classify_upload(run, timeout)
}

/// The ordinary spelling of a path, for handing to another program.
///
/// `std::fs::canonicalize` returns `\\?\E:\…` (and `\\?\UNC\…`) on Windows;
/// cmd.exe and Node.js parse that as a malformed path rather than a
/// long-path-capable one. Only the launcher spelling is rewritten — the
/// canonical path remains the authorized identity.
fn launch_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let text = path.to_string_lossy();
        if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
        path.to_path_buf()
    }
    #[cfg(not(windows))]
    {
        path.to_path_buf()
    }
}

/// Turn the CLI's process result into the uploaded URL or a renderer-facing
/// failure. Kept free of process code so the whole matrix is unit-testable.
fn classify_upload(run: CoreRun, timeout: Duration) -> Result<String, PicgoUploadError> {
    if run.timed_out {
        let mut detail = format!(
            "PicGo-Core did not finish within {} seconds",
            timeout.as_secs()
        );
        if let Some(warning) = &run.kill_warning {
            detail.push_str(&format!(
                "; the process tree could not be killed: {warning}"
            ));
        }
        return Err(PicgoUploadError::new("coreTimeout", detail));
    }

    let stdout = strip_ansi(&run.stdout);
    let stderr = strip_ansi(&run.stderr);

    if !run.success {
        return Err(PicgoUploadError::new(
            "coreExit",
            format!(
                "PicGo-Core exited with {}: {}",
                run.code_text(),
                excerpt(run.transcript().trim())
            ),
        ));
    }

    // A successful upload is a JSON array; the last one printed wins because
    // the CLI may log progress/INFO lines before it.
    if let Some(items) = last_json_array(&stdout) {
        if let Some(url) = items
            .as_array()
            .and_then(|items| items.first())
            .and_then(|item| item.get("imgUrl"))
            .and_then(Value::as_str)
        {
            return validate_url(url);
        }
    }

    let combined = format!("{stdout}\n{stderr}");
    if let Some(message) = picgo_error_message(&combined) {
        return Err(PicgoUploadError::new(
            classify_core_error(&message),
            excerpt(message.trim()),
        ));
    }
    Err(PicgoUploadError::new(
        "coreNoUrl",
        format!(
            "PicGo-Core printed no image URL: {}",
            excerpt(combined.trim())
        ),
    ))
}

/// Classify a `[PicGo ERROR]` line the CLI printed while still exiting 0.
///
/// The CLI swallows provider errors into its logger, so the only signal is the
/// text. The buckets map to renderer messages: a login problem is actionable
/// differently from an unreachable host and from a missing uploader config.
fn classify_core_error(message: &str) -> &'static str {
    let lower = message.to_ascii_lowercase();
    let contains_any = |needles: &[&str]| needles.iter().any(|needle| lower.contains(needle));
    // Sign-in problems only. A bare status code (403/proxy) or a generic
    // permission failure must not be turned into an authentication prompt.
    if contains_any(&[
        "please log in",
        "log in required",
        "login required",
        "unauthorized",
        "authentication",
    ]) {
        return "authRequired";
    }
    if contains_any(&[
        "network",
        "econnrefused",
        "econnreset",
        "etimedout",
        "enotfound",
        "eai_again",
        "getaddrinfo",
        "dns",
        "socket",
        "connection refused",
        "connection reset",
        "timed out",
        "timeout",
        "proxy",
        "unreachable",
        "tls",
        "certificate",
    ]) {
        return "coreNetwork";
    }
    // Configuration problems only. "uploader" and "configured" alone are not
    // enough: "uploader configured but failed" is an ordinary upload failure.
    if contains_any(&[
        "not configured",
        "no uploader",
        "missing plugin",
        "cannot find uploader",
        "no picbed",
        "please run picgo init",
    ]) {
        return "coreConfig";
    }
    "coreUploadFailed"
}

/// Probe an executable and update `ready` with the outcome.
///
/// The status order matters: a path that does not exist/execute is reported
/// before version checks, and the identity check (`upload --help`) runs only
/// once the version says this could be 3.x.
#[cfg(test)]
fn probe_core_with_timeout(
    raw: &str,
    selected: &SelectedCores,
    ready: &ReadyCores,
    timeout: Duration,
) -> PicgoCoreProbe {
    run_probe(raw, selected, ready.begin_probe(), timeout)
}

fn run_probe(
    raw: &str,
    selected: &SelectedCores,
    ready: ProbeTicket<'_>,
    timeout: Duration,
) -> PicgoCoreProbe {
    // The probe executes its argument. Only a file the user picked in the OS
    // dialog may be executed; a renderer-supplied path can never reach here.
    let Some(canonical) = selected.matches(raw) else {
        return probe_failure(
            ready,
            PicgoCoreProbeStatus::PathInvalid,
            None,
            "select the PicGo-Core path via the native picker first",
        );
    };

    if !canonical.is_file() {
        return probe_failure(
            ready,
            PicgoCoreProbeStatus::PathInvalid,
            None,
            format!("not a file: {}", canonical.display()),
        );
    }
    let kind = match core_kind(&canonical) {
        Ok(kind) => kind,
        Err(detail) => {
            return probe_failure(ready, PicgoCoreProbeStatus::PathInvalid, None, detail)
        }
    };

    // Fingerprint the launcher before anything is executed, then pin it. The
    // Windows lock denies write/delete sharing, so no replacement can land
    // while the probe or a later upload uses this path; the before/after
    // fingerprints catch what the lock cannot (Unix, or a race just before the
    // handle existed).
    let fingerprint = match content_fingerprint(&canonical) {
        Ok(fingerprint) => fingerprint,
        Err(error) => {
            return probe_failure(
                ready,
                PicgoCoreProbeStatus::PathInvalid,
                None,
                format!("cannot read the PicGo-Core launcher: {error}"),
            );
        }
    };
    let launcher_lock = match lock_launcher(&canonical) {
        Ok(lock) => Arc::new(lock),
        Err(detail) => {
            return probe_failure(ready, PicgoCoreProbeStatus::PathInvalid, None, detail)
        }
    };
    if let Some(detail) = launcher_changed(&canonical, fingerprint) {
        return probe_failure(ready, PicgoCoreProbeStatus::PathInvalid, None, detail);
    }

    let version_run = match run_core(&canonical, kind, &["--version"], timeout) {
        Ok(run) => run,
        Err(error) => return probe_launch_failure(ready, error),
    };
    // Never trust the bytes the child just ran: verify them again after the
    // execution, while the lock is still held.
    if let Some(detail) = launcher_changed(&canonical, fingerprint) {
        return probe_failure(ready, PicgoCoreProbeStatus::PathInvalid, None, detail);
    }
    if version_run.timed_out {
        return probe_failure(
            ready,
            PicgoCoreProbeStatus::RuntimeMissing,
            None,
            format!(
                "PicGo-Core did not answer --version within {} seconds",
                timeout.as_secs_f32()
            ),
        );
    }
    if !version_run.success {
        let transcript = strip_ansi(&format!("{}\n{}", version_run.stdout, version_run.stderr));
        if version_run.code == Some(9009) || looks_like_missing_runtime(&transcript) {
            return probe_failure(
                ready,
                PicgoCoreProbeStatus::RuntimeMissing,
                None,
                missing_runtime_detail(&transcript),
            );
        }
        return probe_failure(
            ready,
            PicgoCoreProbeStatus::PathInvalid,
            None,
            format!(
                "--version failed (exit {}): {}",
                version_run.code_text(),
                excerpt(transcript.trim())
            ),
        );
    }

    let stdout = strip_ansi(&version_run.stdout);
    let version_source = if stdout.trim().is_empty() {
        strip_ansi(&version_run.stderr)
    } else {
        stdout
    };
    let Some((version, display)) = find_version(&version_source) else {
        return probe_failure(
            ready,
            PicgoCoreProbeStatus::PathInvalid,
            None,
            format!(
                "not PicGo-Core: --version did not report a version: {}",
                excerpt(version_source.trim())
            ),
        );
    };
    if version < MINIMUM_VERSION {
        return probe_failure(
            ready,
            PicgoCoreProbeStatus::UnsupportedVersion,
            Some(display.clone()),
            format!("PicGo-Core {display} is too old; 3.0.0 or newer is required"),
        );
    }

    // Version strings are not enough to identify the program: `node --version`
    // also reports a number that can look modern. Its upload help is the one
    // document only PicGo-Core's CLI prints.
    let help_run = match run_core(&canonical, kind, &["upload", "--help"], timeout) {
        Ok(run) => run,
        Err(error) => return probe_launch_failure(ready, error),
    };
    if let Some(detail) = launcher_changed(&canonical, fingerprint) {
        return probe_failure(
            ready,
            PicgoCoreProbeStatus::PathInvalid,
            Some(display),
            detail,
        );
    }
    if help_run.timed_out {
        return probe_failure(
            ready,
            PicgoCoreProbeStatus::RuntimeMissing,
            Some(display),
            format!(
                "PicGo-Core did not answer upload --help within {} seconds",
                timeout.as_secs_f32()
            ),
        );
    }
    if !help_run.success {
        return probe_failure(
            ready,
            PicgoCoreProbeStatus::PathInvalid,
            Some(display),
            format!("upload --help failed (exit {})", help_run.code_text()),
        );
    }
    let help =
        strip_ansi(&format!("{}\n{}", help_run.stdout, help_run.stderr)).to_ascii_lowercase();
    if !(help.contains("picgo") && help.contains("--format") && help.contains("json")) {
        return probe_failure(
            ready,
            PicgoCoreProbeStatus::PathInvalid,
            Some(display),
            "not PicGo-Core: upload --help has no --format json output",
        );
    }

    // The probe is done verifying: release the share-read lock so the CLI can
    // be upgraded or removed while it sits in the settings; uploads reacquire
    // the lock themselves and hold it only for their process.
    drop(launcher_lock);
    if !ready.publish(Some(ReadyCore {
        path: canonical,
        fingerprint,
        revoked: Arc::default(),
        version: display.clone(),
    })) {
        return PicgoCoreProbe {
            status: PicgoCoreProbeStatus::PathInvalid,
            version: None,
            detail: Some("this PicGo-Core probe was superseded".into()),
        };
    }
    PicgoCoreProbe {
        status: PicgoCoreProbeStatus::Ready,
        version: Some(display),
        detail: None,
    }
}

/// `None` when the launcher still hashes to `expected`; otherwise the
/// `pathInvalid` detail. The message matters: the settings panel shows it.
fn launcher_changed(path: &Path, expected: [u8; 32]) -> Option<String> {
    match content_fingerprint(path) {
        Ok(fingerprint) if fingerprint == expected => None,
        Ok(_) => Some(
            "the PicGo-Core launcher changed while it was being verified; probe it again"
                .to_string(),
        ),
        Err(error) => Some(format!("cannot re-read the PicGo-Core launcher: {error}")),
    }
}

fn probe_failure(
    ready: ProbeTicket<'_>,
    status: PicgoCoreProbeStatus,
    version: Option<String>,
    detail: impl Into<String>,
) -> PicgoCoreProbe {
    // A failed probe invalidates the previously verified path: the settings
    // panel no longer shows a ready state, so uploads must stop being allowed.
    ready.publish(None);
    PicgoCoreProbe {
        status,
        version,
        detail: Some(detail.into()),
    }
}

fn probe_launch_failure(ready: ProbeTicket<'_>, error: CoreLaunchError) -> PicgoCoreProbe {
    let status = match &error {
        CoreLaunchError::Missing(_) => PicgoCoreProbeStatus::RuntimeMissing,
        _ => PicgoCoreProbeStatus::PathInvalid,
    };
    probe_failure(ready, status, None, error.detail())
}

/// Whether this path can be launched, and how.
#[cfg(windows)]
fn core_kind(path: &Path) -> Result<CoreKind, String> {
    let extension = path
        .extension()
        .and_then(OsStr::to_str)
        .map(|extension| extension.to_ascii_lowercase())
        .unwrap_or_default();
    match extension.as_str() {
        "exe" => Ok(CoreKind::Executable),
        "cmd" | "bat" => Ok(CoreKind::BatchScript),
        _ => Err(format!(
            "not a Windows executable or npm shim (.exe/.cmd/.bat): {}",
            path.display()
        )),
    }
}

#[cfg(unix)]
fn core_kind(path: &Path) -> Result<CoreKind, String> {
    use std::os::unix::fs::PermissionsExt;
    let metadata = std::fs::metadata(path)
        .map_err(|error| format!("cannot read the PicGo-Core file: {error}"))?;
    if metadata.permissions().mode() & 0o111 == 0 {
        return Err(format!("not executable: {}", path.display()));
    }
    Ok(CoreKind::Executable)
}

#[cfg(not(any(windows, unix)))]
fn core_kind(_path: &Path) -> Result<CoreKind, String> {
    Ok(CoreKind::Executable)
}

/// The command line for one Core invocation. `Err` means the path contains
/// characters that cannot be passed through this platform's launcher safely.
fn core_command(core: &Path, kind: CoreKind, args: &[&str]) -> Result<Command, CoreLaunchError> {
    let core = launch_path(core);
    #[cfg(windows)]
    {
        match kind {
            CoreKind::Executable => {
                let mut command = Command::new(&core);
                command.args(args);
                Ok(command)
            }
            CoreKind::BatchScript => {
                use std::os::windows::process::CommandExt as _;
                let line = batch_command_line(&core, args)?;
                let mut command = Command::new("cmd.exe");
                // `/d` skips AutoRun, `/s` makes the outer quote pair the only
                // interpretation of the command, `/c` runs it and exits.
                command.arg("/d").arg("/s").arg("/c").raw_arg(line);
                Ok(command)
            }
        }
    }

    #[cfg(not(windows))]
    {
        let _ = kind;
        let mut command = Command::new(&core);
        command.args(args);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt as _;
            // Own process group so a timeout can kill the CLI and anything a
            // plugin started underneath it.
            command.process_group(0);
        }
        Ok(command)
    }
}

/// Build the single raw command line that follows `cmd.exe /d /s /c`.
///
/// Every token is wrapped in double quotes (valid Windows paths cannot contain
/// a quote or a control character). The whole list is then wrapped once more,
/// because with `/s` cmd strips exactly one outer quote pair before parsing:
///
/// ```text
/// cmd.exe /d /s /c ""C:\...\picgo.cmd" "upload" "C:\图片 目录\a.png" ..."
/// ```
#[cfg(windows)]
fn batch_command_line(core: &Path, args: &[&str]) -> Result<String, CoreLaunchError> {
    let program = core.to_str().ok_or_else(|| {
        CoreLaunchError::Unsafe(
            "the PicGo-Core path is not representable on the command line".into(),
        )
    })?;
    let mut tokens = Vec::with_capacity(args.len() + 1);
    tokens.push(quote_cmd_argument(program)?);
    for argument in args {
        tokens.push(quote_cmd_argument(argument)?);
    }
    Ok(format!("\"{}\"", tokens.join(" ")))
}

#[cfg(windows)]
fn quote_cmd_argument(argument: &str) -> Result<String, CoreLaunchError> {
    // `%`/`!` are cmd.exe substitutions that cannot be escaped on a command
    // line; quotes and newlines are impossible in a Windows path and would
    // otherwise terminate the quoting. All of these are refused rather than
    // half-escaped.
    if let Some(character) = argument
        .chars()
        .find(|ch| matches!(ch, '"' | '\r' | '\n' | '%' | '!'))
    {
        return Err(CoreLaunchError::Unsafe(format!(
            "cannot pass a path containing `{character}` through cmd.exe: {}",
            excerpt(argument)
        )));
    }
    Ok(format!("\"{argument}\""))
}

/// Start one Core process, drain its output and enforce the timeout.
fn run_core(
    core: &Path,
    kind: CoreKind,
    args: &[&str],
    timeout: Duration,
) -> Result<CoreRun, CoreLaunchError> {
    let mut command = core_command(core, kind, args)?;
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = command.spawn().map_err(launch_error)?;
    let stdout = child.stdout.take().map(spawn_drain);
    let stderr = child.stderr.take().map(spawn_drain);

    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let mut kill_warning = None;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                let now = Instant::now();
                if now >= deadline {
                    timed_out = true;
                    kill_warning = kill_tree(&mut child);
                    break child.wait().ok();
                }
                std::thread::sleep(POLL_INTERVAL.min(deadline - now));
            }
            Err(_) => {
                timed_out = true;
                kill_warning = kill_tree(&mut child);
                break child.wait().ok();
            }
        }
    };

    // The child is gone, but an inherited pipe may still be open in something
    // it started; never let that hold the command past DRAIN_TIMEOUT. Both
    // pipes share one deadline: an orphan inheriting both must not buy twice
    // the budget.
    let drain_deadline = Instant::now() + DRAIN_TIMEOUT;
    let (stdout, stdout_stalled) = finish_drain(stdout, drain_deadline);
    let (stderr, stderr_stalled) = finish_drain(stderr, drain_deadline);
    Ok(CoreRun {
        timed_out,
        success: status.map(|status| status.success()).unwrap_or(false),
        code: status.and_then(|status| status.code()),
        stdout: decode_output(&stdout),
        stderr: decode_output(&stderr),
        kill_warning,
        output_stalled: stdout_stalled || stderr_stalled,
    })
}

fn launch_error(error: std::io::Error) -> CoreLaunchError {
    match error.kind() {
        std::io::ErrorKind::NotFound => {
            CoreLaunchError::Missing(format!("cannot start PicGo-Core: {error}"))
        }
        std::io::ErrorKind::PermissionDenied => {
            CoreLaunchError::NotExecutable(format!("PicGo-Core is not executable: {error}"))
        }
        _ => CoreLaunchError::Failed(format!("cannot start PicGo-Core: {error}")),
    }
}

/// One child pipe that can be drained without ever blocking its thread.
///
/// A blocking `read` cannot be woken when the child exits but a grandchild
/// inherited the pipe; the thread would stay parked until that orphan closes
/// it. Polling for readable data instead lets the drain thread notice the
/// `stop` flag within one [`POLL_INTERVAL`], exit, and close its handle.
trait DrainPipe: std::io::Read + Send + 'static {
    /// Put the pipe into the mode [`DrainPipe::wait_available`] expects.
    fn prepare(&mut self) -> std::io::Result<()>;
    /// Whether a read would return data now. `Err` means the pipe is gone.
    fn wait_available(&self) -> std::io::Result<bool>;
}

#[cfg(windows)]
impl DrainPipe for std::process::ChildStdout {
    fn prepare(&mut self) -> std::io::Result<()> {
        Ok(())
    }

    fn wait_available(&self) -> std::io::Result<bool> {
        peek_windows_pipe(self)
    }
}

#[cfg(windows)]
impl DrainPipe for std::process::ChildStderr {
    fn prepare(&mut self) -> std::io::Result<()> {
        Ok(())
    }

    fn wait_available(&self) -> std::io::Result<bool> {
        peek_windows_pipe(self)
    }
}

#[cfg(windows)]
fn peek_windows_pipe(pipe: &impl std::os::windows::io::AsRawHandle) -> std::io::Result<bool> {
    let mut available: u32 = 0;
    let ok = unsafe {
        windows_sys::Win32::System::Pipes::PeekNamedPipe(
            pipe.as_raw_handle(),
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            &mut available,
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        // Broken/closed pipe: no writer ends left, so the drain is finished.
        return Err(std::io::Error::last_os_error());
    }
    Ok(available > 0)
}

#[cfg(unix)]
impl DrainPipe for std::process::ChildStdout {
    fn prepare(&mut self) -> std::io::Result<()> {
        use std::os::unix::io::AsRawFd;
        set_nonblocking(self.as_raw_fd())
    }

    fn wait_available(&self) -> std::io::Result<bool> {
        Ok(true)
    }
}

#[cfg(unix)]
impl DrainPipe for std::process::ChildStderr {
    fn prepare(&mut self) -> std::io::Result<()> {
        use std::os::unix::io::AsRawFd;
        set_nonblocking(self.as_raw_fd())
    }

    fn wait_available(&self) -> std::io::Result<bool> {
        Ok(true)
    }
}

/// Fallback for non-desktop targets with no non-blocking pipe support; only the
/// stop check between reads is available there.
#[cfg(not(any(windows, unix)))]
impl DrainPipe for std::process::ChildStdout {
    fn prepare(&mut self) -> std::io::Result<()> {
        Ok(())
    }

    fn wait_available(&self) -> std::io::Result<bool> {
        Ok(true)
    }
}

#[cfg(not(any(windows, unix)))]
impl DrainPipe for std::process::ChildStderr {
    fn prepare(&mut self) -> std::io::Result<()> {
        Ok(())
    }

    fn wait_available(&self) -> std::io::Result<bool> {
        Ok(true)
    }
}

#[cfg(unix)]
fn set_nonblocking(fd: std::os::unix::io::RawFd) -> std::io::Result<()> {
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags < 0 {
            return Err(std::io::Error::last_os_error());
        }
        if libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) < 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(())
}

#[cfg(windows)]
impl DrainPipe for std::fs::File {
    fn prepare(&mut self) -> std::io::Result<()> {
        Ok(())
    }

    fn wait_available(&self) -> std::io::Result<bool> {
        peek_windows_pipe(self)
    }
}

#[cfg(unix)]
impl DrainPipe for std::fs::File {
    fn prepare(&mut self) -> std::io::Result<()> {
        use std::os::unix::io::AsRawFd;
        set_nonblocking(self.as_raw_fd())
    }

    fn wait_available(&self) -> std::io::Result<bool> {
        Ok(true)
    }
}

#[cfg(not(any(windows, unix)))]
impl DrainPipe for std::fs::File {
    fn prepare(&mut self) -> std::io::Result<()> {
        Ok(())
    }

    fn wait_available(&self) -> std::io::Result<bool> {
        Ok(true)
    }
}

/// A child pipe being drained on a background thread.
struct Drain {
    /// Shared so output already read is available even if the drain is stopped.
    data: Arc<Mutex<Vec<u8>>>,
    /// Set by the owner once the child is gone; makes the reader exit promptly.
    stop: Arc<AtomicBool>,
    done: mpsc::Receiver<()>,
    thread: std::thread::JoinHandle<()>,
}

/// Drain a child pipe on its own thread, keeping at most [`OUTPUT_CAP`] bytes.
/// Draining after the cap matters: a full pipe would stall the child into the
/// timeout.
fn spawn_drain<R: DrainPipe>(mut reader: R) -> Drain {
    let data = Arc::new(Mutex::new(Vec::new()));
    let buffer = Arc::clone(&data);
    let stop = Arc::new(AtomicBool::new(false));
    let thread_stop = Arc::clone(&stop);
    let (sender, done) = mpsc::channel();
    let thread = std::thread::spawn(move || {
        let _ = reader.prepare();
        let mut chunk = [0u8; 8192];
        loop {
            match reader.wait_available() {
                Ok(true) => match reader.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(read) => {
                        if let Ok(mut kept) = buffer.lock() {
                            if kept.len() < OUTPUT_CAP {
                                let room = OUTPUT_CAP - kept.len();
                                kept.extend_from_slice(&chunk[..read.min(room)]);
                            }
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        if thread_stop.load(Ordering::Acquire) {
                            break;
                        }
                        std::thread::sleep(POLL_INTERVAL);
                    }
                    Err(_) => break,
                },
                Ok(false) => {
                    if thread_stop.load(Ordering::Acquire) {
                        break;
                    }
                    std::thread::sleep(POLL_INTERVAL);
                }
                Err(_) => break,
            }
        }
        // The receiver may already be gone when the drain timed out; that is
        // not an error, the thread simply finishes (and closes its pipe handle).
        let _ = sender.send(());
    });
    Drain {
        data,
        stop,
        done,
        thread,
    }
}

/// Stop the drain, wait for the thread at most until `deadline`, then return
/// what it collected. Returns whether the reader was still busy at the bound.
///
/// Stopping first is what releases an inherited pipe: the thread exits and drops
/// its handle instead of staying blocked on an orphan's write end.
fn finish_drain(drain: Option<Drain>, deadline: Instant) -> (Vec<u8>, bool) {
    let Some(drain) = drain else {
        return (Vec::new(), false);
    };
    drain.stop.store(true, Ordering::Release);
    let remaining = deadline.saturating_duration_since(Instant::now());
    let stalled = drain.done.recv_timeout(remaining).is_err();
    if !stalled {
        // The reader already signalled completion, so this returns immediately.
        let _ = drain.thread.join();
    }
    let data = drain
        .data
        .lock()
        .map(|kept| kept.clone())
        .unwrap_or_default();
    (data, stalled)
}

/// The absolute taskkill.exe for this Windows install.
///
/// A PATH lookup could resolve to something else on the user's PATH; the
/// system binary is the only one this code may run.
#[cfg(windows)]
fn taskkill_program_from(system_root: Option<&OsStr>) -> Result<PathBuf, String> {
    let root = system_root
        .ok_or_else(|| "SystemRoot is not set; cannot locate taskkill.exe".to_string())?;
    let program = Path::new(root).join("System32").join("taskkill.exe");
    if program.is_file() {
        Ok(program)
    } else {
        Err(format!(
            "taskkill.exe was not found at {}",
            program.display()
        ))
    }
}

#[cfg(windows)]
fn taskkill_program() -> Result<PathBuf, String> {
    taskkill_program_from(std::env::var_os("SystemRoot").as_deref())
}

/// Poll for the child to exit, at most until `timeout` elapses.
///
/// Returns `true` when it was reaped, `false` when the wait bound expired; used
/// after killing a hung helper so cleanup can never hang the caller either.
#[cfg(windows)]
fn reap_bounded(child: &mut Child, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return true,
            Ok(None) => {
                let now = Instant::now();
                if now >= deadline {
                    return false;
                }
                std::thread::sleep(POLL_INTERVAL.min(deadline - now));
            }
            // The process can no longer be observed; treat it as gone.
            Err(_) => return true,
        }
    }
}

/// Run taskkill with a bounded wait; a hung taskkill is reported, not waited on.
#[cfg(windows)]
fn run_taskkill(program: &Path, pid: u32, timeout: Duration) -> Result<(), String> {
    use std::os::windows::process::CommandExt as _;
    let mut taskkill = Command::new(program);
    taskkill
        .args(["/T", "/F", "/PID", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
    let mut child = taskkill
        .spawn()
        .map_err(|error| format!("cannot run taskkill.exe: {error}"))?;
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => return Err(format!("taskkill exited with {status}")),
            Ok(None) => {
                let now = Instant::now();
                if now >= deadline {
                    let _ = child.kill();
                    let reaped = reap_bounded(&mut child, TASKKILL_REAP_TIMEOUT);
                    return Err(if reaped {
                        format!(
                            "taskkill did not finish within {} seconds; used the direct child kill",
                            timeout.as_secs()
                        )
                    } else {
                        format!(
                            "taskkill did not finish within {} seconds and could not be reaped; used the direct child kill",
                            timeout.as_secs()
                        )
                    });
                }
                std::thread::sleep(POLL_INTERVAL.min(deadline - now));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = reap_bounded(&mut child, TASKKILL_REAP_TIMEOUT);
                return Err(format!("cannot wait for taskkill.exe: {error}"));
            }
        }
    }
}

/// Kill the child and everything it started.
///
/// Returns a warning when the tree could not be killed completely; the caller
/// still has `child.kill()` as the direct fallback.
fn kill_tree(child: &mut Child) -> Option<String> {
    let pid = child.id();
    let mut warning = None;
    #[cfg(windows)]
    {
        match taskkill_program() {
            Ok(program) => {
                if let Err(detail) = run_taskkill(&program, pid, TASKKILL_TIMEOUT) {
                    warning = Some(detail);
                }
            }
            Err(error) => warning = Some(error),
        }
    }
    #[cfg(unix)]
    {
        // The CLI is the leader of its own process group (see core_command), so
        // the negative pid reaches node and anything it spawned. libc is used
        // directly: no PATH lookup can redirect a "kill" to another program.
        let pid = pid as i32;
        if pid > 0 {
            let result = unsafe { libc::kill(-pid, libc::SIGKILL) };
            if result != 0 {
                warning = Some(format!(
                    "cannot kill the PicGo-Core process group: {}",
                    std::io::Error::last_os_error()
                ));
            }
        }
    }
    let _ = child.kill();
    warning
}

/// Parse the first `x.y.z` in a version transcript.
fn find_version(text: &str) -> Option<((u64, u64, u64), String)> {
    for token in text.split(|ch: char| !(ch.is_ascii_digit() || ch == '.')) {
        let parts: Vec<&str> = token.split('.').collect();
        if parts.len() != 3 {
            continue;
        }
        if parts
            .iter()
            .any(|part| part.is_empty() || !part.chars().all(|ch| ch.is_ascii_digit()))
        {
            continue;
        }
        let version = (
            parts[0].parse().ok()?,
            parts[1].parse().ok()?,
            parts[2].parse().ok()?,
        );
        let display = format!("{}.{}.{}", version.0, version.1, version.2);
        return Some((version, display));
    }
    None
}

/// The last JSON array in a transcript, ignoring INFO/progress lines around it.
fn last_json_array(mut text: &str) -> Option<Value> {
    let mut last = None;
    while let Some(start) = text.find('[') {
        text = &text[start..];
        // Decode exactly one value. The next line can be another array or a
        // bracketed log level; nested arrays belong to this value.
        let mut stream = serde_json::Deserializer::from_str(text).into_iter::<Value>();
        if let Some(Ok(value @ Value::Array(_))) = stream.next() {
            last = Some(value);
            text = &text[stream.byte_offset()..];
        } else {
            text = &text[1..];
        }
    }
    last
}

/// PicGo's logger writes every level to stdout with a bracketed prefix.
fn picgo_error_message(text: &str) -> Option<String> {
    const MARKER: &str = "[PicGo ERROR]";
    for line in text.lines() {
        let line = line.trim();
        if let Some(index) = line.find(MARKER) {
            let message = line[index + MARKER.len()..].trim_start_matches(':').trim();
            return Some(if message.is_empty() {
                line.to_string()
            } else {
                message.to_string()
            });
        }
    }
    None
}

/// True when a failed probe's output means the Node.js runtime is missing
/// rather than the selected file being wrong.
fn looks_like_missing_runtime(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "not recognized as an internal or external command",
        "'node' is not recognized",
        "node: not found",
        "node: command not found",
        "env: 'node'",
        "cannot find module",
        "exec format error",
        "no such file or directory",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
}

fn missing_runtime_detail(transcript: &str) -> String {
    let transcript = transcript.trim();
    if transcript.is_empty() {
        "the Node.js runtime PicGo-Core needs is not available".to_string()
    } else {
        format!(
            "the Node.js runtime PicGo-Core needs is not available: {}",
            excerpt(transcript)
        )
    }
}

/// Decode child output.
///
/// Node writes UTF-8, but cmd.exe's own error lines ("'node' is not
/// recognized…", "The system cannot find the path…") use the OEM code page, so
/// a hard UTF-8 decode would turn the one diagnostic the user needs into
/// mojibake. Fall back to the same detection the Markdown reader uses.
fn decode_output(bytes: &[u8]) -> String {
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_string();
    }
    let mut detector = chardetng::EncodingDetector::new();
    detector.feed(bytes, true);
    let encoding = detector.guess(None, true);
    let (decoded, _, _) = encoding.decode(bytes);
    decoded.into_owned()
}

/// Remove ANSI colour sequences; PicGo's CLI colours its log prefixes.
fn strip_ansi(text: &str) -> String {
    let mut cleaned = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for next in chars.by_ref() {
                    if ('@'..='~').contains(&next) {
                        break;
                    }
                }
            }
            continue;
        }
        cleaned.push(ch);
    }
    cleaned
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("picgo-core-test-tmp")
            .join(name);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create a Core test scratch directory");
        dir
    }

    /// Write one runnable fixture for this platform: a `.cmd` on Windows, a
    /// `#!/bin/sh` script elsewhere. Both sides receive the same behaviour.
    fn fixture(dir: &Path, name: &str, windows: &str, unix: &str) -> PathBuf {
        let _ = (windows, unix);
        #[cfg(windows)]
        {
            let path = dir.join(format!("{name}.cmd"));
            std::fs::write(&path, windows.replace('\n', "\r\n")).expect("write the batch fixture");
            path
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = dir.join(name);
            std::fs::write(&path, unix).expect("write the shell fixture");
            let mut permissions = std::fs::metadata(&path).unwrap().permissions();
            permissions.set_mode(0o755);
            std::fs::set_permissions(&path, permissions).unwrap();
            path
        }
        #[cfg(not(any(windows, unix)))]
        {
            dir.join(name)
        }
    }

    fn fixture_path(core: &Path) -> String {
        core.to_string_lossy().into_owned()
    }

    /// Simulate the native picker having chosen `core`.
    fn selected_for(core: &Path) -> SelectedCores {
        let selected = SelectedCores::default();
        selected.select(core).expect("fixture can be selected");
        selected
    }

    /// Probe a fixture the way the picker flow would: select it first.
    fn probe_fixture(core: &Path, ready: &ReadyCores) -> PicgoCoreProbe {
        let selected = selected_for(core);
        probe_core_with_timeout(&fixture_path(core), &selected, ready, PROBE_TIMEOUT)
    }

    /// A 3.x CLI: reports its version and shows the upload options.
    fn ready_script(version: &str) -> (String, String) {
        (
            format!(
                "@echo off\nif \"%~1\"==\"--version\" goto version\nif \"%~1\"==\"upload\" if \"%~2\"==\"--help\" goto help\nexit /b 2\n:version\necho {version}\nexit /b 0\n:help\necho Usage: picgo upload [options] [input...]\necho Options:\necho   --format ^<format^>  output format: pretty ^| json\nexit /b 0\n"
            ),
            format!(
                "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  echo {version}\n  exit 0\nfi\nif [ \"$1\" = \"upload\" ] && [ \"$2\" = \"--help\" ]; then\n  echo \"Usage: picgo upload [options] [input...]\"\n  echo \"  --format <format>  output format: pretty | json\"\n  exit 0\nfi\nexit 2\n"
            ),
        )
    }

    /// A CLI whose version is modern but whose upload help is not PicGo's.
    fn node_help_script() -> (String, String) {
        (
            "@echo off\nif \"%~1\"==\"--version\" goto version\nif \"%~1\"==\"upload\" goto help\nexit /b 2\n:version\necho 3.2.0\nexit /b 0\n:help\necho Usage: node [options] [script.js] [arguments]\nexit /b 0\n"
                .to_string(),
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  echo 3.2.0\n  exit 0\nfi\necho \"Usage: node [options] [script.js] [arguments]\"\nexit 0\n"
                .to_string(),
        )
    }

    /// A CLI whose Node.js runtime is missing (cmd.exe reports it, exit 9009).
    fn missing_runtime_script() -> (String, String) {
        (
            "@echo off\necho 'node' is not recognized as an internal or external command 1>&2\nexit /b 9009\n"
                .to_string(),
            "#!/bin/sh\necho 'node: not found' 1>&2\nexit 9009\n".to_string(),
        )
    }

    /// A successful JSON upload that records its own arguments.
    fn upload_success_script() -> (String, String) {
        (
            "@echo off\nchcp 65001 >nul\necho %*> \"%~dp0args.txt\"\necho [PicGo INFO]: Uploading image\necho [PicGo SUCCESS]: \necho [{\"imgUrl\":\"https://cdn.example.com/uploaded.png\",\"fileName\":\"photo.png\"}]\nexit /b 0\n"
                .to_string(),
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$(dirname \"$0\")/args.txt\"\necho '[PicGo INFO]: Uploading image'\necho '[PicGo SUCCESS]: '\necho '[{\"imgUrl\":\"https://cdn.example.com/uploaded.png\",\"fileName\":\"photo.png\"}]'\nexit 0\n"
                .to_string(),
        )
    }

    fn script_with_output(output: &str, code: u8) -> (String, String) {
        (
            format!("@echo off\necho {output}\nexit /b {code}\n"),
            format!("#!/bin/sh\necho '{output}'\nexit {code}\n"),
        )
    }

    /// Sleeps past any reasonable test timeout and only then writes a marker.
    fn slow_script() -> (String, String) {
        (
            "@echo off\nping -n 3 127.0.0.1 >nul\necho late> \"%~dp0late.txt\"\nexit /b 0\n"
                .to_string(),
            "#!/bin/sh\nsleep 2\necho late > \"$(dirname \"$0\")/late.txt\"\nexit 0\n".to_string(),
        )
    }

    /// A script that leaves a marker whenever it is executed.
    fn marker_script() -> (String, String) {
        (
            "@echo off\nchcp 65001 >nul\necho ran> \"%~dp0executed.txt\"\necho 3.2.0\nexit /b 0\n"
                .to_string(),
            "#!/bin/sh\necho ran > \"$(dirname \"$0\")/executed.txt\"\necho 3.2.0\nexit 0\n"
                .to_string(),
        )
    }

    /// A valid 3.x CLI that records one line per execution.
    fn counting_script() -> (String, String) {
        (
            "@echo off\nchcp 65001 >nul\necho ran>> \"%~dp0executions.txt\"\nif \"%~1\"==\"--version\" goto version\necho Usage: picgo upload [options] [input...]\necho   --format ^<format^> output format: pretty ^| json\nexit /b 0\n:version\necho 3.2.0\nexit /b 0\n"
                .to_string(),
            "#!/bin/sh\necho ran >> \"$(dirname \"$0\")/executions.txt\"\nif [ \"$1\" = \"--version\" ]; then\n  echo 3.2.0\n  exit 0\nfi\necho \"Usage: picgo upload [options] [input...]\"\necho \"  --format <format>  output format: pretty | json\"\nexit 0\n"
                .to_string(),
        )
    }

    fn execution_count(dir: &Path) -> usize {
        std::fs::read_to_string(dir.join("executions.txt"))
            .map(|text| text.lines().count())
            .unwrap_or(0)
    }

    /// A pipe whose write end the test keeps open, to model an orphan.
    #[cfg(windows)]
    fn test_pipe() -> (std::fs::File, std::fs::File) {
        use std::os::windows::io::FromRawHandle;
        use windows_sys::Win32::Foundation::HANDLE;
        let mut read: HANDLE = std::ptr::null_mut();
        let mut write: HANDLE = std::ptr::null_mut();
        let ok = unsafe {
            windows_sys::Win32::System::Pipes::CreatePipe(
                &mut read,
                &mut write,
                std::ptr::null(),
                0,
            )
        };
        assert!(ok != 0, "CreatePipe failed");
        unsafe {
            (
                std::fs::File::from_raw_handle(read),
                std::fs::File::from_raw_handle(write),
            )
        }
    }

    #[cfg(unix)]
    fn test_pipe() -> (std::fs::File, std::fs::File) {
        use std::os::unix::io::FromRawFd;
        let mut fds = [0i32; 2];
        let ok = unsafe { libc::pipe(fds.as_mut_ptr()) };
        assert_eq!(ok, 0, "pipe failed");
        unsafe {
            (
                std::fs::File::from_raw_fd(fds[0]),
                std::fs::File::from_raw_fd(fds[1]),
            )
        }
    }

    /// A probe-ready CLI whose upload stays alive long enough to inspect the
    /// launcher lock.
    fn slow_upload_script() -> (String, String) {
        (
            "@echo off\nchcp 65001 >nul\nif \"%~1\"==\"--version\" goto version\nif \"%~1\"==\"upload\" if \"%~2\"==\"--help\" goto help\necho %*> \"%~dp0args.txt\"\nping -n 3 127.0.0.1 >nul\necho [{\"imgUrl\":\"https://cdn.example.com/slow.png\"}]\nexit /b 0\n:version\necho 3.2.0\nexit /b 0\n:help\necho Usage: picgo upload [options] [input...]\necho Options:\necho   --format ^<format^>  output format: pretty ^| json\nexit /b 0\n"
                .to_string(),
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  echo 3.2.0\n  exit 0\nfi\nif [ \"$1\" = \"upload\" ] && [ \"$2\" = \"--help\" ]; then\n  echo \"Usage: picgo upload [options] [input...]\"\n  echo \"  --format <format>  output format: pretty | json\"\n  exit 0\nfi\nprintf '%s\\n' \"$@\" > \"$(dirname \"$0\")/args.txt\"\nsleep 2\necho '[{\"imgUrl\":\"https://cdn.example.com/slow.png\"}]'\nexit 0\n"
                .to_string(),
        )
    }

    /// Prints a valid JSON result, then leaves a grandchild holding stdout open.
    fn orphan_pipe_script() -> (String, String) {
        (
            "@echo off\necho [PicGo SUCCESS]: \necho [{\"imgUrl\":\"https://cdn.example.com/orphan.png\"}]\nstart /b ping -n 5 127.0.0.1\nexit /b 0\n"
                .to_string(),
            "#!/bin/sh\necho '[PicGo SUCCESS]: '\necho '[{\"imgUrl\":\"https://cdn.example.com/orphan.png\"}]'\nsleep 4 &\nexit 0\n"
                .to_string(),
        )
    }

    fn core_run(success: bool, code: Option<i32>, stdout: &str, stderr: &str) -> CoreRun {
        CoreRun {
            timed_out: false,
            success,
            code,
            stdout: stdout.to_string(),
            stderr: stderr.to_string(),
            kill_warning: None,
            output_stalled: false,
        }
    }

    // ---- renderer contract ----------------------------------------------

    #[test]
    fn probe_serializes_as_the_renderer_expects() {
        let probe = PicgoCoreProbe {
            status: PicgoCoreProbeStatus::Ready,
            version: Some("3.2.0".to_string()),
            detail: None,
        };
        assert_eq!(
            serde_json::to_value(&probe).unwrap(),
            serde_json::json!({ "status": "ready", "version": "3.2.0" })
        );
        for (status, expected) in [
            (PicgoCoreProbeStatus::PathInvalid, "pathInvalid"),
            (PicgoCoreProbeStatus::RuntimeMissing, "runtimeMissing"),
            (
                PicgoCoreProbeStatus::UnsupportedVersion,
                "unsupportedVersion",
            ),
        ] {
            let probe = PicgoCoreProbe {
                status,
                version: None,
                detail: Some("why".to_string()),
            };
            assert_eq!(
                serde_json::to_value(&probe).unwrap(),
                serde_json::json!({"status":expected})
            );
        }
    }

    // ---- version parsing -------------------------------------------------

    #[test]
    fn version_parser_accepts_common_picgo_output() {
        for (text, expected) in [
            ("3.2.0\n", "3.2.0"),
            ("v3.0.1", "3.0.1"),
            ("picgo/3.1.0 node/20.19.0", "3.1.0"),
            ("PicGo-Core 3.0.0", "3.0.0"),
        ] {
            let (version, display) = find_version(text).expect(text);
            assert_eq!(
                version,
                (
                    3,
                    expected.split('.').nth(1).unwrap().parse().unwrap(),
                    expected.split('.').nth(2).unwrap().parse().unwrap()
                )
            );
            assert_eq!(display, expected);
        }
    }

    #[test]
    fn version_parser_needs_three_numeric_parts() {
        assert!(find_version("not a version").is_none());
        assert!(find_version("PicGo 3.0").is_none());
        assert!(find_version("").is_none());
    }

    #[test]
    fn version_comparison_uses_the_3_0_0_floor() {
        assert!((3, 0, 0) >= MINIMUM_VERSION);
        assert!((3, 2, 0) >= MINIMUM_VERSION);
        assert!((2, 0, 3) < MINIMUM_VERSION);
    }

    // ---- probe matrix ----------------------------------------------------

    #[test]
    fn blank_path_is_path_invalid() {
        let ready = ReadyCores::default();
        let probe =
            probe_core_with_timeout("   ", &SelectedCores::default(), &ready, PROBE_TIMEOUT);
        assert_eq!(probe.status, PicgoCoreProbeStatus::PathInvalid, "{probe:?}");
        assert!(probe.detail.unwrap().contains("native picker"));
    }

    #[test]
    fn missing_path_is_path_invalid() {
        let dir = scratch("missing-path");
        let ready = ReadyCores::default();
        let probe = probe_core_with_timeout(
            dir.join("missing.cmd").to_string_lossy().as_ref(),
            &SelectedCores::default(),
            &ready,
            PROBE_TIMEOUT,
        );
        assert_eq!(probe.status, PicgoCoreProbeStatus::PathInvalid, "{probe:?}");
    }

    #[test]
    fn a_directory_is_path_invalid() {
        let dir = scratch("directory-path");
        let ready = ReadyCores::default();
        let selected = selected_for(&dir);
        let probe = probe_core_with_timeout(
            dir.to_string_lossy().as_ref(),
            &selected,
            &ready,
            PROBE_TIMEOUT,
        );
        assert_eq!(probe.status, PicgoCoreProbeStatus::PathInvalid, "{probe:?}");
    }

    #[test]
    fn an_unselected_path_is_never_executed() {
        let dir = scratch("unselected-path");
        let scripts = marker_script();
        let core = fixture(&dir, "picgo", &scripts.0, &scripts.1);
        let ready = ReadyCores::default();

        // No picker selection: the probe must refuse before touching the file.
        let probe = probe_core_with_timeout(
            &fixture_path(&core),
            &SelectedCores::default(),
            &ready,
            PROBE_TIMEOUT,
        );
        assert_eq!(probe.status, PicgoCoreProbeStatus::PathInvalid, "{probe:?}");
        assert!(probe.detail.unwrap().contains("native picker"));
        assert!(
            !dir.join("executed.txt").exists(),
            "the probe executed a path the picker never selected"
        );
    }

    #[test]
    fn ready_core_probe_reports_version_and_arms_the_gate() {
        let dir = scratch("probe ready");
        let scripts = ready_script("3.2.0");
        let core = fixture(&dir, "picgo", &scripts.0, &scripts.1);
        let ready = ReadyCores::default();

        let probe = probe_fixture(&core, &ready);
        assert_eq!(probe.status, PicgoCoreProbeStatus::Ready, "{probe:?}");
        assert_eq!(probe.version.as_deref(), Some("3.2.0"));
        assert!(probe.detail.is_none());
        assert!(
            ready.require(&fixture_path(&core)).is_ok(),
            "a ready probe must let this exact path upload"
        );
    }

    #[test]
    fn old_core_is_unsupported_version() {
        let dir = scratch("old-version");
        let scripts = ready_script("2.0.3");
        let core = fixture(&dir, "picgo", &scripts.0, &scripts.1);
        let ready = ReadyCores::default();

        let probe = probe_fixture(&core, &ready);
        assert_eq!(
            probe.status,
            PicgoCoreProbeStatus::UnsupportedVersion,
            "{probe:?}"
        );
        assert_eq!(probe.version.as_deref(), Some("2.0.3"));
        assert!(probe.detail.unwrap().contains("3.0.0"));
        assert!(ready.require(&fixture_path(&core)).is_err());
    }

    #[test]
    fn unparsable_version_is_path_invalid() {
        let dir = scratch("bad-version");
        let scripts = script_with_output("not a version", 0);
        let core = fixture(&dir, "picgo", &scripts.0, &scripts.1);
        let ready = ReadyCores::default();

        let probe = probe_fixture(&core, &ready);
        assert_eq!(probe.status, PicgoCoreProbeStatus::PathInvalid, "{probe:?}");
    }

    #[test]
    fn missing_node_runtime_is_runtime_missing() {
        let dir = scratch("missing-node");
        let scripts = missing_runtime_script();
        let core = fixture(&dir, "picgo", &scripts.0, &scripts.1);
        let ready = ReadyCores::default();

        let probe = probe_fixture(&core, &ready);
        assert_eq!(
            probe.status,
            PicgoCoreProbeStatus::RuntimeMissing,
            "{probe:?}"
        );
        assert!(probe.detail.unwrap().to_ascii_lowercase().contains("node"));
    }

    #[test]
    fn a_modern_version_that_is_not_picgo_is_path_invalid() {
        let dir = scratch("not-picgo");
        let scripts = node_help_script();
        let core = fixture(&dir, "node", &scripts.0, &scripts.1);
        let ready = ReadyCores::default();

        let probe = probe_fixture(&core, &ready);
        assert_eq!(probe.status, PicgoCoreProbeStatus::PathInvalid, "{probe:?}");
        assert_eq!(probe.version.as_deref(), Some("3.2.0"));
    }

    #[test]
    fn a_silent_probe_times_out_as_runtime_missing() {
        let dir = scratch("probe-timeout");
        let scripts = slow_script();
        let core = fixture(&dir, "picgo", &scripts.0, &scripts.1);
        let ready = ReadyCores::default();
        let started = Instant::now();

        let selected = selected_for(&core);
        let probe = probe_core_with_timeout(
            &fixture_path(&core),
            &selected,
            &ready,
            Duration::from_millis(250),
        );
        assert_eq!(
            probe.status,
            PicgoCoreProbeStatus::RuntimeMissing,
            "{probe:?}"
        );
        assert!(started.elapsed() < Duration::from_secs(3));
        std::thread::sleep(Duration::from_millis(2100));
        assert!(
            !dir.join("late.txt").exists(),
            "the probed process was not killed on timeout"
        );
    }

    #[cfg(windows)]
    #[test]
    fn a_non_core_extension_is_path_invalid() {
        let dir = scratch("wrong-extension");
        let path = dir.join("picgo.txt");
        std::fs::write(&path, b"not a shim").unwrap();
        let ready = ReadyCores::default();
        let probe = probe_fixture(&path, &ready);
        assert_eq!(probe.status, PicgoCoreProbeStatus::PathInvalid, "{probe:?}");
        assert!(probe.detail.unwrap().contains("exe"));
    }

    #[cfg(unix)]
    #[test]
    fn a_script_without_the_executable_bit_is_path_invalid() {
        let dir = scratch("not-executable");
        let path = dir.join("picgo");
        std::fs::write(&path, b"#!/bin/sh\nexit 0\n").unwrap();
        let ready = ReadyCores::default();
        let probe = probe_fixture(&path, &ready);
        assert_eq!(probe.status, PicgoCoreProbeStatus::PathInvalid, "{probe:?}");
        assert!(probe.detail.unwrap().contains("executable"));
    }

    #[test]
    fn only_the_latest_claimed_picker_result_can_replace_the_grant() {
        let base = scratch("staged-pick");
        let a = fixture(&base, "first", "", "");
        let b = std::fs::canonicalize(fixture(&base, "second", "", "")).unwrap();
        let selected = selected_for(&a);
        let ready = ReadyCores::default();
        let mut pending = PendingPick::default();
        let old = pending.begin();
        let abandoned = pending.stage(old, b.clone()).unwrap();
        let current = pending.begin();
        assert!(pending.stage(old, b.clone()).is_none());
        let pick = pending.stage(current, b.clone()).unwrap();
        assert!(!pending.claim(&abandoned.ticket, &abandoned.path, &selected, &ready));
        assert!(selected.matches(&fixture_path(&a)).is_some());
        assert!(pending.claim(&pick.ticket, &pick.path, &selected, &ready));
        assert!(selected.is_selected(&b));
        assert!(!pending.claim(&pick.ticket, &pick.path, &selected, &ready));
        let id = pending.begin();
        let mismatch = pending.stage(id, b.clone()).unwrap();
        assert!(!pending.claim(&mismatch.ticket, &fixture_path(&a), &selected, &ready));
        assert!(selected.is_selected(&b));
    }

    // ---- ready-path gate ------------------------------------------------

    #[test]
    fn upload_without_a_probe_is_core_not_configured() {
        let dir = scratch("gate-unprobed");
        let scripts = ready_script("3.2.0");
        let core = fixture(&dir, "picgo", &scripts.0, &scripts.1);
        let ready = ReadyCores::default();

        let error = ready.require(&fixture_path(&core)).unwrap_err();
        assert_eq!(error.code, "coreNotConfigured");
    }

    #[test]
    fn a_second_path_needs_its_own_probe() {
        let dir = scratch("gate-second-path");
        let scripts = ready_script("3.2.0");
        let first = fixture(&dir, "picgo-one", &scripts.0, &scripts.1);
        let second = fixture(&dir, "picgo-two", &scripts.0, &scripts.1);
        let ready = ReadyCores::default();

        let probe = probe_fixture(&first, &ready);
        assert_eq!(probe.status, PicgoCoreProbeStatus::Ready, "{probe:?}");
        let error = ready.require(&fixture_path(&second)).unwrap_err();
        assert_eq!(error.code, "coreNotReady");
        assert!(ready.require(&fixture_path(&first)).is_ok());
    }

    #[test]
    fn late_probe_cannot_restore_or_clear_a_newer_selection() {
        let dir = scratch("probe-generation");
        let first = fixture(&dir, "first", "", "");
        let second = fixture(&dir, "second", "", "");
        let selected = selected_for(&first);
        let ready = ReadyCores::default();
        let stale = ready.begin_probe();
        let record = |path: &Path| ReadyCore {
            path: std::fs::canonicalize(path).unwrap(),
            fingerprint: [123; 32],
            revoked: Arc::default(),
            version: "3.1.0".into(),
        };
        accept_picked_path(&selected, &ready, &second).unwrap();
        assert!(!stale.publish(Some(record(&first))));
        let previous = ready.begin_probe();
        let latest = ready.begin_probe();
        assert!(latest.publish(Some(record(&second))));
        assert!(!previous.publish(None));
        assert!(!stale.publish(Some(record(&first))));
        assert!(ready.require(&fixture_path(&second)).is_ok());
        assert!(ready.require(&fixture_path(&first)).is_err());
    }

    #[test]
    fn a_failed_probe_clears_the_previous_ready_path() {
        let dir = scratch("gate-clear");
        let good = ready_script("3.2.0");
        let bad = ready_script("1.5.7");
        let ready_core = fixture(&dir, "picgo-good", &good.0, &good.1);
        let old_core = fixture(&dir, "picgo-old", &bad.0, &bad.1);
        let ready = ReadyCores::default();

        let probe = probe_fixture(&ready_core, &ready);
        assert_eq!(probe.status, PicgoCoreProbeStatus::Ready, "{probe:?}");
        let probe = probe_fixture(&old_core, &ready);
        assert_eq!(
            probe.status,
            PicgoCoreProbeStatus::UnsupportedVersion,
            "{probe:?}"
        );
        assert_eq!(
            ready.require(&fixture_path(&ready_core)).unwrap_err().code,
            "coreNotConfigured"
        );
    }

    #[test]
    fn an_empty_core_path_is_core_not_configured() {
        let ready = ReadyCores::default();
        assert_eq!(ready.require("  ").unwrap_err().code, "coreNotConfigured");
    }

    #[test]
    fn an_upload_after_launcher_replacement_is_core_not_ready() {
        let dir = scratch("gate-replaced");
        let scripts = ready_script("3.2.0");
        let core = fixture(&dir, "picgo", &scripts.0, &scripts.1);
        let ready = ReadyCores::default();
        let probe = probe_fixture(&core, &ready);
        assert_eq!(probe.status, PicgoCoreProbeStatus::Ready, "{probe:?}");
        let snapshot = ready.require(&fixture_path(&core)).expect("ready snapshot");
        let image = dir.join("image.png");
        std::fs::write(&image, [1u8]).unwrap();

        // The probe released its lock, so a reinstall/upgrade may replace the
        // Launcher without the app blocking it...
        std::fs::write(&core, b"replaced after probing").unwrap();
        // ...but the upload re-fingerprints under a fresh lock and refuses.
        let error =
            upload_with_snapshot(&snapshot, &image.to_string_lossy(), Duration::from_secs(5))
                .unwrap_err();
        assert_eq!(error.code, "coreNotReady");
        assert!(error.detail.contains("changed"));
    }

    #[cfg(windows)]
    #[test]
    fn the_probe_releases_its_launcher_lock() {
        let dir = scratch("probe-lock-release");
        let scripts = ready_script("3.2.0");
        let core = fixture(&dir, "picgo", &scripts.0, &scripts.1);
        let ready = ReadyCores::default();
        let probe = probe_fixture(&core, &ready);
        assert_eq!(probe.status, PicgoCoreProbeStatus::Ready, "{probe:?}");

        // The ready record must not pin the file for the process lifetime:
        // npm upgrade (`write` handle) and uninstall (`delete`) stay possible.
        std::fs::OpenOptions::new()
            .append(true)
            .open(&core)
            .expect("the probe kept the launcher lock after returning");
        std::fs::remove_file(&core).expect("the probe kept the launcher open for delete");
    }

    #[cfg(windows)]
    #[test]
    fn the_upload_holds_the_launcher_lock_until_the_process_finishes() {
        let dir = scratch("upload-lock");
        let scripts = slow_upload_script();
        let core = fixture(&dir, "picgo", &scripts.0, &scripts.1);
        let ready = ReadyCores::default();
        let probe = probe_fixture(&core, &ready);
        assert_eq!(probe.status, PicgoCoreProbeStatus::Ready, "{probe:?}");
        let snapshot = ready.require(&fixture_path(&core)).expect("ready snapshot");
        let image = dir.join("image.png");
        std::fs::write(&image, [1u8]).unwrap();
        let image_path = image.to_string_lossy().into_owned();
        let worker = std::thread::spawn(move || {
            upload_with_snapshot(&snapshot, &image_path, Duration::from_secs(20))
        });

        // The fixture records its arguments first, then sleeps before printing
        // the URL, so its args file means the upload has started.
        let args_file = dir.join("args.txt");
        let started = Instant::now();
        while !args_file.exists() {
            assert!(
                started.elapsed() < Duration::from_secs(5),
                "the upload did not start"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(
            std::fs::OpenOptions::new()
                .append(true)
                .open(&core)
                .is_err(),
            "the launcher was writable while the upload held it"
        );

        let url = worker
            .join()
            .expect("upload thread")
            .expect("the fake upload succeeds");
        assert_eq!(url, "https://cdn.example.com/slow.png");
        std::fs::OpenOptions::new()
            .append(true)
            .open(&core)
            .expect("the upload did not release the launcher lock");
    }

    #[cfg(unix)]
    #[test]
    fn a_launcher_that_changes_during_the_probe_is_rejected() {
        let dir = scratch("probe-self-change");
        let script = "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then\n  printf '#!/bin/sh\\necho changed\\n' > \"$0\"\n  echo 3.2.0\n  exit 0\nfi\necho 'Usage: picgo upload [options] [input...]'\necho '  --format <format>  output format: pretty | json'\nexit 0\n";
        let core = fixture(&dir, "picgo", "", script);
        let ready = ReadyCores::default();

        let probe = probe_fixture(&core, &ready);
        assert_eq!(probe.status, PicgoCoreProbeStatus::PathInvalid, "{probe:?}");
        assert!(probe
            .detail
            .unwrap()
            .contains("changed while it was being verified"));
        assert!(ready.require(&fixture_path(&core)).is_err());
    }

    #[test]
    fn drain_threads_exit_when_the_write_end_stays_open() {
        let (reader, writer) = test_pipe();
        let drain = spawn_drain(reader);
        std::thread::sleep(Duration::from_millis(100));

        let started = Instant::now();
        let (data, stalled) = finish_drain(Some(drain), Instant::now() + DRAIN_TIMEOUT);
        assert!(!stalled, "the drain reader was still busy at the deadline");
        assert!(
            started.elapsed() < Duration::from_millis(500),
            "the drain thread stayed blocked on an open pipe: {:?}",
            started.elapsed()
        );
        assert!(data.is_empty(), "unexpected bytes from an empty pipe");
        drop(writer);
    }

    #[test]
    fn picking_a_new_path_clears_the_previous_ready_state() {
        let dir = scratch("gate-repick");
        let scripts = ready_script("3.2.0");
        let first = fixture(&dir, "picgo-first", &scripts.0, &scripts.1);
        let second = fixture(&dir, "picgo-second", &scripts.0, &scripts.1);
        let ready = ReadyCores::default();
        let probe = probe_fixture(&first, &ready);
        assert_eq!(probe.status, PicgoCoreProbeStatus::Ready, "{probe:?}");

        let selected = SelectedCores::default();
        assert!(accept_picked_path(&selected, &ready, &second).is_some());
        assert_eq!(
            ready.require(&fixture_path(&first)).unwrap_err().code,
            "coreNotConfigured"
        );
    }

    // ---- same-process session status ------------------------------------

    #[test]
    fn session_status_of_an_unselected_path_is_empty() {
        let dir = scratch("session-unselected");
        let scripts = ready_script("3.2.0");
        let core = fixture(&dir, "picgo", &scripts.0, &scripts.1);
        let status = session_status(
            &fixture_path(&core),
            &SelectedCores::default(),
            &ReadyCores::default(),
        );
        assert_eq!(
            status,
            PicgoCoreSessionStatus {
                selected: false,
                ready: false,
                version: None,
            }
        );
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            serde_json::json!({ "selected": false, "ready": false })
        );

        let missing = dir.join("missing.cmd");
        let status = session_status(
            &fixture_path(&missing),
            &SelectedCores::default(),
            &ReadyCores::default(),
        );
        assert!(!status.selected && !status.ready);
    }

    #[test]
    fn session_status_reports_a_selected_but_unprobed_path_without_executing_it() {
        let dir = scratch("session-selected");
        let scripts = counting_script();
        let core = fixture(&dir, "picgo", &scripts.0, &scripts.1);
        let selected = selected_for(&core);

        let status = session_status(&fixture_path(&core), &selected, &ReadyCores::default());
        assert_eq!(
            status,
            PicgoCoreSessionStatus {
                selected: true,
                ready: false,
                version: None,
            }
        );
        assert_eq!(
            execution_count(&dir),
            0,
            "session status executed the CLI instead of only reading the registries"
        );
    }

    #[test]
    fn session_status_reports_the_probed_version_without_re_executing() {
        let dir = scratch("session-ready");
        let scripts = counting_script();
        let core = fixture(&dir, "picgo", &scripts.0, &scripts.1);
        let selected = selected_for(&core);
        let ready = ReadyCores::default();
        let probe = probe_core_with_timeout(&fixture_path(&core), &selected, &ready, PROBE_TIMEOUT);
        assert_eq!(probe.status, PicgoCoreProbeStatus::Ready, "{probe:?}");
        let after_probe = execution_count(&dir);
        assert!(after_probe >= 2, "probe ran {after_probe} processes");

        let status = session_status(&fixture_path(&core), &selected, &ready);
        assert_eq!(
            status,
            PicgoCoreSessionStatus {
                selected: true,
                ready: true,
                version: Some("3.2.0".to_string()),
            }
        );
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            serde_json::json!({ "selected": true, "ready": true, "version": "3.2.0" })
        );
        assert_eq!(
            execution_count(&dir),
            after_probe,
            "session status executed the CLI again"
        );
    }

    #[test]
    fn session_status_goes_stale_when_the_launcher_changes() {
        let dir = scratch("session-stale");
        let scripts = ready_script("3.2.0");
        let core = fixture(&dir, "picgo", &scripts.0, &scripts.1);
        let selected = selected_for(&core);
        let ready = ReadyCores::default();
        let probe = probe_core_with_timeout(&fixture_path(&core), &selected, &ready, PROBE_TIMEOUT);
        assert_eq!(probe.status, PicgoCoreProbeStatus::Ready, "{probe:?}");

        // The probe released its lock, so the launcher can change; the panel
        // must not report a ready state for bytes it no longer has.
        std::fs::write(&core, b"replaced after probing").unwrap();
        let status = session_status(&fixture_path(&core), &selected, &ready);
        assert_eq!(
            status,
            PicgoCoreSessionStatus {
                selected: true,
                ready: false,
                version: None,
            }
        );
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            serde_json::json!({ "selected": true, "ready": false })
        );
    }

    #[test]
    fn npm_replacement_revokes_even_if_shim_is_unchanged() {
        for (i, target) in ["package.json", "bin/picgo", "dist/index.cjs.js"]
            .iter()
            .enumerate()
        {
            let base = scratch(&format!("npm-stale-{i}")).join("node_modules");
            let package = base.join("picgo");
            for folder in [base.join(".bin"), package.join("bin"), package.join("dist")] {
                std::fs::create_dir_all(folder).unwrap();
            }
            for name in ["package.json", "bin/picgo", "dist/index.cjs.js"] {
                std::fs::write(package.join(name), "original").unwrap();
            }
            let scripts = ready_script("3.2.0");
            let core = fixture(&base.join(".bin"), "picgo", &scripts.0, &scripts.1);
            let path = fixture_path(&core);
            let selected = selected_for(&core);
            let ready = ReadyCores::default();
            assert_eq!(
                probe_core_with_timeout(&path, &selected, &ready, PROBE_TIMEOUT).status,
                PicgoCoreProbeStatus::Ready
            );
            let snapshot = ready.require(&path).unwrap();
            std::fs::write(package.join(target), "modified").unwrap();
            if i == 0 {
                assert!(!session_status(&path, &selected, &ready).ready);
            }
            assert_eq!(
                upload_with_snapshot(&snapshot, "unused", PROBE_TIMEOUT)
                    .unwrap_err()
                    .code,
                "coreNotReady"
            );
            std::fs::write(package.join(target), "original").unwrap();
            assert!(!session_status(&path, &selected, &ready).ready);
            assert!(ready.require(&path).is_err());
        }
    }

    #[test]
    fn cli_failure_does_not_serialize_stderr() {
        let error = classify_upload(
            core_run(false, Some(1), "", "token=secret /private/path"),
            UPLOAD_TIMEOUT,
        )
        .unwrap_err();
        assert_eq!(
            serde_json::to_value(error).unwrap(),
            serde_json::json!({"code":"coreExit"})
        );
    }

    #[test]
    fn global_npm_and_canonical_bin_include_manifest() {
        let base = scratch("npm-global");
        let package = base.join("node_modules/picgo");
        std::fs::create_dir_all(package.join("bin")).unwrap();
        let shim = base.join("picgo.cmd");
        let entry = package.join("bin/picgo");
        let manifest = package.join("package.json");
        std::fs::write(&shim, "launcher").unwrap();
        std::fs::write(&entry, "entry").unwrap();
        std::fs::write(&manifest, "v1").unwrap();
        let old = [
            content_fingerprint(&shim).unwrap(),
            content_fingerprint(&entry).unwrap(),
        ];
        std::fs::write(&manifest, "v2").unwrap();
        for (file, previous) in [&shim, &entry].into_iter().zip(old) {
            assert_ne!(content_fingerprint(file).unwrap(), previous);
        }
        std::fs::remove_file(&manifest).unwrap();
        assert!(content_fingerprint(&shim).is_err());
    }

    // ---- upload output classification -----------------------------------

    #[test]
    fn json_after_progress_and_colour_prefixes_is_accepted() {
        let run = core_run(
            true,
            Some(0),
            "\u{1b}[32m[PicGo SUCCESS]:\u{1b}[39m \n[{\"imgUrl\":\"https://cdn.example.com/a.png\"}]",
            "",
        );
        assert_eq!(
            classify_upload(run, UPLOAD_TIMEOUT).unwrap(),
            "https://cdn.example.com/a.png"
        );
    }

    #[test]
    fn progress_lines_before_the_json_are_tolerated() {
        let run = core_run(
            true,
            Some(0),
            "Uploading photo.png 1/2 MB\n[PicGo INFO]: almost there\n[PicGo SUCCESS]: \n[{\"imgUrl\":\"https://cdn.example.com/a.png\"}]",
            "",
        );
        assert_eq!(
            classify_upload(run, UPLOAD_TIMEOUT).unwrap(),
            "https://cdn.example.com/a.png"
        );
    }

    #[test]
    fn trailing_log_and_nested_arrays_do_not_hide_the_upload_result() {
        let run = core_run(
            true,
            Some(0),
            r#"[PicGo INFO]: starting
[{"imgUrl":"https://cdn.example.com/ok.png","labels":["[done]"]}]
[PicGo INFO]: done"#,
            "",
        );
        assert_eq!(
            classify_upload(run, UPLOAD_TIMEOUT).unwrap(),
            "https://cdn.example.com/ok.png"
        );
    }

    #[test]
    fn the_last_json_array_wins() {
        let run = core_run(
            true,
            Some(0),
            "[{\"imgUrl\":\"https://cdn.example.com/first.png\"}]\n[{\"imgUrl\":\"https://cdn.example.com/last.png\"}]",
            "",
        );
        assert_eq!(
            classify_upload(run, UPLOAD_TIMEOUT).unwrap(),
            "https://cdn.example.com/last.png"
        );
    }

    #[test]
    fn pretty_printed_json_array_is_accepted() {
        let run = core_run(
            true,
            Some(0),
            "[\n  {\n    \"imgUrl\": \"https://cdn.example.com/pretty.png\"\n  }\n]",
            "",
        );
        assert_eq!(
            classify_upload(run, UPLOAD_TIMEOUT).unwrap(),
            "https://cdn.example.com/pretty.png"
        );
    }

    #[test]
    fn an_empty_result_is_core_no_url() {
        let run = core_run(true, Some(0), "[]", "");
        assert_eq!(
            classify_upload(run, UPLOAD_TIMEOUT).unwrap_err().code,
            "coreNoUrl"
        );
    }

    #[test]
    fn an_array_without_img_url_is_core_no_url() {
        let run = core_run(true, Some(0), "[{\"fileName\":\"a.png\"}]", "");
        assert_eq!(
            classify_upload(run, UPLOAD_TIMEOUT).unwrap_err().code,
            "coreNoUrl"
        );
    }

    #[test]
    fn exit_zero_without_output_is_core_no_url() {
        let run = core_run(true, Some(0), "", "");
        assert_eq!(
            classify_upload(run, UPLOAD_TIMEOUT).unwrap_err().code,
            "coreNoUrl"
        );
    }

    #[test]
    fn exit_zero_with_a_picgo_error_is_core_config() {
        let run = core_run(
            true,
            Some(0),
            "[PicGo ERROR]: uploader is not configured. Run `picgo set uploader`",
            "",
        );
        let error = classify_upload(run, UPLOAD_TIMEOUT).unwrap_err();
        assert_eq!(error.code, "coreConfig");
        assert!(error.detail.contains("not configured"));
    }

    fn exit_zero_error_code(message: &str) -> String {
        let run = core_run(true, Some(0), &format!("[PicGo ERROR]: {message}"), "");
        classify_upload(run, UPLOAD_TIMEOUT).unwrap_err().code
    }

    #[test]
    fn a_login_error_is_reported_as_auth_required() {
        for message in [
            "401 Unauthorized",
            "Request unauthorized: no access to this bucket",
            "login required, the token has expired",
            "Please log in",
            "authentication failed",
        ] {
            assert_eq!(exit_zero_error_code(message), "authRequired", "{message}");
        }
    }

    #[test]
    fn a_network_error_is_reported_as_core_network() {
        for message in [
            "request failed, reason: connect ECONNREFUSED 127.0.0.1:443",
            "getaddrinfo ENOTFOUND cdn.example.com",
            "socket hang up (ETIMEDOUT)",
            "proxy returned 403",
        ] {
            assert_eq!(exit_zero_error_code(message), "coreNetwork", "{message}");
        }
    }

    #[test]
    fn a_missing_plugin_configuration_is_reported_as_core_config() {
        for message in [
            "uploader is not configured",
            "missing plugin: picgo-plugin-github",
            "no uploader has been selected",
            "No uploader configured",
            "no picbed is available",
        ] {
            assert_eq!(exit_zero_error_code(message), "coreConfig", "{message}");
        }
    }

    #[test]
    fn ambiguous_uploader_failures_are_not_misclassified() {
        // Mentioning the uploader (or a permission denied / a status code in a
        // network message) is not a config or auth signal.
        for message in [
            "uploader failed: permission denied",
            "uploader upload failed",
            "uploader configured but failed",
        ] {
            assert_eq!(
                exit_zero_error_code(message),
                "coreUploadFailed",
                "{message}"
            );
        }
    }

    #[test]
    fn an_unclassified_picgo_error_is_core_upload_failed() {
        let run = core_run(
            true,
            Some(0),
            "[PicGo ERROR]: something unexpected happened while uploading",
            "",
        );
        let error = classify_upload(run, UPLOAD_TIMEOUT).unwrap_err();
        assert_eq!(error.code, "coreUploadFailed");
        assert!(error.detail.contains("something unexpected"));
    }

    #[test]
    fn a_nonzero_exit_is_core_exit() {
        let run = core_run(false, Some(3), "", "[PicGo ERROR]: boom");
        let error = classify_upload(run, UPLOAD_TIMEOUT).unwrap_err();
        assert_eq!(error.code, "coreExit");
        assert!(error.detail.contains('3'));
    }

    #[test]
    fn a_timed_out_run_is_core_timeout() {
        let run = CoreRun {
            timed_out: true,
            ..core_run(false, None, "", "")
        };
        assert_eq!(
            classify_upload(run, UPLOAD_TIMEOUT).unwrap_err().code,
            "coreTimeout"
        );
    }

    #[test]
    fn a_non_http_url_is_invalid_url() {
        let run = core_run(
            true,
            Some(0),
            "[{\"imgUrl\":\"file:///C:/pictures/a.png\"}]",
            "",
        );
        assert_eq!(
            classify_upload(run, UPLOAD_TIMEOUT).unwrap_err().code,
            "invalidUrl"
        );
    }

    #[test]
    fn launch_errors_map_to_the_upload_codes() {
        assert_eq!(
            CoreLaunchError::Missing("x".into())
                .into_upload_error()
                .code,
            "coreSpawnFailed"
        );
        assert_eq!(
            CoreLaunchError::Failed("x".into()).into_upload_error().code,
            "coreSpawnFailed"
        );
        assert_eq!(
            CoreLaunchError::NotExecutable("x".into())
                .into_upload_error()
                .code,
            "coreNotExecutable"
        );
        assert_eq!(
            CoreLaunchError::Unsafe("x".into()).into_upload_error().code,
            "coreNotExecutable"
        );
    }

    // Only the offline harness supplies a disposable home and a local-only
    // uploader. Never fall back to a developer's installed Core or config.
    #[test]
    #[ignore = "run pnpm --filter folira picgo:verify-local"]
    fn offline_picgo_cli() {
        let dir = PathBuf::from(std::env::var_os("FOLIRA_PICGO_FIXTURE").expect("offline fixture"));
        assert_eq!(std::env::var_os("HOME").as_deref(), Some(dir.as_os_str()));
        assert!(dir.join("offline.cjs").is_file());
        let core =
            dir.join("node_modules/.bin")
                .join(if cfg!(windows) { "picgo.cmd" } else { "picgo" });
        let ready = ReadyCores::default();
        let probe = probe_fixture(&core, &ready);
        assert_eq!(probe.status, PicgoCoreProbeStatus::Ready, "{probe:?}");
        assert_eq!(probe.version.as_deref(), Some("3.2.0"));
        let snapshot = ready.require(&fixture_path(&core)).unwrap();
        let upload = |name: &str| {
            upload_with_snapshot(
                &snapshot,
                &fixture_path(&dir.join(name)),
                Duration::from_secs(15),
            )
        };
        let expected = "https://example.invalid/%E4%B8%AD%E6%96%87%20%E8%B7%AF%E5%BE%84.png";
        assert_eq!(upload("中文 路径.png").unwrap(), expected);
        assert_eq!(upload("failure.png").unwrap_err().code, "coreNetwork");
        assert_eq!(upload("中文 路径.png").unwrap(), expected);
    }

    // ---- real child processes (fixtures, no network) --------------------

    #[test]
    fn upload_passes_the_path_and_json_format_in_order() {
        let dir = scratch("upload-args");
        let scripts = upload_success_script();
        let core = fixture(&dir, "picgo", &scripts.0, &scripts.1);
        let image = dir.join("照片 1.png");
        std::fs::write(&image, [1u8, 2, 3]).unwrap();

        let url = run_upload_process(&core, &image.to_string_lossy(), Duration::from_secs(10))
            .expect("the fake upload succeeds");
        assert_eq!(url, "https://cdn.example.com/uploaded.png");

        let args =
            std::fs::read_to_string(dir.join("args.txt")).expect("fixture recorded its args");
        let upload_at = args.find("upload").expect("upload subcommand");
        let image_at = args.find("照片 1.png").expect("image path");
        let format_at = args.find("--format").expect("--format flag");
        let json_at = args.rfind("json").expect("json format value");
        assert!(
            upload_at < image_at && image_at < format_at && format_at < json_at,
            "arguments are not in `upload <image> --format json` order: {args}"
        );
    }

    #[test]
    fn upload_timeout_kills_the_process_tree() {
        let dir = scratch("upload-timeout");
        let scripts = slow_script();
        let core = fixture(&dir, "picgo", &scripts.0, &scripts.1);
        let image = dir.join("image.png");
        std::fs::write(&image, [1u8]).unwrap();

        let started = Instant::now();
        let error = run_upload_process(&core, &image.to_string_lossy(), Duration::from_millis(250))
            .unwrap_err();
        assert_eq!(error.code, "coreTimeout");
        assert!(started.elapsed() < Duration::from_secs(3));

        // The fixture writes this only after its sleep; a killed tree cannot.
        std::thread::sleep(Duration::from_millis(2100));
        assert!(
            !dir.join("late.txt").exists(),
            "the upload's child process outlived the timeout"
        );
    }

    #[test]
    fn a_core_path_with_spaces_is_launched() {
        let dir = scratch("core path with spaces");
        let scripts = ready_script("3.2.0");
        let core = fixture(&dir, "picgo", &scripts.0, &scripts.1);
        let ready = ReadyCores::default();

        let probe = probe_fixture(&core, &ready);
        assert_eq!(probe.status, PicgoCoreProbeStatus::Ready, "{probe:?}");
    }

    #[test]
    fn an_orphan_holding_stdout_does_not_stall_the_upload() {
        let dir = scratch("orphan-stdout");
        let scripts = orphan_pipe_script();
        let core = fixture(&dir, "picgo", &scripts.0, &scripts.1);
        let image = dir.join("image.png");
        std::fs::write(&image, [1u8]).unwrap();

        let started = Instant::now();
        let url = run_upload_process(&core, &image.to_string_lossy(), Duration::from_secs(20))
            .expect("output printed before the pipe stalled is enough");
        let elapsed = started.elapsed();
        assert_eq!(url, "https://cdn.example.com/orphan.png");
        assert!(
            elapsed < Duration::from_secs(1),
            "an inherited pipe kept a drain thread blocked: {elapsed:?}"
        );
    }

    #[cfg(windows)]
    #[test]
    fn taskkill_is_resolved_from_the_absolute_system32_path() {
        let dir = scratch("taskkill-path");
        assert!(
            taskkill_program_from(Some(dir.as_os_str())).is_err(),
            "a root without System32/taskkill.exe is an error"
        );
        std::fs::create_dir_all(dir.join("System32")).unwrap();
        let fake = dir.join("System32").join("taskkill.exe");
        std::fs::write(&fake, b"fake").unwrap();
        let found = taskkill_program_from(Some(dir.as_os_str())).expect("absolute taskkill");
        assert!(found.is_absolute());
        assert_eq!(found, fake);
        assert!(taskkill_program_from(None).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn a_hung_taskkill_is_abandoned_after_the_wait_bound() {
        let dir = scratch("taskkill-timeout");
        let slow = fixture(
            &dir,
            "slow-taskkill",
            "@echo off\nping -n 4 127.0.0.1 >nul\nexit /b 0\n",
            "",
        );
        let started = Instant::now();
        let error = run_taskkill(&slow, 424_242, Duration::from_millis(300))
            .expect_err("a hung taskkill must be reported");
        assert!(error.contains("did not finish"));
        // The 300 ms wait is bounded and the post-kill reap is bounded too
        // (TASKKILL_REAP_TIMEOUT), so the whole call cannot park here.
        assert!(
            started.elapsed()
                < Duration::from_millis(300) + TASKKILL_REAP_TIMEOUT + Duration::from_millis(700),
            "the taskkill wait was not bounded: {:?}",
            started.elapsed()
        );

        let quick = fixture(&dir, "quick-taskkill", "@echo off\nexit /b 0\n", "");
        run_taskkill(&quick, 424_242, Duration::from_secs(5)).expect("successful taskkill");
        let failing = fixture(&dir, "failing-taskkill", "@echo off\nexit /b 3\n", "");
        let error = run_taskkill(&failing, 424_242, Duration::from_secs(5))
            .expect_err("non-zero taskkill must be reported");
        assert!(error.contains("exited with"));
    }

    #[cfg(windows)]
    #[test]
    fn cmd_quoting_rejects_expansion_characters() {
        for argument in [r"C:\100% done\photo.png", r"C:\photo!1.png"] {
            let error = quote_cmd_argument(argument).unwrap_err();
            assert!(
                error.detail().to_ascii_lowercase().contains("cmd.exe"),
                "detail: {}",
                error.detail()
            );
        }
        assert!(quote_cmd_argument(r"C:\图片 目录\照片 1.png").is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn a_batch_upload_rejects_percent_in_the_image_path() {
        let dir = scratch("image-percent");
        let scripts = upload_success_script();
        let core = fixture(&dir, "picgo", &scripts.0, &scripts.1);
        let image = dir.join("100% done.png");
        std::fs::write(&image, [1u8]).unwrap();

        let error = run_upload_process(&core, &image.to_string_lossy(), Duration::from_secs(5))
            .unwrap_err();
        assert_eq!(error.code, "rejected");
        assert!(error.detail.contains('%'), "detail: {}", error.detail);
        assert!(
            !dir.join("args.txt").exists(),
            "cmd.exe was started with an unsafe image path"
        );
    }

    #[cfg(windows)]
    #[test]
    fn a_batch_probe_rejects_percent_in_the_core_path() {
        let dir = scratch("core-percent");
        let scripts = ready_script("3.2.0");
        let core = fixture(&dir, "picgo 100%", &scripts.0, &scripts.1);
        let ready = ReadyCores::default();

        let probe = probe_fixture(&core, &ready);
        assert_eq!(probe.status, PicgoCoreProbeStatus::PathInvalid, "{probe:?}");
        assert!(probe
            .detail
            .unwrap()
            .to_ascii_lowercase()
            .contains("cmd.exe"));
    }

    #[test]
    fn strip_ansi_keeps_plain_text_and_removes_colour() {
        assert_eq!(
            strip_ansi("\u{1b}[32m[PicGo SUCCESS]:\u{1b}[39m ok"),
            "[PicGo SUCCESS]: ok"
        );
        assert_eq!(strip_ansi("no colour"), "no colour");
    }
}
