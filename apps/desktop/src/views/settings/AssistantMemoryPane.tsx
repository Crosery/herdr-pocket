import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  GitBranch,
  History,
  Link2,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import {
  ASSISTANT_MEMORY_LIMITS,
  type AssistantMemoryEdge,
  type AssistantMemoryEdgeRelation,
  type AssistantMemoryNode,
  type AssistantMemorySearchHit,
  type AssistantMemoryTemporalKind,
  type AssistantMemoryValidity,
} from "@herdr-pocket/protocol";
import {
  PocketBadge,
  PocketButton,
  PocketIconButton,
  PocketInput,
  PocketModal,
  PocketSelect,
  PocketSwitch,
  PocketTextarea,
  useToast,
} from "../../components/PocketUI";
import {
  acquireAssistantMemoryWatch,
  assistantMemoryStore,
  clearAssistantMemorySearch,
  createAssistantMemory,
  createAssistantMemoryEdge,
  deleteAssistantMemory,
  deleteAssistantMemoryEdge,
  loadAssistantMemories,
  searchAssistantMemories,
  updateAssistantMemory,
} from "../../lib/assistant";
import {
  AUTHORITY_LABELS,
  AUTHORITY_TONES,
  EDGE_ORIGIN_LABELS,
  EDGE_RELATION_LABELS,
  EDGE_RELATION_OPTIONS,
  LAYOUT_PINNED_HALO_OFFSET,
  MEMORY_CATEGORY_PRESETS,
  MEMORY_FILTER_OPTIONS,
  TEMPORAL_KIND_LABELS,
  TEMPORAL_KIND_OPTIONS,
  TIER_LABELS,
  TIER_TONES,
  VALIDITY_LABELS,
  VALIDITY_OPTIONS,
  VALIDITY_TONES,
  compareMemoryNodesCanonically,
  computeMemoryMeshLayout,
  computeMeshNeighborhood,
  filterMemoryNodes,
  formatEngineLabel,
  formatHopLabel,
  formatMemoryPercent,
  formatMemoryTimestamp,
  type MemoryFilterKey,
} from "../../lib/assistantMemoryGraph";
import "../../styles/assistant-memory.css";

export const MEMORY_SEARCH_DEBOUNCE_MS = 180;

interface MemoryDraftForm {
  fact: string;
  summary: string;
  category: string;
  temporalKind: AssistantMemoryTemporalKind;
  tagsText: string;
  appliesTo: string;
  pinned: boolean;
  validity: AssistantMemoryValidity;
  evolutionReason: string;
}

function emptyDraft(): MemoryDraftForm {
  return {
    fact: "",
    summary: "",
    category: "偏好",
    temporalKind: "stable_preference",
    tagsText: "",
    appliesTo: "",
    pinned: false,
    validity: "current",
    evolutionReason: "",
  };
}

function draftFromNode(node: AssistantMemoryNode): MemoryDraftForm {
  return {
    fact: node.fact,
    summary: node.summary ?? "",
    category: node.category ?? "偏好",
    temporalKind: node.temporalKind,
    tagsText: node.tags.join(", "),
    appliesTo: node.appliesTo ?? "",
    pinned: node.pinned,
    validity: node.validity,
    evolutionReason: "",
  };
}

function parseTagsText(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const piece of raw.split(/[,，、\s]+/)) {
    const clean = piece.trim().slice(0, ASSISTANT_MEMORY_LIMITS.maxTagChars);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= ASSISTANT_MEMORY_LIMITS.maxTagsPerNode) break;
  }
  return out;
}

export function AssistantMemoryPane() {
  const toast = useToast();
  const state = assistantMemoryStore.use((s) => s);
  const [filter, setFilter] = useState<MemoryFilterKey>("all");
  const [queryInput, setQueryInput] = useState<string>(() => state.searchQuery);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // Create / Edit modal state
  const [editorMode, setEditorMode] = useState<"closed" | "create" | "edit">("closed");
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  const [draft, setDraft] = useState<MemoryDraftForm>(emptyDraft);
  const [savingForm, setSavingForm] = useState(false);

  // Delete confirmation modal state
  const [deletingNode, setDeletingNode] = useState<AssistantMemoryNode | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);

  // Inline "+ 添加关联" picker state
  const [addingEdge, setAddingEdge] = useState(false);
  const [edgeTargetId, setEdgeTargetId] = useState<string>("");
  const [edgeRelation, setEdgeRelation] = useState<AssistantMemoryEdgeRelation>("related");
  const [edgeReason, setEdgeReason] = useState<string>("");
  const [savingEdge, setSavingEdge] = useState(false);

  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const release = acquireAssistantMemoryWatch();
    void loadAssistantMemories();
    return () => {
      release();
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    };
  }, []);

  const handleQueryChange = useCallback((next: string) => {
    setQueryInput(next);
    if (searchTimerRef.current) {
      clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    const clean = next.trim();
    if (!clean) {
      clearAssistantMemorySearch();
      return;
    }
    searchTimerRef.current = setTimeout(() => {
      searchTimerRef.current = null;
      void searchAssistantMemories(clean);
    }, MEMORY_SEARCH_DEBOUNCE_MS);
  }, []);

  const handleClearSearch = useCallback(() => {
    if (searchTimerRef.current) {
      clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    setQueryInput("");
    clearAssistantMemorySearch();
  }, []);

  const isSearchingActive = state.searchQuery.trim().length > 0;

  const hitByNodeId = useMemo(() => {
    const map = new Map<string, AssistantMemorySearchHit>();
    for (const h of state.searchHits) {
      map.set(h.node.id, h);
    }
    return map;
  }, [state.searchHits]);

  const searchPathEdgeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const h of state.searchHits) {
      for (const eid of h.viaEdgeIds) ids.add(eid);
    }
    return ids;
  }, [state.searchHits]);

  const filterCounts = useMemo<Record<MemoryFilterKey, number>>(() => {
    const nodes = state.nodes;
    return {
      all: nodes.length,
      hot: nodes.filter((n) => n.tier === "hot").length,
      warm: nodes.filter((n) => n.tier === "warm").length,
      dormant: nodes.filter((n) => n.tier === "dormant" || n.tier === "cold").length,
      pinned: nodes.filter((n) => n.pinned).length,
      needs_review: nodes.filter((n) => n.validity === "needs_review" || n.validity === "disputed").length,
    };
  }, [state.nodes]);

  const filteredNodes = useMemo(() => {
    if (isSearchingActive) {
      const hitNodes = state.searchHits.map((h) => h.node);
      return filter === "all" ? hitNodes : filterMemoryNodes(hitNodes, filter);
    }
    return filterMemoryNodes(state.nodes, filter).sort(compareMemoryNodesCanonically);
  }, [filter, isSearchingActive, state.nodes, state.searchHits]);

  // Keep selectedId valid whenever data or filters change
  const effectiveSelectedId = useMemo(() => {
    if (selectedId && state.nodes.some((n) => n.id === selectedId)) {
      if (filteredNodes.length === 0 || filteredNodes.some((n) => n.id === selectedId)) {
        return selectedId;
      }
    }
    return filteredNodes[0]?.id ?? state.nodes[0]?.id ?? null;
  }, [filteredNodes, selectedId, state.nodes]);

  const nodeById = useMemo(() => {
    const map = new Map<string, AssistantMemoryNode>();
    for (const n of state.nodes) map.set(n.id, n);
    for (const h of state.searchHits) {
      if (!map.has(h.node.id)) map.set(h.node.id, h.node);
    }
    return map;
  }, [state.nodes, state.searchHits]);

  const selectedNode = effectiveSelectedId ? (nodeById.get(effectiveSelectedId) ?? null) : null;
  const selectedHit = effectiveSelectedId ? (hitByNodeId.get(effectiveSelectedId) ?? null) : null;

  // Graph always renders the full visible filter pool (or full mesh when searching, highlighting search subgraph)
  const graphNodes = useMemo(() => {
    if (isSearchingActive) return state.nodes;
    return filter === "all" ? state.nodes : filteredNodes;
  }, [filter, filteredNodes, isSearchingActive, state.nodes]);

  const layout = useMemo(
    () => computeMemoryMeshLayout(graphNodes, state.edges),
    [graphNodes, state.edges],
  );

  const neighborhood = useMemo(
    () => computeMeshNeighborhood(effectiveSelectedId, state.edges),
    [effectiveSelectedId, state.edges],
  );

  const selectedNeighbors = useMemo(() => {
    if (!selectedNode) return [];
    const list: Array<{ edge: AssistantMemoryEdge; other: AssistantMemoryNode }> = [];
    for (const edge of state.edges) {
      if (edge.sourceId === selectedNode.id) {
        const other = nodeById.get(edge.targetId);
        if (other) list.push({ edge, other });
      } else if (edge.targetId === selectedNode.id) {
        const other = nodeById.get(edge.sourceId);
        if (other) list.push({ edge, other });
      }
    }
    return list.sort((a, b) => b.edge.weight - a.edge.weight || a.edge.id.localeCompare(b.edge.id));
  }, [nodeById, selectedNode, state.edges]);

  const edgeTargetOptions = useMemo(() => {
    if (!selectedNode) return [];
    return state.nodes
      .filter((n) => n.id !== selectedNode.id)
      .sort(compareMemoryNodesCanonically)
      .map((n) => ({
        value: n.id,
        label: n.summary || n.fact.slice(0, 26),
        badge: `${n.category ?? "未分类"} · ${TIER_LABELS[n.tier]}`,
      }));
  }, [selectedNode, state.nodes]);

  const openCreateModal = () => {
    setEditingNodeId(null);
    setDraft(emptyDraft());
    setEditorMode("create");
  };

  const openEditModal = (node: AssistantMemoryNode) => {
    setEditingNodeId(node.id);
    setDraft(draftFromNode(node));
    setEditorMode("edit");
  };

  const submitForm = async () => {
    const cleanFact = draft.fact.trim();
    if (!cleanFact) {
      toast("请先填写记忆内容", true);
      return;
    }
    setSavingForm(true);
    try {
      const tags = parseTagsText(draft.tagsText);
      if (editorMode === "create") {
        const created = await createAssistantMemory({
          fact: cleanFact,
          summary: draft.summary.trim() || undefined,
          category: draft.category.trim() || "偏好",
          temporalKind: draft.temporalKind,
          tags,
          appliesTo: draft.appliesTo.trim() || undefined,
          pinned: draft.pinned,
          authority: "owner",
        });
        setSelectedId(created.node.id);
        toast("已写入云端记忆");
      } else if (editingNodeId) {
        const original = nodeById.get(editingNodeId);
        const factChanged = original ? original.fact.trim() !== cleanFact : true;
        await updateAssistantMemory(editingNodeId, {
          fact: cleanFact,
          summary: draft.summary.trim(),
          category: draft.category.trim() || "偏好",
          temporalKind: draft.temporalKind,
          tags,
          appliesTo: draft.appliesTo.trim() ? draft.appliesTo.trim() : null,
          pinned: draft.pinned,
          validity: draft.validity,
          ...(factChanged && draft.evolutionReason.trim()
            ? { evolutionReason: draft.evolutionReason.trim() }
            : {}),
        });
        toast("已更新云端记忆");
      }
      setEditorMode("closed");
    } catch (err) {
      toast((err as Error).message || "保存失败", true);
    } finally {
      setSavingForm(false);
    }
  };

  const togglePinSelected = async () => {
    if (!selectedNode) return;
    try {
      const nextPinned = !selectedNode.pinned;
      await updateAssistantMemory(selectedNode.id, { pinned: nextPinned });
      toast(nextPinned ? "已钉选为高优核心记忆" : "已取消钉选");
    } catch (err) {
      toast((err as Error).message || "更新失败", true);
    }
  };

  const confirmDelete = async () => {
    if (!deletingNode) return;
    setDeletingBusy(true);
    try {
      await deleteAssistantMemory(deletingNode.id);
      if (selectedId === deletingNode.id) setSelectedId(null);
      setDeletingNode(null);
      toast("已从云端记忆库删除");
    } catch (err) {
      toast((err as Error).message || "删除失败", true);
    } finally {
      setDeletingBusy(false);
    }
  };

  const handleOpenAddEdge = () => {
    setAddingEdge(true);
    setEdgeTargetId(edgeTargetOptions[0]?.value ?? "");
    setEdgeRelation("related");
    setEdgeReason("");
  };

  const handleSaveEdge = async () => {
    if (!selectedNode || !edgeTargetId) {
      toast("请选择要关联的目标记忆", true);
      return;
    }
    setSavingEdge(true);
    try {
      await createAssistantMemoryEdge({
        sourceId: selectedNode.id,
        targetId: edgeTargetId,
        relation: edgeRelation,
        reason: edgeReason.trim() || undefined,
      });
      setAddingEdge(false);
      setEdgeReason("");
      toast("已建立网状关联");
    } catch (err) {
      toast((err as Error).message || "建立关联失败", true);
    } finally {
      setSavingEdge(false);
    }
  };

  const handleRemoveEdge = async (edgeId: string) => {
    try {
      await deleteAssistantMemoryEdge(edgeId);
      toast("已移除关联");
    } catch (err) {
      toast((err as Error).message || "移除关联失败", true);
    }
  };

  const totalNodes = state.stats?.totalNodes ?? state.nodes.length;
  const totalEdges = state.stats?.totalEdges ?? state.edges.length;
  const pinnedCount = state.stats?.pinnedCount ?? filterCounts.pinned;
  const hotCount = state.stats?.byTier?.hot ?? filterCounts.hot;
  const engineLabel = formatEngineLabel(state.stats);
  const isRustEngine = state.stats?.engine === "rust-wasm";
  const editingOriginalFact = editingNodeId ? (nodeById.get(editingNodeId)?.fact ?? "") : "";
  const isFactChangedInEdit = editorMode === "edit" && draft.fact.trim() !== editingOriginalFact.trim();

  return (
    <div className="amm-root" data-testid="assistant-memory-pane">
      {/* Header stats + engine pill + quick create */}
      <div className="amm-head">
        <div className="amm-head-stats">
          <div className="amm-head-primary">
            <span data-testid="memory-stats-summary">
              {totalNodes} 条云端记忆 · {totalEdges} 条网状关联
            </span>
            <span
              className={`amm-engine-pill${isRustEngine ? " is-rust" : ""}`}
              data-testid="memory-engine-badge"
              title="云端记忆联想引擎与最近检索耗时"
            >
              <span className="amm-engine-dot" aria-hidden="true" />
              <span>{engineLabel}</span>
            </span>
          </div>
          <div className="amm-head-sub">
            活跃 {hotCount} · 已钉选 {pinnedCount} · 桌面端与移动端实时共享同一张云端记忆网
          </div>
        </div>
        <div className="amm-head-actions">
          <PocketIconButton
            size="sm"
            tooltip="刷新云端记忆"
            disabled={state.loading}
            onClick={() => void loadAssistantMemories()}
          >
            <RefreshCw size={14} />
          </PocketIconButton>
          <PocketButton
            size="sm"
            variant="primary"
            data-testid="memory-create-btn"
            onClick={openCreateModal}
          >
            <Plus size={14} />
            <span>新建记忆</span>
          </PocketButton>
        </div>
      </div>

      {/* Instant associative search + filter chips */}
      <div className="amm-controls">
        <div className="amm-search-wrap">
          <span className="amm-search-icon" aria-hidden="true">
            <Search size={14} />
          </span>
          <PocketInput
            className="amm-search-input"
            data-testid="memory-search-input"
            value={queryInput}
            onChange={(e) => handleQueryChange(e.target.value)}
            placeholder="联想检索记忆（支持直连与多跳联想，如「咖啡」「发布」「作息」）…"
            aria-label="联想检索云端记忆"
          />
          <div className="amm-search-right">
            {state.searching ? <span className="amm-search-status">检索中…</span> : null}
            {isSearchingActive && !state.searching ? (
              <span className="amm-search-status" data-testid="memory-search-hit-count">
                命中 {state.searchHits.length}
              </span>
            ) : null}
            {queryInput ? (
              <PocketIconButton
                size="sm"
                tooltip="清空检索"
                data-testid="memory-search-clear"
                onClick={handleClearSearch}
              >
                <X size={13} />
              </PocketIconButton>
            ) : null}
          </div>
        </div>

        <div className="amm-filters" role="group" aria-label="记忆状态筛选">
          {MEMORY_FILTER_OPTIONS.map((opt) => {
            const active = filter === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                className={`amm-filter-chip${active ? " is-active" : ""}`}
                aria-pressed={active}
                data-testid={`memory-filter-${opt.id}`}
                onClick={() => setFilter(opt.id)}
              >
                <span>{opt.label}</span>
                <span className="amm-filter-count">{filterCounts[opt.id]}</span>
              </button>
            );
          })}
        </div>
      </div>

      {state.error ? (
        <div className="amm-error-banner" role="alert">
          <span>{state.error}</span>
          <PocketButton size="sm" variant="soft" onClick={() => void loadAssistantMemories()}>
            重试
          </PocketButton>
        </div>
      ) : null}

      {/* Interactive SVG Associative Mesh Graph */}
      <section className="amm-graph-card" aria-label="网状关联图">
        <div className="amm-graph-head">
              <div className="amm-graph-title-row">
                <GitBranch size={14} />
                <span>网状关联图</span>
                {isSearchingActive ? (
                  <PocketBadge tone="lav">已高亮联想子图</PocketBadge>
                ) : selectedNode ? (
              <span className="faint" style={{ fontWeight: 500 }}>
                1跳 {neighborhood.directIds.size} · 2跳 {neighborhood.secondHopIds.size}
              </span>
            ) : null}
          </div>
          <div className="amm-graph-legend" aria-hidden="true">
            <span className="amm-legend-item">
              <span className="amm-legend-line" /> 关联
            </span>
            <span className="amm-legend-item">
              <span className="amm-legend-line is-support" /> 印证
            </span>
            <span className="amm-legend-item">
              <span className="amm-legend-line is-supplement" /> 补充
            </span>
            <span className="amm-legend-item">
              <span className="amm-legend-line is-contradict" /> 冲突
            </span>
            <span className="amm-legend-item">
              <span className="amm-legend-line is-supersedes" /> 取代
            </span>
          </div>
        </div>

        <div className="amm-graph-canvas-wrap">
          {layout.nodes.length === 0 ? (
            <div className="amm-graph-empty">
              <span>{state.loading ? "正在加载云端记忆网…" : "当前筛选下没有匹配的记忆节点"}</span>
              {filter !== "all" ? (
                <PocketButton size="sm" variant="soft" onClick={() => setFilter("all")}>
                  查看全部记忆
                </PocketButton>
              ) : null}
            </div>
          ) : (
            <svg
              className="amm-graph-svg"
              data-testid="assistant-memory-graph"
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              role="img"
              aria-label={`云端记忆网状关联图，共 ${layout.nodes.length} 个节点与 ${layout.edges.length} 条连线`}
            >
              {/* Edges */}
              <g className="amm-graph-edges">
                {layout.edges.map((le) => {
                  const isSearchPath = isSearchingActive && searchPathEdgeIds.has(le.id);
                  const isSearchSubgraph =
                    isSearchingActive && hitByNodeId.has(le.sourceId) && hitByNodeId.has(le.targetId);
                  const isDirect = !isSearchingActive && neighborhood.directEdgeIds.has(le.id);
                  const isSecond = !isSearchingActive && neighborhood.secondHopEdgeIds.has(le.id);
                  const isDimmed = isSearchingActive
                    ? !isSearchPath && !isSearchSubgraph
                    : Boolean(effectiveSelectedId) && !isDirect && !isSecond;
                  const cls = [
                    "amm-graph-edge",
                    `rel-${le.edge.relation}`,
                    isSearchPath ? "is-search-path" : "",
                    isDirect ? "is-direct" : "",
                    isSecond ? "is-second-hop" : "",
                    isDimmed ? "is-dimmed" : "",
                  ]
                    .filter(Boolean)
                    .join(" ");
                  return (
                    <path key={le.id} d={le.path} className={cls} data-edge-id={le.id} data-relation={le.edge.relation}>
                      <title>
                        {`${EDGE_RELATION_LABELS[le.edge.relation]}${le.edge.reason ? `：${le.edge.reason}` : ""}`}
                      </title>
                    </path>
                  );
                })}
              </g>

              {/* Nodes */}
              <g className="amm-graph-nodes">
                {layout.nodes.map((ln) => {
                  const isSelected = ln.id === effectiveSelectedId;
                  const hit = hitByNodeId.get(ln.id);
                  const inNeighborhood =
                    isSelected ||
                    neighborhood.directIds.has(ln.id) ||
                    neighborhood.secondHopIds.has(ln.id);
                  const isDimmed = isSearchingActive
                    ? !hit
                    : Boolean(effectiveSelectedId) && !inNeighborhood;
                  const cls = [
                    "amm-graph-node",
                    `tier-${ln.node.tier}`,
                    `val-${ln.node.validity}`,
                    isSelected ? "is-selected" : "",
                    hit ? `is-search-hit-${Math.min(2, hit.hop)}` : "",
                    isDimmed ? "is-dimmed" : "",
                  ]
                    .filter(Boolean)
                    .join(" ");

                  return (
                    <g
                      key={ln.id}
                      className={cls}
                      data-testid={`memory-graph-node-${ln.id}`}
                      data-node-id={ln.id}
                      transform={`translate(${ln.x}, ${ln.y})`}
                      role="button"
                      tabIndex={0}
                      aria-label={`选择记忆：${ln.node.summary || ln.node.fact}`}
                      aria-pressed={isSelected}
                      onClick={() => {
                        setSelectedId(ln.id);
                        setAddingEdge(false);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setSelectedId(ln.id);
                          setAddingEdge(false);
                        }
                      }}
                    >
                      <title>{`${ln.node.summary || ln.node.fact}\n${TIER_LABELS[ln.node.tier]} · 显著度 ${formatMemoryPercent(ln.node.attention)} · 可信度 ${formatMemoryPercent(ln.node.confidence)}`}</title>
                      {isSelected ? (
                        <circle
                          className="amm-graph-select-ring"
                          r={ln.radius + LAYOUT_PINNED_HALO_OFFSET + 2}
                        />
                      ) : null}
                      {ln.node.pinned ? (
                        <circle
                          className="amm-graph-pin-ring"
                          r={ln.radius + LAYOUT_PINNED_HALO_OFFSET}
                        />
                      ) : null}
                      <circle className="amm-graph-node-circle" r={ln.radius} />
                      {hit ? (
                        <text className="amm-graph-hop-tag" y={-(ln.radius + 6)}>
                          {formatHopLabel(hit.hop)}
                        </text>
                      ) : null}
                      <text className="amm-graph-label" y={ln.radius + 13}>
                        {ln.shortLabel}
                      </text>
                    </g>
                  );
                })}
              </g>
            </svg>
          )}
        </div>
      </section>

      {/* Split Workspace: Selectable List + Detail Inspector */}
      <div className="amm-workspace">
        <div className="amm-list-col" data-testid="assistant-memory-list">
          <div className="amm-list-section-label">
            <span>{isSearchingActive ? `联想结果（${filteredNodes.length}）` : `记忆列表（${filteredNodes.length}）`}</span>
            {isSearchingActive ? <span>按联想综合分排序</span> : <span>按活跃与钉选排序</span>}
          </div>
          {filteredNodes.length === 0 ? (
            <div className="amm-graph-empty" style={{ height: 120 }}>
              <span>{isSearchingActive ? "没有找到相关记忆，可换个关键词试试" : "暂无符合筛选条件的记忆"}</span>
            </div>
          ) : (
            filteredNodes.map((node) => {
              const selected = node.id === effectiveSelectedId;
              const hit = hitByNodeId.get(node.id);
              const neighborCount = state.edges.reduce(
                (acc, e) => (e.sourceId === node.id || e.targetId === node.id ? acc + 1 : acc),
                0,
              );
              return (
                <button
                  key={node.id}
                  type="button"
                  className={`amm-item${selected ? " is-selected" : ""}`}
                  data-testid={`memory-list-item-${node.id}`}
                  aria-pressed={selected}
                  onClick={() => {
                    setSelectedId(node.id);
                    setAddingEdge(false);
                  }}
                >
                  <div className="amm-item-top">
                    <span className="amm-item-title">{node.summary || node.fact}</span>
                    {hit ? (
                      <span
                        className={`amm-hop-pill hop-${Math.min(2, hit.hop)}`}
                        data-testid={`memory-hop-badge-${node.id}`}
                      >
                        {formatHopLabel(hit.hop)}
                      </span>
                    ) : node.pinned ? (
                      <Pin size={12} aria-label="已钉选" style={{ flexShrink: 0, color: "var(--ink)" }} />
                    ) : null}
                  </div>
                  <div className="amm-item-fact">{node.fact}</div>
                  {hit ? (
                    <div className="amm-score-row">
                      <span className="amm-score-chip">总分 {hit.score.toFixed(2)}</span>
                      <span>词 {hit.lexicalScore.toFixed(2)}</span>
                      <span>网 {hit.graphScore.toFixed(2)}</span>
                      <span>时 {hit.recencyScore.toFixed(2)}</span>
                    </div>
                  ) : (
                    <div className="amm-item-meta">
                      <span>{node.category || "未分类"}</span>
                      <span>·</span>
                      <span>{TIER_LABELS[node.tier]}</span>
                      <span>·</span>
                      <span>{neighborCount} 关联</span>
                      {node.validity !== "current" ? (
                        <>
                          <span>·</span>
                          <span>{VALIDITY_LABELS[node.validity]}</span>
                        </>
                      ) : null}
                    </div>
                  )}
                </button>
              );
            })
          )}
        </div>

        {/* Rich Detail Inspector */}
        <section className="amm-detail-col" data-testid="assistant-memory-detail" aria-label="记忆详情">
          {!selectedNode ? (
            <div className="amm-graph-empty" style={{ height: 220 }}>
              <span>点击左侧列表或上方网状图中的任意节点，查看记忆详情与关联脉络。</span>
            </div>
          ) : (
            <>
              <div className="amm-detail-head">
                <div className="amm-detail-badges">
                  {selectedNode.category ? (
                    <PocketBadge tone="neutral">{selectedNode.category}</PocketBadge>
                  ) : null}
                  <PocketBadge tone={TIER_TONES[selectedNode.tier]}>
                    {TIER_LABELS[selectedNode.tier]}
                  </PocketBadge>
                  <PocketBadge tone="neutral">
                    {TEMPORAL_KIND_LABELS[selectedNode.temporalKind]}
                  </PocketBadge>
                  <PocketBadge tone={AUTHORITY_TONES[selectedNode.authority]}>
                    {AUTHORITY_LABELS[selectedNode.authority]}
                  </PocketBadge>
                  <PocketBadge tone={VALIDITY_TONES[selectedNode.validity]}>
                    {VALIDITY_LABELS[selectedNode.validity]}
                  </PocketBadge>
                </div>

                <div className="amm-detail-actions">
                  <PocketButton
                    size="sm"
                    variant="soft"
                    data-testid="memory-pin-toggle-btn"
                    onClick={() => void togglePinSelected()}
                  >
                    {selectedNode.pinned ? <PinOff size={13} /> : <Pin size={13} />}
                    <span>{selectedNode.pinned ? "取消钉选" : "钉选"}</span>
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant="soft"
                    data-testid="memory-edit-btn"
                    onClick={() => openEditModal(selectedNode)}
                  >
                    <Pencil size={13} />
                    <span>编辑</span>
                  </PocketButton>
                  <PocketIconButton
                    size="sm"
                    className="amm-danger-icon-btn"
                    tooltip="删除这条记忆"
                    data-testid="memory-delete-btn"
                    onClick={() => setDeletingNode(selectedNode)}
                  >
                    <Trash2 size={14} />
                  </PocketIconButton>
                </div>
              </div>

              {selectedNode.summary ? (
                <h3 className="amm-detail-summary">{selectedNode.summary}</h3>
              ) : null}
              <p className="amm-detail-fact">{selectedNode.fact}</p>

              {selectedNode.tags.length > 0 ? (
                <div className="amm-tags-row">
                  {selectedNode.tags.map((tag) => (
                    <span key={tag} className="amm-tag">
                      #{tag}
                    </span>
                  ))}
                </div>
              ) : null}

              {/* Active associative search breakdown for selected node */}
              {selectedHit ? (
                <div className="amm-hit-breakdown" data-testid="memory-search-breakdown">
                  <div className="amm-hit-breakdown-head">
                    <span>
                      联想命中：{formatHopLabel(selectedHit.hop)} · 综合分 {selectedHit.score.toFixed(2)}
                    </span>
                    <span style={{ fontFamily: "var(--font-mono)", fontWeight: 600 }}>
                      词法 {selectedHit.lexicalScore.toFixed(2)} · 图联想 {selectedHit.graphScore.toFixed(2)} · 时效{" "}
                      {selectedHit.recencyScore.toFixed(2)}
                    </span>
                  </div>
                  {selectedHit.viaNodeIds.length > 0 ? (
                    <div className="amm-via-row">
                      <span>联想路径：</span>
                      {selectedHit.viaNodeIds.map((vid) => {
                        const viaNode = nodeById.get(vid);
                        return (
                          <button
                            key={vid}
                            type="button"
                            className="amm-via-btn"
                            onClick={() => setSelectedId(vid)}
                          >
                            {viaNode?.summary || viaNode?.fact.slice(0, 14) || vid}
                          </button>
                        );
                      })}
                      <span>→ 当前记忆</span>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {/* Separated Salience vs Confidence meters */}
              <div className="amm-metrics-box" data-testid="memory-salience-confidence">
                <div className="amm-metrics-grid">
                  <div className="amm-meter">
                    <div className="amm-meter-head">
                      <span className="amm-meter-label">显著度 / 活跃度</span>
                      <span className="amm-meter-val" data-testid="memory-salience-value">
                        {formatMemoryPercent(selectedNode.attention)}
                      </span>
                    </div>
                    <div className="amm-meter-track">
                      <div
                        className="amm-meter-fill is-salience"
                        style={{ width: formatMemoryPercent(selectedNode.attention) }}
                      />
                    </div>
                    <div className="amm-meter-sub">
                      召回 {selectedNode.recallCount} 次 · {TIER_LABELS[selectedNode.tier]}层级 · v{selectedNode.version}
                    </div>
                  </div>

                  <div className="amm-meter">
                    <div className="amm-meter-head">
                      <span className="amm-meter-label">可信度</span>
                      <span className="amm-meter-val" data-testid="memory-confidence-value">
                        {formatMemoryPercent(selectedNode.confidence)}
                      </span>
                    </div>
                    <div className="amm-meter-track">
                      <div
                        className="amm-meter-fill is-confidence"
                        style={{ width: formatMemoryPercent(selectedNode.confidence) }}
                      />
                    </div>
                    <div className="amm-meter-sub">
                      独立证据 {selectedNode.sourceCount} 条 · {AUTHORITY_LABELS[selectedNode.authority]}
                    </div>
                  </div>
                </div>
                <div className="amm-metrics-note">
                  显著度随召回与近期对话动态起伏；可信度仅由独立证据与权威来源决定，反复召回不会虚高可信度。
                </div>
              </div>

              {/* Recall telemetry & context */}
              <div className="amm-telemetry-row">
                <span>召回 {selectedNode.recallCount} 次</span>
                <span>·</span>
                <span>上次召回 {formatMemoryTimestamp(selectedNode.lastRecalledAt)}</span>
                <span>·</span>
                <span>更新于 {formatMemoryTimestamp(selectedNode.updatedAt)}</span>
                {selectedNode.appliesTo ? (
                  <>
                    <span>·</span>
                    <span>适用：{selectedNode.appliesTo}</span>
                  </>
                ) : null}
              </div>

              {selectedNode.sourceQuote ? (
                <div className="amm-quote-box">原话摘录：「{selectedNode.sourceQuote}」</div>
              ) : null}

              {selectedNode.falsifiedBy ? (
                <div className="amm-conflict-box" role="note">
                  <div className="row" style={{ gap: 6, alignItems: "center", fontWeight: 700, marginBottom: 2 }}>
                    <AlertTriangle size={13} />
                    <span>冲突 / 复核依据</span>
                  </div>
                  <div>{selectedNode.falsifiedBy}</div>
                </div>
              ) : null}

              {/* Evolution Timeline */}
              {selectedNode.evolution && selectedNode.evolution.length > 0 ? (
                <div className="amm-section" data-testid="memory-evolution-timeline">
                  <div className="amm-section-head">
                    <span className="amm-section-title">
                      <History size={13} />
                      <span>记忆演化（{selectedNode.evolution.length}）</span>
                    </span>
                  </div>
                  <div className="amm-evo-list">
                    {selectedNode.evolution.map((ev, idx) => {
                      const nextFact =
                        selectedNode.evolution?.[idx + 1]?.previousFact ?? selectedNode.fact;
                      return (
                        <div key={`${ev.at}-${ev.version}-${idx}`} className="amm-evo-item">
                          <div className="amm-evo-diff">
                            <span className="amm-evo-from">曾觉得「{ev.previousFact}」</span>
                            <span className="amm-evo-arrow" aria-hidden="true">
                              →
                            </span>
                            <span className="amm-evo-to">现在觉得「{nextFact}」</span>
                          </div>
                          <div className="amm-evo-meta">
                            v{ev.version} · {ev.reason ? `${ev.reason} · ` : ""}
                            {formatMemoryTimestamp(ev.at)}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {/* Associative Neighbors + inline picker */}
              <div className="amm-section" data-testid="memory-neighbors">
                <div className="amm-section-head">
                  <span className="amm-section-title">
                    <Link2 size={13} />
                    <span>关联记忆（{selectedNeighbors.length}）</span>
                  </span>
                  {edgeTargetOptions.length > 0 ? (
                    <PocketButton
                      size="sm"
                      variant="soft"
                      data-testid="memory-add-edge-toggle"
                      onClick={() => (addingEdge ? setAddingEdge(false) : handleOpenAddEdge())}
                    >
                      <Plus size={12.5} />
                      <span>{addingEdge ? "收起" : "添加关联"}</span>
                    </PocketButton>
                  ) : null}
                </div>

                {addingEdge ? (
                  <div className="amm-edge-picker" data-testid="memory-edge-picker">
                    <div className="amm-edge-picker-grid">
                      <PocketSelect
                        ariaLabel="选择目标记忆"
                        value={edgeTargetId}
                        options={edgeTargetOptions}
                        placeholder="选择要关联的记忆"
                        onValueChange={setEdgeTargetId}
                      />
                      <PocketSelect
                        ariaLabel="选择关联关系"
                        value={edgeRelation}
                        options={[...EDGE_RELATION_OPTIONS]}
                        onValueChange={(v) => setEdgeRelation(v as AssistantMemoryEdgeRelation)}
                      />
                    </div>
                    <PocketInput
                      value={edgeReason}
                      onChange={(e) => setEdgeReason(e.target.value)}
                      placeholder="可选：说明两条记忆为什么相关（如「共同影响睡眠质量」）"
                      aria-label="关联原因"
                    />
                    <div className="amm-edge-picker-actions">
                      <PocketButton size="sm" variant="ghost" onClick={() => setAddingEdge(false)}>
                        取消
                      </PocketButton>
                      <PocketButton
                        size="sm"
                        variant="primary"
                        disabled={savingEdge || !edgeTargetId}
                        data-testid="memory-edge-save-btn"
                        onClick={() => void handleSaveEdge()}
                      >
                        {savingEdge ? "保存中…" : "建立关联"}
                      </PocketButton>
                    </div>
                  </div>
                ) : null}

                {selectedNeighbors.length === 0 ? (
                  <div className="faint" style={{ fontSize: "calc(12px * var(--ts, 1))" }}>
                    这条记忆暂未与其他记忆建立关联，可点击「添加关联」手动编织联想路径。
                  </div>
                ) : (
                  <div className="amm-neighbor-list">
                    {selectedNeighbors.map(({ edge, other }) => (
                      <div key={edge.id} className="amm-neighbor-row">
                        <button
                          type="button"
                          className="amm-neighbor-pill"
                          data-testid={`memory-neighbor-${other.id}`}
                          onClick={() => {
                            setSelectedId(other.id);
                            setAddingEdge(false);
                          }}
                        >
                          <span className={`amm-neighbor-rel rel-${edge.relation}`}>
                            [{EDGE_RELATION_LABELS[edge.relation]}]
                          </span>
                          <span className="amm-neighbor-text">
                            <span className="amm-neighbor-label">{other.summary || other.fact}</span>
                            <span className="amm-neighbor-reason">
                              {edge.reason || `${EDGE_ORIGIN_LABELS[edge.origin]} · 权重 ${edge.weight.toFixed(2)}`}
                            </span>
                          </span>
                          <ArrowUpRight size={13} style={{ flexShrink: 0, color: "var(--faint)" }} />
                        </button>
                        <PocketIconButton
                          size="sm"
                          tooltip="移除这条关联"
                          data-testid={`memory-edge-remove-${edge.id}`}
                          onClick={() => void handleRemoveEdge(edge.id)}
                        >
                          <X size={13} />
                        </PocketIconButton>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </section>
      </div>

      {/* Create / Edit Memory Modal */}
      <PocketModal
        open={editorMode !== "closed"}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !savingForm) setEditorMode("closed");
        }}
        title={editorMode === "create" ? "新建云端记忆" : "编辑云端记忆"}
        width={520}
      >
        <div className="amm-form">
          <div className="amm-field">
            <label className="amm-field-label" htmlFor="amm-fact-input">
              记忆内容（事实 / 偏好 / 约定）
            </label>
            <PocketTextarea
              id="amm-fact-input"
              rows={3}
              maxLength={ASSISTANT_MEMORY_LIMITS.maxFactChars}
              value={draft.fact}
              onChange={(e) => setDraft((prev) => ({ ...prev, fact: e.target.value }))}
              placeholder="例如：下午三点后不喝咖啡，改喝温白开或无因焙茶。"
            />
          </div>

          {isFactChangedInEdit ? (
            <div className="amm-field">
              <label className="amm-field-label" htmlFor="amm-evo-reason">
                演化说明（可选，会记入「记忆演化」时间线）
              </label>
              <PocketInput
                id="amm-evo-reason"
                value={draft.evolutionReason}
                onChange={(e) => setDraft((prev) => ({ ...prev, evolutionReason: e.target.value }))}
                placeholder="例如：最近作息调整，改为更早停咖啡因"
              />
            </div>
          ) : null}

          <div className="amm-field">
            <label className="amm-field-label" htmlFor="amm-summary-input">
              简短标题（用于图谱节点与列表展示，可选）
            </label>
            <PocketInput
              id="amm-summary-input"
              maxLength={ASSISTANT_MEMORY_LIMITS.maxSummaryChars}
              value={draft.summary}
              onChange={(e) => setDraft((prev) => ({ ...prev, summary: e.target.value }))}
              placeholder="例如：下午三点后不碰咖啡因"
            />
          </div>

          <div className="amm-field-row">
            <div className="amm-field">
              <label className="amm-field-label" htmlFor="amm-category-input">
                分类
              </label>
              <PocketInput
                id="amm-category-input"
                maxLength={ASSISTANT_MEMORY_LIMITS.maxCategoryChars}
                value={draft.category}
                onChange={(e) => setDraft((prev) => ({ ...prev, category: e.target.value }))}
                placeholder="偏好 / 项目 / 作息 / 约定"
              />
              <div className="amm-category-presets">
                {MEMORY_CATEGORY_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={`amm-preset-chip${draft.category === preset ? " is-active" : ""}`}
                    onClick={() => setDraft((prev) => ({ ...prev, category: preset }))}
                  >
                    {preset}
                  </button>
                ))}
              </div>
            </div>

            <div className="amm-field">
              <span className="amm-field-label">时间类型</span>
              <PocketSelect
                ariaLabel="时间类型"
                value={draft.temporalKind}
                options={[...TEMPORAL_KIND_OPTIONS]}
                onValueChange={(v) => setDraft((prev) => ({ ...prev, temporalKind: v as AssistantMemoryTemporalKind }))}
              />
            </div>
          </div>

          <div className="amm-field-row">
            <div className="amm-field">
              <label className="amm-field-label" htmlFor="amm-tags-input">
                标签（逗号或空格分隔）
              </label>
              <PocketInput
                id="amm-tags-input"
                value={draft.tagsText}
                onChange={(e) => setDraft((prev) => ({ ...prev, tagsText: e.target.value }))}
                placeholder="咖啡因, 睡眠, 作息"
              />
            </div>

            <div className="amm-field">
              <label className="amm-field-label" htmlFor="amm-applies-input">
                适用场景（可选）
              </label>
              <PocketInput
                id="amm-applies-input"
                value={draft.appliesTo}
                onChange={(e) => setDraft((prev) => ({ ...prev, appliesTo: e.target.value }))}
                placeholder="例如：日常饮食与作息提醒"
              />
            </div>
          </div>

          {editorMode === "edit" ? (
            <div className="amm-field">
              <span className="amm-field-label">有效状态</span>
              <PocketSelect
                ariaLabel="有效状态"
                value={draft.validity}
                options={[...VALIDITY_OPTIONS]}
                onValueChange={(v) => setDraft((prev) => ({ ...prev, validity: v as AssistantMemoryValidity }))}
              />
            </div>
          ) : null}

          <div className="amm-switch-row">
            <div className="col" style={{ gap: 2 }}>
              <span className="amm-field-label">钉选为核心记忆</span>
              <span className="faint" style={{ fontSize: "calc(11.5px * var(--ts, 1))" }}>
                钉选后保持活跃状态，不易被衰减并优先被助理想起
              </span>
            </div>
            <PocketSwitch
              checked={draft.pinned}
              onCheckedChange={(checked) => setDraft((prev) => ({ ...prev, pinned: checked }))}
              label="钉选为核心记忆"
            />
          </div>

          <div className="amm-modal-footer">
            <PocketButton variant="soft" disabled={savingForm} onClick={() => setEditorMode("closed")}>
              取消
            </PocketButton>
            <PocketButton
              variant="primary"
              disabled={savingForm || !draft.fact.trim()}
              data-testid="memory-form-submit"
              onClick={() => void submitForm()}
            >
              {savingForm ? "保存中…" : editorMode === "create" ? "写入记忆" : "保存修改"}
            </PocketButton>
          </div>
        </div>
      </PocketModal>

      {/* Delete confirmation modal via PocketModal */}
      <PocketModal
        open={Boolean(deletingNode)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !deletingBusy) setDeletingNode(null);
        }}
        title="删除云端记忆"
        width={420}
      >
        <p style={{ margin: 0, fontSize: "calc(13px * var(--ts, 1))", lineHeight: 1.6, color: "var(--muted)" }}>
          确定要从云端删除「{deletingNode?.summary || deletingNode?.fact}」吗？与它相连的网状关联边也会一并移除，且所有已连接设备都会同步更新。
        </p>
        <div className="amm-modal-footer">
          <PocketButton variant="soft" disabled={deletingBusy} onClick={() => setDeletingNode(null)}>
            取消
          </PocketButton>
          <PocketButton
            variant="danger"
            disabled={deletingBusy}
            data-testid="memory-delete-confirm"
            onClick={() => void confirmDelete()}
          >
            {deletingBusy ? "删除中…" : "确认删除"}
          </PocketButton>
        </div>
      </PocketModal>
    </div>
  );
}
