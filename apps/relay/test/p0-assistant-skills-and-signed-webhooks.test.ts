import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ASSISTANT_TOOL_NAME_RE } from "@herdr-pocket/protocol";
import { Sealer } from "../src/assistant/configstore.ts";
import {
  WEBHOOK_REPLAY_WINDOW_MS,
  evaluateConditionPredicate,
  handleInboundWebhookHttp,
  handleWebhookAdminHttp,
  isSafeRegexPattern,
  signWebhookPayload,
} from "../src/assistant/eventHooks.ts";
import { FIVE_LAYER_TOOL_DEFS, createFiveLayerRuntime, executeFiveLayerTool } from "../src/assistant/fiveLayerTools.ts";
import { SkillPlaybookRegistry, truncateUtf8BufferCleanly } from "../src/assistant/skillPlaybooks.ts";
import { buildBuiltinTools, describeRelayToolRunningTitle } from "../src/assistant/toolRegistry.ts";
import { readHttpBody, readHttpJson } from "../src/httpAuth.ts";
import { Store } from "../src/store.ts";

test("P0-1: all built-in + 5-layer tool names strictly match /^[a-zA-Z0-9_-]{1,64}$/ with Chinese running titles", () => {
  const computerStub = { name: "computer_act", description: "desktop", input_schema: { type: "object", properties: {} } };
  const all = [...buildBuiltinTools(computerStub), ...FIVE_LAYER_TOOL_DEFS];
  assert.ok(FIVE_LAYER_TOOL_DEFS.length >= 21, `expected >= 21 5-layer tools, got ${FIVE_LAYER_TOOL_DEFS.length}`);
  for (const t of all) {
    assert.match(t.name, ASSISTANT_TOOL_NAME_RE, `tool name "${t.name}" must strictly match Anthropic/OpenAI regex (no dots)`);
  }
  for (const t of FIVE_LAYER_TOOL_DEFS) {
    const title = describeRelayToolRunningTitle(t.name, {});
    assert.ok(!title.startsWith(`执行 ${t.name}`), `5-layer tool "${t.name}" must have a Chinese running title, got "${title}"`);
  }
});

test("Layer 3B & P2-1: lazy Skill Playbooks use O_NOFOLLOW + UTF-8 byte boundary truncation with prompt-budget-gate 6/6 PASS", () => {
  const registry = new SkillPlaybookRegistry();
  assert.equal(registry.list().length, 4);
  assert.deepEqual(registry.getLoadedIds(), []);

  assert.equal(registry.buildDynamicContextForQuery("你好，今天怎么样"), "");
  assert.deepEqual(registry.getLoadedIds(), []);

  const prDyn = registry.buildDynamicContextForQuery("帮我 review 这个 PR 的 diff 有没有边界问题");
  assert.ok(prDyn.includes("PR 代码评审作业手册"));
  assert.deepEqual(registry.getLoadedIds(), ["pr-review"]);

  const svcPb = registry.load("service-ops");
  assert.ok(svcPb && svcPb.content.includes("assistant_service_list"));
  assert.equal(registry.load("../base"), null);

  // P2-1: UTF-8 byte truncation never emits U+FFFD broken replacement characters
  const cjk = Buffer.from("一二三四五六七八九十", "utf8"); // 30 bytes (3 bytes per char)
  const cut = truncateUtf8BufferCleanly(cjk, 10); // cuts mid-4th char -> must cleanly drop partial bytes to 9 bytes ("一二三")
  assert.equal(cut, "一二三");
  assert.equal(cut.includes("\uFFFD"), false);

  // P2-1: Symlinked markdown inside workspace skills dir is refused via O_NOFOLLOW
  const tmp = mkdtempSync(join(tmpdir(), "pocket-skill-sec-"));
  try {
    const outside = join(tmp, "secret.md");
    writeFileSync(outside, "# secret", "utf8");
    const wsSkills = join(tmp, "skills");
    execFileSync("mkdir", ["-p", wsSkills]);
    symlinkSync(outside, join(wsSkills, "pr-review.md"));
    const customReg = new SkillPlaybookRegistry({ workspaceSkillsDir: wsSkills });
    const loaded = customReg.load("pr-review");
    assert.equal(loaded?.source, "builtin", "symlinked workspace override must be ignored, falling back to builtin");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // Prompt budget gate 6/6 PASS
  const gateScript = resolve(dirname(fileURLToPath(import.meta.url)), "../../../scripts/verify/prompt-budget-gate.mjs");
  const budget = JSON.parse(execFileSync(process.execPath, [gateScript, "--json"], { encoding: "utf8" })) as {
    ok: boolean;
    checks: Array<{ id: string; ok: boolean; bytes: number; maxBytes: number }>;
    violations: unknown[];
  };
  assert.equal(budget.ok, true, `prompt-budget-gate failed: ${JSON.stringify(budget.violations)}`);
  assert.equal(budget.checks.length, 6);
});

test("Layer 3C P0-4: signed webhooks block replay across header swaps & /clear, eliminate existence oracle, and expose Viewer create/rotate API", async () => {
  let fakeNow = 1_760_000_000_000;
  const store = new Store(":memory:");
  const sealer = new Sealer(null);
  const mailbox = store.turnMailbox(sealer, { now: () => fakeNow });
  const wokenIds: string[] = [];
  const hooks = store.eventHooks(sealer, { mailbox, now: () => fakeNow, onWake: (entry) => wokenIds.push(entry.id) });

  // LLM tool `webhook_create` NEVER returns plaintext secret
  const runtime = createFiveLayerRuntime({ store, sealer, mailbox, now: () => fakeNow });
  try {
    const toolRes = await executeFiveLayerTool(
      "webhook_create",
      { name: "Prompt Safe Hook" },
      { runtime, askFirst: false, resolveHostDeviceId: () => "host-1", callHost: async <T = unknown>() => ({}) as T },
    );
    assert.ok(toolRes && !toolRes.out.includes("whsec_"), "LLM tool output must NEVER contain raw whsec_ secret");
  } finally {
    runtime.close();
  }

  // Mount BOTH inbound webhook route and authenticated Viewer admin route
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void (async () => {
      if (await handleInboundWebhookHttp(req, res, url.pathname, hooks, readHttpBody)) return;
      if (await handleWebhookAdminHttp(req, res, url.pathname, hooks, readHttpJson)) return;
      res.writeHead(404);
      res.end("not found");
    })();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Authenticated Viewer creates webhook via admin API and receives one-time secret
    const createResp = await fetch(`${base}/v1/assistant/webhooks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Deploy Alerts", description: "CI release hook" }),
    });
    assert.equal(createResp.status, 201);
    const created = (await createResp.json()) as { webhook: { hookId: string; endpointPath: string }; secret: string };
    assert.ok(created.secret.startsWith("whsec_"));

    // List endpoint NEVER contains secret
    const listResp = await fetch(`${base}/v1/assistant/webhooks`);
    assert.equal(listResp.status, 200);
    assert.ok(!(await listResp.text()).includes(created.secret));

    const endpointUrl = `${base}${created.webhook.endpointPath}`;
    const body = JSON.stringify({ event: "build.failed", service: "api" });
    const freshTs = String(fakeNow);
    const validSigned = signWebhookPayload(created.secret, body, freshTs);

    // Missing signature -> 401; missing timestamp -> 401
    assert.equal((await fetch(endpointUrl, { method: "POST", body })).status, 401);
    assert.equal(
      (await fetch(endpointUrl, { method: "POST", headers: { "x-pocket-signature-256": validSigned.signature }, body })).status,
      401,
    );

    // Zero existence oracle: unknown hookId, invalid signature, expired timestamp & disabled hook ALL return identical 403 payload!
    const rUnknown = await fetch(`${base}/v1/assistant/webhooks/whk_doesnotexist1234`, {
      method: "POST",
      headers: { "x-pocket-signature-256": validSigned.signature, "x-pocket-timestamp": freshTs },
      body,
    });
    const rBadSig = await fetch(endpointUrl, {
      method: "POST",
      headers: { "x-pocket-signature-256": `sha256=${"0".repeat(64)}`, "x-pocket-timestamp": freshTs },
      body,
    });
    const expiredTs = String(fakeNow - WEBHOOK_REPLAY_WINDOW_MS - 60_000);
    const expiredSigned = signWebhookPayload(created.secret, body, expiredTs);
    const rExpired = await fetch(endpointUrl, {
      method: "POST",
      headers: { "x-pocket-signature-256": expiredSigned.signature, "x-pocket-timestamp": expiredTs },
      body,
    });
    assert.equal(rUnknown.status, 403);
    assert.equal(rBadSig.status, 403);
    assert.equal(rExpired.status, 403);
    const bodyUnknown = await rUnknown.text();
    assert.equal(await rBadSig.text(), bodyUnknown, "invalid signature and unknown hookId must return identical 403 body");
    assert.equal(await rExpired.text(), bodyUnknown, "expired timestamp and unknown hookId must return identical 403 body");

    // Disabled hook also returns identical 403 body
    hooks.setWebhookEnabled(created.webhook.hookId, false);
    const rDisabled = await fetch(endpointUrl, {
      method: "POST",
      headers: { "x-pocket-signature-256": validSigned.signature, "x-pocket-timestamp": freshTs },
      body,
    });
    assert.equal(rDisabled.status, 403);
    assert.equal(await rDisabled.text(), bodyUnknown);
    hooks.setWebhookEnabled(created.webhook.hookId, true);

    // Valid signed request -> 202 Accepted & internalSystemWake=true
    const rOk = await fetch(endpointUrl, {
      method: "POST",
      headers: { "x-pocket-signature-256": validSigned.signature, "x-pocket-timestamp": freshTs, "x-pocket-delivery-id": "dlv-1" },
      body,
    });
    assert.equal(rOk.status, 202);
    assert.equal(wokenIds.length, 1);
    assert.equal(mailbox.list().items[0]?.meta?.internalSystemWake, true);

    // Replay attack with forged/changed unsigned X-Pocket-Delivery-Id -> 403 REJECTED & triggerCount stays 1!
    const rSwapHeader = await fetch(endpointUrl, {
      method: "POST",
      headers: { "x-pocket-signature-256": validSigned.signature, "x-pocket-timestamp": freshTs, "x-pocket-delivery-id": "dlv-forged-999" },
      body,
    });
    assert.equal(rSwapHeader.status, 403);
    assert.equal(wokenIds.length, 1);
    assert.equal(hooks.listWebhooks().find((w) => w.hookId === created.webhook.hookId)?.triggerCount, 1);

    // Replay attack AFTER clearing mailbox (/clear) -> STILL 403 REJECTED (independent SQLite replay ledger)!
    mailbox.clearChannel("main");
    const rAfterClear = await fetch(endpointUrl, {
      method: "POST",
      headers: { "x-pocket-signature-256": validSigned.signature, "x-pocket-timestamp": freshTs },
      body,
    });
    assert.equal(rAfterClear.status, 403);
    assert.equal(hooks.listWebhooks().find((w) => w.hookId === created.webhook.hookId)?.triggerCount, 1);

    // QA P1-R2-1: Forward clock-skew (+4m50s) delivery must NOT become replayable at +5m01s!
    const forwardSkewOffsetMs = 4 * 60_000 + 50_000;
    const pastWindowStepMs = 5 * 60_000 + 1_000;
    const forwardTs = String(fakeNow + forwardSkewOffsetMs);
    const forwardBody = JSON.stringify({ event: "clock.skew.check" });
    const forwardSigned = signWebhookPayload(created.secret, forwardBody, forwardTs);
    const rForwardFirst = await fetch(endpointUrl, {
      method: "POST",
      headers: { "x-pocket-signature-256": forwardSigned.signature, "x-pocket-timestamp": forwardTs },
      body: forwardBody,
    });
    assert.equal(rForwardFirst.status, 202);
    assert.equal(hooks.listWebhooks().find((w) => w.hookId === created.webhook.hookId)?.triggerCount, 2);

    fakeNow += pastWindowStepMs;
    const rForwardReplay = await fetch(endpointUrl, {
      method: "POST",
      headers: { "x-pocket-signature-256": forwardSigned.signature, "x-pocket-timestamp": forwardTs },
      body: forwardBody,
    });
    assert.equal(rForwardReplay.status, 403, "forward-skewed signed webhook replayed at +5m01s must be strictly rejected with 403");
    assert.equal(hooks.listWebhooks().find((w) => w.hookId === created.webhook.hookId)?.triggerCount, 2);

    // Rotate secret via Viewer admin API -> old secret rejected, new secret accepted!
    const rotResp = await fetch(`${base}/v1/assistant/webhooks/${created.webhook.hookId}/rotate`, { method: "POST" });
    assert.equal(rotResp.status, 200);
    const rotated = (await rotResp.json()) as { secret: string };
    assert.notEqual(rotated.secret, created.secret);
    const ts2 = String(fakeNow + 1_000);
    const oldSig = signWebhookPayload(created.secret, body, ts2);
    assert.equal(
      (await fetch(endpointUrl, { method: "POST", headers: { "x-pocket-signature-256": oldSig.signature, "x-pocket-timestamp": ts2 }, body })).status,
      403,
    );
    const newSig = signWebhookPayload(rotated.secret, body, ts2);
    assert.equal(
      (await fetch(endpointUrl, { method: "POST", headers: { "x-pocket-signature-256": newSig.signature, "x-pocket-timestamp": ts2 }, body })).status,
      202,
    );
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("Layer 3C: condition hooks edge-trigger, persist across restart, and block ReDoS patterns", () => {
  const store = new Store(":memory:");
  const sealer = new Sealer(null);
  const mailbox = store.turnMailbox(sealer);
  const hooks = store.eventHooks(sealer, { mailbox });

  // Anti-ReDoS: nested quantifiers & backreferences rejected at creation and evaluation time
  assert.equal(isSafeRegexPattern("(a+)+$"), false);
  assert.equal(isSafeRegexPattern("([a-zA-Z]+)*$"), false);
  assert.equal(isSafeRegexPattern("(foo|foobar)+$"), false);
  assert.equal(isSafeRegexPattern("(a)\\1+"), false);
  assert.equal(isSafeRegexPattern("^ERR_[A-Z0-9_]+$"), true);
  assert.throws(() =>
    hooks.createConditionHook({
      name: "ReDoS",
      metric: "msg",
      operator: "matches",
      threshold: "(a+)+$",
      promptTemplate: "alert",
    }),
  );
  const t0 = Date.now();
  assert.equal(evaluateConditionPredicate("matches", `${"a".repeat(64)}!`, "(a+)+$"), false);
  assert.ok(Date.now() - t0 < 50, "ReDoS pattern must be rejected in constant time");

  const cond = hooks.createConditionHook({
    name: "Disk High Watermark",
    metric: "disk_pct",
    operator: "gte",
    threshold: 90,
    promptTemplate: "磁盘占用 {metric}={value}% 达到阈值 {threshold}%。",
  });
  assert.equal(cond.lastConditionMet, false);
  assert.equal(hooks.evaluateConditionHooks({ disk_pct: 72 })[0]?.triggered, false);
  assert.equal(hooks.evaluateConditionHooks({ disk_pct: 92 })[0]?.triggered, true);
  assert.equal(hooks.evaluateConditionHooks({ disk_pct: 95 })[0]?.triggered, false);
  assert.equal(mailbox.list().items.length, 1);
  assert.equal(mailbox.list().items[0]?.meta?.internalSystemWake, true);

  const reloaded = store.eventHooks(sealer, { mailbox });
  assert.equal(reloaded.evaluateConditionHooks({ disk_pct: 96 })[0]?.triggered, false);
  assert.equal(reloaded.evaluateConditionHooks({ disk_pct: 60 })[0]?.triggered, false);
  assert.equal(reloaded.evaluateConditionHooks({ disk_pct: 91 })[0]?.triggered, true);
  assert.equal(mailbox.list().items.length, 2);
});
