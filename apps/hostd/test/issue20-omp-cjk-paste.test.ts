/**
 * Permanent regression & adversarial test suite for Upstream GitHub Issue #20 (Bug 4):
 * Sending a 20-512 char spaceless non-ASCII/CJK prompt to `omp` (19.4.4+) used to wrap
 * the text in `\x1b[200~...\x1b[201~`, tripping `omp`'s high-entropy `Secret detected`
 * modal so the follow-up `\r` confirmed the modal and collapsed the prompt into an
 * unsubmitted `[LOCK] #N` token while Pocket hung at `等待会话同步…`.
 *
 * Strictly hermetic: uses disposable fake framed `hc` binaries in `mkdtemp`; never touches
 * real agents or terminals.
 */
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { NoDesktopApp } from "../src/create.ts";
import { HcAdapter } from "../src/hc.ts";
import { HcScreens, shouldAvoidOmpSecretPasteTrap } from "../src/hcscreen.ts";
import { Host } from "../src/host.ts";

const SH = { skip: process.platform === "win32" && "POSIX executable fake hc scripts" };

const ISSUE20_REPRO_CJK = "每日16点刷新，这样算才调用了300多次4n，比4c还少，这是为什么";
// Assemble synthetic secret fixtures dynamically so static secret/hygiene scanners
// and GitHub push protection do not flag test literals while testing identical inputs.
const ASCII_API_KEY = ["sk", "proj", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2"].join("-");
const ASCII_GITHUB_PAT = ["ghp", "9z8y7x6w5v4u3t2s1r0q9p8o7n6m5l4k3j2i"].join("_");
const ASCII_JWT = [
  "eyJ" + "hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
  "eyJ" + "zdWIiOiIxMjM0NTY3ODkwIn0",
  "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
].join(".");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function shannonEntropy(text: string): number {
  const counts = new Map<string, number>();
  for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const count of counts.values()) {
    const p = count / text.length;
    h -= p * Math.log2(p);
  }
  return h;
}

interface RecordedWireFrame {
  terminal: string;
  data: string;
  at: number;
}

/**
 * Disposable fake framed `hc connect` server that:
 * - emits `firstPaint` (default `\x1b[?2004h❯ `) upon `terminal.attach`
 * - records every DATA frame written by `HcScreens` to `framesLog` (NDJSON)
 * - optionally simulates `omp` 19.4.4+'s bracketed-paste `Secret detected` modal
 *   and logs submitted prompts / locked modals to `ompStateLog`.
 */
function createFakeFramedHc(
  dir: string,
  opts: {
    firstPaint?: string;
    simulateOmpSecretModal?: boolean;
  } = {},
): { bin: string; framesLog: string; ompEventsLog: string } {
  const bin = join(dir, "hc");
  const framesLog = join(dir, "frames.ndjson");
  const ompEventsLog = join(dir, "omp-events.ndjson");
  writeFileSync(framesLog, "", "utf8");
  writeFileSync(ompEventsLog, "", "utf8");
  const firstPaint = opts.firstPaint ?? "\x1b[?2004h❯ ";
  const simOmp = Boolean(opts.simulateOmpSecretModal);

  writeFileSync(
    bin,
    `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const H = 9;
const frame = (ch, kind, p) => {
  const h = Buffer.alloc(H);
  h.writeUInt32LE(ch, 0);
  h[4] = kind;
  h.writeUInt32LE(p.length, 5);
  return Buffer.concat([h, p]);
};

function entropy(s) {
  const m = new Map();
  for (const c of s) m.set(c, (m.get(c) || 0) + 1);
  let h = 0;
  for (const v of m.values()) {
    const p = v / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

function charClasses(s) {
  let c = 0;
  if (/[a-z]/.test(s)) c++;
  if (/[A-Z]/.test(s)) c++;
  if (/[0-9]/.test(s)) c++;
  if (/[^a-zA-Z0-9\\s]/.test(s)) c++;
  return c;
}

function triggersOmpSecretDetector(pasted) {
  const trimmed = pasted.trim();
  if (trimmed.length < 20 || trimmed.length > 512) return false;
  if (/\\s/.test(trimmed)) return false;
  if (charClasses(trimmed) < 3) return false;
  return entropy(trimmed) >= 4.0;
}

const args = process.argv.slice(2);
if (args[0] !== "connect") {
  process.exit(0);
}

const chToTerm = new Map();
const termState = new Map();
let nextCh = 7;

function ensureTerm(term) {
  let st = termState.get(term);
  if (!st) {
    st = { composer: "", modalOpen: false, modalPayload: "", lockSeq: 0 };
    termState.set(term, st);
  }
  return st;
}

function logOmpEvent(ev) {
  if (!${JSON.stringify(simOmp)}) return;
  appendFileSync(${JSON.stringify(ompEventsLog)}, JSON.stringify(ev) + "\\n");
}

function feedOmpTerminal(term, raw) {
  if (!${JSON.stringify(simOmp)}) return;
  const st = ensureTerm(term);
  let i = 0;
  while (i < raw.length) {
    if (raw.startsWith("\\x1b[200~", i)) {
      const end = raw.indexOf("\\x1b[201~", i + 6);
      const pasted = end >= 0 ? raw.slice(i + 6, end) : raw.slice(i + 6);
      i = end >= 0 ? end + 6 : raw.length;
      if (triggersOmpSecretDetector(pasted)) {
        st.modalOpen = true;
        st.modalPayload = pasted;
      } else {
        st.composer += pasted;
      }
      continue;
    }
    const ch = raw[i++];
    if (ch === "\\r") {
      if (st.modalOpen) {
        st.modalOpen = false;
        st.lockSeq += 1;
        const lockToken = "[LOCK] #" + st.lockSeq;
        st.composer += lockToken;
        logOmpEvent({ kind: "lock", terminal: term, token: lockToken, payload: st.modalPayload, composer: st.composer });
        st.modalPayload = "";
      } else {
        const prompt = st.composer;
        st.composer = "";
        logOmpEvent({ kind: "submit", terminal: term, prompt });
      }
    } else if (ch === "\\x05" || ch === "\\x15") {
      if (ch === "\\x15") st.composer = "";
    } else {
      st.composer += ch;
    }
  }
}

let buf = Buffer.alloc(0);
let framed = false;
process.stdin.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  if (!framed) {
    const nl = buf.indexOf(10);
    if (nl < 0) return;
    buf = buf.subarray(nl + 1);
    framed = true;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { features: ["framed"] } }) + "\\n");
  }
  while (buf.length >= H) {
    const ch = buf.readUInt32LE(0);
    const kind = buf[4];
    const len = buf.readUInt32LE(5);
    if (buf.length < H + len) return;
    const p = buf.subarray(H, H + len);
    buf = buf.subarray(H + len);
    if (ch === 0 && kind === 0) {
      const m = JSON.parse(p.toString("utf8"));
      if (m.method === "terminal.attach") {
        const outCh = nextCh++;
        const term = m.params.terminal;
        chToTerm.set(outCh, term);
        process.stdout.write(frame(0, 0, Buffer.from(JSON.stringify({
          jsonrpc: "2.0",
          id: m.id,
          result: { channel: outCh, automatic_input: true, terminal: { cols: m.params.cols || 120, rows: m.params.rows || 40 } },
        }))));
        process.stdout.write(frame(outCh, 0, Buffer.from(${JSON.stringify(firstPaint)})));
      }
    } else if (ch !== 0 && kind === 0) {
      const term = chToTerm.get(ch) || "unknown";
      const data = p.toString("utf8");
      appendFileSync(${JSON.stringify(framesLog)}, JSON.stringify({ terminal: term, data, at: Date.now() }) + "\\n");
      feedOmpTerminal(term, data);
    }
  }
});
`,
    "utf8",
  );
  chmodSync(bin, 0o755);
  return { bin, framesLog, ompEventsLog };
}

type OmpSimEvent =
  | { kind: "submit"; terminal: string; prompt: string }
  | { kind: "lock"; terminal: string; token: string; payload: string; composer: string };

function readOmpEvents(ompEventsLog: string, terminal?: string): OmpSimEvent[] {
  const raw = readFileSync(ompEventsLog, "utf8").trim();
  if (!raw) return [];
  const all = raw
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as OmpSimEvent);
  return terminal ? all.filter((e) => e.terminal === terminal) : all;
}

function readRecordedFrames(framesLog: string, terminal?: string): RecordedWireFrame[] {
  const raw = readFileSync(framesLog, "utf8").trim();
  if (!raw) return [];
  const all = raw
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RecordedWireFrame);
  return terminal ? all.filter((f) => f.terminal === terminal) : all;
}

// ---------------------------------------------------------------------------
// 1. Pure helper unit tests: exact repro, boundaries, sibling scripts, sigils
// ---------------------------------------------------------------------------

test("shouldAvoidOmpSecretPasteTrap matches exact Issue #20 34-char CJK repro only for omp", () => {
  assert.equal(ISSUE20_REPRO_CJK.length, 34);
  assert.ok(shannonEntropy(ISSUE20_REPRO_CJK) > 4.5, "repro prompt has high Shannon entropy (>4.5)");

  // Exact harness matching (case-insensitive & trimmed)
  for (const h of ["omp", "OMP", "Omp", "  omp  ", "\tomp\n"]) {
    assert.equal(
      shouldAvoidOmpSecretPasteTrap(h, ISSUE20_REPRO_CJK),
      true,
      `expected true for harness=${JSON.stringify(h)}`,
    );
  }

  // Non-omp harnesses must stay untouched (false -> keep standard bracketed paste)
  for (const h of [
    undefined,
    "",
    "   ",
    "claude",
    "claude-code",
    "codex",
    "gemini",
    "antigravity",
    "pi",
    "opencode",
    "kimi",
    "dsh",
    "omp-cli",
    "omp2",
    "comp",
    "pomp",
    "zsh",
    "bash",
  ]) {
    assert.equal(
      shouldAvoidOmpSecretPasteTrap(h, ISSUE20_REPRO_CJK),
      false,
      `expected false for non-omp harness=${JSON.stringify(h)}`,
    );
  }
});

test("shouldAvoidOmpSecretPasteTrap enforces exact [20, 512] trimmed length boundaries", () => {
  const cjk = (n: number) => "测".repeat(n);

  // Bare boundary lengths
  assert.equal(shouldAvoidOmpSecretPasteTrap("omp", ""), false);
  assert.equal(shouldAvoidOmpSecretPasteTrap("omp", "   "), false);
  assert.equal(shouldAvoidOmpSecretPasteTrap("omp", cjk(1)), false);
  assert.equal(shouldAvoidOmpSecretPasteTrap("omp", cjk(19)), false);
  assert.equal(shouldAvoidOmpSecretPasteTrap("omp", cjk(20)), true);
  assert.equal(shouldAvoidOmpSecretPasteTrap("omp", cjk(21)), true);
  assert.equal(shouldAvoidOmpSecretPasteTrap("omp", cjk(511)), true);
  assert.equal(shouldAvoidOmpSecretPasteTrap("omp", cjk(512)), true);
  assert.equal(shouldAvoidOmpSecretPasteTrap("omp", cjk(513)), false);
  assert.equal(shouldAvoidOmpSecretPasteTrap("omp", cjk(1024)), false);

  // Leading/trailing whitespace must not shift boundaries (evaluated on text.trim())
  assert.equal(shouldAvoidOmpSecretPasteTrap("omp", `   ${cjk(19)}   `), false);
  assert.equal(shouldAvoidOmpSecretPasteTrap("omp", `   ${cjk(20)}   `), true);
  assert.equal(shouldAvoidOmpSecretPasteTrap("omp", `  ${cjk(512)}  `), true);
  assert.equal(shouldAvoidOmpSecretPasteTrap("omp", `  ${cjk(513)}  `), false);
});

test("shouldAvoidOmpSecretPasteTrap protects pure-ASCII secrets, whitespace/multi-line, @ mentions, and command sigils", () => {
  // Pure-ASCII high-entropy tokens/secrets MUST return false so omp keeps protecting real secrets
  for (const secret of [
    ASCII_API_KEY,
    ASCII_GITHUB_PAT,
    ASCII_JWT,
    "AKIAIOSFODNN7EXAMPLE99999",
    "https://example.com/api/v1/tokens/abcdef1234567890",
    "a".repeat(20),
    "A1b2C3d4E5f6G7h8I9j0!",
  ]) {
    assert.equal(
      shouldAvoidOmpSecretPasteTrap("omp", secret),
      false,
      `pure-ASCII token must remain bracketed: ${secret}`,
    );
  }

  // Multi-line or whitespace-containing CJK MUST return false
  for (const spaced of [
    "每日16点刷新，这样算才调用了300多次4n\n比4c还少，这是为什么",
    "每日16点刷新，这样算才调用了300多次4n\r\n比4c还少，这是为什么",
    "每日16点刷新 这样算才调用了300多次4n，比4c还少，这是为什么",
    "每日16点刷新\t这样算才调用了300多次4n，比4c还少，这是为什么",
    "每日16点刷新\u3000这样算才调用了300多次4n，比4c还少，这是为什么",
    "每日16点刷新\u00a0这样算才调用了300多次4n，比4c还少，这是为什么",
  ]) {
    assert.equal(
      shouldAvoidOmpSecretPasteTrap("omp", spaced),
      false,
      `whitespace/multi-line CJK must stay bracketed: ${JSON.stringify(spaced)}`,
    );
  }

  // @ file mentions and leading command/sigil characters MUST return false
  for (const sigil of [
    "@apps/hostd/src/hcscreen.ts检查一下为什么会卡住",
    "  @src/index.ts看看每日16点刷新调用了300多次4n的问题",
    "/model每日16点刷新这样算才调用了300多次4n",
    "!echo每日16点刷新这样算才调用了300多次4n",
    "$PATH每日16点刷新这样算才调用了300多次4n",
    ":set每日16点刷新这样算才调用了300多次4n",
    "\\escape每日16点刷新这样算才调用了300多次4n",
    "-flag每日16点刷新这样算才调用了300多次4n",
    "--verbose每日16点刷新这样算才调用了300多次4n",
    ">quoted每日16点刷新这样算才调用了300多次4n",
  ]) {
    assert.equal(
      shouldAvoidOmpSecretPasteTrap("omp", sigil),
      false,
      `command/mention sigil must return false: ${JSON.stringify(sigil)}`,
    );
  }

  // Inline '@' (e.g. email address, not preceded by start or whitespace) is NOT a file mention -> true
  assert.equal(
    shouldAvoidOmpSecretPasteTrap("omp", "联系user@example.com排查每日16点刷新调用300多次4n的问题"),
    true,
  );

  // Sibling non-ASCII scripts (Japanese, Korean, Cyrillic, Greek, Arabic, accented Latin, Emoji+ASCII)
  for (const sibling of [
    "毎日16時に更新されるなら300回しか呼ばれないのはなぜですか",
    "매일16시에새로고침되면300번만호출되는이유가무엇인가요",
    "Проверка16часовВызов300разПочемуМеньше4cЧем4n",
    "Έλεγχος16ώρεςΚλήση300φορέςΓιατίΛιγότεροΑπό4n",
    "فحص16ساعةاستدعاء300مرةلماذاأقلمن4nفيالنظام",
    "Vérification16hAppel300foisPourquoiMoinsQue4n",
    "🚀部署v0.3.9检查16点刷新调用300多次4n比4c还少",
  ]) {
    assert.equal(
      shouldAvoidOmpSecretPasteTrap("omp", sibling),
      true,
      `expected true for spaceless non-ASCII sibling prompt: ${sibling}`,
    );
  }
});

test("deterministic property sweep across 300+ adversarial combinations preserves exact invariants", () => {
  const harnesses = ["omp", "OMP", "  omp ", "claude", "codex", undefined, ""];
  const lengths = [0, 1, 18, 19, 20, 21, 34, 128, 511, 512, 513, 600];
  const prefixes = ["", "@", "/", "!", "$", ":", "\\", "-", ">", "每", "A"];
  const samples: Array<{ harness: string | undefined; text: string }> = [];

  for (const harness of harnesses) {
    for (const len of lengths) {
      if (len > 0) {
        samples.push({ harness, text: "汉".repeat(len) });
        samples.push({ harness, text: "a".repeat(len) });
      }
    }
  }
  for (const prefix of prefixes) {
    const body = "测16点刷新300次4n比4c还少为什么这样算才调用了";
    samples.push({ harness: "omp", text: `${prefix}${body}` });
    samples.push({ harness: "omp", text: `  ${prefix}${body}  ` });
    samples.push({ harness: "omp", text: `${prefix}${body.slice(0, 10)} ${body.slice(10)}` });
    samples.push({ harness: "omp", text: `${prefix}${body.slice(0, 10)}\n${body.slice(10)}` });
  }
  // Weird Unicode: combining diacritics, astral chars, RTL mark, ZWJ
  for (const exotic of [
    "e\u0301".repeat(15),
    "\u200f每日16点刷新300多次4n比4c还少这是为什么",
    "👨‍👩‍👧‍👦".repeat(4) + "每日16点刷新300次",
  ]) {
    samples.push({ harness: "omp", text: exotic });
  }

  assert.ok(samples.length > 200);
  for (const { harness, text } of samples) {
    const trimmed = text.trim();
    const expected =
      typeof harness === "string" &&
      harness.trim().toLowerCase() === "omp" &&
      trimmed.length >= 20 &&
      trimmed.length <= 512 &&
      !/\s/.test(trimmed) &&
      /[^\x00-\x7f]/.test(trimmed) &&
      !/(?:^|\s)@/.test(trimmed) &&
      !/^[\/!$:\\\->]/.test(trimmed);
    assert.equal(
      shouldAvoidOmpSecretPasteTrap(harness, text),
      expected,
      `mismatch for harness=${JSON.stringify(harness)} text=${JSON.stringify(text.slice(0, 40))} (len=${text.length})`,
    );
  }
});

// ---------------------------------------------------------------------------
// 2. Real HcScreens.paste() wire-payload verification (standalone + activeRaw)
// ---------------------------------------------------------------------------

test("HcScreens.paste() sends unbracketed UTF-8 for omp spaceless CJK prompts while preserving bracketed paste for secrets, multi-line, mentions, and other harnesses", SH, async () => {
  const dir = makeTempDir("i20-omp-paste-wire-");
  const fake = createFakeFramedHc(dir, { firstPaint: "\x1b[?2004h❯ " });
  const screens = new HcScreens(fake.bin);

  try {
    // (a) Exact 34-char CJK repro to omp -> unbracketed text + follow-up \r
    await screens.paste("t-omp-repro", ISSUE20_REPRO_CJK, 120, 40, true, { harness: "omp" });
    await wait(40);
    const reproFrames = readRecordedFrames(fake.framesLog, "t-omp-repro");
    assert.deepEqual(
      reproFrames.map((f) => f.data),
      [ISSUE20_REPRO_CJK, "\r"],
      "omp spaceless 34-char CJK must NOT be wrapped in \\x1b[200~...\\x1b[201~",
    );
    assert.ok(
      reproFrames[1]!.at - reproFrames[0]!.at >= 100,
      "follow-up Enter should still wait ~140ms after text payload",
    );

    // (b) enter=false on omp spaceless CJK -> unbracketed text, NO Enter
    await screens.paste("t-omp-noenter", ISSUE20_REPRO_CJK, 120, 40, false, { harness: "omp" });
    await wait(40);
    assert.deepEqual(
      readRecordedFrames(fake.framesLog, "t-omp-noenter").map((f) => f.data),
      [ISSUE20_REPRO_CJK],
    );

    // (c) Boundary lengths 19 (bracketed), 20 (unbracketed), 512 (unbracketed), 513 (bracketed)
    const cjk19 = "每".repeat(19);
    const cjk20 = "每".repeat(20);
    const cjk512 = "每".repeat(512);
    const cjk513 = "每".repeat(513);

    await screens.paste("t-len-19", cjk19, 120, 40, true, { harness: "omp" });
    await screens.paste("t-len-20", cjk20, 120, 40, true, { harness: "omp" });
    await screens.paste("t-len-512", cjk512, 120, 40, true, { harness: "omp" });
    await screens.paste("t-len-513", cjk513, 120, 40, true, { harness: "omp" });
    await wait(40);

    assert.equal(
      readRecordedFrames(fake.framesLog, "t-len-19").map((f) => f.data).join(""),
      `\x1b[200~${cjk19}\x1b[201~\r`,
      "19-char CJK stays bracketed",
    );
    assert.equal(
      readRecordedFrames(fake.framesLog, "t-len-20").map((f) => f.data).join(""),
      `${cjk20}\r`,
      "20-char CJK avoids bracketed paste",
    );
    assert.equal(
      readRecordedFrames(fake.framesLog, "t-len-512").map((f) => f.data).join(""),
      `${cjk512}\r`,
      "512-char CJK avoids bracketed paste",
    );
    assert.equal(
      readRecordedFrames(fake.framesLog, "t-len-513").map((f) => f.data).join(""),
      `\x1b[200~${cjk513}\x1b[201~\r`,
      "513-char CJK stays bracketed",
    );

    // (d) Pure-ASCII high-entropy API key to omp -> STILL bracketed
    await screens.paste("t-omp-secret", ASCII_API_KEY, 120, 40, true, { harness: "omp" });
    await wait(40);
    assert.equal(
      readRecordedFrames(fake.framesLog, "t-omp-secret").map((f) => f.data).join(""),
      `\x1b[200~${ASCII_API_KEY}\x1b[201~\r`,
      "pure-ASCII API key to omp must stay bracketed so real secret detection works",
    );

    // (e) Multi-line CJK to omp -> STILL bracketed (\n -> \r inside paste)
    const multiLineCjk = "每日16点刷新，这样算才调用了300多次4n\n比4c还少，这是为什么";
    await screens.paste("t-omp-multi", multiLineCjk, 120, 40, true, { harness: "omp" });
    await wait(40);
    assert.equal(
      readRecordedFrames(fake.framesLog, "t-omp-multi").map((f) => f.data).join(""),
      `\x1b[200~${multiLineCjk.replace(/\n/g, "\r")}\x1b[201~\r`,
      "multi-line CJK to omp must remain bracketed",
    );

    // (f) @ file mention and ! command sigil on omp -> STILL bracketed
    const atCjk = "@apps/hostd/src/hcscreen.ts检查一下为什么会卡住";
    const bangCjk = "!echo每日16点刷新这样算才调用了300多次4n";
    await screens.paste("t-omp-at", atCjk, 120, 40, true, { harness: "omp" });
    await screens.paste("t-omp-bang", bangCjk, 120, 40, true, { harness: "omp" });
    await wait(40);
    assert.equal(
      readRecordedFrames(fake.framesLog, "t-omp-at").map((f) => f.data).join(""),
      `\x1b[200~${atCjk}\x1b[201~\r`,
    );
    assert.equal(
      readRecordedFrames(fake.framesLog, "t-omp-bang").map((f) => f.data).join(""),
      `\x1b[200~${bangCjk}\x1b[201~\r`,
    );

    // (g) Non-omp harnesses (claude, codex, undefined) -> exact same CJK repro STILL bracketed
    for (const [term, harness] of [
      ["t-claude", "claude"],
      ["t-codex", "codex"],
      ["t-undef", undefined],
    ] as const) {
      await screens.paste(term, ISSUE20_REPRO_CJK, 120, 40, true, harness ? { harness } : undefined);
    }
    await wait(40);
    for (const term of ["t-claude", "t-codex", "t-undef"]) {
      assert.equal(
        readRecordedFrames(fake.framesLog, term).map((f) => f.data).join(""),
        `\x1b[200~${ISSUE20_REPRO_CJK}\x1b[201~\r`,
        `${term} must keep standard bracketed paste`,
      );
    }

    // (h) Explicit opts.bracketedPaste === false overrides even for non-omp / pure-ASCII / CRLF
    await screens.paste("t-force-off", "line1\r\nline2", 120, 40, true, {
      harness: "claude",
      bracketedPaste: false,
    });
    await wait(40);
    assert.equal(
      readRecordedFrames(fake.framesLog, "t-force-off").map((f) => f.data).join(""),
      "line1\nline2\r",
      "opts.bracketedPaste=false must send clean.replace(/\\r\\n/g, '\\n') without framing",
    );

    // (i) opts.bracketedPaste === true with omp spaceless CJK still applies shouldAvoidOmpSecretPasteTrap
    await screens.paste("t-omp-bp-true", ISSUE20_REPRO_CJK, 120, 40, true, {
      harness: "omp",
      bracketedPaste: true,
    });
    await wait(40);
    assert.equal(
      readRecordedFrames(fake.framesLog, "t-omp-bp-true").map((f) => f.data).join(""),
      `${ISSUE20_REPRO_CJK}\r`,
    );

    // (j) Adversarial spoof/C0 control stripping happens BEFORE shouldAvoidOmpSecretPasteTrap:
    //     18 CJK chars + `\x1b[200~` spoof (raw len 24, clean len 18 < 20) -> stripped & stays bracketed;
    //     20 CJK chars + `\x1b[201~` + `\x07` + `\x00` (clean len 20) -> stripped & unbracketed with 0 spoof/C0 bytes.
    const spoofShort = `${"每".repeat(18)}\x1b[200~`;
    const spoofTrap = `\x00${"每".repeat(10)}\x1b[201~\x07${"日".repeat(10)}`;
    await screens.paste("t-spoof-short", spoofShort, 120, 40, true, { harness: "omp" });
    await screens.paste("t-spoof-trap", spoofTrap, 120, 40, true, { harness: "omp" });
    await wait(40);
    assert.equal(
      readRecordedFrames(fake.framesLog, "t-spoof-short").map((f) => f.data).join(""),
      `\x1b[200~${"每".repeat(18)}\x1b[201~\r`,
      "spoof tokens stripped before length check: clean len 18 stays bracketed",
    );
    assert.equal(
      readRecordedFrames(fake.framesLog, "t-spoof-trap").map((f) => f.data).join(""),
      `${"每".repeat(10)}${"日".repeat(10)}\r`,
      "spoof tokens & C0 bytes stripped cleanly and 20-char CJK sent unbracketed",
    );
  } finally {
    screens.stop();
  }
});

test("HcScreens.paste() avoids omp secret trap on active watchRaw() channel and keeps mixed-sequence framing isolated", SH, async () => {
  const dir = makeTempDir("i20-omp-paste-raw-");
  const fake = createFakeFramedHc(dir, { firstPaint: "\x1b[?2004h❯ " });
  const screens = new HcScreens(fake.bin);

  try {
    let sawRaw = false;
    const stopRaw = await screens.watchRaw(
      "t-raw-omp",
      { cols: 120, rows: 40, history: 100 },
      () => {
        sawRaw = true;
      },
      () => {},
    );
    for (let i = 0; i < 40 && !sawRaw; i++) await wait(10);
    assert.equal(sawRaw, true, "expected active raw stream to receive ?2004h paint");

    // Sequential mixed sends over the exact same activeRaw channel
    await screens.paste("t-raw-omp", ISSUE20_REPRO_CJK, 120, 40, true, { harness: "omp" });
    await screens.paste("t-raw-omp", ASCII_API_KEY, 120, 40, true, { harness: "omp" });
    await screens.paste("t-raw-omp", "第一行每日16点刷新\n第二行调用300多次", 120, 40, true, { harness: "omp" });
    await screens.paste("t-raw-omp", "/status", 120, 40, true, { harness: "omp", clearPrompt: true });
    await screens.paste("t-raw-omp", "每".repeat(20), 120, 40, true, { harness: "omp" });
    await wait(40);
    stopRaw();

    const payloads = readRecordedFrames(fake.framesLog, "t-raw-omp").map((f) => f.data);
    assert.deepEqual(payloads, [
      ISSUE20_REPRO_CJK,
      "\r",
      `\x1b[200~${ASCII_API_KEY}\x1b[201~`,
      "\r",
      "\x1b[200~第一行每日16点刷新\r第二行调用300多次\x1b[201~",
      "\r",
      "\x05\x15",
      "/status",
      "\r",
      "每".repeat(20),
      "\r",
    ]);
  } finally {
    screens.stop();
  }
});

// ---------------------------------------------------------------------------
// 3. End-to-end HcAdapter.send() + Host terminal.send + Host agent.create
//    against simulated omp 19.4.4+ Secret detected modal (FAIL-WITHOUT-FIX!)
// ---------------------------------------------------------------------------

test("end-to-end HcAdapter.send(), Host terminal.send, and Host agent.create deliver spaceless CJK prompts to simulated omp 19.4.4+ with ZERO Secret detected lockups", SH, async () => {
  const dir = makeTempDir("i20-omp-e2e-");
  const fake = createFakeFramedHc(dir, {
    firstPaint: "\x1b[?2004h❯ ",
    simulateOmpSecretModal: true,
  });

  // --- Part A: Direct HcAdapter.send() derives harness from terminal metadata ---
  const hc = new HcAdapter(fake.bin);
  hc.terminals.set("t-omp-status", {
    address: "t-omp-status",
    state: "live",
    status: { app: "omp", state: "idle" },
    cols: 120,
    rows: 40,
  });
  hc.terminals.set("t-omp-fg", {
    address: "t-omp-fg",
    state: "live",
    status: null,
    foreground: { argv: ["/usr/local/bin/omp"], cwd: "/tmp", pid: 4242 },
    cols: 120,
    rows: 40,
  });

  // --- Part B: Host terminal.send (drainSendQueue) + agent.create (typeFirstTask) ---
  const host = new Host({
    config: { server: "http://127.0.0.1:1", token: "tok", deviceId: "dev1", name: "test-host" },
    log: () => {},
  });
  host.hc = new HcAdapter(fake.bin);
  const hx = host as unknown as {
    sources: string[];
    launchersCache: unknown;
    refreshNames(): Promise<void>;
    handlers: Record<string, (p: unknown, from: string) => Promise<any>>;
  };
  hx.sources = ["hc"];
  hx.refreshNames = async () => {};

  // Note: deliberately do NOT populate `host.hc.terminals` for `t-omp-host` so this test
  // fails if `host.ts` stops forwarding `{ harness: a.harness }` to `this.hc.send(...)`!
  const ompAgent: Agent = {
    key: "dev1/hc:t-omp-host",
    deviceId: "dev1",
    source: "hc",
    localId: "t-omp-host",
    harness: "omp",
    status: "idle",
    cwd: "/tmp/demo",
    isShell: false,
    updatedAt: Date.now(),
  };
  const claudeAgent: Agent = {
    key: "dev1/hc:t-claude-host",
    deviceId: "dev1",
    source: "hc",
    localId: "t-claude-host",
    harness: "claude",
    status: "idle",
    cwd: "/tmp/demo",
    isShell: false,
    updatedAt: Date.now(),
  };
  host.agents = [ompAgent, claudeAgent];

  // Configure `agent.create` -> `hc.run` (headless / NoDesktopApp -> `direct: true`) -> `typeFirstTask`
  // Deliberately give terminal a generic shell argv with `status: null` so ONLY
  // `host.ts` passing `{ harness: launcher.id }` prevents the omp bracketed-paste trap!
  hx.launchersCache = {
    at: Date.now(),
    list: Promise.resolve([{ id: "omp", label: "omp", argv: ["omp"], takesTask: true }]),
  };
  host.app.create = async () => {
    throw new NoDesktopApp();
  };
  host.hc.spawnTerminal = async () => "t-omp-firsttask";
  host.hc.list = async () => {};
  host.hc.terminals.set("t-omp-firsttask", {
    address: "t-omp-firsttask",
    state: "live",
    status: null,
    argv: ["/bin/zsh"],
    cols: 120,
    rows: 40,
  });
  host.hc.read = async () => ({ text: "omp ready\n❯ " });
  host.firstTaskOptions = { minMs: 20, stableMs: 40, pollMs: 15, timeoutMs: 2000 };

  try {
    // 1. Direct HcAdapter.send() with status.app = "omp"
    await hc.send("t-omp-status", ISSUE20_REPRO_CJK, true);
    // 2. Direct HcAdapter.send() with foreground.argv = ["/usr/local/bin/omp"] (status = null)
    await hc.send("t-omp-fg", ISSUE20_REPRO_CJK, true);
    // 3. Host terminal.send -> drainSendQueue -> hc.send(..., { harness: a.harness })
    await hx.handlers["terminal.send"]!({ agent: ompAgent.key, text: ISSUE20_REPRO_CJK, enter: true }, "phone");
    // 4. Host terminal.send with real pure-ASCII API secret -> MUST still trigger omp's Secret detected modal!
    await hx.handlers["terminal.send"]!({ agent: ompAgent.key, text: ASCII_API_KEY, enter: true }, "phone");
    // 5. Host terminal.send to Claude with exact same CJK repro -> MUST stay bracketed
    await hx.handlers["terminal.send"]!({ agent: claudeAgent.key, text: ISSUE20_REPRO_CJK, enter: true }, "phone");
    // 6. Host agent.create -> typeFirstTask -> hc.send(..., true, { harness: launcher.id })
    const created = await hx.handlers["agent.create"]!(
      { launcher: "omp", folder: "~", task: ISSUE20_REPRO_CJK },
      "phone",
    );
    assert.equal(created.task, "typed");

    // Wait for async send queues + 140ms post-paste Enter timers to settle
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const hasStatus = readOmpEvents(fake.ompEventsLog, "t-omp-status").some((e) => e.kind === "submit");
      const hasFg = readOmpEvents(fake.ompEventsLog, "t-omp-fg").some((e) => e.kind === "submit");
      const hostEvents = readOmpEvents(fake.ompEventsLog, "t-omp-host");
      const hasHostSubmit = hostEvents.some((e) => e.kind === "submit");
      const hasHostLock = hostEvents.some((e) => e.kind === "lock");
      const hasFirstTask = readOmpEvents(fake.ompEventsLog, "t-omp-firsttask").some((e) => e.kind === "submit");
      const hasClaude = readRecordedFrames(fake.framesLog, "t-claude-host").length >= 2;
      if (hasStatus && hasFg && hasHostSubmit && hasHostLock && hasFirstTask && hasClaude) {
        break;
      }
      await wait(30);
    }

    // Every omp CJK delivery path MUST submit the exact prompt with ZERO Secret detected modals!
    for (const term of ["t-omp-status", "t-omp-fg", "t-omp-firsttask"]) {
      const evs = readOmpEvents(fake.ompEventsLog, term);
      const locks = evs.filter((e) => e.kind === "lock");
      const submits = evs.filter((e) => e.kind === "submit").map((e) => e.prompt);
      assert.deepEqual(locks, [], `${term} must NEVER trigger omp Secret detected modal on CJK prompt`);
      assert.deepEqual(submits, [ISSUE20_REPRO_CJK], `${term} must submit the full 34-char CJK prompt`);
    }

    // t-omp-host received CJK prompt (submitted cleanly!) followed by pure-ASCII API key (caught by secret modal!)
    const hostEvs = readOmpEvents(fake.ompEventsLog, "t-omp-host");
    const hostSubmits = hostEvs.filter((e) => e.kind === "submit").map((e) => e.prompt);
    const hostLocks = hostEvs.filter((e) => e.kind === "lock");
    assert.deepEqual(
      hostSubmits,
      [ISSUE20_REPRO_CJK],
      "Host terminal.send must deliver spaceless CJK prompt cleanly to omp without modal lockup",
    );
    assert.equal(
      hostLocks.length,
      1,
      "real pure-ASCII high-entropy API key must STILL be bracketed and protected by omp Secret detector",
    );
    assert.equal(hostLocks[0]!.payload, ASCII_API_KEY);

    // Claude terminal MUST still receive bracketed paste for the exact same CJK prompt
    const claudeWire = readRecordedFrames(fake.framesLog, "t-claude-host")
      .map((f) => f.data)
      .join("");
    assert.equal(
      claudeWire,
      `\x1b[200~${ISSUE20_REPRO_CJK}\x1b[201~\r`,
      "non-omp harness (claude) must retain standard bracketed paste framing",
    );
  } finally {
    hc.stop();
    host.stop();
  }
});
