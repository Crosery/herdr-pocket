/**
 * T-071 Permanent Regression & Property Suite:
 * Guarantees that a local 127.0.0.1 host NEVER gets stranded at 0 agents when:
 * 1. Cloud Relay holds the host in a 30s grace window (`online: true`, `agents: []`).
 * 2. Cloud Relay marks the local host offline while `tryDirectAll` runs.
 * 3. Cloud Relay delivers an empty `snapshot` or `agents: []` frame while 127.0.0.1 is alive.
 * 4. Local CPU spikes briefly slow loopback WS dial (wider bootstrap budget + never masking
 *    loopback errors with Relay's misleading `"这台电脑现在不在线"`).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  DIAL_LOCAL_BOOTSTRAP_MS,
  LOCAL_DIRECT_BOOTSTRAP_TIMEOUT_MS,
  shouldAcceptDirectAgentsPollResult,
  shouldBootstrapLocalDirectOnOpen,
  shouldFallbackToRelayOfferOnLocalDialFail,
  shouldPollHostAgentsOverDirect,
  shouldPreserveDirectAgentsOnRelaySnapshot,
  shouldVerifyDirectBeforeEmptyRelayAgents,
} from "../src/lib/localDirectSync.ts";
import type { DirectLinkKind } from "../src/lib/direct.ts";

describe("T-071 Local 127.0.0.1 Host Agent Survival & Zero-Drop Invariants", () => {
  test("1. Opening 127.0.0.1 loopback triggers bootstrap whenever local agents are empty (even if Relay claims online=true)", () => {
    // Exact grace-window bug: Relay up, hasSnapshot=true, deviceOnline=true, relayHostOnline=true, YET currentAgentCount=0!
    assert.equal(
      shouldBootstrapLocalDirectOnOpen({
        linkKind: "local",
        relayUp: true,
        hasSnapshot: true,
        deviceOnline: true,
        relayHostOnline: true,
        currentAgentCount: 0,
      }),
      true,
      "opening 127.0.0.1 with 0 cached agents MUST immediately bootstrap local agents/spaces",
    );

    // Relay reports offline while store still shows online: MUST bootstrap.
    assert.equal(
      shouldBootstrapLocalDirectOnOpen({
        linkKind: "local",
        relayUp: true,
        hasSnapshot: true,
        deviceOnline: true,
        relayHostOnline: false,
        currentAgentCount: 12,
      }),
      true,
    );

    // Healthy steady state (Relay up + online + already has agents): skip redundant bootstrap.
    assert.equal(
      shouldBootstrapLocalDirectOnOpen({
        linkKind: "local",
        relayUp: true,
        hasSnapshot: true,
        deviceOnline: true,
        relayHostOnline: true,
        currentAgentCount: 12,
      }),
      false,
    );

    // Non-local links never invoke local loopback bootstrap.
    for (const kind of ["lan-p2p", "vpn-p2p", "webrtc-p2p"] as const) {
      assert.equal(
        shouldBootstrapLocalDirectOnOpen({
          linkKind: kind,
          relayUp: false,
          hasSnapshot: false,
          deviceOnline: false,
          relayHostOnline: false,
          currentAgentCount: 0,
        }),
        false,
      );
    }
  });

  test("2. Periodic direct poll force-heals 0-agent local host even when Relay grace window reports online=true", () => {
    assert.deepEqual(
      shouldPollHostAgentsOverDirect({
        linkOpen: true,
        linkKind: "local",
        relayUp: true,
        windowHidden: false,
        relayHostOnline: true,
        currentAgentCount: 0,
      }),
      { poll: true, force: true },
    );
    // Even if window is hidden/blurred momentarily, an empty local loopback host still self-heals.
    assert.deepEqual(
      shouldPollHostAgentsOverDirect({
        linkOpen: true,
        linkKind: "local",
        relayUp: true,
        windowHidden: true,
        relayHostOnline: true,
        currentAgentCount: 0,
      }),
      { poll: true, force: true },
    );
    // When local host already has agents and Relay is healthy & online, Relay push owns updates.
    assert.deepEqual(
      shouldPollHostAgentsOverDirect({
        linkOpen: true,
        linkKind: "local",
        relayUp: true,
        windowHidden: false,
        relayHostOnline: true,
        currentAgentCount: 35,
      }),
      { poll: false, force: false },
    );
    // Closed link never polls.
    assert.deepEqual(
      shouldPollHostAgentsOverDirect({
        linkOpen: false,
        linkKind: "local",
        relayUp: false,
        windowHidden: false,
        relayHostOnline: false,
        currentAgentCount: 0,
      }),
      { poll: false, force: false },
    );
  });

  test("3. Direct poll results are accepted whenever forced, Relay is offline, OR store is stuck at 0 agents", () => {
    assert.equal(
      shouldAcceptDirectAgentsPollResult({
        force: true,
        relayUp: true,
        relayHostOnline: true,
        currentAgentCount: 5,
        incomingAgentCount: 10,
      }),
      true,
    );
    assert.equal(
      shouldAcceptDirectAgentsPollResult({
        force: false,
        relayUp: true,
        relayHostOnline: true,
        currentAgentCount: 0,
        incomingAgentCount: 59,
      }),
      true,
      "non-empty direct list must heal a 0-agent store even if Relay reports online",
    );
    assert.equal(
      shouldAcceptDirectAgentsPollResult({
        force: false,
        relayUp: true,
        relayHostOnline: true,
        currentAgentCount: 59,
        incomingAgentCount: 59,
      }),
      false,
    );
  });

  test("4. Empty Relay agents frame & Relay snapshot never leave an open 127.0.0.1 host stuck at 0", () => {
    // Existing agents present: skip empty wipe AND confirm directly.
    assert.deepEqual(
      shouldVerifyDirectBeforeEmptyRelayAgents({
        fromDirect: false,
        incomingCount: 0,
        prevCount: 42,
        survivingLinkKind: "local",
      }),
      { skipEmptyApply: true, triggerDirectPoll: true },
    );
    // Previously wiped to 0 already: MUST STILL trigger direct poll for 127.0.0.1!
    assert.deepEqual(
      shouldVerifyDirectBeforeEmptyRelayAgents({
        fromDirect: false,
        incomingCount: 0,
        prevCount: 0,
        survivingLinkKind: "local",
      }),
      { skipEmptyApply: false, triggerDirectPoll: true },
    );
    // Direct link itself reporting 0 agents is authoritative (never recurses).
    assert.deepEqual(
      shouldVerifyDirectBeforeEmptyRelayAgents({
        fromDirect: true,
        incomingCount: 0,
        prevCount: 10,
        survivingLinkKind: "local",
      }),
      { skipEmptyApply: false, triggerDirectPoll: false },
    );

    // Relay snapshot in 30s grace window (`relayHostOnline: true`, `incomingCount: 0`):
    assert.deepEqual(
      shouldPreserveDirectAgentsOnRelaySnapshot({
        incomingCount: 0,
        prevCount: 35,
        survivingLinkKind: "local",
        relayHostOnline: true,
      }),
      { preservePrev: true, triggerDirectPoll: true },
    );
    assert.deepEqual(
      shouldPreserveDirectAgentsOnRelaySnapshot({
        incomingCount: 0,
        prevCount: 0,
        survivingLinkKind: "local",
        relayHostOnline: true,
      }),
      { preservePrev: false, triggerDirectPoll: true },
    );
  });

  test("5. Loopback bootstrap dial budgets & no misleading Relay offline fallback when Relay marks local host offline", () => {
    assert.ok(DIAL_LOCAL_BOOTSTRAP_MS >= 4_000, `expected >= 4000ms loopback dial budget, got ${DIAL_LOCAL_BOOTSTRAP_MS}`);
    assert.ok(
      LOCAL_DIRECT_BOOTSTRAP_TIMEOUT_MS >= 8_000,
      `expected >= 8000ms loopback bootstrap RPC budget, got ${LOCAL_DIRECT_BOOTSTRAP_TIMEOUT_MS}`,
    );
    assert.equal(
      shouldFallbackToRelayOfferOnLocalDialFail({ preferLoopback: true, relayUp: true, relayHostOnline: false }),
      false,
      "must not call Relay direct.offer when Relay already knows local host is offline",
    );
    assert.equal(
      shouldFallbackToRelayOfferOnLocalDialFail({ preferLoopback: true, relayUp: true, relayHostOnline: true }),
      true,
    );
    assert.equal(
      shouldFallbackToRelayOfferOnLocalDialFail({ preferLoopback: true, relayUp: false, relayHostOnline: undefined }),
      false,
    );
  });

  test("6. Property matrix: across all (relayUp x relayHostOnline x prevCount x linkKind), open 127.0.0.1 with 0 agents ALWAYS heals", () => {
    const kinds: DirectLinkKind[] = ["local", "lan-p2p", "vpn-p2p", "webrtc-p2p"];
    const onlineStates: Array<boolean | undefined> = [true, false, undefined];
    for (const linkKind of kinds) {
      for (const relayUp of [true, false]) {
        for (const relayHostOnline of onlineStates) {
          for (const windowHidden of [true, false]) {
            const poll = shouldPollHostAgentsOverDirect({
              linkOpen: true,
              linkKind,
              relayUp,
              windowHidden,
              relayHostOnline,
              currentAgentCount: 0,
            });
            if (linkKind === "local") {
              assert.equal(poll.poll, true, `open local loopback with 0 agents must ALWAYS poll (${JSON.stringify({ relayUp, relayHostOnline, windowHidden })})`);
              assert.equal(poll.force, true);
              const accepted = shouldAcceptDirectAgentsPollResult({
                force: poll.force,
                relayUp,
                relayHostOnline,
                currentAgentCount: 0,
                incomingAgentCount: 1,
              });
              assert.equal(accepted, true, "forced local poll result must always be accepted");
            }
          }
        }
      }
    }
  });

  test("7. Wiring contract: relay.ts & direct.ts delegate to localDirectSync and tryDirectAll always dials localId", () => {
    const relaySrc = readFileSync(new URL("../src/lib/relay.ts", import.meta.url), "utf8");
    const directSrc = readFileSync(new URL("../src/lib/direct.ts", import.meta.url), "utf8");
    assert.match(relaySrc, /shouldBootstrapLocalDirectOnOpen\(/);
    assert.match(relaySrc, /shouldPollHostAgentsOverDirect\(/);
    assert.match(relaySrc, /shouldAcceptDirectAgentsPollResult\(/);
    assert.match(relaySrc, /shouldVerifyDirectBeforeEmptyRelayAgents\(/);
    assert.match(relaySrc, /shouldPreserveDirectAgentsOnRelaySnapshot\(/);
    assert.match(relaySrc, /shouldFallbackToRelayOfferOnLocalDialFail\(/);
    assert.match(relaySrc, /if \(!triedLocal\) this\.tryLocalDirect\(\);/, "tryDirectAll must always dial localId even when Relay marks it offline");
    assert.match(directSrc, /DIAL_LOCAL_BOOTSTRAP_MS/, "DirectLink.openLocal must use wider loopback bootstrap budget");
  });
});
