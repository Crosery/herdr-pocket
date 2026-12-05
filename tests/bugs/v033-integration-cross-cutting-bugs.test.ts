import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "node:test";

const ROOT = resolve(import.meta.dirname, "..", "..");
const readRepo = (rel: string) => readFileSync(resolve(ROOT, rel), "utf8");

describe("B-330-INT-01 [Issue #19 P1-7/P2-5]: unconditional CU bridge, fail-closed hostd/relay viewer gate & strict protocol actor", () => {
  test("host.ts starts CU bridge unconditionally and enforces fail-closed caller?.kind !== 'viewer'", () => {
    const hostSrc = readRepo("apps/hostd/src/host.ts");
    const bridgeFnIdx = hostSrc.indexOf("private ensureResidentComputerUseBridge(): void");
    assert.ok(bridgeFnIdx >= 0, "ensureResidentComputerUseBridge must exist");
    const bridgeFnBody = hostSrc.slice(bridgeFnIdx, bridgeFnIdx + 500);
    assert.equal(
      bridgeFnBody.includes("!isComputerUseEnabled()"),
      false,
      "ensureResidentComputerUseBridge must NOT gate bridge startup on isComputerUseEnabled()",
    );

    // Zero fail-open `if (caller && caller.kind !== "viewer")` guards remaining in host.ts
    assert.equal(
      hostSrc.includes('if (caller && caller.kind !== "viewer")'),
      false,
      "host.ts must not contain fail-open caller && caller.kind !== viewer checks",
    );

    for (const method of ["cu.install", "cu.setEnabled", "cu.takeover", "cu.resume", "cu.stop"]) {
      const idx = hostSrc.indexOf(`"${method}": async`);
      assert.ok(idx >= 0, `host.ts must implement ${method}`);
      const snippet = hostSrc.slice(idx, idx + 360);
      assert.ok(
        snippet.includes('caller?.kind !== "viewer"'),
        `${method} must enforce fail-closed caller?.kind !== "viewer"`,
      );
      if (method === "cu.setEnabled") {
        assert.ok(
          snippet.includes('p?.actor !== "user"'),
          "cu.setEnabled must also enforce runtime actor === 'user' check",
        );
      }
    }
  });

  test("protocol requires actor: 'user' (non-optional) on cu.install/setEnabled/takeover/resume/stop and relay guards all 5", () => {
    const protoSrc = readRepo("packages/protocol/src/index.ts");
    const relaySrc = readRepo("apps/relay/src/server.ts");

    for (const method of ["cu.install", "cu.setEnabled", "cu.takeover", "cu.resume", "cu.stop"]) {
      const idx = protoSrc.indexOf(`"${method}": {`);
      assert.ok(idx >= 0, `protocol must define ${method}`);
      const block = protoSrc.slice(idx, idx + 360);
      assert.ok(block.includes('actor: "user"'), `${method} params must require actor: "user"`);
      assert.equal(block.includes('actor?: "user"'), false, `${method} params must NOT leave actor optional`);
      assert.ok(relaySrc.includes(`"${method}"`), `relay server.ts must declare ${method}`);
    }
    const viewerSetMatch = /const VIEWER_ONLY_RPC = new Set\(\[([^\]]+)\]\)/.exec(relaySrc);
    assert.ok(viewerSetMatch, "relay VIEWER_ONLY_RPC set must exist");
    for (const method of ["cu.install", "cu.setEnabled", "cu.takeover", "cu.resume", "cu.stop"]) {
      assert.ok(viewerSetMatch[1]!.includes(`"${method}"`), `VIEWER_ONLY_RPC must include ${method}`);
    }
  });
});

describe("B-330-INT-02 [Issue #19 P1-8]: PluginsPane remote host toggle & force:true update", () => {
  test("PluginsPane toggles remote host via cu.setEnabled and passes force:true when updating installed runtime", () => {
    const src = readRepo("apps/desktop/src/views/settings/PluginsPane.tsx");
    assert.ok(src.includes('rpcCall(targetCuHostId, "cu.setEnabled"'), "remote host switch must call cu.setEnabled");
    assert.ok(
      src.includes("checked={isRemoteCuHost ? Boolean(cuStatus?.enabled) : cfg.plugins.computerUse}"),
      "modal switch must reflect remote cuStatus.enabled when targeting a remote host",
    );
    assert.ok(
      src.includes("handleInstallOpenCuRuntime(Boolean(cuStatus?.installed))"),
      "update runtime button must pass force=true when already installed",
    );
    assert.ok(
      src.includes("...(force ? { force: true } : {})"),
      "handleInstallOpenCuRuntime must forward force: true to cu.install",
    );
  });
});

describe("B-330-INT-03 [Workstream D]: ChatTimeline exposes per-user-message rewind trigger wired from AgentsView", () => {
  test("UserRowItem renders disabled-when-working RotateCcw rewind button and AgentsView wires handleRewindToMessage", () => {
    const timelineSrc = readRepo("apps/desktop/src/components/ChatTimeline.tsx");
    const agentsSrc = readRepo("apps/desktop/src/views/AgentsView.tsx");
    assert.ok(timelineSrc.includes('aria-label="回退到此处"'), "UserRowItem must expose rewind action");
    assert.ok(timelineSrc.includes("disabled={isWorking}"), "UserRowItem rewind action must disable while busy");
    assert.ok(timelineSrc.includes("onRewindToMessage(row.id)"), "UserRowItem must pass row.id to onRewindToMessage");
    assert.ok(
      agentsSrc.includes("onRewindToMessage={!agent.isShell && !activeSub ? handleRewindToMessage : undefined}"),
      "AgentsView must wire handleRewindToMessage only for non-shell main conversations",
    );
  });
});
