/**
 * Permanent regression & property-based verification for Wave 2 Module #4:
 *  1. Silent engine recommendation ranking (`rankHarnessesByUsage`, `buildOnboardingEnginePlan`)
 *     — prefers ready & authenticated locally frequent engines, falls back to cloud API when needed,
 *     marks strictly ONE `recommended: true`, and exposes ZERO internal jargon or raw frequency counts.
 *  2. `autoFailover` persistence in Relay `ConfigStore` + `POST /v1/assistant/onboarding/apply`
 *     + `POST /v1/assistant/config` + SQLite restart survival + invalid-type 400 validation.
 *  3. Real runtime linkage of `autoFailover` in `Assistant` + `acpLlmBridge` + `buildLlm`:
 *     - Auto ON (default): auto-chains ready backup local harnesses & falls back to cloud LLM / backup models.
 *     - Auto OFF: strictly pins to the chosen primary engine/model (0 backup harnesses, `fallbackToRelayModel: false`,
 *       never falls back to cloud LLM or 2nd HTTP model).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  MAX_AUTO_FAILOVER_CANDIDATES,
  buildAutoFailoverCandidates,
  buildOnboardingEnginePlan,
  hasForbiddenOnboardingJargon,
  normalizeAcpFallbacksOnPrimarySwitch,
  rankHarnessesByUsage,
  type AcpHarnessInfoView,
  type Device,
  type RpcParams,
} from "@herdr-pocket/protocol";
import { WebSocket } from "ws";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";
import { createAcpBackedLlm } from "../src/assistant/acpLlmBridge.ts";
import { Assistant } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

const HOST_DEVICE: Device = {
  id: "host-mac-1",
  name: "Work MacBook",
  kind: "host",
  online: true,
  createdAt: 1,
  lastSeenAt: 10,
};

function makeHarness(
  id: string,
  overrides: Partial<AcpHarnessInfoView> = {},
): AcpHarnessInfoView {
  return {
    id,
    label: id === "claude" ? "Claude Code" : id === "codex" ? "Codex" : id.toUpperCase(),
    command: id,
    args: [],
    available: true,
    supportsModelSelect: true,
    supportsSessionResume: true,
    ...overrides,
  };
}

describe("Module #4: Silent engine recommendation, zero-jargon ranking & Auto failover persistence/runtime", () => {
  test("rankHarnessesByUsage & buildOnboardingEnginePlan pick top ready local engine silently and fall back to cloud API when offline", () => {
    const probed: AcpHarnessInfoView[] = [
      makeHarness("claude", {
        available: true,
        models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", isDefault: true }],
      }),
      makeHarness("codex", {
        available: true,
        models: [{ id: "gpt-5.4", label: "GPT-5.4", isDefault: true }],
      }),
      makeHarness("gemini", {
        available: false,
        authRequired: true,
        probeError: "auth_required",
      }),
      makeHarness("omp", { available: true }),
    ];

    // Historical usage shows codex used 4 times, gemini used 10 times (but authRequired!), claude 1 time.
    const samples = [
      ...Array.from({ length: 10 }, (_, i) => ({ harness: "gemini", updatedAt: 9_000 + i })),
      ...Array.from({ length: 4 }, (_, i) => ({ harness: "codex", updatedAt: 5_000 + i })),
      { harness: "claude", updatedAt: 8_000 },
    ];

    const ranked = rankHarnessesByUsage(probed, samples);
    assert.equal(ranked[0]?.id, "codex", "most frequent READY & authenticated engine must rank first");
    assert.equal(ranked[0]?.recommended, true);
    assert.equal(
      ranked.filter((h) => h.recommended === true).length,
      1,
      "strictly ONE engine may carry recommended=true",
    );
    assert.equal(
      ranked.find((h) => h.id === "gemini")?.recommended,
      undefined,
      "authRequired engine must NEVER be recommended even with higher usage",
    );

    const plan = buildOnboardingEnginePlan({
      harnesses: ranked,
      onlineHostCount: 1,
      apiModels: [{ provider: "deepseek", model: "deepseek-chat" }],
      providers: [
        {
          id: "deepseek",
          label: "DeepSeek",
          protocol: "openai",
          baseUrl: "https://api.example.com/v1",
          key: { set: true, hint: "1234", from: "phone" },
          from: "phone",
        },
      ],
    });
    assert.equal(plan.recommended?.key, "local:codex");
    assert.equal(plan.recommended?.recommended, true);
    assert.equal(plan.readyLocalCount, 3);
    assert.equal(plan.readyCloudCount, 1);

    // Every choice label/meta/status must be 100% free of internal engineering jargon or counts.
    for (const c of plan.choices) {
      const combined = `${c.name} ${c.modelLabel} ${c.statusText}`;
      assert.equal(
        hasForbiddenOnboardingJargon(combined),
        false,
        `Forbidden jargon leaked in choice copy: "${combined}"`,
      );
    }

    // When 0 hosts are online, seamlessly recommend ready cloud API model instead.
    const offlinePlan = buildOnboardingEnginePlan({
      harnesses: ranked,
      onlineHostCount: 0,
      apiModels: [{ provider: "deepseek", model: "deepseek-chat" }],
      providers: [
        {
          id: "deepseek",
          label: "DeepSeek",
          protocol: "openai",
          baseUrl: "https://api.example.com/v1",
          key: { set: true, hint: "1234", from: "phone" },
          from: "phone",
        },
      ],
    });
    assert.equal(offlinePlan.recommended?.mode, "model");
    assert.equal(offlinePlan.recommended?.key, "cloud:deepseek::deepseek-chat");
    assert.equal(offlinePlan.readyLocalCount, 0);
    assert.equal(offlinePlan.readyCloudCount, 1);
  });

  test("PBT (300 runs): ranking invariants, single recommended winner, zero-jargon copy & Auto failover candidate gating", () => {
    const ids = ["claude", "codex", "omp", "opencode", "gemini", "cursor", "kimi", "workbuddy"];
    const gen = makeGen((rng) => {
      const harnesses: AcpHarnessInfoView[] = ids.slice(0, rng.int(1, ids.length)).map((id) => {
        const authRequired = rng.bool() && rng.int(0, 3) === 0;
        const available = !authRequired && rng.bool();
        return makeHarness(id, { available, ...(authRequired ? { authRequired: true } : {}) });
      });
      const samples = Array.from({ length: rng.int(0, 20) }, () => ({
        harness: rng.pick(ids),
        updatedAt: rng.int(1_000, 99_999),
      }));
      return {
        value: {
          harnesses,
          samples,
          onlineHostCount: rng.int(0, 2),
          hasCloud: rng.bool(),
          autoFailover: rng.bool(),
        },
        children: () => [],
      };
    });

    assertProperty(
      gen,
      (c) => {
        const ranked = rankHarnessesByUsage(c.harnesses, c.samples);
        const readyCount = c.harnesses.filter((h) => h.available && !h.authRequired).length;
        const recCount = ranked.filter((h) => h.recommended === true).length;
        assert.equal(recCount, readyCount > 0 ? 1 : 0);

        const plan = buildOnboardingEnginePlan({
          harnesses: ranked,
          onlineHostCount: c.onlineHostCount,
          apiModels: c.hasCloud ? [{ provider: "custom", model: "deepseek-chat" }] : [],
        });
        for (const choice of plan.choices) {
          assert.equal(
            hasForbiddenOnboardingJargon(`${choice.name} ${choice.modelLabel} ${choice.statusText}`),
            false,
          );
        }
        const recChoices = plan.choices.filter((ch) => ch.recommended);
        assert.ok(recChoices.length <= 1);

        const primary = ranked[0]?.id ?? "claude";
        const backups = buildAutoFailoverCandidates({
          primaryHarness: primary,
          harnesses: ranked,
          autoFailover: c.autoFailover,
        });
        if (!c.autoFailover) {
          assert.deepEqual(backups, []);
        } else {
          assert.ok(backups.length <= MAX_AUTO_FAILOVER_CANDIDATES);
          assert.equal(
            backups.some((b) => b.harness === primary),
            false,
            "primary harness must never appear in its own backup list",
          );
        }
      },
      { name: "onboarding-recommend-and-auto-failover-pbt", runs: 300, seed: 20261220 },
    );
  });

  test("Relay ConfigStore + /v1/assistant/onboarding/apply persists autoFailover across SQLite restart and syncs fallbackToModel", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-onb-autofailover-"));
    const dbPath = join(dir, "relay.db");
    const openRelay = () => new Relay({ dbPath, log: () => {}, releasePollIntervalMs: 0 });
    let relay = openRelay();
    let port = await relay.listen(0, "127.0.0.1");

    t.after(async () => {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const viewer = relay.store.createDevice({ kind: "viewer", name: "Mac Viewer" });
    const api = async (path: string, opts: { method?: string; body?: unknown } = {}) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${viewer.token}`,
        },
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
      return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
    };

    // 1. Default autoFailover is TRUE on fresh relay
    const initCfg = await api("/v1/assistant/config");
    assert.equal(initCfg.status, 200);
    assert.equal(initCfg.body.autoFailover, true);
    assert.equal(initCfg.body.acp.fallbackToModel, true);

    // 2. Non-boolean autoFailover is rejected with HTTP 400
    const badApply = await api("/v1/assistant/onboarding/apply", {
      body: { autoFailover: "off" },
    });
    assert.equal(badApply.status, 400);

    // 3. Apply onboarding with autoFailover=false -> persisted + synced with acp.fallbackToModel=false
    const offApply = await api("/v1/assistant/onboarding/apply", {
      body: {
        name: "小羊",
        avatarId: "xiaoyang-color",
        executionMode: "acp",
        autoFailover: false,
        acp: { harness: "claude", fallbacks: [] },
        presets: [],
        triggerGreeting: false,
      },
    });
    assert.equal(offApply.status, 200);
    assert.equal(offApply.body.config.autoFailover, false);
    assert.equal(offApply.body.config.acp.fallbackToModel, false);
    assert.equal(offApply.body.config.acp.harness, "claude");
    assert.equal(offApply.body.lifecycle.onboarding.status, "completed");

    // 4. Restart Relay from SQLite -> autoFailover=false survives cleanly!
    await relay.close();
    relay = openRelay();
    port = await relay.listen(0, "127.0.0.1");

    const afterRestart = await api("/v1/assistant/config");
    assert.equal(afterRestart.status, 200);
    assert.equal(afterRestart.body.autoFailover, false);
    assert.equal(afterRestart.body.acp.fallbackToModel, false);

    // 5. Re-enable autoFailover via /v1/assistant/config -> both autoFailover & acp.fallbackToModel flip back to true
    const onAgain = await api("/v1/assistant/config", {
      body: { rev: afterRestart.body.rev, autoFailover: true },
    });
    assert.equal(onAgain.status, 200);
    assert.equal(onAgain.body.autoFailover, true);
    assert.equal(onAgain.body.acp.fallbackToModel, true);
  });

  test("Runtime linkage: autoFailover ON auto-chains backup engines & cloud fallback, while autoFailover OFF strictly pins primary engine", async () => {
    // 1. Direct acpLlmBridge check: Auto ON vs Auto OFF
    let autoOn = true;
    const seenParams: Array<RpcParams<"acp.prompt">> = [];
    let cloudCalls = 0;

    const llm = createAcpBackedLlm({
      sessionKey: "assistant:main",
      timeoutMs: 5_000,
      getAcpConfig: () => ({ harness: "claude", fallbackToModel: true, fallbacks: [] }),
      resolveHostDevice: () => HOST_DEVICE,
      isAutoFailoverEnabled: () => autoOn,
      resolveAutoFallbacks: (_deviceId, primary) =>
        buildAutoFailoverCandidates({
          primaryHarness: primary,
          harnesses: [makeHarness("claude"), makeHarness("codex"), makeHarness("omp")],
          autoFailover: autoOn,
        }),
      callAcpPrompt: async (_deviceId, params) => {
        seenParams.push(params);
        return {
          ok: false,
          text: "",
          reason: "quota",
          error: "quota",
          fallbackToModelMode: params.fallbackToRelayModel === true,
        };
      },
      fallbackLlm: async () => {
        cloudCalls += 1;
        return { model: "deepseek-chat", stopReason: "end_turn", content: [{ type: "text", text: "from-cloud" }] };
      },
    });

    // Auto ON: injects ready backup harnesses (codex, omp) AND falls back to cloud LLM when exhausted
    const resOn = await llm({
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    });
    assert.equal(resOn.model, "deepseek-chat");
    assert.equal(cloudCalls, 1);
    assert.equal(seenParams[0]?.fallbackToRelayModel, true);
    assert.deepEqual(seenParams[0]?.fallbacks, [{ harness: "codex" }, { harness: "omp" }]);

    // Fresh bridge with Auto OFF: sends ZERO fallbacks, fallbackToRelayModel=false, NEVER invokes cloud fallback
    autoOn = false;
    seenParams.length = 0;
    cloudCalls = 0;
    const llmOff = createAcpBackedLlm({
      sessionKey: "assistant:main",
      timeoutMs: 5_000,
      getAcpConfig: () => ({ harness: "claude", fallbackToModel: true, fallbacks: [{ harness: "codex" }] }),
      resolveHostDevice: () => HOST_DEVICE,
      isAutoFailoverEnabled: () => false,
      resolveAutoFallbacks: () => [{ harness: "omp" }],
      callAcpPrompt: async (_deviceId, params) => {
        seenParams.push(params);
        return {
          ok: false,
          text: "",
          reason: "quota",
          error: "quota",
          fallbackToModelMode: true,
        };
      },
      fallbackLlm: async () => {
        cloudCalls += 1;
        return { model: "deepseek-chat", stopReason: "end_turn", content: [{ type: "text", text: "should-not-run" }] };
      },
    });

    await assert.rejects(() =>
      llmOff({
        system: "sys",
        messages: [{ role: "user", content: "hi" }],
        tools: [],
      }),
    );
    assert.equal(cloudCalls, 0, "Auto OFF must NEVER fall back to cloud LLM");
    assert.equal(seenParams[0]?.fallbackToRelayModel, false);
    assert.equal(seenParams[0]?.fallbacks, undefined, "Auto OFF must omit backup fallbacks completely");

    // 2. Assistant class runtime wiring with useModels({ autoFailover })
    const dir = mkdtempSync(join(tmpdir(), "hp-asst-auto-"));
    const store = new Store(join(dir, "relay.db"));
    const workspace = store.workspace(new Sealer(null));
    const observedPromptParams: Array<RpcParams<"acp.prompt">> = [];
    const asst = new Assistant({
      store,
      workspace,
      executionMode: "acp",
      autoFailover: true,
      acp: { harness: "claude", fallbackToModel: true, fallbacks: [] },
      host: {
        devices: () => [HOST_DEVICE],
        agents: () => [],
        toViewers: () => {},
        log: () => {},
        acpHarnesses: () => [makeHarness("claude"), makeHarness("codex"), makeHarness("omp")],
        call: async (_deviceId, method, params) => {
          if (method === "acp.prompt") {
            observedPromptParams.push(params as RpcParams<"acp.prompt">);
            return { ok: true, text: "done", usedHarness: "claude" } as any;
          }
          throw new Error(`unexpected ${method}`);
        },
      },
    });
    try {
      asst.say("test auto on", { id: "v1", name: "Mac" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;
      assert.deepEqual(observedPromptParams[0]?.fallbacks, [{ harness: "codex" }, { harness: "omp" }]);
      assert.equal(observedPromptParams[0]?.fallbackToRelayModel, true);

      // Runtime flip autoFailover=false via useModels (no restart) -> strictly 0 fallbacks
      asst.useModels({
        name: "小羊",
        voice: false,
        executionMode: "acp",
        autoFailover: false,
        acp: { harness: "claude", fallbackToModel: false, fallbacks: [] },
      });
      asst.say("test auto off", { id: "v1", name: "Mac" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;
      assert.equal(observedPromptParams[1]?.fallbacks, undefined);
      assert.equal(observedPromptParams[1]?.fallbackToRelayModel, false);
    } finally {
      asst.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Cloud Model Mode respects autoFailover ON (fails over to 2nd model) vs OFF (strictly pins primary model)", async (t) => {
    const requestedModels: string[] = [];
    const mockOpenAi = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c.toString("utf8");
      });
      req.on("end", () => {
        const parsed = JSON.parse(raw || "{}") as { model?: string };
        const m = parsed.model ?? "unknown";
        requestedModels.push(m);
        if (m === "primary-rate-limited") {
          res.writeHead(429, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "rate limit exceeded" } }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "backup-ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        );
        res.end();
      });
    });
    await new Promise<void>((resolve) => mockOpenAi.listen(0, "127.0.0.1", resolve));
    const llmPort = (mockOpenAi.address() as AddressInfo).port;
    t.after(() => mockOpenAi.close());

    const dir = mkdtempSync(join(tmpdir(), "hp-model-autofailover-"));
    const relay = new Relay({
      dbPath: join(dir, "relay.db"),
      log: () => {},
      releasePollIntervalMs: 0,
      assistant: {
        targets: [
          {
            provider: "mockgw",
            protocol: "openai",
            baseUrl: `http://127.0.0.1:${llmPort}/v1`,
            apiKey: "test-key",
            model: "primary-rate-limited",
          },
          {
            provider: "mockgw",
            protocol: "openai",
            baseUrl: `http://127.0.0.1:${llmPort}/v1`,
            apiKey: "test-key",
            model: "backup-ready-model",
          },
        ],
      },
    });
    const relayPort = await relay.listen(0, "127.0.0.1");
    t.after(async () => {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const viewer = relay.store.createDevice({ kind: "viewer", name: "Viewer" });
    const api = async (path: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${relayPort}${path}`, {
        method: body !== undefined ? "POST" : "GET",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${viewer.token}`,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
    };

    // Auto ON (default): primary hits 429 -> seamlessly fails over to backup-ready-model AND records transparent trace step!
    await api("/v1/assistant/messages", { text: "ping with auto on" });
    await (relay.assistant as unknown as { chain: Promise<unknown> }).chain;
    assert.ok(requestedModels.includes("primary-rate-limited"));
    assert.ok(requestedModels.includes("backup-ready-model"), "Auto ON must fail over to 2nd model on 429");
    const itemsAfterFailover = relay.assistant.state().items;
    const failoverReply = [...itemsAfterFailover].reverse().find((it) => it.role === "assistant");
    assert.ok(failoverReply, "Assistant must record reply after HTTP failover");
    const failoverTraceStep = (failoverReply.traceSteps ?? []).find(
      (step) => step.kind === "note" && step.title.includes("已切换至备用模型"),
    );
    assert.ok(
      failoverTraceStep,
      `Cloud HTTP failover must emit a transparent note trace step; got traceSteps=${JSON.stringify(failoverReply.traceSteps)}`,
    );
    assert.ok(
      failoverTraceStep.title.toLowerCase().includes("backup ready model"),
      `Failover trace step must name friendly backup model, got: ${failoverTraceStep.title}`,
    );
    assert.ok(
      (failoverTraceStep.detail ?? "").includes("原主模型"),
      `Failover trace detail must note original primary model, got: ${failoverTraceStep.detail}`,
    );
    assert.ok(
      (failoverReply.steps ?? []).some((s) => s.includes("已切换至备用模型")),
      `Failover reply steps must also include human-readable notice; got steps=${JSON.stringify(failoverReply.steps)}`,
    );

    // Turn Auto OFF via onboarding/apply -> strictly pins primary-rate-limited (NEVER calls backup-ready-model)!
    requestedModels.length = 0;
    const applied = await api("/v1/assistant/onboarding/apply", {
      executionMode: "model",
      autoFailover: false,
      presets: [],
      triggerGreeting: false,
    });
    assert.equal(applied.status, 200);
    assert.equal(applied.body.config.autoFailover, false);

    await api("/v1/assistant/messages", { text: "ping with auto off" });
    await (relay.assistant as unknown as { chain: Promise<unknown> }).chain;
    assert.ok(requestedModels.includes("primary-rate-limited"));
    assert.equal(
      requestedModels.includes("backup-ready-model"),
      false,
      "Auto OFF must NOT fail over to 2nd cloud model",
    );
  });

  test("buildSubLlm() honors autoFailover OFF (strictly pins dedicated sub-model) vs ON (fails over to main/fallback targets)", async (t) => {
    const requestedSubModels: string[] = [];
    const mockOpenAi = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c.toString("utf8");
      });
      req.on("end", () => {
        const parsed = JSON.parse(raw || "{}") as { model?: string };
        const m = parsed.model ?? "unknown";
        requestedSubModels.push(m);
        if (m === "sub-rate-limited") {
          res.writeHead(429, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "rate limit exceeded" } }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "sub-failover-ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        );
        res.end();
      });
    });
    await new Promise<void>((resolve) => mockOpenAi.listen(0, "127.0.0.1", resolve));
    const llmPort = (mockOpenAi.address() as AddressInfo).port;
    t.after(() => mockOpenAi.close());

    const dir = mkdtempSync(join(tmpdir(), "hp-subllm-autofailover-"));
    const relay = new Relay({
      dbPath: join(dir, "relay.db"),
      log: () => {},
      releasePollIntervalMs: 0,
      assistant: {
        targets: [
          {
            provider: "mockgw",
            protocol: "openai",
            baseUrl: `http://127.0.0.1:${llmPort}/v1`,
            apiKey: "test-key",
            model: "main-ready-model",
          },
          {
            provider: "mockgw",
            protocol: "openai",
            baseUrl: `http://127.0.0.1:${llmPort}/v1`,
            apiKey: "test-key",
            model: "sub-rate-limited",
          },
        ],
      },
    });
    const relayPort = await relay.listen(0, "127.0.0.1");
    t.after(async () => {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const viewer = relay.store.createDevice({ kind: "viewer", name: "Viewer" });
    const api = async (path: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${relayPort}${path}`, {
        method: body !== undefined ? "POST" : "GET",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${viewer.token}`,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
    };

    const initialCfg = await api("/v1/assistant/config");
    assert.equal(initialCfg.status, 200);

    // Pin dedicated sub-assistant model with Auto OFF -> buildSubLlm MUST NOT fall back to main-ready-model
    const setOff = await api("/v1/assistant/config", {
      rev: initialCfg.body.rev,
      executionMode: "model",
      autoFailover: false,
      subAssistant: {
        enabled: true,
        model: { provider: "mockgw", model: "sub-rate-limited" },
        autoMemory: true,
        autoCalendar: true,
        autoWake: true,
      },
    });
    assert.equal(setOff.status, 200);

    const subRuntimeOff = relay.assistant.getSubAssistantRuntime();
    assert.ok(subRuntimeOff.llm, "Dedicated subLlm must be built when subAssistant.model is set");
    await assert.rejects(
      () =>
        subRuntimeOff.llm!({
          system: "sub-check",
          messages: [{ role: "user", content: "hi" }],
          tools: [],
        }),
    );
    assert.deepEqual(
      requestedSubModels,
      ["sub-rate-limited"],
      "Auto OFF must keep buildSubLlm strictly pinned to dedicated sub-model without calling main/fallback targets",
    );

    // Re-enable Auto ON -> buildSubLlm seamlessly fails over from sub-rate-limited to main-ready-model
    requestedSubModels.length = 0;
    const setOn = await api("/v1/assistant/config", {
      rev: setOff.body.rev,
      autoFailover: true,
    });
    assert.equal(setOn.status, 200);
    const subRuntimeOn = relay.assistant.getSubAssistantRuntime();
    const resOn = await subRuntimeOn.llm!({
      system: "sub-check",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    });
    assert.equal(resOn.model, "main-ready-model");
    assert.ok(resOn.failover, "Sub-LLM failover must attach failover metadata");
    assert.equal(resOn.failover.fromModel, "sub-rate-limited");
    assert.equal(resOn.failover.toModel, "main-ready-model");
    assert.deepEqual(requestedSubModels, ["sub-rate-limited", "main-ready-model"]);
  });

  test("Cold Relay cache lazily probes host acp.harnesses on first Auto-ON ACP turn and caches backups for subsequent turns", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-cold-probe-"));
    const relay = new Relay({
      dbPath: join(dir, "relay.db"),
      log: () => {},
      releasePollIntervalMs: 0,
    });
    const relayPort = await relay.listen(0, "127.0.0.1");
    t.after(async () => {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const host = relay.store.createDevice({ kind: "host", name: "ColdMac" });
    const viewer = relay.store.createDevice({ kind: "viewer", name: "Viewer" });
    let harnessProbeCount = 0;
    const promptFallbacksSeen: Array<Array<{ harness?: string }>> = [];

    const hostWs = new WebSocket(`ws://127.0.0.1:${relayPort}/v1/ws`, {
      headers: { authorization: `Bearer ${host.token}` },
    });
    await new Promise<void>((resolve, reject) => {
      hostWs.once("open", () => resolve());
      hostWs.once("error", reject);
    });
    t.after(() => hostWs.close());

    hostWs.on("message", (buf) => {
      const msg = JSON.parse(String(buf)) as {
        type?: string;
        id?: string;
        method?: string;
        params?: Record<string, unknown>;
      };
      if (msg.type !== "rpc" || !msg.id) return;
      if (msg.method === "acp.harnesses") {
        harnessProbeCount += 1;
        hostWs.send(
          JSON.stringify({
            type: "rpc_result",
            id: msg.id,
            result: {
              harnesses: [
                { id: "claude", label: "Claude Code", command: "claude", args: [], available: true },
                { id: "codex", label: "Codex", command: "codex", args: [], available: true },
                { id: "gemini", label: "Gemini CLI", command: "gemini", args: [], available: true },
              ],
            },
          }),
        );
        return;
      }
      if (msg.method === "acp.prompt") {
        const fb = Array.isArray(msg.params?.fallbacks)
          ? (msg.params!.fallbacks as Array<{ harness?: string }>)
          : [];
        promptFallbacksSeen.push(fb);
        hostWs.send(
          JSON.stringify({
            type: "rpc_result",
            id: msg.id,
            result: {
              ok: true,
              text: "cold-probe-ok",
              harness: "claude",
              model: "claude-sonnet-4-6",
            },
          }),
        );
        return;
      }
      hostWs.send(JSON.stringify({ type: "rpc_result", id: msg.id, result: {} }));
    });

    const api = async (path: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${relayPort}${path}`, {
        method: body !== undefined ? "POST" : "GET",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${viewer.token}`,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
    };

    // Wait until host appears online
    for (let i = 0; i < 40; i++) {
      const devs = await api("/v1/devices");
      if (Array.isArray(devs.body.devices) && devs.body.devices.some((d: Device) => d.id === host.device.id && d.online)) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    // Configure ACP mode with empty fallbacks and Auto ON, WITHOUT ever opening Settings / calling GET /v1/assistant/acp/harnesses!
    const cfg0 = await api("/v1/assistant/config");
    const saved = await api("/v1/assistant/config", {
      rev: cfg0.body.rev,
      executionMode: "acp",
      autoFailover: true,
      acp: {
        deviceId: host.device.id,
        harness: "claude",
        model: "",
        fallbacks: [],
        fallbackToModel: true,
      },
    });
    assert.equal(saved.status, 200);
    assert.equal(harnessProbeCount, 0, "Cold cache before first prompt must have 0 probes");

    // Turn 1: lazy probe populates Relay cache and passes codex+gemini backups to acp.prompt!
    await api("/v1/assistant/messages", { text: "turn 1 after cold restart" });
    await (relay.assistant as unknown as { chain: Promise<unknown> }).chain;
    assert.equal(harnessProbeCount, 1, "Cold Relay cache must lazily probe host acp.harnesses once");
    assert.deepEqual(
      promptFallbacksSeen[0]?.map((c) => c.harness),
      ["codex", "gemini"],
    );

    // Turn 2: warm cache avoids redundant acp.harnesses probe while still supplying backups!
    await api("/v1/assistant/messages", { text: "turn 2 with warm cache" });
    await (relay.assistant as unknown as { chain: Promise<unknown> }).chain;
    assert.equal(harnessProbeCount, 1, "Warm cache must reuse probed harnesses without re-probing");
    assert.deepEqual(
      promptFallbacksSeen[1]?.map((c) => c.harness),
      ["codex", "gemini"],
    );
  });

  test("normalizeAcpFallbacksOnPrimarySwitch removes self-duplicates, preserves previous primary, and honors Auto OFF", () => {
    const probed: AcpHarnessInfoView[] = [
      makeHarness("claude", { available: true }),
      makeHarness("codex", { available: true }),
      makeHarness("gemini", { available: true }),
      makeHarness("omp", { available: false }),
    ];

    // Switch claude -> codex while old fallbacks contained codex itself + duplicates
    const normalized = normalizeAcpFallbacksOnPrimarySwitch({
      previousHarness: "claude",
      nextHarness: "codex",
      existingFallbacks: [{ harness: "codex" }, { harness: "gemini" }, { harness: "codex" }],
      harnesses: probed,
      autoFailover: true,
    });
    assert.deepEqual(
      normalized.map((c) => c.harness),
      ["claude", "gemini"],
      "Must drop new primary (codex), preserve former primary (claude) first, and deduplicate",
    );

    // Auto OFF always returns empty list
    assert.deepEqual(
      normalizeAcpFallbacksOnPrimarySwitch({
        previousHarness: "claude",
        nextHarness: "codex",
        existingFallbacks: [{ harness: "gemini" }],
        harnesses: probed,
        autoFailover: false,
      }),
      [],
    );

    // Switching to an unavailable previous primary excludes unavailable harness and tops up with ready engines
    const prevUnavailable = normalizeAcpFallbacksOnPrimarySwitch({
      previousHarness: "omp",
      nextHarness: "claude",
      existingFallbacks: [],
      harnesses: probed,
      autoFailover: true,
    });
    assert.deepEqual(
      prevUnavailable.map((c) => c.harness),
      ["codex", "gemini"],
    );
  });
});
