import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  jsChaCha20Poly1305,
  matchesOptimisticCommand,
  parseClientConfig,
  parseLocalCommandOutputTag,
  parseModelSwitchText,
  utf8Decode,
} from "../../packages/protocol/src/index.ts";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

describe("recorded bugs: packages/protocol slash matching, security (EB-05/EB-23) & direct crypto perf", () => {
  test("BUG-PSP-01 (EB-05): parseLocalCommandOutputTag and parseModelSwitchText must not exhibit O(2^n) ReDoS", () => {
    const script = [
      'import { performance } from "node:perf_hooks";',
      'import { parseLocalCommandOutputTag, parseModelSwitchText } from "./packages/protocol/src/index.ts";',
      'const evilOut = "<local-command-stdout></local-command-stdout>".repeat(28) + "X";',
      'const evilErr = "<local-command-stderr></local-command-stderr>".repeat(28) + "X";',
      "const t0 = performance.now();",
      "const r1 = parseLocalCommandOutputTag(evilOut);",
      "const r2 = parseLocalCommandOutputTag(evilErr);",
      "const r3 = parseModelSwitchText(evilOut);",
      "const elapsed = performance.now() - t0;",
      "if (r1 !== null || r2 !== null || r3 !== null) throw new Error('expected null for trailing mismatch');",
      "if (elapsed > 20) throw new Error(`ReDoS slow: ${elapsed.toFixed(2)}ms`);",
      "console.log(JSON.stringify({ elapsed }));",
    ].join("\n");

    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      timeout: 1500,
      encoding: "utf8",
    });

    assert.equal(child.signal, null, `process timed out / killed by signal (${child.signal}): ReDoS hang detected`);
    assert.equal(child.status, 0, `ReDoS check failed: ${child.stderr || child.stdout}`);
    const parsed = JSON.parse(child.stdout.trim()) as { elapsed: number };
    assert.ok(parsed.elapsed < 10, `expected < 10ms linear parse, got ${parsed.elapsed.toFixed(2)}ms`);
  });

  test("BUG-PSP-02 (EB-23): parseLocalCommandOutputTag must extract mixed stdout+stderr blocks with isError: true", () => {
    const mixed =
      "<local-command-stdout>ok line</local-command-stdout>\n<local-command-stderr>warn line</local-command-stderr>";
    assert.deepEqual(parseLocalCommandOutputTag(mixed), {
      body: "ok line\nwarn line",
      isError: true,
    });

    const stderrFirst =
      "<local-command-stderr>fatal</local-command-stderr>\n<local-command-stdout>details</local-command-stdout>";
    assert.deepEqual(parseLocalCommandOutputTag(stderrFirst), {
      body: "fatal\ndetails",
      isError: true,
    });
  });

  test("BUG-PSP-03 (EB-23): parseClientConfig must never stack-overflow on deeply nested or cyclic structures", () => {
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 15_000; i += 1) {
      deep = { nested: deep };
    }
    assert.doesNotThrow(() => {
      const res = parseClientConfig(deep);
      assert.ok(res.config);
    });

    const cyclic: Record<string, unknown> = { general: {} };
    cyclic.self = cyclic;
    assert.doesNotThrow(() => {
      const res = parseClientConfig(cyclic);
      assert.ok(res.config);
    });
  });

  test("BUG-PSP-04 (EB-23): fallback utf8Decode without TextDecoder must emit U+FFFD on truncated or invalid UTF-8", () => {
    const g = globalThis as unknown as { TextDecoder?: unknown };
    const saved = g.TextDecoder;
    g.TextDecoder = undefined;
    try {
      // Truncated 2-byte, 3-byte, and 4-byte sequences at end of buffer must not read OOB or emit bogus chars.
      assert.equal(utf8Decode(new Uint8Array([0x61, 0xc2])), "a\uFFFD");
      assert.equal(utf8Decode(new Uint8Array([0x61, 0xe2, 0x82])), "a\uFFFD");
      assert.equal(utf8Decode(new Uint8Array([0x61, 0xf0, 0x9f, 0x98])), "a\uFFFD");

      // Invalid start byte >= 0xF5 must emit U+FFFD (never invalid surrogate >= 0xE000).
      const high = utf8Decode(new Uint8Array([0xf5, 0x80, 0x80, 0x80]));
      assert.equal(high, "\uFFFD\uFFFD\uFFFD\uFFFD");

      // UTF-16 surrogate codepoint encoded in UTF-8 (U+D800 = ED A0 80) must be rejected.
      assert.equal(utf8Decode(new Uint8Array([0xed, 0xa0, 0x80])), "\uFFFD\uFFFD\uFFFD");

      // Valid multi-byte Chinese + emoji must still decode identically.
      assert.equal(utf8Decode(Buffer.from("原生Git 🚀", "utf8")), "原生Git 🚀");
    } finally {
      g.TextDecoder = saved;
    }
  });

  test("BUG-PSP-05 (RC-7): matchesOptimisticCommand must reconcile compact_notice, /reasoning, and session_reset", () => {
    for (const cmd of ["/compact", "/compact focus on auth", "/compress", "/smol", "/shake", "/handoff"]) {
      assert.equal(
        matchesOptimisticCommand(cmd, { kind: "compact_notice", summary: "上下文已压缩" }),
        true,
        `expected ${cmd} to match compact_notice`,
      );
    }
    assert.equal(
      matchesOptimisticCommand("/help", { kind: "compact_notice", summary: "上下文已压缩" }),
      false,
    );

    // /reasoning and /reasoning-effort in matchesOptimisticCommand and XML parseModelSwitchText
    assert.equal(
      matchesOptimisticCommand("/reasoning high", { kind: "model_switch", summary: "已切换思考等级为 高" }),
      true,
    );
    assert.equal(
      matchesOptimisticCommand("/reasoning-effort xhigh", { kind: "model_switch", summary: "已切换思考等级为 超高" }),
      true,
    );
    assert.deepEqual(
      parseModelSwitchText("<command-name>/reasoning</command-name><command-args>high</command-args>"),
      { thinking: "high" },
    );
    assert.deepEqual(
      parseModelSwitchText("<command-name>/reasoning-effort</command-name><command-args>max</command-args>"),
      { thinking: "max" },
    );

    // session_reset notices
    for (const cmd of ["/clear", "/new", "/reset", "/fresh"]) {
      assert.equal(
        matchesOptimisticCommand(cmd, { kind: "system", subtype: "session_reset", summary: "已开启新对话" }),
        true,
        `expected ${cmd} to match session_reset`,
      );
    }
  });

  test("BUG-PSP-06 (Perf #7): jsChaCha20Poly1305 60x192KB seal+open must finish well under 80ms", () => {
    const key = new Uint8Array(32).fill(0x42);
    const nonce = new Uint8Array(12).fill(0x13);
    const plain = new Uint8Array(192 * 1024);
    for (let i = 0; i < plain.length; i += 1) plain[i] = (i * 31) & 0xff;

    // Warmup JIT
    for (let i = 0; i < 4; i += 1) {
      const s = jsChaCha20Poly1305.seal(key, nonce, plain);
      jsChaCha20Poly1305.open(key, nonce, s);
    }

    const sealed: Uint8Array[] = [];
    const t0 = performance.now();
    for (let i = 0; i < 60; i += 1) {
      sealed.push(jsChaCha20Poly1305.seal(key, nonce, plain));
    }
    for (let i = 0; i < 60; i += 1) {
      const opened = jsChaCha20Poly1305.open(key, nonce, sealed[i]!);
      assert.ok(opened !== null);
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(
      elapsedMs < 80,
      `expected allocation-free jsChaCha20Poly1305 60x192KB seal+open < 80ms, got ${elapsedMs.toFixed(2)}ms`,
    );
  });
});
