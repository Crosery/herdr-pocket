import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, describe, test } from "node:test";
import { DIRECT_PORTAL_FS_PREFIX, DIRECT_PUT_PREFIX, LARGE_PUT_LIMITS } from "@herdr-pocket/protocol";
import {
  FilesError,
  inside,
  isMacDatalessError,
  isPrivateAgentCredentialsPath,
  isPrivateName,
  listFiles,
  looksBinary,
  readFileSlice,
  resolveInside,
  sanitizeRequestedFilePath,
} from "../src/files.ts";
import {
  getGitDiff,
  getGitLog,
  getGitStatus,
  gitCheckout,
  gitCommit,
  gitDiscard,
  gitStage,
  gitUnstage,
  invalidateGitCache,
} from "../src/git.ts";
import { bundleHtmlForRelay, mimeForFilename, PortalFileTicketStore, readChunkForRpc } from "../src/portal/p2pFiles.ts";
import { checkFiles, ChunkedPutManager, KEEP_MS, putLocal, safeName } from "../src/put.ts";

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

describe("files.ts path containment, private-file boundaries, and UTF-8 slicing", () => {
  test("inside, isPrivateName, isPrivateAgentCredentialsPath, and sanitizeRequestedFilePath", () => {
    assert.equal(inside("/work/repo", "/work/repo"), true);
    assert.equal(inside("/work/repo", "/work/repo/src/a.ts"), true);
    assert.equal(inside("/work/repo", "/work/repo2/a.ts"), false, "sibling prefix must not match");
    assert.equal(inside("/work/repo", "/work"), false);

    // Private files blocked; safe .env templates allowed.
    for (const priv of [".env", ".env.local", ".env.production", ".ssh", "id_rsa", "id_ed25519.pub", "tls.pem", "server.key", ".npmrc", ".netrc", ".git-credentials"]) {
      assert.equal(isPrivateName(priv), true, `${priv} must be private`);
    }
    for (const pub of [".env.example", ".env.sample", ".env.template", ".env.dist", "README.md", "index.ts"]) {
      assert.equal(isPrivateName(pub), false, `${pub} must not be private`);
    }

    assert.equal(isPrivateAgentCredentialsPath("/home/user/.agents/credentials/tok.json"), true);
    assert.equal(isPrivateAgentCredentialsPath("C:\\Users\\dev\\.agents\\prod\\credentials\\api.json"), true);
    assert.equal(isPrivateAgentCredentialsPath("/home/user/.agents/skills/demo.md"), false);

    assert.equal(sanitizeRequestedFilePath('  "\u200bfile://localhost/tmp/hello%20world.ts#L10-L25"  '), "/tmp/hello world.ts");
    assert.equal(sanitizeRequestedFilePath("`src/app.ts:42:8`"), "src/app.ts");
    assert.equal(sanitizeRequestedFilePath("file:///tmp/%ZZbad"), "/tmp/%ZZbad");
    assert.equal(sanitizeRequestedFilePath("C:\\src\\a.ts:12"), "C:\\src\\a.ts");
    assert.equal(isMacDatalessError({ errno: -11 }, "darwin"), true);
    assert.equal(isMacDatalessError({ code: "EDEADLK" }, "darwin"), true);
    assert.equal(isMacDatalessError({ errno: -11 }, "linux"), false);
  });

  test("resolveInside & readFileSlice block traversal, symlink escape, privateDirs, and preserve UTF-8 codepoints", async () => {
    const outer = makeTempDir("pocket-files-outer-");
    const root = join(outer, "ws");
    const privDir = join(root, "pocket-cfg");
    mkdirSync(privDir, { recursive: true });
    writeFileSync(join(outer, "outside.txt"), "OUTSIDE");
    writeFileSync(join(root, ".env"), "SECRET=1");
    writeFileSync(join(root, ".env.example"), "SECRET=placeholder\n");
    writeFileSync(join(privDir, "hostd.json"), '{"token":"secret"}');
    symlinkSync(join(outer, "outside.txt"), join(root, "escape-link.txt"));

    // Multi-byte UTF-8 test file: ASCII + 3-byte CJK + 4-byte emoji.
    const utf8Text = "A你好🎉B世界🚀C";
    writeFileSync(join(root, "utf8.txt"), utf8Text, "utf8");
    writeFileSync(join(root, "bin.dat"), Buffer.from([0x41, 0x00, 0x42, 0x43]));
    writeFileSync(join(root, "badutf8.dat"), Buffer.from([0xff, 0xfe, 0xfd]));

    // Blocked paths.
    await assert.rejects(resolveInside(root, "../outside.txt"), (e: unknown) => e instanceof FilesError && e.code === "forbidden");
    await assert.rejects(resolveInside(root, "escape-link.txt"), (e: unknown) => e instanceof FilesError && e.code === "forbidden");
    await assert.rejects(resolveInside(root, ".env"), (e: unknown) => e instanceof FilesError && e.code === "forbidden");
    await assert.rejects(resolveInside(root, "a\0b"), (e: unknown) => e instanceof FilesError && e.code === "bad_request");
    await assert.rejects(resolveInside(root, "a".repeat(4097)), (e: unknown) => e instanceof FilesError && e.code === "bad_request");
    await assert.rejects(
      resolveInside(root, "pocket-cfg/hostd.json", { privateDirs: [privDir] }),
      (e: unknown) => e instanceof FilesError && e.code === "forbidden",
    );

    // Allowed .env.example & listing flags private entries without leaking outside symlinks.
    const ex = await readFileSlice(root, { path: ".env.example" });
    assert.equal(ex.binary, false);
    assert.equal(ex.text, "SECRET=placeholder\n");

    const listing = await listFiles(root, { hidden: true });
    const envEntry = listing.entries.find((e) => e.name === ".env");
    const linkEntry = listing.entries.find((e) => e.name === "escape-link.txt");
    assert.equal(envEntry?.private, true);
    assert.equal(linkEntry?.kind, "link", "escaping symlink must be reported as kind=link, never followed");

    // Binary sniffing & UTF-8 slicing (reconstructing whole file across 4-byte slices yields exact string).
    assert.equal(looksBinary(Buffer.from("hello\0world")), true);
    assert.equal(looksBinary(Buffer.from([0xff, 0xfe])), true);
    assert.equal(looksBinary(Buffer.from(utf8Text, "utf8")), false);

    const binRead = await readFileSlice(root, { path: "bin.dat" });
    assert.equal(binRead.binary, true);
    const badUtf8Read = await readFileSlice(root, { path: "badutf8.dat" });
    assert.equal(badUtf8Read.binary, true);

    let offset = 0;
    let rebuilt = "";
    for (let guard = 0; guard < 20; guard++) {
      const slice = await readFileSlice(root, { path: "utf8.txt", offset, maxBytes: 4 });
      assert.equal(slice.binary, false);
      rebuilt += slice.text ?? "";
      if (!slice.truncated) break;
      offset = slice.offset + slice.bytes;
    }
    assert.equal(rebuilt, utf8Text, "chunked UTF-8 reads must never split or corrupt multi-byte chars");
  });
});

describe("git.ts traversal, flag-injection, and workspace safety", () => {
  test("hermetic git lifecycle handles flag-like & unicode filenames safely while blocking traversal and bad branches", async () => {
    const outer = makeTempDir("pocket-git-");
    const repo = join(outer, "repo");
    const priv = join(outer, "priv");
    mkdirSync(repo, { recursive: true });
    mkdirSync(priv, { recursive: true });
    writeFileSync(join(outer, "outside.txt"), "OUTSIDE\n");

    const git = (args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    git(["init", "-b", "main"]);
    git(["config", "core.autocrlf", "false"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test User"]);

    // Include filenames starting with `-`, spaces, and unicode.
    const trickyFiles = ["-flag-file.txt", "hello world.txt", "中文文件.md"];
    for (const f of trickyFiles) writeFileSync(join(repo, f), `v1 of ${f}\n`);

    invalidateGitCache();
    const st0 = await getGitStatus(repo);
    assert.equal(st0.isRepo, true);
    assert.equal(st0.unstaged.length, 3);

    // Stage, commit, and inspect log.
    await gitStage(repo, { paths: trickyFiles });
    const committed = await gitCommit(repo, "-m looks like a flag");
    assert.ok(committed.hash.length >= 4);
    assert.equal(committed.subject, "-m looks like a flag");

    const logs = await getGitLog(repo, 10);
    assert.equal(logs.length, 1);
    assert.equal(logs[0]!.subject, "-m looks like a flag");

    // Modify flag-named file -> diff, stage, unstage, discard all work without flag injection.
    writeFileSync(join(repo, "-flag-file.txt"), "v2 content\n");
    const diff = await getGitDiff(repo, { path: "-flag-file.txt" });
    assert.ok(diff.patch.includes("+v2 content"));
    await gitStage(repo, { paths: ["-flag-file.txt"] });
    await gitUnstage(repo, { paths: ["-flag-file.txt"] });
    await gitDiscard(repo, { paths: ["-flag-file.txt"] });
    assert.equal(readFileSync(join(repo, "-flag-file.txt"), "utf8"), "v1 of -flag-file.txt\n");

    // Traversal, invalid commit hashes, privateDirs, and malicious branch names rejected.
    await assert.rejects(getGitDiff(repo, { path: "../outside.txt" }), (e: unknown) => e instanceof FilesError && e.code === "forbidden");
    await assert.rejects(gitStage(repo, { paths: ["../outside.txt"] }), (e: unknown) => e instanceof FilesError && e.code === "forbidden");
    await assert.rejects(getGitDiff(repo, { path: "hello world.txt", commit: "HEAD;id" }), (e: unknown) => e instanceof FilesError && e.code === "bad_request");
    await assert.rejects(getGitStatus(priv, [priv]), (e: unknown) => e instanceof FilesError && e.code === "forbidden");

    for (const badBranch of ["", "-b", "--orphan", "feat bad", "a..b"]) {
      await assert.rejects(
        gitCheckout(repo, { branch: badBranch, create: true }),
        (e: unknown) => e instanceof FilesError && e.code === "bad_request",
      );
    }

    const switched = await gitCheckout(repo, { branch: "feat/safe-branch", create: true });
    assert.equal(switched.branch, "feat/safe-branch");
  });
});

describe("put.ts validation, safeName fuzzing, putLocal pruning, and ChunkedPutManager", () => {
  test("safeName produces traversal-free ASCII filenames across 100 seeded adversarial inputs", () => {
    const rng = createRng(0x51a70006);
    const nasty = [
      "../../etc/passwd",
      "C:\\Windows\\System32\\cmd.exe",
      "....",
      ".hidden",
      "a\0b.png",
      "中文截图 (1).png",
      "   ---...   ",
      "a".repeat(200) + ".txt",
      "image.exe",
    ];
    for (let i = 0; i < 100; i++) {
      const raw = i < nasty.length ? nasty[i] : `${"../".repeat(i % 4)}${String.fromCharCode(32 + Math.floor(rng() * 90)).repeat(10)}.dat`;
      const mime = i % 2 === 0 ? "image/png" : "application/octet-stream";
      const out = safeName(raw, mime, i);
      assert.equal(out.includes("/"), false);
      assert.equal(out.includes("\\"), false);
      assert.equal(out.includes(".."), false);
      assert.equal(out.includes("\0"), false);
      assert.equal(out.startsWith("."), false);
      assert.match(out, /^[A-Za-z0-9][A-Za-z0-9._-]*\.[a-z0-9]+$/);
      if (mime === "image/png") assert.ok(out.endsWith(".png"));
    }
  });

  test("checkFiles validates raster magic bytes, deduplicates names, and rejects malformed/empty payloads", () => {
    const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const validGif = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1");
    const checked = checkFiles([
      { name: "../../shot.png", mime: "image/png", data: validPng.toString("base64") },
      { name: "shot.png", mime: "image/png", data: validPng.toString("base64") },
      { name: "anim.gif", mime: "image/gif", data: validGif.toString("base64") },
    ]);
    assert.deepEqual(
      checked.map((c) => c.name),
      ["shot.png", "shot-2.png", "anim.gif"],
    );

    // Spoofed raster image (plain text claiming to be PNG) rejected.
    assert.throws(() => checkFiles([{ name: "fake.png", mime: "image/png", data: Buffer.from("not-a-png-at-all").toString("base64") }]), /对不上/);
    // Invalid base64 / empty / too many files rejected.
    assert.throws(() => checkFiles([]), /没有收到文件/);
    assert.throws(() => checkFiles([{ name: "a.txt", mime: "text/plain", data: "not!base64!!" }]), /内容不对/);
    assert.throws(() => checkFiles([{ name: "a.txt", mime: "bad mime type", data: "AAAA" }]), /类型格式不对/);
  });

  test("putLocal sanitizes terminal folder, avoids overwrite, and prunes files older than KEEP_MS", async () => {
    const root = makeTempDir("pocket-putlocal-");
    const staleDir = join(root, "old-term");
    mkdirSync(staleDir, { recursive: true });
    const staleFile = join(staleDir, "stale.txt");
    writeFileSync(staleFile, "old");
    const now = Date.now();
    const oldTime = new Date(now - KEEP_MS - 10_000);
    utimesSync(staleFile, oldTime, oldTime);

    const file = { name: "doc.txt", mime: "text/plain", bytes: Buffer.from("hello") };
    const p1 = await putLocal([file], "../../evil-term", root, now);
    const p2 = await putLocal([file], "../../evil-term", root, now);
    assert.equal(inside(root, p1[0]!), true, "terminal path traversal must stay inside root");
    assert.notEqual(p1[0], p2[0], "second upload must not overwrite existing file");
    assert.equal(existsSync(staleFile), false, "file older than KEEP_MS must be pruned");
    if (process.platform !== "win32") {
      assert.equal(statSync(p1[0]!).mode & 0o777, 0o600);
    }
  });

  test("ChunkedPutManager enforces size/chunk bounds, direct HTTP upload, abort cleanup, and finish", async () => {
    const filesRoot = makeTempDir("pocket-chunked-");
    const mgr = new ChunkedPutManager({
      filesDir: () => filesRoot,
      putThroughHc: async (_id, f) => f,
    });
    const srv = createServer((req, res) => {
      void mgr.handleHttpRequest(req, res).then((handled) => {
        if (!handled && !res.writableEnded) res.writeHead(404).end();
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // Invalid totalBytes rejected.
      for (const bad of [0, -10, Number.NaN, Number.POSITIVE_INFINITY, LARGE_PUT_LIMITS.maxFileBytes + 1]) {
        await assert.rejects(
          mgr.begin({ agentKey: "d/herdr:t1", source: "herdr", localId: "t1", name: "a.bin", totalBytes: bad }),
        );
      }

      // Chunked RPC upload roundtrip.
      const s1 = await mgr.begin({ agentKey: "d/herdr:t1", source: "herdr", localId: "t1", name: "data.txt", mime: "text/plain", totalBytes: 10 });
      await assert.rejects(mgr.writeChunk(s1.uploadId, -1, "AAAA"));
      await assert.rejects(mgr.writeChunk(s1.uploadId, 0, "bad!b64"));
      await assert.rejects(mgr.writeChunk("missing-id", 0, "AAAA"));
      const chunkRes = await mgr.writeChunk(s1.uploadId, 0, Buffer.from("0123456789").toString("base64"));
      assert.equal(chunkRes.receivedBytes, 10);
      const finished = await mgr.finish(s1.uploadId);
      assert.equal(readFileSync(finished.path, "utf8"), "0123456789");

      // Direct HTTP upload + method/404/413 checks.
      assert.equal((await fetch(`${base}${DIRECT_PUT_PREFIX}/nope`, { method: "GET" })).status, 405);
      assert.equal((await fetch(`${base}${DIRECT_PUT_PREFIX}/nope`, { method: "POST", body: "hi" })).status, 404);

      const s2 = await mgr.begin({ agentKey: "d/herdr:t1", source: "herdr", localId: "t1", name: "direct.bin", totalBytes: 8 });
      const putOk = await fetch(`${base}${DIRECT_PUT_PREFIX}/${s2.directToken}`, { method: "POST", body: "abcdefgh" });
      assert.equal(putOk.status, 200);
      const fin2 = await mgr.finish(s2.uploadId);
      assert.equal(readFileSync(fin2.path, "utf8"), "abcdefgh");

      // Exceeding declared size + 4096 tolerance fails with 413.
      const s3 = await mgr.begin({ agentKey: "d/herdr:t1", source: "herdr", localId: "t1", name: "tiny.bin", totalBytes: 4 });
      const tooBig = await fetch(`${base}${DIRECT_PUT_PREFIX}/${s3.directToken}`, { method: "POST", body: Buffer.alloc(5000, 0x61) });
      assert.equal(tooBig.status, 413);
      await mgr.abort(s3.uploadId);
    } finally {
      mgr.dispose();
      srv.closeAllConnections();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});

describe("PortalFileTicketStore, readChunkForRpc, and bundleHtmlForRelay", () => {
  test("PortalFileTicketStore enforces virtual-clock TTL, path traversal/private guards, and HTTP 206/416 ranges", async () => {
    const outer = makeTempDir("pocket-portal-");
    const ws = join(outer, "ws");
    const privDir = join(ws, "privcfg");
    mkdirSync(privDir, { recursive: true });
    writeFileSync(join(outer, "outside.txt"), "OUTSIDE");
    writeFileSync(join(ws, "hello.txt"), "0123456789abcdef");
    writeFileSync(join(ws, ".env"), "SECRET=1");
    writeFileSync(join(privDir, "token.txt"), "SECRET=2");
    symlinkSync(join(outer, "outside.txt"), join(ws, "out-link.txt"));

    let now = 1_760_000_000_000;
    const store = new PortalFileTicketStore(() => now);
    const ticket = await store.issueTicket({
      agentCwd: ws,
      path: "hello.txt",
      filesOpts: { privateDirs: [privDir] },
      port: 7421,
      addrs: ["127.0.0.1"],
    });
    assert.equal(mimeForFilename("a.wasm"), "application/wasm");
    assert.equal(mimeForFilename("a.unknownext"), "application/octet-stream");

    // Traversal, symlink escape, private names, privateDirs blocked.
    await assert.rejects(store.resolveCapAsset(ticket.token, "../outside.txt"), (e: unknown) => e instanceof FilesError && e.code === "forbidden");
    await assert.rejects(store.resolveCapAsset(ticket.token, "%2e%2e/outside.txt"), (e: unknown) => e instanceof FilesError && e.code === "forbidden");
    await assert.rejects(store.resolveCapAsset(ticket.token, "out-link.txt"), (e: unknown) => e instanceof FilesError && e.code === "forbidden");
    await assert.rejects(store.resolveCapAsset(ticket.token, ".env"), (e: unknown) => e instanceof FilesError && e.code === "forbidden");
    await assert.rejects(store.resolveCapAsset(ticket.token, "privcfg/token.txt"), (e: unknown) => e instanceof FilesError && e.code === "forbidden");
    await assert.rejects(store.resolveCapAsset(ticket.token, "%ZZ"), (e: unknown) => e instanceof FilesError && e.code === "bad_request");

    // HTTP Range serving (206 valid, 416 unsatisfiable, 405 POST).
    const srv = createServer((req, res) => {
      void store.handleHttpRequest(req, res).then((handled) => {
        if (!handled && !res.writableEnded) res.writeHead(404).end();
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const r206 = await fetch(`${base}${DIRECT_PORTAL_FS_PREFIX}/${ticket.token}/hello.txt`, { headers: { Range: "bytes=2-5" } });
      assert.equal(r206.status, 206);
      assert.equal(await r206.text(), "2345");
      assert.equal(r206.headers.get("content-range"), "bytes 2-5/16");

      const r416 = await fetch(`${base}${DIRECT_PORTAL_FS_PREFIX}/${ticket.token}/hello.txt`, { headers: { Range: "bytes=99-120" } });
      assert.equal(r416.status, 416);

      const r405 = await fetch(`${base}${DIRECT_PORTAL_FS_PREFIX}/${ticket.token}/hello.txt`, { method: "POST" });
      assert.equal(r405.status, 405);

      // Virtual-clock expiry after 30 min -> 404.
      now += 30 * 60_000 + 1;
      const rExpired = await fetch(`${base}${DIRECT_PORTAL_FS_PREFIX}/${ticket.token}/hello.txt`);
      assert.equal(rExpired.status, 404);
    } finally {
      srv.closeAllConnections();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  test("readChunkForRpc and bundleHtmlForRelay enforce boundaries and avoid private/outside inlining", async () => {
    const outer = makeTempDir("pocket-bundle-");
    const ws = join(outer, "ws");
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(outer, "secret.js"), "console.log('LEAK');");
    writeFileSync(join(ws, ".env"), "KEY=LEAK");
    writeFileSync(join(ws, "style.css"), "body { color: pink; }");
    writeFileSync(join(ws, "app.js"), 'const x = "</script>ok";');
    writeFileSync(
      join(ws, "index.html"),
      '<html><head><title>Demo</title><link rel="stylesheet" href="./style.css"></head><body><script src="./app.js"></script><script src="../secret.js"></script><script src="./.env"></script></body></html>',
    );

    const chunk = await readChunkForRpc(ws, { path: "style.css", offset: 0, length: 4 }, {});
    assert.equal(Buffer.from(chunk.base64, "base64").toString("utf8"), "body");
    assert.equal(chunk.eof, false);

    const bundled = await bundleHtmlForRelay(ws, { path: "index.html" }, {});
    assert.equal(bundled.title, "Demo");
    assert.ok(bundled.html.includes("color: pink"));
    assert.ok(bundled.html.includes("<\\/script>ok"));
    assert.equal(bundled.html.includes("LEAK"), false, "outside and .env assets must never be inlined");
    assert.equal(basename(ws), "ws");
  });
});
