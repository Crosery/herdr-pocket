import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  ASSISTANT_PLUGIN_CATEGORY_GROUPS,
  OFFICIAL_ASSISTANT_PLUGIN_CATALOG,
  builtinCapabilityLabel,
  getOfficialAssistantPluginMeta,
  matchesMarketplaceCatalog,
  resolveAssistantPluginReadiness,
  type AssistantPluginConfigPatch,
  type AssistantPluginConfigView,
  type AssistantPluginHealth,
  type AssistantPluginId,
  type OfficialAssistantPluginCatalogEntry,
  type PluginReadinessVisualTone,
} from "@herdr-pocket/protocol";
import {
  PluginConfigOperationFence,
  buildPluginTestDraftPayload,
  computePluginConfigFingerprint,
  resolvePluginAutoReuseState,
  type AssistantModelContextLike,
  type MobilePluginConfigWithReuse,
  type MobilePluginHealthWithReuse,
  type PluginSaveTicket,
} from "../lib/mobilePluginZeroBurdenHelper";
import {
  MobilePluginCompactCard,
  resolveCompactIconColors,
  resolveCompactToneColors,
} from "./MobilePluginCompactCard";
import { MobileSdkPluginSettingsForm } from "./MobileSdkPluginSettingsForm";

const MOBILE_SDK_ICON_MAP: Record<string, string> = {
  image: "image-outline",
  film: "movie-open-outline",
  smile: "sticker-emoji",
  "volume-2": "volume-high",
  "git-fork": "sitemap-outline",
  "file-text": "file-document-outline",
  languages: "translate",
  rss: "rss",
  "calendar-clock": "calendar-clock-outline",
  terminal: "console",
  database: "database-search-outline",
  globe: "web",
  "folder-search": "source-branch",
  "book-open": "book-open-page-variant-outline",
  webhook: "webhook",
  blocks: "puzzle-outline",
};

export interface MobileSdkPluginPalette {
  dark?: boolean;
  ink: string;
  muted: string;
  faint?: string;
  primary: string;
  onPrimary: string;
  divider: string;
  surface: string;
  surface2: string;
  accentText: string;
  accentContainer?: string;
  warn?: string;
  warnContainer?: string;
  error?: string;
  errorContainer?: string;
}

export interface MobileSdkPluginCenterUi {
  renderInput?: (props: {
    value: string;
    onChangeText: (v: string) => void;
    placeholder?: string;
    secureTextEntry?: boolean;
  }) => ReactNode;
  renderToggle?: (props: {
    value: boolean;
    disabled?: boolean;
    label: string;
    onChange: (v: boolean) => void;
  }) => ReactNode;
}

export interface MobileSdkPluginCenterProps {
  palette: MobileSdkPluginPalette;
  plugins: Partial<Record<AssistantPluginId, boolean>>;
  pluginConfigs?: Record<string, AssistantPluginConfigView>;
  savingId?: string | null;
  queryWords?: readonly string[];
  audienceFilter?: "all" | "assistant" | "shared";
  enabledOnly?: boolean;
  layout?: "catalog" | "gallery";
  testID?: string;
  onOpenPlugin?: (id: AssistantPluginId) => void;
  hasBrowserPack?: boolean;
  onTogglePlugin: (id: AssistantPluginId, next: boolean) => Promise<void> | void;
  onSavePluginConfig?: (
    pluginId: string,
    patch: AssistantPluginConfigPatch,
  ) => Promise<{ config: AssistantPluginConfigView; health: AssistantPluginHealth }>;
  onTestPluginConfig?: (
    pluginId: string,
    draft?: { values?: Record<string, string | number | boolean>; secrets?: Record<string, string> },
  ) => Promise<AssistantPluginHealth>;
  assistantModelSig?: string;
  assistantContext?: AssistantModelContextLike | null;
  onRefreshPluginConfigs?: () => Promise<Record<string, AssistantPluginConfigView> | void> | void;
  onToast?: (msg: string, isError?: boolean) => void;
  ui?: MobileSdkPluginCenterUi;
}

interface MobilePluginDraft {
  values: Record<string, string | number | boolean>;
  secrets: Record<string, string>;
}

function makeInitialDraft(
  entry: OfficialAssistantPluginCatalogEntry,
  saved: AssistantPluginConfigView | undefined,
): MobilePluginDraft {
  const values: Record<string, string | number | boolean> = {};
  for (const field of entry.configFields ?? []) {
    if (field.type === "secret") continue;
    const v = saved?.values?.[field.key];
    if (v !== undefined) values[field.key] = v;
    else if (field.defaultValue !== undefined) values[field.key] = field.defaultValue;
    else if (field.type === "boolean") values[field.key] = false;
    else values[field.key] = "";
  }
  return { values, secrets: {} };
}

function categoryChipLabel(entry: OfficialAssistantPluginCatalogEntry): string {
  if (entry.audience === "shared") return "通用能力";
  if (entry.group === "creative-media") return "创意媒体";
  if (entry.id === "webhooks") return "消息通知";
  return "效率工具";
}

export function groupLabelForPlugin(groupId: string): string {
  return ASSISTANT_PLUGIN_CATEGORY_GROUPS.find((g) => g.id === groupId)?.labelZh ?? "官方插件";
}

function resolveCardStatusAndAction(
  entry: OfficialAssistantPluginCatalogEntry,
  enabled: boolean,
  savedCfg: MobilePluginConfigWithReuse | undefined,
  plugins: Partial<Record<AssistantPluginId, boolean>>,
  assistantContext?: AssistantModelContextLike | null,
): {
  statusLabel: string;
  statusTone: PluginReadinessVisualTone;
  actionLabel: string;
  subtitle: string;
  isReuseStatus: boolean;
} {
  const readiness = resolveAssistantPluginReadiness(entry, enabled, savedCfg, plugins);
  const modelState = resolvePluginAutoReuseState(
    { ...(savedCfg ?? {}), assistantContext },
    entry.configFields,
  );
  const builtin = builtinCapabilityLabel(entry, readiness);

  const firstDepId = entry.requires?.[0];
  const depMeta = firstDepId ? getOfficialAssistantPluginMeta(firstDepId) : undefined;
  const subtitle = depMeta ? `官方 · 联动 ${depMeta.nameZh} · ${entry.summaryZh}` : entry.summaryZh;

  if (modelState.readinessState !== null) {
    const actionLabel =
      modelState.readinessState === "unconfigured" || modelState.readinessState === "incomplete_config"
        ? "去设置"
        : enabled
          ? "管理"
          : "查看";
    return {
      statusLabel: modelState.readinessLabel,
      statusTone: modelState.readinessTone,
      actionLabel,
      subtitle,
      isReuseStatus: modelState.autoReusing || modelState.readinessState === "inheritable",
    };
  }

  return {
    statusLabel: builtin ? (readiness.state === "ready" ? "已就绪" : readiness.label) : readiness.label,
    statusTone: readiness.tone,
    actionLabel: !enabled ? "查看" : readiness.state === "needs_config" ? "去设置" : "管理",
    subtitle,
    isReuseStatus: false,
  };
}

export interface MobileSdkPluginDetailPageProps {
  palette: MobileSdkPluginPalette;
  entry: OfficialAssistantPluginCatalogEntry;
  plugins: Partial<Record<AssistantPluginId, boolean>>;
  pluginConfigs?: Record<string, AssistantPluginConfigView>;
  savingId?: string | null;
  /** True when hosted inside a Stack screen that already provides a top back button & header title. */
  hideTopBar?: boolean;
  onBack: () => void;
  onNavigatePlugin?: (id: AssistantPluginId) => void;
  onTogglePlugin: (id: AssistantPluginId, next: boolean) => Promise<void> | void;
  onSavePluginConfig?: (
    pluginId: string,
    patch: AssistantPluginConfigPatch,
  ) => Promise<{ config: AssistantPluginConfigView; health: AssistantPluginHealth }>;
  onTestPluginConfig?: (
    pluginId: string,
    draft?: { values?: Record<string, string | number | boolean>; secrets?: Record<string, string> },
  ) => Promise<AssistantPluginHealth>;
  assistantModelSig?: string;
  assistantContext?: AssistantModelContextLike | null;
  onRefreshPluginConfigs?: () => Promise<Record<string, AssistantPluginConfigView> | void> | void;
  onToast?: (msg: string, isError?: boolean) => void;
  ui?: MobileSdkPluginCenterUi;
}

/** Dedicated deduplicated plugin detail & parameter settings page for Mobile. */
export function MobileSdkPluginDetailPage({
  palette: p,
  entry,
  plugins,
  pluginConfigs,
  savingId,
  hideTopBar = false,
  onBack,
  onNavigatePlugin,
  onTogglePlugin,
  onSavePluginConfig,
  onTestPluginConfig,
  assistantModelSig,
  assistantContext,
  onRefreshPluginConfigs,
  onToast,
  ui,
}: MobileSdkPluginDetailPageProps) {
  const [drafts, setDrafts] = useState<Record<string, MobilePluginDraft>>({});
  const [savingCfgId, setSavingCfgId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [healthById, setHealthById] = useState<Record<string, AssistantPluginHealth>>({});
  const [dirtySinceVerification, setDirtySinceVerification] = useState(false);
  const [refreshedConfigs, setRefreshedConfigs] = useState<Record<string, AssistantPluginConfigView>>({});
  const opFenceRef = useRef(new PluginConfigOperationFence());
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const modelSigRef = useRef<string>(assistantModelSig ?? "");
  modelSigRef.current = assistantModelSig ?? "";
  const prevModelSigRef = useRef<string | undefined>(assistantModelSig);

  useEffect(() => {
    if (prevModelSigRef.current !== assistantModelSig) {
      prevModelSigRef.current = assistantModelSig;
      opFenceRef.current.invalidateProbe(entry.id);
      setTestingId(opFenceRef.current.activeProbingPluginId());
      setDirtySinceVerification(true);
      setHealthById((prev) => {
        if (!(entry.id in prev)) return prev;
        const next = { ...prev };
        delete next[entry.id];
        return next;
      });
    }
    if (!onRefreshPluginConfigs) return;
    let alive = true;
    void Promise.resolve(onRefreshPluginConfigs())
      .then((next) => {
        if (alive && next && typeof next === "object") setRefreshedConfigs(next);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [assistantModelSig, entry.id, onRefreshPluginConfigs]);

  const enabled = plugins[entry.id] === true;
  const savedCfg = (refreshedConfigs[entry.id] ?? pluginConfigs?.[entry.id]) as MobilePluginConfigWithReuse | undefined;
  const savedCfgRef = useRef(savedCfg);
  savedCfgRef.current = savedCfg;
  const liveHealth = healthById[entry.id] as MobilePluginHealthWithReuse | undefined;
  const mergedCfg: MobilePluginConfigWithReuse | undefined = savedCfg
    ? { ...savedCfg, ...(liveHealth ? { health: liveHealth } : {}) }
    : liveHealth
      ? { values: {}, secrets: {}, health: liveHealth }
      : undefined;

  const draft = drafts[entry.id] ?? makeInitialDraft(entry, savedCfg);
  const fingerprintForCurrent = () => {
    const curCfg = savedCfgRef.current;
    const curDraft = draftsRef.current[entry.id] ?? makeInitialDraft(entry, curCfg);
    return computePluginConfigFingerprint({
      assistantModelSig: modelSigRef.current,
      inheritedFromAssistant: Boolean(curCfg?.inheritedFromAssistant || curCfg?.health?.inheritedFromAssistant),
      values: curCfg?.values,
      secrets: curCfg?.secrets,
      draftValues: curDraft.values,
      draftSecrets: curDraft.secrets,
    });
  };
  const fingerprintRef = useRef(fingerprintForCurrent);
  fingerprintRef.current = fingerprintForCurrent;

  const readiness = resolveAssistantPluginReadiness(entry, enabled, mergedCfg, plugins);
  const modelState = resolvePluginAutoReuseState(
    {
      ...(mergedCfg ?? {}),
      draftValues: draft.values,
      draftSecrets: draft.secrets,
      dirtySinceVerification,
      assistantContext,
    },
    entry.configFields,
  );
  const displayStatusLabel = modelState.readinessState !== null ? modelState.readinessLabel : readiness.label;
  const displayStatusTone = modelState.readinessState !== null ? modelState.readinessTone : readiness.tone;
  const statusPillColors = resolveCompactToneColors(displayStatusTone, p);
  const iconColors = resolveCompactIconColors(entry.audience === "shared" ? "shared" : "assistant", p);
  const iconName = (MOBILE_SDK_ICON_MAP[entry.icon] ?? "puzzle-outline") as never;
  const hasFields = Boolean(entry.configFields && entry.configFields.length > 0);
  const audienceShort = entry.audience === "shared" ? "通用 · 助理与智能体" : "小羊专属";

  const invalidateProbeState = (bumpDraft = false) => {
    if (bumpDraft) opFenceRef.current.markDraftEdited(entry.id);
    else opFenceRef.current.invalidateProbe(entry.id);
    setTestingId(opFenceRef.current.activeProbingPluginId());
    setDirtySinceVerification(true);
    setHealthById((prev) => {
      if (!(entry.id in prev)) return prev;
      const next = { ...prev };
      delete next[entry.id];
      return next;
    });
  };

  const setFieldVal = (key: string, val: string | number | boolean) => {
    invalidateProbeState(true);
    const cur = draftsRef.current[entry.id] ?? makeInitialDraft(entry, savedCfgRef.current);
    const next = { ...draftsRef.current, [entry.id]: { ...cur, values: { ...cur.values, [key]: val } } };
    draftsRef.current = next;
    setDrafts(next);
  };

  const setSecretVal = (key: string, val: string) => {
    invalidateProbeState(true);
    const cur = draftsRef.current[entry.id] ?? makeInitialDraft(entry, savedCfgRef.current);
    const next = { ...draftsRef.current, [entry.id]: { ...cur, secrets: { ...cur.secrets, [key]: val } } };
    draftsRef.current = next;
    setDrafts(next);
  };

  const applySavedResult = (
    ticket: PluginSaveTicket,
    res: { config: AssistantPluginConfigView; health: AssistantPluginHealth },
    okMsg: string,
    staleDraftMsg: string,
  ) => {
    const outcome = opFenceRef.current.classifySaveCommit(ticket, modelSigRef.current);
    if (outcome === "superseded") return;
    setRefreshedConfigs((prev) => ({ ...prev, [entry.id]: res.config }));
    if (outcome === "stale_draft") {
      onToast?.(staleDraftMsg, false);
      return;
    }
    const nextDraft = makeInitialDraft(entry, res.config);
    draftsRef.current = { ...draftsRef.current, [entry.id]: nextDraft };
    setDrafts(draftsRef.current);
    if (outcome === "stale_model") {
      onToast?.(`${okMsg}（主模型已切换，请重新测试连接）`, false);
      return;
    }
    setHealthById((prev) => ({ ...prev, [entry.id]: res.health }));
    setDirtySinceVerification(false);
    onToast?.(okMsg, false);
  };

  const handleSave = async () => {
    if (!onSavePluginConfig) return;
    const acquired = opFenceRef.current.beginSave(entry.id, modelSigRef.current);
    if (!acquired) return;
    setTestingId(opFenceRef.current.activeProbingPluginId());
    setSavingCfgId(opFenceRef.current.activeSavingPluginId());
    const activeDraft = draftsRef.current[entry.id] ?? makeInitialDraft(entry, savedCfgRef.current);
    const values: Record<string, string | number | boolean | null> = {};
    const secrets: Record<string, string | null> = {};
    for (const f of entry.configFields ?? []) {
      if (f.type === "secret") {
        const raw = (activeDraft.secrets[f.key] ?? "").trim();
        if (raw) secrets[f.key] = raw;
      } else {
        const raw = activeDraft.values[f.key];
        if (f.type === "number") {
          const num = Number(raw);
          values[f.key] = Number.isFinite(num) ? num : null;
        } else if (f.type === "boolean") {
          values[f.key] = raw === true;
        } else {
          values[f.key] = String(raw ?? "").trim() || null;
        }
      }
    }
    try {
      const res = await onSavePluginConfig(entry.id, {
        values,
        ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
      });
      applySavedResult(
        acquired.ticket,
        res,
        `已保存「${entry.nameZh}」参数`,
        `已保存「${entry.nameZh}」上一份参数，当前编辑内容尚未保存`,
      );
    } catch (e) {
      onToast?.((e as Error).message || "保存参数失败", true);
    } finally {
      opFenceRef.current.finishSave(acquired.ticket);
      setSavingCfgId(opFenceRef.current.activeSavingPluginId());
    }
  };

  const handleClearSecret = async (fieldKey: string) => {
    if (!onSavePluginConfig) return;
    const acquired = opFenceRef.current.beginSave(entry.id, modelSigRef.current);
    if (!acquired) return;
    setTestingId(opFenceRef.current.activeProbingPluginId());
    setSavingCfgId(opFenceRef.current.activeSavingPluginId());
    try {
      const res = await onSavePluginConfig(entry.id, { secrets: { [fieldKey]: null } });
      applySavedResult(
        acquired.ticket,
        res,
        `已清除「${entry.nameZh}」密钥`,
        `已清除「${entry.nameZh}」旧密钥，当前编辑内容尚未保存`,
      );
    } catch (e) {
      onToast?.((e as Error).message || "清除密钥失败", true);
    } finally {
      opFenceRef.current.finishSave(acquired.ticket);
      setSavingCfgId(opFenceRef.current.activeSavingPluginId());
    }
  };

  const handleTest = async () => {
    if (!onTestPluginConfig) return;
    const ticket = opFenceRef.current.beginProbe(entry.id, fingerprintRef.current());
    if (!ticket) return;
    const draftPayload = buildPluginTestDraftPayload(entry.configFields, savedCfgRef.current, draftsRef.current[entry.id]);
    setTestingId(opFenceRef.current.activeProbingPluginId());
    try {
      const res = draftPayload
        ? await onTestPluginConfig(entry.id, draftPayload)
        : await onTestPluginConfig(entry.id);
      if (!opFenceRef.current.canCommitProbe(ticket, fingerprintRef.current())) return;
      setHealthById((prev) => ({ ...prev, [entry.id]: res }));
      setDirtySinceVerification(false);
      const isFailure = !res.ok || res.state !== "ready";
      onToast?.(`${entry.nameZh}：${res.message}`, isFailure);
    } catch (e) {
      if (!opFenceRef.current.canCommitProbe(ticket, fingerprintRef.current())) return;
      const msg = (e as Error).message || "测试连接失败";
      setHealthById((prev) => ({ ...prev, [entry.id]: { ok: false, state: "error", message: msg } }));
      onToast?.(msg, true);
    } finally {
      if (opFenceRef.current.finishProbe(ticket)) setTestingId(opFenceRef.current.activeProbingPluginId());
    }
  };

  return (
    <View testID="mobile-sdk-plugin-detail-page" accessibilityLabel={`插件详情 ${entry.id}`} style={{ gap: 14 }}>
      {/* Single back bar shown ONLY when not already embedded under Stack.Screen header */}
      {!hideTopBar ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            paddingBottom: 8,
            borderBottomWidth: 1,
            borderBottomColor: p.divider,
          }}
        >
          <Pressable
            testID="mobile-sdk-plugin-detail-back"
            accessibilityRole="button"
            accessibilityLabel="返回插件列表"
            onPress={onBack}
            style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingVertical: 4, paddingRight: 8 }}
          >
            <MaterialCommunityIcons name="arrow-left" size={18} color={p.ink} />
            <Text style={{ fontSize: 14, fontWeight: "600", color: p.ink }}>返回</Text>
          </Pressable>
          <Text style={{ fontSize: 12, color: p.faint ?? p.muted }}>{groupLabelForPlugin(entry.group)}</Text>
        </View>
      ) : null}

      {/* Compact single-title identity & master toggle card */}
      <View
        style={{
          borderRadius: 14,
          backgroundColor: p.surface,
          borderWidth: 1,
          borderColor: p.divider,
          padding: 15,
          gap: 10,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12, flex: 1, minWidth: 0 }}>
            <View
              style={{
                width: 44,
                height: 44,
                borderRadius: 12,
                backgroundColor: iconColors.bg,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <MaterialCommunityIcons name={iconName} size={22} color={iconColors.fg} />
            </View>
            <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                <Text
                  testID={`mobile-sdk-detail-title-${entry.id}`}
                  numberOfLines={1}
                  style={{ fontSize: 16.5, fontWeight: "700", color: p.ink, flexShrink: 1 }}
                >
                  {entry.nameZh}
                </Text>
                <MaterialCommunityIcons name="check-decagram-outline" size={15} color={p.faint ?? p.muted} />
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <Text style={{ fontSize: 12, color: p.muted }}>{`${audienceShort} · v${entry.version}`}</Text>
                <View
                  testID={`mobile-sdk-detail-status-${entry.id}`}
                  style={{
                    paddingHorizontal: 7,
                    paddingVertical: 1.5,
                    borderRadius: 999,
                    backgroundColor: statusPillColors.bg,
                  }}
                >
                  <Text style={{ fontSize: 11, fontWeight: "600", color: statusPillColors.fg }}>
                    {displayStatusLabel}
                  </Text>
                </View>
              </View>
            </View>
          </View>
          {ui?.renderToggle ? (
            ui.renderToggle({
              value: enabled,
              disabled: savingId === entry.id,
              label: entry.nameZh,
              onChange: (v) => void onTogglePlugin(entry.id, v),
            })
          ) : (
            <Pressable
              accessibilityRole="switch"
              accessibilityLabel={entry.nameZh}
              accessibilityState={{ checked: enabled }}
              onPress={() => void onTogglePlugin(entry.id, !enabled)}
              style={{
                paddingHorizontal: 12,
                paddingVertical: 6,
                borderRadius: 999,
                backgroundColor: enabled ? p.primary : p.surface2,
              }}
            >
              <Text style={{ fontSize: 12, fontWeight: "700", color: enabled ? p.onPrimary : p.muted }}>
                {enabled ? "已开启" : "已关闭"}
              </Text>
            </Pressable>
          )}
        </View>
        <Text style={{ fontSize: 13, lineHeight: 19, color: p.muted }}>{entry.summaryZh}</Text>
      </View>

      {/* Dependency callout with 1-tap jump */}
      {(entry.requires ?? []).length > 0 ? (
        <View style={{ gap: 8 }}>
          {(entry.requires ?? []).map((depId) => {
            const depMeta = getOfficialAssistantPluginMeta(depId);
            const depOn = plugins[depId as AssistantPluginId] === true;
            return (
              <View
                key={depId}
                style={{
                  borderRadius: 12,
                  backgroundColor: p.surface2,
                  borderWidth: 1,
                  borderColor: p.divider,
                  padding: 13,
                  gap: 6,
                }}
              >
                <Text style={{ fontSize: 13, fontWeight: "600", color: p.ink }}>
                  {`联动「${depMeta?.nameZh ?? depId}」`}
                </Text>
                <Text style={{ fontSize: 12.5, lineHeight: 18, color: p.muted }}>
                  {depOn ? "已开启联动" : "未开启，当前使用本地兜底"}
                </Text>
                {onNavigatePlugin && depMeta ? (
                  <Pressable
                    testID={`mobile-sdk-dep-jump-${depMeta.id}`}
                    accessibilityRole="button"
                    onPress={() => onNavigatePlugin(depMeta.id)}
                    style={{ flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start", paddingVertical: 2 }}
                  >
                    <Text style={{ fontSize: 13, fontWeight: "600", color: p.accentText }}>
                      {`前往设置 ${depMeta.nameZh} →`}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}

      {/* Parameter Settings Form */}
      {hasFields ? (
        <MobileSdkPluginSettingsForm
          palette={p}
          entry={entry}
          savedCfg={savedCfg}
          health={liveHealth}
          draft={draft}
          saving={savingCfgId === entry.id}
          testing={testingId === entry.id}
          hasSaveHandler={Boolean(onSavePluginConfig)}
          hasTestHandler={Boolean(onTestPluginConfig)}
          dirtySinceVerification={dirtySinceVerification}
          assistantContext={assistantContext}
          onSetField={setFieldVal}
          onSetSecret={setSecretVal}
          onClearSecret={(key) => void handleClearSecret(key)}
          onSave={() => void handleSave()}
          onTest={() => void handleTest()}
          onTogglePlugin={onTogglePlugin}
          onNavigatePlugin={onNavigatePlugin}
          onToast={onToast}
          ui={ui}
        />
      ) : null}

      {/* Structured Metadata Info Box */}
      <View
        testID={`mobile-sdk-detail-meta-${entry.id}`}
        style={{
          borderRadius: 14,
          backgroundColor: p.surface,
          borderWidth: 1,
          borderColor: p.divider,
          padding: 15,
          gap: 10,
        }}
      >
        <Text style={{ fontSize: 14, fontWeight: "700", color: p.ink }}>插件信息</Text>
        {(
          [
            ["版本", `v${entry.version}`, p.ink],
            ["使用对象", entry.audience === "shared" ? "智能体与小羊通用" : "小羊专属", p.ink],
            ["所属分类", groupLabelForPlugin(entry.group), p.ink],
            [
              "联动依赖",
              (entry.requires ?? []).length > 0
                ? (entry.requires ?? []).map((depId) => getOfficialAssistantPluginMeta(depId)?.nameZh ?? depId).join("、")
                : "无",
              p.ink,
            ],
            ["来源", "官方内置", p.ink],
            ["当前状态", displayStatusLabel, statusPillColors.fg],
          ] as const
        ).map(([k, v, valueColor], idx) => (
          <View
            key={k}
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              paddingTop: idx > 0 ? 8 : 0,
              borderTopWidth: idx > 0 ? 1 : 0,
              borderTopColor: p.divider,
            }}
          >
            <Text style={{ fontSize: 12.5, color: p.muted }}>{k}</Text>
            <Text numberOfLines={1} style={{ fontSize: 12.5, fontWeight: "600", color: valueColor, flexShrink: 1 }}>
              {v}
            </Text>
          </View>
        ))}
      </View>

      {/* Capabilities List */}
      <View
        style={{
          borderRadius: 14,
          backgroundColor: p.surface,
          borderWidth: 1,
          borderColor: p.divider,
          padding: 15,
          gap: 10,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
          <Text style={{ fontSize: 14, fontWeight: "700", color: p.ink }}>提供的能力</Text>
          <Text style={{ fontSize: 12, color: p.faint ?? p.muted }}>{`共 ${entry.tools.length} 项`}</Text>
        </View>
        {entry.tools.map((tool, idx) => (
          <View
            key={tool}
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingTop: idx > 0 ? 9 : 2,
              borderTopWidth: idx > 0 ? 1 : 0,
              borderTopColor: p.divider,
            }}
          >
            <Text style={{ fontSize: 12.5, color: p.ink }}>{tool}</Text>
            <Text style={{ fontSize: 11.5, color: p.faint ?? p.muted }}>
              {entry.isSdkPlugin ? "标准接口" : "内置能力"}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}

export function MobileSdkPluginCenter({
  palette: p,
  plugins,
  pluginConfigs,
  savingId,
  queryWords = [],
  audienceFilter = "all",
  enabledOnly = false,
  layout = "catalog",
  testID = "mobile-sdk-plugin-center",
  onOpenPlugin,
  hasBrowserPack = false,
  onTogglePlugin,
  onSavePluginConfig,
  onTestPluginConfig,
  assistantModelSig,
  assistantContext,
  onRefreshPluginConfigs,
  onToast,
  ui,
}: MobileSdkPluginCenterProps) {
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(null);

  useEffect(() => {
    if (onRefreshPluginConfigs) void Promise.resolve(onRefreshPluginConfigs()).catch(() => undefined);
  }, [assistantModelSig, onRefreshPluginConfigs]);

  const filtered = useMemo(() => {
    return OFFICIAL_ASSISTANT_PLUGIN_CATALOG.filter((entry) => {
      if (audienceFilter !== "all" && entry.audience !== audienceFilter) return false;
      if (enabledOnly && plugins[entry.id] !== true) return false;
      return matchesMarketplaceCatalog(entry, queryWords, hasBrowserPack);
    });
  }, [audienceFilter, enabledOnly, plugins, queryWords, hasBrowserPack]);

  if (!onOpenPlugin && localSelectedId) {
    const selectedEntry = getOfficialAssistantPluginMeta(localSelectedId);
    if (selectedEntry) {
      return (
        <View testID={testID}>
          <MobileSdkPluginDetailPage
            palette={p}
            entry={selectedEntry}
            plugins={plugins}
            pluginConfigs={pluginConfigs}
            savingId={savingId}
            onBack={() => setLocalSelectedId(null)}
            onNavigatePlugin={(depId) => setLocalSelectedId(depId)}
            onTogglePlugin={onTogglePlugin}
            onSavePluginConfig={onSavePluginConfig}
            onTestPluginConfig={onTestPluginConfig}
            assistantModelSig={assistantModelSig}
            assistantContext={assistantContext}
            onRefreshPluginConfigs={onRefreshPluginConfigs}
            onToast={onToast}
            ui={ui}
          />
        </View>
      );
    }
  }

  if (filtered.length === 0) return null;

  const openDetail = (entry: OfficialAssistantPluginCatalogEntry) => {
    if (onOpenPlugin) onOpenPlugin(entry.id);
    else setLocalSelectedId(entry.id);
  };

  if (layout === "gallery" || queryWords.length > 0) {
    return (
      <View testID={testID} style={{ gap: 8 }}>
        {filtered.map((entry) => {
          const enabled = plugins[entry.id] === true;
          const savedCfg = pluginConfigs?.[entry.id] as MobilePluginConfigWithReuse | undefined;
          const resolved = resolveCardStatusAndAction(entry, enabled, savedCfg, plugins, assistantContext);
          const iconName = MOBILE_SDK_ICON_MAP[entry.icon] ?? "puzzle-outline";

          return (
            <MobilePluginCompactCard
              key={entry.id}
              palette={p}
              testID={`mobile-sdk-card-${entry.id}`}
              pressTestID={`mobile-sdk-params-btn-${entry.id}`}
              iconName={iconName}
              iconAudience={entry.audience === "shared" ? "shared" : "assistant"}
              title={entry.nameZh}
              official
              statusLabel={resolved.statusLabel}
              statusTone={resolved.statusTone}
              statusTestID={resolved.isReuseStatus ? `mobile-sdk-auto-reuse-badge-${entry.id}` : `mobile-sdk-status-badge-${entry.id}`}
              subtitle={resolved.subtitle}
              categoryLabel={queryWords.length > 0 ? categoryChipLabel(entry) : undefined}
              actionLabel={resolved.actionLabel}
              onPress={() => openDetail(entry)}
            />
          );
        })}
      </View>
    );
  }

  return (
    <View testID={testID} style={{ gap: 14 }}>
      {ASSISTANT_PLUGIN_CATEGORY_GROUPS.map((group) => {
        const items = filtered.filter((entry) => entry.group === group.id);
        if (items.length === 0) return null;
        return (
          <View key={group.id} testID={`mobile-sdk-group-${group.id}`} style={{ gap: 7 }}>
            <Text style={{ fontSize: 13, fontWeight: "700", color: p.ink }}>
              {`${group.labelZh}（${items.length}）`}
            </Text>
            <View style={{ gap: 8 }}>
              {items.map((entry) => {
                const enabled = plugins[entry.id] === true;
                const savedCfg = pluginConfigs?.[entry.id] as MobilePluginConfigWithReuse | undefined;
                const resolved = resolveCardStatusAndAction(entry, enabled, savedCfg, plugins, assistantContext);
                const iconName = MOBILE_SDK_ICON_MAP[entry.icon] ?? "puzzle-outline";
                const depA11y = (entry.requires ?? [])
                  .map((depId) => `联动 ${getOfficialAssistantPluginMeta(depId)?.nameZh ?? depId}`)
                  .join(" ");

                return (
                  <MobilePluginCompactCard
                    key={entry.id}
                    palette={p}
                    testID={`mobile-sdk-card-${entry.id}`}
                    pressTestID={`mobile-sdk-params-btn-${entry.id}`}
                    iconName={iconName}
                    iconAudience={entry.audience === "shared" ? "shared" : "assistant"}
                    title={entry.nameZh}
                    official
                    statusLabel={resolved.statusLabel}
                    statusTone={resolved.statusTone}
                    statusTestID={resolved.isReuseStatus ? `mobile-sdk-auto-reuse-badge-${entry.id}` : `mobile-sdk-status-badge-${entry.id}`}
                    subtitle={resolved.subtitle}
                    accessibilityLabel={`${entry.nameZh} 参数设置 ${resolved.statusLabel} ${depA11y} ${entry.tools.join(" ")}`.trim()}
                    onPress={() => openDetail(entry)}
                    rightSlot={
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        {ui?.renderToggle ? (
                          ui.renderToggle({
                            value: enabled,
                            disabled: savingId === entry.id,
                            label: entry.nameZh,
                            onChange: (v) => void onTogglePlugin(entry.id, v),
                          })
                        ) : (
                          <Pressable
                            accessibilityRole="switch"
                            accessibilityLabel={entry.nameZh}
                            accessibilityState={{ checked: enabled }}
                            onPress={() => void onTogglePlugin(entry.id, !enabled)}
                            style={{
                              paddingHorizontal: 10,
                              paddingVertical: 5,
                              borderRadius: 999,
                              backgroundColor: enabled ? p.primary : p.surface2,
                            }}
                          >
                            <Text style={{ fontSize: 11.5, fontWeight: "700", color: enabled ? p.onPrimary : p.muted }}>
                              {enabled ? "已开启" : "已关闭"}
                            </Text>
                          </Pressable>
                        )}
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`打开 ${entry.nameZh} 详情`}
                          onPress={() => openDetail(entry)}
                          hitSlop={6}
                        >
                          <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint ?? p.muted} />
                        </Pressable>
                      </View>
                    }
                  />
                );
              })}
            </View>
          </View>
        );
      })}
    </View>
  );
}
