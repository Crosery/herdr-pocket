import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as drain } from "node:timers/promises";
import { ASSISTANT_QUEUE_LIMITS, type AssistantItem } from "@herdr-pocket/protocol";
import { Store } from "../src/store.ts";
import { Assistant } from "../src/assistant/assistant.ts";
import { AssistantAttachmentStore } from "../src/assistant/attachments.ts";
import { handleAssistantMessagesHttp, handleAssistantQueueHttp, handleAssistantStopHttp } from "../src/assistant/queueHttp.ts";
import type { Llm } from "../src/assistant/llm.ts";
type LlmReq = Parameters<Llm>[0];

const RED_PNG = {
  name: "red.png",
  mime: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP4z8DwHwAFAAH/VscvDQAAAABJRU5ErkJggg==",
};

function createHarness(llmOverride?: (req: LlmReq) => Promise<{ model: string; stopReason: string; content: Array<{ type: "text"; text: string }> }>) {
  const dir = mkdtempSync(join(tmpdir(), "hp-q01-06-"));
  const store = new Store(":memory:");
  const sealer = store.defaultSealer();
  const attachments = new AssistantAttachmentStore({ store, dbPath: ":memory:", attachmentsDir: dir });
  const events: unknown[] = [];
  const models: LlmReq[] = [];
  let nowMs = Date.parse("2026-12-30T10:00:00+08:00");
  const llm = llmOverride ?? (async (req: LlmReq) => {
    models.push(req);
    return { model: "fixture", stopReason: "end_turn", content: [{ type: "text" as const, text: "已收到。" }] };
  });
  const assistant = new Assistant({
    store,
    sealer,
    memoryMesh: store.memoryMesh(sealer),
    workspace: store.workspace(sealer),
    attachments,
    now: () => (nowMs += 10),
    host: {
      agents: () => [],
      devices: () => [],
      logs: () => [],
      call: async () => { throw new Error("disabled"); },
      log: () => {},
      toViewers: (ev) => events.push(ev),
    },
    llm,
    subAssistant: { enabled: false, autoMemory: false, autoWake: false, autoCalendar: false },
    subLlm: llm,
  });

  const postMessage = async (body: Record<string, unknown>, deviceId = "paired-a") => {
    let status = 0;
    let reply: Record<string, unknown> | undefined;
    await handleAssistantMessagesHttp({
      req: {} as never,
      res: {} as never,
      auth: { id: deviceId, name: "测试端" } as never,
      assistant,
      attachments,
      readJson: async () => body,
      sendJson: (_res, s, b) => { status = s; reply = b as Record<string, unknown>; },
      recheckViewer: () => {},
      resolveSourceDevice: (raw) => raw as never,
    });
    return { status, reply };
  };

  const postStop = async (body: Record<string, unknown> = {}) => {
    let status = 0;
    let reply: Record<string, unknown> | undefined;
    await handleAssistantStopHttp({
      req: {} as never,
      res: {} as never,
      assistant,
      readJson: async () => body,
      sendJson: (_res, s, b) => { status = s; reply = b as Record<string, unknown>; },
      recheckViewer: () => {},
    });
    return { status, reply };
  };

  const postQueue = async (body: Record<string, unknown>) => {
    let status = 0;
    let reply: Record<string, unknown> | undefined;
    await handleAssistantQueueHttp({
      req: { method: "POST", url: "/v1/assistant/queue" } as never,
      res: {} as never,
      auth: { id: "paired-a", name: "测试端" } as never,
      assistant,
      readJson: async () => body,
      sendJson: (_res, s, b) => { status = s; reply = b as Record<string, unknown>; },
      recheckViewer: () => {},
      resolveSourceDevice: (raw) => raw as never,
    });
    return { status, reply };
  };

  const close = () => {
    assistant.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { store, assistant, attachments, events, models, postMessage, postStop, postQueue, close };
}

test("Q01: Relay rejects over-limit messages BEFORE saving attachments, queuing, or calling LLM, and preserves exact surrogate boundary", async () => {
  const h = createHarness();
  try {
    const limit = ASSISTANT_QUEUE_LIMITS.maxTextChars;
    const overText = `${"合成文稿。".repeat(limit).slice(0, limit)}请勿公开。`;
    const r1 = await h.postMessage({ text: overText, images: [RED_PNG], clientMessageId: "cid-over-1" });
    assert.equal(r1.status, 400);
    assert.equal((r1.reply?.error as { code?: string })?.code, "message_too_long");
    assert.equal(h.store.listAssistantAttachments().length, 0, "over-limit message MUST NOT persist attachments");
    assert.equal(h.assistant.state().items.length, 0);
    assert.equal(h.models.length, 0);

    const surrogateOver = `${"甲".repeat(limit - 1)}🧪请勿公开。`;
    const r2 = await h.postMessage({ text: surrogateOver, clientMessageId: "cid-over-2" });
    assert.equal(r2.status, 400);
    assert.equal(h.models.length, 0);

    const queueOver = await h.postQueue({ action: "enqueue", text: overText });
    assert.equal(queueOver.status, 400);
    assert.equal((queueOver.reply?.error as { code?: string })?.code, "message_too_long");

    assert.throws(() => h.assistant.say(overText), /消息内容过长/);

    const exactBoundary = `${"甲".repeat(limit - 2)}🧪`;
    const r3 = await h.postMessage({ text: exactBoundary, clientMessageId: "cid-exact-1" });
    await drain();
    await (h.assistant as unknown as { chain: Promise<unknown> }).chain;
    assert.equal(r3.status, 200);
    const item = r3.reply?.item as AssistantItem;
    assert.equal(item.text, exactBoundary);
    assert.equal((item.text as string & { isWellFormed(): boolean }).isWellFormed(), true);
    assert.equal(item.clientMessageId, "cid-exact-1");
    assert.equal(h.models.length, 1);
    assert.equal(h.models[0]?.messages.at(-1)?.content, exactBoundary);
  } finally {
    h.close();
  }
});

test("Q04: Relay clientMessageId idempotency deduplicates BEFORE saveImageBatch while permitting fresh repeat with new ID", async () => {
  const h = createHarness();
  try {
    const r1 = await h.postMessage({ text: "把这张图按原样归档。", images: [RED_PNG], clientMessageId: "cid-idem-1" });
    await drain();
    await (h.assistant as unknown as { chain: Promise<unknown> }).chain;
    assert.equal(r1.status, 200);
    const firstItem = r1.reply?.item as AssistantItem;
    assert.equal(firstItem.clientMessageId, "cid-idem-1");
    assert.equal(h.store.listAssistantAttachments().length, 1);
    assert.equal(h.models.length, 1);

    // Retry with identical clientMessageId -> zero extra attachment, zero extra bubble, zero second LLM call
    const r2 = await h.postMessage({ text: "把这张图按原样归档。", images: [RED_PNG], clientMessageId: "cid-idem-1" });
    await drain();
    await (h.assistant as unknown as { chain: Promise<unknown> }).chain;
    assert.equal(r2.status, 200);
    assert.equal(r2.reply?.deduplicated, true);
    assert.equal((r2.reply?.item as AssistantItem).id, firstItem.id);
    assert.equal(h.store.listAssistantAttachments().length, 1, "idempotent retry MUST NOT write duplicate attachment");
    assert.equal(h.assistant.state().items.filter((x) => x.role === "user").length, 1);
    assert.equal(h.models.length, 1);

    // Fresh intentional repeat with NEW clientMessageId -> accepted normally
    const r3 = await h.postMessage({ text: "把这张图按原样归档。", images: [RED_PNG], clientMessageId: "cid-fresh-2" });
    await drain();
    await (h.assistant as unknown as { chain: Promise<unknown> }).chain;
    assert.equal(r3.status, 200);
    assert.equal(r3.reply?.deduplicated, undefined);
    assert.equal(h.assistant.state().items.filter((x) => x.role === "user").length, 2);
    assert.equal(h.models.length, 2);
  } finally {
    h.close();
  }
});

test("Q06: Scoped POST /v1/assistant/stop ignores late stop(A) during B and suppresses late-arriving cancelled message A", async () => {
  const turns: Array<{ req: LlmReq; resolve: (text: string) => void }> = [];
  const h = createHarness(
    (req) =>
      new Promise((resolve, reject) => {
        if (req.signal?.aborted) { reject(new Error("aborted")); return; }
        req.signal?.addEventListener("abort", () => reject(new Error(String(req.signal?.reason ?? "aborted"))), { once: true });
        turns.push({ req, resolve: (text) => resolve({ model: "fixture", stopReason: "end_turn", content: [{ type: "text", text }] }) });
      }),
  );
  try {
    // 1. Late stop(A) must NEVER abort newer turn B
    const ra = await h.postMessage({ text: "甲稿，先审查目录。", clientMessageId: "cid-turn-a" });
    await drain();
    assert.equal(ra.status, 200);
    const itemA = ra.reply?.item as AssistantItem;
    assert.equal(turns.length, 1);

    const rb = await h.postMessage({ text: "乙稿，单独看标题。", clientMessageId: "cid-turn-b" });
    await drain();
    await drain();
    assert.equal(rb.status, 200);
    assert.equal(turns.length, 2);
    assert.equal(turns[0]!.req.signal?.aborted, true);
    assert.equal(turns[1]!.req.signal?.aborted, false);

    const lateStop = await h.postStop({ targetClientMessageId: "cid-turn-a", targetItemId: itemA.id });
    assert.equal(lateStop.status, 200);
    assert.equal(lateStop.reply?.stopped, false);
    assert.equal(lateStop.reply?.stale, true);
    assert.equal(turns[1]!.req.signal?.aborted, false, "late stop(A) MUST NOT abort turn B");

    turns[1]!.resolve("乙稿标题已整理。");
    await drain();
    await (h.assistant as unknown as { chain: Promise<unknown> }).chain;
    assert.ok(h.assistant.state().items.some((x) => x.role === "assistant" && x.text === "乙稿标题已整理。"));

    // 2. Stop arrives BEFORE message C reaches Relay -> tombstone suppresses LLM run when C arrives
    const earlyStop = await h.postStop({ targetClientMessageId: "cid-early-c" });
    assert.equal(earlyStop.status, 200);
    assert.equal(earlyStop.reply?.stopped, true);
    assert.equal(earlyStop.reply?.pendingCancel, true);

    const turnsBeforeC = turns.length;
    const rc = await h.postMessage({ text: "丙稿，已取消。", clientMessageId: "cid-early-c" });
    await drain();
    await (h.assistant as unknown as { chain: Promise<unknown> }).chain;
    assert.equal(rc.status, 200);
    assert.equal((rc.reply?.item as AssistantItem).stopped, true);
    assert.equal(turns.length, turnsBeforeC, "cancelled message arriving after stop MUST NOT invoke LLM");
  } finally {
    h.close();
  }
});
