import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  CHAT_DELIVERABLE_EVENT_SUBTYPE,
  CHAT_DELIVERABLE_HTTP_PREFIX,
  parseChatDeliverableEvent,
} from "@herdr-pocket/protocol";
import { DeliverableError, DeliverablesRegistry, parseRasterImageDimensions } from "../src/deliverablesRegistry.ts";
import { runDeliverCli } from "../src/cliDeliver.ts";
import { EXIT_FAIL, EXIT_USAGE } from "../src/cliStyle.ts";

/** Minimal valid 2x3 PNG header + IHDR bytes for deterministic dimension probing. */
function makeMinimalPng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 2;
  return buf;
}

async function startTempDeliverablesServer(registry: DeliverablesRegistry): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    void registry.handleHttpRequest(req, res).then((handled) => {
      if (!handled && !res.writableEnded) {
        res.statusCode = 404;
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

test("DeliverablesRegistry enforces sensitive-path blocking, symlink escape rejection, TOCTOU guard, and session whitelist", async () => {
  const root = mkdtempSync(join(tmpdir(), "b32-deliverables-"));
  const homeDir = join(root, "home");
  const workspaceDir = join(root, "workspace");
  const configRoot = join(root, "hostd-config");
  mkdirSync(join(homeDir, ".ssh"), { recursive: true });
  mkdirSync(join(homeDir, ".aws"), { recursive: true });
  mkdirSync(join(homeDir, "Library", "Keychains"), { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(configRoot, { recursive: true });

  const safeReport = join(workspaceDir, "report.txt");
  const safePayload = "Atmamis deliverable content line 1\nline 2\n";
  writeFileSync(safeReport, safePayload, "utf8");

  const secretEnv = join(workspaceDir, ".env");
  writeFileSync(secretEnv, "SECRET_KEY=must-never-leak-example\n", "utf8");

  const sshKey = join(homeDir, ".ssh", "id_rsa");
  writeFileSync(sshKey, "fake-key-material-for-unit-test", "utf8");

  const awsCreds = join(homeDir, ".aws", "credentials");
  writeFileSync(awsCreds, "[default]\n", "utf8");

  const keychainDb = join(homeDir, "Library", "Keychains", "login.keychain-db");
  writeFileSync(keychainDb, "keychain-placeholder", "utf8");

  const hostCfg = join(configRoot, "hostd.json");
  writeFileSync(hostCfg, '{"token":"placeholder"}', "utf8");

  // Symlinks inside the safe workspace pointing to sensitive targets.
  const symlinkToEnv = join(workspaceDir, "harmless-notes.txt");
  symlinkSync(secretEnv, symlinkToEnv);
  const symlinkToSsh = join(workspaceDir, "readme-link.txt");
  symlinkSync(sshKey, symlinkToSsh);
  const symlinkToConfig = join(workspaceDir, "status-link.json");
  symlinkSync(hostCfg, symlinkToConfig);

  const registry = new DeliverablesRegistry({ homeDir, excludeRoots: [configRoot] });

  try {
    // 1. Direct sensitive paths are hard rejected.
    for (const p of [secretEnv, sshKey, awsCreds, keychainDb, hostCfg, "/etc/shadow"]) {
      await assert.rejects(
        () => registry.registerFile({ sessionKey: "codex:s1", path: p, cwd: workspaceDir }),
        (err: unknown) => err instanceof DeliverableError && err.code === "forbidden",
        `expected sensitive path rejection for ${p}`,
      );
    }

    // 2. Symlink escape attempts into .env, .ssh/id_rsa, or hostd config dir are hard rejected.
    for (const link of [symlinkToEnv, symlinkToSsh, symlinkToConfig]) {
      await assert.rejects(
        () => registry.registerFile({ sessionKey: "codex:s1", path: link, cwd: workspaceDir }),
        (err: unknown) => err instanceof DeliverableError && err.code === "forbidden",
        `expected symlink escape rejection for ${link}`,
      );
    }

    // 3. Registering a legitimate file creates a lightweight ConvEvent without embedding file bytes.
    const bigBinPath = join(workspaceDir, "artifact.bin");
    writeFileSync(bigBinPath, Buffer.alloc(96 * 1024, 0x42));
    const delivered = await registry.registerFile({
      sessionKey: "codex:s1",
      path: safeReport,
      cwd: workspaceDir,
      title: "验收报告",
    });
    const deliveredBin = await registry.registerFile({
      sessionKey: "codex:s1",
      path: bigBinPath,
      cwd: workspaceDir,
    });
    assert.equal(delivered.item.kind, "file");
    assert.equal(delivered.item.path, "report.txt");
    assert.equal(delivered.event.kind, "system");
    assert.equal(delivered.event.subtype, CHAT_DELIVERABLE_EVENT_SUBTYPE);
    assert.equal(delivered.event.text.includes("Atmamis deliverable content"), false);
    assert.ok(Buffer.byteLength(deliveredBin.event.text, "utf8") < 1024, "event metadata must stay lightweight");
    assert.deepEqual(parseChatDeliverableEvent(delivered.event), delivered.item);

    // 4. HTTP static read route enforces strict session whitelist + Range support + security headers.
    const { server, baseUrl } = await startTempDeliverablesServer(registry);
    try {
      const okRes = await fetch(
        `${baseUrl}${CHAT_DELIVERABLE_HTTP_PREFIX}/file/${delivered.item.token}?session=codex%3As1`,
      );
      assert.equal(okRes.status, 200);
      assert.equal(okRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal(okRes.headers.get("content-security-policy"), "sandbox");
      assert.equal(okRes.headers.get("cache-control"), "private, no-store");
      assert.equal(await okRes.text(), safePayload);

      // Range request works cleanly.
      const rangeRes = await fetch(
        `${baseUrl}${CHAT_DELIVERABLE_HTTP_PREFIX}/file/${delivered.item.token}?session=codex%3As1`,
        { headers: { Range: "bytes=0-6" } },
      );
      assert.equal(rangeRes.status, 206);
      assert.equal(await rangeRes.text(), "Atmamis");

      // Invalid Range returns 416.
      const badRangeRes = await fetch(
        `${baseUrl}${CHAT_DELIVERABLE_HTTP_PREFIX}/file/${delivered.item.token}?session=codex%3As1`,
        { headers: { Range: "bytes=99999-100000" } },
      );
      assert.equal(badRangeRes.status, 416);

      // Non-ASCII / Chinese filename succeeds with 200 and RFC 6266 ASCII fallback + UTF-8 filename* (zero ERR_INVALID_CHAR).
      const cjkPath = join(workspaceDir, "周报_验收报告.pdf");
      writeFileSync(cjkPath, "%PDF-1.4\nchinese-report\n", "utf8");
      const cjkDelivered = await registry.registerFile({ sessionKey: "codex:s1", path: cjkPath, cwd: workspaceDir });
      const cjkRes = await fetch(
        `${baseUrl}${CHAT_DELIVERABLE_HTTP_PREFIX}/file/${cjkDelivered.item.token}?session=codex%3As1`,
      );
      assert.equal(cjkRes.status, 200);
      const cd = cjkRes.headers.get("content-disposition") ?? "";
      assert.ok(cd.includes('filename="deliverable.pdf"'), `expected ASCII fallback in ${cd}`);
      assert.ok(cd.includes(`filename*=UTF-8''${encodeURIComponent("周报_验收报告.pdf")}`), `expected UTF-8 filename* in ${cd}`);
      assert.equal(await cjkRes.text(), "%PDF-1.4\nchinese-report\n");

      // Cross-session read with valid token from another session is rejected (403).
      const crossSessionRes = await fetch(
        `${baseUrl}${CHAT_DELIVERABLE_HTTP_PREFIX}/file/${delivered.item.token}?session=codex%3As2`,
      );
      assert.equal(crossSessionRes.status, 403);

      // Missing session or arbitrary unwhitelisted path/token is rejected (403).
      const noSessionRes = await fetch(`${baseUrl}${CHAT_DELIVERABLE_HTTP_PREFIX}/file/${delivered.item.token}`);
      assert.equal(noSessionRes.status, 403);

      const forgedRes = await fetch(
        `${baseUrl}${CHAT_DELIVERABLE_HTTP_PREFIX}/file/NotARegisteredToken12345?session=codex%3As1`,
      );
      assert.equal(forgedRes.status, 403);

      // 5. TOCTOU symlink swap after registration is caught and refused at read time.
      const swapFile = join(workspaceDir, "swappable.txt");
      writeFileSync(swapFile, "safe-initial", "utf8");
      const swappable = await registry.registerFile({ sessionKey: "codex:s1", path: swapFile, cwd: workspaceDir });
      unlinkSync(swapFile);
      symlinkSync(secretEnv, swapFile);

      const toctouRes = await fetch(
        `${baseUrl}${CHAT_DELIVERABLE_HTTP_PREFIX}/file/${swappable.item.token}?session=codex%3As1`,
      );
      assert.equal(toctouRes.status, 403);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // 6. Photo registration parses PNG dimensions and rejects non-image extensions.
    const pngPath = join(workspaceDir, "shot.png");
    const pngBuf = makeMinimalPng(640, 360);
    writeFileSync(pngPath, pngBuf);
    assert.deepEqual(parseRasterImageDimensions(pngBuf), { width: 640, height: 360 });

    const photo = await registry.registerPhoto({
      sessionKey: "codex:s1",
      path: pngPath,
      cwd: workspaceDir,
      caption: "页面渲染图",
    });
    assert.equal(photo.item.kind, "photo");
    assert.equal(photo.item.width, 640);
    assert.equal(photo.item.height, 360);

    await assert.rejects(
      () => registry.registerPhoto({ sessionKey: "codex:s1", path: safeReport, cwd: workspaceDir }),
      (err: unknown) => err instanceof DeliverableError && err.code === "bad_request",
    );

    // 7. Page merge injects deduplicated deliverable events into session.events pages.
    const merged = registry.mergeIntoPage("codex:s1", { events: [], more: false, nextBefore: null });
    assert.ok(merged.events.some((e) => e.id === delivered.event.id));
    assert.ok(merged.events.some((e) => e.id === photo.event.id));

    // Persistence round-trip reloads safe entries.
    const persistFile = join(root, "state", "deliverables-registry.json");
    const persistent = new DeliverablesRegistry({ homeDir, excludeRoots: [configRoot] });
    await persistent.load(persistFile);
    const saved = await persistent.registerFile({ sessionKey: "codex:s9", path: safeReport, cwd: workspaceDir });
    await persistent.flush();

    const reloaded = new DeliverablesRegistry({ homeDir, excludeRoots: [configRoot] });
    await reloaded.load(persistFile);
    const readBack = await reloaded.readWhitelistedFile({ sessionKey: "codex:s9", token: saved.item.token });
    assert.equal(readBack.bytes.toString("utf8"), safePayload);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hrp deliver CLI handles file, photo, card (--html-file & --stdin), list, and lightweight receipts", async () => {
  const root = mkdtempSync(join(tmpdir(), "b32-deliver-cli-"));
  const registry = new DeliverablesRegistry({ homeDir: join(root, "home") });
  const docPath = join(root, "summary.md");
  const imgPath = join(root, "preview.png");
  const htmlPath = join(root, "widget.html");
  const envPath = join(root, ".env");

  writeFileSync(docPath, "# Summary\n" + "A".repeat(4096), "utf8");
  writeFileSync(imgPath, makeMinimalPng(320, 180));
  writeFileSync(htmlPath, "<section><h3>Check</h3><button>Go</button></section>", "utf8");
  writeFileSync(envPath, "TOKEN=placeholder-secret", "utf8");

  const sendControl = async (req: Parameters<DeliverablesRegistry["handleControl"]>[0]) => {
    try {
      const result = await registry.handleControl(req, async () => ({ sessionKey: "codex:cli-sess", cwd: root }));
      return { ok: true, result };
    } catch (err) {
      const code = err instanceof DeliverableError ? err.code : "deliver_error";
      return { ok: false, code, error: err instanceof Error ? err.message : String(err) };
    }
  };

  try {
    // 1. hrp deliver file
    const fileRes = await runDeliverCli(["file", docPath, "--title", "发版汇总", "--json"], {}, { sendControl, cwd: root });
    assert.equal(fileRes.exitCode, 0);
    const fileReceipt = fileRes.payload as Record<string, unknown>;
    assert.equal(fileReceipt.kind, "file");
    assert.equal(fileReceipt.title, "发版汇总");
    assert.equal(fileReceipt.fileName, "summary.md");
    assert.equal(fileRes.text.includes("AAAA".repeat(64)), false, "CLI output must never dump file contents");

    // 2. hrp deliver photo
    const photoRes = await runDeliverCli(["photo", imgPath, "--caption", "主界面截图", "--ai"], {}, { sendControl, cwd: root });
    assert.equal(photoRes.exitCode, 0);
    assert.ok(photoRes.text.includes("status=ok"));
    assert.ok(photoRes.text.includes("width=320"));
    assert.ok(photoRes.text.includes("height=180"));

    // 3. hrp deliver card --html-file
    const cardFileRes = await runDeliverCli(
      ["card", "--title", "审批卡片", "--html-file", htmlPath, "--height", "280", "--json"],
      {},
      { sendControl, cwd: root },
    );
    assert.equal(cardFileRes.exitCode, 0);
    const cardFileReceipt = cardFileRes.payload as Record<string, unknown>;
    assert.equal(cardFileReceipt.kind, "card");
    assert.equal(cardFileReceipt.allowPromptBridge, true);
    assert.equal(cardFileReceipt.heightHintPx, 280);

    // 4. hrp deliver card --stdin --no-prompt
    const cardStdinRes = await runDeliverCli(
      ["card", "--title", "图表卡片", "--stdin", "--no-prompt", "--height", "99999", "--json"],
      {},
      {
        sendControl,
        cwd: root,
        readStdin: async () => "<svg viewBox='0 0 100 40'><rect width='80' height='20'/></svg>",
      },
    );
    assert.equal(cardStdinRes.exitCode, 0);
    const cardStdinReceipt = cardStdinRes.payload as Record<string, unknown>;
    assert.equal(cardStdinReceipt.allowPromptBridge, false);
    assert.equal(cardStdinReceipt.heightHintPx, 960);

    // 5. hrp deliver list
    const listRes = await runDeliverCli(["list", "--json"], {}, { sendControl, cwd: root });
    assert.equal(listRes.exitCode, 0);
    assert.equal((listRes.payload as { count: number }).count, 4);

    // 6. Sensitive file blocked via CLI
    const blockedRes = await runDeliverCli(["file", envPath, "--json"], {}, { sendControl, cwd: root });
    assert.equal(blockedRes.exitCode, EXIT_FAIL);
    assert.equal((blockedRes.payload as { code: string }).code, "forbidden");

    // 7. Usage validation errors
    const missingTitle = await runDeliverCli(["card", "--html-file", htmlPath], {}, { sendControl, cwd: root });
    assert.equal(missingTitle.exitCode, EXIT_USAGE);
    const bothSources = await runDeliverCli(["card", "--title", "x", "--html-file", htmlPath, "--stdin"], {}, { sendControl, cwd: root });
    assert.equal(bothSources.exitCode, EXIT_USAGE);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("HTTP static streaming closes FileHandle deterministically with zero GC EBADF crash or warning", () => {
  const script = `
    import { createServer } from "node:http";
    import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    import { CHAT_DELIVERABLE_HTTP_PREFIX } from "@herdr-pocket/protocol";
    import { DeliverablesRegistry } from ${JSON.stringify(new URL("../src/deliverablesRegistry.ts", import.meta.url).href)};

    const root = mkdtempSync(join(tmpdir(), "b32-deliv-gc-"));
    try {
      const f = join(root, "doc.txt");
      writeFileSync(f, "0123456789abcdef".repeat(64), "utf8");
      const reg = new DeliverablesRegistry({ homeDir: join(root, "home") });
      const { item } = await reg.registerFile({ sessionKey: "codex:gc", path: f, cwd: root });
      const server = createServer((req, res) => { void reg.handleHttpRequest(req, res); });
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      const { port } = server.address();
      const url = \`http://127.0.0.1:\${port}\${CHAT_DELIVERABLE_HTTP_PREFIX}/file/\${item.token}?session=codex%3Agc\`;
      const r1 = await fetch(url);
      if (r1.status !== 200) throw new Error("expected 200");
      await r1.text();
      const r2 = await fetch(url, { headers: { Range: "bytes=0-15" } });
      if (r2.status !== 206) throw new Error("expected 206");
      await r2.text();
      await new Promise((r) => server.close(r));
      globalThis.gc?.();
      await new Promise((r) => setTimeout(r, 20));
      globalThis.gc?.();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  `;
  const run = spawnSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", script], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(run.status, 0, `expected zero GC EBADF crash; stderr=${run.stderr}`);
  assert.equal(/EBADF|Closing file descriptor|FileHandle/i.test(run.stderr), false, `unexpected fd warning: ${run.stderr}`);
});
