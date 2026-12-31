//! Persistent native storage for Desktop Tea House identity keys & vault sync keys.
//! Atomic `0600` writes to `~/.config/atmamis/tea-keys.json` (with legacy fallback) with symlink defense on POSIX
//! (`O_NOFOLLOW` + `symlink_metadata`) and Windows (`symlink_metadata().file_type().is_symlink()`).

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

const FILE_NAME: &str = "tea-keys.json";
const MAX_FILE_BYTES: u64 = 256 * 1024;
const MAX_ENTRIES: usize = 256;
const MAX_KEY_LEN: usize = 256;
const MAX_VALUE_LEN: usize = 16 * 1024;
static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Default, Serialize, Deserialize)]
struct TeaKeysFile { version: u32, entries: BTreeMap<String, String> }

fn write_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn default_path() -> Result<PathBuf, String> {
    crate::hostd_config_dir().map(|d| d.join(FILE_NAME)).ok_or_else(|| "cannot resolve Atmamis config directory".to_string())
}

fn reject_symlink(p: &Path) -> Result<(), String> {
    match fs::symlink_metadata(p) {
        Ok(meta) if meta.file_type().is_symlink() => Err(format!("refusing symlink path: {}", p.display())),
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("symlink_metadata failed: {e}")),
    }
}

fn read_store_at(path: &Path) -> Result<TeaKeysFile, String> {
    if let Some(parent) = path.parent() { reject_symlink(parent)?; }
    reject_symlink(path)?;
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    { use std::os::unix::fs::OpenOptionsExt; opts.custom_flags(libc::O_NOFOLLOW); }
    let mut file = match opts.open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(TeaKeysFile { version: 1, entries: BTreeMap::new() }),
        Err(e) => return Err(format!("failed to open tea-keys.json: {e}")),
    };
    let meta = file.metadata().map_err(|e| format!("metadata error: {e}"))?;
    if !meta.is_file() { return Err("tea-keys.json is not a regular file".to_string()); }
    if meta.len() > MAX_FILE_BYTES { return Err("tea-keys.json exceeds size limit".to_string()); }
    let mut raw = String::new();
    file.read_to_string(&mut raw).map_err(|e| format!("read error: {e}"))?;
    if raw.trim().is_empty() { return Ok(TeaKeysFile { version: 1, entries: BTreeMap::new() }); }
    serde_json::from_str::<TeaKeysFile>(&raw).map_err(|e| format!("corrupt tea-keys.json (refusing overwrite): {e}"))
}

fn write_store_atomic(path: &Path, data: &TeaKeysFile) -> Result<(), String> {
    let dir = path.parent().ok_or_else(|| "missing parent directory".to_string())?;
    reject_symlink(dir)?;
    if !dir.exists() {
        fs::create_dir_all(dir).map_err(|e| format!("create_dir_all failed: {e}"))?;
        #[cfg(unix)]
        { use std::os::unix::fs::PermissionsExt; let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700)); }
    }
    reject_symlink(dir)?;
    reject_symlink(path)?;
    let bytes = serde_json::to_vec_pretty(data).map_err(|e| format!("serialize error: {e}"))?;
    if bytes.len() as u64 > MAX_FILE_BYTES { return Err("tea-keys.json exceeds 256 KiB size limit".to_string()); }
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0);
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = dir.join(format!(".{}.{}-{nanos}-{seq}.tmp", FILE_NAME, std::process::id()));
    reject_symlink(&tmp)?;
    let res = (|| -> Result<(), String> {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        { use std::os::unix::fs::OpenOptionsExt; opts.mode(0o600).custom_flags(libc::O_NOFOLLOW); }
        let mut f = opts.open(&tmp).map_err(|e| format!("create tmp failed: {e}"))?;
        f.write_all(&bytes).map_err(|e| format!("write tmp failed: {e}"))?;
        f.sync_all().map_err(|e| format!("sync tmp failed: {e}"))?;
        drop(f);
        reject_symlink(path)?;
        fs::rename(&tmp, path).map_err(|e| format!("atomic rename failed: {e}"))
    })();
    if res.is_err() { let _ = fs::remove_file(&tmp); }
    res
}

fn validate_key(key: &str) -> Result<(), String> {
    if key.is_empty() || key.len() > MAX_KEY_LEN || key.contains('\0') { return Err("invalid tea key name".to_string()); }
    Ok(())
}

pub(crate) fn read_key_at(path: &Path, key: &str) -> Result<Option<String>, String> {
    validate_key(key)?;
    let _guard = write_lock().lock().map_err(|_| "tea keys lock poisoned".to_string())?;
    Ok(read_store_at(path)?.entries.remove(key))
}

pub(crate) fn write_key_at(path: &Path, key: &str, value: &str) -> Result<(), String> {
    validate_key(key)?;
    if value.len() > MAX_VALUE_LEN { return Err("tea key value exceeds maximum size".to_string()); }
    let _guard = write_lock().lock().map_err(|_| "tea keys lock poisoned".to_string())?;
    let mut store = read_store_at(path)?;
    if !store.entries.contains_key(key) && store.entries.len() >= MAX_ENTRIES { return Err("tea-keys.json entry cap reached".to_string()); }
    store.version = 1;
    store.entries.insert(key.to_string(), value.to_string());
    write_store_atomic(path, &store)
}

pub(crate) fn remove_key_at(path: &Path, key: &str) -> Result<(), String> {
    validate_key(key)?;
    let _guard = write_lock().lock().map_err(|_| "tea keys lock poisoned".to_string())?;
    let mut store = read_store_at(path)?;
    if store.entries.remove(key).is_some() { write_store_atomic(path, &store)?; }
    Ok(())
}

#[tauri::command]
pub fn tea_keys_read(key: String) -> Result<Option<String>, String> { read_key_at(&default_path()?, &key) }
#[tauri::command]
pub fn tea_keys_write(key: String, value: String) -> Result<(), String> { write_key_at(&default_path()?, &key, &value) }
#[tauri::command]
pub fn tea_keys_remove(key: String) -> Result<(), String> { remove_key_at(&default_path()?, &key) }

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_keys_path(tag: &str) -> (PathBuf, PathBuf) {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("hp-tea-keys-{tag}-{}-{nanos}-{seq}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        (dir.clone(), dir.join(FILE_NAME))
    }

    #[test]
    fn roundtrip_and_atomic_multi_key_persistence() {
        let (dir, p) = temp_keys_path("roundtrip");
        assert_eq!(read_key_at(&p, "vault::demo").unwrap(), None);
        write_key_at(&p, "vault::demo", "secret_key_alpha_12345678").unwrap();
        write_key_at(&p, "id::demo", "{\"identityId\":\"tea_123\"}").unwrap();
        assert_eq!(read_key_at(&p, "vault::demo").unwrap().as_deref(), Some("secret_key_alpha_12345678"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        }
        remove_key_at(&p, "vault::demo").unwrap();
        assert_eq!(read_key_at(&p, "vault::demo").unwrap(), None);
        assert_eq!(read_key_at(&p, "id::demo").unwrap().as_deref(), Some("{\"identityId\":\"tea_123\"}"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_oversized_file_without_self_lockout_and_handles_concurrent_writes() {
        let (dir, p) = temp_keys_path("oversize");
        write_key_at(&p, "keep", "alive_secret").unwrap();
        let chunk = "x".repeat(15 * 1024);
        let mut rejected = false;
        for i in 0..24 {
            if write_key_at(&p, &format!("blob_{i}"), &chunk).is_err() { rejected = true; break; }
        }
        assert!(rejected, "must reject write that would exceed 256 KiB cap");
        assert_eq!(read_key_at(&p, "keep").unwrap().as_deref(), Some("alive_secret"));

        let (dir2, p2) = temp_keys_path("concurrent");
        let handles: Vec<_> = (0..8).map(|i| {
            let p_clone = p2.clone();
            std::thread::spawn(move || write_key_at(&p_clone, &format!("t_{i}"), &format!("v_{i}")).unwrap())
        }).collect();
        for h in handles { h.join().unwrap(); }
        for i in 0..8 { assert_eq!(read_key_at(&p2, &format!("t_{i}")).unwrap().as_deref(), Some(format!("v_{i}").as_str())); }
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&dir2);
    }

    #[test]
    fn refuses_corrupt_json_without_overwriting() {
        let (dir, p) = temp_keys_path("corrupt");
        fs::write(&p, "{not valid json").unwrap();
        assert!(read_key_at(&p, "k").is_err());
        assert!(write_key_at(&p, "k", "v").is_err());
        assert_eq!(fs::read_to_string(&p).unwrap(), "{not valid json");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_escape_on_read_and_write() {
        use std::os::unix::fs::symlink;
        let (dir, p) = temp_keys_path("symlink");
        let target = dir.join("outside.json");
        fs::write(&target, "{\"version\":1,\"entries\":{\"k\":\"stolen\"}}").unwrap();
        symlink(&target, &p).unwrap();
        assert!(read_key_at(&p, "k").is_err());
        assert!(write_key_at(&p, "k", "overwrite").is_err());
        assert!(fs::read_to_string(&target).unwrap().contains("stolen"));
        let _ = fs::remove_dir_all(&dir);
    }
}
