//! A screenshot tool may replace the same source path on every capture.
//! Hash exactly the bytes staged for this insertion, without sending them
//! through JSON or opening the source a second time for the copy.

use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

fn copy_and_hash(mut source: File, mut out: impl Write) -> io::Result<String> {
    let mut hash = Sha256::new();
    let mut buf = [0u8; 32 * 1024];
    loop {
        let len = source.read(&mut buf)?;
        if len == 0 {
            break;
        }
        out.write_all(&buf[..len])?;
        hash.update(&buf[..len]);
    }
    Ok(format!("{:x}", hash.finalize()))
}

fn store_image(source: &Path, directory: &Path) -> io::Result<PathBuf> {
    let resolved = fs::canonicalize(source)?;
    if !super::paths::is_image_path(&resolved) || !super::paths::is_image_path(source) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected an image file",
        ));
    }
    let input = File::open(resolved)?;
    let mut staged = tempfile::NamedTempFile::new_in(directory)?;
    let digest = copy_and_hash(input, &mut staged)?;
    let mut dest = directory.join(&digest);
    dest.set_extension(source.extension().unwrap_or_default());
    match staged.persist_noclobber(&dest) {
        Ok(_) => Ok(dest),
        Err(err) if err.error.kind() == io::ErrorKind::AlreadyExists => {
            // Reuse a concurrent insertion, but never overwrite or silently use
            // an edited attachment that happens to have the expected name.
            if fs::symlink_metadata(&dest)?.is_file()
                && copy_and_hash(File::open(&dest)?, io::sink())? == digest
            {
                Ok(dest)
            } else {
                Err(err.error)
            }
        }
        Err(err) => Err(err.error),
    }
}

#[tauri::command]
pub async fn copy_image_attachment(src: String, directory: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        store_image(Path::new(&src), Path::new(&directory))
            .map(|path| path.to_string_lossy().into_owned())
            .map_err(|err| err.to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_capture_preserves_both_attachments_and_deduplicates_equal_bytes() {
        let temp = crate::commands::test_dir();
        let src = temp.path().join("截图.png");
        let dir = temp.path().join("assets");
        fs::create_dir(&dir).unwrap();
        let first = vec![0x42; 65000];
        fs::write(&src, &first).unwrap();
        let a = store_image(&src, &dir).unwrap();
        fs::write(&src, b"next capture").unwrap();
        let b = store_image(&src, &dir).unwrap();
        assert_ne!(a, b);
        assert_eq!(fs::read(&a).unwrap(), first);
        assert_eq!(fs::read(&b).unwrap(), b"next capture");
        assert_eq!(store_image(&src, &dir).unwrap(), b);
        fs::write(&b, b"manual edit").unwrap();
        assert!(store_image(&src, &dir).is_err());
        assert_eq!(fs::read(&b).unwrap(), b"manual edit");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
    }
}
