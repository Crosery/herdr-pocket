import assert from "node:assert/strict";
import { test } from "node:test";
import { logStore } from "../src/lib/log.ts";
import {
  deriveShellPageContext,
  getCurrentPageContext,
  normalizePagePath,
  popL3Surface,
  pushL3Surface,
  resetPageTelemetryForTest,
  setPageContext,
  setPageTelemetryClockForTest,
  subscribeDesktopShellPageTelemetry,
} from "../src/lib/pageTelemetry.ts";
import { installGlobalActionTelemetry, recordControlChange } from "../src/lib/actionTelemetry.ts";
import { shellStore, type ShellState } from "../src/shell/shellStore.ts";

function makeSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function makeBaseShell(overrides: Partial<ShellState> = {}): ShellState {
  return {
    tabs: [],
    active: null,
    selectedSpace: null,
    activeBySpace: {},
    navHistoryBySpace: {},
    peekReturnByTab: {},
    panel: null,
    panelBySpace: {},
    panelWidth: 368,
    subagentAside: null,
    settings: null,
    settingsSubTab: null,
    palette: false,
    peek: null,
    browserHubOpen: false,
    recoveryOpen: false,
    ...overrides,
  };
}

test("normalizePagePath builds L1/L2/L3 paths and redacts secrets, URLs, home paths, and long bombs", () => {
  assert.equal(normalizePagePath("work"), "work");
  assert.equal(normalizePagePath("work", "agent:chat"), "work/agent:chat");
  assert.equal(
    normalizePagePath("work", "agent:chat", "modal:导入其他浏览器 Cookie"),
    "work/agent:chat/modal:导入其他浏览器 Cookie",
  );
  assert.equal(normalizePagePath("work", undefined, "modal:快速跳转"), "work/modal:快速跳转");
  assert.equal(normalizePagePath("   "), "unknown");

  // Slashes inside a single segment never create > 3 path levels
  const withSlash = normalizePagePath("work", "agent:chat", "modal:恢复中断 / 历史会话");
  assert.equal(withSlash.split("/").length, 3);
  assert.ok(withSlash.includes("恢复中断·历史会话"));

  // Adversarial secrets & local paths
  const dirty = normalizePagePath(
    "work",
    "file",
    "modal:/Users/alice/secret https://user:pass@pocket.example.com/p/ABCD1234?token=hp_secretToken99999&key=sk-test-secret1234567890 MEOW-4821 Bearer topSecretValue9999",
  );
  assert.equal(dirty.includes("alice"), false);
  assert.equal(dirty.includes("pass@"), false);
  assert.equal(dirty.includes("hp_secretToken99999"), false);
  assert.equal(dirty.includes("sk-test-secret1234567890"), false);
  assert.equal(dirty.includes("MEOW-4821"), false);
  assert.equal(dirty.includes("topSecretValue9999"), false);
  assert.equal(dirty.includes("ABCD1234"), false);

  // Memory-bomb long segments stay strictly bounded
  const bomb = normalizePagePath("a".repeat(5000), "b".repeat(5000), "c".repeat(5000));
  const segs = bomb.split("/");
  assert.equal(segs.length, 3);
  assert.ok(segs[0]!.length <= 32);
  assert.ok(segs[1]!.length <= 48);
  assert.ok(segs[2]!.length <= 64);
});

test("setPageContext deduplicates, tracks exact dwellMs & prevPagePath, and shields core fields from meta", () => {
  resetPageTelemetryForTest();
  let now = 10_000;
  setPageTelemetryClockForTest(() => now);
  const startLen = logStore.get().entries.length;

  try {
    // Before first enter, getCurrentPageContext returns safe fallback without mutating state
    const initial = getCurrentPageContext();
    assert.deepEqual(initial, { l1: "unknown", pagePath: "unknown" });
    initial.l1 = "mutated";
    assert.equal(getCurrentPageContext().l1, "unknown");

    // First enter emits ONLY page.enter (no spurious page.leave)
    setPageContext({
      l1: "work",
      l2: "agent:chat",
      meta: { splitCount: 1, pagePath: "hijack", l1: "evil", apiKey: "sk-test-fake9876543210" },
    });
    let added = logStore.get().entries.slice(startLen).filter((e) => e.scope === "ui.page");
    assert.equal(added.length, 1);
    assert.equal(added[0]!.msg, "page.enter");
    assert.equal(added[0]!.data?.l1, "work");
    assert.equal(added[0]!.data?.l2, "agent:chat");
    assert.equal(added[0]!.data?.pagePath, "work/agent:chat");
    assert.equal(added[0]!.data?.prevPagePath, undefined);
    assert.equal(added[0]!.data?.splitCount, 1);
    assert.equal(added[0]!.data?.apiKey, "***");

    // Identical consecutive pagePath deduplicates cleanly
    now += 500;
    setPageContext({ l1: "work", l2: "agent:chat", meta: { splitCount: 2 } });
    added = logStore.get().entries.slice(startLen).filter((e) => e.scope === "ui.page");
    assert.equal(added.length, 1);

    // Transition to settings emits page.leave (dwellMs = 1250) + page.enter (prevPagePath)
    now += 750;
    setPageContext({ l1: "settings", l2: "settings:machines" });
    added = logStore.get().entries.slice(startLen).filter((e) => e.scope === "ui.page");
    assert.equal(added.length, 3);
    assert.equal(added[1]!.msg, "page.leave");
    assert.equal(added[1]!.data?.pagePath, "work/agent:chat");
    assert.equal(added[1]!.data?.dwellMs, 1250);
    assert.equal(added[2]!.msg, "page.enter");
    assert.equal(added[2]!.data?.pagePath, "settings/settings:machines");
    assert.equal(added[2]!.data?.prevPagePath, "work/agent:chat");
  } finally {
    resetPageTelemetryForTest();
  }
});

test("pushL3Surface / popL3Surface handle nested modals, out-of-order close, base L3 restore, and stack-bomb cap", () => {
  resetPageTelemetryForTest();
  let now = 50_000;
  setPageTelemetryClockForTest(() => now);
  const startLen = logStore.get().entries.length;

  try {
    setPageContext({ l1: "settings", l2: "settings:plugins", l3: "subtab:themes" });
    assert.equal(getCurrentPageContext().pagePath, "settings/settings:plugins/subtab:themes");

    now += 400;
    pushL3Surface("modal:导入其他浏览器 Cookie");
    assert.equal(getCurrentPageContext().pagePath, "settings/settings:plugins/modal:导入其他浏览器 Cookie");

    now += 600;
    pushL3Surface("modal:确认覆盖");
    assert.equal(getCurrentPageContext().pagePath, "settings/settings:plugins/modal:确认覆盖");

    // Out-of-order pop of underlying modal leaves top active with zero extra transition
    const beforeOutOfOrder = logStore.get().entries.length;
    popL3Surface("modal:导入其他浏览器 Cookie");
    assert.equal(getCurrentPageContext().pagePath, "settings/settings:plugins/modal:确认覆盖");
    assert.equal(logStore.get().entries.length, beforeOutOfOrder);

    // Popping top restores underlying base L3 ("subtab:themes") with exact dwellMs = 350
    now += 350;
    popL3Surface("modal:确认覆盖");
    assert.equal(getCurrentPageContext().pagePath, "settings/settings:plugins/subtab:themes");

    const pageLogs = logStore.get().entries.slice(startLen).filter((e) => e.scope === "ui.page");
    const lastLeave = pageLogs.filter((e) => e.msg === "page.leave").at(-1);
    assert.equal(lastLeave?.data?.pagePath, "settings/settings:plugins/modal:确认覆盖");
    assert.equal(lastLeave?.data?.dwellMs, 350);

    // Popping non-existent surface is a safe no-op
    popL3Surface("modal:does-not-exist");
    assert.equal(getCurrentPageContext().pagePath, "settings/settings:plugins/subtab:themes");

    // Memory-bound stress: push 2,000 surfaces without popping; only last 16 remain
    for (let i = 0; i < 2_000; i += 1) {
      now += 1;
      pushL3Surface(`modal:burst-${i}`);
    }
    assert.equal(getCurrentPageContext().l3, "modal:burst-1999");
    for (let i = 1999; i >= 1984; i -= 1) {
      popL3Surface(`modal:burst-${i}`);
    }
    assert.equal(getCurrentPageContext().pagePath, "settings/settings:plugins/subtab:themes");
  } finally {
    resetPageTelemetryForTest();
  }
});

test("deriveShellPageContext & subscribeDesktopShellPageTelemetry cover all L1/L2/L3 desktop surfaces", () => {
  resetPageTelemetryForTest();
  const prevShell = shellStore.get();

  try {
    assert.equal(
      normalizePagePath(
        deriveShellPageContext(makeBaseShell(), {}).l1,
        deriveShellPageContext(makeBaseShell(), {}).l2,
        deriveShellPageContext(makeBaseShell(), {}).l3,
      ),
      "work/empty",
    );

    const chatCtx = deriveShellPageContext(
      makeBaseShell({
        tabs: [{ id: "t1", kind: "agent", agentKey: "h1/hc:1", mode: "chat" }],
        active: "t1",
      }),
      {},
    );
    assert.equal(normalizePagePath(chatCtx.l1, chatCtx.l2, chatCtx.l3), "work/agent:chat");

    const termCtx = deriveShellPageContext(
      makeBaseShell({
        tabs: [{ id: "t1", kind: "agent", agentKey: "h1/hc:1", mode: "term" }],
        active: "t1",
        panel: "subagent",
      }),
      {},
    );
    assert.equal(normalizePagePath(termCtx.l1, termCtx.l2, termCtx.l3), "work/agent:term/aside:subagent");

    const splitWebAiCtx = deriveShellPageContext(
      makeBaseShell({
        tabs: [
          {
            id: "t-split",
            kind: "agent",
            agentKey: "h1/hc:1",
            split: {
              focusedPaneId: "p2",
              root: {
                type: "branch",
                id: "b1",
                axis: "row",
                weight: 1,
                children: [
                  { type: "leaf", id: "p1", weight: 1, content: { kind: "agent", agentKey: "h1/hc:1", mode: "chat" } },
                  {
                    type: "leaf",
                    id: "p2",
                    weight: 1,
                    content: { kind: "ai-browser", hostId: "h1", spaceId: "s1", title: "AI Browser" },
                  },
                ],
              },
            },
          },
        ],
        active: "t-split",
      }),
      {},
    );
    assert.equal(normalizePagePath(splitWebAiCtx.l1, splitWebAiCtx.l2, splitWebAiCtx.l3), "work/web:ai");
    assert.equal(splitWebAiCtx.meta?.splitCount, 2);

    const webNativeCtx = deriveShellPageContext(
      makeBaseShell({
        tabs: [{ id: "tw", kind: "web", url: "https://pocket.example.com", title: "Web" }],
        active: "tw",
      }),
      {},
    );
    assert.equal(normalizePagePath(webNativeCtx.l1, webNativeCtx.l2, webNativeCtx.l3), "work/web:native");

    const fileCtx = deriveShellPageContext(
      makeBaseShell({
        tabs: [{ id: "tf", kind: "file", agentKey: "h1/hc:1", path: "README.md", title: "README.md" }],
        active: "tf",
      }),
      {},
    );
    assert.equal(normalizePagePath(fileCtx.l1, fileCtx.l2, fileCtx.l3), "work/file");

    const gitCtx = deriveShellPageContext(
      makeBaseShell({
        tabs: [{ id: "td", kind: "diff", deviceId: "h1", cwd: "/tmp", path: "a.ts", staged: false, title: "a.ts" }],
        active: "td",
      }),
      {},
    );
    assert.equal(normalizePagePath(gitCtx.l1, gitCtx.l2, gitCtx.l3), "work/git");

    const assistantPanelCtx = deriveShellPageContext(makeBaseShell({ panel: "assistant" }), {});
    assert.equal(
      normalizePagePath(assistantPanelCtx.l1, assistantPanelCtx.l2, assistantPanelCtx.l3),
      "assistant/assistant:chat",
    );

    const hubCtx = deriveShellPageContext(makeBaseShell({ browserHubOpen: true }), {});
    assert.equal(normalizePagePath(hubCtx.l1, hubCtx.l2, hubCtx.l3), "browserHub/spaces");

    const settingsCtx = deriveShellPageContext(
      makeBaseShell({ settings: "plugins", settingsSubTab: "themes" }),
      {},
    );
    assert.equal(
      normalizePagePath(settingsCtx.l1, settingsCtx.l2, settingsCtx.l3),
      "settings/settings:plugins/subtab:themes",
    );

    // Live subscription reacts automatically to shellStore updates
    const unsub = subscribeDesktopShellPageTelemetry();
    try {
      shellStore.set({ ...makeBaseShell({ settings: "machines" }) });
      assert.equal(getCurrentPageContext().pagePath, "settings/settings:machines");

      shellStore.set({ ...makeBaseShell({ browserHubOpen: true }) });
      assert.equal(getCurrentPageContext().pagePath, "browserHub/spaces");

      shellStore.set({ ...makeBaseShell({ palette: "command" }) });
      assert.equal(getCurrentPageContext().pagePath, "work/empty/palette:command");
    } finally {
      unsub();
    }
  } finally {
    shellStore.set(prevShell);
    resetPageTelemetryForTest();
  }
});

test("installGlobalActionTelemetry enriches click/change/submit/ime/drop/error with pagePath and blocks password/text leaks", () => {
  resetPageTelemetryForTest();

  // Lightweight deterministic DOM harness for Node
  class FakeElement {
    tagName: string;
    id = "";
    textContent = "";
    isContentEditable = false;
    attrs = new Map<string, string>();
    classList = { contains: (_c: string) => false };
    scrollWidth = 100;
    clientWidth = 100;
    checked = false;
    value = "";
    selectedIndex = 0;
    options: Array<{ label?: string; textContent?: string }> = [];
    selectedOptions: Array<{ label?: string; textContent?: string }> = [];
    parent: FakeElement | null = null;

    constructor(tag: string, attrs: Record<string, string> = {}) {
      this.tagName = tag.toUpperCase();
      for (const [k, v] of Object.entries(attrs)) {
        if (k === "id") this.id = v;
        else this.attrs.set(k, v);
      }
    }
    getAttribute(name: string): string | null {
      if (name === "id") return this.id || null;
      return this.attrs.get(name) ?? null;
    }
    closest(selector: string): FakeElement | null {
      const parts = selector.split(",").map((s) => s.trim());
      let cur: FakeElement | null = this;
      while (cur) {
        const tag = cur.tagName.toLowerCase();
        const role = cur.getAttribute("role");
        for (const p of parts) {
          if (p === tag) return cur;
          if (p === `[role='${role}']` || p === `[role="${role}"]`) return cur;
          if (p === "[data-sensitive='true']" && cur.getAttribute("data-sensitive") === "true") return cur;
        }
        cur = cur.parent;
      }
      return null;
    }
  }
  class FakeHTMLElement extends FakeElement {}

  const docListeners = new Map<string, Set<(ev: unknown) => void>>();
  const winListeners = new Map<string, Set<(ev: unknown) => void>>();
  const addTo = (map: Map<string, Set<(ev: unknown) => void>>, type: string, fn: (ev: unknown) => void) => {
    let set = map.get(type);
    if (!set) {
      set = new Set();
      map.set(type, set);
    }
    set.add(fn);
  };
  const removeFrom = (map: Map<string, Set<(ev: unknown) => void>>, type: string, fn: (ev: unknown) => void) => {
    map.get(type)?.delete(fn);
  };
  const emitDoc = (type: string, ev: unknown) => {
    for (const fn of docListeners.get(type) ?? []) fn(ev);
  };
  const emitWin = (type: string, ev: unknown) => {
    for (const fn of winListeners.get(type) ?? []) fn(ev);
  };

  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const prevDocument = g.document;
  const prevElement = g.Element;
  const prevHTMLElement = g.HTMLElement;

  g.Element = FakeElement;
  g.HTMLElement = FakeHTMLElement;
  g.document = {
    visibilityState: "hidden",
    addEventListener: (t: string, fn: (ev: unknown) => void) => addTo(docListeners, t, fn),
    removeEventListener: (t: string, fn: (ev: unknown) => void) => removeFrom(docListeners, t, fn),
  };
  g.window = {
    addEventListener: (t: string, fn: (ev: unknown) => void) => addTo(winListeners, t, fn),
    removeEventListener: (t: string, fn: (ev: unknown) => void) => removeFrom(winListeners, t, fn),
  };

  const dispose = installGlobalActionTelemetry();
  try {
    setPageContext({ l1: "settings", l2: "settings:browser" });
    pushL3Surface("modal:导入其他浏览器 Cookie");
    const expectedPath = "settings/settings:browser/modal:导入其他浏览器 Cookie";
    const lastIdBefore = logStore.get().entries.at(-1)?.id ?? 0;

    // 1. Click
    const btn = new FakeHTMLElement("button", { "aria-label": "立即导入" });
    emitDoc("click", { target: btn });

    // 2. Safe change controls: checkbox, radio, range, select, role=switch, role=combobox (non-input)
    const cb = new FakeHTMLElement("input", { type: "checkbox", "aria-label": "自动同步" });
    cb.checked = true;
    emitDoc("change", { target: cb });

    const range = new FakeHTMLElement("input", { type: "range", "aria-label": "字号" });
    range.value = "1.25";
    emitDoc("change", { target: range });

    const sel = new FakeHTMLElement("select", { "aria-label": "默认浏览器" });
    sel.options = [{ label: "Chrome" }, { label: "Safari" }];
    sel.selectedIndex = 1;
    sel.selectedOptions = [sel.options[1]!];
    emitDoc("change", { target: sel });

    const sw = new FakeHTMLElement("button", { role: "switch", "aria-label": "暗色模式", "aria-checked": "true" });
    emitDoc("change", { target: sw });

    const combo = new FakeHTMLElement("button", { role: "combobox", "aria-label": "主题" });
    combo.textContent = "Sakura Light";
    emitDoc("change", { target: combo });

    // 3. SENSITIVE change controls MUST BE IGNORED COMPLETELY
    const pwd = new FakeHTMLElement("input", { type: "password", name: "api_key" });
    pwd.value = "SUPER_SECRET_PASSWORD_999";
    emitDoc("change", { target: pwd });

    const textInput = new FakeHTMLElement("input", { type: "text", "aria-label": "消息" });
    textInput.value = "PRIVATE_CHAT_MESSAGE_TEXT";
    emitDoc("change", { target: textInput });

    const searchCombo = new FakeHTMLElement("input", { type: "text", role: "combobox", "aria-label": "搜索" });
    searchCombo.value = "PRIVATE_CMDK_QUERY_SECRET";
    emitDoc("change", { target: searchCombo });

    const ta = new FakeHTMLElement("textarea", { "aria-label": "输入" });
    ta.value = "PRIVATE_TEXTAREA_BODY";
    emitDoc("change", { target: ta });

    // 4. Form submit (only safe form label, zero field values)
    const form = new FakeHTMLElement("form", { "aria-label": "连接中转服务器", id: "relay-form" });
    emitDoc("submit", { target: form });

    // 5. IME commit + overflow
    const imeTarget = new FakeHTMLElement("textarea");
    imeTarget.scrollWidth = 300;
    imeTarget.clientWidth = 200;
    emitDoc("compositionstart", {});
    emitDoc("compositionend", { target: imeTarget, data: "你好世界" });

    // 6. Drop
    emitDoc("drop", { dataTransfer: { files: [{}, {}], types: ["Files"] } });

    // 7. Window error & unhandledrejection
    emitWin("error", { message: "boom error", filename: "/Users/alice/app.js", lineno: 42 });
    emitWin("unhandledrejection", { reason: new Error("promise exploded") });

    // 8. Pocket primitive helper
    recordControlChange({ control: "combobox", label: "模型", option: "Claude Sonnet" });

    const entries = logStore.get().entries.filter((e) => e.id > lastIdBefore);
    const dumped = JSON.stringify(entries);

    // Zero private input values leaked
    assert.equal(dumped.includes("SUPER_SECRET_PASSWORD_999"), false);
    assert.equal(dumped.includes("PRIVATE_CHAT_MESSAGE_TEXT"), false);
    assert.equal(dumped.includes("PRIVATE_CMDK_QUERY_SECRET"), false);
    assert.equal(dumped.includes("PRIVATE_TEXTAREA_BODY"), false);
    assert.equal(dumped.includes("alice"), false);

    // Verify every telemetry scope exists and carries L1/L2/L3 + pagePath
    for (const scope of ["ui.click", "ui.change", "ui.submit", "ui.ime", "ui.drop", "app.error"]) {
      const matches = entries.filter((e) => e.scope === scope);
      assert.ok(matches.length >= 1, `expected entries for scope ${scope}`);
      for (const entry of matches) {
        assert.equal(entry.data?.l1, "settings", `${scope} missing l1`);
        assert.equal(entry.data?.l2, "settings:browser", `${scope} missing l2`);
        assert.equal(entry.data?.l3, "modal:导入其他浏览器 Cookie", `${scope} missing l3`);
        assert.equal(entry.data?.pagePath, expectedPath, `${scope} missing pagePath`);
      }
    }

    // Specific ui.change checks
    const changes = entries.filter((e) => e.scope === "ui.change");
    assert.equal(changes.length, 6, "5 safe DOM change events + 1 recordControlChange (0 text/password)");
    assert.equal(changes.find((e) => e.msg === "checkbox: 自动同步")?.data?.checked, true);
    assert.equal(changes.find((e) => e.msg === "range: 字号")?.data?.value, 1.25);
    assert.equal(changes.find((e) => e.msg === "select: 默认浏览器")?.data?.option, "Safari");
    assert.equal(changes.find((e) => e.msg === "switch: 暗色模式")?.data?.checked, true);
    assert.equal(changes.find((e) => e.msg === "combobox: 主题")?.data?.option, "Sakura Light");
    assert.equal(changes.find((e) => e.msg === "combobox: 模型")?.data?.option, "Claude Sonnet");

    // Cleanup removes all listeners
    dispose();
    const lastIdAfterDispose = logStore.get().entries.at(-1)?.id ?? 0;
    emitDoc("click", { target: btn });
    emitDoc("change", { target: cb });
    emitDoc("submit", { target: form });
    assert.equal(logStore.get().entries.filter((e) => e.id > lastIdAfterDispose).length, 0);
  } finally {
    dispose();
    g.window = prevWindow;
    g.document = prevDocument;
    g.Element = prevElement;
    g.HTMLElement = prevHTMLElement;
    resetPageTelemetryForTest();
  }
});

test("chaos fuzz: 2,000 random desktop L1/L2/L3 transitions preserve exact leave/enter invariants and zero leaks", () => {
  resetPageTelemetryForTest();
  let now = 1_000;
  setPageTelemetryClockForTest(() => now);
  const rng = makeSeededRng(0xdecafbad);

  const l1s = ["work", "assistant", "settings", "browserHub", "onboarding"];
  const l2s = ["agent:chat", "agent:term", "web:native", "web:ai", "file", "git", "settings:machines", "settings:plugins"];
  const overlays = ["modal:扫码连接手机", "modal:导入 Cookie", "popover:attention", "peek:chat", "palette:command"];

  const capturedPageLogs: Array<{ msg: string; data?: Record<string, unknown> }> = [];
  let seenId = logStore.get().entries.at(-1)?.id ?? 0;
  const unsubLog = logStore.subscribe(() => {
    for (const e of logStore.get().entries) {
      if (e.id > seenId) {
        seenId = e.id;
        if (e.scope === "ui.page") capturedPageLogs.push({ msg: e.msg, data: e.data });
      }
    }
  });
  try {
    for (let step = 0; step < 2_000; step += 1) {
      now += Math.floor(rng() * 500);
      const op = rng();
      if (op < 0.45) {
        setPageContext({
          l1: l1s[Math.floor(rng() * l1s.length)]!,
          l2: l2s[Math.floor(rng() * l2s.length)]!,
        });
      } else if (op < 0.72) {
        pushL3Surface(overlays[Math.floor(rng() * overlays.length)]!);
      } else {
        popL3Surface(overlays[Math.floor(rng() * overlays.length)]!);
      }
      const cur = getCurrentPageContext();
      assert.ok(cur.l1.length > 0);
      assert.ok(cur.pagePath.length > 0);
      assert.ok(cur.pagePath.split("/").length <= 3);
    }

    assert.ok(capturedPageLogs.length > 500, `expected >500 page transition logs, got ${capturedPageLogs.length}`);
    // Every page.leave must have non-negative finite dwellMs and match the previous page.enter pagePath
    let lastEnteredPath: string | null = null;
    for (const entry of capturedPageLogs) {
      if (entry.msg === "page.leave") {
        assert.equal(entry.data?.pagePath, lastEnteredPath);
        assert.equal(typeof entry.data?.dwellMs, "number");
        assert.ok((entry.data?.dwellMs as number) >= 0);
      } else if (entry.msg === "page.enter") {
        if (lastEnteredPath !== null) {
          assert.equal(entry.data?.prevPagePath, lastEnteredPath);
        }
        assert.notEqual(entry.data?.pagePath, lastEnteredPath, "must never emit duplicate consecutive enter");
        lastEnteredPath = String(entry.data?.pagePath);
      }
    }
  } finally {
    unsubLog();
    resetPageTelemetryForTest();
  }
});
