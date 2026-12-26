import { randomUUID } from "node:crypto";

// Local locators, never bearer credentials. The PTY owner PID is expanded
// at launch; the opaque generation is the only interpolated value.
export const HRP_INSTANCE_ENV = "HERDR_POCKET_INSTANCE";
export const HRP_OWNER_ENV = "HERDR_POCKET_PTY_PID";
const valid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const posixPrefix = HRP_OWNER_ENV + "=$$ " + HRP_INSTANCE_ENV + "=";
const windowsPrefix = "$env:" + HRP_OWNER_ENV + "=$PID; $env:" + HRP_INSTANCE_ENV + "='";
const windowsStart = "'; try { ";
const windowsSuffix = " } finally { Remove-Item Env:" + HRP_INSTANCE_ENV + ",Env:" + HRP_OWNER_ENV + " -ErrorAction SilentlyContinue }";
const cmdPrefix = "set " + HRP_OWNER_ENV + "=&set " + HRP_INSTANCE_ENV + "=";
const cmdStart = "&";
const cmdSuffix = "&set " + HRP_INSTANCE_ENV + "=&set " + HRP_OWNER_ENV + "=";

export function isLaunchGeneration(value: string): boolean {
  return valid.test(value);
}

export function newLaunchGeneration(): string {
  return randomUUID();
}

/** Put both variables on the child only, never on the PTY owner's next shell. */
export function withLaunchGeneration(command: string, generation: string, windows = false): string {
  if (!isLaunchGeneration(generation)) throw new Error("Invalid launch instance");
  if (windows) return windowsPrefix + generation + windowsStart + command + windowsSuffix;
  return posixPrefix + generation + " " + command;
}

/** Only the matching generated wrapper can name the retained terminal. */
export function unwrapLaunchGeneration(command: string, windows = false): { command: string; generation?: string } {
  const prefix = windows ? windowsPrefix : posixPrefix;
  const separator = windows ? windowsStart : " ";
  if (!command.startsWith(prefix) || (windows && !command.endsWith(windowsSuffix))) return { command };
  const end = command.indexOf(separator, prefix.length);
  const generation = command.slice(prefix.length, end);
  if (end < 0 || !isLaunchGeneration(generation)) return { command };
  return { command: command.slice(end + separator.length, windows ? -windowsSuffix.length : undefined), generation };
}

/** Scope the launch generation inside cmd /D /V:OFF /K without nested shells, call, or trailing spaces before &. */
export function withCmdLaunchGeneration(command: string, generation: string): string {
  if (!isLaunchGeneration(generation)) throw new Error("Invalid launch instance");
  if (!command || command !== command.trim()) throw new Error("Invalid cmd launch command");
  return cmdPrefix + generation + cmdStart + command + cmdSuffix;
}

/** Strictly unpack a cmd /K generation wrapper only when its re-encoded form matches verbatim. */
export function unwrapCmdLaunchGeneration(command: string): { command: string; generation?: string } {
  if (!command.startsWith(cmdPrefix) || !command.endsWith(cmdSuffix)) return { command };
  const end = command.indexOf(cmdStart, cmdPrefix.length);
  const generation = command.slice(cmdPrefix.length, end);
  if (end < 0 || !isLaunchGeneration(generation)) return { command };
  const inner = command.slice(end + cmdStart.length, -cmdSuffix.length);
  if (!inner || inner !== inner.trim()) return { command };
  if (withCmdLaunchGeneration(inner, generation) !== command) return { command };
  return { command: inner, generation };
}

/** Scope a validated resume command (which may start with cd) to the new child. */
export function inPlaceLaunch(command: string, generation: string, shell: string, owner?: number, windows = process.platform === "win32"): string {
  if (!isLaunchGeneration(generation)) throw new Error("Invalid launch instance");
  if (windows && shell === "cmd") {
    const pid = owner && Number.isSafeInteger(owner) ? String(owner) : "";
    return 'set "' + HRP_OWNER_ENV + '=' + pid + '" && set "' + HRP_INSTANCE_ENV + '=' + generation + '" && ' +
      command + ' & set "' + HRP_INSTANCE_ENV + '=" & set "' + HRP_OWNER_ENV + '="';
  }
  if (windows || shell === "pwsh" || shell === "powershell") return withLaunchGeneration(command, generation, true);
  if (shell === "fish") return "begin; set -lx " + HRP_OWNER_ENV + " $fish_pid; set -lx " + HRP_INSTANCE_ENV + " " + generation + "; " + command + "; end";
  return "(export " + posixPrefix + generation + "; " + command + ")";
}
