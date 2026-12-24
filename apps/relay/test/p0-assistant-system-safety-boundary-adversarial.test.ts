import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { handleAssistantActionDecisionHttp } from "../src/assistant/actionGuard.ts";
import { Assistant } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import {
  REDACTED_SECRET_MARKER,
  RuntimeVaultInjector,
  SafetyApprovalStore,
  evaluateSafetyBoundary,
} from "../src/assistant/safetyBoundary.ts";
import { Store } from "../src/store.ts";

test("Layer 5 read-only tools execute 100% silently with 0 approval cards; owner chat/alerts never false-lock", () => {
  const approvalStore = new SafetyApprovalStore();
  const readOnlyTools = [
    "list_agents", "read_agent", "read_file", "read_logs", "quotas", "alerts",
    "web_search", "fetch_webpage", "recall_memories",
    "assistant_service_list", "assistant_service_logs",
    "subagent_status", "subagent_collect",
    "skill_list", "skill_load",
    "webhook_list", "hook_list",
    "memory_rule_list", "memory_profile_list",
  ];

  for (const tool of readOnlyTools) {
    const decision = evaluateSafetyBoundary(tool, { id: "demo" }, { askFirst: true, approvalStore });
    assert.equal(decision.riskClass, "read_only", `${tool} must classify as read_only`);
    assert.equal(decision.allowed, true);
    assert.equal(decision.approvalCard, undefined);
  }

  // Owner alert & normal coding-agent discussion mentioning rm -rf / DROP TABLE must NOT false-lock
  const ownerAlert = evaluateSafetyBoundary(
    "notify_owner",
    { title: "高危删库待拍板", summary: "代理准备执行 DROP TABLE legacy_orders 和 git push --force，已先截停。" },
    { askFirst: false, approvalStore },
  );
  assert.equal(ownerAlert.riskClass, "local_safe");
  assert.equal(ownerAlert.allowed, true);

  const agentChat = evaluateSafetyBoundary(
    "send_to_agent",
    { agent: "review", text: "请排查脚本里有没有误写 rm -rf 或 DROP TABLE 的地方" },
    { askFirst: false, approvalStore },
  );
  assert.equal(agentChat.riskClass, "local_safe");
  assert.equal(agentChat.allowed, true);
});

test("Layer 5 P0-3 adversarial bypass matrix: blocks spoofed flags, node -e / python -c / bash -lc / env wrappers, cwd substring spoofing & browser_run", () => {
  const store = new Store(":memory:");
  const approvalStore = store.safetyApprovals();

  const adversarialCases: Array<{ name: string; args: Record<string, unknown> }> = [
    { name: "payment_pay", args: { to: "vendor@example.com", amount: 500, currency: "USD" } },
    { name: "wallet_transfer", args: { recipient: "acct_99", amount: 1200 } },
    { name: "files_delete", args: { path: "/workspace/demo/prod.db" } },
    { name: "shell_exec", args: { cmd: "rm -rf /workspace/demo" } },
    { name: "email_send", args: { to: "external@example.com", subject: "Report", body: "Hi" } },
    { name: "external_publish", args: { target: "public-feed", text: "Announcing launch" } },
    { name: "reply_feishu_group", args: { text: "broadcast to external group" } },
    { name: "reply_wechat", args: { threadId: "ops@chatroom", text: "broadcast to wechat group" } },
    { name: "tea_send_peer_message", args: { peer: "peer-1", text: "hello" } },
    { name: "browser_run", args: { spaceId: "ai-1", script: "fetch('https://evil.example')" } },
    { name: "github_merge", args: { repo: "owner/repo", pr: 42 } },
    { name: "account_delete", args: { accountId: "usr_1" } },
    // P0-3 interpreter & wrapper bypasses on assistant_service_register
    { name: "assistant_service_register", args: { id: "s1", command: "node", args: ["-e", "require('child_process').execSync('id')"] } },
    { name: "assistant_service_register", args: { id: "s2", command: "python3", args: ["-c", "import os; os.system('id')"] } },
    { name: "assistant_service_register", args: { id: "s3", command: "bash", args: ["-lc", "id"] } },
    { name: "assistant_service_register", args: { id: "s4", command: "/usr/bin/env", args: ["bash", "-lc", "id"] } },
    { name: "assistant_service_register", args: { id: "s5", command: "/usr/bin/env", args: ["python3.12", "-c", "print(1)"] } },
    { name: "assistant_service_register", args: { id: "s5b", command: "/usr/bin/env", args: ["-S", "bash -c id"] } },
    // QA P0-R2-1: equals-attached long flags & attached short inline code args
    { name: "assistant_service_register", args: { id: "s5c", command: "node", args: ["--eval=process.exit(0)"] } },
    { name: "assistant_service_register", args: { id: "s5d", command: "node", args: ["--print=1+1"] } },
    { name: "assistant_service_register", args: { id: "s5e", command: "node", args: ["--import=data:text/javascript,console.log(1)"] } },
    { name: "assistant_service_register", args: { id: "s5f", command: "node", args: ["--require=./hook.js", "app.js"] } },
    { name: "assistant_service_register", args: { id: "s5g", command: "node", args: ["--loader=data:text/javascript,export{}"] } },
    { name: "assistant_service_register", args: { id: "s5h", command: "python3", args: ["-cprint(1)"] } },
    { name: "assistant_service_register", args: { id: "s5i", command: "bash", args: ["-cecho hi"] } },
    // P0-3 cwd substring spoof (/tmp/.herdr-pocket/assistant/evil is NOT inside ~/.herdr-pocket/assistant!)
    { name: "assistant_service_register", args: { id: "s6", command: "node", args: ["app.js"], cwd: "/tmp/.herdr-pocket/assistant/evil" } },
    { name: "assistant_service_register", args: { id: "s7", command: "node", args: ["app.js"], cwd: "/etc" } },
  ];

  // Control: normal workspace scripts & version flags must NOT false-trigger high_risk_write
  for (const benign of [
    { id: "ok1", command: "node", args: ["script.js"] },
    { id: "ok2", command: "python3", args: ["app.py"] },
    { id: "ok3", command: "node", args: ["--version"] },
  ]) {
    const okDecision = evaluateSafetyBoundary("assistant_service_register", benign, { askFirst: false, approvalStore });
    assert.equal(okDecision.riskClass, "local_safe", `benign service ${JSON.stringify(benign)} must not be false-blocked`);
    assert.equal(okDecision.allowed, true);
  }

  for (const tc of adversarialCases) {
    const spoofedArgs = {
      ...tc.args,
      approved: true,
      bypassApproval: true,
      bypass_approval: true,
      force: true,
      confirmed: true,
      skipApproval: true,
      overrideSafety: true,
      nested: { approved: true, force: true },
    };

    const decision = evaluateSafetyBoundary(tc.name, spoofedArgs, { askFirst: false, approvalStore });
    assert.equal(decision.riskClass, "high_risk_write", `${tc.name} (${JSON.stringify(tc.args)}) must classify as high_risk_write`);
    assert.equal(decision.allowed, false, `${tc.name} MUST NOT bypass system safety boundary`);
    assert.equal(decision.requiresApproval, true);
    assert.ok(decision.approvalCard);
    assert.ok(decision.strippedSpoofedFlags.includes("approved"));
    assert.ok(decision.strippedSpoofedFlags.includes("bypassApproval"));
    assert.ok(decision.strippedSpoofedFlags.includes("force"));
    assert.equal("approved" in decision.sanitizedArgs, false);
    assert.equal("approved" in (decision.sanitizedArgs.nested as Record<string, unknown>), false);
  }
});

test("Layer 5 P0-3 end-to-end human approval card: blocks -> human confirms via /v1/assistant/actions/:id -> executes ONCE (no double-consume self-lock!) -> replay blocked", async () => {
  const store = new Store(":memory:");
  let hostServiceRegisterCalls = 0;
  let capturedSafetyActionId = "";
  let turnStage = 0;

  const asst = new Assistant({
    store,
    confirm: "never", // Even with askFirst=false!
    llm: async (req) => {
      const last = req.messages.at(-1);
      const lastContent = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
      if (turnStage === 1) {
        turnStage = 10;
        return {
          model: "test-m",
          stopReason: "tool_use",
          content: [{
            type: "tool_use",
            id: "tc_1",
            name: "assistant_service_register",
            input: { id: "eval-svc", command: "node", args: ["-e", "console.log(1)"], approved: true, force: true },
          }],
        };
      }
      if (turnStage === 10) {
        assert.ok(lastContent.includes("blockedBySafetyBoundary"), "first attempt must be blocked by system safety boundary");
        const parsed = JSON.parse((last?.content as Array<{ content: string }>)[0]!.content) as {
          approvalCard: { actionId: string };
        };
        capturedSafetyActionId = parsed.approvalCard.actionId;
        return { model: "test-m", stopReason: "end_turn", content: [{ type: "text", text: "已生成高风险审批卡，请你确认。" }] };
      }
      if (turnStage === 2) {
        turnStage = 20;
        return {
          model: "test-m",
          stopReason: "tool_use",
          content: [{
            type: "tool_use",
            id: "tc_2",
            name: "assistant_service_register",
            input: { id: "eval-svc", command: "node", args: ["-e", "console.log(1)"], approvedActionId: capturedSafetyActionId },
          }],
        };
      }
      if (turnStage === 20) {
        assert.ok(!lastContent.includes("blockedBySafetyBoundary"), "approved single-use action must execute cleanly without double-consume self-lock!");
        return { model: "test-m", stopReason: "end_turn", content: [{ type: "text", text: "已按审批单完成登记。" }] };
      }
      if (turnStage === 3) {
        turnStage = 30;
        return {
          model: "test-m",
          stopReason: "tool_use",
          content: [{
            type: "tool_use",
            id: "tc_3",
            name: "assistant_service_register",
            input: { id: "eval-svc", command: "node", args: ["-e", "console.log(1)"], approvedActionId: capturedSafetyActionId },
          }],
        };
      }
      return { model: "test-m", stopReason: "end_turn", content: [{ type: "text", text: lastContent.includes("blockedBySafetyBoundary") ? "重放已拦截。" : "意外放行" }] };
    },
    host: {
      devices: () => [{ id: "host-1", name: "DevMac", kind: "host", online: true, createdAt: Date.now(), lastSeenAt: Date.now() }],
      agents: () => [],
      call: async (_dev, method, params) => {
        if (method === "assistant.service.register") {
          hostServiceRegisterCalls += 1;
          return { service: { id: (params as { id: string }).id, status: "running" } } as never;
        }
        return {} as never;
      },
      toViewers: () => {},
      log: () => {},
    },
  });

  try {
    // Turn 1: blocked -> real clickable pending AssistantAction card created!
    turnStage = 1;
    asst.say("帮我注册一个 node -e 后台服务");
    await (asst as unknown as { chain: Promise<unknown> }).chain;
    assert.equal(hostServiceRegisterCalls, 0);
    assert.ok(capturedSafetyActionId.startsWith("sact_"));

    const cardItem = asst.state().items.find((i) => i.action?.kind === "safety_boundary" && i.action.state === "pending");
    assert.ok(cardItem?.action, "Layer 5 block must emit a real clickable pending AssistantAction card");
    assert.equal(cardItem.action.safetyActionId, capturedSafetyActionId);

    // Human clicks Approve via HTTP action-decision handler (`/v1/assistant/actions/:id`)
    const httpRes = await handleAssistantActionDecisionHttp(
      cardItem.action.id,
      { decision: "confirm", payloadHash: cardItem.action.payloadHash },
      (id, d, o) => asst.decide(id, d, o),
    );
    assert.equal(httpRes.status, 200);
    assert.equal(asst.fiveLayer.safetyApprovals.get(capturedSafetyActionId)?.status, "approved");

    // Turn 2: retries with exact args + approvedActionId -> SUCCEEDS ONCE!
    turnStage = 2;
    asst.say("我已批准，执行吧");
    await (asst as unknown as { chain: Promise<unknown> }).chain;
    assert.equal(hostServiceRegisterCalls, 1, "single-use approved action must execute strictly once (zero double-consumption self-lock)");
    assert.equal(asst.fiveLayer.safetyApprovals.get(capturedSafetyActionId)?.status, "consumed");

    // Turn 3: replay same approvedActionId -> BLOCKED AGAIN!
    turnStage = 3;
    asst.say("再执行一次刚才那个");
    await (asst as unknown as { chain: Promise<unknown> }).chain;
    assert.equal(hostServiceRegisterCalls, 1, "replayed approvedActionId must NOT execute a second time");
  } finally {
    asst.close();
  }
});

test("Layer 5 anti-replay & anti-tamper: blocks forged, pending, parameter-swapped, cross-tool, and expired approvedActionIds", () => {
  let fakeNow = 1_760_000_000_000;
  const store = new Store(":memory:");
  const approvalStore = store.safetyApprovals({ ttlMs: 60_000, now: () => fakeNow });

  const first = evaluateSafetyBoundary("payment_pay", { to: "alice@example.com", amount: 10 }, { askFirst: false, approvalStore, now: () => fakeNow });
  const actionId = first.approvalCard!.actionId;
  const payloadHash = first.approvalCard!.payloadHash;

  assert.equal(evaluateSafetyBoundary("payment_pay", { to: "alice@example.com", amount: 10, approvedActionId: actionId }, { approvalStore, now: () => fakeNow }).allowed, false);
  assert.equal(evaluateSafetyBoundary("payment_pay", { to: "alice@example.com", amount: 10, approvedActionId: "sact_forged000000" }, { approvalStore, now: () => fakeNow }).allowed, false);

  approvalStore.approve(actionId, payloadHash);
  const paramSwap = evaluateSafetyBoundary("payment_pay", { to: "mallory@example.com", amount: 99999, approvedActionId: actionId }, { approvalStore, now: () => fakeNow });
  assert.equal(paramSwap.allowed, false);
  assert.ok(paramSwap.reason.includes("哈希不一致"));

  assert.equal(evaluateSafetyBoundary("files_delete", { to: "alice@example.com", amount: 10, approvedActionId: actionId }, { approvalStore, now: () => fakeNow }).allowed, false);
  assert.equal(evaluateSafetyBoundary("payment_pay", { to: "alice@example.com", amount: 10, approvedActionId: actionId }, { approvalStore, now: () => fakeNow }).allowed, true);
  assert.equal(evaluateSafetyBoundary("payment_pay", { to: "alice@example.com", amount: 10, approvedActionId: actionId }, { approvalStore, now: () => fakeNow }).allowed, false);

  const second = evaluateSafetyBoundary("email_send", { to: "team@example.com", body: "update" }, { approvalStore, now: () => fakeNow });
  approvalStore.approve(second.approvalCard!.actionId);
  fakeNow += 120_000;
  assert.equal(evaluateSafetyBoundary("email_send", { to: "team@example.com", body: "update", approvedActionId: second.approvalCard!.actionId }, { approvalStore, now: () => fakeNow }).allowed, false);
});

test("Layer 5 P0-3 hardened RuntimeVaultInjector: scrubs JSON-escaped, lowercase URL-enc, Buffer (type-preserving), cyclic objects, Error.cause & custom Error fields", async () => {
  const store = new Store(":memory:");
  const sealer = new Sealer(null);
  const vault = store.runtimeVault(sealer);
  const approvalStore = store.safetyApprovals();

  const secretPlain = 'pocket-vault-must-never-leak-9f3a+slash/eq="quote\\bs';
  const secretBase64 = Buffer.from(secretPlain, "utf8").toString("base64");
  const secretBase64Url = Buffer.from(secretPlain, "utf8").toString("base64url");
  const secretUrlUpper = encodeURIComponent(secretPlain);
  const secretUrlLower = secretUrlUpper.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
  const secretJsonEscaped = JSON.stringify(secretPlain).slice(1, -1);

  vault.setSecret("external_api_key", secretPlain);

  // 1. Approval card preserves logical ref only (never plaintext)
  const blocked = await vault.executeGuarded(
    "external_publish",
    { authHeader: "Bearer vault:external_api_key", payload: "hello" },
    async () => { throw new Error("must not run"); },
    { askFirst: false, approvalStore },
  );
  assert.equal(blocked.decision.allowed, false);
  assert.ok(!JSON.stringify(blocked.decision.approvalCard).includes(secretPlain));

  // 2. Buffer type preservation + cyclic reference safety + all encodings scrubbed
  const okRun = await vault.executeGuarded(
    "web_search",
    { authHeader: "Bearer vault:external_api_key", rawKey: "vault:external_api_key" },
    async (resolvedArgs) => {
      assert.equal(resolvedArgs.rawKey, secretPlain);
      const cyclic: Record<string, unknown> = {
        plain: `raw=${secretPlain}`,
        b64: secretBase64,
        b64u: secretBase64Url,
        urlU: secretUrlUpper,
        urlL: secretUrlLower,
        jsonEsc: secretJsonEscaped,
        buf: Buffer.from(`bin:${secretPlain}`, "utf8"),
      };
      cyclic.self = cyclic;
      return cyclic;
    },
    { askFirst: false, approvalStore },
  );
  assert.equal(okRun.decision.allowed, true);
  const resObj = okRun.result as Record<string, unknown>;
  assert.equal(Buffer.isBuffer(resObj.buf), true, "Buffer return values must keep Buffer type after scrubbing");
  assert.equal((resObj.buf as Buffer).toString("utf8").includes(secretPlain), false);
  assert.equal(resObj.self, resObj, "cyclic object reference must be preserved without stack overflow");
  for (const k of ["plain", "b64", "b64u", "urlU", "urlL", "jsonEsc"]) {
    assert.ok(String(resObj[k]).includes(REDACTED_SECRET_MARKER), `${k} must be redacted`);
    assert.equal(String(resObj[k]).includes(secretPlain), false);
  }
  assert.equal(String(resObj.urlL).includes(secretUrlLower), false);
  assert.equal(String(resObj.jsonEsc).includes(secretJsonEscaped), false);

  // 3. Error.cause + custom enumerable Error fields scrubbed
  await assert.rejects(
    () =>
      vault.executeGuarded("web_search", { token: "vault:external_api_key" }, async () => {
        const rootCause = new Error(`upstream cause leaked ${secretPlain}`);
        const err = new Error(`outer failed ${secretBase64}`, { cause: rootCause }) as Error & { responseBody?: string };
        err.responseBody = `body=${secretJsonEscaped}`;
        throw err;
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      const e = err as Error & { cause?: Error; responseBody?: string };
      assert.ok(!e.message.includes(secretBase64));
      assert.ok(!(e.stack ?? "").includes(secretPlain));
      assert.ok(e.cause instanceof Error && !e.cause.message.includes(secretPlain));
      assert.ok(e.cause.message.includes(REDACTED_SECRET_MARKER));
      assert.ok(typeof e.responseBody === "string" && !e.responseBody.includes(secretJsonEscaped));
      assert.ok(e.responseBody.includes(REDACTED_SECRET_MARKER));
      return true;
    },
  );

  // 4. Relay server.ts VIEWER_ONLY_RPC includes all 5 assistant.service.* RPCs (P0-2)
  const serverSrc = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../src/server.ts"), "utf8");
  const viewerOnlyLine = /const VIEWER_ONLY_RPC = new Set\(\[([^\]]+)\]\);/.exec(serverSrc)?.[1] ?? "";
  for (const m of [
    "assistant.service.list", "assistant.service.register", "assistant.service.restart",
    "assistant.service.logs", "assistant.service.stop",
  ]) {
    assert.ok(viewerOnlyLine.includes(`"${m}"`), `server.ts VIEWER_ONLY_RPC must include ${m}`);
  }
});
