import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { createDefaultLiveAvatarRig, type ServerFrame } from "@herdr-pocket/protocol";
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

test("Relay liveAvatarDiyEnabled (default OFF) & liveAvatarRig persist across reload and sync without assistant_reset", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-live-avatar-sync-"));
  const dbPath = join(dir, "relay.db");
  const openRelay = () => new Relay({ dbPath, log: () => {}, releasePollIntervalMs: 0 });
  let relay = openRelay();
  let port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const viewerA = relay.store.createDevice({ kind: "viewer", name: "Mac Studio" });
  const viewerB = relay.store.createDevice({ kind: "viewer", name: "Phone" });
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

  // 1. Default state: liveAvatarDiyEnabled is OFF (falsy/omitted), liveAvatarRig absent.
  const initRes = await api("/v1/assistant/settings", { token: viewerA.token });
  assert.equal(initRes.status, 200);
  assert.equal(Boolean(initRes.body.liveAvatarDiyEnabled), false);
  assert.equal(initRes.body.liveAvatarRig, undefined);

  // 2. Reject invalid / XSS / path-traversal payloads with HTTP 400.
  const validRig = createDefaultLiveAvatarRig("cloud-lamb");
  for (const badBody of [
    { liveAvatarDiyEnabled: "true" },
    { liveAvatarDiyEnabled: 1 },
    { liveAvatarRig: { ...validRig, id: "live-rig:../evil" } },
    { liveAvatarRig: { ...validRig, background: "#000000" } },
    { liveAvatarRig: { ...validRig, appearance: { ...validRig.appearance, hairTintHex: "<script>" } } },
    { avatarId: "live-rig:../traversal" },
  ]) {
    const r = await api("/v1/assistant/settings", { token: viewerA.token, body: badBody });
    assert.equal(r.status, 400, `expected 400 for ${JSON.stringify(badBody)}`);
  }

  // 3. Toggle experimental flag ON + save live rig + set avatarId=live-rig:cloud-lamb -> broadcasts assistant_settings WITHOUT assistant_reset.
  const customRig = {
    ...validRig,
    appearance: {
      ...validRig.appearance,
      hairTintHex: "#F4B8CC",
      irisTintHex: "#4D9BF0",
      accessories: ["glasses", "beret"] as const,
      defaultExpression: "happy" as const,
    },
  };
  const beforeLen = framesB.length;
  const saveRes = await api("/v1/assistant/settings", {
    token: viewerA.token,
    body: {
      liveAvatarDiyEnabled: true,
      liveAvatarRig: customRig,
      avatarId: customRig.id,
    },
  });
  assert.equal(saveRes.status, 200);
  assert.equal(saveRes.body.liveAvatarDiyEnabled, true);
  assert.equal(saveRes.body.avatarId, "live-rig:cloud-lamb");
  assert.equal(saveRes.body.liveAvatarRig?.background, "#FFFFFF");
  assert.equal(saveRes.body.liveAvatarRig?.appearance?.hairTintHex, "#F4B8CC");

  await new Promise((r) => setTimeout(r, 30));
  const afterFrames = framesB.slice(beforeLen);
  const settingsFrame = afterFrames.find((f) => f.type === "assistant_settings");
  assert.ok(settingsFrame && settingsFrame.type === "assistant_settings");
  assert.equal(settingsFrame.settings.liveAvatarDiyEnabled, true);
  assert.equal(settingsFrame.settings.avatarId, "live-rig:cloud-lamb");
  assert.equal(settingsFrame.settings.liveAvatarRig?.presetId, "cloud-lamb");
  assert.equal(
    afterFrames.some((f) => f.type === "assistant_reset"),
    false,
    "live avatar settings change MUST NOT emit assistant_reset",
  );

  // 4. Restart Relay -> verify SQLite durability.
  wsB.close();
  await relay.close();
  relay = openRelay();
  port = await relay.listen(0, "127.0.0.1");

  const reloaded = await api("/v1/assistant/settings", { token: viewerB.token });
  assert.equal(reloaded.status, 200);
  assert.equal(reloaded.body.liveAvatarDiyEnabled, true);
  assert.equal(reloaded.body.avatarId, "live-rig:cloud-lamb");
  assert.equal(reloaded.body.liveAvatarRig?.appearance?.hairTintHex, "#F4B8CC");
  assert.deepEqual(reloaded.body.liveAvatarRig?.appearance?.accessories, ["glasses", "beret"]);

  // 5. Toggle OFF -> persists cleanly without wiping liveAvatarRig.
  const offRes = await api("/v1/assistant/settings", {
    token: viewerA.token,
    body: { liveAvatarDiyEnabled: false },
  });
  assert.equal(offRes.status, 200);
  assert.equal(offRes.body.liveAvatarDiyEnabled, false);
  assert.equal(offRes.body.liveAvatarRig?.id, "live-rig:cloud-lamb");
});
