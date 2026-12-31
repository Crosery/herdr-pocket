//! Native GitHub Release metadata lookup, streamed asset download with SHA-256
//! verification, OS installer staging, and detached restart-to-apply helper.

pub(crate) mod macos_bundle;
pub(crate) mod release_sources;
pub use macos_bundle::{pick_dmg_app_bundle, resolve_macos_update_targets};
pub use release_sources::{
    asset_brand_priority, is_allowed_release_asset_url, is_valid_asset_name,
    select_preferred_release_asset,
};

use crate::updater_prune::{
    compare_semver_str, insert_running_exe_if_inside, is_valid_semver_tag,
    prune_after_verified_download, prune_updates_dir, top_entry_name_under, PruneReport,
    PruneUpdatesOptions,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

const MAX_ASSET_BYTES: u64 = 450 * 1024 * 1024;
#[cfg(any(target_os = "macos", test))]
const LOCAL_SIGNER_CN: &str = "Atmamis Local Signer";
#[cfg(any(target_os = "macos", test))]
const LEGACY_LOCAL_SIGNER_CN: &str = "Herdr Pocket Local Signer";
const PROBE_TIMEOUT_MS: u64 = 2_500;
const PARALLEL_THRESHOLD_BYTES: u64 = 2 * 1024 * 1024;
const PARALLEL_WORKERS: usize = 4;
const STALL_ABORT_SECS: u64 = 5;
const SLOW_SPEED_CHECK_SECS: u64 = 4;
const SLOW_SPEED_MIN_BPS: f64 = 150.0 * 1024.0;

fn updater_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(5))
                .tcp_nodelay(true)
                .pool_max_idle_per_host(8)
                .user_agent("herdr-pocket-desktop-updater")
                .build()
                .map_err(|e| format!("无法创建更新网络客户端: {e}"))
        })
        .as_ref()
        .map_err(Clone::clone)
}

static DOWNLOADING: AtomicBool = AtomicBool::new(false);
static DOWNLOAD_EPOCH: AtomicU64 = AtomicU64::new(0);
static APPLYING_UPDATE: AtomicBool = AtomicBool::new(false);

struct DownloadGuard;
impl Drop for DownloadGuard {
    fn drop(&mut self) {
        DOWNLOADING.store(false, Ordering::SeqCst);
    }
}

/// Single-flight gate for update/relaunch transitions so concurrent double-clicks or
/// overlapping relaunch triggers can never spawn two helper scripts or two app instances.
pub fn try_begin_apply_update() -> bool {
    APPLYING_UPDATE
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
}

pub fn is_applying_update() -> bool {
    APPLYING_UPDATE.load(Ordering::SeqCst)
}

pub fn release_apply_update_guard() {
    APPLYING_UPDATE.store(false, Ordering::SeqCst);
}

struct ApplyGuard {
    armed: bool,
}

impl ApplyGuard {
    fn acquire() -> Option<Self> {
        try_begin_apply_update().then_some(Self { armed: true })
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for ApplyGuard {
    fn drop(&mut self) {
        if self.armed {
            release_apply_update_guard();
        }
    }
}

/// Detached macOS updater helper script.
///
/// Design invariants to prevent macOS LaunchServices `-600` (`procNotFound`) and dual suspended processes:
/// 1. Exclusive single-flight lockdir (`mkdir`) with stale-PID recovery so two helpers never race.
/// 2. Wait for `OLD_PID` to exit cleanly, escalating `SIGTERM` -> `SIGKILL` if stalled.
/// 3. Scan for any remaining processes executing inside `TARGET_APP/Contents/MacOS/` and terminate them too.
/// 4. Hard abort if ANY process from `TARGET_APP` survives `SIGKILL` (never overwrite a live bundle).
/// 5. Brief settle window so `launchservicesd` processes the Mach port death notification.
/// 6. Atomic swap via non-`.app` temp + backup paths with rollback on failure, stripping quarantine.
/// 7. Delete `STAGED_APP` BEFORE refreshing LaunchServices (`lsregister -f`) so LaunchServices never sees two copies.
/// 8. Relaunch ONCE via `open "$TARGET_APP"` (NEVER `open -n`, never direct-exec bypassing LaunchServices).
pub fn macos_apply_update_script() -> &'static str {
    r#"#!/bin/sh
set -u

OLD_PID="${1:-}"
STAGED_APP="${2:-}"
TARGET_APP="${3:-}"
DMG_PATH="${4:-}"
LOG_FILE="${5:-}"
LOCK_DIR="${6:-}"
LEGACY_APP="${7:-}"
[ "$LEGACY_APP" = "$TARGET_APP" ] && LEGACY_APP=""

SCRIPT_DIR=$(dirname "$0")
[ -z "$LOG_FILE" ] && LOG_FILE="${SCRIPT_DIR}/apply-update.log"
[ -z "$LOCK_DIR" ] && LOCK_DIR="${SCRIPT_DIR}/apply-update.lock"

OPEN_BIN="${ATMAMIS_UPDATE_OPEN_BIN:-${HERDR_UPDATE_OPEN_BIN:-/usr/bin/open}}"
LSREGISTER_BIN="${ATMAMIS_UPDATE_LSREGISTER_BIN:-${HERDR_UPDATE_LSREGISTER_BIN:-/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister}}"
DITTO_BIN="${ATMAMIS_UPDATE_DITTO_BIN:-${HERDR_UPDATE_DITTO_BIN:-/usr/bin/ditto}}"
[ ! -x "$DITTO_BIN" ] && DITTO_BIN="ditto"
GRACE_TICKS="${ATMAMIS_UPDATE_GRACE_TICKS:-${HERDR_UPDATE_GRACE_TICKS:-50}}"
TERM_TICKS="${ATMAMIS_UPDATE_TERM_TICKS:-${HERDR_UPDATE_TERM_TICKS:-30}}"
KILL_TICKS="${ATMAMIS_UPDATE_KILL_TICKS:-${HERDR_UPDATE_KILL_TICKS:-30}}"
SETTLE_SECS="${ATMAMIS_UPDATE_SETTLE_SECS:-${HERDR_UPDATE_SETTLE_SECS:-0.4}}"

SELF_PID="$$"
PARENT_PID="${PPID:-0}"

log() {
  printf '%s [apply-update pid=%s] %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || echo now)" "$SELF_PID" "$*" >> "$LOG_FILE" 2>/dev/null || true
}

acquire_lock() {
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$SELF_PID" > "${LOCK_DIR}/pid" 2>/dev/null || true
    return 0
  fi
  if [ -f "${LOCK_DIR}/pid" ]; then
    HOLDER=$(cat "${LOCK_DIR}/pid" 2>/dev/null || true)
    if [ -n "$HOLDER" ] && ! kill -0 "$HOLDER" 2>/dev/null; then
      log "removing stale lock held by dead pid=${HOLDER}"
      rm -rf "$LOCK_DIR" 2>/dev/null || true
      if mkdir "$LOCK_DIR" 2>/dev/null; then
        printf '%s\n' "$SELF_PID" > "${LOCK_DIR}/pid" 2>/dev/null || true
        return 0
      fi
    fi
  fi
  return 1
}

if ! acquire_lock; then
  log "another updater helper is already active; exiting without duplicate launch"
  exit 0
fi

cleanup_lock() {
  rm -rf "$LOCK_DIR" 2>/dev/null || true
}
trap cleanup_lock EXIT INT TERM HUP

log "start old_pid=${OLD_PID} staged=${STAGED_APP} target=${TARGET_APP} legacy=${LEGACY_APP:-<none>}"

REAL_TARGET=$(cd "$TARGET_APP" 2>/dev/null && pwd -P || printf '%s' "$TARGET_APP")
PREFIX_RAW="${TARGET_APP%/}/Contents/MacOS/"
PREFIX_REAL="${REAL_TARGET%/}/Contents/MacOS/"
LEGACY_PREFIX_RAW=""
LEGACY_PREFIX_REAL=""
if [ -n "$LEGACY_APP" ]; then
  REAL_LEGACY=$(cd "$LEGACY_APP" 2>/dev/null && pwd -P || printf '%s' "$LEGACY_APP")
  LEGACY_PREFIX_RAW="${LEGACY_APP%/}/Contents/MacOS/"
  LEGACY_PREFIX_REAL="${REAL_LEGACY%/}/Contents/MacOS/"
fi

pid_alive() {
  p="$1"
  [ -n "$p" ] && kill -0 "$p" 2>/dev/null
}

bundle_pids() {
  ps -axww -o pid=,command= 2>/dev/null | awk -v self="$SELF_PID" -v parent="$PARENT_PID" -v r="$PREFIX_RAW" -v p="$PREFIX_REAL" -v lr="$LEGACY_PREFIX_RAW" -v lp="$LEGACY_PREFIX_REAL" '
    {
      pid = $1
      if (pid !~ /^[0-9]+$/ || pid == self || pid == parent) next
      sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "")
      if (index($0, r) == 1 || index($0, "/bin/sh " r) == 1 || index($0, "/bin/bash " r) == 1 ||
          index($0, p) == 1 || index($0, "/bin/sh " p) == 1 || index($0, "/bin/bash " p) == 1 ||
          (lr != "" && (index($0, lr) == 1 || index($0, "/bin/sh " lr) == 1 || index($0, "/bin/bash " lr) == 1)) ||
          (lp != "" && (index($0, lp) == 1 || index($0, "/bin/sh " lp) == 1 || index($0, "/bin/bash " lp) == 1))) {
        print pid
      }
    }
  '
}

wait_for_pids_exit() {
  max_ticks="$1"
  shift
  i=0
  while [ "$i" -lt "$max_ticks" ]; do
    still=0
    for p in "$@"; do
      if pid_alive "$p"; then
        still=1
        break
      fi
    done
    [ "$still" -eq 0 ] && return 0
    sleep 0.1
    i=$((i + 1))
  done
  return 1
}

if pid_alive "$OLD_PID"; then
  log "waiting for old_pid=${OLD_PID} graceful exit"
  if ! wait_for_pids_exit "$GRACE_TICKS" "$OLD_PID"; then
    log "old_pid=${OLD_PID} still alive after grace window; sending SIGTERM"
    kill -TERM "$OLD_PID" 2>/dev/null || true
    if ! wait_for_pids_exit "$TERM_TICKS" "$OLD_PID"; then
      log "old_pid=${OLD_PID} ignored SIGTERM; sending SIGKILL"
      kill -KILL "$OLD_PID" 2>/dev/null || true
      wait_for_pids_exit "$KILL_TICKS" "$OLD_PID" || true
    fi
  fi
fi

EXTRA_PIDS=$(bundle_pids | tr '\n' ' ')
if [ -n "${EXTRA_PIDS## }" ]; then
  log "found lingering bundle pids: ${EXTRA_PIDS}; sending SIGTERM"
  for p in $EXTRA_PIDS; do
    kill -TERM "$p" 2>/dev/null || true
  done
  if ! wait_for_pids_exit "$TERM_TICKS" $EXTRA_PIDS; then
    log "lingering bundle pids ignored SIGTERM; sending SIGKILL"
    for p in $EXTRA_PIDS; do
      kill -KILL "$p" 2>/dev/null || true
    done
    wait_for_pids_exit "$KILL_TICKS" $EXTRA_PIDS || true
  fi
fi

if pid_alive "$OLD_PID"; then
  log "FATAL: old_pid=${OLD_PID} survived SIGKILL; aborting swap"
  exit 1
fi
STILL_EXTRA=$(bundle_pids | tr '\n' ' ')
if [ -n "${STILL_EXTRA## }" ]; then
  log "FATAL: lingering bundle pids survived SIGKILL (${STILL_EXTRA}); aborting swap"
  exit 1
fi

sleep "$SETTLE_SECS"

if [ ! -d "$STAGED_APP" ]; then
  log "FATAL: staged app missing at ${STAGED_APP}"
  exit 1
fi

TMP_APP="${TARGET_APP}.updating-${SELF_PID}"
BACKUP_APP="${TARGET_APP}.backup-${SELF_PID}"
LEGACY_BACKUP=""
[ -n "$LEGACY_APP" ] && LEGACY_BACKUP="${LEGACY_APP}.legacy-backup-${SELF_PID}"
rm -rf "$TMP_APP" "$BACKUP_APP" 2>/dev/null || true
[ -n "$LEGACY_BACKUP" ] && rm -rf "$LEGACY_BACKUP" 2>/dev/null || true

SWAPPED=0
HAD_TARGET=0
if "$DITTO_BIN" "$STAGED_APP" "$TMP_APP" 2>>"$LOG_FILE"; then
  xattr -dr com.apple.quarantine "$TMP_APP" 2>/dev/null || true
  if [ -e "$TARGET_APP" ]; then
    HAD_TARGET=1
    if mv "$TARGET_APP" "$BACKUP_APP" 2>>"$LOG_FILE"; then
      if mv "$TMP_APP" "$TARGET_APP" 2>>"$LOG_FILE"; then
        SWAPPED=1
      else
        log "mv tmp->target failed; rolling back backup"
        mv "$BACKUP_APP" "$TARGET_APP" 2>>"$LOG_FILE" || true
        rm -rf "$TMP_APP" 2>/dev/null || true
      fi
    else
      rm -rf "$TMP_APP" 2>/dev/null || true
    fi
  elif mv "$TMP_APP" "$TARGET_APP" 2>>"$LOG_FILE"; then
    SWAPPED=1
  else
    rm -rf "$TMP_APP" 2>/dev/null || true
  fi
  if [ "$SWAPPED" -eq 1 ] && [ -n "$LEGACY_APP" ] && [ -e "$LEGACY_APP" ]; then
    if mv "$LEGACY_APP" "$LEGACY_BACKUP" 2>>"$LOG_FILE"; then
      rm -rf "$LEGACY_BACKUP" 2>/dev/null || true
    else
      log "mv legacy->backup failed; rolling back target"
      rm -rf "$TARGET_APP" 2>/dev/null || true
      [ "$HAD_TARGET" -eq 1 ] && mv "$BACKUP_APP" "$TARGET_APP" 2>>"$LOG_FILE" || true
      SWAPPED=0
    fi
  fi
  [ "$SWAPPED" -eq 1 ] && [ "$HAD_TARGET" -eq 1 ] && rm -rf "$BACKUP_APP" 2>/dev/null || true
else
  rm -rf "$TMP_APP" 2>/dev/null || true
fi

if [ "$SWAPPED" -ne 1 ] && [ "${ATMAMIS_UPDATE_SKIP_ADMIN_PROMPT:-${HERDR_UPDATE_SKIP_ADMIN_PROMPT:-0}}" != "1" ]; then
  log "direct swap failed; retrying via administrator privileges"
  if osascript - "$STAGED_APP" "$TARGET_APP" "$SELF_PID" "$LEGACY_APP" >>"$LOG_FILE" 2>&1 <<'APPLESCRIPT'
on run argv
  set srcApp to item 1 of argv
  set dstApp to item 2 of argv
  set helperPid to item 3 of argv
  set legApp to item 4 of argv
  set tmpApp to dstApp & ".updating-" & helperPid
  set bakApp to dstApp & ".backup-" & helperPid
  set cmd to "set -e; HAD_TARGET=0; rm -rf " & quoted form of tmpApp & " " & quoted form of bakApp & "; ditto " & quoted form of srcApp & " " & quoted form of tmpApp & "; (xattr -dr com.apple.quarantine " & quoted form of tmpApp & " || true); if [ -e " & quoted form of dstApp & " ]; then HAD_TARGET=1; mv " & quoted form of dstApp & " " & quoted form of bakApp & "; if ! mv " & quoted form of tmpApp & " " & quoted form of dstApp & "; then mv " & quoted form of bakApp & " " & quoted form of dstApp & " || true; rm -rf " & quoted form of tmpApp & "; exit 1; fi; else mv " & quoted form of tmpApp & " " & quoted form of dstApp & "; fi"
  if legApp is not "" and legApp is not dstApp then
    set legBak to legApp & ".legacy-backup-" & helperPid
    set cmd to cmd & "; if [ -e " & quoted form of legApp & " ]; then rm -rf " & quoted form of legBak & "; if mv " & quoted form of legApp & " " & quoted form of legBak & "; then rm -rf " & quoted form of legBak & "; else rm -rf " & quoted form of dstApp & " || true; [ \"$HAD_TARGET\" -eq 1 ] && mv " & quoted form of bakApp & " " & quoted form of dstApp & " || true; exit 1; fi; fi"
  end if
  set cmd to cmd & "; [ \"$HAD_TARGET\" -eq 1 ] && rm -rf " & quoted form of bakApp & " || true"
  do shell script cmd with administrator privileges
end run
APPLESCRIPT
  then
    SWAPPED=1
  else
    log "administrator swap cancelled or failed"
  fi
fi

if [ "$SWAPPED" -ne 1 ]; then
  log "ERROR: bundle swap failed; preserving staged app and exiting without relaunch"
  exit 1
fi

xattr -dr com.apple.quarantine "$TARGET_APP" 2>/dev/null || true
touch "$TARGET_APP" "$TARGET_APP/Contents/Info.plist" "$TARGET_APP/Contents/Resources/icon.icns" 2>/dev/null || true

rm -rf "$STAGED_APP" 2>/dev/null || true
if [ -n "$DMG_PATH" ]; then
  rm -f "$DMG_PATH" 2>/dev/null || true
fi

if [ -x "$LSREGISTER_BIN" ]; then
  [ -n "$LEGACY_APP" ] && "$LSREGISTER_BIN" -u "$LEGACY_APP" >>"$LOG_FILE" 2>&1 || true
  "$LSREGISTER_BIN" -f "$TARGET_APP" >>"$LOG_FILE" 2>&1 || true
fi

log "launching ${TARGET_APP} via ${OPEN_BIN}"
if ! "$OPEN_BIN" "$TARGET_APP" >>"$LOG_FILE" 2>&1; then
  log "first open failed; refreshing LaunchServices and retrying once"
  sleep 1
  if [ -x "$LSREGISTER_BIN" ]; then
    "$LSREGISTER_BIN" -f "$TARGET_APP" >>"$LOG_FILE" 2>&1 || true
  fi
  if ! "$OPEN_BIN" "$TARGET_APP" >>"$LOG_FILE" 2>&1; then
    log "ERROR: retry open failed"
    exit 1
  fi
fi
log "done"
"#
}

/// Detached macOS relaunch helper script (used by permission relaunch instead of
/// `tauri::AppHandle::restart()`, which launches `open -n -g` while the old PID is still alive).
pub fn macos_relaunch_script() -> &'static str {
    r#"#!/bin/sh
set -u

OLD_PID="${1:-}"
TARGET_APP="${2:-}"
LOG_FILE="${3:-}"
LOCK_DIR="${4:-}"

SCRIPT_DIR=$(dirname "$0")
[ -z "$LOG_FILE" ] && LOG_FILE="${SCRIPT_DIR}/relaunch.log"
[ -z "$LOCK_DIR" ] && LOCK_DIR="${SCRIPT_DIR}/relaunch.lock"

OPEN_BIN="${ATMAMIS_UPDATE_OPEN_BIN:-${HERDR_UPDATE_OPEN_BIN:-/usr/bin/open}}"
LSREGISTER_BIN="${ATMAMIS_UPDATE_LSREGISTER_BIN:-${HERDR_UPDATE_LSREGISTER_BIN:-/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister}}"
GRACE_TICKS="${ATMAMIS_UPDATE_GRACE_TICKS:-${HERDR_UPDATE_GRACE_TICKS:-50}}"
TERM_TICKS="${ATMAMIS_UPDATE_TERM_TICKS:-${HERDR_UPDATE_TERM_TICKS:-30}}"
KILL_TICKS="${ATMAMIS_UPDATE_KILL_TICKS:-${HERDR_UPDATE_KILL_TICKS:-30}}"
SETTLE_SECS="${ATMAMIS_UPDATE_SETTLE_SECS:-${HERDR_UPDATE_SETTLE_SECS:-0.3}}"

SELF_PID="$$"

log() {
  printf '%s [relaunch pid=%s] %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || echo now)" "$SELF_PID" "$*" >> "$LOG_FILE" 2>/dev/null || true
}

acquire_lock() {
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$SELF_PID" > "${LOCK_DIR}/pid" 2>/dev/null || true
    return 0
  fi
  if [ -f "${LOCK_DIR}/pid" ]; then
    HOLDER=$(cat "${LOCK_DIR}/pid" 2>/dev/null || true)
    if [ -n "$HOLDER" ] && ! kill -0 "$HOLDER" 2>/dev/null; then
      rm -rf "$LOCK_DIR" 2>/dev/null || true
      if mkdir "$LOCK_DIR" 2>/dev/null; then
        printf '%s\n' "$SELF_PID" > "${LOCK_DIR}/pid" 2>/dev/null || true
        return 0
      fi
    fi
  fi
  return 1
}

if ! acquire_lock; then
  log "another relaunch helper is already active; exiting"
  exit 0
fi

cleanup_lock() {
  rm -rf "$LOCK_DIR" 2>/dev/null || true
}
trap cleanup_lock EXIT INT TERM HUP

pid_alive() {
  p="$1"
  [ -n "$p" ] && kill -0 "$p" 2>/dev/null
}

wait_for_pid_exit() {
  max_ticks="$1"
  p="$2"
  i=0
  while [ "$i" -lt "$max_ticks" ]; do
    pid_alive "$p" || return 0
    sleep 0.1
    i=$((i + 1))
  done
  return 1
}

if pid_alive "$OLD_PID"; then
  if ! wait_for_pid_exit "$GRACE_TICKS" "$OLD_PID"; then
    log "old_pid=${OLD_PID} still alive; sending SIGTERM"
    kill -TERM "$OLD_PID" 2>/dev/null || true
    if ! wait_for_pid_exit "$TERM_TICKS" "$OLD_PID"; then
      log "old_pid=${OLD_PID} ignored SIGTERM; sending SIGKILL"
      kill -KILL "$OLD_PID" 2>/dev/null || true
      wait_for_pid_exit "$KILL_TICKS" "$OLD_PID" || true
    fi
  fi
fi

if pid_alive "$OLD_PID"; then
  log "FATAL: old_pid=${OLD_PID} survived SIGKILL; aborting relaunch"
  exit 1
fi

sleep "$SETTLE_SECS"
log "launching ${TARGET_APP} via ${OPEN_BIN}"
if ! "$OPEN_BIN" "$TARGET_APP" >>"$LOG_FILE" 2>&1; then
  log "first open failed; refreshing LaunchServices and retrying once"
  sleep 1
  if [ -x "$LSREGISTER_BIN" ]; then
    "$LSREGISTER_BIN" -f "$TARGET_APP" >>"$LOG_FILE" 2>&1 || true
  fi
  if ! "$OPEN_BIN" "$TARGET_APP" >>"$LOG_FILE" 2>&1; then
    log "ERROR: retry open failed"
    exit 1
  fi
fi
log "done"
"#
}

/// Detached Linux updater helper script (POSIX `/bin/sh` & `dash` compatible).
///
/// Mirrors the macOS #24 updater rigor for Linux AppImage and non-AppImage launches (#44):
/// 1. Persistent UTC-timestamped log file (`updates/apply-update-linux.log`) capturing all phases
///    and early-exit child stderr/stdout (never silently discarded to `/dev/null`).
/// 2. Atomic single-flight lockdir (`mkdir`) with stale dead-PID/empty-lock recovery and `trap`
///    cleanup of lockdir and temp files.
/// 3. Wait for `OLD_PID` graceful exit with `SIGTERM` -> `SIGKILL` escalation; hard-abort with
///    `FATAL` if `OLD_PID` survives `SIGKILL` without overwriting `DST_IMG`.
/// 4. Atomic AppImage replacement (`mv -f`) with cross-filesystem sibling temp copy + `chmod +x`
///    + atomic rename fallback; non-AppImage mode (`DST_IMG=""`) skips overwrite and launches
///    `NEW_IMG` only after `OLD_PID` exits.
/// 5. Early-exit launch probe with automatic one-shot `APPIMAGE_EXTRACT_AND_RUN=1` FUSE fallback
///    retry when direct AppImage launch exits rapidly with non-zero status.
/// 6. Injection-safe custom `HERDR_POCKET_DESKTOP_LAUNCHER` support (regular executable file
///    check + direct quoted exec, never `eval` or `sh -c`).
pub fn linux_apply_update_script() -> &'static str {
    r#"#!/bin/sh
# Detached Linux updater helper script (POSIX sh / dash compatible).
#
# Positional arguments:
#   $1 = OLD_PID   - PID of the exiting Herdr Pocket process
#   $2 = NEW_IMG   - path to the verified newly downloaded AppImage / executable
#   $3 = DST_IMG   - target AppImage path to replace atomically (empty for non-AppImage mode)
#   $4 = LOG_FILE  - persistent UTC log path (default: <script_dir>/apply-update-linux.log)
#   $5 = LOCK_DIR  - exclusive single-flight lockdir path (default: <script_dir>/apply-update-linux.lock)
#
# Optional environment variables:
#   HERDR_POCKET_DESKTOP_LAUNCHER   - custom executable launcher file path (quoted direct exec, never eval)
#   HERDR_POCKET_LAUNCHER_FILE      - optional persistent file holding custom launcher path (default: ~/.config/herdr-pocket/desktop-launcher)
#   HERDR_POCKET_CHILD_LOG          - persistent single-slot stdout/stderr log for relaunched child (default: <log_dir>/last-launch.log)
#   HERDR_UPDATE_GRACE_TICKS        - 0.1s ticks to wait for graceful OLD_PID exit (default: 100 = 10s)
#   HERDR_UPDATE_TERM_TICKS         - 0.1s ticks to wait after SIGTERM (default: 50 = 5s)
#   HERDR_UPDATE_KILL_TICKS         - 0.1s ticks to wait after SIGKILL (default: 30 = 3s)
#   HERDR_UPDATE_SETTLE_SECS        - brief post-exit settle delay before replace/launch (default: 0.2)
#   HERDR_POCKET_LAUNCH_PROBE_TICKS - 0.1s ticks to probe child for immediate non-zero exit (default: 15 = 1.5s)
#   HERDR_POCKET_LAUNCH_PROBE_MS    - alternative probe duration in milliseconds when *_TICKS is unset
#   HERDR_UPDATE_MV_BIN             - override mv command (for cross-filesystem fallback testing)
set -u

OLD_PID="${1:-}"
NEW_IMG="${2:-}"
DST_IMG="${3:-}"
LOG_FILE="${4:-}"
LOCK_DIR="${5:-}"

SCRIPT_DIR=$(dirname "$0")
[ -z "$LOG_FILE" ] && LOG_FILE="${SCRIPT_DIR}/apply-update-linux.log"
[ -z "$LOCK_DIR" ] && LOCK_DIR="${SCRIPT_DIR}/apply-update-linux.lock"

mkdir -p "$(dirname "$LOG_FILE")" "$(dirname "$LOCK_DIR")" 2>/dev/null || true

MV_BIN="${ATMAMIS_UPDATE_MV_BIN:-${HERDR_UPDATE_MV_BIN:-mv}}"
GRACE_TICKS="${ATMAMIS_UPDATE_GRACE_TICKS:-${HERDR_UPDATE_GRACE_TICKS:-100}}"
TERM_TICKS="${ATMAMIS_UPDATE_TERM_TICKS:-${HERDR_UPDATE_TERM_TICKS:-50}}"
KILL_TICKS="${ATMAMIS_UPDATE_KILL_TICKS:-${HERDR_UPDATE_KILL_TICKS:-30}}"
SETTLE_SECS="${ATMAMIS_UPDATE_SETTLE_SECS:-${HERDR_UPDATE_SETTLE_SECS:-0.2}}"

_PROBE_TICKS_ENV="${ATMAMIS_LAUNCH_PROBE_TICKS:-${HERDR_POCKET_LAUNCH_PROBE_TICKS:-}}"
_PROBE_MS_ENV="${ATMAMIS_LAUNCH_PROBE_MS:-${HERDR_POCKET_LAUNCH_PROBE_MS:-}}"
if [ -n "$_PROBE_TICKS_ENV" ]; then
  PROBE_TICKS="$_PROBE_TICKS_ENV"
elif [ -n "$_PROBE_MS_ENV" ]; then
  case "$_PROBE_MS_ENV" in
    ''|*[!0-9]*) PROBE_TICKS=15 ;;
    *) PROBE_TICKS=$(( (_PROBE_MS_ENV + 99) / 100 )) ;;
  esac
else
  PROBE_TICKS=15
fi

case "$GRACE_TICKS" in ''|*[!0-9]*) GRACE_TICKS=100 ;; esac
case "$TERM_TICKS" in ''|*[!0-9]*) TERM_TICKS=50 ;; esac
case "$KILL_TICKS" in ''|*[!0-9]*) KILL_TICKS=30 ;; esac
case "$PROBE_TICKS" in ''|*[!0-9]*) PROBE_TICKS=15 ;; esac

SELF_PID="$$"
DST_TMP=""
CHILD_LOG="${ATMAMIS_CHILD_LOG:-${HERDR_POCKET_CHILD_LOG:-$(dirname "$LOG_FILE")/last-launch.log}}"
LAST_CHILD_RC=0
HOLDER=""

log() {
  printf '%s [apply-update-linux pid=%s] %s\n' \
    "$(date -u '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || echo now)" \
    "$SELF_PID" \
    "$*" >> "$LOG_FILE" 2>/dev/null || true
}

is_positive_pid() {
  case "${1:-}" in
    ''|*[!0-9]*|0*) return 1 ;;
  esac
  [ "${#1}" -le 10 ] && [ "$1" -gt 1 ]
}

acquire_lock() {
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$SELF_PID" > "${LOCK_DIR}/pid" 2>/dev/null || true
    return 0
  fi

  HOLDER=""
  if [ -f "${LOCK_DIR}/pid" ]; then
    HOLDER=$(tr -d '[:space:]' < "${LOCK_DIR}/pid" 2>/dev/null || true)
  fi
  if [ -z "$HOLDER" ]; then
    sleep 0.1
    if [ -f "${LOCK_DIR}/pid" ]; then
      HOLDER=$(tr -d '[:space:]' < "${LOCK_DIR}/pid" 2>/dev/null || true)
    fi
  fi

  if is_positive_pid "$HOLDER" && kill -0 "$HOLDER" 2>/dev/null; then
    return 1
  fi

  log "lock: reclaiming stale lock (holder=${HOLDER:-empty})"
  rm -rf "$LOCK_DIR" 2>/dev/null || true
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$SELF_PID" > "${LOCK_DIR}/pid" 2>/dev/null || true
    return 0
  fi
  if [ -f "${LOCK_DIR}/pid" ]; then
    HOLDER=$(tr -d '[:space:]' < "${LOCK_DIR}/pid" 2>/dev/null || true)
  fi
  return 1
}

if ! acquire_lock; then
  log "another updater instance is active (holder=${HOLDER:-unknown}); exiting cleanly"
  exit 0
fi

cleanup() {
  [ -n "$DST_TMP" ] && rm -f "$DST_TMP" 2>/dev/null || true
  rm -rf "$LOCK_DIR" 2>/dev/null || true
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM
trap 'cleanup; exit 129' HUP

log "start old_pid=${OLD_PID} new_img=${NEW_IMG} dst_img=${DST_IMG:-<none>}"
log "lock acquired dir=${LOCK_DIR}"

pid_alive() {
  _p="${1:-}"
  is_positive_pid "$_p" && [ "$_p" -ne "$SELF_PID" ] && kill -0 "$_p" 2>/dev/null
}

wait_for_pid_exit() {
  _max_ticks="$1"
  _p="$2"
  _i=0
  while [ "$_i" -lt "$_max_ticks" ]; do
    pid_alive "$_p" || return 0
    sleep 0.1
    _i=$((_i + 1))
  done
  pid_alive "$_p" && return 1
  return 0
}

if pid_alive "$OLD_PID"; then
  log "waiting old pid=${OLD_PID} graceful exit (ticks=${GRACE_TICKS})"
  if ! wait_for_pid_exit "$GRACE_TICKS" "$OLD_PID"; then
    log "waiting old pid=${OLD_PID} still alive after grace window; sending SIGTERM"
    kill -TERM "$OLD_PID" 2>/dev/null || true
    if ! wait_for_pid_exit "$TERM_TICKS" "$OLD_PID"; then
      log "waiting old pid=${OLD_PID} ignored SIGTERM; sending SIGKILL"
      kill -KILL "$OLD_PID" 2>/dev/null || true
      wait_for_pid_exit "$KILL_TICKS" "$OLD_PID" || true
    fi
  fi
fi

if pid_alive "$OLD_PID"; then
  log "FATAL: old_pid=${OLD_PID} survived SIGKILL; aborting without overwriting target"
  exit 1
fi

sleep "$SETTLE_SECS"

if [ -z "$NEW_IMG" ] || [ ! -f "$NEW_IMG" ]; then
  log "FATAL: staged image missing at ${NEW_IMG:-<empty>}"
  exit 1
fi

LAUNCH_TARGET="$NEW_IMG"
if [ -n "$DST_IMG" ]; then
  DST_DIR=$(dirname "$DST_IMG")
  mkdir -p "$DST_DIR" 2>>"$LOG_FILE" || true
  NEW_REAL="$(cd "$(dirname "$NEW_IMG")" 2>/dev/null && pwd -P)/$(basename "$NEW_IMG")"
  DST_REAL="$(cd "$DST_DIR" 2>/dev/null && pwd -P)/$(basename "$DST_IMG")"
  if [ "$NEW_IMG" = "$DST_IMG" ] || [ "$NEW_REAL" = "$DST_REAL" ]; then
    log "replace: new_img equals dst_img (${DST_IMG}); skipping move"
    chmod +x "$DST_IMG" 2>>"$LOG_FILE" || true
    log "chmod: ensured +x on ${DST_IMG}"
    LAUNCH_TARGET="$DST_IMG"
  elif "$MV_BIN" -f "$NEW_IMG" "$DST_IMG" 2>>"$LOG_FILE"; then
    log "replace: atomic mv ${NEW_IMG} -> ${DST_IMG} succeeded"
    chmod +x "$DST_IMG" 2>>"$LOG_FILE" || true
    log "chmod: ensured +x on ${DST_IMG}"
    LAUNCH_TARGET="$DST_IMG"
  else
    log "replace: direct mv failed; copying to sibling temp file for atomic swap"
    DST_TMP="${DST_IMG}.updating.${SELF_PID}"
    rm -f "$DST_TMP" 2>/dev/null || true
    if (cp -p "$NEW_IMG" "$DST_TMP" 2>>"$LOG_FILE" || cp "$NEW_IMG" "$DST_TMP" 2>>"$LOG_FILE") \
      && chmod +x "$DST_TMP" 2>>"$LOG_FILE" \
      && "$MV_BIN" -f "$DST_TMP" "$DST_IMG" 2>>"$LOG_FILE"; then
      DST_TMP=""
      rm -f "$NEW_IMG" 2>/dev/null || true
      chmod +x "$DST_IMG" 2>>"$LOG_FILE" || true
      log "replace: cross-filesystem sibling copy + atomic mv -> ${DST_IMG} succeeded"
      log "chmod: ensured +x on ${DST_IMG}"
      LAUNCH_TARGET="$DST_IMG"
    else
      rm -f "$DST_TMP" 2>/dev/null || true
      DST_TMP=""
      log "replace: sibling fallback failed for ${DST_IMG}; preserving ${NEW_IMG} and falling back to staged image"
      chmod +x "$NEW_IMG" 2>>"$LOG_FILE" || true
      log "chmod: ensured +x on ${NEW_IMG}"
      LAUNCH_TARGET="$NEW_IMG"
    fi
  fi
else
  log "replace: skipped (non-AppImage mode)"
  chmod +x "$NEW_IMG" 2>>"$LOG_FILE" || true
  log "chmod: ensured +x on ${NEW_IMG}"
  LAUNCH_TARGET="$NEW_IMG"
fi

child_is_zombie() {
  _stat=$(ps -o stat= -p "$1" 2>/dev/null | tr -d '[:space:]')
  case "$_stat" in
    Z*) return 0 ;;
    *) return 1 ;;
  esac
}

dump_probe_output() {
  _rc="$1"
  if [ -s "$CHILD_LOG" ]; then
    log "probe: child output (rc=${_rc}):"
    sed -n '1,200p' "$CHILD_LOG" >> "$LOG_FILE" 2>/dev/null || true
  fi
}

launch_and_probe() {
  _mode="$1"
  shift
  LAST_CHILD_RC=0
  mkdir -p "$(dirname "$CHILD_LOG")" 2>/dev/null || true
  : > "$CHILD_LOG" 2>/dev/null || true

  if [ "$_mode" = "fuse-fallback" ]; then
    log "fuse-fallback: retrying with APPIMAGE_EXTRACT_AND_RUN=1 target=$1"
    APPIMAGE_EXTRACT_AND_RUN=1 "$@" </dev/null >"$CHILD_LOG" 2>&1 &
  else
    log "launch: starting $1"
    "$@" </dev/null >"$CHILD_LOG" 2>&1 &
  fi
  _child_pid=$!
  log "probe: monitoring child pid=${_child_pid} (mode=${_mode} ticks=${PROBE_TICKS} child_log=${CHILD_LOG})"

  _tick=0
  _exited=0
  while [ "$_tick" -lt "$PROBE_TICKS" ]; do
    if ! kill -0 "$_child_pid" 2>/dev/null || child_is_zombie "$_child_pid"; then
      _exited=1
      break
    fi
    sleep 0.1
    _tick=$((_tick + 1))
  done

  if [ "$_exited" -eq 0 ]; then
    if ! kill -0 "$_child_pid" 2>/dev/null || child_is_zombie "$_child_pid"; then
      _exited=1
    fi
  fi

  if [ "$_exited" -eq 1 ]; then
    _rc=0
    wait "$_child_pid" 2>/dev/null || _rc=$?
    LAST_CHILD_RC="$_rc"
    if [ "$_rc" -eq 0 ]; then
      log "probe: child pid=${_child_pid} exited cleanly (rc=0 mode=${_mode})"
      return 0
    fi
    log "probe: child pid=${_child_pid} exited early with rc=${_rc} (mode=${_mode})"
    dump_probe_output "$_rc"
    return 1
  fi

  # Keep the single-slot CHILD_LOG attached on disk (never unlinked while child runs) so post-probe
  # WebKitWebProcess / GStreamer stderr remains diagnosable (#48).
  log "probe: child pid=${_child_pid} alive after probe window (mode=${_mode} child_log=${CHILD_LOG})"
  return 0
}

USE_LAUNCHER=0
LAUNCHER="${ATMAMIS_DESKTOP_LAUNCHER:-${HERDR_POCKET_DESKTOP_LAUNCHER:-}}"
LAUNCHER_SOURCE="env"
if [ -z "$LAUNCHER" ]; then
  _cfg_base="${XDG_CONFIG_HOME:-${HOME:-}/.config}"
  LAUNCHER_FILE="${ATMAMIS_LAUNCHER_FILE:-${HERDR_POCKET_LAUNCHER_FILE:-}}"
  if [ -z "$LAUNCHER_FILE" ]; then
    if [ -f "${_cfg_base}/atmamis/desktop-launcher" ]; then
      LAUNCHER_FILE="${_cfg_base}/atmamis/desktop-launcher"
    else
      LAUNCHER_FILE="${_cfg_base}/herdr-pocket/desktop-launcher"
    fi
  fi
  if [ -n "$LAUNCHER_FILE" ] && [ -f "$LAUNCHER_FILE" ] && [ -r "$LAUNCHER_FILE" ]; then
    LAUNCHER=$(sed -n '/^[[:space:]]*#/d; /[^[:space:]]/{s/^[[:space:]]*//;s/[[:space:]]*$//;p;q;}' "$LAUNCHER_FILE" 2>/dev/null || true)
    LAUNCHER_SOURCE="file:${LAUNCHER_FILE}"
  fi
fi
if [ -n "$LAUNCHER" ]; then
  if [ -f "$LAUNCHER" ] && [ -x "$LAUNCHER" ]; then
    USE_LAUNCHER=1
    log "launch: custom ATMAMIS_DESKTOP_LAUNCHER=${LAUNCHER} accepted (source=${LAUNCHER_SOURCE})"
  else
    log "WARN: ignoring invalid/non-executable HERDR_POCKET_DESKTOP_LAUNCHER (ATMAMIS_DESKTOP_LAUNCHER)=${LAUNCHER} (source=${LAUNCHER_SOURCE}); falling back to direct launch"
  fi
fi

if [ "$USE_LAUNCHER" -eq 1 ]; then
  export ATMAMIS_DESKTOP_LAUNCHER="$LAUNCHER"
  export HERDR_POCKET_DESKTOP_LAUNCHER="$LAUNCHER"
  if ! launch_and_probe direct "$LAUNCHER" "$LAUNCH_TARGET"; then
    log "FATAL: custom launcher exited early with rc=${LAST_CHILD_RC}"
    exit 1
  fi
else
  if ! launch_and_probe direct "$LAUNCH_TARGET"; then
    if [ "${APPIMAGE_EXTRACT_AND_RUN:-0}" != "1" ]; then
      if ! launch_and_probe fuse-fallback "$LAUNCH_TARGET"; then
        log "FATAL: launch failed even after APPIMAGE_EXTRACT_AND_RUN=1 fallback (rc=${LAST_CHILD_RC})"
        exit 1
      fi
    else
      log "FATAL: launch failed with APPIMAGE_EXTRACT_AND_RUN already enabled (rc=${LAST_CHILD_RC})"
      exit 1
    fi
  fi
fi

log "done"
"#
}

#[cfg(unix)]
pub fn spawn_detached_shell_script(
    script_path: &Path,
    args: &[String],
) -> Result<std::process::Child, String> {
    use std::os::unix::process::CommandExt;
    let mut cmd = Command::new("/bin/sh");
    cmd.arg(script_path)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // SAFETY: `setsid()` is async-signal-safe (POSIX.1-2001). Placing the helper in a fresh
    // session & process group detaches it from the exiting app's macOS LaunchServices job.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    cmd.spawn().map_err(|e| format!("启动更新助手失败: {e}"))
}

pub(crate) fn exit_app_with_watchdog(app: &AppHandle, watchdog_delay: Duration) {
    crate::mark_force_exit();
    let _ = std::thread::Builder::new()
        .name("pocket-exit-watchdog".into())
        .spawn(move || {
            std::thread::sleep(watchdog_delay);
            std::process::exit(0);
        });
    app.exit(0);
}

#[cfg(target_os = "macos")]
pub(crate) fn spawn_macos_relaunch_helper(target_app: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let dir = updates_dir()?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建重启助手目录失败: {e}"))?;
    let script_path = dir.join("relaunch.sh");
    let log_path = dir.join("relaunch.log");
    let lock_path = dir.join("relaunch.lock");
    fs::write(&script_path, macos_relaunch_script())
        .map_err(|e| format!("写入重启脚本失败: {e}"))?;
    fs::set_permissions(&script_path, fs::Permissions::from_mode(0o700))
        .map_err(|e| format!("设置重启脚本权限失败: {e}"))?;
    let args = vec![
        std::process::id().to_string(),
        target_app.to_string_lossy().into_owned(),
        log_path.to_string_lossy().into_owned(),
        lock_path.to_string_lossy().into_owned(),
    ];
    spawn_detached_shell_script(&script_path, &args)?;
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubReleaseAsset {
    pub name: String,
    pub size: u64,
    pub browser_download_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubLatestRelease {
    pub version: String,
    pub tag_name: String,
    pub html_url: String,
    pub published_at: String,
    pub body: String,
    pub prerelease: bool,
    pub assets: Vec<GithubReleaseAsset>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressEvent {
    pub phase: &'static str,
    pub version: String,
    pub downloaded_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub percent: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedUpdateResult {
    pub version: String,
    pub ready: bool,
}

#[derive(Debug, Clone)]
struct StagedUpdate {
    version: String,
    staged_path: PathBuf,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    installer_path: Option<PathBuf>,
}

fn staged_slot() -> &'static Mutex<Option<StagedUpdate>> {
    static SLOT: OnceLock<Mutex<Option<StagedUpdate>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

#[derive(Debug, Deserialize)]
struct ApiRelease {
    tag_name: Option<String>,
    html_url: Option<String>,
    published_at: Option<String>,
    body: Option<String>,
    draft: Option<bool>,
    prerelease: Option<bool>,
    assets: Option<Vec<ApiAsset>>,
}

#[derive(Debug, Deserialize)]
struct ApiAsset {
    name: Option<String>,
    size: Option<u64>,
    browser_download_url: Option<String>,
    digest: Option<String>,
}

fn prune_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(())).lock().unwrap_or_else(|e| e.into_inner())
}

fn log_prune_report(trigger: &str, report: &PruneReport) {
    if report.removed_files > 0 || report.removed_dirs > 0 || report.warnings > 0 {
        crate::logging::info(
            "updater",
            "pruned updates directory",
            serde_json::json!({
                "trigger": trigger, "removedFiles": report.removed_files, "removedDirs": report.removed_dirs,
                "freedBytes": report.freed_bytes, "skippedSymlinks": report.skipped_symlinks, "warnings": report.warnings,
            }),
        );
    }
}

pub(crate) fn spawn_startup_prune(current_version: String) {
    let _ = std::thread::Builder::new().name("pocket-update-prune".into()).spawn(move || {
        let _ = crate::qos::set_current_thread_qos(crate::qos::QosClass::Background);
        let _lock = prune_lock();
        if DOWNLOADING.load(Ordering::SeqCst) || is_applying_update() { return; }
        let Ok(dir) = updates_dir() else { return; };
        let mut preserve_names = std::collections::BTreeSet::new();
        insert_running_exe_if_inside(&dir, &mut preserve_names);
        if let Ok(guard) = staged_slot().lock() {
            if let Some(s) = guard.as_ref() {
                for p in [Some(&s.staged_path), s.installer_path.as_ref()].into_iter().flatten() {
                    if let Some(name) = top_entry_name_under(&dir, p) { preserve_names.insert(name); }
                }
            }
        }
        let report = prune_updates_dir(
            &dir,
            PruneUpdatesOptions {
                current_version: Some(current_version),
                preserve_names,
                download_in_flight: false,
                is_startup: true,
                now: std::time::SystemTime::now(),
                should_abort: Some(Arc::new(|| DOWNLOADING.load(Ordering::SeqCst) || is_applying_update())),
            },
        );
        log_prune_report("startup", &report);
    });
}

fn api_release_to_github_latest(parsed: ApiRelease) -> Option<GithubLatestRelease> {
    if parsed.draft == Some(true) {
        return None;
    }
    let tag_name = parsed.tag_name.unwrap_or_default().trim().to_string();
    let version = tag_name.trim_start_matches(['v', 'V']).to_string();
    if !is_valid_semver_tag(&version) {
        return None;
    }
    let prerelease = parsed.prerelease == Some(true) || version.contains('-');
    let mut assets: Vec<GithubReleaseAsset> = parsed
        .assets
        .unwrap_or_default()
        .into_iter()
        .filter_map(|a| {
            let name = a.name?;
            let url = a.browser_download_url?;
            let sha256 = a
                .digest
                .as_deref()
                .and_then(|d| d.strip_prefix("sha256:"))
                .map(|h| h.trim().to_ascii_lowercase())
                .filter(|h| is_hex_sha256(h));
            Some(GithubReleaseAsset {
                name,
                size: a.size.unwrap_or(0),
                browser_download_url: url,
                sha256,
            })
        })
        .collect();
    assets.sort_by_key(|a| release_sources::asset_brand_priority(&a.name));
    Some(GithubLatestRelease {
        version,
        tag_name,
        html_url: parsed.html_url.unwrap_or_default(),
        published_at: parsed.published_at.unwrap_or_default(),
        body: parsed.body.unwrap_or_default(),
        prerelease,
        assets,
    })
}

fn is_hex_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn hex_encode(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn macos_current_app_bundle(exe: &Path) -> Option<PathBuf> {
    for anc in exe.ancestors() {
        if anc.extension().and_then(|e| e.to_str()) == Some("app") {
            return Some(anc.to_path_buf());
        }
    }
    None
}

fn updates_dir() -> Result<PathBuf, String> {
    if let Some(dir) = crate::brand::explicit_state_dir_env() {
        return Ok(dir.join("updates"));
    }
    #[cfg(not(windows))]
    if crate::trial_isolation::is_trial_isolated() {
        return Err("本地隔离试用包已禁用应用更新".to_string());
    }
    let base = crate::brand::state_dir().ok_or_else(|| "无法定位本地更新目录".to_string())?;
    Ok(base.join("updates"))
}

fn source_host_label(raw_url: &str) -> String {
    if raw_url.starts_with("https://github.com/") {
        return "github.com".into();
    }
    url::Url::parse(raw_url)
        .ok()
        .and_then(|u| u.host_str().map(ToString::to_string))
        .unwrap_or_else(|| "mirror".into())
}

fn file_sha256(path: &Path) -> Result<String, String> {
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut f, &mut hasher).map_err(|e| e.to_string())?;
    Ok(hex_encode(&hasher.finalize()))
}

fn emit_progress(app: &AppHandle, ev: UpdateProgressEvent) {
    let _ = app.emit("update://progress", ev);
}

#[tauri::command]
pub fn update_cancel_download() -> bool {
    DOWNLOAD_EPOCH.fetch_add(1, Ordering::SeqCst);
    DOWNLOADING.load(Ordering::SeqCst)
}

#[tauri::command]
pub async fn update_fetch_github_latest(
    timeout_ms: Option<u64>,
    channel: Option<String>,
) -> Result<GithubLatestRelease, String> {
    let is_beta = channel
        .as_deref()
        .map(|s| s.trim().eq_ignore_ascii_case("beta"))
        .unwrap_or(false);
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(4500).clamp(1000, 15_000));
    let [primary, fallback] = release_sources::github_api_urls(is_beta);
    let send = |url: &str| {
        crate::net::client()
            .get(url)
            .header("Accept", "application/vnd.github+json")
            .header("Cache-Control", "no-cache")
            .header("Pragma", "no-cache")
            .timeout(timeout)
            .send()
    };
    let res = match send(&primary).await {
        Ok(r) if matches!(r.status().as_u16(), 404 | 410) => send(&fallback).await,
        Err(_) => send(&fallback).await,
        ok => ok,
    }
    .map_err(|e| {
        if e.is_timeout() { "GitHub Release 查询超时".to_string() } else { format!("GitHub Release 查询失败: {e}") }
    })?;
    if !res.status().is_success() {
        return Err(format!("GitHub API HTTP {}", res.status().as_u16()));
    }
    let body_bytes = res.bytes().await.map_err(|_| "读取 GitHub 响应失败".to_string())?;
    if body_bytes.len() > 2 * 1024 * 1024 {
        return Err("GitHub Release 响应过大".into());
    }
    if is_beta {
        let list: Vec<ApiRelease> = serde_json::from_slice(&body_bytes)
            .map_err(|e| format!("解析 GitHub JSON 失败: {e}"))?;
        let mut best: Option<GithubLatestRelease> = None;
        for item in list {
            let Some(rel) = api_release_to_github_latest(item) else {
                continue;
            };
            let take = match &best {
                None => true,
                Some(cur) => compare_semver_str(&rel.version, &cur.version) == std::cmp::Ordering::Greater,
            };
            if take {
                best = Some(rel);
            }
        }
        return best.ok_or_else(|| "GitHub 未找到可用发布版本".into());
    }
    let parsed: ApiRelease =
        serde_json::from_slice(&body_bytes).map_err(|e| format!("解析 GitHub JSON 失败: {e}"))?;
    let rel = api_release_to_github_latest(parsed).ok_or_else(|| "GitHub Release 版本号无效".to_string())?;
    if rel.prerelease {
        return Err("正式通道已忽略测试版 Release".into());
    }
    Ok(rel)
}

#[cfg(target_os = "macos")]
fn stage_macos_dmg(dmg_path: &Path, stage_root: &Path) -> Result<PathBuf, String> {
    struct MountGuard(PathBuf);
    impl Drop for MountGuard {
        fn drop(&mut self) {
            let _ = Command::new("hdiutil")
                .args(["detach", &self.0.to_string_lossy(), "-force"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            let _ = fs::remove_dir(&self.0);
        }
    }

    let mnt = stage_root.join(format!("mnt-{}", std::process::id()));
    let _ = fs::remove_dir_all(&mnt);
    fs::create_dir_all(&mnt).map_err(|e| format!("创建挂载目录失败: {e}"))?;

    let attach = Command::new("hdiutil")
        .args([
            "attach",
            "-nobrowse",
            "-readonly",
            "-noverify",
            "-mountpoint",
            &mnt.to_string_lossy(),
            &dmg_path.to_string_lossy(),
        ])
        .output()
        .map_err(|e| format!("启动 hdiutil 失败: {e}"))?;
    if !attach.status.success() {
        let stderr = String::from_utf8_lossy(&attach.stderr).trim().to_string();
        let _ = fs::remove_dir(&mnt);
        return Err(format!("挂载更新镜像失败: {stderr}"));
    }
    let _guard = MountGuard(mnt.clone());

    let src_app = macos_bundle::pick_dmg_app_bundle(&mnt)
        .ok_or_else(|| "安装包内未找到 Atmamis.app".to_string())?;
    let bundle_name = src_app
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(crate::brand::NEW_APP_BUNDLE_NAME);
    let staged_dir = stage_root.join("staged");
    let _ = fs::remove_dir_all(staged_dir.join(crate::brand::NEW_APP_BUNDLE_NAME));
    let _ = fs::remove_dir_all(staged_dir.join(crate::brand::LEGACY_APP_BUNDLE_NAME));
    let staged_app = staged_dir.join(bundle_name);
    let _ = fs::remove_dir_all(&staged_app);
    fs::create_dir_all(&staged_dir).map_err(|e| format!("创建暂存目录失败: {e}"))?;

    let ditto = Command::new("ditto")
        .arg(&src_app)
        .arg(&staged_app)
        .output()
        .map_err(|e| format!("复制更新包失败: {e}"))?;
    if !ditto.status.success() {
        let stderr = String::from_utf8_lossy(&ditto.stderr).trim().to_string();
        return Err(format!("解压新版本失败: {stderr}"));
    }

    let _ = Command::new("xattr")
        .args(["-dr", "com.apple.quarantine", &staged_app.to_string_lossy()])
        .output();

    maybe_resign_adhoc_macos_app(&staged_app);

    let sign_check = Command::new("codesign")
        .args(["--verify", "--deep", "--strict", &staged_app.to_string_lossy()])
        .output()
        .map_err(|e| format!("执行签名校验失败: {e}"))?;
    if !sign_check.status.success() {
        let stderr = String::from_utf8_lossy(&sign_check.stderr).trim().to_string();
        let _ = fs::remove_dir_all(&staged_app);
        return Err(format!("新版本应用签名校验未通过: {stderr}"));
    }

    Ok(staged_app)
}

#[cfg(any(target_os = "macos", test))]
pub fn pick_preferred_codesign_identity(find_identity_stdout: &str) -> Option<String> {
    let mut local_signer: Option<String> = None;
    let mut legacy_local_signer: Option<String> = None;
    let mut dev_id: Option<String> = None;
    let mut apple_dev: Option<String> = None;

    for raw in find_identity_stdout.lines() {
        let line = raw.trim();
        if line.contains("CSSMERR_") || line.contains("REVOKED") {
            continue;
        }
        let Some((_, rest)) = line.split_once(')') else {
            continue;
        };
        let rest = rest.trim();
        let mut parts = rest.splitn(2, char::is_whitespace);
        let sha = parts.next().unwrap_or("").trim();
        if sha.len() != 40 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let label = parts.next().unwrap_or("").trim();
        let sha_upper = sha.to_ascii_uppercase();
        if label.contains(LOCAL_SIGNER_CN) && local_signer.is_none() {
            local_signer = Some(sha_upper);
        } else if label.contains(LEGACY_LOCAL_SIGNER_CN) && legacy_local_signer.is_none() {
            legacy_local_signer = Some(sha_upper);
        } else if label.contains("Developer ID Application:") && dev_id.is_none() {
            dev_id = Some(sha_upper);
        } else if label.contains("Apple Development:") && apple_dev.is_none() {
            apple_dev = Some(sha_upper);
        }
    }

    local_signer.or(legacy_local_signer).or(dev_id).or(apple_dev)
}

#[cfg(target_os = "macos")]
fn query_valid_codesign_identity() -> Option<String> {
    let list_out = Command::new("security")
        .args(["find-identity", "-v", "-p", "codesigning"])
        .output()
        .ok()?;
    if !list_out.status.success() {
        return None;
    }
    let list_stdout = String::from_utf8_lossy(&list_out.stdout);
    pick_preferred_codesign_identity(&list_stdout)
}

#[cfg(target_os = "macos")]
fn ensure_local_codesign_identity() -> Option<String> {
    if let Some(existing) = query_valid_codesign_identity() {
        return Some(existing);
    }

    let home = std::env::var_os("HOME")?;
    let keychain = PathBuf::from(&home).join("Library/Keychains/login.keychain-db");
    if !keychain.exists() {
        return None;
    }

    let tmp_dir = std::env::temp_dir().join(format!("herdr-signer-{}", std::process::id()));
    let _ = fs::create_dir_all(&tmp_dir);
    let key_path = tmp_dir.join("signer.key");
    let cert_path = tmp_dir.join("signer.crt");
    let p12_path = tmp_dir.join("signer.p12");
    let cfg_path = tmp_dir.join("signer.cnf");
    let openssl_cfg = "[req]\ndistinguished_name=dn\n[dn]\n[v3_cs]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,codeSigning\n";
    let _ = fs::write(&cfg_path, openssl_cfg);

    let openssl_bin = if Path::new("/usr/bin/openssl").exists() {
        "/usr/bin/openssl"
    } else {
        "openssl"
    };

    let gen = Command::new(openssl_bin)
        .args([
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "3650",
            "-subj",
            &format!("/CN={LOCAL_SIGNER_CN}"),
            "-extensions",
            "v3_cs",
            "-config",
            &cfg_path.to_string_lossy(),
            "-keyout",
            &key_path.to_string_lossy(),
            "-out",
            &cert_path.to_string_lossy(),
        ])
        .output();

    let imported = match gen {
        Ok(o) if o.status.success() => {
            let p12 = Command::new(openssl_bin)
                .args([
                    "pkcs12",
                    "-export",
                    "-out",
                    &p12_path.to_string_lossy(),
                    "-inkey",
                    &key_path.to_string_lossy(),
                    "-in",
                    &cert_path.to_string_lossy(),
                    "-passout",
                    "pass:",
                ])
                .output();
            match p12 {
                Ok(po) if po.status.success() => {
                    let imp = Command::new("security")
                        .args([
                            "import",
                            &p12_path.to_string_lossy(),
                            "-k",
                            &keychain.to_string_lossy(),
                            "-P",
                            "",
                            "-T",
                            "/usr/bin/codesign",
                        ])
                        .output();
                    matches!(imp, Ok(io) if io.status.success())
                }
                _ => false,
            }
        }
        _ => false,
    };
    let _ = fs::remove_dir_all(&tmp_dir);
    if imported {
        query_valid_codesign_identity()
    } else {
        None
    }
}

#[cfg(target_os = "macos")]
fn maybe_resign_adhoc_macos_app(staged_app: &Path) {
    let info = match Command::new("codesign")
        .args(["-dv", &staged_app.to_string_lossy()])
        .output()
    {
        Ok(o) => o,
        Err(_) => return,
    };
    let stderr = String::from_utf8_lossy(&info.stderr);
    // Preserve Apple Developer ID / notarized bundles untouched; only upgrade ad-hoc CI builds.
    if !stderr.contains("Signature=adhoc") {
        return;
    }
    let Some(identity) = ensure_local_codesign_identity() else {
        return;
    };
    let ent_dir = std::env::temp_dir().join(format!("herdr-ent-{}", std::process::id()));
    let _ = fs::create_dir_all(&ent_dir);
    let ent_path = ent_dir.join("entitlements.plist");
    if fs::write(&ent_path, include_bytes!("../entitlements.plist")).is_ok() {
        let _ = Command::new("codesign")
            .args([
                "--force",
                "--deep",
                "--options",
                "runtime",
                "--timestamp=none",
                "--entitlements",
                &ent_path.to_string_lossy(),
                "--sign",
                &identity,
                &staged_app.to_string_lossy(),
            ])
            .output();
    }
    let _ = fs::remove_dir_all(&ent_dir);
}

#[tauri::command]
pub async fn update_download_and_stage(
    app: AppHandle,
    version: String,
    asset_name: String,
    urls: Vec<String>,
    expected_sha256: String,
) -> Result<StagedUpdateResult, String> {
    let clean_ver = version.trim().trim_start_matches(['v', 'V']).to_string();
    if !release_sources::valid_path_version(&clean_ver) {
        return Err("更新版本号格式无效".into());
    }
    let sha_expected = expected_sha256.trim().to_ascii_lowercase();
    if !is_hex_sha256(&sha_expected) {
        return Err("缺少有效的 SHA-256 校验值".into());
    }
    let valid_urls: Vec<String> = urls
        .into_iter()
        .filter(|u| release_sources::for_version(u, &asset_name, &clean_ver))
        .collect();
    if valid_urls.is_empty() {
        return Err("没有可用的合法下载地址".into());
    }
    if DOWNLOADING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("已有更新正在下载中".into());
    }
    let epoch = DOWNLOAD_EPOCH.load(Ordering::SeqCst);
    let _dl_guard = DownloadGuard;
    drop(prune_lock());

    let dir = updates_dir()?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建更新目录失败: {e}"))?;
    let final_path = dir.join(&asset_name);
    let part_path = dir.join(format!("{asset_name}.part"));

    let mut already_verified = false;
    if final_path.is_file() {
        if let Ok(existing_sha) = file_sha256(&final_path) {
            if existing_sha == sha_expected {
                already_verified = true;
                emit_progress(
                    &app,
                    UpdateProgressEvent {
                        phase: "verifying",
                        version: clean_ver.clone(),
                        downloaded_bytes: fs::metadata(&final_path).map(|m| m.len()).unwrap_or(0),
                        total_bytes: fs::metadata(&final_path).ok().map(|m| m.len()),
                        percent: Some(100),
                        source: None,
                        message: Some("已找到校验通过的安装包".into()),
                    },
                );
            } else {
                let _ = fs::remove_file(&final_path);
            }
        }
    }

    if !already_verified {
        let mut last_err = String::from("下载失败");
        let mut succeeded = false;
        let mut superseded = false;
        let mut candidates = probe_release_sources(client_for_updater()?, &valid_urls).await;
        // Do not contact the other spelling unless all configured candidates failed.
        if let Some(url) = release_sources::direct_fallback(&valid_urls, &clean_ver, &asset_name) {
            candidates.push(ProbedSource {
                url,
                ok: false,
                supports_range: false,
                total_bytes: None,
                latency_ms: 0,
                orig_idx: candidates.len(),
            });
        }
        if DOWNLOAD_EPOCH.load(Ordering::SeqCst) != epoch {
            return Err("SUPERSEDED_BY_NEWER_RELEASE".into());
        }
        let candidate_count = candidates.len();

        for (cand_idx, cand) in candidates.into_iter().enumerate() {
            if DOWNLOAD_EPOCH.load(Ordering::SeqCst) != epoch {
                let _ = fs::remove_file(&part_path);
                superseded = true;
                break;
            }
            let has_fallback = cand_idx + 1 < candidate_count;
            let url = cand.url;
            let source = source_host_label(&url);
            let _ = fs::remove_file(&part_path);
            emit_progress(
                &app,
                UpdateProgressEvent {
                    phase: "downloading",
                    version: clean_ver.clone(),
                    downloaded_bytes: 0,
                    total_bytes: cand.total_bytes,
                    percent: Some(0),
                    source: Some(source.clone()),
                    message: Some(format!("正在连接 {source}…")),
                },
            );

            let dl_res = if cand.supports_range
                && cand
                    .total_bytes
                    .is_some_and(|n| n >= PARALLEL_THRESHOLD_BYTES && n <= MAX_ASSET_BYTES)
            {
                let total = cand.total_bytes.unwrap_or(0);
                download_parallel_range(
                    &app,
                    &clean_ver,
                    &source,
                    &url,
                    total,
                    &part_path,
                    has_fallback,
                    epoch,
                )
                .await
            } else {
                download_single_stream(
                    &app,
                    &clean_ver,
                    &source,
                    &url,
                    &part_path,
                    has_fallback,
                    epoch,
                )
                .await
            };

            let downloaded = match dl_res {
                Ok(n) => n,
                Err(e) => {
                    let _ = fs::remove_file(&part_path);
                    if e == "SUPERSEDED_BY_NEWER_RELEASE" {
                        superseded = true;
                        break;
                    }
                    last_err = e;
                    continue;
                }
            };

            emit_progress(
                &app,
                UpdateProgressEvent {
                    phase: "verifying",
                    version: clean_ver.clone(),
                    downloaded_bytes: downloaded,
                    total_bytes: Some(downloaded),
                    percent: Some(100),
                    source: Some(source.clone()),
                    message: Some("正在校验 SHA-256…".into()),
                },
            );

            let digest_hex = match file_sha256(&part_path) {
                Ok(h) => h,
                Err(e) => {
                    let _ = fs::remove_file(&part_path);
                    last_err = format!("计算安装包校验和失败: {e}");
                    continue;
                }
            };
            if digest_hex != sha_expected {
                let _ = fs::remove_file(&part_path);
                last_err = format!("{source} SHA-256 校验失败");
                continue;
            }

            #[cfg(windows)]
            let _ = fs::remove_file(&final_path);
            fs::rename(&part_path, &final_path)
                .map_err(|e| format!("保存安装包失败: {e}"))?;
            succeeded = true;
            break;
        }

        if superseded {
            let _ = fs::remove_file(&part_path);
            return Err("SUPERSEDED_BY_NEWER_RELEASE".into());
        }

        if !succeeded {
            emit_progress(
                &app,
                UpdateProgressEvent {
                    phase: "error",
                    version: clean_ver.clone(),
                    downloaded_bytes: 0,
                    total_bytes: None,
                    percent: None,
                    source: None,
                    message: Some(last_err.clone()),
                },
            );
            return Err(last_err);
        }
    }

    if DOWNLOAD_EPOCH.load(Ordering::SeqCst) != epoch {
        return Err("SUPERSEDED_BY_NEWER_RELEASE".into());
    }

    emit_progress(
        &app,
        UpdateProgressEvent {
            phase: "staging",
            version: clean_ver.clone(),
            downloaded_bytes: fs::metadata(&final_path).map(|m| m.len()).unwrap_or(0),
            total_bytes: fs::metadata(&final_path).ok().map(|m| m.len()),
            percent: Some(100),
            source: None,
            message: Some("正在校验安装环境并准备重启更新…".into()),
        },
    );

    let staged_res: Result<(PathBuf, Option<PathBuf>), String> = {
        #[cfg(target_os = "macos")]
        {
            let dmg_copy = final_path.clone();
            let dir_copy = dir.clone();
            let staged_app = tauri::async_runtime::spawn_blocking(move || stage_macos_dmg(&dmg_copy, &dir_copy))
                .await
                .map_err(|e| e.to_string())??;
            Ok((staged_app, Some(final_path)))
        }
        #[cfg(windows)]
        {
            let mut hdr = [0u8; 2];
            let mut f = File::open(&final_path).map_err(|e| format!("打开安装程序失败: {e}"))?;
            std::io::Read::read_exact(&mut f, &mut hdr)
                .map_err(|_| "Windows 安装程序不完整".to_string())?;
            if &hdr != b"MZ" {
                return Err("下载的文件不是有效的 Windows 安装程序".into());
            }
            Ok((final_path, None))
        }
        #[cfg(all(not(target_os = "macos"), not(windows)))]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&final_path, fs::Permissions::from_mode(0o755))
                .map_err(|e| format!("设置更新包执行权限失败: {e}"))?;
            Ok((final_path, None))
        }
    };

    let (staged_path, installer_path) = match staged_res {
        Ok(v) => v,
        Err(err) => {
            emit_progress(
                &app,
                UpdateProgressEvent {
                    phase: "error",
                    version: clean_ver.clone(),
                    downloaded_bytes: 0,
                    total_bytes: None,
                    percent: None,
                    source: None,
                    message: Some(err.clone()),
                },
            );
            return Err(err);
        }
    };

    let staged_top = top_entry_name_under(&dir, &staged_path);
    if let Ok(mut guard) = staged_slot().lock() {
        *guard = Some(StagedUpdate {
            version: clean_ver.clone(),
            staged_path,
            installer_path,
        });
    }
    let (prune_dir, prune_asset, prune_ver, running_ver) = (
        dir, asset_name, clean_ver.clone(), app.package_info().version.to_string(),
    );
    let _ = tauri::async_runtime::spawn_blocking(move || {
        let _lock = prune_lock();
        if is_applying_update() { return; }
        let report = prune_after_verified_download(
            &prune_dir, &prune_asset, staged_top.as_deref(), &prune_ver, &running_ver,
            Some(Arc::new(is_applying_update)),
        );
        log_prune_report("post-stage", &report);
    })
    .await;

    emit_progress(
        &app,
        UpdateProgressEvent {
            phase: "ready",
            version: clean_ver.clone(),
            downloaded_bytes: 0,
            total_bytes: None,
            percent: Some(100),
            source: None,
            message: Some("更新已准备就绪".into()),
        },
    );

    Ok(StagedUpdateResult {
        version: clean_ver,
        ready: true,
    })
}

#[tauri::command]
pub fn update_restart_and_apply(app: AppHandle) -> Result<(), String> {
    let mut apply_guard =
        ApplyGuard::acquire().ok_or_else(|| "正在重启并应用更新，请稍候".to_string())?;
    drop(prune_lock());

    let staged = staged_slot()
        .lock()
        .map_err(|_| "updater lock poisoned".to_string())?
        .take()
        .ok_or_else(|| "还没有下载并校验好的更新".to_string())?;

    if !staged.staged_path.exists() {
        return Err("已暂存的更新文件已不存在，请重新下载".into());
    }

    emit_progress(
        &app,
        UpdateProgressEvent {
            phase: "restarting",
            version: staged.version.clone(),
            downloaded_bytes: 0,
            total_bytes: None,
            percent: Some(100),
            source: None,
            message: Some("正在重启应用并安装新版本…".into()),
        },
    );

    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::PermissionsExt;
        let dir = updates_dir()?;
        fs::create_dir_all(&dir).map_err(|e| format!("创建更新目录失败: {e}"))?;
        let script_path = dir.join("apply-update.sh");
        let log_path = dir.join("apply-update.log");
        let lock_path = dir.join("apply-update.lock");
        let current_app = std::env::current_exe()
            .ok()
            .and_then(|p| macos_current_app_bundle(&p));
        let (target_app, legacy_app) =
            macos_bundle::resolve_macos_update_targets(current_app.as_deref(), &staged.staged_path);
        fs::write(&script_path, macos_apply_update_script())
            .map_err(|e| format!("写入更新脚本失败: {e}"))?;
        fs::set_permissions(&script_path, fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("设置更新脚本权限失败: {e}"))?;

        crate::mark_force_exit();
        crate::on_quit(&app, "update");

        let dmg_arg = staged
            .installer_path
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        let legacy_arg = legacy_app
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        let args = vec![
            std::process::id().to_string(),
            staged.staged_path.to_string_lossy().into_owned(),
            target_app.to_string_lossy().into_owned(),
            dmg_arg,
            log_path.to_string_lossy().into_owned(),
            lock_path.to_string_lossy().into_owned(),
            legacy_arg,
        ];
        spawn_detached_shell_script(&script_path, &args)?;
    }

    #[cfg(windows)]
    {
        crate::mark_force_exit();
        crate::on_quit(&app, "update");
        Command::new(&staged.staged_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("启动新版本安装程序失败: {e}"))?;
    }

    #[cfg(all(not(target_os = "macos"), not(windows)))]
    {
        use std::os::unix::fs::PermissionsExt;
        let dir = updates_dir()?;
        fs::create_dir_all(&dir).map_err(|e| format!("创建更新目录失败: {e}"))?;
        let script_path = dir.join("apply-update-linux.sh");
        let log_path = dir.join("apply-update-linux.log");
        let lock_path = dir.join("apply-update-linux.lock");
        fs::write(&script_path, linux_apply_update_script())
            .map_err(|e| format!("写入更新脚本失败: {e}"))?;
        fs::set_permissions(&script_path, fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("设置更新脚本权限失败: {e}"))?;

        crate::mark_force_exit();
        crate::on_quit(&app, "update");

        let dst_img = std::env::var_os("APPIMAGE")
            .filter(|v| !v.is_empty())
            .map(|v| PathBuf::from(v).to_string_lossy().into_owned())
            .unwrap_or_default();
        let args = vec![
            std::process::id().to_string(),
            staged.staged_path.to_string_lossy().into_owned(),
            dst_img,
            log_path.to_string_lossy().into_owned(),
            lock_path.to_string_lossy().into_owned(),
        ];
        spawn_detached_shell_script(&script_path, &args)?;
    }

    apply_guard.disarm();
    exit_app_with_watchdog(&app, Duration::from_secs(3));
    Ok(())
}

#[derive(Clone)]
struct ProbedSource {
    url: String,
    ok: bool,
    supports_range: bool,
    total_bytes: Option<u64>,
    latency_ms: u64,
    orig_idx: usize,
}

fn client_for_updater() -> Result<&'static reqwest::Client, String> {
    updater_client()
}

fn parse_content_range_total(header_val: &str) -> Option<u64> {
    let (_, rest) = header_val.split_once('/')?;
    let total = rest.trim().parse::<u64>().ok()?;
    if total > 0 && total <= MAX_ASSET_BYTES {
        Some(total)
    } else {
        None
    }
}

fn format_speed(bps: f64) -> String {
    if !bps.is_finite() || bps <= 0.0 {
        return String::new();
    }
    if bps >= 1024.0 * 1024.0 {
        format!("{:.1} MB/s", bps / (1024.0 * 1024.0))
    } else if bps >= 1024.0 {
        format!("{:.0} KB/s", bps / 1024.0)
    } else {
        format!("{:.0} B/s", bps)
    }
}

async fn probe_release_sources(client: &reqwest::Client, urls: &[String]) -> Vec<ProbedSource> {
    let mut handles = Vec::with_capacity(urls.len());
    for (idx, url) in urls.iter().enumerate() {
        let client = client.clone();
        let url = url.clone();
        handles.push(tauri::async_runtime::spawn(async move {
            let started = Instant::now();
            let res = tokio::time::timeout(Duration::from_millis(PROBE_TIMEOUT_MS), async {
                let mut resp = client
                    .get(&url)
                    .header(reqwest::header::RANGE, "bytes=0-65535")
                    .send()
                    .await
                    .map_err(|e| e.to_string())?;
                let status = resp.status();
                if status == reqwest::StatusCode::PARTIAL_CONTENT {
                    let total_bytes = resp
                        .headers()
                        .get(reqwest::header::CONTENT_RANGE)
                        .and_then(|v| v.to_str().ok())
                        .and_then(parse_content_range_total);
                    let _ = resp.chunk().await.map_err(|e| e.to_string())?;
                    Ok::<(bool, Option<u64>), String>((total_bytes.is_some(), total_bytes))
                } else if status.is_success() {
                    let total_bytes = resp
                        .content_length()
                        .filter(|&n| n > 0 && n <= MAX_ASSET_BYTES);
                    let _ = resp.chunk().await.map_err(|e| e.to_string())?;
                    Ok::<(bool, Option<u64>), String>((false, total_bytes))
                } else {
                    Err(format!("HTTP {}", status.as_u16()))
                }
            })
            .await;

            let latency_ms = started.elapsed().as_millis() as u64;
            match res {
                Ok(Ok((supports_range, total_bytes))) => ProbedSource {
                    url,
                    ok: true,
                    supports_range,
                    total_bytes,
                    latency_ms,
                    orig_idx: idx,
                },
                _ => ProbedSource {
                    url,
                    ok: false,
                    supports_range: false,
                    total_bytes: None,
                    latency_ms,
                    orig_idx: idx,
                },
            }
        }));
    }

    let mut out = Vec::with_capacity(handles.len());
    for h in handles {
        if let Ok(item) = h.await {
            out.push(item);
        }
    }
    out.sort_by_key(|item| {
        let score = if item.supports_range {
            item.latency_ms.saturating_sub(120)
        } else {
            item.latency_ms
        };
        (!item.ok, score, item.orig_idx)
    });
    out
}

async fn download_parallel_range(
    app: &AppHandle,
    version: &str,
    source: &str,
    url: &str,
    total_bytes: u64,
    part_path: &Path,
    has_fallback: bool,
    epoch: u64,
) -> Result<u64, String> {
    let client = client_for_updater()?.clone();
    let file = OpenOptions::new()
        .create(true)
        .truncate(true)
        .read(true)
        .write(true)
        .open(part_path)
        .map_err(|e| format!("创建临时安装包失败: {e}"))?;
    file.set_len(total_bytes)
        .map_err(|e| format!("预分配安装包空间失败: {e}"))?;
    let shared_file = Arc::new(Mutex::new(file));

    let step = (total_bytes / 16).clamp(1024 * 1024, 4 * 1024 * 1024);
    let mut slices = std::collections::VecDeque::new();
    let mut offset = 0u64;
    while offset < total_bytes {
        let end = offset.saturating_add(step - 1).min(total_bytes - 1);
        slices.push_back((offset, end));
        offset = end + 1;
    }
    let worker_count = PARALLEL_WORKERS.min(slices.len().max(1));
    let queue = Arc::new(tokio::sync::Mutex::new(slices));
    let downloaded = Arc::new(AtomicU64::new(0));
    let started = Instant::now();
    let last_byte_ms = Arc::new(AtomicU64::new(0));
    let abort_flag = Arc::new(AtomicBool::new(false));
    let first_err = Arc::new(Mutex::new(None::<String>));
    let active_workers = Arc::new(AtomicU64::new(worker_count as u64));

    let mut handles = Vec::with_capacity(worker_count);
    for _ in 0..worker_count {
        let client = client.clone();
        let url = url.to_string();
        let source = source.to_string();
        let queue = Arc::clone(&queue);
        let shared_file = Arc::clone(&shared_file);
        let downloaded = Arc::clone(&downloaded);
        let last_byte_ms = Arc::clone(&last_byte_ms);
        let abort_flag = Arc::clone(&abort_flag);
        let first_err = Arc::clone(&first_err);
        let active_workers = Arc::clone(&active_workers);

        handles.push(tauri::async_runtime::spawn(async move {
            loop {
                if abort_flag.load(Ordering::Relaxed) {
                    break;
                }
                let next = {
                    let mut q = queue.lock().await;
                    q.pop_front()
                };
                let Some((start, end)) = next else {
                    break;
                };
                let range_hdr = format!("bytes={start}-{end}");
                let resp_res = tokio::time::timeout(
                    Duration::from_secs(10),
                    client
                        .get(&url)
                        .header(reqwest::header::RANGE, range_hdr)
                        .send(),
                )
                .await;

                let mut resp = match resp_res {
                    Ok(Ok(r)) if r.status() == reqwest::StatusCode::PARTIAL_CONTENT => r,
                    Ok(Ok(r)) => {
                        if let Ok(mut e) = first_err.lock() {
                            if e.is_none() {
                                *e = Some(format!("{source}: 分片返回 HTTP {}", r.status().as_u16()));
                            }
                        }
                        abort_flag.store(true, Ordering::Relaxed);
                        break;
                    }
                    Ok(Err(err)) => {
                        if let Ok(mut e) = first_err.lock() {
                            if e.is_none() {
                                *e = Some(format!("{source}: {err}"));
                            }
                        }
                        abort_flag.store(true, Ordering::Relaxed);
                        break;
                    }
                    Err(_) => {
                        if let Ok(mut e) = first_err.lock() {
                            if e.is_none() {
                                *e = Some(format!("{source}: 分片请求超时"));
                            }
                        }
                        abort_flag.store(true, Ordering::Relaxed);
                        break;
                    }
                };

                let mut cursor = start;
                while !abort_flag.load(Ordering::Relaxed) {
                    match tokio::time::timeout(Duration::from_secs(10), resp.chunk()).await {
                        Ok(Ok(Some(chunk))) => {
                            let len = chunk.len() as u64;
                            if cursor.saturating_add(len) > end.saturating_add(1) {
                                if let Ok(mut e) = first_err.lock() {
                                    if e.is_none() {
                                        *e = Some(format!("{source}: 服务端分片范围越界"));
                                    }
                                }
                                abort_flag.store(true, Ordering::Relaxed);
                                break;
                            }
                            let write_res = {
                                let mut f = match shared_file.lock() {
                                    Ok(guard) => guard,
                                    Err(_) => {
                                        abort_flag.store(true, Ordering::Relaxed);
                                        break;
                                    }
                                };
                                f.seek(SeekFrom::Start(cursor))
                                    .and_then(|_| f.write_all(&chunk))
                            };
                            if let Err(err) = write_res {
                                if let Ok(mut e) = first_err.lock() {
                                    if e.is_none() {
                                        *e = Some(format!("写入临时文件失败: {err}"));
                                    }
                                }
                                abort_flag.store(true, Ordering::Relaxed);
                                break;
                            }
                            cursor += len;
                            downloaded.fetch_add(len, Ordering::Relaxed);
                            last_byte_ms
                                .store(started.elapsed().as_millis() as u64, Ordering::Relaxed);
                        }
                        Ok(Ok(None)) => break,
                        Ok(Err(err)) => {
                            if let Ok(mut e) = first_err.lock() {
                                if e.is_none() {
                                    *e = Some(format!("{source} 下载中断: {err}"));
                                }
                            }
                            abort_flag.store(true, Ordering::Relaxed);
                            break;
                        }
                        Err(_) => {
                            if let Ok(mut e) = first_err.lock() {
                                if e.is_none() {
                                    *e = Some(format!("{source} 分片接收超时"));
                                }
                            }
                            abort_flag.store(true, Ordering::Relaxed);
                            break;
                        }
                    }
                }

                if !abort_flag.load(Ordering::Relaxed)
                    && cursor != end + 1
                {
                    if let Ok(mut e) = first_err.lock() {
                        if e.is_none() {
                            *e = Some(format!("{source} 分片提前结束"));
                        }
                    }
                    abort_flag.store(true, Ordering::Relaxed);
                    break;
                }
            }
            active_workers.fetch_sub(1, Ordering::Relaxed);
        }));
    }

    let mut aborted_superseded = false;
    while active_workers.load(Ordering::Relaxed) > 0 {
        tokio::time::sleep(Duration::from_millis(120)).await;
        if DOWNLOAD_EPOCH.load(Ordering::SeqCst) != epoch {
            aborted_superseded = true;
            abort_flag.store(true, Ordering::Relaxed);
            for h in &handles {
                h.abort();
            }
            break;
        }
        let cur_dl = downloaded.load(Ordering::Relaxed);
        let elapsed_ms = started.elapsed().as_millis() as u64;
        if has_fallback && !abort_flag.load(Ordering::Relaxed) {
            let idle_ms = elapsed_ms.saturating_sub(last_byte_ms.load(Ordering::Relaxed));
            if idle_ms >= STALL_ABORT_SECS * 1000 {
                if let Ok(mut e) = first_err.lock() {
                    if e.is_none() {
                        *e = Some(format!("{source} 下载停滞，切换备用源"));
                    }
                }
                abort_flag.store(true, Ordering::Relaxed);
                break;
            }
            if elapsed_ms >= SLOW_SPEED_CHECK_SECS * 1000 {
                let bps = (cur_dl as f64) / ((elapsed_ms as f64) / 1000.0);
                if bps < SLOW_SPEED_MIN_BPS {
                    if let Ok(mut e) = first_err.lock() {
                        if e.is_none() {
                            *e = Some(format!("{source} 下载过慢，切换更快镜像"));
                        }
                    }
                    abort_flag.store(true, Ordering::Relaxed);
                    break;
                }
            }
        }
        let bps = if elapsed_ms > 200 {
            (cur_dl as f64) / ((elapsed_ms as f64) / 1000.0)
        } else {
            0.0
        };
        let speed = format_speed(bps);
        let pct = ((cur_dl.saturating_mul(100)) / total_bytes.max(1)).min(99) as u8;
        emit_progress(
            app,
            UpdateProgressEvent {
                phase: "downloading",
                version: version.to_string(),
                downloaded_bytes: cur_dl,
                total_bytes: Some(total_bytes),
                percent: Some(pct),
                source: Some(source.to_string()),
                message: Some(if speed.is_empty() {
                    format!("正在从 {source} 并发下载…")
                } else {
                    format!("正在高速下载更新… {speed}")
                }),
            },
        );
    }

    for h in handles {
        let _ = h.await;
    }

    if aborted_superseded || DOWNLOAD_EPOCH.load(Ordering::SeqCst) != epoch {
        return Err("SUPERSEDED_BY_NEWER_RELEASE".into());
    }

    if let Ok(guard) = first_err.lock() {
        if let Some(err) = guard.as_ref() {
            return Err(err.clone());
        }
    }
    if abort_flag.load(Ordering::Relaxed) {
        return Err(format!("{source} 下载已中止"));
    }

    {
        let mut f = shared_file
            .lock()
            .map_err(|_| "文件锁异常".to_string())?;
        f.flush().map_err(|e| format!("刷新文件失败: {e}"))?;
    }
    drop(shared_file);

    let got = downloaded.load(Ordering::Relaxed);
    if got != total_bytes {
        return Err(format!("{source} 下载大小不一致 ({got}/{total_bytes})"));
    }
    Ok(got)
}

async fn download_single_stream(
    app: &AppHandle,
    version: &str,
    source: &str,
    url: &str,
    part_path: &Path,
    has_fallback: bool,
    epoch: u64,
) -> Result<u64, String> {
    let client = client_for_updater()?;
    let resp = match tokio::time::timeout(Duration::from_secs(12), client.get(url).send()).await {
        Ok(Ok(r)) if r.status().is_success() => r,
        Ok(Ok(r)) => return Err(format!("{source}: HTTP {}", r.status().as_u16())),
        Ok(Err(e)) => return Err(format!("{source}: {e}")),
        Err(_) => return Err(format!("{source}: 连接超时")),
    };

    let total_bytes = resp
        .content_length()
        .filter(|&n| n > 0 && n <= MAX_ASSET_BYTES);
    let file = File::create(part_path).map_err(|e| format!("创建临时安装包失败: {e}"))?;
    let mut writer = BufWriter::new(file);
    let mut downloaded: u64 = 0;
    let started = Instant::now();
    let mut last_emit = Instant::now();
    let mut resp = resp;

    loop {
        if DOWNLOAD_EPOCH.load(Ordering::SeqCst) != epoch {
            return Err("SUPERSEDED_BY_NEWER_RELEASE".into());
        }
        let chunk_timeout = Duration::from_secs(if has_fallback { STALL_ABORT_SECS } else { 20 });
        match tokio::time::timeout(chunk_timeout, resp.chunk()).await {
            Ok(Ok(Some(chunk))) => {
                downloaded = downloaded.saturating_add(chunk.len() as u64);
                if downloaded > MAX_ASSET_BYTES {
                    return Err("安装包超出大小限制".into());
                }
                writer
                    .write_all(&chunk)
                    .map_err(|e| format!("写入临时文件失败: {e}"))?;

                let elapsed_ms = started.elapsed().as_millis() as u64;
                if has_fallback && elapsed_ms >= SLOW_SPEED_CHECK_SECS * 1000 {
                    let bps = (downloaded as f64) / ((elapsed_ms as f64) / 1000.0);
                    if bps < SLOW_SPEED_MIN_BPS {
                        return Err(format!("{source} 下载过慢，切换更快镜像"));
                    }
                }
                if last_emit.elapsed() >= Duration::from_millis(100) {
                    last_emit = Instant::now();
                    let bps = if elapsed_ms > 200 {
                        (downloaded as f64) / ((elapsed_ms as f64) / 1000.0)
                    } else {
                        0.0
                    };
                    let speed = format_speed(bps);
                    let pct = total_bytes
                        .map(|tot| ((downloaded.saturating_mul(100)) / tot.max(1)).min(99) as u8);
                    emit_progress(
                        app,
                        UpdateProgressEvent {
                            phase: "downloading",
                            version: version.to_string(),
                            downloaded_bytes: downloaded,
                            total_bytes,
                            percent: pct,
                            source: Some(source.to_string()),
                            message: (!speed.is_empty()).then(|| format!("正在下载更新… {speed}")),
                        },
                    );
                }
            }
            Ok(Ok(None)) => break,
            Ok(Err(e)) => return Err(format!("{source} 下载中断: {e}")),
            Err(_) => return Err(format!("{source} 下载超时停滞")),
        }
    }

    writer
        .flush()
        .map_err(|e| format!("刷新文件失败: {e}"))?;
    if let Some(expected_len) = total_bytes {
        if downloaded != expected_len {
            return Err(format!("{source} 下载大小不一致 ({downloaded}/{expected_len})"));
        }
    }
    Ok(downloaded)
}

#[cfg(test)]
mod tests {
    use super::{
        file_sha256, is_allowed_release_asset_url, macos_current_app_bundle,
        pick_preferred_codesign_identity,
    };
    use sha2::{Digest, Sha256};
    use std::path::PathBuf;

    #[test]
    fn allowed_release_asset_urls_accept_github_and_mirrors_and_reject_arbitrary() {
        let asset = "herdr-pocket-0.2.4-macos-arm64.dmg";
        let raw = format!(
            "https://github.com/Crosery/herdr-pocket/releases/download/v0.2.4/{asset}"
        );
        assert!(is_allowed_release_asset_url(&raw, asset));
        assert!(is_allowed_release_asset_url(
            &format!("https://ghfast.top/{raw}"),
            asset
        ));
        assert!(is_allowed_release_asset_url(
            &format!("http://127.0.0.1:8080/{raw}"),
            asset
        ));
        assert!(!is_allowed_release_asset_url(
            &format!("http://evil.example.com/{raw}"),
            asset
        ));
        assert!(!is_allowed_release_asset_url(
            "https://evil.example.com/herdr-pocket-0.2.4-macos-arm64.dmg",
            asset
        ));
        assert!(!is_allowed_release_asset_url(&raw, "../evil.dmg"));
        assert!(!is_allowed_release_asset_url(&format!("{raw}?foo=1"), asset));
        assert!(is_allowed_release_asset_url(
            &format!("https://pocket.example.com/v1/releases/download/v0.2.33/{asset}"),
            asset
        ));
        assert!(is_allowed_release_asset_url(
            &format!("https://pocket.example.com/pocket/v1/releases/download/v0.2.33/{asset}"),
            asset
        ));
        assert!(!is_allowed_release_asset_url(
            &format!("https://pocket.example.com/v1/releases/download/v0.2.33/../{asset}"),
            asset
        ));
        assert!(!is_allowed_release_asset_url(
            &format!("http://pocket.example.com/v1/releases/download/v0.2.33/{asset}"),
            asset
        ));
    }

    #[test]
    fn sha256_file_digest_matches_known_bytes() {
        let path = std::env::temp_dir().join(format!(
            "herdr-pocket-sha-test-{}.bin",
            std::process::id()
        ));
        let data = b"herdr-pocket-updater-test-payload";
        std::fs::write(&path, data).unwrap();
        let expected = super::hex_encode(&Sha256::digest(data));
        assert_eq!(file_sha256(&path).unwrap(), expected);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn resolves_macos_app_bundle_from_executable_path() {
        let exe = PathBuf::from("/Applications/Herdr Pocket.app/Contents/MacOS/herdr-pocket-desktop");
        assert_eq!(
            macos_current_app_bundle(&exe).as_deref(),
            Some(PathBuf::from("/Applications/Herdr Pocket.app").as_path())
        );
        assert_eq!(
            macos_current_app_bundle(PathBuf::from("/usr/local/bin/herdr").as_path()),
            None
        );
    }

    #[test]
    fn picks_preferred_valid_codesign_identity_ignoring_untrusted_entries() {
        let dev_id_sha = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let apple_dev_sha = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
        let local_sha = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
        let bad_sha = "DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD";

        let empty = "0 valid identities found\n";
        assert_eq!(pick_preferred_codesign_identity(empty), None);

        let untrusted_only = format!(
            "  1) {bad_sha} \"Herdr Pocket Local Signer\" (CSSMERR_TP_NOT_TRUSTED)\n  0 valid identities found\n"
        );
        assert_eq!(pick_preferred_codesign_identity(&untrusted_only), None);

        let mixed = format!(
            "  1) {apple_dev_sha} \"Apple Development: example@example.com\"\n  2) {dev_id_sha} \"Developer ID Application: Example Corp (TEAM123)\"\n  2 valid identities found\n"
        );
        assert_eq!(pick_preferred_codesign_identity(&mixed).as_deref(), Some(dev_id_sha));

        let with_local = format!(
            "  1) {dev_id_sha} \"Developer ID Application: Example Corp (TEAM123)\"\n  2) {local_sha} \"Herdr Pocket Local Signer\"\n  2 valid identities found\n"
        );
        assert_eq!(pick_preferred_codesign_identity(&with_local).as_deref(), Some(local_sha));
    }

    #[test]
    fn semver_prerelease_ordering_and_beta_asset_urls_are_strict() {
        use std::cmp::Ordering;
        let ordered = [
            "0.3.11",
            "0.3.12-beta.1",
            "0.3.12-beta.2",
            "0.3.12-beta.10",
            "0.3.12",
        ];
        for i in 0..ordered.len() {
            assert!(super::is_valid_semver_tag(ordered[i]));
            for j in (i + 1)..ordered.len() {
                assert_eq!(
                    super::compare_semver_str(ordered[i], ordered[j]),
                    Ordering::Less,
                    "expected {} < {}",
                    ordered[i],
                    ordered[j]
                );
                assert_eq!(
                    super::compare_semver_str(ordered[j], ordered[i]),
                    Ordering::Greater
                );
            }
        }
        assert!(!super::is_valid_semver_tag("0.3.12-"));
        assert!(!super::is_valid_semver_tag("0.3.12-beta..1"));
        let beta_asset = "herdr-pocket-0.3.12-beta.10-macos-arm64.dmg";
        assert!(super::is_valid_asset_name(beta_asset));
        assert!(is_allowed_release_asset_url(
            &format!("https://github.com/Crosery/herdr-pocket/releases/download/v0.3.12-beta.10/{beta_asset}"),
            beta_asset
        ));
        assert!(is_allowed_release_asset_url(
            &format!("https://pocket.example.com/v1/releases/download/v0.3.12-beta.10/{beta_asset}"),
            beta_asset
        ));
    }

    #[test]
    fn linux_apply_update_script_enforces_hardening_invariants() {
        let script = super::linux_apply_update_script();
        assert!(script.starts_with("#!/bin/sh\n"));
        assert!(script.contains("mkdir \"$LOCK_DIR\""));
        assert!(script.contains("kill -TERM \"$OLD_PID\""));
        assert!(script.contains("kill -KILL \"$OLD_PID\""));
        assert!(script.contains("survived SIGKILL"));
        assert!(script.contains("APPIMAGE_EXTRACT_AND_RUN=1"));
        assert!(script.contains("HERDR_POCKET_DESKTOP_LAUNCHER"));
        assert!(script.contains("date -u '+%Y-%m-%dT%H:%M:%SZ'"));
        assert!(script.contains(".updating."));
        assert!(script.contains("trap cleanup EXIT"));
        assert!(
            !script.contains("\neval ") && !script.contains(" eval "),
            "linux updater script must NEVER use eval"
        );
        assert!(
            !script.contains("sh -c"),
            "linux updater script must NEVER shell out via sh -c"
        );
    }

    #[cfg(unix)]
    mod linux_updater_script_tests {
        use super::super::linux_apply_update_script;
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::path::{Path, PathBuf};
        use std::process::{Child, Command, Stdio};
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::{Duration, Instant};

        struct TempDir(PathBuf);
        impl TempDir {
            fn new(tag: &str) -> Self {
                static SEQ: AtomicU64 = AtomicU64::new(1);
                let n = SEQ.fetch_add(1, Ordering::Relaxed);
                let dir = std::env::temp_dir().join(format!(
                    "hp-linux-updater-test-{}-{}-{}",
                    tag,
                    std::process::id(),
                    n
                ));
                let _ = fs::remove_dir_all(&dir);
                fs::create_dir_all(&dir).expect("create temp dir");
                Self(dir)
            }
            fn path(&self) -> &Path {
                &self.0
            }
        }
        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        struct ChildGuard(Option<Child>);
        impl ChildGuard {
            fn new(c: Child) -> Self {
                Self(Some(c))
            }
            fn pid(&self) -> u32 {
                self.0.as_ref().map(|c| c.id()).unwrap_or(0)
            }
            fn reap_if_dead(&mut self) -> bool {
                match self.0.as_mut() {
                    Some(c) => matches!(c.try_wait(), Ok(Some(_))),
                    None => true,
                }
            }
        }
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                if let Some(mut c) = self.0.take() {
                    let _ = c.kill();
                    let _ = c.wait();
                }
            }
        }

        struct PidFileGuard(PathBuf);
        impl Drop for PidFileGuard {
            fn drop(&mut self) {
                if let Ok(text) = fs::read_to_string(&self.0) {
                    for line in text.lines() {
                        if let Ok(pid) = line.trim().parse::<i32>() {
                            if pid > 1 {
                                unsafe {
                                    libc::kill(pid, libc::SIGKILL);
                                }
                            }
                        }
                    }
                }
            }
        }

        fn write_file(path: &Path, content: &str, mode: u32) {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).expect("create parent dirs");
            }
            fs::write(path, content).expect("write file");
            fs::set_permissions(path, fs::Permissions::from_mode(mode)).expect("chmod");
        }

        fn wait_until(timeout: Duration, mut pred: impl FnMut() -> bool) -> bool {
            let deadline = Instant::now() + timeout;
            while Instant::now() < deadline {
                if pred() {
                    return true;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            pred()
        }

        #[test]
        fn linux_updater_appimage_atomic_replace_writes_utc_log_and_cleans_lock() {
            let tmp = TempDir::new("atomic-replace");
            let script = tmp.path().join("apply-update-linux.sh");
            let log = tmp.path().join("apply-update-linux.log");
            let lock = tmp.path().join("apply-update-linux.lock");
            let new_img = tmp.path().join("updates/herdr-pocket-0.3.19.AppImage");
            let dst_img = tmp.path().join("apps/HerdrPocket.AppImage");
            let events = tmp.path().join("events.log");
            let child_pids = tmp.path().join("child.pids");
            let _pid_guard = PidFileGuard(child_pids.clone());

            write_file(&script, linux_apply_update_script(), 0o700);
            write_file(&dst_img, "#!/bin/sh\necho OLD_VERSION\n", 0o755);
            write_file(
                &new_img,
                &format!(
                    "#!/bin/sh\necho \"$$\" >> \"{pids}\"\necho \"LAUNCHED_NEW $0\" >> \"{ev}\"\nsleep 5\n",
                    pids = child_pids.display(),
                    ev = events.display(),
                ),
                0o644,
            );

            let status = Command::new("/bin/sh")
                .arg(&script)
                .arg("999999")
                .arg(&new_img)
                .arg(&dst_img)
                .arg(&log)
                .arg(&lock)
                .env_remove("HERDR_POCKET_DESKTOP_LAUNCHER")
                .env_remove("APPIMAGE_EXTRACT_AND_RUN")
                .env("HERDR_UPDATE_SETTLE_SECS", "0.02")
                .env("HERDR_POCKET_LAUNCH_PROBE_TICKS", "3")
                .status()
                .expect("run linux updater");

            let log_body = fs::read_to_string(&log).unwrap_or_default();
            assert!(status.success(), "script failed: {status}\nlog:\n{log_body}");
            assert!(!new_img.exists(), "staged image should be moved into dst");
            assert!(dst_img.exists(), "dst AppImage must exist");
            let dst_mode = fs::metadata(&dst_img).unwrap().permissions().mode();
            assert_ne!(dst_mode & 0o111, 0, "dst AppImage must be executable");
            let dst_body = fs::read_to_string(&dst_img).unwrap();
            assert!(dst_body.contains("LAUNCHED_NEW"), "dst must contain new image");

            let ev = fs::read_to_string(&events).unwrap_or_default();
            assert!(
                ev.contains(&format!("LAUNCHED_NEW {}", dst_img.display())),
                "must launch replaced DST_IMG, got: {ev}"
            );
            assert!(!lock.exists(), "lockdir must be removed on exit");

            // Check UTC timestamp format and required phase markers.
            assert!(
                log_body.lines().any(|l| {
                    l.len() >= 20
                        && &l[4..5] == "-"
                        && &l[7..8] == "-"
                        && &l[10..11] == "T"
                        && &l[19..20] == "Z"
                }),
                "log must contain UTC ISO-8601 timestamps:\n{log_body}"
            );
            for phase in ["start ", "lock acquired", "replace:", "chmod:", "launch:", "probe:", "done"] {
                assert!(
                    log_body.contains(phase),
                    "log missing phase `{phase}`:\n{log_body}"
                );
            }
        }

        #[test]
        fn linux_updater_cross_fs_fallback_copies_to_sibling_preserves_exec_and_replaces_atomically() {
            let tmp = TempDir::new("cross-fs");
            let script = tmp.path().join("apply-update-linux.sh");
            let log = tmp.path().join("apply-update-linux.log");
            let lock = tmp.path().join("apply-update-linux.lock");
            let new_img = tmp.path().join("stage_fs/herdr-pocket-new.AppImage");
            let dst_img = tmp.path().join("target_fs/HerdrPocket.AppImage");
            let events = tmp.path().join("events.log");
            let mock_mv = tmp.path().join("mock-exdev-mv.sh");

            // Simulate EXDEV whenever src and dst live in different directories,
            // while allowing same-directory atomic rename (sibling .updating.<pid> -> dst).
            write_file(
                &mock_mv,
                r#"#!/bin/sh
if [ "$1" = "-f" ]; then shift; fi
SRC_DIR=$(dirname "$1")
DST_DIR=$(dirname "$2")
if [ "$SRC_DIR" != "$DST_DIR" ]; then
  echo "mv: cannot move '$1' to '$2': Invalid cross-device link" >&2
  exit 1
fi
exec /bin/mv -f "$1" "$2"
"#,
                0o755,
            );
            write_file(&script, linux_apply_update_script(), 0o700);
            write_file(&dst_img, "#!/bin/sh\necho OLD\n", 0o755);
            write_file(
                &new_img,
                &format!(
                    "#!/bin/sh\necho \"CROSS_FS_OK $0\" >> \"{}\"\nexit 0\n",
                    events.display()
                ),
                0o644,
            );

            let status = Command::new("/bin/sh")
                .arg(&script)
                .arg("999999")
                .arg(&new_img)
                .arg(&dst_img)
                .arg(&log)
                .arg(&lock)
                .env_remove("HERDR_POCKET_DESKTOP_LAUNCHER")
                .env_remove("APPIMAGE_EXTRACT_AND_RUN")
                .env("HERDR_UPDATE_MV_BIN", &mock_mv)
                .env("HERDR_UPDATE_SETTLE_SECS", "0.02")
                .env("HERDR_POCKET_LAUNCH_PROBE_TICKS", "3")
                .status()
                .expect("run cross-fs updater");

            let log_body = fs::read_to_string(&log).unwrap_or_default();
            assert!(status.success(), "cross-fs fallback failed:\n{log_body}");
            assert!(!new_img.exists(), "staged NEW_IMG must be removed after atomic sibling rename");
            assert!(dst_img.exists());
            let mode = fs::metadata(&dst_img).unwrap().permissions().mode();
            assert_ne!(mode & 0o111, 0, "executable bit must be set on replaced AppImage");
            let dst_content = fs::read_to_string(&dst_img).unwrap();
            assert!(dst_content.contains("CROSS_FS_OK"));
            assert!(log_body.contains("cross-filesystem sibling copy + atomic mv"));

            let leftover_tmp = fs::read_dir(dst_img.parent().unwrap())
                .unwrap()
                .flatten()
                .any(|e| e.file_name().to_string_lossy().contains(".updating."));
            assert!(!leftover_tmp, "no .updating temp files may remain");
            assert!(!lock.exists());
        }

        #[test]
        fn linux_updater_fuse_early_failure_triggers_extract_and_run_retry_and_logs_stderr() {
            let tmp = TempDir::new("fuse-fallback");
            let script = tmp.path().join("apply-update-linux.sh");
            let log = tmp.path().join("apply-update-linux.log");
            let lock = tmp.path().join("apply-update-linux.lock");
            let new_img = tmp.path().join("updates/new.AppImage");
            let dst_img = tmp.path().join("apps/HerdrPocket.AppImage");
            let attempts = tmp.path().join("attempts.log");
            let child_pids = tmp.path().join("child.pids");
            let _pid_guard = PidFileGuard(child_pids.clone());

            write_file(&script, linux_apply_update_script(), 0o700);
            write_file(
                &new_img,
                &format!(
                    r#"#!/bin/sh
echo "ATTEMPT extract=${{APPIMAGE_EXTRACT_AND_RUN:-unset}}" >> "{attempts}"
if [ "${{APPIMAGE_EXTRACT_AND_RUN:-0}}" != "1" ]; then
  echo "dlopen(): error loading libfuse.so.2" >&2
  echo "AppImages require FUSE to run." >&2
  exit 127
fi
echo "$$" >> "{pids}"
sleep 5
"#,
                    attempts = attempts.display(),
                    pids = child_pids.display(),
                ),
                0o755,
            );

            let status = Command::new("/bin/sh")
                .arg(&script)
                .arg("999999")
                .arg(&new_img)
                .arg(&dst_img)
                .arg(&log)
                .arg(&lock)
                .env_remove("HERDR_POCKET_DESKTOP_LAUNCHER")
                .env_remove("APPIMAGE_EXTRACT_AND_RUN")
                .env("HERDR_UPDATE_SETTLE_SECS", "0.02")
                .env("HERDR_POCKET_LAUNCH_PROBE_TICKS", "4")
                .status()
                .expect("run fuse fallback test");

            let log_body = fs::read_to_string(&log).unwrap_or_default();
            assert!(status.success(), "FUSE fallback should succeed:\n{log_body}");
            let att = fs::read_to_string(&attempts).unwrap_or_default();
            let lines: Vec<&str> = att.lines().collect();
            assert_eq!(
                lines,
                vec!["ATTEMPT extract=unset", "ATTEMPT extract=1"],
                "must try direct first, then retry ONCE with APPIMAGE_EXTRACT_AND_RUN=1"
            );
            assert!(
                log_body.contains("dlopen(): error loading libfuse.so.2"),
                "captured child stderr must be written to log:\n{log_body}"
            );
            assert!(
                log_body.contains("rc=127") && log_body.contains("fuse-fallback") && log_body.contains("done"),
                "log must record rc=127, fuse-fallback retry, and done:\n{log_body}"
            );
            assert!(!lock.exists());
        }

        #[test]
        fn linux_updater_fuse_fallback_failure_logs_fatal_and_exits_nonzero() {
            let tmp = TempDir::new("fuse-both-fail");
            let script = tmp.path().join("apply-update-linux.sh");
            let log = tmp.path().join("apply-update-linux.log");
            let lock = tmp.path().join("apply-update-linux.lock");
            let new_img = tmp.path().join("new.AppImage");
            let attempts = tmp.path().join("attempts.log");

            write_file(&script, linux_apply_update_script(), 0o700);
            write_file(
                &new_img,
                &format!(
                    "#!/bin/sh\necho TRY >> \"{}\"\necho \"version GLIBC_2.38 not found\" >&2\nexit 1\n",
                    attempts.display()
                ),
                0o755,
            );

            let status = Command::new("/bin/sh")
                .arg(&script)
                .arg("999999")
                .arg(&new_img)
                .arg("")
                .arg(&log)
                .arg(&lock)
                .env_remove("HERDR_POCKET_DESKTOP_LAUNCHER")
                .env_remove("APPIMAGE_EXTRACT_AND_RUN")
                .env("HERDR_UPDATE_SETTLE_SECS", "0.02")
                .env("HERDR_POCKET_LAUNCH_PROBE_TICKS", "4")
                .status()
                .expect("run double-fail test");

            let log_body = fs::read_to_string(&log).unwrap_or_default();
            assert!(!status.success(), "must fail non-zero when fallback also crashes");
            assert_eq!(
                fs::read_to_string(&attempts).unwrap_or_default().lines().count(),
                2
            );
            assert!(log_body.contains("version GLIBC_2.38 not found"));
            assert!(log_body.contains("FATAL:"));
            assert!(!lock.exists());
        }

        #[test]
        fn linux_updater_custom_launcher_executes_safely_and_rejects_shell_injection() {
            let tmp = TempDir::new("custom-launcher");
            let script = tmp.path().join("apply-update-linux.sh");
            write_file(&script, linux_apply_update_script(), 0o700);

            // (1) Valid executable launcher inside a directory with spaces.
            let launcher = tmp.path().join("my launcher dir/custom-launch.sh");
            let launcher_events = tmp.path().join("launcher-events.log");
            let direct_events = tmp.path().join("direct-events.log");
            let new_img_1 = tmp.path().join("img1.AppImage");
            let log_1 = tmp.path().join("log1.log");
            let lock_1 = tmp.path().join("lock1.lock");

            write_file(
                &launcher,
                &format!(
                    "#!/bin/sh\necho \"CUSTOM_LAUNCHER arg1=$1\" >> \"{}\"\nexit 0\n",
                    launcher_events.display()
                ),
                0o755,
            );
            write_file(
                &new_img_1,
                &format!(
                    "#!/bin/sh\necho \"DIRECT_CALLED\" >> \"{}\"\nexit 0\n",
                    direct_events.display()
                ),
                0o755,
            );

            let st1 = Command::new("/bin/sh")
                .arg(&script)
                .arg("999999")
                .arg(&new_img_1)
                .arg("")
                .arg(&log_1)
                .arg(&lock_1)
                .env("HERDR_POCKET_DESKTOP_LAUNCHER", &launcher)
                .env("HERDR_UPDATE_SETTLE_SECS", "0.02")
                .env("HERDR_POCKET_LAUNCH_PROBE_TICKS", "3")
                .status()
                .expect("run custom launcher");
            assert!(st1.success(), "valid custom launcher failed");
            let lev = fs::read_to_string(&launcher_events).unwrap_or_default();
            assert!(
                lev.contains(&format!("CUSTOM_LAUNCHER arg1={}", new_img_1.display())),
                "custom launcher must receive target path safely, got: {lev}"
            );
            assert!(
                !direct_events.exists(),
                "direct target must not be separately executed when custom launcher succeeds"
            );

            // (2) Injection payloads must NEVER be executed and must safely fall back to direct launch.
            let pwn_marker = tmp.path().join("pwned-marker");
            let payloads = [
                format!("; touch {} #", pwn_marker.display()),
                format!("$(touch {})", pwn_marker.display()),
                tmp.path().join("non-executable-file").to_string_lossy().into_owned(),
            ];
            write_file(&tmp.path().join("non-executable-file"), "#!/bin/sh\nexit 0\n", 0o644);

            for (idx, payload) in payloads.iter().enumerate() {
                let fallback_ev = tmp.path().join(format!("fallback-{idx}.log"));
                let img = tmp.path().join(format!("img-inj-{idx}.AppImage"));
                let log_i = tmp.path().join(format!("log-inj-{idx}.log"));
                let lock_i = tmp.path().join(format!("lock-inj-{idx}.lock"));
                write_file(
                    &img,
                    &format!("#!/bin/sh\necho FALLBACK_OK >> \"{}\"\nexit 0\n", fallback_ev.display()),
                    0o755,
                );
                let st = Command::new("/bin/sh")
                    .arg(&script)
                    .arg("999999")
                    .arg(&img)
                    .arg("")
                    .arg(&log_i)
                    .arg(&lock_i)
                    .env("HERDR_POCKET_DESKTOP_LAUNCHER", payload)
                    .env("HERDR_UPDATE_SETTLE_SECS", "0.02")
                    .env("HERDR_POCKET_LAUNCH_PROBE_TICKS", "3")
                    .status()
                    .expect("run injection test");
                let lbody = fs::read_to_string(&log_i).unwrap_or_default();
                assert!(st.success(), "safe fallback should succeed for payload `{payload}`:\n{lbody}");
                assert!(
                    !pwn_marker.exists(),
                    "SECURITY VIOLATION: shell injection payload executed: `{payload}`"
                );
                assert!(
                    lbody.contains("WARN: ignoring invalid/non-executable HERDR_POCKET_DESKTOP_LAUNCHER"),
                    "log must warn about rejected launcher:\n{lbody}"
                );
                assert!(fs::read_to_string(&fallback_ev).unwrap_or_default().contains("FALLBACK_OK"));
            }
        }

        #[test]
        fn linux_updater_single_flight_lock_blocks_concurrent_storm_and_reclaims_stale_locks() {
            let tmp = TempDir::new("lock-storm-stale");
            let script = tmp.path().join("apply-update-linux.sh");
            write_file(&script, linux_apply_update_script(), 0o700);

            // (1) 6-way concurrent storm while a short-lived OLD_PID keeps the winner holding the lock.
            let log = tmp.path().join("storm.log");
            let lock = tmp.path().join("storm.lock");
            let new_img = tmp.path().join("storm-new.AppImage");
            let dst_img = tmp.path().join("storm-dst.AppImage");
            let launches = tmp.path().join("storm-launches.log");

            write_file(&dst_img, "#!/bin/sh\necho OLD\n", 0o755);
            write_file(
                &new_img,
                &format!("#!/bin/sh\necho LAUNCH >> \"{}\"\nexit 0\n", launches.display()),
                0o755,
            );

            let mut short_old = Command::new("/bin/sh")
                .args(["-c", "sleep 0.35"])
                .spawn()
                .expect("spawn short old pid");
            let old_pid = short_old.id();
            let reaper = std::thread::spawn(move || {
                let _ = short_old.wait();
            });

            let mut contenders = Vec::new();
            for _ in 0..6 {
                contenders.push(
                    Command::new("/bin/sh")
                        .arg(&script)
                        .arg(old_pid.to_string())
                        .arg(&new_img)
                        .arg(&dst_img)
                        .arg(&log)
                        .arg(&lock)
                        .env_remove("HERDR_POCKET_DESKTOP_LAUNCHER")
                        .env("HERDR_UPDATE_GRACE_TICKS", "20")
                        .env("HERDR_UPDATE_SETTLE_SECS", "0.05")
                        .env("HERDR_POCKET_LAUNCH_PROBE_TICKS", "2")
                        .spawn()
                        .expect("spawn contender"),
                );
            }
            for mut c in contenders {
                let st = c.wait().expect("wait contender");
                assert!(st.success(), "every contender must exit 0 cleanly");
            }
            reaper.join().unwrap();

            let launch_count = fs::read_to_string(&launches)
                .unwrap_or_default()
                .lines()
                .filter(|l| *l == "LAUNCH")
                .count();
            assert_eq!(launch_count, 1, "concurrent storm must launch EXACTLY ONCE");
            assert!(!lock.exists());

            // (2) Stale lock with dead PID is reclaimed cleanly.
            let stale_log = tmp.path().join("stale.log");
            let stale_lock = tmp.path().join("stale.lock");
            let stale_img = tmp.path().join("stale-img.AppImage");
            let stale_ev = tmp.path().join("stale-ev.log");
            fs::create_dir_all(&stale_lock).unwrap();
            fs::write(stale_lock.join("pid"), "999999\n").unwrap();
            write_file(
                &stale_img,
                &format!("#!/bin/sh\necho STALE_RECLAIMED >> \"{}\"\nexit 0\n", stale_ev.display()),
                0o755,
            );
            let st_dead = Command::new("/bin/sh")
                .arg(&script)
                .arg("999998")
                .arg(&stale_img)
                .arg("")
                .arg(&stale_log)
                .arg(&stale_lock)
                .env_remove("HERDR_POCKET_DESKTOP_LAUNCHER")
                .env("HERDR_UPDATE_SETTLE_SECS", "0.02")
                .env("HERDR_POCKET_LAUNCH_PROBE_TICKS", "2")
                .status()
                .expect("run stale dead-pid reclaim");
            let stale_body = fs::read_to_string(&stale_log).unwrap_or_default();
            assert!(st_dead.success(), "stale dead-PID lock reclaim failed:\n{stale_body}");
            assert!(stale_body.contains("reclaiming stale lock"));
            assert!(fs::read_to_string(&stale_ev).unwrap_or_default().contains("STALE_RECLAIMED"));
            assert!(!stale_lock.exists());

            // (3) Live lock held by an active PID causes second instance to exit cleanly without launching.
            let live_log = tmp.path().join("live.log");
            let live_lock = tmp.path().join("live.lock");
            let live_img = tmp.path().join("live-img.AppImage");
            let live_ev = tmp.path().join("live-ev.log");
            fs::create_dir_all(&live_lock).unwrap();
            fs::write(live_lock.join("pid"), format!("{}\n", std::process::id())).unwrap();
            write_file(
                &live_img,
                &format!("#!/bin/sh\necho SHOULD_NOT_RUN >> \"{}\"\nexit 0\n", live_ev.display()),
                0o755,
            );
            let st_live = Command::new("/bin/sh")
                .arg(&script)
                .arg("999998")
                .arg(&live_img)
                .arg("")
                .arg(&live_log)
                .arg(&live_lock)
                .env_remove("HERDR_POCKET_DESKTOP_LAUNCHER")
                .env("HERDR_UPDATE_SETTLE_SECS", "0.02")
                .env("HERDR_POCKET_LAUNCH_PROBE_TICKS", "2")
                .status()
                .expect("run live-lock contention");
            assert!(st_live.success());
            assert!(!live_ev.exists(), "contender must NOT launch while live lock is held");
            assert!(live_lock.exists(), "contender must NOT delete active holder's lockdir");
            assert!(
                fs::read_to_string(&live_log)
                    .unwrap_or_default()
                    .contains("another updater instance is active")
            );
        }

        #[test]
        fn linux_updater_escalates_stubborn_old_pid_sigterm_to_sigkill_and_aborts_if_alive() {
            let tmp = TempDir::new("sigterm-sigkill");
            let script = tmp.path().join("apply-update-linux.sh");
            write_file(&script, linux_apply_update_script(), 0o700);

            // (1) Stubborn OLD_PID ignoring SIGTERM is killed via SIGKILL before replacement.
            let log = tmp.path().join("stubborn.log");
            let lock = tmp.path().join("stubborn.lock");
            let new_img = tmp.path().join("new.AppImage");
            let dst_img = tmp.path().join("dst.AppImage");
            let events = tmp.path().join("events.log");

            let old_proc = ChildGuard::new(
                Command::new("/bin/sh")
                    .args(["-c", "trap '' TERM; while true; do sleep 1; done"])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .expect("spawn stubborn old pid"),
            );
            std::thread::sleep(Duration::from_millis(120));
            let old_pid = old_proc.pid();
            let old_reaper = std::thread::spawn(move || {
                let mut g = old_proc;
                wait_until(Duration::from_secs(10), || g.reap_if_dead())
            });

            write_file(&dst_img, "#!/bin/sh\necho OLD_VER\n", 0o755);
            write_file(
                &new_img,
                &format!(
                    "#!/bin/sh\nif kill -0 \"{old_pid}\" 2>/dev/null; then echo ERR_OLD_ALIVE >> \"{ev}\"; exit 99; fi\necho NEW_OK >> \"{ev}\"\nexit 0\n",
                    old_pid = old_pid,
                    ev = events.display(),
                ),
                0o755,
            );

            let status = Command::new("/bin/sh")
                .arg(&script)
                .arg(old_pid.to_string())
                .arg(&new_img)
                .arg(&dst_img)
                .arg(&log)
                .arg(&lock)
                .env_remove("HERDR_POCKET_DESKTOP_LAUNCHER")
                .env("HERDR_UPDATE_GRACE_TICKS", "2")
                .env("HERDR_UPDATE_TERM_TICKS", "3")
                .env("HERDR_UPDATE_KILL_TICKS", "20")
                .env("HERDR_UPDATE_SETTLE_SECS", "0.02")
                .env("HERDR_POCKET_LAUNCH_PROBE_TICKS", "2")
                .status()
                .expect("run stubborn pid test");

            let log_body = fs::read_to_string(&log).unwrap_or_default();
            assert!(status.success(), "stubborn pid test failed:\n{log_body}");
            assert!(old_reaper.join().unwrap(), "stubborn OLD_PID must be killed");
            assert!(log_body.contains("sending SIGTERM") && log_body.contains("sending SIGKILL"));
            let ev = fs::read_to_string(&events).unwrap_or_default();
            assert!(ev.contains("NEW_OK") && !ev.contains("ERR_OLD_ALIVE"));
            assert!(!lock.exists());

            // (2) If OLD_PID still responds to `kill -0` after SIGKILL (simulated via unreaped child),
            // script must log FATAL and abort non-zero WITHOUT overwriting DST_IMG!
            let log2 = tmp.path().join("survive.log");
            let lock2 = tmp.path().join("survive.lock");
            let new_img2 = tmp.path().join("new2.AppImage");
            let dst_img2 = tmp.path().join("dst2.AppImage");
            let ev2 = tmp.path().join("ev2.log");
            write_file(&dst_img2, "#!/bin/sh\necho ORIGINAL_UNTOUCHED\n", 0o755);
            write_file(
                &new_img2,
                &format!("#!/bin/sh\necho SHOULD_NOT_LAUNCH >> \"{}\"\nexit 0\n", ev2.display()),
                0o755,
            );
            let unreaped = ChildGuard::new(
                Command::new("/bin/sh")
                    .args(["-c", "sleep 30"])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .expect("spawn unreaped child"),
            );
            let unreaped_pid = unreaped.pid();
            let st2 = Command::new("/bin/sh")
                .arg(&script)
                .arg(unreaped_pid.to_string())
                .arg(&new_img2)
                .arg(&dst_img2)
                .arg(&log2)
                .arg(&lock2)
                .env_remove("HERDR_POCKET_DESKTOP_LAUNCHER")
                .env("HERDR_UPDATE_GRACE_TICKS", "1")
                .env("HERDR_UPDATE_TERM_TICKS", "1")
                .env("HERDR_UPDATE_KILL_TICKS", "2")
                .env("HERDR_UPDATE_SETTLE_SECS", "0.02")
                .status()
                .expect("run survive sigkill test");
            drop(unreaped);

            let log2_body = fs::read_to_string(&log2).unwrap_or_default();
            assert!(!st2.success(), "must abort non-zero when OLD_PID survives SIGKILL");
            assert!(log2_body.contains("FATAL:") && log2_body.contains("survived SIGKILL"));
            assert!(
                fs::read_to_string(&dst_img2).unwrap().contains("ORIGINAL_UNTOUCHED"),
                "DST_IMG must NOT be overwritten when OLD_PID survives SIGKILL"
            );
            assert!(new_img2.exists(), "NEW_IMG must remain intact on abort");
            assert!(!ev2.exists(), "must NOT launch when aborting");
            assert!(!lock2.exists());
        }

        #[test]
        fn linux_updater_non_appimage_mode_waits_for_old_pid_and_launches_without_overwrite() {
            let tmp = TempDir::new("non-appimage");
            let script = tmp.path().join("apply-update-linux.sh");
            let log = tmp.path().join("non-appimage.log");
            let lock = tmp.path().join("non-appimage.lock");
            let new_img = tmp.path().join("updates/herdr-pocket-0.3.19.AppImage");
            let events = tmp.path().join("events.log");

            write_file(&script, linux_apply_update_script(), 0o700);

            let mut old_proc = Command::new("/bin/sh")
                .args(["-c", "sleep 0.25"])
                .spawn()
                .expect("spawn exiting old pid");
            let old_pid = old_proc.id();
            let reaper = std::thread::spawn(move || {
                let _ = old_proc.wait();
            });

            write_file(
                &new_img,
                &format!(
                    "#!/bin/sh\nif kill -0 \"{old_pid}\" 2>/dev/null; then echo ERR_RACED_BEFORE_EXIT >> \"{ev}\"; exit 98; fi\necho NON_APPIMAGE_LAUNCHED >> \"{ev}\"\nexit 0\n",
                    old_pid = old_pid,
                    ev = events.display(),
                ),
                0o644,
            );

            let status = Command::new("/bin/sh")
                .arg(&script)
                .arg(old_pid.to_string())
                .arg(&new_img)
                .arg("")
                .arg(&log)
                .arg(&lock)
                .env_remove("HERDR_POCKET_DESKTOP_LAUNCHER")
                .env("HERDR_UPDATE_GRACE_TICKS", "20")
                .env("HERDR_UPDATE_SETTLE_SECS", "0.02")
                .env("HERDR_POCKET_LAUNCH_PROBE_TICKS", "2")
                .status()
                .expect("run non-appimage mode");
            reaper.join().unwrap();

            let log_body = fs::read_to_string(&log).unwrap_or_default();
            assert!(status.success(), "non-AppImage mode failed:\n{log_body}");
            assert!(new_img.exists(), "NEW_IMG must NOT be deleted in non-AppImage mode");
            let mode = fs::metadata(&new_img).unwrap().permissions().mode();
            assert_ne!(mode & 0o111, 0, "NEW_IMG must be chmod +x in non-AppImage mode");
            let ev = fs::read_to_string(&events).unwrap_or_default();
            assert!(
                ev.contains("NON_APPIMAGE_LAUNCHED") && !ev.contains("ERR_RACED_BEFORE_EXIT"),
                "non-AppImage launch must wait for OLD_PID exit, got: {ev}"
            );
            assert!(log_body.contains("non-AppImage mode"));
            assert!(!lock.exists());
        }

        #[test]
        fn preserves_post_probe_child_stderr_in_last_launch_log_and_honors_persistent_launcher_file()
        {
            let tmp = TempDir::new("postprobe-launcher");
            let script = tmp.path().join("apply-update-linux.sh");
            let log = tmp.path().join("apply-update-linux.log");
            let lock = tmp.path().join("apply-update-linux.lock");
            let child_log = tmp.path().join("last-launch.log");
            let new_img = tmp.path().join("herdr-pocket-next.AppImage");
            let launcher = tmp.path().join("custom-launcher.sh");
            let launcher_file = tmp.path().join("desktop-launcher");
            let launcher_seen = tmp.path().join("launcher-seen.log");
            let pids = tmp.path().join("child.pids");
            let _pid_guard = PidFileGuard(pids.clone());

            write_file(&script, linux_apply_update_script(), 0o700);
            write_file(&new_img, "#!/bin/sh\nexit 0\n", 0o755);
            write_file(
                &launcher,
                &format!(
                    "#!/bin/sh\necho \"$$\" >> \"{pids}\"\necho \"LAUNCHED_ARG=$1 ENV_LAUNCHER=$HERDR_POCKET_DESKTOP_LAUNCHER\" >> \"{seen}\"\nsleep 0.5\necho \"LATE_WEBKIT_STDERR: GStreamer element missing\" >&2\nsleep 2\n",
                    pids = pids.display(),
                    seen = launcher_seen.display(),
                ),
                0o755,
            );
            write_file(
                &launcher_file,
                &format!("# persistent Linux custom launcher\n{}\n", launcher.display()),
                0o644,
            );

            let status = Command::new("/bin/sh")
                .arg(&script)
                .arg("999999")
                .arg(&new_img)
                .arg("")
                .arg(&log)
                .arg(&lock)
                .env_remove("HERDR_POCKET_DESKTOP_LAUNCHER")
                .env("HERDR_POCKET_LAUNCHER_FILE", &launcher_file)
                .env("HERDR_UPDATE_SETTLE_SECS", "0.02")
                .env("HERDR_POCKET_LAUNCH_PROBE_TICKS", "2")
                .status()
                .expect("run updater with persistent launcher file");

            let log_body = fs::read_to_string(&log).unwrap_or_default();
            assert!(status.success(), "updater failed:\n{log_body}");
            assert!(
                log_body.contains("child_log="),
                "apply-update-linux.log must record child_log path:\n{log_body}"
            );
            assert!(
                log_body.contains("source=file:"),
                "apply-update-linux.log must record launcher file source:\n{log_body}"
            );

            // Wait briefly for post-probe stderr (emitted after the 0.2s probe window closes!)
            let deadline = Instant::now() + Duration::from_secs(3);
            let mut captured = String::new();
            while Instant::now() < deadline {
                captured = fs::read_to_string(&child_log).unwrap_or_default();
                if captured.contains("LATE_WEBKIT_STDERR") {
                    break;
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            assert!(
                captured.contains("LATE_WEBKIT_STDERR: GStreamer element missing"),
                "post-probe child stderr must stay readable in last-launch.log, got:\n{captured}"
            );

            let seen_body = fs::read_to_string(&launcher_seen).unwrap_or_default();
            assert!(
                seen_body.contains(&format!(
                    "LAUNCHED_ARG={} ENV_LAUNCHER={}",
                    new_img.display(),
                    launcher.display()
                )),
                "launcher must receive target AppImage and preserve HERDR_POCKET_DESKTOP_LAUNCHER env, got:\n{seen_body}"
            );
            assert!(!lock.exists());
        }
    }
}
