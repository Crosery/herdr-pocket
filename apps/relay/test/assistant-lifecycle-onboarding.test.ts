import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import {
  ASSISTANT_ONBOARDING_FLOW_VERSION,
  MAX_FEATURE_ANNOUNCEMENT_RECEIPTS,
  shouldEnterAssistantOnboarding,
  type ServerFrame,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";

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

async function waitForFrame<T extends ServerFrame["type"]>(
  frames: ServerFrame[],
  type: T,
  predicate: (frame: Extract<ServerFrame, { type: T }>) => boolean = () => true,
  timeoutMs = 2_000,
): Promise<Extract<ServerFrame, { type: T }>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (let i = frames.length - 1; i >= 0; i--) {
      const f = frames[i]!;
      if (f.type === type && predicate(f as Extract<ServerFrame, { type: T }>)) {
        return f as Extract<ServerFrame, { type: T }>;
      }
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for WS frame ${type}`);
}

test("Relay lifecycle & onboarding: legacy user upgrade enrolls once, cross-device WS sync, SQLite restart persistence, concurrent idempotence, and bounded announcements", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-lifecycle-onboarding-"));
  const dbPath = join(dir, "relay.db");
  const openRelay = () => new Relay({ dbPath, log: () => {}, releasePollIntervalMs: 0 });
  let relay = openRelay();
  let port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Simulate an existing user upgrading from an older relay that already stored legacy onboardingCompleted: true
  relay.store.putSetting("assistant.config", {
    rev: 4,
    providers: {},
    onboardingCompleted: true,
  });

  const viewerDesktop = relay.store.createDevice({ kind: "viewer", name: "Mac Desktop" });
  const viewerPhone = relay.store.createDevice({ kind: "viewer", name: "iPhone" });

  const api = async (path: string, opts: { token?: string; method?: string; body?: unknown } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
      headers: {
        "content-type": "application/json",
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
  };

  // 1. Auth required for lifecycle routes
  assert.equal((await api("/v1/lifecycle")).status, 401);
  assert.equal((await api("/v1/lifecycle/onboarding", { method: "PATCH", body: { status: "skipped" } })).status, 401);
  assert.equal(
    (await api("/v1/lifecycle/announcements/test-1", { method: "PUT", body: { version: 1, outcome: "seen" } })).status,
    401,
  );

  // 2. Upgraded existing user connects via WS -> welcome.lifecycle has completedVersion === 0 -> enters onboarding once
  const connDesktop = await connectViewerWs(port, viewerDesktop.token);
  const connPhone = await connectViewerWs(port, viewerPhone.token);
  t.after(() => {
    connDesktop.ws.close();
    connPhone.ws.close();
  });

  const welcomeDesktop = await waitForFrame(connDesktop.frames, "welcome");
  assert.ok(welcomeDesktop.lifecycle, "welcome frame must include lifecycle");
  assert.equal(welcomeDesktop.lifecycle.onboarding.flowVersion, ASSISTANT_ONBOARDING_FLOW_VERSION);
  assert.equal(welcomeDesktop.lifecycle.onboarding.completedVersion, 0);
  assert.equal(welcomeDesktop.lifecycle.onboarding.status, "pending");
  assert.equal(shouldEnterAssistantOnboarding(welcomeDesktop.lifecycle.onboarding), true);

  // 3. Step progress PATCH updates server & broadcasts lifecycle_state to other devices
  const stepRes = await api("/v1/lifecycle/onboarding", {
    token: viewerDesktop.token,
    method: "PATCH",
    body: { status: "in_progress", lastStep: "engine", chosenMode: "acp" },
  });
  assert.equal(stepRes.status, 200);
  assert.equal(stepRes.body.lifecycle.onboarding.status, "in_progress");
  assert.equal(stepRes.body.lifecycle.onboarding.lastStep, "engine");
  assert.equal(stepRes.body.lifecycle.onboarding.chosenMode, "acp");

  const phoneProgress = await waitForFrame(
    connPhone.frames,
    "lifecycle_state",
    (f) => f.lifecycle.onboarding.lastStep === "engine",
  );
  assert.equal(phoneProgress.lifecycle.onboarding.status, "in_progress");

  // Validation rejects invalid lifecycle fields
  assert.equal(
    (await api("/v1/lifecycle/onboarding", { token: viewerDesktop.token, method: "PATCH", body: { status: "bogus" } })).status,
    400,
  );
  assert.equal(
    (await api("/v1/lifecycle/onboarding", { token: viewerDesktop.token, method: "PATCH", body: { lastStep: "step99" } })).status,
    400,
  );

  // 4. Concurrent storm of 12 POST /v1/assistant/onboarding/apply calls: zero 409s, 1 preset seed, 1 greeting
  const concurrentApplies = await Promise.all(
    Array.from({ length: 12 }, (_, idx) =>
      api("/v1/assistant/onboarding/apply", {
        token: idx % 2 === 0 ? viewerDesktop.token : viewerPhone.token,
        body: {
          name: "阿柚",
          avatarId: "kuro-cat",
          executionMode: "acp",
          acp: {
            harness: "claude",
            model: "claude-sonnet-4-6",
            effort: "high",
            permissionMode: "auto",
            fallbackToModel: true,
          },
          subAssistant: {
            enabled: true,
            autoMemory: true,
            autoCalendar: true,
            autoWake: true,
          },
          presets: ["daily_memory_digest"],
          triggerGreeting: true,
        },
      }),
    ),
  );
  for (const res of concurrentApplies) {
    assert.equal(res.status, 200, `concurrent onboarding apply must succeed cleanly, got ${JSON.stringify(res.body)}`);
    assert.equal(res.body.lifecycle.onboarding.status, "completed");
    assert.equal(res.body.lifecycle.onboarding.completedVersion, ASSISTANT_ONBOARDING_FLOW_VERSION);
  }
  const totalSeeded = concurrentApplies.reduce((sum, r) => sum + Number(r.body.seededTasks || 0), 0);
  const totalGreetings = concurrentApplies.reduce((sum, r) => sum + (r.body.greetingCreated ? 1 : 0), 0);
  assert.equal(totalSeeded, 1, "preset task must be seeded strictly once across concurrent applies");
  assert.equal(totalGreetings, 1, "opening greeting must be created strictly once across concurrent applies");

  // Verify phone received lifecycle_state completed + assistant_settings + greeting item
  const phoneCompleted = await waitForFrame(
    connPhone.frames,
    "lifecycle_state",
    (f) => f.lifecycle.onboarding.status === "completed",
  );
  assert.equal(shouldEnterAssistantOnboarding(phoneCompleted.lifecycle.onboarding), false);
  const phoneSettings = await waitForFrame(
    connPhone.frames,
    "assistant_settings",
    (f) => f.settings.avatarId === "kuro-cat" && f.settings.customName === "阿柚",
  );
  assert.equal(phoneSettings.settings.customName, "阿柚");

  // Verify out-of-order stale PATCH cannot regress completed state back to in_progress
  const staleRes = await api("/v1/lifecycle/onboarding", {
    token: viewerPhone.token,
    method: "PATCH",
    body: { status: "in_progress", lastStep: "identity" },
  });
  assert.equal(staleRes.status, 200);
  assert.equal(staleRes.body.lifecycle.onboarding.status, "completed");
  assert.equal(shouldEnterAssistantOnboarding(staleRes.body.lifecycle.onboarding), false);

  // 5. Resetting assistant model config must NOT wipe assistant.lifecycle
  const cfgBeforeReset = await api("/v1/assistant/config", { token: viewerDesktop.token });
  const resetCfgRes = await api("/v1/assistant/config", {
    token: viewerDesktop.token,
    body: { rev: cfgBeforeReset.body.rev, reset: true },
  });
  assert.equal(resetCfgRes.status, 200);
  const lifeAfterConfigReset = await api("/v1/lifecycle", { token: viewerDesktop.token });
  assert.equal(lifeAfterConfigReset.body.lifecycle.onboarding.status, "completed");
  assert.equal(lifeAfterConfigReset.body.lifecycle.onboarding.completedVersion, 1);

  // 6. Announcements PUT validates inputs, enforces 64-entry bound, and persists
  assert.equal(
    (await api("/v1/lifecycle/announcements/bad%20id", { token: viewerDesktop.token, method: "PUT", body: { version: 1, outcome: "seen" } })).status,
    400,
  );
  assert.equal(
    (await api("/v1/lifecycle/announcements/a1", { token: viewerDesktop.token, method: "PUT", body: { version: 0, outcome: "seen" } })).status,
    400,
  );
  assert.equal(
    (await api("/v1/lifecycle/announcements/a1", { token: viewerDesktop.token, method: "PUT", body: { version: 1, outcome: "invalid" } })).status,
    400,
  );
  for (let i = 1; i <= MAX_FEATURE_ANNOUNCEMENT_RECEIPTS + 11; i++) {
    const r = await api(`/v1/lifecycle/announcements/release-note-${String(i).padStart(3, "0")}`, {
      token: viewerDesktop.token,
      method: "PUT",
      body: { version: 1, outcome: i % 2 === 0 ? "dismissed" : "acted" },
    });
    assert.equal(r.status, 200);
    assert.ok(Object.keys(r.body.lifecycle.announcements).length <= MAX_FEATURE_ANNOUNCEMENT_RECEIPTS);
  }

  // 7. Full SQLite restart preserves completed onboarding + announcements + greeting
  connDesktop.ws.close();
  connPhone.ws.close();
  await relay.close();

  relay = openRelay();
  port = await relay.listen(0, "127.0.0.1");

  const connReload = await connectViewerWs(port, viewerDesktop.token);
  t.after(() => connReload.ws.close());
  const welcomeReload = await waitForFrame(connReload.frames, "welcome");
  assert.equal(welcomeReload.lifecycle?.onboarding.status, "completed");
  assert.equal(welcomeReload.lifecycle?.onboarding.completedVersion, ASSISTANT_ONBOARDING_FLOW_VERSION);
  assert.equal(shouldEnterAssistantOnboarding(welcomeReload.lifecycle?.onboarding), false);
  assert.equal(Object.keys(welcomeReload.lifecycle?.announcements ?? {}).length, MAX_FEATURE_ANNOUNCEMENT_RECEIPTS);

  const threadAfterRestart = await api("/v1/assistant", { token: viewerDesktop.token });
  assert.equal(threadAfterRestart.status, 200);
  const greetings = (threadAfterRestart.body.items ?? []).filter((i: any) => i.id === "onboarding-greeting-v1");
  assert.equal(greetings.length, 1, "greeting persists once across restart");
  assert.ok(String(greetings[0].text).includes("阿柚"), "greeting uses claimed assistant name");
});
