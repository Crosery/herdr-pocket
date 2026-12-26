import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, BadgeCheck, Blocks, ChevronRight, Link2 } from "lucide-react";
import {
  ASSISTANT_PLUGIN_CATEGORY_GROUPS,
  OFFICIAL_ASSISTANT_PLUGIN_CATALOG,
  PLUGIN_AUDIENCE_META,
  getOfficialAssistantPluginMeta,
  resolveAssistantPluginReadiness,
  type AssistantPluginConfigView,
  type AssistantPluginHealth,
  type AssistantPluginId,
  type OfficialAssistantPluginCatalogEntry,
} from "@herdr-pocket/protocol";
import {
  assistantConfigStore,
  assistantStore,
  loadAssistantPluginConfigs,
  loadAssistantSettings,
  saveAssistantPluginConfig,
  testAssistantPluginConfig,
  type DesktopAssistantPluginMap,
} from "../lib/assistant";
import { localHostIdStore } from "../lib/fonts";
import { liveStore } from "../lib/store";
import {
  PocketBadge,
  PocketSwitch,
  useToast,
} from "./PocketUI";
import { PluginAutoSetupPanel } from "./PluginAutoSetupPanel";
import { PluginCoverArt } from "./PluginCoverArt";
import {
  SDK_ICON_MAP,
  SdkPluginCatalogRow,
  SdkPluginGalleryCard,
  SdkPluginMasterDetailRow,
  readinessToneClass,
} from "./SdkPluginCardView";
import { SdkPluginSettingsForm } from "./SdkPluginSettingsForm";
import {
  buildPluginTestDraftPayload,
  computeAssistantPrimaryModelSignature,
  resolvePluginAutoReuseState,
  type AssistantPluginConfigWithReuse,
  type AssistantPluginHealthWithReuse,
} from "../lib/pluginZeroBurdenHelper";

export interface PluginFormDraft {
  values: Record<string, string | number | boolean>;
  secrets: Record<string, string>;
  clearSecrets: Record<string, true>;
}

function buildInitialDraft(
  entry: OfficialAssistantPluginCatalogEntry,
  saved: AssistantPluginConfigView | undefined,
): PluginFormDraft {
  const values: Record<string, string | number | boolean> = {};
  for (const field of entry.configFields ?? []) {
    if (field.type === "secret") continue;
    const savedVal = saved?.values?.[field.key];
    if (savedVal !== undefined) values[field.key] = savedVal;
    else if (field.defaultValue !== undefined) values[field.key] = field.defaultValue;
    else if (field.type === "boolean") values[field.key] = false;
    else values[field.key] = "";
  }
  return { values, secrets: {}, clearSecrets: {} };
}

function groupLabelFor(groupId: string): string {
  return ASSISTANT_PLUGIN_CATEGORY_GROUPS.find((g) => g.id === groupId)?.labelZh ?? "官方插件";
}

export interface SdkPluginConfigsController {
  effectiveConfigs: Record<string, AssistantPluginConfigView>;
  drafts: Record<string, PluginFormDraft>;
  busyPluginId: string | null;
  testingId: string | null;
  testResults: Record<string, AssistantPluginHealth>;
  resetDraft: (pluginId: string) => void;
  updateFieldValue: (pluginId: string, key: string, value: string | number | boolean) => void;
  updateSecretValue: (pluginId: string, key: string, value: string) => void;
  handleSaveForm: (entry: OfficialAssistantPluginCatalogEntry) => Promise<void>;
  handleClearSecret: (entry: OfficialAssistantPluginCatalogEntry, fieldKey: string) => Promise<void>;
  handleTestConnection: (entry: OfficialAssistantPluginCatalogEntry) => Promise<void>;
  refreshConfigs?: () => Promise<void>;
}

/** Shared state controller so PluginsPane catalog slices and full-pane detail subpage reuse 1 single-flight config fetch. */
export function useSdkPluginConfigsController(
  serverConnected: boolean,
  pluginConfigs?: Record<string, AssistantPluginConfigView>,
): SdkPluginConfigsController {
  const toast = useToast();
  const [drafts, setDrafts] = useState<Record<string, PluginFormDraft>>({});
  const [busyPluginId, setBusyPluginId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, AssistantPluginHealth>>({});
  const [loadedConfigs, setLoadedConfigs] = useState<Record<string, AssistantPluginConfigView>>({});
  const refreshSeqRef = useRef(0);
  const assistantModel = assistantStore.use((s) => s.model);
  const assistantConfig = assistantConfigStore.use((s) => s.config);
  const assistantModelSig = computeAssistantPrimaryModelSignature(assistantModel, assistantConfig);

  const refreshConfigs = useCallback(async () => {
    if (!serverConnected) return;
    const seq = ++refreshSeqRef.current;
    try {
      const res = await loadAssistantPluginConfigs();
      if (refreshSeqRef.current !== seq) return;
      const merged: Record<string, AssistantPluginConfigView> = {};
      const allIds = new Set([...Object.keys(res.configs), ...Object.keys(res.health)]);
      for (const id of allIds) {
        const base = res.configs[id] ?? { values: {}, secrets: {} };
        merged[id] = { ...base, ...(res.health[id] ? { health: res.health[id] } : {}) };
      }
      setLoadedConfigs(merged);
    } catch {
      // ignore transient refresh failures
    }
  }, [serverConnected]);

  useEffect(() => {
    if (!serverConnected) return;
    void refreshConfigs();
  }, [assistantModelSig, refreshConfigs, serverConnected]);

  const effectiveConfigs = useMemo(() => {
    const out: Record<string, AssistantPluginConfigView> = { ...loadedConfigs };
    for (const [id, cfg] of Object.entries(pluginConfigs ?? {})) {
      out[id] = {
        ...(out[id] ?? { values: {}, secrets: {} }),
        ...cfg,
        ...(testResults[id] ? { health: testResults[id] } : {}),
      };
    }
    for (const [id, health] of Object.entries(testResults)) {
      out[id] = { ...(out[id] ?? { values: {}, secrets: {} }), health };
    }
    return out;
  }, [loadedConfigs, pluginConfigs, testResults]);

  const resetDraft = useCallback((pluginId: string) => {
    setDrafts((prev) => {
      if (!(pluginId in prev)) return prev;
      const next = { ...prev };
      delete next[pluginId];
      return next;
    });
  }, []);

  const updateFieldValue = useCallback(
    (pluginId: string, key: string, value: string | number | boolean) => {
      setDrafts((prev) => {
        const entry = getOfficialAssistantPluginMeta(pluginId);
        const cur =
          prev[pluginId] ??
          (entry ? buildInitialDraft(entry, effectiveConfigs[pluginId]) : { values: {}, secrets: {}, clearSecrets: {} });
        return {
          ...prev,
          [pluginId]: {
            ...cur,
            values: { ...cur.values, [key]: value },
          },
        };
      });
    },
    [effectiveConfigs],
  );

  const updateSecretValue = useCallback(
    (pluginId: string, key: string, value: string) => {
      setDrafts((prev) => {
        const entry = getOfficialAssistantPluginMeta(pluginId);
        const cur =
          prev[pluginId] ??
          (entry ? buildInitialDraft(entry, effectiveConfigs[pluginId]) : { values: {}, secrets: {}, clearSecrets: {} });
        const nextClear = { ...cur.clearSecrets };
        delete nextClear[key];
        return {
          ...prev,
          [pluginId]: {
            ...cur,
            secrets: { ...cur.secrets, [key]: value },
            clearSecrets: nextClear,
          },
        };
      });
    },
    [effectiveConfigs],
  );

  const handleSaveForm = useCallback(
    async (entry: OfficialAssistantPluginCatalogEntry) => {
      const draft = drafts[entry.id] ?? buildInitialDraft(entry, effectiveConfigs[entry.id]);
      const valuesPayload: Record<string, string | number | boolean | null> = {};
      const secretsPayload: Record<string, string | null> = {};
      for (const field of entry.configFields ?? []) {
        if (field.type === "secret") {
          if (draft.clearSecrets[field.key]) {
            secretsPayload[field.key] = null;
          } else {
            const raw = (draft.secrets[field.key] ?? "").trim();
            if (raw) secretsPayload[field.key] = raw;
          }
        } else {
          const raw = draft.values[field.key];
          if (field.type === "number") {
            const num = typeof raw === "number" ? raw : Number(raw);
            valuesPayload[field.key] = Number.isFinite(num) ? num : null;
          } else if (field.type === "boolean") {
            valuesPayload[field.key] = raw === true;
          } else {
            const str = String(raw ?? "").trim();
            valuesPayload[field.key] = str || null;
          }
        }
      }

      setBusyPluginId(entry.id);
      try {
        const res = await saveAssistantPluginConfig(entry.id, {
          values: valuesPayload,
          ...(Object.keys(secretsPayload).length > 0 ? { secrets: secretsPayload } : {}),
        });
        setLoadedConfigs((prev) => ({ ...prev, [entry.id]: res.config }));
        setTestResults((prev) => ({ ...prev, [entry.id]: res.health }));
        setDrafts((prev) => ({ ...prev, [entry.id]: buildInitialDraft(entry, res.config) }));
        toast(`已保存「${entry.nameZh}」参数`);
      } catch (err) {
        toast((err as Error).message || "保存参数失败", true);
      } finally {
        setBusyPluginId(null);
      }
    },
    [drafts, effectiveConfigs, toast],
  );

  const handleClearSecret = useCallback(
    async (entry: OfficialAssistantPluginCatalogEntry, fieldKey: string) => {
      setBusyPluginId(entry.id);
      try {
        const res = await saveAssistantPluginConfig(entry.id, {
          secrets: { [fieldKey]: null },
        });
        setLoadedConfigs((prev) => ({ ...prev, [entry.id]: res.config }));
        setTestResults((prev) => ({ ...prev, [entry.id]: res.health }));
        setDrafts((prev) => ({ ...prev, [entry.id]: buildInitialDraft(entry, res.config) }));
        toast(`已清除「${entry.nameZh}」密钥`);
      } catch (err) {
        toast((err as Error).message || "清除密钥失败", true);
      } finally {
        setBusyPluginId(null);
      }
    },
    [toast],
  );

  const handleTestConnection = useCallback(
    async (entry: OfficialAssistantPluginCatalogEntry) => {
      const draftPayload = buildPluginTestDraftPayload(
        entry.configFields,
        effectiveConfigs[entry.id] as AssistantPluginConfigWithReuse | undefined,
        drafts[entry.id],
      );
      setTestingId(entry.id);
      try {
        const res = draftPayload
          ? await testAssistantPluginConfig(entry.id, draftPayload)
          : await testAssistantPluginConfig(entry.id);
        setTestResults((prev) => ({ ...prev, [entry.id]: res }));
        toast(`${entry.nameZh}：${res.message}`, !res.ok);
      } catch (err) {
        const msg = (err as Error).message || "测试连接失败";
        setTestResults((prev) => ({ ...prev, [entry.id]: { ok: false, state: "error", message: msg } }));
        toast(msg, true);
      } finally {
        setTestingId(null);
      }
    },
    [drafts, effectiveConfigs, toast],
  );

  return useMemo(
    () => ({
      effectiveConfigs,
      drafts,
      busyPluginId,
      testingId,
      testResults,
      resetDraft,
      updateFieldValue,
      updateSecretValue,
      handleSaveForm,
      handleClearSecret,
      handleTestConnection,
      refreshConfigs,
    }),
    [
      busyPluginId,
      drafts,
      effectiveConfigs,
      handleClearSecret,
      handleSaveForm,
      handleTestConnection,
      refreshConfigs,
      resetDraft,
      testResults,
      testingId,
      updateFieldValue,
      updateSecretValue,
    ],
  );
}

export interface SdkPluginDetailViewProps {
  entry: OfficialAssistantPluginCatalogEntry;
  plugins: DesktopAssistantPluginMap;
  controller: SdkPluginConfigsController;
  serverConnected: boolean;
  savingKey: string | null;
  onTogglePlugin: (id: AssistantPluginId, next: boolean) => Promise<void> | void;
  onNavigatePlugin?: (id: AssistantPluginId) => void;
  backLabel?: string;
  onBack?: () => void;
  /** Distinguish switch testid when both catalog list and detail pane are mounted simultaneously. */
  switchTestIdPrefix?: "sdk-plugin-switch" | "sdk-plugin-detail-switch";
}

export function SdkPluginDetailView({
  entry,
  plugins,
  controller,
  serverConnected,
  savingKey,
  onTogglePlugin,
  onNavigatePlugin,
  backLabel,
  onBack,
  switchTestIdPrefix = "sdk-plugin-switch",
}: SdkPluginDetailViewProps) {
  const Icon = SDK_ICON_MAP[entry.icon] ?? Blocks;
  const enabled = plugins[entry.id] === true;
  const savedCfg = controller.effectiveConfigs[entry.id] as AssistantPluginConfigWithReuse | undefined;
  const readiness = resolveAssistantPluginReadiness(entry, enabled, savedCfg, plugins);
  const hasFields = Boolean(entry.configFields && entry.configFields.length > 0);
  const draft = controller.drafts[entry.id] ?? buildInitialDraft(entry, savedCfg);
  const testResult = controller.testResults[entry.id] as AssistantPluginHealthWithReuse | undefined;
  const autoReuse = resolvePluginAutoReuseState(
    { ...(savedCfg ?? {}), health: testResult ?? savedCfg?.health },
    entry.configFields,
  );
  const showAutoReuseBadge = autoReuse.autoReusing && (testResult ?? savedCfg?.health)?.state !== "error";
  const audienceShort = entry.audience === "shared" ? "智能体与小羊通用" : "小羊专属";
  const groupName = groupLabelFor(entry.group);
  const depNames = (entry.requires ?? []).map((depId) => getOfficialAssistantPluginMeta(depId)?.nameZh ?? depId);
  const localHostId = localHostIdStore.use((s) => s);
  const devices = liveStore.use((s) => s.devices);
  const preferredDeviceId = useMemo(() => {
    if (localHostId && devices[localHostId]?.online) return localHostId;
    return Object.values(devices).find((d) => d.kind === "host" && d.online)?.id;
  }, [devices, localHostId]);

  useEffect(() => {
    if (serverConnected) void controller.refreshConfigs?.();
  }, [controller.refreshConfigs, entry.id, serverConnected]);

  return (
    <section
      className="sdk-detail-page"
      data-testid="sdk-plugin-detail-page"
      data-plugin-detail={entry.id}
    >
      {onBack ? (
        <div className="sdk-detail-topbar">
          <button
            type="button"
            className="sdk-detail-back"
            data-testid="sdk-plugin-detail-back"
            onClick={onBack}
          >
            <span className="sdk-detail-back-circle" aria-hidden="true">
              <ArrowLeft size={14} />
            </span>
            <span>{backLabel ?? "返回扩展市场"}</span>
          </button>
          <span className="sdk-detail-crumb">{groupName}</span>
        </div>
      ) : null}

      <header className="sdk-detail-head">
        <div className="sdk-detail-ident">
          <span
            className={`sdk-detail-icon${entry.audience === "shared" ? " is-shared" : " is-assistant"}`}
            aria-hidden="true"
          >
            <Icon size={20} />
          </span>
          <div className="sdk-detail-title-wrap">
            <div className="sdk-detail-title-line">
              <h1 className="sdk-detail-title">{entry.nameZh}</h1>
              <BadgeCheck size={16} className="sdk-detail-verified" aria-hidden="true" />
            </div>
            <div className="sdk-detail-meta">
              <span>{audienceShort}</span>
              <span aria-hidden="true">·</span>
              <span className="mono">v{entry.version}</span>
              <span aria-hidden="true">·</span>
              <span className={`sdk-status-word ${readinessToneClass(readiness.tone)}`}>{readiness.label}</span>
              {showAutoReuseBadge ? (
                <span data-testid={`sdk-plugin-detail-auto-reuse-${entry.id}`}>
                  <PocketBadge tone="mint">{autoReuse.badgeLabel}</PocketBadge>
                </span>
              ) : null}
            </div>
          </div>
        </div>
        <div className="sdk-detail-head-actions">
          <PocketSwitch
            checked={enabled}
            disabled={!serverConnected || savingKey === entry.id}
            label={entry.nameZh}
            data-testid={`${switchTestIdPrefix}-${entry.id}`}
            onCheckedChange={(v) => void onTogglePlugin(entry.id, v)}
          />
        </div>
      </header>

      <div className="sdk-detail-grid">
        <div className="sdk-detail-body" data-testid={`sdk-plugin-form-${entry.id}`}>
          <div className="sdk-detail-cover-banner">
            <PluginCoverArt
              pluginId={entry.id}
              category={entry.category}
              variant="banner"
              badgeLabel={enabled ? (readiness.state === "needs_config" ? "待设置" : "已启用") : null}
              badgeTone={readiness.state === "needs_config" ? "warn" : "active"}
            />
          </div>

          <p className="sdk-detail-desc">{entry.summaryZh}</p>

          {(entry.requires ?? []).length > 0 ? (
            <div className="sdk-detail-deps">
              {(entry.requires ?? []).map((depId) => {
                const depMeta = getOfficialAssistantPluginMeta(depId);
                const depEnabled = plugins[depId as AssistantPluginId] === true;
                return (
                  <div key={depId} className="sdk-detail-callout">
                    <div className="sdk-detail-callout-main">
                      <Link2 size={14} className="sdk-detail-callout-icon" aria-hidden="true" />
                      <div className="sdk-detail-callout-copy">
                        <span className="sdk-detail-callout-title">
                          联动「{depMeta?.nameZh ?? depId}」
                        </span>
                        <span className="sdk-detail-callout-sub">
                          {depEnabled
                            ? "已开启联动"
                            : "未开启，当前使用本地兜底"}
                        </span>
                      </div>
                    </div>
                    {onNavigatePlugin && depMeta ? (
                      <button
                        type="button"
                        className="sdk-detail-dep-link"
                        data-testid={`sdk-plugin-dep-jump-${depMeta.id}`}
                        onClick={() => onNavigatePlugin(depMeta.id)}
                      >
                        <span>前往设置 {depMeta.nameZh}</span>
                        <ArrowRight size={13} aria-hidden="true" />
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}

          <PluginAutoSetupPanel
            entry={entry}
            enabled={enabled}
            savedCfg={savedCfg}
            activeHealth={testResult ?? savedCfg?.health}
            serverConnected={serverConnected}
            deviceId={preferredDeviceId}
            onSaveSecret={async (fieldKey, secretValue) => {
              await saveAssistantPluginConfig(entry.id, { secrets: { [fieldKey]: secretValue } });
              await controller.refreshConfigs?.();
            }}
            onApplied={async (res) => {
              await controller.refreshConfigs?.();
              if (res.changed && res.enabled !== enabled) {
                await loadAssistantSettings().catch(() => {});
              }
            }}
          />

          {hasFields ? (
            <SdkPluginSettingsForm
              entry={entry}
              savedCfg={savedCfg}
              draft={draft}
              testResult={testResult}
              busy={controller.busyPluginId === entry.id}
              testing={controller.testingId === entry.id}
              serverConnected={serverConnected}
              onUpdateField={(key, val) => controller.updateFieldValue(entry.id, key, val)}
              onUpdateSecret={(key, val) => controller.updateSecretValue(entry.id, key, val)}
              onClearSecret={(key) => void controller.handleClearSecret(entry, key)}
              onSave={() => void controller.handleSaveForm(entry)}
              onTest={() => void controller.handleTestConnection(entry)}
              onTogglePlugin={onTogglePlugin}
              onNavigatePlugin={onNavigatePlugin}
            />
          ) : null}

          <details
            className="sdk-detail-cap-fold"
            data-testid={`sdk-plugin-tools-meta-${entry.id}`}
          >
            <summary className="sdk-detail-cap-summary">
              <ChevronRight size={14} className="sdk-detail-cap-chev" aria-hidden="true" />
              <span className="sdk-detail-sec-title">包含能力（{entry.tools.length} 项）</span>
            </summary>
            <div className="sdk-detail-cap-list" aria-label="能力接口清单">
              {entry.tools.map((tool) => (
                <div key={tool} className="sdk-detail-cap-row">
                  <code className="sdk-detail-cap-name">{tool}</code>
                  <span className="sdk-detail-cap-kind">{entry.isSdkPlugin ? "标准接口" : "内置能力"}</span>
                </div>
              ))}
            </div>
          </details>
        </div>

        <aside className="sdk-detail-aside" data-testid="sdk-plugin-detail-aside" aria-label="插件元信息">
          <div className="sdk-detail-aside-title">插件信息</div>
          <dl className="sdk-detail-info-list">
            <div className="sdk-detail-info-row">
              <dt>版本</dt>
              <dd className="mono">v{entry.version}</dd>
            </div>
            <div className="sdk-detail-info-row">
              <dt>使用对象</dt>
              <dd>{audienceShort}</dd>
            </div>
            <div className="sdk-detail-info-row">
              <dt>所属分类</dt>
              <dd>{groupName}</dd>
            </div>
            <div className="sdk-detail-info-row">
              <dt>联动依赖</dt>
              <dd>{depNames.length > 0 ? depNames.join("、") : "无"}</dd>
            </div>
            <div className="sdk-detail-info-row">
              <dt>来源</dt>
              <dd>官方内置</dd>
            </div>
            <div className="sdk-detail-info-row">
              <dt>当前状态</dt>
              <dd>
                <span className={`sdk-status-word ${readinessToneClass(readiness.tone)}`}>{readiness.label}</span>
              </dd>
            </div>
          </dl>
        </aside>
      </div>
    </section>
  );
}

export interface SdkPluginCenterSectionProps {
  plugins: DesktopAssistantPluginMap;
  pluginConfigs?: Record<string, AssistantPluginConfigView>;
  serverConnected: boolean;
  savingKey: string | null;
  queryWords: readonly string[];
  onTogglePlugin: (id: AssistantPluginId, next: boolean) => Promise<void> | void;
  /** Optional shared controller (used by PluginsPane to keep single-flight across slices + detail page). */
  controller?: SdkPluginConfigsController;
  /** `"catalog"` = 4-group standalone rows; `"master-detail"` = 2-pane split; `"gallery"` = flat 4-col visual cover cards. */
  layout?: "catalog" | "master-detail" | "gallery";
  /** Optional external detail-page navigation callback (used by PluginsPane to open full-pane subpage). */
  onOpenPlugin?: (id: AssistantPluginId) => void;
  /** Optional cards prepended into the same gallery grid (used to unify shared extension packs + shared SDK plugins). */
  leadingCards?: ReactNode;
  /** Optional cards appended into the same gallery grid. */
  trailingCards?: ReactNode;
  /** Optional audience filter (`"all"` by default shows all 15 official plugins). */
  audienceFilter?: "all" | "assistant" | "shared";
  /** When true, only renders currently enabled official plugins (for the Installed tab). */
  enabledOnly?: boolean;
  /** Legacy prop preserved for compatibility; compact containers automatically adapt via container queries. */
  compact?: boolean;
  /** Optional plugin ID to auto-select/focus when jumped to from a quick chip. */
  initialExpandedId?: string | null;
  /** Optional root testid override when mounting multiple non-overlapping audience slices. */
  testId?: string;
  /** Optional empty-state label when no plugins match the active filter/query. */
  emptyText?: string;
}

export function SdkPluginCenterSection({
  plugins,
  pluginConfigs,
  serverConnected,
  savingKey,
  queryWords,
  onTogglePlugin,
  controller: externalController,
  layout = "catalog",
  onOpenPlugin,
  leadingCards,
  trailingCards,
  audienceFilter = "all",
  enabledOnly = false,
  compact = false,
  initialExpandedId = null,
  testId = "sdk-plugin-center",
  emptyText,
}: SdkPluginCenterSectionProps) {
  const internalController = useSdkPluginConfigsController(
    externalController ? false : serverConnected,
    pluginConfigs,
  );
  const controller = externalController ?? internalController;

  const rowRefs = useRef<Record<string, HTMLElement | null>>({});
  const [selectedId, setSelectedId] = useState<string | null>(initialExpandedId);
  const [narrowDetailOpen, setNarrowDetailOpen] = useState<boolean>(Boolean(initialExpandedId));

  useEffect(() => {
    if (!initialExpandedId) return;
    const entry = getOfficialAssistantPluginMeta(initialExpandedId);
    if (!entry) return;
    setSelectedId(entry.id);
    setNarrowDetailOpen(true);
    controller.resetDraft(entry.id);
    rowRefs.current[entry.id]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [initialExpandedId]);

  const filteredCatalog = useMemo(() => {
    return OFFICIAL_ASSISTANT_PLUGIN_CATALOG.filter((item) => {
      if (audienceFilter !== "all" && item.audience !== audienceFilter) return false;
      if (enabledOnly && plugins[item.id] !== true) return false;
      if (queryWords.length === 0) return true;
      const audienceLabel = PLUGIN_AUDIENCE_META[item.audience].labelZh;
      const hay = `${item.id} ${item.name} ${item.nameZh} ${item.summary} ${item.summaryZh} ${item.category} ${audienceLabel} ${item.tools.join(" ")}`.toLowerCase();
      return queryWords.every((w) => hay.includes(w));
    });
  }, [audienceFilter, enabledOnly, plugins, queryWords]);

  const displayGroups = useMemo(() => {
    if (audienceFilter === "shared") {
      return filteredCatalog.length > 0
        ? [
            {
              id: "shared-core",
              labelZh: "通用核心能力",
              summaryZh: "网页检索、终端协同、会话记忆、AI 浏览器与代码巡检",
              items: filteredCatalog,
            },
          ]
        : [];
    }
    return ASSISTANT_PLUGIN_CATEGORY_GROUPS.map((group) => ({
      ...group,
      items: filteredCatalog.filter((entry) => entry.group === group.id),
    })).filter((g) => g.items.length > 0);
  }, [audienceFilter, filteredCatalog]);

  const activeEntry = useMemo(() => {
    if (layout === "master-detail") {
      const matched = selectedId ? filteredCatalog.find((item) => item.id === selectedId) : undefined;
      return matched ?? filteredCatalog[0] ?? null;
    }
    if (!selectedId) return null;
    return filteredCatalog.find((item) => item.id === selectedId) ?? getOfficialAssistantPluginMeta(selectedId) ?? null;
  }, [filteredCatalog, layout, selectedId]);

  const selectPlugin = (entry: OfficialAssistantPluginCatalogEntry) => {
    controller.resetDraft(entry.id);
    if (serverConnected) void controller.refreshConfigs?.();
    if (onOpenPlugin) {
      onOpenPlugin(entry.id);
      return;
    }
    setSelectedId(entry.id);
    setNarrowDetailOpen(true);
  };

  if (filteredCatalog.length === 0 && !leadingCards && !trailingCards) {
    if (!emptyText) return null;
    return (
      <div
        className="faint"
        data-testid={`${testId}-empty`}
        style={{ fontSize: "calc(12.5px * var(--ts, 1))", padding: "14px 2px" }}
      >
        {emptyText}
      </div>
    );
  }

  /* ---- Mode G: Flat Visual Cover Gallery (Extension Marketplace) ---- */
  if (layout === "gallery") {
    return (
      <div
        className="sdk-plugin-gallery-wrap"
        data-testid={testId}
        data-layout="gallery"
        data-audience-filter={audienceFilter}
      >
        <div className="mkt-gallery-grid sdk-catalog-grid" role="list">
          {leadingCards}
          {filteredCatalog.map((entry) => (
            <SdkPluginGalleryCard
              key={entry.id}
              entry={entry}
              plugins={plugins}
              savedCfg={controller.effectiveConfigs[entry.id] as AssistantPluginConfigWithReuse | undefined}
              showCategoryChip={queryWords.length > 0}
              onSelect={selectPlugin}
              rowRef={(node) => {
                rowRefs.current[entry.id] = node;
              }}
            />
          ))}
          {trailingCards}
        </div>
      </div>
    );
  }

  /* ---- Mode A: 2-Pane Master–Detail Split (AssistantPluginsSpace) ---- */
  if (layout === "master-detail") {
    return (
      <div className="sdk-md-host">
      <div
        className={`sdk-md-shell${narrowDetailOpen ? " is-narrow-detail" : ""}`}
        data-testid={testId}
        data-layout="master-detail"
        data-audience-filter={audienceFilter}
      >
        <aside className="sdk-md-list" role="listbox" aria-label="官方插件列表">
          {displayGroups.map((group) => (
            <section
              key={group.id}
              className="sdk-md-group"
              data-testid={`sdk-plugin-group-${group.id}`}
            >
              <div className="sdk-md-group-label">
                {group.labelZh}（{group.items.length}）
              </div>
              <div className="sdk-md-group-rows">
                {group.items.map((entry) => (
                  <SdkPluginMasterDetailRow
                    key={entry.id}
                    entry={entry}
                    plugins={plugins}
                    savedCfg={controller.effectiveConfigs[entry.id] as AssistantPluginConfigWithReuse | undefined}
                    isActive={activeEntry?.id === entry.id}
                    onSelect={selectPlugin}
                    rowRef={(node) => {
                      rowRefs.current[entry.id] = node;
                    }}
                  />
                ))}
              </div>
            </section>
          ))}
        </aside>

        <main className="sdk-md-detail">
          {activeEntry ? (
            <SdkPluginDetailView
              entry={activeEntry}
              plugins={plugins}
              controller={controller}
              serverConnected={serverConnected}
              savingKey={savingKey}
              onTogglePlugin={onTogglePlugin}
              onNavigatePlugin={(depId) => {
                const target = getOfficialAssistantPluginMeta(depId);
                if (target) selectPlugin(target);
              }}
              backLabel="返回插件列表"
              onBack={() => setNarrowDetailOpen(false)}
              switchTestIdPrefix="sdk-plugin-switch"
            />
          ) : null}
        </main>
      </div>
      </div>
    );
  }

  /* ---- Mode B: Calm Uniform Catalog (PluginsPane with external Detail Page, or standalone split) ---- */
  const showInlineDetailPane = !onOpenPlugin && Boolean(activeEntry);

  return (
    <div
      className={`sdk-plugin-center${compact ? " is-compact" : ""}${showInlineDetailPane ? " has-inline-detail" : ""}`}
      data-testid={testId}
      data-layout="catalog"
      data-audience-filter={audienceFilter}
    >
      <div className="sdk-catalog-groups">
        {displayGroups.map((group) => (
          <section
            key={group.id}
            className="sdk-plugin-group"
            data-testid={`sdk-plugin-group-${group.id}`}
          >
            <div className="sdk-plugin-group-head">
              <span className="sdk-plugin-group-title">
                {group.labelZh}（{group.items.length}）
              </span>
            </div>
            <div className="sdk-catalog-grid">
              {group.items.map((entry) => (
                <SdkPluginCatalogRow
                  key={entry.id}
                  entry={entry}
                  plugins={plugins}
                  savedCfg={controller.effectiveConfigs[entry.id] as AssistantPluginConfigWithReuse | undefined}
                  isSelected={activeEntry?.id === entry.id}
                  serverConnected={serverConnected}
                  savingKey={savingKey}
                  onSelect={selectPlugin}
                  onTogglePlugin={onTogglePlugin}
                  rowRef={(node) => {
                    rowRefs.current[entry.id] = node;
                  }}
                />
              ))}
            </div>
          </section>
        ))}
      </div>

      {showInlineDetailPane && activeEntry ? (
        <div className="sdk-standalone-detail-wrap">
          <SdkPluginDetailView
            entry={activeEntry}
            plugins={plugins}
            controller={controller}
            serverConnected={serverConnected}
            savingKey={savingKey}
            onTogglePlugin={onTogglePlugin}
            onNavigatePlugin={(depId) => {
              const target = getOfficialAssistantPluginMeta(depId);
              if (target) selectPlugin(target);
            }}
            backLabel="收起详情"
            onBack={() => setSelectedId(null)}
            switchTestIdPrefix="sdk-plugin-detail-switch"
          />
        </div>
      ) : null}
    </div>
  );
}
