/**
 * T-090 Permanent behavioral regressions for archived-generation memo recovery (Desktop/H5):
 * 1. Independent explicit re-copy after a prior copy succeeded & was edited MUST issue a fresh POST
 *    with a new requestId (AI reference OFF), NEVER PATCH over the edited copy.
 * 2. Retrying a failed (transport-before-create) copy reuses the persisted draftKey & requestId
 *    both via the archive copy button and via opening the unsynced draft for normal retry.
 * 3. Archive copy draft keys (`archive_copy:*`) are treated as unsent new drafts (never falsely
 *    flagged as permanently deleted by another device), and collapsing/reopening the archive panel
 *    while a copy is in flight clears busy state cleanly on settlement.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type { AssistantMemoRecord } from "@herdr-pocket/protocol";
import { resolveArchiveCopyDraftKey } from "../src/lib/phoneMemoErrors.ts";
import {
  bindPhoneMemoAssistantGeneration,
  copyArchivedPhoneMemoToCurrent,
  createPhoneMemo,
  phoneMemoStore,
  resetPhoneMemoStore,
  updatePhoneMemo,
} from "../src/lib/phoneMemoStore.ts";
import { settingsStore } from "../src/lib/store.ts";

function installMemoryStorage(): void {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); },
      clear: () => { store.clear(); },
      get length() { return store.size; },
      key: (i: number) => Array.from(store.keys())[i] ?? null,
    },
  });
}

function makeArchivedMemo(id: string, content: string): AssistantMemoRecord {
  const now = 1_700_000_000_000;
  return {
    id,
    assistantId: "proj-alpha",
    assistantGenerationUid: "gen-old",
    content,
    title: content.split("\n")[0] || "archived",
    pinned: true,
    aiReferenceEnabled: true,
    aiScope: "assistant",
    version: 1,
    previousVersions: [],
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
}

describe("T-090 Desktop archive copy recovery (recopy / retry / resume / reopen)", () => {
  test("resolveArchiveCopyDraftKey allocates fresh key after graduation and reuses pending unmodified failure key", () => {
    const first = resolveArchiveCopyDraftKey("arch-1", "src text", {}, {});
    assert.equal(first, "archive_copy:arch-1#1");

    const retryPending = resolveArchiveCopyDraftKey(
      "arch-1",
      "src text",
      { "archive_copy:arch-1#1": { content: "src text", requestId: "req-1" } },
      {},
    );
    assert.equal(retryPending, "archive_copy:arch-1#1", "unmodified pending draft must be reused for idempotent retry");

    const editedLocal = resolveArchiveCopyDraftKey(
      "arch-1",
      "src text",
      { "archive_copy:arch-1#1": { content: "user modified locally", requestId: "req-1" } },
      {},
    );
    assert.equal(editedLocal, "archive_copy:arch-1#2", "locally edited draft must not be overwritten by a fresh archive copy");

    const afterGraduation = resolveArchiveCopyDraftKey(
      "arch-1",
      "src text",
      {},
      { "archive_copy:arch-1#1": { memoId: "memo-1" } },
    );
    assert.equal(afterGraduation, "archive_copy:arch-1#2", "graduated copy key must never be reused for a new independent copy");
  });

  test("re-copying after editing v2 issues a fresh POST (never PATCHing v2), and failed-copy retry reuses requestId", async () => {
    installMemoryStorage();
    const prevSettings = settingsStore.get();
    const origFetch = globalThis.fetch;
    settingsStore.set({ ...prevSettings, server: "https://pocket.example.com", deviceId: "viewer-archive-t090" });
    bindPhoneMemoAssistantGeneration("proj-alpha", "gen-live");
    resetPhoneMemoStore("proj-alpha");
    bindPhoneMemoAssistantGeneration("proj-alpha", "gen-live");

    const memosById = new Map<string, AssistantMemoRecord>();
    const byReqId = new Map<string, AssistantMemoRecord>();
    const calls: Array<{ method: string; path: string; requestId?: string; aiRef?: boolean; pinned?: boolean }> = [];
    let failNextPost = false;
    let nextId = 1;
    let rev = 1;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({
        method,
        path: url.pathname,
        requestId: typeof body.requestId === "string" ? body.requestId : undefined,
        aiRef: typeof body.aiReferenceEnabled === "boolean" ? body.aiReferenceEnabled : undefined,
        pinned: typeof body.pinned === "boolean" ? body.pinned : undefined,
      });

      if (method === "GET" && url.pathname === "/v1/assistant/memos") {
        return new Response(JSON.stringify({ memos: [...memosById.values()], revision: rev }), { status: 200 });
      }
      if (method === "POST" && url.pathname === "/v1/assistant/memos") {
        if (failNextPost) {
          failNextPost = false;
          throw new TypeError("network failed before create");
        }
        const reqId = String(body.requestId ?? "");
        const existing = reqId ? byReqId.get(reqId) : undefined;
        if (existing) {
          return new Response(JSON.stringify({ memo: existing, revision: rev }), { status: 200 });
        }
        const id = `memo-live-${nextId++}`;
        const now = Date.now();
        const created: AssistantMemoRecord = {
          id,
          assistantId: String(body.assistantId),
          assistantGenerationUid: typeof body.assistantGenerationUid === "string" ? body.assistantGenerationUid : null,
          content: String(body.content),
          title: String(body.content).split("\n")[0] || "memo",
          pinned: Boolean(body.pinned),
          aiReferenceEnabled: Boolean(body.aiReferenceEnabled),
          aiScope: "assistant",
          version: 1,
          previousVersions: [],
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        };
        memosById.set(id, created);
        if (reqId) byReqId.set(reqId, created);
        rev += 1;
        return new Response(JSON.stringify({ memo: created, revision: rev }), { status: 200 });
      }
      if (method === "PATCH" && url.pathname.startsWith("/v1/assistant/memos/")) {
        const id = decodeURIComponent(url.pathname.slice("/v1/assistant/memos/".length));
        const cur = memosById.get(id);
        assert.ok(cur, `unexpected PATCH to missing memo ${id}`);
        const updated: AssistantMemoRecord = {
          ...cur,
          content: typeof body.content === "string" ? body.content : cur.content,
          version: cur.version + 1,
          updatedAt: Date.now(),
        };
        memosById.set(id, updated);
        rev += 1;
        return new Response(JSON.stringify({ memo: updated, revision: rev }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    }) as typeof fetch;

    try {
      const archived = makeArchivedMemo("arch-1", "清单标题\n- [ ] 带证件");

      // 1. First explicit copy succeeds with AI OFF and pinned OFF.
      const first = await copyArchivedPhoneMemoToCurrent("proj-alpha", archived, "gen-live");
      assert.equal(first.ok, true);
      if (!first.ok) throw new Error("expected first copy to succeed");
      assert.equal(first.memo.aiReferenceEnabled, false);
      assert.equal(first.memo.pinned, false);

      // 2. Owner edits first copy to v2.
      const edited = await updatePhoneMemo("proj-alpha", first.memo.id, {
        content: "清单标题\n- [x] 带证件\n新增补充",
        expectedVersion: 1,
        generationUid: "gen-live",
      });
      assert.equal(edited.ok, true);
      assert.equal(memosById.get(first.memo.id)?.version, 2);

      // 3. Second explicit copy of same archived memo MUST POST a brand-new copy (new requestId), NOT PATCH v2!
      const second = await copyArchivedPhoneMemoToCurrent("proj-alpha", archived, "gen-live");
      assert.equal(second.ok, true);
      if (!second.ok) throw new Error("expected second copy to succeed");
      assert.notEqual(second.memo.id, first.memo.id, "second copy must create an independent memo");
      assert.equal(memosById.get(first.memo.id)?.version, 2, "edited first copy must remain v2 untouched");
      assert.equal(memosById.get(first.memo.id)?.content, "清单标题\n- [x] 带证件\n新增补充");
      assert.equal(second.memo.aiReferenceEnabled, false);
      const postCalls = calls.filter((c) => c.method === "POST");
      assert.equal(postCalls.length, 2);
      assert.notEqual(postCalls[0]!.requestId, postCalls[1]!.requestId);

      // 4. Failed third copy keeps an archive_copy:* unsynced draft; retrying (either button or draft editor) reuses requestId.
      failNextPost = true;
      const failed = await copyArchivedPhoneMemoToCurrent("proj-alpha", archived, "gen-live");
      assert.equal(failed.ok, false);
      const pendingEntries = Object.values(phoneMemoStore.get().unsyncedDrafts).filter((d) =>
        d.targetId.startsWith("archive_copy:arch-1#"),
      );
      assert.equal(pendingEntries.length, 1);
      const pendingKey = pendingEntries[0]!.targetId;
      const failedReqId = pendingEntries[0]!.requestId;
      assert.ok(failedReqId);

      // Resume/retry directly from draft key (what editor retry button calls) reuses the exact requestId.
      const retried = await createPhoneMemo("proj-alpha", {
        content: pendingEntries[0]!.content,
        pinned: false,
        aiReferenceEnabled: false,
        draftKey: pendingKey,
        generationUid: "gen-live",
      });
      assert.equal(retried.ok, true);
      const retryPosts = calls.filter((c) => c.method === "POST").slice(2);
      assert.equal(retryPosts.length, 2);
      assert.equal(retryPosts[0]!.requestId, failedReqId);
      assert.equal(retryPosts[1]!.requestId, failedReqId, "retry must reuse the original failed requestId");
      assert.equal(phoneMemoStore.get().unsyncedDrafts[pendingKey], undefined, "successful retry must clear draft");
    } finally {
      globalThis.fetch = origFetch;
      settingsStore.set(prevSettings);
      resetPhoneMemoStore("main");
    }
  });

  test("UI list decouples per-item copy settlement from archive collapse sequence and tab treats archive_copy:* as unsent new draft", () => {
    const listSrc = readFileSync(new URL("../src/components/AssistantPhoneMemoList.tsx", import.meta.url), "utf8");
    const tabSrc = readFileSync(new URL("../src/components/AssistantPhoneMemoTab.tsx", import.meta.url), "utf8");
    assert.match(listSrc, /copyScopeSeqRef/, "archive copy busy state must track scope sequence independently of collapse");
    assert.match(listSrc, /copyingArchiveIds/, "archive list must track busy state per item id");
    assert.match(tabSrc, /resolvedId\.startsWith\("archive_copy:"\)/, "openEditor must classify archive_copy:* as an unsent new draft");
  });
});
