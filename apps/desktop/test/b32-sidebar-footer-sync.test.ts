/**
 * Regression suite for B32 Desktop Sidebar vs Bottom Status Telemetry Sync:
 * - Verifies `selectVisibleFleetAgents` and `summarizeFleetTelemetry` match `ShellSidebar`
 *   on total visible agents (`Agent 25` vs `25 会话`, including `exitedToShell` and respecting
 *   `showShells` + `isAgentHiddenBySpaceClose`) and working count (`运行中 4` vs `4 运行`,
 *   including Swarm coordinators with `subagentsWorking > 0` on online hosts).
 * - Renders `StatusRightTelemetry` in real Headless Chromium (Light & Dark themes) and verifies
 *   exact visible pill text (`4 运行 · 2/2 设备`), zero clipping, `elementFromPoint` hit-test,
 *   and zero console/page errors.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Agent, Device, SpaceInfo } from "@herdr-pocket/protocol";
import { selectVisibleFleetAgents, summarizeFleetTelemetry } from "../src/shell/fleetSummary.ts";
import { listGroup } from "../src/shell/agentInfo.ts";
import { runRendererProbe } from "./_v0347Renderer.mjs";

function makeDevice(id: string, online = true): Device {
  return { id, name: id, kind: "host", online, createdAt: 1, lastSeenAt: 1 };
}

function makeAgent(id: string, deviceId: string, overrides: Partial<Agent> = {}): Agent {
  return {
    key: `${deviceId}/hc:${id}`,
    localId: id,
    deviceId,
    source: "hc",
    harness: "antigravity",
    title: `Agent ${id}`,
    status: "idle",
    updatedAt: 1_000,
    ...overrides,
  };
}

describe("B32 Sidebar & Footer Fleet Telemetry Parity", () => {
  test("summarizeFleetTelemetry matches ShellSidebar Agent 25 / 运行中 4 with Swarm coordinators & exitedToShell", () => {
    const devicesMap: Record<string, Device> = {
      h1: makeDevice("h1", true),
      h2: makeDevice("h2", true),
    };
    const spacesMap: Record<string, SpaceInfo[]> = {};

    // 4 Swarm coordinators whose main status is idle/done while subagentsWorking > 0 (1/16, 4/59, 3/12, 1/8)
    const swarms: Agent[] = [
      makeAgent("s1", "h1", { status: "idle", subagentsWorking: 1, subagentsTotal: 16 }),
      makeAgent("s2", "h1", { status: "done", subagentsWorking: 4, subagentsTotal: 59 }),
      makeAgent("s3", "h2", { status: "idle", subagentsWorking: 3, subagentsTotal: 12 }),
      makeAgent("s4", "h2", { status: "idle", subagentsWorking: 1, subagentsTotal: 8 }),
    ];
    // 20 idle non-shell agents + 1 exitedToShell agent = 25 visible non-shell agents total
    const idleAgents = Array.from({ length: 20 }, (_, i) => makeAgent(`i${i}`, i < 10 ? "h1" : "h2"));
    const exited = makeAgent("ex1", "h1", { status: "idle", exitedToShell: true });
    // 2 plain shells (hidden when showShells = false)
    const shells = [
      makeAgent("sh1", "h1", { harness: "zsh", isShell: true }),
      makeAgent("sh2", "h2", { harness: "zsh", isShell: true }),
    ];

    const agentsMap: Record<string, Agent[]> = {
      h1: [...swarms.slice(0, 2), ...idleAgents.slice(0, 10), exited, shells[0]!],
      h2: [...swarms.slice(2), ...idleAgents.slice(10), shells[1]!],
    };

    const visible = selectVisibleFleetAgents(agentsMap, spacesMap, { showShells: false });
    const sidebarWorking = visible.filter((a) => listGroup(a, devicesMap) === "working");
    const summary = summarizeFleetTelemetry({
      agentsMap,
      devicesMap,
      spacesMap,
      focusedAgentKey: swarms[0]!.key,
      showShells: false,
    });

    assert.equal(summary.totalAgents, 25);
    assert.equal(summary.totalAgents, visible.length, "footer totalAgents must match sidebar Agent N");
    assert.equal(summary.working.length, 4);
    assert.equal(summary.working.length, sidebarWorking.length, "footer working count must match sidebar 运行中 K");
    assert.equal(summary.onlineCount, 2);
    assert.equal(summary.totalHosts, 2);
    assert.equal(summary.focusedAgent?.key, swarms[0]!.key);

    // With showShells: true, both shells are counted in parity with sidebar.
    const withShells = summarizeFleetTelemetry({
      agentsMap,
      devicesMap,
      spacesMap,
      showShells: true,
    });
    assert.equal(withShells.totalAgents, 27);
  });

  test("summarizeFleetTelemetry excludes offline hosts and errored agents from working & actionable blocked counts", () => {
    const devicesMap: Record<string, Device> = {
      onlineHost: makeDevice("onlineHost", true),
      offlineHost: makeDevice("offlineHost", false),
    };
    const agentsMap: Record<string, Agent[]> = {
      onlineHost: [
        makeAgent("err-sub", "onlineHost", { status: "idle", errored: true, subagentsWorking: 2 }),
        makeAgent("err-blk", "onlineHost", {
          status: "blocked",
          errored: true,
          statusKind: "permission",
          interaction: { kind: "permission", source: "terminal", prompt: "Allow?" },
        }),
        makeAgent("real-blk", "onlineHost", {
          status: "blocked",
          statusKind: "permission",
          interaction: { kind: "permission", source: "terminal", prompt: "Allow?" },
        }),
      ],
      offlineHost: [
        makeAgent("off-work", "offlineHost", { status: "working", subagentsWorking: 3 }),
      ],
    };

    const summary = summarizeFleetTelemetry({
      agentsMap,
      devicesMap,
      spacesMap: {},
      showShells: false,
    });

    assert.equal(summary.working.length, 0, "offline and errored agents must never inflate working count");
    assert.deepEqual(summary.blocked.map((a) => a.localId), ["real-blk"]);
  });

  test("StatusRightTelemetry real-browser probe renders Swarm subagent working count with zero clipping/occlusion", async (t) => {
    const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { StatusRightTelemetry } from "/src/components/StatusRightTelemetry.tsx";
import { liveStore, settingsStore } from "/src/lib/store.ts";
const root = createRoot(document.getElementById("test"));
const d1 = { id: "h1", name: "Host One", online: true, kind: "host", createdAt: 1, lastSeenAt: 1 };
const d2 = { id: "h2", name: "Host Two", online: true, kind: "host", createdAt: 1, lastSeenAt: 1 };
const mk = (id, dev, extra = {}) => ({
  key: dev + "/hc:" + id, localId: id, deviceId: dev, source: "hc",
  harness: "antigravity", title: "Agent " + id, status: "idle", updatedAt: 1000, ...extra,
});
window.run = (withSwarmWorking) => {
  const swarms = withSwarmWorking
    ? [
        mk("s1", "h1", { subagentsWorking: 1, subagentsTotal: 16 }),
        mk("s2", "h1", { status: "done", subagentsWorking: 4, subagentsTotal: 59 }),
        mk("s3", "h2", { subagentsWorking: 3, subagentsTotal: 12 }),
        mk("s4", "h2", { subagentsWorking: 1, subagentsTotal: 8 }),
      ]
    : [mk("s1", "h1"), mk("s2", "h1"), mk("s3", "h2"), mk("s4", "h2")];
  const rest = Array.from({ length: 20 }, (_, i) => mk("i" + i, i < 10 ? "h1" : "h2"));
  const exited = mk("ex1", "h1", { exitedToShell: true });
  const shell = mk("sh1", "h1", { harness: "zsh", isShell: true });
  flushSync(() => {
    settingsStore.set({ showShells: false });
    liveStore.set({
      devices: { h1: d1, h2: d2 },
      agents: {
        h1: [...swarms.slice(0, 2), ...rest.slice(0, 10), exited, shell],
        h2: [...swarms.slice(2), ...rest.slice(10)],
      },
      spaces: {},
    });
    root.render(h("div", { style: { padding: "24px", display: "flex", justifyContent: "flex-end" } }, h(StatusRightTelemetry, { hosts: [] })));
  });
  const btn = document.querySelector('[data-testid="status-fleet-pill"]');
  const r = btn.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return {
    text: (btn.textContent || "").trim(),
    isWorking: btn.classList.contains("is-working"),
    inBounds: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight,
    hitSelf: Boolean(hit && (hit === btn || btn.contains(hit))),
  };
};
`;
    await runRendererProbe(
      t,
      { entry, entries: ["src/components/StatusRightTelemetry.tsx", "src/shell/fleetSummary.ts"] },
      async (page) => {
        const active = await page.evalJson("run(true)");
        assert.equal(active.text, "4 运行 · 2/2 设备");
        assert.equal(active.isWorking, true);
        assert.equal(active.inBounds, true);
        assert.equal(active.hitSelf, true);

        const idle = await page.evalJson("run(false)");
        assert.equal(idle.text, "25 会话 · 2/2 设备");
        assert.equal(idle.isWorking, false);
        assert.equal(idle.inBounds, true);
        assert.equal(idle.hitSelf, true);
      },
    );
  });
});
