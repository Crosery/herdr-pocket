/**
 * Deterministic regression tests for Collab Bot Space Binding (Protocol + Relay):
 * - Schema validation, deduplication, bounds, path-traversal/control-char guards, legacy compatibility
 * - Relay CRUD persistence (`/v1/assistant/project-bots`, `/overview`, `/direct/:id/profile`) across DB reopen
 * - Automatic system prompt & turn context injection of linked spaces + active agents summary
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  BOT_DIRECT_ROOM_PATH,
  COLLAB_BOT_SPACE_LIMITS,
  PROJECT_BOT_API_PREFIX,
  PROJECT_BOT_OVERVIEW_PATH,
  UNBOUND_BOT_REPO,
  isValidLinkedSpaceCwd,
  normalizeCollabBotLinkedSpaces,
  resolveBotLinkedSpaces,
  sameCollabBotLinkedSpaces,
  validateCollabBotLinkedSpaces,
  type Agent,
  type CollabBotLinkedSpace,
  type CollabBotSettings,
  type Device,
  type ProjectBotOverviewSnapshot,
  type ProjectBotRecord,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import type { LlmRequest } from "../src/assistant/llm.ts";
import { buildLinkedSpacesContext } from "../src/assistant/collabBotSpaceContext.ts";
import { projectReader, projectTarget } from "../src/assistant/projectProgress.ts";
import { ProjectBotStore } from "../src/assistant/projectBotStore.ts";

async function createRelayFixture(t: TestContext, dbPath = ":memory:") {
  const calls: LlmRequest[] = [];
  const relay = new Relay({
    dbPath,
    adminToken: randomUUID(),
    releasePollIntervalMs: 0,
    autoSyncUiBundles: false,
    assistant: { targets: [] },
    pluginModelSyncIntervalMs: 0,
    log: () => {},
    llm: async (req) => {
      calls.push(req);
      return { model: "fixture", stopReason: "end_turn", content: [{ type: "text", text: "已收到空间上下文" }] };
    },
  });
  t.after(() => relay.close());
  const port = await relay.listen(0, "localhost");
  const baseUrl = `http://localhost:${port}`;
  const viewer = relay.store.createDevice({ name: "Owner", kind: "viewer" });

  async function api<T>(urlPath: string, method = "GET", body?: unknown, expected = 200): Promise<T> {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        authorization: `Bearer ${viewer.token}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json()) as T;
    assert.equal(res.status, expected, `${method} ${urlPath} -> ${res.status} ${JSON.stringify(data)}`);
    return data;
  }

  return { relay, viewer, calls, api };
}

test("protocol linkedSpaces validation deduplicates, enforces limits & rejects unsafe paths", () => {
  assert.equal(isValidLinkedSpaceCwd("/workspace/demo"), true);
  assert.equal(isValidLinkedSpaceCwd("~/work/demo"), true);
  assert.equal(isValidLinkedSpaceCwd("C:\\workspace\\demo"), true);
  assert.equal(isValidLinkedSpaceCwd("/workspace/../etc/passwd"), false);
  assert.equal(isValidLinkedSpaceCwd("relative/path"), false);
  assert.equal(isValidLinkedSpaceCwd("/workspace/demo\0evil"), false);
  assert.equal(isValidLinkedSpaceCwd("/workspace/demo\u202eevil"), false);
  assert.equal(isValidLinkedSpaceCwd(UNBOUND_BOT_REPO), false);

  const deduped = validateCollabBotLinkedSpaces([
    { deviceId: "dev-mac", spaceId: "sp-1", spaceName: "前端工作区", cwd: "/workspace/web" },
    { deviceId: "dev-mac", spaceId: "sp-1", spaceName: "前端工作区", cwd: "/workspace/web/" },
    { deviceId: "dev-mac", spaceName: "前端工作区", spaceKey: "dev-mac::sp-1" },
    { deviceId: "dev-linux", spaceId: "sp-2", spaceName: "后端服务", cwd: "/workspace/api" },
  ]);
  assert.equal(deduped.ok, true);
  if (deduped.ok) {
    assert.equal(deduped.spaces.length, 2);
    assert.equal(deduped.spaces[0]?.spaceKey, "dev-mac::sp-1");
    assert.equal(deduped.spaces[0]?.cwd, "/workspace/web");
    assert.equal(deduped.spaces[1]?.spaceId, "sp-2");
  }

  // Rejects > maxLinkedSpaces distinct items
  const tooMany = Array.from({ length: COLLAB_BOT_SPACE_LIMITS.maxLinkedSpaces + 1 }, (_, i) => ({
    deviceId: "dev-mac",
    spaceId: `sp-${i}`,
    spaceName: `空间-${i}`,
    cwd: `/workspace/s-${i}`,
  }));
  assert.equal(validateCollabBotLinkedSpaces(tooMany).ok, false);

  // Rejects illegal cwd, overlong name, control chars, non-array
  assert.equal(validateCollabBotLinkedSpaces("not-an-array").ok, false);
  assert.equal(validateCollabBotLinkedSpaces([{ deviceId: "dev-mac", spaceName: "坏路径", cwd: "/workspace/../secret" }]).ok, false);
  assert.equal(validateCollabBotLinkedSpaces([{ deviceId: "dev-mac", spaceName: "a".repeat(COLLAB_BOT_SPACE_LIMITS.maxSpaceNameChars + 1) }]).ok, false);
  assert.equal(validateCollabBotLinkedSpaces([{ deviceId: "dev\u0007", spaceName: "空间" }]).ok, false);
  assert.equal(validateCollabBotLinkedSpaces([{ deviceId: "dev-mac", spaceName: "空间", spaceKey: "dev-mac\u0000bad" }]).ok, false);

  // Legacy fallback vs explicit empty linkedSpaces
  const legacyResolved = resolveBotLinkedSpaces({
    deviceId: "dev-mac",
    spaceId: "legacy-sp",
    spaceName: "旧空间",
    repoPath: "/workspace/legacy",
  });
  assert.equal(legacyResolved.length, 1);
  assert.equal(legacyResolved[0]?.spaceName, "旧空间");
  assert.equal(legacyResolved[0]?.cwd, "/workspace/legacy");

  const explicitlyUnlinked = resolveBotLinkedSpaces({
    deviceId: "dev-mac",
    spaceId: "legacy-sp",
    spaceName: "旧空间",
    repoPath: "/workspace/legacy",
    linkedSpaces: [],
  });
  assert.deepEqual(explicitlyUnlinked, []);

  // Defensive normalizer drops bad entries without throwing
  const normalized = normalizeCollabBotLinkedSpaces([
    null,
    { deviceId: "", spaceName: "无效" },
    { deviceId: "dev-mac", spaceName: "有效空间", cwd: "/workspace/../bad" },
  ]);
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0]?.spaceName, "有效空间");
  assert.equal(normalized[0]?.cwd, undefined);
  assert.equal(sameCollabBotLinkedSpaces(normalized, [{ deviceId: "dev-mac", spaceName: "有效空间" }]), true);
});

test("relay CRUD persists linkedSpaces across project-bots, overview, profile endpoints, and SQLite reopen", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hp-bot-spaces-"));
  const dbPath = path.join(dir, "relay.db");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const f = await createRelayFixture(t, dbPath);
  const initialSpaces: CollabBotLinkedSpace[] = [
    { deviceId: "dev-mac", spaceId: "sp-core", spaceKey: "dev-mac::sp-core", spaceName: "核心空间", cwd: "/workspace/core" },
    { deviceId: "dev-mac", spaceId: "sp-core", spaceName: "核心空间", cwd: "/workspace/core" }, // duplicate
    { deviceId: "dev-linux", spaceId: "sp-ops", spaceName: "运维空间", cwd: "/workspace/ops" },
  ];

  // Create via POST /v1/assistant/project-bots
  const created = await f.api<{ bot: ProjectBotRecord }>(
    PROJECT_BOT_API_PREFIX,
    "POST",
    {
      name: "空间管家",
      repoPath: UNBOUND_BOT_REPO,
      roleKind: "specialist",
      specialty: "多空间跟进",
      linkedSpaces: initialSpaces,
    },
    201,
  );
  assert.equal(created.bot.linkedSpaces?.length, 2);
  assert.deepEqual(created.bot.linkedSpaces?.map((s) => s.spaceName), ["核心空间", "运维空间"]);

  // Reject invalid update payload with HTTP 400 and leave existing binding intact
  await f.api(
    `${PROJECT_BOT_API_PREFIX}/${created.bot.projectId}`,
    "PATCH",
    { linkedSpaces: [{ deviceId: "dev-mac", spaceName: "越界", cwd: "/workspace/../etc" }] },
    400,
  );

  // Verify GET /v1/assistant/project-bots/:id & /overview & /profile all return persisted linkedSpaces
  const fetched = await f.api<{ bot: ProjectBotRecord }>(`${PROJECT_BOT_API_PREFIX}/${created.bot.projectId}`);
  assert.equal(fetched.bot.linkedSpaces?.length, 2);

  const overview = await f.api<ProjectBotOverviewSnapshot>(PROJECT_BOT_OVERVIEW_PATH);
  const entry = overview.projects.find((p) => p.bot.projectId === created.bot.projectId);
  assert.equal(entry?.bot.linkedSpaces?.length, 2);

  const profileUrl = `${BOT_DIRECT_ROOM_PATH}/${created.bot.projectId}/profile`;
  const settings = await f.api<CollabBotSettings>(profileUrl);
  assert.equal(settings.bot.linkedSpaces?.length, 2);

  // Update via profile PATCH (replace with 1 space)
  const updatedViaProfile = await f.api<CollabBotSettings>(profileUrl, "PATCH", {
    revision: settings.profile.revision,
    linkedSpaces: [{ deviceId: "dev-linux", spaceId: "sp-ops", spaceName: "运维空间", cwd: "/workspace/ops" }],
  });
  assert.equal(updatedViaProfile.bot.linkedSpaces?.length, 1);
  assert.equal(updatedViaProfile.bot.linkedSpaces?.[0]?.spaceName, "运维空间");

  // Reopen SQLite store directly to prove durable persistence
  const reopened = new ProjectBotStore(dbPath);
  t.after(() => reopened.close());
  const persisted = reopened.getBot(created.bot.projectId);
  assert.equal(persisted?.linkedSpaces?.length, 1);
  assert.equal(persisted?.linkedSpaces?.[0]?.deviceId, "dev-linux");
  assert.equal(persisted?.linkedSpaces?.[0]?.spaceId, "sp-ops");

  // Unlink all spaces via PATCH linkedSpaces: []
  const unlinked = await f.api<{ bot: ProjectBotRecord }>(
    `${PROJECT_BOT_API_PREFIX}/${created.bot.projectId}`,
    "PATCH",
    { linkedSpaces: [] },
  );
  assert.deepEqual(unlinked.bot.linkedSpaces, []);
});

test("direct and group turns automatically inject linked spaces & active agent summaries without leaking private fields", async (t) => {
  const f = await createRelayFixture(t);
  const hostOnline: Device = { id: "dev-mac", name: "设计主工作站", kind: "host", online: true, createdAt: 1, lastSeenAt: 100 };
  const hostOffline: Device = { id: "dev-win", name: "构建测试机", kind: "host", online: false, createdAt: 2, lastSeenAt: 50 };
  const agents: Agent[] = [
    {
      key: "dev-mac/hc:t1", deviceId: "dev-mac", source: "hc", localId: "t1", harness: "claude-code",
      title: "重构网关路由", spaceId: "sp-core", spaceName: "核心空间", cwd: "/workspace/core",
      status: "working", statusNote: "正在跑集成测试", isShell: false, updatedAt: 500,
    },
    {
      key: "dev-mac/hc:t2", deviceId: "dev-mac", source: "hc", localId: "t2", harness: "codex",
      title: "修复鉴权边界", where: "核心空间 / 后端", cwd: "/workspace/core/api",
      status: "blocked", interaction: { kind: "permission", prompt: "确认写入迁移脚本", source: "structured_tool" }, isShell: false, updatedAt: 600,
    },
    {
      key: "dev-mac/hc:shell", deviceId: "dev-mac", source: "hc", localId: "shell", harness: "sh",
      title: "zsh", spaceId: "sp-core", spaceName: "核心空间", cwd: "/workspace/core",
      status: "idle", isShell: true, updatedAt: 700,
    },
    {
      key: "dev-mac/hc:other", deviceId: "dev-mac", source: "hc", localId: "other", harness: "claude-code",
      title: "无关空间的会话", spaceId: "sp-unrelated", spaceName: "无关空间", cwd: "/workspace/unrelated",
      status: "working", isShell: false, updatedAt: 800,
    },
    {
      key: "dev-win/hc:off", deviceId: "dev-win", source: "hc", localId: "off", harness: "codex",
      title: "离线主机旧会话", spaceId: "sp-build", spaceName: "构建空间", cwd: "C:\\work\\build",
      status: "working", isShell: false, updatedAt: 900,
    },
  ];

  const host = (f.relay.assistant as unknown as { host: Record<string, unknown> }).host;
  Object.assign(host, {
    devices: () => [hostOnline, hostOffline],
    agents: () => agents,
  });

  const runtime = f.relay.assistant.projectBots;
  const bot = runtime.createBot({
    name: "核心空间助理",
    repoPath: UNBOUND_BOT_REPO,
    roleKind: "specialist",
    specialty: "聚焦核心空间状态与阻塞排查",
    soulSummary: "PRIVATE_SOUL_DO_NOT_LEAK",
    memorySummary: "PRIVATE_MEM_DO_NOT_LEAK",
    secretGrants: ["PRIVATE_SECRET_GRANT"],
    linkedSpaces: [
      { deviceId: "dev-mac", spaceId: "sp-core", spaceName: "核心空间", cwd: "/workspace/core" },
      { deviceId: "dev-win", spaceId: "sp-build", spaceName: "构建空间", cwd: "C:\\work\\build" },
    ],
  });

  // Verify pure builder snapshot
  const built = buildLinkedSpacesContext(bot, { devices: () => [hostOnline, hostOffline], agents: () => agents });
  assert.ok(built);
  assert.equal(built.spaces.length, 2);
  assert.deepEqual(built.spaces[0]?.agents.map((a) => a.title), ["修复鉴权边界", "重构网关路由"]);
  assert.equal(built.spaces[1]?.deviceOnline, false);
  assert.equal(built.spaces[1]?.agents.length, 0);

  // Direct room turn injects linked spaces + active agents into system prompt & turn context
  const direct = runtime.collaboration.openDirectRoom(bot.projectId);
  runtime.collaboration.postRoomMessage(direct.roomId, "帮我看看现在空间里什么情况？", randomUUID());
  await runtime.collaboration.bridge.engine.waitForIdle();

  assert.equal(f.calls.length, 1);
  const directCall = f.calls[0]!;
  assert.match(directCall.system, /你当前负责以下关联空间/);
  assert.match(directCall.system, /核心空间/);
  assert.match(directCall.system, /设计主工作站/);
  assert.match(directCall.system, /\/workspace\/core/);
  assert.match(directCall.system, /重构网关路由/);
  assert.match(directCall.system, /修复鉴权边界/);
  assert.match(directCall.system, /构建空间/);
  assert.match(directCall.system, /离线/);
  // Must NOT include shells, unrelated space agents, offline agents, or private fields
  assert.doesNotMatch(directCall.system, /无关空间的会话|离线主机旧会话|zsh|PRIVATE_SOUL_DO_NOT_LEAK|PRIVATE_MEM_DO_NOT_LEAK|PRIVATE_SECRET_GRANT/);

  const userTurnText = JSON.stringify(directCall.messages);
  assert.match(userTurnText, /linkedSpaces/);
  assert.match(userTurnText, /核心空间/);
  assert.match(userTurnText, /重构网关路由/);
  assert.doesNotMatch(userTurnText, /无关空间的会话|PRIVATE_SOUL_DO_NOT_LEAK|PRIVATE_MEM_DO_NOT_LEAK|PRIVATE_SECRET_GRANT/);

  // Group room turn also receives linked spaces context in system prompt
  const peer = runtime.createBot({ name: "协同伙伴", repoPath: UNBOUND_BOT_REPO, roleKind: "specialist" });
  const group = runtime.collaboration.createRoom({
    name: "空间协同群",
    memberBotIds: [bot.projectId, peer.projectId],
    leadBotId: bot.projectId,
    replyMode: "lead",
  });
  runtime.collaboration.postRoomMessage(group.roomId, "同步一下负责空间的当前状态", randomUUID());
  await runtime.collaboration.bridge.engine.waitForIdle();

  assert.equal(f.calls.length, 2);
  const groupCall = f.calls[1]!;
  assert.match(groupCall.system, /核心空间/);
  assert.match(groupCall.system, /重构网关路由/);

  // After unlinking spaces, subsequent turn stops injecting old linked spaces
  runtime.updateBot(bot.projectId, { linkedSpaces: [] });
  runtime.collaboration.postRoomMessage(direct.roomId, "现在还有关联空间吗？", randomUUID());
  await runtime.collaboration.bridge.engine.waitForIdle();

  assert.equal(f.calls.length, 3);
  assert.doesNotMatch(f.calls[2]!.system, /你当前负责以下关联空间|重构网关路由/);
});

test("projectTarget and projectReader respect explicit linkedSpaces rebind/unlink without falling back to legacy space", async (t) => {
  const f = await createRelayFixture(t);
  const runtime = f.relay.assistant.projectBots;
  const legacyBot = runtime.createBot({
    name: "旧空间项目经理",
    deviceId: "dev-legacy",
    spaceId: "sp-legacy",
    spaceName: "旧遗留空间",
    repoPath: "/workspace/legacy",
    roleKind: "project",
  });

  // 1. Legacy bot without linkedSpaces still resolves legacy target
  assert.deepEqual(projectTarget(legacyBot), {
    deviceId: "dev-legacy",
    params: { spaceId: "sp-legacy", repoPath: "/workspace/legacy" },
  });

  // 2. Rebinding linkedSpaces overrides legacy space strictly
  const rebound = runtime.updateBot(legacyBot.projectId, {
    linkedSpaces: [{ deviceId: "dev-new", spaceId: "sp-new", spaceName: "新关联空间", cwd: "/workspace/new" }],
  }).bot;
  assert.deepEqual(projectTarget(rebound), {
    deviceId: "dev-new",
    params: { spaceId: "sp-new", repoPath: "/workspace/new" },
  });

  // 3. Explicitly unlinking linkedSpaces: [] yields undefined and never calls host RPC on legacy space
  const unlinked = runtime.updateBot(legacyBot.projectId, { linkedSpaces: [] }).bot;
  assert.equal(projectTarget(unlinked), undefined);
  let rpcCalls = 0;
  const reader = projectReader(
    unlinked,
    runtime.store,
    {
      devices: () => [{ id: "dev-legacy", name: "Legacy", kind: "host", online: true, createdAt: 1, lastSeenAt: 10 }],
      agents: () => [],
      call: async () => { rpcCalls += 1; return {} as never; },
    },
    () => true,
  );
  assert.equal(reader.available, false);
  const res = await reader.read();
  assert.equal(res.verified, false);
  assert.equal(rpcCalls, 0);
});
