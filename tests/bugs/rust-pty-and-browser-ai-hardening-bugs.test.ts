/**
 * Paired Node regression-contract suite for Rust Tauri PTY & AI Browser hardening
 * and performance fixes (`EB-01`, `EB-09`, `EB-18`, `Perf #5`, `RS2`).
 *
 * Full executable Rust integration tests live in:
 *   `apps/desktop/src-tauri/tests/hardening_and_perf_pty.rs`
 * Paired bug ledger:
 *   `tests/bugs/rust-pty-and-browser-ai-hardening-bugs.md`
 *
 * Run directly from repository root:
 *   node --test tests/bugs/rust-pty-and-browser-ai-hardening-bugs.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

function readRepoText(relPath: string): string {
  return readFileSync(path.resolve(REPO_ROOT, relPath), "utf8");
}

describe("Rust PTY & AI Browser Hardening and Performance Contracts", () => {
  test("EB-01: Kitty t=t unlink rejects path traversal, symlinks, and non-kitty temp files", () => {
    const localTerm = readRepoText("apps/desktop/src-tauri/src/local_term.rs");
    const rustTests = readRepoText("apps/desktop/src-tauri/tests/hardening_and_perf_pty.rs");

    assert.match(localTerm, /fn\s+resolve_kitty_temp_unlink_target\b/);
    assert.match(localTerm, /Component::ParentDir/);
    assert.match(localTerm, /tty-graphics-protocol/);
    assert.match(localTerm, /symlink_metadata/);
    assert.match(rustTests, /fn\s+eb01_kitty_query_rejects_parent_dir_traversal_and_preserves_outside_file\b/);
    assert.match(rustTests, /fn\s+eb01_kitty_query_rejects_symlink_escape_and_non_kitty_temp_files\b/);
  });

  test("EB-09: browser_ai.rs guards Content-Length overflow with checked_add, bounds, and 503 worker cap", () => {
    const browserAi = readRepoText("apps/desktop/src-tauri/src/browser_ai.rs");
    const rustTests = readRepoText("apps/desktop/src-tauri/tests/hardening_and_perf_pty.rs");

    assert.match(browserAi, /fn\s+parse_http_content_length\b/);
    assert.match(browserAi, /fn\s+validate_http_request_bounds\b/);
    assert.match(browserAi, /checked_add/);
    assert.match(browserAi, /struct\s+HttpConnLimiter\b/);
    assert.match(browserAi, /MAX_CONCURRENT_HTTP_CONNS/);
    assert.match(browserAi, /send_http_json\([\s\S]{0,80}\b503\b[\s\S]{0,80}"Service Unavailable"/);
    assert.match(rustTests, /fn\s+eb09_browser_ai_http_content_length_overflow_returns_413_without_panic\b/);
    assert.match(rustTests, /fn\s+eb09_browser_ai_http_oversized_and_invalid_content_length_rejected_cleanly\b/);
    assert.match(rustTests, /fn\s+eb09_browser_ai_http_accept_loop_enforces_concurrency_cap_with_503\b/);
  });

  test("EB-18: local_term.rs decouples spawn from global mutex, reaps children, and fences attachments", () => {
    const localTerm = readRepoText("apps/desktop/src-tauri/src/local_term.rs");
    const rustTests = readRepoText("apps/desktop/src-tauri/tests/hardening_and_perf_pty.rs");

    assert.match(localTerm, /fn\s+ensure_slot_without_holding_lock\b/);
    assert.match(localTerm, /fn\s+perform_hello_handshake\b/);
    assert.match(localTerm, /fn\s+kill_and_reap_child\b/);
    assert.match(localTerm, /struct\s+AttachmentBook\b/);
    assert.match(rustTests, /fn\s+eb18_ensure_slot_never_holds_global_lock_across_spawn_and_dedups_cold_starts\b/);
    assert.match(rustTests, /fn\s+eb18_hello_handshake_enforces_timeout_line_cap_and_reaps_children_with_zero_zombies\b/);
    assert.match(rustTests, /fn\s+eb18_attachment_book_cleans_up_on_id_reuse_credit_failure_and_stale_close\b/);
  });

  test("Perf #5 & RS2: 256 KiB BufReader, zero-copy push_owned, early-frame coalescing, and empty HEAD /term-img", () => {
    const localTerm = readRepoText("apps/desktop/src-tauri/src/local_term.rs");
    const libRs = readRepoText("apps/desktop/src-tauri/src/lib.rs");
    const rustTests = readRepoText("apps/desktop/src-tauri/tests/hardening_and_perf_pty.rs");

    assert.match(localTerm, /PTY_READER_BUF_CAPACITY/);
    assert.match(localTerm, /BufReader::with_capacity/);
    assert.match(localTerm, /BufWriter::with_capacity/);
    assert.match(localTerm, /pub\s+fn\s+push_owned\b/);
    assert.match(localTerm, /fn\s+coalesce_early_frames\b/);
    assert.match(localTerm, /AtomicU32/);
    assert.match(libRs, /is_head/);
    assert.match(rustTests, /fn\s+perf5_apc_stream_4mib_zero_copy_fast_path_and_edge_correctness\b/);
    assert.match(rustTests, /fn\s+perf5_256kib_bufreader_coalesces_burst_frames_and_early_frames_coalesce\b/);
    assert.match(rustTests, /fn\s+rs2_term_img_head_returns_empty_body\b/);
  });
});
