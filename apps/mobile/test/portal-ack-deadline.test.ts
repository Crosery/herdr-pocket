import assert from "node:assert/strict";
import test from "node:test";
import type { MobileRtc } from "../src/lib/mobileRtc.ts";

const nodeModule = "node:module",
  nodeTest = "node:test";
const { registerHooks } = await import(nodeModule);
const { mock } = await import(nodeTest);
const protocol = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const hooks = registerHooks({
  resolve(id: string, ctx: object, next: (id: string, ctx: object) => { url: string }) {
    return next(id === "@herdr-pocket/protocol" ? protocol : id, ctx);
  },
});
const { DirectLink } = await import("../src/lib/direct.ts");
hooks.deregister();

test("a mobile frame receipt expires by the next heartbeat without retiring the data channel or changing wheel timeouts", async () => {
  const clock = mock.timers;
  clock.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1000 });
  const ids: string[] = [];
  const rtc = {
    open: true,
    onFrame: (_frame: object) => {},
    send(s: string) {
      const frame = JSON.parse(s);
      if (frame.type === "rpc") ids.push(frame.id);
      return "sent";
    },
    close() {},
  };
  const link = DirectLink.fromRtc("host-a", rtc as unknown as MobileRtc, { onClose: () => {}, onStream: () => {} });
  try {
    const results: string[] = [];
    const issue = (input: object, timeout = 4000) =>
      link.call("portal.input", { portalId: "view", input }, timeout).then(
        () => results.push("ok"),
        (e) => results.push(e.code),
      );
    for (let seq = 1; seq <= 4; seq++) {
      void issue({ type: "ack", seq });
      clock.tick(400);
      await Promise.resolve();
      assert.equal(results.length, seq, "a missing reply must not hold another 4s");
      assert.equal(results.at(-1), "timeout");
      assert.equal(link.open, true);
    }
    const wheel = issue({ type: "wheel", nx: 0.5, ny: 0.5, deltaX: 0, deltaY: 1 });
    for (const id of ids.slice(0, -1)) rtc.onFrame({ type: "rpc_result", id, result: {} });
    clock.tick(1000);
    await Promise.resolve();
    assert.equal(results.length, 4);
    rtc.onFrame({ type: "rpc_result", id: ids.at(-1), result: {} });
    await wheel;
    assert.equal(results.at(-1), "ok");
    assert.equal(ids.length, 5);
    const short = issue({ type: "ack", seq: 6 }, 20);
    clock.tick(20);
    await short;
    assert.equal(results.at(-1), "timeout");
  } finally {
    link.close();
    clock.reset();
  }
});
