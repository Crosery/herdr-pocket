import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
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
    if (specifier === "@tauri-apps/api/core") return { url: "herdr-b6:tauri-core", shortCircuit: true };
    if (specifier === "@tauri-apps/api/event") return { url: "herdr-b6:tauri-event", shortCircuit: true };
    if (specifier.startsWith("@tauri-apps/")) return { url: "herdr-b6:tauri-noop", shortCircuit: true };
    if (/\.(css|png|jpg|jpeg|webp|svg|woff2?)(?:\?.*)?$/i.test(specifier)) {
      return { url: "herdr-b6:asset", shortCircuit: true };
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
      !specifier.startsWith("herdr-b6:")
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
    if (url === "herdr-b6:asset") return { format: "module", shortCircuit: true, source: 'export default "";' };
    if (url === "herdr-b6:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          'export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); }',
      };
    }
    if (url === "herdr-b6:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function listen() { return () => {}; } export async function emit() {}",
      };
    }
    if (url === "herdr-b6:tauri-noop") {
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

const {
  SessionHints,
  extractSessionIdFromFdPath,
  isFdSupportedHarness,
  parseLsofFdOutput,
  resolveDarwinLsofBin,
} = await import(pathToFileURL(path.join(REPO_ROOT, "apps/hostd/src/sessionhint.ts")).href);
const { UnifloAdapter } = await import(pathToFileURL(path.join(REPO_ROOT, "apps/hostd/src/uniflo.ts")).href);
const { Host } = await import(pathToFileURL(path.join(REPO_ROOT, "apps/hostd/src/host.ts")).href);
const { createModifierHoldController, HOLD_DELAY_MS } = await import(
  pathToFileURL(path.join(REPO_ROOT, "apps/desktop/src/shell/useModifierHoldHints.ts")).href
);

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

const AGY_UUID_A = "f13c7d41-d025-4330-a64c-494f47f578f8";
const AGY_UUID_B = "8750f324-3bab-4802-92db-ed8e6bc808e0";
const AGY_UUID_SUB = "11111111-2222-4333-8444-555555555555";

// ============================================================================
// ISSUE 1: macOS + Linux ANTIGRAVITY FD SESSION BINDING (presence/<uuid>.lock)
// ============================================================================

describe("B-316-B6-FD-01..03: Antigravity presence.lock FD Parsing, Async Single-Flight macOS lsof & Retry Rebind", () => {
  test("B-316-B6-FD-01: extractSessionIdFromFdPath & parseLsofFdOutput parse antigravity presence.lock (prio 3) over conversations/*.db (prio 1) and reject brain/deleted/traversal/multi-DB", () => {
    assert.equal(isFdSupportedHarness("antigravity"), true);
    assert.equal(isFdSupportedHarness("agy"), true);
    if (process.platform === "darwin" && existsSync("/usr/sbin/lsof")) {
      assert.equal(
        resolveDarwinLsofBin(),
        "/usr/sbin/lsof",
        "macOS launchd PATH omits /usr/sbin; must resolve /usr/sbin/lsof directly",
      );
    }

    // Valid presence lock & conversations db variants
    assert.equal(
      extractSessionIdFromFdPath("antigravity", `/Users/dev/.gemini/antigravity-cli/presence/${AGY_UUID_A}.lock`),
      AGY_UUID_A,
    );
    assert.equal(
      extractSessionIdFromFdPath("agy", `~/.gemini/antigravity/presence/${AGY_UUID_B}.lock`),
      AGY_UUID_B,
    );
    assert.equal(
      extractSessionIdFromFdPath("antigravity", `/Users/dev/.gemini/antigravity-cli/conversations/${AGY_UUID_A}.db`),
      AGY_UUID_A,
    );
    assert.equal(
      extractSessionIdFromFdPath("antigravity", `/Users/dev/.gemini/antigravity-cli/conversations/${AGY_UUID_A}.db-wal`),
      AGY_UUID_A,
    );
    assert.equal(
      extractSessionIdFromFdPath("antigravity", `/Users/dev/.gemini/antigravity-cli/conversations/${AGY_UUID_A}.db-shm`),
      AGY_UUID_A,
    );

    // Reject brain/, deleted, traversal, non-UUID locks, subdirs, and cross-harness
    const badTargets = [
      `/Users/dev/.gemini/antigravity-cli/brain/${AGY_UUID_A}/scratch/file.txt`,
      `/Users/dev/.gemini/antigravity-cli/presence/${AGY_UUID_A}.lock (deleted)`,
      `/Users/dev/.gemini/antigravity-cli/presence/../presence/${AGY_UUID_A}.lock`,
      `/Users/dev/.gemini/antigravity-cli/presence/not-a-uuid.lock`,
      `/Users/dev/.gemini/antigravity-cli/presence/nested/${AGY_UUID_A}.lock`,
      `/Users/dev/.gemini/antigravity-cli/conversations/${AGY_UUID_A}.db.tmp`,
      `/Users/dev/.gemini/antigravity-cli/presence/${AGY_UUID_A}.lock\0`,
      `/Users/dev/.omp/run/session-owners/${AGY_UUID_A}.lock`,
    ];
    for (const target of badTargets) {
      assert.equal(
        extractSessionIdFromFdPath("antigravity", target),
        undefined,
        `antigravity must reject ${JSON.stringify(target)}`,
      );
    }
    assert.equal(
      extractSessionIdFromFdPath("omp", `/Users/dev/.gemini/antigravity-cli/presence/${AGY_UUID_A}.lock`),
      undefined,
      "omp must reject antigravity presence.lock",
    );

    // parseLsofFdOutput handles both `-Fn` and `-Ffn`
    const parsed = parseLsofFdOutput(
      [
        "p42057",
        `n/Users/dev/.gemini/antigravity-cli/conversations/${AGY_UUID_SUB}.db`,
        `n/Users/dev/.gemini/antigravity-cli/presence/${AGY_UUID_A}.lock`,
        "p70431",
        "f14",
        `n/Users/dev/.gemini/antigravity-cli/presence/${AGY_UUID_B}.lock`,
        "ftxt",
        "n/usr/lib/dyld",
      ].join("\n"),
    );
    assert.equal(parsed.get(42057)?.length, 2);
    assert.equal(parsed.get(70431)?.[0]?.fdNum, 14);
  });

  test("B-316-B6-FD-02: macOS async single-flight refreshDarwinFds binds concurrent same-cwd bare antigravity terminals (21-min delayed first prompt), keeps key() 0-/proc on cold darwin, and refuses ambiguous multi-DB without presence lock", async () => {
    let clock = 1_760_000_000_000;
    let procScans = 0;
    let lsofCalls = 0;
    let resolveLsof: ((out: string) => void) | null = null;

    const hints = new SessionHints("/Users/dev", {
      platform: "darwin",
      now: () => clock,
      darwinFdHitTtlMs: 15_000,
      darwinFdMissTtlMs: 2_500,
      readdirSync: () => {
        procScans += 1;
        return [];
      },
      runLsof: async (pids: number[]) => {
        lsofCalls += 1;
        if (resolveLsof) {
          return new Promise<string>((r) => {
            const cb = resolveLsof!;
            resolveLsof = null;
            cb(
              [
                `p42057`,
                `n/Users/dev/.gemini/antigravity-cli/conversations/${AGY_UUID_SUB}.db`,
                `n/Users/dev/.gemini/antigravity-cli/conversations/${AGY_UUID_A}.db`,
                `n/Users/dev/.gemini/antigravity-cli/presence/${AGY_UUID_A}.lock`,
                `p70431`,
                `n/Users/dev/.gemini/antigravity-cli/conversations/${AGY_UUID_B}.db`,
                `n/Users/dev/.gemini/antigravity-cli/presence/${AGY_UUID_B}.lock`,
                `p99999`,
                `n/Users/dev/.gemini/antigravity-cli/conversations/${AGY_UUID_A}.db`,
                `n/Users/dev/.gemini/antigravity-cli/conversations/${AGY_UUID_B}.db`,
              ].join("\n"),
            );
            r(
              [
                `p42057`,
                `n/Users/dev/.gemini/antigravity-cli/conversations/${AGY_UUID_SUB}.db`,
                `n/Users/dev/.gemini/antigravity-cli/conversations/${AGY_UUID_A}.db`,
                `n/Users/dev/.gemini/antigravity-cli/presence/${AGY_UUID_A}.lock`,
                `p70431`,
                `n/Users/dev/.gemini/antigravity-cli/conversations/${AGY_UUID_B}.db`,
                `n/Users/dev/.gemini/antigravity-cli/presence/${AGY_UUID_B}.lock`,
                `p99999`,
                `n/Users/dev/.gemini/antigravity-cli/conversations/${AGY_UUID_A}.db`,
                `n/Users/dev/.gemini/antigravity-cli/conversations/${AGY_UUID_B}.db`,
              ].join("\n"),
            );
          });
        }
        assert.ok(pids.length > 0);
        return [
          `p42057`,
          `n/Users/dev/.gemini/antigravity-cli/conversations/${AGY_UUID_SUB}.db`,
          `n/Users/dev/.gemini/antigravity-cli/conversations/${AGY_UUID_A}.db`,
          `n/Users/dev/.gemini/antigravity-cli/presence/${AGY_UUID_A}.lock`,
          `p70431`,
          `n/Users/dev/.gemini/antigravity-cli/conversations/${AGY_UUID_B}.db`,
          `n/Users/dev/.gemini/antigravity-cli/presence/${AGY_UUID_B}.lock`,
          `p99999`,
          `n/Users/dev/.gemini/antigravity-cli/conversations/${AGY_UUID_A}.db`,
          `n/Users/dev/.gemini/antigravity-cli/conversations/${AGY_UUID_B}.db`,
        ].join("\n");
      },
    });

    // Protected invariant: cold synchronous key() on darwin returns undefined & never scans /proc
    assert.equal(hints.key("antigravity", ["agy"], 70431), undefined);
    assert.equal(procScans, 0);

    // 20 concurrent calls coalesce into 1 single-flight lsof call
    const targets = [
      { pid: 42057, harness: "antigravity" },
      { pid: 70431, harness: "antigravity" },
      { pid: 99999, harness: "antigravity" },
    ];
    const results = await Promise.all(Array.from({ length: 20 }, () => hints.refreshDarwinFds(targets)));
    assert.equal(lsofCalls, 1, "20 concurrent refreshDarwinFds calls must coalesce into 1 lsof batch");
    assert.equal(results[0], true);
    assert.equal(procScans, 0);

    // Presence lock wins over subagent DB; multi-DB process without presence lock stays undefined
    assert.equal(hints.key("antigravity", ["agy"], 42057), `antigravity:${AGY_UUID_A}`);
    assert.equal(hints.key("antigravity", ["agy"], 70431), `antigravity:${AGY_UUID_B}`);
    assert.equal(
      hints.key("antigravity", ["agy"], 99999),
      undefined,
      "shared process with multiple conversations/*.db and no presence.lock must NOT guess",
    );

    // Within TTL, subsequent refreshDarwinFds is a 0-syscall no-op
    assert.equal(await hints.refreshDarwinFds(targets), false);
    assert.equal(lsofCalls, 1);

    // Even after TTL expires, SWR keeps returning the warm hint without transient unbind flicker
    clock += 20_000;
    assert.equal(hints.key("antigravity", ["agy"], 70431), `antigravity:${AGY_UUID_B}`);

    // Exact Batch #6 real-world Uniflo enrich scenario: t454 & t3qk in same cwd, 71s apart, t3qk first message 21 min later
    const cwd = "/Users/dev/work_file/herdr-pocket";
    const t454Born = clock - 60 * 60_000;
    const t3qkBorn = t454Born + 71_000;
    const s454Start = t454Born + 101_000;
    const s3qkStart = t3qkBorn + 21 * 60_000 + 29_000;

    const uniflo = new UnifloAdapter("http://127.0.0.1:1") as any;
    uniflo.sessions = [
      {
        key: `antigravity:${AGY_UUID_A}`,
        harness: "antigravity",
        cwd,
        title: "QA Session",
        status: "work",
        started_at: s454Start,
        updated_at: clock,
      },
      {
        key: `antigravity:${AGY_UUID_B}`,
        harness: "antigravity",
        cwd,
        title: "Dev Session",
        status: "idle",
        started_at: s3qkStart,
        updated_at: clock - 300_000,
      },
    ];
    const agents = [
      {
        key: "host/hc:t3qk",
        deviceId: "host",
        source: "hc" as const,
        localId: "t3qk",
        harness: "antigravity",
        title: "herdr · antigravity",
        cwd,
        status: "idle" as const,
        isShell: false,
        updatedAt: clock,
      },
      {
        key: "host/hc:t454",
        deviceId: "host",
        source: "hc" as const,
        localId: "t454",
        harness: "antigravity",
        title: "herdr · antigravity",
        cwd,
        status: "working" as const,
        isShell: false,
        updatedAt: clock,
      },
    ];
    const pids = new Map([
      ["host/hc:t3qk", 70431],
      ["host/hc:t454", 42057],
    ]);
    const hintMap = new Map<string, string>();
    for (const a of agents) {
      const h = hints.key("antigravity", ["agy"], pids.get(a.key), { agentKey: a.key });
      if (h) hintMap.set(a.key, h);
    }
    const created = new Map([
      ["host/hc:t3qk", t3qkBorn],
      ["host/hc:t454", t454Born],
    ]);
    const enriched = uniflo.enrich(agents, pids, hintMap, created);
    const byId = Object.fromEntries(enriched.map((a: any) => [a.localId, a.sessionKey]));
    assert.equal(byId.t3qk, `antigravity:${AGY_UUID_B}`);
    assert.equal(byId.t454, `antigravity:${AGY_UUID_A}`);
  });

  test("B-316-B6-FD-03: Host.sessionOf() retry triggers forced macOS FD lsof + Uniflo refresh and immediately binds an unbound antigravity agent", async () => {
    const cwd = "/Users/dev/work_file/herdr-pocket";
    let lsofRuns = 0;
    const host = new Host({
      config: { deviceId: "dev-b6", name: "Mac", server: "http://127.0.0.1:1", token: "t" },
    }) as any;
    host.sources = ["hc", "uniflo"];
    host.send = () => {};
    host.publish = () => {};
    host.sessionHints = new SessionHints("/Users/dev", {
      platform: "darwin",
      runLsof: async () => {
        lsofRuns += 1;
        return `p70431\nn/Users/dev/.gemini/antigravity-cli/presence/${AGY_UUID_B}.lock\n`;
      },
    });
    host.uniflo = new UnifloAdapter("http://127.0.0.1:1");
    host.uniflo.refresh = async () => {
      host.uniflo.sessions = [
        {
          key: `antigravity:${AGY_UUID_B}`,
          harness: "antigravity",
          cwd,
          title: "Dev Session",
          status: "idle",
          started_at: Date.now() - 1_200_000,
          updated_at: Date.now(),
        },
      ];
    };
    host.agents = [
      {
        key: "dev-b6/hc:t3qk",
        deviceId: "dev-b6",
        source: "hc",
        localId: "t3qk",
        harness: "antigravity",
        title: "herdr · antigravity",
        cwd,
        status: "idle",
        isShell: false,
        programPid: 70431,
        updatedAt: Date.now(),
      },
    ];

    const resolved = await host.sessionOf("dev-b6/hc:t3qk", undefined);
    assert.equal(lsofRuns, 1, "sessionOf retry must force an OS FD lsof probe");
    assert.equal(resolved, `antigravity:${AGY_UUID_B}`, "unbound agent must resolve immediately on first retry");
  });
});

// ============================================================================
// ISSUE 2: VOICE-PASTE PHANTOM / STUCK ⌘ HOLD HUD (3-LAYER DEFENSE)
// ============================================================================

describe("B-316-B6-HUD-01..03: Voice-Paste Modifier HUD Causal Lock, 2,000-Step Fuzz & macOS HID/Private Guards", () => {
  function makeHarness(opts?: { osMetaHeld?: boolean; isMac?: boolean }) {
    let osMetaHeld = opts?.osMetaHeld ?? false;
    let nextTimerId = 1;
    const timeouts = new Map<number, () => void>();
    const intervals = new Map<number, () => void>();
    const chordLog: Array<{ next: string | null; reason?: string }> = [];
    const ghostLog: Array<{ expected: string; source: string }> = [];

    const ctrl = createModifierHoldController({
      isMac: opts?.isMac ?? true,
      holdDelayMs: HOLD_DELAY_MS,
      hasOpenDialog: () => false,
      isWindowActive: () => true,
      nativeAvailable: () => true,
      queryOsModifiers: async () => ({
        supported: true,
        meta: osMetaHeld,
        ctrl: false,
        alt: false,
        shift: false,
      }),
      onChordChange: (next: string | null, reason?: string) => chordLog.push({ next, reason }),
      onGhostBlocked: (expected: string, _os: unknown, source: string) => ghostLog.push({ expected, source }),
      setTimeoutFn: (fn: () => void) => {
        const id = nextTimerId++;
        timeouts.set(id, fn);
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => {
        timeouts.delete(id as unknown as number);
      },
      setIntervalFn: (fn: () => void) => {
        const id = nextTimerId++;
        intervals.set(id, fn);
        return id as unknown as ReturnType<typeof setInterval>;
      },
      clearIntervalFn: (id: ReturnType<typeof setInterval>) => {
        intervals.delete(id as unknown as number);
      },
    });

    const fireTimers = async () => {
      for (const [id, fn] of [...timeouts.entries()]) {
        timeouts.delete(id);
        fn();
      }
      await new Promise((r) => setTimeout(r, 0));
    };

    const firePolls = async () => {
      for (const fn of [...intervals.values()]) fn();
      await new Promise((r) => setTimeout(r, 0));
    };

    return {
      ctrl,
      chordLog,
      ghostLog,
      timeouts,
      intervals,
      setOsMetaHeld(v: boolean) {
        osMetaHeld = v;
      },
      fireTimers,
      firePolls,
    };
  }

  test("B-316-B6-HUD-01: Chatterfly/WeType Cmd+V voice paste NEVER re-arms hold HUD on keyup('v'), repeat Meta, or compositionend; genuine physical ⌘ hold still works", async () => {
    const h = makeHarness({ osMetaHeld: true });

    // Exact Chatterfly synthetic Cmd+V sequence (even WITHOUT keyup(Meta) ever arriving!)
    h.ctrl.onKeyDown({ key: "Meta", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false });
    assert.equal(h.ctrl.getState().timerArmed, true);

    h.ctrl.onKeyDown({ key: "v", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false });
    assert.equal(h.ctrl.getState().chordConsumed, true);
    assert.equal(h.ctrl.getState().timerArmed, false);

    h.ctrl.onClipboard();
    h.ctrl.onImeOrInput();

    // Critical bug trigger: keyup("v", metaKey=true) MUST NOT re-arm timer!
    h.ctrl.onKeyUp({ key: "v", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false });
    assert.equal(h.ctrl.getState().timerArmed, false, "keyup('v', metaKey=true) must NEVER re-arm hold timer");
    assert.equal(h.ctrl.getState().activeChord, null);

    // Subsequent key-repeat Meta or Shift press while consumed must NOT re-arm!
    h.ctrl.onKeyDown({ key: "Meta", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, repeat: true });
    h.ctrl.onKeyDown({ key: "Shift", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true });
    assert.equal(h.ctrl.getState().timerArmed, false);

    await h.fireTimers();
    assert.equal(h.chordLog.length, 0, "voice paste must produce 0 HUD shows");

    // Genuine fresh non-repeat physical ⌘ press unlocks and shows HUD after HOLD_DELAY_MS
    h.ctrl.onKeyUp({ key: "Meta", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false });
    assert.equal(h.ctrl.getState().chordConsumed, false);

    h.ctrl.onKeyDown({ key: "Meta", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false });
    h.ctrl.onKeyDown({ key: "Shift", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true });
    await h.fireTimers();
    assert.equal(h.ctrl.getState().activeChord, "Mod");

    // Lifting sub-modifier Shift while HUD is already visible narrows cleanly without killing HUD
    h.ctrl.onKeyUp({ key: "Shift", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false });
    assert.equal(h.ctrl.getState().activeChord, "Mod");

    // OS HID poll releasing Meta immediately clears HUD (0 stuck state)
    h.setOsMetaHeld(false);
    await h.firePolls();
    assert.equal(h.ctrl.getState().activeChord, null);
    h.ctrl.dispose();
  });

  test("B-316-B6-HUD-02: 2,000-step adversarial voice-paste, shortcut, repeat, IME & physical-hold fuzz has 0 phantom HUD shows and 0 stuck HUDs", async () => {
    const rng = mulberry32(316006);
    const h = makeHarness({ osMetaHeld: false });
    let phantomShows = 0;
    let stuckAfterRelease = 0;

    for (let step = 0; step < 2_000; step += 1) {
      const roll = rng();
      if (roll < 0.35) {
        // Adversarial voice paste with OS session glitch (no Meta keyup!)
        h.setOsMetaHeld(false);
        h.ctrl.onKeyDown({ key: "Meta", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false });
        h.ctrl.onKeyDown({ key: "v", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false });
        if (rng() < 0.8) h.ctrl.onClipboard();
        if (rng() < 0.8) h.ctrl.onImeOrInput();
        h.ctrl.onKeyUp({ key: "v", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false });
        if (rng() < 0.5) {
          h.ctrl.onKeyDown({ key: "Meta", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, repeat: true });
        }
        await h.fireTimers();
        if (h.ctrl.getState().activeChord !== null) phantomShows += 1;
      } else if (roll < 0.6) {
        // Genuine shortcut like Cmd+K / Cmd+C while physically holding Meta (even if OS HID briefly true)
        h.setOsMetaHeld(true);
        h.ctrl.onKeyDown({ key: "Meta", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false });
        h.ctrl.onKeyDown({ key: "k", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false });
        h.ctrl.onKeyUp({ key: "k", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false });
        await h.fireTimers();
        if (h.ctrl.getState().activeChord !== null) phantomShows += 1;
        h.setOsMetaHeld(false);
        h.ctrl.onKeyUp({ key: "Meta", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false });
        if (h.ctrl.getState().activeChord !== null) stuckAfterRelease += 1;
      } else if (roll < 0.85) {
        // Genuine physical ⌘ hold -> show -> release (either via keyup or OS HID poll)
        h.setOsMetaHeld(true);
        h.ctrl.onKeyDown({ key: "Meta", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false });
        await h.fireTimers();
        h.setOsMetaHeld(false);
        if (rng() < 0.5) {
          h.ctrl.onKeyUp({ key: "Meta", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false });
        } else {
          await h.firePolls();
        }
        if (h.ctrl.getState().activeChord !== null) stuckAfterRelease += 1;
      } else {
        // Blur / pointerdown / compositionend reset
        h.ctrl.onImeOrInput();
        h.ctrl.onBlur();
        await h.fireTimers();
        if (h.ctrl.getState().activeChord !== null) stuckAfterRelease += 1;
      }
    }

    assert.equal(phantomShows, 0, "2,000-step fuzz must have 0 phantom HUD shows after voice paste or shortcuts");
    assert.equal(stuckAfterRelease, 0, "2,000-step fuzz must have 0 stuck HUD states after release/blur");
    h.ctrl.dispose();
  });

  test("B-316-B6-RUST-01: Rust commands.rs queries HID_SYSTEM_STATE (never COMBINED_SESSION_STATE), voice/insert.rs uses Private+Session+CGEventFlagNull, and useModifierHoldHints listens to compositionend", () => {
    const commandsSrc = readRepoFile("apps/desktop/src-tauri/src/commands.rs");
    const insertSrc = readRepoFile("apps/desktop/src-tauri/src/voice/insert.rs");
    const hintsSrc = readRepoFile("apps/desktop/src/shell/useModifierHoldHints.ts");

    const querySlice = commandsSrc.slice(
      commandsSrc.indexOf("pub fn query_os_modifiers"),
      commandsSrc.indexOf("pub fn query_os_modifiers") + 1_600,
    );
    assert.doesNotMatch(querySlice, /COMBINED_SESSION_STATE/);
    assert.match(querySlice, /CGEventSourceKeyState\(HID_SYSTEM_STATE,\s*k\)/);
    assert.match(querySlice, /CGEventSourceFlagsState\(HID_SYSTEM_STATE\)/);

    const macModStart = insertSrc.indexOf('#[cfg(target_os = "macos")]');
    const winModStart = insertSrc.indexOf("#[cfg(windows)]");
    const macInsertSlice = insertSrc.slice(macModStart, winModStart);
    assert.doesNotMatch(macInsertSlice, /CGEventSourceStateID::HIDSystemState/);
    assert.doesNotMatch(macInsertSlice, /CGEventTapLocation::HID/);
    assert.match(macInsertSlice, /CGEventSourceStateID::Private/);
    assert.match(macInsertSlice, /CGEventTapLocation::Session/);
    assert.match(
      macInsertSlice,
      /key\(KEY_V,\s*true,\s*CGEventFlags::CGEventFlagCommand\);\s*key\(KEY_V,\s*false,\s*CGEventFlags::CGEventFlagNull\);/,
    );

    assert.match(hintsSrc, /addEventListener\("compositionend",\s*onImeCancel,\s*true\)/);
    assert.match(hintsSrc, /removeEventListener\("compositionend",\s*onImeCancel,\s*true\)/);
  });
});
