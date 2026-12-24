import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { sanitizeHostAnomaly, startHostEventLoopMonitor } from "../src/eventLoopMonitor.ts";
import {
  emitHostDirectPutDiagnostic,
  emitHostFileReadDiagnostic,
  emitHostFileTicketDiagnostic,
} from "../src/fileTransferDiagnostics.ts";

describe("p0-event-loop-monitor-and-file-diag", () => {
  test("eventLoopMonitor emits perf.host_lag on >=400ms block, skips sleep clock jumps, and sanitizes anomalies", () => {
    const events: Array<{ level: string; kind: string; msg: string; data: Record<string, unknown> }> = [];
    let mono = 1_000;
    let wall = 1_700_000_000_000;

    const mon = startHostEventLoopMonitor({
      emit: (level, kind, msg, data) => events.push({ level, kind, msg, data }),
      readActiveOps: () => 4,
      intervalMs: 500,
      warnLagMs: 400,
      errorLagMs: 1_500,
      rssWarnBytes: 2 * 1024 * 1024 * 1024,
      monotonicNowMs: () => mono,
      wallNowMs: () => wall,
      readMemory: () => ({ rss: 256 * 1024 * 1024, heapUsed: 96 * 1024 * 1024 }),
      readLoad1m: () => 2.5,
    });
    try {
      // Smooth tick: no alert.
      mono += 520;
      wall += 520;
      const s1 = mon.sampleNow();
      assert.equal(s1?.lagMs, 20);
      assert.equal(events.length, 0);

      // 600ms lag (>= 400ms warn): emits warn perf.host_lag.
      mono += 1_100;
      wall += 1_100;
      const s2 = mon.sampleNow();
      assert.equal(s2?.lagMs, 600);
      assert.equal(events.length, 1);
      assert.equal(events[0]!.kind, "perf.host_lag");
      assert.equal(events[0]!.level, "warn");
      assert.equal(events[0]!.data.activeOps, 4);

      // 2_000ms lag (>= 1_500ms error): emits error perf.host_lag.
      mono += 2_500;
      wall += 2_500;
      mon.sampleNow();
      assert.equal(events[1]!.kind, "perf.host_lag");
      assert.equal(events[1]!.level, "error");

      // Sleep clock jump (+60s wall, +500ms mono): ignored!
      mono += 500;
      wall += 60_000;
      assert.equal(mon.sampleNow(), null);
      assert.equal(events.length, 2);

      // Privacy-sanitized anomaly keeps errorType + app frames only, strips local paths & all 8 secret classes.
      const fakeSecrets = [
        `${"hp"}_placeholder_secret_host_tok`,
        `${"sk"}-placeholder_secret_openai_999`,
        `${"sk"}_placeholder_secret_under_888`,
        `${"AIza"}PlaceholderGoogleKey123456789012345`,
        `${"ghp"}_placeholder_github_1234567890`,
        `${"gho"}_placeholder_oauth_1234567890`,
        `${"github_pat"}_placeholder_fine_123456`,
        `${"xoxb"}-placeholder-slack-1234567890`,
      ];
      const err = new TypeError(
        `read /Users/alice/work/secret.txt failed Bearer dummy_secret_123456 ${fakeSecrets.join(" ")} https://pocket.example.com/?api_key=rawApiKey1&apikey=rawApiKey2&sig=rawSig3`,
      );
      err.stack = [
        err.message,
        "    at readFileSlice (/Users/alice/repo/apps/hostd/src/files.ts:1265:14)",
        "    at internal (node:internal/fs/promises:10:5)",
      ].join("\n");
      const report = sanitizeHostAnomaly(err);
      assert.equal(report.errorType, "TypeError");
      assert.deepEqual(report.frames, ["apps/hostd/src/files.ts:1265:14"]);
      const reportJson = JSON.stringify(report);
      for (const forbidden of [
        "alice",
        "dummy_secret",
        "rawApiKey1",
        "rawApiKey2",
        "rawSig3",
        ...fakeSecrets,
      ]) {
        assert.ok(!reportJson.includes(forbidden), `host anomaly leaked "${forbidden}": ${reportJson}`);
      }
    } finally {
      mon.stop();
    }
  });

  test("hostd file diagnostics emit sanitized slow/error events with exact kind and error level", () => {
    const logs: Array<{ level: string; kind: string; msg?: string; data?: Record<string, unknown> }> = [];
    const emit = (level: string, kind: string, msg: string, data?: Record<string, unknown>) => {
      logs.push({ level, kind, msg, data });
    };

    emitHostFileReadDiagnostic(emit, { pathOrExt: "/Users/alice/secret/photo.png", ms: 2_153, bytes: 1024, ok: true });
    emitHostFileReadDiagnostic(emit, {
      pathOrExt: "/Users/alice/secret/photo.png",
      ms: 50,
      ok: false,
      error: new Error("ENOENT /Users/alice/secret/photo.png"),
    });
    emitHostFileTicketDiagnostic(emit, { pathOrExt: "/Users/alice/secret/doc.pdf", ms: 1_250, bytes: 4096, ok: true });
    emitHostDirectPutDiagnostic(
      (level, msg, data, kind) => logs.push({ level, kind: kind ?? "files", msg, data }),
      { name: "archive.zip", transport: "http-direct", bytes: 500_000, totalMs: 500, ok: true },
    );
    emitHostDirectPutDiagnostic(
      (level, msg, data, kind) => logs.push({ level, kind: kind ?? "files", msg, data }),
      { name: "archive.zip", transport: "http-direct", bytes: 12_000, totalMs: 900, ok: false, error: { status: 413, message: "payload exceeds declared size" } },
    );

    assert.ok(logs.some((l) => l.kind === "files.preview.stage" && l.data?.ext === "png"));
    assert.ok(logs.some((l) => l.kind === "files.preview.error" && l.level === "error" && l.data?.errorCode === "not_found"));
    assert.ok(logs.some((l) => l.kind === "files.preview.stage" && l.data?.stage === "ticket" && l.data?.ext === "pdf"));
    assert.ok(logs.some((l) => l.kind === "files.upload.done" && l.level === "info" && l.data?.route === "http-p2p"));
    assert.ok(
      logs.some((l) => l.kind === "files.upload.error" && l.level === "error" && l.data?.errorCode === "http_413"),
      "hostd direct-put failure must emit level=error and kind=files.upload.error",
    );
    const json = JSON.stringify(logs);
    assert.ok(!json.includes("/Users/") && !json.includes("alice") && !json.includes("secret"));
  });
});
