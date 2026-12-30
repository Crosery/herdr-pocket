import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { ConvEvent } from "@herdr-pocket/protocol";

// Transpile .ts/.tsx modules and stub browser-only CSS/asset/@xterm imports so this test
// executes the real `shouldTriggerChatReturnCatchup` exported from `AgentsView.tsx` in Node.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) {
      return { url: `stub:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("stub:@xterm/")) {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export class Terminal {} export class FitAddon {} export class ImageAddon {} export class Unicode11Addon {} export class WebglAddon {} export default {};",
      };
    }
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (/\.(?:png|webp|svg|jpg|jpeg|gif|ico|woff2?|ttf)$/.test(url)) {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (
      (url.endsWith(".tsx") || url.endsWith(".ts")) &&
      !url.includes("/node_modules/") &&
      !url.endsWith("issue21-term-to-chat-catchup.test.ts")
    ) {
      const filePath = fileURLToPath(url);
      const sourceText = readFileSync(filePath, "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const storage = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => storage.get(k) ?? null,
  setItem: (k: string, v: string) => {
    storage.set(k, v);
  },
  removeItem: (k: string) => {
    storage.delete(k);
  },
};

const {
  CHAT_RETURN_CATCHUP_MIN_INTERVAL_MS,
  shouldTriggerChatReturnCatchup,
} = await import("../src/views/AgentsView.tsx");
const { reconcileSessionEventsBatch } = await import("../src/lib/chatFold.ts");
const {
  chatQueueStore,
  clearAgentChatQueueState,
  resetChatQueueForTest,
} = await import("../src/lib/chatQueue.ts");

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const AGENTS_VIEW_PATH = resolve(DESKTOP_ROOT, "src/views/AgentsView.tsx");

/** Extracts a balanced `{ ... }` or `( ... )` slice starting at `openIdx`, skipping strings and comments. */
function extractBalanced(src: string, openIdx: number, openChar: "{" | "(", closeChar: "}" | ")"): string {
  assert.equal(src[openIdx], openChar, `expected '${openChar}' at index ${openIdx}`);
  let depth = 0;
  let inStr: "'" | '"' | "`" | null = null;
  let escaped = false;
  for (let i = openIdx; i < src.length; i += 1) {
    const ch = src[i]!;
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === inStr) {
        inStr = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      inStr = ch;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i);
      if (nl < 0) break;
      i = nl;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return src.slice(openIdx, i + 1);
    }
  }
  throw new Error(`unbalanced ${openChar}...${closeChar} starting at ${openIdx}`);
}

/** Deterministic PRNG (Mulberry32) for reproducible transition fuzzing. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeConvEvent(id: string, kind: "user_message" | "assistant_message", text: string, tsMs: number, pos: string): ConvEvent {
  return { id, kind, text, ts: tsMs, pos };
}

beforeEach(() => {
  storage.clear();
  resetChatQueueForTest();
});

afterEach(() => {
  resetChatQueueForTest();
  storage.clear();
});

describe("Issue #21 Bug 2 Part 2: eager session.events catch-up on term->chat and chat tab return", () => {
  test("shouldTriggerChatReturnCatchup covers full mode/visibility/hibernation/shell/cooldown matrix", () => {
    assert.equal(CHAT_RETURN_CATCHUP_MIN_INTERVAL_MS, 1_500);

    // 1. Core positive transitions
    assert.equal(
      shouldTriggerChatReturnCatchup({
        prevMode: "term",
        nextMode: "chat",
        prevVisible: true,
        nextVisible: true,
        streamHibernated: false,
        isShell: false,
        lastCatchupAt: 0,
        nowMs: 10_000,
      }),
      true,
      "term -> chat while visible must trigger eager catch-up",
    );

    assert.equal(
      shouldTriggerChatReturnCatchup({
        prevMode: "chat",
        nextMode: "chat",
        prevVisible: false,
        nextVisible: true,
        streamHibernated: false,
        isShell: false,
        lastCatchupAt: 0,
        nowMs: 10_000,
      }),
      true,
      "hidden -> visible while in chat within 45s hibernation window must trigger eager catch-up",
    );

    assert.equal(
      shouldTriggerChatReturnCatchup({
        prevMode: "term",
        nextMode: "chat",
        prevVisible: false,
        nextVisible: true,
        streamHibernated: false,
        isShell: false,
        lastCatchupAt: 0,
        nowMs: 10_000,
      }),
      true,
      "simultaneous term -> chat and hidden -> visible must trigger eager catch-up",
    );

    // 2. Non-chat / hidden / steady-state transitions must NOT trigger
    const negativeTransitions: Array<[string, Parameters<typeof shouldTriggerChatReturnCatchup>[0]]> = [
      [
        "chat -> term while visible",
        {
          prevMode: "chat",
          nextMode: "term",
          prevVisible: true,
          nextVisible: true,
          streamHibernated: false,
          isShell: false,
          lastCatchupAt: 0,
          nowMs: 10_000,
        },
      ],
      [
        "chat -> term while becoming visible",
        {
          prevMode: "chat",
          nextMode: "term",
          prevVisible: false,
          nextVisible: true,
          streamHibernated: false,
          isShell: false,
          lastCatchupAt: 0,
          nowMs: 10_000,
        },
      ],
      [
        "visible -> hidden while in chat",
        {
          prevMode: "chat",
          nextMode: "chat",
          prevVisible: true,
          nextVisible: false,
          streamHibernated: false,
          isShell: false,
          lastCatchupAt: 0,
          nowMs: 10_000,
        },
      ],
      [
        "visible -> hidden while in term",
        {
          prevMode: "term",
          nextMode: "term",
          prevVisible: true,
          nextVisible: false,
          streamHibernated: false,
          isShell: false,
          lastCatchupAt: 0,
          nowMs: 10_000,
        },
      ],
      [
        "term -> chat while hidden",
        {
          prevMode: "term",
          nextMode: "chat",
          prevVisible: false,
          nextVisible: false,
          streamHibernated: false,
          isShell: false,
          lastCatchupAt: 0,
          nowMs: 10_000,
        },
      ],
      [
        "hidden -> visible while staying in term",
        {
          prevMode: "term",
          nextMode: "term",
          prevVisible: false,
          nextVisible: true,
          streamHibernated: false,
          isShell: false,
          lastCatchupAt: 0,
          nowMs: 10_000,
        },
      ],
      [
        "steady visible chat (unrelated re-render)",
        {
          prevMode: "chat",
          nextMode: "chat",
          prevVisible: true,
          nextVisible: true,
          streamHibernated: false,
          isShell: false,
          lastCatchupAt: 0,
          nowMs: 10_000,
        },
      ],
      [
        "steady hidden chat",
        {
          prevMode: "chat",
          nextMode: "chat",
          prevVisible: false,
          nextVisible: false,
          streamHibernated: false,
          isShell: false,
          lastCatchupAt: 0,
          nowMs: 10_000,
        },
      ],
    ];
    for (const [label, input] of negativeTransitions) {
      assert.equal(shouldTriggerChatReturnCatchup(input), false, `expected false for: ${label}`);
    }

    // 3. Bare shell guard: NEVER fire session.events catch-up for shell terminals
    for (const [label, prevMode, prevVisible] of [
      ["shell term -> chat", "term", true],
      ["shell hidden -> visible in chat", "chat", false],
      ["shell simultaneous term -> chat + hidden -> visible", "term", false],
    ] as const) {
      assert.equal(
        shouldTriggerChatReturnCatchup({
          prevMode,
          nextMode: "chat",
          prevVisible,
          nextVisible: true,
          streamHibernated: false,
          isShell: true,
          lastCatchupAt: 0,
          nowMs: 10_000,
        }),
        false,
        `expected false for ${label}`,
      );
    }

    // 4. Hibernation dedup: when streamHibernated is true, un-hibernating already runs the full 200-event initial load
    for (const [label, prevMode, prevVisible] of [
      ["hibernated hidden -> visible in chat", "chat", false],
      ["hibernated term -> chat", "term", true],
      ["hibernated simultaneous return", "term", false],
    ] as const) {
      assert.equal(
        shouldTriggerChatReturnCatchup({
          prevMode,
          nextMode: "chat",
          prevVisible,
          nextVisible: true,
          streamHibernated: true,
          isShell: false,
          lastCatchupAt: 0,
          nowMs: 60_000,
        }),
        false,
        `expected false for ${label} to avoid double-fetching on un-hibernate`,
      );
    }

    // 5. Cold first visit (`chatVisited: false`) and agent switch (`agentChanged: true`) dedup
    assert.equal(
      shouldTriggerChatReturnCatchup({
        prevMode: "term",
        nextMode: "chat",
        prevVisible: true,
        nextVisible: true,
        streamHibernated: false,
        isShell: false,
        chatVisited: false,
        lastCatchupAt: 0,
        nowMs: 10_000,
      }),
      false,
      "cold first-ever visit to chat defers to initial 200-event session fetch",
    );
    assert.equal(
      shouldTriggerChatReturnCatchup({
        prevMode: "term",
        nextMode: "chat",
        prevVisible: true,
        nextVisible: true,
        streamHibernated: false,
        isShell: false,
        agentChanged: true,
        lastCatchupAt: 0,
        nowMs: 10_000,
      }),
      false,
      "agent switch defers to main session switch initial load",
    );

    // 6. Cooldown behavior: throttles rapid tab flapping, ALWAYS allows explicit term -> chat override
    assert.equal(
      shouldTriggerChatReturnCatchup({
        prevMode: "chat",
        nextMode: "chat",
        prevVisible: false,
        nextVisible: true,
        streamHibernated: false,
        isShell: false,
        lastCatchupAt: 10_000,
        nowMs: 10_000,
        minIntervalMs: 1_500,
      }),
      false,
      "same-ms tab flap inside cooldown must be suppressed",
    );
    assert.equal(
      shouldTriggerChatReturnCatchup({
        prevMode: "chat",
        nextMode: "chat",
        prevVisible: false,
        nextVisible: true,
        streamHibernated: false,
        isShell: false,
        lastCatchupAt: 10_000,
        nowMs: 11_499,
        minIntervalMs: 1_500,
      }),
      false,
      "tab flap 1ms before cooldown expiry must be suppressed",
    );
    assert.equal(
      shouldTriggerChatReturnCatchup({
        prevMode: "chat",
        nextMode: "chat",
        prevVisible: false,
        nextVisible: true,
        streamHibernated: false,
        isShell: false,
        lastCatchupAt: 10_000,
        nowMs: 11_500,
        minIntervalMs: 1_500,
      }),
      true,
      "tab return at exact cooldown boundary must trigger",
    );
    assert.equal(
      shouldTriggerChatReturnCatchup({
        prevMode: "term",
        nextMode: "chat",
        prevVisible: true,
        nextVisible: true,
        streamHibernated: false,
        isShell: false,
        lastCatchupAt: 10_000,
        nowMs: 10_100,
        minIntervalMs: 1_500,
      }),
      true,
      "explicit term -> chat MUST override cooldown so commands run in terminal sync immediately",
    );
    assert.equal(
      shouldTriggerChatReturnCatchup({
        prevMode: "term",
        nextMode: "chat",
        prevVisible: false,
        nextVisible: true,
        streamHibernated: false,
        isShell: false,
        lastCatchupAt: 10_000,
        nowMs: 10_050,
        minIntervalMs: 1_500,
      }),
      true,
      "simultaneous term -> chat + hidden -> visible inside cooldown must override cooldown",
    );

    // 7. Clock edge cases: first-ever catch-up at small timestamp, backward NTP jump, minIntervalMs=0, NaN fallback
    assert.equal(
      shouldTriggerChatReturnCatchup({
        prevMode: "chat",
        nextMode: "chat",
        prevVisible: false,
        nextVisible: true,
        streamHibernated: false,
        isShell: false,
        lastCatchupAt: 0,
        nowMs: 250,
        minIntervalMs: 1_500,
      }),
      true,
      "lastCatchupAt=0 means never ran before even when nowMs < minIntervalMs",
    );
    assert.equal(
      shouldTriggerChatReturnCatchup({
        prevMode: "chat",
        nextMode: "chat",
        prevVisible: false,
        nextVisible: true,
        streamHibernated: false,
        isShell: false,
        lastCatchupAt: 50_000,
        nowMs: 40_000,
        minIntervalMs: 1_500,
      }),
      true,
      "backward clock jump (NTP adjustment) must not permanently stall catch-up",
    );
    assert.equal(
      shouldTriggerChatReturnCatchup({
        prevMode: "chat",
        nextMode: "chat",
        prevVisible: false,
        nextVisible: true,
        streamHibernated: false,
        isShell: false,
        lastCatchupAt: 10_000,
        nowMs: 10_010,
        minIntervalMs: 0,
      }),
      true,
      "minIntervalMs=0 disables tab-flap cooldown",
    );
    assert.equal(
      shouldTriggerChatReturnCatchup({
        prevMode: "chat",
        nextMode: "chat",
        prevVisible: false,
        nextVisible: true,
        streamHibernated: false,
        isShell: false,
        lastCatchupAt: 10_000,
        nowMs: 10_200,
        minIntervalMs: Number.NaN,
      }),
      false,
      "non-finite minIntervalMs falls back safely to default cooldown",
    );
  });

  test("AgentsView.tsx balanced-block wiring invokes rpcCall(session.events, limit: 80) -> applySessionEventsResponse('reopened') without double-fetch", () => {
    const src = readFileSync(AGENTS_VIEW_PATH, "utf8");

    // 1. Exported pure helper exists and parses cleanly
    const helperDeclIdx = src.indexOf("export function shouldTriggerChatReturnCatchup(");
    assert.ok(helperDeclIdx >= 0, "AgentsView.tsx must export shouldTriggerChatReturnCatchup");

    // 2. Locate the catch-up useEffect block via balanced parens
    const callIdx = src.indexOf("shouldTriggerChatReturnCatchup(", helperDeclIdx + 50);
    assert.ok(callIdx > helperDeclIdx, "AgentDetailPanel must invoke shouldTriggerChatReturnCatchup(...) inside an effect");
    const effectStartIdx = src.lastIndexOf("useEffect(", callIdx);
    assert.ok(effectStartIdx >= 0 && callIdx - effectStartIdx < 1200, "shouldTriggerChatReturnCatchup must live inside a useEffect");
    const effectCall = extractBalanced(src, effectStartIdx + "useEffect".length, "(", ")");

    // Verify transition tracking + hibernation/shell/agentChanged guards
    assert.ok(effectCall.includes("catchupPrevRef.current"), "effect must read/update catchupPrevRef");
    assert.ok(effectCall.includes("prev.agentKey !== agent.key"), "effect must detect agent switches");
    assert.ok(
      effectCall.includes("streamHibernated: streamHibernated || prev.streamHibernated"),
      "effect must guard against double-fetch across both current and previous streamHibernated state",
    );
    assert.ok(effectCall.includes("isShell: Boolean(agent.isShell)"), "effect must pass isShell guard");
    assert.ok(effectCall.includes("lastChatCatchupByAgentRef.current"), "effect must track per-agent cooldown timestamps");

    // Verify exact lightweight RPC call and reopened reconciliation with epoch + unmount + agent-switch guards
    assert.match(
      effectCall,
      /rpcCall\(\s*agent\.deviceId\s*,\s*"session\.events"\s*,\s*\{\s*agent:\s*reqAgentKey\s*,(?:\s*\.\.\.catchupDelta\s*,)?\s*limit:\s*80\s*\}\s*\)/,
      "catch-up effect must issue lightweight rpcCall(agent.deviceId, 'session.events', { agent: reqAgentKey, ...catchupDelta, limit: 80 })",
    );
    assert.match(
      effectCall,
      /applySessionEventsResponse\(\s*"reopened"\s*,\s*reqAgentKey\s*,\s*reqSessionKey\s*,\s*res\s*,\s*\{\s*reqEpoch:\s*catchupEpoch\s*,?\s*\}\s*\)/,
      "catch-up effect must merge via applySessionEventsResponse('reopened', reqAgentKey, reqSessionKey, res, { reqEpoch: catchupEpoch })",
    );
    assert.ok(
      effectCall.includes("!mountedRef.current || activeAgentKeyRef.current !== reqAgentKey"),
      "catch-up async callback must discard responses after unmount or agent switch",
    );
    assert.ok(
      effectCall.includes(".delete(reqAgentKey)"),
      "catch-up RPC error handler must clear its cooldown stamp so next return can retry immediately",
    );

    // Extract the dependency array of the catch-up useEffect and verify every required dependency is listed
    const depsOpenIdx = effectCall.lastIndexOf("[");
    assert.ok(depsOpenIdx > 0, "catch-up useEffect must have an explicit dependency array");
    const depsText = effectCall.slice(depsOpenIdx);
    for (const dep of [
      "activeMode",
      "agent.deviceId",
      "agent.isShell",
      "agent.key",
      "agent.sessionKey",
      "applySessionEventsResponse",
      "chatVisited",
      "streamHibernated",
      "visible",
    ]) {
      assert.ok(depsText.includes(dep), `catch-up useEffect deps must include ${dep}`);
    }

    // 3. Verify the existing prevPollVisibleRef recovery effect does NOT double-fetch when activeMode === 'chat' or hibernated
    const prevPollIdx = src.indexOf("const prevPollVisibleRef = useRef(visible);");
    assert.ok(prevPollIdx >= 0, "expected prevPollVisibleRef in AgentsView.tsx");
    const prevPollEffectIdx = src.indexOf("useEffect(", prevPollIdx);
    const prevPollEffect = extractBalanced(src, prevPollEffectIdx + "useEffect".length, "(", ")");
    assert.ok(
      prevPollEffect.includes('!streamLiveRef.current && !streamHibernated && activeMode !== "chat" && agent.sessionKey'),
      "prevPollVisibleRef recovery must skip chat mode & hibernated streams so visible false->true never double-fetches",
    );
  });

  test("reopened catch-up batch merges missed terminal turns, rotates cleanly without wiping optimistic bubbles, and discards stale agent/session responses", () => {
    const agentA = "host1/hc:issue21-a";
    const agentB = "host1/hc:issue21-b";
    const turn1User = makeConvEvent("e1", "user_message", "turn 1 prompt", 1_000, "000100");
    const turn1Asst = makeConvEvent("e2", "assistant_message", "turn 1 reply", 2_000, "000200");
    const turn2User = makeConvEvent("e3", "user_message", "ran in terminal", 3_000, "000300");
    const turn2Asst = makeConvEvent("e4", "assistant_message", "turn 2 terminal reply", 4_000, "000400");

    // Case A: Same session S1 — user ran turn 2 in terminal while SSE missed it; returning term->chat merges cleanly
    const mergeVerdict = reconcileSessionEventsBatch({
      kind: "reopened",
      prevEvents: [turn1User, turn1Asst],
      owner: { agentKey: agentA, sessionKey: "S1" },
      track: { agentKey: agentA, sessionKey: "S1" },
      requestAgentKey: agentA,
      requestSessionKey: "S1",
      responseSessionKey: "S1",
      responseEvents: [turn1Asst, turn2User, turn2Asst],
      more: true,
      nextBefore: "000150",
    });
    assert.equal(mergeVerdict.action, "merge");
    assert.equal(mergeVerdict.sessionChanged, false);
    assert.equal(mergeVerdict.olderCursor, undefined, "reopened catch-up must NOT clobber existing olderCursor");
    assert.deepEqual(
      mergeVerdict.events.map((e) => e.id),
      ["e1", "e2", "e3", "e4"],
    );

    // Case B: Session rotated in terminal (S1 -> S2) while optimistic outgoing bubble exists
    chatQueueStore.set((prev) => ({
      ...prev,
      outgoingByAgent: {
        [agentA]: [
          {
            id: "out-1",
            deviceId: "host1",
            agentKey: agentA,
            text: "optimistic follow-up",
            attachments: [],
            attachedCount: 0,
            attachedNames: [],
            ts: 5_000,
            state: "sent",
          },
        ],
      },
    }));
    const rotateEvent = makeConvEvent("s2-e1", "user_message", "new session turn", 6_000, "000010");
    const rotateVerdict = reconcileSessionEventsBatch({
      kind: "reopened",
      prevEvents: [turn1User, turn1Asst],
      owner: { agentKey: agentA, sessionKey: "S1" },
      track: { agentKey: agentA, sessionKey: "S1" },
      requestAgentKey: agentA,
      requestSessionKey: "S1",
      responseSessionKey: "S2",
      responseEvents: [rotateEvent],
      more: false,
      nextBefore: null,
    });
    assert.equal(rotateVerdict.action, "replace");
    assert.equal(rotateVerdict.sessionChanged, true);
    assert.equal(rotateVerdict.nextOwner.sessionKey, "S2");
    assert.deepEqual(rotateVerdict.events.map((e) => e.id), ["s2-e1"]);
    // Mirrors applySessionEventsResponse(verdict.sessionChanged) preserving outgoing from #20
    clearAgentChatQueueState(agentA, { preserveOutgoing: true });
    assert.equal(
      chatQueueStore.get().outgoingByAgent[agentA]?.length,
      1,
      "catch-up rotation must preserve optimistic outgoing bubbles",
    );

    // Case C: Stale catch-up arrives after switching to agentB -> MUST discard
    const staleAgentVerdict = reconcileSessionEventsBatch({
      kind: "reopened",
      prevEvents: [],
      owner: { agentKey: agentB, sessionKey: "SB1" },
      track: { agentKey: agentB, sessionKey: "SB1" },
      requestAgentKey: agentA,
      requestSessionKey: "S1",
      responseSessionKey: "S1",
      responseEvents: [turn2Asst],
    });
    assert.equal(staleAgentVerdict.action, "discard");

    // Case D: Stale catch-up for S1 arrives after owner moved to S3 -> MUST discard
    const staleSessionVerdict = reconcileSessionEventsBatch({
      kind: "reopened",
      prevEvents: [rotateEvent],
      owner: { agentKey: agentA, sessionKey: "S3" },
      track: { agentKey: agentA, sessionKey: "S3" },
      requestAgentKey: agentA,
      requestSessionKey: "S1",
      responseSessionKey: "S1",
      responseEvents: [turn2Asst],
    });
    assert.equal(staleSessionVerdict.action, "discard");

    // Case E: Cold session discovery (terminal created first session before liveStore synced agent.sessionKey)
    const coldBindVerdict = reconcileSessionEventsBatch({
      kind: "reopened",
      prevEvents: [],
      owner: { agentKey: agentA, sessionKey: null },
      track: { agentKey: agentA, sessionKey: null },
      requestAgentKey: agentA,
      requestSessionKey: null,
      responseSessionKey: "S-fresh",
      responseEvents: [turn1User, turn1Asst],
    });
    assert.equal(coldBindVerdict.action, "merge");
    assert.equal(coldBindVerdict.nextOwner.sessionKey, "S-fresh");
    assert.deepEqual(coldBindVerdict.events.map((e) => e.id), ["e1", "e2"]);
  });

  test("300-step randomized mode/visibility/hibernation/multi-agent churn fuzz proves 100% catch-up coverage and bounded RPC rate", () => {
    const rng = mulberry32(0x21c0ffee);
    const minIntervalMs = CHAT_RETURN_CATCHUP_MIN_INTERVAL_MS;
    const HIBERNATE_MS = 45_000;

    type SimAgent = { key: string; isShell: boolean; chatVisited: boolean; working: boolean };
    const agents: SimAgent[] = [
      { key: "host1/hc:a1", isShell: false, chatVisited: true, working: false },
      { key: "host1/hc:a2", isShell: false, chatVisited: true, working: true },
      { key: "host1/hc:sh", isShell: true, chatVisited: true, working: false },
    ];

    let curAgent = agents[0]!;
    let prevMode: "chat" | "term" = "chat";
    let prevVisible = true;
    let prevHibernated = false;
    let hiddenSinceMs: number | null = null;
    let nowMs = 100_000;
    const lastCatchupByAgent = new Map<string, number>();
    const visibilityOnlyRpcTimesByAgent = new Map<string, number[]>();

    let termToChatEligible = 0;
    let termToChatTriggered = 0;
    let visibleReturnOutsideCooldownEligible = 0;
    let visibleReturnOutsideCooldownTriggered = 0;
    let visibleReturnInsideCooldownSuppressed = 0;
    let hibernatedSkipped = 0;
    let shellSkipped = 0;
    let totalTriggered = 0;

    for (let step = 0; step < 300; step += 1) {
      // Advance time: mix rapid flaps (50..750ms), medium pauses (1.6..15s), and >45s hibernation windows (46..65s)
      const rTime = rng();
      const dt =
        rTime < 0.4
          ? 50 + Math.floor(rng() * 700)
          : rTime < 0.85
            ? 1_600 + Math.floor(rng() * 13_400)
            : 46_000 + Math.floor(rng() * 19_000);
      nowMs += dt;

      // Hibernation fires if tab stayed hidden >= 45s while agent is not working
      if (!prevVisible && hiddenSinceMs !== null && !curAgent.working && nowMs - hiddenSinceMs >= HIBERNATE_MS) {
        prevHibernated = true;
      }

      // Pick next action
      const rAct = rng();
      let nextAgent = curAgent;
      let nextMode: "chat" | "term" = prevMode;
      let nextVisible = prevVisible;
      if (rAct < 0.34) {
        nextMode = prevMode === "chat" ? "term" : "chat";
      } else if (rAct < 0.74) {
        nextVisible = !prevVisible;
      } else if (rAct < 0.88) {
        nextMode = prevMode === "chat" ? "term" : "chat";
        nextVisible = !prevVisible;
      } else {
        nextAgent = agents[Math.floor(rng() * agents.length)]!;
        nextMode = rng() < 0.65 ? "chat" : "term";
        nextVisible = rng() < 0.6;
      }

      const agentChanged = nextAgent.key !== curAgent.key;
      const effectiveHibernated = agentChanged ? false : prevHibernated;
      const lastAt = lastCatchupByAgent.get(nextAgent.key) ?? 0;

      const triggered = shouldTriggerChatReturnCatchup({
        prevMode,
        nextMode,
        prevVisible,
        nextVisible,
        streamHibernated: effectiveHibernated,
        isShell: nextAgent.isShell,
        chatVisited: nextAgent.chatVisited,
        agentChanged,
        lastCatchupAt: lastAt,
        nowMs,
        minIntervalMs,
      });

      const isTermToChat = prevMode !== "chat" && nextMode === "chat";
      const isHiddenToVisible = !prevVisible && nextVisible;

      if (nextAgent.isShell) {
        assert.equal(triggered, false, `step ${step}: shell must never trigger`);
        if (nextVisible && nextMode === "chat" && (isTermToChat || isHiddenToVisible)) shellSkipped += 1;
      } else if (agentChanged) {
        assert.equal(triggered, false, `step ${step}: agent change must never double-trigger`);
      } else if (effectiveHibernated) {
        assert.equal(triggered, false, `step ${step}: hibernated stream must never double-trigger`);
        if (nextVisible && nextMode === "chat" && (isTermToChat || isHiddenToVisible)) hibernatedSkipped += 1;
      } else if (nextVisible && nextMode === "chat") {
        if (isTermToChat) {
          termToChatEligible += 1;
          assert.equal(triggered, true, `step ${step}: eligible term -> chat must ALWAYS trigger`);
          if (triggered) termToChatTriggered += 1;
        } else if (isHiddenToVisible) {
          const inCooldown = lastAt > 0 && nowMs - lastAt < minIntervalMs;
          if (inCooldown) {
            assert.equal(triggered, false, `step ${step}: rapid hidden->visible inside cooldown must be throttled`);
            visibleReturnInsideCooldownSuppressed += 1;
          } else {
            visibleReturnOutsideCooldownEligible += 1;
            assert.equal(triggered, true, `step ${step}: hidden->visible outside cooldown must trigger`);
            if (triggered) {
              visibleReturnOutsideCooldownTriggered += 1;
              const list = visibilityOnlyRpcTimesByAgent.get(nextAgent.key) ?? [];
              list.push(nowMs);
              visibilityOnlyRpcTimesByAgent.set(nextAgent.key, list);
            }
          }
        } else {
          assert.equal(triggered, false, `step ${step}: steady visible chat must not trigger`);
        }
      } else {
        assert.equal(triggered, false, `step ${step}: non-chat or hidden target must never trigger`);
      }

      if (triggered) {
        totalTriggered += 1;
        lastCatchupByAgent.set(nextAgent.key, nowMs);
      }

      // Advance simulated panel state (mirrors useLayoutEffect un-hibernating on visible=true)
      curAgent = nextAgent;
      prevMode = nextMode;
      prevVisible = nextVisible;
      if (nextVisible) {
        prevHibernated = false;
        hiddenSinceMs = null;
      } else if (hiddenSinceMs === null || agentChanged) {
        hiddenSinceMs = nowMs;
        prevHibernated = false;
      }
    }

    // Sanity check that our 250-step fuzz actually exercised every branch substantially
    assert.ok(termToChatEligible >= 15, `expected >=15 term->chat transitions, got ${termToChatEligible}`);
    assert.equal(termToChatTriggered, termToChatEligible, "100% of eligible term->chat transitions must trigger");
    assert.ok(
      visibleReturnOutsideCooldownEligible >= 10,
      `expected >=10 eligible hidden->visible transitions, got ${visibleReturnOutsideCooldownEligible}`,
    );
    assert.equal(
      visibleReturnOutsideCooldownTriggered,
      visibleReturnOutsideCooldownEligible,
      "100% of eligible hidden->visible transitions outside cooldown must trigger",
    );
    assert.ok(visibleReturnInsideCooldownSuppressed >= 1, "expected rapid tab flaps inside cooldown to be throttled");
    assert.ok(hibernatedSkipped >= 1, "expected hibernated un-pause dedup to be exercised");
    assert.ok(shellSkipped >= 1, "expected shell guard to be exercised");
    assert.ok(totalTriggered > 0);

    // Every consecutive pair of pure hidden->visible catch-ups for the same agent must be >= minIntervalMs apart
    for (const [agentKey, times] of visibilityOnlyRpcTimesByAgent.entries()) {
      for (let i = 1; i < times.length; i += 1) {
        assert.ok(
          times[i]! - times[i - 1]! >= minIntervalMs,
          `${agentKey}: pure visibility catch-ups ${times[i - 1]} and ${times[i]} violated cooldown ${minIntervalMs}ms`,
        );
      }
    }
  });

  test("adversarial 200-flap storm (100ms tab-switching spam for 20s) strictly bounds RPC rate", () => {
    const minIntervalMs = CHAT_RETURN_CATCHUP_MIN_INTERVAL_MS;
    const totalDurationMs = 20_000;
    const stepMs = 100;
    let nowMs = 50_000;
    let lastCatchupAt = 0;
    let rpcs = 0;

    for (let i = 0; i < totalDurationMs / stepMs; i += 1) {
      // Flap hidden -> visible every 100ms while staying in chat
      const hideTriggered = shouldTriggerChatReturnCatchup({
        prevMode: "chat",
        nextMode: "chat",
        prevVisible: true,
        nextVisible: false,
        streamHibernated: false,
        isShell: false,
        lastCatchupAt,
        nowMs,
        minIntervalMs,
      });
      assert.equal(hideTriggered, false);

      nowMs += stepMs;
      const showTriggered = shouldTriggerChatReturnCatchup({
        prevMode: "chat",
        nextMode: "chat",
        prevVisible: false,
        nextVisible: true,
        streamHibernated: false,
        isShell: false,
        lastCatchupAt,
        nowMs,
        minIntervalMs,
      });
      if (showTriggered) {
        if (lastCatchupAt > 0) {
          assert.ok(nowMs - lastCatchupAt >= minIntervalMs, "storm RPC fired before cooldown elapsed");
        }
        lastCatchupAt = nowMs;
        rpcs += 1;
      }
    }

    const maxAllowed = Math.floor(totalDurationMs / minIntervalMs) + 1;
    assert.ok(rpcs >= 1 && rpcs <= maxAllowed, `expected 1..${maxAllowed} RPCs during 20s 200-flap storm, got ${rpcs}`);
  });
});
