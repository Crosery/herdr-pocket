/**
 * T-090 Permanent Relay regression tests for specialist memo incarnation (`generationUid`) isolation:
 * - Deleting a specialist bot and recreating another with the SAME `projectId` (new `generationUid`)
 *   MUST NOT inherit list rows, AI reference authorization, or create `requestId` dedup.
 * - Archived memos from prior incarnations are preserved in SQLite (NEVER blindly deleted) and
 *   remain recoverable by the owner via `includeAllGenerations: true` or explicit `assistantGenerationUid`.
 * - Cross-generation mutations and re-enabling AI reference on superseded generations fail closed (409).
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { AssistantMemoStore, MemoStoreError } from "../src/assistant/memoStore.ts";

describe("T-090 Specialist memo incarnation (generationUid) isolation & archive recovery", () => {
  test("same projectId recreated with new generationUid sees 0 inherited list/AI memos, fresh requestId dedup, and preserves gen1 for owner recovery", () => {
    const db = new DatabaseSync(":memory:");
    let now = 1_770_000_000_000;
    let liveGen: string | null = "gen-alpha-1";
    const store = new AssistantMemoStore(db, {
      now: () => (now += 1000),
      resolveAssistantGeneration: (aid) => (aid === "atelier-test" ? liveGen : null),
    });

    const m1 = store.create(
      { assistantId: "atelier-test", projectId: "atelier-test", content: "开箱暗号是白云青瓦", aiReferenceEnabled: true, aiScope: "assistant", requestId: "req-shared-1" },
      "owner",
    ).memo;
    const m2 = store.create(
      { assistantId: "atelier-test", projectId: "atelier-test", content: "置物架在三楼角落", aiReferenceEnabled: false, aiScope: "assistant", requestId: "req-shared-2" },
      "owner",
    ).memo;
    assert.equal(m1.assistantGenerationUid, "gen-alpha-1");
    assert.equal(m2.assistantGenerationUid, "gen-alpha-1");
    assert.equal(store.list({ assistantId: "atelier-test" }).memos.length, 2);
    assert.equal(store.listReferenceableForAssistant({ assistantId: "atelier-test", projectId: "atelier-test", query: "开箱暗号", speakerRole: "owner", isExternalGroup: false }).length, 1);

    // 1) Bot deleted -> active list & AI reference immediately drop to 0, while SQLite preserves both notes for owner archive recovery.
    liveGen = null;
    assert.equal(store.list({ assistantId: "atelier-test" }).memos.length, 0);
    assert.equal(store.listReferenceableForAssistant({ assistantId: "atelier-test", projectId: "atelier-test", query: "开箱暗号", speakerRole: "owner", isExternalGroup: false }).length, 0);
    assert.equal(store.list({ assistantId: "atelier-test", includeAllGenerations: true }).memos.length, 2);
    assert.throws(
      () => store.create({ assistantId: "atelier-test", content: "已停用新建" }),
      (e: unknown) => e instanceof MemoStoreError && e.status === 409 && e.code === "assistant_not_found",
    );

    // 2) New specialist created with SAME projectId but NEW generationUid
    liveGen = "gen-alpha-2";
    assert.equal(store.list({ assistantId: "atelier-test" }).memos.length, 0);
    assert.equal(store.listReferenceableForAssistant({ assistantId: "atelier-test", projectId: "atelier-test", query: "开箱暗号", speakerRole: "owner", isExternalGroup: false }).length, 0);

    // Stale gen1 client create/edit/delete AND untagged delayed create after swap are rejected with 409 generation_mismatch
    assert.throws(
      () => store.create({ assistantId: "atelier-test", assistantGenerationUid: "gen-alpha-1", content: "迟到旧稿" }),
      (e: unknown) => e instanceof MemoStoreError && e.status === 409 && e.code === "generation_mismatch",
    );
    assert.throws(
      () => store.create({ assistantId: "atelier-test", content: "无代次迟到旧稿" }),
      (e: unknown) => e instanceof MemoStoreError && e.status === 409 && e.code === "generation_mismatch",
    );
    assert.throws(
      () => store.update(m1.id, { content: "跨代改写", expectedGenerationUid: "gen-alpha-2" }),
      (e: unknown) => e instanceof MemoStoreError && e.status === 409 && e.code === "generation_mismatch",
    );
    assert.throws(
      () => store.update(m1.id, { content: "归档原代延迟改写", expectedGenerationUid: "gen-alpha-1" }),
      (e: unknown) => e instanceof MemoStoreError && e.status === 409 && e.code === "generation_mismatch",
    );
    assert.throws(
      () => store.update(m2.id, { aiReferenceEnabled: true }),
      (e: unknown) => e instanceof MemoStoreError && e.status === 409 && e.code === "generation_mismatch",
    );

    // Gen2 reusing the same requestId with explicit gen2 creates its own fresh memo instead of deduplicating onto gen1
    const g2Create = store.create(
      { assistantId: "atelier-test", assistantGenerationUid: "gen-alpha-2", projectId: "atelier-test", content: "新同事独立笔记", aiReferenceEnabled: true, requestId: "req-shared-1" },
      "owner",
    );
    assert.equal(g2Create.deduplicated, undefined);
    assert.notEqual(g2Create.memo.id, m1.id);
    assert.equal(g2Create.memo.assistantGenerationUid, "gen-alpha-2");
    assert.equal(store.list({ assistantId: "atelier-test" }).memos.length, 1);
    const refG2 = store.listReferenceableForAssistant({ assistantId: "atelier-test", projectId: "atelier-test", speakerRole: "owner", isExternalGroup: false });
    assert.deepEqual(refG2.map((m) => m.id), [g2Create.memo.id]);

    // Main-assistant project-scoped memo binds gen2 and will NOT leak to gen3 after recreate
    const mainProjMemo = store.create(
      { assistantId: "main", projectId: "atelier-test", aiScope: "project", aiReferenceEnabled: true, content: "项目交付标记是秋色灯笼" },
      "owner",
    ).memo;
    assert.equal(mainProjMemo.projectGenerationUid, "gen-alpha-2");
    assert.equal(
      store.listReferenceableForAssistant({ assistantId: "atelier-test", assistantGenerationUid: "gen-alpha-2", projectId: "atelier-test", projectGenerationUid: "gen-alpha-2", query: "秋色灯笼", speakerRole: "owner" }).some((m) => m.id === mainProjMemo.id),
      true,
    );
    liveGen = "gen-alpha-3";
    assert.equal(
      store.listReferenceableForAssistant({ assistantId: "atelier-test", assistantGenerationUid: "gen-alpha-3", projectId: "atelier-test", projectGenerationUid: "gen-alpha-3", query: "秋色灯笼", speakerRole: "owner" }).some((m) => m.id === mainProjMemo.id),
      false,
    );

    // Owner archive recovery still sees all 3 memos across gen1 + gen2, and gen1 explicit query sees original 2
    assert.equal(store.list({ assistantId: "atelier-test", includeAllGenerations: true }).memos.length, 3);
    assert.equal(store.list({ assistantId: "atelier-test", assistantGenerationUid: "gen-alpha-1" }).memos.length, 2);
  });

  test("pre-generation legacy specialist row deduplicates on lost-ACK retry without silent inheritance into new generation", () => {
    const db = new DatabaseSync(":memory:");
    let now = 1_770_000_000_000;
    const preUpgrade = new AssistantMemoStore(db, { now: () => (now += 1000) });
    const reqId = "req-legacy-upgrade-1";
    const legacy = preUpgrade.create({ assistantId: "studio-legacy", content: "旧版手记", aiReferenceEnabled: true, requestId: reqId }).memo;
    assert.equal(legacy.assistantGenerationUid, undefined);

    const upgraded = new AssistantMemoStore(db, {
      now: () => (now += 1000),
      resolveAssistantGeneration: (aid) => (aid === "studio-legacy" ? "gen-self-1" : null),
    });
    assert.equal(upgraded.list({ assistantId: "studio-legacy" }).memos.length, 0);
    assert.equal(upgraded.list({ assistantId: "studio-legacy", includeAllGenerations: true }).memos.length, 1);
    const retry = upgraded.create({ assistantId: "studio-legacy", content: "旧版手记", aiReferenceEnabled: true, requestId: reqId });
    assert.equal(retry.deduplicated, true);
    assert.equal(retry.memo.id, legacy.id);
    assert.equal(upgraded.list({ assistantId: "studio-legacy", includeAllGenerations: true }).memos.length, 1);
  });
});
