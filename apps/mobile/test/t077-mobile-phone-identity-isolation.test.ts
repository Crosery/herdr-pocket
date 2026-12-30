/**
 * Permanent regression & order-independence suite for T-22 (Mobile Companion Phone Identity Isolation):
 * 1. Exact 4-tuple identity (`assistantId + bindingId + channel + threadId`) — zero title, room suffix,
 *    or fuzzy matching across assistants or connectors.
 * 2. Strict permutation / list-order independence for target resolution, thread mapping, and inbox sorting.
 * 3. Fail-closed read-only enforcement for legacy local records, missing bindings, ambiguous targets,
 *    offline/loading states, and cross-assistant mismatches.
 * 4. Account-level social inbox filtering (`channel:connectorId`) isolating same-platform accounts `A` vs `B`,
 *    and legacy local thread keying keeping distinct connectors in the same room separate (`A@R,B@R`).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AssistantConnectorConfig, AssistantItem, SocialPhoneThread } from "@herdr-pocket/protocol";
import {
  deriveMobileExternalThreads,
  mergeMobilePhoneThreads,
  type MobilePhoneExternalThread,
} from "../src/lib/mobilePhoneSkins.ts";
import {
  buildMobileUnifiedInboxEntries,
  buildSocialPhoneIdentityQuadKey,
  deriveMobilePhoneSocialAccounts,
  mapSocialPhoneThreadsToMobileExternal,
  parseMobileSocialFilter,
  resolveExternalThreadRemoteTarget,
  resolveMobileThreadComposerState,
  type MobilePhoneSocialChannel,
} from "../src/lib/mobilePhoneSources.ts";

const NOW = Date.UTC(2026, 0, 1, 10, 0, 0);

function makeLegacyItem(connectorId: string | undefined, threadId: string, sender = "Legacy", channel: MobilePhoneSocialChannel = "feishu"): AssistantItem {
  return {
    id: `L-${connectorId ?? "none"}-${threadId}`,
    ts: NOW,
    role: "user",
    text: "历史消息内容",
    origin: {
      channel,
      ...(connectorId ? { connectorId } : {}),
      threadId,
      sender,
      chatType: "group",
    },
  };
}

function makeRemoteThread(
  assistantId: string,
  connectorId: string,
  roomId: string,
  title = "Remote",
  channel: MobilePhoneSocialChannel = "feishu",
  bindingOverride?: string,
): SocialPhoneThread {
  const bindingId = bindingOverride ?? `binding-${connectorId}`;
  const id = ["sp", assistantId, bindingId, channel, roomId].join(":");
  return {
    id,
    assistantId,
    bindingId,
    connectorId,
    channel,
    channelLabel: channel === "feishu" ? "飞书" : "QQ",
    roomId,
    chatType: "group",
    title,
    avatarInitial: title.slice(0, 1),
    senderSummary: title,
    snippet: "远端消息",
    unreadCount: 1,
    status: "unreplied",
    takenOver: false,
    updatedAt: NOW,
    lastMessageAt: NOW,
    messages: [
      {
        id: `M-${id}`,
        threadId: id,
        assistantId,
        bindingId,
        channel,
        roomId,
        senderKind: "external",
        senderName: title,
        text: "远端消息",
        createdAt: NOW,
      },
    ],
  };
}

function makeConnectors(ids: readonly string[]): AssistantConnectorConfig[] {
  return ids.map((id) => ({
    id,
    kind: "feishu",
    label: `飞书-${id}`,
    botName: `飞书-${id}`,
    enabled: true,
    liveState: "connected",
    ownerPaired: true,
  }));
}

describe("T-22 Invariant 1 — Exact 4-Tuple Identity & Fail-Closed Cross-Assistant / Cross-Account Isolation", () => {
  test("never binds legacy main/A/R to project/A/R, project/B/R, same-title project/A/S, or ambiguous B/C remotes", () => {
    const legacy = deriveMobileExternalThreads([makeLegacyItem("A", "R", "Legacy")], "主助理", "main")[0]!;
    assert.equal(legacy.identityOrigin, "legacy_local");
    assert.equal(legacy.assistantId, "main");
    assert.equal(legacy.connectorId, "A");
    assert.equal(legacy.roomId, "R");

    const hostileRemotes: Array<{ label: string; remotes: SocialPhoneThread[] }> = [
      { label: "same-room-owner-only-diff", remotes: [makeRemoteThread("project", "A", "R")] },
      { label: "same-room-owner-and-account-diff", remotes: [makeRemoteThread("project", "B", "R")] },
      { label: "same-title-other-room-owner-diff", remotes: [makeRemoteThread("project", "A", "S", "Legacy")] },
      { label: "same-title-other-room-same-owner", remotes: [makeRemoteThread("main", "A", "S", "Legacy")] },
      { label: "ambiguous-B-C", remotes: [makeRemoteThread("project", "B", "R"), makeRemoteThread("project", "C", "R")] },
      { label: "ambiguous-C-B", remotes: [makeRemoteThread("project", "C", "R"), makeRemoteThread("project", "B", "R")] },
    ];

    for (const { label, remotes } of hostileRemotes) {
      const target = resolveExternalThreadRemoteTarget(legacy, remotes, "main");
      assert.equal(target, null, `${label}: legacy thread must NEVER resolve to a remote target`);
      const composer = resolveMobileThreadComposerState({
        thread: legacy,
        assistantName: "主助理",
        server: "https://pocket.example.com",
        linkStatus: "online",
        socialPhoneStatus: "ready",
        hasRemoteThreadTarget: Boolean(target),
      });
      assert.equal(composer.mode, "readonly", `${label}: legacy thread must be forced readonly`);
    }

    // Defense-in-depth: even if caller erroneously passes hasRemoteThreadTarget=true for legacy_local, composer stays readonly
    const forced = resolveMobileThreadComposerState({
      thread: legacy,
      assistantName: "主助理",
      server: "https://pocket.example.com",
      linkStatus: "online",
      socialPhoneStatus: "ready",
      hasRemoteThreadTarget: true,
    });
    assert.equal(forced.mode, "readonly");
  });

  test("verified remote threads resolve strictly by 4-tuple (assistantId + bindingId + channel + threadId) and reject cross-assistant spoofing", () => {
    const mainA = makeRemoteThread("main", "A", "R", "主群");
    const mainB = makeRemoteThread("main", "B", "R", "主群");
    const projectB = makeRemoteThread("project", "B", "R", "项目群");
    const remotes = [mainA, mainB, projectB];

    const mappedMain = mapSocialPhoneThreadsToMobileExternal(remotes, "main");
    assert.deepEqual(mappedMain.map((t) => t.id), [mainA.id, mainB.id]);

    const resolvedMainB = resolveExternalThreadRemoteTarget(mappedMain[1]!, remotes, "main");
    assert.equal(resolvedMainB?.id, mainB.id);
    assert.equal(resolvedMainB?.assistantId, "main");
    assert.equal(resolvedMainB?.bindingId, "binding-B");

    // Passing expectedAssistantId="project" for a main-owned thread MUST fail closed
    assert.equal(resolveExternalThreadRemoteTarget(mappedMain[1]!, remotes, "project"), null);

    // Verified project thread resolves only for project assistant
    const mappedProject = mapSocialPhoneThreadsToMobileExternal(remotes, "project");
    assert.equal(mappedProject.length, 1);
    assert.equal(resolveExternalThreadRemoteTarget(mappedProject[0]!, remotes, "project")?.id, projectB.id);
    assert.equal(resolveExternalThreadRemoteTarget(mappedProject[0]!, remotes, "main"), null);

    // Quad key refuses incomplete tuples
    assert.equal(buildSocialPhoneIdentityQuadKey({ assistantId: "main", bindingId: "", channel: "feishu", threadId: "R" }), null);
    assert.equal(buildSocialPhoneIdentityQuadKey({ assistantId: "main", bindingId: "b1", channel: "feishu", threadId: "R" }), "main\u0000b1\u0000feishu\u0000R");
  });
});

describe("T-22 Invariant 2 — Permutation / List-Order Independence & Ambiguity Fail-Closed", () => {
  test("shuffling remote threads or legacy items never changes resolved targets or deterministic ordering", () => {
    const rMainA = makeRemoteThread("main", "A", "R", "群聊");
    const rMainB = makeRemoteThread("main", "B", "R", "群聊");
    const rProjA = makeRemoteThread("project", "A", "R", "群聊");
    const rProjC = makeRemoteThread("project", "C", "R", "群聊");

    const perms: SocialPhoneThread[][] = [
      [rMainA, rMainB, rProjA, rProjC],
      [rProjC, rProjA, rMainB, rMainA],
      [rMainB, rProjC, rMainA, rProjA],
      [rProjA, rMainA, rProjC, rMainB],
    ];

    const baselineIds = mapSocialPhoneThreadsToMobileExternal(perms[0]!, "main").map((t) => t.id);
    const targetForMainA = mapSocialPhoneThreadsToMobileExternal(perms[0]!, "main").find((t) => t.connectorId === "A")!;

    for (const perm of perms) {
      const mapped = mapSocialPhoneThreadsToMobileExternal(perm, "main");
      assert.deepEqual(mapped.map((t) => t.id), baselineIds, "mapped thread order must be permutation-invariant");
      assert.equal(
        resolveExternalThreadRemoteTarget(targetForMainA, perm, "main")?.id,
        rMainA.id,
        "resolved remote target must be permutation-invariant",
      );
    }

    // Ambiguous duplicate remote entries with conflicting connectorId must fail-closed in BOTH orders
    const conflict1 = makeRemoteThread("main", "B", "R", "群聊", "feishu", "binding-shared");
    const conflict2 = makeRemoteThread("main", "C", "R", "群聊", "feishu", "binding-shared");
    const ambiguousThread: MobilePhoneExternalThread = {
      id: conflict1.id,
      source: "external",
      channel: "feishu",
      channelLabel: "飞书",
      assistantId: "main",
      bindingId: "binding-shared",
      roomId: "R",
      identityOrigin: "remote_verified",
      title: "群聊",
      snippet: "x",
      timeLabel: "10:00",
      updatedAt: NOW,
      unreadCount: 1,
      messages: [],
    };
    assert.equal(resolveExternalThreadRemoteTarget(ambiguousThread, [conflict1, conflict2], "main"), null);
    assert.equal(resolveExternalThreadRemoteTarget(ambiguousThread, [conflict2, conflict1], "main"), null);
  });
});

describe("T-22 Invariant 3 — Account-Scoped Filtering, Legacy Multi-Connector Isolation & Loading Fail-Closed", () => {
  test("filtering by same-platform account A shows strictly A and hides B", () => {
    const rMainA = makeRemoteThread("main", "A", "R", "群A");
    const rMainB = makeRemoteThread("main", "B", "R", "群B");
    const externalThreads = mapSocialPhoneThreadsToMobileExternal([rMainA, rMainB], "main");
    const accounts = deriveMobilePhoneSocialAccounts(makeConnectors(["A", "B"]), externalThreads);
    const acctA = accounts.find((a) => a.id === "A")!;
    assert.equal(acctA.filterKey, "feishu:A");
    assert.deepEqual(parseMobileSocialFilter(acctA.filterKey), { channel: "feishu", connectorId: "A" });
    assert.deepEqual(parseMobileSocialFilter("feishu"), { channel: "feishu", connectorId: null });

    const filteredA = buildMobileUnifiedInboxEntries({
      partnerThreads: [],
      externalThreads,
      dynamicUpdates: [],
      filter: "social",
      socialChannel: acctA.filterKey,
    });
    assert.deepEqual(
      filteredA.map((e) => (e.kind === "thread" && e.thread.source === "external" ? e.thread.connectorId : "")),
      ["A"],
      "filtering by account A must hide same-platform account B",
    );

    // Channel-level pill `"feishu"` still displays both A and B
    const allFeishu = buildMobileUnifiedInboxEntries({
      partnerThreads: [],
      externalThreads,
      dynamicUpdates: [],
      filter: "social",
      socialChannel: "feishu",
    });
    assert.equal(allFeishu.length, 2);
  });

  test("legacy items from connectors A and B in the same room R stay isolated into two 1-message threads", () => {
    const forward = deriveMobileExternalThreads([makeLegacyItem("A", "R"), makeLegacyItem("B", "R")], "小羊", "main");
    const reversed = deriveMobileExternalThreads([makeLegacyItem("B", "R"), makeLegacyItem("A", "R")], "小羊", "main");
    assert.deepEqual(forward.map((t) => `${t.connectorId}@${t.roomId}`), ["A@R", "B@R"]);
    assert.deepEqual(reversed.map((t) => `${t.connectorId}@${t.roomId}`), ["A@R", "B@R"]);
    assert.equal(forward[0]!.messages.length, 1);
    assert.equal(forward[1]!.messages.length, 1);

    // Legacy item without connectorId retains backward-compatible `ext:<channel>:<roomId>` key
    const noConn = deriveMobileExternalThreads([makeLegacyItem(undefined, "fs_g")], "小羊", "main");
    assert.equal(noConn[0]!.id, "ext:feishu:fs_g");
    assert.equal(mergeMobilePhoneThreads([], forward).length, 2);
  });

  test("composer stays strictly readonly while socialPhoneStatus is loading or idle (even with cached remote target)", () => {
    const rMainA = makeRemoteThread("main", "A", "R", "主群");
    const mapped = mapSocialPhoneThreadsToMobileExternal([rMainA], "main")[0]!;
    for (const status of ["loading", "idle", "offline", "unsupported"] as const) {
      const state = resolveMobileThreadComposerState({
        thread: mapped,
        assistantName: "小羊",
        server: "https://pocket.example.com",
        linkStatus: "online",
        socialPhoneStatus: status,
        hasRemoteThreadTarget: true,
      });
      assert.equal(state.mode, "readonly", `status=${status} must force readonly`);
    }
    const readyState = resolveMobileThreadComposerState({
      thread: mapped,
      assistantName: "小羊",
      server: "https://pocket.example.com",
      linkStatus: "online",
      socialPhoneStatus: "ready",
      hasRemoteThreadTarget: true,
    });
    assert.equal(readyState.mode, "editable");
  });
});
