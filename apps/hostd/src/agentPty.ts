import { userInfo } from "node:os";
import { posix, win32 } from "node:path";
import { canonicalUnifloHarnessId, SHELL_HARNESSES } from "@herdr-pocket/protocol";
import { programName } from "./platform.ts";
import type { HcTerminal } from "./hc.ts";

// Keep this argv layout in sync with desktop's agent_pty.rs. The CLI has the
// foreground process group. Only after it exits does the PTY owner become $0.
const RUN_AND_RETURN = 'command "$@"; exec "$0" -i';
const INTERACTIVE_RUN_AND_RETURN = `trap ':' INT; ${RUN_AND_RETURN}`;
export const LAUNCHER_LABEL = "pocket.launcher";

function loginShell(): string {
  if (process.env.SHELL) return process.env.SHELL;
  if (process.platform === "win32") return process.env.ComSpec || "cmd.exe";
  try { return userInfo().shell || "/bin/sh"; } catch { return "/bin/sh"; }
}

/** Only for validated launcher/resume argv. An empty argv already means a shell. */
export function agentPtyArgv(argv: string[], platform = process.platform, shell = loginShell()): string[] {
  if (!argv.length) return [];
  if (platform !== "win32") {
    const owner = posix.isAbsolute(shell) && SHELL_HARNESSES.has(posix.basename(shell)) ? shell : "/bin/sh";
    return ["/bin/sh", "-ic", RUN_AND_RETURN, owner, ...argv];
  }
  // cmd /K has its own quoting and expansion rules. Restrict it to simple
  // words. Use PowerShell literals for paths with spaces and apostrophes.
  const owner = programName(win32.basename(shell)).toLowerCase();
  if (owner === "cmd" && argv.every(arg => /^[\w.:/\\@=+-]+$/.test(arg))) {
    return [shell, "/D", "/V:OFF", "/K", ...argv];
  }
  // A .cmd/.bat shim will parse its argument list a second time. Do not
  // forward control operators or environment expansions through such a shim.
  const batch = !/\.(exe|com)$/i.test(argv[0]!);
  if (argv.some(a => /[\0\r\n\u2018-\u201f]/.test(a) || (batch && /["%&|<>^!]/.test(a)))) {
    throw new Error("Windows 启动参数包含命令脚本不支持的字符");
  }
  const ps = owner === "pwsh" || owner === "powershell" ? shell : "powershell.exe";
  const words = argv.map(a => `'${a.replaceAll("'", "''")}'`);
  return [ps, "-NoLogo", "-NoExit", "-Command", `& ${words.join(" ")}`];
}

/** Interactive dash abandons the rest of -c when its foreground job dies by
 * SIGINT. Catch (never ignore) INT in the owner so the child still receives
 * the default signal disposition and the owner continues to exec the shell. */
export function interactiveAgentPtyArgv(argv: string[], platform = process.platform, shell = loginShell()): string[] {
  const launch = agentPtyArgv(argv, platform, shell);
  if (platform !== "win32" && launch.length) launch[2] = INTERACTIVE_RUN_AND_RETURN;
  return launch;
}

export function launcherName(command: string): string {
  return programName(win32.basename(command));
}

/** The desktop app can run an outer Portal shim and does not accept hc labels. */
export function ptyLauncher(t: HcTerminal): string | undefined {
  const label = t.labels?.[LAUNCHER_LABEL];
  if (label) return canonicalUnifloHarnessId(label) ?? label;
  const argv = t.argv;
  if (!argv?.length) return;
  const i = posix.basename(argv[0]!) === "herdr-pocket-exec" ? 1 : 0;
  const command = argv[i + 2];
  if (argv[i] === "/bin/sh" && argv[i + 1] === "-ic" &&
    (command === RUN_AND_RETURN || command === INTERACTIVE_RUN_AND_RETURN) && argv[i + 4]) {
    const program = launcherName(argv[i + 4]!);
    return canonicalUnifloHarnessId(program) ?? program;
  }
}

/** The owner, not an agent's child shell, is back in the foreground. An old
 * hook may still say working until the next status notification. */
export function returnedShell(t: HcTerminal): string | undefined {
  const fg = t.foreground;
  if (!fg?.argv?.[0] || !t.pid || fg.pid !== t.pid || !ptyLauncher(t)) return;
  const name = launcherName(fg.argv[0]).toLowerCase();
  if (!SHELL_HARNESSES.has(name) || fg.argv[1] === "-ic") return;
  return name;
}
