import test from "node:test";
import assert from "node:assert/strict";
import { CdpBrowserPool } from "../src/portal/cdpBrowser.ts";
import { AiBrowserEngine, buildPageHelperBootstrap } from "../src/aiBrowserEngine.ts";
import { runInNewContext } from "node:vm";

test("out-of-order explicit creations never become popups and unrelated tabs survive", async () => {
  const pool = new CdpBrowserPool();
  const seen: string[] = [];
  pool.onPopupCreated((p) => seen.push(p.targetId));
  const pending: Array<(r: { targetId: string }) => void> = [];
  pool["browserCdpRaw"] = async () => new Promise((resolve) => pending.push(resolve));
  const create = () => pool["createPageTarget"]({ url: "about:blank", browserContextId: "test" });
  const announce = (targetId: string, openerId?: string) =>
    pool["handleBrowserWsMessage"](
      JSON.stringify({
        method: "Target.targetCreated",
        params: { targetInfo: { type: "page", browserContextId: "test", targetId, openerId, url: "about:blank" } },
      }),
    );
  const a = create(),
    b = create();
  announce("one");
  announce("child", "parent");
  announce("external");
  announce("gone");
  pool["handleBrowserWsMessage"](JSON.stringify({ method: "Target.targetDestroyed", params: { targetId: "gone" } }));
  pending[1]!({ targetId: "two" });
  await b;
  announce("two");
  pending[0]!({ targetId: "one" });
  await a;
  assert.deepEqual(seen, ["child", "external"]);
});

test("selector waits are read-only and distinguish hidden, visible, attached and detached", async (t) => {
  const engine = new AiBrowserEngine({});
  t.after(() => engine.shutdown());
  const spaceId = "fixture";
  const agentKey = "test";
  const sp = {
    id: spaceId,
    ownership: "agentWorking",
    pool: { get: () => undefined },
    pages: [{ label: "p1" }],
    activePageLabel: "p1",
    agentKey,
  };
  const calls: any[] = [];
  Object.assign(engine, {
    spaces: new Map([[spaceId, sp]]),
    act: async (p: unknown) => {
      calls.push(p);
      return { ok: true };
    },
  });
  const page = `const p=(await taskSpace('fixture')).page('p1');`;
  for (const state of ["attached", "visible", "hidden", "detached"]) {
    const r = await engine.runScript({
      scriptApi: "v2",
      agentKey,
      spaceId,
      script: page + `await p.waitForSelector('#x',{state:'${state}',timeout:100});`,
    });
    assert.ok(r.ok, r.error);
    const call = calls.pop();
    assert.equal(call.waitKind, "function");
    for (const current of ["visible", "hidden", "detached"]) {
      const el =
        current === "detached"
          ? null
          : {
              isConnected: true,
              getBoundingClientRect: () => ({ width: 5, height: 5 }),
              ownerDocument: { defaultView: { getComputedStyle: () => ({ visibility: current }) } },
            };
      const helper = runInNewContext(buildPageHelperBootstrap(), { window: {} });
      helper.resolveSelector = () => el;
      const ok = runInNewContext(call.expression, { window: { __hpCdpHelper: helper } });
      assert.equal(ok, state === "attached" ? !!el : state === "hidden" ? current !== "visible" : state === current);
    }
  }
  Object.assign(engine, { act: async () => ({ ok: false, note: "timeout" }) });
  const fail = await engine.runScript({
    scriptApi: "v2",
    agentKey,
    spaceId,
    script: page + `await p.waitForSelector('#x',{state:'hidden'});`,
  });
  assert.equal(fail.ok, false);
});
