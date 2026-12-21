/**
 * Permanent Guardrail Suite (`v0.3.46-beta.2` Track 12):
 * Cross-checks canonical RPC methods declared in `packages/protocol/src/index.ts` (`RpcMethods`)
 * against Hostd `WEBRTC_CONTROL_RPC_METHODS` (`apps/hostd/src/webrtc.ts`) and Desktop
 * `WEBRTC_FAST_LANE_METHODS` / `WEBRTC_INTERACTIVE_INPUT_METHODS` / `WEBRTC_LONG_SERVER_METHODS`
 * (`apps/desktop/src/lib/direct.ts`).
 *
 * Includes negative poison tests proving fabricated RPC names like `"quotas"` or `"host.status"`
 * immediately trigger HARD FAIL (`anti-fake-protocol-rpc`).
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { WEBRTC_CONTROL_RPC_METHODS } from "../../apps/hostd/src/webrtc.ts";
import {
  extractProtocolRpcMethods,
  extractWebRtcRpcMethodSets,
  scanProtocolRpcParity,
  scanTestQuality,
} from "../../scripts/verify/hygiene.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PROTOCOL_SRC = readFileSync(join(REPO_ROOT, "packages/protocol/src/index.ts"), "utf8");
const HOST_WEBRTC_SRC = readFileSync(join(REPO_ROOT, "apps/hostd/src/webrtc.ts"), "utf8");
const DESKTOP_DIRECT_SRC = readFileSync(join(REPO_ROOT, "apps/desktop/src/lib/direct.ts"), "utf8");

describe("Guardrail: WebRTC RPC Method Lists vs Protocol RpcMethods SSOT", () => {
  test("every method in Hostd WEBRTC_CONTROL_RPC_METHODS and Desktop WEBRTC_FAST_LANE_METHODS exists in packages/protocol RpcMethods", () => {
    const canonicalMethods = extractProtocolRpcMethods(PROTOCOL_SRC);
    assert.ok(
      canonicalMethods.size >= 80,
      `Expected >= 80 canonical RPC methods in RpcMethods, parsed ${canonicalMethods.size}`,
    );

    // 1. Live runtime Hostd WEBRTC_CONTROL_RPC_METHODS
    assert.ok(WEBRTC_CONTROL_RPC_METHODS.size >= 6, "WEBRTC_CONTROL_RPC_METHODS must remain non-empty");
    const invalidHostdLive = [...WEBRTC_CONTROL_RPC_METHODS].filter((m) => !canonicalMethods.has(m));
    assert.deepEqual(
      invalidHostdLive,
      [],
      `Live Hostd WEBRTC_CONTROL_RPC_METHODS contains non-protocol RPC(s): ${invalidHostdLive.join(", ")}`,
    );

    // 2. Static parser matches live Hostd set 1:1
    const parsedHostd = extractWebRtcRpcMethodSets(HOST_WEBRTC_SRC, ["WEBRTC_CONTROL_RPC_METHODS"]);
    const parsedHostdNames = new Set((parsedHostd.WEBRTC_CONTROL_RPC_METHODS ?? []).map((x) => x.method));
    assert.deepEqual([...parsedHostdNames].sort(), [...WEBRTC_CONTROL_RPC_METHODS].sort());

    // 3. Desktop WEBRTC_FAST_LANE_METHODS (+ interactive & long sets) all exist in RpcMethods
    const parsedDesktop = extractWebRtcRpcMethodSets(DESKTOP_DIRECT_SRC, [
      "WEBRTC_FAST_LANE_METHODS",
      "WEBRTC_INTERACTIVE_INPUT_METHODS",
      "WEBRTC_LONG_SERVER_METHODS",
    ]);
    for (const setName of [
      "WEBRTC_FAST_LANE_METHODS",
      "WEBRTC_INTERACTIVE_INPUT_METHODS",
      "WEBRTC_LONG_SERVER_METHODS",
    ] as const) {
      const entries = parsedDesktop[setName] ?? [];
      assert.ok(entries.length > 0, `${setName} must parse non-empty RPC entries`);
      const invalid = entries.map((e) => e.method).filter((m) => !canonicalMethods.has(m));
      assert.deepEqual(invalid, [], `Desktop ${setName} contains non-protocol RPC(s): ${invalid.join(", ")}`);
    }

    // 4. End-to-end hygiene scanProtocolRpcParity() passes with 0 violations on real repo
    const report = scanProtocolRpcParity({ rootDir: REPO_ROOT });
    assert.equal(report.protocolMethodCount, canonicalMethods.size);
    assert.ok(report.checkedSets.length >= 4);
    assert.deepEqual(report.violations, []);
  });

  test("negative poison: injecting fabricated 'quotas' or 'host.status' into Hostd or Desktop WebRTC RPC lists triggers anti-fake-protocol-rpc HARD FAIL", (t) => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "hp-rpc-parity-poison-"));
    t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

    mkdirSync(join(tmpRoot, "packages/protocol/src"), { recursive: true });
    mkdirSync(join(tmpRoot, "apps/hostd/src"), { recursive: true });
    mkdirSync(join(tmpRoot, "apps/desktop/src/lib"), { recursive: true });

    writeFileSync(join(tmpRoot, "packages/protocol/src/index.ts"), PROTOCOL_SRC, "utf8");

    // Poison Hostd WEBRTC_CONTROL_RPC_METHODS with fabricated "quotas"
    const poisonedHostd = HOST_WEBRTC_SRC.replace('"host.quotas",', '"host.quotas",\n  "quotas",');
    assert.notEqual(poisonedHostd, HOST_WEBRTC_SRC);
    writeFileSync(join(tmpRoot, "apps/hostd/src/webrtc.ts"), poisonedHostd, "utf8");

    // Poison Desktop WEBRTC_FAST_LANE_METHODS with fabricated "host.status"
    const poisonedDesktop = DESKTOP_DIRECT_SRC.replace('"host.info",', '"host.info",\n  "host.status",');
    assert.notEqual(poisonedDesktop, DESKTOP_DIRECT_SRC);
    writeFileSync(join(tmpRoot, "apps/desktop/src/lib/direct.ts"), poisonedDesktop, "utf8");

    const parityRes = scanProtocolRpcParity({ rootDir: tmpRoot });
    const hostdHit = parityRes.violations.find(
      (v) => v.rule === "anti-fake-protocol-rpc" && v.method === "quotas" && v.setName === "WEBRTC_CONTROL_RPC_METHODS",
    );
    const desktopHit = parityRes.violations.find(
      (v) => v.rule === "anti-fake-protocol-rpc" && v.method === "host.status" && v.setName === "WEBRTC_FAST_LANE_METHODS",
    );
    assert.ok(hostdHit, `Expected anti-fake-protocol-rpc violation for fabricated "quotas", got: ${JSON.stringify(parityRes.violations)}`);
    assert.ok(desktopHit, `Expected anti-fake-protocol-rpc violation for fabricated "host.status", got: ${JSON.stringify(parityRes.violations)}`);

    // scanTestQuality({ rootDir: tmpRoot }) must also surface both anti-fake-protocol-rpc failures
    const qualityRes = scanTestQuality({ rootDir: tmpRoot });
    assert.ok(
      qualityRes.violations.some((v) => v.rule === "anti-fake-protocol-rpc" && v.method === "quotas"),
      "scanTestQuality({ rootDir }) must catch poisoned Hostd RPC method",
    );
    assert.ok(
      qualityRes.violations.some((v) => v.rule === "anti-fake-protocol-rpc" && v.method === "host.status"),
      "scanTestQuality({ rootDir }) must catch poisoned Desktop RPC method",
    );
  });
});
