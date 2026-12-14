import assert from "node:assert/strict";
import test from "node:test";
import { PORTAL_HEARTBEAT_MS, portalFrameAckBudgetMs } from "../src/index.ts";

test("only valid cumulative portal receipts get a deadline tied to the next host probe", () => {
  const receipt = { portalId: "view", input: { type: "ack", seq: 1 } };
  assert.equal(PORTAL_HEARTBEAT_MS, 400);
  for (const route of ["local", "lan-p2p"] as const) {
    assert.equal(portalFrameAckBudgetMs("portal.input", receipt, route), PORTAL_HEARTBEAT_MS / 2);
  }
  for (const route of ["vpn-p2p", "relay"] as const) {
    assert.equal(portalFrameAckBudgetMs("portal.input", receipt, route), PORTAL_HEARTBEAT_MS);
  }
  for (const params of [undefined, null, {}, { input: null }, { input: { type: "wheel", seq: 1 } }]) {
    assert.equal(portalFrameAckBudgetMs("portal.input", params, "lan-p2p"), null);
  }
  for (const seq of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "2"]) {
    const params = { ...receipt, input: { type: "ack", seq } };
    assert.equal(portalFrameAckBudgetMs("portal.input", params, "relay"), null);
  }
  for (const method of ["terminal.input", "portal.frame", "portal.list"] as const) {
    assert.equal(portalFrameAckBudgetMs(method, receipt, "lan-p2p"), null);
  }
});
