import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronLeft, ChevronRight, Search, SlidersHorizontal } from "lucide-react";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { EffortSliderControl } from "./EffortSliderControl";
import {
  OMP_MODEL_ROLES,
  OMP_QUICK_ROLE_CHIPS,
  clampThinkingLevel,
  findModelOptionForModel,
  inferAgentModelAndThinking,
  normalizeSwitchHarness,
  resolveEffectiveModelId,
  resolveThinkingLevelsForModel,
  sanitizePlausibleModelId,
  stripModelEffortSuffix,
  type Agent,
  type AgentModelOption,
  type AgentModelsResult,
  type OmpModelRole,
} from "@herdr-pocket/protocol";
import {
  collectPeerModels,
  fetchAgentModelsWithFallback,
  getInitialAgentModelsSeed,
  invalidateModelCatalogCache,
  modelCatalogBinding,
  patchCachedAgentModelMeta,
  updateAgentRoleModel,
} from "../lib/modelCatalogClient";
import { areEquivalentModelIds, formatModelSwitchReason } from "../lib/modelSwitchStatus";
import { readCoalescer } from "../lib/relay";
import { isImeComposingKeyEvent, useImeKeyGuard } from "../lib/composerKeys";
import { computeModelSwitchCoords, type ModelSwitchCoords } from "../lib/popoverLayout";
import { overlayStore } from "./PocketUI";

export { EffortSliderControl } from "./EffortSliderControl";

function fmtContext(tokens?: number): string {
  if (!tokens || !Number.isFinite(tokens)) return "";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  return `${Math.round(tokens / 1_000)}k`;
}

const OMP_ROLE_DESCRIPTIONS: Record<OmpModelRole, string> = {
  default: "主模型",
  smol: "轻量快速",
  slow: "深度慢想",
  plan: "架构规划",
  commit: "提交摘要",
};

type DropdownEntry =
  | { kind: "model"; model: AgentModelOption }
  | { kind: "custom"; id: string };

export interface ModelSwitchDropdownProps {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  mode?: "model" | "thinking";
  agent: Agent;
  anchorRef: RefObject<HTMLElement | null>;
  fallbackAnchorRef?: RefObject<HTMLElement | null>;
  currentModelHint?: string;
  currentThinkingHint?: string;
  hasReasoningEvents?: boolean;
  initialOmpTab?: "session" | "roles";
  onSelectModel: (modelId: string) => void;
  onSelectThinking?: (thinkingLevel: string, effortModelId?: string) => void;
  onSelectRoleModel?: (slot: OmpModelRole, modelId: string) => void;
  onLoaded?: (res: AgentModelsResult) => void;
}

/** Anchored compact dropdown menu for switching an agent's model, thinking effort, or OMP role models. */
export function ModelSwitchDropdown({
  open,
  onOpenChange,
  mode = "model",
  agent,
  anchorRef,
  fallbackAnchorRef,
  currentModelHint,
  currentThinkingHint,
  hasReasoningEvents,
  initialOmpTab = "session",
  onSelectModel,
  onSelectThinking,
  onSelectRoleModel,
  onLoaded,
}: ModelSwitchDropdownProps) {
  const isOmp = !agent.isShell && normalizeSwitchHarness(agent.harness) === "omp";
  const [dataState, setDataState] = useState<{ key: string; res: AgentModelsResult; fresh: boolean } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const [viewMode, setViewMode] = useState<"model" | "thinking">(mode);
  const [ompTab, setOmpTab] = useState<"session" | "roles">(initialOmpTab);
  const [editingRole, setEditingRole] = useState<OmpModelRole | null>(null);
  const [roleNotice, setRoleNotice] = useState<string | null>(null);
  const [fetchRev, setFetchRev] = useState(0);
  const [coords, setCoords] = useState<ModelSwitchCoords | null>(null);
  const targetWidth = viewMode === "thinking" ? 268 : isOmp ? 364 : 340;

  const binding = modelCatalogBinding(agent);
  const seededFallback = useMemo(
    () => (open ? getInitialAgentModelsSeed(agent, collectPeerModels(agent), { hasReasoningEvents }) : null),
    [open, binding, agent.key, agent.harness, agent.model, agent.isShell, agent.source, hasReasoningEvents],
  );
  const data = (dataState?.key === binding ? dataState.res : null) ?? seededFallback;

  const popRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchIme = useImeKeyGuard();

  useEffect(() => {
    if (!open) return;
    overlayStore.set((p) => ({ open: p.open + 1 }));
    return () => overlayStore.set((p) => ({ open: Math.max(0, p.open - 1) }));
  }, [open]);

  // Reset search/tab/role state ONLY when opening, switching agent, or switching mode — never on background model updates.
  useEffect(() => {
    if (!open) return;
    setViewMode(mode);
    setQuery("");
    setActiveIdx(0);
    setError(null);
    setRoleNotice(null);
    setOmpTab(initialOmpTab);
    setEditingRole(null);
    const raf = requestAnimationFrame(() => {
      if (mode === "model" && (!isOmp || initialOmpTab === "session")) {
        inputRef.current?.focus();
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [open, agent.key, mode, initialOmpTab, isOmp]);

  // Refresh catalog cleanly on open, binding change, or explicit retry without wiping active search input.
  useEffect(() => {
    if (!open) return;
    const peers = collectPeerModels(agent);
    const seeded = getInitialAgentModelsSeed(agent, peers, { hasReasoningEvents });
    setDataState((prev) => (prev?.key === binding ? { ...prev, fresh: false } : { key: binding, res: seeded, fresh: false }));
    invalidateModelCatalogCache(agent.key);
    readCoalescer.clearMethod(agent.deviceId, "agent.models");

    let alive = true;
    let sawRpcError = false;
    setLoading(true);
    fetchAgentModelsWithFallback(agent, peers, {
      force: true,
      hasReasoningEvents,
      onUpdate: (updated) => {
        if (!alive) return;
        setError(null);
        setDataState({ key: binding, res: updated, fresh: true });
        onLoaded?.(updated);
      },
      onRpcError: (err) => {
        if (!alive) return;
        sawRpcError = true;
        setError(formatModelSwitchReason((err as Error)?.message) || "拉取模型列表失败");
      },
    })
      .then((res) => {
        if (!alive) return;
        if (!sawRpcError) setError(null);
        setDataState({ key: binding, res, fresh: true });
        onLoaded?.(res);
      })
      .catch((err) => {
        if (alive) setError(formatModelSwitchReason((err as Error)?.message) || "拉取模型列表失败");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => { alive = false; };
  }, [open, binding, agent.deviceId, agent.key, agent.harness, agent.sessionKey, hasReasoningEvents, fetchRev]);

  const retryCatalogFetch = () => {
    invalidateModelCatalogCache(agent.key);
    readCoalescer.clearMethod(agent.deviceId, "agent.models");
    setError(null);
    setFetchRev((n) => n + 1);
  };

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return;
    }
    const measure = () => {
      setCoords((prev) =>
        computeModelSwitchCoords(
          anchorRef.current?.getBoundingClientRect(),
          fallbackAnchorRef?.current?.getBoundingClientRect(),
          targetWidth,
          undefined,
          prev,
        ),
      );
    };
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [open, targetWidth, anchorRef, fallbackAnchorRef]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popRef.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      onOpenChange(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposingKeyEvent(e, searchIme.gateRef.current)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (editingRole) {
          setEditingRole(null);
          setQuery("");
        } else {
          onOpenChange(false);
        }
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, onOpenChange, anchorRef, editingRole]);

  const inferred = useMemo(
    () =>
      agent.isShell
        ? {}
        : inferAgentModelAndThinking(
            agent.harness,
            sanitizePlausibleModelId(currentModelHint) ?? sanitizePlausibleModelId(agent.model),
            { hasReasoningEvents },
          ),
    [agent.isShell, agent.harness, currentModelHint, agent.model, hasReasoningEvents],
  );
  const currentModel = resolveEffectiveModelId({
    overrideModel: currentModelHint,
    fetchedModel: data?.currentModel,
    agentModel: inferred.currentModel || agent.model,
  });
  const resolvedLookupModel =
    isOmp && currentModel?.startsWith("@")
      ? stripModelEffortSuffix(data?.modelRoles?.[currentModel.slice(1).toLowerCase()] ?? currentModel)
      : currentModel;

  const currentModelOpt = useMemo(
    () =>
      findModelOptionForModel(data?.models, resolvedLookupModel, {
        harness: agent.harness,
        modelRoles: data?.modelRoles,
      }),
    [data?.models, data?.modelRoles, agent.harness, resolvedLookupModel],
  );
  const freshLoaded = Boolean(dataState?.key === binding && dataState.fresh);
  const fetchedThinking =
    data && (!currentModel || areEquivalentModelIds(data.currentModel, currentModel))
      ? data.currentThinking
      : undefined;
  const thinkingLevels = useMemo(() => {
    if (agent.isShell) return [];
    if (data) {
      return resolveThinkingLevelsForModel(
        {
          ...data,
          currentThinking: freshLoaded ? fetchedThinking : (fetchedThinking || (areEquivalentModelIds(currentModel, data.currentModel) ? currentThinkingHint : undefined)),
          harness: data.harness || agent.harness,
          models: Array.isArray(data.models) ? data.models : [],
          hasReasoningEvents,
        },
        currentModel,
      );
    }
    return inferred.thinkingLevels ?? [];
  }, [agent.isShell, agent.harness, data, currentModel, fetchedThinking, freshLoaded, currentThinkingHint, hasReasoningEvents, inferred.thinkingLevels]);
  const currentThinking =
    thinkingLevels.length === 0
      ? ""
      : (
          clampThinkingLevel(
            thinkingLevels,
            freshLoaded
              ? (fetchedThinking || inferred.currentThinking)
              : (fetchedThinking || currentThinkingHint || inferred.currentThinking),
          ) ?? ""
        ).toLowerCase();
  const allowThinkingReselect = !freshLoaded || Boolean(data?.stale) || !currentThinking;

  const filtered = useMemo(() => {
    const list = data?.models ?? [];
    const q = query.trim().toLowerCase();
    if (q) {
      return list.filter(
        (m) =>
          m.id.toLowerCase().includes(q) ||
          m.label.toLowerCase().includes(q) ||
          (m.provider?.toLowerCase().includes(q) ?? false),
      );
    }
    // Deduplicate redundant `-low`/`-high`/`-xhigh` effort-suffixed duplicates when the slider handles effort
    const seenBase = new Map<string, AgentModelOption>();
    const out: AgentModelOption[] = [];
    for (const m of list) {
      const base = stripModelEffortSuffix(m.id).toLowerCase();
      const hasEffortVariants = Boolean(m.effortModelMap && Object.keys(m.effortModelMap).length > 1);
      const existing = seenBase.get(base);
      if (!existing) {
        seenBase.set(base, m);
        out.push(m);
      } else if (hasEffortVariants && !(existing.effortModelMap && Object.keys(existing.effortModelMap).length > 1)) {
        const idx = out.indexOf(existing);
        if (idx >= 0) out[idx] = m;
        seenBase.set(base, m);
      }
    }
    return out;
  }, [data?.models, query]);

  const trimmedQuery = query.trim();
  const hasExactMatch = trimmedQuery ? filtered.some((m) => m.id.toLowerCase() === trimmedQuery.toLowerCase()) : false;
  const canCustom = Boolean(trimmedQuery && !hasExactMatch && data?.canSwitch !== false);

  const entries = useMemo<DropdownEntry[]>(() => {
    const out: DropdownEntry[] = filtered.map((model) => ({ kind: "model", model }));
    if (canCustom) out.push({ kind: "custom", id: trimmedQuery });
    return out;
  }, [filtered, canCustom, trimmedQuery]);

  const effectiveIdx = entries.length > 0 ? Math.min(activeIdx, entries.length - 1) : 0;

  useEffect(() => {
    if (!open || mode !== "model" || entries.length === 0) return;
    if (isOmp && ompTab === "roles" && !editingRole) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-model-idx="${effectiveIdx}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [open, mode, effectiveIdx, entries.length, isOmp, ompTab, editingRole]);

  if (!open) return null;

  const effectiveCoords =
    coords ??
    computeModelSwitchCoords(
      typeof window !== "undefined" ? anchorRef.current?.getBoundingClientRect() : null,
      typeof window !== "undefined" ? fallbackAnchorRef?.current?.getBoundingClientRect() : null,
      targetWidth,
    );

  const commitModel = (id: string) => {
    const clean = id.trim();
    if (!clean) return;
    const curRaw = (resolvedLookupModel || currentModel || "").trim();
    if (curRaw && !clean.startsWith("@") && (clean.toLowerCase() === curRaw.toLowerCase() || (thinkingLevels.length > 0 && areEquivalentModelIds(clean, curRaw)))) {
      onOpenChange(false);
      return;
    }
    onSelectModel(clean);
    onOpenChange(false);
  };

  const commitThinking = (lvl: string) => {
    const clean = lvl.trim();
    if (!clean || !onSelectThinking) return;
    if (!allowThinkingReselect && currentThinking && clean.toLowerCase() === currentThinking.toLowerCase()) {
      // Strict idempotent no-op when live terminal state is confirmed to already match
      onOpenChange(false);
      return;
    }
    const effortModel = currentModelOpt?.effortModelMap?.[clean.toLowerCase()];
    onSelectThinking(clean, effortModel);
    onOpenChange(false);
  };

  const commitRoleModel = async (slot: OmpModelRole, modelId: string) => {
    const clean = modelId.trim();
    if (!clean) return;
    const nextRoles = { ...(data?.modelRoles ?? {}), [slot]: clean };
    setError(null);
    setDataState((prev) => {
      const base = (prev?.key === binding ? prev.res : null) ?? data;
      return base ? { key: binding, res: { ...base, modelRoles: nextRoles }, fresh: prev?.fresh ?? false } : prev;
    });
    patchCachedAgentModelMeta(agent.key, { modelRoles: nextRoles }, binding);
    setEditingRole(null);
    setQuery("");
    setActiveIdx(0);
    setRoleNotice(`已设置 ${slot} 角色 -> ${clean}`);
    if (onSelectRoleModel) {
      onSelectRoleModel(slot, clean);
      return;
    }
    try {
      const res = await updateAgentRoleModel(agent, slot, clean);
      if (res.modelRoles) {
        setDataState((prev) => {
          const base = (prev?.key === binding ? prev.res : null) ?? data;
          return base ? { key: binding, res: { ...base, modelRoles: res.modelRoles }, fresh: prev?.fresh ?? true } : prev;
        });
      }
    } catch (err) {
      setError((err as Error).message || `更新角色 ${slot} 失败`);
    }
  };

  if (viewMode === "thinking") {
    return createPortal(
      <div
        ref={popRef}
        className="model-pop is-effort-slider"
        role="dialog"
        aria-label="切换思考等级"
        style={{
          position: "fixed",
          left: effectiveCoords.left,
          bottom: effectiveCoords.bottom,
          width: effectiveCoords.width,
          minWidth: effectiveCoords.width,
          maxHeight: effectiveCoords.maxHeight,
          transformOrigin: "bottom left",
          zIndex: 2200,
        }}
      >
        {data && data.canSwitch === false ? (
          <div className="model-pop-note">{data.reason || "当前会话不支持切换思考等级"}</div>
        ) : null}
        {error ? (
          <div className="model-pop-error" role="alert">
            <span className="truncate">{error}</span>
            <button type="button" className="model-pop-retry-btn" data-testid="model-pop-retry-btn" onMouseDown={(e) => e.preventDefault()} onClick={retryCatalogFetch}>重试</button>
          </div>
        ) : null}
        {loading && !data && thinkingLevels.length === 0 ? (
          <div className="usage-empty">正在读取思考等级…</div>
        ) : thinkingLevels.length === 0 ? (
          <div className="usage-empty">当前模型未提供思考等级切换</div>
        ) : (
          <EffortSliderControl
            levels={thinkingLevels}
            currentLevel={currentThinking}
            allowReselect={allowThinkingReselect}
            disabled={data?.canSwitch === false}
            modelLabel={currentModel}
            onSelect={(lvl) => commitThinking(lvl)}
            onOpenModels={() => {
              setViewMode("model");
              requestAnimationFrame(() => inputRef.current?.focus());
            }}
          />
        )}
      </div>,
      document.body,
    );
  }

  const showRoleOverview = isOmp && ompTab === "roles" && editingRole === null;
  const roleTargetModel = editingRole ? data?.modelRoles?.[editingRole] : undefined;

  return createPortal(
    <div
      ref={popRef}
      className="model-pop"
      role="dialog"
      aria-label={isOmp && ompTab === "roles" ? "OMP 角色模型设置" : "切换模型"}
      style={{
        position: "fixed",
        left: effectiveCoords.left,
        bottom: effectiveCoords.bottom,
        width: effectiveCoords.width,
        minWidth: effectiveCoords.width,
        maxHeight: effectiveCoords.maxHeight,
        transformOrigin: "bottom left",
        zIndex: 2200,
      }}
    >
      {isOmp ? (
        <div style={{ padding: "6px 8px", borderBottom: "1px solid var(--divider)", background: "var(--surface-2)", display: "flex", alignItems: "center", gap: 6 }}>
          <div className="segmented" role="tablist" aria-label="OMP 模型模式" style={{ width: "100%", display: "flex" }}>
            <button
              type="button" role="tab" aria-selected={ompTab === "session"} className={ompTab === "session" ? "active" : ""}
              style={{ flex: 1, minWidth: 0, padding: "4px 8px", fontSize: "calc(11.5px * var(--ts, 1))", display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 5 }}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => { setOmpTab("session"); setEditingRole(null); setQuery(""); setActiveIdx(0); requestAnimationFrame(() => inputRef.current?.focus()); }}
            >
              <ModelBrandIcon model={resolvedLookupModel} provider={agent.harness} size={13} />
              <span className="truncate">会话模型 (/switch)</span>
            </button>
            <button
              type="button" role="tab" aria-selected={ompTab === "roles"} className={ompTab === "roles" ? "active" : ""}
              style={{ flex: 1, minWidth: 0, padding: "4px 8px", fontSize: "calc(11.5px * var(--ts, 1))", display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 5 }}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => { setOmpTab("roles"); setEditingRole(null); setQuery(""); setActiveIdx(0); }}
            >
              <SlidersHorizontal size={12} />
              <span className="truncate">角色模型 (/model)</span>
            </button>
          </div>
        </div>
      ) : null}

      {isOmp && ompTab === "roles" && editingRole !== null ? (
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 10px", borderBottom: "1px solid var(--divider)", background: "var(--surface)" }}>
          <button
            type="button" className="model-effort-chip" style={{ display: "inline-flex", alignItems: "center", gap: 3, flexShrink: 0 }}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => { setEditingRole(null); setQuery(""); setActiveIdx(0); }}
          >
            <ChevronLeft size={12} /><span>返回</span>
          </button>
          <span className="truncate" style={{ flex: 1, minWidth: 0, fontSize: "calc(11.5px * var(--ts, 1))", fontWeight: 700, color: "var(--accent-text)" }}>
            设置 {editingRole} ({OMP_ROLE_DESCRIPTIONS[editingRole]})
          </span>
        </div>
      ) : null}

      {!showRoleOverview ? (
        <div className="model-pop-search">
          <Search size={13} className="model-pop-search-ic" />
          <input
            ref={inputRef}
            type="text"
            className="model-pop-input mono"
            value={query}
            placeholder={
              editingRole
                ? `筛选或输入 ${editingRole} 角色模型 ID…`
                : "筛选或输入模型 ID…"
            }
            aria-label={editingRole ? `筛选或输入 ${editingRole} 角色模型 ID` : "筛选或输入模型 ID"}
            disabled={data?.canSwitch === false}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
            {...searchIme.compositionProps}
            onKeyDown={(e) => {
              if (searchIme.isBlocked(e)) return;
              if (e.key === "ArrowDown" && entries.length > 0) {
                e.preventDefault();
                setActiveIdx((i) => (i + 1) % entries.length);
              } else if (e.key === "ArrowUp" && entries.length > 0) {
                e.preventDefault();
                setActiveIdx((i) => (i - 1 + entries.length) % entries.length);
              } else if (e.key === "Enter" && data?.canSwitch !== false) {
                e.preventDefault();
                const chosen = entries[effectiveIdx];
                const targetId = chosen
                  ? chosen.kind === "model"
                    ? chosen.model.id
                    : chosen.id
                  : trimmedQuery;
                if (!targetId) return;
                if (editingRole) {
                  void commitRoleModel(editingRole, targetId);
                } else {
                  commitModel(targetId);
                }
              }
            }}
          />
          {loading ? (
            <span className="model-pop-badge" style={{ flexShrink: 0 }}>
              同步中
            </span>
          ) : null}
        </div>
      ) : null}

      {isOmp && ompTab === "session" && data?.canSwitch !== false ? (
        <div className="model-effort-bar" role="group" aria-label="OMP 角色快捷切换">
          <span className="model-effort-label">角色</span>
          <div className="model-effort-pills">
            {OMP_QUICK_ROLE_CHIPS.map((slot) => {
              const assigned = data?.modelRoles?.[slot];
              const isRoleActive = Boolean(assigned && resolvedLookupModel && areEquivalentModelIds(assigned, resolvedLookupModel));
              return (
                <button
                  key={slot}
                  type="button"
                  className={`model-effort-chip mono${isRoleActive ? " on" : ""}`}
                  title={assigned ? `/switch @${slot} -> ${assigned}` : `/switch @${slot}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => commitModel(`@${slot}`)}
                >
                  @{slot}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {data && !data.canSwitch ? (
        <div className="model-pop-note">{data.reason || "当前会话不支持直接切换模型"}</div>
      ) : null}
      {roleNotice && ompTab === "roles" && !editingRole ? (
        <div className="model-pop-note">{roleNotice}</div>
      ) : null}
      {error ? (
        <div className="model-pop-error" role="alert">
          <span className="truncate">{error}</span>
          <button type="button" className="model-pop-retry-btn" data-testid="model-pop-retry-btn" onMouseDown={(e) => e.preventDefault()} onClick={retryCatalogFetch}>重试</button>
        </div>
      ) : null}

      <div
        ref={listRef}
        className="model-pop-list"
        role="listbox"
        aria-label={showRoleOverview ? "OMP 角色模型列表" : "可选模型列表"}
      >
        {showRoleOverview ? (
          OMP_MODEL_ROLES.map((slot) => {
            const assigned = data?.modelRoles?.[slot];
            return (
              <button
                key={slot}
                type="button"
                role="option"
                aria-selected={false}
                disabled={data?.canSwitch === false}
                className="model-pop-item"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setEditingRole(slot);
                  setQuery("");
                  setActiveIdx(0);
                  setRoleNotice(null);
                  requestAnimationFrame(() => inputRef.current?.focus());
                }}
              >
                {assigned ? (
                  <ModelBrandIcon model={assigned} size={14} className="model-pop-ic" />
                ) : (
                  <SlidersHorizontal size={13} className="model-pop-ic" />
                )}
                <span
                  style={{
                    flex: 1,
                    minWidth: 0,
                    display: "flex",
                    flexDirection: "column",
                    gap: 1,
                  }}
                >
                  <span
                    className="truncate"
                    style={{
                      fontSize: "calc(12px * var(--ts, 1))",
                      fontWeight: 700,
                      color: "var(--ink)",
                    }}
                  >
                    {slot} ({OMP_ROLE_DESCRIPTIONS[slot]})
                  </span>
                  <span
                    className="mono truncate"
                    title={assigned || "未设置"}
                    style={{
                      fontSize: "calc(11px * var(--ts, 1))",
                      color: assigned ? "var(--accent-text)" : "var(--faint)",
                    }}
                  >
                    {assigned || "还没选，点此选择"}
                  </span>
                </span>
                <span className="model-pop-meta">
                  <span className="model-pop-badge">分配</span>
                  <ChevronRight size={13} className="model-pop-ic" />
                </span>
              </button>
            );
          })
        ) : loading && !data && entries.length === 0 ? (
          <div className="usage-empty">正在读取可用模型…</div>
        ) : entries.length === 0 ? (
          <div className="usage-empty">
            {data?.canSwitch === false ? "没有找到匹配的模型" : "输入模型 ID 按回车即可设置"}
          </div>
        ) : (
          entries.map((entry, idx) => {
            const isHi = idx === effectiveIdx;
            if (entry.kind === "custom") {
              return (
                <button
                  key={`custom-${entry.id}`}
                  type="button"
                  role="option"
                  aria-selected={isHi}
                  data-model-idx={idx}
                  disabled={data?.canSwitch === false}
                  className={`model-pop-item${isHi ? " on" : ""}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={() => {
                    if (editingRole) void commitRoleModel(editingRole, entry.id);
                    else commitModel(entry.id);
                  }}
                >
                <ModelBrandIcon model={entry.id} size={14} className="model-pop-ic" />
                <span className="model-pop-id mono truncate">
                  {editingRole ? `设为 ${editingRole}: ${entry.id}` : `切换到 ${entry.id}`}
                </span>
                  <span className="model-pop-meta">
                    <span className="model-pop-badge">自定义</span>
                  </span>
                </button>
              );
            }
            const m = entry.model;
            const isCurrent = editingRole
              ? areEquivalentModelIds(m.id, roleTargetModel)
              : areEquivalentModelIds(m.id, resolvedLookupModel);
            const ctxText = fmtContext(m.contextWindow);
            return (
              <button
                key={m.id}
                type="button"
                role="option"
                aria-selected={isHi}
                data-model-idx={idx}
                disabled={data?.canSwitch === false}
                className={`model-pop-item${isHi ? " on" : ""}${isCurrent ? " current" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => {
                  if (editingRole) void commitRoleModel(editingRole, m.id);
                  else commitModel(m.id);
                }}
              >
                <ModelBrandIcon model={m.id} provider={m.provider} label={m.label} size={14} className="model-pop-ic" />
                <span
                  className="model-pop-id mono truncate"
                  title={m.label && m.label !== m.id ? `${m.id} · ${m.label}` : m.id}
                >
                  {m.id}
                </span>
                <span className="model-pop-meta">
                  {ctxText ? <span className="model-pop-badge mono">{ctxText}</span> : null}
                  {m.reasoning ? <span className="model-pop-badge">思考</span> : null}
                  {isCurrent ? <Check size={13} className="model-pop-check" /> : null}
                </span>
              </button>
            );
          })
        )}
      </div>
      {viewMode === "model" && !editingRole && thinkingLevels.length > 0 && onSelectThinking ? (
        <div className="model-pop-effort-bar" data-testid="model-pop-effort-bar">
          <EffortSliderControl
            compact
            levels={thinkingLevels}
            currentLevel={currentThinking}
            allowReselect={allowThinkingReselect}
            disabled={data?.canSwitch === false}
            onSelect={(lvl) => commitThinking(lvl)}
          />
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
