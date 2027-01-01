import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, posix } from "node:path";
import { promisify } from "node:util";
import { SHELL_HARNESSES } from "@herdr-pocket/protocol";
import { launcherName, returnedShell } from "./agentPty.ts";
import type { HcTerminal } from "./hcContract.ts";

const execFileAsync = promisify(execFile);

/** Maximum time (ms) allowed for a non-intrusive PTY slave termios check/restore. */
const PTY_TERMIOS_HELPER_TIMEOUT_MS = 1_500;
const PTY_TERMIOS_HELPER_MAX_BUFFER = 16 * 1024;
const SAFE_UNIX_PTY_SLAVE_PATH_RE = /^\/dev\/(?:ttys\d+|pts\/\d+|pty[a-z0-9]+)$/;

export type PtyTermiosSanitizeStatus =
  | "restored"
  | "already_healthy"
  | "skipped_in_flight"
  | "skipped_foreground_busy"
  | "skipped_no_tty"
  | "unsupported"
  | "error";

export interface PtyTermiosSanitizeResult {
  status: PtyTermiosSanitizeStatus;
  ttyPath?: string;
  opostFixed?: boolean;
  onlcrFixed?: boolean;
  isigFixed?: boolean;
  icrnlFixed?: boolean;
}

const inFlightByShellPid = new Set<number>();

function isBareShellForeground(t: HcTerminal): boolean {
  const fg = t.foreground;
  if (!t.pid || !fg?.pid || fg.pid !== t.pid || !fg.argv?.[0]) return false;
  const name = launcherName(fg.argv[0]).toLowerCase();
  if (!SHELL_HARNESSES.has(name)) return false;
  if (fg.argv[1] === "-ic") return false;
  return true;
}

function hadNonShellForeground(t: HcTerminal): boolean {
  const fg = t.foreground;
  if (t.pid && fg?.pid && fg.pid !== t.pid && fg.argv?.[0]) {
    const name = launcherName(fg.argv[0]).toLowerCase();
    if (!SHELL_HARNESSES.has(name)) return true;
  }
  const app = t.status?.app?.trim().toLowerCase();
  if (app && !SHELL_HARNESSES.has(app) && !returnedShell(t)) {
    return true;
  }
  return false;
}

/**
 * Pure transition detector: returns `{ shellPid }` ONLY when the same live terminal
 * transitioned from a non-shell foreground TUI/agent back to its bare interactive shell
 * (both wrapped `agentPty` returned shells and ordinary interactive shells where the user
 * ran a TUI directly and exited via Ctrl+C).
 */
export function detectTuiToShellTransition(
  prev: HcTerminal | undefined,
  next: HcTerminal,
): { shellPid: number } | null {
  if (!prev || next.state === "finished") return null;
  if (!next.pid || !Number.isSafeInteger(next.pid) || next.pid <= 1) return null;
  if (prev.pid !== next.pid) return null;
  if (prev.created_ms != null && next.created_ms != null && prev.created_ms !== next.created_ms) {
    return null;
  }
  if (!hadNonShellForeground(prev)) return null;
  if (!isBareShellForeground(next)) return null;
  return { shellPid: next.pid };
}

/**
 * Parses Linux `/proc/<pid>/stat` to extract `(pgid, tpgid)` safely even when `comm` contains
 * spaces or parentheses.
 */
export function parseLinuxProcStatPgrp(statLine: string): { pgid: number; tpgid: number } | null {
  const closeParen = statLine.lastIndexOf(")");
  if (closeParen < 0) return null;
  const fields = statLine.slice(closeParen + 1).trim().split(/\s+/);
  // After `comm)`: [0]=state, [1]=ppid, [2]=pgrp, [3]=session, [4]=tty_nr, [5]=tpgid
  const pgid = Number(fields[2]);
  const tpgid = Number(fields[5]);
  if (!Number.isSafeInteger(pgid) || !Number.isSafeInteger(tpgid) || pgid <= 0) return null;
  return { pgid, tpgid };
}

/**
 * Parses `ps -o pgid=,tpgid=,tty= -p <pid>` output into validated process group ids and `/dev/...` path.
 */
export function parsePsTtyInfo(
  raw: string,
): { pgid: number; tpgid: number; ttyPath: string | null } | null {
  const line = raw.trim().split(/\r?\n/)[0]?.trim();
  if (!line) return null;
  const parts = line.split(/\s+/);
  if (parts.length < 3) return null;
  const pgid = Number(parts[0]);
  const tpgid = Number(parts[1]);
  const ttyRaw = parts[2] ?? "";
  if (!Number.isSafeInteger(pgid) || !Number.isSafeInteger(tpgid) || pgid <= 0) return null;
  if (!ttyRaw || ttyRaw === "?" || ttyRaw === "??" || ttyRaw === "-") {
    return { pgid, tpgid, ttyPath: null };
  }
  const candidate = ttyRaw.startsWith("/dev/") ? ttyRaw : `/dev/${ttyRaw}`;
  return {
    pgid,
    tpgid,
    ttyPath: SAFE_UNIX_PTY_SLAVE_PATH_RE.test(candidate) ? candidate : null,
  };
}

/**
 * Resolves a Unix shell process's `(pgid, tpgid, ttyPath)` strictly read-only.
 */
export async function inspectUnixShellPty(
  shellPid: number,
  platform: NodeJS.Platform = process.platform,
): Promise<{ pgid: number; tpgid: number; ttyPath: string | null } | null> {
  if (platform === "win32" || !Number.isSafeInteger(shellPid) || shellPid <= 1) return null;
  if (platform === "linux") {
    try {
      const statLine = readFileSync(`/proc/${shellPid}/stat`, "utf8");
      const pgrp = parseLinuxProcStatPgrp(statLine);
      if (!pgrp) return null;
      let ttyPath: string | null = null;
      for (const fd of ["0", "1", "2"]) {
        try {
          const target = readlinkSync(`/proc/${shellPid}/fd/${fd}`);
          if (SAFE_UNIX_PTY_SLAVE_PATH_RE.test(target)) {
            ttyPath = target;
            break;
          }
        } catch {
          // try next stdio fd
        }
      }
      return { ...pgrp, ttyPath };
    } catch {
      return null;
    }
  }
  try {
    const { stdout } = await execFileAsync(
      "ps",
      ["-o", "pgid=,tpgid=,tty=", "-p", String(shellPid)],
      {
        timeout: PTY_TERMIOS_HELPER_TIMEOUT_MS,
        maxBuffer: PTY_TERMIOS_HELPER_MAX_BUFFER,
      },
    );
    return parsePsTtyInfo(stdout);
  } catch {
    return null;
  }
}

const PYTHON_TERMIOS_SANITIZE_SCRIPT = [
  "import json, os, sys, termios",
  "pid = int(sys.argv[1])",
  "tty_path = sys.argv[2]",
  "plat = sys.platform",
  "def shell_is_fg():",
  "    if plat.startswith('linux'):",
  "        try:",
  "            raw = open(f'/proc/{pid}/stat', 'r').read()",
  "            parts = raw[raw.rfind(')') + 1:].strip().split()",
  "            pgid, tpgid = int(parts[2]), int(parts[5])",
  "            return pgid > 0 and pgid == tpgid",
  "        except Exception:",
  "            return False",
  "    import subprocess",
  "    try:",
  "        out = subprocess.check_output(['ps', '-o', 'pgid=,tpgid=', '-p', str(pid)], text=True).strip().split()",
  "        pgid, tpgid = int(out[0]), int(out[1])",
  "        return pgid > 0 and pgid == tpgid",
  "    except Exception:",
  "        return False",
  "if not shell_is_fg():",
  "    print(json.dumps({'status': 'skipped_foreground_busy'}))",
  "    sys.exit(0)",
  "fd = os.open(tty_path, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)",
  "try:",
  "    tio = termios.tcgetattr(fd)",
  "    opost_fix = not bool(tio[1] & termios.OPOST)",
  "    onlcr_fix = not bool(tio[1] & termios.ONLCR)",
  "    isig_fix = not bool(tio[3] & termios.ISIG)",
  "    icrnl_fix = not bool(tio[0] & termios.ICRNL)",
  "    if not (opost_fix or onlcr_fix or isig_fix or icrnl_fix):",
  "        print(json.dumps({'status': 'already_healthy', 'ttyPath': tty_path}))",
  "        sys.exit(0)",
  "    if not shell_is_fg():",
  "        print(json.dumps({'status': 'skipped_foreground_busy'}))",
  "        sys.exit(0)",
  "    tio[0] |= termios.ICRNL",
  "    tio[1] |= (termios.OPOST | termios.ONLCR)",
  "    tio[3] |= termios.ISIG",
  "    termios.tcsetattr(fd, termios.TCSANOW, tio)",
  "    print(json.dumps({'status': 'restored', 'ttyPath': tty_path, 'opostFixed': opost_fix, 'onlcrFixed': onlcr_fix, 'isigFixed': isig_fix, 'icrnlFixed': icrnl_fix}))",
  "finally:",
  "    os.close(fd)",
].join("\n");

/**
 * Non-intrusively checks and repairs corrupted PTY slave termios (`OPOST`, `ONLCR`, `ISIG`, `ICRNL`)
 * after a raw-mode TUI exits back to an interactive shell.
 *
 * Guarantees:
 * - Zero stdin bytes injected into the PTY.
 * - Opens slave device with `O_NOCTTY | O_NONBLOCK` (never steals controlling terminal).
 * - Atomic kernel foreground process group verification (`pgid === tpgid`) both before opening and
 *   immediately before `tcsetattr(..., TCSANOW)`, guaranteeing an active TUI is NEVER altered.
 */
export async function sanitizeReturnedShellPtyTermios(
  shellPid: number,
  opts?: { platform?: NodeJS.Platform; ttyPathOverride?: string },
): Promise<PtyTermiosSanitizeResult> {
  const plat = opts?.platform ?? process.platform;
  if (plat === "win32") return { status: "unsupported" };
  if (!Number.isSafeInteger(shellPid) || shellPid <= 1) return { status: "skipped_no_tty" };
  if (inFlightByShellPid.has(shellPid)) return { status: "skipped_in_flight" };

  inFlightByShellPid.add(shellPid);
  try {
    const info = await inspectUnixShellPty(shellPid, plat);
    if (!info) return { status: "skipped_no_tty" };
    if (info.tpgid !== info.pgid) {
      return { status: "skipped_foreground_busy", ttyPath: info.ttyPath ?? undefined };
    }
    const ttyPath = opts?.ttyPathOverride ?? info.ttyPath;
    if (!ttyPath || !SAFE_UNIX_PTY_SLAVE_PATH_RE.test(ttyPath)) {
      return { status: "skipped_no_tty" };
    }

    const { stdout } = await execFileAsync(
      "python3",
      ["-c", PYTHON_TERMIOS_SANITIZE_SCRIPT, String(shellPid), ttyPath],
      {
        timeout: PTY_TERMIOS_HELPER_TIMEOUT_MS,
        maxBuffer: PTY_TERMIOS_HELPER_MAX_BUFFER,
      },
    );
    const parsed = JSON.parse(stdout.trim()) as PtyTermiosSanitizeResult;
    return parsed && typeof parsed.status === "string" ? parsed : { status: "error" };
  } catch {
    return { status: "error" };
  } finally {
    inFlightByShellPid.delete(shellPid);
  }
}

const ZSH_WRAPPER_FILES: ReadonlyArray<readonly [string, string]> = [
  [
    ".zshenv",
    `# Herdr Pocket transparent zsh wrapper: expose user's original ZDOTDIR during user .zshenv,
# then keep wrapper active until .zshrc for interactive shells.
typeset -g _herdr_wrap_zd="\${ZDOTDIR:-}"
if [[ -n "\${_HERDR_ORIG_ZDOTDIR+x}" ]]; then
  export ZDOTDIR="$_HERDR_ORIG_ZDOTDIR"
else
  unset ZDOTDIR
fi
typeset -g _herdr_pre_zd="\${ZDOTDIR-__HERDR_UNSET__}"
typeset -g _herdr_src_dir="\${ZDOTDIR:-$HOME}"
if [[ -r "$_herdr_src_dir/.zshenv" && "$_herdr_src_dir" != "$_herdr_wrap_zd" ]]; then
  source "$_herdr_src_dir/.zshenv"
fi
typeset -g _herdr_post_zd="\${ZDOTDIR-__HERDR_UNSET__}"
if [[ -o interactive ]]; then
  if [[ "$_herdr_post_zd" != "$_herdr_pre_zd" ]]; then
    if [[ -n "\${ZDOTDIR+x}" ]]; then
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
`,
  ],
  [
    ".zprofile",
    `typeset -g _herdr_wrap_zd="\${ZDOTDIR:-}"
if [[ -n "\${_HERDR_ORIG_ZDOTDIR+x}" ]]; then
  export ZDOTDIR="$_HERDR_ORIG_ZDOTDIR"
else
  unset ZDOTDIR
fi
typeset -g _herdr_pre_zd="\${ZDOTDIR-__HERDR_UNSET__}"
typeset -g _herdr_src_dir="\${ZDOTDIR:-$HOME}"
if [[ -r "$_herdr_src_dir/.zprofile" && "$_herdr_src_dir" != "$_herdr_wrap_zd" ]]; then
  source "$_herdr_src_dir/.zprofile"
fi
typeset -g _herdr_post_zd="\${ZDOTDIR-__HERDR_UNSET__}"
if [[ -o interactive ]]; then
  if [[ "$_herdr_post_zd" != "$_herdr_pre_zd" ]]; then
    if [[ -n "\${ZDOTDIR+x}" ]]; then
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
`,
  ],
  [
    ".zshrc",
    `# Restore user's ZDOTDIR before sourcing user's .zshrc, heal leaked tty flags before first prompt,
# and freeze healthy tty settings (\`ttyctl -f\`) so \`shttyinfo\` never rolls OPOST back to 0.
typeset -g _herdr_wrap_zd="\${ZDOTDIR:-}"
if [[ -n "\${_HERDR_ORIG_ZDOTDIR+x}" ]]; then
  export ZDOTDIR="$_HERDR_ORIG_ZDOTDIR"
else
  unset ZDOTDIR
fi
unset _HERDR_ORIG_ZDOTDIR
if [[ -t 0 ]]; then
  command stty opost onlcr isig icrnl 2>/dev/null || true
fi
typeset -g _herdr_zd="\${ZDOTDIR:-$HOME}"
if [[ -r "$_herdr_zd/.zshrc" && "$_herdr_zd" != "$_herdr_wrap_zd" ]]; then
  source "$_herdr_zd/.zshrc"
fi
unset _herdr_zd _herdr_wrap_zd
if [[ -t 0 ]]; then
  ttyctl -u 2>/dev/null || true
  command stty opost onlcr isig icrnl 2>/dev/null || true
  ttyctl -f 2>/dev/null || true
fi
`,
  ],
  [
    ".zlogin",
    `typeset -g _herdr_wrap_zd="\${ZDOTDIR:-}"
typeset -g _herdr_zd="\${ZDOTDIR:-$HOME}"
if [[ -r "$_herdr_zd/.zlogin" && "$_herdr_zd" != "$_herdr_wrap_zd" ]]; then
  source "$_herdr_zd/.zlogin"
fi
unset _herdr_zd _herdr_wrap_zd
`,
  ],
  [
    ".zlogout",
    `typeset -g _herdr_wrap_zd="\${ZDOTDIR:-}"
typeset -g _herdr_zd="\${ZDOTDIR:-$HOME}"
if [[ -r "$_herdr_zd/.zlogout" && "$_herdr_zd" != "$_herdr_wrap_zd" ]]; then
  source "$_herdr_zd/.zlogout"
fi
unset _herdr_zd _herdr_wrap_zd
`,
  ],
];

/**
 * Prepares a transparent `ZDOTDIR` wrapper directory for newly spawned bare and
 * `interactiveAgentPtyArgv` (`wrap_interactive`) `zsh` terminals. Preserves custom
 * `$ZDOTDIR/.zshenv` `source "$ZDOTDIR/..."` and user `export ZDOTDIR=...` overrides,
 * heals leaked `OPOST`/`ISIG`/`ICRNL`, and freezes healthy `shttyinfo` with `ttyctl -f`.
 */
export function prepareZshTtyctlZdotdir(wrapperDir: string): string | null {
  try {
    mkdirSync(wrapperDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(wrapperDir, 0o700);
    } catch {
      /* ignore */
    }
    for (const [name, body] of ZSH_WRAPPER_FILES) {
      const filePath = join(wrapperDir, name);
      let existing: string | undefined;
      try {
        existing = readFileSync(filePath, "utf8");
      } catch {
        existing = undefined;
      }
      if (existing !== body) {
        writeFileSync(filePath, body, { mode: 0o600 });
        try {
          chmodSync(filePath, 0o600);
        } catch {
          /* ignore */
        }
      }
    }
    return wrapperDir;
  } catch {
    return null;
  }
}

function resolveDefaultUnixShell(): string {
  if (process.env.SHELL) return process.env.SHELL;
  try {
    return userInfo().shell || "";
  } catch {
    return "";
  }
}

/**
 * Returns transparent `ZDOTDIR` env overrides for Unix `zsh` shells (both bare shells and
 * `returnToShell` wrapped agent tabs), or `null` on Windows / non-zsh shells.
 */
export function buildZshTtyctlEnv(
  shellPath?: string,
  existingEnv?: Record<string, string>,
  opts?: { platform?: NodeJS.Platform; homeDir?: string; wrapperDir?: string; inheritedZdotdir?: string },
): Record<string, string> | null {
  const plat = opts?.platform ?? process.platform;
  if (plat === "win32") return null;
  const resolvedShell = (shellPath ?? existingEnv?.SHELL ?? resolveDefaultUnixShell()).trim();
  const base = posix.basename(resolvedShell).replace(/^-+/, "").toLowerCase();
  if (base !== "zsh") return null;

  const home = opts?.homeDir ?? existingEnv?.HOME ?? process.env.HOME ?? homedir();
  if (!home) return null;
  const wrapperDir = opts?.wrapperDir ?? join(home, ".config", "herdr-pocket", "shell", "zsh");
  const prepared = prepareZshTtyctlZdotdir(wrapperDir);
  if (!prepared) return null;

  const origZdotdir =
    existingEnv && "ZDOTDIR" in existingEnv
      ? existingEnv.ZDOTDIR
      : opts && "inheritedZdotdir" in opts
        ? opts.inheritedZdotdir
        : process.env.ZDOTDIR;

  const out: Record<string, string> = { ZDOTDIR: prepared };
  if (origZdotdir && origZdotdir !== prepared) {
    out._HERDR_ORIG_ZDOTDIR = origZdotdir;
  }
  return out;
}

/**
 * Ctrl+C-prefixed, leading-space shell command used ONLY on explicit user-initiated "Reset Terminal"
 * actions for confirmed bare interactive shells (never on automatic paths). The leading `\x03`
 * cleanly aborts any unsent single-line or multi-line (`dquote>`) draft without executing it.
 */
export function buildManualShellTtyReseedCommand(shellProgram: string): string | null {
  const stem = launcherName(shellProgram).replace(/^-+/, "").toLowerCase();
  if (stem === "zsh") {
    return "\x03 command stty opost onlcr isig icrnl 2>/dev/null; ttyctl -f 2>/dev/null || true\r";
  }
  if (stem === "bash" || stem === "sh" || stem === "dash" || stem === "ksh" || stem === "ash") {
    return "\x03 command stty opost onlcr isig icrnl 2>/dev/null || true\r";
  }
  return null;
}
