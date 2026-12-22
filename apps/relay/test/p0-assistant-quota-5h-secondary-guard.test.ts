/**
 * Permanent regression test for TICK-B6-4 (Relay Assistant quotas & alerts tools):
 * Verifies that secondary/third-party 5h quota buckets (`focusTier: "secondary"`, `Claude/GPT`, `3P`,
 * `Third-Party`) at 0% remaining NEVER fire false `[订阅额度告警]` alarms in `alerts` or label
 * secondary pools as `[已耗尽/紧急告警]` in `quotas`, while genuine primary 5h exhaustion still fires!
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type {
  Device,
  HostQuotasResult,
  RpcMethod,
  RpcParams,
  RpcResult,
} from "@herdr-pocket/protocol";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { Store } from "../src/store.ts";

function makeAssistantHarness(opts: {
  now: number;
  onLlm: (req: LlmRequest) => LlmResult;
  onQuotas: () => HostQuotasResult;
}) {
  const dir = mkdtempSync(join(tmpdir(), "hp-assistant-5h-secondary-guard-"));
  const store = new Store(join(dir, "relay.db"));
  const sealer = new Sealer(join(dir, "relay.db.key"));
  const workspace = store.workspace(sealer);
  const devices: Device[] = [
    {
      id: "dev-mac",
      name: "Workstation",
      kind: "host",
      online: true,
      createdAt: opts.now - 86_400_000,
      lastSeenAt: opts.now,
      platform: "darwin",
    },
  ];
  const host: AssistantHost = {
    agents: () => [],
    devices: () => devices,
    call: async <M extends RpcMethod>(_device: string, method: M, _params: RpcParams<M>): Promise<RpcResult<M>> => {
      if (method === "host.quotas") return opts.onQuotas() as RpcResult<M>;
      return {} as RpcResult<M>;
    },
    toViewers: () => {},
    log: () => {},
    logs: () => [],
  };
  const assistant = new Assistant({
    store,
    workspace,
    host,
    llm: async (req) => opts.onLlm(req),
    confirm: "never",
    promptEpoch: 0,
    reminderTickMs: 600_000,
    now: () => opts.now,
  });

  return {
    assistant,
    cleanup: () => {
      assistant.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function runTurn(a: Assistant, text: string): Promise<void> {
  a.say(text, { id: "v1", name: "Phone" });
  await new Promise((r) => setTimeout(r, 20));
  while (a.state().busy) await new Promise((r) => setTimeout(r, 10));
}

describe("TICK-B6-4: Relay Assistant alerts & quotas tools secondary 5h bucket guard", () => {
  test("exhausted secondary 3P / Claude/GPT 5h buckets NEVER fire [订阅额度告警] when primary Gemini 5h/7d are healthy", async () => {
    const now = Date.UTC(2026, 11, 22, 11, 24, 11);
    const hourMs = 3_600_000;
    const dayMs = 24 * hourMs;
    let round = 0;
    let capturedMessages = "";

    const h = makeAssistantHarness({
      now,
      onLlm: (req) => {
        round += 1;
        if (round === 1) {
          return {
            stopReason: "tool_use",
            model: "test-model",
            content: [
              { type: "tool_use", id: "t-alerts", name: "alerts", input: { include_quotas: true } },
              { type: "tool_use", id: "t-quotas", name: "quotas", input: {} },
            ],
          };
        }
        capturedMessages = JSON.stringify(req.messages);
        return {
          stopReason: "end_turn",
          model: "test-model",
          content: [{ type: "text", text: "目前主额度正常，无告警。" }],
        };
      },
      onQuotas: () => ({
        updatedAt: now,
        sources: ["agy"],
        accounts: [
          {
            id: "acc-agy",
            provider: "google",
            source: "agy",
            account: "al***@example.com",
            plan: "Google AI Ultra",
            status: "ok",
            quotaCount: 2,
          },
        ],
        quotas: [
          {
            provider: "google",
            source: "agy",
            originProvider: "antigravity",
            focusTier: "primary",
            account: "al***@example.com",
            label: "5h · Gemini",
            usedPct: 3,
            windowMinutes: 300,
            resetAt: now + 4 * hourMs,
          },
          {
            provider: "google",
            source: "agy",
            originProvider: "antigravity",
            focusTier: "primary",
            account: "al***@example.com",
            label: "7d · Gemini",
            usedPct: 1,
            windowMinutes: 10_080,
            resetAt: now + 6 * dayMs,
          },
          {
            provider: "claude",
            source: "agy",
            originProvider: "antigravity",
            focusTier: "secondary",
            account: "al***@example.com",
            label: "5h · Claude/GPT",
            usedPct: 100,
            windowMinutes: 300,
            resetAt: now + 4 * hourMs,
          },
          {
            provider: "google",
            source: "agy",
            account: "al***@example.com",
            label: "5h · Third-Party",
            usedPct: 100,
            windowMinutes: 300,
            resetAt: now + 4 * hourMs,
          },
        ],
      }),
    });

    try {
      await runTurn(h.assistant, "现在有什么告警？帮我看下订阅额度。");
      assert.match(capturedMessages, /当前无告警/, "alerts tool must return clean all-clear when only secondary 3P buckets are at 0%");
      assert.doesNotMatch(capturedMessages, /订阅额度告警/, "secondary 3P 0% must NEVER emit [订阅额度告警]");
      assert.doesNotMatch(capturedMessages, /已耗尽\/紧急告警/, "secondary 3P 0% must NEVER be tagged [已耗尽/紧急告警]");
      assert.match(capturedMessages, /5h · Gemini：剩余 97%/);
      assert.match(capturedMessages, /\[次要模型池\]/, "quotas report must clearly label secondary pools as [次要模型池]");
    } finally {
      h.cleanup();
    }
  });

  test("genuine primary Gemini 5h exhaustion (0% with future resetAt) STILL fires [订阅额度告警]", async () => {
    const now = Date.UTC(2026, 11, 22, 11, 24, 11);
    const hourMs = 3_600_000;
    let round = 0;
    let capturedMessages = "";

    const h = makeAssistantHarness({
      now,
      onLlm: (req) => {
        round += 1;
        if (round === 1) {
          return {
            stopReason: "tool_use",
            model: "test-model",
            content: [
              { type: "tool_use", id: "t-alerts-real", name: "alerts", input: { include_quotas: true } },
            ],
          };
        }
        capturedMessages = JSON.stringify(req.messages);
        return {
          stopReason: "end_turn",
          model: "test-model",
          content: [{ type: "text", text: "检测到 Gemini 5h 主额度已耗尽。" }],
        };
      },
      onQuotas: () => ({
        updatedAt: now,
        sources: ["agy"],
        accounts: [
          {
            id: "acc-agy",
            provider: "google",
            source: "agy",
            account: "al***@example.com",
            plan: "Google AI Ultra",
            status: "ok",
            quotaCount: 1,
          },
        ],
        quotas: [
          {
            provider: "google",
            source: "agy",
            originProvider: "antigravity",
            focusTier: "primary",
            account: "al***@example.com",
            label: "5h · Gemini",
            usedPct: 100,
            windowMinutes: 300,
            resetAt: now + 2 * hourMs,
          },
        ],
      }),
    });

    try {
      await runTurn(h.assistant, "帮我看下有什么告警");
      assert.match(capturedMessages, /订阅额度告警（1）/, "genuine primary 5h exhaustion must fire alert");
      assert.match(capturedMessages, /5h · Gemini：剩余 0%（已用 100%）\[已耗尽\/紧急告警\]/);
    } finally {
      h.cleanup();
    }
  });

  test("stale post-reset 0% primary bar (resetAt <= now) emits ZERO [订阅额度告警] in alerts AND ZERO [已耗尽/紧急告警] in quotas", async () => {
    const now = Date.UTC(2026, 11, 22, 11, 24, 11);
    let round = 0;
    let capturedMessages = "";

    const h = makeAssistantHarness({
      now,
      onLlm: (req) => {
        round += 1;
        if (round === 1) {
          return {
            stopReason: "tool_use",
            model: "test-model",
            content: [
              { type: "tool_use", id: "t-alerts-stale", name: "alerts", input: { include_quotas: true } },
              { type: "tool_use", id: "t-quotas-stale", name: "quotas", input: {} },
            ],
          };
        }
        capturedMessages = JSON.stringify(req.messages);
        return {
          stopReason: "end_turn",
          model: "test-model",
          content: [{ type: "text", text: "已过重置时间的缓存旧值未触发误报。" }],
        };
      },
      onQuotas: () => ({
        updatedAt: now - 600_000,
        sources: ["agy"],
        accounts: [
          {
            id: "acc-agy",
            provider: "google",
            source: "agy",
            account: "al***@example.com",
            plan: "Google AI Ultra",
            status: "ok",
            quotaCount: 1,
          },
        ],
        quotas: [
          {
            provider: "google",
            source: "agy",
            originProvider: "antigravity",
            focusTier: "primary",
            account: "al***@example.com",
            label: "5h · Gemini",
            usedPct: 100,
            windowMinutes: 300,
            resetAt: now - 120_000,
          },
        ],
      }),
    });

    try {
      await runTurn(h.assistant, "查一下告警和额度");
      assert.match(capturedMessages, /当前无告警/, "stale post-reset 0% bar must not fire alerts");
      assert.doesNotMatch(capturedMessages, /订阅额度告警/, "stale post-reset 0% bar must not emit [订阅额度告警]");
      assert.doesNotMatch(capturedMessages, /已耗尽\/紧急告警/, "formatQuotasReport must NOT slap [已耗尽/紧急告警] onto post-reset stale bar");
      assert.match(capturedMessages, /\[缓存旧值\]/, "formatQuotasReport marks post-reset stale bar honestly as [缓存旧值]");
    } finally {
      h.cleanup();
    }
  });
});
