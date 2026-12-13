import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  hasActiveChatTextSelection,
  isOtherEditableTarget,
  resolveChatCtrlCDomContext,
  shouldForwardChatCtrlC,
  type ChatCtrlCGuardInput,
} from "../src/lib/chatCtrlC.ts";

function baseInput(overrides: Partial<ChatCtrlCGuardInput> = {}): ChatCtrlCGuardInput {
  return {
    key: "c",
    code: "KeyC",
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    keyCode: 67,
    defaultPrevented: false,
    activeMode: "chat",
    visible: true,
    focused: true,
    hostOnline: true,
    isShell: false,
    exitedToShell: false,
    sessionEnded: false,
    viewingSubagent: false,
    hasBlockingOverlay: false,
    targetInsideChatPane: true,
    targetIsComposer: true,
    targetIsOtherEditable: false,
    targetIsDocumentBody: false,
    hasTextSelection: false,
    imeGuarded: false,
    ...overrides,
  };
}

describe("Issue #52 Bug 1: ChatUI Ctrl+C PTY forwarding", () => {
  it("forwards unmodified Ctrl+C with empty selection from composer, chat pane, or document body (enabling double Ctrl+C exit in idle/done/working)", () => {
    assert.equal(shouldForwardChatCtrlC(baseInput()), true);
    assert.equal(shouldForwardChatCtrlC(baseInput({ key: "C" })), true);
    assert.equal(shouldForwardChatCtrlC(baseInput({ key: "\x03", code: "KeyC" })), true);
    // Focus inside .chat-pane-layer (non-editable bubble/timeline)
    assert.equal(
      shouldForwardChatCtrlC(baseInput({ targetIsComposer: false, targetInsideChatPane: true })),
      true,
    );
    // Focus dropped to document.body while this ChatUI pane is active & focused
    assert.equal(
      shouldForwardChatCtrlC(
        baseInput({ targetIsComposer: false, targetInsideChatPane: false, targetIsDocumentBody: true }),
      ),
      true,
    );
  });

  it("preserves native Copy whenever text is selected in composer or chat timeline", () => {
    assert.equal(shouldForwardChatCtrlC(baseInput({ hasTextSelection: true })), false);

    const composerSelected = { tagName: "TEXTAREA", selectionStart: 2, selectionEnd: 8 };
    const composerCollapsed = { tagName: "TEXTAREA", selectionStart: 4, selectionEnd: 4 };
    const docNoWinSel = {
      activeElement: composerSelected,
      defaultView: { getSelection: () => ({ isCollapsed: true, toString: () => "" }) },
    };
    assert.equal(hasActiveChatTextSelection(composerSelected, composerSelected, docNoWinSel), true);
    assert.equal(
      hasActiveChatTextSelection(composerCollapsed, composerCollapsed, {
        activeElement: composerCollapsed,
        defaultView: { getSelection: () => ({ isCollapsed: true, toString: () => "" }) },
      }),
      false,
    );

    // Timeline text highlighted via window.getSelection() even if composer itself has collapsed caret
    const docTimelineSel = {
      activeElement: composerCollapsed,
      defaultView: { getSelection: () => ({ isCollapsed: false, toString: () => "selected log line" }) },
    };
    assert.equal(hasActiveChatTextSelection(composerCollapsed, composerCollapsed, docTimelineSel), true);
  });

  it("blocks modifiers, key repeat, IME composition, and already-handled events", () => {
    assert.equal(shouldForwardChatCtrlC(baseInput({ ctrlKey: false, metaKey: true })), false); // Cmd+C
    assert.equal(shouldForwardChatCtrlC(baseInput({ shiftKey: true })), false); // Ctrl+Shift+C
    assert.equal(shouldForwardChatCtrlC(baseInput({ altKey: true })), false); // Ctrl+Alt+C
    assert.equal(shouldForwardChatCtrlC(baseInput({ metaKey: true })), false); // Ctrl+Meta+C
    assert.equal(shouldForwardChatCtrlC(baseInput({ key: "v", code: "KeyV" })), false);
    assert.equal(shouldForwardChatCtrlC(baseInput({ repeat: true })), false);
    assert.equal(shouldForwardChatCtrlC(baseInput({ isComposing: true })), false);
    assert.equal(shouldForwardChatCtrlC(baseInput({ keyCode: 229 })), false);
    assert.equal(shouldForwardChatCtrlC(baseInput({ imeGuarded: true })), false);
    assert.equal(shouldForwardChatCtrlC(baseInput({ defaultPrevented: true })), false);
  });

  it("never steals Ctrl+C from terminal mode, unfocused split panes, offline/ended/shell/subagent states, or overlays", () => {
    assert.equal(shouldForwardChatCtrlC(baseInput({ activeMode: "term" })), false);
    assert.equal(shouldForwardChatCtrlC(baseInput({ visible: false })), false);
    assert.equal(shouldForwardChatCtrlC(baseInput({ focused: false })), false);
    assert.equal(shouldForwardChatCtrlC(baseInput({ hostOnline: false })), false);
    assert.equal(shouldForwardChatCtrlC(baseInput({ isShell: true })), false);
    assert.equal(shouldForwardChatCtrlC(baseInput({ exitedToShell: true })), false);
    assert.equal(shouldForwardChatCtrlC(baseInput({ sessionEnded: true })), false);
    assert.equal(shouldForwardChatCtrlC(baseInput({ viewingSubagent: true })), false);
    assert.equal(shouldForwardChatCtrlC(baseInput({ hasBlockingOverlay: true })), false);
  });

  it("never steals Ctrl+C from other inputs, file editors, xterm, PiP, or non-chat side panels", () => {
    const composer = { tagName: "TEXTAREA", selectionStart: 0, selectionEnd: 0 };
    const findInput = { tagName: "INPUT", selectionStart: 0, selectionEnd: 0 };
    const fileEditor = { tagName: "TEXTAREA", selectionStart: 0, selectionEnd: 0 };
    const richEdit = { tagName: "DIV", isContentEditable: true };
    const xtermInput = { tagName: "DIV", closest: (sel: string) => (sel.includes(".xterm") ? {} : null) };
    const pipNode = { tagName: "DIV", closest: (sel: string) => (sel.includes(".session-portal-pip") ? {} : null) };
    const sidebarNode = { tagName: "BUTTON", closest: () => null };
    const body = { tagName: "BODY" };

    assert.equal(isOtherEditableTarget(composer, composer, composer), false);
    assert.equal(isOtherEditableTarget(findInput, composer, findInput), true);
    assert.equal(isOtherEditableTarget(fileEditor, composer, fileEditor), true);
    assert.equal(isOtherEditableTarget(richEdit, composer, richEdit), true);
    assert.equal(isOtherEditableTarget(xtermInput, composer, xtermInput), true);

    const chatPane = {
      contains: (node: unknown) => node === composer || node === findInput,
    };

    // Find bar input inside chat pane -> blocked as other editable
    const findCtx = resolveChatCtrlCDomContext({
      target: findInput,
      chatPaneEl: chatPane,
      composerEl: composer,
      doc: { body, activeElement: findInput, querySelector: () => null, defaultView: null },
      shellOverlayOpen: false,
      localModalOpen: false,
    });
    assert.equal(shouldForwardChatCtrlC(baseInput(findCtx)), false);

    // Floating SessionPortalPiP -> blocked
    const pipCtx = resolveChatCtrlCDomContext({
      target: pipNode,
      chatPaneEl: { contains: () => true },
      composerEl: composer,
      doc: { body, activeElement: pipNode, querySelector: () => null, defaultView: null },
      shellOverlayOpen: false,
      localModalOpen: false,
    });
    assert.equal(shouldForwardChatCtrlC(baseInput(pipCtx)), false);

    // Search toolbar ([data-testid="pane-find-bar"] / role="search") toggle & nav buttons -> blocked
    const findToggleBtn = {
      tagName: "BUTTON",
      closest: (sel: string) =>
        sel.includes('[data-testid="pane-find-bar"]') || sel.includes('[role="search"]') ? {} : null,
    };
    const findBarBtnCtx = resolveChatCtrlCDomContext({
      target: findToggleBtn,
      chatPaneEl: { contains: () => true },
      composerEl: composer,
      doc: { body, activeElement: findToggleBtn, querySelector: () => null, defaultView: null },
      shellOverlayOpen: false,
      localModalOpen: false,
    });
    assert.equal(shouldForwardChatCtrlC(baseInput(findBarBtnCtx)), false);

    // Even if keydown target falls back to body while activeElement is inside pane-find-bar -> blocked
    const findBarActiveCtx = resolveChatCtrlCDomContext({
      target: body,
      chatPaneEl: { contains: () => true },
      composerEl: composer,
      doc: { body, activeElement: findToggleBtn, querySelector: () => null, defaultView: null },
      shellOverlayOpen: false,
      localModalOpen: false,
    });
    assert.equal(shouldForwardChatCtrlC(baseInput(findBarActiveCtx)), false);

    // Inline popover listbox/menu button inside chat pane -> blocked
    const listboxBtn = {
      tagName: "BUTTON",
      closest: (sel: string) => (sel.includes('[role="listbox"]') ? {} : null),
    };
    const listboxCtx = resolveChatCtrlCDomContext({
      target: listboxBtn,
      chatPaneEl: { contains: () => true },
      composerEl: composer,
      doc: { body, activeElement: listboxBtn, querySelector: () => null, defaultView: null },
      shellOverlayOpen: false,
      localModalOpen: false,
    });
    assert.equal(shouldForwardChatCtrlC(baseInput(listboxCtx)), false);

    // Sidebar button outside chat pane -> blocked
    const sidebarCtx = resolveChatCtrlCDomContext({
      target: sidebarNode,
      chatPaneEl: chatPane,
      composerEl: composer,
      doc: { body, activeElement: sidebarNode, querySelector: () => null, defaultView: null },
      shellOverlayOpen: false,
      localModalOpen: false,
    });
    assert.equal(shouldForwardChatCtrlC(baseInput(sidebarCtx)), false);

    // Open DOM dialog -> blocked
    const dialogCtx = resolveChatCtrlCDomContext({
      target: composer,
      chatPaneEl: chatPane,
      composerEl: composer,
      doc: { body, activeElement: composer, querySelector: () => ({ role: "dialog" }), defaultView: null },
      shellOverlayOpen: false,
      localModalOpen: false,
    });
    assert.equal(shouldForwardChatCtrlC(baseInput(dialogCtx)), false);
  });

  it("is wired into AgentsView without weakening canInterruptFocused", () => {
    const src = readFileSync(new URL("../src/views/AgentsView.tsx", import.meta.url), "utf8");
    assert.match(src, /import \{ resolveChatCtrlCDomContext, shouldForwardChatCtrlC \} from "\.\.\/lib\/chatCtrlC";/);
    assert.match(src, /ref=\{chatPaneRef\}/);
    assert.match(src, /sendKeysRef\.current\(\["ctrl\+c"\]\)/);
    assert.match(src, /canInterruptFocused\(agent\.status,/);
  });
});
