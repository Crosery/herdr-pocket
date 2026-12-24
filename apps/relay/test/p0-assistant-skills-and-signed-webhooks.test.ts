import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Sealer } from "../src/assistant/configstore.ts";
import {
  WEBHOOK_REPLAY_WINDOW_MS,
  handleInboundWebhookHttp,
  signWebhookPayload,
} from "../src/assistant/eventHooks.ts";
import { createFiveLayerRuntime, executeFiveLayerTool } from "../src/assistant/fiveLayerTools.ts";
import { SkillPlaybookRegistry } from "../src/assistant/skillPlaybooks.ts";
import { readHttpBody } from "../src/httpAuth.ts";
import { Store } from "../src/store.ts";

test("Layer 3B: lazy-loaded Skill Playbooks match on-demand with zero static prompt bloat (prompt-budget-gate 6/6 PASS)", () => {
  const registry = new SkillPlaybookRegistry();

  // Listing metadata must NOT eagerly load markdown files
  const catalog = registry.list();
  assert.equal(catalog.length, 4);
  assert.deepEqual(registry.getLoadedIds(), []);

  // Casual chat loads 0 playbooks
  assert.equal(registry.buildDynamicContextForQuery("你好，今天怎么样"), "");
  assert.deepEqual(registry.getLoadedIds(), []);

  // PR review query lazily loads strictly `pr-review`
  const prDyn = registry.buildDynamicContextForQuery("帮我 review 这个 PR 的 diff 有没有边界问题");
  assert.ok(prDyn.includes("PR 代码评审作业手册"));
  assert.deepEqual(registry.getLoadedIds(), ["pr-review"]);

  // Explicit `skill.load` loads requested playbook and blocks traversal IDs
  const svcPb = registry.load("service-ops");
  assert.ok(svcPb && svcPb.content.includes("assistant.service.list"));
  assert.equal(registry.load("../base"), null);
  assert.equal(registry.load("../../etc/passwd"), null);

  // Verify shipped static prompts remain 100% within byte budgets (6/6 PASS)
  const gateScript = resolve(dirname(fileURLToPath(import.meta.url)), "../../../scripts/verify/prompt-budget-gate.mjs");
  const budget = JSON.parse(execFileSync(process.execPath, [gateScript, "--json"], { encoding: "utf8" })) as {
    ok: boolean;
    checks: Array<{ id: string; ok: boolean; bytes: number; maxBytes: number }>;
    violations: unknown[];
  };
  assert.equal(budget.ok, true, `prompt-budget-gate failed: ${JSON.stringify(budget.violations)}`);
  assert.equal(budget.checks.length, 6);
  for (const c of budget.checks) {
    assert.equal(c.ok, true, `${c.id} exceeded budget (${c.bytes} > ${c.maxBytes})`);
  }
});

test("Layer 3C: signed inbound webhooks enforce HMAC-SHA256 + replay window, keep secrets sealed, and wake TurnMailbox over HTTP", async () => {
  let fakeNow = 1_760_000_000_000;
  const store = new Store(":memory:");
  const sealer = new Sealer(null);
  const mailbox = store.turnMailbox(sealer, { now: () => fakeNow });
  const wokenIds: string[] = [];
  const hooks = store.eventHooks(sealer, {
    mailbox,
    now: () => fakeNow,
    onWake: (entry) => wokenIds.push(entry.id),
  });

  // 1. Direct creation returns one-time secret; list() and LLM tool output NEVER expose plaintext secret
  const created = hooks.createWebhook({ name: "Deploy Alerts", description: "CI release hook" });
  assert.ok(created.secret.startsWith("whsec_"));
  assert.ok(created.webhook.endpointPath.startsWith("/v1/assistant/webhooks/"));

  const listed = hooks.listWebhooks();
  assert.equal(listed.length, 1);
  assert.ok(!JSON.stringify(listed).includes(created.secret), "webhook.list must never leak plaintext secret");

  // Verify LLM tool `webhook.create` never emits any plaintext secret into tool output/prompt
  const runtime = createFiveLayerRuntime({ store, sealer, mailbox, now: () => fakeNow });
  try {
    const toolRes = await executeFiveLayerTool(
      "webhook.create",
      { name: "Prompt Safe Hook" },
      {
        runtime,
        askFirst: false,
        resolveHostDeviceId: () => "host-1",
        callHost: async <T = unknown>() => ({}) as T,
      },
    );
    assert.ok(toolRes);
    assert.ok(!toolRes.out.includes("whsec_"), "LLM tool output for webhook.create must NEVER contain raw whsec_ secret");
  } finally {
    runtime.close();
  }

  // 2. Mount real HTTP handler on ephemeral port (`0`) to test full inbound HTTP verification
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void handleInboundWebhookHttp(req, res, url.pathname, hooks, readHttpBody).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end("not found");
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  const endpointUrl = `http://127.0.0.1:${port}${created.webhook.endpointPath}`;

  try {
    const body = JSON.stringify({ event: "build.failed", service: "api", commit: "abc1234" });

    // Missing signature -> 401
    const rMissing = await fetch(endpointUrl, { method: "POST", body });
    assert.equal(rMissing.status, 401);

    // Tampered signature -> 403
    const rBadSig = await fetch(endpointUrl, {
      method: "POST",
      headers: { "x-pocket-signature-256": `sha256=${"0".repeat(64)}` },
      body,
    });
    assert.equal(rBadSig.status, 403);

    // Expired replay timestamp (> WEBHOOK_REPLAY_WINDOW_MS) -> 403
    const expiredTs = String(fakeNow - WEBHOOK_REPLAY_WINDOW_MS - 60_000);
    const expiredSigned = signWebhookPayload(created.secret, body, expiredTs);
    const rExpired = await fetch(endpointUrl, {
      method: "POST",
      headers: {
        "x-pocket-signature-256": expiredSigned.signature,
        "x-pocket-timestamp": expiredSigned.timestamp!,
      },
      body,
    });
    assert.equal(rExpired.status, 403);

    // Tampered body with valid signature from another body -> 403
    const freshTs = String(fakeNow);
    const validSigned = signWebhookPayload(created.secret, body, freshTs);
    const rTamperedBody = await fetch(endpointUrl, {
      method: "POST",
      headers: {
        "x-pocket-signature-256": validSigned.signature,
        "x-pocket-timestamp": validSigned.timestamp!,
      },
      body: JSON.stringify({ event: "build.failed", service: "tampered" }),
    });
    assert.equal(rTamperedBody.status, 403);

    // Valid signature + fresh timestamp -> 202 Accepted & deterministic TurnMailbox wake
    const rOk = await fetch(endpointUrl, {
      method: "POST",
      headers: {
        "x-pocket-signature-256": validSigned.signature,
        "x-pocket-timestamp": validSigned.timestamp!,
        "x-pocket-delivery-id": "dlv-001",
      },
      body,
    });
    assert.equal(rOk.status, 202);
    const okJson = (await rOk.json()) as { accepted: boolean; entryId: string; deduplicated: boolean };
    assert.equal(okJson.accepted, true);
    assert.equal(okJson.deduplicated, false);
    assert.equal(wokenIds.length, 1);

    // Retrying same delivery ID deduplicates cleanly in TurnMailbox
    const rRetry = await fetch(endpointUrl, {
      method: "POST",
      headers: {
        "x-pocket-signature-256": validSigned.signature,
        "x-pocket-timestamp": validSigned.timestamp!,
        "x-pocket-delivery-id": "dlv-001",
      },
      body,
    });
    assert.equal(rRetry.status, 202);
    const retryJson = (await rRetry.json()) as { deduplicated: boolean };
    assert.equal(retryJson.deduplicated, true);
    assert.equal(wokenIds.length, 1, "deduplicated retry must not double-wake assistant");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("Layer 3C: condition hooks strictly edge-trigger on false -> true transitions and survive restarts", () => {
  const store = new Store(":memory:");
  const sealer = new Sealer(null);
  const mailbox = store.turnMailbox(sealer);
  const hooks = store.eventHooks(sealer, { mailbox });

  const cond = hooks.createConditionHook({
    name: "Disk High Watermark",
    metric: "disk_pct",
    operator: "gte",
    threshold: 90,
    promptTemplate: "磁盘占用 {metric}={value}% 达到阈值 {threshold}%，请排查日志体积。",
  });
  assert.equal(cond.lastConditionMet, false);

  // Below threshold -> no trigger
  let evals = hooks.evaluateConditionHooks({ disk_pct: 72 });
  assert.equal(evals[0]?.triggered, false);
  assert.equal(mailbox.list().items.length, 0);

  // Rising edge (false -> true) -> triggers ONCE
  evals = hooks.evaluateConditionHooks({ disk_pct: 92 });
  assert.equal(evals[0]?.triggered, true);
  assert.equal(mailbox.list().items.length, 1);

  // Staying true (true -> true) -> MUST NOT re-trigger / flood!
  evals = hooks.evaluateConditionHooks({ disk_pct: 95 });
  assert.equal(evals[0]?.triggered, false);
  evals = hooks.evaluateConditionHooks({ disk_pct: 99 });
  assert.equal(evals[0]?.triggered, false);
  assert.equal(mailbox.list().items.length, 1);

  // Re-open store instance over same SQLite DB -> persisted edge state stays true (no false alarm)
  const hooksReloaded = store.eventHooks(sealer, { mailbox });
  evals = hooksReloaded.evaluateConditionHooks({ disk_pct: 96 });
  assert.equal(evals[0]?.triggered, false);
  assert.equal(mailbox.list().items.length, 1);

  // Falling edge (true -> false) re-arms without triggering
  evals = hooksReloaded.evaluateConditionHooks({ disk_pct: 60 });
  assert.equal(evals[0]?.triggered, false);
  assert.equal(hooksReloaded.listConditionHooks()[0]?.lastConditionMet, false);

  // Second rising edge (false -> true) triggers a 2nd time
  evals = hooksReloaded.evaluateConditionHooks({ disk_pct: 91 });
  assert.equal(evals[0]?.triggered, true);
  assert.equal(mailbox.list().items.length, 2);
});
