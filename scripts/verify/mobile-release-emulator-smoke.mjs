#!/usr/bin/env node
/**
 * Mandatory per-release Android Emulator verification script.
 *
 * Verifies a Release APK end-to-end on a running Android ARM64 emulator:
 *  1. Static APK checks: `apksigner verify --verbose` (v1/v2/v3 when `--require-v123`),
 *     `zipalign -c -P 16 4`, and `dexdump` R8 survival of `org.jni_zero.JniZero`,
 *     `org.jni_zero.GEN_JNI`, `J.N`, `org.webrtc.PeerConnectionFactory`, `UpdateFileProvider`,
 *     `BootReceiver`, `PocketService`.
 *  2. Real upgrade check (when `--prev-apk` is provided): installs previous APK, upgrades
 *     in-place to `--apk` (verifying strictly monotonic versionCode & zero crash).
 *  3. Real connect + WebRTC native init check: pairs with a local mock relay, delivers a
 *     real `welcome` + `snapshot` with an online host + unreachable LAN `direct.offer`,
 *     forcing `dialMobileRtc -> PocketNative.rtcOpen -> PeerConnectionFactory.initialize`
 *     and asserting `webrtc.offer` SDP arrives at the mock relay with 0 SIGABRT / 0 JS crashes.
 *
 * Usage:
 *   node scripts/verify/mobile-release-emulator-smoke.mjs \
 *     --apk path/to/new.apk [--prev-apk path/to/prev.apk] [--serial emulator-5554] [--require-v123]
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(join(root, "apps/relay/package.json"));
const { WebSocketServer } = require("ws");

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const hasFlag = (name) => args.includes(name);

const apkPath = flag("--apk");
const prevApkPath = flag("--prev-apk");
const requireV123 = hasFlag("--require-v123");
const serialArg = flag("--serial");
const pkg = "dev.crosery.herdrpocket";

if (!apkPath || !existsSync(apkPath)) {
  console.error("Usage: node scripts/verify/mobile-release-emulator-smoke.mjs --apk <path.apk> [--prev-apk <old.apk>] [--serial emulator-5554] [--require-v123]");
  process.exit(2);
}

function findBuildToolsDir() {
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(process.env.HOME || "", "Library/Android/sdk");
  const btRoot = join(sdk, "build-tools");
  const versions = readdirSync(btRoot).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const latest = versions[versions.length - 1];
  if (!latest) throw new Error(`No Android build-tools found under ${btRoot}`);
  return join(btRoot, latest);
}

function run(cmd, cmdArgs, opts = {}) {
  return execFileSync(cmd, cmdArgs, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
}

const bt = findBuildToolsDir();
const apksigner = join(bt, "apksigner");
const aapt2 = join(bt, "aapt2");
const zipalign = join(bt, "zipalign");
const dexdump = join(bt, "dexdump");

console.log(`[1/4] Static APK audit: ${apkPath}`);
const badging = run(aapt2, ["dump", "badging", apkPath]);
const pkgLine = badging.split("\n")[0] || "";
console.log(`  badging: ${pkgLine}`);
const vcMatch = /versionCode='(\d+)'/.exec(pkgLine);
const newVersionCode = vcMatch ? Number(vcMatch[1]) : 0;
if (!newVersionCode) throw new Error("Failed to read versionCode from APK");

const sigArgs = requireV123
  ? ["verify", "--min-sdk-version", "21", "--verbose", "--print-certs", apkPath]
  : ["verify", "--verbose", "--print-certs", apkPath];
const sigOut = run(apksigner, sigArgs);
for (const line of sigOut.split("\n")) {
  if (/Verified using v[123]|certificate (DN|SHA-256 digest):/.test(line)) {
    console.log(`  ${line.trim()}`);
  }
}
if (requireV123) {
  for (const scheme of [
    "Verified using v1 scheme (JAR signing): true",
    "Verified using v2 scheme (APK Signature Scheme v2): true",
    "Verified using v3 scheme (APK Signature Scheme v3): true",
  ]) {
    if (!sigOut.includes(scheme)) throw new Error(`Missing required APK signature scheme: ${scheme}`);
  }
}

run(zipalign, ["-c", "-P", "16", "4", apkPath]);
console.log("  zipalign 16KB/4B: OK");

async function scanDexDescriptors(dexPath, targetSet, foundSet) {
  const proc = spawn(dexdump, ["-f", dexPath], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  proc.stderr.on("data", (chunk) => { stderr += chunk; });
  const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.includes("Class descriptor")) continue;
    for (const cls of targetSet) {
      if (line.includes(cls)) foundSet.add(cls);
    }
  }
  const code = await new Promise((resolveExit, rejectExit) => {
    proc.on("error", rejectExit);
    proc.on("close", resolveExit);
  });
  if (code !== 0) {
    throw new Error(`dexdump failed on ${dexPath} (exit ${code}): ${stderr}`);
  }
}

const tmpDex = mkdtempSync(join(tmpdir(), "hp-apk-dex-"));
try {
  run("unzip", ["-qo", apkPath, "classes*.dex", "-d", tmpDex]);
  const dexFiles = readdirSync(tmpDex).filter((f) => f.endsWith(".dex"));
  const requiredClasses = [
    "Lorg/jni_zero/JniZero;",
    "Lorg/jni_zero/GEN_JNI;",
    "LJ/N;",
    "Lorg/webrtc/PeerConnectionFactory;",
    "Ldev/crosery/pocket/UpdateFileProvider;",
    "Ldev/crosery/pocket/BootReceiver;",
    "Ldev/crosery/pocket/PocketService;",
  ];
  const targetSet = new Set(requiredClasses);
  const foundSet = new Set();
  for (const f of dexFiles) {
    await scanDexDescriptors(join(tmpDex, f), targetSet, foundSet);
  }
  for (const cls of requiredClasses) {
    if (!foundSet.has(cls)) {
      throw new Error(`Release APK missing required R8-kept class ${cls}`);
    }
  }
  console.log(`  R8 DEX survival (${foundSet.size}/${requiredClasses.length} classes): OK`);
} finally {
  rmSync(tmpDex, { recursive: true, force: true });
}

const prevApkFlagPresent = hasFlag("--prev-apk");
if (prevApkFlagPresent && (!prevApkPath || !existsSync(prevApkPath))) {
  console.error(`Error: --prev-apk path does not exist: ${prevApkPath ?? "(missing)"}`);
  process.exit(2);
}

const serial = (() => {
  if (serialArg) {
    if (!/^emulator-\d+$/.test(serialArg)) {
      throw new Error(`Refusing non-emulator target serial "${serialArg}": emulator-only smoke script`);
    }
    return serialArg;
  }
  const list = run("adb", ["devices"]);
  const m = /^(emulator-\d+)\s+device$/m.exec(list);
  if (!m) throw new Error("No online Android emulator found (pass --serial emulator-5554)");
  return m[1];
})();
console.log(`[2/4] Target emulator: ${serial}`);

const adb = (a) => run("adb", ["-s", serial, ...a]);
const isQemu = adb(["shell", "getprop", "ro.kernel.qemu"]).trim();
if (isQemu !== "1") {
  throw new Error(`Refusing target ${serial}: ro.kernel.qemu="${isQemu}" (must be "1" emulator before any install/uninstall)`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (prevApkFlagPresent && prevApkPath) {
  const prevBadging = run(aapt2, ["dump", "badging", prevApkPath]).split("\n")[0] || "";
  const prevVc = Number(/versionCode='(\d+)'/.exec(prevBadging)?.[1] || 0);
  console.log(`  upgrade test: prev versionCode=${prevVc} -> new versionCode=${newVersionCode}`);
  if (!prevVc || newVersionCode <= prevVc) {
    throw new Error(`Strict monotonic upgrade required: new versionCode (${newVersionCode}) must exceed prev (${prevVc})`);
  }
  try { adb(["uninstall", pkg]); } catch {}
  adb(["install", prevApkPath]);
  adb(["shell", "am", "start", "-n", `${pkg}/.MainActivity`]);
  await sleep(3000);
  adb(["install", "-r", apkPath]);
  try { adb(["shell", "pm", "grant", pkg, "android.permission.POST_NOTIFICATIONS"]); } catch {}
  console.log("  in-place adb install -r upgrade: OK");
} else {
  try { adb(["uninstall", pkg]); } catch {}
  adb(["install", apkPath]);
  try { adb(["shell", "pm", "grant", pkg, "android.permission.POST_NOTIFICATIONS"]); } catch {}
  console.log("  fresh install: OK");
}

console.log("[3/4] Starting local mock relay for live WebRTC connect verification...");
let gotDirectOffer = false;
let gotWebRtcOffer = false;
let webRtcSdpLen = 0;

const selfDev = { id: "phone-smoke-1", name: "Emulator Smoke", kind: "viewer", platform: "android", online: true, lastSeen: Date.now() };
const hostDev = { id: "host-smoke-1", name: "Smoke Mac", kind: "host", platform: "darwin", online: true, lastSeen: Date.now(), version: "0.3.27" };

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method === "POST" && url.pathname === "/v1/pair") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ token: "tok-smoke-123", device: selfDev }));
    return;
  }
  if (url.pathname === "/v1/assistant") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ items: [], busy: false, ready: true, voice: false, model: "demo", reminders: [], settings: { confirm: "never" } }));
    return;
  }
  if (url.pathname === "/v1/assistant/config") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ rev: 1, models: [], providers: [], warnings: [], voice: { provider: null, key: { set: false } } }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
});

const wss = new WebSocketServer({ server, path: "/v1/ws" });
wss.on("connection", (ws) => {
  ws.on("message", (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.type === "hello") {
      ws.send(JSON.stringify({ type: "welcome", protocol: 1, device: selfDev, serverVersion: "0.3.27", tutorialStatus: 2 }));
      ws.send(JSON.stringify({
        type: "snapshot",
        devices: [selfDev, hostDev],
        agents: [
          {
            key: "host-smoke-1/hc:a1",
            deviceId: "host-smoke-1",
            source: "hc",
            localId: "a1",
            name: "Smoke Agent",
            harness: "claude",
            status: "working",
            title: "Verify WebRTC",
            where: "/tmp",
          },
        ],
      }));
    } else if (msg.type === "rpc" && msg.method === "direct.offer") {
      gotDirectOffer = true;
      console.log(`  [mock-relay] rx rpc direct.offer id=${msg.id}`);
      ws.send(JSON.stringify({
        type: "rpc_result",
        id: msg.id,
        result: {
          addrs: ["192.0.2.1"],
          port: 7421,
          ticket: "smoke-ticket-1",
          key: Buffer.alloc(32, 7).toString("base64"),
          expiresAt: Date.now() + 60_000,
        },
      }));
    } else if (msg.type === "rpc" && msg.method === "webrtc.offer") {
      gotWebRtcOffer = true;
      webRtcSdpLen = String(msg.params?.sdp || "").length;
      console.log(`  [mock-relay] rx rpc webrtc.offer id=${msg.id} sdpLen=${webRtcSdpLen}`);
      ws.send(JSON.stringify({ type: "rpc_result", id: msg.id, error: { code: "unavailable", message: "smoke complete" } }));
    } else if (msg.type === "rpc") {
      console.log(`  [mock-relay] rx rpc ${msg.method}`);
      ws.send(JSON.stringify({ type: "rpc_result", id: msg.id, result: {} }));
    } else if (msg.type === "ping") {
      ws.send(JSON.stringify({ type: "pong" }));
    }
  });
});

await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
const port = server.address().port;

try {
  adb(["reverse", `tcp:${port}`, `tcp:${port}`]);
  adb(["logcat", "-c"]);
  adb(["shell", "am", "start", "-n", `${pkg}/.MainActivity`]);
  await sleep(3500);
  const deepLink = `herdrpocket://pair?server=${encodeURIComponent(`http://127.0.0.1:${port}`)}&code=SMOKE1`;
  adb(["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", `'${deepLink}'`]);

  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline && !gotWebRtcOffer) {
    await sleep(500);
  }
  await sleep(2500);

  const pid = adb(["shell", "pidof", pkg]).trim();
  const crashLog = adb(["logcat", "-d", "-b", "crash"]).trim();
  const fatalJs = adb(["logcat", "-d", "AndroidRuntime:E", "ReactNativeJS:E", "*:S"]).trim();

  console.log(`[4/4] Live emulator results: pid=${pid || "DEAD"} direct.offer=${gotDirectOffer} webrtc.offer=${gotWebRtcOffer} sdpLen=${webRtcSdpLen}`);
  if (!pid) {
    console.error("CRASH BUFFER:\n", crashLog);
    throw new Error("App process died during connect/WebRTC smoke!");
  }
  if (crashLog.includes("FATAL EXCEPTION") || crashLog.includes("Fatal signal")) {
    console.error("CRASH BUFFER:\n", crashLog);
    throw new Error("Fatal native/Java crash detected in logcat crash buffer!");
  }
  if (!gotDirectOffer || !gotWebRtcOffer || webRtcSdpLen < 100) {
    console.error("ERROR LOGS:\n", fatalJs);
    throw new Error(`Expected live WebRTC SDP offer after LAN fallback (direct=${gotDirectOffer}, webrtc=${gotWebRtcOffer}, sdpLen=${webRtcSdpLen})`);
  }
  console.log("PASS: Mobile Release APK passed static signature/DEX checks, install/upgrade, and live WebRTC connect with 0 crashes.");
} finally {
  try { adb(["reverse", "--remove", `tcp:${port}`]); } catch {}
  for (const client of wss.clients) {
    try { client.terminate(); } catch {}
  }
  wss.close();
  server.closeAllConnections?.();
  server.close();
}
