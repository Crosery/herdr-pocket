/**
 * Executable Failing Bug Reproductions for Real Unfixed Bugs in `apps/desktop/src/**`.
 *
 * Every test in this file asserts the EXPECTED CORRECT behavior and currently FAILS
 * strictly due to an existing bug in unmodified `apps/desktop/src/**`.
 * Paired catalog: `tests/bugs/desktop-bugs.md`.
 *
 * Run from repository root:
 *   node --import ./apps/desktop/test/_loader.mjs --test tests/bugs/desktop-bugs.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DIRECT_FROM_HOST,
  DirectCipher,
  jsChaCha20Poly1305,
} from "@herdr-pocket/protocol";

// Missing-only react fallback (defers to real react when installed) + pure-TS slice loader for ansi.tsx.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND" && specifier === "react") {
        return { url: "herdr-test-stub:react", shortCircuit: true };
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url === "herdr-test-stub:react") {
      return {
        format: "module",
        shortCircuit: true,
        source: [
          "export function useSyncExternalStore(_sub, getSnap) { return getSnap(); }",
          "export function useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; }",
          "export function useEffect() {}",
          "export function useLayoutEffect() {}",
          "export function useRef(init) { return { current: init }; }",
          "export function useCallback(fn) { return fn; }",
          "export function useMemo(fn) { return fn(); }",
          "export default { useSyncExternalStore, useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo };",
        ].join("\n"),
      };
    }
    if (url.endsWith("/apps/desktop/src/lib/ansi.tsx")) {
      // Load unmodified lines 1..renderAnsiLines (zero JSX) via Node's native TS stripper.
      const src = readFileSync(fileURLToPath(url), "utf8");
      const cut = src.indexOf("export function renderAnsiLines(");
      if (cut <= 0) throw new Error("Unexpected ansi.tsx layout");
      const pureTs = src.slice(0, cut);
      return {
        format: "module",
        shortCircuit: true,
        source: stripTypeScriptTypes(pureTs),
      };
    }
    return nextLoad(url, context);
  },
});

const {
  startRelayLink,
  stopRelayLink,
  subscribeStream,
  wsUrlFor,
} = await import("../../apps/desktop/src/lib/relay.ts");
const { settingsStore } = await import("../../apps/desktop/src/lib/store.ts");
const { parseAnsiLine } = await import("../../apps/desktop/src/lib/ansi.tsx");
const {
  parseJsonTable,
  parseRtfText,
  parseXmlNodes,
} = await import("../../apps/desktop/src/lib/filePreview.ts");
const { searchTerminalBuffer } = await import("../../apps/desktop/src/lib/terminalSearch.ts");
const { KittyApcSplitter } = await import("../../apps/desktop/src/lib/kittyProtocol.ts");
const { extractPromptCommandFromXterm } = await import("../../apps/desktop/src/lib/terminalCommandExtract.ts");
const { buildSplitDiffRows, parseUnifiedPatch } = await import("../../apps/desktop/src/lib/gitDiff.ts");
const { parseFileTarget } = await import("../../apps/desktop/src/lib/openFileTarget.ts");
const { resizeSplitPair } = await import("../../apps/desktop/src/shell/splitTree.ts");
const { slashCommandIconKind } = await import("../../apps/desktop/src/lib/slashCommands.ts");

describe("Desktop Bug Reproductions (expected to fail until fixed)", () => {
  test("BUG-DESK-001: relay subscribeStream unsubscribe fails after direct-link rehome() and leaks stream events", async () => {
    const origWebSocket = globalThis.WebSocket;
    const origFetch = globalThis.fetch;
    const prevSettings = settingsStore.get();

    const directKey = new Uint8Array(32).fill(7);
    const hostCipher = new DirectCipher(jsChaCha20Poly1305, directKey, DIRECT_FROM_HOST);
    const directSentFrames: Array<Record<string, unknown>> = [];
    let relayWs: FakeWebSocket | null = null;
    let directWs: FakeWebSocket | null = null;

    let resolveRelayWelcomed!: () => void;
    const relayWelcomed = new Promise<void>((resolve) => {
      resolveRelayWelcomed = resolve;
    });
    let resolveRehomedSub!: (frame: Record<string, unknown>) => void;
    const rehomedSubPromise = new Promise<Record<string, unknown>>((resolve) => {
      resolveRehomedSub = resolve;
    });

    const withGuard = <T>(p: Promise<T>, label: string): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 3_000);
        p.then(
          (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          (e) => {
            clearTimeout(timer);
            reject(e);
          },
        );
      });

    class FakeWebSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readonly CONNECTING = 0;
      readonly OPEN = 1;
      readonly CLOSING = 2;
      readonly CLOSED = 3;
      readyState = FakeWebSocket.CONNECTING;
      binaryType = "blob";
      url: string;
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;

      constructor(url: string) {
        this.url = url;
        if (url.includes("/v1/ws")) {
          relayWs = this;
          queueMicrotask(() => {
            if (this.readyState !== FakeWebSocket.CONNECTING) return;
            this.readyState = FakeWebSocket.OPEN;
            this.onopen?.(new Event("open"));
            this.emitJson({ type: "welcome", deviceId: "viewer-1", serverVersion: "0.2.73" });
            resolveRelayWelcomed();
          });
        } else if (url.includes("/v1/direct")) {
          directWs = this;
          queueMicrotask(() => {
            if (this.readyState !== FakeWebSocket.CONNECTING) return;
            this.readyState = FakeWebSocket.OPEN;
            this.onopen?.(new Event("open"));
            const enc = hostCipher.seal(JSON.stringify({ type: "welcome" }));
            this.onmessage?.({ data: enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength) });
          });
        }
      }

      emitJson(obj: unknown): void {
        this.onmessage?.({ data: JSON.stringify(obj) });
      }

      send(data: string | Uint8Array | ArrayBuffer): void {
        if (this === relayWs && typeof data === "string") {
          const msg = JSON.parse(data) as { type?: string; id?: string; method?: string };
          if (msg.type === "rpc" && msg.method === "direct.offer") {
            queueMicrotask(() => {
              this.emitJson({
                type: "rpc_result",
                id: msg.id,
                result: {
                  addrs: ["192.0.2.10"],
                  port: 7321,
                  ticket: "tkt-1",
                  key: Buffer.from(directKey).toString("base64"),
                  expiresAt: Date.now() + 60_000,
                },
              });
            });
          } else if (msg.type === "rpc" && msg.method === "spaces.list") {
            queueMicrotask(() => {
              this.emitJson({ type: "rpc_result", id: msg.id, result: { spaces: [] } });
            });
          }
          return;
        }
        if (this === directWs) {
          const bytes =
            data instanceof Uint8Array
              ? data
              : data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array();
          const plain = hostCipher.open(bytes);
          if (plain) {
            const parsed = JSON.parse(plain) as Record<string, unknown>;
            directSentFrames.push(parsed);
            if (parsed.type === "stream_subscribe") {
              resolveRehomedSub(parsed);
            }
          }
        }
      }

      close(code = 1000, reason = ""): void {
        if (this.readyState === FakeWebSocket.CLOSED) return;
        this.readyState = FakeWebSocket.CLOSED;
        this.onclose?.({ code, reason });
      }
    }

    try {
      globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({}), { status: 404, headers: { "content-type": "application/json" } })) as typeof fetch;
      settingsStore.set({ server: "http://127.0.0.1:7310", notifications: false });

      startRelayLink("http://127.0.0.1:7310", "tok-test");
      await withGuard(relayWelcomed, "relay welcome");
      assert.ok(relayWs, "relay websocket connected");

      const receivedEvents: unknown[] = [];
      const unsub = subscribeStream("host-1", "terminal", { target: "t1" }, (ev) => receivedEvents.push(ev));

      // Publish host-1 online so SocketClient dials DirectLink and calls rehome("host-1").
      relayWs.emitJson({
        type: "snapshot",
        devices: [{ id: "host-1", name: "Box", kind: "host", platform: "linux", online: true }],
        agents: [],
      });

      const rehomedSub = await withGuard(rehomedSubPromise, "direct stream_subscribe");
      assert.ok(typeof rehomedSub.id === "string", "stream rehomed onto direct link");
      const activeSubId = rehomedSub.id;

      // Now caller unsubscribes!
      unsub();

      // 1. Direct link MUST receive stream_unsubscribe with the active rehomed id (not stale pre-rehome id).
      const unsubFrame = directSentFrames.find((f) => f.type === "stream_unsubscribe");
      assert.ok(unsubFrame, "stream_unsubscribe sent on direct link");
      assert.equal(
        unsubFrame.id,
        activeSubId,
        `expected stream_unsubscribe id=${activeSubId}, got stale id=${String(unsubFrame.id)}`,
      );

      // 2. Subsequent stream_event frames for the activeSubId MUST NOT reach onEvent after unsubscribe.
      const encEv = hostCipher.seal(
        JSON.stringify({ type: "stream_event", id: activeSubId, event: { kind: "terminal_data", data: "leaked" } }),
      );
      directWs!.onmessage?.({ data: encEv.buffer.slice(encEv.byteOffset, encEv.byteOffset + encEv.byteLength) });
      assert.equal(receivedEvents.length, 0, "unsubscribed callback must not receive further events");
    } finally {
      stopRelayLink();
      globalThis.WebSocket = origWebSocket;
      globalThis.fetch = origFetch;
      settingsStore.set(prevSettings);
    }
  });

  test("BUG-DESK-002: splitWebRtcRpcPayload enters infinite loop when maxBytes < 3072 on CJK or < 1024 on ASCII", () => {
    const script = [
      'import { registerHooks } from "node:module";',
      'registerHooks({',
      '  resolve(s, c, next) {',
      '    try { return next(s, c); } catch (e) {',
      '      if (e?.code === "ERR_MODULE_NOT_FOUND" && s === "react") return { url: "herdr-test-stub:react", shortCircuit: true };',
      '      throw e;',
      '    }',
      '  },',
      '  load(u, c, next) {',
      '    if (u === "herdr-test-stub:react") return { format: "module", shortCircuit: true, source: "export function useSyncExternalStore(_, g){return g();} export default {};" };',
      '    return next(u, c);',
      '  },',
      '});',
      'const { splitWebRtcRpcPayload } = await import("./apps/desktop/src/lib/direct.ts");',
      'const parts = splitWebRtcRpcPayload("中".repeat(2000), 4096, 1500);',
      'if (parts.join("") !== "中".repeat(2000)) process.exit(2);',
      'const enc = new TextEncoder();',
      'if (parts.some((p) => enc.encode(p).byteLength > 1500)) process.exit(3);',
      'process.stdout.write(String(parts.length));',
    ].join("\n");

    const res = spawnSync(
      process.execPath,
      ["--import", "./apps/desktop/test/_loader.mjs", "--input-type=module", "-e", script],
      { encoding: "utf8", timeout: 4_000 },
    );
    assert.equal(
      res.status,
      0,
      `splitWebRtcRpcPayload hung or failed (status=${res.status}, signal=${res.signal}, code=${(res.error as NodeJS.ErrnoException | undefined)?.code ?? "none"})`,
    );
  });

  test("BUG-DESK-003: parseAnsiLine swallows visible text on non-SGR CSI sequences and emits rgb(NaN,NaN,NaN)", () => {
    // Non-SGR CSI erase-line `\x1b[2K` followed by normal text containing 'm' must preserve "hello my friend".
    const spans = parseAnsiLine("\x1b[2Khello my friend");
    const visibleText = spans.map((s) => s.text).join("");
    assert.equal(visibleText, "hello my friend");
    assert.equal(spans.some((s) => s.dim), false, "non-SGR CSI 2K must not activate SGR dim");

    // Malformed truecolor sequence must never emit CSS `rgb(NaN,NaN,NaN)`.
    const badColor = parseAnsiLine("\x1b[38;2;foo;bar;bazmtext");
    assert.equal(badColor.some((s) => s.fg?.includes("NaN")), false);
  });

  test("BUG-DESK-004: parseRtfText fails to skip hex ANSI fallback bytes after \\uN and deletes following real text", () => {
    // Standard RTF for CJK char U+4E2D ("中") with \uc2 two-byte GBK hex fallback \'d6\'d0 followed by "hi".
    const parsed = parseRtfText(`{\\rtf1\\ansi\\uc2\\u20013\\'d6\\'d0hi}`);
    const text = parsed.blocks
      .map((b) => (b.kind === "paragraph" ? b.runs.map((r) => r.text).join("") : ""))
      .join("\n");
    assert.equal(text, "中hi");
  });

  test("BUG-DESK-005: parseXmlNodes & parseRtfText crash with RangeError on code points > 0x10FFFF", () => {
    assert.doesNotThrow(() => parseXmlNodes("<p>&#x110000;&#9999999;ok</p>"));
    assert.doesNotThrow(() => parseRtfText("{\\rtf1\\ansi\\u1114112?ok}"));
  });

  test("BUG-DESK-006: parseJsonTable leaks Object.prototype properties into omitted cells (breaking string[][] invariant)", () => {
    const table = parseJsonTable(JSON.stringify([{ toString: "custom-val", name: "row1" }, { name: "row2" }]), false);
    assert.ok(table);
    const toStringCol = table.sheets[0]!.columns.indexOf("toString");
    assert.ok(toStringCol >= 0);
    // Row 2 has no own `toString` property -> cell must be empty string "", NOT `undefined` from JSON.stringify(Object.prototype.toString).
    assert.equal(table.sheets[0]!.rows[1]![toStringCol], "");
  });

  test("BUG-DESK-007: searchTerminalBuffer shifts columns and drops matches after length-expanding Unicode lowercase chars", () => {
    // "İ" (U+0130, 1 UTF-16 code unit) lowercases to "i\u0307" (2 UTF-16 code units).
    const text = "İ target";
    const buf = {
      length: 1,
      getNullCell: () => ({ getChars: () => "", getWidth: () => 0 }),
      getLine: (y: number) =>
        y === 0
          ? {
              isWrapped: false,
              length: text.length,
              getCell: (x: number) =>
                x < text.length ? { getChars: () => text[x]!, getWidth: () => 1 } : undefined,
              translateToString: () => text,
            }
          : undefined,
    };
    const hits = searchTerminalBuffer(buf, "target", 20);
    assert.deepEqual(hits, [{ row0: 0, col0: 2, length: 6 }]);
  });

  test("BUG-DESK-008: KittyApcSplitter empty chunk flushes pending ESC introducer and leaks APC payload into VT text", () => {
    const splitter = new KittyApcSplitter();
    const segs = [
      ...splitter.push("hi\x1b"),
      ...splitter.push(""),
      ...splitter.push("_Ga=t;AAAA\x1b\\ok"),
    ];
    const vtText = segs
      .filter((s) => s.kind === "vt")
      .map((s) => s.data)
      .join("");
    const kittyPayloads = segs.filter((s) => s.kind === "kitty").map((s) => s.raw);
    assert.equal(vtText, "hiok");
    assert.deepEqual(kittyPayloads, ["a=t;AAAA"]);
  });

  test("BUG-DESK-009: extractPromptCommandFromXterm truncates commands containing arrow/lambda glyphs and loses wrap-edge spaces", () => {
    const makeTerm = (rows: Array<{ text: string; isWrapped?: boolean }>, cursorY: number) => ({
      buffer: {
        active: {
          baseY: 0,
          cursorY,
          length: rows.length,
          getLine: (y: number) => {
            const r = rows[y];
            return r
              ? {
                  isWrapped: Boolean(r.isWrapped),
                  translateToString: (trimRight?: boolean) => (trimRight ? r.text.trimEnd() : r.text),
                }
              : undefined;
          },
        },
      },
    });

    // Standard `$` prompt whose command contains `→ ` must not be truncated at `→ `.
    const cmdWithArrow = extractPromptCommandFromXterm(
      makeTerm([{ text: 'user@host:~$ echo "a → b"' }], 0),
    );
    assert.equal(cmdWithArrow, 'echo "a → b"');

    // Soft-wrapped command with a space at the end of row 0 must preserve the space.
    const wrappedCmd = extractPromptCommandFromXterm(
      makeTerm([{ text: "user@host:~$ echo " }, { text: "hello", isWrapped: true }], 1),
    );
    assert.equal(wrappedCmd, "echo hello");
  });

  test("BUG-DESK-010: gitDiff misparses multi-file diff headers as code lines and misaligns no-newline replacement pairs", () => {
    // (a) Multi-file unified patch: second file's headers must not become fake ctx/del/add code lines.
    const multiFile = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,1 +1,1 @@",
      "-oldA",
      "+newA",
      "diff --git a/b.ts b/b.ts",
      "index 1111..2222 100644",
      "--- a/b.ts",
      "+++ b/b.ts",
      "@@ -1,1 +1,1 @@",
      "-oldB",
      "+newB",
    ].join("\n");
    const parsed = parseUnifiedPatch(multiFile);
    assert.equal(
      parsed.some((l) => l.text.startsWith("diff --git ") && l.kind === "ctx"),
      false,
      "second file `diff --git` header must not be emitted as a ctx code line",
    );
    assert.equal(
      parsed.some((l) => l.text === "-- a/b.ts" && l.kind === "del"),
      false,
      "second file `--- a/b.ts` header must not be emitted as a del code line",
    );

    // (b) Single modified final line where old lacked trailing newline: del and add must pair on one split row.
    const noNewlinePatch = [
      "@@ -1,1 +1,1 @@",
      "-oldFinal",
      "\\ No newline at end of file",
      "+newFinal",
    ].join("\n");
    const split = buildSplitDiffRows(noNewlinePatch);
    const pairRows = split.filter((r) => r.kind === "pair");
    assert.equal(pairRows.length, 1);
    assert.equal(pairRows[0]!.left.kind, "del");
    assert.equal(pairRows[0]!.right.kind, "add");
  });

  test("BUG-DESK-011: parseFileTarget fails to strip leading slash on Windows file:///C:/... URIs", () => {
    const parsed = parseFileTarget("file:///C:/Users/dev/app/src/a.ts:10", "C:\\Users\\dev\\app");
    assert.ok(parsed);
    assert.equal(parsed.absPath, "C:/Users/dev/app/src/a.ts");
    assert.equal(parsed.path, "src/a.ts");
    assert.equal(parsed.line, 10);
  });

  test("BUG-DESK-012: resizeSplitPair allows sibling weights to exceed WEIGHT_MAX (20)", () => {
    const tree = {
      type: "branch" as const,
      id: "s1",
      axis: "row" as const,
      weight: 1,
      children: [
        { type: "leaf" as const, id: "p1", weight: 15, content: { kind: "agent" as const, agentKey: "h1/hc:1" } },
        { type: "leaf" as const, id: "p2", weight: 15, content: { kind: "agent" as const, agentKey: "h1/hc:2" } },
      ],
    };
    const resized = resizeSplitPair(tree, "s1", 0, 0.3);
    assert.equal(resized.type, "branch");
    for (const c of resized.children) {
      assert.ok(c.weight <= 20, `child weight ${c.weight} must stay <= WEIGHT_MAX (20)`);
    }
  });

  test("BUG-DESK-013: wsUrlFor produces wss:// instead of ws:// for uppercase HTTP:// relay URLs", () => {
    assert.equal(
      wsUrlFor("HTTP://127.0.0.1:7310", "/v1/ws", "tok"),
      "ws://127.0.0.1:7310/v1/ws?token=tok",
    );
  });

  test("BUG-DESK-014: slashCommandIconKind returns Object.prototype Function instead of SlashIconKind for lowercase prototype keys", () => {
    const icon = slashCommandIconKind({
      name: "/constructor",
      description: "custom",
      category: "custom",
      source: "user",
    });
    assert.equal(typeof icon, "string");
    assert.equal(icon, "custom");
  });
});
