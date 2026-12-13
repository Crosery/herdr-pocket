import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  createLogicalHistory,
  extractLogicalPlainTextPaste,
  popLogicalRedo,
  popLogicalUndo,
  pushLogicalUndo,
  runGuardedLogicalCut,
  shouldUseLogicalEditorSelectAll,
} from "../src/lib/editorLogicalEdit.ts";

describe("Large editor guarded async Cmd+X cut and Cmd+Z undo safety", () => {
  const largeHtml = "<div>0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ</div>\n".repeat(6500);

  test("denied or throwing clipboard write preserves 100% of the draft (0 bytes lost)", async () => {
    let draft = largeHtml;
    let cutCalled = false;

    const outcomeFalse = await runGuardedLogicalCut({
      snapshot: draft,
      cutGen: 1,
      tabKey: "/tmp/big.html",
      writeClipboard: async () => false,
      isStillMounted: () => true,
      isStillEditingSameTab: (k) => k === "/tmp/big.html",
      getCurrentGen: () => 1,
      getCurrentDraft: () => draft,
      applyCut: () => {
        cutCalled = true;
        draft = "";
      },
    });
    assert.equal(outcomeFalse, "copy_failed");
    assert.equal(cutCalled, false);
    assert.equal(draft.length, largeHtml.length);

    const outcomeThrow = await runGuardedLogicalCut({
      snapshot: draft,
      cutGen: 2,
      tabKey: "/tmp/big.html",
      writeClipboard: async () => {
        throw new Error("clipboard permission denied");
      },
      isStillMounted: () => true,
      isStillEditingSameTab: (k) => k === "/tmp/big.html",
      getCurrentGen: () => 2,
      getCurrentDraft: () => draft,
      applyCut: () => {
        cutCalled = true;
        draft = "";
      },
    });
    assert.equal(outcomeThrow, "copy_failed");
    assert.equal(cutCalled, false);
    assert.equal(draft, largeHtml);
  });

  test("late-resolving clipboard write after user edit, tab switch, or unmount never clears the newer draft", async () => {
    let resolveWrite!: (ok: boolean) => void;
    let draft = largeHtml;
    let gen = 1;
    let activeTab = "/tmp/big.html";
    let editing = true;
    let mounted = true;

    const pendingEdit = runGuardedLogicalCut({
      snapshot: draft,
      cutGen: gen,
      tabKey: activeTab,
      writeClipboard: () => new Promise((r) => { resolveWrite = r; }),
      isStillMounted: () => mounted,
      isStillEditingSameTab: (k) => editing && activeTab === k,
      getCurrentGen: () => gen,
      getCurrentDraft: () => draft,
      applyCut: () => { draft = ""; },
    });

    // User edits while clipboard write is still in flight
    draft = `${largeHtml}<!-- edited -->`;
    gen += 1;
    resolveWrite(true);
    const out1 = await pendingEdit;
    assert.equal(out1, "stale_gen");
    assert.ok(draft.endsWith("<!-- edited -->"));

    // Late write after switching to another file tab
    let resolveTab!: (ok: boolean) => void;
    const snap2 = draft;
    const cutGen2 = ++gen;
    const pendingTab = runGuardedLogicalCut({
      snapshot: snap2,
      cutGen: cutGen2,
      tabKey: "/tmp/big.html",
      writeClipboard: () => new Promise((r) => { resolveTab = r; }),
      isStillMounted: () => mounted,
      isStillEditingSameTab: (k) => editing && activeTab === k,
      getCurrentGen: () => gen,
      getCurrentDraft: () => draft,
      applyCut: () => { draft = ""; },
    });
    activeTab = "/tmp/other.html";
    resolveTab(true);
    assert.equal(await pendingTab, "stale_context");
    assert.equal(draft, snap2);

    // Late write after unmount
    activeTab = "/tmp/big.html";
    let resolveUnmount!: (ok: boolean) => void;
    const cutGen3 = ++gen;
    const pendingUnmount = runGuardedLogicalCut({
      snapshot: snap2,
      cutGen: cutGen3,
      tabKey: "/tmp/big.html",
      writeClipboard: () => new Promise((r) => { resolveUnmount = r; }),
      isStillMounted: () => mounted,
      isStillEditingSameTab: (k) => editing && activeTab === k,
      getCurrentGen: () => gen,
      getCurrentDraft: () => draft,
      applyCut: () => { draft = ""; },
    });
    mounted = false;
    resolveUnmount(true);
    assert.equal(await pendingUnmount, "stale_unmounted");
    assert.equal(draft, snap2);
  });

  test("successful Cmd+X cut clears draft only after confirmation and Cmd+Z / Cmd+Shift+Z round-trip exact 500 KiB content", async () => {
    let draft = largeHtml;
    let history = createLogicalHistory();
    let gen = 1;
    assert.equal(shouldUseLogicalEditorSelectAll(draft), true);

    const outcome = await runGuardedLogicalCut({
      snapshot: draft,
      cutGen: gen,
      tabKey: "/tmp/big.html",
      writeClipboard: async () => true,
      isStillMounted: () => true,
      isStillEditingSameTab: (k) => k === "/tmp/big.html",
      getCurrentGen: () => gen,
      getCurrentDraft: () => draft,
      applyCut: (snap) => {
        gen += 1;
        history = pushLogicalUndo(history, snap, "");
        draft = "";
      },
    });
    assert.equal(outcome, "cut");
    assert.equal(draft, "");

    // Cmd+Z restores exact 500 KiB document
    const undone = popLogicalUndo(history, draft);
    assert.equal(undone.matched, true);
    draft = undone.nextDraft;
    history = undone.history;
    assert.equal(draft, largeHtml);

    // Cmd+Shift+Z redoes the cut cleanly
    const redone = popLogicalRedo(history, draft);
    assert.equal(redone.matched, true);
    draft = redone.nextDraft;
    history = redone.history;
    assert.equal(draft, "");
  });

  test("non-text (HTML-only / image-only) paste never wipes logical-all-selected draft, and Copy All stays fixed left of selection badge", () => {
    const htmlOnly = {
      types: ["text/html"],
      getData: (t: string) => (t === "text/html" ? "<b>bold</b>" : ""),
    };
    const imgOnly = {
      types: ["Files", "image/png"],
      getData: () => "",
    };
    const plain = {
      types: ["text/plain", "text/html"],
      getData: (t: string) => (t === "text/plain" ? "replacement" : "<p>replacement</p>"),
    };
    assert.equal(extractLogicalPlainTextPaste(htmlOnly), null);
    assert.equal(extractLogicalPlainTextPaste(imgOnly), null);
    assert.equal(extractLogicalPlainTextPaste(plain), "replacement");

    const wbSrc = readFileSync(new URL("../src/views/WorkbenchView.tsx", import.meta.url), "utf8");
    const copyPos = wbSrc.indexOf('data-testid="viewer-editor-copy-all"');
    const badgePos = wbSrc.indexOf('data-testid="viewer-editor-all-selected"');
    assert.ok(copyPos > 0 && badgePos > copyPos, "Copy All button must sit before the transient selection badge so blur never shifts its click target");
  });
});
