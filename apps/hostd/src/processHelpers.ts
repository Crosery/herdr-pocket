import type { ExecPsFn, ProcessInfo } from "./ports.ts";

// Cap the second, caller-only probe independently of the host-wide process scan.
export const PS_PID_CHAIN_TIMEOUT_MS = 2_000;
export const PS_PID_CHAIN_MAX_HOPS = 16;
const HELPER_ARGS = /^(?:"(?:[^"\r\n]*[\\/])?codex(?:\.exe)?"|(?:[^\s"]*[\\/])?codex(?:\.exe)?)\s+(app-server|sandbox|exec-server|mcp|--codex-run-as-[\w-]+)(?=\s|$)/i;

/** Never search the rest of a prompt for embedded command lines. */
export function extractInternalHelperToken(argsLine: string): string | undefined {
  return HELPER_ARGS.exec(argsLine)?.[1]?.toLowerCase();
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
      const token = extractInternalHelperToken(m[2]!);
      if (!token) continue;
      row.helperToken = token;
      if (token === "app-server" && m[2]!.split(/\s+--(?:\s|$)/, 1)[0]!.split(/\s+/).includes("--managed-daemon")) {
        row.managedDaemon = true;
      }
    }
  } catch { /* Without live argv, do not promote a path to a shared daemon. */ }
}
