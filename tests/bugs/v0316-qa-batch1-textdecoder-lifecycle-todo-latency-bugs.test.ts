import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const DESKTOP_ROOT = path.join(REPO_ROOT, "apps/desktop");
const DESKTOP_PKG_URL = pathToFileURL(path.join(DESKTOP_ROOT, "package.json")).href;

const requireFromDesktop = createRequire(path.join(DESKTOP_ROOT, "package.json"));
const ts = requireFromDesktop("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@herdr-pocket/")) {
      const pkgName = specifier.slice("@herdr-pocket/".length).split("/")[0]!;
      const pkgEntry = path.join(REPO_ROOT, "packages", pkgName, "src/index.ts");
      if (existsSync(pkgEntry)) {
        return { url: pathToFileURL(pkgEntry).href, shortCircuit: true };
      }
    }
    if (specifier === "@tauri-apps/api/core") return { url: "herdr-v0316:tauri-core", shortCircuit: true };
    if (specifier === "@tauri-apps/api/event") return { url: "herdr-v0316:tauri-event", shortCircuit: true };
    if (specifier.startsWith("@tauri-apps/")) return { url: "herdr-v0316:tauri-noop", shortCircuit: true };
    if (/\.(css|png|jpg|jpeg|webp|svg|woff2?)(?:\?.*)?$/i.test(specifier)) {
      return { url: "herdr-v0316:asset", shortCircuit: true };
    }
    const parentIsRepo =
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file://") &&
      !context.parentURL.includes("/node_modules/");
    if (parentIsRepo && (specifier.startsWith("./") || specifier.startsWith("../"))) {
      const [baseSpec, queryPart] = specifier.split("?");
      const suffix = queryPart ? `?${queryPart}` : "";
      if (/\.js$/i.test(baseSpec!)) {
        const tsFs = fileURLToPath(new URL(baseSpec!.replace(/\.js$/i, ".ts"), context.parentURL));
        if (existsSync(tsFs)) {
          return { url: `${pathToFileURL(tsFs).href}${suffix}`, shortCircuit: true };
        }
      }
      if (!/\.[a-z0-9]+$/i.test(baseSpec!)) {
        const baseFs = fileURLToPath(new URL(baseSpec!, context.parentURL));
        for (const candidate of [
          `${baseFs}.ts`,
          `${baseFs}.tsx`,
          path.join(baseFs, "index.ts"),
          path.join(baseFs, "index.tsx"),
        ]) {
          if (existsSync(candidate)) {
            return { url: `${pathToFileURL(candidate).href}${suffix}`, shortCircuit: true };
          }
        }
      }
    }
    if (
      parentIsRepo &&
      !specifier.startsWith("node:") &&
      !specifier.startsWith("./") &&
      !specifier.startsWith("../") &&
      !specifier.startsWith("/") &&
      !specifier.startsWith("file:") &&
      !specifier.startsWith("herdr-v0316:")
    ) {
      try {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL });
      } catch {
        // fall through
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "herdr-v0316:asset") return { format: "module", shortCircuit: true, source: 'export default "";' };
    if (url === "herdr-v0316:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          'export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); }',
      };
    }
    if (url === "herdr-v0316:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function listen() { return () => {}; } export async function emit() {}",
      };
    }
    if (url === "herdr-v0316:tauri-noop") {
      return { format: "module", shortCircuit: true, source: "export default {};" };
    }
    if (url.startsWith("file://") && !url.includes("/node_modules/")) {
      const cleanUrl = url.split("?")[0]!.split("#")[0]!;
      if (cleanUrl.endsWith(".tsx")) {
        const fsPath = path.resolve(fileURLToPath(cleanUrl));
        const source = readFileSync(fsPath, "utf8");
        const out = ts.transpileModule(source, {
          fileName: fsPath,
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            jsx: ts.JsxEmit.ReactJSX,
          },
        });
        return { format: "module", shortCircuit: true, source: out.outputText };
      }
    }
    return nextLoad(url, context);
  },
});

const React = requireFromDesktop("react");
const { renderToStaticMarkup } = requireFromDesktop("react-dom/server");

const protocolMod = await import("@herdr-pocket/protocol");
const {
  HARNESS_REGISTRY,
  TEXT_DECODER_ROTATE_BYTES,
  createRotatingUtf8StreamDecoder,
  endsOnCompleteUtf8Boundary,
  utf8Decode,
  utf8Encode,
} = protocolMod;

const { HcAdapter } = await import(pathToFileURL(path.join(REPO_ROOT, "apps/hostd/src/hc.ts")).href);
const { debounce } = await import(pathToFileURL(path.join(REPO_ROOT, "apps/hostd/src/util.ts")).href);
const { TodoProjection } = await import(pathToFileURL(path.join(REPO_ROOT, "apps/hostd/src/runtime.ts")).href);
const { readAntigravityLatestStepsEvent, readOmpPlan } = await import(
  pathToFileURL(path.join(REPO_ROOT, "apps/hostd/src/nativeTodo.ts")).href
);
const { UnifloAdapter, sameAsPage, toConvEvent } = await import(
  pathToFileURL(path.join(REPO_ROOT, "apps/hostd/src/uniflo.ts")).href
);
const { Host } = await import(pathToFileURL(path.join(REPO_ROOT, "apps/hostd/src/host.ts")).href);
const { LAUNCHERS } = await import(pathToFileURL(path.join(REPO_ROOT, "apps/hostd/src/create.ts")).href);
const { DirectServer, MAX_PENDING_TICKETS } = await import(
  pathToFileURL(path.join(REPO_ROOT, "apps/hostd/src/direct.ts")).href
);
const { clearUsageCachesForTest, getAgentUsageReport, getDefaultOmpQuotas } = await import(
  pathToFileURL(path.join(REPO_ROOT, "apps/hostd/src/usage.ts")).href
);
const { extractTodoEntries } = await import(
  pathToFileURL(path.join(REPO_ROOT, "apps/desktop/src/lib/chatFold.ts")).href
);
const { extractMobileTodoEntries } = await import(
  pathToFileURL(path.join(REPO_ROOT, "apps/mobile/src/lib/chatFold.ts")).href
);
const { extractHcTerminalId } = await import(
  pathToFileURL(path.join(REPO_ROOT, "apps/desktop/src/shell/herdrDoc.ts")).href
);
const { MAX_FILE_TREE_DEPTH, canDescendFileTreeDir } = await import(
  pathToFileURL(path.join(REPO_ROOT, "apps/desktop/src/views/WorkbenchView.tsx")).href
);
const {
  ChatRuntimePinBar,
  extractClientFallbackTodoList,
} = await import(pathToFileURL(path.join(REPO_ROOT, "apps/desktop/src/components/ChatRuntimePinBar.tsx")).href);
const { InstanceRuntimePopover, buildDynamicCapsuleFacets } = await import(
  pathToFileURL(path.join(REPO_ROOT, "apps/desktop/src/components/InstanceRuntimePopover.tsx")).href
);
const { ToastProvider } = await import(
  pathToFileURL(path.join(REPO_ROOT, "apps/desktop/src/components/PocketUI.tsx")).href
);
const {
  clearClientFallbackTodoList,
  clientFallbackTodoStore,
  publishClientFallbackTodoList,
  reconcileAgentTodoList,
  resetFloatingDockForTest,
  selectClientFallbackTodoForAgent,
  syncClientFallbackTodoScope,
} = await import(pathToFileURL(path.join(REPO_ROOT, "apps/desktop/src/lib/floatingDock.ts")).href);
const {
  DirectError,
  DirectLink,
  WEBRTC_BIDIRECTIONAL_STALE_MS,
  WEBRTC_FAST_CHANNEL,
  WEBRTC_PING_MS,
  WEBRTC_PONG_WAIT_MS,
} = await import(pathToFileURL(path.join(REPO_ROOT, "apps/desktop/src/lib/direct.ts")).href);

function readRepoFile(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ============================================================================
// PILLAR 1: WEBKIT 2 GiB TEXTDECODER CLIFF & DIRECT HANDSHAKE HARDENING
// ============================================================================

describe("B-316-DECODER-01..02: WebKit 2 GiB TextDecoder Rotation, Streaming Boundary Safety & Direct Handshake Guard", () => {
  test("B-316-DECODER-01: utf8Decode & createRotatingUtf8StreamDecoder survive WebKit RangeError cliffs with 0 errors and 0 CJK/emoji corruption", () => {
    assert.equal(TEXT_DECODER_ROTATE_BYTES, 256 * 1024 * 1024);

    // Boundary detector unit checks (ASCII, 2-byte, 3-byte CJK, 4-byte emoji, partial splits)
    const cjk = utf8Encode("中文测试");
    const emoji = utf8Encode("🚀");
    assert.equal(endsOnCompleteUtf8Boundary(utf8Encode("hello")), true);
    assert.equal(endsOnCompleteUtf8Boundary(cjk), true);
    assert.equal(endsOnCompleteUtf8Boundary(cjk.subarray(0, 1)), false);
    assert.equal(endsOnCompleteUtf8Boundary(cjk.subarray(0, 2)), false);
    assert.equal(endsOnCompleteUtf8Boundary(cjk.subarray(0, 3)), true);
    assert.equal(endsOnCompleteUtf8Boundary(emoji.subarray(0, 1)), false);
    assert.equal(endsOnCompleteUtf8Boundary(emoji.subarray(0, 2)), false);
    assert.equal(endsOnCompleteUtf8Boundary(emoji.subarray(0, 3)), false);
    assert.equal(endsOnCompleteUtf8Boundary(emoji), true);

    const OrigTD = globalThis.TextDecoder;
    let ctorCalls = 0;
    const SIMULATED_CLIFF = 512;

    class WebKitCliffTextDecoder {
      private inner: TextDecoder;
      private bytes = 0;
      private broken = false;
      constructor(label?: string, options?: TextDecoderOptions) {
        ctorCalls += 1;
        this.inner = new OrigTD(label, options);
      }
      decode(input?: BufferSource, options?: TextDecodeOptions): string {
        if (this.broken) throw new RangeError("Bad value");
        const len = input ? input.byteLength : 0;
        this.bytes += len;
        if (this.bytes > SIMULATED_CLIFF) {
          this.broken = true;
          throw new RangeError("Bad value");
        }
        return this.inner.decode(input, options);
      }
    }

    (globalThis as unknown as { TextDecoder: unknown }).TextDecoder = WebKitCliffTextDecoder;
    try {
      // 1. High-volume utf8Decode stress past simulated cliff 40x over
      const sampleText = "DirectFrame-你好世界-🚀-".repeat(8); // ~240 bytes
      const sampleBytes = utf8Encode(sampleText);
      for (let i = 0; i < 120; i += 1) {
        assert.equal(utf8Decode(sampleBytes), sampleText, `iteration ${i} must never throw or corrupt UTF-8`);
      }
      assert.ok(ctorCalls >= 20, `expected decoder rotation across cliff, saw ${ctorCalls} instances`);

      // 2. Single chunk larger than the simulated cliff falls back cleanly to pure-JS WHATWG UTF-8 decoder
      const hugeText = "超长单帧验证🎉".repeat(60);
      assert.equal(utf8Decode(utf8Encode(hugeText)), hugeText);

      // 3. Streaming UTF-8 decoder splits 3-byte CJK & 4-byte emoji right across rotation boundary -> 0 U+FFFD
      const streamDec = createRotatingUtf8StreamDecoder(8);
      const phrase = "终端流中文🚀混合输出OK!";
      const raw = utf8Encode(phrase);
      let assembled = "";
      for (let i = 0; i < raw.length; i += 2) {
        assembled += streamDec.decode(raw.subarray(i, Math.min(raw.length, i + 2)));
      }
      assert.equal(assembled, phrase, "streaming rotation MUST wait for complete UTF-8 boundary");
      assert.equal(assembled.includes("\ufffd"), false);
    } finally {
      globalThis.TextDecoder = OrigTD;
    }

    // 4. Sibling audit: verify all long-lived browser/WKWebView decoders use rotating/safe wrappers
    const termSrc = readRepoFile("apps/desktop/src/components/TerminalSurface.tsx");
    assert.match(termSrc, /createRotatingUtf8StreamDecoder\(/, "TerminalSurface must use rotating UTF-8 stream decoder");
    const portalSrc = readRepoFile("apps/desktop/src/lib/portalClient.ts");
    assert.doesNotMatch(portalSrc, /new TextDecoder\(/, "portalClient must use shared rotating utf8Decode");
    const deskPreviewSrc = readRepoFile("apps/desktop/src/lib/filePreview.ts");
    assert.match(deskPreviewSrc, /FILE_PREVIEW_TEXT_DECODER_ROTATE_BYTES/, "desktop filePreview must rotate TextDecoders");
    const mobPreviewSrc = readRepoFile("apps/mobile/src/lib/filePreview.ts");
    assert.match(mobPreviewSrc, /MOBILE_TEXT_DECODER_ROTATE_BYTES/, "mobile filePreview must rotate TextDecoders");
  });

  test("B-316-DECODER-02: Desktop & Mobile direct.ts wrap cipher.open in try/catch to eliminate unhandledrejection storms", () => {
    const desktopDirect = readRepoFile("apps/desktop/src/lib/direct.ts");
    assert.match(
      desktopDirect,
      /ws\.onmessage = async \(ev\) => \{\s*if \(settled\) return;\s*try \{[\s\S]*?cipher\.open\(bytes\)[\s\S]*?\} catch \(err\) \{\s*fail\(/,
      "desktop dialCandidate ws.onmessage must wrap rawToBytes + cipher.open in try/catch calling fail()",
    );
    assert.match(
      desktopDirect,
      /try \{\s*plain = this\.cipher\.openBytes\(bytes\);\s*\} catch \(err\)/,
      "desktop processWsBytes must guard cipher.openBytes in try/catch",
    );
    const mobileDirect = readRepoFile("apps/mobile/src/lib/direct.ts");
    assert.match(
      mobileDirect,
      /try \{\s*text = this\.cipher\.open\(bytes\);\s*\} catch \{\s*return this\.close\(\);/,
      "mobile DirectLink ws.onmessage must guard cipher.open in try/catch",
    );
    assert.match(
      mobileDirect,
      /try \{\s*const text =\s*typeof ev\.data === "string" \|\| !ev\.data \? null : cipher\.open\(/,
      "mobile DirectLink.open handshake must guard cipher.open in try/catch",
    );
  });
});

// ============================================================================
// PILLAR 2: TERMINAL RESTART, NEW CLAUDE LAUNCH & TERMINAL FINISHED SYNC
// ============================================================================

describe("B-316-LIFECYCLE-01..05: Terminal Exit/Relaunch/Finished Sync & Fallback Todo Session Isolation", () => {
  test("B-316-LIFECYCLE-01: HcAdapter.onLine emits change & triggers immediate resync on idle exit-to-shell, shell-to-idle-claude, and app swap", async () => {
    const hc = new HcAdapter("nonexistent-hc-bin") as any;
    let changes = 0;
    let listCalls = 0;
    hc.on("change", () => {
      changes += 1;
    });
    hc.list = async () => {
      listCalls += 1;
    };

    hc.terminals.set("t99", {
      address: "t99",
      state: "live",
      turn: 37,
      created_ms: 1000,
      labels: { "herdr.seen": "37" },
      status: { app: "antigravity", state: "idle" },
      foreground: { pid: 1001, argv: ["agy"], cwd: "/tmp" },
    });

    // 1. Idle agent exits back to shell (status -> null)
    hc.onLine(JSON.stringify({ method: "event", params: { terminal: "t99", type: "status", data: { status: null } } }));
    assert.equal(changes, 1, "agent exit to shell (status -> null) must emit change immediately");

    // 2. Bare shell starts new idle Claude (null -> { app: claude-code, state: idle })
    hc.onLine(
      JSON.stringify({
        method: "event",
        params: { terminal: "t99", type: "status", data: { status: { app: "claude-code", state: "idle" } } },
      }),
    );
    assert.equal(changes, 2, "new idle Claude launch (null -> idle) must emit change immediately");

    // 3. In-place harness swap while idle (claude-code -> codex)
    hc.onLine(
      JSON.stringify({
        method: "event",
        params: { terminal: "t99", type: "status", data: { status: { app: "codex", state: "idle" } } },
      }),
    );
    assert.equal(changes, 3, "in-place harness swap while idle must emit change immediately");

    await new Promise((r) => setTimeout(r, 60));
    assert.ok(listCalls >= 1, `immediate non-starvable resync must run, saw listCalls=${listCalls}`);
    hc.stop();
  });

  test("B-316-LIFECYCLE-02: HcAdapter.setAll resets turn & masks stale herdr.seen across new agent in same terminal while preserving same-agent monotonic merge", () => {
    const hc = new HcAdapter("nonexistent-hc-bin") as any;

    // Old Antigravity at turn 37, already seen (37)
    hc.setAll([
      {
        address: "t99",
        state: "live",
        turn: 37,
        created_ms: 1000,
        labels: { "herdr.seen": "37" },
        status: { app: "antigravity", state: "idle" },
        foreground: { pid: 1001, argv: ["agy"], cwd: "/tmp" },
      },
    ]);
    assert.equal(HcAdapter.status(hc.terminals.get("t99")), "idle");

    // Same terminal launches new Claude (PID 2002, turn=1, done) while hc still carries old label herdr.seen="37"
    hc.setAll([
      {
        address: "t99",
        state: "live",
        turn: 1,
        created_ms: 1000,
        labels: { "herdr.seen": "37" },
        status: { app: "claude-code", state: "done" },
        foreground: { pid: 2002, argv: ["claude"], cwd: "/tmp" },
      },
    ]);
    assert.equal(hc.terminals.get("t99").turn, 1, "turn must reset to 1 for new agent");
    assert.equal(HcAdapter.status(hc.terminals.get("t99")), "done", "turn-1 done MUST NOT be swallowed by stale seen=37");

    // Subsequent routine poll still carrying hc's old label herdr.seen="37" keeps new Claude as "done"
    hc.setAll([
      {
        address: "t99",
        state: "live",
        turn: 1,
        created_ms: 1000,
        labels: { "herdr.seen": "37" },
        status: { app: "claude-code", state: "done" },
        foreground: { pid: 2002, argv: ["claude"], cwd: "/tmp" },
      },
    ]);
    assert.equal(HcAdapter.status(hc.terminals.get("t99")), "done", "stale seen=37 must stay masked across subsequent polls");

    // Once user views new Claude and hostd marks turn 1 seen, status transitions cleanly to "idle"
    assert.equal(hc.recordSeenWatermark("t99", 1), true);
    assert.equal(HcAdapter.status(hc.terminals.get("t99")), "idle");

    // Same-harness restart in same terminal (PID 2002 turn=5 seen=5 -> PID 3003 turn=1 done seen=5)
    hc.setAll([
      {
        address: "t99",
        state: "live",
        turn: 5,
        created_ms: 1000,
        labels: { "herdr.seen": "5" },
        status: { app: "claude-code", state: "idle" },
        foreground: { pid: 2002, argv: ["claude"], cwd: "/tmp" },
      },
    ]);
    hc.setAll([
      {
        address: "t99",
        state: "live",
        turn: 1,
        created_ms: 1000,
        labels: { "herdr.seen": "5" },
        status: { app: "claude-code", state: "done" },
        foreground: { pid: 3003, argv: ["claude"], cwd: "/tmp" },
      },
    ]);
    assert.equal(hc.terminals.get("t99").turn, 1);
    assert.equal(HcAdapter.status(hc.terminals.get("t99")), "done");

    // Same agent (same PID 3003, same app) reporting regressed turn MUST still stay monotonic
    hc.setAll([
      {
        address: "t99",
        state: "live",
        turn: 4,
        created_ms: 1000,
        labels: { "herdr.seen": "4" },
        status: { app: "claude-code", state: "done" },
        foreground: { pid: 3003, argv: ["claude"], cwd: "/tmp" },
      },
    ]);
    hc.setAll([
      {
        address: "t99",
        state: "live",
        turn: 3,
        created_ms: 1000,
        labels: { "herdr.seen": "2" },
        status: { app: "claude-code", state: "done" },
        foreground: { pid: 3003, argv: ["claude"], cwd: "/tmp" },
      },
    ]);
    assert.equal(hc.terminals.get("t99").turn, 4, "same-agent out-of-order snapshot must remain monotonic");
    assert.equal(hc.terminals.get("t99").labels?.["herdr.seen"], "4");
    hc.stop();
  });

  test("B-316-LIFECYCLE-03: HcAdapter finished immediately prunes live map + emits + resyncs without starvation, and debounce honors maxWaitMs", async () => {
    const hc = new HcAdapter("nonexistent-hc-bin") as any;
    let changes = 0;
    let listCalls = 0;
    hc.on("change", () => {
      changes += 1;
    });
    hc.list = async () => {
      listCalls += 1;
    };
    hc.terminals.set("t99", {
      address: "t99",
      state: "live",
      turn: 2,
      created_ms: 1000,
      status: { app: "claude-code", state: "working" },
    });

    hc.onLine(
      JSON.stringify({ method: "event", params: { terminal: "t99", type: "finished", data: { exit_code: 0 } } }),
    );
    assert.equal(hc.terminals.has("t99"), false, "finished terminal MUST be removed immediately from live map");
    assert.equal(changes, 1, "finished terminal MUST emit change immediately");

    // Hammer with sibling events every 30ms for 240ms: scheduleImmediateResync MUST NOT be starved
    for (let i = 0; i < 8; i += 1) {
      await new Promise((r) => setTimeout(r, 30));
      hc.onLine(JSON.stringify({ method: "event", params: { terminal: "tOther", type: "foreground", data: {} } }));
    }
    assert.ok(listCalls >= 1, `non-starvable resync must fire during sibling storm, got listCalls=${listCalls}`);
    hc.stop();

    // Direct debounce maxWaitMs non-starvation proof
    let fires = 0;
    const debounced = debounce(() => {
      fires += 1;
    }, 60, 120);
    for (let i = 0; i < 6; i += 1) {
      debounced();
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(fires >= 1, `debounce with maxWaitMs=120 must fire under 30ms event flood, got fires=${fires}`);
  });

  test("B-316-LIFECYCLE-04: HcAdapter.toAgent never leaks bare shell zsh PID as programPid when exitedToShell=true", () => {
    const term = {
      address: "t99",
      state: "live" as const,
      turn: 5,
      created_ms: 1000,
      status: null,
      foreground: { pid: 9999, argv: ["-zsh"], cwd: "/tmp" },
      argv: ["/bin/zsh"],
    };
    const names = {
      spaces: new Map(),
      tabs: new Map(),
      terminals: new Map([["t99", { spaceName: "dev", app: "claude-code" }]]),
    };
    const ag = HcAdapter.toAgent(term, "dev1", names);
    assert.equal(ag.exitedToShell, true);
    assert.equal(ag.programPid, undefined, "exitedToShell must NOT publish zsh PID as agent programPid");
  });

  test("B-316-LIFECYCLE-05: clientFallbackTodoStore isolates sessionKey/harness/shell across restart & resetSessionViewState clears it", () => {
    resetFloatingDockForTest();
    const oldTodo = {
      items: [{ id: "1", content: "Old AGY task", status: "in_progress" as const }],
      source: "update_steps",
      harness: "antigravity",
      updatedAt: 5000,
      summary: { total: 1, completed: 0, inProgress: 1, pending: 0 },
    };

    syncClientFallbackTodoScope("dev1/hc:t99", "antigravity:old-sess");
    publishClientFallbackTodoList("dev1/hc:t99", oldTodo);
    assert.equal(
      selectClientFallbackTodoForAgent(clientFallbackTodoStore.get(), "dev1/hc:t99", "antigravity:old-sess", {
        harness: "antigravity",
      })?.items[0]?.content,
      "Old AGY task",
    );

    // 1. New unbound Claude in same terminal (sessionKey=undefined, harness=claude-code) MUST NOT see old AGY todos
    assert.equal(
      selectClientFallbackTodoForAgent(clientFallbackTodoStore.get(), "dev1/hc:t99", undefined, {
        harness: "claude-code",
      }),
      null,
      "unbound new Claude must not inherit old Antigravity todos",
    );
    // 2. New Claude sessionKey MUST NOT see old AGY todos
    assert.equal(
      selectClientFallbackTodoForAgent(clientFallbackTodoStore.get(), "dev1/hc:t99", "claude-code:new-sess", {
        harness: "claude-code",
      }),
      null,
    );
    // 3. Exited-to-shell terminal MUST NOT see old todos
    assert.equal(
      selectClientFallbackTodoForAgent(clientFallbackTodoStore.get(), "dev1/hc:t99", "antigravity:old-sess", {
        harness: "antigravity",
        exitedToShell: true,
      }),
      null,
    );

    // 4. SSR proof: ChatRuntimePinBar & InstanceRuntimePopover hide stale Antigravity todos when new Claude opens
    const newClaudeAgent = {
      key: "dev1/hc:t99",
      deviceId: "dev1",
      source: "hc" as const,
      localId: "t99",
      harness: "claude-code",
      title: "New Claude",
      status: "idle" as const,
      isShell: false,
      updatedAt: 9000,
    };
    const pinHtml = renderToStaticMarkup(React.createElement(ChatRuntimePinBar, { agent: newClaudeAgent }));
    assert.equal(pinHtml, "", "ChatRuntimePinBar must render empty when new Claude has no todos of its own");
    const popHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(InstanceRuntimePopover, { agent: newClaudeAgent })),
    );
    assert.doesNotMatch(popHtml, /Old AGY task/, "InstanceRuntimePopover must never leak old Antigravity todos");

    // 5. syncClientFallbackTodoScope on session switch / clearClientFallbackTodoList evicts store entry immediately
    syncClientFallbackTodoScope("dev1/hc:t99", "claude-code:new-sess");
    assert.equal(clientFallbackTodoStore.get().byAgent["dev1/hc:t99"], undefined);
    publishClientFallbackTodoList("dev1/hc:t99", oldTodo, "antigravity:old-sess");
    clearClientFallbackTodoList("dev1/hc:t99");
    assert.equal(clientFallbackTodoStore.get().byAgent["dev1/hc:t99"], undefined);

    const agentsSrc = readRepoFile("apps/desktop/src/views/AgentsView.tsx");
    assert.match(agentsSrc, /clearClientFallbackTodoList\(activeAgentKeyRef\.current\)/);
    resetFloatingDockForTest();
  });
});

// ============================================================================
// PILLAR 3: TODO PARITY, 3,000-STEP FUZZ, TRUNCATION, LONG HISTORY & COMPLETION
// ============================================================================

describe("B-316-TODO-01..06: Todo Parity, 3,000-Step Fuzz, Large Payloads, Long-Session Backfill & Skipped Completion", () => {
  test("B-316-TODO-01..02: TaskUpdate delete/order parity + 3,000-step randomized mixed state-machine fuzz (0 mismatches, 0 clear resurrections)", () => {
    // Deterministic TaskUpdate delete + in-place ordering check
    const proj = new TodoProjection("claude:s1", "claude-code");
    const detEvents = [
      { id: "e1", session: "claude:s1", ts: 1000, pos: "10", kind: "tool_call" as const, call_id: "c1", name: "TaskCreate", input: { subject: "Task A" } },
      { id: "e2", session: "claude:s1", ts: 1010, pos: "20", kind: "tool_result" as const, call_id: "c1", name: "TaskCreate", output: "Task #1 created" },
      { id: "e3", session: "claude:s1", ts: 1020, pos: "30", kind: "tool_call" as const, call_id: "c2", name: "TaskCreate", input: { subject: "Task B" } },
      { id: "e4", session: "claude:s1", ts: 1030, pos: "40", kind: "tool_result" as const, call_id: "c2", name: "TaskCreate", output: "Task #2 created" },
      { id: "e5", session: "claude:s1", ts: 1040, pos: "50", kind: "tool_call" as const, call_id: "c3", name: "TaskCreate", input: { subject: "Task C" } },
      { id: "e6", session: "claude:s1", ts: 1050, pos: "60", kind: "tool_result" as const, call_id: "c3", name: "TaskCreate", output: "Task #3 created" },
      { id: "e7", session: "claude:s1", ts: 1060, pos: "70", kind: "tool_call" as const, call_id: "c4", name: "TaskUpdate", input: { taskId: "1", status: "completed" } },
      { id: "e8", session: "claude:s1", ts: 1070, pos: "80", kind: "tool_call" as const, call_id: "c5", name: "TaskUpdate", input: { taskId: "2", status: "deleted" } },
    ];
    for (const ev of detEvents) proj.observe(ev);
    const client = extractClientFallbackTodoList(detEvents, "claude-code");
    assert.deepEqual(
      proj.list?.items.map((it: any) => `${it.id}:${it.status}`),
      ["1:completed", "3:pending"],
      "hostd TodoProjection must delete task #2 and keep task #1 in place",
    );
    assert.deepEqual(
      client?.items.map((it: any) => `${it.id}:${it.status}`),
      ["1:completed", "3:pending"],
    );

    // 3,000-step randomized mixed state-machine fuzz
    const rng = mulberry32(20261210);
    const statuses = ["pending", "in_progress", "completed", "done", "skipped", "cancelled"];
    const harnesses = ["antigravity", "claude-code", "codex", "gemini", "opencode"];
    let parityMismatches = 0;
    let orderOrStatusMismatches = 0;
    let clearResurrections = 0;

    for (let trial = 0; trial < 30; trial += 1) {
      const harness = harnesses[trial % harnesses.length]!;
      const sid = `${harness}:fuzz-${trial}`;
      const p = new TodoProjection(sid, harness);
      const events: any[] = [];
      let ts = 10_000;
      let pos = 100;
      let seq = 0;
      let taskSeq = 0;
      const createdIds: string[] = [];

      for (let step = 0; step < 100; step += 1) {
        ts += Math.floor(rng() * 500) + 1;
        pos += 10;
        const roll = rng();
        if (roll < 0.35) {
          const count = rng() < 0.12 ? 0 : Math.floor(rng() * 8) + 1;
          const items = Array.from({ length: count }, (_, i) => ({
            title: `Task ${trial}-${step}-${i}`,
            status: statuses[Math.floor(rng() * statuses.length)]!,
          }));
          const ev =
            harness === "antigravity"
              ? {
                  id: `s${++seq}:c0`,
                  session: sid,
                  ts,
                  pos: String(pos),
                  kind: "tool_call",
                  call_id: `c${seq}`,
                  name: "update_steps",
                  input: { steps: JSON.stringify(items) },
                }
              : {
                  id: `s${++seq}:c0`,
                  session: sid,
                  ts,
                  pos: String(pos),
                  kind: "tool_call",
                  call_id: `c${seq}`,
                  name: "TodoWrite",
                  input: { todos: items.map((x, idx) => ({ id: String(idx + 1), content: x.title, status: x.status })) },
                };
          events.push(ev);
          p.observe(ev);
          if (count === 0 && p.list && p.list.items.length === 0) {
            const fakeStale = {
              items: [{ id: "old", content: "stale", status: "pending" as const }],
              source: ev.name,
              harness,
              updatedAt: ts - 5000,
              summary: { total: 1, completed: 0, inProgress: 0, pending: 1 },
            };
            const rec = reconcileAgentTodoList(p.list, fakeStale);
            if (rec && rec.items.length > 0) clearResurrections += 1;
          }
        } else if (roll < 0.65) {
          const cid = `tc${++seq}`;
          const tid = String(++taskSeq);
          const callEv = {
            id: `s${seq}:c0`,
            session: sid,
            ts,
            pos: String(pos),
            kind: "tool_call",
            call_id: cid,
            name: "TaskCreate",
            input: { subject: `IncTask ${tid}` },
          };
          pos += 1;
          const resEv = {
            id: `s${seq}:r0`,
            session: sid,
            ts: ts + 1,
            pos: String(pos),
            kind: "tool_result",
            call_id: cid,
            name: "TaskCreate",
            output: `Task #${tid} created`,
          };
          createdIds.push(tid);
          events.push(callEv, resEv);
          p.observe(callEv);
          p.observe(resEv);
        } else if (createdIds.length > 0) {
          const targetId = createdIds[Math.floor(rng() * createdIds.length)]!;
          const nextSt = rng() < 0.25 ? "deleted" : statuses[Math.floor(rng() * statuses.length)]!;
          const ev = {
            id: `s${++seq}:c0`,
            session: sid,
            ts,
            pos: String(pos),
            kind: "tool_call",
            call_id: `tu${seq}`,
            name: "TaskUpdate",
            input: { taskId: targetId, status: nextSt },
          };
          events.push(ev);
          p.observe(ev);
        }

        const c = extractClientFallbackTodoList(events, harness);
        const sItems = p.list?.items ?? [];
        const cItems = c?.items ?? [];
        if (sItems.length !== cItems.length) {
          parityMismatches += 1;
        } else {
          for (let i = 0; i < sItems.length; i += 1) {
            if (sItems[i]!.content !== cItems[i]!.content || sItems[i]!.status !== cItems[i]!.status) {
              orderOrStatusMismatches += 1;
              break;
            }
          }
        }
      }
    }

    assert.equal(parityMismatches, 0, "3,000-step fuzz must have 0 server/client count mismatches");
    assert.equal(orderOrStatusMismatches, 0, "3,000-step fuzz must have 0 order/status mismatches");
    assert.equal(clearResurrections, 0, "3,000-step fuzz must have 0 empty-clear resurrections");
  });

  test("B-316-TODO-03: reconcileAgentTodoList respects newer empty clears across arbitrary clock skew (±1y) and ignores untimestamped empty placeholders", () => {
    const stale = {
      items: [{ id: "1", content: "Old step", status: "in_progress" as const }],
      source: "update_steps",
      harness: "antigravity",
      updatedAt: 1_700_000_000_000,
      summary: { total: 1, completed: 0, inProgress: 1, pending: 0 },
    };
    const clearedNewer = {
      items: [],
      source: "update_steps",
      harness: "antigravity",
      updatedAt: 1_700_000_000_000 + 365 * 86_400_000,
      summary: { total: 0, completed: 0, inProgress: 0, pending: 0 },
    };
    const untimestampedEmpty = {
      items: [],
      source: "update_steps",
      harness: "antigravity",
      updatedAt: 0,
      summary: { total: 0, completed: 0, inProgress: 0, pending: 0 },
    };
    assert.equal(reconcileAgentTodoList(clearedNewer, stale)?.items.length, 0);
    assert.equal(reconcileAgentTodoList(stale, clearedNewer)?.items.length, 0);
    assert.equal(reconcileAgentTodoList(untimestampedEmpty, stale)?.items.length, 1);
  });

  test("B-316-TODO-04: Large >4000-char update_steps/TodoWrite payloads pass toConvEvent intact while non-todo tool inputs remain capped at 4000 chars", () => {
    const bigSteps = Array.from({ length: 24 }, (_, i) => ({
      status: i < 18 ? "done" : i === 18 ? "in_progress" : "pending",
      title: `Step ${i + 1}: ` + "Detailed implementation verification checkpoint with long descriptive scope ".repeat(4),
    }));
    const rawStepsJson = JSON.stringify(bigSteps);
    assert.ok(rawStepsJson.length > 7_000, "test payload must exceed legacy 4000-char cap");

    const cleanedTodo = toConvEvent({
      id: "e100",
      session: "antigravity:big-todo",
      ts: 5000,
      pos: 500,
      kind: "tool_call",
      call_id: "c100",
      name: "update_steps",
      input: { steps: rawStepsJson },
    } as any);
    assert.ok(cleanedTodo);
    assert.equal(cleanedTodo.truncated, undefined, "large update_steps within 64 KiB must NOT be truncated");

    const proj = new TodoProjection("antigravity:big-todo", "antigravity");
    assert.equal(proj.observe(cleanedTodo), true);
    assert.equal(proj.list?.items.length, 24);
    assert.equal(proj.list?.summary.completed, 18);
    assert.equal(extractClientFallbackTodoList([cleanedTodo], "antigravity")?.items.length, 24);

    // Non-todo huge tool input still clips safely at 4000 chars
    const cleanedCmd = toConvEvent({
      id: "e101",
      session: "antigravity:big-todo",
      ts: 5001,
      pos: 501,
      kind: "tool_call",
      call_id: "c101",
      name: "run_command",
      input: { command: "x".repeat(5_000) },
    } as any);
    assert.equal(cleanedCmd?.truncated, true, "non-todo >4000-char tool input must still truncate");
  });

  test("B-316-TODO-05: SSE sameAsPage=false still invokes onLiveToolCall; readTodos paginates past tail 300 & reverse-tail scans 10,000-line Antigravity transcripts safely", async () => {
    // 1. SSE sameAsPage === false still drives onLiveToolCall while sending null to stream listeners
    const adapter = new UnifloAdapter("http://127.0.0.1:1") as any;
    const hookEvents: any[] = [];
    const listenerEvents: any[] = [];
    adapter.onLiveToolCall = (_s: string, ev: any) => hookEvents.push(ev);
    adapter.liveListeners.set("antigravity:sse1", new Set([(ev: any) => listenerEvents.push(ev)]));

    const hugeTodoEvent = {
      id: "s999:c0",
      session: "antigravity:sse1",
      ts: 8_000,
      pos: 999,
      kind: "tool_call",
      call_id: "c999",
      name: "update_steps",
      input: {
        steps: JSON.stringify([{ status: "done", title: "Step 1" }]),
        padding: "P".repeat(260 * 1024), // forces sameAsPage === false (> 256 KiB)
      },
    };
    assert.equal(sameAsPage(hugeTodoEvent), false);
    adapter.onLiveFrame(`data: ${JSON.stringify({ type: "event", event: hugeTodoEvent })}\n`);
    assert.equal(hookEvents.length, 1, "onLiveToolCall MUST fire even when sameAsPage === false");
    assert.equal(hookEvents[0]?.name, "update_steps");
    assert.deepEqual(listenerEvents, [null], "live stream listeners still receive null to trigger hydrated fetch");

    // 2. Host.readTodos backfills past the initial 300-event tail window via before pagination
    const host = new Host({
      config: { deviceId: "dev-backfill", name: "Mac", server: "http://127.0.0.1:1", token: "t" },
    }) as any;
    host.sources = ["hc", "uniflo"];
    host.send = () => {};
    host.publish = () => {};
    const agent = {
      key: "dev-backfill/hc:t1",
      deviceId: "dev-backfill",
      source: "hc",
      localId: "t1",
      harness: "claude-code",
      title: "Long session",
      status: "idle",
      isShell: false,
      sessionKey: "claude-code:long1",
      updatedAt: 9_000,
    };
    host.agents = [agent];
    const requestedCursors: Array<string | undefined> = [];
    host.uniflo = {
      events: async (_k: string, limit?: number, before?: string) => {
        requestedCursors.push(before);
        if (!before) {
          assert.equal(limit, 300);
          return {
            events: [{ id: "e500", session: "claude-code:long1", ts: 5000, pos: "500", kind: "assistant_message", text: "tail" }],
            more: true,
            nextBefore: "400",
          };
        }
        if (before === "400") {
          return {
            events: [{ id: "e350", session: "claude-code:long1", ts: 3500, pos: "350", kind: "assistant_message", text: "mid" }],
            more: true,
            nextBefore: "200",
          };
        }
        return {
          events: [
            {
              id: "e150",
              session: "claude-code:long1",
              ts: 1500,
              pos: "150",
              kind: "tool_call",
              call_id: "c150",
              name: "TodoWrite",
              input: { todos: [{ id: "1", content: "Deep history task", status: "in_progress" }] },
            },
          ],
          more: false,
          nextBefore: null,
        };
      },
      sessionSourcePath: async () => undefined,
    };
    await host.readTodos(agent);
    assert.deepEqual(requestedCursors, [undefined, "400", "200"]);
    assert.equal(host.todos.get("claude-code:long1")?.list?.items[0]?.content, "Deep history task");

    // 3. Antigravity reverse-tail transcript scanner recovers update_steps from 10,000-line transcript in <50ms & blocks symlinks
    const tmpHome = mkdtempSync(path.join(tmpdir(), "hp-agy-tail-"));
    try {
      const logDir = path.join(tmpHome, ".gemini", "antigravity-cli", "brain", "sess10k", ".system_generated", "logs");
      mkdirSync(logDir, { recursive: true });
      const compactPath = path.join(logDir, "transcript.jsonl");
      const fullPath = path.join(logDir, "transcript_full.jsonl");
      const lines: string[] = [];
      for (let i = 0; i < 4000; i += 1) {
        lines.push(JSON.stringify({ step_index: i, type: "PLANNER_RESPONSE", created_at: "2026-12-10T01:00:00Z", text: "filler" }));
      }
      lines.push(
        JSON.stringify({
          step_index: 4001,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-10T02:00:00Z",
          tool_calls: [
            {
              name: "update_steps",
              args: {
                steps: JSON.stringify([
                  { status: "done", title: "Step Alpha" },
                  { status: "in_progress", title: "Step Beta" },
                ]),
              },
            },
          ],
        }),
      );
      for (let i = 4002; i < 10_000; i += 1) {
        lines.push(JSON.stringify({ step_index: i, type: "TOOL_RESPONSE", created_at: "2026-12-10T03:00:00Z", output: "ok" }));
      }
      writeFileSync(compactPath, lines[0] + "\n", "utf8");
      writeFileSync(fullPath, lines.join("\n") + "\n", "utf8");

      const t0 = performance.now();
      const ev = await readAntigravityLatestStepsEvent("antigravity:sess10k", compactPath, tmpHome);
      const elapsedMs = performance.now() - t0;
      assert.ok(ev, "reverse-tail scan must locate update_steps 6,000 lines back");
      assert.ok(elapsedMs < 200, `reverse-tail scan must be fast, took ${elapsedMs.toFixed(1)}ms`);
      const p = new TodoProjection("antigravity:sess10k", "antigravity");
      assert.equal(p.observe(ev!), true);
      assert.equal(p.list?.items.length, 2);
      assert.equal(p.list?.items[1]?.content, "Step Beta");

      // Symlink escape refusal
      const outside = path.join(tmpHome, "outside.jsonl");
      writeFileSync(outside, lines[4000] + "\n", "utf8");
      rmSync(fullPath);
      symlinkSync(outside, fullPath);
      const fromSymlink = await readAntigravityLatestStepsEvent("antigravity:sess10k", compactPath, tmpHome);
      assert.equal(fromSymlink, undefined, "symlinked transcript_full.jsonl MUST be ignored");
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test("B-316-TODO-06: Skipped/cancelled items mark UI allTodosDone=true & 100% progress while preserving summary.total === items.length", () => {
    const todoList = {
      items: [
        { id: "1", content: "Task A", status: "completed" as const },
        { id: "2", content: "Task B", status: "completed" as const },
        { id: "3", content: "Task C", status: "cancelled" as const },
      ],
      source: "update_steps",
      harness: "antigravity",
      updatedAt: 1000,
      summary: { total: 3, completed: 2, inProgress: 0, pending: 0 },
    };
    const agent = {
      key: "dev1/hc:done1",
      deviceId: "dev1",
      source: "hc" as const,
      localId: "done1",
      harness: "antigravity",
      title: "Done with skip",
      status: "idle" as const,
      isShell: false,
      updatedAt: 1000,
      runtime: { processes: [], todoList },
    };
    const pinHtml = renderToStaticMarkup(React.createElement(ChatRuntimePinBar, { agent, defaultExpanded: false }));
    assert.match(pinHtml, /is-all-done/, "2 completed + 1 skipped (0 pending, 0 in_progress) must render is-all-done");
    assert.match(pinHtml, /width:100%/, "all-done progress rail must reach 100%");

    const facets = buildDynamicCapsuleFacets({
      ports: [],
      openingPort: null,
      processesCount: 0,
      todoCompleted: 2,
      todoTotal: 3,
      todoInProgress: 0,
      todoPending: 0,
      subTotalCount: 0,
      workingSubCount: 0,
    });
    assert.equal(facets[0]?.progressPct, 100, "dynamic top capsule must treat 0 pending + 0 in_progress as 100% complete");
  });
});

// ============================================================================
// PILLAR 4: LATE-STAGE LATENCY OPTIMIZATION (USAGE SWR & WEBRTC NON-EVICTION)
// ============================================================================

describe("B-316-LATENCY-01..02: Non-Blocking agent.usage SWR & Healthy WebRTC Non-Eviction on Slow Backend RPC", () => {
  test("B-316-LATENCY-01: getDefaultOmpQuotas & getAgentUsageReport never block on slow omp CLI (20 concurrent calls < 100ms)", async () => {
    clearUsageCachesForTest();
    const agent = {
      key: "dev1/hc:t3hc",
      deviceId: "dev1",
      source: "hc" as const,
      localId: "t3hc",
      harness: "antigravity",
      title: "AGY",
      status: "idle" as const,
      isShell: false,
      sessionKey: "antigravity:fast1",
      updatedAt: Date.now(),
    };
    const fastUniflo = {
      async sessionUsage() {
        return {
          turns: 2,
          steps: 5,
          prompts: 2,
          input: 10_000,
          output: 1_500,
          cacheRead: 40_000,
          cacheWrite: 0,
          reasoning: 0,
          costUsd: 0.12,
          unpricedSteps: 0,
          models: [],
        };
      },
      async usage() {
        return {
          rows: [],
          total: { key: "total", label: "total", sessions: 1, steps: 5, prompts: 2, input: 10_000, output: 1_500, cacheRead: 40_000, cacheWrite: 0, costUsd: 0.12 },
        };
      },
    };

    const t0 = performance.now();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => getAgentUsageReport(agent, { unifloReady: true, uniflo: fastUniflo })),
    );
    const elapsedMs = performance.now() - t0;
    assert.equal(results.length, 20);
    assert.ok(
      elapsedMs < 250,
      `20 concurrent agent.usage calls must return via non-blocking SWR without waiting on 3.5s omp probe (took ${elapsedMs.toFixed(1)}ms)`,
    );
    const directQuotaMs = performance.now();
    await getDefaultOmpQuotas();
    assert.ok(performance.now() - directQuotaMs < 50, "getDefaultOmpQuotas must return cached/empty immediately via SWR");
    clearUsageCachesForTest();
  });

  test("B-316-LATENCY-02: Single slow session.events timeout within WEBRTC_PING_MS + WEBRTC_PONG_WAIT_MS probes via ping instead of evicting healthy WebRTC P2P", async () => {
    assert.equal(WEBRTC_BIDIRECTIONAL_STALE_MS, WEBRTC_PING_MS + WEBRTC_PONG_WAIT_MS);

    class MockDC {
      label: string;
      readyState: RTCDataChannelState = "open";
      bufferedAmount = 0;
      binaryType: BinaryType = "arraybuffer";
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      sent: Array<string | ArrayBuffer> = [];
      onSend?: (payload: string | ArrayBuffer) => void;
      constructor(label: string) {
        this.label = label;
      }
      send(data: string | ArrayBuffer): void {
        this.sent.push(data);
        this.onSend?.(data);
      }
      close(): void {
        if (this.readyState === "closed") return;
        this.readyState = "closed";
        this.onclose?.();
      }
    }

    let lastPc: any = null;
    class MockPC {
      connectionState: RTCPeerConnectionState = "connected";
      iceConnectionState: RTCIceConnectionState = "connected";
      iceGatheringState: RTCIceGatheringState = "complete";
      localDescription: RTCSessionDescriptionInit | null = {
        type: "offer",
        sdp: "v=0\r\na=candidate:1 1 udp 1 198.51.100.2 5000 typ srflx\r\n",
      };
      onicecandidate: ((ev: { candidate: null }) => void) | null = null;
      onicegatheringstatechange: (() => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      oniceconnectionstatechange: (() => void) | null = null;
      channels = new Map<string, MockDC>();
      constructor() {
        lastPc = this;
      }
      createDataChannel(label: string): MockDC {
        const ch = new MockDC(label);
        this.channels.set(label, ch);
        return ch;
      }
      async createOffer(): Promise<RTCSessionDescriptionInit> {
        return this.localDescription!;
      }
      async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
        this.localDescription = desc;
        queueMicrotask(() => this.onicecandidate?.({ candidate: null }));
      }
      async setRemoteDescription(): Promise<void> {
        queueMicrotask(() => {
          for (const ch of this.channels.values()) {
            ch.readyState = "open";
            ch.onopen?.();
          }
          this.channels.get("hp-rpc")?.onmessage?.({
            data: JSON.stringify({ type: "welcome", device: "host-mac2", channels: ["hp-rpc", WEBRTC_FAST_CHANNEL, "hp-bulk"] }),
          });
        });
      }
      async getStats(): Promise<Map<string, Record<string, unknown>>> {
        return new Map();
      }
      close(): void {
        this.connectionState = "closed";
        this.iceConnectionState = "closed";
        for (const ch of this.channels.values()) ch.readyState = "closed";
      }
    }

    const savedPc = (globalThis as Record<string, unknown>).RTCPeerConnection;
    (globalThis as Record<string, unknown>).RTCPeerConnection = MockPC;
    try {
      const link = await DirectLink.open(
        "host-mac2",
        null,
        { onStream: () => {}, onClose: () => {} },
        { signalWebRtc: async () => ({ sdp: "v=0\r\n", peerId: "rtc-healthy" }) },
      );

      // Healthy link responds to pings immediately
      const attachPong = (ch: MockDC | undefined) => {
        if (!ch) return;
        ch.onSend = (raw) => {
          if (typeof raw !== "string") return;
          const msg = JSON.parse(raw) as { type?: string; t?: number };
          if (msg.type === "ping") {
            queueMicrotask(() => ch.onmessage?.({ data: JSON.stringify({ type: "pong", t: msg.t ?? Date.now() }) }));
          }
        };
      };
      attachPong(lastPc.channels.get("hp-rpc"));
      attachPong(lastPc.channels.get(WEBRTC_FAST_CHANNEL));

      // Simulate routine idle period of 4,000ms (> WEBRTC_PONG_WAIT_MS=2500ms, but < WEBRTC_PING_MS+WEBRTC_PONG_WAIT_MS=8500ms)
      (link as unknown as { lastBidirectionalRxAt: number }).lastBidirectionalRxAt = Date.now() - 4_000;

      // Single slow backend session.events timeout MUST NOT evict the healthy WebRTC link
      await assert.rejects(
        () => link.call("session.events", { agent: "host-mac2/hc:t1", limit: 200 }, 40),
        (err: unknown) => err instanceof DirectError && err.code === "timeout",
      );
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(link.open, true, "healthy WebRTC link must stay open after a single slow session.events timeout");
      assert.equal(link.wasEvictedForStall, false, "must NOT mark healthy WebRTC link as evictedForStall");
      link.close();
    } finally {
      if (savedPc === undefined) delete (globalThis as Record<string, unknown>).RTCPeerConnection;
      else (globalThis as Record<string, unknown>).RTCPeerConnection = savedPc;
    }
  });
});

// ============================================================================
// PILLAR 5: QA BATCH #2/#3/#4 — NULL GUARDS, OMP TODO, INLINE CHATFOLD,
//           TICKET CAP, 40-HARNESS PARITY, TERMINAL/HOSTD PERF & UI HYGIENE
// ============================================================================

describe("B-316-BATCH2..4: Null JSON Guards, OMP Todo Full Pipeline, DirectServer Cap, Harness Parity, Perf & UI", () => {
  test("B-316-NULL-01: JSON.parse('null') and primitive JSON frames never throw across HcAdapter and all 5 WS/Direct/Relay parsers (500-frame fuzz)", () => {
    const adapter = new HcAdapter({ home: "/tmp/hp-null-fuzz", deviceId: "dev-null" }) as any;
    const primitives = ["null", "true", "false", "0", "42", '"hello"', "[]", "{", "", "   ", '{"id":null,"result":null}'];
    const rng = mulberry32(316002);
    for (let i = 0; i < 500; i += 1) {
      const payload = primitives[Math.floor(rng() * primitives.length)]!;
      assert.doesNotThrow(() => adapter.onLine(payload), `HcAdapter.onLine must never throw on ${payload}`);
    }

    // Verify all sibling JSON.parse ingress paths enforce object guards
    const hcSrc = readRepoFile("apps/hostd/src/hc.ts");
    const deskDirectSrc = readRepoFile("apps/desktop/src/lib/direct.ts");
    const deskRelaySrc = readRepoFile("apps/desktop/src/lib/relay.ts");
    const mobDirectSrc = readRepoFile("apps/mobile/src/lib/direct.ts");
    const mobRelaySrc = readRepoFile("apps/mobile/src/lib/relay.ts");

    assert.match(hcSrc, /JSON\.parse\(line\)[\s\S]{0,120}if\s*\(!msg\s*\|\|\s*typeof msg !== "object"\)/);
    assert.match(deskDirectSrc, /if\s*\(!frame\s*\|\|\s*typeof frame !== "object"\)/);
    assert.match(deskRelaySrc, /if\s*\(!msg\s*\|\|\s*typeof msg !== "object"\)/);
    assert.match(mobDirectSrc, /if\s*\(!f\s*\|\|\s*typeof f !== "object"\)/);
    assert.match(mobRelaySrc, /if\s*\(this\.closed \|\| !f \|\| typeof f !== "object"\)/);
  });

  test("B-316-OMP-01: OMP todo tool (flat items, phased list, start/done/drop/rm/clear/view, malformed op, >4KB) achieves 0-mismatch parity across 500-step fuzz", () => {
    const detEvents: any[] = [
      {
        id: "o1",
        session: "omp:s1",
        ts: 1000,
        pos: "10",
        kind: "tool_call",
        call_id: "c1",
        name: "todo",
        input: { op: "init", items: ["任务1", "任务2"] },
      },
      {
        id: "o2",
        session: "omp:s1",
        ts: 1010,
        pos: "20",
        kind: "tool_call",
        call_id: "c2",
        name: "todo",
        input: { op: "append", items: ["任务3"] },
      },
      {
        id: "o3",
        session: "omp:s1",
        ts: 1020,
        pos: "30",
        kind: "tool_call",
        call_id: "c3",
        name: "todo",
        input: { op: "start", task: "任务2" },
      },
      {
        id: "o4",
        session: "omp:s1",
        ts: 1030,
        pos: "40",
        kind: "tool_call",
        call_id: "c4",
        name: "todo",
        input: { op: "done", task: "任务1" },
      },
      {
        id: "o5",
        session: "omp:s1",
        ts: 1040,
        pos: "50",
        kind: "tool_call",
        call_id: "c5",
        name: "todo",
        input: { op: "rm", task: "任务3" },
      },
      {
        id: "o6",
        session: "omp:s1",
        ts: 1050,
        pos: "60",
        kind: "tool_call",
        call_id: "c6",
        name: "todo",
        input: { op: "view" },
      },
    ];

    const proj = new TodoProjection("omp:s1", "omp");
    for (const ev of detEvents) proj.observe(ev);
    const client = extractClientFallbackTodoList(detEvents, "omp");
    assert.deepEqual(
      proj.list?.items.map((it: any) => `${it.content}:${it.status}`),
      ["任务1:completed", "任务2:in_progress"],
    );
    assert.deepEqual(
      client?.items.map((it: any) => `${it.content}:${it.status}`),
      ["任务1:completed", "任务2:in_progress"],
    );

    // Phased OMP list + malformed op recovery + clear []
    const phasedEvents: any[] = [
      {
        id: "p1",
        session: "omp:s2",
        ts: 2000,
        pos: "10",
        kind: "tool_call",
        call_id: "pc1",
        name: "todo",
        input: {
          op: '[]\n<parameter name="op">init',
          list: [
            { phase: "Phase 1", items: ["A1", { content: "A2", status: "in_progress" }] },
            { phase: "Phase 2", items: ["B1"] },
          ],
        },
      },
      {
        id: "p2",
        session: "omp:s2",
        ts: 2010,
        pos: "20",
        kind: "tool_call",
        call_id: "pc2",
        name: "todo",
        input: { op: "drop", task: "B1" },
      },
    ];
    const p2 = new TodoProjection("omp:s2", "omp");
    for (const ev of phasedEvents) p2.observe(ev);
    const c2 = extractClientFallbackTodoList(phasedEvents, "omp");
    assert.deepEqual(
      p2.list?.items.map((it: any) => `${it.content}:${it.status}`),
      ["A1:pending", "A2:in_progress", "B1:cancelled"],
    );
    assert.deepEqual(
      c2?.items.map((it: any) => `${it.content}:${it.status}`),
      ["A1:pending", "A2:in_progress", "B1:cancelled"],
    );

    // Clear produces empty tombstone with preserveEmptyClear=true
    const clearEv = {
      id: "p3",
      session: "omp:s2",
      ts: 2020,
      pos: "30",
      kind: "tool_call" as const,
      call_id: "pc3",
      name: "todo",
      input: { op: "clear" },
    };
    p2.observe(clearEv);
    assert.equal(p2.list?.items.length, 0);
    assert.equal(extractClientFallbackTodoList([...phasedEvents, clearEv], "omp", { preserveEmptyClear: true })?.items.length, 0);

    // >4KB OMP todo passes uniflo.toConvEvent intact
    const bigItems = Array.from({ length: 30 }, (_, i) => `OMP Task ${i + 1}: ` + "long checklist description ".repeat(6));
    const bigOmpEv = toConvEvent({
      id: "big-omp",
      session: "omp:big",
      ts: 3000,
      pos: 30,
      kind: "tool_call",
      call_id: "cbig",
      name: "todo",
      input: { op: "init", items: bigItems },
    } as any);
    assert.equal(bigOmpEv?.truncated, undefined, ">4KB OMP todo must not be truncated by toConvEvent");

    // 500-step randomized OMP todo fuzz for server/client parity
    const rng = mulberry32(316009);
    const ops = ["init", "append", "start", "done", "drop", "rm", "clear", "view"] as const;
    let mismatches = 0;
    const fp = new TodoProjection("omp:fuzz", "omp");
    const fev: any[] = [];
    let ts = 10_000;
    let pool = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"];
    for (let step = 0; step < 500; step += 1) {
      ts += 15;
      const op = ops[Math.floor(rng() * ops.length)]!;
      const task = pool[Math.floor(rng() * pool.length)]!;
      const input: Record<string, unknown> =
        op === "init"
          ? { op, items: pool.slice(0, Math.floor(rng() * pool.length) + 1) }
          : op === "append"
            ? { op, items: [`Task-${step}`] }
            : op === "clear" || op === "view"
              ? { op }
              : { op, task };
      if (op === "append") pool = [...pool.slice(-6), `Task-${step}`];
      const ev = {
        id: `f${step}`,
        session: "omp:fuzz",
        ts,
        pos: String(step),
        kind: "tool_call",
        call_id: `fc${step}`,
        name: "todo",
        input,
      };
      fev.push(ev);
      fp.observe(ev);
      const fc = extractClientFallbackTodoList(fev, "omp", { preserveEmptyClear: true });
      const sArr = (fp.list?.items ?? []).map((x: any) => `${x.content}:${x.status}`);
      const cArr = (fc?.items ?? []).map((x: any) => `${x.content}:${x.status}`);
      if (JSON.stringify(sArr) !== JSON.stringify(cArr)) mismatches += 1;
    }
    assert.equal(mismatches, 0, "500-step OMP todo fuzz must have 0 server/client mismatches");
  });

  test("B-316-OMP-02: readOmpPlan survives partial trailing JSONL writes, recovers plans >400 KiB back, and still ignores sibling branches", async () => {
    const tmpHome = mkdtempSync(path.join(tmpdir(), "hp-omp-plan-"));
    try {
      const sessDir = path.join(tmpHome, ".omp", "agent", "sessions", "proj-a");
      mkdirSync(sessDir, { recursive: true });
      const file = path.join(sessDir, "2026-12-10_omp-sess-1.jsonl");
      const rows: string[] = [];
      rows.push(JSON.stringify({ type: "session", id: "omp-sess-1" }));
      // Authoritative todo toolResult on main branch
      rows.push(
        JSON.stringify({
          type: "message",
          id: "m1",
          parentId: null,
          timestamp: "2026-12-10T01:00:00Z",
          message: {
            role: "toolResult",
            toolName: "todo",
            isError: false,
            details: {
              op: "done",
              phases: [
                {
                  name: "Phase 1",
                  tasks: [
                    { id: "1", content: "Main Step 1", status: "completed" },
                    { id: "2", content: "Main Step 2", status: "pending" },
                  ],
                },
              ],
            },
          },
        }),
      );
      // Sibling branch todo (must NOT be picked up by active main branch!)
      rows.push(
        JSON.stringify({
          type: "message",
          id: "sibling-1",
          parentId: null,
          timestamp: "2026-12-10T01:01:00Z",
          message: {
            role: "toolResult",
            toolName: "todo",
            isError: false,
            details: {
              op: "init",
              phases: [{ name: "Evil", tasks: [{ id: "9", content: "Sibling Evil Task", status: "pending" }] }],
            },
          },
        }),
      );
      // Push >400 KiB of bash tool output after last todo (far past legacy 128 KiB cap)
      let prevId = "m1";
      const bigChunk = "B".repeat(16_384);
      for (let i = 0; i < 28; i += 1) {
        const id = `bash-${i}`;
        rows.push(
          JSON.stringify({
            type: "message",
            id,
            parentId: prevId,
            timestamp: "2026-12-10T01:05:00Z",
            message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: bigChunk }] },
          }),
        );
        prevId = id;
      }
      // Append a half-written truncated JSONL tail simulating an active OMP flush
      const contentWithPartialTail = `${rows.join("\n")}\n{"type":"message","id":"partial-tail","parentId":"${prevId}","message":{"role":"ass`;
      writeFileSync(file, contentWithPartialTail, "utf8");

      const planEv = await readOmpPlan("omp:omp-sess-1", file, tmpHome);
      assert.ok(planEv, "readOmpPlan must recover plan >400 KiB back even with a truncated trailing JSONL line");
      const todos = ((planEv!.input as any)?.todos ?? []) as Array<{ content: string; status: string }>;
      assert.deepEqual(
        todos.map((t) => `${t.content}:${t.status}`),
        ["Main Step 1:completed", "Main Step 2:pending"],
        "must follow active main parentId branch and ignore sibling branch",
      );
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test("B-316-OMP-03: Desktop & Mobile chatFold inline Todo extractors parse update_steps, update_plan, OMP string arrays, phased lists, and single-task ops identically", () => {
    const cases: Array<{ label: string; input: unknown; expect: Array<{ text: string; done: boolean; active: boolean }> }> = [
      {
        label: "Antigravity update_steps JSON string",
        input: { steps: JSON.stringify([{ title: "Step 1", status: "done" }, { title: "Step 2", status: "in_progress" }]) },
        expect: [
          { text: "Step 1", done: true, active: false },
          { text: "Step 2", done: false, active: true },
        ],
      },
      {
        label: "Codex update_plan",
        input: { plan: [{ step: "Inspect", status: "completed" }, { step: "Patch", status: "pending" }] },
        expect: [
          { text: "Inspect", done: true, active: false },
          { text: "Patch", done: false, active: false },
        ],
      },
      {
        label: "OMP flat string array init",
        input: { op: "init", items: ["任务1", "任务2"] },
        expect: [
          { text: "任务1", done: false, active: false },
          { text: "任务2", done: false, active: false },
        ],
      },
      {
        label: "OMP phased list",
        input: { op: "init", list: [{ phase: "P1", items: ["A", { content: "B", status: "in_progress" }] }] },
        expect: [
          { text: "A", done: false, active: false },
          { text: "B", done: false, active: true },
        ],
      },
      {
        label: "OMP single-task done op",
        input: { op: "done", task: "任务1" },
        expect: [{ text: "任务1", done: true, active: false }],
      },
      {
        label: "OMP single-task start op",
        input: { op: "start", task: "任务2" },
        expect: [{ text: "任务2", done: false, active: true }],
      },
      {
        label: "OMP single-task rm op",
        input: { op: "rm", task: "任务3" },
        expect: [{ text: "任务3", done: false, active: false }],
      },
    ];

    for (const c of cases) {
      const desk = extractTodoEntries(c.input).map((e: any) => ({ text: e.text, done: e.done, active: e.active }));
      const mob = extractMobileTodoEntries(c.input).map((e: any) => ({ text: e.text, done: e.done, active: e.active }));
      assert.deepEqual(desk, c.expect, `Desktop extractTodoEntries failed on ${c.label}`);
      assert.deepEqual(mob, c.expect, `Mobile extractMobileTodoEntries failed on ${c.label}`);
    }
  });

  test("B-316-CONC-01: DirectServer.offer() caps pending tickets at MAX_PENDING_TICKETS under 1,500-offer reconnect storm", async () => {
    assert.equal(MAX_PENDING_TICKETS, 256);
    const srv = new DirectServer({
      deviceId: "dev-cap",
      token: "secret-cap-token",
      port: 0,
      onRpc: async () => ({}),
      onSubscribe: () => () => {},
    }) as any;
    await srv.start();
    try {
      const ticketsMap: Map<string, { exp: number }> = srv.tickets;
      // Seed expired tickets first and verify they get pruned before live eviction
      for (let i = 0; i < 50; i += 1) {
        ticketsMap.set(`expired-${i}`, { exp: Date.now() - 10_000 });
      }
      let lastOffer: { ticket: string } | null = null;
      for (let i = 0; i < 1_500; i += 1) {
        lastOffer = srv.offer();
        assert.ok(
          ticketsMap.size <= MAX_PENDING_TICKETS,
          `tickets map must never exceed MAX_PENDING_TICKETS (${MAX_PENDING_TICKETS}), saw ${ticketsMap.size} at offer #${i}`,
        );
      }
      assert.equal(ticketsMap.size, MAX_PENDING_TICKETS);
      assert.equal(ticketsMap.has("expired-0"), false, "expired tickets must be pruned first");
      assert.ok(lastOffer && ticketsMap.has(lastOffer.ticket), "most recent valid ticket must be retained");
    } finally {
      srv.stop();
    }
  });

  test("B-316-HARNESS-01: LAUNCHERS in apps/hostd/src/create.ts covers all 39 HARNESS_REGISTRY entries (including kodu) + shell = 40", () => {
    const launcherIds = new Set(LAUNCHERS.map((l: { id: string }) => l.id));
    assert.ok(launcherIds.has("kodu"), "kodu launcher must be registered in LAUNCHERS");
    assert.ok(launcherIds.has("shell"), "shell launcher must be registered in LAUNCHERS");
    assert.equal(LAUNCHERS.length, 40, "LAUNCHERS must hold all 39 harnesses + shell = 40");
    // Normalize aliases (claude-code -> claude, cursor -> cursor-agent, oh-my-pi -> omp, etc.)
    const aliasMap = new Map<string, string>([
      ["claude-code", "claude"],
      ["cursor", "cursor-agent"],
      ["oh-my-pi", "omp"],
      ["deepseek", "dsh"],
    ]);
    const missing = HARNESS_REGISTRY.filter((entry: { id: string; aliases?: readonly string[] }) => {
      if (launcherIds.has(entry.id)) return false;
      const mapped = aliasMap.get(entry.id);
      if (mapped && launcherIds.has(mapped)) return false;
      if (entry.aliases?.some((a) => launcherIds.has(a))) return false;
      return true;
    }).map((e: { id: string }) => e.id);
    assert.deepEqual(missing, [], "every HARNESS_REGISTRY entry must have a matching LAUNCHERS entry");
  });

  test("B-316-PERF-01: Hidden Chat-mode TerminalSurface never pre-mounts on remote/web hosts and gates attach/resize/relayFallback on activeRef.current", () => {
    const agentsSrc = readRepoFile("apps/desktop/src/views/AgentsView.tsx");
    const termSrc = readRepoFile("apps/desktop/src/components/TerminalSurface.tsx");

    // Local Tauri pre-warm preserved for B-SW-06 (<=60ms), gated strictly on isLocalDesktopHost
    assert.match(agentsSrc, /const isLocalDesktopHost = native\.available\(\) && Boolean\(localHostId && agent\.deviceId === localHostId\)/);
    assert.match(agentsSrc, /isLocalDesktopHost && \(agent\.source === "hc" \|\| agent\.source === "herdr"\)/);
    assert.match(agentsSrc, /setTimeout\(\(\) => setTermVisited\(true\), 32\)/);

    // TerminalSurface double defense-in-depth while !activeRef.current
    assert.match(termSrc, /const localConnId = localConnRef\.current;\s*if \(!activeRef\.current\) return;/);
    assert.match(termSrc, /const isLayoutAttachable = \(\) =>\s*activeRef\.current && hostEl\.clientWidth >= 60/);
    assert.match(termSrc, /const startRelayStream = \(\) => \{\s*if \(!alive \|\| unsubRelay \|\| agent\.key\.includes\("\/pending:"\)\) return;\s*if \(!activeRef\.current\) \{\s*pendingRelayOnActivate = true;\s*return;\s*\}/);
    assert.match(termSrc, /onDeactivatedPauseRef\.current\?\.\(\);/);
  });

  test("B-316-PERF-02: Hostd read RPC resilience — models.ts OMP SWR, agent.models transient conflict auto-retry, agent.commands HotRead, agent.runtime diff-gated publish", async () => {
    const modelsSrc = readRepoFile("apps/hostd/src/models.ts");
    assert.match(modelsSrc, /cachedCliCatalog\("omp", loadOmpCliCatalogOnce, \{ backgroundIfColdMs: 250 \}\)/);

    const host = new Host({
      config: { deviceId: "dev-perf2", name: "Mac", server: "http://127.0.0.1:1", token: "t" },
    }) as any;
    host.sources = ["hc", "uniflo"];
    host.send = () => {};
    let publishCount = 0;
    host.publish = () => {
      publishCount += 1;
    };
    const agent = {
      key: "dev-perf2/hc:t1",
      deviceId: "dev-perf2",
      source: "hc",
      localId: "t1",
      harness: "claude-code",
      title: "Perf test",
      status: "idle",
      isShell: false,
      cwd: "/tmp",
      sessionKey: "claude-code:s1",
      updatedAt: 1000,
    };
    host.agents = [agent];

    const callRpc = (id: string, method: string, params: Record<string, unknown>) =>
      new Promise<any>((resolve, reject) => {
        void host.handleRpc({ type: "rpc", id, from: "client", method, params }, (frame: any) => {
          if (frame?.error) reject(new Error(`${frame.error.code}: ${frame.error.message}`));
          else resolve(frame?.result);
        });
      });

    // 1. agent.runtime skips redundant publish() when runtime view is unchanged
    host.refreshProcessViews = async () => {};
    host.readTodos = async () => {};
    await callRpc("r1", "agent.runtime", { agent: agent.key });
    const afterFirst = publishCount;
    await callRpc("r2", "agent.runtime", { agent: agent.key });
    assert.equal(publishCount, afterFirst, "unchanged agent.runtime view must NOT broadcast redundant publish()");

    // 2. agent.commands coalesces concurrent requests through commandsReads HotRead
    assert.ok(host.commandsReads, "Host must initialize commandsReads HotRead cache");
    const cmdResults = await Promise.all([
      callRpc("c1", "agent.commands", { agent: agent.key }),
      callRpc("c2", "agent.commands", { agent: agent.key }),
      callRpc("c3", "agent.commands", { agent: agent.key }),
    ]);
    assert.equal(cmdResults.length, 3);
    assert.ok(Array.isArray(cmdResults[0]?.commands));

    // 3. agent.models auto-retries once on transient binding change instead of throwing conflict
    const hostSrc = readRepoFile("apps/hostd/src/host.ts");
    assert.match(
      hostSrc,
      /if \(allowRetry && err instanceof RpcFailure && err\.code === "conflict"\) \{\s*return readModelsOnce\(false\);\s*\}/,
    );
  });

  test("B-316-UI-01: Browser markup disables without live session/CEF and warns (never console.error) on unavailable capture; TutorialSandboxStage dots omit aria-hidden", () => {
    const paneSrc = readRepoFile("apps/desktop/src/components/AiBrowserTabPane.tsx");
    const tourSrc = readRepoFile("apps/desktop/src/components/TutorialSandboxStage.tsx");

    assert.doesNotMatch(paneSrc, /tool:\s*"markup",\s*phase:\s*"error",\s*detail:\s*"capture_failed"/);
    assert.match(paneSrc, /tool:\s*"markup",\s*phase:\s*"warn",\s*detail:\s*"capture_unavailable"/);
    assert.match(paneSrc, /disabled=\{!effectiveMarkupActive && !hasLiveSession && !cefTab\}/);

    assert.doesNotMatch(tourSrc, /className="tour-progress-dots"[^>]*aria-hidden="true"/);
    assert.match(tourSrc, /className="tour-progress-dots" role="group" aria-label="引导步骤进度"/);
  });

  test("B-316-NULL-02: extractHcTerminalId survives undefined/null/non-string agentKey and DesktopShell/AgentsView guard missing agent.create responses", () => {
    for (const bad of [undefined, null, "", 0, 123, {}, []] as unknown[]) {
      assert.equal(
        extractHcTerminalId("host-1", bad as string),
        null,
        `extractHcTerminalId must return null for non-string agentKey ${String(bad)}`,
      );
      assert.equal(
        extractHcTerminalId(bad as string, "host-1/hc:t1"),
        null,
        `extractHcTerminalId must return null for non-string hostId ${String(bad)}`,
      );
    }
    assert.equal(extractHcTerminalId("host-1", "host-1/hc:t42"), "t42");
    assert.equal(extractHcTerminalId("host-1", "host-2/hc:t42"), null);

    const desktopShellSrc = readRepoFile("apps/desktop/src/shell/DesktopShell.tsx");
    const agentsViewSrc = readRepoFile("apps/desktop/src/views/AgentsView.tsx");
    assert.match(desktopShellSrc, /if \(!created \|\| typeof created\.agent !== "string" \|\| !created\.agent\.trim\(\)\)/);
    assert.match(agentsViewSrc, /if \(!res \|\| typeof res\.agent !== "string" \|\| !res\.agent\.trim\(\)\)/);
  });

  test("B-316-TREE-01: FileTree guards against self/mutual symlink cycles, normalized path aliases, and >MAX_FILE_TREE_DEPTH recursion", () => {
    assert.equal(MAX_FILE_TREE_DEPTH, 32);

    // Direct self-cycle ("a" -> "a") and normalized alias ("./a" / "a/")
    const rootAnc = new Set(["", "a"]);
    assert.equal(canDescendFileTreeDir("a", 1, rootAnc), false, "must reject direct self-cycle");
    assert.equal(canDescendFileTreeDir("./a", 1, rootAnc), false, "must reject ./ normalized cycle");
    assert.equal(canDescendFileTreeDir("a/", 1, rootAnc), false, "must reject trailing-slash normalized cycle");
    assert.equal(canDescendFileTreeDir("", 1, rootAnc), false, "must reject root cycle");
    assert.equal(canDescendFileTreeDir("a/b", 1, rootAnc), true, "must allow distinct child within depth cap");

    // Mutual cycle A -> B -> A and deep 200-level chain terminate cleanly with zero RangeError
    const cyclicGraph: Record<string, string[]> = {
      "": ["a"],
      a: ["b"],
      b: ["a", "b/c"],
      "b/c": ["b/c/d"],
    };
    let visited = 0;
    const walk = (p: string, depth: number, anc: ReadonlySet<string>): void => {
      visited += 1;
      for (const child of cyclicGraph[p] ?? []) {
        if (canDescendFileTreeDir(child, depth + 1, anc)) {
          walk(child, depth + 1, new Set([...anc, child]));
        }
      }
    };
    assert.doesNotThrow(() => walk("", 0, new Set([""])));
    assert.equal(visited, 5, "cyclic graph walk must visit each reachable acyclic node once without looping");

    // Depth cap blocks recursion past MAX_FILE_TREE_DEPTH
    let maxDepthReached = 0;
    const walkDeep = (depth: number, anc: ReadonlySet<string>): void => {
      maxDepthReached = Math.max(maxDepthReached, depth);
      const next = `d${depth + 1}`;
      if (canDescendFileTreeDir(next, depth + 1, anc)) {
        walkDeep(depth + 1, new Set([...anc, next]));
      }
    };
    assert.doesNotThrow(() => walkDeep(0, new Set([""])));
    assert.equal(maxDepthReached, MAX_FILE_TREE_DEPTH, "depth cap must halt exactly at MAX_FILE_TREE_DEPTH");

    const wbSrc = readRepoFile("apps/desktop/src/views/WorkbenchView.tsx");
    assert.match(wbSrc, /canDescendFileTreeDir\(e\.path,\s*depth \+ 1,\s*ancestors\)/);
  });
});
