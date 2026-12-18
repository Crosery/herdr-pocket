import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Device, RpcMethod, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import type { Llm, LlmResult } from "../src/assistant/llm.ts";
import { Store } from "../src/store.ts";

describe("Assistant multi-task non-preemption and isolated browser space pinning", () => {
  test("scheduled calendar task waits for active foreground browser turn, allocates isolated background browser space, and auto-finishes temporary space without hijacking foreground space", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-multitask-iso-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);
    let asst: Assistant | undefined;

    try {
      const hostDevice: Device = {
        id: "host-mac",
        name: "MacBook",
        kind: "host",
        online: true,
        createdAt: 1,
        lastSeenAt: Date.now(),
      };

      const dueMs = Date.parse("2026-12-18T09:42:00+08:00");
      const nowMs = dueMs;
      workspace.upsertTask({
        id: "cal-morning-brief",
        title: "晨报：刷热帖",
        goal: "用浏览器查看热帖",
        dateKey: "2026-12-18",
        scheduledTime: "09:42",
        triggerAt: dueMs,
        triggerAssistant: true,
        status: "todo",
        priority: "p1",
        source: "manual",
        createdAt: dueMs - 60_000,
        updatedAt: dueMs - 60_000,
      });

      const browserCalls: Array<Record<string, unknown>> = [];
      let releaseFgSecondStep!: () => void;
      const fgSecondStepGate = new Promise<void>((resolve) => {
        releaseFgSecondStep = resolve;
      });
      let fgOpenedSpace = false;
      let calStartedWhileFgBusy = false;

      let fgRound = 0;
      let calRound = 0;

      const llm: Llm = async (req): Promise<LlmResult> => {
        const isCalendar = req.messages.some((m) => String(m.content).includes("[日历定时任务触发]"));

        if (isCalendar) {
          if (asst?.state().busy) {
            calStartedWhileFgBusy = true;
          }
          calRound += 1;
          if (calRound === 1) {
            return {
              model: "test-model",
              stopReason: "tool_use",
              content: [
                {
                  type: "tool_use",
                  id: "cal_b1",
                  name: "browser_act",
                  input: { op: "open", url: "about:blank#morning-feed" },
                },
              ],
            };
          }
          if (calRound === 2) {
            return {
              model: "test-model",
              stopReason: "tool_use",
              content: [
                {
                  type: "tool_use",
                  id: "cal_b2",
                  name: "browser_act",
                  input: { op: "snapshot" },
                },
              ],
            };
          }
          return {
            model: "test-model",
            stopReason: "end_turn",
            content: [{ type: "text", text: "今日热帖巡检已完成，整理了三条多智能体编排动态。" }],
          };
        }

        fgRound += 1;
        if (fgRound === 1) {
          return {
            model: "test-model",
            stopReason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: "fg_b1",
                name: "browser_act",
                input: { op: "open", url: "about:blank#cloud-game" },
              },
            ],
          };
        }
        if (fgRound === 2) {
          await fgSecondStepGate;
          return {
            model: "test-model",
            stopReason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: "fg_b2",
                name: "browser_act",
                input: { op: "press", key: "w" },
              },
            ],
          };
        }
        return {
          model: "test-model",
          stopReason: "end_turn",
          content: [{ type: "text", text: "已经帮你在云游戏里推进过桥了。" }],
        };
      };

      asst = new Assistant({
        store,
        workspace,
        llm,
        now: () => nowMs,
        reminderTickMs: 600_000,
        host: {
          devices: () => [hostDevice],
          agents: () => [],
          toViewers: () => {},
          log: () => {},
          call: async <M extends RpcMethod>(
            _deviceId: string,
            method: M,
            params: RpcParams<M>,
          ): Promise<RpcResult<M>> => {
            if (method !== "browser.act") {
              throw new Error(`unexpected rpc ${method}`);
            }
            const p = params as unknown as Record<string, unknown>;
            browserCalls.push({ ...p });
            const isBg = p.background === true || p.explicitCreate === true;
            const spaceId = (typeof p.spaceId === "string" && p.spaceId) || (isBg ? "sp-cal-bg" : "sp-fg-game");
            if (spaceId === "sp-fg-game" && p.op === "open") {
              fgOpenedSpace = true;
            }
            return {
              ok: true,
              spaceId,
              page: "p1",
              ownership: p.op === "finish" ? "user" : "agentWorking",
              url: typeof p.url === "string" ? p.url : "about:blank",
              title: "Demo",
              snapshot: "[Readable Content] ok",
            } as unknown as RpcResult<M>;
          },
        },
      });
      asst.updateSettings({ confirm: "never", plugins: { browser: true } }, "owner");

      // 1. Start foreground cloud-game browser turn
      asst.say("帮我在浏览器里玩《蓝色星原》继续往前走", { id: "v1", name: "Mac" });
      for (let i = 0; i < 40 && !fgOpenedSpace; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(fgOpenedSpace, true, "Foreground turn must open sp-fg-game first");
      assert.equal(asst.state().busy, true, "Foreground turn must still be active/busy");

      // 2. Fire due calendar task WHILE foreground turn is busy!
      const calJobs = asst.tickCalendarTasks();
      assert.equal(calJobs.length, 1);

      await new Promise((r) => setTimeout(r, 30));
      assert.equal(calStartedWhileFgBusy, false, "Calendar LLM must yield until active foreground turn finishes");

      // 3. Release foreground turn step 2 and wait for both foreground and calendar jobs to finish
      releaseFgSecondStep();
      await (asst as unknown as { chain: Promise<unknown> }).chain;
      await Promise.all(calJobs);

      assert.equal(calStartedWhileFgBusy, false, "Calendar LLM must never run while foreground turn was busy");

      const fgPress = browserCalls.find((c) => c.op === "press");
      assert.ok(fgPress, "foreground press call must execute");
      assert.equal(fgPress.spaceId, "sp-fg-game", "Foreground turn must stay pinned to its own sp-fg-game");

      const calOpen = browserCalls.find((c) => c.op === "open" && c.url === "about:blank#morning-feed");
      assert.ok(calOpen, "calendar open call must execute");
      assert.equal(calOpen.explicitCreate, true, "Background calendar browser_act(open) must set explicitCreate=true");
      assert.equal(calOpen.background, true, "Background calendar browser_act(open) must set background=true");

      const calSnap = browserCalls.find((c) => c.op === "snapshot");
      assert.ok(calSnap, "calendar snapshot call must execute");
      assert.equal(calSnap.spaceId, "sp-cal-bg", "Background calendar follow-up ops must stay pinned to sp-cal-bg");

      const calFinish = browserCalls.find((c) => c.op === "finish" && c.spaceId === "sp-cal-bg");
      assert.ok(calFinish, "Temporary background calendar browser space must auto-finish on completion");
    } finally {
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("scheduled calendar task rejects unpinned non-open browser_act while user-launched detached goal preserves phase='resting' on agentHandoff", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-multitask-handoff-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);
    let asst: Assistant | undefined;

    try {
      const hostDevice: Device = {
        id: "host-mac",
        name: "MacBook",
        kind: "host",
        online: true,
        createdAt: 1,
        lastSeenAt: Date.now(),
      };
      const dueMs = Date.parse("2026-12-18T10:15:00+08:00");
      workspace.upsertTask({
        id: "cal-unpinned-snap",
        title: "巡检未开页防护",
        goal: "测试未 open 直接 snapshot 不会误触前台",
        dateKey: "2026-12-18",
        scheduledTime: "10:15",
        triggerAt: dueMs,
        triggerAssistant: true,
        status: "todo",
        priority: "p2",
        source: "manual",
        createdAt: dueMs - 60_000,
        updatedAt: dueMs - 60_000,
      });

      let calCalls = 0;
      let bgCalls = 0;
      let hostBrowserCalls = 0;
      let sawIsolationHint = false;

      const llm: Llm = async (req): Promise<LlmResult> => {
        const isCalendar = req.messages.some((m) => String(m.content).includes("[日历定时任务触发]"));
        if (isCalendar) {
          calCalls += 1;
          if (calCalls === 1) {
            return {
              model: "test-model",
              stopReason: "tool_use",
              content: [{ type: "tool_use", id: "c_snap", name: "browser_act", input: { op: "snapshot" } }],
            };
          }
          const last = req.messages.at(-1);
          const serialized = JSON.stringify(last?.content ?? "");
          if (serialized.includes("尚未打开专属浏览器空间")) {
            sawIsolationHint = true;
          }
          return {
            model: "test-model",
            stopReason: "end_turn",
            content: [{ type: "text", text: "已确认未误触前台空间。" }],
          };
        }

        bgCalls += 1;
        if (bgCalls === 1) {
          return {
            model: "test-model",
            stopReason: "tool_use",
            content: [{ type: "tool_use", id: "bg_click", name: "browser_act", input: { op: "click", target: "@e1" } }],
          };
        }
        return {
          model: "test-model",
          stopReason: "end_turn",
          content: [{ type: "text", text: "页面需要扫码登录，等你完成后告诉我。" }],
        };
      };

      asst = new Assistant({
        store,
        workspace,
        llm,
        now: () => dueMs,
        reminderTickMs: 600_000,
        host: {
          devices: () => [hostDevice],
          agents: () => [],
          toViewers: () => {},
          log: () => {},
          call: async <M extends RpcMethod>(_d: string, method: M): Promise<RpcResult<M>> => {
            if (method === "browser.act") {
              hostBrowserCalls += 1;
              return {
                ok: false,
                spaceId: "ai-login",
                page: "p1",
                ownership: "agentHandoff",
                handoffReason: "需要扫码登录",
              } as unknown as RpcResult<M>;
            }
            return {} as unknown as RpcResult<M>;
          },
        },
      });
      asst.updateSettings({ confirm: "never", plugins: { browser: true } }, "owner");

      // 1. Autonomous scheduled calendar task MUST NOT reach host browser.act without op='open'
      await Promise.all(asst.tickCalendarTasks());
      assert.equal(sawIsolationHint, true, "Scheduled calendar task must receive isolated space open guard");
      assert.equal(hostBrowserCalls, 0, "Host browser.act must not be called for unpinned calendar non-open op");

      // 2. User-launched detached background goal hitting agentHandoff MUST preserve phase='resting'
      asst.say("后台帮我处理页面登录检查");
      let goalPhase = "active";
      for (let i = 0; i < 40; i += 1) {
        const g = asst.getBackgroundGoals()[0];
        if (g && g.phase !== "active") {
          goalPhase = g.phase;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(hostBrowserCalls, 1, "User-launched background goal must reach host browser.act");
      assert.equal(goalPhase, "resting", "Handoff-paused background goal must enter phase='resting'");
    } finally {
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("PBT (300 clock-skew cases ±1y): Store.putNotice retains notices relative to logical timestamp rather than wall-clock Date.now()", () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-notice-clockskew-"));
    const store = new Store(join(dir, "relay.db"));
    try {
      let seed = 0x51f15e;
      const nextRand = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 0x100000000;
      };
      const yearMs = 365 * 86_400_000;
      const baseNow = Date.now();
      for (let i = 0; i < 300; i += 1) {
        const skew = Math.round((nextRand() * 2 - 1) * yearMs);
        const logicalNow = baseNow + skew;
        const id = `n-${i}`;
        store.putNotice(id, logicalNow - 4 * 60_000, { id, ts: logicalNow - 4 * 60_000, title: `t-${i}` });
        const found = store.noticesSince<{ id: string }>(logicalNow - 30 * 60_000, 20);
        assert.equal(
          found.some((n) => n.id === id),
          true,
          `putNotice must never prematurely prune recent logical notice under clock skew=${skew}ms`,
        );
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
