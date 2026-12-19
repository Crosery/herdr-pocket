import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import {
  ASSISTANT_ONBOARDING_FLOW_VERSION,
  LIVE_AVATAR_BACKGROUND_HEX,
  createDefaultLiveAvatarRig,
  shouldEnterAssistantOnboarding,
  type ServerFrame,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";

const FRAME_WAIT_TIMEOUT_MS = 2_500;
const FRAME_POLL_INTERVAL_MS = 15;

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
        // Ignore malformed non-JSON frames in test listener.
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
  timeoutMs = FRAME_WAIT_TIMEOUT_MS,
): Promise<Extract<ServerFrame, { type: T }>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (let i = frames.length - 1; i >= 0; i--) {
      const frame = frames[i]!;
      if (frame.type === type && predicate(frame as Extract<ServerFrame, { type: T }>)) {
        return frame as Extract<ServerFrame, { type: T }>;
      }
    }
    await new Promise((r) => setTimeout(r, FRAME_POLL_INTERVAL_MS));
  }
  throw new Error(`Timed out waiting for WS frame ${type}`);
}

test("Relay welcome unconditionally carries lifecycle and onboarding/apply persists liveAvatarDiyEnabled + liveAvatarRig without assistant_reset", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-onb-live-avatar-"));
  const dbPath = join(dir, "relay.db");
  const openRelay = () => new Relay({ dbPath, log: () => {}, releasePollIntervalMs: 0 });
  let relay = openRelay();
  let port = await relay.listen(0, "127.0.0.1");

  t.after(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Simulate an existing user upgrading from a pre-lifecycle relay:
  // seed legacy assistant.config (onboardingCompleted: true, no assistant.lifecycle) and boot a fresh Relay on that DB.
  relay.store.putSetting("assistant.config", {
    rev: 3,
    providers: {},
    onboardingCompleted: true,
  });
  await relay.close();
  relay = openRelay();
  port = await relay.listen(0, "127.0.0.1");

  const desktopViewer = relay.store.createDevice({ kind: "viewer", name: "Desktop Viewer" });
  const mobileViewer = relay.store.createDevice({ kind: "viewer", name: "Mobile Viewer" });

  const api = async (path: string, opts: { token: string; method?: string; body?: unknown }) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${opts.token}`,
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
  };

  // 1. Connecting immediately on boot delivers `welcome.lifecycle` with pending status (triggers auto-onboarding right away).
  const vDesktop = await connectViewerWs(port, desktopViewer.token);
  const vMobile = await connectViewerWs(port, mobileViewer.token);
  t.after(() => {
    vDesktop.ws.close();
    vMobile.ws.close();
  });

  const desktopWelcome = await waitForFrame(vDesktop.frames, "welcome");
  const mobileWelcome = await waitForFrame(vMobile.frames, "welcome");
  assert.ok(desktopWelcome.lifecycle, "welcome frame must unconditionally include lifecycle");
  assert.ok(mobileWelcome.lifecycle, "mobile welcome frame must unconditionally include lifecycle");
  assert.equal(desktopWelcome.lifecycle.onboarding.status, "pending");
  assert.equal(desktopWelcome.lifecycle.onboarding.completedVersion, 0);
  assert.equal(shouldEnterAssistantOnboarding(desktopWelcome.lifecycle.onboarding), true);

  // 2. Malformed DIY fields in onboarding/apply are cleanly rejected with 400.
  const badBool = await api("/v1/assistant/onboarding/apply", {
    token: desktopViewer.token,
    body: { liveAvatarDiyEnabled: "yes" },
  });
  assert.equal(badBool.status, 400);

  const badRig = await api("/v1/assistant/onboarding/apply", {
    token: desktopViewer.token,
    body: {
      liveAvatarDiyEnabled: true,
      liveAvatarRig: {
        ...createDefaultLiveAvatarRig("snow-fox"),
        background: "#000000",
      },
    },
  });
  assert.equal(badRig.status, 400);

  // 3. Valid onboarding/apply with experimental DIY avatar opt-in persists atomically and broadcasts without assistant_reset.
  const chosenRig = createDefaultLiveAvatarRig("snow-fox");
  const applied = await api("/v1/assistant/onboarding/apply", {
    token: desktopViewer.token,
    body: {
      name: "雪狐助理",
      avatarId: chosenRig.id,
      liveAvatarDiyEnabled: true,
      liveAvatarRig: chosenRig,
      executionMode: "acp",
      presets: [],
      triggerGreeting: false,
    },
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.body.lifecycle.onboarding.status, "completed");
  assert.equal(applied.body.lifecycle.onboarding.completedVersion, ASSISTANT_ONBOARDING_FLOW_VERSION);
  assert.equal(applied.body.settings.liveAvatarDiyEnabled, true);
  assert.equal(applied.body.settings.liveAvatarRig.presetId, "snow-fox");
  assert.equal(applied.body.settings.liveAvatarRig.background, LIVE_AVATAR_BACKGROUND_HEX);
  assert.equal(applied.body.settings.avatarId, chosenRig.id);
  assert.equal(applied.body.settings.customName, "雪狐助理");

  const mobileLifecyclePush = await waitForFrame(
    vMobile.frames,
    "lifecycle_state",
    (f) => f.lifecycle.onboarding.status === "completed",
  );
  assert.equal(mobileLifecyclePush.lifecycle.onboarding.completedVersion, ASSISTANT_ONBOARDING_FLOW_VERSION);

  const mobileSettingsPush = await waitForFrame(
    vMobile.frames,
    "assistant_settings",
    (f) => f.settings.liveAvatarDiyEnabled === true && f.settings.avatarId === chosenRig.id,
  );
  assert.equal(mobileSettingsPush.settings.liveAvatarRig?.presetId, "snow-fox");

  // Confirm ZERO assistant_reset frames were emitted by appearance/DIY opt-in.
  assert.equal(
    vDesktop.frames.some((f) => f.type === "assistant_reset"),
    false,
    "onboarding DIY avatar opt-in must never trigger assistant_reset on desktop",
  );
  assert.equal(
    vMobile.frames.some((f) => f.type === "assistant_reset"),
    false,
    "onboarding DIY avatar opt-in must never trigger assistant_reset on mobile",
  );

  // 4. Restart Relay from SQLite: next launch welcome shows completed onboarding (never re-opens) & preserves DIY avatar.
  vDesktop.ws.close();
  vMobile.ws.close();
  await relay.close();

  relay = openRelay();
  port = await relay.listen(0, "127.0.0.1");
  const vReconnected = await connectViewerWs(port, desktopViewer.token);
  t.after(() => vReconnected.ws.close());

  const reconnectWelcome = await waitForFrame(vReconnected.frames, "welcome");
  assert.ok(reconnectWelcome.lifecycle);
  assert.equal(reconnectWelcome.lifecycle.onboarding.status, "completed");
  assert.equal(reconnectWelcome.lifecycle.onboarding.completedVersion, ASSISTANT_ONBOARDING_FLOW_VERSION);
  assert.equal(shouldEnterAssistantOnboarding(reconnectWelcome.lifecycle.onboarding), false);

  const hydratedSettings = await api("/v1/assistant/settings", { token: desktopViewer.token });
  assert.equal(hydratedSettings.status, 200);
  assert.equal(hydratedSettings.body.liveAvatarDiyEnabled, true);
  assert.equal(hydratedSettings.body.liveAvatarRig?.presetId, "snow-fox");
  assert.equal(hydratedSettings.body.avatarId, chosenRig.id);
});

test("Relay onboarding skip settles current version so subsequent launches never re-trigger auto-onboarding", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-onb-skip-"));
  const dbPath = join(dir, "relay.db");
  const relay = new Relay({ dbPath, log: () => {}, releasePollIntervalMs: 0 });
  const port = await relay.listen(0, "127.0.0.1");

  t.after(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const viewer = relay.store.createDevice({ kind: "viewer", name: "Viewer" });
  const skipRes = await fetch(`http://127.0.0.1:${port}/v1/lifecycle/onboarding`, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${viewer.token}`,
    },
    body: JSON.stringify({ status: "skipped", lastStep: "identity" }),
  });
  assert.equal(skipRes.status, 200);

  const conn = await connectViewerWs(port, viewer.token);
  t.after(() => conn.ws.close());
  const welcome = await waitForFrame(conn.frames, "welcome");
  assert.ok(welcome.lifecycle);
  assert.equal(welcome.lifecycle.onboarding.status, "skipped");
  assert.equal(welcome.lifecycle.onboarding.completedVersion, ASSISTANT_ONBOARDING_FLOW_VERSION);
  assert.equal(shouldEnterAssistantOnboarding(welcome.lifecycle.onboarding), false);
});
