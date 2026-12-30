import assert from "node:assert/strict";
import test from "node:test";
import {
  createInteractiveReactHost, createVirtualJsxRuntimeSource, createVirtualReactHostSource, installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";
import { buildAgentSearchTarget } from "../../../packages/protocol/src/agentSearchTarget.ts";

const host = createInteractiveReactHost();
Object.assign(globalThis, { __searchTest: host });
installMobileTsxHooks({
  namespace: "mobile-search-reader",
  stubs: {
    react: createVirtualReactHostSource("__searchTest"),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native": 'export const Text="Text";',
  },
});
const { useMobileChatSearch } = await import("../src/components/MobileChatSearch.tsx");

function fixture() {
  host.reset();
  const frames = new Map<number, () => void>();
  let serial = 0;
  Object.assign(globalThis, {
    requestAnimationFrame: (cb: () => void) => { frames.set(++serial, cb); return serial; },
    cancelAnimationFrame: (id: number) => frames.delete(id),
  });
  const paint = () => {
    for (let n = 0; n < 8; n++) {
      const next = Array.from(frames.values());
      frames.clear();
      for (const cb of next) cb();
    }
  };
  const key = "home/b", deviceId = "home", sessionKey = "s2";
  const search = buildAgentSearchTarget({
    agentKey: key, deviceId, sessionKey, eventId: "ev:old", eventKind: "user_message",
    snippet: "…地点", snippetPositions: [1, 2], snippetOrigin: 406,
  });
  const calls: string[] = [], offsets: number[] = [], reports: string[] = [];
  const view = { current: { y: 0, h: 360, content: 9000 } };
  const data = [{ type: "user", id: "ev:new" }];
  const events = [{ id: "ev:new", kind: "user_message", text: "地点" }];
  const state = {
    key, deviceId, sessionKey, active: true, search, events, data, view,
    cursor: "c1", loading: false, failed: false, busy: { current: false },
    guard: { current: { stick: true } }, hold: { current: null as null | { key: string; rel: number } },
    cap: 5000,
    report: (message: string) => reports.push(message),
    setLoading: (x: boolean) => { state.loading = x; },
    fetchPage: { current: async (before: string) => {
      calls.push(before);
      state.cursor = before === "c1" ? "c2" : "";
      if (before === "c2") {
        events.unshift({ id: "ev:old", kind: "user_message", text: "地点 [甲]\n" + "中间内容\n".repeat(80) + "地点 [乙]" });
        data.push({ type: "user", id: "ev:old" });
      }
      return { next: state.cursor || null, count: before === "c1" ? 0 : 1 };
    } },
    list: { current: {
      props: { data },
      getLayout: (index: number) => ({ y: 400 + index * 3000, height: 2110 }),
      getFirstItemOffset: () => 20,
      scrollToOffset: ({ offset }: { offset: number }) => { offsets.push(offset); view.current.y = offset; },
    } },
  };
  const render = () => {
    host.beginRender();
    const result = useMobileChatSearch(state as unknown as Parameters<typeof useMobileChatSearch>[0]);
    host.flushEffects();
    return result;
  };
  return { render, paint, calls, offsets, reports, state };
}
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("mounted native search reader pages through an empty cursor, centers the measured second hit and retains its relative anchor", async () => {
  const { render, paint, calls, offsets, reports, state } = fixture();
  assert.equal(render().marker, null);
  assert.deepEqual(offsets, []);
  await settle();
  assert.equal(render().marker, null);
  await settle();
  const result = render();
  assert.equal(result.marker?.eventId, "ev:old");
  result.marker.center(1966);
  paint();
  assert.deepEqual(calls, ["c1", "c2"]);
  assert.deepEqual(offsets, [3400 + 2110 + 20 - 180 - 1966]);
  assert.equal(state.guard.current.stick, false);
  assert.deepEqual(state.hold.current, { key: "ev:old", rel: 2146 });
  state.active = false;
  render();
  state.active = true;
  render();
  paint();
  assert.equal(offsets.length, 1);
  assert.deepEqual(reports, []);
});

test("manual gesture or owner switch stops pending search, never substituting the matching newest message", async () => {
  for (const reason of ["gesture", "session"]) {
    const { render, paint, offsets, calls, state, reports } = fixture();
    const search = render();
    if (reason === "gesture") search.cancel();
    else state.sessionKey = "replacement";
    await settle();
    assert.equal(render().marker, null);
    paint();
    assert.deepEqual(offsets, []);
    assert.deepEqual(calls, ["c1"]);
    assert.equal(reports.length, reason === "session" ? 1 : 0);
  }
});
