/**
 * T-092 Mobile assistant ETag conditional 304 regression tests:
 * Covers all adversarial invariants:
 * - cold -> 304 -> update -> 304
 * - failed JSON body never advances ETag
 * - 200 without ETag clears old ETag
 * - bare 304 without If-None-Match and mismatched-validator 304 never falsely return notModified
 * - late/aborted GET never clobbers newer generation ETag
 * - explicit 503 fails in 1 request (zero amplification)
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AssistantState, RpcResult } from "@herdr-pocket/protocol";
import {
  clearMobileAssistantStateEtag,
  fetchMobileAssistantStateConditional,
} from "../src/lib/mobileAssistantEtag.ts";
import {
  buildConditionalFileReadParams,
  buildFullFileReadViewerScope,
  clearFullFileReadCache,
  getFullFileReadCacheStats,
  getFullFileReadViewerEpoch,
  resolveConditionalFileReadResult,
  setFullFileReadViewerScope,
} from "../src/lib/mobileFullFileReadCache.ts";

const stateV1 = { items: [{ id: "1", role: "assistant", text: "a", ts: 1 }], busy: false } as unknown as AssistantState;
const stateV2 = { items: [{ id: "1", role: "assistant", text: "a", ts: 1 }, { id: "2", role: "assistant", text: "b", ts: 2 }], busy: false } as unknown as AssistantState;

describe("T-092 Mobile GET /v1/assistant conditional ETag invariants", () => {
  test("enforces commit-after-body, 200-without-etag clear, strict 304 validator, abort epoch fence, and single-op 503", async () => {
    clearMobileAssistantStateEtag();
    let mode: "v1" | "v2" | "broken" | "noetag" | "bad304" | "503" = "v1";
    let calls = 0;
    let gate: Promise<void> | null = null;
    const mockFetch = (async (_url: string, init?: RequestInit) => {
      calls += 1;
      const inm = (init?.headers as Record<string, string>)?.["if-none-match"] ?? null;
      const curMode = mode;
      if (gate) await gate;
      if (curMode === "503") {
        return { status: 503, ok: false, headers: new Headers(), json: async () => ({ error: { message: "busy" } }) } as unknown as Response;
      }
      if (curMode === "bad304") {
        return { status: 304, ok: false, headers: new Headers({ etag: '"mismatch"' }) } as unknown as Response;
      }
      if (curMode === "broken") {
        return { status: 200, ok: true, headers: new Headers({ etag: '"e2"' }), json: async () => { throw new Error("truncated"); } } as unknown as Response;
      }
      if (curMode === "noetag") {
        return { status: 200, ok: true, headers: new Headers(), json: async () => stateV2 } as unknown as Response;
      }
      const etag = curMode === "v1" ? '"e1"' : '"e2"';
      const body = curMode === "v1" ? stateV1 : stateV2;
      if (inm === etag) return { status: 304, ok: false, headers: new Headers({ etag }) } as unknown as Response;
      return { status: 200, ok: true, headers: new Headers({ etag }), json: async () => body } as unknown as Response;
    }) as typeof fetch;

    const ac = new AbortController();
    const first = await fetchMobileAssistantStateConditional({
      server: "https://pocket.example.com", token: "tok-a", signal: ac.signal, timeoutMs: 5000, allowConditional: false, fetchImpl: mockFetch,
    });
    assert.equal(first.notModified, false);

    // Warm hit -> 304
    const hit = await fetchMobileAssistantStateConditional({
      server: "https://pocket.example.com", token: "tok-a", signal: ac.signal, timeoutMs: 5000, allowConditional: true, fetchImpl: mockFetch,
    });
    assert.equal(hit.notModified, true);

    // Broken JSON body MUST NOT advance ETag to "e2"
    mode = "broken";
    await assert.rejects(() =>
      fetchMobileAssistantStateConditional({
        server: "https://pocket.example.com", token: "tok-a", signal: ac.signal, timeoutMs: 5000, allowConditional: false, fetchImpl: mockFetch,
      }),
    );
    mode = "v2";
    const afterBroken = await fetchMobileAssistantStateConditional({
      server: "https://pocket.example.com", token: "tok-a", signal: ac.signal, timeoutMs: 5000, allowConditional: true, fetchImpl: mockFetch,
    });
    assert.equal(afterBroken.notModified, false);

    // 200 without ETag clears old ETag so subsequent v2 does NOT falsely return 304
    mode = "noetag";
    await fetchMobileAssistantStateConditional({
      server: "https://pocket.example.com", token: "tok-a", signal: ac.signal, timeoutMs: 5000, allowConditional: true, fetchImpl: mockFetch,
    });
    mode = "v2";
    const afterNoEtag = await fetchMobileAssistantStateConditional({
      server: "https://pocket.example.com", token: "tok-a", signal: ac.signal, timeoutMs: 5000, allowConditional: true, fetchImpl: mockFetch,
    });
    assert.equal(afterNoEtag.notModified, false);

    // Bare 304 when allowConditional=false MUST reject
    clearMobileAssistantStateEtag();
    mode = "bad304";
    await assert.rejects(() =>
      fetchMobileAssistantStateConditional({
        server: "https://pocket.example.com", token: "tok-a", signal: ac.signal, timeoutMs: 5000, allowConditional: false, fetchImpl: mockFetch,
      }),
    );

    // Mismatched 304 validator MUST NOT return notModified
    mode = "v1";
    await fetchMobileAssistantStateConditional({
      server: "https://pocket.example.com", token: "tok-a", signal: ac.signal, timeoutMs: 5000, allowConditional: false, fetchImpl: mockFetch,
    });
    mode = "bad304";
    await assert.rejects(() =>
      fetchMobileAssistantStateConditional({
        server: "https://pocket.example.com", token: "tok-a", signal: ac.signal, timeoutMs: 5000, allowConditional: true, fetchImpl: mockFetch,
      }),
    );

    // Late GET after abort+clear MUST NOT clobber newer ETag
    mode = "v1";
    await fetchMobileAssistantStateConditional({
      server: "https://pocket.example.com", token: "tok-a", signal: ac.signal, timeoutMs: 5000, allowConditional: false, fetchImpl: mockFetch,
    });
    let release!: () => void;
    gate = new Promise<void>((r) => { release = r; });
    mode = "v2";
    const slowAc = new AbortController();
    const slowReq = fetchMobileAssistantStateConditional({
      server: "https://pocket.example.com", token: "tok-a", signal: slowAc.signal, timeoutMs: 5000, allowConditional: true, fetchImpl: mockFetch,
    }).catch(() => null);
    slowAc.abort();
    clearMobileAssistantStateEtag();
    gate = null;
    mode = "v1";
    await fetchMobileAssistantStateConditional({
      server: "https://pocket.example.com", token: "tok-a", signal: ac.signal, timeoutMs: 5000, allowConditional: false, fetchImpl: mockFetch,
    });
    release();
    await slowReq;
    mode = "v2";
    const afterRace = await fetchMobileAssistantStateConditional({
      server: "https://pocket.example.com", token: "tok-a", signal: ac.signal, timeoutMs: 5000, allowConditional: true, fetchImpl: mockFetch,
    });
    assert.equal(afterRace.notModified, false);

    // Explicit 503 fails in exactly 1 request
    const before503 = calls;
    mode = "503";
    await assert.rejects(() =>
      fetchMobileAssistantStateConditional({
        server: "https://pocket.example.com", token: "tok-a", signal: ac.signal, timeoutMs: 5000, allowConditional: true, fetchImpl: mockFetch,
      }),
    );
    assert.equal(calls - before503, 1);

    // Invalid 200 payloads ({}, {ok:false}, non-array items) MUST throw & NEVER advance ETag!
    for (const badBody of [{}, { ok: false, items: [] }, { items: "bad" }]) {
      await assert.rejects(() =>
        fetchMobileAssistantStateConditional({
          server: "https://pocket.example.com",
          token: "tok-a",
          signal: ac.signal,
          timeoutMs: 5000,
          allowConditional: false,
          fetchImpl: (async () => ({ status: 200, ok: true, headers: new Headers({ etag: '"bad-mob"' }), json: async () => badBody }) as unknown as Response) as typeof fetch,
        }),
      );
    }
    clearMobileAssistantStateEtag();
  });

  test("mobileFullFileReadCache reuses strong-version originals across repeat opens and fences late receipts after viewer rotation", () => {
    clearFullFileReadCache();
    setFullFileReadViewerScope(buildFullFileReadViewerScope("https://pocket.example.com", "tok-a", "phone-a"));
    const epochA = getFullFileReadViewerEpoch();
    const scopeA = { deviceId: "host-1", agentKey: "host-1/hc:a", cwd: "/workspace/a", viewerEpoch: epochA };
    const scopeB = { deviceId: "host-1", agentKey: "host-1/hc:b", cwd: "/workspace/b", viewerEpoch: epochA };
    const img: RpcResult<"files.read"> = {
      path: "shot.png",
      resolvedPath: "/workspace/a/shot.png",
      size: 177_903,
      mtime: 1_700_000_000,
      version: "v2:mob-v1",
      binary: true,
      kind: "image",
      truncated: false,
      offset: 0,
      bytes: 177_903,
      mime: "image/png",
      base64: "QQ==".repeat(500),
    };
    assert.equal(resolveConditionalFileReadResult("host-1", "shot.png", 0, undefined, img, scopeA).base64, img.base64);
    assert.deepEqual(buildConditionalFileReadParams("host-1", "shot.png", 0, undefined, scopeB), {});
    assert.equal(buildConditionalFileReadParams("host-1", "shot.png", 0, undefined, scopeA).ifNoneMatchVersion, "v2:mob-v1");

    const hit = resolveConditionalFileReadResult(
      "host-1",
      "shot.png",
      0,
      undefined,
      { ...img, bytes: 0, base64: undefined, unchanged: true },
      scopeA,
    );
    assert.equal(hit.base64, img.base64);
    assert.equal(hit.retry, undefined);

    // Rotate viewer identity (A->B and ABA) -> late receipts cancel cleanly via AbortError for cold/unchanged/offset>0 without retrying or polluting cache!
    setFullFileReadViewerScope(buildFullFileReadViewerScope("https://pocket.example.com", "tok-b", "phone-b"));
    assert.equal(getFullFileReadCacheStats().entries, 0);
    const isAbort = (err: unknown): boolean => Boolean(err && typeof err === "object" && (err as { name?: string }).name === "AbortError");
    assert.throws(
      () => resolveConditionalFileReadResult("host-1", "shot.png", 0, undefined, img, scopeA),
      isAbort,
    );
    assert.throws(
      () =>
        resolveConditionalFileReadResult(
          "host-1",
          "shot.png",
          0,
          undefined,
          { ...img, bytes: 0, base64: undefined, unchanged: true },
          scopeA,
        ),
      isAbort,
    );
    assert.throws(
      () => resolveConditionalFileReadResult("host-1", "shot.png", 512, undefined, img, scopeA),
      isAbort,
    );
    assert.equal(getFullFileReadCacheStats().entries, 0);
    setFullFileReadViewerScope(buildFullFileReadViewerScope("https://pocket.example.com", "tok-a", "phone-a"));
    assert.throws(
      () => resolveConditionalFileReadResult("host-1", "shot.png", 0, undefined, img, scopeA),
      isAbort,
    );
    clearFullFileReadCache();
  });
});
