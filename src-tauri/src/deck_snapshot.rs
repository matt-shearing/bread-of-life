//! The XENEON Edge deck card's files (see src/lib/deckBridge.ts and scripts/bol-deck.py).
//!
//! The webview builds both documents; this only puts them in
//! `${XDG_STATE_HOME:-~/.local/state}/bread-of-life/`: `deck-source.json` first, then
//! `deck.json`, each written to a temporary file and renamed into place (mode 0600, in a
//! 0700 directory), so a reader never sees half a file. The paths are fixed here; the
//! webview cannot choose where to write.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

/// A source is a few weeks of verses plus memory due times: tens of KiB. Anything far
/// larger is a bug, refused rather than written.
const MAX_BYTES: usize = 1024 * 1024;

/// Monotonic suffix so concurrent `write_deck_snapshot` IPC calls never share a temp file.
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Serializes the entire `deck-source.json` + `deck.json` pair write so concurrent IPC
/// callers can never interleave a mismatched pair on disk.
static WRITE_LOCK: Mutex<()> = Mutex::new(());

fn state_dir() -> PathBuf {
    let base = std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/state")))
        .unwrap_or_else(std::env::temp_dir);
    base.join("bread-of-life")
}

fn atomic_write(dir: &Path, name: &str, bytes: &[u8]) -> std::io::Result<()> {
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = dir.join(format!(".{name}.{}.{seq}.tmp", std::process::id()));
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(&tmp)?;
    let result = (|| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            f.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, dir.join(name))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

fn check(name: &str, body: &str) -> Result<(), String> {
    if body.len() > MAX_BYTES {
        return Err(format!("{name} is {} bytes, over the {MAX_BYTES}-byte limit", body.len()));
    }
    serde_json::from_str::<serde_json::Value>(body)
        .map(|_| ())
        .map_err(|e| format!("{name} is not JSON: {e}"))
}

fn write_pair_to_dir(dir: &Path, source: &str, deck: &str) -> Result<(), String> {
    if !source.is_empty() {
        check("deck-source.json", source)?;
    }
    if !deck.is_empty() {
        check("deck.json", deck)?;
    }
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    if !source.is_empty() {
        atomic_write(dir, "deck-source.json", source.as_bytes())
            .map_err(|e| format!("deck-source.json: {e}"))?;
    }
    if !deck.is_empty() {
        atomic_write(dir, "deck.json", deck.as_bytes())
            .map_err(|e| format!("deck.json: {e}"))?;
    }
    Ok(())
}

/// Write the deck card's source and its rendered view. Either may be empty to leave it as is.
#[tauri::command]
pub async fn write_deck_snapshot(source: String, deck: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = state_dir();
        write_pair_to_dir(&dir, &source, &deck)
    })
    .await
    .map_err(|e| format!("deck snapshot task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_write_creates_private_file_and_replaces_target() {
        let dir = std::env::temp_dir().join(format!("bol-deck-snap-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        atomic_write(&dir, "deck.json", br#"{"v":1}"#).unwrap();
        let target = dir.join("deck.json");
        assert_eq!(fs::read_to_string(&target).unwrap(), r#"{"v":1}"#);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&target).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        atomic_write(&dir, "deck.json", br#"{"v":2}"#).unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), r#"{"v":2}"#);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_pair_writes_never_interleave_mismatched_files() {
        let dir = std::env::temp_dir().join(format!(
            "bol-deck-snap-pair-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        std::thread::scope(|s| {
            for i in 0..8 {
                let d = dir.clone();
                s.spawn(move || {
                    for j in 0..10 {
                        let tag = i * 100 + j;
                        let src = format!(r#"{{"tag":{tag}}}"#);
                        let deck = format!(r#"{{"tag":{tag}}}"#);
                        write_pair_to_dir(&d, &src, &deck).unwrap();
                    }
                });
            }
        });

        let src = fs::read_to_string(dir.join("deck-source.json")).unwrap();
        let deck = fs::read_to_string(dir.join("deck.json")).unwrap();
        assert_eq!(src, deck, "final deck-source.json and deck.json must match");
        let _ = fs::remove_dir_all(&dir);
    }
}
