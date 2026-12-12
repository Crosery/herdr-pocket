import assert from "node:assert/strict";
import test from "node:test";
import { PortalManager } from "../src/portal/index.ts";
import { type Agent } from "@herdr-pocket/protocol";

const agent: Agent = {
  key: "h/hc:a",
  deviceId: "h",
  localId: "a",
  source: "hc",
  harness: "codex",
  isShell: false,
  status: "working",
  updatedAt: 1,
};
test("only a unique agent task can supply frames, without a window or input privileges", async (t) => {
  const space = { id: 41, name: "Preview", createdBy: "agent", ownership: "agent", taskId: "original" };
  const agents = [agent, { ...agent, key: "h/hc:b", localId: "b" }];
  let reads = 0,
    stops = 0;
  const mgr = new PortalManager({
    hostId: () => "h",
    getAgents: () => agents,
    getTerminals: () => new Map(),
    getFilesOptions: () => ({ extraRoots: [] }),
    getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
    hasRemoteViewers: () => false,
    onPortalEvent: () => {},
    captureDeps: { platform: "linux", hasCmd: () => false },
    queryEgoTaskSpaces: async () => [space],
    openEgoPage: (target) => ({
      stop: () => {
        stops++;
      },
      async read() {
        reads++;
        assert.equal(target.spaceId, 41);
        assert.equal(target.taskId, "original");
        return {
          width: 800,
          height: 600,
          data: "frame",
          cursor: { x: 153, y: 222, viewportW: 800, viewportH: 600, op: "click", at: 42 },
        };
      },
    }),
  });
  t.after(() => mgr.stop());
  const attach = async (a: Agent) => {
    mgr.inspectToolCallForPortal(a, "run_command", {
      CommandLine: 'ego-browser nodejs -e "const task = await taskSpace(41);"',
    });
    for (let i = 0; i < 30 && !mgr.listPortals(a.key).length; i++) await new Promise((r) => setImmediate(r));
    return mgr.listPortals(a.key)[0];
  };
  const item = (await attach(agent))!;
  assert.equal(item.egoSpace?.pagePreview, true);
  assert.equal(item.canInteract, false);
  const [first, second] = await Promise.all([mgr.captureFrame(item.id), mgr.captureFrame(item.id)]);
  assert.equal(first.frame?.data, "frame");
  assert.equal(second.frame?.data, "frame");
  assert.equal(reads, 1);
  assert.equal(item.aiBrowserCursor?.x, 153);
  await assert.rejects(mgr.sendInput(item.id, { type: "clipboard", action: "set", text: "test" }));
  await assert.rejects(mgr.sendInput(item.id, { type: "text", text: "test" }));
  const other = await attach(agents[1]!);
  assert.ok(!other?.egoSpace?.pagePreview);
  mgr.closePortal(item.id);
  assert.equal(stops, 1);
  assert.equal((await mgr.captureFrame(item.id)).frame, null);
});
