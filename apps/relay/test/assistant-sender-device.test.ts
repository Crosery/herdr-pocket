import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { WebSocket } from "ws";
import type {
  AssistantItem,
  AssistantSourceDevice,
  Device,
  RpcMethod,
  RpcParams,
  RpcResult,
  ServerFrame,
} from "@herdr-pocket/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import {
  refreshLiveAssistantSourceDevice,
  resolveVerifiedAssistantSourceDevice,
} from "../src/assistant/sourceDevice.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

function makeReply(text: string): LlmResult {
  return { content: [{ type: "text", text }], stopReason: "end_turn", model: "test-model" };
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = fn();
    if (hit !== undefined) return hit;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("timed out waiting for condition");
}

describe("Relay sender-device zero-trust verification, LLM/ACP injection, and multi-turn switching", () => {
  test("resolveVerifiedAssistantSourceDevice derives viewer identity from auth, rejects spoofing, and validates localHostId against host registry", () => {
    const hostA: Device = {
      id: "host-mac-a",
      name: "Studio Mac",
      kind: "host",
      platform: "darwin",
      online: true,
      createdAt: 1,
      lastSeenAt: 100,
    };
    const hostOffline: Device = {
      id: "host-mac-off",
      name: "Spare Mac",
      kind: "host",
      platform: "darwin",
      online: false,
      createdAt: 2,
      lastSeenAt: 50,
    };
    const desktopViewer: Device = {
      id: "viewer-desk-1",
      name: "Studio Mac Desktop",
      kind: "viewer",
      platform: "macos",
      online: true,
      createdAt: 3,
      lastSeenAt: 100,
    };
    const mobileViewer: Device = {
      id: "viewer-ios-1",
      name: "Pocket Phone",
      kind: "viewer",
      platform: "ios",
      online: true,
      createdAt: 4,
      lastSeenAt: 100,
    };
    const liveDevices = [hostA, hostOffline, desktopViewer, mobileViewer];

    // 1. Desktop viewer with valid hostId: viewer identity comes strictly from auth, host details from live registry
    const verifiedDesktop = resolveVerifiedAssistantSourceDevice(
      desktopViewer,
      {
        clientKind: "desktop",
        viewerPlatform: "windows", // spoofed platform ignored because auth.platform is authoritative
        viewerDeviceId: "spoofed-viewer",
        viewerDeviceName: "Spoofed Name",
        localHostId: hostA.id,
        localHostName: "Fake Host Name",
        localHostOnline: false,
      },
      liveDevices,
    );
    assert.deepEqual(verifiedDesktop, {
      viewerDeviceId: desktopViewer.id,
      viewerDeviceName: desktopViewer.name,
      viewerPlatform: "macos",
      clientKind: "desktop",
      localHostId: hostA.id,
      localHostName: hostA.name,
      localHostOnline: true,
    });

    // 2. Desktop viewer referencing nonexistent host or viewer id -> localHostId dropped
    const badHost = resolveVerifiedAssistantSourceDevice(
      desktopViewer,
      { clientKind: "desktop", viewerPlatform: "macos", localHostId: "host-does-not-exist" },
      liveDevices,
    );
    assert.equal(badHost.localHostId, undefined);
    assert.equal(badHost.localHostName, undefined);
    assert.equal(badHost.viewerDeviceId, desktopViewer.id);

    const viewerAsHost = resolveVerifiedAssistantSourceDevice(
      desktopViewer,
      { clientKind: "desktop", viewerPlatform: "macos", localHostId: mobileViewer.id },
      liveDevices,
    );
    assert.equal(viewerAsHost.localHostId, undefined);

    // 3. Mobile viewer attempting to spoof localHostId -> rejected cleanly
    const spoofedMobile = resolveVerifiedAssistantSourceDevice(
      mobileViewer,
      { clientKind: "desktop", viewerPlatform: "macos", localHostId: hostA.id },
      liveDevices,
    );
    assert.deepEqual(spoofedMobile, {
      viewerDeviceId: mobileViewer.id,
      viewerDeviceName: mobileViewer.name,
      viewerPlatform: "ios",
      clientKind: "mobile",
    });

    // 4. Legacy client omitting sourceDevice -> falls back cleanly to auth viewer device
    const legacyMobile = resolveVerifiedAssistantSourceDevice(mobileViewer, undefined, liveDevices);
    assert.deepEqual(legacyMobile, {
      viewerDeviceId: mobileViewer.id,
      viewerDeviceName: mobileViewer.name,
      viewerPlatform: "ios",
      clientKind: "mobile",
    });

    // 5. Live refresh updates host online/name state dynamically
    const refreshed = refreshLiveAssistantSourceDevice(
      { ...verifiedDesktop, localHostId: hostOffline.id, localHostName: "Old Name", localHostOnline: true },
      liveDevices,
    );
    assert.equal(refreshed?.localHostName, "Spare Mac");
    assert.equal(refreshed?.localHostOnline, false);
  });

  test("HTTP POST /v1/assistant/messages verifies sender device end-to-end across Mobile -> Desktop A -> Desktop B -> Legacy, keeps visible item.text clean, and persists across restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-sender-dev-http-"));
    const dbPath = join(dir, "relay.db");
    const adminToken = "sender-dev-test-admin-token-0123456789";
    const llmRequests: LlmRequest[] = [];
    const llm: Llm = async (req) => {
      llmRequests.push(req);
      return makeReply("好的，我看到了。");
    };

    const relay = new Relay({
      dbPath,
      adminToken,
      rpcTimeoutMs: 1500,
      log: () => {},
      llm,
      assistantTiming: { promptEpoch: 0, reminderTickMs: 60_000 },
    });

    const openSockets: WebSocket[] = [];
    try {
      const port = await relay.listen(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;
      const api = async (path: string, init: { method?: string; token?: string; body?: unknown } = {}) => {
        const res = await fetch(`${base}${path}`, {
          method: init.method ?? (init.body ? "POST" : "GET"),
          headers: {
            "Content-Type": "application/json",
            ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
          },
          body: init.body ? JSON.stringify(init.body) : undefined,
        });
        return { status: res.status, json: (await res.json()) as any };
      };
      const pair = async (kind: "host" | "viewer", name: string, platform?: string) => {
        const code = (await api("/v1/pair/codes", { token: adminToken, body: { kind } })).json.code as string;
        return (await api("/v1/pair", { body: { code, name, kind, ...(platform ? { platform } : {}) } })).json as {
          token: string;
          device: Device;
        };
      };
      const connectWs = async (token: string) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws?token=${encodeURIComponent(token)}`);
        openSockets.push(ws);
        await new Promise<void>((resolve, reject) => {
          ws.once("open", () => resolve());
          ws.once("error", reject);
        });
        return ws;
      };

      // Pair two computers and three viewers (Desktop A, Desktop B, Mobile iOS)
      const hostA = await pair("host", "Home Studio Mac", "darwin");
      const hostB = await pair("host", "Office Laptop Mac", "darwin");
      const deskA = await pair("viewer", "Home Mac Desktop", "macos");
      const deskB = await pair("viewer", "Office Mac Desktop", "macos");
      const phone = await pair("viewer", "Pocket iPhone", "ios");

      // Bring both hosts online via WS
      await connectWs(hostA.token);
      await connectWs(hostB.token);

      // Turn 1: Mobile sends message (even trying to spoof viewerDeviceName & localHostId)
      const r1 = await api("/v1/assistant/messages", {
        token: phone.token,
        body: {
          text: "帮我看下电脑上的构建",
          sourceDevice: {
            clientKind: "mobile",
            viewerPlatform: "ios",
            viewerDeviceId: "forged-id",
            viewerDeviceName: "Forged Phone",
            localHostId: hostA.device.id,
          },
        },
      });
      assert.equal(r1.status, 200);
      const item1 = r1.json.item as AssistantItem;
      assert.equal(item1.text, "帮我看下电脑上的构建", "stored & visible user item.text must stay 100% pure");
      assert.equal(item1.sourceDevice?.viewerDeviceId, phone.device.id);
      assert.equal(item1.sourceDevice?.viewerDeviceName, "Pocket iPhone");
      assert.equal(item1.sourceDevice?.clientKind, "mobile");
      assert.equal(item1.sourceDevice?.viewerPlatform, "ios");
      assert.equal(item1.sourceDevice?.localHostId, undefined, "mobile spoof of localHostId must be rejected");

      const llmReq1 = await waitFor(() => llmRequests[0]);
      assert.ok(
        llmReq1.system.includes('[当前消息发送设备：手机端 · viewer="Pocket iPhone"（ios），非电脑主机]'),
        `Turn 1 system prompt must identify mobile sender: ${llmReq1.system}`,
      );
      assert.equal(llmReq1.messages.at(-1)?.content, "帮我看下电脑上的构建");

      // Turn 2: Desktop A sends message referencing localHostId = hostA
      const r2 = await api("/v1/assistant/messages", {
        token: deskA.token,
        body: {
          text: "你可以用我目前正在用的电脑，你能看到吗？",
          sourceDevice: {
            clientKind: "desktop",
            viewerPlatform: "macos",
            localHostId: hostA.device.id,
          },
        },
      });
      assert.equal(r2.status, 200);
      const item2 = r2.json.item as AssistantItem;
      assert.equal(item2.text, "你可以用我目前正在用的电脑，你能看到吗？");
      assert.equal(item2.sourceDevice?.localHostId, hostA.device.id);
      assert.equal(item2.sourceDevice?.localHostName, "Home Studio Mac");
      assert.equal(item2.sourceDevice?.localHostOnline, true);

      const llmReq2 = await waitFor(() => llmRequests[1]);
      assert.ok(
        llmReq2.system.includes(
          `[当前消息发送设备：桌面端 · viewer="Home Mac Desktop"（macos），所在本机电脑 hostId="${hostA.device.id}"（名称="Home Studio Mac"，状态=在线）。用户说「我目前正在用的电脑 / 本机 / 这台电脑」即指此 hostId]`,
        ),
        `Turn 2 system prompt must identify Desktop A + hostA: ${llmReq2.system}`,
      );
      assert.equal(
        llmReq2.system.includes("Pocket iPhone"),
        false,
        "Turn 2 must switch cleanly to Desktop A instead of staying stuck on Turn 1 Mobile",
      );

      // Turn 3: Desktop B sends message referencing localHostId = hostB
      const r3 = await api("/v1/assistant/messages", {
        token: deskB.token,
        body: {
          text: "看看我这台电脑的目录",
          sourceDevice: {
            clientKind: "desktop",
            viewerPlatform: "macos",
            localHostId: hostB.device.id,
          },
        },
      });
      assert.equal(r3.status, 200);
      const llmReq3 = await waitFor(() => llmRequests[2]);
      assert.ok(llmReq3.system.includes(`hostId="${hostB.device.id}"（名称="Office Laptop Mac"，状态=在线）`));
      assert.equal(llmReq3.system.includes(`hostId="${hostA.device.id}"`), false);

      // Turn 4: Legacy client (no sourceDevice in body) falls back cleanly to auth viewer
      const r4 = await api("/v1/assistant/messages", {
        token: deskA.token,
        body: { text: "旧版客户端发的消息" },
      });
      assert.equal(r4.status, 200);
      const item4 = r4.json.item as AssistantItem;
      assert.equal(item4.text, "旧版客户端发的消息");
      assert.equal(item4.sourceDevice?.viewerDeviceId, deskA.device.id);
      assert.equal(item4.sourceDevice?.viewerDeviceName, "Home Mac Desktop");
      assert.equal(item4.sourceDevice?.localHostId, undefined);
      const llmReq4 = await waitFor(() => llmRequests[3]);
      assert.ok(
        llmReq4.system.includes('[当前消息发送设备：桌面端 · viewer="Home Mac Desktop"（macos），未绑定本机电脑主机]'),
      );

      // Verify GET /v1/assistant returns clean bubble text + persisted sourceDevice metadata
      const stateRes = await api("/v1/assistant", { token: deskA.token });
      const items = stateRes.json.items as AssistantItem[];
      for (const it of items) {
        if (it.role === "user") {
          assert.equal(it.text.includes("[当前消息发送设备"), false, "visible thread text must never leak metadata tags");
        }
      }
      assert.equal(items.find((x) => x.id === item2.id)?.sourceDevice?.localHostId, hostA.device.id);

      // Close Relay and reload Store to prove sourceDevice survives Relay restarts cleanly
      for (const ws of openSockets) ws.close();
      await relay.close();

      const reloadedStore = new Store(dbPath);
      try {
        const persisted = reloadedStore.listAssistantItems<AssistantItem>(50);
        const persistedTurn2 = persisted.find((x) => x.id === item2.id);
        assert.ok(persistedTurn2, "Turn 2 item must survive Relay restart");
        assert.equal(persistedTurn2.text, "你可以用我目前正在用的电脑，你能看到吗？");
        assert.equal(persistedTurn2.sourceDevice?.localHostId, hostA.device.id);
        assert.equal(persistedTurn2.sourceDevice?.localHostName, "Home Studio Mac");
      } finally {
        reloadedStore.close();
      }
    } finally {
      for (const ws of openSockets) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      await relay.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ACP harness receives verified sender-device context in BOTH system and prompt across stateful multi-turn device switches while item.text stays pure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-sender-dev-acp-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);
    let asst: Assistant | undefined;

    try {
      const hostA: Device = {
        id: "host-acp-a",
        name: "Home Studio Mac",
        kind: "host",
        platform: "darwin",
        online: true,
        createdAt: 1,
        lastSeenAt: Date.now(),
      };
      const hostB: Device = {
        id: "host-acp-b",
        name: "Office Laptop Mac",
        kind: "host",
        platform: "darwin",
        online: false,
        createdAt: 2,
        lastSeenAt: Date.now() - 60_000,
      };
      const capturedAcpCalls: Array<{ system: string; prompt: string }> = [];
      const frames: ServerFrame[] = [];

      asst = new Assistant({
        store,
        workspace,
        executionMode: "acp",
        acp: {
          deviceId: hostA.id,
          harness: "omp",
          fallbackToModel: false,
          permissionMode: "auto",
        },
        promptEpoch: 0,
        host: {
          devices: () => [hostA, hostB],
          agents: () => [],
          toViewers: (f) => frames.push(structuredClone(f)),
          log: () => {},
          call: async <M extends RpcMethod>(
            _deviceId: string,
            method: M,
            params: RpcParams<M>,
          ): Promise<RpcResult<M>> => {
            if (method !== "acp.prompt") throw new Error(`unexpected rpc ${method}`);
            const p = params as RpcParams<"acp.prompt">;
            capturedAcpCalls.push({ system: p.system ?? "", prompt: p.prompt });
            return { ok: true, text: "收到，我已确认你的设备。", usedHarness: "omp" } as RpcResult<M>;
          },
        },
      });

      const sendAndAwaitAcpTurn = async (text: string, sourceDevice: AssistantSourceDevice, expectedCallIndex: number) => {
        const item = asst!.say(text, { id: sourceDevice.viewerDeviceId ?? "v", name: sourceDevice.viewerDeviceName ?? "v" }, sourceDevice);
        assert.equal(item.text, text, "stored user item.text must stay 100% pure");
        return await waitFor(() => capturedAcpCalls[expectedCallIndex]);
      };

      // Turn 1: Mobile iOS
      const acp1 = await sendAndAwaitAcpTurn(
        "我手机上问一下",
        { viewerDeviceId: "v-ios", viewerDeviceName: "Pocket iPhone", viewerPlatform: "ios", clientKind: "mobile" },
        0,
      );
      assert.ok(acp1.system.includes('[当前消息发送设备：手机端 · viewer="Pocket iPhone"（ios），非电脑主机]'));
      assert.ok(acp1.prompt.includes('[当前消息发送设备：手机端 · viewer="Pocket iPhone"（ios），非电脑主机]'));
      assert.ok(acp1.prompt.includes("我手机上问一下"));

      // Turn 2 (stateful ACP session resumed!): switched to Desktop Mac A
      const acp2 = await sendAndAwaitAcpTurn(
        "用我目前正在用的电脑打开看一下",
        {
          viewerDeviceId: "v-mac-a",
          viewerDeviceName: "Home Studio Mac",
          viewerPlatform: "macos",
          clientKind: "desktop",
          localHostId: hostA.id,
          localHostName: hostA.name,
          localHostOnline: true,
        },
        1,
      );
      assert.ok(
        acp2.prompt.includes(`hostId="${hostA.id}"（名称="Home Studio Mac"，状态=在线）`),
        `Stateful Turn 2 ACP prompt must reflect switched Desktop Mac A: ${acp2.prompt}`,
      );
      assert.ok(acp2.system.includes(`hostId="${hostA.id}"`));
      assert.equal(acp2.prompt.includes("Pocket iPhone"), false, "Stateful Turn 2 prompt must not stay stuck on Turn 1 device");

      // Turn 3 (stateful ACP session resumed!): switched to Desktop Mac B (currently offline in live registry)
      const acp3 = await sendAndAwaitAcpTurn(
        "这台电脑现在在线吗",
        {
          viewerDeviceId: "v-mac-b",
          viewerDeviceName: "Office Laptop Mac",
          viewerPlatform: "macos",
          clientKind: "desktop",
          localHostId: hostB.id,
          localHostName: hostB.name,
          localHostOnline: true, // stale hint overwritten by live hostB.online === false
        },
        2,
      );
      assert.ok(acp3.prompt.includes(`hostId="${hostB.id}"（名称="Office Laptop Mac"，状态=离线）`));
      assert.equal(acp3.prompt.includes(`hostId="${hostA.id}"`), false);

      // Verify all broadcast assistant_item user frames keep clean bubble text
      const userItems = frames
        .filter((f): f is Extract<ServerFrame, { type: "assistant_item" }> => f.type === "assistant_item" && f.item.role === "user")
        .map((f) => f.item);
      assert.equal(userItems.length, 3);
      for (const u of userItems) {
        assert.equal(u.text.includes("[当前消息发送设备"), false);
      }
    } finally {
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prompts/base.md instructs assistant to trust verified sender-device metadata instead of blindly probing all devices", () => {
    const basePrompt = readFileSync(new URL("../src/assistant/prompts/base.md", import.meta.url), "utf8");
    assert.match(basePrompt, /当前消息发送设备/);
    assert.match(basePrompt, /hostId/);
  });
});
