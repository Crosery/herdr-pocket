import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  AGENT_OPEN_LOCK_MS,
  AGENT_SAME_TARGET_LOCK_MS,
  GO_BACK_LOCK_MS,
  countTrailingDuplicateAgentRoutes,
  createMobileNavGuard,
  dismissKeyboardIfVisible,
  type AgentBackRouter,
  type AgentOpenRouter,
  type HeaderNavLike,
} from "../src/lib/mobileNavGuard.ts";

function makeOpenRouter() {
  const pushes: Array<Parameters<AgentOpenRouter["push"]>[0]> = [];
  const router: AgentOpenRouter = {
    push(href) {
      pushes.push(href);
    },
  };
  return { router, pushes };
}

function makeBackRouter(canGoBack = true) {
  const calls: string[] = [];
  const router: AgentBackRouter = {
    back() {
      calls.push("back");
    },
    canGoBack() {
      return canGoBack;
    },
    replace(href) {
      calls.push(`replace:${href}`);
    },
    dismiss(count) {
      calls.push(`dismiss:${count}`);
    },
  };
  return { router, calls };
}

describe("mobileNavGuard", () => {
  test("rapid triple tap on the same agent row only pushes once", () => {
    let now = 1000;
    const guard = createMobileNavGuard(() => now);
    const { router, pushes } = makeOpenRouter();

    assert.equal(guard.openAgent(router, { key: "h1/hc:t1", tab: "chat" }), true);
    now += 120;
    assert.equal(guard.openAgent(router, { key: "h1/hc:t1", tab: "chat" }), false);
    now += 180;
    assert.equal(guard.openAgent(router, { key: "h1%2Fhc%3At1", tab: "chat" }), false);
    assert.equal(pushes.length, 1);
    assert.deepEqual(pushes[0], {
      pathname: "/agent/[key]",
      params: { key: "h1/hc:t1", tab: "chat" },
    });
  });

  test("rapid taps on different agent rows within open lock only push once", () => {
    let now = 2000;
    const guard = createMobileNavGuard(() => now);
    const { router, pushes } = makeOpenRouter();

    assert.equal(guard.openAgent(router, { key: "h1/hc:t1", tab: "chat" }), true);
    now += AGENT_OPEN_LOCK_MS - 50;
    assert.equal(guard.openAgent(router, { key: "h1/hc:t2", tab: "chat" }), false);
    now += 100;
    assert.equal(guard.openAgent(router, { key: "h1/hc:t2", tab: "chat" }), true);
    assert.equal(pushes.length, 2);
  });

  test("same target is allowed again after releaseAgentOpen or window expiry", () => {
    let now = 3000;
    const guard = createMobileNavGuard(() => now);
    const { router, pushes } = makeOpenRouter();

    assert.equal(guard.openAgent(router, { key: "h1/hc:t1", tab: "chat" }), true);
    now += 100;
    assert.equal(guard.openAgent(router, { key: "h1/hc:t1", tab: "chat" }), false);
    guard.releaseAgentOpen();
    assert.equal(guard.openAgent(router, { key: "h1/hc:t1", tab: "chat" }), true);

    now += AGENT_SAME_TARGET_LOCK_MS + 1;
    assert.equal(guard.openAgent(router, { key: "h1/hc:t1", tab: "chat" }), true);
    assert.equal(pushes.length, 3);
  });

  test("countTrailingDuplicateAgentRoutes collapses contiguous duplicate main agent frames safely", () => {
    const dupState = {
      index: 3,
      routes: [
        { name: "(tabs)" },
        { name: "agent/[key]", params: { key: "h1/hc:t1" } },
        { name: "agent/[key]", params: { key: "h1%2Fhc%3At1" } },
        { name: "agent/[key]", params: { key: "h1/hc:t1" } },
      ],
    };
    assert.equal(countTrailingDuplicateAgentRoutes(dupState), 3);

    const subState = {
      index: 2,
      routes: [
        { name: "(tabs)" },
        { name: "agent/[key]", params: { key: "h1/hc:t1" } },
        { name: "agent/[key]", params: { key: "h1/hc:t1", sub: "s1" } },
      ],
    };
    assert.equal(countTrailingDuplicateAgentRoutes(subState), 1);

    const onlyDups = {
      index: 2,
      routes: [
        { name: "agent/[key]", params: { key: "h1/hc:t1" } },
        { name: "agent/[key]", params: { key: "h1/hc:t1" } },
        { name: "agent/[key]", params: { key: "h1/hc:t1" } },
      ],
    };
    assert.equal(countTrailingDuplicateAgentRoutes(onlyDups), 2);
  });

  test("goBackFromAgent pops all duplicate frames in one tap, guards rapid double-back, and releases open lock", () => {
    let now = 5000;
    const guard = createMobileNavGuard(() => now);
    const open = makeOpenRouter();
    const back = makeBackRouter(true);
    const dupState = {
      index: 3,
      routes: [
        { name: "(tabs)" },
        { name: "agent/[key]", params: { key: "h1/hc:t1" } },
        { name: "agent/[key]", params: { key: "h1/hc:t1" } },
        { name: "agent/[key]", params: { key: "h1/hc:t1" } },
      ],
    };

    assert.equal(guard.openAgent(open.router, { key: "h1/hc:t1", tab: "chat" }), true);
    now += 80;
    assert.equal(
      guard.goBackFromAgent(back.router, "/agents", { getState: () => dupState }),
      true,
    );
    assert.equal(
      guard.goBackFromAgent(back.router, "/agents", { getState: () => dupState }),
      false,
    );
    assert.deepEqual(back.calls, ["dismiss:3"]);
    assert.equal(guard.openAgent(open.router, { key: "h1/hc:t1", tab: "chat" }), true);

    now += GO_BACK_LOCK_MS + 1;
    const fallback = makeBackRouter(false);
    assert.equal(guard.goBackFromAgent(fallback.router, "/agents"), true);
    assert.deepEqual(fallback.calls, ["replace:/agents"]);
  });

  test("goBackFromHeader collapses duplicates with pop() and prevents rapid double goBack", () => {
    let now = 7000;
    const guard = createMobileNavGuard(() => now);
    const calls: string[] = [];
    const headerNav: HeaderNavLike = {
      goBack() {
        calls.push("goBack");
      },
      pop(count) {
        calls.push(`pop:${count}`);
      },
      getState() {
        return {
          index: 2,
          routes: [
            { name: "(tabs)" },
            { name: "agent/[key]", params: { key: "h1/hc:t9" } },
            { name: "agent/[key]", params: { key: "h1/hc:t9" } },
          ],
        };
      },
    };

    assert.equal(guard.goBackFromHeader(headerNav), true);
    now += 100;
    assert.equal(guard.goBackFromHeader(headerNav), false);
    assert.deepEqual(calls, ["pop:2"]);
  });

  test("dismissKeyboardIfVisible only dismisses when a keyboard is currently visible", () => {
    let dismissed = 0;
    dismissKeyboardIfVisible({ isVisible: () => false, dismiss: () => { dismissed += 1; } });
    assert.equal(dismissed, 0);
    dismissKeyboardIfVisible({ isVisible: () => true, dismiss: () => { dismissed += 1; } });
    assert.equal(dismissed, 1);
    dismissKeyboardIfVisible({ dismiss: () => { dismissed += 1; } });
    assert.equal(dismissed, 1);
  });
});
