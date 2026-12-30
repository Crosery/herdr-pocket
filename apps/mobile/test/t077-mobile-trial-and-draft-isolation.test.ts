/**
 * Permanent P0 regression suite for T-26 Mobile Trial Exit Cleanup & Cross-Account Draft Isolation:
 *   1. Cross-account / demo-vs-live composer draft & picture isolation (`useAssistantDraft`) with
 *      same-identity reconnect preservation and multi-device isolation.
 *   2. Demo exit timer cancellation & monotonic session-epoch fencing (`mockLink` + `mockAssistant`
 *      + `assistant.ts` `mockAssistant.bind`): 0 late assistant replies, 0 late notices, 0 warm-cache
 *      pollution, and 0 late `agent.create` host overwrites after exiting demo mode.
 *   3. Optional first-chat direct login & reopen draft preservation (`LocalFirstMobileEntry` /
 *      `FirstMobileEntry.tsx`) while preserving guest/paired isolation and secret redaction.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { ReactNode } from "react";
import type { FirstConversation } from "@herdr-pocket/protocol";
import {
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__hpT077MobileTrialHost__";
const STORAGE_KEY = "__hpT077MobileTrialStorage__";

const host = createInteractiveReactHost();
const storageMap = new Map<string, string>();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;
(globalThis as Record<string, unknown>)[STORAGE_KEY] = storageMap;

installMobileTsxHooks({
  namespace: "hp-t077-trial",
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-hp-t077-trial:pocket-native", shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "pocket-native": "export const PocketNative = null; export const PocketAnimatedImageView = null;",
    "@react-native-async-storage/async-storage": `
      export default {
        async getItem(k) { return globalThis.${STORAGE_KEY}.get(k) ?? null; },
        async setItem(k, v) { globalThis.${STORAGE_KEY}.set(k, v); },
        async removeItem(k) { globalThis.${STORAGE_KEY}.delete(k); },
      };
    `,
    "expo-router": `export const router = { push() {}, replace() {}, back() {} }; export function useFocusEffect() {} export function useIsFocused() { return true; } export function useLocalSearchParams() { return {}; }`,
    "expo-secure-store": `
      const m = new Map();
      export async function getItemAsync(k) { return m.get(k) ?? null; }
      export async function setItemAsync(k, v) { m.set(k, v); }
      export async function deleteItemAsync(k) { m.delete(k); }
    `,
    "expo-constants": `export default { expoConfig: { version: "0.0.0-test" } };`,
    "expo-haptics": `export function impactAsync() {} export const ImpactFeedbackStyle = { Light: 0 };`,
    "expo-linking": `export function createURL(p) { return p; } export function parse() { return {}; }`,
    "react-native-reanimated": `export default {}; export const Easing = { inOut: (x) => x, out: (x) => x, bezier: () => (t) => t, linear: (t) => t, cubic: (t) => t }; export function useSharedValue(v) { return { value: v }; } export function useAnimatedStyle(fn) { return fn(); }`,
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const Text = makeHost("Text");
      export const Modal = makeHost("Modal");
      export const Keyboard = { dismiss() {}, addListener() { return { remove() {} }; } };
      export const Platform = { OS: "android", Version: 34, select: (m) => m.android ?? m.default, constants: {} };
      export const AppState = { currentState: "active", addEventListener() { return { remove() {} }; } };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s, flatten: (s) => s };
      export const InteractionManager = { runAfterInteractions(cb) { cb(); return { cancel() {} }; } };
    `,
    "../MobileOfficialServerCard": `export function MobileOfficialServerCard() { return null; }`,
    "../pocket": `
      import { createElement } from "react";
      export function PocketButton(props) { return createElement("PocketButton", props); }
      export function PocketInput(props) { return createElement("PocketInput", props); }
    `,
    "./FirstMobileStage": `
      import { createElement } from "react";
      export function FirstMobileStage(props) { return createElement("FirstMobileStage", props); }
    `,
    "./FirstMobileEngine": `
      import { createElement } from "react";
      export function FirstMobileEngine(props) { return createElement("FirstMobileEngine", props); }
    `,
    "../../theme/theme": `export function usePalette() { return { ink: "#111", muted: "#666", error: "#e11d48" }; }`,
    "../../lib/session": `
      export async function completePairing() {}
      export function defaultDeviceName() { return "TestPhone"; }
    `,
  },
});

const { useSettings, useLive } = await import("../src/lib/store.ts");
const { mockLink, mockAssistant } = await import("../src/lib/mock.ts");
const {
  useAssistant,
  useAssistantDraft,
  sendToAssistant,
  onAssistantSocketDisconnected,
} = await import("../src/lib/assistant.ts");
const { LocalFirstMobileEntry } = await import("../src/components/first/FirstMobileEntry.tsx");

const DEMO_SERVER = "mock://demo";
const LIVE_SERVER = "https://pocket.example.com";
const WARM_PREFIX = "herdr.assistant.warm.v1:";

const flushMicrotasks = async (turns = 6) => {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
};

function makeFakeAttachment(id: string) {
  return {
    id,
    name: `${id}.png`,
    mime: "image/png",
    data: "iVBORw0KGgo=",
    bytes: 8,
    width: 1,
    height: 1,
  };
}

describe("T-26 Mobile Trial Exit Cleanup & Cross-Account Draft Isolation", () => {
  test("1. useAssistantDraft isolates text & pictures across demo exit, fresh account, return-demo, and multi-device while preserving same-link reconnect", () => {
    useSettings.setState({ server: DEMO_SERVER, deviceId: "dev_this_phone", hydrated: true });
    useAssistantDraft.getState().clearDraft();
    useAssistantDraft.getState().setDraft("demo-unsent");
    useAssistantDraft.getState().setPictures([makeFakeAttachment("demo-img")]);

    // 1a. Same-link disconnect / offline / online reconnect preserves draft & pictures.
    onAssistantSocketDisconnected();
    useLive.setState({ link: "offline" });
    useLive.setState({ link: "online" });
    assert.equal(useAssistantDraft.getState().draft, "demo-unsent");
    assert.equal(useAssistantDraft.getState().pictures.length, 1);

    // 1b. Exit demo -> signed-out state must be completely empty.
    useSettings.setState({ server: null, deviceId: null });
    assert.equal(useAssistantDraft.getState().draft, "");
    assert.equal(useAssistantDraft.getState().pictures.length, 0);

    // 1c. Fresh normal account -> starts clean with zero demo leakage.
    useSettings.setState({ server: LIVE_SERVER, deviceId: "normal_dev_1" });
    assert.equal(useAssistantDraft.getState().draft, "");
    assert.equal(useAssistantDraft.getState().pictures.length, 0);
    useAssistantDraft.getState().setDraft("normal-unsent");
    useAssistantDraft.getState().setPictures([makeFakeAttachment("normal-img")]);

    // 1d. Different device identity on the SAME live server -> strictly isolated.
    useSettings.setState({ server: LIVE_SERVER, deviceId: "normal_dev_2" });
    assert.equal(useAssistantDraft.getState().draft, "");
    assert.equal(useAssistantDraft.getState().pictures.length, 0);

    // 1e. Return to demo -> restores demo's own draft + picture (never normal-unsent).
    useSettings.setState({ server: null, deviceId: null });
    useSettings.setState({ server: DEMO_SERVER, deviceId: "dev_this_phone" });
    assert.equal(useAssistantDraft.getState().draft, "demo-unsent");
    assert.equal(useAssistantDraft.getState().pictures.length, 1);
    assert.equal(useAssistantDraft.getState().pictures[0]?.id, "demo-img");

    // 1f. Return to normal_dev_1 -> restores normal_dev_1's own draft + picture cleanly.
    useSettings.setState({ server: LIVE_SERVER, deviceId: "normal_dev_1" });
    assert.equal(useAssistantDraft.getState().draft, "normal-unsent");
    assert.equal(useAssistantDraft.getState().pictures[0]?.id, "normal-img");

    // Clean up state for subsequent tests.
    useAssistantDraft.getState().clearDraft();
    useSettings.setState({ server: null, deviceId: null });
  });

  test("2. Exiting demo cancels all late mockAssistant reply/notice timers and agent.create timers without polluting normal hosts or warm cache", async (t) => {
    const timers = (
      t as unknown as {
        mock: {
          timers: {
            enable: (opts: { apis: Array<"Date" | "setTimeout" | "setInterval">; now: number }) => void;
            tick: (ms: number) => void;
          };
        };
      }
    ).mock.timers;
    timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.UTC(2030, 0, 1) });

    // 2a. Late assistant reply (900ms) and proactive notice (5000ms) at 0ms, 1000ms, and 5100ms exit delays.
    for (const exitAfterMs of [0, 1000, 5100]) {
      storageMap.clear();
      useSettings.setState({ server: DEMO_SERVER, deviceId: "dev_this_phone", hydrated: true });
      const link = mockLink();
      timers.tick(350);
      await flushMicrotasks();

      await sendToAssistant("overview");
      if (exitAfterMs > 0) {
        timers.tick(exitAfterMs);
        await flushMicrotasks();
      }

      // Sign out of demo and enter normal account.
      link.close();
      useSettings.setState({ server: null, deviceId: null });
      assert.equal(useAssistant.getState().items.length, 0);

      useSettings.setState({ server: LIVE_SERVER, deviceId: "normal" });
      useLive.setState({ link: "online", hasSnapshot: true, devices: { normal: { id: "normal", name: "normal", kind: "host", platform: "darwin", online: true, createdAt: Date.now(), lastSeenAt: Date.now() } }, agents: { normal: [] } });
      useAssistant.setState({
        ready: true,
        busy: false,
        loaded: true,
        unread: 0,
        unreadNoticeIds: [],
        items: [{ id: "real", role: "user", text: "normal-account-only", ts: Date.now() }],
      });

      // Advance well past both 900ms reply and 5000ms notice timers.
      timers.tick(7000);
      await flushMicrotasks();

      const state = useAssistant.getState();
      assert.deepEqual(
        state.items.map((x) => x.id),
        ["real"],
        `lateDemo(${exitAfterMs}ms) must never inject demo items into normal account`,
      );
      assert.equal(state.unread, 0, `lateDemo(${exitAfterMs}ms) must not increment unread`);
      const warmRaw = storageMap.get(`${WARM_PREFIX}${LIVE_SERVER}`);
      const warmItems = warmRaw ? (JSON.parse(warmRaw) as Array<{ id: string }>) : [];
      assert.equal(
        warmItems.some((it) => it.id !== "real"),
        false,
        `lateDemo(${exitAfterMs}ms) must not pollute normal warm cache`,
      );
    }

    // 2b. Pending `agent.create` 1500ms timer cancelled on demo exit — never overwrites normal hosts.
    useSettings.setState({ server: DEMO_SERVER, deviceId: "dev_this_phone", hydrated: true });
    const link2 = mockLink();
    timers.tick(350);
    await flushMicrotasks();

    const createPromise = link2.call("dev_macbook", "agent.create", { launcher: "codex" }, 10_000);
    timers.tick(180);
    await createPromise;

    // Exit BEFORE the 1500ms agent-creation publish fires!
    link2.close();
    useSettings.setState({ server: null, deviceId: null });
    useSettings.setState({ server: LIVE_SERVER, deviceId: "normal" });
    useLive.setState({
      link: "online",
      hasSnapshot: true,
      devices: { normal: { id: "normal", name: "normal", kind: "host", platform: "darwin", online: true, createdAt: Date.now(), lastSeenAt: Date.now() } },
      agents: { normal: [] },
    });

    timers.tick(9000);
    await flushMicrotasks();
    assert.deepEqual(Object.keys(useLive.getState().agents), ["normal"]);
    assert.ok(useLive.getState().devices.normal);

    // 2c. Direct late mockAssistant.notice() call while on live server is also hard-fenced.
    useAssistant.setState({
      ready: true,
      busy: false,
      loaded: true,
      unread: 0,
      unreadNoticeIds: [],
      items: [{ id: "real", role: "user", text: "normal-account-only", ts: Date.now() }],
    });
    mockAssistant.notice("done");
    assert.deepEqual(
      useAssistant.getState().items.map((x) => x.id),
      ["real"],
    );

    useSettings.setState({ server: null, deviceId: null });
  });

  test("3. Optional first-chat direct login & reopen preserves guest draft without leaking secrets or crossing into paired accounts", async () => {
    storageMap.clear();
    host.reset();
    useSettings.setState({
      hydrated: true,
      server: null,
      lastServer: null,
      deviceId: null,
      assistantCustomName: undefined,
      tutorialStatus: 0,
    });

    let reopenFn: (() => void) | undefined;
    const entryProps = {
      original: (reopen?: () => void): ReactNode => {
        reopenFn = reopen;
        return { $$type: "el", type: "OriginalConnect", props: { hasReopen: Boolean(reopen) } } as unknown as ReactNode;
      },
    };
    const renderAndFlush = async () => {
      const tree = host.render(LocalFirstMobileEntry, entryProps);
      host.flushEffects();
      await flushMicrotasks(8);
      return tree;
    };

    // Hydrate guestLeft + mount fresh Chat + FirstConversation.
    await renderAndFlush();
    await renderAndFlush();
    let tree = host.render(LocalFirstMobileEntry, entryProps);

    const stages1 = findNodes(tree, (n) => n.tag === "FirstMobileStage");
    assert.equal(stages1.length, 1, "must render FirstMobileStage in local first chat");
    const stageProps1 = stages1[0]!.props as { session: FirstConversation; onExit: () => void };

    const draftInput = "请帮我检查一下这次改动。";
    await stageProps1.session.dispatch({ type: "type", value: draftInput });
    await stageProps1.session.dispatch({ type: "submit" });
    await stageProps1.session.dispatch({ type: "pair" });
    await stageProps1.session.dispatch({ type: "back" });
    await stageProps1.session.dispatch({ type: "back" });
    assert.equal(stageProps1.session.snapshot().input, draftInput, "inline-back preserves 12-char draft");

    // Tap direct login -> deposits guest draft & writes guestLeft="1" -> full unmount of Chat.
    stageProps1.onExit();
    await flushMicrotasks(8);
    host.reset();

    // Re-enter entry (now closed=true from guestLeft="1") -> renders original(reopen) -> tap reopen -> fresh Chat mount!
    await renderAndFlush();
    host.render(LocalFirstMobileEntry, entryProps);
    assert.ok(typeof reopenFn === "function", "direct login must provide reopen handle back to first chat");

    reopenFn!();
    await renderAndFlush();
    tree = host.render(LocalFirstMobileEntry, entryProps);

    const stages2 = findNodes(tree, (n) => n.tag === "FirstMobileStage");
    assert.equal(stages2.length, 1, "reopen must mount FirstMobileStage again");
    const stageProps2 = stages2[0]!.props as { session: FirstConversation; onExit: () => void };
    assert.equal(
      stageProps2.session.snapshot().input,
      draftInput,
      "direct-reopen without pairing must preserve full 12-char guest draft across full Chat unmount/remount",
    );

    // Security control: sensitive secret strings are NEVER preserved across direct login reopen.
    const syntheticKey = ["sk", "proj", "1234567890abcdef1234567890"].join("-");
    await stageProps2.session.dispatch({ type: "type", value: syntheticKey });
    stageProps2.onExit();
    await flushMicrotasks(8);
    host.reset();
    await renderAndFlush();
    host.render(LocalFirstMobileEntry, entryProps);
    reopenFn!();
    await renderAndFlush();
    tree = host.render(LocalFirstMobileEntry, entryProps);
    const stages3 = findNodes(tree, (n) => n.tag === "FirstMobileStage");
    assert.equal((stages3[0]!.props as { session: FirstConversation }).session.snapshot().input, "");
  });
});
