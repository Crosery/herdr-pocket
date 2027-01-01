import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { measureJourney } from "../../scripts/verify/quality/ux-journey.mjs";
import { UX_THEMES, UX_VIEWPORTS } from "../../scripts/verify/scorecard/chromeHarness.mjs";

function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pocket-journey-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dist = join(root, "apps", "desktop", "dist");
  mkdirSync(join(dist, "assets"), { recursive: true });
  return { root, dist };
}

test("missing build and unsupported transport fail before a browser can connect", async t => {
  const { root, dist } = workspace(t);
  const missing = await measureJourney(root);
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.cells, []);
  assert.equal(missing.interactionP95Ms, null);
  assert.match(missing.errors.join(), /index\.html/);

  writeFileSync(join(dist, "index.html"), '<script src="/assets/unsupported.js"></script>');
  writeFileSync(join(dist, "assets", "unsupported.js"), "throw new Error('must not execute');");
  const unsupported = await measureJourney(root);
  assert.equal(unsupported.ok, false);
  assert.deepEqual(unsupported.cells, []);
  assert.match(unsupported.errors.join(), /demo session transport/i);
});

// The root guardrail CI job runs before the desktop build. This tiny, interactive
// DOM fault fixture tests the probe itself in Chromium, never as product evidence.
test("trusted round-trip clicks, subpixel scrollport clipping, occlusion, session identity and runtime errors", async t => {
  const { root, dist } = workspace(t);
  const wide = UX_VIEWPORTS.find(v => v.label === "wide")!;
  writeFileSync(join(dist, "index.html"), `<!doctype html>
    <link rel="icon" href="data:,">
    <nav class="v3-sidebar">
      <button data-testid="mode-switch-assistant" id="entry"><span>Assistant</span></button>
      <button class="v3-agent selected" data-agent-key="selected" id="row">Session</button>
    </nav>
    <main class="v3-tabs-right" id="work">Workbench</main>
    <section data-testid="pure-assistant-stage" hidden id="stage">
      <div class="asst-composer-wrap"><textarea></textarea></div>
    </section>
    <script src="/assets/journey.js"></script>`);
  writeFileSync(join(dist, "assets", "journey.js"), `
    const session = JSON.parse(localStorage.getItem("herdr-pocket-client-session-v1"));
    if (session.server !== "demo://pocket") throw new Error("not in demo mode");
    const dark = matchMedia("(prefers-color-scheme: dark)").matches;
    const wide = innerWidth === ${wide.width};
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    const [entry, row, work, stage] = ["entry", "row", "work", "stage"].map(id => document.getElementById(id));

    function toggle(e, active) {
      if (!e.isTrusted) throw new Error("not a browser click");
      entry.setAttribute("aria-current", active ? "page" : "false");
      stage.hidden = !active;
      work.hidden = active;
    }
    entry.addEventListener("click", e => {
      toggle(e, true);
      if (wide && dark) {
        // Lose a fraction of one CSS pixel, still inside the viewport and center-hittable.
        stage.insertAdjacentHTML("beforeend", '<div class="scrollport" style="height:calc(2lh - 0.25px);overflow:auto">' +
          '<button style="font:inherit;display:block;height:2lh">Clipped</button></div>' +
          '<div style="position:relative"><button>Covered</button><div class="veil" style="position:absolute;inset:0"></div></div>' +
          '<button style="position:fixed;left:-0.25px;bottom:0">Outside viewport</button>');
      }
      if (!wide && dark) {
        const toast = document.createElement("div");
        toast.className = "toast-item";
        toast.textContent = "Not found";
        document.body.append(toast);
        toast.remove();
        console.error("fixture");
        fetch("/missing");
        queueMicrotask(() => { throw new Error("fixture"); });
      }
    });
    row.addEventListener("click", e => {
      toggle(e, false);
      if (!wide && !dark) row.dataset.agentKey = "different";
    });
  `);

  const result = await measureJourney(root);
  assert.equal(result.ok, false);
  assert.equal(result.cells.length, UX_VIEWPORTS.length * UX_THEMES.length);
  const cell = (label: string, theme: string) => {
    const reading = result.cells.find(c => c.viewportLabel === label && c.theme === theme);
    assert.ok(reading, result.errors.join("\n"));
    return reading;
  };
  const clean = cell("wide", "light");
  assert.equal(clean.ok, true, clean.errors.join("\n"));
  assert.deepEqual(clean.steps.map(step => step.state), ["workbench", "assistant", "restored"]);
  assert.ok(clean.steps.every(step => step.ms > 0 && step.totalControls > 0));
  const geometry = cell("wide", "dark");
  assert.equal(geometry.ok, false);
  const opened = geometry.steps.find(step => step.state === "assistant");
  assert.ok(opened, geometry.errors.join("\n"));
  assert.ok(opened.clipped.some(item => item.clipper === "scrollport" && item.bottom > item.bounds.y1));
  assert.ok(opened.clipped.some(item => item.clipper === "viewport" && item.left < 0));
  assert.ok(opened.occluded.some(item => item.coveredBy === "veil"));
  const mismatch = cell("narrow", "light");
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.errors.join(), /selected session changed/);
  assert.equal(result.interactionP95Ms, null, "do not present a partial click sample as a full P95");
  const runtime = cell("narrow", "dark");
  assert.equal(runtime.ok, false);
  for (const issue of ["console.error", "Uncaught page error", "HTTP 404", "Error toast"]) {
    assert.ok(runtime.errors.includes(issue), issue + " missing: " + runtime.errors.join("\n"));
  }
});
