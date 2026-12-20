import { useEffect, useMemo, useState } from "react";
import { Linking, Pressable, ScrollView, View, type ImageSourcePropType } from "react-native";
import { Text } from "react-native-paper";
import { Stack, useLocalSearchParams } from "expo-router";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  ACTION_CHAIN_DESKTOP_BENCHMARK,
  ACTION_CHAIN_PLUGIN_ID,
  ACTION_CHAIN_PLUGIN_SEARCH_TEXT,
  ACTION_CHAIN_QUICK_PRESETS,
  actionChainBenchmarkMetrics,
  actionChainDraftFromBackend,
  actionChainProviderOptionsFor,
  applyActionChainProtocolSwitch,
  isNewerSemver,
  resolveActionChainPluginState,
  runActionChainBuiltInSelfCheck,
  validateActionChainManualForm,
  type ActionChainSelfCheckResult,
  type AssistantPluginId,
  type AssistantWebhookTool,
  type PluginCapabilityBinding,
  type PluginIconName,
} from "@herdr-pocket/protocol";
import { Card, PageBackground, SectionHeader } from "../../components/ui";
import { Row, RowDivider, Toggle, type RowIcon } from "../../components/rows";
import { ConfigSnackbar, Field, Input, Pill } from "../../components/configParts";
import { PocketButton, PocketChip, PocketChips, PocketSegmented, PocketSheet, RowAction } from "../../components/pocket";
import {
  loadAssistant,
  probeActionChainBackend,
  updateActionChainSettings,
  updateAssistantPlugins,
  useAssistant,
} from "../../lib/assistant";
import {
  DEFAULT_MOBILE_THEME_ID,
  MOBILE_BUILTIN_ACTION_CHAIN_PACK,
  MOBILE_BUILTIN_COMPUTER_USE_PACK,
  OFFICIAL_EXT_SOURCE_ID,
  OPENCU_UPSTREAM_ATTRIBUTION,
  getAvailableMobileThemes,
  getMobilePluginWebhookPresets,
  getMobileStorePlugins,
  getMobileStoreThemes,
  isActionChainPlugin,
  isAiBrowserPlugin,
  isComputerUsePlugin,
  isThemeUpdateAvailable,
  resolvePluginDisplayIcon,
  resolvePluginUpstream,
  useExtensions,
  type ExtensionUpstreamAttribution,
  type MobileThemeSwatches,
} from "../../lib/extensions";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space } from "../../theme/tokens";

type MarketTab = "all" | "themes" | "plugins" | "installed" | "sources";

const CAPABILITY_PLUGIN_AVATARS: Readonly<{
  aiBrowser: ImageSourcePropType;
  openCu: ImageSourcePropType;
  actionChain: ImageSourcePropType;
}> = {
  aiBrowser: require("../../../assets/plugins/ai-browser.webp"),
  openCu: require("../../../assets/plugins/opencu.webp"),
  actionChain: require("../../../assets/plugins/action-chain.webp"),
};

const PLUGIN_ICON_MAP: Record<PluginIconName, RowIcon> = {
  globe: "web",
  monitor: "monitor",
  terminal: "console",
  database: "database-search-outline",
  "folder-search": "source-branch",
  "book-open": "book-open-page-variant-outline",
  webhook: "webhook",
  bell: "bell-outline",
  code: "code-tags",
  "shield-alert": "shield-alert-outline",
  "file-text": "file-document-outline",
  sparkles: "auto-fix",
  blocks: "puzzle-outline",
};

const BUILT_IN_ASSISTANT_CAPABILITY_IDS = new Set([
  "xiaoyang-herdr",
  "xiaoyang-uniflo",
  "xiaoyang-workspace",
  "xiaoyang-webfetch",
  "xiaoyang-webhooks",
]);

/** Built-in assistant plugins installed by default. AI Browser is NOT built-in; install it from the store. */
const BASE_ASSISTANT_PLUGINS: Array<{
  id: AssistantPluginId;
  icon: RowIcon;
  title: string;
  sub: string;
}> = [
  { id: "herdr", icon: "console", title: "Herdr", sub: "空间、终端与会话管理" },
  { id: "uniflo", icon: "database-search-outline", title: "Uniflo", sub: "会话历史、检索与用量" },
  { id: "workspace", icon: "source-branch", title: "代码与 Git", sub: "文件读取、搜索与 Git 状态" },
  { id: "webfetch", icon: "book-open-page-variant-outline", title: "网页阅读", sub: "抓取公开网页正文" },
  { id: "webhooks", icon: "webhook", title: "Webhook", sub: "通知外部服务" },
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

function parseTabParam(raw: string | string[] | undefined): MarketTab {
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (v === "themes" || v === "plugins" || v === "installed" || v === "sources" || v === "all") return v;
  return "all";
}

function ThemeMiniPreview({ sw, borderColor }: { sw?: MobileThemeSwatches; borderColor: string }) {
  if (!sw) return null;
  return (
    <View
      style={{
        height: 68,
        borderRadius: radius.sm,
        backgroundColor: sw.page,
        borderWidth: 1,
        borderColor,
        flexDirection: "row",
        overflow: "hidden",
      }}
    >
      <View
        style={{
          width: "26%",
          backgroundColor: sw.surface,
          padding: 8,
          gap: 5,
          borderRightWidth: 1,
          borderRightColor: borderColor,
        }}
      >
        <View style={{ height: 4, borderRadius: 2, backgroundColor: sw.primary }} />
        <View style={{ height: 4, borderRadius: 2, backgroundColor: sw.ink, opacity: 0.25 }} />
        <View style={{ height: 4, borderRadius: 2, backgroundColor: sw.ink, opacity: 0.2 }} />
      </View>
      <View style={{ flex: 1, padding: 8, justifyContent: "space-between" }}>
        <View style={{ backgroundColor: sw.surface, borderRadius: 6, padding: 6, gap: 4 }}>
          <View style={{ height: 4, width: "78%", borderRadius: 2, backgroundColor: sw.ink, opacity: 0.8 }} />
          <View style={{ height: 6, width: "38%", borderRadius: 3, backgroundColor: sw.accent }} />
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <View style={{ flexDirection: "row", gap: 3 }}>
            {[sw.page, sw.surface, sw.primary, sw.accent].map((c, idx) => (
              <View
                key={`${c}-${idx}`}
                style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: c, borderWidth: 1, borderColor }}
              />
            ))}
          </View>
          <View style={{ height: 8, width: 34, borderRadius: 4, backgroundColor: sw.primary }} />
        </View>
      </View>
    </View>
  );
}

export default function PluginsScreen() {
  const p = usePalette();
  const params = useLocalSearchParams<{ tab?: string }>();
  const mode = p.dark ? "dark" : "light";
  const plugins = useAssistant((s) => s.plugins);
  const webhooks = useAssistant((s) => s.webhooks);
  const loaded = useAssistant((s) => s.loaded);
  const actionChainEnabled = useAssistant((s) => s.actionChainEnabled);
  const actionChainBackend = useAssistant((s) => s.actionChainBackend);
  const actionChainHasApiKey = useAssistant((s) => s.actionChainHasApiKey);
  const actionChainKeyPreview = useAssistant((s) => s.actionChainKeyPreview);

  const ext = useExtensions();
  const [tab, setTab] = useState<MarketTab>(() => parseTabParam(params.tab));
  const [query, setQuery] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [desc, setDesc] = useState("");
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [newSourceUrl, setNewSourceUrl] = useState("");
  const [actionChainSheetOpen, setActionChainSheetOpen] = useState(false);
  const initialAcDraft = useMemo(() => actionChainDraftFromBackend(actionChainBackend), [actionChainBackend]);
  const [acProvider, setAcProvider] = useState(initialAcDraft.provider);
  const [acModel, setAcModel] = useState(initialAcDraft.model);
  const [acBaseUrl, setAcBaseUrl] = useState(initialAcDraft.baseUrl);
  const [acKeyEnv, setAcKeyEnv] = useState(initialAcDraft.apiKeyEnv);
  const [acBypassProxy, setAcBypassProxy] = useState<boolean | undefined>(initialAcDraft.bypassProxy);
  const [acSupportsImages, setAcSupportsImages] = useState<boolean | undefined>(initialAcDraft.supportsImages);
  const [acApiKey, setAcApiKey] = useState("");
  const [acError, setAcError] = useState<string | null>(null);
  const [acSaving, setAcSaving] = useState(false);
  const [acProbing, setAcProbing] = useState(false);
  const [acProbeNote, setAcProbeNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [acChecks, setAcChecks] = useState<ActionChainSelfCheckResult[] | null>(null);

  useEffect(() => {
    setAcProvider(initialAcDraft.provider);
    setAcModel(initialAcDraft.model);
    setAcBaseUrl(initialAcDraft.baseUrl);
    setAcKeyEnv(initialAcDraft.apiKeyEnv);
    setAcBypassProxy(initialAcDraft.bypassProxy);
    setAcSupportsImages(initialAcDraft.supportsImages);
    setAcError(null);
  }, [initialAcDraft]);

  const actionChainLocalInstalled = useMemo(
    () => ext.installedPlugins.some((inst) => inst.pack.id === ACTION_CHAIN_PLUGIN_ID),
    [ext.installedPlugins],
  );
  const actionChainState = useMemo(
    () =>
      resolveActionChainPluginState({
        localInstalled: actionChainLocalInstalled,
        enabled: actionChainEnabled,
        backend: actionChainBackend,
      }),
    [actionChainBackend, actionChainEnabled, actionChainLocalInstalled],
  );
  const acMetrics = useMemo(() => actionChainBenchmarkMetrics(), []);
  const acProviders = useMemo(
    () => actionChainProviderOptionsFor(actionChainBackend?.provider),
    [actionChainBackend?.provider],
  );

  useEffect(() => {
    if (params.tab) setTab(parseTabParam(params.tab));
  }, [params.tab]);

  useEffect(() => {
    if (!loaded) void loadAssistant();
  }, [loaded]);

  useEffect(() => {
    const anyLoaded = Object.values(useExtensions.getState().catalogs).some((c) => c.status !== "idle");
    if (!anyLoaded) void useExtensions.getState().refreshAllSources();
  }, []);

  const queryWords = useMemo(() => query.trim().toLowerCase().split(/\s+/).filter(Boolean), [query]);
  const matches = (hay: string) => queryWords.length === 0 || queryWords.every((w) => hay.toLowerCase().includes(w));

  const localThemes = useMemo(() => getAvailableMobileThemes(ext), [ext]);
  const localThemeIds = useMemo(() => new Set(localThemes.map((t) => t.pack.id)), [localThemes]);
  const storeThemes = useMemo(() => getMobileStoreThemes(ext), [ext]);
  const storeThemeById = useMemo(() => new Map(storeThemes.map((r) => [r.entry.id, r])), [storeThemes]);

  const themeCards = useMemo(() => {
    const list: Array<{
      id: string;
      name: string;
      nameZh: string;
      version: string;
      descriptionZh: string;
      modes: Array<"light" | "dark">;
      defaultMode: "light" | "dark";
      preview: Partial<Record<"light" | "dark", MobileThemeSwatches>>;
      tags: string[];
      local: boolean;
      source: "builtin" | "store" | "local";
      store?: { sourceId: string; entry: (typeof storeThemes)[number]["entry"] };
      updateVersion?: string;
    }> = [];
    for (const item of localThemes) {
      const remote = storeThemeById.get(item.pack.id);
      const canUpdate = remote && item.source !== "local" && isThemeUpdateAvailable(remote.entry.version, item.pack.version);
      list.push({
        id: item.pack.id,
        name: item.pack.name,
        nameZh: item.pack.nameZh,
        version: item.pack.version,
        descriptionZh: item.pack.descriptionZh,
        modes: item.pack.modes,
        defaultMode: item.pack.defaultMode,
        preview: item.pack.preview,
        tags: item.pack.tags,
        local: true,
        source: item.source,
        ...(canUpdate && remote ? { store: remote, updateVersion: remote.entry.version } : {}),
      });
    }
    if (tab !== "installed") {
      for (const remote of storeThemes) {
        if (localThemeIds.has(remote.entry.id)) continue;
        const e = remote.entry;
        list.push({
          id: e.id,
          name: e.name,
          nameZh: e.nameZh,
          version: e.version,
          descriptionZh: e.descriptionZh,
          modes: e.modes,
          defaultMode: e.defaultMode,
          preview: e.preview,
          tags: e.tags,
          local: false,
          source: "store",
          store: remote,
        });
      }
    }
    return list.filter((c) => matches(`${c.id} ${c.name} ${c.nameZh} ${c.tags.join(" ")} ${c.descriptionZh}`));
  }, [localThemes, localThemeIds, queryWords, storeThemeById, storeThemes, tab]);

  const storePlugins = useMemo(() => getMobileStorePlugins(ext), [ext]);
  const storePluginById = useMemo(() => new Map(storePlugins.map((r) => [r.entry.id, r])), [storePlugins]);

  const pluginCards = useMemo(() => {
    const seen = new Set<string>();
    let hasComputerUse = false;
    let hasActionChain = false;
    const computerUseEnabled = ext.plugins.computerUse;
    const list: Array<{
      id: string;
      name: string;
      nameZh: string;
      version: string;
      category: string;
      icon: PluginIconName;
      descriptionZh: string;
      upstream?: ExtensionUpstreamAttribution;
      capability?: PluginCapabilityBinding;
      isAiBrowser: boolean;
      isComputerUse: boolean;
      isActionChain: boolean;
      statusLabel?: string;
      installed: boolean;
      enabled: boolean;
      store?: (typeof storePlugins)[number];
      updateVersion?: string;
    }> = [];
    for (const inst of ext.installedPlugins) {
      if (inst.pack.category === "capability" && BUILT_IN_ASSISTANT_CAPABILITY_IDS.has(inst.pack.id)) continue;
      seen.add(inst.pack.id);
      const aiBrowser = isAiBrowserPlugin(inst.pack);
      const computerUse = isComputerUsePlugin(inst.pack);
      const actionChain = isActionChainPlugin(inst.pack);
      if (computerUse) hasComputerUse = true;
      if (actionChain) hasActionChain = true;
      const remote = storePluginById.get(inst.pack.id);
      const canUpdate = remote && isNewerSemver(remote.entry.version, inst.pack.version);
      list.push({
        id: inst.pack.id,
        name: inst.pack.name,
        nameZh: inst.pack.nameZh,
        version: inst.pack.version,
        category: inst.pack.category,
        icon: resolvePluginDisplayIcon(inst.pack),
        descriptionZh: inst.pack.descriptionZh,
        upstream: resolvePluginUpstream(inst.pack),
        capability: inst.pack.capability,
        isAiBrowser: aiBrowser,
        isComputerUse: computerUse,
        isActionChain: actionChain,
        ...(actionChain ? { statusLabel: actionChainState.label } : {}),
        installed: actionChain ? actionChainState.installed : true,
        enabled: aiBrowser
          ? inst.enabled && plugins.browser
          : computerUse
            ? inst.enabled && computerUseEnabled
            : actionChain
              ? actionChainState.enabled
              : inst.enabled,
        ...(remote ? { store: remote } : {}),
        ...(canUpdate && remote ? { updateVersion: remote.entry.version } : {}),
      });
    }
    if (tab !== "installed") {
      for (const remote of storePlugins) {
        if (seen.has(remote.entry.id)) continue;
        if (remote.entry.category === "capability" && BUILT_IN_ASSISTANT_CAPABILITY_IDS.has(remote.entry.id)) continue;
        const e = remote.entry;
        const aiBrowser = isAiBrowserPlugin(e);
        const computerUse = isComputerUsePlugin(e);
        const actionChain = isActionChainPlugin(e);
        if (computerUse) hasComputerUse = true;
        if (actionChain) hasActionChain = true;
        const legacyInstalled =
          (aiBrowser && plugins.browser) ||
          (computerUse && computerUseEnabled) ||
          (actionChain && actionChainState.installed);
        list.push({
          id: e.id,
          name: e.name,
          nameZh: e.nameZh,
          version: e.version,
          category: e.category,
          icon: resolvePluginDisplayIcon(e),
          descriptionZh: e.descriptionZh,
          upstream: resolvePluginUpstream(e),
          capability: e.capability,
          isAiBrowser: aiBrowser,
          isComputerUse: computerUse,
          isActionChain: actionChain,
          ...(actionChain ? { statusLabel: actionChainState.label } : {}),
          installed: legacyInstalled,
          enabled: actionChain ? actionChainState.enabled : legacyInstalled,
          store: remote,
        });
      }
    } else if (!seen.has("ai-browser") && plugins.browser) {
      list.unshift({
        id: "ai-browser",
        name: "AI Browser",
        nameZh: "AI 浏览器",
        version: "1.0.0",
        category: "capability",
        icon: "globe",
        descriptionZh: "跨平台浏览器，支持操作流与接口抓包",
        isAiBrowser: true,
        isComputerUse: false,
        isActionChain: false,
        installed: true,
        enabled: true,
      });
    }
    if (!hasComputerUse && (tab !== "installed" || computerUseEnabled)) {
      const cu = MOBILE_BUILTIN_COMPUTER_USE_PACK;
      list.push({
        id: cu.id,
        name: cu.name,
        nameZh: cu.nameZh,
        version: cu.version,
        category: cu.category,
        icon: "monitor",
        descriptionZh: cu.descriptionZh,
        upstream: cu.upstream ?? OPENCU_UPSTREAM_ATTRIBUTION,
        capability: cu.capability,
        isAiBrowser: false,
        isComputerUse: true,
        isActionChain: false,
        installed: computerUseEnabled,
        enabled: computerUseEnabled,
      });
    }
    if (!hasActionChain && (tab !== "installed" || actionChainState.installed)) {
      const ac = MOBILE_BUILTIN_ACTION_CHAIN_PACK;
      list.push({
        id: ac.id,
        name: ac.name,
        nameZh: ac.nameZh,
        version: ac.version,
        category: ac.category,
        icon: ac.icon,
        descriptionZh: ac.descriptionZh,
        isAiBrowser: false,
        isComputerUse: false,
        isActionChain: true,
        statusLabel: actionChainState.label,
        installed: actionChainState.installed,
        enabled: actionChainState.enabled,
      });
    }
    return list.filter((item) =>
      matches(
        `${item.id} ${item.name} ${item.nameZh} ${item.category} ${item.descriptionZh} ${item.upstream?.name ?? ""} ${item.capability?.cli ?? ""} ${item.isActionChain ? ACTION_CHAIN_PLUGIN_SEARCH_TEXT : ""}`,
      ),
    );
  }, [actionChainState.enabled, actionChainState.installed, actionChainState.label, ext.installedPlugins, ext.plugins.computerUse, plugins.browser, queryWords, storePluginById, storePlugins, tab]);

  const filteredBasePlugins = useMemo(
    () => BASE_ASSISTANT_PLUGINS.filter((item) => matches(`${item.id} ${item.title} ${item.sub}`)),
    [queryWords],
  );

  const webhookPresets = useMemo(() => getMobilePluginWebhookPresets(ext), [ext]);
  const loadingAny = ext.sources.some((s) => s.enabled && ext.catalogs[s.id]?.status === "loading");

  const toggle = async (id: AssistantPluginId, next: boolean) => {
    setSaving(id);
    try {
      await updateAssistantPlugins({ plugins: { ...plugins, [id]: next } });
      setToast(next ? "已启用" : "已关闭");
    } catch (e) {
      setToast((e as Error).message);
    } finally {
      setSaving(null);
    }
  };

  const addWebhook = async () => {
    const cleanName = name.trim();
    const cleanUrl = url.trim();
    if (!cleanName || !cleanUrl) {
      setToast("请填写名称与地址");
      return;
    }
    try {
      const parsed = new URL(cleanUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("地址需以 http:// 或 https:// 开头");
      }
    } catch (e) {
      setToast((e as Error).message || "地址格式错误");
      return;
    }
    setSaving("webhooks");
    try {
      const next: AssistantWebhookTool[] = [
        ...webhooks,
        {
          id: slugifyHookId(cleanName, webhooks),
          name: cleanName,
          description: desc.trim() || cleanName,
          url: cleanUrl,
          ...(secret.trim() ? { secretHeader: secret.trim() } : {}),
        },
      ];
      await updateAssistantPlugins({
        plugins: { ...plugins, webhooks: true },
        webhooks: next,
      });
      setName("");
      setDesc("");
      setUrl("");
      setSecret("");
      setAdding(false);
      setToast(`已添加「${cleanName}」`);
    } catch (e) {
      setToast((e as Error).message);
    } finally {
      setSaving(null);
    }
  };

  const removeWebhook = async (id: string) => {
    setSaving(`rm-${id}`);
    try {
      await updateAssistantPlugins({ webhooks: webhooks.filter((w) => w.id !== id) });
      setToast("已移除");
    } catch (e) {
      setToast((e as Error).message);
    } finally {
      setSaving(null);
    }
  };

  const handleInstallActionChain = async () => {
    setBusyId(ACTION_CHAIN_PLUGIN_ID);
    try {
      ext.installBuiltinPlugin(MOBILE_BUILTIN_ACTION_CHAIN_PACK);
      await updateActionChainSettings({ actionChainEnabled: true });
      setActionChainSheetOpen(true);
      setToast("已安装「行动链快决策」，可在此设置决策模型");
    } catch (e) {
      setToast((e as Error).message || "安装失败");
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleActionChain = async (next: boolean) => {
    setBusyId(ACTION_CHAIN_PLUGIN_ID);
    try {
      if (!ext.installedPlugins.some((inst) => inst.pack.id === ACTION_CHAIN_PLUGIN_ID)) {
        ext.installBuiltinPlugin(MOBILE_BUILTIN_ACTION_CHAIN_PACK);
      }
      ext.setPluginEnabled(ACTION_CHAIN_PLUGIN_ID, next);
      await updateActionChainSettings({ actionChainEnabled: next });
      setToast(next ? "已启用「行动链快决策」" : "已停用「行动链快决策」");
    } catch (e) {
      setToast((e as Error).message || "切换失败");
    } finally {
      setBusyId(null);
    }
  };

  const handleUninstallActionChain = async () => {
    setBusyId(ACTION_CHAIN_PLUGIN_ID);
    try {
      ext.uninstallPlugin(ACTION_CHAIN_PLUGIN_ID);
      await updateActionChainSettings({ actionChainEnabled: false, actionChainBackend: null });
      setActionChainSheetOpen(false);
      setToast("已卸载「行动链快决策」");
    } catch (e) {
      setToast((e as Error).message || "卸载失败");
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveActionChainBackend = async () => {
    const validated = validateActionChainManualForm(
      {
        provider: acProvider,
        model: acModel,
        baseUrl: acBaseUrl,
        apiKeyEnv: acKeyEnv,
        localAuthSource: "",
        bypassProxy: acBypassProxy,
        supportsImages: acSupportsImages,
      },
      actionChainBackend,
    );
    if (!validated.ok) {
      setAcError(validated.message);
      setToast(validated.message);
      return;
    }
    setAcError(null);
    setAcSaving(true);
    try {
      if (!ext.installedPlugins.some((inst) => inst.pack.id === ACTION_CHAIN_PLUGIN_ID)) {
        ext.installBuiltinPlugin(MOBILE_BUILTIN_ACTION_CHAIN_PACK);
      }
      const cleanKey = acApiKey.trim();
      await updateActionChainSettings({
        actionChainBackend: validated.backend,
        ...(cleanKey ? { actionChainApiKey: cleanKey } : {}),
      });
      if (cleanKey) setAcApiKey("");
      setToast("已保存行动链决策模型参数");
    } catch (e) {
      const msg = (e as Error).message || "保存失败";
      setAcError(msg);
      setToast(msg);
    } finally {
      setAcSaving(false);
    }
  };

  const handleClearActionChainApiKey = async () => {
    const validated = validateActionChainManualForm(
      {
        provider: acProvider,
        model: acModel,
        baseUrl: acBaseUrl,
        apiKeyEnv: acKeyEnv,
        localAuthSource: "",
        bypassProxy: acBypassProxy,
        supportsImages: acSupportsImages,
      },
      actionChainBackend,
    );
    setAcError(null);
    setAcSaving(true);
    try {
      await updateActionChainSettings({
        ...(validated.ok ? { actionChainBackend: validated.backend } : {}),
        actionChainApiKey: null,
      });
      setAcApiKey("");
      setToast("已清除云端加密同步的 API Key");
    } catch (e) {
      const msg = (e as Error).message || "清除密钥失败";
      setAcError(msg);
      setToast(msg);
    } finally {
      setAcSaving(false);
    }
  };

  const handleProbeActionChain = async () => {
    const validated = validateActionChainManualForm(
      {
        provider: acProvider,
        model: acModel,
        baseUrl: acBaseUrl,
        apiKeyEnv: acKeyEnv,
        localAuthSource: "",
        bypassProxy: acBypassProxy,
        supportsImages: acSupportsImages,
      },
      actionChainBackend,
    );
    if (!validated.ok) {
      setAcError(validated.message);
      setToast(validated.message);
      return;
    }
    setAcError(null);
    setAcProbing(true);
    try {
      const res = await probeActionChainBackend({
        backend: validated.backend,
        ...(acApiKey.trim() ? { apiKey: acApiKey.trim() } : {}),
      });
      const text = res.ok
        ? `连通正常 · ${res.latencyMs}ms${res.model ? ` · ${res.model}` : ""}`
        : res.error || "连通测试未通过";
      setAcProbeNote({ ok: res.ok, text });
      setToast(text);
    } catch (e) {
      const msg = (e as Error).message || "连通测试失败";
      setAcProbeNote({ ok: false, text: msg });
      setToast(msg);
    } finally {
      setAcProbing(false);
    }
  };

  const showThemes = tab === "all" || tab === "themes" || tab === "installed";
  const showPlugins = tab === "all" || tab === "plugins" || tab === "installed";
  const showSources = tab === "sources";
  const showSectionTitles = tab === "all" || tab === "installed";

  return (
    <PageBackground>
      <Stack.Screen options={{ title: "扩展市场" }} />
      <ScrollView contentContainerStyle={{ padding: space.lg, paddingBottom: 48, gap: space.md }}>
        <PocketSegmented
          compact
          segments={[
            { value: "all", label: "全部" },
            { value: "themes", label: "主题" },
            { value: "plugins", label: "插件" },
            { value: "installed", label: "已安装" },
            { value: "sources", label: "扩展源" },
          ]}
          value={tab}
          onChange={(v) => setTab(v as MarketTab)}
        />

        {!showSources ? (
          <Input
            value={query}
            onChangeText={setQuery}
            placeholder="搜索主题或插件"
            autoCapitalize="none"
          />
        ) : null}

        {showThemes ? (
          <>
            {showSectionTitles ? <SectionHeader title="主题" /> : null}
            {themeCards.length === 0 ? (
              <Card style={{ padding: space.lg }}>
                <Text style={{ color: p.muted, textAlign: "center" }}>
                  {loadingAny ? "加载中…" : "无匹配主题"}
                </Text>
              </Card>
            ) : (
              <View style={{ gap: space.md }}>
                {themeCards.map((card) => {
                  const active = ext.activeThemeId === card.id;
                  const pvMode = card.modes.includes(mode) ? mode : card.defaultMode;
                  const sw = card.preview[pvMode] ?? card.preview[card.defaultMode];
                  const removable = card.local && card.source !== "builtin" && card.id !== DEFAULT_MOBILE_THEME_ID;
                  return (
                    <Card
                      key={card.id}
                      style={{
                        padding: space.md,
                        gap: space.sm,
                        borderWidth: active ? 2 : 1,
                        borderColor: active ? p.primary : p.divider,
                      }}
                    >
                      <Pressable onPress={() => (card.local ? ext.setActiveTheme(card.id) : undefined)}>
                        <ThemeMiniPreview sw={sw} borderColor={p.divider} />
                      </Pressable>
                      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink }}>
                            {card.nameZh}
                          </Text>
                          <Text numberOfLines={1} style={{ fontSize: 12, color: p.muted }}>
                            {card.name} · v{card.version}
                          </Text>
                        </View>
                        {card.local ? (
                          <Pill text={card.source === "builtin" ? "内置" : "已安装"} tone="good" />
                        ) : null}
                      </View>
                      <Text numberOfLines={1} style={{ fontSize: 12.5, color: p.muted, lineHeight: 18 }}>
                        {card.descriptionZh}
                      </Text>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap", paddingTop: 2 }}>
                        {card.local ? (
                          active ? (
                            <Pill text="使用中" tone="good" />
                          ) : (
                            <PocketButton
                              size="sm"
                              variant="primary"
                              onPress={() => {
                                ext.setActiveTheme(card.id);
                                setToast(`已切换为「${card.nameZh}」`);
                              }}
                            >
                              <Text style={{ color: p.onPrimary, fontFamily: fonts.bodyBold, fontSize: 12.5 }}>启用</Text>
                            </PocketButton>
                          )
                        ) : (
                          <PocketButton
                            size="sm"
                            variant="primary"
                            loading={busyId === card.id}
                            onPress={async () => {
                              if (!card.store) return;
                              setBusyId(card.id);
                              try {
                                const pack = await ext.installTheme(card.store.sourceId, card.store.entry);
                                setToast(`已安装「${pack.nameZh}」`);
                              } catch (e) {
                                setToast((e as Error).message);
                              } finally {
                                setBusyId(null);
                              }
                            }}
                          >
                            <Text style={{ color: p.onPrimary, fontFamily: fonts.bodyBold, fontSize: 12.5 }}>安装</Text>
                          </PocketButton>
                        )}
                        {card.local && card.updateVersion && card.store ? (
                          <PocketButton
                            size="sm"
                            variant="soft"
                            loading={busyId === card.id}
                            onPress={async () => {
                              if (!card.store) return;
                              setBusyId(card.id);
                              try {
                                const pack = await ext.installTheme(card.store.sourceId, card.store.entry);
                                setToast(`已更新至 v${pack.version}`);
                              } catch (e) {
                                setToast((e as Error).message);
                              } finally {
                                setBusyId(null);
                              }
                            }}
                          >
                            <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 12.5 }}>
                              更新 v{card.updateVersion}
                            </Text>
                          </PocketButton>
                        ) : null}
                        {removable ? (
                          <PocketButton
                            size="sm"
                            variant="ghost"
                            onPress={() => {
                              ext.uninstallTheme(card.id);
                              setToast(`已卸载「${card.nameZh}」`);
                            }}
                          >
                            卸载
                          </PocketButton>
                        ) : null}
                      </View>
                    </Card>
                  );
                })}
              </View>
            )}
          </>
        ) : null}

        {showPlugins ? (
          <>
            {showSectionTitles ? <SectionHeader title="插件" /> : null}
            {pluginCards.length === 0 ? (
              <Card style={{ padding: space.lg }}>
                <Text style={{ color: p.muted, textAlign: "center" }}>
                  {loadingAny ? "加载中…" : tab === "installed" ? "暂无已安装扩展插件" : "无匹配插件"}
                </Text>
              </Card>
            ) : (
              <Card style={{ paddingVertical: space.xs }}>
                {pluginCards.map((item, idx) => (
                  <View key={item.id}>
                    {idx > 0 ? <RowDivider /> : null}
                    <Row
                      icon={item.isActionChain ? "lightning-bolt-outline" : PLUGIN_ICON_MAP[item.icon] ?? "puzzle-outline"}
                      avatarSource={
                        item.isAiBrowser
                          ? CAPABILITY_PLUGIN_AVATARS.aiBrowser
                          : item.isComputerUse
                            ? CAPABILITY_PLUGIN_AVATARS.openCu
                            : item.isActionChain
                              ? CAPABILITY_PLUGIN_AVATARS.actionChain
                              : undefined
                      }
                      title={`${item.nameZh} · v${item.version}`}
                      sub={item.statusLabel ? `${item.statusLabel} · ${item.descriptionZh}` : item.descriptionZh}
                      right={
                        item.installed ? (
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            <Toggle
                              value={item.enabled}
                              label={item.nameZh}
                              onChange={async (v) => {
                                if (item.isActionChain) {
                                  await handleToggleActionChain(v);
                                  return;
                                }
                                if (ext.installedPlugins.some((inst) => inst.pack.id === item.id)) {
                                  ext.setPluginEnabled(item.id, v);
                                }
                                if (item.isAiBrowser) {
                                  ext.setPocketPluginEnabled("ai-browser", v);
                                  await updateAssistantPlugins({ plugins: { ...plugins, browser: v } }).catch(() => undefined);
                                }
                                if (item.isComputerUse) {
                                  ext.setPocketPluginEnabled("computer-use", v);
                                }
                                setToast(v ? `已启用「${item.nameZh}」` : `已停用「${item.nameZh}」`);
                              }}
                            />
                            <RowAction
                              icon="trash-can-outline"
                              danger
                              a11y={`卸载 ${item.nameZh}`}
                              onPress={async () => {
                                if (item.isActionChain) {
                                  await handleUninstallActionChain();
                                  return;
                                }
                                ext.uninstallPlugin(item.id);
                                if (item.isAiBrowser) {
                                  ext.setPocketPluginEnabled("ai-browser", false);
                                  if (plugins.browser) {
                                    await updateAssistantPlugins({ plugins: { ...plugins, browser: false } }).catch(() => undefined);
                                  }
                                }
                                if (item.isComputerUse) {
                                  ext.setPocketPluginEnabled("computer-use", false);
                                }
                                setToast(`已卸载「${item.nameZh}」`);
                              }}
                            />
                          </View>
                        ) : (
                          <PocketButton
                            size="sm"
                            variant="primary"
                            loading={busyId === item.id}
                            onPress={async () => {
                              if (item.isActionChain) {
                                await handleInstallActionChain();
                                return;
                              }
                              if (!item.store && !item.isComputerUse) return;
                              setBusyId(item.id);
                              try {
                                const pack = item.store
                                  ? await ext.installPlugin(item.store.sourceId, item.store.entry)
                                  : ext.installBuiltinPlugin(MOBILE_BUILTIN_COMPUTER_USE_PACK);
                                if (item.isAiBrowser) {
                                  ext.setPocketPluginEnabled("ai-browser", true);
                                  await updateAssistantPlugins({ plugins: { ...plugins, browser: true } }).catch(() => undefined);
                                }
                                if (item.isComputerUse) {
                                  ext.setPocketPluginEnabled("computer-use", true);
                                }
                                setToast(`已安装「${pack.nameZh}」`);
                              } catch (e) {
                                setToast((e as Error).message);
                              } finally {
                                setBusyId(null);
                              }
                            }}
                          >
                            <Text style={{ color: p.onPrimary, fontFamily: fonts.bodyBold, fontSize: 12.5 }}>安装</Text>
                          </PocketButton>
                        )
                      }
                    >
                      {item.isActionChain ? (
                        <View style={{ paddingTop: space.xs, flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm }}>
                          <PocketButton
                            size="sm"
                            variant="soft"
                            onPress={() => setActionChainSheetOpen(true)}
                          >
                            <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 12 }}>
                              模型参数与自检
                            </Text>
                          </PocketButton>
                          {actionChainBackend?.model ? (
                            <Pill text={actionChainBackend.model} tone="soft" />
                          ) : null}
                        </View>
                      ) : null}
                      {item.upstream ? (
                        <View style={{ paddingTop: space.xs, flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                          <Pressable
                            accessibilityRole="link"
                            accessibilityLabel={`Powered by ${item.upstream.name} · ${item.upstream.license}`}
                            onPress={() => {
                              const repoUrl = item.upstream?.repoUrl;
                              if (repoUrl && /^https:\/\//.test(repoUrl)) {
                                void Linking.openURL(repoUrl).catch(() => setToast("无法打开外部链接"));
                              }
                            }}
                            hitSlop={6}
                            style={({ pressed }) => ({
                              flexDirection: "row",
                              alignItems: "center",
                              gap: 4,
                              paddingHorizontal: 8,
                              paddingVertical: 3,
                              borderRadius: radius.pill,
                              backgroundColor: pressed ? p.surface3 : p.surface2,
                              borderWidth: 1,
                              borderColor: p.divider,
                            })}
                          >
                            <MaterialCommunityIcons name="open-in-new" size={12} color={p.accentText} />
                            <Text style={{ fontSize: 11.5, color: p.accentText, fontFamily: fonts.bodySemi }}>
                              {`Powered by ${item.upstream.name} · ${item.upstream.license}`}
                            </Text>
                          </Pressable>
                          {item.upstream.copyright ? (
                            <Text numberOfLines={1} style={{ fontSize: 11, color: p.faint }}>
                              {item.upstream.copyright}
                            </Text>
                          ) : null}
                        </View>
                      ) : null}
                      {item.installed && item.updateVersion && item.store ? (
                        <View style={{ paddingTop: space.xs }}>
                          <PocketButton
                            size="sm"
                            variant="soft"
                            loading={busyId === item.id}
                            onPress={async () => {
                              if (!item.store) return;
                              setBusyId(item.id);
                              try {
                                const pack = await ext.installPlugin(item.store.sourceId, item.store.entry);
                                setToast(`已更新至 v${pack.version}`);
                              } catch (e) {
                                setToast((e as Error).message);
                              } finally {
                                setBusyId(null);
                              }
                            }}
                          >
                            <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 12 }}>
                              更新 v{item.updateVersion}
                            </Text>
                          </PocketButton>
                        </View>
                      ) : null}
                    </Row>
                  </View>
                ))}
              </Card>
            )}

            {filteredBasePlugins.length > 0 ? (
              <>
                <SectionHeader title="基础插件" />
                <Card style={{ paddingVertical: space.xs }}>
                  {filteredBasePlugins.map((item, idx) => (
                    <View key={item.id}>
                      {idx > 0 ? <RowDivider /> : null}
                      <Row
                        icon={item.icon}
                        title={item.title}
                        sub={item.sub}
                        right={
                          <Toggle
                            value={plugins[item.id]}
                            disabled={saving === item.id}
                            label={item.title}
                            onChange={(v) => void toggle(item.id, v)}
                          />
                        }
                      />
                    </View>
                  ))}
                </Card>
              </>
            ) : null}

            {plugins.webhooks || webhooks.length > 0 || webhookPresets.length > 0 ? (
              <>
                <SectionHeader title={`Webhook（${webhooks.length}/16）`} />
                {webhookPresets.length > 0 ? (
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
                    {webhookPresets.map((preset) => (
                      <Pressable
                        key={preset.pluginId}
                        onPress={() => {
                          setName(preset.defaultName);
                          setDesc(preset.description);
                          setUrl("");
                          setSecret("");
                          setAdding(true);
                          setToast(`已套用「${preset.defaultName}」`);
                        }}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 5,
                          paddingHorizontal: 10,
                          paddingVertical: 6,
                          borderRadius: radius.pill,
                          backgroundColor: p.accentContainer,
                        }}
                      >
                        <MaterialCommunityIcons name="bell-outline" size={14} color={p.accentText} />
                        <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 12 }}>
                          {preset.defaultName}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                ) : null}
                <Card style={{ paddingVertical: space.xs }}>
                  {webhooks.map((hook, i) => (
                    <View key={hook.id}>
                      {i > 0 ? <RowDivider /> : null}
                      <Row
                        icon="webhook"
                        title={hook.name}
                        sub={hook.url}
                        right={
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                            {hook.secretHeader ? <Pill text="密钥" tone="good" /> : null}
                            <RowAction
                              icon="trash-can-outline"
                              danger
                              a11y={`删除 ${hook.name}`}
                              disabled={saving === `rm-${hook.id}`}
                              onPress={() => void removeWebhook(hook.id)}
                            />
                          </View>
                        }
                      />
                    </View>
                  ))}
                  {webhooks.length > 0 ? <RowDivider /> : null}
                  <Row icon="plus" title={adding ? "收起" : "新增 Webhook"} onPress={() => setAdding((v) => !v)} />
                </Card>

                {adding ? (
                  <Card style={{ padding: space.lg, gap: space.md }}>
                    <Field title="名称">
                      <Input value={name} onChangeText={setName} placeholder="如：飞书群通知" />
                    </Field>
                    <Field title="说明">
                      <Input value={desc} onChangeText={setDesc} placeholder="可选" />
                    </Field>
                    <Field title="地址">
                      <Input
                        mono
                        value={url}
                        onChangeText={setUrl}
                        placeholder="https://hooks.example.com/trigger"
                        autoCapitalize="none"
                      />
                    </Field>
                    <Field title="X-Webhook-Secret">
                      <Input mono value={secret} onChangeText={setSecret} placeholder="可选" autoCapitalize="none" />
                    </Field>
                    <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
                      <PocketButton variant="ghost" size="sm" onPress={() => setAdding(false)}>
                        取消
                      </PocketButton>
                      <PocketButton variant="primary" size="sm" loading={saving === "webhooks"} onPress={() => void addWebhook()}>
                        <Text style={{ color: p.onPrimary, fontFamily: fonts.bodyBold, fontSize: 13 }}>保存</Text>
                      </PocketButton>
                    </View>
                  </Card>
                ) : null}
              </>
            ) : null}
          </>
        ) : null}

        {showSources ? (
          <>
            <SectionHeader title="扩展源" />
            <Card style={{ paddingVertical: space.xs }}>
              {ext.sources.map((src, idx) => {
                const cat = ext.catalogs[src.id];
                const tCount = cat?.catalog?.themes.length ?? 0;
                const pCount = cat?.catalog?.plugins?.length ?? 0;
                const sub =
                  cat?.status === "loading"
                    ? "加载中…"
                    : cat?.status === "error"
                      ? cat.error ?? "加载失败"
                      : cat?.status === "ready"
                        ? `${tCount} 主题 · ${pCount} 插件`
                        : src.url;
                return (
                  <View key={src.id}>
                    {idx > 0 ? <RowDivider /> : null}
                    <Row
                      icon="web"
                      title={src.id === OFFICIAL_EXT_SOURCE_ID ? "官方扩展源" : cat?.catalog?.store.nameZh || "自定义扩展源"}
                      sub={sub}
                      right={
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          {src.official ? null : (
                            <RowAction icon="trash-can-outline" danger a11y="删除" onPress={() => ext.removeSource(src.id)} />
                          )}
                          <Toggle value={src.enabled} label="启用" onChange={(v) => ext.toggleSource(src.id, v)} />
                        </View>
                      }
                    />
                  </View>
                );
              })}
              <RowDivider />
              <Row
                icon="refresh"
                title={loadingAny ? "刷新中…" : "刷新"}
                onPress={() => void ext.refreshAllSources()}
              />
            </Card>

            <Card style={{ padding: space.lg, gap: space.md }}>
              <Field title="添加扩展源（HTTPS）">
                <Input
                  mono
                  value={newSourceUrl}
                  onChangeText={setNewSourceUrl}
                  placeholder="https://example.com/extensions.json"
                  autoCapitalize="none"
                />
              </Field>
              <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
                <PocketButton
                  variant="primary"
                  size="sm"
                  onPress={() => {
                    const r = ext.addSource(newSourceUrl);
                    if (!r.ok) {
                      setToast(r.error);
                      return;
                    }
                    setNewSourceUrl("");
                    setToast("已添加");
                  }}
                >
                  <Text style={{ color: p.onPrimary, fontFamily: fonts.bodyBold, fontSize: 13 }}>添加</Text>
                </PocketButton>
              </View>
            </Card>
          </>
        ) : null}
      </ScrollView>

      <PocketSheet
        visible={actionChainSheetOpen}
        onDismiss={() => setActionChainSheetOpen(false)}
        title="行动链快决策"
        sub="原生桌面 4 级定位 · 决策模型参数 · D01–D12 基准"
      >
        <View style={{ gap: space.md, paddingBottom: space.lg }}>
          <Card style={{ padding: space.md, gap: space.sm }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
              <View style={{ flex: 1, gap: 3 }}>
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
                  状态：{actionChainState.label}
                </Text>
                <Text style={{ fontSize: 12, color: p.muted }}>
                  未安装或停用时零后台占用；安装后多端同步参数，移动鼠标即刻让权。
                </Text>
              </View>
              {actionChainState.installed ? (
                <Toggle
                  label="启用行动链快决策"
                  value={actionChainState.enabled}
                  disabled={busyId === ACTION_CHAIN_PLUGIN_ID}
                  onChange={(v) => void handleToggleActionChain(v)}
                />
              ) : (
                <PocketButton
                  size="sm"
                  variant="primary"
                  loading={busyId === ACTION_CHAIN_PLUGIN_ID}
                  onPress={() => void handleInstallActionChain()}
                >
                  <Text style={{ color: p.onPrimary, fontFamily: fonts.bodyBold, fontSize: 12.5 }}>安装</Text>
                </PocketButton>
              )}
            </View>
            {actionChainState.installed ? (
              <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
                <PocketButton
                  size="sm"
                  variant="danger"
                  disabled={busyId === ACTION_CHAIN_PLUGIN_ID}
                  onPress={() => void handleUninstallActionChain()}
                >
                  <Text style={{ color: p.error, fontFamily: fonts.bodyBold, fontSize: 12 }}>卸载插件</Text>
                </PocketButton>
              </View>
            ) : null}
          </Card>

          <Card style={{ padding: space.md, gap: space.md }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>决策模型与协议设置</Text>
            <Field title="决策协议">
              <PocketChips>
                {ACTION_CHAIN_QUICK_PRESETS.map((preset) => (
                  <PocketChip
                    key={preset.id}
                    label={preset.label}
                    on={acProvider === preset.provider}
                    onPress={() => {
                      const next = applyActionChainProtocolSwitch(
                        { model: acModel, baseUrl: acBaseUrl, apiKeyEnv: acKeyEnv },
                        preset,
                      );
                      setAcProvider(next.provider);
                      setAcModel(next.model);
                      setAcBaseUrl(next.baseUrl);
                      setAcKeyEnv(next.apiKeyEnv);
                      setAcBypassProxy(next.bypassProxy);
                      setAcSupportsImages(next.supportsImages);
                      setAcError(null);
                      setAcProbeNote(null);
                    }}
                  />
                ))}
                {acProviders
                  .filter((opt) => !ACTION_CHAIN_QUICK_PRESETS.some((preset) => preset.provider === opt.value))
                  .map((opt) => (
                    <PocketChip
                      key={opt.value}
                      label={opt.label}
                      on={acProvider === opt.value}
                      onPress={() => {
                        setAcProvider(opt.value);
                        setAcError(null);
                        setAcProbeNote(null);
                      }}
                    />
                  ))}
              </PocketChips>
            </Field>
            <Field title="决策模型名称" hint="填写目标模型 ID；留空时使用服务端默认决策模型">
              <Input
                value={acModel}
                onChangeText={(v) => {
                  setAcModel(v);
                  setAcError(null);
                }}
                placeholder="例如 gemini-decision-2 / gpt-4.1-mini"
                autoCapitalize="none"
              />
            </Field>
            <Field title="决策服务地址 URL" hint="仅支持 http:// 或 https://，拒绝内嵌账号密码">
              <Input
                value={acBaseUrl}
                onChangeText={(v) => {
                  setAcBaseUrl(v);
                  setAcError(null);
                }}
                placeholder="https://decision.example.com/v1"
                autoCapitalize="none"
              />
            </Field>
            <Field
              title={actionChainHasApiKey ? `API Key（中继加密同步 · 已保存${actionChainKeyPreview ? ` ${actionChainKeyPreview}` : ""}）` : "API Key（中继加密同步）"}
              hint="中继加密保存，多端自动同步，留空保持当前密钥"
            >
              <Input
                value={acApiKey}
                onChangeText={(v) => {
                  setAcApiKey(v);
                  setAcError(null);
                }}
                placeholder={actionChainHasApiKey ? "留空保持当前密钥，输入新值可覆盖" : "直接粘贴 API Key，留空时改用宿主机环境变量"}
                autoCapitalize="none"
                secureTextEntry
              />
              {actionChainHasApiKey ? (
                <View style={{ flexDirection: "row", justifyContent: "flex-end", paddingTop: 4 }}>
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    disabled={acSaving || busyId === ACTION_CHAIN_PLUGIN_ID}
                    onPress={() => void handleClearActionChainApiKey()}
                  >
                    <Text style={{ color: p.error, fontFamily: fonts.bodyBold, fontSize: 12 }}>清除密钥</Text>
                  </PocketButton>
                </View>
              ) : null}
            </Field>
            <Field title="宿主机环境变量名（可选）" hint="仅保存大写环境变量名，严禁填写明文密钥">
              <Input
                value={acKeyEnv}
                onChangeText={(v) => {
                  setAcKeyEnv(v);
                  setAcError(null);
                }}
                placeholder="例如 GEMINI_API_KEY / DECISION_API_KEY"
                autoCapitalize="characters"
              />
            </Field>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
              <View style={{ flex: 1 }}>
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.ink }}>跳过本机代理直连</Text>
                <Text style={{ fontSize: 11.5, color: p.muted }}>直连局域网或自建决策网关，不走系统代理</Text>
              </View>
              <Toggle
                label="跳过本机代理直连"
                value={Boolean(acBypassProxy)}
                onChange={(v) => {
                  setAcBypassProxy(v);
                  setAcError(null);
                }}
              />
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
              <View style={{ flex: 1 }}>
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.ink }}>发送屏幕图像帧</Text>
                <Text style={{ fontSize: 11.5, color: p.muted }}>多模态决策模型可附带当前画面截图</Text>
              </View>
              <Toggle
                label="发送屏幕图像帧"
                value={Boolean(acSupportsImages)}
                onChange={(v) => {
                  setAcSupportsImages(v);
                  setAcError(null);
                }}
              />
            </View>
            {acError ? (
              <Text style={{ color: p.error, fontSize: 12.5 }}>{acError}</Text>
            ) : null}
            {acProbeNote ? (
              <Text style={{ color: acProbeNote.ok ? p.accentText : p.error, fontSize: 12.5 }}>{acProbeNote.text}</Text>
            ) : null}
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
              <PocketButton
                size="sm"
                variant="soft"
                loading={acProbing}
                onPress={() => void handleProbeActionChain()}
              >
                <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 12.5 }}>测试连通</Text>
              </PocketButton>
              <PocketButton
                size="sm"
                variant="primary"
                loading={acSaving}
                onPress={() => void handleSaveActionChainBackend()}
              >
                <Text style={{ color: p.onPrimary, fontFamily: fonts.bodyBold, fontSize: 12.5 }}>保存模型参数</Text>
              </PocketButton>
            </View>
          </Card>

          <Card style={{ padding: space.md, gap: space.sm }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
                桌面安全与自检（12 项校验）
              </Text>
              <PocketButton
                size="sm"
                variant="soft"
                onPress={() => {
                  const res = runActionChainBuiltInSelfCheck();
                  setAcChecks(res);
                  const passed = res.filter((c) => c.ok).length;
                  setToast(`自检完成：${passed}/${res.length} 项通过`);
                }}
              >
                <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 12 }}>运行自检</Text>
              </PocketButton>
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
              {acMetrics.map((m) => (
                <Pill key={m.id} text={`${m.label} ${m.value}`} tone="good" />
              ))}
            </View>
            {acChecks ? (
              <View style={{ gap: 6, paddingTop: space.xs }}>
                {acChecks.map((chk) => (
                  <View key={chk.id} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <Text style={{ flex: 1, fontSize: 12, color: p.ink }}>{`${chk.label}：${chk.detail}`}</Text>
                    <Pill text={chk.ok ? "通过" : "异常"} tone={chk.ok ? "good" : "plain"} />
                  </View>
                ))}
              </View>
            ) : null}
            <Text style={{ fontSize: 11.5, color: p.muted }}>
              覆盖 {ACTION_CHAIN_DESKTOP_BENCHMARK.map((s) => s.titleZh).slice(0, 6).join("、")} 等 {ACTION_CHAIN_DESKTOP_BENCHMARK.length} 项安全与定位校验。
            </Text>
          </Card>
        </View>
      </PocketSheet>

      <ConfigSnackbar message={toast} onDismiss={() => setToast(null)} />
    </PageBackground>
  );
}
