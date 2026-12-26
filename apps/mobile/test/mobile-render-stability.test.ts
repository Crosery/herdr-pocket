import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import {
  createSharedMotionStateController,
  hasPendingMobileQueueWork,
  sameAgentRowFields,
  sameChatViewAgentFields,
  sameComposerAgentFields,
  sameTerminalViewAgentFields,
  shouldBuildSmartSearchIndex,
} from "../src/lib/mobileRenderStability.ts";

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "host-1/hc:t1",
    deviceId: "host-1",
    source: "hc",
    localId: "t1",
    harness: "claude-code",
    title: "Fix mobile tap lag",
    name: "tap-lag",
    where: "herdr-pocket / 1",
    cwd: "/work/herdr-pocket",
    status: "working",
    statusSince: 1_700_000_000_000,
    updatedAt: 1_700_000_005_000,
    isShell: false,
    sessionKey: "claude:sess-1",
    programPid: 4242,
    model: "claude-sonnet-4",
    thinkingLevel: "high",
    preview: "Initial prompt",
    costUsd: 0.42,
    contextTokens: 24_000,
    contextLimit: 200_000,
    cacheHitPct: 88.5,
    subagents: 1,
    subagentsWorking: 0,
    queued: 0,
    listeningPorts: [
      {
        port: 3000,
        pid: 4242,
        processName: "node",
        host: "127.0.0.1",
        protocol: "http",
        title: "dev",
        url: "http://127.0.0.1:3000",
        source: "cwd",
      },
    ],
    runtime: {
      processes: [
        {
          pid: 4242,
          ppid: 1,
          name: "node",
          command: "node dev",
          state: "running",
          cpuPct: 12.5,
          rssKb: 180_000,
        },
      ],
    },
    ...overrides,
  };
}

describe("sameAgentRowFields", () => {
  test("ignores volatile telemetry and unrendered fields on heartbeat updates", () => {
    const base = makeAgent();
    const ticked = makeAgent({
      updatedAt: base.updatedAt + 15_000,
      preview: "Updated streaming preview ignored when title exists",
      costUsd: 1.25,
      contextTokens: 88_000,
      contextLimit: 1_000_000,
      cacheHitPct: 91.2,
      model: "claude-opus-4",
      thinkingLevel: "max",
      programPid: 9999,
      runtimeRevision: 42,
      runtime: {
        processes: [
          {
            pid: 4242,
            ppid: 1,
            name: "node",
            command: "node dev",
            state: "running",
            cpuPct: 87.3,
            rssKb: 420_000,
          },
        ],
      },
      interaction: {
        kind: "permission",
        prompt: "Allow bash?",
        choices: [{ key: "1", label: "Yes", selected: true }],
        source: "terminal",
      },
      listeningPorts: [
        {
          port: 3000,
          pid: 4242,
          processName: "node",
          host: "127.0.0.1",
          protocol: "http",
          title: "dev",
          url: "http://127.0.0.1:3000",
          source: "cwd",
        },
      ],
    });

    assert.equal(sameAgentRowFields(base, ticked), true);
  });

  test("invalidates when visible row fields or fallback title/timestamp change", () => {
    const base = makeAgent();
    assert.equal(sameAgentRowFields(base, makeAgent({ status: "blocked" })), false);
    assert.equal(sameAgentRowFields(base, makeAgent({ errored: true })), false);
    assert.equal(sameAgentRowFields(base, makeAgent({ title: "Renamed" })), false);
    assert.equal(sameAgentRowFields(base, makeAgent({ statusSince: base.statusSince! + 60_000 })), false);
    assert.equal(sameAgentRowFields(base, makeAgent({ subagentsWorking: 1 })), false);
    assert.equal(sameAgentRowFields(base, makeAgent({ queued: 2 })), false);
    assert.equal(sameAgentRowFields(base, makeAgent({ listeningPorts: [] })), false);

    // Fallback title uses preview when title is empty.
    const untitled = makeAgent({ title: "" });
    assert.equal(sameAgentRowFields(untitled, makeAgent({ title: "", preview: "New first prompt" })), false);

    // Fallback timestamp uses updatedAt when statusSince is undefined.
    const noSince = makeAgent({ statusSince: undefined });
    assert.equal(sameAgentRowFields(noSince, makeAgent({ statusSince: undefined, updatedAt: noSince.updatedAt + 5_000 })), false);
  });
});

describe("sameChatViewAgentFields / sameComposerAgentFields / sameTerminalViewAgentFields", () => {
  test("ChatView ignores runtime, cost, context, preview, model, and ports churn", () => {
    const base = makeAgent();
    const noisy = makeAgent({
      updatedAt: base.updatedAt + 30_000,
      preview: "changed",
      costUsd: 2.5,
      contextTokens: 99_000,
      model: "gpt-5",
      thinkingLevel: "low",
      title: "Different title",
      listeningPorts: [],
      subagents: 4,
      subagentsWorking: 2,
      runtime: { processes: [] },
    });
    assert.equal(sameChatViewAgentFields(base, noisy), true);
    assert.equal(sameChatViewAgentFields(base, makeAgent({ status: "done" })), false);
    assert.equal(sameChatViewAgentFields(base, makeAgent({ sessionKey: "claude:sess-2" })), false);
    assert.equal(sameChatViewAgentFields(base, makeAgent({ sessionClearedAt: 1_700_001_000_000 })), false);
    assert.equal(sameChatViewAgentFields(base, makeAgent({ programPid: 7777 })), false);
    assert.equal(sameChatViewAgentFields(base, makeAgent({ queuedItems: ["follow-up"] })), false);
  });

  test("Composer ignores runtime, updatedAt, preview, cost, context, and ports churn while tracking model and interaction", () => {
    const base = makeAgent();
    const noisy = makeAgent({
      updatedAt: base.updatedAt + 30_000,
      preview: "changed",
      costUsd: 3.1,
      contextTokens: 120_000,
      cacheHitPct: 40,
      listeningPorts: [],
      subagents: 5,
      subagentsWorking: 3,
      runtime: { processes: [] },
    });
    assert.equal(sameComposerAgentFields(base, noisy), true);
    assert.equal(sameComposerAgentFields(base, makeAgent({ model: "claude-opus-4" })), false);
    assert.equal(sameComposerAgentFields(base, makeAgent({ thinkingLevel: "low" })), false);
    assert.equal(sameComposerAgentFields(base, makeAgent({ turn: 9 })), false);
    assert.equal(
      sameComposerAgentFields(
        base,
        makeAgent({
          interaction: {
            kind: "question",
            prompt: "Choose strategy",
            choices: [{ key: "1", label: "Fast", selected: true }],
            source: "terminal",
          },
        }),
      ),
      false,
    );
  });

  test("TerminalView ignores runtime, cost, context, queued, and ports while tracking statusNote and interaction", () => {
    const base = makeAgent();
    const noisy = makeAgent({
      updatedAt: base.updatedAt + 30_000,
      preview: "changed",
      costUsd: 1.9,
      contextTokens: 50_000,
      queued: 3,
      queuedText: "later",
      listeningPorts: [],
      subagents: 2,
      runtime: { processes: [] },
    });
    assert.equal(sameTerminalViewAgentFields(base, noisy), true);
    assert.equal(sameTerminalViewAgentFields(base, makeAgent({ statusNote: "API rate limited" })), false);
    assert.equal(sameTerminalViewAgentFields(base, makeAgent({ errored: true })), false);
  });
});

describe("hasPendingMobileQueueWork and shouldBuildSmartSearchIndex", () => {
  test("short-circuits idle queue ticks in O(1)", () => {
    assert.equal(
      hasPendingMobileQueueWork({
        dispatchStateSize: 0,
        byAgent: {},
        pendingSwitchByAgent: {},
      }),
      false,
    );
    assert.equal(
      hasPendingMobileQueueWork({
        dispatchStateSize: 0,
        byAgent: { "host-1/hc:t1": [] },
        pendingSwitchByAgent: {},
      }),
      false,
    );
    assert.equal(
      hasPendingMobileQueueWork({
        dispatchStateSize: 1,
        byAgent: {},
        pendingSwitchByAgent: {},
      }),
      true,
    );
    assert.equal(
      hasPendingMobileQueueWork({
        dispatchStateSize: 0,
        byAgent: { "host-1/hc:t1": [{ id: "mq-1" }] },
        pendingSwitchByAgent: {},
      }),
      true,
    );
    assert.equal(
      hasPendingMobileQueueWork({
        dispatchStateSize: 0,
        byAgent: {},
        pendingSwitchByAgent: { "host-1/hc:t1": { label: "opus" } },
      }),
      true,
    );
  });

  test("skips smart-search index building for blank queries", () => {
    assert.equal(shouldBuildSmartSearchIndex(""), false);
    assert.equal(shouldBuildSmartSearchIndex("   \t\n "), false);
    assert.equal(shouldBuildSmartSearchIndex("claude"), true);
  });
});

describe("createSharedMotionStateController", () => {
  test("shares 1 native subscription across 20 working rows and detaches cleanly at 0", async () => {
    let appSubCount = 0;
    let appUnsubCount = 0;
    let motionSubCount = 0;
    let motionUnsubCount = 0;
    let reduceReadCount = 0;
    const hooks: {
      emitApp: ((active: boolean) => void) | null;
      emitMotion: ((reduced: boolean) => void) | null;
      resolveReduce: ((val: boolean) => void) | null;
    } = {
      emitApp: null,
      emitMotion: null,
      resolveReduce: null,
    };

    const ctrl = createSharedMotionStateController({
      getInitialAppActive: () => true,
      subscribeAppActive: (cb) => {
        appSubCount += 1;
        hooks.emitApp = cb;
        return () => {
          appUnsubCount += 1;
          hooks.emitApp = null;
        };
      },
      readReduceMotion: () => {
        reduceReadCount += 1;
        return new Promise<boolean>((resolve) => {
          hooks.resolveReduce = resolve;
        });
      },
      subscribeReduceMotion: (cb) => {
        motionSubCount += 1;
        hooks.emitMotion = cb;
        return () => {
          motionUnsubCount += 1;
          hooks.emitMotion = null;
        };
      },
    });

    let notifications = 0;
    const unsubs: Array<() => void> = [];
    for (let i = 0; i < 20; i += 1) {
      unsubs.push(ctrl.subscribe(() => { notifications += 1; }));
    }

    assert.equal(ctrl.getSubscriberCount(), 20);
    assert.equal(appSubCount, 1, "20 rows must attach only 1 AppState listener");
    assert.equal(motionSubCount, 1, "20 rows must attach only 1 reduceMotion listener");
    assert.equal(reduceReadCount, 1, "20 rows must perform only 1 async reduceMotion bridge read");
    assert.equal(ctrl.getSnapshot(), true);

    // Backgrounding pauses all 20 subscribers in one broadcast.
    hooks.emitApp?.(false);
    assert.equal(ctrl.getSnapshot(), false);
    assert.equal(notifications, 20);

    // Returning to foreground resumes all 20 subscribers.
    hooks.emitApp?.(true);
    assert.equal(ctrl.getSnapshot(), true);
    assert.equal(notifications, 40);

    // Enabling reduced motion disables animations across all subscribers.
    hooks.emitMotion?.(true);
    assert.equal(ctrl.getSnapshot(), false);
    assert.equal(notifications, 60);

    // The initial bridge read started before the user enabled reduced motion.
    hooks.resolveReduce?.(false);
    await Promise.resolve();
    assert.equal(ctrl.getSnapshot(), false, "a stale initial read must not restart animations");
    assert.equal(notifications, 60);

    // A later native change can resume all subscribers.
    hooks.emitMotion?.(false);
    assert.equal(ctrl.getSnapshot(), true);
    assert.equal(notifications, 80);

    // Unsubscribing all 20 detaches native listeners cleanly once.
    for (const u of unsubs) u();
    assert.equal(ctrl.getSubscriberCount(), 0);
    assert.equal(appUnsubCount, 1);
    assert.equal(motionUnsubCount, 1);

    // Re-subscribing after `<Activity>` resume re-attaches cleanly.
    const uAgain = ctrl.subscribe(() => { notifications += 1; });
    assert.equal(appSubCount, 2);
    assert.equal(motionSubCount, 2);
    assert.equal(reduceReadCount, 2);
    uAgain();
    assert.equal(appUnsubCount, 2);
    assert.equal(motionUnsubCount, 2);
  });

  test("ignores stale async reduceMotion resolution after detach", async () => {
    const holder: { resolveStale: ((val: boolean) => void) | null } = { resolveStale: null };
    const ctrl = createSharedMotionStateController({
      getInitialAppActive: () => true,
      subscribeAppActive: () => () => {},
      readReduceMotion: () =>
        new Promise<boolean>((resolve) => {
          holder.resolveStale = resolve;
        }),
      subscribeReduceMotion: () => () => {},
    });

    const unsub = ctrl.subscribe(() => {});
    unsub();
    holder.resolveStale?.(true);
    await Promise.resolve();
    assert.equal(ctrl.getSnapshot(), true, "stale detached read must not flip reducedMotion");
  });
});
