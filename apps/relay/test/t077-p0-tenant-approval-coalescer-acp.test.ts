import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { WebSocket } from "ws";
import type { Agent, ServerFrame } from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import { parseTenantId, type TenantContext } from "../src/tenantIsolation.ts";
import { ChannelIngressCoalescer } from "../src/assistant/channelCoalescer.ts";
import { createAcpBackedLlm } from "../src/assistant/acpLlmBridge.ts";
import { SocialPhoneStore } from "../src/assistant/socialPhoneStore.ts";
import { FeishuBindingStore } from "../src/assistant/feishuBindingStore.ts";
import { Store } from "../src/store.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function openWsAndCollect(url: string, headers: Record<string, string>) {
  const frames: ServerFrame[] = [];
  const ws = new WebSocket(url, { headers });
  cleanups.push(() => {
    try { ws.close(); } catch { /* noop */ }
  });
  ws.on("message", (raw) => {
    frames.push(JSON.parse(String(raw)) as ServerFrame);
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const waitForFrame = async (pred: (f: ServerFrame) => boolean, timeoutMs = 3000): Promise<ServerFrame> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = frames.find(pred);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`timed out waiting for frame; got ${frames.map((f) => f.type).join(",")}`);
  };
  return { ws, frames, waitForFrame };
}

describe("Batch 1 P0: Multi-Tenant Isolation, Feishu Approval Rollback, Coalescer Isolation & ACP First-Token Fallback", () => {
  it("P0 #1 + #10c + #12c: strict multi-tenant isolation on WS/HTTP/RPC/Portal, removeDevice binding cleanup, viewer pair-code tenant inheritance, and 2-tick welcome+snapshot ordering", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-t077-tenant-"));
    const relay = new Relay({
      dbPath: join(dir, "relay.db"),
      adminToken: "admin-tok-t077",
      releasePollIntervalMs: 0,
      autoSyncUiBundles: false,
      pluginModelSyncIntervalMs: 0,
      log: () => {},
      official: {
        requireDeviceBindProof: false,
      },
    });
    cleanups.push(async () => {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const port = await relay.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;

    // Create two isolated tenants with their own viewer + host devices
    const hostA = relay.store.createDevice({ name: "Host-A", kind: "host" });
    const viewerA = relay.store.createDevice({ name: "Viewer-A", kind: "viewer" });
    const hostB = relay.store.createDevice({ name: "Host-B", kind: "host" });
    const viewerB = relay.store.createDevice({ name: "Viewer-B", kind: "viewer" });

    const isolation = relay.official.tenants;
    const mkCtx = (tenant: string, principalId: string): TenantContext => ({
      tenantId: parseTenantId(tenant),
      principalId,
      principalKind: "device",
      authPlane: "control_plane",
      canDecryptE2eeContent: false,
    });
    isolation.bindDevice(mkCtx("tenant-a", hostA.device.id), hostA.device.id, { proof: { kind: "device_token", token: hostA.token } });
    isolation.bindDevice(mkCtx("tenant-a", viewerA.device.id), viewerA.device.id, { proof: { kind: "device_token", token: viewerA.token } });
    isolation.bindDevice(mkCtx("tenant-b", hostB.device.id), hostB.device.id, { proof: { kind: "device_token", token: hostB.token } });
    isolation.bindDevice(mkCtx("tenant-b", viewerB.device.id), viewerB.device.id, { proof: { kind: "device_token", token: viewerB.token } });

    // Connect Host A and publish a private agent for Tenant A
    const wsHostA = await openWsAndCollect(`ws://127.0.0.1:${port}/v1/ws`, { authorization: `Bearer ${hostA.token}` });
    await wsHostA.waitForFrame((f) => f.type === "welcome");
    const agentA: Agent = {
      key: `${hostA.device.id}/ag-secret`,
      localId: "ag-secret",
      deviceId: hostA.device.id,
      source: "herdr",
      isShell: false,
      harness: "codex",
      title: "Tenant A Secret Repo",
      status: "working",
      updatedAt: Date.now(),
    };
    wsHostA.ws.send(JSON.stringify({ type: "publish", agents: [agentA] }));

    // Connect Viewer A and Viewer B — verify greetingQueue guarantees welcome THEN snapshot first!
    const wsViewerA = await openWsAndCollect(`ws://127.0.0.1:${port}/v1/ws`, { authorization: `Bearer ${viewerA.token}` });
    const wsViewerB = await openWsAndCollect(`ws://127.0.0.1:${port}/v1/ws`, { authorization: `Bearer ${viewerB.token}` });
    const snapA = (await wsViewerA.waitForFrame((f) => f.type === "snapshot")) as Extract<ServerFrame, { type: "snapshot" }>;
    const snapB = (await wsViewerB.waitForFrame((f) => f.type === "snapshot")) as Extract<ServerFrame, { type: "snapshot" }>;

    assert.equal(wsViewerA.frames[0]?.type, "welcome", "first WS frame must always be welcome");
    assert.equal(wsViewerA.frames[1]?.type, "snapshot", "second WS frame must always be snapshot");
    assert.ok(snapA.devices.some((d) => d.id === hostA.device.id));
    assert.ok(!snapA.devices.some((d) => d.id === hostB.device.id), "Tenant A snapshot must NOT include Tenant B devices");
    assert.ok(snapB.devices.some((d) => d.id === hostB.device.id));
    assert.ok(!snapB.devices.some((d) => d.id === hostA.device.id), "Tenant B snapshot must NOT include Tenant A devices");
    assert.equal(snapB.agents.some((a) => a.deviceId === hostA.device.id), false, "Tenant B must NOT see Tenant A agents");

    // HTTP GET /v1/devices strictly filtered by tenant
    const devResB = await fetch(`${baseUrl}/v1/devices`, { headers: { authorization: `Bearer ${viewerB.token}` } });
    assert.equal(devResB.status, 200);
    const devJsonB = (await devResB.json()) as { devices: Array<{ id: string }> };
    assert.equal(devJsonB.devices.some((d) => d.id === hostA.device.id), false);

    // HTTP DELETE /v1/devices/:hostA by Tenant B is blocked (404 opaque denial)
    const delCross = await fetch(`${baseUrl}/v1/devices/${hostA.device.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${viewerB.token}` },
    });
    assert.equal(delCross.status, 404);

    // RPC from Tenant B to Tenant A host is blocked
    wsViewerB.ws.send(JSON.stringify({
      type: "rpc",
      id: "rpc-cross-1",
      to: hostA.device.id,
      method: "terminal.read",
      params: { agent: agentA.key, lines: 10 },
    }));
    const rpcErr = (await wsViewerB.waitForFrame((f) => f.type === "rpc_result" && f.id === "rpc-cross-1")) as Extract<ServerFrame, { type: "rpc_result" }>;
    assert.ok(rpcErr.error, "cross-tenant RPC must be rejected with an error");

    // Portal stream session from Tenant B targeting Tenant A host is blocked (404)
    const portalCross = await fetch(`${baseUrl}/v1/portal-fs/stream-session`, {
      method: "POST",
      headers: { authorization: `Bearer ${viewerB.token}`, "content-type": "application/json" },
      body: JSON.stringify({ deviceId: hostA.device.id, path: "/workspace/demo/readme.md" }),
    });
    assert.equal(portalCross.status, 404);

    // #10c: Traditional POST /v1/pair/codes called by Tenant A viewer binds newly paired host to Tenant A
    const codeRes = await fetch(`${baseUrl}/v1/pair/codes`, {
      method: "POST",
      headers: { authorization: `Bearer ${viewerA.token}`, "content-type": "application/json" },
      body: JSON.stringify({ kind: "host" }),
    });
    assert.equal(codeRes.status, 200);
    const { code } = (await codeRes.json()) as { code: string };
    const pairRes = await fetch(`${baseUrl}/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, name: "Host-A2", kind: "host" }),
    });
    assert.equal(pairRes.status, 200);
    const paired = (await pairRes.json()) as { device: { id: string } };
    assert.equal(isolation.getDeviceTenant(paired.device.id), "tenant-a");

    // removeDevice cleans tenant_device_bindings so no ghost device ID remains
    const delOwn = await fetch(`${baseUrl}/v1/devices/${paired.device.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${viewerA.token}` },
    });
    assert.equal(delOwn.status, 200);
    assert.equal(isolation.getDeviceTenant(paired.device.id), null);
  });

  it("P0 #2: Feishu approval delivery failure rolls back consumed=0 and keeps pending across syncFeishuPendingApprovals", () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-t077-ap-"));
    const store = new Store(join(dir, "relay.db"));
    cleanups.push(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const feishuStore = new FeishuBindingStore(store);
    const spStore = new SocialPhoneStore(store);

    const b = feishuStore.createBinding({
      authDomain: "local:feishu:t1",
      tenantKey: "t1",
      targetKind: "main",
      connectorId: "conn_ap",
      region: "feishu",
      appId: "cli_1122334455667788",
      status: "active",
    });
    const feishuAp = feishuStore.createPendingApproval({
      bindingId: b.bindingId,
      roomId: "oc_room_1",
      targetMessageId: "om_msg_1",
      actionKind: "group_reply_commitment",
      draftText: "确认明早 10 点发布",
      reason: "需要确认",
    });
    spStore.syncFeishuPendingApprovals(() => ({ assistantId: "main", connectorId: "conn_ap", botName: "助理" }));

    // Claim & simulate delivery failure -> MUST roll back to pending AND consumed=0!
    const claim1 = spStore.claimApprovalForResolution({ approvalId: feishuAp.approvalId, action: "approve" });
    assert.equal(claim1.claimed, true);
    spStore.finalizeApprovalDelivery({
      approvalId: feishuAp.approvalId,
      action: "approve",
      deliveryState: "failed",
      error: "feishu_403_rejected",
    });

    // Re-syncing MUST NOT falsely flip it to approved!
    spStore.syncFeishuPendingApprovals(() => ({ assistantId: "main", connectorId: "conn_ap", botName: "助理" }));
    const afterFail = spStore.getApproval(feishuAp.approvalId)!;
    assert.equal(afterFail.resolved, undefined, "failed delivery must stay pending");
    assert.equal(feishuStore.listPendingApprovals(b.bindingId)[0]!.consumed, false, "consumed must roll back to false");

    // Retry succeeds -> NOW marks approved & consumed=true
    const claim2 = spStore.claimApprovalForResolution({ approvalId: feishuAp.approvalId, action: "approve" });
    assert.equal(claim2.claimed, true);
    spStore.finalizeApprovalDelivery({
      approvalId: feishuAp.approvalId,
      action: "approve",
      deliveryState: "sent",
      externalMessageId: "om_sent_ok",
    });
    assert.equal(spStore.getApproval(feishuAp.approvalId)!.resolved, "approved");
    assert.equal(feishuStore.listPendingApprovals(b.bindingId)[0]!.consumed, true);
  });

  it("P0 #3 + ind-inbox2 + ind-scope2: ChannelIngressCoalescer gives reply only to final waiter, isolates distinct sender roles, and releases dedup key on error", async () => {
    const coalescer = new ChannelIngressCoalescer<string>({ windowMs: 25 });
    cleanups.push(() => coalescer.close());

    // 1) Same sender burst -> 1 handler run, reply ONLY on final waiter (follower gets coalescedFollower=true, result=undefined), aggregates isMentioned=true
    let calls = 0;
    const seenBatches: Array<{ text: string; role?: string; mentioned?: boolean }> = [];
    const p1 = coalescer.enqueue(
      {
        text: "第一句",
        origin: { channel: "feishu", chatType: "group", threadId: "oc_g1", senderId: "ou_u1", externalMessageId: "m1" },
        senderRole: "external",
        isMentioned: false,
        handlerKey: "h",
      },
      async (batch) => {
        calls += 1;
        seenBatches.push({ text: batch.text, role: batch.senderRole, mentioned: batch.isMentioned });
        return "合并回复";
      },
    );
    const p2 = coalescer.enqueue(
      {
        text: "第二句 @机器人",
        origin: { channel: "feishu", chatType: "group", threadId: "oc_g1", senderId: "ou_u1", externalMessageId: "m2" },
        senderRole: "external",
        isMentioned: true,
        handlerKey: "h",
      },
      async () => "never-called",
    );
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(calls, 1);
    assert.equal(r1?.coalescedFollower, true);
    assert.equal(r1?.result, undefined);
    assert.equal(r2?.coalescedFollower, false);
    assert.equal(r2?.result, "合并回复");
    assert.equal(seenBatches[0]!.mentioned, true);

    // 2) Distinct senderRole (external vs owner in same group) MUST NEVER coalesce (prevents privilege escalation!)
    const rolesSeen: Array<{ role?: string; text: string }> = [];
    const [eRes, oRes] = await Promise.all([
      coalescer.enqueue(
        {
          text: "外部消息",
          origin: { channel: "feishu", chatType: "group", threadId: "oc_g2", senderId: "ou_guest", externalMessageId: "m3" },
          senderRole: "external",
          handlerKey: "h",
        },
        async (b) => {
          rolesSeen.push({ role: b.senderRole, text: b.text });
          return "guest-ok";
        },
      ),
      coalescer.enqueue(
        {
          text: "主人消息",
          origin: { channel: "feishu", chatType: "group", threadId: "oc_g2", senderId: "ou_owner", externalMessageId: "m4" },
          senderRole: "owner",
          handlerKey: "h",
        },
        async (b) => {
          rolesSeen.push({ role: b.senderRole, text: b.text });
          return "owner-ok";
        },
      ),
    ]);
    assert.equal(rolesSeen.length, 2, "external and owner must run as separate batches");
    assert.equal(rolesSeen[0]!.role, "external");
    assert.equal(rolesSeen[0]!.text, "外部消息");
    assert.equal(rolesSeen[1]!.role, "owner");
    assert.equal(eRes?.result, "guest-ok");
    assert.equal(oRes?.result, "owner-ok");

    // 3) Handler error MUST release externalMessageId so safe redelivery succeeds (and subsequent duplicate IS suppressed)
    let retryAttempts = 0;
    const flakyItem = {
      text: "需要重试的消息",
      origin: { channel: "qq" as const, chatType: "dm" as const, threadId: "qq_1", senderId: "qq_1", externalMessageId: "m_err" },
      senderRole: "external" as const,
      flushImmediately: true,
    };
    await assert.rejects(
      coalescer.enqueue(flakyItem, async () => {
        retryAttempts += 1;
        throw new Error("transient_judge_error");
      }),
      /transient_judge_error/,
    );
    const recovered = await coalescer.enqueue(flakyItem, async () => {
      retryAttempts += 1;
      return "恢复成功";
    });
    assert.equal(retryAttempts, 2);
    assert.equal(recovered?.result, "恢复成功");
    const dup = await coalescer.enqueue(flakyItem, async () => "must-not-run");
    assert.equal(dup, null, "duplicate after success must still be suppressed");
  });

  it("P0 #4: zero-beat ACP stream idle timeout triggers backup ACP / cloud fallback instead of unconfirmed failure", async () => {
    const triedHarnesses: string[] = [];
    let cloudFallbackCalled = false;
    const llm = createAcpBackedLlm({
      sessionKey: "assistant:test-p0-4",
      timeoutMs: 40,
      getAcpConfig: () => ({
        harness: "codex",
        model: "gpt-5",
        fallbacks: [{ harness: "claude", model: "sonnet" }],
        fallbackToModel: true,
      }),
      resolveHostDevice: () => ({ id: "host-1", name: "Mac", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 }),
      isAutoFailoverEnabled: () => true,
      registerStream: () => () => {},
      callAcpPrompt: async (_devId, params) => {
        triedHarnesses.push(params.harness ?? "unknown");
        // Hang silently with 0 heartbeats so AcpStreamDeadlineError(idle_timeout, beats=0) fires!
        return await new Promise(() => {});
      },
      callAcpCancel: async () => ({ ok: true }),
      fallbackLlm: async () => {
        cloudFallbackCalled = true;
        return { model: "cloud-backup", stopReason: "end_turn", content: [{ type: "text", text: "云模型兜底回复" }] };
      },
    });

    const res = await llm({ system: "sys", messages: [{ role: "user", content: "hi" }], tools: [] });
    assert.deepEqual(triedHarnesses, ["codex", "claude"], "must try backup ACP harness after zero-beat timeout");
    assert.equal(cloudFallbackCalled, true, "must fall back to cloud model after backup ACP also zero-beat times out");
    assert.equal(res.content[0]?.type === "text" ? res.content[0].text : "", "云模型兜底回复");
  });
});
