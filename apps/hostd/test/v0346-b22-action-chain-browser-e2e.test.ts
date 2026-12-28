import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { AiBrowserEngine } from "../src/aiBrowserEngine.ts";
import {
  BrowserActionDriver,
  LatestFrameSlot,
  runActionChain,
  runHostActionChain,
  type ActionChainObservation,
  type ActionChainTargetDriver,
  type DecisionResponse,
} from "../src/actionChain/index.ts";

const FAST_SETTLE = { onsetCapMs: 15, quiescenceCapMs: 30, pollIntervalMs: 5 };
const TIMEOUT_STEP_MS = 320;
const HANG_DELAY_MS = 1_500;

function makeDecision(overrides: Partial<{
  doneNoul: number;
  doneConfidence: number;
  actionId: string;
  actionConf: number;
  actionSecond: number;
  targetRef: string;
  targetConf: number;
  targetSecond: number;
}> = {}): DecisionResponse {
  const doneNoul = overrides.doneNoul ?? 0.04;
  const actionId = overrides.actionId ?? "click";
  const a1 = overrides.actionConf ?? 0.94;
  const a2 = overrides.actionSecond ?? 0.02;
  const targetRef = overrides.targetRef ?? "@d1";
  const t1 = overrides.targetConf ?? 0.93;
  const t2 = overrides.targetSecond ?? 0.02;
  return {
    doneNoul,
    doneConfidence: overrides.doneConfidence ?? Math.abs(2 * doneNoul - 1),
    riskGate: 0.01,
    action: {
      choice: actionId,
      top1Prob: a1,
      top2Prob: a2,
      margin: Math.max(0, a1 - a2),
      confidence: a1,
      noneProbability: 0.01,
      probabilities: { [actionId]: a1, _other: a2 },
    },
    target: {
      choice: targetRef,
      top1Prob: t1,
      top2Prob: t2,
      margin: Math.max(0, t1 - t2),
      confidence: t1,
      noneProbability: 0.01,
      probabilities: { [targetRef]: t1, _other: t2, none: 0.01 },
    },
    apiMs: 1,
    model: "mock-b22",
  };
}

function makeStubDriver(opts?: { url?: string; visibleText?: string }): {
  driver: ActionChainTargetDriver;
  execCount: () => number;
} {
  const frameSlot = new LatestFrameSlot();
  let executed = 0;
  const driver: ActionChainTargetDriver = {
    mode: "browser",
    frameSlot,
    async observe(): Promise<ActionChainObservation> {
      return {
        appName: "AiBrowser",
        windowTitle: "Explore / Demo SPA",
        windowId: "sp-1:p1",
        url: opts?.url ?? "https://pocket.example.com/explore",
        bounds: { x: 0, y: 0, width: 1280, height: 720 },
        geometry: {
          logicalBounds: { x: 0, y: 0, width: 1280, height: 720 },
          imageWidth: 1280,
          imageHeight: 720,
          contentScale: 1,
        },
        axRoots: [
          {
            id: "search-input",
            role: "searchbox",
            label: "Search posts",
            bounds: { x: 200, y: 40, width: 320, height: 36 },
            enabled: true,
            actions: ["click"],
          },
          {
            id: "search-btn",
            role: "button",
            label: "Search",
            bounds: { x: 540, y: 40, width: 90, height: 36 },
            enabled: true,
            actions: ["click"],
          },
        ],
        visibleText: opts?.visibleText ?? (executed > 0 ? "Search results ready for query" : "Trending timeline feed"),
        frameSlot,
      };
    },
    async getFocusState() {
      return {
        frontmostPid: 0,
        frontmostApp: "AiBrowser",
        focusedWindowId: "sp-1:p1",
        focusedWindowTitle: "Explore / Demo SPA",
      };
    },
    async execute() {
      executed += 1;
      return { ok: true, subStepsExecuted: 1 };
    },
  };
  return { driver, execCount: () => executed };
}

async function startDecisionTestServer(handler: (callIndex: number, req: http.IncomingMessage, res: http.ServerResponse) => void) {
  let calls = 0;
  const srv: Server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      calls += 1;
      handler(calls, req, res);
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    getCalls: () => calls,
    close: () =>
      new Promise<void>((resolve) => {
        srv.closeAllConnections?.();
        srv.close(() => resolve());
      }),
  };
}

const SPA_SEARCH_HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Explore / Demo X</title>
<style>
  body { font-family: sans-serif; margin: 24px; background: #fff; color: #111; }
  input, button, a, [role="textbox"], [role="combobox"] { display: inline-block; margin: 8px; padding: 8px 12px; border: 1px solid #888; min-width: 120px; min-height: 28px; }
</style></head>
<body>
  <header>
    <input type="search" data-testid="SearchBox_Search_Input" placeholder="Search X" />
    <button data-testid="search-submit" type="button">Search</button>
    <a href="#trending">Trending Topics</a>
  </header>
  <main>
    <div role="combobox" aria-label="Filter scope">All posts</div>
    <div role="textbox" contenteditable="true" aria-label="Post composer" aria-placeholder="What is happening?!"></div>
    <section id="results">Ready to explore</section>
  </main>
  <script>
    const input = document.querySelector('[data-testid="SearchBox_Search_Input"]');
    const btn = document.querySelector('[data-testid="search-submit"]');
    const results = document.getElementById('results');
    function runSearch() {
      const q = (input.value || '').trim();
      if (q) {
        location.hash = 'search=' + encodeURIComponent(q);
        results.textContent = 'Search results for ' + q;
      }
    }
    btn.addEventListener('click', runSearch);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') runSearch(); });
  </script>
</body></html>`;

const SPA_DISCOURSE_HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Community Forum</title>
<style>
  body { font-family: sans-serif; margin: 24px; }
  input, [role="textbox"], button { display: block; margin: 10px 0; padding: 8px; min-width: 180px; min-height: 28px; border: 1px solid #999; }
</style></head>
<body>
  <h1>Latest Discussions</h1>
  <input type="search" aria-label="Search topics" placeholder="Search forum" />
  <span id="reply-lbl">Quick Reply Editor</span>
  <div role="textbox" contenteditable="true" aria-labelledby="reply-lbl"></div>
  <button id="btn-new-topic" type="button">New Topic</button>
</body></html>`;

describe("v0.3.46-b22 hostd cold-start retry, rich escalation context & real Chrome SPA BrowserActionDriver E2E", () => {
  test("1. Step-0 cold-start timeout performs 1 bounded retry and succeeds cleanly on warm 2nd call", async (t) => {
    const srv = await startDecisionTestServer((callIdx, _req, res) => {
      if (callIdx === 1) {
        // Simulate cold TLS/model startup exceeding single-step timeout
        setTimeout(() => {
          if (!res.writableEnded) res.writeHead(200).end("{}");
        }, HANG_DELAY_MS).unref();
        return;
      }
      const isDone = callIdx >= 3;
      const payload = {
        answers: {
          done: { type: "noul", noul: isDone ? 0.98 : 0.05, confidence: 0.95 },
          risk_gate: { type: "noul", noul: 0.01, confidence: 0.98 },
          action_id: { type: "choice", choice: "click", confidence: 0.95, probabilities: { click: 0.95 } },
          target_ref: { type: "choice", choice: "@e2", confidence: 0.94, none_probability: 0.01, probabilities: { "@e2": 0.94, none: 0.01 } },
        },
      };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
    });
    t.after(() => srv.close());

    const stub = makeStubDriver();
    const res = await runActionChain(
      {
        goal: "Click Search button",
        target: { mode: "browser" },
        backend: { provider: "systemone", baseUrl: srv.baseUrl, apiTimeoutMs: TIMEOUT_STEP_MS },
        budgets: { maxSteps: 4, maxWallMs: 5_000, apiTimeoutMs: TIMEOUT_STEP_MS },
      },
      { driver: stub.driver, settleOptions: FAST_SETTLE },
    );

    assert.equal(res.status, "done");
    assert.equal(stub.execCount(), 1, "Action must execute after warm retry succeeds");
    assert.equal(srv.getCalls(), 3, "Call 1 timed out (cold), Call 2 succeeded step 1, Call 3 confirmed done");
  });

  test("2. Persistent timeout is strictly bounded to 1 step-0 retry (0 retries on step 2+) and returns rich screen context", async (t) => {
    // Sub-case A: Always hangs on step 1 -> strictly 2 calls (initial + 1 bounded retry) + rich context
    const alwaysHang = await startDecisionTestServer((_callIdx, _req, res) => {
      setTimeout(() => {
        if (!res.writableEnded) res.writeHead(200).end("{}");
      }, HANG_DELAY_MS).unref();
    });
    t.after(() => alwaysHang.close());

    const stubA = makeStubDriver({ url: "https://pocket.example.com/search", visibleText: "Explore posts and topics" });
    const resA = await runActionChain(
      {
        goal: "Search topic",
        target: { mode: "browser" },
        backend: { provider: "systemone", baseUrl: alwaysHang.baseUrl, apiTimeoutMs: TIMEOUT_STEP_MS },
        budgets: { maxSteps: 4, maxWallMs: 5_000, apiTimeoutMs: TIMEOUT_STEP_MS },
      },
      { driver: stubA.driver, settleOptions: FAST_SETTLE },
    );

    assert.equal(resA.status, "escalate");
    assert.equal(resA.reason, "api_timeout_circuit_breaker");
    assert.equal(alwaysHang.getCalls(), 2, "Step-0 cold-start retry MUST be strictly bounded to 1 retry");
    assert.equal(resA.finalApp, "AiBrowser");
    assert.equal(resA.finalUrl, "https://pocket.example.com/search");
    assert.equal(resA.trace.length, 1);
    assert.equal(resA.trace[0]?.candidateCount, 2);
    assert.equal(resA.trace[0]?.escalatedReason, "api_timeout_circuit_breaker");
    assert.match(resA.summary, /URL=https:\/\/pocket\.example\.com\/search/);
    assert.match(resA.summary, /候选=2/);
    assert.match(resA.summary, /Search posts/);
    assert.match(resA.summary, /Explore posts and topics/);

    // Sub-case B: Step 1 succeeds, Step 2 hangs -> NO retry on step 2 (strictly 2 calls total!)
    const hangStep2 = await startDecisionTestServer((callIdx, _req, res) => {
      if (callIdx >= 2) {
        setTimeout(() => {
          if (!res.writableEnded) res.writeHead(200).end("{}");
        }, HANG_DELAY_MS).unref();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          answers: {
            done: { type: "noul", noul: 0.02, confidence: 0.95 },
            risk_gate: { type: "noul", noul: 0.01, confidence: 0.98 },
            action_id: { type: "choice", choice: "click", confidence: 0.95, probabilities: { click: 0.95 } },
            target_ref: { type: "choice", choice: "@e2", confidence: 0.94, none_probability: 0.01, probabilities: { "@e2": 0.94, none: 0.01 } },
          },
        }),
      );
    });
    t.after(() => hangStep2.close());

    const stubB = makeStubDriver();
    const resB = await runActionChain(
      {
        goal: "Two-step task",
        target: { mode: "browser" },
        backend: { provider: "systemone", baseUrl: hangStep2.baseUrl, apiTimeoutMs: TIMEOUT_STEP_MS },
        budgets: { maxSteps: 4, maxWallMs: 5_000, apiTimeoutMs: TIMEOUT_STEP_MS },
      },
      { driver: stubB.driver, settleOptions: FAST_SETTLE },
    );
    assert.equal(resB.status, "escalate");
    assert.equal(resB.reason, "api_timeout_circuit_breaker");
    assert.equal(hangStep2.getCalls(), 2, "Step 2+ timeout must NOT retry");
  });

  test("3. Low-confidence streak escalation includes current surface, URL, candidates & visibleText excerpt", async () => {
    const stub = makeStubDriver({
      url: "https://pocket.example.com/explore",
      visibleText: "Welcome to Explore feed with live posts",
    });
    const res = await runActionChain(
      { goal: "Find post", target: { mode: "browser" }, budgets: { maxSteps: 5 } },
      {
        driver: stub.driver,
        mockPolicy: () =>
          makeDecision({
            actionId: "click",
            actionConf: 0.42,
            actionSecond: 0.38,
            targetRef: "@e1",
            targetConf: 0.41,
            targetSecond: 0.37,
          }),
        settleOptions: FAST_SETTLE,
      },
    );

    assert.equal(res.status, "escalate");
    assert.equal(res.reason, "low_confidence_or_margin_streak");
    assert.equal(res.finalApp, "AiBrowser");
    assert.equal(res.finalUrl, "https://pocket.example.com/explore");
    assert.match(res.summary, /当前=AiBrowser 「Explore \/ Demo SPA」/);
    assert.match(res.summary, /URL=https:\/\/pocket\.example\.com\/explore/);
    assert.match(res.summary, /候选=2/);
    assert.match(res.summary, /可见文本="Welcome to Explore feed with live posts"/);
  });

  test("4. Real Headless Chrome E2E: omitted spaceId auto-open/reuse, url navigation & modern SPA DOM extraction (searchbox, role=textbox, contenteditable, combobox)", async (t) => {
    const profileDir = mkdtempSync(join(tmpdir(), "hp-test-b22-spa-"));
    const spaServer = http.createServer((req, res) => {
      if (req.url?.startsWith("/discourse")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(SPA_DISCOURSE_HTML);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(SPA_SEARCH_HTML);
    });
    await new Promise<void>((resolve) => spaServer.listen(0, "127.0.0.1", resolve));
    const port = (spaServer.address() as AddressInfo).port;
    const spaSearchUrl = `http://127.0.0.1:${port}/search`;
    const spaDiscourseUrl = `http://127.0.0.1:${port}/discourse`;

    const browserEngine = new AiBrowserEngine({ profileRoot: profileDir });
    t.after(async () => {
      try {
        await Promise.resolve(browserEngine.shutdown());
      } catch {
        // ignore shutdown races
      }
      await new Promise<void>((resolve) => {
        spaServer.closeAllConnections?.();
        spaServer.close(() => resolve());
      });
      try {
        rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        // ignore profile lock settle
      }
    });

    // 4A. Omitted spaceId + omitted url with NO open spaces -> auto-opens clean ephemeral space & cleans up
    const blankDriver = new BrowserActionDriver({ engine: browserEngine, profileMode: "ephemeral" });
    const blankSess = await blankDriver.ensureSession();
    assert.ok(blankSess.spaceId, "Must open a fresh AI browser space instead of throwing when no space exists");
    await blankDriver.close();
    assert.equal(
      (await browserEngine.getStatus({ includePreviews: false })).spaces.length,
      0,
      "Auto-opened ephemeral space must close cleanly on driver.close()",
    );

    // 4B. Pre-opened assistant active space (`__assistant__`) -> omitted spaceId + target.url REUSES active space, navigates to url, extracts modern SPA controls & completes search!
    const preOpened = await browserEngine.act({
      op: "open",
      url: spaDiscourseUrl,
      actor: "agent",
      agentKey: "__assistant__",
      profileMode: "ephemeral",
    });
    assert.equal(preOpened.ok, true);
    const activeSpaceId = preOpened.spaceId;

    const observedRoles = new Set<string>();
    const observedLabels: string[] = [];
    let filled = false;
    let submitted = false;

    const searchRes = await runHostActionChain(
      {
        goal: {
          objective: "在现代 SPA 页面搜索土豆姐",
          textSlots: { query: "土豆姐" },
          verifyExpect: { visibleTextContains: "Search results for 土豆姐" },
        },
        target: { mode: "browser", url: spaSearchUrl },
        budgets: { maxSteps: 6 },
      },
      {
        browserEngine,
        settleOptions: FAST_SETTLE,
        mockPolicy: (req) => {
          for (const c of req.candidates) {
            observedRoles.add(c.role);
            observedLabels.push(c.label);
          }
          if (req.visibleTextExcerpt?.includes("Search results for 土豆姐")) {
            return makeDecision({ doneNoul: 0.99, actionId: "wait", targetRef: "none" });
          }
          if (!filled) {
            const searchBox = req.candidates.find((c) => c.role === "searchbox" || c.label.includes("Search X"));
            assert.ok(searchBox, `Expected input[type=search] candidate, got: ${JSON.stringify(req.candidates.map((c) => `${c.role}:${c.label}`))}`);
            filled = true;
            return makeDecision({ actionId: "fill", targetRef: searchBox.ref });
          }
          if (!submitted) {
            const submitBtn = req.candidates.find((c) => c.role === "button" && c.label.includes("Search"));
            assert.ok(submitBtn, "Expected Search submit button candidate");
            submitted = true;
            return makeDecision({ actionId: "click", targetRef: submitBtn.ref });
          }
          return makeDecision({ actionId: "wait", targetRef: "none" });
        },
      },
    );

    assert.equal(searchRes.status, "done");
    assert.equal(searchRes.verified, true);
    assert.match(searchRes.finalUrl ?? "", /\/search#search=/);
    // Verify modern SPA interactive candidates were ALL discovered
    assert.ok(observedRoles.has("searchbox"), `Must extract input[type=search] as searchbox; saw ${[...observedRoles].join(",")}`);
    assert.ok(observedRoles.has("textbox"), `Must extract [role=textbox][contenteditable=true]; saw ${[...observedRoles].join(",")}`);
    assert.ok(observedRoles.has("combobox"), `Must extract [role=combobox]; saw ${[...observedRoles].join(",")}`);
    assert.ok(observedRoles.has("button"), "Must extract buttons");
    assert.ok(observedRoles.has("link"), "Must extract links");
    assert.ok(observedLabels.some((l) => l.includes("Post composer")), "Must extract aria-label from contenteditable textbox");

    // Reused active space MUST remain alive (not destroyed by runHostActionChain) and no duplicate space created!
    const spacesAfterReuse = (await browserEngine.getStatus({ includePreviews: false })).spaces;
    assert.equal(spacesAfterReuse.length, 1, "Must reuse existing active space instead of spawning duplicate");
    assert.equal(spacesAfterReuse[0]!.id, activeSpaceId);

    // Close the assistant space, then verify another agent's space is NOT hijacked (isolated ephemeral space created & cleaned up cleanly!)
    await browserEngine.act({ op: "finish", spaceId: activeSpaceId, actor: "agent", agentKey: "__assistant__" });
    assert.equal((await browserEngine.getStatus({ includePreviews: false })).spaces.length, 0);

    const foreignSpace = await browserEngine.act({
      op: "open",
      url: spaSearchUrl,
      actor: "agent",
      agentKey: "other-subagent",
      profileMode: "ephemeral",
    });
    assert.equal(foreignSpace.ok, true);

    const discourseLabels: string[] = [];
    const escRes = await runHostActionChain(
      {
        goal: "测试 Discourse 页面升级上下文",
        target: { mode: "browser", url: spaDiscourseUrl },
        budgets: { maxSteps: 4 },
      },
      {
        browserEngine,
        settleOptions: FAST_SETTLE,
        mockPolicy: (req) => {
          for (const c of req.candidates) discourseLabels.push(`${c.role}:${c.label}`);
          return makeDecision({
            actionId: "click",
            actionConf: 0.4,
            actionSecond: 0.35,
            targetRef: req.candidates[0]?.ref ?? "none",
            targetConf: 0.4,
            targetSecond: 0.35,
          });
        },
      },
    );

    assert.equal(escRes.status, "escalate");
    assert.equal(escRes.finalApp, "AiBrowser");
    assert.equal(escRes.finalUrl, spaDiscourseUrl);
    assert.ok(
      discourseLabels.some((x) => x.includes("textbox:Quick Reply Editor")),
      `Must resolve aria-labelledby on contenteditable textbox; saw ${discourseLabels.join(", ")}`,
    );
    assert.ok(
      discourseLabels.some((x) => x.includes("searchbox:Search topics")),
      `Must extract Discourse searchbox; saw ${discourseLabels.join(", ")}`,
    );
    assert.match(escRes.summary, /Latest Discussions/);
    const spacesAfterForeignIsolation = (await browserEngine.getStatus({ includePreviews: false })).spaces;
    assert.equal(
      spacesAfterForeignIsolation.length,
      1,
      "Freshly opened ephemeral space must close on escalation while leaving other-subagent's space untouched",
    );
    assert.equal(spacesAfterForeignIsolation[0]!.id, foreignSpace.spaceId);
    await browserEngine.act({ op: "finish", spaceId: foreignSpace.spaceId, actor: "agent", agentKey: "other-subagent" });
    assert.equal((await browserEngine.getStatus({ includePreviews: false })).spaces.length, 0);
  });
});
