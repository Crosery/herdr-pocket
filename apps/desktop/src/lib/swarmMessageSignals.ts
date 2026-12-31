import { useCallback, useSyncExternalStore } from "react";
import type { ConvEvent } from "@herdr-pocket/protocol";

export const SWARM_QUEEN_KEY = "__queen__";
export const SWARM_BROADCAST_TARGET = "@all";
export const SWARM_MESSAGE_SIGNAL_MAX_COUNT = 64;
const SWARM_SIGNAL_STORE_MAX_AGENTS = 64;
const SWARM_SIGNAL_MAX_SHARDS = 20;
const SWARM_SIGNAL_SNIPPET_MAX_CHARS = 96;

export type SwarmMessageSourceKind =
  | "post_message"
  | "read_board"
  | "swarm_add"
  | "send_message"
  | "invoke_subagent"
  | "system_board";

export interface SwarmMessageSignal {
  /** Deterministic immutable ID so React keys each real transmission once and never restarts mid-flight. */
  id: string;
  /** Canonical sender: `"__queen__"` for Coordinator or normalized handle / worker key. */
  from: string;
  /** Canonical receiver: `"__queen__"`, normalized handle / worker key, or `"@all"`. */
  to: string;
  /** Event timestamp (ms). */
  ts: number;
  /** Real transport mechanism that originated this message. */
  kind: SwarmMessageSourceKind;
  /** Deterministic slot within a single multi-target message (0 for single target). */
  broadcastSlot: number;
  /** Optional `tool_call.call_id` to correlate directly with `SubSession.parentCall`. */
  parentCallId?: string;
  /** Optional short snippet for debugging/captions. */
  text?: string;
}

const COORDINATOR_HANDLE_RE = /^(?:coordinator(?:-[a-z0-9_-]+)?|queen|蜂王)$/i;
const MENTION_HANDLE_RE = /(?:^|[^a-zA-Z0-9_./@-])@([a-z0-9][a-z0-9_-]{0,31})/gi;
const POST_TOOL_RE = /^(?:default_api:)?(?:post_message|swarm_post_message)$/i;
const SWARM_TOOL_RE = /^(?:default_api:)?swarm$/i;
const SEND_TOOL_RE = /^(?:default_api:)?(?:send_message|message_agent|dispatch_message|send_peer_message)$/i;
const SUBAGENT_TOOL_RE = /^(?:default_api:)?(?:invoke_subagent|spawn_subagent|subagent)$/i;
const READ_BOARD_TOOL_RE = /^(?:default_api:)?read_board$/i;

function normalizeHandle(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw
    .trim()
    .replace(/^@+/, "")
    .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "")
    .trim()
    .toLowerCase();
  if (!cleaned) return "";
  if (COORDINATOR_HANDLE_RE.test(cleaned)) return SWARM_QUEEN_KEY;
  return cleaned;
}

function compactSnippet(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const oneLine = raw.replace(/\s+/g, " ").trim();
  if (!oneLine) return undefined;
  return oneLine.length > SWARM_SIGNAL_SNIPPET_MAX_CHARS
    ? `${oneLine.slice(0, SWARM_SIGNAL_SNIPPET_MAX_CHARS - 1)}…`
    : oneLine;
}

function parseJsonRecord(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function extractMentionHandles(text: string): { targets: string[]; hasAll: boolean } {
  if (!text) return { targets: [], hasAll: false };
  const targets: string[] = [];
  const seen = new Set<string>();
  let hasAll = false;
  MENTION_HANDLE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_HANDLE_RE.exec(text)) !== null) {
    const raw = (match[1] ?? "").toLowerCase();
    if (!raw) continue;
    if (raw === "all") {
      hasAll = true;
      continue;
    }
    const normalized = COORDINATOR_HANDLE_RE.test(raw) ? SWARM_QUEEN_KEY : raw;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      targets.push(normalized);
    }
  }
  return { targets, hasAll };
}

interface ParsedBoardMessage {
  seq: number;
  agent: string;
  text: string;
  time?: string;
}

function parseBoardMessagesFromText(raw: string): ParsedBoardMessage[] {
  if (!raw || !raw.includes('"messages"')) return [];
  const out: ParsedBoardMessage[] = [];
  const tryExtractFromJson = (candidate: string): boolean => {
    try {
      const parsed = JSON.parse(candidate) as { messages?: unknown };
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.messages)) return false;
      for (const item of parsed.messages) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const seq = typeof rec.seq === "number" && Number.isFinite(rec.seq) ? Math.floor(rec.seq) : -1;
        const agent = typeof rec.agent === "string" ? rec.agent.trim() : "";
        const text = typeof rec.text === "string" ? rec.text : "";
        const time = typeof rec.time === "string" ? rec.time : undefined;
        if (seq >= 0 && agent) {
          out.push({ seq, agent, text, time });
        }
      }
      return out.length > 0;
    } catch {
      return false;
    }
  };

  const trimmed = raw.trim();
  if (trimmed.startsWith("{") && tryExtractFromJson(trimmed)) {
    return out;
  }

  // Handle wrapped tool output (e.g. preview prefix before JSON payload)
  const startIdx = raw.indexOf('{"messages"');
  if (startIdx >= 0) {
    const endIdx = raw.lastIndexOf("}");
    if (endIdx > startIdx && tryExtractFromJson(raw.slice(startIdx, endIdx + 1))) {
      return out;
    }
  }
  return out;
}

function parsePostedSeqFromOutput(raw: string): number | null {
  const rec = parseJsonRecord(raw);
  if (!rec) return null;
  if (typeof rec.seq === "number" && Number.isFinite(rec.seq) && rec.seq >= 0) {
    return Math.floor(rec.seq);
  }
  return null;
}

function parseBoardTimestamp(timeStr: string | undefined, fallbackTs: number): number {
  if (!timeStr) return fallbackTs;
  const isoLike = timeStr.includes("T") ? timeStr : timeStr.replace(" ", "T");
  const parsed = Date.parse(isoLike);
  return Number.isFinite(parsed) ? parsed : fallbackTs;
}

function collectExplicitToHandles(input: Record<string, unknown>): string[] {
  const rawFields = [input.to, input.recipient, input.target, input.worker, input.agent, input.name];
  const out: string[] = [];
  const seen = new Set<string>();
  const pushOne = (v: unknown) => {
    if (typeof v !== "string") return;
    const raw = v.trim().replace(/^@+/, "").toLowerCase();
    if (!raw) return;
    const norm = raw === "all" ? SWARM_BROADCAST_TARGET : normalizeHandle(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  };
  for (const field of rawFields) {
    if (Array.isArray(field)) {
      for (const item of field) pushOne(item);
    } else {
      pushOne(field);
    }
  }
  return out;
}

/**
 * Pure extractor: parses real Coordinator / Board / Worker message transmissions from `ConvEvent[]`.
 * Zero synthetic/idle traffic: ONLY real `post_message`, `read_board`, `swarm(add/model)`,
 * `send_message`, `invoke_subagent`, and `[swarm]` / `peer` deliveries emit directional signals.
 */
export function extractSwarmMessageSignals(events: readonly ConvEvent[]): SwarmMessageSignal[] {
  if (!events || events.length === 0) return [];

  // Pass 1: map post_message `call_id -> seq` from corresponding `tool_result` so live calls
  // coalesce seamlessly onto canonical `board-seq-<N>` IDs when later read via `read_board`.
  const postedSeqByCallId = new Map<string, number>();
  for (const ev of events) {
    if (ev.kind === "tool_result" && ev.call_id && ev.output) {
      const seq = parsePostedSeqFromOutput(ev.output);
      if (seq !== null) postedSeqByCallId.set(ev.call_id, seq);
    }
  }

  const byId = new Map<string, SwarmMessageSignal>();
  const register = (sig: SwarmMessageSignal) => {
    if (!sig.from || !sig.to || sig.from === sig.to) return;
    if (!byId.has(sig.id)) {
      byId.set(sig.id, sig);
    }
  };

  const emitBoardMessage = (msg: ParsedBoardMessage, fallbackTs: number, kind: SwarmMessageSourceKind) => {
    const from = normalizeHandle(msg.agent);
    if (!from) return;
    const ts = parseBoardTimestamp(msg.time, fallbackTs);
    const snippet = compactSnippet(msg.text);
    const { targets, hasAll } = extractMentionHandles(msg.text);
    const concreteTargets = targets.filter((t) => t !== from);

    let slot = 0;
    if (hasAll) {
      register({
        id: `board-seq-${msg.seq}:${from}->${SWARM_BROADCAST_TARGET}`,
        from,
        to: SWARM_BROADCAST_TARGET,
        ts,
        kind,
        broadcastSlot: slot,
        text: snippet,
      });
      slot += 1;
    }

    for (const target of concreteTargets) {
      register({
        id: `board-seq-${msg.seq}:${from}->${target}`,
        from,
        to: target,
        ts,
        kind,
        broadcastSlot: slot,
        text: snippet,
      });
      slot += 1;
    }

    // Worker posting status/progress on board without explicit @mention reports up to Coordinator (Queen)
    if (!hasAll && concreteTargets.length === 0 && from !== SWARM_QUEEN_KEY) {
      register({
        id: `board-seq-${msg.seq}:${from}->${SWARM_QUEEN_KEY}`,
        from,
        to: SWARM_QUEEN_KEY,
        ts,
        kind,
        broadcastSlot: 0,
        text: snippet,
      });
    }
  };

  for (const ev of events) {
    if (ev.kind === "tool_call") {
      const toolName = (ev.name || "").trim();
      const input = parseJsonRecord(ev.input);
      if (!input) continue;
      const callId = ev.call_id || ev.id;

      if (POST_TOOL_RE.test(toolName)) {
        const text =
          (typeof input.text === "string" && input.text) ||
          (typeof input.message === "string" && input.message) ||
          (typeof input.content === "string" && input.content) ||
          "";
        const { targets, hasAll } = extractMentionHandles(text);
        const concreteTargets = targets.filter((t) => t !== SWARM_QUEEN_KEY);
        const seq = postedSeqByCallId.get(callId);
        const prefix = seq !== undefined ? `board-seq-${seq}` : `post:${callId}`;
        const snippet = compactSnippet(text);

        let slot = 0;
        if (hasAll) {
          register({
            id: `${prefix}:${SWARM_QUEEN_KEY}->${SWARM_BROADCAST_TARGET}`,
            from: SWARM_QUEEN_KEY,
            to: SWARM_BROADCAST_TARGET,
            ts: ev.ts,
            kind: "post_message",
            broadcastSlot: slot,
            parentCallId: callId,
            text: snippet,
          });
          slot += 1;
        }
        for (const target of concreteTargets) {
          register({
            id: `${prefix}:${SWARM_QUEEN_KEY}->${target}`,
            from: SWARM_QUEEN_KEY,
            to: target,
            ts: ev.ts,
            kind: "post_message",
            broadcastSlot: slot,
            parentCallId: callId,
            text: snippet,
          });
          slot += 1;
        }
        continue;
      }

      if (SWARM_TOOL_RE.test(toolName)) {
        const action = typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
        if (action !== "add" && action !== "model") continue;
        const baseName = normalizeHandle(input.name);
        if (!baseName || baseName === SWARM_QUEEN_KEY) continue;
        const snippet = compactSnippet(input.brief);

        const shardCount =
          action === "add" && Array.isArray(input.tasks) && input.tasks.length > 0
            ? Math.min(SWARM_SIGNAL_MAX_SHARDS, input.tasks.length)
            : action === "add" && typeof input.n === "number" && input.n > 1
              ? Math.min(SWARM_SIGNAL_MAX_SHARDS, Math.floor(input.n))
              : 0;

        if (shardCount > 0) {
          for (let i = 1; i <= shardCount; i += 1) {
            const target = `${baseName}-${i}`;
            register({
              id: `swarm:${callId}:${SWARM_QUEEN_KEY}->${target}`,
              from: SWARM_QUEEN_KEY,
              to: target,
              ts: ev.ts,
              kind: "swarm_add",
              broadcastSlot: i - 1,
              parentCallId: callId,
              text: snippet,
            });
          }
        } else {
          register({
            id: `swarm:${callId}:${SWARM_QUEEN_KEY}->${baseName}`,
            from: SWARM_QUEEN_KEY,
            to: baseName,
            ts: ev.ts,
            kind: "swarm_add",
            broadcastSlot: 0,
            parentCallId: callId,
            text: snippet,
          });
        }
        continue;
      }

      if (SEND_TOOL_RE.test(toolName)) {
        const sender =
          normalizeHandle(input.from ?? input.sender ?? input.source) || SWARM_QUEEN_KEY;
        const bodyText =
          (typeof input.text === "string" && input.text) ||
          (typeof input.message === "string" && input.message) ||
          (typeof input.content === "string" && input.content) ||
          "";
        const explicitTargets = collectExplicitToHandles(input);
        const mentioned = extractMentionHandles(bodyText);
        const allTargets: string[] = [...explicitTargets];
        if (mentioned.hasAll && !allTargets.includes(SWARM_BROADCAST_TARGET)) {
          allTargets.push(SWARM_BROADCAST_TARGET);
        }
        for (const t of mentioned.targets) {
          if (!allTargets.includes(t)) allTargets.push(t);
        }
        const snippet = compactSnippet(bodyText);
        let slot = 0;
        for (const target of allTargets) {
          if (target === sender) continue;
          register({
            id: `send:${callId}:${sender}->${target}`,
            from: sender,
            to: target,
            ts: ev.ts,
            kind: "send_message",
            broadcastSlot: slot,
            parentCallId: callId,
            text: snippet,
          });
          slot += 1;
        }
        continue;
      }

      if (SUBAGENT_TOOL_RE.test(toolName)) {
        const target =
          normalizeHandle(input.name ?? input.Role ?? input.role ?? input.TypeName ?? input.subagent_type ?? input.agent) || callId;
        const snippet = compactSnippet(input.Prompt ?? input.prompt ?? input.description ?? input.task);
        register({
          id: `sub:${callId}:${SWARM_QUEEN_KEY}->${target}`,
          from: SWARM_QUEEN_KEY,
          to: target,
          ts: ev.ts,
          kind: "invoke_subagent",
          broadcastSlot: 0,
          parentCallId: callId,
          text: snippet,
        });
        continue;
      }
      continue;
    }

    if (ev.kind === "tool_result") {
      if (!ev.output) continue;
      if (READ_BOARD_TOOL_RE.test((ev.name || "").trim()) || ev.output.includes('"messages"')) {
        const msgs = parseBoardMessagesFromText(ev.output);
        for (const m of msgs) {
          emitBoardMessage(m, ev.ts, "read_board");
        }
      }
      continue;
    }

    if (ev.kind === "system") {
      const peer = ev.peer;
      if (peer) {
        const sender = normalizeHandle(
          peer.alias || peer.sender?.agent || "",
        );
        if (sender && sender !== SWARM_QUEEN_KEY) {
          const { targets, hasAll } = extractMentionHandles(ev.text || "");
          const concrete = targets.filter((t) => t !== sender);
          const snippet = compactSnippet(ev.text);
          if (hasAll) {
            register({
              id: `peer:${peer.id}:${sender}->${SWARM_BROADCAST_TARGET}`,
              from: sender,
              to: SWARM_BROADCAST_TARGET,
              ts: ev.ts,
              kind: "system_board",
              broadcastSlot: 0,
              text: snippet,
            });
          } else if (concrete.length > 0) {
            concrete.forEach((target, idx) => {
              register({
                id: `peer:${peer.id}:${sender}->${target}`,
                from: sender,
                to: target,
                ts: ev.ts,
                kind: "system_board",
                broadcastSlot: idx,
                text: snippet,
              });
            });
          } else {
            register({
              id: `peer:${peer.id}:${sender}->${SWARM_QUEEN_KEY}`,
              from: sender,
              to: SWARM_QUEEN_KEY,
              ts: ev.ts,
              kind: "system_board",
              broadcastSlot: 0,
              text: snippet,
            });
          }
        }
      }
      if (ev.text && ev.text.includes('"messages"')) {
        const msgs = parseBoardMessagesFromText(ev.text);
        for (const m of msgs) {
          emitBoardMessage(m, ev.ts, "system_board");
        }
      }
      continue;
    }

    if (ev.kind === "user_message" && ev.text && ev.text.includes('"messages"')) {
      const msgs = parseBoardMessagesFromText(ev.text);
      for (const m of msgs) {
        emitBoardMessage(m, ev.ts, "system_board");
      }
    }
  }

  const all = [...byId.values()];
  if (all.length <= SWARM_MESSAGE_SIGNAL_MAX_COUNT) return all;
  return all.slice(-SWARM_MESSAGE_SIGNAL_MAX_COUNT);
}

// ---------------------------------------------------------------------------
// Reactive per-agent store (zero browser/relay side-effects; SSR & Node safe)
// ---------------------------------------------------------------------------

interface SwarmSignalStoreEntry {
  fingerprint: string;
  signals: readonly SwarmMessageSignal[];
}

const EMPTY_SIGNALS: readonly SwarmMessageSignal[] = Object.freeze([]);
const signalEntries = new Map<string, SwarmSignalStoreEntry>();
const signalListeners = new Map<string, Set<() => void>>();
const NOOP = () => {};

function emitSignals(agentKey: string): void {
  const set = signalListeners.get(agentKey);
  if (!set || set.size === 0) return;
  for (const fn of [...set]) fn();
}

function eventsFingerprint(events: readonly ConvEvent[]): string {
  const len = events.length;
  if (len === 0) return "0";
  const last = events[len - 1]!;
  const prev = len > 1 ? events[len - 2] : undefined;
  return `${len}:${last.id}:${last.ts}:${last.partial ? 1 : 0}:${prev?.id ?? ""}`;
}

function sameSignalIds(a: readonly SwarmMessageSignal[], b: readonly SwarmMessageSignal[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.id !== b[i]!.id) return false;
  }
  return true;
}

/**
 * Extracts and stores bounded real Swarm message signals for `agentKey`.
 * O(1) no-op when `events` fingerprint has not changed, and preserves referential equality
 * when extracted signal IDs are identical so subscribers never re-render needlessly.
 */
export function setSwarmMessageSignals(agentKey: string, events: readonly ConvEvent[]): void {
  if (!agentKey) return;
  const fp = eventsFingerprint(events);
  const prev = signalEntries.get(agentKey);
  if (prev && prev.fingerprint === fp) return;

  const extracted = extractSwarmMessageSignals(events);
  if (prev && sameSignalIds(prev.signals, extracted)) {
    prev.fingerprint = fp;
    return;
  }

  if (!signalEntries.has(agentKey) && signalEntries.size >= SWARM_SIGNAL_STORE_MAX_AGENTS) {
    const oldest = signalEntries.keys().next().value;
    if (oldest !== undefined) {
      signalEntries.delete(oldest);
      emitSignals(oldest);
    }
  }
  signalEntries.set(agentKey, { fingerprint: fp, signals: Object.freeze(extracted) });
  emitSignals(agentKey);
}

export function getSwarmMessageSignals(agentKey: string | undefined): readonly SwarmMessageSignal[] {
  if (!agentKey) return EMPTY_SIGNALS;
  return signalEntries.get(agentKey)?.signals ?? EMPTY_SIGNALS;
}

export function clearSwarmMessageSignalsForTest(agentKey?: string): void {
  if (agentKey) {
    signalEntries.delete(agentKey);
    emitSignals(agentKey);
    return;
  }
  const keys = [...signalEntries.keys()];
  signalEntries.clear();
  for (const k of keys) emitSignals(k);
}

export function useSwarmMessageSignals(agentKey: string | undefined): readonly SwarmMessageSignal[] {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!agentKey) return NOOP;
      let set = signalListeners.get(agentKey);
      if (!set) {
        set = new Set();
        signalListeners.set(agentKey, set);
      }
      set.add(onStoreChange);
      return () => {
        const cur = signalListeners.get(agentKey);
        if (!cur) return;
        cur.delete(onStoreChange);
        if (cur.size === 0) signalListeners.delete(agentKey);
      };
    },
    [agentKey],
  );
  const getSnapshot = useCallback(
    () => (agentKey ? (signalEntries.get(agentKey)?.signals ?? EMPTY_SIGNALS) : EMPTY_SIGNALS),
    [agentKey],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
