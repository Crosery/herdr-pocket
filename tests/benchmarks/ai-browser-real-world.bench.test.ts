/**
 * Real-World AI Browser Capability Benchmark Suite (Headless Chromium + AiBrowserEngine).
 *
 * Exercises genuinely complex, multi-step web tasks that previously caused premature bailouts
 * or incomplete reads:
 *  - B1: Desktop-OS multi-window web app (boot splash + 6 clickable app windows: About, Org, Forum, Repo, Contests, Feedback)
 *  - B2: Dynamic async-hydrating social feed (initial skeleton with only "推荐关注", async posts + infinite scroll)
 *  - B3: Interactive multi-step search, category filter, form submission & confirmation workflow
 */
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AiBrowserEngine } from "../../apps/hostd/src/aiBrowserEngine.ts";
import { findChromiumBinary } from "../../apps/hostd/src/portal/cdpBrowser.ts";

const AGENT = "__assistant__";

const DESKTOP_OS_APP_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>云端极客桌面 · 综合站点</title>
<style>
  body { margin: 0; font: 14px/1.6 sans-serif; background: #f5f7fb; color: #18202c; }
  #splash { position: fixed; inset: 0; display: grid; place-items: center; background: #111827; color: #fff; z-index: 50; }
  #desktop { padding: 24px; }
  .dock { display: flex; gap: 12px; flex-wrap: wrap; margin-top: 16px; }
  .app-icon { padding: 10px 16px; border: 1px solid #cbd5e1; border-radius: 10px; background: #fff; cursor: pointer; }
  #win { margin-top: 20px; padding: 18px; border-radius: 12px; background: #fff; border: 1px solid #cbd5e1; display: none; }
</style></head>
<body>
  <div id="splash"><h1>正在启动桌面系统...</h1></div>
  <main id="desktop" style="display:none">
    <h1>云端技术社团 · 互动桌面</h1>
    <p>点击下方任意应用图标，在桌面窗口内查看详情。</p>
    <nav class="dock">
      <button class="app-icon" id="btn-about" onclick="openApp('about')">关于社团</button>
      <button class="app-icon" id="btn-org" onclick="openApp('org')">组织架构</button>
      <button class="app-icon" id="btn-forum" onclick="openApp('forum')">社区论坛</button>
      <button class="app-icon" id="btn-repo" onclick="openApp('repo')">代码仓库</button>
      <button class="app-icon" id="btn-contest" onclick="openApp('contest')">历届比赛</button>
      <button class="app-icon" id="btn-feedback" onclick="openApp('feedback')">公开意见箱</button>
    </nav>
    <section id="win">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <h2 id="win-title"></h2>
        <button id="btn-close-win" onclick="closeApp()">关闭窗口</button>
      </div>
      <div id="win-body"></div>
    </section>
  </main>
  <script>
    const APPS = {
      about: { title: "关于社团", body: "成立于 2018 年，聚焦系统工程、AI 与安全实践，目前处于春季招新前筹备期。" },
      org: { title: "组织架构", body: "下设五个方向：AI 实验室、算法竞赛组、嵌入式硬件组、网络安全组与开源运维组。" },
      forum: { title: "社区论坛", body: "免登录可公开浏览。置顶热帖：《Rust 异步调度踩坑实录》《校园网 IPv6 穿透指南》《大模型量化实测对比》。" },
      repo: { title: "代码仓库", body: "自托管 Git 服务，仅限注册成员克隆私有项目；公开镜像包含 14 个教学脚手架仓库。" },
      contest: { title: "历届比赛", body: "近三年获得全国大学生系统能力大赛一等奖 3 项、ACM 区域赛金牌 2 枚、全国网安挑战赛前十 4 次。" },
      feedback: { title: "公开意见箱", body: "无需登录即可匿名提交课程建议或网站 Bug，每周五晚由值班维护者统一回复并公示处理状态。" }
    };
    window.openApp = (id) => {
      const app = APPS[id];
      document.getElementById("win-title").textContent = app.title;
      document.getElementById("win-body").textContent = app.body;
      document.getElementById("win").style.display = "block";
    };
    window.closeApp = () => {
      document.getElementById("win").style.display = "none";
    };
    setTimeout(() => {
      document.getElementById("splash").style.display = "none";
      document.getElementById("desktop").style.display = "block";
    }, 320);
  </script>
</body></html>`;

const ASYNC_SOCIAL_FEED_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>动态信息流测试</title>
<style>
  body { margin: 0; font: 14px/1.6 sans-serif; }
  .layout { display: flex; }
  .timeline { flex: 1; padding: 16px; }
  .sidebar { width: 240px; padding: 16px; background: #f8fafc; }
  article { min-height: 420px; border-bottom: 1px solid #e2e8f0; padding: 16px 0; }
</style></head>
<body>
  <div class="layout">
    <main class="timeline" id="timeline">
      <div id="skeleton">正在加载为你推荐帖子...</div>
    </main>
    <aside class="sidebar">
      <h3>推荐关注</h3>
      <p>@demo_builder · 开源工程师</p>
    </aside>
  </div>
  <script>
    const POSTS = [
      { author: "@alpha_dev", text: "实测本地端侧推理框架开启 KV Cache 量化后显存直接减半，吞吐提升 1.8 倍。" },
      { author: "@hardware_lab", text: "定制版 RTX 5080 开放抽奖，截止 12 月 29 日，需转发置顶动态。" },
      { author: "@mac_craft", text: "做了一个把日程倒计时和快捷操作放进 MacBook 刘海区域的小工具，支持离线同步。" },
      { author: "@systems_notes", text: "第二页动态：Linux 无头浏览器嵌套容器滚动事件排查笔记，附完整复现代码。" },
      { author: "@ai_evals", text: "第二页动态：中文拟人对话评测基准更新，新增反免责腔与句长方差维度。" },
      { author: "@kernel_watch", text: "第三页动态：ARM64 笔记本低功耗唤醒后 PTY 进程保活的最佳实践汇总。" }
    ];
    let loaded = 0;
    function renderBatch(count) {
      const sk = document.getElementById("skeleton");
      if (sk) sk.remove();
      const root = document.getElementById("timeline");
      for (let i = 0; i < count && loaded < POSTS.length; i++, loaded++) {
        const p = POSTS[loaded];
        const art = document.createElement("article");
        art.innerHTML = "<strong>" + p.author + "</strong><p>" + p.text + "</p>";
        root.appendChild(art);
      }
    }
    setTimeout(() => renderBatch(3), 360);
    window.addEventListener("scroll", () => {
      if (loaded < POSTS.length && window.scrollY > 200) {
        renderBatch(3);
      }
    });
  </script>
</body></html>`;

const INTERACTIVE_APP_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>工单检索与筛选</title>
<style>body{font:14px/1.6 sans-serif;padding:20px}.tabs{display:flex;gap:8px;margin-bottom:12px}</style></head>
<body>
  <h1>项目工单台</h1>
  <div class="tabs">
    <button id="tab-all" onclick="setCat('all')">全部</button>
    <button id="tab-perf" onclick="setCat('perf')">性能</button>
    <button id="tab-ux" onclick="setCat('ux')">体验</button>
  </div>
  <input id="q" placeholder="筛选关键字" oninput="render()" />
  <ul id="list"></ul>
  <form id="note-form" onsubmit="event.preventDefault();submitNote()">
    <input id="note-input" placeholder="补充验收备注" />
    <button id="note-submit" type="submit">提交备注</button>
  </form>
  <p id="result" role="status"></p>
  <script>
    const ITEMS = [
      { cat: "perf", title: "消除 400 条消息输入重渲染" },
      { cat: "ux", title: "休眠会话点击直进 Chat 无缝唤醒" },
      { cat: "ux", title: "右侧抽屉全链路返回按钮" }
    ];
    let cat = "all";
    window.setCat = (c) => { cat = c; render(); };
    window.render = () => {
      const q = document.getElementById("q").value.trim();
      const out = ITEMS.filter(it => (cat === "all" || it.cat === cat) && (!q || it.title.includes(q)));
      document.getElementById("list").innerHTML = out.map(it => "<li>" + it.title + "</li>").join("");
    };
    window.submitNote = () => {
      const v = document.getElementById("note-input").value.trim();
      document.getElementById("result").textContent = "已登记备注：" + v;
    };
    render();
  </script>
</body></html>`;

test("Benchmark B1–B3: real headless Chromium whole-site OS exploration, async social feed hydration, and interactive workflow", async (t) => {
  const bin = await findChromiumBinary(process.platform, process.env, { preferHeadlessShell: true });
  if (!bin) return t.skip("No local headless Chromium available");

  const oldBin = process.env.HERDR_POCKET_CHROME_BIN;
  process.env.HERDR_POCKET_CHROME_BIN = bin;
  const dir = mkdtempSync(join(tmpdir(), "hp-bench-aib-"));
  const server = createServer((req, res) => {
    const path = (req.url || "/").split("?")[0];
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (path === "/desktop-os") res.end(DESKTOP_OS_APP_HTML);
    else if (path === "/social-feed") res.end(ASYNC_SOCIAL_FEED_HTML);
    else res.end(INTERACTIVE_APP_HTML);
  });
  const engine = new AiBrowserEngine({ profileRoot: dir });
  const pool = engine.pool as unknown as { browserProc: ChildProcess | null };

  t.after(async () => {
    const child = pool.browserProc;
    const exited =
      child && child.exitCode == null && !child.signalCode
        ? once(child, "exit", { signal: AbortSignal.timeout(5000) }).catch(() => {})
        : null;
    engine.shutdown();
    server.closeAllConnections();
    server.close();
    if (oldBin == null) delete process.env.HERDR_POCKET_CHROME_BIN;
    else process.env.HERDR_POCKET_CHROME_BIN = oldBin;
    await exited;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // B1: Desktop-OS multi-window whole-site exploration (modeled on real boot-splash + 6 app windows)
  const b1Open = await engine.act({
    op: "open",
    url: `${baseUrl}/desktop-os`,
    agentKey: AGENT,
    explicitCreate: true,
    viewport: { width: 1280, height: 820 },
  });
  assert.ok(b1Open.ok, b1Open.note);
  const ctx = { spaceId: b1Open.spaceId, agentKey: AGENT };

  // Wait past splash screen animation until desktop icons hydrate
  let desktopReady = false;
  for (let i = 0; i < 12; i++) {
    const snap = await engine.act({ ...ctx, op: "snapshot" });
    if (snap.ok && (snap.snapshot ?? "").includes("关于社团")) {
      desktopReady = true;
      break;
    }
    await delay(100);
  }
  assert.ok(desktopReady, "B1: desktop-OS app should settle past splash animation");

  const expectedWindows: ReadonlyArray<[string, string]> = [
    ["#btn-about", "成立于 2018 年"],
    ["#btn-org", "AI 实验室、算法竞赛组"],
    ["#btn-forum", "Rust 异步调度踩坑实录"],
    ["#btn-repo", "14 个教学脚手架仓库"],
    ["#btn-contest", "全国大学生系统能力大赛一等奖"],
    ["#btn-feedback", "每周五晚由值班维护者统一回复"],
  ];

  for (const [selector, expectedFact] of expectedWindows) {
    const clicked = await engine.act({
      ...ctx,
      op: "click",
      target: selector,
      snapshotAfter: true,
    });
    assert.ok(clicked.ok, `B1 click ${selector} failed: ${clicked.note}`);
    assert.ok(
      (clicked.snapshot ?? "").includes(expectedFact),
      `B1 snapshotAfter for ${selector} missing expected fact "${expectedFact}"`,
    );
  }

  // B2: Async-hydrating social feed (initial skeleton -> settle -> infinite scroll -> full posts)
  const b2Nav = await engine.act({ ...ctx, op: "navigate", url: `${baseUrl}/social-feed` });
  assert.ok(b2Nav.ok, b2Nav.note);
  let hydratedSnap = "";
  for (let i = 0; i < 12; i++) {
    const snap = await engine.act({ ...ctx, op: "snapshot", scope: "full_page" });
    if (snap.ok && (snap.snapshot ?? "").includes("@alpha_dev")) {
      hydratedSnap = snap.snapshot ?? "";
      break;
    }
    await delay(100);
  }
  assert.ok(hydratedSnap.includes("RTX 5080"), "B2: hydrated first batch must include real feed posts");

  const scrolled = await engine.act({
    ...ctx,
    op: "scroll",
    deltaY: 900,
    snapshotAfter: true,
    scope: "full_page",
  });
  assert.ok(scrolled.ok, scrolled.note);
  const fullAfterScroll = await engine.act({ ...ctx, op: "snapshot", scope: "full_page" });
  assert.ok(
    (fullAfterScroll.snapshot ?? "").includes("中文拟人对话评测基准更新") &&
      (fullAfterScroll.snapshot ?? "").includes("ARM64 笔记本低功耗唤醒"),
    "B2: infinite-scroll batches must be completely readable after scroll",
  );

  // B3: Interactive multi-step filter + form workflow
  const b3Nav = await engine.act({ ...ctx, op: "navigate", url: `${baseUrl}/tickets` });
  assert.ok(b3Nav.ok, b3Nav.note);
  const b3Init = await engine.act({ ...ctx, op: "snapshot" });
  assert.ok(b3Init.ok && (b3Init.snapshot ?? "").includes("消除 400 条消息输入重渲染"), "B3: initial list must include perf ticket");
  const tabClick = await engine.act({ ...ctx, op: "click", target: "#tab-ux", snapshotAfter: true });
  assert.ok(tabClick.ok && (tabClick.snapshot ?? "").includes("休眠会话点击直进 Chat"));
  assert.ok(!(tabClick.snapshot ?? "").includes("消除 400 条消息输入重渲染"), `B3: UX filter must exclude perf ticket; got:\n${tabClick.snapshot}`);

  const filled = await engine.act({ ...ctx, op: "fill", target: "#note-input", value: "全部门禁已实测通过" });
  assert.ok(filled.ok, filled.note);
  const submitted = await engine.act({ ...ctx, op: "click", target: "#note-submit", snapshotAfter: true });
  assert.ok(
    submitted.ok && (submitted.snapshot ?? "").includes("已登记备注：全部门禁已实测通过"),
    `B3 submit snapshot mismatch:\n${submitted.snapshot}`,
  );

  const finished = await engine.act({ ...ctx, op: "finish" });
  assert.ok(finished.ok, finished.note);
  const statusAfter = await engine.getStatus();
  assert.equal(statusAfter.spaces.length, 0, "All benchmark browser spaces must cleanly shut down");
});
