import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

// Exercise the production status strip without mounting its polling effects.
registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

for (const accountOnly of [false, true]) {
  test(`one quota entry retains other providers' alerts (${accountOnly ? "account" : "live quota"})`, async () => {
    const { StatusQuotaStrip } = await import("../src/components/StatusQuotaStrip.tsx");
    const { setHostQuotasSnapshot } = await import("../src/lib/hostQuotasStore.ts");
    const hostId = "example";
    const codex = { provider: "codex", source: "codex" };
    setHostQuotasSnapshot(hostId, {
      quotas: [
        ...(accountOnly ? [] : [{ ...codex, label: "5h", usedPct: 61 }]),
        { provider: "claude", source: "claude", label: "5h", usedPct: 100 },
      ],
      accounts: accountOnly ? [{ ...codex, id: "example", status: "expired", quotaCount: 0 }] : [],
      updatedAt: 1,
      sources: ["codex", "claude"],
    });
    const html = renderToStaticMarkup(createElement(StatusQuotaStrip, { hostId, focusedAgent: { harness: "codex" } }));
    assert.equal(html.match(/<button\b/g)?.length, 1);
    assert.match(html, /Codex/);
    assert.match(html, accountOnly ? /data-account-only="true"/ : /剩 39%/);
    assert.doesNotMatch(html.replace(/<[^>]*>/g, ""), /全部\s*\d|\+\d/);
    assert.match(html, /v3-quota-overflow-alert-dot is-bad/);
    assert.match(html, /Claude 已耗尽/);
    assert.match(html, /点击展开 OAuth 订阅额度总览/);
  });
}

test("the compact composer keeps context and the lightning cache gauge independent of output speed", () => {
  const source = readFileSync(new URL("../src/views/AgentsView.tsx", import.meta.url), "utf8");
  const hud = source.slice(source.indexOf('className="composer-telemetry-group"')).split("</button>")[0];
  assert.match(hud, /composer-ctx-ring/);
  assert.match(hud, /cachePct !== null \? \([\s\S]*<Zap [\s\S]*composer-hud-cache-fill[\s\S]*Math\.round\(cachePct\)/);
  assert.doesNotMatch(hud, /\btps\b|formatOutputRate|fmtLatencyClean|composer-hud-lat/);
});

test("a narrow single quota chip can shrink its host label without clipping the trailing alert", () => {
  const css = readFileSync(new URL("../src/styles/shell.css", import.meta.url), "utf8");
  const chip = css.match(/\.v3-quota-chip\s*\{([^}]+)\}/)?.[1] ?? "";
  assert.match(chip, /flex:\s*0 1 auto/);
  assert.match(chip, /min-width:\s*0/);
  assert.match(css, /\.v3-quota-host-tag\s*\{[^}]*overflow:\s*hidden/);
  assert.match(css, /\.v3-quota-overflow-alert-dot\s*\{[^}]*flex-shrink:\s*0/);
});
