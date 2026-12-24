import test from "node:test";
import assert from "node:assert/strict";
import { Assistant } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { createLlmSubagentRunner } from "../src/assistant/fiveLayerTools.ts";
import { RuntimeVaultInjector } from "../src/assistant/safetyBoundary.ts";
import {
  AssistantSubagentEngine,
  MAX_CONCURRENT_SUBAGENTS,
  type SubagentMailboxDelivery,
} from "../src/assistant/subagentEngine.ts";
import { Store } from "../src/store.ts";

test("Layer 2: non-blocking spawn returns immediately, enforces concurrency + bounded queue cap & channel validation", async () => {
  const store = new Store(":memory:");
  const sealer = new Sealer(null);
  const mailbox = store.turnMailbox(sealer);

  let activeNow = 0;
  let peakActive = 0;
  const deliveries: SubagentMailboxDelivery[] = [];

  const engine = new AssistantSubagentEngine({
    mailbox,
    maxConcurrent: MAX_CONCURRENT_SUBAGENTS,
    maxQueued: 8,
    onDeliver: (d) => deliveries.push(d),
    runner: async (job, signal, reportProgress) => {
      activeNow += 1;
      peakActive = Math.max(peakActive, activeNow);
      reportProgress("fetching", 40);
      try {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 35);
          signal.addEventListener("abort", () => { clearTimeout(t); reject(new Error("aborted")); }, { once: true });
        });
        reportProgress("synthesizing", 95);
        return { status: "completed", summary: `done:${job.title}` };
      } finally {
        activeNow -= 1;
      }
    },
  });

  try {
    // Upfront invalid channel rejected immediately at spawn()
    assert.throws(() => engine.spawn({ task: "bad channel", channel: "invalid:../../escape" }));

    const t0 = Date.now();
    const spawned = Array.from({ length: 14 }, (_, idx) =>
      engine.spawn({ task: `research topic ${idx}`, title: `Topic ${idx}`, kind: "web-research" }),
    );
    assert.ok(Date.now() - t0 < 200, "spawn() must be non-blocking");

    // 15th job exceeds maxConcurrent(6) + maxQueued(8) -> rejected with explicit backpressure error
    assert.throws(() => engine.spawn({ task: "overflow job" }), /排队数已达上限/);

    assert.equal(spawned.filter((j) => j.status === "running").length, MAX_CONCURRENT_SUBAGENTS);
    assert.equal(spawned.filter((j) => j.status === "queued").length, 8);

    await engine.waitForIdle();
    assert.equal(peakActive, MAX_CONCURRENT_SUBAGENTS);
    assert.equal(engine.collect().completed, 14);
    assert.equal(deliveries.length, 14);

    // Every mailbox delivery carries internalSystemWake=true and deduplicates by jobId
    const listed = mailbox.list({ channel: "main", limit: 50 });
    assert.equal(listed.items.length, 14);
    assert.equal(listed.items[0]?.meta?.internalSystemWake, true);
    const dup = mailbox.enqueue({ channel: "main", text: "dup", saveHash: `subagent:${spawned[0]!.jobId}` });
    assert.equal(dup.deduplicated, true);
  } finally {
    engine.close();
  }
});

test("Layer 2: fault isolation, timeout guard, blocked handoff, and cancel free slots cleanly", async () => {
  const store = new Store(":memory:");
  const sealer = new Sealer(null);
  const mailbox = store.turnMailbox(sealer);

  const abortedJobIds: string[] = [];
  let markCancelTargetEntered!: () => void;
  const cancelTargetEntered = new Promise<void>((r) => { markCancelTargetEntered = r; });

  const engine = new AssistantSubagentEngine({
    mailbox,
    maxConcurrent: 3,
    runner: async (job, signal) => {
      if (job.kind === "crash") throw new Error(`simulated failure in ${job.title}`);
      if (job.kind === "blocked") return { status: "blocked", summary: "awaiting owner", blockerReason: "需要确认是否合并分支" };
      if (job.kind === "hang") {
        if (job.title === "CancelTarget") markCancelTargetEntered();
        await new Promise<void>((_resolve, reject) => {
          if (signal.aborted) { abortedJobIds.push(job.jobId); reject(new Error("aborted")); return; }
          signal.addEventListener("abort", () => { abortedJobIds.push(job.jobId); reject(new Error("aborted")); }, { once: true });
        });
      }
      await new Promise((r) => setTimeout(r, 20));
      return { status: "completed", summary: `ok:${job.title}` };
    },
  });

  try {
    const jCrash = engine.spawn({ task: "crash me", title: "Crasher", kind: "crash" });
    const jBlocked = engine.spawn({ task: "need approval", title: "Blocker", kind: "blocked" });
    const jCancelMe = engine.spawn({ task: "long wait", title: "CancelTarget", kind: "hang", timeoutMs: 5_000 });
    const jTimeout = engine.spawn({ task: "slow timeout", title: "TimeoutTarget", kind: "hang", timeoutMs: 120 });
    const jQueuedCancel = engine.spawn({ task: "queued cancel", title: "QueuedCancel", kind: "ok" });
    const jHealthy = engine.spawn({ task: "healthy work", title: "HealthyWorker", kind: "ok" });

    await cancelTargetEntered;
    assert.equal(engine.cancel(jQueuedCancel.jobId)?.status, "cancelled");
    assert.equal(engine.cancel(jCancelMe.jobId)?.status, "cancelled");

    await engine.waitForIdle();
    assert.equal(engine.status(jCrash.jobId)?.status, "failed");
    assert.equal(engine.status(jBlocked.jobId)?.status, "blocked");
    assert.equal(engine.status(jTimeout.jobId)?.phase, "timeout");
    assert.equal(engine.status(jHealthy.jobId)?.status, "completed");
    assert.ok(abortedJobIds.includes(jCancelMe.jobId));

    const collected = engine.collect();
    assert.equal(collected.completed, 1);
    assert.equal(collected.blocked, 1);
    assert.equal(collected.failed, 2);
    assert.equal(collected.cancelled, 2);
    assert.equal(mailbox.list({ channel: "main", limit: 20 }).items.length, 4);
  } finally {
    engine.close();
  }
});

test("Layer 2 P0-6: production Assistant uses real LLM subagentRunner (no fake stub) & wakes silently without forging role=user bubbles", async () => {
  const store = new Store(":memory:");
  const sealer = new Sealer(null);
  const vault = new RuntimeVaultInjector({ sealer });
  const secret = "pocket-subagent-secret-must-never-leak-7744";
  vault.setSecret("k1", secret);

  // Unconfigured LLM returns blocked (never fabricates fake completion text)
  const blockedRunner = createLlmSubagentRunner(() => undefined, vault);
  const blockedOut = await blockedRunner(
    { jobId: "sub_0", title: "t", task: "x", kind: "general", status: "running", phase: "running", createdAt: 1, timeoutMs: 1000 },
    new AbortController().signal,
    () => {},
  );
  assert.equal(blockedOut.status, "blocked");
  assert.equal(blockedOut.blockerReason, "no_model_configured");

  // Real Assistant wires subLlm/llm into fiveLayer.subagents AND wakes via internal system wake (0 fake user bubbles!)
  let subLlmCalls = 0;
  let mainSynthesisCalls = 0;
  const asst = new Assistant({
    store,
    sealer,
    llm: async (req) => {
      mainSynthesisCalls += 1;
      const last = String(req.messages.at(-1)?.content ?? "");
      assert.ok(last.includes("[系统事件唤醒]"), "internal wake prompt must be passed as system wake context");
      return { model: "main-llm", stopReason: "end_turn", content: [{ type: "text", text: "子任务已完成并汇总给你。" }] };
    },
    subLlm: async (req) => {
      subLlmCalls += 1;
      assert.equal(req.tools.length, 0, "subagent LLM call must not expose unguarded write tools");
      return { model: "sub-llm", stopReason: "end_turn", content: [{ type: "text", text: `真实子模型结论（含泄露测试 ${secret}）` }] };
    },
    host: {
      devices: () => [],
      agents: () => [],
      call: async () => ({}) as never,
      toViewers: () => {},
      log: () => {},
    },
  });

  try {
    asst.fiveLayer.vault.setSecret("k1", secret);
    const job = asst.fiveLayer.subagents.spawn({ task: "整理今日发布风险", title: "发布风险" });
    await asst.fiveLayer.subagents.waitForIdle();
    const settled = asst.fiveLayer.subagents.status(job.jobId)!;
    assert.equal(subLlmCalls, 1, "production subagent MUST execute real subLlm");
    assert.equal(settled.status, "completed");
    assert.ok(settled.summary?.includes("真实子模型结论"));
    assert.ok(!settled.summary?.includes(secret), "subagent output must scrub vault secrets");

    // Wait for internal wake turn chain to settle
    for (let i = 0; i < 40 && mainSynthesisCalls === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await (asst as unknown as { chain: Promise<unknown> }).chain;
    assert.equal(mainSynthesisCalls, 1, "main assistant must synthesize subagent completion");

    const items = asst.state().items;
    assert.equal(items.filter((i) => i.role === "user").length, 0, "internal system wake MUST NEVER forge a human role=user bubble!");
    assert.ok(items.some((i) => i.role === "assistant" && i.text.includes("子任务已完成并汇总给你")));
  } finally {
    asst.close();
  }
});
