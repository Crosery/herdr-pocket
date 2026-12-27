/**
 * Regression test for MobileProjectBotProxyCard `accept_all` status lock:
 * - Disables `mobile-proxy-accept-btn` AND short-circuits `submitDecision("accept_all")`
 *   when status is `working` / `done` / `canceled` (prevents repeat `/reply` POSTs).
 * - Preserves read-only collapse/expand and explicit custom-reply/correction flows without blocking.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { ProjectBotRecord, ProjectItemRecord } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_B19_PROXY_LOCK_HOST__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;

const NS = "hp-b19-proxy-lock";
const stubs: Record<string, string> = {
  react: createVirtualReactHostSource(HOST_KEY),
  "react/jsx-runtime": createVirtualJsxRuntimeSource(),
  "react/jsx-dev-runtime": createVirtualJsxRuntimeSource(),
  zustand: createVirtualZustandSource(),
  "zustand/middleware": createVirtualZustandMiddlewareSource(),
  "react-native": `
    export const View = "View";
    export const Text = "Text";
    export const TextInput = "TextInput";
    export const Pressable = "Pressable";
    export const ScrollView = "ScrollView";
    export const Keyboard = { addListener: () => ({ remove() {} }) };
    export const Platform = { OS: "ios", select: (m) => m.ios ?? m.default };
    export const StyleSheet = { create: (s) => s, hairlineWidth: 1, flatten: (s) => s || {} };
    export const Easing = { bezier: () => (t) => t, linear: (t) => t, ease: (t) => t, inOut: (f) => f, out: (f) => f };
    export default { View, Text, TextInput, Pressable, ScrollView, Keyboard, Platform, StyleSheet, Easing };
  `,
  "react-native-paper": `export const Text = "PaperText";`,
  "@expo/vector-icons": `export const MaterialCommunityIcons = "Icon";`,
  "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
  "__virtual:client": `
    export const consultMobileProjectAdvisor = async () => ({ table: null });
    export const fetchMobileProjectItem = async () => null;
    export const handSessionToMobileProjectBot = async (...args) => {
      if (typeof globalThis.__HP_B19_HAND_SPY__ === "function") {
        return await globalThis.__HP_B19_HAND_SPY__(...args);
      }
      return { ok: true };
    };
    export const loadMobileProjectBotOverview = async () => {};
    export const parseProjectProxyMarker = () => null;
    export const replyMobileProjectItem = async (...args) => {
      if (typeof globalThis.__HP_B19_REPLY_SPY__ === "function") {
        return await globalThis.__HP_B19_REPLY_SPY__(...args);
      }
      throw new Error("unexpected network fallback");
    };
    export const useMobileProjectBots = (sel) => sel({ overview: null });
  `,
};

installMobileTsxHooks({
  namespace: NS,
  stubs,
  resolveOverride(specifier) {
    if (specifier.endsWith("/lib/mobileProjectBotClient") || specifier === "../lib/mobileProjectBotClient") {
      return { url: `virtual-${NS}:${encodeURIComponent("__virtual:client")}`, shortCircuit: true };
    }
    return null;
  },
});

const { MobileProjectBotProxyCard, mergeMobileAdvisorAdoptionIntoDraft } = await import("../src/components/MobileProjectBotProxyCard.tsx");
const RenderCard = MobileProjectBotProxyCard as unknown as (props: Record<string, unknown>) => unknown;

const baseBot: ProjectBotRecord = {
  projectId: "proj-1",
  name: "网关推进",
  color: "#E11D48",
  advisorEnabled: true,
  createdAt: 1_760_000_000_000,
  updatedAt: 1_760_000_000_000,
} as unknown as ProjectBotRecord;

function makeItem(status: ProjectItemRecord["status"]): ProjectItemRecord {
  return {
    itemId: `item-${status}`,
    projectId: "proj-1",
    title: "确认网关路由边界",
    summary: "核对 6 项要素后推进",
    status,
    cardKind: "pm_alignment",
    alignment: {
      goal: "统一错误映射",
      users: "全端用户",
      happyPath: "失败保留草稿",
      constraints: "协议向后兼容",
      acceptance: "全量实测通过",
      outOfScope: "不改设置外框",
    },
    createdAt: 1_760_000_000_000,
    updatedAt: 1_760_000_000_000,
  } as unknown as ProjectItemRecord;
}

describe("MobileProjectBotProxyCard accept_all settled-status lock", () => {
  test("1. needs_you accepts once, transitions to working (disabled), and rejects direct second onPress with 0 extra submits", async () => {
    const calls: Array<{ mode: string; text: string }> = [];
    const props = {
      bot: baseBot,
      item: makeItem("needs_you"),
      onReplySubmit: async (p: { mode: string; text: string }) => {
        calls.push({ mode: p.mode, text: p.text });
        return makeItem("working");
      },
    };

    host.reset();
    let tree = host.render(RenderCard, props);
    const accept1 = findNodes(tree, (n) => n.props.testID === "mobile-proxy-accept-btn")[0];
    assert.ok(accept1);
    assert.equal(accept1.props.disabled, false);
    assert.equal(collectText([accept1]).trim(), "全采纳");

    await (accept1.props.onPress as () => Promise<void>)();
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.mode, "accept_all");

    tree = host.render(RenderCard, props);
    const accept2 = findNodes(tree, (n) => n.props.testID === "mobile-proxy-accept-btn")[0];
    assert.ok(accept2);
    assert.equal(accept2.props.disabled, true, "working state must disable accept button");
    assert.equal(collectText([accept2]).trim(), "已采纳执行中");

    // Even direct programmatic invocation of onPress MUST be blocked by handler guard
    await (accept2.props.onPress as () => Promise<void>)();
    assert.equal(calls.length, 1, "second accept_all tap while working must dispatch 0 extra submits");
  });

  test("2. working / done / canceled are read-only (0 accept_all/custom_reply/advisor-adopt submits) while preserving detail collapse & enter project; needs_you custom_reply succeeds", async () => {
    const sampleAdvisor = {
      preferredOption: "A. 最小增量闭环",
      plainLanguageSummary: "仅作只读参考",
      rows: [{ option: "A. 最小增量闭环", pros: "快", cons: "小", risk: "低", recommendation: "推荐" }],
    };

    // First verify needs_you real custom_reply succeeds cleanly
    {
      const calls: Array<{ mode: string; text: string }> = [];
      const props = {
        bot: baseBot,
        item: { ...makeItem("needs_you"), advisorTable: sampleAdvisor },
        onReplySubmit: async (p: { mode: string; text: string }) => {
          calls.push({ mode: p.mode, text: p.text });
          return makeItem("working");
        },
      };
      host.reset();
      let tree = host.render(RenderCard, props);
      assert.ok(findNodes(tree, (n) => n.props.testID === "mobile-advisor-adopt-btn").length === 1, "needs_you exposes advisor adopt");
      (findNodes(tree, (n) => n.props.testID === "mobile-proxy-custom-btn")[0]!.props.onPress as () => void)();
      tree = host.render(RenderCard, props);
      (findNodes(tree, (n) => n.props.testID === "mobile-proxy-reply-input")[0]!.props.onChangeText as (v: string) => void)("确认按方案 A 推进");
      tree = host.render(RenderCard, props);
      await (findNodes(tree, (n) => n.props.testID === "mobile-proxy-submit-reply-btn")[0]!.props.onPress as () => Promise<void>)();
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.mode, "custom_reply");
      assert.equal(calls[0]?.text, "确认按方案 A 推进");
    }

    // All 3 terminal/settled statuses stay strictly read-only with 0 reply submits and no advisor adopt trigger
    for (const [status, expectedLabel] of [
      ["working", "已采纳执行中"],
      ["done", "已完成"],
      ["canceled", "已取消"],
    ] as const) {
      const calls: Array<{ mode: string }> = [];
      let entered = false;
      const props = {
        bot: baseBot,
        item: { ...makeItem(status), advisorTable: sampleAdvisor },
        onReplySubmit: async (p: { mode: string }) => {
          calls.push({ mode: p.mode });
          return makeItem("working");
        },
        onEnterProject: () => {
          entered = true;
        },
      };

      host.reset();
      let tree = host.render(RenderCard, props);
      const acceptBtn = findNodes(tree, (n) => n.props.testID === "mobile-proxy-accept-btn")[0];
      assert.ok(acceptBtn);
      assert.equal(acceptBtn.props.disabled, true, `${status} must disable mobile-proxy-accept-btn`);
      assert.equal(collectText([acceptBtn]).trim(), expectedLabel);
      await (acceptBtn.props.onPress as () => Promise<void>)();
      assert.equal(calls.length, 0, `${status} must block accept_all submit in handler`);

      assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-proxy-custom-btn").length, 0, `${status} must not expose submittable custom reply button`);
      assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-proxy-submit-reply-btn").length, 0, `${status} must not render submit reply button`);
      assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-advisor-adopt-btn").length, 0, `${status} must hide advisor 采纳此倾向 trigger`);
      assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-advisor-consult-card").length, 1, `${status} preserves read-only advisor comparison view`);

      // Read-only collapse/expand and 进入该项目 remain fully functional
      const collapseBtn = findNodes(tree, (n) => n.props.testID === "mobile-proxy-collapse-btn")[0];
      assert.ok(collapseBtn);
      (collapseBtn.props.onPress as () => void)();
      tree = host.render(RenderCard, props);
      assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-proxy-accept-btn").length, 0, "collapsed hides body");
      (findNodes(tree, (n) => n.props.testID === "mobile-proxy-collapse-btn")[0]!.props.onPress as () => void)();
      tree = host.render(RenderCard, props);
      assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-proxy-accept-btn").length, 1, "re-expanding restores body");

      const enterBtn = findNodes(tree, (n) => n.props.testID === "mobile-proxy-enter-btn")[0];
      assert.ok(enterBtn);
      (enterBtn.props.onPress as () => void)();
      assert.equal(entered, true, `${status} preserves 进入该项目 navigation`);
      assert.equal(calls.length, 0, `${status} must dispatch 0 submits`);
    }
  });

  test("5. External status flip while local draft exists preserves copyable read-only draft with 0 submits and explicit 放弃草稿 cleanup", async () => {
    const calls: Array<{ mode: string }> = [];
    const baseItem = makeItem("needs_you");
    let currentProps = {
      bot: baseBot,
      item: baseItem,
      onReplySubmit: async (p: { mode: string }) => {
        calls.push({ mode: p.mode });
        return makeItem("working");
      },
    };

    host.reset();
    let tree = host.render(RenderCard, currentProps);
    (findNodes(tree, (n) => n.props.testID === "mobile-proxy-custom-btn")[0]!.props.onPress as () => void)();
    tree = host.render(RenderCard, currentProps);
    (findNodes(tree, (n) => n.props.testID === "mobile-proxy-reply-input")[0]!.props.onChangeText as (v: string) => void)("本地尚未发出的草稿");
    tree = host.render(RenderCard, currentProps);

    // Status changes externally (e.g. settled on another device -> done)
    currentProps = { ...currentProps, item: { ...baseItem, status: "done" } };
    tree = host.render(RenderCard, currentProps);
    host.flushEffects();
    tree = host.render(RenderCard, currentProps);

    const draftInput = findNodes(tree, (n) => n.props.testID === "mobile-proxy-reply-input")[0];
    assert.ok(draftInput, "existing local draft stays visible so user can copy it");
    assert.equal(draftInput.props.value, "本地尚未发出的草稿");
    assert.equal(draftInput.props.editable, false, "settled draft input must be read-only");
    assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-proxy-submit-reply-btn").length, 0, "settled draft must NOT offer submit button");
    assert.ok(findNodes(tree, (n) => n.props.testID === "mobile-proxy-settled-draft-note").length === 1);

    // Explicit 放弃草稿 cleans up the read-only leftover draft
    (findNodes(tree, (n) => n.props.testID === "mobile-proxy-discard-draft-btn")[0]!.props.onPress as () => void)();
    tree = host.render(RenderCard, currentProps);
    assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-proxy-reply-form").length, 0);
    assert.equal(calls.length, 0);
  });

  test("3. Deferred in-flight submit locks all 6 alignment fields + reply input (never eats draft B), recovers on error, and advisor read-only does NOT lock editing", async () => {
    let resolveReply!: (v: ProjectItemRecord) => void;
    let rejectReply!: (e: Error) => void;
    let resolveAdvisor!: (v: undefined) => void;
    const calls: Array<{ mode: string; text: string }> = [];
    const props = {
      bot: baseBot,
      item: makeItem("needs_you"),
      onReplySubmit: (p: { mode: string; text: string }) => {
        calls.push({ mode: p.mode, text: p.text });
        return new Promise<ProjectItemRecord>((resolve, reject) => {
          resolveReply = resolve;
          rejectReply = reject;
        });
      },
      onConsultAdvisor: () =>
        new Promise<undefined>((resolve) => {
          resolveAdvisor = resolve;
        }),
    };

    host.reset();
    let tree = host.render(RenderCard, props);
    const get = (id: string) => findNodes(tree, (n) => n.props.testID === `mobile-proxy-${id}`)[0]?.props;
    const render = () => {
      tree = host.render(RenderCard, props);
    };

    // Open custom reply and type draft A
    (get("custom-btn")!.onPress as () => void)();
    render();
    (get("reply-input")!.onChangeText as (v: string) => void)("A 我的意见");
    render();
    assert.equal(get("reply-input")!.value, "A 我的意见");
    assert.equal(get("reply-input")!.editable, true);

    // Trigger read-only advisor consult -> inputs MUST remain editable!
    (get("advisor-btn")!.onPress as () => void)();
    render();
    assert.equal(get("reply-input")!.editable, true, "read-only advisor fetch must NOT lock reply editing");
    assert.equal(get("field-goal")!.editable, true, "read-only advisor fetch must NOT lock alignment fields");
    resolveAdvisor(undefined);
    await new Promise<void>((r) => setImmediate(() => r()));
    render();

    // Start deferred custom_reply submit -> synchronous single-flight + all 6 fields & reply input locked
    const submitFn = get("submit-reply-btn")!.onPress as () => void;
    submitFn();
    submitFn(); // synchronous double-tap MUST NOT fire a second submit!
    render();
    assert.equal(calls.length, 1, "synchronous re-entrant onPress must dispatch strictly once");
    assert.equal(get("reply-input")!.editable, false, "reply input must be locked in flight");
    for (const fid of ["field-goal", "field-users", "field-happyPath", "field-constraints", "field-acceptance", "outofscope-input"]) {
      assert.equal(get(fid)!.editable, false, `${fid} must be locked in flight`);
    }

    // Attempting to type draft B while in flight MUST be ignored
    (get("reply-input")!.onChangeText as (v: string) => void)("B 新改意见");
    render();
    assert.equal(get("reply-input")!.value, "A 我的意见", "in-flight guard preserves draft A without accepting lost edit B");

    // Simulate network failure -> inputs unlock AND draft A is preserved intact!
    rejectReply(new Error("网络波动"));
    await new Promise<void>((r) => setImmediate(() => r()));
    render();
    assert.equal(get("reply-input")!.editable, true, "error must restore editability");
    assert.equal(get("reply-input")!.value, "A 我的意见", "error must preserve draft A");
    assert.ok(collectText(tree).includes("网络波动"));

    // Retry and resolve cleanly
    (get("submit-reply-btn")!.onPress as () => void)();
    render();
    assert.equal(calls.length, 2);
    resolveReply(makeItem("working"));
    await new Promise<void>((r) => setImmediate(() => r()));
    render();
    assert.equal(get("accept-btn")!.disabled, true);
  });

  test("4. Collapsed unsubmitted draft blocks implicit 全采纳 with in-place warning and provides explicit 放弃草稿 path", async () => {
    const calls: Array<{ mode: string; text: string }> = [];
    const props = {
      bot: baseBot,
      item: makeItem("needs_you"),
      onReplySubmit: async (p: { mode: string; text: string }) => {
        calls.push({ mode: p.mode, text: p.text });
        return makeItem("working");
      },
    };

    host.reset();
    let tree = host.render(RenderCard, props);
    const get = (id: string) => findNodes(tree, (n) => n.props.testID === `mobile-proxy-${id}`)[0]?.props;
    const render = () => {
      tree = host.render(RenderCard, props);
    };

    // Type draft A, then collapse custom reply form, then tap 全采纳
    (get("custom-btn")!.onPress as () => void)();
    render();
    (get("reply-input")!.onChangeText as (v: string) => void)("A 我的意见");
    render();
    (get("custom-btn")!.onPress as () => void)(); // collapse form while draft A stays in memory
    render();
    assert.equal(get("reply-input"), undefined, "form is collapsed");

    // Clicking 全采纳 MUST NOT silently post fixed copy or drop draft A; it re-expands with explicit warning
    (get("accept-btn")!.onPress as () => void)();
    render();
    assert.equal(calls.length, 0, "全采纳 with unsubmitted draft must dispatch 0 submits");
    assert.ok(get("reply-input"), "reply form must re-expand in place");
    assert.equal(get("reply-input")!.value, "A 我的意见", "draft A must remain intact");
    assert.ok(collectText(tree).includes("有未提交的回复，请先确认内容"), "warning must instruct user to confirm content");

    // Explicit 放弃草稿 clears draft and restores clean 全采纳 path
    const discardBtn = get("discard-draft-btn");
    assert.ok(discardBtn, "visible 放弃草稿 button must be offered for unsubmitted draft");
    (discardBtn.onPress as () => void)();
    render();
    assert.equal(get("reply-input")!.value, "", "放弃草稿 clears draft text");
    assert.equal(get("discard-draft-btn"), undefined, "放弃草稿 disappears once draft is clean");

    // Now 全采纳 succeeds cleanly once
    await (get("accept-btn")!.onPress as () => Promise<void>)();
    render();
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.mode, "accept_all");
  });

  test("6. Handover sends ONLY server-confirmed alignment (never unsubmitted local draft across all 4 states, omits empty alignment, uses server receipt after submit)", async () => {
    const g = globalThis as Record<string, unknown>;
    try {
      // A. Across all 4 states (needs_you/working/done/canceled), unsubmitted local-only edit MUST NEVER leak into handover payload
      for (const after of ["needs_you", "working", "done", "canceled"] as const) {
        const outbound: Array<Record<string, unknown>> = [];
        g.__HP_B19_HAND_SPY__ = async (_projectId: string, payload: Record<string, unknown>) => {
          outbound.push(payload);
          return { item: makeItem(after), preservedMessageCount: 2 };
        };
        const props = { bot: baseBot, item: makeItem("needs_you") };
        host.reset();
        let tree = host.render(RenderCard, props);
        const get = (id: string) => findNodes(tree, (n) => n.props.testID === `mobile-proxy-${id}`)[0]?.props;
        const render = () => { tree = host.render(RenderCard, props); };

        (get("custom-btn")!.onPress as () => void)();
        render();
        (get("field-goal")!.onChangeText as (v: string) => void)("local-only");
        render();
        (get("custom-btn")!.onPress as () => void)(); // collapse form
        render();

        props.item = { ...props.item, status: after };
        render();
        host.flushEffects();
        render();

        await (get("handover-btn")!.onPress as () => Promise<void>)();
        render();
        assert.equal(outbound.length, 1, `${after} must still permit independent handover`);
        assert.equal(
          (outbound[0]?.alignment as Record<string, string> | undefined)?.goal,
          "统一错误映射",
          `${after} handover must send server-confirmed alignment, never local-only draft`,
        );
      }

      // B. When server item has empty/missing alignment, handover omits `alignment` instead of leaking local draft
      {
        const outbound: Array<Record<string, unknown>> = [];
        g.__HP_B19_HAND_SPY__ = async (_projectId: string, payload: Record<string, unknown>) => {
          outbound.push(payload);
          return { item: makeItem("needs_you"), preservedMessageCount: 2 };
        };
        const emptyAlignItem = { ...makeItem("needs_you"), alignment: {} };
        const props = { bot: baseBot, item: emptyAlignItem };
        host.reset();
        let tree = host.render(RenderCard, props);
        const get = (id: string) => findNodes(tree, (n) => n.props.testID === `mobile-proxy-${id}`)[0]?.props;
        const render = () => { tree = host.render(RenderCard, props); };

        (get("custom-btn")!.onPress as () => void)();
        render();
        (get("field-goal")!.onChangeText as (v: string) => void)("unsaved-empty-goal");
        render();
        await (get("handover-btn")!.onPress as () => Promise<void>)();
        assert.equal(outbound.length, 1);
        assert.equal("alignment" in outbound[0]!, false, "empty server alignment must be omitted from handover payload");
      }

      // C. Immediately after a successful server submit (before parent re-passes props), handover uses the server receipt's alignment
      {
        const outbound: Array<Record<string, unknown>> = [];
        g.__HP_B19_HAND_SPY__ = async (_projectId: string, payload: Record<string, unknown>) => {
          outbound.push(payload);
          return { item: makeItem("working"), preservedMessageCount: 2 };
        };
        g.__HP_B19_REPLY_SPY__ = async () => ({
          item: {
            ...makeItem("working"),
            alignment: {
              ...makeItem("working").alignment,
              goal: "服务端回包已确认目标",
            },
          },
          peerBotsWoken: 0,
        });
        const props = { bot: baseBot, item: makeItem("needs_you") };
        host.reset();
        let tree = host.render(RenderCard, props);
        const get = (id: string) => findNodes(tree, (n) => n.props.testID === `mobile-proxy-${id}`)[0]?.props;
        const render = () => { tree = host.render(RenderCard, props); };

        (get("custom-btn")!.onPress as () => void)();
        render();
        (get("field-goal")!.onChangeText as (v: string) => void)("客户端输入目标");
        render();
        (get("submit-reply-btn")!.onPress as () => void)();
        await new Promise<void>((r) => setImmediate(() => r()));
        render();
        assert.equal(get("accept-btn")!.disabled, true, "submit must settle to working before handover");
        (get("handover-btn")!.onPress as () => void)();
        await new Promise<void>((r) => setImmediate(() => r()));
        render();
        assert.equal(outbound.length, 1);
        assert.equal(
          (outbound[0]?.alignment as Record<string, string> | undefined)?.goal,
          "服务端回包已确认目标",
          "post-submit handover must use server receipt alignment",
        );
      }
    } finally {
      delete g.__HP_B19_HAND_SPY__;
      delete g.__HP_B19_REPLY_SPY__;
    }
  });

  test("7. Advisor 采纳此倾向 appends full recommendation line idempotently without swallowing user draft, replaces pure vague placeholder, and never auto-submits", () => {
    const submitCalls: Array<unknown> = [];
    const props = {
      bot: baseBot,
      item: {
        ...makeItem("needs_you"),
        advisorTable: {
          preferredOption: "建议方案",
          plainLanguageSummary: "仅作只读参考",
          rows: [],
        },
      },
      onReplySubmit: async (p: unknown) => {
        submitCalls.push(p);
        return makeItem("working");
      },
    };

    host.reset();
    let tree = host.render(RenderCard, props);
    const get = (id: string) => findNodes(tree, (n) => n.props.testID === `mobile-${id}`)[0]?.props;
    const render = () => { tree = host.render(RenderCard, props); };

    // 1. Existing meaningful note is preserved; adopting twice is idempotent; 0 auto-submits
    (get("proxy-custom-btn")!.onPress as () => void)();
    render();
    (get("proxy-reply-input")!.onChangeText as (v: string) => void)("先别改线上");
    render();

    (get("advisor-adopt-btn")!.onPress as () => void)();
    render();
    assert.equal(
      get("proxy-reply-input")!.value,
      "先别改线上\n采纳顾问倾向方案：建议方案",
      "advisor adopt must append recommendation line while preserving existing note",
    );

    (get("advisor-adopt-btn")!.onPress as () => void)();
    render();
    assert.equal(
      get("proxy-reply-input")!.value,
      "先别改线上\n采纳顾问倾向方案：建议方案",
      "second advisor adopt must be strictly idempotent on full line",
    );
    assert.equal(submitCalls.length, 0, "advisor adopt must NEVER auto-submit");

    // 2. Pure vague pseudo-confirmation placeholder (e.g. 随便吧) is replaced cleanly (preserving p0 contract)
    assert.equal(
      mergeMobileAdvisorAdoptionIntoDraft("随便吧", "A. 渐进增量方案"),
      "采纳顾问倾向方案：A. 渐进增量方案",
    );
    assert.equal(
      mergeMobileAdvisorAdoptionIntoDraft("先别改线上，不要盲目用建议方案", "建议方案"),
      "先别改线上，不要盲目用建议方案\n采纳顾问倾向方案：建议方案",
      "substring match in user prose must not falsely skip full-line append",
    );
  });
});
