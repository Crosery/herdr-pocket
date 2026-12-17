import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv } from "node:crypto";
import { describe, test } from "node:test";
import {
  DIRECT_FROM_HOST,
  DIRECT_FROM_PHONE,
  DirectCipher,
  MAX_TERMINAL_ROWS_LENGTH,
  applyRows,
  compareVersions,
  pairAppLink,
  pairLink,
  parsePairInput,
  parsePairLink,
  rowsChange,
  type DirectAead,
  type RowsChange,
  type SourceProbe,
} from "../../packages/protocol/src/index.ts";
import {
  buildChoiceSelectKeys,
  extractAskQuestionAnswers,
  parseAskQuestionInput,
  shouldMarkAskCallSubmitted,
  shouldSuppressAskFallback,
  summarizeAskQuestionInput,
  type AskDeckActionKind,
} from "../../packages/protocol/src/askQuestion.ts";
import {
  classifySlashAction,
  isPathLikeSlashToken,
  isSlashCommandAutoSendSafe,
} from "../../packages/protocol/src/slash.ts";
import { pickLowestLatency } from "../../packages/protocol/src/updateSelect.ts";
import { assertProperty, gen } from "../_pbt.ts";

const nodeChachaAead: DirectAead = {
  seal(key: Uint8Array, nonce: Uint8Array, plain: Uint8Array): Uint8Array {
    const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
    const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Uint8Array.from(Buffer.concat([ct, tag]));
  },
  open(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array): Uint8Array | null {
    if (sealed.length < 16) return null;
    try {
      const ct = sealed.subarray(0, sealed.length - 16);
      const tag = sealed.subarray(sealed.length - 16);
      const decipher = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
      decipher.setAuthTag(tag);
      return Uint8Array.from(Buffer.concat([decipher.update(ct), decipher.final()]));
    } catch {
      return null;
    }
  },
};

const sign = (n: number): -1 | 0 | 1 => (n < 0 ? -1 : n > 0 ? 1 : 0);

describe("PBT Protocol Invariants (INV-10, INV-11, INV-12, INV-14)", () => {
  test("INV-10a: compareVersions is a strict total order across arbitrary SemVer 2.0.0 strings including >2^53 prerelease IDs", () => {
    const tripleGen = gen.tuple(
      gen.semver({ allowHugeIds: true, allowBuildMeta: true, allowLeadingV: true }),
      gen.semver({ allowHugeIds: true, allowBuildMeta: true, allowLeadingV: true }),
      gen.semver({ allowHugeIds: true, allowBuildMeta: true, allowLeadingV: true }),
    );

    assertProperty(
      tripleGen,
      ([a, b, c]) => {
        // Reflexivity
        assert.equal(compareVersions(a, a), 0);

        // Antisymmetry
        const ab = sign(compareVersions(a, b));
        const ba = sign(compareVersions(b, a));
        assert.equal(ab, -ba, `antisymmetry failed for (${a}, ${b}): ab=${ab}, ba=${ba}`);

        // Transitivity
        const bc = sign(compareVersions(b, c));
        const ac = sign(compareVersions(a, c));
        if (ab <= 0 && bc <= 0) {
          assert.ok(ac <= 0, `transitivity failed: ${a} <= ${b} <= ${c} but ac=${ac}`);
          if (ab < 0 || bc < 0) {
            assert.ok(ac < 0, `strict transitivity failed: (${a}, ${b}, ${c})`);
          }
        }
        if (ab === 0 && bc === 0) {
          assert.equal(ac, 0, `equivalence transitivity failed: (${a}, ${b}, ${c})`);
        }

        // Build metadata invariance & leading `v` invariance
        const noBuildA = a.split("+")[0]!;
        assert.equal(compareVersions(a, `${noBuildA}+meta.xyz.999`), 0);
        const withV = a.startsWith("v") ? a : `v${a}`;
        const withoutV = a.replace(/^v/i, "");
        assert.equal(compareVersions(withV, withoutV), 0);
      },
      {
        name: "INV-10a-semver-total-order",
        seed: 1001,
        runs: 200,
        examples: [
          ["1.0.0-beta.9007199254740992", "1.0.0-beta.9007199254740993", "1.0.0-beta.9007199254740994"],
          ["0.3.37-beta.2", "0.3.37-beta.10", "0.3.37"],
          ["1.0.0-1", "1.0.0-a", "1.0.0"],
        ],
        classify: ([a, b, c]) => {
          const tags: string[] = [];
          if ([a, b, c].some((v) => v.includes("900719925474099") || v.includes("1844674407370955161"))) {
            tags.push("huge_id");
          }
          if ([a, b, c].some((v) => v.includes("-"))) tags.push("prerelease");
          if ([a, b, c].some((v) => !v.includes("-"))) tags.push("stable");
          return tags;
        },
        coverage: { prerelease: 50, stable: 50, huge_id: 15 },
      },
    );

    // Explicit >2^53 precision guard (Number() would collapse these to equal)
    assert.ok(compareVersions("1.0.0-beta.9007199254740992", "1.0.0-beta.9007199254740993") < 0);
    assert.ok(compareVersions("1.0.0-beta.9007199254740993", "1.0.0-beta.9007199254740994") < 0);
    assert.ok(compareVersions("9007199254740992.0.0", "9007199254740993.0.0") < 0);
  });

  test("INV-10b: pickLowestLatency honors reachability, tie-slack optimality, recommendedOrder, and non-finite inputs", () => {
    const sources = ["", "https://m1.example.com/", "https://m2.example.com/", "https://m3.example.com/"];
    const probeGen = gen.record({
      source: gen.constantFrom(...sources),
      ok: gen.bool(0.7),
      ms: gen.weighted([
        [75, gen.int(0, 500)],
        [25, gen.constantFrom(-10, -1, 0, NaN, Infinity, -Infinity)],
      ]),
    });

    assertProperty(
      gen.record({
        probes: gen.array(probeGen, { minLength: 0, maxLength: 8 }),
        recommended: gen.array(gen.constantFrom(...sources), { minLength: 0, maxLength: 4 }),
        tieSlackMs: gen.weighted([
          [80, gen.int(0, 50)],
          [20, gen.constantFrom(-5, 0, NaN, Infinity)],
        ]),
      }),
      ({ probes, recommended, tieSlackMs }) => {
        const picked = pickLowestLatency(probes as SourceProbe[], recommended, tieSlackMs);
        const validOk = probes.filter((p) => p.ok && Number.isFinite(p.ms) && p.ms >= 0);

        if (validOk.length === 0) {
          assert.equal(picked, undefined);
          return;
        }
        assert.ok(picked !== undefined);
        const bestMs = Math.min(...validOk.map((p) => p.ms));
        const slack = Math.max(0, Number.isFinite(tieSlackMs) ? tieSlackMs : 0);
        const eligible = validOk.filter((p) => p.ms <= bestMs + slack);
        assert.ok(
          eligible.some((p) => p.source === picked),
          `picked ${picked} must be within bestMs(${bestMs}) + slack(${slack})`,
        );

        const rank = (s: string) => {
          const i = recommended.indexOf(s);
          return i < 0 ? recommended.length : i;
        };
        const minRank = Math.min(...eligible.map((p) => rank(p.source)));
        assert.equal(rank(picked), minRank, "within tieSlack, highest-priority recommendedOrder source must win");
      },
      {
        name: "INV-10b-pick-lowest-latency",
        seed: 1002,
        runs: 160,
        classify: ({ probes }) => (probes.some((p) => p.ok && Number.isFinite(p.ms) && p.ms >= 0) ? "reachable" : "none_reachable"),
        coverage: { reachable: 60, none_reachable: 5 },
      },
    );
  });

  test("INV-11a: rowsChange/applyRows exact roundtrip and applyRows DoS memory bound under untrusted frames", () => {
    const lineGen = gen.oneOf(
      gen.constant(""),
      gen.constantFrom("prompt> ", "ok", "line-A", "line-B", "中文输出 🚀"),
      gen.asciiString({ minLength: 0, maxLength: 40 }),
    );

    assertProperty(
      gen.record({
        prev: gen.array(lineGen, { minLength: 0, maxLength: 30 }),
        next: gen.array(lineGen, { minLength: 0, maxLength: 30 }),
      }),
      ({ prev, next }) => {
        // Identity diff is null
        assert.equal(rowsChange(prev, prev), null);

        // Roundtrip from null baseline
        const initial = rowsChange(null, next);
        assert.ok(initial !== null);
        assert.deepEqual(applyRows([], initial), next);

        // Roundtrip prev -> next
        const diff = rowsChange(prev, next);
        if (diff === null) {
          assert.deepEqual(prev, next);
        } else {
          assert.deepEqual(applyRows(prev, diff), next);
        }
      },
      { name: "INV-11a-rows-roundtrip", seed: 1101, runs: 200 },
    );

    // Adversarial untrusted RowsChange frames (0xffff_ffff OOM DoS, negative/NaN shift, out-of-bounds indices)
    assertProperty(
      gen.record({
        prev: gen.array(gen.constant("x"), { minLength: 0, maxLength: 8 }),
        length: gen.constantFrom(0, 1, 10, MAX_TERMINAL_ROWS_LENGTH + 500, 0xffff_ffff, -10, NaN, Infinity),
        shift: gen.constantFrom(0, 1, -5, 100, NaN, Infinity, -Infinity),
        badIdx: gen.constantFrom(-1, 0, 5, 0xffff_ffff, NaN, 1.5),
      }),
      ({ prev, length, shift, badIdx }) => {
        const malicious: RowsChange = {
          length,
          shift,
          set: [[badIdx, "injected"]],
        };
        const out = applyRows(prev, malicious);
        assert.ok(Array.isArray(out));
        assert.ok(out.length <= MAX_TERMINAL_ROWS_LENGTH, `OOM guard breached: len=${out.length}`);
      },
      { name: "INV-11a-rows-dos-bound", seed: 1102, runs: 80 },
    );
  });

  test("INV-11b: DirectCipher roundtrips in order, rejects replays, rejects out-of-order frames, and rejects 1-bit tampering", () => {
    const payloadGen = gen.array(gen.unicodeString({ minLength: 0, maxLength: 32 }), { minLength: 2, maxLength: 8 });

    assertProperty(
      gen.record({
        keyByte: gen.int(1, 254),
        messages: payloadGen,
        tamperBit: gen.int(0, 7),
      }),
      ({ keyByte, messages, tamperBit }) => {
        const key = new Uint8Array(32).fill(keyByte);
        const phone = new DirectCipher(nodeChachaAead, key, DIRECT_FROM_PHONE);
        const host = new DirectCipher(nodeChachaAead, key, DIRECT_FROM_HOST);

        const sealed = messages.map((m) => phone.seal(m));

        // Out-of-order frame 1 before frame 0 MUST fail without advancing counter
        assert.equal(host.open(sealed[1]!), null);

        // Tampering any single bit of frame 0 MUST fail without advancing counter
        const tampered = new Uint8Array(sealed[0]!);
        tampered[0] = tampered[0]! ^ (1 << tamperBit);
        assert.equal(host.open(tampered), null);

        // In-order open succeeds for every message, and immediate replay returns null
        for (let i = 0; i < sealed.length; i += 1) {
          assert.equal(host.open(sealed[i]!), messages[i]!);
          assert.equal(host.open(sealed[i]!), null, `replay of frame ${i} must be rejected`);
        }

        // Cross-direction reflection (phone trying to open its own sealed frame) MUST fail
        const phone2 = new DirectCipher(nodeChachaAead, key, DIRECT_FROM_PHONE);
        assert.equal(phone2.open(sealed[0]!), null);
      },
      { name: "INV-11b-direct-cipher-antireplay", seed: 1103, runs: 100 },
    );
  });

  test("INV-11c: pairLink / pairAppLink / parsePairLink / parsePairInput roundtrip cleanly", () => {
    const wordGen = gen.constantFrom("MEOW", "POCK", "WOLF", "PINE", "RUBY", "star");
    const digitsGen = gen.int(1000, 9999).map(String);
    const serverGen = gen.constantFrom(
      "https://pocket.example.com",
      "https://relay.example.org:8443",
      "https://relay.example.net/pocket",
      "http://localhost:8787",
    );

    assertProperty(
      gen.record({
        server: serverGen,
        word: wordGen,
        digits: digitsGen,
        withDash: gen.bool(0.7),
      }),
      ({ server, word, digits, withDash }) => {
        const rawCode = withDash ? `${word}-${digits}` : `${word}${digits}`;
        const expectedCode = `${word.toUpperCase()}-${digits}`;

        const webUrl = pairLink(server, rawCode);
        const parsedWeb = parsePairLink(webUrl);
        assert.deepEqual(parsedWeb, { server, code: expectedCode });

        const appUrl = pairAppLink(server, rawCode);
        const parsedApp = parsePairLink(appUrl);
        assert.deepEqual(parsedApp, { server, code: expectedCode });

        // Pasted inside a chat message
        const pasted = parsePairInput(`请点击链接配对：${webUrl} 谢谢`);
        assert.deepEqual(pasted, { server, code: expectedCode });

        // Bare code input
        const bare = parsePairInput(rawCode);
        assert.deepEqual(bare, { code: expectedCode });
      },
      { name: "INV-11c-pair-link-roundtrip", seed: 1104, runs: 120 },
    );
  });

  test("INV-12: slash classifier never hijacks filesystem paths, degrades control commands with attachments, and runs linearly (ReDoS-free)", () => {
    const pathGen = gen.oneOf(
      gen.constantFrom(
        "/src/app.ts",
        "/Users/dev/project/index.ts",
        "/var/log/app.log",
        "//server/share/file.txt",
        "./local/script.sh",
        "../parent/file.ts",
        "~/notes.md",
        "C:\\Users\\dev\\a.ts",
        "D:/work/main.rs",
      ),
      gen.tuple(
        gen.constantFrom("/src/", "/Users/dev/", "/apps/", "~/work/", "./", "../"),
        gen.asciiString({ minLength: 1, maxLength: 16, alphabet: "abcdefghijklmnopqrstuvwxyz0123456789._-" }),
      ).map(([pre, rest]) => `${pre}${rest}`),
    );

    assertProperty(
      gen.record({
        path: pathGen,
        harness: gen.constantFrom("claude", "codex", "omp", "gemini", "antigravity", "generic"),
        hasAttachments: gen.bool(0.5),
      }),
      ({ path, harness, hasAttachments }) => {
        assert.equal(isPathLikeSlashToken(path), true, `expected path-like: ${path}`);
        assert.equal(classifySlashAction(path, harness, { hasAttachments }), null, `path must never hijack slash command: ${path}`);
      },
      { name: "INV-12a-slash-path-non-hijack", seed: 1201, runs: 160 },
    );

    // Attachment degradation + autoSendSafe === false across all control commands
    const controlCmdGen = gen.constantFrom("/clear", "/new", "/reset", "/compact", "/exit", "/quit", "/model", "/effort", "/usage");
    assertProperty(
      gen.record({
        cmd: controlCmdGen,
        harness: gen.constantFrom("claude", "codex", "omp", "gemini", "antigravity"),
      }),
      ({ cmd, harness }) => {
        assert.equal(isSlashCommandAutoSendSafe(cmd), false);
        const degraded = classifySlashAction(cmd, harness, { hasAttachments: true });
        assert.ok(degraded !== null);
        assert.equal(degraded.suppressedByAttachments, true);
        assert.equal(degraded.actionKind, "prompt_turn");
        assert.equal(degraded.autoSendSafe, false);
        assert.equal(degraded.blocksSteer, true);
      },
      { name: "INV-12b-slash-attachment-safety", seed: 1202, runs: 80 },
    );

    // ReDoS linearity guard on 50k adversarial inputs
    const t0 = Date.now();
    for (const evil of [
      `/${"a".repeat(50_000)}`,
      `/clear${" ".repeat(50_000)}tail`,
      `${"/".repeat(50_000)}x`,
      `${" ".repeat(25_000)}/status ${"x".repeat(25_000)}`,
    ]) {
      classifySlashAction(evil, "claude");
      isPathLikeSlashToken(evil);
    }
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 250, `slash classification showed superlinear ReDoS latency: ${elapsedMs}ms`);
  });

  test("INV-14 (protocol): Ask deck parsing, answer extraction, key sequencing, and submission guards are total and bounded", () => {
    const rawAskGen = gen.oneOf<unknown>(
      gen.constant(null),
      gen.constant(undefined),
      gen.unicodeString({ minLength: 0, maxLength: 60 }),
      gen.constantFrom(
        '{"question":"Pick one?","options":["(Recommended) Alpha — fast","Beta","Write-in"]}',
        '{"questions":"[{\\"question\\":\\"Nested?\\",\\"options\\":[\\"Yes\\",\\"No\\"]}]"}',
        '{"question":"Truncated stream...',
        '{"i":"form-1","html":"<form><legend>Choose</legend><label><input type=checkbox>Opt A</label><label>Opt B</label></form>"}',
        '{"answers":{"Q1":"Opt A"}}',
      ),
      gen.record({
        question: gen.unicodeString({ minLength: 0, maxLength: 30 }),
        options: gen.array(gen.unicodeString({ minLength: 0, maxLength: 20 }), { minLength: 0, maxLength: 5 }),
        multiSelect: gen.bool(0.5),
      }),
    );

    assertProperty(
      gen.record({
        raw: rawAskGen,
        action: gen.constantFrom<AskDeckActionKind>("select", "writein", "enter", "esc", "left", "right"),
        currentQuestionIndex: gen.int(0, 6),
        totalQuestions: gen.int(0, 6),
        multiSelect: gen.bool(0.5),
        isSubmitStep: gen.bool(0.3),
        targetIdx: gen.int(0, 30),
        selectedIdx: gen.int(-1, 30),
      }),
      ({ raw, action, currentQuestionIndex, totalQuestions, multiSelect, isSubmitStep, targetIdx, selectedIdx }) => {
        const parsed = parseAskQuestionInput(raw);
        assert.ok(Array.isArray(parsed.questions));

        const summary = summarizeAskQuestionInput(raw);
        assert.equal(typeof summary, "string");
        assert.ok(summary.length > 0);

        const answers = extractAskQuestionAnswers(raw, parsed.questions);
        assert.ok(Array.isArray(answers));

        const submitted = shouldMarkAskCallSubmitted(action, {
          currentQuestionIndex,
          totalQuestions,
          multiSelect,
          isSubmitStep,
        });
        if (action === "esc") assert.equal(submitted, true);
        if (action === "left" || action === "right") assert.equal(submitted, false);
        if (isSubmitStep && action !== "left" && action !== "right") assert.equal(submitted, true);

        const entries = Array.from({ length: Math.max(1, targetIdx + 1) }, (_, idx) => ({
          key: String(idx + 1),
          selected: idx === selectedIdx,
        }));
        const keys = buildChoiceSelectKeys({
          entries,
          targetKey: String(targetIdx + 1),
          harness: "claude",
          multiSelect,
        });
        assert.ok(keys.length >= 1 && keys.length <= 21, `buildChoiceSelectKeys must be bounded <= 21, got ${keys.length}`);

        // Once submitted for callId, fallback MUST be suppressed
        assert.equal(
          shouldSuppressAskFallback({
            callId: "call_1",
            agentStatus: "blocked",
            hasQuestionInteraction: false,
            choiceLines: [],
            submittedCallId: "call_1",
          }),
          true,
        );
      },
      { name: "INV-14-ask-deck-totality", seed: 1401, runs: 180 },
    );
  });
});
