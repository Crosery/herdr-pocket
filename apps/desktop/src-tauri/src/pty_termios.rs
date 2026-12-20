//! Non-intrusive Unix PTY slave `termios` sanitization and bare-shell `ttyctl -f` helper.
//!
//! Raw-mode TUIs (e.g. `cfmakeraw`, Node `setRawMode(true)`) aborted via `Ctrl+C` (`SIGINT`)
//! can exit leaving `OPOST=0` and `ISIG=0` on the PTY. Because zsh defaults to `ttyctl -u` and
//! `zsetterm()` restores `ONLCR` without restoring `OPOST`, bare `\n` loses `\r\n` translation
//! (staircase indent) and ZLE overwrites column 0.
//!
//! This module provides two complementary, strictly non-intrusive safeguards:
//! 1. `sanitize_pty_termios_for_shell_pid(shell_pid)`: atomically verifies via kernel process
//!    group (`pgid == tpgid`) that the shell itself — NEVER an active foreground TUI — owns the
//!    PTY, opens the slave device with `O_NOCTTY | O_NONBLOCK | O_CLOEXEC`, and restores missing
//!    `OPOST | ONLCR | ISIG | ICRNL` via `tcsetattr(..., TCSANOW)` with ZERO stdin bytes injected.
//! 2. `prepare_zsh_ttyctl_zdotdir(dir)`: builds a transparent `ZDOTDIR` wrapper for newly spawned
//!    warm-pool / bare zsh shells that preserves the user's real `ZDOTDIR` and dotfiles while
//!    enabling `ttyctl -f` so zsh's own `shttyinfo` automatically recovers from raw-TUI exits.

use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

const MAX_TRACKED_TERMINALS: usize = 512;

pub fn is_shell_program_name(raw: &str) -> bool {
    let base = raw
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim_start_matches('-')
        .to_ascii_lowercase();
    let stem = base.strip_suffix(".exe").unwrap_or(&base);
    matches!(
        stem,
        "sh" | "zsh" | "bash" | "dash" | "fish" | "nu" | "ksh" | "csh" | "tcsh" | "ash" | "pwsh" | "powershell" | "cmd"
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TerminalFgSnapshot {
    root_pid: u32,
    fg_pid: u32,
    fg_is_shell: bool,
}

/// Tracks per-terminal foreground transitions so termios sanitization runs ONLY on verified
/// non-shell TUI -> bare shell returns and never during active TUI sessions.
#[derive(Debug, Default)]
pub struct ForegroundTransitionTracker {
    by_terminal: HashMap<String, TerminalFgSnapshot>,
}

impl ForegroundTransitionTracker {
    pub fn observe(
        &mut self,
        terminal: &str,
        root_pid: u32,
        fg_pid: u32,
        fg_argv0: &str,
        fg_argv1: Option<&str>,
    ) -> Option<u32> {
        if terminal.is_empty() || root_pid <= 1 || fg_pid <= 1 {
            return None;
        }
        let fg_is_shell =
            fg_pid == root_pid && is_shell_program_name(fg_argv0) && fg_argv1 != Some("-ic");
        let next = TerminalFgSnapshot {
            root_pid,
            fg_pid,
            fg_is_shell,
        };
        let returned_shell = self.by_terminal.get(terminal).is_some_and(|prev| {
            prev.root_pid == root_pid && !prev.fg_is_shell && next.fg_is_shell
        });
        if self.by_terminal.len() >= MAX_TRACKED_TERMINALS && !self.by_terminal.contains_key(terminal)
        {
            self.by_terminal.clear();
        }
        self.by_terminal.insert(terminal.to_string(), next);
        if returned_shell {
            Some(root_pid)
        } else {
            None
        }
    }

    pub fn remove(&mut self, terminal: &str) {
        self.by_terminal.remove(terminal);
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum TermiosSanitizeResult {
    Restored {
        tty_path: String,
        opost_fixed: bool,
        onlcr_fixed: bool,
        isig_fixed: bool,
        icrnl_fixed: bool,
    },
    AlreadyHealthy {
        tty_path: String,
    },
    SkippedForegroundBusy,
    SkippedNoTty,
    Unsupported,
    Error {
        message: String,
    },
}

/// Builds a transparent `ZDOTDIR` wrapper directory for warm-pool, bare, and `wrap_interactive`
/// `zsh` shells. Exposes the user's real `ZDOTDIR` (or unset) while sourcing user `.zshenv` and
/// `.zprofile`, preserves any user `export ZDOTDIR=...` override, heals leaked `OPOST`/`ISIG`/`ICRNL`
/// before the first prompt, and enables `ttyctl -f` so raw-mode TUI exits never poison `shttyinfo`.
#[cfg(unix)]
pub fn prepare_zsh_ttyctl_zdotdir(wrapper_dir: &Path) -> Option<PathBuf> {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    if fs::create_dir_all(wrapper_dir).is_err() {
        return None;
    }
    let _ = fs::set_permissions(wrapper_dir, fs::Permissions::from_mode(0o700));

    let zshenv = r#"# Herdr Pocket transparent zsh wrapper: expose user's original ZDOTDIR during user .zshenv,
# then keep wrapper active until .zshrc for interactive shells.
typeset -g _herdr_wrap_zd="${ZDOTDIR:-}"
if [[ -n "${_HERDR_ORIG_ZDOTDIR+x}" ]]; then
  export ZDOTDIR="$_HERDR_ORIG_ZDOTDIR"
else
  unset ZDOTDIR
fi
typeset -g _herdr_pre_zd="${ZDOTDIR-__HERDR_UNSET__}"
typeset -g _herdr_src_dir="${ZDOTDIR:-$HOME}"
if [[ -r "$_herdr_src_dir/.zshenv" && "$_herdr_src_dir" != "$_herdr_wrap_zd" ]]; then
  source "$_herdr_src_dir/.zshenv"
fi
typeset -g _herdr_post_zd="${ZDOTDIR-__HERDR_UNSET__}"
if [[ -o interactive ]]; then
  if [[ "$_herdr_post_zd" != "$_herdr_pre_zd" ]]; then
    if [[ -n "${ZDOTDIR+x}" ]]; then
      export _HERDR_ORIG_ZDOTDIR="$ZDOTDIR"
    else
      unset _HERDR_ORIG_ZDOTDIR
    fi
  fi
  export ZDOTDIR="$_herdr_wrap_zd"
else
  unset _HERDR_ORIG_ZDOTDIR
fi
unset _herdr_wrap_zd _herdr_pre_zd _herdr_post_zd _herdr_src_dir
"#;

    let zprofile = r#"typeset -g _herdr_wrap_zd="${ZDOTDIR:-}"
if [[ -n "${_HERDR_ORIG_ZDOTDIR+x}" ]]; then
  export ZDOTDIR="$_HERDR_ORIG_ZDOTDIR"
else
  unset ZDOTDIR
fi
typeset -g _herdr_pre_zd="${ZDOTDIR-__HERDR_UNSET__}"
typeset -g _herdr_src_dir="${ZDOTDIR:-$HOME}"
if [[ -r "$_herdr_src_dir/.zprofile" && "$_herdr_src_dir" != "$_herdr_wrap_zd" ]]; then
  source "$_herdr_src_dir/.zprofile"
fi
typeset -g _herdr_post_zd="${ZDOTDIR-__HERDR_UNSET__}"
if [[ -o interactive ]]; then
  if [[ "$_herdr_post_zd" != "$_herdr_pre_zd" ]]; then
    if [[ -n "${ZDOTDIR+x}" ]]; then
      export _HERDR_ORIG_ZDOTDIR="$ZDOTDIR"
    else
      unset _HERDR_ORIG_ZDOTDIR
    fi
  fi
  export ZDOTDIR="$_herdr_wrap_zd"
else
  unset _HERDR_ORIG_ZDOTDIR
fi
unset _herdr_wrap_zd _herdr_pre_zd _herdr_post_zd _herdr_src_dir
"#;

    let zshrc = r#"# Restore user's ZDOTDIR before sourcing user's .zshrc, heal leaked tty flags before first prompt,
# and freeze healthy tty settings (`ttyctl -f`) so `shttyinfo` never rolls OPOST back to 0.
typeset -g _herdr_wrap_zd="${ZDOTDIR:-}"
if [[ -n "${_HERDR_ORIG_ZDOTDIR+x}" ]]; then
  export ZDOTDIR="$_HERDR_ORIG_ZDOTDIR"
else
  unset ZDOTDIR
fi
unset _HERDR_ORIG_ZDOTDIR
if [[ -t 0 ]]; then
  command stty opost onlcr isig icrnl 2>/dev/null || true
fi
typeset -g _herdr_zd="${ZDOTDIR:-$HOME}"
if [[ -r "$_herdr_zd/.zshrc" && "$_herdr_zd" != "$_herdr_wrap_zd" ]]; then
  source "$_herdr_zd/.zshrc"
fi
unset _herdr_zd _herdr_wrap_zd
if [[ -t 0 ]]; then
  ttyctl -u 2>/dev/null || true
  command stty opost onlcr isig icrnl 2>/dev/null || true
  ttyctl -f 2>/dev/null || true
fi
"#;

    let zlogin = r#"typeset -g _herdr_wrap_zd="${ZDOTDIR:-}"
typeset -g _herdr_zd="${ZDOTDIR:-$HOME}"
if [[ -r "$_herdr_zd/.zlogin" && "$_herdr_zd" != "$_herdr_wrap_zd" ]]; then
  source "$_herdr_zd/.zlogin"
fi
unset _herdr_zd _herdr_wrap_zd
"#;

    let zlogout = r#"typeset -g _herdr_wrap_zd="${ZDOTDIR:-}"
typeset -g _herdr_zd="${ZDOTDIR:-$HOME}"
if [[ -r "$_herdr_zd/.zlogout" && "$_herdr_zd" != "$_herdr_wrap_zd" ]]; then
  source "$_herdr_zd/.zlogout"
fi
unset _herdr_zd _herdr_wrap_zd
"#;

    for (name, body) in [
        (".zshenv", zshenv),
        (".zprofile", zprofile),
        (".zshrc", zshrc),
        (".zlogin", zlogin),
        (".zlogout", zlogout),
    ] {
        let p = wrapper_dir.join(name);
        let needs_write = fs::read_to_string(&p).ok().as_deref() != Some(body);
        if needs_write {
            if fs::write(&p, body).is_err() {
                return None;
            }
            let _ = fs::set_permissions(&p, fs::Permissions::from_mode(0o600));
        }
    }

    Some(wrapper_dir.to_path_buf())
}

#[cfg(unix)]
pub fn build_bare_zsh_ttyctl_env(shell_path: &str) -> Option<HashMap<String, String>> {
    let base = shell_path
        .trim()
        .rsplit('/')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if base != "zsh" {
        return None;
    }
    let home = std::env::var_os("HOME").map(PathBuf::from)?;
    let wrapper_dir = home
        .join(".config")
        .join("herdr-pocket")
        .join("shell")
        .join("zsh");
    let zdotdir = prepare_zsh_ttyctl_zdotdir(&wrapper_dir)?;
    let mut env = HashMap::new();
    if let Ok(orig) = std::env::var("ZDOTDIR") {
        if orig != zdotdir.to_string_lossy() {
            env.insert("_HERDR_ORIG_ZDOTDIR".into(), orig);
        }
    }
    env.insert("ZDOTDIR".into(), zdotdir.to_string_lossy().into_owned());
    Some(env)
}

#[cfg(not(unix))]
pub fn build_bare_zsh_ttyctl_env(_shell_path: &str) -> Option<HashMap<String, String>> {
    None
}

#[cfg(unix)]
#[derive(Debug, Clone)]
pub struct ShellPtyInfo {
    pub pgid: i32,
    pub tpgid: i32,
    pub tty_path: PathBuf,
}

#[cfg(unix)]
fn is_safe_pty_slave_path(path: &Path) -> bool {
    let Some(s) = path.to_str() else {
        return false;
    };
    if let Some(rest) = s.strip_prefix("/dev/ttys") {
        return !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit());
    }
    if let Some(rest) = s.strip_prefix("/dev/pts/") {
        return !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit());
    }
    if let Some(rest) = s.strip_prefix("/dev/pty") {
        return !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric());
    }
    false
}

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn devname_r(
        dev: libc::dev_t,
        type_: libc::mode_t,
        buf: *mut libc::c_char,
        len: libc::c_int,
    ) -> *mut libc::c_char;
}

#[cfg(target_os = "macos")]
pub fn inspect_shell_pty(shell_pid: u32) -> Option<ShellPtyInfo> {
    if shell_pid <= 1 {
        return None;
    }
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let expected = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let ret = unsafe {
        libc::proc_pidinfo(
            shell_pid as libc::c_int,
            libc::PROC_PIDTBSDINFO,
            0,
            (&mut info as *mut libc::proc_bsdinfo).cast::<libc::c_void>(),
            expected,
        )
    };
    if ret != expected {
        return None;
    }
    let pgid = info.pbi_pgid as i32;
    let tpgid = info.e_tpgid as i32;
    let tdev = info.e_tdev as libc::dev_t;
    if pgid <= 0 || tdev == 0 || tdev == (-1i32 as libc::dev_t) {
        return None;
    }
    let mut name_buf = [0 as libc::c_char; 64];
    let res = unsafe {
        devname_r(
            tdev,
            libc::S_IFCHR,
            name_buf.as_mut_ptr(),
            name_buf.len() as libc::c_int,
        )
    };
    if res.is_null() {
        return None;
    }
    let cstr = unsafe { std::ffi::CStr::from_ptr(name_buf.as_ptr()) };
    let dev_name = cstr.to_str().ok()?.trim();
    if dev_name.is_empty() || dev_name == "??" {
        return None;
    }
    let path = PathBuf::from(format!("/dev/{dev_name}"));
    if !is_safe_pty_slave_path(&path) {
        return None;
    }
    Some(ShellPtyInfo {
        pgid,
        tpgid,
        tty_path: path,
    })
}

#[cfg(target_os = "linux")]
pub fn parse_linux_proc_stat_pgrp(stat: &str) -> Option<(i32, i32)> {
    let close = stat.rfind(')')?;
    let fields: Vec<&str> = stat[close + 1..].split_whitespace().collect();
    // [0]=state, [1]=ppid, [2]=pgrp, [3]=session, [4]=tty_nr, [5]=tpgid
    let pgid = fields.get(2)?.parse::<i32>().ok()?;
    let tpgid = fields.get(5)?.parse::<i32>().ok()?;
    if pgid <= 0 {
        return None;
    }
    Some((pgid, tpgid))
}

#[cfg(target_os = "linux")]
pub fn inspect_shell_pty(shell_pid: u32) -> Option<ShellPtyInfo> {
    if shell_pid <= 1 {
        return None;
    }
    let stat = std::fs::read_to_string(format!("/proc/{shell_pid}/stat")).ok()?;
    let (pgid, tpgid) = parse_linux_proc_stat_pgrp(&stat)?;
    for fd_idx in ["0", "1", "2"] {
        if let Ok(target) = std::fs::read_link(format!("/proc/{shell_pid}/fd/{fd_idx}")) {
            if is_safe_pty_slave_path(&target) {
                return Some(ShellPtyInfo {
                    pgid,
                    tpgid,
                    tty_path: target,
                });
            }
        }
    }
    None
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "linux"))))]
pub fn inspect_shell_pty(_shell_pid: u32) -> Option<ShellPtyInfo> {
    None
}

/// Builds a Ctrl+C-prefixed, leading-space shell command used ONLY during explicit user-initiated
/// manual "Reset Terminal" actions on confirmed bare interactive shells (never on automatic paths
/// and never while an active TUI owns the foreground). Leading `\x03` aborts any unsent single-line
/// or multi-line (`dquote>`) draft cleanly without executing it (after `sanitize` restores `ISIG=1`),
/// then reseeds legacy shell `shttyinfo`/`otio` caches so subsequent commands never flip `OPOST` to 0.
pub fn build_manual_shell_tty_reseed_command(fg_argv0: &str) -> Option<&'static str> {
    let base = fg_argv0
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim_start_matches('-')
        .to_ascii_lowercase();
    let stem = base.strip_suffix(".exe").unwrap_or(&base);
    match stem {
        "zsh" => Some(
            "\x03 command stty opost onlcr isig icrnl 2>/dev/null; ttyctl -f 2>/dev/null || true\r",
        ),
        "bash" | "sh" | "dash" | "ksh" | "ash" => {
            Some("\x03 command stty opost onlcr isig icrnl 2>/dev/null || true\r")
        }
        _ => None,
    }
}

#[cfg(unix)]
pub fn is_shell_foreground_pgrp_live(shell_pid: u32) -> bool {
    is_shell_foreground_pgrp(shell_pid).is_some()
}

#[cfg(not(unix))]
pub fn is_shell_foreground_pgrp_live(_shell_pid: u32) -> bool {
    false
}

#[cfg(unix)]
fn is_shell_foreground_pgrp(shell_pid: u32) -> Option<ShellPtyInfo> {
    let info = inspect_shell_pty(shell_pid)?;
    if info.pgid > 0 && info.tpgid == info.pgid {
        Some(info)
    } else {
        None
    }
}

/// Checks and restores missing `OPOST | ONLCR | ISIG | ICRNL` on a Unix PTY slave device ONLY
/// when kernel process-group inspection confirms `shell_pid` owns the foreground process group
/// (`pgid == tpgid`). Never touches `ICANON` / `ECHO` and injects ZERO stdin bytes.
#[cfg(unix)]
pub fn sanitize_pty_termios_for_shell_pid(shell_pid: u32) -> TermiosSanitizeResult {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let Some(info) = inspect_shell_pty(shell_pid) else {
        return TermiosSanitizeResult::SkippedNoTty;
    };
    if info.tpgid != info.pgid {
        return TermiosSanitizeResult::SkippedForegroundBusy;
    }
    let tty_str = info.tty_path.to_string_lossy().into_owned();
    let Ok(cpath) = CString::new(info.tty_path.as_os_str().as_bytes()) else {
        return TermiosSanitizeResult::SkippedNoTty;
    };

    let fd = unsafe {
        libc::open(
            cpath.as_ptr(),
            libc::O_RDWR | libc::O_NOCTTY | libc::O_NONBLOCK | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return TermiosSanitizeResult::Error {
            message: format!("open({tty_str}) failed: {}", std::io::Error::last_os_error()),
        };
    }

    let mut tio: libc::termios = unsafe { std::mem::zeroed() };
    if unsafe { libc::tcgetattr(fd, &mut tio) } != 0 {
        let err = std::io::Error::last_os_error();
        unsafe { libc::close(fd) };
        return TermiosSanitizeResult::Error {
            message: format!("tcgetattr({tty_str}) failed: {err}"),
        };
    }

    let opost_fixed = (tio.c_oflag & libc::OPOST) == 0;
    let onlcr_fixed = (tio.c_oflag & libc::ONLCR) == 0;
    let isig_fixed = (tio.c_lflag & libc::ISIG) == 0;
    let icrnl_fixed = (tio.c_iflag & libc::ICRNL) == 0;

    if !opost_fixed && !onlcr_fixed && !isig_fixed && !icrnl_fixed {
        unsafe { libc::close(fd) };
        return TermiosSanitizeResult::AlreadyHealthy { tty_path: tty_str };
    }

    // Re-check kernel foreground process group immediately before tcsetattr to close TOCTOU window.
    if is_shell_foreground_pgrp(shell_pid).is_none() {
        unsafe { libc::close(fd) };
        return TermiosSanitizeResult::SkippedForegroundBusy;
    }

    tio.c_iflag |= libc::ICRNL;
    tio.c_oflag |= libc::OPOST | libc::ONLCR;
    tio.c_lflag |= libc::ISIG;

    let rc = unsafe { libc::tcsetattr(fd, libc::TCSANOW, &tio) };
    let err = if rc != 0 {
        Some(std::io::Error::last_os_error())
    } else {
        None
    };
    unsafe { libc::close(fd) };

    if let Some(e) = err {
        return TermiosSanitizeResult::Error {
            message: format!("tcsetattr({tty_str}) failed: {e}"),
        };
    }

    TermiosSanitizeResult::Restored {
        tty_path: tty_str,
        opost_fixed,
        onlcr_fixed,
        isig_fixed,
        icrnl_fixed,
    }
}

#[cfg(not(unix))]
pub fn sanitize_pty_termios_for_shell_pid(_shell_pid: u32) -> TermiosSanitizeResult {
    TermiosSanitizeResult::Unsupported
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transition_tracker_triggers_only_on_non_shell_to_bare_shell_return() {
        let mut tracker = ForegroundTransitionTracker::default();
        // Initial bare shell -> no transition
        assert_eq!(tracker.observe("t1", 100, 100, "/bin/zsh", None), None);
        // Active TUI launched -> no transition
        assert_eq!(tracker.observe("t1", 100, 200, "agy", None), None);
        // Still running TUI -> no transition
        assert_eq!(tracker.observe("t1", 100, 200, "agy", None), None);
        // Intermediate `/bin/sh -ic` wrapper -> never treated as bare shell
        assert_eq!(tracker.observe("t1", 100, 100, "/bin/sh", Some("-ic")), None);
        // TUI exits back to bare zsh -> triggers once!
        assert_eq!(tracker.observe("t1", 100, 100, "/bin/zsh", Some("-i")), Some(100));
        // Staying at bare zsh -> does NOT re-trigger
        assert_eq!(tracker.observe("t1", 100, 100, "/bin/zsh", Some("-i")), None);
    }

    #[cfg(unix)]
    #[test]
    fn real_unix_pty_zsh_recovers_opost_after_raw_child_ctrl_c_and_never_touches_active_tui() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::io::FromRawFd;
        use std::os::unix::process::CommandExt;
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};

        if !Path::new("/bin/zsh").exists() {
            return;
        }

        // Helper: open real Unix PTY pair via libc::openpty
        fn open_pty() -> (libc::c_int, libc::c_int, PathBuf) {
            let mut master: libc::c_int = -1;
            let mut slave: libc::c_int = -1;
            let rc = unsafe {
                libc::openpty(
                    &mut master,
                    &mut slave,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                )
            };
            assert_eq!(rc, 0, "openpty must succeed");
            let name_ptr = unsafe { libc::ttyname(slave) };
            assert!(!name_ptr.is_null(), "ttyname(slave) must succeed");
            let path = PathBuf::from(
                unsafe { std::ffi::CStr::from_ptr(name_ptr) }
                    .to_string_lossy()
                    .into_owned(),
            );
            (master, slave, path)
        }

        fn drain_master(master: libc::c_int, dur: Duration) -> Vec<u8> {
            let mut out = Vec::new();
            let deadline = Instant::now() + dur;
            let mut buf = [0u8; 4096];
            while Instant::now() < deadline {
                let mut pfd = libc::pollfd {
                    fd: master,
                    events: libc::POLLIN,
                    revents: 0,
                };
                let prc = unsafe { libc::poll(&mut pfd, 1, 30) };
                if prc > 0 && (pfd.revents & libc::POLLIN) != 0 {
                    let n = unsafe {
                        libc::read(master, buf.as_mut_ptr().cast::<libc::c_void>(), buf.len())
                    };
                    if n > 0 {
                        out.extend_from_slice(&buf[..n as usize]);
                    } else {
                        break;
                    }
                }
            }
            out
        }

        fn read_termios(path: &Path) -> libc::termios {
            let cpath = CString::new(path.as_os_str().as_bytes()).unwrap();
            let fd = unsafe {
                libc::open(
                    cpath.as_ptr(),
                    libc::O_RDWR | libc::O_NOCTTY | libc::O_NONBLOCK | libc::O_CLOEXEC,
                )
            };
            assert!(fd >= 0, "open slave path must succeed");
            let mut tio: libc::termios = unsafe { std::mem::zeroed() };
            assert_eq!(unsafe { libc::tcgetattr(fd, &mut tio) }, 0);
            unsafe { libc::close(fd) };
            tio
        }

        // Part 1: Existing plain `zsh -i -f` (no ttyctl -f) -> active TUI guard + tcsetattr recovery
        {
            let (master, slave, slave_path) = open_pty();
            let s_in = unsafe { Stdio::from_raw_fd(libc::dup(slave)) };
            let s_out = unsafe { Stdio::from_raw_fd(libc::dup(slave)) };
            let s_err = unsafe { Stdio::from_raw_fd(libc::dup(slave)) };
            unsafe { libc::close(slave) };

            let mut child = unsafe {
                Command::new("/bin/zsh")
                    .args(["-i", "-f"])
                    .stdin(s_in)
                    .stdout(s_out)
                    .stderr(s_err)
                    .pre_exec(|| {
                        if libc::setsid() < 0 {
                            return Err(std::io::Error::last_os_error());
                        }
                        if libc::ioctl(0, libc::TIOCSCTTY as libc::c_ulong, 0) < 0 {
                            return Err(std::io::Error::last_os_error());
                        }
                        Ok(())
                    })
                    .spawn()
                    .expect("spawn zsh -i -f")
            };
            let shell_pid = child.id();
            let _ = drain_master(master, Duration::from_millis(350));

            // Launch raw-mode child that clears OPOST & ISIG via tty.setraw(0) and aborts on Ctrl+C without restoring
            let raw_cmd = b"python3 -c \"import tty,os; tty.setraw(0); os.write(1,b'RAW_READY'); os.read(0,1); os._exit(130)\"\r";
            unsafe {
                libc::write(
                    master,
                    raw_cmd.as_ptr().cast::<libc::c_void>(),
                    raw_cmd.len(),
                );
            }
            let out_raw = drain_master(master, Duration::from_millis(500));
            assert!(
                out_raw.windows(9).any(|w| w == b"RAW_READY"),
                "raw child must enter raw mode"
            );

            // ACTIVE TUI GUARD: while raw child owns foreground, sanitizer MUST skip and leave OPOST=0 untouched!
            let tio_during = read_termios(&slave_path);
            assert_eq!(tio_during.c_oflag & libc::OPOST, 0, "raw child must have cleared OPOST");
            let guard_res = sanitize_pty_termios_for_shell_pid(shell_pid);
            assert_eq!(
                guard_res,
                TermiosSanitizeResult::SkippedForegroundBusy,
                "must NEVER alter termios while an active TUI owns foreground"
            );
            let tio_still_raw = read_termios(&slave_path);
            assert_eq!(
                tio_still_raw.c_oflag & libc::OPOST,
                0,
                "active TUI OPOST must remain untouched"
            );

            // Send Ctrl+C (\x03) so raw child aborts back to zsh leaving OPOST=0 & ISIG=0 leaked
            let ctrl_c = [0x03u8];
            unsafe {
                libc::write(master, ctrl_c.as_ptr().cast::<libc::c_void>(), ctrl_c.len());
            }
            let _ = drain_master(master, Duration::from_millis(450));

            let tio_leaked = read_termios(&slave_path);
            assert_eq!(
                tio_leaked.c_oflag & libc::OPOST,
                0,
                "zsh with default ttyctl -u reproduces leaked OPOST=0 after raw Ctrl+C exit"
            );

            // Now shell is back in foreground -> non-intrusive tcsetattr restores OPOST & ISIG with 0 stdin bytes!
            let fix_res = sanitize_pty_termios_for_shell_pid(shell_pid);
            assert!(
                matches!(
                    fix_res,
                    TermiosSanitizeResult::Restored {
                        opost_fixed: true,
                        isig_fixed: true,
                        ..
                    }
                ),
                "expected Restored with opost_fixed=true and isig_fixed=true, got {fix_res:?}"
            );
            let tio_fixed = read_termios(&slave_path);
            assert_ne!(tio_fixed.c_oflag & libc::OPOST, 0, "OPOST must be restored");
            assert_ne!(tio_fixed.c_oflag & libc::ONLCR, 0, "ONLCR must be restored");
            assert_ne!(tio_fixed.c_lflag & libc::ISIG, 0, "ISIG must be restored");
            // Second call is an idempotent no-op
            assert!(matches!(
                sanitize_pty_termios_for_shell_pid(shell_pid),
                TermiosSanitizeResult::AlreadyHealthy { .. }
            ));

            let _ = child.kill();
            let _ = child.wait();
            unsafe { libc::close(master) };
        }

        // Part 2: Warm-pool / bare `zsh -i` with `prepare_zsh_ttyctl_zdotdir` -> zero staircase after Ctrl+C!
        {
            let tmp_dir = std::env::temp_dir().join(format!(
                "herdr-pty-ttyctl-test-{}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&tmp_dir);
            let zdotdir = prepare_zsh_ttyctl_zdotdir(&tmp_dir).expect("prepare zdotdir");
            let fake_home = tmp_dir.join("home");
            std::fs::create_dir_all(&fake_home).unwrap();

            let (master, slave, slave_path) = open_pty();
            let s_in = unsafe { Stdio::from_raw_fd(libc::dup(slave)) };
            let s_out = unsafe { Stdio::from_raw_fd(libc::dup(slave)) };
            let s_err = unsafe { Stdio::from_raw_fd(libc::dup(slave)) };
            unsafe { libc::close(slave) };

            let mut child = unsafe {
                Command::new("/bin/zsh")
                    .arg("-i")
                    .env("HOME", &fake_home)
                    .env("ZDOTDIR", &zdotdir)
                    .env_remove("_HERDR_ORIG_ZDOTDIR")
                    .stdin(s_in)
                    .stdout(s_out)
                    .stderr(s_err)
                    .pre_exec(|| {
                        if libc::setsid() < 0 {
                            return Err(std::io::Error::last_os_error());
                        }
                        if libc::ioctl(0, libc::TIOCSCTTY as libc::c_ulong, 0) < 0 {
                            return Err(std::io::Error::last_os_error());
                        }
                        Ok(())
                    })
                    .spawn()
                    .expect("spawn zsh -i with ttyctl zdotdir")
            };
            let _ = drain_master(master, Duration::from_millis(400));

            let raw_cmd = b"python3 -c \"import tty,os; tty.setraw(0); os.write(1,b'RAW2_OK'); os.read(0,1); os._exit(130)\"\r";
            unsafe {
                libc::write(
                    master,
                    raw_cmd.as_ptr().cast::<libc::c_void>(),
                    raw_cmd.len(),
                );
            }
            let out_raw = drain_master(master, Duration::from_millis(500));
            assert!(out_raw.windows(7).any(|w| w == b"RAW2_OK"));

            let ctrl_c = [0x03u8];
            unsafe {
                libc::write(master, ctrl_c.as_ptr().cast::<libc::c_void>(), ctrl_c.len());
            }
            let _ = drain_master(master, Duration::from_millis(450));

            // zsh with ttyctl -f automatically heals OPOST=1 & ISIG=1 immediately!
            let tio_after = read_termios(&slave_path);
            assert_ne!(tio_after.c_oflag & libc::OPOST, 0, "ttyctl -f must keep OPOST=1");
            assert_ne!(tio_after.c_lflag & libc::ISIG, 0, "ttyctl -f must keep ISIG=1");

            // Verify real `\r\n` output (zero staircase) on subsequent command!
            let check_cmd = b"printf 'ZERO_STAIR_1\\nZERO_STAIR_2\\n'\r";
            unsafe {
                libc::write(
                    master,
                    check_cmd.as_ptr().cast::<libc::c_void>(),
                    check_cmd.len(),
                );
            }
            let out_after = drain_master(master, Duration::from_millis(400));
            assert!(
                out_after
                    .windows(b"ZERO_STAIR_1\r\nZERO_STAIR_2\r\n".len())
                    .any(|w| w == b"ZERO_STAIR_1\r\nZERO_STAIR_2\r\n"),
                "subsequent command must emit CRLF (zero staircase), got: {:?}",
                String::from_utf8_lossy(&out_after)
            );

            let _ = child.kill();
            let _ = child.wait();
            unsafe { libc::close(master) };
            let _ = std::fs::remove_dir_all(&tmp_dir);
        }
    }

    #[cfg(unix)]
    #[test]
    fn real_unix_pty_wrap_interactive_zsh_keeps_opost_and_crlf_across_two_commands_after_ctrl_c() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::io::FromRawFd;
        use std::os::unix::process::CommandExt;
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};

        if !Path::new("/bin/zsh").exists() {
            return;
        }

        let tmp_dir = std::env::temp_dir().join(format!(
            "herdr-wrap-interactive-zsh-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp_dir);
        let zdotdir = prepare_zsh_ttyctl_zdotdir(&tmp_dir.join("wrap")).expect("prepare zdotdir");
        let fake_home = tmp_dir.join("home");
        std::fs::create_dir_all(&fake_home).unwrap();

        let launch = crate::agent_pty::wrap_interactive(
            vec![
                "python3".into(),
                "-c".into(),
                "import tty,os; tty.setraw(0); os.write(1,b'WRAP_RAW_UP'); os.read(0,1); os._exit(130)".into(),
            ],
            false,
            "/bin/zsh",
        )
        .expect("wrap_interactive");

        let mut master: libc::c_int = -1;
        let mut slave: libc::c_int = -1;
        assert_eq!(
            unsafe {
                libc::openpty(
                    &mut master,
                    &mut slave,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                )
            },
            0
        );
        let slave_path = PathBuf::from(
            unsafe { std::ffi::CStr::from_ptr(libc::ttyname(slave)) }
                .to_string_lossy()
                .into_owned(),
        );
        let s_in = unsafe { Stdio::from_raw_fd(libc::dup(slave)) };
        let s_out = unsafe { Stdio::from_raw_fd(libc::dup(slave)) };
        let s_err = unsafe { Stdio::from_raw_fd(libc::dup(slave)) };
        unsafe { libc::close(slave) };

        let drain = |dur: Duration| -> Vec<u8> {
            let mut out = Vec::new();
            let deadline = Instant::now() + dur;
            let mut buf = [0u8; 4096];
            while Instant::now() < deadline {
                let mut pfd = libc::pollfd {
                    fd: master,
                    events: libc::POLLIN,
                    revents: 0,
                };
                if unsafe { libc::poll(&mut pfd, 1, 30) } > 0 && (pfd.revents & libc::POLLIN) != 0 {
                    let n = unsafe {
                        libc::read(master, buf.as_mut_ptr().cast::<libc::c_void>(), buf.len())
                    };
                    if n > 0 {
                        out.extend_from_slice(&buf[..n as usize]);
                    } else {
                        break;
                    }
                }
            }
            out
        };
        let read_tio = || -> libc::termios {
            let cpath = CString::new(slave_path.as_os_str().as_bytes()).unwrap();
            let fd = unsafe {
                libc::open(
                    cpath.as_ptr(),
                    libc::O_RDWR | libc::O_NOCTTY | libc::O_NONBLOCK | libc::O_CLOEXEC,
                )
            };
            assert!(fd >= 0);
            let mut tio: libc::termios = unsafe { std::mem::zeroed() };
            assert_eq!(unsafe { libc::tcgetattr(fd, &mut tio) }, 0);
            unsafe { libc::close(fd) };
            tio
        };

        let mut child = unsafe {
            Command::new(&launch[0])
                .args(&launch[1..])
                .env("HOME", &fake_home)
                .env("ZDOTDIR", &zdotdir)
                .env_remove("_HERDR_ORIG_ZDOTDIR")
                .env("TERM", "xterm-256color")
                .stdin(s_in)
                .stdout(s_out)
                .stderr(s_err)
                .pre_exec(|| {
                    if libc::setsid() < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    if libc::ioctl(0, libc::TIOCSCTTY as libc::c_ulong, 0) < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                })
                .spawn()
                .expect("spawn wrap_interactive zsh")
        };

        let out_init = drain(Duration::from_millis(650));
        assert!(
            out_init.windows(11).any(|w| w == b"WRAP_RAW_UP"),
            "raw child under wrap_interactive must start, got: {:?}",
            String::from_utf8_lossy(&out_init)
        );

        // Ctrl+C exits raw child with OPOST=0; wrap_interactive execs `/bin/zsh -i` with ZDOTDIR wrapper.
        let ctrl_c = [0x03u8];
        unsafe {
            libc::write(master, ctrl_c.as_ptr().cast::<libc::c_void>(), ctrl_c.len());
        }
        let _ = drain(Duration::from_millis(700));
        let tio0 = read_tio();
        assert_ne!(tio0.c_oflag & libc::OPOST, 0, "OPOST must be 1 right after wrap_interactive execs zsh");
        assert_ne!(tio0.c_lflag & libc::ISIG, 0, "ISIG must be 1 right after wrap_interactive execs zsh");

        // Consecutive command #1: ZLE must NOT roll OPOST back to 0!
        let cmd1 = b"printf 'WRAP_A1\\nWRAP_B1\\n'\r";
        unsafe {
            libc::write(master, cmd1.as_ptr().cast::<libc::c_void>(), cmd1.len());
        }
        let out1 = drain(Duration::from_millis(500));
        let tio1 = read_tio();
        assert!(
            out1.windows(b"WRAP_A1\r\nWRAP_B1\r\n".len())
                .any(|w| w == b"WRAP_A1\r\nWRAP_B1\r\n"),
            "command #1 after wrap_interactive Ctrl+C must emit CRLF, got: {:?}",
            String::from_utf8_lossy(&out1)
        );
        assert_ne!(tio1.c_oflag & libc::OPOST, 0, "OPOST must stay 1 after command #1");

        // Consecutive command #2: verify permanent stability (no shttyinfo rollback!)
        let cmd2 = b"printf 'WRAP_A2\\nWRAP_B2\\n'\r";
        unsafe {
            libc::write(master, cmd2.as_ptr().cast::<libc::c_void>(), cmd2.len());
        }
        let out2 = drain(Duration::from_millis(500));
        let tio2 = read_tio();
        assert!(
            out2.windows(b"WRAP_A2\r\nWRAP_B2\r\n".len())
                .any(|w| w == b"WRAP_A2\r\nWRAP_B2\r\n"),
            "command #2 after wrap_interactive Ctrl+C must emit CRLF, got: {:?}",
            String::from_utf8_lossy(&out2)
        );
        assert_ne!(tio2.c_oflag & libc::OPOST, 0, "OPOST must stay 1 after command #2");

        let _ = child.kill();
        let _ = child.wait();
        unsafe { libc::close(master) };
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[cfg(unix)]
    #[test]
    fn real_unix_pty_zdotdir_wrapper_preserves_custom_zshenv_helper_and_user_override() {
        use std::os::unix::io::FromRawFd;
        use std::os::unix::process::CommandExt;
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};

        if !Path::new("/bin/zsh").exists() {
            return;
        }

        let tmp_dir = std::env::temp_dir().join(format!(
            "herdr-zdotdir-helper-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp_dir);
        let zdotdir = prepare_zsh_ttyctl_zdotdir(&tmp_dir.join("wrap")).expect("prepare zdotdir");
        let fake_home = tmp_dir.join("home");
        let custom_zd = tmp_dir.join("custom_zd");
        let override_zd = tmp_dir.join("override_zd");
        std::fs::create_dir_all(&fake_home).unwrap();
        std::fs::create_dir_all(&custom_zd).unwrap();
        std::fs::create_dir_all(&override_zd).unwrap();

        // Case 1: Custom `$ZDOTDIR/.zshenv` executes `source "$ZDOTDIR/helper.zsh"`.
        std::fs::write(custom_zd.join("helper.zsh"), "export HELPER_MARKER=loaded_ok\n").unwrap();
        std::fs::write(custom_zd.join(".zshenv"), "source \"$ZDOTDIR/helper.zsh\"\n").unwrap();
        std::fs::write(custom_zd.join(".zshrc"), "export RC_SEEN_ZD=\"$ZDOTDIR\"\n").unwrap();

        // Case 2: User `$HOME/.zshenv` itself runs `export ZDOTDIR="<override_zd>"`.
        std::fs::write(
            fake_home.join(".zshenv"),
            format!("export ZDOTDIR=\"{}\"\n", override_zd.display()),
        )
        .unwrap();
        std::fs::write(
            override_zd.join(".zshrc"),
            "export OVERRIDE_RC_OK=yes\nexport OVERRIDE_RC_ZD=\"$ZDOTDIR\"\n",
        )
        .unwrap();

        let run_zsh_check = |orig_zd: Option<&Path>, cmd: &[u8]| -> String {
            let mut master: libc::c_int = -1;
            let mut slave: libc::c_int = -1;
            assert_eq!(
                unsafe {
                    libc::openpty(
                        &mut master,
                        &mut slave,
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                    )
                },
                0
            );
            let s_in = unsafe { Stdio::from_raw_fd(libc::dup(slave)) };
            let s_out = unsafe { Stdio::from_raw_fd(libc::dup(slave)) };
            let s_err = unsafe { Stdio::from_raw_fd(libc::dup(slave)) };
            unsafe { libc::close(slave) };

            let mut c = Command::new("/bin/zsh");
            c.arg("-i")
                .env("HOME", &fake_home)
                .env("ZDOTDIR", &zdotdir)
                .env("TERM", "xterm-256color")
                .stdin(s_in)
                .stdout(s_out)
                .stderr(s_err);
            if let Some(orig) = orig_zd {
                c.env("_HERDR_ORIG_ZDOTDIR", orig);
            } else {
                c.env_remove("_HERDR_ORIG_ZDOTDIR");
            }
            let mut child = unsafe {
                c.pre_exec(|| {
                    if libc::setsid() < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    if libc::ioctl(0, libc::TIOCSCTTY as libc::c_ulong, 0) < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                })
                .spawn()
                .expect("spawn zsh -i")
            };

            let drain = |dur: Duration| -> Vec<u8> {
                let mut out = Vec::new();
                let deadline = Instant::now() + dur;
                let mut buf = [0u8; 4096];
                while Instant::now() < deadline {
                    let mut pfd = libc::pollfd {
                        fd: master,
                        events: libc::POLLIN,
                        revents: 0,
                    };
                    if unsafe { libc::poll(&mut pfd, 1, 30) } > 0 && (pfd.revents & libc::POLLIN) != 0 {
                        let n = unsafe {
                            libc::read(master, buf.as_mut_ptr().cast::<libc::c_void>(), buf.len())
                        };
                        if n > 0 {
                            out.extend_from_slice(&buf[..n as usize]);
                        } else {
                            break;
                        }
                    }
                }
                out
            };

            let _ = drain(Duration::from_millis(450));
            unsafe {
                libc::write(master, cmd.as_ptr().cast::<libc::c_void>(), cmd.len());
            }
            let out = drain(Duration::from_millis(450));
            let _ = child.kill();
            let _ = child.wait();
            unsafe { libc::close(master) };
            String::from_utf8_lossy(&out).into_owned()
        };

        let out_helper = run_zsh_check(
            Some(&custom_zd),
            b"printf 'H=%s|Z=%s|RC=%s|F=' \"$HELPER_MARKER\" \"$ZDOTDIR\" \"$RC_SEEN_ZD\"; ttyctl\r",
        );
        assert!(
            out_helper.contains("H=loaded_ok"),
            "user $ZDOTDIR/.zshenv must resolve source \"$ZDOTDIR/helper.zsh\", got: {out_helper:?}"
        );
        assert!(
            out_helper.contains(&format!("Z={}", custom_zd.display())),
            "ZDOTDIR must be restored to custom_zd, got: {out_helper:?}"
        );
        assert!(
            out_helper.contains(&format!("RC={}", custom_zd.display())),
            "user .zshrc must observe custom_zd, got: {out_helper:?}"
        );
        assert!(
            out_helper.contains("is frozen"),
            "ttyctl -f must remain active after custom ZDOTDIR load, got: {out_helper:?}"
        );

        let out_override = run_zsh_check(
            None,
            b"printf 'O=%s|Z=%s|F=' \"$OVERRIDE_RC_OK\" \"$OVERRIDE_RC_ZD\"; ttyctl\r",
        );
        assert!(
            out_override.contains("O=yes"),
            "user .zshenv `export ZDOTDIR=...` must still source override .zshrc, got: {out_override:?}"
        );
        assert!(
            out_override.contains(&format!("Z={}", override_zd.display())),
            "override ZDOTDIR must be preserved, got: {out_override:?}"
        );
        assert!(
            out_override.contains("is frozen"),
            "ttyctl -f must still run even when user .zshenv exports ZDOTDIR, got: {out_override:?}"
        );

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[cfg(unix)]
    #[test]
    fn real_unix_pty_legacy_zsh_manual_reseed_keeps_opost_and_crlf_across_two_commands() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::io::FromRawFd;
        use std::os::unix::process::CommandExt;
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};

        if !Path::new("/bin/zsh").exists() {
            return;
        }

        let mut master: libc::c_int = -1;
        let mut slave: libc::c_int = -1;
        assert_eq!(
            unsafe {
                libc::openpty(
                    &mut master,
                    &mut slave,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                )
            },
            0
        );
        let slave_path = PathBuf::from(
            unsafe { std::ffi::CStr::from_ptr(libc::ttyname(slave)) }
                .to_string_lossy()
                .into_owned(),
        );
        let s_in = unsafe { Stdio::from_raw_fd(libc::dup(slave)) };
        let s_out = unsafe { Stdio::from_raw_fd(libc::dup(slave)) };
        let s_err = unsafe { Stdio::from_raw_fd(libc::dup(slave)) };
        unsafe { libc::close(slave) };

        let drain = |dur: Duration| -> Vec<u8> {
            let mut out = Vec::new();
            let deadline = Instant::now() + dur;
            let mut buf = [0u8; 4096];
            while Instant::now() < deadline {
                let mut pfd = libc::pollfd {
                    fd: master,
                    events: libc::POLLIN,
                    revents: 0,
                };
                if unsafe { libc::poll(&mut pfd, 1, 30) } > 0 && (pfd.revents & libc::POLLIN) != 0 {
                    let n = unsafe {
                        libc::read(master, buf.as_mut_ptr().cast::<libc::c_void>(), buf.len())
                    };
                    if n > 0 {
                        out.extend_from_slice(&buf[..n as usize]);
                    } else {
                        break;
                    }
                }
            }
            out
        };
        let read_tio = || -> libc::termios {
            let cpath = CString::new(slave_path.as_os_str().as_bytes()).unwrap();
            let fd = unsafe {
                libc::open(
                    cpath.as_ptr(),
                    libc::O_RDWR | libc::O_NOCTTY | libc::O_NONBLOCK | libc::O_CLOEXEC,
                )
            };
            assert!(fd >= 0);
            let mut tio: libc::termios = unsafe { std::mem::zeroed() };
            assert_eq!(unsafe { libc::tcgetattr(fd, &mut tio) }, 0);
            unsafe { libc::close(fd) };
            tio
        };

        // Legacy pre-upgrade `zsh -i -f` (no ZDOTDIR wrapper, default `ttyctl -u`).
        let mut child = unsafe {
            Command::new("/bin/zsh")
                .args(["-i", "-f"])
                .stdin(s_in)
                .stdout(s_out)
                .stderr(s_err)
                .pre_exec(|| {
                    if libc::setsid() < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    if libc::ioctl(0, libc::TIOCSCTTY as libc::c_ulong, 0) < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                })
                .spawn()
                .expect("spawn legacy zsh -i -f")
        };
        let shell_pid = child.id();
        let _ = drain(Duration::from_millis(350));

        let raw_cmd = b"python3 -c \"import tty,os; tty.setraw(0); os.write(1,b'LEG_RAW'); os.read(0,1); os._exit(130)\"\r";
        unsafe {
            libc::write(master, raw_cmd.as_ptr().cast::<libc::c_void>(), raw_cmd.len());
        }
        assert!(drain(Duration::from_millis(500)).windows(7).any(|w| w == b"LEG_RAW"));

        let ctrl_c = [0x03u8];
        unsafe {
            libc::write(master, ctrl_c.as_ptr().cast::<libc::c_void>(), ctrl_c.len());
        }
        let _ = drain(Duration::from_millis(450));
        assert_eq!(read_tio().c_oflag & libc::OPOST, 0, "legacy zsh leaks OPOST=0");

        // User explicitly clicks "Reset Terminal": tcsetattr + confirmed-bare-shell reseed command.
        assert!(matches!(
            sanitize_pty_termios_for_shell_pid(shell_pid),
            TermiosSanitizeResult::Restored { opost_fixed: true, .. }
        ));
        assert!(is_shell_foreground_pgrp_live(shell_pid));
        let reseed = build_manual_shell_tty_reseed_command("/bin/zsh").expect("zsh reseed");
        unsafe {
            libc::write(master, reseed.as_ptr().cast::<libc::c_void>(), reseed.len());
        }
        let _ = drain(Duration::from_millis(450));

        // Now execute TWO consecutive printf commands and assert BOTH emit CRLF & OPOST stays 1!
        for (idx, cmd, expected) in [
            (1, b"printf 'LEG_A1\\nLEG_B1\\n'\r".as_slice(), b"LEG_A1\r\nLEG_B1\r\n".as_slice()),
            (2, b"printf 'LEG_A2\\nLEG_B2\\n'\r".as_slice(), b"LEG_A2\r\nLEG_B2\r\n".as_slice()),
        ] {
            unsafe {
                libc::write(master, cmd.as_ptr().cast::<libc::c_void>(), cmd.len());
            }
            let out = drain(Duration::from_millis(450));
            let tio = read_tio();
            assert!(
                out.windows(expected.len()).any(|w| w == expected),
                "legacy zsh command #{idx} after manual reset must emit CRLF, got: {:?}",
                String::from_utf8_lossy(&out)
            );
            assert_ne!(
                tio.c_oflag & libc::OPOST,
                0,
                "legacy zsh OPOST must remain 1 after command #{idx}"
            );
        }

        let _ = child.kill();
        let _ = child.wait();
        unsafe { libc::close(master) };
    }

    #[cfg(unix)]
    #[test]
    fn real_unix_pty_manual_reseed_aborts_unsent_drafts_without_executing_and_keeps_opost_crlf() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::io::FromRawFd;
        use std::os::unix::process::CommandExt;
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};

        if !Path::new("/bin/zsh").exists() {
            return;
        }

        let reseed = build_manual_shell_tty_reseed_command("/bin/zsh").expect("zsh reseed");
        assert!(reseed.starts_with('\x03'), "manual reseed must lead with Ctrl+C (\\x03)");

        let tmp_dir = std::env::temp_dir().join(format!(
            "herdr-manual-reseed-draft-guard-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp_dir);
        std::fs::create_dir_all(&tmp_dir).unwrap();

        let precious = tmp_dir.join("precious.txt");
        let sentinel = tmp_dir.join("sentinel_comment");
        let multi_sentinel = tmp_dir.join("sentinel_dquote");
        std::fs::write(&precious, "do not delete").unwrap();

        let cases: [(&str, String); 3] = [
            ("unsent_rm_draft", format!("rm -f {}", precious.display())),
            ("unsent_comment_draft", format!("touch {} #", sentinel.display())),
            (
                "unsent_dquote_multiline_draft",
                format!("echo \"unclosed\rtouch {}", multi_sentinel.display()),
            ),
        ];

        for (label, draft) in cases {
            let mut master: libc::c_int = -1;
            let mut slave: libc::c_int = -1;
            assert_eq!(
                unsafe {
                    libc::openpty(
                        &mut master,
                        &mut slave,
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                    )
                },
                0
            );
            let slave_path = PathBuf::from(
                unsafe { std::ffi::CStr::from_ptr(libc::ttyname(slave)) }
                    .to_string_lossy()
                    .into_owned(),
            );
            let s_in = unsafe { Stdio::from_raw_fd(libc::dup(slave)) };
            let s_out = unsafe { Stdio::from_raw_fd(libc::dup(slave)) };
            let s_err = unsafe { Stdio::from_raw_fd(libc::dup(slave)) };
            unsafe { libc::close(slave) };

            let drain = |dur: Duration| -> Vec<u8> {
                let mut out = Vec::new();
                let deadline = Instant::now() + dur;
                let mut buf = [0u8; 4096];
                while Instant::now() < deadline {
                    let mut pfd = libc::pollfd {
                        fd: master,
                        events: libc::POLLIN,
                        revents: 0,
                    };
                    if unsafe { libc::poll(&mut pfd, 1, 30) } > 0 && (pfd.revents & libc::POLLIN) != 0
                    {
                        let n = unsafe {
                            libc::read(master, buf.as_mut_ptr().cast::<libc::c_void>(), buf.len())
                        };
                        if n > 0 {
                            out.extend_from_slice(&buf[..n as usize]);
                        } else {
                            break;
                        }
                    }
                }
                out
            };
            let read_tio = || -> libc::termios {
                let cpath = CString::new(slave_path.as_os_str().as_bytes()).unwrap();
                let fd = unsafe {
                    libc::open(
                        cpath.as_ptr(),
                        libc::O_RDWR | libc::O_NOCTTY | libc::O_NONBLOCK | libc::O_CLOEXEC,
                    )
                };
                assert!(fd >= 0);
                let mut tio: libc::termios = unsafe { std::mem::zeroed() };
                assert_eq!(unsafe { libc::tcgetattr(fd, &mut tio) }, 0);
                unsafe { libc::close(fd) };
                tio
            };

            let mut child = unsafe {
                Command::new("/bin/zsh")
                    .args(["-i", "-f"])
                    .stdin(s_in)
                    .stdout(s_out)
                    .stderr(s_err)
                    .pre_exec(|| {
                        if libc::setsid() < 0 {
                            return Err(std::io::Error::last_os_error());
                        }
                        if libc::ioctl(0, libc::TIOCSCTTY as libc::c_ulong, 0) < 0 {
                            return Err(std::io::Error::last_os_error());
                        }
                        Ok(())
                    })
                    .spawn()
                    .expect("spawn zsh -i -f")
            };
            let shell_pid = child.id();
            let _ = drain(Duration::from_millis(350));

            // Leak OPOST=0 & ISIG=0 via raw child aborted by Ctrl+C
            let raw_cmd = b"python3 -c \"import tty,os; tty.setraw(0); os.write(1,b'DRF_RAW'); os.read(0,1); os._exit(130)\"\r";
            unsafe {
                libc::write(master, raw_cmd.as_ptr().cast::<libc::c_void>(), raw_cmd.len());
            }
            assert!(drain(Duration::from_millis(500)).windows(7).any(|w| w == b"DRF_RAW"));
            let ctrl_c = [0x03u8];
            unsafe {
                libc::write(master, ctrl_c.as_ptr().cast::<libc::c_void>(), ctrl_c.len());
            }
            let _ = drain(Duration::from_millis(400));
            assert_eq!(read_tio().c_oflag & libc::OPOST, 0, "{label}: raw exit must leak OPOST=0");

            // Type unsent draft into the prompt (without final Enter)
            unsafe {
                libc::write(master, draft.as_ptr().cast::<libc::c_void>(), draft.len());
            }
            let _ = drain(Duration::from_millis(250));

            // Run sanitize (restores ISIG=1 + OPOST=1) then manual reseed command (\x03 + stty + ttyctl -f)
            assert!(matches!(
                sanitize_pty_termios_for_shell_pid(shell_pid),
                TermiosSanitizeResult::Restored {
                    opost_fixed: true,
                    isig_fixed: true,
                    ..
                }
            ));
            assert!(is_shell_foreground_pgrp_live(shell_pid));
            unsafe {
                libc::write(master, reseed.as_ptr().cast::<libc::c_void>(), 1);
            }
            std::thread::sleep(Duration::from_millis(35));
            unsafe {
                libc::write(
                    master,
                    reseed[1..].as_ptr().cast::<libc::c_void>(),
                    reseed.len() - 1,
                );
            }
            let _ = drain(Duration::from_millis(450));

            assert!(
                precious.exists(),
                "{label}: unsent rm -f draft MUST NOT execute — precious file was deleted!"
            );
            assert!(
                !sentinel.exists(),
                "{label}: unsent touch # draft MUST NOT execute — sentinel file was created!"
            );
            assert!(
                !multi_sentinel.exists(),
                "{label}: unsent dquote> draft MUST NOT execute — multi sentinel was created!"
            );

            // Verify ttyctl -f froze healthy termios and TWO consecutive printf commands keep CRLF + OPOST=1
            for (idx, cmd, expected) in [
                (
                    1,
                    b"printf 'DRF_A1\\nDRF_B1\\n'\r".as_slice(),
                    b"DRF_A1\r\nDRF_B1\r\n".as_slice(),
                ),
                (
                    2,
                    b"printf 'DRF_A2\\nDRF_B2\\n'\r".as_slice(),
                    b"DRF_A2\r\nDRF_B2\r\n".as_slice(),
                ),
            ] {
                unsafe {
                    libc::write(master, cmd.as_ptr().cast::<libc::c_void>(), cmd.len());
                }
                let out = drain(Duration::from_millis(450));
                let tio = read_tio();
                assert!(
                    out.windows(expected.len()).any(|w| w == expected),
                    "{label}: command #{idx} must emit CRLF, got: {:?}",
                    String::from_utf8_lossy(&out)
                );
                assert_ne!(
                    tio.c_oflag & libc::OPOST,
                    0,
                    "{label}: OPOST must remain 1 after command #{idx}"
                );
            }

            let _ = child.kill();
            let _ = child.wait();
            unsafe { libc::close(master) };
        }

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
