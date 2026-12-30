import { useMemo, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  Pin,
  PinOff,
  Plus,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import {
  ASSISTANT_MEMORY_LIMITS,
  type AssistantMemoryNode,
  type AssistantMemoryTemporalKind,
} from "@herdr-pocket/protocol";
import {
  PocketButton,
  PocketInput,
  PocketSwitch,
  PocketTextarea,
  useToast,
} from "../../components/PocketUI";
import {
  assistantActionError,
  createAssistantMemory,
  updateAssistantMemory,
} from "../../lib/assistant";
import {
  MEMORY_CATEGORY_PRESETS,
  compareMemoryNodesCanonically,
  stripMemoryMarkdownNoise,
} from "../../lib/assistantMemoryGraph";

export type MemoryStudioBucket = "all" | "preference" | "rule" | "project" | "experience";

export interface MemoryStudioBucketMeta {
  id: MemoryStudioBucket;
  label: string;
  shortLabel: string;
  defaultCategory: string;
  defaultTemporalKind: AssistantMemoryTemporalKind;
}

export const MEMORY_STUDIO_BUCKETS: readonly MemoryStudioBucketMeta[] = [
  { id: "all", label: "全部", shortLabel: "全部", defaultCategory: "偏好", defaultTemporalKind: "stable_preference" },
  { id: "preference", label: "偏好与习惯", shortLabel: "偏好与习惯", defaultCategory: "偏好", defaultTemporalKind: "stable_preference" },
  { id: "rule", label: "工作规则", shortLabel: "工作规则", defaultCategory: "规则", defaultTemporalKind: "commitment" },
  { id: "project", label: "项目与事实", shortLabel: "项目与事实", defaultCategory: "项目", defaultTemporalKind: "understanding" },
  { id: "experience", label: "待办与经历", shortLabel: "待办与经历", defaultCategory: "待办", defaultTemporalKind: "episodic" },
];

const NON_ALL_BUCKETS = MEMORY_STUDIO_BUCKETS.filter(
  (b): b is MemoryStudioBucketMeta & { id: Exclude<MemoryStudioBucket, "all"> } => b.id !== "all",
);

const EXPERIENCE_CAT_RE = /^(?:任务|待办|日程|动态|进度|排期|提醒|经历|计划|里程碑)$/i;
const RULE_CAT_RE = /^(?:规则|规范|红线|发布|发版|协作|沟通|汇报|约定|纪律|安全)$/i;
const PROJECT_CAT_RE = /^(?:项目|架构|工程|开发|技术|仓库|事实|系统|环境|部署|代码|产品)$/i;
const PREFERENCE_CAT_RE = /^(?:偏好|习惯|作息|生活|性格|饮食|兴趣|日常|风格|称呼)$/i;

const RULE_TEXT_RE = /规则|红线|规范|发布|发版|预发布|beta|严禁|禁止|必须|汇报|先给结论|测试|门禁|审批|确认后再/i;
const PROJECT_TEXT_RE = /项目|仓库|架构|模块|目录|分支|接口|数据库|服务端|桌面端|移动端|引擎|端口|部署|构建|代码/i;
const EXPERIENCE_TEXT_RE = /待办|提醒|每周|每天|明天|本周|周五|排期|里程碑|进行中|正在推进|经历|会议/i;

/** Minimum normalized text length eligible for duplicate similarity detection. */
const MEMORY_DEDUP_MIN_CHARS = 6;
/** Bigram Jaccard threshold for flagging two active memories as near-duplicates. */
const MEMORY_DEDUP_JACCARD_THRESHOLD = 0.56;
/** Shorter-in-longer bigram containment ratio for flagging redundant subset memories. */
const MEMORY_DEDUP_CONTAINMENT_THRESHOLD = 0.82;
/** Default max summary length extracted from a quick-add single sentence. */
const QUICK_SUMMARY_MAX_CHARS = 24;

export function classifyMemoryStudioBucket(node: AssistantMemoryNode): Exclude<MemoryStudioBucket, "all"> {
  const cat = (node.category ?? "").trim();
  const tagText = (node.tags ?? []).join(" ");
  const titleText = `${node.summary ?? ""} ${node.appliesTo ?? ""}`;
  const fullText = `${cat} ${tagText} ${titleText} ${node.fact ?? ""}`;

  const hasTaskLink =
    Boolean(node.linkedTaskIds?.length) ||
    Boolean(node.sources?.some((s) => s.kind === "calendar_task"));
  if (hasTaskLink || EXPERIENCE_CAT_RE.test(cat)) return "experience";
  if (RULE_CAT_RE.test(cat)) return "rule";
  if (PROJECT_CAT_RE.test(cat)) return "project";
  if (PREFERENCE_CAT_RE.test(cat)) return "preference";

  if (node.temporalKind === "commitment" || RULE_TEXT_RE.test(`${tagText} ${titleText}`)) return "rule";
  if (
    Boolean(node.sources?.some((s) => s.kind === "agent_turn")) ||
    PROJECT_TEXT_RE.test(`${tagText} ${titleText}`)
  ) {
    return "project";
  }
  if (
    node.temporalKind === "episodic" ||
    (node.temporalKind === "current_state" && !node.pinned) ||
    EXPERIENCE_TEXT_RE.test(fullText)
  ) {
    return "experience";
  }
  return "preference";
}

export function getMemoryStudioBucketLabel(bucket: Exclude<MemoryStudioBucket, "all">): string {
  return NON_ALL_BUCKETS.find((b) => b.id === bucket)?.label ?? "偏好与习惯";
}

export function inferQuickMemoryCategory(text: string): {
  bucket: Exclude<MemoryStudioBucket, "all">;
  category: string;
  temporalKind: AssistantMemoryTemporalKind;
} {
  const clean = text.trim();
  if (RULE_TEXT_RE.test(clean)) {
    return { bucket: "rule", category: "规则", temporalKind: "commitment" };
  }
  if (PROJECT_TEXT_RE.test(clean)) {
    return { bucket: "project", category: "项目", temporalKind: "understanding" };
  }
  if (EXPERIENCE_TEXT_RE.test(clean)) {
    return { bucket: "experience", category: "待办", temporalKind: "episodic" };
  }
  return { bucket: "preference", category: "偏好", temporalKind: "stable_preference" };
}

export function normalizeForSimilarity(node: AssistantMemoryNode): string {
  const raw = stripMemoryMarkdownNoise(node.fact || node.summary || "");
  // Preserve signs (+/-/=/%), digits, emojis, and all semantic characters; strip only sentence punctuation & whitespace.
  return raw
    .toLowerCase()
    .replace(/[\s,，。！？；：、'"“”‘’()（）【】[\]]+/gu, "");
}

function toCharBigrams(norm: string): Set<string> {
  const chars = Array.from(norm);
  const set = new Set<string>();
  for (let i = 0; i < chars.length - 1; i += 1) {
    set.add(`${chars[i]}${chars[i + 1]}`);
  }
  return set;
}

export function computeMemoryTextSimilarity(a: AssistantMemoryNode, b: AssistantMemoryNode): number {
  const normA = normalizeForSimilarity(a);
  const normB = normalizeForSimilarity(b);
  if (normA.length < MEMORY_DEDUP_MIN_CHARS || normB.length < MEMORY_DEDUP_MIN_CHARS) return 0;
  if (normA === normB) return 1;
  const setA = toCharBigrams(normA);
  const setB = toCharBigrams(normB);
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const bg of setA) {
    if (setB.has(bg)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  const jaccard = union > 0 ? inter / union : 0;
  const minSize = Math.min(setA.size, setB.size);
  const containment = minSize > 0 ? inter / minSize : 0;
  if (containment >= MEMORY_DEDUP_CONTAINMENT_THRESHOLD && minSize >= MEMORY_DEDUP_MIN_CHARS - 1) {
    return Math.max(jaccard, containment * 0.92);
  }
  return jaccard;
}

export interface DuplicateMemoryCluster {
  id: string;
  primary: AssistantMemoryNode;
  duplicates: AssistantMemoryNode[];
  similarityPct: number;
}

function comparePrimaryCandidate(a: AssistantMemoryNode, b: AssistantMemoryNode): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  const ownerA = a.authority === "owner" ? 1 : 0;
  const ownerB = b.authority === "owner" ? 1 : 0;
  if (ownerA !== ownerB) return ownerB - ownerA;
  const useDiff = (b.usefulCount ?? 0) - (a.usefulCount ?? 0);
  if (useDiff !== 0) return useDiff;
  if (b.confidence !== a.confidence) return b.confidence - a.confidence;
  if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
  return compareMemoryNodesCanonically(a, b);
}

/** Deterministically detects exact or highly similar active memory clusters for 1-click cleanup. */
export function detectDuplicateMemoryClusters(
  nodes: readonly AssistantMemoryNode[],
): DuplicateMemoryCluster[] {
  const active = nodes.filter((n) => n.validity !== "historical");
  if (active.length < 2) return [];

  const parent = new Map<string, string>();
  const find = (id: string): string => {
    const p = parent.get(id) ?? id;
    if (p === id) return id;
    const root = find(p);
    parent.set(id, root);
    return root;
  };
  const unite = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  const maxSimByPair = new Map<string, number>();
  for (let i = 0; i < active.length; i += 1) {
    for (let j = i + 1; j < active.length; j += 1) {
      const na = active[i]!;
      const nb = active[j]!;
      // Partition by scope/authority and NEVER auto-merge non-identical content (e.g. +12 vs -12, Wed vs Thu).
      if ((na.scope ?? "") !== (nb.scope ?? "") || (na.authority ?? "") !== (nb.authority ?? "")) continue;
      const normA = normalizeForSimilarity(na);
      const normB = normalizeForSimilarity(nb);
      if (normA.length < MEMORY_DEDUP_MIN_CHARS || normA !== normB) continue;
      unite(na.id, nb.id);
      const key = na.id < nb.id ? `${na.id}::${nb.id}` : `${nb.id}::${na.id}`;
      maxSimByPair.set(key, 1);
    }
  }

  const groups = new Map<string, AssistantMemoryNode[]>();
  for (const n of active) {
    const root = find(n.id);
    const list = groups.get(root) ?? [];
    list.push(n);
    groups.set(root, list);
  }

  const clusters: DuplicateMemoryCluster[] = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const sorted = [...members].sort(comparePrimaryCandidate);
    const primary = sorted[0]!;
    const duplicates = sorted.slice(1);
    let peak = MEMORY_DEDUP_JACCARD_THRESHOLD;
    for (let i = 0; i < sorted.length; i += 1) {
      for (let j = i + 1; j < sorted.length; j += 1) {
        const a = sorted[i]!.id;
        const b = sorted[j]!.id;
        const key = a < b ? `${a}::${b}` : `${b}::${a}`;
        const s = maxSimByPair.get(key);
        if (s && s > peak) peak = s;
      }
    }
    clusters.push({
      id: `dup-${primary.id}`,
      primary,
      duplicates,
      similarityPct: Math.min(100, Math.round(peak * 100)),
    });
  }

  return clusters.sort((a, b) => b.similarityPct - a.similarityPct || a.primary.id.localeCompare(b.primary.id));
}

function buildQuickSummary(fact: string): string {
  const clean = stripMemoryMarkdownNoise(fact).split(/[。！？；\n]/)[0]?.trim() || fact.trim();
  const chars = Array.from(clean);
  return chars.length <= QUICK_SUMMARY_MAX_CHARS
    ? clean
    : `${chars.slice(0, QUICK_SUMMARY_MAX_CHARS - 1).join("")}…`;
}

export function MemoryStudioQuickAdd({
  onCreated,
}: {
  onCreated: (nodeId: string) => void;
}) {
  const toast = useToast();
  const [text, setText] = useState("");
  const [manualBucket, setManualBucket] = useState<Exclude<MemoryStudioBucket, "all"> | null>(null);
  const [pinned, setPinned] = useState(false);
  const [saving, setSaving] = useState(false);

  const inferred = useMemo(() => inferQuickMemoryCategory(text), [text]);
  const activeBucket = manualBucket ?? inferred.bucket;
  const activeMeta = useMemo(
    () => NON_ALL_BUCKETS.find((b) => b.id === activeBucket) ?? NON_ALL_BUCKETS[0]!,
    [activeBucket],
  );

  const cycleBucket = () => {
    const idx = NON_ALL_BUCKETS.findIndex((b) => b.id === activeBucket);
    const next = NON_ALL_BUCKETS[(idx + 1) % NON_ALL_BUCKETS.length]!;
    setManualBucket(next.id);
  };

  const handleSubmit = async () => {
    const clean = text.trim();
    if (!clean || saving) return;
    setSaving(true);
    try {
      const created = await createAssistantMemory({
        fact: clean,
        summary: buildQuickSummary(clean),
        category: activeMeta.defaultCategory,
        temporalKind: activeMeta.defaultTemporalKind,
        pinned,
        authority: "owner",
      });
      setText("");
      setManualBucket(null);
      setPinned(false);
      onCreated(created.node.id);
      toast(`已记住到「${activeMeta.label}」`);
    } catch (err) {
      toast(assistantActionError(err, "保存记忆失败"), true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className="ams-quick-bar"
      data-testid="memory-quick-add-form"
      onSubmit={(e) => {
        e.preventDefault();
        void handleSubmit();
      }}
    >
      <span className="ams-quick-ic" aria-hidden="true">
        <Sparkles size={14} />
      </span>
      <div className="ams-quick-input-wrap">
        <PocketInput
          data-testid="memory-quick-add-input"
          aria-label="快速记住一条新偏好或规则"
          maxLength={ASSISTANT_MEMORY_LIMITS.maxFactChars}
          value={text}
          disabled={saving}
          onChange={(e) => setText(e.target.value)}
          placeholder="记住一条新偏好或规则…（回车直接保存）"
        />
      </div>
      <button
        type="button"
        className="ams-quick-cat-pill"
        data-testid="memory-quick-add-bucket"
        title="点击切换记忆归类"
        onClick={cycleBucket}
      >
        {activeMeta.shortLabel}
      </button>
      <button
        type="button"
        className={`ams-quick-pin-btn${pinned ? " is-pinned" : ""}`}
        data-testid="memory-quick-add-pin"
        aria-pressed={pinned}
        aria-label={pinned ? "取消常驻置顶" : "置顶为常驻记忆"}
        title={pinned ? "已设为常驻置顶" : "点击设为常驻置顶"}
        onClick={() => setPinned((v) => !v)}
      >
        {pinned ? <Pin size={13} /> : <PinOff size={13} />}
      </button>
      <PocketButton
        type="submit"
        size="sm"
        variant="primary"
        disabled={saving || !text.trim()}
        data-testid="memory-quick-add-submit"
      >
        <Plus size={13} />
        <span>{saving ? "保存中…" : "记住"}</span>
      </PocketButton>
    </form>
  );
}

export function MemoryStudioCategoryBar({
  bucket,
  counts,
  autoMemoryEnabled,
  onSelect,
}: {
  bucket: MemoryStudioBucket;
  counts: Record<MemoryStudioBucket, number>;
  autoMemoryEnabled: boolean;
  onSelect: (next: MemoryStudioBucket) => void;
}) {
  return (
    <div className="ams-cat-bar" data-testid="memory-studio-category-bar">
      <div className="ams-cat-pills" role="group" aria-label="按内容类型筛选记忆">
        {MEMORY_STUDIO_BUCKETS.map((item) => {
          const active = bucket === item.id;
          return (
            <button
              key={item.id}
              type="button"
              className={`ams-cat-pill${active ? " is-active" : ""}`}
              aria-pressed={active}
              data-testid={`memory-studio-cat-${item.id}`}
              onClick={() => onSelect(item.id)}
            >
              <span>{item.label}</span>
              <span className="ams-cat-count">{counts[item.id]}</span>
            </button>
          );
        })}
      </div>
      <span
        className="ams-status-pill"
        data-testid="memory-auto-status-pill"
        title={
          autoMemoryEnabled
            ? "对话和任务中提炼的重要习惯会自动沉淀，并在相关对话时按需注入上下文"
            : "已暂停自动提取新记忆，已有记忆仍会正常参与对话"
        }
      >
        <span className={`ams-status-dot${autoMemoryEnabled ? " is-on" : ""}`} aria-hidden="true" />
        <span>{autoMemoryEnabled ? "自动记忆与注入 · 已开启" : "自动记忆 · 已暂停"}</span>
      </span>
    </div>
  );
}

export function MemoryDuplicateBanner({
  clusters,
  busy,
  onMergeAll,
  onSelectNode,
}: {
  clusters: readonly DuplicateMemoryCluster[];
  busy: boolean;
  onMergeAll: () => void;
  onSelectNode: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (clusters.length === 0) return null;
  const redundantCount = clusters.reduce((sum, c) => sum + c.duplicates.length, 0);

  return (
    <div className="ams-dedup-banner" data-testid="memory-dedup-banner" role="region" aria-label="重复记忆整理提示">
      <div className="ams-dedup-head">
        <span className="ams-dedup-title">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>
            发现 {clusters.length} 组高度相似的记忆，可清理合并 {redundantCount} 条重复项
          </span>
        </span>
        <div className="ams-dedup-actions">
          <PocketButton
            size="sm"
            variant="ghost"
            data-testid="memory-dedup-toggle"
            onClick={() => setExpanded((v) => !v)}
          >
            <span>{expanded ? "收起详情" : "查看对比"}</span>
            <ChevronDown size={13} className={`asst-style-chevron${expanded ? " is-open" : ""}`} />
          </PocketButton>
          <PocketButton
            size="sm"
            variant="primary"
            disabled={busy}
            data-testid="memory-dedup-merge-btn"
            onClick={onMergeAll}
          >
            {busy ? "合并中…" : "一键清理合并"}
          </PocketButton>
        </div>
      </div>

      {expanded ? (
        <div className="ams-dedup-list" data-testid="memory-dedup-cluster-list">
          {clusters.map((cluster) => (
            <div key={cluster.id} className="ams-dedup-cluster">
              <div className="ams-dedup-row">
                <button
                  type="button"
                  className="amm-via-link ams-dedup-keep"
                  onClick={() => onSelectNode(cluster.primary.id)}
                >
                  保留：{stripMemoryMarkdownNoise(cluster.primary.summary || cluster.primary.fact)}
                </button>
                <span className="ams-dedup-sim">相似度 {cluster.similarityPct}%</span>
              </div>
              {cluster.duplicates.map((dup) => (
                <span key={dup.id} className="ams-dedup-drop">
                  将合并并清理：{stripMemoryMarkdownNoise(dup.summary || dup.fact)}
                </span>
              ))}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function parseTagsInline(raw: string): string[] {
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

export function MemoryInlineEditor({
  node,
  onClose,
  onOpenFullModal,
}: {
  node: AssistantMemoryNode;
  onClose: () => void;
  onOpenFullModal: () => void;
}) {
  const toast = useToast();
  const [summary, setSummary] = useState(node.summary ?? "");
  const [fact, setFact] = useState(node.fact);
  const [category, setCategory] = useState(node.category ?? "偏好");
  const [tagsText, setTagsText] = useState(node.tags.join(", "));
  const [pinned, setPinned] = useState(node.pinned);
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    const cleanFact = fact.trim();
    if (!cleanFact || saving) {
      if (!cleanFact) toast("请先填写记忆内容", true);
      return;
    }
    setSaving(true);
    try {
      await updateAssistantMemory(node.id, {
        summary: summary.trim(),
        fact: cleanFact,
        category: category.trim() || "偏好",
        tags: parseTagsInline(tagsText),
        pinned,
      });
      toast("已更新记忆");
      onClose();
    } catch (err) {
      toast(assistantActionError(err, "更新记忆失败"), true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="ams-inline-editor" data-testid="memory-inline-editor">
      <div className="ams-inline-editor-head">
        <strong>行内编辑记忆</strong>
        <PocketButton size="sm" variant="ghost" onClick={onOpenFullModal}>
          更多属性
        </PocketButton>
      </div>
      <div className="amm-field">
        <label className="amm-field-label" htmlFor="ams-inline-summary">标题</label>
        <PocketInput
          id="ams-inline-summary"
          data-testid="memory-inline-summary-input"
          maxLength={ASSISTANT_MEMORY_LIMITS.maxSummaryChars}
          value={summary}
          onChange={(e) => setSummary(e.target.value)}
          placeholder="简短概括这条记忆"
        />
      </div>
      <div className="amm-field">
        <label className="amm-field-label" htmlFor="ams-inline-fact">内容</label>
        <PocketTextarea
          id="ams-inline-fact"
          data-testid="memory-inline-fact-input"
          rows={3}
          maxLength={ASSISTANT_MEMORY_LIMITS.maxFactChars}
          value={fact}
          onChange={(e) => setFact(e.target.value)}
        />
      </div>
      <div className="amm-field-row">
        <div className="amm-field">
          <label className="amm-field-label" htmlFor="ams-inline-category">分类</label>
          <PocketInput
            id="ams-inline-category"
            maxLength={ASSISTANT_MEMORY_LIMITS.maxCategoryChars}
            value={category}
            onChange={(e) => setCategory(e.target.value)}
          />
          <div className="amm-category-presets">
            {MEMORY_CATEGORY_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                className={`amm-preset-chip${category === preset ? " is-active" : ""}`}
                onClick={() => setCategory(preset)}
              >
                {preset}
              </button>
            ))}
          </div>
        </div>
        <div className="amm-field">
          <label className="amm-field-label" htmlFor="ams-inline-tags">标签（逗号分隔）</label>
          <PocketInput
            id="ams-inline-tags"
            value={tagsText}
            onChange={(e) => setTagsText(e.target.value)}
            placeholder="偏好, 规则"
          />
        </div>
      </div>
      <div className="ams-inline-actions">
        <div className="row" style={{ gap: 8 }}>
          <PocketSwitch checked={pinned} onCheckedChange={setPinned} label="置顶为常驻记忆" />
          <span className="amm-field-label">置顶为常驻记忆</span>
        </div>
        <div className="ams-inline-actions-right">
          <PocketButton size="sm" variant="ghost" disabled={saving} onClick={onClose}>
            取消
          </PocketButton>
          <PocketButton
            size="sm"
            variant="primary"
            disabled={saving || !fact.trim()}
            data-testid="memory-inline-save-btn"
            onClick={() => void handleSave()}
          >
            {saving ? "保存中…" : "保存修改"}
          </PocketButton>
        </div>
      </div>
    </div>
  );
}

export function MemoryPrivacyNotice() {
  return (
    <details className="ams-privacy-disclosure" data-testid="memory-privacy-notice" aria-label="记忆隐私与边界说明">
      <summary className="ams-privacy-summary">
        <span className="ams-privacy-head">
          <ShieldCheck size={13.5} aria-hidden="true" />
          <span>记忆边界与隐私说明</span>
        </span>
        <ChevronDown size={13} className="ams-privacy-chevron" aria-hidden="true" />
      </summary>
      <div className="ams-privacy-grid">
        <div className="ams-privacy-item">
          <strong>会记住什么</strong>
          <span>你在对话中交代的长期偏好、工作规则、项目事实与重要约定；不会主动保存密码或密钥等私密凭据。</span>
        </div>
        <div className="ams-privacy-item">
          <strong>何时参与回复</strong>
          <span>仅在与你对话或安排任务时按相关性按需注入上下文，置顶记忆会保持常驻生效。</span>
        </div>
        <div className="ams-privacy-item">
          <strong>随时可见可删</strong>
          <span>每条记忆都支持行内改写、单条删除、重复项合并或一键清空重建，删除后立即停止注入。</span>
        </div>
      </div>
    </details>
  );
}
