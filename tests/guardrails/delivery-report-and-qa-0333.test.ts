import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { seeded } from "../_seed.ts";
import { scanBrandHygiene, scanBrandText } from "../../scripts/verify/brand-hygiene-watchdog.mjs";
import * as qa from "../../scripts/verify/ui-qa-clickthrough.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const loadGate = () => import("../../scripts/verify/report-gate.mjs");
const forbidden = String.fromCharCode(79, 114, 99, 97);
const internal = String.fromCodePoint(0x4f0a, 0x5439);
const provider = String.fromCharCode(67, 104, 97, 116, 71, 80, 84);
const reportPath = "docs/reports/v1.2.3-delivery-report.html";

function scratch() {
  const dir = join(root, "dist");
  mkdirSync(dir, { recursive: true });
  return mkdtempSync(join(dir, "qa-check-"));
}

test("brand coverage scans reports, every release, shared and client source and assistant comments", () => {
  const dir = scratch();
  try {
    const files = [reportPath, "docs/releases/v0.1.0.md", "docs/releases/announcement.md", "apps/site/src/copy.js",
      "apps/desktop/src/panel.tsx", "apps/mobile/src/ui/row.tsx", "apps/relay/src/assistant/driver.ts",
      "apps/relay/src/assistant/prompts/context.md", "packages/protocol/src/nested/config.ts"];
    for (const file of files) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), `\n<!-- ${internal} -->\n`);
    }
    const { findings, scannedFiles } = scanBrandHygiene(dir);
    assert.equal(scannedFiles, files.length);
    assert.deepEqual(findings.map(f => f.file).sort(), files.sort());
    assert.ok(findings.every(f => f.line === 2));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("brand filtering distinguishes technical names from display copy, comments and encoded text", () => {
  const code = "packages/protocol/src/sample.ts";
  const key = provider.toLowerCase();
  const harness = String.fromCharCode(80, 114, 105, 109, 101, 32, 65, 103, 101, 110, 116);
  const design = String.fromCharCode(97, 108, 109, 97);
  const retired = String.fromCodePoint(0x963f, 0x58a8);
  assert.ok(scanBrandText(code, `// ${harness}`).length);
  assert.ok(scanBrandText(code, `const RETIRED_SERVER_DEFAULT = "${retired}"; show("${retired}")`).length);
  for (const technical of [`const RETIRED_SERVER_DEFAULT = "${retired}";`,
    `const entry = { prime: { label: "${harness}", glyph: "P" } };`,`const aliases = { ${key}: 'vendor', '${key}-api': 'vendor' };`,
    `if (slug.includes('${key}') || /(?:foo|${key})/.test(value)) use();`,
    `const flags = ['--${forbidden.toLowerCase()}', '--dot', '--compact'];`,
    `  ${design},`, `  ${design}?: boolean;`, `if (${design}) {`, `<Badge compact ${design} />`,
    `<div className="v3-dot-card qa-${forbidden.toLowerCase()}-label" />`]) {
    assert.deepEqual(scanBrandText(code, technical), []);
  }
  for (const phrase of [`// ${provider}`, `const x = '--dot'; // ${forbidden}`,
    `const title = '${forbidden}'`, `<span class="v3-dot-card">${forbidden}</span>`,
    `// ${design}`, `const name = '${design.toUpperCase()}'`,
    `<img alt="${forbidden}" />`, `// ${internal}`, `/* ${forbidden} */`, `// ${forbidden.toUpperCase()}`]) {
    assert.ok(scanBrandText(code, phrase).length, phrase);
  }
  for (const fragment of ["&#79;rca", "O&#x72;ca", "O\u200brca", "O<em>rc</em>a", String.fromCodePoint(0xff2f, 0xff52, 0xff43, 0xff41)]) {
    assert.ok(scanBrandText(reportPath, `<p>${fragment}</p>`).length, fragment);
  }
  assert.deepEqual(scanBrandText(reportPath, '<div class="v3-dot-card">已就绪</div>'), []);
  assert.ok(scanBrandText("apps/relay/src/assistant/copy.ts", `const prompt = '\\u4f0a\\u5439'`).length);
});

const sections = ["一、功能与用户意义", "二、文字与用户意义", "三、按钮/控件与用户意义"].map((title, index) =>
  ({ title, body: ["返回时自动找回草稿，可以接着写。", "显示同步时间，方便判断最新进度。", "点开详情就能看见上次改动。"][index], incomplete: false }));
const light = { label: "浅色模式", width: 1280, height: 800, digest: "one", brightness: 218 };
const dark = { ...light, label: "深色模式", digest: "two", brightness: 32 };
const evidence = { sections, images: [light, dark], external: [] };

test("report rejects missing, misplaced or hollow user benefits in each of the three sections", async () => {
  const { assertReportEvidence } = await loadGate();
  assert.doesNotThrow(() => assertReportEvidence(evidence));
  for (const [index, item] of sections.entries()) {
    for (const broken of [null, { ...item, body: " " }, { ...item, incomplete: true },
      { ...item, title: item.title.replace("与用户意义", "") }]) {
      const list = sections.map((s, i) => i === index ? broken : s).filter(Boolean);
      assert.throws(() => assertReportEvidence({ ...evidence, sections: list }), /section/);
    }
  }
  assert.throws(() => assertReportEvidence({ ...evidence, sections: sections.toReversed() }), /section/);
});

test("report rejects dependencies on external or missing assets", async () => {
  const { assertReportEvidence } = await loadGate();
  for (const reference of ["missing.png", "//host/image.png", "style.css", "data:text/plain,x"]) {
    assert.throws(() => assertReportEvidence({ ...evidence, external: [reference] }), /self-contained/);
  }
});

test("report requires two distinct decoded screenshots with correct light and dark labels", async () => {
  const { assertReportEvidence } = await loadGate();
  for (const images of [[], [light], [dark], [light, { ...dark, width: 0 }], [light, dark, { ...dark, digest: "" }],
    [light, { ...dark, label: "图二" }], [light, { ...dark, digest: light.digest }],
    [{ ...dark, label: "light" }, { ...light, label: "dark" }]]) {
    assert.throws(() => assertReportEvidence({ ...evidence, images }), /screenshot/);
  }
});

test("report branding rejects leaked names even in attributes and comments", async () => {
  const { checkReportSource } = await loadGate();
  const page = (text: string) => `<!doctype html><html><body>${text}</body></html>`;
  assert.doesNotThrow(() => checkReportSource(reportPath, page("交付说明")));
  for (const text of [`<!-- ${internal} -->`, `<img alt="${forbidden}">`, `<h1>${provider}</h1>`]) {
    assert.throws(() => checkReportSource(reportPath, page(text)), /brand/);
  }
  assert.throws(() => checkReportSource(reportPath, "plain text"), /HTML/);
  assert.throws(() => checkReportSource(reportPath, page("<h1>v1.2.2 交付报告</h1>")), /version/);
});

test("report CLI fails closed on a missing version or directory traversal", () => {
  for (const version of ["v9999.9999.9999", "../v0.0.1", "1.2"]) {
    const run = spawnSync(process.execPath, [join(root, "scripts/verify/report-gate.mjs"), "--version", version], { encoding: "utf8" });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /\[report\] FAIL.*(?:missing|version)/i);
  }
});

test("the repository version has a complete self-contained delivery report", () => {
  const run = spawnSync(process.execPath, [join(root, "scripts/verify/report-gate.mjs")], { cwd: root, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr || run.error?.message);
  assert.match(run.stdout, /\[report\] PASS docs\/reports\/v[\w.-]+-delivery-report\.html/);
});

test("report browser decodes embedded pixels and rejects invisible sections, dead images and third-party loads", async () => {
  const { inspectReport, assertReportEvidence } = await loadGate();
  await qa.withQaBrowser(undefined, async send => {
    const { result } = await send("Runtime.evaluate", { expression: `['white','black'].map(bg => {
      const c = document.createElement('canvas'); c.width = 320; c.height = 180;
      const ctx = c.getContext('2d'); ctx.fillStyle = bg; ctx.fillRect(0,0,320,180);
      ctx.fillStyle = 'gray'; ctx.fillRect(30,30,180,40); return c.toDataURL();
    })`, returnByValue: true });
    const [a, b] = result.value;
    const page = `<!doctype html><html><body>${sections.map(({title, body}) =>
      `<section><h2>${title}</h2><p>${body}</p></section>`).join("")}
      <figure><img src="${a}"><figcaption>浅色截图</figcaption></figure><img alt="深色截图" src="${b}"></body></html>`;
    const inspect = async (html: string) => assertReportEvidence(await inspectReport(send, html));
    await inspect(page);
    for (const changed of [page.replace(`<p>${sections[0].body}</p>`, "<table><thead><tr><th>功能</th><th>对用户的意义</th></tr></thead></table>"),
      page.replace(`<p>${sections[0].body}</p>`, "</section><p>这段内容在节外。</p><section>"),
      page.replace("<section>", "<section hidden>"), page.replace("<section>", "<section style='display:none'>"),
      page.replace("<h2>", "<!--<h2>").replace("</section>", "</section>-->"), page.replace(a, "data:image/png;base64,YQ=="),
      page.replace(b, a), page.replace(a, "./screen.png"), page.replace("<body>", '<body><link rel="stylesheet" href="screen.css">'),
      page.replace("<body>", "<body><style>body{background:url(./none.png)}</style>"),
      page.replace("<img ", '<img srcset="./missing.jpg 2x" '), page.replace("<body>", '<body><img src="" hidden>')]) {
      await assert.rejects(inspect(changed), /section|screenshot|self-contained/);
    }
  });
});

test("assistant centering rejects one pixel, asymmetric tabs and any intersection across 1,024 layouts", () => {
  const pick = seeded(0x0333);
  for (let i = 0; i < 1_024; i++) {
    const x = 350 + pick(620);
    const rect = (center: number, half = 25) => ({ left: center - half, right: center + half, top: 8, bottom: 36, hit: true });
    const tabs = [rect(x - 52), rect(x), rect(x + 52)];
    const check = (delta: number, buttons = tabs) => qa.auditAssistantNavigation({ bar: rect(x - delta, 300), center: rect(x, 80), tabs: buttons });
    const fraction = (1 + pick(255)) / 256;
    assert.doesNotThrow(() => check(fraction));
    assert.throws(() => check(1), /center/);
    assert.throws(() => check(-1), /center/);
    assert.throws(() => check(0, tabs.slice(1)), /three/);
    assert.throws(() => check(0, [tabs[0], rect(x + 1), tabs[2]]), /center|symmetr/);
    assert.throws(() => check(0, [rect(x - 50 + fraction), tabs[1], tabs[2]]), /overlap/);
    assert.throws(() => check(0, [tabs[0], { ...tabs[1], hit: false }, tabs[2]]), /obstruct/);
  }
});

test("drawer evidence rejects transient dialogs and panels outside the right drawer", () => {
  const valid = { modalCount: 0, modalAdded: 0, rightAligned: true, inside: true, changed: true };
  assert.doesNotThrow(() => qa.auditDrawer(valid));
  for (const key of Object.keys(valid)) {
    assert.throws(() => qa.auditDrawer({ ...valid, [key]: key.startsWith("modal") ? 1 : false }), /drawer|modal/);
  }
});

test("motion evidence needs a finite moving intermediate frame on the actual panel", () => {
  const motion = { duration: 160, property: "transform", intermediate: true, completed: true };
  assert.doesNotThrow(() => qa.auditMotion([motion]));
  for (const changes of [{ duration: 0 }, { duration: Infinity }, { property: "color" }, { completed: false }, { intermediate: false }]) {
    assert.throws(() => qa.auditMotion([{ ...motion, ...changes }]), /motion/);
  }
  assert.throws(() => qa.auditMotion([]), /motion/);
  assert.throws(() => qa.auditMotion([{ ...motion, kind: "CSSAnimation" }], true), /motion/);
  assert.doesNotThrow(() => qa.auditMotion([{ ...motion, kind: "CSSTransition" }], true));
});

test("live browser tracks drawer motion, same-turn modal insertion and a cancelled zero-frame transition", async () => {
  await qa.withQaBrowser(undefined, async send => {
    const probe = async (cancel: boolean) => {
      const { result, exceptionDetails } = await send("Runtime.evaluate", {
        awaitPromise: true, returnByValue: true, expression: `(async () => {
          document.body.innerHTML = '<aside style="opacity: 0; transition: opacity 320ms linear"></aside>';
          const el = document.querySelector('aside');
          getComputedStyle(el).opacity;
          (${qa.observeInteraction})("aside");
          el.style.opacity = '1';
          const pending = el.getAnimations();
          const finished = Promise.allSettled(pending.map(a => a.finished));
          if (${cancel}) {
            for (const cls of ['pk-modal', 'pk-dialog']) {
              const popup = document.createElement('div');
              popup.className = cls; document.body.append(popup); popup.remove();
            }
            for (const animation of pending) animation.cancel();
          }
          await finished;
          return window.finishQaProbe();
        })()` });
      if (exceptionDetails) throw new Error(exceptionDetails.text);
      return result.value;
    };
    const normal = await probe(false);
    assert.equal(normal.modalAdded, 0);
    assert.doesNotThrow(() => qa.auditMotion(normal.motion, true));
    const cancelled = await probe(true);
    assert.equal(cancelled.modalCount, 0);
    assert.equal(cancelled.modalAdded, 2);
    assert.throws(() => qa.auditMotion(cancelled.motion), /motion/);
  });
});
