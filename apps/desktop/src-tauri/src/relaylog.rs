//! Uploads queued log lines to the relay (POST /v1/logs with the device token),
//! every minute and when the app quits, like apps/mobile/src/lib/applog.ts.

use crate::logging;
use crate::net;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::Duration;
use tauri::AppHandle;
use tokio::sync::{Mutex, Notify};

const EVERY: Duration = Duration::from_secs(5);
const BATCH: usize = 300;

/// An older relay without /v1/logs: stop until the app restarts.
static UNSUPPORTED: AtomicBool = AtomicBool::new(false);

fn wake() -> &'static Notify {
    static N: OnceLock<Notify> = OnceLock::new();
    N.get_or_init(Notify::new)
}

fn busy() -> &'static Mutex<()> {
    static M: OnceLock<Mutex<()>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(()))
}

/// Asks the background task to upload now.
pub fn upload_soon() {
    wake().notify_one();
}

pub fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::select! {
                _ = tokio::time::sleep(EVERY) => {}
                _ = wake().notified() => {}
            }
            upload(&app).await;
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
    let url = format!("{}/v1/logs", net::server_base(&session.server));
    let mut stored = 0usize;
    loop {
        let batch = logging::take_relay_batch(BATCH);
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
                stored += r
                    .json::<serde_json::Value>()
                    .await
                    .ok()
                    .and_then(|v| v.get("stored").and_then(|s| s.as_u64()))
                    .unwrap_or(0) as usize;
            }
            Ok(r) if r.status().as_u16() == 404 => {
                UNSUPPORTED.store(true, Ordering::Relaxed);
                break;
            }
            // 5xx and network trouble: try again later. Other 4xx: the relay will not take these lines.
            Ok(r) if r.status().is_server_error() => {
                logging::requeue(batch);
                break;
            }
            Ok(_) => break,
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
