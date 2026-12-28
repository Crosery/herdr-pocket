import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Bot,
  Briefcase,
  Calendar,
  ChevronDown,
  ChevronRight,
  Clock,
  Folder,
  GitBranch,
  History,
  Link2,
  List,
  MessageCircle,
  MessageSquare,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  User,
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
  assistantActionError,
  assistantConfigStore,
  assistantMemoryStore,
  clearAssistantMemorySearch,
  consolidateAssistantMemories,
  createAssistantMemory,
  createAssistantMemoryEdge,
  deleteAssistantMemory,
  deleteAssistantMemoryEdge,
  loadAssistantMemories,
  pruneStaleAssistantMemories,
  resetAssistantMemories,
  searchAssistantMemories,
  updateAssistantMemory,
} from "../../lib/assistant";
import {
  AUTHORITY_LABELS,
  EDGE_RELATION_LABELS,
  EDGE_RELATION_OPTIONS,
  MAX_VISIBLE_DIR_CATEGORIES,
  MEMORY_CATEGORY_PRESETS,
  MEMORY_SORT_OPTIONS,
  TEMPORAL_KIND_LABELS,
  TEMPORAL_KIND_OPTIONS,
  TIER_LABELS,
  VALIDITY_LABELS,
  VALIDITY_OPTIONS,
  buildAssistantPortraitSummary,
  buildMemoryDirectoryCategories,
  classifyMemoryHitBucket,
  compareMemoryNodesCanonically,
  computeMemoryMeshHitSummary,
  computeMemoryMeshLayout,
  computeMemoryUtilizationRatePct,
  computeMeshNeighborhood,
  filterMemoryNodes,
  formatEngineLabel,
  formatHopLabel,
  formatHumanMemorySourceLabel,
  formatMemoryHitRateBadge,
  formatMemoryNodeSourceBrief,
  formatMemoryPercent,
  formatMemorySourceLabel,
  formatMemoryTimestamp,
  formatMemoryUsagePair,
  normalizeMemoryHitCount,
  sortMemoryNodes,
  stripMemoryMarkdownNoise,
  type MemoryDirectoryCategory,
  type MemoryFilterKey,
  type MemoryPortraitLensId,
  type MemorySortKey,
} from "../../lib/assistantMemoryGraph";
import { closeSettingsFrame, openAgentTab, openTasksTab } from "../../shell/shellStore";
import {
  MemoryDuplicateBanner,
  MemoryInlineEditor,
  MemoryPrivacyNotice,
  MemoryStudioCategoryBar,
  MemoryStudioQuickAdd,
  classifyMemoryStudioBucket,
  detectDuplicateMemoryClusters,
  getMemoryStudioBucketLabel,
  type MemoryStudioBucket,
} from "./AssistantMemoryStudio";
import "../../styles/assistant-memory.css";
import "../../styles/assistant-memory-studio.css";

export const MEMORY_SEARCH_DEBOUNCE_MS = 180;
export type MemoryViewMode = "list" | "graph";

const COMPACT_GRAPH_PILL_HEIGHT = 26;
const COMPACT_GRAPH_PILL_MIN_W = 68;
const COMPACT_GRAPH_PILL_MAX_W = 144;
const COMPACT_GRAPH_CHAR_PX = 11.5;
const COMPACT_GRAPH_PAD_X = 20;

function estimatePillWidth(label: string): number {
  let units = 0;
  for (const ch of Array.from(label)) {
    units += /[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 1 : 0.62;
  }
  const raw = Math.round(units * COMPACT_GRAPH_CHAR_PX + COMPACT_GRAPH_PAD_X);
  return Math.max(COMPACT_GRAPH_PILL_MIN_W, Math.min(COMPACT_GRAPH_PILL_MAX_W, raw));
}

function clipNodePillLabel(label: string): string {
  const chars = Array.from(label.trim());
  return chars.length <= 10 ? chars.join("") : `${chars.slice(0, 9).join("")}…`;
}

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

function renderDirectoryCategoryIcon(cat: MemoryDirectoryCategory) {
  const lens: MemoryPortraitLensId | undefined = cat.lensId;
  if (lens === "persona") return <User size={14} />;
  if (lens === "work") return <Briefcase size={14} />;
  if (lens === "comms") return <MessageCircle size={14} />;
  if (lens === "tasks") return <Clock size={14} />;
  return <Folder size={14} />;
}

export function AssistantMemoryPane({
  initialView = "list",
  drawerMode = false,
  initialCategoryId = null,
}: {
  initialView?: MemoryViewMode;
  drawerMode?: boolean;
  initialCategoryId?: string | null;
} = {}) {
  const toast = useToast();
  const state = assistantMemoryStore.use((s) => s);
  const autoMemoryEnabled = assistantConfigStore.use((s) => s.config?.subAssistant?.autoMemory !== false);
  const [viewMode, setViewMode] = useState<MemoryViewMode>(initialView);
  const [filter, setFilter] = useState<MemoryFilterKey>("all");
  const [studioBucket, setStudioBucket] = useState<MemoryStudioBucket>("all");
  const [sortBy, setSortBy] = useState<MemorySortKey>("default");
  const [queryInput, setQueryInput] = useState<string>(() => state.searchQuery);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [drawerDetailOpen, setDrawerDetailOpen] = useState(false);
  const [activeCategoryId, setActiveCategoryId] = useState<string | null>(initialCategoryId);
  const [dirExpanded, setDirExpanded] = useState(false);
  const [inlineEditing, setInlineEditing] = useState(false);
  const [mergingDuplicates, setMergingDuplicates] = useState(false);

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
  const [pruningStale, setPruningStale] = useState(false);
  const [consolidating, setConsolidating] = useState(false);
  const [resetModalOpen, setResetModalOpen] = useState(false);
  const [resetKeepOwnerPinned, setResetKeepOwnerPinned] = useState(true);
  const [resetting, setResetting] = useState(false);

  const utilizationStats = useMemo(() => {
    const s = state.stats;
    const c = computeMemoryMeshHitSummary(state.nodes);
    const total = s?.totalNodes ?? c.totalNodes;
    const activeNodes = s?.activeNodes ?? c.activeNodes;
    const ok = Boolean(s) && typeof s?.activeNodes === "number" && typeof s?.highHitNodes === "number"
      && typeof s?.needsVerificationNodes === "number" && typeof s?.neverRecalledNodes === "number" && typeof s?.unhitNodes === "number";
    const recalled = ok ? (s!.recalledNodes ?? c.recalledNodes) : c.recalledNodes;
    const neverRecalled = ok ? s!.neverRecalledNodes! : c.neverRecalledNodes;
    const durable = s?.durableNodes ?? state.nodes.filter((n) => n.validity !== "historical" && (
      n.pinned || n.authority === "owner" || n.temporalKind === "stable_preference" || n.temporalKind === "commitment" || n.temporalKind === "understanding"
    )).length;
    const transient = s?.transientNodes ?? state.nodes.filter((n) =>
      n.validity !== "historical" && !n.pinned && n.authority === "inferred"
      && (n.temporalKind === "episodic" || n.temporalKind === "current_state")
      && Boolean(n.sources?.some((src) => src.kind === "agent_turn"))
    ).length;
    const coreNodes = s?.coreNodes ?? durable;
    const archivalNodes = s?.archivalNodes ?? Math.max(0, activeNodes - coreNodes);
    const usefulNodes = ok ? (s!.usefulNodes ?? c.usefulNodes) : c.usefulNodes;
    const unhitNodes = ok ? s!.unhitNodes! : c.unhitNodes;
    const highHitNodes = ok ? s!.highHitNodes! : c.highHitNodes;
    const needsVerificationNodes = ok ? s!.needsVerificationNodes! : c.needsVerificationNodes;
    const totalRecalls = ok ? (s!.totalRecalls ?? s!.totalRecallHits ?? c.totalRecalls) : c.totalRecalls;
    const totalUseful = ok ? (s!.totalUseful ?? s!.totalUsefulHits ?? c.totalUseful) : c.totalUseful;
    const utilizationRatePct = ok ? (s!.utilizationRatePct ?? computeMemoryUtilizationRatePct(totalUseful, totalRecalls)) : c.utilizationRatePct;
    const effectivePct = ok ? (s!.effectiveUtilizationPct ?? c.effectiveUtilizationPct) : c.effectiveUtilizationPct;
    const ratePct = ok ? (s!.recalledRatePct ?? c.recalledRatePct) : c.recalledRatePct;
    return { total, activeNodes, recalled, neverRecalled, durable, transient, coreNodes, archivalNodes, usefulNodes, unhitNodes, highHitNodes, needsVerificationNodes, totalRecalls, totalUseful, utilizationRatePct, effectivePct, ratePct };
  }, [state.stats, state.nodes]);

  const studioBucketCounts = useMemo<Record<MemoryStudioBucket, number>>(() => {
    const counts: Record<MemoryStudioBucket, number> = { all: state.nodes.length, preference: 0, rule: 0, project: 0, experience: 0 };
    for (const node of state.nodes) counts[classifyMemoryStudioBucket(node)] += 1;
    return counts;
  }, [state.nodes]);

  const duplicateClusters = useMemo(() => (drawerMode ? [] : detectDuplicateMemoryClusters(state.nodes)), [drawerMode, state.nodes]);

  const handleMergeDuplicates = async () => {
    if (mergingDuplicates || duplicateClusters.length === 0) return;
    setMergingDuplicates(true);
    let removedCount = 0;
    try {
      for (const cluster of duplicateClusters) {
        const mergedTags = Array.from(new Set([...cluster.primary.tags, ...cluster.duplicates.flatMap((d) => d.tags)]))
          .slice(0, ASSISTANT_MEMORY_LIMITS.maxTagsPerNode);
        const shouldPin = cluster.primary.pinned || cluster.duplicates.some((d) => d.pinned);
        if (mergedTags.length !== cluster.primary.tags.length || shouldPin !== cluster.primary.pinned) {
          await updateAssistantMemory(cluster.primary.id, { tags: mergedTags, pinned: shouldPin });
        }
        for (const dup of cluster.duplicates) {
          await deleteAssistantMemory(dup.id);
          removedCount += 1;
        }
      }
      toast(`已合并清理 ${removedCount} 条相似重复记忆`);
    } catch (err) {
      toast(assistantActionError(err, "合并重复记忆失败"), true);
    } finally {
      setMergingDuplicates(false);
    }
  };

  const handlePruneStale = async () => {
    if (pruningStale) return;
    setPruningStale(true);
    try {
      const res = await pruneStaleAssistantMemories(24);
      toast(
        res.archived > 0
          ? `已归档 ${res.archived} 条超过 24 小时的临时动态`
          : "暂无超过 24 小时的过期临时动态",
      );
    } catch (err) {
      toast(assistantActionError(err, "归档过期临时动态失败"), true);
    } finally {
      setPruningStale(false);
    }
  };

  const handleConsolidate = async () => {
    if (consolidating) return;
    setConsolidating(true);
    try {
      const res = await consolidateAssistantMemories(24);
      const changed = res.archived + res.merged + res.prunedEdges + res.promoted;
      toast(
        changed > 0
          ? `睡眠整理完成：归档 ${res.archived} 条、融合去重 ${res.merged} 条、清理噪声边 ${res.prunedEdges} 条`
          : "记忆库当前已很干净，无需整理",
      );
    } catch (err) {
      toast(assistantActionError(err, "睡眠整理失败"), true);
    } finally {
      setConsolidating(false);
    }
  };

  const handleConfirmReset = async () => {
    if (resetting) return;
    setResetting(true);
    try {
      const res = await resetAssistantMemories({ keepOwnerPinned: resetKeepOwnerPinned });
      setResetModalOpen(false);
      setSelectedId(null);
      setDrawerDetailOpen(false);
      setActiveCategoryId(null);
      toast(
        res.keptNodes > 0
          ? `已清理 ${res.removedNodes} 条噪声记忆与 ${res.removedEdges} 条连线，保留 ${res.keptNodes} 条核心偏好`
          : `已彻底清空 ${res.removedNodes} 条记忆与 ${res.removedEdges} 条连线`,
      );
    } catch (err) {
      toast(assistantActionError(err, "清空重建失败"), true);
    } finally {
      setResetting(false);
    }
  };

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
    for (const h of state.searchHits) map.set(h.node.id, h);
    return map;
  }, [state.searchHits]);

  const searchPathEdgeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const h of state.searchHits) {
      for (const eid of h.viaEdgeIds) ids.add(eid);
    }
    return ids;
  }, [state.searchHits]);

  const pinnedCount = useMemo(() => state.nodes.filter((n) => n.pinned).length, [state.nodes]);
  const reviewCount = useMemo(
    () => state.nodes.filter((n) => n.validity === "needs_review" || n.validity === "disputed").length,
    [state.nodes],
  );
  const agentSourceCount = useMemo(
    () => state.nodes.filter((n) => Boolean(n.sources?.some((s) => s.kind === "agent_turn"))).length,
    [state.nodes],
  );
  const taskLinkedCount = useMemo(
    () =>
      state.nodes.filter(
        (n) => Boolean(n.linkedTaskIds?.length) || Boolean(n.sources?.some((s) => s.kind === "calendar_task")),
      ).length,
    [state.nodes],
  );

  const portraitSummary = useMemo(
    () => (drawerMode ? buildAssistantPortraitSummary(state.nodes) : null),
    [drawerMode, state.nodes],
  );

  const directoryCategories = useMemo(
    () => (drawerMode ? buildMemoryDirectoryCategories(state.nodes) : []),
    [drawerMode, state.nodes],
  );

  const effectiveCategoryId = useMemo(() => {
    if (!drawerMode || !activeCategoryId) return null;
    if (activeCategoryId === "all") return "all";
    return directoryCategories.some((c) => c.id === activeCategoryId) ? activeCategoryId : null;
  }, [activeCategoryId, directoryCategories, drawerMode]);

  const activeDirectoryCategory = useMemo(
    () =>
      effectiveCategoryId && effectiveCategoryId !== "all"
        ? (directoryCategories.find((c) => c.id === effectiveCategoryId) ?? null)
        : null,
    [directoryCategories, effectiveCategoryId],
  );

  const drawerCategorySelectOptions = useMemo(() => {
    if (!drawerMode) return [];
    return [
      { value: "all", label: "全部记忆", badge: String(state.nodes.length), group: "总览" },
      ...directoryCategories.map((cat) => ({
        value: cat.id,
        label: cat.label,
        badge: String(cat.count),
        group: cat.kind === "lens" ? "核心维度" : "专题与项目",
      })),
    ];
  }, [directoryCategories, drawerMode, state.nodes.length]);

  const filteredNodes = useMemo(() => {
    const applyStudioBucket = (list: AssistantMemoryNode[]) =>
      !drawerMode && studioBucket !== "all"
        ? list.filter((n) => classifyMemoryStudioBucket(n) === studioBucket)
        : list;
    if (isSearchingActive) {
      const hitNodes = state.searchHits.map((h) => h.node);
      const matched = applyStudioBucket(filter === "all" ? hitNodes : filterMemoryNodes(hitNodes, filter));
      return sortBy === "default" ? matched : sortMemoryNodes(matched, sortBy);
    }
    if (drawerMode) {
      const base = activeDirectoryCategory ? activeDirectoryCategory.nodes : state.nodes;
      const matched = filter === "all" ? base : filterMemoryNodes(base, filter);
      return sortMemoryNodes(matched, sortBy);
    }
    return sortMemoryNodes(applyStudioBucket(filterMemoryNodes(state.nodes, filter)), sortBy);
  }, [activeDirectoryCategory, drawerMode, filter, isSearchingActive, sortBy, state.nodes, state.searchHits, studioBucket]);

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
        badge: n.category ?? "记忆",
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
        toast("已保存记忆");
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
        toast("已更新记忆");
      }
      setEditorMode("closed");
    } catch (err) {
      toast(assistantActionError(err, "保存失败"), true);
    } finally {
      setSavingForm(false);
    }
  };

  const togglePinSelected = async () => {
    if (!selectedNode) return;
    try {
      const nextPinned = !selectedNode.pinned;
      await updateAssistantMemory(selectedNode.id, { pinned: nextPinned });
      toast(nextPinned ? "已钉选" : "已取消钉选");
    } catch (err) {
      toast(assistantActionError(err, "更新失败"), true);
    }
  };

  const confirmDelete = async () => {
    if (!deletingNode) return;
    setDeletingBusy(true);
    try {
      await deleteAssistantMemory(deletingNode.id);
      if (selectedId === deletingNode.id) setSelectedId(null);
      setDeletingNode(null);
      toast("已删除");
    } catch (err) {
      toast(assistantActionError(err, "删除失败"), true);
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
      toast("请选择要关联的记忆", true);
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
      toast("已建立关联");
    } catch (err) {
      toast(assistantActionError(err, "建立关联失败"), true);
    } finally {
      setSavingEdge(false);
    }
  };

  const handleRemoveEdge = async (edgeId: string) => {
    try {
      await deleteAssistantMemoryEdge(edgeId);
      toast("已移除关联");
    } catch (err) {
      toast(assistantActionError(err, "移除关联失败"), true);
    }
  };

  const totalNodes = state.stats?.totalNodes ?? state.nodes.length;
  const totalEdges = state.stats?.totalEdges ?? state.edges.length;
  const engineTooltip = formatEngineLabel(state.stats);
  const editingOriginalFact = editingNodeId ? (nodeById.get(editingNodeId)?.fact ?? "") : "";
  const isFactChangedInEdit = editorMode === "edit" && draft.fact.trim() !== editingOriginalFact.trim();

  const drawerBaseNodes = useMemo(
    () => (activeDirectoryCategory ? activeDirectoryCategory.nodes : state.nodes),
    [activeDirectoryCategory, state.nodes],
  );
  const drawerBaseSummary = useMemo(() => computeMemoryMeshHitSummary(drawerBaseNodes), [drawerBaseNodes]);

  const drawerHitFilterItems: Array<{ id: MemoryFilterKey; label: string; count: number }> = [
    { id: "all", label: "全部", count: drawerBaseSummary.totalNodes },
    { id: "high_hit", label: "高命中", count: drawerBaseSummary.highHitNodes },
    { id: "needs_verification", label: "待验证", count: drawerBaseSummary.needsVerificationNodes },
    { id: "never_recalled", label: "尚未召回", count: drawerBaseSummary.neverRecalledNodes },
    { id: "unhit", label: "未命中", count: drawerBaseSummary.unhitNodes },
  ];

  const filterItems: Array<{ id: MemoryFilterKey; label: string; count: number }> = [
    { id: "all", label: "全部", count: state.nodes.length },
    { id: "high_hit", label: "高命中", count: utilizationStats.highHitNodes },
    { id: "needs_verification", label: "待验证", count: utilizationStats.needsVerificationNodes },
    { id: "never_recalled", label: "尚未召回", count: utilizationStats.neverRecalled },
    { id: "unhit", label: "未命中", count: utilizationStats.unhitNodes },
    { id: "pinned", label: "已钉选", count: pinnedCount },
    ...(agentSourceCount > 0 ? [{ id: "from_agent" as const, label: "Agent", count: agentSourceCount }] : []),
    ...(taskLinkedCount > 0 ? [{ id: "from_task" as const, label: "任务", count: taskLinkedCount }] : []),
    ...(reviewCount > 0 ? [{ id: "needs_review" as const, label: "待确认", count: reviewCount }] : []),
  ];

  return (
    <div className="amm-root" data-testid="assistant-memory-pane">
      {/* Single compact toolbar: Search + List/Graph switch + Refresh + New */}
      <div className="amm-toolbar">
        <div className="amm-search-wrap">
          <span className="amm-search-icon" aria-hidden="true">
            <Search size={14} />
          </span>
          <PocketInput
            className="amm-search-input"
            data-testid="memory-search-input"
            value={queryInput}
            onChange={(e) => handleQueryChange(e.target.value)}
            placeholder="搜索记忆…"
            aria-label="搜索记忆"
          />
          <div className="amm-search-right">
            {state.searching ? <span className="amm-search-status">搜索中…</span> : null}
            {isSearchingActive && !state.searching ? (
              <span className="amm-search-status" data-testid="memory-search-hit-count">
                {state.searchHits.length} 条
              </span>
            ) : null}
            {queryInput ? (
              <PocketIconButton
                size="sm"
                tooltip="清空搜索"
                data-testid="memory-search-clear"
                onClick={handleClearSearch}
              >
                <X size={13} />
              </PocketIconButton>
            ) : null}
          </div>
        </div>

        <div className="amm-view-switch" role="tablist" aria-label="记忆展示方式">
          <button type="button" role="tab" aria-selected={viewMode === "list"} data-testid="memory-view-list" className={viewMode === "list" ? "is-active" : ""} onClick={() => setViewMode("list")}>
            <List size={13} /><span>列表</span>
          </button>
          <button type="button" role="tab" aria-selected={viewMode === "graph"} data-testid="memory-view-graph" className={viewMode === "graph" ? "is-active" : ""} onClick={() => setViewMode("graph")}>
            <GitBranch size={13} /><span>关系图</span>
          </button>
        </div>
        <PocketIconButton size="sm" tooltip="刷新" disabled={state.loading} onClick={() => void loadAssistantMemories()}>
          <RefreshCw size={14} />
        </PocketIconButton>
        <PocketButton size="sm" variant="primary" data-testid="memory-create-btn" onClick={openCreateModal}>
          <Plus size={14} /><span>新建</span>
        </PocketButton>
      </div>

      {/* Quiet secondary bar & studio workbench: full-page Settings mode only (drawer uses 2-level portrait directory) */}
      {!drawerMode ? (
        <>
          <MemoryStudioQuickAdd onCreated={(nodeId) => { setSelectedId(nodeId); setStudioBucket("all"); setFilter("all"); setInlineEditing(false); }} />
          <MemoryStudioCategoryBar bucket={studioBucket} counts={studioBucketCounts} autoMemoryEnabled={autoMemoryEnabled} onSelect={(next) => { setStudioBucket(next); setViewMode("list"); }} />
          {utilizationStats.total > 0 ? (
            <section className="amm-hitrate-hero" data-testid="memory-hitrate-hero" aria-label="记忆命中率概览">
              <div className="amm-hitrate-card" data-testid="memory-stat-hitrate">
                <span className="amm-hitrate-label">整体命中率</span>
                <strong className="amm-hitrate-value mono" data-testid="memory-utilization-rate-pct">{utilizationStats.utilizationRatePct}%</strong>
                <span className="amm-hitrate-sub mono">采用 {utilizationStats.totalUseful} 次 · 召回 {utilizationStats.totalRecalls} 次</span>
              </div>
              <div className="amm-hitrate-card" data-testid="memory-stat-effective">
                <span className="amm-hitrate-label">高效采用</span>
                <strong className="amm-hitrate-value mono">{utilizationStats.highHitNodes} / {utilizationStats.activeNodes}</strong>
                <span className="amm-hitrate-sub">
                  实际采用 {utilizationStats.usefulNodes}/{utilizationStats.activeNodes} 条（{utilizationStats.effectivePct}%） · 曾被召回 {utilizationStats.ratePct}%（{utilizationStats.recalled}/{utilizationStats.activeNodes}）
                </span>
              </div>
              <div className="amm-hitrate-card" data-testid="memory-stat-distribution">
                <span className="amm-hitrate-label">命中分布</span>
                <div className="amm-hitrate-dist-row">
                  <button type="button" className={`amm-hitrate-chip${filter === "high_hit" ? " is-active" : ""}`} data-testid="memory-quick-high-hit" onClick={() => { handleClearSearch(); setStudioBucket("all"); setFilter("high_hit"); setSortBy("useful_desc"); }}>
                    <span>高命中</span><span className="mono">{utilizationStats.highHitNodes}</span>
                  </button>
                  <button type="button" className={`amm-hitrate-chip${filter === "needs_verification" ? " is-active" : ""}`} data-testid="memory-quick-needs-verification" onClick={() => { handleClearSearch(); setStudioBucket("all"); setFilter("needs_verification"); setSortBy("recall_desc"); }}>
                    <span>待验证</span><span className="mono">{utilizationStats.needsVerificationNodes}</span>
                  </button>
                  <button type="button" className={`amm-hitrate-chip${filter === "never_recalled" ? " is-active" : ""}`} data-testid="memory-quick-never-recalled" onClick={() => { handleClearSearch(); setStudioBucket("all"); setFilter("never_recalled"); setSortBy("default"); }}>
                    <span>尚未召回</span><span className="mono">{utilizationStats.neverRecalled}</span>
                  </button>
                </div>
                <span className="amm-hitrate-sub">点按快速按命中效率筛选</span>
              </div>
            </section>
          ) : null}
          <MemoryDuplicateBanner clusters={duplicateClusters} busy={mergingDuplicates} onMergeAll={() => void handleMergeDuplicates()} onSelectNode={(id) => { setSelectedId(id); setStudioBucket("all"); setFilter("all"); setInlineEditing(false); }} />

          <div className="amm-subbar">
            <div className="amm-filters" role="group" aria-label="筛选记忆">
              {filterItems.map((opt) => {
                const active = filter === opt.id;
                return (
                  <button key={opt.id} type="button" className={`amm-filter-tab${active ? " is-active" : ""}`} aria-pressed={active} data-testid={`memory-filter-${opt.id}`} onClick={() => setFilter(opt.id)}>
                    <span>{opt.label}</span><span className="amm-filter-count">{opt.count}</span>
                  </button>
                );
              })}
            </div>
            <div className="amm-subbar-right">
              <div className="amm-sort-wrap" data-testid="memory-sort-select">
                <PocketSelect size="sm" ariaLabel="按命中效率排序" value={sortBy} options={[...MEMORY_SORT_OPTIONS]} onValueChange={(next) => setSortBy(next as MemorySortKey)} />
              </div>
              <span className="amm-quiet-summary" data-testid="memory-stats-summary" title={`云端记忆同步 · ${engineTooltip}`}>
                {`${totalNodes} 条记忆 · ${totalEdges} 关联`}
              </span>
            </div>
          </div>

          {utilizationStats.total > 0 ? (
            <div className="amm-util-bar" data-testid="memory-utilization-bar">
              <div className="amm-util-metrics">
                <span>长期沉淀 <strong>{utilizationStats.durable}</strong>（核心常驻 {utilizationStats.coreNodes} · 按需 {utilizationStats.archivalNodes}）</span>
                <span className="amm-util-sep" aria-hidden="true">·</span>
                <span>临时动态 <strong>{utilizationStats.transient}</strong></span>
                <span className="amm-util-sep" aria-hidden="true">·</span>
                <span>曾被召回 <strong>{utilizationStats.ratePct}%</strong>（{utilizationStats.recalled}/{utilizationStats.activeNodes}）</span>
                <span className="amm-util-sep" aria-hidden="true">·</span>
                <span>实际命中 <strong>{utilizationStats.effectivePct}%</strong></span>
              </div>
              <div className="amm-util-actions">
                {utilizationStats.transient > 0 ? (
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    data-testid="memory-prune-stale-btn"
                    disabled={pruningStale}
                    onClick={() => void handlePruneStale()}
                  >
                    <span>{pruningStale ? "归档中…" : "归档过期动态"}</span>
                  </PocketButton>
                ) : null}
                <PocketButton
                  size="sm"
                  variant="ghost"
                  data-testid="memory-consolidate-btn"
                  disabled={consolidating}
                  onClick={() => void handleConsolidate()}
                >
                  <span>{consolidating ? "整理中…" : "睡眠整理"}</span>
                </PocketButton>
                <PocketButton
                  size="sm"
                  variant="ghost"
                  data-testid="memory-reset-btn"
                  disabled={resetting}
                  onClick={() => setResetModalOpen(true)}
                >
                  <span>清空重建</span>
                </PocketButton>
              </div>
            </div>
          ) : null}
        </>
      ) : null}

      {state.error ? (
        <div className="amm-error-banner" role="alert">
          <span>{assistantActionError(new Error(state.error), "无法读取记忆，请重试")}</span>
          <PocketButton size="sm" variant="soft" onClick={() => void loadAssistantMemories()}>
            重试
          </PocketButton>
        </div>
      ) : null}

      {/* Mode A: Drawer Scalable 2-Level Directory / Full-Page Editorial Master-Detail */}
      {viewMode === "list" ? (
        drawerMode && !drawerDetailOpen && !isSearchingActive && !effectiveCategoryId ? (
          state.nodes.length === 0 ? (
            <div className="amm-empty-card" data-testid="assistant-memory-list">
              <span>还没有记录，点右上角「新建」或聊天时让小羊记下</span>
            </div>
          ) : (
            <div className="amm-drawer-overview">
              {portraitSummary ? (
                <section className="amm-portrait-hero" data-testid="memory-portrait-hero" aria-label="它眼中的你">
                  <div className="amm-portrait-head">
                    <span className="amm-portrait-eyebrow">它眼中的你</span>
                    <span className="amm-portrait-count" data-testid="memory-stats-summary">
                      {totalNodes} 条记忆
                    </span>
                  </div>
                  <p className="amm-portrait-summary">{portraitSummary.headline}</p>
                  {portraitSummary.chips.length > 0 ? (
                    <div className="amm-portrait-chips">
                      {portraitSummary.chips.map((chip) => (
                        <span key={chip} className="amm-portrait-chip">
                          {chip}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </section>
              ) : null}

              {utilizationStats.total > 0 ? (
                <section
                  className="amm-drawer-hit-card"
                  data-testid="memory-drawer-hit-summary"
                  aria-label="记忆命中率统计"
                >
                  <div className="amm-drawer-hit-head">
                    <span className="amm-drawer-hit-title">记忆命中率</span>
                    <span className="amm-drawer-hit-rate mono" data-testid="memory-drawer-hit-rate-value">
                      {utilizationStats.utilizationRatePct}%
                    </span>
                  </div>
                  <div className="amm-drawer-hit-metrics">
                    <span>
                      实际命中 <strong className="mono">{utilizationStats.effectivePct}%</strong>（{utilizationStats.usefulNodes}/{utilizationStats.activeNodes} 条）
                    </span>
                    <span className="amm-util-sep" aria-hidden="true">·</span>
                    <span>
                      曾被召回 <strong className="mono">{utilizationStats.ratePct}%</strong>（{utilizationStats.recalled}/{utilizationStats.activeNodes} 条）
                    </span>
                    <span className="amm-util-sep" aria-hidden="true">·</span>
                    <span className="mono">
                      采用 {utilizationStats.totalUseful} 次 / 召回 {utilizationStats.totalRecalls} 次
                    </span>
                  </div>
                  <div className="amm-drawer-hit-actions">
                    <button
                      type="button"
                      className="amm-drawer-jump-btn"
                      data-testid="memory-drawer-jump-top-useful"
                      onClick={() => {
                        setActiveCategoryId("all");
                        setFilter(utilizationStats.highHitNodes > 0 ? "high_hit" : "all");
                        setSortBy("useful_desc");
                        setDrawerDetailOpen(false);
                      }}
                    >
                      <span>高效利用（Top 采用）</span>
                      <span className="amm-drawer-jump-count mono">{utilizationStats.highHitNodes}</span>
                    </button>
                    <button
                      type="button"
                      className="amm-drawer-jump-btn"
                      data-testid="memory-drawer-jump-unhit"
                      onClick={() => {
                        setActiveCategoryId("all");
                        setFilter("unhit");
                        setSortBy("recall_desc");
                        setDrawerDetailOpen(false);
                      }}
                    >
                      <span>从未命中</span>
                      <span className="amm-drawer-jump-count mono">{utilizationStats.unhitNodes}</span>
                    </button>
                  </div>
                </section>
              ) : null}

              <section className="amm-dir-section" data-testid="memory-lens-grid" aria-label="记忆分类目录">
                <div className="amm-dir-section-head">
                  <span className="amm-dir-section-title">分类目录（{directoryCategories.length}）</span>
                  <button
                    type="button"
                    className="amm-dir-all-btn"
                    data-testid="memory-dir-view-all"
                    onClick={() => {
                      setActiveCategoryId("all");
                      setFilter("all");
                      setSortBy("default");
                      setDrawerDetailOpen(false);
                    }}
                  >
                    查看全部
                  </button>
                </div>

                <div className="amm-dir-list">
                  {(dirExpanded
                    ? directoryCategories
                    : directoryCategories.slice(0, MAX_VISIBLE_DIR_CATEGORIES)
                  ).map((cat) => (
                    <button
                      key={cat.id}
                      type="button"
                      className="amm-dir-row"
                      data-testid={cat.testId}
                      onClick={() => {
                        setActiveCategoryId(cat.id);
                        setFilter("all");
                        setSortBy("default");
                        setDrawerDetailOpen(false);
                      }}
                    >
                      <span className="amm-dir-row-icon" aria-hidden="true">
                        {renderDirectoryCategoryIcon(cat)}
                      </span>
                      <span className="amm-dir-row-main">
                        <span className="amm-dir-row-label">{cat.label}</span>
                        <span className="amm-dir-row-preview truncate">
                          {cat.preview || cat.description}
                        </span>
                      </span>
                      <span className="amm-dir-row-right">
                        <span className="amm-dir-row-count">{cat.count}</span>
                        <ChevronRight size={14} className="amm-dir-row-chevron" aria-hidden="true" />
                      </span>
                    </button>
                  ))}

                  {directoryCategories.length > MAX_VISIBLE_DIR_CATEGORIES ? (
                    <button
                      type="button"
                      className="amm-dir-expand-btn"
                      data-testid="memory-lens-expand-more"
                      aria-expanded={dirExpanded}
                      onClick={() => setDirExpanded((prev) => !prev)}
                    >
                      <span>
                        {dirExpanded
                          ? `收起其余 ${directoryCategories.length - MAX_VISIBLE_DIR_CATEGORIES} 个分类`
                          : `展开其余 ${directoryCategories.length - MAX_VISIBLE_DIR_CATEGORIES} 个分类`}
                      </span>
                      <ChevronDown
                        size={13}
                        className={`amm-dir-expand-chevron${dirExpanded ? " is-open" : ""}`}
                        aria-hidden="true"
                      />
                    </button>
                  ) : null}
                </div>
              </section>

              <details className="amm-drawer-maint" data-testid="memory-drawer-maintenance">
                <summary className="amm-more-summary">
                  <span>整理与维护</span>
                  <ChevronDown size={13} className="amm-more-chevron" />
                </summary>
                <div className="amm-drawer-maint-body">
                  <div className="amm-util-actions">
                    {utilizationStats.transient > 0 ? (
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        data-testid="memory-prune-stale-btn"
                        disabled={pruningStale}
                        onClick={() => void handlePruneStale()}
                      >
                        <span>{pruningStale ? "归档中…" : "清理过期动态"}</span>
                      </PocketButton>
                    ) : null}
                    <PocketButton
                      size="sm"
                      variant="ghost"
                      data-testid="memory-consolidate-btn"
                      disabled={consolidating}
                      onClick={() => void handleConsolidate()}
                    >
                      <span>{consolidating ? "整理中…" : "睡眠整理"}</span>
                    </PocketButton>
                    <PocketButton
                      size="sm"
                      variant="ghost"
                      data-testid="memory-reset-btn"
                      disabled={resetting}
                      onClick={() => setResetModalOpen(true)}
                    >
                      <span>清空重建</span>
                    </PocketButton>
                  </div>
                </div>
              </details>
            </div>
          )
        ) : (
        <div className={`amm-workspace${drawerMode ? " is-drawer-mode" : ""}`}>
          {drawerMode && !drawerDetailOpen && !isSearchingActive && effectiveCategoryId ? (
            <>
              <div className="amm-dir-subhead" data-testid="memory-dir-subhead">
                <button
                  type="button"
                  className="amm-drawer-back"
                  data-testid="memory-dir-back-btn"
                  onClick={() => {
                    setActiveCategoryId(null);
                    setFilter("all");
                    setSortBy("default");
                  }}
                >
                  <ArrowLeft size={13} />
                  <span>全部分类</span>
                </button>
                <div className="amm-dir-select-wrap" data-testid="memory-category-select">
                  <PocketSelect
                    size="sm"
                    ariaLabel="切换记忆分类"
                    value={effectiveCategoryId}
                    options={drawerCategorySelectOptions}
                    onValueChange={(nextId) => {
                      setActiveCategoryId(nextId);
                      setDrawerDetailOpen(false);
                    }}
                  />
                </div>
              </div>
              <div className="amm-drawer-controls" data-testid="memory-drawer-controls">
                <div className="amm-filters" role="group" aria-label="按命中效率筛选">
                  {drawerHitFilterItems.map((opt) => {
                    const active = filter === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        className={`amm-filter-tab${active ? " is-active" : ""}`}
                        aria-pressed={active}
                        data-testid={`memory-drawer-filter-${opt.id}`}
                        onClick={() => setFilter(opt.id)}
                      >
                        <span>{opt.label}</span>
                        <span className="amm-filter-count">{opt.count}</span>
                      </button>
                    );
                  })}
                </div>
                <div className="amm-sort-wrap" data-testid="memory-sort-select">
                  <PocketSelect
                    size="sm"
                    ariaLabel="按命中效率排序"
                    value={sortBy}
                    options={[...MEMORY_SORT_OPTIONS]}
                    onValueChange={(next) => setSortBy(next as MemorySortKey)}
                  />
                </div>
              </div>
            </>
          ) : null}
          {drawerMode && !drawerDetailOpen && isSearchingActive && filter !== "all" ? (
            <div className="amm-drawer-search-filter-bar" data-testid="memory-drawer-search-filter-bar">
              <span className="amm-drawer-search-filter-text">
                当前搜索叠加了「
                {drawerHitFilterItems.find((item) => item.id === filter)?.label ??
                  filterItems.find((item) => item.id === filter)?.label ??
                  filter}
                」筛选
              </span>
              <button
                type="button"
                className="amm-drawer-search-clear-btn"
                data-testid="memory-drawer-clear-filter-btn"
                onClick={() => setFilter("all")}
              >
                显示全部结果
              </button>
            </div>
          ) : null}
          {filteredNodes.length === 0 ? (
            <div className="amm-empty-card" data-testid="assistant-memory-list">
              <span>
                {isSearchingActive
                  ? filter !== "all" && state.searchHits.length > 0
                    ? `当前命中筛选下暂无搜索结果（共搜到 ${state.searchHits.length} 条）`
                    : "没有找到相关记忆"
                  : filter !== "all"
                    ? "当前命中筛选下暂无记忆"
                    : "还没有记录，点右上角「新建」或聊天时让小羊记下"}
              </span>
              {filter !== "all" || studioBucket !== "all" ? (
                <PocketButton size="sm" variant="soft" onClick={() => { setFilter("all"); setStudioBucket("all"); }}>
                  {isSearchingActive ? "显示全部结果" : "查看全部"}
                </PocketButton>
              ) : null}
            </div>
          ) : (
          <>
          {(!drawerMode || !drawerDetailOpen) ? (
          <div className="amm-list-col" data-testid="assistant-memory-list">
            {filteredNodes.map((node) => {
                const selected = !drawerMode && node.id === effectiveSelectedId;
                const hit = hitByNodeId.get(node.id);
                const hitBucket = classifyMemoryHitBucket(node);
                const usagePairText = formatMemoryUsagePair(node);
                const hitBadgeText = formatMemoryHitRateBadge(node);
                const neighborCount = state.edges.reduce(
                  (acc, e) => (e.sourceId === node.id || e.targetId === node.id ? acc + 1 : acc),
                  0,
                );
                const displayTitle = stripMemoryMarkdownNoise(node.summary || node.fact);
                const rawExcerpt = node.summary && node.fact && node.fact.trim() !== node.summary.trim() ? node.fact.trim() : null;
                const excerpt = rawExcerpt ? stripMemoryMarkdownNoise(rawExcerpt) : null;
                const metaSourceLabel = drawerMode ? formatHumanMemorySourceLabel(node) : formatMemoryNodeSourceBrief(node);
                return (
                  <button
                    key={node.id}
                    type="button"
                    className={`amm-item${selected ? " is-selected" : ""}`}
                    data-testid={`memory-list-item-${node.id}`}
                    data-useful-count={normalizeMemoryHitCount(node.usefulCount)}
                    data-recall-count={normalizeMemoryHitCount(node.recallCount)}
                    aria-pressed={selected}
                    onClick={() => {
                      setSelectedId(node.id);
                      setAddingEdge(false);
                      setInlineEditing(false);
                      if (drawerMode) setDrawerDetailOpen(true);
                    }}
                  >
                    <div className="amm-item-top">
                      <span className="amm-item-title">{displayTitle}</span>
                      {hit ? (
                        <span className={`amm-hop-tag hop-${Math.min(2, hit.hop)}`} data-testid={`memory-hop-badge-${node.id}`}>
                          {hit.hop === 0 ? "直连" : "联想"}
                        </span>
                      ) : node.pinned ? (
                        <Pin size={11.5} aria-label="已钉选" className="amm-item-pin" />
                      ) : null}
                    </div>
                    {excerpt ? <p className={drawerMode ? "amm-item-excerpt" : "ams-card-excerpt"}>{excerpt}</p> : null}
                    <div className="amm-item-usage" data-testid={`memory-item-usage-${node.id}`}>
                      <span className="amm-item-usage-counts mono">{usagePairText}</span>
                      <span className={`amm-hit-pill is-${hitBucket}`} data-testid={`memory-item-hitrate-${node.id}`}>
                        {hitBadgeText}
                      </span>
                    </div>
                    <div className="amm-item-meta">
                      <span>{node.category || getMemoryStudioBucketLabel(classifyMemoryStudioBucket(node))}</span>
                      {metaSourceLabel ? (<><span>·</span><span className="truncate">{metaSourceLabel}</span></>) : null}
                      {drawerMode ? (<><span>·</span><span>{formatMemoryTimestamp(node.updatedAt)}</span></>) : neighborCount > 0 ? (<><span>·</span><span>{neighborCount} 关联</span></>) : null}
                      {node.validity === "needs_review" || node.validity === "disputed" ? (<><span>·</span><span className="amm-meta-warn">{VALIDITY_LABELS[node.validity]}</span></>) : null}
                    </div>
                  </button>
                );
              })}
          </div>
          ) : null}

          {(!drawerMode || drawerDetailOpen) ? (
          <section className="amm-detail-col" data-testid="assistant-memory-detail" aria-label="记忆详情">
            {drawerMode ? (
              <div className="amm-drawer-detail-bar">
                <button
                  type="button"
                  className="amm-drawer-back"
                  data-testid="memory-drawer-back-btn"
                  onClick={() => setDrawerDetailOpen(false)}
                >
                  <ArrowLeft size={13} />
                  <span>返回列表</span>
                </button>
              </div>
            ) : null}
            {!selectedNode ? (
              <div className="amm-empty-state">
                <span>选择左侧一条记忆查看详情</span>
              </div>
            ) : (
              <>
                <div className="amm-detail-head">
                  <div className="amm-detail-title-wrap">
                    <h3 className="amm-detail-summary">{selectedNode.summary || "记忆详情"}</h3>
                    <div className="amm-detail-meta-line">
                      <span>{selectedNode.category || "记忆"}</span>
                      <span>·</span>
                      <span>{TEMPORAL_KIND_LABELS[selectedNode.temporalKind]}</span>
                      <span>·</span>
                      <span>更新于 {formatMemoryTimestamp(selectedNode.updatedAt)}</span>
                      {selectedNode.validity === "needs_review" || selectedNode.validity === "disputed" ? (
                        <PocketBadge tone={selectedNode.validity === "disputed" ? "blush" : "warn"}>
                          {VALIDITY_LABELS[selectedNode.validity]}
                        </PocketBadge>
                      ) : null}
                    </div>
                  </div>

                  <div className="amm-detail-actions">
                    <PocketIconButton
                      size="sm"
                      tooltip={selectedNode.pinned ? "取消钉选" : "钉选"}
                      data-testid="memory-pin-toggle-btn"
                      onClick={() => void togglePinSelected()}
                    >
                      {selectedNode.pinned ? <PinOff size={14} /> : <Pin size={14} />}
                    </PocketIconButton>
                    <PocketIconButton
                      size="sm"
                      tooltip={inlineEditing ? "退出行内编辑" : "行内编辑"}
                      data-testid="memory-edit-btn"
                      onClick={() => (drawerMode ? openEditModal(selectedNode) : setInlineEditing((v) => !v))}
                    >
                      <Pencil size={14} />
                    </PocketIconButton>
                    <PocketIconButton
                      size="sm"
                      className="amm-danger-icon-btn"
                      tooltip="删除"
                      data-testid="memory-delete-btn"
                      onClick={() => setDeletingNode(selectedNode)}
                    >
                      <Trash2 size={14} />
                    </PocketIconButton>
                  </div>
                </div>

                {!drawerMode && inlineEditing ? (
                  <MemoryInlineEditor
                    key={selectedNode.id}
                    node={selectedNode}
                    onClose={() => setInlineEditing(false)}
                    onOpenFullModal={() => {
                      setInlineEditing(false);
                      openEditModal(selectedNode);
                    }}
                  />
                ) : (
                  <p className="amm-detail-fact">{selectedNode.fact}</p>
                )}

                <div className="amm-detail-usage" data-testid="memory-detail-usage">
                  <div className="amm-detail-usage-main">
                    <span className="amm-detail-usage-counts mono">
                      {formatMemoryUsagePair(selectedNode)}
                    </span>
                    <span className={`amm-hit-pill is-${classifyMemoryHitBucket(selectedNode)}`}>
                      {formatMemoryHitRateBadge(selectedNode)}
                    </span>
                  </div>
                  <div className="amm-detail-usage-times">
                    <span>
                      最近采用：{selectedNode.lastUsedAt ? formatMemoryTimestamp(selectedNode.lastUsedAt) : "尚未采用"}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>
                      最近召回：{selectedNode.lastRecalledAt ? formatMemoryTimestamp(selectedNode.lastRecalledAt) : "尚未召回"}
                    </span>
                  </div>
                </div>

                {selectedNode.tags.length > 0 ? (
                  <div className="amm-tags-row">
                    {selectedNode.tags.map((tag) => (
                      <span key={tag} className="amm-tag">
                        #{tag}
                      </span>
                    ))}
                  </div>
                ) : null}

                {/* Quiet single-line associative path hint only during search */}
                {selectedHit && selectedHit.viaNodeIds.length > 0 ? (
                  <div className="amm-via-line" data-testid="memory-search-breakdown">
                    <span>{formatHopLabel(selectedHit.hop)} · 经由</span>
                    {selectedHit.viaNodeIds.map((vid) => {
                      const viaNode = nodeById.get(vid);
                      return (
                        <button
                          key={vid}
                          type="button"
                          className="amm-via-link"
                          onClick={() => setSelectedId(vid)}
                        >
                          「{viaNode?.summary || viaNode?.fact.slice(0, 12) || vid}」
                        </button>
                      );
                    })}
                    <span>关联命中</span>
                  </div>
                ) : null}

                {selectedNode.falsifiedBy ? (
                  <div className="amm-conflict-box" role="note">
                    <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: 2 }} />
                    <span>{selectedNode.falsifiedBy}</span>
                  </div>
                ) : null}

                {/* Deduplicated provenance sources & bound calendar tasks with one-click jump */}
                {(selectedNode.sources?.length || selectedNode.linkedTaskIds?.length) ? (
                  <div className="amm-provenance-row" data-testid="memory-provenance-bar">
                    {(() => {
                      const seen = new Set<string>();
                      const uniqueSources = (selectedNode.sources ?? []).filter((src) => {
                        const k = src.agentKey
                          ? `a:${src.agentKey}`
                          : src.taskId
                            ? `t:${src.taskId}`
                            : `m:${formatMemorySourceLabel(src)}`;
                        if (seen.has(k)) return false;
                        seen.add(k);
                        return true;
                      });
                      return uniqueSources.slice(0, 4).map((src, idx) => {
                        const label = formatMemorySourceLabel(src);
                        if (src.agentKey) {
                          return (
                            <button
                              key={`${src.kind}-${src.agentKey}-${idx}`}
                              type="button"
                              className="amm-provenance-chip is-clickable"
                              data-testid="memory-source-agent-jump"
                              title={src.excerpt || label}
                              onClick={() => {
                                closeSettingsFrame();
                                openAgentTab(src.agentKey!, "chat");
                              }}
                            >
                              <Bot size={12} />
                              <span className="truncate">{label}</span>
                              <ArrowUpRight size={11.5} />
                            </button>
                          );
                        }
                        if (src.taskId) {
                          return (
                            <button
                              key={`${src.kind}-${src.taskId}-${idx}`}
                              type="button"
                              className="amm-provenance-chip is-clickable"
                              data-testid="memory-source-task-jump"
                              title={src.excerpt || label}
                              onClick={() => {
                                closeSettingsFrame();
                                openTasksTab();
                              }}
                            >
                              <Calendar size={12} />
                              <span className="truncate">{label}</span>
                              <ArrowUpRight size={11.5} />
                            </button>
                          );
                        }
                        return (
                          <span key={`${src.kind}-${src.at}-${idx}`} className="amm-provenance-chip" title={src.excerpt || label}>
                            <MessageSquare size={12} />
                            <span className="truncate">{label}</span>
                          </span>
                        );
                      });
                    })()}
                    {(selectedNode.linkedTaskIds ?? [])
                      .filter((tid) => !(selectedNode.sources ?? []).some((s) => s.taskId === tid))
                      .slice(0, 3)
                      .map((tid) => (
                        <button
                          key={`task-${tid}`}
                          type="button"
                          className="amm-provenance-chip is-clickable"
                          data-testid="memory-linked-task-jump"
                          onClick={() => {
                            closeSettingsFrame();
                            openTasksTab();
                          }}
                        >
                          <Calendar size={12} />
                          <span className="truncate">关联任务</span>
                          <ArrowUpRight size={11.5} />
                        </button>
                      ))}
                  </div>
                ) : null}

                {/* Associative Neighbors: quiet collapsed fold in drawerMode; full section in Settings */}
                {drawerMode ? (
                  selectedNeighbors.length > 0 ? (
                    <details className="amm-more" data-testid="memory-neighbors">
                      <summary className="amm-more-summary">
                        <span>相关记忆（{selectedNeighbors.length}）</span>
                        <ChevronDown size={13} className="amm-more-chevron" />
                      </summary>
                      <div className="amm-more-body">
                        <div className="amm-neighbor-list">
                          {selectedNeighbors.slice(0, 8).map(({ edge, other }) => (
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
                                <span className="amm-neighbor-label">{other.summary || other.fact}</span>
                                <ArrowUpRight size={12.5} className="amm-neighbor-arrow" />
                              </button>
                              <PocketIconButton
                                size="sm"
                                tooltip="移除关联"
                                data-testid={`memory-edge-remove-${edge.id}`}
                                onClick={() => void handleRemoveEdge(edge.id)}
                              >
                                <X size={12.5} />
                              </PocketIconButton>
                            </div>
                          ))}
                        </div>
                      </div>
                    </details>
                  ) : null
                ) : (
                <div className="amm-section" data-testid="memory-neighbors">
                  <div className="amm-section-head">
                    <span className="amm-section-title">
                      <Link2 size={13} />
                      <span>关联记忆（{selectedNeighbors.length}）</span>
                    </span>
                    {edgeTargetOptions.length > 0 ? (
                      <PocketButton
                        size="sm"
                        variant="ghost"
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
                          placeholder="选择记忆"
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
                        placeholder="关联说明（可选）"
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
                          {savingEdge ? "保存中…" : "确认"}
                        </PocketButton>
                      </div>
                    </div>
                  ) : null}

                  {selectedNeighbors.length === 0 ? (
                    <div className="amm-empty-inline">暂无关联记忆</div>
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
                            <span className="amm-neighbor-label">{other.summary || other.fact}</span>
                            <span className={`amm-neighbor-rel rel-${edge.relation}`}>
                              {EDGE_RELATION_LABELS[edge.relation]}
                            </span>
                            <ArrowUpRight size={12.5} className="amm-neighbor-arrow" />
                          </button>
                          <PocketIconButton
                            size="sm"
                            tooltip="移除关联"
                            data-testid={`memory-edge-remove-${edge.id}`}
                            onClick={() => void handleRemoveEdge(edge.id)}
                          >
                            <X size={12.5} />
                          </PocketIconButton>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                )}

                {/* Collapsible Details: shown in Settings pane; omitted in drawerMode to keep drawer distraction-free */}
                {!drawerMode ? (
                <details className="amm-more" data-testid="memory-details-drawer">
                  <summary className="amm-more-summary">
                    <span>
                      详细信息 · 可信度 {formatMemoryPercent(selectedNode.confidence)} · {formatMemoryUsagePair(selectedNode)}
                    </span>
                    <ChevronDown size={13} className="amm-more-chevron" />
                  </summary>
                  <div className="amm-more-body">
                    <div className="amm-metrics-grid" data-testid="memory-salience-confidence">
                      <div className="amm-meter">
                        <div className="amm-meter-head">
                          <span>显著度</span>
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
                          {TIER_LABELS[selectedNode.tier]} · {formatMemoryUsagePair(selectedNode)}
                        </div>
                      </div>

                      <div className="amm-meter">
                        <div className="amm-meter-head">
                          <span>可信度</span>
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
                          {AUTHORITY_LABELS[selectedNode.authority]} · {selectedNode.sourceCount} 条证据
                        </div>
                      </div>
                    </div>

                    {selectedNode.appliesTo ? (
                      <div className="amm-more-kv">适用场景：{selectedNode.appliesTo}</div>
                    ) : null}
                    {selectedNode.sourceQuote ? (
                      <div className="amm-more-kv">来源摘录：「{selectedNode.sourceQuote}」</div>
                    ) : null}

                    {selectedNode.evolution && selectedNode.evolution.length > 0 ? (
                      <div className="amm-evo-block" data-testid="memory-evolution-timeline">
                        <div className="amm-evo-title">
                          <History size={12} />
                          <span>记忆演化</span>
                        </div>
                        {selectedNode.evolution.map((ev, idx) => {
                          const nextFact =
                            selectedNode.evolution?.[idx + 1]?.previousFact ?? selectedNode.fact;
                          return (
                            <div key={`${ev.at}-${ev.version}-${idx}`} className="amm-evo-item">
                              <span>曾觉得「{ev.previousFact}」→ 现在觉得「{nextFact}」</span>
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                </details>
                ) : null}
              </>
            )}
          </section>
          ) : null}
          </>
          )}
        </div>
        )
      ) : (
        /* Mode B: Clean Pill-Node Associative Mesh Graph (zero lines crossing text) */
        <section className="amm-graph-panel" aria-label="记忆关系图">
          <div className="amm-graph-canvas-wrap">
            {layout.nodes.length === 0 ? (
              <div className="amm-empty-state">
                <span>{state.loading ? "加载中…" : "暂无可展示的记忆节点"}</span>
              </div>
            ) : (
              <svg
                className="amm-graph-svg"
                data-testid="assistant-memory-graph"
                viewBox={`0 0 ${layout.width} ${layout.height}`}
                role="img"
                aria-label={`记忆关系图，共 ${layout.nodes.length} 条记忆与 ${layout.edges.length} 条关联`}
              >
                {/* Layer 1: Soft hairline curves strictly behind opaque pill nodes */}
                <g className="amm-graph-edges">
                  {layout.edges.map((le) => {
                    const isSearchPath = isSearchingActive && searchPathEdgeIds.has(le.id);
                    const isSearchSubgraph =
                      isSearchingActive && hitByNodeId.has(le.sourceId) && hitByNodeId.has(le.targetId);
                    const isDirect = !isSearchingActive && neighborhood.directEdgeIds.has(le.id);
                    const isDimmed = isSearchingActive
                      ? !isSearchPath && !isSearchSubgraph
                      : Boolean(effectiveSelectedId) && !isDirect;
                    const cls = [
                      "amm-graph-edge",
                      `rel-${le.edge.relation}`,
                      isSearchPath || isDirect ? "is-direct" : "",
                      isDimmed ? "is-dimmed" : "",
                    ]
                      .filter(Boolean)
                      .join(" ");
                    return (
                      <path key={le.id} d={le.path} className={cls} data-edge-id={le.id} data-relation={le.edge.relation}>
                        <title>{EDGE_RELATION_LABELS[le.edge.relation]}</title>
                      </path>
                    );
                  })}
                </g>

                {/* Layer 2: Opaque rounded pill cards so no edge ever slices through text */}
                <g className="amm-graph-nodes">
                  {layout.nodes.map((ln) => {
                    const isSelected = ln.id === effectiveSelectedId;
                    const hit = hitByNodeId.get(ln.id);
                    const isNeighbor = neighborhood.directIds.has(ln.id);
                    const isDimmed = isSearchingActive
                      ? !hit
                      : Boolean(effectiveSelectedId) && !isSelected && !isNeighbor;
                    const pillText = clipNodePillLabel(ln.node.summary || ln.node.fact);
                    const pillW = estimatePillWidth(pillText);
                    const halfW = pillW / 2;
                    const halfH = COMPACT_GRAPH_PILL_HEIGHT / 2;
                    const cls = [
                      "amm-graph-pill",
                      isSelected ? "is-selected" : "",
                      isNeighbor && !isSelected ? "is-neighbor" : "",
                      hit ? `is-hit-${Math.min(2, hit.hop)}` : "",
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
                        <title>{ln.node.fact}</title>
                        <rect
                          className="amm-graph-pill-bg"
                          x={-halfW}
                          y={-halfH}
                          width={pillW}
                          height={COMPACT_GRAPH_PILL_HEIGHT}
                          rx={halfH}
                        />
                        <text className="amm-graph-pill-text" y={0.5}>
                          {pillText}
                        </text>
                      </g>
                    );
                  })}
                </g>
              </svg>
            )}
          </div>

          {selectedNode ? (
            <div className="amm-graph-footer">
              <div className="amm-graph-footer-text">
                <strong>
                  {drawerMode
                    ? stripMemoryMarkdownNoise(selectedNode.summary || selectedNode.category || "已选记忆")
                    : selectedNode.summary || selectedNode.category || "已选记忆"}
                </strong>
                <span>{drawerMode ? stripMemoryMarkdownNoise(selectedNode.fact) : selectedNode.fact}</span>
              </div>
              <PocketButton
                size="sm"
                variant="soft"
                onClick={() => {
                  setViewMode("list");
                  if (drawerMode) setDrawerDetailOpen(true);
                }}
              >
                查看详情
              </PocketButton>
            </div>
          ) : null}
        </section>
      )}

      {!drawerMode ? <MemoryPrivacyNotice /> : null}

      {/* Create / Edit Memory Modal */}
      <PocketModal
        open={editorMode !== "closed"}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !savingForm) setEditorMode("closed");
        }}
        title={editorMode === "create" ? "新建记忆" : "编辑记忆"}
        width={480}
      >
        <div className="amm-form">
          <div className="amm-field">
            <label className="amm-field-label" htmlFor="amm-fact-input">
              内容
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
                变更原因（可选）
              </label>
              <PocketInput
                id="amm-evo-reason"
                value={draft.evolutionReason}
                onChange={(e) => setDraft((prev) => ({ ...prev, evolutionReason: e.target.value }))}
                placeholder="例如：最近作息调整"
              />
            </div>
          ) : null}

          <div className="amm-field">
            <label className="amm-field-label" htmlFor="amm-summary-input">
              标题（可选）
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
                placeholder="偏好 / 项目 / 作息"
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
              <span className="amm-field-label">时效类型</span>
              <PocketSelect
                ariaLabel="时效类型"
                value={draft.temporalKind}
                options={[...TEMPORAL_KIND_OPTIONS]}
                onValueChange={(v) => setDraft((prev) => ({ ...prev, temporalKind: v as AssistantMemoryTemporalKind }))}
              />
            </div>
          </div>

          <div className="amm-field-row">
            <div className="amm-field">
              <label className="amm-field-label" htmlFor="amm-tags-input">
                标签（逗号分隔）
              </label>
              <PocketInput
                id="amm-tags-input"
                value={draft.tagsText}
                onChange={(e) => setDraft((prev) => ({ ...prev, tagsText: e.target.value }))}
                placeholder="咖啡因, 作息"
              />
            </div>

            {editorMode === "edit" ? (
              <div className="amm-field">
                <span className="amm-field-label">状态</span>
                <PocketSelect
                  ariaLabel="状态"
                  value={draft.validity}
                  options={[...VALIDITY_OPTIONS]}
                  onValueChange={(v) => setDraft((prev) => ({ ...prev, validity: v as AssistantMemoryValidity }))}
                />
              </div>
            ) : (
              <div className="amm-field">
                <label className="amm-field-label" htmlFor="amm-applies-input">
                  适用场景（可选）
                </label>
                <PocketInput
                  id="amm-applies-input"
                  value={draft.appliesTo}
                  onChange={(e) => setDraft((prev) => ({ ...prev, appliesTo: e.target.value }))}
                  placeholder="日常作息提醒"
                />
              </div>
            )}
          </div>

          <div className="amm-switch-row">
            <span className="amm-field-label">钉选为常驻记忆</span>
            <PocketSwitch
              checked={draft.pinned}
              onCheckedChange={(checked) => setDraft((prev) => ({ ...prev, pinned: checked }))}
              label="钉选为常驻记忆"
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
              {savingForm ? "保存中…" : "保存"}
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
        title="删除记忆"
        width={400}
      >
        <p style={{ margin: 0, fontSize: "calc(13px * var(--ts, 1))", lineHeight: 1.6, color: "var(--muted)" }}>
          确定要删除「{deletingNode?.summary || deletingNode?.fact}」吗？相关连线也会同步移除。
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
            {deletingBusy ? "删除中…" : "删除"}
          </PocketButton>
        </div>
      </PocketModal>

      {/* Clean-slate reset & rebuild confirmation modal via PocketModal */}
      <PocketModal
        open={resetModalOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !resetting) setResetModalOpen(false);
        }}
        title="清空并重建记忆库"
        width={420}
      >
        <p style={{ margin: "0 0 10px", fontSize: "calc(13px * var(--ts, 1))", lineHeight: 1.6, color: "var(--muted)" }}>
          清理当前累积的冗余与噪声记忆及其共现连线，按分层核心记忆架构重新开始积累高价值信息。
        </p>
        <div className="amm-switch-row">
          <span className="amm-field-label">保留我置顶或手动确认的核心偏好</span>
          <PocketSwitch
            checked={resetKeepOwnerPinned}
            onCheckedChange={setResetKeepOwnerPinned}
            label="保留我置顶或手动确认的核心偏好"
          />
        </div>
        <div className="amm-modal-footer">
          <PocketButton variant="soft" disabled={resetting} onClick={() => setResetModalOpen(false)}>
            取消
          </PocketButton>
          <PocketButton
            variant="danger"
            disabled={resetting}
            data-testid="memory-reset-confirm"
            onClick={() => void handleConfirmReset()}
          >
            {resetting ? "清理中…" : resetKeepOwnerPinned ? "清理噪声并保留核心" : "全部彻底清空"}
          </PocketButton>
        </div>
      </PocketModal>
    </div>
  );
}
