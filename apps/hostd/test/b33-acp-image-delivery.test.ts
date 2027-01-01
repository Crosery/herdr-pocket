import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { describe, test } from "node:test";
import {
  ACP_HARNESSES,
  AcpAssistantRunner,
  materializeBuiltinAcpBridgeScript,
  type AcpImageDeliveryTelemetry,
} from "../src/acpAssistantRunner.ts";
import {
  ACP_IMAGE_ONLY_FALLBACK_PROMPT,
  BUILTIN_IMAGE_CAPABLE_BRIDGES,
  buildPiCliImagePromptArgs,
  builtinBridgeSupportsImages,
  formatAcpImageDeliveryLog,
  prepareAcpPromptImages,
  reportAcpImageDelivery,
} from "../src/acpImageDelivery.ts";

const RPC_FRAME_TIMEOUT_MS = 10_000;
const CHILD_EXIT_TIMEOUT_MS = 5_000;
const MINIMAL_PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const MINIMAL_JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const EXPECTED_TWO_IMAGES = 2;
const EXPECTED_ONE_IMAGE = 1;
const EXPECTED_ZERO_IMAGES = 0;

function writeFakeCli(dir: string, name: string, body: string): string {
  const jsPath = join(dir, `${name}.mjs`);
  writeFileSync(jsPath, body, "utf8");
  if (process.platform === "win32") {
    const cmdPath = join(dir, `${name}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  const binPath = join(dir, name);
  writeFileSync(binPath, `#!/usr/bin/env node\nimport ${JSON.stringify(jsPath)};\n`, "utf8");
  chmodSync(binPath, 0o755);
  return binPath;
}

interface BridgeClient {
  child: ChildProcessWithoutNullStreams;
  stderrLines: string[];
  call: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  closeStdinAndWait: () => Promise<number | null>;
}

function spawnBuiltinBridge(
  kind: "claude-cli" | "codex-cli" | "pi-cli",
  cliBinPath: string,
  envOverrides: Record<string, string>,
): BridgeClient {
  const bridgePath = materializeBuiltinAcpBridgeScript();
  const child = spawn(process.execPath, [bridgePath, "--", kind, cliBinPath], {
    env: { ...process.env, ...envOverrides },
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
  });

  const stderrLines: string[] = [];
  let stderrBuf = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrBuf += chunk;
    let nl = stderrBuf.indexOf("\n");
    while (nl >= 0) {
      const line = stderrBuf.slice(0, nl).trim();
      stderrBuf = stderrBuf.slice(nl + 1);
      if (line) stderrLines.push(line);
      nl = stderrBuf.indexOf("\n");
    }
  });

  const pending = new Map<
    number,
    { resolve: (frame: Record<string, unknown>) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  let nextId = 1;
  const rl = createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = typeof frame.id === "number" ? frame.id : undefined;
    if (id !== undefined && pending.has(id)) {
      const waiter = pending.get(id)!;
      pending.delete(id);
      clearTimeout(waiter.timer);
      waiter.resolve(frame);
    }
  });

  const exitPromise = new Promise<number | null>((resolve) => {
    child.once("close", (code) => {
      if (stderrBuf.trim()) stderrLines.push(stderrBuf.trim());
      for (const [, waiter] of pending) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`bridge exited early with code ${String(code)}`));
      }
      pending.clear();
      resolve(code);
    });
  });

  return {
    child,
    stderrLines,
    call: (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`timed out waiting for ${method} (id=${id})`));
        }, RPC_FRAME_TIMEOUT_MS);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      }),
    closeStdinAndWait: async () => {
      child.stdin.end();
      return await Promise.race([
        exitPromise,
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error("timed out waiting for bridge process to exit"));
          }, CHILD_EXIT_TIMEOUT_MS);
          timer.unref();
        }),
      ]);
    },
  };
}

function parseBridgeImageTelemetry(stderrLines: readonly string[]): Array<Record<string, unknown>> {
  const prefix = "[hostd-acp-bridge] acp.image_delivery ";
  const out: Array<Record<string, unknown>> = [];
  for (const line of stderrLines) {
    if (!line.startsWith(prefix)) continue;
    out.push(JSON.parse(line.slice(prefix.length)) as Record<string, unknown>);
  }
  return out;
}

describe("B33 Hostd ACP multimodal image delivery & telemetry", () => {
  test("single-source-of-truth capability helpers, pi @file formatting, and delivery/drop telemetry invariants", () => {
    assert.equal(builtinBridgeSupportsImages("pi-cli"), true);
    assert.equal(builtinBridgeSupportsImages("codex-cli"), true);
    assert.equal(builtinBridgeSupportsImages("claude-cli"), false);
    assert.deepEqual([...BUILTIN_IMAGE_CAPABLE_BRIDGES].sort(), ["codex-cli", "pi-cli"]);

    const sampleDir = mkdtempSync(join(tmpdir(), "hp-b33-unit-"));
    try {
      const f1 = join(sampleDir, "img-1.png");
      const f2 = join(sampleDir, "img-2.jpg");

      assert.deepEqual(buildPiCliImagePromptArgs([f1, f2], "看看这两张截图"), [
        `@${f1}`,
        `@${f2}`,
        "看看这两张截图",
      ]);
      assert.deepEqual(buildPiCliImagePromptArgs([f1], "- bullet prompt"), [
        `@${f1}`,
        "--",
        "- bullet prompt",
      ]);
      assert.deepEqual(buildPiCliImagePromptArgs([f1], "@assistant check"), [
        `@${f1}`,
        " @assistant check",
      ]);
      assert.deepEqual(buildPiCliImagePromptArgs([f1], "   "), [
        `@${f1}`,
        ACP_IMAGE_ONLY_FALLBACK_PROMPT,
      ]);

      const noImg = prepareAcpPromptImages({
        harness: "pi",
        sessionKey: "assistant:main",
        supportsImages: true,
        images: [],
      });
      assert.equal(noImg.imageBlocks.length, EXPECTED_ZERO_IMAGES);
      assert.equal(noImg.telemetry, undefined);

      const pngB64 = MINIMAL_PNG_BYTES.toString("base64");
      const delivered = prepareAcpPromptImages({
        harness: "pi",
        model: "google/gemini-pro",
        sessionKey: "assistant:main",
        supportsImages: true,
        images: [{ mimeType: "image/png", data: pngB64 }],
      });
      assert.equal(delivered.imageBlocks.length, EXPECTED_ONE_IMAGE);
      assert.equal(delivered.imageNote, "");
      assert.deepEqual(delivered.telemetry, {
        harness: "pi",
        model: "google/gemini-pro",
        sessionKey: "assistant:main",
        supportsImages: true,
        imagesSent: EXPECTED_ONE_IMAGE,
        imagesDelivered: EXPECTED_ONE_IMAGE,
        imagesDropped: EXPECTED_ZERO_IMAGES,
      });

      const dropped = prepareAcpPromptImages({
        harness: "claude",
        sessionKey: "assistant:main",
        supportsImages: false,
        images: [
          { mimeType: "image/png", data: pngB64 },
          { mimeType: "image/jpeg", data: MINIMAL_JPEG_BYTES.toString("base64") },
        ],
      });
      assert.equal(dropped.imageBlocks.length, EXPECTED_ZERO_IMAGES);
      assert.match(dropped.imageNote, /2 张附件截图/);
      assert.deepEqual(dropped.telemetry, {
        harness: "claude",
        sessionKey: "assistant:main",
        supportsImages: false,
        imagesSent: EXPECTED_TWO_IMAGES,
        imagesDelivered: EXPECTED_ZERO_IMAGES,
        imagesDropped: EXPECTED_TWO_IMAGES,
        dropReason: "unsupported_capability",
      });

      const partialInvalid = prepareAcpPromptImages({
        harness: "pi",
        sessionKey: "assistant:main",
        supportsImages: true,
        images: [
          { mimeType: "image/png", data: pngB64 },
          { mimeType: "application/pdf", data: pngB64 },
        ],
      });
      assert.equal(partialInvalid.imageBlocks.length, EXPECTED_ONE_IMAGE);
      assert.deepEqual(partialInvalid.telemetry, {
        harness: "pi",
        sessionKey: "assistant:main",
        supportsImages: true,
        imagesSent: EXPECTED_TWO_IMAGES,
        imagesDelivered: EXPECTED_ONE_IMAGE,
        imagesDropped: EXPECTED_ONE_IMAGE,
        dropReason: "invalid_image",
      });

      const infos: string[] = [];
      const warns: string[] = [];
      const observed: AcpImageDeliveryTelemetry[] = [];
      reportAcpImageDelivery(delivered.telemetry!, (ev) => observed.push(ev), {
        info: (msg: string) => infos.push(msg),
        warn: (msg: string) => warns.push(msg),
      });
      reportAcpImageDelivery(dropped.telemetry!, (ev) => observed.push(ev), {
        info: (msg: string) => infos.push(msg),
        warn: (msg: string) => warns.push(msg),
      });
      assert.equal(infos.length, EXPECTED_ONE_IMAGE);
      assert.equal(infos[0], formatAcpImageDeliveryLog(delivered.telemetry!));
      assert.equal(warns.length, EXPECTED_ONE_IMAGE);
      assert.equal(warns[0], formatAcpImageDeliveryLog(dropped.telemetry!));
      assert.equal(observed.length, EXPECTED_TWO_IMAGES);
    } finally {
      rmSync(sampleDir, { recursive: true, force: true });
    }
  });

  test("pi-cli bridge advertises promptCapabilities.image=true, passes @<tempFile> before prompt, and cleans temp dir on success, CLI error, spawn error, and abrupt stdin close", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "hp-b33-pi-bridge-"));
    const isolatedTmp = mkdtempSync(join(tmpdir(), "hp-b33-pi-tmp-"));
    const captureLog = join(workDir, "pi-capture.jsonl");
    const readyMarker = join(workDir, "pi-hang-ready.txt");

    const fakePi = writeFakeCli(
      workDir,
      "pi",
      `
      import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("--version")) {
        console.log("1.12.0");
        process.exit(0);
      }
      const promptArg = args[args.length - 1] || "";
      const fileArgs = args.filter((a) => a.startsWith("@"));
      const files = fileArgs.map((a) => {
        const p = a.slice(1);
        return {
          arg: a,
          path: p,
          exists: existsSync(p),
          base64: existsSync(p) ? readFileSync(p).toString("base64") : null,
          index: args.indexOf(a),
        };
      });
      appendFileSync(
        ${JSON.stringify(captureLog)},
        JSON.stringify({ args, promptArg, promptIndex: args.indexOf(promptArg), files }) + "\\n",
      );
      if (promptArg.includes("FORCE_ERROR")) {
        process.stderr.write("simulated pi failure\\n");
        process.exit(2);
      }
      if (promptArg.includes("HANG_FOR_CLOSE")) {
        writeFileSync(${JSON.stringify(readyMarker)}, "ready", "utf8");
        process.stdin.resume();
        setInterval(() => {}, 60_000);
      } else {
        process.stdout.write(
          JSON.stringify({
            type: "message_update",
            assistantMessageEvent: { type: "text_delta", delta: "pi-saw:" + files.length },
          }) + "\\n",
        );
        process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
      }
      `,
    );

    const fakeClaude = writeFakeCli(
      workDir,
      "claude",
      `
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("2.1.330"); process.exit(0); }
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: "c-1", result: "claude-ok" }) + "\\n");
      `,
    );

    const fakeCodex = writeFakeCli(
      workDir,
      "codex",
      `
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("0.118.0"); process.exit(0); }
      process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
      `,
    );

    const isolatedTmpEnv = { TMPDIR: isolatedTmp, TEMP: isolatedTmp, TMP: isolatedTmp, HOME: workDir };

    try {
      // 1. Capability check across all three built-in bridges
      const piBridge = spawnBuiltinBridge("pi-cli", fakePi, isolatedTmpEnv);
      const codexBridge = spawnBuiltinBridge("codex-cli", fakeCodex, isolatedTmpEnv);
      const claudeBridge = spawnBuiltinBridge("claude-cli", fakeClaude, isolatedTmpEnv);

      try {
        const piInit = await piBridge.call("initialize", { protocolVersion: 1 });
        const codexInit = await codexBridge.call("initialize", { protocolVersion: 1 });
        const claudeInit = await claudeBridge.call("initialize", { protocolVersion: 1 });

        const piCaps = (piInit.result as Record<string, Record<string, Record<string, unknown>>>).agentCapabilities;
        const codexCaps = (codexInit.result as Record<string, Record<string, Record<string, unknown>>>).agentCapabilities;
        const claudeCaps = (claudeInit.result as Record<string, Record<string, Record<string, unknown>>>).agentCapabilities;

        assert.equal(piCaps?.promptCapabilities?.image, true, "pi-cli must advertise promptCapabilities.image === true");
        assert.equal(codexCaps?.promptCapabilities?.image, true, "codex-cli must advertise promptCapabilities.image === true");
        assert.equal(claudeCaps?.promptCapabilities?.image, false, "claude-cli must honestly advertise promptCapabilities.image === false");

        // 2. pi-cli success turn with 2 images (PNG + JPEG)
        const piSess = await piBridge.call("session/new", { cwd: workDir });
        const piSessionId = String((piSess.result as Record<string, unknown>).sessionId);
        const pngB64 = MINIMAL_PNG_BYTES.toString("base64");
        const jpgB64 = MINIMAL_JPEG_BYTES.toString("base64");

        const piOk = await piBridge.call("session/prompt", {
          sessionId: piSessionId,
          prompt: [
            { type: "image", mimeType: "image/png", data: pngB64 },
            { type: "image", mimeType: "image/jpeg", data: jpgB64 },
            { type: "text", text: "描述这两张图" },
          ],
        });
        assert.equal((piOk.result as Record<string, unknown>)?.stopReason, "end_turn");

        // 3. pi-cli non-zero exit error turn with image -> temp dir must still be cleaned
        const piErr = await piBridge.call("session/prompt", {
          sessionId: piSessionId,
          prompt: [
            { type: "image", mimeType: "image/png", data: pngB64 },
            { type: "text", text: "FORCE_ERROR" },
          ],
        });
        assert.ok(piErr.error, "non-zero CLI exit must return JSON-RPC error");

        // 4. claude-cli direct raw session/prompt with image must log structured drop telemetry to stderr
        const claudeSess = await claudeBridge.call("session/new", { cwd: workDir });
        const claudeSessionId = String((claudeSess.result as Record<string, unknown>).sessionId);
        const claudeOk = await claudeBridge.call("session/prompt", {
          sessionId: claudeSessionId,
          prompt: [
            { type: "image", mimeType: "image/png", data: pngB64 },
            { type: "text", text: "claude image drop check" },
          ],
        });
        assert.equal((claudeOk.result as Record<string, unknown>)?.stopReason, "end_turn");

        const piTelemetry = parseBridgeImageTelemetry(piBridge.stderrLines);
        assert.equal(piTelemetry.length, EXPECTED_TWO_IMAGES);
        assert.equal(piTelemetry[0]?.harness, "pi-cli");
        assert.equal(piTelemetry[0]?.imagesSent, EXPECTED_TWO_IMAGES);
        assert.equal(piTelemetry[0]?.imagesDelivered, EXPECTED_TWO_IMAGES);
        assert.equal(piTelemetry[0]?.imagesDropped, EXPECTED_ZERO_IMAGES);

        const claudeTelemetry = parseBridgeImageTelemetry(claudeBridge.stderrLines);
        assert.equal(claudeTelemetry.length, EXPECTED_ONE_IMAGE);
        assert.equal(claudeTelemetry[0]?.harness, "claude-cli");
        assert.equal(claudeTelemetry[0]?.imagesSent, EXPECTED_ONE_IMAGE);
        assert.equal(claudeTelemetry[0]?.imagesDelivered, EXPECTED_ZERO_IMAGES);
        assert.equal(claudeTelemetry[0]?.imagesDropped, EXPECTED_ONE_IMAGE);
        assert.equal(claudeTelemetry[0]?.dropReason, "unsupported_capability");
      } finally {
        await Promise.all([
          piBridge.closeStdinAndWait(),
          codexBridge.closeStdinAndWait(),
          claudeBridge.closeStdinAndWait(),
        ]);
      }

      // Inspect captured CLI invocations & verify temp dirs cleaned up after both success and error
      const entries = readFileSync(captureLog, "utf8")
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              args: string[];
              promptArg: string;
              promptIndex: number;
              files: Array<{ arg: string; path: string; exists: boolean; base64: string | null; index: number }>;
            },
        );
      assert.equal(entries.length, EXPECTED_TWO_IMAGES);

      const okRun = entries[0]!;
      assert.equal(okRun.files.length, EXPECTED_TWO_IMAGES);
      assert.equal(okRun.files[0]?.exists, true, "first temp image must exist during pi execution");
      assert.equal(okRun.files[1]?.exists, true, "second temp image must exist during pi execution");
      assert.ok(okRun.files[0]!.path.endsWith(".png"), `expected .png temp file, got ${okRun.files[0]!.path}`);
      assert.ok(okRun.files[1]!.path.endsWith(".jpg"), `expected .jpg temp file, got ${okRun.files[1]!.path}`);
      assert.equal(okRun.files[0]?.base64, MINIMAL_PNG_BYTES.toString("base64"));
      assert.equal(okRun.files[1]?.base64, MINIMAL_JPEG_BYTES.toString("base64"));
      assert.ok(okRun.files[0]!.index < okRun.promptIndex, "@<img1> must precede fullPrompt");
      assert.ok(okRun.files[1]!.index < okRun.promptIndex, "@<img2> must precede fullPrompt");
      assert.equal(existsSync(okRun.files[0]!.path), false, "first temp image must be removed after success");
      assert.equal(existsSync(dirname(okRun.files[0]!.path)), false, "temp dir must be removed after success");

      const errRun = entries[1]!;
      assert.equal(errRun.files.length, EXPECTED_ONE_IMAGE);
      assert.equal(errRun.files[0]?.exists, true, "temp image must exist before error exit");
      assert.equal(existsSync(errRun.files[0]!.path), false, "temp image must be removed after CLI error");
      assert.equal(existsSync(dirname(errRun.files[0]!.path)), false, "temp dir must be removed after CLI error");

      // 5. Spawn-error cleanup check (missing binary inside isolated TMPDIR)
      const missingBinPath = join(workDir, "definitely-missing-pi-binary");
      const missingBridge = spawnBuiltinBridge("pi-cli", missingBinPath, isolatedTmpEnv);
      try {
        await missingBridge.call("initialize", { protocolVersion: 1 });
        const sess = await missingBridge.call("session/new", { cwd: workDir });
        const sid = String((sess.result as Record<string, unknown>).sessionId);
        const failRes = await missingBridge.call("session/prompt", {
          sessionId: sid,
          prompt: [
            { type: "image", mimeType: "image/png", data: MINIMAL_PNG_BYTES.toString("base64") },
            { type: "text", text: "spawn error test" },
          ],
        });
        assert.ok(failRes.error, "missing binary must return JSON-RPC error");
      } finally {
        await missingBridge.closeStdinAndWait();
      }
      assert.deepEqual(
        readdirSync(isolatedTmp).filter((n) => n.startsWith("hp-acp-img-")),
        [],
        "spawn error must leave zero leaked hp-acp-img-* temp dirs",
      );

      // 6. Abrupt stdin-close mid-turn cleanup check
      const hangBridge = spawnBuiltinBridge("pi-cli", fakePi, isolatedTmpEnv);
      try {
        await hangBridge.call("initialize", { protocolVersion: 1 });
        const sess = await hangBridge.call("session/new", { cwd: workDir });
        const sid = String((sess.result as Record<string, unknown>).sessionId);
        const inflight = hangBridge
          .call("session/prompt", {
            sessionId: sid,
            prompt: [
              { type: "image", mimeType: "image/png", data: MINIMAL_PNG_BYTES.toString("base64") },
              { type: "text", text: "HANG_FOR_CLOSE" },
            ],
          })
          .catch(() => null);
        // Wait deterministically for the fake child to start and write readyMarker
        const waitStart = Date.now();
        while (!existsSync(readyMarker) && Date.now() - waitStart < CHILD_EXIT_TIMEOUT_MS) {
          await new Promise<void>((r) => setImmediate(r));
        }
        assert.equal(existsSync(readyMarker), true, "hanging fake pi must have started before stdin close");
        await hangBridge.closeStdinAndWait();
        await inflight;
      } finally {
        if (!hangBridge.child.killed && hangBridge.child.exitCode === null) hangBridge.child.kill("SIGKILL");
      }
      assert.deepEqual(
        readdirSync(isolatedTmp).filter((n) => n.startsWith("hp-acp-img-")),
        [],
        "abrupt stdin close mid-turn must leave zero leaked hp-acp-img-* temp dirs",
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(isolatedTmp, { recursive: true, force: true });
    }
  });

  test("AcpAssistantRunner delivers images to pi-cli and logs structured delivery/drop telemetry across capable vs incapable harnesses", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b33-runner-img-"));
    const piArgsLog = join(dir, "pi-args.jsonl");
    const claudeArgsLog = join(dir, "claude-args.jsonl");

    writeFakeCli(
      dir,
      "pi",
      `
      import { appendFileSync, existsSync, readFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("1.12.0"); process.exit(0); }
      const fileArgs = args.filter((a) => a.startsWith("@"));
      const paths = fileArgs.map((a) => a.slice(1));
      const allExist = paths.length > 0 && paths.every((p) => existsSync(p));
      const sizes = paths.map((p) => (existsSync(p) ? readFileSync(p).length : -1));
      appendFileSync(${JSON.stringify(piArgsLog)}, JSON.stringify({ args, fileArgs, paths, allExist, sizes }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "pi-images:" + paths.length + ":" + String(allExist) } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
      `,
    );

    writeFakeCli(
      dir,
      "claude",
      `
      import { appendFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("2.1.330"); process.exit(0); }
      const prompt = args[args.length - 1] || "";
      appendFileSync(${JSON.stringify(claudeArgsLog)}, JSON.stringify({ args, prompt }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: "c-img-1", result: "claude-text-only" }) + "\\n");
      `,
    );

    const telemetryEvents: AcpImageDeliveryTelemetry[] = [];
    const infoLogs: string[] = [];
    const warnLogs: string[] = [];
    const origInfo = console.info;
    const origWarn = console.warn;
    console.info = (...args: unknown[]) => {
      infoLogs.push(args.map(String).join(" "));
    };
    console.warn = (...args: unknown[]) => {
      warnLogs.push(args.map(String).join(" "));
    };

    const runner = new AcpAssistantRunner({
      env: { PATH: dir, HOME: dir },
      harnesses: ACP_HARNESSES.filter((h) => h.id === "pi" || h.id === "claude"),
      onImageDelivery: (ev) => telemetryEvents.push(ev),
    });

    try {
      const pngB64 = MINIMAL_PNG_BYTES.toString("base64");
      const jpgB64 = MINIMAL_JPEG_BYTES.toString("base64");

      // 1. Capable harness (pi-cli): delivers both images and logs info telemetry
      const piRes = await runner.runPromptWithFallback({
        harness: "pi",
        sessionKey: "assistant:main",
        cwd: dir,
        prompt: "帮我看看这两张图",
        images: [
          { mimeType: "image/png", data: pngB64 },
          { mimeType: "image/jpeg", data: jpgB64 },
        ],
      });
      assert.equal(piRes.ok, true);
      assert.equal(piRes.text, "pi-images:2:true");

      // 2. Incapable harness (claude-cli): drops both images honestly and logs warn telemetry
      const claudeRes = await runner.runPromptWithFallback({
        harness: "claude",
        sessionKey: "assistant:main",
        cwd: dir,
        prompt: "帮我看看这两张图",
        images: [
          { mimeType: "image/png", data: pngB64 },
          { mimeType: "image/jpeg", data: jpgB64 },
        ],
      });
      assert.equal(claudeRes.ok, true);
      assert.equal(claudeRes.text, "claude-text-only");

      // 3. Capable harness (pi-cli) with 1 valid + 1 invalid image: delivers 1, drops 1 with warn telemetry
      const partialRes = await runner.runPromptWithFallback({
        harness: "pi",
        sessionKey: "assistant:main",
        cwd: dir,
        prompt: "只有一张有效图",
        images: [
          { mimeType: "image/png", data: pngB64 },
          { mimeType: "text/plain", data: pngB64 },
        ],
      });
      assert.equal(partialRes.ok, true);
      assert.equal(partialRes.text, "pi-images:1:true");

      // 4. Text-only turn: zero image telemetry emitted
      const textOnlyRes = await runner.runPromptWithFallback({
        harness: "pi",
        sessionKey: "assistant:main",
        cwd: dir,
        prompt: "纯文本消息",
      });
      assert.equal(textOnlyRes.ok, true);
      assert.equal(textOnlyRes.text, "pi-images:0:false");

      assert.equal(telemetryEvents.length, 3, "only image-bearing turns must emit image telemetry");

      assert.deepEqual(telemetryEvents[0], {
        harness: "pi",
        ...(telemetryEvents[0]?.model ? { model: telemetryEvents[0].model } : {}),
        sessionKey: "assistant:main",
        supportsImages: true,
        imagesSent: EXPECTED_TWO_IMAGES,
        imagesDelivered: EXPECTED_TWO_IMAGES,
        imagesDropped: EXPECTED_ZERO_IMAGES,
      });
      assert.deepEqual(telemetryEvents[1], {
        harness: "claude",
        ...(telemetryEvents[1]?.model ? { model: telemetryEvents[1].model } : {}),
        sessionKey: "assistant:main",
        supportsImages: false,
        imagesSent: EXPECTED_TWO_IMAGES,
        imagesDelivered: EXPECTED_ZERO_IMAGES,
        imagesDropped: EXPECTED_TWO_IMAGES,
        dropReason: "unsupported_capability",
      });
      assert.deepEqual(telemetryEvents[2], {
        harness: "pi",
        ...(telemetryEvents[2]?.model ? { model: telemetryEvents[2].model } : {}),
        sessionKey: "assistant:main",
        supportsImages: true,
        imagesSent: EXPECTED_TWO_IMAGES,
        imagesDelivered: EXPECTED_ONE_IMAGE,
        imagesDropped: EXPECTED_ONE_IMAGE,
        dropReason: "invalid_image",
      });

      const imageInfoLogs = infoLogs.filter((l) => l.includes("acp.image_delivery"));
      const imageWarnLogs = warnLogs.filter((l) => l.includes("acp.image_delivery"));
      assert.equal(imageInfoLogs.length, EXPECTED_ONE_IMAGE, "successful full delivery logs structured info");
      assert.equal(imageWarnLogs.length, EXPECTED_TWO_IMAGES, "any dropped images must log structured warn");
      assert.match(imageInfoLogs[0]!, /"harness":"pi"/);
      assert.match(imageInfoLogs[0]!, /"imagesDelivered":2/);
      assert.match(imageWarnLogs[0]!, /"harness":"claude"/);
      assert.match(imageWarnLogs[0]!, /"imagesDropped":2/);
      assert.match(imageWarnLogs[1]!, /"harness":"pi"/);
      assert.match(imageWarnLogs[1]!, /"dropReason":"invalid_image"/);

      // Verify temp dirs cleaned up after runner turns and claude received the explicit unsupported note
      const piRuns = readFileSync(piArgsLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { paths: string[]; allExist: boolean; sizes: number[] });
      assert.equal(piRuns[0]?.allExist, true);
      assert.deepEqual(piRuns[0]?.sizes, [MINIMAL_PNG_BYTES.length, MINIMAL_JPEG_BYTES.length]);
      assert.equal(existsSync(piRuns[0]!.paths[0]!), false, "pi temp image file must be cleaned up");
      assert.equal(existsSync(dirname(piRuns[0]!.paths[0]!)), false, "pi temp dir must be cleaned up");

      const claudeRuns = readFileSync(claudeArgsLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { prompt: string });
      assert.match(claudeRuns[0]!.prompt, /未声明原生图片输入能力，已忽略 2 张附件截图/);
    } finally {
      console.info = origInfo;
      console.warn = origWarn;
      await runner.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
