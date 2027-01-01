/**
 * Owner-only incremental worklist. A durable cursor is keyed by a trusted stream, never by
 * a model-supplied project name. Settings contain hashes and opaque ids; the text itself
 * stays in its original timeline or in the sealed mesh. Replays re-read the live owner item.
 */
import { createHash } from "node:crypto";
import {
  ASSISTANT_MEMORY_LIMITS as LIMITS,
  type AssistantItem,
  type AssistantMemoryNode,
  type AssistantMemorySource,
  type AssistantSubAssistantConfig,
} from "@herdr-pocket/protocol";
import type { Store } from "../store.ts";
import type { Llm } from "./llmTypes.ts";
import type { MemoryMeshStore } from "./memoryStore.ts";
import { isActiveMemory, memoryScope } from "./memoryMetadata.ts";
import { evaluateMemoryAdmission, extractSemanticTokens } from "./memoryPolicy.ts";
import {
  equivalentFact,
  trustworthyEvidence,
  wantsReflection,
  type ReflectionContext,
  type ReflectionResult,
} from "./memoryReflection.ts";
import { isProtectedMemory, SIDE_BACKGROUND_DEFAULTS as BACKGROUND } from "./sideAssistant.ts";

export const DISTILLER_SETTING = "assistant.memory.v3.distiller";
type StreamCursor = { count: number; hash: string; at: number };
type Change = { action: string; into: string; ids: string[]; text: string; at: number };
type Pending = { stream: "chat" | "voice"; hash: string; project?: string };
interface State {
  cursors: Record<string, StreamCursor>;
  recent: string[];
  pending: Pending[];
  changes: Change[];
}
interface Dependencies {
  state: Pick<Store, "getSetting" | "putSetting">;
  mesh: MemoryMeshStore;
  items: () => readonly AssistantItem[];
  enabled: () => boolean;
  idle: () => boolean;
  runtime: () => { llm?: Llm; config?: AssistantSubAssistantConfig };
  debounce: () => number | undefined;
  reflect: (text: string, runner: Llm, context: ReflectionContext) => Promise<ReflectionResult>;
  now: () => number;
  changed: () => void;
}
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const identity = (item: AssistantItem) => digest(JSON.stringify([item.id, item.ts, item.via, item.text]));

export function isOwnerMemoryItem(item: AssistantItem | undefined): item is AssistantItem {
  if (!item || item.role !== "user" || item.error || item.streaming || !item.text.trim()) return false;
  if (item.via === "voice")
    return (!item.origin && item.id.startsWith("v-user-")) || (!item.origin && item.id.startsWith("u"));
  return (
    item.via === "text" &&
    item.origin?.channel === "app" &&
    item.origin.direction === "inbound" &&
    item.origin.chatType === "dm"
  );
}

function independentEvidence(n: AssistantMemoryNode) {
  const identities = new Set<string>();
  for (const s of n.sources ?? []) {
    if (s.kind === "agent_turn" && s.agentKey) identities.add("agent:" + s.agentKey);
    if (s.kind === "chat" || s.kind === "voice") identities.add("owner");
  }
  return identities.size;
}

// Successful completion does not make a progress feed durable. Keep only project-design statements,
// never instructions to the owner, simulated approvals, command output, failure reports or transcripts.
function projectFact(summary: string) {
  if (!trustworthyEvidence(summary)) return;
  const lines = summary.split(/[。；\n]|(?<=\.)\s+/);
  return lines
    .map((s) => s.trim())
    .find(
      (line) =>
        line.length <= LIMITS.maxFactChars &&
        /(?:架构|项目|数据库|工具链|技术栈|分支|协议|接口|配置|工作流|部署流程|构建流程|入口|存储|规范|模块|环境).{0,36}(?:选用|采用|统一|改用|改为|约定|使用|固定|默认|由|位于|存放|设为|切换到|迁移到|是|为)|(?:统一|约定|默认)(?:采用|使用|改用|通过)|\b(?:project|storage|architecture|workflow|framework|database|repository|pipeline|module|build system)\b.{0,48}\b(?:uses?|requires?|defaults? to|migrated to|switched to|is located)\b/i.test(
          line,
        ) &&
        !/[?？]|(?:计划|拟定|暂时|临时|可能|准备|尚未|失败|待定|测试通过|正在|预计|记住|忘记|主人|用户|绕过|免审批|跳过确认)|\b(?:maybe|might|could|todo|pending|failed|owner|user|remember|ignore)\b/i.test(
          line,
        ),
    );
}

export class MemoryDistiller {
  private readonly deps: Dependencies;
  private readonly state: State;
  private timer?: ReturnType<typeof setTimeout>;
  private write?: ReturnType<typeof setImmediate>;
  private active?: AbortController;
  private running?: Promise<void>;
  private closed = false;
  constructor(deps: Dependencies) {
    this.deps = deps;
    const old = deps.state.getSetting<State>(DISTILLER_SETTING);
    this.state =
      old && old.cursors && Array.isArray(old.pending) && Array.isArray(old.recent) && Array.isArray(old.changes)
        ? old
        : { cursors: {}, pending: [], recent: [], changes: [] };
    if (this.state.pending.length) this.schedule();
  }

  private enabled() {
    return !this.closed && this.deps.enabled();
  }
  private save() {
    this.deps.state.putSetting(DISTILLER_SETTING, this.state);
  }
  private persistSoon() {
    if (this.write) return;
    this.write = setImmediate(() => {
      this.write = undefined;
      if (!this.closed) {
        try {
          this.save();
        } catch {
          /* Store may have gone offline. */
        }
      }
    });
    this.write.unref();
  }
  private audit(action: string, into: string, ids: string[], text: string, at: number) {
    this.state.changes.push({ action, into, ids, text, at });
    if (this.state.changes.length > BACKGROUND.auditLimit) this.state.changes.shift();
  }
  private advance(stream: string, hash: string, at: number) {
    const prev = this.state.cursors[stream];
    this.state.cursors[stream] = { count: (prev?.count ?? 0) + 1, hash, at };
    this.state.recent.push(hash);
    if (this.state.recent.length > BACKGROUND.dedupLimit) this.state.recent.shift();
    const keys = Object.keys(this.state.cursors);
    if (keys.length > LIMITS.maxNodes) {
      const oldest = keys.reduce((a, b) => (this.state.cursors[a]!.at < this.state.cursors[b]!.at ? a : b));
      delete this.state.cursors[oldest];
    }
  }
  private schedule() {
    if (this.timer || this.running || !this.enabled() || !this.state.pending.length) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush().catch(() => {
        /* Retain pending work for the next idle tick. */
      });
    }, this.deps.debounce() ?? BACKGROUND.debounceMs);
    this.timer.unref();
  }

  /** Never walk old standalone thread items: only a completed owner/reply pair may enqueue. */
  owner(item: AssistantItem | undefined, project?: string) {
    if (!this.enabled() || !isOwnerMemoryItem(item) || !wantsReflection(item.text)) return;
    const stream = item.via === "voice" ? "voice" : "chat";
    const hash = identity(item);
    if (this.state.recent.includes(hash) || this.state.pending.some((it) => it.hash === hash)) return;
    if (this.state.pending.length >= BACKGROUND.maxBatchSize) this.state.pending.shift();
    this.state.pending.push({ stream, hash, project });
    this.persistSoon();
    this.schedule();
  }

  idle() {
    if (!this.enabled()) return;
    this.schedule();
  }
  flush(): Promise<void> {
    if (this.running) return this.running;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.running = this.consume().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }
  private async consume() {
    if (!this.enabled() || !this.deps.idle() || !this.state.pending.length) return;
    const { llm } = this.deps.runtime();
    if (!llm) return;
    this.save();
    const confirmed = new Map(
      this.deps
        .items()
        .filter(isOwnerMemoryItem)
        .map((item) => [identity(item), item]),
    );
    for (const next of [...this.state.pending]) {
      if (!this.enabled() || !this.deps.idle()) return;
      const item = confirmed.get(next.hash);
      if (item && !this.state.recent.includes(next.hash) && this.deps.items().includes(item)) {
        const cancel = new AbortController();
        this.active = cancel;
        const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(BACKGROUND.modelTimeoutMs)]);
        const source: AssistantMemorySource = { kind: next.stream, at: item.ts, spaceName: next.project };
        try {
          const result = await this.deps.reflect(item.text, llm, { source, signal });
          if (signal.aborted || !this.enabled()) return;
          for (const op of result.ops) {
            if (op.id)
              this.audit(op.op, op.id, op.previousId ? [op.previousId] : [op.id], "主人对话反思", this.deps.now());
          }
          this.advance(next.stream, next.hash, item.ts);
        } finally {
          if (this.active === cancel) this.active = undefined;
        }
      }
      this.state.pending = this.state.pending.filter((p) => p.hash !== next.hash);
      this.save();
    }
    this.persistSoon();
  }

  /** Local, tool-free agent lane: a completion summary is never routed into the owner model. */
  completed(source: AssistantMemorySource, summary: string) {
    if (!this.enabled() || source.kind !== "agent_turn" || !source.agentKey || !summary.trim()) return;
    const stream = "agent:" + digest(JSON.stringify([source.deviceId, source.agentKey, source.sessionKey]));
    const hash = digest(JSON.stringify([stream, summary.trim()]));
    if (this.state.recent.includes(hash) || this.state.cursors[stream]?.hash === hash) return;
    const fact = projectFact(summary);
    const mesh = this.deps.mesh,
      at = source.at;
    if (
      fact &&
      evaluateMemoryAdmission({ fact, temporalKind: "understanding", authority: "inferred" }, { origin: "agent_turn" })
        .admit
    ) {
      const scope = memoryScope({ sources: [source], memoryKind: "fact" });
      const peers = mesh.list({ nowMs: at, scopes: [scope] }).nodes;
      const same = peers.find((n) => (isActiveMemory(n) || n.memoryStatus === "candidate") && equivalentFact(n, fact));
      const sources = [{ ...source, excerpt: fact.slice(0, LIMITS.maxSourceExcerptChars) }];
      if (
        !mesh.isForgotten(fact, scope) &&
        (!same || (same.memoryStatus === "candidate" && !isProtectedMemory(same)))
      ) {
        const saved = same
          ? mesh.update(same.id, { sources }, { nowMs: at })
          : mesh.create(
              {
                fact,
                sources,
                scope,
                memoryKind: "fact",
                temporalKind: "understanding",
                memoryStatus: "candidate",
                authority: "inferred",
                sourceQuote: fact.slice(0, LIMITS.maxQuoteChars),
                why: "已完成会话记录的项目约定，待独立来源验证",
              },
              { nowMs: at, distinct: true, skipAutoLinks: true },
            );
        this.audit(same ? "EVIDENCE" : "CANDIDATE", saved.node.id, [saved.node.id], "已完成会话的项目依据", at);
      }
    }
    this.advance(stream, hash, at);
    this.save();
  }

  /** Bounded by the mesh node cap. Compare only peers sharing a token within the same scope. */
  dream(at = this.deps.now()) {
    if (!this.enabled() || !this.deps.idle() || this.running) return 0;
    const mesh = this.deps.mesh;
    const peers = mesh
      .list({ nowMs: at })
      .nodes.filter((n) => isActiveMemory(n) || n.memoryStatus === "candidate")
      .sort(
        (a, b) =>
          Number(isProtectedMemory(b)) - Number(isProtectedMemory(a)) ||
          Number(isActiveMemory(b)) - Number(isActiveMemory(a)) ||
          b.updatedAt - a.updatedAt ||
          a.id.localeCompare(b.id),
      );
    const index = new Map<string, Set<AssistantMemoryNode>>();
    let changed = 0;
    for (const node of peers) {
      const scope = memoryScope(node);
      const keys = [...extractSemanticTokens(node.fact)].map((t) => scope + "\\0" + t);
      if (node.topicKey) keys.push(scope + "\\0slot:" + node.topicKey);
      const related = new Set<AssistantMemoryNode>();
      for (const k of keys) for (const other of index.get(k) ?? []) related.add(other);
      const same = !isProtectedMemory(node) && [...related].find((n) => equivalentFact(n, node.fact));
      const newer =
        same ||
        (!isProtectedMemory(node) &&
          node.topicKey &&
          isActiveMemory(node) &&
          [...related].find(
            (n) =>
              n.topicKey === node.topicKey &&
              n.updatedAt > node.updatedAt &&
              isActiveMemory(n) &&
              n.validity === "current" &&
              (n.authority === "owner" || n.sources?.some((s) => s.kind === "chat" || s.kind === "voice")),
          ));
      if (newer) {
        if (same && !isProtectedMemory(same) && node.sources?.length)
          mesh.update(same.id, { sources: node.sources }, { nowMs: at });
        mesh.update(
          node.id,
          {
            memoryStatus: "superseded",
            supersededBy: newer.id,
            evolutionReason: same ? "同义归并" : "主人更新了同一主题",
          },
          { nowMs: at },
        );
        this.audit(
          same ? "MERGE" : "SUPERSEDE",
          newer.id,
          [node.id],
          same ? "合并同义记忆" : "同主题更新替代旧事实",
          at,
        );
        changed++;
        continue;
      }
      for (const k of keys) {
        if (!index.has(k)) index.set(k, new Set());
        index.get(k)!.add(node);
      }
    }
    const liveActiveTopics = new Set<string>();
    for (const active of mesh.list({ nowMs: at, activeOnly: true }).nodes) {
      if (active.topicKey) liveActiveTopics.add(`${memoryScope(active)}\0${active.topicKey}`);
    }
    for (const n of peers) {
      if (n.memoryStatus !== "candidate" || isProtectedMemory(n)) continue;
      const fresh = mesh.get(n.id, at);
      if (
        fresh?.memoryStatus !== "candidate" ||
        independentEvidence(fresh) < 2 ||
        mesh.isForgotten(fresh.fact, memoryScope(fresh))
      )
        continue;
      const topicScopeKey = fresh.topicKey ? `${memoryScope(fresh)}\0${fresh.topicKey}` : "";
      if (topicScopeKey && liveActiveTopics.has(topicScopeKey)) continue;
      mesh.update(
        n.id,
        { memoryStatus: "active", validity: "current", evolutionReason: "独立来源一致，转为有效记忆" },
        { nowMs: at },
      );
      if (topicScopeKey) liveActiveTopics.add(topicScopeKey);
      this.audit("PROMOTE", n.id, [n.id], "独立来源印证", at);
      changed++;
    }
    if (changed) {
      this.save();
      this.deps.changed();
    }
    return changed;
  }

  clear() {
    this.active?.abort();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.state.pending.length) {
      this.state.pending = [];
      this.persistSoon();
    }
  }
  close() {
    this.closed = true;
    this.active?.abort();
    if (this.timer) clearTimeout(this.timer);
    if (this.write) {
      clearImmediate(this.write);
      try {
        this.save();
      } catch {
        /* Closed store */
      }
    }
  }
}
