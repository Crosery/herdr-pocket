import assert from "node:assert/strict";
import { test } from "node:test";
import { shouldDeferLocalLongRpcEvictionToPing } from "../src/lib/direct.ts";

test("shouldDeferLocalLongRpcEvictionToPing refuses to defer on unverified client->host loopback sockets", () => {
  assert.equal(
    shouldDeferLocalLongRpcEvictionToPing({
      transportKind: "ws",
      linkKind: "local",
      method: "session.children",
      wsOpen: true,
      missedPongs: 0,
      bufferedBytes: 0,
      hasProvenBidirectional: false,
    }),
    false,
    "a newly opened loopback socket that has never returned a pong or rpc_result must still evict on timeouts",
  );

  assert.equal(
    shouldDeferLocalLongRpcEvictionToPing({
      transportKind: "ws",
      linkKind: "local",
      method: "session.events",
      wsOpen: true,
      missedPongs: 1,
      bufferedBytes: 0,
      hasProvenBidirectional: true,
    }),
    true,
    "an established bidirectionally proven loopback socket must defer slow history-read teardown to the ping watchdog",
  );
});
