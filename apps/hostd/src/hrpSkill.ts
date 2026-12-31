/**
 * Dynamic, opt-in Agent Index Skill (`SKILL.md` + `reference/*.md`) for `atma`
 * (with deprecated legacy `hrp` skill stub migration).
 *
 * Design principles:
 * - Single ultra-minimal routing index (`SKILL.md`, strictly <= 40 lines), zero prompt bloat.
 * - Stable discovery metadata for peer collaboration, page actions and native app control.
 *   Plugin state belongs in the on-demand body, never in the model's always-loaded description.
 * - Modular on-demand sub-skills under `reference/*.md` (`platform.md`, `plugin-browser.md`, `catalog.md`).
 * - Plugin changes refresh existing installations only. Provisioning is a separate
 *   operation controlled by the experimental auto-collaboration setting.
 */

import { existsSync } from "node:fs";
import {
  ATMA_SKILL_NAME,
  LEGACY_HRP_SKILL_NAME,
  detectAtmaCliBinary,
  hasManagedLegacyHrpSkill,
  isLegacyHrpSkillUpToDate,
  removeLegacyManagedHrpSkillIfPresent,
  renderDeprecatedHrpSkillBundle,
  renderDeprecatedHrpSkillMd,
  syncLegacyDeprecatedHrpSkillIfPresent,
} from "./atmaSkillCompat.ts";
import { inspectSkill, ownedSkill, removeSkill, stampSkill, syncSkill } from "./hrpSkillFiles.ts";
import { homedir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import type {
  HrpSkillInstallResult,
  HrpSkillInstallTargetOutcome,
  HrpSkillStatusReport,
  HrpSkillTargetReport,
} from "@herdr-pocket/protocol";
import { readClientConfig, type LoadedClientConfig } from "@herdr-pocket/update";
import { OPENCU_CURRENT_UPSTREAM } from "./computerUseRuntime.ts";

export { ATMA_SKILL_NAME, LEGACY_HRP_SKILL_NAME, renderDeprecatedHrpSkillBundle, renderDeprecatedHrpSkillMd };
export const HRP_SKILL_NAME = ATMA_SKILL_NAME;

export const HRP_SKILL_HARNESSES = ["agents", "claude", "codex", "gemini"] as const;
export type HrpSkillHarness = (typeof HRP_SKILL_HARNESSES)[number];

export interface IndexedPluginSkillMeta {
  id: string;
  cliName: string;
  prefix: string;
  aliases: string[];
  configKey: string;
  enabled: boolean;
  summary: string;
  referenceFile: string;
  verbs: string[];
}

export interface HrpSkillBundle {
  name: string;
  skillMd: string;
  lines: number;
  references: Record<string, string>;
  referenceFiles: string[];
  indexedPlugins: Array<{
    id: string;
    cliName: string;
    prefix: string;
    enabled: boolean;
  }>;
}

const DEFAULT_AI_BROWSER_VERBS = [
  "status",
  "doctor",
  "skill",
  "open",
  "navigate",
  "snapshot",
  "observe",
  "click",
  "fill",
  "select",
  "press",
  "batch",
  "wait",
  "verify",
  "visual_tags",
  "visual_diff",
  "net",
  "run",
  "eval",
  "cdp",
  "fetch",
  "screenshot",
  "tabs",
  "handoff",
  "finish",
  "mcp",
];

const DEFAULT_COMPUTER_USE_VERBS = [
  "status",
  "doctor",
  "install",
  "devices",
  "sessions",
  "desktop",
  "apps",
  "state",
  "click",
  "drag",
  "type",
  "paste",
  "key",
  "scroll",
  "set-value",
  "select-text",
  "secondary",
  "activate",
  "batch",
  "call",
  "handoff",
  "close",
  "mcp",
];

export function resolveIndexedPlugins(opts?: {
  configPath?: string;
  plugins?: IndexedPluginSkillMeta[];
  settings?: LoadedClientConfig;
}): IndexedPluginSkillMeta[] {
  if (opts?.plugins) return opts.plugins;
  let aiBrowserEnabled = false;
  let computerUseEnabled = false;
  try {
    const pluginsCfg = (opts?.settings ?? readClientConfig(opts?.configPath)).config.plugins;
    aiBrowserEnabled = Boolean(pluginsCfg?.aiBrowser);
    computerUseEnabled = Boolean(pluginsCfg?.computerUse);
  } catch {
    aiBrowserEnabled = false;
    computerUseEnabled = false;
  }
  return indexedPlugins(aiBrowserEnabled, computerUseEnabled);
}

function indexedPlugins(aiBrowserEnabled: boolean, computerUseEnabled: boolean): IndexedPluginSkillMeta[] {
  return [
    {
      id: "ai-browser",
      cliName: "browser",
      prefix: "atma plugin browser",
      aliases: ["atma browser", "hrp plugin browser", "hrp browser"],
      configKey: "plugins.aiBrowser",
      enabled: aiBrowserEnabled,
      summary: "Built-in Chromium CDP automation: snapshots, @eN actions, net inspection, run/eval/cdp/fetch, handoff, cleanup",
      referenceFile: "reference/plugin-browser.md",
      verbs: DEFAULT_AI_BROWSER_VERBS,
    },
    {
      id: "computer-use",
      cliName: "computer-use",
      prefix: "atma plugin computer-use",
      aliases: ["atma cu", "hrp plugin computer-use", "hrp cu"],
      configKey: "plugins.computerUse",
      enabled: computerUseEnabled,
      summary: `Cross-platform native OS & Android ADB automation powered by ${OPENCU_CURRENT_UPSTREAM.name} (${OPENCU_CURRENT_UPSTREAM.license})`,
      referenceFile: "reference/plugin-computer-use.md",
      verbs: DEFAULT_COMPUTER_USE_VERBS,
    },
  ];
}

// Harnesses may include the frontmatter in every turn. Never interpolate runtime data here.
const DISCOVERY_DESCRIPTION =
  "Use atma for cross-pane or cross-device collaboration in Atmamis. Use enabled AI Browser for web page actions and DOM checks, and OpenCU for native desktop apps or Android. Do NOT trigger for general coding, shell tasks, file edits or web search.";

const PEER_DISCOVERY = "- For current-tab pointers only, use `atma peers --ai` (silent when alone). Recheck `atma where` after a layout or session change. A read pointer never authorizes delivery.";

export function renderSkillIndexMd(plugins: readonly IndexedPluginSkillMeta[]): string {
  return stampSkill(renderIndexBody(plugins));
}

function renderIndexBody(plugins: readonly IndexedPluginSkillMeta[]): string {
  const pluginRows = plugins.map((p) => {
    const status = p.enabled ? "enabled" : "disabled";
    const intent =
      p.id === "ai-browser"
        ? "Web pages, browser DOM/CSS/API automation, handoff"
        : p.id === "computer-use"
          ? "Native OS desktop apps & Android ADB (OpenCU)"
          : `${p.id} plugin tasks`;
    return `| ${intent} | \`${p.referenceFile}\` | ${status} | \`${p.prefix}\` |`;
  });

  return [
    "---",
    "name: atma",
    `description: ${DISCOVERY_DESCRIPTION}`,
    "---",
    "",
    "# atma — Dynamic Index Skill",
    "",
    "## Trigger & Cross-Boundary Collaboration",
    "- **In-instance**: use your own native subagent / `/swarm` / team tools. **Cross-boundary** (other panes, spaces, devices, or checking spatial position): proactively use `atma` without waiting for reminders.",
    "- For page actions use `atma plugin browser status` then `snapshot`. For native UI or Android use `atma cu doctor` then `state`. Check only the matching plugin and respect disabled settings.",
    "- Skip ordinary git/shell commands, codebase edits and general web searches.",
    "- Always use `--ai` (auto when piped) or `--json`; never scrape colored TTY output.",
    "",
    "## Quick Spatial & Peer Routing",
    PEER_DISCOVERY,
    "- Locate yourself or inspect this tab: use `atma where`. Grow or rearrange it with `atma split --panes N` or `atma tab rebalance`. Inspect context with `atma agents read <pointer>`. Reading does not contact the colleague.",
    "- Share blockers and verified results promptly with `atma agents tell <target> <text>` (auto-steers busy peers, `--interrupt`/`--mode restart` interrupts first). Reply with `atma agents reply <id> <text>`.",
    "- For recovery, verify the exact key and `isShell` or `exitedToShell` via `atma --json agents list --all`. Use `atma agents send --raw <key> 'codex resume <session-id>'` only for the intended shell and known session. Check the agent is back before using `tell`.",
    "",
    "## Routing Table (Read On Demand)",
    "Read ONLY the matching file in this folder before running commands:",
    "",
    "| User Intent | Reference | Live Status | Entry Prefix |",
    "|---|---|---|---|",
    "| Spatial tab layout, split/rebalance, tasks, devices, spaces, agents, logs | `reference/platform.md` | active | `atma where\\|split\\|tab\\|tasks\\|agents\\|logs` |",
    ...pluginRows,
    "| Live command & plugin inventory | `reference/catalog.md` | synced | `atma capabilities --json` |",
    "",
    "## Sync & Exit Codes",
    "- Refresh index after plugin changes: `atma skill sync` (updates installed dirs only; legacy `hrp` is deprecated).",
    "- Exit codes: `0` ok · `1` fail · `2` usage · `4` auth.",
    "",
  ].join("\n");
}

function renderPlatformReferenceMd(): string {
  return [
    "# atma Platform Management (`reference/platform.md`)",
    "",
    "Use `--ai` (default when piped) or `--json` for structured, low-token output. Always use `atma` (legacy `hrp` is deprecated).",
    "",
    "## Spatial Tab Location, Split & Rebalance (Bound Tab Only)",
    PEER_DISCOVERY,
    "All three commands operate ONLY on your bound tab (never the desktop foreground tab) and fail closed with `UNBOUND_INSTANCE` if identity is ambiguous.",
    "- `atma where` / `atma where --json` — inspect your bound device/space/tab/pane, visible pane count, ASCII 2D grid, normalized rects, and peers (with opaque `threadPointer`s).",
    "- `atma split [--panes TOTAL] [--harness self|ID|shell] [--grid COLSxROWS] [--dry-run] [--request-id ID]` — grow your bound tab to `TOTAL` equal-area `1/N` panes (`TOTAL` includes existing panes; new panes default to empty shells; `--harness` applies ONLY to newly created panes; never shrinks or closes existing panes).",
    "  - Examples:",
    "    - `atma split --panes 4` — grow a 3-pane tab by +1 shell to a neat 2×2 (`1/4` each).",
    "    - `atma split --panes 3 --harness codex` — add 2 fresh Codex workers alongside you without changing existing panes.",
    "    - `atma split --panes 5 --dry-run` — preview exact `3+2` equal-area `1/5` layout with zero writes.",
    "    - `atma split --panes 2 --harness codex --task 'Read SPEC.md and start step 1'` — spawn, wait until each new agent can take input, then deliver its first instruction.",
    "  - Readiness: add `--wait-ready` (implied by `--task`; `--timeout S`, default 45) whenever you will talk to the new panes. Without it `readiness` is a spawn-time snapshot (`readinessVerified: false`). A program that falls back to its shell, stops on a startup question, or times out exits 1 with `PANE_NOT_READY`, a `diagnosis` (e.g. `codex_account_routing` for `account/read failed`) and recovery `next` commands; the layout change is kept.",
    "  - New panes start in your own cwd (no `--cwd`/`--model`). For another directory or harness flags: `--harness shell --wait-ready`, then `atma agents send --raw <pane> 'cd <dir> && codex -m <model>'`.",
    "- `atma tab rebalance [--grid COLSxROWS] [--dry-run] [--request-id ID]` (alias `atma rebalance`) — rearrange existing panes only (0 created, 0 closed) into an equal-area `1/N` grid (`--grid 3x2` = 3 columns × 2 rows).",
    "- Self-correcting errors: `GRID_SIZE_MISMATCH` (`changed: false`, run `atma tab rebalance --dry-run`), `STALE_LAYOUT` (run `atma where --json`), `UNBOUND_INSTANCE` (terminal not bound; never guess cwd or active window), `UNREBALANCEABLE_LAYOUT` (fixed-px/plugin/hidden node preserved untouched).",
    "",
    "## Core Inspection",
    "- `atma status --ai` — check local login, relay reachability, hostd daemon, upstream tools, and plugin states.",
    "- `atma devices --ai` — list paired hosts and viewers with online/offline status.",
    "- `atma spaces [list|show <id>] [--device <name|id>] --ai` — list or inspect workspaces across online hosts.",
    "- `atma plugin list --ai` / `atma capabilities --json` — inspect registered plugins and live daemon capabilities.",
    "",
    "## Remote Agents & Read-Only Peer Threads (`<device>/<agent>` | `thread:...`)",
    "- `atma where --json` identifies your instance, spatial tab layout, and peers with `threadPointer`. Use `atma agents find <text>` for an exact target key + `threadPointer`.",
    "- `atma agents read <thread-pointer> [--max-bytes 30000] [--before CURSOR]` — read a colleague's completed conversation strictly read-only (capped at 30,000 UTF-8 bytes, strips hidden reasoning/secrets, verifies pinned session, NEVER sends keys or wakes the colleague).",
    "- `atma agents read <device>/<agent> --view thread [--max-bytes B] [--before CURSOR]` — explicit thread view by agent key (`--lines` is terminal-only; `--before`/`--max-bytes` require thread view).",
    "- `atma agents read <device>/<agent> [--lines 80]` — read recent terminal tail (default `--view terminal`).",
    "- `atma agents tell [--mode auto|steer|restart|queue] [--interrupt|--restart] [--queue] [--wait] <target-key> <text>` delivers a structured message to any local or remote peer and immediately auto-steers supported busy peers mid-turn with verified queue drain (`--mode restart` / `--interrupt` interrupts the active turn and sends immediately; `--mode queue` / `--queue` waits until turn ends; `--wait` waits for reply).",
    "- Never send bare `/new`, `/clear`, `/reset`, `/fresh` or `/compact` via `atma agents tell`. Its peer envelope cannot execute TUI commands. Check `atma logs --kind peer.slash_blocked --ai` first. Use `atma agents send --raw <target> '/new'` only with explicit authorization and an idle target, or open a new pane with `atma split`.",
    "- Reply with `atma agents reply <message-id> <text>`. Retrieve a late reply with `atma agents receipt <message-id>`.",
    "- `atma agents wait <device>/<agent> [--timeout 600]` — block until the peer stops working (`idle` | `blocked` | `exited` | `missing`); use it instead of polling screens. Local terminal tails can be read via `hc read <id>` or `atma agents read <device>/<agent> --local --lines 40`.",
    "- One peer message holds at most 4096 characters (`MESSAGE_TOO_LONG` otherwise): put long briefs in a file and send its absolute path. `--json`/`--ai` work anywhere in the command.",
    "- There is no `agents create`: new agents are new panes (`atma split --task`).",
    "",
    "## Calendar Tasks (`atma tasks` / `atma task`)",
    "Direct host-authenticated sync to the Atmamis task board/calendar (`/v1/host/tasks`, `source: \"hrp\"`) — never drive the desktop UI with `atma cu` to create tasks.",
    "- `atma tasks [list] [--date YYYY-MM-DD|today|backlog] [--status todo|doing|review|done] [--priority p0|p1|p2] [--query TEXT] [--limit N] --json` — list calendar tasks.",
    "- `atma tasks add <title> [--date YYYY-MM-DD|today|backlog] [--time HH:MM|HH:MM-HH:MM] [--priority p0|p1|p2] [--goal TEXT] [--notes TEXT] [--wake|--no-wake] [--id ID] --json` — create or idempotently update an `atma` task (`--id` cannot overwrite viewer `manual`/`assistant` tasks).",
    "- `atma tasks batch [--file tasks.json | --stdin] --json` — import a JSON array `[...]` or `{ \"tasks\": [...] }` in one command (auto-chunks at 60 tasks per request, all-or-nothing validation per batch).",
    "- `atma agents list [--all] [--device <name|id>] --ai` — list online agents across hosts.",
    "- `atma agents send [--raw] [--mode auto|steer|restart|queue] [--interrupt|--restart] [--queue] <device>/<agent> <text...>` — bound sends use peer delivery for agents and literal input for identified shells. `--raw` selects terminal input explicitly. Never send peer prose to a shell.",
    "- `atma agents keys <device>/<agent> <key...>` — send control keys (e.g. `C-c`, `Enter`).",
    "- `atma agents stop <device>/<agent> [--kill]` — interrupt or terminate a remote agent.",
    "",
    "## Dual-Side Diagnostics (`atma logs`)",
    "- `atma logs [--side local|relay|both] [--limit 50] [--since 15m] [--kind <prefix>] [--level info|warn|error] --ai`",
    "- Correlates local Desktop log (`desktop`), local hostd log (`hostd`), and Relay `/v1/logs` (`relay`) in chronological order.",
    "- Examples:",
    "  - `atma logs --side local --limit 30 --level warn --ai` — inspect recent local Desktop + hostd warnings/errors.",
    "  - `atma logs --side both --since 15m --kind ui.page --ai` — correlate UI page transitions across desktop and relay.",
    "",
    "## Config & Security",
    "- `atma config show|get|set|unset` — edit shared `config.json`; changing `plugins.*` automatically runs `atma skill sync`.",
    "- Never print or export plaintext tokens, Bearer headers, or credentials.",
    "",
  ].join("\n");
}

function renderBrowserPluginReferenceMd(plugin: IndexedPluginSkillMeta): string {
  const statusLine = plugin.enabled
    ? "- Live status: **enabled** (`plugins.aiBrowser = true`)."
    : "- Live status: **disabled**. Enable once with `atma config set plugins.aiBrowser true` (also syncs installed skills).";

  return [
    "# AI Browser Plugin (`reference/plugin-browser.md`)",
    "",
    "Unified prefix: `atma plugin browser <verb>` (core alias: `atma browser`).",
    statusLine,
    "",
    "## Standard Operating Loop",
    "1. `atma plugin browser open <url>` — open or reuse the task space and navigate.",
    "2. `atma plugin browser snapshot` (or `observe [--visual-tags] [--screenshot]`) — read compact accessibility tree with `@eN` refs (`--diff` / `--subtree @N` to save tokens).",
    "3. Act via refs: `click @eN`, `fill @eN <value>`, `select @eN <value>`, `press Enter`.",
    "4. **Fast multi-action chaining (`batch`)**: combine 2–16 steps in 1 RPC with `atma plugin browser batch '<json-or-@file>'` — supports `screenshotAfter: true`, `visualDiffAfter: true`, `snapshotAfter: true`, `holdMs` (long-press / sustained key hold), and `coordSpace: \"norm1000\"` (0–1000 normalized canvas/viewport coordinates).",
    "5. `atma plugin browser verify [--url ...] [--text ...] [--selector ...]` — confirm state changed as expected.",
    "6. `atma plugin browser finish` — close agent-opened tabs when done (pass `--keep p1` only if the user should keep viewing it).",
    "",
    "## Resident MCP Server (7x–31x Faster Than Per-Step CLI)",
    "- `atma plugin browser mcp [--space <id>] [--page <p>]` — persistent zero-dependency stdio JSON-RPC 2.0 MCP server with 2-lane abort. Eliminates per-command CLI startup overhead across multi-step browser sessions.",
    "",
    "## Diagnostics, Scripts, Visual Grounding, CDP & Network Inspection",
    "- `atma plugin browser status --ai` / `atma plugin browser doctor --ai` — inspect backend, active spaces, and Chromium/CEF runtime.",
    "- `atma plugin browser visual_tags` / `visual_diff` — Set-of-Mark `coordSpace: \"norm1000\"` landmarks and RGB555 frame diff checks.",
    "- `atma plugin browser tabs list|open <url>|switch <page>|close <page>` — manage tabs in the task space.",
    "- `atma plugin browser run -e '<code>'` (or heredoc via stdin) — run multi-step async Playwright-style scripts (`taskSpace()`, `page.evaluate()`, `page.waitForFunction(fn, undefined, { timeout })` — note 3-arg signature with optional arg in position 2!).",
    "- `atma plugin browser eval '<js-expression>'` — evaluate a JS expression directly in the active page and print full JSON output.",
    "- `atma plugin browser cdp <Method> '<jsonParams>'` — invoke raw Chrome DevTools Protocol methods (e.g. `DOM.getDocument`, `CSS.getMatchedStylesForNode`, `Accessibility.getFullAXTree`).",
    "- `atma plugin browser fetch <url> [--method POST] [--headers '{...}'] [--body ...] [--save-as </abs/path>] [--max-bytes <n>]` — fetch using page session/cookies; pass `--save-as` to save large/binary payloads untruncated.",
    "- `atma plugin browser net list [--filter <url>] [--type XHR,Fetch]` — inspect captured API requests.",
    "- `atma plugin browser net body <requestId> [--save-as </abs/path>] [--max-bytes <n>]` / `net wait <pattern> [--status 200]` — read or save exact API payloads without truncation.",
    "- `atma plugin browser screenshot [/abs/path.png] [--full-page]` — capture viewport or full-page PNG (auto-writes to a temp PNG and prints its path when omitted).",
    "- Full extended recipes on demand: `atma plugin browser skill`.",
    "",
    "## Human-in-the-Loop Safety",
    "- Always `snapshot` before clicking unfamiliar UI; re-snapshot after navigation or DOM mutations.",
    "- Login, 2FA, CAPTCHA, or human approval: run `atma plugin browser handoff --reason \"<why>\"` and STOP for the user.",
    "- Never guess credentials, read cookie values, or attempt to bypass CAPTCHAs/anti-bot checks.",
    "",
  ].join("\n");
}

function renderComputerUsePluginReferenceMd(plugin: IndexedPluginSkillMeta): string {
  const statusLine = plugin.enabled
    ? "- Live status: **enabled** (`plugins.computerUse = true`)."
    : "- Live status: **disabled**. Enable once with `atma config set plugins.computerUse true` (also syncs installed skills).";

  return [
    "# Computer Use Plugin (`reference/plugin-computer-use.md`)",
    "",
    `> Powered by **[${OPENCU_CURRENT_UPSTREAM.name}](${OPENCU_CURRENT_UPSTREAM.repoUrl})** (v${OPENCU_CURRENT_UPSTREAM.version}, **${OPENCU_CURRENT_UPSTREAM.license} License**, ${OPENCU_CURRENT_UPSTREAM.author})`,
    "",
    "Unified prefix: `atma plugin computer-use <verb>` (core alias: `atma cu`).",
    statusLine,
    "",
    "## Routing Boundary (Mandatory)",
    "- **Web pages, web apps, DOM, CSS, cookies, or HTTP APIs**: ALWAYS use **`ai-browser`** (`atma plugin browser`), NOT `computer-use`.",
    "- **Native OS desktop applications** (macOS arm64 background/virtual desktop, Windows x64 / Agent Desktop, Linux x64 X11) or **Android 14+ (API 34+) devices over ADB**: use **`computer-use`** (`atma cu`).",
    "",
    "## Standard Operating Loop",
    "1. `atma cu doctor --ai` / `atma cu devices --ai` — verify OS support, permissions, OpenCU install, or attached Android serial.",
    "2. Optional isolated workspace: `atma cu desktop start [--target host|android:<serial>]`.",
    "3. `atma cu state <app> [--screenshot] [--scope <N>] [--wait <text>]` — read fresh element indexes (or fresh screenshot for coordinates).",
    "4. Act: `click`, `drag`, `type`, `paste`, `key`, `scroll`, `set-value`, `select-text`, `secondary`, `activate`, `batch`, or generic `call <tool> --args '<json>'`.",
    "5. Cleanup: `atma cu desktop stop` / `atma cu close` when the task finishes.",
    "",
    "## MCP Proxy for Coding Agents",
    "- `atma cu mcp [--target host|android:<serial>] [--device <serial>]` exposes a persistent stdio MCP server backed by hostd's stateful session pool, live floating PiP viewer, smooth virtual cursor, and human takeover/emergency stop.",
    "",
    "## Hard Human Safety Rules",
    "- NEVER retry or auto-reconnect after `STOPPED_BY_PERSON` or `USER_STOPPED`; wait for explicit human authorization.",
    "- Stop immediately on `USER_TAKEN_OVER` or `PERSON_ACTIVE`.",
    "- After human hand-back (`OBSERVATION_REQUIRED`), ALWAYS run fresh `atma cu state <app>` before any click or input.",
    "- For login, 2FA, payment, or consent dialogs: run `atma cu handoff --reason \"<why>\"` and STOP.",
    "",
  ].join("\n");
}

function renderCatalogReferenceMd(plugins: readonly IndexedPluginSkillMeta[]): string {
  const pluginTable = [
    "| id | cliName | prefix | configKey | status | verbs |",
    "|---|---|---|---|---|---|",
    ...plugins.map(
      (p) =>
        `| ${p.id} | ${p.cliName} | \`${p.prefix}\` | \`${p.configKey}\` | ${p.enabled ? "enabled" : "disabled"} | ${p.verbs.join(" ")} |`,
    ),
  ];

  return [
    "# atma Live Catalog (`reference/catalog.md`)",
    "",
    "Auto-generated snapshot synchronized by `atma skill install` and `atma skill sync` (legacy `hrp` is deprecated).",
    "",
    "## Indexed Plugins",
    ...pluginTable,
    "",
    "## Platform & Management Commands",
    "| command | purpose |",
    "|---|---|",
    "| `atma status` | Relay, daemon, upstream tools, and plugin health |",
    "| `atma where` | Bound tab spatial location, ASCII 2D grid, and peers with thread pointers |",
    "| `atma split [--panes TOTAL] [--harness self\\|ID\\|shell]` | Grow bound tab to TOTAL equal-area `1/N` panes (`--dry-run`, `--grid`, `--wait-ready`, `--task`) |",
    "| `atma tab rebalance [--grid COLSxROWS]` | Rearrange existing bound-tab panes into an equal-area grid (alias `atma rebalance`) |",
    "| `atma devices` | List paired devices and online state |",
    "| `atma spaces [list\\|show <id>]` | Inspect workspaces across online hosts |",
    "| `atma tasks [list\\|add\\|batch]` | List, create, or batch-import calendar tasks via `/v1/host/tasks` (alias `atma task`) |",
    "| `atma agents [list\\|read\\|find\\|tell\\|reply\\|receipt\\|wait\\|send\\|keys\\|stop]` | Inspect, wait, read threads (`--view thread`), or steer agents |",
    "| `atma logs [--side local\\|relay\\|both]` | Dual-side Desktop + hostd + Relay log correlation |",
    "| `atma plugin list` | List functional plugins and live status |",
    "| `atma plugin <name> [--help]` | Rich tri-mode plugin home & command guide |",
    "| `atma capabilities --json` | Machine-readable command & plugin tree |",
    "| `atma skill show\\|status\\|install\\|sync\\|uninstall` | Manage opt-in dynamic index Skill |",
    "| `atma config show\\|get\\|set\\|unset` | Manage shared `config.json` |",
    "",
    "## Output Modes & Exit Codes",
    "- Modes: `--json` (`{ ok, command, data, error?, next? }`) · `--ai` (low-token Markdown, default non-TTY) · `--human` (colored TTY).",
    "- Exit codes: `0` ok · `1` fail · `2` usage · `4` auth required.",
    "",
  ].join("\n");
}

export function renderHrpSkillBundle(opts?: {
  configPath?: string;
  plugins?: IndexedPluginSkillMeta[];
}): HrpSkillBundle {
  const plugins = resolveIndexedPlugins(opts);
  const skillMd = renderSkillIndexMd(plugins);
  const references: Record<string, string> = {
    "reference/platform.md": renderPlatformReferenceMd(),
  };
  for (const p of plugins) {
    if (p.id === "ai-browser") {
      references[p.referenceFile] = renderBrowserPluginReferenceMd(p);
    } else if (p.id === "computer-use") {
      references[p.referenceFile] = renderComputerUsePluginReferenceMd(p);
    } else {
      references[p.referenceFile] = [
        `# ${p.id} (\`${p.referenceFile}\`)`,
        "",
        `- Prefix: \`${p.prefix}\``,
        `- Status: ${p.enabled ? "enabled" : `disabled (\`atma config set ${p.configKey} true\`)`}`,
        `- Summary: ${p.summary}`,
        `- Verbs: ${p.verbs.join(", ")}`,
        "",
      ].join("\n");
    }
  }
  references["reference/catalog.md"] = renderCatalogReferenceMd(plugins);
  for (const [name, text] of Object.entries(references)) references[name] = stampSkill(text);

  const referenceFiles = Object.keys(references).sort();
  return {
    name: HRP_SKILL_NAME,
    skillMd,
    lines: skillMd.trimEnd().split("\n").length,
    references,
    referenceFiles,
    indexedPlugins: plugins.map((p) => ({
      id: p.id,
      cliName: p.cliName,
      prefix: p.prefix,
      enabled: p.enabled,
    })),
  };
}

const INITIAL_BUNDLE = renderHrpSkillBundle();

export const HRP_SKILL_MD = INITIAL_BUNDLE.skillMd;
export const HRP_SKILL_LINE_COUNT = INITIAL_BUNDLE.lines;

const HARNESS_ROOT_DIR: Record<HrpSkillHarness, string> = {
  agents: ".agents",
  claude: ".claude",
  codex: ".codex",
  gemini: ".gemini",
};

export function resolveSkillHome(override?: string): string {
  const envHome = process.env.HRP_SKILL_HOME?.trim();
  return override?.trim() || envHome || homedir();
}

export function skillDirPath(harness: HrpSkillHarness, homeDir = resolveSkillHome()): string {
  return join(homeDir, HARNESS_ROOT_DIR[harness], "skills", HRP_SKILL_NAME);
}

export function skillTargetPath(harness: HrpSkillHarness, homeDir = resolveSkillHome()): string {
  return join(skillDirPath(harness, homeDir), "SKILL.md");
}

export function parseSkillHarnesses(
  spec?: string,
  opts?: { homeDir?: string; mode?: "install" | "uninstall" | "status" | "sync" },
): HrpSkillHarness[] {
  const homeDir = resolveSkillHome(opts?.homeDir);
  const raw = spec?.trim().toLowerCase();
  if (!raw) {
    if (opts?.mode === "install") {
      // Always install to shared ~/.agents/skills plus any harness root already present on this machine.
      const detected: HrpSkillHarness[] = ["agents"];
      for (const h of ["claude", "codex", "gemini"] as const) {
        if (existsSync(join(homeDir, HARNESS_ROOT_DIR[h]))) detected.push(h);
      }
      return detected;
    }
    return [...HRP_SKILL_HARNESSES];
  }
  if (raw === "all") return [...HRP_SKILL_HARNESSES];
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const out: HrpSkillHarness[] = [];
  for (const p of parts) {
    if (!HRP_SKILL_HARNESSES.includes(p as HrpSkillHarness)) {
      throw new Error(`unknown --harness "${p}" (expected claude|codex|agents|gemini|all)`);
    }
    const h = p as HrpSkillHarness;
    if (!out.includes(h)) out.push(h);
  }
  if (out.length === 0) {
    throw new Error("empty --harness value (expected claude|codex|agents|gemini|all)");
  }
  return out;
}

// Migrate only a byte-exact pre-checksum bundle (including its plugin states).
// Keeping the old frontmatter but changing the body is a user edit.
function legacyDocument(name: string, content: string): boolean {
  const previous = (text: string) => text.replace(PEER_DISCOVERY + "\n", "");
  const normalized = content.replaceAll("\r\n", "\n");
  if (name === "reference/platform.md") return normalized === previous(renderPlatformReferenceMd());
  const states = [false, true];
  const variants = [[], ...states.flatMap(browser => states.map(cu => indexedPlugins(browser, cu)))];
  return variants.some(plugins => {
    if (name === "SKILL.md") return normalized === previous(renderIndexBody(plugins));
    if (name === "reference/catalog.md") return normalized === renderCatalogReferenceMd(plugins);
    const plugin = plugins.find(p => p.referenceFile === name);
    if (!plugin) return false;
    if (plugin.id === "ai-browser") return normalized === renderBrowserPluginReferenceMd(plugin);
    if (plugin.id === "computer-use") return normalized === renderComputerUsePluginReferenceMd(plugin);
    return false;
  });
}

function owned(name: string, content: string): boolean {
  if (name === "SKILL.md" && !/^---\r?\nname: (?:atma|hrp)\r?\n/.test(content)) return false;
  return ownedSkill(content, () => legacyDocument(name, content));
}

export interface HrpSkillTargetStatus {
  harness: HrpSkillHarness;
  path: string;
  installed: boolean;
  upToDate: boolean;
}

export interface HrpSkillStatus {
  name: string;
  lines: number;
  installedCount: number;
  referenceFiles: string[];
  indexedPlugins: Array<{
    id: string;
    cliName: string;
    prefix: string;
    enabled: boolean;
  }>;
  targets: HrpSkillTargetStatus[];
}

export function getHrpSkillStatus(opts?: {
  harness?: string;
  homeDir?: string;
  configPath?: string;
  plugins?: IndexedPluginSkillMeta[];
}): HrpSkillStatus {
  const homeDir = resolveSkillHome(opts?.homeDir);
  const harnesses = parseSkillHarnesses(opts?.harness, { homeDir, mode: "status" });
  const bundle = renderHrpSkillBundle({ configPath: opts?.configPath, plugins: opts?.plugins });
  const targets: HrpSkillTargetStatus[] = harnesses.map((harness) => {
    const path = skillTargetPath(harness, homeDir);
    const dir = dirname(path);
    const hasPrimary = existsSync(path);
    const hasLegacy = !hasPrimary && hasManagedLegacyHrpSkill(homeDir, dir);
    if (!hasPrimary && !hasLegacy) return { harness, path, installed: false, upToDate: false };
    let upToDate = false;
    try {
      upToDate = hasPrimary && inspectSkill(homeDir, dir, bundle, owned) === "unchanged" && isLegacyHrpSkillUpToDate(homeDir, dir);
    } catch { /* inaccessible */ }
    return { harness, path, installed: true, upToDate };
  });
  return {
    name: bundle.name,
    lines: bundle.lines,
    installedCount: targets.filter((t) => t.installed).length,
    referenceFiles: bundle.referenceFiles,
    indexedPlugins: bundle.indexedPlugins,
    targets,
  };
}

export function installHrpSkill(opts?: {
  harness?: string;
  homeDir?: string;
  configPath?: string;
  plugins?: IndexedPluginSkillMeta[];
}): {
  name: string;
  lines: number;
  referenceFiles: string[];
  indexedPlugins: Array<{ id: string; cliName: string; prefix: string; enabled: boolean }>;
  targets: Array<{ harness: HrpSkillHarness; path: string; status: "installed" | "updated" | "unchanged" | "skipped_custom" }>;
} {
  const homeDir = resolveSkillHome(opts?.homeDir);
  const harnesses = parseSkillHarnesses(opts?.harness, { homeDir, mode: "install" });
  const bundle = renderHrpSkillBundle({ configPath: opts?.configPath, plugins: opts?.plugins });
  const targets: Array<{ harness: HrpSkillHarness; path: string; status: "installed" | "updated" | "unchanged" | "skipped_custom" }> = [];
  for (const harness of harnesses) {
    const path = skillTargetPath(harness, homeDir);
    const dir = dirname(path);
    const status = syncSkill(homeDir, dir, bundle, owned, "install");
    try { syncLegacyDeprecatedHrpSkillIfPresent(homeDir, dir, "refresh"); } catch { /* isolate legacy dir errors */ }
    if (status !== "skipped") targets.push({ harness, path, status });
  }
  return {
    name: bundle.name,
    lines: bundle.lines,
    referenceFiles: bundle.referenceFiles,
    indexedPlugins: bundle.indexedPlugins,
    targets,
  };
}

/**
 * Refreshes `SKILL.md` + `reference/*.md` ONLY in harness directories where `hrp/SKILL.md`
 * is ALREADY installed. NEVER auto-installs if the user has not opted in.
 */
export function syncHrpSkill(opts?: {
  harness?: string;
  homeDir?: string;
  configPath?: string;
  plugins?: IndexedPluginSkillMeta[];
}): {
  name: string;
  lines: number;
  syncedCount: number;
  updatedCount: number;
  referenceFiles: string[];
  indexedPlugins: Array<{ id: string; cliName: string; prefix: string; enabled: boolean }>;
  targets: Array<{ harness: HrpSkillHarness; path: string; status: "updated" | "unchanged" | "skipped" }>;
} {
  const homeDir = resolveSkillHome(opts?.homeDir);
  const harnesses = parseSkillHarnesses(opts?.harness, { homeDir, mode: "sync" });
  const bundle = renderHrpSkillBundle({ configPath: opts?.configPath, plugins: opts?.plugins });
  const targets: Array<{ harness: HrpSkillHarness; path: string; status: "updated" | "unchanged" | "skipped" }> = [];
  for (const harness of harnesses) {
    const path = skillTargetPath(harness, homeDir);
    const dir = dirname(path);
    const migrateLegacy = !existsSync(path) && hasManagedLegacyHrpSkill(homeDir, dir);
    const primaryStatus = syncSkill(homeDir, dir, bundle, owned, migrateLegacy ? "install" : "sync");
    let legacyUpdated = false;
    try { legacyUpdated = syncLegacyDeprecatedHrpSkillIfPresent(homeDir, dir, "sync") === "updated"; } catch { /* isolate */ }
    const status = primaryStatus === "installed" || primaryStatus === "updated" || (primaryStatus === "unchanged" && legacyUpdated)
      ? "updated"
      : primaryStatus === "unchanged" ? "unchanged" : "skipped";
    targets.push({ harness, path, status });
  }
  return {
    name: bundle.name,
    lines: bundle.lines,
    syncedCount: targets.filter((t) => t.status !== "skipped").length,
    updatedCount: targets.filter((t) => t.status === "updated").length,
    referenceFiles: bundle.referenceFiles,
    indexedPlugins: bundle.indexedPlugins,
    targets,
  };
}

export function uninstallHrpSkill(opts?: {
  harness?: string;
  homeDir?: string;
}): { name: string; removedCount: number; targets: Array<{ harness: HrpSkillHarness; path: string; removed: boolean }> } {
  const homeDir = resolveSkillHome(opts?.homeDir);
  const harnesses = parseSkillHarnesses(opts?.harness, { homeDir, mode: "uninstall" });
  const targets: Array<{ harness: HrpSkillHarness; path: string; removed: boolean }> = [];
  for (const harness of harnesses) {
    const path = skillTargetPath(harness, homeDir);
    const dir = dirname(path);
    const primary = removeSkill(homeDir, dir, owned);
    let legacyRemoved = false;
    try { legacyRemoved = removeLegacyManagedHrpSkillIfPresent(homeDir, dir).removed; } catch { /* isolate */ }
    targets.push({ harness, path, removed: primary.removed || legacyRemoved });
  }
  return {
    name: HRP_SKILL_NAME,
    removedCount: targets.filter((t) => t.removed).length,
    targets,
  };
}

export interface SkillHarnessSpec {
  id: string;
  rootRel: string;
  skillsSegments: readonly string[];
}

/** Complete ordered list of local coding-agent harness roots recognized for `hrp` Skill indexing. */
export const ALL_SKILL_HARNESS_SPECS: readonly SkillHarnessSpec[] = [
  { id: "agents", rootRel: ".agents", skillsSegments: [".agents", "skills", HRP_SKILL_NAME] },
  { id: "claude", rootRel: ".claude", skillsSegments: [".claude", "skills", HRP_SKILL_NAME] },
  { id: "codex", rootRel: ".codex", skillsSegments: [".codex", "skills", HRP_SKILL_NAME] },
  { id: "gemini", rootRel: ".gemini", skillsSegments: [".gemini", "skills", HRP_SKILL_NAME] },
  { id: "dsh", rootRel: ".dsh", skillsSegments: [".dsh", "skills", HRP_SKILL_NAME] },
  { id: "omp", rootRel: ".omp", skillsSegments: [".omp", "agent", "skills", HRP_SKILL_NAME] },
];

/** A generated header alone is not proof that the user left the file untouched. */
export function isManagedHrpSkillContent(content: string): boolean {
  return owned("SKILL.md", content);
}

/** Resolves a harness root and `SKILL.md` path using either POSIX or Windows path conventions. */
export function resolveSkillHarnessPaths(
  spec: SkillHarnessSpec,
  homeDir: string,
  targetPlatform: NodeJS.Platform = process.platform,
): { rootDir: string; skillDir: string; skillFile: string } {
  const pathImpl = targetPlatform === "win32" ? win32 : posix;
  const joinFn = targetPlatform === process.platform ? join : pathImpl.join;
  const rootDir = joinFn(homeDir, spec.rootRel);
  const skillDir = joinFn(homeDir, ...spec.skillsSegments);
  const skillFile = joinFn(skillDir, "SKILL.md");
  return { rootDir, skillDir, skillFile };
}

export function detectHrpCliBinary(opts?: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
}): {
  reachable: boolean;
  cliPath?: string;
  legacyCliPath?: string;
} {
  return detectAtmaCliBinary({
    env: opts?.env,
    platform: opts?.platform,
    homeDir: resolveSkillHome(opts?.homeDir),
  });
}

/**
 * Inspects `hrp` CLI binary reachability, every recognized local coding-agent harness
 * (`agents`, `claude`, `codex`, `gemini`, `dsh`, `omp`), whether `hrp/SKILL.md` is managed
 * or user-customized, and live enabled/disabled plugin status.
 */
export function getHrpSkillStatusReport(opts?: {
  homeDir?: string;
  configPath?: string;
  plugins?: IndexedPluginSkillMeta[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): HrpSkillStatusReport {
  const homeDir = resolveSkillHome(opts?.homeDir);
  const bundle = renderHrpSkillBundle({ configPath: opts?.configPath, plugins: opts?.plugins });
  const cli = detectHrpCliBinary({ env: opts?.env, platform: opts?.platform, homeDir });

  const targets: HrpSkillTargetReport[] = ALL_SKILL_HARNESS_SPECS.map((spec) => {
    const rootDir = join(homeDir, spec.rootRel);
    const skillDir = join(homeDir, ...spec.skillsSegments);
    const path = join(skillDir, "SKILL.md");
    const detected = existsSync(rootDir);
    let installed = false;
    let managed = false;
    let custom = false;
    let upToDate = false;

    try {
      const status = inspectSkill(homeDir, skillDir, bundle, owned);
      const hasLegacy = status === "skipped" && hasManagedLegacyHrpSkill(homeDir, skillDir);
      installed = status !== "skipped" || hasLegacy;
      custom = status === "skipped_custom";
      managed = installed && !custom;
      upToDate = status === "unchanged" && isLegacyHrpSkillUpToDate(homeDir, skillDir);
    } catch {
      // Unreadable or non-file SKILL.md target is reported as not installed rather than crashing.
    }

    return {
      harness: spec.id,
      path,
      detected,
      installed,
      managed,
      custom,
      upToDate,
    };
  });

  const detectedTargets = targets.filter((t) => t.detected);
  const detectedCount = detectedTargets.length;
  const installedCount = targets.filter((t) => t.installed).length;
  const readyCount = detectedTargets.filter((t) => t.installed && t.managed && t.upToDate).length;
  const pendingCount =
    detectedCount === 0
      ? 1
      : detectedTargets.filter((t) => !t.custom && (!t.installed || !t.upToDate)).length;
  const allDetectedReady =
    detectedCount > 0 &&
    pendingCount === 0 &&
    (readyCount > 0 || detectedTargets.some((t) => t.custom));

  return {
    name: bundle.name,
    lines: bundle.lines,
    cliReachable: cli.reachable,
    ...(cli.cliPath ? { cliPath: cli.cliPath } : {}),
    ...(cli.legacyCliPath ? { legacyCliPath: cli.legacyCliPath } : {}),
    detectedCount,
    installedCount,
    readyCount,
    pendingCount,
    allDetectedReady,
    referenceFiles: bundle.referenceFiles,
    indexedPlugins: bundle.indexedPlugins,
    targets,
  };
}

function selectInstallHarnessSpecs(homeDir: string, harnessSpec?: string): SkillHarnessSpec[] {
  const raw = harnessSpec?.trim().toLowerCase();
  if (!raw) {
    const detected = ALL_SKILL_HARNESS_SPECS.filter((s) => existsSync(join(homeDir, s.rootRel)));
    return detected.length > 0 ? detected : [ALL_SKILL_HARNESS_SPECS[0]!];
  }
  if (raw === "all") return [...ALL_SKILL_HARNESS_SPECS];

  const byId = new Map(ALL_SKILL_HARNESS_SPECS.map((s) => [s.id, s]));
  const selected: SkillHarnessSpec[] = [];
  for (const token of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const hit = byId.get(token);
    if (!hit) {
      throw new Error(`unknown harness "${token}" (expected ${ALL_SKILL_HARNESS_SPECS.map((s) => s.id).join("|")}|all)`);
    }
    if (!selected.includes(hit)) selected.push(hit);
  }
  if (selected.length === 0) {
    throw new Error(`empty harness value (expected ${ALL_SKILL_HARNESS_SPECS.map((s) => s.id).join("|")}|all)`);
  }
  return selected;
}

/**
 * Explicitly installs or refreshes `hrp/SKILL.md` + `reference/*.md` across all detected
 * local coding-agent harnesses (defaulting to `agents` if none exist yet), while strictly
 * skipping any hand-written non-managed `SKILL.md` and isolating per-target I/O failures.
 */
export function installHrpSkillForDetectedHarnesses(opts?: {
  homeDir?: string;
  configPath?: string;
  harness?: string;
  plugins?: IndexedPluginSkillMeta[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): HrpSkillInstallResult {
  const homeDir = resolveSkillHome(opts?.homeDir);
  const selected = selectInstallHarnessSpecs(homeDir, opts?.harness);
  const bundle = renderHrpSkillBundle({ configPath: opts?.configPath, plugins: opts?.plugins });
  const targets: HrpSkillInstallTargetOutcome[] = [];

  for (const spec of selected) {
    const skillDir = join(homeDir, ...spec.skillsSegments);
    const path = join(skillDir, "SKILL.md");
    try {
      const status = syncSkill(homeDir, skillDir, bundle, owned, "install");
      try { syncLegacyDeprecatedHrpSkillIfPresent(homeDir, skillDir, "refresh"); } catch { /* isolate */ }
      if (status !== "skipped") targets.push({ harness: spec.id, path, status });
    } catch (err) {
      targets.push({
        harness: spec.id,
        path,
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const status = getHrpSkillStatusReport({
    homeDir,
    configPath: opts?.configPath,
    plugins: opts?.plugins,
    env: opts?.env,
    platform: opts?.platform,
  });

  return {
    ok: targets.every((t) => t.status !== "error"),
    name: bundle.name,
    lines: bundle.lines,
    installedCount: targets.filter((t) => t.status === "installed").length,
    updatedCount: targets.filter((t) => t.status === "updated").length,
    skippedCustomCount: targets.filter((t) => t.status === "skipped_custom").length,
    referenceFiles: bundle.referenceFiles,
    indexedPlugins: bundle.indexedPlugins,
    targets,
    status,
  };
}

/**
 * Removes managed `hrp/SKILL.md` + managed `reference/*.md` files across all recognized
 * harnesses while strictly preserving hand-written custom `SKILL.md` and non-managed user files.
 */
export function uninstallManagedHrpSkills(opts?: {
  homeDir?: string;
  harness?: string;
}): {
  name: string;
  removedCount: number;
  skippedCustomCount: number;
  targets: Array<{ harness: string; path: string; removed: boolean; skippedCustom: boolean }>;
} {
  const homeDir = resolveSkillHome(opts?.homeDir);
  const selected = opts?.harness
    ? selectInstallHarnessSpecs(homeDir, opts.harness)
    : [...ALL_SKILL_HARNESS_SPECS];
  const targets: Array<{ harness: string; path: string; removed: boolean; skippedCustom: boolean }> = [];

  for (const spec of selected) {
    const skillDir = join(homeDir, ...spec.skillsSegments);
    const path = join(skillDir, "SKILL.md");
    try {
      const primary = removeSkill(homeDir, skillDir, owned);
      let legacy = { removed: false, skippedCustom: false };
      try { legacy = removeLegacyManagedHrpSkillIfPresent(homeDir, skillDir); } catch { /* isolate */ }
      targets.push({ harness: spec.id, path, removed: primary.removed || legacy.removed, skippedCustom: primary.skippedCustom || (!primary.removed && legacy.skippedCustom) });
    } catch {
      targets.push({ harness: spec.id, path, removed: false, skippedCustom: false });
    }
  }

  return {
    name: HRP_SKILL_NAME,
    removedCount: targets.filter((t) => t.removed).length,
    skippedCustomCount: targets.filter((t) => t.skippedCustom).length,
    targets,
  };
}

/** Automatic sync owns generated indexes only. Explicit CLI installation stays separate. */
function syncManagedTargets(homeDir: string, bundle: HrpSkillBundle, provision: boolean) {
  const installedTargets: string[] = [];
  let updatedCount = 0;
  for (const spec of ALL_SKILL_HARNESS_SPECS) {
    const { rootDir, skillDir } = resolveSkillHarnessPaths(spec, homeDir);
    if (spec.id !== "agents" && !existsSync(rootDir)) continue;
    try {
      const migrateLegacy = !provision && !existsSync(join(skillDir, "SKILL.md")) && hasManagedLegacyHrpSkill(homeDir, skillDir);
      const status = syncSkill(homeDir, skillDir, bundle, owned, provision || migrateLegacy ? "install" : "refresh");
      let legacyUpdated = false;
      try { legacyUpdated = syncLegacyDeprecatedHrpSkillIfPresent(homeDir, skillDir, "refresh") === "updated"; } catch { /* isolate */ }
      if (status === "skipped" || status === "skipped_custom") continue;
      if (status !== "unchanged" || legacyUpdated) updatedCount++;
      installedTargets.push(spec.id);
    } catch {
      // One inaccessible harness must not prevent the others from seeing a plugin change.
    }
  }
  return { installedTargets, updatedCount };
}

export function canSyncSkillSettings(settings: LoadedClientConfig): boolean {
  return !settings.blank && !settings.problems.some((p) => p.level === "error");
}

/** A plugin toggle must not install a skill into a new harness. */
export function refreshInstalledHrpSkills(configPath: string): number {
  const settings = readClientConfig(configPath);
  if (!settings.exists || !canSyncSkillSettings(settings)) return 0;
  const bundle = renderHrpSkillBundle({ plugins: resolveIndexedPlugins({ settings }) });
  return syncManagedTargets(resolveSkillHome(), bundle, false).updatedCount;
}

/**
 * Experimental default-on auto-collaboration sync (`experimental.hrpAutoCollab = true`).
 * Keeps `syncHrpSkill()` strictly opt-in while allowing the desktop/hostd experimental
 * toggle to automatically provision and refresh the ultra-lightweight `hrp` Skill across
 * all detected CLI harnesses (`agents`, `claude`, `codex`, `gemini`, `dsh`, `omp`) without
 * injecting noisy prompt text into user chat bubbles.
 */
export function ensureExperimentalHrpCollabSkill(opts?: {
  homeDir?: string;
  configPath?: string;
  plugins?: IndexedPluginSkillMeta[];
}): {
  enabled: boolean;
  installedTargets: string[];
  updatedCount: number;
} {
  const settings = readClientConfig(opts?.configPath);
  if (!canSyncSkillSettings(settings) || settings.config.experimental?.hrpAutoCollab === false) {
    return { enabled: false, installedTargets: [], updatedCount: 0 };
  }

  const homeDir = resolveSkillHome(opts?.homeDir);
  const bundle = renderHrpSkillBundle({ plugins: resolveIndexedPlugins({ settings, plugins: opts?.plugins }) });
  return { enabled: true, ...syncManagedTargets(homeDir, bundle, true) };
}
