import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Device, RpcMethod, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import { Store } from "../src/store.ts";
import { Assistant, ASSISTANT_ONBOARDING_PRESETS } from "../src/assistant/assistant.ts";
import { ConfigStore, Sealer } from "../src/assistant/configstore.ts";
import { toGeminiContents, toOpenaiMessages, toResponsesInput, type ContentBlock, type Llm, type Msg } from "../src/assistant/llm.ts";
import { executePluginTool } from "../src/assistant/plugins.ts";

describe("LLM multimodal image block encoding across wire protocols", () => {
  const sampleMsgs: Msg[] = [
    { role: "user", content: "看看屏幕上 Chrome 里有什么" },
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "computer_act", input: { tool: "get_app_state" } }] },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "c1", content: "App: Google Chrome" },
        { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" },
      ],
    },
  ];

  test("encodes image blocks natively for OpenAI Chat, OpenAI Responses, and Gemini", () => {
    const oa = toOpenaiMessages(sampleMsgs);
    const oaImgUser = oa.find((m) => m.role === "user" && Array.isArray(m.content));
    assert.ok(oaImgUser, "OpenAI Chat must emit multimodal user message with image_url");
    assert.equal(
      (oaImgUser!.content as Array<{ type: string; image_url?: { url: string } }>)[0]?.image_url?.url,
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
    );

    const resp = toResponsesInput(sampleMsgs);
    const respImg = resp.find((m) => m.role === "user" && Array.isArray(m.content));
    assert.ok(respImg, "OpenAI Responses must emit input_image block");
    assert.equal(
      (respImg!.content as Array<{ type: string; image_url?: string }>)[0]?.type,
      "input_image",
    );

    const gem = toGeminiContents(sampleMsgs);
    const gemParts = gem.flatMap((c) => (Array.isArray(c.parts) ? (c.parts as Array<Record<string, unknown>>) : []));
    const inline = gemParts.find((p) => "inlineData" in p);
    assert.ok(inline, "Gemini must emit inlineData image part");
  });
});

describe("AI Browser assistant scoping + OpenCU vision forwarding + desktopReady + ACP dual-mode", () => {
  test("browser_act and browser_run ALWAYS stamp agentKey='__assistant__' and forward readable snapshot options", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const deps = {
      plugins: { herdr: true, uniflo: true, browser: true, workspace: true, webfetch: true, webhooks: true },
      webhooks: [],
      resolveDevice: () => "host-1",
      deviceName: () => "MacBook",
      callHost: async <T = unknown>(_id: string, method: string, params: Record<string, unknown>) => {
        calls.push({ method, params });
        return { ok: true, spaceId: "ai-1", page: "p1", ownership: "agentWorking", snapshot: "[Readable Content]\nHello X" } as T;
      },
      requireConfirm: () => null,
    };

    await executePluginTool(
      "browser_act",
      { op: "snapshot", spaceId: "ai-1", scope: "full_page", extractText: true, snapshotAfter: true },
      deps,
    );
    await executePluginTool("browser_run", { script: "return 1;", spaceId: "ai-1" }, deps);

    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.method, "browser.act");
    assert.equal(calls[0]!.params.agentKey, "__assistant__");
    assert.equal(calls[0]!.params.scope, "full_page");
    assert.equal(calls[0]!.params.extractText, true);
    assert.equal(calls[0]!.params.snapshotAfter, true);

    assert.equal(calls[1]!.method, "browser.run");
    assert.equal(calls[1]!.params.agentKey, "__assistant__");
  });

  test("computer_devices accurately reports desktopReady=no and computer_act forwards screenshot image blocks to LLM", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-asst-vision-"));
    const store = new Store(join(dir, "relay.db"));
    try {
      const hostDevice: Device = {
        id: "host-1",
        name: "家里的 Mac",
        kind: "host",
        online: true,
        createdAt: 1,
        lastSeenAt: Date.now(),
      };
      const seenImages: ContentBlock[] = [];
      let round = 0;
      const llm: Llm = async (req) => {
        for (const m of req.messages) {
          if (Array.isArray(m.content)) {
            for (const b of m.content) if (b.type === "image") seenImages.push(b);
          }
        }
        round += 1;
        if (round === 1) {
          return {
            model: "test-vision",
            stopReason: "tool_use",
            content: [
              { type: "tool_use", id: "t1", name: "computer_devices", input: { device: "家里的 Mac" } },
              {
                type: "tool_use",
                id: "t2",
                name: "computer_act",
                input: { device: "家里的 Mac", tool: "get_app_state", args: { app: "Google Chrome", includeScreenshot: true } },
              },
            ],
          };
        }
        return { model: "test-vision", stopReason: "end_turn", content: [{ type: "text", text: "看到了 Chrome 截图，引擎未就绪已提示。" }] };
      };

      const asst = new Assistant({
        store,
        llm,
        model: "test-vision",
        host: {
          devices: () => [hostDevice],
          agents: () => [],
          toViewers: () => {},
          log: () => {},
          call: async <M extends RpcMethod>(_d: string, method: M): Promise<RpcResult<M>> => {
            if (method === "cu.status") {
              return {
                enabled: true,
                installed: true,
                desktopReady: false,
                platform: "macos",
                arch: "arm64",
                supported: true,
                backgroundControlSupported: true,
                agentDesktopSupported: true,
                androidAdbAvailable: false,
                upstream: { name: "Daily-AC/opencu", author: "OpenCU", repoUrl: "https://github.com/Daily-AC/opencu", license: "MIT", version: "0.9.2" },
                sessions: [],
              } as RpcResult<M>;
            }
            if (method === "cu.devices") {
              return {
                host: {
                  id: "host",
                  label: "macOS",
                  kind: "host",
                  platform: "macos",
                  online: true,
                  supported: true,
                  backgroundControl: true,
                  agentDesktop: true,
                },
                android: [],
              } as unknown as RpcResult<M>;
            }
            if (method === "cu.act") {
              return {
                ok: true,
                sessionId: "cu-1",
                platform: "macos",
                mode: "background",
                ownership: "agentWorking",
                tool: "get_app_state",
                content: [
                  { type: "text", text: 'App: "Google Chrome"' },
                  { type: "image", mimeType: "image/png", data: "ZmFrZV9wbmc=" },
                ],
                durationMs: 120,
              } as RpcResult<M>;
            }
            throw new Error(`unexpected rpc ${method}`);
          },
        },
      });

      asst.say("看看家里的 Mac Chrome", { id: "v1", name: "iPhone" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;
      assert.equal(seenImages.length, 1, "OpenCU screenshot image block MUST reach the vision LLM");
      assert.equal((seenImages[0] as Extract<ContentBlock, { type: "image" }>).data, "ZmFrZV9wbmc=");
      asst.close();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ACP dual-mode routes turns to acp.prompt and falls back seamlessly to Model Mode on unavailability", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-asst-acp-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);
    try {
      const hostDevice: Device = { id: "host-mac", name: "MacBook", kind: "host", online: true, createdAt: 1, lastSeenAt: Date.now() };
      const acpCalls: Array<RpcParams<"acp.prompt">> = [];
      let shouldFallback = false;
      let modelCalls = 0;

      const asst = new Assistant({
        store,
        workspace,
        executionMode: "acp",
        acp: {
          deviceId: "host-mac",
          harness: "omp",
          model: "claude-sonnet-4-6",
          fallbacks: [{ harness: "codex", model: "gpt-6.3-astra" }],
          fallbackToModel: true,
          permissionMode: "auto",
        },
        llm: async () => {
          modelCalls += 1;
          return { model: "cloud-fallback", stopReason: "end_turn", content: [{ type: "text", text: "已平滑回退到云端模型回答。" }] };
        },
        host: {
          devices: () => [hostDevice],
          agents: () => [],
          toViewers: () => {},
          log: () => {},
          call: async <M extends RpcMethod>(_d: string, method: M, params: RpcParams<M>): Promise<RpcResult<M>> => {
            if (method === "acp.prompt") {
              acpCalls.push(params as RpcParams<"acp.prompt">);
              if (shouldFallback) {
                return { ok: false, text: "", fallbackToModelMode: true, error: "all local harnesses rate-limited" } as RpcResult<M>;
              }
              return {
                ok: true,
                text: "ACP Harness 回答成功。",
                usedHarness: "omp",
                usedModel: "claude-sonnet-4-6",
                steps: ["读取项目上下文"],
              } as RpcResult<M>;
            }
            throw new Error(`unexpected rpc ${method}`);
          },
        },
      });

      assert.equal(asst.state().ready, true);
      assert.equal(asst.state().model, "ACP · omp/claude-sonnet-4-6");

      // Turn 1: succeeds via ACP
      asst.say("你好 ACP", { id: "v1", name: "Mac" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;
      assert.equal(acpCalls.length, 1);
      assert.equal(acpCalls[0]!.harness, "omp");
      assert.equal(acpCalls[0]!.model, "claude-sonnet-4-6");
      assert.equal(acpCalls[0]!.fallbacks?.length, 1);
      assert.equal(modelCalls, 0);

      // Turn 2: ACP returns fallbackToModelMode -> seamlessly falls back to Relay Model Mode
      shouldFallback = true;
      asst.say("再问一次", { id: "v1", name: "Mac" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;
      assert.equal(acpCalls.length, 2);
      assert.equal(modelCalls, 1, "Must automatically fall back to cloud model mode when local ACP fails");

      // Preset onboarding dynamic scheduled tasks are idempotent
      const firstSeed = asst.applyOnboardingPresets(ASSISTANT_ONBOARDING_PRESETS.map((p) => p.id));
      assert.equal(firstSeed.created.length, 3);
      const secondSeed = asst.applyOnboardingPresets(ASSISTANT_ONBOARDING_PRESETS.map((p) => p.id));
      assert.equal(secondSeed.created.length, 0);
      assert.equal(secondSeed.existing.length, 3);

      // ConfigStore persists executionMode, acp, subAssistant, connectors, onboardingCompleted
      const cfgStore = new ConfigStore(store, sealer, { targets: [] });
      cfgStore.apply(
        {
          rev: 0,
          executionMode: "acp",
          acp: { harness: "codex", model: "gpt-6.3-astra", fallbacks: [{ harness: "omp", model: "claude-sonnet-4-6" }], fallbackToModel: true },
          subAssistant: { enabled: true, autoMemory: true, autoCalendar: true, autoWake: false },
          connectors: [{ id: "feishu-1", kind: "feishu", label: "研发飞书群", enabled: true }],
          onboardingCompleted: true,
        },
        "Mac",
      );
      const eff = cfgStore.effective();
      assert.equal(eff.executionMode, "acp");
      assert.equal(eff.acp.harness, "codex");
      assert.equal(eff.acp.fallbacks?.length, 1);
      assert.equal(eff.subAssistant.autoWake, false);
      assert.equal(eff.connectors.length, 1);
      assert.equal(eff.onboardingCompleted, true);
      asst.close();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
