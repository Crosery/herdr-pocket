import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { Children, isValidElement, createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import ts from "typescript";
import { BOT_EXECUTION_MODES, BOT_THINKING_EFFORTS, botModelToChat, collabBotHeader } from "@herdr-pocket/protocol";
import { BOT_AVATAR_IDS, getBotAvatarOption } from "../src/lib/botAvatars.ts";
import { ASSISTANT_AVATAR_OPTIONS } from "../src/lib/assistantAvatarStore.ts";
import { selectLatestConversationContext } from "../src/lib/assistantScrollFocus.ts";
import { botSideSurfaceStore, restoreBotSideDraftIfUnchanged, setBotSideDraft } from "../src/lib/botLifecycle.ts";

registerHooks({
  load(url, context, next) {
    if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "export default '';" };
    if (!url.endsWith(".tsx")) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", shortCircuit: true, source: outputText };
  },
});

const { directTimeline } = await import("../src/components/CollabBotDirectStage.tsx");
const { canApplyBotModel, modelName, switchBotChannel, CollabBotModelControls } = await import("../src/components/CollabBotModelControls.tsx");
const { CollabIdentity } = await import("../src/components/CollabBotConfigPanel.tsx");
const { ConversationPortrait, AssistantThinkingOrb, conversationPresence } = await import("../src/components/ConversationPresence.tsx");
const { AssistantView } = await import("../src/views/AssistantView.tsx");

const read = (file: string) => readFileSync(new URL("../src/" + file, import.meta.url), "utf8");
const css = read("styles/collab-bot-stage.css");

test("main and direct use the same editorial stage, editor and timeline, not a private drawer renderer", async () => {
  const { RoomConversation } = await import("../src/components/CollabBotDirectStage.tsx");
  const { collabClient } = await import("../src/components/collabBotClient.ts");
  const { ToastProvider } = await import("../src/components/PocketUI.tsx");
  const { normalizeBotRoomRecord } = await import("../src/lib/botCollaborationClient.ts");
  const { projectBotStore } = await import("../src/lib/projectBotClient.ts");
  const tree = AssistantView({ fullStage: true, onOpenAgent() {} });
  const main = tree.props.render({ parked: true, openRoster() {} });
  const botId = "review", roomId = "proposal";
  const room = normalizeBotRoomRecord({
    roomId, kind: "direct", directBotId: botId, memberBotIds: [botId], sequence: 2,
    messages: [
      { role: "user", messageId: "prompt", text: "请复核", sequence: 1 },
      { role: "bot", messageId: "response", text: "**复核结论**", botId, sequence: 2 },
    ],
  })!;
  const bot = { projectId: botId, name: "复核员", specialty: "文字校对" };
  const settings = { bot, chatModel: botModelToChat({}), profile: { revision: "active" } };
  const inert = render(h(ToastProvider, null, main));
  assert.match(inert, /inert=""[^>]+data-conversation="main"/);
  const noop = () => {};
  const direct = h(RoomConversation, {
    room, topics: [{ roomId, topicName: "提案" }], settings, client: collabClient(botId), create: noop,
    setSettings: noop, choose: noop, home: noop, roster: noop, configure: noop,
    render(turn) {
      const direct = tree.props.render({ direct: turn, openRoster() {} });
      assert.equal(main.type, direct.type);
      assert.equal(main.props.fullStage, true);
      assert.equal(direct.props.direct.roomId, roomId);
      return direct;
    },
  });
  const prior = projectBotStore.get();
  try {
    const mine = { projectId: botId, itemId: "proposal-review", title: "需要确定提案标题", status: "needs_you" };
    const foreign = { ...mine, projectId: "another", title: "不属于复核员" };
    projectBotStore.set({ ...prior, overview: {
      projects: [{ bot, counts: { needs_you: 1 }, latestNeedsYouItem: mine }],
    } as never, itemsByProject: { [botId]: [mine, foreign] as never } });
    const html = render(h(ToastProvider, null, direct));
    for (const label of ["返回主助理", "助理列表", "选择话题，当前提案", "切换助理模型", "调整推理强度",
      "编辑能力档案", "文字校对", "请复核", "<strong>复核结论</strong>", "需要确定提案标题"]) {
      assert.ok(html.includes(label), label);
    }
    for (const shared of ["asst-composer-wrap", "composer-card", "添加附件", "上传图片", "记任务", "<textarea"]) {
      assert.ok(inert.includes(shared) && html.includes(shared), shared);
    }
    assert.match(html, /data-conversation="direct"/);
    assert.match(html, /data-status="needs_you"/);
    assert.doesNotMatch(html, /不属于复核员|bot-side-panel|bot-room-composer|bot-chat-speaker-head|data-conversation="main"/);
  } finally { projectBotStore.set(prior); }
});

test("only this bot's verified direct messages, public steps and images enter the shared timeline", async () => {
  const { normalizeBotRoomRecord } = await import("../src/lib/botCollaborationClient.ts");
  const roomId = "review-topic", botId = "reviewer";
  const room = normalizeBotRoomRecord({
    roomId, kind: "direct", directBotId: botId, memberBotIds: [botId], busy: true,
    messages: [
      { role: "user", messageId: "question", text: "进度", sequence: 1 },
      { role: "bot", messageId: "answer", botId, text: "已确认", sequence: 2, runId: "settled" },
      { role: "bot", messageId: "other", botId: "another", text: "不属于本话题", sequence: 3 },
      { role: "user", roomId: "elsewhere", text: "不属于本房间", sequence: 4 },
    ],
  })!;
  const image = { id: "photo", kind: "image" as const, mime: "image/png", size: 1, name: "分组" };
  const extras = new Map([["question", { attachments: [image] }], ["answer", { step: "read_project_progress" as const }]]);
  const live = { roomId, botId, phase: "thinking" as const, sourceSequence: 3, runId: "next", runRevision: 1, revision: 1 };
  const { items, reply } = directTimeline(room, extras, [
    { ...live, roomId: "other" }, { ...live, botId: "another" }, { ...live, runId: "settled" }, live,
  ]);
  assert.deepEqual(items.map(m => m.id), ["question", "answer"]);
  assert.equal(reply, live);
  assert.deepEqual(items[0]?.attachments, [image]);
  const { inferAssistantStepToolMeta } = await import("../src/lib/assistantExecProgress.ts");
  const verifyProgress = (step: { title: string; kind?: string } | undefined) => {
    assert.equal(step?.kind, "project");
    assert.match(step!.title, /项目进度/);
    // A project status lookup neither opens a file nor runs a shell command.
    assert.equal(inferAssistantStepToolMeta(step!.title, step!.kind).category, "other");
  };
  verifyProgress(items[1]?.traceSteps?.[0]);
  assert.equal(items[1]?.traceSteps?.[0]?.status, "done");
  assert.ok(items.every(i => !i.notice && !i.streaming));
  const reading = directTimeline(room, new Map(), [{ ...live, phase: "reading_project" }]);
  assert.equal(reading.items.at(-1)?.traceSteps?.[0]?.status, "running");
  verifyProgress(reading.items.at(-1)?.traceSteps?.[0]);
  const partial = directTimeline(room, new Map(), [{ ...live, phase: "responding", text: "尚未完成" }]);
  assert.equal(partial.items.length, items.length);
  assert.ok(partial.items.every(i => !i.traceSteps));
  for (const stopped of [{ busy: false }, { stoppedThroughSequence: live.sourceSequence }]) {
    assert.equal(directTimeline({ ...room, ...stopped }, extras, [live]).reply, undefined);
  }
});

test("inline controls mirror the chat projection without carrying memory or stale credentials between channels", () => {
  const shared = { thinkingEffort: "xhigh" as const, enabled: true };
  const acp = { executionMode: "acp" as const, acpModel: "careful", acpDeviceId: "secondary", acpHarness: "local", ...shared };
  const cloud = { executionMode: "cloud" as const, providerId: "analysis", model: "review/v2", ...shared };
  for (const model of [acp, cloud, botModelToChat(shared)]) {
    const header = collabBotHeader({ bot: { ...model, projectId: "review", name: "复核" }, chatModel: model,
      profile: { memory: "私有资料", soul: "只列证据", notes: "核对数字", revision: "current", routines: [] } });
    assert.deepEqual(header.profile, { revision: "current" });
    const html = render(h(CollabBotModelControls, { settings: header, save: async () => {}, disabled: false }));
    assert.ok(html.includes("切换助理模型，当前" + modelName(model)));
    assert.ok(html.includes("调整推理强度，当前极高"));
    assert.doesNotMatch(html, /私有资料|只列证据|核对数字/);
    assert.ok(canApplyBotModel(model));
    for (const mode of BOT_EXECUTION_MODES) {
      const switched = switchBotChannel(model, mode);
      if (mode === model.executionMode) { assert.equal(switched, model); continue; }
      assert.equal(canApplyBotModel(switched), mode === "follow_main");
      if (mode === "acp") assert.deepEqual(switched, { ...shared, executionMode: mode, acpDeviceId: "", acpHarness: "", acpModel: "" });
      if (mode === "cloud") assert.deepEqual(switched, { ...shared, executionMode: mode, providerId: "", model: "" });
      if (mode === "follow_main") assert.deepEqual(switched, { ...shared, executionMode: mode });
    }
  }
  assert.equal(canApplyBotModel({ ...acp, acpDeviceId: "" }), false);
  assert.equal(canApplyBotModel({ ...cloud, providerId: "" }), false);
  assert.equal(canApplyBotModel({ ...cloud, model: " " }), false);
});

test("seeded route walks preserve effort, disablement and isolated draft generations", async () => {
  const { collabDraftKey, clearBotDrafts } = await import("../src/components/collabBotClient.ts");
  // Numerical Recipes LCG. One independent walk per effort and enablement pair.
  let seed = 0x347;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (const thinkingEffort of BOT_THINKING_EFFORTS) for (const enabled of [true, false]) {
    let model = botModelToChat({ thinkingEffort, enabled });
    for (let i = 0; i < 100; ++i) {
      const mode = BOT_EXECUTION_MODES[next() % BOT_EXECUTION_MODES.length]!;
      model = switchBotChannel(model, mode);
      assert.equal(model.executionMode, mode);
      assert.equal(model.enabled, enabled);
      assert.equal(model.thinkingEffort, thinkingEffort);
      assert.equal("model" in model, mode === "cloud");
      assert.equal("acpDeviceId" in model, mode === "acp");
    }
  }
  const before = botSideSurfaceStore.get();
  try {
    const other = collabDraftKey("review-2", "notes"), a = collabDraftKey("review", "notes"), b = collabDraftKey("review", "work");
    setBotSideDraft(other, "保留");
    setBotSideDraft("direct:review", "原直聊");
    setBotSideDraft(b, "保留到删除");
    const stale = setBotSideDraft(a, "");
    setBotSideDraft(a, "新草稿");
    assert.equal(restoreBotSideDraftIfUnchanged(a, "旧草稿", stale), false);
    assert.equal(botSideSurfaceStore.get().draftByKey[a], "新草稿");
    const pending = setBotSideDraft(a, "");
    clearBotDrafts("review");
    assert.equal(restoreBotSideDraftIfUnchanged(a, "意外恢复", pending), false);
    assert.equal(botSideSurfaceStore.get().draftByKey[other], "保留");
    for (const key of [a, b, "direct:review"]) assert.equal(botSideSurfaceStore.get().draftByKey[key], undefined);
  } finally { botSideSurfaceStore.set(before); }
});

test("all six assistant identities and additional portraits share one priority order; status never plays avatar media", () => {
  const context = selectLatestConversationContext([]);
  assert.equal(ASSISTANT_AVATAR_OPTIONS.length, 6);
  for (const option of ASSISTANT_AVATAR_OPTIONS) assert.ok(BOT_AVATAR_IDS.includes(option.id));
  for (const avatarId of BOT_AVATAR_IDS) {
    for (const [busy, text, blockedCount, expression] of [
      [true, "草稿", 1, "thinking"], [false, "草稿", 1, "listening"], [false, "", 1, "alert"], [false, "", 0, "idle"],
    ] as const) {
      const state = conversationPresence({ busy, text, blockedCount, context });
      assert.equal(state.liveExpression, expression);
      const portrait = render(h(ConversationPortrait, { bot: { avatarId }, state }));
      assert.ok(portrait.includes('data-avatar-id="' + avatarId + '"'));
      assert.ok(portrait.includes(getBotAvatarOption(avatarId).asset));
      assert.ok(portrait.includes('data-expression="' + expression + '"'));
      assert.ok(portrait.includes('data-status="' + state.status + '"'));
    }
  }
  const waiting = render(h(AssistantThinkingOrb, { label: "正在思考", mood: "thinking" }));
  assert.match(waiting, /role="status".*<svg.*正在思考/);
  assert.doesNotMatch(waiting, /<video|<img|\.gif|\.webp|\.mp4/);
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(css, /data-window-hidden="1"/);
  assert.match(css, /\.v3-tab-layer\.is-hidden/);
  assert.match(css, /animation-play-state: paused/);
});

test("profiles use guarded controls; forgetting is selective, and destructive actions require the current name", async () => {
  const { CollabProfileFields, collabProfileDraft, confirmsName, needsForgetConfirmation } =
    await import("../src/components/CollabBotConfigPanel.tsx");
  const { PocketDisclosure } = await import("../src/components/PocketMotion.tsx");
  const bot = { projectId: "review", name: "小岚", specialty: "复核", allowedTools: [] };
  const profile = { revision: "first", soul: "只列关键问题", memory: "保留的记忆", notes: "保留的笔记",
    routines: [{ id: "weekly", time: "09:00", timeZone: "UTC", prompt: "核对今日事项", enabled: true }] };
  const draft = collabProfileDraft({ bot, profile, chatModel: botModelToChat({}) }, BOT_AVATAR_IDS[0]!);
  const html = render(h(CollabIdentity, { ...draft, change() {} }));
  assert.match(html, /aria-label="助理名称"/);
  assert.match(html, /选择头像/);
  const fields = CollabProfileFields({ draft, update() {}, addRoutine() {}, setConfirm() {} });
  const overview = render(fields);
  const panels = Children.toArray(fields.props.children).filter(el =>
    isValidElement(el) && el.type === PocketDisclosure);
  assert.equal(panels.length, 4);
  // The first render should not contain the hidden text. Mount the actual
  // children of each disclosure to exercise all its fields without browser portals.
  assert.doesNotMatch(overview, /保留的记忆|保留的笔记|核对今日事项/);
  const { ToastProvider } = await import("../src/components/PocketUI.tsx");
  const expanded = panels.map(p => render(h(ToastProvider, null, p.props.children))).join("");
  for (const heading of ["模型与权限", "SOUL", "MEMORY", "每日巡检", "删除这位助理"]) assert.ok(overview.includes(heading), heading);
  for (const label of ["执行方式", "推理强度", "每日轮数", "允许读取项目进度", "工作原则与回复风格",
    "擅长的技能", "长期记忆", "忘记长期记忆", "工作笔记", "忘记工作笔记", "每日巡检时间", "巡检任务", "移除巡检"]) {
    assert.ok(expanded.includes('aria-label="' + label + '"'), label);
  }
  for (const value of [profile.memory, profile.soul, profile.notes, profile.routines[0]!.prompt]) assert.ok(expanded.includes(value));
  assert.match(expanded, /role="switch"/);
  assert.match(expanded, /pk-select-trigger/);
  assert.match(expanded, /<textarea/);
  // The select primitive may include an aria-hidden form field, never a visible native select.
  assert.doesNotMatch(overview + expanded, /<select(?![^>]*aria-hidden="true")\b|<input[^>]+type="checkbox"|\p{Extended_Pictographic}/u);
  assert.equal(needsForgetConfirmation(draft, draft), false);
  for (const field of ["memory", "notes"] as const) {
    const cleared = { ...draft, [field]: "   " };
    assert.ok(needsForgetConfirmation(draft, cleared));
    assert.ok(!needsForgetConfirmation({ ...draft, [field]: "" }, cleared));
  }
  for (const value of ["", "小", "小岚二号", " 小岚 ", "小岚"]) assert.equal(confirmsName(value, bot.name), value.trim() === bot.name);
  assert.doesNotMatch(css, /#(?:fff|000)(?:fff|000)?\b/i);
  for (const token of ["--ink", "--surface", "--muted", "--accent-text"]) assert.ok(css.includes("var(" + token + ")"));
  assert.match(css, /min-height: 44px/);
  assert.match(css, /composer-effort-btn \.composer-effort-label \{ display: block/);
  assert.match(css, /--radix-popover-content-available-width/);
  assert.match(css, /\.composer-input-wrap textarea::placeholder\s*\{\s*color: var\(--muted\)/);
  assert.match(css, /\.asst-msg-meta [^{]*\.asst-save-task-link[^{]*\{\s*color: var\(--muted\)/);
});

test("activity rooms never expose a private topic; concurrent peers share one waiting capsule and keep attributed replies", async () => {
  const { normalizeBotRoomRecord, botCollaborationStore, botRoomLiveStore } = await import("../src/lib/botCollaborationClient.ts");
  const { ToastProvider } = await import("../src/components/PocketUI.tsx");
  const { CollabGroupStage } = await import("../src/components/CollabGroupStage.tsx");
  const { BotSidePanel } = await import("../src/components/BotSidePanel.tsx");
  const before = botCollaborationStore.get(), previousLive = botRoomLiveStore.get();
  const direct = normalizeBotRoomRecord({ roomId: "private", kind: "direct", name: "私人笔记", memberBotIds: ["review"], directBotId: "review",
    messages: [{ role: "user", text: "只对复核员可见", sequence: 1 }] })!;
  const group = normalizeBotRoomRecord({ roomId: "public", name: "一起讨论", memberBotIds: ["review", "write"], busy: true,
    sequence: 2, messages: [{ role: "bot", botId: "review", senderName: "复核员", text: "开始核对", sequence: 1 }] })!;
  const replies = group.memberBotIds.map(botId => ({ botId, roomId: group.roomId, runId: botId, sourceSequence: 2,
    phase: "thinking" as const, revision: 1, runRevision: 1 }));
  try {
    botCollaborationStore.set({ ...before, rooms: [direct, group], activeRoomId: direct.roomId });
    botRoomLiveStore.set({ ...previousLive, byRoom: { [group.roomId]: replies } });
    const html = () => render(h(ToastProvider, null, h(CollabGroupStage, { bots: [] })));
    const rail = () => render(h(ToastProvider, null, h(BotSidePanel, { mode: "room", canWide: true, onCloseCard() {} })));
    const waiting = html();
    assert.equal(rail().match(/class="pk-thought"/gu)?.length, 1);
    assert.doesNotMatch(rail(), /私人笔记|只对复核员可见/);
    assert.doesNotMatch(waiting, /私人笔记|只对复核员可见/);
    assert.match(waiting, /一起讨论/);
    assert.match(waiting, /复核员/);
    assert.match(waiting, /data-testid="bot-chat-speaker-head"/);
    assert.equal(waiting.match(/class="pk-thought"/gu)?.length, 1);
    botRoomLiveStore.set({ ...previousLive, byRoom: { [group.roomId]: replies.map(r => ({ ...r, phase: "responding", text: "正在整理" + r.botId })) } });
    const responding = html();
    assert.doesNotMatch(responding, /class="pk-thought"/);
    for (const r of replies) {
      assert.ok(responding.includes("正在整理" + r.botId));
      assert.ok(rail().includes("正在整理" + r.botId));
    }
    botCollaborationStore.set({ ...before, rooms: [direct], activeRoomId: direct.roomId });
    assert.doesNotMatch(html(), /私人笔记|只对复核员可见|bot-room-send-btn/);
  } finally {
    botCollaborationStore.set(before);
    botRoomLiveStore.set(previousLive);
  }
});

test("a narrow marketplace keeps all six tabs in its own container; the settings frame never changes dimensions", () => {
  const frame = read("styles/settings-frame.css");
  assert.match(frame, /\.settings-frame \{[^}]*transition: none;/);
  assert.match(frame, /\.settings-frame \.sf-body \{[^}]*scrollbar-gutter: stable/);
  assert.match(frame, /\.settings-frame \.sf-page \{[^}]*max-width: 820px/);
  assert.match(frame, /\.settings-frame\.is-plugins-wide \.sf-page \{[^}]*max-width: 1152px/);
  assert.match(css, /@container plugin-list[\s\S]*\.ext-mkt-tabs \{[^}]*grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/);
  assert.match(css, /\.settings-frame \.si-skin-tile \{[^}]*min-height: 44px/);
  assert.doesNotMatch(css, /\.settings-frame\.is-plugins-wide\s*\{/);
});

test("a deletion learned from another client removes only the retired identity's topics, drafts and live replies", async () => {
  const { retireBotTopics, collabDraftKey } = await import("../src/components/collabBotClient.ts");
  const { normalizeBotRoomRecord, botCollaborationStore, botRoomLiveStore } = await import("../src/lib/botCollaborationClient.ts");
  const session = botSideSurfaceStore.get(), overview = botCollaborationStore.get(), live = botRoomLiveStore.get();
  try {
    const a = "review", b = "review-second";
    const topics = [[a, "first"], [a, "second"], [b, "third"]].map(([id, roomId]) =>
      normalizeBotRoomRecord({ roomId, kind: "direct", directBotId: id, memberBotIds: [id] })!);
    const group = normalizeBotRoomRecord({ roomId: "shared", kind: "group", memberBotIds: [a, b] })!;
    for (const { roomId, directBotId } of topics) setBotSideDraft(collabDraftKey(directBotId!, roomId), "草稿");
    botCollaborationStore.set({ ...overview, rooms: [...topics, group], panelBotId: a, activeRoomId: "first", webActiveRoomId: "third" });
    botRoomLiveStore.set({ ...live, byRoom: Object.fromEntries(topics.map(r => [r.roomId, [{
      roomId: r.roomId, runId: r.roomId, botId: r.directBotId, phase: "thinking", revision: 1, runRevision: 1, sourceSequence: 1,
    }]])) });
    retireBotTopics(a);
    const current = botCollaborationStore.get();
    assert.deepEqual(current.rooms.map(r => r.roomId), ["third", "shared"]);
    assert.equal(current.activeRoomId, null);
    assert.equal(current.panelBotId, null);
    assert.equal(current.webActiveRoomId, "third");
    for (const { roomId, directBotId } of topics) {
      const retired = directBotId === a;
      assert.equal(botSideSurfaceStore.get().draftByKey[collabDraftKey(directBotId!, roomId)], retired ? undefined : "草稿");
      assert.equal(botRoomLiveStore.get().byRoom[roomId]?.length ?? 0, retired ? 0 : 1);
    }
  } finally {
    botCollaborationStore.set(overview); botSideSurfaceStore.set(session); botRoomLiveStore.set(live);
  }
});

test("the model and effort popovers leave the draft reachable even when the editor grows", async () => {
  const { composerClearance } = await import("../src/components/PocketMotion.tsx");
  // The first 3 logical rows are the compact search and two actions. Larger
  // viewports always preserve the entire editor as a hit-test exclusion region.
  const row = 44;
  const gap = 8, inset = 12;
  let seed = 0x347;
  for (let i = 0; i < 1000; i++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    const top = seed % (row * 3);
    const available = seed % (20 * row);
    const editor = top + inset + gap + available;
    const button = editor + seed % (row * 4);
    const { rise, height } = composerClearance(button, editor, top);
    assert.ok(height >= 0 && height <= button - top);
    assert.ok(rise >= 0 && rise <= button - editor);
    assert.equal(height + rise + gap + inset, button - top);
    if (available >= 3 * row) assert.equal(button - rise, editor);
  }
  assert.match(css, /\.asst-popover-portal:has\(> \.pk-composer-pop\) \{ pointer-events: none/);
  assert.match(css, /\.pk-composer-surface \{ pointer-events: auto/);
});

test("compact room toolbar frees a row for the composer without shrinking tap targets", () => {
  assert.match(css, /@media \(max-width: 360px\) \{\s*\.cb-activity \.cb-manage-prefix \{ display: none;/);
  assert.match(css, /\.cb-activity \.bot-activity-tabs :is\(\.pk-btn, \.v3-mode-btn\) \{[^}]*min-height: 44px/);
  assert.match(css, /\.cb-groups :is\([^)]*\.bot-chat-meta-time, \.bot-chat-copy-btn\) \{ color: var\(--muted\)/);
  assert.match(css, /\.cb-groups \.pk-icon-btn \{ min-width: 44px; min-height: 44px/);
  assert.match(css, /\.cb-groups \.bot-activity-section > :not\(\.bot-room-feed\) \{ flex: none/);
});

test("streaming trace coalesces natural sizes outside resize delivery and cancels on hide", async () => {
  const { trackTraceHeight } = await import("../src/components/PocketMotion.tsx");
  const original = Object.getOwnPropertyDescriptors(globalThis);
  const names = ["ResizeObserver", "requestAnimationFrame", "cancelAnimationFrame"] as const;
  const frames = new Map<number, () => void>();
  let notify!: () => void;
  let disconnected = false;
  let counter = 0;
  try {
    Object.assign(globalThis, {
      ResizeObserver: class {
        constructor(trigger: () => void) { notify = trigger; }
        observe() {}
        disconnect() { disconnected = true; }
      },
      requestAnimationFrame(fn: () => void) { frames.set(++counter, fn); return counter; },
      cancelAnimationFrame(id: number) { frames.delete(id); },
    });
    const row = 44;
    const content = { offsetHeight: row };
    const sizes: number[] = [];
    const stop = trackTraceHeight(content as HTMLElement, size => sizes.push(size));
    const flush = () => { const queue = [...frames.values()]; frames.clear(); for (const run of queue) run(); };
    content.offsetHeight = row * 2;
    notify();
    content.offsetHeight += row;
    notify();
    assert.deepEqual(sizes, []);
    assert.equal(frames.size, 1);
    flush();
    assert.deepEqual(sizes, [row * 3]);
    notify();
    flush();
    assert.deepEqual(sizes, [row * 3]);
    content.offsetHeight = row;
    notify();
    stop();
    assert.ok(disconnected);
    notify();
    assert.equal(frames.size, 0);
    assert.deepEqual(sizes, [row * 3]);
  } finally {
    for (const key of names) {
      if (original[key]) Object.defineProperty(globalThis, key, original[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("a single normalized page supplies the current model, topic, trusted steps and scoped pictures without remote previews", async () => {
  const { normalizeBotRoomRecord } = await import("../src/lib/botCollaborationClient.ts");
  const { normalizeProjectBotRecord } = await import("../src/lib/projectBotClient.ts");
  const { collabClient } = await import("../src/components/collabBotClient.ts");
  const projectId = "proof", roomId = "changes";
  const chatModel = botModelToChat({ executionMode: "cloud", model: "reader", providerId: "review", thinkingEffort: "high", enabled: false });
  const raw = { projectId, ...chatModel, acpHarness: "unselected", otherData: "discarded", allowedTools: ["read_project_progress", "unknown"] };
  const bot = normalizeProjectBotRecord(raw)!;
  assert.deepEqual(botModelToChat(bot), chatModel);
  assert.deepEqual(bot.allowedTools, ["read_project_progress"]);
  assert.equal(bot.acpHarness, undefined);
  const image = { kind: "image", mime: "image/png", name: "变更.png", id: "summary", size: 1 };
  const photo = { ...image, url: "external", previewUrl: "external" };
  const record = {
    roomId, kind: "direct", directBotId: projectId, memberBotIds: [projectId], topicName: "提案", chatModel: raw,
    messages: [
      { role: "user", text: "检查", messageId: "question", attachments: [photo, { ...image, id: "../other" }], step: "read_project_progress" },
      { role: "bot", botId: projectId, messageId: "result", text: "已复核", attachments: [photo], step: "read_project_progress" },
      { role: "bot", botId: "other", messageId: "mismatch", text: "已复核", step: "read_project_progress" },
      { role: "user", roomId: "another", messageId: "foreign", text: "请复核", attachments: [photo] },
    ],
  };
  const room = normalizeBotRoomRecord(record)!;
  assert.deepEqual(room.chatModel, chatModel);
  assert.equal(room.topicName, record.topicName);
  const extras = collabClient(projectId).extras(room);
  assert.equal(extras.size, 2);
  assert.deepEqual(extras.get("question"), { attachments: [image] });
  assert.deepEqual(extras.get("result"), { step: "read_project_progress" });
  assert.equal(normalizeBotRoomRecord({ ...record, kind: "group" })?.chatModel, undefined);
  assert.equal(normalizeBotRoomRecord({ ...record, chatModel: { ...chatModel, model: {} } })?.chatModel, undefined);
  assert.equal(collabClient("other").extras(room).size, 0);
});

test("replayed mounts share one direct-room open, and explicit reopen and image sends keep request identity", async t => {
  const { BOT_DIRECT_ROOM_PATH, BOT_ROOMS_API_PREFIX } = await import("@herdr-pocket/protocol");
  const { collabClient } = await import("../src/components/collabBotClient.ts");
  const { botCollaborationStore } = await import("../src/lib/botCollaborationClient.ts");
  const { settingsStore } = await import("../src/lib/store.ts");
  const settings = settingsStore.get(), state = botCollaborationStore.get();
  t.after(() => { settingsStore.set(settings); botCollaborationStore.set(state); });
  const id = "proofreader", roomId = "editorial";
  const profilePath = BOT_DIRECT_ROOM_PATH + "/" + id + "/profile";
  const room = { roomId, kind: "direct", directBotId: id, memberBotIds: [id], messages: [] };
  const requests: string[] = [];
  const image = { name: "提案.png", mime: "image/png" as const, data: "cHJvb2Y=" };
  const requestId = "owner-request";
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    requests.push(path);
    if (path === BOT_DIRECT_ROOM_PATH) return Response.json({ room });
    if (path === profilePath) return Response.json(requests.filter(v => v === path).length === 1
      ? {} : { bot: { projectId: id }, profile: { revision: requestId } });
    assert.equal(path, BOT_ROOMS_API_PREFIX + "/" + roomId + "/messages");
    const payload = JSON.parse(String(init.body));
    assert.deepEqual(payload, { requestId, text: "核对", images: [image] });
    return Response.json({ room, message: { roomId, role: "user", text: payload.text, messageId: requestId, requestId,
      attachments: [{ id: "page", name: image.name, mime: image.mime, kind: "image", size: atob(image.data).length }] } });
  });
  settingsStore.set({ ...settings, server: "https://pocket.example.com" });
  const client = collabClient(id);
  const opened = await Promise.allSettled([client.open(), client.open()]);
  assert.deepEqual(requests, [BOT_DIRECT_ROOM_PATH]);
  assert.deepEqual(opened.map(r => r.status), ["fulfilled", "fulfilled"]);
  assert.deepEqual(opened[0], opened[1]);
  await client.open();
  assert.deepEqual(requests, [BOT_DIRECT_ROOM_PATH, BOT_DIRECT_ROOM_PATH]);
  await client.send(roomId, "核对", [image], requestId);
  const actual = botCollaborationStore.get().rooms.find(r => r.roomId === roomId)!;
  assert.equal(client.extras(actual).get(requestId)?.attachments?.[0]?.name, image.name);
  assert.equal(requests.length, 3, "image metadata must not issue a second history fetch");
  const reads = await Promise.allSettled([client.load(), client.load()]);
  assert.deepEqual(reads.map(r => r.status), ["rejected", "rejected"]);
  assert.equal(requests.filter(v => v === profilePath).length, 1, "replay must not load the private profile twice");
  assert.equal((await client.load()).profile.revision, requestId, "a failed read must not block retry");
});

test("a retired identity fences late topic pages, project items and earlier overview loads even with the panel closed", async t => {
  const { PROJECT_BOT_OVERVIEW_PATH } = await import("@herdr-pocket/protocol");
  const { retireBotTopics, collabDraftKey } = await import("../src/components/collabBotClient.ts");
  const { projectBotStore, normalizeOverviewSnapshot, loadProjectBotOverview, observeRemovedBots,
    listProjectItems, detachProjectBot } = await import("../src/lib/projectBotClient.ts");
  const { botCollaborationStore, loadBotRoomMessages, normalizeBotRoomRecord } = await import("../src/lib/botCollaborationClient.ts");
  const { settingsStore } = await import("../src/lib/store.ts");
  const settings = settingsStore.get(), project = projectBotStore.get(), rooms = botCollaborationStore.get(), side = botSideSurfaceStore.get();
  const bot = { name: "归档助理", projectId: "retired" }, roomId = "retired-topic";
  const room = normalizeBotRoomRecord({ roomId, kind: "direct", directBotId: bot.projectId, memberBotIds: [bot.projectId] })!;
  const old = { projects: [{ bot }] };
  settingsStore.set({ ...settings, server: "https://pocket.example.com" });
  projectBotStore.set({ ...project, overview: normalizeOverviewSnapshot(old) });
  botCollaborationStore.set({ ...rooms, rooms: [room] });
  const draft = collabDraftKey(bot.projectId, roomId);
  setBotSideDraft(draft, "旧草稿");
  const stop = observeRemovedBots(retireBotTopics);
  t.after(() => {
    stop(); settingsStore.set(settings); projectBotStore.set(project); botCollaborationStore.set(rooms); botSideSurfaceStore.set(side);
  });
  const gate = Promise.withResolvers<void>();
  const { collabClient } = await import("../src/components/collabBotClient.ts");
  const client = collabClient(bot.projectId);
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    reads.push(new URL(url).pathname);
    await gate.promise;
    const path = new URL(url).pathname;
    if (path === PROJECT_BOT_OVERVIEW_PATH) return Response.json(old);
    if (path.endsWith("/items")) return Response.json({ items: [{ projectId: bot.projectId, itemId: "obsolete", title: "旧任务" }] });
    return Response.json({ room, messages: [{ role: "user", messageId: "old", text: "旧内容" }] });
  });
  const read = loadBotRoomMessages(roomId), list = listProjectItems(bot.projectId), snapshot = loadProjectBotOverview();
  detachProjectBot(bot.projectId);
  gate.resolve();
  await Promise.all([read, list, snapshot]);
  // Closing the deletion dialog can restore focus before the direct view unmounts.
  await assert.rejects(client.topics());
  await assert.rejects(client.load());
  assert.deepEqual(reads.filter(p => /\/(topics|profile)$/.test(p)), [], "never refetch a deleted bot on focus");
  assert.equal(client.current(), false);
  assert.equal(collabClient(bot.projectId).current(), true, "a new client is never fenced by an old generation");
  assert.equal(botSideSurfaceStore.get().draftByKey[draft], undefined);
  assert.equal(botCollaborationStore.get().rooms.length, 0);
  assert.equal(projectBotStore.get().itemsByProject[bot.projectId], undefined);
  assert.equal(projectBotStore.get().overview?.projects.length, 0);
});
