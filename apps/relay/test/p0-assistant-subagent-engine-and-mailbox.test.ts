import test from "node:test";
import assert from "node:assert/strict";
import { Sealer } from "../src/assistant/configstore.ts";
import {
  AssistantSubagentEngine,
  MAX_CONCURRENT_SUBAGENTS,
  type SubagentMailboxDelivery,
} from "../src/assistant/subagentEngine.ts";
import { Store } from "../src/store.ts";

test("Layer 2: non-blocking spawn returns immediately while bounded concurrency semaphore enforces MAX_CONCURRENT_SUBAGENTS", async () => {
  const store = new Store(":memory:");
  const sealer = new Sealer(null);
  const mailbox = store.turnMailbox(sealer);

  let activeNow = 0;
  let peakActive = 0;
  const deliveries: SubagentMailboxDelivery[] = [];

  const engine = new AssistantSubagentEngine({
    mailbox,
    maxConcurrent: MAX_CONCURRENT_SUBAGENTS,
    onDeliver: (d) => deliveries.push(d),
    runner: async (job, signal, reportProgress) => {
      activeNow += 1;
      peakActive = Math.max(peakActive, activeNow);
      reportProgress("fetching", 40);
      try {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 35);
          signal.addEventListener("abort", () => {
            clearTimeout(t);
            reject(new Error("aborted"));
          }, { once: true });
        });
        reportProgress("synthesizing", 95);
        return { status: "completed", summary: `done:${job.title}` };
      } finally {
        activeNow -= 1;
      }
    },
  });

  try {
    const t0 = Date.now();
    const spawned = Array.from({ length: 14 }, (_, idx) =>
      engine.spawn({ task: `research topic ${idx}`, title: `Topic ${idx}`, kind: "web-research" }),
    );
    const spawnElapsedMs = Date.now() - t0;
    assert.ok(spawnElapsedMs < 200, `spawn() must be non-blocking, took ${spawnElapsedMs}ms`);

    // First 6 start running immediately; remaining 8 enter bounded FIFO queue
    const runningInitial = spawned.filter((j) => j.status === "running").length;
    const queuedInitial = spawned.filter((j) => j.status === "queued").length;
    assert.equal(runningInitial, MAX_CONCURRENT_SUBAGENTS);
    assert.equal(queuedInitial, 14 - MAX_CONCURRENT_SUBAGENTS);

    const overview = engine.status();
    assert.equal(overview.maxConcurrent, MAX_CONCURRENT_SUBAGENTS);
    assert.equal(overview.total, 14);

    await engine.waitForIdle();
    assert.ok(peakActive <= MAX_CONCURRENT_SUBAGENTS, `peak concurrency ${peakActive} exceeded cap ${MAX_CONCURRENT_SUBAGENTS}`);
    assert.equal(peakActive, MAX_CONCURRENT_SUBAGENTS, "all 6 concurrency slots should be utilized under burst");

    const collected = engine.collect();
    assert.equal(collected.completed, 14);
    assert.equal(collected.failed, 0);
    assert.equal(deliveries.length, 14);

    // TurnMailbox received all 14 structured summaries, and duplicate saveHash is idempotent
    const listed = mailbox.list({ channel: "main", limit: 50 });
    assert.equal(listed.items.length, 14);
    const firstJobId = spawned[0]!.jobId;
    const dup = mailbox.enqueue({
      channel: "main",
      text: "duplicate delivery attempt",
      saveHash: `subagent:${firstJobId}`,
    });
    assert.equal(dup.deduplicated, true, "TurnMailbox must deduplicate repeated delivery for same jobId");
    assert.equal(mailbox.list({ channel: "main", limit: 50 }).items.length, 14);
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
      if (job.kind === "crash") {
        throw new Error(`simulated failure in ${job.title}`);
      }
      if (job.kind === "blocked") {
        return { status: "blocked", summary: "awaiting owner decision", blockerReason: "需要确认是否合并分支" };
      }
      if (job.kind === "hang") {
        if (job.title === "CancelTarget") markCancelTargetEntered();
        await new Promise<void>((_resolve, reject) => {
          if (signal.aborted) {
            abortedJobIds.push(job.jobId);
            reject(new Error("aborted"));
            return;
          }
          signal.addEventListener("abort", () => {
            abortedJobIds.push(job.jobId);
            reject(new Error("aborted"));
          }, { once: true });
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

    // Wait deterministically until CancelTarget is actively executing inside runner, then cancel both queued & running jobs
    await cancelTargetEntered;
    const cancelledQueued = engine.cancel(jQueuedCancel.jobId);
    assert.equal(cancelledQueued?.status, "cancelled");
    const cancelledRunning = engine.cancel(jCancelMe.jobId);
    assert.equal(cancelledRunning?.status, "cancelled");

    await engine.waitForIdle();

    assert.equal(engine.status(jCrash.jobId)?.status, "failed");
    assert.ok(engine.status(jCrash.jobId)?.error?.includes("simulated failure"));
    assert.equal(engine.status(jBlocked.jobId)?.status, "blocked");
    assert.equal(engine.status(jBlocked.jobId)?.blockerReason, "需要确认是否合并分支");
    assert.equal(engine.status(jTimeout.jobId)?.status, "failed");
    assert.equal(engine.status(jTimeout.jobId)?.phase, "timeout");
    assert.equal(engine.status(jHealthy.jobId)?.status, "completed");
    assert.equal(engine.status(jHealthy.jobId)?.summary, "ok:HealthyWorker");
    assert.ok(abortedJobIds.includes(jCancelMe.jobId));

    const collected = engine.collect();
    assert.equal(collected.completed, 1);
    assert.equal(collected.blocked, 1);
    assert.equal(collected.failed, 2);
    assert.equal(collected.cancelled, 2);
    assert.ok(collected.digest.includes("HealthyWorker"));

    // Cancelled jobs must NOT spam TurnMailbox; completed + blocked + failed (4 jobs) DO deliver
    const mailboxItems = mailbox.list({ channel: "main", limit: 20 }).items;
    assert.equal(mailboxItems.length, 4);
    assert.ok(mailboxItems.some((m) => m.text.includes("需要确认是否合并分支")));
    assert.ok(mailboxItems.some((m) => m.text.includes("ok:HealthyWorker")));
  } finally {
    engine.close();
  }
});
