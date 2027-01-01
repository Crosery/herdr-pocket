export interface ProcessInfo {
  ppid: number;
  name: string;
  pgid?: number;
  tty?: string;
  etimeSeconds?: number;
  commPath?: string;
  /** Allowlisted internal helper subcommand (e.g. `app-server`, `sandbox`), never raw args/secrets. */
  helperToken?: string;
  /** Observed on the app-server command itself, not inferred from path or parent. */
  managedDaemon?: true;
}

export type ExecPsFn = (file: string, args: readonly string[], opts: { timeout: number; maxBuffer: number; windowsHide?: boolean }) => Promise<{ stdout: string }>;

// Cap the second, caller-only probe independently of the host-wide process scan.
export const PS_PID_CHAIN_TIMEOUT_MS = 2_000;
export const PS_PID_CHAIN_MAX_HOPS = 16;
const HELPER_ARGS = /^(?:"(?:[^"\r\n]*[\\/])?codex(?:\.exe)?"|(?:[^\s"]*[\\/])?codex(?:\.exe)?)\s+(app-server|sandbox|exec-server|mcp|--codex-run-as-[\w-]+)(?=\s|$)/i;

/** POSIX ps can flatten an unquoted argv0. Only the exact OS path can disambiguate spaces. */
function helperArgs(line: string, commPath?: string) {
  if (commPath?.startsWith("/") && /\s/.test(commPath)) {
    const argv0 = line.startsWith('"') ? '"' + commPath + '"' : commPath;
    if (!commPath.endsWith("/codex") || !line.startsWith(argv0 + " ")) return;
    line = "codex" + line.slice(argv0.length);
  }
  const match = HELPER_ARGS.exec(line);
  if (match) return { token: match[1]!.toLowerCase(), tail: line.slice(match[0].length) };
}

/** Never search the rest of a prompt for embedded command lines. */
export function extractInternalHelperToken(argsLine: string): string | undefined {
  return helperArgs(argsLine)?.token;
}

export async function annotateCodexHelpersInChain(
  map: Map<number, ProcessInfo>, targetPid: number, execFn: ExecPsFn, platform: NodeJS.Platform,
): Promise<void> {
  const codexPids = new Set<number>();
  const seen = new Set<number>();
  for (let pid = targetPid; pid > 1 && !seen.has(pid) && seen.size < PS_PID_CHAIN_MAX_HOPS;) {
    seen.add(pid);
    const row = map.get(pid);
    if (!row) break;
    if (/^codex(?:\.exe)?$/i.test(row.name)) codexPids.add(pid);
    pid = row.ppid;
  }
  if (!codexPids.size) return;
  const windows = platform === "win32";
  const ids = [...codexPids];
  // Only numeric PIDs from the OS table are used in the CIM filter, not the caller's hint.
  const args = windows ? ["-NoProfile", "-NonInteractive", "-Command",
    `Get-CimInstance Win32_Process -Filter "${ids.map(id => "ProcessId=" + id).join(" OR ")}" | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }`]
    : ["-ww", "-o", "pid=,args=", "-p", ids.join(",")];
  try {
    const { stdout } = await execFn(windows ? "powershell.exe" : "ps", args,
      { timeout: PS_PID_CHAIN_TIMEOUT_MS, maxBuffer: 256 * 1024, windowsHide: windows });
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (!m || !codexPids.has(Number(m[1]))) continue;
      const row = map.get(Number(m[1]))!;
      const helper = helperArgs(m[2]!, row.commPath);
      if (!helper) continue;
      row.helperToken = helper.token;
      if (helper.token !== "app-server") continue;
      for (const arg of helper.tail.trim().split(/\s+/)) {
        if (arg === "--" || /["']/.test(arg)) break;
        if (arg === "--managed-daemon") {
          row.managedDaemon = true;
          break;
        }
      }
    }
  } catch { /* Without live argv, do not promote a path to a shared daemon. */ }
}
