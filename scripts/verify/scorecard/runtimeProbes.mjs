/**
 * Runtime probes for D1/D2 non-browser measurements:
 *   1. Frontend compiled asset gzip size & lazy-chunk ratio (`apps/desktop/dist`).
 *   2. Isolated `hostd` process idle RSS (MB) and event-loop P99 lag (idle + synthetic load).
 *
 * Uses Node.js built-ins only and never touches user home configs or live daemon ports.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";
import { REPO_ROOT, WORKSPACE_RESOLVE_HOOK_IMPORT, buildWorkspaceTestEnv } from "../lib.mjs";
import { round2 } from "./rubric.mjs";

const HOSTD_PROBE_TIMEOUT_MS = 25_000; // Bound child probe so scorecard never hangs on slow CI disks.
const HOSTD_IDLE_WINDOW_MS = 250; // Idle event-loop delay sampling window.
const HOSTD_SYNTHETIC_BURST_WAVES = 40; // Synthetic hostd snapshot/enrichment burst count.
const HOSTD_SYNTHETIC_AGENTS_PER_WAVE = 12; // Representative multi-workspace agent fleet size.
const BYTES_PER_KB = 1024;
const BYTES_PER_MB = 1024 * 1024;

/**
 * Inspects the compiled desktop bundle (`apps/desktop/dist`) to measure:
 *  - Initial boot JS/CSS gzip payload referenced from `index.html`
 *  - Total JS gzip payload and lazy-loaded chunk ratio
 */
export function measureDesktopBundleAssets(distDir = join(REPO_ROOT, "apps", "desktop", "dist")) {
  const resolvedDist = resolve(distDir);
  const indexPath = join(resolvedDist, "index.html");
  const assetsDir = join(resolvedDist, "assets");
  if (!existsSync(indexPath) || !existsSync(assetsDir)) {
    return {
      available: false,
      reason: `Desktop dist not built at ${resolvedDist} (run: pnpm --dir apps/desktop build)`,
    };
  }

  const indexHtml = readFileSync(indexPath, "utf8");
  const initialAssetNames = new Set();
  for (const match of indexHtml.matchAll(/(?:src|href)=["']\/?(assets\/[^"'?#]+)["']/g)) {
    initialAssetNames.add(match[1]);
  }

  let initialJsBytes = 0;
  let initialJsGzipBytes = 0;
  let initialCssBytes = 0;
  let initialCssGzipBytes = 0;
  let totalJsBytes = 0;
  let totalJsGzipBytes = 0;
  let totalCssBytes = 0;
  let totalCssGzipBytes = 0;
  let initialJsChunks = 0;
  let lazyJsChunks = 0;
  const largestInitialChunks = [];

  for (const entry of readdirSync(assetsDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const ext = extname(entry.name).toLowerCase();
    if (ext !== ".js" && ext !== ".css") continue;
    const rel = `assets/${entry.name}`;
    const full = join(assetsDir, entry.name);
    const buf = readFileSync(full);
    const rawSize = buf.length;
    const gzSize = gzipSync(buf, { level: 6 }).length;
    const isInitial = initialAssetNames.has(rel);

    if (ext === ".js") {
      totalJsBytes += rawSize;
      totalJsGzipBytes += gzSize;
      if (isInitial) {
        initialJsBytes += rawSize;
        initialJsGzipBytes += gzSize;
        initialJsChunks += 1;
        largestInitialChunks.push({ file: entry.name, rawKB: round2(rawSize / BYTES_PER_KB), gzipKB: round2(gzSize / BYTES_PER_KB) });
      } else {
        lazyJsChunks += 1;
      }
    } else if (ext === ".css") {
      totalCssBytes += rawSize;
      totalCssGzipBytes += gzSize;
      if (isInitial) {
        initialCssBytes += rawSize;
        initialCssGzipBytes += gzSize;
      }
    }
  }

  largestInitialChunks.sort((a, b) => b.gzipKB - a.gzipKB);
  const lazyJsGzipBytes = Math.max(0, totalJsGzipBytes - initialJsGzipBytes);
  const lazyChunkRatioPct =
    totalJsGzipBytes > 0 ? round2((lazyJsGzipBytes / totalJsGzipBytes) * 100) : 0;

  return {
    available: true,
    distDir: resolvedDist,
    indexMtimeMs: Math.round(statSync(indexPath).mtimeMs),
    initialJsRawKB: round2(initialJsBytes / BYTES_PER_KB),
    initialJsGzipKB: round2(initialJsGzipBytes / BYTES_PER_KB),
    initialCssRawKB: round2(initialCssBytes / BYTES_PER_KB),
    initialCssGzipKB: round2(initialCssGzipBytes / BYTES_PER_KB),
    initialTotalGzipKB: round2((initialJsGzipBytes + initialCssGzipBytes) / BYTES_PER_KB),
    totalJsGzipKB: round2(totalJsGzipBytes / BYTES_PER_KB),
    lazyJsGzipKB: round2(lazyJsGzipBytes / BYTES_PER_KB),
    totalCssGzipKB: round2(totalCssGzipBytes / BYTES_PER_KB),
    initialJsChunks,
    lazyJsChunks,
    totalJsChunks: initialJsChunks + lazyJsChunks,
    lazyChunkRatioPct,
    topInitialChunks: largestInitialChunks.slice(0, 5),
  };
}

/**
 * Spawns an isolated Node subprocess that loads the real `apps/hostd` runtime
 * (`Host` + `UnifloAdapter`), samples resident RSS and measures event-loop P99
 * lag under both idle and synthetic agent-event burst conditions.
 *
 * Isolation guarantee: uses an ephemeral temp HOME/XDG_CONFIG_HOME and a dead
 * loopback relay URL (`http://127.0.0.1:9`) without calling `start()`, so it
 * never touches user config files or live daemon sockets/ports.
 */
export function measureHostdRuntime(rootDir = REPO_ROOT) {
  const hostModuleUrl = pathToFileURL(join(rootDir, "apps", "hostd", "src", "host.ts")).href;
  const unifloModuleUrl = pathToFileURL(join(rootDir, "apps", "hostd", "src", "uniflo.ts")).href;
  const sandboxHome = mkdtempSync(join(tmpdir(), "atmamis-scorecard-hostd-"));

  const probeSource = `
    import { monitorEventLoopDelay, performance } from "node:perf_hooks";
    import { setTimeout as delay } from "node:timers/promises";
    import { Host } from ${JSON.stringify(hostModuleUrl)};
    import { UnifloAdapter } from ${JSON.stringify(unifloModuleUrl)};

    const tImportStart = performance.now();
    const host = new Host({
      config: { server: "http://127.0.0.1:9", token: "scorecard-probe", deviceId: "scorecard-dev", name: "scorecard" },
      log: () => {},
    });
    const uniflo = new UnifloAdapter("http://127.0.0.1:9");
    uniflo.asyncTranscriptMeta = true;

    const now = Date.now();
    const syntheticAgents = Array.from({ length: ${HOSTD_SYNTHETIC_AGENTS_PER_WAVE} }, (_, idx) => ({
      key: \`scorecard-dev/hc:t\${idx}\`,
      deviceId: "scorecard-dev",
      source: "hc",
      localId: \`t\${idx}\`,
      harness: idx % 2 === 0 ? "claude-code" : "codex",
      cwd: \`/workspace/demo-\${idx}\`,
      status: idx % 3 === 0 ? "working" : "idle",
      isShell: false,
      updatedAt: now - idx * 1000,
    }));
    const syntheticPids = new Map(syntheticAgents.map((a, idx) => [a.key, 50000 + idx]));
    uniflo.sessions = syntheticAgents.map((a, idx) => ({
      key: \`\${a.harness}:s\${idx}\`,
      harness: a.harness,
      cwd: a.cwd,
      source: "",
      updated_at: now - idx * 1000,
      status: a.status === "working" ? "work" : "idle",
      pid: 50000 + idx,
    }));

    // 1. Sample resident memory right after instantiating the real Host graph.
    await delay(40);
    const mem = process.memoryUsage();
    const initMs = performance.now() - tImportStart;

    // 2. Idle event-loop P99 lag benchmark.
    const idleHist = monitorEventLoopDelay({ resolution: 10 });
    idleHist.enable();
    await delay(${HOSTD_IDLE_WINDOW_MS});
    idleHist.disable();
    const idleLagP99Ms = idleHist.percentile(99) / 1e6;

    // 3. Synthetic event-load P99 lag benchmark (repeated enrich + JSON snapshot serialization).
    const loadHist = monitorEventLoopDelay({ resolution: 10 });
    loadHist.enable();
    const loadStart = performance.now();
    let enrichedTotal = 0;
    for (let wave = 0; wave < ${HOSTD_SYNTHETIC_BURST_WAVES}; wave += 1) {
      const enriched = uniflo.enrich(syntheticAgents, syntheticPids);
      enrichedTotal += enriched.length;
      const frame = JSON.stringify({ type: "host.snapshot", seq: wave, agents: enriched });
      if (frame.length === 0) throw new Error("empty frame");
      if (wave % 4 === 0) await delay(5);
    }
    const loadDurationMs = performance.now() - loadStart;
    loadHist.disable();
    const loadLagP99Ms = loadHist.percentile(99) / 1e6;

    // Keep host referenced until after sampling so V8 does not reclaim it early.
    const hostReady = Boolean(host && typeof host.sessionPollLiveMs === "number");
    process.stdout.write("__HOSTD_PROBE__:" + JSON.stringify({
      hostReady,
      enrichedTotal,
      initMs,
      loadDurationMs,
      rssMB: mem.rss / ${BYTES_PER_MB},
      heapUsedMB: mem.heapUsed / ${BYTES_PER_MB},
      heapTotalMB: mem.heapTotal / ${BYTES_PER_MB},
      idleLagP99Ms,
      loadLagP99Ms,
    }) + "\\n");
    process.exit(0);
  `;

  try {
    const env = buildWorkspaceTestEnv(
      {
        ...process.env,
        HOME: sandboxHome,
        XDG_CONFIG_HOME: join(sandboxHome, ".config"),
        APPDATA: join(sandboxHome, "AppData", "Roaming"),
        LOCALAPPDATA: join(sandboxHome, "AppData", "Local"),
      },
      rootDir,
    );

    const res = spawnSync(
      process.execPath,
      ["--import", WORKSPACE_RESOLVE_HOOK_IMPORT, "--input-type=module", "-e", probeSource],
      {
        cwd: rootDir,
        env,
        encoding: "utf8",
        timeout: HOSTD_PROBE_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
      },
    );

    const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    const line = combined.split(/\r?\n/).find((l) => l.includes("__HOSTD_PROBE__:"));
    if (res.status !== 0 || !line) {
      return {
        available: false,
        reason: `Hostd runtime probe exited with code ${res.status ?? "timeout"}: ${(res.stderr || res.error?.message || "no output").trim().slice(0, 240)}`,
      };
    }

    const parsed = JSON.parse(line.slice(line.indexOf("__HOSTD_PROBE__:") + "__HOSTD_PROBE__:".length));
    return {
      available: true,
      rssMB: round2(parsed.rssMB),
      heapUsedMB: round2(parsed.heapUsedMB),
      heapTotalMB: round2(parsed.heapTotalMB),
      idleLagP99Ms: round2(parsed.idleLagP99Ms),
      loadLagP99Ms: round2(parsed.loadLagP99Ms),
      initMs: round2(parsed.initMs),
      loadDurationMs: round2(parsed.loadDurationMs),
      enrichedTotal: parsed.enrichedTotal,
    };
  } finally {
    rmSync(sandboxHome, { recursive: true, force: true });
  }
}
