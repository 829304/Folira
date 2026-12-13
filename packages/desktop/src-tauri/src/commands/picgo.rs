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
// The request/failure types and the image-source handling are shared with the
// PicGo-Core transport in `picgo_core.rs` (see `picgo_shared.rs`).

use super::picgo_shared::{
    authorized_upload_source, test_png_request, validate_url, PicgoUploadError, PicgoUploadRequest,
};
use serde::Serialize;
use serde_json::Value;
use std::net::{SocketAddr, TcpStream};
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
    // Resolved first: a bad source (invalid base64, relative path, an
    // unauthorized file) must be reported as such, not as a server problem.
    //
    // `source` also owns the decoded temp file. The binding lives until the end
    // of this function, so the file exists for the whole request and is deleted
    // by its destructor afterwards — including on the error paths below.
    let source = authorized_upload_source(&app, &request)?;
    let client = client()?;
    upload_path(&client, &base_url(), &source.path).await
}

/// Upload the embedded 1x1 PNG through the real code path.
///
/// The settings panel uses this as proof that the image host is configured and
/// working; success creates a real object in the user's account.
#[tauri::command]
pub async fn picgo_test_upload(app: tauri::AppHandle) -> Result<String, PicgoUploadError> {
    picgo_upload(app, test_png_request()).await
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

const MAX_RESPONSE: usize = 256 * 1024;

async fn upload_path(
    client: &reqwest::Client,
    base_url: &str,
    path: &str,
) -> Result<String, PicgoUploadError> {
    let mut response = client
        .post(format!("{base_url}/upload"))
        .json(&upload_payload(path))
        .send()
        .await
        .map_err(request_error)?;

    // Reject HTTP errors without reading or displaying their response body.
    let status = response.status().as_u16();
    if !(200..=299).contains(&status) {
        return Err(PicgoUploadError::http(status));
    }
    let oversized = || PicgoUploadError::new("responseTooLarge", "response exceeds 256 KiB");
    if response
        .content_length()
        .is_some_and(|len| len > MAX_RESPONSE as u64)
    {
        return Err(oversized());
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|err| {
        if err.is_timeout() {
            request_error(err)
        } else {
            PicgoUploadError::new("invalidResponse", "incomplete HTTP response")
        }
    })? {
        if chunk.len() > MAX_RESPONSE - body.len() {
            return Err(oversized());
        }
        body.extend_from_slice(&chunk);
    }
    let text = std::str::from_utf8(&body)
        .map_err(|_| PicgoUploadError::new("invalidResponse", "invalid UTF-8"))?;
    parse_response(status, text)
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
    if !(200..=299).contains(&status) {
        return Err(PicgoUploadError::http(status));
    }
    let value: Value = serde_json::from_str(body)
        .map_err(|_| PicgoUploadError::new("invalidResponse", "invalid JSON"))?;

    // Some PicGo versions omit `success` on success, so only an explicit false
    // is treated as a refusal; anything else is judged by whether it named a
    // URL.
    if value.get("success").and_then(Value::as_bool) == Some(false) {
        return Err(PicgoUploadError::new(
            "rejected",
            "PicGo rejected the upload",
        ));
    }

    let candidate = result_url(&value)
        .or_else(|| items_url(&value))
        .ok_or_else(|| PicgoUploadError::new("invalidResponse", "missing image URL"))?;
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
        bytes.windows(4).position(|window| window == b"\r\n\r\n")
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
        spawn_server_bytes(response.into_bytes())
    }

    fn spawn_server_bytes(response: Vec<u8>) -> (u16, thread::JoinHandle<Vec<u8>>) {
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
                .write_all(&response)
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

    #[tokio::test]
    async fn limits_announced_and_chunked_bodies_and_refuses_invalid_utf8() {
        let chunk = "a".repeat(65536);
        for response in [
            format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n",
                MAX_RESPONSE + 1
            ),
            format!(
                "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{}1\r\nx\r\n0\r\n\r\n",
                format!("10000\r\n{chunk}\r\n").repeat(4)
            ),
        ] {
            let (port, server) = spawn_server(response);
            assert_eq!(
                upload_to(port, "test.png").await.unwrap_err().code,
                "responseTooLarge"
            );
            server.join().unwrap();
        }
        let (port, server) =
            spawn_server_bytes(b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\n\xff".to_vec());
        assert_eq!(
            upload_to(port, "test.png").await.unwrap_err().code,
            "invalidResponse"
        );
        server.join().unwrap();
        let mut body = r#"{"result":"https://cdn.invalid/a"}"#.to_string();
        body.push_str(&" ".repeat(MAX_RESPONSE - body.len()));
        let (port, server) = spawn_server(http_response(200, "OK", "", &body));
        assert_eq!(
            upload_to(port, "test.png").await.unwrap(),
            "https://cdn.invalid/a"
        );
        server.join().unwrap();
    }

    #[test]
    fn status_is_the_only_response_detail() {
        let error = parse_response(503, "token=secret").unwrap_err();
        assert_eq!(
            serde_json::to_value(error).unwrap(),
            serde_json::json!({"code":"httpStatus","detail":"503"})
        );
    }

    #[tokio::test]
    #[ignore = "run pnpm --filter folira picgo:verify-local"]
    async fn offline_picgo_http() {
        let dir = std::path::PathBuf::from(
            std::env::var_os("FOLIRA_PICGO_FIXTURE").expect("offline fixture"),
        );
        let port = std::env::var("FOLIRA_PICGO_FIXTURE_PORT")
            .unwrap()
            .parse()
            .unwrap();
        let secret = std::env::var("FOLIRA_PICGO_TEST_SECRET").expect("fixture secret");
        assert_eq!(secret.len(), 64);
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert("x-picgo-secret", secret.parse().unwrap());
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(UPLOAD_TIMEOUT)
            .default_headers(headers)
            .build()
            .unwrap();
        let url = format!("http://127.0.0.1:{port}");
        let image = dir.join("中文 路径.png");
        assert_eq!(
            upload_to(port, image.to_str().unwrap())
                .await
                .unwrap_err()
                .code,
            "authRequired"
        );
        let expected = "https://example.invalid/%E4%B8%AD%E6%96%87%20%E8%B7%AF%E5%BE%84.png";
        assert_eq!(
            upload_path(&client, &url, image.to_str().unwrap())
                .await
                .unwrap(),
            expected
        );
        let error = upload_path(&client, &url, dir.join("failure.png").to_str().unwrap())
            .await
            .unwrap_err();
        assert_eq!(error.code, "httpStatus");
        assert_eq!(
            upload_path(&client, &url, image.to_str().unwrap())
                .await
                .unwrap(),
            expected
        );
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
        let result = parse_response(
            200,
            r#"{"success":true,"result":"http://cdn.example.com/x.png"}"#,
        );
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
    fn success_false_does_not_echo_picgo_message() {
        let error = parse_response(
            200,
            r#"{"success":false,"message":"Invalid token, please re-login"}"#,
        )
        .unwrap_err();
        assert_eq!(error.code, "rejected");
        assert!(!error.detail.contains("Invalid token"));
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
