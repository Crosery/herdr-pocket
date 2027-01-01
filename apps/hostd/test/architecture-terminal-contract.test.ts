import assert from "node:assert/strict";
import { test } from "node:test";
import type { HcTerminal } from "../src/hc.ts";
import { guardAgentPaste, type AgentPasteOptions } from "../src/hcWriteGuard.ts";

test("terminal inspection requires a fresh foreground match even with a matching subscription", async () => {
  const target: HcTerminal = {
    address: "terminal", state: "live", pid: process.ppid,
    foreground: { pid: process.pid, argv: ["codex"] },
  };
  let observed: HcTerminal | undefined = target;
  const accepted: HcTerminal[] = [];
  const opts: AgentPasteOptions = { checkInspected: (current) => { accepted.push(current); } };
  guardAgentPaste({
    terminals: new Map([[target.address, target]]),
    async inspectTerminal(address) {
      assert.equal(address, target.address);
      return observed;
    },
  }, target.address, target, opts);
  const verify = async () => opts.verifyForeground!();
  await verify();
  observed = { ...target, foreground: { ...target.foreground, argv: ["sh"] } };
  await assert.rejects(verify, /agent foreground changed/);
  observed = undefined;
  await assert.rejects(verify, /agent foreground changed/);
  assert.deepEqual(accepted, [target]);
});
