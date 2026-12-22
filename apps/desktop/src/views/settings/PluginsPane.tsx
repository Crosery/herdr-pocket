import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Bell,
  Blocks,
  BookOpen,
  Check,
  Code,
  Copy,
  Database,
  Download,
  ExternalLink,
  FileText,
  FolderSearch,
  Globe,
  Monitor,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Stethoscope,
  Terminal,
  Trash2,
  Webhook,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import {
  ACTION_CHAIN_PLUGIN_ID,
  ACTION_CHAIN_PLUGIN_PACK,
  ACTION_CHAIN_PLUGIN_SEARCH_TEXT,
  OFFICIAL_ASSISTANT_PLUGIN_CATALOG,
  PLUGIN_AUDIENCE_META,
  getOfficialAssistantPluginMeta,
  resolveActionChainPluginState,
  resolveMarketplaceItemAudience,
  type AssistantPluginAudience,
  type AssistantPluginId,
  type AssistantWebhookTool,
  type DecisionBackendConfig,
  type HrpSkillStatusReport,
  type PluginIconName,
  type RpcResult,
} from "@herdr-pocket/protocol";
import {
  PocketBadge,
  PocketButton,
  PocketCard,
  PocketIconButton,
  PocketInput,
  PocketSelect,
  PocketSwitch,
  useToast,
} from "../../components/PocketUI";
import {
  AgentIconThemeStorePanel,
  ExtensionSourcesSection,
  FileIconThemeStorePanel,
  ThemeStorePanel,
} from "../../components/ThemeStorePanel";
import { setAutoWakeSleepingOnOpen, setDefaultAutoResumeEnabled } from "../../lib/autoResume";
import { assetUrl, openExternalUrl } from "../../lib/bridge";

import { resolveInkSceneArt } from "../../lib/assistantAvatarStore";
import {
  AI_BROWSER_HRP_SNIPPETS,
  fetchHostHrpSkillStatus,
  installHostHrpSkillOneClick,
  summarizeHrpSkillReadiness,
} from "../../lib/hrpOptional";
import {
  assistantStore,
  loadAssistantSettings,
  probeActionChainBackend,
  resolveAssistantPlugins,
  updateAssistantSettings,
} from "../../lib/assistant";
import {
  BUILT_IN_XIAOYANG_IDS,
  COMPUTER_USE_CLI_SNIPPETS,
  OPENCU_UPSTREAM,
  buildActionChainMarketplaceItem,
  buildComputerUseFallbackItem,
  buildPluginMarketplace,
  getInstalledWebhookPresets,
  installBuiltInPluginPack,
  installPluginFromStore,
  isActionChainPlugin,
  isAiBrowserPlugin,
  isComputerUsePlugin,
  pluginStore,
  resolveCapabilityPluginAvatarAsset,
  resolvePluginCardStatusBadge,
  resolvePluginUpstream,
  setInstalledPluginEnabled,
  uninstallPlugin,
  type PluginMarketplaceItem,
} from "../../lib/extensions";
import { localHostIdStore } from "../../lib/fonts";
import { clientConfigStore, setConfig, useClientConfig } from "../../lib/config";
import { isMockServer } from "../../lib/mock";
import { native, type CefRuntimeInstallStatus } from "../../lib/native";
import { rpcCall } from "../../lib/relay";
import { liveStore, settingsStore } from "../../lib/store";
import { refreshAllThemeSources, themeStore } from "../../lib/themes";
import { closeSettingsFrame, openAiBrowserTab, openSettingsFrame } from "../../shell/shellStore";
import { ActionChainPluginModal } from "./ActionChainPluginModal";
import {
  SdkPluginCenterSection,
  SdkPluginDetailView,
  useSdkPluginConfigsController,
} from "../../components/SdkPluginCenterSection";
import { SetHeading, SetRow } from "./rows";

export type MarketplaceTab = "all" | "themes" | "icon-themes" | "plugins" | "installed" | "sources";

const TAG_STYLE: CSSProperties = {
  fontSize: "calc(11px * var(--ts, 1))",
  color: "var(--muted)",
  background: "var(--surface-2)",
  border: "1px solid var(--divider)",
  borderRadius: 5,
  padding: "1px 6px",
  lineHeight: 1.45,
};

const PLUGIN_ICONS: Record<PluginIconName, typeof Globe> = {
  globe: Globe,
  monitor: Monitor,
  terminal: Terminal,
  database: Database,
  "folder-search": FolderSearch,
  "book-open": BookOpen,
  webhook: Webhook,
  bell: Bell,
  code: Code,
  "shield-alert": ShieldAlert,
  "file-text": FileText,
  sparkles: Sparkles,
  blocks: Blocks,
};

/** Built-in Agent & Harness workflow plugins configurable locally on desktop/mobile. */
const AGENT_WORKFLOW_PLUGINS_KEY = "herdr-pocket-workflow-plugins-v1";
const AGENT_WORKFLOW_PLUGINS: ReadonlyArray<{
  id: string;
  title: string;
  about: string;
  icon: typeof Globe;
  defaultOn: boolean;
}> = [
  {
    id: "hrp-task-bridge",
    title: "HRP 任务协同桥接",
    about: "支持从任务详情一键通过 HRP 派发执行，以及小羊助理 /task 快捷入单",
    icon: Sparkles,
    defaultOn: true,
  },
  {
    id: "auto-resume-guard",
    title: "临时错误自动续跑",
    about: "遇到限流或断网自动重试，登录或欠费错误立即停下",
    icon: RefreshCw,
    defaultOn: true,
  },
  {
    id: "sleeping-click-to-resume",
    title: "点击休眠会话自动唤醒",
    about: "重启后历史会话直接留在侧边栏并可读完整对话，点开或发消息自动唤醒。",
    icon: RefreshCw,
    defaultOn: true,
  },
  {
    id: "swarm-hive-orchestrator",
    title: "Antigravity 工蜂群协同",
    about: "提供侧边栏内嵌工蜂树、分组名册与按需星形拓扑视图",
    icon: Blocks,
    defaultOn: true,
  },
  {
    id: "quota-spend-sentinel",
    title: "多机额度与 API 花费哨兵",
    about: "自动区分 OAuth 订阅窗口与 API Key 花费，聚合全机项目与工具开销",
    icon: ShieldCheck,
    defaultOn: true,
  },
];

function loadWorkflowPluginPrefs(): Record<string, boolean> {
  const defaults: Record<string, boolean> = {};
  for (const p of AGENT_WORKFLOW_PLUGINS) defaults[p.id] = p.defaultOn;
  if (typeof localStorage === "undefined") return defaults;
  try {
    const raw = localStorage.getItem(AGENT_WORKFLOW_PLUGINS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const p of AGENT_WORKFLOW_PLUGINS) {
      if (typeof parsed[p.id] === "boolean") defaults[p.id] = parsed[p.id] as boolean;
    }
  } catch {
    // ignore
  }
  return defaults;
}

const CU_PERMISSION_POLL_INTERVAL_MS = 2_500;
const CU_INSTALL_RPC_TIMEOUT_MS = 180_000;
const CU_DOCTOR_RPC_TIMEOUT_MS = 30_000;
const CU_SETUP_RPC_TIMEOUT_MS = 30_000;
/** Bounded module-level + localStorage SWR cache capacity for per-host OpenCU & CEF status (zero cold first-entry flash). */
const MAX_CACHED_CU_STATUS_HOSTS = 32;
const PLUGINS_CEF_STATUS_STORAGE_KEY = "herdr.plugins.cefStatus.v1";
const PLUGINS_CU_STATUS_STORAGE_KEY = "herdr.plugins.cuStatusByHost.v1";
/** Fixed capability plugin avatar diameter (px) so icons never pop or shift layout on cold load. */
const CAPABILITY_PLUGIN_AVATAR_PX = 36;
/** Reserved badge row min-height (px) so async status badges never cause vertical card jump. */
const PLUGIN_CARD_BADGE_ROW_MIN_HEIGHT_PX = 24;
/** Reserved card footer min-height (px) so controls and badges keep stable geometry across refreshes. */
const PLUGIN_CARD_FOOT_MIN_HEIGHT_PX = 36;

function loadPersistedCefStatus(): CefRuntimeInstallStatus | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(PLUGINS_CEF_STATUS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Partial<CefRuntimeInstallStatus>;
    if (typeof rec.installed !== "boolean" || typeof rec.running !== "boolean") return null;
    // Never hydrate a stale in-progress download flag across cold app launches.
    return { ...(rec as CefRuntimeInstallStatus), downloading: false };
  } catch {
    return null;
  }
}

function persistCefStatus(next: CefRuntimeInstallStatus | null): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (!next) {
      localStorage.removeItem(PLUGINS_CEF_STATUS_STORAGE_KEY);
      return;
    }
    localStorage.setItem(PLUGINS_CEF_STATUS_STORAGE_KEY, JSON.stringify({ ...next, downloading: false }));
  } catch {
    // ignore storage errors
  }
}

function loadPersistedCuStatusMap(): Map<string, RpcResult<"cu.status">> {
  const out = new Map<string, RpcResult<"cu.status">>();
  if (typeof localStorage === "undefined") return out;
  try {
    const raw = localStorage.getItem(PLUGINS_CU_STATUS_STORAGE_KEY);
    if (!raw) return out;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
    for (const [hostId, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!hostId || !val || typeof val !== "object" || Array.isArray(val)) continue;
      const rec = val as Partial<RpcResult<"cu.status">>;
      if (typeof rec.platform !== "string" || typeof rec.installed !== "boolean") continue;
      out.set(hostId, {
        ...(rec as RpcResult<"cu.status">),
        sessions: Array.isArray(rec.sessions) ? rec.sessions : [],
        devices: Array.isArray(rec.devices) ? rec.devices : undefined,
      });
      if (out.size >= MAX_CACHED_CU_STATUS_HOSTS) break;
    }
  } catch {
    // ignore storage errors
  }
  return out;
}

function persistCuStatusMap(map: ReadonlyMap<string, RpcResult<"cu.status">>): void {
  if (typeof localStorage === "undefined") return;
  try {
    const obj: Record<string, RpcResult<"cu.status">> = {};
    for (const [k, v] of map.entries()) obj[k] = v;
    localStorage.setItem(PLUGINS_CU_STATUS_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // ignore storage errors
  }
}

let cachedCefStatus: CefRuntimeInstallStatus | null = loadPersistedCefStatus();
const cachedCuStatusByHost = loadPersistedCuStatusMap();
let prewarmInflight: Promise<void> | null = null;

function readCachedCefStatus(): CefRuntimeInstallStatus | null {
  if (!cachedCefStatus) {
    cachedCefStatus = loadPersistedCefStatus();
  }
  return cachedCefStatus;
}

function writeCachedCefStatus(next: CefRuntimeInstallStatus | null): void {
  cachedCefStatus = next;
  persistCefStatus(next);
}

function readCachedCuStatus(hostId: string): RpcResult<"cu.status"> | null {
  if (!hostId) return null;
  let hit = cachedCuStatusByHost.get(hostId) ?? null;
  if (!hit) {
    const persisted = loadPersistedCuStatusMap().get(hostId) ?? null;
    if (persisted) {
      cachedCuStatusByHost.set(hostId, persisted);
      hit = persisted;
    }
  }
  return hit;
}

function writeCachedCuStatus(hostId: string, next: RpcResult<"cu.status"> | null): void {
  if (!hostId) return;
  if (!next) {
    cachedCuStatusByHost.delete(hostId);
    persistCuStatusMap(cachedCuStatusByHost);
    return;
  }
  if (!cachedCuStatusByHost.has(hostId) && cachedCuStatusByHost.size >= MAX_CACHED_CU_STATUS_HOSTS) {
    const oldest = cachedCuStatusByHost.keys().next().value;
    if (oldest !== undefined) cachedCuStatusByHost.delete(oldest);
  }
  cachedCuStatusByHost.set(hostId, next);
  persistCuStatusMap(cachedCuStatusByHost);
}

/**
 * Quietly pre-warms CEF runtime status, preferred online host's `cu.status`, and the
 * extension catalog as soon as Settings opens so clicking `扩展市场` renders instantaneously
 * with zero layout jump or badge pop-in.
 */
export function prewarmPluginsPaneStatus(): Promise<void> {
  if (prewarmInflight) return prewarmInflight;
  const run = async () => {
    const tasks: Array<Promise<unknown>> = [];
    const server = settingsStore.get().server;
    if (server && !isMockServer(server)) {
      const anyLoaded = Object.values(themeStore.get().catalogs).some((c) => c.status !== "idle");
      if (!anyLoaded) {
        tasks.push(refreshAllThemeSources().catch(() => undefined));
      }
    }
    if (native.cefSupported()) {
      tasks.push(
        native
          .cefEngineStatus()
          .then((st) => {
            if (st) writeCachedCefStatus(st);
          })
          .catch(() => undefined),
      );
    }
    const devices = liveStore.get().devices;
    const localId = localHostIdStore.get();
    const hosts = Object.values(devices).filter((d) => d.kind === "host" && d.online);
    const preferredHost = hosts.find((d) => d.id === localId) ?? hosts[0];
    if (preferredHost) {
      tasks.push(
        rpcCall(preferredHost.id, "cu.status", { includeDevices: true }, 12_000)
          .then((res) => {
            if (res && typeof res === "object" && typeof res.platform === "string") {
              writeCachedCuStatus(preferredHost.id, {
                ...res,
                sessions: Array.isArray(res.sessions) ? res.sessions : [],
                devices: Array.isArray(res.devices) ? res.devices : undefined,
              });
            }
          })
          .catch(() => undefined),
      );
    }
    await Promise.all(tasks);
  };
  prewarmInflight = run().finally(() => {
    prewarmInflight = null;
  });
  return prewarmInflight;
}

function isSameSerializedStatus<T>(a: T | null, b: T | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}
const CU_SETUP_CHECK_IDS = new Set([
  "macos_permissions",
  "macos_codesign",
  "windows_agent_desktop",
  "windows_engine_doctor",
  "linux_engine_doctor",
]);

function hasPendingCuSetup(doctor: RpcResult<"cu.doctor"> | null): boolean {
  if (!doctor) return false;
  if (!doctor.installed) return true;
  return (Array.isArray(doctor.checks) ? doctor.checks : []).some(
    (chk) => CU_SETUP_CHECK_IDS.has(chk.id) && chk.status !== "ok",
  );
}

function slugifyHookId(raw: string, existing: AssistantWebhookTool[]): string {
  const base =
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 24) || "hook";
  const taken = new Set(existing.map((h) => h.id));
  if (!taken.has(base)) return base;
  let i = 2;
  while (taken.has(`${base.slice(0, 20)}_${i}`)) i += 1;
  return `${base.slice(0, 20)}_${i}`;
}

export function PluginsPane({
  embedded = false,
  initialTab = "all",
  initialExpandedId = null,
}: {
  embedded?: boolean;
  initialTab?: MarketplaceTab;
  initialExpandedId?: string | null;
} = {}) {
  const toast = useToast();
  const cfg = useClientConfig();
  const server = settingsStore.use((s) => s.server);
  const assistantSettings = assistantStore.use((s) => s.settings);
  const ts = themeStore.use((s) => s);
  const ps = pluginStore.use((s) => s);
  const devices = liveStore.use((s) => s.devices);
  const localHostId = localHostIdStore.use((s) => s);

  const [tab, setTab] = useState<MarketplaceTab>(initialTab);
  const [audienceFilter, setAudienceFilter] = useState<"all" | AssistantPluginAudience>("all");
  const [query, setQuery] = useState("");
  const [activeSdkPluginId, setActiveSdkPluginId] = useState<string | null>(initialExpandedId);
  const sdkController = useSdkPluginConfigsController(Boolean(server), assistantSettings.pluginConfigs);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const busyIdsRef = useRef<Set<string>>(new Set());
  const [cefStatus, setCefStatus] = useState<CefRuntimeInstallStatus | null>(() => readCachedCefStatus());
  const [cefBusy, setCefBusy] = useState(false);
  const [selectedCuHostId, setSelectedCuHostId] = useState<string>("");
  const initialCuHostId = useMemo(() => {
    const hosts = Object.values(devices).filter((d) => d.kind === "host");
    const onlineLocal = hosts.find((d) => d.online && d.id === localHostId);
    return onlineLocal?.id ?? hosts.find((d) => d.online)?.id ?? hosts[0]?.id ?? "";
  }, [devices, localHostId]);
  const [cuStatus, setCuStatus] = useState<RpcResult<"cu.status"> | null>(() =>
    readCachedCuStatus(initialCuHostId),
  );
  const [cuStatusError, setCuStatusError] = useState<string | null>(null);
  const [cuDoctor, setCuDoctor] = useState<RpcResult<"cu.doctor"> | null>(null);
  const [cuSetupNote, setCuSetupNote] = useState<string | null>(null);
  const [cuBusy, setCuBusy] = useState<"status" | "install" | "doctor" | "setup" | "toggle" | null>(null);
  const [cuModalOpen, setCuModalOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const cuStatusSeqRef = useRef(0);
  const prevCuNeedsSetupRef = useRef(false);
  const [addingHook, setAddingHook] = useState(false);
  const [hookName, setHookName] = useState("");
  const [hookDesc, setHookDesc] = useState("");
  const [hookUrl, setHookUrl] = useState("");
  const [hookSecret, setHookSecret] = useState("");
  const [cliModalOpen, setCliModalOpen] = useState(false);
  const [hrpSkillStatus, setHrpSkillStatus] = useState<HrpSkillStatusReport | null>(null);
  const [hrpSkillBusy, setHrpSkillBusy] = useState(false);
  const [actionChainModalOpen, setActionChainModalOpen] = useState(false);
  const [copiedSnippetId, setCopiedSnippetId] = useState<string | null>(null);
  const [workflowPluginState, setWorkflowPluginState] = useState<Record<string, boolean>>(() => loadWorkflowPluginPrefs());

  const toggleWorkflowPlugin = (id: string, next: boolean) => {
    if (id === "auto-resume-guard") setDefaultAutoResumeEnabled(next);
    if (id === "sleeping-click-to-resume") setAutoWakeSleepingOnOpen(next);
    setWorkflowPluginState((prev) => {
      const updated = { ...prev, [id]: next };
      if (typeof localStorage !== "undefined") {
        try {
          localStorage.setItem(AGENT_WORKFLOW_PLUGINS_KEY, JSON.stringify(updated));
        } catch {
          // ignore
        }
      }
      return updated;
    });
  };

  const markPluginBusy = useCallback((id: string, on: boolean) => {
    if (on) busyIdsRef.current.add(id);
    else busyIdsRef.current.delete(id);
    setBusyIds(new Set(busyIdsRef.current));
  }, []);

  const hostDevices = useMemo(() => {
    const list = Object.values(devices).filter((d) => d.kind === "host");
    list.sort((a, b) => {
      const aLocal = a.id === localHostId ? 1 : 0;
      const bLocal = b.id === localHostId ? 1 : 0;
      if (a.online !== b.online) return a.online ? -1 : 1;
      if (aLocal !== bLocal) return bLocal - aLocal;
      return (a.name || a.id).localeCompare(b.name || b.id);
    });
    return list;
  }, [devices, localHostId]);

  const targetCuHost = useMemo(() => {
    if (selectedCuHostId && devices[selectedCuHostId]?.kind === "host") return devices[selectedCuHostId];
    return hostDevices[0] ?? null;
  }, [devices, hostDevices, selectedCuHostId]);
  const targetCuHostId = targetCuHost?.id ?? "";
  const targetCuHostOnline = Boolean(targetCuHost?.online);

  const refreshCuStatus = useCallback(
    async (hostId = targetCuHostId, silent = true) => {
      const seq = ++cuStatusSeqRef.current;
      if (!hostId || !liveStore.get().devices[hostId]?.online) {
        setCuStatus(null);
        setCuStatusError(null);
        return;
      }
      if (!silent) setCuBusy("status");
      try {
        const res = await rpcCall(hostId, "cu.status", { includeDevices: true }, 12_000);
        if (cuStatusSeqRef.current !== seq) return;
        if (!res || typeof res !== "object" || typeof res.platform !== "string") {
          setCuStatus(null);
          setCuStatusError("当前主机尚未升级到支持 OpenCU 的版本");
          return;
        }
        const normalized: RpcResult<"cu.status"> = {
          ...res,
          sessions: Array.isArray(res.sessions) ? res.sessions : [],
          devices: Array.isArray(res.devices) ? res.devices : undefined,
        };
        writeCachedCuStatus(hostId, normalized);
        setCuStatus((prev) => (isSameSerializedStatus(prev, normalized) ? prev : normalized));
        setCuStatusError(null);
      } catch (e) {
        if (cuStatusSeqRef.current !== seq) return;
        setCuStatus(null);
        setCuStatusError(e instanceof Error ? e.message : "无法获取 OpenCU 状态");
        if (!silent) toast((e as Error).message || "刷新 OpenCU 状态失败", true);
      } finally {
        if (!silent && cuStatusSeqRef.current === seq) setCuBusy(null);
      }
    },
    [targetCuHostId, toast],
  );

  const refreshHrpSkillStatus = useCallback(
    async (hostId = targetCuHostId) => {
      if (!hostId || !liveStore.get().devices[hostId]?.online || isMockServer(server)) return;
      try {
        const report = await fetchHostHrpSkillStatus(rpcCall, hostId);
        setHrpSkillStatus(report);
      } catch {
        // Older hostd without skill.status RPC degrades gracefully.
      }
    },
    [server, targetCuHostId],
  );

  const handleInstallHrpSkillOneClick = useCallback(
    async (silent = false) => {
      if (!targetCuHostId || !targetCuHostOnline || isMockServer(server) || hrpSkillBusy) return;
      setHrpSkillBusy(true);
      try {
        const res = await installHostHrpSkillOneClick(rpcCall, targetCuHostId);
        setHrpSkillStatus(res.status);
        if (!silent) {
          const summary = summarizeHrpSkillReadiness(res.status);
          toast(summary.headline);
        }
      } catch (e) {
        if (!silent) {
          const raw = (e as Error).message || "";
          const friendly = /unknown method/i.test(raw)
            ? `「${targetCuHost?.name || targetCuHostId}」的本机服务版本较旧，请先在「电脑与中继」升级或切换到已升级的主机`
            : raw || "同步 Agent 技能失败";
          toast(friendly, true);
        }
      } finally {
        setHrpSkillBusy(false);
      }
    },
    [hrpSkillBusy, server, targetCuHostId, targetCuHostOnline, toast],
  );

  useEffect(() => {
    if (cliModalOpen && targetCuHostId && targetCuHostOnline) {
      void refreshHrpSkillStatus(targetCuHostId);
    }
  }, [cliModalOpen, refreshHrpSkillStatus, targetCuHostId, targetCuHostOnline]);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    if (server) void loadAssistantSettings().catch(() => undefined);
  }, [server]);

  useEffect(() => {
    if (isMockServer(server)) return;
    const anyLoaded = Object.values(themeStore.get().catalogs).some((c) => c.status !== "idle");
    if (!anyLoaded) void refreshAllThemeSources();
  }, [server]);

  useEffect(() => {
    if (!targetCuHostId || !targetCuHostOnline) {
      setCuStatus(null);
      setCuStatusError(null);
      return;
    }
    const cached = readCachedCuStatus(targetCuHostId);
    if (cached) {
      setCuStatus((prev) => (isSameSerializedStatus(prev, cached) ? prev : cached));
    }
    void refreshCuStatus(targetCuHostId, true);
  }, [refreshCuStatus, targetCuHostId, targetCuHostOnline]);

  useEffect(() => {
    if (!native.cefSupported()) return;
    let alive = true;
    const refresh = () => {
      void native.cefEngineStatus().then((st) => {
        if (alive && st) {
          writeCachedCefStatus(st);
          setCefStatus((prev) => (isSameSerializedStatus(prev, st) ? prev : st));
        }
      });
    };
    refresh();
    const off = native.onCefProgress((ev) => {
      if (!alive) return;
      setCefStatus((prev) => {
        const next = prev
          ? {
              ...prev,
              downloading: ev.downloading,
              progress: ev.progress,
              stage: ev.stage,
              error: ev.error,
            }
          : prev;
        if (next) writeCachedCefStatus(next);
        return next;
      });
      if (!ev.downloading) refresh();
    });
    return () => {
      alive = false;
      off();
    };
  }, []);

  const plugins = resolveAssistantPlugins(assistantSettings.plugins);
  const webhooks = assistantSettings.webhooks ?? [];
  const loadingCatalog = ts.sources.some((s) => s.enabled && ts.catalogs[s.id]?.status === "loading");

  const queryWords = useMemo(() => query.trim().toLowerCase().split(/\s+/).filter(Boolean), [query]);
  const matchesQuery = (hay: string) => queryWords.length === 0 || queryWords.every((w) => hay.toLowerCase().includes(w));

  const actionChainLocalInstalled = useMemo(
    () => ps.installed.some((p) => p.pack.id === ACTION_CHAIN_PLUGIN_ID),
    [ps.installed],
  );
  const actionChainState = useMemo(
    () =>
      resolveActionChainPluginState({
        localInstalled: actionChainLocalInstalled,
        enabled: assistantSettings.actionChainEnabled,
        backend: assistantSettings.actionChainBackend ?? null,
      }),
    [actionChainLocalInstalled, assistantSettings.actionChainBackend, assistantSettings.actionChainEnabled],
  );

  // Installable store/local plugin packs (includes AI Browser, Computer Use, Action-Chain, and custom imported capability packs; excludes only the 5 built-in xiaoyang-* manifests).
  const allStorePlugins = useMemo(() => buildPluginMarketplace(query, ps, ts), [query, ps, ts]);
  const downloadablePlugins = useMemo(() => {
    const list: PluginMarketplaceItem[] = [];
    let hasAiBrowser = false;
    let hasComputerUse = false;
    let hasActionChain = false;
    for (const p of allStorePlugins) {
      if (BUILT_IN_XIAOYANG_IDS.has(p.id)) continue;
      const isAiBrowser = isAiBrowserPlugin(p);
      const isComputerUse = isComputerUsePlugin(p);
      const isActionChain = isActionChainPlugin(p);
      if (isAiBrowser) hasAiBrowser = true;
      if (isComputerUse) hasComputerUse = true;
      if (isActionChain) hasActionChain = true;
      // Preserve legacy/config installs where config.plugins.aiBrowser, config.plugins.computerUse, or relay actionChainEnabled was already enabled.
      const installed = isAiBrowser
        ? p.installed || cfg.plugins.aiBrowser
        : isComputerUse
          ? p.installed || cfg.plugins.computerUse
          : isActionChain
            ? actionChainState.installed
            : p.installed;
      const enabled = isAiBrowser
        ? cfg.plugins.aiBrowser && (p.installed ? p.enabled : true)
        : isComputerUse
          ? cfg.plugins.computerUse && (p.installed ? p.enabled : true)
          : isActionChain
            ? actionChainState.enabled
            : p.enabled;
      if (tab === "installed" && !installed) continue;
      list.push({
        ...p,
        ...(isComputerUse ? { icon: "monitor" as const, upstream: resolvePluginUpstream(p) } : {}),
        installed,
        enabled,
      });
    }
    // First-party plugin: listed even when the store catalog is unreachable, so it can always be (re)installed.
    if (
      !hasAiBrowser &&
      (cfg.plugins.aiBrowser || (native.cefSupported() && tab !== "installed")) &&
      matchesQuery("ai-browser AI 浏览器 browser cdp")
    ) {
      list.unshift({
        id: "ai-browser",
        name: "AI Browser",
        nameZh: "AI 浏览器",
        version: "1.0.0",
        category: "capability",
        icon: "globe",
        descriptionZh: "跨平台浏览器，支持操作流与接口抓包",
        tags: ["browser", "cdp"],
        platforms: ["desktop", "h5", "mobile"],
        capability: { pocketPluginId: "ai-browser", assistantPluginId: "browser", cli: "hrp plugin browser" },
        installed: cfg.plugins.aiBrowser,
        enabled: cfg.plugins.aiBrowser,
        source: "store",
      });
    }
    // Optional OpenCU Computer Use plugin: listed even when offline, with explicit Daily-AC/opencu MIT attribution.
    if (
      !hasComputerUse &&
      (cfg.plugins.computerUse || tab !== "installed") &&
      matchesQuery("computer-use 跨端桌面操控 OpenCU Daily-AC opencu MIT desktop android automation hrp cu")
    ) {
      const cuItem = buildComputerUseFallbackItem(cfg.plugins.computerUse);
      const aiIdx = list.findIndex((x) => isAiBrowserPlugin(x));
      if (aiIdx >= 0) list.splice(aiIdx + 1, 0, cuItem);
      else list.unshift(cuItem);
    }
    // Optional Action-Chain fast decision plugin: NOT pre-installed by default, listed in 扩展市场 even offline.
    if (
      !hasActionChain &&
      (actionChainState.installed || tab !== "installed") &&
      matchesQuery(ACTION_CHAIN_PLUGIN_SEARCH_TEXT)
    ) {
      const acItem = buildActionChainMarketplaceItem({
        installed: actionChainState.installed,
        enabled: actionChainState.enabled,
      });
      const cuIdx = list.findIndex((x) => isComputerUsePlugin(x));
      const aiIdx = list.findIndex((x) => isAiBrowserPlugin(x));
      if (cuIdx >= 0) list.splice(cuIdx + 1, 0, acItem);
      else if (aiIdx >= 0) list.splice(aiIdx + 1, 0, acItem);
      else list.unshift(acItem);
    }
    return list;
  }, [actionChainState.enabled, actionChainState.installed, allStorePlugins, cfg.plugins.aiBrowser, cfg.plugins.computerUse, queryWords, tab]);

  const webhookPresets = useMemo(() => getInstalledWebhookPresets(ps), [ps]);

  const filteredWorkflowPlugins = useMemo(
    () =>
      AGENT_WORKFLOW_PLUGINS.filter((item) => {
        if (tab === "installed" && (workflowPluginState[item.id] ?? item.defaultOn) !== true) {
          return false;
        }
        return matchesQuery(`${item.id} ${item.title} ${item.about} 智能体协同 智能体专用`);
      }),
    [queryWords, tab, workflowPluginState],
  );

  const { sharedCapabilityPlugins, notificationPlugins, extraAssistantStorePlugins, extraAgentStorePlugins } = useMemo(() => {
    const shared: typeof downloadablePlugins = [];
    const notify: typeof downloadablePlugins = [];
    const extraAsst: typeof downloadablePlugins = [];
    const extraAgent: typeof downloadablePlugins = [];
    for (const item of downloadablePlugins) {
      const aud = resolveMarketplaceItemAudience(item);
      if (item.category === "webhook") {
        notify.push(item);
      } else if (aud === "shared") {
        shared.push(item);
      } else if (aud === "agent") {
        extraAgent.push(item);
      } else {
        extraAsst.push(item);
      }
    }
    return {
      sharedCapabilityPlugins: shared,
      notificationPlugins: notify,
      extraAssistantStorePlugins: extraAsst,
      extraAgentStorePlugins: extraAgent,
    };
  }, [downloadablePlugins]);

  const audienceCounts = useMemo(() => {
    const matchCatalog = (aud: "assistant" | "shared") =>
      OFFICIAL_ASSISTANT_PLUGIN_CATALOG.filter((entry) => {
        if (entry.audience !== aud) return false;
        if (tab === "installed" && plugins[entry.id] !== true) return false;
        if (queryWords.length === 0) return true;
        const audLabel = PLUGIN_AUDIENCE_META[entry.audience].labelZh;
        const hay = `${entry.id} ${entry.name} ${entry.nameZh} ${entry.summary} ${entry.summaryZh} ${entry.category} ${audLabel} ${entry.tools.join(" ")}`.toLowerCase();
        return queryWords.every((w) => hay.includes(w));
      }).length;
    const assistantSdk = matchCatalog("assistant");
    const sharedSdk = matchCatalog("shared");
    const assistant = assistantSdk + notificationPlugins.length + extraAssistantStorePlugins.length;
    const shared = sharedSdk + sharedCapabilityPlugins.length;
    const agent = filteredWorkflowPlugins.length + extraAgentStorePlugins.length;
    return {
      all: assistant + shared + agent,
      assistant,
      shared,
      agent,
      assistantSdk,
      sharedSdk,
    };
  }, [
    extraAgentStorePlugins.length,
    extraAssistantStorePlugins.length,
    filteredWorkflowPlugins.length,
    notificationPlugins.length,
    plugins,
    queryWords,
    sharedCapabilityPlugins.length,
    tab,
  ]);

  const syncAiBrowserState = async (enabled: boolean) => {
    await setConfig("plugins.aiBrowser", enabled);
    if (server && plugins.browser !== enabled) {
      await updateAssistantSettings({ plugins: { ...plugins, browser: enabled } }).catch(() => undefined);
    }
  };

  const syncComputerUseState = async (enabled: boolean) => {
    await setConfig("plugins.computerUse", enabled);
    if (targetCuHostId && targetCuHostOnline) {
      void refreshCuStatus(targetCuHostId, true);
    }
  };

  const syncActionChainState = async (enabled: boolean, opts?: { clearBackend?: boolean }) => {
    if (server) {
      await updateAssistantSettings({
        actionChainEnabled: enabled,
        ...(opts?.clearBackend ? { actionChainBackend: null } : {}),
      });
      return;
    }
    const prev = assistantStore.get().settings;
    const next = { ...prev, actionChainEnabled: enabled };
    if (opts?.clearBackend) delete next.actionChainBackend;
    assistantStore.set({ settings: next });
  };

  const handleSaveActionChainBackend = async (
    backend: DecisionBackendConfig,
    opts?: { apiKey?: string | null; enable?: boolean },
  ) => {
    const nextEnabled = opts?.enable === true ? true : actionChainState.enabled;
    if (!ps.installed.some((p) => p.pack.id === ACTION_CHAIN_PLUGIN_ID)) {
      installBuiltInPluginPack(ACTION_CHAIN_PLUGIN_PACK, nextEnabled);
    } else if (opts?.enable === true && !actionChainState.enabled) {
      setInstalledPluginEnabled(ACTION_CHAIN_PLUGIN_ID, true);
    }
    if (server) {
      await updateAssistantSettings({
        actionChainBackend: backend,
        ...(opts?.enable === true ? { actionChainEnabled: true } : {}),
        ...(opts?.apiKey !== undefined ? { actionChainApiKey: opts.apiKey } : {}),
      });
    } else {
      const prev = assistantStore.get().settings;
      assistantStore.set({
        settings: {
          ...prev,
          actionChainBackend: backend,
          ...(opts?.enable === true ? { actionChainEnabled: true } : {}),
        },
      });
    }
    if (opts?.apiKey !== null) {
      toast(opts?.enable ? "已保存并启用行动链决策模型" : "已保存行动链决策模型参数");
    }
  };

  const handleClearActionChainApiKey = async () => {
    if (server) {
      await updateAssistantSettings({ actionChainApiKey: null });
    } else {
      const prev = assistantStore.get().settings;
      assistantStore.set({
        settings: {
          ...prev,
          actionChainHasApiKey: false,
          actionChainKeyPreview: "",
        },
      });
    }
  };

  const handleInstallPlugin = async (item: PluginMarketplaceItem) => {
    if (busyIdsRef.current.has(item.id)) return;
    const target = item.updateAvailable ?? item.store;
    const isAiBrowser = isAiBrowserPlugin(item);
    const isComputerUse = isComputerUsePlugin(item);
    const isActionChain = isActionChainPlugin(item);
    if (!target && !isAiBrowser && !isComputerUse && !isActionChain) {
      toast(`「${item.nameZh}」暂未关联在线安装包，请检查扩展源后重试`, true);
      return;
    }
    markPluginBusy(item.id, true);
    try {
      const pack = target
        ? await installPluginFromStore(target.sourceId, target.entry)
        : isActionChain
          ? installBuiltInPluginPack(ACTION_CHAIN_PLUGIN_PACK, true)
          : null;
      const name = pack?.nameZh ?? item.nameZh;
      if (isActionChain) {
        await syncActionChainState(true);
        setActionChainModalOpen(true);
        toast(`已安装「${name}」，可在此设置决策模型与运行桌面自检`);
        return;
      }
      if (isAiBrowser) {
        await syncAiBrowserState(true);
        if (targetCuHostId && targetCuHostOnline && !isMockServer(server)) {
          void installHostHrpSkillOneClick(rpcCall, targetCuHostId)
            .then((res) => setHrpSkillStatus(res.status))
            .catch(() => undefined);
        }
        // Installing the AI browser also downloads (or updates) the engine it runs on.
        if (native.cefSupported()) {
          const currentCefStatus =
            cefStatus ?? (await native.cefEngineStatus().catch(() => null));
          if (currentCefStatus) {
            setCefStatus(currentCefStatus);
          }
          if (
            currentCefStatus &&
            (!currentCefStatus.installed || currentCefStatus.needsUpdate) &&
            !currentCefStatus.downloading
          ) {
            toast(`已安装「${name}」，正在下载内核`);
            void handleInstallCefRuntime();
            return;
          }
        }
      }
      if (isComputerUse) {
        await syncComputerUseState(true);
        if (targetCuHostId && targetCuHostOnline && !isMockServer(server)) {
          void installHostHrpSkillOneClick(rpcCall, targetCuHostId)
            .then((res) => setHrpSkillStatus(res.status))
            .catch(() => undefined);
        }
        if (targetCuHostId && targetCuHostOnline) {
          setCuModalOpen(true);
          if (!cuStatus?.installed) {
            toast(`已启用「${name}」，正在自动安装 OpenCU 运行时并引导权限授权…`);
            void handleInstallOpenCuRuntime(false);
            return;
          }
          // Already installed: inspect permissions and auto-trigger setup wizard if missing.
          const doc = await rpcCall(targetCuHostId, "cu.doctor", {}, CU_DOCTOR_RPC_TIMEOUT_MS).catch(() => null);
          if (doc) {
            setCuDoctor(doc);
            if (!isRemoteCuHost && hasPendingCuSetup(doc)) {
              toast(`已启用「${name}」，检测到系统权限待授权，正在自动启动 OpenCU Setup…`);
              void handleSetupOpenCu("all", true);
              return;
            }
          }
        }
      }
      toast(`${item.installed ? "已更新" : "已安装"}「${name}」`);
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      markPluginBusy(item.id, false);
    }
  };

  const handleTogglePlugin = async (item: PluginMarketplaceItem, next: boolean) => {
    if (busyIdsRef.current.has(item.id)) return;
    markPluginBusy(item.id, true);
    try {
      if (ps.installed.some((p) => p.pack.id === item.id)) {
        setInstalledPluginEnabled(item.id, next);
      }
      if (isAiBrowserPlugin(item)) {
        await syncAiBrowserState(next);
      }
      if (isComputerUsePlugin(item)) {
        await syncComputerUseState(next);
      }
      if (isActionChainPlugin(item)) {
        if (!ps.installed.some((p) => p.pack.id === ACTION_CHAIN_PLUGIN_ID)) {
          installBuiltInPluginPack(ACTION_CHAIN_PLUGIN_PACK, next);
        }
        await syncActionChainState(next);
      }
      toast(next ? `已启用「${item.nameZh}」` : `已停用「${item.nameZh}」`);
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      markPluginBusy(item.id, false);
    }
  };

  const handleUninstallPlugin = async (item: PluginMarketplaceItem) => {
    if (busyIdsRef.current.has(item.id)) return;
    markPluginBusy(item.id, true);
    try {
      uninstallPlugin(item.id);
      if (isAiBrowserPlugin(item)) {
        await syncAiBrowserState(false);
        if (native.cefSupported()) {
          if (cefStatus?.source === "installed") {
            const st = await native.cefEngineUninstall(false).catch(() => null);
            if (st) setCefStatus(st);
          } else if (cefStatus?.running) {
            const st = await native.cefEngineStop().catch(() => null);
            if (st) setCefStatus(st);
          }
        }
      }
      if (isComputerUsePlugin(item)) {
        await syncComputerUseState(false);
      }
      if (isActionChainPlugin(item)) {
        await syncActionChainState(false, { clearBackend: true });
      }
      toast(`已卸载「${item.nameZh}」`);
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      markPluginBusy(item.id, false);
    }
  };

  const isRemoteCuHost = Boolean(targetCuHostId && localHostId && targetCuHostId !== localHostId);

  const handleToggleCuHostEnabled = async (enabled: boolean) => {
    if (isRemoteCuHost && targetCuHostId) {
      if (!targetCuHostOnline) {
        toast("请先连接目标在线主机再切换插件开关", true);
        return;
      }
      setCuBusy("toggle");
      try {
        await rpcCall(targetCuHostId, "cu.setEnabled", { enabled, actor: "user" }, 15_000);
        await refreshCuStatus(targetCuHostId, true);
        toast(enabled ? `已在「${targetCuHost?.name || targetCuHostId}」启用 OpenCU` : `已在「${targetCuHost?.name || targetCuHostId}」停用 OpenCU`);
      } catch (e) {
        toast((e as Error).message || "切换远端主机 OpenCU 开关失败", true);
      } finally {
        setCuBusy(null);
      }
      return;
    }
    const cuCard =
      downloadablePlugins.find((p) => isComputerUsePlugin(p)) ??
      buildComputerUseFallbackItem(cfg.plugins.computerUse);
    await handleTogglePlugin(cuCard, enabled);
  };

  const handleSetupOpenCu = useCallback(
    async (
      action: "all" | "accessibility" | "screen_recording" | "reveal_app" | "agent_desktop" = "all",
      openSettings = true,
    ) => {
      if (!targetCuHostId || !targetCuHostOnline) {
        toast("请先连接在线主机再运行权限授权向导", true);
        return;
      }
      setCuBusy("setup");
      try {
        const res = await rpcCall(
          targetCuHostId,
          "cu.setup",
          { actor: "user", action, openSettings },
          CU_SETUP_RPC_TIMEOUT_MS,
        );
        if (res.doctor) setCuDoctor(res.doctor);
        setCuSetupNote(res.note || null);
        setCuModalOpen(true);
        toast(res.note || (res.needsSetup ? "请按系统提示完成权限授权" : "OpenCU 权限与初始化已就绪"), !res.ok);
        await refreshCuStatus(targetCuHostId, true);
      } catch (e) {
        toast((e as Error).message || "启动 OpenCU 权限授权向导失败", true);
      } finally {
        setCuBusy(null);
      }
    },
    [refreshCuStatus, targetCuHostId, targetCuHostOnline, toast],
  );

  const handleInstallOpenCuRuntime = async (force = false) => {
    if (!targetCuHostId || !targetCuHostOnline) {
      toast("请先连接在线主机再安装 OpenCU 运行时", true);
      return;
    }
    setCuBusy("install");
    try {
      const res = await rpcCall(
        targetCuHostId,
        "cu.install",
        { actor: "user", ...(force ? { force: true } : {}) },
        CU_INSTALL_RPC_TIMEOUT_MS,
      );
      if (!isRemoteCuHost && !clientConfigStore.get().config.plugins.computerUse) {
        await syncComputerUseState(true).catch(() => undefined);
      }
      await refreshCuStatus(targetCuHostId, true);
      let doctor = res.doctor ?? null;
      if (res.ok && !doctor) {
        doctor = await rpcCall(targetCuHostId, "cu.doctor", {}, CU_DOCTOR_RPC_TIMEOUT_MS).catch(() => null);
      }
      if (doctor) setCuDoctor(doctor);
      const needsSetup = res.needsSetup ?? hasPendingCuSetup(doctor);
      if (res.ok) {
        setCuModalOpen(true);
        if (needsSetup && !isRemoteCuHost) {
          toast(`OpenCU v${res.version} 安装完成，正在自动启动系统权限授权向导 (Setup)…`);
          try {
            const setupRes = await rpcCall(
              targetCuHostId,
              "cu.setup",
              { actor: "user", action: "all", openSettings: true },
              CU_SETUP_RPC_TIMEOUT_MS,
            );
            if (setupRes.doctor) setCuDoctor(setupRes.doctor);
            setCuSetupNote(setupRes.note || null);
          } catch (setupErr) {
            setCuSetupNote((setupErr as Error).message || "请点击下方「一键 Setup 并打开系统授权」完成授权");
          }
        } else if (needsSetup) {
          setCuSetupNote("远端主机 OpenCU 已安装，请在该主机桌面完成系统权限授权，或点击下方一键启动授权向导。");
          toast(`OpenCU v${res.version} 已安装，请在目标主机完成权限授权`);
        } else {
          setCuSetupNote("OpenCU 运行时与系统权限已全部就绪。");
          toast(`OpenCU v${res.version} 运行时与权限已全部就绪`);
        }
      } else {
        toast(res.note || "安装 OpenCU 运行时失败", true);
      }
    } catch (e) {
      toast((e as Error).message || "安装 OpenCU 运行时失败", true);
    } finally {
      setCuBusy(null);
    }
  };

  const handleDoctorOpenCu = async () => {
    if (!targetCuHostId || !targetCuHostOnline) {
      toast("请先连接在线主机再运行环境诊断", true);
      return;
    }
    setCuBusy("doctor");
    try {
      const res = await rpcCall(targetCuHostId, "cu.doctor", {}, CU_DOCTOR_RPC_TIMEOUT_MS);
      setCuDoctor(res);
      setCuModalOpen(true);
      toast(res.ok ? "OpenCU 环境诊断通过" : "OpenCU 环境诊断发现待处理项", !res.ok);
    } catch (e) {
      toast((e as Error).message || "OpenCU 环境诊断失败", true);
    } finally {
      setCuBusy(null);
    }
  };

  const cuNeedsSetup = useMemo(() => hasPendingCuSetup(cuDoctor), [cuDoctor]);

  // Automatically inspect OpenCU permissions when opening the modal on an installed host.
  useEffect(() => {
    if (!cuModalOpen || !targetCuHostId || !targetCuHostOnline || !cuStatus?.installed || cuDoctor) return;
    let alive = true;
    void rpcCall(targetCuHostId, "cu.doctor", {}, CU_DOCTOR_RPC_TIMEOUT_MS)
      .then((res) => {
        if (alive) setCuDoctor(res);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [cuDoctor, cuModalOpen, cuStatus?.installed, targetCuHostId, targetCuHostOnline]);

  // Live auto-polling while waiting for OS permissions so badges turn green immediately once granted.
  useEffect(() => {
    const wasPending = prevCuNeedsSetupRef.current;
    prevCuNeedsSetupRef.current = cuNeedsSetup;
    if (wasPending && !cuNeedsSetup && cuModalOpen && cuDoctor?.installed) {
      setCuSetupNote("OpenCU 系统权限已全部授权就绪！");
      toast("OpenCU 系统权限已全部授权就绪");
      if (targetCuHostId && targetCuHostOnline) {
        void refreshCuStatus(targetCuHostId, true);
      }
    }
  }, [cuDoctor?.installed, cuModalOpen, cuNeedsSetup, refreshCuStatus, targetCuHostId, targetCuHostOnline, toast]);

  useEffect(() => {
    if (!cuModalOpen || !targetCuHostId || !targetCuHostOnline || !cuStatus?.installed || !cuNeedsSetup) return;
    let alive = true;
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void rpcCall(targetCuHostId, "cu.doctor", {}, CU_DOCTOR_RPC_TIMEOUT_MS)
        .then((res) => {
          if (alive) setCuDoctor(res);
        })
        .catch(() => {});
    }, CU_PERMISSION_POLL_INTERVAL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [cuModalOpen, cuNeedsSetup, cuStatus?.installed, targetCuHostId, targetCuHostOnline]);

  const handleInstallCefRuntime = async () => {
    setCefBusy(true);
    try {
      const st = await native.cefEngineInstall();
      setCefStatus(st);
      if (!clientConfigStore.get().config.plugins.aiBrowser) {
        await syncAiBrowserState(true).catch(() => undefined);
      }
      toast(st.running ? "CEF 158 内核已就绪" : "CEF 158 内核已安装");
    } catch (e) {
      toast((e as Error).message || "下载 CEF 内核失败", true);
      const st = await native.cefEngineStatus().catch(() => null);
      if (st) setCefStatus(st);
    } finally {
      setCefBusy(false);
    }
  };

  const handleStartCefRuntime = async () => {
    setCefBusy(true);
    try {
      const st = await native.cefEngineStart();
      setCefStatus(st);
      if (!clientConfigStore.get().config.plugins.aiBrowser) {
        await syncAiBrowserState(true).catch(() => undefined);
      }
      toast("CEF 158 内核已启动");
    } catch (e) {
      toast((e as Error).message || "启动 CEF 内核失败", true);
    } finally {
      setCefBusy(false);
    }
  };

  const handleOpenAiBrowser = () => {
    const localId = localHostIdStore.get();
    const devs = liveStore.get().devices;
    const hostId =
      (localId && devs[localId]?.online ? localId : "") ||
      Object.values(devs).find((d) => d.kind === "host" && d.online)?.id ||
      Object.values(devs).find((d) => d.kind === "host")?.id ||
      "";
    if (!hostId) {
      toast("请先连接主机", true);
      return;
    }
    if (!clientConfigStore.get().config.plugins.aiBrowser) {
      void syncAiBrowserState(true).catch(() => undefined);
    }
    closeSettingsFrame();
    openAiBrowserTab(hostId, "ai-1", "AI 浏览器", { focus: true });
  };

  const toggleAssistantPlugin = async (id: AssistantPluginId, next: boolean) => {
    if (!server) {
      toast("请先连接中继", true);
      return;
    }
    setSavingKey(id);
    try {
      await updateAssistantSettings({ plugins: { ...plugins, [id]: next } });
      toast(next ? "已启用" : "已关闭");
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setSavingKey(null);
    }
  };

  const addWebhook = async () => {
    const name = hookName.trim();
    const url = hookUrl.trim();
    if (!name || !url) {
      toast("请填写名称与地址", true);
      return;
    }
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("地址需以 http:// 或 https:// 开头");
      }
    } catch (e) {
      toast((e as Error).message || "地址格式错误", true);
      return;
    }
    setSavingKey("webhooks");
    try {
      const next: AssistantWebhookTool[] = [
        ...webhooks,
        {
          id: slugifyHookId(name, webhooks),
          name,
          description: hookDesc.trim() || name,
          url,
          ...(hookSecret.trim() ? { secretHeader: hookSecret.trim() } : {}),
        },
      ];
      await updateAssistantSettings({
        plugins: { ...plugins, webhooks: true },
        webhooks: next,
      });
      setHookName("");
      setHookDesc("");
      setHookUrl("");
      setHookSecret("");
      setAddingHook(false);
      toast(`已添加「${name}」`);
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setSavingKey(null);
    }
  };

  const removeWebhook = async (id: string) => {
    setSavingKey(`rm-${id}`);
    try {
      await updateAssistantSettings({ webhooks: webhooks.filter((w) => w.id !== id) });
      toast("已移除");
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setSavingKey(null);
    }
  };

  const handleCopySnippet = async (id: string, command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      setCopiedSnippetId(id);
      toast("已复制命令");
      window.setTimeout(() => {
        setCopiedSnippetId((cur) => (cur === id ? null : cur));
      }, 1600);
    } catch {
      toast("无法访问剪贴板，请手动复制", true);
    }
  };

  const showThemes = tab === "all" || tab === "themes" || tab === "installed";
  const showIconThemes = tab === "all" || tab === "icon-themes" || tab === "installed";
  const showPlugins = tab === "all" || tab === "plugins" || tab === "installed";
  const showSources = tab === "sources";
  const showSectionTitles = tab === "all" || tab === "installed";
  const activeSdkPlugin = useMemo(
    () => (activeSdkPluginId ? getOfficialAssistantPluginMeta(activeSdkPluginId) ?? null : null),
    [activeSdkPluginId],
  );
  const openSdkPluginDetail = useCallback(
    (id: AssistantPluginId) => {
      sdkController.resetDraft(id);
      setActiveSdkPluginId(id);
    },
    [sdkController],
  );
  const activeDetail: "computer-use" | "ai-browser" | "action-chain" | "sdk-plugin" | null = actionChainModalOpen
    ? "action-chain"
    : cuModalOpen
      ? "computer-use"
      : cliModalOpen
        ? "ai-browser"
        : activeSdkPlugin
          ? "sdk-plugin"
          : null;

  useEffect(() => {
    if (!initialExpandedId) return;
    const target = getOfficialAssistantPluginMeta(initialExpandedId);
    if (!target) return;
    sdkController.resetDraft(target.id);
    setActiveSdkPluginId(target.id);
  }, [initialExpandedId]);

  useEffect(() => {
    const scroller = rootRef.current?.closest?.(".sf-body");
    if (scroller && typeof scroller.scrollTo === "function") {
      scroller.scrollTo({ top: 0 });
    }
  }, [activeDetail, activeSdkPluginId]);

  useEffect(() => {
    if (!activeDetail) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const hasOpenNestedPopup = Boolean(
        document.querySelector(
          '[data-radix-popper-content-wrapper], [role="listbox"][data-state="open"], [role="menu"][data-state="open"], .ext-detail-stage [aria-expanded="true"][aria-haspopup="listbox"]',
        ),
      );
      if (hasOpenNestedPopup) return;
      e.stopPropagation();
      e.preventDefault();
      setCuModalOpen(false);
      setCliModalOpen(false);
      setActionChainModalOpen(false);
      setActiveSdkPluginId(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [activeDetail]);

  const closeDetailView = () => {
    setCuModalOpen(false);
    setCliModalOpen(false);
    setActionChainModalOpen(false);
    setActiveSdkPluginId(null);
  };

  const renderDetailBar = () => (
    <div className="ext-detail-bar">
      <button
        type="button"
        className="ext-detail-back"
        data-testid="ext-detail-back-btn"
        onClick={closeDetailView}
      >
        <ArrowLeft size={13} aria-hidden />
        <span>返回扩展市场</span>
      </button>
      <div className="ext-detail-tabs" role="tablist" aria-label="插件详情视图切换">
        <button
          type="button"
          role="tab"
          aria-selected={activeDetail === "computer-use"}
          className={`ext-detail-tab${activeDetail === "computer-use" ? " active" : ""}`}
          onClick={() => {
            setCliModalOpen(false);
            setActionChainModalOpen(false);
            setCuModalOpen(true);
          }}
        >
          <Monitor size={13} aria-hidden />
          <span>跨端桌面操控 (OpenCU)</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeDetail === "ai-browser"}
          className={`ext-detail-tab${activeDetail === "ai-browser" ? " active" : ""}`}
          onClick={() => {
            setCuModalOpen(false);
            setActionChainModalOpen(false);
            setCliModalOpen(true);
          }}
        >
          <Globe size={13} aria-hidden />
          <span>AI 浏览器引擎</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeDetail === "action-chain"}
          className={`ext-detail-tab${activeDetail === "action-chain" ? " active" : ""}`}
          onClick={() => {
            setCuModalOpen(false);
            setCliModalOpen(false);
            setActionChainModalOpen(true);
          }}
        >
          <Zap size={13} aria-hidden />
          <span>行动链快决策</span>
        </button>
      </div>
    </div>
  );

  const showAudienceAll = audienceFilter === "all";
  const showAssistantSlice = showPlugins && (audienceFilter === "all" || audienceFilter === "assistant");
  const showSharedSlice = showPlugins && (audienceFilter === "all" || audienceFilter === "shared");
  const showAgentSlice = showPlugins && (audienceFilter === "all" || audienceFilter === "agent");

  const renderUnifiedPluginCards = (
    items: typeof downloadablePlugins,
    audienceBadge: { label: string; tone: "pink" | "sky" | "lav" },
  ) => (
    <div className="ext-unified-grid" role="list">
      {items.map((item) => {
        const isAiBrowser = isAiBrowserPlugin(item);
        const isComputerUse = isComputerUsePlugin(item);
        const isActionChain = isActionChainPlugin(item);
        const Icon = isActionChain ? Zap : isComputerUse ? Monitor : PLUGIN_ICONS[item.icon] ?? Blocks;
        const busy = busyIds.has(item.id);
        const statusBadge = resolvePluginCardStatusBadge(item, { cefStatus, cuStatus });
        return (
          <article
            key={item.id}
            role="listitem"
            data-testid={`ext-plugin-card-${item.id}`}
            className={`ts-card is-unified${item.installed ? " is-active" : ""}`}
          >
            <div className="ts-uni-top">
              {(() => {
                const pluginAvatar = resolveCapabilityPluginAvatarAsset(item);
                if (pluginAvatar) {
                  return (
                    <span
                      className="ink-scene-badge is-sm"
                      style={{
                        width: CAPABILITY_PLUGIN_AVATAR_PX,
                        height: CAPABILITY_PLUGIN_AVATAR_PX,
                        minWidth: CAPABILITY_PLUGIN_AVATAR_PX,
                        minHeight: CAPABILITY_PLUGIN_AVATAR_PX,
                        backgroundColor: "#FFFFFF",
                      }}
                      data-plugin-avatar={pluginAvatar}
                      aria-hidden="true"
                    >
                      <img
                        src={assetUrl(pluginAvatar)}
                        alt=""
                        width={CAPABILITY_PLUGIN_AVATAR_PX}
                        height={CAPABILITY_PLUGIN_AVATAR_PX}
                        loading="eager"
                        decoding="sync"
                        style={{
                          width: CAPABILITY_PLUGIN_AVATAR_PX,
                          height: CAPABILITY_PLUGIN_AVATAR_PX,
                          display: "block",
                        }}
                      />
                    </span>
                  );
                }
                return (
                  <span
                    className="ext-plugin-icon is-uni"
                    style={{
                      width: CAPABILITY_PLUGIN_AVATAR_PX,
                      height: CAPABILITY_PLUGIN_AVATAR_PX,
                      minWidth: CAPABILITY_PLUGIN_AVATAR_PX,
                      minHeight: CAPABILITY_PLUGIN_AVATAR_PX,
                    }}
                    aria-hidden="true"
                  >
                    <Icon size={17} />
                  </span>
                );
              })()}
              <div className="ts-uni-meta">
                <div className="ts-card-title">
                  <span className="truncate" title={item.nameZh}>{item.nameZh}</span>
                  <span className="ts-ver mono faint">v{item.version}</span>
                </div>
              </div>
            </div>
            <div className="ts-card-desc faint" title={item.descriptionZh}>{item.descriptionZh}</div>
            <div className="ts-uni-foot" style={{ minHeight: PLUGIN_CARD_FOOT_MIN_HEIGHT_PX }}>
              <div className="ts-card-badges" style={{ minHeight: PLUGIN_CARD_BADGE_ROW_MIN_HEIGHT_PX }}>
                <PocketBadge
                  tone={audienceBadge.tone}
                  className={
                    audienceBadge.tone === "pink"
                      ? "sdk-audience-badge is-assistant"
                      : audienceBadge.tone === "sky"
                        ? "sdk-audience-badge is-shared"
                        : ""
                  }
                >
                  {audienceBadge.label}
                </PocketBadge>
                {statusBadge ? <PocketBadge tone={statusBadge.tone}>{statusBadge.label}</PocketBadge> : null}
              </div>
              <div className="ts-card-actions">
                {item.installed ? (
                  <>
                    <PocketSwitch
                      checked={item.enabled}
                      disabled={busy}
                      label={item.nameZh}
                      data-testid={isActionChain ? "action-chain-card-switch" : undefined}
                      onCheckedChange={(v) => void handleTogglePlugin(item, v)}
                    />
                    {isActionChain ? (
                      <PocketButton
                        size="sm"
                        variant="soft"
                        data-testid="action-chain-card-config-btn"
                        onClick={() => setActionChainModalOpen(true)}
                      >
                        设置模型
                      </PocketButton>
                    ) : (
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          if (isComputerUse) setCuModalOpen(true);
                          else if (isAiBrowser) setCliModalOpen(true);
                          else setTab("plugins");
                        }}
                      >
                        详情
                      </PocketButton>
                    )}
                  </>
                ) : (
                  <PocketButton
                    size="sm"
                    variant="primary"
                    disabled={busy}
                    data-testid={isActionChain ? "action-chain-card-install-btn" : undefined}
                    onClick={() => void handleInstallPlugin(item)}
                  >
                    <Download size={12} />
                    {busy ? "安装中…" : "安装"}
                  </PocketButton>
                )}
              </div>
            </div>
          </article>
        );
      })}
    </div>
  );

  const renderDetailedPluginCards = (
    items: typeof downloadablePlugins,
    audienceBadge: { label: string; tone: "pink" | "sky" | "lav" },
  ) => (
    <div className="ext-plugin-grid" role="list">
      {items.map((item) => {
        const isAiBrowser = isAiBrowserPlugin(item);
        const isComputerUse = isComputerUsePlugin(item);
        const isActionChain = isActionChainPlugin(item);
        const upstream = resolvePluginUpstream(item);
        const Icon = isActionChain ? Zap : isComputerUse ? Monitor : PLUGIN_ICONS[item.icon] ?? Blocks;
        const busy = busyIds.has(item.id);
        const statusBadge = resolvePluginCardStatusBadge(item, { cefStatus, cuStatus });
        return (
          <article
            key={item.id}
            role="listitem"
            data-testid={`ext-plugin-card-${item.id}`}
            className={`ext-plugin-card${item.installed ? " is-installed" : ""}`}
          >
            <div className="ext-plugin-top">
              {(() => {
                const pluginAvatar = resolveCapabilityPluginAvatarAsset(item);
                if (pluginAvatar) {
                  return (
                    <span
                      className="ink-scene-badge is-sm"
                      style={{
                        width: CAPABILITY_PLUGIN_AVATAR_PX,
                        height: CAPABILITY_PLUGIN_AVATAR_PX,
                        minWidth: CAPABILITY_PLUGIN_AVATAR_PX,
                        minHeight: CAPABILITY_PLUGIN_AVATAR_PX,
                        backgroundColor: "#FFFFFF",
                      }}
                      data-plugin-avatar={pluginAvatar}
                      aria-hidden="true"
                    >
                      <img
                        src={assetUrl(pluginAvatar)}
                        alt=""
                        width={CAPABILITY_PLUGIN_AVATAR_PX}
                        height={CAPABILITY_PLUGIN_AVATAR_PX}
                        loading="eager"
                        decoding="sync"
                        style={{
                          width: CAPABILITY_PLUGIN_AVATAR_PX,
                          height: CAPABILITY_PLUGIN_AVATAR_PX,
                          display: "block",
                        }}
                      />
                    </span>
                  );
                }
                return (
                  <span
                    className="ext-plugin-icon"
                    style={{
                      width: CAPABILITY_PLUGIN_AVATAR_PX,
                      height: CAPABILITY_PLUGIN_AVATAR_PX,
                      minWidth: CAPABILITY_PLUGIN_AVATAR_PX,
                      minHeight: CAPABILITY_PLUGIN_AVATAR_PX,
                    }}
                    aria-hidden="true"
                  >
                    <Icon size={16} />
                  </span>
                );
              })()}
              <div className="ext-plugin-meta">
                <div className="ext-plugin-title">
                  <span className="truncate" title={item.nameZh}>{item.nameZh}</span>
                  <span className="ts-ver mono faint">v{item.version}</span>
                </div>
                <div
                  className="ts-card-badges ext-plugin-badges"
                  style={{ minHeight: PLUGIN_CARD_BADGE_ROW_MIN_HEIGHT_PX }}
                >
                  <PocketBadge
                    tone={audienceBadge.tone}
                    className={
                      audienceBadge.tone === "pink"
                        ? "sdk-audience-badge is-assistant"
                        : audienceBadge.tone === "sky"
                          ? "sdk-audience-badge is-shared"
                          : ""
                    }
                  >
                    {audienceBadge.label}
                  </PocketBadge>
                  {statusBadge ? <PocketBadge tone={statusBadge.tone}>{statusBadge.label}</PocketBadge> : null}
                </div>
              </div>
            </div>
            <div className="ext-plugin-desc" title={item.descriptionZh}>
              {item.descriptionZh}
            </div>
            {upstream ? (
              <button
                type="button"
                className="ext-plugin-upstream-link"
                title={`${upstream.name} (${upstream.license}) — 打开上游仓库`}
                onClick={() => void openExternalUrl(upstream.repoUrl)}
              >
                <span className="truncate">
                  Powered by {upstream.name} · {upstream.license}
                </span>
                <ExternalLink size={11} />
              </button>
            ) : null}
            {isAiBrowser && cefStatus?.downloading ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    fontSize: "calc(11px * var(--ts, 1))",
                    color: "var(--muted)",
                  }}
                >
                  <span>{cefStatus.stage || "下载 CEF 158 内核"}</span>
                  <span className="mono">{Math.round(cefStatus.progress * 100)}%</span>
                </div>
                <div className="aib-cef-progress-bar">
                  <div
                    className="aib-cef-progress-fill"
                    style={{ width: `${Math.max(4, Math.round(cefStatus.progress * 100))}%` }}
                  />
                </div>
              </div>
            ) : null}
            <div className="ext-plugin-foot" style={{ minHeight: PLUGIN_CARD_FOOT_MIN_HEIGHT_PX }}>
              {item.installed ? (
                <>
                  <PocketSwitch
                    checked={item.enabled}
                    disabled={busy}
                    label={item.nameZh}
                    data-testid={isActionChain ? "action-chain-card-switch" : undefined}
                    onCheckedChange={(v) => void handleTogglePlugin(item, v)}
                  />
                  <div className="ext-plugin-foot-actions">
                    {isAiBrowser && cefStatus?.downloading ? (
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        onClick={() => void native.cefEngineCancelInstall()}
                      >
                        取消下载
                      </PocketButton>
                    ) : isAiBrowser && cefStatus && (!cefStatus.installed || cefStatus.needsUpdate) ? (
                      <PocketButton
                        size="sm"
                        variant="soft"
                        disabled={cefBusy}
                        onClick={() => void handleInstallCefRuntime()}
                      >
                        {cefBusy ? "下载中…" : cefStatus.needsUpdate ? "更新内核" : "下载内核"}
                      </PocketButton>
                    ) : isAiBrowser && cefStatus && !cefStatus.running ? (
                      <PocketButton
                        size="sm"
                        variant="soft"
                        disabled={cefBusy}
                        onClick={() => void handleStartCefRuntime()}
                      >
                        {cefBusy ? "启动中…" : "启动内核"}
                      </PocketButton>
                    ) : null}
                    {isAiBrowser && item.enabled ? (
                      <PocketButton size="sm" variant="soft" onClick={handleOpenAiBrowser}>
                        打开
                      </PocketButton>
                    ) : null}
                    {isAiBrowser ? (
                      <PocketButton size="sm" variant="ghost" onClick={() => setCliModalOpen(true)}>
                        详情
                      </PocketButton>
                    ) : null}
                    {isComputerUse && cuStatus && !cuStatus.installed ? (
                      <PocketButton
                        size="sm"
                        variant="soft"
                        disabled={cuBusy !== null || !targetCuHostOnline}
                        onClick={() => void handleInstallOpenCuRuntime()}
                      >
                        {cuBusy === "install" ? "安装中…" : "安装运行时"}
                      </PocketButton>
                    ) : null}
                    {isComputerUse ? (
                      <PocketButton size="sm" variant="ghost" onClick={() => setCuModalOpen(true)}>
                        详情
                      </PocketButton>
                    ) : null}
                    {isActionChain ? (
                      <PocketButton
                        size="sm"
                        variant="soft"
                        data-testid="action-chain-card-config-btn"
                        onClick={() => setActionChainModalOpen(true)}
                      >
                        设置模型
                      </PocketButton>
                    ) : null}
                    {item.updateAvailable ? (
                      <PocketButton
                        size="sm"
                        variant="soft"
                        disabled={busy}
                        onClick={() => void handleInstallPlugin(item)}
                      >
                        <RefreshCw size={12} />
                        {busy ? "更新中…" : `更新 v${item.updateAvailable.version}`}
                      </PocketButton>
                    ) : null}
                    <PocketIconButton
                      size="sm"
                      className="ext-plugin-uninstall-btn"
                      tooltip="卸载"
                      aria-label={`卸载 ${item.nameZh}`}
                      data-testid={isActionChain ? "action-chain-card-uninstall-btn" : undefined}
                      disabled={busy}
                      onClick={() => void handleUninstallPlugin(item)}
                    >
                      <Trash2 size={13} />
                    </PocketIconButton>
                  </div>
                </>
              ) : (
                <>
                  <PocketButton
                    size="sm"
                    disabled={busy}
                    data-testid={isActionChain ? "action-chain-card-install-btn" : undefined}
                    onClick={() => void handleInstallPlugin(item)}
                  >
                    <Download size={12} />
                    {busy ? "安装中…" : "安装"}
                  </PocketButton>
                  {isComputerUse ? (
                    <div className="ext-plugin-foot-actions">
                      <PocketButton size="sm" variant="ghost" onClick={() => setCuModalOpen(true)}>
                        详情
                      </PocketButton>
                    </div>
                  ) : null}
                  {isActionChain ? (
                    <div className="ext-plugin-foot-actions">
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        data-testid="action-chain-card-config-btn"
                        onClick={() => setActionChainModalOpen(true)}
                      >
                        设置模型
                      </PocketButton>
                    </div>
                  ) : null}
                </>
              )}
            </div>
          </article>
        );
      })}
    </div>
  );

  return (
    <div ref={rootRef} className={embedded ? "ext-mkt" : "pane ext-mkt"}>
      {activeDetail === "sdk-plugin" && activeSdkPlugin ? (
        <SdkPluginDetailView
          entry={activeSdkPlugin}
          plugins={plugins}
          controller={sdkController}
          serverConnected={Boolean(server)}
          savingKey={savingKey}
          onTogglePlugin={toggleAssistantPlugin}
          onNavigatePlugin={openSdkPluginDetail}
          backLabel="返回扩展市场"
          onBack={() => setActiveSdkPluginId(null)}
        />
      ) : null}
      {!activeDetail ? (
        <>
      <div className="ext-mkt-head">
        {!showSources ? (
          <div className="pm-search-box" data-testid="marketplace-search-box">
            <Search size={14} aria-hidden="true" />
            <input
              type="text"
              className="pm-search-input"
              data-testid="marketplace-search-input"
              value={query}
              placeholder="搜索小羊插件、通用能力、主题或图标"
              onChange={(e) => setQuery(e.target.value)}
              spellCheck={false}
            />
            {query ? (
              <button
                type="button"
                className="pm-search-clear"
                data-testid="marketplace-search-clear"
                aria-label="清空搜索"
                onClick={() => setQuery("")}
              >
                <X size={13} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        ) : null}
        <div className="segmented ext-mkt-tabs" role="tablist" aria-label="扩展市场分类">
          {(
            [
              ["all", "全部"],
              ["themes", "主题"],
              ["icon-themes", "图标主题"],
              ["plugins", "插件"],
              ["installed", "已安装"],
              ["sources", "扩展源"],
            ] as const
          ).map(([v, label]) => (
            <button key={v} role="tab" aria-selected={tab === v} className={tab === v ? "active" : ""} onClick={() => setTab(v)}>
              {label}
            </button>
          ))}
        </div>
      </div>

      {showPlugins ? (
        <div className="mkt-audience-bar" data-testid="marketplace-audience-filter" role="group" aria-label="按使用对象筛选插件">
          {(
            [
              ["all", "全部插件", audienceCounts.all],
              ["assistant", "小羊专属", audienceCounts.assistant],
              ["shared", "智能体与小羊通用", audienceCounts.shared],
              ["agent", "智能体协同", audienceCounts.agent],
            ] as const
          ).map(([id, label, count]) => (
            <button
              key={id}
              type="button"
              className={`mkt-audience-pill${audienceFilter === id ? " is-active" : ""}`}
              data-testid={`marketplace-audience-${id}`}
              aria-pressed={audienceFilter === id}
              onClick={() => setAudienceFilter(id)}
            >
              <span>{label}</span>
              <span className="mkt-audience-count">{count}</span>
            </button>
          ))}
        </div>
      ) : null}

      {showAssistantSlice &&
      (audienceCounts.assistantSdk > 0 ||
        extraAssistantStorePlugins.length > 0 ||
        (audienceFilter === "assistant" && notificationPlugins.length === 0)) ? (
        <section className="ext-mkt-sec" data-testid="mkt-section-assistant-sdk">
          <div className="ext-sec-row">
            <SetHeading>小羊专属插件（创意与效率）</SetHeading>
            {tab === "all" ? (
              <button
                type="button"
                className="ext-sec-more"
                onClick={() => {
                  setTab("plugins");
                  setAudienceFilter("assistant");
                }}
              >
                <span>查看全部</span>
                <ArrowRight size={12} />
              </button>
            ) : null}
          </div>
          <div className="mkt-sec-sub">{PLUGIN_AUDIENCE_META.assistant.descriptionZh}</div>
          {audienceCounts.assistantSdk === 0 && extraAssistantStorePlugins.length === 0 ? (
            <div className="faint" style={{ fontSize: "calc(12.5px * var(--ts, 1))", padding: "6px 0" }}>
              {tab === "installed" ? "暂无已启用的小羊专属插件" : "无匹配的小羊专属插件"}
            </div>
          ) : (
            <>
              <SdkPluginCenterSection
                controller={sdkController}
                onOpenPlugin={openSdkPluginDetail}
                audienceFilter="assistant"
                enabledOnly={tab === "installed"}
                testId="sdk-plugin-center"
                plugins={plugins}
                pluginConfigs={assistantSettings.pluginConfigs}
                serverConnected={Boolean(server)}
                savingKey={savingKey}
                queryWords={queryWords}
                onTogglePlugin={toggleAssistantPlugin}
              />
              {extraAssistantStorePlugins.length > 0
                ? tab === "all"
                  ? renderUnifiedPluginCards(extraAssistantStorePlugins, { label: "小羊专属", tone: "pink" })
                  : renderDetailedPluginCards(extraAssistantStorePlugins, { label: "小羊专属", tone: "pink" })
                : null}
            </>
          )}
        </section>
      ) : null}

      {showSharedSlice &&
      (sharedCapabilityPlugins.length > 0 ||
        audienceCounts.sharedSdk > 0 ||
        audienceFilter === "shared") ? (
        <section className="ext-mkt-sec" data-testid="mkt-section-shared">
          <div className="ext-sec-row">
            <SetHeading>智能体与小羊通用能力</SetHeading>
            {tab === "all" ? (
              <button
                type="button"
                className="ext-sec-more"
                onClick={() => {
                  setTab("plugins");
                  setAudienceFilter("shared");
                }}
              >
                <span>查看全部</span>
                <ArrowRight size={12} />
              </button>
            ) : null}
          </div>
          <div className="mkt-sec-sub">{PLUGIN_AUDIENCE_META.shared.descriptionZh}</div>
          {sharedCapabilityPlugins.length === 0 && audienceCounts.sharedSdk === 0 ? (
            <div className="faint" style={{ fontSize: "calc(12.5px * var(--ts, 1))", padding: "6px 0" }}>
              {loadingCatalog ? "加载中…" : tab === "installed" ? "暂无已启用的通用能力插件" : "无匹配的通用能力插件"}
            </div>
          ) : (
            <div className="stack" style={{ gap: 14 }}>
              {sharedCapabilityPlugins.length > 0
                ? tab === "all"
                  ? renderUnifiedPluginCards(sharedCapabilityPlugins, { label: "通用", tone: "sky" })
                  : renderDetailedPluginCards(sharedCapabilityPlugins, { label: "通用", tone: "sky" })
                : null}
              {audienceCounts.sharedSdk > 0 ? (
                <SdkPluginCenterSection
                  controller={sdkController}
                  onOpenPlugin={openSdkPluginDetail}
                  audienceFilter="shared"
                  enabledOnly={tab === "installed"}
                  testId={audienceFilter === "shared" ? "sdk-plugin-center" : "sdk-plugin-center-shared"}
                  plugins={plugins}
                  pluginConfigs={assistantSettings.pluginConfigs}
                  serverConnected={Boolean(server)}
                  savingKey={savingKey}
                  queryWords={queryWords}
                  onTogglePlugin={toggleAssistantPlugin}
                />
              ) : null}
            </div>
          )}
        </section>
      ) : null}

      {showPlugins && audienceFilter === "all" && audienceCounts.all === 0 && tab !== "all" ? (
        <div className="faint" style={{ fontSize: "calc(12.5px * var(--ts, 1))", padding: "8px 0" }}>
          {tab === "installed" ? "暂无已启用的插件" : "无匹配的插件"}
        </div>
      ) : null}

      {showAssistantSlice && notificationPlugins.length > 0 ? (
        <section className="ext-mkt-sec" data-testid="mkt-section-notifications">
          <div className="ext-sec-row">
            <SetHeading>消息推送与通知</SetHeading>
            {tab === "all" ? (
              <button
                type="button"
                className="ext-sec-more"
                onClick={() => {
                  setTab("plugins");
                  setAudienceFilter("assistant");
                }}
              >
                <span>查看全部</span>
                <ArrowRight size={12} />
              </button>
            ) : null}
          </div>
          <div className="mkt-sec-sub">由私人助理小羊将重要结论与进度一键推送至外部群聊或手机</div>
          {tab === "all"
            ? renderUnifiedPluginCards(notificationPlugins, { label: "小羊专属 · 通知", tone: "pink" })
            : renderDetailedPluginCards(notificationPlugins, { label: "小羊专属 · 通知", tone: "pink" })}
        </section>
      ) : null}

      {showAgentSlice && (filteredWorkflowPlugins.length > 0 || extraAgentStorePlugins.length > 0 || audienceFilter === "agent") ? (
        <section className="ext-mkt-sec">
          <div className="ext-sec-row">
            <SetHeading>智能体协同守护</SetHeading>
            <PocketBadge tone="lav">智能体专用</PocketBadge>
          </div>
          <div className="mkt-sec-sub">{PLUGIN_AUDIENCE_META.agent.descriptionZh}</div>
          {filteredWorkflowPlugins.length === 0 && extraAgentStorePlugins.length === 0 ? (
            <div className="faint" style={{ fontSize: "calc(12.5px * var(--ts, 1))", padding: "6px 0" }}>
              {tab === "installed" ? "暂无已启用的智能体协同守护插件" : "无匹配的智能体协同守护插件"}
            </div>
          ) : null}
          {extraAgentStorePlugins.length > 0
            ? tab === "all"
              ? renderUnifiedPluginCards(extraAgentStorePlugins, { label: "智能体专用", tone: "lav" })
              : renderDetailedPluginCards(extraAgentStorePlugins, { label: "智能体专用", tone: "lav" })
            : null}
          {filteredWorkflowPlugins.length > 0 ? (
            <div data-testid="agent-workflow-plugins">
              {filteredWorkflowPlugins.map((item) => {
                const Icon = item.icon;
                const checked = workflowPluginState[item.id] ?? item.defaultOn;
                return (
                  <SetRow
                    key={item.id}
                    title={
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                        <Icon size={15} style={{ color: "var(--accent-text)", flex: "none" }} />
                        <span>{item.title}</span>
                      </span>
                    }
                    about={item.about}
                  >
                    <PocketSwitch
                      checked={checked}
                      label={item.title}
                      onCheckedChange={(v) => {
                        toggleWorkflowPlugin(item.id, v);
                        toast(`${item.title}已${v ? "启用" : "停用"}`);
                      }}
                    />
                  </SetRow>
                );
              })}
            </div>
          ) : null}
        </section>
      ) : null}

      {showPlugins && tab !== "all" && showAssistantSlice ? (
        <>

          {(plugins.webhooks || webhooks.length > 0 || webhookPresets.length > 0) && server ? (
            <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <span style={{ fontSize: "calc(12.5px * var(--ts, 1))", fontWeight: 600, color: "var(--ink)" }}>
                  Webhook（{webhooks.length}/16）
                </span>
                <PocketButton size="sm" variant="soft" onClick={() => setAddingHook((v) => !v)}>
                  <Plus size={13} />
                  <span>{addingHook ? "收起" : "新增"}</span>
                </PocketButton>
              </div>

              {webhookPresets.length > 0 ? (
                <div className="ext-preset-strip">
                  <span className="faint">模板：</span>
                  {webhookPresets.map((preset) => (
                    <PocketButton
                      key={preset.pluginId}
                      size="sm"
                      variant="soft"
                      onClick={() => {
                        setHookName(preset.defaultName);
                        setHookDesc(preset.description);
                        setHookUrl("");
                        setHookSecret("");
                        setAddingHook(true);
                        toast(`已套用「${preset.defaultName}」`);
                      }}
                    >
                      <Bell size={12} />
                      {preset.defaultName}
                    </PocketButton>
                  ))}
                </div>
              ) : null}

              {addingHook ? (
                <PocketCard>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <PocketInput value={hookName} onChange={(e) => setHookName(e.target.value)} placeholder="名称" />
                    <PocketInput value={hookDesc} onChange={(e) => setHookDesc(e.target.value)} placeholder="说明（可选）" />
                    <PocketInput
                      value={hookUrl}
                      onChange={(e) => setHookUrl(e.target.value)}
                      placeholder="https://hooks.example.com/trigger"
                      spellCheck={false}
                    />
                    <PocketInput
                      value={hookSecret}
                      onChange={(e) => setHookSecret(e.target.value)}
                      placeholder="X-Webhook-Secret（可选）"
                      spellCheck={false}
                    />
                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                      <PocketButton size="sm" variant="ghost" onClick={() => setAddingHook(false)}>
                        取消
                      </PocketButton>
                      <PocketButton
                        size="sm"
                        variant="primary"
                        disabled={savingKey === "webhooks"}
                        onClick={() => void addWebhook()}
                      >
                        保存
                      </PocketButton>
                    </div>
                  </div>
                </PocketCard>
              ) : null}

              {webhooks.map((w) => (
                <PocketCard key={w.id}>
                  <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
                    <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 3 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <strong style={{ color: "var(--ink)", fontSize: "calc(13px * var(--ts, 1))" }}>{w.name}</strong>
                        <code className="mono" style={TAG_STYLE}>
                          webhook_{w.id}
                        </code>
                        {w.secretHeader ? <PocketBadge tone="mint">已设密钥</PocketBadge> : null}
                      </div>
                      <div className="mono truncate" style={{ fontSize: "calc(11.5px * var(--ts, 1))", color: "var(--faint)" }}>
                        {w.url}
                      </div>
                    </div>
                    <PocketButton
                      size="sm"
                      variant="ghost"
                      aria-label={`移除 ${w.name}`}
                      disabled={savingKey === `rm-${w.id}`}
                      onClick={() => void removeWebhook(w.id)}
                    >
                      <Trash2 size={14} />
                    </PocketButton>
                  </div>
                </PocketCard>
              ))}
            </div>
          ) : null}
        </>
      ) : null}

      {showThemes && (tab === "themes" || showAudienceAll) ? (
        <section className="ext-mkt-sec">
          {showSectionTitles ? (
            <div className="ext-sec-row">
              <SetHeading>配色主题</SetHeading>
              {tab === "all" ? (
                <button type="button" className="ext-sec-more" onClick={() => setTab("themes")}>
                  <span>全部主题</span>
                  <ArrowRight size={12} />
                </button>
              ) : null}
            </div>
          ) : null}
          <ThemeStorePanel
            hideActiveRow
            hideToolbar
            hideSources
            externalQuery={query}
            externalFilter={tab === "installed" ? "installed" : "all"}
            maxItems={tab === "all" ? 6 : undefined}
          />
        </section>
      ) : null}

      {showIconThemes && (tab === "icon-themes" || showAudienceAll) ? (
        <>
          <section className="ext-mkt-sec">
            {showSectionTitles || tab === "icon-themes" ? (
              <div className="ext-sec-row">
                <SetHeading>智能体图标主题</SetHeading>
                {tab === "all" ? (
                  <button type="button" className="ext-sec-more" onClick={() => setTab("icon-themes")}>
                    <span>全部图标</span>
                    <ArrowRight size={12} />
                  </button>
                ) : null}
              </div>
            ) : null}
            <AgentIconThemeStorePanel
              externalQuery={query}
              maxItems={tab === "all" ? 5 : undefined}
            />
          </section>
          <section className="ext-mkt-sec">
            {showSectionTitles || tab === "icon-themes" ? (
              <div className="ext-sec-row">
                <SetHeading>文件图标主题</SetHeading>
                {tab === "all" ? (
                  <button type="button" className="ext-sec-more" onClick={() => setTab("icon-themes")}>
                    <span>全部图标</span>
                    <ArrowRight size={12} />
                  </button>
                ) : null}
              </div>
            ) : null}
            <FileIconThemeStorePanel
              hideActiveRow
              hideToolbar
              hideSources
              externalQuery={query}
              externalFilter={tab === "installed" ? "installed" : "all"}
              maxItems={tab === "all" ? 4 : undefined}
            />
          </section>
        </>
      ) : null}

      {showSources ? <ExtensionSourcesSection /> : null}
        </>
      ) : null}

      {activeDetail === "computer-use" ? (
        <div key="computer-use" className="ext-detail-stage" data-testid="ext-detail-computer-use">
          {renderDetailBar()}
          <div className="ext-detail-head has-ink">
            <span className="ink-scene-badge is-lg" aria-hidden="true">
              <img
                src={assetUrl(resolveInkSceneArt("command").asset)}
                alt=""
                width={44}
                height={44}
                loading="lazy"
                decoding="async"
              />
            </span>
            <div className="ext-detail-head-copy">
              <h3>跨端桌面操控 (OpenCU)</h3>
              <p>Powered by Daily-AC/opencu · MIT</p>
            </div>
          </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <PocketCard soft>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <PocketBadge tone="lav">
                  Powered by {OPENCU_UPSTREAM.name} · {OPENCU_UPSTREAM.license}
                </PocketBadge>
                <PocketButton
                  size="sm"
                  variant="soft"
                  onClick={() => void openExternalUrl(OPENCU_UPSTREAM.repoUrl)}
                >
                  <ExternalLink size={12} />
                  打开上游仓库
                </PocketButton>
              </div>
              <div style={{ fontSize: "calc(12px * var(--ts, 1))", color: "var(--muted)", lineHeight: 1.5 }}>
                开源桌面与 Android 操控引擎，按需独立下载运行。
              </div>
              <div
                className="mono"
                style={{
                  fontSize: "calc(11.5px * var(--ts, 1))",
                  color: "var(--faint)",
                  display: "flex",
                  flexWrap: "wrap",
                  gap: "4px 12px",
                }}
              >
                <span>{OPENCU_UPSTREAM.copyright}</span>
                <span>License: {OPENCU_UPSTREAM.license}</span>
                {OPENCU_UPSTREAM.version ? <span>Pinned: v{OPENCU_UPSTREAM.version}</span> : null}
              </div>
            </div>
          </PocketCard>

          <PocketCard>
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <span style={{ fontSize: "calc(13px * var(--ts, 1))", fontWeight: 600, color: "var(--ink)" }}>
                  主机运行时状态
                </span>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  {hostDevices.length > 1 ? (
                    <PocketSelect
                      size="sm"
                      ariaLabel="选择 OpenCU 目标主机"
                      value={targetCuHostId}
                      options={hostDevices.map((d) => ({
                        value: d.id,
                        label: d.name || d.id,
                        badge: d.id === localHostId ? "本机" : d.online ? "在线" : "离线",
                      }))}
                      onValueChange={(id) => {
                        setSelectedCuHostId(id);
                        setCuDoctor(null);
                      }}
                    />
                  ) : targetCuHost ? (
                    <PocketBadge tone={targetCuHostOnline ? "mint" : "neutral"}>
                      {targetCuHost.name || targetCuHost.id}
                      {targetCuHostOnline ? " · 在线" : " · 离线"}
                    </PocketBadge>
                  ) : (
                    <PocketBadge tone="neutral">未连接主机</PocketBadge>
                  )}
                  <PocketSwitch
                    checked={isRemoteCuHost ? Boolean(cuStatus?.enabled) : cfg.plugins.computerUse}
                    disabled={busyIds.has("computer-use") || cuBusy !== null || (isRemoteCuHost && !targetCuHostOnline)}
                    label="启用跨端桌面操控 (OpenCU)"
                    onCheckedChange={(v) => void handleToggleCuHostEnabled(v)}
                  />
                </div>
              </div>

              {cuStatus ? (
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                    fontSize: "calc(12px * var(--ts, 1))",
                    color: "var(--muted)",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <PocketBadge tone={cuStatus.installed ? "mint" : "neutral"}>
                      {cuStatus.installed ? `已安装 ${cuStatus.version ? `v${cuStatus.version}` : ""}` : "运行时未安装"}
                    </PocketBadge>
                    <PocketBadge tone="neutral">
                      {cuStatus.platform}/{cuStatus.arch}
                    </PocketBadge>
                    {cuStatus.backgroundControlSupported ? <PocketBadge tone="sky">后台控制</PocketBadge> : null}
                    {cuStatus.agentDesktopSupported ? <PocketBadge tone="sky">虚拟桌面</PocketBadge> : null}
                    {cuStatus.androidAdbAvailable ? <PocketBadge tone="sky">Android ADB</PocketBadge> : null}
                    {Array.isArray(cuStatus.sessions) && cuStatus.sessions.length > 0 ? (
                      <PocketBadge tone="mint">活跃会话 {cuStatus.sessions.length}</PocketBadge>
                    ) : null}
                  </div>
                  {cuStatus.installPath ? (
                    <div className="mono truncate" style={{ fontSize: "calc(11px * var(--ts, 1))", color: "var(--faint)" }} title={cuStatus.installPath}>
                      {cuStatus.installPath}
                    </div>
                  ) : null}
                  {cuStatus.note ? <div>{cuStatus.note}</div> : null}
                </div>
              ) : (
                <div style={{ fontSize: "calc(12px * var(--ts, 1))", color: "var(--faint)" }}>
                  {!targetCuHostOnline
                    ? "请先连接在线主机，再查看或安装 OpenCU 外部运行时。"
                    : cuStatusError
                      ? `状态查询提示：${cuStatusError}`
                      : "正在检查主机 OpenCU 运行时状态…"}
                </div>
              )}

              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <PocketButton
                  size="sm"
                  disabled={cuBusy !== null || !targetCuHostOnline}
                  onClick={() => void handleInstallOpenCuRuntime(Boolean(cuStatus?.installed))}
                >
                  <Download size={13} />
                  {cuBusy === "install"
                    ? "安装中…"
                    : cuStatus?.installed
                      ? "更新 OpenCU 运行时"
                      : "安装 OpenCU 运行时"}
                </PocketButton>
                {cuStatus?.installed ? (
                  <PocketButton
                    size="sm"
                    variant={cuNeedsSetup ? "primary" : "soft"}
                    disabled={cuBusy !== null || !targetCuHostOnline}
                    onClick={() => void handleSetupOpenCu("all", true)}
                  >
                    <Wrench size={13} />
                    {cuBusy === "setup" ? "启动授权中…" : "权限授权 / Setup"}
                  </PocketButton>
                ) : null}
                <PocketButton
                  size="sm"
                  variant="soft"
                  disabled={cuBusy !== null || !targetCuHostOnline}
                  onClick={() => void handleDoctorOpenCu()}
                >
                  <Stethoscope size={13} />
                  {cuBusy === "doctor" ? "诊断中…" : "环境诊断"}
                </PocketButton>
                <PocketButton
                  size="sm"
                  variant="ghost"
                  disabled={cuBusy !== null || !targetCuHostOnline}
                  onClick={() => void refreshCuStatus(targetCuHostId, false)}
                >
                  <RefreshCw size={13} />
                  刷新状态
                </PocketButton>
              </div>
            </div>
          </PocketCard>

          {cuStatus?.installed && (cuStatus.platform === "macos" || cuStatus.platform === "windows" || cuNeedsSetup) ? (
            <PocketCard soft>
              <div data-testid="opencu-setup-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: "calc(12.5px * var(--ts, 1))", fontWeight: 600, color: "var(--ink)" }}>
                    {cuNeedsSetup ? <ShieldAlert size={14} style={{ color: "var(--accent-text)" }} /> : <ShieldCheck size={14} style={{ color: "var(--mint-text)" }} />}
                    权限授权与初始化 (Setup)
                  </span>
                  <PocketBadge tone={cuNeedsSetup ? "warn" : "mint"}>
                    {cuNeedsSetup ? "等待系统授权 · 自动检测中" : "权限已就绪"}
                  </PocketBadge>
                </div>
                <div style={{ fontSize: "calc(11.5px * var(--ts, 1))", color: "var(--muted)", lineHeight: 1.5 }}>
                  {cuSetupNote ||
                    (cuStatus.platform === "macos"
                      ? "请在系统设置中为 OpenCU.app 开启「辅助功能」和「屏幕录制」，点击下方按钮即可打开授权。"
                      : cuStatus.platform === "windows"
                        ? "如需使用 Windows 独立虚拟桌面隔离操控，点击下方按钮执行一次性 Agent Desktop UAC 初始化向导。"
                        : "请结合下方环境诊断结果完成系统权限设置。")}
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <PocketButton
                    size="sm"
                    variant={cuNeedsSetup ? "primary" : "soft"}
                    disabled={cuBusy !== null || !targetCuHostOnline}
                    onClick={() => void handleSetupOpenCu("all", true)}
                  >
                    <Wrench size={12.5} />
                    {cuBusy === "setup" ? "正在启动…" : "一键运行 Setup 并打开授权"}
                  </PocketButton>
                  {cuStatus.platform === "macos" ? (
                    <>
                      <PocketButton
                        size="sm"
                        variant="soft"
                        disabled={cuBusy !== null || !targetCuHostOnline}
                        onClick={() => void handleSetupOpenCu("accessibility", true)}
                      >
                        打开辅助功能设置
                      </PocketButton>
                      <PocketButton
                        size="sm"
                        variant="soft"
                        disabled={cuBusy !== null || !targetCuHostOnline}
                        onClick={() => void handleSetupOpenCu("screen_recording", true)}
                      >
                        打开屏幕录制设置
                      </PocketButton>
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        disabled={cuBusy !== null || !targetCuHostOnline}
                        onClick={() => void handleSetupOpenCu("reveal_app", true)}
                      >
                        <FolderSearch size={12.5} />
                        Finder 定位 OpenCU.app
                      </PocketButton>
                    </>
                  ) : null}
                  {cuStatus.platform === "windows" ? (
                    <PocketButton
                      size="sm"
                      variant="soft"
                      disabled={cuBusy !== null || !targetCuHostOnline}
                      onClick={() => void handleSetupOpenCu("agent_desktop", true)}
                    >
                      初始化 Agent Desktop
                    </PocketButton>
                  ) : null}
                </div>
              </div>
            </PocketCard>
          ) : null}

          {cuDoctor ? (
            <PocketCard>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <span style={{ fontSize: "calc(12.5px * var(--ts, 1))", fontWeight: 600, color: "var(--ink)" }}>
                    环境诊断结果
                  </span>
                  <PocketBadge tone={cuDoctor.ok ? "mint" : "warn"}>
                    {cuDoctor.ok ? "全部通过" : "存在待处理项"}
                  </PocketBadge>
                </div>
                {(Array.isArray(cuDoctor.checks) ? cuDoctor.checks : []).map((chk) => (
                  <div
                    key={chk.id}
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 3,
                      padding: "7px 9px",
                      borderRadius: 8,
                      background: "var(--surface-2)",
                      border: "1px solid var(--divider)",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <span style={{ fontSize: "calc(12px * var(--ts, 1))", fontWeight: 600, color: "var(--ink)" }}>
                        {chk.label}
                      </span>
                      <PocketBadge tone={chk.status === "ok" ? "mint" : chk.status === "warn" ? "warn" : "blush"}>
                        {chk.status === "ok" ? "正常" : chk.status === "warn" ? "提示" : "需修复"}
                      </PocketBadge>
                    </div>
                    <span style={{ fontSize: "calc(11.5px * var(--ts, 1))", color: "var(--muted)" }}>{chk.detail}</span>
                    {chk.fix ? (
                      <code className="mono" style={{ fontSize: "calc(11px * var(--ts, 1))", color: "var(--accent-text)", overflowWrap: "anywhere" }}>
                        {chk.fix}
                      </code>
                    ) : null}
                  </div>
                ))}
              </div>
            </PocketCard>
          ) : null}

          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <span style={{ fontSize: "calc(12.5px * var(--ts, 1))", fontWeight: 600, color: "var(--ink)" }}>
              CLI 快捷命令（hrp plugin computer-use / hrp cu）
            </span>
            {COMPUTER_USE_CLI_SNIPPETS.map((snippet) => {
              const copied = copiedSnippetId === snippet.id;
              return (
                <div
                  key={snippet.id}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                    padding: "8px 10px",
                    borderRadius: 8,
                    background: "var(--surface-2)",
                    border: "1px solid var(--divider)",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <span style={{ fontSize: "calc(12px * var(--ts, 1))", fontWeight: 600, color: "var(--ink)" }}>
                      {snippet.label}
                    </span>
                    <PocketButton
                      size="sm"
                      variant="soft"
                      onClick={() => void handleCopySnippet(snippet.id, snippet.command)}
                    >
                      {copied ? <Check size={12} /> : <Copy size={12} />}
                      {copied ? "已复制" : "复制"}
                    </PocketButton>
                  </div>
                  <code
                    className="mono"
                    style={{
                      fontSize: "calc(11.5px * var(--ts, 1))",
                      color: "var(--ink)",
                      background: "var(--surface)",
                      border: "1px solid var(--divider)",
                      borderRadius: 6,
                      padding: "5px 8px",
                      overflowWrap: "anywhere",
                    }}
                  >
                    {snippet.command}
                  </code>
                  <span style={{ fontSize: "calc(11px * var(--ts, 1))", color: "var(--muted)" }}>{snippet.note}</span>
                </div>
              );
            })}
          </div>

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, paddingTop: 4 }}>
            <PocketButton size="sm" variant="ghost" onClick={closeDetailView}>
              返回扩展市场
            </PocketButton>
          </div>
        </div>
        </div>
      ) : null}

      {activeDetail === "ai-browser" ? (
        <div key="ai-browser" className="ext-detail-stage" data-testid="ext-detail-ai-browser">
          {renderDetailBar()}
          <div className="ext-detail-head has-ink">
            <span className="ink-scene-badge is-lg" aria-hidden="true">
              <img
                src={assetUrl(resolveInkSceneArt("browser").asset)}
                alt=""
                width={44}
                height={44}
                loading="lazy"
                decoding="async"
              />
            </span>
            <div className="ext-detail-head-copy">
              <h3>AI 浏览器详情</h3>
              <p>内置 CEF 158 引擎与可选命令行技能</p>
            </div>
          </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {cefStatus || native.cefSupported() ? (
            <PocketCard soft>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <span style={{ fontSize: "calc(13px * var(--ts, 1))", fontWeight: 600, color: "var(--ink)" }}>
                    CEF 158 浏览器内核
                  </span>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <PocketBadge
                      tone={
                        cefStatus?.needsUpdate
                          ? "warn"
                          : cefStatus?.running
                            ? "mint"
                            : cefStatus?.installed
                              ? "sky"
                              : "neutral"
                      }
                    >
                      {cefStatus?.needsUpdate
                        ? "内核需更新"
                        : cefStatus?.running
                          ? "CEF 运行中"
                          : cefStatus?.installed
                            ? "CEF 就绪"
                            : "未安装"}
                    </PocketBadge>
                    {cefStatus?.chromiumVersion ? (
                      <PocketBadge tone="neutral">Chromium {cefStatus.chromiumVersion}</PocketBadge>
                    ) : cefStatus?.engineVersion ? (
                      <PocketBadge tone="neutral">v{cefStatus.engineVersion}</PocketBadge>
                    ) : null}
                  </div>
                </div>
                {cefStatus?.installDir ? (
                  <div
                    className="mono truncate"
                    style={{ fontSize: "calc(11px * var(--ts, 1))", color: "var(--faint)" }}
                    title={cefStatus.installDir}
                  >
                    {cefStatus.installDir}
                  </div>
                ) : null}
                {cefStatus?.error ? (
                  <div style={{ fontSize: "calc(11.5px * var(--ts, 1))", color: "var(--blush-text)" }}>
                    {cefStatus.error}
                  </div>
                ) : null}
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  {cefStatus?.downloading ? (
                    <PocketButton size="sm" variant="ghost" onClick={() => void native.cefEngineCancelInstall()}>
                      取消下载
                    </PocketButton>
                  ) : cefStatus && (!cefStatus.installed || cefStatus.needsUpdate) ? (
                    <PocketButton
                      size="sm"
                      disabled={cefBusy}
                      onClick={() => void handleInstallCefRuntime()}
                    >
                      <Download size={13} />
                      {cefBusy ? "下载中…" : cefStatus.needsUpdate ? "更新内核" : "下载内核"}
                    </PocketButton>
                  ) : cefStatus && !cefStatus.running ? (
                    <PocketButton
                      size="sm"
                      variant="soft"
                      disabled={cefBusy}
                      onClick={() => void handleStartCefRuntime()}
                    >
                      {cefBusy ? "启动中…" : "启动内核"}
                    </PocketButton>
                  ) : null}
                  {cfg.plugins.aiBrowser ? (
                    <PocketButton
                      size="sm"
                      variant="soft"
                      onClick={() => {
                        setCliModalOpen(false);
                        handleOpenAiBrowser();
                      }}
                    >
                      打开 AI 浏览器
                    </PocketButton>
                  ) : null}
                </div>
              </div>
            </PocketCard>
          ) : null}

          <PocketCard>
            {(() => {
              const skillSummary = summarizeHrpSkillReadiness(hrpSkillStatus);
              return (
                <div
                  data-testid="ai-browser-skill-oneclick-card"
                  style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}
                >
                  <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0 }}>
                    <span style={{ fontSize: "calc(12.5px * var(--ts, 1))", fontWeight: 600, color: "var(--ink)" }}>
                      {skillSummary.headline}
                    </span>
                    <span style={{ fontSize: "calc(11.5px * var(--ts, 1))", color: "var(--faint)" }}>
                      {skillSummary.detail}
                    </span>
                  </div>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap", flexShrink: 0 }}>
                    {hostDevices.length > 1 ? (
                      <PocketSelect
                        size="sm"
                        ariaLabel="选择目标主机"
                        value={targetCuHostId}
                        options={hostDevices.map((d) => ({
                          value: d.id,
                          label: d.name || d.id,
                          badge: d.id === localHostId ? "本机" : d.online ? "在线" : "离线",
                        }))}
                        onValueChange={(id) => {
                          setSelectedCuHostId(id);
                          setHrpSkillStatus(null);
                        }}
                      />
                    ) : null}
                    <PocketButton
                      size="sm"
                      variant={skillSummary.ready ? "soft" : "primary"}
                      disabled={hrpSkillBusy || !targetCuHostId || !targetCuHostOnline || isMockServer(server)}
                      onClick={() => void handleInstallHrpSkillOneClick(false)}
                      data-testid="ai-browser-skill-oneclick-btn"
                    >
                      {hrpSkillBusy ? "同步中…" : skillSummary.actionLabel}
                    </PocketButton>
                  </div>
                </div>
              );
            })()}
          </PocketCard>

          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              <span style={{ fontSize: "calc(12.5px * var(--ts, 1))", fontWeight: 600, color: "var(--ink)" }}>
                手动命令行参考
              </span>
              <span style={{ fontSize: "calc(11.5px * var(--ts, 1))", color: "var(--faint)" }}>
                普通用户直接点上方按钮即可自动同步，无需手动执行命令
              </span>
            </div>
            {AI_BROWSER_HRP_SNIPPETS.map((snippet) => {
              const copied = copiedSnippetId === snippet.id;
              return (
                <div
                  key={snippet.id}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                    padding: "9px 10px",
                    borderRadius: 10,
                    background: "var(--surface-2)",
                    border: "1px solid var(--divider)",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <span style={{ fontSize: "calc(12.5px * var(--ts, 1))", fontWeight: 600, color: "var(--ink)" }}>
                      {snippet.label}
                    </span>
                    <PocketButton
                      size="sm"
                      variant="soft"
                      onClick={() => void handleCopySnippet(snippet.id, snippet.command)}
                    >
                      {copied ? <Check size={12} /> : <Copy size={12} />}
                      {copied ? "已复制" : "复制"}
                    </PocketButton>
                  </div>
                  <code
                    className="mono"
                    style={{
                      fontSize: "calc(11.5px * var(--ts, 1))",
                      color: "var(--ink)",
                      background: "var(--surface)",
                      border: "1px solid var(--divider)",
                      borderRadius: 6,
                      padding: "6px 8px",
                      overflowWrap: "anywhere",
                    }}
                  >
                    {snippet.command}
                  </code>
                  <span style={{ fontSize: "calc(11.5px * var(--ts, 1))", color: "var(--muted)" }}>
                    {snippet.note}
                  </span>
                </div>
              );
            })}
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "flex-end",
              gap: 6,
              paddingTop: 4,
              flexWrap: "wrap",
            }}
          >
            <PocketButton
              size="sm"
              variant="soft"
              onClick={() => {
                setCliModalOpen(false);
                openSettingsFrame("machines");
              }}
            >
              <span>前往 CLI 与 Skill 设置</span>
              <ArrowRight size={12} />
            </PocketButton>
            <PocketButton size="sm" variant="ghost" onClick={closeDetailView}>
              返回扩展市场
            </PocketButton>
          </div>
        </div>
        </div>
      ) : null}

      {activeDetail === "action-chain" ? (
        <div key="action-chain" className="ext-detail-stage" data-testid="ext-detail-action-chain">
          {renderDetailBar()}
          <ActionChainPluginModal
            inline
            open={actionChainModalOpen}
            onOpenChange={setActionChainModalOpen}
            installed={actionChainState.installed}
            enabled={actionChainState.enabled}
            busy={busyIds.has(ACTION_CHAIN_PLUGIN_ID)}
            savedBackend={assistantSettings.actionChainBackend ?? null}
            hasApiKey={assistantSettings.actionChainHasApiKey === true}
            keyPreview={assistantSettings.actionChainKeyPreview}
            onInstall={async () => {
              const item =
                downloadablePlugins.find((p) => isActionChainPlugin(p)) ??
                buildActionChainMarketplaceItem({ installed: false, enabled: false });
              await handleInstallPlugin(item);
            }}
            onToggleEnabled={async (next) => {
              const item =
                downloadablePlugins.find((p) => isActionChainPlugin(p)) ??
                buildActionChainMarketplaceItem({ installed: actionChainState.installed, enabled: actionChainState.enabled });
              await handleTogglePlugin(item, next);
            }}
            onUninstall={async () => {
              const item =
                downloadablePlugins.find((p) => isActionChainPlugin(p)) ??
                buildActionChainMarketplaceItem({ installed: actionChainState.installed, enabled: actionChainState.enabled });
              await handleUninstallPlugin(item);
              setActionChainModalOpen(false);
            }}
            onSaveBackend={handleSaveActionChainBackend}
            onClearApiKey={handleClearActionChainApiKey}
            onProbeBackend={(backend, apiKey) =>
              probeActionChainBackend({
                deviceId: selectedCuHostId || initialCuHostId || undefined,
                backend,
                ...(apiKey ? { apiKey } : {}),
              })
            }
          />
        </div>
      ) : null}
    </div>
  );
}
