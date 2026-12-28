import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PortalItem } from "@herdr-pocket/protocol";
import { reconcilePortalItemsForHost, resetPortalClientStateForTest } from "../src/lib/portalClient.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(THIS_DIR, "..");
const DESKTOP_SRC = path.resolve(DESKTOP_ROOT, "src");
const PROTO_URL = pathToFileURL(path.resolve(DESKTOP_ROOT, "../../packages/protocol/src/index.ts")).href;
const req = createRequire(path.resolve(DESKTOP_ROOT, "package.json"));
const ts = req("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return nextResolve(PROTO_URL, context);
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL?.startsWith("file://")
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const ext of [".ts", ".tsx"]) {
        const candidate = new URL(base.href + ext);
        if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context);
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file://") && url.endsWith(".tsx")) {
      const src = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(src, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    return nextLoad(url, context);
  },
});

const {
  PortalCuOwnershipBar,
  applyOptimisticCuOwnership,
  canPerformPortalCuAction,
} = await import("../src/components/PortalCuOwnershipBar.tsx");

describe("T-014 Desktop: Virtual cursor alignment, stage overlay gating, ownership UX & non-stream cursor clock sync", () => {
  test("PortalCuOwnershipBar allows 1-click resume from agentHandoff, displays handoffReason, exposes local passthrough toggle, and guards stoppedByPerson", () => {
    assert.equal(canPerformPortalCuAction("agentWorking", "takeover"), true);
    assert.equal(canPerformPortalCuAction("agentWorking", "resume"), false);
    assert.equal(canPerformPortalCuAction("agentHandoff", "takeover"), true);
    assert.equal(canPerformPortalCuAction("agentHandoff", "resume"), true);
    assert.equal(canPerformPortalCuAction("user", "resume"), true);
    assert.equal(canPerformPortalCuAction("stoppedByPerson", "takeover"), false);
    assert.equal(canPerformPortalCuAction("stoppedByPerson", "resume"), false);
    assert.equal(canPerformPortalCuAction("stoppedByPerson", "stop"), false);

    // 1) agentHandoff renders handoffReason + both 接管 and 1-click 继续执行
    const handoffHtml = renderToStaticMarkup(
      React.createElement(PortalCuOwnershipBar, {
        cu: {
          sessionId: "cu-1",
          platform: "macos",
          mode: "background",
          ownership: "agentHandoff",
          targetApp: "Notes",
          handoffReason: "请先完成二次验证",
          upstreamVersion: "0.9.5",
          upstreamRepoUrl: "https://github.com/Daily-AC/opencu",
        },
        testIdPrefix: "portal-modal",
        busy: false,
        isLocalPhysicalWindow: false,
        controlMode: "view",
        onToggleLocalPassthrough: () => {},
        onAction: () => {},
      }),
    );
    assert.match(handoffHtml, /data-testid="portal-modal-cu-reason"/);
    assert.match(handoffHtml, /请先完成二次验证/);
    assert.match(handoffHtml, /接管/);
    assert.match(handoffHtml, /继续执行/);

    // 2) user ownership on local physical window renders 本机只读 · 开启透传 in modal prefix too
    const userLocalHtml = renderToStaticMarkup(
      React.createElement(PortalCuOwnershipBar, {
        cu: {
          sessionId: "cu-1",
          platform: "macos",
          mode: "background",
          ownership: "user",
          targetApp: "Notes",
          upstreamVersion: "0.9.5",
          upstreamRepoUrl: "https://github.com/Daily-AC/opencu",
        },
        testIdPrefix: "portal-modal",
        busy: false,
        isLocalPhysicalWindow: true,
        controlMode: "view",
        onToggleLocalPassthrough: () => {},
        onAction: () => {},
      }),
    );
    assert.match(userLocalHtml, /data-testid="portal-modal-cu-local-passthrough"/);
    assert.match(userLocalHtml, /本机只读 · 开启透传/);
    assert.match(userLocalHtml, /交还 AI/);

    // 3) stoppedByPerson renders stopped note & zero takeover/resume/stop buttons
    const stoppedHtml = renderToStaticMarkup(
      React.createElement(PortalCuOwnershipBar, {
        cu: {
          sessionId: "cu-1",
          platform: "macos",
          mode: "background",
          ownership: "stoppedByPerson",
          stopCode: "STOPPED_BY_PERSON",
          upstreamVersion: "0.9.5",
          upstreamRepoUrl: "https://github.com/Daily-AC/opencu",
        },
        testIdPrefix: "portal-tab",
        busy: false,
        isLocalPhysicalWindow: false,
        controlMode: "view",
        onToggleLocalPassthrough: () => {},
        onAction: () => {},
      }),
    );
    assert.match(stoppedHtml, /data-testid="portal-tab-cu-stopped-note"/);
    assert.doesNotMatch(stoppedHtml, />(?:接管|交还 AI|继续执行|停止)</);

    // 4) Optimistic ownership update clears cursor on user/stop and clears handoffReason
    const baseItem: PortalItem = {
      id: "ptl-cu-1",
      hostId: "host-a",
      kind: "window",
      title: "Notes",
      canInteract: true,
      createdAt: 1000,
      updatedAt: 1000,
      computerUse: {
        sessionId: "cu-1",
        platform: "macos",
        mode: "background",
        ownership: "agentHandoff",
        handoffReason: "需要确认",
        cursor: { x: 500, y: 500, viewportW: 1000, viewportH: 1000, op: "click", label: "点击", at: 1000 },
        upstreamVersion: "0.9.5",
        upstreamRepoUrl: "https://github.com/Daily-AC/opencu",
      },
    };
    const taken = applyOptimisticCuOwnership(baseItem, "user");
    assert.equal(taken.computerUse?.ownership, "user");
    assert.equal(taken.computerUse?.cursor, undefined);
    assert.equal(taken.computerUse?.handoffReason, undefined);
  });

  test("ai-browser.css keeps right-edge cursor tip anchored at (0,0) and PortalRemoteStage gates overlay on hasLiveFrame", () => {
    const css = readFileSync(path.join(DESKTOP_SRC, "styles/ai-browser.css"), "utf8");
    assert.doesNotMatch(
      css,
      /\.aib-ghost-pointer\.is-pill-left\s*\{[^}]*flex-direction:\s*row-reverse/,
      "is-pill-left must NOT use flex-direction: row-reverse (shifts SVG cursor tip off click target)",
    );
    assert.match(css, /\.aib-ghost-pointer\.is-pill-left\s+\.aib-ghost-pill\s*\{[^}]*right:\s*22px/);

    const stageSrc = readFileSync(path.join(DESKTOP_SRC, "components/PortalRemoteStage.tsx"), "utf8");
    assert.match(stageSrc, /\{hasLiveFrame && renderStageOverlay \? renderStageOverlay\(stageFrameRect\) : null\}/);
  });

  test("portalClient.reconcilePortalItemsForHost normalizes cross-host skewed cursor clocks on non-stream snapshots", () => {
    resetPortalClientStateForTest();
    const now = Date.now();
    const futureSkewedAt = now + 3_600_000;
    const reconciled = reconcilePortalItemsForHost({}, "host-remote", [
      {
        id: "ptl-cu-skew",
        hostId: "host-remote",
        kind: "window",
        title: "Notes",
        canInteract: true,
        createdAt: now,
        updatedAt: now,
        computerUse: {
          sessionId: "cu-skew",
          platform: "macos",
          mode: "background",
          ownership: "agentWorking",
          cursor: { x: 400, y: 300, viewportW: 1000, viewportH: 1000, op: "click", label: "点击", at: futureSkewedAt },
          upstreamVersion: "0.9.5",
          upstreamRepoUrl: "https://github.com/Daily-AC/opencu",
        },
      },
    ]);
    const cursorAt = reconciled["ptl-cu-skew"]?.computerUse?.cursor?.at ?? 0;
    assert.ok(
      Math.abs(cursorAt - now) < 5_000,
      `expected skewed cursor timestamp to be normalized near local clock, got delta=${cursorAt - now}ms`,
    );
  });
});
