import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as protocol from "../../packages/protocol/src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");

// Allow sibling workspace source modules to resolve `@herdr-pocket/protocol` and
// `@herdr-pocket/update` directly even in a bare worktree before `pnpm install`.
const protocolEntryUrl = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;
const updateEntryUrl = new URL("../../packages/update/src/index.ts", import.meta.url).href;

if (typeof nodeModule.registerHooks === "function") {
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") return nextResolve(protocolEntryUrl, context);
      if (specifier === "@herdr-pocket/update") return nextResolve(updateEntryUrl, context);
      return nextResolve(specifier, context);
    },
  });
} else {
  nodeModule.register(
    "data:text/javascript," +
      encodeURIComponent(
        `export async function resolve(specifier, context, nextResolve) {
           if (specifier === "@herdr-pocket/protocol") return nextResolve(${JSON.stringify(protocolEntryUrl)}, context);
           if (specifier === "@herdr-pocket/update") return nextResolve(${JSON.stringify(updateEntryUrl)}, context);
           return nextResolve(specifier, context);
         }`,
      ),
  );
}

const update = await import("../../packages/update/src/index.ts");
const relayReleases = await import("../../apps/relay/src/releases.ts");
const relayLanding = await import("../../apps/relay/src/landing.ts");
const relayTranscribe = await import("../../apps/relay/src/transcribe.ts");
const hostdCreate = await import("../../apps/hostd/src/create.ts");
const hostdPut = await import("../../apps/hostd/src/put.ts");

function readRepoFile(relPath: string): string {
  return readFileSync(join(repoRoot, relPath), "utf8");
}

function readJson<T = Record<string, unknown>>(relPath: string): T {
  return JSON.parse(readRepoFile(relPath)) as T;
}

/**
 * Extracts a brace-balanced `{ ... }` body starting at `openBraceIdx`, skipping
 * comments and string/template literals, and returns top-level quoted property keys
 * declared at depth 1 (e.g. `"terminal.send":`).
 */
function extractTopLevelQuotedKeys(source: string, anchorRegex: RegExp): string[] {
  const match = anchorRegex.exec(source);
  assert.ok(match, `expected anchor ${anchorRegex} to match source`);
  const openBraceIdx = source.indexOf("{", match.index + match[0].length - 1);
  assert.ok(openBraceIdx >= 0, `expected opening brace for ${anchorRegex}`);

  const keys: string[] = [];
  let depth = 0;
  let i = openBraceIdx;
  const len = source.length;

  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];

    // Single-line comment
    if (ch === "/" && next === "/") {
      const nl = source.indexOf("\n", i + 2);
      i = nl < 0 ? len : nl + 1;
      continue;
    }
    // Multi-line comment
    if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }
    // String or template literal
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      const start = i + 1;
      i += 1;
      while (i < len) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === quote) break;
        i += 1;
      }
      const rawValue = source.slice(start, i);
      i += 1; // move past closing quote

      if (depth === 1 && (quote === '"' || quote === "'")) {
        let k = i;
        while (k < len && /\s/.test(source[k]!)) k += 1;
        if (source[k] === ":") {
          keys.push(rawValue);
        }
      }
      continue;
    }

    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) break;
    }
    i += 1;
  }

  assert.equal(depth, 0, `unbalanced braces while scanning ${anchorRegex}`);
  return keys;
}

/** Extracts quoted string literals inside a declaration bounded by `;`. */
function extractQuotedLiteralsInStatement(source: string, anchorRegex: RegExp): string[] {
  const match = anchorRegex.exec(source);
  assert.ok(match, `expected anchor ${anchorRegex} to match source`);
  const end = source.indexOf(";", match.index);
  assert.ok(end > match.index, `expected terminating semicolon for ${anchorRegex}`);
  const snippet = source.slice(match.index, end);
  const found: string[] = [];
  for (const m of snippet.matchAll(/"([A-Za-z0-9_.-]+)"/g)) {
    found.push(m[1]!);
  }
  return found;
}

function extractStringUnion(source: string, typeName: string): string[] {
  const re = new RegExp(`export\\s+type\\s+${typeName}\\s*=([^;]+);`);
  const match = re.exec(source);
  assert.ok(match, `expected union type ${typeName}`);
  return [...match[1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
}

function extractClientFrameTypes(protocolSource: string): string[] {
  const start = protocolSource.indexOf("export type ClientFrame =");
  assert.ok(start >= 0, "expected export type ClientFrame in protocol");
  const end = protocolSource.indexOf("export type ServerFrame =", start);
  assert.ok(end > start, "expected export type ServerFrame after ClientFrame");
  const block = protocolSource.slice(start, end);
  return [...new Set([...block.matchAll(/\{\s*type:\s*"([^"]+)"/g)].map((m) => m[1]!))];
}

function extractBalancedBlock(source: string, anchorRegex: RegExp): string {
  const match = anchorRegex.exec(source);
  assert.ok(match, `expected anchor ${anchorRegex} to match source`);
  const openBraceIdx = source.indexOf("{", match.index + match[0].length - 1);
  assert.ok(openBraceIdx >= 0, `expected opening brace for ${anchorRegex}`);

  let depth = 0;
  let i = openBraceIdx;
  const len = source.length;
  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      const nl = source.indexOf("\n", i + 2);
      i = nl < 0 ? len : nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < len) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === quote) break;
        i += 1;
      }
      i += 1;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(openBraceIdx, i + 1);
    }
    i += 1;
  }
  assert.fail(`unbalanced braces while scanning ${anchorRegex}`);
}

function extractSwitchCases(source: string, methodAnchor: RegExp): { cases: string[]; hasDefault: boolean } {
  const match = methodAnchor.exec(source);
  assert.ok(match, `expected ${methodAnchor} in source`);
  const switchIdx = source.indexOf("switch", match.index);
  assert.ok(switchIdx > match.index, `expected switch inside ${methodAnchor}`);
  const body = extractBalancedBlock(source.slice(switchIdx), /^switch\s*\([^)]*\)\s*\{/);
  const cases = [...body.matchAll(/\bcase\s+"([^"]+)"\s*:/g)].map((m) => m[1]!);
  const hasDefault = /\bdefault\s*:/.test(body);
  return { cases, hasDefault };
}

// ---------------------------------------------------------------------------
// 1. Unified Version & Protocol Version Contracts
// ---------------------------------------------------------------------------

test("contract: core workspace packages, Cargo/Tauri manifests, and @herdr-pocket/update share one version", () => {
  const rootPkg = readJson<{ version: string }>("package.json");
  assert.match(rootPkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);

  const syncedJsonManifests = [
    "packages/protocol/package.json",
    "packages/update/package.json",
    "apps/relay/package.json",
    "apps/hostd/package.json",
    "apps/desktop/package.json",
    "apps/admin/package.json",
    "apps/desktop/src-tauri/tauri.conf.json",
  ];
  for (const rel of syncedJsonManifests) {
    const manifest = readJson<{ version: string }>(rel);
    assert.equal(manifest.version, rootPkg.version, `${rel} version drifted from root package.json`);
  }

  const cargoToml = readRepoFile("apps/desktop/src-tauri/Cargo.toml");
  const cargoVer = /^version\s*=\s*"([^"]+)"/m.exec(cargoToml)?.[1];
  assert.equal(cargoVer, rootPkg.version, "Cargo.toml version drifted from root package.json");

  assert.equal(update.VERSION, rootPkg.version, "@herdr-pocket/update VERSION drifted from root package.json");
  assert.equal(update.readVersion(repoRoot), rootPkg.version);
});

test("contract: PROTOCOL_VERSION is v1 additive and wired into both relay and hostd", () => {
  assert.equal(protocol.PROTOCOL_VERSION, 1);
  assert.ok(Number.isInteger(protocol.PROTOCOL_VERSION) && protocol.PROTOCOL_VERSION > 0);

  const relayServerSrc = readRepoFile("apps/relay/src/server.ts");
  const hostdSrc = readRepoFile("apps/hostd/src/host.ts");

  assert.match(relayServerSrc, /\bPROTOCOL_VERSION\b/, "relay server must import PROTOCOL_VERSION");
  assert.match(relayServerSrc, /version:\s*PROTOCOL_VERSION\b/, "relay welcome frame must send PROTOCOL_VERSION");
  assert.match(relayServerSrc, /protocol:\s*PROTOCOL_VERSION\b/, "relay health response must expose PROTOCOL_VERSION");

  assert.match(hostdSrc, /\bPROTOCOL_VERSION\b/, "hostd must import PROTOCOL_VERSION");
  assert.match(hostdSrc, /version:\s*PROTOCOL_VERSION\b/, "hostd hello frame must send PROTOCOL_VERSION");
});

// ---------------------------------------------------------------------------
// 2. RPC Method, Frame & Stream Wire Parity (`protocol` <-> `relay` <-> `hostd`)
// ---------------------------------------------------------------------------

test("contract: hostd RPC handlers match protocol RpcMethods 1:1 with zero drift", () => {
  const protocolSrc = readRepoFile("packages/protocol/src/index.ts");
  const hostdSrc = readRepoFile("apps/hostd/src/host.ts");

  const protocolMethods = extractTopLevelQuotedKeys(protocolSrc, /export\s+interface\s+RpcMethods\s*\{/);
  const hostdHandlers = extractTopLevelQuotedKeys(hostdSrc, /private\s+handlers\s*:\s*\{[^}]*\}\s*=\s*\{/);

  assert.ok(protocolMethods.length >= 60, `expected >= 60 RPC methods, got ${protocolMethods.length}`);
  assert.equal(new Set(protocolMethods).size, protocolMethods.length, "duplicate keys in RpcMethods");
  assert.equal(new Set(hostdHandlers).size, hostdHandlers.length, "duplicate keys in hostd handlers");

  const protocolSet = new Set(protocolMethods);
  const hostdSet = new Set(hostdHandlers);

  const missingInHostd = protocolMethods.filter((m) => !hostdSet.has(m));
  const extraInHostd = hostdHandlers.filter((m) => !protocolSet.has(m));

  assert.deepEqual(missingInHostd, [], `RpcMethods missing in hostd: ${missingInHostd.join(", ")}`);
  assert.deepEqual(extraInHostd, [], `hostd handlers missing from RpcMethods: ${extraInHostd.join(", ")}`);
});

test("contract: relay and hostd RPC policy sets reference only declared RpcMethods", () => {
  const protocolSrc = readRepoFile("packages/protocol/src/index.ts");
  const relayServerSrc = readRepoFile("apps/relay/src/server.ts");
  const hostdSrc = readRepoFile("apps/hostd/src/host.ts");

  const rpcMethods = new Set(extractTopLevelQuotedKeys(protocolSrc, /export\s+interface\s+RpcMethods\s*\{/));

  const relayMutating = extractQuotedLiteralsInStatement(relayServerSrc, /const\s+MUTATING\s*=\s*new\s+Set\s*\(/);
  const relaySlowKeys = extractTopLevelQuotedKeys(relayServerSrc, /const\s+SLOW_RPC_MS\s*:\s*[^=]+=\s*\{/);
  const hostdMutating = extractQuotedLiteralsInStatement(hostdSrc, /const\s+MUTATING\s*=\s*new\s+Set\s*\(/);
  const hostdQuiet = extractQuotedLiteralsInStatement(hostdSrc, /const\s+QUIET_READ_RPCS\s*=\s*new\s+Set\s*\(/);

  assert.ok(relayMutating.length > 0);
  assert.ok(relaySlowKeys.length > 0);
  assert.ok(hostdMutating.length > 0);
  assert.ok(hostdQuiet.length > 0);

  for (const [label, list] of [
    ["relay MUTATING", relayMutating],
    ["relay SLOW_RPC_MS", relaySlowKeys],
    ["hostd MUTATING", hostdMutating],
    ["hostd QUIET_READ_RPCS", hostdQuiet],
  ] as const) {
    const unknown = list.filter((m) => !rpcMethods.has(m));
    assert.deepEqual(unknown, [], `${label} contains undeclared RpcMethods: ${unknown.join(", ")}`);
  }

  for (const critical of ["terminal.send", "terminal.kill", "agent.create", "herdr.command"]) {
    assert.ok(relayMutating.includes(critical), `relay MUTATING must include ${critical}`);
    assert.ok(hostdMutating.includes(critical), `hostd MUTATING must include ${critical}`);
  }
});

test("contract: relay onFrame handles every protocol ClientFrame type and ignores unknown frames", () => {
  const protocolSrc = readRepoFile("packages/protocol/src/index.ts");
  const relayServerSrc = readRepoFile("apps/relay/src/server.ts");

  const protocolFrames = extractClientFrameTypes(protocolSrc);
  const { cases: relayCases, hasDefault } = extractSwitchCases(relayServerSrc, /private\s+onFrame\s*\(/);

  assert.ok(protocolFrames.length >= 8, `expected >= 8 ClientFrame types, got ${protocolFrames.length}`);
  assert.deepEqual([...relayCases].sort(), [...protocolFrames].sort(), "ClientFrame / Relay.onFrame mismatch");
  assert.equal(hasDefault, true, "Relay.onFrame must retain a forward-compatible default branch");
});

test("contract: StreamKind values align across protocol, relay, and hostd", () => {
  const protocolSrc = readRepoFile("packages/protocol/src/index.ts");
  const relayServerSrc = readRepoFile("apps/relay/src/server.ts");
  const hostdSrc = readRepoFile("apps/hostd/src/host.ts");

  const streamKinds = extractStringUnion(protocolSrc, "StreamKind");
  assert.deepEqual([...streamKinds].sort(), ["portal", "session", "terminal"]);

  const relaySubBody = extractBalancedBlock(relayServerSrc, /private\s+routeStreamSubscribe\s*\([^)]*\)\s*:\s*void\s*\{/);
  for (const kind of streamKinds) {
    assert.ok(relaySubBody.includes(`"${kind}"`), `relay routeStreamSubscribe missing StreamKind "${kind}"`);
  }

  const hostdSubBody = extractBalancedBlock(
    hostdSrc,
    /private\s+async\s+handleStreamSubscribe\s*\([\s\S]*?\)\s*:\s*Promise<void>\s*\{/,
  );
  for (const kind of streamKinds) {
    assert.ok(hostdSubBody.includes(`"${kind}"`), `hostd handleStreamSubscribe missing StreamKind "${kind}"`);
  }
});

// ---------------------------------------------------------------------------
// 3. HERDR_COMMANDS, Agent Ownership, Direct/Portal & terminal.put Contracts
// ---------------------------------------------------------------------------

test("contract: hostd herdrCommandArgs accepts every command in protocol HERDR_COMMANDS and rejects invalid inputs", () => {
  const sampleArgFor = (name: string): unknown => {
    switch (name) {
      case "id":
        return "sp_01";
      case "pane":
        return "pn_01";
      case "terminal":
        return "t42";
      case "name":
        return "demo-workspace";
      case "index":
        return 1;
      case "direction":
        return "right";
      case "place":
        return "tab";
      case "pinned":
        return true;
      case "launcher":
        return "claude";
      default:
        assert.fail(`unmapped HERDR_COMMANDS arg "${name}" in contract test`);
    }
  };

  const commands = Object.keys(protocol.HERDR_COMMANDS) as protocol.HerdrCommand[];
  assert.ok(commands.length >= 15);

  for (const cmd of commands) {
    const spec = protocol.HERDR_COMMANDS[cmd];
    const args: Record<string, unknown> = {};
    for (const argName of spec.args) {
      args[argName] = sampleArgFor(argName);
    }
    const checked = hostdCreate.herdrCommandArgs(cmd, args, ["claude", "shell"]);
    assert.equal(checked.command, cmd);
    if (cmd === "space.close" || cmd === "tab.close") {
      assert.equal(checked.args.confirmed, true, `${cmd} must carry confirmed=true after phone confirmation`);
    }
  }

  assert.throws(() => hostdCreate.herdrCommandArgs("shell.exec", { cmd: "id" }, ["claude"]));
  assert.throws(() => hostdCreate.herdrCommandArgs("space.select", { id: "sp_01", extra: "nope" }, ["claude"]));
});

test("contract: agentKey / parseAgentKey matches relay ownership rewrite invariant", () => {
  const sources: protocol.AgentSource[] = ["hc", "herdr", "uniflo"];
  for (const source of sources) {
    const key = protocol.agentKey("dev_host_1", source, "t42:pane");
    assert.equal(key, `dev_host_1/${source}:t42:pane`);
    assert.deepEqual(protocol.parseAgentKey(key), {
      deviceId: "dev_host_1",
      source,
      localId: "t42:pane",
    });
  }
  assert.equal(protocol.parseAgentKey("no-slash"), null);
  assert.equal(protocol.parseAgentKey("dev/unknown:t1"), null);
  assert.equal(protocol.parseAgentKey("/hc:t1"), null);

  // Relay must always overwrite host-published deviceId and key with authenticated conn.device.id.
  const relayServerSrc = readRepoFile("apps/relay/src/server.ts");
  assert.match(
    relayServerSrc,
    /deviceId:\s*conn\.device\.id,\s*key:\s*`\$\{conn\.device\.id\}\/\$\{a\.source\}:\$\{a\.localId\}`/,
    "relay must rewrite host-published agent ownership using agentKey format",
  );
});

test("contract: terminal.put limits and attachment round-trip align between protocol and hostd", () => {
  // Valid 1x1 PNG bytes (header + IHDR/IDAT/IEND).
  const tinyPngBase64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

  const maxBatch = Array.from({ length: protocol.PUT_LIMITS.files }, (_, idx) => ({
    name: `shot ${idx + 1}.png`,
    mime: "image/png",
    data: tinyPngBase64,
  }));
  const checked = hostdPut.checkFiles(maxBatch);
  assert.equal(checked.length, protocol.PUT_LIMITS.files);
  assert.equal(new Set(checked.map((f) => f.name)).size, protocol.PUT_LIMITS.files);

  // Exceeding PUT_LIMITS.files must be rejected.
  assert.throws(() =>
    hostdPut.checkFiles([
      ...maxBatch,
      { name: "overflow.png", mime: "image/png", data: tinyPngBase64 },
    ]),
  );

  // Every raster MIME in PUT_LIMITS.mimes must reject forged non-image bytes.
  const forged = Buffer.from("not-a-real-image-payload").toString("base64");
  for (const mime of protocol.PUT_LIMITS.mimes) {
    assert.throws(() => hostdPut.checkFiles([{ name: "forged.bin", mime, data: forged }]), `expected spoofed ${mime} to fail`);
  }

  // Hostd safeName + protocol textWithFiles / splitFiles / sameMessage round-trip.
  const landed = checked.slice(0, 2).map((f) => `/Users/demo/files/${f.name}`);
  const combined = protocol.textWithFiles("inspect these screenshots", landed);
  const split = protocol.splitFiles(combined);
  assert.equal(split.text, "inspect these screenshots");
  assert.deepEqual(split.lines, landed);
  assert.equal(split.count, 2);
  assert.equal(protocol.sameMessage(combined, "inspect these screenshots", true), true);

  assert.equal(protocol.DIRECT_PUT_PREFIX, "/v1/direct-put");
  assert.ok(protocol.LARGE_PUT_LIMITS.maxFileBytes > protocol.PUT_LIMITS.totalBytes);
  assert.ok(protocol.LARGE_PUT_LIMITS.chunkBytes > 0);
});

test("contract: terminal delta rows, binary portal frames, and DirectCipher wire codecs align with hostd", () => {
  // 1. Terminal rows diff/apply round-trip.
  const s0 = ["line 1", "line 2", "line 3", "prompt> "];
  const s1 = ["line 2", "line 3", "line 4", "prompt> status"];
  const s2 = ["line 3", "line 4", "done", "prompt> "];

  const c0 = protocol.rowsChange(null, s0);
  assert.ok(c0 && Array.isArray(c0.lines));
  let state = protocol.applyRows([], c0);
  assert.deepEqual(state, s0);

  const c1 = protocol.rowsChange(s0, s1);
  assert.ok(c1);
  state = protocol.applyRows(state, c1);
  assert.deepEqual(state, s1);

  const c2 = protocol.rowsChange(s1, s2);
  assert.ok(c2);
  state = protocol.applyRows(state, c2);
  assert.deepEqual(state, s2);
  assert.equal(protocol.rowsChange(s2, s2), null);

  // 2. Binary portal stream frame codec round-trip + tamper/truncation rejection.
  const meta: protocol.PortalBinaryFrameMeta = {
    portalId: "portal-1",
    seq: 7,
    mime: "image/jpeg",
    width: 1280,
    height: 720,
    ts: 1_700_000_000_000,
    transport: "lan-p2p",
  };
  const payload = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  const wire = protocol.encodeBinaryPortalStreamFrame("stream-42", meta, payload);
  const view = new DataView(wire.buffer, wire.byteOffset, wire.byteLength);
  assert.equal(view.getUint32(0, false), protocol.PORTAL_BIN_MAGIC);

  const decoded = protocol.decodeBinaryPortalStreamFrame(wire);
  assert.ok(decoded);
  assert.equal(decoded.id, "stream-42");
  assert.deepEqual(decoded.meta, meta);
  assert.deepEqual([...decoded.bytes], [...payload]);

  const badMagic = wire.slice();
  badMagic[0] ^= 0xff;
  assert.equal(protocol.decodeBinaryPortalStreamFrame(badMagic), null);
  assert.equal(protocol.decodeBinaryPortalStreamFrame(wire.subarray(0, 8)), null);

  // 3. DirectCipher bidirectional encryption + tamper rejection.
  const key = new Uint8Array(32).map((_, idx) => (idx * 7 + 3) & 0xff);
  const phoneCipher = new protocol.DirectCipher(protocol.jsChaCha20Poly1305, key, protocol.DIRECT_FROM_PHONE);
  const hostCipher = new protocol.DirectCipher(protocol.jsChaCha20Poly1305, key, protocol.DIRECT_FROM_HOST);

  const p2h = phoneCipher.seal(JSON.stringify({ type: "ping", t: 123 }));
  assert.equal(hostCipher.open(p2h), JSON.stringify({ type: "ping", t: 123 }));

  const h2p = hostCipher.seal(JSON.stringify({ type: "pong", t: 123 }));
  assert.equal(phoneCipher.open(h2p), JSON.stringify({ type: "pong", t: 123 }));
  // Replayed frame must be rejected (nonce already consumed).
  assert.equal(phoneCipher.open(h2p), null);

  const h2pNext = hostCipher.seal(JSON.stringify({ type: "pong", t: 124 }));
  const tampered = h2pNext.slice();
  tampered[tampered.length - 1]! ^= 0x01;
  // Tampered frame returns null without advancing the receive nonce.
  assert.equal(phoneCipher.open(tampered), null);
  assert.equal(phoneCipher.open(h2pNext), JSON.stringify({ type: "pong", t: 124 }));

  // 4. Hostd direct/WebRTC/portal modules consume shared protocol constants.
  const directSrc = readRepoFile("apps/hostd/src/direct.ts");
  const webrtcSrc = readRepoFile("apps/hostd/src/webrtc.ts");
  const portalFsSrc = readRepoFile("apps/hostd/src/portal/p2pFiles.ts");

  for (const sym of ["DIRECT_PATH", "DIRECT_PING_PATH", "DIRECT_FROM_HOST", "DIRECT_LOCAL_AUTH_LABEL", "DIRECT_LOCAL_KEY_LABEL"]) {
    assert.ok(directSrc.includes(sym), `hostd direct.ts must use protocol constant ${sym}`);
  }
  for (const sym of ["WEBRTC_RPC_CHANNEL", "WEBRTC_PUT_CHANNEL", "WEBRTC_GET_CHANNEL", "WEBRTC_PORTAL_CHANNEL", "WEBRTC_BIN_CHUNK_BYTES"]) {
    assert.ok(webrtcSrc.includes(sym), `hostd webrtc.ts must use protocol constant ${sym}`);
  }
  assert.ok(portalFsSrc.includes("DIRECT_PORTAL_FS_PREFIX"), "hostd portal/p2pFiles.ts must use DIRECT_PORTAL_FS_PREFIX");
});

// ---------------------------------------------------------------------------
// 4. Pairing & Deep-Link Contract (`protocol` <-> `relay/src/landing.ts`)
// ---------------------------------------------------------------------------

test("contract: pairing and join links round-trip between protocol parsers and relay landing pages", () => {
  const server = "https://pocket.example.com";
  const code = "MEOW-4821";
  const joinId = "join_abcd1234";

  assert.equal(protocol.isPairCode(code), true);
  assert.equal(protocol.isJoinId(joinId), true);

  const webPair = protocol.pairLink(server, code);
  const appPair = protocol.pairAppLink(server, code);
  assert.deepEqual(protocol.parsePairLink(webPair), { server, code });
  assert.deepEqual(protocol.parsePairLink(appPair), { server, code });
  assert.deepEqual(protocol.parsePairInput(`Join here: ${webPair}`), { server, code });
  assert.deepEqual(protocol.parsePairInput("meow4821"), { code });

  const webJoin = protocol.joinLink(server, joinId);
  const appJoin = protocol.joinAppLink(server, joinId);
  assert.deepEqual(protocol.parseJoinLink(webJoin), { server, id: joinId });
  assert.deepEqual(protocol.parseJoinLink(appJoin), { server, id: joinId });

  const pairPage = relayLanding.pairLanding(server, code);
  assert.ok(pairPage.html.includes(webPair), "pair landing page must embed protocol pairLink");
  assert.ok(pairPage.html.includes(protocol.RELEASES_PAGE), "pair landing page must embed protocol RELEASES_PAGE");
  assert.ok(pairPage.html.includes("intent://pair?"), "pair landing page must embed Android intent for pairAppLink");
  assert.ok(pairPage.html.includes(encodeURIComponent(code)));

  const joinPage = relayLanding.joinLanding(server, joinId);
  assert.ok(joinPage.html.includes(protocol.RELEASES_PAGE), "join landing page must embed protocol RELEASES_PAGE");
  assert.ok(joinPage.html.includes("intent://join?"), "join landing page must embed Android intent for joinAppLink");
  assert.ok(joinPage.html.includes(encodeURIComponent(joinId)));
});

// ---------------------------------------------------------------------------
// 5. Release, Manifest, Checksum & Mirror Update Contracts (`protocol` <-> `update` <-> `relay`)
// ---------------------------------------------------------------------------

test("contract: release repo, asset patterns, and validators align across protocol, update, and relay", () => {
  assert.equal(update.DEFAULT_REPO, protocol.RELEASE_REPO);
  assert.ok(protocol.LATEST_MANIFEST_URL.includes(`/${protocol.RELEASE_REPO}/`));
  assert.ok(protocol.LATEST_SUMS_URL.includes(`/${protocol.RELEASE_REPO}/`));
  assert.ok(protocol.RELEASES_PAGE.includes(`/${protocol.RELEASE_REPO}/`));

  const version = "0.2.73";
  assert.equal(update.ASSETS.apk(version), protocol.apkAssetName(version));
  assert.deepEqual(protocol.channelFromAssetName(update.ASSETS.bundle(version)), {
    channel: "bundle",
    version,
  });

  // Every release channel supported by protocol must be accepted by relay ReleaseCache and parsed by releaseFromSums.
  const channelSamples: Array<[protocol.ReleaseChannelId, string]> = [
    ["android-arm64", `herdr-pocket-${version}-android-arm64.apk`],
    ["ios-arm64", `herdr-pocket-${version}-ios-arm64.ipa`],
    ["harmonyos-arm64", `herdr-pocket-${version}-harmonyos-arm64.hap`],
    ["macos-arm64", `herdr-pocket-${version}-macos-arm64.dmg`],
    ["macos-x64", `herdr-pocket-${version}-macos-x64.dmg`],
    ["windows-x64-setup", `herdr-pocket-${version}-windows-x64-setup.exe`],
    ["windows-x64-msi", `herdr-pocket-${version}-windows-x64.msi`],
    ["linux-x64-appimage", `herdr-pocket-${version}-linux-x64.AppImage`],
    ["linux-x64-deb", `herdr-pocket-${version}-linux-x64.deb`],
    ["bundle", `herdr-pocket-${version}.tar.gz`],
  ];

  const fakeHash = "a".repeat(64);
  for (const [channel, fileName] of channelSamples) {
    assert.deepEqual(protocol.channelFromAssetName(fileName), { channel, version });
    assert.equal(relayReleases.isValidReleaseAsset(fileName), true, `relay must allow channel asset ${fileName}`);
    const parsedSums = protocol.releaseFromSums(`${fakeHash}  ${fileName}\n`);
    assert.ok(parsedSums, `releaseFromSums must recognize ${fileName}`);
    assert.equal(parsedSums.version, version);
    assert.equal(parsedSums.sums[fileName], fakeHash);
  }

  for (const metaAsset of ["SHA256SUMS", "RELEASE-MANIFEST.json", "RELEASE-NOTES.md"]) {
    assert.equal(relayReleases.isValidReleaseAsset(metaAsset), true);
  }
  for (const badAsset of ["../SHA256SUMS", "sub/file.apk", "payload.sh", "notes.html", "a..b.apk"]) {
    assert.equal(relayReleases.isValidReleaseAsset(badAsset), false, `relay must reject unsafe asset ${badAsset}`);
  }
  assert.equal(protocol.channelFromAssetName("herdr-pocket-0.2.73.exe"), null);

  assert.equal(relayReleases.isValidReleaseTag("v0.2.73"), true);
  assert.equal(relayReleases.isValidReleaseTag("v1.0.0-rc.2"), true);
  assert.equal(relayReleases.isValidReleaseTag("0.2.73"), false);
  assert.equal(relayReleases.isValidReleaseTag("v0.2.73/../x"), false);
});

test("contract: protocol and update semver comparators, manifest carry-forward, and SHA256SUMS parsing agree", () => {
  const versionPairs: Array<[string, string, -1 | 0 | 1]> = [
    ["0.2.9", "0.2.10", -1],
    ["v0.2.10", "0.2.10", 0],
    ["1.0.0-alpha.2", "1.0.0-alpha.10", -1],
    ["1.0.0-rc.1", "1.0.0", -1],
    ["1.0.0", "1.0.0-rc.1", 1],
    ["2.0.0", "1.99.99", 1],
    ["0.2.73", "0.2.73", 0],
  ];
  for (const [a, b, expectedSign] of versionPairs) {
    assert.equal(Math.sign(protocol.compareVersions(a, b)), expectedSign, `protocol.compareVersions(${a}, ${b})`);
    assert.equal(Math.sign(update.compareVersions(a, b)), expectedSign, `update.compareVersions(${a}, ${b})`);
  }

  const hashA = "1".repeat(64);
  const hashB = "2".repeat(64);
  const hashC = "3".repeat(64);

  const prevManifest = protocol.buildReleaseManifest({
    releaseVersion: "0.2.72",
    sums: {
      "herdr-pocket-0.2.72.tar.gz": hashA,
      "herdr-pocket-0.2.72-android-arm64.apk": hashB,
    },
    sizes: {
      "herdr-pocket-0.2.72.tar.gz": 12_345,
      "herdr-pocket-0.2.72-android-arm64.apk": 54_321,
    },
    updatedAt: "2026-11-30T00:00:00.000Z",
  });

  const nextManifest = protocol.buildReleaseManifest({
    releaseVersion: "0.2.73",
    sums: {
      "herdr-pocket-0.2.73.tar.gz": hashC,
    },
    sizes: {
      "herdr-pocket-0.2.73.tar.gz": 12_999,
    },
    previous: prevManifest,
    updatedAt: "2026-12-01T00:00:00.000Z",
  });

  const reparsed = protocol.parseReleaseManifest(JSON.stringify(nextManifest));
  assert.ok(reparsed);
  assert.equal(reparsed.releaseVersion, "0.2.73");
  assert.equal(protocol.resolveChannelFromManifest(reparsed, "bundle")?.version, "0.2.73");
  assert.equal(protocol.resolveChannelFromManifest(reparsed, "bundle")?.sha256, hashC);
  assert.equal(protocol.resolveChannelFromManifest(reparsed, "android-arm64")?.version, "0.2.72");
  assert.equal(protocol.resolveChannelFromManifest(reparsed, "android-arm64")?.sha256, hashB);

  const sumsListing = `${hashC}  herdr-pocket-0.2.73.tar.gz\n${hashB} *herdr-pocket-0.2.72-android-arm64.apk\n`;
  const fromSums = protocol.releaseFromSums(sumsListing);
  assert.ok(fromSums);
  assert.equal(fromSums.version, "0.2.73");
  assert.equal(update.sumFor(sumsListing, "herdr-pocket-0.2.73.tar.gz"), fromSums.sums["herdr-pocket-0.2.73.tar.gz"]);
  assert.equal(update.sumFor(sumsListing, "herdr-pocket-0.2.72-android-arm64.apk"), fromSums.sums["herdr-pocket-0.2.72-android-arm64.apk"]);

  // Mirror HTML error pages must be rejected by both parsers.
  const htmlError = "<!doctype html><html><body>502 Bad Gateway</body></html>";
  assert.equal(protocol.parseReleaseManifest(htmlError), null);
  assert.equal(protocol.releaseFromSums(htmlError), null);
});

test("contract: region mirror ordering and planUrls align between protocol and update", () => {
  const cnPrefixes = protocol.sourcePrefixes("cn");
  const globalPrefixes = protocol.sourcePrefixes("global");

  assert.equal(cnPrefixes[cnPrefixes.length - 1], protocol.DIRECT_SOURCE, "CN order must place direct GitHub last");
  assert.equal(globalPrefixes[0], protocol.DIRECT_SOURCE, "Global order must place direct GitHub first");
  assert.ok(protocol.RELEASE_MIRRORS.every((m) => cnPrefixes.includes(m) && globalPrefixes.includes(m)));
  assert.ok(protocol.RELEASE_EXTRA_MIRRORS.every((m) => cnPrefixes.includes(m) && globalPrefixes.includes(m)));

  assert.equal(protocol.isMirrorPrefix("https://mirror.example.com/"), true);
  assert.equal(protocol.isMirrorPrefix("http://127.0.0.1:8080/"), true);
  assert.equal(protocol.isMirrorPrefix("http://mirror.example.com/"), false);
  assert.equal(protocol.isMirrorPrefix("https://mirror.example.com"), false);

  const customMirror = "https://mirror.example.com/";
  const preferredDirect = protocol.orderWithPreferredSource(cnPrefixes, "direct");
  assert.equal(preferredDirect[0], protocol.DIRECT_SOURCE);

  const preferredCustom = protocol.orderWithPreferredSource(cnPrefixes, customMirror);
  assert.equal(preferredCustom[0], customMirror);

  const assetUrl = protocol.releaseAssetUrl("0.2.73", "SHA256SUMS");
  const urls = update.planUrls(
    {
      decision: { region: "cn", reason: "config", timeZone: "Asia/Shanghai" },
      order: cnPrefixes,
      cached: protocol.RELEASE_MIRRORS[0],
    },
    assetUrl,
  );
  assert.equal(urls[0], protocol.sourceUrl(protocol.RELEASE_MIRRORS[0]!, assetUrl));
  assert.deepEqual(
    urls.slice().sort(),
    protocol.allReleaseSources(assetUrl, true).slice().sort(),
  );
});

// ---------------------------------------------------------------------------
// 6. Dictation & ClientConfig Schema Contracts (`protocol` <-> `relay`)
// ---------------------------------------------------------------------------

test("contract: relay dictation audioType/transcribeInfo and ClientConfig schema stay aligned with protocol", () => {
  for (const mime of protocol.TRANSCRIBE_FORMATS) {
    assert.equal(relayTranscribe.audioType(mime), mime);
    assert.equal(relayTranscribe.audioType(`${mime}; codecs=opus`), mime);
  }
  assert.equal(relayTranscribe.audioType("application/octet-stream"), undefined);
  assert.equal(relayTranscribe.audioType(undefined), undefined);

  const info = relayTranscribe.transcribeInfo({ reason: "not configured" });
  assert.equal(info.available, false);
  assert.equal(info.maxBytes, protocol.TRANSCRIBE_LIMITS.maxBytes);
  assert.equal(info.maxSeconds, protocol.TRANSCRIBE_LIMITS.maxSeconds);
  assert.deepEqual(info.formats, protocol.TRANSCRIBE_FORMATS);

  const defaults = protocol.defaultClientConfig();
  const parsed = protocol.parseClientConfig(defaults);
  assert.deepEqual(parsed.problems, [], `defaultClientConfig produced schema problems: ${JSON.stringify(parsed.problems)}`);

  const sections = new Set<string>(protocol.CLIENT_CONFIG_SECTIONS);
  for (const spec of protocol.CLIENT_CONFIG_KEYS) {
    const [section] = spec.key.split(".");
    assert.ok(section && sections.has(section), `config key ${spec.key} references unknown section`);
    const currentVal = protocol.getConfigValue(defaults, spec.key);
    assert.notEqual(currentVal, undefined, `defaultClientConfig missing key ${spec.key}`);
    const updatedRaw = protocol.withConfigValue(defaults, spec.key, currentVal);
    const rechecked = protocol.parseClientConfig(updatedRaw);
    assert.deepEqual(rechecked.problems, [], `round-trip for ${spec.key} failed`);
  }
});
