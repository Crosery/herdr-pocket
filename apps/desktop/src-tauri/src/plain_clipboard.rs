//! Plain text only. Never select a second large document on the WebKit UI thread.
use tauri::ipc::{InvokeBody, Request};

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
        use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
        use objc2_foundation::NSString;
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::Duration;
        // Serialize pasteboard writes with latest-wins superseding so rapid Cmd+C bursts never
        // reject with "clipboard busy" and fall back to slow WebKit execCommand("copy").
        static WRITER: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
        static LATEST_GEN: AtomicU64 = AtomicU64::new(0);
        let my_gen = LATEST_GEN.fetch_add(1, Ordering::AcqRel) + 1;
        let permit = tokio::time::timeout(
            Duration::from_millis(CLIPBOARD_LOCK_WAIT_MS),
            WRITER.acquire(),
        )
        .await
        .map_err(|_| "clipboard busy".to_owned())?
        .map_err(|_| "clipboard unavailable".to_owned())?;
        if LATEST_GEN.load(Ordering::Acquire) != my_gen {
            return Ok(true);
        }
        let owned = text.to_owned();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            if LATEST_GEN.load(Ordering::Acquire) != my_gen {
                return true;
            }
            objc2::rc::autoreleasepool(|_| {
                let string = NSString::from_str(&owned);
                let pb = NSPasteboard::generalPasteboard();
                pb.clearContents();
                // SAFETY: the system-provided constant is the public plain text type.
                unsafe { pb.setString_forType(&string, NSPasteboardTypeString) }
            })
        })
        .await
        .map_err(|_| "clipboard worker failed".into())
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
}
