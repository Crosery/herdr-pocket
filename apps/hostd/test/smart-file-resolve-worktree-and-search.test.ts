import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  clearSmartResolveCachesForTest,
  discoverSiblingGitWorktrees,
  FilesError,
  readFileSlice,
  smartResolveFile,
} from "../src/files.ts";
import { detectPaletteSearchTools, searchWorkspaceFiles } from "../src/paletteSearch.ts";

const errCode = (e: unknown) => (e as FilesError)?.code;

test("smartResolveFile heals sibling git worktrees, depth-4 brain artifacts among 200 UUIDs, .works secondary pass, and malformed URIs while strictly blocking secrets", async () => {
  const root = mkdtempSync(join(tmpdir(), "hp-smart-resolve-"));
  try {
    clearSmartResolveCachesForTest();

    // 1. Real temp git repo + sibling git worktree
    const mainRepo = join(root, "main-repo");
    const siblingWt = join(root, "wt-v0336-beta5");
    const wtGitMeta = join(mainRepo, ".git", "worktrees", "wt-v0336-beta5");
    const settingsDir = join(root, "pocket-config");
    const outsideDir = join(root, "outside-untrusted");
    mkdirSync(join(mainRepo, "src"), { recursive: true });
    mkdirSync(join(mainRepo, ".works", "demo"), { recursive: true });
    mkdirSync(join(mainRepo, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(mainRepo, ".ssh"), { recursive: true });
    mkdirSync(join(mainRepo, ".agents", "profile", "credentials"), { recursive: true });
    mkdirSync(wtGitMeta, { recursive: true });
    mkdirSync(join(siblingWt, "docs", "releases"), { recursive: true });
    mkdirSync(settingsDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    writeFileSync(join(wtGitMeta, "gitdir"), `${join(siblingWt, ".git")}\n`);
    writeFileSync(join(siblingWt, ".git"), `gitdir: ${wtGitMeta}\n`);
    writeFileSync(join(siblingWt, "docs", "releases", "v0.3.36-beta.5.md"), "# Release Beta 5\n");
    writeFileSync(join(siblingWt, "docs", "入梦云境.html"), "<!doctype html><h1>入梦云境</h1>");
    writeFileSync(join(mainRepo, "src", "app.ts"), "export const ready = true;\n");
    writeFileSync(join(mainRepo, ".works", "demo", "landing.html"), "<!doctype html><p>works</p>");
    writeFileSync(join(mainRepo, "node_modules", "pkg", "ignored-only.html"), "<html>blocked</html>");
    writeFileSync(join(mainRepo, ".env"), "API_KEY=secret\n");
    writeFileSync(join(mainRepo, ".ssh", "id_ed25519"), "PRIVATE KEY\n");
    writeFileSync(join(mainRepo, ".agents", "profile", "credentials", "vault.json"), '{"s":1}\n');
    writeFileSync(join(settingsDir, "hostd.json"), '{"token":"placeholder"}\n');
    writeFileSync(join(outsideDir, "secret.txt"), "outside\n");

    // 2. Real brain/ artifact dir with 200 sibling UUID subdirs; target sits at depth 4 inside the newest UUID dir
    const fakeBrain = join(root, "brain");
    mkdirSync(fakeBrain, { recursive: true });
    const oldTime = new Date(Date.now() - 3600_000);
    for (let i = 0; i < 200; i += 1) {
      const uuidDir = join(fakeBrain, `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
      mkdirSync(uuidDir, { recursive: true });
      utimesSync(uuidDir, oldTime, oldTime);
    }
    const newestUuid = join(fakeBrain, "00000000-0000-4000-8000-000000000199");
    const deepMediaDir = join(newestUuid, "scratch", "accept_media", "h5");
    mkdirSync(deepMediaDir, { recursive: true });
    writeFileSync(join(deepMediaDir, "clip.mp4"), Buffer.from("00000018ftypmp42", "utf8"));
    const freshTime = new Date(Date.now() + 60_000);
    utimesSync(newestUuid, freshTime, freshTime);

    const opts = {
      extraRoots: [fakeBrain, siblingWt],
      privateDirs: [settingsDir],
    };

    // Zero-subprocess sibling git worktree discovery finds siblingWt from mainRepo and mainRepo from siblingWt
    const fromMain = await discoverSiblingGitWorktrees(mainRepo);
    assert.ok(fromMain.some((p) => p.endsWith("wt-v0336-beta5")));
    const fromWt = await discoverSiblingGitWorktrees(siblingWt);
    assert.ok(fromWt.some((p) => p.endsWith("main-repo")));

    // Sibling worktree resolution from mainRepo cwd
    const betaDoc = await readFileSlice(mainRepo, { path: "v0.3.36-beta.5.md" }, opts);
    assert.ok(betaDoc.text?.includes("Release Beta 5"));
    assert.ok(betaDoc.resolvedPath?.endsWith("v0.3.36-beta.5.md"));

    // Percent-encoded CJK bare filename without file:// scheme resolved in sibling worktree
    const cjkHtml = await readFileSlice(mainRepo, { path: "%E5%85%A5%E6%A2%A6%E4%BA%91%E5%A2%83.html" }, opts);
    assert.ok(cjkHtml.text?.includes("入梦云境"));

    // Depth-4 brain/<uuid>/scratch/accept_media/h5/clip.mp4 found among 200 sibling UUID dirs
    const clipHit = await smartResolveFile(mainRepo, "scratch/accept_media/h5/clip.mp4", opts);
    assert.ok(clipHit.real.endsWith("clip.mp4"));

    // Secondary `.works` output directory pass
    const worksHit = await readFileSlice(mainRepo, { path: "landing.html" }, opts);
    assert.ok(worksHit.text?.includes("works"));

    // Malformed 2-slash file:// + #anchor + :line-endLine + CJK punctuation
    const absApp = join(mainRepo, "src", "app.ts");
    const twoSlash = `file://${absApp.replace(/^\/+/, "")}#section`;
    const r1 = await readFileSlice(mainRepo, { path: twoSlash }, opts);
    assert.ok(r1.text?.includes("ready = true"));
    const r2 = await readFileSlice(mainRepo, { path: "src/app.ts:1-2。" }, opts);
    assert.ok(r2.text?.includes("ready = true"));

    // Parent relative `../` resolves when destination stays inside allowed extraRoots
    const relSibling = await readFileSlice(mainRepo, { path: "../wt-v0336-beta5/docs/releases/v0.3.36-beta.5.md" }, opts);
    assert.ok(relSibling.text?.includes("Release Beta 5"));

    // Directory handling: default readFileSlice rejects with bad_request (backward compatibility), allowDirectory returns kind="dir"
    await assert.rejects(readFileSlice(mainRepo, { path: "src" }, opts), (e) => errCode(e) === "bad_request");
    const dirPayload = await readFileSlice(mainRepo, { path: "src", allowDirectory: true }, opts);
    assert.equal(dirPayload.kind, "dir");
    assert.equal(dirPayload.binary, false);
    assert.equal(dirPayload.entries?.[0]?.name, "app.ts");

    // Security boundaries MUST stay 100% enforced
    await assert.rejects(smartResolveFile(mainRepo, ".env", opts), (e) => errCode(e) === "forbidden");
    await assert.rejects(smartResolveFile(mainRepo, ".ssh/id_ed25519", opts), (e) => errCode(e) === "forbidden");
    await assert.rejects(smartResolveFile(mainRepo, ".agents/profile/credentials/vault.json", opts), (e) => errCode(e) === "forbidden");
    await assert.rejects(smartResolveFile(mainRepo, join(settingsDir, "hostd.json"), opts), (e) => errCode(e) === "forbidden");
    await assert.rejects(smartResolveFile(mainRepo, "../outside-untrusted/secret.txt", opts), (e) => errCode(e) === "forbidden");
    await assert.rejects(smartResolveFile(mainRepo, "ignored-only.html", opts), (e) => errCode(e) === "not_found");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("searchWorkspaceFiles promotes exact filenames first, returns exact UTF-16 content line/column hits, and blocks secrets across native and JS engines", async () => {
  const ws = mkdtempSync(join(tmpdir(), "hp-ws-search-"));
  try {
    mkdirSync(join(ws, "apps", "desktop", "src", "views"), { recursive: true });
    mkdirSync(join(ws, "docs"), { recursive: true });
    mkdirSync(join(ws, "node_modules", "dep"), { recursive: true });
    mkdirSync(join(ws, ".ssh"), { recursive: true });
    mkdirSync(join(ws, ".agents", "demo", "credentials"), { recursive: true });

    writeFileSync(join(ws, "apps", "desktop", "src", "views", "WorkbenchView.tsx"), "export function WorkbenchView() {}\n");
    writeFileSync(join(ws, "apps", "desktop", "src", "views", "WorkbenchViewHelper.tsx"), "export const helper = 1;\n");
    writeFileSync(
      join(ws, "docs", "notes.md"),
      "line one\n中文前缀 TargetNeedle 后缀\nlowercase targetneedle here\n",
    );
    writeFileSync(join(ws, "docs", "bin.dat"), Buffer.from([0x00, 0x01, ...Buffer.from("TargetNeedle"), 0x00]));
    writeFileSync(join(ws, "node_modules", "dep", "WorkbenchView.tsx"), "TargetNeedle\n");
    writeFileSync(join(ws, ".env"), "SECRET=TargetNeedle\n");
    writeFileSync(join(ws, ".ssh", "id_rsa"), "TargetNeedle\n");
    writeFileSync(join(ws, ".agents", "demo", "credentials", "vault.json"), '{"k":"TargetNeedle"}\n');

    const detected = detectPaletteSearchTools();
    const toolConfigs = [
      { label: "native", tools: detected },
      { label: "js-fallback", tools: { fd: null, fzf: null, rg: null } },
    ];

    for (const { label, tools } of toolConfigs) {
      // 1. Filename search: exact filename match ALWAYS ranked #1
      const fileRes = await searchWorkspaceFiles({
        root: ws,
        query: "WorkbenchView.tsx",
        mode: "files",
        limit: 20,
        includeHidden: true,
        tools,
      });
      assert.equal(fileRes.mode, "files", label);
      assert.ok((fileRes.fileHits?.length ?? 0) >= 1, `${label}: expected hits`);
      assert.equal(fileRes.fileHits![0]!.name, "WorkbenchView.tsx", `${label}: exact filename must rank first`);
      assert.equal(fileRes.fileHits![0]!.exact, true, `${label}: exact flag must be true`);
      assert.ok(
        fileRes.fileHits!.every((h) => !h.relPath.includes("node_modules")),
        `${label}: node_modules must be excluded`,
      );

      // Secret files must NEVER be returned
      for (const secretQ of [".env", "id_rsa", "vault.json"]) {
        const sec = await searchWorkspaceFiles({
          root: ws,
          query: secretQ,
          mode: "files",
          limit: 20,
          includeHidden: true,
          tools,
        });
        assert.equal(sec.fileHits?.length ?? 0, 0, `${label}: secret ${secretQ} must not appear`);
      }

      // 2. Full-text content search (case-insensitive)
      const ciRes = await searchWorkspaceFiles({
        root: ws,
        query: "TargetNeedle",
        mode: "content",
        limit: 20,
        caseSensitive: false,
        includeHidden: true,
        tools,
      });
      assert.equal(ciRes.mode, "content", label);
      assert.equal(ciRes.contentHits?.length, 2, `${label}: must match 2 lines and skip binary + secrets + node_modules`);
      const firstHit = ciRes.contentHits![0]!;
      assert.equal(firstHit.relPath, "docs/notes.md", label);
      assert.equal(firstHit.line, 2, label);
      // "中文前缀 " = 5 UTF-16 code units -> 1-based column 6
      assert.equal(firstHit.column, 6, label);
      assert.equal(firstHit.matchStart, 5, label);
      assert.equal(firstHit.matchEnd, 5 + "TargetNeedle".length, label);
      assert.equal(firstHit.text.slice(firstHit.matchStart, firstHit.matchEnd), "TargetNeedle", label);

      // 3. Full-text content search (case-sensitive)
      const csRes = await searchWorkspaceFiles({
        root: ws,
        query: "TargetNeedle",
        mode: "content",
        limit: 20,
        caseSensitive: true,
        includeHidden: true,
        tools,
      });
      assert.equal(csRes.contentHits?.length, 1, `${label}: case-sensitive should return only line 2`);
      assert.equal(csRes.contentHits![0]!.line, 2, label);

      // 4. Adversarial flag-like / regex-special queries must never crash or inject flags
      const adv = await searchWorkspaceFiles({
        root: ws,
        query: "--exec $(whoami) ((([",
        mode: "content",
        limit: 10,
        tools,
      });
      assert.ok(Array.isArray(adv.contentHits), label);
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
