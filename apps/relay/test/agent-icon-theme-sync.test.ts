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

test("Relay agentIconTheme sync: validates input, persists across reload, and broadcasts assistant_settings without assistant_reset", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-agent-icon-theme-sync-"));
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

  // Reject invalid / XSS payloads
  for (const bad of [
    { agentIconTheme: "" },
    { agentIconTheme: "x" },
    { agentIconTheme: "../evil" },
    { agentIconTheme: "<script>alert(1)</script>" },
    { agentIconTheme: "has space" },
    { agentIconTheme: "a".repeat(49) },
    { agentIconTheme: 123 },
  ]) {
    const res = await api("/v1/assistant/settings", { token: viewerA.token, body: bad });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
  }

  // Built-in theme update broadcasts assistant_settings without assistant_reset
  const beforeLen = framesB.length;
  const saveRes = await api("/v1/assistant/settings", {
    token: viewerA.token,
    body: { agentIconTheme: "uniflo-mono" },
  });
  assert.equal(saveRes.status, 200);
  assert.equal(saveRes.body.agentIconTheme, "uniflo-mono");

  await new Promise((r) => setTimeout(r, 30));
  const afterFrames = framesB.slice(beforeLen);
  const settingsFrame = afterFrames.find((f) => f.type === "assistant_settings");
  assert.ok(settingsFrame && settingsFrame.type === "assistant_settings");
  assert.equal(settingsFrame.settings.agentIconTheme, "uniflo-mono");
  assert.equal(afterFrames.some((f) => f.type === "assistant_reset"), false);

  // Custom theme slug accepted & persisted across Relay restart
  const customRes = await api("/v1/assistant/settings", {
    token: viewerA.token,
    body: { agentIconTheme: "my-custom-agents" },
  });
  assert.equal(customRes.status, 200);
  assert.equal(customRes.body.agentIconTheme, "my-custom-agents");

  wsB.close();
  await relay.close();
  relay = openRelay();
  port = await relay.listen(0, "127.0.0.1");

  const reloaded = await api("/v1/assistant/settings", { token: viewerB.token });
  assert.equal(reloaded.status, 200);
  assert.equal(reloaded.body.agentIconTheme, "my-custom-agents");

  const reloadedState = await api("/v1/assistant", { token: viewerB.token });
  assert.equal(reloadedState.status, 200);
  assert.equal(reloadedState.body.settings.agentIconTheme, "my-custom-agents");
});
