import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import type { ServerFrame } from "@herdr-pocket/protocol";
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

test("Relay global appearance sync: avatarId, customName & statusIndicatorSkin persist across reload, broadcast assistant_settings without assistant_reset, validate inputs, and preserve confirm reset behavior", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-appearance-sync-0330-"));
  const dbPath = join(dir, "relay.db");
  const openRelay = () => new Relay({ dbPath, log: () => {}, releasePollIntervalMs: 0 });
  let relay = openRelay();
  let port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const viewerA = relay.store.createDevice({ kind: "viewer", name: "Mac Desktop" });
  const viewerB = relay.store.createDevice({ kind: "viewer", name: "iPhone" });
  const host = relay.store.createDevice({ kind: "host", name: "Mac Host" });

  const { ws: wsB, frames: framesB } = await connectViewerWs(port, viewerB.token);
  t.after(() => wsB.close());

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

  // 1. Validation & auth checks.
  assert.equal((await api("/v1/assistant/settings", { token: host.token, body: { avatarId: "kuro-cat" } })).status, 401);
  assert.equal((await api("/v1/assistant/settings", { token: viewerA.token, body: {} })).status, 400);
  for (const badBody of [
    { avatarId: "" },
    { avatarId: "../evil" },
    { avatarId: "has space" },
    { avatarId: "a".repeat(65) },
    { customName: 123 },
    { statusIndicatorSkin: "neon-invalid" },
  ]) {
    const r = await api("/v1/assistant/settings", { token: viewerA.token, body: badBody });
    assert.equal(r.status, 400, `expected 400 for ${JSON.stringify(badBody)}`);
  }

  // 2. Appearance-only update broadcasts assistant_settings immediately WITHOUT assistant_reset.
  const beforeLen = framesB.length;
  const saveRes = await api("/v1/assistant/settings", {
    token: viewerA.token,
    body: { avatarId: "kuro-cat", customName: "  小黑猫  ", statusIndicatorSkin: "radar" },
  });
  assert.equal(saveRes.status, 200);
  assert.equal(saveRes.body.avatarId, "kuro-cat");
  assert.equal(saveRes.body.customName, "小黑猫");
  assert.equal(saveRes.body.statusIndicatorSkin, "radar");

  await new Promise((r) => setTimeout(r, 30));
  const afterAppearance = framesB.slice(beforeLen);
  const settingsFrame = afterAppearance.find((f) => f.type === "assistant_settings");
  assert.ok(settingsFrame && settingsFrame.type === "assistant_settings", "connected viewer must receive assistant_settings WS frame");
  assert.equal(settingsFrame.by, "Mac Desktop");
  assert.equal(settingsFrame.settings.avatarId, "kuro-cat");
  assert.equal(settingsFrame.settings.customName, "小黑猫");
  assert.equal(settingsFrame.settings.statusIndicatorSkin, "radar");
  assert.equal(
    afterAppearance.some((f) => f.type === "assistant_reset"),
    false,
    "appearance-only update must NOT emit assistant_reset",
  );

  // 3. Returned in both GET /v1/assistant and GET /v1/assistant/settings.
  const stateRes = await api("/v1/assistant", { token: viewerB.token });
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.body.settings.avatarId, "kuro-cat");
  assert.equal(stateRes.body.settings.customName, "小黑猫");
  assert.equal(stateRes.body.settings.statusIndicatorSkin, "radar");

  const getSettingsRes = await api("/v1/assistant/settings", { token: viewerB.token });
  assert.equal(getSettingsRes.status, 200);
  assert.equal(getSettingsRes.body.avatarId, "kuro-cat");
  assert.equal(getSettingsRes.body.customName, "小黑猫");
  assert.equal(getSettingsRes.body.statusIndicatorSkin, "radar");

  // 4. Clearing customName to "" persists and broadcasts cleanly without assistant_reset.
  const beforeClear = framesB.length;
  const clearRes = await api("/v1/assistant/settings", {
    token: viewerA.token,
    body: { customName: "" },
  });
  assert.equal(clearRes.status, 200);
  assert.equal(clearRes.body.customName, "");
  await new Promise((r) => setTimeout(r, 25));
  const clearFrames = framesB.slice(beforeClear);
  const clearSettingsFrame = clearFrames.find((f) => f.type === "assistant_settings");
  assert.ok(clearSettingsFrame && clearSettingsFrame.type === "assistant_settings");
  assert.equal(clearSettingsFrame.settings.customName, "");
  assert.equal(clearFrames.some((f) => f.type === "assistant_reset"), false);

  // Restore non-empty nickname before restart check.
  await api("/v1/assistant/settings", { token: viewerA.token, body: { customName: "小黑猫" } });

  // 5. Behavior update (`confirm`) still emits assistant_reset AND assistant_settings.
  const beforeConfirm = framesB.length;
  const confirmRes = await api("/v1/assistant/settings", {
    token: viewerA.token,
    body: { confirm: "always" },
  });
  assert.equal(confirmRes.status, 200);
  assert.equal(confirmRes.body.confirm, "always");
  await new Promise((r) => setTimeout(r, 25));
  const confirmFrames = framesB.slice(beforeConfirm);
  assert.equal(confirmFrames.some((f) => f.type === "assistant_reset"), true, "confirm change must still emit assistant_reset");
  assert.equal(confirmFrames.some((f) => f.type === "assistant_settings"), true, "confirm change must also emit assistant_settings");

  // 6. Restart Relay -> verify full SQLite durability across reload.
  wsB.close();
  await relay.close();
  relay = openRelay();
  port = await relay.listen(0, "127.0.0.1");

  const reloadedState = await api("/v1/assistant", { token: viewerB.token });
  assert.equal(reloadedState.status, 200);
  assert.equal(reloadedState.body.settings.avatarId, "kuro-cat");
  assert.equal(reloadedState.body.settings.customName, "小黑猫");
  assert.equal(reloadedState.body.settings.statusIndicatorSkin, "radar");
  assert.equal(reloadedState.body.settings.confirm, "always");

  const reloadedSettings = await api("/v1/assistant/settings", { token: viewerB.token });
  assert.equal(reloadedSettings.status, 200);
  assert.equal(reloadedSettings.body.avatarId, "kuro-cat");
  assert.equal(reloadedSettings.body.customName, "小黑猫");
  assert.equal(reloadedSettings.body.statusIndicatorSkin, "radar");
});
