// What both PicGo transports share: one request shape, one failure shape, and
// the source handling that turns a renderer payload into an absolute image
// path.
//
// `picgo.rs` posts that path to the PicGo desktop app's local HTTP API;
// `picgo_core.rs` hands it to the PicGo-Core CLI. Everything here is
// crate-internal — there is no `#[tauri::command]` in this module.

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use std::io::Write as _;
use std::path::Path;
use tauri::Manager;

/// Transparent 1x1 PNG — the smallest honest image for the "test upload" paths.
///
/// Embedded rather than shipped as a resource: a test upload must work in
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

/// One image to upload, from either transport.
///
/// Exactly one of `path`, `data_url` and `base64` is expected; the renderer
/// picks the transport when it builds the payload. `file_name` is required even
/// for a path upload because the data transports derive their temp file's
/// extension from it.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PicgoUploadRequest {
    /// Absolute path of an image already on disk.
    pub(crate) path: Option<String>,
    /// A `data:image/...;base64,...` URL, as pasted from the clipboard.
    pub(crate) data_url: Option<String>,
    /// Bare base64 image bytes for a File the renderer read itself.
    pub(crate) base64: Option<String>,
    /// Original file name; only its extension is used.
    pub(crate) file_name: String,
}

/// A failed upload as the renderer receives it.
///
/// The renderer maps the stable error code to a localized message.
/// Local diagnostics may contain provider credentials and paths. Only a
/// structured code and an explicitly constructed HTTP status may cross IPC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PicgoUploadError {
    pub(crate) code: String,
    #[serde(skip)]
    pub(crate) detail: String,
    #[serde(rename = "detail", skip_serializing_if = "Option::is_none")]
    status: Option<String>,
}

impl PicgoUploadError {
    pub(crate) fn http(status: u16) -> Self {
        let code = if matches!(status, 401 | 403) {
            "authRequired"
        } else {
            "httpStatus"
        };
        let mut error = Self::new(code, format!("HTTP {status}"));
        error.status = Some(status.to_string());
        error
    }

    pub(crate) fn new(code: &str, detail: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            detail: detail.into(),
            status: None,
        }
    }
}

/// A request for the embedded test image, shared by both "test upload" commands.
pub(crate) fn test_png_request() -> PicgoUploadRequest {
    PicgoUploadRequest {
        path: None,
        data_url: Some(format!(
            "data:image/png;base64,{}",
            STANDARD.encode(TEST_PNG)
        )),
        base64: None,
        file_name: "folira-test.png".to_string(),
    }
}

/// A resolved image source.
///
/// `_temp` is the decoded image when the caller sent bytes instead of a path;
/// it must outlive the request because dropping it deletes the file the
/// uploader is being asked to read.
#[derive(Debug)]
pub(crate) struct UploadSource {
    /// The exact string that names the image: the caller's path untouched, or
    /// the temp file's path.
    pub(crate) path: String,
    _temp: Option<tempfile::NamedTempFile>,
}

/// Resolve an upload request into a usable image path.
///
/// A renderer-supplied file path is re-authorized here: the renderer decides
/// what an image looks like, but an external uploader is handed the path
/// natively and must not become a confused deputy for arbitrary files. Bytes
/// (data URL/base64) are decoded into the app's own temp directory instead.
///
/// The returned source owns any temp file; callers keep it alive until the
/// bytes are no longer being read (HTTP response received, CLI process exited).
pub(crate) fn authorized_upload_source(
    app: &tauri::AppHandle,
    request: &PicgoUploadRequest,
) -> Result<UploadSource, PicgoUploadError> {
    let temp_parent = temp_dir_for_app(app);
    let mut source = resolve_source_in(request, temp_parent.as_deref())?;
    if source._temp.is_none() {
        let access = app.state::<super::image_access::ImageAccess>();
        authorize_source_path(&access, &mut source)?;
    }
    Ok(source)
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

/// Rewrite a path source to the canonical path that was actually authorized.
fn authorize_source_path(
    access: &super::image_access::ImageAccess,
    source: &mut UploadSource,
) -> Result<(), PicgoUploadError> {
    let Some(canonical) = access.allowed_upload_path(Path::new(&source.path)) else {
        return Err(PicgoUploadError::new(
            "rejected",
            format!(
                "image path is outside the opened document, project, configured image folder or explicit selection: {}",
                source.path
            ),
        ));
    };
    // Send the path that was authorized, not the renderer's alternate spelling,
    // so the uploader cannot be redirected after the check.
    source.path = canonical.to_string_lossy().into_owned();
    Ok(())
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
    // An external uploader resolves a relative path against its own working
    // directory, not the document's, so a relative path would upload the wrong
    // file or fail with a confusing error.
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

/// An uploaded image must be reachable as an absolute http(s) URL: that is the
/// only thing that can become an image source in the document. A file path or
/// an error page fails here rather than being written as a broken `![]()`.
pub(crate) fn validate_url(candidate: &str) -> Result<String, PicgoUploadError> {
    let parsed = reqwest::Url::parse(candidate).map_err(|error| {
        PicgoUploadError::new(
            "invalidUrl",
            format!("the uploader returned a URL that cannot be parsed ({error}): {candidate}"),
        )
    })?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(PicgoUploadError::new(
            "invalidUrl",
            format!("the uploader returned a non-HTTP image URL: {candidate}"),
        ));
    }
    Ok(candidate.to_string())
}

/// First 200 characters of provider output, for an error's `detail`.
pub(crate) fn excerpt(text: &str) -> String {
    let mut chars = text.chars();
    let mut snippet: String = chars.by_ref().take(200).collect();
    if chars.next().is_some() {
        snippet.push('…');
    }
    snippet
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn untrusted_diagnostics_never_cross_ipc() {
        let secret = "https://name:secret@cdn.invalid/img?signature=test /private/path";
        for code in [
            "httpStatus",
            "coreExit",
            "invalidUrl",
            "rejected",
            "coreNetwork",
        ] {
            let error = PicgoUploadError::new(code, secret);
            assert_eq!(
                serde_json::to_value(error).unwrap(),
                serde_json::json!({"code":code})
            );
        }
        assert_eq!(
            validate_url(secret.split_whitespace().next().unwrap()).unwrap(),
            secret.split_whitespace().next().unwrap()
        );
    }

    fn scratch_dir() -> PathBuf {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("picgo-test-tmp");
        std::fs::create_dir_all(&dir).expect("create the picgo test scratch directory");
        dir
    }

    /// A fresh directory for one test, removed first so reruns start clean.
    fn named_scratch(name: &str) -> PathBuf {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("picgo-shared-test-tmp")
            .join(name);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create a scratch directory");
        dir
    }

    #[test]
    fn embedded_test_image_is_a_1x1_png() {
        assert_eq!(&TEST_PNG[..8], b"\x89PNG\r\n\x1a\n");
        assert_eq!(&TEST_PNG[12..16], b"IHDR");
        let width = u32::from_be_bytes(TEST_PNG[16..20].try_into().unwrap());
        let height = u32::from_be_bytes(TEST_PNG[20..24].try_into().unwrap());
        assert_eq!((width, height), (1, 1));
        // The constant is what the commands base64-encode; round-tripping keeps
        // any typo in the byte list from turning into a broken upload.
        assert_eq!(
            STANDARD.decode(STANDARD.encode(TEST_PNG)).unwrap(),
            TEST_PNG
        );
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
        assert!(
            !Path::new(&temp_path).exists(),
            "temp file is deleted on drop"
        );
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
        let error = resolve_source_in(&request, None).unwrap_err();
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
        let error = resolve_source_in(&request, None).unwrap_err();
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
        let error = resolve_source_in(&request, None).unwrap_err();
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
        let source = resolve_source_in(&request, None).expect("absolute path resolves");
        assert_eq!(source.path, expected);
        assert!(source._temp.is_none());
    }

    #[test]
    fn only_images_under_an_authorized_directory_are_accepted() {
        let dir = named_scratch("authorize");
        let docs = dir.join("docs");
        let elsewhere = dir.join("elsewhere");
        std::fs::create_dir_all(&docs).unwrap();
        std::fs::create_dir_all(&elsewhere).unwrap();
        let document = docs.join("note.md");
        std::fs::write(&document, b"# note").unwrap();
        let inside = docs.join("photo.png");
        std::fs::write(&inside, [1u8]).unwrap();
        let outside = elsewhere.join("photo.png");
        std::fs::write(&outside, [1u8]).unwrap();

        let access = crate::commands::image_access::ImageAccess::default();
        access.authorize_document(document.to_string_lossy().as_ref());

        let mut allowed = UploadSource {
            path: inside.to_string_lossy().into_owned(),
            _temp: None,
        };
        authorize_source_path(&access, &mut allowed).expect("image beside the document is allowed");
        assert_eq!(
            Path::new(&allowed.path),
            std::fs::canonicalize(&inside).unwrap()
        );

        let mut rejected = UploadSource {
            path: outside.to_string_lossy().into_owned(),
            _temp: None,
        };
        let error = authorize_source_path(&access, &mut rejected).unwrap_err();
        assert_eq!(error.code, "rejected");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
