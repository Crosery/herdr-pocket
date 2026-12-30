import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chooseRpcRoute } from "../src/lib/direct.ts";
import { isHostReachableViaRelay, shouldPreserveDirectAgentsOnRelaySnapshot } from "../src/lib/localDirectSync.ts";

describe("t080 desktop availability per-host relay reachability & local direct preservation", () => {
  it("routes over an open direct link when client WS is open but target host is offline on Relay", () => {
    const relayWsOpen = true;
    const hostOfflineOnRelay = isHostReachableViaRelay(relayWsOpen, false);
    assert.equal(hostOfflineOnRelay, false);
    assert.equal(
      chooseRpcRoute({
        linkOpen: true,
        relayReady: hostOfflineOnRelay,
        signalingMethod: false,
        preferRelay: false,
      }),
      "direct",
    );

    const hostOnlineOnRelay = isHostReachableViaRelay(relayWsOpen, true);
    assert.equal(hostOnlineOnRelay, true);
    assert.equal(
      chooseRpcRoute({
        linkOpen: true,
        relayReady: hostOnlineOnRelay,
        signalingMethod: false,
        preferRelay: true,
      }),
      "relay",
    );

    // Unknown host status before snapshot still permits Relay when WS is open.
    assert.equal(isHostReachableViaRelay(true, undefined), true);
    assert.equal(isHostReachableViaRelay(false, true), false);
  });

  it("preserves bootstrapped local direct host agents when Relay snapshot omits or empties the local host", () => {
    const decision = shouldPreserveDirectAgentsOnRelaySnapshot({
      incomingCount: 0,
      prevCount: 2,
      survivingLinkKind: "local",
      relayHostOnline: false,
    });
    assert.equal(decision.preservePrev, true);
    assert.equal(decision.triggerDirectPoll, true);
  });
});
