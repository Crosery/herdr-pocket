import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import {
  chatQueueStore,
  clearAgentChatQueueState,
  enqueuePrompt,
  injectTerminalQueuedNow,
  pruneOutgoingSends,
  reconcileOutgoingGated,
  resetChatQueueForTest,
  schedulePendingModelSwitch,
  sendPromptNow,
  type OutgoingSend,
} from "../src/lib/chatQueue.ts";
import {
  foldConvEvents,
  reconcileSessionEventsBatch,
  resolveSessionTrackTransition,
  type SessionOwner,
} from "../src/lib/chatFold.ts";
import type { StagedAttachment } from "../src/lib/dropPreview.ts";
import { DEMO_URL, mockApi } from "../src/lib/mock.ts";
import { settingsStore } from "../src/lib/store.ts";
import { resetWorkspacePersistForTest } from "../src/lib/workspacePersist.ts";

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const AGENTS_VIEW_PATH = resolve(DESKTOP_ROOT, "src/views/AgentsView.tsx");
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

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

function makeAttachment(id: string, previewUrl: string): StagedAttachment {
  return {
    id,
    sig: `sig-${id}`,
    name: `${id}.png`,
    mime: "image/png",
    size: 68,
    kind: "image",
    put: { name: `${id}.png`, mime: "image/png", data: TINY_PNG_B64 },
    previewUrl,
  };
}

function makeOutgoing(
  agentKey: string,
  overrides: Partial<OutgoingSend> & { id: string; text: string },
): OutgoingSend {
  return {
    deviceId: "host1",
    agentKey,
    attachments: [],
    attachedCount: 0,
    attachedNames: [],
    ts: 100_000,
    state: "sent",
    ...overrides,
  };
}

function deferred<T>() {
  let resolveFn!: (v: T) => void;
  let rejectFn!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

/** Extracts a balanced `{ ... }` or `( ... )` slice starting at `openIdx`. */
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

/** Finds every `resetSessionViewState(...)` invocation (excluding its declaration) and returns its argument source. */
function findResetSessionViewStateCalls(src: string): Array<{ index: number; line: number; argText: string; contextBefore: string }> {
  const results: Array<{ index: number; line: number; argText: string; contextBefore: string }> = [];
  const token = "resetSessionViewState(";
  let pos = 0;
  while (true) {
    const idx = src.indexOf(token, pos);
    if (idx < 0) break;
    pos = idx + token.length;
    const parenIdx = idx + "resetSessionViewState".length;
    const argText = extractBalanced(src, parenIdx, "(", ")");
    const line = src.slice(0, idx).split("\n").length;
    const contextBefore = src.slice(Math.max(0, idx - 1400), idx);
    results.push({ index: idx, line, argText, contextBefore });
  }
  return results;
}

beforeEach(() => {
  storage.clear();
  resetChatQueueForTest();
  resetWorkspacePersistForTest();
});

afterEach(() => {
  resetChatQueueForTest();
  resetWorkspacePersistForTest();
  storage.clear();
});

describe("Issue #20 Bug 2: preserve optimistic user bubbles across session bind/rotate", () => {
  test("clearAgentChatQueueState({ preserveOutgoing: true }) preserves outgoing + blob URLs while clearing queued/captured/switch/injected and isolating other agents", () => {
    const agentA = "host1/hc:issue20-a";
    const agentB = "host1/hc:issue20-b";

    const origRevoke = URL.revokeObjectURL;
    const revokedUrls: string[] = [];
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url);
    };

    try {
      const outAttA1 = makeAttachment("out-a1", "blob:out-a1");
      const outAttA2 = makeAttachment("out-a2", "blob:out-a2");
      const queuedAttA = makeAttachment("q-a1", "blob:q-a1");
      const outAttB = makeAttachment("out-b1", "blob:out-b1");
      const queuedAttB = makeAttachment("q-b1", "blob:q-b1");

      enqueuePrompt({ key: agentA, deviceId: "host1" }, "排队中的旧消息", [queuedAttA]);
      enqueuePrompt({ key: agentB, deviceId: "host1" }, "另一个Agent排队", [queuedAttB]);
      schedulePendingModelSwitch(
        { key: agentA, deviceId: "host1", harness: "claude" },
        { modelId: "claude-sonnet-4-6", thinkingLevel: "high" },
      );
      schedulePendingModelSwitch(
        { key: agentB, deviceId: "host1", harness: "claude" },
        { modelId: "claude-opus-4-6" },
      );

      chatQueueStore.set((prev) => ({
        ...prev,
        outgoingByAgent: {
          [agentA]: [
            makeOutgoing(agentA, {
              id: "out-a-sending",
              text: "正在发送的消息",
              state: "sending",
              attachments: [outAttA1],
              attachedCount: 1,
              attachedNames: ["out-a1.png"],
              ts: 100_000,
            }),
            makeOutgoing(agentA, {
              id: "out-a-sent",
              text: "刚刚发出的消息",
              state: "sent",
              attachments: [outAttA2],
              attachedCount: 1,
              attachedNames: ["out-a2.png"],
              ts: 100_500,
            }),
            makeOutgoing(agentA, {
              id: "out-a-failed",
              text: "之前失败待重发的消息",
              state: "failed",
              error: "超时",
              ts: 101_000,
            }),
          ],
          [agentB]: [
            makeOutgoing(agentB, {
              id: "out-b-sent",
              text: "Agent B 的消息",
              state: "sent",
              attachments: [outAttB],
              attachedCount: 1,
              attachedNames: ["out-b1.png"],
              ts: 100_200,
            }),
          ],
        },
        capturedByAgent: {
          [agentA]: [
            {
              id: "cap-a1",
              agentKey: agentA,
              command: "/cost",
              output: "$0.02",
              isError: false,
              panelState: "none",
              ts: 99_000,
            },
          ],
          [agentB]: [
            {
              id: "cap-b1",
              agentKey: agentB,
              command: "/status",
              output: "ok",
              isError: false,
              panelState: "none",
              ts: 99_000,
            },
          ],
        },
        injectedTerminalByAgent: {
          [agentA]: [{ text: "旧注入文本", at: Date.now() }],
          [agentB]: [{ text: "B注入文本", at: Date.now() }],
        },
      }));

      // 1. Implicit bind/rotate: preserveOutgoing: true
      clearAgentChatQueueState(agentA, { preserveOutgoing: true });

      const afterPreserve = chatQueueStore.get();
      // Outgoing for agentA MUST survive completely intact
      const preservedOutA = afterPreserve.outgoingByAgent[agentA] ?? [];
      assert.equal(preservedOutA.length, 3, "preserveOutgoing: true must keep all outgoing entries");
      assert.deepEqual(
        preservedOutA.map((x) => [x.id, x.state, x.text]),
        [
          ["out-a-sending", "sending", "正在发送的消息"],
          ["out-a-sent", "sent", "刚刚发出的消息"],
          ["out-a-failed", "failed", "之前失败待重发的消息"],
        ],
      );
      // Outgoing blob URLs must NOT be revoked, while queued blob URL MUST be revoked
      assert.deepEqual(
        revokedUrls,
        ["blob:q-a1"],
        "preserveOutgoing: true must revoke queued attachments only, never outgoing attachments",
      );
      // All other transient state for agentA must be cleared
      assert.equal(afterPreserve.queuedByAgent[agentA], undefined);
      assert.equal(afterPreserve.capturedByAgent[agentA], undefined);
      assert.equal(afterPreserve.pendingSwitchByAgent[agentA], undefined);
      assert.equal(afterPreserve.injectedTerminalByAgent[agentA], undefined);

      // Sibling agentB must be 100% untouched
      assert.equal(afterPreserve.outgoingByAgent[agentB]?.length, 1);
      assert.equal(afterPreserve.queuedByAgent[agentB]?.length, 1);
      assert.equal(afterPreserve.capturedByAgent[agentB]?.length, 1);
      assert.ok(afterPreserve.pendingSwitchByAgent[agentB]);
      assert.equal(afterPreserve.injectedTerminalByAgent[agentB]?.length, 1);

      // 2. Explicit { preserveOutgoing: false } and default omitted opts MUST wipe outgoing & revoke its blobs
      clearAgentChatQueueState(agentA, { preserveOutgoing: false });
      const afterClearA = chatQueueStore.get();
      assert.equal(afterClearA.outgoingByAgent[agentA], undefined, "preserveOutgoing: false must wipe outgoing");
      assert.deepEqual(
        revokedUrls,
        ["blob:q-a1", "blob:out-a1", "blob:out-a2"],
        "clearing outgoing must revoke outgoing attachment blob URLs",
      );

      // Default (no opts) on agentB wipes everything including outgoing + queued blobs
      clearAgentChatQueueState(agentB);
      const afterClearB = chatQueueStore.get();
      assert.equal(afterClearB.outgoingByAgent[agentB], undefined);
      assert.equal(afterClearB.queuedByAgent[agentB], undefined);
      assert.equal(afterClearB.capturedByAgent[agentB], undefined);
      assert.equal(afterClearB.pendingSwitchByAgent[agentB], undefined);
      assert.equal(afterClearB.injectedTerminalByAgent[agentB], undefined);
      assert.deepEqual(revokedUrls, ["blob:q-a1", "blob:out-a1", "blob:out-a2", "blob:out-b1", "blob:q-b1"]);
    } finally {
      URL.revokeObjectURL = origRevoke;
    }
  });

  test("clearAgentChatQueueState({ preserveOutgoing: true }) is a silent no-op when only outgoing exists (zero spurious notifications)", () => {
    const agentKey = "host1/hc:noop-preserve";
    chatQueueStore.set((prev) => ({
      ...prev,
      outgoingByAgent: {
        [agentKey]: [makeOutgoing(agentKey, { id: "out-only-1", text: "唯一消息", state: "sent" })],
      },
    }));
    const refBefore = chatQueueStore.get().outgoingByAgent[agentKey];
    let notifications = 0;
    const unsub = chatQueueStore.subscribe(() => {
      notifications += 1;
    });
    try {
      clearAgentChatQueueState(agentKey, { preserveOutgoing: true });
      assert.equal(notifications, 0, "must not fire store listeners when nothing needed clearing");
      assert.equal(chatQueueStore.get().outgoingByAgent[agentKey], refBefore);
    } finally {
      unsub();
    }
  });

  test("in-flight sendPromptNow (upload + terminal.send) completes cleanly across clearAgentChatQueueState({ preserveOutgoing: true }), but aborts on default clear", async () => {
    const prevServer = settingsStore.get().server;
    const origCall = mockApi.call;
    const origRevoke = URL.revokeObjectURL;
    const revoked: string[] = [];
    URL.revokeObjectURL = (u: string) => revoked.push(u);
    settingsStore.set({ ...settingsStore.get(), server: DEMO_URL });

    try {
      // --- Part A: preserveOutgoing: true during in-flight terminal.put AND terminal.send ---
      const putGate = deferred<{ paths: string[] }>();
      const sendGate = deferred<{ ok: boolean }>();
      const callsA: string[] = [];
      mockApi.call = (async (_to: string, method: string) => {
        callsA.push(method);
        if (method === "terminal.put") return putGate.promise;
        if (method === "terminal.send") return sendGate.promise;
        return { ok: true };
      }) as typeof mockApi.call;

      const agentA = { key: "host1/hc:inflight-preserve", deviceId: "host1", harness: "claude" };
      const attA = makeAttachment("pic-preserve", "blob:pic-preserve");
      // Also stage a queued item so clearAgentChatQueueState actually executes its full store mutation path
      enqueuePrompt(agentA, "old-queued", []);

      const sendPromiseA = sendPromptNow(agentA, "看看这张图", [attA]);
      // Wait one microtask so terminal.put is in-flight
      await Promise.resolve();
      assert.deepEqual(callsA, ["terminal.put"]);
      assert.equal(chatQueueStore.get().outgoingByAgent[agentA.key]?.length, 1);
      assert.equal(chatQueueStore.get().outgoingByAgent[agentA.key]?.[0]?.state, "sending");

      // Simulate session bind/rotate mid-upload!
      clearAgentChatQueueState(agentA.key, { preserveOutgoing: true });
      assert.equal(chatQueueStore.get().queuedByAgent[agentA.key], undefined);
      assert.equal(chatQueueStore.get().outgoingByAgent[agentA.key]?.length, 1, "in-flight bubble must survive bind/rotate");
      assert.deepEqual(revoked, [], "in-flight attachment previewUrl must NOT be revoked");

      // Resolve upload -> terminal.send MUST still fire (not cancelled!)
      putGate.resolve({ paths: ["/tmp/pic-preserve.png"] });
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(callsA, ["terminal.put", "terminal.send"]);

      // Simulate a second rotate mid-terminal.send!
      clearAgentChatQueueState(agentA.key, { preserveOutgoing: true });
      sendGate.resolve({ ok: true });
      const okA = await sendPromiseA;
      assert.equal(okA, true, "sendPromptNow must succeed when preserved across session bind/rotate");

      const finalOutA = chatQueueStore.get().outgoingByAgent[agentA.key] ?? [];
      assert.equal(finalOutA.length, 1);
      assert.equal(finalOutA[0]!.state, "sent");
      assert.deepEqual(finalOutA[0]!.uploadedPaths, ["/tmp/pic-preserve.png"]);
      assert.deepEqual(revoked, []);

      // --- Part B: default clearAgentChatQueueState (explicit /clear) mid-upload MUST cancel and abort terminal.send ---
      const putGateB = deferred<{ paths: string[] }>();
      const callsB: string[] = [];
      mockApi.call = (async (_to: string, method: string) => {
        callsB.push(method);
        if (method === "terminal.put") return putGateB.promise;
        return { ok: true };
      }) as typeof mockApi.call;

      const agentB = { key: "host1/hc:inflight-clear", deviceId: "host1", harness: "claude" };
      const attB = makeAttachment("pic-clear", "blob:pic-clear");
      const sendPromiseB = sendPromptNow(agentB, "将被 /clear 取消的消息", [attB]);
      await Promise.resolve();
      assert.deepEqual(callsB, ["terminal.put"]);

      clearAgentChatQueueState(agentB.key); // explicit /clear: no preserveOutgoing
      assert.equal(chatQueueStore.get().outgoingByAgent[agentB.key], undefined);
      assert.deepEqual(revoked, ["blob:pic-clear"]);

      putGateB.resolve({ paths: ["/tmp/pic-clear.png"] });
      const okB = await sendPromiseB;
      assert.equal(okB, false, "default clear must cancel in-flight send");
      assert.deepEqual(callsB, ["terminal.put"], "cancelled send must NOT invoke terminal.send");
      assert.equal(chatQueueStore.get().outgoingByAgent[agentB.key], undefined, "cancelled send must not resurrect bubble");
    } finally {
      URL.revokeObjectURL = origRevoke;
      mockApi.call = origCall;
      settingsStore.set({ ...settingsStore.get(), server: prevServer });
    }
  });

  test("end-to-end Issue #20 repro: optimistic bubble survives null->sessionKey bind & s1->s2 rotation until Uniflo echoes user_message, then reconciles with zero duplicates", async () => {
    const prevServer = settingsStore.get().server;
    const origCall = mockApi.call;
    settingsStore.set({ ...settingsStore.get(), server: DEMO_URL });
    mockApi.call = (async () => ({ ok: true })) as typeof mockApi.call;

    try {
      const agent = { key: "host1/hc:e2e-bind", deviceId: "host1", harness: "claude" };

      // Step 1: Fresh pane starts in shell/unbound state (`sessionKey: null`)
      let track: SessionOwner = { agentKey: agent.key, sessionKey: null, program: "shell" };
      let owner: SessionOwner = { agentKey: agent.key, sessionKey: null, program: "shell" };

      // User sends first prompt from ChatUI
      const ok1 = await sendPromptNow(agent, "帮我修复 Issue #20 气泡消失", []);
      assert.equal(ok1, true);
      const sent1 = chatQueueStore.get().outgoingByAgent[agent.key] ?? [];
      assert.equal(sent1.length, 1);
      assert.equal(sent1[0]!.state, "sent");

      // Step 2: Program starts (`pid:4242`) & sessionKey binds `null -> claude:s1` (`switched: true`)
      const bindTransition = resolveSessionTrackTransition(track, owner, agent.key, "claude:s1", "pid:4242");
      assert.equal(bindTransition.switched, true);
      assert.equal(bindTransition.nextOwner.sessionKey, "claude:s1");
      track = bindTransition.nextTrack;
      owner = bindTransition.nextOwner;

      // AgentsView runs resetSessionViewState({ clearAgentTransientState: true, preserveOutgoing: true })
      const preserveOnBind = Boolean(bindTransition.nextOwner.sessionKey);
      clearAgentChatQueueState(agent.key, { preserveOutgoing: preserveOnBind });

      // Step 3: Initial session.events returns empty (Uniflo has not indexed the user_message yet)
      const emptyRows = foldConvEvents([]);
      const recBeforeEcho = reconcileOutgoingGated(
        chatQueueStore.get().outgoingByAgent[agent.key] ?? [],
        emptyRows,
        "working",
        sent1[0]!.ts + 500,
        true,
      );
      assert.equal(recBeforeEcho.unmatched.length, 1, "optimistic user bubble must remain visible before Uniflo echoes");
      assert.equal(recBeforeEcho.unmatched[0]!.text, "帮我修复 Issue #20 气泡消失");

      // Step 4: Uniflo indexes and pushes `user_message`
      const s1Events: ConvEvent[] = [
        {
          id: "ev-u1",
          session: "claude:s1",
          ts: sent1[0]!.ts + 600,
          pos: "100",
          kind: "user_message",
          text: "帮我修复 Issue #20 气泡消失",
        },
      ];
      const s1Rows = foldConvEvents(s1Events);
      const recAfterEcho = reconcileOutgoingGated(
        chatQueueStore.get().outgoingByAgent[agent.key] ?? [],
        s1Rows,
        "working",
        sent1[0]!.ts + 700,
        true,
      );
      assert.equal(recAfterEcho.matchedIds.length, 1);
      assert.equal(recAfterEcho.unmatched.length, 0, "no duplicate bubble once Uniflo echoes user_message");
      pruneOutgoingSends(agent.key, recAfterEcho.matchedIds);
      assert.equal(chatQueueStore.get().outgoingByAgent[agent.key], undefined);

      // Step 5: User sends follow-up that triggers implicit session rotation (`claude:s1 -> claude:s2`)
      const ok2 = await sendPromptNow(agent, "旋转到新会话后继续执行", [], "auto", {
        harness: "claude",
        seenUserRowIds: ["ev-u1"],
      });
      assert.equal(ok2, true);
      const sent2 = chatQueueStore.get().outgoingByAgent[agent.key] ?? [];
      assert.equal(sent2.length, 1);

      // Discovered via reconcileSessionEventsBatch (`verdict.sessionChanged === true`, empty events initially)
      const batchVerdict = reconcileSessionEventsBatch({
        kind: "poll",
        prevEvents: s1Events,
        owner,
        track,
        requestAgentKey: agent.key,
        requestSessionKey: "claude:s1",
        responseSessionKey: "claude:s2",
        responseEvents: [],
      });
      assert.equal(batchVerdict.sessionChanged, true);
      clearAgentChatQueueState(agent.key, { preserveOutgoing: true });

      // Optimistic bubble MUST survive rotation!
      const recDuringRotate = reconcileOutgoingGated(
        chatQueueStore.get().outgoingByAgent[agent.key] ?? [],
        foldConvEvents([]),
        "working",
        sent2[0]!.ts + 400,
        true,
      );
      assert.equal(recDuringRotate.unmatched.length, 1, "optimistic bubble must survive session rotation");
      assert.equal(recDuringRotate.unmatched[0]!.text, "旋转到新会话后继续执行");

      // Uniflo echoes `user_message` on `claude:s2`
      const s2Rows = foldConvEvents([
        {
          id: "ev-u2",
          session: "claude:s2",
          ts: sent2[0]!.ts + 500,
          pos: "100",
          kind: "user_message",
          text: "旋转到新会话后继续执行",
        },
      ]);
      const recS2 = reconcileOutgoingGated(
        chatQueueStore.get().outgoingByAgent[agent.key] ?? [],
        s2Rows,
        "working",
        sent2[0]!.ts + 600,
        true,
      );
      assert.deepEqual(recS2.matchedIds, [sent2[0]!.id]);
      assert.equal(recS2.unmatched.length, 0);
      pruneOutgoingSends(agent.key, recS2.matchedIds);
      assert.equal(chatQueueStore.get().outgoingByAgent[agent.key], undefined);

      // Step 6: Session crash / exit-to-shell / explicit sessionKey:null MUST NOT preserve outgoing
      const ok3 = await sendPromptNow(agent, "会话退出前发送的消息", []);
      assert.equal(ok3, true);
      assert.equal(chatQueueStore.get().outgoingByAgent[agent.key]?.length, 1);

      const exitTransitions = [
        // Explicit null sessionKey
        resolveSessionTrackTransition(
          { agentKey: agent.key, sessionKey: "claude:s2", program: "pid:4242" },
          { agentKey: agent.key, sessionKey: "claude:s2", program: "pid:4242" },
          agent.key,
          null,
          "pid:4242",
        ),
        // Exited to shell
        resolveSessionTrackTransition(
          { agentKey: agent.key, sessionKey: "claude:s2", program: "pid:4242" },
          { agentKey: agent.key, sessionKey: "claude:s2", program: "pid:4242" },
          agent.key,
          undefined,
          "shell",
        ),
        // Crashed PID -> program null
        resolveSessionTrackTransition(
          { agentKey: agent.key, sessionKey: "claude:s2", program: "pid:4242" },
          { agentKey: agent.key, sessionKey: "claude:s2", program: "pid:4242" },
          agent.key,
          undefined,
          null,
        ),
      ];
      for (const tr of exitTransitions) {
        assert.equal(tr.switched, true);
        assert.equal(tr.nextOwner.sessionKey, null, "exit/crash/null transition must produce null nextOwner.sessionKey");
      }
      // Mirroring AgentsView formula: sameAgent && !exitedToShell && program !== "shell" && Boolean(transition.nextOwner.sessionKey) === false
      clearAgentChatQueueState(agent.key, { preserveOutgoing: false });
      assert.equal(chatQueueStore.get().outgoingByAgent[agent.key], undefined, "exit/crash must wipe outgoing");
    } finally {
      mockApi.call = origCall;
      settingsStore.set({ ...settingsStore.get(), server: prevServer });
    }
  });

  test("injectTerminalQueuedNow promoted bubble survives preserveOutgoing while injectedTerminalByAgent and its prune timer are cleared", async () => {
    const prevServer = settingsStore.get().server;
    const origCall = mockApi.call;
    settingsStore.set({ ...settingsStore.get(), server: DEMO_URL });
    mockApi.call = (async () => ({ ok: true })) as typeof mockApi.call;
    try {
      const agent = { key: "host1/hc:inj-preserve", deviceId: "host1" };
      await injectTerminalQueuedNow(agent, "插队后触发会话轮转");
      assert.equal(chatQueueStore.get().injectedTerminalByAgent[agent.key]?.length, 1);
      assert.equal(chatQueueStore.get().outgoingByAgent[agent.key]?.length, 1);
      assert.equal(chatQueueStore.get().outgoingByAgent[agent.key]?.[0]?.state, "sent");

      clearAgentChatQueueState(agent.key, { preserveOutgoing: true });
      assert.equal(chatQueueStore.get().injectedTerminalByAgent[agent.key], undefined, "injected records must be cleared");
      assert.equal(chatQueueStore.get().outgoingByAgent[agent.key]?.length, 1, "promoted sent bubble must survive rotation");
      assert.equal(chatQueueStore.get().outgoingByAgent[agent.key]?.[0]?.text, "插队后触发会话轮转");
    } finally {
      mockApi.call = origCall;
      settingsStore.set({ ...settingsStore.get(), server: prevServer });
    }
  });

  test("chaos rotation & explicit clear fuzz: preserves outgoing on every implicit bind/rotate and wipes on every clear/reset/exit", () => {
    const agents = ["host1/hc:fuzz-0", "host1/hc:fuzz-1", "host1/hc:fuzz-2"];
    const expectedOutgoingIds = new Map<string, string[]>(agents.map((k) => [k, []]));
    let seed = 0x5f3759df;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };

    for (let step = 0; step < 180; step += 1) {
      const key = agents[nextRand() % agents.length]!;
      const action = nextRand() % 6;
      if (action === 0 || action === 1) {
        // Add an optimistic outgoing bubble
        const id = `out-fuzz-${step}`;
        chatQueueStore.set((state) => ({
          ...state,
          outgoingByAgent: {
            ...state.outgoingByAgent,
            [key]: [...(state.outgoingByAgent[key] ?? []), makeOutgoing(key, { id, text: `msg-${step}`, ts: 10_000 + step })],
          },
        }));
        expectedOutgoingIds.get(key)!.push(id);
      } else if (action === 2) {
        // Add transient queued/captured/switch noise
        enqueuePrompt({ key, deviceId: "host1" }, `queued-${step}`, []);
        schedulePendingModelSwitch({ key, deviceId: "host1", harness: "claude" }, { modelId: `m-${step}` });
      } else if (action === 3 || action === 4) {
        // Implicit bind/rotate: MUST preserve outgoing, MUST clear queued/switch
        clearAgentChatQueueState(key, { preserveOutgoing: true });
        assert.equal(chatQueueStore.get().queuedByAgent[key], undefined);
        assert.equal(chatQueueStore.get().pendingSwitchByAgent[key], undefined);
      } else {
        // Explicit /clear /reset /session_ended: MUST wipe outgoing and all transient state
        clearAgentChatQueueState(key);
        expectedOutgoingIds.set(key, []);
      }

      // Verify exact invariant for ALL agents at every step
      const snap = chatQueueStore.get();
      for (const a of agents) {
        const actualIds = (snap.outgoingByAgent[a] ?? []).map((x) => x.id);
        assert.deepEqual(actualIds, expectedOutgoingIds.get(a), `step=${step} agent=${a} outgoing mismatch`);
      }
    }
  });

  test("AgentsView.tsx audits every resetSessionViewState call site: preserves outgoing on bind/rotate, clears on /clear|/reset|exit|not_found", () => {
    const src = readFileSync(AGENTS_VIEW_PATH, "utf8");

    // 1. resetSessionViewState definition accepts preserveOutgoing and forwards it to clearAgentChatQueueState
    const resetDeclIdx = src.indexOf("const resetSessionViewState = useCallback(");
    assert.ok(resetDeclIdx >= 0, "expected resetSessionViewState declaration in AgentsView.tsx");
    const resetOpenBrace = src.indexOf("{", src.indexOf("=>", resetDeclIdx));
    const resetBody = extractBalanced(src, resetOpenBrace, "{", "}");
    const resetSig = src.slice(resetDeclIdx, resetOpenBrace);
    assert.match(resetSig, /preserveOutgoing\?\s*:\s*boolean/, "resetSessionViewState must accept preserveOutgoing?: boolean");
    assert.match(
      resetBody,
      /clearAgentChatQueueState\(\s*activeAgentKeyRef\.current\s*,\s*\{\s*preserveOutgoing\s*:\s*opts\.preserveOutgoing\s*\}\s*\)/,
      "resetSessionViewState must forward { preserveOutgoing: opts.preserveOutgoing } to clearAgentChatQueueState",
    );

    // 2. Enumerate EVERY call site of resetSessionViewState(...) in AgentsView.tsx
    const calls = findResetSessionViewStateCalls(src);
    assert.equal(
      calls.length,
      5,
      `Expected exactly 5 resetSessionViewState() call sites in AgentsView.tsx (found ${calls.length} at lines ${calls.map((c) => c.line).join(", ")}). Audit any new call site explicitly!`,
    );

    const [cleanResetCall, replaceCall, eventsRespCall, trackSwitchCall, notFoundCall] = calls as [
      (typeof calls)[0],
      (typeof calls)[0],
      (typeof calls)[0],
      (typeof calls)[0],
      (typeof calls)[0],
    ];

    // Site 1: performCleanSessionReset (explicit /clear /new /reset / rewind) -> MUST NOT preserve outgoing
    assert.match(cleanResetCall.contextBefore, /performCleanSessionReset/, "site 1 should be inside performCleanSessionReset");
    assert.match(cleanResetCall.argText, /clearAgentTransientState\s*:\s*true/);
    assert.equal(
      /preserveOutgoing\s*:\s*true/.test(cleanResetCall.argText),
      false,
      "performCleanSessionReset must NOT preserve outgoing (explicit /clear must wipe old bubbles)",
    );

    // Site 2: handleSessionReplace -> MUST preserve outgoing ONLY on reason === "rotate", NOT on "clear"/"reset"
    assert.match(replaceCall.contextBefore, /handleSessionReplace|computeSessionReplacePagination/, "site 2 should be inside handleSessionReplace");
    assert.match(replaceCall.argText, /clearAgentTransientState\s*:\s*reason\s*===\s*"clear"\s*\|\|\s*reason\s*===\s*"reset"\s*\|\|\s*reason\s*===\s*"rotate"/);
    assert.match(
      replaceCall.argText,
      /preserveOutgoing\s*:\s*reason\s*===\s*"rotate"/,
      'handleSessionReplace must pass preserveOutgoing: reason === "rotate" so rotate preserves bubbles while clear/reset wipes them',
    );

    // Site 3: applySessionEventsResponse when verdict.sessionChanged -> MUST preserve outgoing
    assert.match(eventsRespCall.contextBefore, /if\s*\(\s*verdict\.sessionChanged\s*\)/, "site 3 should be inside verdict.sessionChanged branch");
    assert.match(eventsRespCall.argText, /clearAgentTransientState\s*:\s*true/);
    assert.match(
      eventsRespCall.argText,
      /preserveOutgoing\s*:\s*true/,
      "applySessionEventsResponse(verdict.sessionChanged) must preserve outgoing on implicit session rotation",
    );

    // Site 4: session-track useEffect when sessionSwitched -> MUST preserve outgoing on same-agent non-shell real session bind/rotate, and clear on exit/shell/null
    assert.match(trackSwitchCall.contextBefore, /if\s*\(\s*sessionSwitched\s*\)/, "site 4 should be inside sessionSwitched branch");
    assert.match(trackSwitchCall.argText, /clearAgentTransientState\s*:\s*sameAgent/);
    const site4Window = `${trackSwitchCall.contextBefore.slice(-300)}${trackSwitchCall.argText}`;
    assert.match(site4Window, /preserveOutgoing/, "sessionSwitched reset must pass preserveOutgoing");
    assert.match(site4Window, /!exitedToShell/, "sessionSwitched preserveOutgoing must be false when exitedToShell");
    assert.match(site4Window, /transition\.nextOwner\.sessionKey/, "sessionSwitched preserveOutgoing must require a bound nextOwner.sessionKey");
    assert.match(site4Window, /program\s*!==\s*"shell"/, "sessionSwitched preserveOutgoing must be false when program is shell");

    // Site 5: subscribeStream not_found (session ended/crashed) -> MUST NOT preserve outgoing
    assert.match(notFoundCall.contextBefore, /st\?\.code\s*===\s*"not_found"/, "site 5 should be inside not_found handler");
    assert.match(notFoundCall.argText, /clearAgentTransientState\s*:\s*true/);
    assert.equal(
      /preserveOutgoing\s*:\s*true/.test(notFoundCall.argText),
      false,
      "not_found (session ended/crashed) must NOT preserve outgoing",
    );
  });

  test("AgentsView.tsx submitComposer schedules requestAnimationFrame scrollToBottom(false) and scrollToBottom uses live hasAnyRenderedRowsRef", () => {
    const src = readFileSync(AGENTS_VIEW_PATH, "utf8");

    // 1. scrollToBottom must read hasAnyRenderedRowsRef.current (not stale closure hasAnyRenderedRows)
    const scrollIdx = src.indexOf("const scrollToBottom = useCallback(");
    assert.ok(scrollIdx >= 0, "expected scrollToBottom in AgentsView.tsx");
    const scrollOpenBrace = src.indexOf("{", src.indexOf("=>", scrollIdx));
    const scrollBody = extractBalanced(src, scrollOpenBrace, "{", "}");
    assert.match(
      scrollBody,
      /hasAnyRenderedRowsRef\.current/,
      "scrollToBottom must read hasAnyRenderedRowsRef.current so rAF scroll works on the first message in an empty chat",
    );

    // 2. submitComposer must call requestAnimationFrame(() => scrollToBottom(false)) on BOTH enqueue and send paths
    const submitIdx = src.indexOf("const submitComposer = ");
    assert.ok(submitIdx >= 0, "expected submitComposer in AgentsView.tsx");
    const submitOpenBrace = src.indexOf("{", src.indexOf("=>", submitIdx));
    const submitBody = extractBalanced(src, submitOpenBrace, "{", "}");

    const busyIdx = submitBody.indexOf("if (isTurnBusy)");
    assert.ok(busyIdx >= 0, "expected isTurnBusy branch in submitComposer");
    const busyOpenBrace = submitBody.indexOf("{", busyIdx);
    const busyBlock = extractBalanced(submitBody, busyOpenBrace, "{", "}");
    const sendSection = submitBody.slice(busyOpenBrace + busyBlock.length);

    assert.match(
      busyBlock,
      /enqueuePrompt\([\s\S]*requestAnimationFrame\([\s\S]*scrollToBottom\(\s*false\s*\)/,
      "submitComposer enqueuePrompt branch must schedule requestAnimationFrame scrollToBottom(false)",
    );
    assert.match(
      sendSection,
      /sendPromptNow\([\s\S]*requestAnimationFrame\(\s*\(\)\s*=>\s*scrollToBottom\(\s*false\s*\)\s*\)/,
      "submitComposer sendPromptNow path must schedule requestAnimationFrame(() => scrollToBottom(false))",
    );

    // 3. Sibling steerComposer and interruptComposer should also scroll to bottom on rAF
    for (const fnName of ["steerComposer", "interruptComposer"]) {
      const fnIdx = src.indexOf(`const ${fnName} = `);
      assert.ok(fnIdx >= 0, `expected ${fnName} in AgentsView.tsx`);
      const fnBrace = src.indexOf("{", src.indexOf("=>", fnIdx));
      const fnBody = extractBalanced(src, fnBrace, "{", "}");
      assert.match(
        fnBody,
        /requestAnimationFrame\([\s\S]*scrollToBottom\(\s*false\s*\)/,
        `${fnName} must also schedule scrollToBottom(false) inside requestAnimationFrame`,
      );
    }
  });
});
