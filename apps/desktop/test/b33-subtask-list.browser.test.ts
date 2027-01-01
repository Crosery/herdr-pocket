import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { build } from "vite";
import {
  LOOPBACK, UX_THEMES, UX_VIEWPORTS, clickVisibleSelector, evalValue, pressEscape,
  resolveChromeBinary, serveDistStatic, settleFrames, waitUntil, withIsolatedChrome,
} from "../../../scripts/verify/scorecard/chromeHarness.mjs";

// Compile production folding + timeline rather than reproducing its markup.
// This entry has no transport, device binding or user data.
const ENTRY = `
import { createRoot } from "react-dom/client";
import "./src/styles/tokens.css";
import "./src/styles/app.css";
import { ChatTimelineRows } from "./src/components/ChatTimeline";
import { ToastProvider } from "./src/components/PocketUI";
import { foldConvEvents } from "./src/lib/chatFold";
import { setCompactTraceStyle } from "./src/lib/compactTraceMode";
import "./src/styles/ui-flagship-polish.css";
import "./src/styles/chat-craft.css";

const theme = new URL(location.href).searchParams.get("theme");
document.documentElement.dataset.theme = theme;
const trace = new URL(location.href).searchParams.get("trace");
setCompactTraceStyle(trace);
const session = "main";
const work = ["build-sdk", "review-api", "verify-layout", "run-tests"];
const subs = work.map((key,i) => ({
  key, harness:"swarm", parent:session, parentCall:key,
  status:trace==="deepseek" ? "working" : ["working","done","failed","working"][i], children:0, updatedAt:i,
  title: JSON.stringify("You are " + String.fromCharCode(96) + key + String.fromCharCode(96) + " working on /workspace/demo")
}));
const events = subs.flatMap(({ key, title }, i) => {
  const base = { session, call_id:key, name:"spawn_agent" };
  return [
    { ...base, id:key, kind:"tool_call", ts:i*2, input:{action:JSON.stringify("add"), brief:title} },
    { ...base, id:key+"-result", kind:"tool_result", ts:i*2+1, output:key },
  ];
});
const rows = foldConvEvents(events,"compact");
const record = (where,item) => document.body.dataset.selected = where + ":" + item.key;
createRoot(document.getElementById("root")).render(<ToastProvider>
  <main style={{margin:"2rem auto",maxWidth:"58rem",width:"100%",background:"var(--surface)"}}>
    <ChatTimelineRows agentKey={session} sessionScopeKey={session} rows={rows} subs={subs}
      onOpenSub={item=>record("open",item)} onOpenSubAside={item=>record("aside",item)} />
  </main>
</ToastProvider>);
`;

test("timeline folds one group, preserves real navigation targets and keyboard focus in every theme", async t => {
  const chrome = resolveChromeBinary();
  assert.ok(chrome, "This interaction gate requires Chromium");
  const root = resolve(import.meta.dirname, "..");
  const outDir = mkdtempSync(resolve(tmpdir(), "timeline-preview-"));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  const capture = process.env.B33_CAPTURE_DIR;
  if (capture) mkdirSync(capture, { recursive: true });
  const input = resolve(root, "timeline-entry.tsx");
  await build({
    root, publicDir: false, logLevel: "error",
    plugins: [{ name:"timeline-entry", enforce:"pre", resolveId(id){ if(id===input) return id; },
      load(id){ if(id===input) return ENTRY; } }],
    build: { outDir, minify: false, cssCodeSplit:false, rollupOptions: {
      input, output:{ entryFileNames:"timeline.js", assetFileNames:"[name][extname]" },
    } },
  });
  writeFileSync(resolve(outDir,"index.html"),
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="icon" href="data:,"><link rel="stylesheet" href="/style.css"><div id="root"></div><script type="module" src="/timeline.js"></script></html>');
  const server = await serveDistStatic(outDir);
  t.after(() => server.close());
  const origin = "http://" + LOOPBACK + ":" + server.address().port;
  // The narrowest real three-way split from the workspace layout audit.
  const split = { label: "split", width: 218, height: UX_VIEWPORTS[1].height };
  await withIsolatedChrome(chrome, async ({send,onEvent}) => {
    const read = expr => evalValue(send,expr);
    const errors: string[] = [];
    onEvent((event, params) => {
      if (event === "Runtime.exceptionThrown") errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
      if (event === "Runtime.consoleAPICalled" && params.type === "error") errors.push(params.args.map(a=>a.value).join(" "));
      if (event === "Network.responseReceived" && params.response.status >= 400) errors.push(params.response.url);
    });
    for (const domain of ["Page","Runtime","Network"]) await send(domain + ".enable");
    for (const view of [...UX_VIEWPORTS, split]) for (const theme of UX_THEMES) for (const trace of ["t3", "deepseek"]) {
      const prefix = view.label + "-" + theme + "-" + trace;
      await send("Emulation.setDeviceMetricsOverride",{width:view.width,height:view.height,mobile:false,deviceScaleFactor:1});
      await send("Page.navigate",{url:origin + "/?theme=" + theme + "&trace=" + trace});
      await waitUntil("timeline group", async () => {
        assert.deepEqual(errors, []);
        return read('document.documentElement.dataset.theme==="'+theme+'" && !!document.querySelector(' + JSON.stringify('[data-trace-style="'+trace+'"] .subtask-toggle') + ')');
      });
      const snap = async (step: string) => {
        await settleFrames(send);
        const info = await read(`(() => {
          const list=document.querySelector('.subtasks');
          const measure = el => {
            const r=el.getBoundingClientRect();
            return {box:[r.x,r.y,r.width,r.height],label:el.getAttribute('aria-label')||el.innerText,
              visible:r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight,
              hit:el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))};
          };
          return {groups:document.querySelectorAll('.subtask-toggle').length,
            text:document.body.innerText,controls:[...list.querySelectorAll('button')].map(measure),
            group:measure(list).box,
            steps:[...document.querySelectorAll(".ctv-ds-summary")].map(measure)};
        })()`);
        if (capture) {
          const file = resolve(capture,prefix+"-"+step);
          writeFileSync(file+".png",Buffer.from((await send("Page.captureScreenshot",{format:"png"})).data,"base64"));
          writeFileSync(file+".json",JSON.stringify(info));
        }
        assert.equal(info.groups, 1);
        assert.doesNotMatch(info.text,/You are|workspace\/demo|"brief"|\{"action"/);
        assert.match(info.text,/4 个子任务/);
        if (trace === "t3") assert.match(info.text,/1 失败/);
        else assert.equal(info.text.match(/运行中/g)?.length, 1);
        for (const control of info.controls) assert.ok(control.visible && control.hit, prefix+JSON.stringify(control));
        return info;
      };
      const bar = trace === "t3" ? '[data-testid="compact-trace-t3-bar"]' : '[data-testid="compact-trace-deepseek-header"]';
      if (await read(`document.querySelector('${bar}')?.getAttribute("aria-expanded")==="false"`)) {
        assert.ok(await clickVisibleSelector(send,bar));
        await settleFrames(send);
      }
      const collapsed = await snap("collapsed");
      assert.equal(collapsed.controls.length,1);
      if (trace === "deepseek" && view !== split) assert.match(collapsed.text, /创建 · build-sdk/);
      assert.ok(await clickVisibleSelector(send,".subtask-toggle"));
      const opened = await snap("opened");
      assert.equal(opened.controls.length,1+2*4);
      assert.match(opened.text,/build-sdk/);
      assert.ok(await clickVisibleSelector(send,".subtask-open"));
      assert.equal(await read("document.body.dataset.selected"),"open:build-sdk");
      assert.ok(await clickVisibleSelector(send,".subtask-row:last-child .subtask-aside"));
      assert.equal(await read("document.body.dataset.selected"),"aside:run-tests");
      await pressEscape(send);
      await settleFrames(send);
      assert.equal(await read('document.activeElement.matches(".subtask-toggle[aria-expanded=false]")'),true);
      assert.equal(await read('document.querySelectorAll(".subtask-row").length'),0);
      assert.deepEqual(errors, []);
    }
  });
});
