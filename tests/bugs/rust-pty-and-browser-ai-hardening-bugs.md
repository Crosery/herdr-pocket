# Rust Tauri PTY & AI Browser Hardening and Performance Bug Ledger

Tracks verified security, panic/DoS, stability, and PTY hot-path performance issues in `apps/desktop/src-tauri/`, permanently guarded by the hermetic Rust integration suite [`apps/desktop/src-tauri/tests/hardening_and_perf_pty.rs`](../../apps/desktop/src-tauri/tests/hardening_and_perf_pty.rs).

## Reproduction Command

```sh
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --test hardening_and_perf_pty -- --nocapture
```

## Summary

| ID | Severity | Location | Test Coverage | Status |
| --- | --- | --- | --- | --- |
| `EB-01` | P0 Security | `apps/desktop/src-tauri/src/local_term.rs` (`is_temp_path`, `resolve_kitty_temp_unlink_target`, `finish_apc`, `try_ingest_kitty_image`) | `eb01_kitty_query_rejects_parent_dir_traversal_and_preserves_outside_file`, `eb01_kitty_query_rejects_symlink_escape_and_non_kitty_temp_files` | Fixed |
| `EB-09` | P0 Panic / DoS | `apps/desktop/src-tauri/src/browser_ai.rs` (`handle_http_client`, `run_http_accept_loop`, `HttpConnLimiter`) | `eb09_browser_ai_http_content_length_overflow_returns_413_without_panic`, `eb09_browser_ai_http_oversized_and_invalid_content_length_rejected_cleanly`, `eb09_browser_ai_http_accept_loop_enforces_concurrency_cap_with_503` | Fixed |
| `EB-18` | P1 Stability | `apps/desktop/src-tauri/src/local_term.rs` (`ensure_slot_without_holding_lock`, `perform_hello_handshake`, `kill_and_reap_child`, `AttachmentBook`) | `eb18_ensure_slot_never_holds_global_lock_across_spawn_and_dedups_cold_starts`, `eb18_hello_handshake_enforces_timeout_line_cap_and_reaps_children_with_zero_zombies`, `eb18_attachment_book_cleans_up_on_id_reuse_credit_failure_and_stale_close` | Fixed |
| `Perf #5` | P0 Perf | `apps/desktop/src-tauri/src/local_term.rs` (`PTY_READER_BUF_CAPACITY`, `BufWriter`, `ChannelApcStream::push_owned`, `events_channel_atomic`, `coalesce_early_frames`) | `perf5_apc_stream_4mib_zero_copy_fast_path_and_edge_correctness`, `perf5_256kib_bufreader_coalesces_burst_frames_and_early_frames_coalesce` | Fixed |
| `RS2` | P2 Perf | `apps/desktop/src-tauri/src/lib.rs` (`serve_pocket_local_for_method` `/term-img/<id>`) | `rs2_term_img_head_returns_empty_body` | Fixed |

---

## Detailed Records

### `EB-01` — Arbitrary Local File Deletion via Kitty `a=q,t=t` / `a=T,t=t` Path Traversal & Symlink Escape
- **Root cause**: `is_temp_path()` checked `path.starts_with(r)` lexically without rejecting `Component::ParentDir` (`..`) or canonicalizing parent directories, and `t=t` deletion did not enforce the Kitty Graphics Protocol `tty-graphics-protocol` filename rule. Paths such as `/tmp/../Users/demo/important.db` or `/tmp/<symlink-to-outside>/tty-graphics-protocol-x` passed `is_temp_path()` and were unlinked by `std::fs::remove_file`.
- **Fix**: Reject non-absolute paths, NUL bytes, `Component::ParentDir`, blocked directories, symlinks, and temp roots themselves in `is_temp_path()`; canonicalize the parent directory and target strictly inside canonical temp roots (`resolve_kitty_temp_unlink_target`); require the `tty-graphics-protocol` filename marker and regular non-symlink file before unlinking the canonical path.

### `EB-09` — `browser_ai.rs` `Content-Length` Integer Overflow Panic & Unbounded Thread Spawn
- **Root cause**: `handle_http_client()` parsed `Content-Length` via `.parse::<usize>().unwrap_or(0)` with no upper bound and evaluated unchecked `he + content_length` (panicking in debug builds on `usize::MAX`, and wrapping in release builds to trigger an `&buf[he..he - 1]` slice-bounds panic). `start_bridge()` also spawned an unbounded OS thread per accepted socket.
- **Fix**: Validate `Content-Length` strictly via `parse_http_content_length` + `validate_http_request_bounds` using `checked_add`, `MAX_HTTP_HEADER_BYTES` (16 KiB), and `MAX_HTTP_REQ_BYTES` (256 KiB), returning HTTP `413` / `400` cleanly before body reads and slicing via `.get(...)`. Bound concurrent HTTP worker threads via `HttpConnLimiter` (`MAX_CONCURRENT_HTTP_CONNS = 32`), returning HTTP `503 Service Unavailable` when saturated.

### `EB-18` — `local_term.rs` Global Mutex Deadlock, Zombie Children & Channel Leaks
- **Root cause**:
  1. `ensure_client()` held `global_client().lock()` across `spawn_client()` and an unbounded, untimed `read_line()` handshake; error paths returned early without killing or reaping `child`.
  2. All `child.kill()` teardown paths omitted `try_wait()`/`wait()`, leaving `<defunct>` zombie processes across reconnects.
  3. `local_term_attach()` overwrote `by_id` without closing/removing prior channels in `by_channel`/`early`, and retained leaked entries when `KIND_CREDIT` failed.
- **Fix**:
  1. Decouple cold-start serialization (`spawn_mutex()`) from `global_client()` via `ensure_slot_without_holding_lock` + `SHUTDOWN_EPOCH` fencing; run hello handshake with `HELLO_HANDSHAKE_TIMEOUT`, `MAX_HELLO_LINE_BYTES`, and RAII `SpawnChildGuard`.
  2. Store `child: Option<Child>` with `Drop` safety net and reap via lock-free `kill_and_reap_child()` (`kill` + bounded `try_wait` + detached fallback reaper).
  3. Centralize attachment lifecycle in `AttachmentBook`: write initial `KIND_CREDIT` before mutating maps, close and prune replaced channels on ID reuse, and fence stale `KIND_CLOSE` events by channel ID.

### `Perf #5` & `RS2` — Local PTY Throughput, Lock Reduction & `HEAD /term-img/`
- **Root cause**: Default 8 KiB `BufReader` capped 256 KiB frame coalescing at 8 KiB; unbuffered `ChildStdin` caused per-frame write syscalls; `ChannelApcStream::push` copied 100% of PTY bytes and split on every `\x1b[` SGR byte; the reader loop acquired `state.lock()` up to 3 times per frame; `local_term_attach` emitted `early_frames` one IPC message at a time; `HEAD /term-img/<id>` cloned full image buffers.
- **Fix**: Use 256 KiB `BufReader` (`PTY_READER_BUF_CAPACITY`) and 64 KiB `BufWriter` (`PTY_WRITER_BUF_CAPACITY`); add SWAR word-wise ground scanning + ANSI CSI/OSC fast-skip + zero-copy `ChannelApcStream::push_owned`; check `events_channel` via lock-free `AtomicU32` and send `KIND_CREDIT` under the single per-frame lock; coalesce `early_frames` into `<= 256 KiB` chunks via `coalesce_early_frames`; return an empty body on `HEAD /term-img/<id>`.
