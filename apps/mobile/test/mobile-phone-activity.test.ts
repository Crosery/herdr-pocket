import test from "node:test";
import assert from "node:assert/strict";
import type { Agent, Device, SocialPhoneAccount, SocialPhoneThread, PhoneTeamSummary, WorkspaceTask } from "@herdr-pocket/protocol";
import {
  mobilePhoneActivity, phoneAgentAvailable, PhoneVisitHistory,
  type ActivityContext, type ActivityInput, type PhoneWorkTarget,
} from "../src/lib/mobilePhoneActivity.ts";

const host: Device = { id: "host", name: "工作电脑", kind: "host", online: true, createdAt: 1, lastSeenAt: 400 };
const owner: Device = { ...host, id: "me", name: "自己的手机", kind: "viewer" };
const agent: Agent = {
  key: "host/hc:t1", source: "hc", deviceId: "host", localId: "t1", harness: "codex",
  name: "林墨", where: "客户端 / 验收", spaceId: "sp-1", tabId: "tab", status: "working",
  sessionKey: "session-1", sessionClearedAt: 50, programPid: 210, isShell: false,
  updatedAt: 310, preview: "预览不收集", cwd: "目录不收集", queuedText: "不记录输入",
};
function context(a = agent): ActivityContext {
  return {
    server: "https://fixture.invalid", deviceId: "me", self: owner, hasSnapshot: true,
    link: "online", devices: { host }, agents: { host: [a] },
  };
}
function input(a = agent): ActivityInput {
  return { context: context(a), assistantId: "main", assistantName: "主助理", authorized: true };
}
function activities(extra: Partial<ActivityInput> = {}) {
  return mobilePhoneActivity({ ...input(), ...extra });
}

test("work names follow real host/space/tab/agent metadata, never infer success from idle or a stopped turn", () => {
  const current = activities()[0]!;
  assert.match(current.source, /工作电脑.*客户端.*验收/);
  assert.match(current.title, /林墨/);
  assert.doesNotMatch(JSON.stringify(current), /预览不收集|目录不收集|不记录输入/);
  for (const flags of [{ status: "idle" }, { status: "idle", lastTurnDone: true }, { status: "done" },
    { status: "done", subagentsWorking: 2 }, { status: "done", errored: true }] as const) {
    const rows = mobilePhoneActivity(input({ ...agent, ...flags }));
    assert.doesNotMatch(JSON.stringify(rows), /任务完成|工作完成|已完成/);
  }
  assert.equal(mobilePhoneActivity(input({ ...agent, status: "idle" })).length, 0);
  assert.match(mobilePhoneActivity(input({ ...agent, status: "done" }))[0]!.status, /本轮结束/);
  assert.deepEqual(activities({ authorized: false }), []);
  assert.deepEqual(activities({ context: { ...context(), self: { ...owner, id: "someone" } } }), []);
  assert.deepEqual(activities({ context: { ...context(), link: "unauthorized" } }), []);
  assert.deepEqual(activities({ assistantId: "project", generationUid: "p-2" }), []);
});

test("task completion requires a saved, conflict-free structured receipt; an unrelated session cannot take its link", () => {
  const task: WorkspaceTask = {
    id: "task", title: "验收安装包", dateKey: "2026-12-30", createdAt: 2, updatedAt: 9, status: "done",
    source: "assistant", priority: "p1", trace: { messages: [], completionReceipt: {
      sourceKind: "agent_session", agentKey: agent.key, sessionKey: agent.sessionKey, deviceId: host.id,
      summary: "验收通过", completedAt: 420,
    } },
  };
  const row = { id: task.id, version: 3, kind: "task" as const, value: task };
  const rows = activities({ workspace: { "task:task": row } });
  assert.equal(rows[0]?.status, "任务完成");
  assert.equal(rows[0]?.detail, "验收通过");
  assert.equal(rows[0]?.target?.kind, "agent");
  for (const bad of [{ ...row, dirty: "pending" }, { ...row, value: { ...task, trace: undefined } },
    { ...row, value: { ...task, status: "review" as const } },
    { ...row, value: { ...task, trace: { ...task.trace!, lastRunStatus: "failed" as const } } }]) {
    assert.ok(!activities({ workspace: { "task:task": bad } }).some(r => r.status === "任务完成"));
  }
  const other = activities({ context: context({ ...agent, sessionKey: "replaced" }), workspace: { "task:task": row } });
  assert.equal(other[0]?.target, undefined);
});

test("real tool calls show the tool name but never arguments, output, messages or a call from another session", () => {
  const out = activities({
    tools: () => [
      { kind: "tool_call", id: "tool", name: "ReadFile", input: { text: "原参数" }, ts: 269, session: "session-1", call_id: "t" },
      { kind: "tool_result", id: "answer", ts: 275, session: "session-1", call_id: "t", is_error: false, output: "原结果" },
      { kind: "tool_call", id: "bad", name: "Wrong", input: {}, ts: 270, session: "session-2", call_id: "t2" },
      { kind: "tool_call", id: "past", name: "Before", input: {}, ts: 3, session: "session-1", call_id: "t3" },
    ],
  });
  assert.match(JSON.stringify(out), /ReadFile/);
  assert.doesNotMatch(JSON.stringify(out), /原参数|原结果|Wrong|Before/);
});

test("source navigation revalidates server, viewer, key, session, program and clear timestamp, not a display name", () => {
  const target = activities()[0]!.target as PhoneWorkTarget;
  assert.ok(phoneAgentAvailable(context({ ...agent, name: "改了名字" }), target));
  for (const c of [{ ...context(), server: "https://other.invalid" }, { ...context(), deviceId: "other" },
    context({ ...agent, key: "host/hc:t2" }), context({ ...agent, programPid: 222 }),
    context({ ...agent, sessionClearedAt: 51 }), context({ ...agent, sessionKey: "new" }),
    { ...context(), devices: {} }, { ...context(), agents: {} }, { ...context(), link: "offline" }]) {
    assert.ok(!phoneAgentAvailable(c, target));
  }
});

test("explicit in-app visits are bounded, owner-isolated and resolved against the latest names", () => {
  const visits = new PhoneVisitHistory();
  visits.session(context(), agent.key, 315);
  visits.project(context(), "客户端", 320);
  visits.project(context(), "客户端", 321);
  assert.equal(visits.read(context()).length, 2);
  assert.doesNotMatch(JSON.stringify(visits.read(context())), /林墨|客户端|工作电脑|原参数|预览不收集|不记录输入/);
  const renamed = context({ ...agent, name: "新名", where: "新空间 / 新标签" });
  const rows = activities({ context: renamed, visits: visits.read(renamed) }).filter(r => r.category === "mine");
  assert.equal(rows.length, 2);
  assert.match(JSON.stringify(rows), /新名/);
  assert.match(JSON.stringify(rows), /新空间/);
  for (let i = 1; i <= 120; ++i) visits.session(context(), agent.key, 20000 * i);
  assert.ok(visits.read(context()).length <= 8);
  assert.deepEqual(visits.read({ ...context(), deviceId: "other" }), []);
  assert.deepEqual(visits.read({ ...context(), server: "https://else.invalid" }), []);
  const unrelated = activities({ context: { ...context(), server: "https://else.invalid" }, visits: visits.read(context()) });
  assert.ok(!unrelated.some(v => v.category === "mine"));
  visits.clear();
  assert.deepEqual(visits.read(context()), []);
});

const account: SocialPhoneAccount = {
  id: "bind", assistantId: "worker", bindingId: "bind", connectorId: "conn", channel: "feishu",
  channelLabel: "飞书", botName: "设计", enabled: true, liveState: "connected", updatedAt: 30,
};
const thread: SocialPhoneThread = {
  id: "thread", roomId: "room", bindingId: "bind", connectorId: "conn", assistantId: "worker",
  channel: "feishu", channelLabel: "飞书", chatType: "group", title: "发布群", avatarInitial: "发", senderSummary: "张三",
  snippet: "不重复摘要", unreadCount: 1, status: "replied", takenOver: false, lastMessageAt: 21, updatedAt: 21,
  messages: [{ id: "m", threadId: "thread", roomId: "room", bindingId: "bind", assistantId: "worker",
    channel: "feishu", senderKind: "external", senderName: "张三", text: "待确认", createdAt: 21 }],
};
const room: PhoneTeamSummary = {
  roomId: "inner", kind: "dm", name: "同事", members: [
    { id: "main", name: "主助理", enabled: true },
    { id: "worker", generationUid: "v2", name: "当前设计", enabled: true },
  ], preview: "内部摘要", unread: 1, sequence: 2, updatedAt: 18,
};
test("communication activity checks current generation, room membership, channel, binding and exact sender", () => {
  const opts: Partial<ActivityInput> = { assistantId: "worker", generationUid: "v2", teamRooms: [room],
    remoteSocialThreads: [thread], remoteAccounts: [account] };
  const visible = activities(opts);
  assert.deepEqual(visible.map(e => e.detail), ["待确认", "内部摘要"]);
  assert.deepEqual(visible.map(e => e.target?.id), [thread.id, room.roomId]);
  assert.deepEqual(activities({ ...opts, generationUid: undefined }), []);
  assert.deepEqual(activities({ ...opts, teamRooms: [], remoteAccounts: [] }), []);
  assert.deepEqual(activities({ ...opts, teamRooms: [], remoteAccounts: [{ ...account, enabled: false }] }), []);
  assert.deepEqual(activities({ ...opts, teamRooms: [], remoteAccounts: [account, { ...account, assistantId: "main" }] }), []);
  assert.deepEqual(activities({ ...opts, generationUid: "v1", remoteAccounts: [] }), []);
  assert.deepEqual(activities({ ...opts, teamRooms: [], remoteSocialThreads: [
    { ...thread, messages: [{ ...thread.messages[0]!, roomId: "foreign" }] },
  ] }), []);
});

test("dedup latest operation by id, never call replay a live event or treat invalid room data as a summary", () => {
  const activity = { opId: "source-read", assistantId: "worker", threadId: thread.id, seq: 1,
    phase: "reading" as const, channel: thread.channel, targetLabel: "过期名", detail: "原始请求", ts: 18 };
  const rows = activities({ assistantId: "worker", generationUid: "v2", remoteAccounts: [account],
    remoteSocialThreads: [{ ...thread, messages: [...thread.messages, ...thread.messages] }],
    recentActivity: [
      { ...activity, seq: 2, ts: 22, phase: "pending_approval", isReplay: true },
      activity, { ...activity, seq: 4, assistantId: "main" }, { ...activity, seq: 9, channel: "qq" },
    ],
    teamRooms: [room], teamMessagesByRoom: new Map([[room.roomId, [{
      id: "m1", roomId: room.roomId, sequence: room.sequence,
      sender: { ...room.members[1]!, generationUid: "old" }, origin: "assistant", text: "旧角色", createdAt: 18,
    }]]]),
  });
  assert.deepEqual(rows.map(r => r.detail), ["请求确认", "待确认"]);
  assert.doesNotMatch(JSON.stringify(rows), /过期名|原始请求|旧角色|内部摘要|正在/);
});

test("partner messages require verified content and are never projected for project phones", () => {
  const partner = { id: "partner:room", roomId: "room", source: "partner" as const, channel: "partner" as const,
    channelLabel: "伙伴", title: "伙伴群", roomKind: "group" as const, memberCount: 3, unreadCount: 1, timeLabel: "06:00",
    updatedAt: 15, snippet: "未验证", messages: [
      { id: "p1", ts: 14, verified: true, source: "partner" as const, senderKind: "partner_peer" as const,
        timeLabel: "06:00", senderName: "同学", text: "讨论验收" },
      { id: "p2", ts: 15, verified: false, source: "partner" as const, senderKind: "partner_peer" as const,
        timeLabel: "06:00", senderName: "同学", text: "未验证" },
    ] };
  const msgs = activities({ partnerThreads: [partner] }).filter(r => r.category === "messages");
  assert.deepEqual(msgs.map(m => m.detail), ["讨论验收"]);
  assert.equal(msgs[0]?.target?.id, partner.id);
  assert.deepEqual(activities({ assistantId: "worker", generationUid: "p-2", partnerThreads: [partner] }), []);
});

test("a replaced, duplicated or offline host key cannot become a source", () => {
  const target = activities()[0]!.target as PhoneWorkTarget;
  for (const c of [{ ...context(), devices: { host: { ...host, online: false } } },
    { ...context(), agents: { host: [agent, { ...agent, name: "匿名" }] } }, context({ ...agent, isShell: true }),
    context({ ...agent, exitedToShell: true }), context({ ...agent, dormant: true })]) {
    assert.deepEqual(activities({ context: c }), []);
    assert.equal(phoneAgentAvailable(c, target), false);
  }
  assert.deepEqual(activities({ context: { ...context(), server: "demo://local" } }), []);
});

test("only an exact reply turn can suppress the corresponding delivery event", () => {
  const sent = { ...thread.messages[0]!, id: "m2", createdAt: 501, senderKind: "assistant" as const,
    text: "确认中", deliveryState: "sent" as const, replyToMessageId: "external.1" };
  const op = {
    assistantId: "worker", opId: "op", channel: thread.channel, phase: "sent" as const, targetLabel: "",
    seq: 2, threadId: thread.id, turnId: JSON.stringify([thread.id, "external.1"]), ts: 6500,
  };
  const visible = activities({
    assistantId: "worker", generationUid: "v2", remoteAccounts: [account],
    remoteSocialThreads: [{ ...thread, messages: [sent] }],
    recentActivity: [op, { ...op, opId: "other", turnId: JSON.stringify([thread.id, "external.2"]), ts: 502 }],
  });
  assert.deepEqual(visible.map(r => r.at), [502, 501]);
});
