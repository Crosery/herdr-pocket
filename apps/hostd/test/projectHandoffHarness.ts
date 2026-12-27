import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  agentKey, type Agent, type HerdrDocSpace, type ProjectHandoffLease, type ProjectStatusTarget,
} from "@herdr-pocket/protocol";
import type { HostOptions } from "../src/host.ts";
import type { HcTerminal } from "../src/hc.ts";
import { ownerHost } from "./ownerOperationsHarness.ts";

/** No PTY, process launch or real user session: exercise the actual Host RPC,
 * project document, folder ownership, send queue, and both paste boundaries. */
export function handoffHost(t: TestContext, opts: Partial<HostOptions> = {}) {
  const f = ownerHost(t, opts);
  const { host, base, rpc } = f;
  const deviceId = opts.config?.deviceId || f.deviceId;
  const root = join(base, "work");
  const other = join(base, "other");
  for (const path of [root, other]) mkdirSync(path);
  function member(status: Agent["status"], cwd = root) {
    const localId = randomUUID();
    // Synthetic, unique identities for an owning shell and a distinct foreground.
    const pid = host.hc.terminals.size * 2 + 1;
    const programPid = pid + 1;
    const term: HcTerminal = {
      address: localId, pid, created_ms: Date.now(), state: "live", cwd,
      argv: ["codex"], foreground: { argv: ["codex"], pid: programPid, cwd },
      status: { state: status, app: "codex" }, turn: 1,
    };
    const agent: Agent = {
      key: agentKey(deviceId, "hc", localId), deviceId, source: "hc", localId, harness: "codex",
      status, cwd, isShell: false, turn: 1, sessionKey: randomUUID(), updatedAt: Date.now(), programPid,
    };
    host.hc.terminals.set(localId, term);
    host.agents.push(agent);
    return { term, agent };
  }
  const main = member("working"), idle = member("idle"), outside = member("idle"), otherWorktree = member("done", other);
  function space(members: typeof main[]): HerdrDocSpace {
    return { id: randomUUID(), name: "同名空间", folder: root, tabs: members.map(({ agent }) => ({
      id: randomUUID(), name: "会话", root: { id: randomUUID(), type: "block", content: { terminal: agent.localId } },
    })) };
  }
  const selected = space([main, idle, otherWorktree]);
  const sameFolder = space([outside]);
  const doc = { version: 1, value: { spaces: [sameFolder, selected] } };
  host.hc.docGet = async () => structuredClone(doc);
  host.hc.listAll = async () => structuredClone([...host.hc.terminals.values()]);
  const writes: { to: string; task: string }[] = [], submits: string[] = [];
  const hooks: { beforePaste?: () => void | Promise<void>; beforeEnter?: () => void | Promise<void> } = {};
  host.hc.send = async (to, task, enter, options, inspected) => {
    assert.equal(enter, true);
    assert.equal(inspected?.address, to);
    assert.equal(options?.harness, "codex");
    assert.ok(options?.checkTarget && options.verifyForeground);
    await hooks.beforePaste?.();
    await options.verifyForeground();
    options.checkTarget();
    writes.push({ to, task });
    await hooks.beforeEnter?.();
    await options.verifyForeground();
    options.checkTarget();
    submits.push(to);
  };
  const target = { spaceId: selected.id, repoPath: root };
  const prepare = (binding: ProjectStatusTarget = target) => rpc("relay", "workspace.projectHandoff", { stage: "prepare", target: binding });
  const task = "核对当前工作区的测试状态，只读检查";
  const submit = (lease: ProjectHandoffLease, prompt = task) => rpc("relay", "workspace.projectHandoff", {
    stage: "submit", agent: lease.agent, leaseId: lease.leaseId, task: prompt,
  });
  return { ...f, deviceId, root, other, prepare, submit, target, task, doc, selected, sameFolder,
    main, idle, outside, otherWorktree, member, writes, submits, hooks };
}
