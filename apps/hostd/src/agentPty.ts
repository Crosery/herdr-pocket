import { userInfo } from "node:os";
import { posix, win32 } from "node:path";
import { canonicalUnifloHarnessId, inferHarnessFromArgv, isKnownAgentHarness, SHELL_HARNESSES } from "@herdr-pocket/protocol";
import { programName } from "./platform.ts";
import { unwrapCmdLaunchGeneration, unwrapLaunchGeneration, withCmdLaunchGeneration, withLaunchGeneration } from "./hrpLaunch.ts";
import type { HcTerminal } from "./hcContract.ts";

// Keep this argv layout in sync with desktop's agent_pty.rs. The CLI has the
// foreground process group. Only after it exits does the PTY owner become $0.
const RUN_AND_RETURN = 'command "$@"; exec "$0" -i';
const TRAP_INTERRUPT = "trap ':' INT; ";
export const LAUNCHER_LABEL = "pocket.launcher";
/** Interpreters an agent program runs inside; their name says nothing about the agent. */
export const RUNTIMES = new Set(["node", "bun", "deno", "python", "python3", "py", "cmd", "npx"]);
const WINDOWS_OWNERS = new Set(["cmd", "powershell", "pwsh"]);

function loginShell(): string {
  if (process.env.SHELL) return process.env.SHELL;
  if (process.platform === "win32") return process.env.ComSpec || "cmd.exe";
  try { return userInfo().shell || "/bin/sh"; } catch { return "/bin/sh"; }
}

const CMD_SAFE_WORD_RE = /^[\w.:/\\@=+-]+$/;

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
  if (owner === "cmd" && argv.every(arg => CMD_SAFE_WORD_RE.test(arg))) {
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
export function interactiveAgentPtyArgv(argv: string[], platform = process.platform, shell = loginShell(), generation?: string): string[] {
  const launch = agentPtyArgv(argv, platform, shell);
  if (!launch.length) return launch;
  if (platform !== "win32") {
    launch[2] = TRAP_INTERRUPT + (generation ? withLaunchGeneration(RUN_AND_RETURN, generation) : RUN_AND_RETURN);
  } else if (generation) {
    if (launch[3] === "-Command") {
      launch[4] = withLaunchGeneration(launch[4]!, generation, true);
    } else if (launch[1] === "/D" && launch[2] === "/V:OFF" && launch[3] === "/K") {
      const safeWords = launch.slice(4);
      if (safeWords.length > 0 && safeWords.every(w => CMD_SAFE_WORD_RE.test(w))) {
        return [launch[0]!, "/D", "/V:OFF", "/K", withCmdLaunchGeneration(safeWords.join(" "), generation)];
      }
    }
  }
  return launch;
}

function launchParts(argv: string[]) {
  const i = launcherName(argv[0]!) === "herdr-pocket-exec" ? 1 : 0;
  const owner = launcherName(argv[i] ?? "").toLowerCase();
  if (owner === "cmd" && argv[i + 1] === "/D" && argv[i + 2] === "/V:OFF" && argv[i + 3] === "/K") {
    const raw = argv[i + 4] ?? "";
    if (argv.length === i + 5) {
      const unpacked = unwrapCmdLaunchGeneration(raw);
      if (unpacked.generation) {
        const words = unpacked.command.split(" ");
        if (words.length > 0 && words.every(w => CMD_SAFE_WORD_RE.test(w)) &&
            withCmdLaunchGeneration(words.join(" "), unpacked.generation) === raw) {
          return { i, windows: false, cmd: true, command: words[0]!, generation: unpacked.generation };
        }
        return { i, windows: false, cmd: true, command: "" };
      }
    }
    return { i, windows: false, cmd: true, command: CMD_SAFE_WORD_RE.test(raw) ? raw : "" };
  }
  const script = argv[i + 2] ?? "";
  const windows = argv[i + 3] === "-Command";
  const command = windows ? argv[i + 4] ?? "" : script.startsWith(TRAP_INTERRUPT) ? script.slice(TRAP_INTERRUPT.length) : script;
  return { i, windows, cmd: false, ...unwrapLaunchGeneration(command, windows) };
}

/** A daemon reattaching to a retained PTY can recover its original launch locator. */
export function ptyLaunchGeneration(t: HcTerminal): string | undefined {
  return t.argv?.length && launcherFromArgv(t.argv) ? launchParts(t.argv).generation : undefined;
}

export function launcherName(command: string): string {
  return programName(win32.basename(command));
}

/** The desktop app can run an outer Portal shim and does not accept hc labels. */
export function ptyLauncher(t: HcTerminal): string | undefined {
  const label = t.labels?.[LAUNCHER_LABEL];
  if (label) return canonicalUnifloHarnessId(label) ?? label;
  return launcherFromArgv(t.argv);
}

function launcherFromArgv(argv: string[] | undefined): string | undefined {
  if (!argv?.length) return;
  const { i, command, windows, cmd } = launchParts(argv);
  if (argv[i] === "/bin/sh" && argv[i + 1] === "-ic" && !windows && !cmd && command === RUN_AND_RETURN && argv[i + 4]) {
    const program = launcherName(argv[i + 4]!);
    return canonicalUnifloHarnessId(program) ?? program;
  }
  // HerdrApp.open cannot attach labels. Recognize only our generated launch
  // forms, never an ordinary interactive PowerShell prompt hook.
  const invocation = windows || cmd ? command : argv[i + 4];
  if (!invocation) return;
  const owner = launcherName(argv[i] ?? "").toLowerCase();
  let program: string | undefined;
  if (owner === "cmd" && cmd) {
    program = invocation;
  } else if ((owner === "pwsh" || owner === "powershell") && argv[i + 1] === "-NoLogo" &&
      argv[i + 2] === "-NoExit" && windows) {
    program = /^& '((?:''|[^'])+)'(?: |$)/.exec(invocation)?.[1]?.replaceAll("''", "'");
  }
  if (program && isKnownAgentHarness(launcherName(program))) return canonicalUnifloHarnessId(launcherName(program));
}

/** Evidence may grow from an address-only CLI receipt. An observed owner,
 * creation stamp or launcher must never disappear or change during delivery. */
export function matchesPty(t: HcTerminal, previous?: HcTerminal, requested?: string): boolean {
  if (previous && (previous.address !== t.address ||
      (previous.pid != null && t.pid !== previous.pid) ||
      (previous.created_ms != null && t.created_ms !== previous.created_ms))) return false;
  const expected = previous && ptyLauncher(previous);
  const actual = ptyLauncher(t);
  if (expected && expected !== actual) return false;
  if (requested) {
    const requestedId = canonicalUnifloHarnessId(requested);
    if (actual && requestedId !== actual) return false;
    const foreground = hasChild(t) && inferHarnessFromArgv(t.foreground?.argv);
    if (foreground && foreground !== requestedId) return false;
  }
  const command = launcherFromArgv(t.argv);
  return !command || command === actual;
}

// cmd /K and PowerShell -NoExit retain the same owner PID and argv on both
// sides of the child. Keep evidence on the snapshot, never in a global map
// keyed by a reusable address or in a label that survives a terminal restart.
const sawChild = Symbol("foreground child observed");
type ObservedTerminal = HcTerminal & { [sawChild]?: true };

function hasChild(t: HcTerminal): boolean {
  const fg = t.foreground;
  if (!t.pid || !fg?.pid || fg.pid === t.pid || !fg.argv?.[0]) return false;
  const program = launcherName(fg.argv[0]).toLowerCase();
  if (SHELL_HARNESSES.has(program)) return false;
  // A Windows profile can run helpers before invoking the actual launcher.
  if (!WINDOWS_OWNERS.has(launcherName(t.argv?.[0] ?? "").toLowerCase())) return true;
  return RUNTIMES.has(program) || isKnownAgentHarness(program) || canonicalUnifloHarnessId(program) === ptyLauncher(t);
}

/** Carry history across hc snapshots, including temporary missing foregrounds. */
export function observePty(t: ObservedTerminal, previous?: ObservedTerminal): ObservedTerminal {
  if (!t.pid || t.state === "finished" || !ptyLauncher(t)) return t;
  const inherited = previous?.[sawChild] && previous.address === t.address &&
    previous.pid === t.pid && previous.created_ms === t.created_ms && ptyLauncher(previous) === ptyLauncher(t);
  if (t[sawChild] || !(inherited || hasChild(t))) return t;
  return { ...t, [sawChild]: true };
}

/** An owner, an intermediate .cmd shim or an unknown foreground cannot accept a task. */
export function waitingForAgent(t: HcTerminal): boolean {
  return !!ptyLauncher(t) && !hasChild(t) && !returnedShell(t);
}

/** The owner, not an agent's child shell, is back in the foreground. An old
 * hook may still say working until the next status notification. */
export function returnedShell(t: ObservedTerminal): string | undefined {
  const fg = t.foreground;
  if (!fg?.argv?.[0] || !t.pid || fg.pid !== t.pid || !ptyLauncher(t)) return;
  const name = launcherName(fg.argv[0]).toLowerCase();
  if (!SHELL_HARNESSES.has(name) || fg.argv[1] === "-ic") return;
  if (WINDOWS_OWNERS.has(name) && fg.argv[1] !== "-i" && !t[sawChild]) return;
  return name;
}
