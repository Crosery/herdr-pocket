import assert from "node:assert/strict";
import { test } from "node:test";
import type { Agent, Device } from "@herdr-pocket/protocol";
import {
  computeArrowStepAcrossTokens,
  findStagedAttachmentTokens,
  snapCollapsedCaretOutsideTokens,
} from "../src/lib/chatImages.ts";
import {
  buildPaletteAgentEntries,
  cwdTail,
  filterPaletteItems,
  paletteMatches,
  paletteQueryWords,
} from "../src/shell/paletteAgents.ts";

// ------------------------------------------------------------------ composer: atomic ←/→ over pills

const IMG1 = "[图片 #1]";
const IMG2 = "[图片 #2]";
const FILE1 = "[文件 #1]";
const staged = (...t: string[]) => new Set(t);

function step(text: string, a: number, b: number, dir: "left" | "right", shift = false, selDir: "forward" | "backward" | "none" = "none", allowed = staged(IMG1, IMG2, FILE1)) {
  return computeArrowStepAcrossTokens(text, findStagedAttachmentTokens(text, allowed), a, b, dir, shift, selDir);
}

test("staged token discovery skips literal, non-staged placeholders", () => {
  const text = `看 ${IMG1} 和 [图片 #99] ${FILE1}`;
  const toks = findStagedAttachmentTokens(text, staged(IMG1, FILE1));
  assert.deepEqual(toks.map((t) => t.token), [IMG1, FILE1]);
  assert.equal(text.slice(toks[0]!.start, toks[0]!.end), IMG1);
  assert.deepEqual(findStagedAttachmentTokens(text, staged()), []);
  assert.deepEqual(findStagedAttachmentTokens("no tokens", staged(IMG1)), []);
});

test("collapsed ←/→ jumps a whole pill in ONE keypress (ASCII and CJK neighbours)", () => {
  for (const [pre, post] of [["ab ", " cd"], ["你好", "世界"], ["", ""]]) {
    const text = `${pre}${IMG1}${post}`;
    const s = pre.length;
    const e = s + IMG1.length;
    assert.deepEqual(step(text, e, e, "left"), { start: s, end: s, direction: "none" }, `← from end (${pre})`);
    assert.deepEqual(step(text, s, s, "right"), { start: e, end: e, direction: "none" }, `→ from start (${pre})`);
    assert.deepEqual(step(text, s + 3, s + 3, "left"), { start: s, end: s, direction: "none" }, "← from inside");
    assert.deepEqual(step(text, s + 3, s + 3, "right"), { start: e, end: e, direction: "none" }, "→ from inside");
    // Ordinary characters keep the native one-step behaviour.
    if (pre) assert.equal(step(text, s, s, "left"), null);
    if (post) assert.equal(step(text, e, e, "right"), null);
  }
});

test("adjacent pills [图片 #1][图片 #2] are crossed one pill per keypress", () => {
  const text = `${IMG1}${IMG2}`;
  const mid = IMG1.length;
  const end = text.length;
  assert.deepEqual(step(text, end, end, "left"), { start: mid, end: mid, direction: "none" });
  assert.deepEqual(step(text, mid, mid, "left"), { start: 0, end: 0, direction: "none" });
  assert.deepEqual(step(text, 0, 0, "right"), { start: mid, end: mid, direction: "none" });
  assert.deepEqual(step(text, mid, mid, "right"), { start: end, end, direction: "none" });
});

test("a range collapses normally, snapping out of a pill when its edge is inside one", () => {
  const text = `ab${IMG1}cd`;
  assert.equal(step(text, 0, 2, "left"), null, "native collapse is already right");
  assert.deepEqual(step(text, 0, 5, "right"), { start: 2 + IMG1.length, end: 2 + IMG1.length, direction: "none" });
  assert.deepEqual(step(text, 5, text.length, "left"), { start: 2, end: 2, direction: "none" });
});

test("Shift+←/→ extends the active selection edge atomically in both directions", () => {
  const text = `ab${IMG1}cd`;
  const s = 2;
  const e = s + IMG1.length;
  assert.deepEqual(step(text, s, s, "right", true), { start: s, end: e, direction: "forward" });
  assert.deepEqual(step(text, e, e, "left", true), { start: s, end: e, direction: "backward" });
  // Forward selection from 0 to s, extend right across the pill.
  assert.deepEqual(step(text, 0, s, "right", true, "forward"), { start: 0, end: e, direction: "forward" });
  // Backward selection (focus at start) moves the start edge left across the pill.
  assert.deepEqual(step(text, e, text.length, "left", true, "backward"), { start: s, end: text.length, direction: "backward" });
  // Shrinking back over the pill lands on the anchor (collapsed).
  assert.deepEqual(step(text, s, e, "left", true, "forward"), { start: s, end: s, direction: "none" });
  // Plain characters: native Shift step.
  assert.equal(step(text, 0, 1, "right", true, "forward"), null);
});

test("non-staged literal [图片 #99] stays normal text for arrows", () => {
  const text = "x[图片 #99]y";
  assert.equal(step(text, 1, 1, "right"), null);
  assert.equal(step(text, 9, 9, "left"), null);
});

test("click/tap snap: a collapsed caret inside a pill moves to the nearer boundary; ranges untouched", () => {
  const text = `ab${IMG1}cd`;
  const toks = findStagedAttachmentTokens(text, staged(IMG1));
  const s = 2;
  const e = s + IMG1.length; // 9
  assert.equal(snapCollapsedCaretOutsideTokens(toks, s + 1, s + 1), s);
  assert.equal(snapCollapsedCaretOutsideTokens(toks, e - 1, e - 1), e);
  assert.equal(snapCollapsedCaretOutsideTokens(toks, s, s), null, "boundary already fine");
  assert.equal(snapCollapsedCaretOutsideTokens(toks, e, e), null);
  assert.equal(snapCollapsedCaretOutsideTokens(toks, s + 1, e - 1), null, "range selection never disturbed");
  // Even-length pill midpoint tie: toward the side the caret came from, else the end.
  const even = `${"[文件 #10]"}`;
  const tk = findStagedAttachmentTokens(even, staged("[文件 #10]"));
  const midpoint = even.length / 2;
  assert.equal(snapCollapsedCaretOutsideTokens(tk, midpoint, midpoint, 0), 0);
  assert.equal(snapCollapsedCaretOutsideTokens(tk, midpoint, midpoint, even.length), even.length);
  assert.equal(snapCollapsedCaretOutsideTokens(tk, midpoint, midpoint), even.length);
});

test("nav-mode snap NEVER traps a rightward caret on the left of a pill (e.g. Option+Right or Ctrl+F from 0)", () => {
  const text = `${IMG1} 你好`;
  const toks = findStagedAttachmentTokens(text, staged(IMG1));
  const e = IMG1.length; // 7
  // Caret was at 0 (left of pill) and keyboard nav landed at 1, 2, or 3 inside `[图片 #1]`:
  // must advance to `e` (right of pill), never bounce back to 0!
  for (const landed of [1, 2, 3, 4, 5, 6]) {
    assert.equal(snapCollapsedCaretOutsideTokens(toks, landed, landed, 0, "nav"), e, `rightward nav landed=${landed}`);
  }
  // Caret was at `e` or past `e` and keyboard nav moved left into pill: must land at 0!
  for (const landed of [1, 2, 3, 4, 5, 6]) {
    assert.equal(snapCollapsedCaretOutsideTokens(toks, landed, landed, e, "nav"), 0, `leftward nav landed=${landed}`);
    assert.equal(snapCollapsedCaretOutsideTokens(toks, landed, landed, e + 1, "nav"), 0, `leftward nav from trailing space landed=${landed}`);
  }
});

// ------------------------------------------------------------------ search palette

const NOW = 10_000_000;
const devices: Record<string, Device> = {
  local: { id: "local", kind: "host", name: "工作站", online: true } as Device,
  remote: { id: "remote", kind: "host", name: "buildbox", online: true } as Device,
};
function agent(p: Partial<Agent> & { key: string }): Agent {
  return {
    deviceId: "local",
    source: "hc",
    localId: p.key,
    harness: "claude-code",
    status: "idle",
    isShell: false,
    updatedAt: NOW - 60_000,
    ...p,
  } as Agent;
}

test("palette Agent rows group by live status like the sidebar, with age, computer, page and cwd tail", () => {
  const list = [
    agent({ key: "a-idle", title: "整理文档", status: "idle", statusSince: NOW - 3 * 3600_000 }),
    agent({ key: "z1", harness: "zsh", title: "zsh", isShell: true, cwd: "/Users/someone/work/app", status: "working", statusSince: NOW - 5 * 60_000 }),
    agent({ key: "z2", harness: "zsh", title: "zsh", isShell: true, cwd: "/home/someone/src/api", deviceId: "remote", status: "working", statusSince: NOW - 2 * 60_000 }),
    agent({
      key: "b1",
      harness: "codex",
      title: "修复登录",
      status: "blocked",
      interaction: { kind: "permission", source: "terminal", prompt: "确认登录方案？" },
      statusSince: NOW - 30_000,
    }),
  ];
  const rows = buildPaletteAgentEntries(list, devices, { localHostId: "local", now: NOW, pageNumberOf: (a) => (a.key === "b1" ? 2 : null) });
  assert.deepEqual(rows.map((r) => r.group), ["待处理", "运行中", "运行中", "空闲"]);
  assert.deepEqual(rows.map((r) => r.meta.agentKey), ["b1", "z2", "z1", "a-idle"], "newest change first within a group");
  const b1 = rows[0]!.meta;
  assert.equal(b1.title, "修复登录", "no 切到： prefix");
  assert.equal(b1.statusLabel, "待处理");
  assert.equal(b1.ageLabel, "刚刚");
  assert.equal(b1.device.label, "本机");
  assert.equal(b1.pageLabel, "第2页");
  assert.equal(b1.cwdTail, null);
  const zshes = rows.filter((r) => r.meta.harness === "zsh").map((r) => r.meta);
  assert.deepEqual(zshes.map((m) => m.cwdTail), ["src/api", "work/app"], "multiple zsh sessions are distinguishable");
  assert.equal(zshes[0]!.device.isLocal, false);
  assert.equal(zshes[0]!.ageLabel, "2分钟");
  assert.equal(rows[3]!.meta.ageLabel, "3小时");
});

test("palette search filters across title, space, host, vendor, cwd and status words; jump mode keeps agents + tabs", () => {
  const list = [
    agent({
      key: "b1",
      harness: "codex",
      title: "修复登录",
      status: "blocked",
      interaction: { kind: "permission", source: "terminal", prompt: "确认登录方案？" },
    }),
    agent({ key: "z2", harness: "zsh", title: "zsh", isShell: true, cwd: "/home/someone/src/api", deviceId: "remote", status: "working" }),
    agent({ key: "i1", title: "写周报", status: "idle" }),
  ];
  const entries = buildPaletteAgentEntries(list, devices, { localHostId: "local", now: NOW });
  const items = [
    ...entries.map((e) => ({ id: e.id, group: e.group, kind: "agent" as const, label: e.meta.title, terms: e.terms })),
    { id: "tab:web", group: "标签", kind: "tab" as const, label: "文档站", hint: "https://docs.example.com" },
    { id: "new-terminal", group: "标签", label: "新建终端", terms: "new terminal" },
    { id: "theme", group: "操作", label: "切换到暗色", terms: "theme" },
  ];
  const ids = (mode: "jump" | "command", q: string, recent: string[] = []) => filterPaletteItems(items, mode, q, recent).map((i) => i.id);
  assert.deepEqual(ids("jump", ""), ["agent:b1", "agent:z2", "agent:i1", "tab:web"]);
  assert.deepEqual(ids("jump", "运行中"), ["agent:z2"]);
  assert.deepEqual(ids("jump", "待处理"), ["agent:b1"]);
  assert.deepEqual(ids("jump", "本机"), ["agent:b1", "agent:i1"]);
  assert.deepEqual(ids("jump", "buildbox"), ["agent:z2"]);
  assert.deepEqual(ids("jump", "codex"), ["agent:b1"]);
  assert.deepEqual(ids("jump", "src/api"), ["agent:z2"]);
  assert.deepEqual(ids("jump", "zsh 运行中"), ["agent:z2"], "every query word must match");
  assert.deepEqual(ids("jump", "docs.example"), ["tab:web"]);
  assert.deepEqual(ids("jump", "新建终端"), [], "commands are not in the jump list");
  assert.deepEqual(ids("command", "新建"), ["new-terminal"]);
  assert.deepEqual(ids("command", "", ["theme", "agent:b1"]).slice(0, 2), ["recent:theme", "agent:b1"], "recents list commands, not agents");
  assert.deepEqual(paletteQueryWords("  Zsh   运行中 "), ["zsh", "运行中"]);
  assert.equal(paletteMatches("ZSH · 运行中", ["zsh"]), true);
  assert.equal(cwdTail("/Users/someone"), "~");
  assert.equal(cwdTail("C:\\Users\\someone\\proj\\web"), "proj/web");
  assert.equal(cwdTail(undefined), null);
});
