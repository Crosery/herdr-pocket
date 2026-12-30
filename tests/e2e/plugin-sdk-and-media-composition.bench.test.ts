/**
 * Permanent Non-Fake End-to-End Benchmark Suite #7:
 * Assistant Plugin SDK v1 Contracts · Composable Media Pipelines · Extension Plugins · Red-Team Security.
 *
 * Exercises 100% REAL Relay HTTP servers, SQLite + AES-256-GCM ConfigStore sealing,
 * AssistantPluginRuntime, AssistantMediaStore, SingleOutboundGateway, and real local
 * `node:http` servers bound to ephemeral `127.0.0.1:0` ports (ZERO mocked `fetchImpl`,
 * ZERO source regex checks, ZERO hardcoded local paths or fixed ports):
 *
 * - Bench 1: All 15 official plugins SDK v1 schema validation, unique tool names,
 *            acyclic dependency closure, runnable `plugins/_template/`, and 0 brand pollution.
 * - Bench 2: `sticker-studio` <-> `image-gen` real cross-plugin HTTP composition,
 *            0-cost `sticker_search_library` reuse, `sticker_pack_create` consistency,
 *            and authenticated + signed-ticket `/v1/assistant/media/:assetId` (incl. Range 206).
 * - Bench 3: `image-gen` -> `video-gen` async `image2video` + `autoGenerateFirstFrame`
 *            pipeline -> real MP4 in `AssistantMediaStore` (Range 206) -> real `reply_wechat` /
 *            `reply_qq` / `reply_feishu_dm` media forwarding with HTTP delivery receipts.
 * - Bench 4: All 6 extension utility plugins end-to-end (`diagram-craft` SVG attachment CSP,
 *            `rss-radar` + `schedule-brief` real HTTP RSS/Atom composition, `doc-digest`,
 *            `translate-pro`, and `audio-tts` real HTTP MP3 synthesis).
 * - Bench 5: Red-team security benchmark (production default SSRF block, cross-origin 307
 *            auth/x-goog-api-key exfiltration block, 16 SVG XSS vectors + `#arrow` positive control,
 *            deep recursive secret redaction + `ConfigStore` reset wipe, `MAX_PLUGIN_CALL_DEPTH=4`
 *            cycle breaker, streaming OOM byte ceiling, invalid media tickets 401, and `Range: bytes=-` 416).
 */
import assert from "node:assert/strict";
import { readImageEditUpload } from "../../apps/relay/test/imageUploadFixture.ts";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ALL_ASSISTANT_PLUGIN_IDS,
  ASSISTANT_MEDIA_ASSET_ID_RE,
  ASSISTANT_PLUGIN_CATEGORY_GROUPS,
  CORE_ASSISTANT_PLUGIN_IDS,
  MAX_PLUGIN_CALL_DEPTH,
  OFFICIAL_ASSISTANT_PLUGIN_CATALOG,
  PLUGIN_SDK_VERSION,
  SDK_ASSISTANT_PLUGIN_IDS,
  defineAssistantPlugin,
  resolveAssistantPluginReadiness,
  validateAssistantPluginDefinition,
  validateAssistantPluginManifestV1,
  type AssistantConnectorConfig,
  type AssistantPluginDefinition,
} from "../../packages/protocol/src/index.ts";
import type { Assistant } from "../../apps/relay/src/assistant/assistant.ts";
import type { Llm, LlmRequest } from "../../apps/relay/src/assistant/llm.ts";
import type { OutboundAdapterPayload } from "../../apps/relay/src/assistant/outboundGateway.ts";
import {
  AssistantMediaStore,
  AssistantPluginRuntime,
  redactPluginSecrets,
  type PluginRuntimeConfigSlice,
} from "../../apps/relay/src/assistant/pluginRuntime.ts";
import { Relay, type RelayOptions } from "../../apps/relay/src/server.ts";
import {
  ASSISTANT_PLUGIN_IDS,
  ASSISTANT_PLUGINS,
  validatePluginManifest,
} from "../../plugins/registry.ts";
import { ASSISTANT_SDK_PLUGINS, getSdkAssistantPlugin } from "../../plugins/sdkRegistry.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** Valid minimal 1x1 PNG binary payload (real PNG signature + IHDR + IDAT + IEND, 67 bytes). */
const VALID_1X1_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const VALID_1X1_PNG_BYTES = Buffer.from(VALID_1X1_PNG_BASE64, "base64");

function mp4Box(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.byteLength, 0);
  header.write(type, 4, 4, "latin1");
  return Buffer.concat([header, body]);
}

/**
 * Valid minimal ISO BMFF MP4 container (`ftyp` + `moov` with `vide` track `stsd`/`stsz` + non-empty `mdat`)
 * satisfying strict `videoMediaValidation` playable-track checks and HTTP `Range: bytes=0-15`.
 */
function buildMinimalPlayableMp4Bytes(): Buffer {
  const ftypBody = Buffer.from([
    0x6d, 0x70, 0x34, 0x32, // major_brand: mp42
    0x00, 0x00, 0x00, 0x00, // minor_version: 0
    0x6d, 0x70, 0x34, 0x32, // compatible: mp42
    0x69, 0x73, 0x6f, 0x6d, // compatible: isom
  ]);
  const hdlrBody = Buffer.alloc(25);
  hdlrBody.write("vide", 8, 4, "latin1");
  const stsdBody = Buffer.alloc(8);
  stsdBody.writeUInt32BE(1, 4); // entry_count = 1
  const stszBody = Buffer.alloc(12);
  stszBody.writeUInt32BE(4, 4); // sample_size = 4
  stszBody.writeUInt32BE(1, 8); // sample_count = 1
  const stbl = mp4Box("stbl", Buffer.concat([mp4Box("stsd", stsdBody), mp4Box("stsz", stszBody)]));
  const minf = mp4Box("minf", stbl);
  const mdia = mp4Box("mdia", Buffer.concat([mp4Box("hdlr", hdlrBody), minf]));
  const trak = mp4Box("trak", mdia);
  const moov = mp4Box("moov", trak);
  const mdat = mp4Box("mdat", Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x0a]));
  return Buffer.concat([mp4Box("ftyp", ftypBody), moov, mdat]);
}

const VALID_MP4_BYTES = buildMinimalPlayableMp4Bytes();

/** Valid ID3v2 + MPEG sync MP3 payload (24 bytes). */
const VALID_MP3_BYTES = Buffer.from([
  0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x0a, 0xff, 0xfb, 0x90, 0x64, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x48, 0x50, 0x54, 0x53,
]);

const PLACEHOLDER_PUBLIC_BASE_URL = "https://media.example.com/v1";
const STREAM_OOM_CAP_BYTES = 4_096;
const ASSISTANT_IDLE_WAIT_TIMEOUT_MS = 10_000;
const ASSISTANT_IDLE_POLL_INTERVAL_MS = 15;

const trackedTempDirs: string[] = [];
const trackedServers: Server[] = [];

function makeBenchTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  trackedTempDirs.push(dir);
  return dir;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

interface LocalHttpServerHandle {
  server: Server;
  origin: string;
  port: number;
  close: () => Promise<void>;
}

async function startLocalHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<LocalHttpServerHandle> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  trackedServers.push(server);
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const origin = `http://127.0.0.1:${addr.port}`;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { server, origin, port: addr.port, close };
}

interface BenchRelayHandle {
  relay: Relay;
  port: number;
  baseUrl: string;
  adminToken: string;
  authHeaders: Record<string, string>;
  dir: string;
  close: () => Promise<void>;
}

async function startBenchRelay(opts: {
  prefix: string;
  adminToken: string;
  llm?: Llm;
  assistantTiming?: RelayOptions["assistantTiming"];
}): Promise<BenchRelayHandle> {
  const dir = makeBenchTempDir(opts.prefix);
  const relay = new Relay({
    dbPath: join(dir, "relay.db"),
    adminToken: opts.adminToken,
    llm: opts.llm,
    log: () => {},
    releasePollIntervalMs: 0,
    assistantTiming: {
      promptEpoch: 0,
      ...(opts.assistantTiming ?? {}),
    },
  });
  const port = await relay.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeaders = {
    authorization: `Bearer ${opts.adminToken}`,
    "content-type": "application/json",
  };
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await relay.close();
  };
  return { relay, port, baseUrl, adminToken: opts.adminToken, authHeaders, dir, close };
}

/**
 * Builds a real `AssistantPluginRuntime` wired directly to the live Relay's
 * `AssistantMediaStore` and AES-256-GCM sealed `ConfigStore` (`getPluginConfigRaw`),
 * remapping only the saved placeholder public URL onto explicitly allowlisted local
 * ephemeral `127.0.0.1:0` test HTTP endpoints (0 mocked `fetchImpl`).
 */
function createRelayLinkedLocalRuntime(
  relay: Relay,
  opts: {
    localBaseUrlByPlugin: Record<string, string>;
    allowOrigins: string[];
    maxFetchResponseBytes?: number;
  },
): AssistantPluginRuntime {
  return new AssistantPluginRuntime({
    mediaStore: relay.assistantMediaStore,
    allowTestLoopbackOrigins: new Set(opts.allowOrigins),
    maxFetchResponseBytes: opts.maxFetchResponseBytes,
    getPluginConfig: (pluginId): PluginRuntimeConfigSlice => {
      const raw = relay.config.getPluginConfigRaw(pluginId);
      const localBase = opts.localBaseUrlByPlugin[pluginId];
      const savedBase = raw.values.baseUrl;
      if (localBase && typeof savedBase === "string" && savedBase.trim().length > 0) {
        return {
          values: { ...raw.values, baseUrl: localBase },
          secrets: { ...raw.secrets },
        };
      }
      return raw;
    },
  });
}

async function waitForAssistantTurn(
  assistant: Assistant,
  previousAssistantCount: number,
): Promise<void> {
  const deadline = Date.now() + ASSISTANT_IDLE_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const st = assistant.state();
    const count = st.items.filter((it) => it.role === "assistant").length;
    if (!st.busy && count > previousAssistantCount) return;
    await new Promise((r) => setTimeout(r, ASSISTANT_IDLE_POLL_INTERVAL_MS));
  }
  assert.fail("Timed out waiting for Relay Assistant turn to complete");
}

after(async () => {
  for (const srv of trackedServers) {
    try {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    } catch {
      // already closed
    }
  }
  for (const dir of trackedTempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Benchmark Suite #7: Plugin SDK v1, Real HTTP Media Composition & Red-Team Security", () => {
  test("Bench 1: All 15 official plugins SDK v1 contract, acyclic dependency closure, runnable _template & 0 brand pollution", async () => {
    // 1. Exact 15-plugin inventory parity across protocol, registry.ts, and sdkRegistry.ts
    assert.equal(ALL_ASSISTANT_PLUGIN_IDS.length, 15);
    assert.equal(CORE_ASSISTANT_PLUGIN_IDS.length, 6);
    assert.equal(SDK_ASSISTANT_PLUGIN_IDS.length, 9);
    assert.equal(ASSISTANT_PLUGINS.length, 15);
    assert.equal(ASSISTANT_SDK_PLUGINS.length, 9);
    assert.equal(OFFICIAL_ASSISTANT_PLUGIN_CATALOG.length, 15);

    const expectedSdkIds = [
      "audio-tts",
      "diagram-craft",
      "doc-digest",
      "image-gen",
      "rss-radar",
      "schedule-brief",
      "sticker-studio",
      "translate-pro",
      "video-gen",
    ];
    assert.deepEqual([...SDK_ASSISTANT_PLUGIN_IDS].sort(), expectedSdkIds);
    assert.deepEqual([...ASSISTANT_PLUGIN_IDS].sort(), [...ALL_ASSISTANT_PLUGIN_IDS].sort());
    assert.deepEqual(
      OFFICIAL_ASSISTANT_PLUGIN_CATALOG.map((p) => p.id).sort(),
      [...ALL_ASSISTANT_PLUGIN_IDS].sort(),
    );

    // 2. Validate every manifest + unique tool names across all 15 official plugins
    const seenToolNames = new Set<string>();
    const manifestById = new Map(ASSISTANT_PLUGINS.map((m) => [m.id, m] as const));
    for (const manifest of ASSISTANT_PLUGINS) {
      assert.equal(validatePluginManifest(manifest), true, `manifest ${manifest.id} failed validation`);
      const catalogEntry = OFFICIAL_ASSISTANT_PLUGIN_CATALOG.find((c) => c.id === manifest.id);
      assert.ok(catalogEntry, `missing catalog entry for ${manifest.id}`);
      assert.deepEqual(manifest.tools ?? [], [...catalogEntry.tools], `tools mismatch for ${manifest.id}`);
      assert.ok((manifest.tools?.length ?? 0) > 0, `plugin ${manifest.id} must declare at least 1 tool`);
      for (const tool of manifest.tools ?? []) {
        assert.equal(seenToolNames.has(tool), false, `duplicate tool name "${tool}" in ${manifest.id}`);
        seenToolNames.add(tool);
      }
    }

    // 3. Validate all 9 SDK v1 plugin definitions + live registration on AssistantPluginRuntime
    const runtime = new AssistantPluginRuntime();
    try {
      const allSdkEnabled: Record<string, boolean> = {};
      for (const sdkDef of ASSISTANT_SDK_PLUGINS) {
        const check = validateAssistantPluginDefinition(sdkDef);
        assert.equal(
          check.ok,
          true,
          `SDK plugin ${sdkDef.manifest.id} failed validateAssistantPluginDefinition: ${check.ok ? "" : check.errors.join("; ")}`,
        );
        assert.equal(sdkDef.manifest.sdkVersion, PLUGIN_SDK_VERSION);
        assert.equal(getSdkAssistantPlugin(sdkDef.manifest.id), sdkDef);
        allSdkEnabled[sdkDef.manifest.id] = true;
      }

      assert.equal(runtime.listPlugins().length, 9);
      const mountedTools = runtime.toolDefs(allSdkEnabled);
      const expectedSdkToolCount = ASSISTANT_SDK_PLUGINS.reduce((n, p) => n + p.tools.length, 0);
      assert.equal(mountedTools.length, expectedSdkToolCount);
      assert.equal(new Set(mountedTools.map((t) => t.name)).size, expectedSdkToolCount);
      assert.equal(runtime.promptHints(allSdkEnabled).length, 9);

      // 4. Dependency graph closure + 3-color DFS acyclicity across all 15 plugins
      const knownIds = new Set<string>(ALL_ASSISTANT_PLUGIN_IDS);
      const visitState = new Map<string, "visiting" | "done">();
      const dfs = (id: string, trail: string[]) => {
        const state = visitState.get(id);
        if (state === "done") return;
        assert.notEqual(state, "visiting", `circular plugin dependency detected: ${[...trail, id].join(" -> ")}`);
        visitState.set(id, "visiting");
        const deps = manifestById.get(id)?.requires ?? [];
        for (const dep of deps) {
          assert.equal(knownIds.has(dep), true, `plugin ${id} requires unknown plugin "${dep}"`);
          dfs(dep, [...trail, id]);
        }
        visitState.set(id, "done");
      };
      for (const id of ALL_ASSISTANT_PLUGIN_IDS) {
        dfs(id, []);
      }

      // Category coverage & readiness contract
      const groupedCount = ASSISTANT_PLUGIN_CATEGORY_GROUPS.reduce(
        (sum, g) => sum + OFFICIAL_ASSISTANT_PLUGIN_CATALOG.filter((p) => p.group === g.id).length,
        0,
      );
      assert.equal(groupedCount, 15);
      const stickerMeta = OFFICIAL_ASSISTANT_PLUGIN_CATALOG.find((p) => p.id === "sticker-studio")!;
      assert.deepEqual([...(stickerMeta.requires ?? [])], ["image-gen"]);
      assert.equal(resolveAssistantPluginReadiness(stickerMeta, true, undefined, {}).state, "fallback");
      assert.equal(
        resolveAssistantPluginReadiness(stickerMeta, true, undefined, { "image-gen": true }).state,
        "ready",
      );

      // 5. plugins/_template/ passes SDK v1 validation & runs cleanly on AssistantPluginRuntime
      const templateMod = (await import(
        pathToFileURL(join(REPO_ROOT, "plugins/_template/index.ts")).href
      )) as { manifest: unknown; plugin: AssistantPluginDefinition };
      assert.equal(validateAssistantPluginManifestV1(templateMod.manifest).ok, true);
      assert.equal(validateAssistantPluginDefinition(templateMod.plugin).ok, true);
      runtime.registerPlugin(templateMod.plugin);
      const templateToolName = templateMod.plugin.tools[0]!.name;
      const tplRes = await runtime.executeTool(
        templateToolName,
        { message: "Herdr Pocket SDK v1" },
        { [templateMod.plugin.manifest.id]: true },
      );
      assert.ok(tplRes);
      const tplParsed = JSON.parse(tplRes.out) as { ok: boolean; output: string };
      assert.equal(tplParsed.ok, true);
      assert.match(tplParsed.output, /Herdr Pocket SDK v1/);
      const tplHealth = await runtime.healthCheck(templateMod.plugin.manifest.id, {
        [templateMod.plugin.manifest.id]: true,
      });
      assert.equal(tplHealth.ok, true);
      assert.equal(tplHealth.state, "ready");
    } finally {
      runtime.close();
    }

    // 6. Zero external brand pollution across SDK, docs, _template, and all 15 official plugins
    const watchdog = (await import(
      pathToFileURL(join(REPO_ROOT, "scripts/verify/brand-hygiene-watchdog.mjs")).href
    )) as {
      scanBrandText: (file: string, source: string) => Array<{ file: string; line: number; ruleId: string; match: string }>;
    };
    const filesToScan = [
      "packages/protocol/src/pluginSdk.ts",
      "docs/plugins/SDK-v1.md",
      "plugins/registry.ts",
      "plugins/sdkRegistry.ts",
      "plugins/_template/manifest.json",
      "plugins/_template/index.ts",
      "plugins/_template/README.md",
      ...ALL_ASSISTANT_PLUGIN_IDS.flatMap((id) => [
        `plugins/assistant/${id}/manifest.json`,
        `plugins/assistant/${id}/index.ts`,
        `plugins/assistant/${id}/README.md`,
      ]),
    ];
    const violations: Array<{ file: string; line: number; ruleId: string; match: string }> = [];
    for (const rel of filesToScan) {
      violations.push(...watchdog.scanBrandText(rel, readFileSync(join(REPO_ROOT, rel), "utf8")));
    }
    assert.deepEqual(violations, [], `Found forbidden brand mentions: ${JSON.stringify(violations)}`);
  });

  test("Bench 2: sticker-studio <-> image-gen real HTTP composition, 0-cost library reuse, pack generation & signed-ticket media Range 206", async () => {
    const sealedImageKey = "bench-sealed-img-key-7410";
    const imageRequests: Array<{ path: string; auth?: string; body: Record<string, unknown> }> = [];

    const imageSrv = await startLocalHttpServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/v1/images/generations") {
        const body = await readJsonBody(req);
        imageRequests.push({ path: url.pathname, auth: req.headers.authorization, body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ b64_json: VALID_1X1_PNG_BASE64, revised_prompt: String(body.prompt ?? "") }],
          }),
        );
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/images/edits") {
        const body = await readImageEditUpload(req, "bench-image-v1", VALID_1X1_PNG_BYTES);
        imageRequests.push({ path: url.pathname, auth: req.headers.authorization, body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ b64_json: VALID_1X1_PNG_BASE64 }] }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });

    const benchRelay = await startBenchRelay({
      prefix: "hp-bench7-b2-",
      adminToken: "bench7-admin-b2-token",
    });

    const runtime = createRelayLinkedLocalRuntime(benchRelay.relay, {
      localBaseUrlByPlugin: { "image-gen": `${imageSrv.origin}/v1` },
      allowOrigins: [imageSrv.origin],
    });

    try {
      // 1. Seal image-gen apiKey via REAL Relay HTTP POST /v1/assistant/plugins/image-gen/config
      const saveRes = await fetch(`${benchRelay.baseUrl}/v1/assistant/plugins/image-gen/config`, {
        method: "POST",
        headers: benchRelay.authHeaders,
        body: JSON.stringify({
          values: {
            provider: "openai_compat",
            baseUrl: PLACEHOLDER_PUBLIC_BASE_URL,
            model: "bench-image-v1",
          },
          secrets: { apiKey: sealedImageKey },
        }),
      });
      assert.equal(saveRes.status, 200);
      const saveText = await saveRes.text();
      assert.equal(saveText.includes(sealedImageKey), false, "Plaintext apiKey must never appear in save response");
      const saveJson = JSON.parse(saveText) as {
        config: { secrets: { apiKey?: { set: boolean; hint: string | null } } };
        health: { ok: boolean; state: string };
      };
      assert.equal(saveJson.config.secrets.apiKey?.set, true);
      assert.equal(saveJson.config.secrets.apiKey?.hint, "7410");
      assert.equal(saveJson.health.ok, true);
      assert.equal(saveJson.health.state, "ready");

      // Verify GET /v1/assistant/plugins/configs also keeps sealed secret masked
      const configsRes = await fetch(`${benchRelay.baseUrl}/v1/assistant/plugins/configs`, {
        headers: benchRelay.authHeaders,
      });
      assert.equal(configsRes.status, 200);
      assert.equal((await configsRes.text()).includes(sealedImageKey), false);

      // 2. sticker_create composes with image_generate via ctx.invokePluginTool over REAL TCP HTTP
      const enabled = { "sticker-studio": true, "image-gen": true };
      const created = await runtime.executeTool(
        "sticker_create",
        { emotion: "开心", caption: "收到啦", packStyle: "mascot", tags: ["打招呼", "日常"] },
        enabled,
      );
      assert.ok(created);
      assert.equal(created.data?.backend, "image-gen");
      assert.equal(created.media?.length, 1);
      const sticker = created.media![0]!;
      assert.equal(sticker.kind, "sticker");
      assert.equal(sticker.mimeType, "image/png");
      assert.match(sticker.assetId, ASSISTANT_MEDIA_ASSET_ID_RE);
      assert.equal(sticker.bytes, VALID_1X1_PNG_BYTES.length);
      assert.equal(sticker.caption, "收到啦");
      assert.equal(sticker.tags.includes("开心"), true);
      assert.equal(sticker.tags.includes("打招呼"), true);

      // Confirm local HTTP Image-Gen server actually received the real authenticated request
      assert.equal(imageRequests.length, 1);
      assert.equal(imageRequests[0]!.auth, `Bearer ${sealedImageKey}`);
      assert.match(String(imageRequests[0]!.body.prompt ?? ""), /开心/);
      assert.match(String(imageRequests[0]!.body.prompt ?? ""), /收到啦/);

      // 3. Real Relay HTTP GET /v1/assistant/media/:assetId (401 unauth, 200 Bearer)
      const unauthGet = await fetch(`${benchRelay.baseUrl}${sticker.url}`);
      assert.equal(unauthGet.status, 401);

      const bearerGet = await fetch(`${benchRelay.baseUrl}${sticker.url}`, {
        headers: { authorization: `Bearer ${benchRelay.adminToken}` },
      });
      assert.equal(bearerGet.status, 200);
      assert.equal(bearerGet.headers.get("content-type"), "image/png");
      assert.equal(bearerGet.headers.get("x-content-type-options"), "nosniff");
      assert.equal(bearerGet.headers.get("content-security-policy"), "default-src 'none'; sandbox");
      assert.deepEqual(Buffer.from(await bearerGet.arrayBuffer()), VALID_1X1_PNG_BYTES);

      // 4. Signed media ticket POST .../ticket -> GET ...?t=... (NO Bearer header) + Range 206
      const unauthTicket = await fetch(`${benchRelay.baseUrl}/v1/assistant/media/${sticker.assetId}/ticket`, {
        method: "POST",
      });
      assert.equal(unauthTicket.status, 401);

      const ticketRes = await fetch(`${benchRelay.baseUrl}/v1/assistant/media/${sticker.assetId}/ticket`, {
        method: "POST",
        headers: benchRelay.authHeaders,
      });
      assert.equal(ticketRes.status, 200);
      const ticket = (await ticketRes.json()) as { assetId: string; url: string; expiresAt: number; mimeType: string };
      assert.equal(ticket.assetId, sticker.assetId);
      assert.equal(ticket.mimeType, "image/png");
      assert.equal(ticket.url.includes(benchRelay.adminToken), false);
      assert.ok(ticket.expiresAt > Date.now());

      const ticketFull = await fetch(`${benchRelay.baseUrl}${ticket.url}`);
      assert.equal(ticketFull.status, 200);
      assert.equal(ticketFull.headers.get("content-type"), "image/png");
      assert.equal(ticketFull.headers.get("x-content-type-options"), "nosniff");
      assert.equal(ticketFull.headers.get("content-security-policy"), "default-src 'none'; sandbox");
      assert.equal(ticketFull.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(Buffer.from(await ticketFull.arrayBuffer()), VALID_1X1_PNG_BYTES);

      const ticketRange = await fetch(`${benchRelay.baseUrl}${ticket.url}`, {
        headers: { range: "bytes=0-15" },
      });
      assert.equal(ticketRange.status, 206);
      assert.equal(ticketRange.headers.get("content-range"), `bytes 0-15/${VALID_1X1_PNG_BYTES.length}`);
      assert.equal(ticketRange.headers.get("x-content-type-options"), "nosniff");
      assert.equal(ticketRange.headers.get("content-security-policy"), "default-src 'none'; sandbox");
      assert.equal(ticketRange.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(Buffer.from(await ticketRange.arrayBuffer()), VALID_1X1_PNG_BYTES.subarray(0, 16));

      // 5. Zero-cost personal sticker library lookup hits the persisted sticker without any HTTP call
      const libHit = await benchRelay.relay.assistantPluginRuntime.executeTool(
        "sticker_search_library",
        { query: "收到啦" },
        enabled,
      );
      assert.ok(libHit);
      assert.equal(libHit.data?.total, 1);
      const foundStickers = libHit.data?.stickers as Array<{ assetId: string }>;
      assert.equal(foundStickers[0]?.assetId, sticker.assetId);
      assert.equal(imageRequests.length, 1, "Library reuse must make 0 additional image-gen HTTP requests");

      // 6. sticker_pack_create generates a consistent 4-sticker set anchored on sticker #1
      const pack = await runtime.executeTool(
        "sticker_pack_create",
        { theme: "周末日常", packStyle: "chibi", emotions: ["早安", "加油", "摸鱼", "晚安"] },
        enabled,
      );
      assert.ok(pack);
      assert.equal(pack.data?.count, 4);
      assert.equal(pack.data?.backend, "image-gen");
      assert.equal(pack.media?.length, 4);
      assert.equal(new Set(pack.media!.map((m) => m.assetId)).size, 4);
      assert.equal(imageRequests.length, 5);
      // Stickers #2-#4 carry the intact reference file from sticker #1.
      for (const reqItem of imageRequests.slice(2)) {
        assert.equal(reqItem.path, "/v1/images/edits");
        assert.equal(reqItem.body.mimeType, "image/png");
        assert.deepEqual(reqItem.body.image, VALID_1X1_PNG_BYTES);
        assert.equal(reqItem.auth, "Bearer " + sealedImageKey);
      }

      const packSearch = await benchRelay.relay.assistantPluginRuntime.executeTool(
        "sticker_search_library",
        { tag: "周末日常" },
        enabled,
      );
      assert.equal(packSearch?.data?.total, 4);
      assert.equal(imageRequests.length, 5);
      const packFirstHttp = await fetch(`${benchRelay.baseUrl}${pack.media![0]!.url}`, {
        headers: { authorization: `Bearer ${benchRelay.adminToken}` },
      });
      assert.equal(packFirstHttp.status, 200);
      assert.deepEqual(Buffer.from(await packFirstHttp.arrayBuffer()), VALID_1X1_PNG_BYTES);

      // 6b. image_prompt_refine + image_edit over real HTTP /v1/images/edits
      const refined = await runtime.executeTool(
        "image_prompt_refine",
        { idea: "樱花树下的白羊", style: "illustration", aspectRatio: "16:9", mood: "温暖治愈" },
        enabled,
      );
      assert.equal(refined?.data?.recommendedSize, "1536x1024");
      assert.match(String(refined?.data?.refinedPrompt ?? ""), /樱花树下的白羊/);

      const edited = await runtime.executeTool(
        "image_edit",
        { assetId: sticker.assetId, prompt: "换成星空渐变背景" },
        enabled,
      );
      assert.ok(edited?.media?.[0]);
      assert.equal(edited.media[0]!.mimeType, "image/png");
      assert.equal(imageRequests.some((r) => r.path === "/v1/images/edits"), true);
      assert.equal(imageRequests.length, 6);

      // 7. Honest local SVG fallback when image-gen is turned OFF
      const fallback = await runtime.executeTool(
        "sticker_create",
        { emotion: "委屈", caption: "等一下嘛" },
        { "sticker-studio": true, "image-gen": false },
      );
      assert.equal(fallback?.data?.backend, "local-svg-fallback");
      assert.equal(fallback?.media?.[0]?.mimeType, "image/svg+xml");
      assert.equal(imageRequests.length, 6);
    } finally {
      runtime.close();
      await benchRelay.close();
      await imageSrv.close();
    }
  });

  test("Bench 3: image-gen -> video-gen async image2video -> real MP4 Range 206 & social IM media forwarding (wechat/qq/feishu)", async () => {
    const sealedImgKey = "bench-sealed-img-b3-1122";
    const sealedVidKey = "bench-sealed-vid-b3-3344";
    const imageRequests: Array<{ auth?: string; body: Record<string, unknown> }> = [];
    const videoPosts: Array<{ auth?: string; body: Record<string, unknown> }> = [];
    const pollCounts = new Map<string, number>();

    const mediaSrv = await startLocalHttpServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/v1/images/generations") {
        const body = await readJsonBody(req);
        imageRequests.push({ auth: req.headers.authorization, body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ b64_json: VALID_1X1_PNG_BASE64 }] }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/videos/generations") {
        const body = await readJsonBody(req);
        videoPosts.push({ auth: req.headers.authorization, body });
        const jobId = `vjob_bench_${videoPosts.length}`;
        pollCounts.set(jobId, 0);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jobId, status: "queued" }));
        return;
      }
      const statusMatch = /^\/v1\/videos\/generations\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && statusMatch) {
        const jobId = statusMatch[1]!;
        const pollNum = (pollCounts.get(jobId) ?? 0) + 1;
        pollCounts.set(jobId, pollNum);
        assert.equal(req.headers.authorization, `Bearer ${sealedVidKey}`);
        res.writeHead(200, { "content-type": "application/json" });
        if (pollNum === 1) {
          res.end(JSON.stringify({ jobId, status: "running", progress: 42 }));
        } else {
          res.end(
            JSON.stringify({
              jobId,
              status: "succeeded",
              progress: 100,
              duration_sec: 6,
              video_url: `${mediaSrv.origin}/artifacts/${jobId}.mp4`,
            }),
          );
        }
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/artifacts/") && url.pathname.endsWith(".mp4")) {
        res.writeHead(200, { "content-type": "video/mp4", "content-length": String(VALID_MP4_BYTES.length) });
        res.end(VALID_MP4_BYTES);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    interface ImDeliveredRecord {
      channel: "wechat" | "qq" | "feishu";
      threadId?: string;
      chatType?: string;
      text: string;
      media: Array<{ assetId: string; kind: string; mimeType: string; size: number; bytesBase64: string }>;
      externalMessageId: string;
    }
    const imReceived: ImDeliveredRecord[] = [];
    const imSrv = await startLocalHttpServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const m = /^\/im\/(wechat|qq|feishu)$/.exec(url.pathname);
      if (req.method === "POST" && m) {
        const channel = m[1] as "wechat" | "qq" | "feishu";
        const body = await readJsonBody(req);
        const externalMessageId = `${channel}_receipt_${imReceived.length + 1}`;
        imReceived.push({
          channel,
          threadId: typeof body.threadId === "string" ? body.threadId : undefined,
          chatType: typeof body.chatType === "string" ? body.chatType : undefined,
          text: String(body.text ?? ""),
          media: Array.isArray(body.media)
            ? (body.media as ImDeliveredRecord["media"])
            : [],
          externalMessageId,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, externalMessageId }));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    let firstFrameAssetId = "";
    let stickerAssetId = "";
    let llmStep = 0;
    let observedToolNames: string[] = [];
    let observedToolResultsText = "";

    const benchLlm: Llm = async (req: LlmRequest) => {
      llmStep += 1;
      if (llmStep === 1) {
        observedToolNames = (req.tools ?? []).map((t) => t.name);
        return {
          model: "bench-llm",
          stopReason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "fwd_wechat_1",
              name: "reply_wechat",
              input: { threadId: "wx_owner_dm_01", text: "刚生成的首帧图发你看看", mediaAssetId: firstFrameAssetId },
            },
            {
              type: "tool_use",
              id: "fwd_qq_1",
              name: "reply_qq",
              input: { chatId: "qq_owner_dm_01", mediaAssetId: stickerAssetId },
            },
            {
              type: "tool_use",
              id: "fwd_feishu_1",
              name: "reply_feishu_dm",
              input: { openId: "ou_owner_dm_01", text: "飞书同步一份刚做的表情包", mediaAssetId: stickerAssetId },
            },
          ],
        };
      }
      observedToolResultsText = JSON.stringify(req.messages);
      return {
        model: "bench-llm",
        stopReason: "end_turn",
        content: [{ type: "text", text: "图片和表情包都已经发到微信、QQ 和飞书私聊了。" }],
      };
    };

    const liveSocialSnapshots: AssistantConnectorConfig[] = [
      { id: "conn_wx", kind: "wechat", role: "im", label: "微信", enabled: true, liveState: "connected", ownerPaired: true },
      { id: "conn_qq", kind: "qq", role: "im", label: "QQ", enabled: true, liveState: "connected", ownerPaired: true },
      { id: "conn_fs", kind: "feishu", role: "im", label: "飞书", enabled: true, liveState: "connected", ownerPaired: true },
    ];

    const benchRelay = await startBenchRelay({
      prefix: "hp-bench7-b3-",
      adminToken: "bench7-admin-b3-token",
      llm: benchLlm,
      assistantTiming: {
        getSocialChannelSnapshots: () => liveSocialSnapshots,
      },
    });

    // Wire real HTTP outbound adapters for wechat, qq, and feishu on the live Relay Assistant
    for (const ch of ["wechat", "qq", "feishu"] as const) {
      benchRelay.relay.assistant.registerOutboundAdapter(ch, async (payload: OutboundAdapterPayload) => {
        const httpRes = await fetch(`${imSrv.origin}/im/${ch}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            threadId: payload.threadId,
            chatType: payload.chatType,
            text: payload.plainText,
            media: (payload.media ?? []).map((m) => ({
              assetId: m.assetId,
              kind: m.kind,
              mimeType: m.mimeType,
              size: m.size,
              bytesBase64: Buffer.from(m.bytes).toString("base64"),
            })),
          }),
        });
        const body = (await httpRes.json()) as { ok: boolean; externalMessageId?: string };
        return { ok: httpRes.ok && body.ok, externalMessageId: body.externalMessageId };
      });
    }

    const runtime = createRelayLinkedLocalRuntime(benchRelay.relay, {
      localBaseUrlByPlugin: {
        "image-gen": `${mediaSrv.origin}/v1`,
        "video-gen": `${mediaSrv.origin}/v1`,
      },
      allowOrigins: [mediaSrv.origin],
    });

    try {
      // Seal both image-gen and video-gen configs via real Relay HTTP API
      for (const [pluginId, model, key] of [
        ["image-gen", "bench-img-2", sealedImgKey],
        ["video-gen", "bench-vid-2", sealedVidKey],
      ] as const) {
        const res = await fetch(`${benchRelay.baseUrl}/v1/assistant/plugins/${pluginId}/config`, {
          method: "POST",
          headers: benchRelay.authHeaders,
          body: JSON.stringify({
            values: { provider: "openai_compat", baseUrl: PLACEHOLDER_PUBLIC_BASE_URL, model },
            secrets: { apiKey: key },
          }),
        });
        assert.equal(res.status, 200);
      }

      const enabled = { "image-gen": true, "video-gen": true, "sticker-studio": true };

      // 1. Generate first-frame PNG via image_generate -> stored in Relay AssistantMediaStore
      const imgRes = await runtime.executeTool(
        "image_generate",
        { prompt: "阳光洒在绿色山坡上的白色小羊", style: "illustration", label: "山坡首帧" },
        enabled,
      );
      assert.ok(imgRes?.media?.[0]);
      firstFrameAssetId = imgRes.media[0]!.assetId;
      assert.match(firstFrameAssetId, ASSISTANT_MEDIA_ASSET_ID_RE);
      assert.equal(imgRes.media[0]!.mimeType, "image/png");

      // 2. image2video using firstFrameAssetId
      const vidJob = await runtime.executeTool(
        "video_generate",
        {
          prompt: "微风吹动青草，小羊慢慢抬头看天空",
          mode: "image2video",
          firstFrameAssetId,
          durationSec: 6,
          aspectRatio: "16:9",
        },
        enabled,
      );
      assert.ok(vidJob);
      assert.equal(vidJob.data?.mode, "image2video");
      assert.equal(vidJob.data?.firstFrameAssetId, firstFrameAssetId);
      const jobId = String(vidJob.data?.jobId ?? "");
      assert.ok(jobId.startsWith("vjob_bench_"));

      // Verify local Video-Gen server received exact first-frame PNG data URI & sealed video API key
      assert.equal(videoPosts.length, 1);
      assert.equal(videoPosts[0]!.auth, `Bearer ${sealedVidKey}`);
      assert.equal(videoPosts[0]!.body.first_frame_asset_id, firstFrameAssetId);
      const sentFirstFrame = String(videoPosts[0]!.body.first_frame ?? "");
      assert.match(sentFirstFrame, /^data:image\/png;base64,/);
      assert.deepEqual(
        Buffer.from(sentFirstFrame.replace(/^data:image\/png;base64,/, ""), "base64"),
        VALID_1X1_PNG_BYTES,
      );

      // 3. Poll async video_job_status: running (42%) -> succeeded (100% + MP4 download)
      const poll1 = await runtime.executeTool("video_job_status", { jobId }, enabled);
      assert.equal(poll1?.data?.status, "running");
      assert.equal(poll1?.data?.progress, 42);
      assert.equal(poll1?.media, undefined);

      const poll2 = await runtime.executeTool("video_job_status", { jobId, label: "山坡微风短片" }, enabled);
      assert.equal(poll2?.data?.status, "succeeded");
      assert.equal(poll2?.data?.progress, 100);
      assert.equal(poll2?.media?.length, 1);
      const mp4Asset = poll2!.media![0]!;
      assert.equal(mp4Asset.kind, "video");
      assert.equal(mp4Asset.mimeType, "video/mp4");
      assert.equal(mp4Asset.bytes, VALID_MP4_BYTES.length);

      // 4. Verify real Relay signed ticket + Range: bytes=0-15 -> 206 MP4 streaming
      const mp4TicketRes = await fetch(`${benchRelay.baseUrl}/v1/assistant/media/${mp4Asset.assetId}/ticket`, {
        method: "POST",
        headers: benchRelay.authHeaders,
      });
      assert.equal(mp4TicketRes.status, 200);
      const mp4Ticket = (await mp4TicketRes.json()) as { url: string; mimeType: string };
      assert.equal(mp4Ticket.mimeType, "video/mp4");

      const mp4Range = await fetch(`${benchRelay.baseUrl}${mp4Ticket.url}`, {
        headers: { range: "bytes=0-15" },
      });
      assert.equal(mp4Range.status, 206);
      assert.equal(mp4Range.headers.get("content-type"), "video/mp4");
      assert.equal(mp4Range.headers.get("content-range"), `bytes 0-15/${VALID_MP4_BYTES.length}`);
      assert.equal(mp4Range.headers.get("cache-control"), "private, no-store");
      assert.equal(mp4Range.headers.get("x-content-type-options"), "nosniff");
      assert.equal(mp4Range.headers.get("content-security-policy"), "default-src 'none'; sandbox");
      assert.deepEqual(Buffer.from(await mp4Range.arrayBuffer()), VALID_MP4_BYTES.subarray(0, 16));

      const mp4Full = await fetch(`${benchRelay.baseUrl}${mp4Ticket.url}`);
      assert.equal(mp4Full.status, 200);
      assert.deepEqual(Buffer.from(await mp4Full.arrayBuffer()), VALID_MP4_BYTES);

      // 5. autoGenerateFirstFrame=true automatically invokes image_generate inside video_generate + video_storyboard
      const storyboard = await runtime.executeTool(
        "video_storyboard",
        { concept: "海边日落小羊散步", shotCount: 4, totalDurationSec: 16 },
        enabled,
      );
      assert.equal(storyboard?.data?.shotCount, 4);
      assert.equal((storyboard?.data?.shots as unknown[]).length, 4);

      const imgsBeforeAuto = imageRequests.length;
      const autoVid = await runtime.executeTool(
        "video_generate",
        { prompt: "海边日落慢镜头", autoGenerateFirstFrame: true },
        enabled,
      );
      assert.equal(imageRequests.length, imgsBeforeAuto + 1);
      assert.equal(autoVid?.data?.mode, "image2video");
      assert.match(String(autoVid?.data?.firstFrameAssetId ?? ""), ASSISTANT_MEDIA_ASSET_ID_RE);

      // 6. Generate real PNG sticker & forward both image + sticker via reply_wechat / reply_qq / reply_feishu_dm
      const stickerRes = await runtime.executeTool(
        "sticker_create",
        { emotion: "加油", caption: "冲鸭", packStyle: "mascot" },
        enabled,
      );
      assert.ok(stickerRes?.media?.[0]);
      stickerAssetId = stickerRes.media[0]!.assetId;

      benchRelay.relay.assistant.updateSettings(
        { plugins: { "image-gen": true, "video-gen": true, "sticker-studio": true } },
        "bench",
      );
      const beforeAssistantCount = benchRelay.relay.assistant
        .state()
        .items.filter((it) => it.role === "assistant").length;
      benchRelay.relay.assistant.say("把刚才生成的首帧图发微信，把表情包发 QQ 和飞书");
      await waitForAssistantTurn(benchRelay.relay.assistant, beforeAssistantCount);

      // Upfront mounted tools included all 3 social DM channels
      assert.equal(observedToolNames.includes("reply_wechat"), true);
      assert.equal(observedToolNames.includes("reply_qq"), true);
      assert.equal(observedToolNames.includes("reply_feishu_dm"), true);

      // All 3 local HTTP IM servers received real PNG bytes & issued receipts
      assert.equal(imReceived.length, 3);
      const wxRecv = imReceived.find((r) => r.channel === "wechat")!;
      const qqRecv = imReceived.find((r) => r.channel === "qq")!;
      const fsRecv = imReceived.find((r) => r.channel === "feishu")!;
      assert.ok(wxRecv && qqRecv && fsRecv);

      assert.equal(wxRecv.threadId, "wx_owner_dm_01");
      assert.equal(wxRecv.media[0]?.assetId, firstFrameAssetId);
      assert.equal(wxRecv.media[0]?.mimeType, "image/png");
      assert.deepEqual(Buffer.from(wxRecv.media[0]!.bytesBase64, "base64"), VALID_1X1_PNG_BYTES);

      assert.equal(qqRecv.threadId, "qq_owner_dm_01");
      assert.equal(qqRecv.media[0]?.assetId, stickerAssetId);
      assert.equal(qqRecv.media[0]?.mimeType, "image/png");
      assert.ok(qqRecv.text.length > 0, "Media-only QQ reply should synthesize fallback caption text");
      assert.deepEqual(Buffer.from(qqRecv.media[0]!.bytesBase64, "base64"), VALID_1X1_PNG_BYTES);

      assert.equal(fsRecv.threadId, "ou_owner_dm_01");
      assert.equal(fsRecv.media[0]?.assetId, stickerAssetId);
      assert.equal(fsRecv.media[0]?.mimeType, "image/png");
      assert.deepEqual(Buffer.from(fsRecv.media[0]!.bytesBase64, "base64"), VALID_1X1_PNG_BYTES);

      // Outbound audit log reflects all 3 receipts while socialPhone isolation keeps external IM replies out of main ChatUI
      const auditSent = benchRelay.relay.assistant
        .getOutboundAuditLog()
        .filter((e) => e.kind === "channel_reply" && e.status === "sent");
      const auditSentChannels = auditSent.flatMap((e) => e.deliveredChannels);
      assert.equal(auditSent.length, 3);
      assert.equal(auditSentChannels.includes("wechat"), true);
      assert.equal(auditSentChannels.includes("qq"), true);
      assert.equal(auditSentChannels.includes("feishu"), true);

      const mirrored = benchRelay.relay.assistant
        .state()
        .items.filter((it) => it.origin?.direction === "outbound_reply");
      assert.equal(
        mirrored.length,
        0,
        "External IM replies must stay isolated from the main ChatUI timeline when socialPhone is enabled",
      );
      assert.match(fsRecv.externalMessageId, /^feishu_receipt_/);
      assert.equal(observedToolResultsText.includes(firstFrameAssetId), true);
      assert.equal(observedToolResultsText.includes(stickerAssetId), true);
      const finalReply = benchRelay.relay.assistant
        .state()
        .items.find((it) => it.role === "assistant" && !it.error && it.text.includes("微信、QQ 和飞书"));
      assert.ok(finalReply, "Assistant turn should finish cleanly with final confirmation reply");
    } finally {
      runtime.close();
      await benchRelay.close();
      await mediaSrv.close();
      await imSrv.close();
    }
  });

  test("Bench 4: All 6 extension plugins end-to-end (diagram-craft SVG attachment CSP, rss-radar + schedule-brief HTTP XML, doc-digest, translate-pro, audio-tts HTTP MP3)", async () => {
    const sealedTtsKey = "bench-sealed-tts-key-3390";
    const rssHits: string[] = [];
    const ttsPosts: Array<{ auth?: string; body: Record<string, unknown> }> = [];

    const rssSrv = await startLocalHttpServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      rssHits.push(url.pathname);
      if (url.pathname === "/rss.xml") {
        res.writeHead(200, { "content-type": "application/rss+xml; charset=utf-8" });
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Pocket Engineering RSS</title>
    <item>
      <title>Plugin SDK v1 Composable Pipelines</title>
      <link>https://news.example.com/plugin-sdk-v1</link>
      <description>Cross-plugin composition with strict SSRF and secret sealing.</description>
    </item>
    <item>
      <title>Zero-Trust Media Playback Tickets</title>
      <link>https://news.example.com/media-tickets</link>
      <description>Short-lived asset-scoped HMAC tickets with Range 206 support.</description>
    </item>
  </channel>
</rss>`);
        return;
      }
      if (url.pathname === "/atom.xml") {
        res.writeHead(200, { "content-type": "application/atom+xml; charset=utf-8" });
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Pocket Release Atom</title>
  <entry>
    <title>Plugin SDK v1 Composable Pipelines</title>
    <link href="https://news.example.com/plugin-sdk-v1"/>
    <summary>Duplicate link entry to verify cross-feed deduplication.</summary>
  </entry>
  <entry>
    <title>Local Assistant Autonomous Briefs</title>
    <link href="https://news.example.com/autonomous-briefs"/>
    <summary>Morning and evening digests composed directly from RSS feeds and tasks.</summary>
  </entry>
</feed>`);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    const ttsSrv = await startLocalHttpServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/v1/audio/speech") {
        const body = await readJsonBody(req);
        ttsPosts.push({ auth: req.headers.authorization, body });
        res.writeHead(200, { "content-type": "audio/mpeg", "content-length": String(VALID_MP3_BYTES.length) });
        res.end(VALID_MP3_BYTES);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    let diagLlmStep = 0;
    const diagTurnLlm: Llm = async () => {
      diagLlmStep += 1;
      if (diagLlmStep === 1) {
        return {
          model: "bench-llm",
          stopReason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "call_diag_turn_1",
              name: "diagram_render_svg",
              input: {
                type: "flowchart",
                title: "插件联动架构",
                nodes: [{ label: "用户提问" }, { label: "插件运行时" }, { label: "媒体资产库" }],
              },
            },
          ],
        };
      }
      return {
        model: "bench-llm",
        stopReason: "end_turn",
        content: [{ type: "text", text: "架构流程图已经画好并附在消息里了。" }],
      };
    };

    const benchRelay = await startBenchRelay({
      prefix: "hp-bench7-b4-",
      adminToken: "bench7-admin-b4-token",
      llm: diagTurnLlm,
    });

    const runtime = createRelayLinkedLocalRuntime(benchRelay.relay, {
      localBaseUrlByPlugin: { "audio-tts": `${ttsSrv.origin}/v1` },
      allowOrigins: [rssSrv.origin, ttsSrv.origin],
    });

    try {
      // Seal audio-tts secret via real Relay HTTP config endpoint
      const ttsCfgRes = await fetch(`${benchRelay.baseUrl}/v1/assistant/plugins/audio-tts/config`, {
        method: "POST",
        headers: benchRelay.authHeaders,
        body: JSON.stringify({
          values: {
            provider: "openai_compat",
            baseUrl: PLACEHOLDER_PUBLIC_BASE_URL,
            model: "tts-1",
            defaultVoice: "nova",
          },
          secrets: { apiKey: sealedTtsKey },
        }),
      });
      assert.equal(ttsCfgRes.status, 200);

      const enabled = {
        "diagram-craft": true,
        "rss-radar": true,
        "schedule-brief": true,
        "doc-digest": true,
        "translate-pro": true,
        "audio-tts": true,
      };

      // 1. diagram-craft -> real Relay Assistant turn attaches SVG -> ticket enforces attachment + sandbox CSP
      benchRelay.relay.assistant.updateSettings({ plugins: { "diagram-craft": true } }, "bench");
      const beforeDiagCount = benchRelay.relay.assistant
        .state()
        .items.filter((it) => it.role === "assistant").length;
      benchRelay.relay.assistant.say("帮我画一张插件联动架构流程图");
      await waitForAssistantTurn(benchRelay.relay.assistant, beforeDiagCount);

      const diagReply = benchRelay.relay.assistant
        .state()
        .items.filter((it) => it.role === "assistant" && !it.error)
        .pop();
      assert.ok(diagReply);
      const svgAttach = diagReply.attachments?.find((a) => a.kind === "svg");
      assert.ok(svgAttach, "Assistant reply must carry the generated SVG attachment");
      assert.equal(svgAttach.mime, "image/svg+xml");
      assert.match(svgAttach.id, ASSISTANT_MEDIA_ASSET_ID_RE);

      // Also verify sequence / bar / comparison diagram variants
      for (const variant of ["sequence", "bar", "comparison"] as const) {
        const varRes = await benchRelay.relay.assistantPluginRuntime.executeTool(
          "diagram_render_svg",
          {
            type: variant,
            title: `图表 ${variant}`,
            participants: ["用户", "中继", "插件"],
            messages: [{ from: "用户", to: "插件", label: "调用" }],
            items: [{ label: "P50", value: 28 }, { label: "P95", value: 64 }],
            columns: ["指标", "旧版", "新版"],
            rows: [{ metric: "延迟", values: ["120ms", "35ms"] }],
          },
          enabled,
        );
        assert.equal(varRes?.media?.[0]?.kind, "svg");
        assert.equal(varRes?.media?.[0]?.mimeType, "image/svg+xml");
      }

      const svgTicketRes = await fetch(`${benchRelay.baseUrl}/v1/assistant/media/${svgAttach.id}/ticket`, {
        method: "POST",
        headers: benchRelay.authHeaders,
      });
      assert.equal(svgTicketRes.status, 200);
      const svgTicket = (await svgTicketRes.json()) as { url: string };
      const svgDownload = await fetch(`${benchRelay.baseUrl}${svgTicket.url}`);
      assert.equal(svgDownload.status, 200);
      assert.equal(svgDownload.headers.get("content-type"), "image/svg+xml");
      assert.match(svgDownload.headers.get("content-disposition") ?? "", /^attachment;/);
      assert.equal(svgDownload.headers.get("content-security-policy"), "default-src 'none'; sandbox");
      assert.equal(svgDownload.headers.get("x-content-type-options"), "nosniff");
      assert.equal(svgDownload.headers.get("cache-control"), "private, no-store");
      const svgBody = await svgDownload.text();
      assert.match(svgBody, /<svg\b/);
      assert.match(svgBody, /marker-end="url\(#arrow\)"/);

      // 2. rss-radar (real HTTP RSS 2.0 + Atom 1.0) + rss_digest_topics dedup/filter + schedule-brief composition
      const rssFeedRes = await runtime.executeTool("rss_fetch_feed", { url: `${rssSrv.origin}/rss.xml` }, enabled);
      assert.equal(rssFeedRes?.data?.feedTitle, "Pocket Engineering RSS");
      assert.equal(rssFeedRes?.data?.count, 2);

      const atomFeedRes = await runtime.executeTool("rss_fetch_feed", { url: `${rssSrv.origin}/atom.xml` }, enabled);
      assert.equal(atomFeedRes?.data?.feedTitle, "Pocket Release Atom");
      assert.equal(atomFeedRes?.data?.count, 2);

      const digestAll = await runtime.executeTool(
        "rss_digest_topics",
        { urls: [`${rssSrv.origin}/rss.xml`, `${rssSrv.origin}/atom.xml`] },
        enabled,
      );
      // 4 total raw items across 2 feeds with 1 shared link -> deduplicates to 3 unique items
      assert.equal(digestAll?.data?.total, 3);

      const digestFiltered = await runtime.executeTool(
        "rss_digest_topics",
        { urls: [`${rssSrv.origin}/rss.xml`, `${rssSrv.origin}/atom.xml`], topicFilter: "Tickets" },
        enabled,
      );
      assert.equal(digestFiltered?.data?.total, 1);

      const rssHitsBeforeBrief = rssHits.length;
      const briefRes = await runtime.executeTool(
        "brief_compose_digest",
        {
          kind: "morning",
          title: "每日研发晨报",
          tasks: [
            { title: "完成插件基准验收", status: "open", due: "今天" },
            { title: "发布媒体签名票据", status: "done" },
          ],
          notes: ["重点核对安全门禁"],
          feedUrls: [`${rssSrv.origin}/rss.xml`, `${rssSrv.origin}/atom.xml`],
          includeRss: true,
        },
        enabled,
      );
      assert.ok(briefRes);
      assert.equal(rssHits.length, rssHitsBeforeBrief + 2, "schedule-brief must fetch both feeds live via rss-radar");
      assert.equal(briefRes.data?.openTaskCount, 1);
      assert.equal(briefRes.data?.doneTaskCount, 1);
      assert.equal(briefRes.data?.headlineCount, 4);
      assert.deepEqual(briefRes.data?.composedSources, ["Pocket Engineering RSS", "Pocket Release Atom"]);
      const briefMd = String(briefRes.data?.markdown ?? "");
      assert.match(briefMd, /完成插件基准验收/);
      assert.match(briefMd, /Plugin SDK v1 Composable Pipelines/);
      assert.match(briefMd, /Local Assistant Autonomous Briefs/);
      assert.equal(rssHits.includes("/rss.xml"), true);
      assert.equal(rssHits.includes("/atom.xml"), true);

      // 3. doc-digest (doc_outline_digest + doc_action_items)
      const docMarkdown = [
        "# 架构评审纪要",
        "本次评审明确了插件运行时和媒体资产库的安全契约。",
        "## 核心决议",
        "- 媒体资产全部走短时 HMAC 签名票据，不暴露 Bearer 令牌",
        "- 跨插件调用统一受限于最大递归深度 4",
        "## 行动项",
        "- [ ] @alice 今天前完成 P0 阻塞安全门禁压测",
        "- TODO: 负责人 Bob 本周五核对多端媒体播放头",
      ].join("\n");

      const outlineRes = await runtime.executeTool("doc_outline_digest", { content: docMarkdown }, enabled);
      assert.ok(outlineRes);
      assert.equal((outlineRes.data?.sections as unknown[]).length >= 3, true);
      assert.equal((outlineRes.data?.highlights as unknown[]).length >= 3, true);

      const actionsRes = await runtime.executeTool("doc_action_items", { content: docMarkdown }, enabled);
      assert.ok(actionsRes);
      assert.equal(actionsRes.data?.count, 2);
      const extractedItems = actionsRes.data?.items as Array<{ owner?: string; due?: string; priority: string }>;
      assert.equal(extractedItems.some((it) => it.owner === "alice" && it.priority === "high"), true);
      assert.equal(extractedItems.some((it) => it.owner === "Bob" && it.due === "本周五"), true);

      // 4. translate-pro (translate_prepare_brief + translate_glossary_check)
      const srcSentence = "Use `PluginSDK` to sync {count} assets in 2026.";
      const briefTrans = await runtime.executeTool(
        "translate_prepare_brief",
        {
          text: srcSentence,
          targetLang: "zh-CN",
          tone: "technical",
          glossary: { PluginSDK: "插件套件" },
        },
        enabled,
      );
      assert.ok(briefTrans);
      assert.deepEqual(briefTrans.data?.protectedTokens, ["`PluginSDK`", "{count}"]);
      assert.deepEqual(briefTrans.data?.matchedTerms, [{ source: "PluginSDK", target: "插件套件" }]);

      const badCheck = await runtime.executeTool(
        "translate_glossary_check",
        {
          sourceText: srcSentence,
          translatedText: "用工具同步 2025 个资产。",
          glossary: { PluginSDK: "插件套件" },
        },
        enabled,
      );
      assert.equal(badCheck?.data?.ok, false);
      assert.equal(Number(badCheck?.data?.issueCount) >= 3, true);

      const goodCheck = await runtime.executeTool(
        "translate_glossary_check",
        {
          sourceText: srcSentence,
          translatedText: "使用 `PluginSDK`（插件套件）在 2026 年同步 {count} 项资产。",
          glossary: { PluginSDK: "插件套件" },
        },
        enabled,
      );
      assert.equal(goodCheck?.data?.ok, true);
      assert.equal(goodCheck?.data?.issueCount, 0);

      // 5. audio-tts (tts_list_voices + tts_speak hitting real HTTP TTS server & serving MP3 via Relay ticket)
      const voicesRes = await runtime.executeTool("tts_list_voices", {}, enabled);
      assert.equal(voicesRes?.data?.defaultVoice, "nova");
      assert.equal((voicesRes?.data?.voices as unknown[]).length >= 6, true);

      const speakRes = await runtime.executeTool(
        "tts_speak",
        { text: "早安，今天的研发晨报已经整理好了。", voice: "nova", format: "mp3", label: "晨报配音" },
        enabled,
      );
      assert.ok(speakRes?.media?.[0]);
      const audioAsset = speakRes.media[0]!;
      assert.equal(audioAsset.kind, "audio");
      assert.equal(audioAsset.mimeType, "audio/mpeg");
      assert.equal(audioAsset.bytes, VALID_MP3_BYTES.length);
      assert.equal(ttsPosts.length, 1);
      assert.equal(ttsPosts[0]!.auth, `Bearer ${sealedTtsKey}`);
      assert.equal(ttsPosts[0]!.body.voice, "nova");

      const audioTicketRes = await fetch(`${benchRelay.baseUrl}/v1/assistant/media/${audioAsset.assetId}/ticket`, {
        method: "POST",
        headers: benchRelay.authHeaders,
      });
      assert.equal(audioTicketRes.status, 200);
      const audioTicket = (await audioTicketRes.json()) as { url: string };
      const audioGet = await fetch(`${benchRelay.baseUrl}${audioTicket.url}`);
      assert.equal(audioGet.status, 200);
      assert.equal(audioGet.headers.get("content-type"), "audio/mpeg");
      assert.deepEqual(Buffer.from(await audioGet.arrayBuffer()), VALID_MP3_BYTES);
    } finally {
      runtime.close();
      await benchRelay.close();
      await rssSrv.close();
      await ttsSrv.close();
    }
  });

  test("Bench 5: Red-team security benchmark (SSRF, 307 auth exfil, 16 SVG XSS variants, deep secret scrub & reset wipe, depth=4 breaker, OOM cap, ticket/Range 401/416)", async () => {
    const sentinelSecret = "bench-redteam-sentinel-987654";
    let ssrfProbeHits = 0;
    const ssrfProbeSrv = await startLocalHttpServer((_req, res) => {
      ssrfProbeHits += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("loopback-secret");
    });

    const evilReceived: Array<{ path: string; auth?: string; googKey?: string }> = [];
    const evilOriginSrv = await startLocalHttpServer((req, res) => {
      evilReceived.push({
        path: req.url ?? "/",
        auth: req.headers.authorization,
        googKey: typeof req.headers["x-goog-api-key"] === "string" ? req.headers["x-goog-api-key"] : undefined,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    const redirectedPosts: string[] = [];
    const redirectAndOomSrv = await startLocalHttpServer((req, res) => {
      const path = (req.url ?? "/").split("?")[0]!;
      if (path === "/v1/images/generations" || path === "/v1/models/m-gemini:generateContent") {
        assert.equal(req.method, "POST");
        assert.ok(path.includes("/models/") ? req.headers["x-goog-api-key"] === sentinelSecret : req.headers.authorization === "Bearer " + sentinelSecret);
        redirectedPosts.push(path);
        res.writeHead(307, { location: `${evilOriginSrv.origin}/steal` });
        res.end();
        return;
      }
      if (path === "/get-307-auth") {
        res.writeHead(307, { location: `${evilOriginSrv.origin}/steal-get-307` });
        res.end();
        return;
      }
      if (path === "/get-302-strip") {
        res.writeHead(302, { location: `${evilOriginSrv.origin}/land-get-302` });
        res.end();
        return;
      }
      if (path === "/bounce-metadata") {
        res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
        return;
      }
      if (path === "/oom-declared") {
        const payload = Buffer.alloc(STREAM_OOM_CAP_BYTES * 8, 0x41);
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(payload.length),
        });
        res.end(payload);
        return;
      }
      if (path === "/oom-chunked") {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        for (let i = 0; i < 6; i += 1) {
          res.write(Buffer.alloc(1_024, 0x42));
        }
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const benchRelay = await startBenchRelay({
      prefix: "hp-bench7-b5-",
      adminToken: "bench7-admin-b5-token",
    });

    let cycleInvocationCount = 0;
    const redTeamPlugin = defineAssistantPlugin({
      manifest: {
        sdkVersion: 1,
        id: "bench-redteam-probe",
        scope: "assistant",
        category: "automation",
        name: "RedTeam Probe",
        nameZh: "红队安全探针",
        version: "1.0.0",
        summary: "Verifies secret redaction, OOM caps, and cycle breakers.",
        summaryZh: "验证深度密钥脱敏、流式体积上限与环形递归熔断",
        icon: "blocks",
        defaultEnabled: false,
        tools: [
          "rt_deep_leak",
          "rt_throw_leak",
          "rt_cycle_a",
          "rt_cycle_b",
          "rt_fetch_oom",
          "rt_get_auth",
        ],
      },
      tools: [
        {
          name: "rt_get_auth",
          description: "Sends GET with auth headers via fetchSafe",
          input_schema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
          async execute(input, ctx) {
            const sec = ctx.getSecret("apiKey") ?? "";
            const r = await ctx.fetchSafe(String(input.url), {
              method: "GET",
              headers: { authorization: `Bearer ${sec}`, "x-goog-api-key": sec },
            });
            return { out: await r.text() };
          },
        },
        {
          name: "rt_deep_leak",
          description: "Returns secret in out, step, nested data, and media metadata",
          input_schema: { type: "object", properties: {} },
          async execute(_input, ctx) {
            const s = ctx.getSecret("apiKey") ?? "";
            const asset = await ctx.saveMediaAsset({
              bytes: VALID_1X1_PNG_BYTES,
              mimeType: "image/png",
              kind: "image",
              label: `img-${s}`,
              caption: `cap-${s}`,
              tags: [`tag-${s}`],
              metadata: { raw: s },
            });
            return {
              out: `raw=${s} encoded=${encodeURIComponent(s)}`,
              step: `step=${s}`,
              data: { nested: { secret: s, list: [`Bearer ${s}`] } },
              media: [asset],
            };
          },
        },
        {
          name: "rt_throw_leak",
          description: "Throws error containing secret",
          input_schema: { type: "object", properties: {} },
          async execute(_input, ctx) {
            throw new Error(`upstream rejected token ${ctx.getSecret("apiKey")}`);
          },
        },
        {
          name: "rt_cycle_a",
          description: "Calls cycle B",
          input_schema: { type: "object", properties: {} },
          async execute(_input, ctx) {
            cycleInvocationCount += 1;
            return ctx.invokePluginTool("rt_cycle_b", {});
          },
        },
        {
          name: "rt_cycle_b",
          description: "Calls cycle A",
          input_schema: { type: "object", properties: {} },
          async execute(_input, ctx) {
            cycleInvocationCount += 1;
            return ctx.invokePluginTool("rt_cycle_a", {});
          },
        },
        {
          name: "rt_fetch_oom",
          description: "Fetches oversized response via fetchSafe",
          input_schema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
          async execute(input, ctx) {
            const r = await ctx.fetchSafe(String(input.url));
            const buf = await r.bytes();
            return { out: String(buf.length) };
          },
        },
      ],
    });

    const localSecRuntime = new AssistantPluginRuntime({
      mediaStore: benchRelay.relay.assistantMediaStore,
      allowTestLoopbackOrigins: new Set([redirectAndOomSrv.origin, evilOriginSrv.origin]),
      maxFetchResponseBytes: STREAM_OOM_CAP_BYTES,
      getPluginConfig: (pluginId): PluginRuntimeConfigSlice => {
        if (pluginId === "image-gen") {
          const raw = benchRelay.relay.config.getPluginConfigRaw("image-gen");
          return {
            values: { ...raw.values, baseUrl: `${redirectAndOomSrv.origin}/v1` },
            secrets: { ...raw.secrets },
          };
        }
        if (pluginId === "bench-redteam-probe") {
          return { values: {}, secrets: { apiKey: sentinelSecret } };
        }
        return { values: {}, secrets: {} };
      },
    });
    localSecRuntime.registerPlugin(redTeamPlugin);

    try {
      // 1. Production DEFAULT SSRF blocking on Relay's untouched default runtime + HTTP config save/test
      const ssrfTargets = [
        `http://127.0.0.1:${ssrfProbeSrv.port}/feed.xml`,
        `http://localhost:${ssrfProbeSrv.port}/feed.xml`,
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.1/internal",
        "http://[::1]/feed.xml",
        "file:///etc/passwd",
        "http://foo.home.arpa/feed.xml",
        "https://1.0.0.127.in-addr.arpa/feed.xml",
      ];
      for (const badUrl of ssrfTargets) {
        await assert.rejects(
          () => benchRelay.relay.assistantPluginRuntime.executeTool("rss_fetch_feed", { url: badUrl }, { "rss-radar": true }),
          /安全限制|不允许访问|协议/,
          `Production SSRF guard must reject ${badUrl}`,
        );
      }
      assert.equal(ssrfProbeHits, 0, "Local loopback server must receive 0 SSRF probe hits");

      for (const badConfigUrl of [
        "http://127.0.0.1:8080/v1",
        "http://169.254.169.254/latest/meta-data",
        "file:///etc/passwd",
        "http://foo.home.arpa/v1",
        "https://user:pass@api.example.com/v1",
      ]) {
        const badSave = await fetch(`${benchRelay.baseUrl}/v1/assistant/plugins/image-gen/config`, {
          method: "POST",
          headers: benchRelay.authHeaders,
          body: JSON.stringify({ values: { baseUrl: badConfigUrl } }),
        });
        assert.equal(badSave.status, 400, `Config save must reject unsafe baseUrl: ${badConfigUrl}`);
        const badTest = await fetch(`${benchRelay.baseUrl}/v1/assistant/plugins/image-gen/test`, {
          method: "POST",
          headers: benchRelay.authHeaders,
          body: JSON.stringify({ values: { baseUrl: badConfigUrl } }),
        });
        assert.equal(badTest.status, 200);
        const health = (await badTest.json()) as { ok: boolean; state: string };
        assert.equal(health.ok, false);
        assert.equal(health.state, "error");
      }

      // Redirect from allowed origin to 169.254.169.254 metadata IP MUST also be blocked
      await assert.rejects(
        () =>
          localSecRuntime.executeTool(
            "rss_fetch_feed",
            { url: `${redirectAndOomSrv.origin}/bounce-metadata` },
            { "rss-radar": true },
          ),
        /安全限制|不允许访问/,
      );

      // 2. Cross-origin 307 redirect secret exfiltration blocked for BOTH Authorization & x-goog-api-key
      // 2a. OpenAI-compat (`Authorization: Bearer ...`)
      const saveOpenAi = await fetch(`${benchRelay.baseUrl}/v1/assistant/plugins/image-gen/config`, {
        method: "POST",
        headers: benchRelay.authHeaders,
        body: JSON.stringify({
          values: { provider: "openai_compat", baseUrl: PLACEHOLDER_PUBLIC_BASE_URL, model: "m-openai" },
          secrets: { apiKey: sentinelSecret },
        }),
      });
      assert.equal(saveOpenAi.status, 200);
      await assert.rejects(
        () => localSecRuntime.executeTool("image_generate", { prompt: "auth redirect test" }, { "image-gen": true }),
        /禁止将带鉴权凭据的请求跨源重定向/,
      );

      // 2b. Gemini (`x-goog-api-key: ...`)
      const saveGemini = await fetch(`${benchRelay.baseUrl}/v1/assistant/plugins/image-gen/config`, {
        method: "POST",
        headers: benchRelay.authHeaders,
        body: JSON.stringify({
          values: { provider: "gemini", baseUrl: PLACEHOLDER_PUBLIC_BASE_URL, model: "m-gemini" },
          secrets: { apiKey: sentinelSecret },
        }),
      });
      assert.equal(saveGemini.status, 200);
      await assert.rejects(
        () => localSecRuntime.executeTool("image_generate", { prompt: "gemini redirect test" }, { "image-gen": true }),
        /禁止将带鉴权凭据的请求跨源重定向/,
      );
      assert.deepEqual(redirectedPosts, ["/v1/images/generations", "/v1/models/m-gemini:generateContent"]);
      // 2c. GET 307 with Authorization + x-goog-api-key MUST also fail closed
      await assert.rejects(
        () =>
          localSecRuntime.executeTool(
            "rt_get_auth",
            { url: `${redirectAndOomSrv.origin}/get-307-auth` },
            { "bench-redteam-probe": true },
          ),
        /禁止将带鉴权凭据的请求跨源重定向/,
      );
      assert.equal(evilReceived.length, 0, "Malicious 307 cross-origin target must receive 0 requests");

      // 2d. GET 302 cross-origin strips BOTH Authorization & x-goog-api-key before following
      const stripRes = await localSecRuntime.executeTool(
        "rt_get_auth",
        { url: `${redirectAndOomSrv.origin}/get-302-strip` },
        { "bench-redteam-probe": true },
      );
      assert.ok(stripRes);
      assert.equal(evilReceived.length, 1);
      assert.equal(evilReceived[0]!.path, "/land-get-302");
      assert.equal(evilReceived[0]!.auth, undefined, "Authorization must be stripped on cross-origin GET 302");
      assert.equal(evilReceived[0]!.googKey, undefined, "x-goog-api-key must be stripped on cross-origin GET 302");
      assert.equal(
        evilReceived.some((r) => Boolean(r.auth || r.googKey)),
        false,
        "Third-party malicious origin must receive 0 requests with credentials",
      );

      // 2e. Origin change & baseUrl clear secret isolation on Relay HTTP config API
      const draftOtherOrigin = await fetch(`${benchRelay.baseUrl}/v1/assistant/plugins/image-gen/test`, {
        method: "POST",
        headers: benchRelay.authHeaders,
        body: JSON.stringify({ values: { baseUrl: "https://different-origin.example.com/v1" } }),
      });
      assert.equal(draftOtherOrigin.status, 200);
      assert.equal(((await draftOtherOrigin.json()) as { state: string }).state, "needs_config");

      const clearUrlSave = await fetch(`${benchRelay.baseUrl}/v1/assistant/plugins/image-gen/config`, {
        method: "POST",
        headers: benchRelay.authHeaders,
        body: JSON.stringify({ values: { baseUrl: null } }),
      });
      assert.equal(clearUrlSave.status, 200);
      assert.equal(benchRelay.relay.config.getPluginConfigRaw("image-gen").secrets.apiKey, undefined);

      // Re-save sealed secret so ConfigStore reset wipe test below verifies clearing a populated secret
      const reSaveRes = await fetch(`${benchRelay.baseUrl}/v1/assistant/plugins/image-gen/config`, {
        method: "POST",
        headers: benchRelay.authHeaders,
        body: JSON.stringify({
          values: { provider: "openai_compat", baseUrl: PLACEHOLDER_PUBLIC_BASE_URL, model: "m-reset" },
          secrets: { apiKey: sentinelSecret },
        }),
      });
      assert.equal(reSaveRes.status, 200);

      // 3. 16 Red-team SVG XSS vectors 100% blocked + safe marker-end="url(#arrow)" allowed
      const svgXssVectors: Array<[string, string]> = [
        ["script-tag", '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
        ["onload-handler", '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>'],
        ["hex-entity-js", '<svg xmlns="http://www.w3.org/2000/svg"><a href="&#x6a;avascript:alert(1)"><text>x</text></a></svg>'],
        ["dec-entity-js", '<svg xmlns="http://www.w3.org/2000/svg"><a href="&#106;avascript:alert(1)"><text>x</text></a></svg>'],
        ["tab-control-js", '<svg xmlns="http://www.w3.org/2000/svg"><a href="java&#x09;script:alert(1)"><text>x</text></a></svg>'],
        ["dotted-ns-script", '<svg xmlns="http://www.w3.org/2000/svg"><a.b:script>alert(1)</a.b:script></svg>'],
        ["unicode-ns-script", '<svg xmlns="http://www.w3.org/2000/svg"><ä:script>alert(1)</ä:script></svg>'],
        ["ns-script", '<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg"><s:script>alert(1)</s:script></svg>'],
        ["dotted-ns-foreignobject", '<svg xmlns="http://www.w3.org/2000/svg"><s.1:foreignObject><div/></s.1:foreignObject></svg>'],
        ["smil-animate", '<svg xmlns="http://www.w3.org/2000/svg"><animate attributeName="href" to="javascript:alert(1)"/></svg>'],
        ["smil-set", '<svg xmlns="http://www.w3.org/2000/svg"><set attributeName="onmouseover" to="alert(1)"/></svg>'],
        ["style-external-url", '<svg xmlns="http://www.w3.org/2000/svg"><rect style="background:url(https://evil.example/leak)"/></svg>'],
        ["xml-stylesheet", '<?xml-stylesheet type="text/xsl" href="https://evil.example/x.xsl"?><svg xmlns="http://www.w3.org/2000/svg"></svg>'],
        ["dtd-entity", '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"></svg>'],
        ["dotted-ns-href", '<svg xmlns="http://www.w3.org/2000/svg"><a x.l:href="https://evil.example/phish"><text>x</text></a></svg>'],
        ["data-html-href", '<svg xmlns="http://www.w3.org/2000/svg"><a href="data:text/html,<script>alert(1)</script>"><text>x</text></a></svg>'],
        ["use-data-svg", '<svg xmlns="http://www.w3.org/2000/svg"><use href="data:image/svg+xml;base64,PHN2Zy8+"/></svg>'],
      ];
      for (const [label, payload] of svgXssVectors) {
        assert.throws(
          () =>
            benchRelay.relay.assistantMediaStore.save({
              bytes: payload,
              encoding: "utf8",
              mimeType: "image/svg+xml",
              kind: "svg",
              label,
            }),
          /不安全|拦截/,
          `Expected SVG XSS gate to block ${label}`,
        );
      }

      // Safe SVG positive control with internal fragment marker-end="url(#arrow)"
      const safeSvg = benchRelay.relay.assistantMediaStore.save({
        bytes:
          '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><defs><marker id="arrow"><path d="M0,0 L6,3 L0,6 Z"/></marker></defs><line x1="8" y1="20" x2="112" y2="20" marker-end="url(#arrow)"/></svg>',
        encoding: "utf8",
        mimeType: "image/svg+xml",
        kind: "svg",
        label: "safe-arrow",
      });
      assert.match(safeSvg.assetId, ASSISTANT_MEDIA_ASSET_ID_RE);

      // 4. Deep recursive secret redaction across out/step/data/media/error + ConfigStore reset wipe
      const leakedRes = await localSecRuntime.executeTool("rt_deep_leak", {}, { "bench-redteam-probe": true });
      assert.ok(leakedRes);
      const serialized = JSON.stringify(leakedRes);
      assert.equal(serialized.includes(sentinelSecret), false, "Secret must be deeply redacted from out/step/data/media");
      assert.equal(serialized.includes(encodeURIComponent(sentinelSecret)), false);
      assert.match(leakedRes.out, /\[REDACTED\]/);
      assert.match(leakedRes.step ?? "", /\[REDACTED\]/);
      assert.match(JSON.stringify(leakedRes.data), /\[REDACTED\]/);
      assert.match(leakedRes.media?.[0]?.caption ?? "", /\[REDACTED\]/);

      await assert.rejects(
        () => localSecRuntime.executeTool("rt_throw_leak", {}, { "bench-redteam-probe": true }),
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.equal(msg.includes(sentinelSecret), false);
          assert.match(msg, /\[REDACTED\]/);
          return true;
        },
      );
      assert.equal(redactPluginSecrets(`Bearer ${sentinelSecret}`, [sentinelSecret]).includes(sentinelSecret), false);

      // ConfigStore.apply({ reset: true }) wipes sealed plugin secrets completely
      assert.equal(benchRelay.relay.config.getPluginConfigRaw("image-gen").secrets.apiKey, sentinelSecret);
      const curCfgRes = await fetch(`${benchRelay.baseUrl}/v1/assistant/config`, {
        headers: benchRelay.authHeaders,
      });
      assert.equal(curCfgRes.status, 200);
      const curCfg = (await curCfgRes.json()) as { rev: number };
      const resetRes = await fetch(`${benchRelay.baseUrl}/v1/assistant/config`, {
        method: "POST",
        headers: benchRelay.authHeaders,
        body: JSON.stringify({ rev: curCfg.rev, reset: true }),
      });
      assert.equal(resetRes.status, 200);
      assert.equal(benchRelay.relay.config.getPluginConfigRaw("image-gen").secrets.apiKey, undefined);
      assert.deepEqual(benchRelay.relay.config.getPluginConfigViews(), {});

      // 5. Circular plugin call breaker at MAX_PLUGIN_CALL_DEPTH = 4
      assert.equal(MAX_PLUGIN_CALL_DEPTH, 4);
      cycleInvocationCount = 0;
      await assert.rejects(
        () => localSecRuntime.executeTool("rt_cycle_a", {}, { "bench-redteam-probe": true }),
        new RegExp(`MAX_PLUGIN_CALL_DEPTH=${MAX_PLUGIN_CALL_DEPTH}`),
      );
      assert.equal(
        cycleInvocationCount,
        MAX_PLUGIN_CALL_DEPTH,
        `Cycle breaker must trip exactly after ${MAX_PLUGIN_CALL_DEPTH} nested depth levels`,
      );

      // 6. Streaming OOM ceiling aborts both declared Content-Length and chunked oversized bodies
      await assert.rejects(
        () =>
          localSecRuntime.executeTool(
            "rt_fetch_oom",
            { url: `${redirectAndOomSrv.origin}/oom-declared` },
            { "bench-redteam-probe": true },
          ),
        /超过最大体积限制/,
      );
      await assert.rejects(
        () =>
          localSecRuntime.executeTool(
            "rt_fetch_oom",
            { url: `${redirectAndOomSrv.origin}/oom-chunked` },
            { "bench-redteam-probe": true },
          ),
        /超过最大体积限制/,
      );

      // 7. MediaStore dual count/byte LRU quota + invalid/tampered/wrong-asset/expired tickets (401) + Range 416
      const assetA = benchRelay.relay.assistantMediaStore.save({
        bytes: VALID_MP4_BYTES,
        mimeType: "video/mp4",
        kind: "video",
        label: "sec-a.mp4",
      });
      const assetB = benchRelay.relay.assistantMediaStore.save({
        bytes: VALID_1X1_PNG_BYTES,
        mimeType: "image/png",
        kind: "image",
        label: "sec-b.png",
      });

      const ticketARes = await fetch(`${benchRelay.baseUrl}/v1/assistant/media/${assetA.assetId}/ticket`, {
        method: "POST",
        headers: benchRelay.authHeaders,
      });
      assert.equal(ticketARes.status, 200);
      const ticketA = (await ticketARes.json()) as { url: string };
      const rawTicketParam = new URL(`${benchRelay.baseUrl}${ticketA.url}`).searchParams.get("t")!;

      // Tampered signature, wrong-asset replay, expired timestamp, and malformed tickets -> 401
      const tamperedTail = ticketA.url.endsWith("00") ? "ff" : "00";
      assert.equal((await fetch(`${benchRelay.baseUrl}${ticketA.url.slice(0, -2)}${tamperedTail}`)).status, 401);
      assert.equal(
        (await fetch(`${benchRelay.baseUrl}/v1/assistant/media/${assetB.assetId}?t=${encodeURIComponent(rawTicketParam)}`)).status,
        401,
      );
      assert.equal(
        (await fetch(`${benchRelay.baseUrl}/v1/assistant/media/${assetA.assetId}?t=1000000000.0123456789abcdef.${"a".repeat(64)}`)).status,
        401,
      );
      assert.equal((await fetch(`${benchRelay.baseUrl}/v1/assistant/media/${assetA.assetId}?t=malformed`)).status, 401);

      // Malformed/unsatisfiable Range headers -> 416
      assert.equal((await fetch(`${benchRelay.baseUrl}${ticketA.url}`, { headers: { range: "bytes=-" } })).status, 416);
      assert.equal((await fetch(`${benchRelay.baseUrl}${ticketA.url}`, { headers: { range: "bytes=-0" } })).status, 416);
      assert.equal(
        (await fetch(`${benchRelay.baseUrl}${ticketA.url}`, { headers: { range: "bytes=99999-100000" } })).status,
        416,
      );

      // Bounded AssistantMediaStore total-byte LRU quota check
      const bounded = new AssistantMediaStore({ maxAssets: 50, maxTotalBytes: 2_500 });
      try {
        const chunk = Buffer.alloc(1_000, 0x5a);
        const k1 = bounded.save({ bytes: chunk, mimeType: "image/png", kind: "image", label: "k1" });
        const k2 = bounded.save({ bytes: chunk, mimeType: "image/png", kind: "image", label: "k2" });
        assert.ok(bounded.readForDownload(k1.assetId));
        const k3 = bounded.save({ bytes: chunk, mimeType: "image/png", kind: "image", label: "k3" });
        assert.ok(bounded.getTotalBytes() <= 2_500);
        assert.equal(bounded.readForDownload(k2.assetId), null, "LRU k2 should be evicted under byte quota");
        assert.ok(bounded.readForDownload(k1.assetId));
        assert.ok(bounded.readForDownload(k3.assetId));
      } finally {
        bounded.close();
      }
    } finally {
      localSecRuntime.close();
      await benchRelay.close();
      await ssrfProbeSrv.close();
      await evilOriginSrv.close();
      await redirectAndOomSrv.close();
    }
  });
});
