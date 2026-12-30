import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BRIDGE_HEALTH_ENDPOINT,
  buildBrowserStandaloneRecoveryHint,
  checkActiveOtherBridgeHolder,
  claimOrYieldBridgeDiscoveryFile,
  createBridgeDiscoveryState,
  decorateBrowserStandaloneJson,
  enrichBrowserStandaloneError,
  formatBrowserNoSpaceError,
  formatBrowserStandaloneEphemeralWarning,
  probeLoopbackBridgeHolder,
  readBridgeDiscoveryFile,
  releaseBridgeDiscoveryFileIfOwned,
  writeBridgeDiscoveryFileAtomic,
} from "../src/bridgeDiscoveryFile.ts";
import {
  ensureResidentBrowserBridgeDiscovery,
  getBrowserStatus,
  isResidentBrowserBridgeRunning,
  startResidentBrowserBridge,
  stopResidentBrowserBridge,
} from "../src/browserPlugin.ts";
import {
  ensureResidentComputerUseBridgeDiscovery,
  isResidentComputerUseBridgeRunning,
  startResidentComputerUseBridge,
  stopResidentComputerUseBridge,
} from "../src/computerUsePlugin.ts";
import type { AiBrowserEngine } from "../src/aiBrowserEngine.ts";
import type { ComputerUseEngine } from "../src/computerUseEngine.ts";

const CLI_PATH = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const BROWSER_PLUGIN_URL = new URL("../src/browserPlugin.ts", import.meta.url).href;
const CU_PLUGIN_URL = new URL("../src/computerUsePlugin.ts", import.meta.url).href;

function makeIsolatedEnv(baseDir: string, extra?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: baseDir,
    HERDR_POCKET_HOME: baseDir,
    XDG_CONFIG_HOME: baseDir,
    TMPDIR: baseDir,
  };
  delete env.NODE_TEST_CONTEXT;
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  return env;
}

function runNodeScript(
  code: string,
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function runCliSubprocess(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

const stubBrowserEngine = {
  getStatus: async () => ({
    enabled: true,
    backend: "cdp" as const,
    resident: true,
    platform: process.platform,
    spaces: [],
  }),
} as unknown as AiBrowserEngine;

const stubCuEngine = {
  getStatus: async () => ({
    enabled: true,
    installed: true,
    platform: process.platform,
    sessions: [],
  }),
} as unknown as ComputerUseEngine;

describe("t077: Bridge Discovery File Ownership, Live-Holder Protection, Self-Heal & CLI Fallback", () => {
  test("Cross-process live-holder protection: NODE_TEST_CONTEXT peer in same HOME never overwrites or deletes resident discovery files", async (t) => {
    const isolatedHome = mkdtempSync(join(tmpdir(), "hp-t077-bridge-shared-"));
    t.after(async () => {
      await stopResidentBrowserBridge();
      await stopResidentComputerUseBridge();
      rmSync(isolatedHome, { recursive: true, force: true });
    });

    const browserPath = join(isolatedHome, "hostd-browser.json");
    const cuPath = join(isolatedHome, "hostd-cu.json");

    // 1. Resident hostd starts both bridges in isolatedHome and claims discovery ownership.
    const residentBrowser = await startResidentBrowserBridge(stubBrowserEngine, {
      bridgePath: browserPath,
      enabledOverride: true,
    });
    const residentCu = await startResidentComputerUseBridge(stubCuEngine, {
      bridgePath: cuPath,
      enabledOverride: true,
    });
    assert.equal(residentBrowser.ownsDiscoveryFile, true);
    assert.equal(residentCu.ownsDiscoveryFile, true);

    const browserBefore = readBridgeDiscoveryFile(browserPath);
    const cuBefore = readBridgeDiscoveryFile(cuPath);
    assert.ok(browserBefore && browserBefore.pid === process.pid && browserBefore.instanceId && browserBefore.startedAt);
    assert.ok(cuBefore && cuBefore.pid === process.pid && cuBefore.instanceId && cuBefore.startedAt);

    // 2. Spawn a second child process with NODE_TEST_CONTEXT=child-v8 pointing at the EXACT SAME bridge paths.
    const childCode = `
      import { startResidentBrowserBridge, stopResidentBrowserBridge } from ${JSON.stringify(BROWSER_PLUGIN_URL)};
      import { startResidentComputerUseBridge, stopResidentComputerUseBridge } from ${JSON.stringify(CU_PLUGIN_URL)};
      const bEng = { getStatus: async () => ({ enabled: true, backend: "cdp", resident: true, platform: process.platform, spaces: [] }) };
      const cEng = { getStatus: async () => ({ enabled: true, installed: true, platform: process.platform, sessions: [] }) };
      const bRes = await startResidentBrowserBridge(bEng, { bridgePath: ${JSON.stringify(browserPath)}, enabledOverride: true });
      const cRes = await startResidentComputerUseBridge(cEng, { bridgePath: ${JSON.stringify(cuPath)}, enabledOverride: true });
      await stopResidentBrowserBridge();
      await stopResidentComputerUseBridge();
      console.log(JSON.stringify({ browserOwns: bRes.ownsDiscoveryFile, cuOwns: cRes.ownsDiscoveryFile }));
    `;
    const childRes = await runNodeScript(
      childCode,
      makeIsolatedEnv(isolatedHome, { NODE_TEST_CONTEXT: "child-v8" }),
    );
    assert.equal(childRes.status, 0, `child failed: ${childRes.stderr}`);
    const parsed = JSON.parse(childRes.stdout.trim()) as { browserOwns: boolean; cuOwns: boolean };
    assert.equal(parsed.browserOwns, false, "peer test process must NOT claim live resident browser discovery file");
    assert.equal(parsed.cuOwns, false, "peer test process must NOT claim live resident CU discovery file");

    // 3. Both resident discovery files remain intact with original resident PID, port, token, and instanceId!
    assert.equal(existsSync(browserPath), true, "hostd-browser.json must survive peer stop()");
    assert.equal(existsSync(cuPath), true, "hostd-cu.json must survive peer stop()");
    assert.deepEqual(readBridgeDiscoveryFile(browserPath), browserBefore);
    assert.deepEqual(readBridgeDiscoveryFile(cuPath), cuBefore);

    // 4. CLI status still sees resident=true through the intact resident bridge!
    const status = await getBrowserStatus({
      bridgePath: browserPath,
      enabledOverride: true,
      hasChromium: async () => true,
    });
    assert.equal(status.resident, true);

    // 5. Resident's own stop() cleanly removes its owned discovery files.
    await stopResidentBrowserBridge();
    await stopResidentComputerUseBridge();
    assert.equal(existsSync(browserPath), false);
    assert.equal(existsSync(cuPath), false);
  });

  test("External deletion self-heal: re-entrant start() and ensure*Discovery() restore missing files without spawning duplicate servers", async (t) => {
    const isolatedHome = mkdtempSync(join(tmpdir(), "hp-t077-bridge-heal-"));
    t.after(async () => {
      await stopResidentBrowserBridge();
      await stopResidentComputerUseBridge();
      rmSync(isolatedHome, { recursive: true, force: true });
    });

    const browserPath = join(isolatedHome, "hostd-browser.json");
    const cuPath = join(isolatedHome, "hostd-cu.json");

    const b1 = await startResidentBrowserBridge(stubBrowserEngine, {
      bridgePath: browserPath,
      enabledOverride: true,
    });
    const c1 = await startResidentComputerUseBridge(stubCuEngine, {
      bridgePath: cuPath,
      enabledOverride: true,
    });
    const origBrowser = readBridgeDiscoveryFile(browserPath)!;
    const origCu = readBridgeDiscoveryFile(cuPath)!;
    assert.equal(isResidentBrowserBridgeRunning(), true);
    assert.equal(isResidentComputerUseBridgeRunning(), true);

    // Simulate external deletion of BOTH discovery files while servers keep listening.
    unlinkSync(browserPath);
    unlinkSync(cuPath);
    assert.equal(existsSync(browserPath), false);
    assert.equal(existsSync(cuPath), false);

    // Running checks detect missing owned discovery files so host.ts / listen.mjs trigger recovery.
    assert.equal(isResidentBrowserBridgeRunning(), false);
    assert.equal(isResidentComputerUseBridgeRunning(), false);

    // Re-entrant start() MUST reuse the exact same port & token and atomically restore both files!
    const b2 = await startResidentBrowserBridge(stubBrowserEngine, {
      bridgePath: browserPath,
      enabledOverride: true,
    });
    const c2 = await startResidentComputerUseBridge(stubCuEngine, {
      bridgePath: cuPath,
      enabledOverride: true,
    });
    assert.equal(b2.port, b1.port, "re-entrant browser start() must reuse existing server port");
    assert.equal(c2.port, c1.port, "re-entrant CU start() must reuse existing server port");
    assert.equal(c2.token, c1.token, "re-entrant CU start() must preserve existing Bearer token");
    assert.equal(existsSync(browserPath), true);
    assert.equal(existsSync(cuPath), true);
    assert.deepEqual(readBridgeDiscoveryFile(browserPath), origBrowser);
    assert.deepEqual(readBridgeDiscoveryFile(cuPath), origCu);
    assert.equal(isResidentBrowserBridgeRunning(), true);
    assert.equal(isResidentComputerUseBridgeRunning(), true);

    // Also verify explicit ensure*Discovery() hooks heal deleted files directly (for host.ts periodic loop).
    unlinkSync(browserPath);
    unlinkSync(cuPath);
    assert.equal(await ensureResidentBrowserBridgeDiscovery(), true);
    assert.equal(await ensureResidentComputerUseBridgeDiscovery(), true);
    assert.equal(existsSync(browserPath), true);
    assert.equal(existsSync(cuPath), true);
    assert.equal(readBridgeDiscoveryFile(browserPath)?.port, b1.port);
    assert.equal(readBridgeDiscoveryFile(cuPath)?.port, c1.port);
  });

  test("Ownership fences: exact pid+token+instanceId unlink guard, stale dead-PID takeover, and legacy 404 vs 401 probe discrimination", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-t077-bridge-fence-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    // 1. Stale discovery file from dead PID on unreachable port is cleanly reclaimed.
    const stalePath = join(dir, "stale.json");
    writeBridgeDiscoveryFileAtomic(stalePath, {
      port: 1,
      token: "dead-token",
      pid: 999_999_999,
      instanceId: "dead-inst",
      kind: "hostd",
    });
    const staleCheck = await checkActiveOtherBridgeHolder(
      stalePath,
      { pid: process.pid, token: "new-token", instanceId: "new-inst" },
      { isPidAliveFn: () => false, probeReachableFn: async () => "refused" },
    );
    assert.equal(staleCheck.active, false);
    assert.equal(staleCheck.reason, "stale_holder_dead");

    const claimedState = createBridgeDiscoveryState({
      path: stalePath,
      port: 41_234,
      token: "new-token",
      kind: "hostd",
    });
    const claimRes = await claimOrYieldBridgeDiscoveryFile(claimedState, {
      isPidAliveFn: () => false,
      probeReachableFn: async () => "refused",
    });
    assert.equal(claimRes.claimed, true);
    assert.equal(claimedState.ownsDiscoveryFile, true);
    assert.equal(readBridgeDiscoveryFile(stalePath)?.token, "new-token");

    // 2. Unlink fence: mismatched token or ownsDiscoveryFile=false MUST NOT unlink disk file!
    const spoofedWrongToken = { ...claimedState, token: "wrong-token", ownsDiscoveryFile: true };
    assert.equal(releaseBridgeDiscoveryFileIfOwned(spoofedWrongToken), false);
    assert.equal(existsSync(stalePath), true);

    const nonOwner = { ...claimedState, ownsDiscoveryFile: false };
    assert.equal(releaseBridgeDiscoveryFileIfOwned(nonOwner), false);
    assert.equal(existsSync(stalePath), true);

    // Exact owner match unlinks cleanly.
    assert.equal(releaseBridgeDiscoveryFileIfOwned(claimedState), true);
    assert.equal(existsSync(stalePath), false);

    // 3. Probe discrimination: HTTP 200 (current) & HTTP 404 w/ valid Bearer (older hostd) => reachable; HTTP 401 => refused.
    const legacySrv = createServer((req, res) => {
      if (req.headers.authorization !== "Bearer legacy-valid-token") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (req.url === BRIDGE_HEALTH_ENDPOINT) {
        // Simulate older hostd without /v1/health route: accepts Bearer token, returns 404.
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "not_found", error: "Unknown endpoint" }));
        return;
      }
      res.writeHead(200);
      res.end("{}");
    });
    await new Promise<void>((resolve) => legacySrv.listen(0, "127.0.0.1", () => resolve()));
    t.after(() => new Promise<void>((resolve) => legacySrv.close(() => resolve())));
    const legacyPort = (legacySrv.address() as AddressInfo).port;

    assert.equal(
      await probeLoopbackBridgeHolder({ port: legacyPort, token: "legacy-valid-token" }),
      "reachable",
      "authenticated 404 from older hostd bridge must still be recognized as live holder",
    );
    assert.equal(
      await probeLoopbackBridgeHolder({ port: legacyPort, token: "wrong-token-port-reused" }),
      "refused",
      "401 unauthorized must never be treated as live holder",
    );
  });

  test("CLI standalone fallback: explicit recovery guidance on status & snapshot --space ai-1 with backward-compatible --json", async (t) => {
    const isolatedHome = mkdtempSync(join(tmpdir(), "hp-t077-bridge-cli-"));
    t.after(() => rmSync(isolatedHome, { recursive: true, force: true }));

    // Enable plugins.aiBrowser inside isolated HOME only (zero writes to real ~/.config/herdr-pocket).
    writeFileSync(
      join(isolatedHome, "config.json"),
      JSON.stringify({ version: 1, plugins: { aiBrowser: true } }, null, 2),
      "utf8",
    );
    const cliEnv = makeIsolatedEnv(isolatedHome);

    // 1. `plugin browser status` (AI text) shows resident=no + recovery hint.
    const statusText = await runCliSubprocess(["plugin", "browser", "status"], cliEnv);
    assert.equal(statusText.status, 0, `status failed: ${statusText.stderr}`);
    assert.match(statusText.stdout, /resident=no/);
    assert.match(statusText.stdout, /herdr-pocket hostd/);
    assert.match(statusText.stdout, /--snapshot-after/);

    // 2. `plugin browser status --json` preserves backward-compatible JSON structure.
    const statusJsonRes = await runCliSubprocess(["plugin", "browser", "status", "--json"], cliEnv);
    assert.equal(statusJsonRes.status, 0, `status --json failed: ${statusJsonRes.stderr}`);
    const statusJson = JSON.parse(statusJsonRes.stdout) as {
      ok: boolean;
      data: { enabled: boolean; resident: boolean; spaces: unknown[] };
    };
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.data.enabled, true);
    assert.equal(statusJson.data.resident, false);
    assert.ok(Array.isArray(statusJson.data.spaces));

    // 3. `plugin browser snapshot --space ai-1` without resident bridge explains WHY ai-1 is gone + how to recover!
    const snapText = await runCliSubprocess(["plugin", "browser", "snapshot", "--space", "ai-1"], cliEnv);
    assert.notEqual(snapText.status, 0);
    assert.match(snapText.stderr, /浏览器空间 ai-1 不存在/);
    assert.match(snapText.stderr, /hostd-browser\.json/);
    assert.match(snapText.stderr, /临时短命独立进程/);
    assert.match(snapText.stderr, /herdr-pocket hostd/);

    // 4. `plugin browser snapshot --space ai-1 --json` emits structured JSON error + recovery metadata.
    const snapJsonRes = await runCliSubprocess(["plugin", "browser", "snapshot", "--space", "ai-1", "--json"], cliEnv);
    assert.notEqual(snapJsonRes.status, 0);
    const snapJson = JSON.parse(snapJsonRes.stdout) as {
      ok: boolean;
      data: { resident?: boolean; ephemeral?: boolean; recoveryHint?: string };
      error?: { code?: string; message?: string };
      next?: string[];
    };
    assert.equal(snapJson.ok, false);
    assert.equal(snapJson.data.resident, false);
    assert.equal(snapJson.data.ephemeral, true);
    assert.match(snapJson.error?.message ?? "", /hostd-browser\.json/);
    assert.ok((snapJson.next ?? []).some((cmd) => cmd.includes("hostd")));

    // 5. Pure formatter unit checks for `--new-space` ephemeral warning and backward-compatible JSON decoration.
    const warn = formatBrowserStandaloneEphemeralWarning({
      op: "open",
      spaceId: "ai-1",
      isNewSpace: true,
      prefix: "hrp plugin browser",
    });
    assert.match(warn, /resident=false/);
    assert.match(warn, /新建.*ai-1.*销毁/);
    assert.match(warn, /snapshot --space ai-1/);
    assert.match(warn, /open <url> --snapshot-after/);

    const decorated = decorateBrowserStandaloneJson(
      { ok: true, spaceId: "ai-1", page: "p1", ownership: "agentWorking" },
      { op: "open", isNewSpace: true, prefix: "hrp plugin browser", usedStandalone: true },
    );
    assert.equal(decorated.ok, true);
    assert.equal(decorated.spaceId, "ai-1");
    assert.equal(decorated.page, "p1");
    assert.equal(decorated.resident, false);
    assert.equal(decorated.ephemeral, true);
    assert.ok(decorated.warning && decorated.recoveryHint);

    const untouched = decorateBrowserStandaloneJson(
      { ok: true, spaceId: "ai-1", page: "p1" },
      { op: "open", isNewSpace: true, prefix: "hrp plugin browser", usedStandalone: false },
    );
    assert.equal(untouched.ephemeral, undefined);
    assert.equal(untouched.warning, undefined);

    assert.match(
      enrichBrowserStandaloneError(new Error("浏览器空间 ai-1 不存在"), {
        op: "snapshot",
        spaceId: "ai-1",
        prefix: "hrp plugin browser",
        usedStandalone: true,
      }),
      /临时短命独立进程/,
    );
    assert.match(formatBrowserNoSpaceError("hrp plugin browser", false), /resident=false/);
    assert.ok(buildBrowserStandaloneRecoveryHint("hrp plugin browser").includes("run -e"));
  });
});
