/**
 * Permanent P0 Regression & Compiled Light/Dark Component Render Suite:
 * 1. Mobile Markdown 12-column wide tables wrapped in horizontal `<ScrollView nestedScrollEnabled showsHorizontalScrollIndicator>`,
 *    content-estimated column minWidth/maxWidth (never collapsing into vertical 1-char stacks),
 *    distinct header surface & Light/Dark border parity, and `tabular-nums` on numeric cells.
 * 2. Pure `preventNumericDecimalWrap()` protecting `38.2%` / `78.7%` / `0.0%` / `1.2.3` in prose &
 *    `code_inline` display nodes while keeping fenced `fence`/`code_block` & copied text 100% raw.
 * 3. `MdTableBlock.tsx` purity guardrail: ZERO direct imports of `expo-system-ui`, `../theme/theme`, or `./pocket`.
 * 4. Mobile `session.ts` 30s model-switch timeout constant, read-only timeout reconciliation, and
 *    bounded jittered cold-start `session.events` auto-retry (0 overwrite when rows already exist).
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  findNodes,
  flattenStyle,
  installMobileTsxHooks,
  MOBILE_ROOT,
  nodePath,
  type RenderedNode,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_B17_MOBILE_MD_TABLE_HOST__";
const DARK_KEY = "__HP_B17_MOBILE_MD_TABLE_DARK__";
const COPIED_KEY = "__HP_B17_MOBILE_MD_TABLE_COPIED__";
const renderHost = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = renderHost;
(globalThis as Record<string, unknown>)[DARK_KEY] = false;
(globalThis as Record<string, unknown>)[COPIED_KEY] = [] as string[];

const mdDisplayPkgLink = nodePath.join(MOBILE_ROOT, "node_modules", "react-native-markdown-display", "package.json");

installMobileTsxHooks({
  namespace: "hp-b17-mobile-md-table",
  resolveOverride(specifier, context) {
    const parent = context?.parentURL ?? "";
    if (parent.includes("MdTableBlock.tsx") && (specifier === "expo-system-ui" || specifier === "../theme/theme" || specifier === "./pocket")) {
      throw new Error(`MdTableBlock.tsx must never directly import ${specifier}`);
    }
    if (specifier === "../theme/theme") {
      return { url: "virtual-hp-b17-mobile-md-table:theme-hook", shortCircuit: true };
    }
    if (specifier === "./MobileMermaidBlock") {
      return { url: "virtual-hp-b17-mobile-md-table:mermaid-stub", shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native": `
      import { createElement } from "react";
      export const Platform = { OS: "ios", constants: { interfaceIdiom: "phone" }, select: (m) => m.ios ?? m.default };
      export const StyleSheet = {
        create: (obj) => obj,
        flatten: (st) => {
          if (!st) return {};
          if (!Array.isArray(st)) return st;
          return Object.assign({}, ...st.filter(Boolean).map((x) => StyleSheet.flatten(x)));
        },
      };
      export function View(props) { return createElement("View", props, props?.children); }
      export function Text(props) { return createElement("Text", props, props?.children); }
      export function ScrollView(props) { return createElement("ScrollView", props, props?.children); }
      export function Pressable(props) { return createElement("Pressable", props, props?.children); }
      export function Image(props) { return createElement("Image", props); }
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "expo-clipboard": `
      export async function setStringAsync(text) {
        globalThis[${JSON.stringify(COPIED_KEY)}].push(text);
      }
    `,
    "expo-haptics": `
      export async function selectionAsync() {}
    `,
    "react-native-reanimated": `
      export const Easing = { bezier: () => (t) => t, linear: (t) => t, ease: (t) => t, inOut: (x) => x };
      export default {};
    `,
    "theme-hook": `
      import { makePalette } from ${JSON.stringify(new URL("../src/theme/tokens.ts", import.meta.url).href)};
      export function usePalette() {
        return makePalette(Boolean(globalThis[${JSON.stringify(DARK_KEY)}]));
      }
    `,
    "mermaid-stub": `
      import { createElement } from "react";
      export function MobileMermaidBlock(props) { return createElement("MobileMermaidBlock", props); }
    `,
    "react-native-markdown-display": `
      import { createElement } from "react";
      import { realpathSync } from "node:fs";
      import { createRequire } from "node:module";
      const req = createRequire(realpathSync(${JSON.stringify(mdDisplayPkgLink)}));
      export const MarkdownIt = req("markdown-it");
      export const styles = {
        body: {}, text: {}, textgroup: {}, paragraph: {},
        code_inline: { borderWidth: 1, borderColor: "#CCCCCC", padding: 10 },
        table: { borderWidth: 1, borderColor: "#000000" },
        thead: {}, tbody: {},
        tr: { borderBottomWidth: 1, borderColor: "#000000", flexDirection: "row" },
        th: { flex: 1, padding: 5 },
        td: { flex: 1, padding: 5 },
      };
      export function removeTextStyleProps(s) { return s; }
      export const renderRules = {
        body: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.body }, ch),
        paragraph: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.paragraph }, ch),
        textgroup: (n, ch, _p, s) => createElement("Text", { key: n.key, style: s.textgroup }, ch),
        text: (n, _ch, _p, s, inh) => createElement("Text", { key: n.key, style: [inh, s.text] }, n.content),
        strong: (n, ch, _p, s) => createElement("Text", { key: n.key, style: s.strong }, ch),
        em: (n, ch, _p, s) => createElement("Text", { key: n.key, style: s.em }, ch),
        code_inline: (n, _ch, _p, s, inh) => createElement("Text", { key: n.key, style: [inh, s.code_inline] }, n.content),
        fence: (n, _ch, _p, s) => createElement("Text", { key: n.key, style: s.fence }, n.content),
        code_block: (n, _ch, _p, s) => createElement("Text", { key: n.key, style: s.code_block }, n.content),
        blockquote: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.blockquote }, ch),
        bullet_list: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.bullet_list }, ch),
        ordered_list: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.ordered_list }, ch),
        list_item: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.list_item }, ch),
        table: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.table }, ch),
        thead: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.thead }, ch),
        tbody: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.tbody }, ch),
        tr: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.tr }, ch),
        th: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.th }, ch),
        td: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.td }, ch),
        link: (n, ch, _p, s) => createElement("Text", { key: n.key, style: s.link }, ch),
        softbreak: (n) => createElement("Text", { key: n.key }, "\\n"),
        hardbreak: (n) => createElement("Text", { key: n.key }, "\\n"),
        unknown: () => null,
      };
      function tokensToAst(tokens) {
        let seq = 0;
        const root = { key: "root", type: "body", children: [] };
        const stack = [root];
        for (const tok of tokens) {
          if (tok.nesting === 1) {
            const type = tok.type.replace(/_open$/, "");
            const parent = stack[stack.length - 1];
            const node = { key: "k" + (++seq), type, index: parent.children.length, content: tok.content || "", children: [], attributes: {} };
            parent.children.push(node);
            stack.push(node);
          } else if (tok.nesting === -1) {
            if (stack.length > 1) stack.pop();
          } else if (tok.type === "inline" && Array.isArray(tok.children)) {
            const parent = stack[stack.length - 1];
            const tg = { key: "k" + (++seq), type: "textgroup", index: parent.children.length, content: "", children: [] };
            const inlineStack = [tg];
            for (const ch of tok.children) {
              const cur = inlineStack[inlineStack.length - 1];
              if (ch.nesting === 1) {
                const n = { key: "k" + (++seq), type: ch.type.replace(/_open$/, ""), index: cur.children.length, content: ch.content || "", children: [], attributes: {} };
                cur.children.push(n);
                inlineStack.push(n);
              } else if (ch.nesting === -1) {
                if (inlineStack.length > 1) inlineStack.pop();
              } else {
                cur.children.push({ key: "k" + (++seq), type: ch.type, index: cur.children.length, content: ch.content || "", sourceInfo: ch.info, info: ch.info, children: [] });
              }
            }
            parent.children.push(tg);
          } else {
            const parent = stack[stack.length - 1];
            parent.children.push({ key: "k" + (++seq), type: tok.type, index: parent.children.length, content: tok.content || "", sourceInfo: tok.info, info: tok.info, children: [] });
          }
        }
        return root.children;
      }
      export class AstRenderer {
        constructor(rules, style) { this._rules = rules; this._style = style; }
        renderNode(node, parents) {
          const fn = this._rules[node.type] || this._rules.unknown;
          const nextParents = [node, ...parents];
          const ch = (node.children || []).map((c) => this.renderNode(c, nextParents));
          return fn(node, ch, parents, this._style, {});
        }
        render = (nodes) => this.renderNode({ key: "body", type: "body", children: nodes }, []);
      }
      export function parser(source, render, md) {
        return render(tokensToAst(md.parse(source, {})));
      }
    `,
    "./relay": `
      export class RelayError extends Error { constructor(code, message) { super(message); this.code = code; } }
      export const pairDevice = async () => ({});
      export const normalizeServer = (s) => s;
      export const revokeDevice = async () => {};
      export const startLink = () => {};
      export const stopLink = () => {};
    `,
    "./linkRestart": `export const pairingMustRestartLink = () => false;`,
    "./auth": `export const clearToken = async () => {}; export const loadToken = async () => null; export const saveToken = async () => {};`,
    "./mock": `export const isMockServer = () => false;`,
    "./store": `export const useSettings = { getState: () => ({ server: "", deviceId: "", set() {}, signOut() {} }) };`,
    "./mobileFilePreviewTelemetry": `export const createMobileFilePreviewTrace = () => ({}); export const formatMobilePreviewRouteBadge = () => "";`,
  },
});

const {
  computeTableColumnLayout,
  MD_TABLE_COL_MAX_WIDTH,
  MD_TABLE_COL_MIN_WIDTH,
  NUMERIC_WRAP_WORD_JOINER,
  preventNumericDecimalWrap,
} = (await import("../src/components/MdTableBlock.tsx")) as typeof import("../src/components/MdTableBlock.tsx");
const { Md } = (await import("../src/components/md.tsx")) as unknown as {
  Md: (props: { children: string; style: Record<string, object> }) => unknown;
};
const { makePalette } = (await import("../src/theme/tokens.ts")) as typeof import("../src/theme/tokens.ts");
const {
  AGENT_SET_MODEL_RPC_TIMEOUT_MS,
  computeMobileEventsRetryDelayMs,
  isMobileModelSwitchTimeoutError,
  MOBILE_COLD_START_EVENTS_RETRY_DELAYS_MS,
  MOBILE_COLD_START_EVENTS_RETRY_JITTER_MS,
  MODEL_SWITCH_TIMEOUT_PENDING_NOTICE,
  reconcileMobileModelSwitchAfterTimeout,
  shouldAutoRetryMobileColdStartEvents,
} = (await import("../src/lib/session.ts")) as typeof import("../src/lib/session.ts");

function buildTableStyles(dark: boolean) {
  const p = makePalette(dark);
  return {
    body: { color: p.ink },
    table: { borderColor: p.divider, backgroundColor: p.surface, borderRadius: 12 },
    thead: { backgroundColor: p.surface2 },
    tbody: { backgroundColor: p.surface },
    tr: { borderBottomColor: p.divider },
    th: { borderRightColor: p.lineSoft, color: p.ink },
    td: { borderRightColor: p.lineSoft, color: p.ink },
    code_inline: { color: p.accentText, backgroundColor: p.lineSoft },
  };
}

test("MdTableBlock.tsx loaded cleanly at runtime with zero expo-system-ui / theme / pocket imports", () => {
  assert.equal(typeof preventNumericDecimalWrap, "function");
  assert.equal(typeof computeTableColumnLayout, "function");
  assert.ok(MD_TABLE_COL_MIN_WIDTH >= 64);
  assert.ok(MD_TABLE_COL_MAX_WIDTH >= MD_TABLE_COL_MIN_WIDTH);
});

test("preventNumericDecimalWrap locks decimals & percentages cleanly while leaving URLs, paths, IPv4, versions, links, and shell inline code 100% raw", () => {
  const wj = NUMERIC_WRAP_WORD_JOINER;
  assert.equal(preventNumericDecimalWrap("命中率 38.2%，缓存 78.7%，错误 0.0%"), `命中率 38${wj}.${wj}2${wj}%，缓存 78${wj}.${wj}7${wj}%，错误 0${wj}.${wj}0${wj}%`);
  assert.equal(preventNumericDecimalWrap("版本 1.2.3 发布"), `版本 1${wj}.${wj}2${wj}.${wj}3 发布`);
  assert.equal(preventNumericDecimalWrap("foo.bar end. Next"), "foo.bar end. Next");
  // P1-1: URLs, file:// paths, slash paths, IPv4 addresses, and letter-prefixed versions MUST remain 100% raw (0 \u2060)!
  const rawSamples = [
    "https://pocket.example.com/v0.3.46/status?pct=38.2%",
    "file:///workspace/demo/release-v0.3.46.tar.gz",
    "apps/hostd/v1.2/config.json",
    "10.0.50.40:7311",
    "v0.3.46-beta.17",
  ];
  for (const sample of rawSamples) {
    assert.equal(preventNumericDecimalWrap(sample), sample, `must NOT inject Word Joiner into ${sample}`);
    assert.equal(preventNumericDecimalWrap(sample).includes(wj), false);
  }
  // Mixed sentence protects only standalone decimal/percentage while preserving URL/IP/version
  const mixed = preventNumericDecimalWrap("发布 v0.3.46 到 10.0.50.40 成功率 99.5% 详见 https://pocket.example.com/v0.3.46");
  assert.ok(mixed.includes("v0.3.46") && !mixed.includes(`v0${wj}.`));
  assert.ok(mixed.includes("10.0.50.40") && !mixed.includes(`10${wj}.`));
  assert.ok(mixed.includes("https://pocket.example.com/v0.3.46"));
  assert.ok(mixed.includes(`99${wj}.${wj}5${wj}%`));
  // Idempotent on already-protected strings
  const once = preventNumericDecimalWrap("38.2% 78.7% 0.0%");
  assert.equal(preventNumericDecimalWrap(once), once);

  // Compiled <Md>: inline shell/IP/version code AND markdown link labels stay 0 \u2060, while numeric inline code `38.2%` / `12.5ms` gets protected!
  (globalThis as Record<string, unknown>)[DARK_KEY] = false;
  renderHost.reset();
  const mdInlineAndLink = [
    "执行 `ssh root@10.0.50.40` 或 `git checkout v0.3.46`；指标 `38.2%` 与 `12.5ms`。",
    "查看 [发布 1.2.3 说明](https://pocket.example.com/v1.2.3) 与 [38.2% 报告](https://pocket.example.com/r)。",
  ].join("\n\n");
  const tree = renderHost.render(Md, { children: mdInlineAndLink, style: buildTableStyles(false) }) as RenderedNode[];
  const rendered = collectText(tree);
  assert.ok(rendered.includes("ssh root@10.0.50.40"), "shell/IP inline code must stay raw");
  assert.ok(rendered.includes("git checkout v0.3.46"), "version inline code must stay raw");
  assert.ok(rendered.includes("发布 1.2.3 说明"), "link text with version must stay raw");
  assert.ok(rendered.includes("38.2% 报告"), "link text with decimal% must stay raw");
  assert.ok(rendered.includes(`38${wj}.${wj}2${wj}%`), "numeric inline code 38.2% must stay protected");
  assert.ok(rendered.includes(`12${wj}.${wj}5ms`), "numeric inline code 12.5ms must stay protected");
});

test("Compiled <Md> renders 12-column wide table with horizontal ScrollView, non-crushed widths, Light/Dark parity, tabular-nums, and raw fenced code", () => {
  const twelveColMarkdown = [
    "缓存命中率 `38.2%`，总进度 78.7%，失败率 0.0%。",
    "",
    "| 服务模块 | 环境 | QPS | 命中率 | 错误率 | P50延迟 | P95延迟 | P99延迟 | 内存占用 | CPU占比 | 重试次数 | 状态说明 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    "| 网关路由核心 | 生产 | 1,240 | 38.2% | 0.0% | 12.5ms | 28.4ms | 45.1ms | 256MB | 18.4% | 0 | 运行稳定正常 |",
    "| 对话事件同步 | 生产 | 890 | 78.7% | 0.0% | 9.2ms | 19.0ms | 34.8ms | 192MB | 14.2% | 2 | 延迟表现优秀 |",
    "",
    "```ts",
    "export const RATIO = 38.2;",
    "export const PCT = '78.7% / 0.0%';",
    "```",
  ].join("\n");

  const headerBgByTheme: Record<string, unknown> = {};
  const borderByTheme: Record<string, unknown> = {};

  for (const [themeLabel, isDark] of [["light", false], ["dark", true]] as const) {
    (globalThis as Record<string, unknown>)[DARK_KEY] = isDark;
    (globalThis as Record<string, unknown>)[COPIED_KEY] = [];
    renderHost.reset();

    const tree = renderHost.render(Md, {
      children: twelveColMarkdown,
      style: buildTableStyles(isDark),
    }) as RenderedNode[];

    // 1. Horizontal ScrollView wrapping the 12-column table
    const scrollNodes = findNodes(tree, (n) => n.tag === "ScrollView" && n.props?.testID === "md-table-scroll");
    assert.equal(scrollNodes.length, 1, `${themeLabel}: table must be wrapped in horizontal ScrollView`);
    assert.equal(scrollNodes[0]!.props?.horizontal, true);
    assert.equal(scrollNodes[0]!.props?.nestedScrollEnabled, true);
    assert.equal(scrollNodes[0]!.props?.showsHorizontalScrollIndicator, true);

    const container = findNodes(tree, (n) => n.props?.testID === "md-table-container")[0];
    assert.ok(container, `${themeLabel}: table container must render`);
    const containerStyle = flattenStyle(container.props?.style);
    assert.ok(
      typeof containerStyle.width === "number" && containerStyle.width >= 12 * MD_TABLE_COL_MIN_WIDTH,
      `${themeLabel}: 12-column table width (${String(containerStyle.width)}) must prevent 1-char vertical collapse`,
    );
    assert.equal(containerStyle.alignSelf, "flex-start");
    assert.equal(scrollNodes[0]!.props?.contentContainerStyle, undefined, `${themeLabel}: ScrollView must not set flexGrow: 1 hollow cavity`);
    borderByTheme[themeLabel] = containerStyle.borderColor;

    // 2. Distinct header surface background
    const headNode = findNodes(tree, (n) => n.props?.testID === "md-table-head")[0];
    assert.ok(headNode);
    const headStyle = flattenStyle(headNode.props?.style);
    headerBgByTheme[themeLabel] = headStyle.backgroundColor;
    assert.notEqual(headStyle.backgroundColor, containerStyle.backgroundColor, `${themeLabel}: thead bg must be distinct from tbody`);

    // 3. Every one of the 12 header cells has sane minWidth/maxWidth & zero flex:1 squeeze
    for (let col = 0; col < 12; col += 1) {
      const th = findNodes(tree, (n) => n.props?.testID === `md-table-th-${col}`)[0];
      assert.ok(th, `${themeLabel}: missing header col ${col}`);
      const thStyle = flattenStyle(th.props?.style);
      assert.ok(typeof thStyle.minWidth === "number" && thStyle.minWidth >= MD_TABLE_COL_MIN_WIDTH);
      assert.ok(typeof thStyle.maxWidth === "number" && thStyle.maxWidth <= MD_TABLE_COL_MAX_WIDTH);
      assert.equal(thStyle.flexShrink, 0);
    }

    // 4. Numeric body cells apply tabular-nums & decimal Word Joiner protection
    const pctCell = findNodes(tree, (n) => n.props?.testID === "md-table-td-3")[0];
    assert.ok(pctCell, `${themeLabel}: missing numeric percentage cell`);
    const pctTexts = findNodes([pctCell], (n) => n.tag === "Text");
    const hasTabular = pctTexts.some((t) => {
      const fv = flattenStyle(t.props?.style).fontVariant;
      return Array.isArray(fv) && fv.includes("tabular-nums");
    });
    assert.equal(hasTabular, true, `${themeLabel}: numeric table cells must enable fontVariant: ["tabular-nums"]`);
    assert.ok(collectText([pctCell]).includes(`38${NUMERIC_WRAP_WORD_JOINER}.${NUMERIC_WRAP_WORD_JOINER}2${NUMERIC_WRAP_WORD_JOINER}%`));

    // 5. Prose and inline code protect 38.2% / 78.7% / 0.0%, while fenced code & copied text have ZERO \u2060!
    const allRenderedText = collectText(tree);
    assert.ok(allRenderedText.includes(`78${NUMERIC_WRAP_WORD_JOINER}.${NUMERIC_WRAP_WORD_JOINER}7${NUMERIC_WRAP_WORD_JOINER}%`));
    assert.ok(allRenderedText.includes(`0${NUMERIC_WRAP_WORD_JOINER}.${NUMERIC_WRAP_WORD_JOINER}0${NUMERIC_WRAP_WORD_JOINER}%`));

    const copyBtn = findNodes(tree, (n) => n.tag === "Pressable" && collectText([n]).includes("复制"))[0];
    assert.ok(copyBtn, `${themeLabel}: CodeFenceBlock copy button must render`);
    (copyBtn.props?.onPress as () => void)();
    const copied = (globalThis as Record<string, unknown>)[COPIED_KEY] as string[];
    assert.equal(copied.length, 1);
    assert.equal(copied[0], "export const RATIO = 38.2;\nexport const PCT = '78.7% / 0.0%';");
    assert.equal(copied[0]!.includes(NUMERIC_WRAP_WORD_JOINER), false, "fenced code copy payload must have 0 Word Joiner pollution");
  }

  assert.notEqual(headerBgByTheme.light, headerBgByTheme.dark, "Light & Dark table headers must bind distinct theme tokens");
  assert.notEqual(borderByTheme.light, borderByTheme.dark, "Light & Dark table borders must bind distinct theme tokens");
  assert.equal(computeTableColumnLayout(undefined).totalWidth, 0);

  // P1-2: Narrow 2-column table hugs its exact column total width (zero flexGrow: 1 empty right cavity)
  (globalThis as Record<string, unknown>)[DARK_KEY] = false;
  renderHost.reset();
  const narrowMd = ["| 指标 | 值 |", "| --- | --- |", "| CPU | 12.4% |", "| 内存 | 64MB |"].join("\n");
  const narrowTree = renderHost.render(Md, { children: narrowMd, style: buildTableStyles(false) }) as RenderedNode[];
  const narrowScroll = findNodes(narrowTree, (n) => n.tag === "ScrollView" && n.props?.testID === "md-table-scroll")[0];
  const narrowContainer = findNodes(narrowTree, (n) => n.props?.testID === "md-table-container")[0];
  const th0 = findNodes(narrowTree, (n) => n.props?.testID === "md-table-th-0")[0];
  const th1 = findNodes(narrowTree, (n) => n.props?.testID === "md-table-th-1")[0];
  assert.ok(narrowScroll && narrowContainer && th0 && th1);
  assert.equal(narrowScroll.props?.contentContainerStyle, undefined);
  const w0 = flattenStyle(th0.props?.style).width as number;
  const w1 = flattenStyle(th1.props?.style).width as number;
  const narrowBoxStyle = flattenStyle(narrowContainer.props?.style);
  assert.equal(narrowBoxStyle.width, w0 + w1, "narrow 2-col table container width must equal exact column sum");
  assert.equal(narrowBoxStyle.alignSelf, "flex-start");
});

test("Mobile session.ts exports 30s model-switch timeout, read-only timeout reconciliation, and bounded jittered cold-start auto-retry", async () => {
  assert.equal(AGENT_SET_MODEL_RPC_TIMEOUT_MS, 30_000);
  assert.equal(MODEL_SWITCH_TIMEOUT_PENDING_NOTICE, "切换指令已发出，正在核对终端状态");
  assert.equal(isMobileModelSwitchTimeoutError({ code: "timeout", message: "timed out" }), true);
  assert.equal(isMobileModelSwitchTimeoutError(new Error("请求超时")), true);
  assert.equal(isMobileModelSwitchTimeoutError({ code: "unsupported", message: "unsupported" }), false);

  const confirmed = await reconcileMobileModelSwitchAfterTimeout({
    requested: { modelId: "gemini-4-neon-xhigh", thinkingLevel: "xhigh" },
    fetchModels: async () => ({ currentModel: "gemini-4-neon-xhigh", currentThinking: "xhigh" }),
  });
  assert.equal(confirmed.outcome, "confirmed");

  // P2-2: Base model + thinkingLevel reconciles cleanly against folded suffixed observed model
  const foldedConfirmed = await reconcileMobileModelSwitchAfterTimeout({
    requested: { modelId: "gemini-4-neon", thinkingLevel: "xhigh" },
    fetchModels: async () => ({ currentModel: "gemini-4-neon-xhigh" }),
  });
  assert.equal(foldedConfirmed.outcome, "confirmed");

  const pending = await reconcileMobileModelSwitchAfterTimeout({
    requested: { modelId: "gemini-4-neon-xhigh", thinkingLevel: "xhigh" },
    fetchModels: async () => ({ currentModel: "gemini-4-neon-high", currentThinking: "high" }),
  });
  assert.equal(pending.outcome, "pending");
  assert.equal(pending.notice, MODEL_SWITCH_TIMEOUT_PENDING_NOTICE);

  // Cold-start bounded jittered retry: retries transient timeout when 0 rows exist, NEVER when rows already exist or cooldown active.
  assert.equal(shouldAutoRetryMobileColdStartEvents(0, new Error("request timed out"), false), true);
  assert.equal(shouldAutoRetryMobileColdStartEvents(MOBILE_COLD_START_EVENTS_RETRY_DELAYS_MS.length, new Error("request timed out"), false), false);
  assert.equal(shouldAutoRetryMobileColdStartEvents(0, new Error("request timed out"), true), false);
  assert.equal(shouldAutoRetryMobileColdStartEvents(0, new Error("uniflo events cooldown (2 failures)"), false), false);

  const d0 = computeMobileEventsRetryDelayMs(0, () => 0.5);
  assert.equal(d0, MOBILE_COLD_START_EVENTS_RETRY_DELAYS_MS[0] + Math.floor(0.5 * MOBILE_COLD_START_EVENTS_RETRY_JITTER_MS));
});
