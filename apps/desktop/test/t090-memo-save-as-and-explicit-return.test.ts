/**
 * T-090 Permanent behavioral regressions for:
 * 1. Idempotent Save-As-New on purged memos (`draftKey` reuse, single-flight coalescing,
 *    persistent `requestId` across lost-ACK / 503 retries, mid-flight edit migration, and
 *    404 `not_found` cache eviction so stale `activeMemo` never masks Save-As).
 * 2. Web/H5 & Desktop explicit-back-only memo graph return ticket scoping.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  createPhoneMemo,
  loadPhoneMemos,
  phoneMemoStore,
  resetPhoneMemoStore,
  saveLocalUnsyncedMemoDraft,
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

describe("T-090 Purged memo durable Save-As-New and explicit-back scoping", () => {
  test("reuses source draftKey + persistent requestId across double-click, 503, lost-ACK, and mid-flight edits with zero duplicate drafts", async () => {
    installMemoryStorage();
    const prevSettings = settingsStore.get();
    const origFetch = globalThis.fetch;
    settingsStore.set({ ...prevSettings, server: "https://pocket.example.com", deviceId: "viewer-t090" });
    resetPhoneMemoStore("main");

    const sourceId = "memo_purged_src";
    const postRequestIds: string[] = [];
    let mode: "503" | "lost" | "hold" | "ok" = "503";
    let releaseHold: (() => void) | null = null;
    let holdEntered!: () => void;
    const holdReady = new Promise<void>((r) => { holdEntered = r; });

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      if (init?.method === "POST") {
        postRequestIds.push(String(body.requestId ?? ""));
        if (mode === "503") {
          return new Response(JSON.stringify({ ok: false, error: "unavailable" }), { status: 503, headers: { "content-type": "application/json" } });
        }
        if (mode === "lost") {
          throw new TypeError("Failed to fetch");
        }
        if (mode === "hold") {
          holdEntered();
          await new Promise<void>((r) => { releaseHold = r; });
        }
        return new Response(
          JSON.stringify({
            ok: true,
            revision: 5,
            memo: {
              id: "memo_created_new",
              assistantId: "main",
              content: String(body.content ?? ""),
              title: "老稿",
              pinned: false,
              aiReferenceEnabled: body.aiReferenceEnabled === true,
              aiScope: "assistant",
              version: 1,
              previousVersions: [],
              createdAt: 1000,
              updatedAt: 1000,
              deletedAt: null,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, memos: [], revision: 1 }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    try {
      saveLocalUnsyncedMemoDraft("main", {
        targetId: sourceId,
        content: "老稿AB",
        pinned: false,
        aiReferenceEnabled: false,
        error: "原备忘录已永久删除",
        errorKind: "not_found",
      });

      // 1) 503 retry preserves errorKind:"not_found", requestId, and creates zero duplicate draft slots
      const r503 = await createPhoneMemo("main", { content: "老稿AB", aiReferenceEnabled: false, draftKey: sourceId, preserveErrorKind: "not_found" });
      assert.equal(r503.ok, false);
      assert.deepEqual(Object.keys(phoneMemoStore.get().unsyncedDrafts), [sourceId]);
      assert.equal(phoneMemoStore.get().unsyncedDrafts[sourceId]?.errorKind, "not_found");

      // 2) Lost-ACK retry reuses the exact same requestId
      mode = "lost";
      const rLost = await createPhoneMemo("main", { content: "老稿AB", aiReferenceEnabled: false, draftKey: sourceId, preserveErrorKind: "not_found" });
      assert.equal(rLost.ok, false);
      assert.equal(postRequestIds.length, 2);
      assert.equal(postRequestIds[1], postRequestIds[0]);
      assert.deepEqual(Object.keys(phoneMemoStore.get().unsyncedDrafts), [sourceId]);

      // 3) Held POST + concurrent double-click coalesces to 1 POST + mid-flight edit migrates cleanly to new memoId
      mode = "hold";
      const p1 = createPhoneMemo("main", { content: "老稿AB", aiReferenceEnabled: false, draftKey: sourceId, preserveErrorKind: "not_found" });
      const p2 = createPhoneMemo("main", { content: "老稿AB", aiReferenceEnabled: false, draftKey: sourceId, preserveErrorKind: "not_found" });
      await holdReady;
      assert.equal(postRequestIds.length, 3);
      assert.equal(postRequestIds[2], postRequestIds[0]);

      // Type "C" while Save-As POST is in flight
      saveLocalUnsyncedMemoDraft("main", {
        targetId: sourceId,
        content: "老稿ABC",
        pinned: false,
        aiReferenceEnabled: false,
        stageOnly: true,
        error: "",
        errorKind: "not_found",
      });
      releaseHold?.();
      const [res1, res2] = await Promise.all([p1, p2]);
      assert.equal(res1.ok, true);
      assert.equal(res2.ok, true);
      assert.equal(phoneMemoStore.get().unsyncedDrafts[sourceId], undefined);
      const migrated = phoneMemoStore.get().unsyncedDrafts["memo_created_new"];
      assert.ok(migrated);
      assert.equal(migrated.content, "老稿ABC");
      assert.equal(migrated.errorKind, undefined);
      assert.equal(migrated.expectedVersion, 1);
    } finally {
      globalThis.fetch = origFetch;
      settingsStore.set(prevSettings);
    }
  });

  test("404 not_found on PATCH evicts stale cached memo so Save-As banner is never masked", async () => {
    installMemoryStorage();
    const prevSettings = settingsStore.get();
    const origFetch = globalThis.fetch;
    settingsStore.set({ ...prevSettings, server: "https://pocket.example.com", deviceId: "viewer-t090-evict" });
    resetPhoneMemoStore("main");

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return new Response(
          JSON.stringify({
            ok: true,
            revision: 1,
            memos: [{
              id: "memo_stale_1",
              assistantId: "main",
              content: "初稿",
              title: "初稿",
              pinned: false,
              aiReferenceEnabled: true,
              aiScope: "assistant",
              version: 1,
              previousVersions: [],
              createdAt: 100,
              updatedAt: 100,
              deletedAt: null,
            }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: false, code: "not_found", error: "memo_not_found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      await loadPhoneMemos("main");
      assert.equal(phoneMemoStore.get().memos.some((m) => m.id === "memo_stale_1"), true);
      const patched = await updatePhoneMemo("main", "memo_stale_1", { content: "续写", expectedVersion: 1 });
      assert.equal(patched.ok, false);
      assert.equal(phoneMemoStore.get().memos.some((m) => m.id === "memo_stale_1"), false);
      assert.equal(phoneMemoStore.get().unsyncedDrafts["memo_stale_1"]?.errorKind, "not_found");
    } finally {
      globalThis.fetch = origFetch;
      settingsStore.set(prevSettings);
    }
  });

  test("MobileAppShell and PureAssistantStage bind explicit-back return tickets to viewer + seat generation and cancel on non-back navigation", () => {
    const shell = readFileSync(new URL("../src/mobile/MobileAppShell.tsx", import.meta.url), "utf8");
    assert.match(shell, /explicitBack:\s*boolean/);
    assert.match(shell, /cancelMemoGraphReturn\(\)/);
    assert.match(shell, /mp-call-banner[\s\S]*?cancelMemoGraphReturn\(\)/);
    assert.match(shell, /sameSeatGen\(ret,\s*live\)/);

    const stage = readFileSync(new URL("../src/components/PureAssistantStage.tsx", import.meta.url), "utf8");
    assert.match(stage, /rawRetMemo\.viewerKey === curViewer && genOk/);
    assert.match(stage, /drawer === "memo" \? `\$\{assistantSettings\.customName\?\.trim\(\) \|\| "小羊"\} · 备忘录`/);

    const inlineWs = readFileSync(new URL("../src/components/AssistantInlineWorkspace.tsx", import.meta.url), "utf8");
    assert.match(inlineWs, /v3-dot-utility-label">备忘录</);
  });
});
