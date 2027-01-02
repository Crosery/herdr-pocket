import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type DragEvent as ReactDragEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Bot, Calendar, Check, ChevronDown, ChevronRight, Cloud, Columns2, FolderKanban, Laptop, ListFilter, LogOut, PanelLeft, Pencil, Plus, QrCode, Radio, Rows2, Search, Server, Settings, Sparkles, SquareArrowOutUpRight, Terminal, Trash2, Ungroup, Wifi, X } from "lucide-react";
import { buildSwarmHiveOverview, isManagedOfficialServerUrl, type Agent, type SubSession } from "@herdr-pocket/protocol";
import { isSavedOfficialServerProfile } from "../lib/serverProfiles";
import { StatusIndicatorGlyph } from "../components/StatusIndicator";
import { VendorIcon } from "../components/MascotAndVendor";
import { SidebarSwarmTree, SwarmHexIcon } from "../components/harnesses/SwarmHiveVisuals";
import {
  POCKET_SELECT_SUBAGENT_EVENT,
  fetchSwarmSubs,
  useSwarmSubs,
  type PocketSelectSubagentDetail,
} from "../components/harnesses/swarmSubsStore";
import { ProductBrandAvatar } from "../components/ProductBrandAvatar";
import { PocketButton, PocketInput, PocketModal, overlayStore, useToast } from "../components/PocketUI";
import { serverLabel } from "../components/Sidebar";
import { assetUrl, isH5Web } from "../lib/bridge";
import { useImeKeyGuard } from "../lib/composerKeys";
import { useClientConfig } from "../lib/config";
import { runOptimisticSpaceRename } from "../lib/optimisticSpaceState";
import { useLocalHostDeviceId } from "../lib/fonts";
import { isGuidedDemoDevice, isMockServer } from "../lib/mock";
import "../styles/space-close.css";
import "../styles/agent-error-visibility.css";
import { pingRelay, refreshHostSpaces, rpcCall, signOut } from "../lib/relay";
import { flushWorkspaceStateNow } from "../lib/workspacePersist";
import {
  describeSpaceCloseDialog, dismissSpaceCloseEntry, evaluateSpaceCloseTarget, findPendingSpaceCloseLock, findSpaceCloseEntry,
  isSpaceCloseConfirmDisabled, isSpaceCloseMenuBlocked, prepareSpaceCloseTarget, reconcileSpaceCloseEntries, retrySpaceClose, reverifySpaceClose, spaceCloseStore, startSpaceClose, type DesktopSpaceCloseTarget, type SpaceCloseEntry,
} from "./spaceCloseLifecycle";
import { isAgentHiddenBySpaceClose } from "./spaceCloseState";
import { agentSpace, allAgents, clampSidebarWidth, DEFAULT_SIDEBAR_WIDTH, liveStore, settingsStore, spacedTitle, updateSettings, type SidebarAgentGrouping, type SidebarStyleScheme } from "../lib/store";
import { setInteractiveResizeActive } from "./splitMotion";
import { isInScrollingSidebarBody, useSidebarScrollGuard } from "./sidebarScrollGuard";
import { useSidebarViewportFit } from "./sidebarViewportFit";
import { isDesktopUpdateBadgeVisible, updateStore } from "../lib/updates";
import { useVisibleTick } from "../lib/layout";
import { endPanelDrag, endSpaceDrag, endTabDrag, getActiveSpaceDrag, hasSpaceDrag, hasTabDrag, readSpaceDrag, readTabDrag, startPanelDrag, startSpaceDrag, subscribeSpaceDrag } from "../lib/fileDrag";
import { assistantStore } from "../lib/assistant";
import { FluidSegThumb } from "../components/FluidSegThumb";
import { assistantAvatarStore, isLiveAvatarActive, resolveCustomAvatarDataUrl, resolveSidebarAssistantAvatarSrc } from "../lib/assistantAvatarStore";
import { GROUP_RANK, hasWorkingSubagents, isOnlySubagentsWorking, lastChange, listGroup, readAgentErrorMeta, shortAgo, type ListGroup } from "./agentInfo";
import { pullHostDocNow } from "./herdrDocSync";
import { formatSidebarAgentRow } from "./sidebarAgentRow";
import {
  buildSidebarAgentSections,
  computeWorkspaceTopology,
  formatCompactDeviceBadge,
  formatTopologyBadge,
  getAgentPlacement,
  type AgentRowJoinRole,
  type AgentTopologyPlacement,
  type CompactDeviceBadge,
  type SidebarAgentItem,
} from "./sidebarTopology";
import { SPACE_ICON_PRESETS, SpaceTileIcon, setCustomSpaceIcon, spaceIconStore } from "./spaceIcon";
import {
  areSpacesSameDevice, combineSpacesIntoGroup, inferSpaceGroupVisual, moveSpaceIntoGroup, removeSpaceFromGroup,
  renameSpaceGroup, spaceGroupsStore, spaceKeyDeviceId, spaceKeyDisplayName, toggleSpaceGroupExpanded, ungroupSpaces,
  type SpaceGroup, type SpaceGroupVisualStyle,
} from "../lib/spaceGroupsStore";
import {
  activeTabIdForSpace, focusTabPane, focusedLeafOfTab, moveTabToSpace,
  openAgentTab, openSettingsFrame, openTasksPage, renameSpaceInShellStore, setActiveTab, setPalette,
  setSelectedSpace, setWorkbenchMode, shellStore, splitActivePaneWithContent, tabLeaves, tabSpaceKey,
} from "./shellStore";
import { selectIncompleteTasksCount } from "./standaloneTasksNav";
import { taskBoardStore } from "../lib/taskBoardStore";
import { shortcutText } from "./shortcuts";
import { SpatialHint } from "./useModifierHoldHints";
import { buildHostSpaces, spaceColorVars, type SidebarSpace } from "./spaceSync";
import { createSessionPrefetcher, MAX_BACKGROUND_CACHED_SESSIONS } from "../lib/sessionEventsCache";

const sidebarSessionPrefetcher = createSessionPrefetcher((deviceId, agentKey, limit) =>
  rpcCall(deviceId, "session.events", { agent: agentKey, limit }, 6_000),
);
// Keep speculative reads within the session count retained by memory-pressure cleanup.
const SIDEBAR_IDLE_PREWARM_LIMIT = MAX_BACKGROUND_CACHED_SESSIONS;
const SIDEBAR_IDLE_PREWARM_DELAY_MS = 280;

function scheduleSessionPrefetch(deviceId: string, agentKey: string, sessionKey: string | null | undefined): void {
  sidebarSessionPrefetcher.scheduleHover(deviceId, agentKey, sessionKey, 65);
}

const FOLD_KEY = "herdr-pocket-v3-folded";
const SPACES_RATIO_KEY = "herdr-pocket-v3-spaces-ratio";
const SPACE_HOST_SCOPE_KEY = "herdr-pocket-v3-space-host-scope";
const HIDE_EMPTY_SPACES_KEY = "herdr-pocket-v3-hide-empty-spaces";

function clampSpacesRatio(r: unknown): number | null {
  if (typeof r !== "number" || !Number.isFinite(r)) return null;
  return Math.max(0.18, Math.min(0.72, Number(r.toFixed(3))));
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || parsed === undefined) return fallback;
    return parsed as T;
  } catch {
    return fallback;
  }
}

function readStringArray(key: string): string[] {
  const parsed = readJson<unknown>(key, []);
  return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage off: the choice lasts for this session.
  }
}

export type ServerAccessMode = "official" | "lan" | "cloudflare" | "relay" | "demo" | "none";

export interface ServerModeInfo {
  mode: ServerAccessMode;
  label: string;
  shortLabel: string;
  description: string;
}

function parseServerEndpointSafe(raw: string): { host: string; searchAndHash: string } {
  const trimmed = raw.trim();
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  const candidate = hasScheme ? trimmed : `http://${trimmed}`;
  try {
    const u = new URL(candidate);
    const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
    return {
      host,
      searchAndHash: `${u.search}${u.hash}`.toLowerCase(),
    };
  } catch {
    const withoutScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
    const queryIdx = withoutScheme.search(/[?#]/);
    const searchAndHash = queryIdx >= 0 ? withoutScheme.slice(queryIdx).toLowerCase() : "";
    const authority = withoutScheme.split(/[/?#]/, 1)[0] ?? "";
    const hostPort = authority.includes("@") ? authority.slice(authority.lastIndexOf("@") + 1) : authority;
    let host = hostPort;
    if (host.startsWith("[")) {
      const end = host.indexOf("]");
      host = end > 0 ? host.slice(1, end) : host.slice(1);
    } else {
      const firstColon = host.indexOf(":");
      const lastColon = host.lastIndexOf(":");
      if (firstColon !== -1 && firstColon === lastColon) {
        host = host.slice(0, firstColon);
      }
    }
    return {
      host: host.replace(/\.+$/, "").toLowerCase(),
      searchAndHash,
    };
  }
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isPrivateIpv4Octets(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 127) return true; // Loopback 127.0.0.0/8
  if (a === 10) return true; // RFC1918 10.0.0.0/8
  if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
  if (a === 169 && b === 254) return true; // IPv4 link-local
  return false;
}

function isLanOrLocalHost(host: string): boolean {
  if (!host) return false;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1" ||
    host === "0.0.0.0" ||
    host === "::" ||
    host.endsWith(".local") ||
    host.endsWith(".lan") ||
    host.endsWith(".home.arpa")
  ) {
    return true;
  }
  const ipv4 = parseIpv4Octets(host);
  if (ipv4) return isPrivateIpv4Octets(ipv4);
  if (host.startsWith("::ffff:")) {
    const mapped = host.slice(7);
    const mappedDotted = parseIpv4Octets(mapped);
    if (mappedDotted) return isPrivateIpv4Octets(mappedDotted);
    const hexParts = mapped.split(":");
    if (hexParts.length === 2 && /^[0-9a-f]{1,4}$/i.test(hexParts[0]!) && /^[0-9a-f]{1,4}$/i.test(hexParts[1]!)) {
      const hi = parseInt(hexParts[0]!, 16);
      const lo = parseInt(hexParts[1]!, 16);
      return isPrivateIpv4Octets([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
    }
  }
  if (host.includes(":")) {
    const firstHextet = host.split(":", 1)[0] ?? "";
    if (/^(?:fc|fd)[0-9a-f]{2}$/i.test(firstHextet)) return true;
    if (/^fe[89ab][0-9a-f]$/i.test(firstHextet)) return true;
  }
  return false;
}

function isCloudflareTunnelHost(host: string, searchAndHash: string): boolean {
  if (
    host === "trycloudflare.com" ||
    host.endsWith(".trycloudflare.com") ||
    host === "cfargotunnel.com" ||
    host.endsWith(".cfargotunnel.com") ||
    host === "cloudflareaccess.com" ||
    host.endsWith(".cloudflareaccess.com") ||
    host.includes("cloudflare")
  ) {
    return true;
  }
  if (searchAndHash && /(?:cloudflare|cf-?tunnel)/i.test(searchAndHash)) {
    return true;
  }
  return false;
}

/** Classify the relay server URL into Official, LAN, Cloudflare Tunnel, Self-Hosted Relay, Demo, or Unconnected. */
export function classifyServerMode(server: string | null | undefined, officialUrlOverride?: string | null): ServerModeInfo {
  const raw = typeof server === "string" ? server.trim() : "";
  if (!raw) return { mode: "none", label: "未连接服务", shortLabel: "连接服务", description: "尚未连接中转或局域网服务" };
  if (isMockServer(raw)) return { mode: "demo", label: "演示模式", shortLabel: "演示模式", description: "本地演示环境，可随时切换为真实服务" };
  if (isManagedOfficialServerUrl(raw, officialUrlOverride) || isSavedOfficialServerProfile(raw)) {
    return { mode: "official", label: "官方节点", shortLabel: "官方节点", description: "Atmamis 官方托管高速节点，端到端加密，密钥仅留本机" };
  }
  const { host, searchAndHash } = parseServerEndpointSafe(raw);
  if (isCloudflareTunnelHost(host, searchAndHash)) return { mode: "cloudflare", label: "CF 隧道", shortLabel: "CF 隧道", description: "通过 Cloudflare Tunnel 穿透公网连接，无需路由器端口映射" };
  if (isLanOrLocalHost(host)) return { mode: "lan", label: "局域网服务", shortLabel: "局域网服务", description: "直连本机或局域网内的中继服务，低延迟零公网依赖" };
  return { mode: "relay", label: "自建云端中继", shortLabel: "云端中继", description: "独立公网中继服务器，支持跨网络多设备持续互联" };
}

/** Fixed compact device badge (`本机` / short remote host) for narrow sidebars and settings previews. */
export function SidebarDeviceChip({
  label,
  fullLabel,
  isLocal,
}: {
  label: string;
  fullLabel?: string;
  isLocal: boolean;
}) {
  return (
    <span className={`v3-dev-chip ${isLocal ? "is-local" : "is-remote"}`} title={fullLabel || label}>
      {isLocal ? <Laptop size={9.5} /> : <Server size={9.5} />}
      <span className="truncate">{label}</span>
    </span>
  );
}

/** Minimal geometric window/split glyph replacing opaque text codes in Scheme C (no emoji). */
export function SplitMatrixGlyph({ placement }: { placement: AgentTopologyPlacement }) {
  if (placement.isBackground) {
    return (
      <span className="v3-win-glyph is-bg" title="后台未打开标签页（点击自动打开）">
        <svg width="12" height="10" viewBox="0 0 12 10" aria-hidden="true">
          <rect x="1" y="1" width="10" height="8" rx="1.8" fill="none" stroke="currentColor" strokeWidth="1.2" strokeDasharray="2 1.5" />
        </svg>
        <span>后台</span>
      </span>
    );
  }
  if (!placement.isSplit || placement.paneCount <= 1) {
    const pageNum = placement.pageNumber;
    // Omit noisy single-page "1页" box on narrow sidebars; show sleek borderless page index only when page > 1.
    if (pageNum === null || pageNum <= 1) return null;
    return (
      <span className="v3-win-glyph is-page-subtle" title={`位于第 ${pageNum} 个独立标签页`}>
        <span>{pageNum}页</span>
      </span>
    );
  }
  if (placement.paneCount === 2) {
    const s1 = placement.paneIndex === 1;
    const s2 = placement.paneIndex === 2;
    return (
      <span className="v3-win-glyph is-split" title={`同窗口 2 分屏（第 ${placement.paneIndex}/2 格）`}>
        <svg width="14" height="10" viewBox="0 0 14 10" aria-hidden="true">
          <rect
            x="1"
            y="1"
            width="5.5"
            height="8"
            rx="1.1"
            fill={s1 ? "currentColor" : "none"}
            fillOpacity={s1 ? 0.88 : 0}
            stroke="currentColor"
            strokeWidth="1.1"
          />
          <rect
            x="7.5"
            y="1"
            width="5.5"
            height="8"
            rx="1.1"
            fill={s2 ? "currentColor" : "none"}
            fillOpacity={s2 ? 0.88 : 0}
            stroke="currentColor"
            strokeWidth="1.1"
          />
        </svg>
        <span>{placement.paneIndex}/2</span>
      </span>
    );
  }
  const leftOn = placement.paneIndex === 1;
  const midOn = placement.paneIndex > 1 && placement.paneIndex < placement.paneCount;
  const rightOn = placement.paneIndex >= placement.paneCount;
  return (
    <span className="v3-win-glyph is-split" title={`同窗口 ${placement.paneCount} 分屏（第 ${placement.paneIndex}/${placement.paneCount} 格）`}>
      <svg width="15" height="10" viewBox="0 0 15 10" aria-hidden="true">
        <rect
          x="1"
          y="1"
          width="3.5"
          height="8"
          rx="0.9"
          fill={leftOn ? "currentColor" : "none"}
          fillOpacity={leftOn ? 0.88 : 0}
          stroke="currentColor"
          strokeWidth="1"
        />
        <rect
          x="5.75"
          y="1"
          width="3.5"
          height="8"
          rx="0.9"
          fill={midOn ? "currentColor" : "none"}
          fillOpacity={midOn ? 0.88 : 0}
          stroke="currentColor"
          strokeWidth="1"
        />
        <rect
          x="10.5"
          y="1"
          width="3.5"
          height="8"
          rx="0.9"
          fill={rightOn ? "currentColor" : "none"}
          fillOpacity={rightOn ? 0.88 : 0}
          stroke="currentColor"
          strokeWidth="1"
        />
      </svg>
      <span>{placement.paneIndex}/{placement.paneCount}</span>
    </span>
  );
}

/** Status mark at the right of a row: error badge, spinner, 需要你 chip, done dot or idle ring. */
export function StatusMark({ group, compact = false, subagentOnly = false, errored = false }: { group: ListGroup; compact?: boolean; subagentOnly?: boolean; errored?: boolean }) {
  const kind = errored && group !== "offline" ? "error" : group;
  const label = kind === "working" ? (subagentOnly ? "子 Agent 运行中" : "运行中") : undefined;
  return <StatusIndicatorGlyph kind={kind} compact={compact} subagentOnly={subagentOnly} label={label} />;
}

const SidebarAgentRow = memo(function SidebarAgentRow({
  agent,
  group,
  primary,
  secondary,
  deviceChip,
  tooltipText,
  ageLabel,
  compactBlocked,
  collapsed,
  isFocusedAgent,
  isInSplit,
  showTopology,
  styleScheme,
  inCluster,
  placement,
  joinRole,
  splitPeerHover,
  onHoverSplit,
  onOpenAgent,
  onContextMenuAgent,
}: {
  agent: Agent;
  group: ListGroup;
  primary: string;
  secondary?: string | null;
  deviceChip?: CompactDeviceBadge | null;
  tooltipText: string;
  ageLabel: string;
  compactBlocked: boolean;
  collapsed: boolean;
  isFocusedAgent: boolean;
  isInSplit: boolean;
  showTopology: boolean;
  styleScheme: SidebarStyleScheme;
  inCluster?: boolean;
  placement?: AgentTopologyPlacement;
  joinRole: AgentRowJoinRole;
  splitPeerHover: boolean;
  onHoverSplit: (tabId: string | null) => void;
  onOpenAgent: (agent: Agent, mods: { altKey: boolean; shiftKey: boolean }) => void;
  onContextMenuAgent: (x: number, y: number, agent: Agent) => void;
}) {
  const showGlyph = !inCluster && showTopology && styleScheme === "c" && Boolean(placement);
  const rawBadge = !inCluster && showTopology && styleScheme !== "c" && placement ? formatTopologyBadge(placement) : null;
  // Omit noisy "1页" page pill on single-page non-split rows so space + device stay breathable at 220px.
  const badge =
    rawBadge && rawBadge.kind === "page" && (placement?.pageNumber ?? 1) <= 1 ? null : rawBadge;
  const subLabel = inCluster && showTopology && placement?.isSplit ? `分屏格 ${placement.paneIndex}/${placement.paneCount}` : secondary;
  const showDeviceChip = !inCluster && Boolean(deviceChip);
  const ports = agent.listeningPorts ?? [];
  const online = group !== "offline";
  const subWorking = online && hasWorkingSubagents(agent);
  const subagentOnly = online && isOnlySubagentsWorking(agent);
  const workingSubCount = agent.subagentsWorking ?? 0;
  const totalSubCount = Math.max(agent.subagents ?? 0, workingSubCount);
  const subagentTip = subagentOnly
    ? `主 Agent 当前${agent.status === "done" ? "已完成" : agent.status === "unknown" ? "非运行中" : "空闲"}，${workingSubCount}${totalSubCount > workingSubCount ? `/${totalSubCount}` : ""} 个子 Agent 运行中`
    : `${workingSubCount}${totalSubCount > workingSubCount ? `/${totalSubCount}` : ""} 个子 Agent 运行中`;
  const hasVisibleGlyph = Boolean(
    showGlyph &&
      placement &&
      (placement.isBackground || (placement.isSplit && placement.paneCount > 1) || (placement.pageNumber ?? 1) > 1),
  );
  const hasRow2 = Boolean(subLabel || showDeviceChip || badge || hasVisibleGlyph);
  const clientCfg = useClientConfig();
  const swarmHiveEnabled = clientCfg.experimental?.swarmHiveView !== false;
  const isAgyHarness =
    (agent.harness ?? "").trim().toLowerCase() === "antigravity" ||
    (agent.harness ?? "").trim().toLowerCase() === "agy";
  const errMeta = readAgentErrorMeta(agent);
  const showSwarmCluster = Boolean(online && isAgyHarness && totalSubCount > 0);
  const hasErrorNote = Boolean(online && (errMeta.errored ? errMeta.statusNote : errMeta.warningNote));
  const hasActivityRow = Boolean(subWorking || showSwarmCluster || (online && errMeta.subagentsFailed > 0) || ports.length > 0);
  const hasSubLine = hasRow2 || hasActivityRow || hasErrorNote;
  const [swarmOpen, setSwarmOpen] = useState(false);
  const swarmSubsEntry = useSwarmSubs(showSwarmCluster ? agent.key : undefined);
  const swarmOverview = useMemo(
    () =>
      showSwarmCluster
        ? buildSwarmHiveOverview(agent.harness, swarmSubsEntry.items, totalSubCount, { swarmWorkerCount: agent.swarmWorkers })
        : null,
    [agent.harness, agent.swarmWorkers, showSwarmCluster, swarmSubsEntry.items, totalSubCount],
  );
  const showAsSwarmHive = Boolean(swarmHiveEnabled && swarmOverview?.isSwarmHive);
  const hasMixedChildren = Boolean(
    swarmOverview?.hasMixedSubagents ||
      (typeof agent.swarmWorkers === "number" && agent.swarmWorkers > 0 && agent.swarmWorkers < totalSubCount),
  );
  const handleToggleSwarmTree = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const next = !swarmOpen;
    setSwarmOpen(next);
    if (next) {
      void fetchSwarmSubs(agent.deviceId, agent.key);
    }
  };
  const handleSelectSwarmWorker = (sub: SubSession, aside: boolean) => {
    onOpenAgent(agent, { altKey: false, shiftKey: false });
    const dispatch = () => {
      if (typeof window === "undefined") return;
      window.dispatchEvent(
        new CustomEvent<PocketSelectSubagentDetail>(POCKET_SELECT_SUBAGENT_EVENT, {
          detail: { agentKey: agent.key, sub, aside },
        }),
      );
    };
    dispatch();
    requestAnimationFrame(dispatch);
  };
  const handleOpenAllSwarmWorkers = () => {
    onOpenAgent(agent, { altKey: false, shiftKey: false });
    requestAnimationFrame(() => {
      if (typeof window === "undefined") return;
      window.dispatchEvent(
        new CustomEvent("pocket:open-runtime-inspector", {
          detail: { agentKey: agent.key, tab: "subs" },
        }),
      );
    });
  };
  const agentDormant = Boolean((agent as Agent & { dormant?: boolean }).dormant);
  const joinClass = showTopology && joinRole !== "single" ? ` ${joinRole}` : "";
  const splitPeerClass = showTopology && splitPeerHover ? " is-split-peer-hover" : "";
  const effectiveTooltip = agentDormant
    ? `${tooltipText ? `${tooltipText} · ` : ""}已休眠（点击自动唤醒，对话记录可直接查看）`
    : tooltipText;
  return (
    <div className="v3-agent-swarm-group">
    <div
      role="button"
      tabIndex={0}
      draggable
      data-tauri-drag-region="false"
      data-agent-key={agent.key}
      data-dormant={agentDormant ? "true" : "false"}
      className={`v3-row v3-agent${agentDormant ? " is-dormant" : ""}${hasSubLine && !collapsed ? " has-sub" : ""}${hasActivityRow && !collapsed ? " has-activity" : ""}${isFocusedAgent ? " selected" : isInSplit ? " in-split" : ""}${joinClass}${splitPeerClass}${group === "offline" ? " dim" : ""}`}
      title={effectiveTooltip}
      onMouseEnter={(e) => {
        if (isInScrollingSidebarBody(e.currentTarget)) return;
        if (showTopology && placement?.isSplit && placement.tabId) onHoverSplit(placement.tabId);
        if (online && !agent.isShell && agent.sessionKey) scheduleSessionPrefetch(agent.deviceId, agent.key, agent.sessionKey);
      }}
      onMouseLeave={(e) => {
        if (isInScrollingSidebarBody(e.currentTarget)) return;
        if (showTopology && placement?.isSplit && placement.tabId) onHoverSplit(null);
        sidebarSessionPrefetcher.cancelHover();
      }}
      onDragStart={(e) => startPanelDrag(e, { kind: "agent", agentKey: agent.key })}
      onDragEnd={() => endPanelDrag()}
      onClick={(e) => onOpenAgent(agent, { altKey: e.altKey, shiftKey: e.shiftKey })}
      onContextMenu={(e) => {
        if (collapsed) return;
        e.preventDefault();
        onContextMenuAgent(e.clientX, e.clientY, agent);
      }}
      onKeyDown={(e) =>
        (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onOpenAgent(agent, { altKey: false, shiftKey: false }))
      }
    >
      <VendorIcon harness={agent.harness} isShell={agent.isShell} size={16} />
      {collapsed ? (
        group === "blocked" ? <span className={`v3-corner ${errMeta.errored ? "errored" : "blocked"}`} aria-label={errMeta.errored ? "出错了" : "需要你"} /> : null
      ) : (
        <div className="v3-agent-body">
          <div className="v3-agent-top">
            <span className="v3-agent-title v3-row-label truncate">{primary}</span>
            <span className="v3-time">{ageLabel}</span>
            <StatusMark group={group} compact={errMeta.errored ? false : compactBlocked} subagentOnly={subagentOnly} errored={errMeta.errored} />
          </div>
          {hasRow2 ? (
            <div className="v3-agent-sub">
              <span className="v3-agent-sub-main">
                {subLabel ? (
                  <span className="v3-agent-space-group" title={subLabel}>
                    {showDeviceChip && deviceChip ? (
                      <span className="v3-agent-meta-sep" aria-hidden="true" />
                    ) : null}
                    <span className="v3-agent-space-name truncate">{subLabel}</span>
                  </span>
                ) : null}
                {showDeviceChip && deviceChip ? (
                  <span
                    className={`v3-dev-chip v3-dev-inline ${deviceChip.isLocal ? "is-local" : "is-remote"}`}
                    title={deviceChip.fullLabel || deviceChip.label}
                  >
                    {deviceChip.isLocal ? <Laptop size={9.5} aria-hidden /> : <Server size={9.5} aria-hidden />}
                    <span className="truncate">{deviceChip.label}</span>
                  </span>
                ) : null}
              </span>
              {hasVisibleGlyph || badge ? (
                <span className="v3-agent-sub-end">
                  {hasVisibleGlyph && placement ? (
                    <SplitMatrixGlyph placement={placement} />
                  ) : badge ? (
                    <span
                      className={`v3-topo-badge is-${badge.kind}`}
                      title={
                        badge.kind === "split" && placement
                          ? `与另外 ${placement.paneCount - 1} 个窗格在同一窗口分屏（第 ${placement.paneIndex}/${placement.paneCount} 屏）`
                          : badge.kind === "page" && placement
                            ? `位于该空间第 ${placement.pageNumber ?? 1} 个独立标签页`
                            : "尚未在主区打开标签页（点击自动打开）"
                      }
                    >
                      {badge.kind === "split" ? <Columns2 size={10} /> : null}
                      <span>{badge.label}</span>
                      {badge.slot ? <span className="v3-topo-slot">{badge.slot}</span> : null}
                    </span>
                  ) : null}
                </span>
              ) : null}
            </div>
          ) : null}
          {hasErrorNote ? (
            <div className={errMeta.errored ? "v3-agent-error-note" : "v3-agent-warn-note"} data-testid="sidebar-agent-error-note" title={errMeta.errored ? errMeta.statusNote : errMeta.warningNote}>
              <AlertTriangle size={10} style={{ flexShrink: 0 }} aria-hidden="true" />
              <span className="truncate">{errMeta.errored ? errMeta.statusNote : errMeta.warningNote}</span>
            </div>
          ) : null}
          {hasActivityRow ? (
            <div className="v3-agent-activity">
              {showSwarmCluster ? (
                <button
                  type="button"
                  draggable={false}
                  className={`v3-subagent-chip${showAsSwarmHive ? " is-swarm-hive" : ""}${swarmOpen ? " is-open" : ""}`}
                  data-testid="sidebar-swarm-toggle"
                  aria-expanded={swarmOpen}
                  title={
                    showAsSwarmHive
                      ? `${hasMixedChildren ? "工蜂群与子 Agent" : "Antigravity 工蜂群"}（${workingSubCount > 0 ? `${workingSubCount}/${totalSubCount} 作业` : `共 ${totalSubCount} 项`}）· 点击${swarmOpen ? "收起" : "展开"}列表`
                      : `子 Agent（${workingSubCount > 0 ? `${workingSubCount}/${totalSubCount} 运行中` : `共 ${totalSubCount} 个`}）· 点击${swarmOpen ? "收起" : "展开"}列表`
                  }
                  aria-label={showAsSwarmHive ? `展开或收起工蜂群列表（${totalSubCount}）` : `展开或收起子 Agent 列表（${totalSubCount}）`}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={handleToggleSwarmTree}
                >
                  {showAsSwarmHive ? <SwarmHexIcon size={10} /> : <Bot size={10} aria-hidden />}
                  <span className="mono num">
                    {workingSubCount > 0 ? `${workingSubCount}/${totalSubCount}` : totalSubCount}
                  </span>
                  {swarmOpen ? <ChevronDown size={9.5} aria-hidden /> : <ChevronRight size={9.5} aria-hidden />}
                </button>
              ) : subWorking ? (
                <span
                  className="v3-subagent-chip"
                  title={subagentTip}
                  aria-label={subagentTip}
                >
                  <Bot size={10} aria-hidden />
                  <span className="mono">{workingSubCount}</span>
                </span>
              ) : null}
              {online && errMeta.subagentsFailed > 0 ? (
                <span className="v3-swarm-failed-chip" data-testid="sidebar-swarm-failed-badge" title={errMeta.warningNote || `${errMeta.subagentsFailed} 个子代理失败`}>
                  <AlertTriangle size={9.5} aria-hidden="true" />
                  <span className="mono num">{errMeta.subagentsFailed} 失败</span>
                </span>
              ) : null}
              {ports.length > 0 ? (
                <span
                  className="v3-port-chip"
                  title={`监听端口 ${ports.map((p) => `:${p.port}`).join("、")}`}
                >
                  <Radio size={9.5} aria-hidden />
                  <span>:{ports[0]!.port}{ports.length > 1 ? ` +${ports.length - 1}` : ""}</span>
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
    </div>
    {!collapsed && showSwarmCluster && swarmOpen && swarmOverview ? (
      <SidebarSwarmTree
        overview={swarmOverview}
        items={swarmSubsEntry.items}
        loading={swarmSubsEntry.loading}
        totalCount={totalSubCount}
        onSelectWorker={handleSelectSwarmWorker}
        onOpenAll={handleOpenAllSwarmWorkers}
      />
    ) : null}
    </div>
  );
});

const SidebarSpaceRow = memo(function SidebarSpaceRow({
  space,
  machineName,
  machineOnline,
  collapsed,
  selected,
  showTopology,
  pageCount,
  splitPageCount,
  paneCount,
  drawerExpanded,
  isSplitPeerHover,
  spaceGroupsEnabled,
  inGroupId,
  isBeingDragged,
  closeEntry,
  onSelectSpace,
  onToggleDrawer,
  onContextMenuSpace,
  onDropTabToSpace,
  onCombineSpace,
}: {
  space: SidebarSpace;
  machineName: string;
  machineOnline: boolean;
  collapsed: boolean;
  selected: boolean;
  showTopology: boolean;
  pageCount: number;
  splitPageCount: number;
  paneCount: number;
  drawerExpanded: boolean;
  isSplitPeerHover: boolean;
  spaceGroupsEnabled?: boolean;
  inGroupId?: string;
  isBeingDragged?: boolean;
  closeEntry?: SpaceCloseEntry | null;
  onSelectSpace: (spaceId: string) => void;
  onToggleDrawer: (space: SidebarSpace) => void;
  onContextMenuSpace: (x: number, y: number, space: SidebarSpace) => void;
  onDropTabToSpace: (tabId: string, space: SidebarSpace) => void;
  onCombineSpace?: (sourceSpaceKey: string, targetSpaceKey: string) => void;
}) {
  const [tabDropOver, setTabDropOver] = useState(false);
  const [spaceDropOver, setSpaceDropOver] = useState(false);
  const label = space.name;
  const hasSplit = splitPageCount > 0;
  const hasPagesPill = showTopology && pageCount > 0;

  useEffect(() => {
    if (!tabDropOver && !spaceDropOver) return;
    const clear = () => {
      setTabDropOver(false);
      setSpaceDropOver(false);
    };
    window.addEventListener("dragend", clear, true);
    window.addEventListener("drop", clear, true);
    return () => {
      window.removeEventListener("dragend", clear, true);
      window.removeEventListener("drop", clear, true);
    };
  }, [tabDropOver, spaceDropOver]);

  const handleDragStart = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!spaceGroupsEnabled) return;
    startSpaceDrag(e, space.id, inGroupId ?? null);
  };

  const handleDragEnd = () => {
    endSpaceDrag();
  };

  const handleDragOver = (e: ReactDragEvent<HTMLDivElement>) => {
    if (spaceGroupsEnabled && hasSpaceDrag(e)) {
      const dragged = readSpaceDrag(e);
      if (dragged && (dragged.spaceKey === space.id || !areSpacesSameDevice(dragged.spaceKey, space.id))) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "move";
      if (!spaceDropOver) setSpaceDropOver(true);
      return;
    }
    if (!hasTabDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (!tabDropOver) setTabDropOver(true);
  };

  const handleDragLeave = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setTabDropOver(false);
      setSpaceDropOver(false);
    }
  };

  const handleDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    if (spaceGroupsEnabled && hasSpaceDrag(e)) {
      const dragged = readSpaceDrag(e);
      setSpaceDropOver(false);
      if (dragged && dragged.spaceKey !== space.id && areSpacesSameDevice(dragged.spaceKey, space.id)) {
        e.preventDefault();
        e.stopPropagation();
        endSpaceDrag();
        onCombineSpace?.(dragged.spaceKey, space.id);
      }
      return;
    }
    if (!hasTabDrag(e)) return;
    const tabId = readTabDrag(e);
    setTabDropOver(false);
    if (!tabId) return;
    e.preventDefault();
    e.stopPropagation();
    endTabDrag();
    onDropTabToSpace(tabId, space);
  };

  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      draggable={Boolean(spaceGroupsEnabled && !collapsed)}
      className={`v3-row v3-space${space.count === 0 ? " empty" : ""}${selected ? " selected" : ""}${isSplitPeerHover ? " is-split-peer-hover" : ""}${tabDropOver ? " is-tab-drop-over" : ""}${spaceDropOver ? " is-space-merge-over" : ""}${inGroupId ? " is-in-group" : ""}${isBeingDragged ? " is-space-dragging" : ""}`}
      title={collapsed ? `${machineName} · ${label}` : space.folder || undefined}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onClick={(e) => {
        if ((e.target as HTMLElement | null)?.closest("button")) return;
        onSelectSpace(space.id);
      }}
      onContextMenu={(e) => {
        if (!machineOnline || collapsed) return;
        e.preventDefault();
        onContextMenuSpace(e.clientX, e.clientY, space);
      }}
      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onSelectSpace(space.id))}
    >
      <SpaceTileIcon
        spaceKey={space.id}
        name={label}
        folder={space.folder}
        isWorktree={space.isWorktree}
        color={space.color}
        selected={selected}
        blocked={space.blocked > 0}
        size="sm"
      />
      {collapsed ? null : (
        <>
          <span className="v3-row-label truncate">{label}</span>
          {spaceDropOver ? (
            <span className="v3-space-drop-pill">{inGroupId ? "放入文件夹" : "合并为文件夹"}</span>
          ) : null}
          <div className="v3-space-meta">
            {closeEntry && closeEntry.phase !== "closing" ? (
              <span
                className={`v3-space-close-pill${closeEntry.phase === "failed" || closeEntry.verifiedPresent ? " is-error" : " is-unverified"}`}
                title={closeEntry.message}
              >
                {closeEntry.phase === "unverified" ? (closeEntry.verifiedPresent ? "未关闭" : "待核实") : closeEntry.nonRetryable ? "已拒绝" : "关闭失败"}
              </span>
            ) : null}
            {hasPagesPill ? (
              <button
                type="button"
                className={`v3-space-pages-pill${drawerExpanded ? " open" : ""}${hasSplit ? " has-split" : ""}${isSplitPeerHover ? " is-peer-hover" : ""}`}
                aria-expanded={drawerExpanded}
                aria-label={`${label} 共有 ${pageCount} 个工作页${hasSplit ? `，含 ${splitPageCount} 个分屏` : ""}，点击展开或切换`}
                title={`${pageCount} 页${paneCount > pageCount ? ` · ${paneCount} 个窗格` : ""}（点击展开标签页与分屏快捷跳转）`}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleDrawer(space);
                }}
              >
                {hasSplit ? <Columns2 size={10} /> : null}
                <span>
                  {pageCount}
                  <span className="v3-space-pages-unit">页</span>
                </span>
                <ChevronDown size={10} className="v3-pill-caret" />
              </button>
            ) : null}
            <span className={`v3-count${hasPagesPill ? " is-secondary" : ""}`}>{space.count}</span>
            {space.count === 0 ? (
              <StatusIndicatorGlyph kind="idle" label="暂无运行中 Agent" />
            ) : space.blocked > 0 ? (
              <span
                className="v3-space-need-badge"
                title={`有 ${space.blocked} 个 Agent 需要你处理`}
                aria-label={`有 ${space.blocked} 个 Agent 需要你处理`}
              >
                {space.blocked}
              </span>
            ) : (
              <StatusMark group={space.best} compact />
            )}
          </div>
        </>
      )}
    </div>
  );
});

export const ShellSidebar = memo(function ShellSidebar({
  collapsed,
  canToggle,
  onToggle,
  onConnectRelay,
  onPairPhone,
  onNewAgent,
  onNewSpace,
  onNewTerminal,
}: {
  collapsed: boolean;
  canToggle: boolean;
  onToggle: () => void;
  onConnectRelay: () => void;
  onPairPhone: () => void;
  onNewAgent: (host: string | null, space: string | null) => void;
  onNewSpace: (host: string | null) => void;
  onNewTerminal: (host: string | null, space: string | null) => void;
}) {
  const agentsMap = liveStore.use((s) => s.agents);
  const devices = liveStore.use((s) => s.devices);
  const spacesMap = liveStore.use((s) => s.spaces);
  const link = liveStore.use((s) => s.link);
  const server = settingsStore.use((s) => s.server);
  const showShells = settingsStore.use((s) => s.showShells);
  const rawLocalHostId = useLocalHostDeviceId();
  const localHostId = rawLocalHostId ?? (isMockServer(server) ? "dev-mac" : null);
  const tabs = shellStore.use((s) => s.tabs);
  const rawActive = shellStore.use((s) => s.active);
  const spaceSel = shellStore.use((s) => s.selectedSpace);
  const activeBySpace = shellStore.use((s) => s.activeBySpace);
  const allByKey = useMemo(() => {
    const m = new Map<string, Agent>();
    for (const list of Object.values(agentsMap)) if (Array.isArray(list)) for (const a of list) if (a?.key) m.set(a.key, a);
    return m;
  }, [agentsMap]);
  // Proactively idle-warm `sessionEventsCache` for the top visible non-shell sidebar agents so even
  // the very first click on an unopened agent paints ChatUI synchronously on Frame 0 (<1ms).
  useEffect(() => {
    const candidates = [...allByKey.values()]
      .filter((a) => !a.isShell && Boolean(a.sessionKey) && devices[a.deviceId]?.online !== false)
      .sort((a, b) => {
        const ra = GROUP_RANK[listGroup(a, devices)];
        const rb = GROUP_RANK[listGroup(b, devices)];
        if (ra !== rb) return ra - rb;
        return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
      })
      .slice(0, SIDEBAR_IDLE_PREWARM_LIMIT);
    if (candidates.length === 0) return;
    let alive = true;
    const warm = () => {
      if (!alive) return;
      for (const a of candidates) {
        void sidebarSessionPrefetcher.prefetch(a.deviceId, a.key, a.sessionKey);
      }
    };
    const timer = window.setTimeout(warm, SIDEBAR_IDLE_PREWARM_DELAY_MS);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [allByKey, devices]);
  const activeTab = useMemo(() => {
    const id = activeTabIdForSpace(
      { tabs, active: rawActive, selectedSpace: spaceSel, activeBySpace },
      (k) => allByKey.get(k),
      spacesMap,
    );
    return id ? (tabs.find((t) => t.id === id) ?? null) : null;
  }, [activeBySpace, allByKey, rawActive, spaceSel, spacesMap, tabs]);
  const updateReady = updateStore.use((s) => !isH5Web() && isDesktopUpdateBadgeVisible(s));
  useVisibleTick(30_000); // re-render so the ages move
  const now = Date.now();

  const [folded, setFolded] = useState<string[]>(() => readStringArray(FOLD_KEY));
  const [spaceHostScope, setSpaceHostScope] = useState<string | null>(() => {
    const saved = readJson<unknown>(SPACE_HOST_SCOPE_KEY, null);
    return typeof saved === "string" && saved.trim() ? saved : null;
  });
  const [hideEmptySpaces, setHideEmptySpaces] = useState<boolean>(() => Boolean(readJson<unknown>(HIDE_EMPTY_SPACES_KEY, false)));
  const [spaceQuery, setSpaceQuery] = useState("");
  const [spaceFilterMenu, setSpaceFilterMenu] = useState<{ x: number; y: number } | null>(null);
  const grouping = settingsStore.use((s) => s.sidebarAgentGrouping);
  const styleScheme = settingsStore.use((s) => s.sidebarStyleScheme);
  const showTopology = settingsStore.use((s) => s.showSidebarTopology);
  const [expandedSpaceDrawers, setExpandedSpaceDrawers] = useState<string[]>([]);
  const [hoveredSplitTabId, setHoveredSplitTabId] = useState<string | null>(null);
  const onSidebarScrollStart = useCallback(() => { setHoveredSplitTabId((prev) => (prev === null ? prev : null)); sidebarSessionPrefetcher.cancelHover(); }, []);
  const agentsScrollGuard = useSidebarScrollGuard(undefined, onSidebarScrollStart);
  const spacesScrollGuard = useSidebarScrollGuard(undefined, onSidebarScrollStart);
  const handleHoverSplit = useCallback((tabId: string | null) => {
    if (!agentsScrollGuard.isScrolling()) setHoveredSplitTabId((prev) => (prev === tabId ? prev : tabId));
  }, [agentsScrollGuard]);
  const [deleteSpaceTarget, setDeleteSpaceTarget] = useState<DesktopSpaceCloseTarget | null>(null);
  const spaceCloseEntries = spaceCloseStore.use((s) => s.entries);
  const [renameSpaceTarget, setRenameSpaceTarget] = useState<SidebarSpace | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameGroupTarget, setRenameGroupTarget] = useState<SpaceGroup | null>(null);
  const renameSpaceIme = useImeKeyGuard();
  const renameGroupIme = useImeKeyGuard();
  const [renameGroupDraft, setRenameGroupDraft] = useState("");
  const [renameGroupStyle, setRenameGroupStyle] = useState<SpaceGroupVisualStyle>("stack");
  const spaceGroupsEnabled = useClientConfig().experimental?.spaceGroups !== false;
  const spaceGroups = spaceGroupsStore.use((s) => s.groups);
  const workbenchMode = shellStore.use((s) => s.workbenchMode);
  const openTasksCount = taskBoardStore.use(selectIncompleteTasksCount);
  const assistantUnread = assistantStore.use((s) => s.unread);
  const assistantPendingActions = assistantStore.use((s) =>
    s.items.reduce((count, item) => count + (item.action?.state === "pending" ? 1 : 0), 0),
  );
  const assistantAttentionCount = assistantUnread + assistantPendingActions;
  const assistantAvatarId = assistantAvatarStore.use((s) => s.avatarId);
  const assistantCustomAvatars = assistantAvatarStore.use((s) => s.customAvatars);
  const liveAvatarDiyEnabled = assistantAvatarStore.use((s) => s.liveAvatarDiyEnabled);
  const liveAvatarRig = assistantAvatarStore.use((s) => s.liveAvatarRig);
  const liveAvatarSnapshotDataUrl = assistantAvatarStore.use((s) => s.liveAvatarSnapshotDataUrl);
  const sidebarAssistantAvatarSrc = useMemo(() => {
    const customUrl = assistantAvatarId.startsWith("custom:")
      ? (assistantCustomAvatars.find((c) => c.id === assistantAvatarId)?.dataUrl ?? resolveCustomAvatarDataUrl(assistantAvatarId))
      : null;
    return resolveSidebarAssistantAvatarSrc(assistantAvatarId, assetUrl, customUrl);
  }, [assistantAvatarId, assistantCustomAvatars, liveAvatarDiyEnabled, liveAvatarRig, liveAvatarSnapshotDataUrl]);
  const activeSpaceDrag = useSyncExternalStore(subscribeSpaceDrag, getActiveSpaceDrag, () => null);
  const [folderDropOverId, setFolderDropOverId] = useState<string | null>(null);
  const [dragOutOverMachineId, setDragOutOverMachineId] = useState<string | null>(null);
  const [spaceMenu, setSpaceMenu] = useState<{ x: number; y: number; space: SidebarSpace } | null>(null);
  const [agentMenu, setAgentMenu] = useState<{ x: number; y: number; agent: Agent } | null>(null);
  const [hoverFreeze, setHoverFreeze] = useState(false);
  const [spacesRatio, setSpacesRatio] = useState<number | null>(() => clampSpacesRatio(readJson<unknown>(SPACES_RATIO_KEY, null)));
  const [spacesResizing, setSpacesResizing] = useState(false);
  const [sidebarResizing, setSidebarResizing] = useState(false);
  const sidebarWidth = settingsStore.use((s) => s.sidebarWidth);
  const sidebarRef = useRef<HTMLElement | null>(null);
  const listsRef = useRef<HTMLDivElement | null>(null);
  const spacesBlockRef = useRef<HTMLElement | null>(null);
  const frozenOrderRef = useRef<Map<string, string[]>>(new Map());
  const stableGroupOrderRef = useRef<Map<string, string[]>>(new Map());
  const customSpaceIcons = spaceIconStore.use((m) => m);
  const toast = useToast();
  const allByKeyRef = useRef(allByKey);
  allByKeyRef.current = allByKey;
  const spacesMapRef = useRef(spacesMap);
  spacesMapRef.current = spacesMap;
  const handleSelectSpace = useCallback((next: string | null) => {
    setSelectedSpace(next, (k) => allByKeyRef.current.get(k), spacesMapRef.current);
  }, []);
  const handleOpenAgent = useCallback((a: Agent, mods: { altKey: boolean; shiftKey: boolean }) => {
    if (isAgentHiddenBySpaceClose(a, liveStore.get().spaces[a.deviceId])) return;
    setWorkbenchMode("work");
    const isDormant = Boolean((a as Agent & { dormant?: boolean }).dormant);
    const dormantChatMode = isDormant && !a.isShell ? "chat" : undefined;
    if (mods.altKey) {
      splitActivePaneWithContent(mods.shiftKey ? "down" : "right", {
        kind: "agent",
        agentKey: a.key,
        ...(a.isShell ? { mode: "term" } : dormantChatMode ? { mode: dormantChatMode } : {}),
      });
      return;
    }
    openAgentTab(a.key, dormantChatMode);
  }, []);
  const handleAgentContextMenu = useCallback((x: number, y: number, a: Agent) => {
    setSpaceMenu(null);
    setAgentMenu({ x, y, agent: a });
  }, []);
  const handleSpaceContextMenu = useCallback((x: number, y: number, space: SidebarSpace) => {
    setAgentMenu(null);
    setSpaceMenu({ x, y, space });
  }, []);
  const lookupSpaceName = useCallback((key: string) => {
    const devPrefix = spaceKeyDeviceId(key);
    const displayTail = spaceKeyDisplayName(key);
    for (const [devId, list] of Object.entries(spacesMapRef.current)) {
      const hit = list.find(
        (sp) =>
          `${devId}\u0000${sp.name}` === key ||
          `${devId}\u0000${sp.id}` === key ||
          `${devId}/${sp.id}` === key ||
          sp.id === key ||
          (devPrefix === devId && (sp.name === displayTail || sp.id === displayTail)),
      );
      if (hit) return hit.name;
    }
    return displayTail || key;
  }, []);
  const handleCombineSpaces = useCallback(
    (sourceKey: string, targetKey: string) => {
      const grp = combineSpacesIntoGroup(sourceKey, targetKey, lookupSpaceName);
      if (grp) {
        toast(`已组合空间文件夹：${grp.name}（双击可改名）`);
      }
    },
    [lookupSpaceName, toast],
  );
  const handleMoveSpaceToFolder = useCallback(
    (sourceKey: string, targetGroupId: string) => {
      const grp = moveSpaceIntoGroup(sourceKey, targetGroupId, lookupSpaceName);
      if (grp) {
        toast(`已放入文件夹「${grp.name}」`);
      }
    },
    [lookupSpaceName, toast],
  );
  const handleExtractSpaceFromFolder = useCallback(
    (groupId: string, spaceKey: string) => {
      removeSpaceFromGroup(groupId, spaceKey, lookupSpaceName);
      toast(`已将「${lookupSpaceName(spaceKey)}」移出文件夹`);
    },
    [lookupSpaceName, toast],
  );
  const handleDropTabToSpace = useCallback(
    (tabId: string, space: SidebarSpace) => {
      const tab = shellStore.get().tabs.find((t) => t.id === tabId);
      if (!tab) return;
      if (tab.kind === "agent" && !tab.split) {
        toast("Agent 归属其终端空间，可拖动浏览器或文件标签移至其他空间");
        return;
      }
      moveTabToSpace(tabId, space.id);
      toast(`已移至空间「${space.name}」`);
    },
    [toast],
  );

  useEffect(() => {
    if (!agentMenu && !spaceMenu && !spaceFilterMenu) return;
    const off = () => {
      setAgentMenu(null);
      setSpaceMenu(null);
      setSpaceFilterMenu(null);
    };
    const esc = (ev: KeyboardEvent) => ev.key === "Escape" && off();
    window.addEventListener("pointerdown", off);
    window.addEventListener("blur", off);
    window.addEventListener("keydown", esc);
    overlayStore.set((p) => ({ open: p.open + 1 }));
    return () => {
      window.removeEventListener("pointerdown", off);
      window.removeEventListener("blur", off);
      window.removeEventListener("keydown", esc);
      overlayStore.set((p) => ({ open: Math.max(0, p.open - 1) }));
    };
  }, [agentMenu, spaceFilterMenu, spaceMenu]);

  const confirmRenameSpace = () => {
    const target = renameSpaceTarget;
    if (!target || !target.spaceId) return;
    setRenameSpaceTarget(null);
    runOptimisticSpaceRename({
      target: { deviceId: target.deviceId, spaceId: target.spaceId, name: target.name, folder: target.folder },
      draft: renameDraft,
      renameInShellStore: renameSpaceInShellStore,
      sendRenameRpc: (hostId, spaceId, name) =>
        rpcCall(hostId, "herdr.command", { command: "space.rename", args: { id: spaceId, name } }),
      onAfterSuccess: (hostId) => {
        void pullHostDocNow(hostId);
        refreshHostSpaces(hostId);
      },
      onToast: toast,
    });
  };

  useEffect(() => {
    reconcileSpaceCloseEntries(spacesMap, agentsMap);
  }, [spacesMap, agentsMap]);

  const confirmDeleteSpace = () => {
    const target = deleteSpaceTarget;
    if (!target) return;
    const verdict = evaluateSpaceCloseTarget(target, spacesMap, agentsMap, tabs);
    if (verdict.status === "grew" && verdict.updatedTarget) { setDeleteSpaceTarget(verdict.updatedTarget); toast(`空间「${target.name || "空间"}」当前已有 ${verdict.totalCount} 个运行中的终端或会话，请再次确认后再关闭`, true); return; }
    if (verdict.status !== "ready") { setDeleteSpaceTarget(null); if (verdict.reason) toast(verdict.reason, true); return; }
    setDeleteSpaceTarget(null);
    setAgentMenu(null);
    void startSpaceClose({ target: verdict.updatedTarget ?? target, allByKey, toast });
  };

  const toggleFold = (id: string) => {
    const next = folded.includes(id) ? folded.filter((x) => x !== id) : [...folded, id];
    setFolded(next);
    writeJson(FOLD_KEY, next);
  };
  const setGrouping = useCallback((v: SidebarAgentGrouping) => {
    stableGroupOrderRef.current.clear();
    frozenOrderRef.current.clear();
    updateSettings({ sidebarAgentGrouping: v });
  }, []);
  const toggleSpaceDrawer = useCallback(
    (space: SidebarSpace, hasLocalPages: boolean) => {
      if (!hasLocalPages) {
        setSelectedSpace(space.id, (k) => allByKeyRef.current.get(k), spacesMapRef.current);
        void pullHostDocNow(space.deviceId);
        return;
      }
      setExpandedSpaceDrawers((prev) =>
        prev.includes(space.id) ? prev.filter((x) => x !== space.id) : [...prev, space.id],
      );
    },
    [],
  );
  const handleJumpToPage = useCallback((tabId: string, paneId?: string | null) => {
    setActiveTab(tabId, { trigger: "click" });
    if (paneId) focusTabPane(tabId, paneId);
  }, []);

  const agents = useMemo(() => allAgents(agentsMap).filter((a) => (showShells || !a.isShell) && !isAgentHiddenBySpaceClose(a, liveStore.get().spaces[a.deviceId])), [agentsMap, showShells, spaceCloseStore.get().entries, liveStore.get().spaces]);

  // 空间: one block per computer (local/online first), spaces in exact Herdr App order with colors & 0-agent spaces.
  const machines = useMemo(() => {
    const ids = new Set<string>([...Object.values(devices).filter((d) => d.kind === "host").map((d) => d.id), ...agents.map((a) => a.deviceId)]);
    return [...ids]
      .map((id) => {
        const dev = devices[id];
        const spaces = buildHostSpaces(id, spacesMap[id], agents, devices);
        let blockedCount = 0;
        let workingCount = 0;
        for (const a of agents) {
          if (a.deviceId !== id) continue;
          const g = listGroup(a, devices);
          if (g === "blocked") blockedCount += 1;
          else if (g === "working") workingCount += 1;
        }
        return {
          id,
          name: dev?.name ?? id,
          online: dev?.online ?? false,
          isLocal: Boolean(localHostId && id === localHostId),
          spaces,
          count: spaces.reduce((n, s) => n + s.count, 0),
          blockedCount,
          workingCount,
        };
      })
      .sort((x, y) => Number(y.isLocal) - Number(x.isLocal) || Number(y.online) - Number(x.online) || x.name.localeCompare(y.name));
  }, [agents, devices, localHostId, spaceCloseEntries, spacesMap]);

  const effectiveHostScope = spaceHostScope && machines.some((m) => m.id === spaceHostScope) ? spaceHostScope : null;
  const trimmedSpaceQuery = spaceQuery.trim().toLowerCase();
  const visibleMachines = useMemo(() => {
    return machines
      .filter((m) => !effectiveHostScope || m.id === effectiveHostScope)
      .map((m) => {
        const nextSpaces = m.spaces.filter((s) => {
          if (hideEmptySpaces && s.count === 0 && s.id !== spaceSel) return false;
          if (!trimmedSpaceQuery) return true;
          return (
            s.name.toLowerCase().includes(trimmedSpaceQuery) ||
            m.name.toLowerCase().includes(trimmedSpaceQuery) ||
            (s.folder ?? "").toLowerCase().includes(trimmedSpaceQuery)
          );
        });
        return { ...m, spaces: nextSpaces };
      })
      .filter((m) => (!hideEmptySpaces && !trimmedSpaceQuery) || m.spaces.length > 0 || m.id === effectiveHostScope);
  }, [effectiveHostScope, hideEmptySpaces, machines, spaceSel, trimmedSpaceQuery]);

  const selected = spaceSel && machines.some((m) => m.spaces.some((s) => s.id === spaceSel)) ? spaceSel : null;
  const totalSpaces = useMemo(() => machines.reduce((n, m) => n + m.spaces.length, 0), [machines]);
  const hasSpaceFilter = Boolean(effectiveHostScope || hideEmptySpaces || trimmedSpaceQuery);
  const activeSpaceFilterCount =
    (effectiveHostScope ? 1 : 0) + (hideEmptySpaces ? 1 : 0) + (trimmedSpaceQuery ? 1 : 0);
  const allMachinesFolded = machines.length > 1 && machines.every((m) => folded.includes(m.id));
  const toggleAllMachinesFold = () => {
    const ids = machines.map((m) => m.id);
    const next = allMachinesFolded
      ? folded.filter((x) => !ids.includes(x))
      : [...new Set([...folded, ...ids])];
    setFolded(next);
    writeJson(FOLD_KEY, next);
  };
  const updateHostScope = (next: string | null) => {
    setSpaceHostScope(next);
    writeJson(SPACE_HOST_SCOPE_KEY, next);
  };
  const updateHideEmptySpaces = (next: boolean) => {
    setHideEmptySpaces(next);
    writeJson(HIDE_EMPTY_SPACES_KEY, next);
  };
  const clearSpaceFilters = () => {
    updateHostScope(null);
    updateHideEmptySpaces(false);
    setSpaceQuery("");
  };
  // Agent list stays global across all Spaces & computers like Herdr.app; clicking any Agent switches Spaces automatically.
  const inScope = agents;
  const primaryMachineId = localHostId || machines[0]?.id || null;

  const workspaceTopology = useMemo(
    () =>
      computeWorkspaceTopology(
        tabs,
        activeTab?.id ?? null,
        (k) => allByKey.get(k),
        spacesMap,
        inScope,
      ),
    [activeTab?.id, allByKey, inScope, spacesMap, tabs],
  );

  const sections = useMemo(() => {
    const nextSections = buildSidebarAgentSections({
      agents: inScope,
      devices,
      topology: workspaceTopology,
      spacesMap,
      selectedSpace: selected,
      grouping,
      scheme: styleScheme,
      localHostId,
      hoverFreeze,
      previousOrder: hoverFreeze ? frozenOrderRef.current : undefined,
    });
    if (!hoverFreeze && grouping === "status") {
      const nextMap = new Map<string, string[]>();
      for (const s of nextSections) {
        nextMap.set(s.groupKey, s.items.map((it) => it.agent.key));
      }
      frozenOrderRef.current = nextMap;
      stableGroupOrderRef.current = nextMap;
    }
    return nextSections;
  }, [devices, grouping, hoverFreeze, inScope, localHostId, selected, spacesMap, styleScheme, workspaceTopology]);

  const agentMetaByKey = useMemo(() => {
    const out = new Map<
      string,
      {
        group: ListGroup;
        primary: string;
        spaceSecondary: string | null;
        deviceBadge: CompactDeviceBadge;
        collapsedTip: string;
        expandedTip: string;
      }
    >();
    for (const a of inScope) {
      const g = listGroup(a, devices);
      const label = spacedTitle(a);
      const { primary, secondary: rowSpace } = formatSidebarAgentRow(a, { showMachine: false });
      const placement = getAgentPlacement(a, workspaceTopology, spacesMap);
      const devBadge = formatCompactDeviceBadge(a.deviceId, devices, localHostId);
      const spaceSecondary = rowSpace || placement.spaceName || null;
      const badge = showTopology ? formatTopologyBadge(placement) : null;
      const topoNote = badge
        ? placement.isBackground
          ? " · 后台未打开标签"
          : placement.isSplit
            ? ` · ${badge.label} (${badge.slot})`
            : ` · ${badge.label}`
        : "";
      const subNote = g !== "offline" && hasWorkingSubagents(a) ? ` · 子 Agent ${a.subagentsWorking} 运行中` : "";
      const fullWhere = [devBadge.fullLabel, spaceSecondary].filter(Boolean).join(" · ");
      out.set(a.key, {
        group: g,
        primary,
        spaceSecondary,
        deviceBadge: devBadge,
        collapsedTip: `${devBadge.fullLabel} · ${label}${subNote}${topoNote}`,
        expandedTip: `${primary}${fullWhere ? ` — ${fullWhere}` : ""}${subNote}${topoNote}`,
      });
    }
    return out;
  }, [devices, inScope, localHostId, showTopology, spacesMap, workspaceTopology]);

  const focusedContent = activeTab ? focusedLeafOfTab(activeTab).content : null;
  const activeAgentKey = focusedContent?.kind === "agent" ? focusedContent.agentKey : null;
  const activeSplitAgentKeys = useMemo(() => {
    const out = new Set<string>();
    if (!activeTab) return out;
    for (const leaf of tabLeaves(activeTab)) {
      if (leaf.content.kind === "agent") out.add(leaf.content.agentKey);
    }
    return out;
  }, [activeTab]);
  const {
    spacesBodyRef, agentsBlockRef, agentsBodyRef, spacesScrollHandlers, agentsScrollHandlers,
  } = useSidebarViewportFit({
    listsRef, spacesBlockRef, spacesScrollGuard, agentsScrollGuard, collapsed,
    hasManualSpacesRatio: spacesRatio !== null, workbenchMode, activeAgentKey,
    layoutKey: `${machines.length}:${totalSpaces}:${inScope.length}:${grouping}:${folded.length}:${activeSpaceFilterCount}:${spaceQuery}`,
  });
  const connected = Boolean(server) && link === "online";
  const demo = isMockServer(server);
  const realServer = Boolean(server && !demo);
  const serverModeInfo = useMemo(() => classifyServerMode(server), [server]);
  const onlineHostCount = useMemo(() => Object.values(devices).filter(d => d.kind === "host" && d.online).length, [devices]);
  const guidedDemo = settingsStore.use(s => isMockServer(s.server) && isGuidedDemoDevice(s.deviceId));
  const serverRowLabel = guidedDemo ? "退出演示" : !server ? "连接服务"
    : demo ? "演示模式 · 连接服务" : serverModeInfo.shortLabel;
  const serverRowTitle = guidedDemo ? "退出本地演示，返回欢迎页" : serverModeInfo.label +
    (realServer ? " · " + serverLabel(server) : "") + (collapsed ? "" : "（点击查看电脑与中继）");
  const notice =
    !server ? { text: "还没连接中转服务器", action: "连接", run: onConnectRelay }
    : link === "offline" ? { text: "和服务器断开了，正在重连", action: "立即重连", run: () => pingRelay() }
    : link === "unauthorized" ? { text: "这台设备的授权已失效", action: "重新连接", run: onConnectRelay }
    : link === "connecting" ? { text: "正在连接服务器…", action: null, run: null }
    : null;

  const renderAgentRow = (
    item: SidebarAgentItem,
    opts?: { inCluster?: boolean; isSpaceGroup?: boolean; isUnassignedSpace?: boolean },
  ) => {
    const a = item.agent;
    const placement = item.placement;
    const joinRole = item.joinRole;
    const meta = agentMetaByKey.get(a.key);
    const g = meta?.group ?? listGroup(a, devices);
    const primary = meta?.primary ?? spacedTitle(a);
    const secondary = opts?.isSpaceGroup && !opts?.isUnassignedSpace ? null : (meta?.spaceSecondary ?? null);
    const devBadge = meta?.deviceBadge ?? formatCompactDeviceBadge(a.deviceId, devices, localHostId);
    const showRowDeviceChip =
      styleScheme === "b"
        ? opts?.isSpaceGroup && opts?.isUnassignedSpace
          ? devBadge
          : null
        : opts?.isSpaceGroup && !opts?.isUnassignedSpace
          ? null
          : devBadge;
    const isFocusedAgent = a.key === activeAgentKey;
    const isInSplit = !isFocusedAgent && activeSplitAgentKeys.has(a.key);
    const splitPeerHover = Boolean(hoveredSplitTabId && placement.isSplit && placement.tabId === hoveredSplitTabId);
    const tooltipText = collapsed ? (meta?.collapsedTip ?? primary) : (meta?.expandedTip ?? primary);
    return (
      <SidebarAgentRow
        key={a.key}
        agent={a}
        group={g}
        primary={primary}
        secondary={secondary}
        deviceChip={showRowDeviceChip}
        tooltipText={tooltipText}
        ageLabel={shortAgo(lastChange(a), now)}
        compactBlocked={grouping === "status" && g === "blocked"}
        collapsed={collapsed}
        isFocusedAgent={isFocusedAgent}
        isInSplit={isInSplit}
        showTopology={showTopology}
        styleScheme={styleScheme}
        inCluster={opts?.inCluster}
        placement={placement}
        joinRole={joinRole}
        splitPeerHover={splitPeerHover}
        onHoverSplit={handleHoverSplit}
        onOpenAgent={handleOpenAgent}
        onContextMenuAgent={handleAgentContextMenu}
      />
    );
  };

  const renderSectionItems = (items: SidebarAgentItem[], isSpaceGroup: boolean, isUnassignedSpace: boolean) => {
    const nodes: ReactNode[] = [];
    let i = 0;
    while (i < items.length) {
      const cur = items[i]!;
      if (!collapsed && styleScheme === "b" && cur.deviceHeader) {
        const hdr = cur.deviceHeader;
        const localHostName = hdr.isLocal ? devices[hdr.deviceId]?.name?.trim() || "" : "";
        nodes.push(
          <div key={`devhdr-${hdr.deviceId}-${cur.agent.key}`} className="v3-dev-subhdr">
            <SidebarDeviceChip
              label={hdr.isLocal ? "本机" : hdr.label}
              fullLabel={hdr.fullLabel}
              isLocal={hdr.isLocal}
            />
            {localHostName ? (
              <span className="v3-dev-subhdr-host truncate" title={localHostName}>
                {localHostName}
              </span>
            ) : null}
            <span className="v3-dev-subhdr-line" />
            <span className="v3-count v3-dev-subhdr-count">{hdr.count}</span>
          </div>,
        );
      }
      const canCluster =
        !collapsed &&
        showTopology &&
        (styleScheme === "a" || styleScheme === "b") &&
        cur.joinRole === "split-first" &&
        Boolean(cur.placement.tabId);
      if (canCluster) {
        const tabId = cur.placement.tabId!;
        const clusterItems: SidebarAgentItem[] = [cur];
        let j = i + 1;
        while (
          j < items.length &&
          items[j]!.placement.isSplit &&
          items[j]!.placement.tabId === tabId &&
          !items[j]!.deviceHeader
        ) {
          clusterItems.push(items[j]!);
          j += 1;
        }
        if (clusterItems.length >= 2) {
          const first = clusterItems[0]!;
          const clusterMeta = agentMetaByKey.get(first.agent.key);
          const clusterSpace = clusterMeta?.spaceSecondary || first.placement.spaceName || "同一窗口";
          const clusterDev = clusterMeta?.deviceBadge ?? formatCompactDeviceBadge(first.agent.deviceId, devices, localHostId);
          const isClusterPeerHover = hoveredSplitTabId === tabId;
          nodes.push(
            <div
              key={`cluster-${tabId}-${first.agent.key}`}
              className={`v3-split-cluster${isClusterPeerHover ? " is-peer-hover" : ""}`}
              onMouseEnter={() => handleHoverSplit(tabId)}
              onMouseLeave={() => hoveredSplitTabId === tabId && handleHoverSplit(null)}
            >
              <div className="v3-split-cluster-hd">
                {styleScheme === "a" && !isSpaceGroup ? (
                  <>
                    <SidebarDeviceChip label={clusterDev.label} fullLabel={clusterDev.fullLabel} isLocal={clusterDev.isLocal} />
                    <span className="v3-agent-meta-sep" aria-hidden="true" />
                  </>
                ) : null}
                <span className="truncate">
                  {isSpaceGroup ? `第${first.placement.pageNumber ?? 1}页` : clusterSpace}
                </span>
                <span className="v3-split-cluster-badge">同窗 {first.placement.paneCount}分屏</span>
              </div>
              {clusterItems.map((ci) => renderAgentRow(ci, { inCluster: true, isSpaceGroup, isUnassignedSpace }))}
            </div>,
          );
          i = j;
          continue;
        }
      }
      nodes.push(renderAgentRow(cur, { inCluster: false, isSpaceGroup, isUnassignedSpace }));
      i += 1;
    }
    return nodes;
  };

  return (
    <aside
      ref={sidebarRef}
      className={`v3-sidebar${sidebarResizing ? " is-resizing" : ""}`}
      style={!collapsed ? ({ "--v3-sidebar-w": `${sidebarWidth}px` } as CSSProperties) : undefined}
      aria-label="侧栏"
    >
      {!collapsed ? (
        <div
          className="v3-sidebar-resize"
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整侧栏宽度，双击恢复默认"
          title="拖动调整侧栏宽度（双击恢复默认）"
            onDoubleClick={() => updateSettings({ sidebarWidth: DEFAULT_SIDEBAR_WIDTH })}
            onPointerDown={(e) => {
              if (e.button !== 0 || !sidebarRef.current) return;
              e.preventDefault();
              const el = sidebarRef.current;
              const v3El = el.closest(".v3") as HTMLElement | null;
              const startX = e.clientX;
              const startW = el.getBoundingClientRect().width || sidebarWidth;
              let curW = clampSidebarWidth(startW);
              let rafId = 0;
              window.getSelection()?.removeAllRanges();
              setSidebarResizing(true);
              setInteractiveResizeActive(true);
              document.documentElement.dataset.splitResizing = "row";
              e.currentTarget.setPointerCapture(e.pointerId);

              const apply = () => {
                rafId = 0;
                el.style.setProperty("--v3-sidebar-w", `${curW}px`);
                v3El?.style.setProperty("--v3-sidebar-effective", `${curW}px`);
              };
            const onMove = (mv: PointerEvent) => {
              curW = clampSidebarWidth(startW + (mv.clientX - startX));
              if (!rafId) rafId = requestAnimationFrame(apply);
            };
            const finish = () => {
              window.removeEventListener("pointermove", onMove);
              window.removeEventListener("pointerup", finish);
              window.removeEventListener("pointercancel", finish);
              if (rafId) {
                cancelAnimationFrame(rafId);
                apply();
              }
              delete document.documentElement.dataset.splitResizing;
              setSidebarResizing(false);
              setInteractiveResizeActive(false);
              updateSettings({ sidebarWidth: curW });
            };
            window.addEventListener("pointermove", onMove);
            window.addEventListener("pointerup", finish);
            window.addEventListener("pointercancel", finish);
          }}
        />
      ) : null}
      <div className={`v3-brand${collapsed && !canToggle ? " is-solo-search" : ""}`} data-tauri-drag-region="deep">
        {collapsed ? null : (
          <div className="v3-brand-name">
            <ProductBrandAvatar size={20} radius={5} testId="sidebar-product-brand-avatar" />
            <span className="truncate">Atmamis</span>
          </div>
        )}
        <button className="v3-icon-btn v3-brand-search has-hint" aria-label="跳到 Agent 或标签" title={`跳到 Agent 或标签（${shortcutText("jumpAgent")}）`} onClick={() => setPalette("jump")}>
          <Search size={15} />
          <SpatialHint text={shortcutText("jumpAgent")} corner="center" />
        </button>
        {canToggle ? (
          <button className="v3-icon-btn has-hint" aria-label={collapsed ? "展开侧栏" : "收起侧栏"} title={`${collapsed ? "展开" : "收起"}侧栏（${shortcutText("toggleSidebar")}）`} onClick={onToggle}>
            <PanelLeft size={15} />
            <SpatialHint text={shortcutText("toggleSidebar")} corner={collapsed ? "bottom" : "bottom-right"} />
          </button>
        ) : null}
      </div>

      {/* Primary navigation — left sidebar stays persistent across Xiaoyang & Work */}
      <nav className="v3-primary-nav" aria-label="快捷入口">
        <button
          type="button"
          className={`v3-primary-row is-assistant${workbenchMode === "assistant" ? " is-active" : ""}`}
          data-testid="mode-switch-assistant"
          aria-current={workbenchMode === "assistant" ? "page" : undefined}
          title={collapsed ? "助理" : "打开助理（左侧边栏保持常驻）"}
          onClick={() => setWorkbenchMode("assistant")}
        >
          <span
            className="v3-primary-mascot"
            aria-hidden="true"
            style={{ backgroundColor: "#FFFFFF" }}
          >
            <img src={sidebarAssistantAvatarSrc} alt="" width={18} height={18} draggable={false} decoding="sync" />
          </span>
          {collapsed ? null : <span className="grow truncate">助理</span>}
          {!collapsed && assistantAttentionCount > 0 ? (
            <span className="v3-primary-badge mono num">{assistantAttentionCount}</span>
          ) : null}
        </button>
        <button
          type="button"
          className={`v3-primary-row is-tasks${workbenchMode === "tasks" ? " is-active" : ""}`}
          data-testid="sidebar-tasks-entry"
          aria-current={workbenchMode === "tasks" ? "page" : undefined}
          title={collapsed ? (openTasksCount > 0 ? `任务（${openTasksCount} 项待办）` : "任务") : `打开任务（${shortcutText("openTasks")}）`}
          onClick={() => openTasksPage()}
        >
          <span className="v3-primary-ic" aria-hidden="true">
            <Calendar size={14} />
          </span>
          {collapsed ? null : <span className="grow truncate">任务</span>}
          {!collapsed && openTasksCount > 0 ? (
            <span className="v3-primary-badge mono num" data-testid="sidebar-tasks-badge">
              {openTasksCount > 99 ? "99+" : openTasksCount}
            </span>
          ) : null}
        </button>
      </nav>

      <div ref={listsRef} className="v3-lists">
        <section
          ref={spacesBlockRef}
          className={`v3-block v3-block-spaces${!collapsed && spacesRatio !== null ? " has-ratio" : ""}`}
          style={!collapsed && spacesRatio !== null ? ({ "--v3-spaces-ratio": String(spacesRatio) } as CSSProperties) : undefined}
          aria-label="空间"
          data-tour="sidebar-spaces-block"
        >
          {collapsed ? (machines.length > 0 ? (
            <button type="button" className="v3-icon-btn small v3-collapsed-new-space" aria-label="新建空间" title={`新建空间（${shortcutText("newSpace")}）`} data-testid="sidebar-collapsed-new-space" onClick={() => onNewSpace(null)}><Plus size={14} /></button>
          ) : null) : (
            <div className="v3-block-head">
              <span>空间</span>
              {totalSpaces > 0 ? <span className="v3-count v3-sec-count">{totalSpaces}</span> : null}
              <span className="grow" />
              {machines.length > 1 || totalSpaces >= 5 || hasSpaceFilter ? (
                <button
                  type="button"
                  className={`v3-icon-btn small v3-space-filter-btn${hasSpaceFilter ? " on" : ""}`}
                  aria-label={hasSpaceFilter ? `筛选空间（已启用 ${activeSpaceFilterCount} 项）` : "筛选主机与空间"}
                  title="筛选主机、仅看活跃空间或搜索空间"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    setAgentMenu(null);
                    setSpaceMenu(null);
                    setSpaceFilterMenu(spaceFilterMenu ? null : { x: r.left, y: r.bottom + 4 });
                  }}
                >
                  <ListFilter size={13} />
                  {activeSpaceFilterCount > 0 ? (
                    <span className="v3-filter-badge" aria-hidden="true">{activeSpaceFilterCount}</span>
                  ) : null}
                </button>
              ) : null}
              {machines.length > 0 ? (
                <button className="v3-icon-btn small has-hint" aria-label="新建空间" title={`新建空间（${shortcutText("newSpace")}）`} data-tour="sidebar-new-space" onClick={() => onNewSpace(null)}>
                  <Plus size={14} />
                  <SpatialHint shortcut="newSpace" corner="center" />
                </button>
              ) : null}
            </div>
          )}
          {!collapsed && hasSpaceFilter ? (
            <div className="v3-space-filter-strip">
              {effectiveHostScope ? (
                <button
                  type="button"
                  className="v3-filter-chip"
                  title="点击清除主机筛选"
                  onClick={() => updateHostScope(null)}
                >
                  <Laptop size={10} />
                  <span className="truncate">{machines.find((m) => m.id === effectiveHostScope)?.name ?? effectiveHostScope}</span>
                  <X size={10} />
                </button>
              ) : null}
              {hideEmptySpaces ? (
                <button
                  type="button"
                  className="v3-filter-chip"
                  title="点击显示空空间"
                  onClick={() => updateHideEmptySpaces(false)}
                >
                  <span>仅活跃</span>
                  <X size={10} />
                </button>
              ) : null}
              {trimmedSpaceQuery ? (
                <button
                  type="button"
                  className="v3-filter-chip"
                  title="点击清除空间搜索"
                  onClick={() => setSpaceQuery("")}
                >
                  <Search size={10} />
                  <span className="truncate">{spaceQuery.trim()}</span>
                  <X size={10} />
                </button>
              ) : null}
            </div>
          ) : null}
          <div ref={spacesBodyRef} className="v3-block-body" {...spacesScrollHandlers}>
            {notice && !collapsed ? (
              <div className="v3-notice" role="status">
                <span className={`v3-dot ${link === "connecting" ? "warn" : "off"}`} />
                <span className="grow">{notice.text}</span>
                {notice.action ? (
                  <button className="v3-mini-btn" onClick={() => notice.run?.()}>
                    {notice.action}
                  </button>
                ) : null}
              </div>
            ) : null}
            {visibleMachines.map((m) => {
              const isFolded = folded.includes(m.id) && !trimmedSpaceQuery;
              return (
                <div key={m.id} className="v3-machine-group">
                  {collapsed ? (
                    <div className="v3-machine-sep" title={m.name} />
                  ) : (
                    <div
                      className={`v3-row v3-machine${m.isLocal ? " is-local" : " is-remote"}${isFolded ? " is-folded" : ""}`}
                      onClick={() => toggleFold(m.id)}
                      title={`${m.name} · ${m.spaces.length} 个空间 · ${m.count} 个 Agent${m.blockedCount ? ` · ${m.blockedCount} 个需要你` : ""}`}
                    >
                      {m.isLocal ? (
                        <Laptop size={13} className="v3-machine-ico is-local" />
                      ) : (
                        <Server size={13} className="v3-machine-ico is-remote" />
                      )}
                      <span className="truncate grow">{m.name}</span>
                      {m.isLocal ? <span className="v3-local-pill">本机</span> : null}
                      {m.blockedCount > 0 ? (
                        <span className="v3-machine-attn is-blocked" aria-label={`${m.blockedCount} 个需要你`}>
                          {m.blockedCount}
                        </span>
                      ) : m.workingCount > 0 && isFolded ? (
                        <span className="v3-machine-attn is-working" aria-label={`${m.workingCount} 个工作中`}>
                          {m.workingCount}
                        </span>
                      ) : null}
                      {isFolded && m.spaces.length > 0 ? (
                        <span className="v3-count v3-machine-count">{m.spaces.length}</span>
                      ) : null}
                      {m.online ? (
                        <button
                          className="v3-icon-btn small hover-only"
                          aria-label={`在 ${m.name} 新建空间`}
                          title={`在 ${m.name} 新建空间…`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onNewSpace(m.id);
                          }}
                        >
                          <Plus size={13} />
                        </button>
                      ) : null}
                      <span className={`v3-dot ${m.online ? "ok" : "off"}`} aria-label={m.online ? "在线" : "离线"} />
                      {isFolded ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                    </div>
                  )}
                  {isFolded && !collapsed
                    ? null
                    : (() => {
                        const spaceById = new Map(m.spaces.map((sp) => [sp.id, sp]));
                        const activeGroups = spaceGroupsEnabled
                          ? spaceGroups
                              .map((g) => ({
                                group: g,
                                members: g.spaceKeys.map((k) => spaceById.get(k)).filter((x): x is SidebarSpace => Boolean(x)),
                              }))
                              .filter((x) => x.members.length >= 2)
                          : [];
                        const groupedIds = new Set(activeGroups.flatMap((x) => x.members.map((sp) => sp.id)));
                        const standaloneSpaces = m.spaces.filter((sp) => !groupedIds.has(sp.id));

                        const renderOneSpace = (s: SidebarSpace, inGroupId?: string) => {
                          const spTopo = workspaceTopology.bySpace.get(s.id);
                          const pageCount = spTopo ? (spTopo.pages.length > 0 ? spTopo.pages.length : spTopo.declaredTabCount) : 0;
                          const splitPageCount = spTopo?.splitPageCount ?? 0;
                          const paneCount = spTopo?.paneCount ?? 0;
                          const hasLocalPages = (spTopo?.pages.length ?? 0) > 0;
                          const drawerExpanded =
                            !collapsed && showTopology && hasLocalPages && expandedSpaceDrawers.includes(s.id);
                          const isSpacePeerHovered = Boolean(
                            showTopology && hoveredSplitTabId && workspaceTopology.tabSpaceById.get(hoveredSplitTabId) === s.id,
                          );
                          const closeEntry = findSpaceCloseEntry(spaceCloseEntries, s);
                          return (
                            <div key={s.id} className="v3-space-wrap">
                              <SidebarSpaceRow
                                space={s}
                                machineName={m.name}
                                machineOnline={m.online}
                                collapsed={collapsed}
                                selected={selected === s.id}
                                showTopology={showTopology}
                                pageCount={pageCount}
                                splitPageCount={splitPageCount}
                                paneCount={paneCount}
                                drawerExpanded={drawerExpanded}
                                isSplitPeerHover={isSpacePeerHovered}
                                spaceGroupsEnabled={spaceGroupsEnabled}
                                inGroupId={inGroupId}
                                isBeingDragged={activeSpaceDrag?.spaceKey === s.id}
                                closeEntry={closeEntry}
                                onSelectSpace={handleSelectSpace}
                                onToggleDrawer={(sp) => toggleSpaceDrawer(sp, hasLocalPages)}
                                onContextMenuSpace={handleSpaceContextMenu}
                                onDropTabToSpace={handleDropTabToSpace}
                                onCombineSpace={handleCombineSpaces}
                              />
                              {!collapsed && closeEntry && closeEntry.phase !== "closing" ? (
                                <div className={`v3-space-close-bar${closeEntry.phase === "failed" || closeEntry.verifiedPresent ? " is-error" : ""}`} role="status">
                                  <span className="v3-space-close-bar-msg" title={closeEntry.message}>
                                    {closeEntry.message || (closeEntry.phase === "unverified" ? (closeEntry.verifiedPresent ? "仍在运行，未关闭" : "未能确认是否已关闭") : "关闭空间失败")}
                                  </span>
                                  {!closeEntry.nonRetryable ? <button type="button" className="v3-space-close-bar-btn" onClick={() => void (closeEntry.phase === "unverified" && !closeEntry.verifiedPresent ? reverifySpaceClose : retrySpaceClose)({ entryKey: closeEntry.entryKey, currentSpace: s, allByKey, toast })}>{closeEntry.phase === "unverified" ? (closeEntry.verifiedPresent ? "重新关闭" : "重新核实") : "重试"}</button> : null}
                                  <button type="button" className="v3-space-close-bar-btn is-ghost" onClick={() => dismissSpaceCloseEntry(closeEntry.entryKey)}>{closeEntry.nonRetryable ? "知道了" : "忽略"}</button>
                                </div>
                              ) : null}
                              {drawerExpanded && spTopo ? (
                                <div className="v3-space-pages-drawer" role="region" aria-label={`${s.name} 的标签页与分屏`}>
                                  {spTopo.pages.map((page) => {
                                    const isPagePeerHovered = hoveredSplitTabId === page.tabId;
                                    const dotKind = page.hasBlocked ? " blocked" : page.hasWorking ? " working" : "";
                                    return (
                                      <div
                                        key={page.tabId}
                                        className={`v3-space-page-card${page.active ? " active" : ""}${isPagePeerHovered ? " is-peer-hover" : ""}`}
                                        onMouseEnter={() => page.isSplit && setHoveredSplitTabId(page.tabId)}
                                        onMouseLeave={() => page.isSplit && hoveredSplitTabId === page.tabId && setHoveredSplitTabId(null)}
                                      >
                                        <button
                                          type="button"
                                          className="v3-space-page-head"
                                          title={`跳转到第 ${page.pageNumber} 页：${page.tabName}`}
                                          onClick={() => handleJumpToPage(page.tabId)}
                                        >
                                          <span className="v3-page-num">第{page.pageNumber}页</span>
                                          {page.isSplit ? (
                                            <span className="v3-page-split-tag">
                                              <Columns2 size={10} />
                                              <span>{page.paneCount}分屏</span>
                                            </span>
                                          ) : null}
                                          <span className="v3-space-page-title truncate">{page.tabName}</span>
                                          {dotKind ? <span className={`v3-dot${dotKind}`} /> : null}
                                        </button>
                                        {page.isSplit ? (
                                          <div className="v3-space-pane-chips">
                                            {page.panes.map((pane) => (
                                              <button
                                                key={pane.paneId}
                                                type="button"
                                                className={`v3-space-pane-chip${page.active && pane.focused ? " is-focused" : ""}${pane.status === "blocked" ? " is-blocked" : ""}`}
                                                title={`定位到分屏 ${pane.paneIndex}/${pane.paneCount}：${pane.title}`}
                                                onClick={() => handleJumpToPage(page.tabId, pane.paneId)}
                                              >
                                                <span className="v3-pane-idx">{pane.paneIndex}</span>
                                                {pane.kind === "agent" ? (
                                                  <VendorIcon harness={pane.harness ?? "agent"} isShell={pane.isShell} size={11} />
                                                ) : null}
                                                <span className="truncate">{pane.title}</span>
                                              </button>
                                            ))}
                                          </div>
                                        ) : null}
                                      </div>
                                    );
                                  })}
                                </div>
                              ) : null}
                            </div>
                          );
                        };

                        const isDraggingFromGroupInMachine = Boolean(
                          spaceGroupsEnabled &&
                            activeSpaceDrag?.fromGroupId &&
                            m.spaces.some((sp) => sp.id === activeSpaceDrag.spaceKey),
                        );

                        return (
                          <>
                            {activeGroups.map(({ group, members }) => {
                              const visual = inferSpaceGroupVisual(group.name);
                              const totalAgents = members.reduce((sum, sp) => sum + sp.count, 0);
                              const hasSelectedMember = members.some((sp) => sp.id === selected);
                              const isFolderDropOver = folderDropOverId === group.id;
                              return (
                                <div
                                  key={group.id}
                                  className={`v3-space-group style-${group.style} accent-${group.accent ?? visual.accent}${hasSelectedMember ? " has-selected" : ""}${isFolderDropOver ? " is-folder-drop-over" : ""}`}
                                  data-testid="sidebar-space-group"
                                  onDragOver={(e) => {
                                    if (!spaceGroupsEnabled || !hasSpaceDrag(e)) return;
                                    const dragged = readSpaceDrag(e);
                                    if (
                                      !dragged ||
                                      group.spaceKeys.includes(dragged.spaceKey) ||
                                      !areSpacesSameDevice(dragged.spaceKey, `${m.id}\u0000`)
                                    ) return;
                                    e.preventDefault();
                                    e.stopPropagation();
                                    e.dataTransfer.dropEffect = "move";
                                    if (folderDropOverId !== group.id) setFolderDropOverId(group.id);
                                  }}
                                  onDragLeave={(e) => {
                                    if (!e.currentTarget.contains(e.relatedTarget as Node | null) && folderDropOverId === group.id) {
                                      setFolderDropOverId(null);
                                    }
                                  }}
                                  onDrop={(e) => {
                                    if (!spaceGroupsEnabled || !hasSpaceDrag(e)) return;
                                    const dragged = readSpaceDrag(e);
                                    setFolderDropOverId(null);
                                    if (
                                      dragged &&
                                      !group.spaceKeys.includes(dragged.spaceKey) &&
                                      areSpacesSameDevice(dragged.spaceKey, `${m.id}\u0000`)
                                    ) {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      endSpaceDrag();
                                      handleMoveSpaceToFolder(dragged.spaceKey, group.id);
                                    }
                                  }}
                                >
                                  <div
                                    className="v3-space-group-head"
                                    onClick={() => toggleSpaceGroupExpanded(group.id)}
                                    onDoubleClick={(e) => {
                                      e.stopPropagation();
                                      setRenameGroupTarget(group);
                                      setRenameGroupDraft(group.name);
                                      setRenameGroupStyle(group.style);
                                    }}
                                  >
                                    <span className="v3-space-folder-grid" aria-hidden="true">
                                      {members.slice(0, 4).map((sp) => {
                                        const swatch = spaceColorVars(sp.color)?.fg;
                                        return (
                                          <span
                                            key={sp.id}
                                            className={`v3-space-folder-cell${sp.blocked > 0 ? " is-blocked" : ""}`}
                                            style={swatch ? { backgroundColor: swatch } : undefined}
                                          />
                                        );
                                      })}
                                    </span>
                                    <span className="v3-space-group-name truncate">{group.name}</span>
                                    {isFolderDropOver ? (
                                      <span className="v3-space-drop-pill">放入</span>
                                    ) : null}
                                    {group.style === "badge" ? (
                                      <span className="v3-space-group-tag">{visual.tag}</span>
                                    ) : null}
                                    <span className="v3-space-group-cnt mono num">{members.length}</span>
                                    {totalAgents > 0 ? <span className="v3-count">{totalAgents}</span> : null}
                                    <button
                                      type="button"
                                      className="v3-space-group-act"
                                      title="重命名或调整展现形式"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setRenameGroupTarget(group);
                                        setRenameGroupDraft(group.name);
                                        setRenameGroupStyle(group.style);
                                      }}
                                    >
                                      <Pencil size={11} />
                                    </button>
                                    <button
                                      type="button"
                                      className="v3-space-group-act"
                                      title="解散组合"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        ungroupSpaces(group.id);
                                        toast(`已解散文件夹「${group.name}」`);
                                      }}
                                    >
                                      <Ungroup size={11} />
                                    </button>
                                    {group.expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                                  </div>
                                  {group.expanded ? (
                                    <div className="v3-space-group-members">
                                      {members.map((sp) => renderOneSpace(sp, group.id))}
                                    </div>
                                  ) : null}
                                </div>
                              );
                            })}
                            {isDraggingFromGroupInMachine ? (
                              <div
                                className={`v3-space-dragout-zone${dragOutOverMachineId === m.id ? " is-over" : ""}`}
                                data-testid="space-dragout-zone"
                                onDragOver={(e) => {
                                  if (!hasSpaceDrag(e)) return;
                                  const dragged = readSpaceDrag(e);
                                  if (!dragged?.fromGroupId || !areSpacesSameDevice(dragged.spaceKey, `${m.id}\u0000`)) return;
                                  e.preventDefault();
                                  e.stopPropagation();
                                  e.dataTransfer.dropEffect = "move";
                                  if (dragOutOverMachineId !== m.id) setDragOutOverMachineId(m.id);
                                }}
                                onDragLeave={(e) => {
                                  if (!e.currentTarget.contains(e.relatedTarget as Node | null) && dragOutOverMachineId === m.id) {
                                    setDragOutOverMachineId(null);
                                  }
                                }}
                                onDrop={(e) => {
                                  if (!hasSpaceDrag(e)) return;
                                  const dragged = readSpaceDrag(e);
                                  setDragOutOverMachineId(null);
                                  if (dragged?.fromGroupId && areSpacesSameDevice(dragged.spaceKey, `${m.id}\u0000`)) {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    endSpaceDrag();
                                    handleExtractSpaceFromFolder(dragged.fromGroupId, dragged.spaceKey);
                                  }
                                }}
                              >
                                <Ungroup size={12} />
                                <span>松手移出文件夹</span>
                              </div>
                            ) : null}
                            <div
                              className="v3-space-standalone-zone"
                              onDragOver={(e) => {
                                if (!spaceGroupsEnabled || !hasSpaceDrag(e)) return;
                                const dragged = readSpaceDrag(e);
                                if (!dragged?.fromGroupId) return;
                                if ((e.target as HTMLElement | null)?.closest(".v3-space")) return;
                                e.preventDefault();
                                e.dataTransfer.dropEffect = "move";
                              }}
                              onDrop={(e) => {
                                if (!spaceGroupsEnabled || !hasSpaceDrag(e)) return;
                                const dragged = readSpaceDrag(e);
                                if (!dragged?.fromGroupId) return;
                                if ((e.target as HTMLElement | null)?.closest(".v3-space")) return;
                                e.preventDefault();
                                e.stopPropagation();
                                endSpaceDrag();
                                handleExtractSpaceFromFolder(dragged.fromGroupId, dragged.spaceKey);
                              }}
                            >
                              {standaloneSpaces.map((s) => renderOneSpace(s))}
                            </div>
                          </>
                        );
                      })()}
                </div>
              );
            })}
            {!machines.length && server && link === "online" && !collapsed ? (
              <div className="v3-empty-line">还没有电脑加入。在那台电脑上运行 <span style={{ whiteSpace: "nowrap" }}>atma up</span>，或在 设置 › 电脑与中继 里添加电脑。</div>
            ) : null}
            {machines.length > 0 && visibleMachines.length === 0 && !collapsed ? (
              <div className="v3-empty-line">
                没有符合筛选条件的空间。
                <button type="button" className="v3-mini-btn" style={{ marginLeft: 6 }} onClick={clearSpaceFilters}>
                  清除筛选
                </button>
              </div>
            ) : null}
          </div>
        </section>

        {!collapsed ? (
          <div
            className={`v3-lists-sash${spacesResizing ? " dragging" : ""}`}
            role="separator"
            aria-orientation="horizontal"
            aria-label="拖动调整空间与 Agent 列表高度，双击恢复自动"
            title="拖动调整空间与 Agent 高度（双击恢复默认）"
            onDoubleClick={() => {
              setSpacesRatio(null);
              writeJson(SPACES_RATIO_KEY, null);
            }}
            onPointerDown={(e) => {
              if (e.button !== 0 || !listsRef.current || !spacesBlockRef.current) return;
              e.preventDefault();
              const listsEl = listsRef.current;
              const spacesEl = spacesBlockRef.current;
              const listsRect = listsEl.getBoundingClientRect();
              const totalH = Math.max(180, listsRect.height);
              const startY = e.clientY;
              const startH = spacesEl.getBoundingClientRect().height || totalH * 0.42;
              let curRatio = clampSpacesRatio(startH / totalH) ?? 0.42;
              let rafId = 0;
              let moved = false;
              window.getSelection()?.removeAllRanges();
              setSpacesResizing(true);
              document.documentElement.dataset.splitResizing = "column";
              try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* synthetic/detached pointer */ }
              const apply = () => {
                rafId = 0;
                spacesEl.style.setProperty("--v3-spaces-ratio", String(curRatio));
                spacesEl.classList.add("has-ratio");
              };
              const onMove = (mv: PointerEvent) => {
                if (Math.abs(mv.clientY - startY) >= 1) moved = true;
                curRatio = clampSpacesRatio((startH + (mv.clientY - startY)) / totalH) ?? 0.42;
                if (!rafId) rafId = requestAnimationFrame(apply);
              };
              const finish = (ev?: PointerEvent) => {
                window.removeEventListener("pointermove", onMove);
                window.removeEventListener("pointerup", finish);
                window.removeEventListener("pointercancel", finish);
                if (ev && ev.type === "pointerup" && Number.isFinite(ev.clientY)) {
                  if (Math.abs(ev.clientY - startY) >= 1) moved = true;
                  curRatio = clampSpacesRatio((startH + (ev.clientY - startY)) / totalH) ?? curRatio;
                }
                if (rafId) cancelAnimationFrame(rafId);
                delete document.documentElement.dataset.splitResizing;
                setSpacesResizing(false);
                if (!moved) return;
                apply();
                setSpacesRatio(curRatio);
                writeJson(SPACES_RATIO_KEY, curRatio);
              };
              window.addEventListener("pointermove", onMove);
              window.addEventListener("pointerup", finish);
              window.addEventListener("pointercancel", finish);
            }}
          />
        ) : null}

        <section
          ref={agentsBlockRef}
          className="v3-block v3-block-agents"
          aria-label="Agent"
          data-tour="sidebar-agents-block"
          onPointerEnter={() => setHoverFreeze(true)}
          onPointerLeave={() => setHoverFreeze(false)}
        >
          {collapsed ? null : (
            <div className="v3-block-head">
              <span>Agent</span>
              <span className="v3-count v3-sec-count">{inScope.length}</span>
              <span className="grow" />
              <div className="v3-seg-mini" data-fluid-thumb="1" role="tablist" aria-label="Agent 列表分组方式" data-tour="sidebar-agents-grouping">
                <FluidSegThumb activeKey={grouping} activeSelector=".v3-seg-mini-btn.active" insetPx={0} className="v3-seg-thumb" testId="sidebar-grouping-thumb" />
                {(
                  [
                    { key: "status", label: "状态", title: "按需要你 / 运行中 / 已完成状态分组" },
                    { key: "space", label: "空间", title: "按所属 Space 与同窗分屏关系聚合" },
                    { key: "recent", label: "最近", title: "按最近活跃时间排序" },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.key}
                    type="button"
                    role="tab"
                    aria-selected={grouping === opt.key}
                    className={`v3-seg-mini-btn${grouping === opt.key ? " active" : ""}`}
                    title={opt.title}
                    onClick={() => setGrouping(opt.key)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div ref={agentsBodyRef} className="v3-block-body" {...agentsScrollHandlers}>
            {sections.map((g) => {
              const id = `g:${g.groupKey}`;
              const isFolded = folded.includes(id) && g.groupKey !== "recent";
              const isSpaceGroup = g.kind === "space";
              const isUnassignedSpace = g.groupKey === "space:__unassigned__";
              const spaceDevBadge =
                isSpaceGroup && !isUnassignedSpace && g.items[0]
                  ? formatCompactDeviceBadge(g.items[0].agent.deviceId, devices, localHostId)
                  : null;
              return (
                <div key={g.id}>
                  {collapsed ? (
                    <div className="v3-machine-sep" />
                  ) : (
                    <button
                      type="button"
                      className="v3-group-head"
                      aria-expanded={!isFolded}
                      onClick={() => g.groupKey !== "recent" && toggleFold(id)}
                    >
                      {isSpaceGroup ? (
                        <span
                          className="v3-space-dot lg"
                          aria-hidden="true"
                        />
                      ) : null}
                      <span className="truncate">{g.title}</span>
                      {spaceDevBadge ? (
                        <SidebarDeviceChip label={spaceDevBadge.label} fullLabel={spaceDevBadge.fullLabel} isLocal={spaceDevBadge.isLocal} />
                      ) : null}
                      {isSpaceGroup && showTopology && (g.pageCount ?? 0) > 0 ? (
                        <span className="v3-group-meta">
                          {g.pageCount}页{(g.splitPageCount ?? 0) > 0 ? " · 含分屏" : ""}
                        </span>
                      ) : null}
                      <span className="v3-count">{g.items.length}</span>
                      {g.groupKey !== "recent" ? (
                        isFolded ? (
                          <ChevronRight size={12} />
                        ) : (
                          <ChevronDown size={12} className="hover-only" />
                        )
                      ) : null}
                    </button>
                  )}
                  {isFolded && !collapsed
                    ? null
                    : renderSectionItems(g.items, isSpaceGroup, isUnassignedSpace)}
                </div>
              );
            })}
            {!inScope.length && !collapsed ? (
              <div className="v3-empty-line">
                {!server ? "连上中转服务器后，各台电脑上的 Agent 会出现在这里。" : link !== "online" ? "连上以后，Agent 会出现在这里。" : !machines.length ? "接入电脑后，该电脑上的 Agent 会出现在这里。" : "还没有 Agent。点“空间”右边的 + 新建一个。"}
              </div>
            ) : null}
          </div>
        </section>
      </div>

      <div className="v3-footer">
        <button className="v3-foot-row has-hint" data-tour="sidebar-settings" title={collapsed ? "设置" : `设置（${shortcutText("settings")}）`} onClick={() => openSettingsFrame(updateReady ? "updates" : "look")}>
          <Settings size={14} />
          {collapsed ? null : <span className="grow truncate">设置</span>}
          {updateReady ? <span className="v3-update-dot" aria-label="有新版本" /> : null}
          <SpatialHint text={shortcutText("settings")} corner={collapsed ? "center" : "right"} />
        </button>
        <button
          className="v3-foot-row v3-foot-server"
          data-tour="sidebar-server"
          data-server-mode={serverModeInfo.mode}
          title={serverRowTitle} aria-label={guidedDemo ? serverRowTitle : undefined}
          onClick={() => {
            if (guidedDemo && isMockServer(settingsStore.get().server)) void signOut();
            else if (server && !demo) openSettingsFrame("machines");
            else onConnectRelay();
          }}
        >
          {guidedDemo ? (collapsed ? <span>退出</span> : <LogOut size={14} />) : serverModeInfo.mode === "lan" ? <Wifi size={14} /> : serverModeInfo.mode === "cloudflare" || serverModeInfo.mode === "official" ? <Cloud size={14} /> : <Server size={14} />}
          {collapsed ? null : (
            <>
              <span className="grow truncate">{serverRowLabel}</span>
              {connected && !guidedDemo && onlineHostCount > 0 ? <span className="v3-foot-host-pill"><span className="v3-foot-host-dot" aria-hidden="true" />{onlineHostCount}台在线</span> : null}
            </>
          )}
          {!guidedDemo && (collapsed || !connected || onlineHostCount === 0) ? <span className={`v3-dot ${connected ? "ok" : link === "connecting" ? "warn" : "off"}${collapsed ? " corner" : ""}`} aria-label={connected ? "已连接" : "未连接"} /> : null}
        </button>
        <button className="v3-foot-row" data-tour="sidebar-pair-phone" title={collapsed ? "扫码连接手机" : undefined} onClick={onPairPhone}>
          <QrCode size={14} />
          {collapsed ? null : <span className="grow truncate">扫码连接手机</span>}
        </button>
      </div>
      <PocketModal
        open={renameGroupTarget !== null}
        onOpenChange={(v) => {
          if (!v) setRenameGroupTarget(null);
        }}
        title="重命名组合空间"
        subtitle="命名会自动匹配项目色标，也可自由切换展现形式"
        width={400}
      >
        <div className="stack" style={{ gap: 12 }}>
          <PocketInput
            autoFocus
            value={renameGroupDraft}
            onChange={(e) => setRenameGroupDraft(e.target.value)}
            placeholder="例如：音乐创作 / AI 科研 / 门店业务"
            {...renameGroupIme.compositionProps}
            onKeyDown={(e) => {
              if (renameGroupIme.isBlocked(e)) return;
              if (e.key === "Enter" && renameGroupTarget && renameGroupDraft.trim()) {
                renameSpaceGroup(renameGroupTarget.id, renameGroupDraft, renameGroupStyle);
                toast(`已更新组合空间「${renameGroupDraft.trim()}」`);
                setRenameGroupTarget(null);
              }
            }}
          />
          <div className="row" style={{ gap: 6 }}>
            {(
              [
                ["stack", "堆叠徽章"],
                ["badge", "语义标签"],
                ["folder", "项目折页"],
              ] as const
            ).map(([st, lbl]) => (
              <PocketButton
                key={st}
                size="sm"
                variant={renameGroupStyle === st ? "primary" : "soft"}
                onClick={() => setRenameGroupStyle(st)}
              >
                {lbl}
              </PocketButton>
            ))}
          </div>
          <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
            <PocketButton variant="ghost" onClick={() => setRenameGroupTarget(null)}>取消</PocketButton>
            <PocketButton
              variant="primary"
              disabled={!renameGroupDraft.trim()}
              onClick={() => {
                if (!renameGroupTarget) return;
                renameSpaceGroup(renameGroupTarget.id, renameGroupDraft, renameGroupStyle);
                toast(`已更新组合空间「${renameGroupDraft.trim()}」`);
                setRenameGroupTarget(null);
              }}
            >
              保存
            </PocketButton>
          </div>
        </div>
      </PocketModal>
      <PocketModal
        open={renameSpaceTarget !== null}
        onOpenChange={(v) => {
          if (!v) setRenameSpaceTarget(null);
        }}
        title="重命名空间"
        subtitle={
          renameSpaceTarget?.folder
            ? `工作目录：${renameSpaceTarget.folder}。留空保存将恢复按文件夹自动命名。`
            : "输入新的空间名称；留空保存将恢复按文件夹自动命名。"
        }
        width={420}
      >
        <div className="stack">
          <PocketInput
            autoFocus
            maxLength={60}
            placeholder={
              (renameSpaceTarget?.folder ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() ||
              renameSpaceTarget?.name ||
              "空间名称"
            }
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            {...renameSpaceIme.compositionProps}
            onKeyDown={(e) => {
              if (renameSpaceIme.isBlocked(e)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                confirmRenameSpace();
              }
            }}
          />
          <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
            <PocketButton variant="ghost" onClick={() => setRenameSpaceTarget(null)}>
              取消
            </PocketButton>
            <PocketButton variant="primary" onClick={() => confirmRenameSpace()}>
              保存
            </PocketButton>
          </div>
        </div>
      </PocketModal>
      <PocketModal
        open={deleteSpaceTarget !== null}
        onOpenChange={(v) => {
          if (!v) setDeleteSpaceTarget(null);
        }}
        overlayClassName="space-close-overlay"
        title={`关闭空间「${deleteSpaceTarget?.name || "空间"}」？`}
        subtitle={
          deleteSpaceTarget
            ? describeSpaceCloseDialog(deleteSpaceTarget, tabs, (k) => allByKey.get(k), spacesMap, agentsMap)
            : undefined
        }
        width={420}
      >
        <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
          <PocketButton variant="ghost" onClick={() => setDeleteSpaceTarget(null)}>
            取消
          </PocketButton>
          <PocketButton variant="danger" disabled={Boolean(deleteSpaceTarget && isSpaceCloseConfirmDisabled(deleteSpaceTarget, spacesMap, agentsMap, tabs))} onClick={() => confirmDeleteSpace()}>
            关闭空间
          </PocketButton>
        </div>
      </PocketModal>
      {agentMenu && typeof document !== "undefined"
        ? createPortal(
            <div
              className="ctx-menu v3-popup"
              role="menu"
              data-tauri-drag-region="false"
              style={{
                left: Math.max(8, Math.min(agentMenu.x, window.innerWidth - 208 - 8)),
                top: Math.max(8, Math.min(agentMenu.y, window.innerHeight - 170)),
                width: 208,
              }}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                className="menu-item v3-menu-item"
                role="menuitem"
                onClick={() => {
                  const target = agentMenu.agent;
                  setAgentMenu(null);
                  if (isAgentHiddenBySpaceClose(target, liveStore.get().spaces[target.deviceId])) return;
                  openAgentTab(target.key);
                }}
              >
                <SquareArrowOutUpRight size={14} />
                <span className="grow">在标签页中打开</span>
              </button>
              <button
                type="button"
                className="menu-item v3-menu-item"
                role="menuitem"
                onClick={() => {
                  const target = agentMenu.agent;
                  setAgentMenu(null);
                  if (isAgentHiddenBySpaceClose(target, liveStore.get().spaces[target.deviceId])) return;
                  splitActivePaneWithContent("right", {
                    kind: "agent",
                    agentKey: target.key,
                    ...(target.isShell ? { mode: "term" } : {}),
                  });
                }}
              >
                <Columns2 size={14} />
                <span className="grow">向右分屏打开</span>
              </button>
              <button
                type="button"
                className="menu-item v3-menu-item"
                role="menuitem"
                onClick={() => {
                  const target = agentMenu.agent;
                  setAgentMenu(null);
                  if (isAgentHiddenBySpaceClose(target, liveStore.get().spaces[target.deviceId])) return;
                  splitActivePaneWithContent("down", {
                    kind: "agent",
                    agentKey: target.key,
                    ...(target.isShell ? { mode: "term" } : {}),
                  });
                }}
              >
                <Rows2 size={14} />
                <span className="grow">向下分屏打开</span>
              </button>
            </div>,
            document.body,
          )
        : null}
      {spaceFilterMenu && typeof document !== "undefined"
        ? createPortal(
            <div
              className="ctx-menu v3-popup v3-space-filter-pop"
              role="dialog"
              aria-label="筛选主机与空间"
              data-tauri-drag-region="false"
              style={{
                left: Math.max(8, Math.min(spaceFilterMenu.x, window.innerWidth - 252 - 8)),
                top: Math.max(8, Math.min(spaceFilterMenu.y, window.innerHeight - 360)),
                width: 252,
              }}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <div className="v3-space-filter-search">
                <PocketInput
                  autoFocus
                  value={spaceQuery}
                  onChange={(e) => setSpaceQuery(e.target.value)}
                  placeholder="搜索空间或目录…"
                />
              </div>
              <div className="menu-sep" />
              <button
                type="button"
                className="menu-item v3-menu-item"
                onClick={() => updateHideEmptySpaces(!hideEmptySpaces)}
              >
                <span className="grow">仅显示活跃空间</span>
                {hideEmptySpaces ? <Check size={13} /> : null}
              </button>
              {machines.length > 1 ? (
                <button
                  type="button"
                  className="menu-item v3-menu-item"
                  onClick={() => {
                    toggleAllMachinesFold();
                    setSpaceFilterMenu(null);
                  }}
                >
                  <span className="grow">{allMachinesFolded ? "展开全部电脑" : "收起全部电脑"}</span>
                </button>
              ) : null}
              {machines.length > 1 ? (
                <>
                  <div className="menu-sep" />
                  <div className="v3-space-filter-label">主机范围</div>
                  <button
                    type="button"
                    className="menu-item v3-menu-item"
                    onClick={() => {
                      updateHostScope(null);
                      setSpaceFilterMenu(null);
                    }}
                  >
                    <span className="grow">全部电脑 ({machines.length})</span>
                    {!effectiveHostScope ? <Check size={13} /> : null}
                  </button>
                  {machines.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className="menu-item v3-menu-item"
                      onClick={() => {
                        updateHostScope(effectiveHostScope === m.id ? null : m.id);
                        setSpaceFilterMenu(null);
                      }}
                    >
                      <span className={`v3-dot ${m.online ? "ok" : "off"}`} />
                      <span className="grow truncate">{m.name}</span>
                      <span className="v3-count">{m.spaces.length}</span>
                      {effectiveHostScope === m.id ? <Check size={13} /> : null}
                    </button>
                  ))}
                </>
              ) : null}
              {hasSpaceFilter ? (
                <>
                  <div className="menu-sep" />
                  <button
                    type="button"
                    className="menu-item v3-menu-item"
                    onClick={() => {
                      clearSpaceFilters();
                      setSpaceFilterMenu(null);
                    }}
                  >
                    <X size={13} />
                    <span className="grow">重置筛选</span>
                  </button>
                </>
              ) : null}
            </div>,
            document.body,
          )
        : null}
      {spaceMenu && typeof document !== "undefined"
        ? createPortal(
            <div
              className="ctx-menu v3-popup"
              role="menu"
              data-tauri-drag-region="false"
              style={{
                left: Math.max(8, Math.min(spaceMenu.x, window.innerWidth - 228 - 8)),
                top: Math.max(8, Math.min(spaceMenu.y, window.innerHeight - 300)),
                width: 228,
              }}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                className="menu-item v3-menu-item"
                role="menuitem"
                onClick={() => {
                  const target = spaceMenu.space;
                  setSpaceMenu(null);
                  onNewTerminal(target.deviceId, target.name);
                }}
              >
                <Terminal size={14} />
                <span className="grow">新建终端</span>
              </button>
              <button
                type="button"
                className="menu-item v3-menu-item"
                role="menuitem"
                onClick={() => {
                  const target = spaceMenu.space;
                  setSpaceMenu(null);
                  onNewAgent(target.deviceId, target.name);
                }}
              >
                <Plus size={14} />
                <span className="grow">新建 Agent…</span>
              </button>
              <div className="menu-sep" />
              <div className="v3-space-icon-picker">
                <div className="v3-space-icon-head">
                  <span>空间图标</span>
                  {customSpaceIcons[spaceMenu.space.id] ? (
                    <button
                      type="button"
                      className="v3-space-icon-reset"
                      onClick={() => {
                        setCustomSpaceIcon(spaceMenu.space.id, null);
                        setSpaceMenu(null);
                      }}
                    >
                      自动
                    </button>
                  ) : null}
                </div>
                <div className="v3-space-icon-grid">
                  {SPACE_ICON_PRESETS.slice(0, 12).map((p) => {
                    const Icon = p.Icon;
                    const active = customSpaceIcons[spaceMenu.space.id] === p.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        className={`v3-space-icon-opt${active ? " on" : ""}`}
                        title={p.label}
                        aria-label={p.label}
                        onClick={() => {
                          setCustomSpaceIcon(spaceMenu.space.id, p.id);
                          setSpaceMenu(null);
                        }}
                      >
                        <Icon size={13} strokeWidth={2} />
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="menu-sep" />
              {spaceGroupsEnabled ? (() => {
                const curSpace = spaceMenu.space;
                const existingGroup = spaceGroups.find((g) => g.spaceKeys.includes(curSpace.id));
                const peerSpace = machines
                  .find((x) => x.id === curSpace.deviceId)
                  ?.spaces.find((sp) => sp.id !== curSpace.id);
                return (
                  <>
                    {existingGroup ? (
                      <button
                        type="button"
                        className="menu-item v3-menu-item"
                        role="menuitem"
                        onClick={() => {
                          setSpaceMenu(null);
                          removeSpaceFromGroup(existingGroup.id, curSpace.id);
                          toast(`已将「${curSpace.name}」移出组合`);
                        }}
                      >
                        <Ungroup size={14} />
                        <span className="grow">移出组合「{existingGroup.name}」</span>
                      </button>
                    ) : peerSpace ? (
                      <button
                        type="button"
                        className="menu-item v3-menu-item"
                        role="menuitem"
                        onClick={() => {
                          setSpaceMenu(null);
                          handleCombineSpaces(curSpace.id, peerSpace.id);
                        }}
                      >
                        <FolderKanban size={14} />
                        <span className="grow">与「{peerSpace.name}」合并为组合</span>
                      </button>
                    ) : null}
                    <div className="menu-sep" />
                  </>
                );
              })() : null}
              <button
                type="button"
                className="menu-item v3-menu-item"
                role="menuitem"
                disabled={!spaceMenu.space.spaceId}
                onClick={() => {
                  const target = spaceMenu.space;
                  setSpaceMenu(null);
                  setRenameDraft(target.name);
                  setRenameSpaceTarget(target);
                }}
              >
                <Pencil size={14} />
                <span className="grow">重命名空间…</span>
              </button>
              <div className="menu-sep" />
              <button
                type="button"
                className="menu-item v3-menu-item"
                role="menuitem"
                disabled={isSpaceCloseMenuBlocked(spaceCloseEntries, spaceMenu.space)}
                style={{ color: "var(--blush-text)" }}
                onClick={() => {
                  const target = prepareSpaceCloseTarget(spaceMenu.space, spacesMap, agentsMap, tabs);
                  setSpaceMenu(null);
                  if (findPendingSpaceCloseLock(target)) { void startSpaceClose({ target, allByKey, toast }); return; }
                  setDeleteSpaceTarget(target);
                }}
              >
                <Trash2 size={14} />
                <span className="grow">关闭空间…</span>
              </button>
            </div>,
            document.body,
          )
        : null}
    </aside>
  );
});
