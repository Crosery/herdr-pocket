import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { RpcMethod, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import { createAcpBackedLlm } from "../src/assistant/acpLlmBridge.ts";
import { Assistant, formatUserFacingAssistantError } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import {
  isTransportFailureError,
  makeLlm,
  normalizeTransportBaseUrl,
  TRANSPORT_COOLDOWN_MS,
  type LlmTarget,
} from "../src/assistant/llm.ts";
import { Store } from "../src/store.ts";

async function reserveClosedLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("no port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function startHealthyOpenAiServer(): Promise<{ baseUrl: string; hits: string[]; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const hits: string[] = [];
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        let model = "";
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model?: string };
          model = String(parsed.model ?? "");
        } catch {}
        hits.push(`${req.url ?? ""}:${model}`);
        if (model === "missing-404") {
          res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "model_not_found" } }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `ok:${model}` }, finish_reason: "stop" }] })}\n\n`);
        res.end("data: [DONE]\n\n");
      });
    });
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("no port")));
        return;
      }
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        hits,
        close: () =>
          new Promise<void>((done) => {
            srv.closeAllConnections?.();
            srv.close(() => done());
          }),
      });
    });
  });
}

describe("Track 10 P0-2: makeLlm transport-layer circuit breaker by normalized baseUrl", () => {
  test("normalizeTransportBaseUrl canonicalizes trailing slashes and host casing; isTransportFailureError ignores aborts and HTTP errors", () => {
    assert.equal(TRANSPORT_COOLDOWN_MS, 60_000);
    assert.equal(
      normalizeTransportBaseUrl("https://GW.Example.COM/v1/"),
      normalizeTransportBaseUrl("https://gw.example.com/"),
    );
    assert.equal(normalizeTransportBaseUrl("https://GW.Example.COM:8443/v1/"), "https://gw.example.com:8443");
    assert.equal(isTransportFailureError(new TypeError("fetch failed"), false), true);
    assert.equal(
      isTransportFailureError(Object.assign(new Error("request error"), { cause: { code: "ECONNREFUSED" } }), false),
      true,
    );
    assert.equal(isTransportFailureError(new TypeError("fetch failed"), true), false, "caller abort must not trip breaker");
    assert.equal(isTransportFailureError(new Error("HTTP 404 model_not_found"), false), false);
    assert.equal(isTransportFailureError(new Error("HTTP 429 rate limit exceeded"), false), false);
  });

  test("9 models sharing one dead baseUrl perform ONLY 1 real fetch per turn (8 skipped in 0ms) and at most 1 probe when all cooled", async (t) => {
    const deadPort = await reserveClosedLoopbackPort();
    let now = 1_000_000;
    const origFetch = globalThis.fetch;
    const fetchedUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchedUrls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      return origFetch(input, init);
    }) as typeof fetch;
    t.after(() => {
      globalThis.fetch = origFetch;
    });

    const targets: LlmTarget[] = Array.from({ length: 9 }, (_, i) => ({
      provider: `custom-${i + 1}`,
      protocol: "openai",
      // Mix trailing slash & host casing to verify normalized baseUrl grouping
      baseUrl: i % 2 === 0 ? `http://127.0.0.1:${deadPort}/v1` : `http://127.0.0.1:${deadPort}/v1/`,
      apiKey: "sk-test",
      model: `custom-model-${i + 1}`,
    }));
    const logs: string[] = [];
    const llm = makeLlm({
      targets,
      now: () => now,
      transportCooldownMs: TRANSPORT_COOLDOWN_MS,
      log: (m) => logs.push(m),
    });

    // Turn 1: all 9 active -> model #1 fails with real ECONNREFUSED -> models #2..#9 skipped immediately!
    await assert.rejects(() => llm({ system: "s", messages: [{ role: "user", content: "你好啊" }], tools: [] }));
    assert.equal(fetchedUrls.length, 1, "must perform only 1 real fetch across 9 models sharing one dead baseUrl");
    assert.ok(logs.some((l) => l.includes("transport cooldown 60s")), "must log transport cooldown");

    // Turn 2 (within 60s, ALL targets cooled): must probe that dead baseUrl at most ONCE (never 9 times)
    now += 10_000;
    await assert.rejects(() => llm({ system: "s", messages: [{ role: "user", content: "再试" }], tools: [] }));
    assert.equal(fetchedUrls.length, 2, "all-cooled turn must probe dead baseUrl at most 1 time, never 9");

    // Turn 3 (after 60s expiry): still only 1 fetch across all 9 models when gateway stays down
    now += TRANSPORT_COOLDOWN_MS + 1;
    await assert.rejects(() => llm({ system: "s", messages: [{ role: "user", content: "过期后" }], tools: [] }));
    assert.equal(fetchedUrls.length, 3, "expired cooldown must still circuit-break remaining 8 sibling models in 0ms");
  });

  test("dead baseA skips remaining siblings and fails over to healthy baseB; Turn 2 skips dead baseA completely; 404 on healthy baseB never trips transport breaker", async (t) => {
    const deadPort = await reserveClosedLoopbackPort();
    const healthy = await startHealthyOpenAiServer();
    t.after(async () => {
      await healthy.close();
    });

    let now = 2_000_000;
    const origFetch = globalThis.fetch;
    const deadFetches: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`:${deadPort}/`)) deadFetches.push(url);
      return origFetch(input, init);
    }) as typeof fetch;
    t.after(() => {
      globalThis.fetch = origFetch;
    });

    const targets: LlmTarget[] = [
      ...Array.from({ length: 5 }, (_, i) => ({
        provider: `dead-${i + 1}`,
        protocol: "openai" as const,
        baseUrl: `http://127.0.0.1:${deadPort}/v1`,
        apiKey: "sk-dead",
        model: `dead-m${i + 1}`,
      })),
      {
        provider: "healthy-404",
        protocol: "openai",
        baseUrl: healthy.baseUrl,
        apiKey: "sk-ok",
        model: "missing-404",
      },
      {
        provider: "healthy-ok",
        protocol: "openai",
        baseUrl: healthy.baseUrl,
        apiKey: "sk-ok",
        model: "good-model",
      },
    ];
    const llm = makeLlm({ targets, now: () => now, transportCooldownMs: TRANSPORT_COOLDOWN_MS });

    // Turn 1: hits deadPort ONCE (skips 4 siblings), hits healthy missing-404 (404 does NOT trip baseB breaker!), succeeds on good-model
    const r1 = await llm({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [] });
    assert.equal(deadFetches.length, 1);
    assert.deepEqual(r1.content, [{ type: "text", text: "ok:good-model" }]);
    assert.equal(r1.failover?.reason, "主模型网络不可达");
    assert.deepEqual(healthy.hits, ["/v1/chat/completions:missing-404", "/v1/chat/completions:good-model"]);

    // Turn 2 (within 60s): skips ALL 5 dead baseA models (0 fetches!) AND skips 404-cooled model -> straight to good-model
    now += 5_000;
    const r2 = await llm({ system: "s", messages: [{ role: "user", content: "hi2" }], tools: [] });
    assert.equal(deadFetches.length, 1, "Turn 2 within transport cooldown must NOT hit dead baseA when healthy baseB is active");
    assert.deepEqual(r2.content, [{ type: "text", text: "ok:good-model" }]);
    assert.deepEqual(healthy.hits, [
      "/v1/chat/completions:missing-404",
      "/v1/chat/completions:good-model",
      "/v1/chat/completions:good-model",
    ]);
  });

  test("caller AbortController cancellation never trips baseUrl transport cooldown", async (t) => {
    const healthy = await startHealthyOpenAiServer();
    t.after(async () => {
      await healthy.close();
    });
    let now = 3_000_000;
    const ac = new AbortController();
    ac.abort();
    const llm = makeLlm({
      targets: [
        { provider: "p1", protocol: "openai", baseUrl: healthy.baseUrl, apiKey: "k", model: "m1" },
        { provider: "p2", protocol: "openai", baseUrl: healthy.baseUrl, apiKey: "k", model: "m2" },
      ],
      now: () => now,
      transportCooldownMs: TRANSPORT_COOLDOWN_MS,
    });
    await assert.rejects(() => llm({ system: "s", messages: [{ role: "user", content: "x" }], tools: [], signal: ac.signal }));
    // Next un-aborted turn immediately uses primary m1
    const r = await llm({ system: "s", messages: [{ role: "user", content: "y" }], tools: [] });
    assert.deepEqual(r.content, [{ type: "text", text: "ok:m1" }]);
  });
});

describe("Track 10 P0-3: acpLlmBridge immediate busy handoff, dual-cause diagnostics & formatUserFacingAssistantError spacing", () => {
  test("acpLlmBridge emits onBusy strictly BEFORE fallbackLlm runs, preserves ACP timeout + fetch failed causes, and clears stateful session", async () => {
    const events: string[] = [];
    const clearedSessions: string[] = [];
    let consumedReset = false;

    const llm = createAcpBackedLlm({
      sessionKey: "assistant:main",
      timeoutMs: 30_000,
      getAcpConfig: () => ({ harness: "omp", model: "gemini-4-hydrogen", fallbackToModel: true }),
      resolveHostDevice: () => ({ id: "mac-1", name: "My Mac", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 }),
      callAcpPrompt: async (_deviceId, params) => {
        events.push(`acp.prompt:clearCooldown=${String(params.clearCooldown === true)}`);
        return {
          ok: false,
          text: "",
          reason: "first_token_timeout",
          error: "first_token_timeout",
          fallbackToModelMode: true,
        };
      },
      clearStatefulSession: (deviceId, sk, harness) => {
        clearedSessions.push(`${deviceId}:${sk}:${harness}`);
      },
      consumeClearCooldown: () => {
        if (consumedReset) return false;
        consumedReset = true;
        return true;
      },
      onBusy: (label) => {
        events.push(`busy:${label}`);
      },
      fallbackLlm: async () => {
        events.push("fallbackLlm:start");
        throw new TypeError("fetch failed");
      },
    });

    let caught: unknown;
    try {
      await llm({ system: "sys", messages: [{ role: "user", content: "你好啊" }], tools: [] });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof Error, "must reject when both ACP and fallback fail");
    assert.ok(clearedSessions.includes("mac-1:assistant:main:omp"), "must clear Relay stateful session on first_token_timeout");

    const handoffIdx = events.findIndex((e) => e === "busy:本地智能体响应较慢，正在切换备用模型…");
    const fallbackStartIdx = events.indexOf("fallbackLlm:start");
    assert.ok(handoffIdx >= 0, `expected immediate busy handoff label, got: ${JSON.stringify(events)}`);
    assert.ok(handoffIdx < fallbackStartIdx, "onBusy handoff must fire strictly BEFORE fallbackLlm starts");
    assert.ok(events.includes("acp.prompt:clearCooldown=true"), "must forward clearCooldown=true once");

    const formatted = formatUserFacingAssistantError(caught, { executionMode: "acp", harness: "omp" });
    assert.match(formatted, /电脑智能体 omp 响应超时/);
    assert.match(formatted, /备用 API 模型.*网络连接失败/);
    assert.equal(formatted.includes("omp本轮"), false);
  });

  test("formatUserFacingAssistantError fixes harness spacing across all branches and handles fetch failed safely without leaking URL/keys", () => {
    const genericAcp = formatUserFacingAssistantError(new Error("mystery crash"), {
      executionMode: "acp",
      harness: "omp",
    });
    assert.equal(genericAcp, "电脑智能体 omp 本轮未能完成答复，请重试或切换其他智能体/模型。");
    assert.equal(genericAcp.includes("omp本轮"), false);

    const apiNetErr = formatUserFacingAssistantError(
      new TypeError("fetch failed https://private.gw.internal/v1 Bearer sk-super-secret-999"),
      { executionMode: "model" },
    );
    assert.match(apiNetErr, /网络不可达/);
    assert.equal(apiNetErr.includes("在线的电脑"), false, "cloud fetch failed must never claim no online computer");
    assert.equal(apiNetErr.includes("private.gw.internal"), false, "must never leak URL");
    assert.equal(apiNetErr.includes("sk-super-secret"), false, "must never leak API key");

    const econnRefusedCloud = formatUserFacingAssistantError(new Error("connect ECONNREFUSED 10.0.0.9:443"), {
      executionMode: "model",
    });
    assert.match(econnRefusedCloud, /网络不可达/);
    assert.equal(econnRefusedCloud.includes("在线的电脑"), false);
    assert.equal(econnRefusedCloud.includes("10.0.0.9"), false);

    const timeoutAcp = formatUserFacingAssistantError(new Error("first_token_timeout"), {
      executionMode: "acp",
      harness: "omp",
    });
    assert.match(timeoutAcp, /当前电脑智能体 omp 响应超时/);

    const acpTimeoutPlusBackup429 = formatUserFacingAssistantError(
      new Error("acp:omp:first_token_timeout；备用模型回退失败：openai/gpt-5: HTTP 429 rate limit exceeded"),
      { executionMode: "acp", harness: "omp" },
    );
    assert.match(acpTimeoutPlusBackup429, /当前电脑智能体 omp 响应超时，切换备用 API 模型时触发限流或额度已用完/);
    assert.equal(acpTimeoutPlusBackup429.includes("当前电脑智能体 omp 触发限流"), false);
  });

  test("Assistant.useModels marks clearCooldown on explicit ACP engine/model switch and forwards it once on next acp.prompt", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-track10-asst-switch-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(join(dir, "relay.db"));
    t.after(() => store.close());
    const workspace = store.workspace(new Sealer(null));
    const seenClearFlags: boolean[] = [];

    const assistant = new Assistant({
      store,
      workspace,
      host: {
        devices: () => [{ id: "h1", name: "Mac", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 }],
        agents: () => [],
        toViewers: () => {},
        log: () => {},
        call: async <M extends RpcMethod>(_devId: string, method: M, params: RpcParams<M>): Promise<RpcResult<M>> => {
          if (method === "acp.prompt") {
            const p = params as RpcParams<"acp.prompt">;
            seenClearFlags.push(p.clearCooldown === true);
            return { ok: true, text: "收到！", usedHarness: "omp", usedModel: "gemini-4-hydrogen", steps: [] } as RpcResult<M>;
          }
          return { ok: true } as unknown as RpcResult<M>;
        },
        acpHarnesses: () => [],
      },
      name: "小羊",
      voice: false,
      executionMode: "acp",
      acp: { harness: "claude", model: "claude-sonnet-4-6", fallbackToModel: false },
    });
    t.after(() => assistant.close());

    // User switches engine/model to omp -> next turn MUST pass clearCooldown: true once, turn after MUST pass false
    assistant.useModels({
      name: "小羊",
      voice: false,
      executionMode: "acp",
      acp: { harness: "omp", model: "gemini-4-hydrogen", fallbackToModel: false },
    });
    assistant.say("你好1", { id: "v1", name: "MacBook" });
    await (assistant as unknown as { chain: Promise<unknown> }).chain;
    assistant.say("你好2", { id: "v1", name: "MacBook" });
    await (assistant as unknown as { chain: Promise<unknown> }).chain;
    assert.deepEqual(seenClearFlags, [true, false]);
  });
});
