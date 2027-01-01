import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { subscribeSecondTick } from "../lib/energyClock";
import {
  Activity,
  Bot,
  ChevronDown,
  ChevronRight,
  Columns2,
  Copy,
  Globe,
  Layers,
  ListChecks,
  Radio,
  RefreshCw,
  ScreenShare,
  Search,
  Square,
} from "lucide-react";
import { buildSwarmHiveOverview, type Agent, type AgentListeningPort, type SubSession } from "@herdr-pocket/protocol";
import { copyToClipboard, isTauri } from "../lib/bridge";
import { useClientConfig } from "../lib/config";
import {
  clientFallbackTodoStore,
  floatingDockStore,
  reconcileAgentTodoList,
  selectClientFallbackTodoForAgent,
  selectFloatingOverlaySummary,
  toggleTuck,
  type AgentProcessInfo,
  type AgentRuntimeInfo,
  type AgentTodoItem,
  type AgentTodoList,
  type AgentWithRuntime,
} from "../lib/floatingDock";
import { useLocalHostDeviceId } from "../lib/fonts";
import { logger } from "../lib/log";
import { transitionPortOpenState, type PortOpenUiState } from "../lib/perfTelemetry";
import { openPortalSurface } from "../lib/portalClient";
import { rpcCall } from "../lib/relay";
import { openSubagentAside, openWebTab, shellStore, splitTabPane } from "../shell/shellStore";
import type { SubagentHeadInfo } from "../views/AgentsView";
import {
  RadialTodoRing,
  formatProcessCpu,
  formatProcessElapsed,
  formatProcessRss,
  renderTodoStatusIcon,
} from "./ChatRuntimePinBar";
import { overlayStore, useToast } from "./PocketUI";
import { requestOpenProcessDetail } from "./ProcessDetailModal";
import {
  SWARM_HIVE_POPOVER_MAX_HEIGHT_PX,
  clampPopoverPos,
  parseSubagentDisplay,
  type PopoverPos,
} from "./SubagentNav";
import { SwarmHexIcon, SwarmHiveMapStrip } from "./harnesses/SwarmHiveVisuals";
import { resolveMixedSubagentPartitions, SubagentMixedRegularSection } from "./harnesses/SubagentMixedSections";
import { setSwarmSubsSnapshot } from "./harnesses/swarmSubsStore";
import { OPEN_RUNTIME_INSPECTOR_EVENT, resolveRuntimeAnchorRect } from "./paneHeadOverflowMenu";
import "../styles/runtime-dock.css";

export type RuntimeTab = "ports" | "processes" | "todos" | "subs";
export type PortProtocolFilter = "all" | "http" | "tcp";
export type TodoStatusFilter = "all" | "in_progress" | "pending" | "completed";

export const PORT_RPC_TIMEOUT_MS = 8_000;
export const RUNTIME_RPC_TIMEOUT_MS = 8_000;
export const PORT_OPEN_SLOW_WARN_MS = 800;
const SUB_TIMER_TICK_MS = 1_000;
const RUNTIME_POPOVER_WIDTH_PX = 432;
export const CROWDED_PORTS_THRESHOLD = 4;
const CROWDED_PORTS_AUTO_COLLAPSE_CWD_TOTAL = 8;
export const CROWDED_PROCESSES_THRESHOLD = 5;
const CROWDED_SUBS_SEARCH_THRESHOLD = 3;
export const CROWDED_TRIGGER_FOLD_THRESHOLD = 3;
export const DYNAMIC_CAPSULE_ROTATE_MS = 3_800;
export const DYNAMIC_CAPSULE_PULSE_MS = 650;
const PERCENT_FULL = 100;

export type DynamicCapsuleTone = "port" | "proc" | "todo" | "sub";

export interface DynamicCapsuleFacet {
  kind: RuntimeTab;
  tone: DynamicCapsuleTone;
  label: string;
  value: string;
  summaryText: string;
  signature: string;
  active: boolean;
  progressPct?: number;
  urgent?: boolean;
}

/**
 * Builds the ordered list of active runtime facets for the single-focus Dynamic Capsule.
 * Never returns empty categories; ranks live/urgent activity (connecting port, in-progress todos,
 * active subagents) ahead of steady-state telemetry so the most meaningful signal leads.
 */
export function buildDynamicCapsuleFacets(input: {
  ports: readonly AgentListeningPort[];
  openingPort: number | null;
  processesCount: number;
  todoCompleted: number;
  todoTotal: number;
  todoInProgress: number;
  todoPending?: number;
  subTotalCount: number;
  workingSubCount: number;
}): DynamicCapsuleFacet[] {
  const facets: DynamicCapsuleFacet[] = [];
  const firstPort = input.ports[0];
  const extraPorts = Math.max(0, input.ports.length - 1);
  const hasPorts = input.ports.length > 0 || input.openingPort !== null;
  const hasTodos = input.todoTotal > 0;
  const hasProcesses = input.processesCount > 0;
  const hasSubs = input.subTotalCount > 0;
  const todoPending = input.todoPending;
  const todoAllDone = hasTodos && todoPending === 0 && input.todoInProgress === 0;
  const todoActiveTotal =
    todoPending !== undefined ? input.todoCompleted + input.todoInProgress + todoPending : input.todoTotal;
  const todoPct = todoAllDone
    ? PERCENT_FULL
    : todoActiveTotal > 0
      ? Math.min(PERCENT_FULL, Math.round((input.todoCompleted / todoActiveTotal) * PERCENT_FULL))
      : 0;

  const makePortFacet = (): DynamicCapsuleFacet => {
    const connecting = input.openingPort !== null;
    const portVal = connecting
      ? `连接 :${input.openingPort}…`
      : firstPort
        ? extraPorts > 0
          ? `:${firstPort.port} +${extraPorts}`
          : `:${firstPort.port}`
        : `${input.ports.length}`;
    return {
      kind: "ports",
      tone: "port",
      label: "",
      value: portVal,
      summaryText: connecting
        ? `正在连接 :${input.openingPort}`
        : `端口 ${input.ports.map((p) => `:${p.port}`).join("、")}`,
      signature: connecting
        ? `connecting:${input.openingPort}`
        : `ports:${input.ports.map((p) => p.port).join(",")}`,
      active: connecting,
      urgent: connecting,
    };
  };

  const makeTodoFacet = (): DynamicCapsuleFacet => ({
    kind: "todos",
    tone: "todo",
    label: "任务",
    value: `${input.todoCompleted}/${input.todoTotal}`,
    summaryText:
      input.todoInProgress > 0
        ? `任务 ${input.todoCompleted}/${input.todoTotal}（进行中 ${input.todoInProgress}）`
        : `任务 ${input.todoCompleted}/${input.todoTotal}`,
    signature: `todos:${input.todoCompleted}/${input.todoTotal}:${input.todoInProgress}`,
    active: input.todoInProgress > 0,
    progressPct: todoPct,
  });

  const makeSubFacet = (): DynamicCapsuleFacet => ({
    kind: "subs",
    tone: "sub",
    label: "子代理",
    value: input.workingSubCount > 0 ? `${input.workingSubCount}/${input.subTotalCount}` : `${input.subTotalCount}`,
    summaryText:
      input.workingSubCount > 0
        ? `子 Agent ${input.workingSubCount}/${input.subTotalCount} 运行中`
        : `子 Agent ${input.subTotalCount}`,
    signature: `subs:${input.workingSubCount}/${input.subTotalCount}`,
    active: input.workingSubCount > 0,
  });

  const makeProcFacet = (): DynamicCapsuleFacet => ({
    kind: "processes",
    tone: "proc",
    label: "进程",
    value: `${input.processesCount}`,
    summaryText: `运行进程 ${input.processesCount}`,
    signature: `procs:${input.processesCount}`,
    active: false,
  });

  // Tier 1: Actively changing / live signals lead immediately
  if (input.openingPort !== null) facets.push(makePortFacet());
  if (hasTodos && input.todoInProgress > 0) facets.push(makeTodoFacet());
  if (hasSubs && input.workingSubCount > 0) facets.push(makeSubFacet());

  // Tier 2: Steady-state telemetry (ports -> todos -> processes -> idle subagents)
  if (hasPorts && input.openingPort === null) facets.push(makePortFacet());
  if (hasTodos && input.todoInProgress === 0) facets.push(makeTodoFacet());
  if (hasProcesses) facets.push(makeProcFacet());
  if (hasSubs && input.workingSubCount === 0) facets.push(makeSubFacet());

  return facets;
}

/**
 * Event-driven focus resolver for the Dynamic Capsule:
 * jumps immediately to any facet whose live signature just changed (or a newly arrived urgent/active facet),
 * otherwise keeps the current facet pinned if still valid.
 */
export function resolveNextDynamicFacetKind(
  facets: readonly DynamicCapsuleFacet[],
  currentKind: RuntimeTab | null,
  prevSignatures: Readonly<Partial<Record<RuntimeTab, string>>>,
): { kind: RuntimeTab | null; changed: boolean } {
  if (facets.length === 0) return { kind: null, changed: false };

  // 1. Urgent facet (e.g. connecting port) always surfaces immediately
  const urgent = facets.find((f) => f.urgent);
  if (urgent) {
    const prevSig = prevSignatures[urgent.kind];
    return { kind: urgent.kind, changed: prevSig !== urgent.signature };
  }

  // 2. If any existing facet's signature changed (e.g. todo 1/5 -> 2/5, port added, proc changed), jump to it
  const hasPrevState = Object.keys(prevSignatures).length > 0;
  if (hasPrevState) {
    for (const facet of facets) {
      const prevSig = prevSignatures[facet.kind];
      if (prevSig !== undefined && prevSig !== facet.signature) {
        return { kind: facet.kind, changed: true };
      }
    }
    // Newly appeared active facet (e.g. first todo or working subagent) surfaces immediately
    for (const facet of facets) {
      if (prevSignatures[facet.kind] === undefined && facet.active) {
        return { kind: facet.kind, changed: true };
      }
    }
  }

  // 3. Preserve current facet when still present; otherwise fall back to lead facet
  if (currentKind && facets.some((f) => f.kind === currentKind)) {
    return { kind: currentKind, changed: false };
  }
  return { kind: facets[0]!.kind, changed: false };
}

export interface GroupedPortsResult {
  allFiltered: AgentListeningPort[];
  directPorts: AgentListeningPort[];
  cwdPorts: AgentListeningPort[];
}

/** Filters and separates crowded listening ports into direct process-tree vs project-CWD (`source === "cwd"`) groups. */
export function filterAndGroupPorts(
  ports: readonly AgentListeningPort[],
  opts: { query?: string; protocolFilter?: PortProtocolFilter },
): GroupedPortsResult {
  const q = (opts.query ?? "").trim().toLowerCase();
  const proto = opts.protocolFilter ?? "all";
  const allFiltered: AgentListeningPort[] = [];
  const directPorts: AgentListeningPort[] = [];
  const cwdPorts: AgentListeningPort[] = [];

  for (const p of ports) {
    if (proto !== "all" && p.protocol !== proto) continue;
    if (q) {
      const portText = `:${p.port}`;
      const hay = `${portText} ${p.port} ${p.processName} ${p.title ?? ""} ${p.url ?? ""} ${p.host} ${p.pid}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    allFiltered.push(p);
    if (p.source === "cwd") cwdPorts.push(p);
    else directPorts.push(p);
  }

  return { allFiltered, directPorts, cwdPorts };
}

/** Filters runtime child processes by name, command, PID, state, or listening port. */
export function filterRuntimeProcesses(
  processes: readonly AgentProcessInfo[],
  query: string,
): AgentProcessInfo[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...processes];
  return processes.filter((proc) => {
    const portsText = (proc.ports ?? []).map((pt) => `:${pt}`).join(" ");
    const hay = `${proc.name} ${proc.command} ${proc.pid} ${proc.state ?? ""} ${portsText}`.toLowerCase();
    return hay.includes(q);
  });
}

/** Filters normalized Todo items by status chip. */
export function filterTodoItems(
  items: readonly AgentTodoItem[],
  statusFilter: TodoStatusFilter,
): AgentTodoItem[] {
  if (statusFilter === "all") return [...items];
  return items.filter((item) => item.status === statusFilter);
}

function isUnsupportedRpcError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null | undefined;
  const msg = e?.message || "";
  return e?.code === "unsupported" || /unknown|unsupported|not found|method.*exist|不支持/i.test(msg);
}

function parseRuntimeRpcResponse(raw: unknown): AgentRuntimeInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const nested =
    rec.runtime && typeof rec.runtime === "object" && !Array.isArray(rec.runtime)
      ? (rec.runtime as Record<string, unknown>)
      : rec;
  const processes = Array.isArray(nested.processes) ? (nested.processes as AgentProcessInfo[]) : [];
  const todoRaw = nested.todoList;
  const todoList =
    todoRaw && typeof todoRaw === "object" && !Array.isArray(todoRaw) && Array.isArray((todoRaw as AgentTodoList).items)
      ? (todoRaw as AgentTodoList)
      : undefined;
  return {
    processes,
    ...(todoList ? { todoList } : {}),
  };
}

export interface InstanceRuntimePopoverContentProps {
  agent: Agent;
  activeTab: RuntimeTab;
  onSelectTab: (tab: RuntimeTab) => void;
  onRefreshActiveTab: () => void;
  refreshing: boolean;
  ports: AgentListeningPort[];
  portsLoading: boolean;
  portsUnsupported: boolean;
  portQuery: string;
  onPortQueryChange: (q: string) => void;
  portProtocolFilter: PortProtocolFilter;
  onPortProtocolFilterChange: (f: PortProtocolFilter) => void;
  cwdGroupOpen: boolean;
  onToggleCwdGroup: () => void;
  isLocalHost: boolean;
  tabId?: string;
  paneId?: string;
  portOpenUi: PortOpenUiState;
  stoppingPort: number | null;
  onOpenPreview: (p: AgentListeningPort, inSplit?: boolean) => void;
  onCopyUrl: (url: string) => void;
  onStopPort: (p: AgentListeningPort) => void;
  processes: AgentProcessInfo[];
  procQuery: string;
  onProcQueryChange: (q: string) => void;
  runtimeLoading: boolean;
  runtimeUnsupported: boolean;
  todoList: AgentTodoList | null;
  todoFilter: TodoStatusFilter;
  onTodoFilterChange: (f: TodoStatusFilter) => void;
  subs: SubSession[];
  filteredSubs: SubSession[];
  subTotalCount: number;
  workingCount: number;
  subsLoading: boolean;
  showSubsTab: boolean;
  subQuery: string;
  onSubQueryChange: (q: string) => void;
  onlyWorking: boolean;
  onToggleOnlyWorking: () => void;
  expanded: Set<string>;
  childrenMap: Record<string, SubSession[]>;
  loadingMap: Record<string, boolean>;
  now: number;
  onToggleBranch: (item: SubSession) => void;
  onSelectSub: (s: SubSession, anc: SubSession[]) => void;
  onOpenAside: (s: SubSession, anc: SubSession[]) => void;
  closeMenu: () => void;
}

/**
 * Pure inner view of the 4-tab unified runtime inspector popover.
 * Exported separately so SSR & unit suites can inspect all 4 tabs cleanly.
 */
export function InstanceRuntimePopoverContent({
  agent,
  activeTab,
  onSelectTab,
  onRefreshActiveTab,
  refreshing,
  ports,
  portsLoading,
  portsUnsupported,
  portQuery,
  onPortQueryChange,
  portProtocolFilter,
  onPortProtocolFilterChange,
  cwdGroupOpen,
  onToggleCwdGroup,
  isLocalHost,
  tabId,
  paneId,
  portOpenUi,
  stoppingPort,
  onOpenPreview,
  onCopyUrl,
  onStopPort,
  processes,
  procQuery,
  onProcQueryChange,
  runtimeLoading,
  runtimeUnsupported,
  todoList,
  todoFilter,
  onTodoFilterChange,
  subs,
  filteredSubs,
  subTotalCount,
  workingCount,
  subsLoading,
  showSubsTab,
  subQuery,
  onSubQueryChange,
  onlyWorking,
  onToggleOnlyWorking,
  expanded,
  childrenMap,
  loadingMap,
  now,
  onToggleBranch,
  onSelectSub,
  onOpenAside,
  closeMenu,
}: InstanceRuntimePopoverContentProps) {
  const clientCfg = useClientConfig();
  const swarmHiveEnabled = clientCfg.experimental?.swarmHiveView !== false;
  const dshTuiEnabled = clientCfg.experimental?.dshTuiAdapter !== false;
  const hiveOverview = useMemo(
    () => buildSwarmHiveOverview(agent.harness, subs, subTotalCount, { swarmWorkerCount: agent.swarmWorkers }),
    [agent.harness, agent.swarmWorkers, subs, subTotalCount],
  );
  const isSwarmHive = swarmHiveEnabled && hiveOverview.isSwarmHive;
  const mixedSubs = useMemo(
    () => resolveMixedSubagentPartitions(agent.harness, filteredSubs, hiveOverview, isSwarmHive),
    [agent.harness, filteredSubs, hiveOverview, isSwarmHive],
  );
  const isDshTeam =
    dshTuiEnabled &&
    hiveOverview.paradigm === "team" &&
    /^(?:dsh|dsh-tui|dst|deepseek-harness)$/i.test((agent.harness ?? "").trim());
  const subsTabTitle = isSwarmHive ? (hiveOverview.hasMixedSubagents ? "工蜂与子 Agent" : "工蜂群") : isDshTeam ? "编队" : "子 Agent";
  const crowdedPorts = ports.length >= CROWDED_PORTS_THRESHOLD;
  const groupedPorts = useMemo(
    () =>
      filterAndGroupPorts(ports, {
        query: crowdedPorts ? portQuery : "",
        protocolFilter: crowdedPorts ? portProtocolFilter : "all",
      }),
    [crowdedPorts, portProtocolFilter, portQuery, ports],
  );
  const filteredProcesses = useMemo(
    () => filterRuntimeProcesses(processes, processes.length >= CROWDED_PROCESSES_THRESHOLD ? procQuery : ""),
    [procQuery, processes],
  );
  const filteredTodos = useMemo(
    () => (todoList ? filterTodoItems(todoList.items, todoFilter) : []),
    [todoFilter, todoList],
  );
  const todoCompleted = todoList?.summary.completed ?? 0;
  const todoTotal = todoList?.summary.total ?? 0;
  const todoInProgress = todoList?.summary.inProgress ?? 0;
  const todoPending = todoList?.summary.pending ?? 0;
  const todoActiveTotal = todoCompleted + todoInProgress + todoPending;
  const todoAllDone = todoTotal > 0 && todoPending === 0 && todoInProgress === 0;
  const todoPct = todoAllDone
    ? PERCENT_FULL
    : todoActiveTotal > 0
      ? Math.min(PERCENT_FULL, Math.round((todoCompleted / todoActiveTotal) * PERCENT_FULL))
      : 0;

  const renderPortRow = (p: AgentListeningPort) => {
    const displayUrl = p.url || `http://localhost:${p.port}`;
    const isHttp = p.protocol === "http";
    const isOpening = portOpenUi.openingPort === p.port;
    return (
      <div key={`${p.pid}:${p.port}`} className="inst-pop-port-row">
        <div className="row" style={{ gap: 7, minWidth: 0, flex: 1 }}>
          <Radio size={13} style={{ color: "var(--mint-text)", flexShrink: 0 }} />
          <span className="mono num" style={{ fontWeight: 800, fontSize: 12.5, color: "var(--mint-text)" }}>
            :{p.port}
          </span>
          <span className="truncate" style={{ fontWeight: 700, fontSize: 12.5, color: "var(--ink)" }} title={p.title || p.processName}>
            {p.title || p.processName}
          </span>
          {p.source === "cwd" ? (
            <span
              className="port-pop-proto"
              style={{ color: "var(--faint)", fontWeight: 600 }}
              title="通过项目目录归属识别的独立后台进程"
            >
              项目进程
            </span>
          ) : null}
          <span className="mono faint truncate" style={{ fontSize: 11 }}>
            {p.processName}
          </span>
        </div>
        <div className="port-pop-acts">
          {isHttp ? (
            <button
              type="button"
              className="port-act-btn primary"
              disabled={isOpening}
              title={isLocalHost ? "内置浏览器预览" : "远端小窗预览"}
              onClick={() => onOpenPreview(p, false)}
            >
              {isOpening ? (
                <RefreshCw size={11} className="spin" />
              ) : isLocalHost ? (
                <Globe size={11} />
              ) : (
                <ScreenShare size={11} />
              )}
              <span>{isOpening ? "连接中…" : "预览"}</span>
            </button>
          ) : null}
          {isHttp && isLocalHost && tabId && paneId ? (
            <button
              type="button"
              className="port-act-btn icon"
              disabled={isOpening}
              title="向右分屏打开"
              aria-label={`向右分屏打开 :${p.port}`}
              onClick={() => onOpenPreview(p, true)}
            >
              <Columns2 size={11} />
            </button>
          ) : null}
          <button
            type="button"
            className="port-act-btn icon"
            title="复制地址"
            aria-label={`复制 :${p.port} 地址`}
            onClick={() => onCopyUrl(displayUrl)}
          >
            <Copy size={11} />
          </button>
          <button
            type="button"
            className="port-act-btn icon danger"
            title={`停止 ${p.processName} (PID ${p.pid})`}
            aria-label={`停止 :${p.port}`}
            disabled={stoppingPort === p.port}
            onClick={() => onStopPort(p)}
          >
            <Square size={10} />
          </button>
        </div>
      </div>
    );
  };

  return (
    <>
      <div className="inst-pop-head">
        <div className="inst-pop-seg is-quad" role="tablist" aria-label="实例运行态视图">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "ports"}
            className={`inst-pop-tab is-compact port${activeTab === "ports" ? " active" : ""}`}
            onClick={() => onSelectTab("ports")}
          >
            <Radio size={12} />
            <span>端口</span>
            <span className="inst-pop-count mono num">{ports.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "processes"}
            className={`inst-pop-tab is-compact proc${activeTab === "processes" ? " active" : ""}`}
            onClick={() => onSelectTab("processes")}
          >
            <Activity size={12} />
            <span>进程</span>
            <span className="inst-pop-count mono num">{processes.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "todos"}
            className={`inst-pop-tab is-compact todo${activeTab === "todos" ? " active" : ""}`}
            onClick={() => onSelectTab("todos")}
          >
            <ListChecks size={12} />
            <span>任务</span>
            <span className="inst-pop-count mono num">
              {todoTotal > 0 ? `${todoCompleted}/${todoTotal}` : "0"}
            </span>
          </button>
          {showSubsTab ? (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "subs"}
              className={`inst-pop-tab is-compact${isSwarmHive ? " is-swarm-hive" : ""}${activeTab === "subs" ? " active" : ""}`}
              onClick={() => onSelectTab("subs")}
            >
              {isSwarmHive ? <SwarmHexIcon size={12.5} /> : <Bot size={12.5} />}
              <span>{subsTabTitle}</span>
              <span className="inst-pop-count mono num">{subTotalCount}</span>
            </button>
          ) : null}
        </div>
        <button
          type="button"
          className="sub-pop-refresh"
          title="重新扫描"
          aria-label="重新扫描"
          onClick={onRefreshActiveTab}
        >
          <RefreshCw size={12} className={refreshing ? "spin" : ""} />
        </button>
      </div>

      <div className="sub-pop-body" role={activeTab === "subs" ? "tree" : undefined} style={{ padding: 8, gap: 6 }}>
        {activeTab === "ports" ? (
          ports.length > 0 ? (
            <>
              {crowdedPorts ? (
                <div className="rt-toolbar" data-testid="crowded-ports-toolbar">
                  <div className="rt-toolbar-row">
                    <div className="sub-pop-search-wrap" style={{ padding: 0, flex: 1 }}>
                      <Search size={12} className="sub-pop-search-ic" style={{ left: 9 }} />
                      <input
                        type="text"
                        className="sub-pop-search"
                        style={{ paddingLeft: 28, height: 26 }}
                        value={portQuery}
                        onChange={(e) => onPortQueryChange(e.target.value)}
                        placeholder="按端口、标题或进程名筛选…"
                        aria-label="筛选监听端口"
                      />
                    </div>
                  </div>
                  <div className="rt-filter-chips" role="group" aria-label="端口协议筛选">
                    {(
                      [
                        { id: "all", label: "全部" },
                        { id: "http", label: "HTTP" },
                        { id: "tcp", label: "TCP" },
                      ] as const
                    ).map((chip) => (
                      <button
                        key={chip.id}
                        type="button"
                        aria-pressed={portProtocolFilter === chip.id}
                        className={`rt-filter-chip${portProtocolFilter === chip.id ? " is-active" : ""}`}
                        onClick={() => onPortProtocolFilterChange(chip.id)}
                      >
                        <span>{chip.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              {groupedPorts.allFiltered.length === 0 ? (
                <div className="sub-pop-notice">没有匹配的监听端口</div>
              ) : crowdedPorts && groupedPorts.cwdPorts.length > 0 ? (
                <>
                  {groupedPorts.directPorts.map(renderPortRow)}
                  <div className="rt-group-block" data-testid="crowded-ports-cwd-group">
                    <button
                      type="button"
                      className="rt-group-toggle"
                      aria-expanded={cwdGroupOpen}
                      onClick={onToggleCwdGroup}
                    >
                      <span className="rt-group-toggle-left">
                        {cwdGroupOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                        <span>项目进程</span>
                      </span>
                      <span className="mono num">{groupedPorts.cwdPorts.length}</span>
                    </button>
                    {cwdGroupOpen ? groupedPorts.cwdPorts.map(renderPortRow) : null}
                  </div>
                </>
              ) : (
                groupedPorts.allFiltered.map(renderPortRow)
              )}
            </>
          ) : portsUnsupported ? (
            <div className="sub-pop-notice">当前电脑的 hostd 版本较旧，升级并重启 hostd 后即可扫描监听端口</div>
          ) : portsLoading ? (
            <div className="sub-pop-notice">正在扫描监听端口…</div>
          ) : (
            <div className="sub-pop-notice">暂无监听端口（点右上角重新检测）</div>
          )
        ) : activeTab === "processes" ? (
          <>
            {processes.length >= CROWDED_PROCESSES_THRESHOLD ? (
              <div className="sub-pop-search-wrap" style={{ padding: 0 }}>
                <Search size={12} className="sub-pop-search-ic" style={{ left: 9 }} />
                <input
                  type="text"
                  className="sub-pop-search"
                  style={{ paddingLeft: 28, height: 26 }}
                  value={procQuery}
                  onChange={(e) => onProcQueryChange(e.target.value)}
                  placeholder="按进程名、PID 或命令筛选…"
                  aria-label="筛选运行中进程"
                />
              </div>
            ) : null}

            {runtimeLoading && processes.length === 0 ? (
              <div className="sub-pop-notice">
                <span className="act-spin" aria-hidden />
                <span>正在扫描运行中进程…</span>
              </div>
            ) : filteredProcesses.length > 0 ? (
              <div className="rt-proc-list" role="list" aria-label="运行中进程列表">
                {filteredProcesses.map((proc) => {
                  const elapsed = formatProcessElapsed(proc.elapsedSec);
                  const cpu = formatProcessCpu(proc.cpuPct);
                  const rss = formatProcessRss(proc.rssKb);
                  return (
                    <button
                      key={`${proc.pid}-${proc.ppid}`}
                      type="button"
                      role="listitem"
                      className="rt-proc-row is-clickable"
                      title={`点击查看 ${proc.name}（PID ${proc.pid}）详细执行结果`}
                      onClick={() => {
                        closeMenu();
                        requestOpenProcessDetail(agent.key, proc);
                      }}
                    >
                      <div className="rt-proc-top">
                        <div className="rt-proc-ident">
                          <span className="rt-proc-live-dot" aria-hidden />
                          <span className="rt-proc-name truncate" title={proc.name}>
                            {proc.name}
                          </span>
                          <span className="rt-proc-pid mono num">PID {proc.pid}</span>
                          {proc.state ? <span className="rt-proc-state mono">{proc.state}</span> : null}
                        </div>
                        <div className="rt-proc-metrics mono num">
                          {elapsed ? <span>{elapsed}</span> : null}
                          {cpu ? <span>{cpu}</span> : null}
                          {rss ? <span>{rss}</span> : null}
                          <ChevronRight size={12} className="rt-proc-chev" aria-hidden />
                        </div>
                      </div>
                      {proc.command ? (
                        <div className="rt-proc-cmd mono truncate" title={proc.command}>
                          {proc.command}
                        </div>
                      ) : null}
                      {proc.ports && proc.ports.length > 0 ? (
                        <div className="rt-proc-ports">
                          {proc.ports.map((port) => (
                            <span key={port} className="rt-proc-port-pill mono num">
                              :{port}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : runtimeUnsupported && processes.length === 0 ? (
              <div className="sub-pop-notice">当前电脑的 hostd 暂未上报运行进程，升级后即可查看</div>
            ) : processes.length > 0 ? (
              <div className="sub-pop-notice">没有匹配的运行中进程</div>
            ) : (
              <div className="sub-pop-notice">当前实例暂无活跃子进程</div>
            )}
          </>
        ) : activeTab === "todos" ? (
          todoList && todoList.items.length > 0 ? (
            <>
              <div className="rt-todo-summary">
                <div className="rt-todo-summary-top">
                  <div className="rt-todo-summary-left">
                    <span className="rt-todo-source-pill mono">{todoList.source}</span>
                    {todoList.summary.inProgress > 0 ? (
                      <span className="muted" style={{ fontSize: "calc(11px * var(--ts, 1))" }}>
                        进行中 {todoList.summary.inProgress}
                      </span>
                    ) : null}
                  </div>
                  <span className="rt-todo-progress-text mono num">
                    {todoCompleted}/{todoTotal}
                  </span>
                </div>
                <div className="rt-todo-bar" aria-hidden>
                  <div className="rt-todo-bar-fill" style={{ width: `${todoPct}%` }} />
                </div>
              </div>

              <div className="rt-filter-chips" role="group" aria-label="任务状态筛选">
                {(
                  [
                    { id: "all", label: `全部 ${todoTotal}` },
                    { id: "in_progress", label: `进行中 ${todoList.summary.inProgress}` },
                    { id: "pending", label: `待办 ${todoList.summary.pending}` },
                    { id: "completed", label: `已完成 ${todoCompleted}` },
                  ] as const
                ).map((chip) => (
                  <button
                    key={chip.id}
                    type="button"
                    aria-pressed={todoFilter === chip.id}
                    className={`rt-filter-chip${todoFilter === chip.id ? " is-active" : ""}`}
                    onClick={() => onTodoFilterChange(chip.id)}
                  >
                    <span>{chip.label}</span>
                  </button>
                ))}
              </div>

              {filteredTodos.length === 0 ? (
                <div className="sub-pop-notice">该状态下暂无任务条目</div>
              ) : (
                <div className="rt-todo-list" role="list" aria-label="实例任务清单">
                  {filteredTodos.map((item) => (
                    <div
                      key={item.id}
                      role="listitem"
                      className={`rt-todo-row${
                        item.status === "completed"
                          ? " is-done"
                          : item.status === "in_progress"
                            ? " is-active"
                            : item.status === "cancelled"
                              ? " is-cancelled"
                              : ""
                      }`}
                    >
                      {renderTodoStatusIcon(item.status)}
                      <div className="rt-todo-copy">
                        <span className="rt-todo-text">{item.content}</span>
                        {item.status === "in_progress" && item.activeForm && item.activeForm !== item.content ? (
                          <span className="rt-todo-active-form truncate" title={item.activeForm}>
                            {item.activeForm}
                          </span>
                        ) : null}
                      </div>
                      {item.priority ? (
                        <span
                          className={`rt-todo-priority mono${
                            /^high|p0|p1|urgent$/i.test(item.priority) ? " is-high" : ""
                          }`}
                        >
                          {item.priority}
                        </span>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : runtimeLoading ? (
            <div className="sub-pop-notice">
              <span className="act-spin" aria-hidden />
              <span>正在读取任务清单…</span>
            </div>
          ) : (
            <div className="sub-pop-notice">当前实例暂无任务清单</div>
          )
        ) : (
          <>
            {subs.length >= CROWDED_SUBS_SEARCH_THRESHOLD || workingCount > 0 ? (
              <div className="inst-pop-toolbar">
                {subs.length >= CROWDED_SUBS_SEARCH_THRESHOLD ? (
                  <div className="sub-pop-search-wrap" style={{ padding: 0, flex: 1 }}>
                    <Search size={12} className="sub-pop-search-ic" style={{ left: 9 }} />
                    <input
                      type="text"
                      className="sub-pop-search"
                      style={{ paddingLeft: 28, height: 26 }}
                      value={subQuery}
                      onChange={(e) => onSubQueryChange(e.target.value)}
                      placeholder="筛选子 Agent…"
                      aria-label="筛选子 Agent"
                    />
                  </div>
                ) : (
                  <span className="grow" />
                )}
                {workingCount > 0 ? (
                  <button
                    type="button"
                    className={`inst-pop-only-active${onlyWorking ? " on" : ""}`}
                    onClick={onToggleOnlyWorking}
                  >
                    进行中 {workingCount}
                  </button>
                ) : null}
              </div>
            ) : null}

            {isSwarmHive && mixedSubs.swarmWorkers.length > 0 ? (
              <SwarmHiveMapStrip
                overview={mixedSubs.swarmOverview}
                items={mixedSubs.swarmWorkers}
                agentKey={agent.key}
                defaultShowGraph
                onSelectWorker={(w) => { onSelectSub(w, []); closeMenu(); }}
                onOpenWorkerAside={(w) => { onOpenAside(w, []); closeMenu(); }}
              />
            ) : null}
            <SubagentMixedRegularSection
              deviceId={agent.deviceId}
              agentKey={agent.key}
              subs={subs}
              filteredSubs={filteredSubs}
              regularSubs={mixedSubs.subagents}
              hasSwarmSection={isSwarmHive && mixedSubs.swarmWorkers.length > 0}
              subsLoading={subsLoading}
              expanded={expanded}
              childrenMap={childrenMap}
              loadingMap={loadingMap}
              now={now}
              onToggleBranch={onToggleBranch}
              onSelectSub={onSelectSub}
              onOpenAside={onOpenAside}
              closeMenu={closeMenu}
            />
          </>
        )}
      </div>
    </>
  );
}

/**
 * Per-instance unified runtime controls for the pane header:
 * - Floating Overlay Dock capsule (`Layers`) toggling 0px-occlusion tuck/expand in 1 click
 * - Mint Radio trigger for listening ports (with crowded search/filter/group & sync feedback)
 * - Sky Activity trigger for live child processes
 * - Lav ListChecks trigger for Agent Todo checklist
 * - Agent Bot trigger for subagents
 * Automatically folds into a single compact summary capsule when `>= 3` categories are active
 * or when `@container panehead` is narrow (`<= 440px`).
 */
const RUNTIME_CACHE_MAX_ENTRIES = 64;
const cachedRuntimeByAgent = new Map<string, AgentRuntimeInfo>();
const cachedPortsByAgent = new Map<string, AgentListeningPort[]>();

/**
 * Builds a session- and shell-scoped cache key for `cachedRuntimeByAgent` so `/clear`,
 * agent restarts, harness swaps, or exits to a bare shell never hydrate stale zombie todos/runtime.
 */
export function buildRuntimeCacheKey(
  agent: Pick<Agent, "key" | "sessionKey" | "isShell" | "harness" | "sessionClearedAt"> & {
    exitedToShell?: boolean;
  },
): string {
  const sessionKey = typeof agent.sessionKey === "string" ? agent.sessionKey.trim() : "";
  const isShell = agent.isShell ? "1" : "0";
  const exitedToShell = agent.exitedToShell ? "1" : "0";
  const harness = typeof agent.harness === "string" ? agent.harness.trim().toLowerCase() : "";
  const clearedAt =
    typeof agent.sessionClearedAt === "number" && Number.isFinite(agent.sessionClearedAt)
      ? String(agent.sessionClearedAt)
      : "0";
  return `${agent.key}\u0000${sessionKey}\u0000${isShell}\u0000${exitedToShell}\u0000${harness}\u0000${clearedAt}`;
}

function writeBoundedCache<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > RUNTIME_CACHE_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export function InstanceRuntimePopover({
  agent,
  subHead,
  tabId,
  paneId,
  fallbackTodoList,
}: {
  agent: Agent;
  subHead?: SubagentHeadInfo | null;
  tabId?: string;
  paneId?: string;
  fallbackTodoList?: AgentTodoList | null;
}) {
  const toast = useToast();
  const localHostId = useLocalHostDeviceId();
  const clientCfg = useClientConfig();
  const swarmHiveEnabled = clientCfg.experimental?.swarmHiveView !== false;
  const exitedToShell = Boolean((agent as Agent & { exitedToShell?: boolean }).exitedToShell);
  const runtimeCacheKey = buildRuntimeCacheKey({
    key: agent.key,
    sessionKey: agent.sessionKey,
    isShell: Boolean(agent.isShell),
    exitedToShell,
    harness: agent.harness,
    sessionClearedAt: agent.sessionClearedAt,
  });
  const runtimeCacheKeyRef = useRef(runtimeCacheKey);
  runtimeCacheKeyRef.current = runtimeCacheKey;

  const [open, setOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<RuntimeTab>("ports");
  const [coords, setCoords] = useState<PopoverPos | null>(null);

  // Port state (hydrate synchronously from per-agent LRU cache to avoid empty flash on click)
  const [livePorts, setLivePorts] = useState<AgentListeningPort[] | null>(() => cachedPortsByAgent.get(agent.key) ?? null);
  const [portsLoading, setPortsLoading] = useState(false);
  const [portsUnsupported, setPortsUnsupported] = useState(false);
  const [stoppingPort, setStoppingPort] = useState<number | null>(null);
  const [portQuery, setPortQuery] = useState("");
  const [portProtocolFilter, setPortProtocolFilter] = useState<PortProtocolFilter>("all");
  const [cwdGroupOpen, setCwdGroupOpen] = useState(true);
  const [portOpenUi, setPortOpenUi] = useState<PortOpenUiState>({ openingPort: null, statusText: null });

  // Runtime (processes + todos) state scoped to session/shell/harness/clear identity
  const [liveRuntimeState, setLiveRuntime] = useState<{
    scopeKey: string;
    runtime: AgentRuntimeInfo | null;
  }>(() => ({
    scopeKey: runtimeCacheKey,
    runtime: cachedRuntimeByAgent.get(runtimeCacheKey) ?? null,
  }));
  const liveRuntime =
    liveRuntimeState.scopeKey === runtimeCacheKey
      ? liveRuntimeState.runtime
      : (cachedRuntimeByAgent.get(runtimeCacheKey) ?? null);
  const [runtimeLoading, setRuntimeLoading] = useState(false);
  const [runtimeUnsupported, setRuntimeUnsupported] = useState(false);
  const [procQuery, setProcQuery] = useState("");
  const [todoFilter, setTodoFilter] = useState<TodoStatusFilter>("all");

  // Subagent state
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [childrenMap, setChildrenMap] = useState<Record<string, SubSession[]>>({});
  const [loadingMap, setLoadingMap] = useState<Record<string, boolean>>({});
  const [subsLoading, setSubsLoading] = useState(false);
  const [fetchedSubs, setFetchedSubs] = useState<SubSession[] | null>(null);
  const [onlyWorking, setOnlyWorking] = useState(false);
  const [query, setQuery] = useState("");
  const [now, setNow] = useState(() => Date.now());

  const wrapRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const popId = useId();

  const floatingDockState = floatingDockStore.use((s) => s);
  const storeFallbackTodo = clientFallbackTodoStore.use((s) =>
    selectClientFallbackTodoForAgent(s, agent.key, agent.sessionKey, {
      harness: agent.harness,
      isShell: Boolean(agent.isShell),
      exitedToShell,
    }),
  );
  const overlaySummary = useMemo(
    () => selectFloatingOverlaySummary(floatingDockState, agent.key),
    [floatingDockState, agent.key],
  );
  const activeOverlayCount = overlaySummary.totalCount;

  const snapshotRuntime = (agent as AgentWithRuntime).runtime;
  const ports = livePorts ?? agent.listeningPorts ?? [];
  const processes = liveRuntime?.processes ?? snapshotRuntime?.processes ?? [];
  const todoList = useMemo(
    () =>
      agent.isShell || exitedToShell
        ? null
        : reconcileAgentTodoList(liveRuntime?.todoList, snapshotRuntime?.todoList, fallbackTodoList, storeFallbackTodo),
    [agent.isShell, exitedToShell, fallbackTodoList, liveRuntime?.todoList, snapshotRuntime?.todoList, storeFallbackTodo],
  );

  const subs = useMemo(
    () => (subHead?.rootSubs.length ? subHead.rootSubs : fetchedSubs ?? []),
    [fetchedSubs, subHead?.rootSubs],
  );
  useEffect(() => {
    if (subs.length > 0) setSwarmSubsSnapshot(agent.key, subs);
  }, [agent.key, subs]);
  const subTotalCount = Math.max(subHead?.knownCount ?? agent.subagents ?? 0, subs.length);
  const isSwarmHiveOuter = useMemo(
    () =>
      swarmHiveEnabled &&
      buildSwarmHiveOverview(agent.harness, subs, subTotalCount, { swarmWorkerCount: agent.swarmWorkers }).isSwarmHive,
    [agent.harness, agent.swarmWorkers, subTotalCount, subs, swarmHiveEnabled],
  );
  const workingCount =
    subs.length > 0 ? subs.filter((s) => s.status === "working").length : (agent.subagentsWorking ?? 0);
  const isLocalHost = Boolean(isTauri() && localHostId && agent.deviceId === localHostId);

  const activeTabId = shellStore.use((s) => s.active);
  const selectedSpace = shellStore.use((s) => s.selectedSpace);

  const filteredSubs = useMemo(() => {
    const q = query.trim().toLowerCase();
    return subs.filter((it) => {
      if (onlyWorking && it.status !== "working") return false;
      if (!q) return true;
      const d = parseSubagentDisplay(it);
      return (
        d.headline.toLowerCase().includes(q) ||
        (d.roleLabel?.toLowerCase().includes(q) ?? false) ||
        (it.model?.toLowerCase().includes(q) ?? false) ||
        (it.title?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [onlyWorking, query, subs]);

  useEffect(() => {
    setLivePorts(cachedPortsByAgent.get(agent.key) ?? null);
    setPortsUnsupported(false);
    setPortQuery("");
    setPortProtocolFilter("all");
    setCwdGroupOpen((agent.listeningPorts?.length ?? 0) <= CROWDED_PORTS_AUTO_COLLAPSE_CWD_TOTAL);
    setLiveRuntime({
      scopeKey: runtimeCacheKey,
      runtime: cachedRuntimeByAgent.get(runtimeCacheKey) ?? null,
    });
    setRuntimeLoading(false);
    setRuntimeUnsupported(false);
    setProcQuery("");
    setTodoFilter("all");
    setFetchedSubs(null);
    setChildrenMap({});
    setExpanded(new Set());
    setOnlyWorking(false);
    setQuery("");
    // Reset per-agent/session state on agent switch, session rotation, /clear, harness swap, or exit to shell — never wipe on routine snapshot polls.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent.key, agent.sessionKey, agent.isShell, exitedToShell, agent.harness, agent.sessionClearedAt]);

  useEffect(() => {
    setOpen(false);
  }, [activeTabId, agent.key, selectedSpace]);

  useEffect(() => {
    if (!open || workingCount === 0) return;
    setNow(Date.now());
    return subscribeSecondTick((ts) => setNow(ts));
  }, [open, workingCount]);

  const refreshPorts = useCallback(
    async (opts?: { silent?: boolean }) => {
      setPortsLoading(true);
      try {
        const res = await rpcCall(agent.deviceId, "agent.ports", { agent: agent.key, action: "list" }, PORT_RPC_TIMEOUT_MS);
        setPortsUnsupported(false);
        writeBoundedCache(cachedPortsByAgent, agent.key, res.ports);
        setLivePorts(res.ports);
      } catch (e) {
        if (isUnsupportedRpcError(e)) {
          setPortsUnsupported(true);
        } else if (!opts?.silent) {
          toast((e as Error)?.message || "刷新端口失败", true);
        }
      } finally {
        setPortsLoading(false);
      }
    },
    [agent.deviceId, agent.key, toast],
  );

  const refreshRuntime = useCallback(
    async (opts?: { silent?: boolean }) => {
      const reqScopeKey = runtimeCacheKey;
      setRuntimeLoading(true);
      try {
        const dynamicRpc = rpcCall as (
          deviceId: string,
          method: string,
          params: Record<string, unknown>,
          timeoutMs?: number,
        ) => Promise<unknown>;
        const raw = await dynamicRpc(agent.deviceId, "agent.runtime", { agent: agent.key }, RUNTIME_RPC_TIMEOUT_MS);
        if (runtimeCacheKeyRef.current !== reqScopeKey) return;
        setRuntimeUnsupported(false);
        const parsed = parseRuntimeRpcResponse(raw);
        if (parsed) {
          writeBoundedCache(cachedRuntimeByAgent, reqScopeKey, parsed);
          setLiveRuntime({ scopeKey: reqScopeKey, runtime: parsed });
        }
      } catch (e) {
        if (runtimeCacheKeyRef.current !== reqScopeKey) return;
        if (isUnsupportedRpcError(e)) {
          setRuntimeUnsupported(true);
        } else if (!opts?.silent) {
          logger.warn("runtime.rpc", `agent.runtime failed for ${agent.key}`, {
            hostId: agent.deviceId,
            error: (e as Error)?.message || "runtime_failed",
          });
        }
      } finally {
        if (runtimeCacheKeyRef.current === reqScopeKey) {
          setRuntimeLoading(false);
        }
      }
    },
    [agent.deviceId, agent.key, runtimeCacheKey],
  );

  const refreshSubs = useCallback(async () => {
    setSubsLoading(true);
    try {
      const res = await rpcCall(agent.deviceId, "session.children", { agent: agent.key }, PORT_RPC_TIMEOUT_MS);
      setFetchedSubs(res.sessions ?? []);
      subHead?.onRefresh?.();
    } catch {
      // ignore transient rpc errors
    } finally {
      setSubsLoading(false);
    }
  }, [agent.deviceId, agent.key, subHead]);

  const closeMenu = useCallback(() => setOpen(false), []);

  const selectTabInPopover = useCallback(
    (tab: RuntimeTab) => {
      setActiveTab(tab);
      if (tab === "subs" && subs.length === 0 && subTotalCount > 0) {
        void refreshSubs();
      } else if (tab === "ports" && ports.length === 0) {
        void refreshPorts({ silent: true });
      } else if ((tab === "processes" || tab === "todos") && !runtimeUnsupported) {
        void refreshRuntime({ silent: true });
      }
    },
    [ports.length, refreshPorts, refreshRuntime, refreshSubs, runtimeUnsupported, subTotalCount, subs.length],
  );

  const computePopoverPos = useCallback(
    (tab: RuntimeTab) => {
      const rect = resolveRuntimeAnchorRect(wrapRef.current);
      if (!rect) return;
      const prefHeight = tab === "subs" && isSwarmHiveOuter ? SWARM_HIVE_POPOVER_MAX_HEIGHT_PX : undefined;
      setCoords(clampPopoverPos(rect, RUNTIME_POPOVER_WIDTH_PX, prefHeight));
    },
    [isSwarmHiveOuter],
  );

  const openOn = useCallback(
    (tab: RuntimeTab) => {
      if (open && activeTab === tab) {
        setOpen(false);
        return;
      }
      computePopoverPos(tab);
      setOpen(true);
      selectTabInPopover(tab);
    },
    [activeTab, computePopoverPos, open, selectTabInPopover],
  );

  useEffect(() => {
    if (!open) return;
    computePopoverPos(activeTab);
  }, [activeTab, computePopoverPos, open]);

  useEffect(() => {
    if (!open) return;
    window.dispatchEvent(new CustomEvent("pocket:close-popovers", { detail: popId }));
    overlayStore.set((p) => ({ open: p.open + 1 }));
    const onPeerOpen = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== popId) setOpen(false);
    };
    const onDown = (e: Event) => {
      const target = e.target as Node | null;
      if (target && !wrapRef.current?.contains(target) && !popRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
      }
    };
    const onResize = (e?: Event) => {
      if (e?.type === "scroll") {
        const target = e.target as Node | null;
        if (target && popRef.current?.contains(target)) return;
      }
      computePopoverPos(activeTab);
    };
    window.addEventListener("pocket:close-popovers", onPeerOpen);
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onResize, true);
    return () => {
      window.removeEventListener("pocket:close-popovers", onPeerOpen);
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onResize, true);
      overlayStore.set((p) => ({ open: Math.max(0, p.open - 1) }));
    };
  }, [activeTab, computePopoverPos, open, popId]);

  const toggleBranch = useCallback(
    (item: SubSession) => {
      setExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(item.key)) {
          next.delete(item.key);
        } else {
          next.add(item.key);
          if (!childrenMap[item.key] && !loadingMap[item.key]) {
            setLoadingMap((m) => ({ ...m, [item.key]: true }));
            void rpcCall(agent.deviceId, "session.children", { agent: agent.key, sub: item.key }, PORT_RPC_TIMEOUT_MS)
              .then((res) => setChildrenMap((c) => ({ ...c, [item.key]: res.sessions ?? [] })))
              .catch(() => {})
              .finally(() => setLoadingMap((m) => ({ ...m, [item.key]: false })));
          }
        }
        return next;
      });
    },
    [agent.deviceId, agent.key, childrenMap, loadingMap],
  );

  const handleOpenPreview = (p: AgentListeningPort, inSplit = false) => {
    const url = p.url || `http://localhost:${p.port}`;
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    const remote = !isLocalHost;
    setPortOpenUi((prev) => transitionPortOpenState(prev, { type: "start", port: p.port, remote }));
    if (remote) {
      toast(`正在连接端口 :${p.port}…`);
      void openPortalSurface(agent.deviceId, {
        agent: agent.key,
        kind: "browser",
        url,
        title: p.title || `:${p.port} (${p.processName})`,
      })
        .then(() => {
          const ms = Math.max(0, Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0));
          const payload = { port: p.port, ms, remote: true, hostId: agent.deviceId, ok: true };
          if (ms >= PORT_OPEN_SLOW_WARN_MS) logger.warn("perf.port_open", `remote port :${p.port} opened (${ms}ms)`, payload);
          else logger.info("perf.port_open", `remote port :${p.port} opened (${ms}ms)`, payload);
          setOpen(false);
          toast(`已通过远端小窗打开 :${p.port}`);
        })
        .catch((e: Error) => {
          const ms = Math.max(0, Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0));
          logger.warn("perf.port_open", `remote port :${p.port} failed (${ms}ms)`, {
            port: p.port,
            ms,
            remote: true,
            hostId: agent.deviceId,
            ok: false,
            error: e.message || "open_failed",
          });
          toast(e.message || "打开远端端口失败", true);
        })
        .finally(() => {
          setPortOpenUi((prev) => transitionPortOpenState(prev, { type: "finish", port: p.port }));
        });
      return;
    }
    setOpen(false);
    if (inSplit && tabId && paneId) {
      splitTabPane(tabId, paneId, "right", {
        kind: "web",
        webId: `w:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        url,
        title: p.title || `localhost:${p.port}`,
        spaceKey: shellStore.get().selectedSpace,
      });
    } else {
      openWebTab(url, p.title || `localhost:${p.port}`, { spaceKey: shellStore.get().selectedSpace });
    }
    const ms = Math.max(0, Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0));
    logger.info("perf.port_open", `local port :${p.port} opened (${ms}ms)`, {
      port: p.port,
      ms,
      remote: false,
      hostId: agent.deviceId,
      ok: true,
    });
    setPortOpenUi((prev) => transitionPortOpenState(prev, { type: "finish", port: p.port }));
  };

  const handleStopPort = async (p: AgentListeningPort) => {
    setStoppingPort(p.port);
    try {
      const res = await rpcCall(
        agent.deviceId,
        "agent.ports",
        { agent: agent.key, action: "stop", pid: p.pid, port: p.port },
        PORT_RPC_TIMEOUT_MS,
      );
      setLivePorts(res.ports);
      toast(`已停止 :${p.port} (${p.processName})`);
      if (res.ports.length === 0 && subTotalCount === 0 && processes.length === 0 && !todoList) setOpen(false);
    } catch (e) {
      toast((e as Error).message || `停止 :${p.port} 失败`, true);
    } finally {
      setStoppingPort(null);
    }
  };

  const onTreeKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement)?.tagName === "INPUT") return;
    const nodes = popRef.current
      ? Array.from(popRef.current.querySelectorAll<HTMLElement>('[role="treeitem"]'))
      : [];
    if (!nodes.length) return;
    const idx = nodes.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      nodes[(idx + 1 + nodes.length) % nodes.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      nodes[(idx - 1 + nodes.length) % nodes.length]?.focus();
    }
  };

  const todoTotal = todoList?.summary.total ?? 0;
  const todoCompleted = todoList?.summary.completed ?? 0;
  const todoInProgress = todoList?.summary.inProgress ?? 0;
  const todoPending = todoList?.summary.pending ?? 0;
  const hasPorts = ports.length > 0;
  const hasProcesses = processes.length > 0;
  const hasTodos = todoTotal > 0;
  const hasSubs = subTotalCount > 0;
  const activeCategoryCount = [hasPorts, hasProcesses, hasTodos, hasSubs].filter(Boolean).length;

  const dynamicFacets = useMemo(
    () =>
      buildDynamicCapsuleFacets({
        ports,
        openingPort: portOpenUi.openingPort,
        processesCount: processes.length,
        todoCompleted,
        todoTotal,
        todoInProgress,
        todoPending,
        subTotalCount,
        workingSubCount: workingCount,
      }),
    [ports, portOpenUi.openingPort, processes.length, todoCompleted, todoTotal, todoInProgress, todoPending, subTotalCount, workingCount],
  );

  const [displayedFacetKind, setDisplayedFacetKind] = useState<RuntimeTab | null>(
    () => dynamicFacets[0]?.kind ?? null,
  );
  const [capsulePulsing, setCapsulePulsing] = useState(false);
  const prevFacetSigsRef = useRef<Partial<Record<RuntimeTab, string>>>({});
  const pulseTimerRef = useRef<number | null>(null);

  useEffect(() => {
    prevFacetSigsRef.current = {};
    setDisplayedFacetKind(dynamicFacets[0]?.kind ?? null);
    setCapsulePulsing(false);
    // Reset highlight cleanly on agent switch
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent.key]);

  useEffect(() => {
    const { kind, changed } = resolveNextDynamicFacetKind(
      dynamicFacets,
      displayedFacetKind,
      prevFacetSigsRef.current,
    );
    const nextSigs: Partial<Record<RuntimeTab, string>> = {};
    for (const f of dynamicFacets) nextSigs[f.kind] = f.signature;
    prevFacetSigsRef.current = nextSigs;

    if (kind !== displayedFacetKind) {
      setDisplayedFacetKind(kind);
    }
    if (changed && typeof window !== "undefined") {
      setCapsulePulsing(true);
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
      pulseTimerRef.current = window.setTimeout(() => {
        pulseTimerRef.current = null;
        setCapsulePulsing(false);
      }, DYNAMIC_CAPSULE_PULSE_MS);
    }
  }, [displayedFacetKind, dynamicFacets]);

  useEffect(() => {
    return () => {
      if (pulseTimerRef.current !== null) {
        window.clearTimeout(pulseTimerRef.current);
        pulseTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onOpenInspector = (ev: Event) => {
      const detail = (ev as CustomEvent<{ agentKey?: string; tab?: RuntimeTab }>).detail;
      if (!detail || detail.agentKey !== agent.key) return;
      const targetTab: RuntimeTab = detail.tab ?? "todos";
      computePopoverPos(targetTab);
      setOpen(true);
      selectTabInPopover(targetTab);
    };
    window.addEventListener(OPEN_RUNTIME_INSPECTOR_EVENT, onOpenInspector);
    return () => window.removeEventListener(OPEN_RUNTIME_INSPECTOR_EVENT, onOpenInspector);
  }, [agent.key, computePopoverPos, selectTabInPopover]);

  if (activeCategoryCount === 0 && activeOverlayCount === 0) return null;

  const foldRuntimeTriggers = activeCategoryCount >= CROWDED_TRIGGER_FOLD_THRESHOLD;
  const canNarrowFold = !foldRuntimeTriggers && activeCategoryCount >= 2;
  const currentFacet =
    dynamicFacets.find((f) => f.kind === displayedFacetKind) ?? dynamicFacets[0] ?? null;
  // Fixed spatial left-to-right order so the user's muscle memory always hits the exact category directly.
  const RAIL_ORDER: readonly RuntimeTab[] = ["ports", "processes", "todos", "subs"];
  const railFacets: DynamicCapsuleFacet[] = [];
  for (const kind of RAIL_ORDER) {
    const found = dynamicFacets.find((f) => f.kind === kind);
    if (found) railFacets.push(found);
  }
  const capsuleSummaryTitle =
    railFacets.length > 0
      ? `${railFacets.map((f) => f.summaryText).join(" · ")}（点击对应分格直达）`
      : "查看本实例端口、运行进程、任务清单与子 Agent";

  const refreshing =
    activeTab === "ports"
      ? portsLoading
      : activeTab === "subs"
        ? subsLoading
        : runtimeLoading;

  const renderFacetIcon = (facet: DynamicCapsuleFacet) => {
    switch (facet.kind) {
      case "ports":
        return (
          <Radio
            size={11}
            aria-hidden
            className={facet.urgent ? "rt-pin-spin spin" : ports.length > 0 ? "rt-ic-live-port" : undefined}
          />
        );
      case "processes":
        return <Activity size={11} aria-hidden className={processes.length > 0 ? "rt-ic-live-proc" : undefined} />;
      case "todos": {
        const todoDone = todoTotal > 0 && todoCompleted >= todoTotal;
        const todoLive = todoInProgress > 0;
        const todoIndeterminate = todoLive && todoCompleted === 0;
        return (
          <RadialTodoRing
            size={12}
            pct={facet.progressPct ?? 0}
            live={todoLive}
            done={todoDone}
            indeterminate={todoIndeterminate}
            arcClassName="inst-dyn-progress-fill"
          />
        );
      }
      case "subs":
        return isSwarmHiveOuter ? (
          <SwarmHexIcon size={12} className={facet.active ? "rt-ic-live-sub" : undefined} />
        ) : (
          <Bot size={11.5} aria-hidden className={facet.active ? "rt-ic-live-sub" : undefined} />
        );
    }
  };

  const compactRailValue = (facet: DynamicCapsuleFacet): string => {
    if (facet.kind === "ports") {
      if (portOpenUi.openingPort !== null) return `:${portOpenUi.openingPort}…`;
      if (ports.length === 1 && ports[0]) return `:${ports[0].port}`;
      return `${ports.length}`;
    }
    return facet.value;
  };

  const renderRuntimeRail = () => {
    if (railFacets.length === 0 || !currentFacet) return null;
    const testId = foldRuntimeTriggers
      ? "inst-summary-folded"
      : canNarrowFold
        ? "inst-summary-narrow"
        : "inst-summary-single";
    return (
      <div
        role="group"
        aria-label={capsuleSummaryTitle}
        className={`inst-btn summary inst-dyn-capsule inst-seg-rail${
          open ? " open" : ""
        }${capsulePulsing ? " is-pulsing" : ""}`}
        data-testid={testId}
        data-active-facet={currentFacet.kind}
        data-facet-count={railFacets.length}
      >
        {railFacets.map((facet, idx) => {
          const isOpenTab = open && activeTab === facet.kind;
          const val = compactRailValue(facet);
          const itemTitle = `${facet.summaryText} · 点击直达`;
          const isTodoDone = facet.kind === "todos" && todoTotal > 0 && todoCompleted >= todoTotal;
          const isRunningState =
            facet.active ||
            (facet.kind === "ports" && ports.length > 0) ||
            (facet.kind === "processes" && processes.length > 0);
          return (
            <span key={facet.kind} className="inst-rail-cell">
              {idx > 0 ? <span className="inst-dyn-dots inst-rail-sep" aria-hidden /> : null}
              <button
                type="button"
                className={`inst-rail-btn is-tone-${facet.tone}${
                  facet.kind === "subs" && isSwarmHiveOuter ? " is-swarm-hive" : ""
                }${
                  facet.active ? " is-live" : ""
                }${isRunningState ? " is-running" : " is-idle"}${
                  isTodoDone ? " is-done" : ""
                }${facet.urgent ? " is-connecting" : ""}${isOpenTab ? " is-open" : ""}`}
                aria-haspopup="dialog"
                aria-expanded={isOpenTab}
                aria-controls={isOpenTab ? popId : undefined}
                aria-label={itemTitle}
                title={itemTitle}
                data-testid={`inst-tab-btn-${facet.kind}`}
                data-facet-kind={facet.kind}
                data-state={isTodoDone ? "done" : isRunningState ? "running" : "idle"}
                onClick={() => openOn(facet.kind)}
              >
                <span className="inst-dyn-ic" aria-hidden>
                  {renderFacetIcon(facet)}
                </span>
                <span className="inst-dyn-val mono num">{val}</span>
              </button>
            </span>
          );
        })}
      </div>
    );
  };

  return (
    <>
      <div ref={wrapRef} className={`inst-triggers${canNarrowFold ? " can-narrow-fold" : ""}${activeOverlayCount > 0 ? " has-overlays" : ""}`}>
        {activeOverlayCount > 0 ? (
          <button
            type="button"
            className={`inst-btn overlays${overlaySummary.urgentHandoff ? " is-urgent" : overlaySummary.tucked ? " is-tucked" : ""}`}
            aria-pressed={overlaySummary.tucked}
            aria-label={overlaySummary.tucked ? `展开 ${activeOverlayCount} 个已收纳悬浮窗口` : `将 ${activeOverlayCount} 个悬浮窗口收入顶栏（0 遮挡）`}
            data-testid="inst-overlays-dock-btn"
            title={
              overlaySummary.tucked
                ? `展开 ${activeOverlayCount} 个已收纳悬浮窗口`
                : `将 ${activeOverlayCount} 个悬浮窗口收入顶栏（0 遮挡）`
            }
            onClick={() => toggleTuck(agent.key)}
          >
            <Layers size={11.5} aria-hidden />
            <span className="mono num">{activeOverlayCount}</span>
          </button>
        ) : null}

        {renderRuntimeRail()}
      </div>

      {open && coords && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={popRef}
              id={popId}
              role="dialog"
              aria-label="实例运行态检查器"
              className={`sub-pop${activeTab === "subs" && isSwarmHiveOuter ? " is-swarm-hive" : ""}`}
              style={{ top: coords.top, left: coords.left, width: coords.maxWidth, maxHeight: coords.maxHeight }}
              onKeyDown={onTreeKeyDown}
            >
              <InstanceRuntimePopoverContent
                agent={agent}
                activeTab={activeTab}
                onSelectTab={selectTabInPopover}
                onRefreshActiveTab={() => {
                  if (activeTab === "ports") void refreshPorts();
                  else if (activeTab === "subs") void refreshSubs();
                  else void refreshRuntime();
                }}
                refreshing={refreshing}
                ports={ports}
                portsLoading={portsLoading}
                portsUnsupported={portsUnsupported}
                portQuery={portQuery}
                onPortQueryChange={setPortQuery}
                portProtocolFilter={portProtocolFilter}
                onPortProtocolFilterChange={setPortProtocolFilter}
                cwdGroupOpen={cwdGroupOpen}
                onToggleCwdGroup={() => setCwdGroupOpen((v) => !v)}
                isLocalHost={isLocalHost}
                tabId={tabId}
                paneId={paneId}
                portOpenUi={portOpenUi}
                stoppingPort={stoppingPort}
                onOpenPreview={handleOpenPreview}
                onCopyUrl={(url) => {
                  void copyToClipboard(url);
                  toast(`已复制 ${url}`);
                }}
                onStopPort={(p) => void handleStopPort(p)}
                processes={processes}
                procQuery={procQuery}
                onProcQueryChange={setProcQuery}
                runtimeLoading={runtimeLoading}
                runtimeUnsupported={runtimeUnsupported}
                todoList={todoList}
                todoFilter={todoFilter}
                onTodoFilterChange={setTodoFilter}
                subs={subs}
                filteredSubs={filteredSubs}
                subTotalCount={subTotalCount}
                workingCount={workingCount}
                subsLoading={subsLoading}
                showSubsTab={subTotalCount > 0 || Boolean(subHead)}
                subQuery={query}
                onSubQueryChange={setQuery}
                onlyWorking={onlyWorking}
                onToggleOnlyWorking={() => setOnlyWorking((v) => !v)}
                expanded={expanded}
                childrenMap={childrenMap}
                loadingMap={loadingMap}
                now={now}
                onToggleBranch={toggleBranch}
                onSelectSub={(s, anc) => {
                  if (subHead) subHead.onSelectSub(s, anc);
                  else openSubagentAside(agent.key, s, [...anc, s]);
                }}
                onOpenAside={(s, anc) => {
                  if (subHead) subHead.onOpenAside(s, anc);
                  else openSubagentAside(agent.key, s, [...anc, s]);
                }}
                closeMenu={closeMenu}
              />
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
