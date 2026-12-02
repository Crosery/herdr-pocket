/**
 * Failing-First Unit & Static-Contract Suite:
 *   - B-UI-01: Chinese IME composition (isComposing / keyCode === 229) across pure helpers & all 7 browser UI handlers
 *   - Dogfood #3 client: AiBrowserTabPane viewport replay on ownership change + removal of 30s blackout
 *   - Dogfood #4 client: AiBrowserTabPane annotate hover & pollScroll single-flight + coalescing + readOnly: true eval
 *   - Dogfood #5 client: PortalRemoteStage cursor diagnostic log dedup omitting resolvedRemoteCursor
 *   - B-UI-02: Stale async response guards in AiBrowserTabPane, useBrowserParityController, and CookieImport
 *   - B-UI-03: Rapid double-click duplicate space creation guards in BrowserSpacesHub
 *   - B-UI-04: BrowserSpacesHub SpacePreviewCard skips canvas getImageData on live portal stream frames
 *   - B-UI-05: useBrowserParityController zero side effects inside React setState updaters (StrictMode safety)
 *   - B-UI-06: BrowserMarkupOverlay <img> onError state + fallback for corrupt/0-byte screenshots
 *
 * Run from apps/desktop:
 *   pnpm --dir apps/desktop exec node --import ./test/_loader.mjs --test test/browserImeAndAsyncRaces.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import * as browserMarkup from "../src/lib/browserMarkup.ts";
import * as browserUx from "../src/lib/browserUx.ts";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(path.dirname(THIS_FILE), "..");

function readDesktopSrc(relFromSrc: string): string {
  return readFileSync(path.resolve(DESKTOP_ROOT, "src", relFromSrc), "utf8");
}

function parseSource(source: string, fileName: string): ts.SourceFile {
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX);
}

/** Extracts the exact source text of a named variable initializer or function declaration. */
function extractNamedDeclText(source: string, fileName: string, name: string): string | null {
  const sf = parseSource(source, fileName);
  let found: string | null = null;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) {
      found = source.slice(node.getStart(sf), node.getEnd());
      return;
    }
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) {
      found = source.slice(node.getStart(sf), node.getEnd());
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** Extracts all `useEffect(...)` call expressions whose body matches `predicate`. */
function findUseEffectsMatching(source: string, fileName: string, predicate: (body: string) => boolean): string[] {
  const sf = parseSource(source, fileName);
  const matches: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "useEffect"
    ) {
      const text = source.slice(node.getStart(sf), node.getEnd());
      if (predicate(text)) matches.push(text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return matches;
}

/** Finds a JSX element matching `tagName` and optional attribute substring, returning its `onKeyDown` attribute text. */
function findJsxAttrOnElement(
  source: string,
  fileName: string,
  tagName: string,
  attrName: string,
  elementPredicate?: (elemText: string) => boolean,
): string | null {
  const sf = parseSource(source, fileName);
  let found: string | null = null;
  const checkAttrs = (elemNode: ts.JsxOpeningLikeElement) => {
    const tName = elemNode.tagName.getText(sf);
    if (tName !== tagName) return;
    const elemText = source.slice(elemNode.getStart(sf), elemNode.getEnd());
    if (elementPredicate && !elementPredicate(elemText)) return;
    for (const prop of elemNode.attributes.properties) {
      if (ts.isJsxAttribute(prop) && prop.name.getText(sf) === attrName) {
        found = source.slice(prop.getStart(sf), prop.getEnd());
        return;
      }
    }
  };
  const visit = (node: ts.Node) => {
    if (found) return;
    if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
      checkAttrs(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** Verifies a keyboard handler snippet guards Chinese IME composition (helper call OR both isComposing & keyCode 229). */
function hasFullImeGuard(handlerText: string): boolean {
  if (/\bisImeComposingEvent\s*\(/.test(handlerText)) return true;
  const checksComposing = /\bisComposing\b/.test(handlerText);
  const checks229 = /\bkeyCode\s*===?\s*229\b|\b229\s*===?\s*[A-Za-z0-9_.]*keyCode\b/.test(handlerText);
  return checksComposing && checks229;
}

// ---------------------------------------------------------------------------
// B-UI-01: Chinese IME Composition Protection
// ---------------------------------------------------------------------------

describe("B-UI-01: Chinese IME composition safety across pure helpers and all 7 UI handlers", () => {
  test("B-UI-01a: runtime isImeComposingEvent, handleFindKeyAction, and handleMarkupGlobalKeyDown ignore IME composition events while preserving protected tests", () => {
    // 1. Exported isImeComposingEvent helper in browserUx.ts
    const isImeComposingEvent = (browserUx as Record<string, unknown>).isImeComposingEvent as
      | ((e: {
          isComposing?: boolean;
          keyCode?: number;
          nativeEvent?: { isComposing?: boolean; keyCode?: number };
        }) => boolean)
      | undefined;

    assert.equal(
      typeof isImeComposingEvent,
      "function",
      "apps/desktop/src/lib/browserUx.ts must export isImeComposingEvent(e)",
    );

    assert.equal(isImeComposingEvent({ isComposing: true }), true);
    assert.equal(isImeComposingEvent({ keyCode: 229 }), true);
    assert.equal(isImeComposingEvent({ isComposing: false, keyCode: 229 }), true);
    assert.equal(isImeComposingEvent({ nativeEvent: { isComposing: true } }), true);
    assert.equal(isImeComposingEvent({ nativeEvent: { isComposing: false, keyCode: 229 } }), true);
    assert.equal(isImeComposingEvent({ isComposing: false, keyCode: 13 }), false);
    assert.equal(
      isImeComposingEvent({ isComposing: false, keyCode: 27, nativeEvent: { isComposing: false, keyCode: 27 } }),
      false,
    );
    assert.equal(isImeComposingEvent({}), false);

    // 2. handleFindKeyAction must ignore Enter/Escape during IME composition (isComposing or keyCode === 229)
    const findState = browserUx.setFindQuery(browserUx.openFindInPage(browserUx.createFindInPageState(0)), "搜索");
    const findEnterComposing = browserUx.handleFindKeyAction(
      findState,
      { key: "Enter", isComposing: true } as Parameters<typeof browserUx.handleFindKeyAction>[1],
    );
    assert.equal(
      findEnterComposing.action,
      "none",
      "handleFindKeyAction must return action:'none' on Enter during IME composition",
    );
    const findEnter229 = browserUx.handleFindKeyAction(
      findState,
      { key: "Enter", keyCode: 229 } as Parameters<typeof browserUx.handleFindKeyAction>[1],
    );
    assert.equal(
      findEnter229.action,
      "none",
      "handleFindKeyAction must return action:'none' on keyCode 229 Enter",
    );
    const findEscComposing = browserUx.handleFindKeyAction(
      findState,
      { key: "Escape", isComposing: true } as Parameters<typeof browserUx.handleFindKeyAction>[1],
    );
    assert.equal(
      findEscComposing.action,
      "none",
      "handleFindKeyAction must NOT close Find bar on Escape during IME composition",
    );
    assert.equal(findEscComposing.nextState.open, true);

    const findEsc229 = browserUx.handleFindKeyAction(
      findState,
      { key: "Escape", keyCode: 229 } as Parameters<typeof browserUx.handleFindKeyAction>[1],
    );
    assert.equal(findEsc229.action, "none");
    assert.equal(findEsc229.nextState.open, true);

    // Non-composing Find keys continue working normally
    assert.equal(browserUx.handleFindKeyAction(findState, { key: "Enter" }).action, "next");
    assert.equal(browserUx.handleFindKeyAction(findState, { key: "Escape" }).action, "close");

    // 3. handleMarkupGlobalKeyDown must ignore Escape when IME is composing (zero conflict with protected browser-markup-bugs.test.ts:879)
    const markupWithText = browserMarkup.beginTextEdit(browserMarkup.createMarkupSession(), { x: 40, y: 40 });
    const globalEscComposing = browserMarkup.handleMarkupGlobalKeyDown(
      markupWithText,
      { key: "Escape", isMac: true, isComposing: true } as Parameters<
        typeof browserMarkup.handleMarkupGlobalKeyDown
      >[1],
    );
    assert.equal(
      globalEscComposing.action,
      "ignore",
      "handleMarkupGlobalKeyDown must return 'ignore' on Escape when isComposing: true",
    );
    assert.notEqual(globalEscComposing.nextState.pendingText, null);

    const globalEsc229 = browserMarkup.handleMarkupGlobalKeyDown(
      markupWithText,
      { key: "Escape", isMac: true, keyCode: 229 } as Parameters<
        typeof browserMarkup.handleMarkupGlobalKeyDown
      >[1],
    );
    assert.equal(
      globalEsc229.action,
      "ignore",
      "handleMarkupGlobalKeyDown must return 'ignore' on Escape when keyCode === 229",
    );
    assert.notEqual(globalEsc229.nextState.pendingText, null);

    const idleEscComposing = browserMarkup.handleMarkupGlobalKeyDown(
      browserMarkup.createMarkupSession(),
      { key: "Escape", isMac: true, isComposing: true } as Parameters<
        typeof browserMarkup.handleMarkupGlobalKeyDown
      >[1],
    );
    assert.equal(idleEscComposing.action, "ignore");

    // Protected test invariant preserved: tests/bugs/browser-markup-bugs.test.ts:879
    assert.equal(browserMarkup.handleTextInputKeyDown({ key: "Enter", isComposing: true }), "ignore");
    assert.equal(browserMarkup.handleTextInputKeyDown({ key: "Escape", isComposing: true }), "cancel");
  });

  test("B-UI-01b: all 7 browser keyboard handlers guard IME composition (isComposing / keyCode === 229)", () => {
    // 1. BrowserFindBar.tsx input onKeyDown
    const findBarSrc = readDesktopSrc("components/BrowserFindBar.tsx");
    const findBarKeyDown = findJsxAttrOnElement(findBarSrc, "BrowserFindBar.tsx", "PocketInput", "onKeyDown");
    assert.ok(findBarKeyDown, "BrowserFindBar.tsx must define PocketInput onKeyDown");
    assert.ok(
      hasFullImeGuard(findBarKeyDown),
      "BrowserFindBar.tsx PocketInput onKeyDown must guard IME composition (isImeComposingEvent or isComposing + keyCode 229)",
    );

    // 2. AiBrowserTabPane.tsx omnibox onKeyDown AND cefDialog prompt input onKeyDown
    const aibSrc = readDesktopSrc("components/AiBrowserTabPane.tsx");
    const aibOmniboxKeyDown = findJsxAttrOnElement(
      aibSrc,
      "AiBrowserTabPane.tsx",
      "PocketInput",
      "onKeyDown",
      (t) => t.includes('aria-label="AI 浏览器地址栏"'),
    );
    assert.ok(aibOmniboxKeyDown, "AiBrowserTabPane.tsx must define omnibox PocketInput onKeyDown");
    assert.ok(
      hasFullImeGuard(aibOmniboxKeyDown),
      "AiBrowserTabPane.tsx omnibox onKeyDown must guard IME composition",
    );

    const aibDialogKeyDown = findJsxAttrOnElement(
      aibSrc,
      "AiBrowserTabPane.tsx",
      "PocketInput",
      "onKeyDown",
      (t) => t.includes('aria-label="网页输入"'),
    );
    assert.ok(aibDialogKeyDown, "AiBrowserTabPane.tsx must define cefDialog prompt PocketInput onKeyDown");
    assert.ok(
      hasFullImeGuard(aibDialogKeyDown),
      "AiBrowserTabPane.tsx cefDialog prompt onKeyDown must guard IME composition before submitting Enter",
    );

    // 3. BrowserParityToolbar.tsx omnibox onKeyDown
    const toolbarSrc = readDesktopSrc("components/BrowserParityToolbar.tsx");
    const toolbarOmniboxKeyDown = findJsxAttrOnElement(
      toolbarSrc,
      "BrowserParityToolbar.tsx",
      "PocketInput",
      "onKeyDown",
    );
    assert.ok(toolbarOmniboxKeyDown, "BrowserParityToolbar.tsx must define omnibox PocketInput onKeyDown");
    assert.ok(
      hasFullImeGuard(toolbarOmniboxKeyDown),
      "BrowserParityToolbar.tsx omnibox onKeyDown must guard IME composition",
    );

    // 4. BrowserAnnotationOverlay.tsx PocketTextarea onKeyDown
    const annSrc = readDesktopSrc("components/BrowserAnnotationOverlay.tsx");
    const annTextareaKeyDown = findJsxAttrOnElement(
      annSrc,
      "BrowserAnnotationOverlay.tsx",
      "PocketTextarea",
      "onKeyDown",
    );
    assert.ok(annTextareaKeyDown, "BrowserAnnotationOverlay.tsx must define PocketTextarea onKeyDown");
    assert.ok(
      hasFullImeGuard(annTextareaKeyDown),
      "BrowserAnnotationOverlay.tsx PocketTextarea onKeyDown must guard IME composition so Esc/Enter during Pinyin never cancels or submits",
    );

    // 5. BrowserMarkupOverlay.tsx global window onKeyDown AND handleTextKeyDown
    const markupSrc = readDesktopSrc("components/BrowserMarkupOverlay.tsx");
    const markupGlobalEffects = findUseEffectsMatching(
      markupSrc,
      "BrowserMarkupOverlay.tsx",
      (b) => b.includes("handleMarkupGlobalKeyDown"),
    );
    assert.equal(markupGlobalEffects.length, 1, "BrowserMarkupOverlay.tsx must have global keydown useEffect");
    assert.ok(
      hasFullImeGuard(markupGlobalEffects[0]!),
      "BrowserMarkupOverlay.tsx global window onKeyDown must guard IME composition",
    );

    const handleTextKeyDown = extractNamedDeclText(markupSrc, "BrowserMarkupOverlay.tsx", "handleTextKeyDown");
    assert.ok(handleTextKeyDown, "BrowserMarkupOverlay.tsx must define handleTextKeyDown");
    assert.ok(
      hasFullImeGuard(handleTextKeyDown),
      "BrowserMarkupOverlay.tsx handleTextKeyDown must guard IME composition (isImeComposingEvent or isComposing + keyCode 229) before calling handleTextInputKeyDown",
    );
    // Must short-circuit BEFORE handleTextInputKeyDown so IME Escape does not trigger cancelActiveText
    const imeGuardIdx = handleTextKeyDown.search(/isImeComposingEvent|229/);
    const callHelperIdx = handleTextKeyDown.indexOf("handleTextInputKeyDown");
    assert.ok(
      imeGuardIdx >= 0 && imeGuardIdx < callHelperIdx,
      "BrowserMarkupOverlay.tsx handleTextKeyDown must short-circuit IME composition BEFORE calling handleTextInputKeyDown (so IME Escape never cancels pending text)",
    );

    // 6. BrowserHistoryPopover.tsx window onKeyDown
    const historySrc = readDesktopSrc("components/BrowserHistoryPopover.tsx");
    const historyKeyEffects = findUseEffectsMatching(
      historySrc,
      "BrowserHistoryPopover.tsx",
      (b) => b.includes('"keydown"') && b.includes('"Escape"'),
    );
    assert.ok(historyKeyEffects.length >= 1, "BrowserHistoryPopover.tsx must register window keydown Escape listener");
    assert.ok(
      hasFullImeGuard(historyKeyEffects[0]!),
      "BrowserHistoryPopover.tsx window onKeyDown must guard IME composition before closing on Escape",
    );

    // 7. useBrowserParityController.ts More-menu Escape handler AND global shortcut keydown handler
    const ctrlSrc = readDesktopSrc("lib/useBrowserParityController.ts");
    const ctrlMoreKeyEffects = findUseEffectsMatching(
      ctrlSrc,
      "useBrowserParityController.ts",
      (b) => b.includes("setMorePos(null)") && b.includes('"keydown"'),
    );
    assert.ok(ctrlMoreKeyEffects.length >= 1, "useBrowserParityController.ts must register More menu keydown listener");
    assert.ok(
      hasFullImeGuard(ctrlMoreKeyEffects[0]!),
      "useBrowserParityController.ts More menu onKey must guard IME composition",
    );

    const ctrlShortcutEffects = findUseEffectsMatching(
      ctrlSrc,
      "useBrowserParityController.ts",
      (b) => b.includes("matchBrowserShortcut"),
    );
    assert.ok(ctrlShortcutEffects.length >= 1, "useBrowserParityController.ts must register global shortcut keydown listener");
    assert.ok(
      hasFullImeGuard(ctrlShortcutEffects[0]!),
      "useBrowserParityController.ts global shortcut onKeyDown must guard IME composition",
    );
  });
});

// ---------------------------------------------------------------------------
// Dogfood #3, #4, #5 Client Contracts
// ---------------------------------------------------------------------------

describe("Dogfood #3/#4/#5 client regressions: viewport replay, hover/scroll single-flight, cursor log dedup", () => {
  test("Dogfood #3 client: AiBrowserTabPane replays viewport on ownership changes and drops 30s global blackout", () => {
    const aibSrc = readDesktopSrc("components/AiBrowserTabPane.tsx");

    // 1. Viewport replay useEffect must depend on space?.ownership / ownership / portalItem?.aiBrowserOwnership
    const replayEffects = findUseEffectsMatching(
      aibSrc,
      "AiBrowserTabPane.tsx",
      (b) => b.includes('"portal.input"') && b.includes('type: "viewport"'),
    );
    assert.ok(replayEffects.length >= 1, "AiBrowserTabPane.tsx must have a viewport replay useEffect");
    const replayText = replayEffects[0]!;
    const depsMatch = /,\s*\[([^\]]*)\]\s*\)$/.exec(replayText);
    assert.ok(depsMatch, "Viewport replay useEffect must specify a dependency array");
    assert.match(
      depsMatch[1]!,
      /\b(?:space\?\.ownership|ownership|portalItem\?\.aiBrowserOwnership)\b/,
      "AiBrowserTabPane viewport replay useEffect deps must include space?.ownership (or ownership) so takeover/handoff replays stage dimensions immediately",
    );

    // 2. Must NOT impose a 30-second global blackout (viewportBackoffUntilRef = Date.now() + 30_000)
    assert.doesNotMatch(
      aibSrc,
      /viewportBackoffUntilRef\.current\s*=\s*Date\.now\(\)\s*\+\s*30_?000/,
      "AiBrowserTabPane.tsx must NOT enforce a 30s global viewport sync blackout on transient errors",
    );
  });

  test("Dogfood #4 client: AiBrowserTabPane annotate hover and pollScroll enforce single-flight, coalescing, and readOnly: true eval probes", () => {
    const aibSrc = readDesktopSrc("components/AiBrowserTabPane.tsx");

    // 1. evalActiveGuest must accept and forward readOnly option into browser.act eval RPC
    const evalGuestBlock = extractNamedDeclText(aibSrc, "AiBrowserTabPane.tsx", "evalActiveGuest");
    assert.ok(evalGuestBlock, "AiBrowserTabPane.tsx must define evalActiveGuest");
    assert.match(
      evalGuestBlock,
      /\breadOnly\b/,
      "evalActiveGuest must support forwarding readOnly: true on browser.act eval probes",
    );

    // 2. pollScroll useEffect must have an in-flight single-flight guard AND pass readOnly: true
    const pollScrollEffects = findUseEffectsMatching(
      aibSrc,
      "AiBrowserTabPane.tsx",
      (b) => b.includes("pollScroll") && b.includes("setInterval"),
    );
    assert.equal(pollScrollEffects.length, 1, "AiBrowserTabPane.tsx must have pollScroll useEffect");
    const pollBody = pollScrollEffects[0]!;
    assert.match(
      pollBody,
      /\b(?:inFlight|scrollProbeInFlight|pollInFlight|busy)[A-Za-z0-9_.]*\b[\s\S]{0,240}\breturn\b/,
      "pollScroll must enforce an in-flight single-flight guard to prevent overlapping evalActiveGuest RPCs",
    );
    assert.match(
      pollBody,
      /\bfinally\b/,
      "pollScroll must release its in-flight guard in a finally block",
    );
    assert.match(
      pollBody,
      /readOnly\s*:\s*true/,
      "pollScroll evalActiveGuest probe must pass { readOnly: true }",
    );

    // 3. annotate / grab hover useEffect must have single-flight guard + pending-latest coalescing + readOnly: true
    const hoverEffects = findUseEffectsMatching(
      aibSrc,
      "AiBrowserTabPane.tsx",
      (b) => b.includes("pointermove") && b.includes("buildElementProbeScript"),
    );
    assert.equal(hoverEffects.length, 1, "AiBrowserTabPane.tsx must have armed hover probe useEffect");
    const hoverBody = hoverEffects[0]!;
    assert.match(
      hoverBody,
      /\b(?:inFlight|hoverProbeInFlight|probeInFlight)[A-Za-z0-9_.]*\b/,
      "annotate hover probe must track in-flight single-flight state",
    );
    assert.match(
      hoverBody,
      /\b(?:pending|queued|next)[A-Za-z0-9_.]*\b/i,
      "annotate hover probe must coalesce latest pointer coordinates while a probe is in flight",
    );
    assert.match(
      hoverBody,
      /readOnly\s*:\s*true/,
      "annotate hover evalActiveGuest probe must pass { readOnly: true }",
    );

    // 4. handleStagePointerHover should also mark cursor CSS probes readOnly: true
    const stageHoverBlock = extractNamedDeclText(aibSrc, "AiBrowserTabPane.tsx", "handleStagePointerHover");
    assert.ok(stageHoverBlock, "AiBrowserTabPane.tsx must define handleStagePointerHover");
    assert.match(
      stageHoverBlock,
      /readOnly\s*:\s*true/,
      "handleStagePointerHover cursor probe must pass { readOnly: true }",
    );
  });

  test("Dogfood #5 client: PortalRemoteStage cursor diag dedup key omits resolvedRemoteCursor", () => {
    const stageSrc = readDesktopSrc("components/PortalRemoteStage.tsx");
    const cursorDiagEffects = findUseEffectsMatching(
      stageSrc,
      "PortalRemoteStage.tsx",
      (b) => b.includes("trackBrowserCursorState") && b.includes("lastCursorDiagKeyRef"),
    );
    assert.equal(cursorDiagEffects.length, 1, "PortalRemoteStage.tsx must have trackBrowserCursorState useEffect");
    const diagBody = cursorDiagEffects[0]!;
    const keyLine = /const\s+key\s*=\s*([^;]+);/.exec(diagBody);
    assert.ok(keyLine, "PortalRemoteStage.tsx cursor diag effect must construct a dedup key");
    assert.doesNotMatch(
      keyLine[1]!,
      /\bresolvedRemoteCursor\b/,
      "PortalRemoteStage cursor diagnostic dedup key must omit resolvedRemoteCursor so default<->pointer hover does not spam browser.cursor.state",
    );
  });
});

// ---------------------------------------------------------------------------
// B-UI-02 .. B-UI-06: Stale Async Races, Double-Click, Canvas Churn, StrictMode, Markup Error
// ---------------------------------------------------------------------------

describe("B-UI-02..06: Async race guards, double-click dedup, live frame perf, StrictMode purity, markup onError", () => {
  test("B-UI-02: stale async response guards across AiBrowserTabPane, useBrowserParityController, and CookieImport", () => {
    const aibSrc = readDesktopSrc("components/AiBrowserTabPane.tsx");

    // 1. AiBrowserTabPane.refreshStatus must check a sequence/generation ref after await rpcCall
    const refreshStatus = extractNamedDeclText(aibSrc, "AiBrowserTabPane.tsx", "refreshStatus");
    assert.ok(refreshStatus, "AiBrowserTabPane.tsx must define refreshStatus");
    assert.match(
      refreshStatus,
      /\+\+[A-Za-z0-9_]+Ref\.current|[A-Za-z0-9_]+SeqRef\.current\s*\+=/,
      "AiBrowserTabPane.refreshStatus must increment a sequence ref to drop stale browser.status responses",
    );
    assert.match(
      refreshStatus,
      /!==\s*[A-Za-z0-9_]+Ref\.current|[A-Za-z0-9_]+Ref\.current\s*!==/,
      "AiBrowserTabPane.refreshStatus must compare sequence ref after await before calling setSpace",
    );

    // 2. AiBrowserTabPane.fetchNetworkList must guard stale browser.net list responses
    const fetchNet = extractNamedDeclText(aibSrc, "AiBrowserTabPane.tsx", "fetchNetworkList");
    assert.ok(fetchNet, "AiBrowserTabPane.tsx must define fetchNetworkList");
    assert.match(
      fetchNet,
      /SeqRef\.current|ReqRef\.current|netListSeq/i,
      "AiBrowserTabPane.fetchNetworkList must guard against stale browser.net list responses",
    );

    // 3. AiBrowserTabPane.selectRequest must guard stale browser.net body responses
    const selectReq = extractNamedDeclText(aibSrc, "AiBrowserTabPane.tsx", "selectRequest");
    assert.ok(selectReq, "AiBrowserTabPane.tsx must define selectRequest");
    assert.match(
      selectReq,
      /SeqRef\.current|ReqRef\.current|bodySeq/i,
      "AiBrowserTabPane.selectRequest must guard against stale browser.net body responses",
    );

    // 4. AiBrowserTabPane.handlePickAtPoint must guard stale evalActiveGuest completions
    const aibPick = extractNamedDeclText(aibSrc, "AiBrowserTabPane.tsx", "handlePickAtPoint");
    assert.ok(aibPick, "AiBrowserTabPane.tsx must define handlePickAtPoint");
    assert.match(
      aibPick,
      /SeqRef\.current|pickSeq/i,
      "AiBrowserTabPane.handlePickAtPoint must guard stale async pick responses with a sequence ref",
    );

    // 5. AiBrowserTabPane.runAct must ref-count or token-match busyOp instead of unconditionally clearing in finally
    const runAct = extractNamedDeclText(aibSrc, "AiBrowserTabPane.tsx", "runAct");
    assert.ok(runAct, "AiBrowserTabPane.tsx must define runAct");
    assert.match(
      runAct,
      /busyOp(?:Count|Seq|Token)Ref\.current|act(?:Count|Seq)Ref\.current|inFlight/i,
      "AiBrowserTabPane.runAct must ref-count or token-match busyOp so overlapping actions do not clear busyOp prematurely",
    );

    // 6. useBrowserParityController.handlePickAtPoint must guard stale async pick completions
    const ctrlSrc = readDesktopSrc("lib/useBrowserParityController.ts");
    const ctrlPick = extractNamedDeclText(ctrlSrc, "useBrowserParityController.ts", "handlePickAtPoint");
    assert.ok(ctrlPick, "useBrowserParityController.ts must define handlePickAtPoint");
    assert.match(
      ctrlPick,
      /SeqRef\.current|pickSeq/i,
      "useBrowserParityController.handlePickAtPoint must guard stale evalJson/captureBackdropNow completions via sequence ref",
    );

    // 7. CookieImport.openDomainPicker must guard stale listCookieDomains responses
    const cookieSrc = readDesktopSrc("components/CookieImport.tsx");
    const openPicker = extractNamedDeclText(cookieSrc, "CookieImport.tsx", "openDomainPicker");
    assert.ok(openPicker, "CookieImport.tsx must define openDomainPicker");
    assert.match(
      openPicker,
      /SeqRef\.current|domainSeq|pickerSeq/i,
      "CookieImport.openDomainPicker must track a sequence ref so late listCookieDomains responses from Source A never overwrite Source B",
    );
  });

  test("B-UI-03: BrowserSpacesHub guards handleCreateSubmit and history navigation against rapid double-clicks", () => {
    const hubSrc = readDesktopSrc("components/BrowserSpacesHub.tsx");

    // 1. handleCreateSubmit must guard re-entry BEFORE createUserBrowserSpace (native branch) and async create
    const handleCreate = extractNamedDeclText(hubSrc, "BrowserSpacesHub.tsx", "handleCreateSubmit");
    assert.ok(handleCreate, "BrowserSpacesHub.tsx must define handleCreateSubmit");
    const nativeCreateIdx = handleCreate.indexOf("createUserBrowserSpace");
    assert.ok(nativeCreateIdx > 0, "handleCreateSubmit must contain native createUserBrowserSpace path");
    const beforeNative = handleCreate.slice(0, nativeCreateIdx);
    assert.match(
      beforeNative,
      /if\s*\([^)]*(?:creatingRef\.current|creating|createBusyRef\.current|submittingRef\.current)[^)]*\)\s*return\b/,
      "BrowserSpacesHub.handleCreateSubmit must guard re-entry at entry (before native createUserBrowserSpace and async rpcCall)",
    );

    // 2. BrowserHistoryPopover onNavigate inside BrowserSpacesHub must guard against rapid double-click duplicate native spaces
    const historyNav = findJsxAttrOnElement(
      hubSrc,
      "BrowserSpacesHub.tsx",
      "BrowserHistoryPopover",
      "onNavigate",
    );
    assert.ok(historyNav, "BrowserSpacesHub.tsx must wire BrowserHistoryPopover onNavigate");
    assert.match(
      historyNav,
      /Ref\.current|if\s*\(\s*!historyPos\b/,
      "BrowserSpacesHub BrowserHistoryPopover onNavigate must enforce a synchronous guard against rapid double-click duplicate space creation",
    );
  });

  test("B-UI-04: BrowserSpacesHub SpacePreviewCard skips canvas getImageData inspection on live portal stream frames", () => {
    const hubSrc = readDesktopSrc("components/BrowserSpacesHub.tsx");
    const cardBlock = extractNamedDeclText(hubSrc, "BrowserSpacesHub.tsx", "SpacePreviewCard");
    assert.ok(cardBlock, "BrowserSpacesHub.tsx must define SpacePreviewCard");

    const onLoadBlock = extractNamedDeclText(cardBlock, "BrowserSpacesHub.tsx", "handlePreviewImageLoad");
    assert.ok(onLoadBlock, "SpacePreviewCard must define handlePreviewImageLoad");

    const canvasIdx = onLoadBlock.indexOf('createElement("canvas")');
    assert.ok(
      canvasIdx > 0,
      "SpacePreviewCard handlePreviewImageLoad must keep static previewDataUrl canvas validation (BUG-YTHUMB-004)",
    );
    const beforeCanvas = onLoadBlock.slice(0, canvasIdx);
    assert.match(
      beforeCanvas,
      /if\s*\([^)]*(?:liveFrameSrc|isLiveFrame|frame\?\.data)[^)]*\)\s*return\b/,
      "SpacePreviewCard handlePreviewImageLoad must skip offscreen <canvas> getImageData & thumb logging when rendering live portal stream frames (liveFrameSrc)",
    );
  });

  test("B-UI-05: useBrowserParityController has zero side effects inside React setState updaters", () => {
    const ctrlSrc = readDesktopSrc("lib/useBrowserParityController.ts");
    const targetHandlers = [
      "toggleFind",
      "applyZoom",
      "setSiteColorSchemeMode",
      "handlePickAtPoint",
      "retryLoadFailure",
    ] as const;

    const forbiddenSideEffects = [
      /\badapterRef\.current\./,
      /\bsetMorePos\s*\(/,
      /\bsetHistoryPos\s*\(/,
      /\bsaveSiteColorSchemes\s*\(/,
      /\bhandleCopyGrabContext\s*\(/,
      /\bonNavigateUrl\s*\(/,
    ];

    const violations: string[] = [];

    for (const handlerName of targetHandlers) {
      const handlerText = extractNamedDeclText(ctrlSrc, "useBrowserParityController.ts", handlerName);
      assert.ok(handlerText, `useBrowserParityController.ts must define ${handlerName}`);

      const sf = parseSource(handlerText, `${handlerName}.ts`);
      const visit = (node: ts.Node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          /^set[A-Z]/.test(node.expression.text) &&
          node.arguments.length >= 1
        ) {
          const arg0 = node.arguments[0]!;
          if (ts.isArrowFunction(arg0) || ts.isFunctionExpression(arg0)) {
            const updaterText = handlerText.slice(arg0.getStart(sf), arg0.getEnd());
            for (const re of forbiddenSideEffects) {
              if (re.test(updaterText)) {
                violations.push(
                  `${handlerName} -> ${node.expression.text}(updater) contains side effect matching ${re}`,
                );
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    assert.deepEqual(
      violations,
      [],
      `Side effects inside React setState updaters double-fire in StrictMode:\n${violations.join("\n")}`,
    );
  });

  test("B-UI-06: BrowserMarkupOverlay handles corrupt/failed base screenshot <img> with onError state and fallback", () => {
    const markupSrc = readDesktopSrc("components/BrowserMarkupOverlay.tsx");

    // 1. Base screenshot <img> must attach an onError handler
    const imgOnError = findJsxAttrOnElement(
      markupSrc,
      "BrowserMarkupOverlay.tsx",
      "img",
      "onError",
      (t) => t.includes("ref={imgRef}") || t.includes("src={imageSrc}"),
    );
    assert.ok(
      imgOnError,
      "BrowserMarkupOverlay.tsx base screenshot <img ref={imgRef} src={imageSrc}> must attach an onError handler",
    );

    // 2. Must track image error state and block/surface failure instead of silently exporting a blank canvas
    assert.match(
      markupSrc,
      /\b(?:imgError|imageError|imgLoadError|imageLoadFailed|loadError)\b/,
      "BrowserMarkupOverlay.tsx must track image decode error state for corrupt/0-byte screenshots",
    );

    const buildExport = extractNamedDeclText(markupSrc, "BrowserMarkupOverlay.tsx", "buildExport");
    assert.ok(buildExport, "BrowserMarkupOverlay.tsx must define buildExport");
    assert.match(
      buildExport,
      /naturalWidth\s*<=?\s*0|imgError|imageError|imgLoadError|imageLoadFailed|!imgEl/,
      "BrowserMarkupOverlay.buildExport must guard against missing/failed base screenshot instead of exporting a blank canvas",
    );
  });
});
