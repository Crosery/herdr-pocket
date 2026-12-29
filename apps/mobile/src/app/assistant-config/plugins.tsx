import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { Linking, Pressable, ScrollView, View } from "react-native";
import { Text } from "react-native-paper";
import { Stack, useLocalSearchParams } from "expo-router";
import * as Clipboard from "expo-clipboard";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import QRCode from "react-native-qrcode-svg";
import {
  ACTION_CHAIN_DESKTOP_BENCHMARK, ACTION_CHAIN_FULL_PROBE_MS,
  ACTION_CHAIN_PLUGIN_ID,
  ACTION_CHAIN_PLUGIN_SEARCH_TEXT,
  ACTION_CHAIN_QUICK_PRESETS,
  OFFICIAL_ASSISTANT_PLUGIN_CATALOG,
  matchesMarketplaceCatalog, actionChainModelLabel,
  QR_COMPLETE_AUTO_RETURN_MS,
  getOfficialAssistantPluginMeta,
  actionChainBenchmarkMetrics,
  actionChainDraftFromBackend,
  actionChainProviderOptionsFor,
  applyActionChainProtocolSwitch,
  isNewerSemver,
  isSocialProvisionCompleteStatus,
  resolveActionChainPluginState,
  resolveMarketplaceItemAudience,
  runActionChainBuiltInSelfCheck,
  validateActionChainManualForm,
  type ActionChainSelfCheckResult,
  type AssistantConnectorConfig,
  type AssistantPluginId,
  type AssistantWebhookTool,
  type PluginCapabilityBinding,
  type SocialQrPlatform,
} from "@herdr-pocket/protocol";
import { MobileActionChainProbe, type MobileDecisionNote } from "../../lib/mobileActionChainProbe";
import { Card, PageBackground, SectionHeader } from "../../components/ui";
import { MOBILE_COVER_DEFAULT_HEIGHT, MobilePluginCoverArt } from "../../components/MobilePluginCoverArt";
import { MobileOpenCuRuntimePanel } from "../../components/MobileOpenCuRuntimePanel";
import { MobileSdkPluginCenter, MobileSdkPluginDetailPage } from "../../components/MobileSdkPluginCenter";
import { MobileSettingsQuickConnectSection } from "../../components/MobileSettingsQuickConnectSection";
import { Row, RowDivider, Toggle, type RowIcon } from "../../components/rows";
import { ConfigSnackbar, Field, Input, Pill } from "../../components/configParts";
import { PocketButton, PocketChip, PocketChips, PocketSegmented, PocketSheet, RowAction } from "../../components/pocket";
import type { MobileFeishuBotCardProps } from "../../components/MobileFeishuBotCard";
import {
  MOBILE_SOCIAL_PLATFORMS,
  brandForMobileConnector,
  cancelSocialProvision,
  completeDemoSocialProvision,
  connectSocialManual,
  filterMobileSocialPlatforms,
  formatMobileSocialLiveState,
  loadAssistant,
  loadMobilePluginConfigs,
  pollSocialProvision,
  probeActionChainBackend,
  saveMobilePluginConfig,
  shouldShowMobileSocialSection,
  startSocialProvision,
  testMobilePluginConfig,
  testSocialConnector,
  updateActionChainSettings,
  updateAssistantPlugins,
  useAssistant,
  type MobileSocialPlatformSpec,
  type MobileSocialProvisionAttemptView,
} from "../../lib/assistant";
import { changeConfig, loadConfig, useAssistantConfig } from "../../lib/assistantConfig";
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
  resolvePluginUpstream,
  useExtensions,
  type ExtensionUpstreamAttribution,
  type MobileThemeSwatches,
} from "../../lib/extensions";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space } from "../../theme/tokens";

type MarketTab = "all" | "social" | "themes" | "plugins" | "installed" | "sources";

/** Per-tab minimum pill width (px) so 6-tab bar scrolls cleanly on 360px phones instead of clipping labels. */
const MARKET_TAB_MIN_ITEM_WIDTH_PX = 74;
const MARKET_TABS: Array<{ value: MarketTab; label: string }> = [
  { value: "all", label: "全部" },
  { value: "social", label: "连接" },
  { value: "themes", label: "主题" },
  { value: "plugins", label: "插件" },
  { value: "installed", label: "已安装" },
  { value: "sources", label: "扩展源" },
];

const SOCIAL_QR_POLL_FAST_MS = 800;
const SOCIAL_QR_POLL_NORMAL_MS = 1_800;
const SOCIAL_QR_POLL_SLOW_MS = 4_000;

const BUILT_IN_ASSISTANT_CAPABILITY_IDS = new Set([
  "xiaoyang-herdr",
  "xiaoyang-uniflo",
  "xiaoyang-workspace",
  "xiaoyang-webfetch",
  "xiaoyang-webhooks",
]);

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
  if (v === "social" || v === "themes" || v === "plugins" || v === "installed" || v === "sources" || v === "all") return v;
  return "all";
}

export default function PluginsScreen() {
  const p = usePalette();
  const params = useLocalSearchParams<{ tab?: string; plugin?: string }>();
  const plugins = useAssistant((s) => s.plugins);
  const pluginConfigs = useAssistant((s) => s.pluginConfigs);
  const webhooks = useAssistant((s) => s.webhooks);
  const loaded = useAssistant((s) => s.loaded);
  const actionChainEnabled = useAssistant((s) => s.actionChainEnabled);
  const actionChainBackend = useAssistant((s) => s.actionChainBackend);
  const actionChainHasApiKey = useAssistant((s) => s.actionChainHasApiKey);
  const actionChainInheritedFromAssistant = useAssistant((s) => s.actionChainInheritedFromAssistant);
  const actionChainKeyPreview = useAssistant((s) => s.actionChainKeyPreview);

  const ext = useExtensions();
  const [tab, setTab] = useState<MarketTab>(() => parseTabParam(params.tab));
  const [audienceFilter, setAudienceFilter] = useState<"all" | "assistant" | "shared">("all");
  const [query, setQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [activeSdkPluginId, setActiveSdkPluginId] = useState<string | null>(() => {
    const raw = Array.isArray(params.plugin) ? params.plugin[0] : params.plugin;
    return raw && getOfficialAssistantPluginMeta(raw) ? raw : null;
  });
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
  const [probeWindow] = useState(() => new MobileActionChainProbe());
  const [acProbeNote, setAcProbeNote] = useState<MobileDecisionNote | null>(null);
  const chainModelLabel = actionChainModelLabel({ actionChainBackend, actionChainHasApiKey, actionChainInheritedFromAssistant },
    acProbeNote?.inherited && actionChainInheritedFromAssistant ? acProbeNote : undefined);
  const [acChecks, setAcChecks] = useState<ActionChainSelfCheckResult[] | null>(null);
  const assistantModel = useAssistant((s) => s.model);
  const assistantCfg = useAssistantConfig((s) => s.config);
  const assistantCfgStale = useAssistantConfig((s) => s.configStale);
  useLayoutEffect(() => {
    setAcProbeNote(null);
    setAcProbing(false);
    return () => probeWindow.discard();
  }, [probeWindow, acApiKey, acBaseUrl, acKeyEnv, acModel, acProvider, acSupportsImages, acBypassProxy, assistantCfg,
    assistantModel, actionChainEnabled, actionChainBackend, actionChainHasApiKey, actionChainKeyPreview, actionChainInheritedFromAssistant]);
  const [activeSocial, setActiveSocial] = useState<MobileSocialPlatformSpec | null>(null);
  const [FeishuCardComp, setFeishuCardComp] = useState<ComponentType<MobileFeishuBotCardProps> | null>(null);
  useEffect(() => {
    if (activeSocial?.id !== "feishu" || FeishuCardComp) return;
    let alive = true;
    void import("../../components/MobileFeishuBotCard").then((m) => { if (alive) setFeishuCardComp(() => m.MobileFeishuBotCard); }).catch(() => {});
    return () => { alive = false; };
  }, [activeSocial?.id, FeishuCardComp]);
  const [socialMode, setSocialMode] = useState<"qr" | "manual">("qr");
  const [socialQr, setSocialQr] = useState<MobileSocialProvisionAttemptView | null>(null);
  const [socialQrStarting, setSocialQrStarting] = useState(false);
  const [socialQrError, setSocialQrError] = useState<string | null>(null);
  const [socialManualRegion, setSocialManualRegion] = useState<"feishu" | "lark">("feishu");
  const [socialManualLabel, setSocialManualLabel] = useState("");
  const [socialManualId, setSocialManualId] = useState("");
  const [socialManualSecret, setSocialManualSecret] = useState("");
  const [socialManualExtra, setSocialManualExtra] = useState("");
  const [socialSaving, setSocialSaving] = useState(false);
  const [socialTestingId, setSocialTestingId] = useState<string | null>(null);
  const socialAttemptIdRef = useRef<string | null>(null);
  const socialStartSeqRef = useRef(0);
  const socialReturnTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const allConnectors = useMemo(() => assistantCfg?.connectors ?? [], [assistantCfg?.connectors]);
  const activeSocialConns = useMemo(() => (activeSocial ? allConnectors.filter((c) => brandForMobileConnector(c) === activeSocial.id) : []), [activeSocial, allConnectors]);
  const socialQrComplete = isSocialProvisionCompleteStatus(socialQr?.status);
  const clearSocialReturnTimer = useCallback(() => { if (socialReturnTimerRef.current !== null) { clearTimeout(socialReturnTimerRef.current); socialReturnTimerRef.current = null; } }, []);

  useEffect(() => {
    if (!assistantCfg || assistantCfgStale) void loadConfig();
    void loadMobilePluginConfigs().catch(() => undefined);
  }, [assistantCfg, assistantCfgStale]);

  useEffect(() => {
    socialAttemptIdRef.current =
      socialQr?.id && !isSocialProvisionCompleteStatus(socialQr.status) ? socialQr.id : null;
  }, [socialQr?.id, socialQr?.status]);

  const stopSocialQr = useCallback(() => {
    clearSocialReturnTimer();
    socialStartSeqRef.current += 1;
    if (socialAttemptIdRef.current) {
      void cancelSocialProvision(socialAttemptIdRef.current);
      socialAttemptIdRef.current = null;
    }
    setSocialQr(null);
    setSocialQrError(null);
  }, [clearSocialReturnTimer]);

  const beginSocialQr = useCallback(
    async (platform: SocialQrPlatform) => {
      stopSocialQr();
      const seq = ++socialStartSeqRef.current;
      setSocialQrStarting(true);
      setSocialQrError(null);
      try {
        const attempt = await startSocialProvision(platform);
        if (socialStartSeqRef.current !== seq) {
          void cancelSocialProvision(attempt.id);
          return;
        }
        socialAttemptIdRef.current = attempt.id;
        setSocialQr(attempt);
        if (attempt.status === "failed" && attempt.error) {
          setSocialQrError(attempt.error);
        }
      } catch (e) {
        if (socialStartSeqRef.current !== seq) return;
        setSocialQrError((e as Error).message || "暂时无法生成二维码，请重试或手动填写凭证");
        setSocialQr(null);
      } finally {
        if (socialStartSeqRef.current === seq) setSocialQrStarting(false);
      }
    },
    [stopSocialQr],
  );

  useEffect(() => {
    const id = socialQr?.id;
    const st = socialQr?.status;
    if (!id || !st) return;
    if (st !== "starting" && st !== "pending" && st !== "scanned" && st !== "slow_down" && st !== "saving") return;
    let alive = true;
    const cadence =
      st === "starting" || st === "saving"
        ? SOCIAL_QR_POLL_FAST_MS
        : st === "slow_down"
          ? SOCIAL_QR_POLL_SLOW_MS
          : SOCIAL_QR_POLL_NORMAL_MS;
    const timer = setInterval(() => {
      void pollSocialProvision(id)
        .then((next) => {
          if (!alive || socialAttemptIdRef.current !== id) return;
          setSocialQr(next);
          if (next.status === "failed" && next.error) setSocialQrError(next.error);
          else if (next.status !== "expired") setSocialQrError(null);
          if (isSocialProvisionCompleteStatus(next.status)) {
            socialAttemptIdRef.current = null;
            setToast(`已接入「${next.connectorLabel || "连接"}」`);
            void loadConfig();
          }
        })
        .catch(() => {});
    }, cadence);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [socialQr?.id, socialQr?.status]);

  const closeSocialSheet = useCallback(() => {
    stopSocialQr();
    setSocialManualSecret("");
    setActiveSocial(null);
  }, [stopSocialQr]);

  const closeSocialSheetRef = useRef(closeSocialSheet);
  closeSocialSheetRef.current = closeSocialSheet;
  const stopSocialQrRef = useRef(stopSocialQr);
  stopSocialQrRef.current = stopSocialQr;
  const hasActiveSocial = Boolean(activeSocial);

  useEffect(() => {
    clearSocialReturnTimer();
    if (!hasActiveSocial || !socialQrComplete) return;
    socialReturnTimerRef.current = setTimeout(() => {
      socialReturnTimerRef.current = null;
      void loadConfig();
      closeSocialSheetRef.current();
    }, QR_COMPLETE_AUTO_RETURN_MS);
    return () => {
      if (socialReturnTimerRef.current !== null) {
        clearTimeout(socialReturnTimerRef.current);
        socialReturnTimerRef.current = null;
      }
    };
  }, [hasActiveSocial, socialQrComplete]);

  useEffect(() => () => stopSocialQrRef.current(), []);

  const openSocialSheet = (spec: MobileSocialPlatformSpec) => {
    stopSocialQr();
    setActiveSocial(spec);
    setSocialMode("qr");
    setSocialManualRegion("feishu");
    setSocialManualLabel(spec.name);
    setSocialManualId("");
    setSocialManualSecret("");
    setSocialManualExtra("");
    void beginSocialQr(spec.id);
  };

  const handleSaveMobileSocialManual = async () => {
    if (!activeSocial || socialSaving) return;
    const primary = socialManualId.trim();
    const secretVal = socialManualSecret.trim();
    const extra = socialManualExtra.trim();
    if (activeSocial.id === "wechat") {
      if (!secretVal) {
        setToast("请填写微信 Bot Token");
        return;
      }
    } else if (!primary || !secretVal) {
      setToast("请填写完整的账号标识与密钥");
      return;
    }
    setSocialSaving(true);
    try {
      const res = await connectSocialManual(
        activeSocial.id === "feishu"
          ? {
              platform: "feishu",
              appId: primary,
              appSecret: secretVal,
              region: socialManualRegion,
              label: socialManualLabel.trim() || undefined,
            }
          : activeSocial.id === "qq"
            ? {
                platform: "qq",
                appId: primary,
                appSecret: secretVal,
                ...(extra ? { ownerOpenId: extra } : {}),
                label: socialManualLabel.trim() || undefined,
              }
            : activeSocial.id === "wechat"
              ? {
                  platform: "wechat",
                  botToken: secretVal,
                  ...(primary ? { baseUrl: primary } : {}),
                  ...(extra ? { ownerIlinkId: extra } : {}),
                  label: socialManualLabel.trim() || undefined,
                }
              : activeSocial.id === "wecom"
                ? {
                    platform: "wecom",
                    botId: primary,
                    secret: secretVal,
                    label: socialManualLabel.trim() || undefined,
                  }
                : {
                    platform: "dingtalk",
                    clientId: primary,
                    clientSecret: secretVal,
                    label: socialManualLabel.trim() || undefined,
                  },
      );
      setSocialManualSecret("");
      setToast(
        res.connector.ownerPaired
          ? `已接入「${res.connector.label}」，双向通道已启动`
          : "凭证验证通过，请把认主配对码发给机器人完成绑定",
      );
    } catch (e) {
      setToast((e as Error).message || "验证机器人凭证失败");
    } finally {
      setSocialSaving(false);
    }
  };

  const handleToggleMobileConnector = async (c: AssistantConnectorConfig, nextEnabled: boolean) => {
    setSocialSaving(true);
    try {
      await changeConfig({
        connectors: allConnectors.map((x) => (x.id === c.id ? { ...x, enabled: nextEnabled } : x)),
      });
      setToast(`${c.label} 已${nextEnabled ? "启用" : "暂停"}`);
    } catch (e) {
      setToast((e as Error).message || "更新失败");
    } finally {
      setSocialSaving(false);
    }
  };

  const handleRemoveMobileConnector = async (c: AssistantConnectorConfig) => {
    setSocialSaving(true);
    try {
      await changeConfig({
        connectors: allConnectors.filter((x) => x.id !== c.id),
      });
      setToast(`已移除「${c.label}」`);
    } catch (e) {
      setToast((e as Error).message || "移除失败");
    } finally {
      setSocialSaving(false);
    }
  };

  const handleTestMobileConnector = async (c: AssistantConnectorConfig) => {
    setSocialTestingId(c.id);
    try {
      const res = await testSocialConnector({ id: c.id, kind: c.kind, label: c.label, endpoint: c.endpoint });
      setToast(res.message);
    } catch (e) {
      setToast((e as Error).message || "连通测试失败");
    } finally {
      setSocialTestingId(null);
    }
  };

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

  const validateDecisionForm = () => validateActionChainManualForm(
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

  const handleSaveActionChainBackend = async () => {
    const validated = validateDecisionForm();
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
    const validated = validateDecisionForm();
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
    const inherited = actionChainInheritedFromAssistant === true && !actionChainBackend && !acApiKey.trim() &&
      !acBaseUrl.trim() && !acKeyEnv.trim() && !acModel.trim() && acProvider === initialAcDraft.provider;
    const validated = inherited ? { ok: true as const, backend: null } : validateDecisionForm();
    if (!validated.ok) {
      setAcError(validated.message);
      setToast(validated.message);
      return;
    }
    setAcError(null);
    setAcProbing(true);
    const timeoutMs = acProbeNote?.quickTimeout ? ACTION_CHAIN_FULL_PROBE_MS : undefined;
    await probeWindow.run(() => probeActionChainBackend(validated.backend
      ? { backend: validated.backend, apiKey: acApiKey.trim() || undefined, timeoutMs } : { backend: null, timeoutMs }), inherited, note => {
      setAcProbeNote(note);
      setToast(note.text);
      setAcProbing(false);
    });
  };

  const showThemes = tab === "all" || tab === "themes" || tab === "installed";
  const showPlugins = tab === "all" || tab === "plugins" || tab === "installed";
  const showSources = tab === "sources";
  const showSectionTitles = tab === "all" || tab === "installed";

  const filteredSocialPlatforms = useMemo(() => filterMobileSocialPlatforms(query), [query]);
  const showSocialSection = shouldShowMobileSocialSection(tab, filteredSocialPlatforms.length);

  const { sharedMobilePlugins, notificationMobilePlugins, otherMobilePlugins } = useMemo(() => {
    const shared: typeof pluginCards = [];
    const notify: typeof pluginCards = [];
    const other: typeof pluginCards = [];
    for (const item of pluginCards) {
      const aud = resolveMarketplaceItemAudience({ id: item.id, category: item.category });
      if (item.category === "webhook") {
        notify.push(item);
      } else if (aud === "shared") {
        shared.push(item);
      } else {
        other.push(item);
      }
    }
    return {
      sharedMobilePlugins: shared,
      notificationMobilePlugins: notify,
      otherMobilePlugins: other,
    };
  }, [pluginCards]);

  const showAssistantSlice = showPlugins && (audienceFilter === "all" || audienceFilter === "assistant");
  const showSharedSlice = showPlugins && (audienceFilter === "all" || audienceFilter === "shared");

  const hasBrowserPack = sharedMobilePlugins.some(item => item.isAiBrowser);
  const mobileAudienceCounts = useMemo(() => {
    const countSdk = (aud: "assistant" | "shared") =>
      OFFICIAL_ASSISTANT_PLUGIN_CATALOG.filter((entry) => {
        if (entry.audience !== aud) return false;
        if (tab === "installed" && plugins[entry.id] !== true) return false;
        return matchesMarketplaceCatalog(entry, queryWords, hasBrowserPack);
      }).length;
    const assistantSdk = countSdk("assistant");
    const sharedSdk = countSdk("shared");
    const assistant = assistantSdk + notificationMobilePlugins.length + otherMobilePlugins.length;
    const shared = sharedSdk + sharedMobilePlugins.length;
    return { all: assistant + shared, assistant, shared, assistantSdk, sharedSdk };
  }, [hasBrowserPack, notificationMobilePlugins.length, otherMobilePlugins.length, plugins, queryWords, sharedMobilePlugins.length, tab]);

  const renderMobilePluginCardList = (items: typeof pluginCards) => (
    <View style={{ gap: 12 }}>
      {items.map((item) => {
        const isNotify = item.category === "webhook";
        const coverKind = isNotify ? "notification" : "capability";
        const catChip = isNotify
          ? { label: "消息通知", icon: "bell-outline" }
          : { label: "通用能力", icon: "layers-outline" };
        const metaLine = item.isComputerUse
          ? item.upstream?.name ?? "Daily-AC/opencu"
          : item.isActionChain && actionChainBackend?.model
            ? `官方 · v${item.version} · ${actionChainBackend.model}`
            : `官方 · v${item.version}`;

        const coverAndMeta = (
          <>
            <MobilePluginCoverArt
              pluginId={item.id}
              kind={coverKind}
              palette={p}
              height={MOBILE_COVER_DEFAULT_HEIGHT}
              badgeLabel={item.installed ? (item.enabled ? "已启用" : "已安装") : undefined}
              badgeActive={item.installed && item.enabled}
            />
            <View style={{ paddingHorizontal: 14, paddingTop: 12, paddingBottom: 4, gap: 4 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                <Text numberOfLines={1} style={{ fontSize: 14, fontWeight: "700", color: p.ink, flexShrink: 1 }}>
                  {item.nameZh}
                </Text>
                <MaterialCommunityIcons name="check-decagram-outline" size={14} color={p.faint ?? p.muted} />
              </View>
              <Text numberOfLines={1} style={{ fontSize: 11.5, lineHeight: 16, color: p.faint ?? p.muted }}>
                {metaLine}
              </Text>
              {item.isActionChain && item.installed ? (
                <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.ink }}>{chainModelLabel}</Text>
              ) : null}
              <Text numberOfLines={2} style={{ fontSize: 12.5, lineHeight: 18, minHeight: 36, color: p.muted, marginTop: 2 }}>
                {item.descriptionZh}
              </Text>
            </View>
          </>
        );

        return (
          <View
            key={item.id}
            testID={`mobile-ext-card-${item.id}`}
            style={{
              borderRadius: 12,
              borderWidth: 1,
              borderColor: p.divider,
              backgroundColor: p.surface,
              overflow: "hidden",
            }}
          >
            {item.isActionChain || item.isAiBrowser ? (
              <Pressable
                testID={item.isAiBrowser ? "mobile-sdk-card-browser" : undefined}
                accessibilityRole="button"
                accessibilityLabel={`${item.nameZh} ${metaLine}`}
                onPress={() => item.isAiBrowser ? setActiveSdkPluginId("browser") : setActionChainSheetOpen(true)}
                style={({ pressed }) => ({ opacity: pressed ? 0.92 : 1 })}
              >
                {coverAndMeta}
              </Pressable>
            ) : (
              coverAndMeta
            )}

            <View style={{ paddingHorizontal: 14, paddingBottom: 12, gap: 8 }}>
              {item.isComputerUse ? (
                <MobileOpenCuRuntimePanel palette={p} fallbackVersion={item.upstream?.version ?? OPENCU_UPSTREAM_ATTRIBUTION.version} onToast={setToast} />
              ) : null}
              {item.upstream ? (
                <Pressable
                  accessibilityRole="link"
                  accessibilityLabel={`Powered by ${item.upstream.name} · ${item.upstream.license}`}
                  onPress={() => {
                    const repoUrl = item.upstream?.repoUrl;
                    if (repoUrl && /^https:\/\//.test(repoUrl)) void Linking.openURL(repoUrl).catch(() => setToast("无法打开外部链接"));
                  }}
                  hitSlop={6}
                  style={{ flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start" }}
                >
                  <MaterialCommunityIcons name="open-in-new" size={11} color={p.accentText} />
                  <Text numberOfLines={1} style={{ fontSize: 11, color: p.accentText }}>
                    {`Powered by ${item.upstream.name} · ${item.upstream.license}`}
                  </Text>
                </Pressable>
              ) : null}

              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: queryWords.length > 0 ? "space-between" : "flex-end", gap: 8, paddingTop: 2 }}>
                {item.isAiBrowser ? (
                  <PocketButton size="sm" variant="soft" onPress={() => setActiveSdkPluginId("browser")}>
                    <Text style={{ color: p.accentText, fontSize: 12 }}>操作权限</Text>
                  </PocketButton>
                ) : null}
                {queryWords.length > 0 ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4, height: 22, paddingHorizontal: 7, borderRadius: 4, borderWidth: 1, borderColor: p.divider, backgroundColor: p.surface2 }}>
                    <MaterialCommunityIcons name={catChip.icon as never} size={11} color={p.muted} />
                    <Text numberOfLines={1} style={{ fontSize: 10.5, color: p.muted }}>{catChip.label}</Text>
                  </View>
                ) : null}

                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                  {item.installed ? (
                    <>
                      {item.isActionChain ? (
                        <Pressable
                          testID="mobile-action-chain-settings-btn"
                          accessibilityRole="button"
                          onPress={() => setActionChainSheetOpen(true)}
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 3,
                            height: 28,
                            paddingHorizontal: 9,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: p.divider,
                            backgroundColor: p.surface,
                          }}
                        >
                          <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.ink }}>模型参数与自检</Text>
                        </Pressable>
                      ) : null}
                      {item.updateVersion && item.store ? (
                        <Pressable
                          accessibilityRole="button"
                          disabled={busyId === item.id}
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
                          style={{
                            height: 28,
                            paddingHorizontal: 9,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: p.divider,
                            backgroundColor: p.surface2,
                            justifyContent: "center",
                          }}
                        >
                          <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.accentText }}>
                            {`更新 v${item.updateVersion}`}
                          </Text>
                        </Pressable>
                      ) : null}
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
                    </>
                  ) : (
                    <Pressable
                      testID={`mobile-ext-install-btn-${item.id}`}
                      accessibilityRole="button"
                      disabled={busyId === item.id}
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
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 3,
                        height: 28,
                        paddingHorizontal: 11,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: p.divider,
                        backgroundColor: p.surface,
                        opacity: busyId === item.id ? 0.6 : 1,
                      }}
                    >
                      <Text style={{ fontSize: 12, fontWeight: "600", color: p.ink }}>
                        {busyId === item.id ? "安装中…" : "安装"}
                      </Text>
                      <MaterialCommunityIcons name="chevron-right" size={14} color={p.faint ?? p.muted} />
                    </Pressable>
                  )}
                </View>
              </View>
            </View>
          </View>
        );
      })}
    </View>
  );

  const activeSdkPlugin = useMemo(
    () => (activeSdkPluginId ? getOfficialAssistantPluginMeta(activeSdkPluginId) ?? null : null),
    [activeSdkPluginId],
  );

  if (activeSdkPlugin) {
    return (
      <PageBackground>
        <Stack.Screen options={{ title: activeSdkPlugin.nameZh }} />
        <ScrollView contentContainerStyle={{ padding: space.lg, paddingBottom: 48, gap: space.md }}>
          <MobileSdkPluginDetailPage
            key={activeSdkPlugin.id}
            palette={p}
            entry={activeSdkPlugin}
            plugins={plugins}
            pluginConfigs={pluginConfigs}
            savingId={saving}
            onBack={() => setActiveSdkPluginId(null)}
            onNavigatePlugin={(depId) => setActiveSdkPluginId(depId)}
            onTogglePlugin={toggle}
            onSavePluginConfig={saveMobilePluginConfig}
            onTestPluginConfig={testMobilePluginConfig}
            onToast={setToast}
            ui={{
              renderInput: ({ value, onChangeText, placeholder, secureTextEntry }) => (
                <Input
                  value={value}
                  onChangeText={onChangeText}
                  placeholder={placeholder}
                  secureTextEntry={secureTextEntry}
                  autoCapitalize="none"
                />
              ),
              renderToggle: ({ value, disabled, label, onChange }) => (
                <Toggle value={value} disabled={disabled} label={label} onChange={onChange} />
              ),
            }}
          />
        </ScrollView>
        <ConfigSnackbar message={toast} onDismiss={() => setToast(null)} />
      </PageBackground>
    );
  }

  return (
    <PageBackground>
      <Stack.Screen options={{ title: "扩展市场" }} />
      <ScrollView contentContainerStyle={{ padding: space.lg, paddingBottom: 48, gap: space.md }}>
        {!showSources ? (
          <View
            testID="mobile-marketplace-search"
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              minHeight: 40,
              borderRadius: 10,
              backgroundColor: p.surface2,
              borderWidth: 1,
              borderColor: searchFocused ? p.primary : "transparent",
              paddingHorizontal: 11,
            }}
          >
            <MaterialCommunityIcons name="magnify" size={18} color={p.faint ?? p.muted} />
            <Input
              value={query}
              onChangeText={setQuery}
              onFocus={() => setSearchFocused(true)}
              onBlur={() => setSearchFocused(false)}
              placeholder="搜索扩展"
              autoCapitalize="none"
              style={{
                flex: 1,
                minHeight: 38,
                backgroundColor: "transparent",
                borderWidth: 0,
                paddingHorizontal: 0,
                fontSize: 14.5,
              }}
            />
            {query.length > 0 ? (
              <Pressable
                testID="mobile-marketplace-search-clear"
                accessibilityRole="button"
                accessibilityLabel="清空搜索"
                onPress={() => setQuery("")}
                hitSlop={6}
              >
                <MaterialCommunityIcons name="close-circle" size={16} color={p.muted} />
              </Pressable>
            ) : null}
          </View>
        ) : null}

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ flexGrow: 1 }}
        >
          <PocketSegmented
            compact
            style={{ minWidth: MARKET_TABS.length * MARKET_TAB_MIN_ITEM_WIDTH_PX, flexGrow: 1 }}
            segments={MARKET_TABS}
            value={tab}
            onChange={(v) => setTab(v as MarketTab)}
          />
        </ScrollView>

        {showPlugins ? (
          <View
            testID="mobile-marketplace-audience-filter"
            accessibilityRole="tablist"
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 18,
              borderBottomWidth: 1,
              borderBottomColor: p.divider,
            }}
          >
            {(
              [
                ["all", "全部插件", mobileAudienceCounts.all, "view-grid-outline"],
                ["assistant", "小羊专属", mobileAudienceCounts.assistant, "auto-fix"],
                ["shared", "智能体与小羊通用", mobileAudienceCounts.shared, "layers-outline"],
              ] as const
            ).map(([id, label, count, iconName]) => {
              const active = audienceFilter === id;
              return (
                <Pressable
                  key={id}
                  testID={`mobile-audience-${id}`}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: active }}
                  onPress={() => setAudienceFilter(id)}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    paddingHorizontal: 2,
                    paddingTop: 6,
                    paddingBottom: 9,
                    marginBottom: -1,
                    borderRadius: 0,
                    borderWidth: 0,
                    borderBottomWidth: 2,
                    borderBottomColor: active ? p.ink : "transparent",
                    backgroundColor: "transparent",
                  }}
                >
                  <MaterialCommunityIcons
                    name={iconName as never}
                    size={14}
                    color={active ? p.ink : p.muted}
                  />
                  <Text
                    style={{
                      fontSize: 13.5,
                      fontFamily: active ? fonts.bodyBold : fonts.bodySemi,
                      color: active ? p.ink : p.muted,
                    }}
                  >
                    {label}
                  </Text>
                  <Text
                    style={{
                      fontSize: 11.5,
                      fontFamily: fonts.mono,
                      color: active ? p.muted : p.faint ?? p.muted,
                    }}
                  >
                    {String(count)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {showAssistantSlice &&
        (mobileAudienceCounts.assistantSdk > 0 ||
          otherMobilePlugins.length > 0 ||
          (audienceFilter === "assistant" && notificationMobilePlugins.length === 0)) ? (
          <View testID="mobile-mkt-section-assistant-sdk" style={{ gap: space.sm }}>
            <SectionHeader title="小羊专属" />
            {mobileAudienceCounts.assistantSdk === 0 && otherMobilePlugins.length === 0 ? (
              <Card>
                <Text style={{ fontSize: 12.5, color: p.muted }}>
                  {tab === "installed" ? "暂无已启用的小羊专属插件" : "无匹配的小羊专属插件"}
                </Text>
              </Card>
            ) : (
              <>
                <MobileSdkPluginCenter
                  palette={p}
                  plugins={plugins}
                  pluginConfigs={pluginConfigs}
                  savingId={saving}
                  queryWords={queryWords}
                  audienceFilter="assistant"
                  enabledOnly={tab === "installed"}
                  layout="gallery"
                  testID="mobile-sdk-plugin-center"
                  onOpenPlugin={(id) => setActiveSdkPluginId(id)}
                  onTogglePlugin={toggle}
                  onSavePluginConfig={saveMobilePluginConfig}
                  onTestPluginConfig={testMobilePluginConfig}
                  onToast={setToast}
                  ui={{
                    renderInput: ({ value, onChangeText, placeholder, secureTextEntry }) => (
                      <Input
                        value={value}
                        onChangeText={onChangeText}
                        placeholder={placeholder}
                        secureTextEntry={secureTextEntry}
                        autoCapitalize="none"
                      />
                    ),
                    renderToggle: ({ value, disabled, label, onChange }) => (
                      <Toggle value={value} disabled={disabled} label={label} onChange={onChange} />
                    ),
                  }}
                />
                {otherMobilePlugins.length > 0 ? renderMobilePluginCardList(otherMobilePlugins) : null}
              </>
            )}
          </View>
        ) : null}

        {showSharedSlice &&
        (sharedMobilePlugins.length > 0 ||
          mobileAudienceCounts.sharedSdk > 0 ||
          audienceFilter === "shared") ? (
          <View testID="mobile-mkt-section-shared" style={{ gap: space.sm }}>
            <SectionHeader title="通用能力" />
            {sharedMobilePlugins.length === 0 && mobileAudienceCounts.sharedSdk === 0 ? (
              <Card>
                <Text style={{ fontSize: 12.5, color: p.muted }}>
                  {tab === "installed" ? "暂无已启用的通用能力插件" : "无匹配的通用能力插件"}
                </Text>
              </Card>
            ) : (
              <>
                {sharedMobilePlugins.length > 0 ? renderMobilePluginCardList(sharedMobilePlugins) : null}
                <MobileSdkPluginCenter
                  palette={p}
                  plugins={plugins}
                  pluginConfigs={pluginConfigs}
                  savingId={saving}
                  queryWords={queryWords}
                  audienceFilter="shared" hasBrowserPack={hasBrowserPack}
                  enabledOnly={tab === "installed"}
                  layout="gallery"
                  testID={audienceFilter === "shared" ? "mobile-sdk-plugin-center" : "mobile-sdk-plugin-center-shared"}
                  onOpenPlugin={(id) => setActiveSdkPluginId(id)}
                  onTogglePlugin={toggle}
                  onSavePluginConfig={saveMobilePluginConfig}
                  onTestPluginConfig={testMobilePluginConfig}
                  onToast={setToast}
                  ui={{
                    renderInput: ({ value, onChangeText, placeholder, secureTextEntry }) => (
                      <Input
                        value={value}
                        onChangeText={onChangeText}
                        placeholder={placeholder}
                        secureTextEntry={secureTextEntry}
                        autoCapitalize="none"
                      />
                    ),
                    renderToggle: ({ value, disabled, label, onChange }) => (
                      <Toggle value={value} disabled={disabled} label={label} onChange={onChange} />
                    ),
                  }}
                />
              </>
            )}
          </View>
        ) : null}

        {showAssistantSlice && notificationMobilePlugins.length > 0 ? (
          <View testID="mobile-mkt-section-notifications" style={{ gap: space.sm }}>
            <SectionHeader title="消息通知" />
            {renderMobilePluginCardList(notificationMobilePlugins)}
          </View>
        ) : null}

        {showPlugins && audienceFilter === "all" && mobileAudienceCounts.all === 0 && tab !== "all" ? (
          <Card>
            <Text style={{ fontSize: 12.5, color: p.muted }}>
              {tab === "installed" ? "暂无已启用的插件" : "无匹配的插件"}
            </Text>
          </Card>
        ) : null}

        {showSocialSection && (tab === "social" || audienceFilter === "all") ? (
          <>
            {showSectionTitles || tab === "social" ? <SectionHeader title="连接" /> : null}
            {filteredSocialPlatforms.length === 0 ? (
              <Card style={{ padding: space.lg }}>
                <Text style={{ color: p.muted, textAlign: "center" }}>无匹配连接</Text>
              </Card>
            ) : (
              <Card style={{ paddingVertical: space.xs }}>
                {filteredSocialPlatforms.map((spec, idx) => {
                  const linked = allConnectors.find((c) => c.enabled && brandForMobileConnector(c) === spec.id);
                  const live = linked ? formatMobileSocialLiveState(linked) : null;
                  return (
                    <View key={spec.id}>
                      {idx > 0 ? <RowDivider /> : null}
                      <Row
                        icon={spec.icon as RowIcon}
                        title={spec.name}
                        sub={linked?.liveError || spec.tagline}
                        right={
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            <Pill text={live ? live.label : "扫码接入"} tone={live ? live.tone : "soft"} />
                            <MaterialCommunityIcons name="chevron-right" size={18} color={p.muted} />
                          </View>
                        }
                        onPress={() => openSocialSheet(spec)}
                      />
                    </View>
                  );
                })}
              </Card>
            )}
            <MobileSettingsQuickConnectSection
              palette={p}
              connectors={allConnectors}
              query={query}
              onOpenExternalUrl={(u) => Linking.openURL(u)}
              onCopyText={(t) => Clipboard.setStringAsync(t).then(() => setToast("已复制"))}
              onConnected={(_k, label) => { setToast(`已接入「${label}」`); void loadConfig(); }}
            />
          </>
        ) : null}

        {showThemes && (tab === "themes" || audienceFilter === "all") ? (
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
                  const removable = card.local && card.source !== "builtin" && card.id !== DEFAULT_MOBILE_THEME_ID;
                  const themeMeta = `${card.source === "builtin" ? "官方内置" : "社区扩展"} · v${card.version}`;
                  const handleActivateTheme = () => {
                    if (!card.local || active) return;
                    ext.setActiveTheme(card.id);
                    setToast(`已切换为「${card.nameZh}」`);
                  };
                  return (
                    <View
                      key={card.id}
                      testID={`mobile-theme-card-${card.id}`}
                      style={{
                        borderRadius: 12,
                        borderWidth: active ? 1.5 : 1,
                        borderColor: active ? p.primary : p.divider,
                        backgroundColor: p.surface,
                        overflow: "hidden",
                      }}
                    >
                      <Pressable
                        testID={`mobile-theme-cover-press-${card.id}`}
                        accessibilityRole="button"
                        accessibilityLabel={card.local && !active ? `切换主题 ${card.nameZh}` : card.nameZh}
                        onPress={handleActivateTheme}
                        style={({ pressed }) => ({ opacity: card.local && !active && pressed ? 0.92 : 1 })}
                      >
                        <MobilePluginCoverArt
                          pluginId={card.id}
                          kind="theme"
                          palette={p}
                          height={MOBILE_COVER_DEFAULT_HEIGHT}
                          themePreview={card.preview}
                          badgeLabel={active ? "使用中" : card.local ? (card.source === "builtin" ? "内置" : "已安装") : undefined}
                          badgeActive={active}
                        />
                        <View style={{ paddingHorizontal: 14, paddingTop: 12, paddingBottom: 4, gap: 4 }}>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                            <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink, flexShrink: 1 }}>
                              {card.nameZh}
                            </Text>
                            {card.source === "builtin" ? (
                              <MaterialCommunityIcons name="check-decagram-outline" size={14} color={p.faint ?? p.muted} />
                            ) : null}
                          </View>
                          <Text numberOfLines={1} style={{ fontSize: 11.5, lineHeight: 16, color: p.faint ?? p.muted }}>
                            {themeMeta}
                          </Text>
                          <Text numberOfLines={2} style={{ fontSize: 12.5, color: p.muted, lineHeight: 18, minHeight: 36, marginTop: 2 }}>
                            {card.descriptionZh}
                          </Text>
                        </View>
                      </Pressable>
                      <View style={{ paddingHorizontal: 14, paddingBottom: 12 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: queryWords.length > 0 ? "space-between" : "flex-end", gap: space.sm, marginTop: 6 }}>
                          {queryWords.length > 0 ? (
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 4, height: 22, paddingHorizontal: 7, borderRadius: 4, borderWidth: 1, borderColor: p.divider, backgroundColor: p.surface2 }}>
                              <MaterialCommunityIcons name="palette-outline" size={11} color={p.muted} />
                              <Text numberOfLines={1} style={{ fontSize: 10.5, color: p.muted }}>外观主题</Text>
                            </View>
                          ) : null}
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            {card.local ? (
                              !active ? (
                                <Pressable accessibilityRole="button" onPress={handleActivateTheme} style={{ height: 28, paddingHorizontal: 11, borderRadius: 6, borderWidth: 1, borderColor: p.divider, backgroundColor: p.surface, justifyContent: "center" }}>
                                  <Text style={{ color: p.ink, fontFamily: fonts.bodyBold, fontSize: 12 }}>启用</Text>
                                </Pressable>
                              ) : null
                            ) : (
                              <Pressable
                                accessibilityRole="button"
                                disabled={busyId === card.id}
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
                                style={{
                                  height: 28,
                                  paddingHorizontal: 11,
                                  borderRadius: 6,
                                  borderWidth: 1,
                                  borderColor: p.divider,
                                  backgroundColor: p.surface,
                                  justifyContent: "center",
                                  opacity: busyId === card.id ? 0.6 : 1,
                                }}
                              >
                                <Text style={{ color: p.ink, fontFamily: fonts.bodyBold, fontSize: 12 }}>
                                  {busyId === card.id ? "安装中…" : "安装"}
                                </Text>
                              </Pressable>
                            )}
                            {card.local && card.updateVersion && card.store ? (
                              <Pressable
                                accessibilityRole="button"
                                disabled={busyId === card.id}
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
                                style={{
                                  height: 28,
                                  paddingHorizontal: 9,
                                  borderRadius: 6,
                                  borderWidth: 1,
                                  borderColor: p.divider,
                                  backgroundColor: p.surface2,
                                  justifyContent: "center",
                                }}
                              >
                                <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>
                                  {`更新 v${card.updateVersion}`}
                                </Text>
                              </Pressable>
                            ) : null}
                            {removable ? (
                              <RowAction
                                icon="trash-can-outline"
                                danger
                                a11y={`卸载 ${card.nameZh}`}
                                onPress={() => {
                                  ext.uninstallTheme(card.id);
                                  setToast(`已卸载「${card.nameZh}」`);
                                }}
                              />
                            ) : null}
                          </View>
                        </View>
                      </View>
                    </View>
                  );
                })}
              </View>
            )}
          </>
        ) : null}

        {showPlugins && showAssistantSlice ? (
          <>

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
                  状态：{actionChainState.label} {actionChainState.installed ? chainModelLabel : ""}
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
            <Field title="决策模型名称" hint="留空用默认模型">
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
            <Field title="决策服务地址 URL" hint="仅限 http/https">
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
              hint="加密同步，留空不变"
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
            <Field title="宿主机环境变量名（可选）" hint="填大写变量名，勿填明文">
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
                <Text style={{ fontSize: 11.5, color: p.muted }}>直连不走代理</Text>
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
                <Text style={{ fontSize: 11.5, color: p.muted }}>附带截图辅助决策</Text>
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
                <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 12.5 }}>{acProbeNote?.quickTimeout ? "完整测试" : "测试连通"}</Text>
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

      <PocketSheet
        visible={Boolean(activeSocial)}
        onDismiss={closeSocialSheet}
        title={activeSocial ? `${activeSocial.name} · 扫码接入` : "连接"}
        sub={activeSocial?.tagline}
      >
        {activeSocial ? (
          <View style={{ gap: space.md, paddingBottom: space.lg }}>
            {activeSocialConns.length > 0 ? (
              <Card style={{ padding: space.md, gap: space.sm }}>
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>已接入账号</Text>
                {activeSocialConns.map((c) => {
                  const status = formatMobileSocialLiveState(c);
                  return (
                    <View key={c.id} style={{ gap: space.xs }}>
                      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
                        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>{c.label}</Text>
                            <Pill text={status.label} tone={status.tone} />
                          </View>
                          <Text style={{ fontSize: 12, color: p.muted }} numberOfLines={2}>
                            {c.liveError || c.note || c.accountHint || activeSocial.name}
                          </Text>
                        </View>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <Toggle
                            label={c.label}
                            value={c.enabled}
                            disabled={socialSaving}
                            onChange={(v) => void handleToggleMobileConnector(c, v)}
                          />
                          <RowAction
                            icon="trash-can-outline"
                            danger
                            a11y={`移除 ${c.label}`}
                            onPress={() => void handleRemoveMobileConnector(c)}
                          />
                        </View>
                      </View>
                      <View style={{ flexDirection: "row", gap: space.xs, flexWrap: "wrap" }}>
                        <PocketButton
                          size="sm"
                          variant="soft"
                          loading={socialTestingId === c.id}
                          onPress={() => void handleTestMobileConnector(c)}
                        >
                          <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 12 }}>测试连通</Text>
                        </PocketButton>
                        {c.liveState === "expired" ||
                        c.liveState === "needs_credentials" ||
                        c.liveState === "failed" ||
                        !c.liveState ? (
                          <PocketButton
                            size="sm"
                            variant="primary"
                            onPress={() => {
                              setSocialMode("qr");
                              void beginSocialQr(activeSocial.id);
                            }}
                          >
                            <Text style={{ color: p.onPrimary, fontFamily: fonts.bodyBold, fontSize: 12 }}>
                              重新扫码接入
                            </Text>
                          </PocketButton>
                        ) : null}
                      </View>
                      {c.pairingCode && !c.ownerPaired ? (
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: space.sm,
                            padding: space.sm,
                            borderRadius: radius.sm,
                            backgroundColor: p.surface2,
                          }}
                        >
                          <View style={{ flex: 1, gap: 2 }}>
                            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.ink }}>
                              {`认主配对码：${c.pairingCode}`}
                            </Text>
                            <Text style={{ fontSize: 11.5, color: p.muted }}>
                              {`打开${activeSocial.name}私聊机器人发送该口令即可完成绑定`}
                            </Text>
                          </View>
                          <PocketButton
                            size="sm"
                            variant="soft"
                            onPress={() => {
                              void Clipboard.setStringAsync(c.pairingCode!).then(() => setToast("已复制配对码"));
                            }}
                          >
                            <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 12 }}>复制</Text>
                          </PocketButton>
                        </View>
                      ) : null}
                    </View>
                  );
                })}
              </Card>
            ) : null}

            {activeSocial.id === "feishu" && FeishuCardComp ? <FeishuCardComp targetKind="main" assistantName={assistantCfg?.name || "小羊"} palette={p} onBindingChange={() => { void loadConfig(); }} /> : null}

            <PocketSegmented compact segments={[{ value: "qr", label: "扫码接入" }, { value: "manual", label: "手动填凭证" }]} value={socialMode} onChange={(v) => {
                const next = v as "qr" | "manual";
                setSocialMode(next);
                if (next === "qr") {
                  if (!socialQr || socialQr.platform !== activeSocial.id || socialQr.status === "failed" || socialQr.status === "expired") {
                    void beginSocialQr(activeSocial.id);
                  }
                } else {
                  stopSocialQr();
                }
              }}
            />

            {socialMode === "qr" ? (
              <Card style={{ padding: space.lg, alignItems: "center", gap: space.md }}>
                <View
                  style={{
                    width: 216,
                    height: 216,
                    borderRadius: radius.md,
                    backgroundColor: socialQrComplete ? p.surface2 : "#FFFFFF",
                    alignItems: "center",
                    justifyContent: "center",
                    padding: 12,
                    borderWidth: 1,
                    borderColor: p.divider,
                    gap: 8,
                  }}
                >
                  {socialQrComplete ? (
                    <View testID="mobile-social-qr-completed" style={{ alignItems: "center", gap: 6 }}>
                      <MaterialCommunityIcons name="check-circle-outline" size={34} color={p.accentText} />
                      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.accentText }}>已接入</Text>
                    </View>
                  ) : socialQr?.qrUrl ? (
                    <QRCode value={socialQr.qrUrl} size={188} color="#111827" backgroundColor="#FFFFFF" />
                  ) : (
                    <Text style={{ fontSize: 12.5, color: p.muted, textAlign: "center" }}>
                      {socialQrError || socialQr?.error || (socialQrStarting ? "正在申请二维码…" : "等待生成二维码")}
                    </Text>
                  )}
                </View>
                <Text style={{ fontSize: 13, color: p.ink, textAlign: "center", lineHeight: 19 }}>
                  {socialQrComplete
                    ? `已接入 ${activeSocial.name}，正在返回连接列表…`
                    : activeSocial.instruction}
                </Text>
                <Text style={{ fontSize: 12, color: p.muted, textAlign: "center" }}>
                  {socialQrComplete
                    ? "返回后可随时点选该平台管理状态或测试连接"
                    : (socialQrError || socialQr?.statusText || (socialQrStarting ? "正在连接平台…" : "等待扫码"))}
                </Text>
                <View style={{ flexDirection: "row", gap: space.sm, flexWrap: "wrap", justifyContent: "center" }}>
                  {socialQrComplete ? (
                    <PocketButton
                      size="sm"
                      variant="primary"
                      onPress={() => {
                        clearSocialReturnTimer();
                        void loadConfig();
                        closeSocialSheet();
                      }}
                    >
                      <Text testID="mobile-social-qr-return-now" style={{ color: p.onPrimary, fontFamily: fonts.bodyBold, fontSize: 12.5 }}>
                        立即返回
                      </Text>
                    </PocketButton>
                  ) : (
                    <>
                      {socialQr?.demoMode ? (
                        <PocketButton
                          size="sm"
                          variant="primary"
                          onPress={() => {
                            const attemptId = socialQr.id;
                            const seq = socialStartSeqRef.current;
                            void completeDemoSocialProvision(attemptId).then((done) => {
                              if (socialStartSeqRef.current !== seq || socialAttemptIdRef.current !== attemptId) return;
                              if (done) {
                                if (isSocialProvisionCompleteStatus(done.status)) {
                                  socialAttemptIdRef.current = null;
                                  void loadConfig();
                                }
                                setSocialQr(done);
                                setToast(`已接入「${done.connectorLabel || activeSocial.name}」（演示模式）`);
                              }
                            });
                          }}
                        >
                          <Text style={{ color: p.onPrimary, fontFamily: fonts.bodyBold, fontSize: 12.5 }}>模拟扫码确认</Text>
                        </PocketButton>
                      ) : null}
                      <PocketButton
                        size="sm"
                        variant="soft"
                        loading={socialQrStarting}
                        onPress={() => void beginSocialQr(activeSocial.id)}
                      >
                        <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 12.5 }}>刷新二维码</Text>
                      </PocketButton>
                    </>
                  )}
                </View>
              </Card>
            ) : (
              <Card style={{ padding: space.md, gap: space.md }}>
                {activeSocial.id === "feishu" ? (
                  <PocketSegmented
                    compact
                    segments={[
                      { value: "feishu", label: "飞书中国版" },
                      { value: "lark", label: "Lark 国际版" },
                    ]}
                    value={socialManualRegion}
                    onChange={(v) => setSocialManualRegion(v as "feishu" | "lark")}
                  />
                ) : null}
                <Field title="显示名称（可选）">
                  <Input
                    value={socialManualLabel}
                    onChangeText={setSocialManualLabel}
                    placeholder={`例如：${activeSocial.name}私人助理`}
                  />
                </Field>
                <Field title={activeSocial.idLabel}>
                  <Input
                    mono
                    value={socialManualId}
                    onChangeText={setSocialManualId}
                    placeholder={activeSocial.idPlaceholder}
                    autoCapitalize="none"
                  />
                </Field>
                <Field title={activeSocial.secretLabel}>
                  <Input
                    mono
                    value={socialManualSecret}
                    onChangeText={setSocialManualSecret}
                    placeholder={activeSocial.secretPlaceholder}
                    autoCapitalize="none"
                    secureTextEntry
                  />
                </Field>
                {activeSocial.extraLabel ? (
                  <Field title={activeSocial.extraLabel}>
                    <Input
                      mono
                      value={socialManualExtra}
                      onChangeText={setSocialManualExtra}
                      placeholder={activeSocial.extraPlaceholder}
                      autoCapitalize="none"
                    />
                  </Field>
                ) : null}
                <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
                  <PocketButton
                    size="sm"
                    variant="primary"
                    loading={socialSaving}
                    onPress={() => void handleSaveMobileSocialManual()}
                  >
                    <Text style={{ color: p.onPrimary, fontFamily: fonts.bodyBold, fontSize: 12.5 }}>验证并接入</Text>
                  </PocketButton>
                </View>
              </Card>
            )}
          </View>
        ) : null}
      </PocketSheet>

      <ConfigSnackbar message={toast} onDismiss={() => setToast(null)} />
    </PageBackground>
  );
}
