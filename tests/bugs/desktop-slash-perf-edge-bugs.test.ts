/**
 * Executable regression suite for Desktop / H5 / HarmonyOS Slash Sync,
 * Extreme Edge-Case Fixes (`CLI-P0-01..04`, `CLI-P1-01..08`, `CLI-P1-10`,
 * `CLI-P1-12`, `CLI-P1-13`, `CLI-P2-01..03`, `CLI-P2-05`).
 *
 * Paired ledger: `tests/bugs/desktop-slash-perf-edge-bugs.md`.
 *
 * Run from repository root:
 *   node --import ./apps/desktop/test/_loader.mjs --test tests/bugs/desktop-slash-perf-edge-bugs.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ConvEvent } from "@herdr-pocket/protocol";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "../..");
const DESKTOP_ROOT = resolve(REPO_ROOT, "apps/desktop");
const HARMONY_ROOT = resolve(REPO_ROOT, "apps/harmony");
const desktopRequire = createRequire(resolve(DESKTOP_ROOT, "package.json"));
const ts = desktopRequire("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND") {
        try {
          const resolved = desktopRequire.resolve(specifier);
          return { url: `file://${resolved}`, shortCircuit: true };
        } catch {
          // fall through
        }
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (
      url.endsWith(".tsx") &&
      !url.includes("/node_modules/") &&
      url.includes("/apps/desktop/src/")
    ) {
      const sourceText = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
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

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const slashMod = await import("../../apps/desktop/src/lib/slashCommands.ts");
const chatFoldMod = await import("../../apps/desktop/src/lib/chatFold.ts");
const queueLogicMod = await import("../../apps/desktop/src/lib/chatQueueLogic.ts");
const cacheMod = await import("../../apps/desktop/src/lib/sessionEventsCache.ts");
const composerKeysMod = await import("../../apps/desktop/src/lib/composerKeys.ts");
const chatQueueMod = await import("../../apps/desktop/src/lib/chatQueue.ts");
const { DEMO_URL, mockApi } = await import("../../apps/desktop/src/lib/mock.ts");
const { liveStore, settingsStore } = await import("../../apps/desktop/src/lib/store.ts");
const { startRelayLink, stopRelayLink } = await import("../../apps/desktop/src/lib/relay.ts");
const uploadMod = await import("../../apps/desktop/src/lib/uploadLargeFile.ts");
const markdownMod = await import("../../apps/desktop/src/lib/markdown.tsx");
const workspaceMod = await import("../../apps/desktop/src/lib/workspacePersist.ts");
const shellStoreMod = await import("../../apps/desktop/src/shell/shellStore.ts");

function readDesktop(rel: string): string {
  return readFileSync(resolve(DESKTOP_ROOT, rel), "utf8");
}

function readHarmony(rel: string): string {
  return readFileSync(resolve(HARMONY_ROOT, rel), "utf8");
}

const mkUser = (id: string, session: string, ts: number, pos: string, text: string): ConvEvent => ({
  id,
  session,
  ts,
  pos,
  kind: "user_message",
  text,
});

const mkAssistant = (id: string, session: string, ts: number, pos: string, text: string): ConvEvent => ({
  id,
  session,
  ts,
  pos,
  kind: "assistant_message",
  text,
});

describe("Desktop / H5 / Harmony Slash Sync & Edge-Case Hardening", () => {
  const storage = new Map<string, string>();
  const origLocalStorage = (globalThis as Record<string, unknown>).localStorage;

  beforeEach(() => {
    storage.clear();
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    };
    cacheMod.clearSessionEventsCache();
    chatQueueMod.resetChatQueueForTest();
  });

  afterEach(() => {
    cacheMod.clearSessionEventsCache();
    chatQueueMod.resetChatQueueForTest();
    stopRelayLink();
    if (origLocalStorage === undefined) {
      delete (globalThis as Record<string, unknown>).localStorage;
    } else {
      (globalThis as Record<string, unknown>).localStorage = origLocalStorage;
    }
  });

  // -------------------------------------------------------------------------
  // 1. Slash SSOT, CLI-P2-02, Non-auto-sending popup, & Zero Stuck Sync/Reply
  // -------------------------------------------------------------------------

  test("Slash SSOT + CLI-P2-02: backs slashCommands from @herdr-pocket/protocol, fixes leading-slash truncation, and ignores file paths", () => {
    // CLI-P2-02: command without leading `/` must NOT have first character sliced off
    const custom = [{ name: "deploy", description: "Deploy to prod", category: "custom" as const }];
    const matchedDeploy = slashMod.matchSlashCommands(custom, "deploy");
    assert.equal(matchedDeploy.length, 1, "command without leading `/` must match `deploy`");
    assert.equal(matchedDeploy[0]?.name, "deploy");
    assert.equal(
      slashMod.matchSlashCommands(custom, "eploy").filter((c) => c.name === "deploy").length,
      1, // substring match is rank 2, but prefix match for "ep" should NOT outrank or match "deploy" as prefix
    );
    const exactCheck = slashMod.matchSlashCommands(
      [
        { name: "deploy", description: "Deploy", category: "custom" },
        { name: "/eploy", description: "Other", category: "custom" },
      ],
      "eploy",
    );
    assert.equal(exactCheck[0]?.name, "/eploy", "`/eploy` exact match must outrank `deploy`");

    // Path-like tokens must not trigger slash autocomplete query
    assert.equal(slashMod.extractSlashQuery("/src/app.ts"), null);
    assert.equal(slashMod.extractSlashQuery("/Users/demo/file.txt"), null);
    assert.equal(slashMod.extractSlashQuery("/clear"), "clear");

    // Protocol SSOT re-exports must be wired
    assert.equal(typeof (slashMod as Record<string, unknown>).classifySlashAction, "function");
    assert.equal(typeof (slashMod as Record<string, unknown>).getBuiltinSlashCommands, "function");
    assert.equal(typeof (slashMod as Record<string, unknown>).isPathLikeSlashToken, "function");
    // Claude catalog from SSOT includes `/reset`
    assert.ok(slashMod.builtinSlashCommands("claude").some((c) => c.name === "/reset"));
  });

  test("SlashCommandPopup & AgentsView: popup uses onClick (never onMouseDown onPick) and never auto-sends destructive/PTY commands", () => {
    const popupSrc = readDesktop("src/components/SlashCommandPopup.tsx");
    const rowBtnIdx = popupSrc.indexOf('role="option"');
    assert.ok(rowBtnIdx >= 0, "expected role=option in SlashCommandPopup.tsx");
    const rowBlock = popupSrc.slice(rowBtnIdx, rowBtnIdx + 400);
    assert.equal(
      /onMouseDown=\{\(e\)\s*=>\s*\{[\s\S]{0,80}onPick\(/.test(rowBlock),
      false,
      "SlashCommandPopup must NOT invoke onPick inside onMouseDown (causes H5/Harmony touch-scroll accidental fire)",
    );
    assert.match(rowBlock, /onMouseDown=\{\(e\)\s*=>\s*e\.preventDefault\(\)\}/);
    assert.match(rowBlock, /onClick=\{\(\)\s*=>\s*onPick\(cmd\)\}/);

    const agentsSrc = readDesktop("src/views/AgentsView.tsx");
    const pickIdx = agentsSrc.indexOf("const pickSlashCommand = useCallback");
    assert.ok(pickIdx >= 0, "expected pickSlashCommand in AgentsView.tsx");
    const pickBlock = agentsSrc.slice(pickIdx, pickIdx + 2400);
    assert.equal(
      /sendPromptNow\s*\(/.test(pickBlock) || /enqueuePrompt\s*\(/.test(pickBlock),
      false,
      "pickSlashCommand must NEVER auto-send or auto-enqueue PTY slash commands on popup click/Enter",
    );
    assert.equal(
      /setAttachments\(\[\]\)/.test(pickBlock),
      false,
      "pickSlashCommand must never drop attachments via bare setAttachments([]) without revoking blob URLs (CLI-P1-08)",
    );
  });

  test("Slash Sync: non-turn slash commands never hang on awaitingReply (○ 等待响应…), and /compact + activity_group notes reconcile", () => {
    for (const cmd of ["/clear", "/new", "/reset", "/compact", "/status", "/help", "/resume", "/plan", "/fast", "/exit"]) {
      const send: queueLogicMod.OutgoingSendLike = {
        id: `s-${cmd}`,
        text: cmd,
        attachedCount: 0,
        ts: 100_000,
        state: "sent",
      };
      const rec = queueLogicMod.reconcileOutgoingSends([send], [], "idle", 101_000);
      assert.equal(
        rec.awaitingReply,
        false,
        `${cmd} does not expect an assistant reply and must NOT set awaitingReply=true`,
      );
    }

    // `/compact` reconciles cleanly against `compact_notice`
    const compactSend: queueLogicMod.OutgoingSendLike = {
      id: "s-compact",
      text: "/compact",
      attachedCount: 0,
      ts: 100_000,
      state: "sent",
    };
    const compactRow: chatFoldMod.ChatRow = {
      kind: "compact_notice",
      id: "cn-1",
      summary: "上下文已压缩",
      text: "Compacted conversation",
      ts: 100_800,
    };
    const recCompact = queueLogicMod.reconcileOutgoingSends([compactSend], [compactRow], "idle", 101_000);
    assert.deepEqual(recCompact.matchedIds, ["s-compact"]);
    assert.equal(recCompact.awaitingReply, false);

    // Slash command folded inside `activity_group.notes` must also reconcile via matchesOptimisticCommandInNotes
    const statusSend: queueLogicMod.OutgoingSendLike = {
      id: "s-init",
      text: "/init",
      attachedCount: 0,
      ts: 200_000,
      state: "sent",
    };
    const grpRow: chatFoldMod.ChatRow = {
      kind: "activity_group",
      id: "grp-1",
      ts: 200_100,
      endTs: 200_500,
      tools: [],
      thoughts: [],
      notes: [{ summary: "命令 /init", text: "<command-name>/init</command-name>" }],
      entries: [],
      running: false,
      failedCount: 0,
      headline: "活动",
      detailLine: "",
      series: [],
    };
    const recGrp = queueLogicMod.reconcileOutgoingSends([statusSend], [grpRow], "idle", 201_000);
    assert.deepEqual(recGrp.matchedIds, ["s-init"]);
  });

  test("Slash Sync: captured command cards deduplicate against transcript command_result rows & AgentsView wires clean /clear + steer downgrade + isTurnBusy", () => {
    const dedupeFn = (queueLogicMod as Record<string, unknown>).dedupeCapturedAgainstRows as
      | ((
          captured: Array<{ id: string; command: string; output: string; ts: number }>,
          rows: chatFoldMod.ChatRow[],
        ) => Array<{ id: string }>)
      | undefined;
    assert.equal(typeof dedupeFn, "function", "expected dedupeCapturedAgainstRows helper in chatQueueLogic.ts");
    const deduped = dedupeFn!(
      [
        { id: "cap-cost", command: "/cost", output: "Total cost: $0.12\nInput tokens: 5000", ts: 100_000 },
        { id: "cap-ctx", command: "/context", output: "Context usage: 42% (84k / 200k)", ts: 101_000 },
        { id: "cap-help", command: "/help", output: "Available commands...", ts: 102_000 },
      ],
      [
        { kind: "command_result", id: "r-cost", command: "/cost", text: "Total cost: $0.12", isError: false, ts: 100_400 },
        { kind: "command_result", id: "r-ctx", command: "命令输出", text: "Context usage: 42% (84k / 200k)", isError: false, ts: 101_500 },
      ],
    );
    assert.deepEqual(
      deduped.map((c) => c.id),
      ["cap-help"],
      "Claude /cost and /context captured cards must deduplicate against transcript command_result rows",
    );

    const agentsSrc = readDesktop("src/views/AgentsView.tsx");
    assert.match(agentsSrc, /classifySlashAction\s*\(/, "AgentsView must route via classifySlashAction");
    assert.match(agentsSrc, /session_cleared/, "AgentsView must handle session_cleared stream events");
    assert.match(agentsSrc, /session_replace/, "AgentsView must handle session_replace stream events");
    assert.match(agentsSrc, /sessionClearedAt/, "AgentsView must sync on agent.sessionClearedAt changes");
    assert.match(agentsSrc, /已清空上下文，开启新对话/, "AgentsView must render clean reset divider notice");

    // runModelOrThinkingSwitch must use isTurnBusy instead of raw agent.status === "working"
    const swIdx = agentsSrc.indexOf("const runModelOrThinkingSwitch = useCallback");
    assert.ok(swIdx >= 0);
    const swBlock = agentsSrc.slice(swIdx, swIdx + 1600);
    assert.equal(
      /if\s*\(\s*agent\.status\s*===\s*"working"\s*\)/.test(swBlock),
      false,
      "runModelOrThinkingSwitch must use isTurnBusy instead of raw agent.status === 'working'",
    );
    assert.match(swBlock, /if\s*\(\s*isTurnBusy\s*\)/);

    // resetSessionViewState must clear queue/captured/btw state via clearAgentChatQueueState & dismissBtwTurn
    const resetIdx = agentsSrc.indexOf("const resetSessionViewState = useCallback");
    assert.ok(resetIdx >= 0);
    const resetBlock = agentsSrc.slice(resetIdx, resetIdx + 1600);
    assert.match(resetBlock, /clearAgentChatQueueState/);
    assert.match(resetBlock, /dismissBtwTurn/);
  });

  // -------------------------------------------------------------------------
  // 2. CLI-P0-01: Deterministic SWR Cache Poisoning on Session Rotation
  // -------------------------------------------------------------------------

  test("CLI-P0-01: AgentsView pairs events with owning sessionKey so S1 closure events can never poison S2 SWR cache", () => {
    const agentsSrc = readDesktop("src/views/AgentsView.tsx");
    const swrEffectIdx = agentsSrc.indexOf("setCachedSessionEvents(");
    assert.ok(swrEffectIdx >= 0);
    const swrWindow = agentsSrc.slice(Math.max(0, swrEffectIdx - 420), swrEffectIdx + 120);
    assert.match(
      swrWindow,
      /eventsState\.sessionKey\s*!==\s*ownerSession|eventsSessionKey\s*!==\s*ownerSession/,
      "SWR writer effect must verify events state's paired sessionKey matches ownerSession before caching",
    );
  });

  // -------------------------------------------------------------------------
  // 3. CLI-P0-02: Boot Crash on Corrupt localStorage ("null" / Wrong Types)
  // -------------------------------------------------------------------------

  test("CLI-P0-02: store.ts boots cleanly when localStorage prefs are 'null' or contain wrong field types", () => {
    const script = `
      const data = new Map([
        ["herdr-pocket-client-prefs-v1", "null"],
      ]);
      globalThis.window = { matchMedia: () => ({ matches: false }) };
      globalThis.localStorage = {
        getItem: (k) => data.get(k) ?? null,
        setItem: (k, v) => data.set(k, v),
        removeItem: (k) => data.delete(k),
      };
      const mod = await import(${JSON.stringify(resolve(DESKTOP_ROOT, "src/lib/store.ts"))});
      const s = mod.settingsStore.get();
      if (!Array.isArray(s.foldedGroups)) throw new Error("foldedGroups not array");
      if (typeof s.textScale !== "number" || !Number.isFinite(s.textScale)) throw new Error("textScale invalid");

      // Also test wrong field types via parsePersistedPrefs / normalization
      const badData = JSON.stringify({ foldedGroups: 123, textScale: "bad", theme: 42 });
      data.set("herdr-pocket-client-prefs-v1", badData);
      if (typeof mod.parsePersistedPrefs === "function") {
        const parsed = mod.parsePersistedPrefs("null");
        if (!parsed || typeof parsed !== "object") throw new Error("parsePersistedPrefs('null') failed");
      }
      console.log("BOOT_OK");
    `;
    const res = spawnSync(
      process.execPath,
      ["--import", resolve(DESKTOP_ROOT, "test/_loader.mjs"), "--input-type=module", "-e", script],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.equal(res.status, 0, `store.ts crashed on 'null' localStorage:\n${res.stderr}`);
    assert.match(res.stdout, /BOOT_OK/);

    // Verify wrong-type fields also fallback cleanly in fresh boot
    const script2 = `
      const data = new Map([
        ["herdr-pocket-client-prefs-v1", JSON.stringify({ foldedGroups: 123, textScale: "bad", lastServer: 999 })],
      ]);
      globalThis.window = { matchMedia: () => ({ matches: false }) };
      globalThis.localStorage = {
        getItem: (k) => data.get(k) ?? null,
        setItem: (k, v) => data.set(k, v),
        removeItem: (k) => data.delete(k),
      };
      const mod = await import(${JSON.stringify(resolve(DESKTOP_ROOT, "src/lib/store.ts"))});
      const s = mod.settingsStore.get();
      if (!Array.isArray(s.foldedGroups)) throw new Error("foldedGroups not array: " + typeof s.foldedGroups);
      if (s.textScale !== 1) throw new Error("textScale not 1: " + String(s.textScale));
      if (s.lastServer !== null) throw new Error("lastServer not null: " + String(s.lastServer));
      console.log("BAD_TYPES_OK");
    `;
    const res2 = spawnSync(
      process.execPath,
      ["--import", resolve(DESKTOP_ROOT, "test/_loader.mjs"), "--input-type=module", "-e", script2],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.equal(res2.status, 0, `store.ts failed type validation:\n${res2.stderr}`);
    assert.match(res2.stdout, /BAD_TYPES_OK/);

    // ShellSidebar & AgentsView must guard array reads against "null" / "{}"
    const sidebarSrc = readDesktop("src/shell/ShellSidebar.tsx");
    assert.match(sidebarSrc, /Array\.isArray\([^)]*\)/, "ShellSidebar must validate Array.isArray on FOLD_KEY");
    const agentsSrc = readDesktop("src/views/AgentsView.tsx");
    const foldedSpacesIdx = agentsSrc.indexOf("FOLDED_SPACES_KEY");
    assert.ok(foldedSpacesIdx >= 0);
    const foldedUseIdx = agentsSrc.indexOf("FOLDED_SPACES_KEY", foldedSpacesIdx + 1);
    assert.match(
      agentsSrc.slice(foldedUseIdx - 40, foldedUseIdx + 220),
      /Array\.isArray/,
      "AgentsView must validate Array.isArray on FOLDED_SPACES_KEY",
    );
  });

  // -------------------------------------------------------------------------
  // 4. CLI-P0-03: reconcileSessionEventsBatch Resurrection & Multi-Hop Reverts
  // -------------------------------------------------------------------------

  test("CLI-P0-03: reconcileSessionEventsBatch never resurrects cleared sessions, reverts multi-hop rotations, or merges unkeyed cross-session batches", () => {
    const agentKey = "mac1/hc:t1";
    const s1Ev = [mkUser("u1", "S1", 1000, "10", "old S1")];
    const s2Ev = [mkUser("u2", "S2", 2000, "20", "mid S2")];
    const s3Ev = [mkUser("u3", "S3", 3000, "30", "new S3")];

    // 1. Cleared session (ownerKey === null, trackKey === null) + late loadOlder from S1 -> MUST discard!
    const lateOlderAfterClear = chatFoldMod.reconcileSessionEventsBatch({
      kind: "older",
      prevEvents: [],
      owner: { agentKey, sessionKey: null },
      track: { agentKey, sessionKey: null },
      requestAgentKey: agentKey,
      requestSessionKey: "S1",
      responseSessionKey: "S1",
      responseEvents: s1Ev,
      more: true,
      nextBefore: "5",
      beforeCursor: "10",
    });
    assert.equal(lateOlderAfterClear.action, "discard", "late older response must NEVER resurrect cleared session");

    // 2. Cleared session (ownerKey === null) + late poll returning S1 -> MUST discard!
    const latePollAfterClear = chatFoldMod.reconcileSessionEventsBatch({
      kind: "poll",
      prevEvents: [],
      owner: { agentKey, sessionKey: null },
      track: { agentKey, sessionKey: null },
      requestAgentKey: agentKey,
      requestSessionKey: "S1",
      responseSessionKey: "S1",
      responseEvents: s1Ev,
    });
    assert.equal(latePollAfterClear.action, "discard", "late poll for S1 must NEVER resurrect cleared session");

    // 3. Cold request (reqKey === null) returning S1 after owner already bound S2 -> MUST discard!
    const coldLateS1 = chatFoldMod.reconcileSessionEventsBatch({
      kind: "initial",
      prevEvents: s2Ev,
      owner: { agentKey, sessionKey: "S2" },
      track: { agentKey, sessionKey: "S2" },
      requestAgentKey: agentKey,
      requestSessionKey: null,
      responseSessionKey: "S1",
      responseEvents: s1Ev,
    });
    assert.equal(coldLateS1.action, "discard", "cold request returning S1 must NEVER revert S2");

    // 4. Multi-hop rotation: reqKey=S1, resKey=S2, ownerKey=S3 -> MUST discard!
    const multiHop = chatFoldMod.reconcileSessionEventsBatch({
      kind: "poll",
      prevEvents: s3Ev,
      owner: { agentKey, sessionKey: "S3" },
      track: { agentKey, sessionKey: "S3" },
      requestAgentKey: agentKey,
      requestSessionKey: "S1",
      responseSessionKey: "S2",
      responseEvents: s2Ev,
    });
    assert.equal(multiHop.action, "discard", "multi-hop stale response S2 must NEVER revert S3");

    // 5. Unkeyed response (resKey=null) from reqKey=S1 after owner moved to S2 -> MUST discard!
    const unkeyedCross = chatFoldMod.reconcileSessionEventsBatch({
      kind: "poll",
      prevEvents: s2Ev,
      owner: { agentKey, sessionKey: "S2" },
      track: { agentKey, sessionKey: "S2" },
      requestAgentKey: agentKey,
      requestSessionKey: "S1",
      responseSessionKey: null,
      responseEvents: s1Ev,
    });
    assert.equal(unkeyedCross.action, "discard", "unkeyed response for stale S1 must NEVER merge into S2");

    // 6. loadOlderEvents in AgentsView must capture and check sessionEpochRef
    const agentsSrc = readDesktop("src/views/AgentsView.tsx");
    const olderIdx = agentsSrc.indexOf("const loadOlderEvents = useCallback");
    assert.ok(olderIdx >= 0);
    const olderBlock = agentsSrc.slice(olderIdx, olderIdx + 1600);
    assert.match(olderBlock, /sessionEpochRef\.current/, "loadOlderEvents must guard against sessionEpochRef changes");
  });

  // -------------------------------------------------------------------------
  // 5. CLI-P0-04: Full CJK IME Composition Guards Across All Keydown Handlers
  // -------------------------------------------------------------------------

  test("CLI-P0-04: shared IME guard blocks keyCode 229, Process, gate.composing & IME_GUARD_MS across all inputs", () => {
    const isIme = (composerKeysMod as Record<string, unknown>).isImeComposingKeyEvent as
      | ((ev: Record<string, unknown>, gate?: composerKeysMod.ComposerImeGate | null, now?: number) => boolean)
      | undefined;
    assert.equal(typeof isIme, "function", "expected isImeComposingKeyEvent helper in composerKeys.ts");

    const gate = composerKeysMod.createImeGate();
    assert.equal(isIme!({ key: "Enter", isComposing: true }, gate, 1000), true);
    assert.equal(isIme!({ key: "Enter", keyCode: 229 }, gate, 1000), true);
    assert.equal(isIme!({ key: "Process" }, gate, 1000), true);
    assert.equal(isIme!({ key: "Enter" }, { composing: true, compositionEndedAt: 0 }, 1000), true);
    assert.equal(isIme!({ key: "Enter" }, { composing: false, compositionEndedAt: 5000 }, 5020), true);
    assert.equal(
      isIme!({ key: "Enter" }, { composing: false, compositionEndedAt: 5000 }, 5000 + composerKeysMod.IME_GUARD_MS),
      false,
    );

    // Verify all CLI-P0-04 input surfaces wire IME guards
    assert.match(readDesktop("src/components/GitPanel.tsx"), /isImeComposingKeyEvent|useImeKeyGuard/);
    assert.match(readDesktop("src/components/AskQuestionDeck.tsx"), /isImeComposingKeyEvent|useImeKeyGuard/);
    assert.match(readDesktop("src/lib/usePaletteNav.ts"), /isImeComposingKeyEvent|useImeKeyGuard/);
    assert.match(readDesktop("src/components/ModelSwitchDropdown.tsx"), /isImeComposingKeyEvent|useImeKeyGuard/);
    const agentsSrc = readDesktop("src/views/AgentsView.tsx");
    assert.match(agentsSrc, /composer\.isImeGuarded\(/, "AgentsView slash popup & composer keydown must use composer.isImeGuarded");
  });

  // -------------------------------------------------------------------------
  // 6. CLI-P1-01: Cold-Cache sessionEventsCache Invalidation
  // -------------------------------------------------------------------------

  test("CLI-P1-01: invalidateCachedSession(agentKey) invalidates in-flight cold-cache prefetches", async () => {
    let resolveFetch!: (val: { sessionKey: string; events: ConvEvent[] }) => void;
    const prefetcher = cacheMod.createSessionPrefetcher(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );

    // Cold cache: agent A / session S1 is not yet in cache or sessionEpochs
    const p = prefetcher.prefetch("dev1", "dev1/hc:a1", "S1");
    // Session reset invalidates by agentKey alone while prefetch is in flight
    cacheMod.invalidateCachedSession("dev1/hc:a1");
    // Stale pre-clear response resolves
    resolveFetch({ sessionKey: "S1", events: [mkUser("stale-1", "S1", 100, "1", "stale pre-clear")] });
    await p;

    assert.equal(
      cacheMod.getCachedSessionEvents("dev1/hc:a1", "S1"),
      null,
      "in-flight cold-cache prefetch must NOT populate SWR cache after invalidateCachedSession(agentKey)",
    );
  });

  // -------------------------------------------------------------------------
  // 7. CLI-P1-02 & CLI-P1-03: Optimistic False-Match & Interleave Ordering
  // -------------------------------------------------------------------------

  test("CLI-P1-02: repeating identical prompt within 60s or on ts=0 history never false-matches prior completed turn", () => {
    const history: chatFoldMod.ChatRow[] = [
      { kind: "user", id: "u0", text: "继续", ts: 1000, attachedLines: [], attachedCount: 0 },
      { kind: "assistant", id: "a0", text: "好的，第一步已完成。", ts: 5000 },
    ];
    const repeatSend: queueLogicMod.OutgoingSendLike = {
      id: "out-repeat",
      text: "继续",
      attachedCount: 0,
      ts: 25_000,
      state: "sent",
    };
    const rec = queueLogicMod.reconcileOutgoingSends([repeatSend], history, "idle", 26_000);
    assert.deepEqual(rec.matchedIds, [], "new '继续' at t=25s must NOT false-match old turn from t=1s");
    assert.equal(rec.unmatched.length, 1);
    assert.equal(rec.awaitingReply, true);

    // ts === 0 old turn with watermark seenUserRowIds must NEVER match new identical send
    const zeroTsHistory: chatFoldMod.ChatRow[] = [
      { kind: "user", id: "u-zero", text: "ok", ts: 0, attachedLines: [], attachedCount: 0 },
      { kind: "assistant", id: "a-zero", text: "done", ts: 0 },
    ];
    const sendWithWatermark = {
      id: "out-zero-repeat",
      text: "ok",
      attachedCount: 0,
      ts: 50_000,
      state: "sent" as const,
      seenUserRowIds: ["u-zero"],
    };
    const recZero = queueLogicMod.reconcileOutgoingSends([sendWithWatermark], zeroTsHistory, "idle", 51_000);
    assert.deepEqual(recZero.matchedIds, [], "watermarked send must NOT match pre-existing ts=0 user row");
    assert.equal(recZero.awaitingReply, true);

    // Second distinct image-only turn must not false-match an older image-only turn
    const oldImgRows: chatFoldMod.ChatRow[] = [
      { kind: "user", id: "u-img0", text: "", ts: 1_000, attachedLines: ["/tmp/old.png"], attachedCount: 1 },
      { kind: "assistant", id: "a-img0", text: "saw old image", ts: 2_000 },
    ];
    const newImgSend: queueLogicMod.OutgoingSendLike = {
      id: "out-img2",
      text: "",
      attachedCount: 1,
      uploadedPaths: ["/tmp/new.png"],
      ts: 20_000,
      state: "sent",
    };
    const recImg = queueLogicMod.reconcileOutgoingSends([newImgSend], oldImgRows, "idle", 21_000);
    assert.deepEqual(recImg.matchedIds, [], "new image-only send must NOT match older different image turn");
  });

  test("CLI-P1-03: interleaveOptimisticSends places newly sent message BELOW prior assistant reply when no turn_end exists", () => {
    const rows: chatFoldMod.ChatRow[] = [
      { kind: "user", id: "u-old", text: "问题", ts: 500, attachedLines: [], attachedCount: 0 },
      { kind: "assistant", id: "a-old", text: "回答", ts: 800 },
    ];
    const send1: queueLogicMod.OutgoingSendLike = {
      id: "send1",
      text: "追问",
      attachedCount: 0,
      ts: 1500,
      state: "sent",
    };
    const out = queueLogicMod.interleaveOptimisticSends(rows, [send1]);
    assert.deepEqual(
      out.map((item) => (item.kind === "row" ? item.row.id : `out:${item.send.id}`)),
      ["u-old", "a-old", "out:send1"],
      "send1 must appear BELOW A_old, not jump above it",
    );

    // Same when A_old has ts === 0
    const rowsZero: chatFoldMod.ChatRow[] = [
      { kind: "user", id: "u-old", text: "问题", ts: 500, attachedLines: [], attachedCount: 0 },
      { kind: "assistant", id: "a-zero", text: "回答", ts: 0 },
    ];
    const outZero = queueLogicMod.interleaveOptimisticSends(rowsZero, [send1]);
    assert.deepEqual(
      outZero.map((item) => (item.kind === "row" ? item.row.id : `out:${item.send.id}`)),
      ["u-old", "a-zero", "out:send1"],
    );
  });

  // -------------------------------------------------------------------------
  // 8. CLI-P1-04: SubagentAsidePanel Primitive Deps
  // -------------------------------------------------------------------------

  test("CLI-P1-04: SubagentAsidePanel effects depend on primitive ids, never the full parentAgent object", () => {
    const workSrc = readDesktop("src/shell/ShellWork.tsx");
    const panelIdx = workSrc.indexOf("function SubagentAsidePanel()");
    assert.ok(panelIdx >= 0);
    const panelBlock = workSrc.slice(panelIdx, panelIdx + 3600);
    assert.equal(
      /\},\s*\[[^\]]*\bparentAgent\b[^\]]*\]\s*\)/.test(panelBlock),
      false,
      "SubagentAsidePanel useEffects must NOT depend on full parentAgent reference",
    );
  });

  // -------------------------------------------------------------------------
  // 9. CLI-P1-05: createBufferedEventMerger Replace & Reset Fencing
  // -------------------------------------------------------------------------

  test("CLI-P1-05: createBufferedEventMerger drops prePageBuffer on replace and reset() cancels pending 16ms liveBatch", async () => {
    const received: Array<{ ids: string[]; replace: boolean }> = [];
    const merger = chatFoldMod.createBufferedEventMerger((evs, opts) => {
      received.push({ ids: evs.map((e) => e.id), replace: Boolean(opts?.replace) });
    }, 5000);

    // Stale pre-page event arrives before initial replacement page
    merger.onStreamEvent(mkAssistant("old-pre-page", "S1", 100, "1", "stale"));
    merger.onInitialPage([mkAssistant("new-s2", "S2", 200, "1", "fresh")], { replace: true });
    assert.deepEqual(
      received,
      [{ ids: ["new-s2"], replace: true }],
      "onInitialPage({ replace: true }) must NOT concatenate stale prePageBuffer into the replaced session",
    );

    // Queue a 16ms liveBatch then call reset() before timer fires
    merger.onStreamEvent(mkAssistant("stale-live-1", "S2", 210, "2", "stale live"));
    assert.equal(typeof (merger as unknown as Record<string, unknown>).reset, "function", "merger must expose reset()");
    (merger as unknown as { reset: () => void }).reset();
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(received.length, 1, "reset() must cancel pending 16ms liveBatch flush");
    merger.dispose();
  });

  // -------------------------------------------------------------------------
  // 10. CLI-P1-06 & CLI-P1-07: Hibernation olderCursor & loadOlder > 4000
  // -------------------------------------------------------------------------

  test("CLI-P1-06 & CLI-P1-07: loadOlder preserves older pages beyond 4000 events and hibernation preserves olderCursor", () => {
    // Build 4000 existing events (pos 1001..5000)
    const existing: ConvEvent[] = [];
    for (let i = 0; i < 4000; i += 1) {
      existing.push(mkUser(`e-${1001 + i}`, "S1", 100_000 + i, String(1001 + i), `msg ${i}`));
    }
    // Load 200 older events (pos 801..1000)
    const olderPage: ConvEvent[] = [];
    for (let i = 0; i < 200; i += 1) {
      olderPage.push(mkUser(`e-${801 + i}`, "S1", 50_000 + i, String(801 + i), `old ${i}`));
    }
    const res = chatFoldMod.reconcileSessionEventsBatch({
      kind: "older",
      prevEvents: existing,
      owner: { agentKey: "a1", sessionKey: "S1" },
      track: { agentKey: "a1", sessionKey: "S1" },
      requestAgentKey: "a1",
      requestSessionKey: "S1",
      responseSessionKey: "S1",
      responseEvents: olderPage,
      more: true,
      nextBefore: "800",
      beforeCursor: "1001",
    });
    assert.equal(res.action, "merge");
    assert.equal(res.events.length, 4200, "loadOlder must NOT silently drop newly fetched older events beyond 4000");
    assert.equal(res.events[0]?.id, "e-801");

    // Subsequent live SSE append must NOT wipe out the 4200 loaded events back to 4000
    const afterLive = chatFoldMod.mergeConvEvents(res.events, [
      mkAssistant("live-5001", "S1", 200_000, "5001", "new live reply"),
    ]);
    assert.ok(afterLive.length >= 4200, "live append must preserve explicitly loaded older pages");
    assert.equal(afterLive[0]?.id, "e-801");

    // Hibernation in AgentsView must update olderCursor when trimming events (never blindly slice(-120))
    const agentsSrc = readDesktop("src/views/AgentsView.tsx");
    const hibIdx = agentsSrc.indexOf("setChatDomHibernated(true)");
    assert.ok(hibIdx >= 0);
    const hibBlock = agentsSrc.slice(hibIdx, hibIdx + 550);
    assert.match(hibBlock, /setOlderCursor|!nextOlderPos/, "background hibernation must update olderCursor or skip unreloadable trim");
  });

  // -------------------------------------------------------------------------
  // 11. CLI-P1-10: Cancel during upload, injected TTL, pendingSwitch before drain
  // -------------------------------------------------------------------------

  test("CLI-P1-10: dismissed send does not fire terminal.send after upload, injectedTerminal TTL expires, and drainAgentQueueIfReady honors pendingSwitch", async () => {
    const prevServer = settingsStore.get().server;
    const origCall = mockApi.call;
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    let resolveUpload!: (res: { paths: string[] }) => void;

    settingsStore.set({ ...settingsStore.get(), server: DEMO_URL });
    liveStore.set({
      ...liveStore.get(),
      devices: { host1: { id: "host1", name: "Host", kind: "host", platform: "darwin", online: true } },
    });
    mockApi.call = (async (_to: string, method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "terminal.put") {
        return new Promise((resolve) => {
          resolveUpload = resolve;
        });
      }
      return { ok: true };
    }) as typeof mockApi.call;

    try {
      const agent = { key: "host1/hc:cancel1", deviceId: "host1", status: "idle" as const, harness: "claude" };
      const pSend = chatQueueMod.sendPromptNow(agent, "cancel me", [
        {
          id: "att-1",
          sig: "sig-1",
          name: "a.png",
          mime: "image/png",
          size: 10,
          kind: "image",
          put: { name: "a.png", mime: "image/png", data: "AAAA" },
        },
      ]);
      // Wait a microtask so terminal.put is in flight, then dismiss the send
      await Promise.resolve();
      const outgoing = chatQueueMod.chatQueueStore.get().outgoingByAgent[agent.key] ?? [];
      assert.equal(outgoing.length, 1);
      chatQueueMod.dismissOutgoingSend(agent.key, outgoing[0]!.id);
      resolveUpload({ paths: ["/tmp/a.png"] });
      const ok = await pSend;
      assert.equal(ok, false, "dismissed send must abort before terminal.send");
      assert.equal(
        calls.some((c) => c.method === "terminal.send"),
        false,
        "terminal.send must NOT fire for a dismissed send",
      );

      // Test drainAgentQueueIfReady delivers pendingSwitchByAgent BEFORE queued prompt
      calls.length = 0;
      const agentSw = { key: "host1/hc:sw-order", deviceId: "host1", status: "idle" as const, harness: "claude" };
      chatQueueMod.schedulePendingModelSwitch(agentSw, { modelId: "claude-opus-4-6" });
      chatQueueMod.enqueuePrompt(agentSw, "run on new model", []);
      chatQueueMod.drainAgentQueueIfReady(agentSw);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(calls[0]?.method, "agent.setModel", "drainAgentQueueIfReady must deliver pendingSwitch before queued prompt");
      assert.equal(
        calls.some((c) => c.method === "terminal.send"),
        false,
        "queued prompt must wait until pendingSwitch completes",
      );

      // Test injectedTerminalByAgent TTL helper
      const freshFn = (chatQueueMod as Record<string, unknown>).getFreshInjectedTerminalTexts as
        | ((records: Array<{ text: string; at: number }>, now: number) => Set<string>)
        | undefined;
      assert.equal(typeof freshFn, "function", "expected getFreshInjectedTerminalTexts in chatQueue.ts");
      const fresh = freshFn!(
        [
          { text: "expired-item", at: 1_000 },
          { text: "fresh-item", at: 19_000 },
        ],
        20_000,
      );
      assert.deepEqual([...fresh], ["fresh-item"]);
    } finally {
      mockApi.call = origCall;
      settingsStore.set({ ...settingsStore.get(), server: prevServer });
    }
  });

  // -------------------------------------------------------------------------
  // 12. CLI-P1-12: Relay Unauthorized Cleanup & /v1/notify Socket Dedup
  // -------------------------------------------------------------------------

  test("CLI-P1-12: desktop relay closes cleanly on 4001 unauthorized and never loops or duplicates /v1/notify sockets", async () => {
    const sockets: Array<{
      url: string;
      readyState: number;
      closed: boolean;
      onopen: (() => void) | null;
      onmessage: ((ev: { data: string }) => void) | null;
      onclose: ((ev: { code: number; reason: string }) => void) | null;
      close: () => void;
    }> = [];

    class FakeWS {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      url: string;
      readyState = 1;
      closed = false;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
      send() {}
      close() {
        this.closed = true;
        this.readyState = 3;
      }
    }

    const g = globalThis as Record<string, unknown>;
    const origWS = g.WebSocket;
    g.WebSocket = FakeWS;
    try {
      startRelayLink("https://pocket.example.com", "placeholder-token");
      const mainWs = sockets.find((s) => s.url.includes("/v1/ws"));
      const notifyWs = sockets.find((s) => s.url.includes("/v1/notify"));
      assert.ok(mainWs, "expected main WS");
      assert.ok(notifyWs, "expected notify WS");

      // Simulate server rejecting token with 4001
      mainWs.onclose?.({ code: 4001, reason: "revoked" });
      assert.equal(liveStore.get().link, "unauthorized");
      assert.equal(notifyWs.closed, true, "4001 unauthorized must close notifyWs cleanly via this.close()");

      // Static check: tokenStillValid false calls this.close(), openNotify checks this.notifyWs !== ws
      const relaySrc = readDesktop("src/lib/relay.ts");
      assert.match(relaySrc, /if\s*\(\s*!ok\s*&&\s*!this\.closed\s*\)\s*\{[\s\S]{0,120}this\.close\(\)/);
      assert.match(relaySrc, /ws\.onmessage\s*=\s*\(ev\)\s*=>\s*\{\s*if\s*\(\s*this\.notifyWs\s*!==\s*ws/);
    } finally {
      stopRelayLink();
      g.WebSocket = origWS;
    }
  });

  // -------------------------------------------------------------------------
  // 13. CLI-P1-13: HarmonyOS Cold-Launch Deep-Link, Safe-Area Replay & Camera Permission
  // -------------------------------------------------------------------------

  test("CLI-P1-13: HarmonyOS replays cold-launch deep-link URL & safe-area dips and maps CAMERA vs MICROPHONE permissions with .catch()", () => {
    const indexEts = readHarmony("entry/src/main/ets/pages/Index.ets");
    const bridgeEts = readHarmony("entry/src/main/ets/bridge/PocketHarmonyBridge.ets");
    const moduleJson = readHarmony("entry/src/main/module.json5");
    const appTsx = readDesktop("src/App.tsx");

    // 1. Deep-link buffering when React hasn't mounted yet + replay in App.tsx
    assert.match(indexEts, /__POCKET_PENDING_OPEN_URL__/);
    assert.match(appTsx, /__POCKET_PENDING_OPEN_URL__|consumePendingOpenUrl/);

    // 2. setSafeAreaListener replays cached (topDip, bottomDip)
    const saIdx = bridgeEts.indexOf("setSafeAreaListener(");
    assert.ok(saIdx >= 0);
    const saBlock = bridgeEts.slice(saIdx, saIdx + 300);
    assert.match(saBlock, /listener\s*\(\s*this\.topDip\s*,\s*this\.bottomDip\s*\)/);

    // 3. Permission mapping checks VIDEO_CAPTURE / CAMERA and has .catch()
    assert.match(moduleJson, /ohos\.permission\.CAMERA/);
    assert.match(bridgeEts, /ohos\.permission\.CAMERA/);
    const permIdx = indexEts.indexOf(".onPermissionRequest(");
    assert.ok(permIdx >= 0);
    const permBlock = indexEts.slice(permIdx, permIdx + 1300);
    assert.match(permBlock, /VIDEO_CAPTURE/);
    assert.match(permBlock, /ohos\.permission\.CAMERA/);
    assert.match(permBlock, /\.catch\s*\(/);
  });

  // -------------------------------------------------------------------------
  // 14. CLI-P2-01: uploadLargeFile xhr.timeout & IPv6 Double-Bracketing
  // -------------------------------------------------------------------------

  test("CLI-P2-01: uploadLargeFile sets explicit xhr.timeout + ontimeout and never double-brackets IPv6", () => {
    const formatHost = (uploadMod as Record<string, unknown>).formatDirectHttpHost as
      | ((addr: string) => string)
      | undefined;
    assert.equal(typeof formatHost, "function", "expected formatDirectHttpHost export in uploadLargeFile.ts");
    assert.equal(formatHost!("127.0.0.1"), "127.0.0.1");
    assert.equal(formatHost!("::1"), "[::1]");
    assert.equal(formatHost!("[::1]"), "[::1]");
    assert.equal(formatHost!("[fe80::1]"), "[fe80::1]");

    const uploadSrc = readDesktop("src/lib/uploadLargeFile.ts");
    assert.equal(/xhr\.timeout\s*=\s*0\s*;/.test(uploadSrc), false, "xhr.timeout must NOT be 0 (infinite hang)");
    assert.match(uploadSrc, /xhr\.ontimeout\s*=/);
  });

  // -------------------------------------------------------------------------
  // 15. CLI-P2-03: RichMarkdown 4-Backtick & Info-String Fences
  // -------------------------------------------------------------------------

  test("CLI-P2-03: RichMarkdown & normalizeMarkdownText handle 4-backtick nested fences and info-string attributes", () => {
    const nested = [
      "````markdown",
      "Here is an example:",
      "```ts",
      "const x = 1;",
      "```",
      "````",
    ].join("\n");

    const htmlNested = renderToStaticMarkup(React.createElement(markdownMod.RichMarkdown, { text: nested }));
    const preMatches = htmlNested.match(/class="md-pre-wrap"/g) ?? [];
    assert.equal(preMatches.length, 1, `4-backtick fence containing 3-backtick block must stay 1 code fence, got ${preMatches.length}`);
    assert.match(htmlNested, /const x = 1;/);

    const infoFence = ['```ts title="foo.ts"', "export const a = 42;", "```"].join("\n");
    const htmlInfo = renderToStaticMarkup(React.createElement(markdownMod.RichMarkdown, { text: infoFence }));
    assert.match(htmlInfo, /class="md-pre-wrap"/, 'info-string fence ```ts title="foo.ts" must render as CodeFence');
    assert.match(htmlInfo, /class="md-pre-lang mono">ts<\/span>/);
    assert.match(htmlInfo.replace(/<[^>]+>/g, ""), /export const a = 42;/);
  });

  // -------------------------------------------------------------------------
  // 16. CLI-P2-05: shellStore Tab Validation & workspacePersist Isolation
  // -------------------------------------------------------------------------

  test("CLI-P2-05: shellStore drops incomplete persisted tabs and workspacePersist isolates throwing section hydrators", async () => {
    workspaceMod.resetWorkspacePersistForTest();

    let secondHydrated = false;
    workspaceMod.registerWorkspaceSection("chatQueue", {
      serialize: () => undefined,
      hydrate: () => {
        throw new Error("corrupt section boom");
      },
    });
    workspaceMod.registerWorkspaceSection("composerDrafts", {
      serialize: () => undefined,
      hydrate: () => {
        secondHydrated = true;
      },
    });

    storage.set(
      workspaceMod.WORKSPACE_STATE_KEY,
      JSON.stringify({
        version: 1,
        updatedAt: Date.now(),
        chatQueue: { broken: true },
        composerDrafts: { ok: true },
        shellState: {
          tabs: [
            { id: "bad-agent", kind: "agent" }, // missing agentKey!
            { id: "bad-file", kind: "file", agentKey: "a1" }, // missing path!
            { id: "bad-web", kind: "web", title: "x" }, // missing url!
            { id: "good-agent", kind: "agent", agentKey: "h1/hc:t1", mode: "chat" },
          ],
          active: "good-agent",
          selectedSpace: null,
          activeBySpace: {},
          panel: null,
          panelWidth: 368,
        },
      }),
    );

    await workspaceMod.hydrateWorkspaceState();
    assert.equal(secondHydrated, true, "error in one section hydrator must NOT abort hydrating subsequent sections");

    const tabs = shellStoreMod.shellStore.get().tabs;
    assert.deepEqual(
      tabs.map((t) => t.id),
      ["good-agent"],
      "incomplete persisted tabs missing required kind-specific fields must be filtered out",
    );
  });
});
