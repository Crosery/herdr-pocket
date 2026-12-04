use std::collections::HashMap;
use std::io::{BufReader, Cursor, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use herdr_pocket_desktop_lib::{
    browser_ai::{self, HttpConnLimiter},
    local_term::{
        self, base64_encode, coalesce_buffered_data_frames, coalesce_early_frames, decode_header,
        encode_frame, ensure_slot_without_holding_lock, perform_hello_handshake, AttachmentBook,
        AttachmentEntry, ChannelApcStream, EarlyBuffer, HEADER_LEN, KIND_CLOSE, KIND_DATA,
        MAX_HELLO_LINE_BYTES, PTY_COALESCE_CAP_BYTES, PTY_READER_BUF_CAPACITY,
    },
    serve_pocket_local_for_method,
};

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new_in_target(prefix: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("{prefix}-{}-{nanos}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn new_in_temp(prefix: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("{prefix}-{}-{nanos}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn send_raw_http(raw_req: &[u8], expected_token: &str) -> Result<String, String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let addr = listener.local_addr().map_err(|e| e.to_string())?;
    let tok = expected_token.to_string();

    let server = thread::spawn(move || {
        let (stream, _) = listener.accept().expect("accept loopback client");
        browser_ai::handle_http_client(stream, &tok);
    });

    let mut client = TcpStream::connect(addr).map_err(|e| e.to_string())?;
    client
        .set_read_timeout(Some(Duration::from_secs(2)))
        .map_err(|e| e.to_string())?;
    client
        .set_write_timeout(Some(Duration::from_secs(2)))
        .map_err(|e| e.to_string())?;
    client.write_all(raw_req).map_err(|e| e.to_string())?;
    let _ = client.flush();
    let _ = client.shutdown(Shutdown::Write);

    let mut resp = Vec::new();
    let _ = client.read_to_end(&mut resp);

    server
        .join()
        .map_err(|_| "browser_ai::handle_http_client panicked!".to_string())?;

    Ok(String::from_utf8_lossy(&resp).into_owned())
}

// ===========================================================================
// EB-01: Kitty a=q/a=T t=t temp-path traversal & symlink deletion hardening
// ===========================================================================

#[test]
fn eb01_kitty_query_rejects_parent_dir_traversal_and_preserves_outside_file() {
    let outside = TempDirGuard::new_in_target("eb01-outside-traversal");
    let victim = outside.path().join("important.db");
    std::fs::write(&victim, b"precious-user-data").unwrap();

    // Also create a PNG with `tty-graphics-protocol` in its name OUTSIDE temp dir to verify
    // `a=T,t=t` traversal cannot delete it either.
    let outside_png = outside.path().join("tty-graphics-protocol-victim.png");
    let mut png = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    png.extend_from_slice(&13u32.to_be_bytes());
    png.extend_from_slice(b"IHDR");
    png.extend_from_slice(&4u32.to_be_bytes());
    png.extend_from_slice(&4u32.to_be_bytes());
    png.extend_from_slice(&[8, 6, 0, 0, 0]);
    std::fs::write(&outside_png, &png).unwrap();

    #[cfg(unix)]
    let (traversal, traversal_png) = (
        format!("/tmp/..{}", victim.display()),
        format!("/tmp/..{}", outside_png.display()),
    );
    #[cfg(not(unix))]
    let (traversal, traversal_png) = (
        format!("{}\\..\\important.db", std::env::temp_dir().display()),
        format!(
            "{}\\..\\tty-graphics-protocol-victim.png",
            std::env::temp_dir().display()
        ),
    );

    assert!(
        !local_term::is_temp_path(Path::new(&traversal)),
        "EB-01: is_temp_path MUST reject ParentDir traversal path: {traversal}"
    );
    assert!(
        !local_term::is_temp_path(Path::new(&traversal_png)),
        "EB-01: is_temp_path MUST reject ParentDir traversal even with kitty filename marker"
    );
    assert!(
        !local_term::is_temp_path(Path::new("tmp/tty-graphics-protocol-rel")),
        "EB-01: relative paths must be rejected"
    );
    #[cfg(unix)]
    {
        assert!(
            !local_term::is_temp_path(Path::new("/tmp")),
            "EB-01: temp root directory itself must not pass is_temp_path"
        );
        assert!(
            !local_term::is_temp_path(Path::new("/tmp/.ssh/tty-graphics-protocol-key")),
            "EB-01: blocked directories under temp root must be rejected"
        );
    }

    let mut parser = ChannelApcStream::default();
    let payload_b64 = base64_encode(traversal.as_bytes());
    let apc = format!("\x1b_Ga=q,t=t,f=32,s=1,v=1,i=11,q=0;{payload_b64}\x1b\\");
    let r_q = parser.push(apc.as_bytes());
    assert!(
        r_q.auto_replies
            .iter()
            .any(|r| r.windows(6).any(|w| w == b"ENOENT")),
        "EB-01: rejected a=q,t=t probe should reply ENOENT, got {:?}",
        r_q.auto_replies
    );

    let png_b64 = base64_encode(traversal_png.as_bytes());
    let _ = parser.push(
        format!("\x1b_Ga=T,t=t,f=100,i=12,q=2;{png_b64}\x1b\\").as_bytes(),
    );

    assert!(
        victim.exists(),
        "EB-01: Kitty a=q,t=t with traversal path MUST NEVER delete file outside temp dir!"
    );
    assert_eq!(std::fs::read(&victim).unwrap(), b"precious-user-data");
    assert!(
        outside_png.exists(),
        "EB-01: Kitty a=T,t=t with traversal path MUST NEVER delete file outside temp dir!"
    );
}

#[test]
fn eb01_kitty_query_rejects_symlink_escape_and_non_kitty_temp_files() {
    let outside = TempDirGuard::new_in_target("eb01-outside-symlink");
    let temp_dir = TempDirGuard::new_in_temp("eb01-temp-guard");

    // 1. Ordinary file in temp dir without `tty-graphics-protocol` MUST NOT be unlinked by `t=t`.
    let ordinary = temp_dir.path().join("user-session-cache.db");
    std::fs::write(&ordinary, b"do-not-delete").unwrap();
    let mut parser = ChannelApcStream::default();
    let ordinary_b64 = base64_encode(ordinary.to_string_lossy().as_bytes());
    let _ = parser.push(
        format!("\x1b_Ga=q,t=t,f=32,s=1,v=1,i=12,q=0;{ordinary_b64}\x1b\\").as_bytes(),
    );
    assert!(
        ordinary.exists(),
        "EB-01: Kitty t=t MUST NOT delete ordinary temp files lacking tty-graphics-protocol marker"
    );

    // 2. Legitimate Kitty temp probe inside temp dir MUST still unlink and reply OK.
    let legit = temp_dir.path().join("tty-graphics-protocol-legit-probe");
    std::fs::write(&legit, [0, 0, 0, 0]).unwrap();
    let legit_b64 = base64_encode(legit.to_string_lossy().as_bytes());
    let r_ok = parser.push(
        format!("\x1b_Ga=q,t=t,f=32,s=1,v=1,i=99,q=0;{legit_b64}\x1b\\").as_bytes(),
    );
    assert_eq!(r_ok.auto_replies, vec![b"\x1b_Gi=99;OK\x1b\\".to_vec()]);
    assert!(!legit.exists(), "legitimate Kitty probe must still be cleaned up");

    // 3. Parent directory symlink pointing outside temp dir MUST NOT delete outside target.
    #[cfg(unix)]
    {
        let outside_victim = outside.path().join("tty-graphics-protocol-outside");
        std::fs::write(&outside_victim, b"outside-secret").unwrap();

        let symlink_dir = temp_dir.path().join("escape-dir");
        std::os::unix::fs::symlink(outside.path(), &symlink_dir).unwrap();
        let escaped_file = symlink_dir.join("tty-graphics-protocol-outside");

        assert!(
            !local_term::is_temp_path(&escaped_file),
            "EB-01: is_temp_path MUST reject path through symlinked parent escaping temp root"
        );

        let escaped_b64 = base64_encode(escaped_file.to_string_lossy().as_bytes());
        let _ = parser.push(
            format!("\x1b_Ga=q,t=t,f=32,s=1,v=1,i=13,q=0;{escaped_b64}\x1b\\").as_bytes(),
        );
        assert!(
            outside_victim.exists(),
            "EB-01: Kitty a=q,t=t MUST NEVER follow parent symlink to delete outside files!"
        );

        // 4. Direct symlink file in temp dir pointing outside MUST NOT be deleted or followed.
        let outside_victim2 = outside.path().join("keep-me.bin");
        std::fs::write(&outside_victim2, b"keep-me").unwrap();
        let direct_link = temp_dir.path().join("tty-graphics-protocol-link");
        std::os::unix::fs::symlink(&outside_victim2, &direct_link).unwrap();
        assert!(
            !local_term::is_temp_path(&direct_link),
            "EB-01: is_temp_path MUST reject symlink pointing outside temp root"
        );
        let link_b64 = base64_encode(direct_link.to_string_lossy().as_bytes());
        let _ = parser.push(
            format!("\x1b_Ga=q,t=t,f=32,s=1,v=1,i=14,q=0;{link_b64}\x1b\\").as_bytes(),
        );
        assert!(outside_victim2.exists());
        assert!(std::fs::symlink_metadata(&direct_link).is_ok());

        // 5. Symlink inside temp dir pointing to another file inside temp dir MUST NOT unlink either.
        let inner_real = temp_dir.path().join("tty-graphics-protocol-inner-real");
        std::fs::write(&inner_real, b"real").unwrap();
        let inner_link = temp_dir.path().join("tty-graphics-protocol-inner-link");
        std::os::unix::fs::symlink(&inner_real, &inner_link).unwrap();
        let inner_b64 = base64_encode(inner_link.to_string_lossy().as_bytes());
        let _ = parser.push(
            format!("\x1b_Ga=q,t=t,f=32,s=1,v=1,i=15,q=0;{inner_b64}\x1b\\").as_bytes(),
        );
        assert!(inner_real.exists());
        assert!(std::fs::symlink_metadata(&inner_link).is_ok());
    }
}

// ===========================================================================
// EB-09: browser_ai.rs Content-Length overflow panic & bounded concurrency
// ===========================================================================

#[test]
fn eb09_browser_ai_http_content_length_overflow_returns_413_without_panic() {
    let req = format!(
        "POST /v1/browser/act HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer test-tok\r\nContent-Length: {}\r\n\r\n",
        usize::MAX
    );
    let resp = send_raw_http(req.as_bytes(), "test-tok")
        .expect("EB-09: Content-Length=usize::MAX MUST NOT panic");
    assert!(
        resp.starts_with("HTTP/1.1 413 "),
        "EB-09: expected HTTP 413 for Content-Length=usize::MAX, got: {resp:?}"
    );
}

#[test]
fn eb09_browser_ai_http_oversized_and_invalid_content_length_rejected_cleanly() {
    // 1. Huge integer exceeding usize::MAX -> 413
    let req_huge = b"POST /v1/browser/act HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 99999999999999999999999999999\r\n\r\n";
    let resp_huge = send_raw_http(req_huge, "test-tok").expect("must not panic");
    assert!(
        resp_huge.starts_with("HTTP/1.1 413 "),
        "EB-09: expected 413 for unparseable huge Content-Length, got: {resp_huge:?}"
    );

    // 2. Non-numeric / negative Content-Length -> 400
    for bad in [
        &b"POST /v1/browser/act HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: not-a-number\r\n\r\n"[..],
        &b"POST /v1/browser/act HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: -5\r\n\r\n"[..],
    ] {
        let resp_bad = send_raw_http(bad, "test-tok").expect("must not panic");
        assert!(
            resp_bad.starts_with("HTTP/1.1 400 "),
            "EB-09: expected 400 for invalid Content-Length, got: {resp_bad:?}"
        );
    }

    // 3. Conflicting duplicate Content-Length -> 400
    let req_dup = b"POST /v1/browser/act HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 10\r\nContent-Length: 20\r\n\r\n";
    let resp_dup = send_raw_http(req_dup, "test-tok").expect("must not panic");
    assert!(
        resp_dup.starts_with("HTTP/1.1 400 "),
        "EB-09: expected 400 for conflicting Content-Length headers, got: {resp_dup:?}"
    );

    // 4. Content-Length > 256 KiB -> immediate 413 without waiting for body/timeout
    let t0 = Instant::now();
    let req_big = b"POST /v1/browser/act HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 524288\r\n\r\n";
    let resp_big = send_raw_http(req_big, "test-tok").expect("must not panic");
    assert!(
        resp_big.starts_with("HTTP/1.1 413 "),
        "EB-09: expected 413 for Content-Length > MAX_HTTP_REQ_BYTES, got: {resp_big:?}"
    );
    assert!(
        t0.elapsed() < Duration::from_secs(1),
        "EB-09: oversized Content-Length must reject immediately, took {:?}",
        t0.elapsed()
    );

    // 5. Oversized header (> 16 KiB without CRLFCRLF) -> 413
    let mut req_big_hdr = b"GET /v1/browser/status HTTP/1.1\r\nX-Pad: ".to_vec();
    req_big_hdr.extend(std::iter::repeat_n(b'A', 20 * 1024));
    let resp_hdr = send_raw_http(&req_big_hdr, "test-tok").expect("must not panic");
    assert!(
        resp_hdr.starts_with("HTTP/1.1 413 "),
        "EB-09: expected 413 for oversized headers, got: {resp_hdr:?}"
    );

    // 6. Truncated request body -> 400
    let req_trunc = b"POST /v1/browser/act HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 64\r\n\r\nshort";
    let resp_trunc = send_raw_http(req_trunc, "test-tok").expect("must not panic");
    assert!(
        resp_trunc.starts_with("HTTP/1.1 400 "),
        "EB-09: expected 400 for truncated body, got: {resp_trunc:?}"
    );
}

#[test]
fn eb09_browser_ai_http_accept_loop_enforces_concurrency_cap_with_503() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let limiter = HttpConnLimiter::new(2);

    let stop_srv = Arc::clone(&stop);
    let lim_srv = Arc::clone(&limiter);
    let server = thread::spawn(move || {
        browser_ai::run_http_accept_loop(listener, stop_srv, "secret-tok".into(), lim_srv);
    });

    // Hold 2 connections open with incomplete headers so both worker slots stay busy.
    let mut hold1 = TcpStream::connect(addr).unwrap();
    hold1.write_all(b"GET /v1/browser/status HTTP/1.1\r\n").unwrap();
    let mut hold2 = TcpStream::connect(addr).unwrap();
    hold2.write_all(b"GET /v1/browser/status HTTP/1.1\r\n").unwrap();

    // Wait until both permits are actively held.
    let wait_deadline = Instant::now() + Duration::from_secs(2);
    while limiter.active_count() < 2 && Instant::now() < wait_deadline {
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(limiter.active_count(), 2, "both permits should be active");

    // 3rd concurrent connection MUST immediately receive HTTP 503 Service Unavailable.
    let mut c3 = TcpStream::connect(addr).unwrap();
    c3.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    c3.write_all(b"GET /v1/browser/status HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
        .unwrap();
    let mut resp3 = String::new();
    let _ = c3.read_to_string(&mut resp3);
    assert!(
        resp3.starts_with("HTTP/1.1 503 "),
        "EB-09: saturated accept loop must reject 3rd connection with 503, got: {resp3:?}"
    );

    // Release both stalled connections and verify permits return to 0 and requests recover.
    drop(hold1);
    drop(hold2);
    let release_deadline = Instant::now() + Duration::from_secs(2);
    while limiter.active_count() > 0 && Instant::now() < release_deadline {
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(limiter.active_count(), 0, "permits must be released on disconnect");

    let mut c4 = TcpStream::connect(addr).unwrap();
    c4.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    c4.write_all(b"GET /v1/browser/status HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
        .unwrap();
    let _ = c4.shutdown(Shutdown::Write);
    let mut resp4 = String::new();
    let _ = c4.read_to_string(&mut resp4);
    assert!(
        resp4.starts_with("HTTP/1.1 401 "),
        "after permits recover, request should reach handler (401 invalid token), got: {resp4:?}"
    );

    stop.store(true, Ordering::Release);
    let _ = TcpStream::connect(addr);
    server.join().unwrap();
}

// ===========================================================================
// EB-18: local_term deadlock avoidance, child reaping, & channel leak fixes
// ===========================================================================

#[test]
fn eb18_ensure_slot_never_holds_global_lock_across_spawn_and_dedups_cold_starts() {
    let slot: Arc<Mutex<Option<Arc<usize>>>> = Arc::new(Mutex::new(None));
    let spawn_lock: Arc<Mutex<()>> = Arc::new(Mutex::new(()));
    let shutdown_epoch = Arc::new(AtomicU64::new(0));
    let spawn_count = Arc::new(AtomicUsize::new(0));
    let entered_spawn = Arc::new(AtomicBool::new(false));

    // Thread 1 starts a slow 200ms spawn.
    let s1 = Arc::clone(&slot);
    let sl1 = Arc::clone(&spawn_lock);
    let ep1 = Arc::clone(&shutdown_epoch);
    let sc1 = Arc::clone(&spawn_count);
    let es1 = Arc::clone(&entered_spawn);
    let t1 = thread::spawn(move || {
        ensure_slot_without_holding_lock(
            &s1,
            &sl1,
            &ep1,
            |_| true,
            || {
                es1.store(true, Ordering::Release);
                sc1.fetch_add(1, Ordering::SeqCst);
                thread::sleep(Duration::from_millis(200));
                Ok(Arc::new(42usize))
            },
            |_| {},
        )
    });

    while !entered_spawn.load(Ordering::Acquire) {
        thread::sleep(Duration::from_millis(2));
    }

    // While Thread 1 is inside create_fn, Thread 2 MUST acquire `slot.lock()` immediately (no deadlock!).
    let lock_t0 = Instant::now();
    {
        let guard = slot.lock().unwrap();
        assert!(guard.is_none());
    }
    assert!(
        lock_t0.elapsed() < Duration::from_millis(50),
        "EB-18: global slot mutex was blocked during spawn ({:?})",
        lock_t0.elapsed()
    );

    // Concurrent Thread 3 calling ensure_slot must wait on spawn_lock and reuse Thread 1's Arc (spawn_count == 1).
    let s3 = Arc::clone(&slot);
    let sl3 = Arc::clone(&spawn_lock);
    let ep3 = Arc::clone(&shutdown_epoch);
    let sc3 = Arc::clone(&spawn_count);
    let t3 = thread::spawn(move || {
        ensure_slot_without_holding_lock(
            &s3,
            &sl3,
            &ep3,
            |_| true,
            || {
                sc3.fetch_add(1, Ordering::SeqCst);
                Ok(Arc::new(99usize))
            },
            |_| {},
        )
    });

    let v1 = t1.join().unwrap().unwrap();
    let v3 = t3.join().unwrap().unwrap();
    assert_eq!(*v1, 42);
    assert!(Arc::ptr_eq(&v1, &v3));
    assert_eq!(
        spawn_count.load(Ordering::SeqCst),
        1,
        "concurrent cold starts must only spawn once"
    );

    // Mid-spawn shutdown_epoch bump must discard the newly created instance instead of installing it.
    *slot.lock().unwrap() = None;
    let discarded = Arc::new(AtomicUsize::new(0));
    let disc_ref = Arc::clone(&discarded);
    let ep_clone = Arc::clone(&shutdown_epoch);
    let res = ensure_slot_without_holding_lock(
        &slot,
        &spawn_lock,
        &shutdown_epoch,
        |_| true,
        || {
            ep_clone.fetch_add(1, Ordering::AcqRel);
            Ok(Arc::new(77usize))
        },
        move |val| {
            disc_ref.store(*val, Ordering::SeqCst);
        },
    );
    assert!(res.is_err());
    assert_eq!(discarded.load(Ordering::SeqCst), 77);
    assert!(slot.lock().unwrap().is_none());
}

#[cfg(unix)]
fn process_is_reaped(pid: u32) -> bool {
    let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if rc == 0 {
        return false;
    }
    let err = std::io::Error::last_os_error().raw_os_error();
    err == Some(libc::ESRCH)
}

#[cfg(unix)]
#[test]
fn eb18_hello_handshake_enforces_timeout_line_cap_and_reaps_children_with_zero_zombies() {
    // 1. Hanging child (`sleep 30`) -> times out cleanly and is killed + reaped (ESRCH, no zombie).
    let mut hanging = Command::new("/bin/sh")
        .args(["-c", "exec sleep 30"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let hang_pid = hanging.id();
    let stdin = hanging.stdin.take().unwrap();
    let stdout = hanging.stdout.take().unwrap();
    let t0 = Instant::now();
    let err = perform_hello_handshake(
        stdin,
        stdout,
        hanging,
        Duration::from_millis(150),
        MAX_HELLO_LINE_BYTES,
    )
    .expect_err("hanging child must time out");
    assert!(
        t0.elapsed() < Duration::from_secs(2),
        "handshake timeout must return promptly, took {:?} ({err})",
        t0.elapsed()
    );
    assert!(
        process_is_reaped(hang_pid),
        "EB-18: timed-out child pid={hang_pid} was not reaped (zombie leak)"
    );

    // 2. Oversized hello line without newline -> rejected and child reaped.
    let mut flood = Command::new("/bin/sh")
        .args(["-c", "head -c 131072 /dev/zero | tr '\\0' 'a'; exec sleep 30"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let flood_pid = flood.id();
    let stdin = flood.stdin.take().unwrap();
    let stdout = flood.stdout.take().unwrap();
    let err = perform_hello_handshake(
        stdin,
        stdout,
        flood,
        Duration::from_secs(2),
        1024,
    )
    .expect_err("oversized hello line must fail");
    assert!(err.contains("最大长度"), "unexpected error: {err}");
    assert!(
        process_is_reaped(flood_pid),
        "EB-18: oversized-line child pid={flood_pid} was not reaped"
    );

    // 3. JSON-RPC error hello -> returns error message and reaps child.
    let mut err_child = Command::new("/bin/sh")
        .args([
            "-c",
            "printf '{\"jsonrpc\":\"2.0\",\"id\":0,\"error\":{\"message\":\"handshake boom\"}}\\n'; exec sleep 30",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let err_pid = err_child.id();
    let stdin = err_child.stdin.take().unwrap();
    let stdout = err_child.stdout.take().unwrap();
    let err = perform_hello_handshake(
        stdin,
        stdout,
        err_child,
        Duration::from_secs(2),
        MAX_HELLO_LINE_BYTES,
    )
    .expect_err("error hello must fail");
    assert_eq!(err, "handshake boom");
    assert!(
        process_is_reaped(err_pid),
        "EB-18: error-hello child pid={err_pid} was not reaped"
    );

    // 4. Valid hello + immediately following binary frame -> parses hello AND preserves trailing bytes
    //    inside the 256 KiB BufReader, then explicit kill_and_reap_child reaps with zero zombie.
    let mut ok_child = Command::new("/bin/sh")
        .args([
            "-c",
            "printf '{\"jsonrpc\":\"2.0\",\"id\":0,\"result\":{\"features\":[\"automatic_input\"]}}\\nTAIL-FRAME'",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let ok_pid = ok_child.id();
    let stdin = ok_child.stdin.take().unwrap();
    let stdout = ok_child.stdout.take().unwrap();
    let (_stdin, mut reader, child, parsed) = perform_hello_handshake(
        stdin,
        stdout,
        ok_child,
        Duration::from_secs(2),
        MAX_HELLO_LINE_BYTES,
    )
    .expect("valid hello must succeed");
    assert_eq!(
        parsed.pointer("/result/features/0").and_then(|v| v.as_str()),
        Some("automatic_input")
    );
    assert!(
        reader.capacity() >= PTY_READER_BUF_CAPACITY,
        "Perf #5: hello BufReader must use >= 256 KiB capacity, got {}",
        reader.capacity()
    );
    let mut tail = Vec::new();
    reader.read_to_end(&mut tail).unwrap();
    assert_eq!(tail, b"TAIL-FRAME");

    local_term::kill_and_reap_child(child);
    assert!(
        process_is_reaped(ok_pid),
        "EB-18: kill_and_reap_child must reap pid={ok_pid}"
    );
}

#[test]
fn eb18_attachment_book_cleans_up_on_id_reuse_credit_failure_and_stale_close() {
    let mut book: AttachmentBook<()> = AttachmentBook::default();
    let mut early: HashMap<u32, EarlyBuffer> = HashMap::new();
    early.insert(
        10,
        EarlyBuffer {
            bytes: 3,
            raw_bytes: 3,
            frames: vec![(KIND_DATA, b"one".to_vec())],
        },
    );

    // 1. Initial attach: tab-1 -> channel 10
    let reg1 = book
        .register_with_credit(
            "tab-1".into(),
            AttachmentEntry {
                terminal: "t1".into(),
                channel: 10,
                consumed: 0,
                automatic_input: true,
                sink: (),
            },
            &mut early,
            |_| Ok(()),
        )
        .unwrap();
    assert_eq!(reg1.early_frames.len(), 1);
    assert_eq!(reg1.early_raw_bytes, 3);
    assert_eq!(reg1.replaced_channel, None);
    assert_eq!(book.by_channel.len(), 1);
    assert_eq!(book.by_id.len(), 1);

    // 2. Duplicate ID reuse: tab-1 -> channel 20 must clean up channel 10 and return Some(10) for KIND_CLOSE.
    early.insert(
        10,
        EarlyBuffer {
            bytes: 4,
            raw_bytes: 4,
            frames: vec![(KIND_DATA, b"old!".to_vec())],
        },
    );
    let reg2 = book
        .register_with_credit(
            "tab-1".into(),
            AttachmentEntry {
                terminal: "t1".into(),
                channel: 20,
                consumed: 0,
                automatic_input: true,
                sink: (),
            },
            &mut early,
            |_| Ok(()),
        )
        .unwrap();
    assert_eq!(
        reg2.replaced_channel,
        Some(10),
        "EB-18: reusing id MUST return old channel for KIND_CLOSE cleanup"
    );
    assert!(!book.by_channel.contains_key(&10), "stale channel 10 leaked in by_channel");
    assert!(!early.contains_key(&10), "stale channel 10 early buffer leaked");
    assert_eq!(book.by_channel.get(&20).map(String::as_str), Some("tab-1"));
    assert_eq!(book.by_id.get("tab-1").map(|a| a.channel), Some(20));

    // 3. Late close on old channel 10 must NOT tear down tab-1's active channel 20.
    assert!(book.close_channel(10).is_none());
    assert!(book.remove_if_channel("tab-1", 10).is_none());
    assert_eq!(book.by_id.get("tab-1").map(|a| a.channel), Some(20));

    // 4. Credit write failure on a fresh ID (tab-2, ch 30) must NOT leak entries in by_id/by_channel/early.
    early.insert(
        30,
        EarlyBuffer {
            bytes: 2,
            raw_bytes: 2,
            frames: vec![(KIND_DATA, b"xx".to_vec())],
        },
    );
    let err = book
        .register_with_credit(
            "tab-2".into(),
            AttachmentEntry {
                terminal: "t2".into(),
                channel: 30,
                consumed: 0,
                automatic_input: false,
                sink: (),
            },
            &mut early,
            |_| Err("writer closed".into()),
        )
        .expect_err("credit write error must propagate");
    assert_eq!(err, "writer closed");
    assert!(!book.by_id.contains_key("tab-2"), "EB-18: failed attach leaked in by_id");
    assert!(!book.by_channel.contains_key(&30), "EB-18: failed attach leaked in by_channel");
    assert!(!early.contains_key(&30), "EB-18: failed attach leaked early buffer");

    // 5. Credit write failure while reusing existing ID must leave existing live channel untouched.
    assert!(book
        .register_with_credit(
            "tab-1".into(),
            AttachmentEntry {
                terminal: "t1".into(),
                channel: 40,
                consumed: 0,
                automatic_input: true,
                sink: (),
            },
            &mut early,
            |_| Err("writer closed".into()),
        )
        .is_err());
    assert_eq!(book.by_id.get("tab-1").map(|a| a.channel), Some(20));
    assert_eq!(book.by_channel.get(&20).map(String::as_str), Some("tab-1"));
    assert!(!book.by_channel.contains_key(&40));

    // 6. Removing matching channel cleans both maps completely.
    assert!(book.remove_if_channel("tab-1", 20).is_some());
    assert!(book.by_id.is_empty());
    assert!(book.by_channel.is_empty());
}

// ===========================================================================
// Perf #5 + RS2: Zero-copy APC fast path, 256 KiB coalescing, early coalescing
// ===========================================================================

#[test]
fn perf5_apc_stream_4mib_zero_copy_fast_path_and_edge_correctness() {
    // 1. Build 4 MiB of dense ANSI SGR truecolor TUI output mixed with CJK chars ending in 0x9F + 'G'.
    let line = "\x1b[38;2;242;123;166m\x1b[1m原生Git\x1b[0m \x1b[38;5;208m系统GPU 延迟Go 手感Good 🚀G\x1b[0m \x1b[32mPASS\x1b[0m 1234567890\r\n";
    let line_bytes = line.as_bytes();
    let target = 4 * 1024 * 1024;
    let mut big = Vec::with_capacity(target + line_bytes.len());
    while big.len() < target {
        big.extend_from_slice(line_bytes);
    }
    let expected_len = big.len();
    let orig_ptr = big.as_ptr();

    let mut parser_owned = ChannelApcStream::default();
    let t0 = Instant::now();
    let res_owned = parser_owned.push_owned(big);
    let elapsed_owned = t0.elapsed();

    assert_eq!(
        res_owned.out_bytes.as_ptr(),
        orig_ptr,
        "Perf #5: push_owned MUST pass non-APC SGR+CJK PTY buffers through with ZERO copies!"
    );
    assert_eq!(res_owned.out_bytes.len(), expected_len);
    assert!(res_owned.auto_replies.is_empty());

    let mut parser_slice = ChannelApcStream::default();
    let t1 = Instant::now();
    let res_slice = parser_slice.push(&res_owned.out_bytes);
    let elapsed_slice = t1.elapsed();
    assert_eq!(res_slice.out_bytes, res_owned.out_bytes);

    eprintln!(
        "[perf5] 4MiB dense SGR+CJK: push_owned={:.2} ms (ZERO-COPY), push={:.2} ms (len={})",
        elapsed_owned.as_secs_f64() * 1000.0,
        elapsed_slice.as_secs_f64() * 1000.0,
        expected_len
    );
    assert!(
        elapsed_owned < Duration::from_millis(80),
        "Perf #5 regression: 4MiB push_owned took {:?} (expected < 80ms even in debug)",
        elapsed_owned
    );

    // 2. Verify tricky escape & UTF-8 boundaries across 1-byte, 2-byte, 3-byte, and full chunks:
    //    - double ESC `\x1b\x1b_Ga=q,t=d,i=7;AAAA\x1b\\`
    //    - CSI right before APC `\x1b[38;2;1;2;3m\x1b_Ga=q,t=d,i=8;AAAA\x1b\\`
    //    - aborted CSI `\x1b[12\x1b_Ga=q,t=d,i=9;AAAA\x1b\\`
    //    - CJK `生G` / `统G` / `🚀G` / NBSP `\u{00a0}` + OSC `\x1b]0;title\x07`
    let tricky = concat!(
        "\x1b[38;2;1;2;3m原生Git 系统GPU 🚀G\u{00a0}\x1b]0;win\x07",
        "\x1b\x1b_Ga=q,t=d,i=7;AAAA\x1b\\",
        "\x1b[12\x1b_Ga=q,t=d,i=8;AAAA\x1b\\",
        "end"
    )
    .as_bytes();
    let expected_out = b"\x1b[38;2;1;2;3m\xe5\x8e\x9f\xe7\x94\x9fGit \xe7\xb3\xbb\xe7\xbb\x9fGPU \xf0\x9f\x9a\x80G\xc2\xa0\x1b]0;win\x07\x1b\x1b[12end";
    let expected_replies = vec![
        b"\x1b_Gi=7;OK\x1b\\".to_vec(),
        b"\x1b_Gi=8;OK\x1b\\".to_vec(),
    ];

    for chunk_size in [1usize, 2, 3, 7, tricky.len()] {
        let mut p_slice = ChannelApcStream::default();
        let mut p_owned = ChannelApcStream::default();
        let mut out_s = Vec::new();
        let mut rep_s = Vec::new();
        let mut out_o = Vec::new();
        let mut rep_o = Vec::new();
        for chunk in tricky.chunks(chunk_size) {
            let rs = p_slice.push(chunk);
            out_s.extend_from_slice(&rs.out_bytes);
            rep_s.extend(rs.auto_replies);

            let ro = p_owned.push_owned(chunk.to_vec());
            out_o.extend_from_slice(&ro.out_bytes);
            rep_o.extend(ro.auto_replies);
        }
        assert_eq!(out_s, expected_out, "push mismatch for chunk_size={chunk_size}");
        assert_eq!(rep_s, expected_replies, "push replies mismatch for chunk_size={chunk_size}");
        assert_eq!(out_o, expected_out, "push_owned mismatch for chunk_size={chunk_size}");
        assert_eq!(rep_o, expected_replies, "push_owned replies mismatch for chunk_size={chunk_size}");
    }
}

#[test]
fn perf5_256kib_bufreader_coalesces_burst_frames_and_early_frames_coalesce() {
    const {
        assert!(
            PTY_READER_BUF_CAPACITY >= 256 * 1024,
            "Perf #5: PTY_READER_BUF_CAPACITY must be >= 256 KiB"
        );
    }

    // 1. Encode 64 x 4 KiB KIND_DATA frames (256 KiB payload) and verify 256 KiB BufReader
    //    coalesces them into <= 2 emissions (vs 32+ with default 8 KiB BufReader).
    let mut wire = Vec::new();
    let mut expected_bytes = Vec::with_capacity(64 * 4096);
    for idx in 0u8..64 {
        let chunk = vec![b'A' + (idx % 26); 4096];
        expected_bytes.extend_from_slice(&chunk);
        wire.extend_from_slice(&encode_frame(5, KIND_DATA, &chunk));
    }

    let read_all_with_buf = |cap: usize| -> (usize, Vec<u8>) {
        let mut reader = BufReader::with_capacity(cap, Cursor::new(&wire));
        let mut hdr = [0u8; HEADER_LEN];
        let mut emissions = 0usize;
        let mut out = Vec::new();
        while reader.read_exact(&mut hdr).is_ok() {
            let (ch, kind, len) = decode_header(&hdr);
            let mut payload = vec![0u8; len];
            reader.read_exact(&mut payload).unwrap();
            if kind == KIND_DATA && ch != 0 {
                coalesce_buffered_data_frames(&mut reader, ch, &mut payload, PTY_COALESCE_CAP_BYTES);
            }
            emissions += 1;
            out.extend_from_slice(&payload);
        }
        (emissions, out)
    };

    let (emits_8k, out_8k) = read_all_with_buf(8 * 1024);
    let (emits_256k, out_256k) = read_all_with_buf(PTY_READER_BUF_CAPACITY);
    assert_eq!(out_8k, expected_bytes);
    assert_eq!(out_256k, expected_bytes);
    eprintln!(
        "[perf5] 64x4KiB burst emissions: 8KiB BufReader={emits_8k}, 256KiB BufReader={emits_256k} ({:.1}x fewer)",
        emits_8k as f64 / emits_256k.max(1) as f64
    );
    assert!(emits_8k >= 32, "expected 8 KiB BufReader to fragment into >= 32 emissions");
    assert!(
        emits_256k <= 2,
        "Perf #5: 256 KiB BufReader must coalesce 64x4KiB burst into <= 2 emissions, got {emits_256k}"
    );

    // 2. Coalesce 500 x 512 B early KIND_DATA frames + KIND_CLOSE into 1 single IPC chunk.
    let mut early_500 = Vec::with_capacity(501);
    let mut expected_early = Vec::with_capacity(500 * 512);
    for i in 0..500usize {
        let b = vec![(i % 251) as u8; 512];
        expected_early.extend_from_slice(&b);
        early_500.push((KIND_DATA, b));
    }
    early_500.push((KIND_CLOSE, Vec::new()));

    let (chunks, closed) = coalesce_early_frames(early_500, PTY_COALESCE_CAP_BYTES);
    assert!(closed, "KIND_CLOSE flag must be preserved");
    assert_eq!(
        chunks.len(),
        1,
        "Perf #5: 500 x 512 B early frames (256,000 B <= 256 KiB) must coalesce into 1 IPC chunk, got {}",
        chunks.len()
    );
    assert_eq!(chunks[0], expected_early);

    // 3. Coalesce 500 x 1 KiB early frames into <= 2 chunks (<= 256 KiB each), preserving exact order.
    let mut early_500k = Vec::with_capacity(500);
    let mut expected_500k = Vec::with_capacity(500 * 1024);
    for i in 0..500usize {
        let b = vec![((i * 7) % 251) as u8; 1024];
        expected_500k.extend_from_slice(&b);
        early_500k.push((KIND_DATA, b));
    }
    let (chunks2, closed2) = coalesce_early_frames(early_500k, PTY_COALESCE_CAP_BYTES);
    assert!(!closed2);
    assert_eq!(
        chunks2.len(),
        2,
        "500 x 1 KiB early frames must coalesce into 2 chunks <= 256 KiB each, got {}",
        chunks2.len()
    );
    assert!(chunks2.iter().all(|c| c.len() <= PTY_COALESCE_CAP_BYTES));
    let flat2: Vec<u8> = chunks2.into_iter().flatten().collect();
    assert_eq!(flat2, expected_500k);
}

#[test]
fn rs2_term_img_head_returns_empty_body() {
    let payload = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4];
    let id = local_term::insert_mem_image("image/png", payload.clone()).expect("insert mem image");
    let uri = format!("pocket-local://term-img/{id}");
    let head = serve_pocket_local_for_method(&uri, None, true);
    assert_eq!(head.status().as_u16(), 200);
    assert_eq!(
        head.headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok()),
        Some("12")
    );
    assert!(
        head.body().is_empty(),
        "RS2: HEAD /term-img/{id} must return empty body instead of cloning image bytes"
    );

    let get = serve_pocket_local_for_method(&uri, None, false);
    assert_eq!(get.status().as_u16(), 200);
    assert_eq!(get.body().as_slice(), payload.as_slice());
}
