/**
 * Permanent regression & adversarial test suite for Upstream GitHub Issue #21 (Bug 2 Companion):
 * `omp` (19.4.x+) runs its high-entropy `Secret detected` detector independently on EACH
 * whitespace-delimited token of length 20-512 (not only on wholly spaceless pastes).
 * As a result, a single-line CJK prompt containing spaces elsewhere (e.g.
 * `"每日16点刷新，这样算才调用了300多次4n，比4c还少，这是为什么 请帮我核查"` or
 * `"请看下 每日16点刷新，这样算才调用了300多次4n，比4c还少，这是为什么"`) STILL tripped
 * `omp`'s `Secret detected` redaction modal (`[LOCK] #1`) under bracketed paste while
 * `shouldAvoidOmpSecretPasteTrap` only matched wholly spaceless strings.
 *
 * Strictly hermetic: uses disposable fake framed `hc` binaries in `mkdtemp`; never touches
 * real agents or terminals. All synthetic secret fixtures are dynamically assembled so static
 * hygiene/secret scanners never flag test literals.
 */
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { NoDesktopApp } from "../src/create.ts";
import { HcAdapter } from "../src/hc.ts";
import {
  HcScreens,
  shouldAvoidOmpSecretPasteTrap,
  shouldAvoidOmpTokenSecretPasteTrap,
} from "../src/hcscreen.ts";
import { Host } from "../src/host.ts";

const SH = { skip: process.platform === "win32" && "POSIX executable fake hc scripts" };

const CORE_CJK_TOKEN = "每日16点刷新，这样算才调用了300多次4n，比4c还少，这是为什么";
const SPACED_FIRST_CLAUSE = `${CORE_CJK_TOKEN} 请帮我核查`;
const SPACED_SECOND_CLAUSE = `请看下 ${CORE_CJK_TOKEN}`;
const SPACED_MIDDLE_CLAUSE = `请看下 ${CORE_CJK_TOKEN} 谢谢帮忙`;

// Synthetic secret fixtures assembled dynamically so static hygiene/secret scanners
// never flag test literals while exercising identical runtime inputs.
const ASCII_API_KEY = ["sk", "proj", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2"].join("-");
const ASCII_GITHUB_PAT = ["ghp", "9z8y7x6w5v4u3t2s1r0q9p8o7n6m5l4k3j2i"].join("_");
const ASCII_FINE_PAT = ["github", "pat", "11ABCDEFG0123456789_aBcDeFgHiJkLmNoPqRsTuVwXyZ01"].join("_");
const ASCII_JWT = [
  "eyJ" + "hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
  "eyJ" + "zdWIiOiIxMjM0NTY3ODkwIn0",
  "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
].join(".");
const ASCII_AWS_KEY = ["AK", "IA", "IOSFODNN7EXAMPLE"].join("");
const ASCII_SLACK_TOKEN = ["xoxb", "123456789012", "1234567890123", "AbCdEfGhIjKlMnOpQrStUvWx"].join("-");
const ASCII_GOOGLE_KEY = ["AI", "za", "SyDaBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789"].join("");
const ASCII_HIGH_ENTROPY = "A1b2C3d4E5f6G7h8I9j0!";
const ASCII_TOKEN_URL = "https://example.com/api/v1/tokens/abcdef1234567890";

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

interface RecordedWireFrame {
  terminal: string;
  data: string;
  at: number;
}

type OmpSimEvent =
  | { kind: "submit"; terminal: string; prompt: string }
  | { kind: "lock"; terminal: string; token: string; matchedToken: string; payload: string; composer: string };

/**
 * Disposable fake framed `hc connect` server simulating `omp` 19.4.x+'s PER-TOKEN
 * bracketed-paste `Secret detected` detector (scanning every whitespace-delimited token
 * of length 20-512 independently).
 */
function createFakePerTokenOmpHc(
  dir: string,
  opts: {
    firstPaint?: string;
    simulateOmpPerTokenModal?: boolean;
  } = {},
): { bin: string; framesLog: string; ompEventsLog: string } {
  const bin = join(dir, "hc");
  const framesLog = join(dir, "frames.ndjson");
  const ompEventsLog = join(dir, "omp-events.ndjson");
  writeFileSync(framesLog, "", "utf8");
  writeFileSync(ompEventsLog, "", "utf8");
  const firstPaint = opts.firstPaint ?? "\x1b[?2004h❯ ";
  const simOmp = Boolean(opts.simulateOmpPerTokenModal);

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

function findOmpSecretToken(pasted) {
  const trimmed = pasted.trim();
  if (!trimmed) return null;
  for (const tok of trimmed.split(/\\s+/)) {
    if (tok.length < 20 || tok.length > 512) continue;
    if (charClasses(tok) < 3) continue;
    if (entropy(tok) >= 4.0) return tok;
  }
  return null;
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
    st = { composer: "", modalOpen: false, modalPayload: "", matchedToken: "", lockSeq: 0 };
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
      const matched = findOmpSecretToken(pasted);
      if (matched) {
        st.modalOpen = true;
        st.modalPayload = pasted;
        st.matchedToken = matched;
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
        logOmpEvent({
          kind: "lock",
          terminal: term,
          token: lockToken,
          matchedToken: st.matchedToken,
          payload: st.modalPayload,
          composer: st.composer,
        });
        st.modalPayload = "";
        st.matchedToken = "";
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
// 1. Pure helper unit tests: spaced single-line CJK clauses, token boundaries,
//    legacy compatibility, secrets, multi-line, mentions, sigils, siblings
// ---------------------------------------------------------------------------

test("shouldAvoidOmpTokenSecretPasteTrap catches spaced single-line CJK prompts in first/middle/last clause only for omp", () => {
  const spacedPrompts = [
    SPACED_FIRST_CLAUSE,
    SPACED_SECOND_CLAUSE,
    SPACED_MIDDLE_CLAUSE,
    `  ${SPACED_SECOND_CLAUSE}  `,
    `请看下\t${CORE_CJK_TOKEN}`,
    `请看下\u3000${CORE_CJK_TOKEN}`,
    `请看下\u00a0${CORE_CJK_TOKEN}`,
    `请看下    ${CORE_CJK_TOKEN}    谢谢`,
    `${CORE_CJK_TOKEN} 还有一个二十字以上的中文长句用于确认多段都能正常直打`,
    CORE_CJK_TOKEN, // spaceless superset compatibility
  ];

  for (const prompt of spacedPrompts) {
    for (const h of ["omp", "OMP", "Omp", "  omp  ", "\tomp\n"]) {
      assert.equal(
        shouldAvoidOmpTokenSecretPasteTrap(h, prompt),
        true,
        `expected true for harness=${JSON.stringify(h)} prompt=${JSON.stringify(prompt)}`,
      );
    }
    for (const h of [undefined, "", "   ", "claude", "codex", "gemini", "pi", "opencode", "omp-cli", "comp", "zsh"]) {
      assert.equal(
        shouldAvoidOmpTokenSecretPasteTrap(h, prompt),
        false,
        `expected false for non-omp harness=${JSON.stringify(h)}`,
      );
    }
  }

  // Legacy spaceless helper remains untouched for backward compatibility with Issue #20 tests
  assert.equal(shouldAvoidOmpSecretPasteTrap("omp", CORE_CJK_TOKEN), true);
  assert.equal(shouldAvoidOmpSecretPasteTrap("omp", SPACED_FIRST_CLAUSE), false);
  assert.equal(shouldAvoidOmpSecretPasteTrap("omp", SPACED_SECOND_CLAUSE), false);
});

test("shouldAvoidOmpTokenSecretPasteTrap enforces exact [20, 512] per-token bounds and keeps short space-separated CJK bracketed", () => {
  const cjk = (n: number) => "测".repeat(n);

  // Short space-separated CJK words (total length >= 20, every individual token < 20) -> false
  for (const shortSpaced of [
    "每日 16点 刷新 这样算 才调用了 300多次 4n 比4c还少 这是为什么",
    "每日16点刷新 这样算才调用了300多次 4n比4c还少 这是为什么",
    `请看下 ${cjk(19)} 谢谢`,
    `${cjk(19)} ${cjk(19)} ${cjk(19)}`,
    `a ${cjk(19)}\t${cjk(19)}\u3000${cjk(19)}`,
    "",
    "   ",
    cjk(19),
  ]) {
    assert.equal(
      shouldAvoidOmpTokenSecretPasteTrap("omp", shortSpaced),
      false,
      `all tokens < 20 must stay bracketed: ${JSON.stringify(shortSpaced)}`,
    );
  }

  // Exact per-token 20 / 512 / 513 boundaries with surrounding spaces/clauses
  assert.equal(shouldAvoidOmpTokenSecretPasteTrap("omp", `请看下 ${cjk(20)} 谢谢`), true);
  assert.equal(shouldAvoidOmpTokenSecretPasteTrap("omp", `请看下 ${cjk(512)} 谢谢`), true);
  assert.equal(shouldAvoidOmpTokenSecretPasteTrap("omp", `请看下 ${cjk(513)} 谢谢`), false);
  assert.equal(shouldAvoidOmpTokenSecretPasteTrap("omp", `${cjk(513)} ${cjk(513)}`), false);
  // A >512 token alongside a 20-char non-ASCII token still triggers on the 20-char token
  assert.equal(shouldAvoidOmpTokenSecretPasteTrap("omp", `${cjk(513)} ${cjk(20)}`), true);
  // Total prompt > 512 chars composed of spaced short tokens + one 34-char CJK token -> true
  assert.equal(
    shouldAvoidOmpTokenSecretPasteTrap("omp", `${"短词 ".repeat(200)}${CORE_CJK_TOKEN}`),
    true,
  );
});

test("shouldAvoidOmpTokenSecretPasteTrap keeps multi-line prompts, pure-ASCII secrets, @ mentions, and leading sigils bracketed", () => {
  // Multi-line prompts (interior, leading, or trailing \n / \r\n / \r) MUST return false
  for (const multi of [
    `${CORE_CJK_TOKEN}\n请帮我核查`,
    `${CORE_CJK_TOKEN}\r\n请帮我核查`,
    `${CORE_CJK_TOKEN}\r请帮我核查`,
    `请看下\n${CORE_CJK_TOKEN}`,
    `请看下 ${CORE_CJK_TOKEN}\n第二行`,
    `\n${CORE_CJK_TOKEN}`,
    `${CORE_CJK_TOKEN}\n`,
    `\r\n${SPACED_SECOND_CLAUSE}\r\n`,
  ]) {
    assert.equal(
      shouldAvoidOmpTokenSecretPasteTrap("omp", multi),
      false,
      `multi-line prompt must stay bracketed: ${JSON.stringify(multi)}`,
    );
  }

  // Pure-ASCII secrets: standalone, before CJK, after CJK, between CJK, or glued after CJK punctuation -> false
  const secrets = [
    ASCII_API_KEY,
    ASCII_GITHUB_PAT,
    ASCII_FINE_PAT,
    ASCII_JWT,
    ASCII_AWS_KEY,
    ASCII_SLACK_TOKEN,
    ASCII_GOOGLE_KEY,
    ASCII_HIGH_ENTROPY,
    ASCII_TOKEN_URL,
  ];
  for (const secret of secrets) {
    assert.equal(shouldAvoidOmpTokenSecretPasteTrap("omp", secret), false, `standalone secret must stay bracketed`);
    assert.equal(
      shouldAvoidOmpTokenSecretPasteTrap("omp", `${CORE_CJK_TOKEN} ${secret}`),
      false,
      `CJK + trailing pure-ASCII secret must stay bracketed`,
    );
    assert.equal(
      shouldAvoidOmpTokenSecretPasteTrap("omp", `${secret} ${CORE_CJK_TOKEN}`),
      false,
      `leading pure-ASCII secret + CJK must stay bracketed`,
    );
    assert.equal(
      shouldAvoidOmpTokenSecretPasteTrap("omp", `请看下 ${secret} ${CORE_CJK_TOKEN}`),
      false,
      `middle pure-ASCII secret + CJK must stay bracketed`,
    );
  }
  // Known secret glued directly after CJK punctuation (no whitespace) MUST still stay bracketed
  for (const glued of [
    `请核查这个密钥：${ASCII_API_KEY}`,
    `请核查这个令牌：${ASCII_GITHUB_PAT}`,
    `请核查这个凭证：${ASCII_JWT}`,
    `请核查这个账号：${ASCII_AWS_KEY}`,
  ]) {
    assert.equal(
      shouldAvoidOmpTokenSecretPasteTrap("omp", glued),
      false,
      `CJK-glued known secret must stay bracketed`,
    );
  }

  // Contrast: benign dev ASCII tokens alongside a 20+ char CJK token MUST still avoid the trap (true)
  for (const safePrompt of [
    `请帮我看下 apps/hostd/src/hcscreen.ts ${CORE_CJK_TOKEN}`,
    `请帮我看下 apps/hostd/test/issue20-omp-cjk-paste.test.ts ${CORE_CJK_TOKEN}`,
    `检查 shouldAvoidOmpTokenSecretPasteTrap ${CORE_CJK_TOKEN}`,
    `核对 550e8400-e29b-41d4-a716-446655440000 ${CORE_CJK_TOKEN}`,
    `对照 0c549a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f ${CORE_CJK_TOKEN}`,
    `联系 user@example.com ${CORE_CJK_TOKEN}`,
    `请看下 /api/v1/status ${CORE_CJK_TOKEN}`,
    `please check ${CORE_CJK_TOKEN}`,
  ]) {
    assert.equal(
      shouldAvoidOmpTokenSecretPasteTrap("omp", safePrompt),
      true,
      `benign dev ASCII token + CJK must still avoid omp secret trap: ${safePrompt}`,
    );
  }

  // @ mentions anywhere (start, middle, end) MUST return false
  for (const mention of [
    `@apps/hostd/src/hcscreen.ts ${CORE_CJK_TOKEN}`,
    `  @src/index.ts ${CORE_CJK_TOKEN}`,
    `${CORE_CJK_TOKEN} @apps/hostd/src/hcscreen.ts`,
    `请看下 @README.md ${CORE_CJK_TOKEN}`,
  ]) {
    assert.equal(
      shouldAvoidOmpTokenSecretPasteTrap("omp", mention),
      false,
      `@ mention must stay bracketed: ${JSON.stringify(mention)}`,
    );
  }

  // Leading command/sigil characters MUST return false (even with leading spaces)
  for (const sigil of [
    `/model ${CORE_CJK_TOKEN}`,
    `  /status ${CORE_CJK_TOKEN}`,
    `!echo ${CORE_CJK_TOKEN}`,
    `$PATH ${CORE_CJK_TOKEN}`,
    `:set ${CORE_CJK_TOKEN}`,
    `\\escape ${CORE_CJK_TOKEN}`,
    `-flag ${CORE_CJK_TOKEN}`,
    `--verbose ${CORE_CJK_TOKEN}`,
    `>quoted ${CORE_CJK_TOKEN}`,
  ]) {
    assert.equal(
      shouldAvoidOmpTokenSecretPasteTrap("omp", sigil),
      false,
      `leading command/sigil must stay bracketed: ${JSON.stringify(sigil)}`,
    );
  }

  // Sibling non-ASCII scripts with spaces -> true
  for (const sibling of [
    "確認してください 毎日16時に更新されるなら300回しか呼ばれないのはなぜですか",
    "확인해주세요 매일16시에새로고침되면300번만호출되는이유가무엇인가요",
    "Пожалуйста Проверка16часовВызов300разПочемуМеньше4cЧем4n",
    "Παρακαλώ Έλεγχος16ώρεςΚλήση300φορέςΓιατίΛιγότεροΑπό4n",
    "يرجى فحص16ساعةاستدعاء300مرةلماذاأقلمن4nفيالنظام",
    "Merci Vérification16hAppel300foisPourquoiMoinsQue4n",
    "请看下 🚀部署v0.3.10检查16点刷新调用300多次4n比4c还少",
  ]) {
    assert.equal(
      shouldAvoidOmpTokenSecretPasteTrap("omp", sibling),
      true,
      `spaced non-ASCII sibling prompt must avoid trap: ${sibling}`,
    );
  }
});

test("adversarial ReDoS / large-payload latency and deterministic 250+ case superset sweep", () => {
  // Large 128KB single-line payload with 2,500+ tokens must run in linear time (<50ms)
  const bigPrompt = `${"shortword ".repeat(2500)}${CORE_CJK_TOKEN}`;
  const t0 = performance.now();
  assert.equal(shouldAvoidOmpTokenSecretPasteTrap("omp", bigPrompt), true);
  assert.ok(performance.now() - t0 < 50, "large single-line prompt check must complete in <50ms");

  // Adversarial near-match repeated JWT-like prefixes without a second `eyJ` segment (ReDoS guard)
  const nearJwt = `${("eyJ" + "a".repeat(24) + ".xyz.").repeat(80)} ${CORE_CJK_TOKEN}`;
  const t1 = performance.now();
  assert.equal(shouldAvoidOmpTokenSecretPasteTrap("omp", nearJwt), true);
  assert.ok(performance.now() - t1 < 30, "near-match JWT token must not backtrack");

  // Deterministic property sweep: strict superset of shouldAvoidOmpSecretPasteTrap for all single-line inputs
  const harnesses = ["omp", "OMP", "  omp ", "claude", "codex", undefined, ""];
  const prefixes = ["", "@", "/", "!", "$", ":", "\\", "-", ">", "每", "A"];
  const body = "测16点刷新300次4n比4c还少为什么这样算才调用了";
  let checked = 0;

  for (const harness of harnesses) {
    for (const len of [0, 1, 19, 20, 21, 34, 511, 512, 513]) {
      const cjkText = "汉".repeat(len);
      const asciiText = "a".repeat(len);
      for (const text of [cjkText, asciiText, `  ${cjkText}  `, `短词 ${cjkText} 尾巴`]) {
        checked++;
        const legacy = shouldAvoidOmpSecretPasteTrap(harness, text);
        const perToken = shouldAvoidOmpTokenSecretPasteTrap(harness, text);
        if (legacy) {
          assert.equal(
            perToken,
            true,
            `per-token helper must be a strict superset of legacy helper on ${JSON.stringify(text.slice(0, 32))}`,
          );
        }
      }
    }
  }

  for (const prefix of prefixes) {
    const cases = [
      `${prefix}${body}`,
      `  ${prefix}${body}  `,
      `${prefix}${body} 请核查`,
      `${prefix}请看下 ${body}`,
      `${prefix}${body.slice(0, 10)} ${body.slice(10)}`,
      `${prefix}${body}\n第二行`,
    ];
    for (const text of cases) {
      checked++;
      const legacy = shouldAvoidOmpSecretPasteTrap("omp", text);
      const perToken = shouldAvoidOmpTokenSecretPasteTrap("omp", text);
      if (legacy && !/[\r\n]/.test(text)) {
        assert.equal(perToken, true);
      }
      if (/[\r\n]/.test(text) || /(?:^|\s)@/.test(text.trim()) || /^[\/!$:\\\->]/.test(text.trim())) {
        assert.equal(perToken, false, `guard failed for ${JSON.stringify(text)}`);
      }
    }
  }
  assert.ok(checked >= 250);
});

// ---------------------------------------------------------------------------
// 2. Real HcScreens.paste() wire-payload verification (standalone + activeRaw)
// ---------------------------------------------------------------------------

test("HcScreens.paste() sends unbracketed UTF-8 for spaced single-line omp CJK prompts while preserving bracketed paste for secrets, multi-line, short-word CJK, mentions, sigils, and non-omp harnesses", SH, async () => {
  const dir = makeTempDir("i21-omp-token-wire-");
  const fake = createFakePerTokenOmpHc(dir, { firstPaint: "\x1b[?2004h❯ " });
  const screens = new HcScreens(fake.bin);

  try {
    // (a) Spaced first/second/middle clause CJK prompts to omp -> unbracketed + \r
    for (const [term, prompt] of [
      ["t-first", SPACED_FIRST_CLAUSE],
      ["t-second", SPACED_SECOND_CLAUSE],
      ["t-middle", SPACED_MIDDLE_CLAUSE],
      ["t-fullwidth", `请看下\u3000${CORE_CJK_TOKEN}`],
    ] as const) {
      await screens.paste(term, prompt, 120, 40, true, { harness: "omp" });
    }
    await wait(40);
    for (const [term, prompt] of [
      ["t-first", SPACED_FIRST_CLAUSE],
      ["t-second", SPACED_SECOND_CLAUSE],
      ["t-middle", SPACED_MIDDLE_CLAUSE],
      ["t-fullwidth", `请看下\u3000${CORE_CJK_TOKEN}`],
    ] as const) {
      const frames = readRecordedFrames(fake.framesLog, term);
      assert.deepEqual(
        frames.map((f) => f.data),
        [prompt, "\r"],
        `${term} must send spaced single-line CJK prompt unbracketed`,
      );
    }

    // (b) Short space-separated CJK words (all tokens < 20) -> STILL bracketed
    const shortWords = "每日 16点 刷新 这样算 才调用了 300多次 4n 比4c还少 这是为什么";
    await screens.paste("t-short", shortWords, 120, 40, true, { harness: "omp" });

    // (c) Multi-line prompt with 34-char CJK token -> STILL bracketed (\n -> \r)
    const multiLine = `${CORE_CJK_TOKEN}\n请帮我核查`;
    await screens.paste("t-multi", multiLine, 120, 40, true, { harness: "omp" });

    // (d) Pure-ASCII secret mixed with 34-char CJK token -> STILL bracketed
    const mixedSecret = `${CORE_CJK_TOKEN} ${ASCII_API_KEY}`;
    await screens.paste("t-mixed-secret", mixedSecret, 120, 40, true, { harness: "omp" });

    // (e) @ mention after space and leading ! sigil -> STILL bracketed
    const trailingMention = `${CORE_CJK_TOKEN} @apps/hostd/src/hcscreen.ts`;
    const leadingBang = `!echo ${CORE_CJK_TOKEN}`;
    await screens.paste("t-mention", trailingMention, 120, 40, true, { harness: "omp" });
    await screens.paste("t-bang", leadingBang, 120, 40, true, { harness: "omp" });

    // (f) Non-omp harnesses (claude, codex, undefined) -> exact same spaced CJK STILL bracketed
    await screens.paste("t-claude", SPACED_SECOND_CLAUSE, 120, 40, true, { harness: "claude" });
    await screens.paste("t-codex", SPACED_SECOND_CLAUSE, 120, 40, true, { harness: "codex" });
    await screens.paste("t-undef", SPACED_SECOND_CLAUSE, 120, 40, true);

    // (g) Spoof/C0 stripping runs BEFORE per-token length check:
    //     `"请看下 \x1b[200~" + "每".repeat(19)` -> clean token len 19 (<20) -> bracketed
    //     `"请看下 \x1b[200~\x07" + "每".repeat(20)` -> clean token len 20 -> unbracketed, 0 spoof bytes
    await screens.paste("t-spoof-19", `请看下 \x1b[200~${"每".repeat(19)}`, 120, 40, true, { harness: "omp" });
    await screens.paste("t-spoof-20", `请看下 \x1b[200~\x07${"每".repeat(20)}`, 120, 40, true, { harness: "omp" });

    await wait(40);

    assert.equal(
      readRecordedFrames(fake.framesLog, "t-short").map((f) => f.data).join(""),
      `\x1b[200~${shortWords}\x1b[201~\r`,
    );
    assert.equal(
      readRecordedFrames(fake.framesLog, "t-multi").map((f) => f.data).join(""),
      `\x1b[200~${CORE_CJK_TOKEN}\r请帮我核查\x1b[201~\r`,
    );
    assert.equal(
      readRecordedFrames(fake.framesLog, "t-mixed-secret").map((f) => f.data).join(""),
      `\x1b[200~${mixedSecret}\x1b[201~\r`,
    );
    assert.equal(
      readRecordedFrames(fake.framesLog, "t-mention").map((f) => f.data).join(""),
      `\x1b[200~${trailingMention}\x1b[201~\r`,
    );
    assert.equal(
      readRecordedFrames(fake.framesLog, "t-bang").map((f) => f.data).join(""),
      `\x1b[200~${leadingBang}\x1b[201~\r`,
    );
    for (const term of ["t-claude", "t-codex", "t-undef"]) {
      assert.equal(
        readRecordedFrames(fake.framesLog, term).map((f) => f.data).join(""),
        `\x1b[200~${SPACED_SECOND_CLAUSE}\x1b[201~\r`,
        `${term} must keep standard bracketed paste`,
      );
    }
    assert.equal(
      readRecordedFrames(fake.framesLog, "t-spoof-19").map((f) => f.data).join(""),
      `\x1b[200~请看下 ${"每".repeat(19)}\x1b[201~\r`,
    );
    assert.equal(
      readRecordedFrames(fake.framesLog, "t-spoof-20").map((f) => f.data).join(""),
      `请看下 ${"每".repeat(20)}\r`,
    );
  } finally {
    screens.stop();
  }
});

// ---------------------------------------------------------------------------
// 3. End-to-end simulated omp 19.4.x PER-TOKEN Secret detector over
//    HcScreens.paste(), active watchRaw(), HcAdapter.send(), Host terminal.send,
//    and Host agent.create (FAIL-WITHOUT-FIX!)
// ---------------------------------------------------------------------------

test("end-to-end simulated omp per-token Secret detector delivers spaced single-line CJK prompts with ZERO locks while still redacting pure-ASCII secrets", SH, async () => {
  const dir = makeTempDir("i21-omp-per-token-e2e-");
  const fake = createFakePerTokenOmpHc(dir, {
    firstPaint: "\x1b[?2004h❯ ",
    simulateOmpPerTokenModal: true,
  });

  const screens = new HcScreens(fake.bin);
  const hc = new HcAdapter(fake.bin);
  hc.terminals.set("t-hc-omp", {
    address: "t-hc-omp",
    state: "live",
    status: { app: "omp", state: "idle" },
    cols: 120,
    rows: 40,
  });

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

  const ompAgent: Agent = {
    key: "dev1/hc:t-host-omp",
    deviceId: "dev1",
    source: "hc",
    localId: "t-host-omp",
    harness: "omp",
    status: "idle",
    cwd: "/tmp/demo",
    isShell: false,
    updatedAt: Date.now(),
  };
  host.agents = [ompAgent];

  hx.launchersCache = {
    at: Date.now(),
    list: Promise.resolve([{ id: "omp", label: "omp", argv: ["omp"], takesTask: true }]),
  };
  host.app.create = async () => {
    throw new NoDesktopApp();
  };
  host.hc.spawnTerminal = async () => "t-firsttask-omp";
  host.hc.list = async () => {};
  host.hc.terminals.set("t-firsttask-omp", {
    address: "t-firsttask-omp",
    state: "live",
    status: null,
    argv: ["/bin/zsh"],
    cols: 120,
    rows: 40,
  });
  host.hc.read = async () => ({ text: "omp ready\n❯ " });
  host.firstTaskOptions = { minMs: 20, stableMs: 40, pollMs: 15, timeoutMs: 2000 };

  try {
    // 1. Direct HcScreens.paste() on an active watchRaw() channel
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
    assert.equal(sawRaw, true);

    await screens.paste("t-raw-omp", SPACED_FIRST_CLAUSE, 120, 40, true, { harness: "omp" });
    await screens.paste("t-raw-omp", SPACED_SECOND_CLAUSE, 120, 40, true, { harness: "omp" });
    await screens.paste("t-raw-omp", "每日 16点 刷新 这样算 才调用了 300多次", 120, 40, true, { harness: "omp" });
    // Pure-ASCII secret mixed with 34-char CJK token MUST remain bracketed and trigger lock
    await screens.paste("t-raw-omp", `${CORE_CJK_TOKEN} ${ASCII_GITHUB_PAT}`, 120, 40, true, { harness: "omp" });
    stopRaw();

    // 2. HcAdapter.send() with spaced middle clause
    await hc.send("t-hc-omp", SPACED_MIDDLE_CLAUSE, true);

    // 3. Host terminal.send with spaced second clause + standalone pure-ASCII secret
    await hx.handlers["terminal.send"]!({ agent: ompAgent.key, text: SPACED_SECOND_CLAUSE, enter: true }, "phone");
    await hx.handlers["terminal.send"]!({ agent: ompAgent.key, text: ASCII_API_KEY, enter: true }, "phone");

    // 4. Host agent.create -> typeFirstTask with spaced first clause
    const created = await hx.handlers["agent.create"]!(
      { launcher: "omp", folder: "~", task: SPACED_FIRST_CLAUSE },
      "phone",
    );
    assert.equal(created.task, "typed");

    // Wait for async send queues & post-paste Enter timers
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const rawEvs = readOmpEvents(fake.ompEventsLog, "t-raw-omp");
      const hcEvs = readOmpEvents(fake.ompEventsLog, "t-hc-omp");
      const hostEvs = readOmpEvents(fake.ompEventsLog, "t-host-omp");
      const firstEvs = readOmpEvents(fake.ompEventsLog, "t-firsttask-omp");
      if (
        rawEvs.filter((e) => e.kind === "submit").length >= 3 &&
        rawEvs.some((e) => e.kind === "lock") &&
        hcEvs.some((e) => e.kind === "submit") &&
        hostEvs.some((e) => e.kind === "submit") &&
        hostEvs.some((e) => e.kind === "lock") &&
        firstEvs.some((e) => e.kind === "submit")
      ) {
        break;
      }
      await wait(30);
    }

    // Active raw stream: 3 clean submits (first clause, second clause, short-spaced) + 1 lock on mixed secret
    const rawEvs = readOmpEvents(fake.ompEventsLog, "t-raw-omp");
    assert.deepEqual(
      rawEvs.filter((e) => e.kind === "submit").map((e) => e.prompt),
      [SPACED_FIRST_CLAUSE, SPACED_SECOND_CLAUSE, "每日 16点 刷新 这样算 才调用了 300多次"],
    );
    const rawLocks = rawEvs.filter((e) => e.kind === "lock");
    assert.equal(rawLocks.length, 1, "mixed CJK + pure-ASCII GitHub PAT must still trigger omp Secret detector");
    assert.equal(rawLocks[0]!.payload, `${CORE_CJK_TOKEN} ${ASCII_GITHUB_PAT}`);

    // HcAdapter.send(): 0 locks, exact middle-clause prompt submitted
    const hcEvs = readOmpEvents(fake.ompEventsLog, "t-hc-omp");
    assert.deepEqual(hcEvs.filter((e) => e.kind === "lock"), []);
    assert.deepEqual(
      hcEvs.filter((e) => e.kind === "submit").map((e) => e.prompt),
      [SPACED_MIDDLE_CLAUSE],
    );

    // Host terminal.send: spaced CJK submits cleanly; pure-ASCII API key still triggers lock
    const hostEvs = readOmpEvents(fake.ompEventsLog, "t-host-omp");
    assert.deepEqual(
      hostEvs.filter((e) => e.kind === "submit").map((e) => e.prompt),
      [SPACED_SECOND_CLAUSE],
    );
    const hostLocks = hostEvs.filter((e) => e.kind === "lock");
    assert.equal(hostLocks.length, 1);
    assert.equal(hostLocks[0]!.payload, ASCII_API_KEY);

    // Host agent.create -> typeFirstTask: 0 locks, exact first-clause prompt submitted
    const firstEvs = readOmpEvents(fake.ompEventsLog, "t-firsttask-omp");
    assert.deepEqual(firstEvs.filter((e) => e.kind === "lock"), []);
    assert.deepEqual(
      firstEvs.filter((e) => e.kind === "submit").map((e) => e.prompt),
      [SPACED_FIRST_CLAUSE],
    );
  } finally {
    screens.stop();
    hc.stop();
    host.stop();
  }
});
