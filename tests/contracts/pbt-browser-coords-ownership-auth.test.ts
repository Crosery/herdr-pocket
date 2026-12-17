import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AiBrowserEngine } from "../../apps/hostd/src/aiBrowserEngine.ts";
import {
  PALETTE_SEARCH_MAX_CONCURRENT,
  runPaletteSearch,
} from "../../apps/hostd/src/paletteSearch.ts";
import {
  DEFAULT_PLUGINS,
  executePluginTool,
  isOwnerExplicitBrowserDelegation,
  isOwnerPostHandoffCompletion,
} from "../../apps/relay/src/assistant/plugins.ts";
import { assertAsyncProperty, assertProperty, gen } from "../_pbt.ts";

function makeBrowserTestFixture(opts: { viewportW: number; viewportH: number; authGate?: string | null }) {
  const engine = new AiBrowserEngine({ onLog() {} });
  let clickCount = 0;
  let lastMoved: { x: number; y: number } | null = null;
  let liveAuthGate: string | null = opts.authGate ?? null;

  const sess = {
    url: "https://app.example.test/stage",
    title: "PBT Stage",
    viewportW: opts.viewportW,
    viewportH: opts.viewportH,
    closed: false,
    async evalJson(expr: string) {
      if (expr.includes(".detectAuthGate()")) return liveAuthGate;
      if (expr.includes(".locateForAction(")) {
        if (liveAuthGate) return { found: true, handoff: liveAuthGate, url: this.url, title: this.title };
        return { found: true, x: 50, y: 50, viewportW: this.viewportW, viewportH: this.viewportH, tag: "button", label: "OK", url: this.url, title: this.title };
      }
      return { ok: true };
    },
    async navigateTo(u: string) {
      this.url = u;
      return { url: this.url, title: this.title };
    },
    async clickPoint(x: number, y: number) {
      clickCount += 1;
      lastMoved = { x, y };
    },
    async hoverPoint(x: number, y: number) {
      lastMoved = { x, y };
    },
    async mouseButton(_dir: string, x: number, y: number) {
      lastMoved = { x, y };
    },
    async pressKey() {},
    async keyHalf() {},
    async insertText() {},
    async dispatchInput() {
      return { url: this.url, title: this.title };
    },
    async captureScreenshot() {
      return "";
    },
    async capturePng() {
      return "";
    },
    async refreshNavState() {},
    async captureOnce() {},
    getDialog() {
      return null;
    },
    getNetworkCount() {
      return 0;
    },
    setCursorOverlay() {},
    hasActiveWatchers() {
      return false;
    },
  };

  const space = {
    id: "ai-pbt-1",
    name: "PBT Space",
    kind: "ai",
    ownership: liveAuthGate ? "agentHandoff" : "agentWorking",
    handoffOriginated: Boolean(liveAuthGate),
    handoffReason: liveAuthGate ?? undefined,
    activePage: "p1",
    profileId: "default",
    profileLabel: "默认",
    pool: { get: (k: string) => (k === "k1" ? sess : undefined), setAuthBlackout() {} },
    authState: "ready",
    authBlackout: false,
    timeline: [],
    nextActionSeq: 1,
    revision: 1,
    portalId: "ptl-pbt-1",
    ownerAgentId: "__assistant__",
    createdAt: 1,
    updatedAt: 1,
    pages: [
      {
        label: "p1",
        pageId: "pg1",
        portalKey: "k1",
        targetId: "t1",
        title: sess.title,
        url: sess.url,
        openedBy: "agent",
        snapshotSeq: 0,
        documentGeneration: 1,
      },
    ],
    nextPageNum: 2,
  };
  (engine as unknown as { spaces: Map<string, unknown> }).spaces.set(space.id, space);
  return {
    engine,
    space,
    getClickCount: () => clickCount,
    getLastMoved: () => lastMoved,
    setAuthGate: (g: string | null) => {
      liveAuthGate = g;
    },
  };
}

describe("PBT Browser Coordinates, Ownership Anti-Self-Lock, Auth-Gate Non-Bypassability & Palette Concurrency (INV-04a, INV-05, INV-07c)", () => {
  test("INV-04a: AiBrowserEngine resolveActionPoint (norm1000 & css) is always finite, monotonic, and strictly within viewport bounds", async () => {
    await assertAsyncProperty(
      gen.record({
        vw: gen.weighted([
          [75, gen.int(320, 3840)],
          [25, gen.constantFrom(1, 2, 10, 1280, 1920)],
        ]),
        vh: gen.weighted([
          [75, gen.int(240, 2160)],
          [25, gen.constantFrom(1, 2, 10, 720, 1080)],
        ]),
        x1: gen.float(-250, 1250),
        x2: gen.float(-250, 1250),
        y1: gen.float(-250, 1250),
        y2: gen.float(-250, 1250),
        coordSpace: gen.constantFrom<"norm1000" | "css">("norm1000", "css"),
      }),
      async ({ vw, vh, x1, x2, y1, y2, coordSpace }) => {
        const fx = makeBrowserTestFixture({ viewportW: vw, viewportH: vh });
        const loX = Math.min(x1, x2);
        const hiX = Math.max(x1, x2);
        const loY = Math.min(y1, y2);
        const hiY = Math.max(y1, y2);

        const r1 = await fx.engine.act({
          op: "mouse_move",
          spaceId: fx.space.id,
          x: loX,
          y: loY,
          coordSpace,
          actor: "agent",
          agentKey: "__assistant__",
        });
        const r2 = await fx.engine.act({
          op: "mouse_move",
          spaceId: fx.space.id,
          x: hiX,
          y: hiY,
          coordSpace,
          actor: "agent",
          agentKey: "__assistant__",
        });

        assert.equal(r1.ok, true);
        assert.equal(r2.ok, true);
        assert.ok(r1.resolvedPoint && r2.resolvedPoint);

        const p1 = r1.resolvedPoint!;
        const p2 = r2.resolvedPoint!;
        assert.ok(Number.isFinite(p1.x) && Number.isFinite(p1.y));
        assert.ok(Number.isFinite(p2.x) && Number.isFinite(p2.y));
        assert.equal(p1.coordSpace, coordSpace);
        assert.equal(p2.coordSpace, coordSpace);

        // Monotonicity in both axes
        assert.ok(p1.x <= p2.x, `x monotonicity violated: (${loX}->${p1.x}) > (${hiX}->${p2.x})`);
        assert.ok(p1.y <= p2.y, `y monotonicity violated: (${loY}->${p1.y}) > (${hiY}->${p2.y})`);

        if (coordSpace === "norm1000") {
          for (const [rawX, rawY, pt] of [
            [loX, loY, p1],
            [hiX, hiY, p2],
          ] as const) {
            assert.ok(pt.x >= 0 && pt.x <= vw - 1, `norm1000 x=${pt.x} out of [0, ${vw - 1}]`);
            assert.ok(pt.y >= 0 && pt.y <= vh - 1, `norm1000 y=${pt.y} out of [0, ${vh - 1}]`);
            const expectOob = rawX < 0 || rawX > 1000 || rawY < 0 || rawY > 1000;
            assert.equal(Boolean(pt.outOfBounds), expectOob);
          }
        }
      },
      {
        name: "INV-04a-browser-resolve-action-point",
        seed: 4001,
        runs: 100,
        classify: ({ coordSpace }) => coordSpace,
        coverage: { norm1000: 35, css: 35 },
      },
    );
  });

  test("INV-05: Ownership anti-self-lock, live auth-gate non-bypassability, and strict delegation negation dominance", async () => {
    // 1. Live auth gate ALWAYS refuses mutating clicks even with ownerDelegatedResume=true
    const authReasonGen = gen.constantFrom(
      "检测到密码输入框，请人工登录",
      "检测到图形验证码 CAPTCHA",
      "检测到短信验证码/双因素认证",
      "检测到扫码登录与支付确认",
    );
    const mutatingOpGen = gen.constantFrom<"click" | "dblclick" | "fill" | "press">("click", "dblclick", "fill", "press");

    await assertAsyncProperty(
      gen.record({
        reason: authReasonGen,
        op: mutatingOpGen,
        ownerDelegatedResume: gen.bool(0.8),
      }),
      async ({ reason, op, ownerDelegatedResume }) => {
        const fx = makeBrowserTestFixture({ viewportW: 1280, viewportH: 720, authGate: reason });
        const res = await fx.engine.act({
          op,
          spaceId: fx.space.id,
          target: "@e1",
          value: "secret",
          key: "Enter",
          actor: "agent",
          agentKey: "__assistant__",
          ownerDelegatedResume,
        });
        assert.equal(res.ok, false, `live auth gate must refuse op=${op} even with ownerDelegatedResume=${ownerDelegatedResume}`);
        assert.equal(res.code, "TAKEN_OVER");
        assert.equal(fx.space.ownership, "agentHandoff");
        assert.equal(fx.getClickCount(), 0);
      },
      { name: "INV-05a-auth-gate-non-bypassable", seed: 5001, runs: 60 },
    );

    // 2. Relay plugin layer ALWAYS hard-blocks op='takeover' without calling hostd
    await assertAsyncProperty(
      gen.record({
        spaceId: gen.asciiString({ minLength: 1, maxLength: 16 }),
        reason: gen.unicodeString({ minLength: 0, maxLength: 30 }),
        ownerDelegatedBrowserResume: gen.bool(0.5),
      }),
      async ({ spaceId, reason, ownerDelegatedBrowserResume }) => {
        let hostCalls = 0;
        const out = await executePluginTool(
          "browser_act",
          { op: "takeover", spaceId, reason },
          {
            plugins: { ...DEFAULT_PLUGINS, browser: true },
            webhooks: [],
            resolveDevice: () => "dev-1",
            deviceName: () => "Mac",
            ownerDelegatedBrowserResume,
            callHost: async () => {
              hostCalls += 1;
              return {} as never;
            },
            requireConfirm: () => null,
          },
        );
        assert.equal(hostCalls, 0);
        assert.ok(out && out.out.includes("resume"));
      },
      { name: "INV-05b-anti-self-lock-takeover", seed: 5002, runs: 50 },
    );

    // 3. Hands-off and negation phrases ALWAYS dominate over delegation/completion phrases
    const handsOffGen = gen.constantFrom(
      "停下",
      "急停",
      "别动",
      "不要动",
      "别点",
      "我自己来",
      "我来操作",
      "stop now",
      "hands off",
      "don't click",
    );
    const negationGen = gen.constantFrom(
      "我还没登录好",
      "没登进去",
      "登录失败",
      "验证失败",
      "别继续",
      "暂停",
      "not done",
      "haven't logged in",
      "failed",
      "wait",
    );
    const positiveDelegationGen = gen.constantFrom(
      "你直接点同意",
      "交给你操作",
      "继续操作浏览器",
      "you click it",
      "resume the browser",
    );
    const positiveCompletionGen = gen.constantFrom(
      "我帮你登录了",
      "好了",
      "登进去了",
      "logged in",
      "done",
    );

    assertProperty(
      gen.record({
        handsOff: handsOffGen,
        neg: negationGen,
        posDel: positiveDelegationGen,
        posComp: positiveCompletionGen,
        sep: gen.constantFrom("，", " ", "。", "! "),
      }),
      ({ handsOff, neg, posDel, posComp, sep }) => {
        // Pure positive phrases match
        assert.equal(isOwnerExplicitBrowserDelegation(posDel), true);
        assert.equal(isOwnerPostHandoffCompletion(posComp), true);

        // Hands-off ALWAYS overrides positive delegation & completion
        assert.equal(isOwnerExplicitBrowserDelegation(`${handsOff}${sep}${posDel}`), false);
        assert.equal(isOwnerExplicitBrowserDelegation(`${posDel}${sep}${handsOff}`), false);
        assert.equal(isOwnerPostHandoffCompletion(`${handsOff}${sep}${posComp}`), false);
        assert.equal(isOwnerPostHandoffCompletion(`${posComp}${sep}${handsOff}`), false);

        // Post-handoff negation ALWAYS overrides completion
        assert.equal(isOwnerPostHandoffCompletion(`${neg}${sep}${posComp}`), false);
        assert.equal(isOwnerPostHandoffCompletion(`${posComp}${sep}${neg}`), false);
      },
      { name: "INV-05c-delegation-negation-dominance", seed: 5003, runs: 100 },
    );
  });

  test("INV-07c: runPaletteSearch semaphore bounds concurrent active searches strictly <= PALETTE_SEARCH_MAX_CONCURRENT (4)", async () => {
    const burstSize = 24;
    let inFlight = 0;
    let maxInFlight = 0;
    let completed = 0;

    const results = await Promise.all(
      Array.from({ length: burstSize }, (_, idx) =>
        runPaletteSearch({
          q: `query_${idx}`,
          scope: "content",
          limit: 5,
          roots: [],
          liveTranscripts: [],
          liveBySessionKey: new Map(),
          tools: { fd: null, fzf: null, rg: null },
          unifloSearch: async (q) => {
            inFlight += 1;
            if (inFlight > maxInFlight) maxInFlight = inFlight;
            assert.ok(
              inFlight <= PALETTE_SEARCH_MAX_CONCURRENT,
              `paletteSearch semaphore breached: inFlight=${inFlight} > ${PALETTE_SEARCH_MAX_CONCURRENT}`,
            );
            await new Promise((r) => setTimeout(r, 8 + (idx % 5) * 3));
            inFlight -= 1;
            completed += 1;
            return {
              total: 1,
              results: [
                {
                  session: `sess_${idx}`,
                  harness: "claude",
                  hits: [{ snippet: `hit for ${q}`, ts: 1000 + idx }],
                },
              ],
            };
          },
        }),
      ),
    );

    assert.equal(completed, burstSize);
    assert.equal(inFlight, 0);
    assert.equal(results.length, burstSize);
    assert.ok(maxInFlight >= 2, `expected real concurrent overlap, observed maxInFlight=${maxInFlight}`);
    assert.ok(
      maxInFlight <= PALETTE_SEARCH_MAX_CONCURRENT,
      `peak concurrency ${maxInFlight} exceeded PALETTE_SEARCH_MAX_CONCURRENT (${PALETTE_SEARCH_MAX_CONCURRENT})`,
    );
  });
});
