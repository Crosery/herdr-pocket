import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, AssistantItem, NeedsYouItem } from "@herdr-pocket/protocol";
import { incidentForReview, sessionExtras, sessionPreview } from "../src/lib/sessionAttention.ts";
import { isQuickWebUrl, normalizeDetachedLists, splitWebText } from "../src/lib/markdownQuickLinks.ts";
import {
  createInteractiveReactHost, createVirtualJsxRuntimeSource, createVirtualReactHostSource,
  findNodes, installMobileTsxHooks, type RenderedNode,
} from "./_tsxRenderHelper.mjs";

const computer = "workstation";
const agent = { key: `${computer}/review`, deviceId: computer, status: "blocked" } as Agent;
const schedule: NeedsYouItem = {
  id: "schedule:daily", source: "schedule", urgency: "today", itemId: "run",
  title: "日程", summary: "等待处理", createdAt: 1,
};
const bound = { ...schedule, agentKey: agent.key };
const failed = {
  id: "run", role: "assistant", ts: 1, text: "失败",
  notice: { id: "event", incidentKey: "daily:run", kind: "reminder", taskId: "daily", verdict: "failed" },
} as AssistantItem;

test("session inbox uses real bindings and live state; a device alone is not a scheduled session", () => {
  const blocked: NeedsYouItem = { ...bound, source: "agent_blocked", id: "agent:review" };
  const handoff: NeedsYouItem = { ...bound, source: "handoff", id: "handoff:review" };
  assert.deepEqual(sessionExtras([
    schedule, { ...schedule, deviceId: computer }, { ...bound, agentKey: "unknown" },
    { ...bound, deviceId: "another" }, blocked, handoff, handoff,
  ], [agent], [agent], [failed]), [handoff]);
  for (const inactive of [{ dormant: true }, { isShell: true }, { exitedToShell: true }]) {
    assert.deepEqual(sessionExtras([bound], [{ ...agent, ...inactive }], [], [failed]), []);
  }
  assert.deepEqual(sessionExtras([bound, bound], [agent], [], [failed]), [bound]);
  const retry = { ...failed, id: "next-run", notice: { ...failed.notice!, verdict: "ok" as const } };
  assert.deepEqual(sessionExtras([bound], [agent], [], [failed, retry]), []);
  assert.equal(incidentForReview([failed], bound), "daily:run");
  assert.equal(incidentForReview([failed], handoff), undefined);
  for (const resolved of [
    { ...failed, acknowledged: true },
    { ...failed, notice: { ...failed.notice!, acknowledged: true } },
    ...(["ok", "running", "progress"] as const).map(verdict => ({ ...failed, notice: { ...failed.notice!, verdict } })),
  ]) {
    assert.deepEqual(sessionExtras([bound], [agent], [], [resolved]), []);
  }
});

test("partial, escaped, nested and prefixed transport errors never leak keys to a session subtitle", () => {
  for (const [raw, expected] of [
    ['{"typ', "打开查看"],
    ['失败：{"error":{"type":"rate_limit_error"}}', "频繁"],
    [String.raw`{\"error\":\"invalid_api_key\"}`, "登录"],
    ['[{"message":"network timeout"}]', "网络"],
    ['错误: {"message":"service unavailable"}', "暂时不可用"],
  ] as const) {
    assert.ok(sessionPreview(raw).includes(expected));
    assert.doesNotMatch(sessionPreview(raw), /[{}"\\]/);
  }
  assert.equal(sessionPreview("  等你确认 {scope}  "), "等你确认 {scope}");
});

const host = createInteractiveReactHost();
const runtime = { opened: [] as string[], hrefs: [] as string[], types: [] as string[] };
Object.assign(globalThis, { __hubReact: host, __mdRuntime: runtime });
installMobileTsxHooks({
  namespace: "session-links", transpileTs: true,
  stubs: {
    react: createVirtualReactHostSource("__hubReact"), "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native": `export const Platform={OS:"ios"}, StyleSheet={create:x=>x,flatten:x=>x}, Text="Text",
      View="View", ScrollView="ScrollView", Pressable="Pressable", Image="Image",
      Linking={openURL:async href=>{globalThis.__mdRuntime.opened.push(href)}};`,
    "react-native-reanimated": "export const Easing={bezier:()=>x=>x};",
    "expo-clipboard": "export const setStringAsync=async()=>{};",
    "expo-haptics": "export const selectionAsync=async()=>{};",
    "@expo/vector-icons": "export const MaterialCommunityIcons='Icon';",
    "../theme/theme": "export const usePalette=()=>({dark:false});",
    "./MobileMermaidBlock": "export const MobileMermaidBlock='Diagram';",
    "react-native-markdown-display": `
      import {createRequire} from "node:module";
      import {realpathSync} from "node:fs";
      const req=createRequire(realpathSync(new URL(${JSON.stringify(new URL("../node_modules/react-native-markdown-display/package.json", import.meta.url).href)})));
      export const MarkdownIt=req("markdown-it");
      export const renderRules={},styles={},removeTextStyleProps=s=>s;
      export class AstRenderer {
        constructor(rules) { this.rules=rules; }
        render=tokens=>tokens.map((t,i)=>{
          const {type,content,info}=t;
          return this.rules[type]?.({key:String(i),type,content,info,attributes:Object.fromEntries(t.attrs || [])},[],[],{});
        });
      }
      export function parser(source,render,md) {
        const tokens=md.parse(source,{}).flatMap(t=>t.type==="inline"?t.children:[t]);
        globalThis.__mdRuntime.hrefs=tokens.filter(t=>t.type==="link_open").map(t=>t.attrGet("href"));
        globalThis.__mdRuntime.types=tokens.map(t=>t.type);
        return render(tokens);
      }
    `,
  },
});
const { Md } = await import("../src/components/md.tsx");
const { openMarkdownWebUrl } = await import("../src/components/MarkdownWebLinks.tsx");
const { useSessionListPosition } = await import("../src/components/experimental/useSessionListPosition.tsx");

function markdown(text: string) {
  host.reset();
  return host.render(Md as unknown as (props: Record<string, unknown>) => unknown, { children: text, style: {} });
}

test("real parser linkifies plain URLs; backticks and fenced commands dispatch just once with no clipboard detour", () => {
  const web = "https://pocket.example.com/review_(today)?view=chat#top";
  const other = "http://pocket.example.com/next";
  const command = `curl '${web}' && echo ${other}。`;
  assert.equal(splitWebText(command).map(part => part.text).join(""), command);
  const tree = markdown([web, "", "\x60" + web + "\x60", "", "~~~sh", command, web, "~~~"].join("\n"));
  assert.deepEqual(runtime.hrefs, [web]);
  const shortcuts = findNodes(tree, n => n.props.accessibilityRole === "link");
  assert.deepEqual(shortcuts.map(n => n.props.accessibilityLabel), [web, `打开链接 ${web}`, `打开链接 ${other}`]);
  for (const n of shortcuts) (n.props.onPress as () => void)();
  assert.deepEqual(runtime.opened, [web, web, other]);
  markdown("README.md 不应该变成网址，而 https://name@pocket.example.com 属于带身份的网址。");
  assert.deepEqual(runtime.hrefs, []);
  openMarkdownWebUrl(web, () => false);
  for (const denied of ["file:///workspace/demo", "javascript:alert(1)", "data:text/plain,hi", "https://", "https://a@pocket.example.com", "https://a\nb"]) {
    assert.equal(isQuickWebUrl(denied), false);
    openMarkdownWebUrl(denied);
  }
  assert.deepEqual(runtime.opened, [web, web, other]);
});

test("detached image/list fragments regain list tokens without rewriting nested or quoted code", () => {
  for (const marker of ["-", "*", "+", "1.", "1)"]) {
    for (const prefix of ["", "![图](image.png)\n\n"]) {
      markdown(`${prefix}    ${marker} 正文\n        - 子项\n    ${marker} 结论`);
      assert.ok(runtime.types.includes("list_item_open"));
      assert.ok(!runtime.types.includes("code_block"));
    }
  }
  markdown("![说明](image.png)\n    2. 继续\n    3. 结束");
  assert.ok(runtime.types.includes("ordered_list_open"));
  assert.equal(normalizeDetachedLists("~~~\n    - 代码\n~~~~\n![图](img)\n\n    - 正文"), "~~~\n    - 代码\n~~~~\n![图](img)\n\n- 正文");
  for (const raw of ["- 父项\n    - 子项", "~~~text\n    - 示例\n~~~", "    const demo = true;\n    - value", ">     - 引用"]) {
    assert.equal(normalizeDetachedLists(raw), raw);
  }
});

test("search cancellation waits for measured FlatList content, restores once, and user drag cancels stale restores", () => {
  host.reset();
  let list!: ReturnType<typeof useSessionListPosition>;
  const draw = (search: boolean) => {
    host.render(() => { list = useSessionListPosition(search, 2); return null; });
    host.flushEffects();
  };
  const moves: { offset: number; animated: boolean }[] = [];
  const scroll = (y: number) => list.handleScroll({ nativeEvent: { contentOffset: { y } } } as Parameters<typeof list.handleScroll>[0]);
  draw(false);
  const y = 240;
  scroll(y);
  draw(true);
  draw(false);
  assert.equal(moves.length, 0);
  list.onContentSizeChange(0, 0);
  list.flatListRef.current = { scrollToOffset: (pos: typeof moves[number]) => moves.push(pos) } as unknown as typeof list.flatListRef.current;
  list.onContentSizeChange(y, y * 2);
  list.onContentSizeChange(y, y * 3);
  assert.deepEqual(moves, [{ offset: y, animated: false }]);
  draw(true);
  draw(false);
  list.onScrollBeginDrag();
  list.onContentSizeChange(y, y * 4);
  assert.equal(moves.length, 1);

  // Content height can exceed the target while the final viewport still cannot reach it.
  draw(true);
  draw(false);
  const viewport = y * 2;
  list.onListLayout({ nativeEvent: { layout: { height: viewport } } } as Parameters<typeof list.onListLayout>[0]);
  list.onContentSizeChange(y, viewport);
  list.onContentSizeChange(y, viewport + y);
  list.onContentSizeChange(y, viewport + y * 2);
  assert.equal(moves.at(-1)!.offset, y);
  assert.equal(moves.length, 3);

  // Only list-relative Y from the outer last attention cell works; keep virtualizer callbacks.
  let forwarded = 0;
  const renderCell = list.CellRenderer as unknown as (props: Record<string, unknown>) => unknown;
  const cell = host.expandElement(renderCell({ index: 2, onLayout: () => forwarded++ }))[0] as RenderedNode;
  (cell.props.onLayout as (event: object) => void)({ nativeEvent: { layout: { y, height: y } } });
  assert.equal(forwarded, 1);
  scroll(y);
  draw(false);
  assert.equal(list.showQueuePill, false);
  scroll(y * 2);
  draw(false);
  assert.equal(list.showQueuePill, true);
});

test("a late native scroll from the first short layout cannot complete a second, reachable restore", () => {
  host.reset();
  let list!: ReturnType<typeof useSessionListPosition>;
  const draw = (search: boolean) => {
    host.render(() => { list = useSessionListPosition(search, 2); return null; });
    host.flushEffects();
  };
  const viewport = 10 * 64; // A screen of ten compact session rows.
  const target = viewport / 2;
  const clamped = target / 2;
  const fullHeight = 3 * viewport;
  const moves: number[] = [];
  const scroll = (y: number, height: number) => list.handleScroll({
    nativeEvent: { contentOffset: { y }, layoutMeasurement: { height: viewport }, contentSize: { height } },
  } as Parameters<typeof list.handleScroll>[0]);

  draw(false);
  scroll(target, fullHeight);
  draw(true);
  draw(false);
  list.flatListRef.current = {
    scrollToOffset: ({ offset }: { offset: number }) => moves.push(offset),
  } as unknown as typeof list.flatListRef.current;
  list.onListLayout({ nativeEvent: { layout: { height: viewport } } } as Parameters<typeof list.onListLayout>[0]);
  list.onContentSizeChange(0, viewport + clamped);
  list.onContentSizeChange(0, fullHeight);
  const issued = moves.length;
  // The first native event is still in flight when the JS content-size callback runs.
  scroll(clamped, viewport + clamped);
  list.onContentSizeChange(0, fullHeight + viewport);
  assert.ok(moves.length > issued, "replay the target after the premature native clamp");
  assert.ok(moves.every(y => y === target));
  scroll(target, fullHeight);
  const complete = moves.length;
  list.onContentSizeChange(0, fullHeight * 2);
  assert.equal(moves.length, complete, "once the native offset is confirmed, stop replaying");
});

test("quieted reminders and reclassified approvals invalidate the inbox without subscribing to streaming text", async () => {
  const { selectPendingAssistantActionListSig: signature } = await import("../src/lib/experimentalRenderSelectors.ts");
  const quiet = { ...failed, triageTier: 0 as const };
  assert.notEqual(signature([failed]), signature([quiet]));
  assert.deepEqual(sessionExtras([bound], [agent], [], [quiet]), []);
  const info = { ...failed, notice: { ...failed.notice!, verdict: undefined, triageTier: 1 as const } };
  assert.deepEqual(sessionExtras([bound], [agent], [], [info]), []);
  const urgent = { ...info, notice: { ...info.notice, urgent: true } };
  assert.notEqual(signature([info]), signature([urgent]));
  assert.deepEqual(sessionExtras([bound], [agent], [], [urgent]), [bound]);
  const action = { id: "review", kind: "send", state: "pending", summary: "确认", createdAt: failed.ts } as const;
  const approval = { ...failed, notice: undefined, action };
  assert.notEqual(signature([approval]), signature([{ ...approval, action: { ...action, agent: agent.key } }]));
  assert.equal(signature([failed]), signature([{ ...failed, text: "后续说明" }]));
});
