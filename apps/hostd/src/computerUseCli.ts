/**
 * Tri-mode (`--human` / `--ai` / `--json`) CLI and stdio MCP proxy for the
 * optional `computer-use` plugin (`hrp plugin computer-use` / alias `hrp cu`),
 * powered by Daily-AC/opencu (MIT, https://github.com/Daily-AC/opencu).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import {
  EXIT_FAIL,
  EXIT_USAGE,
  createStyle,
  formatMarkdownTable,
  printJsonEnvelope,
  resolveOutputContext,
  type OutputContext,
  type OutputModeFlags,
  type PillTone,
} from "./cliStyle.ts";
import {
  ComputerUsePluginError,
  getComputerUseDevices,
  getComputerUseStatus,
  hasLiveComputerUseBridge,
  listComputerUseTools,
  resolveCanonicalEnvAgentKey,
  runComputerUseAct,
  runComputerUseDoctorPlugin,
  runComputerUseInstall,
  runComputerUseSetup,
  sendComputerUseMcpNotification,
  shutdownComputerUsePlugin,
  subscribeComputerUseNotifications,
  usedStandaloneComputerUseEngine,
} from "./computerUsePlugin.ts";
import { OPENCU_UPSTREAM, OPENCU_CURRENT_UPSTREAM, discoverOpenCuRuntime } from "./computerUseRuntime.ts";
import { formatOpenCuStatusSummaryExtras } from "./openCuStatus.ts";
import { resolveTargetOpenCuInstallVersion } from "./openCuUpdater.ts";
import { loadConfig } from "./config.ts";

export interface ComputerUseCliContext {
  prefix: string;
  leadingFlags: OutputModeFlags;
  viaPluginNamespace: boolean;
}

export const COMPUTER_USE_VERBS = [
  "status", "doctor", "install", "update", "devices", "sessions",
  "desktop", "apps", "state", "wait", "click", "drag", "type", "paste", "key", "scroll",
  "set-value", "select-text", "secondary", "activate", "batch", "call", "handoff", "close", "mcp", "skill",
] as const;

function resolveLiveCliUpstream(
  status?: { installed?: boolean; enabled?: boolean; version?: string; upstream?: typeof OPENCU_UPSTREAM } | null,
  opts?: { preserveIsolatedDefault?: boolean },
): typeof OPENCU_UPSTREAM {
  if (opts?.preserveIsolatedDefault && (process.env.ATMAMIS_HOME || process.env.ATMA_HOME || process.env.HERDR_POCKET_HOME) && !(process.env.ATMAMIS_CU_DIR || process.env.HERDR_POCKET_CU_DIR) && !status?.enabled && !hasLiveComputerUseBridge()) {
    return OPENCU_UPSTREAM;
  }
  if (status?.upstream?.version) return status.upstream;
  if (status?.version) return { ...OPENCU_UPSTREAM, version: status.version };
  const found = discoverOpenCuRuntime(undefined, "inspect");
  return found.installed && found.version ? { ...OPENCU_UPSTREAM, version: found.version } : OPENCU_CURRENT_UPSTREAM;
}

export const COMPUTER_USE_SKILL_GUIDE = [
  "# Atmamis Computer Use (`hrp plugin computer-use` / `hrp cu`)",
  `Powered by ${OPENCU_UPSTREAM.name} v${OPENCU_CURRENT_UPSTREAM.version} (${OPENCU_UPSTREAM.license}, ${OPENCU_UPSTREAM.repoUrl})`,
  "",
  "## Routing Boundary",
  "- Web pages, web apps, DOM, cookies, HTTP APIs -> ALWAYS use `hrp plugin browser` (`ai-browser`).",
  "- Native OS desktop apps (macOS / Windows / Linux X11) or Android 14+ devices via ADB -> use `hrp plugin computer-use` / `hrp cu`.",
  "",
  "## Standard Operating Loop",
  "1. `hrp cu doctor` / `hrp cu devices` — verify OS support, permissions, or connected Android 14+ ADB serial.",
  "2. Optional isolation: `hrp cu desktop start` (macOS virtual display / Windows Agent Desktop / Android virtual display).",
  "3. `hrp cu state <app> [--screenshot]` — observe element indexes (or fresh screenshot for coordinates).",
  "4. Act: `click`, `drag`, `type`, `paste`, `key`, `scroll`, `set-value`, `select-text`, `secondary`, `batch`, or `call <tool>`.",
  "5. Cleanup: `hrp cu desktop stop` / `hrp cu close` when finished.",
  "",
  "## Hard Human Safety Rules",
  "- NEVER retry or auto-reconnect after `STOPPED_BY_PERSON` or `USER_STOPPED`; wait for explicit human authorization.",
  "- On `PERSON_ACTIVE` or `USER_TAKEN_OVER`, stop sending input immediately.",
  "- After human hand-back (`OBSERVATION_REQUIRED`), ALWAYS run fresh `hrp cu state <app>` before any click/input.",
  "- For login, 2FA, payment, or consent, run `hrp cu handoff --reason \"<why>\"` and stop.",
  "",
  "[herdr-pocket:computer-use:skill] end of guide",
].join("\n");

interface CuHelpGroup {
  id: string;
  label: string;
  tone: PillTone;
  purpose: string;
  verbs: readonly string[];
}

const CU_HELP_GROUPS: readonly CuHelpGroup[] = [
  {
    id: "setup",
    label: "状态与环境",
    tone: "emerald",
    purpose: "查看状态、诊断权限/OS、按需安装/更新 OpenCU、列设备与会话",
    verbs: ["status", "doctor", "install", "update", "devices", "sessions", "skill"],
  },
  {
    id: "desktop",
    label: "虚拟桌面与观察",
    tone: "cyan",
    purpose: "启停隔离虚拟桌面、列应用、读取控件树/OCR 与等待画面变化",
    verbs: ["desktop", "apps", "state", "wait", "activate"],
  },
  {
    id: "input",
    label: "控件与键鼠操控",
    tone: "pink",
    purpose: "按索引或截图坐标执行点击、拖拽、输入、粘贴、快捷键与批量序列",
    verbs: ["click", "drag", "type", "paste", "key", "scroll", "set-value", "select-text", "secondary", "batch", "call"],
  },
  {
    id: "handoff",
    label: "人工协作与 MCP",
    tone: "violet",
    purpose: "移交人工接管、关闭会话，或作为 stdio MCP 服务器接入任意 Coding Agent",
    verbs: ["handoff", "close", "mcp"],
  },
];

const CU_SUBCOMMAND_HELP: Record<string, string> = {
  status: "cu status [--devices] [--force] [--json]   Inspect Computer Use plugin, OpenCU runtime, and active sessions.",
  doctor: "cu doctor [--target host|android:<serial>] [--serial <serial>] [--json]   Check OS/arch, permissions, virtual desktop, and ADB.",
  install: "cu install [--version latest|X.Y.Z] [--force] [--no-android]   Install verified Daily-AC/opencu runtime (interactive human TTY only).",
  update: "cu update [--version latest|X.Y.Z] [--no-android]   Update Daily-AC/opencu runtime to latest verified upstream release.",
  devices: "cu devices [--json]   List local host desktop and connected Android 14+ (API 34+) ADB devices.",
  sessions: "cu sessions [--json]   List persistent Computer Use sessions.",
  desktop: "cu desktop start|stop|status [--target ...]   Manage isolated Agent Desktop / virtual display.",
  apps: "cu apps [--target ...]   List visible/running applications (`list_apps`).",
  state: "cu state <app> [--screenshot] [--ocr] [--ocr-since <sig>] [--scope <N>] [--wait <text>] [--wait-timeout <ms>] [--no-diff] [--save-as <path>]",
  wait: "cu wait <app> [--until <json|text>] [--region <json>] [--region-changed] [--threshold <N>] [--timeout <ms>] [--ocr]   Wait for window/OCR/region change (`wait_for_change`).",
  click: "cu click <app> [<index> | --x <N> --y <N> | --ocr-target <text>] [--button left|right|middle] [--count 1..3] [--key <mod>] [--duration <s>] [--scope <N>]",
  drag: "cu drag <app> <fromX> <fromY> <toX> <toY> [--scope <N>]",
  type: "cu type <app> <text...> [--scope <N>]   Type Unicode text (`type_text`).",
  paste: "cu paste <app> <text...> [--format text|md|html] [--scope <N>]   Paste text/Markdown/HTML (`paste`).",
  key: "cu key <app> <key> [--duration <s>] [--scope <N>]   Press key or chord (`press_key`, e.g. Return, ctrl+a, super+s).",
  scroll: "cu scroll <app> <up|down|left|right> [<index> | --x <N> --y <N>] [--pages <N>] [--scope <N>]",
  "set-value": "cu set-value <app> <index> <value...> [--scope <N>]   Set value on a settable element (`set_value`).",
  "select-text": "cu select-text <app> <index> <text> [--prefix <p>] [--suffix <s>] [--type text|cursor_before|cursor_after] [--scope <N>]",
  secondary: "cu secondary <app> <index> <action> [--scope <N>]   Perform secondary accessibility action (`perform_secondary_action`).",
  activate: "cu activate <app> [--screenshot]   Bring an app forward when foreground focus is required.",
  batch: "cu batch <app> --actions '<json-array>' [--screenshot] [--scope <N>] [--wait <text>] [--wait-timeout <ms>] [--no-diff]   Execute up to 16 sequential actions (`run_actions`).",
  call: "cu call <tool> [--args '<json>']   Invoke any upstream OpenCU MCP tool directly.",
  handoff: "cu handoff [--reason <why>] [--session <id>]   Hand control to human for login/approval.",
  close: "cu close [--session <id>]   Close a Computer Use session (never clears a human stop latch).",
  mcp: "cu mcp [--target host|android:<serial>] [--device <serial>]   Run stdio MCP proxy into hostd's stateful session pool.",
  skill: "cu skill   Print concise Computer Use operating rules and routing boundaries.",
};

const AGENT_INSTALL_DENY_ENV_KEYS = [
  "HERDR_AGENT_KEY",
  "HERDR_TERMINAL",
  "HC_TERMINAL", "ATMAMIS_TERMINAL",
  "HERDR_POCKET_TERMINAL",
  "HC_TERMINAL_ID",
  "CLAUDECODE",
  "CODEX_CI",
  "OPENCODE",
] as const;

const STATEFUL_CU_SUBCOMMANDS = new Set([
  "desktop", "state", "wait", "click", "drag", "type", "paste", "key", "scroll",
  "set-value", "select-text", "secondary", "activate", "batch", "call", "handoff", "close",
]);

/**
 * Determines whether `hrp cu install` is being invoked by an interactive human TTY
 * rather than an AI Agent or non-interactive script.
 */
export function isInteractiveHumanInstallAllowed(
  env: NodeJS.ProcessEnv = process.env,
  stdinIsTty: boolean = Boolean(process.stdin.isTTY),
  stdoutIsTty: boolean = Boolean(process.stdout.isTTY),
): { allowed: boolean; reason?: string } {
  for (const key of AGENT_INSTALL_DENY_ENV_KEYS) {
    if (env[key]?.trim()) {
      return {
        allowed: false,
        reason: `检测到 Agent 会话环境 (${key})；安装或更新 OpenCU 运行时仅限人类通过交互式终端或桌面/移动端「设置 › 插件中心」触发`,
      };
    }
  }
  if (!stdinIsTty || !stdoutIsTty) {
    return {
      allowed: false,
      reason: "非交互式终端禁止直接执行 hrp cu install；请在人类交互式终端确认执行，或在桌面/移动端「设置 › 插件中心」点击安装",
    };
  }
  return { allowed: true };
}

/**
 * Strips tool arguments unsupported by OpenCU Android's strict (`additionalProperties: false`)
 * MCP schemas (`disableDiff`, `scope`, `mouse_button`, and non-text `paste` format).
 */
export function sanitizeComputerUseArgsForTarget(
  tool: string,
  rawArgs: Record<string, unknown>,
  target: string,
): Record<string, unknown> {
  if (!target.startsWith("android:")) return rawArgs;
  const out: Record<string, unknown> = { ...rawArgs };
  delete out.disableDiff;
  delete out.scope;
  delete out.mouse_button;

  if (tool === "paste" && out.format !== undefined && out.format !== "text") {
    delete out.format;
  }

  if (tool === "run_actions" && Array.isArray(out.actions)) {
    out.actions = out.actions.map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
      const item = { ...(entry as Record<string, unknown>) };
      delete item.disableDiff;
      delete item.scope;
      delete item.mouse_button;
      if (item.format !== undefined && item.format !== "text") {
        delete item.format;
      }
      return item;
    });
  }
  return out;
}

function resolveCliAgentKey(explicit?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  // Canonical terminal identity from environment ALWAYS takes precedence over CLI `--agent`
  // so an agent cannot spoof `--agent` to bypass `STOPPED_BY_PERSON`.
  const canonicalEnv = resolveCanonicalEnvAgentKey(env);
  if (canonicalEnv) return canonicalEnv;
  const raw = explicit?.trim();
  if (!raw) return undefined;
  if (!raw.includes("/") && !raw.includes(":")) {
    const deviceId = loadConfig()?.deviceId?.trim();
    if (deviceId) return `${deviceId}/hc:${raw}`;
  }
  return raw;
}

async function promptInteractiveHumanConfirm(promptText: string): Promise<boolean> {
  return new Promise((resolveConfirm) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    rl.question(promptText, (answer) => {
      rl.close();
      const norm = answer.trim().toLowerCase();
      resolveConfirm(norm === "y" || norm === "yes");
    });
  });
}

function resolveCliTarget(targetFlag?: string, deviceFlag?: string): string {
  if (deviceFlag?.trim()) {
    const clean = deviceFlag.trim();
    return clean.startsWith("android:") ? clean : `android:${clean}`;
  }
  return targetFlag?.trim() || "host";
}

function exitCliError(ctx: OutputContext, command: string, code: string, message: string, exitCode = EXIT_FAIL, next?: string[]): never {
  if (ctx.mode === "json") {
    printJsonEnvelope(command, null, { ok: false, error: { code, message }, ...(next ? { next } : {}) });
  } else if (ctx.mode === "human") {
    const st = createStyle(ctx);
    process.stderr.write(`${st.red("错误")}  ${message}\n`);
    if (next?.length) process.stderr.write(`${st.dim("建议")}  ${next.map((c) => st.cyan(c)).join("  ·  ")}\n`);
  } else {
    process.stderr.write(`error (${code}): ${message}\n`);
    if (next?.length) process.stderr.write(`next: ${next.join(" | ")}\n`);
  }
  process.exit(exitCode);
}

export async function renderComputerUsePluginHome(
  ctx: OutputContext,
  cctx: ComputerUseCliContext,
  opts?: { isHelp?: boolean; subcommand?: string },
): Promise<void> {
  const prefix = cctx.prefix;
  const sub = opts?.subcommand?.trim();
  const status = await getComputerUseStatus().catch(() => null);
  const enabled = Boolean(status?.enabled);
  const installed = Boolean(status?.installed);
  const liveUpstream = resolveLiveCliUpstream(status, { preserveIsolatedDefault: true });

  const next = !enabled
    ? ["hrp config set plugins.computerUse true", `${prefix} doctor`, `${prefix} install`]
    : !installed
      ? [`${prefix} install`, `${prefix} doctor`, `${prefix} devices`]
      : [`${prefix} devices`, `${prefix} state <app>`, `${prefix} mcp`];

  if (ctx.mode === "json") {
    const data = {
      plugin: { id: "computer-use", cliName: "computer-use", prefix, aliases: ["hrp cu", "herdr-pocket cu"], configKey: "plugins.computerUse" },
      upstream: liveUpstream,
      status: status ?? { enabled: false, installed: false, upstream: liveUpstream, sessions: [] },
      ...(sub && CU_SUBCOMMAND_HELP[sub] ? { subcommand: { name: sub, usage: CU_SUBCOMMAND_HELP[sub] } } : {}),
      loop: [`${prefix} doctor`, `${prefix} devices`, `${prefix} state <app> [--screenshot]`, `${prefix} click|type|paste|key|scroll|batch ...`, `${prefix} handoff --reason "<why>"`, `${prefix} close`],
      groups: CU_HELP_GROUPS.map((g) => ({ id: g.id, label: g.label, purpose: g.purpose, commands: g.verbs.map((v) => ({ verb: v, usage: CU_SUBCOMMAND_HELP[v] ?? v })) })),
    };
    printJsonEnvelope(opts?.isHelp ? "plugin computer-use help" : "plugin computer-use", data, { next });
    return;
  }

  if (ctx.mode === "ai") {
    const lines = [
      `hrp plugin computer-use · ${enabled ? "enabled" : "disabled"} · ${installed ? `installed v${status?.version || liveUpstream.version}` : "not-installed"}`,
      `upstream: ${liveUpstream.name} v${liveUpstream.version} (${liveUpstream.license}) · ${liveUpstream.repoUrl}`,
      `aliases: hrp cu | herdr-pocket cu`,
      ...(sub && CU_SUBCOMMAND_HELP[sub] ? [`usage: ${CU_SUBCOMMAND_HELP[sub]}`] : []),
      "",
      formatMarkdownTable(["group", "verbs", "purpose"], CU_HELP_GROUPS.map((g) => [g.id, g.verbs.join(" "), g.purpose])),
      "",
      `loop: doctor -> devices -> state <app> -> click|type|paste|key|batch -> close`,
      `mcp_proxy: ${prefix} mcp [--target host|android:<serial>]`,
      `next: ${next.join(" | ")}`,
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }

  const st = createStyle(ctx);
  const stateLabel = !enabled
    ? `${st.dot("off")} 未启用 ${st.dim("(hrp config set plugins.computerUse true)")}`
    : installed
      ? `${st.dot("ok")} 已启用 · OpenCU v${status?.version || liveUpstream.version} (${status?.source || "managed"})`
      : `${st.dot("warn")} 已启用 · 尚未安装 OpenCU 运行时 ${st.dim(`(${prefix} install)`)}`;

  const lines = [
    st.section("跨端桌面操控插件 (Computer Use)", "pink", `${prefix} · 别名 hrp cu`),
    st.kvRow("状态", stateLabel),
    st.kvRow("上游引擎", `${st.bold(liveUpstream.name)} ${st.dim(`v${liveUpstream.version} · ${liveUpstream.license}`)}  ${st.cyan(liveUpstream.repoUrl)}`),
    ...(sub && CU_SUBCOMMAND_HELP[sub] ? ["", st.kvRow("子命令", CU_SUBCOMMAND_HELP[sub]!)] : []),
  ];
  for (const g of CU_HELP_GROUPS) {
    lines.push("", st.section(g.label, g.tone, g.purpose));
    for (const v of g.verbs) {
      const full = CU_SUBCOMMAND_HELP[v] ?? v;
      const [lhs, ...rhs] = full.split("   ");
      lines.push(st.cmdRow(`${prefix} ${lhs!.replace(/^cu\s+/, "")}`, rhs.join("   ") || g.purpose, undefined, 42));
    }
  }
  lines.push(
    "",
    `${st.dim("许可声明")}  Powered by ${liveUpstream.name} (${liveUpstream.license}) · ${liveUpstream.author} · ${liveUpstream.repoUrl}`,
    `${st.dim("下一步")}    ${next.map((c) => st.cyan(c)).join(st.dim("  ·  "))}`,
  );
  process.stdout.write(`${lines.join("\n")}\n`);
}

function parseOptionalNumber(raw: string | undefined, flagName: string, ctx: OutputContext, cmd: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    exitCliError(ctx, cmd, "usage", `${flagName} 需要合法数字（收到 "${raw}"）`, EXIT_USAGE);
  }
  return n;
}

function parseJsonArg(raw: string, flagName: string, ctx: OutputContext, cmd: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    exitCliError(
      ctx,
      cmd,
      "usage",
      `${flagName} 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`,
      EXIT_USAGE,
    );
  }
}

/**
 * Runs a stdio JSON-RPC 2.0 MCP server proxying `initialize`, `tools/list`, `tools/call`,
 * `notifications/cancelled`, and out-of-band `notifications/message` into hostd's stateful
 * Computer Use session pool.
 *
 * Concurrency model:
 * - Fast/control-lane frames (`ping`, `notifications/cancelled`, `agent_desktop status/stop`)
 *   execute immediately without blocking behind long-running tool calls (e.g. 60s macOS consent card).
 * - Standard session requests (`initialize`, `tools/list`, normal `tools/call`) serialize on
 *   `workChain` so session creation & pipelined JSON-RPC ordering stay deterministic.
 * - On `stdin` EOF, waits for in-flight requests, unsubscribes SSE notifications, and closes
 *   `activeSessionId` cleanly in BOTH standalone and hostd bridge modes.
 */
async function runStdioMcpProxy(opts: {
  target: string;
  agentKey?: string;
  sessionId?: string;
}): Promise<void> {
  const writeFrame = (obj: Record<string, unknown>) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  let activeSessionId = opts.sessionId;
  let subscribedSessionId: string | undefined;
  const notifSub: { unsub: (() => void) | null } = { unsub: null };

  const ensureNotificationHook = (sid: string) => {
    if (!sid || (notifSub.unsub && subscribedSessionId === sid)) return;
    notifSub.unsub?.();
    subscribedSessionId = sid;
    notifSub.unsub = subscribeComputerUseNotifications(sid, (ev) => {
      writeFrame({
        jsonrpc: "2.0",
        method: ev.method,
        ...(ev.params ? { params: ev.params } : {}),
      });
    });
  };

  if (activeSessionId) {
    ensureNotificationHook(activeSessionId);
  }

  let workChain: Promise<void> = Promise.resolve();
  let initInflight: Promise<void> | null = null;
  const inFlight = new Set<Promise<void>>();

  const trackTask = (p: Promise<void>) => {
    inFlight.add(p);
    void p.finally(() => {
      inFlight.delete(p);
    });
  };

  const enqueueWork = (fn: () => Promise<void>): Promise<void> => {
    const next = workChain.then(fn, fn);
    workChain = next.then(
      () => undefined,
      () => undefined,
    );
    trackTask(next);
    return next;
  };

  const handleRequest = async (
    id: string | number | null,
    method: string,
    reqParams: Record<string, unknown> | undefined,
  ): Promise<void> => {
    try {
      if (method === "initialize") {
        const liveUpstream = resolveLiveCliUpstream();
        let instructions = `Atmamis Computer Use MCP proxy powered by ${liveUpstream.name} v${liveUpstream.version} (${liveUpstream.license}, ${liveUpstream.repoUrl}). Read get_app_state before input. Never retry STOPPED_BY_PERSON or USER_STOPPED.`;
        try {
          const info = await listComputerUseTools({
            sessionId: activeSessionId,
            target: opts.target,
            agentKey: opts.agentKey,
          });
          activeSessionId = info.sessionId;
          ensureNotificationHook(info.sessionId);
          if (info.instructions) {
            instructions = `${info.instructions}\n[Powered by ${liveUpstream.name} v${liveUpstream.version}, ${liveUpstream.license}, ${liveUpstream.repoUrl}]`;
          }
        } catch {
          // Allow initialize to succeed cleanly even if runtime is not yet started; tools/call surfaces actionable errors.
        }
        writeFrame({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {}, logging: {} },
            serverInfo: {
              name: "herdr-pocket-computer-use",
              version: liveUpstream.version,
            },
            instructions,
          },
        });
        return;
      }

      if (method === "ping") {
        writeFrame({ jsonrpc: "2.0", id, result: {} });
        return;
      }

      if (method === "tools/list") {
        const list = await listComputerUseTools({
          sessionId: activeSessionId,
          target: opts.target,
          agentKey: opts.agentKey,
        });
        activeSessionId = list.sessionId;
        ensureNotificationHook(list.sessionId);
        writeFrame({
          jsonrpc: "2.0",
          id,
          result: { tools: list.tools },
        });
        return;
      }

      if (method === "tools/call") {
        const params = reqParams ?? {};
        const name = typeof params.name === "string" ? params.name.trim() : "";
        const rawToolArgs =
          params.arguments && typeof params.arguments === "object"
            ? (params.arguments as Record<string, unknown>)
            : {};
        if (!name) {
          writeFrame({
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Missing tool name" },
          });
          return;
        }
        const toolArgs = sanitizeComputerUseArgsForTarget(name, rawToolArgs, opts.target);
        const out = await runComputerUseAct({
          tool: name,
          args: toolArgs,
          target: opts.target,
          sessionId: activeSessionId,
          agentKey: opts.agentKey,
          actor: "agent",
        });
        activeSessionId = out.sessionId;
        ensureNotificationHook(out.sessionId);
        const content =
          out.content && out.content.length > 0
            ? out.content
            : [{ type: "text", text: out.errorMessage || (out.ok ? "ok" : out.errorCode || "error") }];
        writeFrame({
          jsonrpc: "2.0",
          id,
          result: {
            content,
            ...(out.isError || !out.ok ? { isError: true } : {}),
            ...(out.meta ? { _meta: out.meta } : {}),
          },
        });
        return;
      }

      writeFrame({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      writeFrame({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32000,
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  };

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  await new Promise<void>((resolveClosed) => {
    rl.on("line", (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let req: { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
      try {
        req = JSON.parse(trimmed) as typeof req;
      } catch {
        writeFrame({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        return;
      }

      const id = req.id;
      const method = req.method;
      if (!method) return;

      // Client notifications (no id) — forward `notifications/cancelled` immediately without blocking!
      if (id === undefined) {
        if (method === "notifications/cancelled" && activeSessionId) {
          trackTask(
            sendComputerUseMcpNotification(activeSessionId, method, req.params)
              .then(() => undefined)
              .catch(() => undefined),
          );
        }
        return;
      }

      // Control lane: `ping` and `agent_desktop status/stop` run concurrently without stalling
      // behind long-running tools/call requests (e.g. 60s macOS consent prompt).
      const callName =
        method === "tools/call" && req.params && typeof req.params.name === "string"
          ? req.params.name.trim()
          : "";
      const callAction =
        callName === "agent_desktop" &&
        req.params?.arguments &&
        typeof req.params.arguments === "object"
          ? (req.params.arguments as Record<string, unknown>).action
          : undefined;
      const isControlLane =
        method === "ping" ||
        (callName === "agent_desktop" && (callAction === "status" || callAction === "stop"));

      if (isControlLane) {
        // Wait only for an in-flight `initialize` handshake (if pipelined right before `ping`),
        // NEVER waiting behind a long-running `tools/call` (e.g. 60s macOS consent card).
        const pendingInit = initInflight;
        trackTask(
          (pendingInit ? pendingInit.then(() => handleRequest(id, method, req.params)) : handleRequest(id, method, req.params)),
        );
        return;
      }

      const workPromise = enqueueWork(() => handleRequest(id, method, req.params));
      if (method === "initialize") {
        initInflight = workPromise.finally(() => {
          if (initInflight === workPromise) initInflight = null;
        });
      }
    });

    rl.once("close", () => resolveClosed());
  });

  if (inFlight.size > 0) {
    await Promise.allSettled([...inFlight]);
  }

  notifSub.unsub?.();
  if (usedStandaloneComputerUseEngine()) {
    await shutdownComputerUsePlugin();
  } else if (activeSessionId) {
    // Close the bridge-managed session cleanly on stdin EOF so virtual desktops do not linger until idle timeout.
    await runComputerUseAct({
      tool: "close_session",
      args: {},
      sessionId: activeSessionId,
      target: opts.target,
      agentKey: opts.agentKey,
      actor: "agent",
      timeoutMs: 10_000,
    }).catch(() => {});
  }
}

export async function computerUseCli(argv: string[], cctx: ComputerUseCliContext): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        json: { type: "boolean" },
        ai: { type: "boolean" },
        human: { type: "boolean" },
        target: { type: "string" },
        device: { type: "string" },
        serial: { type: "string" },
        session: { type: "string" },
        agent: { type: "string" },
        timeout: { type: "string" },
        version: { type: "string" },
        force: { type: "boolean" },
        "no-android": { type: "boolean" },
        devices: { type: "boolean" },
        screenshot: { type: "boolean" },
        ocr: { type: "boolean" },
        "ocr-since": { type: "string" },
        "ocr-target": { type: "string" },
        until: { type: "string" },
        region: { type: "string" },
        "region-changed": { type: "boolean" },
        threshold: { type: "string" },
        scope: { type: "string" },
        wait: { type: "string" },
        "wait-timeout": { type: "string" },
        "no-diff": { type: "boolean" },
        "save-as": { type: "string" },
        x: { type: "string" },
        y: { type: "string" },
        button: { type: "string" },
        count: { type: "string" },
        key: { type: "string" },
        duration: { type: "string" },
        format: { type: "string" },
        pages: { type: "string" },
        prefix: { type: "string" },
        suffix: { type: "string" },
        type: { type: "string" },
        actions: { type: "string" },
        args: { type: "string" },
        "json-args": { type: "string" },
        reason: { type: "string" },
        "allow-standalone": { type: "boolean" },
      },
    });
  } catch (err) {
    const ctx = resolveOutputContext(cctx.leadingFlags);
    exitCliError(
      ctx,
      "plugin computer-use",
      "usage",
      `${(err as Error).message}`,
      EXIT_USAGE,
      [`${cctx.prefix} --help`],
    );
  }

  const { values, positionals } = parsed;
  const wantJson = Boolean(values.json || cctx.leadingFlags.json);
  const ctx = resolveOutputContext({
    json: wantJson,
    ai: Boolean(values.ai || cctx.leadingFlags.ai),
    human: Boolean(values.human || cctx.leadingFlags.human),
  });

  if (values.help) {
    await renderComputerUsePluginHome(ctx, cctx, { isHelp: true, subcommand: positionals[0] });
    return;
  }
  if (positionals.length === 0) {
    await renderComputerUsePluginHome(ctx, cctx, { isHelp: false });
    return;
  }

  const sub = positionals[0]!;
  const cmdName = cctx.viaPluginNamespace ? `plugin computer-use ${sub}` : `cu ${sub}`;
  const target = resolveCliTarget(values.target, values.device || values.serial);
  const agentKey = resolveCliAgentKey(values.agent);
  const sessionId = values.session?.trim() || undefined;
  const timeoutMs = parseOptionalNumber(values.timeout, "--timeout", ctx, cmdName);

  const emitJson = (data: unknown, opts?: { ok?: boolean; error?: { code: string; message: string }; next?: string[] }) =>
    printJsonEnvelope(cmdName, data, opts);

  try {
    if (sub === "help") {
      await renderComputerUsePluginHome(ctx, cctx, { isHelp: true, subcommand: positionals[1] });
      return;
    }

    if (sub === "mcp") {
      await runStdioMcpProxy({ target, agentKey, sessionId });
      return;
    }

    if (sub === "skill" || sub === "guide") {
      const liveUpstream = resolveLiveCliUpstream();
      const guide = COMPUTER_USE_SKILL_GUIDE.replace(`v${OPENCU_CURRENT_UPSTREAM.version}`, `v${liveUpstream.version}`);
      const next = [`${cctx.prefix} doctor`, `${cctx.prefix} devices`, `${cctx.prefix} state <app>`];
      if (wantJson) {
        emitJson({ plugin: "computer-use", prefix: cctx.prefix, upstream: liveUpstream, guide }, { next });
        return;
      }
      if (ctx.mode === "human") {
        const st = createStyle(ctx);
        process.stdout.write(`${st.section("跨端桌面操控指南 (OpenCU)", "pink", `${cctx.prefix} skill`)}\n${guide}\n`);
        return;
      }
      console.log(guide);
      return;
    }

    if (sub === "status" || sub === "sessions") {
      const status = await getComputerUseStatus({ includeDevices: values.devices, forceRefresh: Boolean(values.force || !hasLiveComputerUseBridge()) });
      const statusExtras = formatOpenCuStatusSummaryExtras(status);
      const engineTag = status.runtimeMode === "pure-swift" ? " · 原生 Swift 引擎" : "";
      const autoTag = status.autoUpdateEnabled !== false && status.source !== "system" ? " · 自动跟随上游最新" : "";
      const updateTag = status.updateAvailable && status.latestVersion ? ` · 可更新至 v${status.latestVersion}` : "";
      const next = !status.enabled
        ? ["hrp config set plugins.computerUse true", `${cctx.prefix} doctor`]
        : !status.installed
          ? [`${cctx.prefix} install`, `${cctx.prefix} doctor`]
          : [...(status.updateAvailable ? [`${cctx.prefix} update`] : []), `${cctx.prefix} devices`, `${cctx.prefix} state <app>`, `${cctx.prefix} mcp`];

      if (wantJson) {
        emitJson(sub === "sessions" ? { sessions: status.sessions, upstream: status.upstream } : status, { next });
        return;
      }

      if (ctx.mode === "human") {
        const st = createStyle(ctx);
        const lines = [
          st.section(sub === "sessions" ? "Computer Use 活跃会话" : "Computer Use 状态", "emerald", `${status.platform}/${status.arch}`),
          st.kvRow("插件开关", status.enabled ? `${st.dot("ok")} 已启用` : `${st.dot("off")} 未启用 ${st.dim("(hrp config set plugins.computerUse true)")}`),
          st.kvRow("运行时", status.installed
            ? `${st.dot("ok")} v${status.version || OPENCU_CURRENT_UPSTREAM.version} (${status.source})${engineTag}${autoTag}${updateTag} · ${st.dim(status.installPath || "")}`
            : `${st.dot("warn")} 未安装 ${st.dim(`(${cctx.prefix} install)`)}`),
          st.kvRow("能力", `桌面=${status.supported ? "支持" : "不支持"} · 后台不抢焦=${status.backgroundControlSupported ? "支持" : "否"} · 虚拟桌面=${status.agentDesktopSupported ? "支持" : "否"} · ADB=${status.androidAdbAvailable ? "可用" : "未检测到"}${statusExtras.length ? ` · ${statusExtras.join(" · ")}` : ""}`),
          st.kvRow("上游项目", `${status.upstream.name} v${status.upstream.version} (${status.upstream.license}) · ${st.cyan(status.upstream.repoUrl)}`),
        ];
        if (status.sessions.length > 0) {
          lines.push("", st.section("会话列表", "cyan", `${status.sessions.length}`));
          for (const s of status.sessions) {
            lines.push(`  ${st.dot(s.ownership === "stoppedByPerson" ? "err" : s.ownership === "user" ? "warn" : "ok")} ${st.cyan(s.sessionId)} ${st.bold(s.target)} ${st.dim(`${s.platform}/${s.mode} · ownership=${s.ownership}${s.targetApp ? ` · app=${s.targetApp}` : ""}`)}`);
          }
        } else {
          lines.push(st.kvRow("会话", st.dim("暂无活跃会话")));
        }
        lines.push("", `${st.dim("下一步")}  ${next.map((c) => st.cyan(c)).join(st.dim("  ·  "))}`);
        process.stdout.write(`${lines.join("\n")}\n`);
        return;
      }

      const lines = [
        `hrp plugin computer-use ${sub} · ${status.enabled ? "enabled" : "disabled"} · installed=${status.installed ? "yes" : "no"} · ${status.platform}/${status.arch} · sessions=${status.sessions.length}${engineTag}${autoTag}${updateTag}${statusExtras.length ? ` · ${statusExtras.join(" · ")}` : ""}`,
        `upstream: ${status.upstream.name} v${status.upstream.version} (${status.upstream.license}) · ${status.upstream.repoUrl}`,
      ];
      if (status.sessions.length > 0) {
        lines.push(formatMarkdownTable(["sessionId", "target", "platform", "mode", "ownership", "app"], status.sessions.map((s) => [s.sessionId, s.target, s.platform, s.mode, s.ownership, s.targetApp || "-"])));
      } else {
        lines.push("sessions: none");
      }
      lines.push(`next: ${next.join(" | ")}`);
      process.stdout.write(`${lines.join("\n")}\n`);
      return;
    }

    if (sub === "doctor") {
      const doctorTarget = values.target || values.device || values.serial ? target : undefined;
      const doc = await runComputerUseDoctorPlugin({ target: doctorTarget });
      const next = doc.ok
        ? [`${cctx.prefix} devices`, `${cctx.prefix} state <app>`]
        : [!doc.enabled ? "hrp config set plugins.computerUse true" : "", !doc.installed ? `${cctx.prefix} install` : "", `${cctx.prefix} status`].filter(Boolean);

      if (wantJson) {
        emitJson(doc, { ok: doc.ok, next });
        return;
      }

      if (ctx.mode === "human") {
        const st = createStyle(ctx);
        const lines = [
          st.section("Computer Use 环境诊断", doc.ok ? "emerald" : "amber", `${doc.platform}/${doc.arch}`),
          st.kvRow("上游项目", `${doc.upstream.name} v${doc.upstream.version} (${doc.upstream.license}) · ${st.cyan(doc.upstream.repoUrl)}`),
          "",
        ];
        for (const c of doc.checks) {
          const dot = c.status === "ok" ? st.dot("ok") : c.status === "warn" ? st.dot("warn") : st.dot("err");
          lines.push(`  ${dot} ${st.bold(c.label)}  ${c.detail}`);
          if (c.fix) lines.push(`      ${st.dim("修复:")} ${st.cyan(c.fix)}`);
        }
        lines.push("", `${st.dim("下一步")}  ${next.map((c) => st.cyan(c)).join(st.dim("  ·  "))}`);
        process.stdout.write(`${lines.join("\n")}\n`);
        return;
      }

      const lines = [
        `hrp plugin computer-use doctor · ${doc.ok ? "ok" : "needs-attention"} · ${doc.platform}/${doc.arch}`,
        `upstream: ${doc.upstream.name} v${doc.upstream.version} (${doc.upstream.license}) · ${doc.upstream.repoUrl}`,
        formatMarkdownTable(
          ["id", "status", "detail", "fix"],
          doc.checks.map((c) => [c.id, c.status, c.detail, c.fix || "-"]),
        ),
        `next: ${next.join(" | ")}`,
      ];
      process.stdout.write(`${lines.join("\n")}\n`);
      return;
    }

    if (sub === "install" || sub === "update") {
      // [P1-7] Never hardcode `actor: "user"` in CLI: require interactive human TTY without agent env markers,
      // and obtain explicit interactive confirmation before installing/upgrading OpenCU runtime.
      const installGate = isInteractiveHumanInstallAllowed();
      if (!installGate.allowed) {
        exitCliError(ctx, cmdName, "forbidden", installGate.reason || "安装 OpenCU 运行时仅限人类交互确认执行", EXIT_FAIL, ["在桌面/移动端「设置 › 插件中心」点击安装 OpenCU 运行时"]);
      }
      const forceInstall = sub === "update" || Boolean(values.force);
      const { version: installVer } = await resolveTargetOpenCuInstallVersion(values.version?.trim() || "latest", { bypassCache: forceInstall });
      const confirmed = await promptInteractiveHumanConfirm(`确认安装/更新 ${OPENCU_UPSTREAM.name} v${installVer} (${OPENCU_UPSTREAM.license})? [y/N] `);
      if (!confirmed) exitCliError(ctx, cmdName, "cancelled", "已取消安装 OpenCU 运行时", EXIT_FAIL);
      const res = await runComputerUseInstall({
        version: installVer,
        force: forceInstall,
        includeAndroid: !values["no-android"],
        actor: "user",
      });
      let setupResult: Awaited<ReturnType<typeof runComputerUseSetup>> | undefined;
      if (res.ok && res.needsSetup) {
        setupResult = await runComputerUseSetup({ action: "all", openSettings: true, actor: "user" }).catch(() => undefined);
      }
      const next = [
        ...(res.needsSetup ? [`${cctx.prefix} setup`] : []),
        `${cctx.prefix} doctor`,
        "hrp config set plugins.computerUse true",
        `${cctx.prefix} devices`,
      ];
      if (wantJson) {
        emitJson({ ...res, ...(setupResult ? { setup: setupResult } : {}) }, { ok: res.ok, next });
        return;
      }
      if (ctx.mode === "human") {
        const st = createStyle(ctx);
        const lines = [
          st.section("OpenCU 运行时安装完成", "emerald", `v${res.version}`),
          st.kvRow("目录", res.installPath),
          st.kvRow("SHA-256", res.sha256 || "-"),
          st.kvRow("镜像源", res.mirror || "-"),
          st.kvRow("Android", res.androidReady ? `${st.dot("ok")} 已就绪 (ADB JAR + launcher)` : `${st.dot("off")} 未安装`),
          st.kvRow("上游项目", `${res.upstream.name} v${res.upstream.version} (${res.upstream.license}) · ${st.cyan(res.upstream.repoUrl)}`),
          ...(setupResult ? [st.kvRow("权限授权", setupResult.note)] : []),
          ...(res.note ? [st.kvRow("说明", res.note)] : []),
          "",
          `${st.dim("下一步")}  ${next.map((c) => st.cyan(c)).join(st.dim("  ·  "))}`,
        ];
        process.stdout.write(`${lines.join("\n")}\n`);
        return;
      }
      process.stdout.write(
        [
          `hrp plugin computer-use install · ok · v${res.version} · path=${res.installPath} · android=${res.androidReady ? "yes" : "no"}`,
          `upstream: ${res.upstream.name} v${res.upstream.version} (${res.upstream.license}) · ${res.upstream.repoUrl}`,
          ...(res.sha256 ? [`sha256: ${res.sha256}`] : []),
          ...(setupResult ? [`setup: ${setupResult.note}`] : []),
          `next: ${next.join(" | ")}`,
        ].join("\n") + "\n",
      );
      return;
    }

    if (sub === "setup") {
      const setupGate = isInteractiveHumanInstallAllowed();
      if (!setupGate.allowed) {
        exitCliError(
          ctx,
          cmdName,
          "forbidden",
          setupGate.reason || "运行 OpenCU 权限授权与初始化仅限人类交互确认执行",
          EXIT_FAIL,
          ["在桌面/移动端「设置 › 插件中心」打开 OpenCU 详情点击「一键 Setup 并打开系统授权」"],
        );
      }
      const actionArg = positionals[1]?.trim().toLowerCase();
      const setupAction =
        actionArg === "accessibility" ||
        actionArg === "screen_recording" ||
        actionArg === "reveal_app" ||
        actionArg === "agent_desktop" ||
        actionArg === "agent-desktop"
          ? (actionArg === "agent-desktop" ? "agent_desktop" : actionArg)
          : "all";
      const setupRes = await runComputerUseSetup({
        action: setupAction,
        openSettings: true,
        actor: "user",
      });
      const next = [`${cctx.prefix} doctor`, `${cctx.prefix} status`];
      if (wantJson) {
        emitJson(setupRes, { ok: setupRes.ok, next });
        return;
      }
      if (ctx.mode === "human") {
        const st = createStyle(ctx);
        const lines = [
          st.section("OpenCU 权限授权与初始化", setupRes.needsSetup ? "amber" : "emerald", `${setupRes.platform}/${setupRes.arch}`),
          st.kvRow("状态", setupRes.needsSetup ? `${st.dot("warn")} 等待系统权限授权` : `${st.dot("ok")} 权限已全部就绪`),
          st.kvRow("说明", setupRes.note),
          ...(setupRes.command ? [st.kvRow("命令", st.cyan(setupRes.command))] : []),
          "",
          `${st.dim("下一步")}  ${next.map((c) => st.cyan(c)).join(st.dim("  ·  "))}`,
        ];
        process.stdout.write(`${lines.join("\n")}\n`);
        return;
      }
      process.stdout.write(
        [
          `hrp plugin computer-use setup · ${setupRes.needsSetup ? "needs-setup" : "ready"} · ${setupRes.platform}/${setupRes.arch}`,
          `note: ${setupRes.note}`,
          ...(setupRes.command ? [`command: ${setupRes.command}`] : []),
          `next: ${next.join(" | ")}`,
        ].join("\n") + "\n",
      );
      return;
    }

    if (sub === "devices") {
      const res = await getComputerUseDevices();
      const all = [res.host, ...res.android];
      const next = [`${cctx.prefix} status`, `${cctx.prefix} state <app>`];
      if (wantJson) {
        emitJson({ ...res, upstream: resolveLiveCliUpstream() }, { next });
        return;
      }
      if (ctx.mode === "human") {
        const st = createStyle(ctx);
        const lines = [st.section("可操控设备列表", "cyan", `${all.length} 台`)];
        for (const d of all) {
          const dot = d.supported && d.online ? st.dot("ok") : d.online ? st.dot("warn") : st.dot("off");
          lines.push(
            `  ${dot} ${st.cyan(d.id.padEnd(20))} ${st.bold(d.label)}  ${st.dim(`${d.platform}${d.apiLevel ? ` API ${d.apiLevel}` : ""}${d.note ? ` · ${d.note}` : ""}`)}`,
          );
        }
        process.stdout.write(`${lines.join("\n")}\n`);
        return;
      }
      process.stdout.write(
        [
          `hrp plugin computer-use devices · ok · host=1 android=${res.android.length}`,
          formatMarkdownTable(
            ["id", "platform", "online", "supported", "agentDesktop", "note"],
            all.map((d) => [d.id, d.platform, d.online ? "yes" : "no", d.supported ? "yes" : "no", d.agentDesktop ? "yes" : "no", d.note || "-"]),
          ),
          `next: ${next.join(" | ")}`,
        ].join("\n") + "\n",
      );
      return;
    }

    // Action verbs mapped cleanly onto OpenCU MCP tools
    let tool = "";
    let args: Record<string, unknown> = {};
    const scopeOpt = values.scope !== undefined ? parseOptionalNumber(values.scope, "--scope", ctx, cmdName) : undefined;

    if (sub === "desktop") {
      const action = positionals[1] || "status";
      if (action !== "start" && action !== "stop" && action !== "status") {
        exitCliError(ctx, cmdName, "usage", `desktop 仅支持 start|stop|status（收到 "${action}"）`, EXIT_USAGE);
      }
      tool = "agent_desktop";
      args = { action };
    } else if (sub === "apps") {
      tool = "list_apps";
    } else if (sub === "state") {
      const app = positionals[1];
      if (!app) exitCliError(ctx, cmdName, "usage", `用法：${cctx.prefix} state <app> [--screenshot] [--ocr] [--ocr-since <sig>] [--scope <N>]`, EXIT_USAGE);
      tool = "get_app_state";
      args = {
        app,
        ...(values.screenshot ? { includeScreenshot: true } : {}),
        ...(values.ocr ? { includeOCR: true } : {}),
        ...(values["ocr-since"] ? { ocrSinceSignature: values["ocr-since"] } : {}),
        ...(scopeOpt !== undefined ? { scope: scopeOpt } : {}),
        ...(values.wait ? { waitForText: values.wait } : {}),
        ...(values["wait-timeout"] ? { waitTimeoutMs: parseOptionalNumber(values["wait-timeout"], "--wait-timeout", ctx, cmdName) } : {}),
        ...(values["no-diff"] ? { disableDiff: true } : {}),
      };
    } else if (sub === "wait") {
      const app = positionals[1];
      if (!app) exitCliError(ctx, cmdName, "usage", `用法：${cctx.prefix} wait <app> [--until <json|text>] [--region <json>] [--region-changed] [--threshold <N>] [--timeout <ms>]`, EXIT_USAGE);
      tool = "wait_for_change";
      let untilVal: unknown;
      if (values.until !== undefined) {
        const t = values.until.trim();
        untilVal = t.startsWith("{") || t.startsWith("[") ? parseJsonArg(t, "--until", ctx, cmdName) : t;
      }
      const regionVal = values.region !== undefined ? parseJsonArg(values.region, "--region", ctx, cmdName) : undefined;
      args = {
        app,
        ...(untilVal !== undefined ? { until: untilVal } : {}),
        ...(regionVal !== undefined ? { region: regionVal } : {}),
        ...(values["region-changed"] ? { regionChanged: true } : {}),
        ...(values.threshold !== undefined ? { threshold: parseOptionalNumber(values.threshold, "--threshold", ctx, cmdName) } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(values.ocr ? { includeOCR: true } : {}),
        ...(values["ocr-since"] ? { ocrSinceSignature: values["ocr-since"] } : {}),
        ...(values["ocr-target"] ? { ocrTarget: values["ocr-target"] } : {}),
        ...(values.screenshot ? { includeScreenshot: true } : {}),
      };
    } else if (sub === "click") {
      const app = positionals[1];
      if (!app) exitCliError(ctx, cmdName, "usage", `用法：${cctx.prefix} click <app> [<index> | --x <N> --y <N> | --ocr-target <text>]`, EXIT_USAGE);
      tool = "click";
      const idxPos = positionals[2] !== undefined ? parseOptionalNumber(positionals[2], "index", ctx, cmdName) : undefined;
      const x = parseOptionalNumber(values.x, "--x", ctx, cmdName);
      const y = parseOptionalNumber(values.y, "--y", ctx, cmdName);
      args = {
        app,
        ...(idxPos !== undefined ? { element_index: idxPos } : {}),
        ...(x !== undefined && y !== undefined ? { x, y } : {}),
        ...(values["ocr-target"] ? { ocrTarget: values["ocr-target"] } : {}),
        ...(values.button ? { mouse_button: values.button } : {}),
        ...(values.count ? { click_count: parseOptionalNumber(values.count, "--count", ctx, cmdName) } : {}),
        ...(values.key ? { key: values.key } : {}),
        ...(values.duration ? { duration: parseOptionalNumber(values.duration, "--duration", ctx, cmdName) } : {}),
        ...(scopeOpt !== undefined ? { scope: scopeOpt } : {}),
      };
    } else if (sub === "drag") {
      const app = positionals[1];
      if (!app || positionals.length < 6) {
        exitCliError(ctx, cmdName, "usage", `用法：${cctx.prefix} drag <app> <fromX> <fromY> <toX> <toY>`, EXIT_USAGE);
      }
      tool = "drag";
      args = {
        app,
        from_x: parseOptionalNumber(positionals[2], "fromX", ctx, cmdName),
        from_y: parseOptionalNumber(positionals[3], "fromY", ctx, cmdName),
        to_x: parseOptionalNumber(positionals[4], "toX", ctx, cmdName),
        to_y: parseOptionalNumber(positionals[5], "toY", ctx, cmdName),
        ...(scopeOpt !== undefined ? { scope: scopeOpt } : {}),
      };
    } else if (sub === "type") {
      const app = positionals[1];
      const text = positionals.slice(2).join(" ");
      if (!app || !text) exitCliError(ctx, cmdName, "usage", `用法：${cctx.prefix} type <app> <text...>`, EXIT_USAGE);
      tool = "type_text";
      args = { app, text, ...(scopeOpt !== undefined ? { scope: scopeOpt } : {}) };
    } else if (sub === "paste") {
      const app = positionals[1];
      const text = positionals.slice(2).join(" ");
      if (!app || !text) exitCliError(ctx, cmdName, "usage", `用法：${cctx.prefix} paste <app> <text...> [--format text|md|html]`, EXIT_USAGE);
      tool = "paste";
      const fmt = values.format || "text";
      args = { app, text, format: fmt, ...(scopeOpt !== undefined ? { scope: scopeOpt } : {}) };
    } else if (sub === "key") {
      const app = positionals[1];
      const key = positionals[2];
      if (!app || !key) exitCliError(ctx, cmdName, "usage", `用法：${cctx.prefix} key <app> <key> [--duration <s>]`, EXIT_USAGE);
      tool = "press_key";
      args = {
        app,
        key,
        ...(values.duration ? { duration: parseOptionalNumber(values.duration, "--duration", ctx, cmdName) } : {}),
        ...(scopeOpt !== undefined ? { scope: scopeOpt } : {}),
      };
    } else if (sub === "scroll") {
      const app = positionals[1];
      const direction = positionals[2];
      if (!app || !direction) {
        exitCliError(ctx, cmdName, "usage", `用法：${cctx.prefix} scroll <app> <up|down|left|right> [<index> | --x <N> --y <N>]`, EXIT_USAGE);
      }
      tool = "scroll";
      const idxPos = positionals[3] !== undefined ? parseOptionalNumber(positionals[3], "index", ctx, cmdName) : undefined;
      const x = parseOptionalNumber(values.x, "--x", ctx, cmdName);
      const y = parseOptionalNumber(values.y, "--y", ctx, cmdName);
      args = {
        app,
        direction,
        ...(idxPos !== undefined ? { element_index: idxPos } : {}),
        ...(x !== undefined && y !== undefined ? { x, y } : {}),
        ...(values.pages ? { pages: parseOptionalNumber(values.pages, "--pages", ctx, cmdName) } : {}),
        ...(scopeOpt !== undefined ? { scope: scopeOpt } : {}),
      };
    } else if (sub === "set-value") {
      const app = positionals[1];
      const idx = parseOptionalNumber(positionals[2], "index", ctx, cmdName);
      const value = positionals.slice(3).join(" ");
      if (!app || idx === undefined) {
        exitCliError(ctx, cmdName, "usage", `用法：${cctx.prefix} set-value <app> <index> <value...>`, EXIT_USAGE);
      }
      tool = "set_value";
      args = { app, element_index: idx, value, ...(scopeOpt !== undefined ? { scope: scopeOpt } : {}) };
    } else if (sub === "select-text") {
      const app = positionals[1];
      const idx = parseOptionalNumber(positionals[2], "index", ctx, cmdName);
      const text = positionals[3];
      if (!app || idx === undefined || !text) {
        exitCliError(ctx, cmdName, "usage", `用法：${cctx.prefix} select-text <app> <index> <text>`, EXIT_USAGE);
      }
      tool = "select_text";
      args = {
        app,
        element_index: idx,
        text,
        ...(values.prefix ? { prefix: values.prefix } : {}),
        ...(values.suffix ? { suffix: values.suffix } : {}),
        ...(values.type ? { selection_type: values.type } : {}),
        ...(scopeOpt !== undefined ? { scope: scopeOpt } : {}),
      };
    } else if (sub === "secondary") {
      const app = positionals[1];
      const idx = parseOptionalNumber(positionals[2], "index", ctx, cmdName);
      const action = positionals[3];
      if (!app || idx === undefined || !action) {
        exitCliError(ctx, cmdName, "usage", `用法：${cctx.prefix} secondary <app> <index> <action>`, EXIT_USAGE);
      }
      tool = "perform_secondary_action";
      args = { app, element_index: idx, action, ...(scopeOpt !== undefined ? { scope: scopeOpt } : {}) };
    } else if (sub === "activate") {
      const app = positionals[1];
      if (!app) exitCliError(ctx, cmdName, "usage", `用法：${cctx.prefix} activate <app> [--screenshot]`, EXIT_USAGE);
      tool = "activate_app";
      args = {
        app,
        ...(values.screenshot ? { includeScreenshot: true } : {}),
      };
    } else if (sub === "batch") {
      const app = positionals[1];
      const rawActions = values.actions || positionals[2];
      if (!app || !rawActions) {
        exitCliError(ctx, cmdName, "usage", `用法：${cctx.prefix} batch <app> --actions '<json-array>'`, EXIT_USAGE);
      }
      const parsedActions = parseJsonArg(rawActions, "--actions", ctx, cmdName);
      if (!Array.isArray(parsedActions)) {
        exitCliError(ctx, cmdName, "usage", "--actions 必须是 JSON 数组", EXIT_USAGE);
      }
      tool = "run_actions";
      args = {
        app,
        actions: parsedActions,
        ...(values.screenshot ? { includeScreenshot: true } : {}),
        ...(scopeOpt !== undefined ? { scope: scopeOpt } : {}),
        ...(values.wait ? { waitForText: values.wait } : {}),
        ...(values["wait-timeout"] ? { waitTimeoutMs: parseOptionalNumber(values["wait-timeout"], "--wait-timeout", ctx, cmdName) } : {}),
        ...(values["no-diff"] ? { disableDiff: true } : {}),
      };
    } else if (sub === "call") {
      const rawTool = positionals[1];
      if (!rawTool) exitCliError(ctx, cmdName, "usage", `用法：${cctx.prefix} call <tool> [--args '<json>']`, EXIT_USAGE);
      tool = rawTool;
      const rawArgs = values.args || values["json-args"] || positionals[2];
      if (rawArgs) {
        const parsedObj = parseJsonArg(rawArgs, "--args", ctx, cmdName);
        if (!parsedObj || typeof parsedObj !== "object" || Array.isArray(parsedObj)) {
          exitCliError(ctx, cmdName, "usage", "--args 必须是 JSON 对象", EXIT_USAGE);
        }
        args = parsedObj as Record<string, unknown>;
      }
    } else if (sub === "handoff") {
      tool = "handoff";
      args = { ...(values.reason ? { reason: values.reason } : {}) };
    } else if (sub === "close") {
      tool = "close_session";
      args = {};
    } else {
      exitCliError(
        ctx,
        cmdName,
        "usage",
        `unknown computer-use subcommand: ${sub}`,
        EXIT_USAGE,
        [`${cctx.prefix} --help`, `${cctx.prefix} status`],
      );
    }

    // [P0-3] Warn/error clearly when running stateful CLI commands without a live hostd bridge
    // (standalone mode destroys the OpenCU subprocess on CLI exit, losing element indices & virtual desktops).
    if (!hasLiveComputerUseBridge()) {
      const allowStandalone = Boolean(values["allow-standalone"]) || process.env.HERDR_CU_ALLOW_STANDALONE === "1";
      if (STATEFUL_CU_SUBCOMMANDS.has(sub) && !allowStandalone) {
        exitCliError(
          ctx,
          cmdName,
          "bridge_unavailable",
          `未检测到运行中的 hostd 常驻桥 (hostd-cu.json)。有状态 CLI 命令 "${sub}" 在 standalone 模式下退出即销毁 OpenCU 会话、元素索引与虚拟桌面；请先启动 hostd，或改用 ${cctx.prefix} mcp，或传 --allow-standalone 强制单次运行。`,
          EXIT_FAIL,
          ["herdr-pocket hostd (或启动 Atmamis 桌面端)", `${cctx.prefix} mcp`],
        );
      }
      process.stderr.write(
        `[warning] 未检测到 hostd 常驻桥，当前以一次性 standalone 模式运行 "${sub}"；命令退出后会销毁会话状态与虚拟桌面。\n`,
      );
    }

    args = sanitizeComputerUseArgsForTarget(tool, args, target);

    const res = await runComputerUseAct({
      tool,
      args,
      target,
      ...(sessionId ? { sessionId } : {}),
      ...(agentKey ? { agentKey } : {}),
      actor: "agent",
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });

    let savedShotPath: string | undefined;
    if (values["save-as"] && res.screenshotBase64) {
      const outPath = values["save-as"];
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, Buffer.from(res.screenshotBase64, "base64"));
      savedShotPath = outPath;
    }

    if (wantJson) {
      emitJson(
        {
          ...res,
          ...(savedShotPath ? { savedScreenshotPath: savedShotPath } : {}),
          upstream: resolveLiveCliUpstream(),
        },
        {
          ok: res.ok,
          ...(res.ok ? {} : { error: { code: res.errorCode || "cu_error", message: res.errorMessage || "Computer Use action failed" } }),
        },
      );
      if (!res.ok) process.exitCode = EXIT_FAIL;
      return;
    }

    const texts = (res.content ?? [])
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text!);
    if (texts.length > 0) {
      console.log(texts.join("\n"));
    } else {
      console.log(
        `${res.ok ? "ok" : "error"} session=${res.sessionId} platform=${res.platform} mode=${res.mode} ownership=${res.ownership} tool=${res.tool}${res.errorCode ? ` code=${res.errorCode}` : ""}${res.errorMessage ? ` · ${res.errorMessage}` : ""}`,
      );
    }
    if (savedShotPath) {
      console.log(`saved screenshot: ${savedShotPath}`);
    }
    if (!res.ok) process.exitCode = EXIT_FAIL;
  } catch (err) {
    const code = err instanceof ComputerUsePluginError ? err.code : "cu_error";
    const msg = err instanceof Error ? err.message : String(err);
    exitCliError(ctx, cmdName, code, msg, EXIT_FAIL, [`${cctx.prefix} doctor`, `${cctx.prefix} status`]);
  } finally {
    if (usedStandaloneComputerUseEngine() && sub !== "mcp") {
      await shutdownComputerUsePlugin();
    }
  }
}
