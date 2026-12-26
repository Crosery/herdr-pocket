/**
 * Permanent deterministic regression suite for v0.3.47-beta.1 Phase 3.5 (Track P3.5-D Desktop):
 * 1. `PluginSetupCard` DTO invariants (`role === "assistant"`, `requiresSealedSecret === (action === "sealed_secret")`),
 *    `readPluginSetupCard`, `isSamePluginSetupCard`, and `assistantStore` (`applyAssistantState` / `upsertAssistantItem`)
 *    preservation & update propagation.
 * 2. Real compiled interactive rendering of `AssistantPluginSetupCard` against a real ephemeral HTTP server:
 *    - ZERO automatic network side effects on mount/render across all 4 actions
 *    - `action === "sealed_secret"`: isolated `type="password"` (`autoComplete="new-password"`) box submitting directly
 *      to `/v1/assistant/plugins/:id/config`, immediate input wipe, zero plaintext DOM echo, zero chat send
 *    - `action === "review"`: current-viewer `/setup/prepare` on click -> `inherit_assistant` pre-checked vs
 *      `enable_plugin`/`live_probe` unchecked by default, guidance-only steps excluded -> `/setup/apply` strict allowlist
 *      + HTTP 409 conflict prompting regeneration (never silent retry)
 *    - `action === "local_runtime"` & `"open_details"`: manual `/setup/diagnose` + official `pluginId` details navigation
 *      (`openSettingsFrame("plugins", "plugins")`)
 * 3. `SdkPluginCenterSection` + extracted `SdkPluginCardView` regression: gallery/master-detail/catalog rendering with
 *    zero `.pk-badge` inside gallery cards.
 * 4. Brand purity, zero emojis, zero native OS controls, and zero raw `/v1/assistant/` in rendered HTML.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import type net from "node:net";
import { describe, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { AssistantItem } from "@herdr-pocket/protocol";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) return { url: `virtual-xterm:${specifier}`, shortCircuit: true };
    if (specifier === "@radix-ui/react-portal") return { url: "virtual-radix-portal:", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-xterm:")) {
      return { format: "module", source: "export class Terminal {} export default {};", shortCircuit: true };
    }
    if (url === "virtual-radix-portal:") {
      return {
        format: "module",
        source: "export const Portal = ({ children }) => children; export const Root = Portal; export default { Portal, Root };",
        shortCircuit: true,
      };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", source: "export default '';", shortCircuit: true };
    }
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const {
  AssistantPluginSetupCard,
  formatPluginSetupVerificationBadge,
  isSamePluginSetupCard,
  readPluginSetupCard,
} = await import("../src/components/AssistantPluginSetupCard.tsx");
const { SdkPluginCenterSection } = await import("../src/components/SdkPluginCenterSection.tsx");
const {
  DEFAULT_ASSISTANT_PLUGINS,
  applyAssistantState,
  assistantStore,
  normalizeAssistantItemSetupCard,
  resetAssistantThreadFences,
  upsertAssistantItem,
} = await import("../src/lib/assistant.ts");
const { settingsStore } = await import("../src/lib/store.ts");
const { closeSettingsFrame, shellStore } = await import("../src/shell/shellStore.ts");

type PluginSetupCard = import("../src/lib/assistant.ts").PluginSetupCard;

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const FORBIDDEN_WORDING_RE = /连接器|定时与连接|工具箱|配置|茶话会|社交账号|茶友|茶桌/u;
const VISIBLE_NATIVE_SELECT_RE = /<select(?![^>]*\baria-hidden="true")[^>]*>/i;
const NATIVE_INPUT_CONTROL_RE = /<input\b[^>]*type=["'](?:checkbox|radio|range|color|date)["']/i;

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

interface ReactDispatcherLike {
  useState<S>(init: S | (() => S)): [S, (next: S | ((prev: S) => S)) => void];
  useReducer<S, A>(reducer: (s: S, a: A) => S, init: S, initAction?: (arg: S) => S): [S, (a: A) => void];
  useRef<T>(init: T): { current: T };
  useMemo<T>(factory: () => T, deps?: readonly unknown[]): T;
  useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T;
  useEffect(fn: () => void | (() => void), deps?: readonly unknown[]): void;
  useLayoutEffect(fn: () => void | (() => void), deps?: readonly unknown[]): void;
  useContext<T>(ctx: { _currentValue: T }): T;
  useId(): string;
  useSyncExternalStore<T>(subscribe: (cb: () => void) => () => void, getSnapshot: () => T): T;
  useTransition(): [boolean, (fn: () => void) => void];
  useDeferredValue<T>(v: T): T;
  useDebugValue(): void;
  useImperativeHandle(): void;
  useInsertionEffect(): void;
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function findReactElement(
  node: unknown,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean,
): React.ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findReactElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (React.isValidElement(node)) {
    const el = node as React.ReactElement<Record<string, unknown>>;
    if (predicate(el)) return el;
    const props = el.props ?? {};
    if (props.children) {
      const hit = findReactElement(props.children, predicate);
      if (hit) return hit;
    }
  }
  return null;
}

function unwrapMemoComponent<P>(Comp: unknown): (props: P) => React.ReactNode {
  if (typeof Comp === "function") return Comp as (props: P) => React.ReactNode;
  if (Comp && typeof Comp === "object" && "type" in Comp && typeof (Comp as { type: unknown }).type === "function") {
    return (Comp as { type: (props: P) => React.ReactNode }).type;
  }
  throw new Error("Expected function or memo React component");
}

function mountStatefulComponent<P>(Comp: unknown, initialProps: P) {
  const renderFn = unwrapMemoComponent<P>(Comp);
  const internals = (React as unknown as {
    __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
  }).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const hooks: unknown[] = [];
  const cleanups = new Map<number, () => void>();
  let currentProps = initialProps;
  let tree: React.ReactNode = null;
  let idSeq = 0;

  const render = (nextProps: P = currentProps) => {
    currentProps = nextProps;
    let cursor = 0;
    const pendingEffects: Array<{ idx: number; fn: () => void | (() => void) }> = [];
    const dispatcher: ReactDispatcherLike = {
      useState(init) {
        const idx = cursor++;
        if (idx >= hooks.length) hooks.push(typeof init === "function" ? (init as () => unknown)() : init);
        const setState = (next: unknown) => {
          hooks[idx] = typeof next === "function" ? (next as (p: unknown) => unknown)(hooks[idx]) : next;
        };
        return [hooks[idx] as never, setState as never];
      },
      useReducer(reducer, init, initAction) {
        const idx = cursor++;
        if (idx >= hooks.length) hooks.push(initAction ? initAction(init) : init);
        const dispatch = (action: never) => {
          hooks[idx] = reducer(hooks[idx] as never, action);
        };
        return [hooks[idx] as never, dispatch];
      },
      useRef(init) {
        const idx = cursor++;
        if (idx >= hooks.length) hooks.push({ current: init });
        return hooks[idx] as { current: never };
      },
      useMemo(factory, deps) {
        const idx = cursor++;
        const prev = hooks[idx] as { value: unknown; deps?: readonly unknown[] } | undefined;
        if (!prev || depsChanged(prev.deps, deps)) {
          const value = factory();
          hooks[idx] = { value, deps };
          return value;
        }
        return prev.value as never;
      },
      useCallback(fn, deps) {
        return dispatcher.useMemo(() => fn, deps);
      },
      useEffect(fn, deps) {
        const idx = cursor++;
        const prev = hooks[idx] as { deps?: readonly unknown[] } | undefined;
        if (!prev || depsChanged(prev.deps, deps)) {
          hooks[idx] = { deps };
          pendingEffects.push({ idx, fn });
        }
      },
      useLayoutEffect(fn, deps) {
        dispatcher.useEffect(fn, deps);
      },
      useContext(ctx) {
        return ctx._currentValue;
      },
      useId() {
        const idx = cursor++;
        if (idx >= hooks.length) hooks.push(`:r${++idSeq}:`);
        return hooks[idx] as string;
      },
      useSyncExternalStore(_subscribe, getSnapshot) {
        cursor++;
        return getSnapshot();
      },
      useTransition() {
        cursor++;
        return [false, (fn) => fn()];
      },
      useDeferredValue(v) {
        cursor++;
        return v;
      },
      useDebugValue() {},
      useImperativeHandle() {},
      useInsertionEffect() {},
    };

    const prevH = internals.H;
    internals.H = dispatcher;
    try {
      tree = renderFn(currentProps);
    } finally {
      internals.H = prevH;
    }
    for (const eff of pendingEffects) {
      cleanups.get(eff.idx)?.();
      const res = eff.fn();
      if (typeof res === "function") cleanups.set(eff.idx, res);
      else cleanups.delete(eff.idx);
    }
    return tree;
  };

  const unmount = () => {
    for (const fn of cleanups.values()) fn();
    cleanups.clear();
  };

  render(initialProps);
  return {
    getTree: () => tree,
    render,
    rerender: () => render(currentProps),
    html: () => renderToStaticMarkup(React.createElement(ToastProvider, null, tree as React.ReactElement)),
    find: (pred: (el: React.ReactElement<Record<string, unknown>>) => boolean) => findReactElement(tree, pred),
    unmount,
  };
}

interface RecordedRequest {
  method: string;
  url: string;
  body: unknown;
}

async function startPluginSetupServer(
  handler: (req: RecordedRequest, res: http.ServerResponse) => void,
): Promise<{ baseUrl: string; requests: RecordedRequest[]; close: () => Promise<void> }> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: unknown = null;
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      const rec: RecordedRequest = { method: req.method ?? "GET", url: req.url ?? "/", body };
      requests.push(rec);
      handler(rec, res);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as net.AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

type CardOverrides = Omit<Partial<PluginSetupCard>, "action" | "requiresSealedSecret"> & {
  action?: PluginSetupCard["action"];
};

function makeCard(overrides: CardOverrides = {}): PluginSetupCard {
  const action = overrides.action ?? "review";
  const base = {
    kind: "plugin_setup" as const,
    pluginId: overrides.pluginId ?? (action === "local_runtime" ? "computer-use" : "image-gen"),
    title: overrides.title ?? "AI 生图扩展设置",
    summary: overrides.summary ?? "可复用小羊当前模型，查看步骤后即可完成启用。",
    mayIncurCost: overrides.mayIncurCost ?? false,
    verificationLevel: overrides.verificationLevel ?? "unverified",
    goal: overrides.goal ?? "configure_and_enable",
  };
  return action === "sealed_secret"
    ? { ...base, action: "sealed_secret", requiresSealedSecret: true }
    : { ...base, action, requiresSealedSecret: false };
}

describe("v0.3.47-beta.1 Phase 3.5 Track D (Desktop): PluginSetupCard & SdkPluginCenterSection", () => {
  test("1. DTO invariants, equality, and desktop assistantStore preservation/updates", () => {
    const sealedCard = makeCard({ action: "sealed_secret", mayIncurCost: true });
    const reviewCard = makeCard({ action: "review" });

    const assistantItem = {
      id: "asst-card-1",
      ts: 1_796_400_000_000,
      role: "assistant",
      text: "可以点击下方卡片完成设置。",
      setupCard: sealedCard,
    } as AssistantItem & { setupCard?: PluginSetupCard };

    assert.deepEqual(readPluginSetupCard(assistantItem), sealedCard);
    assert.equal(isSamePluginSetupCard(sealedCard, { ...sealedCard }), true);
    assert.equal(isSamePluginSetupCard(sealedCard, { ...sealedCard, verificationLevel: "live_verified" }), false);

    // Non-assistant messages must NEVER expose setupCard
    const userWithCard = { ...assistantItem, id: "user-card-1", role: "user" as const };
    assert.equal(readPluginSetupCard(userWithCard), undefined);
    const normalizedUser = normalizeAssistantItemSetupCard(userWithCard) as AssistantItem & { setupCard?: unknown };
    assert.equal("setupCard" in normalizedUser, false);

    // Violated requiresSealedSecret invariant or extra payload keys (e.g. planId) are strictly rejected & stripped
    const badSealed: { role?: unknown; setupCard?: unknown } = {
      role: "assistant",
      setupCard: { ...sealedCard, requiresSealedSecret: false },
    };
    assert.equal(readPluginSetupCard(badSealed), undefined);
    const badReview: { role?: unknown; setupCard?: unknown } = {
      role: "assistant",
      setupCard: { ...reviewCard, requiresSealedSecret: true },
    };
    assert.equal(readPluginSetupCard(badReview), undefined);
    const extraKeyItem = {
      ...assistantItem,
      setupCard: { ...reviewCard, planId: "untrusted-plan" },
    } as unknown as AssistantItem;
    assert.equal(readPluginSetupCard(extraKeyItem), undefined);
    assert.equal("setupCard" in normalizeAssistantItemSetupCard(extraKeyItem), false);

    // Store preservation across applyAssistantState & live update via upsertAssistantItem
    const prevServer = settingsStore.get().server;
    settingsStore.set({ server: "https://pocket.example.com" });
    try {
      resetAssistantThreadFences("reset-clear");
      applyAssistantState({
        items: [assistantItem, userWithCard],
        busy: false,
        ready: true,
        voice: false,
        reminders: [],
      });
      const stored = assistantStore.get().items;
      assert.equal(stored.length, 2);
      assert.deepEqual(readPluginSetupCard(stored.find((x) => x.id === "asst-card-1")), sealedCard);
      assert.equal(readPluginSetupCard(stored.find((x) => x.id === "user-card-1")), undefined);

      const updatedCard = makeCard({ action: "open_details", verificationLevel: "live_verified" });
      upsertAssistantItem({ ...assistantItem, setupCard: updatedCard } as AssistantItem);
      const afterUpsert = assistantStore.get().items.find((x) => x.id === "asst-card-1");
      assert.deepEqual(readPluginSetupCard(afterUpsert), updatedCard);
    } finally {
      resetAssistantThreadFences("reset-clear");
      settingsStore.set({ server: prevServer });
    }
  });

  test("2. Zero automatic network side effects on mount/render across all 4 actions", async () => {
    const srv = await startPluginSetupServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const prevServer = settingsStore.get().server;
    settingsStore.set({ server: srv.baseUrl });
    try {
      const actions: PluginSetupCard["action"][] = ["sealed_secret", "review", "local_runtime", "open_details"];
      for (const action of actions) {
        const card = makeCard({
          action,
          mayIncurCost: action === "sealed_secret",
          verificationLevel: action === "local_runtime" ? "local_ready" : "unverified",
        });
        const mounted = mountStatefulComponent(AssistantPluginSetupCard, { card, serverConnected: true });
        await new Promise((r) => setTimeout(r, 30));
        const html = mounted.html();
        assert.equal(srv.requests.length, 0, `action=${action} must NEVER trigger HTTP calls on mount`);
        assert.equal(EMOJI_RE.test(html), false, `action=${action} must have zero emojis`);
        assert.equal(FORBIDDEN_WORDING_RE.test(html), false, `action=${action} must have zero forbidden words`);
        assert.equal(VISIBLE_NATIVE_SELECT_RE.test(html), false);
        assert.equal(NATIVE_INPUT_CONTROL_RE.test(html), false);
        assert.equal(html.includes("/v1/assistant/"), false, "no raw /v1/assistant/ in rendered HTML");
        mounted.unmount();
      }
    } finally {
      settingsStore.set({ server: prevServer });
      await srv.close();
    }
  });

  test("3. sealed_secret flow saves via /config, wipes input, never echoes plaintext or posts to chat", async () => {
    const secretSentinel = "hp-sealed-token-demo-987654";
    const srv = await startPluginSetupServer((req, res) => {
      if (req.url === "/v1/assistant/plugins/image-gen/config") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            config: { values: {}, secrets: { apiKey: { set: true, hint: "7654" } } },
            health: { ok: true, state: "ready", message: "参数已保存", verificationLevel: "static_config" },
          }),
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
    const prevServer = settingsStore.get().server;
    settingsStore.set({ server: srv.baseUrl });
    try {
      const card = makeCard({
        pluginId: "image-gen",
        action: "sealed_secret",
        mayIncurCost: true,
        verificationLevel: "unverified",
      });
      const mounted = mountStatefulComponent(AssistantPluginSetupCard, { card, serverConnected: true });
      assert.equal(srv.requests.length, 0);
      assert.match(mounted.html(), /可能产生模型调用费用/);
      assert.match(mounted.html(), /尚未验证/);

      // Click to open isolated password field
      const openBtn = mounted.find((el) => el.props["data-testid"] === "assistant-plugin-setup-open-secret-btn");
      assert.ok(openBtn, "expected open secret button");
      (openBtn.props.onClick as () => void)();
      mounted.rerender();

      const secretInput = mounted.find((el) => el.props["data-testid"] === "assistant-plugin-setup-secret-input");
      assert.ok(secretInput, "expected isolated password input");
      assert.equal(secretInput.props.type, "password");
      assert.equal(secretInput.props.autoComplete, "new-password");

      (secretInput.props.onChange as (e: { target: { value: string } }) => void)({
        target: { value: secretSentinel },
      });
      mounted.rerender();

      const form = mounted.find((el) => el.props["data-testid"] === "assistant-plugin-setup-secret-box");
      assert.ok(form, "expected secret form");
      (form.props.onSubmit as (e: { preventDefault(): void }) => void)({ preventDefault() {} });
      await waitUntil(() => {
        mounted.rerender();
        return Boolean(mounted.find((el) => el.props["data-testid"] === "assistant-plugin-setup-secret-saved"));
      }, "sealed secret save completion");

      assert.equal(srv.requests.length, 1);
      assert.equal(srv.requests[0]!.url, "/v1/assistant/plugins/image-gen/config");
      assert.deepEqual(srv.requests[0]!.body, { secrets: { apiKey: secretSentinel } });
      assert.equal(
        srv.requests.some((r) => r.url.includes("/messages")),
        false,
        "must never send secrets into assistant chat messages",
      );

      const postHtml = mounted.html();
      assert.equal(postHtml.includes(secretSentinel), false, "plaintext secret must NEVER appear in DOM");
      assert.match(postHtml, /已密封保存/);
      assert.match(postHtml, /参数已填 · 未联网验证/);
      assert.equal(postHtml.includes("已联网验证"), false, "saving secret alone must never claim live_verified");
      mounted.unmount();
    } finally {
      settingsStore.set({ server: prevServer });
      await srv.close();
    }
  });

  test("4. review flow executes current-viewer /setup/prepare -> explicit checkboxes -> /setup/apply & 409 conflict", async () => {
    let applyMode: "ok" | "conflict" = "ok";
    const srv = await startPluginSetupServer((req, res) => {
      if (req.url === "/v1/assistant/plugins/image-gen/setup/prepare") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            planId: "plan_img_01",
            planRev: 2,
            expiresAt: Date.now() + 60_000,
            canAutoApply: true,
            diagnosis: {
              pluginId: "image-gen",
              readiness: "needs_config",
              verificationLevel: "static_config",
              checkedAt: Date.now(),
              enabled: false,
              configSource: "assistant",
              missingRequired: [],
              optionalEnhancements: [],
              canReuseAssistant: true,
              needsHumanSecret: false,
              needsLocalRuntime: false,
              summary: "可复用小羊当前主模型并启用扩展",
            },
            steps: [
              { id: "step-inherit", kind: "inherit_assistant", title: "复用小羊当前模型", safeAuto: true, requiresHuman: false },
              { id: "step-enable", kind: "enable_plugin", title: "启用 AI 生图扩展", safeAuto: false, requiresHuman: true },
              { id: "step-probe", kind: "live_probe", title: "执行联网探测", safeAuto: false, requiresHuman: true, mayIncurCost: true },
              { id: "step-guidance", kind: "local_runtime", title: "本地运行时说明（仅引导）", safeAuto: false, requiresHuman: true },
            ],
          }),
        );
        return;
      }
      if (req.url === "/v1/assistant/plugins/image-gen/setup/apply") {
        if (applyMode === "conflict") {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "plan_conflict", message: "设置方案已过期，请重新生成" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            changed: true,
            pluginId: "image-gen",
            enabled: true,
            appliedStepIds: ["step-inherit", "step-enable"],
            summary: "已完成设置并联网验证通过",
            diagnosis: {
              pluginId: "image-gen",
              readiness: "ready",
              verificationLevel: "live_verified",
              checkedAt: Date.now(),
              enabled: true,
              configSource: "assistant",
              missingRequired: [],
              optionalEnhancements: [],
              canReuseAssistant: true,
              needsHumanSecret: false,
              needsLocalRuntime: false,
              summary: "扩展已启用并完成联网验证",
            },
          }),
        );
        return;
      }
      if (req.url === "/v1/assistant/settings") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ confirm: "never", plugins: { herdr: true, uniflo: true } }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
    const prevServer = settingsStore.get().server;
    settingsStore.set({ server: srv.baseUrl });
    try {
      const card = makeCard({ action: "review", goal: "configure_and_enable", verificationLevel: "unverified" });
      const mounted = mountStatefulComponent(AssistantPluginSetupCard, { card, serverConnected: true });
      assert.equal(srv.requests.length, 0);

      // Click prepare
      const prepBtn = mounted.find((el) => el.props["data-testid"] === "assistant-plugin-setup-prepare-btn");
      assert.ok(prepBtn);
      (prepBtn.props.onClick as () => void)();
      await waitUntil(() => {
        mounted.rerender();
        return Boolean(mounted.find((el) => el.props["data-testid"] === "assistant-plugin-setup-plan"));
      }, "prepare plan rendered");

      assert.equal(srv.requests.length, 1);
      assert.equal(srv.requests[0]!.url, "/v1/assistant/plugins/image-gen/setup/prepare");
      assert.deepEqual(srv.requests[0]!.body, { goal: "configure_and_enable" });

      // Verify default checkbox states: inherit=checked, enable=unchecked, probe=unchecked, guidance=no checkbox
      const inheritRow = mounted.find((el) => el.props["data-testid"] === "assistant-plugin-setup-step-step-inherit");
      const enableRow = mounted.find((el) => el.props["data-testid"] === "assistant-plugin-setup-step-step-enable");
      const probeRow = mounted.find((el) => el.props["data-testid"] === "assistant-plugin-setup-step-step-probe");
      const guidanceRow = mounted.find((el) => el.props["data-testid"] === "assistant-plugin-setup-step-step-guidance");
      assert.ok(inheritRow && enableRow && probeRow && guidanceRow);

      const inheritCb = findReactElement(inheritRow, (el) => el.props.ariaLabel === "复用小羊当前模型");
      const enableCb = findReactElement(enableRow, (el) => el.props.ariaLabel === "启用 AI 生图扩展");
      const probeCb = findReactElement(probeRow, (el) => el.props.ariaLabel === "执行联网探测");
      const guidanceCb = findReactElement(guidanceRow, (el) => typeof el.props.onCheckedChange === "function");
      assert.equal(inheritCb?.props.checked, true);
      assert.equal(enableCb?.props.checked, false);
      assert.equal(probeCb?.props.checked, false);
      assert.equal(guidanceCb, null, "guidance-only step must not have a confirm checkbox");

      // Check enable_plugin independently, then apply
      (enableCb!.props.onCheckedChange as (v: boolean) => void)(true);
      mounted.rerender();

      const applyBtn = mounted.find((el) => el.props["data-testid"] === "assistant-plugin-setup-apply-btn");
      assert.ok(applyBtn);
      (applyBtn.props.onClick as () => void)();
      await waitUntil(() => {
        mounted.rerender();
        return Boolean(mounted.find((el) => el.props["data-testid"] === "assistant-plugin-setup-apply-summary"));
      }, "apply summary rendered");

      const applyReq = srv.requests.find((r) => r.url === "/v1/assistant/plugins/image-gen/setup/apply");
      assert.ok(applyReq, "expected /setup/apply request");
      const applyBody = applyReq.body as Record<string, unknown>;
      assert.deepEqual(Object.keys(applyBody).sort(), ["confirmStepIds", "planId", "planRev", "requestId"]);
      assert.equal(applyBody.planId, "plan_img_01");
      assert.equal(applyBody.planRev, 2);
      assert.deepEqual(applyBody.confirmStepIds, ["step-inherit", "step-enable"]);

      const afterApplyHtml = mounted.html();
      assert.match(afterApplyHtml, /已完成设置并联网验证通过/);
      assert.match(afterApplyHtml, /已联网验证/);

      // Conflict 409 path: must show regenerate banner and never silently retry
      applyMode = "conflict";
      const reqCountBefore = srv.requests.length;
      (applyBtn.props.onClick as () => void)();
      await waitUntil(() => {
        mounted.rerender();
        return Boolean(mounted.find((el) => el.props["data-testid"] === "assistant-plugin-setup-expired-banner"));
      }, "conflict banner rendered");

      assert.equal(
        srv.requests.slice(reqCountBefore).filter((r) => r.url.endsWith("/setup/apply")).length,
        1,
        "409 conflict must NOT silently retry",
      );
      assert.ok(mounted.find((el) => el.props["data-testid"] === "assistant-plugin-setup-expired-banner"));
      assert.ok(mounted.find((el) => el.props["data-testid"] === "assistant-plugin-setup-regenerate-btn"));
      mounted.unmount();
    } finally {
      settingsStore.set({ server: prevServer });
      await srv.close();
    }
  });

  test("5. local_runtime & open_details manual diagnose + official pluginId details navigation", async () => {
    const srv = await startPluginSetupServer((req, res) => {
      if (req.url === "/v1/assistant/plugins/computer-use/setup/diagnose") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            pluginId: "computer-use",
            readiness: "ready",
            verificationLevel: "local_ready",
            checkedAt: Date.now(),
            enabled: true,
            configSource: "local_runtime",
            missingRequired: [],
            optionalEnhancements: [],
            canReuseAssistant: false,
            needsHumanSecret: false,
            needsLocalRuntime: false,
            summary: "本机运行时检测正常，可立即使用",
          }),
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
    const prevServer = settingsStore.get().server;
    settingsStore.set({ server: srv.baseUrl });
    closeSettingsFrame();
    try {
      assert.deepEqual(formatPluginSetupVerificationBadge("live_verified"), { label: "已联网验证", tone: "mint" });
      assert.deepEqual(formatPluginSetupVerificationBadge("local_ready"), { label: "本地可用", tone: "sky" });
      assert.deepEqual(formatPluginSetupVerificationBadge("static_config"), { label: "参数已填 · 未联网验证", tone: "neutral" });
      assert.deepEqual(formatPluginSetupVerificationBadge("unverified"), { label: "尚未验证", tone: "neutral" });

      const openedPluginIds: string[] = [];
      const card = makeCard({
        pluginId: "computer-use",
        title: "桌面操控运行时检查",
        summary: "请检查本机运行时状态或在扩展详情中查看安装步骤。",
        action: "local_runtime",
        verificationLevel: "unverified",
      });
      const mounted = mountStatefulComponent(AssistantPluginSetupCard, {
        card,
        serverConnected: true,
        onOpenDetails: (id) => openedPluginIds.push(id),
      });
      assert.equal(srv.requests.length, 0);

      const diagBtn = mounted.find((el) => el.props["data-testid"] === "assistant-plugin-setup-diagnose-btn");
      assert.ok(diagBtn);
      (diagBtn.props.onClick as () => void)();
      await waitUntil(() => {
        mounted.rerender();
        return Boolean(mounted.find((el) => el.props["data-testid"] === "assistant-plugin-setup-diagnosis"));
      }, "diagnosis rendered");

      assert.equal(srv.requests.length, 1);
      assert.equal(srv.requests[0]!.url, "/v1/assistant/plugins/computer-use/setup/diagnose");
      assert.deepEqual(srv.requests[0]!.body, {});
      const html = mounted.html();
      assert.match(html, /本机运行时检测正常，可立即使用/);
      assert.match(html, /本地可用/);

      const detailsBtn = mounted.find((el) => el.props["data-testid"] === "assistant-plugin-setup-open-details-btn");
      assert.ok(detailsBtn);
      (detailsBtn.props.onClick as () => void)();
      assert.deepEqual(openedPluginIds, ["computer-use"]);
      mounted.unmount();

      // Default navigation without onOpenDetails opens SettingsFrame -> plugins/plugins
      const defaultMounted = mountStatefulComponent(AssistantPluginSetupCard, {
        card: makeCard({ action: "open_details", pluginId: "image-gen", verificationLevel: "local_ready" }),
        serverConnected: true,
      });
      const defaultBtn = defaultMounted.find((el) => el.props["data-testid"] === "assistant-plugin-setup-open-details-btn");
      assert.ok(defaultBtn);
      (defaultBtn.props.onClick as () => void)();
      assert.equal(shellStore.get().settings, "plugins");
      assert.equal(shellStore.get().settingsSubTab, "plugins");
      defaultMounted.unmount();
    } finally {
      closeSettingsFrame();
      settingsStore.set({ server: prevServer });
      await srv.close();
    }
  });

  test("6. SdkPluginCenterSection + SdkPluginCardView extraction renders gallery/master-detail/catalog with 0 .pk-badge in cards", () => {
    const layouts: Array<"gallery" | "master-detail" | "catalog"> = ["gallery", "master-detail", "catalog"];
    for (const layout of layouts) {
      const html = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(SdkPluginCenterSection, {
            plugins: { ...DEFAULT_ASSISTANT_PLUGINS, "image-gen": true },
            serverConnected: false,
            savingKey: null,
            queryWords: [],
            layout,
            onTogglePlugin: () => {},
          }),
        ),
      );
      assert.match(html, /sdk-plugin-card-image-gen/);
      assert.match(html, /sdk-plugin-params-btn-image-gen/);
      assert.equal(EMOJI_RE.test(html), false, `layout=${layout} must have zero emojis`);
      assert.equal(FORBIDDEN_WORDING_RE.test(html), false, `layout=${layout} must have zero forbidden wording`);
      if (layout === "gallery") {
        assert.equal(html.includes("pk-badge"), false, "gallery cards must keep 0 .pk-badge");
      }
    }
  });
});
