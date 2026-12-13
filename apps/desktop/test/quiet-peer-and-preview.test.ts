import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

registerHooks({
  load(url, context, next) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});
const { PeerMessageRow } = await import("../src/components/PeerMessageRow.tsx");
const { SessionPortalPiP } = await import("../src/components/SessionPortalPiP.tsx");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { liveStore, settingsStore } = await import("../src/lib/store.ts");
const { ingestPortalStreamEvent } = await import("../src/lib/portalClient.ts");
const agent = { deviceId: "host", key: "host/hc:t1", sessionKey: "codex:new", status: "idle", title: "Test" };

test("a verified peer has one sender button and only adds disclosure for long messages", () => {
  liveStore.set({ agents: { host: [agent] } });
  for (const text of ["hello", "long message".repeat(15)]) {
    const row = {
      id: "msg",
      peer: { id: "one", sender: { agent: agent.key, sessionKey: agent.sessionKey } },
      messages: [{ id: "test", text }],
    };
    const html = renderToStaticMarkup(
      createElement(ToastProvider, null, createElement(PeerMessageRow, { row, origin: "host/hc:t2" })),
    );
    assert.match(html, /peer-sender/);
    assert.doesNotMatch(html, /lucide-reply|aria-label="回复|<textarea/);
    assert.equal((html.match(/<button\b/g) ?? []).length, text.length > 90 ? 2 : 1);
  }
});

test("read-only preview header actions use a single Pocket tooltip per button without native titles", () => {
  settingsStore.set({ portalDisplayMode: "fan" });
  const item = {
    id: "preview",
    hostId: agent.deviceId,
    agentKey: agent.key,
    kind: "window",
    windowId: "page",
    title: "Document preview",
    url: "https://pocket.example.com",
    egoSpace: { pagePreview: true, spaceName: "demo" },
    createdAt: 10,
    updatedAt: 10,
  };
  ingestPortalStreamEvent({ kind: "portal_event", action: "opened", item, at: 10 }, agent.deviceId);
  const html = renderToStaticMarkup(
    createElement(
      ToastProvider,
      null,
      createElement(SessionPortalPiP, { agent, mode: "term", onExpandPortal: () => {} }),
    ),
  );
  const buttons = html.match(/<button\b[^>]*>/g) ?? [];
  assert.equal(buttons.length, 6);
  for (const button of buttons) {
    assert.doesNotMatch(button, /\stitle=/);
    assert.match(button, /data-state="closed"/);
    assert.match(button, /aria-label=/);
  }
});

test("the multi-window toolbar has one compact count and no duplicated native titles", () => {
  const item = {
    hostId: agent.deviceId,
    agentKey: agent.key,
    kind: "window",
    title: "Other",
    createdAt: 11,
    updatedAt: 11,
  };
  settingsStore.set({ portalDisplayMode: "fan" });
  for (const id of ["preview", "second"]) {
    ingestPortalStreamEvent(
      { kind: "portal_event", action: "opened", item: { ...item, id, windowId: id }, at: 11 },
      agent.deviceId,
    );
  }
  const html = renderToStaticMarkup(
    createElement(
      ToastProvider,
      null,
      createElement(SessionPortalPiP, { agent, mode: "term", onExpandPortal: () => {} }),
    ),
  );
  const bar = html.split('aria-label="多窗口叠牌控制"')[1]?.split("session-portal-deck-stage")[0];
  assert.ok(bar);
  assert.doesNotMatch(bar, /\stitle=|悬停露头/);
  assert.ok((bar.match(/data-state="closed"/g) ?? []).length >= 5);
});

test("a tooltip preserves the entire human title without displaying query strings", async () => {
  const { formatPortalTooltipTitle } = await import("../src/lib/portalClient.ts");
  const title = "A detailed document title ".repeat(4).trim();
  assert.equal(formatPortalTooltipTitle({ kind: "window", title }), title);
  assert.doesNotMatch(
    formatPortalTooltipTitle({ kind: "browser", title: "https://pocket.example.com/login?token=private" }),
    /private/,
  );
});

test("adjacent toolbar hints release the previous trigger when the pointer moves straight to its neighbor", async () => {
  const { PocketTooltip } = await import("../src/components/PocketUI.tsx");
  const tooltip = PocketTooltip({ label: "Open", children: createElement("button") });
  assert.equal(tooltip.props.disableHoverableContent, true);
});

test("a global AI preview clears a right-hand portal even when owned by the other pane", async () => {
  const { sharedDockOffset } = await import("../src/lib/floatingDock.ts");
  const base = {
    aiBrowserCount: 0,
    aiBrowserHeight: 0,
    aiBrowserExpanded: false,
    portalCount: 1,
    urgentHandoff: false,
  };
  const left = { ...base, aiBrowserCount: 1, aiBrowserExpanded: true, aiBrowserHeight: 240, portalCount: 0 };
  const layersByAgent = { left, right: base };
  assert.ok(sharedDockOffset({ layersByAgent, tuckedByAgent: {} }, "right") >= 240);
  assert.equal(sharedDockOffset({ layersByAgent, tuckedByAgent: { left: true } }, "right"), 0);
  assert.equal(sharedDockOffset({ layersByAgent, tuckedByAgent: { right: true } }, "right"), 0);
});

test("live fps text has a separate heading so the controls cannot move when digits change", () => {
  settingsStore.set({ portalDisplayMode: "fan" });
  const item = {
    id: "preview",
    hostId: agent.deviceId,
    agentKey: agent.key,
    kind: "window",
    windowId: "page",
    title: "Document preview",
    url: "https://pocket.example.com",
    createdAt: 12,
    updatedAt: 12,
  };
  ingestPortalStreamEvent({ kind: "portal_event", action: "opened", item, at: 12 }, agent.deviceId);
  const html = renderToStaticMarkup(
    createElement(
      ToastProvider,
      null,
      createElement(SessionPortalPiP, { agent, mode: "term", onExpandPortal: () => {} }),
    ),
  );
  assert.match(
    html,
    /class="session-portal-pip-heading"[^>]*>[^]*?class="session-portal-pip-badge"[^]*?<\/div>\s*<button/,
  );
  const css = readFileSync(new URL("../src/styles/app.css", import.meta.url), "utf8");
  assert.match(css, /\.session-portal-pip-heading\s*\{[^}]*flex-basis: 100%/);
});

test("both browser toolbars have focusable state-specific history and more hints", () => {
  for (const toolbar of ["AiBrowserTabPane", "BrowserParityToolbar"]) {
    const source = readFileSync(new URL(`../src/components/${toolbar}.tsx`, import.meta.url), "utf8");
    for (const ref of ["historyBtnRef", "moreBtnRef"]) {
      const tag = source.match(new RegExp(`<[^<>]*ref=\\{${ref}\\}[^<>]*>`))?.[0] ?? "";
      assert.match(tag, /^<PocketIconButton/);
      assert.match(tag, /aria-expanded=/);
      assert.match(tag, /tooltip=\{[^}]*\?/);
      assert.doesNotMatch(tag, /\stitle=/);
    }
  }
});
