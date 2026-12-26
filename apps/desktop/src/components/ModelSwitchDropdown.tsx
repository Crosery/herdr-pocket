import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronLeft, ChevronRight, Infinity as InfinityIcon, Search, SlidersHorizontal } from "lucide-react";
import { ModelBrandIcon } from "./ModelBrandIcon";
import {
  OMP_MODEL_ROLES,
  OMP_QUICK_ROLE_CHIPS,
  clampThinkingLevel,
  findModelOptionForModel,
  formatEffortLabel,
  formatUserModelDisplayName,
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
import { areEquivalentModelIds, formatModelSwitchReason, getRememberedModelEffort } from "../lib/modelSwitchStatus";
import { readCoalescer } from "../lib/relay";
import { isImeComposingKeyEvent, useImeKeyGuard } from "../lib/composerKeys";
import { overlayStore } from "./PocketUI";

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

/** Deterministic starlight specks inside the cosmic `∞ 持续` slider track. */
const COSMIC_STARS: ReadonlyArray<{ x: number; y: number; size: number; delay: number; dur: number }> = [
  { x: 8, y: 42, size: 3, delay: 0.0, dur: 2.8 },
  { x: 14, y: 66, size: 2, delay: 0.6, dur: 3.2 },
  { x: 19, y: 34, size: 2.5, delay: 1.1, dur: 2.5 },
  { x: 25, y: 58, size: 2, delay: 0.3, dur: 3.4 },
  { x: 31, y: 28, size: 1.8, delay: 1.5, dur: 2.9 },
  { x: 38, y: 62, size: 2.6, delay: 0.8, dur: 3.1 },
  { x: 44, y: 46, size: 2, delay: 1.9, dur: 2.7 },
  { x: 51, y: 72, size: 2.8, delay: 0.4, dur: 3.3 },
  { x: 56, y: 36, size: 2.2, delay: 1.3, dur: 2.6 },
  { x: 61, y: 64, size: 3.2, delay: 0.2, dur: 3.0 },
  { x: 66, y: 50, size: 2.4, delay: 1.6, dur: 2.8 },
  { x: 71, y: 74, size: 2.2, delay: 0.9, dur: 3.5 },
  { x: 76, y: 32, size: 2.8, delay: 1.2, dur: 2.9 },
  { x: 82, y: 58, size: 2.4, delay: 0.5, dur: 3.1 },
  { x: 86, y: 40, size: 1.8, delay: 1.7, dur: 2.6 },
  { x: 22, y: 74, size: 1.6, delay: 1.0, dur: 3.0 },
  { x: 48, y: 26, size: 1.8, delay: 0.7, dur: 2.7 },
  { x: 68, y: 24, size: 2.0, delay: 1.4, dur: 3.2 },
];

function formatSliderModelSubtitle(modelId?: string): string {
  const raw = (modelId || "").trim();
  if (!raw) return "切换模型";
  return formatUserModelDisplayName(raw, { fallback: "切换模型" });
}

export function EffortSliderControl({
  levels,
  currentLevel,
  disabled,
  compact = false,
  allowReselect = false,
  modelLabel,
  stopTestIdPrefix,
  onSelect,
  onOpenModels,
}: {
  levels: readonly string[];
  currentLevel?: string;
  disabled?: boolean;
  compact?: boolean;
  /** When true (e.g. clicking an effort stop on a browsed non-active harness), clicking the visually selected stop still fires `onSelect`. */
  allowReselect?: boolean;
  modelLabel?: string;
  stopTestIdPrefix?: string;
  onSelect: (lvl: string) => void;
  onOpenModels?: () => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [draggingIdx, setDraggingIdx] = useState<number | null>(null);
  const stepLevels = useMemo(
    () => levels.filter((l) => l.toLowerCase() !== "persistent"),
    [levels],
  );
  const hasPersistent = useMemo(
    () => levels.some((l) => l.toLowerCase() === "persistent"),
    [levels],
  );
  const normCurrent = (currentLevel || "").toLowerCase();
  const isPersistent = hasPersistent && normCurrent === "persistent" && draggingIdx === null;
  const rawActiveIdx = stepLevels.findIndex((l) => l.toLowerCase() === normCurrent);
  const committedIdx = rawActiveIdx >= 0 ? rawActiveIdx : Math.max(0, Math.min(stepLevels.length - 1, Math.floor(stepLevels.length / 2)));
  const displayIdx = draggingIdx ?? committedIdx;
  const activeLvl = isPersistent ? "persistent" : (stepLevels[displayIdx] ?? levels[0] ?? "");
  const stepCount = stepLevels.length;
  const thumbRatio = stepCount <= 1 ? 0.5 : displayIdx / (stepCount - 1);
  const insetPx = compact ? 14 : 16;
  const thumbLeftCss = `calc(${insetPx}px + (100% - ${insetPx * 2}px) * ${thumbRatio})`;
  const fillWidthCss = `min(100%, calc(${insetPx}px + (100% - ${insetPx * 2}px) * ${thumbRatio} + ${insetPx}px))`;

  const idxFromClientX = (clientX: number): number => {
    const el = trackRef.current;
    if (!el || stepCount <= 1) return 0;
    const rect = el.getBoundingClientRect();
    const usable = Math.max(1, rect.width - insetPx * 2);
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left - insetPx) / usable));
    return Math.round(ratio * (stepCount - 1));
  };

  const commitLevelIfChanged = (chosen: string | undefined) => {
    if (!chosen) return;
    if (!allowReselect && chosen.toLowerCase() === normCurrent) return;
    onSelect(chosen);
  };

  const handleTrackPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled || stepCount === 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const nextIdx = idxFromClientX(e.clientX);
    setDraggingIdx(nextIdx);
  };

  const handleTrackPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (draggingIdx === null || disabled) return;
    setDraggingIdx(idxFromClientX(e.clientX));
  };

  const handleTrackPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (draggingIdx === null) return;
    const finalIdx = idxFromClientX(e.clientX);
    setDraggingIdx(null);
    commitLevelIfChanged(stepLevels[finalIdx]);
  };

  const titleText = activeLvl ? formatEffortLabel(activeLvl, true) : "思考";

  return (
    <div className={`effort-slider-card${compact ? " is-compact" : ""}${isPersistent ? " is-persistent" : ""}`}>
      {!compact ? (
        <button
          type="button"
          className="effort-slider-head"
          data-testid="effort-slider-model-switch"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onOpenModels?.()}
        >
          <span className={`effort-slider-title${isPersistent ? " is-persistent" : ""}`}>
            {titleText}
          </span>
          <span className="effort-slider-sub mono truncate">
            <span>{formatSliderModelSubtitle(modelLabel)}</span>
            {onOpenModels ? <ChevronRight size={12} aria-hidden="true" /> : null}
          </span>
        </button>
      ) : (
        <div className="effort-slider-compact-head">
          <span className="effort-slider-compact-k">思考强度</span>
          <span className={`effort-slider-compact-v${isPersistent ? " is-persistent" : ""}`}>
            {titleText}
          </span>
        </div>
      )}

      <div className="effort-slider-controls">
        {isPersistent ? (
          <div
            ref={trackRef}
            className="effort-slider-track is-cosmic"
            role="slider"
            tabIndex={0}
            aria-label="思考强度滑条（当前持续模式）"
            aria-valuetext="持续"
            data-testid="effort-slider-track"
            onPointerDown={handleTrackPointerDown}
            onPointerMove={handleTrackPointerMove}
            onPointerUp={handleTrackPointerUp}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft" && stepLevels.length > 0) {
                e.preventDefault();
                onSelect(stepLevels[stepLevels.length - 1]!);
              }
            }}
          >
            <div className="effort-cosmic-stars" aria-hidden="true">
              {COSMIC_STARS.map((star, si) => (
                <span
                  key={si}
                  className="effort-cosmic-star"
                  style={{
                    left: `${star.x}%`,
                    top: `${star.y}%`,
                    width: star.size,
                    height: star.size,
                    animationDelay: `${star.delay}s`,
                    animationDuration: `${star.dur}s`,
                  }}
                />
              ))}
            </div>
            <span className="effort-slider-thumb is-cosmic-thumb" aria-hidden="true">
              <InfinityIcon size={15} />
            </span>
          </div>
        ) : (
          <>
            <div
              ref={trackRef}
              className="effort-slider-track"
              role="slider"
              tabIndex={0}
              aria-label="思考强度滑条"
              aria-valuemin={0}
              aria-valuemax={Math.max(0, stepCount - 1)}
              aria-valuenow={displayIdx}
              aria-valuetext={titleText}
              data-testid="effort-slider-track"
              onPointerDown={handleTrackPointerDown}
              onPointerMove={handleTrackPointerMove}
              onPointerUp={handleTrackPointerUp}
              onKeyDown={(e) => {
                if (disabled || stepCount === 0) return;
                if (e.key === "ArrowLeft" && displayIdx > 0) {
                  e.preventDefault();
                  onSelect(stepLevels[displayIdx - 1]!);
                } else if (e.key === "ArrowRight") {
                  e.preventDefault();
                  if (displayIdx < stepCount - 1) onSelect(stepLevels[displayIdx + 1]!);
                  else if (hasPersistent) onSelect("persistent");
                }
              }}
            >
              <div
                className="effort-slider-fill"
                style={{ width: fillWidthCss }}
              />
              <div className="effort-slider-dots" aria-hidden="true">
                {stepLevels.map((lvl, idx) => (
                  <button
                    key={lvl}
                    type="button"
                    tabIndex={-1}
                    className={`effort-slider-dot${idx <= displayIdx ? " is-passed" : ""}${idx === displayIdx ? " is-current" : ""}`}
                    title={formatEffortLabel(lvl)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!disabled) commitLevelIfChanged(lvl);
                    }}
                  />
                ))}
              </div>
              <span
                className="effort-slider-thumb"
                style={{ left: thumbLeftCss }}
                aria-hidden="true"
              />
            </div>

            {hasPersistent ? (
              <button
                type="button"
                disabled={disabled}
                className="effort-persistent-orb"
                data-testid="effort-persistent-orb"
                aria-label="切换到持续思考模式"
                title="持续模式（∞）"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => commitLevelIfChanged("persistent")}
              >
                <InfinityIcon size={15} />
              </button>
            ) : null}
          </>
        )}
      </div>

      {!isPersistent && stepLevels.length > 1 ? (
        <div className="effort-slider-stops" role="group" aria-label="思考等级刻度">
          {stepLevels.map((lvl, idx) => {
            const on = idx === displayIdx;
            return (
              <button
                key={lvl}
                type="button"
                disabled={disabled}
                data-testid={stopTestIdPrefix ? `${stopTestIdPrefix}-${lvl || "default"}` : undefined}
                className={`effort-slider-stop${on ? " is-active" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => commitLevelIfChanged(lvl)}
              >
                {formatEffortLabel(lvl, true)}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

type DropdownEntry =
  | { kind: "model"; model: AgentModelOption }
  | { kind: "custom"; id: string };

interface PopCoords {
  left: number;
  bottom: number;
  width: number;
  maxHeight: number;
}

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
  const [dataState, setDataState] = useState<{ key: string; res: AgentModelsResult } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const [viewMode, setViewMode] = useState<"model" | "thinking">(mode);
  const [ompTab, setOmpTab] = useState<"session" | "roles">(initialOmpTab);
  const [editingRole, setEditingRole] = useState<OmpModelRole | null>(null);
  const [roleNotice, setRoleNotice] = useState<string | null>(null);
  const [fetchRev, setFetchRev] = useState(0);
  const [coords, setCoords] = useState<PopCoords>({
    left: 24,
    bottom: 84,
    width: mode === "thinking" ? 268 : isOmp ? 364 : 340,
    maxHeight: 320,
  });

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
    setDataState((prev) => (prev?.key === binding ? prev : { key: binding, res: seeded }));
    readCoalescer.clearMethod(agent.deviceId, "agent.models");

    let alive = true;
    let sawRpcError = false;
    setLoading(true);
    fetchAgentModelsWithFallback(agent, peers, {
      force: fetchRev > 0,
      hasReasoningEvents,
      onUpdate: (updated) => {
        if (!alive) return;
        setError(null);
        setDataState({ key: binding, res: updated });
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
        setDataState({ key: binding, res });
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
    if (!open) return;
    const measure = () => {
      const targetWidth = viewMode === "thinking" ? 268 : isOmp ? 364 : 340;
      const anchor = anchorRef.current ?? fallbackAnchorRef?.current ?? null;
      if (!anchor) {
        setCoords({
          left: 24,
          bottom: 84,
          width: Math.min(targetWidth, Math.max(200, window.innerWidth - 24)),
          maxHeight: 320,
        });
        return;
      }
      const rect = anchor.getBoundingClientRect();
      const width = Math.min(targetWidth, Math.max(200, window.innerWidth - 24));
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
      const bottom = window.innerHeight - rect.top + 6;
      const maxHeight = Math.max(120, Math.min(380, rect.top - 18));
      setCoords({ left, bottom, width, maxHeight });
    };
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [open, viewMode, isOmp, anchorRef, fallbackAnchorRef]);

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
  const thinkingLevels = useMemo(() => {
    if (agent.isShell) return [];
    if (data) {
      return resolveThinkingLevelsForModel(
        {
          ...data,
          currentThinking: areEquivalentModelIds(currentModel, data.currentModel) ? currentThinkingHint || data.currentThinking : data.currentThinking,
          harness: data.harness || agent.harness,
          models: Array.isArray(data.models) ? data.models : [],
          hasReasoningEvents,
        },
        currentModel,
      );
    }
    return inferred.thinkingLevels ?? [];
  }, [agent.isShell, agent.harness, data, currentModel, currentThinkingHint, hasReasoningEvents, inferred.thinkingLevels]);
  const currentThinking =
    thinkingLevels.length === 0
      ? ""
      : (
          clampThinkingLevel(
            thinkingLevels,
            currentThinkingHint ||
              (areEquivalentModelIds(data?.currentModel, currentModel) ? data?.currentThinking : undefined) ||
              getRememberedModelEffort(currentModel, thinkingLevels) ||
              inferred.currentThinking,
          ) ?? ""
        ).toLowerCase();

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
    if (currentThinking && clean.toLowerCase() === currentThinking.toLowerCase()) {
      // Strict idempotent no-op when re-selecting the active thinking level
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
      return base ? { key: binding, res: { ...base, modelRoles: nextRoles } } : prev;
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
          return base ? { key: binding, res: { ...base, modelRoles: res.modelRoles } } : prev;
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
          left: coords.left,
          bottom: coords.bottom,
          width: coords.width,
          maxHeight: coords.maxHeight,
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
        left: coords.left,
        bottom: coords.bottom,
        width: coords.width,
        maxHeight: coords.maxHeight,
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
            disabled={data?.canSwitch === false}
            onSelect={(lvl) => commitThinking(lvl)}
          />
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
