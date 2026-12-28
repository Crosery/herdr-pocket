//! Plain text only. Never select a second large document on the WebKit UI thread.
use tauri::ipc::{InvokeBody, Request};

#[cfg(target_os = "macos")]
pub(crate) mod macos;

// The legacy dictation inserter isn't enabled in the call runtime. Keep its OS boundary
// type-checked on Mac so it can't silently drift back to unsafe clipboard access.
#[cfg(all(target_os = "macos", test))]
#[allow(dead_code)]
#[path = "voice/insert.rs"]
mod legacy_insert;

#[cfg(any(target_os = "macos", test))]
use std::sync::atomic::{AtomicU64, Ordering};

#[cfg(target_os = "macos")]
static LATEST_GEN: AtomicU64 = AtomicU64::new(0);

#[cfg(any(target_os = "macos", test))]
fn if_current(latest: &AtomicU64, generation: u64, write: impl FnOnce() -> bool) -> bool {
    // Superseded requests must succeed silently: a failure retries through the webview.
    latest.load(Ordering::Acquire) != generation || write()
}

// Keep the one clipboard job within the desktop's 16 MiB transient buffer budget.
const MAX_CLIPBOARD_BYTES: usize = 16 * 1024 * 1024;
#[cfg(target_os = "macos")]
const CLIPBOARD_LOCK_WAIT_MS: u64 = 1_500;

fn clipboard_text<'a>(label: &str, body: &'a InvokeBody) -> Result<&'a str, String> {
    if label != "main" {
        return Err("clipboard is only available to the main window".into());
    }
    let InvokeBody::Raw(bytes) = body else {
        return Err("expected raw UTF-8 clipboard data".into());
    };
    if bytes.len() > MAX_CLIPBOARD_BYTES {
        return Err("clipboard data too large".into());
    }
    std::str::from_utf8(bytes).map_err(|_| "invalid UTF-8".into())
}

#[tauri::command]
pub async fn write_plain_clipboard(
    webview: tauri::Webview,
    request: Request<'_>,
) -> Result<bool, String> {
    let text = clipboard_text(webview.label(), request.body())?;
    #[cfg(target_os = "macos")]
    {
        use std::time::Duration;
        // Don't queue multiple large copies on the event loop. Only the newest waiting
        // generation owns a transfer buffer; recheck at the actual main-thread write.
        static WRITER: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
        let generation = LATEST_GEN.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
        let lock = tokio::time::timeout(
            Duration::from_millis(CLIPBOARD_LOCK_WAIT_MS),
            WRITER.acquire(),
        )
        .await;
        if LATEST_GEN.load(Ordering::Acquire) != generation {
            return Ok(true);
        }
        let permit = lock
            .map_err(|_| "clipboard busy".to_owned())?
            .map_err(|_| "clipboard unavailable".to_owned())?;
        let owned = text.to_owned();
        macos::perform(move |lane| {
            let _permit = permit;
            if_current(&LATEST_GEN, generation, || lane.set_text(&owned).is_some())
        })
        .await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = text;
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn raw_unicode_is_bounded_and_only_accepted_from_the_main_window() {
        let source = "<html>日历\r\n\0🗓</html>".repeat(12_000);
        let body = InvokeBody::Raw(source.as_bytes().to_vec());
        assert_eq!(clipboard_text("main", &body).unwrap(), source);
        assert!(clipboard_text("preview", &body).is_err());
        assert!(clipboard_text("main", &InvokeBody::Raw(vec![0xff])).is_err());
        assert!(
            clipboard_text("main", &InvokeBody::Raw(vec![0; MAX_CLIPBOARD_BYTES + 1])).is_err()
        );
        assert!(clipboard_text("main", &InvokeBody::Json(serde_json::Value::Null)).is_err());
    }

    #[test]
    fn a_queued_copy_that_loses_ownership_does_not_write_or_request_fallback() {
        let latest = AtomicU64::new(0);
        let next = || latest.fetch_add(1, Ordering::AcqRel) + 1;
        let first = next();
        let last = next();
        let mut writes = Vec::new();
        for generation in [last, first] {
            assert!(if_current(&latest, generation, || {
                writes.push(generation);
                true
            }));
        }
        assert_eq!(writes, [last]);
        assert!(!if_current(&latest, last, || false));
    }

    #[test]
    fn utf8_limit_is_inclusive_and_counted_in_bytes() {
        let exact = InvokeBody::Raw("é".repeat(MAX_CLIPBOARD_BYTES / 2).into_bytes());
        assert_eq!(
            clipboard_text("main", &exact).unwrap().len(),
            MAX_CLIPBOARD_BYTES
        );
    }
}
