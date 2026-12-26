import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { CU_DEVICE_DEADLINE_MS, describeOpenCuHost } from "../src/assistant/computerUse.ts";
import { Store } from "../src/store.ts";

const host = { kind: "host", id: "host", label: "桌面", online: true, supported: true };
const phone = { ...host, kind: "android", id: "android:demo", label: "测试手机" };
const status = { enabled: true, installed: true, desktopReady: true, supported: true, platform: "macos", version: "0.9.5", sessions: [] };
const device = (id: string) => ({ id, name: id.toUpperCase(), kind: "host" as const, online: true, createdAt: 1, lastSeenAt: 1 });
type Args = Record<string, unknown>;
type Call = { id: string; method: string; params: Args; timeoutMs?: number };
type Invoke = (name: string, args: Args, turn: { occasion: "text" | "call" }) => Promise<{ out: string }>;

function fixture(t: TestContext, reply: (call: Call) => unknown, ids = ["desk"]) {
  const store = new Store(":memory:");
  const calls: Call[] = [];
  const assistant = new Assistant({
    store, promptEpoch: 0, confirm: "always",
    host: {
      devices: () => [...ids.map(device), { ...device("away"), online: false }, { ...device("phone"), kind: "viewer" }],
      agents: () => [], log() {}, toViewers() {},
      call: (async (id, method, params, timeoutMs) => {
        const call = { id, method, params: params as Args, timeoutMs };
        calls.push(call);
        return reply(call);
      }) as AssistantHost["call"],
    },
    llm: async () => { throw new Error("no model calls"); },
  });
  t.after(() => { assistant.close(); store.close(); });
  const invoke = (assistant as unknown as { tool: Invoke }).tool.bind(assistant);
  return { assistant, calls, invoke };
}

test("computer_devices fans out to online hosts concurrently, retains healthy results and respects explicit selection", async t => {
  let release!: (value: unknown) => void;
  const suspended = new Promise(resolve => { release = resolve; });
  const ids = ["healthy", "down", "disabled", "stopped", "legacy"];
  const { calls, invoke } = fixture(t, call => {
    switch (call.id) {
      case "healthy": return suspended;
      case "down": throw new Error("private exception details");
      case "disabled": return { ...status, enabled: false };
      case "stopped": return { ...status, devices: [host], sessions: [{ agentKey: "__assistant__", target: "host", ownership: "stoppedByPerson" }] };
      case "legacy": return call.method === "cu.status" ? status : { host, android: [] };
      default: throw new Error("unexpected device");
    }
  }, ids);
  const listing = invoke("computer_devices", {}, { occasion: "text" });
  assert.deepEqual(calls.map(c => c.id), ids);
  assert.ok(calls.every(c => c.method === "cu.status" && c.params.includeDevices && c.timeoutMs === CU_DEVICE_DEADLINE_MS));
  release({ ...status, devices: [host, phone] });
  const { out } = await listing;
  assert.match(out, /device=healthy.*desktopReady=yes.*version=0\.9\.5/);
  assert.match(out, /可直接使用 device=healthy，target=host/);
  assert.match(out, /可直接使用 device=healthy，target=android:demo/);
  assert.match(out, /device=down.*失败/);
  assert.match(out, /device=disabled.*enabled=no/);
  assert.match(out, /急停/);
  assert.doesNotMatch(out, /可直接使用 device=(disabled|stopped)|private exception details/);
  assert.equal(calls.filter(c => c.method === "cu.devices").length, 1);
  calls.length = 0;
  await invoke("computer_devices", { device: "healthy" }, { occasion: "text" });
  assert.deepEqual(calls.map(c => c.id), ["healthy"]);
});

test("cold cu.status joins one refresh, preserves ready desktop on timeout and never loops on unsupported preferences", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: Args[] = [];
  const hung = new Promise<never>(() => {});
  const read = (detail: unknown) => (async (_id, method, params) => {
    assert.equal(method, "cu.status");
    calls.push(params);
    return calls.length === 1 ? { ...status, refreshing: true } : detail;
  }) as Parameters<typeof describeOpenCuHost>[2];
  const result = describeOpenCuHost("desk", "DESK", read(hung));
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(CU_DEVICE_DEADLINE_MS);
  assert.match(await result, /可直接使用 device=desk，target=host/);
  assert.deepEqual(calls, [{ includeDevices: true }, { includeDevices: true, forceRefresh: true }]);
  calls.length = 0;
  const refreshed = await describeOpenCuHost("desk", "DESK", read({ ...status, devices: [host, phone], windowMoveConsentAlways: false }));
  assert.match(refreshed, /窗口移入持久授权：未开启/);
  assert.match(refreshed, /target=android:demo/);
  assert.equal(calls.length, 2);
  const offline = describeOpenCuHost("desk", "DESK", () => hung);
  t.mock.timers.tick(CU_DEVICE_DEADLINE_MS);
  assert.match(await offline, /超时/);
  const controller = new AbortController();
  const cancelled = describeOpenCuHost("desk", "DESK", () => hung, controller.signal);
  controller.abort();
  await assert.rejects(cancelled, /cancelled/);
});

test("OCR reads and direct local turns avoid redundant questions; ask-first binds authenticated approval to payload exactly once", async t => {
  const { assistant, calls, invoke } = fixture(t, () => ({ ok: true }), ["desk", "spare"]);
  const act = (args: Args) => invoke("computer_act", { device: "desk", ...args }, { occasion: "text" });
  for (const tool of ["ocr", "read_text"]) await act({ tool, args: { app: "Notes" } });
  const draft = { device: "desk", tool: "paste", args: { app: "Notes", text: "draft" } };
  await invoke("computer_act", draft, { occasion: "call" });
  assert.deepEqual(calls.map(c => c.params.tool), ["ocr", "read_text", "paste"]);
  calls.length = 0;
  const proposed = await act({ ...draft, confirmed: true, humanConfirmed: true });
  assert.match(proposed.out, /先确认/);
  assert.doesNotMatch(proposed.out, /draft/);
  const id = /approvedActionId=(\w+)/.exec(proposed.out)?.[1];
  assert.ok(id);
  assert.equal(calls.length, 0);
  await assistant.decide(id, "confirm");
  const approved = { ...draft, approvedActionId: id };
  for (const swap of [{ device: "spare" }, { target: phone.id }, { session_id: "other" }, { args: { app: "Notes", text: "changed" } }]) {
    assert.match((await act({ ...approved, ...swap })).out, /先确认/);
  }
  assert.equal(calls.length, 0);
  await act(approved);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.params, { tool: draft.tool, args: draft.args, actor: "agent", agentKey: "__assistant__" });
  assert.match((await act(approved)).out, /先确认/);
  assert.equal(calls.length, 1);
});

test("assistant forwards only actionable v0.9.5 errors, never sensitive details or automatic retries", async t => {
  let errorCode = "";
  const { calls, invoke } = fixture(t, () => ({ ok: false, errorCode, errorMessage: "private contents", platform: "macos" }));
  for (const [code, pattern] of [
    ["OCR_AMBIGUOUS", /includeOCR.*region/], ["OCR_NOT_FOUND", /includeOCR.*element_index/],
    ["MACRO_GUARD_FAILED", /不要重放/], ["MACRO_DRIFT", /不要重放/],
    ["SCREENSHOT_REQUIRED", /includeScreenshot.*guard/], ["WINDOW_CHANGED", /get_app_state/],
    ["OPAQUE_FOCUS_STOLE", /click.*焦点/], ["SCREEN_CAPTURE_PROTECTED", /防录屏.*亲自/],
  ] as const) {
    errorCode = code;
    const before = calls.length;
    const { out } = await invoke("computer_act", { tool: "click" }, { occasion: "call" });
    assert.match(out, pattern);
    assert.doesNotMatch(out, /private contents/);
    assert.equal(calls.length, before + 1);
  }
});
