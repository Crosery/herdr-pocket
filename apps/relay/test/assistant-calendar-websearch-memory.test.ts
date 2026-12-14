import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import type { Device, Notice, ServerFrame, WorkspaceTask } from "@herdr-pocket/protocol";
import { Assistant, resolveScheduledTaskDueAt, type AssistantHost } from "../src/assistant/assistant.ts";
import { ConfigStore, Sealer } from "../src/assistant/configstore.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { DEFAULT_PLUGINS, executePluginTool, type LookupFn } from "../src/assistant/plugins.ts";
import { setTimeZone } from "../src/assistant/timezone.ts";
import {
  fetchWebpageSmart,
  loadWebSearchConfigFromEnv,
  parseDuckDuckGoHtml,
  parseWebSearchOrder,
  runWebSearch,
} from "../src/assistant/websearch.ts";
import { Store } from "../src/store.ts";

const tempDirs: string[] = [];

function makeTempStore(): { dir: string; store: Store; sealer: Sealer } {
  const dir = mkdtempSync(join(tmpdir(), "pocket-trackb-relay-"));
  tempDirs.push(dir);
  const store = new Store(join(dir, "relay.db"));
  const sealer = new Sealer(join(dir, "relay.db.key"));
  return { dir, store, sealer };
}

afterEach(() => {
  setTimeZone("Asia/Shanghai");
  while (tempDirs.length) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("Track B Relay: Personal Memory, Dynamic Calendar CRUD, Scheduled Wake, Web Search & OpenCU", () => {
  test("resolveScheduledTaskDueAt computes exact timezone epoch ms across Asia/Shanghai and DST zones", () => {
    const taskSh: WorkspaceTask = {
      id: "t1",
      title: "晨会巡检",
      dateKey: "2026-12-14",
      scheduledTime: "09:30-10:00",
      triggerAssistant: true,
      status: "todo",
      priority: "p1",
      source: "manual",
      createdAt: 1000,
      updatedAt: 1000,
    };
    assert.equal(resolveScheduledTaskDueAt(taskSh, "Asia/Shanghai"), Date.parse("2026-12-14T09:30:00+08:00"));
    assert.equal(resolveScheduledTaskDueAt(taskSh, "America/New_York"), Date.parse("2026-12-14T09:30:00-05:00"));
    // Summer DST in New York (-04:00)
    const dstTask: WorkspaceTask = { ...taskSh, dateKey: "2026-07-14", scheduledTime: "09:30" };
    assert.equal(resolveScheduledTaskDueAt(dstTask, "America/New_York"), Date.parse("2026-07-14T09:30:00-04:00"));
    // Explicit triggerAt wins (including explicit 2nd occurrence of a DST overlap)
    const berlinSecond = Date.parse("2026-10-25T02:30:00+01:00");
    assert.equal(
      resolveScheduledTaskDueAt({ ...taskSh, dateKey: "2026-10-25", scheduledTime: "02:30", triggerAt: berlinSecond }, "Europe/Berlin"),
      berlinSecond,
    );
    // Without explicit triggerAt, DST overlap deterministically chooses FIRST instant across Berlin & Lord Howe
    assert.equal(
      resolveScheduledTaskDueAt({ ...taskSh, dateKey: "2026-10-25", scheduledTime: "02:30" }, "Europe/Berlin"),
      Date.parse("2026-10-25T02:30:00+02:00"),
    );
    assert.equal(
      resolveScheduledTaskDueAt({ ...taskSh, dateKey: "2026-04-05", scheduledTime: "01:45" }, "Australia/Lord_Howe"),
      Date.parse("2026-04-05T01:45:00+11:00"),
    );
    // Spring-forward nonexistent gap and invalid calendar date return null
    assert.equal(
      resolveScheduledTaskDueAt({ ...taskSh, dateKey: "2026-03-08", scheduledTime: "02:30" }, "America/New_York"),
      null,
    );
    assert.equal(
      resolveScheduledTaskDueAt({ ...taskSh, dateKey: "2026-02-30", scheduledTime: "09:00" }, "Asia/Shanghai"),
      null,
    );
    // Backlog without triggerAt returns null
    assert.equal(resolveScheduledTaskDueAt({ ...taskSh, dateKey: "backlog", scheduledTime: undefined }, "Asia/Shanghai"), null);

    // WorkspaceStore rejects nonexistent calendar dates (2026-02-30)
    const { store, sealer } = makeTempStore();
    try {
      const ws = store.workspace(sealer);
      assert.throws(() => ws.upsertTask({ ...taskSh, dateKey: "2026-02-30" }), /无效的日历任务数据/);
    } finally {
      store.close();
    }
  });

  test("Assistant personal memory & dynamic calendar CRUD tools persist, broadcast and survive restart", async () => {
    const { store, sealer } = makeTempStore();
    const workspace = store.workspace(sealer);
    const frames: ServerFrame[] = [];
    const now = Date.parse("2026-12-14T08:00:00+08:00");
    const host: AssistantHost = {
      devices: () => [],
      agents: () => [],
      call: async () => {
        throw new Error("unexpected host rpc");
      },
      toViewers: (f) => frames.push(f),
      log: () => {},
    };

    const requests: LlmRequest[] = [];
    let step = 0;
    const llm: Llm = async (req): Promise<LlmResult> => {
      requests.push(req);
      step += 1;
      if (step === 1) {
        return {
          model: "test",
          stopReason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "c1",
              name: "remember_about_user",
              input: { fact: "晚上 11 点后不急的事不要提醒", category: "作息" },
            },
            {
              type: "tool_use",
              id: "c2",
              name: "create_calendar_task",
              input: {
                title: "调研最新 WebRTC 帧率优化",
                date_key: "2026-12-14",
                scheduled_time: "09:30-10:00",
                priority: "p0",
                goal: "整理出 3 条可执行优化点",
              },
            },
          ],
        };
      }
      if (step === 2) {
        return {
          model: "test",
          stopReason: "tool_use",
          content: [
            { type: "tool_use", id: "c3", name: "list_calendar_tasks", input: { only_scheduled: true } },
            { type: "tool_use", id: "c4", name: "list_user_memory", input: {} },
          ],
        };
      }
      return {
        model: "test",
        stopReason: "end_turn",
        content: [{ type: "text", text: "记下来了，也帮你排进今天 09:30 的日历啦。" }],
      };
    };

    const asst = new Assistant({
      store,
      workspace,
      host,
      llm,
      promptEpoch: 0,
      reminderTickMs: 600_000,
      now: () => now,
    });
    try {
      asst.say("记住我晚上 11 点后不急的事别提醒，顺便把今天 9 点半安排个调研 WebRTC 帧率优化的任务", { id: "v1", name: "Mac" });
      await new Promise((r) => setTimeout(r, 60));

      // Memory persisted
      assert.equal(asst.userMemory().length, 1);
      assert.equal(asst.userMemory()[0]?.fact, "晚上 11 点后不急的事不要提醒");

      // Task created in sealed WorkspaceStore & broadcast to viewers
      const tasks = workspace.listTasks();
      assert.equal(tasks.length, 1);
      assert.equal(tasks[0]?.task.title, "调研最新 WebRTC 帧率优化");
      assert.equal(tasks[0]?.task.scheduledTime, "09:30-10:00");
      assert.equal(tasks[0]?.task.triggerAssistant, true);
      assert.equal(tasks[0]?.task.triggerAt, Date.parse("2026-12-14T09:30:00+08:00"));
      assert.ok(frames.some((f) => f.type === "assistant_workspace"));

      // Next turn injects both user memory AND upcoming calendar into system prompt!
      step = 99;
      asst.say("今天有啥安排", { id: "v1", name: "Mac" });
      await new Promise((r) => setTimeout(r, 40));
      const lastSys = requests[requests.length - 1]?.system ?? "";
      assert.match(lastSys, /关于你我记着的事/);
      assert.match(lastSys, /晚上 11 点后不急的事不要提醒/);
      assert.match(lastSys, /日历近期任务/);
      assert.match(lastSys, /调研最新 WebRTC 帧率优化/);
    } finally {
      asst.close();
      store.close();
    }
  });

  test("Scheduled calendar tasks wake Xiaoyang once deterministically, write back trace, and re-arm only on reschedule", async () => {
    const { store, sealer } = makeTempStore();
    const workspace = store.workspace(sealer);
    const notices: Notice[] = [];
    const frames: ServerFrame[] = [];
    let currentTime = Date.parse("2026-12-14T09:29:00+08:00");
    let llmCalls = 0;

    const task: WorkspaceTask = {
      id: "cal-morning-check",
      title: "检查线上 Beta.9 构建状态",
      goal: "确认全部任务绿灯并汇总进展",
      dateKey: "2026-12-14",
      scheduledTime: "09:30",
      triggerAssistant: true,
      status: "todo",
      priority: "p0",
      source: "manual",
      createdAt: currentTime - 10_000,
      updatedAt: currentTime - 10_000,
    };
    workspace.upsertTask(task);

    // Also add a non-trigger task and a done task that MUST NOT wake Xiaoyang
    workspace.upsertTask({
      ...task,
      id: "cal-no-trigger",
      title: "普通提醒不唤醒",
      triggerAssistant: false,
    });
    workspace.upsertTask({
      ...task,
      id: "cal-done",
      title: "已完成任务",
      status: "done",
    });

    const llm: Llm = async (req): Promise<LlmResult> => {
      llmCalls += 1;
      const prompt = JSON.stringify(req.messages);
      assert.match(prompt, /检查线上 Beta\.9 构建状态/);
      return {
        model: "test",
        stopReason: "end_turn",
        content: [{ type: "text", text: "刚帮你查完，线上 Beta.9 一切正常，没有新的异常。" }],
      };
    };

    const asst = new Assistant({
      store,
      workspace,
      host: {
        devices: () => [],
        agents: () => [],
        call: async () => {
          throw new Error("unexpected rpc");
        },
        toViewers: (f) => frames.push(f),
        log: () => {},
      },
      llm,
      promptEpoch: 0,
      reminderTickMs: 600_000,
      now: () => currentTime,
    });
    asst.onNotice((n) => notices.push(n));

    try {
      // 1 minute BEFORE due -> zero triggers
      assert.equal(asst.tickCalendarTasks().length, 0);
      assert.equal(llmCalls, 0);

      // Advance to exact due minute -> fires ONCE even if ticked twice concurrently
      currentTime = Date.parse("2026-12-14T09:30:00+08:00");
      const batch1 = asst.tickCalendarTasks();
      const batch2 = asst.tickCalendarTasks();
      assert.equal(batch1.length, 1);
      assert.equal(batch2.length, 0);
      await Promise.all(batch1);

      assert.equal(llmCalls, 1);
      assert.equal(notices.length, 1);
      assert.match(notices[0]?.title ?? "", /日历任务/);
      assert.match(notices[0]?.body ?? "", /一切正常/);

      // Trace written back to WorkspaceStore & broadcast
      const updated = workspace.getTask("cal-morning-check")?.task;
      assert.ok(updated);
      assert.equal(updated.lastTriggeredAt, currentTime);
      assert.match(updated.trace?.executionResult ?? "", /一切正常/);
      assert.equal(updated.trace?.messages.length, 1);
      assert.ok(frames.filter((f) => f.type === "assistant_workspace").length >= 2);

      // Further ticks at later times MUST NOT double-fire (zero magic time window!)
      currentTime = Date.parse("2026-12-14T23:59:00+08:00");
      assert.equal(asst.tickCalendarTasks().length, 0);
      assert.equal(llmCalls, 1);

      // Reschedule forward to next day 10:00 -> re-arms deterministically!
      workspace.upsertTask({
        ...updated,
        dateKey: "2026-12-15",
        scheduledTime: "10:00",
        triggerAt: Date.parse("2026-12-15T10:00:00+08:00"),
      });
      currentTime = Date.parse("2026-12-15T10:00:00+08:00");
      const batch3 = asst.tickCalendarTasks();
      assert.equal(batch3.length, 1);
      await Promise.all(batch3);
      assert.equal(llmCalls, 2);
    } finally {
      asst.close();
      store.close();
    }
  });

  test("Calendar trigger fences stale late replies (reschedule, manual result, delete/recreate), keeps legitimate edits, stays honest on empty replies & rejects undated backlog schedules", async () => {
    const { dir, store, sealer } = makeTempStore();
    const workspace = store.workspace(sealer);
    const notices: Notice[] = [];
    let currentTime = Date.parse("2026-12-14T09:30:00+08:00");

    // Helper deferred LLM controller so we can pause an in-flight 09:30 wake deterministically
    const gates: Array<{ resolve: (res: LlmResult) => void }> = [];
    const llm: Llm = async (): Promise<LlmResult> =>
      new Promise<LlmResult>((resolve) => {
        gates.push({ resolve });
      });

    const asst = new Assistant({
      store,
      workspace,
      host: {
        devices: () => [],
        agents: () => [],
        call: async () => {
          throw new Error("unexpected rpc");
        },
        toViewers: () => {},
        log: () => {},
      },
      llm,
      promptEpoch: 0,
      reminderTickMs: 600_000,
      now: () => currentTime,
    });
    asst.onNotice((n) => notices.push(n));

    try {
      // Scenario A: 09:30 wakes -> pause LLM -> move task to 10:30 + update title/goal -> finish 09:30 -> MUST NOT pollute 10:30
      workspace.upsertTask({
        id: "fence-reschedule",
        title: "旧标题",
        goal: "旧目标",
        dateKey: "2026-12-14",
        scheduledTime: "09:30",
        triggerAssistant: true,
        status: "todo",
        priority: "p1",
        source: "manual",
        createdAt: currentTime - 60_000,
        updatedAt: currentTime - 60_000,
      });
      const jobsA = asst.tickCalendarTasks();
      assert.equal(jobsA.length, 1);
      assert.equal(gates.length, 1);

      const curA = workspace.getTask("fence-reschedule")!.task;
      workspace.upsertTask({
        ...curA,
        title: "改期后 10:30 标题",
        goal: "改期后新目标",
        scheduledTime: "10:30",
        triggerAt: Date.parse("2026-12-14T10:30:00+08:00"),
        lastTriggeredAt: undefined,
        updatedAt: currentTime + 1000,
      });
      gates.shift()!.resolve({
        model: "test",
        stopReason: "end_turn",
        content: [{ type: "text", text: "这是 09:30 的旧结论" }],
      });
      await Promise.all(jobsA);

      const afterA = workspace.getTask("fence-reschedule")!.task;
      assert.equal(afterA.title, "改期后 10:30 标题");
      assert.equal(afterA.scheduledTime, "10:30");
      assert.equal(afterA.trace?.executionResult, undefined);
      assert.equal(afterA.trace?.messages?.length ?? 0, 0);
      assert.equal(notices.length, 0);

      // Scenario B: Same occurrence legitimate title/notes edit preserved AND newer manual result NEVER overwritten
      workspace.upsertTask({
        id: "fence-manual",
        title: "人工结果保护",
        dateKey: "2026-12-14",
        scheduledTime: "09:30",
        triggerAssistant: true,
        status: "todo",
        priority: "p1",
        source: "manual",
        createdAt: currentTime - 50_000,
        updatedAt: currentTime - 50_000,
      });
      const jobsB = asst.tickCalendarTasks();
      assert.equal(jobsB.length, 1);
      const curB = workspace.getTask("fence-manual")!.task;
      workspace.upsertTask({
        ...curB,
        title: "人工结果保护（用户刚改过标题）",
        trace: {
          messages: [{ id: "m-manual", role: "result", text: "人工最新结论", ts: currentTime + 500 }],
          executionResult: "人工最新结论",
        },
        updatedAt: currentTime + 500,
      });
      gates.shift()!.resolve({
        model: "test",
        stopReason: "end_turn",
        content: [{ type: "text", text: "AI 晚到的旧分析" }],
      });
      await Promise.all(jobsB);
      const afterB = workspace.getTask("fence-manual")!.task;
      assert.equal(afterB.title, "人工结果保护（用户刚改过标题）");
      assert.equal(afterB.trace?.executionResult, "人工最新结论");

      // Scenario C: Delete & recreate same-ID task while wake is in flight -> recreated task NOT polluted
      workspace.upsertTask({
        id: "fence-recreate",
        title: "原任务",
        dateKey: "2026-12-14",
        scheduledTime: "09:30",
        triggerAssistant: true,
        status: "todo",
        priority: "p1",
        source: "manual",
        createdAt: currentTime - 40_000,
        updatedAt: currentTime - 40_000,
      });
      const jobsC = asst.tickCalendarTasks();
      assert.equal(jobsC.length, 1);
      workspace.deleteTask("fence-recreate");
      workspace.upsertTask({
        id: "fence-recreate",
        title: "删后重建的全新任务",
        dateKey: "2026-12-14",
        scheduledTime: "11:00",
        triggerAssistant: true,
        status: "todo",
        priority: "p1",
        source: "manual",
        createdAt: currentTime + 2000,
        updatedAt: currentTime + 2000,
      });
      gates.shift()!.resolve({
        model: "test",
        stopReason: "end_turn",
        content: [{ type: "text", text: "旧任务的回答" }],
      });
      await Promise.all(jobsC);
      const afterC = workspace.getTask("fence-recreate")!.task;
      assert.equal(afterC.title, "删后重建的全新任务");
      assert.equal(afterC.trace?.executionResult, undefined);

      // Scenario D: Empty / whitespace model reply gives honest no-result feedback (never fabricates all-clear!)
      workspace.upsertTask({
        id: "fence-empty-reply",
        title: "空白回复核验",
        dateKey: "2026-12-14",
        scheduledTime: "09:30",
        triggerAssistant: true,
        status: "todo",
        priority: "p1",
        source: "manual",
        createdAt: currentTime - 30_000,
        updatedAt: currentTime - 30_000,
      });
      const noticesBeforeD = notices.length;
      const jobsD = asst.tickCalendarTasks();
      assert.equal(jobsD.length, 1);
      gates.shift()!.resolve({
        model: "test",
        stopReason: "end_turn",
        content: [{ type: "text", text: "   \n\t  " }],
      });
      await Promise.all(jobsD);
      const afterD = workspace.getTask("fence-empty-reply")!.task;
      assert.equal(afterD.trace?.executionResult, undefined);
      const emptyNotice = notices[noticesBeforeD];
      assert.ok(emptyNotice);
      assert.match(emptyNotice.body, /未返回有效回复|尚未得出核查结论/);
      assert.doesNotMatch(emptyNotice.body, /没有新的异常|一切正常/);

      // Scenario E: Undated backlog + 09:30 rejected by WorkspaceStore
      assert.throws(
        () =>
          workspace.upsertTask({
            id: "backlog-bad-trigger",
            title: "无日期定时",
            dateKey: "backlog",
            scheduledTime: "09:30",
            triggerAssistant: true,
            status: "todo",
            priority: "p1",
            source: "manual",
            createdAt: currentTime,
            updatedAt: currentTime,
          }),
        /无效的日历任务数据/,
      );

      // Verify persisted cleanly across a real Store reopen (restart)
      const reopened = new Store(join(dir, "relay.db"));
      try {
        const ws2 = reopened.workspace(sealer);
        const persistedA = ws2.getTask("fence-reschedule")!.task;
        assert.equal(persistedA.scheduledTime, "10:30");
        assert.equal(persistedA.trace?.executionResult, undefined);
      } finally {
        reopened.close();
      }
    } finally {
      asst.close();
      store.close();
    }
  });

  test("Web Search OMP fallback chain, DuckDuckGo parser, Firecrawl smart fetch, SSRF guard & sealed ConfigStore", async () => {
    // 1. OMP fallback chain normalization
    assert.deepEqual(parseWebSearchOrder(["web/brave", "web/duckduckgo", "web/exa", "web/unknown", "web/brave"]), [
      "brave",
      "duckduckgo",
      "exa",
    ]);

    // 2. Multi-provider fallback: brave 429 -> exa succeeds
    const publicLookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
    const calls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("api.search.brave.com")) {
        return new Response("rate limited", { status: 429 });
      }
      if (url.includes("api.exa.ai/search")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                title: "Herdr Pocket Docs",
                url: "https://example.com/herdr",
                highlights: ["Cross-device agent manager"],
                publishedDate: "2026-12-01T00:00:00Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected url ${url}`);
    };

    const cfg = loadWebSearchConfigFromEnv({
      POCKET_WEB_SEARCH_ORDER: "web/brave,web/exa,web/duckduckgo",
      BRAVE_API_KEY: "brave-test-key-1234",
      EXA_API_KEY: "exa-test-key-5678",
    });
    const searchRes = await runWebSearch("herdr pocket", { config: cfg, fetchImpl: mockFetch, lookup: publicLookup });
    assert.equal(searchRes.provider, "exa");
    assert.equal(searchRes.tried.length, 1);
    assert.equal(searchRes.tried[0]?.provider, "brave");
    assert.equal(searchRes.hits[0]?.title, "Herdr Pocket Docs");
    assert.equal(calls.length, 2);

    // 3. DuckDuckGo HTML parsing unwraps uddg redirect safely
    const ddgHtml = `
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fguide">Pocket &amp; Guide</a>
      <a class="result__snippet">Fast &lt;local&gt; setup</a>
    `;
    const ddgHits = parseDuckDuckGoHtml(ddgHtml, 5);
    assert.equal(ddgHits.length, 1);
    assert.equal(ddgHits[0]?.url, "https://example.org/guide");
    assert.equal(ddgHits[0]?.title, "Pocket & Guide");
    assert.equal(ddgHits[0]?.snippet, "Fast <local> setup");

    // 4. SSRF blocks private SearXNG URL
    const ssrfCfg = loadWebSearchConfigFromEnv({
      POCKET_WEB_SEARCH_ORDER: "searxng",
      SEARXNG_URL: "http://127.0.0.1:8888",
    });
    await assert.rejects(
      () => runWebSearch("secret", { config: ssrfCfg, lookup: async () => [{ address: "127.0.0.1", family: 4 }] }),
      /不允许访问内网/,
    );

    // 5. Smart fetch falls back to Firecrawl when direct HTML is a thin JS shell
    const smartFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "https://example.com/spa") {
        return new Response("<html><body><div id='root'></div></body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      if (url === "https://api.firecrawl.dev/v1/scrape") {
        return new Response(JSON.stringify({ data: { markdown: "# Rendered SPA Title\nFull content here." } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected ${url}`);
    };
    const smart = await fetchWebpageSmart("https://example.com/spa", {
      config: loadWebSearchConfigFromEnv({ FIRECRAWL_API_KEY: "fc-secret-9999", POCKET_WEB_FETCH_MODE: "auto" }),
      fetchImpl: smartFetch,
      lookup: publicLookup,
    });
    assert.equal(smart.via, "firecrawl");
    assert.match(smart.content, /Rendered SPA Title/);

    // 6. executePluginTool enforces webfetch gate for web_search too
    await assert.rejects(
      () =>
        executePluginTool("web_search", { query: "test" }, {
          plugins: { ...DEFAULT_PLUGINS },
          webhooks: [],
          resolveDevice: () => "h1",
          deviceName: () => "Mac",
          callHost: async () => ({} as never),
          requireConfirm: () => null,
        }),
      /未开启/,
    );

    // 7. ConfigStore seals web search keys at rest and never leaks plaintext in view
    const { store, sealer } = makeTempStore();
    try {
      const cs = new ConfigStore(store, sealer, { targets: [], webSearch: loadWebSearchConfigFromEnv({}) });
      const savedView = cs.saveWebSearch({ keys: { brave: "super-secret-brave-8842" } }, "Mac");
      const braveRow = savedView.providers.find((p) => p.id === "brave");
      assert.equal(braveRow?.configured, true);
      assert.equal(braveRow?.hint, "8842");
      assert.equal(braveRow?.source, "override");
      // Raw SQLite setting must NOT contain plaintext secret
      const rawSetting = JSON.stringify(store.getSetting("assistant.webSearch"));
      assert.equal(rawSetting.includes("super-secret-brave-8842"), false);
      // Effective config opens sealed key
      assert.equal(cs.webSearch().effective.keys.brave, "super-secret-brave-8842");
    } finally {
      store.close();
    }
  });

  test("OpenCU built-in tools (computer_devices / computer_act) enforce actor=agent, confirm gate, and handoff stop", async () => {
    const { store } = makeTempStore();
    const rpcLog: Array<{ method: string; params: Record<string, unknown> }> = [];
    const hostDevice: Device = {
      id: "mac-1",
      name: "MacBook",
      kind: "host",
      platform: "darwin",
      online: true,
      createdAt: 1,
      lastSeenAt: Date.now(),
    };

    let round = 0;
    const llm: Llm = async (req): Promise<LlmResult> => {
      round += 1;
      if (round === 1) {
        return {
          model: "test",
          stopReason: "tool_use",
          content: [
            { type: "tool_use", id: "cu1", name: "computer_devices", input: { device: "MacBook" } },
            { type: "tool_use", id: "cu2", name: "computer_act", input: { device: "MacBook", tool: "screenshot" } },
            { type: "tool_use", id: "cu3", name: "computer_act", input: { device: "MacBook", tool: "click", args: { x: 100, y: 200 } } },
          ],
        };
      }
      const toolResults = JSON.stringify(req.messages);
      assert.match(toolResults, /尚未执行，需要你先确认/);
      assert.match(toolResults, /sessionId=cu-sess-1/);
      return {
        model: "test",
        stopReason: "end_turn",
        content: [{ type: "text", text: "截完图了，点击操作等你点个头再执行。" }],
      };
    };

    const asst = new Assistant({
      store,
      confirm: "always",
      host: {
        devices: () => [hostDevice],
        agents: () => [],
        call: (async (_to: string, method: string, params: Record<string, unknown>) => {
          rpcLog.push({ method, params });
          if (method === "cu.status") {
            return { enabled: true, installed: true, platform: "macos", arch: "arm64", supported: true, backgroundControlSupported: true, agentDesktopSupported: true, androidAdbAvailable: false, version: "0.9.2" };
          }
          if (method === "cu.devices") {
            return { host: { id: "host", kind: "host", label: "MacBook", platform: "macos", online: true, supported: true, backgroundControl: true, agentDesktop: true }, android: [] };
          }
          if (method === "cu.act") {
            assert.equal(params.actor, "agent");
            return { ok: true, sessionId: "cu-sess-1", platform: "macos", mode: "background", ownership: "agentWorking", tool: String(params.tool), content: [{ type: "text", text: "captured" }], durationMs: 12 };
          }
          throw new Error(`unexpected ${method}`);
        }) as AssistantHost["call"],
        toViewers: () => {},
        log: () => {},
      },
      llm,
      promptEpoch: 0,
      reminderTickMs: 600_000,
    });
    try {
      asst.say("截个图然后点一下按钮", { id: "v1", name: "Phone" });
      await new Promise((r) => setTimeout(r, 60));
      // Read-only screenshot ran, mutating click was held for confirmation!
      const actCalls = rpcLog.filter((c) => c.method === "cu.act");
      assert.equal(actCalls.length, 1);
      assert.equal(actCalls[0]?.params.tool, "screenshot");
    } finally {
      asst.close();
      store.close();
    }
  });
});
