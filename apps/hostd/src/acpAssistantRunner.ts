import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { ACP_PROBE_TIMEOUT_MS, type AcpProbeStatus, type AcpPromptImageBlock } from "@herdr-pocket/protocol";
import { stateDir } from "@herdr-pocket/update";
import { BUILTIN_CLI_ACP_BRIDGE_JS, type BuiltinAcpBridgeKind } from "./acpBuiltinBridges.ts";
import { buildOmpChildEnv, killProcessTree, resolveWindowsCmdJsTarget } from "./btw.ts";
import { commonBins } from "./create.ts";
import { ensureCodexProjectTrust } from "./codexTrust.ts";
import { onPath, windowsBins } from "./platform.ts";

// ACP v1 over local stdio. Only the host registers launchers, never a prompt or a viewer.
export type AcpHarnessId =
  | "omp"
  | "claude"
  | "codex"
  | "opencode"
  | "gemini"
  | "cursor"
  | "prime"
  | "kimi"
  | "mimocode"
  | "pi"
  | "dsh"
  | "qwen"
  | "goose"
  | "antigravity"
  | (string & {});
export interface AcpCommandSpec {
  command: string;
  args?: readonly string[];
}
export interface AcpHarnessConfig {
  id: AcpHarnessId;
  label?: string;
  command: string;
  args?: readonly string[];
  alternates?: readonly AcpCommandSpec[];
  builtinBridge?: {
    kind: BuiltinAcpBridgeKind;
    cliCandidates: readonly string[];
  };
}
export interface AcpModelOption { id: string; label?: string; isDefault?: boolean }
export interface AcpHarnessInfo {
  id: AcpHarnessId;
  label: string;
  available: boolean;
  command: string;
  args: string[];
  supportsModelSelect: boolean;
  supportsSessionResume: boolean;
  version?: string;
  models?: AcpModelOption[];
  authRequired?: boolean;
  probeStatus?: AcpProbeStatus;
  probeError?: AcpFailureReason;
}

export const ACP_HARNESSES: readonly AcpHarnessConfig[] = [
  {
    id: "claude",
    label: "Claude Code",
    command: "claude-agent-acp",
    alternates: [{ command: "claude-code-acp" }],
    builtinBridge: { kind: "claude-cli", cliCandidates: ["claude"] },
  },
  {
    id: "codex",
    label: "Codex",
    command: "codex-acp",
    builtinBridge: { kind: "codex-cli", cliCandidates: ["codex"] },
  },
  { id: "omp", label: "OMP", command: "omp", args: ["acp"] },
  {
    id: "opencode",
    label: "OpenCode",
    command: "opencode",
    args: ["--print-logs", "acp"],
    alternates: [{ command: "opencode", args: ["acp"] }],
  },
  { id: "gemini", label: "Gemini CLI", command: "gemini", args: ["--acp"] },
  {
    id: "cursor",
    label: "Cursor",
    command: "cursor-agent",
    args: ["acp"],
    alternates: [{ command: "agent", args: ["acp"] }, { command: "cursor-agent-acp" }],
  },
  {
    id: "prime",
    label: "Prime",
    command: "prime-agent",
    args: ["--mode", "acp"],
    alternates: [{ command: "prime", args: ["--mode", "acp"] }],
  },
  { id: "kimi", label: "Kimi CLI", command: "kimi", args: ["acp"] },
  { id: "mimocode", label: "MiMo Code", command: "mimo", args: ["acp"] },
  {
    id: "pi",
    label: "Pi",
    command: "pi-acp",
    builtinBridge: { kind: "pi-cli", cliCandidates: ["pi"] },
  },
  { id: "dsh", label: "DSH", command: "dsh", args: ["--profile", "acp"], alternates: [{ command: "dsh", args: ["acp"] }] },
  { id: "qwen", label: "Qwen Code", command: "qwen", args: ["--acp"] },
  { id: "goose", label: "Goose", command: "goose", args: ["acp"] },
  { id: "antigravity", label: "Antigravity", command: "agy", args: ["acp"], alternates: [{ command: "antigravity-acp" }] },
];

const PROTOCOL_VERSION = 1;
const METHOD_NOT_FOUND = -32601;
const TURN_META = "herdr-pocket/turn";
const MAX_TIMER_MS = 2 ** 31 - 1;
// Match the relay's turn/first-token deadlines and quota cooldown. Separate limits keep a
// silent adapter, an unbounded NDJSON frame or a burst of chats from exhausting the host.
export const ACP_DEFAULT_LIMITS = {
  rpcTimeoutMs: 10_000, probeTimeoutMs: ACP_PROBE_TIMEOUT_MS, firstTokenTimeoutMs: 15_000, timeoutMs: 120_000, shutdownGraceMs: 250,
  idleMs: 5 * 60_000, cooldownMs: 5 * 60_000, catalogTtlMs: 5 * 60_000, failedProbeTtlMs: 60_000, transientProbeTtlMs: 0,
  maxSessions: 4, maxProbeConcurrency: 6, maxProbeQueue: 64, maxQueue: 128, maxCandidates: 16, maxCacheEntries: 512,
  maxFrameBytes: 4 * 1024 * 1024, maxOutputBytes: 8 * 1024 * 1024, maxSteps: 256, maxModels: 2048,
};
type Limits = typeof ACP_DEFAULT_LIMITS;

/** Dedicated isolated working directory for assistant ACP runs instead of raw homedir(). */
export function resolveAssistantHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.HERDR_POCKET_ASSISTANT_HOME?.trim();
  if (override && isAbsolute(override)) return override;
  return join(stateDir(env), "assistant-home");
}

export function loadAcpSavedSessions(filePath: string): AcpSavedSession[] {
  try {
    if (!existsSync(filePath)) return [];
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!Array.isArray(parsed)) return [];
    const out: AcpSavedSession[] = [];
    for (const raw of parsed) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const item = raw as Record<string, unknown>;
      const sessionKey = string(item.sessionKey);
      const cwd = string(item.cwd);
      const harness = string(item.harness);
      const sessionId = string(item.sessionId);
      if (!sessionKey || !cwd || !isAbsolute(cwd) || !harness || !sessionId) continue;
      out.push({ sessionKey, cwd, harness, sessionId });
    }
    return out;
  } catch {
    return [];
  }
}

export function persistAcpSavedSessions(filePath: string, sessions: readonly AcpSavedSession[]): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(sessions, null, 2), { encoding: "utf8", mode: 0o600 });
  renameSync(tmpPath, filePath);
}

export interface AcpPermissionOption {
  optionId: string;
  kind?: string;
  name?: string;
}
export type AcpPermissionDecision =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };
export interface AcpPermissionRequestEvent {
  tool: AcpToolStep;
  options: readonly AcpPermissionOption[];
  sessionId: string;
  signal: AbortSignal;
}

export interface AcpFallbackCandidate { harness?: AcpHarnessId; model?: string; effort?: string }
export interface AcpSavedSession { sessionKey: string; cwd: string; harness: AcpHarnessId; sessionId: string }
export interface AcpRunnerDeps {
  /** An explicit registry replaces the built-ins. customHarnesses extends or overrides it. */
  harnesses?: readonly AcpHarnessConfig[];
  customHarnesses?: readonly AcpHarnessConfig[];
  spawn?: (command: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  limits?: Partial<Limits>;
  sessions?: readonly AcpSavedSession[];
  onSessionsChange?: (sessions: AcpSavedSession[]) => void;
}
export interface AcpToolStep { toolCallId: string; title?: string; kind?: string; status?: string }
export interface AcpStatus {
  type: "attempt" | "cooldown" | "fallback" | "ready" | "update" | "permission_required" | "done";
  harness: AcpHarnessId;
  model?: string;
  update?: string;
  reason?: AcpFailureReason;
  tool?: AcpToolStep;
}
export interface AcpSessionRequest {
  sessionKey: string;
  sessionId?: string;
  harness: AcpHarnessId;
  cwd?: string;
  system?: string;
  model?: string;
  effort?: string;
  mode?: string;
  configOptions?: Readonly<Record<string, string | boolean>>;
  signal?: AbortSignal;
}
export interface AcpPromptRequest extends AcpSessionRequest {
  prompt: string;
  images?: readonly AcpPromptImageBlock[];
  fallbacks?: readonly AcpFallbackCandidate[];
  fallbackToRelayModel?: boolean;
  permissionMode?: "auto" | "ask";
  onPermissionRequest?: (req: AcpPermissionRequestEvent) => Promise<AcpPermissionDecision>;
  timeoutMs?: number;
  firstTokenTimeoutMs?: number;
  onDelta?: (text: string) => void;
  onReasoning?: (text: string) => void;
  onToolStep?: (step: AcpToolStep) => void;
  onStatus?: (event: AcpStatus) => void;
}
export type AcpFailureReason =
  | "rate_limit" | "quota" | "timeout" | "first_token_timeout" | "model_unavailable" | "harness_unavailable"
  | "process_exit" | "auth_required" | "upstream_unavailable" | "protocol_error" | "permission_required"
  | "cancelled" | "closed" | "queue_full" | "invalid_request" | "resume_failed" | "output_limit" | "rpc_error";
export interface AcpAttempt extends AcpFallbackCandidate {
  harness: AcpHarnessId;
  status: "ok" | "failed" | "skipped";
  reason?: AcpFailureReason;
  cooldownUntil?: number;
}
export type AcpPromptResult = {
  text: string;
  steps: string[];
  attempted: AcpAttempt[];
  fellBack: boolean;
  fallbackReason?: AcpFailureReason;
  sessionId?: string;
  usedHarness?: AcpHarnessId;
  usedModel?: string;
} & (
  | { ok: true; sessionId: string; usedHarness: AcpHarnessId; stopReason: string }
  | { ok: false; reason: AcpFailureReason; error: string; fallbackToModelMode: boolean; permission?: AcpToolStep }
);

type Json = Record<string, unknown>;
function object(value: unknown): Json {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
}
function string(value: unknown): string | undefined { return typeof value === "string" && value.trim() ? value : undefined; }
function list(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
function timerMs(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 && value <= MAX_TIMER_MS ? value : fallback;
}
function remember<V>(map: Map<string, V>, key: string, value: V, max: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value!);
}

// Never surface raw RPC data, process errors, argv or stderr as failure text.
class Failure extends Error {
  readonly reason: AcpFailureReason;
  readonly code?: number;
  constructor(reason: AcpFailureReason, code?: number) {
    super(reason);
    this.reason = reason;
    this.code = code;
  }
}
function reasonOf(error: unknown): AcpFailureReason { return error instanceof Failure ? error.reason : "rpc_error"; }
function rpcFailure(error: Json): Failure {
  const code = typeof error.code === "number" ? error.code : undefined;
  const data = object(error.data);
  const details = [code, error.message, data.code, data.status, data.message, data.type, string(error.data)]
    .filter((v) => typeof v === "string" || typeof v === "number").join(" ");
  if (/\b429\b|rate[ _-]?limit|too many requests/i.test(details)) return new Failure("rate_limit", code);
  if (/quota|resource.exhausted|weekly limit|credit balance|配额|额度/i.test(details)) return new Failure("quota", code);
  if (/timed?[-_ ]?out|deadline.exceeded|超时/i.test(details)) return new Failure("timeout", code);
  if (/model.*(?:unavailable|not.found|not.available|unsupported|does not exist)|(?:unknown|invalid|unsupported) model/i.test(details)) return new Failure("model_unavailable", code);
  if (/\b401\b|auth(?:entication)?[ _-]required|not authenticated|log[ -]?in required/i.test(details)) return new Failure("auth_required", code);
  if (/\b50[0234]\b|overloaded|service unavailable/i.test(details)) return new Failure("upstream_unavailable", code);
  return new Failure("rpc_error", code);
}
const RETRYABLE = new Set<AcpFailureReason>([
  "rate_limit", "quota", "timeout", "first_token_timeout", "model_unavailable", "harness_unavailable",
  "process_exit", "auth_required", "upstream_unavailable",
]);

function findTrustedExecutable(bin: string, env: NodeJS.ProcessEnv, includeDefaultSystemBins: boolean): string | undefined {
  if (isAbsolute(bin)) {
    try {
      const stat = statSync(bin);
      return stat.isFile() && (process.platform === "win32" || (stat.mode & 0o111) !== 0) ? bin : undefined;
    } catch {
      return undefined;
    }
  }
  if (!bin || /[\\/\0]/.test(bin)) return undefined;
  const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter(isAbsolute);
  const extraHomeBins = includeDefaultSystemBins
    ? commonBins(env.HOME).filter(isAbsolute)
    : env.HOME && isAbsolute(env.HOME)
      ? [`${env.HOME}/.bun/bin`, `${env.HOME}/.local/bin`, `${env.HOME}/.pi/agent/bin`, `${env.HOME}/.kimi-code/bin`, `${env.HOME}/.mimocode/bin`]
      : [];
  if (process.platform === "win32") {
    return onPath(bin, { ...env, PATH: [...dirs, ...extraHomeBins].join(delimiter) }, true, includeDefaultSystemBins ? windowsBins(env) : []);
  }
  return [...new Set([...dirs, ...extraHomeBins])]
    .map((dir) => join(dir, bin))
    .find((file) => {
      try {
        const stat = statSync(file);
        return stat.isFile() && (stat.mode & 0o111) !== 0;
      } catch {
        return false;
      }
    });
}

function resolveHarnessExecutable(
  config: AcpHarnessConfig,
  deps: AcpRunnerDeps,
  env: NodeJS.ProcessEnv,
): { bin: string; args: string[]; displayCommand: string; displayArgs: string[] } | null {
  if (deps.spawn) {
    return {
      bin: config.command,
      args: [...(config.args ?? [])],
      displayCommand: config.command,
      displayArgs: [...(config.args ?? [])],
    };
  }
  const includeSystemBins = deps.env === undefined;
  const candidates: AcpCommandSpec[] = [
    { command: config.command, args: config.args },
    ...(config.alternates ?? []),
  ];
  for (const spec of candidates) {
    const found = findTrustedExecutable(spec.command, env, includeSystemBins);
    if (!found) continue;
    let bin = found;
    const args = [...(spec.args ?? [])];
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
      const js = resolveWindowsCmdJsTarget(bin);
      if (!js) continue;
      args.unshift(js);
      bin = process.execPath;
    }
    return { bin, args, displayCommand: spec.command, displayArgs: [...(spec.args ?? [])] };
  }
  if (config.builtinBridge) {
    for (const cliName of config.builtinBridge.cliCandidates) {
      const cliBin = findTrustedExecutable(cliName, env, includeSystemBins);
      if (!cliBin) continue;
      return {
        bin: process.execPath,
        args: ["-e", BUILTIN_CLI_ACP_BRIDGE_JS, "--", config.builtinBridge.kind, cliBin],
        displayCommand: cliName,
        displayArgs: ["(builtin-acp)"],
      };
    }
  }
  return null;
}

function buildOmpLaunchArgs(baseArgs: readonly string[], probe: boolean, system?: string): { args: string[]; injectedSystem?: string } {
  if (probe) return { args: [...baseArgs] };
  const args = [...baseArgs];
  const acpIdx = args.lastIndexOf("acp");
  const insertAt = acpIdx >= 0 ? acpIdx : args.length;
  const extra: string[] = [];
  if (!args.includes("--no-rules")) extra.push("--no-rules");
  if (!args.includes("--no-context-files")) extra.push("--no-context-files");
  let injectedSystem: string | undefined;
  if (typeof system === "string" && system.trim() && !args.includes("--system-prompt")) {
    extra.push("--system-prompt", system);
    injectedSystem = system;
  }
  if (extra.length > 0) {
    args.splice(insertAt, 0, ...extra);
  }
  return { args, injectedSystem };
}

const ACP_EFFORT_RANKS: Readonly<Record<string, number>> = {
  off: 0,
  none: 0,
  minimal: 1,
  min: 1,
  rush: 1,
  fast: 1,
  low: 2,
  auto: 3,
  default: 3,
  normal: 3,
  medium: 3,
  med: 3,
  high: 4,
  smart: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
  persistent: 8,
};

export function resolveAcpEffortConfigValue(
  option: Record<string, unknown> | undefined,
  requested?: string,
): string | undefined {
  const advertised: string[] = [];
  const addChoice = (raw: unknown) => {
    if (typeof raw === "string" && raw.trim()) {
      advertised.push(raw.trim());
      return;
    }
    const item = object(raw);
    const v = string(item.value) ?? string(item.id);
    if (v && !advertised.includes(v)) advertised.push(v);
  };
  for (const entry of list(option?.options)) {
    const group = object(entry).options;
    if (Array.isArray(group)) group.forEach(addChoice);
    else addChoice(entry);
  }

  const req = (requested ?? "").trim();
  const reqLow = req.toLowerCase();
  if (!req || reqLow === "default") {
    const autoExact = advertised.find((v) => v.toLowerCase() === "auto");
    return autoExact;
  }
  if (advertised.length === 0) return req;

  const exact = advertised.find((v) => v.toLowerCase() === reqLow);
  if (exact) return exact;

  const targetRank = Object.hasOwn(ACP_EFFORT_RANKS, reqLow) ? ACP_EFFORT_RANKS[reqLow]! : 3;
  const positivePool =
    targetRank >= 1
      ? advertised.filter((v) => !["off", "none", "auto"].includes(v.toLowerCase()))
      : [];
  const candidates = positivePool.length > 0 ? positivePool : advertised;

  let best = candidates[0]!;
  let bestDist = Infinity;
  let bestRank = -1;
  for (const cand of candidates) {
    const cLow = cand.toLowerCase();
    const r = Object.hasOwn(ACP_EFFORT_RANKS, cLow) ? ACP_EFFORT_RANKS[cLow]! : 3;
    const dist = Math.abs(r - targetRank);
    if (dist < bestDist || (dist === bestDist && r > bestRank)) {
      bestDist = dist;
      bestRank = r;
      best = cand;
    }
  }
  return best;
}

async function launch(
  config: AcpHarnessConfig,
  cwd: string,
  deps: AcpRunnerDeps,
  limits: Limits,
  signal: AbortSignal,
  probe = false,
  system?: string,
): Promise<{ wire: AcpWire; injectedSystem?: string }> {
  const env = buildOmpChildEnv(deps.env ?? process.env);
  if (!deps.spawn) {
    // Ensure shebang scripts (`#!/usr/bin/env node` / `bun`) succeed under stripped launchd/systemd PATH.
    const existingDirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter(isAbsolute);
    const includeSystemBins = deps.env === undefined;
    const extraDirs = includeSystemBins
      ? [dirname(process.execPath), ...commonBins(env.HOME).filter(isAbsolute)]
      : [dirname(process.execPath)];
    env.PATH = [...new Set([...existingDirs, ...extraDirs.filter(isAbsolute)])].join(delimiter);
  }
  if (config.id === "gemini" && env.GEMINI_API_KEY && !env.GOOGLE_CLOUD_PROJECT) {
    env.GOOGLE_CLOUD_PROJECT = "";
  }
  const resolved = resolveHarnessExecutable(config, deps, env);
  if (!resolved) throw new Failure("harness_unavailable");
  // Catalog probes do not authorize a project. Only prepare a real, selected session.
  if (signal.aborted) throw new Failure("cancelled");
  if (!probe && config.id === "codex") {
    const home = env.CODEX_HOME || (env.HOME && join(env.HOME, ".codex"));
    await ensureCodexProjectTrust(cwd, { codexHome: home });
    if (signal.aborted) throw new Failure("cancelled");
  }
  const ompPrep =
    config.id === "omp" && !resolved.displayArgs.includes("(builtin-acp)")
      ? buildOmpLaunchArgs(resolved.args, probe, system)
      : { args: resolved.args, injectedSystem: undefined };
  try {
    const child = (deps.spawn ?? spawn)(resolved.bin, ompPrep.args, { cwd, env, shell: false, stdio: "pipe", windowsHide: true, detached: process.platform !== "win32" });
    return { wire: new AcpWire(child, limits), injectedSystem: ompPrep.injectedSystem };
  } catch { throw new Failure("harness_unavailable"); }
}

interface Pending {
  id: number;
  method: string;
  finish: (error?: Failure, value?: Json) => void;
}

/** One outstanding client call per lane. Server requests and notifications remain full duplex. */
class AcpWire {
  readonly child: ChildProcessWithoutNullStreams;
  readonly limits: Limits;
  readonly closed: Promise<void>;
  onEvent?: (method: string, params: Json, id?: string | number) => void;
  pending?: Pending;
  dead = false;
  private sequence = 0;
  private lastReplyWasPrompt = false;
  private readonly decoder = new TextDecoder("utf8", { fatal: true });
  private fragments: Buffer[] = [];
  private bytes = 0;
  private killTimer?: NodeJS.Timeout;

  constructor(child: ChildProcessWithoutNullStreams, limits: Limits) {
    this.child = child;
    this.limits = limits;
    const failed = () => this.stop(new Failure("process_exit"));
    this.closed = new Promise((done) => child.once("close", () => {
      failed();
      clearTimeout(this.killTimer);
      done();
    }));
    child.once("error", () => this.stop(new Failure("harness_unavailable")));
    child.once("exit", () => {
      failed();
      // A grandchild can still hold the stdio pipes after the group leader has exited.
      if (process.platform !== "win32") this.killGroup();
    });
    child.stdin.on("error", failed);
    child.stderr.on("error", failed).resume();
    child.stdout.on("error", failed).on("end", failed).on("data", (chunk: Buffer) => {
      try { this.read(chunk); } catch { this.stop(new Failure("protocol_error")); }
    });
  }

  private killGroup() {
    const { pid } = this.child;
    if (!pid || pid <= 1 || pid === process.pid) return;
    if (process.platform === "win32") return killProcessTree(pid, this.child);
    try { process.kill(-pid, "SIGKILL"); } catch {
      if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGKILL");
    }
  }

  private stop(error: Failure) {
    if (this.dead) return;
    this.dead = true;
    this.pending?.finish(error);
    this.fragments = [];
    this.onEvent = undefined;
    this.child.stdin.end();
    this.killTimer = setTimeout(() => {
      if (this.child.exitCode === null && this.child.signalCode === null) this.killGroup();
      // An unrelated process can inherit either pipe. Do not wait for its EOF after exit.
      this.child.stdin.destroy();
      this.child.stdout.destroy();
      this.child.stderr.destroy();
    }, this.limits.shutdownGraceMs);
  }

  close() {
    this.stop(new Failure("closed"));
    return this.closed;
  }

  private read(chunk: Buffer) {
    let start = 0;
    while (!this.dead && start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      this.bytes += part.length;
      if (this.bytes > this.limits.maxFrameBytes) return this.stop(new Failure("output_limit"));
      if (end < 0) {
        this.fragments.push(part);
        return;
      }
      const frame = this.fragments.length ? Buffer.concat([...this.fragments, part], this.bytes) : part;
      this.bytes = 0;
      this.fragments = [];
      start = end + 1;
      const line = this.decoder.decode(frame);
      if (!line.trim()) continue;
      const msg = object(JSON.parse(line));
      if (msg.jsonrpc !== "2.0") throw new Failure("protocol_error");
      const id = typeof msg.id === "number" || typeof msg.id === "string" ? msg.id : undefined;
      if (typeof msg.method === "string") {
        this.onEvent?.(msg.method, object(msg.params), id);
      } else if (this.pending && id === this.pending.id) {
        this.lastReplyWasPrompt = this.pending.method === "session/prompt";
        if (msg.error !== undefined) this.pending.finish(rpcFailure(object(msg.error)));
        else if ((this.pending.method === "session/load" || this.pending.method === "session/resume") &&
                 (!msg.result || typeof msg.result !== "object" || Array.isArray(msg.result))) {
          this.pending.finish(new Failure("resume_failed"));
        } else if (msg.result !== undefined) this.pending.finish(undefined, object(msg.result));
        else throw new Failure("protocol_error");
      }
    }
  }

  send(packet: Json) {
    if (this.dead) return;
    const data = JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n";
    if (Buffer.byteLength(data) + this.child.stdin.writableLength > this.limits.maxFrameBytes) {
      return this.stop(new Failure("output_limit"));
    }
    this.child.stdin.write(data);
  }

  interrupt(reason: AcpFailureReason, sessionId?: string) {
    if (sessionId && this.pending?.method === "session/prompt") this.send({ method: "session/cancel", params: { sessionId } });
    this.pending?.finish(new Failure(reason));
  }

  async fence(sessionId: string, signal: AbortSignal) {
    // A configuration round trip already drains the previous prompt's stdout. Otherwise
    // wait for an ordered reply before accepting untagged updates, even across split frames.
    if (!this.lastReplyWasPrompt) return;
    try {
      await this.call("_herdr/turn_fence", { sessionId }, signal);
    } catch (error) {
      // A JSON-RPC method-not-found reply is an equally good stream boundary.
      if (!(error instanceof Failure && error.code === METHOD_NOT_FOUND)) throw error;
    }
  }

  call(method: string, params: Json, signal: AbortSignal, timeoutMs = this.limits.rpcTimeoutMs): Promise<Json> {
    if (signal.aborted) return Promise.reject(new Failure("cancelled"));
    if (this.dead || this.pending) return Promise.reject(new Failure("process_exit"));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const abort = () => this.interrupt("cancelled", string(params.sessionId));
      const timer = setTimeout(() => this.interrupt("timeout", string(params.sessionId)), timeoutMs);
      this.pending = { id, method, finish: (error, value) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        this.pending = undefined;
        if (error) reject(error);
        else resolve(value ?? {});
      } };
      signal.addEventListener("abort", abort, { once: true });
      this.send({ id, method, params });
    });
  }
}

function modelList(models: Json, config: Json | undefined, limit: number): AcpModelOption[] {
  const current = string(config?.currentValue) ?? string(models.currentModelId);
  const result = new Map<string, AcpModelOption>();
  function add(raw: unknown) {
    const item = object(raw);
    const id = string(item.modelId) ?? string(item.value) ?? string(item.id) ?? string(raw);
    if (!id || result.has(id) || result.size >= limit) return;
    result.set(id, { id, label: string(item.name) ?? string(item.label) ?? id, isDefault: current === id });
  }
  for (const entry of list(config?.options)) {
    const group = object(entry).options;
    if (Array.isArray(group)) group.forEach(add);
    else add(entry);
  }
  for (const entry of list(models.availableModels)) add(entry);
  if (current && !result.has(current)) {
    if (result.size === limit) result.delete(result.keys().next().value!);
    add(current);
  }
  return [...result.values()];
}

function toolStep(tool: Json): AcpToolStep {
  return { toolCallId: string(tool.toolCallId) ?? "", kind: string(tool.kind), title: string(tool.title), status: string(tool.status) };
}

function withinProject(path: unknown, cwd: string): boolean {
  if (typeof path !== "string" || !path.trim() || path.includes("\0")) return false;
  try {
    // Resolve symlinks before `..`, including in the workspace itself. Unknown paths require consent.
    const target = realpathSync.native(isAbsolute(path) ? path : `${cwd}${sep}${path}`);
    const rel = relative(realpathSync.native(cwd), target);
    return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  } catch { return false; }
}

function safeTool(tool: Json, cwd: string): boolean {
  if (tool.kind !== "read" && tool.kind !== "search" && tool.kind !== "think") return false;
  if (!string(tool.toolCallId)) return false;
  if (tool.locations !== undefined && (!Array.isArray(tool.locations) ||
      !tool.locations.every((location) => withinProject(object(location).path, cwd)))) return false;
  const input = tool.rawInput;
  if (input === undefined || input === null) return true;
  if (typeof input !== "object" || Array.isArray(input)) return false;
  return Object.entries(object(input)).every(([key, value]) => {
    if (["file_path", "filePath", "path"].includes(key)) return withinProject(value, cwd);
    return ["query", "pattern", "offset", "limit", "line"].includes(key) && (typeof value === "string" || typeof value === "number");
  });
}

interface Turn {
  id: string;
  request: AcpPromptRequest;
  signal: AbortSignal;
  notify: (event: Pick<AcpStatus, "type" | "tool" | "update">) => void;
  text: string;
  bytes: number;
  steps: string[];
  unsafeToRetry: boolean;
  permission?: AcpToolStep;
  firstToken?: NodeJS.Timeout;
}

class AcpSession {
  readonly wire: AcpWire;
  readonly harness: AcpHarnessId;
  readonly cwd: string;
  sessionId?: string;
  capabilities: Json = {};
  version?: string;
  model?: string;
  private defaultModel?: string;
  private system?: string;
  private readonly cliInjectedSystem?: string;
  private closing?: Promise<void>;
  private config: Json[] = [];
  private models: Json = {};
  private modes = false;
  private configRevision = 0;
  private earlyConfig?: { id: string; options: Json[] };
  private turn?: Turn;

  constructor(config: AcpHarnessConfig, cwd: string, wire: AcpWire, cliInjectedSystem?: string) {
    this.wire = wire;
    this.harness = config.id;
    this.cwd = cwd;
    this.cliInjectedSystem = cliInjectedSystem;
    this.wire.onEvent = (method, params, id) => this.event(method, params, id);
  }

  get canLoad() { return this.capabilities.loadSession === true; }
  get canResume() { return this.supports("resume"); }
  get closed() { return !!this.closing || this.wire.dead; }
  needsSystemChange(system?: string) {
    const canInject =
      this.supports("systemPrompt") ||
      this.cliInjectedSystem !== undefined ||
      (this.harness === "omp" && Boolean(system?.trim()));
    return canInject && this.system !== system;
  }
  get catalog() { return modelList(this.models, this.option("model"), this.wire.limits.maxModels); }
  get canSelect() { return !!this.option("model") || !!this.models.availableModels || this.capabilities.modelSelection === true; }
  get supportsImages() { return object(this.capabilities.promptCapabilities).image === true; }
  supports(name: string) {
    const value = object(this.capabilities.sessionCapabilities)[name];
    return value === true || (value !== null && typeof value === "object" && !Array.isArray(value));
  }

  private option(...names: string[]) {
    return this.config.find((opt) => names.includes(String(opt.category)) || names.includes(String(opt.id)));
  }
  private apply(data: Json, revision: number) {
    const models = data.models ?? object(data._meta).modelState;
    if (models) this.models = Array.isArray(models) ? { availableModels: models } : object(models);
    if (data.modes) this.modes = true;
    // A config_option_update received during a write supersedes the response to that write.
    if (revision === this.configRevision && Array.isArray(data.configOptions)) this.config = data.configOptions.map(object);
  }

  async initialize(signal: AbortSignal, timeoutMs?: number) {
    const init = await this.wire.call("initialize", {
      protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: "herdr-pocket", version: "1" },
    }, signal, timeoutMs);
    if (init.protocolVersion !== PROTOCOL_VERSION) throw new Failure("protocol_error");
    this.capabilities = object(init.agentCapabilities);
    this.version = string(object(init.agentInfo).version);
    this.apply(init, this.configRevision);
  }

  async open(signal: AbortSignal, sessionId?: string, system?: string) {
    const useWireSystem = this.supports("systemPrompt");
    this.system = useWireSystem ? system : this.cliInjectedSystem;
    const systemPrompt = useWireSystem && this.system ? { mode: "append", content: [{ type: "text", text: this.system }] } : undefined;
    const params = { cwd: this.cwd, mcpServers: [], sessionId, systemPrompt };
    const revision = this.configRevision;
    let data: Json;
    if (sessionId !== undefined) {
      if (!string(sessionId) || (!this.canLoad && !this.canResume)) throw new Failure("resume_failed");
      try {
        if (this.canLoad) {
          data = await this.wire.call("session/load", params, signal).catch((error: unknown) => {
            if (error instanceof Failure && error.code === METHOD_NOT_FOUND && this.canResume) return this.wire.call("session/resume", params, signal);
            throw error;
          });
        } else data = await this.wire.call("session/resume", params, signal);
      } catch (error) {
        if (reasonOf(error) === "rpc_error") throw new Failure("resume_failed");
        throw error;
      }
      if (data.sessionId !== undefined && data.sessionId !== sessionId) throw new Failure("resume_failed");
      this.sessionId = sessionId;
    } else {
      data = await this.wire.call("session/new", params, signal);
      this.sessionId = string(data.sessionId);
      if (!this.sessionId) throw new Failure("protocol_error");
    }
    this.apply(data, revision);
    if (this.earlyConfig?.id === this.sessionId) this.config = this.earlyConfig.options;
    this.earlyConfig = undefined;
    this.model = string(this.option("model")?.currentValue) ?? string(this.models.currentModelId);
    this.defaultModel = this.model;
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      if (this.sessionId && this.supports("close") && !this.wire.dead && !this.wire.pending) {
        await this.wire.call("session/close", { sessionId: this.sessionId }, new AbortController().signal,
          this.wire.limits.shutdownGraceMs).catch(() => {});
      }
      await this.wire.close();
    })();
    return this.closing;
  }

  async configure(request: AcpSessionRequest, signal: AbortSignal) {
    const sessionId = this.sessionId!;
    const set = async (configId: string, value: string | boolean) => {
      const revision = this.configRevision;
      const result = await this.wire.call("session/set_config_option", {
        sessionId, configId, value, ...(typeof value === "boolean" ? { type: "boolean" } : {}),
      }, signal);
      this.apply(result, revision);
      if (revision !== this.configRevision || Array.isArray(result.configOptions)) {
        return string(this.option("model")?.currentValue);
      }
    };
    const model = request.model === "" ? this.defaultModel : string(request.model);
    if (model && this.model !== model) {
      const id = string(this.option("model")?.id);
      const legacy = () => this.wire.call("session/set_model", { sessionId, modelId: model }, signal);
      let selected: string | undefined;
      try {
        if (id) selected = await set(id, model);
        else await legacy();
      } catch (err) {
        if (!(err instanceof Failure) || err.code !== METHOD_NOT_FOUND) throw err;
        if (id) await legacy();
        else selected = await set("model", model);
      }
      this.model = selected ?? model;
    }
    if (request.effort) {
      const effortOpt = this.option("thought_level", "reasoning_effort", "effort", "thinking");
      const resolvedEffort = resolveAcpEffortConfigValue(effortOpt, request.effort);
      if (resolvedEffort) {
        await set(string(effortOpt?.id) ?? "reasoning_effort", resolvedEffort);
      }
    }
    if (request.mode) {
      const mode = string(this.option("mode")?.id);
      if (mode || !this.modes) await set(mode ?? "mode", request.mode);
      else await this.wire.call("session/set_mode", { sessionId, modeId: request.mode }, signal);
    }
    for (const [id, value] of Object.entries(request.configOptions ?? {})) await set(id, value);
  }

  private event(method: string, params: Json, id?: number | string) {
    const matches = this.sessionId !== undefined && this.sessionId === params.sessionId;
    const tag = object(params._meta)[TURN_META];
    const current = tag === undefined || tag === this.turn?.id;
    const turn = matches && current && this.wire.pending?.method === "session/prompt" ? this.turn : undefined;
    if (id !== undefined) {
      if (method !== "session/request_permission") {
        this.wire.send({ id, error: { code: METHOD_NOT_FOUND, message: "Unsupported client method" } });
        return;
      }
      const tool = object(params.toolCall);
      const rawOptions = list(params.options).map(object);
      const allowOnce = rawOptions.find((v) => v.kind === "allow_once");
      const autoOptionId = turn?.request.permissionMode === "auto" && safeTool(tool, this.cwd) ? string(allowOnce?.optionId) : undefined;
      if (autoOptionId) {
        this.wire.send({ id, result: { outcome: { outcome: "selected", optionId: autoOptionId } } });
        return;
      }
      const step = toolStep(tool);
      const handler = turn?.request.onPermissionRequest;
      if (turn && handler && this.sessionId) {
        const permOptions: AcpPermissionOption[] = rawOptions.flatMap((v) => {
          const optId = string(v.optionId);
          if (!optId) return [];
          return [{ optionId: optId, kind: string(v.kind), name: string(v.name) }];
        });
        const validIds = new Set(permOptions.map((o) => o.optionId));
        turn.permission = step;
        turn.notify({ type: "permission_required", tool: step });
        clearTimeout(turn.firstToken);
        const turnSignal = turn.signal;
        const onAbort = () => {
          if (!this.wire.dead) this.wire.send({ id, result: { outcome: { outcome: "cancelled" } } });
        };
        turnSignal.addEventListener("abort", onAbort, { once: true });
        void Promise.resolve()
          .then(() => handler({ tool: step, options: permOptions, sessionId: this.sessionId!, signal: turnSignal }))
          .then(
            (decision) => {
              if (turnSignal.aborted || this.wire.dead || this.turn !== turn) return;
              if (decision.outcome === "selected" && validIds.has(decision.optionId)) {
                turn.permission = undefined;
                this.wire.send({ id, result: { outcome: { outcome: "selected", optionId: decision.optionId } } });
                return;
              }
              this.wire.send({ id, result: { outcome: { outcome: "cancelled" } } });
              this.wire.interrupt("permission_required", this.sessionId);
            },
            () => {
              if (turnSignal.aborted || this.wire.dead || this.turn !== turn) return;
              this.wire.send({ id, result: { outcome: { outcome: "cancelled" } } });
              this.wire.interrupt("permission_required", this.sessionId);
            },
          )
          .finally(() => {
            turnSignal.removeEventListener("abort", onAbort);
          });
        return;
      }
      this.wire.send({ id, result: { outcome: { outcome: "cancelled" } } });
      if (turn) {
        turn.permission = step;
        turn.notify({ type: "permission_required", tool: step });
        this.wire.interrupt("permission_required", this.sessionId);
      }
      return;
    }
    if (method !== "session/update" || !current) return;
    const update = object(params.update);
    const kind = string(update.sessionUpdate);
    if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
      const options = update.configOptions.map(object);
      if (matches) {
        this.configRevision++;
        this.config = options;
        this.model = string(this.option("model")?.currentValue) ?? this.model;
      } else if (!this.sessionId && typeof params.sessionId === "string") {
        this.earlyConfig = { id: params.sessionId, options };
      }
    }
    // History replay during load, foreign sessions and post-response updates are not new output.
    if (!turn || !kind) return;
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const content = object(update.content);
      if (content.type !== "text" || typeof content.text !== "string" || !content.text) return;
      clearTimeout(turn.firstToken);
      turn.bytes += Buffer.byteLength(content.text);
      if (turn.bytes > this.wire.limits.maxOutputBytes) return this.wire.interrupt("output_limit", this.sessionId);
      if (kind === "agent_thought_chunk") turn.request.onReasoning?.(content.text);
      else {
        turn.unsafeToRetry = true;
        turn.text += content.text;
        turn.request.onDelta?.(content.text);
      }
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      clearTimeout(turn.firstToken);
      if (!safeTool(update, this.cwd)) turn.unsafeToRetry = true;
      const step = toolStep(update);
      if (step.title && turn.steps.length < this.wire.limits.maxSteps) {
        turn.bytes += Buffer.byteLength(step.title);
        if (turn.bytes > this.wire.limits.maxOutputBytes) return this.wire.interrupt("output_limit", this.sessionId);
        turn.steps.push(step.title);
      }
      turn.request.onToolStep?.(step);
    } else turn.notify({ type: "update", update: kind });
  }

  async prompt(turn: Turn, signal: AbortSignal) {
    const { request } = turn;
    await this.wire.fence(this.sessionId!, signal);
    turn.signal = signal;
    this.turn = turn;
    const { limits } = this.wire;
    const prompt: Json[] = request.system && !this.system ? [{ type: "text", text: request.system }] : [];
    const validImages = (request.images ?? []).filter(
      (img) => img && typeof img.mimeType === "string" && /^image\/[a-z0-9.+-]+$/i.test(img.mimeType.trim()) && typeof img.data === "string" && img.data.trim().length > 0,
    );
    if (validImages.length > 0 && this.supportsImages) {
      for (const img of validImages) {
        prompt.push({ type: "image", mimeType: img.mimeType.trim().toLowerCase(), data: img.data.trim() });
      }
    }
    const imageNote = validImages.length > 0 && !this.supportsImages
      ? `\n[当前本地智能体未声明原生图片输入能力，已忽略 ${validImages.length} 张附件截图]`
      : "";
    prompt.push({ type: "text", text: `${request.prompt}${imageNote}` });
    turn.firstToken = setTimeout(() => this.wire.interrupt("first_token_timeout", this.sessionId),
      timerMs(request.firstTokenTimeoutMs, limits.firstTokenTimeoutMs));
    try {
      const response = await this.wire.call("session/prompt", { sessionId: this.sessionId, prompt, _meta: { [TURN_META]: turn.id } }, signal,
        timerMs(request.timeoutMs, limits.timeoutMs));
      const reason = string(response.stopReason);
      if (!reason) throw new Failure("protocol_error");
      if (reason === "cancelled") throw new Failure("cancelled");
      return reason;
    } finally {
      clearTimeout(turn.firstToken);
      this.turn = undefined;
    }
  }
}

interface Slot {
  session?: AcpSession;
  controller?: AbortController;
  key?: string;
  timer?: NodeJS.Timeout;
  lastUsedSeq: number;
}
interface Job {
  key: string;
  sessionKey?: string;
  launch: (slot: Slot, evicted?: Slot) => void;
  cancel: () => void;
}
interface ProbeJob {
  launch: () => void;
  cancel: () => void;
}
interface ProbeOptions { cwd?: string; refresh?: boolean }
interface Candidate extends AcpFallbackCandidate { harness: AcpHarnessId }
function savedKey({ cwd, sessionKey, harness }: Omit<AcpSavedSession, "sessionId">) {
  return JSON.stringify([cwd, sessionKey, harness]);
}
function candidateKey(candidate: Candidate) { return JSON.stringify([candidate.harness, candidate.model ?? ""]); }
function ordered(request: AcpPromptRequest): Candidate[] {
  const { harness, model, effort } = request;
  const result = new Map<string, Candidate>();
  for (const item of [{ harness, model, effort }, ...(request.fallbacks ?? [])]) {
    const target = item.harness ?? harness;
    const candidate = { harness: target, model: item.model ?? (item.effort && target === harness ? model : undefined), effort: item.effort };
    const key = JSON.stringify([target, candidate.model, candidate.effort]);
    if (!result.has(key)) result.set(key, candidate);
  }
  return [...result.values()];
}

/** A slot owns at most one live adapter. The logical conversation stays locked across failover. */
export class AcpAssistantRunner {
  private readonly deps: AcpRunnerDeps;
  private readonly limits: Limits;
  private readonly now: () => number;
  private readonly adapters = new Map<string, AcpHarnessConfig>();
  private readonly slots = new Map<string, Slot>();
  private readonly waiting: Job[] = [];
  private readonly running = new Set<Promise<void>>();
  private slotSeq = 0;
  private probeActive = 0;
  private readonly probeWaiting: ProbeJob[] = [];
  private readonly probeRunning = new Set<Promise<void>>();
  private readonly probeControllers = new Set<AbortController>();
  private readonly sessions = new Map<string, AcpSavedSession>();
  private readonly cooling = new Map<string, { reason: AcpFailureReason; cooldownUntil: number }>();
  private readonly probes = new Map<string, Promise<AcpHarnessInfo>>();
  private readonly catalog = new Map<string, { info: AcpHarnessInfo; expires: number }>();
  private closing?: Promise<void>;

  constructor(deps: AcpRunnerDeps = {}) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.limits = { ...ACP_DEFAULT_LIMITS, ...deps.limits };
    for (const [key, value] of Object.entries(this.limits)) {
      const min = ["maxQueue", "maxProbeQueue", "cooldownMs", "catalogTtlMs", "idleMs", "failedProbeTtlMs", "transientProbeTtlMs"].includes(key) ? 0 : 1;
      if (!Number.isSafeInteger(value) || value < min || value > MAX_TIMER_MS) throw new Failure("invalid_request");
    }
    for (const config of [...(deps.harnesses ?? ACP_HARNESSES), ...(deps.customHarnesses ?? [])]) {
      this.adapters.set(config.id, { ...config, args: [...(config.args ?? [])] });
    }
    if (deps.sessions?.length) this.restoreSessions(deps.sessions);
  }

  /** Restores previously persisted session IDs into the runner lookup map without spawning processes. */
  restoreSessions(sessions: readonly AcpSavedSession[]): number {
    let count = 0;
    for (const saved of sessions) {
      if (!string(saved.sessionId) || !string(saved.sessionKey) || !isAbsolute(saved.cwd)) throw new Failure("invalid_request");
      remember(this.sessions, savedKey(saved), { ...saved }, this.limits.maxCacheEntries);
      count += 1;
    }
    return count;
  }

  /** Persist the returned mapping in host-owned storage, never the process or its environment. */
  snapshotSessions(): AcpSavedSession[] { return [...this.sessions.values()].map((entry) => ({ ...entry })); }

  private schedule<T>(key: string, signal: AbortSignal | undefined, work: (slot: Slot, signal: AbortSignal) => Promise<T>, sessionKey?: string): Promise<T> {
    if (this.closing) return Promise.reject(new Failure("closed"));
    if (signal?.aborted) return Promise.reject(new Failure("cancelled"));
    if (this.waiting.length >= this.limits.maxQueue && !this.available(key)) return Promise.reject(new Failure("queue_full"));
    return new Promise((done, reject) => {
      const job: Job = {
        key,
        sessionKey,
        cancel: () => {
          const index = this.waiting.indexOf(job);
          if (index >= 0) this.waiting.splice(index, 1);
          signal?.removeEventListener("abort", job.cancel);
          reject(new Failure(this.closing ? "closed" : "cancelled"));
        },
        launch: (slot, evicted) => {
          signal?.removeEventListener("abort", job.cancel);
          const controller = new AbortController();
          slot.controller = controller;
          slot.key = sessionKey;
          slot.lastUsedSeq = ++this.slotSeq;
          const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
          const task = Promise.resolve().then(async () => {
            await evicted?.session?.close();
            if (combined.aborted) throw new Failure("cancelled");
            return work(slot, combined);
          }).then(done, reject).finally(() => {
            this.running.delete(task);
            delete slot.controller;
            delete slot.key;
            slot.lastUsedSeq = ++this.slotSeq;
            if (this.closing) return;
            if (!slot.session) this.slots.delete(key);
            else {
              // Keep a closing slot reserved until its process has actually been reaped.
              slot.timer = setTimeout(() => {
                const session = slot.session!;
                void session.close().then(() => {
                  if (this.slots.get(key) === slot && slot.session === session && !slot.controller) this.slots.delete(key);
                });
              }, this.limits.idleMs);
              slot.timer.unref();
            }
            this.drain();
          });
          this.running.add(task);
        },
      };
      signal?.addEventListener("abort", job.cancel, { once: true });
      this.waiting.push(job);
      this.drain();
    });
  }

  private available(key: string) {
    if (this.slots.has(key)) return !this.slots.get(key)?.controller;
    return this.slots.size < this.limits.maxSessions || [...this.slots.values()].some((slot) => !slot.controller);
  }

  private drain() {
    while (!this.closing && this.waiting.length) {
      // A hot conversation must not block unrelated work queued after it.
      const index = this.waiting.findIndex((job) => this.available(job.key));
      if (index < 0) return;
      const job = this.waiting.splice(index, 1)[0]!;
      const slot = this.slots.get(job.key) ?? { lastUsedSeq: 0 };
      let evicted: Slot | undefined;
      this.slots.delete(job.key);
      if (this.slots.size >= this.limits.maxSessions) {
        let lruKey: string | undefined;
        let lruSlot: Slot | undefined;
        for (const [candidateKey, entry] of this.slots) {
          if (entry.controller) continue;
          if (!lruSlot || entry.lastUsedSeq < lruSlot.lastUsedSeq) {
            lruKey = candidateKey;
            lruSlot = entry;
          }
        }
        if (lruKey && lruSlot) {
          this.slots.delete(lruKey);
          clearTimeout(lruSlot.timer);
          evicted = lruSlot;
        }
      }
      clearTimeout(slot.timer);
      slot.lastUsedSeq = ++this.slotSeq;
      this.slots.set(job.key, slot);
      job.launch(slot, evicted);
    }
  }

  /**
   * Dedicated bounded probe pool isolated from warm conversation slots.
   * Starts the per-probe timeout at spawn time (when a probe worker acquires a slot),
   * never while waiting in the queue.
   */
  private scheduleProbe<T>(timeoutMs: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Failure("closed"));
    if (this.probeWaiting.length >= this.limits.maxProbeQueue && this.probeActive >= this.limits.maxProbeConcurrency) {
      return Promise.reject(new Failure("queue_full"));
    }
    return new Promise((done, reject) => {
      const job: ProbeJob = {
        cancel: () => {
          const index = this.probeWaiting.indexOf(job);
          if (index >= 0) this.probeWaiting.splice(index, 1);
          reject(new Failure(this.closing ? "closed" : "cancelled"));
        },
        launch: () => {
          this.probeActive += 1;
          const controller = new AbortController();
          this.probeControllers.add(controller);
          const timer = setTimeout(() => {
            controller.abort(new Failure("timeout"));
          }, timeoutMs);
          timer.unref?.();
          const task = Promise.resolve()
            .then(async () => {
              if (controller.signal.aborted) {
                throw controller.signal.reason instanceof Failure ? controller.signal.reason : new Failure("cancelled");
              }
              return work(controller.signal);
            })
            .catch((err) => {
              if (controller.signal.aborted && controller.signal.reason instanceof Failure) {
                throw controller.signal.reason;
              }
              throw err;
            })
            .then(done, reject)
            .finally(() => {
              clearTimeout(timer);
              this.probeControllers.delete(controller);
              this.probeRunning.delete(task);
              this.probeActive -= 1;
              this.drainProbes();
            });
          this.probeRunning.add(task);
        },
      };
      this.probeWaiting.push(job);
      this.drainProbes();
    });
  }

  private drainProbes() {
    while (!this.closing && this.probeWaiting.length && this.probeActive < this.limits.maxProbeConcurrency) {
      const job = this.probeWaiting.shift()!;
      job.launch();
    }
  }

  cancel(sessionKey: string): boolean {
    let found = false;
    for (const job of [...this.waiting]) {
      if (job.sessionKey !== sessionKey) continue;
      job.cancel();
      found = true;
    }
    for (const slot of this.slots.values()) {
      if (slot.key !== sessionKey || !slot.controller) continue;
      slot.controller.abort();
      found = true;
    }
    return found;
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = Promise.resolve().then(async () => {
      for (const job of [...this.waiting]) job.cancel();
      for (const pjob of [...this.probeWaiting]) pjob.cancel();
      for (const slot of this.slots.values()) {
        clearTimeout(slot.timer);
        slot.controller?.abort();
      }
      for (const ac of this.probeControllers) ac.abort(new Failure("closed"));
      await Promise.all([...this.running, ...this.probeRunning]);
      await Promise.all([...this.slots.values()].map((slot) => slot.session?.close()));
      this.slots.clear();
      this.catalog.clear();
      this.cooling.clear();
    });
    return this.closing;
  }
  dispose() { return this.close(); }

  private async probe(config: AcpHarnessConfig, options: ProbeOptions) {
    const cwd = resolve(options.cwd ?? process.cwd());
    const key = JSON.stringify(["probe", cwd, config.id]);
    const cached = this.catalog.get(key);
    if (cached && !options.refresh && cached.expires > this.now()) return structuredClone(cached.info);
    const active = this.probes.get(key);
    if (active) return structuredClone(await active);
    const info: AcpHarnessInfo = {
      id: config.id, label: config.label ?? config.id, command: config.command, args: [...(config.args ?? [])],
      available: false, supportsModelSelect: false, supportsSessionResume: false,
    };
    if (!this.deps.spawn) {
      const preEnv = buildOmpChildEnv(this.deps.env ?? process.env);
      const resolved = resolveHarnessExecutable(config, this.deps, preEnv);
      if (!resolved) {
        info.probeStatus = "missing_binary";
        info.probeError = "harness_unavailable";
        if (!this.closing) remember(this.catalog, key, { info, expires: this.now() + this.limits.failedProbeTtlMs }, this.limits.maxCacheEntries);
        return structuredClone(info);
      }
      info.command = resolved.displayCommand;
      info.args = resolved.displayArgs;
    }
    const probeBudgetMs = Math.max(this.limits.rpcTimeoutMs, this.limits.probeTimeoutMs);
    const probe = this.scheduleProbe(probeBudgetMs, async (signal) => {
      const launched = await launch(config, cwd, this.deps, this.limits, signal, true);
      const session = new AcpSession(config, cwd, launched.wire, launched.injectedSystem);
      try {
        await session.initialize(signal, probeBudgetMs);
        info.available = true;
        info.probeStatus = "installed";
        info.version = session.version;
        info.supportsSessionResume = session.canLoad || session.canResume;
        if (!session.catalog.length) {
          // Some adapters only reveal choices in session/new, others require login first.
          await session.open(signal).catch((err) => {
            const reason = reasonOf(err);
            if (reason === "auth_required") {
              info.authRequired = true;
              info.probeStatus = "auth_required";
              info.probeError = "auth_required";
            }
          });
          if (session.sessionId && session.supports("delete")) {
            await session.wire.call("session/delete", { sessionId: session.sessionId }, signal)
              .then(() => { session.sessionId = undefined; }, () => {});
          }
        }
        info.models = session.catalog;
        info.supportsModelSelect = session.canSelect;
        return info;
      } finally { await session.close(); }
    }).catch((err) => {
      const reason = reasonOf(err);
      info.probeError = reason;
      if (reason === "auth_required") {
        info.authRequired = true;
        info.probeStatus = "auth_required";
      } else if (reason === "timeout" || reason === "first_token_timeout") {
        info.probeStatus = "timeout";
      } else if (reason === "cancelled" || reason === "closed") {
        info.probeStatus = "cancelled";
      } else if (reason === "harness_unavailable" && !this.deps.spawn) {
        info.probeStatus = "missing_binary";
      } else {
        info.probeStatus = "error";
      }
      return info;
    }).then((result) => {
      const ttl = result.available
        ? this.limits.catalogTtlMs
        : result.probeStatus === "missing_binary" || result.probeStatus === "auth_required"
          ? this.limits.failedProbeTtlMs
          : this.limits.transientProbeTtlMs;
      if (!this.closing && ttl > 0) {
        remember(this.catalog, key, { info: result, expires: this.now() + ttl }, this.limits.maxCacheEntries);
      }
      this.probes.delete(key);
      return result;
    });
    this.probes.set(key, probe);
    return structuredClone(await probe);
  }

  discoverAcpHarnesses(options: ProbeOptions = {}): Promise<AcpHarnessInfo[]> {
    return Promise.all([...this.adapters.values()].map((config) => this.probe(config, options)));
  }

  async probeHarness(harness: AcpHarnessId, options: ProbeOptions = {}): Promise<AcpHarnessInfo | null> {
    const config = this.adapters.get(harness);
    if (!config) return null;
    return this.probe(config, options);
  }

  async listModels(harness: AcpHarnessId, options: ProbeOptions = {}): Promise<AcpModelOption[]> {
    const probed = await this.probeHarness(harness, options);
    return probed?.models ?? [];
  }

  private async attach(slot: Slot, request: AcpSessionRequest, signal: AbortSignal) {
    const { harness, sessionKey } = request;
    const cwd = resolve(request.cwd ?? process.cwd());
    const config = this.adapters.get(harness);
    if (!config) throw new Failure("harness_unavailable");
    const key = savedKey({ cwd, sessionKey, harness });
    const sessionId = request.sessionId ?? this.sessions.get(key)?.sessionId;
    let session = slot.session;
    if (session && (session.closed || session.needsSystemChange(request.system) || session.harness !== harness ||
        (sessionId && sessionId !== session.sessionId))) {
      await session.close();
      delete slot.session;
      session = undefined;
    }
    if (signal.aborted) throw new Failure("cancelled");
    if (!session) {
      const launched = await launch(config, cwd, this.deps, this.limits, signal, false, request.system);
      session = new AcpSession(config, cwd, launched.wire, launched.injectedSystem);
      slot.session = session;
      await session.initialize(signal);
      await session.open(signal, sessionId, request.system);
      if (session.canLoad || session.canResume) {
        remember(this.sessions, key, { cwd, harness, sessionKey, sessionId: session.sessionId! }, this.limits.maxCacheEntries);
        this.deps.onSessionsChange?.(this.snapshotSessions());
      }
    }
    await session.configure(request, signal);
    return session;
  }

  /** Attach on click without generating a turn. The next prompt with the same key reuses the peer. */
  resumeSession(request: AcpSessionRequest & { sessionId: string }): Promise<AcpSavedSession> {
    if (!string(request.sessionId) || !string(request.sessionKey)) return Promise.reject(new Failure("invalid_request"));
    const cwd = resolve(request.cwd ?? process.cwd());
    return this.schedule(JSON.stringify([cwd, request.sessionKey]), request.signal, async (slot, signal) => {
      try {
        const session = await this.attach(slot, request, signal);
        return { cwd, harness: session.harness, sessionKey: request.sessionKey, sessionId: session.sessionId! };
      } catch (error) {
        await slot.session?.close();
        delete slot.session;
        throw error;
      }
    }, request.sessionKey);
  }

  async runPromptWithFallback(request: AcpPromptRequest): Promise<AcpPromptResult> {
    const attempted: AcpAttempt[] = [];
    let fallbackReason: AcpFailureReason | undefined;
    const failure = (reason: AcpFailureReason, exhausted = false, turn?: Turn): AcpPromptResult => ({
      ok: false, reason, error: reason, text: turn?.text ?? "", steps: turn?.steps ?? [], permission: turn?.permission,
      attempted, fellBack: attempted.length > 1, fallbackReason,
      fallbackToModelMode: exhausted && request.fallbackToRelayModel === true,
    });
    if (!string(request.harness) || !string(request.sessionKey) || typeof request.prompt !== "string" ||
        (request.sessionId !== undefined && !string(request.sessionId)) ||
        (request.fallbacks?.length ?? 0) >= this.limits.maxCandidates) return failure("invalid_request");
    const cwd = resolve(request.cwd ?? process.cwd());
    try {
      return await this.schedule(JSON.stringify([cwd, request.sessionKey]), request.signal, async (slot, signal) => {
        const candidates = ordered(request);
        for (const candidate of candidates) {
          if (signal.aborted) return failure("cancelled");
          const key = candidateKey(candidate);
          const cooling = this.cooling.get(key);
          const notify = (event: Omit<AcpStatus, "harness" | "model">) => request.onStatus?.({ ...candidate, ...event });
          if (cooling && cooling.cooldownUntil > this.now()) {
            attempted.push({ ...candidate, status: "skipped", ...cooling });
            fallbackReason ??= cooling.reason;
            notify({ type: "cooldown", reason: cooling.reason });
            continue;
          }
          this.cooling.delete(key);
          notify({ type: attempted.length ? "fallback" : "attempt", reason: fallbackReason });
          const turn: Turn = { id: randomUUID(), request, signal, notify, text: "", bytes: 0, steps: [], unsafeToRetry: false };
          try {
            const session = await this.attach(slot, {
              ...request, ...candidate, cwd, sessionId: candidate.harness === request.harness ? request.sessionId : undefined,
            }, signal);
            notify({ type: "ready" });
            const stopReason = await session.prompt(turn, signal);
            attempted.push({ ...candidate, status: "ok" });
            notify({ type: "done" });
            return {
              ok: true, text: turn.text, steps: turn.steps, attempted, sessionId: session.sessionId!, stopReason,
              usedHarness: candidate.harness, usedModel: session.model ?? candidate.model,
              fellBack: attempted.length > 1, fallbackReason,
            };
          } catch (error) {
            const reason = signal.aborted ? "cancelled" : reasonOf(error);
            const attempt: AcpAttempt = { ...candidate, status: "failed", reason };
            attempted.push(attempt);
            // A settled model refusal leaves the thread usable. Timed-out and cancelled peers
            // must be reaped before any following turn can consume their untagged updates.
            if (!slot.session?.sessionId || !["rate_limit", "quota", "model_unavailable"].includes(reason)) {
              await slot.session?.close();
              delete slot.session;
            }
            if (!RETRYABLE.has(reason) || signal.aborted || turn.unsafeToRetry) return failure(reason, false, turn);
            const cooldownUntil = this.now() + this.limits.cooldownMs;
            attempt.cooldownUntil = cooldownUntil;
            remember(this.cooling, key, { reason, cooldownUntil }, this.limits.maxCacheEntries);
            fallbackReason ??= reason;
          }
        }
        return failure(attempted.at(-1)?.reason ?? "harness_unavailable", true);
      }, request.sessionKey);
    } catch (error) { return failure(reasonOf(error)); }
  }
}

// A shared dependency object scopes the standalone discovery cache. Never key it solely by a
// launcher name: two hosts or test registries may expose different accounts under the same ID.
const defaultOptions: AcpRunnerDeps = {};
const registries = new WeakMap<AcpRunnerDeps, AcpAssistantRunner>();
function discoveryRunner(options: AcpRunnerDeps) {
  let runner = registries.get(options);
  if (!runner) {
    runner = new AcpAssistantRunner(options);
    registries.set(options, runner);
  }
  return runner;
}
export function discoverAcpHarnesses(options: AcpRunnerDeps & ProbeOptions = defaultOptions) {
  return discoveryRunner(options).discoverAcpHarnesses(options);
}
export function listModels(harness: AcpHarnessId, options: AcpRunnerDeps & ProbeOptions = defaultOptions) {
  return discoveryRunner(options).listModels(harness, options);
}
