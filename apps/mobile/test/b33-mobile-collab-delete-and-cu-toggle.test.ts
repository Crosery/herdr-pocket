/**
 * Permanent regression tests for b33 mobile UX fixes:
 * 1. P0 2-click manual deletion of collaborative assistants in `ExperimentalTeamSheet`
 *    (calling `deleteMobileProjectBot` and clearing `activeRoomId` if active).
 * 2. P0 unified Mobile OpenCU (`computer-use`) toggle invoking `cu.setEnabled` on the
 *    online host (zero local-only split-brain).
 * 3. Honest Email connector status notice in `MobileConnectorQuickAuthPanel` with zero dev jargon.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type {
  ConnectorSetupCardPayload,
  ProjectBotOverviewSnapshot,
} from "@herdr-pocket/protocol";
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

const HOST_KEY = "__HP_B33_MOBILE_UX_HOST__";
const DELETE_LOG_KEY = "__HP_B33_MOBILE_DELETED_BOTS__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;
(globalThis as Record<string, unknown>)[DELETE_LOG_KEY] = [] as string[];

installMobileTsxHooks({
  namespace: "hp-b33-mobile-ux",
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const TextInput = makeHost("TextInput");
      export const Modal = makeHost("Modal");
      export const StyleSheet = { hairlineWidth: 1, create: (s) => s };
      export const Platform = { OS: "ios", select: (m) => m.ios ?? m.default };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export const useWindowDimensions = () => ({ width: 390, height: 844 });
      export const Linking = { openURL: async () => {} };
      export const Animated = { createAnimatedComponent: (c) => c, Value: class {}, timing: () => ({ start: () => {} }) };
    `,
    "expo-router": `export const router = { push: () => {}, replace: () => {}, back: () => {}, navigate: () => {} }; export const useRouter = () => router; export const useFocusEffect = () => {};`,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "expo-secure-store": `export async function getItemAsync() { return null; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "expo-clipboard": `export async function setStringAsync() {}`,
    "../../lib/routerReadiness": `export const mobileRouter = { navigate: () => {}, push: () => {} };`,
    "../../lib/store": `
      import { create } from "zustand";
      export const useSettings = create((set) => ({ server: "https://pocket.example.com", hostFilter: null, set: (p) => set(p) }));
      export const useLive = create(() => ({ link: "online", devices: {}, agents: {} }));
    `,
    "../../lib/mobileProjectBotClient": `
      import { create } from "zustand";
      export const useMobileProjectBots = create(() => ({ overview: null, itemsByProject: {}, loading: false }));
      export async function deleteMobileProjectBot(projectId) {
        globalThis.${DELETE_LOG_KEY}.push(projectId);
        useMobileProjectBots.setState((prev) => ({
          ...prev,
          overview: prev.overview
            ? {
                ...prev.overview,
                projects: prev.overview.projects.filter((p) => p.bot.projectId !== projectId),
                totalProjects: Math.max(0, prev.overview.projects.length - 1),
              }
            : prev.overview,
        }));
      }
    `,
    "../../lib/mobileBotCollaborationClient": `
      import { create } from "zustand";
      export const useMobileBotCollaboration = create((set) => ({
        rooms: [],
        activeRoomId: null,
        setActiveRoomId: (activeRoomId) => set({ activeRoomId }),
      }));
    `,
    "../MobileCollabBotSpacePicker": `
      export function MobileCollabBotLinkedSpaceChips() { return null; }
      export function MobileCollabBotSpaceEditorCard() { return null; }
      export function buildMobileLinkedSpaceSettingsPatch() { return {}; }
    `,
    "../ProjectPortrait": `
      import { createElement } from "react";
      export function ProjectPortrait(props) { return createElement("ProjectPortrait", props); }
    `,
    "./AssistantConversationStrip": `export async function selectConversation() {}`,
    "./ExpSheet": `
      import { createElement } from "react";
      export function ExpSheet(props) { return createElement("ExpSheet", props, props.children); }
    `,
    "./mobilePhoneTeamRoomCreator": `
      export function MobilePhoneTeamRoomCreator() { return null; }
      export function mobileRoomRosterKey() { return "roster"; }
    `,
    "./auth": `export async function loadToken() { return "mobile-b33-token"; }`,
    "./mock": `export function isMockServer() { return false; }`,
  },
});

const FORBIDDEN_EMAIL_JARGON_RE = /\b(?:CalDAV|ICS|AES-256|IMAP|SMTP)\b/i;

const { getConnectorSetupTemplate } = await import("@herdr-pocket/protocol");
const { makePalette } = await import("../src/theme/tokens.ts");
const { ExperimentalTeamSheet } = await import("../src/components/experimental/ExperimentalTeamSheet.tsx");
const { useMobileProjectBots } = (await import(
  "../../lib/mobileProjectBotClient" as string
)) as typeof import("../src/lib/mobileProjectBotClient.ts");
const { useMobileBotCollaboration } = (await import(
  "../../lib/mobileBotCollaborationClient" as string
)) as typeof import("../src/lib/mobileBotCollaborationClient.ts");
const { pickFirstOnlineMobileHostId, syncMobileComputerUseEnabled } = await import(
  "../src/lib/mobileOpenCuToggleHelper.ts"
);
const { MobileConnectorQuickAuthPanel } = await import("../src/components/MobileConnectorQuickAuthPanel.tsx");

function makeOverview(): ProjectBotOverviewSnapshot {
  return {
    generatedAt: 1,
    llmCalls: 0,
    activeProjectId: null,
    totalProjects: 2,
    totals: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
    projects: [
      {
        bot: {
          projectId: "bot-alpha",
          name: "发版管家",
          repoPath: "/workspace/demo",
          color: "#8B5CF6",
          soulSummary: "负责版本发布检查",
          memorySummary: "",
          secretGrants: [],
          advisorEnabled: true,
          createdAt: 1,
          updatedAt: 1,
        },
        counts: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
        totalItems: 0,
        latestUpdatedAt: 1,
      },
      {
        bot: {
          projectId: "bot-beta",
          name: "巡检助手",
          repoPath: "/workspace/demo",
          color: "#3B82F6",
          soulSummary: "负责日志巡检",
          memorySummary: "",
          secretGrants: [],
          advisorEnabled: true,
          createdAt: 1,
          updatedAt: 1,
        },
        counts: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
        totalItems: 0,
        latestUpdatedAt: 1,
      },
    ],
  };
}

describe("P0 Mobile: 2-click collaborative assistant deletion in ExperimentalTeamSheet", () => {
  test("triggers deleteMobileProjectBot in 2 taps and resets activeRoomId back to main when deleting active bot", async () => {
    for (const dark of [false, true]) {
      host.reset();
      ((globalThis as Record<string, unknown>)[DELETE_LOG_KEY] as string[]).length = 0;
      const palette = makePalette(dark);
      useMobileProjectBots.setState({ overview: makeOverview() });
      useMobileBotCollaboration.setState({
        activeRoomId: "room-direct-alpha",
        rooms: [
          {
            roomId: "room-direct-alpha",
            name: "发版管家",
            kind: "direct",
            directBotId: "bot-alpha",
            memberBotIds: ["bot-alpha"],
            leadBotId: "bot-alpha",
            replyMode: "lead",
          },
        ],
      });

      const errors: string[] = [];
      const props = {
        palette,
        assistantName: "小羊",
        activeRoomId: "room-direct-alpha",
        renderCompanion: () => null,
        onDismiss: () => {},
        onError: (msg: string) => errors.push(msg),
      };

      let tree = host.render(ExperimentalTeamSheet, props);
      const delTrigger = findNodes(tree, (n) => n.props.testID === "experimental-team-bot-delete-bot-alpha")[0];
      assert.ok(delTrigger, `dark=${dark}: bot-alpha row must render delete trigger`);

      // Tap 1: open inline danger confirmation (zero name re-typing input)
      (delTrigger.props.onPress as () => void)();
      tree = host.render(ExperimentalTeamSheet, props);
      const confirmCard = findNodes(
        tree,
        (n) => n.props.testID === "experimental-team-bot-delete-confirm-bot-alpha",
      )[0];
      assert.ok(confirmCard, `dark=${dark}: inline delete confirmation must appear`);
      assert.equal(findNodes([confirmCard], (n) => n.tag === "TextInput").length, 0);

      // Cancel must leave bot untouched
      const cancelBtn = findNodes(tree, (n) => n.props.testID === "experimental-team-bot-delete-cancel-bot-alpha")[0];
      assert.ok(cancelBtn);
      (cancelBtn.props.onPress as () => void)();
      tree = host.render(ExperimentalTeamSheet, props);
      assert.equal(
        findNodes(tree, (n) => n.props.testID === "experimental-team-bot-delete-confirm-bot-alpha").length,
        0,
      );

      // Re-open and confirm delete -> invokes deleteMobileProjectBot and clears activeRoomId
      const delTriggerAgain = findNodes(tree, (n) => n.props.testID === "experimental-team-bot-delete-bot-alpha")[0]!;
      (delTriggerAgain.props.onPress as () => void)();
      tree = host.render(ExperimentalTeamSheet, props);
      const okBtn = findNodes(tree, (n) => n.props.testID === "experimental-team-bot-delete-ok-bot-alpha")[0];
      assert.ok(okBtn);
      await (okBtn.props.onPress as () => Promise<void>)();
      await new Promise<void>((r) => setImmediate(r));

      assert.deepEqual((globalThis as Record<string, unknown>)[DELETE_LOG_KEY], ["bot-alpha"]);
      assert.equal(useMobileBotCollaboration.getState().activeRoomId, null);
      assert.deepEqual(errors, []);
    }
  });
});

describe("P0 Mobile: Unified OpenCU toggle (cu.setEnabled) & honest Email connector notice", () => {
  test("syncMobileComputerUseEnabled calls cu.setEnabled on online host and propagates RPC failures honestly", async () => {
    assert.equal(
      pickFirstOnlineMobileHostId({
        v1: { id: "v1", kind: "viewer", online: true },
        hOff: { id: "hOff", kind: "host", online: false },
        hOn: { id: "hOn", kind: "host", online: true },
      }),
      "hOn",
    );

    const calls: Array<{ to: string; method: string; params: Record<string, unknown> }> = [];
    const localStates: boolean[] = [];
    const res = await syncMobileComputerUseEnabled({
      enabled: true,
      setLocalEnabled: (v) => localStates.push(v),
      getDevices: () => ({ hostA: { id: "hostA", kind: "host", online: true } }),
      isMock: () => false,
      callRpc: async (to, method, params) => {
        calls.push({ to, method, params });
        return { ok: true };
      },
    });
    assert.deepEqual(res, { syncedHostId: "hostA", hostOffline: false });
    assert.deepEqual(calls, [{ to: "hostA", method: "cu.setEnabled", params: { enabled: true, actor: "user" } }]);
    assert.deepEqual(localStates, [true]);

    const offlineLocal: boolean[] = [];
    const offlineRes = await syncMobileComputerUseEnabled({
      enabled: false,
      setLocalEnabled: (v) => offlineLocal.push(v),
      getDevices: () => ({ hostA: { id: "hostA", kind: "host", online: false } }),
      isMock: () => false,
      callRpc: async () => {
        throw new Error("should not call RPC when host offline");
      },
    });
    assert.deepEqual(offlineRes, { syncedHostId: null, hostOffline: true });
    assert.deepEqual(offlineLocal, [false]);

    const rejectedLocal: boolean[] = [];
    await assert.rejects(
      () =>
        syncMobileComputerUseEnabled({
          enabled: true,
          setLocalEnabled: (v) => rejectedLocal.push(v),
          getDevices: () => ({ hostA: { id: "hostA", kind: "host", online: true } }),
          isMock: () => false,
          callRpc: async () => {
            throw new Error("host rejected");
          },
        }),
      /host rejected/,
    );
    assert.deepEqual(rejectedLocal, [], "must not falsely update local toggle when host RPC fails");
  });

  test("MobileConnectorQuickAuthPanel renders honest email connector status without dev jargon", () => {
    const tpl = getConnectorSetupTemplate("email");
    const emailCard: ConnectorSetupCardPayload = {
      setupId: "setup_mobile_email_b33",
      connectorKind: "email",
      title: tpl.title,
      reason: tpl.defaultReason,
      requiredPermissions: [...tpl.requiredPermissions],
      status: "pending",
      fields: [...tpl.fields],
      unlockedTools: [...tpl.unlockedTools],
      createdAt: 1,
    };
    for (const dark of [false, true]) {
      host.reset();
      const tree = host.render(MobileConnectorQuickAuthPanel as unknown as (props: { card: ConnectorSetupCardPayload; mode: "auto_discover"; palette: ReturnType<typeof makePalette>; onConnected: () => void }) => unknown, {
        card: emailCard,
        mode: "auto_discover",
        palette: makePalette(dark),
        onConnected: () => {},
      });
      const note = findNodes(tree, (n) => n.props.testID === "mobile-connector-qa-email-honest-note")[0];
      assert.ok(note, `dark=${dark}: honest email note must render`);
      const txt = collectText([note]);
      assert.ok(txt.includes("仅安全保存邮箱连接凭证"));
      assert.equal(FORBIDDEN_EMAIL_JARGON_RE.test(txt), false);
    }
  });
});
