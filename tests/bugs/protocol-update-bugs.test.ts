import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  WEBRTC_STUN_URLS_CN,
  applyRows,
  cachedWinner,
  compareConvEvents,
  compareSemver,
  compareVersions,
  defaultClientConfig,
  formatModelSwitchSummary,
  getConfigValue,
  inferModelThinkingLevels,
  isNewerSemver,
  matchesOptimisticCommand,
  normalizeChoiceLabel,
  normalizeHotkey,
  parseAskQuestionInput,
  parseLocalCommandOutputTag,
  parseModelSwitchText,
  parsePairInput,
  parsePairLink,
  parseTerminalModelAndThinking,
  pickFastest,
  resolveThinkingLevelsForModel,
  selectWebRtcStunUrls,
  summarizeAskQuestionInput,
  unwrapPastedContent,
  type ConvEvent,
} from "../../packages/protocol/src/index.ts";
import { currentRegion, sourcePlan } from "../../packages/update/src/sources.ts";
import { extractTar, readTar, tarVersion } from "../../packages/update/src/untar.ts";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

function makeTarHeader(
  name: string,
  o: { size?: number; type?: string; link?: string; mode?: number; rawSize?: string } = {},
): Buffer {
  const h = Buffer.alloc(512);
  const put = (s: string, at: number, len: number) => h.write(s, at, len, "utf8");
  const num = (n: number, at: number, len: number) => put(`${n.toString(8).padStart(len - 1, "0")}\0`, at, len);
  put(name, 0, 100);
  num(o.mode ?? 0o644, 100, 8);
  num(0, 108, 8);
  num(0, 116, 8);
  if (o.rawSize !== undefined) put(o.rawSize, 124, 12);
  else num(o.size ?? 0, 124, 12);
  num(0, 136, 12);
  put(o.type ?? "0", 156, 1);
  put(o.link ?? "", 157, 100);
  put("ustar\x0000", 257, 8);
  h.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  put(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
  return h;
}

const pad512 = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
const fileEntry = (name: string, body: string) => {
  const buf = Buffer.from(body, "utf8");
  return [makeTarHeader(name, { size: buf.length }), pad512(buf)];
};
const buildTar = (...parts: Buffer[][]) => Buffer.concat([...parts.flat(), Buffer.alloc(1024)]);

const tempDirs: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "hp-bugs-pu-"));
  tempDirs.push(d);
  return d;
};
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe("recorded bugs: packages/update", () => {
  test("BUG-PU-01: extractTar must block symlink-chain + hardlink Tar-Slip writes outside dest", () => {
    const parent = makeTemp();
    const dest = join(parent, "dest");
    const evilArchive = buildTar(
      fileEntry("payload.txt", "escaped-content"),
      [makeTarHeader("a/up", { type: "2", link: ".." })],
      [makeTarHeader("a/up/out", { type: "2", link: ".." })],
      [makeTarHeader("a/up/out/escaped.txt", { type: "1", link: "payload.txt" })],
    );

    assert.throws(
      () => extractTar(evilArchive, dest),
      /outside|unsafe/,
      "extractTar must reject symlink chains that write files outside dest",
    );
    assert.equal(
      existsSync(join(parent, "escaped.txt")),
      false,
      "no file may be created outside extraction destination",
    );
  });

  test("BUG-PU-02: readTar must reject negative octal size instead of hanging in an infinite loop", () => {
    const script = [
      'import { readTar } from "./packages/update/src/untar.ts";',
      "const h = Buffer.alloc(512);",
      'h.write("evil.txt", 0, 8, "utf8");',
      'h.write("-1000\\0", 124, 6, "utf8");',
      'h.write("0", 156, 1, "utf8");',
      "let threw = false;",
      "try { readTar(Buffer.concat([h, Buffer.alloc(1024)])); } catch { threw = true; }",
      'if (!threw) throw new Error("expected readTar to throw on negative octal size");',
    ].join("\n");

    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      timeout: 800,
      encoding: "utf8",
    });
    assert.equal(child.error, undefined, `readTar hung and timed out: ${child.error?.message ?? ""}`);
    assert.equal(child.status, 0, `expected clean rejection error, got status=${child.status} stderr=${child.stderr}`);
  });

  test("BUG-PU-03: readTar must reject non-octal entry sizes and truncated archive bodies instead of silently corrupting data", () => {
    const badOctal = buildTar(
      [makeTarHeader("first.txt", { rawSize: "zzzz\0" })],
      fileEntry("second.txt", "data"),
    );
    assert.throws(() => readTar(badOctal), "readTar must throw on non-octal NaN size");

    const truncated = Buffer.concat([makeTarHeader("trunc.txt", { size: 64 }), Buffer.from("short")]);
    assert.throws(() => readTar(truncated), "readTar must throw when entry body is truncated");
  });

  test("BUG-PU-04: tarVersion must handle leading './' archive paths consistently with extractTar", () => {
    const dir = makeTemp();
    const gz = join(dir, "dot-prefix.tar.gz");
    writeFileSync(gz, gzipSync(buildTar(fileEntry("./pkg-1.2.3/package.json", JSON.stringify({ version: "1.2.3" })))));
    assert.equal(tarVersion(gz), "1.2.3");
  });

  test("BUG-PU-05: currentRegion(env) and sourcePlan(env) must honor env.HERDR_POCKET_HOME when loading config.json", () => {
    const dirA = makeTemp();
    const dirB = makeTemp();
    writeFileSync(join(dirA, "config.json"), JSON.stringify({ version: 1, update: { region: "global" } }));
    writeFileSync(
      join(dirB, "config.json"),
      JSON.stringify({ version: 1, update: { region: "cn", mirrors: ["https://custom.example.com/"] } }),
    );

    const origHome = process.env.HERDR_POCKET_HOME;
    const origMirror = process.env.HERDR_POCKET_MIRROR;
    try {
      delete process.env.HERDR_POCKET_MIRROR;
      process.env.HERDR_POCKET_HOME = dirA;
      // Prime config cache with dirA, then pass explicit env pointing to dirB.
      assert.equal(currentRegion({ HERDR_POCKET_HOME: dirA }).region, "global");
      assert.equal(currentRegion({ HERDR_POCKET_HOME: dirB }).region, "cn");
      const planB = sourcePlan({ HERDR_POCKET_HOME: dirB, HERDR_POCKET_STATE: dirB });
      assert.equal(planB.decision.region, "cn");
      assert.equal(planB.order[0], "https://custom.example.com/");
    } finally {
      if (origHome === undefined) delete process.env.HERDR_POCKET_HOME;
      else process.env.HERDR_POCKET_HOME = origHome;
      if (origMirror === undefined) delete process.env.HERDR_POCKET_MIRROR;
      else process.env.HERDR_POCKET_MIRROR = origMirror;
    }
  });
});

describe("recorded bugs: packages/protocol", () => {
  test("BUG-PU-06: compareConvEvents must satisfy strict weak ordering (no transitivity cycles)", () => {
    // Cycle 1: mixed events with and without `pos`.
    const a: ConvEvent = { id: "a", session: "s", kind: "assistant_message", text: "", pos: "100", ts: 300 };
    const b: ConvEvent = { id: "b", session: "s", kind: "assistant_message", text: "", pos: "200", ts: 100 };
    const c: ConvEvent = { id: "c", session: "s", kind: "assistant_message", text: "", ts: 200 };

    const ab = compareConvEvents(a, b);
    const bc = compareConvEvents(b, c);
    const ac = compareConvEvents(a, c);
    if (ab < 0 && bc < 0) {
      assert.ok(ac < 0, `mixed-pos transitivity violated: a<b (${ab}), b<c (${bc}), but a vs c = ${ac}`);
    }

    // Cycle 2: same `pos`, different stems with interleaved kind ranks.
    const x: ConvEvent = { id: "s1#0", session: "s", kind: "tool_result", call_id: "1", output: "", is_error: false, pos: "100", ts: 1 };
    const y: ConvEvent = { id: "s1#1", session: "s", kind: "user_message", text: "", pos: "100", ts: 1 };
    const z: ConvEvent = { id: "s2#0", session: "s", kind: "assistant_message", text: "", pos: "100", ts: 1 };

    const xy = compareConvEvents(x, y);
    const yz = compareConvEvents(y, z);
    const xz = compareConvEvents(x, z);
    if (xy < 0 && yz < 0) {
      assert.ok(xz < 0, `same-pos transitivity violated: x<y (${xy}), y<z (${yz}), but x vs z = ${xz}`);
    }
  });

  test("BUG-PU-07: parseAskQuestionInput('null') and summarizeAskQuestionInput('null') must not crash with TypeError", () => {
    assert.deepEqual(parseAskQuestionInput("null"), { questions: [] });
    assert.equal(summarizeAskQuestionInput("null"), "等待确认选项");
  });

  test("BUG-PU-08: normalizeChoiceLabel must recognize Chinese write-in labels (自定义/其他/自由输入/手动输入)", () => {
    for (const label of ["其他", "自定义", "自由输入", "手动输入"]) {
      assert.equal(normalizeChoiceLabel(label).isWriteIn, true, `expected isWriteIn=true for ${label}`);
    }
  });

  test("BUG-PU-09: applyRows must guard non-integer change.length instead of throwing RangeError", () => {
    assert.doesNotThrow(() => applyRows(["a", "b"], { length: 2.5 }));
  });

  test("BUG-PU-10: extensions compareSemver / isNewerSemver must compare numeric prereleases and reject trailing garbage", () => {
    assert.ok(compareSemver("1.0.0-rc.10", "1.0.0-rc.2") > 0, "rc.10 must be newer than rc.2");
    assert.equal(isNewerSemver("1.0.0-rc.10", "1.0.0-rc.2"), true);
    assert.equal(isNewerSemver("1.2.3garbage", "1.2.0"), false, "invalid trailing garbage must not parse as newer semver");
  });

  test("BUG-PU-11: protocol compareVersions must ignore SemVer +build metadata (including dashes inside build metadata)", () => {
    assert.equal(compareVersions("1.0.0+build-1", "1.0.0"), 0);
    assert.equal(compareVersions("1.0.0-rc.1+build.1", "1.0.0-rc.1+build.2"), 0);
  });

  test("BUG-PU-12: parseModelSwitchText must reject failed <command-name>/model blocks carrying <local-command-stderr>", () => {
    const failedXml =
      "<command-name>/model</command-name><command-args>bad-model</command-args><local-command-stderr>Model not found</local-command-stderr>";
    assert.equal(parseModelSwitchText(failedXml), null);
  });

  test("BUG-PU-13: parseLocalCommandOutputTag must preserve all <local-command-stdout> blocks instead of dropping earlier ones", () => {
    const multi = "<local-command-stdout>first line</local-command-stdout>\n<local-command-stdout>second line</local-command-stdout>";
    const parsed = parseLocalCommandOutputTag(multi);
    assert.ok(parsed !== null);
    assert.ok(parsed.body.includes("first line"), `expected first block to be preserved, got ${JSON.stringify(parsed.body)}`);
    assert.ok(parsed.body.includes("second line"));
  });

  test("BUG-PU-14: plain-object lookups must not crash or leak Object.prototype functions on 'constructor' / 'toString'", () => {
    assert.deepEqual(inferModelThinkingLevels("constructor"), []);
    assert.equal(matchesOptimisticCommand("/effort constructor", { kind: "model_switch", summary: "x" }), true);
    assert.equal(typeof normalizeHotkey("constructor"), "string");
    assert.equal(normalizeHotkey("constructor"), "constructor");
    assert.equal(formatModelSwitchSummary({ thinking: "constructor" }), "已切换思考等级为 constructor");
    assert.equal(getConfigValue(defaultClientConfig(), "general.toString"), undefined);
    assert.deepEqual(resolveThinkingLevelsForModel({ harness: "omp", modelRoles: {} }, "@constructor"), [
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "auto",
    ]);
    const term = parseTerminalModelAndThinking("codex", "gpt-5.3-codex (constructor)\n");
    assert.equal(term.currentThinking, undefined, "must not leak Object constructor into currentThinking");
  });

  test("BUG-PU-15: pickFastest must ignore NaN ms / negative slack without crashing, and cachedWinner must reject at=NaN", () => {
    assert.equal(
      pickFastest(
        [
          { source: "a", ok: true, ms: Number.NaN },
          { source: "b", ok: true, ms: 50 },
        ],
        ["a", "b"],
      ),
      "b",
    );
    assert.equal(
      pickFastest([{ source: "a", ok: true, ms: 50 }], ["a"], -10),
      "a",
    );
    assert.equal(
      cachedWinner({ region: "cn", winner: "https://ghfast.top/", at: Number.NaN }, "cn", ["https://ghfast.top/"], 1_000_000),
      undefined,
    );
  });

  test("BUG-PU-16: parsePairLink must reject non-http(s) server schemes and accept #fragments; parsePairInput must not concatenate multi-word prose into a hostname", () => {
    assert.equal(
      parsePairLink("herdrpocket://pair?server=javascript%3Aalert(1)&code=MEOW-4821"),
      null,
      "must reject javascript: server scheme",
    );
    assert.deepEqual(
      parsePairLink("herdrpocket://pair?server=https%3A%2F%2Fpocket.example.com&code=MEOW-4821#share"),
      { server: "https://pocket.example.com", code: "MEOW-4821" },
    );
    assert.equal(
      parsePairInput("hello world MEOW-4821"),
      null,
      "multi-word prose must not be concatenated into server 'helloworld'",
    );
  });

  test("BUG-PU-17: selectWebRtcStunUrls must classify all CHINA_TIME_ZONES (including Asia/Beijing) into CN STUN pool", () => {
    assert.deepEqual(selectWebRtcStunUrls({ timeZone: "Asia/Beijing" }), WEBRTC_STUN_URLS_CN);
    assert.deepEqual(selectWebRtcStunUrls({ timeZone: "Asia/Chungking" }), WEBRTC_STUN_URLS_CN);
    assert.deepEqual(selectWebRtcStunUrls({ timeZone: "Asia/Kashgar" }), WEBRTC_STUN_URLS_CN);
  });

  test("BUG-PU-18: unwrapPastedContent must unwrap uppercase <PASTED_CONTENT> consistently with its /gi regex", () => {
    assert.deepEqual(unwrapPastedContent('<PASTED_CONTENT id="1">hello</PASTED_CONTENT>'), {
      text: "hello",
      pasted: ["hello"],
    });
  });
});
