import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import type { Agent, AssistantItem, Device } from "@herdr-pocket/protocol";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import type { Llm, LlmResult } from "../src/assistant/llm.ts";
import { SideAssistant } from "../src/assistant/sideAssistant.ts";
import { Store } from "../src/store.ts";

const RELAY_ROOT = resolve(import.meta.dirname, "..");

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("v0.3.40 Track A & C — SideAssistant duplicate wake prevention & multi-round streaming draft continuity", () => {
  test("Assistant.emit notices wired through SideAssistant never emit a duplicate 从助理唤醒 card while still recording episodic memories (300-run PBT)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pocket-side-dedup-"));
    try {
      const store = new Store(join(dir, "relay.db"));
      const now = Date.now();
      const devices: Device[] = [
        { id: "d1", name: "Mac R", kind: "host", platform: "darwin", online: true, createdAt: now, lastSeenAt: now },
      ];
      const agents: Agent[] = [
        {
          key: "d1/hc:t1",
          deviceId: "d1",
          source: "hc",
          localId: "t1",
          harness: "claude-code",
          title: "订阅飞书消息并自动处理",
          status: "blocked",
          isShell: false,
          updatedAt: now,
        },
      ];
      const host: AssistantHost = {
        devices: () => devices,
        agents: () => agents,
        toViewers: () => {},
        log: () => {},
        call: (async () => ({})) as AssistantHost["call"],
      };

      const sideLlm: Llm = async () => ({
        model: "test-side",
        stopReason: "end_turn",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              memories: [
                {
                  action: "upsert",
                  fact: "CodeBuddy 想清理一批模型和临时文件",
                  evidence: "CodeBuddy 想清理一批模型和临时文件，正等你批准",
                  eventIndex: 0,
                },
              ],
              calendarActions: [],
              wakeMain: {
                eventIndex: 0,
                topic: "高风险清理操作待批准",
                reason: "磁盘空间不足，等待审批",
                prompt: "请审核并批准或拒绝这批高风险删除操作",
                urgency: "high",
              },
            }),
          },
        ],
      });

      const assistant = new Assistant({ store, host, llm: sideLlm, reminderTickMs: 600_000 });
      const side = new SideAssistant({
        llm: sideLlm,
        memoryMesh: store.memoryMesh(),
        debounceMs: 0,
        onWakeMain: (wake) => {
          assistant.emitSideWakeNotice({
            topic: wake.topic,
            reason: wake.reason,
            urgency: wake.urgency,
            body: wake.prompt,
          });
          return true;
        },
      });

      assistant.setSideAssistantHook((ev) => {
        const anyEv = ev as Record<string, unknown>;
        void side.enqueue({
          sourceKind: ev.sourceKind,
          speaker: ev.speaker,
          text: ev.userText,
          dedupKey: ev.dedupKey || `notice:${Date.now()}`,
          ...(ev.urgent ? { urgent: true, important: true } : {}),
          ...(anyEv.alreadySurfaced === true ? { alreadySurfaced: true } : {}),
          ...(ev.sourceAgentKey ? { sourceAgentKey: ev.sourceAgentKey } : {}),
          ...(ev.sourceTaskId ? { sourceTaskId: ev.sourceTaskId } : {}),
        } as Parameters<SideAssistant["enqueue"]>[0]);
      });

      await assistant["emit"]({
        kind: "blocked",
        verdict: "decide",
        title: "订阅飞书消息并自 · 等你",
        body: "CodeBuddy 想清理一批模型和临时文件，正等你批准",
        agent: "d1/hc:t1",
      });
      await side.flush();

      const notices = assistant.state().items.filter((it) => it.role === "notice");
      assert.equal(
        notices.length,
        1,
        `expected exactly 1 surfaced notice card, got ${notices.length}: ${notices.map((n) => n.notice?.title).join(" | ")}`,
      );
      assert.ok(
        !notices.some((n) => n.notice?.title?.startsWith("从助理唤醒")),
        "already-surfaced Assistant.emit notice must NEVER spawn a second 从助理唤醒 duplicate card",
      );
      const mems = store.memoryMesh().list().nodes;
      assert.ok(
        mems.some((m) => m.fact.includes("CodeBuddy 想清理一批模型和临时文件")),
        "episodic observation memory must still be recorded by SideAssistant",
      );

      // Standalone SideAssistant contract (without alreadySurfaced: true) MUST remain preserved!
      let standaloneWoke = 0;
      const standaloneSide = new SideAssistant({
        llm: sideLlm,
        memoryMesh: store.memoryMesh(),
        debounceMs: 0,
        onWakeMain: () => {
          standaloneWoke += 1;
          return true;
        },
      });
      await standaloneSide.enqueue({
        sourceKind: "agent_notice",
        speaker: "agent",
        dedupKey: "standalone-1",
        text: "CodeBuddy 想清理一批模型和临时文件，正等你批准",
        requiresDecision: true,
        important: true,
      });
      await standaloneSide.flush();
      assert.equal(standaloneWoke, 1, "standalone SideAssistant without alreadySurfaced must preserve wakeMain contract");

      // 300-run PBT over arbitrary priority/urgent/requiresDecision/important combinations
      const rng = createMulberry32(0x0340_ded0);
      for (let run = 0; run < 300; run += 1) {
        const alreadySurfaced = rng() < 0.5;
        const p0 = rng() < 0.5;
        const requiresDecision = rng() < 0.5;
        const important = rng() < 0.5;
        let wokeCount = 0;
        const s = new SideAssistant({
          llm: sideLlm,
          memoryMesh: store.memoryMesh(),
          debounceMs: 0,
          onWakeMain: () => {
            wokeCount += 1;
            return true;
          },
        });
        await s.enqueue({
          sourceKind: "agent_notice",
          speaker: "system",
          dedupKey: `pbt-${run}`,
          text: `测试事件 ${run}：CodeBuddy 想清理一批模型和临时文件，正等你批准`,
          ...(p0 ? { priority: "p0" as const } : {}),
          ...(requiresDecision ? { requiresDecision: true } : {}),
          ...(important ? { important: true } : {}),
          ...(alreadySurfaced ? { alreadySurfaced: true } : {}),
        } as Parameters<SideAssistant["enqueue"]>[0]);
        await s.flush();
        if (alreadySurfaced) {
          assert.equal(wokeCount, 0, `PBT run=${run}: alreadySurfaced=true must NEVER wake main assistant even on p0`);
        }
        await s.close();
      }

      await standaloneSide.close();
      await side.close();
      assistant.close();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("server.ts forwards alreadySurfaced to SideAssistant.enqueue", () => {
    const serverSrc = readFileSync(resolve(RELAY_ROOT, "src/server.ts"), "utf8");
    assert.match(serverSrc, /alreadySurfaced/, "server.ts wireSideAssistant must forward alreadySurfaced flag");
  });

  test("multi-round tool loop preserves streaming: true on every intermediate draft frame", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pocket-stream-draft-"));
    try {
      const store = new Store(join(dir, "a.db"));
      const now = Date.now();
      const devices: Device[] = [
        { id: "d1", name: "Mac R", kind: "host", platform: "darwin", online: true, createdAt: now, lastSeenAt: now },
      ];
      const agents: Agent[] = [
        {
          key: "d1/hc:t1",
          deviceId: "d1",
          source: "hc",
          localId: "t1",
          harness: "claude-code",
          title: "测试会话",
          status: "idle",
          isShell: false,
          updatedAt: now,
          sessionKey: "claude:t1",
        },
      ];
      const streamedDraftItems: Array<{ text: string; streaming?: boolean; stepsLen: number }> = [];
      const host: AssistantHost = {
        devices: () => devices,
        agents: () => agents,
        toViewers: (frame: unknown) => {
          const f = frame as { type?: string; item?: AssistantItem };
          if (f.type === "assistant_item" && f.item?.role === "assistant") {
            streamedDraftItems.push({
              text: f.item.text,
              streaming: f.item.streaming,
              stepsLen: f.item.steps?.length ?? 0,
            });
          }
        },
        log: () => {},
        call: (async (_device: string, method: string) => {
          if (method === "session.events") return { sessionKey: "claude:t1", more: false, events: [] };
          if (method === "terminal.read") return { text: "ready\n> " };
          return { ok: true };
        }) as AssistantHost["call"],
      };

      let round = 0;
      const llm: Llm = async (): Promise<LlmResult> => {
        round += 1;
        if (round <= 2) {
          return {
            model: "test",
            stopReason: "tool_use",
            content: [{ type: "tool_use", id: `call-${round}`, name: "read_agent", input: { agent: "d1/hc:t1" } }],
          };
        }
        return {
          model: "test",
          stopReason: "end_turn",
          content: [{ type: "text", text: "已经检查完毕。" }],
        };
      };

      const assistant = new Assistant({ store, host, llm, confirm: "never", promptEpoch: 0 });
      assistant.say("帮我看看测试会话");
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !streamedDraftItems.some((d) => d.text.includes("已经检查完毕"))) {
        await new Promise((r) => setTimeout(r, 15));
      }

      const intermediateWithSteps = streamedDraftItems.filter((d) => d.stepsLen > 0 && d.text === "");
      assert.ok(intermediateWithSteps.length > 0, "expected intermediate tool-loop draft frames");
      for (const frame of intermediateWithSteps) {
        assert.equal(
          frame.streaming,
          true,
          "every intermediate tool-loop draft frame must carry streaming: true so UI never unmounts thinking state",
        );
      }

      assistant.close();
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
