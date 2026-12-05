import { useEffect, useMemo, useState, type CSSProperties } from "react";
import {
  ArrowRight,
  Bell,
  Blocks,
  BookOpen,
  Check,
  Code,
  Copy,
  Database,
  Download,
  FileText,
  FolderSearch,
  Globe,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  Sparkles,
  Terminal,
  Trash2,
  Webhook,
  X,
} from "lucide-react";
import type { AssistantPluginId, AssistantWebhookTool, PluginIconName } from "@herdr-pocket/protocol";
import { PocketBadge, PocketButton, PocketCard, PocketIconButton, PocketInput, PocketModal, PocketSwitch, useToast } from "../../components/PocketUI";
import { ExtensionSourcesSection, FileIconThemeStorePanel, ThemeStorePanel } from "../../components/ThemeStorePanel";
import {
  AI_BROWSER_HRP_SNIPPETS,
  dismissAiBrowserCliHint,
  isAiBrowserCliHintDismissed,
  shouldShowAiBrowserCliHelper,
} from "../../lib/hrpOptional";
import {
  assistantStore,
  loadAssistantSettings,
  resolveAssistantPlugins,
  updateAssistantSettings,
} from "../../lib/assistant";
import {
  buildPluginMarketplace,
  getInstalledWebhookPresets,
  installPluginFromStore,
  pluginStore,
  setInstalledPluginEnabled,
  uninstallPlugin,
  type PluginMarketplaceItem,
} from "../../lib/extensions";
import { localHostIdStore } from "../../lib/fonts";
import { clientConfigStore, setConfig, useClientConfig } from "../../lib/config";
import { native, type CefRuntimeInstallStatus } from "../../lib/native";
import { liveStore, settingsStore } from "../../lib/store";
import { refreshAllThemeSources, themeStore } from "../../lib/themes";
import { closeSettingsFrame, openAiBrowserTab, openSettingsFrame } from "../../shell/shellStore";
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

const CATEGORY_LABELS: Record<PluginMarketplaceItem["category"], string> = {
  capability: "浏览器",
  webhook: "通知",
  commands: "指令",
  workflow: "工作流",
};

/** Built-in assistant plugins installed by default. AI Browser is NOT built-in; it is installed from the store. */
const BASE_ASSISTANT_PLUGINS: Array<{
  id: AssistantPluginId;
  title: string;
  about: string;
  icon: typeof Globe;
}> = [
  { id: "herdr", title: "Herdr", about: "空间、终端与会话管理", icon: Terminal },
  { id: "uniflo", title: "Uniflo", about: "会话历史、检索与用量", icon: Database },
  { id: "workspace", title: "代码与 Git", about: "文件读取、搜索与 Git 状态", icon: FolderSearch },
  { id: "webfetch", title: "网页阅读", about: "抓取公开网页正文", icon: BookOpen },
  { id: "webhooks", title: "Webhook", about: "通知外部服务", icon: Webhook },
];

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

export function PluginsPane({ embedded = false, initialTab = "all" }: { embedded?: boolean; initialTab?: MarketplaceTab } = {}) {
  const toast = useToast();
  const cfg = useClientConfig();
  const server = settingsStore.use((s) => s.server);
  const assistantSettings = assistantStore.use((s) => s.settings);
  const ts = themeStore.use((s) => s);
  const ps = pluginStore.use((s) => s);

  const [tab, setTab] = useState<MarketplaceTab>(initialTab);
  const [query, setQuery] = useState("");
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [busyPlugin, setBusyPlugin] = useState<string | null>(null);
  const [cefStatus, setCefStatus] = useState<CefRuntimeInstallStatus | null>(null);
  const [cefBusy, setCefBusy] = useState(false);
  const [addingHook, setAddingHook] = useState(false);
  const [hookName, setHookName] = useState("");
  const [hookDesc, setHookDesc] = useState("");
  const [hookUrl, setHookUrl] = useState("");
  const [hookSecret, setHookSecret] = useState("");
  const [cliHintDismissed, setCliHintDismissed] = useState(() => isAiBrowserCliHintDismissed());
  const [cliModalOpen, setCliModalOpen] = useState(false);
  const [copiedSnippetId, setCopiedSnippetId] = useState<string | null>(null);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    if (server) void loadAssistantSettings().catch(() => undefined);
  }, [server]);

  useEffect(() => {
    const anyLoaded = Object.values(themeStore.get().catalogs).some((c) => c.status !== "idle");
    if (!anyLoaded) void refreshAllThemeSources();
  }, []);

  useEffect(() => {
    if (!native.cefSupported()) return;
    let alive = true;
    const refresh = () => {
      void native.cefEngineStatus().then((st) => {
        if (alive && st) setCefStatus(st);
      });
    };
    refresh();
    const off = native.onCefProgress((ev) => {
      if (!alive) return;
      setCefStatus((prev) =>
        prev
          ? {
              ...prev,
              downloading: ev.downloading,
              progress: ev.progress,
              stage: ev.stage,
              error: ev.error,
            }
          : prev,
      );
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

  // Installable store/local plugin packs (includes AI Browser; excludes the 5 built-in assistant capability manifests).
  const allStorePlugins = useMemo(() => buildPluginMarketplace(query, ps, ts), [query, ps, ts]);
  const downloadablePlugins = useMemo(() => {
    const list: PluginMarketplaceItem[] = [];
    let hasAiBrowser = false;
    for (const p of allStorePlugins) {
      if (p.category === "capability" && p.id !== "ai-browser") continue;
      const isAiBrowser = p.id === "ai-browser";
      if (isAiBrowser) hasAiBrowser = true;
      // Preserve legacy installs where config.plugins.aiBrowser was already enabled before store tracking.
      const installed = isAiBrowser ? p.installed || cfg.plugins.aiBrowser : p.installed;
      const enabled = isAiBrowser ? cfg.plugins.aiBrowser && (p.installed ? p.enabled : true) : p.enabled;
      if (tab === "installed" && !installed) continue;
      list.push({ ...p, installed, enabled });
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
        installed: cfg.plugins.aiBrowser,
        enabled: cfg.plugins.aiBrowser,
        source: "store",
      });
    }
    return list;
  }, [allStorePlugins, cfg.plugins.aiBrowser, queryWords, tab]);

  const webhookPresets = useMemo(() => getInstalledWebhookPresets(ps), [ps]);

  const filteredBasePlugins = useMemo(
    () =>
      BASE_ASSISTANT_PLUGINS.filter((item) => matchesQuery(`${item.id} ${item.title} ${item.about}`)),
    [queryWords],
  );

  const syncAiBrowserState = async (enabled: boolean) => {
    await setConfig("plugins.aiBrowser", enabled);
    if (server && plugins.browser !== enabled) {
      await updateAssistantSettings({ plugins: { ...plugins, browser: enabled } }).catch(() => undefined);
    }
  };

  const handleInstallPlugin = async (item: PluginMarketplaceItem) => {
    const target = item.updateAvailable ?? item.store;
    const isAiBrowser = item.id === "ai-browser";
    if (!target && !isAiBrowser) return;
    setBusyPlugin(item.id);
    try {
      const pack = target ? await installPluginFromStore(target.sourceId, target.entry) : null;
      const name = pack?.nameZh ?? item.nameZh;
      if (isAiBrowser) {
        await syncAiBrowserState(true);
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
      toast(`${item.installed ? "已更新" : "已安装"}「${name}」`);
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusyPlugin(null);
    }
  };

  const handleTogglePlugin = async (item: PluginMarketplaceItem, next: boolean) => {
    setBusyPlugin(item.id);
    try {
      if (ps.installed.some((p) => p.pack.id === item.id)) {
        setInstalledPluginEnabled(item.id, next);
      }
      if (item.id === "ai-browser") {
        await syncAiBrowserState(next);
      }
      toast(next ? `已启用「${item.nameZh}」` : `已停用「${item.nameZh}」`);
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusyPlugin(null);
    }
  };

  const handleUninstallPlugin = async (item: PluginMarketplaceItem) => {
    setBusyPlugin(item.id);
    try {
      uninstallPlugin(item.id);
      if (item.id === "ai-browser") {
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
      toast(`已卸载「${item.nameZh}」`);
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusyPlugin(null);
    }
  };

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

  const handleDismissCliHint = () => {
    dismissAiBrowserCliHint();
    setCliHintDismissed(true);
    setCliModalOpen(false);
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

  return (
    <div className={embedded ? "ext-mkt" : "pane ext-mkt"}>
      <div className="ext-mkt-head">
        {!showSources ? (
          <div className="ts-search">
            <Search size={14} />
            <PocketInput
              value={query}
              placeholder="搜索主题、图标或插件"
              onChange={(e) => setQuery(e.target.value)}
              spellCheck={false}
            />
          </div>
        ) : null}
        <div className="segmented" role="tablist" aria-label="扩展市场分类">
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

      {showThemes ? (
        <>
          {showSectionTitles ? <SetHeading>主题</SetHeading> : null}
          <ThemeStorePanel
            hideActiveRow
            hideToolbar
            hideSources
            externalQuery={query}
            externalFilter={tab === "installed" ? "installed" : "all"}
          />
        </>
      ) : null}

      {showIconThemes ? (
        <>
          {showSectionTitles ? <SetHeading>文件图标主题</SetHeading> : null}
          <FileIconThemeStorePanel
            hideActiveRow
            hideToolbar
            hideSources
            externalQuery={query}
            externalFilter={tab === "installed" ? "installed" : "all"}
          />
        </>
      ) : null}

      {showPlugins ? (
        <>
          {showSectionTitles ? <SetHeading>插件</SetHeading> : null}
          {downloadablePlugins.length === 0 ? (
            <div className="faint" style={{ fontSize: "calc(12.5px * var(--ts, 1))", padding: "6px 0" }}>
              {loadingCatalog ? "加载中…" : tab === "installed" ? "暂无已安装扩展插件" : "无匹配插件"}
            </div>
          ) : (
            <div className="ext-plugin-grid" role="list">
              {downloadablePlugins.map((item) => {
                const Icon = PLUGIN_ICONS[item.icon] ?? Blocks;
                const busy = busyPlugin === item.id;
                return (
                  <article key={item.id} role="listitem" className={`ext-plugin-card${item.installed ? " is-installed" : ""}`}>
                    <div className="ext-plugin-top">
                      <span className="ext-plugin-icon" aria-hidden="true">
                        <Icon size={16} />
                      </span>
                      <div className="ext-plugin-meta">
                        <div className="ext-plugin-title">
                          <span className="truncate">{item.nameZh}</span>
                          <span className="ts-ver mono faint">v{item.version}</span>
                        </div>
                        <div className="ts-card-badges">
                          <PocketBadge tone={item.category === "commands" ? "lav" : "sky"}>
                            {CATEGORY_LABELS[item.category]}
                          </PocketBadge>
                          {item.installed ? (
                            <PocketBadge tone="mint">{item.source === "local" ? "本地" : "已安装"}</PocketBadge>
                          ) : null}
                          {item.id === "ai-browser" && cefStatus ? (
                            <PocketBadge tone={cefStatus.running ? "mint" : cefStatus.installed ? "sky" : "neutral"}>
                              {cefStatus.needsUpdate
                                ? "内核需更新"
                                : cefStatus.running
                                  ? "CEF 158 运行中"
                                  : cefStatus.installed
                                    ? "CEF 158 就绪"
                                    : "CEF 158"}
                            </PocketBadge>
                          ) : null}
                        </div>
                      </div>
                    </div>
                    <div className="ext-plugin-desc" title={item.descriptionZh}>
                      {item.descriptionZh}
                    </div>
                    {item.id === "ai-browser" && cefStatus?.downloading ? (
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
                    <div className="ext-plugin-foot">
                      {item.installed ? (
                        <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <PocketSwitch
                            checked={item.enabled}
                            disabled={busy}
                            label={item.nameZh}
                            onCheckedChange={(v) => void handleTogglePlugin(item, v)}
                          />
                          {item.id === "ai-browser" && cefStatus?.downloading ? (
                            <PocketButton
                              size="sm"
                              variant="ghost"
                              onClick={() => void native.cefEngineCancelInstall()}
                            >
                              取消下载
                            </PocketButton>
                          ) : item.id === "ai-browser" && cefStatus && (!cefStatus.installed || cefStatus.needsUpdate) ? (
                            <PocketButton
                              size="sm"
                              variant="soft"
                              disabled={cefBusy}
                              onClick={() => void handleInstallCefRuntime()}
                            >
                              <Download size={13} />
                              {cefBusy ? "下载中…" : cefStatus.needsUpdate ? "更新内核" : "下载内核"}
                            </PocketButton>
                          ) : item.id === "ai-browser" && cefStatus && !cefStatus.running ? (
                            <PocketButton
                              size="sm"
                              variant="soft"
                              disabled={cefBusy}
                              onClick={() => void handleStartCefRuntime()}
                            >
                              {cefBusy ? "启动中…" : "启动内核"}
                            </PocketButton>
                          ) : null}
                          {item.id === "ai-browser" && item.enabled ? (
                            <PocketButton size="sm" variant="soft" onClick={handleOpenAiBrowser}>
                              打开
                            </PocketButton>
                          ) : null}
                          {item.updateAvailable ? (
                            <PocketButton
                              size="sm"
                              variant="soft"
                              disabled={busy}
                              onClick={() => void handleInstallPlugin(item)}
                            >
                              <RefreshCw size={13} />
                              更新 v{item.updateAvailable.version}
                            </PocketButton>
                          ) : null}
                          <PocketButton
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            onClick={() => void handleUninstallPlugin(item)}
                          >
                            <Trash2 size={13} />
                            卸载
                          </PocketButton>
                        </div>
                      ) : (
                        <PocketButton size="sm" disabled={busy} onClick={() => void handleInstallPlugin(item)}>
                          <Download size={13} />
                          {busy ? "安装中…" : "安装"}
                        </PocketButton>
                      )}
                    </div>
                    {item.id === "ai-browser" &&
                    shouldShowAiBrowserCliHelper({ installed: item.installed, dismissed: cliHintDismissed }) ? (
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          padding: "6px 8px",
                          borderRadius: 8,
                          background: "var(--surface-2)",
                          border: "1px solid var(--divider)",
                          fontSize: "calc(11.5px * var(--ts, 1))",
                          color: "var(--muted)",
                          minWidth: 0,
                        }}
                      >
                        <span
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 6,
                            minWidth: 0,
                            overflow: "hidden",
                          }}
                        >
                          <Terminal size={13} style={{ flex: "none", color: "var(--faint)" }} />
                          <span className="truncate">
                            可选：配合 <code className="mono">hrp</code> CLI 与动态索引 Skill 使用
                          </span>
                        </span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flex: "none" }}>
                          <PocketButton size="sm" variant="ghost" onClick={() => setCliModalOpen(true)}>
                            查看命令
                          </PocketButton>
                          <PocketButton size="sm" variant="ghost" onClick={() => openSettingsFrame("machines")}>
                            <span>前往 CLI 与 Skill 设置</span>
                            <ArrowRight size={12} />
                          </PocketButton>
                          <PocketIconButton
                            size="sm"
                            aria-label="不再提示"
                            tooltip="不再提示"
                            onClick={handleDismissCliHint}
                          >
                            <X size={12} />
                          </PocketIconButton>
                        </span>
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
          )}

          {filteredBasePlugins.length > 0 ? (
            <>
              <SetHeading>基础插件</SetHeading>
              {filteredBasePlugins.map((item) => {
                const Icon = item.icon;
                const checked = plugins[item.id];
                return (
                  <SetRow
                    key={item.id}
                    title={
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                        <Icon size={15} style={{ color: "var(--primary)", flex: "none" }} />
                        <span>{item.title}</span>
                      </span>
                    }
                    about={item.about}
                  >
                    <PocketSwitch
                      checked={checked}
                      disabled={!server || savingKey === item.id}
                      label={item.title}
                      onCheckedChange={(v) => void toggleAssistantPlugin(item.id, v)}
                    />
                  </SetRow>
                );
              })}
            </>
          ) : null}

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

      {showSources ? <ExtensionSourcesSection /> : null}

      <PocketModal
        open={cliModalOpen}
        onOpenChange={setCliModalOpen}
        title="可选：hrp CLI 与极简 Skill"
        subtitle="纯按需使用，不安装也不影响桌面端 AI 浏览器"
        width={480}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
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
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              paddingTop: 4,
            }}
          >
            <PocketButton size="sm" variant="ghost" onClick={handleDismissCliHint}>
              不再提示
            </PocketButton>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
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
              <PocketButton size="sm" variant="ghost" onClick={() => setCliModalOpen(false)}>
                关闭
              </PocketButton>
            </div>
          </div>
        </div>
      </PocketModal>
    </div>
  );
}
