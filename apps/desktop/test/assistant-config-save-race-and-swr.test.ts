import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AssistantConfigChange, AssistantConfigView } from "@herdr-pocket/protocol";
import {
  ACP_CLIENT_FASTSCAN_SWR_FRESH_MS,
  ACP_CLIENT_SWR_FRESH_MS,
  assistantConfigStore,
  clearAcpDiscoveryCache,
  fetchAcpHarnesses,
  saveAssistantConfigWithRevRetry,
} from "../src/lib/assistant.ts";
import { settingsStore } from "../src/lib/store.ts";

function makeConfigView(rev: number, harness: string): AssistantConfigView {
  return {
    rev,
    executionMode: "acp",
    acp: {
      harness,
      model: "",
      effort: "",
      fallbacks: [],
      fallbackToModel: true,
      permissionMode: "auto",
    },
    providers: [],
    models: [],
    voice: { enabled: false, provider: null, voice: null, speed: 1 },
    settings: {
      confirm: "never",
      plugins: {
        herdr: true,
        uniflo: true,
        browser: false,
        workspace: false,
        webfetch: false,
        webhooks: false,
      },
    },
    warnings: [],
  } as unknown as AssistantConfigView;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Desktop lib/assistant.ts: race-free saveAssistantConfigWithRevRetry & short fastScan SWR TTL", () => {
  test("P1-3 regression: superseded rapid click hitting 409 immediately aborts retry instead of clobbering newer harness choice", async () => {
    const origFetch = globalThis.fetch;
    const origServer = settingsStore.get().server;
    const origCfg = assistantConfigStore.get().config;

    let serverRev = 6; // Simulate external/overlapping bump already ahead of initial rev 5
    let serverHarness = "omp";
    const postHistory: Array<{ rev: number; harness: string }> = [];

    let releaseFirstPost!: () => void;
    const firstPostStarted = new Promise<void>((resolve) => {
      let postCount = 0;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.endsWith("/v1/assistant/prompts")) {
          return jsonResponse({ prompts: [] });
        }
        if (url.endsWith("/v1/assistant/config") && method === "GET") {
          return jsonResponse(makeConfigView(serverRev, serverHarness));
        }
        if (url.endsWith("/v1/assistant/config") && method === "POST") {
          const patch = JSON.parse(String(init?.body ?? "{}")) as AssistantConfigChange;
          const harness = patch.acp?.harness ?? "";
          postHistory.push({ rev: patch.rev, harness });
          postCount += 1;
          if (postCount === 1) {
            resolve();
            await new Promise<void>((r) => {
              releaseFirstPost = r;
            });
          }
          if (patch.rev !== serverRev) {
            return jsonResponse({ error: { code: "conflict", message: "rev conflict" } }, 409);
          }
          serverRev += 1;
          serverHarness = harness;
          return jsonResponse(makeConfigView(serverRev, serverHarness));
        }
        return jsonResponse({}, 404);
      }) as typeof fetch;
    });

    try {
      settingsStore.set({ server: "https://pocket.example.com" });
      assistantConfigStore.set({ config: makeConfigView(5, "omp"), loaded: true, loading: false });

      // Click 1: user clicks Claude (starts POST with stale rev 5)
      const click1 = saveAssistantConfigWithRevRetry((latest) => ({
        rev: latest.rev,
        executionMode: "acp",
        acp: { harness: "claude", model: "", effort: "" },
      }));

      await firstPostStarted;

      // Click 2: while Click 1 is still in flight, user quickly switches to Codex
      const click2 = saveAssistantConfigWithRevRetry((latest) => ({
        rev: latest.rev,
        executionMode: "acp",
        acp: { harness: "codex", model: "", effort: "" },
      }));

      // Release Click 1 -> hits 409 conflict! It MUST abort its retry instead of re-posting stale Claude!
      releaseFirstPost();
      await Promise.all([click1, click2]);

      assert.equal(serverHarness, "codex", "final server harness MUST be the newer Click 2 (codex)");
      assert.equal(
        assistantConfigStore.get().config?.acp?.harness,
        "codex",
        "published store harness MUST be codex",
      );
      const claudePosts = postHistory.filter((p) => p.harness === "claude");
      assert.equal(
        claudePosts.length,
        1,
        `superseded Click 1 (claude) must NEVER retry after 409, posts=${JSON.stringify(postHistory)}`,
      );
    } finally {
      globalThis.fetch = origFetch;
      settingsStore.set({ server: origServer });
      assistantConfigStore.set({ config: origCfg });
    }
  });

  test("P1-3 regression: 3-click burst coalesces middle superseded write and forwards incremented rev to latest click with zero stale snap-back", async () => {
    const origFetch = globalThis.fetch;
    const origServer = settingsStore.get().server;
    const origCfg = assistantConfigStore.get().config;

    let serverRev = 5;
    let serverHarness = "omp";
    const postHistory: Array<{ rev: number; harness: string }> = [];
    const publishedHarnesses: string[] = [];
    const unsubscribe = assistantConfigStore.subscribe(() => {
      const h = assistantConfigStore.get().config?.acp?.harness;
      if (h) publishedHarnesses.push(h);
    });

    let releaseFirstPost!: () => void;
    const firstPostStarted = new Promise<void>((resolve) => {
      let postCount = 0;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.endsWith("/v1/assistant/config") && method === "POST") {
          const patch = JSON.parse(String(init?.body ?? "{}")) as AssistantConfigChange;
          const harness = patch.acp?.harness ?? "";
          postHistory.push({ rev: patch.rev, harness });
          postCount += 1;
          if (postCount === 1) {
            resolve();
            await new Promise<void>((r) => {
              releaseFirstPost = r;
            });
          }
          if (patch.rev !== serverRev) {
            return jsonResponse({ error: { code: "conflict", message: "rev conflict" } }, 409);
          }
          serverRev += 1;
          serverHarness = harness;
          return jsonResponse(makeConfigView(serverRev, serverHarness));
        }
        return jsonResponse({}, 404);
      }) as typeof fetch;
    });

    try {
      settingsStore.set({ server: "https://pocket.example.com" });
      assistantConfigStore.set({ config: makeConfigView(5, "omp"), loaded: true, loading: false });
      publishedHarnesses.length = 0;

      const c1 = saveAssistantConfigWithRevRetry((latest) => ({
        rev: latest.rev,
        executionMode: "acp",
        acp: { harness: "claude", model: "", effort: "" },
      }));
      await firstPostStarted;

      const c2 = saveAssistantConfigWithRevRetry((latest) => ({
        rev: latest.rev,
        executionMode: "acp",
        acp: { harness: "codex", model: "", effort: "" },
      }));
      const c3 = saveAssistantConfigWithRevRetry((latest) => ({
        rev: latest.rev,
        executionMode: "acp",
        acp: { harness: "gemini", model: "", effort: "" },
      }));

      releaseFirstPost();
      await Promise.all([c1, c2, c3]);

      assert.equal(serverHarness, "gemini");
      assert.equal(serverRev, 7);
      assert.deepEqual(
        postHistory,
        [
          { rev: 5, harness: "claude" },
          { rev: 6, harness: "gemini" },
        ],
        "middle superseded click (codex) must coalesce cleanly and latest click (gemini) must reuse rev 6 with zero 409",
      );
      assert.deepEqual(
        publishedHarnesses,
        ["gemini"],
        "superseded Click 1 must never publish intermediate 'claude' back to the UI store",
      );
    } finally {
      unsubscribe();
      globalThis.fetch = origFetch;
      settingsStore.set({ server: origServer });
      assistantConfigStore.set({ config: origCfg });
    }
  });

  test("P2 regression: fetchAcpHarnesses uses short 5s SWR TTL for model-less fastScan results and 60s TTL once warmed models populate", async () => {
    assert.equal(ACP_CLIENT_FASTSCAN_SWR_FRESH_MS, 5_000);
    assert.equal(ACP_CLIENT_SWR_FRESH_MS, 60_000);

    const origFetch = globalThis.fetch;
    const origDateNow = Date.now;
    const origServer = settingsStore.get().server;

    let fakeNow = 1_700_000_000_000;
    let fetchCalls = 0;

    Date.now = () => fakeNow;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        // Cold fastScan: available harness without warmed model list yet
        return jsonResponse({
          deviceId: "host-1",
          harnesses: [
            {
              id: "claude",
              label: "Claude Code",
              command: "claude",
              args: [],
              available: true,
              probeStatus: "installed",
              supportsModelSelect: true,
            },
          ],
        });
      }
      // Warmed probe result with models populated
      return jsonResponse({
        deviceId: "host-1",
        harnesses: [
          {
            id: "claude",
            label: "Claude Code",
            command: "claude",
            args: [],
            available: true,
            probeStatus: "ok",
            supportsModelSelect: true,
            models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" }],
          },
        ],
      });
    }) as typeof fetch;

    try {
      settingsStore.set({ server: "https://pocket.example.com" });
      clearAcpDiscoveryCache();

      // 1. Cold fetch returns fastScan result (no models yet)
      const r1 = await fetchAcpHarnesses("host-1");
      assert.equal(fetchCalls, 1);
      assert.equal(r1.harnesses[0]?.models, undefined);

      // 2. Within 3s (< 5s fastScan TTL): served from cache, no background revalidation yet
      fakeNow += 3_000;
      await fetchAcpHarnesses("host-1");
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(fetchCalls, 1);

      // 3. At 6s (>= 5s fastScan TTL, well under 60s): triggers background revalidation to populate warmed models!
      fakeNow += 3_000;
      await fetchAcpHarnesses("host-1");
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(fetchCalls, 2, "model-less fastScan cache must revalidate after 5s short SWR TTL");

      // 4. Next call gets warmed models immediately and uses full 60s TTL (no revalidation after 15s)
      fakeNow += 15_000;
      const r3 = await fetchAcpHarnesses("host-1");
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(r3.harnesses[0]?.models?.length, 1);
      assert.equal(fetchCalls, 2, "warmed harness catalog with models must stay fresh for full 60s SWR window");
    } finally {
      Date.now = origDateNow;
      globalThis.fetch = origFetch;
      settingsStore.set({ server: origServer });
      clearAcpDiscoveryCache();
    }
  });
});
