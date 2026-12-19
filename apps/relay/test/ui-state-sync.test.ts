import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import {
  MAX_SYNCED_AGENT_VIEW_MODES,
  MAX_SYNCED_QUOTA_ACKS,
  type ServerFrame,
  type SyncedUiStateV1,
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
    for (let i = frames.length - 1; i >= 0; i -= 1) {
      const f = frames[i]!;
      if (f.type === type && predicate(f as Extract<ServerFrame, { type: T }>)) {
        return f as Extract<ServerFrame, { type: T }>;
      }
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for WS frame ${type}`);
}

test("Relay /v1/ui-state: auth guard, PATCH merge + viewer broadcast, welcome hydration, SQLite restart persistence, monotonic quota acks & LRU caps", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-ui-state-sync-"));
  const dbPath = join(dir, "relay.db");
  const openRelay = () => new Relay({ dbPath, log: () => {}, releasePollIntervalMs: 0 });
  let relay = openRelay();
  let port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const viewerPcA = relay.store.createDevice({ kind: "viewer", name: "Mac Studio" });
  const viewerPcB = relay.store.createDevice({ kind: "viewer", name: "MacBook Pro" });
  const viewerPhone = relay.store.createDevice({ kind: "viewer", name: "iPhone" });

  const api = async (path: string, opts: { token?: string; method?: string; body?: unknown } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: opts.method ?? (opts.body !== undefined ? "PATCH" : "GET"),
      headers: {
        "content-type": "application/json",
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const data = (await res.json().catch(() => ({}))) as { uiState?: SyncedUiStateV1; error?: { code: string } };
    return { status: res.status, data };
  };

  // 1. Auth & validation checks
  assert.equal((await api("/v1/ui-state")).status, 401);
  assert.equal((await api("/v1/ui-state", { token: viewerPcA.token, method: "DELETE" })).status, 405);
  assert.equal(
    (await api("/v1/ui-state", { token: viewerPcA.token, method: "PATCH", body: ["invalid"] })).status,
    400,
  );

  // 2. Connect PC A, PC B, and Phone over WebSocket and verify welcome carries initial uiState
  const connA = await connectViewerWs(port, viewerPcA.token);
  const connB = await connectViewerWs(port, viewerPcB.token);
  const connPhone = await connectViewerWs(port, viewerPhone.token);
  t.after(() => {
    connA.ws.close();
    connB.ws.close();
    connPhone.ws.close();
  });

  const welcomeB = await waitForFrame(connB.frames, "welcome");
  assert.equal(welcomeB.uiState?.version, 1);
  assert.equal(welcomeB.uiState?.rev, 0);

  // 3. PC A switches to ChatUI + sets lastFocus + acknowledges a quota alert -> PC B & Phone get immediate WS broadcast
  const ackKey = "openai:5h窗口:2026-12-20T00:00:00.000Z";
  const patch1 = await api("/v1/ui-state", {
    token: viewerPcA.token,
    method: "PATCH",
    body: {
      defaultAgentViewMode: "chat",
      agentViewModes: { "dev-mac/hc:t1": "chat" },
      lastFocus: {
        workbenchMode: "work",
        selectedAgentKey: "dev-mac/hc:t1",
        selectedSpaceKey: "dev-mac\u0000workspace",
        updatedAt: 10_000,
      },
      acknowledgedQuotaAlerts: { [ackKey]: "warn" },
    },
  });
  assert.equal(patch1.status, 200);
  assert.equal(patch1.data.uiState?.rev, 1);
  assert.equal(patch1.data.uiState?.defaultAgentViewMode, "chat");
  assert.equal(patch1.data.uiState?.lastFocus?.sourceDeviceId, viewerPcA.device.id);

  const pushB = await waitForFrame(connB.frames, "ui_state", (f) => f.uiState.rev === 1);
  const pushPhone = await waitForFrame(connPhone.frames, "ui_state", (f) => f.uiState.rev === 1);
  assert.equal(pushB.uiState.agentViewModes?.["dev-mac/hc:t1"], "chat");
  assert.equal(pushPhone.uiState.lastFocus?.selectedAgentKey, "dev-mac/hc:t1");
  assert.equal(pushPhone.uiState.acknowledgedQuotaAlerts?.[ackKey], "warn");

  // 4. Redundant identical PATCH is a zero-write, zero-broadcast no-op
  const noopPatch = await api("/v1/ui-state", {
    token: viewerPcA.token,
    method: "PATCH",
    body: {
      defaultAgentViewMode: "chat",
      acknowledgedQuotaAlerts: { [ackKey]: "warn" },
    },
  });
  assert.equal(noopPatch.status, 200);
  assert.equal(noopPatch.data.uiState?.rev, 1, "identical PATCH must not increment rev");

  // 5. Phone escalates quota ack to exhausted and overflows LRU bounds -> server enforces 128 caps cleanly
  const manyModes: Record<string, "chat" | "terminal"> = {};
  const manyAcks: Record<string, "warn" | "critical" | "exhausted"> = { [ackKey]: "exhausted" };
  for (let i = 0; i < MAX_SYNCED_AGENT_VIEW_MODES + 10; i += 1) {
    manyModes[`host/hc:a${i}`] = i % 2 === 0 ? "chat" : "terminal";
  }
  for (let i = 0; i < MAX_SYNCED_QUOTA_ACKS + 10; i += 1) {
    manyAcks[`claude:7d:2026-12-${String((i % 28) + 1).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}:00:00.000Z-${i}`] = "warn";
  }
  const patch2 = await api("/v1/ui-state", {
    token: viewerPhone.token,
    method: "PATCH",
    body: {
      agentViewModes: manyModes,
      acknowledgedQuotaAlerts: manyAcks,
    },
  });
  assert.equal(patch2.status, 200);
  assert.equal(patch2.data.uiState?.rev, 2);
  assert.equal(Object.keys(patch2.data.uiState?.agentViewModes ?? {}).length, MAX_SYNCED_AGENT_VIEW_MODES);
  assert.equal(Object.keys(patch2.data.uiState?.acknowledgedQuotaAlerts ?? {}).length, MAX_SYNCED_QUOTA_ACKS);

  // 6. Full Relay restart preserves state from SQLite and delivers it directly on welcome
  connA.ws.close();
  connB.ws.close();
  connPhone.ws.close();
  await relay.close();

  relay = openRelay();
  port = await relay.listen(0, "127.0.0.1");

  const getAfterRestart = await api("/v1/ui-state", { token: viewerPcB.token, method: "GET" });
  assert.equal(getAfterRestart.status, 200);
  assert.equal(getAfterRestart.data.uiState?.rev, 2);
  assert.equal(getAfterRestart.data.uiState?.defaultAgentViewMode, "chat");
  assert.equal(getAfterRestart.data.uiState?.lastFocus?.selectedAgentKey, "dev-mac/hc:t1");

  const connReconnected = await connectViewerWs(port, viewerPcB.token);
  t.after(() => connReconnected.ws.close());
  const welcomeAfterRestart = await waitForFrame(connReconnected.frames, "welcome");
  assert.equal(welcomeAfterRestart.uiState?.rev, 2);
  assert.equal(welcomeAfterRestart.uiState?.defaultAgentViewMode, "chat");
});
