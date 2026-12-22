import { useEffect, useMemo, useRef, useState } from "react";
import {
  Blocks,
  BookOpen,
  CalendarClock,
  ChevronDown,
  ChevronUp,
  Database,
  FileText,
  Film,
  FolderSearch,
  GitFork,
  Globe,
  Image as ImageIcon,
  Languages,
  Link2,
  Rss,
  SlidersHorizontal,
  Smile,
  Terminal,
  Volume2,
  Webhook,
} from "lucide-react";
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
  loadAssistantPluginConfigs,
  saveAssistantPluginConfig,
  testAssistantPluginConfig,
  type DesktopAssistantPluginMap,
} from "../lib/assistant";
import {
  PocketBadge,
  PocketButton,
  PocketInput,
  PocketSelect,
  PocketSwitch,
  useToast,
} from "./PocketUI";

const SDK_ICON_MAP: Record<string, typeof Blocks> = {
  image: ImageIcon,
  film: Film,
  smile: Smile,
  "volume-2": Volume2,
  "git-fork": GitFork,
  "file-text": FileText,
  languages: Languages,
  rss: Rss,
  "calendar-clock": CalendarClock,
  terminal: Terminal,
  database: Database,
  globe: Globe,
  "folder-search": FolderSearch,
  "book-open": BookOpen,
  webhook: Webhook,
  blocks: Blocks,
};

interface PluginFormDraft {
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

export interface SdkPluginCenterSectionProps {
  plugins: DesktopAssistantPluginMap;
  pluginConfigs?: Record<string, AssistantPluginConfigView>;
  serverConnected: boolean;
  savingKey: string | null;
  queryWords: readonly string[];
  onTogglePlugin: (id: AssistantPluginId, next: boolean) => Promise<void> | void;
  /** Optional audience filter (`"all"` by default shows all 15 official plugins). */
  audienceFilter?: "all" | "assistant" | "shared";
  /** When true, only renders currently enabled official plugins (for the Installed tab). */
  enabledOnly?: boolean;
  /** Compact single-column mode for narrow inline drawers. */
  compact?: boolean;
  /** Optional plugin ID to auto-expand when jumped to from a quick chip. */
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
  audienceFilter = "all",
  enabledOnly = false,
  compact = false,
  initialExpandedId = null,
  testId = "sdk-plugin-center",
  emptyText,
}: SdkPluginCenterSectionProps) {
  const toast = useToast();
  const cardRefs = useRef<Record<string, HTMLElement | null>>({});
  const [expandedId, setExpandedId] = useState<string | null>(initialExpandedId);
  const [drafts, setDrafts] = useState<Record<string, PluginFormDraft>>({});
  const [busyPluginId, setBusyPluginId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, AssistantPluginHealth>>({});
  const [loadedConfigs, setLoadedConfigs] = useState<Record<string, AssistantPluginConfigView>>({});

  useEffect(() => {
    if (!initialExpandedId) return;
    const entry = getOfficialAssistantPluginMeta(initialExpandedId);
    if (!entry) return;
    setExpandedId(entry.id);
    // Drop any unedited stale draft so rendering always reflects freshly fetched effectiveConfigs.
    setDrafts((prev) => {
      if (!(entry.id in prev)) return prev;
      const next = { ...prev };
      delete next[entry.id];
      return next;
    });
    // DOM is already committed in useEffect; scroll directly to avoid throttled headless/background rAF.
    cardRefs.current[entry.id]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [initialExpandedId]);

  useEffect(() => {
    if (!serverConnected) return;
    let alive = true;
    void loadAssistantPluginConfigs()
      .then((res) => {
        if (!alive) return;
        const merged: Record<string, AssistantPluginConfigView> = {};
        const allIds = new Set([...Object.keys(res.configs), ...Object.keys(res.health)]);
        for (const id of allIds) {
          const base = res.configs[id] ?? { values: {}, secrets: {} };
          merged[id] = { ...base, ...(res.health[id] ? { health: res.health[id] } : {}) };
        }
        setLoadedConfigs(merged);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [serverConnected]);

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

  const openOrToggleForm = (entry: OfficialAssistantPluginCatalogEntry) => {
    if (expandedId === entry.id) {
      setExpandedId(null);
      return;
    }
    // Clear any prior draft so the form derives live saved values until the user edits a field.
    setDrafts((prev) => {
      if (!(entry.id in prev)) return prev;
      const next = { ...prev };
      delete next[entry.id];
      return next;
    });
    setExpandedId(entry.id);
  };

  const updateFieldValue = (pluginId: string, key: string, value: string | number | boolean) => {
    setDrafts((prev) => {
      const entry = getOfficialAssistantPluginMeta(pluginId);
      const cur = prev[pluginId] ?? (entry ? buildInitialDraft(entry, effectiveConfigs[pluginId]) : { values: {}, secrets: {}, clearSecrets: {} });
      return {
        ...prev,
        [pluginId]: {
          ...cur,
          values: { ...cur.values, [key]: value },
        },
      };
    });
  };

  const updateSecretValue = (pluginId: string, key: string, value: string) => {
    setDrafts((prev) => {
      const entry = getOfficialAssistantPluginMeta(pluginId);
      const cur = prev[pluginId] ?? (entry ? buildInitialDraft(entry, effectiveConfigs[pluginId]) : { values: {}, secrets: {}, clearSecrets: {} });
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
  };

  const handleSaveForm = async (entry: OfficialAssistantPluginCatalogEntry) => {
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
  };

  const handleClearSecret = async (entry: OfficialAssistantPluginCatalogEntry, fieldKey: string) => {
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
  };

  const handleTestConnection = async (entry: OfficialAssistantPluginCatalogEntry) => {
    const draft = drafts[entry.id] ?? buildInitialDraft(entry, effectiveConfigs[entry.id]);
    const values: Record<string, string | number | boolean> = {};
    const secrets: Record<string, string> = {};
    for (const field of entry.configFields ?? []) {
      if (field.type === "secret") {
        const raw = (draft.secrets[field.key] ?? "").trim();
        if (raw) secrets[field.key] = raw;
      } else {
        const raw = draft.values[field.key];
        if (raw !== undefined && raw !== "") values[field.key] = raw;
      }
    }
    setTestingId(entry.id);
    try {
      const res = await testAssistantPluginConfig(entry.id, { values, secrets });
      setTestResults((prev) => ({ ...prev, [entry.id]: res }));
      toast(res.ok ? `${entry.nameZh}：${res.message}` : `${entry.nameZh}：${res.message}`, !res.ok);
    } catch (err) {
      const msg = (err as Error).message || "测试连接失败";
      setTestResults((prev) => ({ ...prev, [entry.id]: { ok: false, state: "error", message: msg } }));
      toast(msg, true);
    } finally {
      setTestingId(null);
    }
  };

  if (filteredCatalog.length === 0) {
    if (!emptyText) return null;
    return (
      <div className="faint" data-testid={`${testId}-empty`} style={{ fontSize: "calc(12.5px * var(--ts, 1))", padding: "12px 2px" }}>
        {emptyText}
      </div>
    );
  }

  const displayGroups =
    audienceFilter === "shared"
      ? [
          {
            id: "shared-core",
            labelZh: "通用核心能力",
            summaryZh: "网页检索、终端协同、会话记忆、AI 浏览器与代码巡检",
            items: filteredCatalog,
          },
        ]
      : ASSISTANT_PLUGIN_CATEGORY_GROUPS.map((group) => ({
          ...group,
          items: filteredCatalog.filter((entry) => entry.group === group.id),
        })).filter((g) => g.items.length > 0);

  return (
    <div
      className={`sdk-plugin-center${compact ? " is-compact" : ""}`}
      data-testid={testId}
      data-audience-filter={audienceFilter}
    >
      {displayGroups.map((group) => {
        const items = group.items;
        return (
          <section
            key={group.id}
            className="sdk-plugin-group"
            data-testid={`sdk-plugin-group-${group.id}`}
          >
            <div className="sdk-plugin-group-head">
              <span className="sdk-plugin-group-title">
                {group.labelZh}（{items.length}）
              </span>
              <span className="sdk-plugin-group-sub">{group.summaryZh}</span>
            </div>
            <div className="sdk-plugin-grid">
              {items.map((entry) => {
                const Icon = SDK_ICON_MAP[entry.icon] ?? Blocks;
                const enabled = plugins[entry.id] === true;
                const savedCfg = effectiveConfigs[entry.id];
                const readiness = resolveAssistantPluginReadiness(entry, enabled, savedCfg, plugins);
                const hasFields = Boolean(entry.configFields && entry.configFields.length > 0);
                const isExpanded = expandedId === entry.id;
                const draft = drafts[entry.id] ?? buildInitialDraft(entry, savedCfg);
                const testResult = testResults[entry.id];
                const audienceLabel = entry.audience === "shared" ? "通用 · 助理与智能体" : "小羊专属";

                return (
                  <article
                    key={entry.id}
                    ref={(node) => {
                      cardRefs.current[entry.id] = node;
                    }}
                    className={`sdk-plugin-card${enabled ? " is-enabled" : ""}`}
                    data-testid={`sdk-plugin-card-${entry.id}`}
                    data-audience={entry.audience}
                  >
                    <div className="sdk-plugin-card-head">
                      <div className="sdk-plugin-card-ident">
                        <span
                          className={`sdk-plugin-icon-box${entry.audience === "shared" ? " is-shared" : " is-assistant"}`}
                          aria-hidden="true"
                        >
                          <Icon size={16} />
                        </span>
                        <div className="sdk-plugin-title-col">
                          <div className="sdk-plugin-title-row">
                            <span className="sdk-plugin-name">{entry.nameZh}</span>
                            <span className="sdk-plugin-ver mono">v{entry.version}</span>
                          </div>
                          <div className="sdk-plugin-badges">
                            <PocketBadge tone={readiness.tone}>{readiness.label}</PocketBadge>
                            <PocketBadge
                              tone={entry.audience === "shared" ? "sky" : "pink"}
                              className={`sdk-audience-badge is-${entry.audience}`}
                            >
                              {audienceLabel}
                            </PocketBadge>
                            {(entry.requires ?? []).map((depId) => {
                              const depMeta = getOfficialAssistantPluginMeta(depId);
                              return (
                                <PocketBadge
                                  key={depId}
                                  tone={plugins[depId as AssistantPluginId] === true ? "mint" : "lav"}
                                >
                                  <Link2 size={10} style={{ marginRight: 3 }} />
                                  联动 {depMeta?.nameZh ?? depId}
                                </PocketBadge>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                      <PocketSwitch
                        checked={enabled}
                        disabled={!serverConnected || savingKey === entry.id}
                        label={entry.nameZh}
                        data-testid={`sdk-plugin-switch-${entry.id}`}
                        onCheckedChange={(v) => void onTogglePlugin(entry.id, v)}
                      />
                    </div>

                    <div className="sdk-plugin-summary">{entry.summaryZh}</div>

                    <div className="sdk-plugin-card-foot">
                      <PocketButton
                        size="sm"
                        variant={isExpanded ? "soft" : "ghost"}
                        data-testid={`sdk-plugin-params-btn-${entry.id}`}
                        onClick={() => openOrToggleForm(entry)}
                      >
                        <SlidersHorizontal size={12} />
                        <span>{hasFields ? (isExpanded ? "收起参数" : "参数设置") : (isExpanded ? "收起详情" : "查看详情")}</span>
                        {isExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                      </PocketButton>
                      {hasFields ? (
                        <PocketButton
                          size="sm"
                          variant="ghost"
                          disabled={testingId === entry.id}
                          data-testid={`sdk-plugin-test-btn-${entry.id}`}
                          onClick={() => void handleTestConnection(entry)}
                        >
                          {testingId === entry.id ? "测试中…" : "测试连接"}
                        </PocketButton>
                      ) : null}
                    </div>

                    {isExpanded ? (
                      <div className="sdk-plugin-form" data-testid={`sdk-plugin-form-${entry.id}`}>
                        {hasFields ? (
                          <>
                            {(entry.configFields ?? []).map((field) => {
                              if (field.type === "select" && field.options) {
                                const val = String(draft.values[field.key] ?? field.defaultValue ?? field.options[0]?.value ?? "");
                                return (
                                  <div key={field.key} className="sdk-plugin-field">
                                    <span className="sdk-plugin-field-label">{field.label}</span>
                                    <PocketSelect
                                      size="sm"
                                      ariaLabel={field.label}
                                      value={val}
                                      options={field.options.map((opt) => ({ value: opt.value, label: opt.label }))}
                                      onValueChange={(nextVal) => updateFieldValue(entry.id, field.key, nextVal)}
                                    />
                                  </div>
                                );
                              }
                              if (field.type === "boolean") {
                                const checked = draft.values[field.key] === true;
                                return (
                                  <div key={field.key} className="sdk-plugin-field-inline">
                                    <span className="sdk-plugin-field-label">{field.label}</span>
                                    <PocketSwitch
                                      checked={checked}
                                      label={field.label}
                                      onCheckedChange={(nextBool) => updateFieldValue(entry.id, field.key, nextBool)}
                                    />
                                  </div>
                                );
                              }
                              if (field.type === "secret") {
                                const secretView = savedCfg?.secrets?.[field.key];
                                return (
                                  <div key={field.key} className="sdk-plugin-field">
                                    <div className="sdk-plugin-field-label">
                                      <span>{field.label}</span>
                                      {secretView?.set ? (
                                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                                          <PocketBadge tone="mint">
                                            已封存{secretView.hint ? ` · ••••${secretView.hint}` : ""}
                                          </PocketBadge>
                                          <PocketButton
                                            size="sm"
                                            variant="ghost"
                                            disabled={busyPluginId === entry.id}
                                            data-testid={`sdk-plugin-clear-secret-${entry.id}-${field.key}`}
                                            onClick={() => void handleClearSecret(entry, field.key)}
                                          >
                                            清除密钥
                                          </PocketButton>
                                        </span>
                                      ) : null}
                                    </div>
                                    <PocketInput
                                      type="password"
                                      autoComplete="off"
                                      value={draft.secrets[field.key] ?? ""}
                                      placeholder={secretView?.set ? "留空保持已封存密钥不变" : field.placeholder || "输入密钥"}
                                      data-testid={`sdk-plugin-input-${entry.id}-${field.key}`}
                                      onChange={(e) => updateSecretValue(entry.id, field.key, e.target.value)}
                                    />
                                  </div>
                                );
                              }
                              return (
                                <div key={field.key} className="sdk-plugin-field">
                                  <span className="sdk-plugin-field-label">{field.label}</span>
                                  <PocketInput
                                    type={field.type === "number" ? "number" : "text"}
                                    value={String(draft.values[field.key] ?? "")}
                                    placeholder={field.placeholder ?? ""}
                                    data-testid={`sdk-plugin-input-${entry.id}-${field.key}`}
                                    onChange={(e) => updateFieldValue(entry.id, field.key, e.target.value)}
                                  />
                                </div>
                              );
                            })}

                            {testResult ? (
                              <div
                                className={`sdk-plugin-test-banner ${
                                  testResult.ok ? "is-ok" : testResult.state === "needs_config" ? "is-warn" : "is-err"
                                }`}
                                data-testid={`sdk-plugin-test-result-${entry.id}`}
                              >
                                {testResult.message}
                              </div>
                            ) : null}

                            <div className="sdk-plugin-form-actions">
                              <PocketButton
                                size="sm"
                                variant="soft"
                                disabled={testingId === entry.id}
                                onClick={() => void handleTestConnection(entry)}
                              >
                                {testingId === entry.id ? "测试中…" : "测试连接"}
                              </PocketButton>
                              <PocketButton
                                size="sm"
                                variant="primary"
                                disabled={busyPluginId === entry.id}
                                data-testid={`sdk-plugin-save-btn-${entry.id}`}
                                onClick={() => void handleSaveForm(entry)}
                              >
                                {busyPluginId === entry.id ? "保存中…" : "保存参数"}
                              </PocketButton>
                            </div>
                          </>
                        ) : null}

                        <div className="sdk-plugin-expanded-meta" data-testid={`sdk-plugin-tools-meta-${entry.id}`}>
                          <div className="sdk-plugin-expanded-meta-head">
                            <span>可用能力接口（{entry.tools.length}）</span>
                            {entry.isSdkPlugin ? (
                              <PocketBadge tone="lav">SDK v1</PocketBadge>
                            ) : (
                              <PocketBadge tone="neutral">内置标准能力</PocketBadge>
                            )}
                          </div>
                          <div className="sdk-plugin-tools" aria-label="能力接口清单">
                            {entry.tools.map((tool) => (
                              <span key={tool} className="sdk-plugin-tool-chip">
                                {tool}
                              </span>
                            ))}
                          </div>
                        </div>
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
}
