import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { WebSocket } from "ws";
import {
  DIRECT_FROM_PHONE,
  DIRECT_PATH,
  DIRECT_PING_PATH,
  DirectCipher,
  type Agent,
} from "@herdr-pocket/protocol";
import { herdrCommandArgs, normalizeWorktreeBranch, resumeArgv } from "../src/create.ts";
import {
  directAddrs,
  DirectServer,
  localDirectKey,
  localDirectProof,
  nodeAead,
} from "../src/direct.ts";
import { classifyRpcHandlerError } from "../src/host.ts";
import { levelOf, LogBuffer, redactLine } from "../src/logbuf.ts";
import { parseOmpModelsJson, parseOmpModelsYml } from "../src/models.ts";
import { controlAddress, programExtensions, programName } from "../src/platform.ts";
import { extractHtmlTitle, parseLsofListeners, parseSsListeners, parseWinNetstatListeners, stopAgentListeningPort } from "../src/ports.ts";
import { parseEtime, parsePsStarts, ProcessStarts } from "../src/procstart.ts";
import { argvSessionId, firstJsonObject, SessionHints } from "../src/sessionhint.ts";
import { buildFallbackResumeArgv, extractSafeFlags, formatResumeShellCommand, mergeSafeFlags, shellQuoteArg } from "../src/sessionRestore.ts";
import { safeIconSvg } from "../src/uniflo.ts";
import { checkUpstream, upstreamLine } from "../src/upstream.ts";
import { cleanTitle, lineSplitter, truncate } from "../src/util.ts";
import { charWidth, Screen, sgrOnly } from "../src/vt.ts";
import { InputWaits } from "../src/waiting.ts";
import { patchWeriftSctpInternals, sanitizeWebRtcSdp, splitWebRtcRpcPayload } from "../src/webrtc.ts";

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe("VT Screen state machine & chunk-split differential invariants", () => {
  test("charWidth classifies ASCII, wide CJK/emoji, combining marks, zero-width, and Kitty placeholders", () => {
    assert.equal(charWidth("A".codePointAt(0)!), 1);
    assert.equal(charWidth("中".codePointAt(0)!), 2);
    assert.equal(charWidth("🎉".codePointAt(0)!), 2);
    assert.equal(charWidth(0x200b), 0);
    assert.equal(charWidth(0x0301), 0);
    assert.equal(charWidth(0xfe0f), 0);
    assert.equal(charWidth(0x10eeee), 1);
  });

  test("chunk-split differential oracle: feeding 1-char slices vs whole stream yields identical Screen output", () => {
    const rng = createRng(0x51a70010);
    const fragments = [
      "hello ",
      "世界",
      "\x1b[31mred\x1b[0m",
      "\x1b[1;38;2;10;20;30mrgb\x1b[0m",
      "\x1b[38:2::200:100:50mcolon\x1b[0m",
      "\x1b]0;Window Title\x07",
      "\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\",
      "\r\n",
      "\x1b[2K\x1b[1Grewritten",
      "\x1b[?2004h",
      "\x1b[?2004l",
      "\tTAB",
      "\x08X",
    ];
    for (let trial = 0; trial < 30; trial++) {
      let stream = "";
      const count = 8 + Math.floor(rng() * 16);
      for (let i = 0; i < count; i++) {
        stream += fragments[Math.floor(rng() * fragments.length)]!;
      }
      const whole = new Screen(32, 8, 20);
      whole.write(stream);

      const split = new Screen(32, 8, 20);
      let pos = 0;
      while (pos < stream.length) {
        const step = 1 + Math.floor(rng() * 4);
        split.write(stream.slice(pos, pos + step));
        pos += step;
      }

      assert.equal(split.toText(20), whole.toText(20), `text mismatch on trial ${trial}`);
      assert.equal(split.toAnsi(20), whole.toAnsi(20), `ansi mismatch on trial ${trial}`);
      assert.equal(split.bracketedPaste, whole.bracketedPaste);
      assert.ok(split.scrollback.length <= 20, "maxScrollback invariant preserved");
    }

    // Alt-screen enter/leave restores main buffer cleanly; sgrOnly strips non-SGR escapes.
    const s = new Screen(20, 4, 5);
    s.write("main-line\x1b[?1049h\x1b[Halt-line");
    assert.equal(s.isAltScreen, true);
    assert.equal(s.toText(), "alt-line");
    s.write("\x1b[?1049l");
    assert.equal(s.isAltScreen, false);
    assert.equal(s.toText(), "main-line");

    assert.equal(sgrOnly("\x1b]0;title\x07\x1b[32mgreen\x1b[0m\x1b[2J\x07!"), "\x1b[32mgreen\x1b[0m!");
  });
});

describe("InputWaits, SessionHints, ProcessStarts, LogBuffer, Platform, and Util", () => {
  test("InputWaits enforces grace off-by-one boundaries, screen settling, and working->idle->working transitions", async () => {
    const waits = new InputWaits({ idleGraceMs: 1000, sessionGraceMs: 5000, landMs: 500, maxAgeMs: 10_000 });
    const baseAgent: Agent = {
      key: "d1/hc:t1",
      deviceId: "d1",
      source: "hc",
      localId: "t1",
      harness: "claude-code",
      status: "working",
      isShell: false,
      updatedAt: 1000,
    };

    assert.equal(waits.add(baseAgent.key, "q1", "build the release", 1000), 1);
    const dec = waits.decorate([baseAgent]);
    assert.equal(dec[0]!.queued, 1);
    assert.equal(dec[0]!.queuedText, "build the release");

    // Still working before landMs: kept even if screen doesn't show it yet.
    assert.equal(await waits.settle([baseAgent], async () => [], 1400, async () => "empty"), false);
    assert.equal(waits.list(baseAgent.key).length, 1);

    // After landMs, if still visible on screen, stays queued; once gone from screen, settles.
    assert.equal(await waits.settle([baseAgent], async () => [], 1600, async () => "build the release"), false);
    assert.equal(await waits.settle([baseAgent], async () => [], 1600, async () => "something else"), true);
    assert.equal(waits.list(baseAgent.key).length, 0);

    // Idle grace off-by-one: N-1 keeps, N drops.
    waits.add(baseAgent.key, "q2", "next task", 2000);
    const idleAgent: Agent = { ...baseAgent, status: "idle" };
    assert.equal(await waits.settle([idleAgent], async () => [], 2100), false); // records stoppedAt = 2100
    assert.equal(await waits.settle([idleAgent], async () => [], 3099), false); // 999 < 1000 -> kept
    assert.equal(await waits.settle([idleAgent], async () => [], 3100), true); // 1000 >= 1000 -> dropped
    assert.equal(waits.list(baseAgent.key).length, 0);
  });

  test("SessionHints & firstJsonObject handle trailing garbage, escaped braces, and PID verification", () => {
    assert.deepEqual(firstJsonObject('{"pid":42,"sessionId":"abc12345","msg":"a}b\\""}}}trailing'), {
      pid: 42,
      sessionId: "abc12345",
      msg: 'a}b"',
    });
    assert.equal(firstJsonObject("not json at all"), undefined);
    assert.equal(firstJsonObject("{unterminated"), undefined);

    assert.equal(argvSessionId(["claude", "--resume", "sess-12345678"]), "sess-12345678");
    assert.equal(argvSessionId(["claude", "--session-id=sess_abcdef99"]), "sess_abcdef99");
    assert.equal(argvSessionId(["codex", "resume", "codex12345"]), "codex12345");
    assert.equal(argvSessionId(["claude", "--resume", "short"]), undefined);

    const fakeHome = makeTempDir("pocket-hints-");
    const sessDir = join(fakeHome, ".claude", "sessions");
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(join(sessDir, "1001.json"), '{"pid":1001,"sessionId":"abc123456789"}}');
    writeFileSync(join(sessDir, "1002.json"), '{"pid":9999,"sessionId":"wrongpid1234"}');

    const hints = new SessionHints(fakeHome);
    assert.equal(hints.key("claude", undefined, 1001), "claude:abc123456789");
    assert.equal(hints.key("claude", undefined, 1002), undefined, "PID mismatch must be rejected");
    hints.prune(new Set([1001]));
    assert.equal(hints.claudeSession(undefined), undefined);
  });

  test("parseEtime, parsePsStarts, ProcessStarts, platform helpers, LogBuffer, and lineSplitter", async () => {
    assert.equal(parseEtime("05:12"), (5 * 60 + 12) * 1000);
    assert.equal(parseEtime("02:05:12"), ((2 * 60 + 5) * 60 + 12) * 1000);
    assert.equal(parseEtime("3-02:05:12"), (((3 * 24 + 2) * 60 + 5) * 60 + 12) * 1000);
    assert.equal(parseEtime("bad"), undefined);
    assert.equal(parseEtime(""), undefined);

    const parsed = parsePsStarts("  101 00:10\n  202 1-00:00:00\n  bad line\n", 100_000);
    assert.equal(parsed.get(101), 90_000);
    assert.equal(parsed.get(202), 100_000 - 86_400_000);

    let learned = 0;
    const ps = new ProcessStarts(
      () => {
        learned++;
      },
      async () => " 777 00:05\n",
      "darwin",
    );
    ps.observe(new Set([777, 888]));
    await new Promise((r) => setImmediate(r));
    assert.equal(learned, 1);
    assert.equal(typeof ps.get(777), "number");
    assert.equal(ps.get(888), undefined);

    // Platform helpers.
    assert.equal(controlAddress("/tmp/cfg", false), "/tmp/cfg/hostd.sock");
    assert.match(controlAddress("C:\\Cfg", true, "service"), /^\\\\\.\\pipe\\herdr-pocket-service-[0-9a-f]{16}$/);
    assert.deepEqual(programExtensions({ PATHEXT: ".VBS;.EXE;.JS;.CMD" }), [".exe", ".cmd"]);
    assert.equal(programName("claude.CMD"), "claude");

    // LogBuffer redaction & ring conservation.
    assert.equal(redactLine("Bearer abcdefgh1234 hp_secret12345 sk-secret12345 ?token=xyz999").includes("secret"), false);
    assert.equal(levelOf("fatal exception occurred"), "error");
    assert.equal(levelOf("retrying after timeout"), "warn");
    assert.equal(levelOf("connected cleanly"), "info");

    const buf = new LogBuffer(3);
    for (let i = 0; i < 5; i++) buf.push("info", "test", `m${i} hp_TokenSecret${i}000000`);
    assert.equal(buf.size, 3);
    assert.equal(buf.dropped, 2);
    const taken = buf.take(2);
    assert.equal(taken.length, 2);
    assert.equal(taken[0]!.msg.includes("TokenSecret"), false);
    buf.putBack(taken);
    assert.equal(buf.size, 3);

    // lineSplitter differential check across arbitrary chunk cuts.
    const lines: string[] = [];
    const feed = lineSplitter((l) => lines.push(l));
    const sample = "first\n\n  second  \r\nthird\npartial";
    for (let i = 0; i < sample.length; i += 2) feed(sample.slice(i, i + 2));
    assert.deepEqual(lines, ["first", "second", "third"]);

    assert.equal(cleanTitle("⠸ 󰉫 Refactor auth"), "Refactor auth");
    assert.equal(cleanTitle("   "), undefined);
    assert.deepEqual(truncate("abc", 3), { text: "abc", truncated: false });
    assert.equal(truncate("abcdef", 3).truncated, true);
  });
});

describe("DirectServer encryption/auth, WebRTC SDP/SCTP/chunking, and command/SVG/port safety", () => {
  test("DirectServer enforces single-use tickets, loopback-only local HMAC nonces, and ChaCha20-Poly1305 AEAD", async () => {
    const dir = makeTempDir("pocket-direct-");
    const bootstrapPath = join(dir, "hostd-direct.json");
    const received: Array<{ deviceId: string; frame: Record<string, unknown> }> = [];
    let onFirstFrame: (() => void) | null = null;
    const firstFrameReceived = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for DirectServer onFrame")), 3000);
      onFirstFrame = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    const srv = new DirectServer({
      port: 0,
      hostId: () => "host-xyz",
      localBootstrapPath: bootstrapPath,
      onFrame: (peer, frame) => {
        received.push({ deviceId: peer.deviceId, frame });
        onFirstFrame?.();
        onFirstFrame = null;
      },
      onClose: () => {},
      log: () => {},
    });
    await srv.start();

    try {
      assert.ok(srv.port && srv.port > 0);
      const boot = JSON.parse(readFileSync(bootstrapPath, "utf8")) as { hostId: string; port: number; token: string };
      assert.equal(boot.hostId, "host-xyz");
      assert.equal(boot.port, srv.port);

      // Ping endpoint returns host id.
      const ping = await fetch(`http://127.0.0.1:${srv.port}${DIRECT_PING_PATH}`);
      assert.equal(ping.status, 200);
      assert.equal(ping.headers.get("x-pocket-host"), "host-xyz");

      // Relay ticket: valid once, second connection with same ticket rejected (401).
      const offer = srv.offer("viewer-1");
      const key = Buffer.from(offer.key, "base64");
      const cipher = new DirectCipher(nodeAead, key, DIRECT_FROM_PHONE);
      const ws1 = new WebSocket(`ws://127.0.0.1:${srv.port}${DIRECT_PATH}?ticket=${offer.ticket}`);
      const welcomeFrame = await new Promise<Record<string, unknown>>((resolve, reject) => {
        ws1.once("message", (data, isBinary) => {
          assert.equal(isBinary, true);
          const opened = cipher.open(new Uint8Array(data as Buffer));
          assert.ok(opened);
          resolve(JSON.parse(opened) as Record<string, unknown>);
        });
        ws1.once("error", reject);
      });
      assert.deepEqual(welcomeFrame, { type: "welcome", device: "host-xyz" });

      // Encrypted ping roundtrip.
      ws1.send(cipher.seal(JSON.stringify({ type: "ping", t: 99 })), { binary: true });
      await firstFrameReceived;
      assert.deepEqual(received[0], { deviceId: "viewer-1", frame: { type: "ping", t: 99 } });

      // Replaying ticket fails with HTTP 401.
      await assert.rejects(
        new Promise<void>((resolve, reject) => {
          const wsDup = new WebSocket(`ws://127.0.0.1:${srv.port}${DIRECT_PATH}?ticket=${offer.ticket}`);
          wsDup.once("open", () => {
            wsDup.close();
            resolve();
          });
          wsDup.once("unexpected-response", (_r, res) => reject(new Error(`HTTP ${res.statusCode}`)));
          wsDup.once("error", reject);
        }),
        /HTTP 401/,
      );

      // Sending unencrypted/corrupt frame closes link with 4003 "bad frame".
      const closedBad = new Promise<{ code: number; reason: string }>((resolve) => {
        ws1.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
      });
      ws1.send(Buffer.from("not-valid-ciphertext"), { binary: true });
      assert.deepEqual(await closedBad, { code: 4003, reason: "bad frame" });

      // Local loopback HMAC bootstrap: valid once, replayed nonce rejected (401), wrong proof rejected (401).
      const nonce = randomBytes(16).toString("hex");
      const proof = localDirectProof(boot.token, nonce);
      const localKey = localDirectKey(boot.token, nonce);
      const localCipher = new DirectCipher(nodeAead, localKey, DIRECT_FROM_PHONE);
      const localUrl = `ws://127.0.0.1:${srv.port}${DIRECT_PATH}?local=1&device=desktop-1&nonce=${nonce}&proof=${proof}`;
      const wsLocal = new WebSocket(localUrl);
      const localWelcome = await new Promise<string>((resolve, reject) => {
        wsLocal.once("message", (d) => resolve(localCipher.open(new Uint8Array(d as Buffer)) ?? ""));
        wsLocal.once("error", reject);
      });
      assert.deepEqual(JSON.parse(localWelcome), { type: "welcome", device: "host-xyz" });
      wsLocal.close();

      await assert.rejects(
        new Promise<void>((resolve, reject) => {
          const wsReplay = new WebSocket(localUrl);
          wsReplay.once("open", () => {
            wsReplay.close();
            resolve();
          });
          wsReplay.once("unexpected-response", (_r, res) => reject(new Error(`HTTP ${res.statusCode}`)));
          wsReplay.once("error", reject);
        }),
        /HTTP 401/,
      );
    } finally {
      srv.stop();
    }

    // directAddrs ranks private LAN < CGNAT/VPN < public and strips internal/169.254/198.18.
    const ranked = directAddrs({
      lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "", internal: true, cidr: null }],
      utun0: [{ address: "198.18.0.1", netmask: "255.255.0.0", family: "IPv4", mac: "", internal: false, cidr: null }],
      ll: [{ address: "169.254.1.2", netmask: "255.255.0.0", family: "IPv4", mac: "", internal: false, cidr: null }],
      pub: [{ address: "93.184.216.34", netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false, cidr: null }],
      ts: [{ address: "100.64.1.5", netmask: "255.255.0.0", family: "IPv4", mac: "", internal: false, cidr: null }],
      lan: [{ address: "192.168.1.50", netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false, cidr: null }],
    });
    assert.deepEqual(ranked, ["192.168.1.50", "100.64.1.5", "93.184.216.34"]);
  });

  test("WebRTC SDP sanitization, surrogate-safe chunk splitting, and werift SCTP cwnd patch", async () => {
    const rawSdp = [
      "v=0",
      "a=candidate:1 1 udp 1 198.18.0.1 1234 typ host",
      "a=candidate:2 1 udp 1 169.254.10.2 1235 typ host",
      "a=candidate:3 1 udp 1 192.168.1.5 1236 typ host",
      "a=end-of-candidates",
      "",
    ].join("\r\n");
    const cleanSdp = sanitizeWebRtcSdp(rawSdp, [
      "a=candidate:3 1 udp 1 192.168.1.5 1236 typ host", // dup
      "a=candidate:4 1 udp 1 198.19.0.5 1237 typ host", // filtered
      "a=candidate:5 1 udp 1 10.0.0.5 1238 typ host", // kept before eoc
    ]);
    assert.equal(cleanSdp.includes("198.18."), false);
    assert.equal(cleanSdp.includes("198.19."), false);
    assert.equal(cleanSdp.includes("169.254."), false);
    assert.ok(cleanSdp.indexOf("10.0.0.5") < cleanSdp.indexOf("a=end-of-candidates"));

    // Seeded surrogate-pair + CJK splitting roundtrips identically without orphan surrogates.
    const rng = createRng(0x51a70011);
    const pieces = ["a", "中", "🚀", "🎉", "xyz"];
    let big = "";
    for (let i = 0; i < 6000; i++) big += pieces[Math.floor(rng() * pieces.length)]!;
    const chunks = splitWebRtcRpcPayload(big, 2048, 8192);
    assert.ok(chunks.length > 1);
    assert.equal(chunks.join(""), big);
    for (const c of chunks) {
      assert.ok(Buffer.byteLength(c, "utf8") <= 8192);
      const lastCode = c.charCodeAt(c.length - 1);
      assert.equal(lastCode >= 0xd800 && lastCode <= 0xdbff, false, "chunk must not end on high surrogate");
    }

    // patchWeriftSctpInternals: fails safe on incomplete object; enforces cwnd without dropping remaining queue.
    assert.equal(patchWeriftSctpInternals(undefined), false);
    assert.equal(patchWeriftSctpInternals({}), false);

    const sent: unknown[] = [];
    const fakeSctp = {
      cwnd: 2400,
      flightSize: 0,
      rto: 1,
      outboundQueue: [{ sentCount: 0 }, { sentCount: 0 }, { sentCount: 0 }],
      sentQueue: [] as Array<{ sentCount: number }>,
      flush: { execute: () => {} },
      flightSizeIncrease() {
        fakeSctp.flightSize += 1200;
      },
      sendChunk: async (c: unknown) => {
        sent.push(c);
      },
      timer3Start: () => {},
      timer3Cancel: () => {},
      timer3Expired: () => {},
      transmit: async () => {},
      send: async () => {},
    };
    assert.equal(patchWeriftSctpInternals(fakeSctp), true);
    assert.equal(patchWeriftSctpInternals(fakeSctp), true, "patching must be idempotent");
    await fakeSctp.transmit();
    assert.equal(sent.length, 2, "must stop once flightSize reaches cwnd");
    assert.equal(fakeSctp.outboundQueue.length, 1, "remaining chunk must stay queued, never cleared");
  });

  test("command allowlists, shell quoting, model parsers, port ownership guards, SVG checks, and upstream checks", async () => {
    // herdrCommandArgs & resumeArgv & normalizeWorktreeBranch.
    assert.throws(() => herdrCommandArgs("__proto__", {}, ["claude"]), /不支持/);
    assert.throws(() => herdrCommandArgs("space.rename", { id: "sp1", name: "ok", extra: 1 }, ["claude"]), /不接受参数/);
    assert.throws(() => herdrCommandArgs("pane.split", { pane: "p1", direction: "up" }, ["claude"]), /direction/);
    assert.throws(() => herdrCommandArgs("pane.split", { pane: "p1", direction: "right", launcher: "codex" }, ["claude"]), /没有这个程序/);
    const closed = herdrCommandArgs("space.close", { id: "sp-1" }, ["claude"]);
    assert.equal(closed.args.confirmed, true);

    assert.deepEqual(resumeArgv(["/usr/local/bin/claude", "--resume", "abc12345"], ["claude"]), ["claude", "--resume", "abc12345"]);
    assert.throws(() => resumeArgv(["/bin/sh", "-c", "id"], ["claude"]), /不能从手机启动/);
    assert.throws(() => resumeArgv([], ["claude"]));

    assert.equal(normalizeWorktreeBranch("feat/safe_1.0"), "feat/safe_1.0");
    for (const bad of ["", "-x", "a..b", "a//b", "a@{0}", "a/", "a.", "a.lock"]) {
      assert.throws(() => normalizeWorktreeBranch(bad));
    }

    // Shell quoting for POSIX and PowerShell.
    assert.equal(shellQuoteArg("simple-1.0_a/b", false), "simple-1.0_a/b");
    assert.equal(shellQuoteArg("a'b;rm -rf /", false), "'a'\\''b;rm -rf /'");
    assert.equal(shellQuoteArg("a'b$(calc)", true), "'a''b$(calc)'");
    assert.ok(formatResumeShellCommand(["claude", "--resume", "id 1"], "/tmp/my dir", false).includes("cd '/tmp/my dir' &&"));

    // SafeFlags & fallback resume argv.
    const flags = extractSafeFlags("claude-code", ["claude", "--model", "opus", "--permission-mode=plan", "--evil-flag", "x"]);
    assert.deepEqual(flags, ["--model", "opus", "--permission-mode", "plan"]);
    assert.deepEqual(mergeSafeFlags(["claude", "--model", "sonnet", "--resume", "abc12345"], flags), ["claude", "--permission-mode", "plan", "--model", "sonnet", "--resume", "abc12345"]);
    assert.deepEqual(buildFallbackResumeArgv({ harness: "codex", sessionId: "abc12345" }), ["codex", "resume", "abc12345"]);

    // Models JSON & YAML parsers never emit secrets and handle invalid input cleanly.
    assert.deepEqual(parseOmpModelsJson("{invalid"), []);
    const yml = [
      "providers:",
      "  acme:",
      "    apiKey: sk-test-must-not-appear-123456",
      "    models:",
      "      - id: m1",
      "        name: Model One",
      "        contextWindow: 128000",
      "        reasoning: true",
      "        thinking:",
      "          efforts: [low, high]",
    ].join("\n");
    const parsedYml = parseOmpModelsYml(yml);
    assert.equal(parsedYml.length, 1);
    assert.equal(parsedYml[0]!.id, "acme/m1");
    assert.equal(JSON.stringify(parsedYml).includes("sk-test-must-not-appear"), false);

    // Ports parsers + kill ownership enforcement.
    assert.equal(parseLsofListeners("p100\ncnode\nn*:3000\np100\nn*:70000\n").length, 1);
    assert.equal(parseSsListeners('LISTEN 0 128 127.0.0.1:8080 0.0.0.0:* users:(("vite",pid=200,fd=12))\n').length, 1);
    assert.equal(parseWinNetstatListeners("  TCP 0.0.0.0:5173 0.0.0.0:0 LISTENING 300\n").length, 1);
    assert.equal(extractHtmlTitle("<title>My &amp; App</title>"), "My & App");

    let killedPid: number | null = null;
    const dummyAgent: Agent = {
      key: "d1/hc:t1",
      deviceId: "d1",
      source: "hc",
      localId: "t1",
      harness: "codex",
      status: "idle",
      isShell: false,
      updatedAt: 1,
    };
    const terms = new Map([["t1", { address: "t1", pid: 500, cwd: "/work/app" }]]);
    await assert.rejects(
      stopAgentListeningPort(dummyAgent, 999, 3000, terms, {
        listProcessParents: async () => new Map([[999, { ppid: 1, name: "other" }]]),
        listListeners: async () => [{ pid: 999, processName: "node", host: "127.0.0.1", port: 3000 }],
        listProcessCwds: async () => new Map([[999, "/work/unrelated"]]),
        probeHttp: async () => ({ protocol: "tcp" }),
        killPid: (p) => {
          killedPid = p;
        },
      }),
      /不属于当前会话/,
    );
    assert.equal(killedPid, null, "must never kill a PID outside the agent's process tree/workspace");

    // safeIconSvg valid + blocked forms.
    assert.ok(safeIconSvg('<svg viewBox="0 0 16 16"><path d="M0 0h16"/></svg>'));
    assert.equal(safeIconSvg('<svg><script>alert(1)</script></svg>'), undefined);
    assert.equal(safeIconSvg('<svg onclick="alert(1)"></svg>'), undefined);
    assert.equal(safeIconSvg('<svg><path href="javascript:alert(1)"/></svg>'), undefined);
    assert.equal(safeIconSvg("<!DOCTYPE svg><svg></svg>"), undefined);

    // classifyRpcHandlerError maps gone targets to not_found rather than internal.
    assert.equal(classifyRpcHandlerError(new Error("agent target term_1 not found")).code, "not_found");
    assert.equal(classifyRpcHandlerError(new Error("unexpected boom")).code, "internal");

    // checkUpstream: preserves previous latest offline; refuses cross-generation hc update.
    const up = await checkUpstream(
      { hc: "0.1.0", hcGeneration: 1, uniflo: "0.2.0" },
      { hc: "0.1.5", checkedAt: 100 },
      {
        now: () => 5000,
        fetchText: async () => JSON.stringify({ version: "0.9.0", generation: 2 }),
        runCheck: async () => ({ code: 10, stdout: JSON.stringify({ current: "0.2.0", latest: "0.2.1", method: "binary" }) }),
      },
    );
    assert.equal(up.latest.hc, "0.1.5", "cross-generation hc must not overwrite previous known compatible version");
    assert.equal(up.latest.uniflo, "0.2.1");
    assert.ok(upstreamLine({ hc: "0.1.0", uniflo: "0.2.0", latest: up.latest }).includes("0.2.0 → 0.2.1"));
  });
});
