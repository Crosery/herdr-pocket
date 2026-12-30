import test from "node:test";
import assert from "node:assert/strict";
import type { Agent, PhoneTeamSummary, WorkspaceRow, WorkspaceWrite } from "@herdr-pocket/protocol";
import {
  collectText, createInteractiveReactHost, createVirtualJsxRuntimeSource, createVirtualReactHostSource,
  createVirtualZustandSource, findNodes, installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const agent: Agent = {
  key: "host/hc:t1", deviceId: "host", localId: "t1", harness: "codex", source: "hc",
  sessionKey: "one", programPid: 11, name: "研发一组", where: "移动端 / 验收", spaceId: "mobile",
  status: "working", isShell: false, updatedAt: 100,
};
const team: PhoneTeamSummary = {
  roomId: "room", name: "过期群名", sequence: 1, unread: 0, kind: "dm", preview: "图已收到", updatedAt: 110,
  members: [
    { id: "main", name: "工作助理", enabled: true },
    { id: "p", generationUid: "p2", name: "设计师", enabled: true },
  ],
};
const host = createInteractiveReactHost();
const settings = { server: "https://fixture.invalid", deviceId: "viewer" };
const live = {
  self: { id: "viewer", kind: "viewer" }, link: "online", hasSnapshot: true,
  devices: { host: { id: "host", name: "工作电脑", kind: "host", online: true } },
  agents: { host: [agent] },
};
const source: WorkspaceRow = {
  kind: "source", id: "product", mutation: "first", savedAt: 100, version: 1,
  value: { id: "product", enabled: true, name: "产品动态", kind: "github", feedKind: "github-releases",
    linkedFeedId: "linked", target: "example/notes", createdAt: 100 },
};
const store = {
  settings, live, onChange: new Set<() => void>(), sources: [source], links: [] as string[], requests: 0,
  publicCalls: 0, writes: [] as WorkspaceWrite[], rejectWrite: false,
};
Object.assign(globalThis, { __activityHost: host, __activityData: store });
installMobileTsxHooks({
  namespace: "phone-activity-ui",
  stubs: {
    react: createVirtualReactHostSource("__activityHost"),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "react-native-reanimated": `export const Easing = { bezier: () => t => t };`,
    "react-native": `
      import { createElement } from "react";
      const el = tag => p => createElement(tag, p, p?.children);
      export const View = el("View"), ScrollView = el("ScrollView"), Pressable = el("Pressable");
      export const Linking = { openURL: async url => globalThis.__activityData.links.push(url) };
      export const StyleSheet = { hairlineWidth: 1, create: x => x };
      export const Platform = { OS: "ios", select: x => x.ios ?? x.default };`,
    "react-native-paper": `import { createElement } from "react"; export const Text = p => createElement("Text", p, p.children);`,
    "@expo/vector-icons": `import { createElement } from "react"; export const MaterialCommunityIcons = p => createElement("Icon", p);`,
    "../lib/store": `
      const d = globalThis.__activityData;
      const hook = key => Object.assign(sel => sel(d[key]), {
        getState: () => d[key],
        subscribe: f => { d.onChange.add(f); return () => d.onChange.delete(f); },
      });
      export const useSettings = hook("settings"), useLive = hook("live");
    `,
    "../lib/assistant": `export const useAssistant = sel => sel({ items: [] });`,
    "./store": `
      const d = globalThis.__activityData;
      export const useSettings = { getState: () => d.settings, subscribe: f => {d.onChange.add(f);return () => d.onChange.delete(f)} };
    `,
    "./mock": `export const isMockServer = () => false;`,
    "./assistant": `
      const d = globalThis.__activityData;
      export async function assistantRequest(path, {body} = {}) {
        if (body) {
          d.writes.push(body);
          if (d.rejectWrite) throw Error("fixture unavailable");
          const row = { kind: body.kind, id: body.id, value: body.value, version: d.sources.length + 1,
            savedAt: 1234, mutation: body.mutation };
          d.sources.push(row);
          return { saved: true, row };
        }
        ++d.requests;
        const after = Number(new URL(path, d.settings.server).searchParams.get("after"));
        return { rows: d.sources.filter(row => row.version > after), more: false };
      }
    `,
    "expo/fetch": `
      const d = globalThis.__activityData;
      export async function fetch(url, init) {
        if (url !== "https://api.github.com/repos/example/notes/releases?per_page=8" ||
            init.credentials !== "omit" || init.redirect !== "error" || Object.keys(init.headers).length !== 1) throw Error("wrong request");
        ++d.publicCalls;
        const body = new Response(JSON.stringify([{ id: 42, name: "本周修订", body: "新版介绍",
          published_at: "2026-12-29T16:12:00Z", html_url: "https://github.com/example/notes/releases/tag/42"
        }])).body;
        return { body, url, status: 200, redirected: false, headers: new Headers({"Content-Type":"application/json"}) };
      }
    `,
  },
});
const { MobilePhoneActivityPane } = await import("../src/components/MobilePhoneActivityPane.tsx");
const { MOBILE_PHONE_DEFAULT_TOKENS } = await import("../src/lib/mobilePhoneDefaultTheme.ts");
const { deriveMobileJournalEntries } = await import("../src/lib/mobilePhoneSkins.ts");
const { recordPhoneSessionView } = await import("../src/lib/mobilePhoneSessionActivity.ts");
const { setCachedMobileSessionEvents, setMobileSessionEventsCacheScope } = await import("../src/lib/mobileSessionEventsCache.ts");

function view(extra = {}) {
  const tree = host.render(MobilePhoneActivityPane as never, {
    ...settings, assistantId: "main", assistantName: "工作助理", authorized: true, reducedMotion: true,
    skin: MOBILE_PHONE_DEFAULT_TOKENS.light, teamRooms: [team], ...extra,
  });
  host.flushEffects();
  return tree;
}
const press = (tree: ReturnType<typeof view>, id: string) => {
  const nodes = findNodes(tree, n => n.props.testID === "phone-activity-" + id);
  assert.equal(nodes.length, 1, id);
  return (nodes[0]!.props.onPress as () => void | Promise<void>)();
};
test("native activity filters, resolves current names and opens each exact source only on explicit press", async () => {
  host.reset();
  const opens: string[] = [];
  const props = {
    onOpenAgent: async (key: string, available: () => boolean) => {
      if (!available()) return false;
      opens.push(key); return true;
    },
    onOpenTeamRoom: (id: string) => opens.push(id),
  };
  const draw = () => view(props);
  assert.match(collectText(draw()), /全部工作沟通我的操作/);
  await press(draw(), "filter-messages");
  assert.match(collectText(draw()), /设计师.*图已收到/);
  assert.doesNotMatch(collectText(draw()), /研发一组|过期群名/);
  await press(draw(), "row-0");
  assert.deepEqual(opens, []);
  await press(draw(), "open-source");
  await press(draw(), "filter-work");
  assert.match(collectText(draw()), /研发一组.*工作电脑.*移动端.*验收/);
  await press(draw(), "row-0");
  await press(draw(), "open-source");
  assert.deepEqual(opens, [team.roomId, agent.key]);
});

test("an in-flight source change cannot send the viewer to the wrong terminal", async () => {
  host.reset();
  const props = {
    onOpenAgent: async (_key: string, available: () => boolean) => {
      assert.equal(available(), true);
      live.agents.host = [{ ...agent, sessionKey: "replacement" }];
      await Promise.resolve();
      return available();
    },
  };
  await press(view(props), "filter-work");
  await press(view(props), "row-0");
  await press(view(props), "open-source");
  assert.match(collectText(view(props)), /原会话已变更或不可用/);
  live.agents.host = [agent];
  assert.doesNotMatch(collectText(view({ authorized: false })), /研发一组|图已收到/);
  assert.doesNotMatch(collectText(view({ server: "https://other.invalid" })), /研发一组|图已收到/);
});

test("project phone shows only its verified conversations; changed generation cannot inherit them", () => {
  host.reset();
  const props = { assistantId: "p", assistantName: "设计师", generationUid: "p2" };
  assert.match(collectText(view(props)), /工作助理.*图已收到/);
  assert.doesNotMatch(collectText(view(props)), /我的操作|研发一组/);
  assert.doesNotMatch(collectText(view({ ...props, generationUid: "new" })), /图已收到|研发一组/);
});

test("only current-pair visits expose tools; disconnect clears them even on a return to the same owner", async () => {
  host.reset();
  setMobileSessionEventsCacheScope(settings.server);
  recordPhoneSessionView(agent.key);
  setCachedMobileSessionEvents(agent.key, null, "one", [
    { kind: "tool_call", call_id: "id", session: "one", id: "1", ts: 125, name: "ReadFixture", input: "原参数" },
  ], null, { serverUrl: settings.server });
  assert.match(collectText(view()), /ReadFixture/);
  assert.doesNotMatch(collectText(view()), /原参数/);
  await press(view(), "filter-mine");
  assert.match(collectText(view()), /查看会话/);
  live.link = "offline";
  store.onChange.forEach(f => f());
  live.link = "online";
  await press(view(), "filter-all");
  assert.doesNotMatch(collectText(view()), /查看会话|ReadFixture/);
});

test("source journal does not synthesize reports or event dates from prose or a static project bio", () => {
  const opts = { assistantId: "main", assistantName: "主助理", memories: null };
  assert.equal(deriveMobileJournalEntries({ ...opts, items: [
    { role: "user", id: "bad", text: "请查一下我的日报", ts: 21 },
    { role: "assistant", id: "bad2", text: "今日简报", ts: 23 },
  ] }).entries.length, 0);
  assert.equal(deriveMobileJournalEntries({ ...opts, items: [], assistantId: "worker",
    botSoulSummary: "制作设计图" }).entries[0]?.ts, 0);
});

test("explicit subscription directory and fetch lead to a real source and one confirmed human task", async () => {
  host.reset();
  const row = (id: string) => {
    const nodes = findNodes(view(), n => n.props.testID === "phone-subscriptions-" + id);
    assert.equal(nodes.length, 1, id);
    return nodes[0]!.props as { disabled?: boolean; onPress: () => Promise<void> };
  };
  await press(view(), "filter-subscriptions");
  assert.equal(store.requests, 0);
  assert.equal(store.publicCalls, 0);
  await row("sync").onPress();
  assert.match(collectText(view()), /产品动态/);
  assert.equal(store.publicCalls, 0);
  await row("refresh-0").onPress();
  assert.equal(store.publicCalls, 1);
  assert.match(collectText(view()), /2026\.12\.(29|30).*本周修订.*产品动态.*新版介绍/);
  await press(view(), "row-0");
  assert.equal(store.links.length, 0);
  await row("original").onPress();
  assert.deepEqual(store.links, ["https://github.com/example/notes/releases/tag/42"]);
  store.rejectWrite = true;
  await row("task").onPress();
  assert.match(collectText(view()), /未确认任务写入/);
  assert.equal(row("task").disabled, false);
  store.rejectWrite = false;
  const save = row("task").onPress;
  await Promise.all([save(),save()]);
  assert.equal(store.writes.length, 2, "one rejected write then exactly one successful receipt");
  assert.equal(row("task").disabled, true);
  const task = store.writes.at(-1)!;
  assert.equal(task.kind, "task");
  if (task.kind === "task") {
    assert.equal(task.value?.executor, "human");
    assert.equal(task.value?.sourceUrl, store.links[0]);
    assert.equal(task.value?.sourceRef, "产品动态");
  }
  await press(view(), "filter-all");
  assert.match(collectText(view()), /本周修订/);
  assert.doesNotMatch(collectText(view({ authorized: false })), /产品动态|本周修订/);
  assert.doesNotMatch(collectText(view()), /本周修订/);
  assert.equal(store.publicCalls, 1);
});
