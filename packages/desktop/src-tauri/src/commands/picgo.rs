// PicGo integration — upload images through the local HTTP server the PicGo
// desktop app runs while it is open.
//
// PicGo (https://www.picgo.net) is the built-in uploader this app offers. Its
// CLI would spawn one process per upload and needs the executable on PATH; the
// GUI already exposes the same configured image hosts as a JSON API on
// `http://127.0.0.1:36677/upload`, which is what the old Electron build's
// PicGo uploader eventually moved to. Talking to that server keeps the upload
// in-process and means the user's image-host configuration is the one PicGo
// itself uses.
//
// Everything here is loopback-only plain HTTP. This is deliberately not a
// general HTTP client: it never uses a proxy and never follows a redirect.

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::Manager;
use std::io::Write as _;
use std::net::{SocketAddr, TcpStream};
use std::path::Path;
use std::time::Duration;

/// The port PicGo's local upload API listens on (its default, and not
/// configurable in PicGo).
pub const PICGO_PORT: u16 = 36677;

/// A reachability probe only waits for the loopback TCP handshake, so a server
/// that cannot answer within this window is as good as absent for the UI.
const STATUS_TIMEOUT: Duration = Duration::from_millis(500);

/// An upload leaves the machine (object storage, a CDN), so the only timer that
/// matters is the image host's, not the loopback hop's.
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(20);

/// Transparent 1x1 PNG — the smallest honest image for `picgo_test_upload`.
///
/// Embedded rather than shipped as a resource: the test upload must work in
/// every build (including a bare `cargo test`) without path resolution.
const TEST_PNG: &[u8] = &[
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // PNG signature
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, // IHDR chunk
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, // width 1, height 1
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, // 8-bit RGBA + CRC
    0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, // IDAT chunk
    0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, // zlib payload
    0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, // payload end + CRC
    0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, // IEND chunk
    0x42, 0x60, 0x82, // IEND CRC
];

/// One image to upload.
///
/// Exactly one of `path`, `data_url` and `base64` is expected; the renderer
/// picks the transport when it builds the payload. `file_name` is required even
/// for a path upload because the data transports derive their temp file's
/// extension from it.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PicgoUploadRequest {
    /// Absolute path of an image already on disk.
    pub path: Option<String>,
    /// A `data:image/...;base64,...` URL, as pasted from the clipboard.
    pub data_url: Option<String>,
    /// Bare base64 image bytes for a File the renderer read itself.
    pub base64: Option<String>,
    /// Original file name; only its extension is used.
    pub file_name: String,
}

/// A failed upload as the renderer receives it.
///
/// `code` is the stable machine-readable value it maps to a localized message;
/// `detail` is the provider's own explanation (kept as a suffix because it is
/// the only part that says why this upload in particular failed).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PicgoUploadError {
    pub code: String,
    pub detail: String,
}

impl PicgoUploadError {
    fn new(code: &str, detail: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            detail: detail.into(),
        }
    }
}

/// Whether PicGo answers on its local port. `port` is reported so the settings
/// panel can show the value it is probing instead of hard-coding it twice.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PicgoStatus {
    pub running: bool,
    pub port: u16,
}

/// Whether the PicGo server accepts connections.
///
/// A TCP connect is the whole test: PicGo binds this port for its API and
/// nothing else on a normal machine does. Whether the configured image host
/// actually accepts uploads is a different question — `picgo_test_upload`
/// answers that one.
#[tauri::command]
pub async fn picgo_status() -> PicgoStatus {
    PicgoStatus {
        running: port_is_open(
            SocketAddr::from(([127, 0, 0, 1], PICGO_PORT)),
            STATUS_TIMEOUT,
        ),
        port: PICGO_PORT,
    }
}

/// Upload one image and return the URL the image host returned.
#[tauri::command]
pub async fn picgo_upload(
    app: tauri::AppHandle,
    request: PicgoUploadRequest,
) -> Result<String, PicgoUploadError> {
    // Resolved first: a bad source (invalid base64, relative path) must be
    // reported as such, not as a PicGo connection problem.
    //
    // `source` also owns the decoded temp file. The binding lives until the end
    // of this function, so the file exists for the whole request and is deleted
    // by its destructor afterwards — including on the error paths below.
    let temp_parent = temp_dir_for_app(&app);
    let mut source = resolve_source_in(&request, temp_parent.as_deref())?;
    if source._temp.is_none() {
        let access = app.state::<super::image_access::ImageAccess>();
        let Some(canonical) = access.allowed_upload_path(Path::new(&source.path)) else {
            return Err(PicgoUploadError::new(
                "rejected",
                format!(
                    "image path is outside the opened document, project, configured image folder or explicit selection: {}",
                    source.path
                ),
            ));
        };
        // Send the path that was authorized, not the renderer's alternate
        // spelling, so PicGo cannot be redirected after the check.
        source.path = canonical.to_string_lossy().into_owned();
    }
    let client = client()?;
    upload_path(&client, &base_url(), &source.path).await
}

/// Keep renderer-supplied bytes inside the app's writable data root.
///
/// `tempfile`'s system default can be denied by Windows ACLs (including the
/// packaged app on some machines); the data root is the one directory the app
/// is guaranteed to own.
fn temp_dir_for_app(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    let data = app.try_state::<crate::paths::DataRoot>()?;
    let dir = data.dir.join("tmp");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

/// Upload the embedded 1x1 PNG through the real code path.
///
/// The settings panel uses this as proof that the image host is configured and
/// working; success creates a real object in the user's account.
#[tauri::command]
pub async fn picgo_test_upload(app: tauri::AppHandle) -> Result<String, PicgoUploadError> {
    picgo_upload(app, PicgoUploadRequest {
        path: None,
        data_url: Some(format!(
            "data:image/png;base64,{}",
            STANDARD.encode(TEST_PNG)
        )),
        base64: None,
        file_name: "folira-test.png".to_string(),
    })
    .await
}

fn base_url() -> String {
    format!("http://127.0.0.1:{PICGO_PORT}")
}

fn port_is_open(address: SocketAddr, timeout: Duration) -> bool {
    TcpStream::connect_timeout(&address, timeout).is_ok()
}

fn client() -> Result<reqwest::Client, PicgoUploadError> {
    client_with_timeout(UPLOAD_TIMEOUT)
}

/// The timeout is a parameter so tests can prove the timeout mapping without
/// waiting twenty seconds; every real request uses [`UPLOAD_TIMEOUT`].
fn client_with_timeout(timeout: Duration) -> Result<reqwest::Client, PicgoUploadError> {
    reqwest::Client::builder()
        // The server is on loopback: a system or corporate proxy must never be
        // asked to reach it.
        .no_proxy()
        // A 3xx from a local API is a configuration error, not a hop to follow.
        // Following it would hand the image path to whatever the Location
        // header names.
        .redirect(reqwest::redirect::Policy::none())
        .timeout(timeout)
        .build()
        .map_err(|error| {
            PicgoUploadError::new(
                "invalidResponse",
                format!("cannot create the HTTP client: {error}"),
            )
        })
}

/// What PicGo's `/upload` endpoint expects: a list of absolute image paths.
///
/// Built through serde_json so the path is JSON-escaped exactly once and never
/// URL- or form-encoded. That is what delivers a Chinese or space-containing
/// path to PicGo unchanged.
fn upload_payload(path: &str) -> Value {
    serde_json::json!({ "list": [path] })
}

async fn upload_path(
    client: &reqwest::Client,
    base_url: &str,
    path: &str,
) -> Result<String, PicgoUploadError> {
    let response = client
        .post(format!("{base_url}/upload"))
        .json(&upload_payload(path))
        .send()
        .await
        .map_err(request_error)?;

    // The numeric status is needed even on 2xx: 401/403 mean "host needs
    // credentials" and have their own caller-facing code, while every other
    // non-2xx is reported as the HTTP failure it is.
    let status = response.status().as_u16();
    let body = response.text().await.map_err(|error| {
        PicgoUploadError::new(
            "invalidResponse",
            format!("cannot read PicGo's response body: {error}"),
        )
    })?;
    parse_response(status, &body)
}

fn request_error(error: reqwest::Error) -> PicgoUploadError {
    if error.is_timeout() {
        return PicgoUploadError::new("timeout", "PicGo did not answer in time");
    }
    // Connection refused/reset is the usual "PicGo is not running" case. A
    // literal loopback address never needs DNS, so any other request error
    // means the same thing to the caller and gets the same code.
    PicgoUploadError::new("notRunning", format!("cannot reach PicGo: {error}"))
}

/// Turn PicGo's HTTP status and JSON body into the uploaded URL or an error.
fn parse_response(status: u16, body: &str) -> Result<String, PicgoUploadError> {
    if status == 401 || status == 403 {
        return Err(PicgoUploadError::new(
            "authRequired",
            format!("PicGo rejected the upload as unauthenticated (HTTP {status})"),
        ));
    }
    if !(200..=299).contains(&status) {
        return Err(PicgoUploadError::new(
            "httpStatus",
            format!("PicGo returned HTTP {status}: {}", excerpt(body)),
        ));
    }

    let value: Value = serde_json::from_str(body).map_err(|error| {
        PicgoUploadError::new(
            "invalidResponse",
            format!("PicGo returned invalid JSON ({error}): {}", excerpt(body)),
        )
    })?;

    // Some PicGo versions omit `success` on success, so only an explicit false
    // is treated as a refusal; anything else is judged by whether it named a
    // URL.
    if value.get("success").and_then(Value::as_bool) == Some(false) {
        return Err(PicgoUploadError::new("rejected", rejection_message(&value)));
    }

    let candidate = result_url(&value)
        .or_else(|| items_url(&value))
        .ok_or_else(|| {
            PicgoUploadError::new(
                "invalidResponse",
                format!("PicGo's response contains no image URL: {}", excerpt(body)),
            )
        })?;
    validate_url(&candidate)
}

/// The URL from `result`: newer PicGo returns an array (one entry per uploaded
/// file, and this client uploads one), older versions a plain string.
fn result_url(value: &Value) -> Option<String> {
    match value.get("result")? {
        Value::Array(items) => items.first()?.as_str().map(str::to_owned),
        Value::String(url) => Some(url.clone()),
        _ => None,
    }
}

/// Fallback for PicGo builds that report per-item results instead of a
/// top-level `result`.
fn items_url(value: &Value) -> Option<String> {
    value
        .get("items")?
        .as_array()?
        .first()?
        .get("imgUrl")?
        .as_str()
        .map(str::to_owned)
}

fn rejection_message(value: &Value) -> String {
    for key in ["message", "msg", "detail", "error"] {
        if let Some(message) = value.get(key).and_then(Value::as_str) {
            let message = message.trim();
            if !message.is_empty() {
                return message.to_string();
            }
        }
    }
    "PicGo rejected the upload".to_string()
}

/// PicGo hands back whatever the host reported. Only an absolute http(s) URL can
/// become an image source in the document; a file path or an error page must
/// fail here rather than being written as a broken `![]()`
fn validate_url(candidate: &str) -> Result<String, PicgoUploadError> {
    let parsed = reqwest::Url::parse(candidate).map_err(|error| {
        PicgoUploadError::new(
            "invalidUrl",
            format!("PicGo returned a URL that cannot be parsed ({error}): {candidate}"),
        )
    })?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(PicgoUploadError::new(
            "invalidUrl",
            format!("PicGo returned a non-HTTP image URL: {candidate}"),
        ));
    }
    Ok(candidate.to_string())
}

fn excerpt(body: &str) -> String {
    let mut chars = body.chars();
    let mut text: String = chars.by_ref().take(200).collect();
    if chars.next().is_some() {
        text.push('…');
    }
    text
}

/// A resolved image source.
///
/// `temp` is the decoded image when the caller sent bytes instead of a path;
/// it must outlive the request because dropping it deletes the file PicGo is
/// being asked to read.
#[derive(Debug)]
struct UploadSource {
    /// The exact string that goes into `{"list":[...]}`: the caller's path
    /// untouched, or the temp file's path.
    path: String,
    _temp: Option<tempfile::NamedTempFile>,
}

#[cfg(test)]
fn resolve_source(request: &PicgoUploadRequest) -> Result<UploadSource, PicgoUploadError> {
    // Test-only convenience: production passes the app data tmp directory from
    // `temp_dir_for_app`; this default keeps unit tests off the user's temp dir.
    resolve_source_in(request, None)
}

/// `temp_parent` is the directory for decoded bytes. Production passes
/// `<app-data>/tmp`; a sandboxed Windows test process can be denied writes in
/// the user's temp directory, so unit tests inject a scratch parent under the
/// crate's `target/` tree.
fn resolve_source_in(
    request: &PicgoUploadRequest,
    temp_parent: Option<&Path>,
) -> Result<UploadSource, PicgoUploadError> {
    if let Some(path) = non_empty(request.path.as_deref()) {
        return source_from_path(path);
    }
    if let Some(data_url) = non_empty(request.data_url.as_deref()) {
        return temp_source(decode_data_url(data_url)?, &request.file_name, temp_parent);
    }
    if let Some(encoded) = non_empty(request.base64.as_deref()) {
        return temp_source(decode_base64(encoded)?, &request.file_name, temp_parent);
    }
    Err(PicgoUploadError::new(
        "unsupportedSource",
        "the upload request names no image path, data URL or base64 data",
    ))
}

fn non_empty(value: Option<&str>) -> Option<&str> {
    value.filter(|value| !value.trim().is_empty())
}

fn source_from_path(path: &str) -> Result<UploadSource, PicgoUploadError> {
    // PicGo resolves a relative path against its own working directory, not the
    // document's, so a relative path would upload the wrong file or fail with a
    // confusing error.
    if !Path::new(path).is_absolute() {
        return Err(PicgoUploadError::new(
            "unsupportedSource",
            format!("image path is not absolute: {path}"),
        ));
    }
    Ok(UploadSource {
        path: path.to_string(),
        _temp: None,
    })
}

/// Decode a `data:` URL. Only the base64 form is accepted — that is what the
/// clipboard, drag-drop and File paths produce; a percent-encoded data URL
/// would be a different, much larger decoder.
fn decode_data_url(data_url: &str) -> Result<Vec<u8>, PicgoUploadError> {
    let (header, payload) = data_url.split_once(',').ok_or_else(|| {
        PicgoUploadError::new("unsupportedSource", "the image data URL has no comma")
    })?;
    if !header.starts_with("data:") || !header.to_ascii_lowercase().contains(";base64") {
        return Err(PicgoUploadError::new(
            "unsupportedSource",
            "only base64 data URLs are supported",
        ));
    }
    decode_base64(payload)
}

fn decode_base64(encoded: &str) -> Result<Vec<u8>, PicgoUploadError> {
    STANDARD.decode(encoded.trim()).map_err(|error| {
        PicgoUploadError::new(
            "unsupportedSource",
            format!("the image data is not valid base64: {error}"),
        )
    })
}

fn temp_source(
    bytes: Vec<u8>,
    file_name: &str,
    parent: Option<&Path>,
) -> Result<UploadSource, PicgoUploadError> {
    let suffix = suffix_of(file_name);
    let mut builder = tempfile::Builder::new();
    builder.prefix("folira-picgo-").suffix(&suffix);
    let mut file = match parent {
        Some(parent) => builder.tempfile_in(parent),
        None => builder.tempfile(),
    }
    .map_err(|error| {
        PicgoUploadError::new(
            "writeFailed",
            format!("cannot create a temporary image file: {error}"),
        )
    })?;
    file.write_all(&bytes).map_err(|error| {
        PicgoUploadError::new(
            "writeFailed",
            format!("cannot write the temporary image file: {error}"),
        )
    })?;
    let path = file.path().to_string_lossy().into_owned();
    Ok(UploadSource {
        path,
        _temp: Some(file),
    })
}

/// The extension for the temp file, taken from the original file name.
///
/// Only an alphanumeric extension survives: the name comes from the renderer,
/// and this is the one value that reaches a filesystem path.
fn suffix_of(file_name: &str) -> String {
    match Path::new(file_name)
        .extension()
        .and_then(|extension| extension.to_str())
    {
        Some(extension)
            if !extension.is_empty() && extension.chars().all(|ch| ch.is_ascii_alphanumeric()) =>
        {
            format!(".{extension}")
        }
        _ => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    fn http_response(status: u16, reason: &str, extra_headers: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\n{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    fn headers_end(bytes: &[u8]) -> Option<usize> {
        bytes
            .windows(4)
            .position(|window| window == b"\r\n\r\n")
    }

    fn content_length(request: &[u8], head_end: usize) -> usize {
        String::from_utf8_lossy(&request[..head_end])
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                if name.eq_ignore_ascii_case("content-length") {
                    value.trim().parse().ok()
                } else {
                    None
                }
            })
            .unwrap_or(0)
    }

    /// A one-request HTTP server on a random loopback port.
    ///
    /// Returns the port and a handle that yields the raw request bytes once the
    /// connection has been answered. The response is written verbatim so a test
    /// can send 302s as well as JSON.
    fn spawn_server(response: String) -> (u16, thread::JoinHandle<Vec<u8>>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind a fake PicGo server");
        let port = listener
            .local_addr()
            .expect("fake PicGo server address")
            .port();
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("fake PicGo server accept");
            stream
                .set_read_timeout(Some(Duration::from_secs(10)))
                .expect("fake PicGo server read timeout");
            let mut request = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                if let Some(head_end) = headers_end(&request) {
                    let expected = head_end + 4 + content_length(&request, head_end);
                    if request.len() >= expected {
                        break;
                    }
                }
                let read = stream.read(&mut chunk).expect("fake PicGo server read");
                if read == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..read]);
            }
            stream
                .write_all(response.as_bytes())
                .expect("fake PicGo server write");
            stream.flush().ok();
            request
        });
        (port, handle)
    }

    fn received_body(request: &[u8]) -> String {
        let head_end = headers_end(request).expect("request has headers") + 4;
        String::from_utf8_lossy(&request[head_end..]).into_owned()
    }

    async fn upload_to(port: u16, path: &str) -> Result<String, PicgoUploadError> {
        let client = client().expect("HTTP client");
        upload_path(&client, &format!("http://127.0.0.1:{port}"), path).await
    }

    /// Parent for the temp files the decode tests create.
    ///
    /// A sandboxed Windows test process can be denied writes in the user's temp
    /// directory, so those tests keep their files in the crate's `target/` tree.
    /// Production still uses the system temp directory (`resolve_source` passes
    /// `None` to `resolve_source_in`).
    fn scratch_dir() -> std::path::PathBuf {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("picgo-test-tmp");
        std::fs::create_dir_all(&dir).expect("create the picgo test scratch directory");
        dir
    }

    #[test]
    fn embedded_test_image_is_a_1x1_png() {
        assert_eq!(&TEST_PNG[..8], b"\x89PNG\r\n\x1a\n");
        assert_eq!(&TEST_PNG[12..16], b"IHDR");
        let width = u32::from_be_bytes(TEST_PNG[16..20].try_into().unwrap());
        let height = u32::from_be_bytes(TEST_PNG[20..24].try_into().unwrap());
        assert_eq!((width, height), (1, 1));
        // The constant is what the command base64-encodes; round-tripping keeps
        // any typo in the byte list from turning into a broken upload.
        assert_eq!(STANDARD.decode(STANDARD.encode(TEST_PNG)).unwrap(), TEST_PNG);
    }

    #[test]
    fn reachability_probe_only_opens_the_port() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("listen");
        let address = listener.local_addr().expect("address");
        assert!(port_is_open(address, Duration::from_millis(500)));
        drop(listener);
        assert!(!port_is_open(address, Duration::from_millis(500)));
    }

    #[test]
    fn upload_body_keeps_chinese_characters_and_spaces() {
        let path = r"C:\图片 目录\照片 1.png";
        let body = upload_payload(path).to_string();
        assert!(body.contains("图片 目录"));
        assert!(body.contains("照片 1.png"));
        // serde_json escapes only what JSON requires, so a non-ASCII path must
        // not arrive as \uXXXX escapes.
        assert!(!body.contains("\\u"));
        let parsed: Value = serde_json::from_str(&body).expect("valid JSON");
        assert_eq!(parsed, serde_json::json!({ "list": [path] }));
    }

    #[test]
    fn success_result_array_uses_the_first_url() {
        let result = parse_response(
            200,
            r#"{"success":true,"result":["https://cdn.example.com/a.png","https://cdn.example.com/b.png"]}"#,
        );
        assert_eq!(result.unwrap(), "https://cdn.example.com/a.png");
    }

    #[test]
    fn success_result_string_is_accepted() {
        let result = parse_response(200, r#"{"success":true,"result":"http://cdn.example.com/x.png"}"#);
        assert_eq!(result.unwrap(), "http://cdn.example.com/x.png");
    }

    #[test]
    fn items_img_url_is_the_fallback_when_result_is_absent() {
        for body in [
            r#"{"success":true,"items":[{"imgUrl":"https://cdn.example.com/i.png"}]}"#,
            r#"{"success":true,"result":[],"items":[{"imgUrl":"https://cdn.example.com/i.png"}]}"#,
        ] {
            let result = parse_response(200, body);
            assert_eq!(
                result.unwrap(),
                "https://cdn.example.com/i.png",
                "body: {body}"
            );
        }
    }

    #[test]
    fn success_false_is_rejected_with_picgo_message() {
        let error = parse_response(
            200,
            r#"{"success":false,"message":"Invalid token, please re-login"}"#,
        )
        .unwrap_err();
        assert_eq!(error.code, "rejected");
        assert_eq!(error.detail, "Invalid token, please re-login");
    }

    #[test]
    fn rejected_response_without_a_message_keeps_a_generic_detail() {
        let error = parse_response(200, r#"{"success":false}"#).unwrap_err();
        assert_eq!(error.code, "rejected");
        assert_eq!(error.detail, "PicGo rejected the upload");
    }

    #[test]
    fn unauthorized_statuses_ask_for_authentication() {
        for status in [401, 403] {
            let error = parse_response(status, r#"{"success":false}"#).unwrap_err();
            assert_eq!(error.code, "authRequired", "HTTP {status}");
        }
    }

    #[test]
    fn non_success_status_is_http_status() {
        let error = parse_response(500, "server exploded").unwrap_err();
        assert_eq!(error.code, "httpStatus");
        assert!(error.detail.contains("500"));
    }

    #[test]
    fn malformed_json_is_invalid_response() {
        let error = parse_response(200, "<html>not json</html>").unwrap_err();
        assert_eq!(error.code, "invalidResponse");
    }

    #[test]
    fn response_without_a_url_is_invalid_response() {
        let error = parse_response(200, r#"{"success":true,"result":[]}"#).unwrap_err();
        assert_eq!(error.code, "invalidResponse");
    }

    #[test]
    fn non_http_url_is_invalid_url() {
        for body in [
            r#"{"success":true,"result":"file:///C:/pictures/a.png"}"#,
            r#"{"success":true,"result":"not a url"}"#,
        ] {
            let error = parse_response(200, body).unwrap_err();
            assert_eq!(error.code, "invalidUrl", "body: {body}");
        }
    }

    #[test]
    fn data_url_is_decoded_into_a_temp_file_with_its_extension() {
        let encoded = STANDARD.encode(TEST_PNG);
        let request = PicgoUploadRequest {
            path: None,
            data_url: Some(format!("data:image/png;base64,{encoded}")),
            base64: None,
            file_name: "photo.PNG".to_string(),
        };
        let source = resolve_source_in(&request, Some(&scratch_dir())).expect("data URL resolves");
        assert!(source.path.ends_with(".PNG"), "path: {}", source.path);
        assert_eq!(std::fs::read(&source.path).unwrap(), TEST_PNG);
        let temp_path = source.path.clone();
        drop(source);
        assert!(!Path::new(&temp_path).exists(), "temp file is deleted on drop");
    }

    #[test]
    fn bare_base64_is_decoded_using_the_file_name_extension() {
        let request = PicgoUploadRequest {
            path: None,
            data_url: None,
            base64: Some(STANDARD.encode(TEST_PNG)),
            file_name: "dropped-image.png".to_string(),
        };
        let source = resolve_source_in(&request, Some(&scratch_dir())).expect("base64 resolves");
        assert!(source.path.ends_with(".png"), "path: {}", source.path);
        assert_eq!(std::fs::read(&source.path).unwrap(), TEST_PNG);
    }

    #[test]
    fn a_file_name_without_a_usable_extension_adds_none() {
        let request = PicgoUploadRequest {
            path: None,
            data_url: None,
            base64: Some(STANDARD.encode([1u8, 2, 3])),
            file_name: "image".to_string(),
        };
        let source = resolve_source_in(&request, Some(&scratch_dir())).expect("base64 resolves");
        assert!(!source.path.ends_with('.'), "path: {}", source.path);
    }

    #[test]
    fn invalid_base64_is_an_unsupported_source() {
        let request = PicgoUploadRequest {
            path: None,
            data_url: None,
            base64: Some("definitely not base64!!".to_string()),
            file_name: "image.png".to_string(),
        };
        let error = resolve_source(&request).unwrap_err();
        assert_eq!(error.code, "unsupportedSource");
    }

    #[test]
    fn a_request_without_a_source_is_unsupported_source() {
        let request = PicgoUploadRequest {
            path: None,
            data_url: None,
            base64: None,
            file_name: "image.png".to_string(),
        };
        let error = resolve_source(&request).unwrap_err();
        assert_eq!(error.code, "unsupportedSource");
    }

    #[test]
    fn a_relative_path_is_unsupported_source() {
        let request = PicgoUploadRequest {
            path: Some("pictures/photo.png".to_string()),
            data_url: None,
            base64: None,
            file_name: "photo.png".to_string(),
        };
        let error = resolve_source(&request).unwrap_err();
        assert_eq!(error.code, "unsupportedSource");
        assert!(error.detail.contains("absolute"));
    }

    #[test]
    fn an_absolute_path_is_passed_through_untouched() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("照片 1.png");
        let expected = path.to_string_lossy().into_owned();
        let request = PicgoUploadRequest {
            path: Some(expected.clone()),
            data_url: None,
            base64: None,
            file_name: "照片 1.png".to_string(),
        };
        let source = resolve_source(&request).expect("absolute path resolves");
        assert_eq!(source.path, expected);
        assert!(source._temp.is_none());
    }

    #[tokio::test]
    async fn path_upload_posts_the_untouched_path_and_returns_the_result_url() {
        let body = r#"{"success":true,"result":["https://cdn.example.com/uploaded.png"]}"#;
        let (port, server) = spawn_server(http_response(200, "OK", "", body));
        let path = r"C:\图片 目录\照片 1.png";

        let url = upload_to(port, path).await.expect("upload succeeds");
        assert_eq!(url, "https://cdn.example.com/uploaded.png");

        let request = server.join().expect("fake server thread");
        let head = String::from_utf8_lossy(&request);
        assert!(head.starts_with("POST /upload HTTP/1.1"), "head: {head}");
        assert!(
            head.to_ascii_lowercase()
                .contains("content-type: application/json"),
            "head: {head}"
        );
        let body = received_body(&request);
        assert!(body.contains("图片 目录"), "body: {body}");
        let parsed: Value = serde_json::from_str(&body).expect("valid JSON body");
        assert_eq!(parsed, serde_json::json!({ "list": [path] }));
    }

    #[tokio::test]
    async fn redirect_is_not_followed() {
        // A listener that must never be contacted. Non-blocking so a connection
        // that should not happen is detectable without waiting for one.
        let trap = TcpListener::bind(("127.0.0.1", 0)).expect("bind trap");
        let trap_port = trap.local_addr().expect("trap address").port();
        trap.set_nonblocking(true).expect("non-blocking trap");

        let location = format!("Location: http://127.0.0.1:{trap_port}/upload\r\n");
        let (port, server) = spawn_server(http_response(302, "Found", &location, ""));
        let error = upload_to(port, r"C:\pics\a.png").await.unwrap_err();
        server.join().expect("fake server thread");

        assert_eq!(error.code, "httpStatus");
        assert!(error.detail.contains("302"));
        assert!(
            matches!(trap.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock),
            "the redirect target must never be contacted"
        );
    }

    #[tokio::test]
    async fn a_closed_port_reports_not_running() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().expect("address").port();
        drop(listener);

        let error = upload_to(port, "C:/pics/a.png").await.unwrap_err();
        assert_eq!(error.code, "notRunning");
    }

    #[tokio::test]
    async fn a_silent_server_times_out() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().expect("address").port();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut request = [0u8; 1024];
            let _ = stream.read(&mut request);
            // Hold the connection open until after the client has given up.
            thread::sleep(Duration::from_millis(700));
        });

        let client = client_with_timeout(Duration::from_millis(250)).expect("client");
        let error = upload_path(
            &client,
            &format!("http://127.0.0.1:{port}"),
            r"C:\pics\a.png",
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "timeout");
        server.join().expect("slow server thread");
    }
}
