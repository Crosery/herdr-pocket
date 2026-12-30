import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isMobileHostReachableViaRelay,
  reconcileMobileSnapshotWithDirect,
  shouldMobilePreferRelayOverDirect,
  shouldPreserveMobileDirectAgentsOnEmptyRelayFrame,
  verifyMobileDirectAgents,
} from "../src/lib/sessionSyncHelpers.ts";

describe("t080 mobile availability per-host relay reachability & surviving direct preservation", () => {
  it("routes over open 68ms WebRTC direct when host drops from Relay while client Relay WS stays open", () => {
    const relayOnlineByHost = new Map<string, boolean>([["host-a", true]]);
    const webrtcLink = { kind: "webrtc-p2p", getRttMs: () => 68 };

    const reachableBefore = isMobileHostReachableViaRelay(true, relayOnlineByHost, "host-a");
    assert.equal(reachableBefore, true);
    assert.equal(
      shouldMobilePreferRelayOverDirect({
        relayOpen: reachableBefore,
        hostId: "host-a",
        link: webrtcLink,
        relayRttMs: 12,
      }),
      true,
    );

    relayOnlineByHost.set("host-a", false);
    const reachableAfterDrop = isMobileHostReachableViaRelay(true, relayOnlineByHost, "host-a");
    assert.equal(reachableAfterDrop, false);
    assert.equal(
      shouldMobilePreferRelayOverDirect({
        relayOpen: reachableAfterDrop,
        hostId: "host-a",
        link: webrtcLink,
        relayRttMs: 12,
      }),
      false,
    );
  });

  it("preserves online status and agents across Relay empty-agents and offline snapshot when LAN direct is open", async () => {
    const relayOnlineByHost = new Map<string, boolean>();
    const direct = new Map<string, { open: boolean }>([["host-a", { open: true }]]);
    const agentA = { key: "host-a/hc:1", deviceId: "host-a" };

    assert.equal(
      shouldPreserveMobileDirectAgentsOnEmptyRelayFrame({
        incomingCount: 0,
        prevCount: 1,
        directOpen: true,
      }),
      true,
    );
    assert.equal(
      shouldPreserveMobileDirectAgentsOnEmptyRelayFrame({
        incomingCount: 0,
        prevCount: 1,
        directOpen: false,
      }),
      false,
    );

    const out = reconcileMobileSnapshotWithDirect({
      incomingDevices: [
        { id: "host-a", kind: "host", online: false },
        { id: "host-b", kind: "host", online: false },
      ],
      reconciledDevices: {
        "host-a": { id: "host-a", kind: "host", online: false },
        "host-b": { id: "host-b", kind: "host", online: false },
      },
      reconciledAgents: {},
      prevAgents: { "host-a": [agentA], "host-b": [{ key: "host-b/hc:1", deviceId: "host-b" }] },
      direct,
      relayOnlineByHost,
    });

    assert.equal(out.devices["host-a"]?.online, true);
    assert.equal(out.devices["host-b"]?.online, false);
    assert.equal(out.agents["host-a"]?.length, 1);
    assert.equal(out.agents["host-b"], undefined);
    assert.deepEqual(out.directRefreshIds, ["host-a"]);
    assert.equal(relayOnlineByHost.get("host-a"), false);
    assert.equal(relayOnlineByHost.get("host-b"), false);

    // Direct verification refreshes agents once and deduplicates concurrent probes.
    let calls = 0;
    const applied: Array<Array<{ key: string; deviceId?: string }>> = [];
    const busy = new Set<string>();
    const link = {
      open: true,
      call: async () => {
        calls += 1;
        return { agents: [{ key: "host-a/hc:2" }] };
      },
    };
    verifyMobileDirectAgents<{ key: string; deviceId?: string }>({
      hostId: "host-a",
      link,
      isCurrent: () => true,
      busy,
      apply: (list) => applied.push(list),
    });
    verifyMobileDirectAgents<{ key: string; deviceId?: string }>({
      hostId: "host-a",
      link,
      isCurrent: () => true,
      busy,
      apply: (list) => applied.push(list),
    });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(calls, 1);
    assert.deepEqual(applied, [[{ key: "host-a/hc:2", deviceId: "host-a" }]]);
    assert.equal(busy.size, 0);
  });
});
