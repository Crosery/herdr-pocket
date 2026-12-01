import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { adminAsset, setAdminDistDir } from "../src/admin/index.ts";
import { CaptionPacer } from "../src/assistant/captions.ts";
import { claimsDelivery, guardClaims, newFacts } from "../src/assistant/guard.ts";
import { foldName, MATCH_MIN, nameScore, pickOne } from "../src/assistant/lookup.ts";
import {
  assertPublicHttpUrl,
  DEFAULT_PLUGINS,
  disabledBuiltinToolMessage,
  executePluginTool,
  filterBuiltinToolsByPlugins,
  htmlToPlainText,
  isBlockedIp,
  maskWebhooks,
  normalizePlugins,
  normalizeWebhooks,
  safeFetchPublic,
  sanitizeWebhookId,
  SECRET_MASK,
  serializePlugins,
} from "../src/assistant/plugins.ts";
import { clip, cnNumber, cutAtSentence, filterTalk, noEmoji, parseWake, speakable, splitScript, spokenFor, taskTitle } from "../src/assistant/speech.ts";
import { utcOffset, validTimeZone, zonedParts } from "../src/assistant/timezone.ts";
import { joinLanding, notFoundLanding, pairLanding } from "../src/landing.ts";
import { isValidReleaseAsset, isValidReleaseTag } from "../src/releases.ts";
import { audioType, httpBaseOfRealtime, loadTranscribeSettings, resolveTranscribe, TranscribeLimiter, wavDurationMs } from "../src/transcribe.ts";
import { setWebDistDir, webAsset } from "../src/web/index.ts";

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
  setWebDistDir(null);
  setAdminDistDir(null);
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe("Assistant plugins, SSRF defenses, and webhook sanitization", () => {
  test("normalizePlugins and serializePlugins roundtrip and fail safe on malformed inputs", () => {
    assert.deepEqual(normalizePlugins(null), DEFAULT_PLUGINS);
    assert.deepEqual(normalizePlugins([]), DEFAULT_PLUGINS);
    assert.deepEqual(normalizePlugins("invalid"), DEFAULT_PLUGINS);

    const custom = normalizePlugins({ herdr: false, uniflo: true, browser: true, webfetch: "yes", webhooks: 1 });
    assert.deepEqual(custom, {
      herdr: false,
      uniflo: true,
      browser: true,
      workspace: false,
      webfetch: false,
      webhooks: false,
    });
    assert.deepEqual(normalizePlugins(serializePlugins(custom)), custom);

    const fakeTools = [
      { name: "list_agents", description: "", input_schema: {} },
      { name: "list_sessions", description: "", input_schema: {} },
      { name: "custom_tool", description: "", input_schema: {} },
    ];
    assert.deepEqual(
      filterBuiltinToolsByPlugins(fakeTools, custom).map((t) => t.name),
      ["list_sessions", "custom_tool"],
    );
    assert.ok(disabledBuiltinToolMessage("list_agents", custom));
    assert.equal(disabledBuiltinToolMessage("list_sessions", custom), null);
  });

  test("normalizeWebhooks enforces http(s), max 16 cap, secret preservation, and masking", () => {
    assert.deepEqual(normalizeWebhooks("not-an-array"), []);
    assert.equal(sanitizeWebhookId("  My Hook!! ", 1), "my_hook");
    assert.equal(sanitizeWebhookId("___", 7), "hook_7");

    const prev = [{ id: "deploy", name: "Deploy", description: "d", url: "https://hooks.example.com/1", secretHeader: "top-secret-header" }];
    const raw = [
      null,
      { name: "", url: "https://hooks.example.com/empty" },
      { name: "BadScheme", url: "javascript:alert(1)" },
      { name: "FileScheme", url: "file:///etc/passwd" },
      { id: "deploy", name: "Deploy", url: "https://hooks.example.com/1", secretHeader: SECRET_MASK },
      ...Array.from({ length: 20 }, (_, i) => ({ name: `Hook ${i}`, url: `https://hooks.example.com/${i}` })),
    ];
    const norm = normalizeWebhooks(raw, prev);
    assert.equal(norm.length, 16);
    assert.equal(norm[0]!.id, "deploy");
    assert.equal(norm[0]!.secretHeader, "top-secret-header", "SECRET_MASK must keep existing secret");

    const masked = maskWebhooks(norm);
    assert.equal(masked[0]!.secretHeader, SECRET_MASK);
    assert.equal(JSON.stringify(masked).includes("top-secret-header"), false);
  });

  test("isBlockedIp & assertPublicHttpUrl block private, loopback, CGNAT, metadata, multicast, and DNS-rebound targets", async () => {
    const blocked = [
      "",
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.254",
      "192.0.0.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.19.255.254",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:a9fe:a9fe",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "ff02::1",
      "not-an-ip",
    ];
    for (const ip of blocked) {
      assert.equal(isBlockedIp(ip), true, `expected ${ip} to be blocked`);
    }

    const allowed = ["1.1.1.1", "8.8.8.8", "93.184.216.34", "100.63.255.255", "100.128.0.1", "172.15.255.255", "172.32.0.1", "2606:2800:220:1:248:1893:25c8:1946"];
    for (const ip of allowed) {
      assert.equal(isBlockedIp(ip), false, `expected public IP ${ip} to be allowed`);
    }

    const pubLookup = async () => [{ address: "93.184.216.34", family: 4 }];
    const privLookup = async () => [{ address: "169.254.169.254", family: 4 }];
    const mixedLookup = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.5", family: 4 },
    ];

    assert.equal((await assertPublicHttpUrl("https://example.com/docs", pubLookup)).hostname, "example.com");
    await assert.rejects(assertPublicHttpUrl("ftp://example.com/file", pubLookup));
    await assert.rejects(assertPublicHttpUrl("https://user:pass@example.com/", pubLookup));
    await assert.rejects(assertPublicHttpUrl("http://localhost:8080/", pubLookup));
    await assert.rejects(assertPublicHttpUrl("http://service.internal/", pubLookup));
    await assert.rejects(assertPublicHttpUrl("http://printer.local/", pubLookup));
    await assert.rejects(assertPublicHttpUrl("https://rebind.example.com/", privLookup));
    await assert.rejects(assertPublicHttpUrl("https://dual.example.com/", mixedLookup), /内网或保留地址/);
  });

  test("safeFetchPublic blocks redirect to private network, enforces 3-hop cap, and strips HTML cleanly", async () => {
    const pubLookup = async () => [{ address: "93.184.216.34", family: 4 }];
    // Redirect into loopback must be blocked before calling fetch on target.
    const seenUrls: string[] = [];
    const ssrfRedirectFetch = (async (input: string | URL) => {
      seenUrls.push(String(input));
      return new Response("", { status: 302, headers: { location: "http://127.0.0.1:7311/admin" } });
    }) as typeof fetch;
    await assert.rejects(safeFetchPublic("https://example.com/start", { lookup: pubLookup, fetchImpl: ssrfRedirectFetch }));
    assert.deepEqual(seenUrls, ["https://example.com/start"]);

    // Redirect loop fails after 3 hops.
    let hops = 0;
    const loopFetch = (async () => {
      hops++;
      return new Response("", { status: 302, headers: { location: `https://example.com/hop/${hops}` } });
    }) as typeof fetch;
    await assert.rejects(safeFetchPublic("https://example.com/hop/0", { lookup: pubLookup, fetchImpl: loopFetch }), /重定向次数过多/);
    assert.equal(hops, 4);

    // htmlToPlainText strips script/style/noscript and caps length at 8000.
    const cleaned = htmlToPlainText(
      `<html><head><style>body{color:red}</style><script>alert("xss")</script></head><body><noscript>no</noscript><p>Hello &amp; &lt;world&gt;</p><p>${"x".repeat(9000)}</p></body></html>`,
      "text/html; charset=utf-8",
    );
    assert.equal(cleaned.includes("alert"), false);
    assert.equal(cleaned.includes("color:red"), false);
    assert.ok(cleaned.startsWith("Hello & <world>"));
    assert.equal(cleaned.length, 8000);
  });

  test("executePluginTool enforces plugin disable gates and confirmation holds", async () => {
    const baseDeps = {
      plugins: { ...DEFAULT_PLUGINS },
      webhooks: [],
      resolveDevice: () => "host-1",
      deviceName: () => "Mac",
      callHost: async () => {
        throw new Error("should not call host");
      },
      requireConfirm: (_k: string, summary: string, confirmed: boolean) => (confirmed ? null : `CONFIRM:${summary}`),
    };
    await assert.rejects(executePluginTool("fetch_webpage", { url: "https://example.com" }, baseDeps), /未开启/);
    await assert.rejects(executePluginTool("inspect_workspace", { action: "git_status", cwd: "/tmp" }, baseDeps), /未开启/);
    await assert.rejects(executePluginTool("browser_act", { op: "open", url: "https://example.com" }, baseDeps), /未开启/);

    // With browser enabled, mutating op is held for confirmation while snapshot is not.
    let called = false;
    const browserDeps = {
      ...baseDeps,
      plugins: { ...DEFAULT_PLUGINS, browser: true },
      callHost: (async () => {
        called = true;
        return { ok: true, spaceId: "sp1", page: "p1", ownership: "agent" };
      }) as <T = unknown>() => Promise<T>,
    };
    const held = await executePluginTool("browser_act", { op: "click", target: "@e1" }, browserDeps);
    assert.ok(held?.out.startsWith("CONFIRM:"));
    assert.equal(called, false);
    const snap = await executePluginTool("browser_act", { op: "snapshot" }, browserDeps);
    assert.equal(called, true);
    assert.ok(snap?.out.includes("spaceId=sp1"));
  });
});

describe("Guard, Speech, Lookup, Timezone, and CaptionPacer", () => {
  test("guardClaims strips fabricated deliveries and premature replies while preserving honest phrasing", () => {
    const empty = newFacts();
    assert.deepEqual(guardClaims("已经发过去了，那边回话说好了。", empty), { text: "已经发过去了，那边回话说好了。", fixed: [] });

    const pending = newFacts();
    pending.actions.push({ kind: "send", state: "pending", seq: ++pending.seq });
    const rPending = guardClaims("已经发过去了。那边回话说马上改。", pending);
    assert.ok(rPending.fixed.includes("delivery"));
    assert.ok(rPending.fixed.includes("reply"));
    assert.equal(rPending.text, "还没发，等你点头：要发吗？");

    const doneNoRead = newFacts();
    doneNoRead.actions.push({ kind: "send", state: "done", seq: ++doneNoRead.seq });
    assert.equal(guardClaims("发过去了，它还没回。", doneNoRead).fixed.length, 0);
    const fabReply = guardClaims("发过去了。对方表示已经修好了。", doneNoRead);
    assert.deepEqual(fabReply.fixed, ["reply"]);
    assert.equal(fabReply.text, "发过去了。");

    assert.equal(claimsDelivery("已经传过去了"), true);
    assert.equal(claimsDelivery("它还没回"), false);
  });

  test("speech helpers, parseWake, and lookup scoring remain deterministic across seeded fuzz inputs", () => {
    assert.equal(noEmoji("完成 🎉✅ 下一步"), "完成 下一步");
    assert.equal(taskTitle("我：看看构建。正在说的是：后端"), "看看构建");
    assert.equal(filterTalk("好的，已经修好了，还有什么需要吗？"), "已经修好了。");
    assert.equal(speakable("- **hello** `world` [link](https://example.com) 🚀"), "hello world link");
    assert.deepEqual(cutAtSentence("第一句。第二句。", 6), ["第一句。", "第二句。"]);
    assert.equal(cnNumber(0), "零");
    assert.equal(cnNumber(2), "两");
    assert.equal(cnNumber(10), "十");
    assert.equal(cnNumber(15), "十五");
    assert.equal(cnNumber(20), "二十");
    assert.equal(cnNumber(99), "九十九");
    assert.equal(cnNumber(100), "100");
    assert.equal(spokenFor(10_000), "不到一分钟");
    assert.equal(spokenFor(120_000), "两分钟");
    assert.equal(spokenFor(90 * 60_000), "一个半小时");
    assert.equal(spokenFor(48 * 3_600_000), "两天");

    const script = splitScript("好的，构建通过了。\n---\n详情：32/32 tests passed", 90, 600);
    assert.equal(script.say, "构建通过了。");
    assert.equal(script.keep, "详情：32/32 tests passed");

    assert.equal(parseWake("不用说\n没事").verdict, "skip");
    const okWake = parseWake("【结论】成了\n【一句话】单测全绿了。\n【细节】耗时 3 秒");
    assert.equal(okWake.verdict, "ok");
    assert.equal(okWake.say, "单测全绿了。");
    assert.equal(okWake.details, "耗时 3 秒");

    // Seeded fuzzing of foldName / nameScore / parseWake / splitScript: never throws, bounded output.
    const rng = createRng(0x51a70005);
    const pool = "abcXYZ0123一二两三四五六七八九黑德克劳德\n---。！？\u200b\ufeff🚀\t ";
    for (let i = 0; i < 120; i++) {
      let s = "";
      const n = Math.floor(rng() * 140);
      for (let j = 0; j < n; j++) s += pool[Math.floor(rng() * pool.length)]!;
      const folded = foldName(s);
      assert.equal(typeof folded, "string");
      const sc = nameScore(folded, ["herdr", "claude", s]);
      assert.ok(sc >= 0 && sc <= 100);
      const pw = parseWake(s);
      assert.ok(Array.from(pw.details).length <= 301);
      const sp = splitScript(s, 40, 120);
      assert.ok(Array.from(sp.keep).length <= 121);
      assert.equal(clip(s, 10).length <= 30, true);
    }

    const items = [
      { id: "a", names: ["backend", "claude"] },
      { id: "b", names: ["frontend", "codex"] },
    ];
    const hit = pickOne("克劳德 backend", items, (x) => x.names);
    assert.ok("hit" in hit && hit.hit.id === "a");
    const none = pickOne("zzzzzz", items, (x) => x.names);
    assert.ok("none" in none && (none.none[0]?.score ?? 0) < MATCH_MIN);
  });

  test("timezone helpers validate IANA zones and handle DST offsets deterministically", () => {
    assert.equal(validTimeZone("Asia/Shanghai"), "Asia/Shanghai");
    assert.equal(validTimeZone("UTC"), "UTC");
    assert.equal(validTimeZone("Invalid/Zone"), null);
    assert.equal(validTimeZone(""), null);

    // 2026-01-15T12:00:00Z -> NYC is EST (-05:00), 2026-07-15T12:00:00Z -> EDT (-04:00)
    const winter = Date.parse("2026-01-15T12:00:00Z");
    const summer = Date.parse("2026-07-15T12:00:00Z");
    assert.equal(utcOffset(winter, "America/New_York"), "-05:00");
    assert.equal(utcOffset(summer, "America/New_York"), "-04:00");
    assert.equal(utcOffset(winter, "Asia/Shanghai"), "+08:00");
    assert.deepEqual(zonedParts(winter, "Asia/Shanghai"), { day: 4, hour: 20, minute: 0 });
  });

  test("CaptionPacer throttles bursts deterministically with injected clock and cancel cleans up", async () => {
    let now = 1000;
    const pacer = new CaptionPacer(15, () => now);
    const sent: string[] = [];
    let resolveLatest: (() => void) | null = null;
    const latestDelivered = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for CaptionPacer latest callback")), 3000);
      resolveLatest = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    try {
      pacer.push("k1", () => sent.push("first"));
      assert.deepEqual(sent, ["first"]);
      // Within gap: superseded by newer caption.
      pacer.push("k1", () => sent.push("dropped"));
      pacer.push("k1", () => {
        sent.push("latest");
        resolveLatest?.();
      });
      assert.deepEqual(sent, ["first"]);

      // Cancel drops pending update cleanly.
      pacer.push("k2", () => sent.push("k2-now"));
      pacer.push("k2", () => sent.push("k2-cancelled"));
      pacer.cancel("k2");

      now += 20;
      await latestDelivered;
      assert.deepEqual(sent, ["first", "k2-now", "latest"]);
    } finally {
      pacer.clear();
    }
  });
});

describe("Transcribe, static asset path-traversal guards, releases validators, and landing XSS escaping", () => {
  test("transcribe helpers enforce limits, audio MIME allowlist, WAV parsing, and virtual-clock rate limiting", () => {
    assert.equal(audioType("audio/webm; codecs=opus"), "audio/webm");
    assert.equal(audioType("AUDIO/WAV"), "audio/wav");
    assert.equal(audioType("text/plain"), undefined);
    assert.equal(audioType(undefined), undefined);

    assert.equal(httpBaseOfRealtime("wss://api.example.com/v1/realtime?model=gpt"), "https://api.example.com/v1");
    assert.equal(httpBaseOfRealtime("ws://127.0.0.1:9000/realtime/"), "http://127.0.0.1:9000");
    assert.equal(httpBaseOfRealtime("https://api.example.com/v1"), undefined);

    const loaded = loadTranscribeSettings({ POCKET_TRANSCRIBE_URL: "ftp://bad", POCKET_TRANSCRIBE_AUTH: "weird" });
    assert.equal(loaded.settings.url, undefined);
    assert.equal(loaded.settings.auth, "bearer");
    assert.equal(loaded.warnings.length, 2);

    const off = resolveTranscribe({ provider: "off" }, [], undefined);
    assert.ok("reason" in off);
    const custom = resolveTranscribe({ url: "https://stt.example.com/v1", key: "sk-test-1234567890" }, [], undefined);
    assert.ok(!("reason" in custom) && custom.provider === "custom");

    // Valid 44-byte PCM WAV (16kHz mono 16-bit => byteRate 32000; 16000 data bytes => 500ms).
    const wav = Buffer.alloc(44 + 16_000);
    wav.write("RIFF", 0, "ascii");
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write("WAVE", 8, "ascii");
    wav.write("fmt ", 12, "ascii");
    wav.writeUInt32LE(16, 16);
    wav.writeUInt32LE(32_000, 28); // byteRate
    wav.write("data", 36, "ascii");
    wav.writeUInt32LE(16_000, 40);
    assert.equal(wavDurationMs(wav), 500);
    assert.equal(wavDurationMs(Buffer.alloc(10)), undefined);
    assert.equal(wavDurationMs(Buffer.from("NOT_A_WAV".repeat(10))), undefined);

    // Virtual-clock TranscribeLimiter: concurrency + 60s rolling window + idempotent release.
    let clock = 10_000;
    const lim = new TranscribeLimiter(2, 1, () => clock);
    const r1 = lim.take("dev-1");
    assert.equal(typeof r1, "function");
    // Concurrent blocked.
    const blockedConc = lim.take("dev-1");
    assert.equal(typeof blockedConc, "object");
    // Release is idempotent.
    (r1 as () => void)();
    (r1 as () => void)();

    const r2 = lim.take("dev-1");
    assert.equal(typeof r2, "function");
    (r2 as () => void)();

    // 3rd request within 60s window hits perMinute=2 limit.
    const blockedRate = lim.take("dev-1");
    assert.equal(typeof blockedRate, "object");

    // Advance virtual clock by 60_000ms -> window clears.
    clock += 60_000;
    const r3 = lim.take("dev-1");
    assert.equal(typeof r3, "function");
    (r3 as () => void)();
  });

  test("webAsset and adminAsset block traversal, encoded .., backslashes, NUL bytes, and symlink escapes", () => {
    const dir = makeTempDir("pocket-static-");
    const secret = join(dir, "secret.txt");
    writeFileSync(secret, "SECRET-PAYLOAD");

    const webDir = join(dir, "web");
    const webAssets = join(webDir, "assets");
    mkdirSync(webAssets, { recursive: true });
    writeFileSync(join(webDir, "index.html"), "<html>ok</html>");
    writeFileSync(join(webAssets, "app-abcdef12.js"), "console.log(1);");
    symlinkSync(secret, join(webAssets, "escape.js"));

    const adminDir = join(dir, "admin");
    const adminAssets = join(adminDir, "admin-assets");
    mkdirSync(adminAssets, { recursive: true });
    writeFileSync(join(adminDir, "index.html"), "<html>admin</html>");
    writeFileSync(join(adminAssets, "bundle.js"), "console.log(2);");
    symlinkSync(secret, join(adminAssets, "escape.js"));

    try {
      assert.equal(setWebDistDir(webDir, "9.9.9"), true);
      assert.equal(setAdminDistDir(adminDir, "9.9.9"), true);

      const goodWeb = webAsset("assets/app-abcdef12.js");
      assert.ok(goodWeb && goodWeb.immutable === true);
      const goodAdmin = adminAsset("bundle.js");
      assert.ok(goodAdmin && goodAdmin.immutable === true);

      const attacks = [
        "../secret.txt",
        "%2e%2e/secret.txt",
        "%2e%2e%2fsecret.txt",
        "assets/../../secret.txt",
        "assets\\..\\..\\secret.txt",
        "/etc/passwd",
        "assets/app-abcdef12.js\0.png",
        "assets/escape.js",
        "%ZZ",
        "",
      ];
      for (const a of attacks) {
        assert.equal(webAsset(a), null, `webAsset must reject ${JSON.stringify(a)}`);
      }
      for (const a of ["../secret.txt", "%2e%2e/secret.txt", "escape.js", "\\secret", "/etc/passwd", "a\0b", "%ZZ", ""]) {
        assert.equal(adminAsset(a), null, `adminAsset must reject ${JSON.stringify(a)}`);
      }
    } finally {
      setWebDistDir(null);
      setAdminDistDir(null);
    }
  });

  test("release tag/asset validators and QR landing pages enforce strict allowlists & HTML escaping", () => {
    assert.equal(isValidReleaseTag("v0.2.73"), true);
    assert.equal(isValidReleaseTag("v1.0.0-beta.1"), true);
    assert.equal(isValidReleaseTag("0.2.73"), false);
    assert.equal(isValidReleaseTag("v1.0.0/../etc"), false);
    assert.equal(isValidReleaseTag("v1.0.0;rm"), false);

    assert.equal(isValidReleaseAsset("SHA256SUMS"), true);
    assert.equal(isValidReleaseAsset("RELEASE-MANIFEST.json"), true);
    assert.equal(isValidReleaseAsset("herdr-pocket-0.2.73.tar.gz"), true);
    assert.equal(isValidReleaseAsset("app.apk"), true);
    assert.equal(isValidReleaseAsset("../app.apk"), false);
    assert.equal(isValidReleaseAsset("a..b.apk"), false);
    assert.equal(isValidReleaseAsset("script.sh"), false);
    assert.equal(isValidReleaseAsset("evil/app.apk"), false);

    // Landing pages escape XSS in server/code/id and mint distinct CSP nonces.
    const xssServer = 'https://pocket.example.com/" onclick="alert(1)<script>';
    const p1 = pairLanding(xssServer, 'MEOW-1234"><script>alert(1)</script>');
    const p2 = pairLanding("https://pocket.example.com", "MEOW-1234");
    assert.equal(p1.html.includes("<script>alert(1)</script>"), false);
    assert.equal(p1.headers["X-Frame-Options"], "DENY");
    assert.notEqual(p1.headers["Content-Security-Policy"], p2.headers["Content-Security-Policy"]);

    const j = joinLanding(xssServer, 'id"><img src=x onerror=alert(1)>');
    assert.equal(j.html.includes("<img src=x"), false);
    assert.ok(notFoundLanding().html.includes("Herdr Pocket"));
  });
});
