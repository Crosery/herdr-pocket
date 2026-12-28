import { isAbsolute, normalize } from "node:path";
import { canonicalUnifloHarnessId, SHELL_HARNESSES, type Agent, type RpcParams } from "@herdr-pocket/protocol";
import { launcherName, ptyLauncher } from "./agentPty.ts";
import { launcherArgv, normalizeLaunchEffortForCli, resumeArgv } from "./create.ts";
import { HcAdapter, type HcTerminal } from "./hc.ts";
import { isSafeLaunchModelId } from "./launchModelId.ts";
import { extractSessionIdFromArgv, sessionIdFromKey } from "./sessionRestore.ts";
import type { UnifloAdapter, UnifloSession } from "./uniflo.ts";

export interface ResumeModelPlan {
  harness: string;
  id: string;
  sessionKey: string;
  cwd: string;
  argv: string[];
  modelId: string;
  thinkingLevel?: string;
}

export type SelectionRequest = Pick<RpcParams<"agent.setModel">, "modelId" | "thinkingLevel">;
type Descriptor = Awaited<ReturnType<UnifloAdapter["resume"]>>;
type Identity = Pick<UnifloSession, "key" | "pid" | "harness" | "cwd" | "parent" | "status">;

const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const FILE_SESSION = /^gemini:session-.+-([a-f0-9]{8})$/i;
const SAFE_OPTION = /^[\w][\w.-]*$/;
const RESUME_HARNESSES = new Set(["codex", "claude", "omp", "opencode", "gemini", "antigravity", "pi"]);
const CHANGED = "无法确认原会话归属，请刷新后重试";

function directory(value: string | undefined | null) {
  if (!value || !isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) return;
  const path = normalize(value);
  return process.platform === "win32" ? path.toLowerCase() : path;
}

export function sameWorkingDirectory(plan: Pick<ResumeModelPlan, "cwd">, current?: string | null) {
  const cwd = directory(plan.cwd);
  return !!cwd && cwd === directory(current);
}

function resumeIdentity(harness: string, sessionKey: string, desc: Descriptor, installed: string[]) {
  if (!desc.supported || !Array.isArray(desc.argv)) throw new Error("原会话尚未存档或不支持原地续接");
  // The descriptor is evidence only. Never execute a command or flags supplied by an index.
  const [program, ...args] = resumeArgv(desc.argv, installed);
  if (!program || canonicalUnifloHarnessId(program) !== harness) throw new Error(CHANGED);
  const id = extractSessionIdFromArgv([program, ...args]);
  const file = harness === "gemini" && FILE_SESSION.exec(sessionKey);
  const expected = sessionIdFromKey(sessionKey);
  if (!id || !expected || (file ? !UUID.test(id) || !id.startsWith(file[1]!) : id !== expected)) throw new Error(CHANGED);
  // Never resume by a prefix, recency, title, user-controlled path or a sibling index.
  if (harness === "opencode" ? !/^ses_[a-z0-9_-]+$/i.test(id) : !UUID.test(id)) throw new Error(CHANGED);
  return id;
}

function resumeArgs(harness: string, id: string): string[] {
  switch (harness) {
    case "codex": return ["resume", id];
    case "antigravity": return ["--conversation=" + id];
    case "opencode":
    case "pi": return ["--session", id];
    case "omp": return ["--resume=" + id];
    default: return ["--resume", id];
  }
}

function retainedFlags(harness: string, argv: readonly string[]) {
  // Preserve selectors and restrictions but never replay prompts, credentials,
  // ad-hoc commands, remote sessions or blanket approval overrides.
  const flags: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") break;
    if (!arg.startsWith("-")) continue;
    const [name, inline] = arg.split(/=(.*)/s);
    const value = () => inline ?? argv[++i];
    if (["--resume", "--session", "--session-id", "--conversation", "--model", "-m", "--effort", "--thinking"].includes(name!) ||
        (name === "-r" && harness !== "codex") || (harness === "opencode" && name === "-s")) {
      const v = value();
      if (!v || v.startsWith("-")) throw new Error(CHANGED);
      continue;
    }
    if (harness === "antigravity" && (arg === "-c" || arg === "--continue")) continue;
    if (harness === "codex" && ["--no-daemon", "--no-alt-screen"].includes(arg)) {
      flags.push(arg); continue;
    }
    if (harness === "codex" && (name === "-c" || name === "--config")) {
      const v = value() ?? "";
      if (/^(?:model_reasoning_effort|model)=[\w./:-]+$/.test(v)) continue;
      if (/^(?:model_provider|sandbox_mode|approval_policy|tui\.resume_cwd)=[\w.-]+$/.test(v)) {
        flags.push("-c", v); continue;
      }
    }
    if ((harness === "codex" && ["-p", "--profile", "-s", "--sandbox", "-a", "--ask-for-approval"].includes(name!)) ||
        (harness === "omp" && name === "--profile") || (harness === "claude" && name === "--permission-mode")) {
      const v = value();
      if (v && SAFE_OPTION.test(v) && v !== "bypassPermissions") { flags.push(name!, v); continue; }
    }
    throw new Error("原命令包含不能安全重放的启动选项，请在原终端切换");
  }
  return flags;
}

/** A shell running a one-shot command does not return to an editor.
 * Accept plain interactive owners, the retained launcher and the companion's
 * POSIX wrapper that ends in an explicit interactive-shell exec. */
function retainsPrompt(term: HcTerminal) {
  if (ptyLauncher(term)) return true;
  const [bin, ...args] = term.argv ?? [];
  const shell = launcherName(bin ?? "").replace(/^-+/, "").toLowerCase();
  if (!SHELL_HARNESSES.has(shell)) return false;
  if (args.every(arg => /^-(?:[il]+|-login|-interactive)$/.test(arg))) return true;
  return shell === "sh" && args.length === 2 && args[0] === "-c" &&
    /(?:^|[\n;])\s*exec (?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh|fish) -(?:il?|li)\s*$/.test(args[1]!);
}

/** Preflight all selectors, home, owner and executable before requesting an
 * exit. A title/cwd match or an unbound key alone never authorizes a restart. */
export function planResumeSwitch(
  agent: Agent, term: HcTerminal, request: SelectionRequest,
  meta: Identity | null, desc: Descriptor, installed: string[], liveHint?: string,
): ResumeModelPlan {
  const harness = canonicalUnifloHarnessId(agent.harness);
  const key = agent.sessionKey;
  const fg = term.foreground;
  if (!harness || !RESUME_HARNESSES.has(harness) || !key ||
      canonicalUnifloHarnessId(key.split(":")[0]) !== harness || agent.source !== "hc") {
    throw new Error("此会话没有可安全原地续接的模型切换方式，请在原终端切换");
  }
  if (!meta || meta.key !== key || meta.parent || canonicalUnifloHarnessId(meta.harness) !== harness ||
      meta.status !== "idle" || !fg?.pid || fg.pid !== agent.programPid || !fg.argv?.length ||
      canonicalUnifloHarnessId(HcAdapter.harness(term)) !== harness ||
      term.address !== agent.localId || term.state !== "live" || !term.pid || term.pid === fg.pid ||
      !term.created_ms || (term.turn != null && agent.turn != null && term.turn !== agent.turn)) throw new Error(CHANGED);
  // Direct exec terminals disappear with the foreground. Only proceed when
  // the owner survives as a shell (ordinary shell or the retained PTY layout).
  if (!retainsPrompt(term)) throw new Error("此终端不保留会话外壳，已取消切换");
  const id = resumeIdentity(harness, key, desc, installed);
  const oldId = extractSessionIdFromArgv(fg.argv);
  if ((oldId && oldId !== id) || (meta.pid && meta.pid !== fg.pid) ||
      (liveHint && liveHint !== key && liveHint !== harness + ":" + id) ||
      (!oldId && !liveHint && meta.pid !== fg.pid)) throw new Error(CHANGED);
  const cwd = agent.cwd;
  if (!cwd || !sameWorkingDirectory({ cwd }, fg.cwd ?? term.cwd) ||
      !sameWorkingDirectory({ cwd }, meta.cwd) || (desc.cwd && !sameWorkingDirectory({ cwd }, desc.cwd))) throw new Error(CHANGED);

  const modelId = request.modelId ?? agent.model;
  if (!modelId || !isSafeLaunchModelId(harness, modelId) || (harness === "opencode" && !modelId.includes("/"))) {
    throw new Error("无法核实目标模型标识，请刷新模型目录");
  }
  const effort = request.thinkingLevel;
  const persistent = harness === "omp" && effort === "persistent";
  if (effort && !persistent && (!normalizeLaunchEffortForCli(harness, effort) ||
      (effort === "persistent" && !/(?:^|\/)gpt-/i.test(modelId)))) {
    throw new Error("当前程序无法原地续接此思考档位");
  }
  const [exe, ...options] = launcherArgv(harness, { model: modelId, effort: persistent ? undefined : effort });
  if (!exe) throw new Error("此电脑未安装所需程序");
  if (persistent) options.push("--thinking", "persistent");
  const args = [...resumeArgs(harness, id), ...retainedFlags(harness, fg.argv), ...options];
  return { harness, id, sessionKey: key, cwd, modelId, thinkingLevel: effort, argv: [exe, ...args] };
}

/** Re-fetch the original archive after the old process has exited and flushed. */
export function checkResumeArchive(plan: ResumeModelPlan, desc: Descriptor, installed: string[]) {
  if (resumeIdentity(plan.harness, plan.sessionKey, desc, installed) !== plan.id ||
      (desc.cwd && !sameWorkingDirectory(plan, desc.cwd))) throw new Error(CHANGED);
}
