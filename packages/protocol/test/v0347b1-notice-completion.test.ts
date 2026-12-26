import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Agent, type Notice, type NoticeCompletionMember, isSubagentLikeAgent, noticeCompletionMember, noticeIdentity,
} from "../src/index.ts";

const root: Agent = {
  deviceId: "host", key: "host/hc:main", localId: "main", source: "hc", harness: "codex",
  sessionKey: "codex:repo:main", status: "done", statusSince: Date.now(), isShell: false, updatedAt: Date.now(),
};

test("structural worker evidence is shared; a colon, workspace or child count is not ancestry", () => {
  for (const child of [
    { isSubagent: true }, { parent: "root" }, { parentSessionKey: "root" }, { parentAgentKey: "host/hc:root" },
    { role: "helper" }, { sessionKey: "claude:main:sub:qa" }, { sessionKey: "codex:main:subagent:qa" },
    { sessionKey: "agy-swarm-qa" }, { key: "host/subagent" }, { title: "子代理 · 检查" }, { name: "swarm-review" },
    { cwd: "/workspace/worktrees/project/swarm-review" }, { where: "子 Agent" }, { localId: "sub-agent" },
  ]) {
    const a = { ...root, ...child };
    assert.equal(isSubagentLikeAgent(a), true, JSON.stringify(child));
    assert.equal(noticeCompletionMember(a).isSubagent, true);
  }
  for (const fields of [
    {}, { sessionKey: "claude:repo:main" }, { cwd: "/workspace/subagent-notes" }, { role: "coordinator" },
    { parent: " " }, { subagents: 1, subagentsWorking: 1 }, { key: "subagent/hc:main" },
  ]) {
    const a = { ...root, ...fields };
    assert.equal(isSubagentLikeAgent(a), false);
    assert.ok(!("isSubagent" in noticeCompletionMember(a)));
  }
  assert.equal(isSubagentLikeAgent(null), false);
});

test("only nonnegative finite elapsed facts are put on the wire, including a real zero; unknown is absent", () => {
  for (const ms of [undefined, NaN, Infinity, -Infinity, -1]) {
    assert.deepEqual(noticeCompletionMember(root, ms), { agent: root.key, targetIdentity: noticeIdentity(root) });
  }
  for (const ms of [0, 1, Number.MAX_SAFE_INTEGER]) assert.equal(noticeCompletionMember(root, ms).elapsedMs, ms);
  assert.deepEqual(noticeCompletionMember({ ...root, sessionKey: undefined }), { agent: root.key });
});

test("members carry the exact stopped turn identity, not its title, raw session, directory or prompt", () => {
  const a = { ...root, title: "private summary", cwd: "/workspace/demo" };
  const member: NoticeCompletionMember = noticeCompletionMember(a, 0);
  const oldNotice: Notice = { id: "notice", kind: "done", ts: a.updatedAt, title: "完成", body: "任务已结束" };
  const aggregate: Notice = { ...oldNotice, completionMembers: [member] };
  const before = noticeIdentity(a);
  a.turn = (a.turn ?? 0) + 1;
  assert.notEqual(noticeIdentity(a), before);
  assert.deepEqual(JSON.parse(JSON.stringify(aggregate)), {
    ...oldNotice, completionMembers: [{ agent: root.key, targetIdentity: before, elapsedMs: 0 }],
  });
  assert.equal(oldNotice.completionMembers, undefined);
});

test("legacy or partial choice data must not throw while observing a whole host or mint a false identity", () => {
  for (const choices of [{}, [null], ["incomplete"], [{ label: "missing key" }]]) {
    const raw = { ...root, interaction: { source: "terminal", kind: "question", choices } } as unknown as Agent;
    assert.equal(noticeIdentity(raw), undefined);
    assert.deepEqual(noticeCompletionMember(raw), { agent: root.key });
  }
});
