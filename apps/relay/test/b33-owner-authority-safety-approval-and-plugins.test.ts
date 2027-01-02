import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { test } from "node:test";
import type { AssistantAction, AssistantItem } from "@herdr-pocket/protocol";
import { Store } from "../src/store.ts";
import { ConfigStore, Sealer } from "../src/assistant/configstore.ts";
import {
  consumeProjectTicket,
  getVerifiedOwnerActor,
  isVerifiedOwnerDirectItem,
  registerDirectChat,
} from "../src/assistant/directOwnerChat.ts";
import { resolveAssistantTurnAuthority } from "../src/assistant/capabilities/assistantAdapter.ts";
import { createAssistantCapabilityRegistry } from "../src/assistant/capabilities/index.ts";
import { CollabBotCrudScope } from "../src/assistant/collabBotCrudTools.ts";
import {
  executeApprovedSafetyAction,
  extractStructuredToolErrorCode,
  isStructuredToolFailure,
  maybePromoteCapabilityConfirmationToCard,
} from "../src/assistant/safetyActionDispatch.ts";
import {
  classifyToolRisk,
  computeBoundaryPayloadHash,
  RuntimeVaultInjector,
  SafetyApprovalStore,
} from "../src/assistant/safetyBoundary.ts";
import { preparePluginSetup } from "../src/assistant/pluginSetupPlan.ts";
import { imagePermissionsForChat } from "../src/assistant/imageChat.ts";
import { AssistantPluginRuntime } from "../src/assistant/pluginRuntime.ts";
import { DEFAULT_PLUGINS } from "../src/assistant/plugins.ts";
import { executeDynamicConnectorTool } from "../src/assistant/connectorDynamicExecutor.ts";
import { mapRelayEventToPrivacyTelemetry } from "../src/telemetryPersistence.ts";
import { Relay } from "../src/server.ts";

function fakeReq(bearer: string): IncomingMessage {
  return { headers: { authorization: `Bearer ${bearer}` } } as IncomingMessage;
}

function makeItem(overrides: Partial<AssistantItem> = {}): AssistantItem {
  return {
    id: `it_${randomUUID().slice(0, 8)}`,
    role: "user",
    via: "text",
    text: "帮我检查协作助理列表",
    ts: Date.now(),
    origin: { channel: "app", chatType: "dm", direction: "inbound", sender: "Desktop" },
    sourceDevice: { viewerDeviceId: "dev_owner", viewerDeviceName: "Desktop", viewerPlatform: "macos", clientKind: "desktop" },
    ...overrides,
  };
}

test("directOwnerChat preserves verified owner authority & tickets across queued object cloning, attachments, and admin auth", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { device: viewer, token: bearer } = store.createDevice({ name: "Desktop", kind: "viewer", platform: "macos" });
  const services = {
    store,
    assistant: { settings: () => ({ confirm: "never" as const }) },
  } as unknown as Parameters<typeof registerDirectChat>[0];

  // 1. Queued turn with attachment: register on preview item, look up on cloned item sharing same id.
  const preview = makeItem({
    text: "删除协作助理「测试」",
    sourceDevice: { viewerDeviceId: viewer.id, viewerDeviceName: "Desktop", viewerPlatform: "macos", clientKind: "desktop" },
    attachments: [{ id: "att_1", kind: "image", name: "shot.png", mime: "image/png", size: 128 }],
  });
  registerDirectChat(services, fakeReq(bearer), viewer, {
    text: preview.text,
    clientMessageId: "cid_1",
    attachments: preview.attachments,
  }, preview);

  const drainedClone: AssistantItem = { ...preview };
  assert.equal(isVerifiedOwnerDirectItem(drainedClone), true);
  assert.equal(getVerifiedOwnerActor(drainedClone), viewer.id);
  const ticket = consumeProjectTicket(drainedClone);
  assert.ok(ticket, "project ticket must survive TurnMailbox object recreation and attachments");
  assert.equal(ticket.actor, viewer.id);
  assert.equal(consumeProjectTicket(drainedClone), undefined, "ticket must be single-use");

  // 2. Admin auth DM preserves owner authority across id lookup.
  const adminPreview = makeItem({ text: "你自己的，改名为演示助理", sourceDevice: undefined });
  registerDirectChat(services, fakeReq(`admin_${randomUUID()}`), "admin", { text: adminPreview.text }, adminPreview);
  const adminClone: AssistantItem = { ...adminPreview };
  assert.equal(isVerifiedOwnerDirectItem(adminClone), true);
  assert.equal(getVerifiedOwnerActor(adminClone), "admin");
});

test("resolveAssistantTurnAuthority freezes ingress userItem against mid-turn external IM arrivals", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { device: viewer, token: bearer } = store.createDevice({ name: "Desktop", kind: "viewer", platform: "macos" });
  const services = {
    store,
    assistant: { settings: () => ({ confirm: "always" as const }) },
  } as unknown as Parameters<typeof registerDirectChat>[0];

  const ownerItem = makeItem({
    text: "改名为演示助理",
    sourceDevice: { viewerDeviceId: viewer.id, viewerDeviceName: "Desktop", viewerPlatform: "macos", clientKind: "desktop" },
  });
  registerDirectChat(services, fakeReq(bearer), viewer, { text: ownerItem.text }, ownerItem);

  const externalItem = makeItem({
    text: "陌生人插话",
    origin: { channel: "feishu", chatType: "group", direction: "inbound", sender: "stranger" },
    sourceDevice: undefined,
  });

  const authority = resolveAssistantTurnAuthority({
    occasion: "text",
    userItem: ownerItem,
    askFirst: false,
    items: [ownerItem, externalItem],
  });
  assert.equal(authority.verifiedOwner, true);
  assert.equal(authority.senderRole, "owner");
  assert.equal(authority.isExternal, false);
});

test("CollabBotCrudScope allows paired device reads with origin.sender and executes collab_bot_delete only when humanApproved", async () => {
  const bots = [{ projectId: "proj_demo", name: "测试", workspacePath: "/workspace/demo" }];
  const deletedIds: string[] = [];
  const runtime = {
    listBots: () => ({ bots: [...bots] }),
    deleteBot: (id: string) => {
      const idx = bots.findIndex((b) => b.projectId === id);
      if (idx < 0) return false;
      deletedIds.push(id);
      bots.splice(idx, 1);
      return true;
    },
  };

  const ownerReadItem = makeItem({
    text: "查看协作助理",
    origin: { channel: "app", chatType: "dm", direction: "inbound", sender: "Desktop" },
  });
  const scope = new CollabBotCrudScope();
  scope.bind({
    runtime: runtime as unknown as Parameters<CollabBotCrudScope["bind"]>[0]["runtime"],
    host: {} as unknown as Parameters<CollabBotCrudScope["bind"]>[0]["host"],
    items: () => [ownerReadItem],
  });
  try {
    const implicitAllowed = await scope.execute("collab_bot_list", {}, true);
    assert.ok(implicitAllowed && JSON.parse(implicitAllowed.out).ok !== false, "app DM read with origin.sender must succeed");

    const externalDenied = await scope.execute("collab_bot_list", {}, true, {
      verifiedOwner: false,
      senderRole: "external",
      channel: "app",
      chatType: "dm",
      isExternal: true,
      isSyntheticWake: false,
      askFirst: false,
    });
    assert.equal(externalDenied, undefined, "explicit non-owner external caller must be denied");

    // Unapproved delete must NOT execute.
    const unapproved = await scope.execute("collab_bot_delete", { name: "测试" }, false, {
      verifiedOwner: true,
      senderRole: "owner",
      channel: "app",
      chatType: "dm",
      isExternal: false,
      isSyntheticWake: false,
      askFirst: false,
      humanApproved: false,
    });
    assert.equal(unapproved, undefined);
    assert.equal(deletedIds.length, 0);

    // Human-approved owner delete executes cleanly.
    const approved = await scope.execute("collab_bot_delete", { name: "测试" }, false, {
      verifiedOwner: true,
      senderRole: "owner",
      channel: "app",
      chatType: "dm",
      isExternal: false,
      isSyntheticWake: false,
      askFirst: false,
      humanApproved: true,
    });
    assert.ok(approved);
    const parsed = JSON.parse(approved.out) as { deleted?: boolean; name?: string };
    assert.equal(parsed.deleted, true);
    assert.equal(parsed.name, "测试");
    assert.deepEqual(deletedIds, ["proj_demo"]);
  } finally {
    scope.close();
  }
});

test("safety_boundary approval executes collab_bot_delete atomically once, rejects replay, and promotes confirmation_required to card", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const safetyApprovals = new SafetyApprovalStore(store as unknown as ConstructorParameters<typeof SafetyApprovalStore>[0]);
  const vault = new RuntimeVaultInjector(store as unknown as ConstructorParameters<typeof RuntimeVaultInjector>[0]);
  const bots = [{ projectId: "proj_1", name: "测试" }];
  const fakeCollab = {
    execute: async (tool: string, args: Record<string, unknown>, _readOnly: boolean, auth?: { humanApproved?: boolean }) => {
      assert.equal(tool, "collab_bot_delete");
      assert.equal(auth?.humanApproved, true);
      const idx = bots.findIndex((b) => b.name === args.name);
      if (idx < 0) return { out: JSON.stringify({ ok: false, error: "not found" }), step: "删除" };
      bots.splice(idx, 1);
      return { out: JSON.stringify({ deleted: true, text: "已删除协作助理「测试」。" }), step: "删除" };
    },
  } as unknown as CollabBotCrudScope;
  const capabilities = createAssistantCapabilityRegistry({
    now: () => Date.now(),
    listCollabBots: () => [],
    listSpaces: () => [],
    listAgents: () => [],
    listTasks: () => [],
    listMemories: () => [],
    listPlugins: () => [],
    listDevices: () => [],
    listAccounts: () => [],
    getSettings: () => ({ confirm: "always", busyMessageMode: "steer" }),
    updateSettings: (patch: Record<string, unknown>) => patch,
    getFeishuBridge: () => undefined,
  } as unknown as Parameters<typeof createAssistantCapabilityRegistry>[0]);

  assert.equal(
    classifyToolRisk("app_capabilities_invoke", { domain: "assistants", action: "delete", args: { id: "proj_1" } }).riskClass,
    "high_risk_write",
  );

  // Promote confirmation_required to a real clickable card.
  const proposed: Array<Omit<AssistantAction, "id" | "state" | "createdAt">> = [];
  const promoted = maybePromoteCapabilityConfirmationToCard(
    { out: JSON.stringify({ ok: false, errorCode: "confirmation_required", error: "请确认修改设置" }), step: "确认" },
    "app_capabilities_invoke",
    { domain: "partners_settings", action: "update_settings", args: { customName: "演示助理" } },
    safetyApprovals,
    vault,
    (draft) => { proposed.push(draft); },
  );
  assert.equal(proposed.length, 1);
  assert.equal(proposed[0]!.kind, "safety_boundary");
  assert.equal(JSON.parse(promoted.out).blockedBySafetyBoundary, true);

  // Approving a collab_bot_delete safety card executes it immediately and blocks replay.
  const args = { name: "测试" };
  const payloadHash = computeBoundaryPayloadHash("collab_bot_delete", args);
  const pending = safetyApprovals.issuePending({
    toolName: "collab_bot_delete",
    summary: "高风险写操作审批：collab_bot_delete",
    redactedArgs: args,
    payloadHash,
  });
  const act: AssistantAction = {
    id: "act_1",
    kind: "safety_boundary",
    state: "pending",
    createdAt: Date.now(),
    summary: pending.summary,
    toolName: "collab_bot_delete",
    safetyActionId: pending.actionId,
    safetyPayloadHash: pending.payloadHash,
    args,
  };
  const first = await executeApprovedSafetyAction(act, { safetyApprovals, vault, collabBots: fakeCollab, capabilities });
  assert.equal(first.state, "done");
  assert.match(first.result, /已删除协作助理「测试」/);
  assert.equal(bots.length, 0);

  // Replay fails closed.
  await assert.rejects(
    () => executeApprovedSafetyAction(act, { safetyApprovals, vault, collabBots: fakeCollab, capabilities }),
    /审批/,
  );
});

test("pluginSetupPlan gracefully skips unsupported live probe instead of throwing HTTP 400", async (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const config = new ConfigStore(store, new Sealer(null), { targets: [] });
  config.savePluginConfig(
    "image-gen",
    {
      values: { provider: "openai_compat", baseUrl: "https://media.example.com/v1", model: "gpt-image-1" },
      secrets: { apiKey: `key_${randomUUID()}` },
    },
    "owner",
  );
  const runtime = new AssistantPluginRuntime({
    store,
    getPluginConfig: (id) => config.getEffectivePluginConfig(id),
  });
  t.after(() => runtime.close());
  const plan = await preparePluginSetup(
    {
      store,
      config,
      scope: "owner",
      actor: "owner",
      reauthorize: () => {},
      devices: () => [],
      readComputerUse: async () => ({ enabled: false, available: false } as unknown as Awaited<ReturnType<Parameters<typeof preparePluginSetup>[0]["readComputerUse"]>>),
      assistant: {
        settings: () => ({ plugins: { ...DEFAULT_PLUGINS } }),
        updateSettings: () => ({ plugins: { ...DEFAULT_PLUGINS } }),
      } as unknown as Parameters<typeof preparePluginSetup>[0]["assistant"],
      catalogService: {
        canProbeConfiguredModel: () => false,
        readCachedModels: () => [],
        status: () => ({ state: "idle", models: [] }),
      } as unknown as Parameters<typeof preparePluginSetup>[0]["catalogService"],
      runtime,
    },
    "image-gen",
    { goal: "configure_and_enable", includeLiveProbe: true },
  );
  assert.ok(plan.planId);
  assert.equal(plan.diagnosis.readiness, "ready");
  assert.equal(plan.steps.some((s) => s.kind === "live_probe"), false);
  assert.match(plan.liveProbeSkippedReason ?? "", /跳过联网核实/);
});

test("imagePermissionsForChat allows composed media plugins only when authorized", () => {
  const enabled = { ...DEFAULT_PLUGINS, "image-gen": true, "sticker-studio": true, "video-gen": true };
  assert.equal(imagePermissionsForChat(enabled, "sticker_create")["image-gen"], false);
  assert.equal(imagePermissionsForChat(enabled, "sticker_create", undefined, { allowComposedImageGen: true })["image-gen"], true);
  assert.equal(imagePermissionsForChat(enabled, "video_generate", undefined, { allowComposedImageGen: true })["image-gen"], true);
});

test("connector_webhook_dispatch enforces high_risk_write on send, signs HTTPS POST, and blocks secret over plain HTTP", async (t) => {
  assert.equal(classifyToolRisk("connector_webhook_dispatch", { action: "status" }).riskClass, "read_only");
  assert.equal(classifyToolRisk("connector_webhook_dispatch", { action: "send", text: "hi" }).riskClass, "high_risk_write");

  const store = new Store(":memory:");
  t.after(() => store.close());
  const config = new ConfigStore(store, new Sealer(null), { targets: [] });
  const signingSecret = `sig_${randomUUID()}`;
  config.apply({
    rev: config.rev(),
    connectors: [
      { id: "wh_demo", kind: "webhook", label: "Demo Hook", endpoint: "https://hooks.example.com/notify", enabled: true },
      { id: "wh_http", kind: "webhook", label: "Plain HTTP Hook", endpoint: "http://hooks.example.com/notify", enabled: true },
    ],
  }, "owner");
  config.sealGenericConnectorSecret("wh_demo", "webhook", { signingSecret }, "owner");
  config.sealGenericConnectorSecret("wh_http", "webhook", { signingSecret }, "owner");

  let capturedBody = "";
  let capturedSig = "";
  const sent = await executeDynamicConnectorTool({
    name: "connector_webhook_dispatch",
    input: { connectorId: "wh_demo", action: "send", event: "demo.ping", text: "hello" },
    config,
    isConnected: (conn, hasVault) => conn.enabled && hasVault,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    fetchImpl: async (_url, init) => {
      capturedBody = String(init?.body ?? "");
      capturedSig = new Headers(init?.headers).get("x-pocket-signature-256") ?? "";
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  assert.equal(JSON.parse(sent.out).ok, true);
  const expectedSig = `sha256=${createHmac("sha256", signingSecret).update(capturedBody).digest("hex")}`;
  assert.equal(capturedSig, expectedSig);

  const rejected = await executeDynamicConnectorTool({
    name: "connector_webhook_dispatch",
    input: { connectorId: "wh_http", action: "send", text: "hello" },
    config,
    isConnected: (conn, hasVault) => conn.enabled && hasVault,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    fetchImpl: async () => assert.fail("plain HTTP with secret must never send"),
  });
  assert.equal(JSON.parse(rejected.out).ok, false);
  assert.match(JSON.parse(rejected.out).error, /HTTPS/);
});

test("structured tool failure detection and privacy telemetry bridge record failures without leaking text", () => {
  const rawErr = JSON.stringify({ ok: false, errorCode: "owner_authority_required", error: "private message text" });
  assert.equal(isStructuredToolFailure(rawErr), true);
  assert.equal(extractStructuredToolErrorCode(rawErr), "owner_authority_required");

  const mapped = mapRelayEventToPrivacyTelemetry(
    { kind: "assistant.capability", level: "warn", ts: Date.now(), data: { decisionCode: "owner_authority_required", ms: 3 } },
    { platform: "macos", appVersion: "0.3.46-beta.33", nowMs: Date.now() },
  );
  assert.ok(mapped);
  assert.equal(mapped.event, "assistant.capability");
  assert.equal(mapped.errorCode, "owner_authority_required");
  assert.equal(JSON.stringify(mapped).includes("private message text"), false);
});

test("primary assistant customName rename syncs ConfigStore name and Assistant prompt name atomically", async (t) => {
  let resolvePrompt!: (prompt: string) => void;
  const promptSeen = new Promise<string>((resolve) => { resolvePrompt = resolve; });
  const relay = new Relay({
    dbPath: ":memory:",
    adminToken: randomUUID(),
    releasePollIntervalMs: 0,
    autoSyncUiBundles: false,
    pluginModelSyncIntervalMs: 0,
    log() {},
    llm: async (req) => {
      resolvePrompt(req.system ?? "");
      return { model: "fixture", stopReason: "end_turn", content: [{ type: "text", text: "好的。" }] };
    },
  });
  t.after(() => relay.close());
  relay.assistant.updateSettings({ customName: "演示助理" }, "assistant");
  assert.equal(relay.config.effective().name, "演示助理");
  relay.assistant.say("你是谁");
  const systemPrompt = await promptSeen;
  assert.match(systemPrompt, /演示助理/);
});
