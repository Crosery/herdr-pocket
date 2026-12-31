/**
 * Deterministic backend verification suite for Unified Dual-Tier Memory (= Memo) Engine:
 * 1. SQLite FTS5 BM25 + CJK bigram + ASCII + exponential recency decay + pin/category hybrid retrieval.
 * 2. Tier-1 Core Memory token budget protection, overflow demotion, and prompt injection enforcement.
 * 3. Write-time deduplication & consolidation (`ADD / UPDATE / MERGE / NOOP`) + owner-pin protection.
 * 4. Zero-data-loss legacy memo/memory smooth migration + idempotency + AES-256-GCM at-rest sealing.
 * 5. End-to-end `/v1/assistant/memories/unified*` REST API + bidirectional assistant tool sync.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  UNIFIED_MEMORY_CORE_TOKEN_BUDGET,
  estimateMemoryTokens,
  selectBudgetedCoreMemories,
} from "@herdr-pocket/protocol";
import { Sealer } from "../src/assistant/configstore.ts";
import { buildSplitUserMemoryPrompt } from "../src/assistant/promptCompiler.ts";
import { decideUnifiedWriteAction, synthesizeMergedMemoryContent } from "../src/assistant/unifiedMemoryConsolidation.ts";
import { UnifiedMemoryFtsIndex } from "../src/assistant/unifiedMemoryFts.ts";
import { UnifiedMemoryService } from "../src/assistant/unifiedMemoryService.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

describe("b32 unified memory (= memo) engine", () => {
  it("runs offline SQLite FTS5 BM25 + CJK bigram + recency decay + pin + category/tag hybrid ranking", () => {
    const fts = new UnifiedMemoryFtsIndex();
    try {
      const now = Date.UTC(2031, 4, 15, 12, 0);
      const day = 86_400_000;
      fts.rebuild([
        {
          id: "m_old",
          scope: "global",
          category: "project",
          origin: "assistant",
          title: "旧版部署流程",
          content: "部署流程需要手工上传构建产物并重启服务。",
          tags: ["部署", "旧版"],
          pinned: false,
          recallCount: 0,
          usefulCount: 0,
          updatedAt: now - 60 * day,
        },
        {
          id: "m_fresh_pin",
          scope: "global",
          category: "project",
          origin: "manual",
          title: "新版部署流程规范",
          content: "部署流程默认先发 Beta 预发布通道，通过 pnpm verify:pr 后再发布。",
          tags: ["部署", "项目", "Beta"],
          pinned: true,
          recallCount: 5,
          usefulCount: 4,
          updatedAt: now - 1 * day,
        },
        {
          id: "m_coffee",
          scope: "global",
          category: "preference",
          origin: "manual",
          title: "咖啡饮品习惯",
          content: "下午三点后不喝含咖啡因饮品，改喝温白开或无因焙茶。",
          tags: ["偏好", "咖啡因"],
          pinned: false,
          recallCount: 2,
          usefulCount: 2,
          updatedAt: now - 3 * day,
        },
      ]);

      // CJK multi-char phrase: fresh + pinned + higher recall MUST outrank 60-day-old doc
      const zhRes = fts.search("部署流程", { nowMs: now });
      assert.equal(zhRes.engine, "sqlite-fts5");
      assert.ok(zhRes.queryMs >= 0 && zhRes.queryMs < 200);
      assert.equal(zhRes.hits.length, 2);
      assert.equal(zhRes.hits[0]!.id, "m_fresh_pin");
      assert.ok(zhRes.hits[0]!.score > zhRes.hits[1]!.score);
      assert.ok(zhRes.hits[0]!.recencyScore > zhRes.hits[1]!.recencyScore);
      assert.ok(zhRes.hits[0]!.pinBoost > 0);

      // 2-char CJK lookup ("咖啡") via CJK bigram tokenization
      const cjk2 = fts.search("咖啡", { nowMs: now });
      assert.equal(cjk2.hits.length, 1);
      assert.equal(cjk2.hits[0]!.id, "m_coffee");

      // Exact ASCII command / prefix lookup
      const ascii = fts.search("verify:pr", { nowMs: now });
      assert.equal(ascii.hits.length, 1);
      assert.equal(ascii.hits[0]!.id, "m_fresh_pin");

      // Category filter narrows hits accurately
      const prefOnly = fts.search("部署流程", { category: "preference", nowMs: now });
      assert.equal(prefOnly.hits.length, 0);

      // Adversarial FTS5 operator syntax never throws
      const adv = fts.search('"部署" OR (NOT *) NEAR:123 ---', { nowMs: now });
      assert.ok(Array.isArray(adv.hits));
    } finally {
      fts.close();
    }
  });

  it("protects Tier-1 Core Memory with token budget and enforces budget inside prompt compiler", () => {
    const store = new Store(":memory:");
    const now = Date.UTC(2031, 4, 20, 9, 0);
    try {
      const sealer = new Sealer(null);
      const mesh = store.memoryMesh(sealer, { now: () => now });
      const memoStore = store.memoStore({ now: () => now });
      const unified = new UnifiedMemoryService({
        memoryMesh: mesh,
        memoStore,
        now: () => now,
        coreTokenBudget: 120,
      });

      // Write 4 pinned core items (~45 tokens each -> only 2 fit in 120-token Core budget)
      for (let i = 1; i <= 4; i += 1) {
        unified.write(
          {
            content: `核心规范第${i}条：每次代码变更前必须核对接口契约、双主题对比度与回归测试全绿，禁止跳过验收步骤。`,
            category: "core",
            pinned: true,
            consolidate: false,
          },
          { nowMs: now + i * 1_000 },
        );
      }
      // Write a non-pinned Tier-2 recall item (assistant-captured episodic detail)
      unified.write(
        {
          content: "周三联调服务器地址记在内部跳板清单里，端口按环境变量动态分配。",
          category: "memo",
          origin: "assistant",
          pinned: false,
          consolidate: false,
        },
        { nowMs: now + 5_000, authority: "assistant" },
      );

      const listed = unified.list({ nowMs: now + 6_000 });
      assert.equal(listed.coreBudget.budgetTokens, 120);
      assert.ok(listed.coreBudget.usedTokens <= 120, `Core usedTokens ${listed.coreBudget.usedTokens} must stay <= 120`);
      assert.equal(listed.coreItems.length, listed.coreBudget.coreCount);
      assert.ok(listed.coreBudget.coreCount >= 1 && listed.coreBudget.coreCount < 4);
      assert.ok(listed.coreBudget.overflowCount >= 1);
      assert.ok(listed.recallItems.some((it) => it.coreBudgetOverflow === true));

      // Verify prompt compiler honors the same Tier-1 token budget AND recalls Tier-2 via FTS5
      const prompt = buildSplitUserMemoryPrompt({
        memoryMesh: mesh,
        unifiedMemory: unified,
        coreTokenBudget: 120,
        nowMs: now + 6_000,
        currentQuery: "周三联调服务器",
        recordRecall: false,
        onTelemetry: () => undefined,
      });
      assert.ok(prompt.memoryContext.coreCount <= listed.coreBudget.coreCount);
      const injectedCoreTokens = prompt.memoryContext.injectedNodes
        .slice(0, prompt.memoryContext.coreCount)
        .reduce((sum, n) => sum + estimateMemoryTokens(n.fact), 0);
      assert.ok(injectedCoreTokens <= 120, `Prompt Tier-1 Core tokens (${injectedCoreTokens}) must stay <= 120`);
      assert.match(prompt.dynamicRecalledBlock, /周三联调服务器/);
      assert.ok(estimateMemoryTokens("hello") >= 1);
      assert.equal(UNIFIED_MEMORY_CORE_TOKEN_BUDGET, 1_500);

      // Direct protocol helper check
      const rebudgeted = selectBudgetedCoreMemories(listed.items, 120);
      assert.equal(rebudgeted.coreBudget.usedTokens, listed.coreBudget.usedTokens);
      unified.close();
    } finally {
      store.close();
    }
  });

  it("consolidates writes via ADD / UPDATE / MERGE / NOOP while protecting polarity, numbers, and owner-pinned rules", () => {
    const store = new Store(":memory:");
    const now = Date.UTC(2031, 4, 21, 10, 0);
    try {
      const sealer = new Sealer(null);
      const mesh = store.memoryMesh(sealer, { now: () => now });
      const memoStore = store.memoStore({ now: () => now });
      const unified = new UnifiedMemoryService({ memoryMesh: mesh, memoStore, now: () => now });

      // 1. ADD novel preference
      const added = unified.write({
        content: "咖啡习惯：下午三点后不喝含咖啡因饮品",
        category: "preference",
        pinned: true,
        tags: ["饮品"],
      });
      assert.equal(added.action, "ADD");

      // 2. NOOP exact duplicate
      const dup = unified.write({
        content: "咖啡习惯：下午三点后不喝含咖啡因饮品",
        category: "preference",
      });
      assert.equal(dup.action, "NOOP");
      assert.equal(dup.item.id, added.item.id);
      assert.equal(unified.list().items.length, 1);

      // 3. MERGE complementary detail under same topic prefix without repeating prefix
      const merged = unified.write({
        content: "咖啡习惯：晚间改喝无因焙茶或温白开水",
        category: "preference",
        tags: ["睡眠"],
      });
      assert.equal(merged.action, "MERGE");
      assert.equal(merged.item.id, added.item.id);
      assert.match(merged.item.content, /下午三点后不喝含咖啡因饮品/);
      assert.match(merged.item.content, /晚间改喝无因焙茶或温白开水/);
      assert.equal(merged.item.content.split("咖啡习惯：").length, 2, "must not duplicate shared topic prefix");
      assert.equal(unified.list().items.length, 1);

      // 4. UPDATE via canonical topicKey with replacement wording
      const rule1 = unified.write({
        content: "研发例会每周五下午三点召开",
        category: "project",
        topicKey: "weekly-standup",
      });
      assert.equal(rule1.action, "ADD");
      const rule2 = unified.write({
        content: "研发例会改为每周五下午四点召开",
        category: "project",
        topicKey: "weekly-standup",
      });
      assert.equal(rule2.action, "UPDATE");
      assert.equal(rule2.item.id, rule1.item.id);
      assert.match(rule2.item.content, /下午四点/);
      assert.equal(mesh.get(rule1.item.id)?.evolution?.length, 1);

      // 5. Distinct numeric identifiers & opposite polarity on same object MUST stay ADD (never wrongly merged)
      const num1 = unified.write({ content: "北厂校准值设为 +12", category: "fact" });
      const num2 = unified.write({ content: "北厂校准值设为 -12", category: "fact" });
      assert.equal(num1.action, "ADD");
      assert.equal(num2.action, "ADD");
      assert.notEqual(num1.item.id, num2.item.id);
      const contraDecision = decideUnifiedWriteAction(
        { content: "咖啡习惯：其实喜欢喝含咖啡因饮品", category: "preference", authority: "owner" },
        mesh.list({ activeOnly: true }).nodes,
      );
      assert.equal(contraDecision.action, "ADD");

      // 6. Inferred automated write MUST NOT overwrite an owner-pinned rule
      const protectedDecision = decideUnifiedWriteAction(
        { content: "咖啡习惯：其实晚上偶尔也喝浓缩咖啡", category: "preference", authority: "inferred" },
        mesh.list({ activeOnly: true }).nodes,
      );
      assert.equal(protectedDecision.action, "ADD");

      // Helper sanity: redundant clause produces null merge
      assert.equal(
        synthesizeMergedMemoryContent("咖啡习惯：下午三点后不喝含咖啡因饮品", "咖啡习惯：下午三点后不喝含咖啡因饮品"),
        null,
      );
      unified.close();
    } finally {
      store.close();
    }
  });

  it("migrates legacy assistant_memos + assistant_memories with zero data loss, idempotency, and zero plaintext DB leak", () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b32-unified-mig-"));
    const dbPath = join(dir, "relay.db");
    const keyPath = `${dbPath}.key`;
    const now = Date.UTC(2031, 4, 22, 8, 0);
    try {
      const store1 = new Store(dbPath);
      const sealer1 = new Sealer(keyPath);
      const mesh1 = store1.memoryMesh(sealer1, { now: () => now });
      const memoStore1 = store1.memoStore({ now: () => now });

      // Pre-upgrade legacy records in BOTH separate tables
      const legacyChecklist = memoStore1.create({
        assistantId: "main",
        content: "发版前核对清单\n- [ ] 检查明暗双主题\n- [x] 验证 FTS5 召回",
        pinned: true,
        aiReferenceEnabled: true,
      }).memo;
      const legacyLongBody = `长篇调研笔记：${"详细架构记录与权衡。".repeat(65)}`;
      const legacyLongMemo = memoStore1.create({
        assistantId: "main",
        content: legacyLongBody,
        pinned: false,
        aiReferenceEnabled: false,
      }).memo;
      const legacyNode = mesh1.create(
        { fact: "日常沟通偏好简洁直给，先给结论再给依据。", category: "偏好", pinned: true },
        { nowMs: now, defaultAuthority: "owner", explicitRemember: true },
      ).node;

      const unified1 = new UnifiedMemoryService({
        memoryMesh: mesh1,
        memoStore: memoStore1,
        now: () => now + 1_000,
        autoMigrateLegacyMemos: true,
      });

      const report1 = unified1.migrateLegacyMemos();
      assert.equal(report1.migratedCount, 2);
      assert.equal(report1.skippedEmpty, 0);

      // Idempotent second run migrates 0 additional rows
      const report2 = unified1.migrateLegacyMemos();
      assert.equal(report2.migratedCount, 0);
      assert.equal(report2.skippedAlreadyLinked, 2);

      // Verify all 3 entries exist in unified list with 0 data loss (checklist + full >500 char body intact!)
      const listed = unified1.list();
      assert.equal(listed.items.length, 3);
      const foundChecklist = listed.items.find((it) => it.linkedMemoId === legacyChecklist.id);
      const foundLong = listed.items.find((it) => it.linkedMemoId === legacyLongMemo.id);
      const foundNode = listed.items.find((it) => it.id === legacyNode.id);
      assert.ok(foundChecklist && foundChecklist.content.includes("- [ ] 检查明暗双主题"));
      assert.equal(foundChecklist.pinned, true);
      assert.ok(foundLong && foundLong.content === legacyLongBody, "long legacy memo must keep 100% verbatim content");
      assert.ok(foundNode && foundNode.category === "preference");

      // Write a brand-new sealed unified memory containing a sentinel token
      unified1.write({ content: "绝密研发代号 SEALED_SENTINEL_9472 仅限内网部署", category: "fact" });
      unified1.close();
      store1.close();

      // AES-256-GCM at-rest sealing invariant: raw SQLite file MUST NOT contain plaintext unified fact
      const rawDbBytes = readFileSync(dbPath, "latin1");
      assert.equal(rawDbBytes.includes("SEALED_SENTINEL_9472"), false, "FTS5 stays in-memory; on-disk DB must remain sealed");

      // Reopen DB after restart -> full durability and zero re-migration duplication
      const store2 = new Store(dbPath);
      const sealer2 = new Sealer(keyPath);
      const unified2 = new UnifiedMemoryService({
        memoryMesh: store2.memoryMesh(sealer2, { now: () => now + 5_000 }),
        memoStore: store2.memoStore({ now: () => now + 5_000 }),
        now: () => now + 5_000,
        autoMigrateLegacyMemos: true,
      });
      const reopenedList = unified2.list();
      assert.equal(reopenedList.items.length, 4);
      const sentinelHit = unified2.search({ query: "SEALED_SENTINEL_9472" });
      assert.equal(sentinelHit.hits.length, 1);
      unified2.close();
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serves /v1/assistant/memories/unified* HTTP API with live CRUD, FTS5 search, recall counting, and assistant tool parity", async () => {
    const relay = new Relay({ dbPath: ":memory:", log: () => {}, releasePollIntervalMs: 0 });
    const port = await relay.listen(0, "127.0.0.1");
    try {
      const base = `http://127.0.0.1:${port}`;
      const viewer = relay.store.createDevice({ kind: "viewer", name: "Test Viewer" });
      const headers = {
        Authorization: `Bearer ${viewer.token}`,
        "Content-Type": "application/json",
      };

      // 1. Create via unified POST
      const createRes = await fetch(`${base}/v1/assistant/memories/unified`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          content: "语音播报偏好：晨报控制在三句以内，不要念长列表。",
          category: "preference",
          pinned: false,
        }),
      });
      assert.equal(createRes.status, 200);
      const created = (await createRes.json()) as { action: string; item: { id: string; tier: string; origin: string; category: string } };
      assert.equal(created.action, "ADD");
      assert.equal(created.item.tier, "recall");
      assert.equal(created.item.origin, "manual");
      assert.equal(created.item.category, "preference");

      // 2. Assistant saves a memory via its own runtime -> immediately visible in unified GET with origin="assistant"
      const fromAssistant = relay.assistant.rememberUserFact(
        "发布通道策略：常规迭代只走预发布通道。",
        "项目",
        { sources: [{ kind: "chat", at: Date.now() }], reconcileSemantic: true },
      );
      assert.ok(fromAssistant.node.id);

      const listRes = await fetch(`${base}/v1/assistant/memories/unified`, { headers });
      assert.equal(listRes.status, 200);
      const listed = (await listRes.json()) as {
        items: Array<{ id: string; origin: string; tier: string }>;
        coreBudget: { usedTokens: number; budgetTokens: number };
      };
      assert.equal(listed.items.length, 2);
      assert.equal(listed.items.find((x) => x.id === fromAssistant.node.id)?.origin, "assistant");

      // 3. FTS5 Search with recordRecall=true increments recallCount without inflating confidence
      const confBefore = relay.memoryMesh.get(created.item.id)!.confidence;
      const searchRes = await fetch(`${base}/v1/assistant/memories/unified/search`, {
        method: "POST",
        headers,
        body: JSON.stringify({ query: "晨报", recordRecall: true }),
      });
      assert.equal(searchRes.status, 200);
      const searched = (await searchRes.json()) as { engine: string; hits: Array<{ id: string; recallCount: number }> };
      assert.equal(searched.engine, "sqlite-fts5");
      assert.equal(searched.hits.length, 1);
      assert.equal(searched.hits[0]!.id, created.item.id);
      assert.equal(searched.hits[0]!.recallCount, 1);
      assert.equal(relay.memoryMesh.get(created.item.id)!.confidence, confBefore);

      // 4. PATCH pin -> promotes to Tier-1 Core and increases coreBudget.usedTokens
      const beforeTokens = listed.coreBudget.usedTokens;
      const patchRes = await fetch(`${base}/v1/assistant/memories/unified/${encodeURIComponent(created.item.id)}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          content: "语音播报偏好：晨报控制在两句以内，先说重点结论。",
          pinned: true,
        }),
      });
      assert.equal(patchRes.status, 200);
      const patched = (await patchRes.json()) as { item: { tier: string; pinned: boolean; content: string }; coreBudget: { usedTokens: number } };
      assert.equal(patched.item.tier, "core");
      assert.equal(patched.item.pinned, true);
      assert.match(patched.item.content, /两句以内/);
      assert.ok(patched.coreBudget.usedTokens > beforeTokens);

      // 5. DELETE removes cleanly across both stores
      const delRes = await fetch(`${base}/v1/assistant/memories/unified/${encodeURIComponent(created.item.id)}`, {
        method: "DELETE",
        headers,
      });
      assert.equal(delRes.status, 200);
      assert.equal(relay.memoryMesh.get(created.item.id), null);
      const afterDel = (await (await fetch(`${base}/v1/assistant/memories/unified`, { headers })).json()) as { items: unknown[] };
      assert.equal(afterDel.items.length, 1);

      // 6. Regression (P1 #1): specialist non-main seat search hits its own memories via FTS5 with zero `main` leakage
      const bot = relay.assistant.projectBots.store.createBot({
        projectId: "specialist-alpha",
        name: "架构专员",
        repoPath: "/workspace/demo",
      });
      const genUid = relay.assistant.projectBots.store.collaboration.generation(bot.projectId);
      await fetch(`${base}/v1/assistant/memories/unified`, {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "主助理绝密口令 MAIN_ONLY_7731 严禁跨席位可见", category: "core", pinned: true }),
      });
      const specCreate1 = await fetch(`${base}/v1/assistant/memories/unified`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          assistantId: bot.projectId,
          generationUid: genUid,
          content: "专职研发灰度检查：先验证单测再合并主干。",
          pinned: false,
        }),
      });
      assert.equal(specCreate1.status, 200);
      const specCreate2 = await fetch(`${base}/v1/assistant/memories/unified`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          assistantId: bot.projectId,
          generationUid: genUid,
          content: "专职发布规则：永远保持构建产物可复现。",
          pinned: true,
        }),
      });
      assert.equal(specCreate2.status, 200);

      const specHit = (await (
        await fetch(`${base}/v1/assistant/memories/unified/search`, {
          method: "POST",
          headers,
          body: JSON.stringify({ assistantId: bot.projectId, query: "灰度检查", origin: "manual", limit: 5 }),
        })
      ).json()) as { engine: string; hits: Array<{ content: string; assistantId: string }> };
      assert.equal(specHit.engine, "sqlite-fts5");
      assert.equal(specHit.hits.length, 1);
      assert.equal(specHit.hits[0]!.assistantId, bot.projectId);
      assert.match(specHit.hits[0]!.content, /灰度检查/);

      const specCoreOnly = (await (
        await fetch(`${base}/v1/assistant/memories/unified/search`, {
          method: "POST",
          headers,
          body: JSON.stringify({ assistantId: bot.projectId, query: "专职", category: "core", limit: 1 }),
        })
      ).json()) as { hits: Array<{ content: string; pinned: boolean }> };
      assert.equal(specCoreOnly.hits.length, 1);
      assert.equal(specCoreOnly.hits[0]!.pinned, true);

      const specLeakCheck = (await (
        await fetch(`${base}/v1/assistant/memories/unified/search`, {
          method: "POST",
          headers,
          body: JSON.stringify({ assistantId: bot.projectId, query: "MAIN_ONLY_7731" }),
        })
      ).json()) as { hits: unknown[] };
      assert.equal(specLeakCheck.hits.length, 0, "specialist search must never leak main memories");

      const mainLeakCheck = (await (
        await fetch(`${base}/v1/assistant/memories/unified/search`, {
          method: "POST",
          headers,
          body: JSON.stringify({ assistantId: "main", query: "灰度检查" }),
        })
      ).json()) as { hits: unknown[] };
      assert.equal(mainLeakCheck.hits.length, 0, "main search must never leak specialist memories");

      // 7. Regression (P1 #2): production Relay PATCH & DELETE /v1/assistant/memories/unified/:id syncs fiveLayer.structuredMemory
      const sharedRuleFact = "外部通知规则：仅在应用内保留日报，不要外发私聊。";
      relay.assistant.fiveLayer.structuredMemory.upsertOwnerRule({ content: sharedRuleFact, explicitRemember: true });
      const ruleCreateRes = await fetch(`${base}/v1/assistant/memories/unified`, {
        method: "POST",
        headers,
        body: JSON.stringify({ content: sharedRuleFact, category: "core", pinned: true }),
      });
      assert.equal(ruleCreateRes.status, 200);
      const ruleCreated = (await ruleCreateRes.json()) as { item: { id: string } };
      assert.equal(
        relay.assistant.fiveLayer.structuredMemory.list({ tier: "owner_rules" }).some((r) => r.content.includes("仅在应用内保留日报")),
        true,
      );

      const editedRuleFact = "外部通知规则：仅在应用内保留日报与周报，不要外发私聊。";
      const rulePatchRes = await fetch(`${base}/v1/assistant/memories/unified/${encodeURIComponent(ruleCreated.item.id)}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ content: editedRuleFact }),
      });
      assert.equal(rulePatchRes.status, 200);
      assert.equal(
        relay.assistant.fiveLayer.structuredMemory.list({ tier: "owner_rules" }).some((r) => r.content === editedRuleFact),
        true,
        "PATCH must keep structuredMemory owner_rules synchronized",
      );

      const ruleDelRes = await fetch(`${base}/v1/assistant/memories/unified/${encodeURIComponent(ruleCreated.item.id)}`, {
        method: "DELETE",
        headers,
      });
      assert.equal(ruleDelRes.status, 200);
      assert.equal(relay.memoryMesh.get(ruleCreated.item.id), null);
      assert.equal(
        relay.assistant.fiveLayer.structuredMemory.list({ includeArchived: true }).some((r) => r.content.includes("仅在应用内保留日报")),
        false,
        "DELETE /v1/assistant/memories/unified/:id must clean fiveLayer.structuredMemory as well as memoryMesh",
      );
    } finally {
      await relay.close();
    }
  });
});
