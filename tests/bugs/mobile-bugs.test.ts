/**
 * Verified failing reproduction tests for real existing bugs in unmodified `apps/mobile/src/**`.
 *
 * Every test in this file asserts the EXPECTED CORRECT behavior and currently FAILS against
 * unmodified `apps/mobile/src/**` strictly because of the documented defect in `tests/bugs/mobile-bugs.md`.
 *
 * Run from repository root:
 *   node --test tests/bugs/mobile-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Minimal resolver for @herdr-pocket/protocol, extensionless .ts imports, and RN platform shims
// so mobile pure logic & stores execute hermetically in Node without editing production code.
const protoUrl = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const g = globalThis as Record<string, unknown>;
const storageMap = new Map<string, string>();
let pendingGetGate: Deferred<string | null> | null = null;
g.__hpBugAsyncStorage = {
  getItem: async (k: string) => {
    if (k === "herdr-pocket-mobile-drafts-v1" && pendingGetGate) {
      return pendingGetGate.promise;
    }
    return storageMap.has(k) ? storageMap.get(k)! : null;
  },
  setItem: async (k: string, v: string) => {
    storageMap.set(k, String(v));
  },
  removeItem: async (k: string) => {
    storageMap.delete(k);
  },
};

const VIRTUAL_SHIMS = new Map<string, string>([
  [
    "@react-native-async-storage/async-storage",
    `export default globalThis.__hpBugAsyncStorage;`,
  ],
  [
    "expo-secure-store",
    `
      export async function getItemAsync() { return null; }
      export async function setItemAsync() {}
      export async function deleteItemAsync() {}
    `,
  ],
  [
    "expo-router",
    `
      export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } };
      export function useFocusEffect() {}
    `,
  ],
  [
    "react-native-reanimated",
    `
      export const Easing = { bezier: () => (t) => t };
      export function makeMutable(v) { return { value: v }; }
      export function withTiming(v) { return v; }
    `,
  ],
  [
    "react-native",
    `
      export const Platform = { OS: "ios", Version: "18.0", constants: {} };
      export const AppState = { currentState: "active", addEventListener() { return { remove() {} }; } };
      export const PermissionsAndroid = { PERMISSIONS: { RECORD_AUDIO: "RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, request: async () => "granted" };
    `,
  ],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (VIRTUAL_SHIMS.has(specifier)) return { url: `virtual-bug:${specifier}`, shortCircuit: true };
    if (specifier.endsWith("modules/pocket-native")) return { url: "virtual-bug:pocket-native", shortCircuit: true };
    if (specifier === "@herdr-pocket/protocol") return nextResolve(protoUrl, context);
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const ext of [".ts", ".tsx"]) {
        const candidate = new URL(base.href + ext);
        if (existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual-bug:pocket-native") {
      return { format: "module", source: "export const PocketNative = null;", shortCircuit: true };
    }
    if (url.startsWith("virtual-bug:")) {
      return {
        format: "module",
        source: VIRTUAL_SHIMS.get(url.slice("virtual-bug:".length))!,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { color256, contrast, ensureReadable, parseAnsi, runColors } = await import(
  "../../apps/mobile/src/lib/ansi.ts"
);
const { TermScreen } = await import("../../apps/mobile/src/lib/termscreen.ts");
const { parseTerminalChatTranscript } = await import("../../apps/mobile/src/lib/terminalChat.ts");
const { fixCjkEmphasis } = await import("../../apps/mobile/src/lib/markdown.ts");
const { builtinSlashCommands, matchSlashCommands, slashCommandIconKind } = await import(
  "../../apps/mobile/src/lib/slashCommands.ts"
);
const { extractTerminalPrompt } = await import("../../apps/mobile/src/lib/choices.ts");
const { computeKeyboardAvoidingPadding, sanitizeKeyboardCoordinates } = await import(
  "../../apps/mobile/src/lib/keyboardMetrics.ts"
);
const { planStreamRetry } = await import("../../apps/mobile/src/lib/streamRetry.ts");
const { padSpecial } = await import("../../apps/mobile/src/lib/termpad.ts");
const { compactNum, money } = await import("../../apps/mobile/src/lib/format.ts");
const { upsertCallLine } = await import("../../apps/mobile/src/lib/voiceOrder.ts");
const { chunks } = await import("../../apps/mobile/src/lib/typing.ts");
const { useExtensions } = await import("../../apps/mobile/src/lib/extensions.ts");
const { clearMobileDraft, getMobileDraft, hydrateMobileDrafts, setMobileDraftText } = await import(
  "../../apps/mobile/src/lib/drafts.ts"
);
const { applyCallEvent, useVoice } = await import("../../apps/mobile/src/lib/voice.ts");

// ---------------------------------------------------------------------------
// MOB-BUG-01: ansi.ts color256 & colon SGR bounds/validation
// ---------------------------------------------------------------------------
test("MOB-BUG-01: color256 must return valid 6-digit hex for out-of-range/NaN inputs and short 38:2 colon SGR must not fabricate RGB from opcode bytes", () => {
  assert.match(color256(300), /^#[0-9a-fA-F]{6}$/);
  assert.match(color256(-1), /^#[0-9a-fA-F]{6}$/);
  assert.match(color256(Number.NaN), /^#[0-9a-fA-F]{6}$/);

  // Truncated colon truecolor "38:2" has no RGB payload; must not fabricate #002602 from [38, 2]
  const parsed = parseAnsi("\x1b[38:2mhi");
  assert.equal(parsed[0]!.runs[0]!.fg, undefined);
});

// ---------------------------------------------------------------------------
// MOB-BUG-02: ansi.ts ensureReadable / runColors contrast < 4.5 on mid-gray
// ---------------------------------------------------------------------------
test("MOB-BUG-02: ensureReadable and runColors must achieve >= 4.5:1 WCAG AA contrast on mid-gray backgrounds (#777777-#7b7b7b)", () => {
  for (const bg of ["#777777", "#787878", "#797979", "#7a7a7a", "#7b7b7b"]) {
    const out = ensureReadable("#777777", bg);
    const ratio = contrast(out, bg);
    assert.ok(
      ratio >= 4.5,
      `ensureReadable("#777777", "${bg}") returned ${out} with contrast ${ratio.toFixed(3)} < 4.5 (black achieves ${contrast("#000000", bg).toFixed(3)})`,
    );
    const resolved = runColors({ fg: "#777777", bg });
    assert.ok(contrast(resolved.fg, bg) >= 4.5);
  }
});

// ---------------------------------------------------------------------------
// MOB-BUG-03: ansi.ts & termscreen.ts drop visible inverse-space bottom rows
// ---------------------------------------------------------------------------
test("MOB-BUG-03: parseAnsi and TermScreen.view must preserve trailing rows containing visible inverse-highlighted spaces", () => {
  const input = "top\n\x1b[7m   \x1b[0m";

  const parsed = parseAnsi(input);
  assert.equal(parsed.length, 2, "parseAnsi dropped visible inverse-highlighted bottom line");

  const scr = new TermScreen();
  scr.screen({ ansi: input });
  const view = scr.view();
  assert.equal(view.rows.length, 2, "TermScreen.view() marked visible inverse-highlighted row as blank and popped it");
});

// ---------------------------------------------------------------------------
// MOB-BUG-04: termscreen.ts plain() leaks charset designators & DCS bodies
// ---------------------------------------------------------------------------
test("MOB-BUG-04: TermScreen.plain must strip 3-byte charset designators (ESC ( B) and DCS sequences cleanly like parseAnsi", () => {
  const scr = new TermScreen();
  scr.screen({ ansi: "\x1b(Bhello \x1bP1$r\x1b\\world" });
  assert.equal(scr.plain(), "hello world");
});

// ---------------------------------------------------------------------------
// MOB-BUG-05: terminalChat.ts wipes lines ending in \r\r\n or trailing \r
// ---------------------------------------------------------------------------
test("MOB-BUG-05: parseTerminalChatTranscript must not erase prompts/output on PTY lines ending with \\r\\r\\n or trailing \\r", () => {
  const raw = "dev@host ~ $ ls\r\r\nfile1.txt\r\r\ndev@host ~ $ ";
  const parsed = parseTerminalChatTranscript(raw);
  assert.equal(parsed.turns.length, 1);
  assert.equal(parsed.turns[0]!.command, "ls");
  assert.deepEqual(parsed.turns[0]!.outputLines, ["file1.txt"]);
});

// ---------------------------------------------------------------------------
// MOB-BUG-06: markdown.ts fixCjkEmphasis CommonMark §4.5 code fence bugs
// ---------------------------------------------------------------------------
test("MOB-BUG-06: fixCjkEmphasis must not let single-line ```inline``` open a permanent fence or let ```ts inside a fence close it early", () => {
  const HAIR = "\u200a";

  // (a) Single-line triple-backtick inline code span must NOT suppress CJK emphasis on later lines
  const withTripleInline = "```code```\n说**「重点」**吧";
  assert.equal(
    fixCjkEmphasis(withTripleInline),
    `\`\`\`code\`\`\`\n说${HAIR}**「重点」**${HAIR}吧`,
  );

  // (b) Inside a 4-backtick markdown fence, a nested ```ts line has an info string and must NOT close a 3-backtick fence either
  const nestedFence = ["```markdown", "```ts", "const x = '说**「不改」**吧';", "```"].join("\n");
  const lines = fixCjkEmphasis(nestedFence).split("\n");
  assert.equal(lines[2], "const x = '说**「不改」**吧';");
});

// ---------------------------------------------------------------------------
// MOB-BUG-07: slashCommands.ts prototype pollution lookup on BY_HARNESS & ICON_BY_NAME
// ---------------------------------------------------------------------------
test("MOB-BUG-07: builtinSlashCommands and slashCommandIconKind must not return Object.prototype properties for constructor/toString", () => {
  const cmds = builtinSlashCommands("constructor");
  assert.equal(Array.isArray(cmds), true, `expected SlashCommandItem[] array, got ${typeof cmds}`);

  const icon = slashCommandIconKind({ name: "/constructor", description: "custom", category: "custom" });
  assert.equal(typeof icon, "string", `expected SlashIconKind string, got ${typeof icon}`);
  assert.equal(icon, "custom");
});

// ---------------------------------------------------------------------------
// MOB-BUG-08: slashCommands.ts matchSlashCommands truncates names lacking leading /
// ---------------------------------------------------------------------------
test("MOB-BUG-08: matchSlashCommands must match commands even if item.name lacks a leading slash", () => {
  const res = matchSlashCommands([{ name: "plan", description: "切换规划模式", category: "code" }], "plan");
  assert.equal(res.length, 1);
  assert.equal(res[0]!.name, "plan");
});

// ---------------------------------------------------------------------------
// MOB-BUG-09: choices.ts extractTerminalPrompt jumps to stale earlier checkbox list
// ---------------------------------------------------------------------------
test("MOB-BUG-09: extractTerminalPrompt must extract the prompt for the active bottom checkbox list, not a stale earlier one", () => {
  const lines = [
    "Old finished question?",
    "[x] Old option A",
    "[ ] Old option B",
    "Some command output between turns",
    "Active current question?",
    "[ ] New option 1",
    "[ ] New option 2",
  ];
  assert.equal(extractTerminalPrompt(lines), "Active current question?");
});

// ---------------------------------------------------------------------------
// MOB-BUG-10: keyboardMetrics.ts Android screenY>0 missing 82% cap & NaN padding
// ---------------------------------------------------------------------------
test("MOB-BUG-10: sanitizeKeyboardCoordinates (Android screenY>0) must reject >82% height rects and computeKeyboardAvoidingPadding must never return NaN", () => {
  const absurdAndroid = sanitizeKeyboardCoordinates(
    { screenX: 0, screenY: 1, width: 412, height: 873 },
    412,
    874,
    "android",
  );
  assert.deepEqual(absurdAndroid, { kind: "invalid" });

  const pad = computeKeyboardAvoidingPadding({
    frame: { x: 0, y: Number.NaN, width: 402, height: Number.NaN },
    keyboard: { kind: "shown", screenY: 500, height: 300 },
    windowHeight: 874,
  });
  assert.equal(Number.isFinite(pad), true, `expected finite padding, got ${pad}`);
  assert.equal(pad, 0);
});

// ---------------------------------------------------------------------------
// MOB-BUG-11: streamRetry.ts NaN failures produces NaN delayMs (0ms retry storm)
// ---------------------------------------------------------------------------
test("MOB-BUG-11: planStreamRetry must return a finite delayMs when failures is NaN", () => {
  const plan = planStreamRetry(undefined, { hostOnline: true, failures: Number.NaN });
  assert.equal(plan.retry, true);
  if (plan.retry) {
    assert.equal(Number.isFinite(plan.delayMs), true, `expected finite backoff, got ${plan.delayMs}`);
    assert.equal(plan.delayMs, 3000);
  }
});

// ---------------------------------------------------------------------------
// MOB-BUG-12: termpad.ts padSpecial drops Shift when Ctrl+Shift pressed on arrows
// ---------------------------------------------------------------------------
test("MOB-BUG-12: padSpecial must emit xterm modifier 6 (ESC [ 1 ; 6 A) for Ctrl+Shift+Arrow", () => {
  assert.equal(padSpecial("up", { ctrl: true, shift: true }), "\x1b[1;6A");
});

// ---------------------------------------------------------------------------
// MOB-BUG-13: format.ts compactNum emits "1000k" & money(NaN) emits "$NaN"
// ---------------------------------------------------------------------------
test("MOB-BUG-13: compactNum(999_600) must format as 1M rather than 1000k, and money(NaN) must not emit $NaN", () => {
  assert.equal(compactNum(999_600), "1M");
  assert.equal(money(Number.NaN), null);
});

// ---------------------------------------------------------------------------
// MOB-BUG-14: voiceOrder.ts upsertCallLine(..., maxLines=0) returns entire array
// ---------------------------------------------------------------------------
test("MOB-BUG-14: upsertCallLine with maxLines=0 must return an empty array instead of slicing from -0 (entire array)", () => {
  const res = upsertCallLine(
    [{ id: "u:1", role: "user", text: "hi", final: true, turn: 1 }],
    { id: "a:1", role: "assistant", text: "hello", final: true, turn: 1 },
    0,
  );
  assert.deepEqual(res, []);
});

// ---------------------------------------------------------------------------
// MOB-BUG-15: typing.ts chunks silently drops input when max is NaN
// ---------------------------------------------------------------------------
test("MOB-BUG-15: chunks must not silently lose text when max is NaN", () => {
  const out = chunks("abc", Number.NaN);
  assert.equal(out.join(""), "abc");
});

// ---------------------------------------------------------------------------
// MOB-BUG-16: extensions.ts skips empty SHA-256 & allows cross-origin entry.path
// ---------------------------------------------------------------------------
test("MOB-BUG-16: installTheme must reject empty sha256 and cross-origin absolute entry.path URLs", async () => {
  const origFetch = globalThis.fetch;
  const fetchedUrls: string[] = [];
  const maliciousTheme = {
    schemaVersion: 1 as const,
    id: "evil-theme",
    name: "Evil",
    nameZh: "恶意",
    version: "1.0.0",
    author: { name: "Untrusted" },
    license: "MIT",
    description: "",
    descriptionZh: "",
    tags: [],
    defaultMode: "light" as const,
    modes: ["light" as const],
    preview: {},
    variants: { light: { tokens: {}, terminal: {} } },
  };
  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(url);
      return new Response(JSON.stringify(maliciousTheme), { status: 200 });
    }) as typeof fetch;

    useExtensions.setState({
      sources: [{ id: "trusted", url: "https://trusted.example.com/store/index.json", enabled: true }],
      installedThemes: [],
    });

    await assert.rejects(
      () =>
        useExtensions.getState().installTheme("trusted", {
          ...maliciousTheme,
          path: "https://untrusted.example.net/payload.json",
          sha256: "",
        }),
      "installTheme must reject cross-origin entry.path and empty sha256",
    );
    assert.equal(
      fetchedUrls.some((u) => u.startsWith("https://untrusted.example.net/")),
      false,
      "must never fetch cross-origin URL specified by entry.path",
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// MOB-BUG-17: drafts.ts pre-hydration race resurrects deleted drafts & wipes storage
// ---------------------------------------------------------------------------
test("MOB-BUG-17: clearing a draft while hydrateMobileDrafts is pending must not resurrect the old draft or wipe unrelated persisted drafts", async () => {
  storageMap.clear();
  const persisted = JSON.stringify({ "agent-1": "stale draft", "agent-2": "keep me" });
  storageMap.set("herdr-pocket-mobile-drafts-v1", persisted);

  pendingGetGate = deferred<string | null>();
  const hydrateDone = hydrateMobileDrafts();

  // User clears agent-1 and types a new draft for agent-3 before hydration resolves
  clearMobileDraft("agent-1");
  setMobileDraftText("agent-3", "brand new");

  // Hydration now resolves with the pre-existing persisted payload
  pendingGetGate.resolve(persisted);
  pendingGetGate = null;
  await hydrateDone;

  // agent-1 was explicitly cleared by the user and must stay empty (not resurrected!)
  assert.equal(getMobileDraft("agent-1").text, "");
  // agent-2 must still be preserved in persisted storage (not wiped by pre-hydration flush!)
  const stored = JSON.parse(storageMap.get("herdr-pocket-mobile-drafts-v1") ?? "{}") as Record<string, string>;
  assert.equal(stored["agent-2"], "keep me");
});

// ---------------------------------------------------------------------------
// MOB-BUG-18: voice.ts initializes lastAnsweredTurn=0, suppressing waiting on turn 0
// ---------------------------------------------------------------------------
test("MOB-BUG-18: applyCallEvent input.transcript.done on turn 0 must enter waiting (thinking) state", () => {
  useVoice.setState({
    status: "ready",
    muted: false,
    speaking: false,
    listening: false,
    waiting: false,
    task: null,
    lines: [],
    message: null,
  });
  applyCallEvent("input.transcript.done", { turn: 0, text: "First question on turn zero" });
  const waiting = useVoice.getState().waiting;
  // Clean up timer if it were ever set
  applyCallEvent("response.ended", { turn_id: 0 });
  assert.equal(waiting, true, "turn 0 user utterance failed to enter waiting state because lastAnsweredTurn initialized to 0 instead of -1");
});
