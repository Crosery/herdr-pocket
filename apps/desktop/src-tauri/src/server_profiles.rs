//! Atomic `0600` persistence for desktop multi-server profiles (`server-profiles.json`).
//! Keeps viewer bearer tokens strictly out of WebKit/WebView2 `localStorage`.

use std::fs;
use std::path::{Path, PathBuf};
use tauri::Manager;

const MAX_PROFILES_BYTES: usize = 2 * 1024 * 1024;

fn profiles_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("server-profiles.json"))
}

fn load_from_path(path: &Path) -> Option<String> {
    fs::read_to_string(path).ok().filter(|s| !s.trim().is_empty())
}

fn save_to_path(path: &Path, payload: &str) -> Result<(), String> {
    if payload.len() > MAX_PROFILES_BYTES {
        return Err("server profiles payload too large".into());
    }
    crate::config::write_atomic(path, payload.as_bytes()).map_err(|e| e.to_string())
}

fn clear_at_path(path: &Path) -> Result<(), String> {
    if path.exists() {
        fs::remove_file(path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn load_server_profiles(app: tauri::AppHandle) -> Option<String> {
    let path = profiles_path(&app).ok()?;
    load_from_path(&path)
}

#[tauri::command]
pub fn save_server_profiles(app: tauri::AppHandle, payload: String) -> Result<(), String> {
    let path = profiles_path(&app)?;
    save_to_path(&path, &payload)
}

#[tauri::command]
pub fn clear_server_profiles(app: tauri::AppHandle) -> Result<(), String> {
    let path = profiles_path(&app)?;
    clear_at_path(&path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn roundtrips_and_clears_atomically_with_owner_only_permissions() {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("atmamis-srv-prof-{nonce}"));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("server-profiles.json");
        let sample = r#"{"profiles":[{"server":"https://pocket.example.com"}],"pendingOffline":[]}"#;

        save_to_path(&path, sample).unwrap();
        assert_eq!(load_from_path(&path).as_deref(), Some(sample));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        clear_at_path(&path).unwrap();
        assert_eq!(load_from_path(&path), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_oversized_payload() {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let path = std::env::temp_dir().join(format!("atmamis-srv-prof-big-{nonce}.json"));
        let oversized = "x".repeat(MAX_PROFILES_BYTES + 1);
        assert!(save_to_path(&path, &oversized).is_err());
        assert!(!path.exists());
    }
}
