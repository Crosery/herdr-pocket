/**
 * Permanent behavioral regression suite for Mobile Calendar writeback, entity/projection separation,
 * sync fault recovery (503 rollback / 504 lost-ACK convergence / same-frame double-submit guard),
 * and optimistic concurrency control (baseVersion locking across edit / delete / complete).
 *
 * Executes real compiled `<MobileCalendarTab />`, `<TaskDetailSheet />`, real `assistantWorkspace.ts`,
 * real `WorkspaceReplica`, and real Relay `WorkspaceStore(:memory:)` with JSON wire round-trips.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { WorkspacePage, WorkspaceReceipt, WorkspaceRow, WorkspaceTask } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";
import { createInMemoryRelayWorkspace, createStore, randomUUID } from "./_t077WorkspaceRelayHelper.mjs";

type RemoteWorkspaceStore = {
  page(after: number): WorkspacePage;
  write(input: unknown): { receipt: WorkspaceReceipt; changed: boolean };
};

const relayWorkspace = createInMemoryRelayWorkspace() as {
  store: RemoteWorkspaceStore;
  close: () => void;
};
const remoteStore = relayWorkspace.store;
const db = { close: relayWorkspace.close };

type FaultMode = "ok" | "read" | "write" | "lost";
const faultState = {
  mode: "ok" as FaultMode,
  reads: 0,
  writes: 0,
  bodies: [] as Array<{ base: number; id: string; value: unknown }>,
  block: null as { promise: Promise<void>; resolve: () => void } | null,
  holdWrite() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    this.block = { promise, resolve };
    return this.block;
  },
};

type MinimalStore = {
  <T>(selector?: (state: unknown) => T): T;
  getState: () => Record<string, unknown>;
  setState: (patch: unknown) => void;
  subscribe: (listener: () => void) => () => void;
};

const harness = {
  create(initializer: (set: (p: unknown) => void, get: () => Record<string, unknown>) => Record<string, unknown>) {
    const store = createStore(initializer);
    const hook = ((sel?: (state: unknown) => unknown) =>
      typeof sel === "function" ? sel(store.getState()) : store.getState()) as MinimalStore;
    return Object.assign(hook, store);
  },
  settings: null as unknown as MinimalStore,
  error: undefined as string | undefined,
  async request(url: string, opts: { body?: unknown } = {}) {
    const parsed = new URL(url, "https://pocket.example.com");
    if (!opts.body) {
      faultState.reads += 1;
      if (faultState.mode === "read") throw new Error("503");
      return structuredClone(remoteStore.page(Number(parsed.searchParams.get("after"))));
    }
    const wireBody = JSON.parse(JSON.stringify(opts.body)) as { base: number; id: string; value: unknown };
    faultState.writes += 1;
    faultState.bodies.push(wireBody);
    if (faultState.mode === "write") throw new Error("503");
    if (faultState.block) {
      const held = faultState.block;
      faultState.block = null;
      await held.promise;
    }
    const { receipt } = remoteStore.write(wireBody);
    if (faultState.mode === "lost") throw new Error("504");
    return structuredClone(receipt);
  },
};
harness.settings = harness.create(() => ({
  server: "https://pocket.example.com",
  deviceId: "viewer-init",
}));

const reactHost = createInteractiveReactHost();
(globalThis as Record<string, unknown>).__t077CalHarness = harness;
(globalThis as Record<string, unknown>).__t077CalReact = reactHost;

const makeStubPrimitives = (...names: string[]) =>
  `import { createElement as e } from "react";` +
  names.map((n) => `export function ${n}(p){return e("${n}", p, p.children);}`).join("\n");

installMobileTsxHooks({
  namespace: "t077-mobile-cal",
  stubs: {
    react: createVirtualReactHostSource("__t077CalReact"),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native":
      makeStubPrimitives("ActivityIndicator", "Pressable", "RefreshControl", "ScrollView", "TextInput", "View", "Text") +
      `;export const StyleSheet={create:x=>x,hairlineWidth:1};export const Platform={OS:"android",select:x=>x.android??x.default};`,
    "react-native-paper": makeStubPrimitives("Text"),
    "@expo/vector-icons": makeStubPrimitives("MaterialCommunityIcons"),
    "expo-haptics": "export const selectionAsync=async()=>{}, impactAsync=async()=>{};",
    zustand: "export const create=globalThis.__t077CalHarness.create;",
    "./store": "export const useSettings=globalThis.__t077CalHarness.settings;",
    "./mock": "export const isMockServer=()=>false;",
    "./assistant": "export const assistantRequest=globalThis.__t077CalHarness.request;",
    "../lib/assistant": "export const cancelReminder=async()=>{};",
    "../lib/format": 'export const agentTitle=()=>"主机",dueTime=()=>"今天",relTime=()=>"刚刚";',
    "../theme/theme": "export const usePalette=()=>({});",
    "../theme/tokens": 'export const fonts={},radius={},space={},agentStatusLabel=()=>"忙";',
    "./agents": "export const openAgent=()=>{};",
    "./pocket":
      makeStubPrimitives("PocketInput", "PocketButton") +
      `;export function PocketSheet(p){return p.visible?e("PocketSheet",p,[p.headerRight,p.children,p.footer]):null;}` +
      `export function PocketDialog(p){return p.visible?e("PocketDialog",p,p.children):null;}`,
    "./rows": makeStubPrimitives("Toggle"),
    "./ui": makeStubPrimitives("HarnessAvatar"),
  },
});

const workspaceMod = await import("../src/lib/assistantWorkspace.ts");
const calendarMod = await import("../src/lib/mobileCalendar.ts");
const mutationMod = await import("../src/lib/mobileCalendarMutation.ts");
const tabMod = await import("../src/components/MobileCalendarTab.tsx");

const tick = () => new Promise<void>((r) => setImmediate(r));
const pause = async () => {
  for (let i = 0; i < 6; i += 1) await tick();
};

const now = Date.now();
const todayKey = calendarMod.formatDateKey(now);
const baseTabProps = {
  now,
  agents: [],
  agentByKey: new Map(),
  devices: {},
  reminders: [],
  padLeft: 0,
  padRight: 0,
  bottomPad: 0,
  refreshing: false,
  onRefresh() {},
  onOpenRemindersSheet() {},
  onError(msg: string) {
    harness.error = msg;
  },
};

function renderTab() {
  return reactHost.render(tabMod.MobileCalendarTab, baseTabProps);
}

function getWorkspaceState() {
  return workspaceMod.useAssistantWorkspace.getState();
}

function getCloudRow(id: string): (WorkspaceRow & { kind: "task"; value: WorkspaceTask | null }) | undefined {
  const row = remoteStore.page(0).rows.find((r) => r.kind === "task" && r.id === id);
  return row && row.kind === "task" ? row : undefined;
}

function getLocalEntry(id: string): { kind: "task"; version: number; value: WorkspaceTask | null } | undefined {
  const entry = getWorkspaceState().entries[`task:${id}`];
  return entry && entry.kind === "task" ? entry : undefined;
}

function countCloudTasksByTitle(title: string): number {
  return remoteStore.page(0).rows.filter((r) => r.kind === "task" && r.value?.title === title).length;
}

function writeCloud(id: string, value: unknown) {
  const base = getCloudRow(id)?.version ?? 0;
  const { receipt } = remoteStore.write({
    kind: "task",
    id,
    base,
    mutation: randomUUID(),
    value,
  });
  assert.equal(receipt.saved, true);
  return receipt;
}

function findButton(tree: ReturnType<typeof renderTab>, label: string) {
  const matches = findNodes(
    tree,
    (n) =>
      Boolean(n.props?.onPress) &&
      (n.props?.accessibilityLabel === label || collectText(n.children ?? []).trim() === label),
  );
  assert.equal(matches.length, 1, `Expected 1 button "${label}", found ${matches.length}`);
  return matches[0]!.props as { onPress: (ev?: unknown) => void; disabled?: boolean };
}

function findInput(tree: ReturnType<typeof renderTab>, placeholder: string) {
  const matches = findNodes(
    tree,
    (n) =>
      Boolean(n.props?.onChangeText) && n.props?.placeholder === placeholder,
  );
  assert.equal(matches.length, 1, `Expected 1 input "${placeholder}", found ${matches.length}`);
  return matches[0]!.props as { onChangeText: (v: string) => void; value?: string };
}

function press(btn: { onPress: (ev?: unknown) => void }) {
  btn.onPress({ stopPropagation() {} });
}

async function seedScenario(id: string, patch: Record<string, unknown> = {}) {
  const task = calendarMod.buildNewWorkspaceTask({
    id,
    title: `计划-${id}`,
    dateKey: todayKey,
    executor: "human",
    ...patch,
  });
  writeCloud(id, task);
  reactHost.reset();
  Object.assign(faultState, { mode: "ok", reads: 0, writes: 0, bodies: [], block: null });
  harness.error = undefined;
  harness.settings.setState({ deviceId: `viewer-${id}-${randomUUID().slice(0, 6)}` });
  await workspaceMod.syncAssistantWorkspace();
  renderTab();
  reactHost.flushEffects();
  await pause();
  assert.equal(getLocalEntry(id)?.value?.title, task.title);
  return task;
}

describe("T-36 Mobile Calendar Writeback, Projection Separation, Fault Recovery & OCC", () => {
  test("1. Projection fields never leak into persisted payloads; normal check-off and un-check pass Relay validation cleanly", async () => {
    const orig = await seedScenario("proj-toggle");
    const projected = calendarMod.getProjectedTasksForDate([orig], todayKey, todayKey)[0]!;
    assert.equal(projected.occurrenceState, "scheduled");
    assert.equal(projected.projectedDateKey, todayKey);

    // Layer 1 guard: applyWorkspaceTaskPatch strips all view-only projection fields
    const patched = calendarMod.applyWorkspaceTaskPatch(projected, { status: "done" }) as unknown as Record<string, unknown>;
    for (const forbidden of ["recurrenceProjection", "occurrenceState", "projectedDateKey", "isRecurringActive"]) {
      assert.equal(forbidden in patched, false, `persisted patch must not contain ${forbidden}`);
    }

    // End-to-end UI check-off -> Relay 200 -> reverse un-check -> Relay 200
    press(findButton(renderTab(), `完成「${orig.title}」`));
    await pause();
    assert.equal(harness.error, undefined);
    assert.equal(getWorkspaceState().error, undefined);
    assert.equal(getWorkspaceState().pending, 0);
    assert.equal(getCloudRow(orig.id)?.value?.status, "done");
    assert.equal(getLocalEntry(orig.id)?.value?.status, "done");

    // Reveal done tasks and un-check back to todo
    press(findButton(renderTab(), "切换隐藏已完成任务"));
    press(findButton(renderTab(), `标记「${orig.title}」为待办`));
    await pause();
    assert.equal(harness.error, undefined);
    assert.equal(getWorkspaceState().pending, 0);
    assert.equal(getCloudRow(orig.id)?.value?.status, "todo");
    assert.equal(getLocalEntry(orig.id)?.value?.status, "todo");
    assert.equal(faultState.bodies.length, 2);
    assert.ok(faultState.bodies[1]!.base > faultState.bodies[0]!.base, "second write must advance base version");
  });

  test("2. Create flow preserves drafts on 503 read/write, converges 504 lost-ACK cleanly, and blocks same-frame double submit", async () => {
    // 2a. Read 503 & Write 503: form stays open with draft, error surfaced, 0 rows in cloud/local
    for (const mode of ["read", "write"] as const) {
      await seedScenario(`seed-create-${mode}`);
      press(findButton(renderTab(), "新建任务"));
      const draftTitle = `新建草稿-${mode}`;
      const titleInput = findNodes(
        renderTab(),
        (n: { tag?: string; props?: Record<string, unknown> }) => n.tag === "PocketInput" && Boolean(n.props?.autoFocus),
      )[0]!.props as { onChangeText: (v: string) => void };
      titleInput.onChangeText(draftTitle);
      faultState.mode = mode;
      press(findButton(renderTab(), "创建任务"));
      await pause();

      const kept = findNodes(renderTab(), (n: { props?: Record<string, unknown> }) => n.props?.value === draftTitle);
      assert.equal(kept.length, 1, `[${mode}] draft must remain in open create sheet`);
      assert.equal(harness.error, "503");
      assert.equal(countCloudTasksByTitle(draftTitle), 0);
      assert.equal(getWorkspaceState().pending, 0);
    }

    // 2b. 504 lost-ACK: cloud committed, read-only reconciliation clears pending/error and closes form with 1 POST
    await seedScenario("seed-create-lost");
    press(findButton(renderTab(), "新建任务"));
    const lostTitle = "新建草稿-504收敛";
    (findNodes(renderTab(), (n: { tag?: string; props?: Record<string, unknown> }) => n.tag === "PocketInput" && Boolean(n.props?.autoFocus))[0]!.props as { onChangeText: (v: string) => void }).onChangeText(lostTitle);
    faultState.mode = "lost";
    press(findButton(renderTab(), "创建任务"));
    await pause();

    assert.equal(faultState.writes, 1, "504 reconciliation must not issue a second write");
    assert.equal(countCloudTasksByTitle(lostTitle), 1);
    assert.equal(getWorkspaceState().pending, 0);
    assert.equal(harness.error, undefined);
    assert.equal(getWorkspaceState().error, undefined);
    assert.equal(findNodes(renderTab(), (n: { props?: Record<string, unknown> }) => n.props?.value === lostTitle).length, 0);

    // 2c. Same-frame synchronous double tap -> strictly 1 task created
    await seedScenario("seed-create-double");
    press(findButton(renderTab(), "新建任务"));
    const dblTitle = "防连点双建任务";
    (findNodes(renderTab(), (n: { tag?: string; props?: Record<string, unknown> }) => n.tag === "PocketInput" && Boolean(n.props?.autoFocus))[0]!.props as { onChangeText: (v: string) => void }).onChangeText(dblTitle);
    const submitBtn = findButton(renderTab(), "创建任务");
    press(submitBtn);
    press(submitBtn);
    await pause();

    assert.equal(faultState.writes, 1);
    assert.equal(countCloudTasksByTitle(dblTitle), 1);
    assert.equal(getWorkspaceState().pending, 0);
  });

  test("3. Edit flow locks baseVersion against hot sync & conflict, survives remote deletion, rolls back 503, and converges 504", async () => {
    const revise = (t: ReturnType<typeof calendarMod.buildNewWorkspaceTask>) => ({
      ...t,
      title: `他端改写-${t.id}`,
      notes: "他端新备注",
      priority: "p0" as const,
    });

    // 3a. edit-hot & edit-conflict: never overwrite remote revision, keep edit draft open with conflict alert
    for (const mode of ["edit-hot", "edit-conflict"] as const) {
      const orig = await seedScenario(mode);
      press(findButton(renderTab(), `查看任务详情：${orig.title}`));
      press(findButton(renderTab(), "编辑任务"));
      const draft = `本地草稿-${mode}`;
      findInput(renderTab(), "任务标题").onChangeText(draft);

      const revised = revise(orig);
      writeCloud(orig.id, revised);
      if (mode === "edit-hot") await workspaceMod.syncAssistantWorkspace();

      press(findButton(renderTab(), "保存修改"));
      await pause();

      const ui = renderTab();
      assert.equal(getCloudRow(orig.id)?.value?.title, revised.title);
      assert.equal(getCloudRow(orig.id)?.value?.notes, "他端新备注");
      assert.equal(findNodes(ui, (n: { props?: Record<string, unknown> }) => n.props?.value === draft).length, 1);
      assert.ok(harness.error && /冲突|其他端|已更新/.test(harness.error));
      assert.equal(getWorkspaceState().pending, 0);
    }

    // 3b. edit-closed: remote deletion keeps edit sheet & draft alive, blocks resurrection, and allows save-as-new
    const delOrig = await seedScenario("edit-remote-del");
    press(findButton(renderTab(), `查看任务详情：${delOrig.title}`));
    press(findButton(renderTab(), "编辑任务"));
    const keptDraft = "被他端删后保留的草稿";
    findInput(renderTab(), "任务标题").onChangeText(keptDraft);
    writeCloud(delOrig.id, null);
    await workspaceMod.syncAssistantWorkspace();

    const afterRemoteDel = renderTab();
    assert.equal(getCloudRow(delOrig.id)?.value, null);
    assert.equal(findNodes(afterRemoteDel, (n: { tag?: string }) => n.tag === "PocketSheet").length, 1);
    assert.equal(findNodes(afterRemoteDel, (n: { props?: Record<string, unknown> }) => n.props?.value === keptDraft).length, 1);

    // Attempting to save onto deleted ID must refuse resurrection
    press(findButton(afterRemoteDel, "保存修改"));
    await pause();
    assert.equal(getCloudRow(delOrig.id)?.value, null, "must never resurrect remotely deleted task ID");
    assert.equal(findNodes(renderTab(), (n: { props?: Record<string, unknown> }) => n.props?.value === keptDraft).length, 1);

    // Saving draft as a brand-new task succeeds under a fresh ID while old ID remains deleted
    press(findButton(renderTab(), "另存为新任务"));
    await pause();
    assert.equal(getCloudRow(delOrig.id)?.value, null);
    assert.equal(countCloudTasksByTitle(keptDraft), 1);

    // 3c. edit-503 rolls back local entry & keeps form; edit-504 converges cleanly
    const e503 = await seedScenario("edit-503");
    press(findButton(renderTab(), `查看任务详情：${e503.title}`));
    press(findButton(renderTab(), "编辑任务"));
    findInput(renderTab(), "任务标题").onChangeText("草稿-503");
    faultState.mode = "write";
    press(findButton(renderTab(), "保存修改"));
    await pause();
    assert.equal(getCloudRow(e503.id)?.value?.title, e503.title);
    assert.equal(getLocalEntry(e503.id)?.value?.title, e503.title);
    assert.equal(findNodes(renderTab(), (n: { props?: Record<string, unknown> }) => n.props?.value === "草稿-503").length, 1);
    assert.equal(harness.error, "503");

    const e504 = await seedScenario("edit-504");
    press(findButton(renderTab(), `查看任务详情：${e504.title}`));
    press(findButton(renderTab(), "编辑任务"));
    findInput(renderTab(), "任务标题").onChangeText("草稿-504");
    faultState.mode = "lost";
    press(findButton(renderTab(), "保存修改"));
    await pause();
    assert.equal(getCloudRow(e504.id)?.value?.title, "草稿-504");
    assert.equal(getLocalEntry(e504.id)?.value?.title, "草稿-504");
    assert.equal(getWorkspaceState().pending, 0);
    assert.equal(harness.error, undefined);
    assert.equal(findNodes(renderTab(), (n: { props?: Record<string, unknown> }) => n.props?.value === "草稿-504").length, 0);
  });

  test("4. Delete & row completion enforce baseVersion OCC, never resurrect deleted items, and roll back on 503", async () => {
    // 4a. delete-hot: remote edits while confirmation dialog is open -> delete aborted, remote preserved
    const dHot = await seedScenario("del-hot");
    press(findButton(renderTab(), `查看任务详情：${dHot.title}`));
    press(findButton(renderTab(), "删除任务"));
    const dHotRev = { ...dHot, title: "他端改写-del-hot", notes: "重要保留", priority: "p0" as const };
    writeCloud(dHot.id, dHotRev);
    await workspaceMod.syncAssistantWorkspace();
    const dlgHot = findNodes(renderTab(), (n: { tag?: string }) => n.tag === "PocketDialog")[0]!;
    (dlgHot.props.actions as Array<{ label: string; onPress: () => void }>).find((a) => a.label === "删除")!.onPress();
    await pause();
    assert.equal(getCloudRow(dHot.id)?.value?.title, dHotRev.title);
    assert.equal(getLocalEntry(dHot.id)?.value?.title, dHotRev.title);
    assert.equal(getWorkspaceState().pending, 0);

    // 4b. delete-503: failure rolls back local entry so card stays visible
    const d503 = await seedScenario("del-503");
    press(findButton(renderTab(), `查看任务详情：${d503.title}`));
    press(findButton(renderTab(), "删除任务"));
    faultState.mode = "write";
    const dlg503 = findNodes(renderTab(), (n: { tag?: string }) => n.tag === "PocketDialog")[0]!;
    (dlg503.props.actions as Array<{ label: string; onPress: () => void }>).find((a) => a.label === "删除")!.onPress();
    await pause();
    assert.equal(harness.error, "503");
    assert.equal(getCloudRow(d503.id)?.value?.title, d503.title);
    assert.equal(getLocalEntry(d503.id)?.value?.title, d503.title);
    assert.equal(getWorkspaceState().pending, 0);

    // 4c. complete-hot, complete-gone, complete-conflict, complete-503, complete-504
    const cHot = await seedScenario("cmp-hot");
    const btnHot = findButton(renderTab(), `完成「${cHot.title}」`);
    const cHotRev = { ...cHot, title: "他端改写-cmp-hot", notes: "新内容" };
    writeCloud(cHot.id, cHotRev);
    await workspaceMod.syncAssistantWorkspace();
    press(btnHot);
    await pause();
    assert.equal(getCloudRow(cHot.id)?.value?.title, cHotRev.title);
    assert.equal(getCloudRow(cHot.id)?.value?.status, "todo");
    assert.equal(getLocalEntry(cHot.id)?.value?.status, "todo");

    const cGone = await seedScenario("cmp-gone");
    const btnGone = findButton(renderTab(), `完成「${cGone.title}」`);
    writeCloud(cGone.id, null);
    await workspaceMod.syncAssistantWorkspace();
    press(btnGone);
    await pause();
    assert.equal(getCloudRow(cGone.id)?.value, null);
    assert.equal(getLocalEntry(cGone.id)?.value, null);

    const cConf = await seedScenario("cmp-conflict");
    const btnConf = findButton(renderTab(), `完成「${cConf.title}」`);
    const cConfRev = { ...cConf, title: "他端改写-cmp-conflict", notes: "并行更新" };
    writeCloud(cConf.id, cConfRev);
    press(btnConf);
    await pause();
    assert.equal(getCloudRow(cConf.id)?.value?.title, cConfRev.title);
    assert.equal(getLocalEntry(cConf.id)?.value?.title, cConfRev.title);
    assert.equal(getLocalEntry(cConf.id)?.value?.status, "todo");
    assert.equal(getWorkspaceState().pending, 0);

    const c503 = await seedScenario("cmp-503");
    const btn503 = findButton(renderTab(), `完成「${c503.title}」`);
    faultState.mode = "write";
    press(btn503);
    await pause();
    assert.equal(harness.error, "503");
    assert.equal(getLocalEntry(c503.id)?.value?.status, "todo");
    assert.equal(getWorkspaceState().pending, 0);

    const c504 = await seedScenario("cmp-504");
    const btn504 = findButton(renderTab(), `完成「${c504.title}」`);
    faultState.mode = "lost";
    press(btn504);
    await pause();
    assert.equal(harness.error, undefined);
    assert.equal(getCloudRow(c504.id)?.value?.status, "done");
    assert.equal(getLocalEntry(c504.id)?.value?.status, "done");
    assert.equal(getWorkspaceState().pending, 0);

    // Pure lock & drift unit sanity
    const lock = mutationMod.createSingleFlightLock();
    assert.equal(lock.tryAcquire(), true);
    assert.equal(lock.tryAcquire(), false);
    lock.release();
    assert.equal(lock.tryAcquire(), true);
  });

  test("5. Combined transactional edit draft defers status/priority/executor pills until Save (0 writes on Abandon, 1 atomic POST on Save, read-only quick toggles preserved)", async () => {
    // 5a. Read-only detail quick toggles still write immediately in 1 POST
    const ro = await seedScenario("mixed-read-quick");
    press(findButton(renderTab(), `查看任务详情：${ro.title}`));
    press(findButton(renderTab(), "进行中"));
    await pause();
    assert.equal(faultState.writes, 1);
    assert.equal(getCloudRow(ro.id)?.value?.status, "doing");

    // 5b. Editing mode: title + status + priority + executor("助理自动做") -> 0 writes before Save, 0 writes on Abandon (zero 09:30 leak!)
    const ab = await seedScenario("mixed-edit-abandon");
    press(findButton(renderTab(), `查看任务详情：${ab.title}`));
    press(findButton(renderTab(), "编辑任务"));
    findInput(renderTab(), "任务标题").onChangeText("组合编辑后放弃");
    press(findButton(renderTab(), "进行中"));
    press(findButton(renderTab(), "P2 低优"));
    press(findButton(renderTab(), "任务执行方：助理自动做"));
    await pause();

    assert.equal(faultState.writes, 0, "pill toggles inside edit mode must NEVER write before Save");
    assert.equal(harness.error, undefined, "pill toggles inside edit mode must NEVER trigger self-conflict");
    assert.equal(getCloudRow(ab.id)?.value?.executor, "human");
    assert.equal(getCloudRow(ab.id)?.value?.triggerAssistant, undefined);

    press(findButton(renderTab(), "放弃"));
    await pause();
    assert.equal(faultState.writes, 0);
    assert.equal(getCloudRow(ab.id)?.value?.title, ab.title);
    assert.equal(getCloudRow(ab.id)?.value?.status, "todo");
    assert.equal(getCloudRow(ab.id)?.value?.priority, "p1");
    assert.equal(getCloudRow(ab.id)?.value?.executor, "human");
    assert.equal(getCloudRow(ab.id)?.value?.scheduledTime, undefined);
    assert.equal(getCloudRow(ab.id)?.value?.triggerAssistant, undefined);

    // 5c. Editing mode: title + status + priority + executor("助理自动做") + Save -> 1 atomic POST commits all fields
    const sv = await seedScenario("mixed-edit-save");
    press(findButton(renderTab(), `查看任务详情：${sv.title}`));
    press(findButton(renderTab(), "编辑任务"));
    findInput(renderTab(), "任务标题").onChangeText("组合编辑一次提交");
    press(findButton(renderTab(), "进行中"));
    press(findButton(renderTab(), "P2 低优"));
    press(findButton(renderTab(), "任务执行方：助理自动做"));
    await pause();
    assert.equal(faultState.writes, 0);

    press(findButton(renderTab(), "保存修改"));
    await pause();
    assert.equal(faultState.writes, 1, "combined edit save must commit in strictly 1 atomic POST");
    assert.equal(harness.error, undefined);
    const saved = getCloudRow(sv.id)?.value;
    assert.equal(saved?.title, "组合编辑一次提交");
    assert.equal(saved?.status, "doing");
    assert.equal(saved?.priority, "p2");
    assert.equal(saved?.executor, "assistant");
    assert.equal(saved?.scheduledTime, "09:30");
    assert.equal(saved?.triggerAssistant, true);
  });

  test("6. In-flight save locks inputs (editable=false) and preserves late keystrokes in both TaskDetailSheet and NewCalendarTaskSheet", async () => {
    // 6a. TaskDetailSheet: editable=false while saving, plus epoch guard if IME/programmatic text arrives mid-flight
    const orig = await seedScenario("mixed-inflight-edit");
    press(findButton(renderTab(), `查看任务详情：${orig.title}`));
    press(findButton(renderTab(), "编辑任务"));
    findInput(renderTab(), "任务标题").onChangeText("首轮提交标题");
    await pause();

    const held = faultState.holdWrite();
    press(findButton(renderTab(), "保存修改"));
    await pause();
    assert.equal(faultState.writes, 1);

    const midInput = findInput(renderTab(), "任务标题") as { editable?: boolean; onChangeText: (v: string) => void; value?: string };
    assert.equal(midInput.editable, false, "title input must be locked (editable=false) while saving");

    // Simulate OS IME committing a late edit despite editable=false -> epoch guard must NOT swallow it
    midInput.onChangeText("保存中续写内容");
    await pause();
    held.resolve();
    await pause();

    assert.equal(getCloudRow(orig.id)?.value?.title, "首轮提交标题");
    assert.equal(findInput(renderTab(), "任务标题").value, "保存中续写内容", "late in-flight draft must never be swallowed");

    // 6b. NewCalendarTaskSheet: editable=false while create is in flight
    await seedScenario("mixed-inflight-create");
    press(findButton(renderTab(), "新建任务"));
    const createTitleInput = () =>
      findNodes(renderTab(), (n) => n.tag === "PocketInput" && Boolean(n.props?.autoFocus))[0]!
        .props as { editable?: boolean; onChangeText: (v: string) => void; value?: string };
    createTitleInput().onChangeText("新建保存中防吞测试");
    const heldCreate = faultState.holdWrite();
    press(findButton(renderTab(), "创建任务"));
    await pause();
    assert.equal(faultState.writes, 1);
    assert.equal(createTitleInput().editable, false, "new task title input must be locked while saving");
    heldCreate.resolve();
    await pause();
    assert.equal(countCloudTasksByTitle("新建保存中防吞测试"), 1);
  });

  test("7. True conflict exposes remote comparison + Save-as-New / Adopt-Remote and retains draft across sheet close/reopen without cross-account leakage", async () => {
    const orig = await seedScenario("mixed-conflict-recover");
    press(findButton(renderTab(), `查看任务详情：${orig.title}`));
    press(findButton(renderTab(), "编辑任务"));
    const localDraftTitle = "本地冲突草稿标题";
    findInput(renderTab(), "任务标题").onChangeText(localDraftTitle);
    press(findButton(renderTab(), "P2 低优"));
    await pause();

    // Another device modifies task and syncs
    const remoteRev = { ...orig, title: "远端协同修改版", notes: "远端新备注", priority: "p0" as const };
    writeCloud(orig.id, remoteRev);
    await workspaceMod.syncAssistantWorkspace();

    const conflictUi = renderTab();
    const conflictText = collectText(conflictUi);
    assert.match(conflictText, /远端最新：远端协同修改版/, "conflict UI must show remote latest summary for comparison");
    assert.match(conflictText, /另存为新任务/);
    assert.match(conflictText, /采用远端最新/);

    // Dismiss sheet (tap X) while in conflict -> draft must be retained in recovery cache!
    const sheetNode = findNodes(conflictUi, (n) => n.tag === "PocketSheet")[0]!;
    (sheetNode.props.onDismiss as () => void)();
    await pause();
    assert.equal(findNodes(renderTab(), (n) => n.tag === "PocketSheet").length, 0);

    // Reopen same task -> retained draft banner appears and restores exact draft + locked baseVersion
    press(findButton(renderTab(), `查看任务详情：${remoteRev.title}`));
    const reopenUi = renderTab();
    assert.match(collectText(reopenUi), /检测到上次未保存草稿/);
    press(findButton(reopenUi, "恢复未保存草稿"));
    await pause();
    assert.equal(findInput(renderTab(), "任务标题").value, localDraftTitle);

    // Attempting Save on restored conflicting draft MUST STILL refuse blind overwrite of remote
    press(findButton(renderTab(), "保存修改"));
    await pause();
    assert.equal(faultState.writes, 0);
    assert.equal(getCloudRow(orig.id)?.value?.title, remoteRev.title);

    // Clicking "另存为新任务" saves local draft under a new ID without touching remote original
    press(findButton(renderTab(), "另存为新任务"));
    await pause();
    assert.equal(getCloudRow(orig.id)?.value?.title, remoteRev.title);
    assert.equal(getCloudRow(orig.id)?.value?.notes, "远端新备注");
    assert.equal(countCloudTasksByTitle(localDraftTitle), 1);

    // Reopen original -> retained draft was cleared after save-as-new
    press(findButton(renderTab(), `查看任务详情：${remoteRev.title}`));
    assert.doesNotMatch(collectText(renderTab()), /检测到上次未保存草稿/);

    // Verify account switch clears retained drafts (zero cross-account leakage)
    press(findButton(renderTab(), "编辑任务"));
    findInput(renderTab(), "任务标题").onChangeText("账号A私密草稿");
    const sheetA = findNodes(renderTab(), (n) => n.tag === "PocketSheet")[0]!;
    (sheetA.props.onDismiss as () => void)();
    await pause();
    assert.ok(mutationMod.getRetainedTaskDraft(orig.id), "draft must be cached before account switch");
    harness.settings.setState({ deviceId: "viewer-account-B" });
    assert.equal(mutationMod.getRetainedTaskDraft(orig.id), null, "account switch must wipe retained task drafts");

    // 8. Empty demo calendar never falsely promises automatic computer sync; real mode preserves sync copy
    const nextDayKey = calendarMod.addDaysToDateKey(todayKey, 1);
    reactHost.reset();
    const demoEmptyTree = reactHost.render(tabMod.MobileCalendarTab, { ...baseTabProps, demoMode: true });
    press(findButton(demoEmptyTree, nextDayKey));
    const demoEmptyText = collectText(reactHost.render(tabMod.MobileCalendarTab, { ...baseTabProps, demoMode: true }));
    assert.match(demoEmptyText, /本地演示日程，仅在本机体验/);
    assert.doesNotMatch(demoEmptyText, /自动与电脑端日历双向同步/);

    const demoNewBtn = findNodes(
      reactHost.render(tabMod.MobileCalendarTab, { ...baseTabProps, demoMode: true }),
      (n) => Boolean(n.props?.onPress) && n.props?.accessibilityLabel === "新建任务",
    )[0]!.props as { onPress: (ev?: unknown) => void };
    press(demoNewBtn);
    const demoNewSheet = findNodes(
      reactHost.render(tabMod.MobileCalendarTab, { ...baseTabProps, demoMode: true }),
      (n) => n.tag === "PocketSheet",
    )[0]!;
    assert.match(String(demoNewSheet.props.sub ?? ""), /本地演示体验，不会同步到真实电脑/);
    assert.doesNotMatch(String(demoNewSheet.props.sub ?? ""), /同步至电脑端与云端/);

    reactHost.reset();
    const realEmptyTree = reactHost.render(tabMod.MobileCalendarTab, { ...baseTabProps, demoMode: false });
    press(findButton(realEmptyTree, nextDayKey));
    const realEmptyText = collectText(reactHost.render(tabMod.MobileCalendarTab, { ...baseTabProps, demoMode: false }));
    assert.match(realEmptyText, /任务会自动与电脑端日历双向同步/);

    db.close();
  });
});
