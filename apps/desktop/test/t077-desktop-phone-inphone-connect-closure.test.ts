/**
 * T-05 Desktop & H5 Pocket Phone In-Phone Connect Closure & 0-Account Source Hygiene Regression Suite.
 *
 * Verifies via real compiled TSX component rendering (zero static source grep, zero real network/QR):
 * 1. Messages tab never mislabels its header or navigation tab as 「消息来源」.
 * 2. Sources tab with 0 connected accounts hides the empty search box and redundant 「全部消息」 filter,
 *    presents clear empty guidance + direct in-phone 「添加连接」 / 「添加订阅」 actions, and opens real
 *    in-phone setup pages with lossless 1-click return.
 * 3. Collaborator (non-main) phone on 0-account Sources tab respects owner-scoped identity guardrails
 *    (no direct `phone-add-connection`/`phone-add-subscription`), explains ownership honestly, and routes
 *    1-click via `startPhoneSourceSetup("accounts")` into main phone setup with lossless return to collaborator.
 * 4. Connected (non-empty) Sources tab restores search + 「全部消息」 + account filters AND preserves
 *    ongoing 「添加连接」 / 「添加订阅」 actions.
 *
 * Run:
 *   node --import ./apps/desktop/test/_loader.mjs --test apps/desktop/test/t077-desktop-phone-inphone-connect-closure.test.ts
 */
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import type { AssistantPhoneAccount } from "../src/lib/assistantPhoneState.ts";
import {
  collectText,
  createDesktopInteractiveHost,
  createVirtualDesktopJsxRuntimeSource,
  createVirtualDesktopReactSource,
  createVirtualDesktopUiStubs,
  findNodes,
  installDesktopTsxHooks,
} from "./_t077InteractiveTsxHelper.mjs";

const REACT_HOST_KEY = "__t077PhoneInphoneClosureHost";
const host = createDesktopInteractiveHost();
(globalThis as Record<string, unknown>)[REACT_HOST_KEY] = host;

installDesktopTsxHooks({
  namespace: "t077-phone-closure",
  resolveOverride(specifier) {
    if (specifier === "./AssistantInlineWorkspace" || specifier.endsWith("/AssistantInlineWorkspace.tsx")) {
      return { url: "virtual-t077-phone-closure:inline-ws", shortCircuit: true };
    }
    if (specifier === "./PhoneSubscriptionEditor" || specifier.endsWith("/PhoneSubscriptionEditor.tsx")) {
      return { url: "virtual-t077-phone-closure:sub-editor", shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: createVirtualDesktopReactSource(REACT_HOST_KEY),
    "react/jsx-runtime": createVirtualDesktopJsxRuntimeSource(),
    ...createVirtualDesktopUiStubs(),
    "inline-ws": `
      import { createElement } from "react";
      export function AssistantSocialAccountsSpace() {
        return createElement("div", { "data-testid": "social-platform-list" }, "飞书 / 微信 / 企业渠道连接第一步");
      }
      export function useAssistantDisplayName() { return "小羊"; }
    `,
    "sub-editor": `
      import { createElement } from "react";
      export function PhoneSubscriptionEditor() {
        return createElement("div", { "data-testid": "assistant-add-source-inline" }, "RSS / 仓库动态 / Webhook 订阅第一步");
      }
    `,
  },
});

const React = (await import("react")).default as unknown as {
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { AssistantPhoneAccountRoster } = await import("../src/components/AssistantPhoneAccountRoster.tsx");
const { PhoneInboxEmpty } = await import("../src/components/PhoneInboxEmpty.tsx");
const { PhoneNavigationBar } = await import("../src/components/PhoneNavigationBar.tsx");
const { RadioPhoneHeader } = await import("../src/components/RadioPhoneHeader.tsx");
const {
  assistantPhoneStore,
  resetAssistantPhoneSession,
} = await import("../src/lib/assistantPhoneState.ts");
const {
  backInPhone,
  openPhone,
  phoneNavigationStore,
  resetPhoneNavigation,
  startPhoneSourceSetup,
} = await import("../src/lib/phoneNavigation.ts");
const { assistantSourcesStore } = await import("../src/lib/assistantSourcesStore.ts");
const { taskBoardStore } = await import("../src/lib/taskBoardStore.ts");

function makeAccount(overrides: Partial<AssistantPhoneAccount> = {}): AssistantPhoneAccount {
  return {
    id: "acc-feishu-1",
    assistantId: "main",
    channel: "feishu",
    channelLabel: "飞书",
    displayName: "项目同步机器人",
    enabled: true,
    liveState: "connected",
    unreadCount: 0,
    pendingCount: 0,
    ...overrides,
  };
}

function renderInToast(renderChild: () => unknown) {
  function Wrapper() {
    return React.createElement(ToastProvider, null, renderChild());
  }
  return host.render(Wrapper as (p: Record<string, unknown>) => unknown);
}

afterEach(() => {
  host.reset();
  resetPhoneNavigation();
  resetAssistantPhoneSession();
});

describe("1. Messages header & bottom nav never mislabel messages as 消息来源", () => {
  test("RadioPhoneHeader & PhoneNavigationBar display assistant name and distinct 消息 / 来源 tabs", () => {
    const headerTree = renderInToast(() =>
      React.createElement(RadioPhoneHeader, {
        assistant: {
          id: "main",
          name: "小羊",
          roleLabel: "主助理",
          roleColor: "#087d84",
          generation: 1,
          connectedChannels: [],
        },
        options: [],
        unreadById: {},
        live: "",
        online: 0,
        accounts: 0,
        skinName: "原生",
        canReturn: false,
        switching: false,
        onSwitch: () => {},
        onBack: () => {},
        onClose: () => {},
      }),
    );
    const headerText = collectText(headerTree);
    assert.match(headerText, /小羊/);
    assert.doesNotMatch(headerText, /消息来源/);

    const navTree = renderInToast(() =>
      React.createElement(PhoneNavigationBar, { route: "messages", partners: true, unread: 0 }),
    );
    const navText = collectText(navTree);
    assert.match(navText, /消息/);
    assert.match(navText, /伙伴/);
    assert.match(navText, /动态/);
    assert.match(navText, /记忆/);
    assert.match(navText, /设置/);
    assert.doesNotMatch(navText, /消息来源/);
  });
});

describe("2. 0-account Sources tab hides empty search/filter clutter & provides lossless in-phone setup", () => {
  test("main assistant 0-account Sources hides search input & 全部消息 filter, opens in-phone connection/subscription setup, and returns 1-click", () => {
    taskBoardStore.resetForTest({ tasks: [], feeds: [] });
    assistantSourcesStore.set({ sources: [], pocketInternalEnabled: false });

    let activeSetup: "connection" | "subscription" | null = null;
    const renderRoster = () =>
      renderInToast(() =>
        React.createElement(AssistantPhoneAccountRoster, {
          assistantId: "main",
          accounts: [],
          activeAccountId: null,
          searchQuery: "",
          onSearchChange: () => {},
          onSelectAccount: () => {},
          setup: activeSetup,
          onSetup: (next: "connection" | "subscription" | null) => {
            activeSetup = next;
          },
        }),
      );

    let tree = renderRoster();
    // 0-account state must NOT pile search input or redundant 全部消息 filter above empty state.
    assert.equal(findNodes(tree, (n) => n.props?.["data-testid"] === "assistant-phone-account-search").length, 0);
    assert.equal(findNodes(tree, (n) => n.props?.["data-testid"] === "phone-source-all").length, 0);
    assert.match(collectText(tree), /尚未接入消息渠道/);

    // Direct in-phone connection & subscription actions are both present.
    const addConnBtn = findNodes(tree, (n) => n.props?.["data-testid"] === "phone-add-connection")[0];
    const addSubBtn = findNodes(tree, (n) => n.props?.["data-testid"] === "phone-add-subscription")[0];
    assert.ok(addConnBtn, "expected in-phone 添加连接 button");
    assert.ok(addSubBtn, "expected in-phone 添加订阅 button");

    // Click 添加连接 -> enters in-phone setup with 1-click back button.
    (addConnBtn.props.onClick as (e: { currentTarget: null }) => void)({ currentTarget: null });
    assert.equal(activeSetup, "connection");
    tree = renderRoster();
    const setupSection = findNodes(tree, (n) => n.props?.["data-testid"] === "phone-source-setup")[0];
    assert.ok(setupSection, "expected in-phone connection setup container");
    assert.match(collectText([setupSection]), /添加连接/);

    const backBtn = findNodes(tree, (n) => n.props?.["data-testid"] === "phone-source-setup-back")[0];
    assert.ok(backBtn, "expected 1-click 返回来源 button");
    (backBtn.props.onClick as () => void)();
    assert.equal(activeSetup, null);

    // Click 添加订阅 -> enters in-phone subscription setup and returns cleanly.
    tree = renderRoster();
    const subBtnAgain = findNodes(tree, (n) => n.props?.["data-testid"] === "phone-add-subscription")[0]!;
    (subBtnAgain.props.onClick as (e: { currentTarget: null }) => void)({ currentTarget: null });
    assert.equal(activeSetup, "subscription");
    tree = renderRoster();
    assert.match(collectText(tree), /添加订阅/);
    (findNodes(tree, (n) => n.props?.["data-testid"] === "phone-source-setup-back")[0]!.props.onClick as () => void)();
    assert.equal(activeSetup, null);
  });

  test("unconnected inbox CTA & collaborator 0-account Sources tab route in-phone to main setup and return losslessly", () => {
    assistantPhoneStore.set({
      open: true,
      activeAssistantId: "team-1",
      assistants: [
        { id: "main", name: "小羊", roleLabel: "主助理", roleColor: "#087d84", generation: 1, connectedChannels: [] },
        { id: "team-1", name: "研发伙伴", roleLabel: "协作伙伴", roleColor: "#0284c7", generation: 1, connectedChannels: [] },
      ],
    });
    openPhone("sources", "team-1");
    assert.equal(assistantPhoneStore.get().activeAssistantId, "team-1");
    assert.equal(phoneNavigationStore.get().route, "sources");

    // Collaborator 0-account Sources: respects owner guardrail (no phone-add-connection/subscription),
    // explains ownership honestly, hides useless search/filter, and exposes 1-click borrow-main setup.
    const collabTree = renderInToast(() =>
      React.createElement(AssistantPhoneAccountRoster, {
        assistantId: "team-1",
        accounts: [],
        activeAccountId: null,
        searchQuery: "",
        onSearchChange: () => {},
        onSelectAccount: () => {},
        onSetup: () => {},
        onOpenMainSetup: () => startPhoneSourceSetup("accounts"),
      }),
    );
    assert.equal(findNodes(collabTree, (n) => n.props?.["data-testid"] === "assistant-phone-account-search").length, 0);
    assert.equal(findNodes(collabTree, (n) => n.props?.["data-testid"] === "phone-source-all").length, 0);
    assert.equal(findNodes(collabTree, (n) => n.props?.["data-testid"] === "phone-add-connection").length, 0);
    assert.equal(findNodes(collabTree, (n) => n.props?.["data-testid"] === "phone-add-subscription").length, 0);
    assert.match(collectText(collabTree), /统一由主助理管理/);

    const openMainBtn = findNodes(collabTree, (n) => n.props?.["data-testid"] === "phone-source-open-main-setup")[0];
    assert.ok(openMainBtn, "expected collaborator 1-click in-phone redirect to main setup");
    (openMainBtn.props.onClick as () => void)();

    // Borrowed main phone opens directly on accounts setup, then 1-click back returns to team-1 sources!
    assert.equal(assistantPhoneStore.get().activeAssistantId, "main");
    assert.equal(phoneNavigationStore.get().route, "sources");
    assert.equal(phoneNavigationStore.get().command?.setup, "accounts");
    assert.equal(backInPhone(), true);
    assert.equal(assistantPhoneStore.get().activeAssistantId, "team-1");
    assert.equal(phoneNavigationStore.get().route, "sources");
    assert.equal(phoneNavigationStore.get().command, null);

    // Unconnected inbox CTA also starts in-phone setup and returns cleanly.
    const emptyTree = renderInToast(() =>
      React.createElement(PhoneInboxEmpty, { accounts: [], assistantId: "main", filter: "all" }),
    );
    const connectBtn = findNodes(emptyTree, (n) => n.props?.["data-testid"] === "phone-inbox-connect")[0];
    assert.ok(connectBtn);
    (connectBtn.props.onClick as () => void)();
    assert.equal(phoneNavigationStore.get().command?.setup, "accounts");
    assert.equal(backInPhone(), true);
  });
});

describe("3. Connected Sources tab keeps search, account filter, and ongoing add-source actions", () => {
  test("non-empty Sources renders search input, 全部消息 filter, account row, and 添加连接/添加订阅", () => {
    const feishu = makeAccount();
    const tree = renderInToast(() =>
      React.createElement(AssistantPhoneAccountRoster, {
        assistantId: "main",
        accounts: [feishu],
        activeAccountId: null,
        searchQuery: "",
        onSearchChange: () => {},
        onSelectAccount: () => {},
        setup: null,
        onSetup: () => {},
      }),
    );

    assert.equal(findNodes(tree, (n) => n.props?.["data-testid"] === "assistant-phone-account-search").length, 1);
    assert.equal(findNodes(tree, (n) => n.props?.["data-testid"] === "phone-source-all").length, 1);
    assert.equal(findNodes(tree, (n) => n.props?.["data-testid"] === "phone-source-account-acc-feishu-1").length, 1);
    assert.equal(findNodes(tree, (n) => n.props?.["data-testid"] === "phone-add-connection").length, 1);
    assert.equal(findNodes(tree, (n) => n.props?.["data-testid"] === "phone-add-subscription").length, 1);
    assert.equal(findNodes(tree, (n) => n.props?.["data-testid"] === "phone-source-open-main-setup").length, 0);
  });
});
