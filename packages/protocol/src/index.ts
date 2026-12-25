import type { PeerDelivery } from "./peerTimeline.ts";
export * from "./peerTimeline.ts";
import type { DirectEndpoint, DirectTransportRouteKind, DirectUdpPunchOffer, DirectUdpPunchParams, DirectUdpPunchResult } from "./directP2p.ts";
import type { FileEncoding } from "./fileEncoding.ts";
export * from "./fileEncoding.ts";
import type { AcpProbeStatus, AcpPromptImageBlock } from "./acpCatalog.ts";
export * from "./acpCatalog.ts";
import type {
  ActionChainDiscoverResult,
  ActionChainProbeParams,
  ActionChainProbeResult,
  ActionChainRunParams,
  ActionChainRunResult,
  DecisionBackendConfig,
} from "./actionChain.ts";
export * from "./actionChain.ts";
export * from "./actionChainPlugin.ts";
import type { SyncedUiStateV1 } from "./uiState.ts";
export * from "./uiState.ts";
import type {
  AccountsCaptureParams,
  AccountsCaptureResult,
  AccountsListParams,
  AccountsListResult,
  AccountsRemoveParams,
  AccountsRemoveResult,
  AccountsSwitchParams,
  AccountSwitchResult,
  QuotaFocusTier,
} from "./accountRegistry.ts";
export * from "./accountRegistry.ts";
import type {
  AssistantCollapsibleDetail,
  AssistantInlineAction,
  AssistantInlineAnchor,
  AssistantOrigin,
  AssistantReachoutChannel,
  AssistantTriageTier,
  NoticePresentation,
  ViewerActivityFrame,
} from "./assistantTriage.ts";
export * from "./assistantTriage.ts";
/**
 * herdr-pocket wire protocol, v1.
 *
 * Three parties:
 *   - relay  : the server every device registers with (e.g. a small VPS)
 *   - host   : a computer running herdr (GUI `hc` core and/or TUI `herdr`), via `hostd`
 *   - viewer : a phone (or any client) that watches and drives agents
 *
 * A host is also allowed to call other hosts, so computers can drive each other's
 * agents through the relay ("joint debugging").
 *
 * Versioning follows Uniflo's rule: v1 only gains optional fields and new
 * `type` / `kind` values. Clients must ignore what they don't recognise.
 */

import type { TerminalChoiceOption } from "./askQuestion.ts";
import { getWasmChaChaKernel } from "./chachaWasm.ts";
import { canonicalUnifloHarnessId } from "./harnessRegistry.ts";
import { isPathLikeSlashToken, type SlashCommandEffect, type SlashCommandItem } from "./slash.ts";
import type {
  TeaEncryptedMessageEnvelope,
  TeaRelayEvent,
  TeaRoomSummary,
  TeaRoomUpdateReason,
} from "./teaProtocol.ts";

export const PROTOCOL_VERSION = 1;

// ---------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------

export type DeviceKind = "host" | "viewer";

export interface Device {
  /** Opaque, short-lived invitation correlation, never accepted as a pairing credential. */
  invitationId?: string;
  id: string;
  name: string;
  kind: DeviceKind;
  platform?: string; // darwin | linux | ios | android | h5-ios | h5-macos | ...
  online: boolean;
  createdAt: number; // epoch ms
  lastSeenAt: number; // epoch ms
  /** Agent sources a host can bridge, e.g. ["hc", "herdr", "uniflo"]. */
  sources?: AgentSource[];
  version?: string;
  /** Native app build identifier (e.g. iOS CFBundleVersion / Android versionCode), distinguishing builds with the same version. */
  appBuild?: string;
  /** Live version inventory only. Query host.info for update policy and handoff receipts. */
  tools?: Omit<HostTools, "guard">;
  /** True when the browser/viewer has registered a hardware Passkey or persistent key anchor. */
  passkeyLinked?: boolean;
}

// ---------------------------------------------------------------------------
// Agents (unified view over herdr-core terminals and herdr TUI agents)
// ---------------------------------------------------------------------------

/** Where the agent lives on its host. */
export type AgentSource = "hc" | "herdr" | "uniflo";

/**
 * Unified status. Superset of herdr (`idle|working|blocked|done|unknown`) and
 * herdr-core status; Uniflo `work` maps to `working`.
 */
export type AgentStatus = "working" | "blocked" | "done" | "idle" | "unknown";

export interface AgentListeningPort {
  port: number;
  pid: number;
  processName: string;
  host: string;
  protocol: "http" | "tcp";
  title?: string;
  url?: string;
  /** Optional attribution hint; omitted for direct process-tree/env/tty matches and `"cwd"` for detached project-CWD fallbacks. */
  source?: "cwd";
}

export type TutorialStatus = 0 | 1 | 2;

/** Host-detected active interactive prompt (Ask menu, approval dialog, or auth gate) across all harnesses. */
export interface AgentInteraction {
  kind: "question" | "permission" | "auth";
  prompt?: string;
  choices?: TerminalChoiceOption[];
  multiSelect?: boolean;
  source: "structured_tool" | "terminal";
}

export interface PeerAgentRef { agent: string; programPid?: number; sessionKey?: string; sessionClearedAt?: number }
export interface AgentProcessInfo {
  pid: number; ppid: number; name: string; command: string;
  elapsedSec?: number; cpuPct?: number; rssKb?: number; state?: string; ports?: number[];
}
export interface AgentProcessStdioTarget {
  fd: "stdout" | "stderr";
  target: string;
}
export interface AgentProcessDetail {
  pid: number;
  ppid: number;
  name: string;
  /** Redacted full command line (bounded length). */
  command: string;
  cwd?: string;
  state?: string;
  elapsedSec?: number;
  startedAt?: string;
  cpuPct?: number;
  rssKb?: number;
  alive: boolean;
  ports?: number[];
  children?: AgentProcessInfo[];
  /** Redacted stdout/stderr tail or matched command execution output. */
  output?: string;
  /** Human-readable label of where `output` was read from (e.g. log file, command result, terminal tail). */
  outputSource?: string;
  /** Whether `output` was truncated to fit the wire byte budget. */
  outputTruncated?: boolean;
  stdioTargets?: AgentProcessStdioTarget[];
  capturedAt: number;
}
export interface AgentTodoItem {
  id: string; content: string; status: "pending" | "in_progress" | "completed" | "cancelled";
  priority?: string; activeForm?: string;
}
export interface AgentTodoList {
  items: AgentTodoItem[]; source: string; harness: string; updatedAt: number;
  summary: { total: number; completed: number; inProgress: number; pending: number };
}
export interface AgentRuntimeInfo { processes: AgentProcessInfo[]; todoList?: AgentTodoList }
export interface Agent {
  /** Changes when the runtime projection changes. Under snapshot pressure fetch agent.runtime. */
  runtimeRevision?: number;
  runtime?: AgentRuntimeInfo;
  /** Globally unique: `<deviceId>/<source>:<localId>`. */
  key: string;
  deviceId: string;
  source: AgentSource;
  /** Address on the host: hc `t42`, herdr terminal id, ... */
  localId: string;
  /** Harness / program, e.g. claude-code, omp, codex, sh. */
  harness: string;
  /**
   * Human title: the name given in herdr when there is one, else the Uniflo
   * session title, else the terminal title.
   */
  title?: string;
  /** Name given to the terminal in herdr (e.g. `hc run --name`); also used as `title`. */
  name?: string;
  /** "space / tab" location in the herdr GUI, with the names the desktop app shows. */
  where?: string;
  cwd?: string;
  status: AgentStatus;
  statusKind?: "permission" | "question" | "auth";
  statusSince?: number;
  /**
   * What the program says about a `blocked` state, when it says something,
   * e.g. its error message. Older hosts never send it.
   */
  statusNote?: string;
  /** Active non-input terminal subscreen hint detected by hostd. */
  subscreen?: "viewer" | "pager" | null;
  /** Host-normalized active interaction (Ask question menu, approval, or auth prompt) across all harnesses. */
  interaction?: AgentInteraction;
  /**
   * The program stopped on an error (a model or connection failure) rather than
   * on a question. `status` is `blocked` then, so older apps still flag it.
   */
  errored?: boolean;
  turn?: number;
  /** True for plain shells; the app hides them by default. */
  isShell: boolean;
  /** A saved conversation on this terminal, readable before its program starts. */
  dormant?: boolean;
  dormantReason?: "reboot" | "exited" | "sleeping";
  /**
   * True when hostd quietly auto-restored a previously non-working session in the background.
   * Clients and the assistant suppress "needs attention" / "completed" popups until the user interacts with it.
   */
  restoredQuiet?: boolean;
  /**
   * True when an agent tab fell back to a bare shell (e.g. crashed/killed while Herdr metadata
   * still keeps `harness` and `isShell: false` for tab placement). `agentProgram()` reports `"shell"`.
   */
  exitedToShell?: boolean;
  /** Matching Uniflo session key, when found (enables the chat view). */
  sessionKey?: string;
  /** Epoch ms when the agent's active session was last cleared/reset via slash command (e.g. `/clear`, `/new`). */
  sessionClearedAt?: number;
  /**
   * Process id of the agent program in the terminal's foreground, when the host knows it (agents
   * that report their state; not plain shells). A new id means the terminal runs another program:
   * apps then show that program's conversation, never the previous one's (`isOtherProgram`).
   */
  programPid?: number;
  model?: string;
  /** Current thinking/reasoning effort inferred from the matched session, when known. */
  thinkingLevel?: string;
  /** First human prompt of the matched session. */
  preview?: string;
  costUsd?: number;
  contextTokens?: number;
  contextLimit?: number;
  /** Prompt cache hit ratio (`0`–`100`, 1 decimal place) computed from observed session usage. */
  cacheHitPct?: number;
  /** Subagent sessions spawned by the matched session (Uniflo `parent`). */
  subagents?: number;
  subagentsWorking?: number;
  /**
   * Messages typed into it while it was busy that its program has not taken
   * yet (Claude Code and the like hold them in the input box until the turn
   * ends). Absent or 0 when nothing is waiting.
   */
  queued?: number;
  /** Individual message texts waiting in the terminal program's input queue (FIFO). */
  queuedItems?: string[];
  /** The oldest waiting message, clipped. */
  queuedText?: string;
  /** When the oldest waiting message was typed in (epoch ms). */
  queuedSince?: number;
  /** Listening TCP ports started inside this agent's terminal process tree (local service discovery). */
  listeningPorts?: AgentListeningPort[];
  updatedAt: number;
}

/**
 * What runs in an agent's terminal, as far as the chat view cares: `shell` at a shell prompt,
 * `pid:<n>` for an agent program the host identified, null when unknown (older hosts, a command
 * run from the shell). Compare two with `isOtherProgram`.
 */
export function agentProgram(a: Pick<Agent, "isShell" | "programPid" | "exitedToShell">): string | null {
  if (a.isShell || a.exitedToShell) return "shell";
  return typeof a.programPid === "number" && a.programPid > 0 ? `pid:${a.programPid}` : null;
}

/**
 * True when the terminal now runs another program than before (agy quit and codex started, or
 * the agent quit to the shell). The chat must then follow the terminal: the new program's
 * conversation, or none yet, but not the old one. Unknown on either side is not a change, so a
 * moment without information keeps what is shown.
 */
export function isOtherProgram(prev: string | null | undefined, next: string | null | undefined): boolean {
  return Boolean(prev && next && prev !== next);
}

/** A space in the desktop herdr app on one computer. */
export interface SpaceInfo {
  id: string;
  name: string;
  /** Folder its terminals started in. */
  folder?: string;
  tabs: number;
  terminals: number;
  /** Desktop Herdr App accent color token (e.g. `ansi1`..`ansi6` or hex), from `shared.json`. */
  color?: string;
  /** Whether this space is the active space in desktop Herdr App. */
  active?: boolean;
  /** Whether this space backs a git worktree in Herdr App. */
  isWorktree?: boolean;
}

/** A program the phone may start on a computer (picked by id, never a command line). */
export interface LaunchOption {
  id: string;
  label: string;
  /**
   * Whether a first message can be given at start (on its command line). Hosts
   * with `typesTask` (spaces.list) also take a task for the others, except the
   * shell: they type it in once the program is up.
   */
  takesTask: boolean;
  /** Whether this launcher accepts a model flag at process start (`--model` / `-m`). */
  supportsLaunchModel?: boolean;
  /** Whether this launcher accepts a reasoning/thinking effort flag at process start. */
  supportsLaunchEffort?: boolean;
  /** Non-blocking cached model summary for immediate launcher discovery. */
  models?: Array<{ id: string; label?: string; thinkingLevels?: string[] }>;
}

/**
 * What became of the first task given to agent.create: `started` went in with
 * the program, `typed` was typed in once it was up, `failed` did not reach it
 * (`taskNote` says why; the agent is open and idle).
 */
export type FirstTask = "started" | "typed" | "failed";

/** The desktop herdr app's layout on one computer: spaces -> tabs -> terminals. */
export interface LayoutSpace {
  id: string;
  name: string;
  folder?: string;
  /** The space the desktop window shows now. */
  active: boolean;
  tabs: LayoutTab[];
}

export interface LayoutTab {
  id: string;
  name: string;
  active: boolean;
  /** Put away: out of the lists, still running. */
  settled: boolean;
  terminals: LayoutTerminal[];
}

export interface LayoutTerminal {
  /** hc address, e.g. t42. */
  terminal: string;
  pane?: string;
  /** Key of the published agent, when this terminal is one. */
  agent?: string;
  title?: string;
  harness?: string;
  status?: AgentStatus;
}

/** Node size in herdr-core's shared `herdr-app` layout document. */
export type HerdrDocSize = { weight: number } | { px: number };

/** Layout tree node inside herdr-core's `"herdr-app"` document (`mirror.rs` / `layout.rs`). */
export interface HerdrDocNode {
  id: string;
  type: "row" | "column" | "block" | "stack";
  size?: HerdrDocSize;
  content?:
    | { terminal: string; [key: string]: unknown }
    | { mod: string; props?: unknown; [key: string]: unknown }
    | Record<string, unknown>;
  children?: HerdrDocNode[];
  active?: string;
  hidden?: boolean;
  [key: string]: unknown;
}

/** Shared tab entry inside `HerdrDocSpace`. */
export interface HerdrDocTab {
  id: string;
  name: string;
  root: HerdrDocNode;
  [key: string]: unknown;
}

/** Shared space entry inside `HerdrDoc`. */
export interface HerdrDocSpace {
  id: string;
  name: string;
  folder: string;
  tabs: HerdrDocTab[];
  [key: string]: unknown;
}

/** Shared desktop workspace document stored under `"herdr-app"` in herdr-core. */
export interface HerdrDoc {
  spaces: HerdrDocSpace[];
  [key: string]: unknown;
}

/**
 * Desktop herdr commands a computer accepts over rpc (`herdr.command`), with the
 * arguments each takes. `confirm`: it ends or starts programs, so the assistant
 * asks first; the others only change the layout and can be undone.
 * Ids come from `herdr.layout`. Nothing here takes a command line.
 */
export const HERDR_COMMANDS = {
  "space.rename": { confirm: false, args: ["id", "name"], about: "给空间改名；name 为空字符串时恢复成按文件夹自动命名" },
  "space.move": { confirm: false, args: ["id", "index"], about: "把空间移到第 index 位，1 是最前" },
  "space.select": { confirm: false, args: ["id"], about: "让桌面窗口显示这个空间" },
  "space.close": { confirm: true, args: ["id"], about: "关闭空间，并结束它里面的所有终端" },
  "tab.rename": { confirm: false, args: ["id", "name"], about: "给标签改名；name 为空字符串时恢复成序号" },
  "tab.move": { confirm: false, args: ["id", "index"], about: "把标签移到所在空间的第 index 位，1 是最前" },
  "tab.select": { confirm: false, args: ["id"], about: "让桌面窗口显示这个标签" },
  "tab.settle": { confirm: false, args: ["id"], about: "把标签收起来：不在列表里显示，但继续运行；里面的 agent 需要人时会自己回来" },
  "tab.unsettle": { confirm: false, args: ["id"], about: "把收起的标签放回列表" },
  "tab.close": { confirm: true, args: ["id"], about: "关闭标签，并结束它里面的终端" },
  "pane.split": { confirm: true, args: ["pane", "direction", "launcher"], about: "把一个窗格向 right 或 down 分开，新窗格里开一个程序（launcher 是 list_launchers 里的 id，不填是普通终端）" },
  "pane.close": { confirm: true, args: ["pane"], about: "关闭窗格，并结束它的终端" },
  "pane.zoom": { confirm: false, args: ["pane"], about: "只显示这个窗格，或恢复显示全部" },
  "pane.focus": { confirm: false, args: ["pane", "terminal"], about: "把焦点放到某个窗格，或显示某个终端的窗格" },
  "terminal.pin": { confirm: false, args: ["terminal", "pinned"], about: "把 agent 置顶（pinned=true）或取消置顶（false）" },
  "terminal.keep": { confirm: false, args: ["terminal", "place"], about: "给没有窗格的后台终端（比如子 agent）一个窗格：place 是 tab、right 或 down" },
  "terminal.park": { confirm: false, args: ["terminal"], about: "收走终端的窗格，它在后台继续运行" },
  "agent.focus": { confirm: false, args: ["terminal"], about: "在桌面窗口显示这个 agent" },
} as const satisfies Record<string, { confirm: boolean; args: readonly string[]; about: string }>;

export type HerdrCommand = keyof typeof HERDR_COMMANDS;

/** A recorded agent session on one computer (Uniflo): any program, running or long finished. */
export interface SessionInfo {
  /** e.g. claude:<id>. */
  key: string;
  harness: string;
  title?: string;
  cwd?: string;
  model?: string;
  /** First prompt it was given. */
  preview?: string;
  status: "working" | "idle";
  startedAt?: number;
  updatedAt: number;
  costUsd?: number;
  steps?: number;
  /** Parent session key, for a subagent. */
  parent?: string;
  /** Key of the live agent this session is open in, if any. */
  agent?: string;
}

/** Full-text search result: one session and where the words were found in it. */
export interface SessionHit {
  session: string;
  harness: string;
  title?: string;
  cwd?: string;
  updatedAt: number;
  hits: Array<{ event: string; kind: string; ts?: number; snippet: string }>;
}

/** Tokens and cost of one group (a program, model, folder or day). */
export type HostUsageWindow = "24h" | "7d" | "30d";

/** Host-wide API-equivalent token & spend breakdown powered by local Uniflo (non-blocking SWR). */
export interface HostUsageResult {
  /** Requested window (`"24h" | "7d" | "30d"`). */
  window: HostUsageWindow;
  /** Epoch ms window start reported by Uniflo (when available). */
  since?: number;
  /** Epoch ms when this snapshot was collected on the host. */
  fetchedAt: number;
  /** True when local Uniflo daemon answered `/v1/usage`; false when offline/unavailable. */
  available: boolean;
  /** Originating host device id (filled by hostd for multi-host aggregation). */
  hostId?: string;
  /** Originating host friendly name (filled by hostd for multi-host aggregation). */
  hostName?: string;
  /** Aggregated total across the requested window. */
  total: UsageRow;
  /** Breakdown by AI harness (`claude`, `codex`, `antigravity`, `omp`, `dsh`, ...). */
  byHarness: UsageRow[];
  /** Breakdown by project directory (basename / repo). */
  byProject: UsageRow[];
  /** Breakdown by model id. */
  byModel: UsageRow[];
  /** Daily time-series buckets (`YYYY-MM-DD`) for calendar heat-grid & sparklines. */
  byDay: UsageRow[];
}

export interface UsageRow {
  key: string;
  label: string;
  sessions: number;
  steps: number;
  prompts: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
}

/** A subagent conversation spawned by an agent's session. */
export const SUBAGENT_STATUS = {
  working: "工作中", idle: "空闲", waiting: "等待中", approval: "待审批", review: "待审核", failed: "失败", done: "已完成",
} as const;
export type WorkerStatus = keyof typeof SUBAGENT_STATUS;

export function subagentState(raw: string): WorkerStatus {
  if (raw === "work") return "working";
  if (raw === "completed") return "done";
  if (raw === "blocked") return "waiting";
  return Object.hasOwn(SUBAGENT_STATUS, raw) ? raw as WorkerStatus : "idle";
}

export function prioritizeWorkers<T extends {status: WorkerStatus}>(rows: readonly T[]): T[] {
  const priority = {approval:0, review:0, failed:0, waiting:0, working:1, done:2, idle:2};
  return [...rows].sort((a,b) => priority[a.status] - priority[b.status]);
}

export interface SubSession {
  key: string;
  /** Session key of the direct parent (an agent's session or another subagent). */
  parent: string;
  /** tool_call id in the parent that spawned it, links the tool card to this child. */
  parentCall?: string;
  harness: string;
  title?: string;
  /** First prompt it was given: what it was asked to do. */
  preview?: string;
  model?: string;
  status: WorkerStatus;
  statusSince?: number;
  startedAt?: number;
  updatedAt: number;
  costUsd?: number;
  /** Execution steps recorded for this subagent session. */
  steps?: number;
  /** Optional role/category extracted from parent tool call or harness metadata. */
  role?: string;
  /** Its own subagents. */
  children: number;
}

export function agentKey(deviceId: string, source: AgentSource, localId: string): string {
  return `${deviceId}/${source}:${localId}`;
}

export function parseAgentKey(key: string): { deviceId: string; source: AgentSource; localId: string } | null {
  const slash = key.indexOf("/");
  if (slash <= 0) return null;
  const rest = key.slice(slash + 1);
  const colon = rest.indexOf(":");
  if (colon <= 0) return null;
  const source = rest.slice(0, colon) as AgentSource;
  if (source !== "hc" && source !== "herdr" && source !== "uniflo") return null;
  return { deviceId: key.slice(0, slash), source, localId: rest.slice(colon + 1) };
}

// ---------------------------------------------------------------------------
// Conversation events (Uniflo schema v1 body, trimmed for the wire)
// ---------------------------------------------------------------------------

export type EventBody =
  /** `injected`: harness-added blocks stripped from the text, shown folded. */
  | { kind: "user_message"; text: string; synthetic?: boolean; injected?: string }
  | { kind: "assistant_message"; text: string; model?: string }
  | { kind: "reasoning"; text: string }
  | { kind: "tool_call"; call_id: string; name: string; input: unknown }
  | { kind: "tool_result"; call_id: string; name?: string; output: string; is_error: boolean }
  | { kind: "turn_start" }
  | { kind: "turn_end"; reason?: string }
  | { kind: "usage"; input?: number; output?: number; cost_usd?: number; model?: string }
  /** Injected by the harness, not said by anyone. `summary` is the folded one-liner. */
  | { kind: "system"; subtype?: string; text: string; summary?: string; peer?: PeerDelivery };

export type ConvEvent = EventBody & {
  id: string;
  session: string;
  ts: number;
  pos?: string;
  partial?: boolean;
  truncated?: boolean;
};

// ---------------------------------------------------------------------------
// Files sent to an agent (terminal.put)
// ---------------------------------------------------------------------------

/** A file or picture sent from a client, contents in base64. */
export interface PutFile {
  /** Original file name; the host keeps a safe form of it. */
  name: string;
  /** Media type (e.g. one of `PUT_LIMITS.mimes`, `application/pdf`, `video/mp4`, `text/markdown`). */
  mime: string;
  data: string;
}

/**
 * What one `terminal.put` may carry. The total stays well under the relay's
 * 8 MiB WebSocket frame once base64 has grown it by a third.
 */
export const PUT_LIMITS = {
  files: 6,
  /** Bytes of one file, decoded. */
  fileBytes: 5 * 1024 * 1024,
  /** Bytes of all files of one call, decoded. */
  totalBytes: 5 * 1024 * 1024,
  mimes: ["image/jpeg", "image/png", "image/webp", "image/gif"],
} as const;

/** Chunked / P2P streaming upload limits for large non-image media and archives. */
export const LARGE_PUT_LIMITS = {
  maxFileBytes: 1024 * 1024 * 1024,
  chunkBytes: 2 * 1024 * 1024,
} as const;

export const DIRECT_PUT_PREFIX = "/v1/direct-put";

/** The message an agent gets for a text with pictures: the text, then each picture's path on a line of its own. */
export function textWithFiles(text: string, paths: string[]): string {
  return [text.trim(), ...paths].filter(Boolean).join("\n");
}

/**
 * A trailing line that stands for an attached file/picture: a path `textWithFiles`
 * appended (image or any non-image file/folder), Claude Code's `[Image #n]` /
 * `[Image #n, WxH]` marks, or Uniflo's `[image]` blocks.
 */
const IMAGE_TAG = /\[Image #\d+(?:,\s*\d+\s*[x×]\s*\d+)?\]/gi;
const HAS_IMAGE_TAG = /\[Image #\d+(?:,\s*\d+\s*[x×]\s*\d+)?\]/i;
const IMAGE_BLOCK = /\[image\]/gi;
const TRAILING_IMAGE_BLOCKS = /(?:\s*\[image\])+$/i;
const PICTURE_TAG_ONLY_LINE = /^(?:(?:\[Image #\d+(?:,\s*\d+\s*[x×]\s*\d+)?\]\s*)+|(?:\[image\]\s*)+)$/i;
const IMAGE_PATH_EXT_RE = /\.(?:jpe?g|png|webp|gif|bmp|avif|svg)$/i;
/** Absolute Unix (`/dir/...`), home (`~/...`), or Windows (`C:\...`) file path line (rejecting slash commands, URLs, and shell pipelines). */
const ATTACHED_PATH_CORE = /^(?:\/[^\s/]+\/.+|~\/[^\s/].*|[A-Za-z]:\\.+)$/;
const ATTACHED_PATH_REJECT = /(?:^\/\/|^https?:\/\/|[|;&<>`]|\s--?[a-zA-Z])/;
const ATTACHED_PATH_UNQUOTED_PUNCT = /[，。！？；：、\u3000]/;
const KNOWN_FILE_EXT_IN_LINE_RE =
  /\.(?:png|jpe?g|gif|webp|bmp|avif|svg|pdf|txt|md|json|ya?ml|toml|xml|csv|html?|css|scss|jsx?|tsx?|mjs|cjs|py|rs|go|java|kt|swift|rb|php|sh|zsh|bash|zip|tar|gz|mp4|mov|mp3|wav|m4a|docx?|xlsx?|pptx?|log|sql)(?=[^a-zA-Z0-9._-]|$)/gi;
const ENDS_WITH_FILE_EXT_RE = /\.[a-zA-Z0-9]{1,10}$/;

function unwrapAttachedPath(line: string): { path: string; quoted: boolean } {
  let s = line.trim();
  if (s.startsWith("@")) s = s.slice(1).trim();
  const quoted =
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")));
  if (quoted) {
    s = s.slice(1, -1).trim();
  }
  return { path: s, quoted };
}

export function isAttachedPathLine(line: string): boolean {
  const { path: s, quoted } = unwrapAttachedPath(line);
  if (!s || ATTACHED_PATH_REJECT.test(s) || !ATTACHED_PATH_CORE.test(s)) return false;
  if (!quoted && ATTACHED_PATH_UNQUOTED_PUNCT.test(s)) return false;

  // Reject lines where a file path with a known extension is followed by additional prose or another path
  // (e.g. `/path/image-10.png 请检查...`, `/path/image-12.png这里有误`, `/a.png /b.png`).
  KNOWN_FILE_EXT_IN_LINE_RE.lastIndex = 0;
  for (const m of s.matchAll(KNOWN_FILE_EXT_IN_LINE_RE)) {
    const end = (m.index ?? 0) + m[0].length;
    if (end < s.length) {
      const nextCh = s[end]!;
      // Allow compound extensions like `.tar.gz`, `.d.ts`, or path segments containing a dot.
      if (nextCh !== "." && nextCh !== "/" && nextCh !== "\\") {
        return false;
      }
    }
  }

  // Unquoted paths containing unescaped spaces are only treated as standalone file paths when
  // they have no sentence punctuation and end with a file extension (e.g. macOS `Screenshot ... .png`).
  if (!quoted && /(?<!\\)\s/.test(s)) {
    if (/[?!,;]/.test(s)) return false;
    const base = s.split(/[\\/]/).pop() ?? "";
    if (!base || base.length > 120 || !ENDS_WITH_FILE_EXT_RE.test(base)) return false;
  }
  return true;
}

function isPictureLine(line: string): boolean {
  const t = line.trim();
  if (PICTURE_TAG_ONLY_LINE.test(t)) return true;
  if (!isAttachedPathLine(t)) return false;
  return IMAGE_PATH_EXT_RE.test(unwrapAttachedPath(t).path);
}

/** Undoes `textWithFiles`: the words, the attached file/picture marks or paths, and how many attachments those are. */
export function splitFiles(message: string): { text: string; lines: string[]; count: number } {
  const all = message.replace(/\s+$/, "").split("\n");
  const popped: string[] = [];
  while (all.length > 0) {
    const top = all[all.length - 1]!.trim();
    if (!top) {
      all.pop();
      continue;
    }
    if (!isPictureLine(top) && !isAttachedPathLine(top)) break;
    popped.unshift(all.pop()!.trim());
  }
  const inlineBlocks: string[] = [];
  if (all.length > 0) {
    const last = all[all.length - 1]!;
    const trail = TRAILING_IMAGE_BLOCKS.exec(last);
    if (trail) {
      inlineBlocks.push(...(trail[0].match(IMAGE_BLOCK) ?? []));
      const trimmed = last.slice(0, trail.index).trimEnd();
      if (trimmed) all[all.length - 1] = trimmed;
      else all.pop();
    }
  }
  const inlineTags: string[] = [];
  const cleaned: string[] = [];
  for (const line of all) {
    const tags = line.match(IMAGE_TAG);
    if (!tags) {
      cleaned.push(line);
      continue;
    }
    inlineTags.push(...tags);
    const next = line.replace(IMAGE_TAG, "").replace(/[ \t]{2,}/g, " ").trim();
    if (next) cleaned.push(next);
  }
  const pathLines = popped.filter((l) => isAttachedPathLine(l));
  const poppedTagLines = popped.filter((l) => !isAttachedPathLine(l) && HAS_IMAGE_TAG.test(l));
  const poppedTags = popped.flatMap((l) => l.match(IMAGE_TAG) ?? []);
  const poppedBlocks = popped.flatMap((l) => l.match(IMAGE_BLOCK) ?? []);
  const totalTags = inlineTags.length + poppedTags.length;
  const totalBlocks = inlineBlocks.length + poppedBlocks.length;
  const count = pathLines.length + Math.max(totalTags, totalBlocks);
  const lines = [
    ...pathLines,
    ...inlineTags,
    ...poppedTagLines,
    ...(totalTags === 0 ? [...popped.filter((l) => !isAttachedPathLine(l)), ...inlineBlocks] : []),
  ];
  return { text: cleaned.join("\n").trim(), lines, count };
}

const foldMessageText = (s: string) =>
  s.replace(/[\s\u200B-\u200D\uFEFF\u2060\u00AD]+/g, "");

/**
 * A harness-wrapped paste block: `<pasted_content id="3ffa">…</pasted_content>` (the closing tag
 * may repeat the attributes). Lazy and paired, so two blocks in one message stay two blocks.
 */
const PASTED_CONTENT_BLOCK = /<pasted_content\b[^>\n]*>[ \t]*\r?\n?([\s\S]*?)\r?\n?[ \t]*<\/pasted_content\b[^>\n]*>/gi;
const PASTED_CONTENT_FAST_RE = /<pasted_content\b/i;

/**
 * Unwraps harness paste blocks (`<pasted_content id="…">…</pasted_content>`) that some agent
 * TUIs write into the transcript around a long or multi-line paste. `text` is the message as the
 * person reads it (tags removed, bodies kept in place); `pasted` lists the bodies in order, empty
 * when the message has no such block. Unclosed tags are left as they are.
 */
export function unwrapPastedContent(message: string): { text: string; pasted: string[] } {
  if (!PASTED_CONTENT_FAST_RE.test(message)) return { text: message, pasted: [] };
  const pasted: string[] = [];
  const text = message.replace(PASTED_CONTENT_BLOCK, (_m, body: string) => {
    pasted.push(body);
    return body;
  });
  return pasted.length ? { text, pasted } : { text: message, pasted: [] };
}

function sameMessagePlain(said: string, sent: string, hasFiles?: boolean): boolean {
  const a = splitFiles(said);
  const b = splitFiles(sent);
  const ta = foldMessageText(a.text);
  const tb = foldMessageText(b.text);
  if (ta !== tb) return false;
  if (!tb) return hasFiles ? a.count > 0 : a.count > 0 || b.count === 0;
  return true;
}

/**
 * Whether a conversation copy matches what was typed/sent, ignoring attached picture marks and PTY whitespace shifts.
 * A transcript copy whose words arrived as one paste block (`<pasted_content …>`) matches the text that was sent
 * even when the agent's input box already held other characters in front of the paste (a draft or stray IME
 * keys typed in the terminal): the paste body alone is exactly what the client delivered.
 */
export function sameMessage(said: string, sent: string, hasFiles?: boolean): boolean {
  if (sameMessagePlain(said, sent, hasFiles)) return true;
  const a = unwrapPastedContent(said);
  const b = unwrapPastedContent(sent);
  if (!a.pasted.length && !b.pasted.length) return false;
  if (sameMessagePlain(a.text, b.text, hasFiles)) return true;
  // Text outside the paste block came from the terminal's input box, not from the sender.
  if (a.pasted.length && sameMessagePlain(a.pasted.join("\n"), b.text, hasFiles)) return true;
  if (b.pasted.length && sameMessagePlain(a.text, b.pasted.join("\n"), hasFiles)) return true;
  return false;
}

const ANSI_ESCAPE_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
const ALT_M_QUEUE_HINT_RE = /\s*\((?:alt\+m\b[^)]*|option\+m\b[^)]*)\)\s*$/i;
const QUEUE_TRAILER_HINT_RE = /\s*\((?:esc to (?:cancel|clear)|tab to edit)\)\s*$/i;
const CLAUDE_QUEUE_HINT_RE = /^\s*Press\s+(?:up|↑)\s+to\s+(?:edit|select)\s+(?:a\s+)?queued\s+messages?\b/i;
const QUEUE_SECTION_HEAD_RE = /^\s*(?:[▸▶•‣›>]\s*)?(?:Queued(?:\s+messages?)?|Steer\s+queue|Follow-?up\s+queue|排队中的消息)\s*[:：]?\s*$/i;
const INLINE_QUEUE_TAG_RE = /^\s*(?:[▸▶•‣›>]\s*)?(?:Queued(?:\s+message)?|Steer(?:\s*\(next\))?|Follow-?up(?:\s+message)?)\s*[:：]\s*(.+)$/i;
const TUI_DIVIDER_OR_CHROME_RE = /^[─━═┄┈\-_=│┃┌┐└┘├┤┬┴┼╭╮╰╯▸▶•‣›❯$%#\s]+$/;
const TUI_FOOTER_RE = /(?:for shortcuts|esc to interrupt|ctrl\+c to|context left|\b\d+%\s+context\b)/i;

function normalizeQueuePreview(raw: string): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > 1000 ? `${clean.slice(0, 1000)}…` : clean;
}

/**
 * Extracts message texts currently waiting inside a coding-agent TUI queue
 * (Antigravity `▸ ... (alt+m to send immediately)`, Claude Code `Press up to edit queued messages`,
 * and Codex/OMP/Pi/OpenCode `Queued:` / `Steer:` / `Follow-up:` preview rows).
 */
export function extractTerminalQueuedMessages(screen: string, _harness?: string): string[] {
  if (!screen) return [];
  const plain = screen.replace(/\r\n?/g, "\n").replace(ANSI_ESCAPE_RE, "");
  const allLines = plain.split("\n");
  while (allLines.length > 0 && !allLines[allLines.length - 1]!.trim()) allLines.pop();
  if (!allLines.length) return [];

  const tail = allLines.slice(-45);
  const tailStartIdx = Math.max(0, tail.length - 30);
  const found: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const clean = normalizeQueuePreview(raw.replace(ALT_M_QUEUE_HINT_RE, "").replace(QUEUE_TRAILER_HINT_RE, ""));
    if (!clean || TUI_DIVIDER_OR_CHROME_RE.test(clean) || TUI_FOOTER_RE.test(clean)) return;
    if (seen.has(clean)) return;
    seen.add(clean);
    found.push(clean);
  };

  // 1. Antigravity (`agy`) & Alt+M queued bullets (`▸ <msg> (alt+m to send immediately)`), allowing 1-2 line wraps.
  for (let i = 0; i < tail.length; i += 1) {
    const line = tail[i]!.trim();
    if (!line) continue;
    if (ALT_M_QUEUE_HINT_RE.test(line)) {
      const stripped = line.replace(ALT_M_QUEUE_HINT_RE, "").replace(/^\s*[▸▶•‣]\s+/, "").trim();
      if (stripped) push(stripped);
      continue;
    }
    if (/^[▸▶]\s+\S/.test(line)) {
      let combined = line.replace(/^[▸▶]\s+/, "").trim();
      for (let look = 1; look <= 2 && i + look < tail.length; look += 1) {
        const nextLine = tail[i + look]!.trim();
        if (!nextLine || TUI_DIVIDER_OR_CHROME_RE.test(nextLine) || /^[▸▶]\s+/.test(nextLine)) break;
        combined = `${combined} ${nextLine}`;
        if (ALT_M_QUEUE_HINT_RE.test(nextLine)) {
          push(combined);
          i += look;
          break;
        }
      }
    }
  }

  // 2. Claude Code queued message block above `Press up to edit/select queued message(s)`.
  for (let i = 0; i < tail.length; i += 1) {
    if (!CLAUDE_QUEUE_HINT_RE.test(tail[i]!)) continue;
    const collected: string[] = [];
    let blankRun = 0;
    for (let k = i - 1; k >= Math.max(0, i - 12); k -= 1) {
      const t = tail[k]!.trim();
      if (!t) {
        blankRun += 1;
        if (collected.length > 0 && blankRun > 0) break;
        continue;
      }
      blankRun = 0;
      if (TUI_DIVIDER_OR_CHROME_RE.test(t) || TUI_FOOTER_RE.test(t) || CLAUDE_QUEUE_HINT_RE.test(t)) break;
      if (QUEUE_SECTION_HEAD_RE.test(t)) break;
      if (/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✶✻✽✢●]\s+/.test(t)) break;
      const itemText = t.replace(/^(?:[▸▶•‣›>❯]\s+|\d+[.)]\s+)/, "").trim();
      if (itemText) collected.unshift(itemText);
    }
    for (const item of collected) push(item);
  }

  // 3. Explicit queue headers (`Queued messages:` / `Steer queue:`) and single-line `Queued:` / `Steer:` / `Follow-up:` tags.
  for (let i = tailStartIdx; i < tail.length; i += 1) {
    const line = tail[i]!.trim();
    if (!line) continue;
    if (QUEUE_SECTION_HEAD_RE.test(line)) {
      for (let k = i + 1; k < Math.min(tail.length, i + 10); k += 1) {
        const sub = tail[k]!.trim();
        if (!sub || TUI_DIVIDER_OR_CHROME_RE.test(sub) || TUI_FOOTER_RE.test(sub) || CLAUDE_QUEUE_HINT_RE.test(sub)) break;
        if (/^[❯›>]\s*$/.test(sub)) break;
        const itemText = sub.replace(/^(?:[▸▶•‣›>]\s+|\d+[.)]\s+)/, "").trim();
        if (itemText) push(itemText);
      }
      continue;
    }
    const inlineMatch = INLINE_QUEUE_TAG_RE.exec(line);
    if (inlineMatch?.[1]) {
      push(inlineMatch[1]);
    }
  }

  return found.slice(0, 20);
}

const STALE_WORKING_AFTER_TURN_END_MS = 5_000;
const STALE_WORKING_STATUS_SLACK_MS = 1_500;

const QUOTA_OR_RATE_LIMIT_NOTE_RE =
  /\b(?:quota(?:\s+limit|\s+exceeded|\s+exhausted)?|usage\s+limit|hit\s+your\s+(?:[\w-]+\s+)?limit|out\s+of\s+extra\s+usage|weekly\s+limit\s+reached|5-?hour\s+limit|rate[\s_-]?limit(?:ed|\s+exceeded|\s+reached)?|too\s+many\s+requests|insufficient[\s_-]?(?:quota|credits?|balance)|add\s+ai\s+credits|credit\s+balance\s+is\s+too\s+low|resource_exhausted|exhausted\s+your\s+capacity|429)\b|额度已?(?:耗尽|用尽|上限|超限|受限)|配额已?(?:耗尽|用尽|超限)|积分不足|余额不足|触发限流|请求频率(?:过高|超限)/i;

const RATE_LIMIT_SPECIFIC_NOTE_RE =
  /\b(?:rate[\s_-]?limit(?:ed|\s+exceeded|\s+reached)?|too\s+many\s+requests|429)\b|触发限流|请求频率(?:过高|超限)/i;

/**
 * Classifies an agent error note/message into `"quota"`, `"rate_limit"`, or generic `"error"`.
 * Shared across hostd, relay assistant, desktop, and mobile so quota/rate-limit recovery cards
 * and immediate notifications agree deterministically.
 */
export function classifyAgentErrorCategory(note?: string): "quota" | "rate_limit" | "error" {
  if (typeof note !== "string" || !note.trim()) return "error";
  if (RATE_LIMIT_SPECIFIC_NOTE_RE.test(note) && !/quota|credits?|额度|配额|余额|积分|usage\s+limit|hit\s+your\s+(?:[\w-]+\s+)?limit/i.test(note)) {
    return "rate_limit";
  }
  if (QUOTA_OR_RATE_LIMIT_NOTE_RE.test(note)) return "quota";
  return "error";
}

/** True when an agent's error note indicates quota exhaustion, credits exhaustion, or rate limiting. */
export function isQuotaOrRateLimitErrorText(note?: string): boolean {
  return classifyAgentErrorCategory(note) !== "error";
}

/**
 * True when an agent's reported `"working"` status is demonstrably stale relative to its
 * live conversation transcript (or explicitly errored): either `errored === true`, or the trailing
 * meaningful event is a completed `turn_end` at least 5 seconds ago, no newer turn activity
 * arrived after it, no outgoing prompt from this client is still awaiting a reply, and
 * `statusSince` predates `turn_end` (meaning the terminal status monitor never left `"working"`
 * when the turn ended — e.g. `hc` stuck on Antigravity background-task footer lines).
 */
export function isStaleWorkingAfterTurnEnd(opts: {
  status: AgentStatus | undefined;
  errored?: boolean;
  statusSince?: number;
  events?: readonly ConvEvent[];
  now?: number;
  hasRecentOutgoing?: boolean;
}): boolean {
  if (opts.status !== "working") return false;
  if (opts.errored === true) return true;
  if (opts.hasRecentOutgoing) return false;
  if (!opts.events || opts.events.length === 0) return false;
  if (typeof opts.statusSince !== "number" || !Number.isFinite(opts.statusSince) || opts.statusSince <= 0) {
    return false;
  }

  let lastMeaningful: ConvEvent | undefined;
  for (let i = opts.events.length - 1; i >= 0; i -= 1) {
    const ev = opts.events[i];
    if (!ev || ev.kind === "usage") continue;
    lastMeaningful = ev;
    break;
  }
  if (!lastMeaningful || lastMeaningful.kind !== "turn_end") return false;
  const turnEndTs = lastMeaningful.ts;
  if (!Number.isFinite(turnEndTs) || turnEndTs <= 0) return false;

  const now = opts.now ?? Date.now();
  if (now - turnEndTs < STALE_WORKING_AFTER_TURN_END_MS) return false;

  return opts.statusSince <= turnEndTs - STALE_WORKING_STATUS_SLACK_MS;
}

/** A recorded interrupted agent, live session, or recent stopped Uniflo root session eligible for fast 1-click resume. */
export interface RestorableSession {
  id: string;
  source: "tracked_lost" | "uniflo_recent" | "live";
  reason: "shell_reset" | "crash_lost" | "recent_stopped" | "live_running";
  harness: string;
  title?: string;
  preview?: string;
  sessionKey?: string;
  address?: string;
  where?: string;
  spaceId?: string;
  cwd?: string;
  model?: string;
  lastStatus?: AgentStatus;
  lastSeenAt: number;
  canResume: boolean;
  /** Key of the already-running live agent (`<deviceId>/<source>:<localId>`) when this session is live. */
  liveAgentKey?: string;
}

export type RestoreListItem = RestorableSession;

export interface RestoreListParams {
  includeUnifloRecent?: boolean;
  includeLive?: boolean;
  query?: string;
  cwd?: string;
  harness?: string;
  maxAgeHours?: number;
  limit?: number;
}

export interface RestoreListResult {
  autoResume: boolean;
  autoResumeMode?: AutoResumeMode;
  autoContinueOnRestart?: boolean;
  /** True while hostd's automatic crash/reboot recovery pass is scheduled or actively running. */
  autoResuming?: boolean;
  /** Number of sessions automatically recovered during the current hostd session. */
  autoResumedCount?: number;
  unifloReady: boolean;
  /** All matching lost terminals, including sleeping sessions (legacy total). */
  trackedLostCount: number;
  /** Distinct interrupted working sessions still awaiting recovery, before pagination. */
  interruptedWorkingCount?: number;
  items: RestorableSession[];
}

export interface RestoreResumeResult {
  resumed: Array<{ id: string; agent: string; terminal: string; space: string; harness: string; title?: string; inPlace: boolean }>;
  skipped: number;
  errors: string[];
  /** Live agent key when the requested session is already active, so clients jump straight into its page. */
  existingAgent?: string;
  /** Terminal address of the idle current instance that was cleanly replaced after resuming. */
  replacedAddress?: string;
}

/** Host recovery policy after a reboot or daemon crash. */
export type AutoResumeMode = "working_first" | "working_only";

/** Current paired-host reboot recovery & auto-continuation policy. */
export interface RestoreSettingsState {
  autoResume: boolean;
  autoResumeMode: AutoResumeMode;
  autoContinueOnRestart: boolean;
  /** True when locked by host CLI flags (`--read-only`) or environment variables. */
  autoResumeLocked?: boolean;
  autoResumeModeLocked?: boolean;
  autoContinueLocked?: boolean;
}

/** Per-harness conversation turn-checkpoint rewind strategy. */
export type RewindCapability = "native_tui_rewind" | "native_tree_branch" | "context_reset_replay";

/** Explicit rewind execution modes supported by `session.rewind` RPC. */
export type RewindMode =
  | "native_tui"
  | "native_tree"
  | "native_undo"
  | "native_restore"
  | "context_reset_replay";

export interface RewindCapabilityInfo {
  capability: RewindCapability;
  /** Native interactive TUI command when supported (e.g. `"/rewind"` or `"/tree"`). */
  nativeCommand?: "/rewind" | "/tree";
  /** Clean context reset command for `context_reset_replay` without ever sending broken `/rewind` to PTY. */
  resetCommand: "/clear" | "/new" | "/newtask";
  /** True ONLY when harness natively handles `/rewind` (`mode: "native_tui"`). */
  supportsNativeTui: boolean;
  /** Native branch-tree navigator command when supported (`mode: "native_tree"`). */
  treeCommand?: "/tree";
  /** Native turn-undo command when supported (`mode: "native_undo"`). */
  undoCommand?: "/undo";
  /** True when native `/undo` accepts a positive integer step count (`/undo N`). */
  supportsUndoSteps?: boolean;
  /** Native file-checkpoint restore command when supported (`mode: "native_restore"`). */
  restoreCommand?: "/restore" | "/rollback";
}

const NATIVE_TUI_REWIND_HARNESSES = new Set([
  "claude",
  "crosery",
  "prime",
  "commandcode",
  "reasonix",
  "codebuddy",
  "workbuddy",
  "dsh",
  "grok",
  "cursor",
]);
const NATIVE_TREE_BRANCH_HARNESSES = new Set(["omp", "pi"]);
const TREE_CAPABLE_HARNESSES = new Set([
  "omp",
  "pi",
  "claude",
  "crosery",
  "prime",
  "commandcode",
  "reasonix",
  "dsh",
]);
const UNDO_CAPABLE_HARNESSES = new Set(["hermes", "opencode", "kilo", "crush", "grok", "aider"]);
const UNDO_STEPS_HARNESSES = new Set(["hermes"]);
const RESTORE_CAPABLE_HARNESSES: Readonly<Record<string, "/restore" | "/rollback">> = {
  gemini: "/restore",
  hermes: "/rollback",
};
const NEWTASK_RESET_HARNESSES = new Set(["cline", "roo"]);
const NEW_RESET_HARNESSES = new Set(["codex", "antigravity", "opencode", "kilo", "crush", "amp", "hermes"]);

/** Returns the rewind strategy supported by `harness` (never assumes unsupported harnesses handle `/rewind`). */
export function getRewindCapability(harness: string): RewindCapability {
  const canonical = canonicalUnifloHarnessId(harness) ?? harness.trim().toLowerCase();
  if (NATIVE_TUI_REWIND_HARNESSES.has(canonical)) return "native_tui_rewind";
  if (NATIVE_TREE_BRANCH_HARNESSES.has(canonical)) return "native_tree_branch";
  return "context_reset_replay";
}

/** Returns detailed rewind capability metadata (native `/rewind`, `/tree`, `/undo`, `/restore`, plus safe context-reset command) for `harness`. */
export function getRewindCapabilityInfo(harness: string, agyVersion?: string): RewindCapabilityInfo {
  const canonical = canonicalUnifloHarnessId(harness) ?? harness.trim().toLowerCase();
  // Antigravity added its native checkpoint picker in 1.5.28. Never infer this from a project slash command.
  const version = canonical === "antigravity" && agyVersion?.match(/^1\.(\d+)\.(\d+)$/);
  const picker = version && (+version[1]! > 5 || (+version[1]! === 5 && +version[2]! >= 28));
  const capability = picker ? "native_tui_rewind" : getRewindCapability(canonical);
  const resetCommand: "/clear" | "/new" | "/newtask" = NEWTASK_RESET_HARNESSES.has(canonical)
    ? "/newtask"
    : NEW_RESET_HARNESSES.has(canonical)
      ? "/new"
      : "/clear";
  const treeCommand = TREE_CAPABLE_HARNESSES.has(canonical) ? ("/tree" as const) : undefined;
  const undoCommand = UNDO_CAPABLE_HARNESSES.has(canonical) ? ("/undo" as const) : undefined;
  const supportsUndoSteps = UNDO_STEPS_HARNESSES.has(canonical) ? true : undefined;
  const restoreCommand = Object.hasOwn(RESTORE_CAPABLE_HARNESSES, canonical)
    ? RESTORE_CAPABLE_HARNESSES[canonical]
    : undefined;
  const extras = {
    ...(treeCommand ? { treeCommand } : {}),
    ...(undoCommand ? { undoCommand } : {}),
    ...(supportsUndoSteps ? { supportsUndoSteps } : {}),
    ...(restoreCommand ? { restoreCommand } : {}),
  };
  if (capability === "native_tui_rewind") {
    return { capability, nativeCommand: "/rewind", resetCommand, supportsNativeTui: true, ...extras };
  }
  if (capability === "native_tree_branch") {
    return { capability, nativeCommand: "/tree", resetCommand, supportsNativeTui: false, ...extras };
  }
  return { capability, resetCommand, supportsNativeTui: false, ...extras };
}

export interface RewindTurnSummary {
  eventId: string;
  text: string;
  ts: number;
  /** 1-based chronological turn index among rewindable user messages. */
  turnIndex: number;
}

/** The visible result owns the action. Undo distance still uses the original chronology. */
export function rewindSelection(turns: readonly RewindTurnSummary[], query: string, id: string | null) {
  const q = query.trim().toLowerCase();
  const visible = (q
    ? turns.filter(t => t.text.toLowerCase().includes(q) || `第 ${t.turnIndex} 轮`.includes(q) || `#${t.turnIndex}` === q)
    : [...turns]).reverse();
  const selected = visible.find(t => t.eventId === id) ?? visible[0] ?? null;
  const index = selected ? turns.indexOf(selected) : -1;
  return {
    visible, selected, priorCount: Math.max(0, index),
    stepsBack: index < 0 ? 1 : Math.min(50, turns.length - index),
    noMatch: !!q && !selected,
  };
}

const REWIND_NON_TURN_SLASH_RE = /^\/(?:clear|new|newtask|reset|fresh|rewind|resume|exit|quit|logout)\b/i;

/**
 * Extracts rewindable user turns in chronological order, filtering out synthetic harness
 * injections, blank messages, and bare session-control slash commands (`/clear`, `/rewind`, etc.).
 */
export function extractRewindTurns(events: readonly ConvEvent[]): RewindTurnSummary[] {
  const out: RewindTurnSummary[] = [];
  let turnIndex = 0;
  for (const ev of events) {
    if (ev.kind !== "user_message" || ev.synthetic) continue;
    const text = ev.text.trim();
    if (!text) continue;
    if (REWIND_NON_TURN_SLASH_RE.test(text) && !text.includes("\n")) continue;
    turnIndex += 1;
    out.push({
      eventId: ev.id,
      text,
      ts: ev.ts,
      turnIndex,
    });
  }
  return out;
}

export interface RewindTargetMatch {
  turn: RewindTurnSummary | null;
  /** How many turns back from the latest turn (`1` = latest turn). Useful for `/undo N`. */
  stepsBack: number;
  /** Optional non-numeric filter seed when user passed `/rewind <keyword>`. */
  filterQuery: string;
  matchedBy: "default" | "steps_back" | "turn_index" | "keyword" | "none";
}

/**
 * Resolves `/rewind <args>` against chronological `turns` (oldest -> newest):
 * - `""` / `"last"` / `"prev"` / `"latest"` / `"上一轮"` -> latest turn (`stepsBack: 1`)
 * - `"N"` or `"-N"` (e.g. `2`, `-2`) -> `N` turns back from latest (clamped to `[1, turns.length]`)
 * - `"#N"` (e.g. `#3`) -> exact 1-based `turnIndex === N` (clamped if out of bounds)
 * - `"<keyword>"` -> most recent turn whose text contains `<keyword>` (case-insensitive)
 */
export function resolveRewindTurnTarget(
  turns: readonly RewindTurnSummary[],
  rawArgs?: string | null,
): RewindTargetMatch {
  const args = (rawArgs ?? "").trim();
  if (turns.length === 0) {
    return { turn: null, stepsBack: 1, filterQuery: args, matchedBy: "none" };
  }
  const latest = turns[turns.length - 1]!;
  if (!args || /^(?:last|prev|latest|上一轮|最近)$/i.test(args)) {
    return { turn: latest, stepsBack: 1, filterQuery: "", matchedBy: "default" };
  }

  const hashMatch = /^#(\d+)$/.exec(args);
  if (hashMatch) {
    const requested = Math.max(1, Number.parseInt(hashMatch[1]!, 10));
    const idx = Math.min(turns.length - 1, requested - 1);
    const turn = turns[idx]!;
    return { turn, stepsBack: turns.length - idx, filterQuery: "", matchedBy: "turn_index" };
  }

  const numMatch = /^-?(\d+)$/.exec(args);
  if (numMatch) {
    const requested = Math.max(1, Number.parseInt(numMatch[1]!, 10));
    const clampedSteps = Math.min(turns.length, requested);
    const idx = turns.length - clampedSteps;
    const turn = turns[idx]!;
    return { turn, stepsBack: clampedSteps, filterQuery: "", matchedBy: "steps_back" };
  }

  const needle = args.toLowerCase();
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i]!.text.toLowerCase().includes(needle)) {
      return { turn: turns[i]!, stepsBack: turns.length - i, filterQuery: args, matchedBy: "keyword" };
    }
  }
  return { turn: latest, stepsBack: 1, filterQuery: args, matchedBy: "keyword" };
}

/**
 * Builds the composer replay text for `context_reset_replay`.
 * When `includePriorContext` is true and there are turns before `targetEventId`, prepends a
 * compact, sanitized, bounded recap of prior turns so earlier intent is preserved across `/clear` or `/new`.
 */
export function buildRewindReplayPrompt(
  turns: readonly RewindTurnSummary[],
  targetEventId: string | null | undefined,
  includePriorContext = false,
): string {
  if (!turns.length) return "";
  const idx = targetEventId ? turns.findIndex((t) => t.eventId === targetEventId) : turns.length - 1;
  const resolvedIdx = idx >= 0 ? idx : turns.length - 1;
  const target = turns[resolvedIdx]!;
  const targetText = target.text.trim();
  if (!includePriorContext || resolvedIdx <= 0) return targetText;

  const prior = turns.slice(Math.max(0, resolvedIdx - 6), resolvedIdx);
  const lines = prior.map((t) => {
    const oneLine = t.text
      .replace(/[\r\n\t]+/g, " ")
      .replace(/[\x00-\x1f\x7f]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    const clipped = oneLine.length > 160 ? `${oneLine.slice(0, 159)}…` : oneLine;
    return `${t.turnIndex}. ${clipped}`;
  });
  const header = `[回退前文摘要（第 ${prior[0]!.turnIndex}–${prior[prior.length - 1]!.turnIndex} 轮，供延续上下文参考）]`;
  return `${header}\n${lines.join("\n")}\n\n[从第 ${target.turnIndex} 轮继续]\n${targetText}`;
}

const QUICK_RESUME_RE = /^\/resume(?:[ \t]+([\s\S]*))?$/i;
const QUICK_REWIND_RE = /^\/rewind(?:[ \t]+([\s\S]*))?$/i;

/**
 * Client-side parser for `/resume` and `/resume <query>`.
 * Rejects file paths (`/src/resume`, `/resume/foo`, `/resume.ts`) and non-leading mentions.
 */
export function parseQuickResumeCommand(text: string): { raw: string; query: string } | null {
  const trimmed = text.trim();
  if (!trimmed || isPathLikeSlashToken(trimmed)) return null;
  const m = QUICK_RESUME_RE.exec(trimmed);
  if (!m) return null;
  return { raw: trimmed, query: (m[1] ?? "").trim() };
}

/**
 * Client-side parser for `/rewind` and `/rewind <args>`.
 * Rejects file paths (`/src/rewind`, `/rewind/foo`) and non-leading mentions.
 */
export function parseQuickRewindCommand(text: string): { raw: string; args: string } | null {
  const trimmed = text.trim();
  if (!trimmed || isPathLikeSlashToken(trimmed)) return null;
  const m = QUICK_REWIND_RE.exec(trimmed);
  if (!m) return null;
  return { raw: trimmed, args: (m[1] ?? "").trim() };
}

/**
 * Restores a rewound user turn back into the composer while cleanly preserving any non-empty draft
 * the user already started typing (preventing accidental draft loss).
 */
export function restoreComposerDraftWithRewind(existingDraft: string, rewindText: string): string {
  const target = rewindText.trim();
  const draft = existingDraft.trim();
  if (!target) return existingDraft;
  if (!draft || draft === target || draft === "/rewind") return target;
  return `${target}\n\n${existingDraft.trimStart()}`;
}

/** Strict Antigravity Swarm worker roster slug (`^[a-z0-9][a-z0-9_-]{0,23}$`), blocking reserved targets. */
export const SWARM_ROSTER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;

/** Validates a swarm worker roster slug and explicitly blocks `@all` / `coordinator` / `coordinator-*` spoofing. */
export function sanitizeSwarmRosterName(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim();
  if (!clean || !SWARM_ROSTER_NAME_RE.test(clean)) return null;
  if (clean === "all" || clean === "coordinator" || clean.startsWith("coordinator-")) return null;
  return clean;
}

export function sanitizeSubagentLabel(raw?: string | null, fallback = "子 Agent"): string {
  if (typeof raw !== "string") return fallback;
  const clean = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/@(?=(?:all|coordinator(?:-[a-z0-9_-]*)?)\b)/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return fallback;
  return clean.length > 60 ? `${clean.slice(0, 59)}…` : clean;
}

export interface SubagentRouteTarget {
  kind: "swarm_worker" | "coordinator_context";
  rosterName: string | null;
  subLabel: string;
  pillLabel: string;
  placeholder: string;
  canOpenStandalone: boolean;
}

/**
 * Resolves the interactive messaging route for a viewed subagent / swarm worker panel.
 * Antigravity swarm workers with a valid roster slug route to `@<rosterName>` via coordinator;
 * all other subagents (or invalid/reserved titles) route safely with context to the parent conversation.
 */
export function resolveSubagentRouteTarget(
  agent: Pick<Agent, "harness" | "key">,
  sub: Pick<SubSession, "key" | "harness" | "title" | "role" | "preview">,
): SubagentRouteTarget {
  const subHarness = canonicalUnifloHarnessId(sub.harness) ?? sub.harness.toLowerCase();
  const parentHarness = canonicalUnifloHarnessId(agent.harness) ?? agent.harness.toLowerCase();
  const label = sanitizeSubagentLabel(sub.title || sub.role || sub.preview || sub.key, "子 Agent");
  const isAntigravityWorker = subHarness === "antigravity" || (parentHarness === "antigravity" && !subHarness);
  const rosterName = isAntigravityWorker ? sanitizeSwarmRosterName(sub.title) : null;
  if (rosterName) {
    return {
      kind: "swarm_worker",
      rosterName,
      subLabel: label,
      pillLabel: `发给工蜂 @${rosterName}（经主协调者转发）`,
      placeholder: `给 @${rosterName} 下达指令（经主协调者转达消息板）…`,
      canOpenStandalone: Boolean(sub.key),
    };
  }
  return {
    kind: "coordinator_context",
    rosterName: null,
    subLabel: label,
    pillLabel: `发给主对话（上下文：${label}）`,
    placeholder: `围绕「${label}」给主对话发送指令…`,
    canOpenStandalone: Boolean(sub.key),
  };
}

/** Builds a safe, injection-proof coordinator relay payload for `subagent.send`. */
export function buildSubagentRelayMessage(opts: {
  text: string;
  rosterName?: string | null;
  subLabel?: string | null;
}): { payload: string; targetLabel: string; sanitizedRoster: string | null } {
  const cleanText = opts.text.trim();
  const roster = sanitizeSwarmRosterName(opts.rosterName);
  if (roster) {
    return {
      payload: `请立刻通过 swarm 消息板向 @${roster} 转达我的指令：\n${cleanText}`,
      targetLabel: `@${roster}`,
      sanitizedRoster: roster,
    };
  }
  const safeLabel = sanitizeSubagentLabel(opts.subLabel, "子 Agent");
  return {
    payload: `关于子 Agent「${safeLabel}」：\n${cleanText}`,
    targetLabel: safeLabel,
    sanitizedRoster: null,
  };
}

export interface TerminalSendResult {
  ok: true;
  queueId?: string;
  position?: number;
  agentStatus?: AgentStatus;
  waiting?: boolean;
  /** Host's exact wall clock (`Date.now()`) captured immediately before injecting into PTY. */
  hostTs?: number;
  /** Latest known Uniflo event ID for the agent's session immediately before injecting into PTY. */
  baselineEventId?: string;
  /** Latest known monotonic numeric Uniflo `pos` for the agent's session immediately before injecting into PTY. */
  baselinePos?: number;
  /** Uniflo session key bound to this agent immediately before injecting into PTY. */
  sessionKey?: string;
  commandCapture?: {
    command: string;
    output?: string;
    isError?: boolean;
    panelState?: "none" | "closed" | "interactive_open";
  };
  /** Structured session/UI lifecycle effect produced by a slash command (e.g. `/clear`, `/new`, `/compact`, `/resume`, `/exit`). */
  commandEffect?: SlashCommandEffect;
}

// ---------------------------------------------------------------------------
// Local `hrp` CLI & Dynamic Index Skill readiness / 1-click provisioning
// ---------------------------------------------------------------------------

export interface HrpSkillIndexedPlugin {
  id: string;
  cliName: string;
  prefix: string;
  enabled: boolean;
}

export interface HrpSkillTargetReport {
  /** Harness identifier (`agents` | `claude` | `codex` | `gemini` | `dsh` | `omp`). */
  harness: string;
  /** Full path to `<harness-skills-dir>/hrp/SKILL.md`. */
  path: string;
  /** True when the harness root directory exists on this host. */
  detected: boolean;
  /** True when a `SKILL.md` file exists at `path`. */
  installed: boolean;
  /** True when the installed `SKILL.md` is managed by Herdr Pocket (not a hand-written custom skill). */
  managed: boolean;
  /** True when a hand-written user `SKILL.md` exists at `path` and must never be overwritten. */
  custom: boolean;
  /** True when `SKILL.md` and all `reference/*.md` files match the current generated bundle. */
  upToDate: boolean;
}

export interface HrpSkillStatusReport {
  name: string;
  lines: number;
  /** True when `hrp` (or legacy `herdr-pocket`) binary is reachable in PATH or standard user bin dirs. */
  cliReachable: boolean;
  cliPath?: string;
  legacyCliPath?: string;
  detectedCount: number;
  installedCount: number;
  readyCount: number;
  pendingCount: number;
  allDetectedReady: boolean;
  referenceFiles: string[];
  indexedPlugins: HrpSkillIndexedPlugin[];
  targets: HrpSkillTargetReport[];
}

export interface HrpSkillInstallTargetOutcome {
  harness: string;
  path: string;
  status: "installed" | "updated" | "unchanged" | "skipped_custom" | "error";
  error?: string;
}

export interface HrpSkillInstallResult {
  ok: boolean;
  name: string;
  lines: number;
  installedCount: number;
  updatedCount: number;
  skippedCustomCount: number;
  referenceFiles: string[];
  indexedPlugins: HrpSkillIndexedPlugin[];
  targets: HrpSkillInstallTargetOutcome[];
  status: HrpSkillStatusReport;
}

// ---------------------------------------------------------------------------
// RPC methods a host serves (callable by viewers and by other hosts)
// ---------------------------------------------------------------------------

export interface RpcMethods {
  /** Full agent list of this host. */
  "agents.list": { params: { includeShells?: boolean }; result: { agents: Agent[] } };
  /** Screen + history as plain text. */
  "terminal.read": {
    params: { agent: string; lines?: number };
    /**
     * `text`: plain screen + history. `ansi`: the same rows with SGR colors
     * only (no cursor moves), when the source can provide it; render it
     * without wrapping at `cols` cells per row.
     */
    result: { text: string; ansi?: string; cols?: number; rows?: number; how?: string; complete?: boolean };
  };
  /** Paste text and press Enter (like `hc send`). */
  "terminal.send": {
    params: { agent: string; text: string; enter?: boolean; delivery?: "auto" | "steer"; requireAgent?: boolean };
    /**
     * Accepted into the ordered input queue; `position=0` means sent.
     * `agentStatus`: the agent's status when the text arrived. `waiting`: it was
     * in a turn, so its program holds the text until the turn ends (the agent's
     * `queued` counts these). Older hosts send neither.
     * `commandCapture`: present when a TUI-local slash command (e.g. `/status`, `/help`)
     * rendered directly onto the terminal screen rather than writing to the transcript.
     * `commandEffect`: present when a slash command triggers a session/mode/lifecycle transition.
     */
    result: TerminalSendResult;
  };
  /** Best-effort workspace folder trust pre-seeding before local fast-create launches a CLI directly in `hc`. */
  "workspace.preTrust": { params: { folder: string; launcher: string }; result: { ok: true } };
  /** Press keys: enter, esc, up, down, tab, ctrl+c, y, n ... */
  "terminal.keys": { params: { agent: string; keys: string[] }; result: { ok: true } };
  /**
   * Type into the terminal as the person at it would, at once: UTF-8 text with
   * control bytes ("\r" Enter, "\x7f" Backspace). No queue, no Enter added.
   * Hosts before this call answer `unsupported`; fall back to `terminal.send`.
   */
  "terminal.input": { params: { agent: string; data: string; auto?: boolean; inputId?: string }; result: { ok: true } };
  /**
   * Resizes the attached terminal view (and optionally reports the viewer's cell size /
   * theme colors so `hc` answers display queries accurately). Hosts before this call answer
   * `unsupported`; viewers can ignore failures.
   */
  "terminal.resize": { params: { agent: string; cols: number; rows: number; display?: TerminalDisplay; resizeSeq?: number }; result: { ok: true } };
  /**
   * Puts files or pictures beside the agent on its computer (like `hc put`) and says
   * where each landed, in order. Nothing is typed: the caller names the paths
   * in a following `terminal.send` (see `textWithFiles`), and agents such as
   * Claude Code and Codex read files from their paths. Limits: `PUT_LIMITS`.
   * Hosts before this call answer `unsupported`.
   */
  "terminal.put": { params: { agent: string; files: PutFile[] }; result: { paths: string[] } };
  /** Starts a chunked/P2P large-file upload onto the agent host (returns uploadId + direct HTTP token). */
  "terminal.putBegin": {
    params: { agent: string; name: string; mime?: string; totalBytes: number };
    result: { uploadId: string; chunkBytes: number; directToken?: string };
  };
  /** Appends a base64 chunk to a pending `terminal.putBegin` upload (relay fallback). */
  "terminal.putChunk": {
    params: { uploadId: string; index: number; data: string };
    result: { receivedBytes: number };
  };
  /** Finalizes a chunked/P2P upload and moves it into the agent's file directory / `hc put`. */
  "terminal.putFinish": { params: { uploadId: string }; result: { path: string } };
  /** Aborts an incomplete large-file upload and cleans up its staging directory. */
  "terminal.putAbort": { params: { uploadId: string }; result: { ok: true } };
  /** Resume the saved conversation on the same terminal, or return the existing live binding. */
  "session.wake": {
    params: { agent: string; reason?: "activate" | "send" | "focus" };
    result: { ok: boolean; status: "live" | "waking" | "resumed" | "noop"; agentKey: string; sessionKey?: string; error?: string };
  };
  /** Conversation of the agent's matched Uniflo session, newest last. */
  "session.events": {
    /** `sub`: read a subagent session of this agent instead (from `session.children`). */
    params: { agent: string; sub?: string; limit?: number; before?: string };
    /** `nextBefore`: pass as `before` to load the previous page (null when none). */
    result: { sessionKey: string | null; events: ConvEvent[]; more: boolean; nextBefore?: string | null };
  };
  /** Subagent sessions under the agent's session (or under `sub`), newest first. */
  "session.children": { params: { agent: string; sub?: string }; result: { sessions: SubSession[] } };
  /** One-time ticket for a direct link (LAN/VPN/router-mapped TCP/native UDP); `unsupported` if direct links are off. */
  "direct.offer": { params: Record<string, never>; result: DirectOffer };
  /** Exchanges physical-NIC STUN UDP endpoints to trigger 10-wave symmetric NAT UDP hole punching on hostd. */
  "direct.udp_punch": { params: DirectUdpPunchParams; result: DirectUdpPunchResult };
  /** WebRTC P2P SDP offer/answer handshake carried through the authenticated relay. */
  "webrtc.offer": { params: WebRtcOfferParams; result: WebRtcAnswerResult };
  /** What can be created on this computer: spaces, programs, suggested folders. */
  "spaces.list": {
    params: Record<string, never>;
    /** `canCreate` false with `reason` when the desktop herdr window is closed without an active doc or the host is read-only. */
    result: {
      spaces: SpaceInfo[];
      launchers: LaunchOption[];
      folders: string[];
      canCreate: boolean;
      reason?: string;
      /** This host types a first task into programs that take none at start (agent.create waits for that, up to about a minute). */
      typesTask?: boolean;
      /**
       * No desktop herdr on this computer (herdr on Windows is herdr-core alone; servers): there are
       * no spaces, and a new agent gets a terminal of its own in the folder. `spaceName` is unused.
       */
      standalone?: boolean;
    };
  };
  /**
   * Starts an agent: in a new tab of `space`, or (no `space`) in a new space
   * named `spaceName` (empty: named after its folder). Optional `worktreeBranch` creates an
   * isolated Git worktree inside the repo before launching. Shown at once in the desktop app.
   */
  "agent.create": {
    params: {
      space?: string;
      spaceName?: string;
      tabName?: string;
      folder?: string;
      launcher: string;
      task?: string;
      worktreeBranch?: string;
      includeTiming?: boolean;
      model?: string;
      effort?: string;
    };
    result: {
      agent: string;
      space: string;
      tab?: string;
      terminal: string;
      task?: FirstTask;
      taskNote?: string;
      folder?: string;
      hostSpawnMs?: number;
      requestedModel?: string;
      resolvedModel?: string;
      requestedEffort?: string;
      resolvedEffort?: string;
      modelApplied?: "argv" | "switched" | "unsupported" | "failed";
      modelNote?: string;
    };
  };
  "host.info": {
    params: Record<string, never>;
    /**
     * `tools`: versions of the programs this host works with (see HostTools). `files`: this host
     * answers `files.list` / `files.read`.
     */
    result: { name: string; platform: string; sources: AgentSource[]; version: string; hcVersion?: string; tools?: HostTools; files?: boolean };
  };
  /** On-demand whole-host hardware & health telemetry (CPU, memory, disks, temps, GPUs, battery). */
  "host.metrics": {
    params: Record<string, never>;
    result: HostMetrics;
  };
  /** Host-wide OAuth subscription quotas across all configured CLIs (non-blocking SWR). */
  "host.quotas": {
    params: { forceRefresh?: boolean };
    result: HostQuotasResult;
  };
  /** Host-wide API-equivalent spend & token breakdown across harnesses, projects, models, and days. */
  "host.usage": {
    params: { window?: HostUsageWindow; forceRefresh?: boolean };
    result: HostUsageResult;
  };
  /** Lists non-secret locally registered multi-account metadata on this host (zero tokens/secrets). */
  "accounts.list": {
    params: AccountsListParams;
    result: AccountsListResult;
  };
  /** Captures the host's currently logged-in OAuth credential(s) into the local private account vault. */
  "accounts.capture": {
    params: AccountsCaptureParams;
    result: AccountsCaptureResult;
  };
  /** Atomically switches a managed provider's active local credential slot with automatic rollback on failure. */
  "accounts.switch": {
    params: AccountsSwitchParams;
    result: AccountSwitchResult;
  };
  /** Removes a registered account slot and its local vaulted snapshot from the host. */
  "accounts.remove": {
    params: AccountsRemoveParams;
    result: AccountsRemoveResult;
  };
  /**
   * The person looked at this agent: a finished turn stops counting as "done"
   * here and in the desktop app (herdr keeps this on the terminal for every client).
   */
  "agent.seen": { params: { agent: string; turn?: number }; result: { ok: true } };
  /** Press the stop key (like `hc interrupt`); `report` says what happened. */
  "terminal.interrupt": { params: { agent: string }; result: { ok: true; report?: string } };
  /** End the terminal and its sub-agents. */
  "terminal.kill": { params: { agent: string }; result: { ok: true } };
  /** Spaces, tabs and terminals as the desktop herdr window shows them. */
  "herdr.layout": { params: Record<string, never>; result: { spaces: LayoutSpace[] } };
  /** One of `HERDR_COMMANDS` with its arguments. */
  "herdr.command": { params: { command: HerdrCommand; args?: Record<string, unknown> }; result: { ok: true; result?: unknown } };
  /** Reads herdr-core's `"herdr-app"` layout document + CAS version. */
  "herdr.doc.get": { params: Record<string, never>; result: { value: HerdrDoc | null; version: number } };
  /** Atomically writes herdr-core's `"herdr-app"` layout document with CAS version check. */
  "herdr.doc.set": {
    params: { value: HerdrDoc; version: number };
    result: { ok: boolean; conflict?: boolean; value?: HerdrDoc | null; version: number };
  };
  /**
   * Recorded sessions on this computer, newest first. `q` is Uniflo's filter
   * (`h:claude s:work in:<folder> since:2d` and free words). Assistant only.
   */
  "sessions.list": { params: { q?: string; limit?: number }; result: { sessions: SessionInfo[] } };
  /** Full-text search over every session's transcript. Assistant only. */
  "sessions.search": { params: { q: string; limit?: number }; result: { total: number; results: SessionHit[] } };
  /** Conversation of any session by key, newest last. Assistant only. */
  "sessions.read": {
    params: { session: string; limit?: number; before?: string };
    result: { session: SessionInfo; events: ConvEvent[]; more: boolean; nextBefore?: string | null };
  };
  /** Tokens and cost since `since` (`1d`, `7d`, `2026-11-01`), grouped. Assistant only. */
  "sessions.usage": {
    params: { since?: string; groupBy?: "harness" | "model" | "cwd" | "day" | "session" };
    result: { since?: number; rows: UsageRow[]; total: UsageRow };
  };
  /**
   * Opens a finished session again in a new tab (of `space`, else a new space),
   * with the resume command Uniflo gives for it. Assistant only.
   */
  "sessions.resume": { params: { session: string; space?: string }; result: { agent: string; space: string; terminal: string } };
  /**
   * Harness icons as the computer's Uniflo draws them: 24×24 single-colour SVGs
   * (`fill="currentColor"`), only safe shape elements. For marks the app can't
   * ship itself. `ids` are Uniflo harness ids (claude, workbuddy, factory…), at
   * most HARNESS_ICON_MAX; ids it doesn't know are left out. Older hosts answer
   * `unsupported`.
   */
  "harness.icons": { params: { ids: string[] }; result: { icons: Record<string, string> } };
  /**
   * Read-only file view of the agent's working folder (its `cwd`). `path` is relative to that
   * folder, "/"-separated; "" (or none) is the folder itself. Nothing outside it is listed or read,
   * symlinks included. Heavy generated folders (`FILES_IGNORED`) are listed with `ignored: true`
   * only when `all` is set; dot files only with `hidden`. Folders first, then by name; at most
   * `limit` entries (default `FILES_LIMITS.list`, max `FILES_LIMITS.listMax`). Older hosts answer
   * `unsupported`; `not_found` when the agent has no working folder or the path is not there.
   */
  "files.list": {
    params: { agent?: string; cwd?: string; path?: string; hidden?: boolean; all?: boolean; limit?: number };
    /** `root`: the working folder as the computer names it (for display only). */
    result: { root: string; path: string; entries: FileEntry[]; truncated: boolean };
  };
/**
 * One file of the agent's working folder (same rules as `files.list`). Text comes back as
 * UTF-8 `text`, at most `maxBytes` (default `FILES_LIMITS.read`, max `FILES_LIMITS.readMax`) from
 * `offset`, cut on a character boundary. A file with NUL bytes or invalid UTF-8 near its start
 * is `binary`: no text; rich media (image, pdf, audio, video) up to `FILES_LIMITS.image` comes
 * as `base64` with its `mime` and `kind`.
 */
  "files.read": {
    params: {
      agent?: string;
      cwd?: string;
      path: string;
      maxBytes?: number;
      offset?: number;
      /** Explicit text encoding override for re-opening a file with a chosen charset. */
      encoding?: FileEncoding | string;
      /** Request a downscaled raster thumbnail for fast inline previews; older hosts ignore this. */
      thumbnail?: boolean;
      /** Desired max longest edge in pixels when `thumbnail` is true (clamped by hostd). */
      thumbMaxPx?: number;
    };
    result: {
      path: string;
      size: number;
      mtime: number;
      binary: boolean;
      kind?: "text" | "image" | "pdf" | "audio" | "video" | "document" | "spreadsheet" | "presentation" | "binary" | "dir";
      /** Resolved absolute path on host when smart resolution healed a relative/worktree/artifact link. */
      resolvedPath?: string;
      /** Directory listing entries returned when `kind === "dir"` so FileViewer renders a directory view cleanly. */
      entries?: Array<{ name: string; path: string; kind: "file" | "dir" | "link"; size?: number; mtime?: number }>;
      /** More of the file after what was sent; ask again with `offset` + the bytes received. */
      truncated: boolean;
      offset: number;
      /** Bytes of the file this answer covers. */
      bytes: number;
      text?: string;
      /** Detected or requested canonical text encoding (e.g. `utf-8`, `utf-8-bom`, `gb18030`, `utf-16le`). */
      encoding?: FileEncoding;
      /** True when the file starts with a Byte Order Mark matching its text encoding. */
      bom?: boolean;
      base64?: string;
      mime?: string;
      /** True when `base64`/`mime` carry a downscaled thumbnail instead of original full-res bytes. */
      thumbnail?: boolean;
      /** Optional host-converted HTML preview (e.g. legacy `.doc` / `.rtf` via macOS textutil). */
      previewHtml?: string;
      /** Highlighting hint from the extension: ts, tsx, py, rs, go, md, json, sh, ... */
      language?: string;
    };
  };
  /**
   * Atomically writes text content to a file inside the agent's working folder.
   * Refuses paths outside the folder, symlinks escaping the folder, private/credential files,
   * directories, and payloads over `FILES_LIMITS.writeMax`. When `expectedMtime` is supplied
   * and `force` is not true, rejects with `conflict` if the file's mtime changed on disk.
   * Preserves existing file encoding by default or transcodes when `encoding` is specified.
   */
  "files.write": {
    params: { agent: string; path: string; content: string; encoding?: FileEncoding | string; expectedMtime?: number; force?: boolean };
    result: { path: string; size: number; mtime: number; encoding?: FileEncoding; bom?: boolean };
  };
  /**
   * Deletes a file, symlink, or directory inside the agent's working folder.
   * Refuses the workspace root, `.git`, paths outside the folder, and private/credential paths.
   * Symlinks are unlinked directly without following their target.
   * Non-empty directories require `recursive: true`.
   */
  "files.delete": {
    params: { agent: string; path: string; recursive?: boolean };
    result: { path: string; kind: "file" | "dir" };
  };
  /** List subdirectories inside `path` (default user home) for selecting a working directory when creating an agent. */
  "folders.list": {
    params: { path?: string; hidden?: boolean };
    result: {
      path: string;
      displayPath: string;
      parent: string | null;
      entries: Array<{ name: string; path: string }>;
    };
  };
  /** Slash commands discovered for an agent's harness & workspace (built-ins merged on client or returned by hostd). */
  "agent.commands": {
    params: { agent: string };
    result: { harness: string; commands: SlashCommandItem[]; agyVersion?: string };
  };
  /** Live token usage, context pressure, model breakdown, and quota report for `/usage`. */
  "agent.usage": {
    params: { agent: string; lite?: boolean };
    result: AgentUsageReport;
  };
  /** Discover available models for switching via `/model` or composer chip. */
  "agent.operatorMessage": {
    params: { target: PeerAgentRef; text: string };
    result: { ok: true; delivery: "submitted" };
  };
  "agent.peerMessage": {
    params: { id: string; from: PeerAgentRef; to: PeerAgentRef; text: string; interrupt?: boolean; reply?: boolean; requiresReply?: boolean; queueOnly?: boolean };
    result: {
      ok: true;
      delivery: "submitted" | "reply_received";
      steered?: boolean;
      steerMode?: "steer_active" | "native_active" | "queued_after_turn" | "interrupted" | "idle";
    };
  };
  "agent.runtime": { params: { agent: string }; result: AgentRuntimeInfo };
  /** Detailed live telemetry and redacted stdout/stderr or matched command output for one process owned by an agent. */
  "agent.process.detail": { params: { agent: string; pid: number }; result: AgentProcessDetail };
  /** Fast Cmd+K deep search across live/recent conversation transcripts (`rg` + scoped Uniflo) and active workspace files (`fd` + `fzf`). */
  /** Workspace filename (exact+fuzzy) and full-text content search (local Rust or remote rg/fd+fzf/JS). */
  "files.search": {
    params: {
      agent?: string;
      cwd?: string;
      query: string;
      mode: "files" | "content";
      limit?: number;
      caseSensitive?: boolean;
      includeHidden?: boolean;
    };
    result: {
      mode: "files" | "content";
      root: string;
      engine: "rg" | "fd+fzf" | "fd" | "js" | "rust-ignore";
      tookMs: number;
      truncated?: boolean;
      fileHits?: Array<{
        relPath: string;
        absPath: string;
        name: string;
        score: number;
        exact?: boolean;
      }>;
      contentHits?: Array<{
        relPath: string;
        absPath: string;
        name: string;
        line: number;
        column: number;
        text: string;
        matchStart: number;
        matchEnd: number;
      }>;
    };
  };
  "palette.search": {
    params: { q: string; scope?: "all" | "content" | "files"; limit?: number; agentKeys?: string[] };
    result: {
      contentHits: Array<{
        sessionKey: string;
        agentKey?: string;
        harness: string;
        title?: string;
        cwd?: string;
        eventId?: string;
        eventKind?: string;
        snippet: string;
        ts?: number;
        score: number;
        source: "live_rg" | "uniflo";
      }>;
      fileHits: Array<{
        agentKey: string;
        root: string;
        relPath: string;
        name: string;
        score: number;
        engine: "fd+fzf" | "fd" | "js";
      }>;
      engine: string;
      tookMs: number;
    };
  };
  "agent.models": {
    params: { agent: string };
    result: AgentModelsResult;
  };
  /** Discover available models and launch-flag capabilities for an installed launcher/harness. */
  "harness.models": {
    params: { launcher: string; refresh?: boolean };
    result: {
      launcher: string;
      models: AgentModelOption[];
      supportsLaunchModel: boolean;
      supportsLaunchEffort: boolean;
    };
  };
  /** Switch an agent's active model, thinking/reasoning effort level, or OMP role slot cleanly per harness. */
  "agent.setModel": {
    params: { agent: string; modelId?: string; thinkingLevel?: string; roleSlot?: OmpModelRole; target?: ModelSwitchTarget };
    result: { ok: true; application?: "observed" | "submitted" | "configured"; currentModel?: string; currentThinking?: string; modelRoles?: Record<string, string>; note?: string };
  };
  /** Sidechannel / bypass quick question against an agent's recent context without interrupting its turn. */
  "agent.btw": {
    params: { agent: string; question: string };
    result: { answer: string; model?: string; durationMs: number };
  };
  /** List or stop listening TCP ports started inside an agent's terminal process tree. */
  "agent.ports": {
    params: { agent: string; action?: "list" | "stop"; pid?: number; port?: number };
    result: { ports: AgentListeningPort[] };
  };
  /** Sync spaces and agents bidirectionally between `herdr` TUI and `herdr-core`, or migrate TUI sessions into `herdr-core`. */
  "spaces.sync": {
    params: { mode?: "sync" | "migrate" | "spaces_only"; herdrSpace?: string; syncAgents?: boolean };
    result: {
      syncedToCore: number;
      syncedToHerdr: number;
      syncedAgentsToHerdr?: number;
      migratedAgents: number;
      herdrAvailable: boolean;
      spaces: SpaceInfo[];
    };
  };
  /** Close a workspace / space (and its terminals) without deleting disk folders. */
  "space.delete": {
    params: { spaceId?: string; spaceName?: string };
    result: { ok: true; closedTerminals: number };
  };
  "git.status": {
    params: { agent?: string; cwd?: string };
    result: GitStatusResult;
  };
  "git.diff": {
    params: { agent?: string; cwd?: string; path: string; staged?: boolean; commit?: string };
    result: GitDiffResult;
  };
  "git.log": {
    params: { agent?: string; cwd?: string; limit?: number };
    result: { commits: GitCommitEntry[] };
  };
  "git.stage": {
    params: { agent?: string; cwd?: string; paths: string[]; all?: boolean };
    result: { ok: true };
  };
  "git.unstage": {
    params: { agent?: string; cwd?: string; paths: string[]; all?: boolean };
    result: { ok: true };
  };
  "git.discard": {
    params: { agent?: string; cwd?: string; paths: string[]; untracked?: boolean };
    result: { ok: true };
  };
  "git.commit": {
    params: { agent?: string; cwd?: string; message: string };
    result: { hash: string; subject: string };
  };
  "git.checkout": {
    params: { agent?: string; cwd?: string; branch: string; create?: boolean };
    result: { branch: string };
  };
  "git.pull": {
    params: { agent?: string; cwd?: string };
    result: { summary: string };
  };
  "git.push": {
    params: { agent?: string; cwd?: string };
    result: { summary: string };
  };
  "tools.check": {
    params: Record<string, never>;
    result: { tools: HostTools; hostVersion: string };
  };
  "tools.update": {
    /** Omit mode for the existing explicit per-component update. Never send a fleet request to a host without tools.guard. */
    params: { targets?: HostToolId[]; waitMs?: number; mode?: GuardedUpdateMode; force?: boolean };
    result: ToolUpdateJobSnapshot;
  };
  "tools.updateStatus": {
    params: { jobId?: string };
    result: ToolUpdateJobSnapshot | null;
  };
  "tools.setAutoUpdate": {
    params: { autoInstall: boolean };
    result: {
      ok: boolean;
      autoInstall: boolean;
      autoCheck: boolean;
      managedInstall?: boolean;
      triggered?: boolean;
      message?: string;
      tools: HostTools;
    };
  };
  "files.readChunk": {
    params: { agent?: string; path: string; cwd?: string; offset?: number; length?: number };
    result: { path: string; size: number; mtime: number; offset: number; bytes: number; eof: boolean; mime: string; base64: string };
  };
  "portal.list": {
    params: { agent?: string; includeWindows?: boolean };
    result: { items: PortalItem[]; windows?: RemoteWindowInfo[]; capabilities: HostPortalCapabilities };
  };
  "portal.open": {
    params: { agent?: string; kind: PortalKind; target?: string; url?: string; windowId?: string; reveal?: boolean; title?: string };
    result: { item: PortalItem; ticket?: PortalFileTicket };
  };
  "portal.close": {
    params: { portalId: string };
    result: { ok: true };
  };
  "portal.frame": {
    params: { portalId: string; maxWidth?: number; quality?: number; showCursor?: boolean };
    result: { frame: PortalFramePayload | null; item: PortalItem | null };
  };
  "portal.input": {
    params: { portalId: string; input: PortalInputAction };
    result: { ok: true; url?: string; title?: string; clipboardText?: string };
  };
  "portal.fileTicket": {
    params: { agent?: string; path: string; cwd?: string; portalId?: string };
    result: PortalFileTicket;
  };
  "portal.dirList": {
    params: { portalId?: string; agent?: string; path: string; hidden?: boolean };
    result: { dirPath: string; parentDir: string | null; highlightName?: string; entries: FileEntry[]; truncated: boolean };
  };
  "portal.bundleHtml": {
    params: { agent?: string; path: string; cwd?: string; portalId?: string };
    result: { html: string; title: string };
  };
  "portal.observeCommand": {
    params: { agent: string; command: string };
    result: { ok: true };
  };
  "portal.egoSpaces": {
    params: { serverName?: string };
    result: { available: boolean; spaces: PortalEgoSpaceState[] };
  };
  /** Optional built-in AI Browser status (disabled by default via `plugins.aiBrowser`). */
  "browser.status": {
    params: {
      /** Opt-in lightweight preview thumbnails for authenticated UI Hubs (omitted by default for CLI/Agent calls). */
      includePreviews?: boolean;
    };
    result: {
      enabled: boolean;
      backend: "desktop" | "cdp" | "none";
      spaces: BrowserSpaceSummary[];
      activeSpaceId?: string;
      chromePath?: string;
      resident?: boolean;
      platform?: string;
    };
  };
  /** Optional built-in AI Browser actions (`plugins.aiBrowser` must be enabled). */
  "browser.act": {
    params: {
      spaceId?: string;
      page?: string;
      op: BrowserActOp;
      url?: string;
      target?: string;
      value?: string;
      /**
       * Structured `select` choice (newer hosts): each entry matches by value, visible label or index;
       * a bare string matches value or label. `[]` clears the selection. Older hosts ignore it and use `value`.
       */
      selectOptions?: Array<string | { value?: string; label?: string; index?: number }>;
      key?: string;
      deltaX?: number;
      deltaY?: number;
      label?: string;
      reason?: string;
      keep?: string[];
      /** When true on `op: "finish"`, flushes/records persistent profile state before closing and destroying AI tabs. */
      saveState?: boolean;
      /** Explicit post-task lifecycle disposition for `op: "finish"`. */
      disposition?: BrowserFinishDisposition;
      snapshotId?: string;
      scope?: "viewport" | "only_within_viewport" | "full_page" | "subtree";
      root?: string;
      diff?: boolean;
      maxChars?: number;
      /** Include structured `[Readable Content]` extraction in snapshot (defaults to true). */
      extractText?: boolean;
      /** Return a fresh compact snapshot right after scroll/click to cut round-trips. */
      snapshotAfter?: boolean;
      /** Optional max bytes / chars limit for `fetch` / `net_body` (overrides default 256 KiB cap). */
      maxBytes?: number;
      /** Optional local file path to save fetched body or network response body directly without truncation. */
      saveAs?: string;
      /** Bypass pointer-interception hit-test on `click` / `dblclick` / `fill`. */
      force?: boolean;
      expression?: string;
      /** When true on `op: "eval"`, runs as a non-blocking read-only probe without acquiring `withPageWriteLock`. */
      readOnly?: boolean;
      /** When true on `open`/`navigate`/`reload`/`back`/`forward`, returns as soon as the action starts without blocking on full page load/screenshot. */
      fastOpen?: boolean;
      /** Optional exact stage viewport (`width × height × dpr`) applied BEFORE first frame so opening a space never flashes at 1280×820. */
      viewport?: { width: number; height: number; dpr?: number };
      /**
       * Server-verified flag set ONLY by Relay when the owner explicitly instructed the assistant in
       * the current chat turn to take back control and click/operate the browser directly. Still
       * strictly refused if the live page contains a password, OTP, or CAPTCHA auth gate.
       */
      ownerDelegatedResume?: boolean;
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      cdpMethod?: string;
      cdpParams?: Record<string, unknown>;
      waitKind?: "url" | "selector" | "response" | "function" | "load" | "human" | "timeout";
      /** Lifecycle target for `waitKind: "load"` (`"domcontentloaded" | "load" | "networkidle"`). */
      loadState?: BrowserLoadState;
      /** Snapshot verbosity level (`"compact"` default vs `"locator"`). */
      detail?: "compact" | "locator";
      /** Authentication requirement when opening/navigating (`"optional"` default vs `"required"`). */
      auth?: "optional" | "required";
      /** Optional preview format/quality for `screenshot` (`"png"` default preserves lossless contract). */
      format?: "png" | "jpeg";
      quality?: number;
      /** Optional network list filters (`status` code / `hasPostData`). */
      status?: number;
      hasPostData?: boolean;
      /** Marks a handoff as private authentication/MFA (pauses spectator stream & body recording). */
      privateAuth?: boolean;
      timeoutMs?: number;
      includeBuffered?: boolean;
      includeBody?: boolean;
      requestId?: string;
      filter?: string;
      resourceTypes?: string[];
      limit?: number;
      tabAction?: "list" | "open" | "switch" | "close";
      files?: string[];
      accept?: boolean;
      promptText?: string;
      path?: string;
      fullPage?: boolean;
      /** Optional region clip for `screenshot` (in CSS pixels). */
      clip?: { x: number; y: number; width: number; height: number; scale?: number };
      expect?: {
        urlIncludes?: string;
        titleIncludes?: string;
        selector?: string;
        textIncludes?: string;
        notTextIncludes?: string;
        responseUrl?: string;
        status?: number;
      };
      cookies?: Array<{
        name: string;
        value: string;
        domain?: string;
        path?: string;
        url?: string;
        secure?: boolean;
        httpOnly?: boolean;
        sameSite?: "Strict" | "Lax" | "None";
        expires?: number;
        partitionKey?: {
          topLevelSite: string;
          hasCrossSiteAncestor?: boolean;
        };
      }>;
      x?: number;
      y?: number;
      toX?: number;
      toY?: number;
      /** Coordinate space for `(x, y)` / `(toX, toY)`: `"css"` (default CSS viewport px) or `"norm1000"` (`0..1000` normalized to viewport). */
      coordSpace?: "css" | "norm1000";
      /** Mouse button for `click` / `dblclick` / `drag` / `mouse_down` / `mouse_up` (defaults to `"left"`). */
      button?: "left" | "right" | "middle";
      /** Sustained key/mouse press duration in milliseconds (bounded safely; auto-releases on finish/abort). */
      holdMs?: number;
      /** Simultaneous multi-key chord hold list for `op: "press"` with `holdMs` (e.g. `["Shift", "w"]`). */
      keys?: string[];
      /** Smooth interpolation step count for `op: "drag"` (defaults to 8). */
      steps?: number;
      /** Smooth drag duration in milliseconds for `op: "drag"` (e.g. camera pan / slider swipe). */
      durationMs?: number;
      /** Optional Relay trace ID for end-to-end Relay → Hostd → Desktop telemetry correlation. */
      traceId?: string;
      /** Optional long-horizon Goal ID for end-to-end telemetry correlation. */
      goalId?: string;
      agentKey?: string;
      /** Caller role: `"user"` for direct human UI toolbar actions, `"agent"` (default) for automated callers. */
      actor?: "agent" | "user";
      /** Retryable idempotency key for explicit space creation (same agent + createKey returns the same space). */
      createKey?: string;
      /** Explicitly create a fresh dedicated space instead of reusing an existing active space. */
      explicitCreate?: boolean;
      /** Background task flag: allocates an isolated space on open and preserves any active foreground space's default focus. */
      background?: boolean;
      /** Profile isolation mode when opening a space (`"persistent"` default or `"ephemeral"` isolated context). */
      profileMode?: "persistent" | "ephemeral";
      /** Optional named profile identifier attached to the space. */
      profileId?: string;
      /** Optional expected space revision for optimistic write-lease enforcement. */
      expectedRevision?: number;
      /** Optional label describing cookie source (e.g. `"Google Chrome"`), reflected on space `profileLabel`. */
      sourceLabel?: string;
      /** Declarative multi-step actions list for `op: "batch"` (1..16 ops executed in one RPC with auto-settle). */
      actions?: Array<Record<string, unknown>>;
      /** Stop batch execution on first failed step (default true). */
      stopOnError?: boolean;
      /** Draw 1px outer bounding outline on `op: "visual_tags"` Set-of-Mark landmarks (boosts small-target accuracy). */
      outline?: boolean;
      /** Optional prior frame SHA-256 digest for `op: "visual_diff"` change comparison. */
      baselineDigest?: string;
    };
    result: {
      ok: boolean;
      spaceId: string;
      page: string;
      targetId?: string;
      portalId?: string;
      url?: string;
      title?: string;
      ownership: BrowserSpaceOwnership;
      handoffReason?: string;
      revision?: number;
      documentGeneration?: number;
      profileId?: string;
      profileLabel?: string;
      authState?: BrowserSpaceAuthState;
      snapshot?: string;
      snapshotId?: string;
      omittedCount?: number;
      totalBuffered?: number;
      truncated?: boolean;
      timeline?: BrowserTimelineEntry[];
      popups?: Array<{ label: string; targetId: string; url: string }>;
      dialog?: { type: string; message: string; defaultPrompt?: string };
      value?: unknown;
      response?: {
        ok: boolean;
        status: number;
        statusText: string;
        url: string;
        headers: Record<string, string>;
        body: string;
        truncated?: boolean;
        savedPath?: string;
        fromCache?: boolean;
        requestId?: string;
        json?: unknown;
      };
      requests?: BrowserNetworkEntry[];
      networkBody?: BrowserNetworkBodyResult;
      screenshotPath?: string;
      screenshotBase64?: string;
      verified?: { satisfied: boolean; reason: string; actual?: Record<string, unknown> };
      tabs?: BrowserSpacePageSummary[];
      /** Active browser spaces overview returned by read-only `op: "spaces"`. */
      spaces?: BrowserSpaceOverviewEntry[];
      /** Persistence receipt returned by `op: "finish"` when `saveState: true` or `disposition: "save_and_close"`. */
      savedState?: BrowserSavedStateReceipt;
      /** True when `op: "finish"` tore down and destroyed the browser space completely. */
      spaceDestroyed?: boolean;
      doctor?: Record<string, unknown>;
      cursor?: BrowserCursorOverlay;
      ambiguousCandidates?: Array<{ ref?: string; role: string; label: string; selectorHint?: string }>;
      applied?: number;
      rejected?: number;
      domains?: number;
      code?: string;
      note?: string;
      /** Per-step execution receipts returned for `op: "batch"`. */
      batchResults?: Array<{
        index: number;
        op: string;
        ok: boolean;
        code?: string;
        note?: string;
        url?: string;
      }>;
      /** Pure-pixel Set-of-Mark visual tags returned by `op: "visual_tags"` (0..1000 normalized coordinates). */
      visualTags?: Array<{
        id: number;
        x: number;
        y: number;
        width: number;
        height: number;
        cx: number;
        cy: number;
      }>;
      /** RGB555 visual evidence diff summary returned by `op: "visual_diff"` / post-action verification. */
      visualDiff?: {
        changed: boolean;
        relevant: boolean;
        bodyChanged: boolean;
        targetChanged: boolean;
        changedRatio: number;
        digest: string;
        baselineDigest?: string;
      };
      /** Current CSS viewport dimensions reported so callers never guess coordinate bounds. */
      viewport?: { width: number; height: number };
      /** Resolved CSS pixel coordinates after optional `norm1000` mapping, plus out-of-bounds diagnostic. */
      resolvedPoint?: {
        x: number;
        y: number;
        coordSpace: "css" | "norm1000";
        outOfBounds?: boolean;
      };
    };
  };
  /** Multi-step AI Browser script execution (parity with `ego-browser nodejs`). */
  "browser.run": {
    params: {
      script: string;
      spaceId?: string;
      timeoutMs?: number;
      agentKey?: string;
      createKey?: string;
      profileMode?: "persistent" | "ephemeral";
      profileId?: string;
      /** Script action error contract: `"v1"` legacy return-based or `"v2"` fail-fast strict ActionError throws. */
      scriptApi?: "v1" | "v2";
      /** Optional host-side auth readiness requirement before first navigation. */
      auth?: "optional" | "required";
      /** Relay-verified owner delegation permitting controlled resume from handoff/user state (still gated by detectAuthGate). */
      ownerDelegatedResume?: boolean;
    };
    result: {
      ok: boolean;
      stdout: string;
      stderr: string;
      result?: unknown;
      spaceId?: string;
      portalId?: string;
      durationMs: number;
      timedOut?: boolean;
      error?: string;
      errorCode?: string;
      scriptApi?: "v1" | "v2";
      authState?: BrowserSpaceAuthState;
    };
  };
  /** Built-in AI Browser CDP network inspection (`list`, `body`, `clear`). */
  "browser.net": {
    params: {
      spaceId?: string;
      page?: string;
      action: "list" | "body" | "clear";
      requestId?: string;
      filter?: string;
      resourceTypes?: string[];
      limit?: number;
      maxBytes?: number;
      saveAs?: string;
    };
    result: {
      spaceId: string;
      page: string;
      requests?: BrowserNetworkEntry[];
      body?: BrowserNetworkBodyResult;
      total?: number;
    };
  };
  /** Optional Computer Use (powered by Daily-AC/opencu, MIT) runtime status & sessions. */
  "cu.status": {
    params: Record<string, never> | { includeDevices?: boolean };
    result: {
      enabled: boolean;
      installed: boolean;
      desktopReady?: boolean;
      androidReady?: boolean;
      runtimeMode?: ComputerUseRuntimeMode;
      platform: ComputerUsePlatform;
      arch: string;
      supported: boolean;
      backgroundControlSupported: boolean;
      agentDesktopSupported: boolean;
      androidAdbAvailable: boolean;
      version?: string;
      latestVersion?: string; updateAvailable?: boolean; autoUpdateEnabled?: boolean;
      installPath?: string;
      source?: "managed" | "system" | "none";
      upstream: ComputerUseUpstreamInfo;
      sessions: ComputerUseSessionSummary[];
      devices?: ComputerUseDeviceSummary[];
      note?: string;
    };
  };
  /** Run diagnostics (permissions, OS support, virtual desktop setup, ADB devices) for Computer Use. */
  "cu.doctor": {
    params: { target?: string };
    result: {
      ok: boolean; enabled: boolean; installed: boolean;
      platform: ComputerUsePlatform; arch: string;
      runtimeMode?: ComputerUseRuntimeMode; latestVersion?: string; updateAvailable?: boolean; autoUpdateEnabled?: boolean;
      upstream: ComputerUseUpstreamInfo;
      checks: Array<{ id: string; label: string; status: "ok" | "warn" | "error"; detail: string; fix?: string }>;
    };
  };
  /** Install or upgrade the pinned Daily-AC/opencu runtime on demand (actor="user" only). */
  "cu.install": {
    params: {
      version?: string;
      force?: boolean;
      includeAndroid?: boolean;
      actor: "user";
    };
    result: {
      ok: boolean;
      version: string;
      installPath: string;
      source: "managed";
      sha256?: string;
      mirror?: string;
      androidReady?: boolean;
      upstream: ComputerUseUpstreamInfo;
      doctor?: RpcMethods["cu.doctor"]["result"];
      needsSetup?: boolean;
      note?: string;
    };
  };
  /** Run platform-specific OpenCU setup & permission authorization guidance (actor="user" only). */
  "cu.setup": {
    params: {
      target?: string;
      action?: "all" | "accessibility" | "screen_recording" | "reveal_app" | "agent_desktop";
      openSettings?: boolean;
      actor: "user";
    };
    result: {
      ok: boolean;
      installed: boolean;
      needsSetup: boolean;
      platform: ComputerUsePlatform;
      arch: string;
      openedSettings: string[];
      appPath?: string;
      command?: string;
      stdout?: string;
      stderr?: string;
      doctor: RpcMethods["cu.doctor"]["result"];
      note: string;
    };
  };
  /** Toggle plugins.computerUse on a target host from an authenticated viewer (actor="user" only). */
  "cu.setEnabled": {
    params: {
      enabled: boolean;
      actor: "user";
    };
    result: {
      ok: boolean;
      enabled: boolean;
    };
  };
  /** List controllable local host + connected Android 14+ (API 34+) ADB targets. */
  "cu.devices": {
    params: Record<string, never>;
    result: {
      host: ComputerUseDeviceSummary;
      android: ComputerUseDeviceSummary[];
    };
  };
  /** Execute a Computer Use tool call against the host desktop or an attached Android device. */
  "cu.act": {
    params: {
      tool: string;
      args?: Record<string, unknown>;
      target?: string;
      sessionId?: string;
      agentKey?: string;
      actor?: "agent" | "user";
      timeoutMs?: number;
      /** Relay-verified owner delegation permitting controlled resume from handoff/user state (never bypasses STOPPED_BY_PERSON). */
      ownerDelegatedResume?: boolean;
    };
    result: {
      ok: boolean;
      sessionId: string;
      portalId?: string;
      platform: ComputerUsePlatform;
      mode: ComputerUseMode;
      ownership: ComputerUseOwnership;
      tool: string;
      content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
      meta?: Record<string, unknown>;
      isError?: boolean;
      errorCode?: string;
      errorMessage?: string;
      screenshotBase64?: string;
      cursor?: BrowserCursorOverlay;
      durationMs: number;
    };
  };
  /** Human takeover of an active Computer Use session (pauses agent mutations without tearing down virtual desktop). */
  "cu.takeover": {
    params: { sessionId: string; actor: "user" };
    result: { ok: boolean; sessionId: string; ownership: ComputerUseOwnership; portalId?: string };
  };
  /** Hand control back to AI after human takeover (forces fresh observation before next action). */
  "cu.resume": {
    params: { sessionId: string; actor: "user" };
    result: { ok: boolean; sessionId: string; ownership: ComputerUseOwnership; portalId?: string };
  };
  /** Hard human emergency stop of a Computer Use session (latches stoppedByPerson and closes engine cleanly). */
  "cu.stop": {
    params: { sessionId?: string; all?: boolean; reason?: string; actor: "user" };
    result: { ok: boolean; stoppedSessions: string[]; ownership: ComputerUseOwnership };
  };
  /** Inspect `hrp` CLI reachability, detected coding-agent harnesses, and dynamic Skill index readiness. */
  "skill.status": {
    params: Record<string, never>;
    result: HrpSkillStatusReport;
  };
  /** Explicitly install or refresh the `hrp` dynamic index Skill across detected harnesses (skips hand-written custom skills). */
  "skill.install": {
    params: { harness?: string; actor?: "user" };
    result: HrpSkillInstallResult;
  };
  /** Discover installed ACP-capable agent harnesses on a host computer (ACP dual-mode). */
  "acp.harnesses": {
    params: { refresh?: boolean };
    result: {
      harnesses: AcpHarnessInfoView[];
    };
  };
  /** List available models reported by an ACP harness on a host computer. */
  "acp.models": {
    params: { harness: string; refresh?: boolean };
    result: {
      harness: string;
      models: AcpModelOptionView[];
      error?: string;
    };
  };
  /** Run one personal-assistant prompt turn through an ACP harness with ordered multi-model/harness fallback. */
  "acp.prompt": {
    params: {
      sessionKey: string;
      prompt: string;
      system?: string;
      harness: string;
      model?: string;
      effort?: string;
      fallbacks?: AcpFallbackCandidate[];
      /** Explicitly allow Relay Model Mode fallback when all local ACP candidates fail for retryable reasons. */
      fallbackToRelayModel?: boolean;
      /** Optional screenshot/image blocks forwarded natively when supported by the target harness. */
      images?: AcpPromptImageBlock[];
      permissionMode?: AcpPermissionMode;
      /** When true, Relay owns the tool loop (Relay Tool Bridge); disable native harness tools (e.g. Bash/Grep/Read). */
      disableNativeTools?: boolean;
      /** When true (e.g. immediately after explicit engine/model switch), clear stale cooldown for the primary candidate before attempting. */
      clearCooldown?: boolean;
      /** When true (e.g. after structured context handoff compression), evict any auto-resumed session and open a fresh session/new. */
      forceNewSession?: boolean;
      cwd?: string;
      timeoutMs?: number;
      /** Optional stream token; when present, hostd pushes incremental `acp_stream` frames during execution. */
      streamId?: string;
    };
    result: {
      ok: boolean;
      text: string;
      reason?: string;
      permission?: { toolCallId: string; kind?: string; title?: string; status?: string };
      usedHarness?: string;
      usedModel?: string;
      fellBack?: boolean;
      fallbackReason?: string;
      /** True when hostd rotated an oversized or handoff-requested ACP session into a fresh session/new. */
      sessionRotated?: boolean;
      /** Machine-readable reason when `sessionRotated` is true (e.g. `relay_handoff` or `session_budget_exceeded`). */
      sessionRotationReason?: string;
      /** True when all local ACP candidates are unavailable and relay should fall back to Model Mode. */
      fallbackToModelMode?: boolean;
      steps?: string[];
      error?: string;
    };
  };
  /** Cancel an in-flight ACP prompt turn on a host computer. */
  "acp.cancel": {
    params: { sessionKey: string };
    result: { ok: boolean };
  };
  /** Execute a fast 2-parameter action chain (`goal` + caller-authored `actions`) on desktop or browser. */
  "actionChain.run": {
    params: ActionChainRunParams;
    result: ActionChainRunResult;
  };
  /** Cancel an in-flight action chain run (or all active runs on this host when `runId` is omitted). */
  "actionChain.cancel": {
    params: { runId?: string };
    result: { ok: boolean; cancelled: number };
  };
  /** Discover ready decision models & local auth sources (OMP, Pi, Google Gemini Decision 2, local SystemOne) on a host. */
  "actionChain.discover": {
    params: { probeLocal?: boolean };
    result: ActionChainDiscoverResult;
  };
  /** Non-intrusive live connectivity & latency probe against a decision backend from a host. */
  "actionChain.probe": {
    params: ActionChainProbeParams;
    result: ActionChainProbeResult;
  };
  /** List crash-interrupted tracked agents, live sessions, & stopped Uniflo root sessions for fast `/resume` & recovery. */
  "restore.list": {
    params: RestoreListParams;
    result: RestoreListResult;
  };
  /** Read this computer's crash/reboot auto-recovery & auto-continuation policy. */
  "restore.settings.get": {
    params: Record<string, never>;
    result: RestoreSettingsState;
  };
  /** Update and persist this computer's crash/reboot auto-recovery & auto-continuation policy. */
  "restore.settings.set": {
    params: {
      autoResume?: boolean;
      autoResumeMode?: AutoResumeMode;
      autoContinueOnRestart?: boolean;
    };
    result: RestoreSettingsState;
  };
  /** One-click resume a lost tracked agent (in-place shell or new kept terminal) or a stopped Uniflo session. */
  "restore.resume": {
    params: {
      id?: string;
      address?: string;
      sessionKey?: string;
      space?: string;
      /** Current instance terminal address when invoked via `/resume` from an active instance. */
      targetAddress?: string;
      /** When true, resume in-place in `targetAddress` (if bare shell) or replace idle `targetAddress` after spawn succeeds. */
      replaceTarget?: boolean;
      all?: boolean;
    };
    result: RestoreResumeResult;
  };
  /** Dismiss a tracked lost session from the recovery banner without launching it. */
  "restore.dismiss": {
    params: { id?: string; ids?: string[]; address?: string; sessionKey?: string; all?: boolean };
    result: { ok: true; dismissed: number };
  };
  /** Route a message to a viewed subagent / swarm worker (direct Uniflo watchdog delivery or coordinator relay). */
  "subagent.send": {
    params: { agent: string; sub: string; text: string; rosterName?: string; subLabel?: string };
    result: {
      ok: true;
      delivery: "direct" | "coordinator_relay";
      targetLabel: string;
      queued?: boolean;
      queueId?: string;
    };
  };
  /** Rewind or cleanly reset-and-replay an idle agent conversation checkpoint per harness capability. */
  "session.rewind": {
    params: {
      agent: string;
      mode: RewindMode;
      agyVersion?: string;
      messageText?: string;
      targetEventId?: string;
      /** Optional step count (`1..50`) for harnesses supporting `/undo N` (e.g. Hermes). */
      undoSteps?: number;
    };
    result: {
      ok: true;
      mode: RewindMode;
      capability: RewindCapability;
      command?: string;
      restoredText?: string;
      boundaryTs?: number;
      panelState?: "none" | "interactive_open";
    };
  };
  "assistant.service.list": { params: AssistantServiceListParams; result: AssistantServiceListResult };
  "assistant.service.register": { params: AssistantServiceRegisterParams; result: AssistantServiceRegisterResult };
  "assistant.service.restart": { params: AssistantServiceIdParams; result: AssistantServiceActionResult };
  "assistant.service.logs": { params: AssistantServiceLogsParams; result: AssistantServiceLogsResult };
  "assistant.service.stop": { params: AssistantServiceIdParams; result: AssistantServiceActionResult };
}

export type BrowserSpaceOwnership = "user" | "agentWorking" | "agentHandoff";
export type BrowserSpaceAuthState = "anonymous" | "opening" | "ready" | "needs_human" | "denied";
export type BrowserLoadState = "domcontentloaded" | "load" | "networkidle";

export interface BrowserTimelineNetworkItem {
  method: string;
  url: string;
  status?: number;
  durationMs?: number;
  failed?: boolean;
  resourceType?: string;
}

export interface BrowserTimelineEntry {
  actionId: string;
  op: string;
  page: string;
  pageEpoch: number;
  startedAt: number;
  durationMs: number;
  ok: boolean;
  code?: string;
  error?: string;
  target?: string;
  url?: string;
  frameSeq?: number;
  ownership: BrowserSpaceOwnership;
  networkCount: number;
  networkFailedCount: number;
  networkSample: BrowserTimelineNetworkItem[];
  consoleErrors: string[];
}

export type BrowserFinishDisposition = "destroy" | "keep_for_user" | "save_and_close";

export interface BrowserSpaceOverviewEntry {
  spaceId: string;
  name: string;
  domain: string;
  url: string;
  title: string;
  ownership: BrowserSpaceOwnership;
  profileMode: "persistent" | "ephemeral";
  profileId: string;
  authState?: BrowserSpaceAuthState;
  pageCount: number;
  idleMs: number;
  createdAt: number;
}

export interface BrowserSavedStateReceipt {
  domain: string;
  url: string;
  title: string;
  profileId: string;
  cookiesPersisted: boolean;
  savedAt: number;
}

export type BrowserActOp =
  | "spaces"
  | "open"
  | "navigate"
  | "back"
  | "forward"
  | "reload"
  | "snapshot"
  | "describe"
  | "timeline"
  | "click"
  | "dblclick"
  | "hover"
  | "fill"
  | "type"
  | "select"
  | "press"
  | "scroll"
  | "drag"
  | "upload"
  | "dialog"
  | "wait"
  | "verify"
  | "eval"
  | "fetch"
  | "cdp"
  | "screenshot"
  | "tabs"
  | "net_list"
  | "net_body"
  | "net_wait"
  | "net_clear"
  | "handoff"
  | "takeover"
  | "resume"
  | "finish"
  | "popout"
  | "import_cookies"
  | "doctor"
  | "batch"
  | "visual_tags"
  | "visual_diff"
  | "key_down"
  | "key_up"
  | "mouse_down"
  | "mouse_up"
  | "mouse_move";

export interface BrowserCursorOverlay {
  x: number;
  y: number;
  fromX?: number;
  fromY?: number;
  viewportW: number;
  viewportH: number;
  box?: { x: number; y: number; width: number; height: number };
  label?: string;
  op?: string;
  at: number;
}

export interface BrowserNetworkEntry {
  requestId: string;
  seq: number;
  method: string;
  url: string;
  resourceType?: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  startedAt: number;
  durationMs?: number;
  encodedDataLength?: number;
  fromCache?: boolean;
  failed?: boolean;
  errorText?: string;
  completed: boolean;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  postData?: string;
}

export interface BrowserNetworkBodyResult {
  requestId: string;
  url: string;
  status?: number;
  mimeType?: string;
  base64Encoded: boolean;
  body: string;
  truncated?: boolean;
  savedPath?: string;
  json?: unknown;
}

export type ComputerUsePlatform = "macos" | "windows" | "linux" | "android";
export type ComputerUseRuntimeMode = "pure-swift" | "node" | "native";
export type ComputerUseMode = "background" | "foreground" | "agent-desktop";
export type ComputerUseOwnership = "agentWorking" | "agentHandoff" | "user" | "stoppedByPerson";

export interface ComputerUseUpstreamInfo {
  name: string;
  author: string;
  repoUrl: string;
  license: string;
  version: string;
}

export interface ComputerUseDeviceSummary {
  id: string;
  kind: "host" | "android";
  label: string;
  platform: ComputerUsePlatform;
  arch?: string;
  serial?: string;
  apiLevel?: number;
  online: boolean;
  supported: boolean;
  backgroundControl: boolean;
  agentDesktop: boolean;
  note?: string;
}

export interface ComputerUseSessionSummary {
  sessionId: string;
  portalId?: string;
  target: string;
  platform: ComputerUsePlatform;
  mode: ComputerUseMode;
  ownership: ComputerUseOwnership;
  agentKey?: string;
  targetApp?: string;
  windowId?: string;
  displayId?: string;
  androidSerial?: string;
  statusText?: string;
  handoffReason?: string;
  stopCode?: "STOPPED_BY_PERSON" | "USER_STOPPED";
  createdAt: number;
  updatedAt: number;
}

export interface PortalComputerUseState {
  sessionId: string;
  platform: ComputerUsePlatform;
  mode: ComputerUseMode;
  ownership: ComputerUseOwnership;
  targetApp?: string;
  windowId?: string;
  displayId?: string;
  androidSerial?: string;
  statusText?: string;
  handoffReason?: string;
  stopCode?: "STOPPED_BY_PERSON" | "USER_STOPPED";
  consentPending?: {
    app: string;
    windowTitle?: string;
    requiresMove: boolean;
    expiresAt: number;
  };
  cursor?: BrowserCursorOverlay;
  upstreamVersion?: string;
  upstreamRepoUrl?: string;
}

export interface BrowserSpacePageSummary {
  label: string;
  pageId?: string;
  title: string;
  url: string;
  origin?: string;
  active?: boolean;
  targetId?: string;
  portalId?: string;
  openedBy?: "agent" | "user" | "popup";
  networkCount?: number;
  canGoBack?: boolean;
  canGoForward?: boolean;
  snapshotId?: string;
  documentGeneration?: number;
}

export interface BrowserSpaceSummary {
  id: string;
  name: string;
  kind: "user" | "ai";
  ownership: BrowserSpaceOwnership;
  statusText?: string;
  handoffReason?: string;
  activePage?: string;
  portalId?: string;
  hostId?: string;
  profileId?: string;
  profileLabel?: string;
  authState?: BrowserSpaceAuthState;
  authBlackout?: boolean;
  ownerAgentId?: string;
  revision?: number;
  previewDataUrl?: string;
  networkCount?: number;
  cursor?: BrowserCursorOverlay;
  headed?: boolean;
  createdAt?: number;
  updatedAt?: number;
  pages: BrowserSpacePageSummary[];
}

export type HostToolId = "app" | "herdr" | "hc" | "uniflo" | "hostd";
export type GuardedUpdateMode = "fleet" | "automatic";
/** Public projection of the supervisor ticket. No process, device or filesystem identifiers. */
export interface HostdUpdateReceipt {
  id: string;
  fromVersion: string;
  toVersion: string;
  status: "armed" | "healthy" | "deferred" | "rolled_back" | "failed" | "superseded";
  /** The old release is selected on disk. A busy replacement must drain before rollback. */
  rollbackPending?: boolean;
}
export interface ToolUpdateGuard {
  /** Effective per-computer policy. A viewer cannot enable this via tools.update. */
  autoInstall: boolean;
  /** False when hostd runs from a git checkout/unmanaged directory and cannot self-upgrade automatically. */
  managedInstall?: boolean;
  /** Verified on disk for next launch. This does not change a running daemon's version. */
  staged: Partial<Record<"hc" | "uniflo", string>>;
  /** Busy targets retained by this host for the next idle pass. */
  deferred: HostToolId[];
  /** Specific live reasons currently blocking idle updates (e.g. "agent:working", "control_rpc:browser.act"). */
  busyReasons?: string[];
  /** Last handoff for this installation. Only a matching healthy receipt confirms a restart. */
  hostd?: HostdUpdateReceipt;
}

export interface ToolUpdateItemResult {
  id: HostToolId;
  ok: boolean;
  status: "updated" | "up_to_date" | "restarting" | "staged" | "deferred" | "failed";
  /** Matches the supervisor receipt across process replacement. */
  handoffId?: string;
  fromVersion?: string;
  toVersion?: string;
  message: string;
}

export interface ToolUpdateJobSnapshot {
  jobId: string;
  /** Reserved by the host as soon as hostd joins. Survives a lost final job response. */
  handoffId?: string;
  running: boolean;
  targets: HostToolId[];
  completed: ToolUpdateItemResult[];
  current?: HostToolId;
  /** Optional human-readable live step message for the currently running target (e.g. downloading/verifying). */
  currentMessage?: string;
  tools: HostTools;
  hostVersion: string;
  startedAt: number;
  finishedAt?: number;
}

export type PortalKind = "file" | "html" | "reveal" | "browser" | "window";

export type PortalDisplaySession =
  | "macos"
  | "win32"
  | "x11"
  | "wayland-wlroots"
  | "wayland-kde"
  | "wayland-gnome"
  | "wayland-other"
  | "headless";

export interface HostPortalCapabilities {
  platform: string;
  sessionType: PortalDisplaySession;
  desktopEnv?: string;
  canListWindows: boolean;
  canCaptureWindow: boolean;
  canCaptureScreen: boolean;
  canInjectInput: boolean;
  hasCdpBrowser: boolean;
  directPort?: number | null;
  /** macOS Accessibility permission prompt (darwin only). */
  inputPermissionNote?: string;
  /** Structured explanation when remote OS input injection is unavailable (e.g. missing Linux xdotool/ydotool). */
  inputUnavailableReason?: string;
  /** Copyable host install command when an OS input dependency is missing (e.g. `sudo apt install -y xdotool`). */
  inputInstallCommand?: string;
  notes?: string[];
}

export type PortalCapabilities = HostPortalCapabilities;

/** Status badge label shown across Mobile & Desktop when the host lacks OS input injection tools. */
export const PORTAL_VIEW_ONLY_MISSING_INPUT_BADGE = "仅查看（缺少输入组件）";

/** Default install command suggested for Linux X11 hosts missing `xdotool`. */
export const PORTAL_LINUX_X11_INSTALL_CMD = "sudo apt install -y xdotool";

/** Default install command suggested for Linux Wayland hosts missing `ydotool`. */
export const PORTAL_LINUX_WAYLAND_INSTALL_CMD = "sudo apt install -y ydotool";

export type PortalInputBannerState =
  | { kind: "none" }
  | {
      kind: "macos_accessibility";
      message: string;
      showAuthorizeButton: true;
      viewOnlyBadge: false;
    }
  | {
      kind: "missing_input_component";
      message: string;
      installCommand: string | null;
      showAuthorizeButton: false;
      viewOnlyBadge: true;
      badgeLabel: string;
    };

/**
 * Classifies host portal input capabilities for Mobile & Desktop UI banners.
 * Strictly scopes macOS Accessibility authorization prompts to darwin/macos hosts so Linux hosts
 * lacking `xdotool`/`ydotool` never display a bogus macOS "授权" button and instead render a
 * view-only degradation banner with a copyable install command.
 */
export function resolvePortalInputBanner(caps?: HostPortalCapabilities | null): PortalInputBannerState {
  if (!caps) return { kind: "none" };
  const isMac = caps.platform === "darwin" || caps.sessionType === "macos";
  if (isMac && caps.inputPermissionNote) {
    return {
      kind: "macos_accessibility",
      message: caps.inputPermissionNote,
      showAuthorizeButton: true,
      viewOnlyBadge: false,
    };
  }
  if (caps.canInjectInput === false) {
    const fallbackNote =
      caps.notes?.find((n) => /xdotool|ydotool|输入|headless/i.test(n)) ??
      caps.notes?.[0] ??
      "当前宿主机缺少远程输入注入组件，当前仅支持查看画面";
    const message = caps.inputUnavailableReason?.trim() || fallbackNote;
    const installCommand =
      caps.inputInstallCommand?.trim() ||
      (caps.sessionType === "x11"
        ? PORTAL_LINUX_X11_INSTALL_CMD
        : caps.sessionType.startsWith("wayland")
          ? PORTAL_LINUX_WAYLAND_INSTALL_CMD
          : null);
    return {
      kind: "missing_input_component",
      message,
      installCommand,
      showAuthorizeButton: false,
      viewOnlyBadge: true,
      badgeLabel: PORTAL_VIEW_ONLY_MISSING_INPUT_BADGE,
    };
  }
  return { kind: "none" };
}

export interface RemoteWindowInfo {
  id: string;
  appName: string;
  bundleId?: string;
  title: string;
  bounds?: { x: number; y: number; width: number; height: number };
  pid?: number;
  isScreen?: boolean;
  displayIndex?: number;
  scaleFactor?: number;
}

export type EgoSpacePhase = "running" | "handoff" | "user" | "finished" | "idle";

export interface PortalEgoSpaceState {
  /** A managed page can be viewed without forwarding input or capturing the whole desktop. */
  pagePreview?: boolean;
  spaceId?: number;
  spaceName: string;
  ownership?: string;
  phase: EgoSpacePhase;
  pageLabel?: string;
  activeTabTitle?: string;
  tabCount?: number;
  lastAction?: string;
  serverName?: string;
  profileName?: string;
}

export interface PortalAiBrowserPage {
  label: string;
  title: string;
  url: string;
  active: boolean;
}

export interface PortalItem {
  id: string;
  hostId: string;
  agentKey?: string;
  terminalId?: string;
  kind: PortalKind;
  title: string;
  subtitle?: string;
  targetPath?: string;
  parentDir?: string;
  highlightName?: string;
  url?: string;
  windowId?: string;
  egoSpace?: PortalEgoSpaceState;
  aiBrowserSpaceId?: string;
  aiBrowserPageLabel?: string;
  aiBrowserOwnership?: BrowserSpaceOwnership;
  aiBrowserStatusText?: string;
  aiBrowserNetworkCount?: number;
  aiBrowserCursor?: BrowserCursorOverlay;
  /** Monotonic timestamp stamped on genuine AI browser open/action/cursor transitions (excludes background network/frame churn). */
  aiBrowserLastActionAt?: number;
  aiBrowserPages?: PortalAiBrowserPage[];
  /** Optional Computer Use (Daily-AC/opencu, MIT) live state attached to a window/display portal. */
  computerUse?: PortalComputerUseState;
  mime?: string;
  size?: number;
  width?: number;
  height?: number;
  /** Canonical logical window width in points (decoupled from encoded frame pixels). */
  logicalWidth?: number;
  /** Canonical logical window height in points (decoupled from encoded frame pixels). */
  logicalHeight?: number;
  /** Backing scale factor (e.g. 2 on macOS Retina) for logical <-> pixel mapping. */
  displayScale?: number;
  /** Monotonic geometry generation bumped whenever window identity or logical bounds change. */
  geometryEpoch?: number;
  /** Monotonic control generation bumped on takeover/resume/stop/window-rebind to fence stale inputs. */
  controlEpoch?: number;
  canInteract: boolean;
  streamError?: string;
  transportHint?: "p2p" | "relay";
  createdAt: number;
  updatedAt: number;
}

export interface PortalFileTicket {
  token: string;
  entryPath: string;
  port: number | null;
  addrs: string[];
  expiresAt: number;
  mime: string;
  size: number;
  isDir: boolean;
}

export type PortalFrameTransport = DirectTransportRouteKind | "relay";

export interface PortalFramePayload {
  portalId: string;
  seq: number;
  mime: "image/jpeg" | "image/png" | "image/webp" | "video/h264" | "video/hevc";
  data: string;
  /** Optional raw binary image or video access unit payload attached client-side for zero-copy decoding. */
  rawBytes?: Uint8Array;
  /** Actual encoded byte length of the frame. */
  byteLength?: number;
  /** Actual transport path that delivered this frame. */
  transport?: PortalFrameTransport;
  /** Additive video codec hint when `mime` is `video/h264` or `video/hevc`. */
  codec?: "jpeg" | "png" | "webp" | "h264" | "hevc";
  /** True for IDR / IRAP keyframes and independent image frames. */
  keyframe?: boolean;
  /** Bitstream framing format (`annexb` | `avcc` | `hvcc` | `image`). */
  streamFormat?: "image" | "annexb" | "avcc" | "hvcc";
  /** Monotonic capture timestamp in microseconds for G2G latency measurement. */
  captureUs?: number;
  /** Optional encoder QP hint (`<= 22` during Post-IDR / Post-Motion text sharpening passes). */
  qpHint?: number;
  /** Refinement pass index (`0` normal, `1..2` low-QP text sharpening pass). */
  refinementPass?: number;
  width: number;
  height: number;
  /** Canonical logical window width in points (prevents 1x/2x stage zoom oscillation). */
  logicalWidth?: number;
  /** Canonical logical window height in points (prevents 1x/2x stage zoom oscillation). */
  logicalHeight?: number;
  /** Backing scale factor (e.g. 2 on macOS Retina). */
  displayScale?: number;
  /** Geometry epoch matching the producing window/session state. */
  geometryEpoch?: number;
  url?: string;
  title?: string;
  canGoBack?: boolean;
  canGoForward?: boolean;
  cursorX?: number;
  cursorY?: number;
  cursorVisible?: boolean;
  captureMs?: number;
  at: number;
}

/** hostd sends one probe with the latest pending frame per heartbeat when feedback is missing. */
export const PORTAL_HEARTBEAT_MS = 400;

// Only cumulative frame receipts can be superseded. Reserve half a probe period
// on short paths for the next ACK to reach hostd, and allow the full period on
// longer paths. Choose by the actual RPC route, which may have changed since RX.
export function portalFrameAckBudgetMs(method: RpcMethod, params: unknown, route: PortalFrameTransport): number | null {
  if (method !== "portal.input") return null;
  const input = (params as RpcParams<"portal.input"> | null)?.input;
  if (input?.type !== "ack" || !Number.isSafeInteger(input.seq) || input.seq <= 0) return null;
  return route === "lan-p2p" || route === "local" ? PORTAL_HEARTBEAT_MS / 2 : PORTAL_HEARTBEAT_MS;
}

// A quiet stream can lose the final image even when the control channel stays
// healthy. Retry once per subsequent idle signal, with two retries for a lost
// response. Repeated heartbeats for the same sequence never start a poll loop.
const PORTAL_REPAIR_ATTEMPTS = 3;
export class PortalFrameProgress {
  private received = -1;
  private target = -1;
  private attempts = 0;

  accept(seq: number): boolean {
    if (!Number.isSafeInteger(seq) || seq <= this.received) return false;
    this.received = seq;
    return true;
  }

  requestRepair(lastSentSeq?: number): boolean {
    if (lastSentSeq === undefined || !Number.isSafeInteger(lastSentSeq) || lastSentSeq <= 0 ||
        lastSentSeq <= this.received || lastSentSeq < this.target) return false;
    if (lastSentSeq !== this.target) {
      this.target = lastSentSeq;
      this.attempts = 0;
    }
    if (this.attempts >= PORTAL_REPAIR_ATTEMPTS) return false;
    this.attempts++;
    return true;
  }
}

export interface PortalHeartbeatPayload {
  portalId: string;
  /** Last frame sent to this particular viewer, absent on legacy hosts. */
  lastSentSeq?: number;
  fps: number;
  idle: boolean;
  captureMs?: number;
  rttMs?: number;
  quality?: number;
  width?: number;
  height?: number;
  at: number;
}

export type PortalStreamEvent =
  | { kind: "portal_event"; action: "opened" | "updated" | "closed"; item: PortalItem; at: number }
  | ({ kind: "portal_frame" } & PortalFramePayload)
  | ({ kind: "portal_heartbeat" } & PortalHeartbeatPayload);

export type PortalInputAction =
  | {
      type: "pointer";
      action: "move" | "down" | "up" | "click" | "dblclick" | "drag";
      nx: number;
      ny: number;
      button?: "left" | "right" | "middle";
      modifiers?: string[];
    }
  | { type: "wheel"; nx: number; ny: number; deltaX: number; deltaY: number; modifiers?: string[] }
  | { type: "key"; key: string; modifiers?: string[]; action?: "press" | "down" | "up" }
  | { type: "text"; text: string }
  | { type: "clipboard"; action: "get" | "set"; text?: string }
  | {
      type: "config";
      fps?: number;
      maxWidth?: number;
      quality?: number;
      showCursor?: boolean;
      videoCodecs?: Array<"h264" | "hevc">;
      keyframe?: boolean;
    }
  | { type: "viewport"; width: number; height: number; dpr?: number }
  | { type: "promptPermission"; kind: "accessibility" | "screenRecording" }
  | { type: "navigate"; action: "goto" | "back" | "forward" | "reload"; url?: string }
  | { type: "ack"; seq: number };

export const DIRECT_PORTAL_FS_PREFIX = "/v1/portal-fs";
/** Viewer-authenticated Relay endpoint that mints a short-lived opaque Range streaming URL for one host file. */
export const RELAY_PORTAL_STREAM_SESSION_PATH = "/v1/portal-fs/stream-session";
/** Opaque-token HTTP Range file streaming route prefix (`/v1/portal-fs/stream/<token>/<name>`). */
export const RELAY_PORTAL_STREAM_PREFIX = "/v1/portal-fs/stream";

export interface RelayPortalStreamSessionRequest {
  deviceId: string;
  agent?: string;
  path: string;
  cwd?: string;
}

export interface RelayPortalStreamSessionResponse {
  streamUrl: string;
  size: number;
  mime: string;
  name: string;
  expiresAt: number;
}

export type GitFileStatusCode = "M" | "A" | "D" | "R" | "U" | "?";

export interface GitFileChange {
  path: string;
  oldPath?: string;
  status: GitFileStatusCode;
  staged: boolean;
  additions?: number;
  deletions?: number;
}

export interface GitRepoSummary {
  root: string;
  name: string;
  branch: string;
  upstream?: string;
  ahead: number;
  behind: number;
  dirtyCount: number;
}

export interface GitCommitEntry {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  dateMs: number;
  refs?: string;
}

export interface GitStatusResult {
  isRepo: boolean;
  root?: string;
  branch?: string;
  upstream?: string;
  ahead: number;
  behind: number;
  branches: string[];
  staged: GitFileChange[];
  unstaged: GitFileChange[];
  repos: GitRepoSummary[];
}

export interface GitDiffResult {
  path: string;
  staged: boolean;
  patch: string;
  oldText?: string;
  newText?: string;
  additions: number;
  deletions: number;
  binary?: boolean;
  truncated?: boolean;
}

export interface AgentUsageModelRow {
  model: string;
  steps: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  unpricedSteps: number;
}

export interface AgentQuotaBar {
  /** Last known values retained after a transient refresh failure. */
  stale?: boolean;
  provider: string;
  account?: string;
  label: string;
  usedPct: number;
  resetAt?: number;
  note?: string;
  windowMinutes?: number;
  source?: string; // e.g. "agy" | "codex" | "claude" | "omp" | "pi" | "gemini"
  /** Focus tier separating primary provider buckets from optional secondary buckets (omitted = `"primary"`). */
  focusTier?: QuotaFocusTier;
  /** Originating multi-model platform (e.g. `"antigravity"`) so bundled secondary buckets never impersonate native providers. */
  originProvider?: string;
  hostId?: string;
  hostName?: string;
}

export type HostSubscriptionAccountStatus =
  | "ok"
  | "no_quota_api"
  | "needs_cli_upgrade"
  | "expired"
  | "error";

export interface HostSubscriptionAccount {
  /** Last known values retained after a transient refresh failure. */
  stale?: boolean;
  id: string;
  provider: string;
  source: string;
  account?: string;
  /** Deterministic non-secret account deduplication key when linked to the local account registry. */
  accountKey?: string;
  /** True when this account is the host's currently active login for its provider. */
  isActive?: boolean;
  /** True when a local vaulted credential exists for atomic fast switch. */
  switchable?: boolean;
  /** Epoch ms when this account was last observed active or refreshed. */
  lastSeenAt?: number;
  plan?: string;
  status: HostSubscriptionAccountStatus;
  statusNote?: string;
  balanceText?: string;
  quotaCount: number;
  hostId?: string;
  hostName?: string;
}

export interface UsageTokenBreakdown {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface AgentUsageReport {
  harness: string;
  sessionKey?: string;
  model?: string;
  /** Detected authentication mode for this harness (`"oauth"` subscription vs `"api_key"` consumption). */
  authMode?: "oauth" | "api_key";
  session: {
    turns: number;
    steps: number;
    prompts: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning: number;
    costUsd: number;
    unpricedSteps: number;
    contextTokens?: number;
    contextLimit?: number;
    contextPct?: number;
    /** Main turn only, from prompt to last metered step. Includes tool and queue time. */
    turnOutputRate?: { startedAt: number; elapsedMs: number; outputTokens: number };
    /** Session-scoped usage since local midnight (main session only). */
    todayCostUsd?: number;
    todayUnpricedSteps?: number;
    todaySteps?: number;
    todayTokens?: UsageTokenBreakdown;
    /** Aggregated usage across all descendant subagents of this session. */
    subagentCount?: number;
    subagentSteps?: number;
    subagentCostUsd?: number;
    subagentUnpricedSteps?: number;
    subagentTokens?: UsageTokenBreakdown;
    /** Descendant subagent usage since local midnight. */
    todaySubagentCostUsd?: number;
    todaySubagentSteps?: number;
    todaySubagentTokens?: UsageTokenBreakdown;
  } | null;
  models: AgentUsageModelRow[];
  day24h: { harness?: UsageRow; total: UsageRow } | null;
  day7d: { harness?: UsageRow; total: UsageRow } | null;
  quotas: AgentQuotaBar[];
}

export interface HostQuotasResult {
  quotas: AgentQuotaBar[];
  accounts?: HostSubscriptionAccount[];
  updatedAt: number;
  sources: string[];
}

export interface AgentModelOption {
  id: string;
  label: string;
  provider?: string;
  contextWindow?: number;
  reasoning?: boolean;
  thinkingLevels?: string[];
  effortModelMap?: Partial<Record<AgentThinkingLevel, string>>;
  source: "current" | "recent" | "catalog";
}

export interface AgentModelsResult {
  harness: string;
  currentModel?: string;
  currentThinking?: string;
  thinkingLevels?: string[];
  canSwitchThinking?: boolean;
  thinkingLabel?: string;
  canSwitch: boolean;
  reason?: string;
  modelRoles?: Record<string, string>;
  models: AgentModelOption[];
}

export interface HarnessSwitchPlan {
  commands: string[];
  keys?: string[][];
  interactiveOnly?: boolean;
}

import {
  DEFAULT_HTTP_MODEL_THINKING_LEVELS,
  HARNESS_DEFAULT_THINKING_LEVELS,
  OMP_MODEL_ROLES,
  OMP_QUICK_ROLE_CHIPS,
  applyTerminalModelFallback,
  demoCodexModels,
  clampThinkingLevel,
  extractModelExplicitEffort,
  findModelOptionForModel,
  inferAgentModelAndThinking,
  inferModelThinkingLevels,
  isNonReasoningModelName,
  isPlausibleModelId,
  normalizeSwitchHarness,
  parseTerminalModelAndThinking,
  refinesCodexFamily,
  resolveEffectiveModelId,
  resolveHttpModelThinkingLevels,
  resolveThinkingLevelsForModel,
  sameModelId,
  sanitizePlausibleModelId,
  stripModelEffortSuffix,
  synthesizeFallbackAgentModels,
  type AgentThinkingLevel,
  type OmpModelRole,
  type ResolveHttpModelThinkingLevelsInput,
  type ResolveThinkingLevelsInput,
} from "./modelsMeta.ts";

export {
  DEFAULT_HTTP_MODEL_THINKING_LEVELS,
  HARNESS_DEFAULT_THINKING_LEVELS,
  OMP_MODEL_ROLES,
  OMP_QUICK_ROLE_CHIPS,
  applyTerminalModelFallback,
  demoCodexModels,
  clampThinkingLevel,
  extractModelExplicitEffort,
  findModelOptionForModel,
  inferAgentModelAndThinking,
  inferModelThinkingLevels,
  isNonReasoningModelName,
  isPlausibleModelId,
  normalizeSwitchHarness,
  parseTerminalModelAndThinking,
  refinesCodexFamily,
  resolveEffectiveModelId,
  resolveHttpModelThinkingLevels,
  resolveThinkingLevelsForModel,
  sameModelId,
  sanitizePlausibleModelId,
  stripModelEffortSuffix,
  synthesizeFallbackAgentModels,
  type AgentThinkingLevel,
  type OmpModelRole,
  type ResolveHttpModelThinkingLevelsInput,
  type ResolveThinkingLevelsInput,
};

export {
  ALL_KNOWN_HARNESS_IDS,
  ALL_SUPPORTED_HARNESS_IDS,
  EXTENDED_LAUNCHER_HARNESS_IDS,
  EXTRA_LAUNCHER_HARNESS_IDS,
  HARNESS_ALIAS_MAP,
  HARNESS_REGISTRY,
  UNIFLO_HARNESS_IDS,
  canonicalUnifloHarnessId,
  inferHarnessFromArgv,
  isKnownAgentHarness,
  isUnifloHarness,
  type HarnessRegistryEntry,
  type KnownHarnessId,
  type UnifloHarnessId,
} from "./harnessRegistry.ts";

export {
  MODEL_BRAND_ICONS,
  resolveModelBrand,
  type ModelBrandId,
  type ModelBrandIconSpec,
  type ModelSvgElement,
  type ModelSvgGradient,
  type ModelSvgStop,
  type ResolveModelBrandOptions,
} from "./modelIcons.ts";

export {
  buildChoiceSelectKeys,
  choicesMatchAgentStepList,
  extractAskQuestionAnswers,
  isAskQuestionResultOutput,
  isQuestionToolName,
  normalizeChoiceLabel,
  parseAskQuestionInput,
  parseTerminalChoices,
  shouldMarkAskCallSubmitted,
  shouldSuppressAskFallback,
  summarizeAskQuestionAnswer,
  summarizeAskQuestionInput,
  terminalScreenShowsInteractivePrompt,
  type AskDeckActionKind,
  type AskFallbackGuardParams,
  type AskSubmissionDeckLike,
  type ParsedAskAnswerItem,
  type ParsedAskQuestionPayload,
  type ParsedQuestionItem,
  type ParsedQuestionOption,
  type SelectableChoiceLike,
  type TerminalChoiceOption,
} from "./askQuestion.ts";

export {
  ALL_BUILTIN_SLASH_COMMANDS,
  BUILTIN_SLASH_CATALOGS,
  classifySlashAction,
  getBuiltinSlashCommands,
  isDestructiveSlashCommand,
  isPathLikeSlashToken,
  isSlashCommandAutoSendSafe,
  normalizeLeadingBackslashCommand,
  normalizeSlashHarnessId,
  type ClassifySlashActionOptions,
  type ParsedSlashCommand,
  type SlashCommandActionKind,
  type SlashCommandCategory,
  type SlashCommandEffect,
  type SlashCommandItem,
} from "./slash.ts";

/** Builds per-harness slash commands / keys to switch model and/or thinking effort cleanly. */
export function buildHarnessSwitchCommands(
  harness: string,
  opts: { modelId?: string; thinkingLevel?: string; roleSlot?: OmpModelRole },
): HarnessSwitchPlan {
  const h = normalizeSwitchHarness(harness);
  const model = opts.modelId?.trim() || "";
  const effort = opts.thinkingLevel?.trim() || "";

  if (h === "omp") {
    if (opts.roleSlot) {
      return { commands: [] };
    }
    if (model && effort) {
      return { commands: [`/switch ${stripModelEffortSuffix(model)}:${effort}`] };
    }
    const commands: string[] = [];
    if (model) commands.push(`/switch ${model}`);
    if (effort) commands.push(`/effort ${effort}`);
    return { commands };
  }

  if (h === "pi") {
    const commands: string[] = [];
    if (model) commands.push(`/model ${stripModelEffortSuffix(model)}`);
    if (effort) commands.push(`/thinking ${effort}`);
    return { commands };
  }

  if (h === "gemini") {
    const commands: string[] = [];
    if (model) {
      let target = model;
      if (effort && /-(low|medium|high)$/i.test(target)) {
        target = target.replace(/-(low|medium|high)$/i, `-${effort.toLowerCase()}`);
      }
      commands.push(`/model set ${target}`);
    }
    return { commands };
  }

  if (h === "claude" || h === "antigravity" || h === "grok") {
    const commands: string[] = [];
    if (model) commands.push(`/model ${model}`);
    if (effort) commands.push(`/effort ${effort}`);
    return { commands };
  }

  if (h === "hermes") {
    const commands: string[] = [];
    if (model) commands.push(`/model ${model}`);
    if (effort) commands.push(`/reasoning ${effort}`);
    return { commands };
  }

  if (h === "aider") {
    const commands: string[] = [];
    if (model) commands.push(`/model ${model}`);
    if (effort) commands.push(`/reasoning-effort ${effort}`);
    return { commands };
  }

  if (h === "factory") {
    const commands: string[] = [];
    if (effort) {
      commands.push(effort.toLowerCase() === "fast" ? "/fast on" : "/fast off");
    }
    return { commands, ...(model ? { interactiveOnly: true } : {}) };
  }

  if (h === "opencode") {
    return {
      commands: [],
      ...(effort ? { keys: [["ctrl+t"]] } : {}),
      ...(model ? { interactiveOnly: true } : {}),
    };
  }

  if (h === "codex" || h === "dsh") {
    return { commands: [], interactiveOnly: true };
  }

  if (h === "amp") {
    if (effort && (effort === "smart" || effort === "rush") && !model) {
      return { commands: [`/model ${effort}`] };
    }
  }

  const commands: string[] = [];
  if (model) commands.push(`/model ${model}`);
  if (effort) commands.push(`/effort ${effort}`);
  return { commands };
}

/**
 * Versions of the programs a host works with (`host.info` `tools`), each as the program itself
 * says; missing when not installed. `herdr` is the herdr terminal UI, `app` the Herdr desktop app
 * (dev.herdr.app): two programs with their own version numbers.
 */
export interface HostTools {
  herdr?: string;
  hc?: string;
  uniflo?: string;
  app?: string;
  /** Presence advertises guarded fleet support. Older daemons ignore the optional request mode. */
  guard?: ToolUpdateGuard;
  /** What hostd's daily check (`update.checkTools`) found upstream. */
  latest?: UpstreamLatest;
}

/**
 * The newest release each installed program can move to. hc: `core/latest.json` of the Herdr
 * release server, only when its `generation` is the installed core's (`hc update` stays within a
 * generation). app: `app/latest.json`. uniflo: `uniflo update --check`. A key is missing when that
 * program is not installed or did not answer yet; an older answer is kept while offline.
 */
export interface UpstreamLatest {
  hc?: string;
  app?: string;
  herdr?: string;
  uniflo?: string;
  hostd?: string;
  /** When a check last got an answer (ms since epoch). */
  checkedAt?: number;
}

/** One entry of `files.list`. */
export interface FileEntry {
  name: string;
  /** Relative to the agent's working folder, "/"-separated: what `files.list` / `files.read` take. */
  path: string;
  /** `link`: a symlink that leads outside the folder or nowhere; it is not followed. */
  kind: "file" | "dir" | "link";
  /** Bytes, for files. */
  size?: number;
  /** Last change, epoch ms. */
  mtime?: number;
  /** A symlink to something inside the folder (followed; `kind` is what it points to). */
  symlink?: boolean;
  hidden?: boolean;
  /** One of `FILES_IGNORED` (only listed with `all`). */
  ignored?: boolean;
  /** May hold keys (.env, .ssh, *.pem, ...): listed, but `files.read` and `files.list` refuse it (`forbidden`). */
  private?: boolean;
  /** Git working-tree status badge (`U` > `M` > `A` > `D` > `R` > `?` propagated up to directories). */
  gitStatus?: GitFileStatusCode;
}

/** Folders `files.list` leaves out unless asked: dependencies, VCS data, build output and caches. */
export const FILES_IGNORED: readonly string[] = [
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  ".pnpm-store",
  "bower_components",
  ".venv",
  "venv",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".tox",
  "target",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".gradle",
  ".idea",
  "Pods",
  "DerivedData",
  "coverage",
];

/** Sizes in entries and bytes. */
export const FILES_LIMITS = { list: 500, listMax: 2000, read: 256 * 1024, readMax: 1024 * 1024, writeMax: 5 * 1024 * 1024, image: 64 * 1024 * 1024 } as const;

export const HARNESS_ICON_MAX = 40;

export type RpcMethod = keyof RpcMethods;
export type RpcParams<M extends RpcMethod> = RpcMethods[M]["params"];
export type RpcResult<M extends RpcMethod> = RpcMethods[M]["result"];

export interface HostCpuMetrics {
  cores: number;
  model?: string;
  /** Whole-host CPU utilization percentage (0..100), derived from consecutive OS tick deltas. */
  usagePct?: number;
  loadAvg?: [number, number, number];
}

export interface HostMemoryMetrics {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  swapTotalBytes?: number;
  swapUsedBytes?: number;
}

export interface HostDiskMetrics {
  /** Mount label (e.g. "/", "C:", "/Volumes/Data") — never raw user private paths. */
  mount: string;
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  /** Disk utilization percentage (0..100). */
  usagePct: number;
}

export interface HostTemperatureSensor {
  label: string;
  celsius: number;
}

export interface HostGpuMetrics {
  name: string;
  /** GPU core utilization percentage (0..100). */
  usagePct?: number;
  memoryUsedBytes?: number;
  memoryTotalBytes?: number;
  temperatureC?: number;
}

/**
 * On-demand whole-host hardware & health telemetry returned by `host.metrics` (Issue #57).
 * Missing optional fields mean unavailable on the current OS/hardware; all `*Pct` are 0..100.
 */
export interface HostMetrics {
  sampledAt: number;
  uptimeSec: number;
  cpu: HostCpuMetrics;
  memory: HostMemoryMetrics;
  disks: HostDiskMetrics[];
  temperatures: HostTemperatureSensor[];
  gpus: HostGpuMetrics[];
  batteryPct?: number;
  thermalState?: string;
}

/**
 * Read-only or idempotent RPC methods safe to transparently replay over the Relay
 * when a direct link drops or times out mid-flight.
 * Shared across desktop and mobile clients so failover replay sets never drift.
 */
export const SAFE_IDEMPOTENT_READ_RPCS: ReadonlySet<RpcMethod> = new Set<RpcMethod>([
  "host.info",
  "host.metrics",
  "host.quotas",
  "host.usage",
  "accounts.list",
  "agents.list",
  "spaces.list",
  "terminal.read",
  "terminal.resize",
  "terminal.put",
  "terminal.putBegin",
  "terminal.putAbort",
  "session.events",
  "session.children",
  "sessions.list",
  "sessions.search",
  "sessions.read",
  "sessions.usage",
  "harness.icons",
  "herdr.layout",
  "herdr.doc.get",
  "agent.seen",
  "agent.ports",
  "agent.runtime",
  "agent.process.detail",
  "palette.search",
  "files.list",
  "files.read",
  "files.readChunk",
  "files.search",
  "folders.list",
  "agent.commands",
  "agent.usage",
  "agent.models",
  "harness.models",
  "agent.btw",
  "git.status",
  "git.diff",
  "git.log",
  "tools.check",
  "tools.updateStatus",
  "portal.list",
  "portal.frame",
  "portal.fileTicket",
  "portal.dirList",
  "portal.bundleHtml",
  "browser.status",
  "browser.net",
  "skill.status",
  "restore.list",
  "restore.settings.get",
]);

/** Returns true when `method` is a read-only or idempotent RPC safe to replay on failover. */
export function isSafeIdempotentReadRpc(method: RpcMethod | string): boolean {
  return SAFE_IDEMPOTENT_READ_RPCS.has(method as RpcMethod);
}

export type RpcErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "offline"
  | "timeout"
  | "unsupported"
  /** The thing changed since the caller last read it (e.g. another phone saved settings first). */
  | "conflict"
  | "internal";

export interface RpcError {
  code: RpcErrorCode;
  message: string;
}

// ---------------------------------------------------------------------------
// Assistant (runs on the relay; one shared thread for the owner of all devices)
// ---------------------------------------------------------------------------

/** Whether the assistant acts at once (`never`, default) or asks first in typed chats (`always`). */
export type AssistantConfirm = "never" | "always";
export * from "./assistantQueue.ts";

export type AssistantPluginId =
  | "herdr"
  | "uniflo"
  | "browser"
  | "workspace"
  | "webfetch"
  | "webhooks"
  | "image-gen"
  | "video-gen"
  | "sticker-studio"
  | "audio-tts"
  | "diagram-craft"
  | "doc-digest"
  | "translate-pro"
  | "rss-radar"
  | "schedule-brief";

export type PocketPluginId = "ai-browser" | "computer-use";
export type PluginScope = "assistant" | "pocket";
export type PluginCategory =
  | "tools"
  | "cli"
  | "workflow"
  | "media"
  | "creative"
  | "productivity"
  | "research"
  | "dev"
  | "social"
  | "automation";

export interface PluginManifestUpstream {
  name: string;
  repoUrl: string;
  license: string;
  copyright?: string;
  version?: string;
}

export interface PluginManifest {
  sdkVersion?: 1;
  id: string;
  scope: PluginScope;
  category: PluginCategory;
  name: string;
  nameZh?: string;
  version?: string;
  summary: string;
  summaryZh?: string;
  defaultEnabled: boolean;
  /** Other assistant plugin IDs composed with this plugin when available. */
  requires?: string[];
  /** Schema-driven parameter fields rendered in Desktop & Mobile Plugin Center. */
  configFields?: import("./pluginSdk.ts").PluginConfigField[];
  /** Tool names exposed to Xiaoyang when `scope === "assistant"`. */
  tools?: string[];
  /** CLI commands exposed under `herdr-pocket` when `scope === "pocket"`. */
  cli?: string[];
  /** Client config key when `scope === "pocket"` (e.g. `"plugins.aiBrowser"`). */
  configKey?: string;
  /** Semantic icon identifier (no emoji). */
  icon: string;
  /** Optional upstream open-source project attribution (e.g. Daily-AC/opencu). */
  upstream?: PluginManifestUpstream;
}

export interface AssistantWebhookTool {
  id: string;
  name: string;
  description: string;
  url: string;
  secretHeader?: string;
}

export const MAX_SYNCED_AVATAR_ID_LEN = 64;
export const MAX_SYNCED_ASSISTANT_CUSTOM_NAME_LEN = 20;
const SYNCED_AVATAR_ID_RE = /^(?:[a-z0-9][a-z0-9_-]{0,63}|live-rig:[a-z0-9][a-z0-9_-]{0,54})$/i;

export function normalizeSyncedAvatarId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SYNCED_AVATAR_ID_LEN || !SYNCED_AVATAR_ID_RE.test(trimmed)) return undefined;
  return trimmed;
}

export function normalizeSyncedAssistantCustomName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  return raw.trim().slice(0, MAX_SYNCED_ASSISTANT_CUSTOM_NAME_LEN);
}

export interface AssistantSettings {
  confirm: AssistantConfirm;
  busyMessageMode?: import("./assistantQueue.ts").AssistantBusyMessageMode;
  /** Xiaoyang tool-pack plugin states (`herdr`/`uniflo` default true; others default false). */
  plugins?: Partial<Record<AssistantPluginId, boolean>>;
  /** User-configured HTTP POST webhook tools active when `plugins.webhooks` is enabled. */
  webhooks?: AssistantWebhookTool[];
  /** Globally synced assistant companion/avatar ID across Desktop, Mobile, and HarmonyOS. */
  avatarId?: string;
  /** Globally synced assistant custom nickname (empty string falls back to default name). */
  customName?: string;
  /** Globally synced status indicator skin across Desktop, Mobile, and HarmonyOS. */
  statusIndicatorSkin?: StatusIndicatorSkin;
  /** Globally synced agent icon theme ID across Desktop, Mobile, and HarmonyOS (default: `"default"`). */
  agentIconTheme?: string;
  /** Experimental 2.5D pure-white-background dynamic avatar DIY studio flag (default false). */
  liveAvatarDiyEnabled?: boolean;
  /** Globally synced 2.5D dynamic avatar rig descriptor (active when `liveAvatarDiyEnabled === true`). */
  liveAvatarRig?: import("./liveAvatar.ts").LiveAvatarRigConfigV1 | null;
  /** Experimental Tea House E2EE social network toggle (default `false`; zero footprint when OFF). */
  teaHouseEnabled?: boolean;
  /** Opt-in experimental fast Action-Chain decision plugin toggle (default: `false`). */
  actionChainEnabled?: boolean;
  /** Optional synced decision backend parameters when `actionChainEnabled` is active (never stores raw keys). */
  actionChainBackend?: DecisionBackendConfig | null;
  /** True when the relay holds an AES-GCM sealed API key for the action-chain decision backend (plaintext is never returned). */
  actionChainHasApiKey?: boolean;
  /** Masked preview of the sealed action-chain API key (e.g. `sk-…4f9a`), safe for display. */
  actionChainKeyPreview?: string;
  /** Masked SDK v1 per-plugin parameter views (plaintext secrets are never returned). */
  pluginConfigs?: Record<string, import("./pluginSdk.ts").AssistantPluginConfigView>;
}

// ---- Assistant configuration: models, keys, voice and prompts, edited from any phone ----
//
// The relay keeps it; every phone reads and changes the same copy, and the
// others are told (`assistant_config`). What the server's environment or
// POCKET_CONFIG file sets is the starting point: a phone's change overrides
// it, "reset" goes back to it. Keys go one way: a phone can set or clear one,
// it never reads one back (only whether one is set and its last characters).

export type ModelProtocol = "openai" | "openai-responses" | "anthropic" | "gemini" | "ollama";
export type ModelAuth = "bearer" | "x-api-key" | "api-key" | "x-goog-api-key" | "none";

export interface ProviderPresetItem {
  id: string;
  label: string;
  protocol: ModelProtocol;
  baseUrl: string;
  auth?: ModelAuth;
  recommendedModel?: string;
}

export const PROVIDER_PRESETS: readonly ProviderPresetItem[] = [
  { id: "mimo", label: "小米 MiMo", protocol: "openai", baseUrl: "https://token-plan-cn.xiaomimimo.com/v1", recommendedModel: "mimo-v2.6-flash" },
  { id: "deepseek", label: "DeepSeek", protocol: "openai", baseUrl: "https://api.deepseek.com/v1", recommendedModel: "deepseek-chat" },
  { id: "openai", label: "OpenAI", protocol: "openai", baseUrl: "https://api.openai.com/v1", recommendedModel: "gpt-4.1-mini" },
  { id: "openai-codex", label: "OpenAI Responses / Codex", protocol: "openai-responses", baseUrl: "https://api.openai.com/v1", recommendedModel: "gpt-5-codex" },
  { id: "anthropic", label: "Anthropic Claude", protocol: "anthropic", baseUrl: "https://api.anthropic.com", recommendedModel: "claude-sonnet-4-5" },
  { id: "gemini", label: "Google Gemini 原生", protocol: "gemini", baseUrl: "https://generativelanguage.googleapis.com", recommendedModel: "gemini-2.5-flash" },
  { id: "qwen", label: "通义千问 (DashScope)", protocol: "openai", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", recommendedModel: "qwen-plus" },
  { id: "moonshot", label: "Moonshot Kimi", protocol: "openai", baseUrl: "https://api.moonshot.cn/v1", recommendedModel: "kimi-k2-0711-preview" },
  { id: "zhipu", label: "智谱 GLM", protocol: "openai", baseUrl: "https://open.bigmodel.cn/api/paas/v4", recommendedModel: "glm-4.5-air" },
  { id: "siliconflow", label: "SiliconFlow", protocol: "openai", baseUrl: "https://api.siliconflow.cn/v1" },
  { id: "openrouter", label: "OpenRouter", protocol: "openai", baseUrl: "https://openrouter.ai/api/v1" },
  { id: "ollama", label: "Ollama 本地", protocol: "ollama", baseUrl: "http://localhost:11434", auth: "none" },
] as const;

/** Where a value comes from: the server's own settings, or a phone. */
export type ConfigSource = "server" | "phone";

/** A key as phones see it. */
export interface KeyView {
  set: boolean;
  /** Last 4 characters, for telling keys apart; null without a key. */
  hint: string | null;
  from: ConfigSource | null;
}

/** A model provider (an endpoint and its key). */
export interface ProviderView {
  /** Lowercase letters, digits and dashes: `custom`, `deepseek`, `my-gateway`. Models name it as `provider:model`. */
  id: string;
  label?: string;
  protocol: ModelProtocol;
  baseUrl: string;
  auth?: ModelAuth;
  key: KeyView;
  /** Server: defined by the environment or the config file (a phone can override it, not delete it). */
  from: ConfigSource;
}

export interface ModelRef {
  provider: string;
  model: string;
  /** Optional reasoning/thinking effort level for this HTTP API model (e.g. "low", "medium", "high", "xhigh", "max"). */
  effort?: string;
}

export type VoiceProviderId = "moss-live" | "openai-realtime";

export interface VoiceOption {
  id: string;
  label: string;
  gender?: "female" | "male" | "neutral";
  hint?: string;
  recommended?: boolean;
}

export interface VoiceCatalogResponse {
  provider: VoiceProviderId;
  defaultVoice?: string;
  voices: VoiceOption[];
}

export const OPENAI_REALTIME_VOICES: readonly VoiceOption[] = [
  { id: "marin", label: "Marin · 自然女声", gender: "female", hint: "新一代旗舰女声，自然清晰", recommended: true },
  { id: "shimmer", label: "Shimmer · 轻柔女声", gender: "female", hint: "柔和甜美，适合日常通话", recommended: true },
  { id: "coral", label: "Coral · 温暖女声", gender: "female", hint: "亲切轻快，聊天感强" },
  { id: "sage", label: "Sage · 沉稳女声", gender: "female", hint: "清晰柔和，语调平稳" },
  { id: "cedar", label: "Cedar · 沉稳男声", gender: "male", hint: "新一代旗舰男声，温暖稳重" },
  { id: "ash", label: "Ash · 磁性男声", gender: "male", hint: "表现力强的自然男声" },
  { id: "verse", label: "Verse · 明快男声", gender: "male", hint: "节奏利落，适合问答" },
  { id: "ballad", label: "Ballad · 温和男声", gender: "male", hint: "柔和叙事风格" },
  { id: "echo", label: "Echo · 清朗男声", gender: "male", hint: "干净标准的男声" },
  { id: "alloy", label: "Alloy · 中性标准", gender: "neutral", hint: "初代默认中性音色" },
] as const;

export const MOSS_LIVE_VOICES: readonly VoiceOption[] = [] as const;

export function voiceCatalogFor(provider: VoiceProviderId): VoiceCatalogResponse {
  if (provider === "openai-realtime") {
    return { provider, defaultVoice: "marin", voices: OPENAI_REALTIME_VOICES.map((v) => ({ ...v })) };
  }
  return { provider: "moss-live", voices: [] };
}

export interface VoiceView {
  /** Null: voice calls are off. */
  provider: VoiceProviderId | null;
  url?: string;
  model?: string;
  voice?: string;
  speed?: number;
  key: KeyView;
}

export type AssistantExecutionMode = "model" | "acp";

export interface AcpModelOptionView {
  id: string;
  label?: string;
  description?: string;
  isDefault?: boolean;
  reasoning?: boolean;
  thinkingLevels?: readonly string[];
}

export interface AcpHarnessInfoView {
  id: string;
  label: string;
  available: boolean;
  command: string;
  args: string[];
  supportsModelSelect: boolean;
  supportsSessionResume: boolean;
  supportsEffort?: boolean;
  version?: string;
  models?: AcpModelOptionView[];
  /** True when the local CLI binary exists but requires interactive login before answering. */
  authRequired?: boolean;
  /** Structured availability status distinguishing missing binaries from transient probe failures. */
  probeStatus?: AcpProbeStatus;
  /** Safe normalized probe failure code (e.g. `"auth_required"`, `"timeout"`, `"cancelled"`). */
  probeError?: string;
  /** True on the single silently recommended ready engine inferred from local usage history + availability. */
  recommended?: boolean;
}

export interface AcpFallbackCandidate {
  harness?: string;
  model?: string;
  effort?: string;
}

/** Tool permission policy inside ACP ("auto" approves safe/non-destructive ops; "full" approves non-destructive local tools with catastrophic guardrails; "ask" requires confirmation). */
export type AcpPermissionMode = "auto" | "ask" | "full";

export interface AssistantAcpConfig {
  /** Target host device id running the ACP harness; omitted picks the first online host. */
  deviceId?: string;
  /** Primary ACP harness id (e.g. "omp", "claude", "codex", "opencode", "gemini", "cursor"). */
  harness: string;
  /** Free-form model id selected for the ACP harness (empty = harness default). */
  model?: string;
  /** Optional reasoning effort level. */
  effort?: string;
  /** Ordered fallback chain tried automatically when the primary model/harness fails or rate-limits. */
  fallbacks?: AcpFallbackCandidate[];
  /** Seamlessly fall back to Relay Model Mode if all local ACP candidates are offline/failed (default true). */
  fallbackToModel?: boolean;
  /** Tool permission policy inside ACP ("auto", "full", or "ask"). */
  permissionMode?: AcpPermissionMode;
}

export interface AssistantSubAssistantConfig {
  /** Whether the background sub-assistant ("从助理") triage pipeline is active (default true). */
  enabled: boolean;
  /** Independent background model; null/omitted reuses the main assistant model chain. */
  model?: ModelRef | null;
  /** Automatically extract, merge, and update durable memories (default true). */
  autoMemory: boolean;
  /** Automatically strike completed calendar tasks and create dynamic scheduled tasks (default true). */
  autoCalendar: boolean;
  /** Proactively wake the main assistant on urgent/important events with anti-spam discipline (default true). */
  autoWake: boolean;
  /** Debounce merge window in ms (centralized default when omitted). */
  debounceMs?: number;
}

export const ASSISTANT_CONNECTOR_KINDS = ["feishu", "wechat", "wecom", "dingtalk", "slack", "telegram", "qq", "discord", "email", "rss", "webhook", "github", "calendar", "custom_api"] as const;
export type AssistantConnectorKind = (typeof ASSISTANT_CONNECTOR_KINDS)[number];

export const SOCIAL_QR_PLATFORMS = ["wechat", "feishu", "qq", "wecom", "dingtalk"] as const;
export type SocialQrPlatform = (typeof SOCIAL_QR_PLATFORMS)[number];

export type SocialProvisionStatus =
  | "starting"
  | "pending"
  | "scanned"
  | "slow_down"
  | "saving"
  | "connected"
  | "failed"
  | "cancelled"
  | "expired";

export type SocialProvisionStage = "qr.begin" | "qr.poll" | "credentials.save";

export type SocialProvisionErrorCode =
  | "network_error"
  | "timeout"
  | "http_error"
  | "provider_rejected"
  | "invalid_qr"
  | "invalid_response"
  | "access_denied"
  | "expired"
  | "verify_required"
  | "verify_blocked"
  | "credentials_invalid"
  | "credentials_save_failed"
  | "provision_failed";

export interface SocialProvisionAttemptView {
  id: string;
  platform: SocialQrPlatform;
  status: SocialProvisionStatus;
  /** Verified platform QR target URL; encoded to PNG/SVG locally by the client UI. */
  qrUrl?: string;
  /** Human-friendly scanning instruction. */
  instruction: string;
  /** Optional status detail shown under the QR code. */
  statusText?: string;
  expiresAt: number;
  createdAt: number;
  error?: string;
  errorCode?: SocialProvisionErrorCode;
  stage?: SocialProvisionStage;
  hint?: string;
  httpStatus?: number;
  providerCode?: string;
  referenceId?: string;
  connectorId?: string;
  connectorLabel?: string;
}

export interface AssistantConnectorTestResult {
  ok: boolean;
  message: string;
  testedAt: number;
}

export type AssistantConnectorLiveState =
  | "connected"
  | "connecting"
  | "reconnecting"
  | "needs_pairing"
  | "needs_credentials"
  | "expired"
  | "failed"
  | "paused";

export interface AssistantConnectorConfig {
  id: string;
  kind: AssistantConnectorKind;
  /** Optional for legacy connectors. The delivery role is independent of the provider. */
  role?: "im" | "subscription";
  accountHint?: string;
  lastTestedAt?: number;
  lastTestOk?: boolean;
  lastTestMessage?: string;
  label: string;
  enabled: boolean;
  endpoint?: string;
  /** Optional target calendar routine key / interval for RSS polling. */
  pollIntervalMin?: number;
  note?: string;
  /** Regional endpoint selector for Feishu / Lark channels. */
  region?: "feishu" | "lark";
  /** Verified bot display name fetched from the platform API. */
  botName?: string;
  /** Whether an owner IM identity has been paired to talk with the assistant. */
  ownerPaired?: boolean;
  /** Active one-time pairing code shown only while awaiting owner DM verification. */
  pairingCode?: string;
  /** Live bidirectional transport status populated by the relay bridge. */
  liveState?: AssistantConnectorLiveState;
  /** Safe diagnostic summary when live transport fails or needs action. */
  liveError?: string;
  /** Timestamp (ms) of the last inbound user message received over this channel. */
  lastInboundAt?: number;
  /** Timestamp (ms) of the last outbound assistant reply sent over this channel. */
  lastOutboundAt?: number;
}

export interface SideAssistantAuditEntry {
  id: string;
  ts: number;
  sourceKind: string;
  skippedReason?: string;
  modelUsed?: string;
  summary: string;
  memoryOps: Array<{ op: string; title: string; nodeId?: string; evidence?: string }>;
  calendarOps: Array<{ op: string; title: string; taskId?: string; dueLabel?: string; evidence?: string }>;
  wokeMain?: { topic: string; reason: string; urgency: string } | null;
  rejectedOps?: Array<{ kind: string; reason: string }>;
}

/** Current assistant onboarding flow version. Bump only when a new mandatory onboarding revision is intentionally introduced. */
export const ASSISTANT_ONBOARDING_FLOW_VERSION = 1;

/** Hard upper bound on persisted feature announcement receipts per relay. */
export const MAX_FEATURE_ANNOUNCEMENT_RECEIPTS = 64;

export const ASSISTANT_ONBOARDING_STATUSES = ["pending", "in_progress", "completed", "skipped"] as const;
export type AssistantOnboardingStatus = (typeof ASSISTANT_ONBOARDING_STATUSES)[number];

export const ASSISTANT_ONBOARDING_STEPS = ["identity", "engine", "ready"] as const;
export type AssistantOnboardingStepId = (typeof ASSISTANT_ONBOARDING_STEPS)[number];

export const FEATURE_ANNOUNCEMENT_OUTCOMES = ["seen", "dismissed", "acted"] as const;
export type FeatureAnnouncementOutcome = (typeof FEATURE_ANNOUNCEMENT_OUTCOMES)[number];

export interface AssistantOnboardingState {
  /** Schema & flow revision; if stored `completedVersion < ASSISTANT_ONBOARDING_FLOW_VERSION`, user enters onboarding once. */
  flowVersion: number;
  /** Highest flow version the user completed or explicitly skipped. `0` means never finished current onboarding. */
  completedVersion: number;
  status: AssistantOnboardingStatus;
  /** Last visited step for seamless resume across Desktop & Mobile. */
  lastStep?: AssistantOnboardingStepId;
  /** Chosen mode during onboarding (`"acp"` | `"model"`). */
  chosenMode?: AssistantExecutionMode;
  updatedAt?: number;
  updatedBy?: string;
}

/**
 * Extensible ledger for future feature-announcement modals / release highlights.
 * Persisted on relay now; UI rendering of announcements is intentionally out of scope for this milestone.
 */
export interface FeatureAnnouncementReceipt {
  /** Announcement campaign id, e.g. `"2026-q4-social-beta"`. */
  id: string;
  /** Revision number of that announcement. */
  version: number;
  outcome: FeatureAnnouncementOutcome;
  updatedAt: number;
  updatedBy?: string;
}

export interface UserLifecycleState {
  onboarding: AssistantOnboardingState;
  /** Keyed by announcement id. Empty object `{}` by default; strictly bounded (max 64 entries). */
  announcements: Record<string, FeatureAnnouncementReceipt>;
}

export interface AssistantOnboardingPatch {
  status?: AssistantOnboardingStatus;
  lastStep?: AssistantOnboardingStepId;
  chosenMode?: AssistantExecutionMode;
  reset?: boolean;
}

export interface AssistantOnboardingApplyRequest {
  name?: string;
  avatarId?: string;
  /** Optional experimental 2.5D dynamic avatar opt-in toggled during Step 1 of onboarding. */
  liveAvatarDiyEnabled?: boolean;
  /** Optional selected 2.5D dynamic avatar rig persisted alongside onboarding completion. */
  liveAvatarRig?: import("./liveAvatar.ts").LiveAvatarRigConfigV1 | null;
  executionMode?: AssistantExecutionMode;
  /** Automatic failover to backup engines / cloud models when the primary engine hits quota or goes offline (default true). */
  autoFailover?: boolean;
  acp?: Partial<AssistantAcpConfig>;
  subAssistant?: Partial<AssistantSubAssistantConfig>;
  connectors?: AssistantConnectorConfig[];
  presets?: string[];
  triggerGreeting?: boolean;
}

const VALID_ONBOARDING_STATUS_SET = new Set<string>(ASSISTANT_ONBOARDING_STATUSES);
const VALID_ONBOARDING_STEP_SET = new Set<string>(ASSISTANT_ONBOARDING_STEPS);
const VALID_ANNOUNCEMENT_OUTCOME_SET = new Set<string>(FEATURE_ANNOUNCEMENT_OUTCOMES);
const FEATURE_ANNOUNCEMENT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;
const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const MAX_LIFECYCLE_ACTOR_LEN = 64;
const MAX_ANNOUNCEMENT_VERSION = 100_000;

export function isValidFeatureAnnouncementId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    FEATURE_ANNOUNCEMENT_ID_RE.test(id) &&
    !FORBIDDEN_RECORD_KEYS.has(id)
  );
}

export function createDefaultUserLifecycleState(): UserLifecycleState {
  return {
    onboarding: {
      flowVersion: ASSISTANT_ONBOARDING_FLOW_VERSION,
      completedVersion: 0,
      status: "pending",
    },
    announcements: {},
  };
}

/**
 * Deterministic check (zero time windows) for whether a user should automatically
 * enter the Assistant onboarding flow for `currentVersion`.
 *
 * - Brand-new users (`null` / `undefined`) -> `true`
 * - Existing users upgrading from older relays (`completedVersion: 0`) -> `true`
 * - Users who completed or explicitly skipped `currentVersion` -> `false`
 */
export function shouldEnterAssistantOnboarding(
  state: Pick<AssistantOnboardingState, "completedVersion" | "status"> | null | undefined,
  currentVersion = ASSISTANT_ONBOARDING_FLOW_VERSION,
): boolean {
  if (!state) return true;
  if (
    typeof state.completedVersion === "number" &&
    Number.isSafeInteger(state.completedVersion) &&
    state.completedVersion >= currentVersion &&
    (state.status === "completed" || state.status === "skipped")
  ) {
    return false;
  }
  return true;
}

export function sanitizeFeatureAnnouncementReceipt(
  id: string,
  raw: unknown,
): FeatureAnnouncementReceipt | null {
  if (!isValidFeatureAnnouncementId(id)) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const version = obj.version;
  if (
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    version > MAX_ANNOUNCEMENT_VERSION
  ) {
    return null;
  }
  const outcome = obj.outcome;
  if (typeof outcome !== "string" || !VALID_ANNOUNCEMENT_OUTCOME_SET.has(outcome)) {
    return null;
  }
  const updatedAt = obj.updatedAt;
  if (typeof updatedAt !== "number" || !Number.isSafeInteger(updatedAt) || updatedAt < 0) {
    return null;
  }
  const updatedBy =
    typeof obj.updatedBy === "string" && obj.updatedBy.trim()
      ? obj.updatedBy.trim().slice(0, MAX_LIFECYCLE_ACTOR_LEN)
      : undefined;
  return {
    id,
    version,
    outcome: outcome as FeatureAnnouncementOutcome,
    updatedAt,
    ...(updatedBy ? { updatedBy } : {}),
  };
}

export function sanitizeUserLifecycleState(raw: unknown): UserLifecycleState {
  const base = createDefaultUserLifecycleState();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const root = raw as Record<string, unknown>;
  const rawOnb = root.onboarding;
  if (rawOnb && typeof rawOnb === "object" && !Array.isArray(rawOnb)) {
    const o = rawOnb as Record<string, unknown>;
    const rawFlow = o.flowVersion;
    const flowVersion =
      typeof rawFlow === "number" && Number.isSafeInteger(rawFlow) && rawFlow >= ASSISTANT_ONBOARDING_FLOW_VERSION
        ? rawFlow
        : ASSISTANT_ONBOARDING_FLOW_VERSION;
    const rawCompleted = o.completedVersion;
    const completedVersion =
      typeof rawCompleted === "number" && Number.isSafeInteger(rawCompleted) && rawCompleted >= 0
        ? Math.min(rawCompleted, flowVersion)
        : 0;
    const status: AssistantOnboardingStatus =
      typeof o.status === "string" && VALID_ONBOARDING_STATUS_SET.has(o.status)
        ? (o.status as AssistantOnboardingStatus)
        : "pending";
    const lastStep =
      typeof o.lastStep === "string" && VALID_ONBOARDING_STEP_SET.has(o.lastStep)
        ? (o.lastStep as AssistantOnboardingStepId)
        : undefined;
    const chosenMode: AssistantExecutionMode | undefined =
      o.chosenMode === "acp" || o.chosenMode === "model" ? o.chosenMode : undefined;
    const updatedAt =
      typeof o.updatedAt === "number" && Number.isSafeInteger(o.updatedAt) && o.updatedAt >= 0
        ? o.updatedAt
        : undefined;
    const updatedBy =
      typeof o.updatedBy === "string" && o.updatedBy.trim()
        ? o.updatedBy.trim().slice(0, MAX_LIFECYCLE_ACTOR_LEN)
        : undefined;
    base.onboarding = {
      flowVersion,
      completedVersion,
      status,
      ...(lastStep ? { lastStep } : {}),
      ...(chosenMode ? { chosenMode } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(updatedBy ? { updatedBy } : {}),
    };
  }

  const rawAnn = root.announcements;
  if (rawAnn && typeof rawAnn === "object" && !Array.isArray(rawAnn)) {
    const validEntries: FeatureAnnouncementReceipt[] = [];
    for (const [key, val] of Object.entries(rawAnn as Record<string, unknown>)) {
      const receipt = sanitizeFeatureAnnouncementReceipt(key, val);
      if (receipt) validEntries.push(receipt);
    }
    if (validEntries.length > MAX_FEATURE_ANNOUNCEMENT_RECEIPTS) {
      validEntries.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
      validEntries.length = MAX_FEATURE_ANNOUNCEMENT_RECEIPTS;
    }
    const bounded: Record<string, FeatureAnnouncementReceipt> = Object.create(null);
    for (const entry of validEntries) {
      bounded[entry.id] = entry;
    }
    base.announcements = { ...bounded };
  }

  return base;
}

/**
 * Pure monotonic state transition for `AssistantOnboardingState`.
 * Without `reset: true`, a settled version (`completed` or `skipped` at `>= currentVersion`)
 * cannot regress back to `pending` / `in_progress` due to an out-of-order request.
 */
export function applyAssistantOnboardingPatch(
  current: UserLifecycleState,
  patch: AssistantOnboardingPatch,
  meta: { by: string; now: number; currentVersion?: number },
): UserLifecycleState {
  const safe = sanitizeUserLifecycleState(current);
  const currentVersion = meta.currentVersion ?? ASSISTANT_ONBOARDING_FLOW_VERSION;
  const actor = meta.by.trim().slice(0, MAX_LIFECYCLE_ACTOR_LEN) || "unknown";
  const prev = safe.onboarding;

  if (patch.reset === true) {
    return {
      ...safe,
      onboarding: {
        flowVersion: currentVersion,
        completedVersion: 0,
        status: "pending",
        lastStep: "identity",
        ...(patch.chosenMode ? { chosenMode: patch.chosenMode } : {}),
        updatedAt: meta.now,
        updatedBy: actor,
      },
    };
  }

  const alreadySettled = !shouldEnterAssistantOnboarding(prev, currentVersion);
  let nextStatus: AssistantOnboardingStatus = prev.status;
  if (patch.status !== undefined) {
    if (alreadySettled && (patch.status === "pending" || patch.status === "in_progress")) {
      // Never regress a completed/skipped user back into onboarding without explicit reset.
      nextStatus = prev.status;
    } else {
      nextStatus = patch.status;
    }
  }

  const nextCompletedVersion =
    nextStatus === "completed" || nextStatus === "skipped"
      ? Math.max(prev.completedVersion, currentVersion)
      : prev.completedVersion;

  const nextLastStep = patch.lastStep ?? prev.lastStep;
  const nextChosenMode = patch.chosenMode ?? prev.chosenMode;

  return {
    ...safe,
    onboarding: {
      flowVersion: Math.max(prev.flowVersion, currentVersion),
      completedVersion: nextCompletedVersion,
      status: nextStatus,
      ...(nextLastStep ? { lastStep: nextLastStep } : {}),
      ...(nextChosenMode ? { chosenMode: nextChosenMode } : {}),
      updatedAt: meta.now,
      updatedBy: actor,
    },
  };
}

/**
 * Pure bounded upsert for `FeatureAnnouncementReceipt` into `UserLifecycleState.announcements`.
 * Keeps strictly at most `MAX_FEATURE_ANNOUNCEMENT_RECEIPTS` (64) newest entries.
 */
export function recordFeatureAnnouncementReceipt(
  current: UserLifecycleState,
  input: { id: string; version: number; outcome: FeatureAnnouncementOutcome },
  meta: { by: string; now: number },
): UserLifecycleState | null {
  const receipt = sanitizeFeatureAnnouncementReceipt(input.id, {
    version: input.version,
    outcome: input.outcome,
    updatedAt: meta.now,
    updatedBy: meta.by,
  });
  if (!receipt) return null;
  const safe = sanitizeUserLifecycleState(current);
  const nextMap: Record<string, FeatureAnnouncementReceipt> = {
    ...safe.announcements,
    [receipt.id]: receipt,
  };
  const entries = Object.values(nextMap);
  if (entries.length > MAX_FEATURE_ANNOUNCEMENT_RECEIPTS) {
    entries.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    entries.length = MAX_FEATURE_ANNOUNCEMENT_RECEIPTS;
    const pruned: Record<string, FeatureAnnouncementReceipt> = {};
    for (const item of entries) pruned[item.id] = item;
    return { ...safe, announcements: pruned };
  }
  return { ...safe, announcements: nextMap };
}

export interface AssistantConfigView {
  /** Goes up with every change; a change sent with an older `rev` is refused (someone else changed it first). */
  rev: number;
  /** The assistant's name, as it calls itself. */
  name: string;
  providers: ProviderView[];
  /** Tried in this order: the first is the main model, the rest step in when one fails or stays silent. */
  models: ModelRef[];
  voice: VoiceView;
  /** Assistant runtime mode: direct cloud/local model mode ("model") or local ACP agent harness ("acp"). */
  executionMode?: AssistantExecutionMode;
  /** Automatic failover to backup engines / cloud models when the primary engine hits quota or goes offline (default true). */
  autoFailover?: boolean;
  /** ACP harness configuration when `executionMode === "acp"`. */
  acp?: AssistantAcpConfig;
  /** Background sub-assistant ("从助理") configuration. */
  subAssistant?: AssistantSubAssistantConfig;
  /** External IM & RSS connectors feeding the assistant / sub-assistant pipeline. */
  connectors?: AssistantConnectorConfig[];
  /** Backward-compatible mirror of `UserLifecycleState.onboarding.status === "completed"`. */
  onboardingCompleted?: boolean;
  /** Whether a phone has changed anything (reset goes back to the server's settings). */
  edited: boolean;
  updatedAt?: number;
  updatedBy?: string;
  /** Things that keep part of it from working (a provider without a key, an invalid URL). */
  warnings: string[];
}

/** A change to one provider. `apiKey`: a string sets it, null removes the phone's key, absent keeps it. */
export interface ProviderPatch {
  id: string;
  label?: string;
  protocol?: ModelProtocol;
  baseUrl?: string;
  auth?: ModelAuth | null;
  apiKey?: string | null;
  /** Remove or hide a provider. Send models: [] explicitly to remove the last active provider. */
  remove?: boolean;
  /** Reset a server-defined provider back to the server's settings without touching other config. */
  reset?: boolean;
}

export interface VoicePatch {
  provider?: VoiceProviderId | null;
  url?: string | null;
  model?: string | null;
  voice?: string | null;
  speed?: number | null;
  apiKey?: string | null;
}

export interface AssistantConfigChange {
  rev: number;
  name?: string;
  providers?: ProviderPatch[];
  models?: ModelRef[];
  voice?: VoicePatch;
  executionMode?: AssistantExecutionMode;
  autoFailover?: boolean;
  acp?: Partial<AssistantAcpConfig> | null;
  subAssistant?: Partial<AssistantSubAssistantConfig>;
  connectors?: AssistantConnectorConfig[];
  onboardingCompleted?: boolean;
  /** Drop every phone change and go back to the server's settings (keys a phone set are removed too). */
  reset?: boolean;
}

/** One short request to a model, to see that it answers and how fast. */
export interface ModelTestResult {
  ok: boolean;
  /** Until the first word of the answer. */
  firstMs?: number;
  totalMs?: number;
  reply?: string;
  error?: string;
}

/** The prompts a phone can edit. Wake-up material and tool descriptions stay in code. */
export type PromptId =
  | "base"
  | "act_direct"
  | "act_ask"
  | "text"
  | "cards_direct"
  | "cards_ask"
  | "call"
  | "woken"
  | "persona"
  | "voice_rules";

export interface PromptView {
  id: PromptId;
  /** Short name, for the list. */
  title: string;
  /** What it decides, one sentence. */
  about: string;
  /** Group in the list: 性格与规矩, 文字聊天, 通话, 被叫醒. */
  group: string;
  /** Placeholders the relay fills in, e.g. `{{name}}`; leaving one out leaves that part out. */
  slots: Array<{ slot: string; means: string }>;
  /** What is used now. */
  text: string;
  /** The text the relay ships with. */
  defaultText: string;
  /** Changed from a phone. */
  edited: boolean;
  updatedAt?: number;
  updatedBy?: string;
}

import type { AssistantAction, AssistantDeltaServerFrame } from "./assistantActionTypes.ts";
import type { AssistantServiceActionResult, AssistantServiceIdParams, AssistantServiceListParams, AssistantServiceListResult, AssistantServiceLogsParams, AssistantServiceLogsResult, AssistantServiceRegisterParams, AssistantServiceRegisterResult } from "./assistantFiveLayer.ts";
export type { AssistantAction, AssistantActionState, AssistantDeltaServerFrame } from "./assistantActionTypes.ts";

export type NoticeKind = "blocked" | "done" | "reminder";

/** Detect a replaced prompt without placing its text, choice labels or session key in a deep link.
 * FNV-1a is a change detector only. The viewer still uses its normal authenticated connection. */
export function noticeIdentity(a: Partial<Pick<Agent,
  "sessionKey" | "turn" | "programPid" | "sessionClearedAt" | "status" | "statusSince" | "interaction" | "statusKind"
>>) {
  if (!a.sessionKey && !a.programPid) return undefined;
  const prompt = a.interaction;
  const data = JSON.stringify([
    a.sessionKey, a.programPid, a.sessionClearedAt, a.turn, a.status, a.statusSince, a.statusKind,
    prompt?.kind, prompt?.prompt, prompt?.multiSelect, prompt?.choices?.map(c => [c.key, c.label]),
  ]);
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < data.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(data.charCodeAt(i))) * 0x100000001b3n);
  }
  return hash.toString(36);
}

/** Something worth telling the person without being asked. */
export interface Notice {
  /** The instance and turn that triggered this notification. */
  targetIdentity?: string;
  id: string;
  kind: NoticeKind;
  /** Short headline, e.g. 迁移脚本 · 跑完了. Also the phone notification title. */
  title: string;
  /** The one sentence the assistant says about it. Also the phone notification text. */
  body: string;
  /** What the assistant found when it looked: ok = done, running = main turn ended while background build/subtask continues, progress = milestone done or earlier context truncated with clean step, decide = waiting for the person, paused = quota/network/external wait, stopped = stopped without clear result, failed = genuine error/failure. */
  verdict?: NoticeVerdict;
  /** A few more lines for the chat (plain text or simple markdown); never read aloud. */
  details?: string;
  agent?: string;
  /** Calendar task id when this notice came from a scheduled calendar task trigger. */
  taskId?: string;
  /** Wave 2 rendering hint: `inline_prose` renders natural prose + status dot + clickable inline anchors instead of a heavy card. */
  presentation?: NoticePresentation;
  /** Autonomous-first 3-tier triage classification (0 = autonomous silent, 1 = routine sync, 2 = urgent human-needed). */
  triageTier?: AssistantTriageTier;
  /** True for Tier 2 urgent notifications requiring immediate high-priority phone push + multi-channel reachout. */
  urgent?: boolean;
  /** First-class origin metadata (channel, chatType, sender, space, threadId, urgencySignals). */
  origin?: AssistantOrigin;
  /** Clickable inline source/task anchors embedded directly inside the natural-prose notice. */
  anchors?: AssistantInlineAnchor[];
  /** Optional 1-line collapsible detail rows for multi-task or diagnostic summaries. */
  collapsibleDetails?: AssistantCollapsibleDetail[];
  /** Lightweight action buttons attached ONLY when genuine human action or ack is required. */
  actions?: AssistantInlineAction[];
  /** Deterministic deduplication key enforced by the Single Outbound Gateway. */
  dedupKey?: string;
  /** Incident identifier for cross-channel Ack-Stop tracking. */
  incidentKey?: string;
  /** True once the owner has acknowledged or replied on any channel (Ack-Stop). */
  acknowledged?: boolean;
  /** Epoch ms when the incident was acknowledged. */
  acknowledgedAt?: number;
  /** Channel or actor label that acknowledged the incident. */
  acknowledgedBy?: string;
  /** Channels through which this notice was delivered by the Single Outbound Gateway. */
  deliveredChannels?: AssistantReachoutChannel[];
  ts: number;
}

export type NoticeVerdict = "ok" | "running" | "progress" | "decide" | "paused" | "stopped" | "failed";

export interface AssistantTraceStep {
  id: string;
  title: string;
  kind?: string;
  status: "running" | "done" | "error";
  detail?: string;
  /** Full reasoning text for inline chronological thinking segments (`kind === "thinking"`). */
  content?: string;
  startedAt?: number;
  durationMs?: number;
}

export type AcpPromptStreamEvent =
  | { kind: "reasoning"; delta: string }
  | { kind: "delta"; delta: string }
  | { kind: "tool"; toolCallId: string; title?: string; toolKind?: string; status?: string; detail?: string; toolName?: string }
  | { kind: "status"; phase: string; detail?: string };

export const ASSISTANT_CLIENT_KINDS = ["desktop", "mobile", "harmony", "web"] as const;
export type AssistantClientKind = (typeof ASSISTANT_CLIENT_KINDS)[number];

export const ASSISTANT_VIEWER_PLATFORMS = [
  "macos",
  "windows",
  "linux",
  "ios",
  "android",
  "harmony",
  "web",
  "unknown",
] as const;
export type AssistantViewerPlatform = (typeof ASSISTANT_VIEWER_PLATFORMS)[number];

/** Bounded lengths for sanitized assistant sender-device metadata fields. */
export const ASSISTANT_SOURCE_DEVICE_LIMITS = {
  maxDeviceIdChars: 128,
  maxDeviceNameChars: 120,
  maxPlatformChars: 32,
} as const;

/** Verified sender-device metadata attached to user assistant turns (kept strictly outside visible `item.text`). */
export interface AssistantSourceDevice {
  /** Authenticated Relay viewer/client device id (verified by Relay from auth token). */
  viewerDeviceId?: string;
  /** Authenticated viewer/client display name (verified by Relay). */
  viewerDeviceName?: string;
  /** Client platform: macos | windows | linux | ios | android | harmony | web | unknown. */
  viewerPlatform?: string;
  /** Client form factor: desktop | mobile | harmony | web. */
  clientKind?: AssistantClientKind;
  /** Local computer host device id running on the same machine as the desktop client (verified against Relay host list). */
  localHostId?: string;
  /** Verified display name of that local computer host (resolved by Relay from live device registry). */
  localHostName?: string;
  /** Whether that local computer host is currently online in Relay. */
  localHostOnline?: boolean;
}

/** Lightweight client-supplied sender hint; Relay always verifies viewer identity and localHostId server-side. */
export interface AssistantSourceDeviceHint {
  clientKind?: AssistantClientKind;
  viewerPlatform?: string;
  localHostId?: string;
}

const ASSISTANT_CLIENT_KIND_SET = new Set<string>(ASSISTANT_CLIENT_KINDS);
const SOURCE_DEVICE_CONTROL_RE = /[\u0000-\u001f\u007f]+/g;

function sanitizeSourceDeviceField(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(SOURCE_DEVICE_CONTROL_RE, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, maxChars);
}

function sanitizeSourceDevicePromptToken(raw: string | undefined, maxChars: number): string {
  if (!raw) return "";
  return raw
    .replace(SOURCE_DEVICE_CONTROL_RE, " ")
    .replace(/\s+/g, " ")
    .replace(/"/g, "'")
    .replace(/\[/g, "（")
    .replace(/\]/g, "）")
    .trim()
    .slice(0, maxChars);
}

/** Normalizes raw client or OS platform tags (`darwin`, `h5-macos`, `openharmony`, `win32`, etc.) into a canonical viewerPlatform. */
export function normalizeAssistantViewerPlatform(raw: unknown): AssistantViewerPlatform | undefined {
  const s = sanitizeSourceDeviceField(raw, ASSISTANT_SOURCE_DEVICE_LIMITS.maxPlatformChars)?.toLowerCase();
  if (!s) return undefined;
  const stripped = s.startsWith("h5-") ? s.slice(3) : s;
  if (stripped === "darwin" || stripped === "macos" || stripped === "mac") return "macos";
  if (stripped === "win32" || stripped === "windows" || stripped === "win") return "windows";
  if (stripped === "linux") return "linux";
  if (stripped === "ios" || stripped === "ipados") return "ios";
  if (stripped === "android") return "android";
  if (stripped === "openharmony" || stripped === "harmony" || stripped === "harmonyos") return "harmony";
  if (stripped === "web") return "web";
  if (stripped === "unknown") return "unknown";
  return "unknown";
}

/** Infers client form factor (`desktop | mobile | harmony | web`) from a Relay-registered Device platform string. */
export function inferAssistantClientKindFromPlatform(raw: unknown): AssistantClientKind | undefined {
  const s = sanitizeSourceDeviceField(raw, ASSISTANT_SOURCE_DEVICE_LIMITS.maxPlatformChars)?.toLowerCase();
  if (!s) return undefined;
  if (s.startsWith("h5-") || s === "web") return "web";
  if (s === "openharmony" || s === "harmony" || s === "harmonyos") return "harmony";
  if (s === "ios" || s === "ipados" || s === "android") return "mobile";
  if (s === "darwin" || s === "macos" || s === "mac" || s === "windows" || s === "win32" || s === "win" || s === "linux") {
    return "desktop";
  }
  return undefined;
}

/** Extracts ONLY safe client-hint fields (`clientKind`, `viewerPlatform`, `localHostId`), stripping any spoofed authority fields. */
export function sanitizeAssistantSourceDeviceHint(raw: unknown): AssistantSourceDeviceHint | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const rawKind = typeof rec.clientKind === "string" ? rec.clientKind.trim().toLowerCase() : "";
  const clientKind = ASSISTANT_CLIENT_KIND_SET.has(rawKind) ? (rawKind as AssistantClientKind) : undefined;
  const viewerPlatform = normalizeAssistantViewerPlatform(rec.viewerPlatform);
  const localHostId = sanitizeSourceDeviceField(rec.localHostId, ASSISTANT_SOURCE_DEVICE_LIMITS.maxDeviceIdChars);
  if (!clientKind && !viewerPlatform && !localHostId) return undefined;
  return {
    ...(clientKind ? { clientKind } : {}),
    ...(viewerPlatform ? { viewerPlatform } : {}),
    ...(localHostId ? { localHostId } : {}),
  };
}

const ASSISTANT_CLIENT_KIND_ZH: Record<AssistantClientKind, string> = {
  desktop: "桌面端",
  mobile: "手机端",
  harmony: "鸿蒙端",
  web: "网页端",
};

/**
 * Formats verified `AssistantSourceDevice` metadata as a single concise, high-signal context line
 * for model/ACP prompt injection (never stored in visible `AssistantItem.text`).
 */
export function formatAssistantSourceDeviceContext(source: AssistantSourceDevice | undefined | null): string {
  if (!source) return "";
  const viewerName = sanitizeSourceDevicePromptToken(
    source.viewerDeviceName || source.viewerDeviceId,
    ASSISTANT_SOURCE_DEVICE_LIMITS.maxDeviceNameChars,
  );
  const viewerPlatform = normalizeAssistantViewerPlatform(source.viewerPlatform) ?? "unknown";
  const localHostId = sanitizeSourceDevicePromptToken(source.localHostId, ASSISTANT_SOURCE_DEVICE_LIMITS.maxDeviceIdChars);
  const localHostName = sanitizeSourceDevicePromptToken(
    source.localHostName || source.localHostId,
    ASSISTANT_SOURCE_DEVICE_LIMITS.maxDeviceNameChars,
  );
  if (!viewerName && !localHostId && !source.clientKind) return "";

  const effectiveKind: AssistantClientKind | undefined =
    source.clientKind ?? (localHostId ? "desktop" : inferAssistantClientKindFromPlatform(source.viewerPlatform));
  const kindLabel = effectiveKind ? ASSISTANT_CLIENT_KIND_ZH[effectiveKind] : "客户端";
  const viewerLabel = viewerName || "未知设备";

  if (localHostId) {
    const statusLabel = source.localHostOnline === false ? "离线" : "在线";
    return `[当前消息发送设备：${kindLabel} · viewer="${viewerLabel}"（${viewerPlatform}），所在本机电脑 hostId="${localHostId}"（名称="${localHostName}"，状态=${statusLabel}）。用户说「我目前正在用的电脑 / 本机 / 这台电脑」即指此 hostId]`;
  }
  if (effectiveKind === "desktop") {
    return `[当前消息发送设备：桌面端 · viewer="${viewerLabel}"（${viewerPlatform}），未绑定本机电脑主机]`;
  }
  return `[当前消息发送设备：${kindLabel} · viewer="${viewerLabel}"（${viewerPlatform}），非电脑主机]`;
}

/**
 * Multimodal attachment bounds for Personal Assistant messages (`POST /v1/assistant/messages`
 * and authenticated `GET /v1/assistant/attachments/:id`).
 *
 * Rationale:
 * - `maxImages` (6) aligns with `PUT_LIMITS.files` while covering 4-image ACP turns plus
 *   multi-screenshot cloud turns without overflowing WS or vision budgets.
 * - `maxImageBytes` (5 MiB) aligns with `PUT_LIMITS.fileBytes` and stays below upstream
 *   vision payload ceilings across Anthropic, OpenAI, and Gemini.
 * - `maxTotalBytes` (12 MiB) bounds total decoded attachment disk usage per turn.
 * - `maxRequestBodyBytes` (18 MiB) covers ~12 MiB decoded images after 4/3 base64 expansion
 *   plus message text and JSON envelope overhead.
 * - `allowedImageMimes` strictly permits safe raster formats and excludes scriptable types
 *   such as `image/svg+xml` and `text/html`.
 */
export const ASSISTANT_ATTACHMENT_LIMITS = {
  maxImages: 6,
  maxImageBytes: 5 * 1024 * 1024,
  maxTotalBytes: 12 * 1024 * 1024,
  maxRequestBodyBytes: 18 * 1024 * 1024,
  maxNameChars: 160,
  allowedImageMimes: ["image/png", "image/jpeg", "image/webp", "image/gif"] as const,
} as const;

export type AssistantAttachmentMime = (typeof ASSISTANT_ATTACHMENT_LIMITS.allowedImageMimes)[number];

/** Relative REST prefix for authenticated Personal Assistant attachment downloads. */
export const ASSISTANT_ATTACHMENTS_PREFIX = "/v1/assistant/attachments";

/** Persisted & wire-visible attachment metadata on an `AssistantItem` (never carries raw multi-MB base64 in SQLite/WS). */
export interface AssistantItemAttachment {
  /** Opaque random attachment ID (URL-safe; maps to a controlled random filename on Relay disk). */
  id: string;
  kind: "image" | "file" | "sticker" | "video" | "audio" | "svg";
  /** Sanitized display basename (no path separators or traversal sequences). */
  name: string;
  mime: string;
  /** Decoded byte length on Relay disk. */
  size: number;
  width?: number;
  height?: number;
  /** Optional audio/video playback duration in seconds. */
  durationSec?: number;
  /** Optional human-readable caption (e.g. sticker caption or media title). */
  caption?: string;
  /** Optional searchable tags (e.g. sticker emotion / style tags). */
  tags?: string[];
  /** Optional originating SDK plugin ID (e.g. `image-gen`, `sticker-studio`, `video-gen`). */
  pluginId?: string;
  /** Relative authenticated Relay fetch URL (e.g. `/v1/assistant/attachments/<id>` or `/v1/assistant/media/<id>`). */
  url?: string;
  /** Ephemeral client-side preview URL for optimistic/mock rendering (never stored by Relay). */
  previewUrl?: string;
}

/** Structured image upload item sent inside `POST /v1/assistant/messages`. */
export interface AssistantImageUploadInput {
  name: string;
  mime: string;
  /** Raw base64 bytes (or `data:<mime>;base64,<payload>` data URI normalized by Relay). */
  data: string;
  width?: number;
  height?: number;
}

export interface AssistantItem {
  id: string;
  ts: number;
  role: "user" | "assistant" | "notice";
  text: string;
  /** How it was said; voice items come from the live call transcript. */
  via?: "text" | "voice";
  /** Structured multimodal attachments (images/files) stored on Relay disk and served via authenticated REST. */
  attachments?: AssistantItemAttachment[];
  /** Verified sender-device metadata recorded by Relay for user turns (never injected into visible `text`). */
  sourceDevice?: AssistantSourceDevice;
  /** First-class channel origin metadata for cross-channel bidirectional timeline mirroring. */
  origin?: AssistantOrigin;
  /** Autonomous-first triage tier associated with this item when applicable. */
  triageTier?: AssistantTriageTier;
  /** Clickable inline source/task anchors embedded inside natural-prose assistant replies. */
  anchors?: AssistantInlineAnchor[];
  /** Optional collapsible detail rows for multi-task inline-prose replies. */
  collapsibleDetails?: AssistantCollapsibleDetail[];
  /** Lightweight action buttons attached ONLY when genuine human action or ack is required. */
  actions?: AssistantInlineAction[];
  /** Optional incident key linking an ordinary assistant item to Ack-Stop state synchronization. */
  incidentKey?: string;
  /** True once the owner has acknowledged this item's incident via Ack-Stop. */
  acknowledged?: boolean;
  /** Epoch ms when Ack-Stop was recorded on this item. */
  acknowledgedAt?: number;
  /** Human-readable channel/actor label that acknowledged this item. */
  acknowledgedBy?: string;
  /** What the assistant looked at or did for this answer, one short label each. */
  steps?: string[];
  /** Live or settled model thinking / reasoning trace for expandable inspection. */
  thinking?: string;
  /** True while thinking chunks are actively arriving before final answer tokens complete. */
  thinkingStreaming?: boolean;
  /** Structured per-step execution trace with live running/done/error status. */
  traceSteps?: AssistantTraceStep[];
  /** True while this assistant turn is still actively streaming or executing tools. */
  streaming?: boolean;
  action?: AssistantAction;
  connectorSetupCard?: import("./connectorSetup.ts").ConnectorSetupCardPayload;
  notice?: Notice;
  error?: boolean;
}
export type AssistantMessage = AssistantItem;

/** Something the person asked to be reminded of: at a time, or when an agent stops. */
export interface Reminder {
  id: string;
  text: string;
  createdAt: number;
  dueAt?: number;
  agent?: string;
  /** With `agent`: fire when it needs you (`blocked`) or stops working (`finished`). */
  until?: "blocked" | "finished";
}

export interface AssistantState {
  items: AssistantItem[];
  /** True while the assistant is working on an answer. */
  busy: boolean;
  /** Whether the relay has a text model configured. */
  ready: boolean;
  /** Whether live voice (MOSS-Live) is configured on the relay. */
  voice: boolean;
  model?: string;
  reminders: Reminder[];
  /** Older relays leave it out: they always ask first. */
  settings?: AssistantSettings;
  /** Lightweight cloud memory mesh counts for quick badges in Personal Assistant UI. */
  memorySummary?: {
    totalNodes: number;
    totalEdges: number;
    hotCount: number;
    pinnedCount: number;
    revision: number;
  };
}

// ---------------------------------------------------------------------------
// Cloud-DB Associative Mesh Memory (HippoRAG PPR + ACT-R / Ebbinghaus + Rust)
// ---------------------------------------------------------------------------

/** Temporal decay class of a memory node in the memory lifecycle model. */
export type AssistantMemoryTemporalKind =
  | "current_state"
  | "recent_pattern"
  | "stable_preference"
  | "episodic"
  | "commitment"
  | "understanding";

/** Attention heat tier computed from Ebbinghaus recency + graph link mass. */
export type AssistantMemoryTier = "hot" | "warm" | "cold" | "dormant";

/** Epistemic validity state — strictly separate from attention/recall frequency. */
export type AssistantMemoryValidity = "current" | "needs_review" | "disputed" | "historical";

/** Provenance authority — owner rules are never silently overturned by inferred contradictions. */
export type AssistantMemoryAuthority = "owner" | "assistant" | "inferred";

/** Typed associative relation between two memory nodes in the cloud mesh. */
export type AssistantMemoryEdgeRelation =
  | "related"
  | "support"
  | "contradict"
  | "supplement"
  | "co_recalled"
  | "supersedes";

/** Origin of an associative edge. */
export type AssistantMemoryEdgeOrigin = "auto" | "assistant" | "owner";

/** Channel/surface that originated or reinforced a memory node. */
export type AssistantMemorySourceKind =
  | "chat"
  | "voice"
  | "agent_turn"
  | "calendar_task"
  | "notice"
  | "manual";

/** Structured provenance link attached to a memory node (supports one-click jump back). */
export interface AssistantMemorySource {
  kind: AssistantMemorySourceKind;
  deviceId?: string;
  deviceName?: string;
  spaceName?: string;
  agentKey?: string;
  agentTitle?: string;
  harness?: string;
  sessionKey?: string;
  taskId?: string;
  taskTitle?: string;
  noticeId?: string;
  excerpt?: string;
  at: number;
}

/** Historical snapshot recorded whenever a memory evolves ("曾觉得… -> 现在觉得…"). */
export interface AssistantMemoryEvolution {
  version: number;
  previousFact: string;
  reason?: string;
  at: number;
}

/** One node in the assistant's cloud-DB associative memory mesh. */
export interface AssistantMemoryNode {
  id: string;
  fact: string;
  summary?: string;
  category?: string;
  tags: string[];
  temporalKind: AssistantMemoryTemporalKind;
  authority: AssistantMemoryAuthority;
  validity: AssistantMemoryValidity;
  /** Epistemic confidence in [0, 1]. Recall count MUST NEVER inflate confidence. */
  confidence: number;
  /** Number of independent supporting observations (>= 1). */
  sourceCount: number;
  /** Salience / attention in [0, 1] computed from Ebbinghaus decay + graph link mass. */
  attention: number;
  /** Computed heat tier from `attention` and `pinned`. */
  tier: AssistantMemoryTier;
  pinned: boolean;
  version: number;
  recallCount: number;
  lastRecalledAt?: number;
  /** Number of turns where this memory genuinely contributed to a reply or was explicitly used (never inflates confidence). */
  usefulCount?: number;
  lastUsedAt?: number;
  createdAt: number;
  updatedAt: number;
  sourceQuote?: string;
  appliesTo?: string;
  falsifiedBy?: string;
  /** Canonical topic/slot key for in-place evolution (prevents duplicate fragment nodes). */
  topicKey?: string;
  /** Structured provenance observations (agent turns, calendar tasks, chat, voice, manual). */
  sources?: AssistantMemorySource[];
  /** Calendar task IDs explicitly bound to this memory node. */
  linkedTaskIds?: string[];
  evolution?: AssistantMemoryEvolution[];
}

/** One weighted associative edge linking two memory nodes. */
export interface AssistantMemoryEdge {
  id: string;
  sourceId: string;
  targetId: string;
  relation: AssistantMemoryEdgeRelation;
  /** Normalized strength in (0, 1]. Strengthened via Hebbian co-activation or explicit review. */
  weight: number;
  origin: AssistantMemoryEdgeOrigin;
  reason?: string;
  createdAt: number;
  updatedAt: number;
}

/** One ranked retrieval hit from the Rust associative mesh engine. */
export interface AssistantMemorySearchHit {
  node: AssistantMemoryNode;
  /** Final fused score (lexical BM25 + HippoRAG PPR graph activation + Ebbinghaus recency + pin/authority). */
  score: number;
  lexicalScore: number;
  graphScore: number;
  recencyScore: number;
  /** 0 = direct lexical match, 1 = 1-hop associative leap, 2 = 2-hop associative leap. */
  hop: 0 | 1 | 2;
  viaNodeIds: string[];
  viaEdgeIds: string[];
  matchedTerms: string[];
}

export interface AssistantMemoryMeshStats {
  totalNodes: number;
  totalEdges: number;
  byTier: Record<AssistantMemoryTier, number>;
  byValidity: Record<AssistantMemoryValidity, number>;
  pinnedCount: number;
  revision: number;
  engine: "rust-wasm" | "ts-fallback";
  indexBuildMs: number;
  lastQueryMs: number;
  /** Real memory utilization & quality metrics (optional for backwards compatibility). */
  recalledNodes?: number;
  neverRecalledNodes?: number;
  durableNodes?: number;
  transientNodes?: number;
  totalRecallHits?: number;
  recalledRatePct?: number;
  /** Memory V2 tiered & honest utilization breakdown. */
  coreNodes?: number;
  archivalNodes?: number;
  usefulNodes?: number;
  totalUsefulHits?: number;
  effectiveUtilizationPct?: number;
  admissionBlockedCount?: number;
  /** Unified hit-rate visualization summary (optional for backwards compatibility). */
  activeNodes?: number;
  totalRecalls?: number;
  totalUseful?: number;
  utilizationRatePct?: number;
  highHitNodes?: number;
  needsVerificationNodes?: number;
  unhitNodes?: number;
}

/**
 * Shared thresholds & scaling constants for memory hit-rate classification and sorting.
 * - `percentScale`: converts [0, 1] ratios to integer 0..100 percentages.
 * - `highHitRatePctThreshold`: minimum adoption/recall percentage (>= 50%) considered high-hit.
 * - `attentionTieEpsilon`: float epsilon separating attention scores in canonical ordering.
 */
export const ASSISTANT_MEMORY_HIT_RATE = {
  percentScale: 100,
  highHitRatePctThreshold: 50,
  attentionTieEpsilon: 1e-6,
} as const;

export type AssistantMemoryHitBucket = "high_hit" | "needs_verification" | "never_recalled";

export type AssistantMemorySortKey =
  | "default"
  | "hit_rate_desc"
  | "useful_desc"
  | "recall_desc"
  | "updated_desc";

export interface AssistantMemoryHitSummary {
  totalNodes: number;
  activeNodes: number;
  recalledNodes: number;
  neverRecalledNodes: number;
  usefulNodes: number;
  unhitNodes: number;
  highHitNodes: number;
  needsVerificationNodes: number;
  totalRecalls: number;
  totalUseful: number;
  utilizationRatePct: number;
  recalledRatePct: number;
  effectiveUtilizationPct: number;
}

export function normalizeMemoryHitCount(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/** Overall or per-item adoption/recall percentage bounded cleanly to [0, 100] with zero-recall safety. */
export function computeMemoryUtilizationRatePct(totalUseful: number, totalRecalls: number): number {
  const useful = normalizeMemoryHitCount(totalUseful);
  const recalls = normalizeMemoryHitCount(totalRecalls);
  if (recalls <= 0) return 0;
  return Math.min(
    ASSISTANT_MEMORY_HIT_RATE.percentScale,
    Math.round((useful / recalls) * ASSISTANT_MEMORY_HIT_RATE.percentScale),
  );
}

/** Returns integer hit-rate percentage [0, 100] for recalled nodes, or `null` when never recalled. */
export function computeMemoryNodeHitRatePct(
  node: Pick<AssistantMemoryNode, "recallCount" | "usefulCount">,
): number | null {
  const recalls = normalizeMemoryHitCount(node.recallCount);
  if (recalls <= 0) return null;
  return computeMemoryUtilizationRatePct(node.usefulCount ?? 0, recalls);
}

/** Classifies a memory node into one of 3 disjoint hit-efficiency buckets. */
export function classifyMemoryHitBucket(
  node: Pick<AssistantMemoryNode, "recallCount" | "usefulCount">,
): AssistantMemoryHitBucket {
  const recalls = normalizeMemoryHitCount(node.recallCount);
  const useful = normalizeMemoryHitCount(node.usefulCount);
  if (recalls <= 0) {
    return useful > 0 ? "high_hit" : "never_recalled";
  }
  const ratePct = computeMemoryUtilizationRatePct(useful, recalls);
  return useful > 0 && ratePct >= ASSISTANT_MEMORY_HIT_RATE.highHitRatePctThreshold
    ? "high_hit"
    : "needs_verification";
}

/** Formats canonical per-item usage pair (`采用 N 次 · 召回 M 次`). */
export function formatMemoryUsagePair(
  node: Pick<AssistantMemoryNode, "recallCount" | "usefulCount">,
): string {
  const useful = normalizeMemoryHitCount(node.usefulCount);
  const recalls = normalizeMemoryHitCount(node.recallCount);
  return `采用 ${useful} 次 · 召回 ${recalls} 次`;
}

/** Formats honest per-item hit-rate label without `NaN%` or misleading `0%` on never-recalled items. */
export function formatMemoryHitRateBadge(
  node: Pick<AssistantMemoryNode, "recallCount" | "usefulCount">,
): string {
  const recalls = normalizeMemoryHitCount(node.recallCount);
  const useful = normalizeMemoryHitCount(node.usefulCount);
  if (recalls <= 0) {
    return useful > 0 ? `已采用 ${useful} 次` : "尚未召回";
  }
  const pct = computeMemoryUtilizationRatePct(useful, recalls);
  return `命中率 ${pct}%`;
}

/** Returns true when a memory node is active (not archived as `historical`). */
export function isMemoryNodeActive(node: Pick<AssistantMemoryNode, "validity">): boolean {
  return node.validity !== "historical";
}

/** Single-source predicate matching hit-efficiency buckets & `unhit` strictly over active nodes. */
export function matchesMemoryHitFilter(
  node: Pick<AssistantMemoryNode, "recallCount" | "usefulCount" | "validity">,
  hitFilter: AssistantMemoryHitBucket | "unhit",
): boolean {
  if (!isMemoryNodeActive(node)) return false;
  if (hitFilter === "unhit") return normalizeMemoryHitCount(node.usefulCount) === 0;
  return classifyMemoryHitBucket(node) === hitFilter;
}

/**
 * Computes aggregate hit-rate, adoption, recall, and disjoint bucket counts strictly over active
 * (non-`historical`) memory nodes so archived duplicates never double-count or distort denominators.
 * Guarantees:
 * - `highHitNodes + needsVerificationNodes + neverRecalledNodes === activeNodes`
 * - `usefulNodes + unhitNodes === activeNodes`
 */
export function computeMemoryMeshHitSummary(
  nodes: Iterable<Pick<AssistantMemoryNode, "recallCount" | "usefulCount" | "validity">>,
): AssistantMemoryHitSummary {
  let totalNodes = 0;
  let activeNodes = 0;
  let recalledNodes = 0;
  let neverRecalledNodes = 0;
  let usefulNodes = 0;
  let unhitNodes = 0;
  let highHitNodes = 0;
  let needsVerificationNodes = 0;
  let totalRecalls = 0;
  let totalUseful = 0;

  for (const node of nodes) {
    totalNodes += 1;
    if (!isMemoryNodeActive(node)) continue;
    activeNodes += 1;
    const rc = normalizeMemoryHitCount(node.recallCount);
    const uc = normalizeMemoryHitCount(node.usefulCount);
    totalRecalls += rc;
    totalUseful += uc;
    if (rc > 0) recalledNodes += 1;
    if (uc > 0) usefulNodes += 1;
    else unhitNodes += 1;
    const bucket = classifyMemoryHitBucket(node);
    if (bucket === "high_hit") highHitNodes += 1;
    else if (bucket === "needs_verification") needsVerificationNodes += 1;
    else neverRecalledNodes += 1;
  }

  const scale = ASSISTANT_MEMORY_HIT_RATE.percentScale;
  const recalledRatePct = activeNodes > 0 ? Number(((recalledNodes * scale) / activeNodes).toFixed(1)) : 0;
  const effectiveUtilizationPct = activeNodes > 0 ? Number(((usefulNodes * scale) / activeNodes).toFixed(1)) : 0;
  const utilizationRatePct = computeMemoryUtilizationRatePct(totalUseful, totalRecalls);

  return {
    totalNodes,
    activeNodes,
    recalledNodes,
    neverRecalledNodes,
    usefulNodes,
    unhitNodes,
    highHitNodes,
    needsVerificationNodes,
    totalRecalls,
    totalUseful,
    utilizationRatePct,
    recalledRatePct,
    effectiveUtilizationPct,
  };
}

/** Strict deterministic total-order comparator for memory list sorting across Desktop & Mobile. */
export function compareMemoryNodesBySort(
  a: AssistantMemoryNode,
  b: AssistantMemoryNode,
  sort: AssistantMemorySortKey,
): number {
  const usefulA = normalizeMemoryHitCount(a.usefulCount);
  const usefulB = normalizeMemoryHitCount(b.usefulCount);
  const recallA = normalizeMemoryHitCount(a.recallCount);
  const recallB = normalizeMemoryHitCount(b.recallCount);
  const rateRawA = computeMemoryNodeHitRatePct(a);
  const rateRawB = computeMemoryNodeHitRatePct(b);
  const rateRankA = rateRawA !== null ? rateRawA : usefulA > 0 ? ASSISTANT_MEMORY_HIT_RATE.percentScale : -1;
  const rateRankB = rateRawB !== null ? rateRawB : usefulB > 0 ? ASSISTANT_MEMORY_HIT_RATE.percentScale : -1;

  if (sort === "hit_rate_desc") {
    if (rateRankA !== rateRankB) return rateRankB - rateRankA;
    if (usefulA !== usefulB) return usefulB - usefulA;
    if (recallA !== recallB) return recallB - recallA;
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    return a.id.localeCompare(b.id);
  }
  if (sort === "useful_desc") {
    if (usefulA !== usefulB) return usefulB - usefulA;
    if (rateRankA !== rateRankB) return rateRankB - rateRankA;
    if (recallA !== recallB) return recallB - recallA;
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    return a.id.localeCompare(b.id);
  }
  if (sort === "recall_desc") {
    if (recallA !== recallB) return recallB - recallA;
    if (usefulA !== usefulB) return usefulB - usefulA;
    if (rateRankA !== rateRankB) return rateRankB - rateRankA;
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    return a.id.localeCompare(b.id);
  }
  if (sort === "updated_desc") {
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    if (usefulA !== usefulB) return usefulB - usefulA;
    return a.id.localeCompare(b.id);
  }
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  const attDiff = b.attention - a.attention;
  if (Math.abs(attDiff) > ASSISTANT_MEMORY_HIT_RATE.attentionTieEpsilon) return attDiff;
  const confDiff = b.confidence - a.confidence;
  if (Math.abs(confDiff) > ASSISTANT_MEMORY_HIT_RATE.attentionTieEpsilon) return confDiff;
  return a.id.localeCompare(b.id);
}

export interface AssistantMemoryConsolidationResult {
  archived: number;
  merged: number;
  prunedEdges: number;
  promoted: number;
  stats: AssistantMemoryMeshStats;
}

export interface AssistantMemoryResetResult {
  removedNodes: number;
  removedEdges: number;
  keptNodes: number;
  seededNodes: number;
  stats: AssistantMemoryMeshStats;
}

export interface AssistantMemoryListResponse {
  nodes: AssistantMemoryNode[];
  edges: AssistantMemoryEdge[];
  hits?: AssistantMemorySearchHit[];
  stats: AssistantMemoryMeshStats;
}

export interface AssistantMemorySearchResponse {
  query: string;
  hits: AssistantMemorySearchHit[];
  edges: AssistantMemoryEdge[];
  stats: AssistantMemoryMeshStats;
}

export interface AssistantMemoryCreateInput {
  fact: string;
  summary?: string;
  category?: string;
  tags?: string[];
  temporalKind?: AssistantMemoryTemporalKind;
  authority?: AssistantMemoryAuthority;
  confidence?: number;
  pinned?: boolean;
  sourceQuote?: string;
  appliesTo?: string;
  falsifiedBy?: string;
  topicKey?: string;
  sources?: AssistantMemorySource[];
  linkedTaskIds?: string[];
  evolutionReason?: string;
  linkTo?: Array<{ targetId: string; relation?: AssistantMemoryEdgeRelation; weight?: number; reason?: string }>;
}

export interface AssistantMemoryPatchInput {
  fact?: string;
  summary?: string;
  category?: string | null;
  tags?: string[];
  temporalKind?: AssistantMemoryTemporalKind;
  validity?: AssistantMemoryValidity;
  confidence?: number;
  pinned?: boolean;
  sourceQuote?: string | null;
  appliesTo?: string | null;
  falsifiedBy?: string | null;
  topicKey?: string | null;
  sources?: AssistantMemorySource[];
  linkedTaskIds?: string[];
  evolutionReason?: string;
}

export interface AssistantMemoryEdgeInput {
  sourceId: string;
  targetId: string;
  relation?: AssistantMemoryEdgeRelation;
  weight?: number;
  origin?: AssistantMemoryEdgeOrigin;
  reason?: string;
}

/** Centralized bounded limits for cloud associative memory mesh storage & API. */
export const ASSISTANT_MEMORY_LIMITS = {
  maxNodes: 2_000,
  maxEdges: 12_000,
  maxFactChars: 480,
  maxSummaryChars: 160,
  maxCategoryChars: 32,
  maxTagsPerNode: 12,
  maxTagChars: 32,
  maxQuoteChars: 320,
  maxTopicKeyChars: 96,
  maxSourcesPerNode: 12,
  maxLinkedTaskIds: 12,
  maxSourceExcerptChars: 200,
  maxSourceLabelChars: 96,
  maxEvolutionEntries: 12,
  maxSearchLimit: 50,
  defaultSearchLimit: 12,
  maxAutoLinksPerWrite: 6,
  halfLifeSec: {
    current_state: 6 * 3_600,
    recent_pattern: 3 * 86_400,
    commitment: 7 * 86_400,
    episodic: 14 * 86_400,
    stable_preference: 30 * 86_400,
    understanding: 30 * 86_400,
  },
} as const;

// ---------------------------------------------------------------------------
// Logs: the relay's own events plus what phones and computers upload
// ---------------------------------------------------------------------------

export type LogLevel = "debug" | "info" | "warn" | "error";

/** One line a phone or computer uploads (`log` frame or POST /v1/logs). Never tokens or keys. */
export interface ClientLogEntry {
  ts: number;
  level: LogLevel;
  /** Short dotted area, e.g. link, rpc, stream, js, voice, update, pair, send, create. */
  kind: string;
  /** One line, at most ~500 characters; message text inside is clipped to ~200. */
  msg: string;
  data?: Record<string, unknown>;
}

// Dictation (speech to text on the relay, for quick voice input on computers)
//
// GET  /v1/transcribe  (viewer)  -> TranscribeInfo   (whether the relay can do it, with which service)
// POST /v1/transcribe  (viewer)  body: the recording, raw, with its Content-Type (one of
//      TRANSCRIBE_FORMATS); query ?language=zh|en|auto&durationMs=<length the client measured>
//      -> TranscribeResult.  400 empty or wrong type, 413 over TRANSCRIBE_LIMITS.maxBytes,
//      429 over the per-device rate, 503 `unsupported` when no speech-to-text service is set up,
//      502/504 when the service failed or did not answer. The relay keeps neither audio nor text.

/** Audio types POST /v1/transcribe takes. */
export const TRANSCRIBE_FORMATS: readonly string[] = ["audio/webm", "audio/ogg", "audio/wav", "audio/x-wav", "audio/mpeg", "audio/mp4", "audio/m4a", "audio/x-m4a", "audio/flac"];

/** Per request and per device. */
export const TRANSCRIBE_LIMITS = { maxBytes: 10 * 1024 * 1024, maxSeconds: 300, perMinute: 20, concurrent: 2 } as const;

export interface TranscribeInfo {
  available: boolean;
  /** Service id (a provider id of the relay's settings), never a key or address. */
  provider?: string;
  model?: string;
  /** Why it is not available, in Chinese for the settings screen. */
  reason?: string;
  maxBytes: number;
  maxSeconds: number;
  formats: readonly string[];
}

export interface TranscribeResult {
  text: string;
  provider: string;
  model: string;
  /** Time the service took. */
  ms: number;
  language?: string;
}

/** A stored log line, as GET /v1/logs returns it. */
export interface LogEntry extends ClientLogEntry {
  id: number;
  /** Who wrote it: the relay itself, or the kind of device that uploaded it. */
  source: "relay" | DeviceKind;
  /** Device the line is from or about. */
  device?: string;
  deviceName?: string;
}

// ---------------------------------------------------------------------------
// Terminal stream
// ---------------------------------------------------------------------------

/** What a viewer's own terminal looks like, reported by the client to `hc` for display queries. */
export interface TerminalDisplay {
  fg?: string | null;
  bg?: string | null;
  cursor?: string | null;
  /** Cell size in physical/CSS pixels: `[width, height]`. */
  cell?: [number, number] | null;
}

/** Raw PTY bytes from a live terminal stream (`raw: true`), base64-encoded. */
export interface TerminalDataEvent {
  kind: "terminal_data";
  seq: number;
  /** Raw UTF-8 / VT bytes from the PTY stream, base64-encoded. */
  data: string;
  cols?: number;
  rows?: number;
  at: number;
}

/**
 * `stream_subscribe` params of `stream: "terminal"`. Hosts ignore fields they
 * do not know, so a viewer can always send all of them.
 */
export interface TerminalStreamParams {
  agent: string;
  /** Lines of history above the screen (hosts default to 120, at most 600). */
  history?: number;
  /**
   * Ask for `terminal_rows` events (only the lines that changed) instead of a
   * whole `terminal` screen on every paint (`rows: true`), or pass initial row count
   * when `raw: true`. Hosts before this ignore it and keep sending `terminal` events.
   */
  rows?: boolean | number;
  /**
   * `false`: no screen at all, only `queue` notices (the message box needs no
   * picture). Hosts before this still send screens, which the viewer drops.
   */
  screen?: boolean;
  /**
   * `true`: stream raw PTY bytes (`TerminalDataEvent`) for native terminal emulators
   * supporting Kitty graphics, text sizing and keyboard protocols. Older hosts ignore
   * this and fall back to `terminal_rows` / `terminal`.
   */
  raw?: boolean;
  cols?: number;
  display?: TerminalDisplay;
}

/**
 * Turns one list of lines into the next: every line, or the lines dropped
 * from the top (a scroll) plus the lines that differ after that.
 */
export interface RowsChange {
  /** Every line; replaces all. When present the other fields are absent. */
  lines?: string[];
  /** Lines dropped from the top first. */
  shift?: number;
  /** Line count afterwards: lines past it go, new ones start as "". */
  length?: number;
  /** Changed lines as [index after the shift, line]. */
  set?: Array<[number, string]>;
}

/**
 * A terminal paint as SGR-colored lines (history first, like the `ansi` of
 * `terminal.read` split at "\n"), relative to the previous event of the same
 * stream. The first event carries `lines`. Apply with `applyRows`.
 */
export interface TerminalRowsEvent extends RowsChange {
  kind: "terminal_rows";
  /** 1 on the first event of a stream, then +1. A gap means one was missed: subscribe again. */
  seq: number;
  /** Terminal size in cells; 0 when the source does not say (the herdr terminal app). */
  cols: number;
  rows: number;
  at: number;
}

/** How far the content moved up between two paints: the shift that keeps the most lines in place. */
function scrolledBy(prev: readonly string[], next: readonly string[]): number {
  if (!prev.length || !next.length) return 0;
  // A positive shift can retain at most prev.length - 1 rows. Zero wins ties.
  // Bypass the history index on a stationary paint (cursor, progress row, append).
  if (prev.length <= next.length) {
    let misses = 0;
    for (let i = 0; i < prev.length; i++) if (prev[i] !== next[i] && ++misses > 1) break;
    if (misses <= 1) return 0;
  }
  // A complete one-line scroll beats every larger shift. Row zero is
  // sampled, so a non-empty match at index one is always eligible.
  if (prev.length <= next.length && next[0] && prev[1] === next[0]) {
    let i = 2;
    while (i < prev.length && prev[i] === next[i - 1]) i++;
    if (i === prev.length) return 1;
  }
  // Only sampled new rows can nominate shifts. Index those names instead of
  // retaining an array for every distinct row in the entire scrollback.
  const where = new Map<string, number[]>();
  const step = Math.max(1, Math.floor(next.length / 16));
  for (let i = 0; i < next.length; i += step) {
    const line = next[i]!;
    if (line && !where.has(line)) where.set(line, []);
  }
  if (!where.size) return 0;
  let remaining = where.size;
  for (let j = 0; j < prev.length && remaining; j++) {
    const at = where.get(prev[j]!);
    if (at && at.length < 4 && at.push(j) === 4) remaining--;
  }
  const candidates = new Set<number>([0]);
  for (let i = 0; i < next.length; i += step) {
    for (const j of where.get(next[i]!) ?? []) if (j > i) candidates.add(j - i);
  }
  let best = 0;
  let bestHits = -1;
  for (const k of candidates) {
    let hits = 0;
    const n = Math.min(next.length, prev.length - k);
    if (n < bestHits || (n === bestHits && k >= best)) continue;
    for (let i = 0; i < n; i++) if (next[i] === prev[i + k]) hits++;
    if (hits > bestHits || (hits === bestHits && k < best)) {
      best = k;
      bestHits = hits;
    }
  }
  return best;
}

/** The change from `prev` to `next` as a shift plus changed lines (never `lines`). */
export function diffRows(prev: readonly string[], next: readonly string[]): RowsChange {
  const shift = scrolledBy(prev, next);
  const set: Array<[number, string]> = [];
  for (let i = 0; i < next.length; i++) if ((prev[i + shift] ?? "") !== next[i]) set.push([i, next[i]!]);
  const out: RowsChange = { length: next.length };
  if (shift) out.shift = shift;
  if (set.length) out.set = set;
  return out;
}

/** What to send for `next` after `prev`: the diff, or every line when that is not larger. Null when nothing changed. */
export function rowsChange(prev: readonly string[] | null, next: readonly string[]): RowsChange | null {
  if (!prev) return { lines: [...next] };
  const d = diffRows(prev, next);
  if (!d.shift && !d.set && d.length === prev.length) return null;
  const diffSize = (d.set ?? []).reduce((n, [, line]) => n + line.length + 8, 24);
  // Stop as soon as the full frame would exceed the delta. Ties still send lines.
  let fullSize = 0;
  for (let i = 0; i < next.length; i++) {
    if (i in next) fullSize += next[i]!.length + 3;
    if (fullSize > diffSize) return d;
  }
  return { lines: [...next] };
}

/** Upper bound on terminal row array length in `applyRows` so untrusted frames cannot trigger OOM DoS. */
export const MAX_TERMINAL_ROWS_LENGTH = 50_000;

/** Applies a `RowsChange` (a `terminal_rows` event) to the lines it was made against. */
export function applyRows(prev: readonly string[], change: RowsChange): string[] {
  if (Array.isArray(change.lines)) {
    const bounded = change.lines.length > MAX_TERMINAL_ROWS_LENGTH ? change.lines.slice(-MAX_TERMINAL_ROWS_LENGTH) : change.lines;
    return bounded.map(String);
  }
  const shift = typeof change.shift === "number" && Number.isFinite(change.shift) && change.shift > 0 ? Math.trunc(change.shift) : 0;
  const out = prev.slice(shift);
  const length =
    typeof change.length === "number" && Number.isInteger(change.length) && change.length >= 0
      ? Math.min(change.length, MAX_TERMINAL_ROWS_LENGTH)
      : Math.min(out.length, MAX_TERMINAL_ROWS_LENGTH);
  while (out.length < length) out.push("");
  out.length = length;
  for (const [i, line] of Array.isArray(change.set) ? change.set : []) {
    if (Number.isInteger(i) && i >= 0 && i < length && typeof line === "string") out[i] = line;
  }
  return out;
}

// ---------------------------------------------------------------------------
// WebSocket frames (JSON text frames, one message each)
// ---------------------------------------------------------------------------

export type StreamKind = "terminal" | "session" | "portal";

/** Events emitted over a `"session"` stream subscription. */
export type SessionStreamEvent =
  | { kind: "session"; event: ConvEvent; at: number }
  | { kind: "alive"; at: number }
  | { kind: "stale"; message?: string; at: number }
  | {
      kind: "session_replace";
      sessionKey: string;
      events: ConvEvent[];
      reason?: "clear" | "rewind" | "truncate" | "rotate";
      more?: boolean;
      nextBefore?: string | null;
      boundaryTs?: number;
      at?: number;
    }
  | {
      kind: "session_cleared";
      prevSessionKey?: string;
      nextSessionKey?: string | null;
      command?: string;
      boundaryTs: number;
      at?: number;
    };

/** Unified stream event payloads emitted inside `stream_event` frames across terminal, session, and portal streams. */
export type StreamEvent =
  | SessionStreamEvent
  | PortalStreamEvent
  | TerminalRowsEvent
  | TerminalDataEvent
  | { kind: "terminal"; screen: RpcResult<"terminal.read">; at: number }
  | { kind: "queue"; items: unknown[]; at?: number };

/** Client (host or viewer) -> relay. */
export type ClientFrame =
  /** First frame from a host or viewer: what it can do and which build it runs. */
  | { type: "hello"; version: number; platform?: string; sources?: AgentSource[]; appVersion?: string; appBuild?: string; tools?: Device["tools"] }
  /** Host publishes its whole agent list (replaces the previous one). */
  | { type: "agents"; agents: Agent[] }
  /** Call a method on a host. `to` is the target deviceId. */
  | { type: "rpc"; id: string; to: string; method: RpcMethod; params: unknown }
  /** Host answers an rpc it received. */
  | { type: "rpc_result"; id: string; result?: unknown; error?: RpcError }
  /** Start a long-lived host stream; `id` is scoped to the viewer connection. */
  | { type: "stream_subscribe"; id: string; to?: string; from?: string; stream: StreamKind; params: unknown }
  | { type: "stream_unsubscribe"; id: string; to?: string; from?: string }
  /** Host -> relay stream lifecycle and data frames. */
  | { type: "stream_open"; id: string; result?: unknown; error?: RpcError }
  | { type: "stream_event"; id: string; event: unknown }
  /** Host -> relay incremental ACP assistant turn stream (thinking, tool steps, text deltas). */
  | { type: "acp_stream"; streamId: string; event: AcpPromptStreamEvent }
  /** Viewer -> relay throttled privacy-safe owner presence & activity telemetry. */
  | { type: "viewer_activity"; surface: ViewerActivityFrame["surface"]; kind: ViewerActivityFrame["kind"]; label?: string; agentKey?: string; deviceName?: string; ts?: number }
  | { type: "ping"; t: number }
  /** A batch of the client's own log lines (at most 200); stored per device. Older relays ignore it. */
  | { type: "log"; entries: ClientLogEntry[] };

/** Relay -> client. */
export type ServerFrame =
  | {
      type: "welcome";
      version: number;
      serverVersion?: string;
      /** Advertises authenticated binary WebSocket portal video forwarding (`PKV2` / `PKB2` / `PKF1`). */
      binaryPortal?: boolean;
      /** Optional Relay-advertised custom STUN URLs (e.g. built-in UDP reflector) prepended to ICE STUN pools. */
      relayStunUrls?: string[];
      latestRelease?: string;
      tutorialStatus?: TutorialStatus;
      lifecycle?: UserLifecycleState;
      uiState?: SyncedUiStateV1;
      device: Device;
      seq: number;
    }
  | { type: "tutorial_state"; status: TutorialStatus }
  | { type: "lifecycle_state"; lifecycle: UserLifecycleState }
  | { type: "ui_state"; uiState: SyncedUiStateV1 }
  | { type: "release_update"; version: string; ts: number }
  /** Full state snapshot, sent after welcome to every client. */
  | { type: "snapshot"; seq: number; devices: Device[]; agents: Agent[] }
  | { type: "device"; seq: number; device: Device }
  | { type: "device_removed"; seq: number; id: string }
  /** Agents of one host changed (replace all agents of that device). */
  | { type: "agents"; seq: number; deviceId: string; agents: Agent[] }
  /** Forwarded rpc for a host to execute; `from` is the caller deviceId. */
  | { type: "rpc"; id: string; from: string; method: RpcMethod; params: unknown }
  | { type: "rpc_result"; id: string; result?: unknown; error?: RpcError }
  /** Stream subscription forwarded to a host. */
  | { type: "stream_subscribe"; id: string; from: string; stream: StreamKind; params: unknown }
  | { type: "stream_unsubscribe"; id: string; from: string }
  /**
   * A host has accepted a stream subscription. With `error` after it was
   * open: the stream ended (its computer went away); subscribe again later.
   */
  | { type: "stream_open"; id: string; result?: unknown; error?: RpcError }
  /**
   * Incremental terminal/session update from a subscribed host. Terminal
   * streams carry `{ kind: "terminal", screen }` (a whole `terminal.read`
   * result), `TerminalRowsEvent`, `TerminalDataEvent` when `raw: true`, `queue` and `stale` notices.
   */
  | { type: "stream_event"; id: string; event: unknown }
  | { type: "pong"; t: number }
  | { type: "error"; error: RpcError }
  /** Assistant thread: a new item, or a newer version of one with the same id. Sent to viewers. */
  | { type: "assistant_item"; item: AssistantItem }
  | AssistantDeltaServerFrame
  /** The assistant started or stopped working; `label` says on what. */
  | { type: "assistant_busy"; busy: boolean; label?: string }
  /** The thread was cleared or reminders changed: refetch GET /v1/assistant. */
  | { type: "assistant_reset" }
  /** A viewer committed a task or source. Only the version travels over the socket. */
  | { type: "assistant_workspace"; version: number }
  /** The assistant's configuration or a prompt changed (from some phone): refetch what is on screen. */
  | { type: "assistant_config"; rev: number; by?: string; what: "config" | "prompts" }
  /** Cloud associative memory mesh changed (new memory, edit, link, or delete): viewers refetch memory view. */
  | { type: "assistant_memories"; revision: number; by?: string }
  /** Globally synced assistant settings (avatar, custom name, status indicator skin, confirm/plugins) pushed immediately to all viewers. */
  | { type: "assistant_settings"; settings: AssistantSettings; by?: string }
  /** Zero-knowledge Tea House E2EE message push to online viewer devices of room members. */
  | { type: "tea_message"; roomId: string; message: TeaEncryptedMessageEnvelope }
  /** Tea House room membership / sender-key / peer-accept update push. */
  | { type: "tea_room_update"; roomId: string; reason: TeaRoomUpdateReason; room?: TeaRoomSummary }
  /** Tea House lightweight event push (vault sync, invite consumed, peer pin update). */
  | { type: "tea_event"; event: TeaRelayEvent }
  | { type: "connector_ready"; event: import("./connectorSetup.ts").ConnectorReadyEvent }
  | { type: "assistant_event"; kind: "connector_ready"; event: import("./connectorSetup.ts").ConnectorReadyEvent; item?: AssistantItem };

/** GET /v1/notify (WebSocket, viewers only): background push channel; server -> phone JSON text frames. */
export type NotifyFrame = { type: "notice"; notice: Notice } | { type: "hello"; ts: number; relayStunUrls?: string[] };

/**
 * GET /v1/assistant/live?token=... (WebSocket, viewers only): a voice call.
 *
 * Phone -> relay: binary = 16 kHz mono PCM S16LE microphone audio; text = JSON
 * `{action, ...}` limited to LIVE_CLIENT_ACTIONS.
 * Relay -> phone: binary = 48 kHz mono PCM S16LE speech, each preceded by a
 * `response.audio.context` text frame; text = MOSS-Live events (`{action, data}`)
 * plus the relay's own `relay.state` and `relay.task`.
 *
 * Playback receipts follow what the speaker really played. Before
 * `playback.stopped` the phone receipts every chunk it played in full;
 * `played_audio_ms` is all of the answer it played, and the relay turns it into
 * what the service expects (MOSS-Live: only the part of the chunk being played).
 */
export const LIVE_CLIENT_ACTIONS = [
  "mic_state",
  "playback.chunk.completed",
  "playback.completed",
  "playback.stopped",
  "ping",
  "client.ai_telemetry",
] as const;

export type ClientAiTelemetryStage = "init" | "utterance" | "periodic" | "summary";

/**
 * Phone -> relay (`{ action: "client.ai_telemetry", data: ClientAiTelemetry }`):
 * on-device audio DSP, VAD, speaker verification and target-speaker extraction
 * metrics correlated with server-side call turns in `EventLog` (`live.ai`).
 * Consumed by the relay only; never forwarded upstream to the voice service.
 */
export interface ClientAiTelemetry {
  stage: ClientAiTelemetryStage;
  route?: string;
  models?: string[] | string;
  denoise_model?: string;
  tse_enabled?: boolean;
  sv_enabled?: boolean;
  vad_enabled?: boolean;
  denoise_enabled?: boolean;
  enroll_ms?: number;
  threshold?: number;
  prototypes_count?: number;
  kind?: string;
  pass?: boolean;
  sv_score?: number;
  sv_raw?: number;
  sv_proto?: number;
  sv_sess?: number;
  sv_ms?: number;
  used_ms?: number;
  vad_prob?: number;
  raw_dbfs?: number;
  tse_dbfs?: number;
  enh_dbfs?: number;
  tse_atten_db?: number;
  enh_gain_db?: number;
  frames_in?: number;
  frames_out?: number;
  ws_gap_max_ms?: number;
  dpdf_us_avg?: number;
  dpdf_us_max?: number;
  tse_ms_avg?: number;
  tse_ms_max?: number;
  tse_rtf?: number;
  tse_overruns?: number;
  tse_k?: number;
  tse_bypassed?: boolean;
  vad_speech_ratio?: number;
  gated_ratio?: number;
  utterances?: number;
  pass_count?: number;
  mute_count?: number;
  sv_checks?: number;
  sv_passed?: number;
  duration_ms?: number;
  call_ms?: number;
  [key: string]: unknown;
}

export type LiveRelayEvent =
  | { action: "relay.state"; data: { state: "connecting" | "ready" | "closed" | "error"; message?: string } }
  /** A background task the voice assistant handed to the text assistant. */
  | { action: "relay.task"; data: { id: string; title: string; status: "running" | "done" | "failed" } }
  /**
   * A proactive notice arrived during the call. `line` is what the voice will say; `how` tells when:
   * `now` (it is being said through a running task) or `next` (the voice brings it up the next time the person speaks).
   */
  | { action: "relay.notice"; data: { id: string; line: string; how: "now" | "next" } };

// ---------------------------------------------------------------------------
// Assistant REST (device token)
// ---------------------------------------------------------------------------
//
// GET    /v1/assistant                        -> AssistantState
// POST   /v1/assistant/messages  {text?, images?, attachments?, sourceDevice?} -> { item }   (answer arrives as assistant_item frames)
// GET    /v1/assistant/attachments/:id        -> raw attachment bytes (viewer Bearer auth, CSP sandbox)
// POST   /v1/assistant/actions/:id {decision: "confirm"|"cancel"} -> { item }
// DELETE /v1/assistant/thread                 -> { ok: true }  (starts a new conversation)
// DELETE /v1/assistant/reminders/:id          -> { ok: true }
// GET    /v1/assistant/settings               -> AssistantSettings & { default: AssistantConfirm }
// POST   /v1/assistant/settings {confirm}     -> AssistantSettings   (phones see assistant_reset)
//
// Configuration (phones; keys are never sent back)
// GET    /v1/assistant/config                 -> AssistantConfigView
// POST   /v1/assistant/config  AssistantConfigChange -> AssistantConfigView   (409 conflict: rev is old;
//                                              other phones see assistant_config; takes effect at once)
// POST   /v1/assistant/connectors/test {kind, endpoint?, label?} -> AssistantConnectorTestResult
// POST   /v1/assistant/config/test {provider, model} | {provider: ProviderPatch, model} -> ModelTestResult
// GET    /v1/assistant/config/models?provider=<id> -> { models: string[] }   (what the provider lists, if it does)
// GET    /v1/assistant/config/voices?provider=<id> -> VoiceCatalogResponse
// GET    /v1/assistant/prompts                -> { prompts: PromptView[] }
// POST   /v1/assistant/prompts/:id {text} | {reset: true} -> PromptView   (other phones see assistant_config)
//
// Logs
// POST   /v1/logs   (device)        body { entries: ClientLogEntry[] } -> { stored }   (same as the `log` frame)
// GET    /v1/logs   (device|admin)  ?since=1h|<ms>&until=&after=<id>&device=<id|name>&kind=&level=&source=&text=&limit=
//                                   -> { entries: LogEntry[] }   (oldest first; `after` for following)
// GET    /admin                     a small control panel (admin token, kept in the tab's sessionStorage)

// ---------------------------------------------------------------------------
// REST
// ---------------------------------------------------------------------------
//
// GET    /v1/health                         -> { ok, version, devices, online }
// POST   /v1/pair/codes        (admin|device) body {kind?, ttlSec?} -> PairCode
// POST   /v1/pair              body PairRequest -> PairResponse   (no auth; code is the secret.
//                              Sending the device's previous token replaces that registration.)
// POST   /v1/join              body {name, kind, platform?} -> JoinTicket   (no auth; rate limited.
//                              A new device asks to join and shows `link` as a QR.)
// POST   /v1/join/:id/claim    body {secret} -> JoinClaim          (the asking device polls this)
// GET    /v1/join/:id          (device)     -> JoinRequest         (what the approver is shown)
// POST   /v1/join/:id/approve  (device)     -> { device: Device }
// POST   /v1/join/:id/deny     (device)     -> { ok: true }
// GET    /v1/devices           (device)     -> { devices: Device[] }
// DELETE /v1/devices/:id       (device)     -> { ok: true }       (revoke)
// GET    /v1/ws?token=...      WebSocket
// GET    /p/:code              HTML landing page for an invite QR (opens the app, shows the code).
// GET    /j/:id                HTML landing page for a join QR. Both only echo the URL; they never
//                              look the code or request up.
//
// First run: while the relay has no devices it keeps a one-time setup code (any device kind,
// 30 min) printed at startup and by `node apps/relay/src/bootstrap.ts`; it is deleted as soon
// as the first device registers.
//
// Auth: `Authorization: Bearer <deviceToken>` (or `?token=` for WebSocket).
// Admin endpoints also accept the relay's admin token.

export interface PairCode {
  invitationId?: string;
  code: string; // short human code, e.g. "MEOW-4821"
  expiresAt: number;
  /** What the QR encodes: an https page on the relay, `<server>/p/<code>` (see pairLink). */
  link: string;
}

export interface DeviceIdentityProof {
  /** Base64url-encoded SPKI ECDSA P-256 public key held non-extractably in browser storage. */
  identityPubKey: string;
  /** Base64url ECDSA-P256 SHA-256 signature over `herdr-pocket-id-v1:<proofTimestamp>:<identityPubKey>`. */
  proofSignature: string;
  proofTimestamp: number;
  /** Coarse hardware/browser trait SHA-256 digest for diagnostics & tie-breaking. */
  fingerprintHash?: string;
  uaPlatform?: string;
  formFactor?: "mobile" | "tablet" | "desktop";
}

export interface IdentityHintResponse {
  anchored: boolean;
  deviceId?: string;
  deviceName?: string;
  passkeyLinked?: boolean;
}

export interface IdentityChallengeResponse {
  challenge: string;
  expiresAt: number;
  rpId: string;
}

export interface PasskeyAssertionPayload {
  id: string;
  rawId: string;
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
  userHandle?: string;
}

export interface IdentityReconfirmRequest {
  challenge: string;
  identityPubKey?: string;
  signature?: string;
  platform?: string;
  name?: string;
  passkey?: PasskeyAssertionPayload;
}

export interface PairRequest {
  code: string;
  name: string;
  kind: DeviceKind;
  platform?: string;
  /**
   * How the code reached this device, for the relay's log only: `local-login` (the desktop app
   * asked this computer's logged-in herdr-pocket for it), `qr`, `link`, `typed`, `setup`, `cli`.
   */
  via?: string;
  /** Persistent browser/app identity proof so re-pairing reuses the existing device instead of drifting. */
  identity?: DeviceIdentityProof;
}

export interface PairResponse {
  device: Device;
  token: string;
  tutorialStatus?: TutorialStatus;
  lifecycle?: UserLifecycleState;
}

/** A device asking to join; a paired device scans its QR and approves it. */
export interface JoinRequest {
  id: string;
  name: string;
  kind: DeviceKind;
  platform?: string;
  expiresAt: number;
}

export interface JoinTicket extends JoinRequest {
  /** Known only to the asking device; needed to collect the token. */
  secret: string;
  /** What the QR encodes: an https page on the relay, `<server>/j/<id>` (see joinLink). */
  link: string;
}

export type JoinClaim = { status: "pending" } | { status: "denied" } | ({ status: "approved" } & PairResponse);

// Links. QR codes carry an https page on the relay (`<server>/p/<code>`, `<server>/j/<id>`),
// so any camera can open them; the page hands the same data to the app through its own
// scheme (`herdrpocket://pair?...`, `herdrpocket://join?...`). The app reads both forms.

const PAIR_CODE = /^[A-Za-z]{2,8}-?\d{2,8}$/;
const JOIN_ID = /^[A-Za-z0-9_-]{8,32}$/;
const trimSlash = (s: string) => s.trim().replace(/\/+$/, "");

function isValidHttpServer(raw: string): boolean {
  const s = raw.trim();
  if (!/^https?:\/\/[^\s?#]+$/i.test(s)) return false;
  try {
    const u = new URL(s);
    return (u.protocol === "http:" || u.protocol === "https:") && Boolean(u.hostname);
  } catch {
    return false;
  }
}

/** `<server>/<kind>/<value>`, allowing a trailing slash and query/fragment (chat apps append them). */
function parseWebLink(link: string, kind: "p" | "j"): { server: string; value: string } | null {
  const m = new RegExp(`^(https?:\\/\\/[^\\s?#]+)\\/${kind}\\/([A-Za-z0-9_-]+)\\/?(?:[?#]\\S*)?$`, "i").exec(link.trim());
  return m && isValidHttpServer(m[1]!) ? { server: m[1]!, value: m[2]! } : null;
}

function parseAppLink(link: string, kind: "pair" | "join", key: "code" | "id"): { server: string; value: string } | null {
  const m = new RegExp(`^herdrpocket:\\/\\/${kind}\\/?\\?([^#]*)(?:#.*)?$`, "i").exec(link.trim());
  if (!m) return null;
  const q = new URLSearchParams(m[1]);
  const rawServer = q.get("server");
  const value = q.get(key);
  if (!rawServer || !value) return null;
  const server = trimSlash(rawServer);
  return isValidHttpServer(server) ? { server, value } : null;
}

/** What a join QR encodes: an https page on the relay. */
export function joinLink(server: string, id: string): string {
  return `${trimSlash(server)}/j/${encodeURIComponent(id)}`;
}

/** The app's own deep link for a join request. */
export function joinAppLink(server: string, id: string): string {
  return `herdrpocket://join?server=${encodeURIComponent(trimSlash(server))}&id=${encodeURIComponent(id)}`;
}

export function parseJoinLink(link: string): { server: string; id: string } | null {
  const hit = parseWebLink(link, "j") ?? parseAppLink(link, "join", "id");
  return hit && JOIN_ID.test(hit.value) ? { server: hit.server, id: hit.value } : null;
}

/** What an invite QR encodes: an https page on the relay. */
export function pairLink(server: string, code: string): string {
  return `${trimSlash(server)}/p/${encodeURIComponent(code)}`;
}

/** The app's own deep link for an invite. */
export function pairAppLink(server: string, code: string): string {
  return `herdrpocket://pair?server=${encodeURIComponent(trimSlash(server))}&code=${encodeURIComponent(code)}`;
}

export function parsePairLink(link: string): { server: string; code: string } | null {
  const hit = parseWebLink(link, "p") ?? parseAppLink(link, "pair", "code");
  return hit && PAIR_CODE.test(hit.value.trim()) ? { server: hit.server, code: normalizeCode(hit.value) } : null;
}

/** Codes are case-insensitive and the dash is optional: "meow4821" -> "MEOW-4821". */
function normalizeCode(code: string): string {
  return code.trim().toUpperCase().replace(/^([A-Z]+)-?(\d+)$/, "$1-$2");
}

export function isPairCode(code: string): boolean {
  return PAIR_CODE.test(code);
}

export function isJoinId(id: string): boolean {
  return JOIN_ID.test(id);
}

/**
 * What a person may paste or type when pairing: a pair link (alone or inside a pasted
 * message), a "server code" pair, or just the code. The server is absent for a bare code.
 */
export function parsePairInput(input: string): { server?: string; code: string } | null {
  const text = input.trim();
  if (!text) return null;
  const link = parsePairLink(text);
  if (link) return link;
  // A whole message pasted from a chat: the link inside it.
  for (const m of text.matchAll(/(?:https?|herdrpocket):\/\/[^\s"'<>，。；）)]+/gi)) {
    const inner = parsePairLink(m[0]);
    if (inner) return inner;
  }
  const parts = text.split(/\s+/);
  const code = parts[parts.length - 1]!;
  if (!PAIR_CODE.test(code)) return null;
  const normalized = normalizeCode(code);
  if (parts.length === 1) return { code: normalized };
  if (parts.length !== 2) return null;
  const server = parts[0]!;
  return /^(https?:\/\/)?[\w.-]+(:\d+)?(\/\S*)?$/i.test(server) && /(?:^https?:\/\/|[.:]|^localhost(?:$|\/))/i.test(server)
    ? { server, code: normalized }
    : null;
}

// Releases. The Android app is published as GitHub release assets; the in-app updater
// and the relay's landing pages read them from this one repository.

export const RELEASE_REPO = "Crosery/herdr-pocket";

/** Where people download the app by hand. */
export const RELEASES_PAGE = `https://github.com/${RELEASE_REPO}/releases/latest`;

/** Release asset contract: `herdr-pocket-<version>-android-arm64.apk`, version without a leading "v". */
export function apkAssetName(version: string): string {
  return `herdr-pocket-${version.trim().replace(/^v/i, "")}-android-arm64.apk`;
}

/** A release asset's address on GitHub (what a mirror is put in front of). */
export function releaseAssetUrl(version: string, name: string): string {
  return `https://github.com/${RELEASE_REPO}/releases/download/v${version.trim().replace(/^v/i, "")}/${name}`;
}

/** The newest release's checksum list; GitHub redirects it to the current release's copy. */
export const LATEST_SUMS_URL = `https://github.com/${RELEASE_REPO}/releases/latest/download/SHA256SUMS`;

/** Per-channel release manifest shipped alongside `SHA256SUMS` (mirror-friendly, decoupled per platform). */
export const LATEST_MANIFEST_URL = `https://github.com/${RELEASE_REPO}/releases/latest/download/RELEASE-MANIFEST.json`;

/** GitHub Releases listing endpoint (includes pre-releases, ordered newest-first). */
export const RELEASES_LIST_API_URL = `https://api.github.com/repos/${RELEASE_REPO}/releases?per_page=15`;

export type ReleaseChannelId =
  | "android-arm64"
  | "ios-arm64"
  | "harmonyos-arm64"
  | "macos-arm64"
  | "macos-x64"
  | "windows-x64-setup"
  | "windows-x64-msi"
  | "linux-x64-appimage"
  | "linux-x64-deb"
  | "bundle";

export interface ReleaseChannelEntry {
  version: string;
  tag: string;
  fileName: string;
  sha256: string;
  size?: number;
  updatedAt?: string;
}

export interface ReleaseManifest {
  schema: 1;
  releaseVersion: string;
  updatedAt: string;
  channels: Partial<Record<ReleaseChannelId, ReleaseChannelEntry>>;
}

const RELEASE_CHANNEL_SUFFIX_RULES: Array<[RegExp, ReleaseChannelId]> = [
  [/^herdr-pocket-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-android-arm64\.apk$/, "android-arm64"],
  [/^herdr-pocket-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-ios-arm64\.ipa$/, "ios-arm64"],
  [/^herdr-pocket-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-harmonyos-arm64\.hap$/, "harmonyos-arm64"],
  [/^herdr-pocket-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-macos-arm64\.dmg$/, "macos-arm64"],
  [/^herdr-pocket-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-macos-x64\.dmg$/, "macos-x64"],
  [/^herdr-pocket-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-windows-x64-setup\.exe$/, "windows-x64-setup"],
  [/^herdr-pocket-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-windows-x64\.msi$/, "windows-x64-msi"],
  [/^herdr-pocket-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-linux-x64\.AppImage$/, "linux-x64-appimage"],
  [/^herdr-pocket-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-linux-x64\.deb$/, "linux-x64-deb"],
  [/^herdr-pocket-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tar\.gz$/, "bundle"],
];

const VALID_CHANNEL_IDS = new Set<ReleaseChannelId>(RELEASE_CHANNEL_SUFFIX_RULES.map(([, id]) => id));
const SEMVER_STR_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const HEX64_RE = /^[0-9a-f]{64}$/i;

/** Maps a standard release asset filename to its `ReleaseChannelId` and clean version string. */
export function channelFromAssetName(fileName: string): { channel: ReleaseChannelId; version: string } | null {
  const name = fileName.trim().split("/").pop() ?? "";
  for (const [re, channel] of RELEASE_CHANNEL_SUFFIX_RULES) {
    const m = re.exec(name);
    if (m?.[1]) return { channel, version: m[1] };
  }
  return null;
}

/** Validates and parses a fetched `RELEASE-MANIFEST.json` body (rejecting mirror HTML/error pages). */
export function parseReleaseManifest(raw: string): ReleaseManifest | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.schema !== 1) return null;
  const releaseVersion = typeof obj.releaseVersion === "string" ? obj.releaseVersion.trim().replace(/^v/i, "") : "";
  if (!SEMVER_STR_RE.test(releaseVersion)) return null;
  const updatedAt = typeof obj.updatedAt === "string" ? obj.updatedAt : "";
  const rawChannels = obj.channels;
  if (!rawChannels || typeof rawChannels !== "object" || Array.isArray(rawChannels)) return null;

  const channels: Partial<Record<ReleaseChannelId, ReleaseChannelEntry>> = {};
  for (const [key, val] of Object.entries(rawChannels as Record<string, unknown>)) {
    if (!VALID_CHANNEL_IDS.has(key as ReleaseChannelId)) continue;
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const item = val as Record<string, unknown>;
    const version = typeof item.version === "string" ? item.version.trim().replace(/^v/i, "") : "";
    const fileName = typeof item.fileName === "string" ? item.fileName.trim() : "";
    const sha256 = typeof item.sha256 === "string" ? item.sha256.trim().toLowerCase() : "";
    const tag = typeof item.tag === "string" && item.tag.trim() ? item.tag.trim() : `v${version}`;
    if (!SEMVER_STR_RE.test(version) || !HEX64_RE.test(sha256) || !fileName.startsWith("herdr-pocket-") || /[\\/]/.test(fileName)) {
      continue;
    }
    const size = typeof item.size === "number" && Number.isFinite(item.size) && item.size > 0 ? item.size : undefined;
    const itemUpdated = typeof item.updatedAt === "string" && item.updatedAt ? item.updatedAt : undefined;
    channels[key as ReleaseChannelId] = {
      version,
      tag,
      fileName,
      sha256,
      ...(size !== undefined ? { size } : {}),
      ...(itemUpdated ? { updatedAt: itemUpdated } : {}),
    };
  }
  return { schema: 1, releaseVersion, updatedAt, channels };
}

/** Resolves a single platform/architecture channel entry from a parsed `ReleaseManifest`. */
export function resolveChannelFromManifest(
  manifest: ReleaseManifest | null | undefined,
  channel: ReleaseChannelId,
): ReleaseChannelEntry | null {
  if (!manifest || !manifest.channels) return null;
  return Object.hasOwn(manifest.channels, channel) ? manifest.channels[channel] ?? null : null;
}

/** Builds a merged `ReleaseManifest` by carrying forward unchanged channels from `previous` and updating newly built assets from `sums`. */
export function buildReleaseManifest(params: {
  releaseVersion: string;
  sums: Record<string, string>;
  sizes?: Record<string, number>;
  previous?: ReleaseManifest | null;
  updatedAt?: string;
}): ReleaseManifest {
  const cleanRelease = params.releaseVersion.trim().replace(/^v/i, "");
  const nowIso = params.updatedAt ?? new Date().toISOString();
  const channels: Partial<Record<ReleaseChannelId, ReleaseChannelEntry>> = {};
  if (params.previous?.channels) {
    for (const [k, v] of Object.entries(params.previous.channels)) {
      if (v) channels[k as ReleaseChannelId] = { ...v };
    }
  }
  for (const [rawName, rawHash] of Object.entries(params.sums)) {
    const fileName = rawName.trim().split("/").pop() ?? "";
    const info = channelFromAssetName(fileName);
    const sha256 = rawHash.trim().toLowerCase();
    if (!info || !HEX64_RE.test(sha256)) continue;
    const size = params.sizes && Object.hasOwn(params.sizes, fileName) ? params.sizes[fileName] : undefined;
    channels[info.channel] = {
      version: info.version,
      tag: `v${info.version}`,
      fileName,
      sha256,
      ...(typeof size === "number" && Number.isFinite(size) && size > 0 ? { size } : {}),
      updatedAt: nowIso,
    };
  }
  return {
    schema: 1,
    releaseVersion: cleanRelease,
    updatedAt: nowIso,
    channels,
  };
}

/**
 * Time zones of mainland China. GitHub downloads crawl there (about 100 KB/s for the APK,
 * measured 2026-11), so release files come through a mirror first.
 */
export const CHINA_TIME_ZONES: ReadonlySet<string> = new Set([
  "Asia/Shanghai",
  "Asia/Beijing",
  "Asia/Chongqing",
  "Asia/Chungking",
  "Asia/Harbin",
  "Asia/Urumqi",
  "Asia/Kashgar",
  "PRC",
]);

/** Primary public proxies that pass GitHub release downloads through, tried in this order. */
export const RELEASE_MIRRORS: readonly string[] = ["https://ghfast.top/", "https://gh-proxy.com/"];

/** Additional healthy CDN mirrors used when probing & striping parallel chunk downloads. */
export const RELEASE_EXTRA_MIRRORS: readonly string[] = ["https://cdn.gh-proxy.com/", "https://edgeone.gh-proxy.com/"];

/** This device's IANA time zone, or "" when the runtime cannot say. */
export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
  } catch {
    return "";
  }
}

/** This device's locale (e.g. "zh-CN"), or "" when unavailable. */
export function localLocale(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale ?? "";
  } catch {
    return "";
  }
}

/** True when the device is in mainland China by IANA zone (or UTC+8 + zh-CN locale when the runtime reports an offset ID). */
export function inMainlandChina(timeZone?: string, locale?: string, utcOffsetMinutes?: number): boolean {
  const explicit = timeZone !== undefined;
  const tz = timeZone ?? localTimeZone();
  if (CHINA_TIME_ZONES.has(tz)) return true;
  if (tz === "" || /^(?:GMT|UTC)\+0?8(?::00)?$|^Etc\/GMT-8$/i.test(tz)) {
    const loc = locale ?? (explicit ? "" : localLocale());
    const off = utcOffsetMinutes ?? (explicit && locale === undefined ? 0 : -new Date().getTimezoneOffset());
    if (off === 480 && (/(?:^|[-_])CN(?:$|[-_])/i.test(loc) || /^zh[-_]Hans$/i.test(loc))) return true;
  }
  return false;
}

/**
 * Where to fetch a GitHub release file from, in order: the mirrors first in mainland China,
 * GitHub itself first elsewhere, and the others after it when it fails. Whatever comes
 * through a mirror is checked against SHA256SUMS, and Android only installs an update
 * signed with the app's own key.
 */
export function releaseSources(githubUrl: string, china: boolean): string[] {
  const mirrored = RELEASE_MIRRORS.map((m) => m + githubUrl);
  return china ? [...mirrored, githubUrl] : [githubUrl, ...mirrored];
}

/** Full mirror set (primary + extra edge/CDN mirrors) ordered by region for active probing & parallel striping. */
export function allReleaseSources(githubUrl: string, china: boolean): string[] {
  const mirrored = [...RELEASE_MIRRORS, ...RELEASE_EXTRA_MIRRORS].map((m) => m + githubUrl);
  return china ? [...mirrored, githubUrl] : [githubUrl, ...mirrored];
}

/** The release a `SHA256SUMS` listing belongs to: its version and each file's hash. */
export function releaseFromSums(listing: string): { version: string; sums: Record<string, string> } | null {
  const sums: Record<string, string> = {};
  let version = "";
  for (const line of listing.split("\n")) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)\s*$/i.exec(line.trim());
    if (!m) continue;
    sums[m[2]!] = m[1]!.toLowerCase();
    const v = /^herdr-pocket-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:-(?:android-arm64\.apk|ios-arm64\.ipa|harmonyos-arm64\.hap|macos-(?:arm64|x64)\.dmg|windows-x64(?:-setup\.exe|\.msi)|linux-x64(?:\.deb|\.AppImage))|\.tar\.gz)$/.exec(m[2]!);
    if (v && (!version || compareVersions(v[1]!, version) > 0)) version = v[1]!;
  }
  return version ? { version, sums } : null;
}

/** Update distribution track: `"stable"` (default, official releases only) or `"beta"` (opt-in pre-releases + official releases). */
export type UpdateChannel = "stable" | "beta";

/** Normalizes any unknown channel value to `"beta"` or `"stable"` (default). */
export function normalizeUpdateChannel(raw: unknown): UpdateChannel {
  return typeof raw === "string" && raw.trim().toLowerCase() === "beta" ? "beta" : "stable";
}

/** Parses `HERDR_POCKET_UPDATE_CHANNEL` env value into `"stable"` / `"beta"` or undefined. */
export function updateChannelFromEnv(value: string | undefined): UpdateChannel | undefined {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "beta" || v === "prerelease" || v === "pre") return "beta";
  if (v === "stable" || v === "release") return "stable";
  return undefined;
}

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  build?: string;
  raw: string;
}

const STRICT_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
const DIGITS_ONLY_RE = /^\d+$/;

/**
 * Strictly parses a SemVer 2.0.0 version (with optional leading `v`/`V`).
 * Rejects invalid tags, path separators, traversal (`..`), and empty pre-release/build identifiers.
 */
export function parseVersion(raw: unknown): ParsedSemver | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return null;
  if (trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) return null;
  const clean = trimmed.replace(/^v/i, "");
  const m = STRICT_SEMVER_RE.exec(clean);
  if (!m) return null;
  const preStr = m[4];
  const buildStr = m[5];
  let prerelease: string[] = [];
  if (preStr !== undefined) {
    const parts = preStr.split(".");
    if (parts.some((p) => p.length === 0)) return null;
    prerelease = parts;
  }
  if (buildStr !== undefined) {
    const bParts = buildStr.split(".");
    if (bParts.some((p) => p.length === 0)) return null;
  }
  return {
    major: Number.parseInt(m[1]!, 10),
    minor: Number.parseInt(m[2]!, 10),
    patch: Number.parseInt(m[3]!, 10),
    prerelease,
    ...(buildStr !== undefined ? { build: buildStr } : {}),
    raw: clean,
  };
}

/** True iff `version` is a valid SemVer with a pre-release suffix (`-beta.1`, `-rc.2`, `-alpha.1`, etc.). */
export function isPrereleaseVersion(version: string | null | undefined): boolean {
  const parsed = parseVersion(version);
  return Boolean(parsed && parsed.prerelease.length > 0);
}

function compareDecimalStrings(x: string, y: string): number {
  const nx = x.replace(/^0+/, "") || "0";
  const ny = y.replace(/^0+/, "") || "0";
  if (nx.length !== ny.length) return nx.length < ny.length ? -1 : 1;
  if (nx === ny) return 0;
  return nx < ny ? -1 : 1;
}

function comparePrereleaseIdentifiers(a: readonly string[], b: readonly string[]): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (x === y) continue;
    const xNum = DIGITS_ONLY_RE.test(x);
    const yNum = DIGITS_ONLY_RE.test(y);
    if (xNum && yNum) {
      const diff = compareDecimalStrings(x, y);
      if (diff !== 0) return diff;
      continue;
    }
    if (xNum !== yNum) {
      // SemVer 2.0.0 §11.4.3: numeric identifiers always have lower precedence than non-numeric identifiers.
      return xNum ? -1 : 1;
    }
    return x < y ? -1 : 1;
  }
  return a.length - b.length;
}

/**
 * Compares versions using strict SemVer 2.0.0 precedence (also tolerating 2-part versions like `"v1.3"`).
 * Pre-release versions sort before their corresponding release (`0.3.11 < 0.3.12-beta.1 < 0.3.12-beta.2 < 0.3.12-beta.10 < 0.3.12`).
 * Returns `<0`, `0`, or `>0`.
 */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const s = v.trim().replace(/^v/i, "").split("+")[0]!;
    const dash = s.indexOf("-");
    const main = dash < 0 ? s : s.slice(0, dash);
    const preRaw = dash < 0 ? "" : s.slice(dash + 1);
    return {
      nums: main.split(".").map((x) => /^\d+/.exec(x.trim())?.[0] ?? "0"),
      pre: preRaw ? preRaw.split(".") : undefined,
    };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = compareDecimalStrings(x.nums[i] ?? "0", y.nums[i] ?? "0");
    if (d !== 0) return d;
  }
  if (!x.pre && !y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return comparePrereleaseIdentifiers(x.pre, y.pre);
}

/** True iff `candidate` is a valid SemVer strictly newer than `current`. */
export function isNewerVersion(candidate: string, current: string): boolean {
  const parsed = parseVersion(candidate);
  if (!parsed) return false;
  return compareVersions(parsed.raw, current) > 0;
}

/**
 * Effective update channel: `"beta"` when the user explicitly opted into `"beta"` OR is currently
 * running a pre-release build (e.g. `0.3.12-beta.1`, so they continue receiving newer betas and
 * the eventual stable release), otherwise `"stable"`.
 */
export function effectiveUpdateChannel(configured: unknown, currentVersion?: string | null): UpdateChannel {
  if (normalizeUpdateChannel(configured) === "beta") return "beta";
  if (isPrereleaseVersion(currentVersion)) return "beta";
  return "stable";
}

/**
 * Whether `version` is eligible for `channel`.
 * - `"stable"` NEVER accepts pre-releases (whether signaled by `-beta.*` suffix or GitHub `prerelease: true`).
 * - `"beta"` accepts both pre-releases and stable releases (whichever is newer by SemVer).
 */
export function isReleaseEligibleForChannel(
  version: string | null | undefined,
  channel: UpdateChannel,
  isPrereleaseFlag?: boolean,
): boolean {
  const parsed = parseVersion(version);
  if (!parsed) return false;
  if (channel === "stable") {
    return !isPrereleaseFlag && parsed.prerelease.length === 0;
  }
  return true;
}

/**
 * Gate for automatic update popups / banners / notifications.
 * Stable-channel users NEVER receive automatic prompts for pre-release builds.
 */
export function shouldAutoPromptUpdate(opts: {
  candidateVersion: string | null | undefined;
  currentVersion: string;
  channel: UpdateChannel;
  isPrerelease?: boolean;
}): boolean {
  if (!isReleaseEligibleForChannel(opts.candidateVersion, opts.channel, opts.isPrerelease)) {
    return false;
  }
  return isNewerVersion(opts.candidateVersion!, opts.currentVersion);
}

// ---------------------------------------------------------------------------
// Regions and download sources. Pure functions: the CLI, the host daemon, the install
// scripts and the desktop app make the same decision from the same inputs.
// ---------------------------------------------------------------------------

/** `cn`: mainland China, where GitHub is slow or cut, so mirrors go first. `global`: everywhere else. */
export type Region = "cn" | "global";
/** The `update.region` setting: `auto` decides from the time zone. */
export type RegionSetting = "auto" | Region;

export interface RegionDecision {
  region: Region;
  /** What decided it: HERDR_POCKET_MIRROR, the config file, the IANA zone, UTC+8 with a zh-CN locale, or nothing matched. */
  reason: "env" | "config" | "time-zone" | "locale-offset" | "default";
  /** The zone that was looked at ("" when the runtime does not say). */
  timeZone: string;
}

/** HERDR_POCKET_MIRROR: `1`/`true`/`on`/`yes`/`cn` mean mirrors first, `0`/`false`/`off`/`no`/`global` GitHub first. */
export function regionFromEnv(value: string | undefined): Region | undefined {
  const v = (value ?? "").trim();
  if (/^(1|true|on|yes|cn)$/i.test(v)) return "cn";
  if (/^(0|false|off|no|global)$/i.test(v)) return "global";
  return undefined;
}

/**
 * Which region this device downloads as. Order: the environment variable, then the config
 * file's `update.region` (unless `auto`), then the time zone (same rule as `inMainlandChina`).
 * Pass `timeZone`/`locale`/`utcOffsetMinutes` in tests; omitted ones come from the runtime.
 */
export function decideRegion(o: { env?: string; setting?: RegionSetting | string; timeZone?: string; locale?: string; utcOffsetMinutes?: number } = {}): RegionDecision {
  const tz = o.timeZone ?? localTimeZone();
  const fromEnv = regionFromEnv(o.env);
  if (fromEnv) return { region: fromEnv, reason: "env", timeZone: tz };
  if (o.setting === "cn" || o.setting === "global") return { region: o.setting, reason: "config", timeZone: tz };
  if (CHINA_TIME_ZONES.has(tz)) return { region: "cn", reason: "time-zone", timeZone: tz };
  if (inMainlandChina(tz, o.locale ?? (o.timeZone === undefined ? localLocale() : ""), o.utcOffsetMinutes ?? (o.timeZone === undefined ? -new Date().getTimezoneOffset() : 0))) {
    return { region: "cn", reason: "locale-offset", timeZone: tz };
  }
  return { region: "global", reason: "default", timeZone: tz };
}

/** GitHub itself, in a list of source prefixes (a mirror is a prefix put in front of a github.com URL). */
export const DIRECT_SOURCE = "";
/** Each source's probe gets this long; the race is over once one answers. */
export const SOURCE_PROBE_TIMEOUT_MS = 4000;
/** A source within this much of the fastest counts as fast; the earlier one in region order wins then. */
export const SOURCE_PROBE_SLACK_MS = 150;
/** How long the winner of a race is used before the next race. */
export const SOURCE_CACHE_TTL_MS = 24 * 3600_000;

/** A mirror prefix as `update.mirrors` takes it: https (plain http only on this machine), ending in "/". */
export function isMirrorPrefix(s: string): boolean {
  return /^(?:https:\/\/[A-Za-z0-9.-]+|http:\/\/(?:localhost|127\.0\.0\.1))(?::\d+)?(?:\/[^\s?#]*)?\/$/.test(s);
}

/**
 * Sources to try for a GitHub release file, best first: the person's own mirrors, then in
 * mainland China the built-in mirrors before GitHub, elsewhere GitHub before them.
 */
export function sourcePrefixes(region: Region, extra: readonly string[] = []): string[] {
  const own = [...new Set(extra.filter(isMirrorPrefix))];
  const builtIn = [...RELEASE_MIRRORS, ...RELEASE_EXTRA_MIRRORS].filter((m) => !own.includes(m));
  return region === "cn" ? [...own, ...builtIn, DIRECT_SOURCE] : [...own, DIRECT_SOURCE, ...builtIn];
}

/** A github.com URL through a source prefix. */
export function sourceUrl(prefix: string, githubUrl: string): string {
  return prefix + githubUrl;
}

/** Short name of a source for logs and settings screens: `github.com` or the mirror's host. */
export function sourceLabel(prefix: string): string {
  if (!prefix) return "github.com";
  try {
    return new URL(prefix).host;
  } catch {
    return prefix;
  }
}

/** One source's answer in a race. `ms` is the time to a usable answer (or to the failure). */
export interface SourceProbe {
  source: string;
  ok: boolean;
  ms: number;
  error?: string;
}

/**
 * The winner of a race: the fastest source that answered, except that one earlier in
 * `order` wins when it was at most `slackMs` slower (GitHub itself over a mirror elsewhere,
 * a mirror over GitHub in mainland China). Undefined when none answered.
 */
export function pickFastest(probes: readonly SourceProbe[], order: readonly string[], slackMs = SOURCE_PROBE_SLACK_MS): string | undefined {
  const ok = probes.filter((p) => p.ok && Number.isFinite(p.ms));
  if (!ok.length) return undefined;
  const best = Math.min(...ok.map((p) => p.ms));
  const slack = Math.max(0, Number.isFinite(slackMs) ? slackMs : 0);
  const rank = (s: string) => {
    const i = order.indexOf(s);
    return i < 0 ? order.length : i;
  };
  return ok.filter((p) => p.ms <= best + slack).sort((a, b) => rank(a.source) - rank(b.source) || a.ms - b.ms)[0]!.source;
}

export {
  isRecommendedSourceForRegion,
  orderWithPreferredSource,
  pickLowestLatency,
  resolvePreferredSource,
} from "./updateSelect.ts";

/** `order` with `winner` moved to the front: the ordered fallback after a race. */
export function withWinnerFirst(order: readonly string[], winner: string | undefined): string[] {
  return winner === undefined || !order.includes(winner) ? [...order] : [winner, ...order.filter((s) => s !== winner)];
}

/** What a device remembers about its last race (the host keeps it in its state folder as `sources.json`). */
export interface SourceCache {
  region: Region;
  winner: string;
  /** When the race was run (epoch ms). */
  at: number;
  probes?: SourceProbe[];
}

/** The remembered winner, while it is fresh, for the same region and still one of `order`'s sources. */
export function cachedWinner(cache: unknown, region: Region, order: readonly string[], now = Date.now(), ttlMs = SOURCE_CACHE_TTL_MS): string | undefined {
  if (!cache || typeof cache !== "object") return undefined;
  const c = cache as Partial<SourceCache>;
  if (c.region !== region || typeof c.winner !== "string" || typeof c.at !== "number" || !Number.isFinite(c.at)) return undefined;
  if (!Number.isFinite(now) || !Number.isFinite(ttlMs) || ttlMs <= 0) return undefined;
  const age = now - c.at;
  if (age < 0 || age >= ttlMs || !order.includes(c.winner)) return undefined;
  return c.winner;
}

/** `ms` moved by up to ±`fraction` at random, so many devices do not ask at the same moment. */
export function withJitter(ms: number, fraction = 0.1, rand: () => number = Math.random): number {
  return Math.max(0, Math.round(ms * (1 - fraction + 2 * fraction * rand())));
}

/** Periodic update checks: the first 15–60 s after start, then every `hours` (0.25–168), both jittered. */
export function updateCheckDelays(hours: number, rand: () => number = Math.random): { firstMs: number; everyMs: number } {
  const h = Math.min(168, Math.max(0.25, Number.isFinite(hours) ? hours : 0.5));
  return { firstMs: 15_000 + Math.round(rand() * 45_000), everyMs: withJitter(h * 3600_000, 0.1, rand) };
}

// ---------------------------------------------------------------------------
// Client config file: one user-level file shared by the CLI (`herdr-pocket config`) and
// the desktop app. docs/config.md documents every key.
// ---------------------------------------------------------------------------

/**
 * `config.json` in the config folder, next to hostd.json: `~/.config/herdr-pocket/config.json`,
 * `%APPDATA%\herdr-pocket\config.json` on Windows, `$HERDR_POCKET_HOME/config.json` when that is set.
 * Plain JSON (no comments), UTF-8. Never secrets: tokens stay in hostd.json and the desktop's
 * session file. Every key is optional; a missing or invalid value means its default. Writers change
 * only the keys they set, keep keys they do not know (a newer client's), and always write `version`.
 */
export const CLIENT_CONFIG_FILE = "config.json";
export const CLIENT_CONFIG_VERSION = 1;

export type ChatDisplayMode = "compact" | "standard" | "expanded";
export type PortalDisplayMode = "collapsed" | "fan" | "tile" | "cascade";

/** Selectable visual skins for live agent status indicators (default: "equalizer"). */
export const STATUS_INDICATOR_SKINS = [
  "equalizer",
  "radar",
  "beacon",
  "sector",
  "arc",
  "spark",
] as const;

export type StatusIndicatorSkin = (typeof STATUS_INDICATOR_SKINS)[number];

export const DEFAULT_STATUS_INDICATOR_SKIN: StatusIndicatorSkin = "equalizer";

const STATUS_INDICATOR_SKIN_SET = new Set<string>(STATUS_INDICATOR_SKINS);

export function normalizeStatusIndicatorSkin(raw: unknown): StatusIndicatorSkin {
  return typeof raw === "string" && STATUS_INDICATOR_SKIN_SET.has(raw)
    ? (raw as StatusIndicatorSkin)
    : DEFAULT_STATUS_INDICATOR_SKIN;
}

export interface ClientConfig {
  version: number;
  general: {
    language: "zh-CN" | "en";
    theme: "system" | "light" | "dark";
    textScale: number;
    fontFamily: string;
    chatDisplayMode: ChatDisplayMode;
    portalDisplayMode: PortalDisplayMode;
    showShells: boolean;
    useLocalLogin: boolean;
    launchAtLogin: boolean;
    closeToTray: boolean;
    notifications: boolean;
    dynamicIsland: boolean;
  };
  update: {
    channel: UpdateChannel;
    region: RegionSetting;
    preferredSource: string;
    autoCheck: boolean;
    autoInstall: boolean;
    checkIntervalHours: number;
    mirrors: string[];
    checkTools: boolean;
  };
  logging: {
    level: LogLevel;
    upload: boolean;
    keepDays: number;
  };
  voiceInput: {
    enabled: boolean;
    hotkey: string;
    mode: "hold" | "toggle";
    language: string;
    insert: "paste" | "type" | "clipboard";
    maxSeconds: number;
    sounds: boolean;
    denoise: boolean;
  };
  browser: {
    homePage: string;
    searchEngine: "bing" | "google" | "baidu" | "duckduckgo";
    cookieImport: "ask" | "off";
    autoImportCookies: boolean;
    autoImportSource: string;
    clearOnExit: boolean;
  };
  files: {
    showHidden: boolean;
    showIgnored: boolean;
  };
  resources: {
    lowPower: "auto" | "on" | "off";
    memoryWarnMb: number;
    diskWarnGb: number;
  };
  terminal: {
    fontFamily: string;
    fontSize: number;
    lineHeight: number;
    fontWeight: number;
    cursorBlink: boolean;
    autoSwitchToChat: boolean;
  };
  plugins: {
    aiBrowser: boolean;
    computerUse: boolean;
  };
  experimental: {
    hrpAutoCollab: boolean;
    swarmHiveView: boolean;
    dshTuiAdapter: boolean;
    chatTurnRail: boolean;
    spaceGroups: boolean;
  };
}

export type ConfigValue = boolean | number | string | string[];
/** Who reads a key: the `herdr-pocket` CLI, its daemon, the desktop app. */
export type ConfigReader = "cli" | "hostd" | "desktop";

export interface ConfigKeySpec {
  /** `section.name`. */
  key: string;
  type: "boolean" | "integer" | "number" | "enum" | "string" | "list";
  default: ConfigValue;
  values?: readonly string[];
  min?: number;
  max?: number;
  /** Extra check of a string (or of each list item). */
  format?: "url" | "mirror" | "sourceChoice" | "hotkey" | "language";
  /** The programs that read the key. Empty: reserved, kept valid but read by nothing yet. */
  usedBy: readonly ConfigReader[];
  /** Label for settings screens (Chinese, like the rest of the UI). */
  label: string;
  /** One line in English; docs/config.md has the details. */
  doc: string;
  /** Environment variable that wins over the file, if any. */
  env?: string;
}

const D: readonly ConfigReader[] = ["desktop"];
const ALL: readonly ConfigReader[] = ["cli", "hostd", "desktop"];

/** Every key of the file, in display order. */
export const CLIENT_CONFIG_KEYS: readonly ConfigKeySpec[] = [
  { key: "general.language", type: "enum", values: ["zh-CN", "en"], default: "zh-CN", usedBy: D, label: "界面语言", doc: "Language of the desktop app." },
  { key: "general.theme", type: "enum", values: ["system", "light", "dark"], default: "system", usedBy: D, label: "外观", doc: "Light, dark, or follow the system." },
  { key: "general.textScale", type: "integer", min: 80, max: 160, default: 100, usedBy: D, label: "文字大小（%）", doc: "Text size of the desktop app in percent." },
  { key: "general.fontFamily", type: "string", default: "", usedBy: D, label: "界面字体", doc: "Global UI font family of the desktop app; empty uses the default stack." },
  {
    key: "general.chatDisplayMode",
    type: "enum",
    values: ["compact", "standard", "expanded"],
    default: "standard",
    usedBy: D,
    label: "对话展示模式",
    doc: "compact: fold thinking and consecutive tools together. standard: separate thinking blocks, fold consecutive tools into one group. expanded: show every thinking block and tool call.",
  },
  {
    key: "general.portalDisplayMode",
    type: "enum",
    values: ["collapsed", "fan", "tile", "cascade"],
    default: "collapsed",
    usedBy: D,
    label: "跨端小窗默认显示",
    doc: "collapsed: start folded as a compact top-right capsule so text is never covered. fan: staggered 1-2-3-4 fanned card deck peeking each card header. tile: side-by-side 2-column tiled mini-windows. cascade: vertical column.",
  },
  { key: "general.showShells", type: "boolean", default: false, usedBy: D, label: "显示普通终端", doc: "List plain shells beside the agents." },
  { key: "general.useLocalLogin", type: "boolean", default: true, usedBy: D, label: "使用本机 herdr-pocket 的登录", doc: "When this computer's herdr-pocket is logged in (hostd.json), the desktop app joins the same relay with it." },
  { key: "general.launchAtLogin", type: "boolean", default: false, usedBy: D, label: "开机时启动", doc: "Start the desktop app when you log in." },
  { key: "general.closeToTray", type: "boolean", default: false, usedBy: D, label: "关闭窗口后留在托盘", doc: "Closing the window keeps the app in the menu bar / tray. Off by default: closing the window quits the app." },
  { key: "general.notifications", type: "boolean", default: true, usedBy: D, label: "系统通知", doc: "System notifications when an agent finishes or waits." },
  { key: "general.dynamicIsland", type: "boolean", default: false, usedBy: [], label: "灵动岛（已停用）", doc: "Retired macOS Dynamic Island setting; kept for config compatibility." },
  { key: "update.channel", type: "enum", values: ["stable", "beta"], default: "stable", usedBy: ALL, label: "更新通道", doc: "stable: only official releases prompt automatically. beta: opt in to pre-release beta updates and official releases.", env: "HERDR_POCKET_UPDATE_CHANNEL" },
  { key: "update.region", type: "enum", values: ["auto", "cn", "global"], default: "auto", usedBy: ALL, label: "下载线路", doc: "auto: by time zone. cn: mirrors first. global: GitHub first.", env: "HERDR_POCKET_MIRROR" },
  { key: "update.preferredSource", type: "string", format: "sourceChoice", default: "auto", usedBy: ALL, label: "首选镜像源", doc: "auto: recommend by time zone and pick lowest-latency reachable source. direct: GitHub directly. Or a mirror prefix URL." },
  { key: "update.autoCheck", type: "boolean", default: true, usedBy: ALL, label: "自动检查更新", doc: "Look for a new release now and then.", env: "HERDR_POCKET_UPDATE_CHECK" },
  { key: "update.checkIntervalHours", type: "number", min: 0.25, max: 168, default: 0.5, usedBy: ALL, label: "自动检查频率", doc: "Hours between automatic checks (jittered by ±10%)." },
  { key: "update.mirrors", type: "list", format: "mirror", default: [], usedBy: ALL, label: "自定义镜像", doc: "Your own GitHub mirror prefixes (https://…/), raced before the built-in ones." },
  { key: "update.checkTools", type: "boolean", default: true, usedBy: ["hostd"], label: "检查 hc、Herdr、uniflo 新版本", doc: "Once a day, look for newer hc, Herdr app and uniflo releases (needs update.autoCheck)." },
  { key: "update.autoInstall", type: "boolean", default: false, usedBy: ALL, label: "空闲时自动更新本机组件", doc: "Opt into guarded installation on this computer. Requires update.autoCheck. Running sessions are left alone.", env: "HERDR_POCKET_AUTO_UPGRADE" },
  { key: "logging.level", type: "enum", values: ["debug", "info", "warn", "error"], default: "info", usedBy: ALL, label: "日志级别", doc: "Lowest level written and uploaded." },
  { key: "logging.upload", type: "boolean", default: true, usedBy: ["hostd", "desktop"], label: "上传日志到中转服务", doc: "Send this device's log lines to the relay (`herdr-pocket logs` reads them)." },
  { key: "logging.keepDays", type: "integer", min: 1, max: 90, default: 7, usedBy: D, label: "本地日志保留天数", doc: "Days of local log files the desktop app keeps." },
  { key: "voiceInput.enabled", type: "boolean", default: true, usedBy: D, label: "快捷键唤醒小羊", doc: "Toggle Xiaoyang realtime voice call with a global shortcut." },
  { key: "voiceInput.hotkey", type: "string", format: "hotkey", default: "CommandOrControl+Shift+Space", usedBy: D, label: "唤醒快捷键", doc: "A shortcut with at least one modifier (Tauri accelerator syntax), or one modifier key alone (RightOption, RightControl, RightCommand, RightShift, Fn) tapped to toggle a Xiaoyang realtime voice call." },
  { key: "voiceInput.mode", type: "enum", values: ["hold", "toggle"], default: "hold", usedBy: [], label: "唤醒方式（已停用）", doc: "Legacy dictation mode; global hotkey now toggles Xiaoyang voice call on press." },
  { key: "voiceInput.language", type: "string", format: "language", default: "auto", usedBy: [], label: "识别语言（已停用）", doc: "Legacy dictation setting; kept for config compatibility." },
  { key: "voiceInput.insert", type: "enum", values: ["paste", "type", "clipboard"], default: "paste", usedBy: [], label: "识别结果（已停用）", doc: "Legacy dictation setting; kept for config compatibility." },
  { key: "voiceInput.maxSeconds", type: "integer", min: 5, max: 300, default: 60, usedBy: [], label: "单次最长（已停用）", doc: "Legacy dictation setting; kept for config compatibility." },
  { key: "voiceInput.sounds", type: "boolean", default: true, usedBy: D, label: "通话提示音", doc: "A short sound when Xiaoyang voice call connects or disconnects." },
  // Reserved: nothing reads it yet (the desktop app's call noise suppression is its own setting).
  { key: "voiceInput.denoise", type: "boolean", default: true, usedBy: [], label: "降噪", doc: "Reserved for noise suppression on the microphone; nothing reads it yet." },
  { key: "browser.homePage", type: "string", format: "url", default: "", usedBy: D, label: "内置浏览器主页", doc: "Page a new browser tab opens; empty for a blank tab." },
  { key: "browser.searchEngine", type: "enum", values: ["bing", "google", "baidu", "duckduckgo"], default: "bing", usedBy: D, label: "搜索引擎", doc: "Used for words typed into the address bar." },
  { key: "browser.cookieImport", type: "enum", values: ["ask", "off"], default: "ask", usedBy: D, label: "从其他浏览器导入 Cookie", doc: "ask: offer it (each import asks first). off: never read other browsers' cookies." },
  { key: "browser.autoImportCookies", type: "boolean", default: true, usedBy: D, label: "自动同步本机浏览器登录态", doc: "Automatically sync cookies from the selected local browser into built-in and local AI browser stores (requires browser.cookieImport != off)." },
  { key: "browser.autoImportSource", type: "string", default: "auto", usedBy: D, label: "自动同步来源浏览器", doc: "Preferred cookie source for automatic sync: auto (prefer active Google Chrome profile), chrome, or <browserId>:<profileId>." },
  { key: "browser.clearOnExit", type: "boolean", default: false, usedBy: D, label: "退出时清除浏览数据", doc: "Drop the built-in browser's cookies and cache on quit." },
  { key: "files.showHidden", type: "boolean", default: false, usedBy: D, label: "显示隐藏文件", doc: "List dot files in the file view." },
  { key: "files.showIgnored", type: "boolean", default: false, usedBy: D, label: "显示 node_modules 等目录", doc: "List heavy generated folders (node_modules, .git, dist, …)." },
  { key: "resources.lowPower", type: "enum", values: ["auto", "on", "off"], default: "auto", usedBy: D, label: "省电模式", doc: "auto: on battery. on: always. Slower polling, fewer animations." },
  { key: "resources.memoryWarnMb", type: "integer", min: 256, max: 16384, default: 1024, usedBy: D, label: "内存提醒（MB）", doc: "Warn when the desktop app uses more memory than this." },
  { key: "resources.diskWarnGb", type: "integer", min: 1, max: 1000, default: 5, usedBy: D, label: "磁盘空间提醒（GB）", doc: "Warn when free disk space falls below this." },
  { key: "terminal.fontFamily", type: "string", default: "", usedBy: D, label: "终端字体", doc: "Monospace font family for the desktop terminal; empty uses the default stack." },
  { key: "terminal.fontSize", type: "integer", min: 10, max: 28, default: 14, usedBy: D, label: "终端字号", doc: "Font size of the desktop terminal in pixels." },
  { key: "terminal.lineHeight", type: "integer", min: 100, max: 200, default: 115, usedBy: D, label: "终端行高（%）", doc: "Line height of the desktop terminal in percent." },
  { key: "terminal.fontWeight", type: "integer", min: 300, max: 700, default: 500, usedBy: D, label: "终端字重", doc: "Normal text weight of the desktop terminal (bold stays 700)." },
  { key: "terminal.cursorBlink", type: "boolean", default: true, usedBy: D, label: "终端光标闪烁", doc: "Blink the cursor in the desktop terminal." },
  {
    key: "terminal.autoSwitchToChat",
    type: "boolean",
    default: false,
    usedBy: D,
    label: "终端启动 Agent 后自动切换对话视图",
    doc: "When a foreground focused plain terminal launches a supported AI agent CLI and its conversation becomes ready, perform a local one-shot switch to ChatUI without overriding manual terminal switches or broadcasting across devices (off by default).",
  },
  {
    key: "plugins.aiBrowser",
    type: "boolean",
    default: false,
    usedBy: ALL,
    label: "AI 浏览器协作与虚拟光标",
    doc: "Enable optional AI TaskSpaces, @ref snapshots, visible virtual cursor, status handoff bar, and zero-dependency CLI in the built-in browser (off by default).",
  },
  {
    key: "plugins.computerUse",
    type: "boolean",
    default: false,
    usedBy: ALL,
    label: "跨端桌面操控 (OpenCU)",
    doc: "Enable optional Computer Use desktop & Android automation powered by Daily-AC/opencu (MIT, https://github.com/Daily-AC/opencu), with floating live PiP, smooth virtual cursor, and human takeover/emergency stop (off by default).",
  },
  {
    key: "experimental.hrpAutoCollab",
    type: "boolean",
    default: true,
    usedBy: ALL,
    label: "HRP 自动跨会话协作",
    doc: "Experimental (on by default): keep native subagents/swarms inside each AI session while automatically keeping the lightweight hrp Skill synced across detected CLIs so agents know to collaborate across tabs, spaces, and devices via hrp without manual reminders.",
  },
  {
    key: "experimental.swarmHiveView",
    type: "boolean",
    default: true,
    usedBy: ["desktop"],
    label: "Antigravity 工蜂群专属视图",
    doc: "Experimental (on by default): display Antigravity /swarm subagents with geometric honeycomb badges and a clickable Coordinator-to-Workers hive topology map.",
  },
  {
    key: "experimental.dshTuiAdapter",
    type: "boolean",
    default: true,
    usedBy: ["desktop"],
    label: "DeepSeek Harness（dsh-tui）专属模块",
    doc: "Experimental (on by default): enable dedicated DeepSeek Harness (dsh / dsh-tui / dst) status telemetry and squad subagent presentation.",
  },
  {
    key: "experimental.chatTurnRail",
    type: "boolean",
    default: true,
    usedBy: ["desktop"],
    label: "悬浮轮次刻度导航",
    doc: "Experimental (on by default): show a right-edge clickable turn navigation rail with single-turn hover previews inside desktop chat panes.",
  },
  {
    key: "experimental.spaceGroups",
    type: "boolean",
    default: true,
    usedBy: ["desktop"],
    label: "空间文件夹组合（拖拽入组与拖出）",
    doc: "Allow dragging spaces onto each other like phone app folders to combine, drag into existing folders, drag out to ungroup, or recombine across folders.",
  },
];

/** The file's sections, in order. */
export const CLIENT_CONFIG_SECTIONS = ["general", "update", "logging", "voiceInput", "browser", "files", "resources", "terminal", "plugins", "experimental"] as const;

export interface ConfigProblem {
  /** `section.name`, a section, or "" for the whole file. */
  key: string;
  level: "warn" | "error";
  message: string;
}

export function configKeySpec(key: string): ConfigKeySpec | undefined {
  return CLIENT_CONFIG_KEYS.find((s) => s.key === key);
}

export function defaultClientConfig(): ClientConfig {
  const out: Record<string, unknown> = { version: CLIENT_CONFIG_VERSION };
  for (const s of CLIENT_CONFIG_SECTIONS) out[s] = {};
  for (const spec of CLIENT_CONFIG_KEYS) {
    const [section, name] = spec.key.split(".") as [string, string];
    (out[section] as Record<string, unknown>)[name] = Array.isArray(spec.default) ? [...spec.default] : spec.default;
  }
  return out as unknown as ClientConfig;
}

/**
 * Modifier keys that work alone as a hold-to-talk key (Typeless / Doubao style). RightCommand and Fn
 * exist on macOS only; the file is per machine, so any OS takes them and the desktop app refuses
 * what its OS cannot register.
 */
export const HOTKEY_SOLO_KEYS: readonly string[] = ["RightOption", "RightControl", "RightCommand", "RightShift", "Fn"];
const HOTKEY_SOLO_ALIASES: Record<string, string> = {
  rightoption: "RightOption",
  rightalt: "RightOption",
  rightcontrol: "RightControl",
  rightctrl: "RightControl",
  rightcommand: "RightCommand",
  rightshift: "RightShift",
  fn: "Fn",
};

/** A hotkey as stored: a modifier key alone under its one name (RightAlt -> RightOption), a shortcut without spaces around "+". */
export function normalizeHotkey(v: string): string {
  const t = v.trim();
  const low = t.toLowerCase();
  return (Object.hasOwn(HOTKEY_SOLO_ALIASES, low) ? HOTKEY_SOLO_ALIASES[low] : undefined) ?? t.split("+").map((p) => p.trim()).join("+");
}

/** A value as it is stored: aliases replaced by their one name (only hotkeys have any). */
export function normalizeConfigValue(spec: ConfigKeySpec, value: ConfigValue): ConfigValue {
  return spec.format === "hotkey" && typeof value === "string" ? normalizeHotkey(value) : value;
}

const HOTKEY_MODIFIER = /^(CommandOrControl|CmdOrCtrl|CmdOrControl|Command|Cmd|Control|Ctrl|Alt|Option|AltGr|Shift|Super|Meta)$/i;
const HOTKEY_KEY = /^([A-Z0-9]|F([1-9]|1[0-9]|2[0-4])|Space|Enter|Return|Tab|Backspace|Delete|Escape|Esc|Insert|Home|End|PageUp|PageDown|Up|Down|Left|Right|Plus|Minus|Equal|Comma|Period|Slash|Backslash|Semicolon|Quote|Backquote|BracketLeft|BracketRight|Key[A-Z]|Digit[0-9])$/i;

function formatError(format: ConfigKeySpec["format"], v: string): string | undefined {
  switch (format) {
    case "url":
      return v === "" || /^https?:\/\/\S+$/i.test(v) ? undefined : "needs an http(s):// address or nothing";
    case "mirror":
      return isMirrorPrefix(v) ? undefined : `${JSON.stringify(v)} is not a mirror prefix like https://mirror.example.com/`;
    case "sourceChoice":
      return v === "auto" || v === "direct" || isMirrorPrefix(v)
        ? undefined
        : `${JSON.stringify(v)} must be "auto", "direct", or a mirror prefix like https://mirror.example.com/`;
    case "language":
      return v === "auto" || /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(v) ? undefined : "needs auto or a language code such as zh or en";
    case "hotkey": {
      if (HOTKEY_SOLO_KEYS.includes(normalizeHotkey(v))) return undefined;
      const parts = v.split("+").map((p) => p.trim());
      const key = parts.pop() ?? "";
      if (!parts.length || !parts.every((p) => HOTKEY_MODIFIER.test(p)) || !HOTKEY_KEY.test(key)) {
        return "needs a shortcut with a modifier (CommandOrControl+Shift+Space) or one modifier key alone (RightOption, RightControl, RightCommand, RightShift, Fn)";
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

/** Why `value` cannot be stored under `spec`, or undefined when it can. */
export function configValueError(spec: ConfigKeySpec, value: unknown): string | undefined {
  switch (spec.type) {
    case "boolean":
      return typeof value === "boolean" ? undefined : "needs true or false";
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value)) return "needs a whole number";
      if ((spec.min !== undefined && value < spec.min) || (spec.max !== undefined && value > spec.max)) return `needs ${spec.min}–${spec.max}`;
      return undefined;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) return "needs a number";
      if ((spec.min !== undefined && value < spec.min) || (spec.max !== undefined && value > spec.max)) return `needs ${spec.min}–${spec.max}`;
      return undefined;
    case "enum":
      return typeof value === "string" && spec.values!.includes(value) ? undefined : `needs one of ${spec.values!.join(", ")}`;
    case "string":
      if (typeof value !== "string" || value.length > 500) return "needs a short text";
      return formatError(spec.format, value);
    case "list":
      if (!Array.isArray(value) || value.length > 20 || !value.every((x) => typeof x === "string")) return "needs a list of up to 20 texts";
      for (const x of value as string[]) {
        const e = formatError(spec.format, x);
        if (e) return e;
      }
      return undefined;
  }
}

/** Typed text (the CLI's `config set`) as a value of `key`: true/false/on/off, numbers, comma lists or a JSON array. */
export function parseConfigText(key: string, text: string): { value: ConfigValue } | { error: string } {
  const spec = configKeySpec(key);
  if (!spec) return { error: `unknown key ${key}` };
  const t = text.trim();
  let value: unknown = t;
  if (spec.type === "boolean") value = /^(true|on|yes|1)$/i.test(t) ? true : /^(false|off|no|0)$/i.test(t) ? false : t;
  else if (spec.type === "integer") value = /^-?\d+$/.test(t) ? Number(t) : t;
  else if (spec.type === "number") value = /^-?\d+(?:\.\d+)?$/.test(t) ? Number(t) : t;
  else if (spec.type === "list") {
    if (t.startsWith("[")) {
      try {
        value = JSON.parse(t);
      } catch {
        return { error: "not a JSON array" };
      }
    } else value = t ? t.split(",").map((x) => x.trim()).filter(Boolean) : [];
  } else if (spec.type === "string") value = text;
  const error = configValueError(spec, value);
  return error ? { error: `${key} ${error}` } : { value: normalizeConfigValue(spec, value as ConfigValue) };
}

const SECRET_NAME = /token|secret|password|passwd|api[-_]?key|private[-_]?key|credential/i;
const MAX_SECRET_SCAN_DEPTH = 64;
const MAX_SECRET_SCAN_NODES = 10_000;

/** Keys anywhere in the file that look like they hold a secret (iterative, cycle-safe, depth-bounded). */
function secretKeys(root: unknown, at: string, out: string[]): string[] {
  if (!root || typeof root !== "object" || out.length > 20) return out;
  const visited = new WeakSet<object>();
  const stack: Array<{ val: object; path: string; depth: number }> = [{ val: root, path: at, depth: 0 }];
  let scannedNodes = 0;

  while (stack.length > 0 && out.length <= 20 && scannedNodes < MAX_SECRET_SCAN_NODES) {
    const item = stack.pop()!;
    const { val, path, depth } = item;
    if (visited.has(val)) continue;
    visited.add(val);
    scannedNodes += 1;

    if (Array.isArray(val)) {
      if (depth >= MAX_SECRET_SCAN_DEPTH) continue;
      for (let i = val.length - 1; i >= 0 && out.length <= 20; i -= 1) {
        const el = val[i];
        if (el && typeof el === "object") {
          stack.push({ val: el, path: path ? `${path}.${i}` : String(i), depth: depth + 1 });
        }
      }
      continue;
    }

    const keys = Object.keys(val as Record<string, unknown>);
    const rec = val as Record<string, unknown>;
    for (let i = keys.length - 1; i >= 0 && out.length <= 20; i -= 1) {
      const k = keys[i]!;
      const key = path ? `${path}.${k}` : k;
      if (SECRET_NAME.test(k)) {
        out.push(key);
        if (out.length > 20) break;
      } else if (depth < MAX_SECRET_SCAN_DEPTH) {
        const child = rec[k];
        if (child && typeof child === "object") {
          stack.push({ val: child, path: key, depth: depth + 1 });
        }
      }
    }
  }
  return out;
}

/** The file's content as typed values: defaults for what is missing or wrong, and what was wrong. Never throws. */
export function parseClientConfig(raw: unknown): { config: ClientConfig; problems: ConfigProblem[] } {
  const config = defaultClientConfig() as unknown as Record<string, Record<string, unknown>> & { version: number };
  const problems: ConfigProblem[] = [];
  if (raw === undefined || raw === null) return { config: config as unknown as ClientConfig, problems };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    problems.push({ key: "", level: "error", message: "the file is not a JSON object; defaults are used" });
    return { config: config as unknown as ClientConfig, problems };
  }
  const file = raw as Record<string, unknown>;
  for (const key of secretKeys(file, "", [])) problems.push({ key, level: "error", message: "secrets do not belong in config.json (tokens stay in hostd.json)" });
  const sections: readonly string[] = CLIENT_CONFIG_SECTIONS;
  for (const [name, section] of Object.entries(file)) {
    if (name === "version") {
      if (typeof section === "number" && Number.isInteger(section) && section >= 1) config.version = section;
      else problems.push({ key: "version", level: "warn", message: `version should be ${CLIENT_CONFIG_VERSION}` });
      continue;
    }
    if (name === "$schema") continue;
    if (!sections.includes(name)) {
      problems.push({ key: name, level: "warn", message: "unknown section, kept as it is" });
      continue;
    }
    if (!section || typeof section !== "object" || Array.isArray(section)) {
      problems.push({ key: name, level: "error", message: "needs to be an object; defaults are used" });
      continue;
    }
    for (const [k, v] of Object.entries(section as Record<string, unknown>)) {
      const key = `${name}.${k}`;
      const spec = configKeySpec(key);
      if (!spec) {
        problems.push({ key, level: "warn", message: "unknown key, kept as it is" });
        continue;
      }
      const error = configValueError(spec, v);
      if (error) problems.push({ key, level: "error", message: `${error}; the default (${JSON.stringify(spec.default)}) is used` });
      else config[name]![k] = Array.isArray(v) ? [...v] : normalizeConfigValue(spec, v as ConfigValue);
    }
  }
  if (config.version > CLIENT_CONFIG_VERSION) problems.push({ key: "version", level: "warn", message: `written by a newer version (${config.version}); keys this one does not know are kept` });
  return { config: config as unknown as ClientConfig, problems };
}

const FORBIDDEN_CONFIG_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isForbiddenConfigKey(segment: string): boolean {
  return FORBIDDEN_CONFIG_KEYS.has(segment);
}

function cloneSafeConfigValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => cloneSafeConfigValue(item, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isForbiddenConfigKey(k)) continue;
      out[k] = cloneSafeConfigValue(v, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function getConfigValue(config: ClientConfig, key: string): ConfigValue | undefined {
  const parts = key.split(".");
  if (parts.length !== 2) return undefined;
  const [section, name] = parts as [string, string];
  if (!section || !name || isForbiddenConfigKey(section) || isForbiddenConfigKey(name)) return undefined;
  const root = config as unknown as Record<string, unknown>;
  if (!Object.hasOwn(root, section)) return undefined;
  const sec = root[section];
  if (!sec || typeof sec !== "object" || Array.isArray(sec)) return undefined;
  const rec = sec as Record<string, ConfigValue>;
  return Object.hasOwn(rec, name) ? rec[name] : undefined;
}

/**
 * The file's object with one key set (`value`) or removed (undefined: back to the default),
 * everything else as it was, and `version` written. Validate first (`parseConfigText`, `configValueError`).
 */
export function withConfigValue(raw: unknown, key: string, value: ConfigValue | undefined): Record<string, unknown> {
  const file: Record<string, unknown> =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (cloneSafeConfigValue(raw) as Record<string, unknown>)
      : {};
  const v = file.version;
  const out: Record<string, unknown> = {
    version: typeof v === "number" && Number.isInteger(v) && v > CLIENT_CONFIG_VERSION ? v : CLIENT_CONFIG_VERSION,
  };
  for (const [k, x] of Object.entries(file)) {
    if (k === "version" || isForbiddenConfigKey(k)) continue;
    out[k] = x;
  }
  if (typeof key !== "string") return out;
  const parts = key.split(".");
  if (parts.length !== 2) return out;
  const [section, name] = parts as [string, string];
  if (!section || !name || isForbiddenConfigKey(section) || isForbiddenConfigKey(name)) return out;
  const spec = configKeySpec(key);
  if (spec && value !== undefined) value = normalizeConfigValue(spec, value);
  const cur = Object.hasOwn(out, section) ? out[section] : undefined;
  const sec: Record<string, unknown> = {};
  if (cur && typeof cur === "object" && !Array.isArray(cur)) {
    for (const [k, x] of Object.entries(cur as Record<string, unknown>)) {
      if (isForbiddenConfigKey(k)) continue;
      sec[k] = x;
    }
  }
  if (value === undefined) delete sec[name];
  else sec[name] = Array.isArray(value) ? [...value] : value;
  if (Object.keys(sec).length) out[section] = sec;
  else delete out[section];
  return out;
}

// ---------------------------------------------------------------------------
// Helpers shared by host and app
// ---------------------------------------------------------------------------

export const SHELL_HARNESSES = new Set(["sh", "zsh", "bash", "dash", "fish", "nu", "pwsh", "powershell", "cmd", "shell"]);

export function normalizeStatus(raw: string | null | undefined): AgentStatus {
  switch ((raw ?? "").toLowerCase()) {
    case "working":
    case "work":
    case "busy":
      return "working";
    case "blocked":
    case "waiting":
    case "needs_input":
    // The program stopped on an error (e.g. "pick a different model"): it waits for a person too.
    // `statusNote` carries what it said.
    case "error":
    case "failed":
      return "blocked";
    case "done":
      return "done";
    case "idle":
      return "idle";
    default:
      return "unknown";
  }
}

/** Sort weight: what needs a human first. */
export const STATUS_ORDER: Record<AgentStatus, number> = {
  blocked: 0,
  working: 1,
  done: 2,
  idle: 3,
  unknown: 4,
};

// ---------------------------------------------------------------------------
// Direct links (phone <-> computer without the relay)

/** What `direct.offer` returns. */
export interface DirectOffer {
  port: number;
  /** This computer's addresses, the likeliest first (LAN, then VPN). */
  addrs: string[];
  /** Single use; dies at `expiresAt` if unused. */
  ticket: string;
  /** 32 bytes, base64: the ChaCha20-Poly1305 key of the one link this ticket opens. */
  key: string;
  expiresAt: number;
  /** Typed direct TCP endpoints including router-mapped public ports (backward-compatible extension). */
  endpoints?: DirectEndpoint[];
  /** Optional native encrypted UDP hole-punching offer metadata. */
  udpPunch?: DirectUdpPunchOffer;
}

export const DIRECT_PATH = "/v1/direct";
export const DIRECT_PING_PATH = "/v1/direct-ping";

/** Formats an IPv4/IPv6 host for a WebSocket URL without double-bracketing IPv6 literals. */
export function formatDirectWsHost(addr: string): string {
  const trimmed = addr.trim();
  const unbracketed = trimmed.replace(/^\[+|\]+$/g, "");
  return unbracketed.includes(":") ? `[${unbracketed}]` : unbracketed;
}

/**
 * Loopback direct bootstrap (`~/.config/herdr-pocket/hostd-direct.json`, 0600): the desktop app on
 * the SAME computer opens `ws://127.0.0.1:<port>${DIRECT_PATH}?local=1&device=<id>&nonce=<hex>&proof=<hex>`
 * without asking the relay for a ticket. hostd accepts it only from a loopback TCP peer.
 *
 * - `nonce`: 16 random bytes, hex, single use.
 * - `proof`: hex HMAC-SHA256(key = token bytes, msg = `${DIRECT_LOCAL_AUTH_LABEL}${nonce}`).
 * - link key: HMAC-SHA256(key = token bytes, msg = `${DIRECT_LOCAL_KEY_LABEL}${nonce}`), 32 bytes.
 * The token itself never travels on the socket.
 */
export interface DirectLocalBootstrapFile {
  hostId: string;
  port: number;
  /** 32 random bytes, hex. */
  token: string;
  pid: number;
  updatedAt: number;
}
export const DIRECT_LOCAL_BOOTSTRAP_FILE = "hostd-direct.json";
export const DIRECT_LOCAL_AUTH_LABEL = "herdr-pocket/direct-local/v1/auth:";
export const DIRECT_LOCAL_KEY_LABEL = "herdr-pocket/direct-local/v1/key:";

/** Domestic China STUN servers (routed DIRECT under split-DNS/GeoIP proxy TUN rules). */
export const WEBRTC_STUN_URLS_CN = [
  "stun:stun.douyucdn.cn:18000",
  "stun:stun.chat.bilibili.com:3478",
  "stun:stun.qq.com:3478",
  "stun:stun.miwifi.com:3478",
] as const;

/** Global STUN servers (used outside Mainland China or as separate retry when CN STUN yields no srflx). */
export const WEBRTC_STUN_URLS_GLOBAL = ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] as const;

/** @deprecated Prefer `selectWebRtcStunUrls()` to avoid mixing CN-direct and overseas STUN on one UDP socket. */
export const WEBRTC_STUN_URLS = [...WEBRTC_STUN_URLS_CN, ...WEBRTC_STUN_URLS_GLOBAL] as const;

export type WebRtcStunPool = "cn" | "global";

import { normalizeStunUrlList } from "./stunUrl.ts";
export { STUN_URL_MAX_LENGTH, STUN_URL_MAX_LIST_SIZE, STUN_URL_MIN_PORT, STUN_URL_MAX_PORT, normalizeStunUrl, normalizeStunUrlList } from "./stunUrl.ts";

/** Resolves default STUN pool ("cn" vs "global") without array reference equality. */
export function resolveDefaultWebRtcStunPool(opts?: { preferGlobal?: boolean; timeZone?: string }): WebRtcStunPool {
  if (opts?.preferGlobal) return "global";
  let tz = opts?.timeZone ?? "";
  if (!tz) { try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch { tz = ""; } }
  return tz && !CHINA_TIME_ZONES.has(tz) ? "global" : "cn";
}
/** Selects STUN URLs without mixing CN and overseas STUN on one UDP socket; never injects relayStunUrls into explicit global fallback. */
export function selectWebRtcStunUrls(opts?: { pool?: WebRtcStunPool; preferGlobal?: boolean; timeZone?: string; relayStunUrls?: readonly string[] }): readonly string[] {
  const explicitGlobal = opts?.pool === "global" || Boolean(opts?.preferGlobal);
  const base: readonly string[] = (opts?.pool ?? resolveDefaultWebRtcStunPool(opts)) === "global" ? WEBRTC_STUN_URLS_GLOBAL : WEBRTC_STUN_URLS_CN;
  const extra = explicitGlobal ? [] : normalizeStunUrlList(opts?.relayStunUrls);
  return extra.length ? [...extra, ...base.filter((u) => !extra.includes(u))] : base;
}

/** Non-trickle SDP must cover the initial 500ms STUN RTO and its first
 * exponential retry. Complete ICE and the first usable mapped address exit early. */
export const WEBRTC_GATHER_BUDGET_MS = 500 * (1 + 2);
export const WEBRTC_RPC_CHANNEL = "hp-rpc";
export const WEBRTC_PUT_CHANNEL = "hp-put";
export const WEBRTC_GET_CHANNEL = "hp-get";
export const WEBRTC_PORTAL_CHANNEL = "hp-portal";
export * from "./peerTransport.ts";
export const WEBRTC_BIN_CHUNK_BYTES = 32 * 1024;

export interface WebRtcOfferParams {
  type: "offer";
  sdp: string;
  /** Optional STUN pool chosen by the caller so hostd gathers matching candidates without mixing CN/global. */
  stunPool?: WebRtcStunPool;
}

export interface WebRtcAnswerResult {
  peerId: string;
  type: "answer";
  sdp: string;
}

/**
 * Authenticated encryption, RFC 8439 ChaCha20-Poly1305 (12-byte nonce, 16-byte tag appended). Each side
 * brings its own implementation: Node's crypto on the computer, a JavaScript one in the app.
 */
export interface DirectAead {
  seal(key: Uint8Array, nonce: Uint8Array, plain: Uint8Array): Uint8Array;
  /** Null when the data was not sealed with this key and nonce. */
  open(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array): Uint8Array | null;
}

/** Who sealed a frame: part of the nonce, so the two directions never share one. */
export const DIRECT_FROM_PHONE = 1;
export const DIRECT_FROM_HOST = 2;

/** Nonce of the `n`th frame one side sends: its direction byte, then `n` as a 64-bit big-endian count. */
export function directNonce(from: number, n: number): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError("direct frame counter exhausted or invalid");
  const nonce = new Uint8Array(12);
  nonce[0] = from;
  let x = n;
  for (let i = 11; i >= 4; i--) {
    nonce[i] = x % 256;
    x = Math.floor(x / 256);
  }
  return nonce;
}

function u32le(b: Uint8Array, o: number): number {
  return (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
}

function writeU32le(b: Uint8Array, o: number, v: number): void {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
  b[o + 2] = (v >>> 16) & 0xff;
  b[o + 3] = (v >>> 24) & 0xff;
}

const CHACHA_SCRATCH = new Uint8Array(64);
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const POLY_INV13 = 1 / 8192;
const POLY_INV26 = 1 / 67108864;

function chacha20BlockWords(
  k0: number,
  k1: number,
  k2: number,
  k3: number,
  k4: number,
  k5: number,
  k6: number,
  k7: number,
  counter: number,
  n0: number,
  n1: number,
  n2: number,
  out: Uint8Array,
): void {
  const c0 = 0x61707865;
  const c1 = 0x3320646e;
  const c2 = 0x79622d32;
  const c3 = 0x6b206574;

  let x0 = c0, x1 = c1, x2 = c2, x3 = c3;
  let x4 = k0, x5 = k1, x6 = k2, x7 = k3;
  let x8 = k4, x9 = k5, x10 = k6, x11 = k7;
  let x12 = counter | 0, x13 = n0, x14 = n1, x15 = n2;

  for (let i = 0; i < 10; i++) {
    x0 = (x0 + x4) | 0; x12 ^= x0; x12 = (x12 << 16) | (x12 >>> 16);
    x8 = (x8 + x12) | 0; x4 ^= x8; x4 = (x4 << 12) | (x4 >>> 20);
    x0 = (x0 + x4) | 0; x12 ^= x0; x12 = (x12 << 8) | (x12 >>> 24);
    x8 = (x8 + x12) | 0; x4 ^= x8; x4 = (x4 << 7) | (x4 >>> 25);

    x1 = (x1 + x5) | 0; x13 ^= x1; x13 = (x13 << 16) | (x13 >>> 16);
    x9 = (x9 + x13) | 0; x5 ^= x9; x5 = (x5 << 12) | (x5 >>> 20);
    x1 = (x1 + x5) | 0; x13 ^= x1; x13 = (x13 << 8) | (x13 >>> 24);
    x9 = (x9 + x13) | 0; x5 ^= x9; x5 = (x5 << 7) | (x5 >>> 25);

    x2 = (x2 + x6) | 0; x14 ^= x2; x14 = (x14 << 16) | (x14 >>> 16);
    x10 = (x10 + x14) | 0; x6 ^= x10; x6 = (x6 << 12) | (x6 >>> 20);
    x2 = (x2 + x6) | 0; x14 ^= x2; x14 = (x14 << 8) | (x14 >>> 24);
    x10 = (x10 + x14) | 0; x6 ^= x10; x6 = (x6 << 7) | (x6 >>> 25);

    x3 = (x3 + x7) | 0; x15 ^= x3; x15 = (x15 << 16) | (x15 >>> 16);
    x11 = (x11 + x15) | 0; x7 ^= x11; x7 = (x7 << 12) | (x7 >>> 20);
    x3 = (x3 + x7) | 0; x15 ^= x3; x15 = (x15 << 8) | (x15 >>> 24);
    x11 = (x11 + x15) | 0; x7 ^= x11; x7 = (x7 << 7) | (x7 >>> 25);

    x0 = (x0 + x5) | 0; x15 ^= x0; x15 = (x15 << 16) | (x15 >>> 16);
    x10 = (x10 + x15) | 0; x5 ^= x10; x5 = (x5 << 12) | (x5 >>> 20);
    x0 = (x0 + x5) | 0; x15 ^= x0; x15 = (x15 << 8) | (x15 >>> 24);
    x10 = (x10 + x15) | 0; x5 ^= x10; x5 = (x5 << 7) | (x5 >>> 25);

    x1 = (x1 + x6) | 0; x12 ^= x1; x12 = (x12 << 16) | (x12 >>> 16);
    x11 = (x11 + x12) | 0; x6 ^= x11; x6 = (x6 << 12) | (x6 >>> 20);
    x1 = (x1 + x6) | 0; x12 ^= x1; x12 = (x12 << 8) | (x12 >>> 24);
    x11 = (x11 + x12) | 0; x6 ^= x11; x6 = (x6 << 7) | (x6 >>> 25);

    x2 = (x2 + x7) | 0; x13 ^= x2; x13 = (x13 << 16) | (x13 >>> 16);
    x8 = (x8 + x13) | 0; x7 ^= x8; x7 = (x7 << 12) | (x7 >>> 20);
    x2 = (x2 + x7) | 0; x13 ^= x2; x13 = (x13 << 8) | (x13 >>> 24);
    x8 = (x8 + x13) | 0; x7 ^= x8; x7 = (x7 << 7) | (x7 >>> 25);

    x3 = (x3 + x4) | 0; x14 ^= x3; x14 = (x14 << 16) | (x14 >>> 16);
    x9 = (x9 + x14) | 0; x4 ^= x9; x4 = (x4 << 12) | (x4 >>> 20);
    x3 = (x3 + x4) | 0; x14 ^= x3; x14 = (x14 << 8) | (x14 >>> 24);
    x9 = (x9 + x14) | 0; x4 ^= x9; x4 = (x4 << 7) | (x4 >>> 25);
  }

  writeU32le(out, 0, (x0 + c0) | 0);
  writeU32le(out, 4, (x1 + c1) | 0);
  writeU32le(out, 8, (x2 + c2) | 0);
  writeU32le(out, 12, (x3 + c3) | 0);
  writeU32le(out, 16, (x4 + k0) | 0);
  writeU32le(out, 20, (x5 + k1) | 0);
  writeU32le(out, 24, (x6 + k2) | 0);
  writeU32le(out, 28, (x7 + k3) | 0);
  writeU32le(out, 32, (x8 + k4) | 0);
  writeU32le(out, 36, (x9 + k5) | 0);
  writeU32le(out, 40, (x10 + k6) | 0);
  writeU32le(out, 44, (x11 + k7) | 0);
  writeU32le(out, 48, (x12 + counter) | 0);
  writeU32le(out, 52, (x13 + n0) | 0);
  writeU32le(out, 56, (x14 + n1) | 0);
  writeU32le(out, 60, (x15 + n2) | 0);
}

function chacha20XorWords(
  k0: number,
  k1: number,
  k2: number,
  k3: number,
  k4: number,
  k5: number,
  k6: number,
  k7: number,
  n0: number,
  n1: number,
  n2: number,
  input: Uint8Array,
  out: Uint8Array,
): void {
  const c0 = 0x61707865;
  const c1 = 0x3320646e;
  const c2 = 0x79622d32;
  const c3 = 0x6b206574;
  const len = input.length;
  const fullEnd = len & ~63;
  let counter = 1;
  let offset = 0;

  if (IS_LITTLE_ENDIAN && fullEnd > 0 && (input.byteOffset & 3) === 0 && (out.byteOffset & 3) === 0) {
    const wordCount = fullEnd >>> 2;
    const in32 = new Uint32Array(input.buffer, input.byteOffset, wordCount);
    const out32 = new Uint32Array(out.buffer, out.byteOffset, wordCount);
    for (let wOff = 0; wOff < wordCount; wOff += 16) {
      let x0 = c0, x1 = c1, x2 = c2, x3 = c3;
      let x4 = k0, x5 = k1, x6 = k2, x7 = k3;
      let x8 = k4, x9 = k5, x10 = k6, x11 = k7;
      let x12 = counter, x13 = n0, x14 = n1, x15 = n2;

      for (let i = 0; i < 10; i++) {
        x0 = (x0 + x4) | 0; x12 ^= x0; x12 = (x12 << 16) | (x12 >>> 16);
        x8 = (x8 + x12) | 0; x4 ^= x8; x4 = (x4 << 12) | (x4 >>> 20);
        x0 = (x0 + x4) | 0; x12 ^= x0; x12 = (x12 << 8) | (x12 >>> 24);
        x8 = (x8 + x12) | 0; x4 ^= x8; x4 = (x4 << 7) | (x4 >>> 25);

        x1 = (x1 + x5) | 0; x13 ^= x1; x13 = (x13 << 16) | (x13 >>> 16);
        x9 = (x9 + x13) | 0; x5 ^= x9; x5 = (x5 << 12) | (x5 >>> 20);
        x1 = (x1 + x5) | 0; x13 ^= x1; x13 = (x13 << 8) | (x13 >>> 24);
        x9 = (x9 + x13) | 0; x5 ^= x9; x5 = (x5 << 7) | (x5 >>> 25);

        x2 = (x2 + x6) | 0; x14 ^= x2; x14 = (x14 << 16) | (x14 >>> 16);
        x10 = (x10 + x14) | 0; x6 ^= x10; x6 = (x6 << 12) | (x6 >>> 20);
        x2 = (x2 + x6) | 0; x14 ^= x2; x14 = (x14 << 8) | (x14 >>> 24);
        x10 = (x10 + x14) | 0; x6 ^= x10; x6 = (x6 << 7) | (x6 >>> 25);

        x3 = (x3 + x7) | 0; x15 ^= x3; x15 = (x15 << 16) | (x15 >>> 16);
        x11 = (x11 + x15) | 0; x7 ^= x11; x7 = (x7 << 12) | (x7 >>> 20);
        x3 = (x3 + x7) | 0; x15 ^= x3; x15 = (x15 << 8) | (x15 >>> 24);
        x11 = (x11 + x15) | 0; x7 ^= x11; x7 = (x7 << 7) | (x7 >>> 25);

        x0 = (x0 + x5) | 0; x15 ^= x0; x15 = (x15 << 16) | (x15 >>> 16);
        x10 = (x10 + x15) | 0; x5 ^= x10; x5 = (x5 << 12) | (x5 >>> 20);
        x0 = (x0 + x5) | 0; x15 ^= x0; x15 = (x15 << 8) | (x15 >>> 24);
        x10 = (x10 + x15) | 0; x5 ^= x10; x5 = (x5 << 7) | (x5 >>> 25);

        x1 = (x1 + x6) | 0; x12 ^= x1; x12 = (x12 << 16) | (x12 >>> 16);
        x11 = (x11 + x12) | 0; x6 ^= x11; x6 = (x6 << 12) | (x6 >>> 20);
        x1 = (x1 + x6) | 0; x12 ^= x1; x12 = (x12 << 8) | (x12 >>> 24);
        x11 = (x11 + x12) | 0; x6 ^= x11; x6 = (x6 << 7) | (x6 >>> 25);

        x2 = (x2 + x7) | 0; x13 ^= x2; x13 = (x13 << 16) | (x13 >>> 16);
        x8 = (x8 + x13) | 0; x7 ^= x8; x7 = (x7 << 12) | (x7 >>> 20);
        x2 = (x2 + x7) | 0; x13 ^= x2; x13 = (x13 << 8) | (x13 >>> 24);
        x8 = (x8 + x13) | 0; x7 ^= x8; x7 = (x7 << 7) | (x7 >>> 25);

        x3 = (x3 + x4) | 0; x14 ^= x3; x14 = (x14 << 16) | (x14 >>> 16);
        x9 = (x9 + x14) | 0; x4 ^= x9; x4 = (x4 << 12) | (x4 >>> 20);
        x3 = (x3 + x4) | 0; x14 ^= x3; x14 = (x14 << 8) | (x14 >>> 24);
        x9 = (x9 + x14) | 0; x4 ^= x9; x4 = (x4 << 7) | (x4 >>> 25);
      }

      out32[wOff] = in32[wOff]! ^ ((x0 + c0) | 0);
      out32[wOff + 1] = in32[wOff + 1]! ^ ((x1 + c1) | 0);
      out32[wOff + 2] = in32[wOff + 2]! ^ ((x2 + c2) | 0);
      out32[wOff + 3] = in32[wOff + 3]! ^ ((x3 + c3) | 0);
      out32[wOff + 4] = in32[wOff + 4]! ^ ((x4 + k0) | 0);
      out32[wOff + 5] = in32[wOff + 5]! ^ ((x5 + k1) | 0);
      out32[wOff + 6] = in32[wOff + 6]! ^ ((x6 + k2) | 0);
      out32[wOff + 7] = in32[wOff + 7]! ^ ((x7 + k3) | 0);
      out32[wOff + 8] = in32[wOff + 8]! ^ ((x8 + k4) | 0);
      out32[wOff + 9] = in32[wOff + 9]! ^ ((x9 + k5) | 0);
      out32[wOff + 10] = in32[wOff + 10]! ^ ((x10 + k6) | 0);
      out32[wOff + 11] = in32[wOff + 11]! ^ ((x11 + k7) | 0);
      out32[wOff + 12] = in32[wOff + 12]! ^ ((x12 + counter) | 0);
      out32[wOff + 13] = in32[wOff + 13]! ^ ((x13 + n0) | 0);
      out32[wOff + 14] = in32[wOff + 14]! ^ ((x14 + n1) | 0);
      out32[wOff + 15] = in32[wOff + 15]! ^ ((x15 + n2) | 0);
      counter = (counter + 1) | 0;
    }
    offset = fullEnd;
  } else {
    for (; offset < fullEnd; offset += 64) {
      chacha20BlockWords(k0, k1, k2, k3, k4, k5, k6, k7, counter, n0, n1, n2, CHACHA_SCRATCH);
      counter = (counter + 1) | 0;
      for (let i = 0; i < 64; i++) {
        out[offset + i] = input[offset + i]! ^ CHACHA_SCRATCH[i]!;
      }
    }
  }

  if (offset < len) {
    chacha20BlockWords(k0, k1, k2, k3, k4, k5, k6, k7, counter, n0, n1, n2, CHACHA_SCRATCH);
    const rem = len - offset;
    for (let i = 0; i < rem; i++) {
      out[offset + i] = input[offset + i]! ^ CHACHA_SCRATCH[i]!;
    }
  }
}

function polyMul5x26(
  a0: number,
  a1: number,
  a2: number,
  a3: number,
  a4: number,
  b0: number,
  b1: number,
  b2: number,
  b3: number,
  b4: number,
  out: Uint32Array,
): void {
  const b0l = b0 & 8191, b0h = b0 >>> 13;
  const b1l = b1 & 8191, b1h = b1 >>> 13;
  const b2l = b2 & 8191, b2h = b2 >>> 13;
  const b3l = b3 & 8191, b3h = b3 >>> 13;
  const b4l = b4 & 8191, b4h = b4 >>> 13;
  const s1l = b1l * 5, s1h = b1h * 5;
  const s2l = b2l * 5, s2h = b2h * 5;
  const s3l = b3l * 5, s3h = b3h * 5;
  const s4l = b4l * 5, s4h = b4h * 5;

  const l0 = a0 * b0l + a1 * s4l + a2 * s3l + a3 * s2l + a4 * s1l;
  const u0 = a0 * b0h + a1 * s4h + a2 * s3h + a3 * s2h + a4 * s1h;
  const l1 = a0 * b1l + a1 * b0l + a2 * s4l + a3 * s3l + a4 * s2l;
  const u1 = a0 * b1h + a1 * b0h + a2 * s4h + a3 * s3h + a4 * s2h;
  const l2 = a0 * b2l + a1 * b1l + a2 * b0l + a3 * s4l + a4 * s3l;
  const u2 = a0 * b2h + a1 * b1h + a2 * b0h + a3 * s4h + a4 * s3h;
  const l3 = a0 * b3l + a1 * b2l + a2 * b1l + a3 * b0l + a4 * s4l;
  const u3 = a0 * b3h + a1 * b2h + a2 * b1h + a3 * b0h + a4 * s4h;
  const l4 = a0 * b4l + a1 * b3l + a2 * b2l + a3 * b1l + a4 * b0l;
  const u4 = a0 * b4h + a1 * b3h + a2 * b2h + a3 * b1h + a4 * b0h;

  let ql = Math.floor(l0 * POLY_INV13); let lo = l0 - ql * 8192; let m = u0 + ql; let c = Math.floor(m * POLY_INV13); let h0 = lo + ((m - c * 8192) << 13);
  let lc = l1 + c; ql = Math.floor(lc * POLY_INV13); lo = lc - ql * 8192; m = u1 + ql; c = Math.floor(m * POLY_INV13); let h1 = lo + ((m - c * 8192) << 13);
  lc = l2 + c; ql = Math.floor(lc * POLY_INV13); lo = lc - ql * 8192; m = u2 + ql; c = Math.floor(m * POLY_INV13); let h2 = lo + ((m - c * 8192) << 13);
  lc = l3 + c; ql = Math.floor(lc * POLY_INV13); lo = lc - ql * 8192; m = u3 + ql; c = Math.floor(m * POLY_INV13); let h3 = lo + ((m - c * 8192) << 13);
  lc = l4 + c; ql = Math.floor(lc * POLY_INV13); lo = lc - ql * 8192; m = u4 + ql; c = Math.floor(m * POLY_INV13); let h4 = lo + ((m - c * 8192) << 13);

  h0 += c * 5;
  c = Math.floor(h0 * POLY_INV26); h0 -= c * 67108864; h1 += c;
  c = Math.floor(h1 * POLY_INV26); h1 -= c * 67108864; h2 += c;
  c = h2 >>> 26; h2 &= 0x3ffffff; h3 += c;
  c = h3 >>> 26; h3 &= 0x3ffffff; h4 += c;
  c = h4 >>> 26; h4 &= 0x3ffffff; h0 += c * 5;
  c = h0 >>> 26; h0 &= 0x3ffffff; h1 += c;
  c = h1 >>> 26; h1 &= 0x3ffffff; h2 += c;

  out[0] = h0; out[1] = h1; out[2] = h2; out[3] = h3; out[4] = h4;
}

const POLY_POW_SCRATCH = new Uint32Array(5);

function poly1305AeadTag(otk: Uint8Array, ciphertext: Uint8Array, ctLen: number, tagOut: Uint8Array, tagOffset: number): void {
  // Clamp r = otk[0..16] into five 26-bit limbs mod (2^130 - 5).
  const rb0 = u32le(otk, 0) & 0x0fff_ffff;
  const rb1 = u32le(otk, 4) & 0x0fff_fffc;
  const rb2 = u32le(otk, 8) & 0x0fff_fffc;
  const rb3 = u32le(otk, 12) & 0x0fff_fffc;

  const r0 = rb0 & 0x3ffffff;
  const r1 = ((rb0 >>> 26) | (rb1 << 6)) & 0x3ffffff;
  const r2 = ((rb1 >>> 20) | (rb2 << 12)) & 0x3ffffff;
  const r3 = ((rb2 >>> 14) | (rb3 << 18)) & 0x3ffffff;
  const r4 = (rb3 >>> 8) & 0x3ffffff;

  const a0l = r0 & 8191, a0h = r0 >>> 13;
  const a1l = r1 & 8191, a1h = r1 >>> 13;
  const a2l = r2 & 8191, a2h = r2 >>> 13;
  const a3l = r3 & 8191, a3h = r3 >>> 13;
  const a4l = r4 & 8191, a4h = r4 >>> 13;
  const as1l = a1l * 5, as1h = a1h * 5;
  const as2l = a2l * 5, as2h = a2h * 5;
  const as3l = a3l * 5, as3h = a3h * 5;
  const as4l = a4l * 5, as4h = a4h * 5;

  let h0 = 0, h1 = 0, h2 = 0, h3 = 0, h4 = 0;
  let offset = 0;

  // 4-block (64-byte) vectorized polynomial step: H = (H + m0)*r^4 + m1*r^3 + m2*r^2 + m3*r.
  // Max intermediate limb sum is <= 6.88e13 (< 2^46), leaving >7 bits of exact IEEE-754 integer headroom.
  const quadEnd = ctLen & ~63;
  if (quadEnd > 0) {
    polyMul5x26(r0, r1, r2, r3, r4, r0, r1, r2, r3, r4, POLY_POW_SCRATCH);
    const p20 = POLY_POW_SCRATCH[0]!, p21 = POLY_POW_SCRATCH[1]!, p22 = POLY_POW_SCRATCH[2]!, p23 = POLY_POW_SCRATCH[3]!, p24 = POLY_POW_SCRATCH[4]!;
    polyMul5x26(p20, p21, p22, p23, p24, r0, r1, r2, r3, r4, POLY_POW_SCRATCH);
    const p30 = POLY_POW_SCRATCH[0]!, p31 = POLY_POW_SCRATCH[1]!, p32 = POLY_POW_SCRATCH[2]!, p33 = POLY_POW_SCRATCH[3]!, p34 = POLY_POW_SCRATCH[4]!;
    polyMul5x26(p20, p21, p22, p23, p24, p20, p21, p22, p23, p24, POLY_POW_SCRATCH);
    const p40 = POLY_POW_SCRATCH[0]!, p41 = POLY_POW_SCRATCH[1]!, p42 = POLY_POW_SCRATCH[2]!, p43 = POLY_POW_SCRATCH[3]!, p44 = POLY_POW_SCRATCH[4]!;

    const b0l = p20 & 8191, b0h = p20 >>> 13, b1l = p21 & 8191, b1h = p21 >>> 13, b2l = p22 & 8191, b2h = p22 >>> 13, b3l = p23 & 8191, b3h = p23 >>> 13, b4l = p24 & 8191, b4h = p24 >>> 13;
    const bs1l = b1l * 5, bs1h = b1h * 5, bs2l = b2l * 5, bs2h = b2h * 5, bs3l = b3l * 5, bs3h = b3h * 5, bs4l = b4l * 5, bs4h = b4h * 5;
    const c0l = p30 & 8191, c0h = p30 >>> 13, c1l = p31 & 8191, c1h = p31 >>> 13, c2l = p32 & 8191, c2h = p32 >>> 13, c3l = p33 & 8191, c3h = p33 >>> 13, c4l = p34 & 8191, c4h = p34 >>> 13;
    const cs1l = c1l * 5, cs1h = c1h * 5, cs2l = c2l * 5, cs2h = c2h * 5, cs3l = c3l * 5, cs3h = c3h * 5, cs4l = c4l * 5, cs4h = c4h * 5;
    const d0l = p40 & 8191, d0h = p40 >>> 13, d1l = p41 & 8191, d1h = p41 >>> 13, d2l = p42 & 8191, d2h = p42 >>> 13, d3l = p43 & 8191, d3h = p43 >>> 13, d4l = p44 & 8191, d4h = p44 >>> 13;
    const ds1l = d1l * 5, ds1h = d1h * 5, ds2l = d2l * 5, ds2h = d2h * 5, ds3l = d3l * 5, ds3h = d3h * 5, ds4l = d4l * 5, ds4h = d4h * 5;

    const aligned = IS_LITTLE_ENDIAN && (ciphertext.byteOffset & 3) === 0;
    const u32 = aligned ? new Uint32Array(ciphertext.buffer, ciphertext.byteOffset, quadEnd >>> 2) : null;

    for (; offset < quadEnd; offset += 64) {
      let w0: number, w1: number, w2: number, w3: number;
      if (u32) {
        const idx = offset >>> 2;
        w0 = u32[idx]!; w1 = u32[idx + 1]!; w2 = u32[idx + 2]!; w3 = u32[idx + 3]!;
      } else {
        w0 = u32le(ciphertext, offset); w1 = u32le(ciphertext, offset + 4); w2 = u32le(ciphertext, offset + 8); w3 = u32le(ciphertext, offset + 12);
      }
      const t0 = h0 + (w0 & 0x3ffffff);
      const t1 = h1 + (((w0 >>> 26) | (w1 << 6)) & 0x3ffffff);
      const t2 = h2 + (((w1 >>> 20) | (w2 << 12)) & 0x3ffffff);
      const t3 = h3 + (((w2 >>> 14) | (w3 << 18)) & 0x3ffffff);
      const t4 = h4 + ((w3 >>> 8) | 0x01000000);

      let l0 = t0 * d0l + t1 * ds4l + t2 * ds3l + t3 * ds2l + t4 * ds1l;
      let u0 = t0 * d0h + t1 * ds4h + t2 * ds3h + t3 * ds2h + t4 * ds1h;
      let l1 = t0 * d1l + t1 * d0l + t2 * ds4l + t3 * ds3l + t4 * ds2l;
      let u1 = t0 * d1h + t1 * d0h + t2 * ds4h + t3 * ds3h + t4 * ds2h;
      let l2 = t0 * d2l + t1 * d1l + t2 * d0l + t3 * ds4l + t4 * ds3l;
      let u2 = t0 * d2h + t1 * d1h + t2 * d0h + t3 * ds4h + t4 * ds3h;
      let l3 = t0 * d3l + t1 * d2l + t2 * d1l + t3 * d0l + t4 * ds4l;
      let u3 = t0 * d3h + t1 * d2h + t2 * d1h + t3 * d0h + t4 * ds4h;
      let l4 = t0 * d4l + t1 * d3l + t2 * d2l + t3 * d1l + t4 * d0l;
      let u4 = t0 * d4h + t1 * d3h + t2 * d2h + t3 * d1h + t4 * d0h;

      if (u32) {
        const idx = (offset >>> 2) + 4;
        w0 = u32[idx]!; w1 = u32[idx + 1]!; w2 = u32[idx + 2]!; w3 = u32[idx + 3]!;
      } else {
        w0 = u32le(ciphertext, offset + 16); w1 = u32le(ciphertext, offset + 20); w2 = u32le(ciphertext, offset + 24); w3 = u32le(ciphertext, offset + 28);
      }
      let m0 = w0 & 0x3ffffff, m1 = ((w0 >>> 26) | (w1 << 6)) & 0x3ffffff, m2 = ((w1 >>> 20) | (w2 << 12)) & 0x3ffffff, m3 = ((w2 >>> 14) | (w3 << 18)) & 0x3ffffff, m4 = (w3 >>> 8) | 0x01000000;
      l0 += m0 * c0l + m1 * cs4l + m2 * cs3l + m3 * cs2l + m4 * cs1l;
      u0 += m0 * c0h + m1 * cs4h + m2 * cs3h + m3 * cs2h + m4 * cs1h;
      l1 += m0 * c1l + m1 * c0l + m2 * cs4l + m3 * cs3l + m4 * cs2l;
      u1 += m0 * c1h + m1 * c0h + m2 * cs4h + m3 * cs3h + m4 * cs2h;
      l2 += m0 * c2l + m1 * c1l + m2 * c0l + m3 * cs4l + m4 * cs3l;
      u2 += m0 * c2h + m1 * c1h + m2 * c0h + m3 * cs4h + m4 * cs3h;
      l3 += m0 * c3l + m1 * c2l + m2 * c1l + m3 * c0l + m4 * cs4l;
      u3 += m0 * c3h + m1 * c2h + m2 * c1h + m3 * c0h + m4 * cs4h;
      l4 += m0 * c4l + m1 * c3l + m2 * c2l + m3 * c1l + m4 * c0l;
      u4 += m0 * c4h + m1 * c3h + m2 * c2h + m3 * c1h + m4 * c0h;

      if (u32) {
        const idx = (offset >>> 2) + 8;
        w0 = u32[idx]!; w1 = u32[idx + 1]!; w2 = u32[idx + 2]!; w3 = u32[idx + 3]!;
      } else {
        w0 = u32le(ciphertext, offset + 32); w1 = u32le(ciphertext, offset + 36); w2 = u32le(ciphertext, offset + 40); w3 = u32le(ciphertext, offset + 44);
      }
      m0 = w0 & 0x3ffffff; m1 = ((w0 >>> 26) | (w1 << 6)) & 0x3ffffff; m2 = ((w1 >>> 20) | (w2 << 12)) & 0x3ffffff; m3 = ((w2 >>> 14) | (w3 << 18)) & 0x3ffffff; m4 = (w3 >>> 8) | 0x01000000;
      l0 += m0 * b0l + m1 * bs4l + m2 * bs3l + m3 * bs2l + m4 * bs1l;
      u0 += m0 * b0h + m1 * bs4h + m2 * bs3h + m3 * bs2h + m4 * bs1h;
      l1 += m0 * b1l + m1 * b0l + m2 * bs4l + m3 * bs3l + m4 * bs2l;
      u1 += m0 * b1h + m1 * b0h + m2 * bs4h + m3 * bs3h + m4 * bs2h;
      l2 += m0 * b2l + m1 * b1l + m2 * b0l + m3 * bs4l + m4 * bs3l;
      u2 += m0 * b2h + m1 * b1h + m2 * b0h + m3 * bs4h + m4 * bs3h;
      l3 += m0 * b3l + m1 * b2l + m2 * b1l + m3 * b0l + m4 * bs4l;
      u3 += m0 * b3h + m1 * b2h + m2 * b1h + m3 * b0h + m4 * bs4h;
      l4 += m0 * b4l + m1 * b3l + m2 * b2l + m3 * b1l + m4 * b0l;
      u4 += m0 * b4h + m1 * b3h + m2 * b2h + m3 * b1h + m4 * b0h;

      if (u32) {
        const idx = (offset >>> 2) + 12;
        w0 = u32[idx]!; w1 = u32[idx + 1]!; w2 = u32[idx + 2]!; w3 = u32[idx + 3]!;
      } else {
        w0 = u32le(ciphertext, offset + 48); w1 = u32le(ciphertext, offset + 52); w2 = u32le(ciphertext, offset + 56); w3 = u32le(ciphertext, offset + 60);
      }
      m0 = w0 & 0x3ffffff; m1 = ((w0 >>> 26) | (w1 << 6)) & 0x3ffffff; m2 = ((w1 >>> 20) | (w2 << 12)) & 0x3ffffff; m3 = ((w2 >>> 14) | (w3 << 18)) & 0x3ffffff; m4 = (w3 >>> 8) | 0x01000000;
      l0 += m0 * a0l + m1 * as4l + m2 * as3l + m3 * as2l + m4 * as1l;
      u0 += m0 * a0h + m1 * as4h + m2 * as3h + m3 * as2h + m4 * as1h;
      l1 += m0 * a1l + m1 * a0l + m2 * as4l + m3 * as3l + m4 * as2l;
      u1 += m0 * a1h + m1 * a0h + m2 * as4h + m3 * as3h + m4 * as2h;
      l2 += m0 * a2l + m1 * a1l + m2 * a0l + m3 * as4l + m4 * as3l;
      u2 += m0 * a2h + m1 * a1h + m2 * a0h + m3 * as4h + m4 * as3h;
      l3 += m0 * a3l + m1 * a2l + m2 * a1l + m3 * a0l + m4 * as4l;
      u3 += m0 * a3h + m1 * a2h + m2 * a1h + m3 * a0h + m4 * as4h;
      l4 += m0 * a4l + m1 * a3l + m2 * a2l + m3 * a1l + m4 * a0l;
      u4 += m0 * a4h + m1 * a3h + m2 * a2h + m3 * a1h + m4 * a0h;

      const ql0 = Math.floor(l0 * POLY_INV13), m_0 = u0 + ql0, qu0 = Math.floor(m_0 * POLY_INV13);
      const ql1 = Math.floor(l1 * POLY_INV13), m_1 = u1 + ql1, qu1 = Math.floor(m_1 * POLY_INV13);
      const ql2 = Math.floor(l2 * POLY_INV13), m_2 = u2 + ql2, qu2 = Math.floor(m_2 * POLY_INV13);
      const ql3 = Math.floor(l3 * POLY_INV13), m_3 = u3 + ql3, qu3 = Math.floor(m_3 * POLY_INV13);
      const ql4 = Math.floor(l4 * POLY_INV13), m_4 = u4 + ql4, qu4 = Math.floor(m_4 * POLY_INV13);

      const x0 = (l0 - ql0 * 8192) + ((m_0 - qu0 * 8192) << 13) + qu4 * 5;
      const x1 = (l1 - ql1 * 8192) + ((m_1 - qu1 * 8192) << 13) + qu0;
      const x2 = (l2 - ql2 * 8192) + ((m_2 - qu2 * 8192) << 13) + qu1;
      const x3 = (l3 - ql3 * 8192) + ((m_3 - qu3 * 8192) << 13) + qu2;
      const x4 = (l4 - ql4 * 8192) + ((m_4 - qu4 * 8192) << 13) + qu3;

      const c0 = Math.floor(x0 * POLY_INV26), c1 = Math.floor(x1 * POLY_INV26), c2 = Math.floor(x2 * POLY_INV26), c3 = Math.floor(x3 * POLY_INV26), c4 = Math.floor(x4 * POLY_INV26);
      h0 = (x0 - c0 * 67108864) + c4 * 5;
      h1 = (x1 - c1 * 67108864) + c0;
      h2 = (x2 - c2 * 67108864) + c1;
      h3 = (x3 - c3 * 67108864) + c2;
      h4 = (x4 - c4 * 67108864) + c3;
    }
  }

  const mulSingleBlock = (w0: number, w1: number, w2: number, w3: number) => {
    const t0 = h0 + (w0 & 0x3ffffff);
    const t1 = h1 + (((w0 >>> 26) | (w1 << 6)) & 0x3ffffff);
    const t2 = h2 + (((w1 >>> 20) | (w2 << 12)) & 0x3ffffff);
    const t3 = h3 + (((w2 >>> 14) | (w3 << 18)) & 0x3ffffff);
    const t4 = h4 + ((w3 >>> 8) | 0x01000000);

    const l0 = t0 * a0l + t1 * as4l + t2 * as3l + t3 * as2l + t4 * as1l;
    const u0 = t0 * a0h + t1 * as4h + t2 * as3h + t3 * as2h + t4 * as1h;
    const l1 = t0 * a1l + t1 * a0l + t2 * as4l + t3 * as3l + t4 * as2l;
    const u1 = t0 * a1h + t1 * a0h + t2 * as4h + t3 * as3h + t4 * as2h;
    const l2 = t0 * a2l + t1 * a1l + t2 * a0l + t3 * as4l + t4 * as3l;
    const u2 = t0 * a2h + t1 * a1h + t2 * a0h + t3 * as4h + t4 * as3h;
    const l3 = t0 * a3l + t1 * a2l + t2 * a1l + t3 * a0l + t4 * as4l;
    const u3 = t0 * a3h + t1 * a2h + t2 * a1h + t3 * a0h + t4 * as4h;
    const l4 = t0 * a4l + t1 * a3l + t2 * a2l + t3 * a1l + t4 * a0l;
    const u4 = t0 * a4h + t1 * a3h + t2 * a2h + t3 * a1h + t4 * a0h;

    const ql0 = Math.floor(l0 * POLY_INV13), m_0 = u0 + ql0, qu0 = Math.floor(m_0 * POLY_INV13);
    const ql1 = Math.floor(l1 * POLY_INV13), m_1 = u1 + ql1, qu1 = Math.floor(m_1 * POLY_INV13);
    const ql2 = Math.floor(l2 * POLY_INV13), m_2 = u2 + ql2, qu2 = Math.floor(m_2 * POLY_INV13);
    const ql3 = Math.floor(l3 * POLY_INV13), m_3 = u3 + ql3, qu3 = Math.floor(m_3 * POLY_INV13);
    const ql4 = Math.floor(l4 * POLY_INV13), m_4 = u4 + ql4, qu4 = Math.floor(m_4 * POLY_INV13);

    const x0 = (l0 - ql0 * 8192) + ((m_0 - qu0 * 8192) << 13) + qu4 * 5;
    const x1 = (l1 - ql1 * 8192) + ((m_1 - qu1 * 8192) << 13) + qu0;
    const x2 = (l2 - ql2 * 8192) + ((m_2 - qu2 * 8192) << 13) + qu1;
    const x3 = (l3 - ql3 * 8192) + ((m_3 - qu3 * 8192) << 13) + qu2;
    const x4 = (l4 - ql4 * 8192) + ((m_4 - qu4 * 8192) << 13) + qu3;

    const c0 = Math.floor(x0 * POLY_INV26), c1 = Math.floor(x1 * POLY_INV26), c2 = Math.floor(x2 * POLY_INV26), c3 = Math.floor(x3 * POLY_INV26), c4 = Math.floor(x4 * POLY_INV26);
    h0 = (x0 - c0 * 67108864) + c4 * 5;
    h1 = (x1 - c1 * 67108864) + c0;
    h2 = (x2 - c2 * 67108864) + c1;
    h3 = (x3 - c3 * 67108864) + c2;
    h4 = (x4 - c4 * 67108864) + c3;
  };

  const full16End = ctLen & ~15;
  for (; offset < full16End; offset += 16) {
    mulSingleBlock(
      u32le(ciphertext, offset),
      u32le(ciphertext, offset + 4),
      u32le(ciphertext, offset + 8),
      u32le(ciphertext, offset + 12),
    );
  }

  if (offset < ctLen) {
    const rem = ctLen - offset;
    let w0 = 0, w1 = 0, w2 = 0, w3 = 0;
    const end0 = rem < 4 ? rem : 4;
    for (let i = 0; i < end0; i++) w0 |= ciphertext[offset + i]! << (i * 8);
    if (rem > 4) {
      const end1 = rem < 8 ? rem : 8;
      for (let i = 4; i < end1; i++) w1 |= ciphertext[offset + i]! << ((i - 4) * 8);
    }
    if (rem > 8) {
      const end2 = rem < 12 ? rem : 12;
      for (let i = 8; i < end2; i++) w2 |= ciphertext[offset + i]! << ((i - 8) * 8);
    }
    if (rem > 12) {
      for (let i = 12; i < rem; i++) w3 |= ciphertext[offset + i]! << ((i - 12) * 8);
    }
    mulSingleBlock(w0 >>> 0, w1 >>> 0, w2 >>> 0, w3 >>> 0);
  }

  // AEAD footer: le64(aadLen = 0) || le64(ctLen) as one 16-byte block.
  mulSingleBlock(0, 0, ctLen >>> 0, Math.floor(ctLen / 0x1_0000_0000) >>> 0);

  // Final full carry & freeze mod (2^130 - 5).
  let c = Math.floor(h0 * POLY_INV26); h0 -= c * 67108864; h1 += c;
  c = Math.floor(h1 * POLY_INV26); h1 -= c * 67108864; h2 += c;
  c = Math.floor(h2 * POLY_INV26); h2 -= c * 67108864; h3 += c;
  c = Math.floor(h3 * POLY_INV26); h3 -= c * 67108864; h4 += c;
  c = Math.floor(h4 * POLY_INV26); h4 -= c * 67108864; h0 += c * 5;
  c = h0 >>> 26; h0 &= 0x3ffffff; h1 += c;
  c = h1 >>> 26; h1 &= 0x3ffffff; h2 += c;
  c = h2 >>> 26; h2 &= 0x3ffffff; h3 += c;
  c = h3 >>> 26; h3 &= 0x3ffffff; h4 += c;
  c = h4 >>> 26; h4 &= 0x3ffffff; h0 += c * 5;
  c = h0 >>> 26; h0 &= 0x3ffffff; h1 += c;

  let g0 = h0 + 5; c = g0 >>> 26; g0 &= 0x3ffffff;
  let g1 = h1 + c; c = g1 >>> 26; g1 &= 0x3ffffff;
  let g2 = h2 + c; c = g2 >>> 26; g2 &= 0x3ffffff;
  let g3 = h3 + c; c = g3 >>> 26; g3 &= 0x3ffffff;
  const g4 = h4 + c - 0x4000000;
  const mask = (g4 >>> 31) - 1;

  h0 = (h0 & ~mask) | (g0 & mask);
  h1 = (h1 & ~mask) | (g1 & mask);
  h2 = (h2 & ~mask) | (g2 & mask);
  h3 = (h3 & ~mask) | (g3 & mask);
  h4 = (h4 & ~mask) | ((g4 & 0x3ffffff) & mask);

  // Convert lowest 128 bits into 4 little-endian 32-bit words and add s = otk[16..32].
  const f0 = (h0 | (h1 << 26)) >>> 0;
  const f1 = ((h1 >>> 6) | (h2 << 20)) >>> 0;
  const f2 = ((h2 >>> 12) | (h3 << 14)) >>> 0;
  const f3 = ((h3 >>> 18) | (h4 << 8)) >>> 0;

  let carry = 0;
  const sum0 = f0 + u32le(otk, 16) + carry; carry = sum0 >= 0x1_0000_0000 ? 1 : 0;
  const sum1 = f1 + u32le(otk, 20) + carry; carry = sum1 >= 0x1_0000_0000 ? 1 : 0;
  const sum2 = f2 + u32le(otk, 24) + carry; carry = sum2 >= 0x1_0000_0000 ? 1 : 0;
  const sum3 = f3 + u32le(otk, 28) + carry;

  writeU32le(tagOut, tagOffset, sum0 >>> 0);
  writeU32le(tagOut, tagOffset + 4, sum1 >>> 0);
  writeU32le(tagOut, tagOffset + 8, sum2 >>> 0);
  writeU32le(tagOut, tagOffset + 12, sum3 >>> 0);
}

const POLY_TAG_SCRATCH = new Uint8Array(16);
const POLY_OTK_SCRATCH = new Uint8Array(64);

/**
 * Pure TypeScript RFC 8439 ChaCha20-Poly1305 (empty AAD) for runtimes that omit native ChaCha20
 * (such as WKWebView on macOS).
 */
export const jsChaCha20Poly1305: DirectAead = {
  seal(key, nonce, plain) {
    if (key.length !== 32 || nonce.length !== 12) {
      throw new Error("ChaCha20-Poly1305 requires a 32-byte key and 12-byte nonce");
    }
    const wasm = getWasmChaChaKernel();
    if (wasm && plain.length <= wasm.maxFrameBytes) {
      return wasm.seal(key, nonce, plain);
    }
    const k0 = u32le(key, 0) | 0, k1 = u32le(key, 4) | 0, k2 = u32le(key, 8) | 0, k3 = u32le(key, 12) | 0;
    const k4 = u32le(key, 16) | 0, k5 = u32le(key, 20) | 0, k6 = u32le(key, 24) | 0, k7 = u32le(key, 28) | 0;
    const n0 = u32le(nonce, 0) | 0, n1 = u32le(nonce, 4) | 0, n2 = u32le(nonce, 8) | 0;

    chacha20BlockWords(k0, k1, k2, k3, k4, k5, k6, k7, 0, n0, n1, n2, POLY_OTK_SCRATCH);
    const out = new Uint8Array(plain.length + 16);
    chacha20XorWords(k0, k1, k2, k3, k4, k5, k6, k7, n0, n1, n2, plain, out);
    poly1305AeadTag(POLY_OTK_SCRATCH, out, plain.length, out, plain.length);
    return out;
  },
  open(key, nonce, sealed) {
    if (key.length !== 32 || nonce.length !== 12 || sealed.length < 16) return null;
    const wasm = getWasmChaChaKernel();
    if (wasm && sealed.length - 16 <= wasm.maxFrameBytes) {
      return wasm.open(key, nonce, sealed);
    }
    const k0 = u32le(key, 0) | 0, k1 = u32le(key, 4) | 0, k2 = u32le(key, 8) | 0, k3 = u32le(key, 12) | 0;
    const k4 = u32le(key, 16) | 0, k5 = u32le(key, 20) | 0, k6 = u32le(key, 24) | 0, k7 = u32le(key, 28) | 0;
    const n0 = u32le(nonce, 0) | 0, n1 = u32le(nonce, 4) | 0, n2 = u32le(nonce, 8) | 0;

    const ctLen = sealed.length - 16;
    chacha20BlockWords(k0, k1, k2, k3, k4, k5, k6, k7, 0, n0, n1, n2, POLY_OTK_SCRATCH);
    poly1305AeadTag(POLY_OTK_SCRATCH, sealed, ctLen, POLY_TAG_SCRATCH, 0);
    let diff = 0;
    for (let i = 0; i < 16; i++) diff |= POLY_TAG_SCRATCH[i]! ^ sealed[ctLen + i]!;
    if (diff !== 0) return null;
    const plain = new Uint8Array(ctLen);
    chacha20XorWords(k0, k1, k2, k3, k4, k5, k6, k7, n0, n1, n2, sealed.subarray(0, ctLen), plain);
    return plain;
  },
};

/**
 * One end of a direct link. Frames are JSON text, sealed as binary WebSocket messages. Nonces are not
 * sent: each side counts the frames it sends and receives (a WebSocket keeps them in order), so a frame
 * replayed, dropped or reordered on the way fails to open and the link is closed.
 */
export const PORTAL_BIN_MAGIC = 0x504b4631; // "PKF1"

export type PortalBinaryFrameMeta = Omit<PortalFramePayload, "data" | "rawBytes">;

/** Encodes a raw image frame packet as `[4B "PKF1"][4B u32BE jsonLen][UTF-8 JSON {id, meta}][imageBytes]`. */
export function encodeBinaryPortalStreamFrame(
  streamId: string,
  meta: PortalBinaryFrameMeta,
  imageBytes: Uint8Array,
): Uint8Array {
  const headerBytes = utf8Encode(JSON.stringify({ id: streamId, meta }));
  const packet = new Uint8Array(8 + headerBytes.byteLength + imageBytes.byteLength);
  packet[0] = 0x50;
  packet[1] = 0x4b;
  packet[2] = 0x46;
  packet[3] = 0x31;
  const jsonLen = headerBytes.byteLength >>> 0;
  packet[4] = (jsonLen >>> 24) & 0xff;
  packet[5] = (jsonLen >>> 16) & 0xff;
  packet[6] = (jsonLen >>> 8) & 0xff;
  packet[7] = jsonLen & 0xff;
  packet.set(headerBytes, 8);
  packet.set(imageBytes, 8 + jsonLen);
  return packet;
}

/** Decodes a `"PKF1"` binary portal frame packet produced by `encodeBinaryPortalStreamFrame`. */
export function decodeBinaryPortalStreamFrame(
  packet: Uint8Array,
): { id: string; meta: PortalBinaryFrameMeta; bytes: Uint8Array } | null {
  if (
    packet.byteLength < 8 ||
    packet[0] !== 0x50 ||
    packet[1] !== 0x4b ||
    packet[2] !== 0x46 ||
    packet[3] !== 0x31
  ) {
    return null;
  }
  const jsonLen =
    ((packet[4]! << 24) | (packet[5]! << 16) | (packet[6]! << 8) | packet[7]!) >>> 0;
  if (8 + jsonLen > packet.byteLength || jsonLen === 0 || jsonLen > 512 * 1024) {
    return null;
  }
  try {
    const parsed = JSON.parse(utf8Decode(packet.subarray(8, 8 + jsonLen))) as {
      id?: string;
      meta?: PortalBinaryFrameMeta;
    };
    if (!parsed || typeof parsed.id !== "string" || !parsed.meta || typeof parsed.meta.portalId !== "string") {
      return null;
    }
    return {
      id: parsed.id,
      meta: parsed.meta,
      bytes: packet.subarray(8 + jsonLen),
    };
  } catch {
    return null;
  }
}

export class DirectCipher {
  private sent = 0;
  private received = 0;
  private aead: DirectAead;
  private key: Uint8Array;
  private me: number;
  constructor(aead: DirectAead, key: Uint8Array, me: number) {
    this.aead = aead;
    this.key = key;
    this.me = me;
  }

  /** Seals raw binary bytes with the shared monotonically counted nonce. */
  sealBytes(plain: Uint8Array): Uint8Array {
    return this.aead.seal(this.key, directNonce(this.me, this.sent++), plain);
  }

  seal(text: string): Uint8Array {
    return this.sealBytes(utf8Encode(text));
  }

  /** Decrypts raw binary bytes or returns null if the frame is out of order or unauthenticated. */
  openBytes(data: Uint8Array): Uint8Array | null {
    const other = this.me === DIRECT_FROM_PHONE ? DIRECT_FROM_HOST : DIRECT_FROM_PHONE;
    const plain = this.aead.open(this.key, directNonce(other, this.received), data);
    if (!plain) return null;
    this.received++;
    return plain;
  }

  /** The frame's text, or null when it is not the next frame from the other end. */
  open(data: Uint8Array): string | null {
    const plain = this.openBytes(data);
    return plain ? utf8Decode(plain) : null;
  }
}

type TextCodecs = {
  TextEncoder?: new () => { encode(s: string): Uint8Array };
  TextDecoder?: new (label?: string, options?: { fatal?: boolean }) => {
    decode(b: Uint8Array, options?: { stream?: boolean }): string;
  };
};
const codecs = globalThis as unknown as TextCodecs;

/**
 * Safari / WKWebView permanently trips a `RangeError: Bad value` once a single `TextDecoder`
 * instance accumulates 2 GiB of decoded input. Rotate proactively every 256 MiB (1/8th ceiling).
 */
export const TEXT_DECODER_ROTATE_BYTES = 256 * 1024 * 1024;

let cachedTextEncoderCtor: TextCodecs["TextEncoder"];
let cachedTextEncoder: { encode(s: string): Uint8Array } | undefined;
let cachedTextDecoderCtor: TextCodecs["TextDecoder"];
let cachedTextDecoder: { decode(b: Uint8Array, options?: { stream?: boolean }): string } | undefined;
let cachedTextDecoderBytes = 0;

/** UTF-8 bytes of a string (reuses a cached platform `TextEncoder` when available). */
export function utf8Encode(s: string): Uint8Array {
  const Ctor = codecs.TextEncoder;
  if (Ctor) {
    if (Ctor !== cachedTextEncoderCtor || !cachedTextEncoder) {
      cachedTextEncoderCtor = Ctor;
      cachedTextEncoder = new Ctor();
    }
    return cachedTextEncoder.encode(s);
  }
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d < 0xe000) {
        c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
        i++;
      }
    }
    if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd; // A lone surrogate is not a Unicode scalar.
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return Uint8Array.from(out);
}

interface Utf8BoundaryState {
  expectedContBytes: number;
  contLower: number;
  contUpper: number;
}

const UTF8_CONT_MIN = 0x80;
const UTF8_CONT_MAX = 0xbf;

// At most three bytes of an incomplete four-byte scalar can be buffered.
// An earlier lead is either complete or invalid. For shorter chunks preserve
// restrictions from the previous lead (notably E0, ED, F0 and F4).
const UTF8_MAX_PENDING = 3;

function advanceUtf8BoundaryState(state: Utf8BoundaryState, chunk: Uint8Array): void {
  const start = Math.max(0, chunk.length - UTF8_MAX_PENDING);
  if (start > 0) state.expectedContBytes = 0;
  for (let i = start; i < chunk.length; i++) {
    const b = chunk[i]!;
    const continuation = state.expectedContBytes && b >= state.contLower && b <= state.contUpper;
    state.contLower = UTF8_CONT_MIN;
    state.contUpper = UTF8_CONT_MAX;
    // A malformed continuation has to be reconsidered as a possible new lead.
    if (continuation) {
      state.expectedContBytes--;
    } else if (b >= 0xc2 && b <= 0xdf) {
      state.expectedContBytes = 1;
    } else if (b >= 0xe0 && b <= 0xef) {
      state.expectedContBytes = 2;
      if (b === 0xe0) state.contLower = 0xa0;
      if (b === 0xed) state.contUpper = 0x9f;
    } else if (b >= 0xf0 && b <= 0xf4) {
      state.expectedContBytes = 3;
      if (b === 0xf0) state.contLower = 0x90;
      if (b === 0xf4) state.contUpper = 0x8f;
    } else {
      state.expectedContBytes = 0;
    }
  }
}

/** True if no bytes are pending in the streaming decoder after this chunk. */
export function endsOnCompleteUtf8Boundary(b: Uint8Array, priorPendingCont = 0): boolean {
  const state = {
    expectedContBytes: Number.isInteger(priorPendingCont) ? Math.max(0, Math.min(priorPendingCont, UTF8_MAX_PENDING)) : 0,
    contLower: UTF8_CONT_MIN,
    contUpper: UTF8_CONT_MAX,
  };
  advanceUtf8BoundaryState(state, b);
  return state.expectedContBytes === 0;
}

/**
 * Streaming UTF-8 decoder that rotates its underlying `TextDecoder` on clean UTF-8 boundaries
 * once cumulative bytes reach `rotateBytes`, and auto-recovers from WebKit `RangeError` cliffs.
 */
export function createRotatingUtf8StreamDecoder(rotateBytes = TEXT_DECODER_ROTATE_BYTES): {
  decode(chunk: Uint8Array): string;
  reset(): void;
} {
  let decoder: { decode(b: Uint8Array, options?: { stream?: boolean }): string } | null = null;
  let bytesDecoded = 0;
  const utf8State: Utf8BoundaryState = {
    expectedContBytes: 0,
    contLower: UTF8_CONT_MIN,
    contUpper: UTF8_CONT_MAX,
  };
  const resetUtf8State = () => {
    utf8State.expectedContBytes = 0;
    utf8State.contLower = UTF8_CONT_MIN;
    utf8State.contUpper = UTF8_CONT_MAX;
  };
  const makeDecoder = () => {
    const Ctor = codecs.TextDecoder;
    if (!Ctor) return null;
    try {
      return new Ctor("utf-8", { fatal: false });
    } catch {
      return new Ctor();
    }
  };
  return {
    reset() {
      decoder = null;
      bytesDecoded = 0;
      resetUtf8State();
    },
    decode(chunk: Uint8Array): string {
      if (chunk.byteLength === 0) return "";
      if (!decoder) {
        decoder = makeDecoder();
        bytesDecoded = 0;
        resetUtf8State();
      }
      if (!decoder) {
        return utf8Decode(chunk);
      }
      if (utf8State.expectedContBytes === 0 && bytesDecoded + chunk.byteLength > rotateBytes) {
        decoder = makeDecoder();
        bytesDecoded = 0;
        if (!decoder) return utf8Decode(chunk);
      }
      try {
        const out = decoder.decode(chunk, { stream: true });
        bytesDecoded += chunk.byteLength;
        advanceUtf8BoundaryState(utf8State, chunk);
        if (utf8State.expectedContBytes === 0 && bytesDecoded >= rotateBytes) {
          decoder = makeDecoder();
          bytesDecoded = 0;
        }
        return out;
      } catch {
        decoder = makeDecoder();
        bytesDecoded = 0;
        resetUtf8State();
        if (decoder) {
          try {
            const out = decoder.decode(chunk, { stream: true });
            bytesDecoded = chunk.byteLength;
            advanceUtf8BoundaryState(utf8State, chunk);
            if (utf8State.expectedContBytes === 0 && bytesDecoded >= rotateBytes) {
              decoder = makeDecoder();
              bytesDecoded = 0;
            }
            return out;
          } catch {
            decoder = null;
            resetUtf8State();
          }
        }
        return utf8Decode(chunk);
      }
    },
  };
}

/** The string in UTF-8 bytes (reuses a rotating platform `TextDecoder`, with self-healing WHATWG-safe fallback). */
export function utf8Decode(b: Uint8Array): string {
  const Ctor = codecs.TextDecoder;
  if (Ctor) {
    if (
      Ctor !== cachedTextDecoderCtor ||
      !cachedTextDecoder ||
      cachedTextDecoderBytes + b.byteLength > TEXT_DECODER_ROTATE_BYTES
    ) {
      cachedTextDecoderCtor = Ctor;
      cachedTextDecoder = new Ctor();
      cachedTextDecoderBytes = 0;
    }
    try {
      const out = cachedTextDecoder.decode(b);
      cachedTextDecoderBytes += b.byteLength;
      return out;
    } catch {
      // Discard wedged decoder (e.g. WebKit 2 GiB cumulative RangeError cliff) and retry once on a fresh instance.
      cachedTextDecoder = undefined;
      cachedTextDecoderBytes = 0;
      try {
        const fresh = new Ctor();
        const out = fresh.decode(b);
        cachedTextDecoderCtor = Ctor;
        cachedTextDecoder = fresh;
        cachedTextDecoderBytes = b.byteLength;
        return out;
      } catch {
        // Fall through to pure-JS WHATWG-safe UTF-8 decoder below.
      }
    }
  }
  let s = "";
  const chunk: number[] = [];
  const flush = () => {
    if (chunk.length === 0) return;
    s += String.fromCharCode(...chunk);
    chunk.length = 0;
  };
  const len = b.length;
  const start = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0;
  for (let i = start; i < len; ) {
    const x = b[i]!;
    if (x < 0x80) {
      chunk.push(x);
      i += 1;
    } else if (x < 0xc2) {
      chunk.push(0xfffd);
      i += 1;
    } else if (x < 0xe0) {
      if (i + 1 < len && (b[i + 1]! & 0xc0) === 0x80) {
        chunk.push(((x & 0x1f) << 6) | (b[i + 1]! & 0x3f));
        i += 2;
      } else {
        chunk.push(0xfffd);
        i += 1;
      }
    } else if (x < 0xf0) {
      const b1Min = x === 0xe0 ? 0xa0 : 0x80;
      const b1Max = x === 0xed ? 0x9f : 0xbf;
      if (i + 1 < len) {
        const b1 = b[i + 1]!;
        if (b1 >= b1Min && b1 <= b1Max) {
          if (i + 2 < len && (b[i + 2]! & 0xc0) === 0x80) {
            chunk.push(((x & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b[i + 2]! & 0x3f));
            i += 3;
          } else {
            chunk.push(0xfffd);
            i += 2;
          }
        } else {
          chunk.push(0xfffd);
          i += 1;
        }
      } else {
        chunk.push(0xfffd);
        i += 1;
      }
    } else if (x <= 0xf4) {
      const b1Min = x === 0xf0 ? 0x90 : 0x80;
      const b1Max = x === 0xf4 ? 0x8f : 0xbf;
      if (i + 1 < len) {
        const b1 = b[i + 1]!;
        if (b1 >= b1Min && b1 <= b1Max) {
          if (i + 2 < len && (b[i + 2]! & 0xc0) === 0x80) {
            if (i + 3 < len && (b[i + 3]! & 0xc0) === 0x80) {
              const cp =
                (((x & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b[i + 2]! & 0x3f) << 6) | (b[i + 3]! & 0x3f)) -
                0x10000;
              chunk.push(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
              i += 4;
            } else {
              chunk.push(0xfffd);
              i += 3;
            }
          } else {
            chunk.push(0xfffd);
            i += 2;
          }
        } else {
          chunk.push(0xfffd);
          i += 1;
        }
      } else {
        chunk.push(0xfffd);
        i += 1;
      }
    } else {
      chunk.push(0xfffd);
      i += 1;
    }
    if (chunk.length > 8000) flush();
  }
  flush();
  return s;
}

// ---------------------------------------------------------------------------
// Conversation Event Ordering & Model-Switch Parsing
// ---------------------------------------------------------------------------

const CONV_KIND_RANK: Record<string, number> = Object.assign(Object.create(null) as Record<string, number>, {
  turn_start: 0,
  user_message: 1,
  system: 2,
  reasoning: 3,
  assistant_message: 4,
  tool_call: 5,
  tool_result: 6,
  usage: 7,
  turn_end: 8,
});

function isDecimalOrScientificSuffix(pos: string, i: number, len: number): boolean {
  if (i >= len) return false;
  const c = pos.charCodeAt(i);
  if (c === 46 /* '.' */) {
    return i + 1 < len && pos.charCodeAt(i + 1) >= 48 && pos.charCodeAt(i + 1) <= 57;
  }
  if (c === 101 /* 'e' */ || c === 69 /* 'E' */) {
    let j = i + 1;
    if (j < len && (pos.charCodeAt(j) === 43 /* '+' */ || pos.charCodeAt(j) === 45 /* '-' */)) {
      j += 1;
    }
    return j < len && pos.charCodeAt(j) >= 48 && pos.charCodeAt(j) <= 57;
  }
  return false;
}

function parseConvPosSlow(pos?: string | number | bigint): number | bigint | null {
  if (typeof pos === "string") {
    const len = pos.length;
    if (len === 0) return null;
    let i = 0;
    while (i < len) {
      const c = pos.charCodeAt(i);
      if (c === 32 || (c >= 9 && c <= 13)) {
        i += 1;
        continue;
      }
      if (c > 127 && /\s/.test(pos[i]!)) {
        i += 1;
        continue;
      }
      break;
    }
    if (i >= len) return null;
    const first = pos.charCodeAt(i);
    if (first < 48 || first > 57) return null;
    const digitStart = i;
    i += 1;
    while (i < len) {
      const code = pos.charCodeAt(i);
      if (code < 48 || code > 57) break;
      i += 1;
    }
    if (isDecimalOrScientificSuffix(pos, i, len)) return null;
    let sigStart = digitStart;
    while (sigStart < i - 1 && pos.charCodeAt(sigStart) === 48) sigStart += 1;
    if (i - sigStart <= 15) {
      let n = 0;
      for (let k = sigStart; k < i; k += 1) n = n * 10 + (pos.charCodeAt(k) - 48);
      return n;
    }
    return BigInt(pos.slice(sigStart, i));
  }
  if (typeof pos === "number") {
    return Number.isSafeInteger(pos) && pos >= 0 ? (pos === 0 ? 0 : pos) : null;
  }
  if (typeof pos === "bigint") {
    return pos >= 0n ? pos : null;
  }
  return null;
}

function parseConvPosFastInt(pos: unknown): number {
  if (typeof pos !== "string") return -1;
  const len = pos.length;
  if (len === 0 || len > 15) return -1;
  const c0 = pos.charCodeAt(0);
  if (c0 >= 49 && c0 <= 57) {
    let n = c0 - 48;
    for (let i = 1; i < len; i += 1) {
      const code = pos.charCodeAt(i);
      const d = code - 48;
      if (d < 0 || d > 9) {
        if (code === 46 /* '.' */ || code === 101 /* 'e' */ || code === 69 /* 'E' */) return -1;
        break;
      }
      n = n * 10 + d;
    }
    return n;
  }
  return c0 === 48 && len === 1 ? 0 : -1;
}

/**
 * Parses a Uniflo event `pos` (numeric byte offset / monotonic sequence, including compound
 * strings like `"28639019"`, `"120:c0"`, `"120#1"`, or safe non-negative integers) into a
 * finite non-negative JS safe integer, or `null` when unavailable/unparseable.
 */
export function parseConvPos(pos: unknown): number | null {
  const fast = parseConvPosFastInt(pos);
  if (fast >= 0) return fast;
  if (typeof pos !== "string" && typeof pos !== "number" && typeof pos !== "bigint") return null;
  const slow = parseConvPosSlow(pos);
  if (slow === null) return null;
  if (typeof slow === "number") return Number.isSafeInteger(slow) && slow >= 0 ? slow : null;
  if (slow < 0n || slow > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(slow);
}

/**
 * Finds the stem end index (`>= 0`) of a `#<digits>` or `:c<digits>`/`:C<digits>` event ID suffix,
 * or `-1` if `id` does not carry a valid numeric sub-index (zero allocations).
 */
function findConvIdStemEnd(id: string): number {
  if (typeof id !== "string") return -1;
  const len = id.length;
  if (len < 2) return -1;
  let digitStart = len;
  while (digitStart > 0) {
    const code = id.charCodeAt(digitStart - 1);
    if (code < 48 || code > 57) break;
    digitStart -= 1;
  }
  if (digitStart === len || digitStart === 0) return -1;
  const prev = id.charCodeAt(digitStart - 1);
  let stemEnd = -1;
  if (prev === 35 /* '#' */) {
    stemEnd = digitStart - 1;
  } else if (
    (prev === 99 /* 'c' */ || prev === 67 /* 'C' */) &&
    digitStart >= 2 &&
    id.charCodeAt(digitStart - 2) === 58 /* ':' */
  ) {
    stemEnd = digitStart - 2;
  } else {
    return -1;
  }
  // Ensure numeric sub-index is a safe integer (matching legacy parseConvEventStemAndSub)
  let sigStart = digitStart;
  while (sigStart < len - 1 && id.charCodeAt(sigStart) === 48) sigStart += 1;
  const sigLen = len - sigStart;
  if (sigLen > 15 && !Number.isSafeInteger(Number(id.slice(sigStart)))) return -1;
  return stemEnd;
}

function parseConvIdSub(id: string, stemEnd: number): number {
  const len = id.length;
  const digitStart = id.charCodeAt(stemEnd) === 35 ? stemEnd + 1 : stemEnd + 2;
  let sigStart = digitStart;
  while (sigStart < len - 1 && id.charCodeAt(sigStart) === 48) sigStart += 1;
  if (len - sigStart <= 15) {
    let sub = 0;
    for (let k = sigStart; k < len; k += 1) {
      sub = sub * 10 + (id.charCodeAt(k) - 48);
    }
    return sub;
  }
  return Number(id.slice(sigStart));
}

function compareStringPrefix(a: string, aLen: number, b: string, bLen: number): number {
  const minLen = aLen < bLen ? aLen : bLen;
  for (let i = 0; i < minLen; i += 1) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(i);
    if (ca !== cb) return ca < cb ? -1 : 1;
  }
  return aLen < bLen ? -1 : aLen > bLen ? 1 : 0;
}

function convToolSamePosSubRank(kind: ConvEvent["kind"]): number {
  return kind === "tool_call" ? 0 : kind === "tool_result" ? 1 : 2;
}

function compareConvSamePos(a: ConvEvent, b: ConvEvent): number {
  const aIsTool = a.kind === "tool_call" || a.kind === "tool_result";
  const bIsTool = b.kind === "tool_call" || b.kind === "tool_result";
  const aRank = aIsTool ? (CONV_KIND_RANK.tool_call ?? 2) : (CONV_KIND_RANK[a.kind] ?? 99);
  const bRank = bIsTool ? (CONV_KIND_RANK.tool_call ?? 2) : (CONV_KIND_RANK[b.kind] ?? 99);
  if (aRank !== bRank) return aRank - bRank;
  if (aIsTool && bIsTool) {
    const aTs = Number.isFinite(a.ts) ? a.ts : 0;
    const bTs = Number.isFinite(b.ts) ? b.ts : 0;
    if (aTs !== bTs) return aTs - bTs;
    const subRankCmp = convToolSamePosSubRank(a.kind) - convToolSamePosSubRank(b.kind);
    if (subRankCmp !== 0) return subRankCmp;
  }

  const aId = typeof a.id === "string" ? a.id : "";
  const bId = typeof b.id === "string" ? b.id : "";
  if (aId === bId) return 0;

  const aStemEnd = findConvIdStemEnd(aId);
  const bStemEnd = findConvIdStemEnd(bId);
  const aStemLen = aStemEnd >= 0 ? aStemEnd : aId.length;
  const bStemLen = bStemEnd >= 0 ? bStemEnd : bId.length;
  const stemCmp = compareStringPrefix(aId, aStemLen, bId, bStemLen);
  if (stemCmp !== 0) return stemCmp;

  const aHasSub = aStemEnd >= 0 ? 1 : 0;
  const bHasSub = bStemEnd >= 0 ? 1 : 0;
  if (aHasSub !== bHasSub) return aHasSub - bHasSub;

  if (aStemEnd >= 0 && bStemEnd >= 0) {
    const aSub = parseConvIdSub(aId, aStemEnd);
    const bSub = parseConvIdSub(bId, bStemEnd);
    if (aSub !== bSub) return aSub - bSub;
  }

  return aId < bId ? -1 : aId > bId ? 1 : 0;
}

function compareConvEventsSlow(
  a: ConvEvent,
  b: ConvEvent,
  ap: number | bigint | null,
  bp: number | bigint | null,
): number {
  if (ap === null || bp === null) {
    if (ap !== null) return -1;
    if (bp !== null) return 1;
    const aTs = Number.isFinite(a.ts) ? a.ts : 0;
    const bTs = Number.isFinite(b.ts) ? b.ts : 0;
    if (aTs !== bTs) return aTs - bTs;
    const aId = typeof a.id === "string" ? a.id : "";
    const bId = typeof b.id === "string" ? b.id : "";
    return aId < bId ? -1 : aId > bId ? 1 : 0;
  }
  if (typeof ap === "number" && typeof bp === "number") {
    if (ap !== bp) return ap - bp;
    return compareConvSamePos(a, b);
  }
  const ab = typeof ap === "bigint" ? ap : Number.isSafeInteger(ap) ? BigInt(ap) : null;
  const bb = typeof bp === "bigint" ? bp : Number.isSafeInteger(bp) ? BigInt(bp) : null;
  if (ab === null || bb === null) {
    return compareConvEventsSlow(a, b, ab, bb);
  }
  if (ab !== bb) return ab < bb ? -1 : 1;
  return compareConvSamePos(a, b);
}

/**
 * Total, deterministic strict weak ordering over `ConvEvent` across live SSE frames and paged RPC fetches.
 * Bucket 0: events with numeric byte-offset `pos`, ordered by `pos`, logical phase rank (`kind`),
 * parsed ID stem & numeric sub-index (`#0 < #1 < #10`, `:c0 < :c2 < :c10`), and raw `id`.
 * Bucket 1: events without numeric `pos`, ordered by finite numeric `ts` and raw `id`.
 */
export function compareConvEvents(a: ConvEvent, b: ConvEvent): number {
  if (a === b) return 0;
  const rawA = a.pos;
  const rawB = b.pos;
  if (rawA === rawB) {
    if (parseConvPosFastInt(rawA) >= 0) {
      return compareConvSamePos(a, b);
    }
    const p = parseConvPosSlow(rawA);
    return p !== null ? compareConvSamePos(a, b) : compareConvEventsSlow(a, b, null, null);
  }
  const ap = parseConvPosFastInt(rawA);
  const bp = parseConvPosFastInt(rawB);
  if (ap >= 0 && bp >= 0) {
    return ap !== bp ? ap - bp : compareConvSamePos(a, b);
  }
  return compareConvEventsSlow(
    a,
    b,
    ap >= 0 ? ap : parseConvPosSlow(rawA),
    bp >= 0 ? bp : parseConvPosSlow(rawB),
  );
}

export interface ParsedModelSwitch {
  model?: string;
  thinking?: string;
  /** True when the event is a CLI acknowledgement / stdout line that should coalesce or drop if empty. */
  ackOnly?: boolean;
}

const COMMAND_NAME_RE = /<command-name>\s*\/?(model|models|switch|effort|thinking|reasoning|reasoning-effort)\s*<\/command-name>/i;
const ANY_COMMAND_NAME_RE = /<command-name>\s*(\/?[^\s<]+)\s*<\/command-name>/i;
const COMMAND_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/i;

const OPEN_LOCAL_STDOUT_TAG = "<local-command-stdout>";
const CLOSE_LOCAL_STDOUT_TAG = "</local-command-stdout>";
const OPEN_LOCAL_STDERR_TAG = "<local-command-stderr>";
const CLOSE_LOCAL_STDERR_TAG = "</local-command-stderr>";
const STICKY_WS_RE = /\s*/y;

function stripAnsiFast(raw: string): string {
  return raw.includes("\x1b") ? raw.replace(ANSI_ESCAPE_RE, "") : raw;
}

/**
 * Linear-time O(n) non-backtracking parser for strings composed solely of
 * `<local-command-stdout>` and/or `<local-command-stderr>` XML blocks (including mixed blocks).
 */
function scanLocalCommandOutputBlocks(
  rawText: string,
): { body: string; hasStdout: boolean; hasStderr: boolean } | null {
  if (typeof rawText !== "string") return null;
  const trimmed = rawText.trim();
  if (!trimmed || trimmed.charCodeAt(0) !== 60 /* '<' */) return null;
  const low = trimmed.toLowerCase();
  if (!low.startsWith(OPEN_LOCAL_STDOUT_TAG) && !low.startsWith(OPEN_LOCAL_STDERR_TAG)) return null;

  const bodies: string[] = [];
  let hasStdout = false;
  let hasStderr = false;
  let pos = 0;
  const len = trimmed.length;

  while (pos < len) {
    let bodyStart: number;
    let closeTag: string;
    if (low.startsWith(OPEN_LOCAL_STDOUT_TAG, pos)) {
      bodyStart = pos + OPEN_LOCAL_STDOUT_TAG.length;
      closeTag = CLOSE_LOCAL_STDOUT_TAG;
      hasStdout = true;
    } else if (low.startsWith(OPEN_LOCAL_STDERR_TAG, pos)) {
      bodyStart = pos + OPEN_LOCAL_STDERR_TAG.length;
      closeTag = CLOSE_LOCAL_STDERR_TAG;
      hasStderr = true;
    } else {
      return null;
    }

    const closeIdx = low.indexOf(closeTag, bodyStart);
    if (closeIdx < 0) return null;
    const clean = stripAnsiFast(trimmed.slice(bodyStart, closeIdx)).trim();
    if (clean) bodies.push(clean);

    pos = closeIdx + closeTag.length;
    if (pos < len) {
      STICKY_WS_RE.lastIndex = pos;
      STICKY_WS_RE.exec(trimmed);
      pos = STICKY_WS_RE.lastIndex;
    }
  }

  return hasStdout || hasStderr ? { body: bodies.join("\n"), hasStdout, hasStderr } : null;
}

/** Linear-time O(n) extractor for inline `<local-command-stdout>` or `<local-command-stderr>` blocks. */
function extractInlineLocalTagBodies(rawText: string, openTag: string, closeTag: string): string[] {
  const low = rawText.toLowerCase();
  const bodies: string[] = [];
  let pos = 0;
  while (pos < low.length) {
    const openIdx = low.indexOf(openTag, pos);
    if (openIdx < 0) break;
    const bodyStart = openIdx + openTag.length;
    const closeIdx = low.indexOf(closeTag, bodyStart);
    if (closeIdx < 0) break;
    const clean = stripAnsiFast(rawText.slice(bodyStart, closeIdx)).trim();
    if (clean) bodies.push(clean);
    pos = closeIdx + closeTag.length;
  }
  return bodies;
}

function hasInlineLocalStderr(rawText: string): boolean {
  const low = rawText.toLowerCase();
  const openIdx = low.indexOf(OPEN_LOCAL_STDERR_TAG);
  return openIdx >= 0 && low.indexOf(CLOSE_LOCAL_STDERR_TAG, openIdx + OPEN_LOCAL_STDERR_TAG.length) >= 0;
}

const KNOWN_EFFORT_WORD_RE =
  /^(?:off|none|minimal|min|low|medium|med|high|xhigh|max|ultra|persistent|auto|default|normal|fast|smart|rush)$/i;
const COMMAND_ERROR_RE =
  /(?:^|\b)(?:error:|unknown model|not available|is not supported|unsupported (?:model|effort|thinking)|invalid (?:model|effort|thinking)|failed to (?:set|switch)|does not exist|unrecognized command|unknown command|no such model|permission denied|disabled\.)/i;
const COMMAND_DISMISSED_RE =
  /^(?:cancelled|canceled|(?:status|help|model|config|usage|effort)\s+dialog\s+dismissed\.?|no change\.?)$/i;
const MODEL_ACK_ONLY_RE = /^(?:kept model as\b|model unchanged\b|already using\b)/i;

const OPTIMISTIC_MODEL_COMMANDS = new Set([
  "/model",
  "/models",
  "/switch",
  "/effort",
  "/thinking",
  "/reasoning",
  "/reasoning-effort",
]);
const OPTIMISTIC_COMPACT_COMMANDS = new Set(["/compact", "/compress", "/smol", "/shake", "/handoff"]);
const OPTIMISTIC_SESSION_RESET_COMMANDS = new Set(["/clear", "/new", "/reset", "/fresh", "/newtask"]);

/** Returns true when local command or TUI output reports a model/effort/command failure. */
export function isCommandErrorOutput(body: string): boolean {
  const clean = stripAnsiFast(body).trim();
  if (!clean) return false;
  return COMMAND_ERROR_RE.test(clean);
}

/** Returns true when a TUI modal/command output only acknowledges cancellation or dismissal. */
export function isDismissedCommandOutput(body: string): boolean {
  const clean = stripAnsiFast(body).trim();
  if (!clean) return false;
  return COMMAND_DISMISSED_RE.test(clean);
}

/** Extracts `<command-name>` and `<command-args>` from an injected command echo block. */
export function parseSlashCommandTag(rawText: string): { name: string; args: string; full: string } | null {
  if (typeof rawText !== "string" || !rawText.includes("<")) return null;
  const m = ANY_COMMAND_NAME_RE.exec(rawText);
  if (!m?.[1]) return null;
  const rawName = m[1].trim();
  const name = rawName.startsWith("/") ? rawName : `/${rawName}`;
  const args = COMMAND_ARGS_RE.exec(rawText)?.[1]?.replace(/\s+/g, " ").trim() ?? "";
  return { name, args, full: args ? `${name} ${args}` : name };
}

/**
 * Extracts clean text and error flag from `<local-command-stdout>` / `<local-command-stderr>` XML blocks
 * in linear O(n) time, including mixed stdout + stderr payloads (`isError: true` whenever stderr is present).
 */
export function parseLocalCommandOutputTag(rawText: string): { body: string; isError: boolean } | null {
  const scanned = scanLocalCommandOutputBlocks(rawText);
  if (!scanned) return null;
  return {
    body: scanned.body,
    isError: scanned.hasStderr || isCommandErrorOutput(scanned.body),
  };
}

export interface OptimisticCommandCandidate {
  kind: string;
  subtype?: string;
  summary?: string;
  text?: string;
  label?: string;
}

/** Whether an optimistic slash send matches an incoming timeline row (`user`, `system`, `command_result`, `model_switch`, `compact_notice`, or `session_reset`). */
export function matchesOptimisticCommand(
  sentText: string,
  candidate: OptimisticCommandCandidate,
): boolean {
  const command = optimisticCommand(sentText);
  return command !== null && matchesCommand(command, candidate, candidate.kind);
}

function normalizeCommand(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

function optimisticCommand(text: string) {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  // Tag arguments collapse whitespace before casing. Full summaries do
  // the reverse, which matters for context-sensitive Unicode case folding.
  const parts = trimmed.split(/\s+/);
  return {
    name: parts[0]!.toLowerCase(),
    args: parts.slice(1).join(" ").toLowerCase(),
    full: normalizeCommand(trimmed),
  };
}

function matchesCommand(
  { name, args, full }: NonNullable<ReturnType<typeof optimisticCommand>>,
  candidate: Partial<OptimisticCommandCandidate>,
  kind: string,
): boolean {
  const subtype = candidate.subtype;
  // A model switch acknowledges the entire command family. Its translated
  // label, summary and arguments were never required to match.
  if (kind === "model_switch" || subtype === "model_switch") return OPTIMISTIC_MODEL_COMMANDS.has(name);
  if (kind === "compact_notice" || subtype === "compact_notice" || subtype === "compact_boundary" ||
      subtype === "compact" || subtype === "checkpoint") return OPTIMISTIC_COMPACT_COMMANDS.has(name);
  if (kind === "session_reset" || subtype === "session_reset") return OPTIMISTIC_SESSION_RESET_COMMANDS.has(name);
  if (kind !== "system" && kind !== "command_result") return false;

  const tag = parseSlashCommandTag(candidate.text ?? "");
  if (tag && (normalizeCommand(tag.full) === full ||
      (tag.name.toLowerCase() === name && (!args || tag.args.toLowerCase() === args)))) return true;
  const sum = normalizeCommand((candidate.summary ?? "").replace(/^命令\s+/, "").replace(/^已取消\s+/, ""));
  if (sum === full || sum === name) return true;
  return (subtype === "command_error" || subtype === "command_output" || subtype === "command") && sum.startsWith(name);
}

/** Match folded activity_group/tools notes, normalizing the sent command once per group. */
export function matchesOptimisticCommandInNotes(
  sentText: string,
  notes: readonly Partial<OptimisticCommandCandidate>[] | null | undefined,
): boolean {
  if (!Array.isArray(notes) || notes.length === 0) return false;
  const command = optimisticCommand(sentText);
  return command !== null && notes.some(note => note && matchesCommand(command, note, note.kind ?? "system"));
}

const SWITCH_EFFORT_LABELS: Record<string, string> = {
  off: "关闭",
  none: "关闭",
  disabled: "关闭",
  minimal: "极简",
  min: "极简",
  low: "低",
  medium: "中",
  med: "中",
  high: "高",
  xhigh: "超高",
  max: "最大",
  ultra: "极致",
  persistent: "持续模式",
  auto: "自动",
  default: "默认",
  enabled: "默认",
  normal: "标准",
  fast: "快速",
  smart: "深度",
  rush: "极速",
};

/** Shared by the compact composer, picker and switch history. */
export function formatEffortLabel(level?: string, compact = false): string {
  if (!level) return "思考等级";
  const key = level.trim().toLowerCase();
  if (compact && key === "persistent") return "持续";
  return Object.hasOwn(SWITCH_EFFORT_LABELS, key) ? SWITCH_EFFORT_LABELS[key]! : level;
}

/** A pane can be reused by another Codex process or another thread on the same process. */
export type ModelSwitchTarget = Pick<Agent, "sessionKey" | "programPid" | "sessionClearedAt" | "model">;
export interface PendingSwitchState {
  target?: ModelSwitchTarget;
  applying?: boolean;
  failure?: string;
}

/** An in-flight switch restored after a process exit has no receipt. It must not be replayed. */
export function restoreSwitchState(raw: {target?: unknown; applying?: unknown; failure?: unknown; harness?: unknown}): PendingSwitchState {
  if (typeof raw.harness !== "string" || normalizeSwitchHarness(raw.harness) !== "codex") {
    if (typeof raw.failure === "string" && raw.failure) return { failure: raw.failure };
    return raw.applying ? { failure: "切换未确认" } : {};
  }
  const t = raw.target as ModelSwitchTarget | undefined;
  const target = t && typeof t === "object" && (typeof t.sessionKey === "string" || Number.isSafeInteger(t.programPid)) &&
    (t.model === undefined || typeof t.model === "string") ? t : undefined;
  const failure = typeof raw.failure === "string" && raw.failure || (raw.applying || !target ? "切换未确认" : undefined);
  return { target, failure };
}

export function codexSwitchTarget(agent: ModelSwitchTarget & Pick<Agent, "harness">): ModelSwitchTarget | undefined {
  if (normalizeSwitchHarness(agent.harness) !== "codex") return;
  const { sessionKey, programPid, sessionClearedAt, model } = agent;
  return { sessionKey, programPid, sessionClearedAt, model };
}

export function shouldQueueChatPrompt(busy: boolean, pending?: PendingSwitchState): boolean {
  return busy || Boolean(pending?.target || pending?.applying || pending?.failure);
}

/** A queued prompt follows its thread even when that thread intentionally changes model. */
export function matchesSwitchRecipient(target: ModelSwitchTarget, agent?: Partial<Agent>): boolean {
  return Boolean(agent && normalizeSwitchHarness(agent.harness ?? "") === "codex" && !agent.isShell && !agent.exitedToShell &&
    target.sessionKey === agent.sessionKey && target.programPid === agent.programPid && target.sessionClearedAt === agent.sessionClearedAt);
}

export function matchesSwitchTarget(target: ModelSwitchTarget, agent: ModelSwitchTarget): boolean {
  return target.sessionKey === agent.sessionKey && target.programPid === agent.programPid &&
    target.sessionClearedAt === agent.sessionClearedAt && (!target.model || sameModelId(target.model, agent.model));
}

/** Both the initial binding and the receipt belong to a live pane. Never trust the original render after awaiting. */
export function ownsSwitchReceipt(sw: {target?: ModelSwitchTarget; modelId?: string; deviceId: string}, agent?: Partial<Agent>): boolean {
  return Boolean(sw.target && agent && sw.deviceId === agent.deviceId && matchesSwitchRecipient(sw.target, agent) &&
    (matchesSwitchTarget(sw.target, agent) || (sw.modelId && sameModelId(sw.modelId, agent.model))));
}

/** Re-read after ambiguity, but do not re-send the write or let unrelated old state count as its receipt. */
export async function runQueuedCodexSwitch(
  sw: PendingSwitchState & {agentKey: string; modelId?: string; thinkingLevel?: string},
  write: (params: RpcParams<"agent.setModel">) => Promise<RpcResult<"agent.setModel">>,
  refresh: () => Promise<unknown>,
): Promise<string | undefined> {
  const {agentKey:agent, modelId, thinkingLevel, target} = sw;
  let failure = "切换未确认";
  try {
    const result = await write({ agent, modelId, thinkingLevel, target });
    if (isModelSwitchConfirmed({modelId: modelId ?? target?.model, thinkingLevel}, result)) return;
  } catch (error) {
    failure = (error as Error)?.message || "切换失败";
  }
  await refresh().catch(() => undefined);
  return failure;
}

/** Legacy hosts may require a slash command. Never send it on an ambiguous RPC failure. */
export async function runQueuedHarnessSwitch(
  sw: { agentKey: string; harness: string; modelId?: string; thinkingLevel?: string },
  write: (params: RpcParams<"agent.setModel">) => Promise<RpcResult<"agent.setModel">>,
  send: (text: string) => Promise<unknown>,
  read: () => Promise<Pick<AgentModelsResult, "currentModel" | "currentThinking">>,
): Promise<string | undefined> {
  const { agentKey: agent, modelId, thinkingLevel } = sw;
  try {
    const result = await write({ agent, modelId, thinkingLevel });
    if (isModelSwitchConfirmed(sw, result)) return;
  } catch (error) {
    if ((error as { code?: string })?.code !== "unsupported") return (error as Error)?.message || "切换失败";
    const { commands } = buildHarnessSwitchCommands(sw.harness, { modelId, thinkingLevel });
    if (!commands.length) return (error as Error)?.message || "不支持切换";
    try {
      for (const cmd of commands) await send(cmd);
    } catch (err) { return (err as Error)?.message || "切换失败"; }
  }
  const sample = await read().catch(() => undefined);
  if (!sample || !isModelSelectionCurrent(sw, sample)) return "已提交，等待终端确认";
}

/** Coalesce queued changes without carrying an opt-in mode over to a different model. */
export function mergeQueuedModelSwitch(
  prev: { modelId?: string; thinkingLevel?: string } | undefined,
  patch: { modelId?: string; thinkingLevel?: string; label?: string },
  catalog: ResolveThinkingLevelsInput = {},
) {
  const modelId = patch.modelId ?? prev?.modelId;
  // A user can select an effort for the running model after queuing another one.
  // Reject only the incompatible addition and leave the original queue intact.
  if (modelId && patch.thinkingLevel === "persistent" && !sameModelId(modelId, catalog.currentModel) &&
      !resolveThinkingLevelsForModel(catalog, modelId).includes("persistent")) return null;
  const changedModel = patch.modelId && !sameModelId(patch.modelId, prev?.modelId ?? catalog.currentModel);
  const thinkingLevel = patch.thinkingLevel ?? (changedModel && prev?.thinkingLevel === "persistent" ? undefined : prev?.thinkingLevel);
  const combined = (modelId && !patch.modelId) || (thinkingLevel && !patch.thinkingLevel);
  const effort = thinkingLevel === "persistent" ? formatEffortLabel(thinkingLevel) : thinkingLevel;
  const label = !combined && patch.label?.trim() ||
    [stripModelEffortSuffix(modelId), effort && `思考 ${effort}`].filter(Boolean).join(" · ") || "模型配置";
  return { modelId, thinkingLevel, label };
}

/** Compare only the dimensions selected by the user, preserving provider, variant and role. */
export function isModelSelectionCurrent(
  request: { modelId?: string; thinkingLevel?: string },
  current: { currentModel?: string; currentThinking?: string },
): boolean {
  const model = request.modelId?.trim();
  if (model?.startsWith("@")) return false;
  // Hyphen suffixes (e.g. carbon-high) can name a variant, not a separate effort.
  const explicit = (id?: string) => id && stripModelEffortSuffix(id) !== id.trim() ? extractModelExplicitEffort(id) : undefined;
  const effort = request.thinkingLevel?.trim().toLowerCase() || explicit(model);
  if (!model && !effort) return false;
  if (model && (!current.currentModel || !sameModelId(model, current.currentModel))) return false;
  const actual = current.currentThinking?.trim().toLowerCase() || explicit(current.currentModel);
  return !effort || effort === actual;
}

/** A picker submission can precede the terminal repaint. Never echo the request as evidence. */
export function isModelSwitchConfirmed(
  request: Pick<RpcMethods["agent.setModel"]["params"], "modelId" | "thinkingLevel">,
  result: Pick<RpcResult<"agent.setModel">, "application" | "currentModel" | "currentThinking">,
): boolean {
  return result.application === "observed" && isModelSelectionCurrent(request, result);
}

function splitModelSelector(raw: string): { model?: string; thinking?: string } {
  const cleaned = raw.trim().replace(/^['"`]|['"`]$/g, "").trim();
  if (!cleaned || /[<>]/.test(cleaned)) return {};
  const thinking = extractModelExplicitEffort(cleaned);
  const model = stripModelEffortSuffix(cleaned).trim() || cleaned;
  return {
    model,
    ...(thinking ? { thinking: thinking.toLowerCase() } : {}),
  };
}

function parseStdoutModelSwitch(stdoutBody: string): { model?: string; thinking?: string } {
  const clean = stripAnsiFast(stdoutBody).trim();
  if (!clean) return {};
  let model: string | undefined;
  let thinking: string | undefined;

  const modelMatch = /(?:Set model to|Switched(?: model)? to|Model set to)\s+([^\r\n(]+)/i.exec(clean);
  if (modelMatch?.[1]) {
    const parsed = splitModelSelector(modelMatch[1].replace(/[.。]+$/, ""));
    model = parsed.model;
    thinking = parsed.thinking;
  }

  const effortMatch = /(?:Set\s+)?(?:effort|thinking|reasoning)(?:\s+level)?(?:\s+set)?\s+to\s+([a-z0-9_-]+)/i.exec(clean);
  if (effortMatch?.[1] && KNOWN_EFFORT_WORD_RE.test(effortMatch[1])) {
    thinking = effortMatch[1].toLowerCase();
  }

  return {
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
  };
}

/**
 * Extracts structured model / thinking-effort changes from slash commands, Claude XML
 * command blocks, or host-emitted `model_switch` system events. Returns `null` for ordinary prose.
 */
export function parseModelSwitchText(rawText: string, subtype?: string): ParsedModelSwitch | null {
  if (typeof rawText !== "string") return null;
  const len = rawText.length;
  if (len === 0) return null;
  if (!subtype) {
    const c0 = rawText.charCodeAt(0);
    if (c0 > 32 && c0 <= 127 && c0 !== 47 /* '/' */ && c0 !== 60 /* '<' */) {
      if (rawText.indexOf("<") < 0 && rawText.indexOf("\x1b") < 0) return null;
    }
  }
  return parseModelSwitchTextSlow(rawText, subtype);
}

function parseModelSwitchTextSlow(rawText: string, subtype?: string): ParsedModelSwitch | null {
  const hasEsc = rawText.indexOf("\x1b") >= 0;
  const clean = (hasEsc ? rawText.replace(ANSI_ESCAPE_RE, "") : rawText).trim();
  if (!clean) return null;

  const hasAngle = clean.indexOf("<") >= 0;
  if (!subtype && clean.charCodeAt(0) !== 47 /* '/' */ && !hasAngle) return null;

  if (hasAngle) {
    const cmdMatch = COMMAND_NAME_RE.exec(clean);
    if (cmdMatch) {
      const cmd = cmdMatch[1]!.toLowerCase();
      const argsRaw = COMMAND_ARGS_RE.exec(clean)?.[1]?.trim() ?? "";
      const stdoutRaw = extractInlineLocalTagBodies(clean, OPEN_LOCAL_STDOUT_TAG, CLOSE_LOCAL_STDOUT_TAG).join("\n");
      const hasErr =
        hasInlineLocalStderr(clean) || isCommandErrorOutput(stdoutRaw) || isDismissedCommandOutput(stdoutRaw);
      if (hasErr) return null;
      const fromStdout = stdoutRaw ? parseStdoutModelSwitch(stdoutRaw) : {};

      if (cmd === "effort" || cmd === "thinking" || cmd === "reasoning" || cmd === "reasoning-effort") {
        const argEffort = argsRaw && !/[<>]/.test(argsRaw) ? argsRaw.toLowerCase() : undefined;
        const thinking = argEffort ?? fromStdout.thinking;
        if (thinking) return { ...(fromStdout.model ? { model: fromStdout.model } : {}), thinking };
        return { ackOnly: true };
      }

      if (cmd === "model" && KNOWN_EFFORT_WORD_RE.test(argsRaw)) return { thinking: argsRaw.toLowerCase() };
      if (argsRaw) {
        const split = splitModelSelector(argsRaw);
        if (split.model || split.thinking) {
          return {
            ...(split.model ? { model: split.model } : fromStdout.model ? { model: fromStdout.model } : {}),
            ...(split.thinking ? { thinking: split.thinking } : fromStdout.thinking ? { thinking: fromStdout.thinking } : {}),
          };
        }
      }
      if (fromStdout.model || fromStdout.thinking) {
        return fromStdout;
      }
      return { ackOnly: true };
    }

    const localBlocks = scanLocalCommandOutputBlocks(clean);
    if (localBlocks && localBlocks.hasStdout && !localBlocks.hasStderr) {
      const inner = localBlocks.body;
      if (!inner || isCommandErrorOutput(inner)) return null;
      if (isDismissedCommandOutput(inner)) return { ackOnly: true };
      const parsed = parseStdoutModelSwitch(inner);
      if (parsed.model || parsed.thinking || MODEL_ACK_ONLY_RE.test(inner)) {
        return { ...parsed, ackOnly: true };
      }
      return null;
    }
  }

  if (subtype === "model_switch" || subtype === "model_change" || subtype === "thinking_level_change") {
    const fromStdout = parseStdoutModelSwitch(clean);
    if (fromStdout.model || fromStdout.thinking) return fromStdout;
    const cnMatch = /已切换模型为\s+([^\r\n·]+?)(?:\s*·\s*思考\s+(\S+))?$/.exec(clean);
    if (cnMatch?.[1]) {
      const parsed = splitModelSelector(cnMatch[1]);
      return {
        ...parsed,
        ...(cnMatch[2] ? { thinking: cnMatch[2].trim().toLowerCase() } : parsed.thinking ? { thinking: parsed.thinking } : {}),
      };
    }
    const singleToken = !/[\r\n\s]/.test(clean) ? splitModelSelector(clean) : {};
    if (singleToken.model || singleToken.thinking) return singleToken;
    return { ackOnly: true };
  }

  if (clean.charCodeAt(0) === 47 /* '/' */ && !/[\r\n]/.test(clean)) {
    const modelCmd = /^\/(?:model(?:\s+set)?|models|switch)\s+(\S[^\r\n]*)$/i.exec(clean);
    if (modelCmd?.[1]) {
      const arg = modelCmd[1].trim();
      if (KNOWN_EFFORT_WORD_RE.test(arg) && /^\/model\s+/i.test(clean)) {
        return { thinking: arg.toLowerCase() };
      }
      const split = splitModelSelector(arg);
      if (split.model || split.thinking) return split;
    }

    const bareModelCmd = /^\/(?:model|models|switch)$/i.exec(clean);
    if (bareModelCmd) {
      return { ackOnly: true };
    }

    const effortCmd = /^\/(?:effort|thinking|reasoning|reasoning-effort)\s+([a-zA-Z0-9_-]+)$/i.exec(clean);
    if (effortCmd?.[1] && KNOWN_EFFORT_WORD_RE.test(effortCmd[1])) {
      return { thinking: effortCmd[1].toLowerCase() };
    }
  }

  return null;
}

/** Extracts a `ParsedModelSwitch` from a `ConvEvent` (`user_message` or `system`) if applicable. */
export function parseModelSwitchEvent(
  e: Pick<ConvEvent, "kind"> & { text?: string; injected?: string; subtype?: string },
): ParsedModelSwitch | null {
  if (e.kind === "system") {
    return typeof e.text === "string" ? parseModelSwitchText(e.text, e.subtype) : null;
  }
  if (e.kind === "user_message") {
    const text = typeof e.text === "string" ? e.text.trim() : "";
    const injected = typeof e.injected === "string" ? e.injected.trim() : "";
    if (!text && injected) return parseModelSwitchText(injected);
    if (text && !injected) return parseModelSwitchText(text);
  }
  return null;
}

/** Formats a user-facing single-line summary for a `model_switch` timeline pill. */
export function formatModelSwitchSummary(sw: { model?: string; thinking?: string }): string {
  const effort = sw.thinking ? formatEffortLabel(sw.thinking) : undefined;
  if (sw.model && effort) return `已切换模型为 ${sw.model} · 思考 ${effort}`;
  if (sw.model) return `已切换模型为 ${sw.model}`;
  if (effort) return `已切换思考等级为 ${effort}`;
  return "已切换模型配置";
}
export {
  EXTENSIONS_REPO_URL, LEGACY_OFFICIAL_THEME_SOURCE_URL, OFFICIAL_EXTENSIONS_SOURCE_URL, compareSemver, isNewerSemver,
  normalizeOfficialExtensionSourceUrl, validatePluginPack, validatePluginRegistryEntry,
  type ExtensionAuthor, type ExtensionValidationResult, type PluginCapabilityBinding, type ExtensionPluginCategory,
  type PluginIconName, type PluginPackV1, type PluginPlatform, type PluginRegistryEntryV1,
  type PluginSlashCommand, type PluginWebhookPreset,
} from "./extensions.ts";
export { clipCodePoints } from "./textPreview.ts";
export * from "./fileFullLoad.ts";
export * from "./modelErrors.ts";
export * from "./terminalChat.ts";
export * from "./slashPresentation.ts";
export * from "./fileIconThemes.ts";
export * from "./agentIconGlyphs.ts";
export * from "./agentIconThemes.ts";
export * from "./todoProjection.ts";
export * from "./quotaSummary.ts";
export * from "./harnesses/index.ts";
export * from "./turnTelemetry.ts";
export * from "./relayUrl.ts";
export * from "./assistantWorkspace.ts";
export * from "./assistantFiveLayer.ts";
export * from "./taskRecurrence.ts";
export * from "./restoreSettings.ts";
export * from "./toolUpdateClient.ts";
export * from "./toolUpdateMock.ts";
export * from "./antigravityUserText.ts";
export * from "./liveAvatar.ts";
export * from "./teaCrypto.ts";
export * from "./teaDeviceGrant.ts";
export * from "./teaProtocol.ts";
export * from "./teaEngine.ts";
export * from "./onboardingRecommend.ts"; export * from "./pluginSdk.ts";
export * from "./portalVideoCodec.ts";
export * from "./portalSim.ts";
export * from "./assistantUnread.ts"; export * from "./assistantProse.ts";
export * from "./webrtcRouting.ts"; export * from "./directP2p.ts";
export * from "./connectorSetup.ts"; export * from "./fileTransferTelemetry.ts";
