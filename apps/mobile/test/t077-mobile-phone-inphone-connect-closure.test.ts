/**
 * Behavioral regression suite for T-05 Native Mobile Companion Phone In-Phone Connect Closure:
 * 1. Messages tab identity header shows `${name}的手机` (NEVER appending `· 消息来源`),
 *    while Sources tab shows `${name}的手机 · 消息来源` and Partners tab shows `${name}的手机 · 伙伴`.
 * 2. Zero-item Sources tab hides `(0)` filter pill row and search bar, showing crisp in-phone
 *    onboarding actions (`接入外部应用` + 5 platform quick-chips + `添加订阅源`).
 * 3. Full in-phone step-1 binding closure for Feishu (main + project bot, 403 permission error,
 *    untrusted QR URL block, real pending step 1, cancel, 1-click back) and QQ/WeChat
 *    (`/v1/assistant/social/provision/start`, 404 outdated relay honesty, demo-mode honesty),
 *    plus non-main project bot identity guardrail (0 main-only leaks or unauthorized binds).
 * 4. Full in-phone RSS subscription closure (`/v1/assistant/connectors/discover`, URL validation,
 *    403 permission error honesty, 200 success + config refresh + 1-click back).
 * 5. Already-connected state renders filters + search AND keeps `+ 添加连接` / `+ 添加订阅` reachable.
 *
 * Strictly compiled JSX execution via `_tsxRenderHelper.mjs` — zero `.tsx` source regex/grep,
 * zero external network calls, zero `expo-system-ui` / `expo-secure-store` native leaks.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_T077_INPHONE_CONNECT_HOST__";
const ENV_KEY = "__HP_T077_INPHONE_CONNECT_ENV__";
const host = createInteractiveReactHost();
const env = {
  linkStatus: "online",
  server: "https://pocket.example.com",
  token: "tok_inphone_test",
  connectors: [] as Array<Record<string, unknown>>,
  configError: null as string | null,
  loadConfigCalls: 0,
  routerLog: [] as string[],
};
const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[ENV_KEY] = env;
const NS = "hp-t077-inphone-connect";

installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    if (specifier === "./MobileLivingCompanion") return { url: `virtual-${NS}:living`, shortCircuit: true };
    if (specifier === "./MobileAssistantMediaAttachments") return { url: `virtual-${NS}:media-att`, shortCircuit: true };
    if (specifier === "./MobilePhonePartnerTab") return { url: `virtual-${NS}:partner-tab`, shortCircuit: true };
    if (specifier === "./MobilePhoneSkinShowcase") return { url: `virtual-${NS}:skin-showcase`, shortCircuit: true };
    if (specifier === "./PocketKeyboardAvoidingView") return { url: `virtual-${NS}:kav`, shortCircuit: true };
    if (specifier === "./MobileOnboardingPhoneCard") return { url: `virtual-${NS}:onb-card`, shortCircuit: true };
    if (specifier === "react-native-qrcode-svg") return { url: `virtual-${NS}:qr-svg`, shortCircuit: true };
    if (specifier === "../lib/assistantAttachments") return { url: `virtual-${NS}:att-lib`, shortCircuit: true };
    if (specifier === "../lib/auth" || specifier === "./auth") return { url: `virtual-${NS}:auth`, shortCircuit: true };
    if (specifier === "../lib/teaHouse") return { url: `virtual-${NS}:tea`, shortCircuit: true };
    if (specifier === "../lib/teaHouseHelpers") return { url: `virtual-${NS}:tea-helpers`, shortCircuit: true };
    if (specifier === "../lib/mobileProjectBotClient" || specifier === "../src/lib/mobileProjectBotClient") return { url: `virtual-${NS}:proj-bots`, shortCircuit: true };
    if (specifier === "../lib/assistant" || specifier === "../src/lib/assistant") return { url: `virtual-${NS}:assistant`, shortCircuit: true };
    if (specifier === "../lib/assistantConfig" || specifier === "../src/lib/assistantConfig") return { url: `virtual-${NS}:assistant-config`, shortCircuit: true };
    if (specifier === "../lib/store" || specifier === "./store" || specifier === "../src/lib/store") return { url: `virtual-${NS}:store`, shortCircuit: true };
    if (specifier === "./mock") return { url: `virtual-${NS}:mock`, shortCircuit: true };
    if (specifier === "../theme/pocketMotion") return { url: `virtual-${NS}:motion`, shortCircuit: true };
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "expo-router": `export const router = { push(p){ globalThis.${ENV_KEY}.routerLog.push("push:" + String(p)); }, navigate(p){ globalThis.${ENV_KEY}.routerLog.push("nav:" + String(p)); } };`,
    "react-native": `
      import { createElement } from "react";
      const mk = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = mk("View");
      export const Modal = mk("Modal");
      export const ScrollView = mk("ScrollView");
      export const Pressable = mk("Pressable");
      export const TextInput = mk("TextInput");
      export const Image = mk("Image");
      export const Text = mk("Text");
      export const StyleSheet = { hairlineWidth: 1, absoluteFill: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }, create: (s) => s };
      export function useWindowDimensions() { return { width: 390, height: 844 }; }
    `,
    "react-native-paper": `import { createElement } from "react"; export function Text(props) { return createElement("Text", props, props?.children); }`,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 44, bottom: 34, left: 0, right: 0 }; }`,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t }; export default {};`,
    living: `import { createElement } from "react"; export function MobileLivingCompanion(p) { return createElement("MobileLivingCompanion", p); } export function resolveMobileCompanionStaticPoster() { return 1; }`,
    "media-att": `import { createElement } from "react"; export function MobileAssistantMediaAttachments(p) { return createElement("MobileAssistantMediaAttachments", p); }`,
    "partner-tab": `import { createElement } from "react"; export function MobilePhonePartnerTab(p) { return createElement("MobilePhonePartnerTab", p); }`,
    "skin-showcase": `import { createElement } from "react"; export function MobilePhoneSkinShowcase(p) { return createElement("MobilePhoneSkinShowcase", p); } export function MobilePhoneWallpaperBackdrop(p) { return createElement("MobilePhoneWallpaperBackdrop", p); }`,
    kav: `import { createElement } from "react"; export function PocketKeyboardAvoidingView(p) { return createElement("PocketKeyboardAvoidingView", p, p?.children); }`,
    "onb-card": `export function MobileSinglePhoneEntryButton() { return null; }`,
    "qr-svg": `import { createElement } from "react"; export default function QrCodeSvg(p) { return createElement("QrCodeSvg", p); }`,
    "att-lib": `export function getCachedMobileAssistantAttachmentUri() { return null; } export async function loadMobileAssistantAttachmentUri() { return null; }`,
    auth: `export async function loadToken() { return globalThis.${ENV_KEY}.token; }`,
    mock: `export const isMockServer = (s) => Boolean(s && /^mock:\\/\\//i.test(String(s).trim()));`,
    "tea-helpers": `export function isMobileAssistantConsultMessage() { return false; } export function resolveTeaProfileAvatarOption() { return null; }`,
    motion: `export function useReducedMotionFlag() { return true; } export function resolveTactilePressScale() { return 1; } export function triggerCommitHaptic() {}`,
    tea: `
      import { create } from "zustand";
      export const useTeaHouse = create((set) => ({
        identity: null, rooms: [], messagesByRoom: {}, unreadByRoom: {}, activeRoomId: null,
        setActiveRoom: (id) => set({ activeRoomId: id }),
        ensureInitialized: async () => {},
        syncNow: async () => {},
        sendMessage: async () => {},
      }));
    `,
    "proj-bots": `
      import { create } from "zustand";
      export const useMobileProjectBots = create(() => ({ overview: { projects: [] } }));
      export const loadMobileProjectBots = async () => {};
    `,
    assistant: `
      import { create } from "zustand";
      export const useAssistant = create(() => ({
        items: [], busy: false, teaHouseEnabled: false, reminders: [],
      }));
    `,
    "assistant-config": `
      import { create } from "zustand";
      export const useAssistantConfig = create(() => ({
        config: { connectors: [] },
        configError: null,
        memories: [],
        memoriesError: null,
      }));
      export const loadConfig = async () => {
        globalThis.${ENV_KEY}.loadConfigCalls += 1;
        useAssistantConfig.setState({
          config: { connectors: [...globalThis.${ENV_KEY}.connectors] },
          configError: globalThis.${ENV_KEY}.configError,
        });
      };
      export const loadMemories = async () => {};
    `,
    store: `
      import { create } from "zustand";
      export const useLive = create(() => ({ link: "online" }));
      export const useSettings = create(() => ({ server: "https://pocket.example.com", deviceId: "dev_mob_t05" }));
    `,
  },
});

const { MobileAssistantPhoneSheet } = await import("../src/components/MobileAssistantPhoneSheet.tsx");
const {
  formatInPhoneConnectError,
  resolveInPhonePlatformAccess,
  resolveMobilePhoneSystemBackAction,
  validateInPhoneRssUrl,
} = await import("../src/lib/mobilePhoneSourceConnectHelpers.ts");
const { useAssistant } = await import("../src/lib/assistant");
const { useAssistantConfig } = await import("../src/lib/assistantConfig");
const { useMobileProjectBots } = await import("../src/lib/mobileProjectBotClient");
const { useLive, useSettings } = await import("../src/lib/store");
const { makePalette } = await import("../src/theme/tokens.ts");
const darkPalette = makePalette(true);
const lightPalette = makePalette(false);

const RenderSheet = MobileAssistantPhoneSheet as unknown as (props: Record<string, unknown>) => unknown;
const EMOJI_RE = /\p{Extended_Pictographic}/u;
const FORBIDDEN_COPY_RE = /连接器|定时与连接|工具箱|配置|茶话会|社交账号|茶友|茶桌/u;
const EXTERNAL_JUMP_COPY_RE = /管理连接|管理订阅|管理消息来源|带到主对话|去接入外部应用/u;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

function resetTestState(opts?: {
  server?: string;
  connectors?: Array<Record<string, unknown>>;
  teaHouseEnabled?: boolean;
  bots?: Array<Record<string, unknown>>;
}) {
  const server = opts?.server ?? "https://pocket.example.com";
  env.server = server;
  env.token = "tok_inphone_test";
  env.connectors = opts?.connectors ? [...opts.connectors] : [];
  env.configError = null;
  env.loadConfigCalls = 0;
  env.routerLog.length = 0;
  useSettings.setState({ server, deviceId: "dev_mob_t05" });
  useLive.setState({ link: "online" });
  useAssistant.setState({
    items: [],
    busy: false,
    teaHouseEnabled: opts?.teaHouseEnabled ?? false,
    reminders: [],
  });
  useAssistantConfig.setState({
    config: { connectors: [...env.connectors] } as never,
    configError: null,
    memories: [],
    memoriesError: null,
  });
  useMobileProjectBots.setState({
    overview: {
      projects: (opts?.bots ?? []).map((b) => ({
        bot: { projectId: String(b.id ?? ""), name: String(b.name ?? ""), soulSummary: String(b.role ?? "") },
      })),
    } as never,
  });
  host.reset();
  host.setDark(true);
}

describe("T-05 Native Mobile Phone In-Phone Connect Closure, Zero-Item Cleanliness & Header Title", () => {
  test("pure helpers validate RSS URLs, enforce project-bot identity guardrails, and format permission/version errors honestly", () => {
    assert.equal(validateInPhoneRssUrl("").ok, false);
    assert.equal(validateInPhoneRssUrl("ftp://bad.example/feed").ok, false);
    const valid = validateInPhoneRssUrl("  https://feeds.example.com/tech.xml ");
    assert.equal(valid.ok, true);
    if (valid.ok) assert.equal(valid.url, "https://feeds.example.com/tech.xml");

    assert.equal(resolveInPhonePlatformAccess("feishu", true, "小羊").allowed, true);
    assert.equal(resolveInPhonePlatformAccess("wechat", true, "小羊").allowed, true);
    assert.equal(resolveInPhonePlatformAccess("feishu", false, "质检伙伴").allowed, true);
    const blockedWechat = resolveInPhonePlatformAccess("wechat", false, "质检伙伴");
    assert.equal(blockedWechat.allowed, false);
    assert.ok(blockedWechat.reason?.includes("主助理"));
    assert.ok(blockedWechat.reason?.includes("飞书"));

    assert.ok(formatInPhoneConnectError({ status: 403, message: "forbidden" }, "失败").includes("权限"));
    assert.ok(formatInPhoneConnectError({ status: 404, message: "not_found" }, "失败").includes("升级中继"));
    assert.ok(formatInPhoneConnectError({ status: 401, message: "unauthorized" }, "失败").includes("授权已失效"));
  });

  test("Messages tab header renders `${name}的手机` (ZERO `· 消息来源`), while Sources & Partners tabs differentiate cleanly", () => {
    resetTestState({
      teaHouseEnabled: true,
      bots: [{ id: "bot_qa", name: "质检伙伴", role: "质量审查", status: "online" }],
    });
    const fetchStub = (async () => jsonResponse({ threads: [] })) as unknown as typeof fetch;
    const props = {
      visible: true,
      palette: darkPalette,
      assistantName: "小羊",
      fetchImpl: fetchStub,
      onDismiss: () => {},
    };

    // 1. Default Messages tab -> 小羊的手机 (NEVER `小羊的手机 · 消息来源`)
    let tree = host.render(RenderSheet, props);
    const msgTitleNode = findNodes(tree, (n) => n.props.testID === "phone-identity-title")[0]!;
    assert.equal(collectText([msgTitleNode]), "小羊的手机");
    assert.equal(collectText(tree).includes("小羊的手机 · 消息来源"), false);

    // 2. Switch to Sources tab -> 小羊的手机 · 消息来源
    (findNodes(tree, (n) => n.props.testID === "phone-tab-sources")[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, props);
    assert.equal(collectText([findNodes(tree, (n) => n.props.testID === "phone-identity-title")[0]!]), "小羊的手机 · 消息来源");

    // 3. Switch to Partners tab -> 小羊的手机 · 伙伴
    (findNodes(tree, (n) => n.props.testID === "phone-tab-partners")[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, props);
    assert.equal(collectText([findNodes(tree, (n) => n.props.testID === "phone-identity-title")[0]!]), "小羊的手机 · 伙伴");

    // 4. Switch back to Messages + switch seat to 质检伙伴 -> 质检伙伴的手机
    (findNodes(tree, (n) => n.props.testID === "phone-tab-messages")[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, props);
    (findNodes(tree, (n) => n.props.testID === "phone-assistant-seat-bot_qa")[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, props);
    assert.equal(collectText([findNodes(tree, (n) => n.props.testID === "phone-identity-title")[0]!]), "质检伙伴的手机");
  });

  test("Zero-item Sources tab removes search box and `(0)` filter pill noise, exposing direct in-phone connect & subscribe actions", () => {
    resetTestState({ connectors: [] });
    let dismissCount = 0;
    const fetchStub = (async () => jsonResponse({ threads: [] })) as unknown as typeof fetch;
    const props = {
      visible: true,
      palette: darkPalette,
      assistantName: "小羊",
      fetchImpl: fetchStub,
      onDismiss: () => { dismissCount += 1; },
    };

    // Start from empty Messages tab -> tap `查看消息来源` CTA -> stays inside phone!
    let tree = host.render(RenderSheet, props);
    const emptyCta = findNodes(tree, (n) => n.props.testID === "phone-empty-open-sources-btn")[0]!;
    (emptyCta.props.onPress as () => void)();
    tree = host.render(RenderSheet, props);

    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-sources-tab").length, 1);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-sources-zero-onboarding").length, 1);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-sources-search-input").length, 0, "search input must be hidden when 0 items");
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-sources-filter-all").length, 0, "filter pills must be hidden when 0 items");
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-sources-filter-accounts").length, 0);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-sources-filter-feeds").length, 0);

    // Direct in-phone actions + 5 platform quick-picks present
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-sources-add-app-btn").length, 1);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-sources-add-rss-btn").length, 1);
    for (const pid of ["feishu", "wechat", "qq", "wecom", "dingtalk"]) {
      assert.equal(findNodes(tree, (n) => n.props.testID === `phone-sources-quick-platform-${pid}`).length, 1);
    }

    const txt = collectText(tree);
    assert.equal(txt.includes("(0)"), false, "must NOT show redundant `(0)` counters in zero-item onboarding");
    assert.equal(EMOJI_RE.test(txt), false);
    assert.equal(FORBIDDEN_COPY_RE.test(txt), false);
    assert.equal(EXTERNAL_JUMP_COPY_RE.test(txt), false);
    assert.equal(env.routerLog.length, 0);
    assert.equal(dismissCount, 0);
  });

  test("Full in-phone Feishu binding step-1 journey: 403 permission error honesty -> untrusted QR block -> real step 1 + cancel + 1-click back -> project bot isolation", async () => {
    resetTestState({
      connectors: [],
      bots: [{ id: "bot_qa", name: "质检伙伴", role: "质量审查", status: "online" }],
    });
    const requests: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];
    let feishuMode: "deny403" | "untrustedQr" | "ok" = "deny403";

    const fetchStub = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      requests.push({ url, method, body });

      if (url.includes("/v1/assistant/social-phone/state")) return jsonResponse({ threads: [] });
      if (url.includes("/v1/assistant/feishu/bindings")) return jsonResponse({ ok: true, bindings: [], roomPolicies: [] });
      if (url.includes("/v1/assistant/feishu/provision/begin")) {
        if (feishuMode === "deny403") {
          return jsonResponse({ error: { message: "无权限创建飞书机器人，请联系工作区管理员" } }, 403);
        }
        if (feishuMode === "untrustedQr") {
          return jsonResponse({
            ok: true,
            attempt: {
              id: "sp_evil",
              platform: "feishu",
              status: "pending",
              qrUrl: "https://evil.example.invalid/phish",
              createdAt: Date.now(),
              expiresAt: Date.now() + 300_000,
            },
          });
        }
        return jsonResponse({
          ok: true,
          attempt: {
            id: "sp_feishu_real_1",
            platform: "feishu",
            status: "pending",
            qrUrl: "https://open.feishu.cn/page/launcher?attempt=sp_feishu_real_1",
            instruction: "请用飞书扫一扫确认创建并绑定机器人",
            statusText: "等待飞书确认…",
            createdAt: Date.now(),
            expiresAt: Date.now() + 300_000,
          },
        });
      }
      if (url.includes("/v1/assistant/social/provision/sp_feishu_real_1/cancel")) {
        return jsonResponse({ ok: true, status: "cancelled" });
      }
      return jsonResponse({ ok: true });
    }) as unknown as typeof fetch;

    let dismissCount = 0;
    const props = {
      visible: true,
      palette: lightPalette,
      assistantName: "小羊",
      initialTab: "sources",
      fetchImpl: fetchStub,
      onDismiss: () => { dismissCount += 1; },
    };

    // 1. Open Sources -> tap `接入外部应用` -> choose Feishu
    let tree = host.render(RenderSheet, props);
    (findNodes(tree, (n) => n.props.testID === "phone-sources-add-app-btn")[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, props);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-connect-platform-list").length, 1);

    (findNodes(tree, (n) => n.props.testID === "phone-connect-platform-feishu")[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, props);
    await flushMicrotasks();
    tree = host.render(RenderSheet, props);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-connect-platform-step1").length, 1);

    // 2. 403 Permission Denied -> shows concrete reason, NEVER fakes step 1 or success
    (findNodes(tree, (n) => n.props.testID === "phone-connect-start-btn")[0]!.props.onPress as () => void)();
    await flushMicrotasks();
    tree = host.render(RenderSheet, props);
    const errNode = findNodes(tree, (n) => n.props.testID === "phone-source-connect-error")[0]!;
    assert.ok(collectText([errNode]).includes("无权限创建飞书机器人"));
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-connect-step1-active").length, 0);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-connect-success").length, 0);

    // 3. Untrusted QR URL -> blocked by official host sanitizer
    feishuMode = "untrustedQr";
    (findNodes(tree, (n) => n.props.testID === "phone-connect-start-btn")[0]!.props.onPress as () => void)();
    await flushMicrotasks();
    tree = host.render(RenderSheet, props);
    assert.ok(collectText([findNodes(tree, (n) => n.props.testID === "phone-source-connect-error")[0]!]).includes("安全域名校验"));
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-connect-step1-active").length, 0);

    // 4. Valid Step-1 pending response -> shows QR card, official host, real payload, and cancel works
    feishuMode = "ok";
    (findNodes(tree, (n) => n.props.testID === "phone-connect-start-btn")[0]!.props.onPress as () => void)();
    await flushMicrotasks();
    tree = host.render(RenderSheet, props);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-connect-step1-active").length, 1);
    assert.ok(collectText(tree).includes("等待飞书确认"));
    const lastBegin = [...requests].reverse().find((r) => r.url.includes("/feishu/provision/begin"));
    assert.equal(lastBegin?.body?.targetKind, "main");
    assert.equal(lastBegin?.body?.region, "feishu");

    // Cancel active attempt
    (findNodes(tree, (n) => n.props.testID === "phone-connect-cancel-btn")[0]!.props.onPress as () => void)();
    await flushMicrotasks();
    tree = host.render(RenderSheet, props);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-connect-step1-active").length, 0);
    assert.ok(requests.some((r) => r.url.includes("/sp_feishu_real_1/cancel")));

    // 5. 1-click Back returns cleanly to Sources view inside the phone
    (findNodes(tree, (n) => n.props.testID === "phone-source-connect-back-btn")[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, props);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-source-connect-view").length, 0);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-sources-zero-onboarding").length, 1);

    // 6. Switch to project bot `质检伙伴`: WeChat is blocked by guardrail, Feishu binds `targetKind: "project", botId: "bot_qa"`
    (findNodes(tree, (n) => n.props.testID === "phone-assistant-seat-bot_qa")[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, props);
    (findNodes(tree, (n) => n.props.testID === "phone-sources-add-app-btn")[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, props);
    await flushMicrotasks();
    tree = host.render(RenderSheet, props);

    // Switch platform list -> pick WeChat -> identity guardrail prevents unauthorized bind
    (findNodes(tree, (n) => n.props.testID === "phone-connect-change-platform-btn")[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, props);
    (findNodes(tree, (n) => n.props.testID === "phone-connect-platform-wechat")[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, props);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-source-connect-guardrail").length, 1);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-connect-start-btn").length, 0);

    // Tap shortcut to Feishu -> binds as project bot `bot_qa`
    (findNodes(tree, (n) => n.props.testID === "phone-connect-switch-feishu-btn")[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, props);
    await flushMicrotasks();
    tree = host.render(RenderSheet, props);
    (findNodes(tree, (n) => n.props.testID === "phone-connect-start-btn")[0]!.props.onPress as () => void)();
    await flushMicrotasks();
    tree = host.render(RenderSheet, props);
    const botBegin = [...requests].reverse().find((r) => r.url.includes("/feishu/provision/begin"));
    assert.equal(botBegin?.body?.targetKind, "project");
    assert.equal(botBegin?.body?.botId, "bot_qa");

    // Clean up polling timers by returning back
    (findNodes(tree, (n) => n.props.testID === "phone-source-connect-back-btn")[0]!.props.onPress as () => void)();
    host.render(RenderSheet, props);
    assert.equal(env.routerLog.length, 0);
    assert.equal(dismissCount, 0);
  });

  test("QQ/WeChat step 1 handles 404 outdated relay & real pending QR honestly, and demo mode refuses to fake bindings", async () => {
    resetTestState({ connectors: [] });
    const requests: Array<{ url: string; body: Record<string, unknown> | null }> = [];
    let qqMode: "outdated404" | "ok" = "outdated404";

    const fetchStub = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      requests.push({ url, body });
      if (url.includes("/v1/assistant/social-phone/state")) return jsonResponse({ threads: [] });
      if (url.includes("/v1/assistant/social/provision/start")) {
        if (qqMode === "outdated404") return jsonResponse({ error: { message: "not_found" } }, 404);
        return jsonResponse({
          id: "sp_qq_1",
          platform: "qq",
          status: "pending",
          qrUrl: "https://q.qq.com/qr/demo123",
          instruction: "请用手机 QQ 扫码确认接入",
          statusText: "等待 QQ 扫码…",
          createdAt: Date.now(),
          expiresAt: Date.now() + 300_000,
        });
      }
      return jsonResponse({ ok: true });
    }) as unknown as typeof fetch;

    const props = {
      visible: true,
      palette: darkPalette,
      assistantName: "小羊",
      initialTab: "sources",
      fetchImpl: fetchStub,
      onDismiss: () => {},
    };

    // Quick-tap QQ directly from zero-item onboarding
    let tree = host.render(RenderSheet, props);
    (findNodes(tree, (n) => n.props.testID === "phone-sources-quick-platform-qq")[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, props);

    // 404 outdated relay -> honest upgrade error
    (findNodes(tree, (n) => n.props.testID === "phone-connect-start-btn")[0]!.props.onPress as () => void)();
    await flushMicrotasks();
    tree = host.render(RenderSheet, props);
    assert.ok(collectText([findNodes(tree, (n) => n.props.testID === "phone-source-connect-error")[0]!]).includes("升级中继"));

    // Real 200 -> active step 1 with verified q.qq.com host
    qqMode = "ok";
    (findNodes(tree, (n) => n.props.testID === "phone-connect-start-btn")[0]!.props.onPress as () => void)();
    await flushMicrotasks();
    tree = host.render(RenderSheet, props);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-connect-step1-active").length, 1);
    const startReq = [...requests].reverse().find((r) => r.url.includes("/social/provision/start"));
    assert.equal(startReq?.body?.platform, "qq");
    (findNodes(tree, (n) => n.props.testID === "phone-source-connect-back-btn")[0]!.props.onPress as () => void)();
    host.render(RenderSheet, props);

    // Demo mode (`mock://demo`) -> honest banner + refuses to fake binding with 0 network calls
    resetTestState({ server: "mock://demo", connectors: [] });
    let demoNetCalls = 0;
    const demoFetch = (async () => { demoNetCalls += 1; return jsonResponse({ ok: true }); }) as unknown as typeof fetch;
    const demoProps = { ...props, fetchImpl: demoFetch };
    tree = host.render(RenderSheet, demoProps);
    (findNodes(tree, (n) => n.props.testID === "phone-sources-quick-platform-wechat")[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, demoProps);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-source-connect-demo-banner").length, 1);
    (findNodes(tree, (n) => n.props.testID === "phone-connect-start-btn")[0]!.props.onPress as () => void)();
    await flushMicrotasks();
    tree = host.render(RenderSheet, demoProps);
    assert.ok(collectText([findNodes(tree, (n) => n.props.testID === "phone-source-connect-error")[0]!]).includes("演示模式"));
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-connect-step1-active").length, 0);
    assert.equal(demoNetCalls, 0);
  });

  test("In-phone RSS subscription closure validates URL, reports 403 honestly, succeeds via /connectors/discover, refreshes config, and returns 1-click", async () => {
    resetTestState({ connectors: [] });
    const discoverRequests: Array<Record<string, unknown>> = [];
    let discoverMode: "deny403" | "ok" = "deny403";

    const fetchStub = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/v1/assistant/social-phone/state")) return jsonResponse({ threads: [] });
      if (url.includes("/v1/assistant/connectors/discover")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        discoverRequests.push(body);
        if (discoverMode === "deny403") {
          return jsonResponse({ ok: false, connectorKind: "rss", message: "无权限添加订阅源（HTTP 403）" }, 403);
        }
        env.connectors = [
          {
            id: "conn_rss_1",
            kind: "rss",
            label: "行业日报",
            endpoint: "https://news.example.com/rss.xml",
            enabled: true,
            liveState: "connected",
          },
        ];
        return jsonResponse({
          ok: true,
          connectorKind: "rss",
          discoveredUrl: "https://news.example.com/rss.xml",
          title: "行业日报",
          connected: true,
          connectorId: "conn_rss_1",
        });
      }
      return jsonResponse({ ok: true });
    }) as unknown as typeof fetch;

    const props = {
      visible: true,
      palette: darkPalette,
      assistantName: "小羊",
      initialTab: "sources",
      fetchImpl: fetchStub,
      onDismiss: () => {},
    };

    let tree = host.render(RenderSheet, props);
    (findNodes(tree, (n) => n.props.testID === "phone-sources-add-rss-btn")[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, props);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-connect-rss-form").length, 1);

    // 1. Empty URL -> honest validation error, 0 network calls
    (findNodes(tree, (n) => n.props.testID === "phone-rss-submit-btn")[0]!.props.onPress as () => void)();
    await flushMicrotasks();
    tree = host.render(RenderSheet, props);
    assert.ok(collectText([findNodes(tree, (n) => n.props.testID === "phone-source-connect-error")[0]!]).includes("请输入"));
    assert.equal(discoverRequests.length, 0);

    // 2. Valid URL + 403 denial -> honest error, zero fake success
    (findNodes(tree, (n) => n.props.testID === "phone-rss-url-input")[0]!.props.onChangeText as (v: string) => void)("https://news.example.com/rss.xml");
    (findNodes(tree, (n) => n.props.testID === "phone-rss-label-input")[0]!.props.onChangeText as (v: string) => void)("行业日报");
    tree = host.render(RenderSheet, props);
    (findNodes(tree, (n) => n.props.testID === "phone-rss-submit-btn")[0]!.props.onPress as () => void)();
    await flushMicrotasks();
    tree = host.render(RenderSheet, props);
    assert.ok(collectText([findNodes(tree, (n) => n.props.testID === "phone-source-connect-error")[0]!]).includes("无权限"));
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-connect-success").length, 0);

    // 3. Valid URL + 200 success -> real payload, refreshes config, 1-click returns to populated Sources tab!
    discoverMode = "ok";
    const beforeRefresh = env.loadConfigCalls;
    (findNodes(tree, (n) => n.props.testID === "phone-rss-submit-btn")[0]!.props.onPress as () => void)();
    await flushMicrotasks();
    tree = host.render(RenderSheet, props);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-connect-success").length, 1);
    assert.ok(collectText(tree).includes("行业日报"));
    assert.ok(env.loadConfigCalls > beforeRefresh, "successful RSS add must refresh config");
    assert.equal(discoverRequests.at(-1)?.connectorKind, "rss");
    assert.equal(discoverRequests.at(-1)?.autoConnect, true);

    // Tap `返回来源查看` -> now populated state shows filters, search, new subscription, AND `+ 添加连接` / `+ 添加订阅`!
    (findNodes(tree, (n) => n.props.testID === "phone-connect-done-back-btn")[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, props);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-sources-zero-onboarding").length, 0);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-sources-filter-all").length, 1);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-sources-search-input").length, 1);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-sources-add-app-btn").length, 1, "connected state must keep + 添加连接");
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-sources-add-rss-btn").length, 1, "connected state must keep + 添加订阅");
    assert.ok(collectText(tree).includes("行业日报"));
    assert.equal(env.routerLog.length, 0);
  });

  test("Android system Back (Modal.onRequestClose) pops in-phone sub-views layer-by-layer (Feishu/RSS connect, Dress-Up, Update detail) before dismissing phone, while top-right × still dismisses immediately", () => {
    // Pure solver coverage
    assert.equal(resolveMobilePhoneSystemBackAction({ hasChildBackHandler: true, activeTab: "sources", hasActiveThread: false, hasActiveUpdate: false }), "pop_child_handler");
    assert.equal(resolveMobilePhoneSystemBackAction({ hasChildBackHandler: false, activeTab: "dressup", hasActiveThread: false, hasActiveUpdate: false }), "exit_dressup");
    assert.equal(resolveMobilePhoneSystemBackAction({ hasChildBackHandler: false, activeTab: "messages", hasActiveThread: true, hasActiveUpdate: false }), "exit_thread");
    assert.equal(resolveMobilePhoneSystemBackAction({ hasChildBackHandler: false, activeTab: "messages", hasActiveThread: false, hasActiveUpdate: true }), "exit_update");
    assert.equal(resolveMobilePhoneSystemBackAction({ hasChildBackHandler: false, activeTab: "sources", hasActiveThread: false, hasActiveUpdate: false }), "dismiss_phone");

    // 1. Reproduce exact AVD v23-feishu-enter -> v23-feishu-sysback path
    resetTestState({ connectors: [] });
    let dismissCount = 0;
    const fetchStub = (async () => jsonResponse({ threads: [] })) as unknown as typeof fetch;
    const props = {
      visible: true,
      palette: lightPalette,
      assistantName: "小羊",
      initialTab: "sources",
      fetchImpl: fetchStub,
      onDismiss: () => { dismissCount += 1; },
    };

    let tree = host.render(RenderSheet, props);
    host.flushEffects();
    // Enter Feishu connect sub-view
    (findNodes(tree, (n) => n.props.testID === "phone-sources-quick-platform-feishu")[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, props);
    host.flushEffects();
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-source-connect-view").length, 1);

    // 1st Android system Back -> returns to Sources tab INSIDE phone (dismissCount === 0!)
    const modal1 = findNodes(tree, (n) => n.tag === "Modal")[0]!;
    (modal1.props.onRequestClose as () => void)();
    tree = host.render(RenderSheet, props);
    host.flushEffects();
    assert.equal(dismissCount, 0, "1st system Back from Feishu connect must return to Sources, NOT dismiss phone");
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-source-connect-view").length, 0);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-sources-zero-onboarding").length, 1);

    // Enter Dress-Up sub-view -> 1st Android system Back returns to Messages tab (dismissCount STILL 0!)
    (findNodes(tree, (n) => n.props.testID === "phone-open-dressup-btn")[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, props);
    host.flushEffects();
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-dressup-header").length, 1);
    (findNodes(tree, (n) => n.tag === "Modal")[0]!.props.onRequestClose as () => void)();
    tree = host.render(RenderSheet, props);
    host.flushEffects();
    assert.equal(dismissCount, 0, "system Back from Dress-Up must return to Messages, NOT dismiss phone");
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-dressup-header").length, 0);
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-tab-messages").length, 1);

    // At top-level Messages tab: Android system Back now cleanly dismisses the entire phone (dismissCount === 1)
    (findNodes(tree, (n) => n.tag === "Modal")[0]!.props.onRequestClose as () => void)();
    assert.equal(dismissCount, 1, "system Back at top-level phone tab must dismiss phone");

    // Enter RSS connect sub-view -> top-right × close button still dismisses immediately in 1 tap
    tree = host.render(RenderSheet, props);
    host.flushEffects();
    (findNodes(tree, (n) => n.props.testID === "phone-tab-sources")[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, props);
    host.flushEffects();
    (findNodes(tree, (n) => n.props.testID === "phone-sources-add-rss-btn")[0]!.props.onPress as () => void)();
    tree = host.render(RenderSheet, props);
    host.flushEffects();
    assert.equal(findNodes(tree, (n) => n.props.testID === "phone-source-connect-view").length, 1);
    (findNodes(tree, (n) => n.props.testID === "mobile-assistant-phone-close")[0]!.props.onPress as () => void)();
    assert.equal(dismissCount, 2, "top-right × must still dismiss whole phone in 1 tap from sub-view");
  });
});
