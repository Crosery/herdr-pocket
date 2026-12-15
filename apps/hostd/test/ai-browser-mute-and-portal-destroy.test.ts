import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PortalItem } from "@herdr-pocket/protocol";
import { buildChromiumLaunchArgs } from "../src/portal/cdpBrowser.ts";
import { PortalManager } from "../src/portal/index.ts";

describe("AI Browser default audio muting & Portal destroy-on-close", () => {
  it("buildChromiumLaunchArgs enables --mute-audio by default for headless AI browser while honoring explicit muteAudio=false and headed=true", () => {
    const defaultHeadless = buildChromiumLaunchArgs({
      isHeadlessShell: false,
      runtimeDir: "/tmp/hp-mute-test",
      viewportW: 1280,
      viewportH: 820,
      needsNoSandbox: false,
    });
    assert.equal(
      defaultHeadless.includes("--mute-audio"),
      true,
      "headless AI browser MUST pass --mute-audio by default so background browsing stays silent",
    );

    const explicitUnmuted = buildChromiumLaunchArgs({
      isHeadlessShell: false,
      runtimeDir: "/tmp/hp-mute-test",
      viewportW: 1280,
      viewportH: 820,
      needsNoSandbox: false,
      muteAudio: false,
    });
    assert.equal(explicitUnmuted.includes("--mute-audio"), false);

    const headed = buildChromiumLaunchArgs({
      isHeadlessShell: false,
      runtimeDir: "/tmp/hp-mute-test",
      viewportW: 1280,
      viewportH: 820,
      needsNoSandbox: false,
      headed: true,
      muteAudio: true,
    });
    assert.equal(headed.includes("--mute-audio"), false);
  });

  it("PortalManager.closePortal destroys backing OpenCU and AI Browser sessions ONLY when destroyBackingSession=true (viewer close)", () => {
    const pm = new PortalManager({
      hostId: () => "host-a",
      getAgents: () => [],
      getTerminals: () => new Map(),
      getFilesOptions: () => ({}),
      getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
      hasRemoteViewers: () => false,
      onPortalEvent: () => {},
    });

    const closedCuSessions: string[] = [];
    const destroyedSpaces: Array<{ spaceId: string; reason: string }> = [];

    (pm as unknown as { computerUseEngine?: { closeSession: (id: string) => Promise<void> } }).computerUseEngine = {
      closeSession: async (id: string) => {
        closedCuSessions.push(id);
      },
    };
    (pm as unknown as { aiBrowserEngine?: { destroySpace: (id: string, reason?: string) => boolean } }).aiBrowserEngine = {
      destroySpace: (spaceId: string, reason = "") => {
        destroyedSpaces.push({ spaceId, reason });
        return true;
      },
    };

    const itemsMap = (pm as unknown as { items: Map<string, PortalItem> }).items;
    const cuItem: PortalItem = {
      id: "ptl-cu-sess-1",
      hostId: "host-a",
      agentKey: "__assistant__",
      kind: "window",
      title: "Google Chrome · macOS 后台",
      canInteract: true,
      createdAt: 1,
      updatedAt: 2,
      computerUse: {
        sessionId: "sess-1",
        platform: "macos",
        mode: "background",
        ownership: "stoppedByPerson",
        targetApp: "Google Chrome",
      },
    };
    const aibItem: PortalItem = {
      id: "ptl-aib-space-9",
      hostId: "host-a",
      agentKey: "__assistant__",
      kind: "browser",
      title: "X",
      canInteract: true,
      createdAt: 1,
      updatedAt: 2,
      aiBrowserSpaceId: "space-9",
      aiBrowserOwnership: "agentWorking",
    };

    // Case 1: non-viewer closePortal (default / destroyBackingSession=false) must NOT destroy backing OpenCU session.
    itemsMap.set(cuItem.id, cuItem);
    pm.closePortal(cuItem.id, { destroyBackingSession: false });
    assert.equal(itemsMap.has(cuItem.id), false);
    assert.deepEqual(closedCuSessions, []);

    // Case 2: human viewer closePortal (destroyBackingSession=true) destroys both OpenCU stopped session and AI Browser space.
    itemsMap.set(cuItem.id, cuItem);
    itemsMap.set(aibItem.id, aibItem);
    pm.closePortal(cuItem.id, { destroyBackingSession: true });
    pm.closePortal(aibItem.id, { destroyBackingSession: true });
    assert.deepEqual(closedCuSessions, ["sess-1"]);
    assert.deepEqual(destroyedSpaces, [{ spaceId: "space-9", reason: "user_closed" }]);
    pm.stop();
  });
});
