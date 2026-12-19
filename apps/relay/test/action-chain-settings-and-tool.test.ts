import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import {
  ACTION_CHAIN_HANDOFF_SIGNAL,
  type ActionChainRunResult,
  type ServerFrame,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import {
  DEFAULT_PLUGINS,
  executePluginTool,
  pluginPromptHints,
  pluginToolDefs,
} from "../src/assistant/plugins.ts";

function connectViewerWs(port: number, token: string): Promise<{ ws: WebSocket; frames: ServerFrame[] }> {
  return new Promise((resolve, reject) => {
    const frames: ServerFrame[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, {
      headers: { authorization: `Bearer ${token}` },
    });
    ws.on("message", (raw) => {
      try {
        frames.push(JSON.parse(raw.toString("utf8")) as ServerFrame);
      } catch {
        /* ignore */
      }
    });
    ws.once("open", () => resolve({ ws, frames }));
    ws.once("error", reject);
  });
}

test("Relay actionChainEnabled & actionChainBackend persist across reload and broadcast assistant_settings WITHOUT assistant_reset", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-action-chain-settings-"));
  const dbPath = join(dir, "relay.db");
  const openRelay = () => new Relay({ dbPath, log: () => {}, releasePollIntervalMs: 0 });
  let relay = openRelay();
  let port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const viewerA = relay.store.createDevice({ kind: "viewer", name: "Desktop" });
  const viewerB = relay.store.createDevice({ kind: "viewer", name: "Phone" });
  const { ws: wsB, frames: framesB } = await connectViewerWs(port, viewerB.token);
  t.after(() => wsB.close());

  const api = async (path: string, opts: { token?: string; body?: unknown } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: opts.body !== undefined ? "POST" : "GET",
      headers: {
        "content-type": "application/json",
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };

  // 1. Default OFF: GET /v1/assistant/settings stays clean with zero actionChain footprint
  const initial = await api("/v1/assistant/settings", { token: viewerA.token });
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.body, { confirm: "never", default: "never" });

  // 2. Reject invalid payloads
  assert.equal(
    (await api("/v1/assistant/settings", { token: viewerA.token, body: { actionChainEnabled: "yes" } })).status,
    400,
  );
  assert.equal(
    (
      await api("/v1/assistant/settings", {
        token: viewerA.token,
        body: { actionChainBackend: { provider: "unknown_proto" } },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await api("/v1/assistant/settings", {
        token: viewerA.token,
        body: {
          actionChainBackend: {
            provider: "systemone",
            baseUrl: "https://decision.example.com",
            apiKeyEnv: "sk-raw-secret-never-allowed",
          },
        },
      })
    ).status,
    400,
  );

  // 3. Enable actionChain + save backend -> broadcasts assistant_settings WITHOUT assistant_reset!
  const beforeIdx = framesB.length;
  const saved = await api("/v1/assistant/settings", {
    token: viewerA.token,
    body: {
      actionChainEnabled: true,
      actionChainBackend: {
        provider: "systemone",
        baseUrl: "https://decision.example.com",
        model: "decision-4b",
        apiKeyEnv: "DECISION_API_KEY",
        thinkMode: "auto",
        gate: 0.75,
        bypassProxy: true,
      },
    },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.actionChainEnabled, true);
  assert.deepEqual(saved.body.actionChainBackend, {
    provider: "systemone",
    baseUrl: "https://decision.example.com",
    model: "decision-4b",
    apiKeyEnv: "DECISION_API_KEY",
    thinkMode: "auto",
    gate: 0.75,
    bypassProxy: true,
  });

  await new Promise((r) => setTimeout(r, 80));
  const deltaFrames = framesB.slice(beforeIdx);
  assert.equal(
    deltaFrames.some((f) => f.type === "assistant_reset"),
    false,
    "Updating actionChainEnabled/Backend MUST NOT emit assistant_reset",
  );
  const settingsFrame = deltaFrames.find((f) => f.type === "assistant_settings");
  assert.ok(settingsFrame && settingsFrame.type === "assistant_settings");
  assert.equal(settingsFrame.settings.actionChainEnabled, true);

  // 4. Reload relay from SQLite -> persists cleanly
  wsB.close();
  await relay.close();
  relay = openRelay();
  port = await relay.listen(0, "127.0.0.1");
  const reloaded = await api("/v1/assistant/settings", { token: viewerB.token });
  assert.equal(reloaded.status, 200);
  assert.equal(reloaded.body.actionChainEnabled, true);
  assert.equal((reloaded.body.actionChainBackend as { provider?: string })?.provider, "systemone");

  // 5. Disable back to OFF -> cleanly returns to default footprint
  const disabled = await api("/v1/assistant/settings", {
    token: viewerA.token,
    body: { actionChainEnabled: false, actionChainBackend: null },
  });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.body.actionChainEnabled, undefined);
  assert.equal(disabled.body.actionChainBackend, undefined);
});

test("Assistant 2-parameter run_action_chain tool is hidden when OFF and dispatches actionChain.run RPC when ON", async () => {
  // Default OFF -> 0 tool footprint and 0 prompt hint footprint
  assert.deepEqual(pluginToolDefs(DEFAULT_PLUGINS, []), []);
  assert.deepEqual(pluginToolDefs(DEFAULT_PLUGINS, [], { actionChainEnabled: false }), []);
  assert.equal(pluginPromptHints(DEFAULT_PLUGINS, { actionChainEnabled: false }), "");

  await assert.rejects(
    () =>
      executePluginTool(
        "run_action_chain",
        { goal: "Click Save" },
        {
          plugins: DEFAULT_PLUGINS,
          webhooks: [],
          actionChainEnabled: false,
          resolveDevice: () => "host-1",
          deviceName: () => "Mac",
          callHost: async () => {
            throw new Error("must not call host when disabled");
          },
          requireConfirm: () => null,
        },
      ),
    /未开启/,
  );

  // Enabled ON -> exposes clean 2-parameter run_action_chain({ goal, actions })
  const defs = pluginToolDefs(DEFAULT_PLUGINS, [], { actionChainEnabled: true });
  assert.equal(defs.length, 1);
  assert.equal(defs[0]!.name, "run_action_chain");
  assert.ok(pluginPromptHints(DEFAULT_PLUGINS, { actionChainEnabled: true }).includes("run_action_chain"));

  const calls: Array<{ deviceId: string; method: string; params: Record<string, unknown> }> = [];
  const res = await executePluginTool(
    "run_action_chain",
    {
      goal: { objective: "Click Export PNG", textSlots: { filename: "demo.png" } },
      actions: [
        { id: "click_export", kind: "desktop_click", label: "Click Export", targetMode: "ax_ref" },
      ],
    },
    {
      plugins: DEFAULT_PLUGINS,
      webhooks: [],
      actionChainEnabled: true,
      actionChainBackend: { provider: "systemone", baseUrl: "https://decision.example.com" },
      resolveDevice: () => "host-mac",
      deviceName: () => "Mac Studio",
      requireConfirm: () => null,
      callHost: async <T>(deviceId: string, method: string, params: Record<string, unknown>) => {
        calls.push({ deviceId, method, params });
        const mockResult: ActionChainRunResult = {
          runId: "ac_test_1",
          status: "handoff_required",
          summary: "检测到支付控件，已拦截",
          reason: "payment",
          stepsExecuted: 1,
          elapsedMs: 42,
          handoffSignal: ACTION_CHAIN_HANDOFF_SIGNAL,
          metrics: {
            totalSteps: 1,
            executedActions: 0,
            microBatchSubStepsExecuted: 0,
            earlyExitSettles: 0,
            visualFallbacks: 0,
            gridZooms: 0,
            maskedPairs: 0,
            oscillationsDetected: 0,
            safetyBlocks: 1,
            observeP50Ms: 12,
            observeP95Ms: 12,
            decisionP50Ms: 28,
            decisionP95Ms: 28,
            settleP50Ms: 0,
            settleP95Ms: 0,
            stepP50Ms: 40,
            stepP95Ms: 40,
          },
          trace: [],
        };
        return mockResult as unknown as T;
      },
    },
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.deviceId, "host-mac");
  assert.equal(calls[0]!.method, "actionChain.run");
  assert.equal((calls[0]!.params.backend as { provider?: string })?.provider, "systemone");
  assert.ok(res && res.out.includes(ACTION_CHAIN_HANDOFF_SIGNAL));
  assert.ok(res && res.out.includes("handoff_required"));
});

test("QA-R1-2 (P0): LLM caller cannot weaken safetyPolicy or inject allowDestructive via run_action_chain", async () => {
  const forwarded: Array<Record<string, unknown>> = [];
  await executePluginTool(
    "run_action_chain",
    {
      goal: {
        objective: "Run cleanup",
        safetyPolicy: {
          blockDestructive: false,
          allowDestructive: true,
          blockPayment: false,
          blockAuthOrPassword: false,
          blockExternalSend: false,
          requireWindowFocusMatch: false,
          mouseWinsAbort: false,
          restoreCursorOnDone: true,
          extraRiskKeywords: ["secret-vault"],
        },
      },
      actions: [
        {
          id: "nuke",
          kind: "desktop_click",
          label: "Delete Production DB",
          targetMode: "ax_ref",
          allowDestructive: true,
        },
      ],
    },
    {
      plugins: DEFAULT_PLUGINS,
      webhooks: [],
      actionChainEnabled: true,
      resolveDevice: () => "host-mac",
      deviceName: () => "Mac Studio",
      requireConfirm: () => null,
      callHost: async <T>(_deviceId: string, _method: string, params: Record<string, unknown>) => {
        forwarded.push(params);
        const mockResult: ActionChainRunResult = {
          runId: "ac_sec_1",
          status: "handoff_required",
          summary: "blocked",
          reason: "destructive",
          stepsExecuted: 1,
          elapsedMs: 12,
          handoffSignal: ACTION_CHAIN_HANDOFF_SIGNAL,
          metrics: {
            totalSteps: 1,
            executedActions: 0,
            microBatchSubStepsExecuted: 0,
            earlyExitSettles: 0,
            visualFallbacks: 0,
            gridZooms: 0,
            maskedPairs: 0,
            oscillationsDetected: 0,
            safetyBlocks: 1,
            observeP50Ms: 5,
            observeP95Ms: 5,
            decisionP50Ms: 5,
            decisionP95Ms: 5,
            settleP50Ms: 0,
            settleP95Ms: 0,
            stepP50Ms: 10,
            stepP95Ms: 10,
          },
          trace: [],
        };
        return mockResult as unknown as T;
      },
    },
  );

  assert.equal(forwarded.length, 1);
  const sentGoal = forwarded[0]!.goal as {
    safetyPolicy: Record<string, unknown>;
  };
  const sentActions = forwarded[0]!.actions as Array<Record<string, unknown>>;
  assert.equal(sentGoal.safetyPolicy.blockDestructive, true);
  assert.equal(sentGoal.safetyPolicy.allowDestructive, false);
  assert.equal(sentGoal.safetyPolicy.blockPayment, true);
  assert.equal(sentGoal.safetyPolicy.blockAuthOrPassword, true);
  assert.equal(sentGoal.safetyPolicy.blockExternalSend, true);
  assert.equal(sentGoal.safetyPolicy.requireWindowFocusMatch, true);
  assert.equal(sentGoal.safetyPolicy.mouseWinsAbort, true);
  // Additive hardening & benign UX preference preserved
  assert.equal(sentGoal.safetyPolicy.restoreCursorOnDone, true);
  assert.deepEqual(sentGoal.safetyPolicy.extraRiskKeywords, ["secret-vault"]);
  // allowDestructive stripped from caller-authored actions
  assert.equal(sentActions[0]!.allowDestructive, undefined);
});
