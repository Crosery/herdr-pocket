//! Uploads queued log lines to the relay (POST /v1/logs with the device token),
//! every minute and when the app quits, like apps/mobile/src/lib/applog.ts.

use crate::logging;
use crate::net;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Mutex as StdMutex, OnceLock};
use std::time::Duration;
use tauri::AppHandle;
use tokio::sync::{Mutex, Notify};

/// Coalescing delay once info-level logs enter an empty queue while the window is visible.
const COALESCE_VISIBLE: Duration = Duration::from_secs(5);
/// Longer coalescing delay when logs arrive while the main window is hidden.
const COALESCE_HIDDEN: Duration = Duration::from_secs(30);
/// Retry backoff when an upload attempt fails and leaves queued lines behind.
const RETRY_BACKOFF: Duration = Duration::from_secs(15);
const BATCH: usize = 300;

/// An older relay without /v1/logs: stop until the app restarts.
static UNSUPPORTED: AtomicBool = AtomicBool::new(false);
/// True when a caller requested an immediate flush (Warn/Error log or window hidden).
static URGENT: AtomicBool = AtomicBool::new(false);
/// Adaptive batch limit that shrinks on HTTP 413 payload-too-large responses.
static ACTIVE_BATCH: AtomicUsize = AtomicUsize::new(BATCH);

fn last_dest() -> &'static StdMutex<String> {
    static D: OnceLock<StdMutex<String>> = OnceLock::new();
    D.get_or_init(|| StdMutex::new(String::new()))
}

fn wake() -> &'static Notify {
    static N: OnceLock<Notify> = OnceLock::new();
    N.get_or_init(Notify::new)
}

fn busy() -> &'static Mutex<()> {
    static M: OnceLock<Mutex<()>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(()))
}

/// Wakes the idle uploader after info-level logs transition the queue from empty -> non-empty,
/// allowing a short coalesce window before sending (0 timer wakeups when queue is empty).
pub fn notify_queued() {
    wake().notify_one();
}

/// Asks the background task to upload immediately (Warn/Error log or window hidden).
pub fn upload_soon() {
    URGENT.store(true, Ordering::Release);
    wake().notify_one();
}

/// Resolves the next wait duration for the event-driven uploader:
/// - `None` when no upload is needed (park indefinitely on `Notify` -> 0 idle wakeups/s).
/// - `Some(ZERO)` when an urgent flush was requested.
/// - `Some(delay)` to batch bursty info logs or back off after a failed attempt.
pub(crate) fn next_upload_delay(
    queue_len: usize,
    upload_enabled: bool,
    unsupported: bool,
    urgent: bool,
    window_visible: bool,
    last_failed: bool,
) -> Option<Duration> {
    if unsupported || !upload_enabled || queue_len == 0 {
        return None;
    }
    if urgent {
        return Some(Duration::ZERO);
    }
    if last_failed {
        return Some(RETRY_BACKOFF);
    }
    Some(if window_visible {
        COALESCE_VISIBLE
    } else {
        COALESCE_HIDDEN
    })
}

pub fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut last_failed = false;
        loop {
            let urgent = URGENT.swap(false, Ordering::AcqRel);
            let delay = next_upload_delay(
                logging::relay_queue_len(),
                logging::upload_enabled(),
                UNSUPPORTED.load(Ordering::Relaxed),
                urgent,
                crate::resources::window_visible(),
                last_failed,
            );
            match delay {
                None => {
                    // Queue is empty (or uploads disabled): sleep indefinitely on Notify with 0 timer wakeups.
                    wake().notified().await;
                    continue;
                }
                Some(d) if !d.is_zero() => {
                    tokio::select! {
                        _ = tokio::time::sleep(d) => {}
                        _ = wake().notified() => {
                            // If a non-urgent notify arrived while coalescing, keep waiting unless urgent.
                            if !URGENT.swap(false, Ordering::AcqRel) && last_failed {
                                continue;
                            }
                        }
                    }
                }
                Some(_) => {}
            }
            let before = logging::relay_queue_len();
            let sent = upload(&app).await;
            let after = logging::relay_queue_len();
            last_failed = before > 0 && sent == 0 && after > 0;
        }
    });
}

/// Sends everything queued; returns how many lines the relay kept.
pub async fn upload(app: &AppHandle) -> usize {
    if UNSUPPORTED.load(Ordering::Relaxed)
        || !logging::upload_enabled()
        || logging::relay_queue_len() == 0
    {
        return 0;
    }
    let _guard = busy().lock().await;
    let Some(session) = crate::read_session(app) else {
        return 0;
    };
    if session.server == net::DEMO_SERVER || session.token.is_empty() {
        // The demo has no relay to keep lines: the newest are enough.
        logging::trim_relay_queue(BATCH);
        return 0;
    }
    let base = net::server_base(&session.server);
    if let Ok(mut prev) = last_dest().lock() {
        if !prev.is_empty() && *prev != base {
            // Server destination changed: never leak previous-server queued lines to a new server.
            logging::clear_relay_queue();
            UNSUPPORTED.store(false, Ordering::Relaxed);
            ACTIVE_BATCH.store(BATCH, Ordering::Relaxed);
        }
        *prev = base.clone();
    }
    let url = format!("{base}/v1/logs");
    let mut stored = 0usize;
    loop {
        let limit = ACTIVE_BATCH.load(Ordering::Relaxed).clamp(1, BATCH);
        let batch = logging::take_relay_batch(limit);
        if batch.is_empty() {
            break;
        }
        let res = net::client()
            .post(&url)
            .bearer_auth(&session.token)
            .timeout(Duration::from_secs(15))
            .json(&serde_json::json!({ "entries": batch }))
            .send()
            .await;
        match res {
            Ok(r) if r.status().is_success() => {
                let acked = r
                    .json::<serde_json::Value>()
                    .await
                    .ok()
                    .and_then(|v| v.get("stored").and_then(|s| s.as_u64()))
                    .map(|n| n as usize);
                match acked {
                    Some(0) => {
                        // Server reported 0 rows stored on 200: treat as unstored and retry later.
                        logging::requeue(batch);
                        break;
                    }
                    Some(n) if n < batch.len() => {
                        stored += n;
                        logging::requeue(batch[n..].to_vec());
                        break;
                    }
                    Some(n) => stored += n.min(batch.len()),
                    None => stored += batch.len(),
                }
            }
            Ok(r) if r.status().as_u16() == 404 => {
                UNSUPPORTED.store(true, Ordering::Relaxed);
                logging::requeue(batch);
                break;
            }
            Ok(r) if r.status().as_u16() == 413 && batch.len() > 1 => {
                ACTIVE_BATCH.store((batch.len() / 2).max(1), Ordering::Relaxed);
                logging::requeue(batch);
                continue;
            }
            // 429 rate-limit, 408 timeout, 401/403 auth pause, 5xx & network errors: requeue without dropping.
            Ok(r) if r.status().is_server_error()
                || r.status().as_u16() == 429
                || r.status().as_u16() == 408
                || r.status().as_u16() == 401
                || r.status().as_u16() == 403 =>
            {
                if r.status().as_u16() == 429 {
                    logging::record_relay_rate_limit();
                }
                logging::requeue(batch);
                break;
            }
            Ok(_) => {
                logging::record_relay_dropped(batch.len());
                break;
            }
            Err(_) => {
                logging::requeue(batch);
                break;
            }
        }
    }
    stored
}

/// Runs `job` on its own thread and waits at most `limit` for the result.
///
/// The caller is never held longer than `limit`, even if `job` never returns (the helper
/// thread is then left behind and ends with the process).
pub(crate) fn run_bounded<T: Send + 'static>(
    name: &str,
    limit: Duration,
    job: impl FnOnce() -> T + Send + 'static,
) -> Option<T> {
    let (tx, rx) = std::sync::mpsc::sync_channel::<T>(1);
    std::thread::Builder::new()
        .name(name.to_string())
        .spawn(move || {
            let _ = crate::qos::set_current_thread_qos(crate::qos::QosClass::Background);
            let _ = tx.send(job());
        })
        .ok()?;
    rx.recv_timeout(limit).ok()
}

/// Last upload on quit, bounded so quitting never hangs.
///
/// This runs on the main thread inside `applicationWillTerminate` (Cmd+Q, Dock > Quit, and the
/// "Quit & Reopen" macOS shows after Input Monitoring is switched on). Blocking the main thread
/// on the shared async runtime deadlocked there: a runtime worker was answering an IPC call
/// through WebKit, which waits for the main run loop, so no worker drove the timer and
/// `tokio::time::timeout` never fired. The upload now runs on a helper thread and the main
/// thread only waits on a plain channel with a hard deadline.
pub fn upload_blocking(app: &AppHandle, limit: Duration) {
    let app = app.clone();
    let finished = run_bounded("pocket-log-upload", limit, move || {
        tauri::async_runtime::block_on(async move { tokio::time::timeout(limit, upload(&app)).await })
    });
    if finished.is_none() {
        logging::warn(
            "log",
            "log upload skipped at quit",
            serde_json::json!({ "limitMs": limit.as_millis() as u64 }),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::run_bounded;
    use std::time::{Duration, Instant};

    #[test]
    fn run_bounded_returns_the_result_of_a_quick_job() {
        assert_eq!(
            run_bounded("t-quick", Duration::from_secs(2), || 7),
            Some(7)
        );
    }

    #[test]
    fn run_bounded_gives_up_on_a_job_that_never_finishes() {
        let started = Instant::now();
        let out = run_bounded("t-stuck", Duration::from_millis(150), || {
            // Stands in for an upload whose runtime can no longer make progress.
            std::thread::park();
            1
        });
        assert_eq!(out, None);
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "caller waited {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn run_bounded_does_not_hold_the_caller_while_the_job_waits_for_it() {
        // The quit deadlock in miniature: the job needs the caller's thread, which is waiting.
        let (need_tx, need_rx) = std::sync::mpsc::channel::<()>();
        let started = Instant::now();
        let out = run_bounded("t-cycle", Duration::from_millis(150), move || {
            let _ = need_rx.recv();
            2
        });
        assert_eq!(out, None);
        assert!(started.elapsed() < Duration::from_secs(2));
        drop(need_tx);
    }
}
