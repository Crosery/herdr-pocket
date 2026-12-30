/**
 * T-093 Permanent UI regression test:
 * Verifies the right-rail companion card (`AssistantDotCompanionCard` / `CompanionUtilityRows`)
 * completely omits the removed memo/memory row, count badge, empty `rc-bank` / `dot-utility-bar`
 * placeholder, and dead memo/memory store subscriptions across wide & narrow stage widths, while
 * keeping identity edit, browser/plugins abilities, device summary, and BotTeamRosterSection intact.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const VIRTUAL_REACT_DOM_URL = new URL("./__virtual_t093_react_dom.mjs", import.meta.url).href;
const VIRTUAL_RADIX_DIALOG_URL = new URL("./__virtual_t093_radix_dialog.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) return { url: `virtual-t093-xterm:${specifier}`, shortCircuit: true };
    if (specifier === "monaco-editor" || specifier.startsWith("monaco-editor/")) {
      return { url: `virtual-t093-monaco:${specifier}`, shortCircuit: true };
    }
    if (specifier === "react-dom" && context.parentURL?.includes("/src/")) {
      return { url: VIRTUAL_REACT_DOM_URL, shortCircuit: true };
    }
    if (specifier === "@radix-ui/react-dialog") {
      return { url: VIRTUAL_RADIX_DIALOG_URL, shortCircuit: true };
    }
    if (specifier === "@radix-ui/react-portal") {
      return { url: "virtual-t093-radix-portal:", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === VIRTUAL_REACT_DOM_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source:
          'import * as RD from "react-dom"; export * from "react-dom"; export const createPortal = (node) => node; export default { ...RD, createPortal };',
      };
    }
    if (url === VIRTUAL_RADIX_DIALOG_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          import React from "react";
          const Ctx = React.createContext(false);
          export const Root = ({ open, children }) => React.createElement(Ctx.Provider, { value: Boolean(open) }, children);
          export const Portal = ({ children }) => React.useContext(Ctx) ? React.createElement(React.Fragment, null, children) : null;
          export const Overlay = ({ children, ...p }) => React.createElement("div", p, children);
          export const Content = ({ children, ...p }) => React.createElement("div", { role: "dialog", ...p }, children);
          export const Title = ({ children, ...p }) => React.createElement("h2", p, children);
          export const Description = ({ children, ...p }) => React.createElement("p", p, children);
          export const Close = ({ children, asChild, ...p }) => asChild ? children : React.createElement("button", { type: "button", ...p }, children);
          export const Trigger = ({ children, asChild, ...p }) => asChild ? children : React.createElement("button", { type: "button", ...p }, children);
        `,
      };
    }
    if (url === "virtual-t093-radix-portal:") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export const Portal = ({ children }) => children; export const Root = Portal; export default { Portal, Root };",
      };
    }
    if (url.startsWith("virtual-t093-xterm:")) {
      return { format: "module", shortCircuit: true, source: "export class Terminal {} export default {};" };
    }
    if (url.startsWith("virtual-t093-monaco:")) {
      return { format: "module", shortCircuit: true, source: "export default {}; export const editor = {};" };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx")) {
      const code = fs.readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(code, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

describe("T-093 Right-rail companion card omits removed memo/memory row and empty placeholder", () => {
  test("renders zero memo/memory row, count, or empty rc-bank placeholder across wide and narrow widths while preserving abilities, devices, and team roster", async () => {
    const React = (await import("react")).default;
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { AssistantDotCompanionCard } = await import("../src/components/AssistantInlineWorkspace.tsx");
    const { ToastProvider } = await import("../src/components/PocketUI.tsx");
    const { assistantMemoryStore, assistantStore } = await import("../src/lib/assistant.ts");
    const { phoneMemoStore } = await import("../src/lib/phoneMemoStore.ts");
    const { projectBotStore } = await import("../src/lib/projectBotClient.ts");

    const prevAsst = assistantStore.get();
    const prevMem = assistantMemoryStore.get();
    const prevMemo = phoneMemoStore.get();
    const prevBot = projectBotStore.get();
    try {
      assistantStore.set({
        ...prevAsst,
        loaded: true,
        ready: true,
        busy: false,
        memorySummary: { totalNodes: 42 } as never,
      });
      assistantMemoryStore.set({
        ...prevMem,
        stats: { totalNodes: 42 } as never,
      });
      phoneMemoStore.set({
        ...prevMemo,
        loaded: true,
        assistantId: "main",
        memos: [
          {
            id: "memo-1",
            assistantId: "main",
            title: "测试备忘",
            content: "正文",
            createdAt: 1,
            updatedAt: 1,
            deletedAt: null,
          } as never,
        ],
      });
      projectBotStore.set({
        ...prevBot,
        overview: {
          generatedAt: 1,
          llmCalls: 0,
          activeProjectId: null,
          totalProjects: 0,
          totals: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
          projects: [],
        },
      });

      for (const stageWidth of [1440, 1172, 960]) {
        const html = renderToStaticMarkup(
          React.createElement(
            ToastProvider,
            null,
            React.createElement(AssistantDotCompanionCard, {
              visible: true,
              stageWidth,
              onSelectSpace: () => {},
              onOpenBrowserHub: () => {},
              onClose: () => {},
              onCall: () => {},
            }),
          ),
        );

        // Must NOT render the removed right-rail memo/memory row, count, or empty wrapper!
        assert.equal(html.includes('data-testid="dot-quick-memories"'), false);
        assert.equal(html.includes('data-testid="dot-quick-memories-count"'), false);
        assert.equal(html.includes('data-testid="dot-utility-bar"'), false);
        assert.equal(html.includes("rc-bank"), false);
        assert.equal(html.includes("rc-ticket"), false);
        assert.equal(html.includes("备忘录"), false);
        assert.equal(html.includes("记忆 ·"), false);

        // Must preserve core right-rail controls and team roster cleanly below!
        assert.ok(html.includes('data-testid="dot-card-close-btn"'));
        assert.ok(html.includes('data-testid="dot-current-identity"'));
        assert.ok(html.includes('data-testid="dot-edit-profile-btn"'));
        assert.ok(html.includes('data-testid="dot-browser-row"'));
        assert.ok(html.includes('data-testid="dot-plugins-row"'));
        assert.ok(html.includes('data-testid="dot-device-section"'));
        assert.ok(html.includes('data-testid="bot-team-empty-add-btn"'));
      }
    } finally {
      assistantStore.set(prevAsst);
      assistantMemoryStore.set(prevMem);
      phoneMemoStore.set(prevMemo);
      projectBotStore.set(prevBot);
    }
  });
});
