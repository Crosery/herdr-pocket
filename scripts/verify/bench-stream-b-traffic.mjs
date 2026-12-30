#!/usr/bin/env node
/**
 * Reproducible Fixed-Dataset Traffic & Bandwidth Benchmark (Stream B: Baseline f8a51367/c56 vs Optimized).
 *
 * Uses REAL production modules (`SessionRpcReader`, `readFileSlice`, `sendConditionalJson`,
 * `sendConditionalPrivateAttachment`, `sliceSessionEventsDelta`, `applySessionDeltaPage`)
 * over a deterministic synthetic fixed dataset on a simulated 3.5 Mbps (3,500,000 bit/s) shared
 * egress pipe (zero real devices, zero external traffic, single-threaded low-load).
 *
 * Honest accounting:
 * - Bidirectional bytes = uplink request bytes + downlink response bytes (JSON/HTTP headers + body).
 * - 3-client scenario models shared 3.5 Mbps egress concurrency (`clients` concurrent flows share 437.5 KB/s).
 * - Separately reports real `process.cpuUsage()` (`cpuUserSysMs`) vs wall-clock `elapsedMs` vs simulated pipe p50/p95.
 * - Verifies 100% exact data equivalence on every cycle and real disk-edit invalidation.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import {
  applySessionDeltaPage,
  extractSessionDeltaAnchor,
} from "../../packages/protocol/src/index.ts";
import { SessionRpcReader } from "../../apps/hostd/src/sessionRpc.ts";
import { sessionOwner } from "../../apps/hostd/src/sessionReadPolicy.ts";
import { readFileSlice as readFile } from "../../apps/hostd/src/files.ts";
import { sendConditionalJson, sendConditionalPrivateAttachment } from "../../apps/relay/src/httpCacheHelpers.ts";

const LINK_BPS = 3_500_000; // Exact 3.5 Mbps = 3,500,000 bit/s (437,500 B/s)
const LINK_BYTES_PER_MS = LINK_BPS / 8 / 1000;
const BASE_RTT_MS = 18;

function pct(samples, p) {
  if (!samples.length) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function simulatedSharedPipeMs(upBytes, downBytes, concurrentClients, elapsedMs) {
  // Both uplink and downlink serialize on the simulated constrained link; concurrent clients share egress bandwidth.
  const effectiveDownRate = LINK_BYTES_PER_MS / Math.max(1, concurrentClients);
  return BASE_RTT_MS + upBytes / LINK_BYTES_PER_MS + downBytes / effectiveDownRate + elapsedMs;
}

function rpcReqBytes(method, params) {
  return Buffer.byteLength(JSON.stringify({ type: "rpc", id: "r1", to: "host-bench", method, params }));
}

function rpcResBytes(result) {
  return Buffer.byteLength(JSON.stringify({ type: "rpc_result", id: "r1", result }));
}

function httpGetReqBytes(path, etag) {
  return Buffer.byteLength(
    `GET ${path} HTTP/1.1\r\nHost: pocket.example.com\r\nAuthorization: Bearer tok\r\n` +
      (etag ? `If-None-Match: ${etag}\r\n` : "") +
      `\r\n`,
  );
}

function makeThickSession(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `ev-${String(i).padStart(4, "0")}`,
    pos: String(i + 1),
    ts: 1_700_000_000_000 + i * 1000,
    session: "sess-thick-fixed",
    kind: i % 3 === 0 ? "tool_result" : i % 3 === 1 ? "assistant" : "user",
    text: `Fixed deterministic thick session event #${i}: ${"stdout line benchmark payload ".repeat(110)}`,
  }));
}

function fakeHttp() {
  let status = 0;
  let headers = {};
  let body = Buffer.alloc(0);
  const res = {
    writeHead(code, h) {
      status = code;
      headers = { ...h };
      return res;
    },
    end(chunk) {
      if (chunk) body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    },
  };
  return {
    res,
    out: () => {
      const headerBytes = Buffer.byteLength(
        `HTTP/1.1 ${status}\r\n` + Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n") + "\r\n\r\n",
      );
      return { status, headers, body, wireBytes: headerBytes + body.byteLength };
    },
  };
}

function cpuDeltaMs(start) {
  const diff = process.cpuUsage(start);
  return (diff.user + diff.system) / 1000;
}

async function runScenario(clients) {
  const dir = mkdtempSync(join(tmpdir(), "hp-bench-stream-b-"));
  try {
    const startRss = process.memoryUsage().rss;
    const events = makeThickSession(120);
    const agent = {
      key: "host-bench/hc:a1",
      deviceId: "host-bench",
      localId: "a1",
      name: "a1",
      harness: "codex",
      status: "idle",
      cwd: dir,
      sessionKey: "sess-thick-fixed",
    };

    const reader = new SessionRpcReader({
      target: async () => ({ agent, owner: sessionOwner(agent), key: "sess-thick-fixed" }),
      current: () => agent,
      revision: () => 1,
      read: async (_k, limit) => ({ sessionKey: "sess-thick-fixed", events: events.slice(-limit), more: true, nextBefore: "c0" }),
      observe: () => {},
      project: (ev) => [ev],
      missing: () => {},
    });

    const pngBytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(1_500_000, 0x51),
    ]);
    const imgPath = join(dir, "diagram.png");
    writeFileSync(imgPath, pngBytes);
    const assistantState = {
      items: Array.from({ length: 120 }, (_, i) => ({
        id: `asst-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        ts: 1_700_000_000_000 + i * 500,
        text: `Assistant thread history entry #${i}: ${"conversation text ".repeat(75)}`,
      })),
      reminders: [],
      busy: false,
    };

    const RECONNECT_CYCLES = 20;
    const IMAGE_VIEWS = 5;
    const ASST_REFRESHES = 20;

    let baseUp = 0, baseDown = 0, optUp = 0, optDown = 0;
    let warmBaseBi = 0, warmOptBi = 0;
    let baseReqs = 0, optReqs = 0;
    const basePipeMs = [], optPipeMs = [];
    let baseElapsedMs = 0, optElapsedMs = 0;
    let baseCpuMs = 0, optCpuMs = 0;

    const clientHeldEvents = [];
    const clientFileCache = [];
    const clientAsstEtags = [];

    // Cold initial load (identical cost on both baseline & optimized)
    for (let c = 0; c < clients; c += 1) {
      const sParams = { agent: agent.key, limit: 120 };
      const u1 = rpcReqBytes("session.events", sParams);
      const t0 = performance.now(), c0 = process.cpuUsage();
      const firstPage = await reader.events(sParams);
      const el = performance.now() - t0, cu = cpuDeltaMs(c0);
      const d1 = rpcResBytes(firstPage);
      baseUp += u1; baseDown += d1; optUp += u1; optDown += d1;
      baseReqs += 1; optReqs += 1;
      baseElapsedMs += el; optElapsedMs += el; baseCpuMs += cu; optCpuMs += cu;
      clientHeldEvents.push(firstPage.events.slice());

      const fParams = { path: "diagram.png" };
      const u2 = rpcReqBytes("files.read", fParams);
      const tf0 = performance.now(), cf0 = process.cpuUsage();
      const firstImg = await readFile(dir, fParams);
      const fel = performance.now() - tf0, fcu = cpuDeltaMs(cf0);
      const d2 = rpcResBytes(firstImg);
      baseUp += u2; baseDown += d2; optUp += u2; optDown += d2;
      baseReqs += 1; optReqs += 1;
      baseElapsedMs += fel; optElapsedMs += fel; baseCpuMs += fcu; optCpuMs += fcu;
      clientFileCache.push({ version: firstImg.version, mtime: firstImg.mtime, size: firstImg.size, base64: firstImg.base64 });

      const u3 = httpGetReqBytes("/v1/assistant");
      const ta0 = performance.now(), ca0 = process.cpuUsage();
      const h = fakeHttp();
      sendConditionalJson({ method: "GET", headers: {} }, h.res, 200, assistantState);
      const ael = performance.now() - ta0, acu = cpuDeltaMs(ca0);
      const out = h.out();
      baseUp += u3; baseDown += out.wireBytes; optUp += u3; optDown += out.wireBytes;
      baseReqs += 1; optReqs += 1;
      baseElapsedMs += ael; optElapsedMs += ael; baseCpuMs += acu; optCpuMs += acu;
      clientAsstEtags.push(String(out.headers.ETag));
    }

    // Warm / reconnect / delta cycles
    for (let cycle = 0; cycle < RECONNECT_CYCLES; cycle += 1) {
      if (cycle > 0 && cycle % 5 === 0) {
        events.push({
          id: `ev-live-${cycle}`,
          pos: String(events.length + 1),
          ts: 1_700_009_000_000 + cycle * 1000,
          session: "sess-thick-fixed",
          kind: "assistant",
          text: `Incremental reply at cycle ${cycle}`,
        });
      }
      for (let c = 0; c < clients; c += 1) {
        const bParams = { agent: agent.key, limit: 120 };
        const bUp = rpcReqBytes("session.events", bParams);
        const tb0 = performance.now(), cb0 = process.cpuUsage();
        const bPage = await reader.events(bParams);
        const bEl = performance.now() - tb0, bCu = cpuDeltaMs(cb0);
        const bDown = rpcResBytes(bPage);
        baseUp += bUp; baseDown += bDown; warmBaseBi += bUp + bDown; baseReqs += 1;
        baseElapsedMs += bEl; baseCpuMs += bCu;
        basePipeMs.push(simulatedSharedPipeMs(bUp, bDown, clients, bEl));

        const to0 = performance.now(), co0 = process.cpuUsage();
        const anchor = extractSessionDeltaAnchor(clientHeldEvents[c], "sess-thick-fixed", 120);
        const oParams = { agent: agent.key, limit: 120, ...anchor };
        const oUp = rpcReqBytes("session.events", oParams);
        const oPage = await reader.events(oParams);
        const merged = applySessionDeltaPage(clientHeldEvents[c], "sess-thick-fixed", oPage);
        const oEl = performance.now() - to0, oCu = cpuDeltaMs(co0);
        const oDown = rpcResBytes(oPage);
        optUp += oUp; optDown += oDown; warmOptBi += oUp + oDown; optReqs += 1;
        optElapsedMs += oEl; optCpuMs += oCu;
        optPipeMs.push(simulatedSharedPipeMs(oUp, oDown, clients, oEl));
        clientHeldEvents[c] = merged.events;

        assert.deepEqual(clientHeldEvents[c].slice(-bPage.events.length), bPage.events);
      }
    }

    // Repeat full-image views (3 unchanged hits + 1 real 1.5MB disk edit invalidation)
    for (let v = 1; v < IMAGE_VIEWS; v += 1) {
      if (v === IMAGE_VIEWS - 1) {
        const edited = Buffer.from(pngBytes);
        edited[16] = 0x77;
        writeFileSync(imgPath, edited);
        const nextT = new Date(clientFileCache[0].mtime + 4000);
        utimesSync(imgPath, nextT, nextT);
      }
      for (let c = 0; c < clients; c += 1) {
        const bParams = { path: "diagram.png" };
        const bUp = rpcReqBytes("files.read", bParams);
        const tb0 = performance.now(), cb0 = process.cpuUsage();
        const bRes = await readFile(dir, bParams);
        const bEl = performance.now() - tb0, bCu = cpuDeltaMs(cb0);
        const bDown = rpcResBytes(bRes);
        baseUp += bUp; baseDown += bDown; warmBaseBi += bUp + bDown; baseReqs += 1;
        baseElapsedMs += bEl; baseCpuMs += bCu;
        basePipeMs.push(simulatedSharedPipeMs(bUp, bDown, clients, bEl));

        const cached = clientFileCache[c];
        const oParams = { path: "diagram.png", ifNoneMatchVersion: cached.version, ifNoneMatchMtime: cached.mtime, ifNoneMatchSize: cached.size };
        const oUp = rpcReqBytes("files.read", oParams);
        const to0 = performance.now(), co0 = process.cpuUsage();
        const oRes = await readFile(dir, oParams);
        const oEl = performance.now() - to0, oCu = cpuDeltaMs(co0);
        const oDown = rpcResBytes(oRes);
        optUp += oUp; optDown += oDown; warmOptBi += oUp + oDown; optReqs += 1;
        optElapsedMs += oEl; optCpuMs += oCu;
        optPipeMs.push(simulatedSharedPipeMs(oUp, oDown, clients, oEl));
        const resolvedBase64 = oRes.unchanged ? cached.base64 : oRes.base64;
        if (!oRes.unchanged) clientFileCache[c] = { version: oRes.version, mtime: oRes.mtime, size: oRes.size, base64: oRes.base64 };
        assert.equal(resolvedBase64, bRes.base64);
      }
    }

    // Repeat GET /v1/assistant + private attachment 304
    for (let r = 0; r < ASST_REFRESHES; r += 1) {
      for (let c = 0; c < clients; c += 1) {
        const bUp = httpGetReqBytes("/v1/assistant");
        const hb = fakeHttp();
        const tb0 = performance.now(), cb0 = process.cpuUsage();
        sendConditionalJson({ method: "GET", headers: {} }, hb.res, 200, assistantState);
        const bEl = performance.now() - tb0, bCu = cpuDeltaMs(cb0);
        const bOut = hb.out();
        baseUp += bUp; baseDown += bOut.wireBytes; warmBaseBi += bUp + bOut.wireBytes; baseReqs += 1;
        baseElapsedMs += bEl; baseCpuMs += bCu;
        basePipeMs.push(simulatedSharedPipeMs(bUp, bOut.wireBytes, clients, bEl));

        const oUp = httpGetReqBytes("/v1/assistant", clientAsstEtags[c]);
        const ho = fakeHttp();
        const to0 = performance.now(), co0 = process.cpuUsage();
        sendConditionalJson({ method: "GET", headers: { "if-none-match": clientAsstEtags[c] } }, ho.res, 200, assistantState);
        const oEl = performance.now() - to0, oCu = cpuDeltaMs(co0);
        const oOut = ho.out();
        assert.equal(oOut.status, 304);
        optUp += oUp; optDown += oOut.wireBytes; warmOptBi += oUp + oOut.wireBytes; optReqs += 1;
        optElapsedMs += oEl; optCpuMs += oCu;
        optPipeMs.push(simulatedSharedPipeMs(oUp, oOut.wireBytes, clients, oEl));
      }
    }

    const attInit = fakeHttp();
    sendConditionalPrivateAttachment({ method: "GET", headers: {} }, attInit.res, {
      mime: "image/png", bytes: pngBytes, cacheId: "att_bench_1",
    });
    const attEtag = String(attInit.out().headers.ETag);
    const att304 = fakeHttp();
    sendConditionalPrivateAttachment(
      { method: "GET", headers: { "if-none-match": attEtag } },
      att304.res,
      { mime: "image/png", bytes: pngBytes, cacheId: "att_bench_1" },
    );
    assert.equal(att304.out().status, 304);

    // Thick-history (1,024 loaded events) recurring head-80 poll (bidirectional bytes!)
    const thickHistory = makeThickSession(1024);
    const thickReader = new SessionRpcReader({
      target: async () => ({ agent, owner: sessionOwner(agent), key: "sess-thick-fixed" }),
      current: () => agent,
      revision: () => 1,
      read: async (_k, limit) => ({ sessionKey: "sess-thick-fixed", events: thickHistory.slice(-limit), more: true, nextBefore: "b0" }),
      observe: () => {},
      project: (ev) => [ev],
      missing: () => {},
    });
    const thickBParams = { agent: agent.key, limit: 80 };
    const thickBasePage = await thickReader.events(thickBParams);
    const thickBaseBi = rpcReqBytes("session.events", thickBParams) + rpcResBytes(thickBasePage);
    const thickT0 = performance.now(), thickC0 = process.cpuUsage();
    const thickAnchor = extractSessionDeltaAnchor(thickHistory, "sess-thick-fixed", 80);
    const thickOParams = { agent: agent.key, limit: 80, ...thickAnchor };
    const thickOptPage = await thickReader.events(thickOParams);
    const thickOptElapsedMs = Number((performance.now() - thickT0).toFixed(2));
    const thickOptCpuMs = Number(cpuDeltaMs(thickC0).toFixed(2));
    const thickOptBi = rpcReqBytes("session.events", thickOParams) + rpcResBytes(thickOptPage);
    assert.equal(thickOptPage.delta, true);
    assert.equal(thickOptPage.unchanged, true);
    assert.equal(thickOptPage.events.length, 0);

    const endRss = process.memoryUsage().rss;
    const baseTotalBi = baseUp + baseDown;
    const optTotalBi = optUp + optDown;
    return {
      clients,
      sharedPipeModel: `simulated ${LINK_BPS} bit/s shared egress across ${clients} client(s) (NOT real WAN)`,
      totalBidirectionalWithColdAndDiskEdit: {
        baseUp, baseDown, baseTotal: baseTotalBi,
        optUp, optDown, optTotal: optTotalBi,
        ratio: Number((baseTotalBi / Math.max(1, optTotalBi)).toFixed(2)),
      },
      warmBidirectionalWithDiskEdit: {
        baseBytes: warmBaseBi,
        optBytes: warmOptBi,
        ratio: Number((warmBaseBi / Math.max(1, warmOptBi)).toFixed(2)),
      },
      thick1024Head80WarmPollBidirectional: {
        baseBytes: thickBaseBi,
        optBytes: thickOptBi,
        ratio: Number((thickBaseBi / Math.max(1, thickOptBi)).toFixed(2)),
        elapsedMs: thickOptElapsedMs,
        cpuUserSysMs: thickOptCpuMs,
      },
      baseReqs,
      optReqs,
      simulated3_5MbpsPipeBaseP50Ms: pct(basePipeMs, 50),
      simulated3_5MbpsPipeBaseP95Ms: pct(basePipeMs, 95),
      simulated3_5MbpsPipeOptP50Ms: pct(optPipeMs, 50),
      simulated3_5MbpsPipeOptP95Ms: pct(optPipeMs, 95),
      baseElapsedMs: Number(baseElapsedMs.toFixed(2)),
      optElapsedMs: Number(optElapsedMs.toFixed(2)),
      baseCpuUserSysMs: Number(baseCpuMs.toFixed(2)),
      optCpuUserSysMs: Number(optCpuMs.toFixed(2)),
      rssDeltaMb: Number(((endRss - startRss) / (1024 * 1024)).toFixed(2)),
      dataEquivalence: "100% exact",
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const oneClient = await runScenario(1);
const threeClients = await runScenario(3);
console.log(JSON.stringify({ linkBitsPerSec: LINK_BPS, oneClient, threeClients }, null, 2));
