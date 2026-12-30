import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AssistantItem, AssistantState } from "@herdr-pocket/protocol";
import {
  assistantStore,
  loadAssistant,
  resetAssistantThreadFences,
  sendToAssistant,
  stopAssistantTurn,
  upsertAssistantItem,
} from "../src/lib/assistant.ts";
import { restRequest } from "../src/lib/relay.ts";
import { settingsStore } from "../src/lib/store.ts";

describe("Desktop P1 assistant load fallback/cooldown & stop optimistic dedup", () => {
  test("restRequest honors external AbortSignal and falls back to native HTTP when WebView fetch fails", async () => {
    let nativeHits = 0;
    const okState = await restRequest<{ ok: boolean }>("https://pocket.example.com", "/v1/assistant", {
      method: "GET",
      fetchImpl: (async () => {
        throw new TypeError("WebKit ATS load failed");
      }) as typeof fetch,
      nativeRequestImpl: async () => {
        nativeHits += 1;
        return { status: 200, bodyText: JSON.stringify({ ok: true }) };
      },
    });
    assert.equal(nativeHits, 1);
    assert.equal(okState.ok, true);

    // Caller abort must NOT trigger native HTTP fallback.
    const ctrl = new AbortController();
    ctrl.abort(new DOMException("aborted", "AbortError"));
    let fallbackAfterAbort = 0;
    await assert.rejects(() =>
      restRequest("https://pocket.example.com", "/v1/assistant", {
        method: "GET",
        signal: ctrl.signal,
        fetchImpl: (async () => {
          throw new DOMException("aborted", "AbortError");
        }) as typeof fetch,
        nativeRequestImpl: async () => {
          fallbackAfterAbort += 1;
          return { status: 200, bodyText: "{}" };
        },
      }),
    );
    assert.equal(fallbackAfterAbort, 0);
  });

  test("failed loadAssistant does not arm 1.5s cooldown so immediate retry recovers cleanly", async () => {
    const prevSettings = settingsStore.get();
    const origFetch = globalThis.fetch;
    let calls = 0;
    const statePayload: AssistantState = {
      items: [{ id: "u-recovered", role: "user", text: "hello", ts: 1000 } as AssistantItem],
      busy: false,
      ready: true,
      voice: false,
      model: null,
      reminders: [],
      settings: {},
    };
    try {
      settingsStore.set({ ...prevSettings, server: "https://pocket.example.com" });
      resetAssistantThreadFences("server-switch");
      globalThis.fetch = (async () => {
        calls += 1;
        if (calls === 1) throw new TypeError("transient offline");
        return new Response(JSON.stringify(statePayload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;

      await loadAssistant();
      assert.equal(calls, 1);
      assert.ok(assistantStore.get().error, "first failed load records error");

      // Immediate non-forced retry (< 1.5s later) MUST execute instead of being skipped by cooldown!
      await loadAssistant();
      assert.equal(calls, 2, "failed load must not arm 1.5s cooldown");
      assert.equal(assistantStore.get().error, null);
      assert.equal(assistantStore.get().items.some((x) => x.id === "u-recovered"), true);
    } finally {
      globalThis.fetch = origFetch;
      settingsStore.set(prevSettings);
      resetAssistantThreadFences("server-switch");
    }
  });

  test("stopAssistantTurn keeps pending optimistic send reconcilable so arriving WS user bubble never duplicates", async () => {
    const prevSettings = settingsStore.get();
    const origFetch = globalThis.fetch;
    let resolveSend!: (res: Response) => void;
    try {
      settingsStore.set({ ...prevSettings, server: "https://pocket.example.com" });
      resetAssistantThreadFences("server-switch");
      globalThis.fetch = ((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/v1/assistant/stop")) {
          return Promise.resolve(new Response(JSON.stringify({ ok: true, stopped: true }), { status: 200 }));
        }
        if (url.endsWith("/v1/assistant/messages")) {
          return new Promise<Response>((resolve) => {
            resolveSend = resolve;
          });
        }
        return Promise.resolve(new Response(JSON.stringify({ items: [], busy: false, ready: true, voice: false, model: null, reminders: [], settings: {} }), { status: 200 }));
      }) as typeof fetch;

      const sendPromise = sendToAssistant("Stop dedup check");
      // Optimistic bubble `__opt_u_*` is now present and busy is true.
      assert.equal(assistantStore.get().items.filter((x) => x.role === "user").length, 1);
      assert.equal(assistantStore.get().busy, true);

      // User clicks Stop BEFORE WS canonical user item arrives!
      await stopAssistantTurn();
      assert.equal(assistantStore.get().busy, false, "stop must immediately clear busy");

      // Canonical server user bubble arrives over WS -> must reconcile in-place against `__opt_u_*`, NOT duplicate!
      upsertAssistantItem({ id: "u-srv-1", role: "user", text: "Stop dedup check", ts: Date.now() } as AssistantItem);
      const userItems = assistantStore.get().items.filter((x) => x.role === "user");
      assert.equal(userItems.length, 1, "canonical WS user bubble must replace __opt_u_* in-place without duplicating");
      assert.equal(userItems[0]!.id, "u-srv-1");
      assert.equal(assistantStore.get().busy, false, "stop epoch must keep busy false after reconcile");

      resolveSend(
        new Response(
          JSON.stringify({ item: { id: "u-srv-1", role: "user", text: "Stop dedup check", ts: Date.now() } }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      await sendPromise;
    } finally {
      globalThis.fetch = origFetch;
      settingsStore.set(prevSettings);
      resetAssistantThreadFences("server-switch");
    }
  });
});
