import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import {
  detectPaletteSearchTools,
  extractReadableTranscriptSnippet,
  runPaletteSearch,
  scoreFuzzyPath,
  searchWorkspaceFiles,
} from "../src/paletteSearch.ts";

function makeTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "hp-palette-search-"));
  mkdirSync(join(dir, "apps/desktop/src/lib"), { recursive: true });
  mkdirSync(join(dir, "apps/hostd/src"), { recursive: true });
  mkdirSync(join(dir, ".git"), { recursive: true });
  mkdirSync(join(dir, "node_modules/fake-pkg"), { recursive: true });
  writeFileSync(join(dir, "apps/desktop/src/lib/terminalIme.ts"), "export const ime = 1;\n");
  writeFileSync(join(dir, "apps/desktop/src/lib/chatLayoutTelemetry.ts"), "export const gap = 2;\n");
  writeFileSync(join(dir, "apps/hostd/src/paletteSearch.ts"), "export const search = 3;\n");
  writeFileSync(join(dir, ".git/config"), "[core]\n");
  writeFileSync(join(dir, "node_modules/fake-pkg/terminalIme.ts"), "should be excluded\n");
  return dir;
}

test("paletteSearch uses real fd+fzf when installed, excludes .git/node_modules, and finishes fast", async () => {
  const dir = makeTempWorkspace();
  try {
    const tools = detectPaletteSearchTools();
    const res = await searchWorkspaceFiles(
      [{ agentKey: "dev1/hc:t1", root: dir }],
      "tmime",
      10,
      tools,
      1_500,
    );
    assert.ok(res.hits.length >= 1, "expected fuzzy hit for tmime -> terminalIme.ts");
    assert.equal(res.hits[0]!.relPath, "apps/desktop/src/lib/terminalIme.ts");
    assert.ok(
      res.hits.every((h) => !h.relPath.includes("node_modules") && !h.relPath.includes(".git")),
      "must exclude .git and node_modules",
    );
    if (tools.fd && tools.fzf) {
      assert.equal(res.engine, "fd+fzf");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("paletteSearch falls back cleanly to pure JS walk when fd/fzf/rg binaries are absent", async () => {
  const dir = makeTempWorkspace();
  try {
    const res = await runPaletteSearch({
      q: "chatLayout",
      scope: "files",
      limit: 10,
      roots: [{ agentKey: "dev1/hc:t1", root: dir }],
      liveTranscripts: [],
      liveBySessionKey: new Map(),
      tools: { fd: null, fzf: null, rg: null },
    });
    assert.equal(res.engine, "js");
    assert.equal(res.fileHits.length, 1);
    assert.equal(res.fileHits[0]!.relPath, "apps/desktop/src/lib/chatLayoutTelemetry.ts");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("paletteSearch searches live JSONL transcripts via rg + scoped Uniflo and deduplicates cleanly", async () => {
  const dir = makeTempWorkspace();
  const transcriptPath = join(dir, "live-session.jsonl");
  writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ type: "user_message", ts: 1700000001000, text: "排查 overscroll_bottom_void 底部空白问题" }),
      JSON.stringify({ type: "assistant_message", ts: 1700000002000, text: "已定位到 overscroll_bottom_void 需要 clamp scrollTop" }),
    ].join("\n") + "\n",
  );
  const liveAgent = {
    key: "dev1/hc:t1",
    deviceId: "dev1",
    source: "hc",
    localId: "t1",
    harness: "claude",
    status: "working",
    title: "修复底部空白",
    cwd: dir,
    sessionKey: "claude:sess-1",
    updatedAt: Date.now(),
  } as Agent;

  const filtersSeen: Array<string | undefined> = [];
  try {
    const res = await runPaletteSearch({
      q: "overscroll_bottom_void",
      scope: "all",
      limit: 12,
      roots: [{ agentKey: liveAgent.key, root: dir }],
      liveTranscripts: [
        {
          agentKey: liveAgent.key,
          sessionKey: "claude:sess-1",
          harness: "claude",
          title: liveAgent.title,
          cwd: dir,
          filePath: transcriptPath,
        },
      ],
      liveBySessionKey: new Map([["claude:sess-1", liveAgent]]),
      unifloSearch: async (_q, _limit, filter) => {
        filtersSeen.push(filter);
        return {
          total: 2,
          results: [
            {
              session: "claude:sess-1",
              harness: "claude",
              title: "修复底部空白",
              cwd: dir,
              updatedAt: 1700000002000,
              hits: [{ event: "ev1", kind: "assistant_message", ts: 1700000002000, snippet: "已定位到 overscroll_bottom_void 需要 clamp scrollTop" }],
            },
            {
              session: "codex:sess-hist",
              harness: "codex",
              title: "历史会话",
              cwd: dir,
              updatedAt: 1700000000000,
              hits: [{ event: "ev2", kind: "user_message", ts: 1700000000000, snippet: "历史记录也有 overscroll_bottom_void 报告" }],
            },
          ],
        };
      },
    });
    assert.deepEqual(filtersSeen, ["since:7d"], "must scope Uniflo search to since:7d first for sub-150ms latency");
    assert.ok(res.contentHits.length >= 2, "must combine live rg and historical uniflo hits");
    assert.ok(res.contentHits.some((h) => h.agentKey === "dev1/hc:t1" && h.snippet.includes("overscroll_bottom_void")));
    assert.ok(res.contentHits.some((h) => h.sessionKey === "codex:sess-hist" && !h.agentKey));
    // Verify deduplication of identical snippet between live_rg and uniflo
    const exactDupes = res.contentHits.filter(
      (h) => h.sessionKey === "claude:sess-1" && h.snippet === "已定位到 overscroll_bottom_void 需要 clamp scrollTop",
    );
    assert.equal(exactDupes.length, 1, "identical live_rg and uniflo snippets must deduplicate");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("paletteSearch safely handles adversarial flag-like queries, shell metacharacters, and 40-way concurrent bursts", async () => {
  const dir = makeTempWorkspace();
  try {
    const adversarialQueries = [
      "--exec rm -rf /",
      "-e foo $(whoami) `id` ; ls",
      "../../etc/passwd",
      "a".repeat(500),
      "((((((((((reDoS",
    ];
    for (const q of adversarialQueries) {
      const res = await runPaletteSearch({
        q,
        scope: "all",
        limit: 8,
        roots: [{ agentKey: "dev1/hc:t1", root: dir }],
        liveTranscripts: [],
        liveBySessionKey: new Map(),
      });
      assert.ok(Array.isArray(res.fileHits) && Array.isArray(res.contentHits));
      assert.ok(res.fileHits.every((h) => !h.relPath.startsWith("..")));
    }

    // 40-way concurrent burst must stay bounded via semaphore and never crash.
    const burst = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        runPaletteSearch({
          q: i % 2 === 0 ? "terminalIme" : "palette",
          scope: "files",
          limit: 5,
          roots: [{ agentKey: "dev1/hc:t1", root: dir }],
          liveTranscripts: [],
          liveBySessionKey: new Map(),
        }),
      ),
    );
    assert.equal(burst.length, 40);
    assert.ok(burst.every((r) => r.fileHits.length >= 1));

    // Snippet extractor & fuzzy scorer sanity
    const snip = extractReadableTranscriptSnippet(
      JSON.stringify({ type: "assistant", text: "Hello world " + "x".repeat(400) + " TARGET_TOKEN tail" }),
      "TARGET_TOKEN",
    );
    assert.ok(snip.snippet.includes("TARGET_TOKEN"));
    assert.ok(snip.snippet.length <= 222);
    assert.ok(scoreFuzzyPath("tmime", "apps/desktop/src/lib/terminalIme.ts") > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
