import assert from "node:assert/strict";
import test from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import {
  collectText,
  createDesktopInteractiveHost,
  createVirtualDesktopJsxRuntimeSource,
  createVirtualDesktopReactSource,
  createVirtualDesktopUiStubs,
  findNodes,
  installDesktopTsxHooks,
} from "./_t077InteractiveTsxHelper.mjs";

const INTERACTIVE_HOST_KEY = "__T077_DESKTOP_DEMO_MOCK_REACT_HOST__";
const interactiveHost = createDesktopInteractiveHost();
(globalThis as Record<string, unknown>)[INTERACTIVE_HOST_KEY] = interactiveHost;

const qrCalls: string[] = [];
(globalThis as Record<string, unknown>).__T077_DEMO_QR_CALLS__ = qrCalls;
const pairRelayState = { token: null as string | null, pair: null as { code: string; invitationId: string; link: string; expiresAt: number } | null };
(globalThis as Record<string, unknown>).__T077_DEMO_PAIR_RELAY__ = pairRelayState;

installDesktopTsxHooks({
  namespace: "t077-demo-mock",
  resolveOverride(specifier: string, context: { parentURL?: string }) {
    if (specifier === "../lib/relay" && context.parentURL?.endsWith("/PairPhoneModal.tsx")) {
      return { url: "virtual-t077-demo-mock:__pair_relay__", shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: createVirtualDesktopReactSource(INTERACTIVE_HOST_KEY),
    "react/jsx-runtime": createVirtualDesktopJsxRuntimeSource(),
    ...createVirtualDesktopUiStubs(),
    __pair_relay__: `
      export function getActiveToken() { return globalThis.__T077_DEMO_PAIR_RELAY__.token; }
      export function normalizeServer(s) { return String(s || "").replace(/\\/+$/, ""); }
      export async function createPairCode() {
        const pair = globalThis.__T077_DEMO_PAIR_RELAY__.pair;
        if (!pair) throw new Error("unexpected createPairCode call");
        return pair;
      }
    `,
    "lucide-react": `
      import { createElement } from "react";
      const mk = (name) => function Icon(props) { return createElement("svg", { "data-icon": name, ...props }); };
      export const AlertCircle = mk("AlertCircle");
      export const Check = mk("Check");
      export const CheckCircle2 = mk("CheckCircle2");
      export const ChevronDown = mk("ChevronDown");
      export const Copy = mk("Copy");
      export const PhoneOff = mk("PhoneOff");
      export const RefreshCw = mk("RefreshCw");
      export const Smartphone = mk("Smartphone");
      export const X = mk("X");
    `,
    qrcode: `
      export async function toDataURL(text) {
        globalThis.__T077_DEMO_QR_CALLS__.push(String(text));
        return "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      }
      export default { toDataURL };
    `,
  },
});

const { DEMO_URL, mockApi } = await import("../src/lib/mock.ts");
const {
  addDaysToIsoDateKey,
  applyDemoTerminalKeys,
  bindDemoTaskBridge,
  buildDemoAssistantReply,
  buildDemoPairCode,
  resetDemoFallbackTasksForTest,
  resolveDemoTerminalSendReply,
} = await import("../src/lib/mockDemoReplies.ts");
type DemoTaskBridge = import("../src/lib/mockDemoReplies.ts").DemoTaskBridge;
type DemoTaskRecord = import("../src/lib/mockDemoReplies.ts").DemoTaskRecord;
const { installerRelay } = await import("../src/lib/onboarding.ts");
const { resolveStartGuidance } = await import("../src/lib/assistantStageState.ts");
const { liveStore, settingsStore } = await import("../src/lib/store.ts");
const { addDaysToDateKey, createTaskFromAssistant, formatDateKey, taskBoardStore } = await import(
  "../src/lib/taskBoardStore.ts"
);
const { PairPhonePanel } = await import("../src/components/PairPhoneModal.tsx");

function makeInMemoryBridge(todayKey = "2026-12-30"): { bridge: DemoTaskBridge; tasks: DemoTaskRecord[] } {
  const tasks: DemoTaskRecord[] = [];
  let seq = 0;
  return {
    tasks,
    bridge: {
      listTasks: () => tasks,
      createTask: (title, opts) => {
        const rec: DemoTaskRecord = {
          id: `t-${++seq}`,
          title,
          dateKey: opts?.dateKey ?? todayKey,
          ...(opts?.scheduledTime ? { scheduledTime: opts.scheduledTime } : {}),
          priority: opts?.priority ?? "p1",
          status: "todo",
        };
        tasks.unshift(rec);
        return rec;
      },
      formatDateKey: () => todayKey,
      addDaysToDateKey: addDaysToIsoDateKey,
    },
  };
}

function makeBlockedAgent(choices?: Array<{ key: string; label: string; selected: boolean }>): Agent {
  return {
    key: "dev-mac/hc:t-block",
    deviceId: "dev-mac",
    source: "hc",
    localId: "t-block",
    harness: "claude-code",
    title: "重构登录回调与权限校验",
    status: "blocked",
    statusKind: "question",
    statusSince: 1_000,
    updatedAt: 1_000,
    isShell: false,
    sessionKey: "claude:block-1",
    interaction: {
      kind: "question",
      prompt: "是否执行清理迁移脚本？",
      choices: choices ?? [
        { key: "1", label: "是，立即执行清理 (Recommended)", selected: true },
        { key: "2", label: "否，先保留现状", selected: false },
      ],
      multiSelect: false,
      source: "terminal",
    },
  };
}

test("T-077 Desktop Demo 1: assistant honors calendar add/query, negations, built-in starters, and honest image disclosure with zero broad-regex traps", () => {
  const { bridge, tasks } = makeInMemoryBridge("2026-12-30");
  const agents: Agent[] = [
    makeBlockedAgent(),
    {
      key: "dev-linux/hc:t3",
      deviceId: "dev-linux",
      source: "hc",
      localId: "t3",
      harness: "gemini-cli",
      title: "优化打包脚本",
      status: "done",
      statusSince: 1_000,
      updatedAt: 1_000,
      isShell: false,
    },
  ];
  const files = [
    { dir: "", name: "src", kind: "dir" as const },
    { dir: "", name: "docs", kind: "dir" as const },
    { dir: "", name: ".env", kind: "file" as const, private: true, hidden: true },
    { dir: "", name: "README.md", kind: "file" as const },
  ];
  const reminders = [{ id: "r1", text: "看一下 buildbox 的构建结果" }];

  // 1) "帮我把明天上午 10 点的发版加到日历" -> creates REAL tomorrow task, NEVER misclassified by "发"
  const calAdd = buildDemoAssistantReply({
    text: "帮我把明天上午 10 点的发版加到日历",
    nowTs: 10_000,
    agents,
    reminders,
    files,
    taskBridge: bridge,
  });
  assert.equal(calAdd.busy, false);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]!.dateKey, "2026-12-31");
  assert.equal(tasks[0]!.title, "发版");
  assert.equal(tasks[0]!.scheduledTime, "10:00");
  assert.match(calAdd.reply.text, /2026-12-31 10:00/);
  assert.doesNotMatch(calAdd.reply.text, /workstation|重构登录回调/);

  // 2) Negated calendar/action request MUST NOT create any task or execute side effects
  const negated = buildDemoAssistantReply({
    text: "先别把后天下午的发版加到日历，也不要继续发消息",
    nowTs: 11_000,
    agents,
    reminders,
    files,
    taskBridge: bridge,
  });
  assert.equal(tasks.length, 1, "negated request must write zero tasks");
  assert.match(negated.reply.text, /保留现状|不会执行/);

  // 3) Invalid calendar date in natural phrasing MUST be rejected cleanly with zero task writes
  const invalidCal = buildDemoAssistantReply({
    text: "帮我把 2027-02-30 的发版加到日历",
    nowTs: 11_500,
    agents,
    reminders,
    files,
    taskBridge: bridge,
  });
  assert.equal(tasks.length, 1, "invalid calendar date must not write task");
  assert.match(invalidCal.reply.text, /2027-02-30/);

  // 4) ALL 3 built-in desktop starter chips from assistantStageState match real live demo state
  const guidance = resolveStartGuidance({ hasPriorContext: true });
  assert.equal(guidance.kind, "suggestions");
  const starterById = Object.fromEntries(guidance.items.map((x) => [x.id, x.draft]));

  const todoReply = buildDemoAssistantReply({
    text: starterById.todos!,
    nowTs: 12_000,
    agents,
    reminders,
    files,
    taskBridge: bridge,
  });
  assert.match(todoReply.reply.text, /发版（2026-12-31 10:00）/, "「看看待办」must read back newly added task with scheduledTime");
  assert.match(todoReply.reply.text, /buildbox/);

  const filesReply = buildDemoAssistantReply({
    text: starterById.files!,
    nowTs: 13_000,
    agents,
    reminders,
    files,
    taskBridge: bridge,
  });
  assert.match(filesReply.reply.text, /README\.md/);
  assert.match(filesReply.reply.text, /src\//);
  assert.doesNotMatch(filesReply.reply.text, /\.env/, "「整理文件」must never leak private .env");

  // Resolve the blocked agent -> 「接着上次」MUST reflect live resolved state instead of stale blocked claim
  const resolvedAgents: Agent[] = [{ ...agents[0]!, status: "done", interaction: undefined }, agents[1]!];
  const resumeReply = buildDemoAssistantReply({
    text: starterById.resume!,
    nowTs: 14_000,
    agents: resolvedAgents,
    reminders,
    files,
    taskBridge: bridge,
  });
  assert.doesNotMatch(resumeReply.reply.text, /需要你确认/, "「接着上次」must not claim already-resolved agent is still blocked");
  assert.match(resumeReply.reply.text, /已完成/);

  // 5) Image attachment reply MUST be honest (no fake multimodal pixel inspection) and keep protected test contracts
  const imgReply = buildDemoAssistantReply({
    text: "帮我看看这张截图里写了什么",
    nowTs: 15_000,
    attachments: [{ id: "att-1", kind: "image", name: "release-notes.png", mime: "image/png", size: 1024 }],
    agents,
    reminders,
    files,
    taskBridge: bridge,
  });
  assert.match(imgReply.reply.text, /release-notes\.png/);
  assert.match(imgReply.reply.text, /无法识别图片/);
  assert.doesNotMatch(imgReply.reply.text, /图片像素已通过多模态通道完整接收/);
  assert.doesNotMatch(imgReply.reply.text, /仅本地预览|未上传图片像素|不会上传像素/);
});

test("T-077 Desktop Demo 2: mockApi.say integrates end-to-end with real taskBoardStore for calendar add & query", async () => {
  const prevSettings = settingsStore.get();
  try {
    settingsStore.set({ ...prevSettings, server: DEMO_URL, deviceId: "demo-test-viewer" });
    taskBoardStore.resetForTest({ tasks: [], feeds: [] });
    resetDemoFallbackTasksForTest();
    bindDemoTaskBridge({
      listTasks: () => taskBoardStore.get().tasks,
      createTask: (title, opts) => createTaskFromAssistant(title, opts),
      formatDateKey,
      addDaysToDateKey,
    });
    mockApi.clearAssistant();

    const expectedDate = addDaysToDateKey(formatDateKey(), 1);
    mockApi.say("帮我把明天上午 10 点的发版加到日历");
    const stored = taskBoardStore.get().tasks;
    assert.equal(stored.length, 1);
    assert.equal(stored[0]!.dateKey, expectedDate);
    assert.match(stored[0]!.title, /发版/);

    mockApi.say("帮我看看明天有哪些待办");
    const lastAssistant = mockApi.assistantState().items.filter((i) => i.role === "assistant").at(-1);
    assert.ok(lastAssistant);
    assert.match(lastAssistant.text, /发版/);
    assert.match(lastAssistant.text, new RegExp(expectedDate));
  } finally {
    mockApi.clearAssistant();
    taskBoardStore.resetForTest({ tasks: [], feeds: [] });
    settingsStore.set(prevSettings);
  }
});

test("T-077 Desktop Demo 3: terminal.keys & terminal.send settle refusals, cancel, stop & direct choices cleanly without sticking in working or reversing rejections", () => {
  const blocked = makeBlockedAgent();
  const refuseDirect = applyDemoTerminalKeys({ agent: blocked, keys: ["2"], events: [], nowTs: 20_000 });
  assert.ok(refuseDirect);
  assert.equal(refuseDirect.nextAgent.status, "idle");
  assert.equal(refuseDirect.nextAgent.interaction, undefined);
  assert.match(refuseDirect.nextAgent.statusNote ?? "", /否，先保留现状/);
  assert.doesNotMatch(refuseDirect.nextAgent.statusNote ?? "", /立即执行清理/);

  const refuseKeyEnter = applyDemoTerminalKeys({ agent: blocked, keys: ["2", "enter"], events: [], nowTs: 21_000 });
  assert.ok(refuseKeyEnter);
  assert.equal(refuseKeyEnter.nextAgent.status, "idle");
  assert.match(refuseKeyEnter.nextAgent.statusNote ?? "", /否，先保留现状/);

  const refuseN = applyDemoTerminalKeys({ agent: blocked, keys: ["n"], events: [], nowTs: 22_000 });
  assert.ok(refuseN);
  assert.equal(refuseN.nextAgent.status, "idle");
  assert.match(refuseN.nextAgent.statusNote ?? "", /否，先保留现状/);

  const moved = applyDemoTerminalKeys({ agent: blocked, keys: ["down"], events: [], nowTs: 23_000 });
  assert.ok(moved);
  assert.equal(moved.nextAgent.status, "blocked");
  assert.equal(moved.nextAgent.interaction?.choices?.[1]?.selected, true);
  const confirmedMoved = applyDemoTerminalKeys({ agent: moved.nextAgent, keys: ["enter"], events: [], nowTs: 24_000 });
  assert.ok(confirmedMoved);
  assert.equal(confirmedMoved.nextAgent.status, "idle");
  assert.equal(confirmedMoved.nextAgent.interaction, undefined);

  const escCancel = applyDemoTerminalKeys({ agent: blocked, keys: ["esc"], events: [], nowTs: 25_000 });
  assert.ok(escCancel);
  assert.equal(escCancel.nextAgent.status, "idle");
  assert.equal(escCancel.nextAgent.interaction, undefined);

  const workingAgent: Agent = {
    ...blocked,
    key: "dev-mac/hc:t2",
    status: "working",
    interaction: undefined,
    queued: 1,
    queuedItems: ["继续跑测试"],
    queuedText: "继续跑测试",
  };
  const stopped = applyDemoTerminalKeys({ agent: workingAgent, keys: ["ctrl+c"], events: [], nowTs: 26_000 });
  assert.ok(stopped);
  assert.equal(stopped.nextAgent.status, "idle");
  assert.equal(stopped.nextAgent.queued, 0);
  assert.equal(stopped.nextAgent.queuedItems, undefined);

  const textRefusal = resolveDemoTerminalSendReply({ agent: blocked, text: "否，先保留", nowTs: 27_000 });
  assert.equal(textRefusal.nextAgent?.status, "idle");
  assert.equal(textRefusal.nextAgent?.interaction, undefined);
  assert.match(textRefusal.replyText, /保留现状/);

  // Regression: Chinese refusal words must NOT fail on ASCII `\b` word-boundary regex and flip into confirmation.
  for (const phrase of ["不要", "算了", "不行", "别", "别动", "不执行", "no", "cancel"]) {
    const res = resolveDemoTerminalSendReply({ agent: blocked, text: phrase, nowTs: 27_100 });
    assert.equal(res.nextAgent?.status, "idle", `refusal "${phrase}" must settle to idle`);
    assert.equal(res.nextAgent?.interaction, undefined, `refusal "${phrase}" must clear interaction`);
    assert.match(res.replyText, /保留现状/, `refusal "${phrase}" must not flip into confirmation`);
  }

  // Positive control: non-refusal Chinese starting with "不" (e.g. "不错，继续") stays approval.
  const positiveOk = resolveDemoTerminalSendReply({ agent: blocked, text: "不错，继续", nowTs: 27_200 });
  assert.equal(positiveOk.nextAgent?.status, "done");
  assert.match(positiveOk.replyText, /已收到确认回复/);

  const workingSend = resolveDemoTerminalSendReply({ agent: workingAgent, text: "检查完就停下", nowTs: 28_000 });
  assert.equal(workingSend.nextAgent?.status, "done");
  assert.equal(workingSend.nextAgent?.queued, 0);
});

test("T-077 Desktop Demo 3b: mockApi terminal.interrupt settles working & blocked agents to idle", async () => {
  mockApi.connect();
  const initialAgents = Object.values(liveStore.get().agents).flat();
  const working = initialAgents.find((a) => a.status === "working");
  const blocked = initialAgents.find((a) => a.status === "blocked");
  assert.ok(working, "expected seeded working demo agent");
  assert.ok(blocked, "expected seeded blocked demo agent");

  await mockApi.call(working.deviceId, "terminal.interrupt", { agent: working.key });
  const afterWorking = Object.values(liveStore.get().agents)
    .flat()
    .find((a) => a.key === working.key);
  assert.equal(afterWorking?.status, "idle");

  await mockApi.call(blocked.deviceId, "terminal.interrupt", { agent: blocked.key });
  const afterBlocked = Object.values(liveStore.get().agents)
    .flat()
    .find((a) => a.key === blocked.key);
  assert.equal(afterBlocked?.status, "idle");
  assert.equal(afterBlocked?.interaction, undefined);
});

test("T-077 Desktop Demo 4: demo pair code never emits fake pocket.example.com links or real-looking codes, and demo server suppresses host install commands", () => {
  for (const kind of ["viewer", "host"] as const) {
    const pair = buildDemoPairCode(kind, 1_700_000_000_000);
    assert.doesNotMatch(pair.link, /pocket\.example\.com/i);
    assert.doesNotMatch(pair.link, /^https?:\/\//i);
    assert.ok(pair.link.startsWith("demo://local/preview-only"));
    assert.match(pair.code, /演示/);
    assert.doesNotMatch(pair.code, /^(?:DEMO-2048|POCK-5120)$/);

    const viaApi = mockApi.createPairCode(kind);
    assert.doesNotMatch(viaApi.link, /pocket\.example\.com/i);
    assert.match(viaApi.code, /演示/);
  }
  assert.equal(installerRelay(DEMO_URL), null);
});

test("T-077 Desktop Demo 5: real PairPhonePanel renders honest demo notice with zero QR/copy in demo mode, and full QR + tabular-nums invite code in real relay mode", async () => {
  const prevSettings = settingsStore.get();
  const prevLive = liveStore.get();
  try {
    // 1) Demo mode: ZERO QR image, ZERO QRCode.toDataURL call, ZERO pocket.example.com, ZERO copy-link, working onNeedRelay CTA
    qrCalls.length = 0;
    pairRelayState.token = null;
    pairRelayState.pair = null;
    interactiveHost.reset();
    settingsStore.set({ ...prevSettings, server: DEMO_URL, deviceId: "demo-viewer", token: "demo-token" });
    liveStore.set({ ...prevLive, link: "online", devices: {} });

    let needRelayClicks = 0;
    let demoNodes = interactiveHost.render(PairPhonePanel, { onNeedRelay: () => { needRelayClicks += 1; } });
    interactiveHost.flushEffects();
    await new Promise((r) => setTimeout(r, 20));
    demoNodes = interactiveHost.render(PairPhonePanel, { onNeedRelay: () => { needRelayClicks += 1; } });

    const demoText = collectText(demoNodes);
    const demoImgs = findNodes(demoNodes, (n: { tag?: string }) => n.tag === "img");
    assert.equal(qrCalls.length, 0, "Demo mode must NEVER generate a scannable QR code");
    assert.equal(demoImgs.length, 0, "Demo PairPhonePanel must render ZERO <img> QR elements");
    assert.match(demoText, /演示模式（模拟，不会连接真实设备）/);
    assert.match(demoText, /去连接真实服务器/);
    assert.doesNotMatch(demoText, /pocket\.example\.com|复制链接|点“扫一扫”扫这个二维码/);

    const ctaBtn = findNodes(
      demoNodes,
      (n: { tag?: string; children?: unknown[] }) => n.tag === "button" && collectText(n.children ?? []).includes("去连接真实服务器"),
    )[0] as { props?: { onClick?: () => void } } | undefined;
    assert.ok(ctaBtn?.props?.onClick, "Demo notice must provide clickable 去连接真实服务器 button");
    ctaBtn.props.onClick();
    assert.equal(needRelayClicks, 1);

    // 2) Real relay mode: full QR image, tabular-nums invite code & countdown, Copy Link + Refresh buttons intact
    qrCalls.length = 0;
    interactiveHost.reset();
    const realServer = "https://relay.example.invalid";
    pairRelayState.token = "tok-real-1";
    pairRelayState.pair = {
      code: "ABCD-5678",
      invitationId: "inv-real-1",
      link: `${realServer}/p/ABCD-5678`,
      expiresAt: Date.now() + 9 * 60_000,
    };
    settingsStore.set({ ...prevSettings, server: realServer, deviceId: "real-viewer-1", token: "tok-real-1" });
    liveStore.set({ ...prevLive, link: "online", devices: {} });

    interactiveHost.render(PairPhonePanel, { onNeedRelay: () => {} });
    interactiveHost.flushEffects();
    await new Promise((r) => setTimeout(r, 30));
    const realNodes = interactiveHost.render(PairPhonePanel, { onNeedRelay: () => {} });
    const realText = collectText(realNodes);
    const realImgs = findNodes(realNodes, (n: { tag?: string }) => n.tag === "img") as Array<{ props?: { src?: string; alt?: string } }>;
    const codeNode = findNodes(
      realNodes,
      (n: { props?: { className?: string } }) => typeof n.props?.className === "string" && n.props.className.includes("pair-code"),
    )[0] as { props?: { className?: string; style?: { fontVariantNumeric?: string } } } | undefined;

    assert.deepEqual(qrCalls, [`${realServer}/p/ABCD-5678`]);
    assert.equal(realImgs.length, 1);
    assert.equal(realImgs[0]?.props?.alt, "手机配对二维码");
    assert.ok(realImgs[0]?.props?.src?.startsWith("data:image/png;base64,"));
    assert.match(realText, /ABCD-5678/);
    assert.match(realText, /还剩 /);
    assert.match(realText, /复制链接/);
    assert.match(realText, /换一个码/);
    assert.ok(codeNode?.props?.className?.includes("mono"));
    assert.equal(codeNode?.props?.style?.fontVariantNumeric, "tabular-nums");
  } finally {
    interactiveHost.reset();
    pairRelayState.token = null;
    pairRelayState.pair = null;
    settingsStore.set(prevSettings);
    liveStore.set(prevLive);
  }
});
