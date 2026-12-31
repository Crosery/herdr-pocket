#!/usr/bin/env node
import "./uvThreadpool.ts";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { WebSocket } from "ws";
import { createInterface } from "node:readline/promises";
import { createInterface as createStdioLineReader } from "node:readline";
import type { Readable, Writable } from "node:stream";
import QRCode from "qrcode";
import {
  DIRECT_LOCAL_BOOTSTRAP_FILE,
  HOST_TASKS_MAX_BATCH,
  HOST_TASKS_PATH,
  compareVersions,
  parsePairInput,
  parsePairLink,
  updateCheckDelays,
} from "@herdr-pocket/protocol";
import type {
  Agent,
  Device,
  HostTasksListResponse,
  HostTasksWriteResponse,
  JoinClaim,
  JoinTicket,
  LogEntry,
  LogLevel,
  PairCode,
  PairResponse,
  RpcMethod,
  RpcResult,
  ServerFrame,
  SpaceInfo,
  ToolUpdateJobSnapshot,
  WorkspaceTask,
} from "@herdr-pocket/protocol";
import { CONFIG_DIR, CONFIG_PATH, CONTROL_SOCKET, loadConfig, saveConfig, type HostConfig } from "./config.ts";
import { acquireDaemonLock } from "./daemonLock.ts";
import { Host, HOSTD_VERSION, formatHostdLogLine } from "./host.ts";
import { clipChars, redactLine } from "./logbuf.ts";
import { IS_WINDOWS } from "./platform.ts";
import { lineSplitter } from "./util.ts";
import {
  AGENT_WAIT_DEFAULT_TIMEOUT_MS,
  HRP_POLL_MS,
  READINESS_SCREEN_LINES,
  SPLIT_READY_DEFAULT_TIMEOUT_MS,
  SPLIT_VALID_FLAGS,
  TASKS_ADD_VALID_FLAGS,
  TASKS_BATCH_VALID_FLAGS,
  TASKS_LIST_VALID_FLAGS,
  agentWaitOutcome,
  guideParseError,
  guideUnknownAgentsSubcommand,
  guideUnknownCommand,
  guideUnknownTasksSubcommand,
  isLegacyHostTasksCommitFallback,
  isValidHostTasksListResponse,
  isValidHostTasksWriteResponse,
  newPaneWatch,
  normalizeSplitArgv,
  normalizeTasksArgv,
  observePane,
  paneRecoveryNext,
  parseBatchTasksPayload,
  parseTimeoutSeconds,
  preflightPeerText,
  type CliGuide,
  type PaneWatch,
} from "./hrpAiErgonomics.ts";
import { SERVICE_HELP, control as controlAt, serviceCommand } from "./winservice.ts";
import { UPDATE_HELP, currentRegion, readClientConfig, updateCommand, versionCommand, watchForUpdates } from "@herdr-pocket/update";
import { CONFIG_HELP, configCommand } from "./configcmd.ts";
import { readUpstreamCache, upstreamCheckEnabled, upstreamLine, watchUpstream } from "./upstream.ts";
import { readHookConfig } from "./portal/shims.ts";
import {
  diagnosePortalDependencies,
  withLinuxUserDisplay,
  type OsCaptureDeps,
  type PortalDependencyReport,
} from "./portal/osCapture.ts";
import { AI_BROWSER_SKILL_GUIDE } from "./aiBrowserEngine.ts";
import {
  buildBrowserStandaloneRecoveryHint, decorateBrowserStandaloneJson, enrichBrowserStandaloneError,
  formatBrowserNoSpaceError, formatBrowserStandaloneEphemeralWarning,
} from "./bridgeDiscoveryFile.ts";
import {
  getBrowserStatus, getResidentAiBrowserEngine, isAiBrowserEnabled, runBrowserAct, runBrowserDoctor,
  runBrowserNet, runBrowserScript, setBrowserPluginLogger, shutdownBrowserPluginCdp, usedStandaloneBrowserEngine,
} from "./browserPlugin.ts";
import {
  COMPUTER_USE_VERBS,
  computerUseCli,
  renderComputerUsePluginHome,
} from "./computerUseCli.ts";
import { getComputerUseStatus, isComputerUseEnabled } from "./computerUsePlugin.ts";
import { OPENCU_UPSTREAM } from "./computerUseRuntime.ts";
import {
  EXIT_AUTH,
  EXIT_CODES_SUMMARY,
  EXIT_FAIL,
  EXIT_USAGE,
  createStyle,
  extractLeadingOutputFlags,
  extractOutputFlags,
  formatMarkdownTable,
  padEndDisplay,
  printJsonEnvelope,
  resolveOutputContext,
  type OutputContext,
  type OutputModeFlags,
  type PillTone,
} from "./cliStyle.ts";
import {
  HRP_SKILL_NAME,
  getHrpSkillStatus,
  installHrpSkill,
  renderHrpSkillBundle,
  syncHrpSkill,
  uninstallHrpSkill,
} from "./hrpSkill.ts";
import { selfHintFromEnv } from "./sessionBinding.ts";
import { PEERS_INTENT, renderPeerSummary, renderWhere } from "./peerDiscovery.ts";
import {
  filterAndMergeDualLogs,
  formatDualLogsAi,
  formatDualLogsHuman,
  mapRelayLogEntry,
  parseLogLevel,
  parseLogLimit,
  parseLogSide,
  parseSinceCutoff,
  readLocalDualLogs,
  type DualLogEntry,
} from "./dualLogs.ts";
import {
  PEER_INTERRUPT_POLL_INTERVAL_MS,
  PEER_INTERRUPT_SETTLE_POLLS,
  resolvePeerDeliveryFlags,
} from "./peers.ts";
import { MAX_SPLIT_PANES, ONE_PANE, SPATIAL_ERROR_CODES, SpatialControlError, THREAD_READ_MIN_BYTES, THREAD_READ_RESULT_MAX_BYTES, encodeThreadPointer, isThreadPointer, parseGridSpec, type SpatialTabLayout, type ThreadReadResult } from "./spatialLayout.ts";
import { itemGovernanceCommand } from "./cliItemGovernance.ts";
import { deliverCommand } from "./cliDeliver.ts";
import { brandHelpPayload, formatBrandedFailText, formatBrandedGuideLines, formatCliCommand, formatCliGuide, formatCliList, resolveCliBrand, writeBrandedLines } from "./cliBrand.ts";

const activeBrand = () => resolveCliBrand();

// ---------------------------------------------------------------------------
// Command & Plugin Registry (self-describing tree for help & capabilities)
// ---------------------------------------------------------------------------

interface CommandMeta {
  id: string;
  group: "core" | "manage" | "plugin";
  usage: string;
  kind: "read" | "write";
  summary: string;
  extra?: string;
  verb?: string;
  targetKind?: string;
  defaultScope?: string;
  example?: string;
}

const SPATIAL_INTENT_LINE =
  "Where am I? hrp where · Split this tab: hrp split --panes N · Arrange existing panes: hrp tab rebalance · Read a peer: hrp agents read <pointer>";

const SPATIAL_INTENT_SPECS = [
  {
    id: "where",
    verb: "where",
    intent: "Where am I?",
    targetKind: "bound-tab",
    defaultScope: "caller-bound-tab",
    kind: "read" as const,
    usage: "hrp where [--json|--ai|--human]",
    example: "hrp where",
    summary: "Inspect your bound device/space/tab/pane, visible pane count, ASCII 2D grid, and peers with thread pointers (never follows desktop focus).",
    aliases: ["hrp whoami", "hrp agents self"],
  },
  {
    id: "split",
    verb: "split",
    intent: "Split this tab",
    targetKind: "bound-tab",
    defaultScope: "caller-bound-tab",
    kind: "write" as const,
    usage: "hrp split [--panes TOTAL] [--harness self|ID|shell] [--grid COLSxROWS] [--dry-run] [--request-id ID] [--wait-ready] [--task TEXT] [--timeout S]",
    example: "hrp split --panes 4",
    summary: "TOTAL includes existing panes; new panes default to shells. Adds panes in your bound tab and rebalances all panes to exact 1/N equal area.",
    aliases: [],
  },
  {
    id: "tab.rebalance",
    verb: "tab rebalance",
    intent: "Arrange existing panes",
    targetKind: "bound-tab",
    defaultScope: "caller-bound-tab",
    kind: "write" as const,
    usage: "hrp tab rebalance [--grid COLSxROWS] [--dry-run] [--request-id ID]",
    example: "hrp tab rebalance --grid 3x2",
    summary: "Rearrange existing panes in your bound tab into an exact 1/N equal-area grid (COLSxROWS = columns × rows; creates or closes 0 panes).",
    aliases: ["hrp rebalance"],
  },
  {
    id: "agents.read",
    verb: "agents read",
    intent: "Read a peer",
    targetKind: "agent-or-thread-pointer",
    defaultScope: "target-agent",
    kind: "read" as const,
    usage: "hrp agents read TARGET [--view terminal|thread] [--lines N] [--max-bytes B] [--before CURSOR]",
    example: "hrp agents read <thread-pointer>",
    summary: "Bare <device>/<agent> reads terminal tail (--lines 80); <thread-pointer> or --view thread reads completed conversation (<=30,000 UTF-8 bytes) without contacting or waking the peer.",
    aliases: [],
  },
  PEERS_INTENT,
] as const;

const COMMAND_CATALOG: readonly CommandMeta[] = [
  { id: "home", group: "core", usage: "hrp", kind: "read", summary: "总览：连接状态、设备/Agent/插件摘要与快捷命令" },
  { id: "status", group: "core", usage: "hrp status", kind: "read", summary: "查看登录、Relay、Daemon、上游工具与插件状态" },
  { id: "up", group: "core", usage: "hrp up [<link>] [--server <url>]", kind: "write", summary: "一步注册并保持本机在线" },
  { id: "login", group: "core", usage: "hrp login [<link>] [--code <C>]", kind: "write", summary: "仅注册本机设备凭据" },
  { id: "run", group: "core", usage: "hrp run [--read-only]", kind: "write", summary: "前台运行本机守护进程" },
  { id: "pair", group: "core", usage: "hrp pair [--kind host|viewer]", kind: "write", summary: "生成一次性二维码/邀请码（别名 invite）" },
  { id: "service", group: "core", usage: "hrp service <subcmd>", kind: "write", summary: "Windows 后台服务管理", extra: "install start stop status remove" },
  { id: "config", group: "core", usage: "hrp config <subcmd>", kind: "write", summary: "管理共享 config.json", extra: "show get set unset edit keys path" },
  { id: "update", group: "core", usage: "hrp update [opts]", kind: "write", summary: "更新本机或远程主机", extra: "--check --host --all-hosts" },
  { id: "version", group: "core", usage: "hrp version [--check]", kind: "read", summary: "打印版本号并可选检查新版本" },
  { id: "logs", group: "core", usage: "hrp logs [opts]", kind: "read", summary: "双端日志关联分析（Desktop + hostd + Relay）", extra: "--side --since --limit --kind --level -f" },
  { id: "devices", group: "manage", usage: "hrp devices [list]", kind: "read", summary: "列出已配对设备与在线状态" },
  { id: "spaces", group: "manage", usage: "hrp spaces [list|show <id>]", kind: "read", summary: "列出或查看在线主机的工作空间" },
  {
    id: "where",
    group: "manage",
    usage: "hrp where",
    kind: "read",
    summary: "定位绑定 Tab 空间布局、自身坐标、ASCII 地图与同组同事",
    extra: "whoami / agents self",
    verb: "where",
    targetKind: "bound-tab",
    defaultScope: "caller-bound-tab",
    example: "hrp where",
  },
  { ...PEERS_INTENT, group: "manage" },
  {
    id: "split",
    group: "manage",
    usage: "hrp split [--panes TOTAL] [--harness self|ID|shell] [--grid COLSxROWS]",
    kind: "write",
    summary: "在当前绑定 Tab 内等分新增分屏（省略 --panes 默认 +1；TOTAL 含现有窗格；self=自身 harness，默认空 shell；自动等面积网格如 4→2×2、5→3+2）",
    extra: "--dry-run --request-id --wait-ready --task --timeout",
    verb: "split",
    targetKind: "bound-tab",
    defaultScope: "caller-bound-tab",
    example: "hrp split --panes 4 --harness self",
  },
  {
    id: "tab.rebalance",
    group: "manage",
    usage: "hrp tab rebalance [--grid COLSxROWS]",
    kind: "write",
    summary: "仅重排当前绑定 Tab 现有分屏为等面积网格（不增删；省略 --grid 自动等面积如 4→2×2、5→3+2；别名 hrp rebalance）",
    extra: "--dry-run --request-id",
    verb: "tab rebalance",
    targetKind: "bound-tab",
    defaultScope: "caller-bound-tab",
    example: "hrp tab rebalance --grid 3x2",
  },
  {
    id: "agents.read",
    group: "manage",
    usage: "hrp agents read <target|thread-pointer> [--view terminal|thread]",
    kind: "read",
    summary: "只读查看同事终端或对话记录（传入 thread: 指针自动进只读 thread 视图，不打扰/不唤醒对方）",
    extra: "--lines N --max-bytes B --before CURSOR",
    verb: "agents read",
    targetKind: "agent-or-thread-pointer",
    defaultScope: "target-agent",
    example: "hrp agents read <thread-pointer>",
  },
  { id: "tasks", group: "manage", usage: "hrp tasks [list|add|batch]", kind: "write", summary: "查看、创建或批量导入日历任务（alias: hrp task；直连 /v1/host/tasks，秒级同步到桌面/手机日历）", extra: "list add batch --date --time --priority --goal --notes --wake --file", verb: "tasks", targetKind: "relay-tasks", defaultScope: "host-tasks", example: "hrp tasks add '<title>' --date 2026-12-15 --time 09:30-10:30 --priority p0" },
  { id: "item", group: "manage", usage: "hrp item <audit|verdict|merge> <item-id>", kind: "write", summary: "跨引擎确定性治理审计、服务端验票与快进合入锁", extra: "audit verdict issue verify merge --status --evidence --source --json --ai", verb: "item", targetKind: "governance-item", defaultScope: "local-repo", example: "hrp item audit TICK-1 --json" },
  { id: "deliver", group: "manage", usage: "hrp deliver <file|photo|card|list> ...", kind: "write", summary: "向当前对话交付文件卡、图片卡或沙箱交互微组件（轻量元数据，不污染模型上下文）", extra: "file photo card list --title --caption --html-file --stdin --height --no-prompt --session --json --ai", verb: "deliver", targetKind: "chat-deliverable", defaultScope: "current-session", example: "hrp deliver file ./report.pdf --title '验收报告'" },
  {
    id: "agents",
    group: "manage",
    usage: "hrp agents [subcmd]",
    kind: "write",
    summary: "查看或操控跨主机 Agent（list/self/find/tell/reply/receipt/wait/send/keys/stop）",
    extra: "list self find tell reply receipt wait read send keys stop",
    verb: "agents",
    targetKind: "agent-or-thread-pointer",
    defaultScope: "target-agent",
    example: "hrp agents tell <target> --interrupt --wait",
  },
  { id: "capabilities", group: "manage", usage: "hrp capabilities", kind: "read", summary: "面向 AI 的结构化能力与命令树" },
  { id: "doctor", group: "manage", usage: "hrp doctor [--json]", kind: "read", summary: "检查 Linux X11/Wayland 远控抓屏与输入依赖（同 hrp portal doctor）" },
  { id: "portal", group: "manage", usage: "hrp portal doctor [--json]", kind: "read", summary: "远控抓屏与输入环境诊断（xdotool/wmctrl/maim/import/ffmpeg/ydotool/wlrctl）" },
  { id: "skill", group: "manage", usage: "hrp skill <subcmd>", kind: "write", summary: "按需管理动态索引 Skill（SKILL.md + reference/*.md）", extra: "show status install sync uninstall" },
  { id: "plugin.list", group: "plugin", usage: "hrp plugin list", kind: "read", summary: "列出已注册功能插件、状态与前缀" },
  {
    id: "plugin.browser",
    group: "plugin",
    usage: "hrp plugin browser <cmd>",
    kind: "write",
    summary: "AI 浏览器插件（别名 hrp browser）",
    extra: "skill doctor status open snapshot click net run handoff finish",
  },
  {
    id: "plugin.computer-use",
    group: "plugin",
    usage: "hrp plugin computer-use <cmd>",
    kind: "write",
    summary: "跨端桌面与 Android 操控插件（OpenCU · 别名 hrp cu）",
    extra: "doctor install devices desktop state click type paste key batch mcp",
  },
];

interface RegisteredPluginSpec {
  id: string;
  cliName: string;
  prefix: string;
  aliases: string[];
  configKey: string;
  summary: string;
  verbs: string[];
  upstream?: typeof OPENCU_UPSTREAM;
}

const REGISTERED_PLUGINS: readonly RegisteredPluginSpec[] = [
  {
    id: "ai-browser",
    cliName: "browser",
    prefix: "hrp plugin browser",
    aliases: ["hrp browser", "herdr-pocket browser"],
    configKey: "plugins.aiBrowser",
    summary: "跨平台内置 Chromium CDP 浏览器，支持快照、操作流、人工接管与接口抓包",
    verbs: [
      "skill",
      "doctor",
      "status",
      "open",
      "navigate",
      "snapshot",
      "click",
      "fill",
      "type",
      "select",
      "press",
      "wait",
      "verify",
      "net",
      "run",
      "screenshot",
      "tabs",
      "handoff",
      "finish",
    ],
  },
  {
    id: "computer-use",
    cliName: "computer-use",
    prefix: "hrp plugin computer-use",
    aliases: ["hrp cu", "herdr-pocket cu"],
    configKey: "plugins.computerUse",
    summary: "基于 Daily-AC/opencu (MIT) 的跨平台桌面与 Android 应用操控插件，支持后台控制、虚拟桌面与 MCP 代理",
    verbs: [...COMPUTER_USE_VERBS],
    upstream: OPENCU_UPSTREAM,
  },
];

interface PluginStatusItem extends RegisteredPluginSpec {
  enabled: boolean;
  ready: boolean;
  backend: string;
  resident: boolean;
  spacesCount: number;
  chromePath?: string;
}

async function inspectRegisteredPlugins(): Promise<PluginStatusItem[]> {
  const out: PluginStatusItem[] = [];
  for (const spec of REGISTERED_PLUGINS) {
    if (spec.id === "ai-browser") {
      const enabled = isAiBrowserEnabled();
      if (!enabled) {
        out.push({
          ...spec,
          enabled: false,
          ready: false,
          backend: "none",
          resident: false,
          spacesCount: 0,
        });
        continue;
      }
      const st: RpcResult<"browser.status"> = await getBrowserStatus().catch(() => ({
        enabled: true,
        backend: "none" as const,
        spaces: [],
        resident: false,
      }));
      out.push({
        ...spec,
        enabled: st.enabled,
        ready: st.enabled && st.backend !== "none",
        backend: st.backend,
        resident: Boolean(st.resident),
        spacesCount: st.spaces.length,
        ...(st.chromePath ? { chromePath: st.chromePath } : {}),
      });
    } else if (spec.id === "computer-use") {
      const enabled = isComputerUseEnabled();
      const st = await getComputerUseStatus().catch(() => null);
      out.push({
        ...spec,
        enabled,
        ready: Boolean(enabled && st?.installed),
        backend: st?.installed ? `opencu/${st.source ?? "managed"}` : "none",
        resident: Boolean(st?.installed),
        spacesCount: st?.sessions.length ?? 0,
      });
    }
  }
  return out;
}

function shortServerHost(server: string | undefined): string {
  if (!server) return "-";
  try {
    return new URL(server).host;
  } catch {
    return server;
  }
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const { flags: leadingFlags, rest: args } = extractLeadingOutputFlags(process.argv.slice(2));
  const [cmd, ...rest] = args;

  switch (cmd) {
    case undefined:
      return homeOverview(leadingFlags);
    case "help":
    case "-h":
    case "--help":
      return helpCommand(rest, leadingFlags);
    case "-V":
    case "--version": {
      const { flags } = extractOutputFlags(rest, leadingFlags);
      const brand = activeBrand();
      if (flags.json) printJsonEnvelope("version", { version: HOSTD_VERSION, bin: brand.bin, aliases: [...brand.aliases] });
      else console.log(HOSTD_VERSION);
      return;
    }
    case "login":
      return login(rest);
    case "up":
      return up(rest);
    case "invite":
    case "pair":
      return pair(rest);
    case "run":
      return runDaemon(rest);
    case "status":
      return statusCommand(rest, leadingFlags);
    case "service":
      return serviceCommand(rest);
    case "devices":
      return devicesCommand(rest, leadingFlags);
    case "spaces":
      return spacesCommand(rest, leadingFlags);
    case "tasks":
    case "task":
      return tasksCommand(rest, leadingFlags);
    case "item":
      return itemGovernanceCommand(rest, leadingFlags);
    case "deliver":
      return deliverCommand(rest, leadingFlags, (req) => control({ op: "deliver", hint: selfHintFromEnv(), ...req }) as Promise<any>);
    case "peers": {
      const { flags, rest: args } = extractOutputFlags(rest, leadingFlags);
      const ctx = resolveOutputContext(flags);
      if (hasHelpFlag(args)) return helpCommand(["peers"], flags);
      if (args.length) failCtx(ctx, "peers", "usage", PEERS_INTENT.usage, EXIT_USAGE);
      const data = await callLocalPeerControl(ctx, "peers", "peers", {});
      if (ctx.mode === "json") return printJsonEnvelope("peers", data);
      const text = renderPeerSummary(data);
      if (text) process.stdout.write(text);
      return;
    }
    case "where":
      return peerCommand("where", rest, leadingFlags);
    case "whoami":
      return peerCommand("where", rest, leadingFlags, "whoami");
    case "split":
      return splitCommand(rest, leadingFlags);
    case "tab":
      return tabCommand(rest, leadingFlags);
    case "rebalance":
      return rebalanceCommand(rest, leadingFlags, "rebalance");
    case "agents":
      return agentsCommand(rest, leadingFlags);
    case "read":
    case "send":
    case "keys":
      return talk(cmd, rest, leadingFlags);
    case "logs":
      return logs(rest, leadingFlags);
    case "open":
      return openPortalCli(rest);
    case "portal":
      return portalCli(rest, leadingFlags);
    case "doctor":
      return portalDoctorCommand(rest, leadingFlags, "doctor");
    case "plugin":
    case "plugins":
      return pluginCli(rest, leadingFlags);
    case "browser":
      return browserCli(rest, {
        prefix: activeBrand().bin === "atma" ? "atma browser" : "herdr-pocket browser",
        leadingFlags,
        viaPluginNamespace: false,
      });
    case "cu":
      return computerUseCli(rest, {
        prefix: `${activeBrand().bin} cu`,
        leadingFlags,
        viaPluginNamespace: false,
      });
    case "capabilities":
      return capabilitiesCommand(rest, leadingFlags);
    case "skill":
      return skillCli(rest, leadingFlags);
    case "config":
      return configCommand(leadingFlags.json && !rest.includes("--json") ? [...rest, "--json"] : rest, reportToRelay);
    case "version": {
      const { flags, rest: cleanRest } = extractOutputFlags(rest, leadingFlags);
      const brand = activeBrand();
      if (flags.json && !cleanRest.includes("--check")) {
        printJsonEnvelope("version", { version: HOSTD_VERSION, bin: brand.bin, aliases: [...brand.aliases] });
        return;
      }
      return versionCommand(cleanRest, { service: "host", bin: brand.bin });
    }
    case "update":
      return updateCli(rest);
    default: {
      const ctx = resolveOutputContext(extractOutputFlags(rest, leadingFlags).flags);
      failGuide(ctx, cmd, guideUnknownCommand(cmd), EXIT_USAGE, { changed: false });
    }
  }
}

// ---------------------------------------------------------------------------
// Home overview & Help (xcu-inspired TTY + concise AI + strict JSON)
// ---------------------------------------------------------------------------

async function homeOverview(leadingFlags: OutputModeFlags): Promise<void> {
  const ctx = resolveOutputContext(leadingFlags);
  const brand = activeBrand();
  const cfg = loadConfig();
  const daemon = await control({ op: "state" }, 1200).catch(() => null);
  const clientCfg = readClientConfig();
  const aiBrowserOn = Boolean(clientCfg.config.plugins?.aiBrowser);
  const computerUseOn = Boolean(clientCfg.config.plugins?.computerUse);
  const skillSt = getHrpSkillStatus();

  const devicesList: Device[] = Array.isArray(daemon?.devices) ? (daemon.devices as Device[]) : [];
  const agentsList: Agent[] = Array.isArray(daemon?.agents) ? (daemon.agents as Agent[]) : [];
  const onlineDevices = devicesList.filter((d) => d.online).length;
  const activeAgents = agentsList.filter((a) => !a.isShell).length;

  const data = {
    version: HOSTD_VERSION,
    bin: brand.bin,
    aliases: [...brand.aliases],
    configured: Boolean(cfg),
    device: cfg ? { id: cfg.deviceId, name: cfg.name } : null,
    server: cfg?.server ?? null,
    daemon: daemon
      ? { running: true, connected: Boolean(daemon.connected), localAgents: Number(daemon.local ?? 0), sources: daemon.sources ?? [] }
      : { running: false, connected: false, localAgents: 0, sources: [] },
    counts: { devices: devicesList.length, onlineDevices, agents: activeAgents, totalTerminals: agentsList.length },
    plugins: [
      { id: "ai-browser", prefix: formatCliCommand("hrp plugin browser", brand.bin), enabled: aiBrowserOn },
      { id: "computer-use", prefix: formatCliCommand("hrp plugin computer-use", brand.bin), enabled: computerUseOn, upstream: OPENCU_UPSTREAM },
    ],
    skill: { name: skillSt.name, lines: skillSt.lines, installedCount: skillSt.installedCount, referenceFiles: skillSt.referenceFiles, indexedPlugins: skillSt.indexedPlugins },
    exitCodes: { ok: 0, fail: 1, usage: 2, auth: 4 },
  };

  const next = formatCliList(
    cfg
      ? ["hrp status", "hrp devices", "hrp spaces", "hrp agents", "hrp plugin list", "hrp --help"]
      : ["hrp up --server <relay-url>", "hrp plugin list", "hrp --help"],
    brand.bin,
  )!;

  if (ctx.mode === "json") {
    printJsonEnvelope("home", data, { next });
    return;
  }

  if (ctx.mode === "ai") {
    const conn = !cfg
      ? "unconfigured"
      : daemon?.connected
        ? "connected"
        : daemon
          ? "reconnecting"
          : "daemon-stopped";
    const lines = [
      `${brand.bin} v${HOSTD_VERSION} · home · ${conn}`,
      `device=${cfg ? `${cfg.name}(${cfg.deviceId})` : "-"} relay=${shortServerHost(cfg?.server)} daemon=${daemon ? (daemon.connected ? "connected" : "reconnecting") : "stopped"}`,
      `counts devices=${onlineDevices}/${devicesList.length} agents=${activeAgents} plugins=ai-browser:${aiBrowserOn ? "on" : "off"},computer-use:${computerUseOn ? "on" : "off"} skill=${skillSt.installedCount}/${skillSt.targets.length}`,
      "",
      formatMarkdownTable(
        ["command", "purpose"],
        [
          ["hrp status", "Relay / daemon / plugin health"],
          ["hrp devices", "List paired devices"],
          ["hrp spaces", "List workspaces across online hosts"],
          ["hrp agents", "List/read/send/keys/stop agents"],
          ["hrp plugin list", "List functional plugins (hrp plugin browser ...)"],
          ["hrp capabilities --json", "Machine-readable command tree"],
          ["hrp skill status", "Inspect optional hrp Agent Skill"],
        ],
      ),
      `exit_codes: ${EXIT_CODES_SUMMARY}`,
      `next: ${next.slice(0, 4).join(" | ")}`,
    ];
    writeBrandedLines(lines, brand.bin);
    return;
  }

  const st = createStyle(ctx);
  const sub = cfg
    ? `${st.bold(brand.productTitle)} · 多端 Agent 控制台   ${st.dim(`v${HOSTD_VERSION} · ${cfg.name} · ${shortServerHost(cfg.server)}`)}`
    : `${st.bold(brand.productTitle)} · 多端 Agent 控制台   ${st.dim(`v${HOSTD_VERSION}`)} · ${st.amber("未登录")}`;

  const daemonLabel = !cfg
    ? `${st.dot("warn")} 未配置 ${st.dim("(运行 hrp up --server <url>)")}`
    : daemon?.connected
      ? `${st.dot("ok")} 运行中 · 已连接 ${st.dim(`(${onlineDevices}/${devicesList.length} 设备在线 · ${activeAgents} Agent)`)}`
      : daemon
        ? `${st.dot("warn")} 运行中 · 重连中`
        : `${st.dot("off")} 未运行 ${st.dim("(运行 hrp run 或 hrp up)")}`;

  const aiBrowserLabel = aiBrowserOn
    ? `${st.dot("ok")} ai-browser ${st.cyan("hrp plugin browser")} ${st.dim("已启用")}`
    : `${st.dot("off")} ai-browser ${st.cyan("hrp plugin browser")} ${st.dim("未启用")}`;
  const cuLabel = computerUseOn
    ? `${st.dot("ok")} computer-use ${st.cyan("hrp cu")} ${st.dim("已启用")}`
    : `${st.dot("off")} computer-use ${st.cyan("hrp cu")} ${st.dim("未启用")}`;
  const pluginLabel = `${aiBrowserLabel}   ${cuLabel}`;

  const skillLabel =
    skillSt.installedCount > 0
      ? `${st.dot("ok")} 已安装 (${skillSt.installedCount}/${skillSt.targets.length} 端 · ${skillSt.lines} 行)`
      : `${st.dot("off")} 未安装 ${st.dim("(可选 · hrp skill install)")}`;

  const lines = [
    st.banner(),
    sub,
    "",
    st.section("状态", "cyan"),
    st.kvRow("连接", daemonLabel),
    st.kvRow("插件", pluginLabel),
    st.kvRow("Skill", skillLabel),
    "",
    st.section("常用", "violet", "6 个入口"),
    st.cmdRow("hrp status", "连接、Relay、Daemon 与插件健康"),
    st.cmdRow("hrp devices", "查看已配对设备与在线状态"),
    st.cmdRow("hrp spaces", "查看跨主机工作空间"),
    st.cmdRow("hrp agents", "查看 / 读取 / 发送 / 停止 Agent"),
    st.cmdRow("hrp plugin list", "查看已注册插件（如 hrp plugin browser）"),
    st.cmdRow("hrp --help", "全部命令与参数说明"),
    "",
    `${st.dim("模式")}  ${st.cyan("--json")} 机器可读 · ${st.cyan("--ai")} 给 Agent · ${st.cyan("--human")} 彩色   ${st.dim(`退出码 ${EXIT_CODES_SUMMARY}`)}`,
  ];
  writeBrandedLines(lines, brand.bin);
}

async function helpCommand(argv: string[], leadingFlags: OutputModeFlags): Promise<void> {
  const { flags, rest } = extractOutputFlags(argv, leadingFlags);
  const ctx = resolveOutputContext(flags);
  const brand = activeBrand();
  const topic = rest[0]?.trim().toLowerCase();

  if (topic === "peers") {
    if (ctx.mode === "json") return printJsonEnvelope("peers help", brandHelpPayload(PEERS_INTENT, brand.bin));
    console.log(formatCliCommand(`${PEERS_INTENT.usage} — ${PEERS_INTENT.summary}`, brand.bin));
    return;
  }
  if (topic === "where" || topic === "whoami") { printWhereHelp(ctx); return; }
  if (topic === "split") { printSplitHelp(ctx); return; }
  if (topic === "tab" || topic === "rebalance") { printTabRebalanceHelp(ctx); return; }
  if (topic === "agents") {
    if (rest[1]?.trim().toLowerCase() === "read") { printAgentsReadHelp(ctx); return; }
    printAgentsHelp(ctx);
    return;
  }
  if (topic === "browser") {
    await renderBrowserPluginHome(ctx, { prefix: `${brand.bin} plugin browser`, leadingFlags: flags, viaPluginNamespace: true }, { isHelp: true, subcommand: rest[1] });
    return;
  }
  if (topic === "computer-use" || topic === "cu") {
    await renderComputerUsePluginHome(ctx, { prefix: `${brand.bin} plugin computer-use`, leadingFlags: flags, viaPluginNamespace: true }, { isHelp: true, subcommand: rest[1] });
    return;
  }
  if (topic === "tasks" || topic === "task") { printTasksHelp(ctx); return; }
  if (topic === "item") return itemGovernanceCommand(["help"], flags);
  if (topic === "deliver") return deliverCommand(["help"], flags, async () => ({ ok: false }));
  if (topic === "logs") { printLogsHelp(ctx); return; }
  if (topic === "plugin" || topic === "plugins") { printPluginHelp(ctx); return; }
  if (topic === "skill") { printSkillHelp(ctx); return; }
  if (topic === "config") { console.log(formatCliCommand(`hrp config — shared settings file (config.json)\n\n${CONFIG_HELP}`, brand.bin)); return; }
  if (topic === "service") { console.log(formatCliCommand(`hrp service — Windows background supervisor\n\n${SERVICE_HELP}`, brand.bin)); return; }
  if (topic === "update") {
    console.log(formatCliCommand(`hrp update — local & remote host upgrades\n\n${UPDATE_HELP}\n  update --host <name|id> [--no-wait]\n  update --all-hosts [--no-wait]`, brand.bin));
    return;
  }

  const core = COMMAND_CATALOG.filter((c) => c.group === "core");
  const manage = COMMAND_CATALOG.filter((c) => c.group === "manage");
  const plugin = COMMAND_CATALOG.filter((c) => c.group === "plugin");

  if (ctx.mode === "json") {
    printJsonEnvelope(
      "help",
      {
        version: HOSTD_VERSION,
        bin: brand.bin,
        aliases: [...brand.aliases],
        intents: brandHelpPayload(SPATIAL_INTENT_SPECS, brand.bin),
        modes: ["json", "ai", "human"],
        exitCodes: { ok: 0, fail: 1, usage: 2, auth: 4 },
        sections: brandHelpPayload({ core, manage, plugin }, brand.bin),
      },
      { next: formatCliList(["hrp where", "hrp split --panes 4 --dry-run", "hrp tab rebalance --dry-run", "hrp capabilities --json"], brand.bin) },
    );
    return;
  }

  if (ctx.mode === "ai") {
    const cfg = loadConfig();
    const aliasText = brand.bin === "hrp" ? "herdr-pocket,atma" : brand.aliases.join(",");
    const lines = [
      `${brand.bin} v${HOSTD_VERSION} · help · ${COMMAND_CATALOG.length} commands`,
      SPATIAL_INTENT_LINE,
      `device=${cfg ? `${cfg.name}(${cfg.deviceId})` : "-"} relay=${shortServerHost(cfg?.server)} alias=${aliasText}`,
      `modes: --json envelope | --ai markdown (default non-TTY) | --human color TTY`,
      `exit_codes: ${EXIT_CODES_SUMMARY}`,
      "",
      formatMarkdownTable(["group", "command", "kind", "summary"], COMMAND_CATALOG.map((c) => [c.group, c.usage, c.kind, c.summary])),
      "",
      "plugin_prefix: hrp plugin <id> <verb> (e.g. hrp plugin browser open|snapshot|click|net|handoff|finish; alias: hrp browser)",
      "next: hrp where | hrp help split | hrp help tab | hrp help agents read | hrp capabilities --json",
    ];
    writeBrandedLines(lines, brand.bin);
    return;
  }

  const st = createStyle(ctx);
  const cfg = loadConfig();
  const identity = cfg
    ? `${st.dim(`v${HOSTD_VERSION} · ${cfg.name} · ${shortServerHost(cfg.server)}`)}`
    : `${st.dim(`v${HOSTD_VERSION}`)} · ${st.amber("未登录")}`;

  const lines = [
    st.banner(),
    `${st.bold(brand.productTitle)} · 一个命令管多端 Agent 与插件   ${identity}`,
    `${st.dim("快捷意图")}  ${SPATIAL_INTENT_LINE}`,
    "",
    `${st.dim("用法")}  ${st.cyan("hrp <命令> [参数]")}   ${st.dim("--json 机器可读 · --ai 给 Agent · --human 彩色")}`,
    "",
    st.section("核心", "cyan", `${core.length}`),
    ...core.map((c) => st.cmdRow(c.usage, c.summary, c.extra, 34)),
    "",
    st.section("管理", "violet", `${manage.length}`),
    ...manage.map((c) => st.cmdRow(c.usage, c.summary, c.extra, 34)),
    "",
    st.section("插件", "emerald", `${plugin.length} · 统一前缀 hrp plugin <name>`),
    ...plugin.map((c) => st.cmdRow(c.usage, c.summary, c.extra, 34)),
    "",
    `${st.dim("退出码")}  ${EXIT_CODES_SUMMARY}   ${st.dim("兼容别名")} ${st.cyan(brand.aliases.join(" / "))}   ${st.dim("详细子帮助: hrp help where|split|tab|agents|browser|plugin|skill|logs|config")}`,
  ];
  writeBrandedLines(lines, brand.bin);
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

/** An invite link (https://<server>/p/<CODE>, or the app's herdrpocket:// form) given as an argument or as --code. */
function inviteFrom(positional: string | undefined, code: string | undefined): { server: string; code: string } | undefined {
  const text = positional ?? (code && code.includes("://") ? code : undefined);
  if (!text) return undefined;
  const link = parsePairLink(text);
  if (!link) fail(`not an invite link: ${text}\nIt looks like https://pocket.example.com/p/MEOW-4821.`);
  return link;
}

const LOGIN_OPTIONS = { server: { type: "string" }, code: { type: "string" }, name: { type: "string" } } as const;

async function login(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: LOGIN_OPTIONS });
  const invite = inviteFrom(positionals[0], values.code);
  // Logging in again on the same relay hands over the old token, so the relay replaces
  // this computer's registration instead of adding a second one.
  const previous = loadConfig();
  const server = normalizeServer(values.server) ?? normalizeServer(invite?.server) ?? previous?.server;
  if (!server) fail("--server <your relay address> is required the first time, e.g. --server pocket.example.com");
  const name = values.name ?? hostname().replace(/\.local$/, "");
  const prevToken = previous?.server === server ? previous.token : undefined;
  let code = invite?.code ?? values.code;
  const admin = process.env.POCKET_ADMIN_TOKEN;
  if (!code && admin) {
    code = (await http<PairCode>(server, "/v1/pair/codes", { token: admin, body: { kind: "host", ttlSec: 120 } })).code;
  }
  // A relay with no devices has nobody to approve a scan: the first device uses its setup code.
  if (!code && (await deviceCount(server)) === 0) code = await askSetupCode(server);
  const r = code
    ? await http<PairResponse>(server, "/v1/pair", { token: prevToken, body: { code, name, kind: "host", platform: platform() } })
    : await joinByScan(server, name, prevToken);
  const cfg: HostConfig = { server, token: r.token, deviceId: r.device.id, name: r.device.name };
  saveConfig(cfg);
  // Fallback for a relay that predates takeover on re-pairing.
  if (previous && previous.server === server && previous.deviceId && previous.deviceId !== cfg.deviceId) {
    await http(server, `/v1/devices/${encodeURIComponent(previous.deviceId)}`, { token: cfg.token, method: "DELETE" }).catch(() => undefined);
  }
  console.log(`✓ "${cfg.name}" is registered (${cfg.deviceId}). Token saved to ${CONFIG_PATH}`);
  if (process.argv[2] !== "up") console.log("  Next: `hrp run` to bring it online, `hrp pair` to invite a phone or another computer.");
}

/** Accepts "pocket.example.com" as well as a full URL. */
function normalizeServer(input: string | undefined): string | undefined {
  const s = input?.trim().replace(/\/+$/, "");
  if (!s) return undefined;
  return /^https?:\/\//i.test(s) ? s : `https://${s}`;
}

/** Devices on the relay; null when it cannot be asked. */
async function deviceCount(server: string): Promise<number | null> {
  try {
    return (await http<{ devices?: number }>(server, "/v1/health", {})).devices ?? null;
  } catch {
    return null;
  }
}

/** The relay is brand new: ask for the one-time setup code it printed at startup. */
async function askSetupCode(server: string): Promise<string> {
  const hint = [
    "This relay has no devices yet, so there is no phone to approve this computer.",
    "Use the one-time setup code the relay printed when it started",
    "(on the relay machine, `node apps/relay/src/bootstrap.ts` shows it again).",
  ].join("\n");
  if (!process.stdin.isTTY) fail(`${hint}\n\n  hrp up --server ${server} --code <CODE>`);
  console.log(`\n${hint}\n`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const answer = (await rl.question("  Setup code (or the setup link): ")).trim();
      if (!answer) fail("no code given.");
      const parsed = parsePairInput(answer);
      if (parsed) return parsed.code;
      console.log("  That does not look like a code. It looks like MEOW-482193.");
    }
  } finally {
    rl.close();
  }
}

/** Short links make small QR codes with big, easy-to-scan squares. */
function terminalQr(text: string): Promise<string> {
  return QRCode.toString(text, { type: "terminal", small: true, errorCorrectionLevel: "L" });
}

/** Ask the relay to let this computer in; a phone that is already connected scans the QR and approves. */
async function joinByScan(server: string, name: string, prevToken?: string): Promise<PairResponse> {
  const t = await http<JoinTicket>(server, "/v1/join", { token: prevToken, body: { name, kind: "host", platform: platform() } });
  console.log(`\n  Scan this with a phone that is already connected: the Atmamis app`);
  console.log(`  (设备 → 扫一扫) or the camera. Then tap 允许加入 to let "${name}" in.\n`);
  console.log(await terminalQr(t.link));
  console.log(`  ${t.link}`);
  console.log(`  Waiting for approval… (expires in ${Math.round((t.expiresAt - Date.now()) / 60000)} min, Ctrl+C to cancel)\n`);
  for (;;) {
    await new Promise((r) => setTimeout(r, 1500));
    let c: JoinClaim;
    try {
      c = await http<JoinClaim>(server, `/v1/join/${t.id}/claim`, { body: { secret: t.secret } });
    } catch (e) {
      // 404: expired or already collected. Anything else (network blip): keep waiting.
      if (Date.now() > t.expiresAt || /过期/.test((e as Error).message)) fail("the request expired before anyone approved it. Run the command again.");
      continue;
    }
    if (c.status === "denied") fail("the request was declined on the phone.");
    if (c.status === "approved") return { device: c.device, token: c.token };
  }
}

async function up(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { ...LOGIN_OPTIONS, "read-only": { type: "boolean", default: false }, allow: { type: "string" } },
  });
  const cfg = loadConfig();
  const invite = inviteFrom(positionals[0], values.code);
  const server = normalizeServer(values.server) ?? normalizeServer(invite?.server);
  if (!cfg || (server && server !== cfg.server)) {
    await login([
      ...(positionals[0] ? [positionals[0]] : []),
      ...(values.server ? ["--server", values.server] : []),
      ...(values.name ? ["--name", values.name] : []),
      ...(values.code ? ["--code", values.code] : []),
    ]);
  } else if (values.code || invite) {
    console.log(`Already registered as "${cfg.name}" on ${cfg.server}; the invite was not used. \`hrp login <link>\` registers again.`);
  }
  return runDaemon([...(values["read-only"] ? ["--read-only"] : []), ...(values.allow ? ["--allow", values.allow] : [])]);
}

async function pair(argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { kind: { type: "string" } } });
  const cfg = needConfig();
  // One invite works for a phone or a computer unless a kind is forced.
  const kind = values.kind === "host" || values.kind === "viewer" ? values.kind : undefined;
  const r = await http<PairCode>(cfg.server, "/v1/pair/codes", { token: cfg.token, body: { kind } });
  const mins = Math.round((r.expiresAt - Date.now()) / 60000);
  console.log(`\n  Invite code:  ${r.code}    (one use, expires in ${mins} min)\n`);
  if (kind !== "host") {
    console.log(await terminalQr(r.link));
    console.log(`  Phone: scan it with the camera or the Atmamis app, or open the link on the phone:`);
    console.log(`  ${r.link}\n`);
  }
  if (kind !== "viewer") console.log(`  Computer:  hrp up ${r.link}\n`);
}

async function statusCommand(argv: string[], leadingFlags: OutputModeFlags): Promise<void> {
  const { flags } = extractOutputFlags(argv, leadingFlags);
  const ctx = resolveOutputContext(flags);
  const brand = activeBrand();
  const cfg = loadConfig();
  const aiBrowserOn = isAiBrowserEnabled();
  const computerUseOn = isComputerUseEnabled();

  if (!cfg) {
    if (ctx.mode === "json") {
      printJsonEnvelope(
        "status",
        { configured: false, plugins: { aiBrowser: aiBrowserOn, computerUse: computerUseOn } },
        { next: formatCliList(["hrp up --server <url>"], brand.bin) },
      );
      return;
    }
    if (ctx.mode === "human") {
      const st = createStyle(ctx);
      console.log(formatCliCommand(`${st.dot("warn")} 未配置本机设备。运行 ${st.cyan("hrp up --server <url>")}`, brand.bin));
      return;
    }
    console.log(formatCliCommand("not set up. Run `hrp up --server <url>`.", brand.bin));
    return;
  }

  let relayInfo: { ok: boolean; version?: string; online?: number; devices?: number; error?: string };
  try {
    const h = await http<{ version: string; online: number; devices: number }>(cfg.server, "/v1/health", {});
    relayInfo = { ok: true, version: h.version, online: h.online, devices: h.devices };
  } catch (e) {
    relayInfo = { ok: false, error: (e as Error).message };
  }

  const daemon = await control({ op: "state" }).catch(() => null);
  const cached = daemon?.tools ? undefined : readUpstreamCache();
  const upstreamText = upstreamLine(
    daemon?.tools ?? (cached ? { ...cached.have, latest: cached.latest } : undefined),
    upstreamCheckEnabled(),
  );

  if (ctx.mode === "json") {
    printJsonEnvelope(
      "status",
      {
        configured: true,
        version: HOSTD_VERSION,
        device: { id: cfg.deviceId, name: cfg.name },
        server: cfg.server,
        relay: relayInfo,
        daemon: daemon
          ? { running: true, connected: Boolean(daemon.connected), sources: daemon.sources ?? [], localAgents: daemon.local ?? 0 }
          : { running: false, connected: false, sources: [], localAgents: 0 },
        upstream: upstreamText,
        plugins: { aiBrowser: aiBrowserOn, computerUse: computerUseOn },
      },
      { next: formatCliList(["hrp devices", "hrp spaces", "hrp agents", "hrp plugin list"], brand.bin) },
    );
    return;
  }

  // Note: AI/plain mode preserves `^daemon\s+running` at column 0 for install-host.sh / install-host.ps1 checks.
  if (ctx.mode === "ai") {
    console.log(`device   ${cfg.name} (${cfg.deviceId})`);
    console.log(`server   ${cfg.server}`);
    console.log(
      relayInfo.ok
        ? `relay    ok · v${relayInfo.version} · ${relayInfo.online}/${relayInfo.devices} devices online`
        : `relay    unreachable: ${relayInfo.error}`,
    );
    console.log(`daemon   ${daemon ? (daemon.connected ? "running, connected" : "running, reconnecting") : "not running"}`);
    if (daemon) console.log(`sources  ${daemon.sources.join(", ") || "none"} · ${daemon.local} local agents`);
    console.log(`upstream ${upstreamText}`);
    console.log(`plugins  ai-browser=${aiBrowserOn ? "on" : "off"} computer-use=${computerUseOn ? "on" : "off"}`);
    return;
  }

  const st = createStyle(ctx);
  const relayLine = relayInfo.ok
    ? `${st.dot("ok")} ${st.green("ok")} ${st.dim(`· v${relayInfo.version} · ${relayInfo.online}/${relayInfo.devices} 设备在线`)}`
    : `${st.dot("err")} ${st.red("不可达")} ${st.dim(relayInfo.error ?? "")}`;
  const daemonLine = daemon
    ? daemon.connected
      ? `${st.dot("ok")} ${st.green("运行中 · 已连接")}`
      : `${st.dot("warn")} ${st.amber("运行中 · 重连中")}`
    : `${st.dot("off")} ${st.dim("未运行")}`;
  const pluginLine = [
    aiBrowserOn ? `${st.dot("ok")} ai-browser ${st.dim("(hrp plugin browser)")}` : `${st.dot("off")} ai-browser ${st.dim("未启用")}`,
    computerUseOn ? `${st.dot("ok")} computer-use ${st.dim("(hrp cu)")}` : `${st.dot("off")} computer-use ${st.dim("未启用")}`,
  ].join("   ");

  const lines = [
    st.section("状态", "cyan", `v${HOSTD_VERSION}`),
    st.kvRow("设备", `${st.bold(cfg.name)} ${st.dim(`(${cfg.deviceId})`)}`),
    st.kvRow("Relay", `${cfg.server}`),
    st.kvRow("连通性", relayLine),
    st.kvRow("守护进程", daemonLine),
    ...(daemon ? [st.kvRow("数据来源", `${daemon.sources.join(", ") || "none"} · ${daemon.local} 本地 Agent`)] : []),
    st.kvRow("上游工具", upstreamText),
    st.kvRow("插件", pluginLine),
  ];
  writeBrandedLines(lines, brand.bin);
}

// ---------------------------------------------------------------------------
// Daemon
// ---------------------------------------------------------------------------

async function runDaemon(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: { "read-only": { type: "boolean", default: false }, allow: { type: "string" } },
  });
  const cfg = needConfig();
  // Acquire OS-level atomic singleton lock BEFORE constructing Host or touching CONTROL_SOCKET.
  const lockRes = acquireDaemonLock(join(CONFIG_DIR, "hostd.lock"));
  if (!lockRes.acquired) {
    fail(`hrp (herdr-pocket) is already running on this computer${lockRes.holderPid ? ` (pid ${lockRes.holderPid})` : ""}.`);
  }
  const daemonLock = lockRes.handle;
  // Secondary check for a legacy daemon running without a lock file; only clean stale socket after lock acquired.
  if (IS_WINDOWS || existsSync(CONTROL_SOCKET)) {
    const alive = await control({ op: "state" }).catch(() => null);
    if (alive) { daemonLock.release(); fail("hrp (herdr-pocket) is already running on this computer."); }
    if (!IS_WINDOWS) rmSync(CONTROL_SOCKET, { force: true });
  }
  let shutdownRef: ((replaced?: boolean) => void) | null = null;
  let replacedBeforeReady = false;
  const host = new Host({
    config: cfg,
    // Spread release announcements across the same window as the initial background check.
    waitForAutoUpgrade: () => delay(updateCheckDelays(readClientConfig().config.update.checkIntervalHours).firstMs, undefined, { ref: false }),
    directBootstrapPath: join(CONFIG_DIR, DIRECT_LOCAL_BOOTSTRAP_FILE),
    readOnly: values["read-only"],
    allow: values.allow?.split(",").map((s) => s.trim()).filter(Boolean),
    onReplaced: () => { if (shutdownRef) shutdownRef(true); else replacedBeforeReady = true; },
  });
  const server = createServer((sock) => {
    sock.on(
      "data",
      lineSplitter(async (line) => {
        let req: any;
        try {
          req = JSON.parse(line);
        } catch {
          return;
        }
        let res: unknown;
        try {
          if (req.op === "upgrade-health") {
            res = await host.upgradeHealth();
          } else if (req.op === "state") {
            const agents = host.stateAgents();
            res = {
              ok: true, deviceId: host.deviceId, connected: host.connected, sources: host.sources,
              local: host.agents.length, tools: host.tools(),
              capabilities: { spatialWhere: true, tabSplit: true, tabRebalance: true, threadRead: true },
              devices: [...host.devices.values()], agents,
            };
          } else if (req.op === "peer") {
            res = { ok: true, result: await host.peerControl(req) };
          } else if (req.op === "deliver") {
            res = { ok: true, result: await host.deliverControl(req) };
          } else if (req.op === "call") {
            res = { ok: true, result: await host.call(req.to, req.method, req.params) };
          } else if (req.op === "exit") {
            // The Windows service stops the daemon this way (there is no SIGTERM there).
            res = { ok: true };
            setTimeout(() => shutdown(), 50);
          } else res = { ok: false, error: "unknown op" };
        } catch (e) {
          const err = e as Error & {
            code?: string;
            changed?: boolean;
            next?: string[];
            details?: Record<string, unknown>;
          };
          res = {
            ok: false,
            error: err.message,
            ...(err.code ? { code: err.code } : {}),
            ...(err.changed !== undefined ? { changed: err.changed } : {}),
            ...(err.next ? { next: err.next } : {}),
            ...(err.details ? { details: err.details } : {}),
          };
        }
        sock.end(`${JSON.stringify(res)}\n`);
      }),
    );
    sock.on("error", () => {});
  });
  server.listen(CONTROL_SOCKET);

  const browserLogSink = (
    level: LogLevel,
    kind: string,
    msg: string,
    data?: Record<string, unknown>,
  ) => {
    const safeMsg = clipChars(redactLine(msg.replace(/\s+/g, " ").trim()), 500);
    host.logs.push(level, kind, safeMsg, data);
    console.log(
      JSON.stringify({
        ts: Date.now(),
        level,
        kind,
        msg: safeMsg,
        ...(data && Object.keys(data).length > 0 ? { data } : {}),
      }),
    );
  };
  setBrowserPluginLogger(browserLogSink);
  getResidentAiBrowserEngine().setLogger(browserLogSink);

  await host.start();
  process.on("uncaughtException", (err) => {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    console.error(formatHostdLogLine(`uncaughtException: ${msg}`));
    host.note("error", "host.crash_guard", `uncaughtException: ${msg.slice(0, 400)}`);
    host.flushLogs();
  });
  process.on("unhandledRejection", (reason) => {
    const msg = reason instanceof Error ? reason.stack || reason.message : String(reason);
    console.error(formatHostdLogLine(`unhandledRejection: ${msg}`));
    host.note("error", "host.crash_guard", `unhandledRejection: ${msg.slice(0, 400)}`);
    host.flushLogs();
  });
  const region = currentRegion();
  host.note("info", "update", `downloads: region ${region.region} by ${region.reason}${region.timeZone ? ` (${region.timeZone})` : ""}`, { ...region });
  watchForUpdates((m, data, level) => {
    console.log(formatHostdLogLine(m));
    host.note(level ?? "info", "update", m, data);
    const latest = data && typeof data.latest === "string" ? data.latest : undefined;
    if (latest) host.recordRelayRelease(latest);
  }, "hrp update");
  // Report by default. Only this computer's explicit policy may schedule guarded installation.
  watchUpstream(() => host.checkAndInstallUpstream());
  let shuttingDown = false;
  const shutdown = (replaced = false) => {
    if (shuttingDown) return;
    shuttingDown = true;
    setBrowserPluginLogger(null); getResidentAiBrowserEngine().setLogger(null);
    host.stop(); server.close();
    if (!IS_WINDOWS && !replaced) rmSync(CONTROL_SOCKET, { force: true });
    daemonLock.release();
    process.exit(0);
  };
  shutdownRef = shutdown;
  if (replacedBeforeReady) { shutdown(true); return; }
  process.on("SIGINT", () => shutdown(false)); process.on("SIGTERM", () => shutdown(false));
}

// ---------------------------------------------------------------------------
// Look and talk: devices, spaces, agents, logs
// ---------------------------------------------------------------------------

interface State {
  deviceId: string;
  devices: Device[];
  agents: Agent[];
}

async function devicesCommand(argv: string[], leadingFlags: OutputModeFlags): Promise<void> {
  const { flags, rest } = extractOutputFlags(argv, leadingFlags);
  const ctx = resolveOutputContext(flags);
  const sub = rest[0];
  if (sub && sub !== "list") {
    failCtx(ctx, "devices", "usage", `unknown devices subcommand: ${sub} (expected list)`, EXIT_USAGE, ["hrp devices list"]);
  }
  const cfg = needConfig(ctx, "devices list");
  const r = await http<{ devices: Device[] }>(cfg.server, "/v1/devices", { token: cfg.token });
  const onlineCount = r.devices.filter((d) => d.online).length;

  if (ctx.mode === "json") {
    printJsonEnvelope(
      "devices list",
      {
        selfDeviceId: cfg.deviceId,
        count: r.devices.length,
        online: onlineCount,
        devices: r.devices,
      },
      { next: ["hrp spaces", "hrp agents"] },
    );
    return;
  }

  if (ctx.mode === "ai") {
    const lines = [
      `hrp devices · ok · ${onlineCount}/${r.devices.length} online`,
      formatMarkdownTable(
        ["state", "name", "kind", "platform", "id", "seen"],
        r.devices.map((d) => [
          d.online ? "online" : "offline",
          `${d.name}${d.id === cfg.deviceId ? " (self)" : ""}`,
          d.kind,
          d.platform ?? "?",
          d.id,
          d.online ? "now" : ago(d.lastSeenAt),
        ]),
      ),
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }

  const st = createStyle(ctx);
  const lines = [st.section("设备", "violet", `${onlineCount}/${r.devices.length} 在线`)];
  for (const d of r.devices) {
    const me = d.id === cfg.deviceId ? ` ${st.cyan("(本机)")}` : "";
    const statusDot = d.online ? st.dot("ok") : st.dot("off");
    const nameCol = padEndDisplay(`${statusDot} ${st.bold(d.name)}${me}`, 28);
    const meta = st.dim(`${d.kind} · ${d.platform ?? "?"} · ${d.id}${d.online ? "" : ` · ${ago(d.lastSeenAt)}`}`);
    lines.push(`  ${nameCol} ${meta}`);
  }
  if (!r.devices.length) lines.push(`  ${st.dim("暂无设备")}`);
  process.stdout.write(`${lines.join("\n")}\n`);
}

interface HostSpaceRecord {
  deviceId: string;
  deviceName: string;
  self: boolean;
  source: "rpc" | "agents";
  id: string;
  name: string;
  folder?: string;
  tabs: number;
  terminals: number;
  active: boolean;
  isWorktree?: boolean;
}

function deriveSpacesFromAgents(device: Device, agentsList: Agent[], selfDeviceId: string): HostSpaceRecord[] {
  const byKey = new Map<string, { id: string; name: string; folder?: string; tabs: Set<string>; terminals: number }>();
  for (const a of agentsList) {
    if (a.deviceId !== device.id) continue;
    const whereSpace = a.where?.split(" / ")[0]?.trim() || "";
    const name = whereSpace || (a.cwd ? a.cwd.split(/[\\/]/).filter(Boolean).pop() ?? "default" : "default");
    const id = whereSpace ? whereSpace.toLowerCase().replace(/\s+/g, "-") : name;
    const cur = byKey.get(id) ?? { id, name, folder: a.cwd, tabs: new Set<string>(), terminals: 0 };
    if (!cur.folder && a.cwd) cur.folder = a.cwd;
    cur.tabs.add(a.where?.split(" / ")[1]?.trim() || a.localId);
    cur.terminals += 1;
    byKey.set(id, cur);
  }
  return [...byKey.values()].map((g) => ({
    deviceId: device.id,
    deviceName: device.name,
    self: device.id === selfDeviceId,
    source: "agents" as const,
    id: g.id,
    name: g.name,
    ...(g.folder ? { folder: g.folder } : {}),
    tabs: g.tabs.size,
    terminals: g.terminals,
    active: false,
  }));
}

async function fetchSpacesAcrossHosts(
  s: State,
  deviceFilter?: string,
): Promise<{
  spaces: HostSpaceRecord[];
  hosts: Array<{
    deviceId: string;
    deviceName: string;
    self: boolean;
    source: "rpc" | "agents";
    canCreate?: boolean;
    standalone?: boolean;
    launchers?: RpcResult<"spaces.list">["launchers"];
    folders?: string[];
    error?: string;
  }>;
}> {
  let hosts = s.devices.filter((d) => d.kind === "host" && d.online);
  if (deviceFilter) {
    const q = deviceFilter.trim().toLowerCase();
    hosts = hosts.filter((d) => d.id.toLowerCase() === q || d.name.toLowerCase() === q);
  }
  const allSpaces: HostSpaceRecord[] = [];
  const hostSummaries: Array<{
    deviceId: string;
    deviceName: string;
    self: boolean;
    source: "rpc" | "agents";
    canCreate?: boolean;
    standalone?: boolean;
    launchers?: RpcResult<"spaces.list">["launchers"];
    folders?: string[];
    error?: string;
  }> = [];

  await Promise.all(
    hosts.map(async (d) => {
      try {
        const res = (await callRemoteSafe(d.id, "spaces.list", {})) as RpcResult<"spaces.list">;
        const list: SpaceInfo[] = Array.isArray(res?.spaces) ? res.spaces : [];
        hostSummaries.push({
          deviceId: d.id,
          deviceName: d.name,
          self: d.id === s.deviceId,
          source: "rpc",
          canCreate: res?.canCreate,
          standalone: res?.standalone,
          launchers: res?.launchers,
          folders: res?.folders,
        });
        for (const sp of list) {
          allSpaces.push({
            deviceId: d.id,
            deviceName: d.name,
            self: d.id === s.deviceId,
            source: "rpc",
            id: sp.id,
            name: sp.name,
            ...(sp.folder ? { folder: sp.folder } : {}),
            tabs: sp.tabs,
            terminals: sp.terminals,
            active: Boolean(sp.active),
            ...(sp.isWorktree ? { isWorktree: true } : {}),
          });
        }
      } catch (err) {
        const fallback = deriveSpacesFromAgents(d, s.agents, s.deviceId);
        hostSummaries.push({
          deviceId: d.id,
          deviceName: d.name,
          self: d.id === s.deviceId,
          source: "agents",
          error: err instanceof Error ? err.message : String(err),
        });
        allSpaces.push(...fallback);
      }
    }),
  );

  allSpaces.sort((a, b) => a.deviceName.localeCompare(b.deviceName) || Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
  return { spaces: allSpaces, hosts: hostSummaries };
}

async function spacesCommand(argv: string[], leadingFlags: OutputModeFlags): Promise<void> {
  const { flags, rest } = extractOutputFlags(argv, leadingFlags);
  const ctx = resolveOutputContext(flags);
  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        device: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    failCtx(ctx, "spaces", "usage", (err as Error).message, EXIT_USAGE, ["hrp spaces list", "hrp spaces show <id>"]);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    console.log("usage: hrp spaces [list | show <id>] [--device <name|id>] [--json|--ai|--human]");
    return;
  }
  const sub = positionals[0] || "list";
  if (sub !== "list" && sub !== "show") {
    failCtx(ctx, "spaces", "usage", `unknown spaces subcommand: ${sub} (expected list|show)`, EXIT_USAGE, [
      "hrp spaces list",
      "hrp spaces show <id>",
    ]);
  }
  const targetId = sub === "show" ? positionals[1] : undefined;
  if (sub === "show" && !targetId) {
    failCtx(ctx, "spaces show", "usage", "usage: hrp spaces show <space-id|name> [--device <name|id>]", EXIT_USAGE, [
      "hrp spaces list",
    ]);
  }

  needConfig(ctx, `spaces ${sub}`);
  const s = await state();
  const { spaces, hosts } = await fetchSpacesAcrossHosts(s, values.device);

  if (sub === "show") {
    const q = targetId!.trim().toLowerCase();
    const matched = spaces.find(
      (sp) =>
        sp.id.toLowerCase() === q ||
        `${sp.deviceName}/${sp.id}`.toLowerCase() === q ||
        `${sp.deviceId}/${sp.id}`.toLowerCase() === q ||
        sp.name.toLowerCase() === q,
    );
    if (!matched) {
      failCtx(ctx, "spaces show", "not_found", `space not found: "${targetId}"`, EXIT_FAIL, ["hrp spaces list"]);
    }
    const hostMeta = hosts.find((h) => h.deviceId === matched.deviceId);
    const spaceAgents = s.agents.filter((a) => {
      if (a.deviceId !== matched.deviceId) return false;
      const wherePrefix = a.where?.split(" / ")[0]?.trim().toLowerCase();
      if (wherePrefix && wherePrefix === matched.name.toLowerCase()) return true;
      if (matched.folder && a.cwd && a.cwd === matched.folder) return true;
      return false;
    });

    if (ctx.mode === "json") {
      printJsonEnvelope(
        "spaces show",
        {
          space: matched,
          host: hostMeta ?? null,
          agents: spaceAgents,
        },
        { next: spaceAgents.length ? [`hrp agents read ${matched.deviceName}/${spaceAgents[0]!.localId}`] : ["hrp agents list"] },
      );
      return;
    }

    if (ctx.mode === "ai") {
      const lines = [
        `hrp spaces show · ok · ${matched.deviceName}/${matched.id}`,
        `name=${matched.name} active=${matched.active} tabs=${matched.tabs} terminals=${matched.terminals} folder=${matched.folder ?? "-"} source=${matched.source}`,
      ];
      if (spaceAgents.length) {
        lines.push(
          "",
          formatMarkdownTable(
            ["agent", "status", "harness", "title"],
            spaceAgents.map((a) => [`${matched.deviceName}/${a.localId}`, a.status, a.harness, a.title ?? a.preview ?? "-"]),
          ),
        );
      } else {
        lines.push("agents: none");
      }
      process.stdout.write(`${lines.join("\n")}\n`);
      return;
    }

    const st = createStyle(ctx);
    const lines = [
      st.section("工作空间", "violet", `${matched.deviceName} · ${matched.id}`),
      st.kvRow("名称", `${matched.active ? `${st.dot("ok")} ` : ""}${st.bold(matched.name)}`),
      st.kvRow("主机", `${matched.deviceName}${matched.self ? ` ${st.cyan("(本机)")}` : ""} ${st.dim(`(${matched.deviceId})`)}`),
      st.kvRow("目录", matched.folder ?? st.dim("-")),
      st.kvRow("统计", `${matched.tabs} 页签 · ${matched.terminals} 终端 · 来源 ${matched.source}`),
    ];
    if (spaceAgents.length) {
      lines.push("", st.section("空间内 Agent", "cyan", `${spaceAgents.length}`));
      for (const a of spaceAgents) {
        lines.push(`  ${agentStatusDot(st, a.status)} ${st.cyan(a.localId.padEnd(6))} ${a.harness.padEnd(12)} ${a.title ?? a.preview ?? ""}`);
      }
    }
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }

  if (ctx.mode === "json") {
    printJsonEnvelope(
      "spaces list",
      { count: spaces.length, hosts, spaces },
      { next: spaces.length ? [`hrp spaces show ${spaces[0]!.id}`] : ["hrp devices"] },
    );
    return;
  }

  if (ctx.mode === "ai") {
    const lines = [`hrp spaces · ok · ${spaces.length} spaces across ${hosts.length} online host(s)`];
    if (spaces.length) {
      lines.push(
        formatMarkdownTable(
          ["host", "id", "name", "tabs", "terminals", "active", "folder"],
          spaces.map((sp) => [sp.deviceName, sp.id, sp.name, sp.tabs, sp.terminals, sp.active ? "yes" : "no", sp.folder ?? "-"]),
        ),
      );
    } else {
      lines.push("no spaces found.");
    }
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }

  const st = createStyle(ctx);
  const lines = [st.section("工作空间", "violet", `${spaces.length} 个 · ${hosts.length} 台在线主机`)];
  if (!spaces.length) {
    lines.push(`  ${st.dim("暂无在线工作空间")}`);
  } else {
    for (const sp of spaces) {
      const dot = sp.active ? st.dot("ok") : st.dot("off");
      const left = padEndDisplay(`${dot} ${st.cyan(sp.id)} ${st.bold(sp.name)}`, 34);
      const meta = st.dim(`${sp.deviceName} · ${sp.tabs}t/${sp.terminals}p${sp.folder ? ` · ${sp.folder}` : ""}`);
      lines.push(`  ${left} ${meta}`);
    }
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

function agentStatusDot(st: ReturnType<typeof createStyle>, status: Agent["status"]): string {
  if (status === "working") return st.dot("warn");
  if (status === "blocked") return st.dot("err");
  if (status === "done") return st.dot("ok");
  return st.dot("off");
}

// Wait only for an explicit correlated reply. Deadline is a CLI patience budget, not a causal heuristic.
const PEER_WAIT_MS = 60_000;
const PEER_POLL_MS = 500;
const DEFAULT_TERMINAL_READ_LINES = 80;
const HOST_CAPABILITIES_PROBE_TIMEOUT_MS = 800;

function exitCodeForSpatialError(code: string | undefined): number {
  if (
    code === SPATIAL_ERROR_CODES.GRID_SIZE_MISMATCH ||
    code === SPATIAL_ERROR_CODES.THREAD_VIEW_REQUIRED ||
    code === SPATIAL_ERROR_CODES.UNKNOWN_HARNESS ||
    code === "usage" ||
    code === "bad_request"
  ) {
    return EXIT_USAGE;
  }
  return EXIT_FAIL;
}

async function callLocalPeerControl(
  ctx: OutputContext,
  command: string,
  action: string,
  extras: Record<string, unknown>,
): Promise<any> {
  let r: any;
  try {
    r = await control({ op: "peer", action, hint: selfHintFromEnv(), ...extras });
  } catch (err) {
    failCtx(
      ctx,
      command,
      "daemon_unavailable",
      `local hostd unavailable: ${(err as Error).message}`,
      EXIT_FAIL,
      ["hrp status", "hrp run"],
      { changed: false },
    );
  }
  if (!r?.ok) {
    const code = typeof r?.code === "string" && r.code ? r.code : "peer_error";
    const msg = typeof r?.error === "string" && r.error ? r.error : "local hostd unavailable";
    const next = Array.isArray(r?.next) ? (r.next as string[]) : undefined;
    const changed = typeof r?.changed === "boolean" ? r.changed : false;
    const details = r?.details && typeof r.details === "object" ? (r.details as Record<string, unknown>) : undefined;
    failCtx(ctx, command, code, msg, exitCodeForSpatialError(code), next, {
      changed,
      ...(details ? { details } : {}),
    });
  }
  return r.result;
}

function printWhereHelp(ctx: OutputContext): void {
  const spec = SPATIAL_INTENT_SPECS[0]!;
  const bin = activeBrand().bin;
  if (ctx.mode === "json") {
    printJsonEnvelope("where help", brandHelpPayload({
      command: "where",
      usage: spec.usage,
      kind: spec.kind,
      defaultScope: spec.defaultScope,
      aliases: spec.aliases,
      summary: spec.summary,
      example: spec.example,
    }, bin));
    return;
  }
  const lines = [
    "hrp where — locate your bound device/space/tab/pane, ASCII 2D grid, and peers (read-only)",
    `usage: ${spec.usage}`,
    "scope: caller's bound tab (never follows desktop foreground tab); fails closed with UNBOUND_INSTANCE if ambiguous.",
    "aliases: hrp whoami | hrp agents self",
    `example: ${spec.example}`,
  ];
  writeBrandedLines(lines, bin);
}

function printSplitHelp(ctx: OutputContext): void {
  const spec = SPATIAL_INTENT_SPECS[1]!;
  const bin = activeBrand().bin;
  if (ctx.mode === "json") {
    printJsonEnvelope("split help", brandHelpPayload({
      command: "split",
      usage: spec.usage,
      kind: spec.kind,
      defaultScope: spec.defaultScope,
      summary: spec.summary,
      options: {
        "--panes <TOTAL>": "Final total visible panes in this bound tab (TOTAL includes existing panes; never closes panes).",
        "--harness <self|ID|shell>": "Program for newly created panes only (default: shell; self = same harness fresh session).",
        "--grid <COLSxROWS>": "Explicit columns × rows target grid (e.g. 3x2 = 3 columns, 2 rows; must equal TOTAL).",
        "--dry-run": "Preview exact planned equal-area layout and ASCII map with 0 spawns and 0 writes.",
        "--request-id <ID>": "Idempotency key so retries return the original receipt without double-spawning.",
        "--wait-ready": "Return only after every new pane can take input (composer drawn or idle + still screen); exits 1 with PANE_NOT_READY and a startup diagnosis if a program falls back to its shell, stops on a question, or times out.",
        "--task <TEXT>": "First instruction for each new agent pane (implies --wait-ready; delivered with hrp agents tell; aliases --prompt/--message/--text; <= 4096 chars).",
        "--timeout <S>": `Readiness budget in seconds (default ${SPLIT_READY_DEFAULT_TIMEOUT_MS / 1000}; 2m also works).`,
      },
      notes: [
        "New panes start in your own working directory; there is no --cwd. For another directory or harness flags: --harness shell --wait-ready, then hrp agents send --raw <pane> 'cd <dir> && codex -m <model>'.",
        "Without --wait-ready, readiness is a snapshot taken right after spawning (readinessVerified: false).",
      ],
      example: spec.example,
    }, bin));
    return;
  }
  const lines = [
    "TOTAL includes existing panes; new panes default to shells.",
    `usage: ${spec.usage}`,
    "  (no --panes)            add +1 pane to your bound tab and rebalance all panes to 1/N equal area",
    "  --panes <TOTAL>         grow bound tab to TOTAL equal-area panes (if already TOTAL: rebalance only; if < existing: error, never closes)",
    "  --harness <self|ID|shell>  program for NEW panes only (default: shell; existing panes untouched)",
    "  --grid <COLSxROWS>      explicit columns × rows layout (e.g. 3x2 = 3 cols, 2 rows)",
    "  --dry-run               preview exact layout with 0 spawns and 0 writes",
    "  --request-id <ID>       safe retry key (returns original receipt without double-spawning)",
    "  --wait-ready            return only when each new pane can take input; PANE_NOT_READY + diagnosis if it exits/blocks/times out",
    "  --task <TEXT>           first instruction for each new agent pane (implies --wait-ready; alias --prompt/--message)",
    `  --timeout <S>           readiness budget (default ${SPLIT_READY_DEFAULT_TIMEOUT_MS / 1000}s)`,
    "  new panes start in your cwd (no --cwd): use --harness shell, then hrp agents send --raw <pane> 'cd <dir> && codex'",
    "examples:",
    "  hrp split --panes 4",
    "  hrp split --panes 3 --harness codex --wait-ready",
    "  hrp split --panes 2 --harness codex --task 'Read SPEC.md and start step 1'",
    "  hrp split --panes 4 --dry-run",
  ];
  writeBrandedLines(lines, bin);
}

function printTabRebalanceHelp(ctx: OutputContext): void {
  const spec = SPATIAL_INTENT_SPECS[2]!;
  const bin = activeBrand().bin;
  if (ctx.mode === "json") {
    printJsonEnvelope("tab rebalance help", brandHelpPayload({
      command: "tab rebalance",
      usage: spec.usage,
      kind: spec.kind,
      defaultScope: spec.defaultScope,
      aliases: spec.aliases,
      summary: spec.summary,
      options: {
        "--grid <COLSxROWS>": "Explicit columns × rows (e.g. 3x2 = 3 columns, 2 rows); must equal existing visible pane count.",
        "--dry-run": "Preview exact equal-area plan with 0 writes.",
        "--request-id <ID>": "Idempotency key for safe retry.",
      },
      example: spec.example,
    }, bin));
    return;
  }
  const lines = [
    "hrp tab rebalance — rearrange existing panes in your bound tab into an exact 1/N equal-area grid (0 created, 0 closed)",
    `usage: ${spec.usage}`,
    "  --grid <COLSxROWS>   columns × rows (e.g. --grid 3x2 = 3 columns, 2 rows; mismatch errors with GRID_SIZE_MISMATCH)",
    "  --dry-run            preview planned layout with 0 writes",
    "  --request-id <ID>    safe retry key",
    "alias: hrp rebalance [--grid COLSxROWS] [--dry-run] [--request-id ID]",
    "examples:",
    "  hrp tab rebalance",
    "  hrp tab rebalance --grid 3x2",
  ];
  writeBrandedLines(lines, bin);
}

function printAgentsHelp(ctx: OutputContext): void {
  const bin = activeBrand().bin;
  if (ctx.mode === "json") {
    printJsonEnvelope("agents help", brandHelpPayload({
      command: "agents",
      subcommands: [
        "hrp where",
        "hrp agents find <text>",
        "hrp agents read TARGET [--view terminal|thread] [--lines N] [--max-bytes B] [--before CURSOR]",
        "hrp agents tell [--mode auto|steer|restart|queue] [--interrupt|--restart] [--queue] [--wait] <agent-key> <text>",
        "hrp agents reply <message-id> <text>",
        "hrp agents receipt <message-id>",
        "hrp agents wait <device>/<agent> [--timeout 600|10m]",
        "hrp agents [list] [--all] [--device <name|id>]",
        "hrp agents send [--mode auto|steer|restart|queue] [--interrupt|--restart] [--queue] <device>/<agent> <text...>",
        "hrp agents keys <device>/<agent> <key...>",
        "hrp agents stop <device>/<agent> [--kill]",
      ],
    }, bin));
    return;
  }
  const lines = [
    "usage:",
    "  hrp where | hrp agents find <text>",
    "  hrp agents read TARGET [--view terminal|thread] [--lines N] [--max-bytes B] [--before CURSOR]",
    "  hrp agents tell [--mode auto|steer|restart|queue] [--interrupt|--restart] [--queue] [--wait] <agent-key> <text>  (auto-steers busy peers mid-turn; --interrupt/--mode restart interrupts & sends immediately; --queue waits until turn ends)",
    "  hrp agents reply <message-id> <text> | hrp agents receipt <message-id>",
    "  hrp agents wait <device>/<agent> [--timeout 600]  (blocks until the peer stops working: idle|blocked|exited|missing)",
    "  New agents: hrp split --panes N --harness codex --task '<text>' (there is no agents create). Messages: <= 4096 chars; --json works anywhere.",
    "  hrp agents [list] [--all] [--device <name|id>] [--json|--ai|--human]",
    "  hrp agents send [--raw] [--mode auto|steer|restart|queue] [--interrupt|--restart] [--queue] <device>/<agent> <text...>",
    "  Shell recovery: inspect `hrp --json agents list --all`, then `hrp agents send --raw <key> 'codex resume <session-id>'`.",
    "  hrp agents keys <device>/<agent> <key...>",
    "  hrp agents stop <device>/<agent> [--kill]",
  ];
  writeBrandedLines(lines, bin);
}

function printAgentsReadHelp(ctx: OutputContext): void {
  const spec = SPATIAL_INTENT_SPECS[3]!;
  const bin = activeBrand().bin;
  if (ctx.mode === "json") {
    printJsonEnvelope("agents read help", brandHelpPayload({
      command: "agents read",
      usage: spec.usage,
      kind: spec.kind,
      summary: spec.summary,
      maxThreadBytes: THREAD_READ_RESULT_MAX_BYTES,
      options: {
        "--view <terminal|thread>": "Default: terminal for bare <device>/<agent>, thread for thread:... pointers.",
        "--lines <N>": "Terminal view only (default: 80). Rejected in thread view.",
        "--max-bytes <B>": `Thread view only (default & hard cap: ${THREAD_READ_RESULT_MAX_BYTES} UTF-8 bytes; can only lower).`,
        "--before <CURSOR>": "Thread view pagination cursor (nextBefore from previous response). Rejected in terminal view.",
      },
      examples: [
        "hrp agents read <thread-pointer>",
        "hrp agents read <device>/<agent> --view thread --max-bytes 12000",
        "hrp agents read <device>/<agent> --lines 80",
      ],
    }, bin));
    return;
  }
  const lines = [
    "hrp agents read — read terminal tail OR read-only peer conversation thread (never contacts or wakes the peer)",
    `usage: ${spec.usage}`,
    "  bare <device>/<agent>       terminal tail (--lines 80, backward-compatible)",
    "  <thread-pointer>            auto-selects --view thread (read-only completed conversation)",
    "  <device>/<agent> --view thread  explicit read-only conversation view",
    `  --max-bytes <B>             thread view only (default & max ${THREAD_READ_RESULT_MAX_BYTES} UTF-8 bytes; can only lower)`,
    "  --before <CURSOR>           thread view pagination cursor (incompatible with --view terminal)",
    "  --lines <N>                 terminal view only (incompatible with --view thread)",
  ];
  writeBrandedLines(lines, bin);
}

function renderSpatialMutationOutput(
  ctx: OutputContext,
  command: "split" | "tab rebalance",
  receipt: {
    dryRun?: boolean;
    changed?: boolean;
    replayed?: boolean;
    layoutCommitted?: boolean;
    spaceId: string;
    tabId: string;
    beforeRevision: number;
    afterRevision: number;
    existingPaneCount?: number;
    targetPaneCount?: number;
    panesToCreate?: number;
    harness?: string;
    gridPlan?: { gridLabel?: string; totalPanes?: number };
    createdPaneIds?: string[];
    unchangedPaneIds?: string[];
    createdTargets?: string[];
    readiness?: Array<{ paneId: string; target: string; harness: string; ready: boolean; status?: string; reason?: string }>;
    layout?: SpatialTabLayout | null;
    readinessVerified?: boolean;
  },
  extraNext?: string[],
): void {
  const next = receipt.dryRun
    ? [command === "split" ? "hrp split --panes " + (receipt.targetPaneCount ?? "") : "hrp tab rebalance"]
    : [...(extraNext ?? []), "hrp where"];

  if (ctx.mode === "json") {
    printJsonEnvelope(command, receipt, { next });
    return;
  }

  const modeTag = receipt.dryRun
    ? "dry-run (0 writes)"
    : receipt.replayed
      ? "replayed receipt"
      : receipt.changed
        ? `committed rev ${receipt.beforeRevision} -> ${receipt.afterRevision}`
        : `no-op (already balanced, rev ${receipt.afterRevision})`;
  const createdCount = receipt.createdPaneIds?.length ?? 0;
  const header = `hrp ${command} · ${modeTag} · tab ${receipt.tabId} · grid ${receipt.gridPlan?.gridLabel ?? "-"} · created=${createdCount} unchanged=${receipt.unchangedPaneIds?.length ?? 0}`;
  const lines = [header];
  if (receipt.layout) {
    lines.push(receipt.layout.summary);
    lines.push(receipt.layout.ascii);
  }
  if (receipt.readiness && receipt.readiness.length > 0) {
    lines.push(
      "new_panes: " +
        receipt.readiness
          .map((r) => `${r.paneId}=${r.target}(${r.harness},${r.ready ? "ready" : r.status ?? "starting"}${r.reason ? `: ${r.reason}` : ""})`)
          .join(" | "),
    );
    if (receipt.readinessVerified === false) {
      lines.push("readiness: snapshot only (program may still be starting or may exit); verify with: " + (extraNext ?? []).join(" | "));
    }
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

async function splitCommand(argv: string[], leadingFlags: OutputModeFlags): Promise<void> {
  const { flags, rest } = extractOutputFlags(argv, leadingFlags);
  const ctx = resolveOutputContext(flags);

  if (rest.includes("--count") || rest.some((a) => a.startsWith("--count="))) {
    failCtx(
      ctx,
      "split",
      "usage",
      "use --panes <TOTAL> instead of --count (TOTAL includes existing panes; new panes default to shells).",
      EXIT_USAGE,
      ["hrp split --panes 4 --dry-run", "hrp split --help"],
      { changed: false },
    );
  }

  const normalized = normalizeSplitArgv(rest);
  if ("error" in normalized) failGuide(ctx, "split", normalized.error, EXIT_USAGE, { changed: false });

  let parsed;
  try {
    parsed = parseArgs({
      args: normalized.argv,
      allowPositionals: true,
      options: {
        panes: { type: "string" },
        harness: { type: "string" },
        grid: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        "request-id": { type: "string" },
        "wait-ready": { type: "boolean", default: false },
        timeout: { type: "string" },
        task: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    failGuide(ctx, "split", guideParseError("split", err, SPLIT_VALID_FLAGS), EXIT_USAGE, { changed: false });
  }

  const { values, positionals } = parsed;
  if (values.help) {
    printSplitHelp(ctx);
    return;
  }
  const task = values.task;
  if (task !== undefined) {
    const bad = preflightPeerText(task, "split --task");
    if (bad) failGuide(ctx, "split", bad, EXIT_USAGE, { changed: false });
  }
  const waitReady = Boolean(values["wait-ready"]) || task !== undefined;
  const readyTimeoutMs = values.timeout === undefined ? SPLIT_READY_DEFAULT_TIMEOUT_MS : parseTimeoutSeconds(values.timeout);
  if (readyTimeoutMs === null) {
    failCtx(ctx, "split", "usage", `--timeout must be seconds like 45 or 2m (got "${values.timeout}"). Nothing changed.`, EXIT_USAGE, ["hrp split --help"], { changed: false });
  }
  if (positionals.length > 0) {
    failCtx(
      ctx,
      "split",
      "usage",
      `unexpected positional argument "${positionals[0]}" (use --panes <TOTAL>, --harness <id>, --grid <COLSxROWS>).`,
      EXIT_USAGE,
      ["hrp split --help"],
      { changed: false },
    );
  }

  let panes: number | undefined;
  if (values.panes !== undefined) {
    if (!/^\d+$/.test(values.panes.trim())) {
      failCtx(
        ctx,
        "split",
        SPATIAL_ERROR_CODES.GRID_SIZE_MISMATCH,
        `GRID_SIZE_MISMATCH: --panes must be a positive integer (got "${values.panes}"). Nothing changed.`,
        EXIT_USAGE,
        ["hrp split --help"],
        { changed: false },
      );
    }
    panes = Number.parseInt(values.panes.trim(), 10);
    if (panes < ONE_PANE || panes > MAX_SPLIT_PANES) {
      failCtx(
        ctx,
        "split",
        SPATIAL_ERROR_CODES.GRID_SIZE_MISMATCH,
        `GRID_SIZE_MISMATCH: --panes must be between ${ONE_PANE} and ${MAX_SPLIT_PANES} (got ${panes}). Nothing changed.`,
        EXIT_USAGE,
        ["hrp split --help"],
        { changed: false },
      );
    }
  }

  if (values.grid !== undefined) {
    try {
      parseGridSpec(values.grid);
    } catch (err) {
      const se = err instanceof SpatialControlError ? err : null;
      failCtx(
        ctx,
        "split",
        se?.code ?? SPATIAL_ERROR_CODES.GRID_SIZE_MISMATCH,
        (err as Error).message,
        EXIT_USAGE,
        se?.next ?? ["hrp tab rebalance --dry-run"],
        { changed: false },
      );
    }
  }

  const receipt = await callLocalPeerControl(ctx, "split", "split", {
    ...(panes !== undefined ? { panes } : {}),
    ...(values.harness !== undefined ? { harness: values.harness } : {}),
    ...(values.grid !== undefined ? { grid: values.grid } : {}),
    dryRun: Boolean(values["dry-run"]),
    ...(values["request-id"] ? { requestId: values["request-id"] } : {}),
  });
  const aliasNote = normalized.aliased.length ? { aliasedFlags: normalized.aliased } : {};
  const created = Array.isArray(receipt?.readiness) ? (receipt.readiness as SplitReadiness[]) : [];
  if (!waitReady || receipt?.dryRun || created.length === 0) {
    const unverified = created.some((r) => r.harness !== "shell");
    renderSpatialMutationOutput(ctx, "split", {
      ...receipt,
      ...aliasNote,
      ...(unverified ? { readinessVerified: false } : {}),
    }, unverified ? created.filter((r) => r.harness !== "shell").map((r) => `hrp agents wait ${r.target}`) : undefined);
    return;
  }

  const watches = await waitForSplitPanes(created, readyTimeoutMs);
  const readiness = created.map((r, i) => {
    const w = watches[i]!;
    return {
      ...r,
      ready: w.state === "ready",
      status: w.state,
      ...(w.how ? { readyBy: w.how } : {}),
      ...(w.reason ? { reason: w.reason } : {}),
      ...(w.diagnosis ? { diagnosis: w.diagnosis } : {}),
    };
  });
  const deliveries: Array<Record<string, unknown>> = [];
  if (task !== undefined) {
    for (const w of watches) {
      if (w.state !== "ready" || w.harness === "shell") {
        deliveries.push({ target: w.target, ok: false, skipped: w.harness === "shell" ? "shell pane takes no peer prose" : `pane ${w.state}` });
        continue;
      }
      try {
        const r = await control({ op: "peer", action: "tell", hint: selfHintFromEnv(), target: w.target, id: w.target, text: task });
        deliveries.push(r?.ok ? { target: w.target, ok: true, id: r.result?.id, delivery: r.result?.delivery } : { target: w.target, ok: false, error: r?.error ?? "tell failed" });
      } catch (err) {
        deliveries.push({ target: w.target, ok: false, error: (err as Error).message });
      }
    }
  }
  const failed = watches.filter((w) => w.state !== "ready");
  const undelivered = deliveries.filter((d) => !d.ok && !d.skipped);
  const data = {
    ...receipt,
    ...aliasNote,
    readinessVerified: true,
    readiness,
    ...(task !== undefined ? { taskDeliveries: deliveries } : {}),
  };
  if (failed.length || undelivered.length) {
    const first = failed[0];
    failGuide(
      ctx,
      "split",
      {
        code: failed.length ? "PANE_NOT_READY" : "TASK_NOT_DELIVERED",
        message: failed.length
          ? `${failed.length}/${watches.length} new pane(s) did not become ready: ${failed.map((w) => `${w.target} ${w.state}${w.reason ? ` (${w.reason})` : ""}`).join("; ")}. The layout change is kept.`
          : `task was not delivered to ${undelivered.map((d) => String(d.target)).join(", ")}.`,
        ...(first?.diagnosis ? { hint: first.diagnosis.hint } : {}),
        next: first ? paneRecoveryNext(first) : ["hrp where --json"],
      },
      EXIT_FAIL,
      data,
    );
  }
  renderSpatialMutationOutput(ctx, "split", data);
}

interface SplitReadiness {
  paneId: string;
  terminalId?: string;
  target: string;
  harness: string;
  ready: boolean;
  status?: string;
}

/** Watches freshly split panes until each can take input, exits, blocks on a question, or times out. */
async function waitForSplitPanes(created: SplitReadiness[], timeoutMs: number): Promise<PaneWatch[]> {
  const startedAt = Date.now();
  let watches = created.map((r) => newPaneWatch(r.target, r.harness, startedAt));
  for (;;) {
    const now = Date.now();
    const daemon = await control({ op: "state" }, 2000).catch(() => null);
    const agents: Agent[] = Array.isArray(daemon?.agents) ? (daemon.agents as Agent[]) : [];
    const selfDevice = typeof daemon?.deviceId === "string" ? daemon.deviceId : undefined;
    watches = await Promise.all(
      watches.map(async (w) => {
        if (w.state !== "starting" && w.state !== "missing") return w;
        const agent = agents.find((a) => a.key === w.target);
        let screen = "";
        if (selfDevice && w.harness !== "shell") {
          const r = await control(
            { op: "call", to: selfDevice, method: "terminal.read", params: { agent: w.target, lines: READINESS_SCREEN_LINES } },
            4000,
          ).catch(() => null);
          screen = typeof r?.result?.text === "string" ? r.result.text : "";
        }
        return observePane(w, agent, screen, now, startedAt);
      }),
    );
    if (watches.every((w) => w.state !== "starting" && w.state !== "missing")) return watches;
    if (now - startedAt >= timeoutMs) {
      return watches.map((w) =>
        w.state === "starting" || w.state === "missing"
          ? { ...w, reason: `not ready after ${Math.round(timeoutMs / 1000)}s (${w.reason ?? "still starting"})` }
          : w,
      );
    }
    await delay(HRP_POLL_MS);
  }
}

async function tabCommand(argv: string[], leadingFlags: OutputModeFlags): Promise<void> {
  const lead = extractLeadingOutputFlags(argv);
  const mergedLead: OutputModeFlags = { ...leadingFlags, ...lead.flags };
  const [sub, ...rest] = lead.rest;
  if (!sub || sub === "help" || sub === "-h" || sub === "--help") {
    const { flags } = extractOutputFlags(rest, mergedLead);
    printTabRebalanceHelp(resolveOutputContext(flags));
    return;
  }
  if (sub === "rebalance") {
    return rebalanceCommand(rest, mergedLead);
  }
  const { flags } = extractOutputFlags(rest, mergedLead);
  failCtx(
    resolveOutputContext(flags),
    `tab ${sub}`,
    "usage",
    `unknown tab subcommand: ${sub} (expected rebalance)`,
    EXIT_USAGE,
    ["hrp tab rebalance --help"],
    { changed: false },
  );
}

async function rebalanceCommand(
  argv: string[],
  leadingFlags: OutputModeFlags,
  invocation?: string,
): Promise<void> {
  const { flags, rest } = extractOutputFlags(argv, leadingFlags);
  const ctx = resolveOutputContext(flags);

  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        grid: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        "request-id": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    failCtx(ctx, "tab rebalance", "usage", (err as Error).message, EXIT_USAGE, ["hrp tab rebalance --help"], {
      changed: false,
    });
  }

  const { values, positionals } = parsed;
  if (values.help) {
    printTabRebalanceHelp(ctx);
    return;
  }
  if (positionals.length > 0) {
    failCtx(
      ctx,
      "tab rebalance",
      "usage",
      `unexpected positional argument "${positionals[0]}" (use --grid COLSxROWS, --dry-run).`,
      EXIT_USAGE,
      ["hrp tab rebalance --help"],
      { changed: false },
    );
  }
  if (values.grid !== undefined) {
    try {
      parseGridSpec(values.grid);
    } catch (err) {
      const se = err instanceof SpatialControlError ? err : null;
      failCtx(
        ctx,
        "tab rebalance",
        se?.code ?? SPATIAL_ERROR_CODES.GRID_SIZE_MISMATCH,
        (err as Error).message,
        EXIT_USAGE,
        se?.next ?? ["hrp tab rebalance --dry-run"],
        { changed: false },
      );
    }
  }

  const receipt = await callLocalPeerControl(ctx, "tab rebalance", "rebalance", {
    ...(values.grid !== undefined ? { grid: values.grid } : {}),
    dryRun: Boolean(values["dry-run"]),
    ...(values["request-id"] ? { requestId: values["request-id"] } : {}),
  });
  renderSpatialMutationOutput(
    ctx,
    "tab rebalance",
    invocation ? { ...receipt, invocation } : receipt,
  );
}

async function peerCommand(
  action: string,
  argv: string[],
  leadingFlags: OutputModeFlags,
  invocation?: string,
) {
  const { flags, rest } = extractLeadingOutputFlags(argv);
  // `--json` / `--ai` / `--human` work anywhere before `--` (AI callers append them: `hrp agents tell X msg --json`).
  const extracted = extractOutputFlags(rest, { ...leadingFlags, ...flags });
  const ctx = resolveOutputContext(extracted.flags);

  let parsed;
  try {
    parsed = parseArgs({
      args: extracted.rest,
      allowPositionals: true,
      options: {
        mode: { type: "string", short: "m" },
        interrupt: { type: "boolean" },
        restart: { type: "boolean" },
        steer: { type: "boolean" },
        queue: { type: "boolean" },
        wait: { type: "boolean" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    failGuide(
      ctx,
      action === "where" ? "where" : `agents ${action}`,
      guideParseError(action === "where" ? "where" : `agents ${action}`, err, [
        "--mode", "--interrupt", "--restart", "--steer", "--queue", "--wait", "--json", "--ai", "--help",
      ]),
      EXIT_USAGE,
    );
  }
  const { positionals, values } = parsed;
  if (values.help) {
    if (action === "where") printWhereHelp(ctx);
    else printAgentsHelp(ctx);
    return;
  }

  const [target, ...words] = positionals;
  const cmdName = action === "where" ? "where" : `agents ${action}`;
  const emit = (data: unknown) =>
    ctx.mode === "json" ? printJsonEnvelope(cmdName, data) : console.log(JSON.stringify(data, null, 2));

  if (action === "find") {
    if (!target) failCtx(ctx, "agents find", "usage", "usage: hrp agents find <text>", EXIT_USAGE);
    const stateNow = await state();
    const query = positionals.join(" ").toLowerCase();
    return emit(
      stateNow.agents
        .filter(
          (a) =>
            !a.isShell &&
            [
              a.key,
              a.name,
              a.title,
              a.where,
              a.cwd,
              a.harness,
              stateNow.devices.find((d) => d.id === a.deviceId)?.name,
            ].some((v) => v?.toLowerCase().includes(query)),
        )
        .map((a) => ({
          target: a.key,
          harness: a.harness,
          where: a.where,
          cwd: a.cwd,
          title: a.name ?? a.title,
          ...(a.sessionKey
            ? { threadPointer: encodeThreadPointer({ deviceId: a.deviceId, agentKey: a.key, sessionKey: a.sessionKey }) }
            : {}),
        })),
    );
  }

  if (action === "where") {
    const data = await callLocalPeerControl(ctx, "where", "where", {});
    const jsonData = invocation ? { ...data, invocation } : data;
    if (ctx.mode === "json") {
      printJsonEnvelope("where", jsonData);
      return;
    }
    process.stdout.write(renderWhere(data));
    return;
  }

  if (!target) failCtx(ctx, cmdName, "usage", "missing peer target or message id", EXIT_USAGE);
  if (action === "receipt") {
    return emit(await callLocalPeerControl(ctx, cmdName, "status", { id: target, includeMeta: true }));
  }
  if (!words.length) failCtx(ctx, cmdName, "usage", "missing peer message text", EXIT_USAGE);
  const badText = preflightPeerText(words.join(" "), cmdName);
  if (badText) failGuide(ctx, cmdName, badText, EXIT_USAGE, { changed: false });
  let deliveryFlags: ReturnType<typeof resolvePeerDeliveryFlags>;
  try {
    deliveryFlags = resolvePeerDeliveryFlags({
      mode: values.mode,
      interrupt: values.interrupt,
      restart: values.restart,
      steer: values.steer,
      queue: values.queue,
    });
  } catch (err) {
    failCtx(ctx, cmdName, "usage", (err as Error).message, EXIT_USAGE, ["hrp agents --help"]);
  }
  const result = await callLocalPeerControl(ctx, cmdName, action, {
    target,
    id: target,
    text: words.join(" "),
    ...(deliveryFlags.interrupt ? { interrupt: true } : {}),
    ...(action === "tell" && values.wait ? { requiresReply: true } : {}),
    ...(action === "tell" && deliveryFlags.queueOnly ? { queueOnly: true } : {}),
  });
  if (values.wait && action === "tell") {
    const deadline = performance.now() + PEER_WAIT_MS;
    do {
      const st = await callLocalPeerControl(ctx, cmdName, "status", { id: result.id, includeMeta: true });
      if (st.reply !== null) return emit({ ...result, reply: st.reply, ...(st.threadPointer ? { threadPointer: st.threadPointer } : {}) });
      await new Promise((r) => setTimeout(r, PEER_POLL_MS));
    } while (performance.now() < deadline);
    process.exitCode = 1;
    return emit({ ...result, wait: "timeout", next: "hrp agents receipt " + result.id });
  }
  return emit(result);
}

function hasRawSendFlag(args: readonly string[]): boolean {
  for (const a of args) {
    if (a === "--") break;
    if (a === "--raw") return true;
  }
  return false;
}

function hasHelpFlag(args: readonly string[]): boolean {
  for (const a of args) {
    if (a === "--") break;
    if (a === "--help" || a === "-h") return true;
  }
  return false;
}

/** Only a positively identified shell may bypass peer routing. Never retry a failed tell as a command. */
async function boundShellTarget(args: string[]): Promise<string | undefined> {
  const { positionals: [target] } = parseArgs({
    args, allowPositionals: true, strict: false, options: { mode: { type: "string", short: "m" } },
  });
  if (!target?.includes("/")) return;
  const s = await state();
  const slash = target.lastIndexOf("/");
  const device = target.slice(0, slash);
  const local = target.slice(slash + 1);
  const matches = s.devices.some((d) => d.id === device)
    ? [device] : s.devices.filter((d) => d.name === device).map((d) => d.id);
  if (matches.length !== 1) return;
  const key = `${matches[0]}/${local.includes(":") ? local : `hc:${local}`}`;
  const a = s.agents.find((x) => x.key === key);
  return a?.source === "hc" && (a.isShell || a.exitedToShell) ? key : undefined;
}

async function agentsCommand(argv: string[], leadingFlags: OutputModeFlags): Promise<void> {
  const first = argv[0];
  if (first === "self") return peerCommand("where", argv.slice(1), leadingFlags, "agents self");
  if (first === "wait") return agentsWaitCommand(argv.slice(1), leadingFlags);
  if (first && ["find", "tell", "reply", "receipt"].includes(first)) return peerCommand(first, argv.slice(1), leadingFlags);
  if (first === "send") {
    const sendArgs = argv.slice(1);
    const hint = selfHintFromEnv();
    const hasPeerSelf = Boolean(hint.terminal || hint.session || hint.pane || hint.nativeSession || hint.generation || hint.remote);
    if (hasRawSendFlag(sendArgs)) return talk("send", sendArgs, leadingFlags);
    // Native/managed discovery must go through host identity checks. Literal
    // input into a shell still requires an explicit --raw from such callers.
    if (hasPeerSelf && !hint.remote && !hint.nativeSession && !hint.generation && !hasHelpFlag(sendArgs)) {
      const shell = await boundShellTarget(sendArgs);
      if (shell) return talk("send", sendArgs, leadingFlags, shell);
    }
    if (hasPeerSelf && !hasRawSendFlag(sendArgs) && !hasHelpFlag(sendArgs)) {
      return peerCommand("tell", sendArgs, leadingFlags);
    }
  }
  if (first === "read" || first === "send" || first === "keys" || first === "stop") {
    return talk(first, argv.slice(1), leadingFlags);
  }
  const listArgv = first === "list" ? argv.slice(1) : argv;
  const { flags, rest } = extractOutputFlags(listArgv, leadingFlags);
  const ctx = resolveOutputContext(flags);

  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        all: { type: "boolean", default: false },
        device: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    failGuide(ctx, "agents", guideParseError("agents list", err, ["--all", "--device", "--json", "--ai", "--help"]), EXIT_USAGE);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    printAgentsHelp(ctx);
    return;
  }
  if (positionals.length > 0) {
    failGuide(ctx, "agents", guideUnknownAgentsSubcommand(positionals[0]!), EXIT_USAGE, { changed: false });
  }

  needConfig(ctx, "agents list");
  const s = await state();
  const deviceFilter = values.device?.trim().toLowerCase();
  const filtered = s.agents.filter((a) => {
    if (!values.all && a.isShell) return false;
    if (deviceFilter) {
      const d = s.devices.find((x) => x.id === a.deviceId);
      if (a.deviceId.toLowerCase() !== deviceFilter && d?.name.toLowerCase() !== deviceFilter) return false;
    }
    return true;
  });

  if (ctx.mode === "json") {
    printJsonEnvelope(
      "agents list",
      {
        selfDeviceId: s.deviceId,
        count: filtered.length,
        includeShells: values.all,
        agents: filtered.map((a) => {
          const d = s.devices.find((x) => x.id === a.deviceId);
          return {
            target: `${d?.name ?? a.deviceId}/${a.localId}`,
            key: a.key,
            deviceId: a.deviceId,
            deviceName: d?.name ?? a.deviceId,
            localId: a.localId,
            harness: a.harness,
            status: a.status,
            isShell: a.isShell,
            exitedToShell: Boolean(a.exitedToShell),
            where: a.where,
            title: a.title ?? a.preview ?? "",
            cwd: a.cwd,
            sessionKey: a.sessionKey ?? null,
          };
        }),
      },
      { next: filtered.length ? [`hrp agents read ${s.devices.find((x) => x.id === filtered[0]!.deviceId)?.name ?? filtered[0]!.deviceId}/${filtered[0]!.localId}`] : ["hrp devices"] },
    );
    return;
  }

  if (ctx.mode === "ai") {
    const lines = [`hrp agents · ok · ${filtered.length} agent(s)`];
    if (!filtered.length) {
      lines.push("no agents online.");
    } else {
      lines.push(
        formatMarkdownTable(
          ["target", "status", "harness", "where", "title"],
          filtered.map((a) => {
            const d = s.devices.find((x) => x.id === a.deviceId);
            return [
              `${d?.name ?? a.deviceId}/${a.localId}`,
              a.status,
              a.harness,
              a.where ?? "-",
              (a.title ?? a.preview ?? "-").slice(0, 72),
            ];
          }),
        ),
      );
    }
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }

  const st = createStyle(ctx);
  const byDevice = new Map<string, Agent[]>();
  for (const a of filtered) byDevice.set(a.deviceId, [...(byDevice.get(a.deviceId) ?? []), a]);
  if (!byDevice.size) {
    console.log(`${st.dot("off")} 暂无在线 Agent`);
    return;
  }
  const lines: string[] = [st.section("Agent", "violet", `${filtered.length} 个`)];
  for (const [id, list] of byDevice) {
    const d = s.devices.find((x) => x.id === id);
    const selfTag = id === s.deviceId ? ` ${st.cyan("(本机)")}` : "";
    lines.push(`\n  ${st.bold(d?.name ?? id)}${selfTag} ${st.dim(`(${list.length})`)}`);
    for (const a of list) {
      const title = (a.title ?? a.preview ?? "").slice(0, 76);
      lines.push(`    ${agentStatusDot(st, a.status)} ${st.cyan(a.localId.padEnd(5))} ${a.harness.padEnd(12)} ${title}`);
    }
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

/** Resolves `<device-name|id>/<local|key>` (or a full agent key) against a state snapshot. */
function resolveAgentKey(s: State, target: string): string | undefined {
  if (s.agents.some((a) => a.key === target)) return target;
  const slash = target.lastIndexOf("/");
  if (slash <= 0) {
    const byLocal = s.agents.filter((a) => a.localId === target || a.key.endsWith(`/hc:${target}`));
    return byLocal.length === 1 ? byLocal[0]!.key : undefined;
  }
  const device = target.slice(0, slash);
  const local = target.slice(slash + 1);
  const ids = s.devices.some((d) => d.id === device) ? [device] : s.devices.filter((d) => d.name === device).map((d) => d.id);
  if (ids.length !== 1) return undefined;
  return `${ids[0]}/${local.includes(":") ? local : `hc:${local}`}`;
}

/**
 * `hrp agents wait <target>`: blocks until the peer is not `working` (finished its turn, blocked
 * on a prompt, exited to its shell, or gone). Replaces `herdr-core wait` + repeated screen reads.
 */
async function agentsWaitCommand(argv: string[], leadingFlags: OutputModeFlags): Promise<void> {
  const { flags, rest } = extractOutputFlags(argv, leadingFlags);
  const ctx = resolveOutputContext(flags);
  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { timeout: { type: "string" }, help: { type: "boolean", short: "h", default: false } },
    });
  } catch (err) {
    failGuide(ctx, "agents wait", guideParseError("agents wait", err, ["--timeout", "--json", "--ai", "--help"]), EXIT_USAGE);
  }
  const usage = formatCliCommand("hrp agents wait <device>/<agent> [--timeout 600|10m]", activeBrand().bin);
  if (parsed.values.help) {
    if (ctx.mode === "json") {
      printJsonEnvelope("agents wait help", {
        usage,
        summary: "Block until the peer is not working: idle (turn finished), blocked (needs input), exited (back to shell) or missing.",
        defaults: { timeoutSeconds: AGENT_WAIT_DEFAULT_TIMEOUT_MS / 1000 },
        exitCodes: { idle: 0, blocked: 0, exited: 1, missing: 1, timeout: 1 },
      });
    } else {
      process.stdout.write(`${usage}\n  returns when the peer stops working: idle | blocked | exited | missing (timeout default ${AGENT_WAIT_DEFAULT_TIMEOUT_MS / 1000}s)\n`);
    }
    return;
  }
  const target = parsed.positionals[0];
  if (!target) failCtx(ctx, "agents wait", "usage", `usage: ${usage}`, EXIT_USAGE, ["hrp agents list"]);
  const timeoutMs = parsed.values.timeout === undefined ? AGENT_WAIT_DEFAULT_TIMEOUT_MS : parseTimeoutSeconds(parsed.values.timeout);
  if (timeoutMs === null) failCtx(ctx, "agents wait", "usage", `--timeout must be seconds like 600 or 10m (got "${parsed.values.timeout}").`, EXIT_USAGE, [usage]);
  needConfig(ctx, "agents wait");
  const startedAt = Date.now();
  let first = await state();
  const key = resolveAgentKey(first, target);
  if (!key) failCtx(ctx, "agents wait", "not_found", `no agent matches "${target}".`, EXIT_FAIL, ["hrp agents list --all"]);
  let sawWorking = false;
  for (;;) {
    const agent = first.agents.find((a) => a.key === key);
    const outcome = agentWaitOutcome(agent);
    if (outcome === "working") sawWorking = true;
    const waitedMs = Date.now() - startedAt;
    if (outcome !== "working" || waitedMs >= timeoutMs) {
      const timedOut = outcome === "working";
      const pointer = agent?.sessionKey ? encodeThreadPointer({ deviceId: agent.deviceId, agentKey: key, sessionKey: agent.sessionKey }) : undefined;
      const data = {
        target: key,
        outcome: timedOut ? "timeout" : outcome,
        status: agent?.status ?? null,
        turn: agent?.turn ?? null,
        sawWorking,
        waitedMs,
        ...(pointer ? { threadPointer: pointer } : {}),
      };
      const readFlag = agent?.deviceId === first.deviceId ? " --local" : "";
      const next =
        outcome === "exited"
          ? [`hrp agents read ${key}${readFlag} --lines 40`, `hrp agents send --raw ${key} '<harness>'`]
          : outcome === "missing"
            ? ["hrp agents list --all"]
            : timedOut
              ? [`hrp agents wait ${key}`, `hrp agents read ${key}${readFlag} --lines 40`]
              : [pointer ? `hrp agents read ${pointer}` : `hrp agents read ${key}${readFlag} --lines 80`];
      if (timedOut || outcome === "exited" || outcome === "missing") process.exitCode = EXIT_FAIL;
      if (ctx.mode === "json") {
        const okOutcome = !timedOut && outcome !== "exited" && outcome !== "missing";
        printJsonEnvelope("agents wait", data, {
          ok: okOutcome,
          ...(okOutcome
            ? {}
            : {
                error: {
                  code: timedOut ? "WAIT_TIMEOUT" : outcome === "exited" ? "AGENT_EXITED" : "AGENT_MISSING",
                  message: timedOut
                    ? `${key} was still working after ${Math.round(waitedMs / 1000)}s`
                    : outcome === "exited"
                      ? `${key} exited back to its shell`
                      : `${key} is no longer listed`,
                },
              }),
          next,
        });
      } else {
        process.stdout.write(`hrp agents wait · ${key} · ${data.outcome} after ${Math.round(waitedMs / 1000)}s${sawWorking ? "" : " (was not working when the wait started)"}\nnext: ${next.join(" | ")}\n`);
      }
      return;
    }
    await delay(HRP_POLL_MS);
    first = await state();
  }
}

// ---------------------------------------------------------------------------
// Calendar tasks (`hrp tasks list|add|batch`, alias `hrp task`)
// ---------------------------------------------------------------------------

function printTasksHelp(ctx: OutputContext): void {
  const bin = activeBrand().bin;
  const examples = formatCliList([
    "hrp tasks list --date today --json",
    "hrp tasks add '对齐首店包体' --date 2026-12-15 --time 09:30-10:30 --priority p0 --goal '确认发版窗口' --wake",
    "hrp tasks batch --file tasks.json --json",
    "cat tasks.json | hrp tasks batch --json",
  ], bin)!;
  if (ctx.mode === "json") {
    printJsonEnvelope(
      "tasks help",
      brandHelpPayload({
        command: "tasks",
        aliases: ["hrp task"],
        endpoint: HOST_TASKS_PATH,
        maxBatchPerRequest: HOST_TASKS_MAX_BATCH,
        subcommands: [
          "hrp tasks [list] [--date YYYY-MM-DD|today|backlog] [--status todo|doing|review|done] [--priority p0|p1|p2] [--source hrp|manual|assistant|upstream] [--query TEXT] [--limit N]",
          "hrp tasks add <title> [--title TEXT] [--date YYYY-MM-DD|today|backlog] [--time HH:MM|HH:MM-HH:MM] [--priority p0|p1|p2] [--status todo|doing|review|done] [--goal TEXT] [--notes TEXT] [--wake|--no-wake] [--id ID] [--ref TEXT] [--url URL] [--space KEY] [--assignee KEY]",
          "hrp tasks batch [--file <path.json> | --stdin]  (JSON array `[...]` or `{ \"tasks\": [...] }`; auto-chunks >60)",
        ],
        examples,
      }, bin),
      { next: examples.slice(0, 3) },
    );
    return;
  }
  const lines = [
    "hrp tasks — list, create, or batch-import calendar tasks directly via /v1/host/tasks (alias: hrp task)",
    "usage:",
    "  hrp tasks [list] [--date YYYY-MM-DD|today|backlog] [--status todo|doing|review|done] [--priority p0|p1|p2] [--query TEXT] [--limit N]",
    "  hrp tasks add <title> [--date YYYY-MM-DD|today|backlog] [--time HH:MM|HH:MM-HH:MM] [--priority p0|p1|p2] [--goal TEXT] [--notes TEXT] [--wake|--no-wake] [--id ID]",
    `  hrp tasks batch [--file <path.json> | --stdin]   (JSON array or { "tasks": [...] }; auto-chunks in batches of ${HOST_TASKS_MAX_BATCH})`,
    "aliases: ls -> list · create|new -> add · import -> batch · --date_key/--scheduled-time/--note/--q accepted",
    "examples:",
    ...examples.map((e) => `  ${e}`),
  ];
  writeBrandedLines(lines, bin);
}

interface PartialBatchCommitState {
  committedBeforeError: number;
  committedChunks: number;
  failedChunkIndex: number;
  remainingCount: number;
  committedTaskIds: string[];
}

/**
 * Authenticated HTTP request to `/v1/host/tasks` with:
 * - Honest post-send transport uncertainty (`uncertain: true, changed: null`) when a POST fails
 *   after transmission or returns a truncated/malformed HTTP 200 receipt.
 * - Strict receipt validation before callers iterate `res.tasks`.
 */
async function requestHostTasks<T>(
  ctx: OutputContext,
  command: string,
  cfg: HostConfig,
  path: string,
  init: {
    method?: "GET" | "POST";
    body?: unknown;
    expect: "list" | "write";
    dryRun?: boolean;
    allowLegacyWriteFallback?: boolean;
    inFlightChunkSize?: number;
    partial?: PartialBatchCommitState;
  },
): Promise<T> {
  const method = init.method ?? (init.body ? "POST" : "GET");
  // Every POST — including `dryRun: true` preflights, because an older relay ignoring `dryRun` could have committed —
  // must report `uncertain: true, changed: null` on transport drops, 5xx, or invalid/truncated HTTP 200 receipts.
  const mayHaveMutated = method === "POST";
  const inFlightChunkSize = init.inFlightChunkSize ?? (mayHaveMutated ? 1 : 0);
  const partial = init.partial && init.partial.committedBeforeError > 0 ? init.partial : undefined;
  const committedBeforeError = partial?.committedBeforeError ?? 0;

  const definiteErrorData: Record<string, unknown> = partial
    ? {
        changed: true,
        uncertain: false,
        committedBeforeError,
        committedChunks: partial.committedChunks,
        failedChunkIndex: partial.failedChunkIndex,
        remainingCount: partial.remainingCount,
        committedTaskIds: partial.committedTaskIds,
      }
    : { changed: false, uncertain: false };

  const uncertainErrorData: Record<string, unknown> = {
    changed: mayHaveMutated ? null : false,
    uncertain: mayHaveMutated,
    committedBeforeError,
    ...(mayHaveMutated ? { inFlightChunkSize } : {}),
    ...(partial
      ? {
          committedChunks: partial.committedChunks,
          failedChunkIndex: partial.failedChunkIndex,
          remainingCount: partial.remainingCount,
          committedTaskIds: partial.committedTaskIds,
        }
      : {}),
  };

  const partialSuffix = partial
    ? ` (WARNING: ${committedBeforeError} task(s) from ${partial.committedChunks} earlier chunk(s) ALREADY committed before chunk #${partial.failedChunkIndex} failed; do NOT blindly replay already-committed tasks.)`
    : "";
  const uncertainHint = init.dryRun
    ? "A dry-run preflight POST failed ambiguously; an older relay that ignores `dryRun` may have already committed this chunk. Check `hrp tasks list --json` before retrying to avoid duplicate tasks."
    : "The in-flight write may have already committed on the relay before the response was lost or truncated. Check `hrp tasks list --json` before retrying to avoid duplicate tasks.";

  let res: Response;
  try {
    res = await fetch(cfg.server.replace(/\/+$/, "") + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.token}`,
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    const baseMsg = unreachable(cfg.server, e).message;
    if (mayHaveMutated) {
      failGuide(
        ctx,
        command,
        {
          code: "relay_unreachable",
          message: `${baseMsg} — write outcome for ${inFlightChunkSize} in-flight task(s) is uncertain.${partialSuffix}`,
          hint: uncertainHint,
          next: ["hrp tasks list --json", "hrp status"],
        },
        EXIT_FAIL,
        uncertainErrorData,
      );
    }
    failCtx(ctx, command, "relay_unreachable", baseMsg, EXIT_FAIL, ["hrp status"], definiteErrorData);
  }

  let rawText: string;
  try {
    rawText = await res.text();
  } catch (e) {
    const msg = `response stream dropped while reading HTTP ${res.status}: ${(e as Error).message}`;
    if (mayHaveMutated) {
      failGuide(
        ctx,
        command,
        {
          code: "INVALID_RECEIPT",
          message: `${msg} — write outcome for ${inFlightChunkSize} in-flight task(s) is uncertain.${partialSuffix}`,
          hint: uncertainHint,
          next: ["hrp tasks list --json", "hrp status"],
        },
        EXIT_FAIL,
        uncertainErrorData,
      );
    }
    failCtx(ctx, command, "INVALID_RECEIPT", msg, EXIT_FAIL, ["hrp status"], definiteErrorData);
  }

  let parsed: unknown = null;
  let parseErr: string | null = null;
  if (rawText.trim()) {
    try {
      parsed = JSON.parse(rawText);
    } catch (e) {
      parseErr = (e as Error).message;
    }
  } else {
    parseErr = "empty response body";
  }

  const errObj =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? ((parsed as Record<string, unknown>).error as { code?: string; message?: string } | undefined)
      : undefined;

  if (res.status === 401) {
    failCtx(ctx, command, "unauthorized", `${errObj?.message ?? "relay rejected host token (401)"}${partialSuffix}`, EXIT_AUTH, ["hrp status", "hrp login"], definiteErrorData);
  }
  if (res.status === 404) {
    failGuide(
      ctx,
      command,
      {
        code: "HOST_TASKS_UNSUPPORTED",
        message: `relay does not expose ${HOST_TASKS_PATH} yet (HTTP 404).${partialSuffix}`,
        hint: "Upgrade the relay server to a build that supports `/v1/host/tasks` (v0.3.28+).",
        next: ["hrp status", "hrp version --check"],
      },
      EXIT_FAIL,
      definiteErrorData,
    );
  }
  if (!res.ok) {
    const code = errObj?.code ?? (res.status === 409 ? "conflict" : res.status === 400 ? "bad_request" : `http_${res.status}`);
    if (mayHaveMutated && res.status >= 500) {
      const message = `${errObj?.message ?? `HTTP ${res.status}`} — write outcome for ${inFlightChunkSize} in-flight task(s) is uncertain.${partialSuffix}`;
      failGuide(
        ctx,
        command,
        {
          code,
          message,
          hint: uncertainHint,
          next: ["hrp tasks list --json", "hrp status"],
        },
        EXIT_FAIL,
        uncertainErrorData,
      );
    }
    const message = `${errObj?.message ?? `HTTP ${res.status}`}${partialSuffix}`;
    failCtx(ctx, command, code, message, res.status === 400 || res.status === 422 ? EXIT_USAGE : EXIT_FAIL, ["hrp tasks --help"], definiteErrorData);
  }

  let valid = false;
  if (init.expect === "list") {
    valid = isValidHostTasksListResponse(parsed);
  } else if (init.dryRun) {
    valid =
      isValidHostTasksWriteResponse(parsed, { expectedCount: inFlightChunkSize, expectDryRun: true }) ||
      (init.allowLegacyWriteFallback === true && isLegacyHostTasksCommitFallback(parsed, inFlightChunkSize));
  } else {
    valid = isValidHostTasksWriteResponse(parsed, { expectedCount: inFlightChunkSize, expectDryRun: false });
  }
  if (parseErr || !valid) {
    const reason = parseErr
      ? `truncated or malformed JSON receipt (${parseErr})`
      : init.expect === "list"
        ? "invalid HTTP 200 task list receipt"
        : init.dryRun
          ? `invalid dry-run receipt (expected ${inFlightChunkSize} distinct task(s) with dryRun: true or a valid legacy commit receipt)`
          : `invalid write receipt (expected ${inFlightChunkSize} distinct valid task(s) with matching count and positive version)`;
    failGuide(
      ctx,
      command,
      {
        code: "INVALID_RECEIPT",
        message: `relay returned HTTP ${res.status} with ${reason}.${partialSuffix}`,
        ...(mayHaveMutated ? { hint: uncertainHint } : {}),
        next: ["hrp tasks list --json", "hrp status"],
      },
      EXIT_FAIL,
      uncertainErrorData,
    );
  }
  return parsed as T;
}

function renderTaskListRows(ctx: OutputContext, command: string, res: HostTasksListResponse): void {
  const next = res.tasks.length
    ? ["hrp tasks add '<title>' --date today --time 10:00-11:00", "hrp tasks batch --file tasks.json"]
    : ["hrp tasks add '<title>' --date today --priority p1", "hrp tasks batch --file tasks.json"];
  if (ctx.mode === "json") {
    printJsonEnvelope(command, res, { next });
    return;
  }
  if (ctx.mode === "ai") {
    const lines = [`hrp tasks · ok · ${res.returned}/${res.total} task(s)`];
    if (!res.tasks.length) {
      lines.push("no tasks matched.");
    } else {
      lines.push(
        formatMarkdownTable(
          ["id", "date", "time", "prio", "status", "wake", "source", "title"],
          res.tasks.map((t) => [
            t.id,
            t.dateKey,
            t.scheduledTime ?? "-",
            t.priority.toUpperCase(),
            t.status,
            t.triggerAssistant ? "yes" : "-",
            t.source,
            t.title.slice(0, 64),
          ]),
        ),
      );
    }
    lines.push(`next: ${next.join(" | ")}`);
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }
  const st = createStyle(ctx);
  if (!res.tasks.length) {
    process.stdout.write(`${st.dot("off")} 暂无匹配的日历任务\n`);
    return;
  }
  const lines = [st.section("日历任务", "cyan", `${res.returned}/${res.total} 条`)];
  for (const t of res.tasks) {
    const when = t.scheduledTime ? `${t.dateKey} ${t.scheduledTime}` : t.dateKey;
    const wakeTag = t.triggerAssistant ? ` ${st.amber("[唤醒]")}` : "";
    lines.push(`  ${st.cyan(t.id.padEnd(18))} ${when.padEnd(23)} ${t.priority.toUpperCase()} ${t.status.padEnd(6)} ${t.title}${wakeTag}`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

function renderTasksWriteResult(
  ctx: OutputContext,
  command: string,
  data: { count: number; createdCount?: number; updatedCount?: number; version: number; chunks?: number; task?: WorkspaceTask; tasks: WorkspaceTask[] },
): void {
  const next = ["hrp tasks list --json"];
  if (ctx.mode === "json") {
    printJsonEnvelope(command, data, { next });
    return;
  }
  if (ctx.mode === "ai") {
    const lines = [`hrp ${command} · ok · ${data.count} task(s) synced (version=${data.version})`];
    lines.push(
      formatMarkdownTable(
        ["id", "date", "time", "prio", "wake", "title"],
        data.tasks.slice(0, 20).map((t) => [
          t.id,
          t.dateKey,
          t.scheduledTime ?? "-",
          t.priority.toUpperCase(),
          t.triggerAssistant ? "yes" : "-",
          t.title.slice(0, 64),
        ]),
      ),
    );
    if (data.tasks.length > 20) lines.push(`...and ${data.tasks.length - 20} more (use --json for full list).`);
    lines.push(`next: ${next.join(" | ")}`);
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }
  const st = createStyle(ctx);
  const lines = [`${st.dot("ok")} 已同步 ${data.count} 条日历任务 ${st.dim(`(version ${data.version})`)}`];
  for (const t of data.tasks.slice(0, 12)) {
    const when = t.scheduledTime ? `${t.dateKey} ${t.scheduledTime}` : t.dateKey;
    lines.push(`  ${st.cyan(t.id)} · ${when} · ${t.priority.toUpperCase()} · ${t.title}`);
  }
  if (data.tasks.length > 12) lines.push(st.dim(`  … 以及另外 ${data.tasks.length - 12} 条`));
  process.stdout.write(`${lines.join("\n")}\n`);
}

async function tasksCommand(argv: string[], leadingFlags: OutputModeFlags): Promise<void> {
  const lead = extractLeadingOutputFlags(argv);
  const mergedLead: OutputModeFlags = { ...leadingFlags, ...lead.flags };
  const [rawFirst, ...afterFirst] = lead.rest;
  if (rawFirst === "help" || rawFirst === "-h" || rawFirst === "--help") {
    const { flags } = extractOutputFlags(afterFirst, mergedLead);
    printTasksHelp(resolveOutputContext(flags));
    return;
  }

  const subLower = rawFirst?.toLowerCase();
  const canonicalSub =
    !rawFirst || rawFirst.startsWith("-") || subLower === "list" || subLower === "ls"
      ? "list"
      : subLower === "add" || subLower === "create" || subLower === "new"
        ? "add"
        : subLower === "batch" || subLower === "import"
          ? "batch"
          : null;

  if (!canonicalSub) {
    const { flags } = extractOutputFlags(afterFirst, mergedLead);
    failGuide(resolveOutputContext(flags), `tasks ${rawFirst}`, guideUnknownTasksSubcommand(rawFirst!), EXIT_USAGE, { changed: false });
  }

  const subArgv =
    !rawFirst || rawFirst.startsWith("-") ? lead.rest : afterFirst;
  const { flags, rest } = extractOutputFlags(subArgv, mergedLead);
  const ctx = resolveOutputContext(flags);

  if (canonicalSub === "list") {
    let parsed;
    try {
      parsed = parseArgs({
        args: normalizeTasksArgv(rest),
        allowPositionals: true,
        options: {
          date: { type: "string", short: "d" },
          status: { type: "string" },
          priority: { type: "string", short: "p" },
          source: { type: "string" },
          query: { type: "string", short: "q" },
          limit: { type: "string" },
          help: { type: "boolean", short: "h", default: false },
        },
      });
    } catch (err) {
      failGuide(ctx, "tasks list", guideParseError("tasks list", err, TASKS_LIST_VALID_FLAGS), EXIT_USAGE);
    }
    if (parsed.values.help) {
      printTasksHelp(ctx);
      return;
    }
    if (parsed.positionals.length > 0) {
      failCtx(ctx, "tasks list", "usage", `unexpected positional argument "${parsed.positionals[0]}" (use --query <text> to search).`, EXIT_USAGE, ["hrp tasks --help"]);
    }
    const cfg = needConfig(ctx, "tasks list");
    const qs = new URLSearchParams();
    if (parsed.values.date) qs.set("date", parsed.values.date);
    if (parsed.values.status) qs.set("status", parsed.values.status);
    if (parsed.values.priority) qs.set("priority", parsed.values.priority);
    if (parsed.values.source) qs.set("source", parsed.values.source);
    if (parsed.values.query) qs.set("query", parsed.values.query);
    if (parsed.values.limit) qs.set("limit", parsed.values.limit);
    const path = qs.size > 0 ? `${HOST_TASKS_PATH}?${qs.toString()}` : HOST_TASKS_PATH;
    const res = await requestHostTasks<HostTasksListResponse>(ctx, "tasks list", cfg, path, { method: "GET", expect: "list" });
    renderTaskListRows(ctx, "tasks list", res);
    return;
  }

  if (canonicalSub === "add") {
    let parsed;
    try {
      parsed = parseArgs({
        args: normalizeTasksArgv(rest),
        allowPositionals: true,
        options: {
          title: { type: "string" },
          date: { type: "string", short: "d" },
          time: { type: "string", short: "t" },
          "trigger-at": { type: "string" },
          priority: { type: "string", short: "p" },
          status: { type: "string" },
          goal: { type: "string" },
          notes: { type: "string" },
          wake: { type: "boolean", default: false },
          "no-wake": { type: "boolean", default: false },
          id: { type: "string" },
          ref: { type: "string" },
          url: { type: "string" },
          space: { type: "string" },
          assignee: { type: "string" },
          help: { type: "boolean", short: "h", default: false },
        },
      });
    } catch (err) {
      failGuide(ctx, "tasks add", guideParseError("tasks add", err, TASKS_ADD_VALID_FLAGS), EXIT_USAGE, { changed: false });
    }
    const { values, positionals } = parsed;
    if (values.help) {
      printTasksHelp(ctx);
      return;
    }
    if (values.wake && values["no-wake"]) {
      failCtx(ctx, "tasks add", "usage", "cannot pass both --wake and --no-wake.", EXIT_USAGE, ["hrp tasks --help"], { changed: false });
    }
    const title = (values.title ?? positionals.join(" ")).trim();
    if (!title) {
      failGuide(
        ctx,
        "tasks add",
        {
          code: "usage",
          message: "missing task title: pass `<title>` or `--title <text>`.",
          example: "hrp tasks add '对齐首店包体' --date 2026-12-15 --time 09:30-10:30 --priority p0",
          next: ["hrp tasks --help"],
        },
        EXIT_USAGE,
        { changed: false },
      );
    }
    const payload: Record<string, unknown> = { title };
    if (values.date !== undefined) payload.dateKey = values.date;
    if (values.time !== undefined) payload.scheduledTime = values.time;
    if (values["trigger-at"] !== undefined) payload.triggerAt = values["trigger-at"];
    if (values.priority !== undefined) payload.priority = values.priority;
    if (values.status !== undefined) payload.status = values.status;
    if (values.goal !== undefined) payload.goal = values.goal;
    if (values.notes !== undefined) payload.notes = values.notes;
    if (values.wake) payload.triggerAssistant = true;
    else if (values["no-wake"]) payload.triggerAssistant = false;
    if (values.id !== undefined) payload.id = values.id;
    if (values.ref !== undefined) payload.sourceRef = values.ref;
    if (values.url !== undefined) payload.sourceUrl = values.url;
    if (values.space !== undefined) payload.spaceKey = values.space;
    if (values.assignee !== undefined) payload.assigneeAgentKey = values.assignee;

    const cfg = needConfig(ctx, "tasks add");
    const res = await requestHostTasks<HostTasksWriteResponse>(ctx, "tasks add", cfg, HOST_TASKS_PATH, {
      method: "POST",
      expect: "write",
      inFlightChunkSize: 1,
      body: payload,
    });
    renderTasksWriteResult(ctx, "tasks add", {
      count: res.count,
      ...(res.createdCount !== undefined ? { createdCount: res.createdCount } : {}),
      ...(res.updatedCount !== undefined ? { updatedCount: res.updatedCount } : {}),
      version: res.version,
      ...(res.task ? { task: res.task } : {}),
      tasks: res.tasks,
    });
    return;
  }

  // canonicalSub === "batch"
  let parsed;
  try {
    parsed = parseArgs({
      args: normalizeTasksArgv(rest),
      allowPositionals: true,
      options: {
        file: { type: "string", short: "f" },
        stdin: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    failGuide(ctx, "tasks batch", guideParseError("tasks batch", err, TASKS_BATCH_VALID_FLAGS), EXIT_USAGE, { changed: false });
  }
  const { values, positionals } = parsed;
  if (values.help) {
    printTasksHelp(ctx);
    return;
  }
  const filePath = values.file ?? positionals[0];
  let rawJson: string;
  if (filePath && filePath !== "-") {
    try {
      rawJson = readFileSync(filePath, "utf8");
    } catch (e) {
      failCtx(ctx, "tasks batch", "read_failed", `cannot read "${filePath}": ${(e as Error).message}`, EXIT_FAIL, ["hrp tasks --help"], { changed: false });
    }
  } else if (values.stdin || filePath === "-" || !process.stdin.isTTY) {
    rawJson = await readAllStdin();
  } else {
    failGuide(
      ctx,
      "tasks batch",
      {
        code: "usage",
        message: "pass `--file <tasks.json>` or pipe JSON via stdin.",
        example: "hrp tasks batch --file tasks.json --json",
        next: ["hrp tasks --help"],
      },
      EXIT_USAGE,
      { changed: false },
    );
  }

  const batchParsed = parseBatchTasksPayload(rawJson);
  if ("error" in batchParsed) {
    failGuide(ctx, "tasks batch", batchParsed.error, EXIT_USAGE, { changed: false });
  }

  const cfg = needConfig(ctx, "tasks batch");
  const allCreated: WorkspaceTask[] = [];
  let createdCount = 0;
  let updatedCount = 0;
  let lastVersion = 0;
  let chunks = 0;
  // Pin one concrete YYYY-MM-DD from the Relay so `"today"` / omitted-date items across chunks 2..N
  // never split across midnight and always honor the Relay's authoritative timezone.
  let pinnedTodayKey: string | undefined;
  const extractTodayKey = (res: HostTasksWriteResponse, chunk: Record<string, unknown>[]): string | undefined => {
    if (typeof res.todayKey === "string" && /^\d{4}-\d{2}-\d{2}$/.test(res.todayKey)) return res.todayKey;
    for (let j = 0; j < chunk.length && j < res.tasks.length; j += 1) {
      const item = chunk[j]!;
      const rawD = item.dateKey ?? item.date_key ?? item.date;
      const isToday = rawD === undefined || rawD === "" || rawD === "today";
      const resolved = res.tasks[j]?.dateKey;
      if (isToday && typeof resolved === "string" && /^\d{4}-\d{2}-\d{2}$/.test(resolved)) return resolved;
    }
    return undefined;
  };

  // Phase 1: for multi-chunk batches (>60), run zero-write Relay dry-run validation across ALL chunks
  // BEFORE committing chunk 1 so reverse-TZ DST gaps (e.g. CLI Shanghai -> Relay NY 2026-03-08 02:30)
  // or 409 conflicts on later chunks fail cleanly with 0 rows persisted.
  let commitStartOffset = 0;
  if (batchParsed.tasks.length > HOST_TASKS_MAX_BATCH) {
    for (let offset = 0; offset < batchParsed.tasks.length; offset += HOST_TASKS_MAX_BATCH) {
      const chunk = batchParsed.tasks.slice(offset, offset + HOST_TASKS_MAX_BATCH);
      const pre = await requestHostTasks<HostTasksWriteResponse>(ctx, "tasks batch", cfg, HOST_TASKS_PATH, {
        method: "POST",
        expect: "write",
        dryRun: true,
        allowLegacyWriteFallback: offset === 0,
        inFlightChunkSize: chunk.length,
        body: { dryRun: true, ...(pinnedTodayKey ? { todayKey: pinnedTodayKey } : {}), tasks: chunk },
      });
      if (!pinnedTodayKey) pinnedTodayKey = extractTodayKey(pre, chunk);
      // Safety guard: if an older relay ignored `dryRun: true` and actually committed chunk 1,
      // record it and resume committing from chunk 2 without double-writing.
      if (pre.dryRun !== true) {
        allCreated.push(...pre.tasks);
        createdCount += pre.createdCount ?? pre.tasks.length;
        updatedCount += pre.updatedCount ?? 0;
        lastVersion = pre.version;
        chunks += 1;
        commitStartOffset = offset + HOST_TASKS_MAX_BATCH;
        break;
      }
    }
  }

  for (let offset = commitStartOffset; offset < batchParsed.tasks.length; offset += HOST_TASKS_MAX_BATCH) {
    const chunk = batchParsed.tasks.slice(offset, offset + HOST_TASKS_MAX_BATCH);
    const res = await requestHostTasks<HostTasksWriteResponse>(ctx, "tasks batch", cfg, HOST_TASKS_PATH, {
      method: "POST",
      expect: "write",
      inFlightChunkSize: chunk.length,
      body: pinnedTodayKey ? { todayKey: pinnedTodayKey, tasks: chunk } : { tasks: chunk },
      ...(allCreated.length > 0
        ? {
            partial: {
              committedBeforeError: allCreated.length,
              committedChunks: chunks,
              failedChunkIndex: chunks + 1,
              remainingCount: batchParsed.tasks.length - offset,
              committedTaskIds: allCreated.map((t) => t.id),
            },
          }
        : {}),
    });
    if (!pinnedTodayKey) pinnedTodayKey = extractTodayKey(res, chunk);
    allCreated.push(...res.tasks);
    createdCount += res.createdCount ?? res.tasks.length;
    updatedCount += res.updatedCount ?? 0;
    lastVersion = res.version;
    chunks += 1;
  }
  renderTasksWriteResult(ctx, "tasks batch", {
    count: allCreated.length,
    createdCount,
    updatedCount,
    version: lastVersion,
    chunks,
    tasks: allCreated,
  });
}

function printLogsHelp(ctx: OutputContext): void {
  const bin = activeBrand().bin;
  const examples = formatCliList([
    "hrp logs --side both --since 15m --limit 50",
    "hrp logs --side local --level warn --limit 30 --ai",
    "hrp logs --side both --kind ui.page --since 15m --json",
    "hrp logs --side relay -f",
  ], bin)!;
  if (ctx.mode === "json") {
    printJsonEnvelope(
      "logs help",
      {
        usage: formatCliCommand("hrp logs [--side local|relay|both] [--limit N] [--since 15m] [--kind <prefix>] [--level debug|info|warn|error] [--source <src>] [--device <id>] [--text <q>] [-f] [--json|--ai|--human]", bin),
        defaults: { side: "both", limit: 50, since: "1h" },
        sources: ["desktop", "hostd", "relay"],
        examples,
      },
      { next: examples.slice(0, 2) },
    );
    return;
  }
  if (ctx.mode === "ai") {
    writeBrandedLines([
      "hrp logs · dual-side diagnostics (desktop + hostd + relay)",
      "usage: hrp logs [--side local|relay|both] [--limit 50] [--since 15m] [--kind <prefix>] [--level info|warn|error] [--source <src>] [--text <q>] [-f] [--json|--ai|--human]",
      "sources: desktop (herdr-pocket-desktop.log) | hostd (hostd.log) | relay (/v1/logs)",
      `next: ${examples.slice(0, 3).join(" | ")}`,
    ], bin);
    return;
  }
  const st = createStyle(ctx);
  const lines = [
    st.section("双端日志分析", "cyan", "desktop · hostd · relay"),
    st.cmdRow("--side local|relay|both", "日志来源范围（默认 both，按时间归并）", undefined, 30),
    st.cmdRow("--limit <N>", "返回最新 N 条（默认 50，上限 2000）", undefined, 30),
    st.cmdRow("--since <15m|1h|7d|all>", "时间窗口（默认 1h）", undefined, 30),
    st.cmdRow("--kind <prefix>", "按事件类别前缀过滤（如 ui.page / browser）", undefined, 30),
    st.cmdRow("--level debug|info|warn|error", "最低日志级别", undefined, 30),
    st.cmdRow("--source / --device / --text", "按来源、设备或关键字筛选", undefined, 30),
    st.cmdRow("-f, --follow", "持续跟踪 Relay 新增日志", undefined, 30),
    "",
    `${st.dim("示例")}  ${st.cyan(examples[0]!)}   ${st.dim("·")}   ${st.cyan(examples[1]!)}`,
  ];
  writeBrandedLines(lines, bin);
}

async function logs(argv: string[], leadingFlags: OutputModeFlags): Promise<void> {
  const { flags, rest } = extractOutputFlags(argv, leadingFlags);
  const ctx = resolveOutputContext(flags);

  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      allowPositionals: false,
      options: {
        side: { type: "string", default: "both" },
        since: { type: "string", default: "1h" },
        device: { type: "string" },
        kind: { type: "string" },
        level: { type: "string" },
        source: { type: "string" },
        text: { type: "string" },
        limit: { type: "string", default: "50" },
        follow: { type: "boolean", short: "f", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    failCtx(ctx, "logs", "usage", (err as Error).message, EXIT_USAGE, ["hrp logs --help"]);
  }

  const { values } = parsed;
  if (values.help) {
    printLogsHelp(ctx);
    return;
  }

  let side;
  let level;
  let limit;
  let cutoffMs;
  try {
    side = parseLogSide(values.side);
    level = parseLogLevel(values.level);
    limit = parseLogLimit(values.limit, 50);
    cutoffMs = parseSinceCutoff(values.since);
  } catch (err) {
    failCtx(ctx, "logs", "usage", (err as Error).message, EXIT_USAGE, ["hrp logs --help"]);
  }

  const batches: DualLogEntry[][] = [];
  const warnings: string[] = [];
  let localPaths: ReturnType<typeof readLocalDualLogs>["paths"] | null = null;
  let relayLastId = 0;

  if (side === "local" || side === "both") {
    const local = readLocalDualLogs();
    localPaths = local.paths;
    batches.push(local.entries);
    warnings.push(...local.warnings);
  }

  const buildRelayQuery = (after?: number) => {
    const q = new URLSearchParams();
    if (after) q.set("after", String(after));
    else q.set("since", values.since === "all" || values.since === "0" ? "14d" : values.since!);
    if (values.device) q.set("device", values.device);
    if (values.kind) q.set("kind", values.kind);
    if (level) q.set("level", level);
    if (values.text) q.set("text", values.text);
    // Only pass `--source` to Relay when it is not a local-only tag (`desktop`/`hostd`).
    if (values.source && values.source !== "desktop" && values.source !== "hostd") {
      q.set("source", values.source);
    }
    q.set("limit", after ? "1000" : String(Math.min(500, Math.max(limit * 2, 100))));
    return `/v1/logs?${q}`;
  };

  let cfg: HostConfig | null = null;
  if (side === "relay" || side === "both") {
    cfg = loadConfig();
    if (!cfg) {
      if (side === "relay") {
        needConfig(ctx, "logs");
      } else {
        warnings.push("relay not configured in hostd.json (showing local logs only)");
      }
    } else {
      try {
        const res = await http<{ entries: LogEntry[] }>(cfg.server, buildRelayQuery(), { token: cfg.token });
        const relayList = Array.isArray(res.entries) ? res.entries : [];
        if (relayList.length) relayLastId = relayList[relayList.length - 1]!.id;
        batches.push(relayList.map(mapRelayLogEntry));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (side === "relay") {
          failCtx(ctx, "logs", "relay_unreachable", msg, EXIT_FAIL, ["hrp logs --side local"]);
        }
        warnings.push(`relay unavailable: ${msg}`);
      }
    }
  }

  const merged = filterAndMergeDualLogs(batches, {
    cutoffMs,
    level,
    kind: values.kind,
    source: values.source,
    text: values.text,
    limit,
  });

  if (values.follow) {
    const printStreamLine = (e: DualLogEntry) => {
      if (ctx.mode === "json") {
        console.log(JSON.stringify(e));
        return;
      }
      const t = new Date(e.ts).toLocaleString("zh-CN", {
        hour12: false,
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
      const who = e.subsource && e.subsource !== e.source ? `${e.source}/${e.subsource}` : e.source;
      const data = e.data
        ? `  ${Object.entries(e.data).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(" ")}`
        : "";
      console.log(`${t} ${e.level.toUpperCase().padEnd(5)} ${who} ${e.kind}: ${e.msg}${data}`);
    };
    for (const e of merged) printStreamLine(e);
    if (side === "local" || !cfg) {
      if (!cfg && side !== "local") {
        console.error("relay not configured; cannot follow relay logs.");
      }
      return;
    }
    if (!relayLastId) {
      const newest = await http<{ entries: LogEntry[] }>(cfg.server, "/v1/logs?since=14d&limit=1", { token: cfg.token }).catch(() => ({ entries: [] }));
      relayLastId = newest.entries[0]?.id ?? 0;
    }
    for (;;) {
      await new Promise((r) => setTimeout(r, 3000));
      let nextEntries: LogEntry[] = [];
      try {
        ({ entries: nextEntries } = await http<{ entries: LogEntry[] }>(cfg.server, buildRelayQuery(relayLastId), {
          token: cfg.token,
        }));
      } catch (e) {
        console.error(`(${e instanceof Error ? e.message : String(e)}; retrying)`);
        continue;
      }
      for (const raw of nextEntries) {
        const mapped = mapRelayLogEntry(raw);
        if (values.kind && !mapped.kind.toLowerCase().startsWith(values.kind.toLowerCase())) continue;
        printStreamLine(mapped);
      }
      if (nextEntries.length) relayLastId = nextEntries[nextEntries.length - 1]!.id;
    }
  }

  const next = [
    side === "local" ? "hrp logs --side both --since 15m --ai" : "hrp logs --side local --limit 30 --ai",
    "hrp logs --level warn --since 15m --ai",
  ];

  if (ctx.mode === "json") {
    const counts = { total: merged.length, desktop: 0, hostd: 0, relay: 0 };
    for (const e of merged) counts[e.source] += 1;
    printJsonEnvelope(
      "logs",
      {
        side,
        since: values.since,
        limit,
        filters: {
          level: level ?? null,
          kind: values.kind ?? null,
          source: values.source ?? null,
          device: values.device ?? null,
          text: values.text ?? null,
        },
        ...(localPaths
          ? {
              localPaths: {
                desktop: localPaths.desktopPath,
                desktopExists: localPaths.desktopExists,
                hostd: localPaths.hostdPaths,
                hostdExisting: localPaths.hostdExistingPaths,
              },
            }
          : {}),
        counts,
        warnings,
        entries: merged,
      },
      { next },
    );
    return;
  }

  if (ctx.mode === "ai") {
    process.stdout.write(formatDualLogsAi({ side, since: values.since!, limit, entries: merged, warnings, next }));
    return;
  }

  process.stdout.write(formatDualLogsHuman(ctx, { side, since: values.since!, limit, entries: merged, warnings }));
}

async function talk(cmd: "read" | "send" | "keys" | "stop", argv: string[], leadingFlags: OutputModeFlags, expectedShell?: string): Promise<void> {
  // For `send`/`keys`, only consume output flags appearing BEFORE the target so message text is never stripped.
  const extracted =
    cmd === "read" || cmd === "stop"
      ? extractOutputFlags(argv, leadingFlags)
      : (() => {
          const lead = extractLeadingOutputFlags(argv);
          return { flags: { ...leadingFlags, ...lead.flags }, rest: lead.rest };
        })();
  const ctx = resolveOutputContext(extracted.flags);

  let parsed;
  try {
    parsed = parseArgs({
      args: extracted.rest,
      allowPositionals: true,
      options: {
        lines: { type: "string" },
        view: { type: "string" },
        "max-bytes": { type: "string" },
        ...(cmd === "read" ? { local: { type: "boolean" as const, default: false } } : {}),
        ...(cmd === "send" ? { raw: { type: "boolean" as const } } : {}),
        before: { type: "string" },
        mode: { type: "string", short: "m" },
        interrupt: { type: "boolean", default: false },
        restart: { type: "boolean", default: false },
        steer: { type: "boolean", default: false },
        queue: { type: "boolean", default: false },
        kill: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    failCtx(ctx, `agents ${cmd}`, "usage", (err as Error).message, EXIT_USAGE, [
      cmd === "read" ? "hrp agents read --help" : "hrp agents --help",
    ]);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    if (cmd === "read") printAgentsReadHelp(ctx);
    else printAgentsHelp(ctx);
    return;
  }

  const [target, ...words] = positionals;

  if (cmd === "read") {
    if (!target) {
      failCtx(
        ctx,
        "agents read",
        "usage",
        "usage: hrp agents read <device>/<agent> [--lines N] | hrp agents read <thread-pointer> [--max-bytes B] [--before CURSOR]",
        EXIT_USAGE,
        ["hrp where", "hrp agents list"],
        { changed: false },
      );
    }

    const rawView = values.view?.trim().toLowerCase();
    if (rawView !== undefined && rawView !== "terminal" && rawView !== "thread") {
      failCtx(
        ctx,
        "agents read",
        "usage",
        `invalid --view "${values.view}" (expected terminal|thread).`,
        EXIT_USAGE,
        ["hrp agents read --help"],
        { changed: false },
      );
    }

    const pointerTarget = isThreadPointer(target);
    if (pointerTarget && rawView === "terminal") {
      failCtx(
        ctx,
        "agents read",
        SPATIAL_ERROR_CODES.THREAD_VIEW_REQUIRED,
        "THREAD_VIEW_REQUIRED: a thread pointer must be read with --view thread (omit --view or pass --view thread). Nothing changed.",
        EXIT_USAGE,
        [`hrp agents read ${target}`],
        { changed: false },
      );
    }

    const effectiveView: "terminal" | "thread" = pointerTarget ? "thread" : (rawView as "terminal" | "thread" | undefined) ?? "terminal";

    if (effectiveView === "terminal" && (values.before !== undefined || values["max-bytes"] !== undefined)) {
      failCtx(
        ctx,
        "agents read",
        SPATIAL_ERROR_CODES.THREAD_VIEW_REQUIRED,
        "THREAD_VIEW_REQUIRED: --before and --max-bytes require --view thread (or a thread:... pointer). Nothing changed.",
        EXIT_USAGE,
        [`hrp agents read ${target} --view thread`],
        { changed: false },
      );
    }

    if (effectiveView === "thread" && values.lines !== undefined) {
      failCtx(
        ctx,
        "agents read",
        "bad_request",
        "bad_request: --lines is only valid for --view terminal; thread view uses --max-bytes and --before. Nothing changed.",
        EXIT_USAGE,
        [`hrp agents read ${target} --view thread --max-bytes ${THREAD_READ_RESULT_MAX_BYTES}`],
        { changed: false },
      );
    }

    if (effectiveView === "thread") {
      let maxBytes: number | undefined;
      if (values["max-bytes"] !== undefined) {
        if (!/^\d+$/.test(values["max-bytes"].trim())) {
          failCtx(
            ctx,
            "agents read",
            "usage",
            `--max-bytes must be a positive integer (got "${values["max-bytes"]}").`,
            EXIT_USAGE,
            ["hrp agents read --help"],
            { changed: false },
          );
        }
        const n = Number.parseInt(values["max-bytes"].trim(), 10);
        if (n < THREAD_READ_MIN_BYTES) {
          failCtx(
            ctx,
            "agents read",
            "usage",
            `--max-bytes must be at least ${THREAD_READ_MIN_BYTES} bytes (got ${n}).`,
            EXIT_USAGE,
            ["hrp agents read --help"],
            { changed: false },
          );
        }
        maxBytes = Math.min(THREAD_READ_RESULT_MAX_BYTES, n);
      }

      const threadRes = (await callLocalPeerControl(ctx, "agents read", "read_thread", {
        target,
        ...(pointerTarget ? { pointer: target } : {}),
        ...(maxBytes !== undefined ? { maxBytes } : {}),
        ...(values.before ? { before: values.before } : {}),
      })) as ThreadReadResult;

      const next = threadRes.nextBefore
        ? [`hrp agents read ${threadRes.sessionRef.threadPointer} --before ${threadRes.nextBefore}`]
        : undefined;

      if (ctx.mode === "json") {
        printJsonEnvelope("agents read", threadRes, { next });
        return;
      }

      const header = `thread ${threadRes.sessionRef.agentKey} · session ${threadRes.sessionRef.sessionKey} · ${threadRes.events.length} event(s) · ${threadRes.bytesUsed}/${threadRes.maxBytes} B${threadRes.truncated ? " · truncated" : ""}`;
      const lines = [header];
      for (const ev of threadRes.events) {
        const tsIso = Number.isFinite(ev.ts) && ev.ts > 0 ? new Date(ev.ts).toISOString() : "-";
        lines.push(`[${ev.eventId}] ${ev.role} (${ev.sender}) @ ${tsIso}: ${ev.text}`);
      }
      if (threadRes.nextBefore) {
        lines.push(`next_before: ${threadRes.nextBefore}`);
      }
      process.stdout.write(`${lines.join("\n")}\n`);
      return;
    }
  }

  if (!target || !target.includes("/")) {
    failCtx(ctx, `agents ${cmd}`, "usage", `usage: hrp agents ${cmd} <device>/<agent> ...`, EXIT_USAGE, ["hrp agents list"]);
  }
  const slash = target.lastIndexOf("/");
  const devName = target.slice(0, slash);
  const local = target.slice(slash + 1);
  needConfig(ctx, `agents ${cmd}`);
  const s = await state();
  const d = s.devices.find((x) => x.id === devName) ?? s.devices.find((x) => x.name === devName);
  if (!d) failCtx(ctx, `agents ${cmd}`, "not_found", `no device "${devName}". Try \`hrp devices\`.`, EXIT_FAIL, ["hrp devices"]);
  if (cmd === "read" && d.id === s.deviceId && !values.local) {
    const localId = local.replace(/^hc:/, "");
    failCtx(
      ctx,
      `agents ${cmd}`,
      "local_target",
      `that is this computer: use \`hc read ${localId}\` directly (or \`--view thread\` for conversation history, or \`--local\` to read via hostd).`,
      EXIT_FAIL,
      [
        `hc read ${localId}`,
        `hrp agents read ${target} --local --lines ${values.lines ?? DEFAULT_TERMINAL_READ_LINES}`,
        `hrp agents read ${target} --view thread`,
      ],
    );
  }
  const agent = `${d.id}/${local.includes(":") ? local : `hc:${local}`}`;
  if (expectedShell && (agent !== expectedShell || !s.agents.some((a) => a.key === agent && (a.isShell || a.exitedToShell)))) {
    failCtx(ctx, "agents send", "conflict", "shell target changed", EXIT_FAIL);
  }
  let method: RpcMethod;
  let params: unknown;
  let interrupted = false;
  if (cmd === "read") {
    method = "terminal.read";
    params = { agent, lines: Number(values.lines ?? DEFAULT_TERMINAL_READ_LINES) };
  } else if (cmd === "send") {
    if (!words.length) failCtx(ctx, "agents send", "usage", "nothing to send", EXIT_USAGE);
    let deliveryFlags: ReturnType<typeof resolvePeerDeliveryFlags>;
    try {
      deliveryFlags = resolvePeerDeliveryFlags({
        mode: values.mode,
        interrupt: values.interrupt,
        restart: values.restart,
        steer: values.steer,
        queue: values.queue,
      });
    } catch (err) {
      failCtx(ctx, "agents send", "usage", (err as Error).message, EXIT_USAGE, ["hrp agents --help"]);
    }
    if (deliveryFlags.interrupt) {
      await callRemote(d.id, "terminal.interrupt", { agent });
      interrupted = true;
      for (let poll = 0; poll < PEER_INTERRUPT_SETTLE_POLLS; poll += 1) {
        const latest = await state().catch(() => null);
        const live = latest?.agents.find((x) => x.key === agent);
        if (!live || live.status !== "working") break;
        await new Promise((r) => setTimeout(r, PEER_INTERRUPT_POLL_INTERVAL_MS));
      }
    }
    method = "terminal.send";
    params = {
      agent,
      text: words.join(" "),
      ...(deliveryFlags.queueOnly || deliveryFlags.interrupt ? {} : { delivery: "steer" as const }),
    };
  } else if (cmd === "keys") {
    if (!words.length) failCtx(ctx, "agents keys", "usage", "give at least one key", EXIT_USAGE);
    method = "terminal.keys";
    params = { agent, keys: words };
  } else {
    method = values.kill ? "terminal.kill" : "terminal.interrupt";
    params = { agent };
  }
  const result = (await callRemote(d.id, method, params)) as { text?: string; report?: string };
  if (ctx.mode === "json") {
    printJsonEnvelope(`agents ${cmd}`, { target, deviceId: d.id, agent, method, ...(interrupted ? { interrupted: true } : {}), result });
    return;
  }
  if (cmd === "read") {
    process.stdout.write(`${result.text ?? ""}\n`);
  } else if (cmd === "stop") {
    console.log(values.kill ? `✓ killed ${target}` : `✓ interrupted ${target}${result?.report ? ` (${result.report})` : ""}`);
  } else {
    console.log(interrupted ? "✓ interrupted & sent" : "✓ sent");
  }
}

// ---------------------------------------------------------------------------
// Capabilities (compact self-describing command tree for AI)
// ---------------------------------------------------------------------------

async function capabilitiesCommand(argv: string[], leadingFlags: OutputModeFlags): Promise<void> {
  const { flags } = extractOutputFlags(argv, leadingFlags);
  const ctx = resolveOutputContext(flags);
  const brand = activeBrand();
  const [plugins, daemonState] = await Promise.all([
    inspectRegisteredPlugins(),
    control({ op: "state" }, HOST_CAPABILITIES_PROBE_TIMEOUT_MS).catch(() => null),
  ]);
  const skillSt = getHrpSkillStatus();
  const hostCaps = daemonState?.capabilities && typeof daemonState.capabilities === "object"
    ? { supported: true, ...daemonState.capabilities }
    : daemonState
      ? { supported: false, spatialWhere: false, tabSplit: false, tabRebalance: false, threadRead: false, reason: "unsupported by running hostd (older daemon)" }
      : { supported: null, reason: "daemon not running" };

  const payload = {
    cli: brand.bin,
    aliases: [...brand.aliases],
    version: HOSTD_VERSION,
    modes: ["json", "ai", "human"],
    exitCodes: { ok: 0, fail: 1, usage: 2, auth: 4 },
    hostCapabilities: hostCaps,
    spatialCommands: brandHelpPayload(SPATIAL_INTENT_SPECS, brand.bin),
    commands: brandHelpPayload(COMMAND_CATALOG, brand.bin),
    plugins: plugins.map((p) => ({
      id: p.id,
      cliName: p.cliName,
      prefix: formatCliCommand(p.prefix, brand.bin),
      aliases: brand.bin === "atma" ? [...formatCliList(p.aliases, "atma")!, p.prefix, ...p.aliases] : p.aliases,
      configKey: p.configKey,
      enabled: p.enabled,
      ready: p.ready,
      summary: p.summary,
      verbs: p.verbs,
      ...(p.upstream ? { upstream: p.upstream } : {}),
    })),
    skill: {
      name: skillSt.name,
      lines: skillSt.lines,
      installedCount: skillSt.installedCount,
      referenceFiles: skillSt.referenceFiles,
      indexedPlugins: skillSt.indexedPlugins,
    },
  };

  if (ctx.mode === "json") {
    printJsonEnvelope("capabilities", payload, { next: formatCliList(["hrp plugin list --json", "hrp status --json"], brand.bin) });
    return;
  }

  if (ctx.mode === "ai") {
    const lines = [
      `${brand.bin} v${HOSTD_VERSION} · capabilities · ${COMMAND_CATALOG.length} commands · ${plugins.length} plugin(s)`,
      `exit_codes: ${EXIT_CODES_SUMMARY}`,
      "",
      formatMarkdownTable(["id", "group", "kind", "usage", "summary"], COMMAND_CATALOG.map((c) => [c.id, c.group, c.kind, c.usage, c.summary])),
      "",
      "## plugins",
      formatMarkdownTable(["id", "prefix", "enabled", "ready", "verbs"], plugins.map((p) => [p.id, p.prefix, p.enabled ? "yes" : "no", p.ready ? "yes" : "no", p.verbs.join(" ")])),
    ];
    writeBrandedLines(lines, brand.bin);
    return;
  }

  const st = createStyle(ctx);
  const lines = [
    st.section("能力树", "cyan", `${COMMAND_CATALOG.length} 命令 · ${plugins.length} 插件`),
    ...COMMAND_CATALOG.map((c) => st.cmdRow(c.usage, c.summary, c.kind, 40)),
    "",
    st.section("已注册插件", "emerald", `${plugins.length}`),
    ...plugins.map((p) => {
      const dot = p.ready ? st.dot("ok") : p.enabled ? st.dot("warn") : st.dot("off");
      return `  ${dot} ${st.cyan(p.prefix)} ${st.dim(`(${p.id})`)}  ${p.summary}`;
    }),
    "",
    st.dim(`提示: 使用 hrp capabilities --json 获取完整机器可读 JSON 树`),
  ];
  writeBrandedLines(lines, brand.bin);
}

// ---------------------------------------------------------------------------
// Unified Plugin Namespace: `hrp plugin <id> ...`
// ---------------------------------------------------------------------------

function printPluginHelp(ctx: OutputContext): void {
  const bin = activeBrand().bin;
  const available = REGISTERED_PLUGINS.map((p) => `${formatCliCommand(p.prefix, bin)} <verb>`).join(", ");
  if (ctx.mode === "json") {
    printJsonEnvelope("plugin help", brandHelpPayload({
      usage: "hrp plugin list | hrp plugin <name> <verb> [args]",
      plugins: REGISTERED_PLUGINS.map((p) => ({ id: p.id, cliName: p.cliName, prefix: p.prefix, summary: p.summary })),
    }, bin));
    return;
  }
  if (ctx.mode === "ai") {
    writeBrandedLines([
      "hrp plugin · unified functional plugin namespace",
      "usage: hrp plugin list [--json] | hrp plugin <name> <verb> [args]",
      `available: ${available}`,
      "next: hrp plugin list | hrp plugin browser --help",
    ], bin);
    return;
  }
  const st = createStyle(ctx);
  const lines = [
    st.section("插件命名空间", "emerald", `${REGISTERED_PLUGINS.length} 个已注册`),
    st.cmdRow("hrp plugin list", "列出插件、启用/就绪状态与能力摘要", undefined, 32),
    ...REGISTERED_PLUGINS.map((p) => st.cmdRow(`${p.prefix} <cmd>`, p.summary, p.verbs.slice(0, 6).join(" "), 32)),
  ];
  writeBrandedLines(lines, bin);
}

async function pluginCli(argv: string[], leadingFlags: OutputModeFlags): Promise<void> {
  const lead = extractLeadingOutputFlags(argv);
  const mergedLead: OutputModeFlags = { ...leadingFlags, ...lead.flags };
  const [sub, ...rest] = lead.rest;
  const bin = activeBrand().bin;

  if (!sub || sub === "list") {
    const { flags } = extractOutputFlags(rest, mergedLead);
    const ctx = resolveOutputContext(flags);
    const plugins = await inspectRegisteredPlugins();
    const brandedPlugins = bin === "hrp"
      ? plugins
      : plugins.map((p) => ({ ...p, prefix: formatCliCommand(p.prefix, bin), aliases: [...formatCliList(p.aliases, bin)!, p.prefix, ...p.aliases] }));

    if (ctx.mode === "json") {
      printJsonEnvelope(
        "plugin list",
        { count: brandedPlugins.length, enabled: brandedPlugins.filter((p) => p.enabled).length, plugins: brandedPlugins },
        { next: formatCliList(["hrp plugin browser status", "hrp plugin browser doctor", "hrp plugin browser skill"], bin) },
      );
      return;
    }

    if (ctx.mode === "ai") {
      const lines = [
        `${bin} plugin list · ok · ${plugins.filter((p) => p.enabled).length}/${plugins.length} enabled`,
        formatMarkdownTable(
          ["id", "prefix", "enabled", "ready", "backend", "summary"],
          brandedPlugins.map((p) => [p.id, p.prefix, p.enabled ? "yes" : "no", p.ready ? "yes" : "no", p.backend, p.summary]),
        ),
        "next: hrp plugin browser status | hrp plugin browser --help | hrp config set plugins.aiBrowser true",
      ];
      writeBrandedLines(lines, bin);
      return;
    }

    const st = createStyle(ctx);
    const lines = [st.section("插件", "emerald", `${plugins.filter((p) => p.enabled).length}/${plugins.length} 已启用`)];
    for (const p of brandedPlugins) {
      const dot = p.ready ? st.dot("ok") : p.enabled ? st.dot("warn") : st.dot("off");
      const badge = p.ready ? st.green("就绪") : p.enabled ? st.amber("已启用/待检测") : st.dim("未启用");
      lines.push(`  ${dot} ${st.bold(p.id)}  ${st.cyan(p.prefix)}  ${badge}`);
      lines.push(`    ${st.dim(p.summary)}`);
      if (!p.enabled) lines.push(`    ${st.dim(`启用: hrp config set ${p.configKey} true`)}`);
    }
    writeBrandedLines(lines, bin);
    return;
  }

  if (sub === "help" || sub === "-h" || sub === "--help") {
    const { flags } = extractOutputFlags(rest, mergedLead);
    printPluginHelp(resolveOutputContext(flags));
    return;
  }

  if (sub === "browser" || sub === "ai-browser") {
    return browserCli(rest, { prefix: `${bin} plugin browser`, leadingFlags: mergedLead, viaPluginNamespace: true });
  }

  if (sub === "computer-use" || sub === "cu") {
    return computerUseCli(rest, { prefix: `${bin} plugin computer-use`, leadingFlags: mergedLead, viaPluginNamespace: true });
  }

  const { flags } = extractOutputFlags(rest, mergedLead);
  const ctx = resolveOutputContext(flags);
  const available = REGISTERED_PLUGINS.map((p) => formatCliCommand(p.prefix, bin)).join(", ");
  failCtx(ctx, `plugin ${sub}`, "usage", `unknown plugin "${sub}". Available plugins: ${available}`, EXIT_USAGE, ["hrp plugin list", "hrp plugin browser --help"]);
}

// ---------------------------------------------------------------------------
// Dynamic Opt-in Index Skill (`hrp skill show|status|install|sync|uninstall`)
// ---------------------------------------------------------------------------

function printSkillHelp(ctx: OutputContext): void {
  const bundle = renderHrpSkillBundle();
  const bin = activeBrand().bin;
  if (ctx.mode === "json") {
    printJsonEnvelope("skill help", brandHelpPayload({
      name: HRP_SKILL_NAME,
      lines: bundle.lines,
      referenceFiles: bundle.referenceFiles,
      indexedPlugins: bundle.indexedPlugins,
      commands: [
        "hrp skill show [--json]",
        "hrp skill status [--harness claude|codex|agents|gemini|all] [--json]",
        "hrp skill install [--harness claude|codex|agents|gemini|all] [--json]",
        "hrp skill sync [--harness claude|codex|agents|gemini|all] [--json]",
        "hrp skill uninstall [--harness claude|codex|agents|gemini|all] [--json]",
      ],
    }, bin));
    return;
  }
  if (ctx.mode === "ai") {
    writeBrandedLines([
      `hrp skill · dynamic opt-in index SKILL.md (${bundle.lines} lines + ${bundle.referenceFiles.length} references, never auto-installed)`,
      "usage:",
      "  hrp skill show",
      "  hrp skill status [--harness claude|codex|agents|gemini|all]",
      "  hrp skill install [--harness claude|codex|agents|gemini|all]",
      "  hrp skill sync [--harness claude|codex|agents|gemini|all]",
      "  hrp skill uninstall [--harness claude|codex|agents|gemini|all]",
      `references: ${bundle.referenceFiles.join(", ")}`,
    ], bin);
    return;
  }
  const st = createStyle(ctx);
  const lines = [
    st.section("动态索引 Skill", "pink", `${bundle.lines} 行入口 + ${bundle.referenceFiles.length} 个按需子索引 · 默认不自动安装`),
    st.cmdRow("hrp skill show", "查看动态索引 SKILL.md 原文（严格负向边界）", undefined, 36),
    st.cmdRow("hrp skill status", "检查各 Harness 的安装状态、插件索引与路径", undefined, 36),
    st.cmdRow("hrp skill install [--harness ...]", "按需安装 SKILL.md 与 reference/*.md", "claude|codex|agents|gemini|all", 36),
    st.cmdRow("hrp skill sync [--harness ...]", "仅刷新已安装目录的动态索引（绝不自动安装）", undefined, 36),
    st.cmdRow("hrp skill uninstall [--harness ...]", "干净移除 SKILL.md、reference/*.md 与空目录", undefined, 36),
  ];
  writeBrandedLines(lines, bin);
}

function skillCli(argv: string[], leadingFlags: OutputModeFlags): void {
  const { flags, rest } = extractOutputFlags(argv, leadingFlags);
  const ctx = resolveOutputContext(flags);

  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        harness: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    failCtx(ctx, "skill", "usage", (err as Error).message, EXIT_USAGE, ["hrp skill status", "hrp skill show"]);
  }

  const { values, positionals } = parsed;
  const sub = positionals[0] || "status";
  if (values.help || sub === "help") {
    printSkillHelp(ctx);
    return;
  }

  if (sub === "show") {
    const bundle = renderHrpSkillBundle();
    if (ctx.mode === "json") {
      printJsonEnvelope(
        "skill show",
        {
          name: bundle.name,
          lines: bundle.lines,
          content: bundle.skillMd,
          referenceFiles: bundle.referenceFiles,
          references: bundle.references,
          indexedPlugins: bundle.indexedPlugins,
        },
        { next: ["hrp skill status", "hrp skill install", "hrp skill sync"] },
      );
      return;
    }
    process.stdout.write(bundle.skillMd);
    return;
  }

  if (sub === "status") {
    let status;
    try {
      status = getHrpSkillStatus({ harness: values.harness });
    } catch (err) {
      failCtx(ctx, "skill status", "usage", (err as Error).message, EXIT_USAGE, ["hrp skill status"]);
    }
    const hasOutdated = status.targets.some((t) => t.installed && !t.upToDate);
    const next =
      status.installedCount > 0
        ? hasOutdated
          ? ["hrp skill sync", "hrp skill show", "hrp skill uninstall"]
          : ["hrp skill show", "hrp skill sync", "hrp skill uninstall"]
        : ["hrp skill show", "hrp skill install"];
    if (ctx.mode === "json") {
      printJsonEnvelope("skill status", status, { next });
      return;
    }
    if (ctx.mode === "ai") {
      const pluginsSummary = status.indexedPlugins.map((p) => `${p.id}=${p.enabled ? "enabled" : "disabled"}`).join(", ");
      const lines = [
        `hrp skill status · ok · ${status.installedCount}/${status.targets.length} installed · ${status.lines} lines`,
        `indexed_plugins: ${pluginsSummary || "none"}`,
        `references: ${status.referenceFiles.join(", ")}`,
        formatMarkdownTable(
          ["harness", "installed", "state", "path"],
          status.targets.map((t) => [
            t.harness,
            t.installed ? "yes" : "no",
            t.installed ? (t.upToDate ? "up-to-date" : "outdated") : "-",
            t.path,
          ]),
        ),
        `next: ${next.join(" | ")}`,
      ];
      process.stdout.write(`${lines.join("\n")}\n`);
      return;
    }
    const st = createStyle(ctx);
    const lines = [
      st.section(
        "hrp 动态索引 Skill 状态",
        "pink",
        `${status.installedCount}/${status.targets.length} 已安装 · ${status.lines} 行 · ${status.referenceFiles.length} 个参考文件`,
      ),
    ];
    for (const t of status.targets) {
      const dot = t.installed ? (t.upToDate ? st.dot("ok") : st.dot("warn")) : st.dot("off");
      const label = t.installed ? (t.upToDate ? st.green("已同步") : st.amber("待同步")) : st.dim("未安装");
      lines.push(`  ${dot} ${padEndDisplay(t.harness, 8)} ${padEndDisplay(label, 8)} ${st.dim(t.path)}`);
    }
    const pluginSummary = status.indexedPlugins
      .map((p) => `${p.enabled ? st.dot("ok") : st.dot("off")} ${p.id} ${st.dim(`(${p.prefix})`)}`)
      .join("   ");
    lines.push("", st.kvRow("索引域", `平台管理   ${pluginSummary}`), st.kvRow("子文件", st.dim(status.referenceFiles.join(" · "))));
    if (status.installedCount === 0) {
      lines.push("", st.dim("可选安装: hrp skill install [--harness claude|codex|agents|gemini|all]"));
    } else if (hasOutdated) {
      lines.push("", st.dim("检测到插件状态变化: 运行 hrp skill sync 刷新已安装索引"));
    }
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }

  if (sub === "install") {
    let res;
    try {
      res = installHrpSkill({ harness: values.harness });
    } catch (err) {
      failCtx(ctx, "skill install", "usage", (err as Error).message, EXIT_USAGE, [
        "hrp skill install --harness agents",
        "hrp skill install --harness all",
      ]);
    }
    if (ctx.mode === "json") {
      printJsonEnvelope("skill install", res, { next: ["hrp skill status", "hrp skill sync", "hrp skill uninstall"] });
      return;
    }
    if (ctx.mode === "ai") {
      const lines = [
        `hrp skill install · ok · ${res.targets.length} target(s) · ${res.lines} lines · refs=${res.referenceFiles.join(",")}`,
        formatMarkdownTable(
          ["harness", "status", "path"],
          res.targets.map((t) => [t.harness, t.status, t.path]),
        ),
        "next: hrp skill status | hrp skill sync",
      ];
      process.stdout.write(`${lines.join("\n")}\n`);
      return;
    }
    const st = createStyle(ctx);
    const lines = [
      st.section("已安装 hrp 动态索引 Skill", "emerald", `${res.targets.length} 处 · ${res.lines} 行 + ${res.referenceFiles.length} 个子文件`),
    ];
    for (const t of res.targets) {
      lines.push(`  ${st.dot("ok")} ${padEndDisplay(t.harness, 8)} ${padEndDisplay(t.status, 10)} ${st.dim(t.path)}`);
    }
    lines.push("", st.dim(`子文件: ${res.referenceFiles.join(" · ")}`), st.dim("刷新索引: hrp skill sync   随时移除: hrp skill uninstall"));
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }

  if (sub === "sync") {
    let res;
    try {
      res = syncHrpSkill({ harness: values.harness });
    } catch (err) {
      failCtx(ctx, "skill sync", "usage", (err as Error).message, EXIT_USAGE, ["hrp skill sync", "hrp skill status"]);
    }
    const next = res.syncedCount > 0 ? ["hrp skill status", "hrp skill show"] : ["hrp skill install", "hrp skill status"];
    if (ctx.mode === "json") {
      printJsonEnvelope("skill sync", res, { next });
      return;
    }
    if (ctx.mode === "ai") {
      const pluginsSummary = res.indexedPlugins.map((p) => `${p.id}=${p.enabled ? "enabled" : "disabled"}`).join(", ");
      const lines = [
        `hrp skill sync · ok · synced=${res.syncedCount} updated=${res.updatedCount} · ${res.lines} lines`,
        `indexed_plugins: ${pluginsSummary || "none"}`,
        formatMarkdownTable(
          ["harness", "status", "path"],
          res.targets.map((t) => [t.harness, t.status, t.path]),
        ),
        `next: ${next.join(" | ")}`,
      ];
      process.stdout.write(`${lines.join("\n")}\n`);
      return;
    }
    const st = createStyle(ctx);
    const lines = [
      st.section("同步 hrp 动态索引 Skill", "cyan", `已同步 ${res.syncedCount} 处 · 更新 ${res.updatedCount} 处`),
    ];
    for (const t of res.targets) {
      const dot = t.status === "updated" ? st.dot("ok") : t.status === "unchanged" ? st.dot("ok") : st.dot("off");
      const label =
        t.status === "updated" ? st.green("已更新") : t.status === "unchanged" ? st.dim("已是最新") : st.dim("未安装·跳过");
      lines.push(`  ${dot} ${padEndDisplay(t.harness, 8)} ${padEndDisplay(label, 12)} ${st.dim(t.path)}`);
    }
    if (res.syncedCount === 0) {
      lines.push("", st.dim("未发现已安装的 hrp Skill（sync 绝不自动安装）；按需安装: hrp skill install"));
    }
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }

  if (sub === "uninstall") {
    let res;
    try {
      res = uninstallHrpSkill({ harness: values.harness });
    } catch (err) {
      failCtx(ctx, "skill uninstall", "usage", (err as Error).message, EXIT_USAGE, ["hrp skill uninstall"]);
    }
    if (ctx.mode === "json") {
      printJsonEnvelope("skill uninstall", res, { next: ["hrp skill status"] });
      return;
    }
    if (ctx.mode === "ai") {
      const lines = [
        `hrp skill uninstall · ok · removed=${res.removedCount}`,
        formatMarkdownTable(
          ["harness", "removed", "path"],
          res.targets.map((t) => [t.harness, t.removed ? "yes" : "no", t.path]),
        ),
      ];
      process.stdout.write(`${lines.join("\n")}\n`);
      return;
    }
    const st = createStyle(ctx);
    const lines = [st.section("卸载 hrp Skill", "amber", `已移除 ${res.removedCount} 处`)];
    for (const t of res.targets) {
      lines.push(`  ${t.removed ? st.dot("ok") : st.dot("off")} ${padEndDisplay(t.harness, 8)} ${t.removed ? "已移除" : st.dim("未安装")} ${st.dim(t.path)}`);
    }
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }

  failCtx(
    ctx,
    `skill ${sub}`,
    "usage",
    `unknown skill subcommand: ${sub} (expected show|status|install|sync|uninstall)`,
    EXIT_USAGE,
    ["hrp skill show", "hrp skill status", "hrp skill install", "hrp skill sync"],
  );
}

// ---------------------------------------------------------------------------
// Updates (local & remote hosts over Relay RPC)
// ---------------------------------------------------------------------------

const CLI_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SOURCE_CHECKOUT_MSG_RE = /(git checkout|git pull|源码|source checkout|not installed by the install script|非托管)/i;

function pickLatestSemver(...vals: Array<string | undefined>): string | undefined {
  let best: string | undefined;
  for (const raw of vals) {
    if (typeof raw !== "string") continue;
    const clean = raw.trim().replace(/^v/i, "");
    if (!CLI_SEMVER_RE.test(clean)) continue;
    if (!best || compareVersions(clean, best) > 0) best = clean;
  }
  return best;
}

interface RemoteUpdateSession {
  selfDeviceId: string;
  targetVersion?: string;
  getDevices(): Promise<Device[]>;
  call(to: string, method: RpcMethod, params: unknown, timeoutMs?: number): Promise<unknown>;
  waitForVersion(deviceId: string, targetVer: string, timeoutMs: number): Promise<string | undefined>;
}

async function withRelayUpdateSession<T>(fn: (s: RemoteUpdateSession) => Promise<T>): Promise<T> {
  const cfg = needConfig();
  const health = await http<{ version?: string; latestRelease?: string }>(cfg.server, "/v1/health", {}).catch(() => null);
  const viaDaemon = await control({ op: "state" }).catch(() => null);
  if (viaDaemon && viaDaemon.connected) {
    const targetVersion = pickLatestSemver(
      health?.latestRelease,
      health?.version,
      viaDaemon.tools?.latest?.hostd,
      HOSTD_VERSION,
    );
    const session: RemoteUpdateSession = {
      selfDeviceId: viaDaemon.deviceId ?? cfg.deviceId,
      targetVersion,
      async getDevices() {
        const cur = await control({ op: "state" }).catch(() => null);
        if (cur && Array.isArray(cur.devices)) return cur.devices as Device[];
        const r = await http<{ devices: Device[] }>(cfg.server, "/v1/devices", { token: cfg.token });
        return r.devices;
      },
      async call(to, method, params) {
        const r = await control({ op: "call", to, method, params });
        if (!r.ok) throw new Error(r.error || "rpc failed");
        return r.result;
      },
      async waitForVersion(deviceId, targetVer, timeoutMs) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const list = await session.getDevices().catch(() => []);
          const d = list.find((x) => x.id === deviceId);
          const clean = d?.version?.trim().replace(/^v/i, "");
          if (d?.online && clean && CLI_SEMVER_RE.test(clean) && compareVersions(clean, targetVer) >= 0) {
            return clean;
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        return undefined;
      },
    };
    return fn(session);
  }

  const ws = new WebSocket(`${cfg.server.replace(/^http/, "ws")}/v1/ws`, { headers: { Authorization: `Bearer ${cfg.token}` } });
  const pending = new Map<string, (f: Extract<ServerFrame, { type: "rpc_result" }>) => void>();
  const deviceMap = new Map<string, Device>();
  const deviceListeners = new Set<(d: Device) => void>();
  let welcomeTarget: string | undefined;

  const init = await new Promise<{ deviceId: string }>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("relay did not answer")), 15_000);
    let deviceId = cfg.deviceId;
    ws.on("message", (data) => {
      let f: ServerFrame;
      try {
        f = JSON.parse(data.toString()) as ServerFrame;
      } catch {
        return;
      }
      if (f.type === "welcome") {
        deviceId = f.device.id;
        welcomeTarget = pickLatestSemver(welcomeTarget, f.latestRelease, f.serverVersion);
      } else if (f.type === "snapshot") {
        clearTimeout(t);
        deviceMap.clear();
        for (const d of f.devices) deviceMap.set(d.id, d);
        resolve({ deviceId });
      } else if (f.type === "device") {
        deviceMap.set(f.device.id, f.device);
        for (const cb of deviceListeners) cb(f.device);
      } else if (f.type === "device_removed") {
        deviceMap.delete(f.id);
      } else if (f.type === "rpc_result") {
        const cb = pending.get(f.id);
        if (cb) {
          pending.delete(f.id);
          cb(f);
        }
      }
    });
    ws.on("unexpected-response", (_q, res) => {
      clearTimeout(t);
      reject(new Error(`relay said ${res.statusCode}`));
    });
    ws.on("error", (err) => {
      clearTimeout(t);
      reject(err);
    });
  });

  let seq = 0;
  const targetVersion = pickLatestSemver(welcomeTarget, health?.latestRelease, health?.version, HOSTD_VERSION);
  try {
    const session: RemoteUpdateSession = {
      selfDeviceId: init.deviceId,
      targetVersion,
      async getDevices() {
        return [...deviceMap.values()];
      },
      call(to, method, params, timeoutMs = 180_000) {
        return new Promise((resolve, reject) => {
          const id = `cli-upd-${++seq}`;
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error("timeout"));
          }, timeoutMs);
          timer.unref?.();
          pending.set(id, (f) => {
            clearTimeout(timer);
            if (f.error) reject(new Error(`${f.error.code}: ${f.error.message}`));
            else resolve(f.result);
          });
          ws.send(JSON.stringify({ type: "rpc", id, to, method, params }));
        });
      },
      waitForVersion(deviceId, targetVer, timeoutMs) {
        const check = (d: Device | undefined): string | undefined => {
          const clean = d?.version?.trim().replace(/^v/i, "");
          if (d?.online && clean && CLI_SEMVER_RE.test(clean) && compareVersions(clean, targetVer) >= 0) return clean;
          return undefined;
        };
        const immediate = check(deviceMap.get(deviceId));
        if (immediate) return Promise.resolve(immediate);
        return new Promise((resolve) => {
          const onDev = (d: Device) => {
            if (d.id !== deviceId) return;
            const hit = check(d);
            if (hit) {
              clearTimeout(timer);
              deviceListeners.delete(onDev);
              resolve(hit);
            }
          };
          const timer = setTimeout(() => {
            deviceListeners.delete(onDev);
            resolve(undefined);
          }, timeoutMs);
          timer.unref?.();
          deviceListeners.add(onDev);
        });
      },
    };
    return await fn(session);
  } finally {
    ws.close();
  }
}

async function updateCli(argv: string[]): Promise<void> {
  const bin = activeBrand().bin;
  const wantsRemote = argv.some((a) => a === "--host" || a.startsWith("--host=") || a === "--all-hosts");
  if (!wantsRemote) {
    return updateCommand(argv, { service: "host", bin });
  }
  const { values } = parseArgs({
    args: argv,
    options: {
      host: { type: "string" },
      "all-hosts": { type: "boolean", default: false },
      "no-wait": { type: "boolean", default: false },
      timeout: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    writeBrandedLines(["Usage:", "  hrp update --host <name|id> [--no-wait] [--timeout <ms>]", "  hrp update --all-hosts [--no-wait] [--timeout <ms>]"], bin);
    return;
  }
  const waitMs = values.timeout && Number.isFinite(Number(values.timeout)) ? Math.max(500, Number(values.timeout)) : 15_000;

  await withRelayUpdateSession(async (session) => {
    const allDevices = await session.getDevices();
    const allHosts = allDevices.filter((d) => d.kind === "host");
    let targets: Device[] = [];

    if (values.host) {
      const q = values.host.trim();
      const found =
        allHosts.find((d) => d.id === q) ??
        allHosts.find((d) => d.name === q) ??
        allHosts.find((d) => d.name.toLowerCase() === q.toLowerCase());
      if (!found) fail(`no host "${q}". Try \`hrp devices\`.`);
      if (!found.online) fail(`host "${found.name}" (${found.id}) is offline.`);
      if (found.id === session.selfDeviceId) {
        return updateCommand([], { service: "host", bin });
      }
      targets = [found];
    } else if (values["all-hosts"]) {
      const targetVer = session.targetVersion;
      for (const d of allHosts) {
        if (!d.online) continue;
        if (d.id === session.selfDeviceId) continue;
        const cleanVer = d.version?.trim().replace(/^v/i, "");
        if (targetVer && cleanVer && CLI_SEMVER_RE.test(cleanVer) && compareVersions(targetVer, cleanVer) <= 0) {
          continue;
        }
        targets.push(d);
      }
      if (targets.length === 0) {
        console.log(`✓ all online remote hosts are already up to date${targetVer ? ` (v${targetVer})` : ""}.`);
        return;
      }
    }

    const failures: string[] = [];
    for (const dev of targets) {
      let snap: ToolUpdateJobSnapshot;
      try {
        snap = (await session.call(dev.id, "tools.update", { targets: ["hostd"] })) as ToolUpdateJobSnapshot;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failures.push(`${dev.name} (${dev.id}): ${msg}`);
        console.error(`✗ ${dev.name} (${dev.id}): ${msg}`);
        continue;
      }
      const item = snap?.completed?.find((c) => c.id === "hostd");
      if (!item) {
        console.log(`• ${dev.name} (${dev.id}): tools.update accepted (job ${snap?.jobId ?? "?"})`);
        continue;
      }
      if (!item.ok) {
        if (SOURCE_CHECKOUT_MSG_RE.test(item.message ?? "")) {
          console.log(`⊘ ${dev.name} (${dev.id}): skipped source checkout (${item.message})`);
          continue;
        }
        failures.push(`${dev.name} (${dev.id}): ${item.message}`);
        console.error(`✗ ${dev.name} (${dev.id}): ${item.message}`);
        continue;
      }
      if (item.status === "up_to_date") {
        console.log(`✓ ${dev.name} (${dev.id}): already up to date (v${item.toVersion ?? dev.version ?? "?"})`);
        continue;
      }
      const wantVer = pickLatestSemver(item.toVersion, session.targetVersion);
      let converged: string | undefined;
      if (!values["no-wait"] && item.status === "restarting" && wantVer) {
        converged = await session.waitForVersion(dev.id, wantVer, waitMs);
      }
      const fromVer = item.fromVersion ?? dev.version ?? "?";
      const finalVer = converged ?? wantVer ?? "?";
      const suffix = item.status === "restarting" ? (converged ? " (converged)" : " (restarting)") : "";
      console.log(`✓ ${dev.name} (${dev.id}): v${fromVer} -> v${finalVer}${suffix}`);
    }

    if (failures.length > 0) {
      fail(`failed to upgrade ${failures.length} host(s): ${failures.join("; ")}`);
    }
  });
}

/** Prefer the running daemon (one relay connection per device); otherwise connect directly. */
async function state(): Promise<State> {
  const viaDaemon = await control({ op: "state" }).catch(() => null);
  if (viaDaemon) return viaDaemon as State;
  return withDirect(async (c) => c.state);
}

async function callRemote(to: string, method: RpcMethod, params: unknown): Promise<unknown> {
  const viaDaemon = await control({ op: "state" }).catch(() => null);
  if (viaDaemon) {
    const r = await control({ op: "call", to, method, params });
    if (!r.ok) fail(r.error);
    return r.result;
  }
  return withDirect((c) => c.call(to, method, params));
}

async function callRemoteSafe(to: string, method: RpcMethod, params: unknown): Promise<unknown> {
  const viaDaemon = await control({ op: "state" }, 2000).catch(() => null);
  if (viaDaemon) {
    const r = await control({ op: "call", to, method, params }, 8000);
    if (!r.ok) throw new Error(r.error || "rpc failed");
    return r.result;
  }
  return withDirect((c) => c.call(to, method, params));
}

function control(req: unknown, timeoutMs?: number): Promise<any> {
  return controlAt(CONTROL_SOCKET, req, timeoutMs);
}

/** Short-lived relay connection used when the daemon isn't running. */
async function withDirect<T>(fn: (c: { state: State; call: (to: string, m: RpcMethod, p: unknown) => Promise<unknown> }) => Promise<T>): Promise<T> {
  const cfg = needConfig();
  const ws = new WebSocket(`${cfg.server.replace(/^http/, "ws")}/v1/ws`, { headers: { Authorization: `Bearer ${cfg.token}` } });
  const pending = new Map<string, (f: Extract<ServerFrame, { type: "rpc_result" }>) => void>();
  const st = await new Promise<State>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("relay did not answer")), 15_000);
    let deviceId = cfg.deviceId;
    ws.on("message", (data) => {
      const f = JSON.parse(data.toString()) as ServerFrame;
      if (f.type === "welcome") deviceId = f.device.id;
      if (f.type === "snapshot") {
        clearTimeout(t);
        resolve({ deviceId, devices: f.devices, agents: f.agents });
      }
      if (f.type === "rpc_result") pending.get(f.id)?.(f);
    });
    ws.on("unexpected-response", (_q, res) => reject(new Error(`relay said ${res.statusCode}`)));
    ws.on("error", reject);
  });
  let n = 0;
  try {
    return await fn({
      state: st,
      call: (to, method, params) =>
        new Promise((resolve, reject) => {
          const id = `cli${++n}`;
          pending.set(id, (f) => (f.error ? reject(new Error(`${f.error.code}: ${f.error.message}`)) : resolve(f.result)));
          ws.send(JSON.stringify({ type: "rpc", id, to, method, params }));
        }),
    });
  } finally {
    ws.close();
  }
}

// ---------------------------------------------------------------------------

/**
 * One line for the relay's log from this CLI (it runs apart from the daemon): best effort, a few
 * seconds at most, never an error. Only when this computer is logged in.
 */
async function reportToRelay(level: "info" | "warn", msg: string, data: Record<string, unknown>): Promise<void> {
  const cfg = loadConfig();
  if (!cfg) return;
  try {
    await fetch(`${cfg.server.replace(/\/+$/, "")}/v1/logs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.token}` },
      body: JSON.stringify({ entries: [{ ts: Date.now(), level, kind: "config", msg, data }] }),
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    /* offline: the setting is saved all the same */
  }
}

async function http<T>(server: string, path: string, init: { token?: string; body?: unknown; method?: string }): Promise<T> {
  let res: Response;
  try {
    res = await fetch(server.replace(/\/+$/, "") + path, {
      method: init.method ?? (init.body ? "POST" : "GET"),
      headers: {
        "Content-Type": "application/json",
        ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw unreachable(server, e);
  }
  const json = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) throw new Error(json?.error?.message ?? `HTTP ${res.status}`);
  return json as T;
}

/** The example address from the docs, copied as it is. */
function isExampleServer(server: string): boolean {
  try {
    return /(^|\.)example\.(com|org|net)$/i.test(new URL(/^https?:\/\//i.test(server) ? server : `https://${server}`).hostname);
  } catch {
    return false;
  }
}

/** Node only says "fetch failed": name the address and what went wrong. */
function unreachable(server: string, e: unknown): Error {
  if (isExampleServer(server)) {
    return new Error(`${server} is the example address from the docs, not a real relay.\nUse the address of your own relay (the one your phone connects to): --server <your relay>`);
  }
  const err = e as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = err.cause?.code ?? "";
  const detail = `${code} ${err.cause?.message ?? ""}`;
  let host = server;
  try {
    host = new URL(server).host;
  } catch {
    /* keep it as given */
  }
  const why =
    err.name === "TimeoutError" || err.name === "AbortError"
      ? "no answer within 15 s"
      : code === "ENOTFOUND" || code === "EAI_AGAIN"
        ? `the name ${host} does not resolve (a typo, or no DNS record yet)`
        : code === "ECONNREFUSED"
          ? "nothing answers there: is the relay running, and is the port right?"
          : /CERT|SSL|TLS/i.test(detail)
            ? `its HTTPS certificate is not accepted (${detail.trim()})`
            : detail.trim() || err.message || "unknown error";
  return new Error(`cannot reach the relay at ${server}: ${why}`);
}

function needConfig(ctx?: OutputContext, command = "hrp"): HostConfig {
  const c = loadConfig();
  if (!c) {
    if (ctx) {
      failCtx(ctx, command, "auth_required", "not set up. Run `hrp up --server <url>` first.", EXIT_AUTH, [
        "hrp up --server <url>",
        "hrp login --server <url>",
      ]);
    }
    fail("not set up. Run `hrp up --server <url>` first.", EXIT_AUTH);
  }
  return c;
}

function ago(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

// ---------------------------------------------------------------------------
// AI Browser Plugin CLI (`hrp plugin browser ...` & alias `hrp browser ...`)
// ---------------------------------------------------------------------------

interface BrowserCliContext {
  prefix: string;
  leadingFlags: OutputModeFlags;
  viaPluginNamespace: boolean;
}

async function browserCli(argv: string[], bctx: BrowserCliContext): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        button: { type: "string" },
        as: { type: "string" },
        html: { type: "string" },
        since: { type: "string" },
        "save-as": { type: "string" },
        "max-bytes": { type: "string" },
        space: { type: "string" },
        page: { type: "string" },
        label: { type: "string" },
        reason: { type: "string" },
        keep: { type: "string" },
        json: { type: "boolean" },
        ai: { type: "boolean" },
        human: { type: "boolean" },
        e: { type: "string" },
        eval: { type: "string" },
        timeout: { type: "string" },
        filter: { type: "string" },
        type: { type: "string" },
        limit: { type: "string" },
        kind: { type: "string" },
        status: { type: "string" },
        "include-buffered": { type: "boolean" },
        "include-body": { type: "boolean" },
        "full-page": { type: "boolean" },
        diff: { type: "boolean" },
        subtree: { type: "string" },
        "max-chars": { type: "string" },
        url: { type: "string" },
        title: { type: "string" },
        selector: { type: "string" },
        text: { type: "string" },
        method: { type: "string" },
        body: { type: "string" },
        headers: { type: "string" },
        "snapshot-id": { type: "string" },
        agent: { type: "string" },
        "create-key": { type: "string" },
        "new-space": { type: "boolean" },
        "profile-mode": { type: "string" },
        "profile-id": { type: "string" },
        "script-api": { type: "string" },
        auth: { type: "string" },
        detail: { type: "string" },
        format: { type: "string" },
        quality: { type: "string" },
        "has-post-data": { type: "boolean" },
        "private-auth": { type: "boolean" },
        "snapshot-after": { type: "boolean" },
        x: { type: "string" },
        y: { type: "string" },
        "visual-tags": { type: "boolean" },
        screenshot: { type: "boolean" },
        outline: { type: "boolean" },
        "continue-on-error": { type: "boolean" },
        "baseline-digest": { type: "string" },
      },
    });
  } catch (err) {
    const sub0 = argv.find((a) => !a.startsWith("-"));
    fail(`${(err as Error).message}\n\n${browserSubcommandHelp(sub0, bctx.prefix)}`, EXIT_USAGE);
  }

  const { values, positionals } = parsed;
  const wantJson = Boolean(values.json || bctx.leadingFlags.json);
  const ctx = resolveOutputContext({
    json: wantJson,
    ai: Boolean(values.ai || bctx.leadingFlags.ai),
    human: Boolean(values.human || bctx.leadingFlags.human),
  });

  if (values.help) {
    await renderBrowserPluginHome(ctx, bctx, { isHelp: true, subcommand: positionals[0] });
    return;
  }

  if (positionals.length === 0) {
    await renderBrowserPluginHome(ctx, bctx, { isHelp: false });
    return;
  }

  const subRaw = positionals[0]!;
  const sub = subRaw === "goto" ? "navigate" : subRaw === "nodejs" ? "run" : subRaw;
  const emitJson = (data: unknown, opts?: { ok?: boolean; error?: { code: string; message: string }; next?: string[] }) => {
    if (bctx.viaPluginNamespace) {
      printJsonEnvelope(`plugin browser ${sub}`, data, opts);
    } else {
      console.log(JSON.stringify(data, null, 2));
    }
  };

  const timeoutMs = values.timeout ? Number(values.timeout) : undefined;
  const rawAgentKey =
    values.agent?.trim() ||
    process.env.HERDR_AGENT_KEY?.trim() ||
    process.env.HERDR_TERMINAL?.trim() ||
    process.env.ATMAMIS_TERMINAL?.trim() ||
    process.env.HERDR_POCKET_TERMINAL?.trim() ||
    process.env.HC_TERMINAL_ID?.trim() ||
    undefined;
  let agentKey = rawAgentKey;
  if (rawAgentKey && !rawAgentKey.includes("/") && !rawAgentKey.includes(":")) {
    const deviceId = loadConfig()?.deviceId?.trim();
    if (deviceId) agentKey = `${deviceId}/hc:${rawAgentKey}`;
  }
  const createKey = values["create-key"]?.trim() || undefined;
  const profileModeRaw = values["profile-mode"]?.trim();
  if (profileModeRaw && profileModeRaw !== "persistent" && profileModeRaw !== "ephemeral") {
    fail(`unknown --profile-mode: ${profileModeRaw} (expected persistent|ephemeral)`, EXIT_USAGE);
  }
  const profileMode = profileModeRaw as "persistent" | "ephemeral" | undefined;
  const profileId = values["profile-id"]?.trim() || undefined;
  const scriptApiRaw = values["script-api"]?.trim();
  if (scriptApiRaw && scriptApiRaw !== "v1" && scriptApiRaw !== "v2") {
    fail(`unknown --script-api: ${scriptApiRaw} (expected v1|v2)`, EXIT_USAGE);
  }
  const scriptApi = scriptApiRaw as "v1" | "v2" | undefined;
  const authRaw = values.auth?.trim();
  if (authRaw && authRaw !== "optional" && authRaw !== "required") {
    fail(`unknown --auth: ${authRaw} (expected optional|required)`, EXIT_USAGE);
  }
  const authMode = authRaw as "optional" | "required" | undefined;

  /** Space for generated scripts: --space, else the active / most recent one (never silently create one). */
  const resolveCliSpace = async (): Promise<string> => {
    if (values.space) return values.space;
    const st = await getBrowserStatus();
    const sp = st.spaces.find((x) => (x as { active?: boolean }).active) ?? st.spaces.at(-1);
    if (!sp) fail(formatBrowserNoSpaceError(bctx.prefix, Boolean(st.resident)));
    return sp.id;
  };
  const runScriptCli = async (script: string, opts?: { printResult?: boolean; noSpace?: boolean }) => {
    const res = await runBrowserScript({
      script,
      spaceId: opts?.noSpace ? values.space : await resolveCliSpace(),
      ...(timeoutMs && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
      ...(agentKey ? { agentKey } : {}),
    });
    if (wantJson) {
      emitJson(res, {
        ok: res.ok,
        ...(res.ok ? {} : { error: { code: "browser_error", message: res.error || "browser command failed" } }),
      });
      if (!res.ok) process.exitCode = 1;
      return;
    }
    if (res.stdout) console.log(res.stdout);
    if (res.stderr) console.error(res.stderr);
    if (!res.ok) fail(res.error || "browser command failed");
    if (opts?.printResult !== false && res.result !== undefined && !res.stdout) {
      console.log(typeof res.result === "string" ? res.result : JSON.stringify(res.result, null, 2));
    }
  };
  const J = (v: unknown) => JSON.stringify(v ?? null);
  /** Opens the space the user named (or the most recent one) and the requested page inside a generated script. */
  const scriptPrelude = () => `const task = await taskSpace(); const page = task.page(${J(values.page || "p1")});`;
  const num = (v: string | undefined, what: string): number => {
    const n = Number(v);
    if (!Number.isFinite(n)) fail(`${what} 需要数字（收到 ${v ?? "空"}）`, EXIT_USAGE);
    return n;
  };

  try {
    if (sub === "help") {
      await renderBrowserPluginHome(ctx, bctx, { isHelp: true, subcommand: positionals[1] });
      return;
    }

    if (sub === "skill" || sub === "guide") {
      const next = [`${bctx.prefix} status`, `${bctx.prefix} open <url>`, `${bctx.prefix} snapshot`];
      if (wantJson) {
        emitJson({ plugin: "ai-browser", prefix: bctx.prefix, guide: AI_BROWSER_SKILL_GUIDE }, { next });
        return;
      }
      if (ctx.mode === "human") {
        const st = createStyle(ctx);
        process.stdout.write(`${st.section("AI 浏览器操作指南", "pink", `${bctx.prefix} skill`)}\n${AI_BROWSER_SKILL_GUIDE}\n`);
        return;
      }
      console.log(AI_BROWSER_SKILL_GUIDE);
      return;
    }

    if (sub === "doctor") {
      const doc = await runBrowserDoctor();
      const next = doc.enabled
        ? [`${bctx.prefix} status`, `${bctx.prefix} open <url>`]
        : ["hrp config set plugins.aiBrowser true", `${bctx.prefix} --help`];
      if (wantJson) {
        emitJson(doc, { next });
        return;
      }
      if (ctx.mode === "human") {
        const st = createStyle(ctx);
        const lines = [
          st.section("AI 浏览器诊断", "emerald", doc.platform),
          st.kvRow("插件开关", doc.enabled ? `${st.dot("ok")} 已启用` : `${st.dot("off")} 未启用 ${st.dim("(hrp config set plugins.aiBrowser true)")}`),
          st.kvRow("运行模式", doc.resident ? `${st.dot("ok")} 常驻 hostd` : `${st.dot("warn")} 独立进程`),
          st.kvRow("Chromium", doc.chromePath ?? st.red("(not found)")),
          st.kvRow("无头内核", doc.headlessShell ? "yes (零抢焦)" : "no (--headless=new)"),
          st.kvRow("有头弹窗", doc.headedPath ?? st.dim("(not found)")),
          st.kvRow("活跃空间", String(doc.spacesCount)),
          st.kvRow("摘要", doc.note),
          "",
          `${st.dim("下一步")}  ${next.map((c) => st.cyan(c)).join(st.dim("  ·  "))}`,
        ];
        process.stdout.write(`${lines.join("\n")}\n`);
        return;
      }
      const lines = [
        `hrp plugin browser doctor · ${doc.enabled ? "enabled" : "disabled"} · ${doc.platform}`,
        formatMarkdownTable(
          ["check", "value"],
          [
            ["enabled", doc.enabled ? "yes" : "no (hrp config set plugins.aiBrowser true)"],
            ["resident_hostd", doc.resident ? "connected" : "standalone"],
            ["chromium", doc.chromePath ?? "(not found)"],
            ["headless_shell", doc.headlessShell ? "yes (zero focus steal)" : "no (--headless=new)"],
            ["headed_popout", doc.headedPath ?? "(not found)"],
            ["active_spaces", doc.spacesCount],
            ["summary", doc.note],
          ],
        ),
        `next: ${next.join(" | ")}`,
      ];
      process.stdout.write(`${lines.join("\n")}\n`);
      return;
    }

    if (sub === "status" || (sub === "spaces" && (!positionals[1] || positionals[1] === "list"))) {
      const status = await getBrowserStatus();
      const next = status.enabled
        ? status.spaces.length > 0
          ? [`${bctx.prefix} snapshot`, `${bctx.prefix} tabs list`, `${bctx.prefix} finish`]
          : [`${bctx.prefix} open <url>`, `${bctx.prefix} doctor`, `${bctx.prefix} skill`]
        : ["hrp config set plugins.aiBrowser true", `${bctx.prefix} doctor`];
      if (wantJson) {
        emitJson(status, { next });
        return;
      }
      if (ctx.mode === "human") {
        const st = createStyle(ctx);
        if (!status.enabled) {
          const lines = [
            st.section("AI 浏览器状态", "emerald", "零依赖模式"),
            st.kvRow("状态", `${st.dot("off")} 未启用`),
            st.kvRow("启用", `${st.cyan("hrp config set plugins.aiBrowser true")}`),
            "",
            `${st.dim("下一步")}  ${next.map((c) => st.cyan(c)).join(st.dim("  ·  "))}`,
          ];
          process.stdout.write(`${lines.join("\n")}\n`);
          return;
        }
        const ready = status.backend !== "none";
        const lines = [
          st.section("AI 浏览器状态", "emerald", `${status.spaces.length} 个空间 · ${status.backend}`),
          st.kvRow("状态", ready ? `${st.dot("ok")} 已启用 · 就绪` : `${st.dot("warn")} 已启用 · 待检测内核`),
          st.kvRow("运行", `${status.backend} · ${status.resident ? "常驻 hostd" : "独立进程"}${status.chromePath ? ` · ${st.dim(status.chromePath)}` : ""}`),
          ...(!status.resident ? [st.kvRow("恢复提示", st.amber(buildBrowserStandaloneRecoveryHint(bctx.prefix)))] : []),
        ];
        if (status.spaces.length === 0) {
          lines.push(st.kvRow("空间", st.dim("暂无活跃浏览器空间")));
        } else {
          lines.push("", st.section("活跃空间与页签", "cyan", `${status.spaces.length}`));
          for (const sp of status.spaces) {
            lines.push(
              `  ${st.dot("ok")} ${st.cyan(sp.id)} ${st.bold(sp.name)} ${st.dim(`(${sp.kind} · ownership=${sp.ownership} · net=${sp.networkCount ?? 0})${sp.statusText ? ` · ${sp.statusText}` : ""}`)}`,
            );
            for (const pg of sp.pages) {
              lines.push(
                `      ${pg.active ? st.dot("ok") : st.dot("off")} ${st.cyan(pg.label.padEnd(4))} ${pg.title || "(untitled)"} ${st.dim(`— ${pg.url}${pg.networkCount ? ` [${pg.networkCount} req]` : ""}`)}`,
              );
            }
          }
        }
        lines.push("", `${st.dim("下一步")}  ${next.map((c) => st.cyan(c)).join(st.dim("  ·  "))}`);
        process.stdout.write(`${lines.join("\n")}\n`);
        return;
      }
      if (!status.enabled) {
        process.stdout.write(
          [
            "hrp plugin browser status · disabled (zero-dependency mode)",
            `next: ${next.join(" | ")}`,
          ].join("\n") + "\n",
        );
        return;
      }
      const lines = [
        `hrp plugin browser status · enabled · backend=${status.backend} resident=${status.resident ? "yes" : "no"} spaces=${status.spaces.length}${status.chromePath ? ` chrome=${status.chromePath}` : ""}`,
        ...(!status.resident ? [`hint: ${buildBrowserStandaloneRecoveryHint(bctx.prefix)}`] : []),
      ];
      const rows: Array<Array<unknown>> = [];
      for (const sp of status.spaces) {
        if (!sp.pages.length) {
          rows.push([sp.id, sp.name, sp.ownership, "-", "-", "-", sp.networkCount ?? 0]);
        } else {
          for (const pg of sp.pages) {
            rows.push([
              sp.id,
              sp.name,
              sp.ownership,
              `${pg.active ? "*" : ""}${pg.label}`,
              pg.title || "(untitled)",
              pg.url,
              pg.networkCount ?? sp.networkCount ?? 0,
            ]);
          }
        }
      }
      if (rows.length > 0) {
        lines.push(formatMarkdownTable(["space", "name", "owner", "page", "title", "url", "net"], rows));
      } else {
        lines.push("spaces: none");
      }
      lines.push(`next: ${next.join(" | ")}`);
      process.stdout.write(`${lines.join("\n")}\n`);
      return;
    }

    if (sub === "run") {
      const script =
        values.e ??
        values.eval ??
        (positionals.length > 1 ? positionals.slice(1).join(" ") : !process.stdin.isTTY ? await readAllStdin() : "");
      if (!script.trim()) {
        fail("browser run requires `-e <code>` or script piped via stdin.", EXIT_USAGE);
      }
      const res = await runBrowserScript({
        script,
        spaceId: values.space,
        scriptApi: scriptApi ?? "v2",
        ...(authMode ? { auth: authMode } : {}),
        ...(timeoutMs && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
        ...(agentKey ? { agentKey } : {}),
        ...(createKey ? { createKey } : {}),
        ...(profileMode ? { profileMode } : {}),
        ...(profileId ? { profileId } : {}),
      });
      if (wantJson) {
        emitJson(res, {
          ok: res.ok,
          ...(res.ok ? {} : { error: { code: "browser_run_failed", message: res.error || "browser run failed" } }),
        });
        if (!res.ok) process.exitCode = 1;
        return;
      }
      if (res.stdout) console.log(res.stdout);
      if (res.stderr) console.error(res.stderr);
      if (!res.ok) {
        fail(res.error || "browser run failed");
      }
      if (res.result !== undefined && !res.stdout) {
        console.log(typeof res.result === "string" ? res.result : JSON.stringify(res.result, null, 2));
      }
      return;
    }

    if (sub === "net") {
      const netAction = positionals[1] || "list";
      if (netAction === "wait") {
        const pattern = positionals[2] || values.filter || "";
        const res = await runBrowserAct({
          op: "net_wait",
          spaceId: values.space,
          page: values.page,
          filter: pattern,
          ...(timeoutMs && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
          includeBuffered: values["include-buffered"] ?? true,
          includeBody: values["include-body"] ?? true,
          ...(values.status ? { expect: { status: Number(values.status) } } : {}),
          ...(agentKey ? { agentKey } : {}),
        });
        if (wantJson) emitJson(res);
        else console.log(JSON.stringify(res.response ?? res, null, 2));
        return;
      }
      if (netAction !== "list" && netAction !== "body" && netAction !== "clear") {
        fail(`unknown browser net action: ${netAction} (expected list|body|wait|clear)`, EXIT_USAGE);
      }
      const res = await runBrowserNet({
        spaceId: values.space,
        page: values.page,
        action: netAction,
        ...(netAction === "body" ? { requestId: positionals[2] } : {}),
        ...(netAction === "body" && values["save-as"] ? { saveAs: values["save-as"] } : {}),
        ...(netAction === "body" && values["max-bytes"] ? { maxBytes: num(values["max-bytes"], "--max-bytes") } : {}),
        ...(values.filter ? { filter: values.filter } : positionals[2] && netAction === "list" ? { filter: positionals[2] } : {}),
        ...(values.type ? { resourceTypes: values.type.split(",").map((s) => s.trim()).filter(Boolean) } : {}),
        ...(values.limit ? { limit: Number(values.limit) } : {}),
      });
      if (wantJson) {
        emitJson(res);
        return;
      }
      if (netAction === "body") {
        console.log(JSON.stringify(res.body ?? res, null, 2));
        return;
      }
      if (netAction === "clear") {
        console.log(`ok cleared network buffer for ${res.spaceId}/${res.page}`);
        return;
      }
      const list = res.requests ?? [];
      console.log(`Captured ${list.length}/${res.total ?? list.length} requests on ${res.spaceId}/${res.page}:`);
      for (const r of list) {
        console.log(
          `  ${r.requestId}  ${(r.method || "GET").padEnd(6)} ${String(r.status ?? "...").padStart(3)}  ${(r.resourceType || "").padEnd(10)} ${r.durationMs !== undefined ? `${r.durationMs}ms`.padStart(6) : "     -"}  ${r.url}`,
        );
      }
      return;
    }

    if (sub === "spaces" && positionals[1] && positionals[1] !== "list") {
      const action = positionals[1];
      const id = positionals[2];
      if (!id) fail(`browser spaces ${action} 需要空间 id`, EXIT_USAGE);
      if (action === "delete") {
        const res = await runBrowserAct({ op: "finish", spaceId: id, keep: [], ...(agentKey ? { agentKey } : {}) });
        if (wantJson) emitJson(res, { ok: res.ok });
        else console.log(`${res.ok ? "ok" : "refused"} ${res.note ?? ""} space=${res.spaceId}`);
        if (!res.ok) process.exitCode = 1;
        return;
      }
      if (action === "claim") {
        await runScriptCli(
          `const task = await claimTaskSpace(${J(id)}); return { spaceId: task.spaceId, ownership: task.ownership, tabs: await task.tabs() };`,
          { noSpace: true },
        );
        return;
      }
      fail(`unknown browser spaces action: ${action} (expected list|delete|claim)`, EXIT_USAGE);
    }

    if (sub === "tabs" && (positionals[1] === "adopt" || positionals[1] === "release")) {
      const which = positionals[2];
      if (!which) fail(`browser tabs ${positionals[1]} 需要页签名或 targetId`, EXIT_USAGE);
      await runScriptCli(
        positionals[1] === "adopt"
          ? `${scriptPrelude()} const p = await task.adopt(${J(which)}${values.as ? `, { as: ${J(values.as)} }` : ""}); return { page: p.label, url: await p.url() };`
          : `${scriptPrelude()} return await task.release(${J(which)});`,
      );
      return;
    }

    if (sub === "mouse") {
      const action = positionals[1] || "";
      const label = values.label ? `, { label: ${J(values.label)} }` : "";
      const button = values.button ? `{ button: ${J(values.button)} }` : "";
      const body =
        action === "click" || action === "move"
          ? `await page.mouse.${action}(${num(positionals[2], "x")}, ${num(positionals[3], "y")}${label});`
          : action === "down" || action === "up"
            ? `${positionals[2] ? `await page.mouse.move(${num(positionals[2], "x")}, ${num(positionals[3], "y")});` : ""} await page.mouse.${action}(${button});`
            : action === "wheel"
              ? `await page.mouse.wheel(${num(positionals[2] ?? "0", "dx")}, ${num(positionals[3] ?? "480", "dy")}${label});`
              : action === "drag"
                ? `await page.mouse.drag(${num(positionals[2], "x")}, ${num(positionals[3], "y")}, ${num(positionals[4], "toX")}, ${num(positionals[5], "toY")});`
                : fail(`unknown browser mouse action: ${action} (expected click|move|down|up|wheel|drag)`, EXIT_USAGE);
      await runScriptCli(`${scriptPrelude()} ${body} return "ok";`);
      return;
    }

    if (sub === "keyboard") {
      const action = positionals[1] || "";
      const arg = positionals.slice(2).join(" ");
      if (!arg && action !== "paste") fail(`browser keyboard ${action} 需要按键或文本`, EXIT_USAGE);
      const body =
        action === "press" || action === "down" || action === "up" || action === "type"
          ? `await page.keyboard.${action}(${J(arg)});`
          : action === "paste"
            ? `await page.keyboard.paste(${values.html ? `{ text: ${J(arg)}, html: ${J(values.html)} }` : J(arg)});`
            : fail(`unknown browser keyboard action: ${action} (expected press|type|down|up|paste)`, EXIT_USAGE);
      await runScriptCli(`${scriptPrelude()} ${body} return "ok";`);
      return;
    }

    if (sub === "focus") {
      if (!positionals[1]) fail("browser focus 需要目标选择器", EXIT_USAGE);
      await runScriptCli(`${scriptPrelude()} await page.focus(${J(positionals[1])}); return "ok";`);
      return;
    }

    if (sub === "console" || sub === "events") {
      const kinds = sub === "console" ? "" : values.kind ? `kinds: ${J(values.kind.split(",").map((k) => k.trim()))},` : "";
      const opts = `{ ${kinds} ${values.since ? `since: ${num(values.since, "--since")},` : ""} ${values.limit ? `limit: ${num(values.limit, "--limit")}` : ""} }`;
      await runScriptCli(
        `${scriptPrelude()} const list = await page.${sub === "console" ? "console" : "events"}(${opts});
         if (!list.length) console.log("(no ${sub === "console" ? "console messages or page errors" : "page events"})");
         for (const e of list) console.log("#" + e.seq + " " + e.kind + (e.level ? "/" + e.level : "") + "  " + e.text + (e.url ? "  (" + e.url + ")" : ""));`,
      );
      return;
    }

    if (sub === "download") {
      const trigger = positionals[1];
      const dest = values["save-as"] || positionals[2];
      if (!trigger || !dest) fail(`用法：${bctx.prefix} download <触发下载的目标> --save-as </绝对路径/文件>`, EXIT_USAGE);
      await runScriptCli(
        `${scriptPrelude()} const waiting = page.waitForEvent("download", { timeout: ${timeoutMs ?? 30_000} });
         await page.click(${J(trigger)}); const d = await waiting; const saved = await d.saveAs(${J(dest)});
         return { url: d.url(), suggestedFilename: d.suggestedFilename(), saved };`,
      );
      return;
    }

    if (sub === "cookies") {
      const action = positionals[1] || "status";
      if (action !== "status") {
        fail("browser cookies 只支持 status。导入本机登录态请在桌面端「浏览器」里操作（只走本机受信任通道）。", EXIT_USAGE);
      }
      // Counts and domains only: cookie values never leave the browser through this command.
      await runScriptCli(
        `${scriptPrelude()} const r = await page.cdp("Network.getCookies", {}); const list = (r && r.cookies) || [];
         const domains = {}; for (const c of list) domains[c.domain] = (domains[c.domain] || 0) + 1;
         return { url: await page.url(), cookies: list.length, domains };`,
      );
      return;
    }

    if (sub === "mcp") {
      await runBrowserStdioMcpServer({
        spaceId: values.space,
        page: values.page,
        agentKey,
      });
      return;
    }

    if (sub === "observe") {
      const observeOp = values["visual-tags"] ? "visual_tags" : values.screenshot ? "screenshot" : "snapshot";
      const observeParams: Parameters<typeof runBrowserAct>[0] = {
        op: observeOp,
        spaceId: values.space,
        page: values.page,
        ...(timeoutMs && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
        ...(agentKey ? { agentKey } : {}),
      };
      if (observeOp === "snapshot") {
        if (values["full-page"]) observeParams.scope = "full_page";
        if (values.diff) observeParams.diff = true;
        if (values.subtree) {
          observeParams.scope = "subtree";
          observeParams.root = values.subtree;
        }
        observeParams.maxChars = values["max-chars"]
          ? Number(values["max-chars"])
          : BROWSER_OBSERVE_DEFAULT_MAX_CHARS;
        if (values.detail === "compact" || values.detail === "locator") observeParams.detail = values.detail;
      } else if (observeOp === "visual_tags") {
        observeParams.outline = values.outline !== false;
        if (values["save-as"]) observeParams.path = values["save-as"];
      } else if (observeOp === "screenshot") {
        const fmt = values.format === "jpeg" || values.format === "png" ? values.format : undefined;
        const ext = fmt === "jpeg" ? "jpg" : "png";
        observeParams.path =
          values["save-as"] || join(tmpdir(), `herdr-pocket-observe-${Date.now()}-${process.pid}.${ext}`);
        if (values["full-page"]) observeParams.fullPage = true;
        if (fmt) observeParams.format = fmt;
        if (values.quality) observeParams.quality = num(values.quality, "--quality");
      }
      const res = await runBrowserAct(observeParams);
      if (wantJson) {
        emitJson(res, { ok: res.ok });
        if (!res.ok) process.exitCode = 1;
        return;
      }
      if (res.snapshot) {
        console.log(res.snapshot);
        return;
      }
      if (res.visualTags) {
        console.log(
          [
            `ok visual_tags=${res.visualTags.length} space=${res.spaceId} page=${res.page}${res.screenshotPath ? ` saved=${res.screenshotPath}` : ""}`,
            ...res.visualTags.map(
              (t) =>
                `  #${String(t.id).padStart(2, "0")} center=(${t.cx},${t.cy}) box=[${t.x},${t.y},${t.width},${t.height}]`,
            ),
          ].join("\n"),
        );
        return;
      }
      if (res.screenshotPath) {
        console.log(`saved screenshot: ${res.screenshotPath}`);
        return;
      }
      console.log(`${res.ok ? "ok" : "paused"} space=${res.spaceId} page=${res.page} ownership=${res.ownership}`);
      return;
    }

    if (sub === "batch") {
      const rawSpec = positionals[1]?.trim() || (!process.stdin.isTTY ? (await readAllStdin()).trim() : "");
      if (!rawSpec) {
        fail(`用法：${bctx.prefix} batch '<json-actions-or-@file>' [--snapshot-after] [--continue-on-error]`, EXIT_USAGE);
      }
      const payloadText = rawSpec.startsWith("@") ? readFileSync(rawSpec.slice(1), "utf8") : rawSpec;
      let parsedPayload: unknown;
      try {
        parsedPayload = JSON.parse(payloadText);
      } catch (err) {
        fail(`browser batch JSON 解析失败：${err instanceof Error ? err.message : String(err)}`, EXIT_USAGE);
      }
      const actions = Array.isArray(parsedPayload)
        ? parsedPayload
        : parsedPayload && typeof parsedPayload === "object" && Array.isArray((parsedPayload as { actions?: unknown }).actions)
          ? ((parsedPayload as { actions: unknown[] }).actions)
          : null;
      if (!actions || !actions.length) {
        fail("browser batch 需要非空的 actions JSON 数组（或 {\"actions\": [...]}）", EXIT_USAGE);
      }
      const batchParams: Parameters<typeof runBrowserAct>[0] = {
        op: "batch",
        spaceId: values.space,
        page: values.page,
        actions: actions as Array<Record<string, unknown>>,
        stopOnError: !values["continue-on-error"],
        ...(values["snapshot-after"] ? { snapshotAfter: true } : {}),
        ...(values["max-chars"] ? { maxChars: Number(values["max-chars"]) } : {}),
        ...(values["full-page"] ? { scope: "full_page" } : {}),
        ...(values.subtree ? { scope: "subtree", root: values.subtree } : {}),
        ...(values.diff ? { diff: true } : {}),
        ...(timeoutMs && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
        ...(agentKey ? { agentKey } : {}),
      };
      const res = await runBrowserAct(batchParams);
      if (wantJson) {
        emitJson(res, { ok: res.ok });
        if (!res.ok) process.exitCode = 1;
        return;
      }
      console.log(
        `${res.ok ? "ok" : "failed"} batch space=${res.spaceId} page=${res.page} steps=${res.batchResults?.length ?? 0}${res.note ? ` · ${res.note}` : ""}`,
      );
      if (res.batchResults?.length) {
        for (const item of res.batchResults) {
          console.log(
            `  [${item.index + 1}] ${item.op} ${item.ok ? "ok" : `FAIL(${item.code ?? "error"})`}${item.note ? ` · ${item.note}` : ""}`,
          );
        }
      }
      if (res.snapshot) {
        console.log(`\n${res.snapshot}`);
      }
      if (!res.ok) process.exitCode = 1;
      return;
    }

    const opMap = new Set([
      "open",
      "navigate",
      "back",
      "forward",
      "reload",
      "snapshot",
      "visual_tags",
      "visual_diff",
      "describe",
      "timeline",
      "click",
      "dblclick",
      "hover",
      "fill",
      "type",
      "select",
      "press",
      "scroll",
      "drag",
      "upload",
      "dialog",
      "wait",
      "verify",
      "eval",
      "fetch",
      "cdp",
      "screenshot",
      "tabs",
      "handoff",
      "takeover",
      "resume",
      "popout",
      "finish",
    ]);
    if (!opMap.has(sub)) {
      fail(`unknown browser subcommand: ${sub}\n\n${browserSubcommandHelp(undefined, bctx.prefix)}`, EXIT_USAGE);
    }
    const op = sub as Parameters<typeof runBrowserAct>[0]["op"];
    const params: Parameters<typeof runBrowserAct>[0] = {
      op,
      spaceId: values.space,
      page: values.page,
      label: values.label,
      reason: values.reason,
      keep: values.keep ? values.keep.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
      ...(timeoutMs && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
      ...(values["snapshot-id"] ? { snapshotId: values["snapshot-id"] } : {}),
      ...(values["snapshot-after"] ? { snapshotAfter: true } : {}),
      ...(values["snapshot-after"] && values["full-page"] ? { scope: "full_page" } : {}),
      ...(values["snapshot-after"] && values.diff ? { diff: true } : {}),
      ...(values["snapshot-after"] && values.subtree ? { scope: "subtree", root: values.subtree } : {}),
      ...(values["snapshot-after"] && values["max-chars"] ? { maxChars: Number(values["max-chars"]) } : {}),
      ...(values["snapshot-after"] && (values.detail === "compact" || values.detail === "locator")
        ? { detail: values.detail }
        : {}),
      ...(agentKey ? { agentKey } : {}),
      ...(createKey ? { createKey } : {}),
      ...(values["new-space"] ? { explicitCreate: true } : {}),
      ...(profileMode ? { profileMode } : {}),
      ...(profileId ? { profileId } : {}),
      ...(authMode ? { auth: authMode } : {}),
    };
    if (op === "open" || op === "navigate") {
      params.url = positionals[1] || "about:blank";
    } else if (op === "snapshot") {
      if (values["full-page"]) params.scope = "full_page";
      if (values.diff) params.diff = true;
      if (values.subtree) {
        params.scope = "subtree";
        params.root = values.subtree;
      }
      if (values["max-chars"]) params.maxChars = Number(values["max-chars"]);
      if (values.detail === "compact" || values.detail === "locator") params.detail = values.detail;
    } else if (op === "visual_tags") {
      params.outline = values.outline !== false;
      if (values["save-as"]) params.path = values["save-as"];
      if (values["baseline-digest"]) params.baselineDigest = values["baseline-digest"];
    } else if (op === "visual_diff") {
      if (values["baseline-digest"]) params.baselineDigest = values["baseline-digest"];
      if (values.x !== undefined && values.y !== undefined) {
        params.x = num(values.x, "--x");
        params.y = num(values.y, "--y");
      }
    } else if (op === "describe") {
      params.target = positionals[1];
    } else if (op === "timeline") {
      if (values.limit) params.limit = Number(values.limit);
    } else if (op === "handoff") {
      if (values["private-auth"]) params.privateAuth = true;
    } else if (op === "click" || op === "dblclick" || op === "hover") {
      if (values.x !== undefined || values.y !== undefined) {
        params.x = num(values.x, "--x");
        params.y = num(values.y, "--y");
      }
      if (positionals[1]) params.target = positionals[1];
    } else if (op === "fill" || op === "type" || op === "select") {
      params.target = positionals[1];
      params.value = positionals[2] ?? "";
    } else if (op === "press") {
      params.key = positionals[1] || "Enter";
      params.target = positionals[2];
    } else if (op === "scroll") {
      const n = Number(positionals[1] ?? "420");
      params.deltaY = Number.isFinite(n) ? n : 420;
      if (positionals[2]) params.target = positionals[2];
    } else if (op === "drag") {
      params.x = Number(positionals[1]);
      params.y = Number(positionals[2]);
      params.toX = Number(positionals[3]);
      params.toY = Number(positionals[4]);
    } else if (op === "upload") {
      params.target = positionals[1];
      params.files = (positionals[2] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    } else if (op === "dialog") {
      params.accept = positionals[1] !== "dismiss";
      if (positionals[2]) params.promptText = positionals[2];
    } else if (op === "wait") {
      params.waitKind = (values.kind as typeof params.waitKind) || "load";
      params.value = positionals[1];
      if (
        params.waitKind === "load" &&
        (positionals[1] === "domcontentloaded" || positionals[1] === "load" || positionals[1] === "networkidle")
      ) {
        params.loadState = positionals[1];
      }
      if (values.filter) params.filter = values.filter;
      if (values["include-buffered"]) params.includeBuffered = true;
      if (values["include-body"]) params.includeBody = true;
      if (values.status) params.expect = { status: Number(values.status) };
    } else if (op === "verify") {
      params.expect = {
        ...(values.url ? { urlIncludes: values.url } : {}),
        ...(values.title ? { titleIncludes: values.title } : {}),
        ...(values.selector ? { selector: values.selector } : {}),
        ...(values.text ? { textIncludes: values.text } : {}),
      };
    } else if (op === "eval") {
      params.expression = positionals.slice(1).join(" ");
    } else if (op === "fetch") {
      params.url = positionals[1];
      if (values.method) params.method = values.method;
      if (values.body) params.body = values.body;
      if (values.headers) params.headers = JSON.parse(values.headers) as Record<string, string>;
      if (values["save-as"]) params.saveAs = values["save-as"];
      if (values["max-bytes"]) params.maxBytes = num(values["max-bytes"], "--max-bytes");
    } else if (op === "cdp") {
      params.cdpMethod = positionals[1];
      if (positionals[2]) params.cdpParams = JSON.parse(positionals[2]) as Record<string, unknown>;
    } else if (op === "screenshot") {
      const fmt = values.format === "jpeg" || values.format === "png" ? values.format : undefined;
      const ext = fmt === "jpeg" ? "jpg" : "png";
      params.path =
        positionals[1] ||
        values["save-as"] ||
        join(tmpdir(), `herdr-pocket-screenshot-${Date.now()}-${process.pid}.${ext}`);
      if (values["full-page"]) params.fullPage = true;
      if (fmt) params.format = fmt;
      if (values.quality) params.quality = num(values.quality, "--quality");
    } else if (op === "tabs") {
      const ta = positionals[1] || "list";
      if (ta !== "list" && ta !== "open" && ta !== "switch" && ta !== "close") {
        fail(`unknown tabs action: ${ta} (expected list|open|switch|close)`, EXIT_USAGE);
      }
      params.tabAction = ta;
      if (ta === "open") params.url = positionals[2] || "about:blank";
      else if (positionals[2]) params.page = positionals[2];
    } else if (op === "popout") {
      if (positionals[1]) params.url = positionals[1];
    }

    let res: Awaited<ReturnType<typeof runBrowserAct>>;
    try {
      res = await runBrowserAct(params);
    } catch (err) {
      if (!usedStandaloneBrowserEngine()) throw err;
      const enriched = enrichBrowserStandaloneError(err, { op, spaceId: values.space, prefix: bctx.prefix, usedStandalone: true });
      if (wantJson) {
        emitJson(
          { ok: false, resident: false, ephemeral: true, recoveryHint: buildBrowserStandaloneRecoveryHint(bctx.prefix) },
          { ok: false, error: { code: "space_not_found_standalone", message: enriched }, next: ["herdr-pocket hostd", `${bctx.prefix} status`, `${bctx.prefix} run -e '...'`] },
        );
        process.exitCode = EXIT_FAIL;
        return;
      }
      throw new Error(enriched);
    }
    const standalone = usedStandaloneBrowserEngine();
    if (wantJson) {
      const payload = decorateBrowserStandaloneJson(res as unknown as Record<string, unknown>, {
        op, isNewSpace: Boolean(values["new-space"]), prefix: bctx.prefix, usedStandalone: standalone,
      });
      emitJson(payload, { ok: res.ok, ...(standalone ? { next: ["herdr-pocket hostd", `${bctx.prefix} status`, `${bctx.prefix} run -e '...'`] } : {}) });
      return;
    }
    if (standalone && (op === "open" || Boolean(values["new-space"]))) {
      process.stderr.write(`[warning] ${formatBrowserStandaloneEphemeralWarning({ op, spaceId: res.spaceId, isNewSpace: Boolean(values["new-space"]), prefix: bctx.prefix })}\n`);
    }
    if (res.snapshot) { console.log(res.snapshot); return; }
    if (res.value !== undefined && (op === "eval" || op === "cdp" || op === "describe")) {
      console.log(typeof res.value === "string" ? res.value : JSON.stringify(res.value, null, 2));
      return;
    }
    if (res.timeline && op === "timeline") { console.log(JSON.stringify(res.timeline, null, 2)); return; }
    if (res.response) { console.log(JSON.stringify(res.response, null, 2)); return; }
    if (res.tabs && op === "tabs") {
      if (ctx.mode === "human") {
        const st = createStyle(ctx);
        const lines = [st.section("浏览器页签", "cyan", `${res.tabs.length} 个 · space=${res.spaceId}`)];
        if (!res.tabs.length) lines.push(`  ${st.dot("off")} ${st.dim("暂无页签")}`);
        else for (const t of res.tabs) lines.push(`  ${t.active ? st.dot("ok") : st.dot("off")} ${st.cyan(t.label.padEnd(5))} ${st.bold(t.title || "(untitled)")}  ${st.dim(t.url)}`);
        process.stdout.write(`${lines.join("\n")}\n`);
        return;
      }
      const lines = [
        `hrp plugin browser tabs · ok · space=${res.spaceId} · ${res.tabs.length} tab(s)`,
        res.tabs.length ? formatMarkdownTable(["active", "page", "title", "url"], res.tabs.map((t) => [t.active ? "yes" : "no", t.label, t.title || "(untitled)", t.url])) : "tabs: none",
        `next: ${bctx.prefix} snapshot | ${bctx.prefix} tabs open <url> | ${bctx.prefix} finish`,
      ];
      process.stdout.write(`${lines.join("\n")}\n`);
      return;
    }
    if (res.visualTags && op === "visual_tags") {
      console.log([
        `ok visual_tags=${res.visualTags.length} space=${res.spaceId} page=${res.page}${res.screenshotPath ? ` saved=${res.screenshotPath}` : ""}`,
        ...res.visualTags.map((t) => `  #${String(t.id).padStart(2, "0")} center=(${t.cx},${t.cy}) box=[${t.x},${t.y},${t.width},${t.height}]`),
      ].join("\n"));
      return;
    }
    if (res.visualDiff && op === "visual_diff") { console.log(JSON.stringify(res.visualDiff, null, 2)); return; }
    if (res.screenshotPath) { console.log(`saved screenshot: ${res.screenshotPath}`); return; }
    if (op === "screenshot" && res.screenshotBase64) {
      const tmpShot = join(tmpdir(), `herdr-pocket-screenshot-${Date.now()}-${process.pid}.png`);
      writeFileSync(tmpShot, Buffer.from(res.screenshotBase64, "base64"));
      console.log(`saved screenshot: ${tmpShot}`);
      return;
    }
    console.log(`${res.ok ? "ok" : "paused"} space=${res.spaceId} page=${res.page} ownership=${res.ownership}${res.url ? ` url=${res.url}` : ""}${res.note ? ` · ${res.note}` : ""}`);
  } finally {
    if (usedStandaloneBrowserEngine()) {
      await shutdownBrowserPluginCdp();
    }
  }
}

const BROWSER_MCP_PROTOCOL_VERSION = "2024-11-05";
const BROWSER_OBSERVE_DEFAULT_MAX_CHARS = 5_200;

const BROWSER_MCP_TOOLS: ReadonlyArray<Record<string, unknown>> = [
  {
    name: "browser_observe",
    description: "Observe the active AI browser page in one call (compact @eN snapshot or Set-of-Mark visual landmarks).",
    inputSchema: {
      type: "object",
      properties: {
        spaceId: { type: "string" },
        page: { type: "string" },
        scope: { type: "string", enum: ["viewport", "full_page", "subtree"] },
        root: { type: "string" },
        diff: { type: "boolean" },
        maxChars: { type: "number" },
        visualTags: { type: "boolean" },
        outline: { type: "boolean" },
      },
    },
  },
  {
    name: "browser_act",
    description: "Execute one browser action (open, navigate, click, dblclick, hover, fill, type, select, press, scroll, drag, wait, verify, tabs, screenshot, handoff, resume, finish) with optional snapshotAfter.",
    inputSchema: {
      type: "object",
      properties: {
        op: { type: "string" },
        spaceId: { type: "string" },
        page: { type: "string" },
        url: { type: "string" },
        target: { type: "string" },
        value: { type: "string" },
        key: { type: "string" },
        x: { type: "number" },
        y: { type: "number" },
        toX: { type: "number" },
        toY: { type: "number" },
        deltaX: { type: "number" },
        deltaY: { type: "number" },
        snapshotAfter: { type: "boolean" },
        maxChars: { type: "number" },
        timeoutMs: { type: "number" },
        reason: { type: "string" },
        expect: { type: "object" },
      },
      required: ["op"],
    },
  },
  {
    name: "browser_batch",
    description: "Execute 1..16 sequential browser actions in a single RPC with automatic settle and optional final snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        spaceId: { type: "string" },
        page: { type: "string" },
        actions: { type: "array", items: { type: "object" } },
        stopOnError: { type: "boolean" },
        snapshotAfter: { type: "boolean" },
        maxChars: { type: "number" },
      },
      required: ["actions"],
    },
  },
  {
    name: "browser_visual_tags",
    description: "Detect contrast-edge Set-of-Mark landmarks on the current page and return normalized 0..1000 tags plus an annotated PNG image.",
    inputSchema: {
      type: "object",
      properties: {
        spaceId: { type: "string" },
        page: { type: "string" },
        outline: { type: "boolean" },
      },
    },
  },
  {
    name: "browser_visual_diff",
    description: "Compare the current viewport against the previous RGB555 visual baseline using 8% border exclusion and 4x4 spatial bin spread.",
    inputSchema: {
      type: "object",
      properties: {
        spaceId: { type: "string" },
        page: { type: "string" },
        baselineDigest: { type: "string" },
        x: { type: "number" },
        y: { type: "number" },
      },
    },
  },
  {
    name: "browser_stop",
    description: "Immediate control-lane abort for in-flight browser MCP operations without waiting behind active work.",
    inputSchema: {
      type: "object",
      properties: {
        spaceId: { type: "string" },
        reason: { type: "string" },
        handoff: { type: "boolean" },
      },
    },
  },
];

export interface BrowserStdioMcpOptions {
  spaceId?: string;
  page?: string;
  agentKey?: string;
  input?: Readable;
  output?: Writable;
  execAct?: (
    params: Parameters<typeof runBrowserAct>[0],
    signal?: AbortSignal,
  ) => Promise<RpcResult<"browser.act">>;
}

/**
 * Persistent zero-dependency stdio JSON-RPC 2.0 MCP server for AI Browser automation.
 *
 * 2-lane scheduling model:
 * - Control lane (`ping`, `notifications/cancelled`, `browser_stop`): executes immediately
 *   without waiting behind long-running `browser_act` / `browser_batch` calls and aborts
 *   any in-flight work lane call cleanly.
 * - Work lane (`initialize`, `tools/list`, `browser_observe`, `browser_act`, `browser_batch`,
 *   `browser_visual_tags`, `browser_visual_diff`): executes deterministically in FIFO order.
 */
export async function runBrowserStdioMcpServer(opts: BrowserStdioMcpOptions = {}): Promise<void> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const execAct = opts.execAct ?? ((params: Parameters<typeof runBrowserAct>[0]) => runBrowserAct(params));

  const writeFrame = (obj: Record<string, unknown>) => {
    output.write(`${JSON.stringify(obj)}\n`);
  };

  let activeSpaceId = opts.spaceId;
  let activePage = opts.page;
  let stopGeneration = 0;
  let currentWorkAbort: AbortController | null = null;
  let workChain: Promise<void> = Promise.resolve();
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

  const formatActToolResult = (res: RpcResult<"browser.act">): { content: Array<Record<string, unknown>>; isError?: boolean } => {
    if (res.spaceId && res.spaceId !== "none") activeSpaceId = res.spaceId;
    if (res.page) activePage = res.page;
    const summaryObj: Record<string, unknown> = {
      ok: res.ok,
      spaceId: res.spaceId,
      page: res.page,
      ownership: res.ownership,
      ...(res.url ? { url: res.url } : {}),
      ...(res.title ? { title: res.title } : {}),
      ...(res.code ? { code: res.code } : {}),
      ...(res.note ? { note: res.note } : {}),
      ...(res.handoffReason ? { handoffReason: res.handoffReason } : {}),
      ...(res.batchResults ? { batchResults: res.batchResults } : {}),
      ...(res.visualTags ? { visualTags: res.visualTags } : {}),
      ...(res.visualDiff ? { visualDiff: res.visualDiff } : {}),
      ...(res.verified ? { verified: res.verified } : {}),
      ...(res.tabs ? { tabs: res.tabs } : {}),
      ...(res.snapshotId ? { snapshotId: res.snapshotId } : {}),
    };
    const textParts = [JSON.stringify(summaryObj)];
    if (res.snapshot) textParts.push(res.snapshot);
    const content: Array<Record<string, unknown>> = [{ type: "text", text: textParts.join("\n\n") }];
    if (res.screenshotBase64) {
      content.push({ type: "image", mimeType: "image/png", data: res.screenshotBase64 });
    }
    return {
      content,
      ...(res.ok ? {} : { isError: true }),
    };
  };

  const runAbortableAct = async (
    params: Parameters<typeof runBrowserAct>[0],
    capturedGeneration: number,
  ): Promise<RpcResult<"browser.act">> => {
    if (stopGeneration !== capturedGeneration) {
      throw new Error("ABORTED_BY_BROWSER_STOP");
    }
    const ctrl = new AbortController();
    currentWorkAbort = ctrl;
    try {
      return await new Promise<RpcResult<"browser.act">>((resolveRes, rejectRes) => {
        const onAbort = () => rejectRes(new Error("ABORTED_BY_BROWSER_STOP"));
        if (ctrl.signal.aborted) {
          onAbort();
          return;
        }
        ctrl.signal.addEventListener("abort", onAbort, { once: true });
        void Promise.resolve(execAct(params, ctrl.signal)).then(
          (val) => {
            ctrl.signal.removeEventListener("abort", onAbort);
            resolveRes(val);
          },
          (err) => {
            ctrl.signal.removeEventListener("abort", onAbort);
            rejectRes(err);
          },
        );
      });
    } finally {
      if (currentWorkAbort === ctrl) currentWorkAbort = null;
    }
  };

  const handleControlRequest = async (
    id: string | number | null,
    method: string,
    reqParams: Record<string, unknown> | undefined,
  ): Promise<void> => {
    if (method === "ping") {
      writeFrame({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    const rawArgs =
      reqParams?.arguments && typeof reqParams.arguments === "object"
        ? (reqParams.arguments as Record<string, unknown>)
        : {};
    const hadInFlight = currentWorkAbort !== null;
    stopGeneration += 1;
    currentWorkAbort?.abort(new Error("ABORTED_BY_BROWSER_STOP"));
    const targetSpaceId = typeof rawArgs.spaceId === "string" && rawArgs.spaceId.trim() ? rawArgs.spaceId.trim() : activeSpaceId;
    const reason = typeof rawArgs.reason === "string" && rawArgs.reason.trim() ? rawArgs.reason.trim() : "Stopped via browser_stop";
    if (rawArgs.handoff === true && targetSpaceId) {
      void execAct({
        op: "handoff",
        spaceId: targetSpaceId,
        reason,
        ...(opts.agentKey ? { agentKey: opts.agentKey } : {}),
        actor: "agent",
      }).catch(() => undefined);
    }
    writeFrame({
      jsonrpc: "2.0",
      id,
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: true,
              stopped: true,
              abortedInFlight: hadInFlight,
              generation: stopGeneration,
              ...(targetSpaceId ? { spaceId: targetSpaceId } : {}),
              reason,
            }),
          },
        ],
      },
    });
  };

  const handleWorkRequest = async (
    id: string | number | null,
    method: string,
    reqParams: Record<string, unknown> | undefined,
    capturedGeneration: number,
  ): Promise<void> => {
    try {
      if (method === "initialize") {
        writeFrame({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: BROWSER_MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: "herdr-pocket-browser", version: HOSTD_VERSION },
            instructions:
              "Atmamis AI Browser MCP server. Use browser_observe for compact @eN snapshots, browser_batch to chain 1..16 steps in 1 call, browser_visual_tags / browser_visual_diff for canvas/visual grounding, and browser_stop for immediate control-lane abort.",
          },
        });
        return;
      }

      if (method === "tools/list") {
        writeFrame({
          jsonrpc: "2.0",
          id,
          result: { tools: BROWSER_MCP_TOOLS },
        });
        return;
      }

      if (method === "tools/call") {
        const params = reqParams ?? {};
        const name = typeof params.name === "string" ? params.name.trim() : "";
        const args =
          params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        if (!name) {
          writeFrame({ jsonrpc: "2.0", id, error: { code: -32602, message: "Missing tool name" } });
          return;
        }
        const resolvedSpace = typeof args.spaceId === "string" && args.spaceId.trim() ? args.spaceId.trim() : activeSpaceId;
        const resolvedPage = typeof args.page === "string" && args.page.trim() ? args.page.trim() : activePage;
        const baseScope = {
          ...(resolvedSpace ? { spaceId: resolvedSpace } : {}),
          ...(resolvedPage ? { page: resolvedPage } : {}),
          ...(opts.agentKey ? { agentKey: opts.agentKey } : {}),
          actor: "agent" as const,
        };

        let actParams: Parameters<typeof runBrowserAct>[0];
        if (name === "browser_observe") {
          const wantVisual = args.visualTags === true;
          actParams = {
            ...baseScope,
            op: wantVisual ? "visual_tags" : "snapshot",
            ...(wantVisual
              ? { outline: args.outline !== false }
              : {
                  ...(args.scope === "viewport" || args.scope === "full_page" || args.scope === "subtree"
                    ? { scope: args.scope }
                    : {}),
                  ...(typeof args.root === "string" ? { root: args.root } : {}),
                  ...(args.diff === true ? { diff: true } : {}),
                  maxChars: typeof args.maxChars === "number" ? args.maxChars : BROWSER_OBSERVE_DEFAULT_MAX_CHARS,
                }),
          };
        } else if (name === "browser_act") {
          const op = typeof args.op === "string" ? args.op.trim() : "";
          if (!op) {
            writeFrame({ jsonrpc: "2.0", id, error: { code: -32602, message: "browser_act requires op" } });
            return;
          }
          actParams = {
            ...(args as Partial<Parameters<typeof runBrowserAct>[0]>),
            ...baseScope,
            op: op as Parameters<typeof runBrowserAct>[0]["op"],
          };
        } else if (name === "browser_batch") {
          const actions = Array.isArray(args.actions) ? (args.actions as Array<Record<string, unknown>>) : [];
          actParams = {
            ...baseScope,
            op: "batch",
            actions,
            ...(typeof args.stopOnError === "boolean" ? { stopOnError: args.stopOnError } : {}),
            ...(typeof args.snapshotAfter === "boolean" ? { snapshotAfter: args.snapshotAfter } : {}),
            ...(typeof args.maxChars === "number" ? { maxChars: args.maxChars } : {}),
          };
        } else if (name === "browser_visual_tags") {
          actParams = {
            ...baseScope,
            op: "visual_tags",
            outline: args.outline !== false,
          };
        } else if (name === "browser_visual_diff") {
          actParams = {
            ...baseScope,
            op: "visual_diff",
            ...(typeof args.baselineDigest === "string" ? { baselineDigest: args.baselineDigest } : {}),
            ...(typeof args.x === "number" ? { x: args.x } : {}),
            ...(typeof args.y === "number" ? { y: args.y } : {}),
          };
        } else {
          writeFrame({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${name}` } });
          return;
        }

        const res = await runAbortableAct(actParams, capturedGeneration);
        writeFrame({ jsonrpc: "2.0", id, result: formatActToolResult(res) });
        return;
      }

      writeFrame({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === "ABORTED_BY_BROWSER_STOP") {
        writeFrame({
          jsonrpc: "2.0",
          id,
          result: { isError: true, content: [{ type: "text", text: "ABORTED_BY_BROWSER_STOP" }] },
        });
        return;
      }
      writeFrame({ jsonrpc: "2.0", id, error: { code: -32000, message: msg } });
    }
  };

  const rl = createStdioLineReader({ input, crlfDelay: Infinity });
  await new Promise<void>((resolveClosed) => {
    rl.on("line", (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let req: { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
      try {
        req = JSON.parse(trimmed) as typeof req;
      } catch {
        writeFrame({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      const id = req.id;
      const method = req.method;
      if (!method) return;

      if (id === undefined) {
        if (method === "notifications/cancelled") {
          stopGeneration += 1;
          currentWorkAbort?.abort(new Error("ABORTED_BY_BROWSER_STOP"));
        }
        return;
      }

      const callName =
        method === "tools/call" && req.params && typeof req.params.name === "string" ? req.params.name.trim() : "";
      const isControlLane = method === "ping" || callName === "browser_stop";
      if (isControlLane) {
        trackTask(handleControlRequest(id, method, req.params));
        return;
      }

      const capturedGen = stopGeneration;
      void enqueueWork(() => handleWorkRequest(id, method, req.params, capturedGen));
    });
    rl.once("close", () => resolveClosed());
  });

  if (inFlight.size > 0) {
    await Promise.allSettled([...inFlight]);
  }
}

const BROWSER_SUBCOMMAND_HELP: Record<string, string> = {
  run: "browser run [-e <code>] [--space <id>] [--timeout <ms>]   Run a script (stdin / heredoc / -e). Alias: nodejs. Inside scripts call help() for the API.",
  batch: "browser batch '<json-or-@file>' [--snapshot-after] [--continue-on-error]   Execute 1..16 actions in 1 RPC with auto-settle.",
  observe: "browser observe [--visual-tags] [--screenshot] [--max-chars <n>]   Compact snapshot or visual landmarks in 1 RPC.",
  mcp: "browser mcp [--space <id>] [--page <p>]   Persistent zero-dependency stdio JSON-RPC 2.0 MCP server with 2-lane abort.",
  visual_tags: "browser visual_tags [--save-as </abs/path.png>]   Detect Set-of-Mark contrast landmarks (0..1000 coords) + annotated PNG.",
  visual_diff: "browser visual_diff [--baseline-digest <sha256>] [--x <n> --y <n>]   Compare current frame against RGB555 baseline.",
  skill: "browser skill   Print the concise operating guide for AI agents.",
  doctor: "browser doctor [--json]   Detect Chromium / headless shell and plugin state.",
  status: "browser status|spaces [--json]   List spaces, tabs and network counts.",
  spaces: "browser spaces [list] | spaces delete <id> | spaces claim <id>   (claim only works while the space is under agent control; the user hands control back in the app)",
  open: "browser open <url> [--space <id>] [--new-space] [--snapshot-after] [--label <name>] [--create-key <key>] [--profile-mode persistent|ephemeral]",
  navigate: "browser navigate|goto <url> [--space <id>] [--page <p>] [--snapshot-after]",
  snapshot: "browser snapshot [--full-page] [--diff] [--subtree <@N>] [--max-chars <n>]",
  click: "browser click|dblclick|hover <target> | --x <n> --y <n> [--snapshot-after] [--label <text>]   target: @eN | @N | text=... | css | loc=... | xpath=...",
  fill: "browser fill|type <target> <value>",
  select: "browser select <target> <value>   (scripts: page.selectOption supports {label|value|index}, arrays and null)",
  press: "browser press <key> [target]   e.g. Enter, Escape, ControlOrMeta+a",
  focus: "browser focus <target>",
  scroll: "browser scroll [deltaY] [target]",
  drag: "browser drag <x> <y> <toX> <toY>",
  mouse: "browser mouse click|move <x> <y> [--label t] | down|up [x y] [--button left|right|middle] | wheel <dx> <dy> [--label t] | drag <x> <y> <toX> <toY>",
  keyboard: "browser keyboard press|down|up <key> | type <text> | paste <text> [--html <html>]",
  upload: "browser upload <target> </abs/a,/abs/b>",
  download: "browser download <target that starts the download> --save-as </abs/path/file> [--timeout <ms>]",
  dialog: "browser dialog accept|dismiss [promptText]",
  console: "browser console [--since <seq>] [--limit <n>]   Page console messages and uncaught errors.",
  events: "browser events [--kind console,pageerror,dialog,popup] [--since <seq>] [--limit <n>]",
  wait: "browser wait --kind url|selector|response|function|load|human|timeout <value> [--timeout <ms>]",
  verify: "browser verify [--url ..] [--title ..] [--selector ..] [--text ..]",
  net: "browser net list [--filter <url>] [--type XHR,Fetch] | net body <requestId> [--save-as <path>] [--max-bytes <n>] | net wait <pattern> [--status 200] | net clear",
  eval: "browser eval <js-expression>",
  fetch: "browser fetch <url> [--method POST] [--headers '{\"k\":\"v\"}'] [--body ...] [--save-as <path>] [--max-bytes <n>]",
  cdp: "browser cdp <Method> [jsonParams]",
  screenshot: "browser screenshot [/abs/path.png] [--full-page]   (writes to a temp PNG and prints its path if omitted)",
  tabs: "browser tabs list | open <url> | switch <page> | close <page> | adopt <page|targetId> [--as <label>] | release <page>",
  cookies: "browser cookies status   Cookie counts per domain for the page (never values).",
  handoff: "browser handoff [--reason <text>]   Give control to the user (login, 2FA, CAPTCHA).",
  takeover: "browser takeover   (user action)",
  resume: "browser resume   Only the user may resume a taken-over / handed-off space.",
  finish: "browser finish [--keep p1,p2]   End the task; default closes all agent pages.",
  popout: "browser popout [url]   Open in a headed window.",
};
BROWSER_SUBCOMMAND_HELP.nodejs = BROWSER_SUBCOMMAND_HELP.run!;
BROWSER_SUBCOMMAND_HELP.goto = BROWSER_SUBCOMMAND_HELP.navigate!;
for (const k of ["dblclick", "hover"]) BROWSER_SUBCOMMAND_HELP[k] = BROWSER_SUBCOMMAND_HELP.click!;
BROWSER_SUBCOMMAND_HELP.type = BROWSER_SUBCOMMAND_HELP.fill!;

const AI_BROWSER_QUICK_TIPS =
  "AI tips: snapshot before clicking (@eN refs) · handoff on login/2FA/CAPTCHA · net list|body for API capture · finish when done";

interface BrowserHelpGroup {
  id: string;
  label: string;
  tone: PillTone;
  verbs: readonly string[];
}

const BROWSER_HELP_GROUPS: readonly BrowserHelpGroup[] = [
  { id: "inspect", label: "诊断与状态", tone: "cyan", verbs: ["status", "doctor", "skill", "spaces"] },
  {
    id: "workflow",
    label: "核心操作流",
    tone: "emerald",
    verbs: ["open", "navigate", "observe", "snapshot", "batch", "click", "fill", "select", "press", "wait", "verify"],
  },
  {
    id: "input",
    label: "输入与页签",
    tone: "violet",
    verbs: ["tabs", "focus", "scroll", "drag", "mouse", "keyboard", "upload", "download", "dialog"],
  },
  {
    id: "inspect-dev",
    label: "抓包与脚本",
    tone: "pink",
    verbs: ["net", "console", "events", "eval", "fetch", "cdp", "run", "mcp", "visual_tags", "visual_diff", "screenshot", "cookies"],
  },
  { id: "control", label: "接管与清理", tone: "amber", verbs: ["handoff", "takeover", "resume", "popout", "finish"] },
];

function splitBrowserHelpEntry(entry: string, prefix: string): { cmd: string; summary: string } {
  const formatted = prefix === "herdr-pocket browser" ? entry : entry.replace(/^browser\b/, prefix);
  const idx = formatted.indexOf("   ");
  if (idx >= 0) {
    return { cmd: formatted.slice(0, idx).trim(), summary: formatted.slice(idx + 3).trim() };
  }
  const verb = (entry.split(/\s+/)[1] ?? "").split("|")[0] ?? "";
  const fallbackSummaries: Record<string, string> = {
    open: "打开网址并复用/创建浏览器空间",
    navigate: "在当前页签跳转到新 URL",
    snapshot: "获取页面无障碍树与 @eN 交互引用",
    fill: "清空并填写输入框 / 逐字输入",
    focus: "聚焦目标元素",
    scroll: "滚动页面或目标容器",
    drag: "按坐标拖拽",
    mouse: "底层鼠标点击、移动、滚轮与拖拽",
    keyboard: "底层键盘按键、输入与粘贴",
    upload: "向文件输入框上传本机文件",
    download: "触发并保存下载文件（--save-as）",
    dialog: "处理 alert/confirm/prompt 弹窗",
    events: "读取 console/pageerror/dialog/popup 事件",
    wait: "等待 URL、选择器、响应或加载完成",
    verify: "断言 URL、标题、选择器或文本状态",
    net: "抓包列表、读取响应体、等待接口或清空",
    eval: "在页面上下文执行 JS 表达式",
    fetch: "使用页面登录态发起同源/跨域请求",
    cdp: "直接调用原始 CDP 协议方法",
    screenshot: "保存可视区或整页截图",
    tabs: "列出、打开、切换、关闭或接管页签",
  };
  return { cmd: formatted, summary: fallbackSummaries[verb] ?? "" };
}

async function renderBrowserPluginHome(
  ctx: OutputContext,
  bctx: BrowserCliContext,
  opts: { isHelp: boolean; subcommand?: string },
): Promise<void> {
  const prefix = bctx.prefix;
  const sub = opts.subcommand?.trim();

  if (sub) {
    const one = BROWSER_SUBCOMMAND_HELP[sub];
    if (!one) {
      failCtx(ctx, "plugin browser help", "usage", `unknown browser subcommand: ${sub}`, EXIT_USAGE, [
        `${prefix} --help`,
        `${prefix} status`,
      ]);
    }
    const lead = prefix.replace(/\s+browser$/, "");
    const formatEntry = (entry: string) => (prefix === "herdr-pocket browser" ? entry : entry.replace(/^browser\b/, prefix));
    const usageLine = prefix === "herdr-pocket browser" ? `${lead} ${one}` : formatEntry(one);
    const commonFlags = "--space <id> --page <label> --json --ai --human --timeout <ms> --agent <key>";
    const next = [`${prefix} --help`, `${prefix} skill`];

    if (ctx.mode === "json") {
      printJsonEnvelope(
        "plugin browser help",
        {
          plugin: "ai-browser",
          prefix,
          subcommand: sub,
          usage: usageLine,
          commonFlags,
          tips: AI_BROWSER_QUICK_TIPS,
        },
        { next },
      );
      return;
    }

    if (ctx.mode === "human") {
      const st = createStyle(ctx);
      const lines = [
        st.section("AI 浏览器子命令", "emerald", `${prefix} ${sub}`),
        st.kvRow("用法", st.cyan(usageLine)),
        st.kvRow("常用参数", st.dim(commonFlags)),
        st.kvRow("AI 提示", AI_BROWSER_QUICK_TIPS),
      ];
      process.stdout.write(`${lines.join("\n")}\n`);
      return;
    }

    process.stdout.write(
      [
        `usage: ${usageLine}`,
        "",
        `Common flags: ${commonFlags}`,
        AI_BROWSER_QUICK_TIPS,
        `next: ${next.join(" | ")}`,
      ].join("\n") + "\n",
    );
    return;
  }

  const enabled = isAiBrowserEnabled();
  const status: RpcResult<"browser.status"> = enabled
    ? await getBrowserStatus().catch(() => ({
        enabled: true,
        backend: "none" as const,
        spaces: [],
        resident: false,
      }))
    : { enabled: false, backend: "none" as const, spaces: [], resident: false };
  const ready = status.enabled && status.backend !== "none";
  const next = status.enabled
    ? [`${prefix} status`, `${prefix} open <url>`, `${prefix} snapshot`, `${prefix} skill`]
    : ["hrp config set plugins.aiBrowser true", `${prefix} doctor`, `${prefix} skill`];
  const aiLoop = ["open <url>", "snapshot", "click|fill|select|press @eN", "verify", "finish"];

  const groupsPayload = BROWSER_HELP_GROUPS.map((g) => ({
    id: g.id,
    label: g.label,
    commands: g.verbs
      .filter((v) => Boolean(BROWSER_SUBCOMMAND_HELP[v]))
      .map((v) => {
        const parsed = splitBrowserHelpEntry(BROWSER_SUBCOMMAND_HELP[v]!, prefix);
        return { verb: v, usage: parsed.cmd, summary: parsed.summary };
      }),
  }));

  if (ctx.mode === "json") {
    printJsonEnvelope(
      opts.isHelp ? "plugin browser help" : "plugin browser",
      {
        plugin: {
          id: "ai-browser",
          cliName: "browser",
          prefix: "hrp plugin browser",
          aliases: ["hrp browser", "herdr-pocket browser"],
          configKey: "plugins.aiBrowser",
        },
        status: {
          enabled: status.enabled,
          ready,
          backend: status.backend,
          resident: Boolean(status.resident),
          spacesCount: status.spaces.length,
          ...(status.chromePath ? { chromePath: status.chromePath } : {}),
        },
        loop: aiLoop,
        tips: AI_BROWSER_QUICK_TIPS,
        groups: groupsPayload,
      },
      { next },
    );
    return;
  }

  if (ctx.mode === "ai") {
    const stateLabel = status.enabled ? (ready ? "ready" : "enabled") : "disabled";
    const groupRows = groupsPayload.map((g) => [
      g.id,
      g.commands.map((c) => c.verb).join(", "),
      g.label,
    ]);
    const syntaxLines = groupsPayload.flatMap((g) =>
      g.commands.map((c) => `  ${c.usage}${c.summary ? `  # ${c.summary}` : ""}`),
    );
    const lines = [
      `hrp plugin browser · ai-browser · ${stateLabel}`,
      `usage: ${prefix} <command> [args] [--space <id>] [--page <p>] [--json|--ai|--human]`,
      prefix === "herdr-pocket browser" ? "alias: hrp plugin browser <command> [args]" : "alias: hrp browser <command> [args]",
      `state: enabled=${status.enabled ? "yes" : "no"} backend=${status.backend} resident=${status.resident ? "yes" : "no"} spaces=${status.spaces.length}${status.chromePath ? ` chrome=${status.chromePath}` : ""}`,
      `loop: ${aiLoop.join(" -> ")}`,
      `tips: ${AI_BROWSER_QUICK_TIPS}`,
      "",
      formatMarkdownTable(["group", "verbs", "purpose"], groupRows),
      "",
      "commands:",
      ...syntaxLines,
      "",
      `next: ${next.join(" | ")}`,
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }

  const st = createStyle(ctx);
  const statusBadge = status.enabled
    ? ready
      ? `${st.dot("ok")} ${st.green("已启用 · 就绪")} ${st.dim(`(${status.backend} · ${status.resident ? "常驻 hostd" : "独立进程"} · ${status.spaces.length} 空间)`)}`
      : `${st.dot("warn")} ${st.amber("已启用 · 待检测内核")} ${st.dim(`(运行 ${prefix} doctor)`)}`
    : `${st.dot("off")} ${st.dim("未启用（零依赖模式）")}  ${st.cyan("hrp config set plugins.aiBrowser true")}`;

  const lines = [
    st.section("AI 浏览器插件", "emerald", `${prefix} · 别名 hrp browser`),
    st.kvRow("状态", statusBadge),
    ...(status.chromePath ? [st.kvRow("内核", st.dim(status.chromePath))] : []),
    st.kvRow("操作流", `${st.cyan("open <url>")} → ${st.cyan("snapshot")} → ${st.cyan("click/fill @eN")} → ${st.cyan("verify")} → ${st.cyan("finish")}`),
    st.kvRow("安全", st.dim("登录 / 2FA / 验证码使用 handoff 交给用户；接口排查用 net list|body")),
  ];

  for (const g of BROWSER_HELP_GROUPS) {
    lines.push("", st.section(g.label, g.tone, `${g.verbs.length}`));
    for (const verb of g.verbs) {
      const raw = BROWSER_SUBCOMMAND_HELP[verb];
      if (!raw) continue;
      const { cmd, summary } = splitBrowserHelpEntry(raw, prefix);
      const compactCmd = cmd.length > 42 ? `${prefix} ${verb} ...` : cmd;
      lines.push(st.cmdRow(compactCmd, summary || cmd, undefined, 44));
    }
  }

  lines.push(
    "",
    `${st.dim("模式")}  ${st.cyan("--json")} 机器可读 · ${st.cyan("--ai")} 给 Agent · ${st.cyan("--human")} 彩色   ${st.dim(`单命令帮助: ${prefix} <cmd> --help`)}`,
    `${st.dim("下一步")}  ${next.map((c) => st.cyan(c)).join(st.dim("  ·  "))}`,
  );
  process.stdout.write(`${lines.join("\n")}\n`);
}

/** `hrp plugin browser --help` / `herdr-pocket browser --help` / `browser <sub> --help`. */
export function browserSubcommandHelp(sub?: string, prefix = "herdr-pocket browser"): string {
  const lead = prefix.replace(/\s+browser$/, "");
  const formatEntry = (entry: string) => (prefix === "herdr-pocket browser" ? entry : entry.replace(/^browser\b/, prefix));
  const one = sub ? BROWSER_SUBCOMMAND_HELP[sub] : undefined;
  if (one) {
    const usageLine = prefix === "herdr-pocket browser" ? `usage: ${lead} ${one}` : `usage: ${formatEntry(one)}`;
    return `${usageLine}\n\nCommon flags: --space <id> --page <label> --json --ai --human --timeout <ms> --agent <key>\n${AI_BROWSER_QUICK_TIPS}`;
  }
  return [
    `usage: ${prefix} <command> [args] [--space <id>] [--page <p>] [--json|--ai|--human]`,
    prefix === "herdr-pocket browser" ? "alias: hrp plugin browser <command> [args]" : "alias: hrp browser <command> [args]",
    "",
    ...Object.entries(BROWSER_SUBCOMMAND_HELP)
      .filter(([k]) => !["nodejs", "goto", "dblclick", "hover", "type"].includes(k))
      .map(([, v]) => `  ${formatEntry(v)}`),
    "",
    AI_BROWSER_QUICK_TIPS,
    `${prefix} <command> --help   details for one command`,
    `${prefix} skill              concise guide with recipes`,
  ].join("\n");
}

async function openPortalCli(argv: string[]): Promise<void> {
  const hook = readHookConfig();
  if (!hook) fail("hostd portal hook is not running.");
  const res = await fetch(`http://127.0.0.1:${hook.port}/open`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-portal-secret": hook.secret },
    body: JSON.stringify({
      tool: "herdr-pocket-open",
      argv,
      cwd: process.cwd(),
      terminalId: process.env.ATMAMIS_TERMINAL || process.env.HERDR_POCKET_TERMINAL || undefined,
      ppid: process.ppid,
    }),
    signal: AbortSignal.timeout(5000),
  });
  const j = (await res.json()) as { handled?: boolean; id?: string };
  if (!j.handled) fail("unable to open portal target.");
  console.log(j.id ?? "ok");
}

/** Runs Linux X11/Wayland (or macOS/Win32) remote desktop dependency checks for `hrp portal doctor`. */
export async function runPortalDoctor(deps?: OsCaptureDeps): Promise<PortalDependencyReport> {
  const resolved = await withLinuxUserDisplay(deps);
  return diagnosePortalDependencies(resolved);
}

/** Formats a `PortalDependencyReport` into concise human- or AI-readable lines. */
export function formatPortalDoctorReport(report: PortalDependencyReport): string {
  const lines: string[] = [
    `hrp portal doctor · ${report.platform} · ${report.sessionType}${report.desktopEnv ? ` (${report.desktopEnv})` : ""} · ${report.ok ? "ready" : "missing dependencies"}`,
  ];
  if (report.display) lines.push(`DISPLAY=${report.display}`);
  if (report.waylandDisplay) lines.push(`WAYLAND_DISPLAY=${report.waylandDisplay}`);
  lines.push(
    `capabilities: capture=${report.capabilities.canCaptureScreen ? "yes" : "no"} input=${report.capabilities.canInjectInput ? "yes" : "no"} listWindows=${report.capabilities.canListWindows ? "yes" : "no"}`,
  );
  if (report.tools.length > 0) {
    lines.push(
      formatMarkdownTable(
        ["tool", "status", "role", "sessions", "note"],
        report.tools.map((tool) => [
          tool.name,
          tool.installed ? "installed" : "missing",
          tool.role,
          tool.sessions.join("/"),
          tool.note,
        ]),
      ),
    );
  }
  if (report.recommendations.length > 0) {
    lines.push("recommendations:");
    for (const rec of report.recommendations) lines.push(`- ${rec}`);
  } else {
    lines.push("recommendations: none (all required remote desktop tools are ready)");
  }
  return lines.join("\n");
}

async function portalCli(argv: string[], leadingFlags: OutputModeFlags): Promise<void> {
  const { flags, rest } = extractOutputFlags(argv, leadingFlags);
  const sub = rest[0];
  if (!sub || sub === "doctor") {
    return portalDoctorCommand(sub ? rest.slice(1) : rest, flags, "portal.doctor");
  }
  if (sub === "help" || sub === "-h" || sub === "--help") {
    writeBrandedLines(["usage: hrp portal doctor [--json|--ai|--human]"], activeBrand().bin);
    return;
  }
  const ctx = resolveOutputContext(flags);
  failCtx(ctx, "portal", "bad_request", `未知 portal 子命令：${sub}（支持：doctor）`, EXIT_USAGE, ["hrp portal doctor"]);
}

async function portalDoctorCommand(argv: string[], leadingFlags: OutputModeFlags, commandName: string): Promise<void> {
  const { flags } = extractOutputFlags(argv, leadingFlags);
  const ctx = resolveOutputContext(flags);
  const report = await runPortalDoctor();
  const next = report.ok
    ? ["hrp status"]
    : [report.capabilities.inputInstallCommand ?? "hrp portal doctor --json", "hrp status"];
  if (ctx.mode === "json") {
    printJsonEnvelope(commandName, report, { next });
    return;
  }
  if (ctx.mode === "human") {
    const st = createStyle(ctx);
    const lines = [
      st.section("远控抓屏与输入环境诊断", report.ok ? "emerald" : "amber", `${report.platform} · ${report.sessionType}`),
      st.kvRow("抓屏能力", report.capabilities.canCaptureScreen ? `${st.dot("ok")} 可用` : `${st.dot("warn")} 不可用`),
      st.kvRow("输入注入", report.capabilities.canInjectInput ? `${st.dot("ok")} 可用` : `${st.dot("warn")} 仅查看（缺少输入组件）`),
      st.kvRow("窗口枚举", report.capabilities.canListWindows ? `${st.dot("ok")} 可用` : `${st.dot("warn")} 不可用`),
      ...(report.display ? [st.kvRow("DISPLAY", report.display)] : []),
      ...(report.waylandDisplay ? [st.kvRow("WAYLAND_DISPLAY", report.waylandDisplay)] : []),
    ];
    if (report.tools.length > 0) {
      lines.push("", st.section("Linux 远控工具检查", "cyan", `${report.tools.length}`));
      for (const tool of report.tools) {
        const badge = tool.installed ? `${st.dot("ok")} ${st.green("installed")}` : `${st.dot("warn")} ${st.amber("missing")}`;
        lines.push(st.kvRow(tool.name, `${badge}  ${st.dim(`[${tool.role}] ${tool.note}`)}`));
      }
    }
    if (report.recommendations.length > 0) {
      lines.push("", st.section("修复建议", "amber", `${report.recommendations.length}`));
      for (const rec of report.recommendations) lines.push(`  - ${rec}`);
    }
    lines.push("", `${st.dim("下一步")}  ${next.map((c) => st.cyan(c)).join(st.dim("  ·  "))}`);
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }
  process.stdout.write(`${formatPortalDoctorReport(report)}\nnext: ${next.join(" | ")}\n`);
}

function fail(msg: string, exitCode = EXIT_FAIL): never {
  console.error(msg);
  process.exit(exitCode);
}

function failCtx(ctx: OutputContext, command: string, code: string, message: string, exitCode = EXIT_FAIL, next?: string[], extraData?: Record<string, unknown>): never {
  const bin = activeBrand().bin;
  if (ctx.mode === "json") {
    printJsonEnvelope(command, extraData ?? null, { ok: false, error: { code, message: formatCliCommand(message, bin) }, next: formatCliList(next, bin) });
    process.exit(exitCode);
  }
  console.error(formatBrandedFailText(message, next, bin));
  process.exit(exitCode);
}

/** Like `failCtx`, but carries the structured `hint` / `example` / `didYouMean` an AI caller needs. */
function failGuide(ctx: OutputContext, command: string, guide: CliGuide, exitCode = EXIT_USAGE, extraData?: Record<string, unknown>): never {
  const g = formatCliGuide(guide, activeBrand().bin);
  if (ctx.mode === "json") {
    printJsonEnvelope(command, extraData ?? null, { ok: false, error: { code: g.code, message: g.message, ...(g.hint ? { hint: g.hint } : {}), ...(g.example ? { example: g.example } : {}), ...(g.didYouMean?.length ? { didYouMean: g.didYouMean } : {}) }, next: g.next });
    process.exit(exitCode);
  }
  console.error(formatBrandedGuideLines(g, "hrp").join("\n"));
  process.exit(exitCode);
}

function isDirectEntry(): boolean {
  const arg1 = process.argv[1];
  if (!arg1) return false;
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  try {
    return norm(realpathSync(arg1)) === norm(realpathSync(fileURLToPath(import.meta.url)));
  } catch {
    return norm(resolve(arg1)) === norm(resolve(fileURLToPath(import.meta.url)));
  }
}

if (isDirectEntry()) {
  // `hrp ... | head` must end quietly, not with an unhandled EPIPE stack trace.
  process.stdout.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code === "EPIPE") process.exit(process.exitCode ?? 0);
    throw e;
  });
  main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
}
