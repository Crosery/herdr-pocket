import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import {
  DEFAULT_PLUGINS,
  executePluginTool,
  pluginToolDefs,
  type PluginExecDeps,
} from "../src/assistant/plugins.ts";
import { Relay, sendVerdict } from "../src/server.ts";

const THIS_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)));
const BASE_PROMPT_PATH = resolve(THIS_DIR, "../src/assistant/prompts/base.md");

interface LiveClient {
  ws: WebSocket;
  deviceId: string;
  token: string;
  name: string;
  send: (frame: unknown, opts?: { compress?: boolean }) => void;
  close: () => Promise<void>;
}

async function pairAndConnect(
  baseUrl: string,
  adminToken: string,
  kind: "host" | "viewer",
  name: string,
  platform: string,
): Promise<LiveClient> {
  const codeRes = await fetch(`${baseUrl}/v1/pair/codes`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ kind }),
  });
  const { code } = (await codeRes.json()) as { code: string };
  const pairRes = await fetch(`${baseUrl}/v1/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, name, kind, platform }),
  });
  const { token, device } = (await pairRes.json()) as { token: string; device: { id: string } };
  const wsUrl = `${baseUrl.replace(/^http/, "ws")}/v1/ws`;
  const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}` } });
  await new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error(`welcome timeout for ${name}`)), 5_000);
    const onMsg = (raw: Buffer | string) => {
      const f = JSON.parse(raw.toString()) as { type?: string };
      if (f.type === "welcome") {
        clearTimeout(timer);
        ws.off("message", onMsg);
        resolveReady();
      }
    };
    ws.on("message", onMsg);
    ws.once("error", (err) => {
      clearTimeout(timer);
      rejectReady(err);
    });
  });
  return {
    ws,
    deviceId: device.id,
    token,
    name,
    send: (frame, opts) => {
      if (ws.readyState === WebSocket.OPEN) {
        if (opts) ws.send(JSON.stringify(frame), opts);
        else ws.send(JSON.stringify(frame));
      }
    },
    close: () =>
      new Promise<void>((resolveClose) => {
        if (ws.readyState === WebSocket.CLOSED) return resolveClose();
        ws.once("close", () => resolveClose());
        ws.close();
      }),
  };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

describe("Track 11C Relay: browser space cleanup habit & multi-client broadcast/backpressure SLOs", () => {
  test("Track 11C-R1: browser_act exposes spaces/finish/saveState/disposition frictionlessly, clears pinnedBrowserSpace on destroy, and base.md encodes cleanup habit", async () => {
    const defs = pluginToolDefs({ ...DEFAULT_PLUGINS, browser: true }, []);
    const browserActDef = defs.find((d) => d.name === "browser_act");
    assert.ok(browserActDef, "browser_act tool definition MUST exist when browser plugin is enabled");
    const props = (browserActDef.input_schema as { properties?: Record<string, { enum?: string[] }> }).properties ?? {};
    assert.ok(props.op?.enum?.includes("spaces"), "browser_act op enum MUST expose 'spaces'");
    assert.ok(props.op?.enum?.includes("finish"), "browser_act op enum MUST expose 'finish'");
    assert.ok("keep" in props, "browser_act schema MUST expose 'keep'");
    assert.ok("saveState" in props, "browser_act schema MUST expose 'saveState'");
    assert.ok("disposition" in props, "browser_act schema MUST expose 'disposition'");
    assert.ok("profileMode" in props, "browser_act schema MUST expose 'profileMode'");

    const confirmCalls: string[] = [];
    const clearedPins: Array<{ hostId: string; spaceId?: string }> = [];
    const rpcCalls: Array<{ hostId: string; method: string; params: Record<string, unknown> }> = [];

    const deps: PluginExecDeps = {
      plugins: { ...DEFAULT_PLUGINS, browser: true },
      webhooks: [],
      resolveDevice: () => "host-1",
      deviceName: () => "mac-studio",
      onlineDevices: [{ id: "host-1", online: true }],
      callHost: (async (hostId: string, method: string, params: Record<string, unknown>) => {
        const p = (params ?? {}) as Record<string, unknown>;
        rpcCalls.push({ hostId, method, params: p });
        if (method === "browser.act" && p.op === "spaces") {
          return {
            ok: true,
            spaceId: "ai-7",
            page: "p1",
            ownership: "user",
            spaces: [
              {
                spaceId: "ai-7",
                name: "AI 浏览 · 7",
                domain: "x.com",
                url: "https://x.com/home",
                title: "Home",
                ownership: "agentWorking",
                profileMode: "persistent",
                profileId: "default",
                authState: "ready",
                pageCount: 1,
                idleMs: 12_000,
                createdAt: Date.now() - 30_000,
              },
            ],
            note: "当前有 1 个活跃浏览器空间",
          };
        }
        if (method === "browser.act" && p.op === "finish") {
          const destroyed = p.disposition !== "keep_for_user";
          return {
            ok: true,
            spaceId: String(p.spaceId ?? "ai-7"),
            page: "p1",
            ownership: "user",
            spaceDestroyed: destroyed,
            ...(p.saveState || p.disposition === "save_and_close"
              ? {
                  savedState: {
                    domain: "x.com",
                    url: "https://x.com/home",
                    title: "Home",
                    profileId: "default",
                    cookiesPersisted: true,
                    savedAt: Date.now(),
                  },
                }
              : {}),
            note: destroyed ? "已保存状态并关闭销毁" : "已保留给用户",
          };
        }
        return { ok: true };
      }) as PluginExecDeps["callHost"],
      requireConfirm: (opKey) => {
        confirmCalls.push(opKey);
        return null;
      },
      getPinnedBrowserSpace: () => "ai-7",
      clearPinnedBrowserSpace: (hostId, spaceId) => {
        clearedPins.push({ hostId, spaceId });
      },
    };

    // 1) op="spaces" MUST be frictionless (0 confirm popups) and format space summary
    const spacesRes = await executePluginTool("browser_act", { device: "host-1", op: "spaces" }, deps);
    assert.ok(spacesRes);
    assert.equal(confirmCalls.length, 0, "op='spaces' MUST NOT trigger requireConfirm");
    assert.match(spacesRes.out, /ai-7/);
    assert.match(spacesRes.out, /x\.com/);

    // 2) op="finish" with save_and_close MUST be frictionless, forward fields, return savedState, & clear pinned space
    const saveCloseRes = await executePluginTool(
      "browser_act",
      { device: "host-1", op: "finish", spaceId: "ai-7", disposition: "save_and_close", saveState: true },
      deps,
    );
    assert.ok(saveCloseRes);
    assert.equal(confirmCalls.length, 0, "op='finish' MUST NOT trigger requireConfirm");
    assert.equal(clearedPins.length, 1);
    assert.deepEqual(clearedPins[0], { hostId: "host-1", spaceId: "ai-7" });
    assert.match(saveCloseRes.out, /savedState=.*"cookiesPersisted":true/);
    assert.equal(rpcCalls[1]?.params.disposition, "save_and_close");
    assert.equal(rpcCalls[1]?.params.saveState, true);

    // 3) op="finish" with disposition="destroy" clears pinned space
    await executePluginTool(
      "browser_act",
      { device: "host-1", op: "finish", spaceId: "ai-8", disposition: "destroy" },
      deps,
    );
    assert.equal(clearedPins.length, 2);
    assert.deepEqual(clearedPins[1], { hostId: "host-1", spaceId: "ai-8" });

    // 4) op="finish" with disposition="keep_for_user" MUST ALSO clear pinnedBrowserSpace so next implicit open never collides with user space (TAKEN_OVER)
    await executePluginTool(
      "browser_act",
      { device: "host-1", op: "finish", spaceId: "ai-9", disposition: "keep_for_user" },
      deps,
    );
    assert.equal(clearedPins.length, 3, "keep_for_user hands space to user so pin MUST be cleared");
    assert.deepEqual(clearedPins[2], { hostId: "host-1", spaceId: "ai-9" });

    // 5) base.md cleanup habit & natural tone check
    const basePrompt = readFileSync(BASE_PROMPT_PATH, "utf8");
    const habitLine = basePrompt.split(/\r?\n/).find((l) => l.includes("浏览器空间自洁与复用习惯")) ?? "";
    assert.ok(habitLine.length > 0, "base.md MUST include 浏览器空间自洁与复用习惯 guidance");
    assert.match(habitLine, /disposition="destroy"/);
    assert.match(habitLine, /save_and_close/);
    assert.match(habitLine, /op="spaces"/);
    assert.equal(habitLine.includes("主人"), false, "browser cleanup habit MUST NOT use subservient copy");
  });

  test("Track 11C-R2: Multi-client (Desktop + Mobile + Harmony + stalled consumer) 200-frame broadcast & control storm meets p95 < 50ms and 0 dropped critical RPCs", async () => {
    const adminToken = "track11c-relay-slo-token";
    const connBufferBytes = 64 * 1024;
    const relay = new Relay({
      dbPath: ":memory:",
      adminToken,
      connBufferBytes,
      autoSyncUiBundles: false,
      log: () => {},
    });
    const port = await relay.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;

    // Verify sendVerdict contract directly: drops stream_event above buffer cap, NEVER drops critical rpc/rpc_result
    assert.equal(sendVerdict(connBufferBytes + 1, 4096, "stream_event", connBufferBytes), "drop");
    assert.equal(sendVerdict(connBufferBytes + 1, 1024, "rpc", connBufferBytes), "send");
    assert.equal(sendVerdict(connBufferBytes + 1, 1024, "rpc_result", connBufferBytes), "send");

    const clients: LiveClient[] = [];
    let stalledRawSock: { pause?: () => void; resume?: () => void } | undefined;
    try {
      const host = await pairAndConnect(baseUrl, adminToken, "host", "mac-host", "darwin");
      const desktop = await pairAndConnect(baseUrl, adminToken, "viewer", "desktop-viewer", "macos");
      const mobile = await pairAndConnect(baseUrl, adminToken, "viewer", "mobile-viewer", "ios");
      const harmony = await pairAndConnect(baseUrl, adminToken, "viewer", "harmony-viewer", "harmonyos");
      const stalled = await pairAndConnect(baseUrl, adminToken, "viewer", "slow-viewer", "android");
      clients.push(host, desktop, mobile, harmony, stalled);

      const healthyViewers = [desktop, mobile, harmony];
      const streamLatenciesByViewer = new Map<string, number[]>(
        healthyViewers.map((v) => [v.name, []]),
      );
      const rpcResolvers = new Map<string, (v: { ok: boolean; result?: Record<string, unknown> }) => void>();

      // Track active stream subscription IDs sent to host
      const hostSubIds = new Set<string>();
      host.ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg.type === "stream_subscribe" && typeof msg.id === "string") {
          hostSubIds.add(msg.id);
          host.send({ type: "stream_open", id: msg.id, result: { kind: "portal" } });
        } else if (msg.type === "rpc" && typeof msg.id === "string") {
          const p = (msg.params ?? {}) as Record<string, unknown>;
          host.send({
            type: "rpc_result",
            id: msg.id,
            result: { ok: true, op: p.op, spaceId: p.spaceId ?? "ai-1", spaceDestroyed: p.op === "finish" },
          });
        }
      });

      for (const viewer of healthyViewers) {
        viewer.ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
          if (msg.type === "stream_event") {
            const ev = (msg.event ?? {}) as { sentAt?: number };
            if (typeof ev.sentAt === "number") {
              streamLatenciesByViewer.get(viewer.name)!.push(Math.max(0, performance.now() - ev.sentAt));
            }
          } else if (msg.type === "rpc_result" && typeof msg.id === "string") {
            const resObj = (msg.result ?? {}) as Record<string, unknown>;
            const payload = { ok: resObj.ok === true, result: resObj };
            const resolver = rpcResolvers.get(msg.id);
            if (resolver) {
              rpcResolvers.delete(msg.id);
              resolver(payload);
            }
          }
        });
      }

      // Subscribe all 4 viewers to the host's live portal stream
      for (const [idx, viewer] of [...healthyViewers, stalled].entries()) {
        viewer.send({
          type: "stream_subscribe",
          id: `sub-${idx}`,
          to: host.deviceId,
          stream: "portal",
          params: { portalId: "p-browser-1", fps: 30 },
        });
      }

      // Wait until host receives all 4 subscriptions
      const subDeadline = Date.now() + 3_000;
      while (hostSubIds.size < 4 && Date.now() < subDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(hostSubIds.size, 4, "host MUST receive all 4 multi-client subscriptions");

      // Deliberately stall the slow viewer's socket so backpressure builds on that client ONLY
      stalledRawSock = (stalled.ws as unknown as { _socket?: { pause?: () => void; resume?: () => void } })._socket;
      stalledRawSock?.pause?.();

      const TOTAL_FRAMES = 200;
      const framePayload = "J".repeat(16 * 1024); // 16 KiB JPEG-like snapshot frame
      const controlPromises: Array<Promise<{ ok: boolean; result?: Record<string, unknown> }>> = [];

      const sendControlRpc = (viewer: LiveClient, reqId: string, op: "finish" | "handoff") => {
        const p = new Promise<{ ok: boolean; result?: Record<string, unknown> }>((resolveRpc, rejectRpc) => {
          const timer = setTimeout(() => rejectRpc(new Error(`control RPC ${reqId} (${op}) timed out`)), 5_000);
          rpcResolvers.set(reqId, (val) => {
            clearTimeout(timer);
            resolveRpc(val);
          });
        });
        viewer.send({
          type: "rpc",
          id: reqId,
          to: host.deviceId,
          method: "browser.act",
          params: { op, spaceId: "ai-1" },
        });
        controlPromises.push(p);
      };

      const subIdsList = [...hostSubIds];
      for (let i = 0; i < TOTAL_FRAMES; i += 1) {
        const sentAt = performance.now();
        for (const sid of subIdsList) {
          host.send(
            {
              type: "stream_event",
              id: sid,
              event: {
                kind: "portal_frame",
                seq: i + 1,
                sentAt,
                mime: "image/jpeg",
                data: framePayload,
                cursor: { x: (i * 7) % 1280, y: (i * 5) % 820, op: "move" },
              },
            },
            { compress: false },
          );
        }
        // Interleave 20 critical finish/handoff control RPCs across Desktop, Mobile, Harmony
        if (i % 10 === 0) {
          const idx = i / 10;
          const caller = healthyViewers[idx % healthyViewers.length]!;
          sendControlRpc(caller, `ctrl-${idx}`, idx % 2 === 0 ? "finish" : "handoff");
        }
        // Pace sender every 2 frames (~60fps burst) so we measure true Relay fanout latency rather than host-side TCP queue backlog,
        // while still pushing 200 x 16 KiB = 3.2 MiB (> 50x connBufferBytes) at stalled-viewer.
        if (i % 2 === 1) {
          await new Promise((r) => setTimeout(r, 1));
        }
      }

      // Wait for all 20 critical control RPCs & flush healthy viewers
      const controlResults = await Promise.all(controlPromises);
      assert.equal(controlResults.length, 20);
      for (const r of controlResults) {
        assert.equal(r.ok, true, "critical finish/handoff control RPC MUST NEVER be dropped under stream storm");
      }

      // Allow trailing healthy stream frames to land
      const settleDeadline = Date.now() + 2_000;
      while (
        healthyViewers.some((v) => (streamLatenciesByViewer.get(v.name)?.length ?? 0) < TOTAL_FRAMES) &&
        Date.now() < settleDeadline
      ) {
        await new Promise((r) => setTimeout(r, 15));
      }

      for (const viewer of healthyViewers) {
        const lats = streamLatenciesByViewer.get(viewer.name) ?? [];
        assert.ok(
          lats.length >= Math.floor(TOTAL_FRAMES * 0.9),
          `${viewer.name} received only ${lats.length}/${TOTAL_FRAMES} frames`,
        );
        const p95 = percentile(lats, 95);
        assert.ok(
          p95 < 50,
          `${viewer.name} p95 broadcast latency ${p95.toFixed(2)}ms exceeded 50ms SLO`,
        );
      }
    } finally {
      stalledRawSock?.resume?.();
      await Promise.all(clients.map((c) => c.close().catch(() => {})));
      await relay.close();
    }
  });
});
