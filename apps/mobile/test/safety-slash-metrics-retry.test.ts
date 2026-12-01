import assert from "node:assert/strict";
import test from "node:test";
import { HARNESS_GLYPHS } from "../src/lib/harnessIcons.ts";
import {
  computeKeyboardAvoidingPadding,
  sanitizeKeyboardCoordinates,
} from "../src/lib/keyboardMetrics.ts";
import {
  computeCallControlsGap,
  computeComposerBarMetrics,
  computePopupMaxHeight,
  horizontalPad,
} from "../src/lib/layoutMetrics.ts";
import {
  BUILTIN_SLASH,
  SLASH_CATEGORIES,
  builtinSlashCommands,
  canonicalHarnessId,
  extractSlashQuery,
  matchSlashCommands,
  mergeSlashCommands,
  slashCommandIconKind,
} from "../src/lib/slashCommands.ts";
import { planStreamRetry } from "../src/lib/streamRetry.ts";
import { MOBILE_BUILTIN_THEME_JSON } from "../src/lib/themePresets.ts";

/** Deterministic Mulberry32 PRNG (seeded, zero unseeded randomness). */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// slashCommands.ts
// ---------------------------------------------------------------------------

test("canonicalHarnessId maps aliases, whitespace, and casing deterministically", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["", "generic"],
    ["   ", "generic"],
    ["Claude-Code", "claude"],
    ["  codex-cli ", "codex"],
    ["agy", "antigravity"],
    ["antigravity-cli", "antigravity"],
    ["gemini-cli", "gemini"],
    ["dsh", "dsh"],
    ["DeepSeek", "dsh"],
    ["omp", "omp"],
    ["oh-my-pi", "omp"],
    ["pi", "pi"],
    ["pi-mono", "pi"],
    ["opencode", "opencode"],
    ["kilocode", "opencode"],
    ["crush", "opencode"],
    ["hermes", "hermes"],
    ["grok", "grok"],
    ["codebuddy", "codebuddy"],
    ["workbuddy", "codebuddy"],
    ["cbc", "codebuddy"],
    ["aider", "aider"],
    ["qwen-code", "claude"],
    ["qodercli", "claude"],
    ["minimax-code", "claude"],
    ["custom-unknown", "custom-unknown"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(canonicalHarnessId(input), expected, `input=${input}`);
  }
});

test("builtinSlashCommands and BUILTIN_SLASH maintain uniqueness, shell gating, and /btw + /usage presence", () => {
  assert.deepEqual(builtinSlashCommands("claude", true), []);
  assert.deepEqual(builtinSlashCommands("generic", true), []);

  const validCats = new Set(SLASH_CATEGORIES.map((c) => c.id));
  const harnesses = [
    "claude",
    "codex",
    "gemini",
    "antigravity",
    "omp",
    "pi",
    "dsh",
    "hermes",
    "grok",
    "codebuddy",
    "opencode",
    "aider",
    "unknown-harness",
  ];
  for (const h of harnesses) {
    const cmds = builtinSlashCommands(h, false);
    assert.ok(cmds.length > 0, `${h} has commands`);
    const names = cmds.map((c) => c.name.toLowerCase());
    assert.equal(new Set(names).size, names.length, `duplicate slash commands in ${h}`);
    assert.equal(names.includes("/usage"), true, `${h} includes /usage`);
    assert.equal(names.includes("/btw"), true, `${h} includes /btw`);
    for (const cmd of cmds) {
      assert.ok(cmd.name.startsWith("/"), `${h}: ${cmd.name} starts with /`);
      assert.ok(cmd.description.trim().length > 0, `${h}: ${cmd.name} has description`);
      assert.ok(cmd.category && validCats.has(cmd.category), `${h}: ${cmd.name} has valid category`);
    }
  }

  // BUILTIN_SLASH is deduplicated case-insensitively and non-empty
  assert.ok(BUILTIN_SLASH.length >= 40);
  const allLower = BUILTIN_SLASH.map((c) => c.name.toLowerCase());
  assert.equal(new Set(allLower).size, allLower.length);
});

test("slashCommandIconKind, mergeSlashCommands, extractSlashQuery, and matchSlashCommands", () => {
  assert.equal(slashCommandIconKind({ name: "/usage", description: "u" }), "usage");
  assert.equal(slashCommandIconKind({ name: "\\COMMIT", description: "c" }), "git");
  assert.equal(slashCommandIconKind({ name: "/my-skill", description: "s", category: "skill" }), "skill");
  assert.equal(slashCommandIconKind({ name: "/my-custom", description: "c", category: "custom" }), "custom");
  assert.equal(slashCommandIconKind({ name: "/my-model", description: "m", category: "model" }), "settings");
  assert.equal(slashCommandIconKind({ name: "/my-code", description: "c", category: "code" }), "mcp");
  assert.equal(slashCommandIconKind({ name: "/unknown", description: "x", category: "session" }), "status");

  // Merge overrides case-insensitively while retaining untouched builtins
  const merged = mergeSlashCommands(
    [
      { name: "/help", description: "builtin help", category: "session", source: "builtin" },
      { name: "/plan", description: "builtin plan", category: "code", source: "builtin" },
    ],
    [
      { name: "/HELP", description: "discovered help", source: "project" },
      { name: "/deploy", description: "deploy app", category: "custom", source: "user" },
    ],
  );
  assert.equal(merged.length, 3);
  const help = merged.find((x) => x.name.toLowerCase() === "/help")!;
  assert.equal(help.description, "discovered help");
  assert.equal(help.category, "session");
  assert.equal(help.source, "project");

  // extractSlashQuery edge cases
  assert.equal(extractSlashQuery("/"), "");
  assert.equal(extractSlashQuery("  \t/PlAn"), "plan");
  assert.equal(extractSlashQuery("\\help"), "help");
  assert.equal(extractSlashQuery("/plan now"), null);
  assert.equal(extractSlashQuery("/plan\nnext"), null);
  assert.equal(extractSlashQuery("hello /plan"), null);
  assert.equal(extractSlashQuery(""), null);

  // matchSlashCommands ranking: exact (0) < prefix (1) < substring (2) < description (3), alpha tie-break
  const pool = [
    { name: "/z-desc", description: "triggers plan workflow", category: "code" as const },
    { name: "/replan", description: "re-run", category: "code" as const },
    { name: "/planner", description: "helper", category: "code" as const },
    { name: "/plan", description: "exact", category: "code" as const },
    { name: "/plan-a", description: "prefix a", category: "code" as const },
    { name: "/other", description: "session item", category: "session" as const },
  ];
  const ranked = matchSlashCommands(pool, "/PLAN", "all");
  assert.deepEqual(
    ranked.map((x) => x.name),
    ["/plan", "/plan-a", "/planner", "/replan", "/z-desc"],
  );
  // Category filtering + empty query returns full category pool
  assert.deepEqual(
    matchSlashCommands(pool, "", "session").map((x) => x.name),
    ["/other"],
  );
  assert.deepEqual(matchSlashCommands(pool, "plan", "session"), []);
});

// ---------------------------------------------------------------------------
// keyboardMetrics.ts (Boundary Triples + Seeded Fuzz)
// ---------------------------------------------------------------------------

test("sanitizeKeyboardCoordinates enforces iOS/Android thresholds and boundary triples", () => {
  const winW = 400;
  const winH = 800;

  // Null/undefined/non-finite/non-positive dimensions => invalid
  for (const bad of [
    null,
    undefined,
    {},
    { screenY: 500, width: 0, height: 300 },
    { screenY: 500, width: 400, height: 0 },
    { screenY: 500, width: -10, height: 300 },
    { screenY: 500, width: 400, height: Number.POSITIVE_INFINITY },
    { screenY: Number.NaN, width: 400, height: 300 },
  ]) {
    assert.deepEqual(sanitizeKeyboardCoordinates(bad, winW, winH, "ios"), { kind: "invalid" });
    assert.deepEqual(sanitizeKeyboardCoordinates(bad, winW, winH, "android"), { kind: "invalid" });
  }

  // iOS floating threshold: 0.7 * 400 = 280
  assert.deepEqual(sanitizeKeyboardCoordinates({ screenY: 500, width: 279, height: 300 }, winW, winH, "ios"), {
    kind: "hidden",
  });
  assert.equal(sanitizeKeyboardCoordinates({ screenY: 500, width: 280, height: 300 }, winW, winH, "ios").kind, "shown");

  // iOS off-screen threshold: screenY >= winH - 2 (798) or visibleHeight <= 2
  assert.deepEqual(sanitizeKeyboardCoordinates({ screenY: 798, width: 400, height: 300 }, winW, winH, "ios"), {
    kind: "hidden",
  });
  assert.deepEqual(sanitizeKeyboardCoordinates({ screenY: 797, width: 400, height: 300 }, winW, winH, "ios"), {
    kind: "shown",
    screenY: 797,
    height: 3,
  });

  // iOS max height threshold: 0.82 * 800 = 656
  assert.equal(sanitizeKeyboardCoordinates({ screenY: 144, width: 400, height: 656 }, winW, winH, "ios").kind, "shown");
  assert.deepEqual(sanitizeKeyboardCoordinates({ screenY: 143, width: 400, height: 657 }, winW, winH, "ios"), {
    kind: "invalid",
  });

  // Android screenY === 0 derives screenY = winH - height when height <= 0.82 * winH
  assert.deepEqual(sanitizeKeyboardCoordinates({ screenY: 0, width: 400, height: 300 }, winW, winH, "android"), {
    kind: "shown",
    screenY: 500,
    height: 300,
  });
  assert.deepEqual(sanitizeKeyboardCoordinates({ screenY: 0, width: 400, height: 657 }, winW, winH, "android"), {
    kind: "invalid",
  });
});

test("computeKeyboardAvoidingPadding seeded fuzz maintains bounds and non-collapse across 400 valid frames", () => {
  const rng = createRng(0x6eb0a4d);
  for (let i = 0; i < 400; i++) {
    const winW = 320 + Math.floor(rng() * 700);
    const winH = 520 + Math.floor(rng() * 800);
    const maxKbH = Math.floor(winH * 0.78);
    const kbH = 120 + Math.floor(rng() * Math.max(1, maxKbH - 120));
    const screenY = winH - kbH;
    const platform = rng() > 0.5 ? "ios" : "android";
    const kb = sanitizeKeyboardCoordinates({ screenX: 0, screenY, width: winW, height: kbH }, winW, winH, platform);
    assert.equal(kb.kind, "shown", `trial ${i}`);

    const frameH = 120 + Math.floor(rng() * (winH - 120));
    const frameY = Math.floor(rng() * 140);
    const offset = rng() > 0.8 ? Number.NaN : Math.floor(rng() * 160);
    const pad = computeKeyboardAvoidingPadding({
      frame: { x: 0, y: frameY, width: winW, height: frameH },
      keyboard: kb,
      keyboardVerticalOffset: offset,
      windowHeight: winH,
    });
    assert.ok(Number.isInteger(pad) && pad >= 0, `trial ${i}: pad=${pad}`);
    assert.ok(pad <= kb.height, `trial ${i}: pad ${pad} > kb.height ${kb.height}`);
    const minKeep = frameH >= 260 ? 140 : Math.floor(frameH * 0.35);
    assert.ok(frameH - pad >= minKeep - 1, `trial ${i}: collapsed remaining ${frameH - pad} < ${minKeep}`);
  }
});

// ---------------------------------------------------------------------------
// layoutMetrics.ts (Breakpoints + Seeded Fuzz)
// ---------------------------------------------------------------------------

test("layoutMetrics obeys exact breakpoint triples and seeded viewport invariants", () => {
  // Breakpoint checks for computeCallControlsGap
  assert.equal(computeCallControlsGap(349), 12);
  assert.equal(computeCallControlsGap(350), 22);
  assert.equal(computeCallControlsGap(374), 22);
  assert.equal(computeCallControlsGap(375), 30);
  assert.equal(computeCallControlsGap(399), 30);
  assert.equal(computeCallControlsGap(400), 36);
  assert.equal(computeCallControlsGap(429), 36);
  assert.equal(computeCallControlsGap(430), 40);
  assert.equal(computeCallControlsGap(Number.NaN), 30); // fallback w=390
  assert.equal(computeCallControlsGap(-50), 30);
  assert.equal(computeCallControlsGap(Number.POSITIVE_INFINITY), 30);

  // Composer breakpoints: showModelIcon hidden at 374, shown at 375 (ts=1), hidden at 389 when ts>1.2
  assert.equal(computeComposerBarMetrics(374, 1).showModelIcon, false);
  assert.equal(computeComposerBarMetrics(375, 1).showModelIcon, true);
  assert.equal(computeComposerBarMetrics(389, 1.25).showModelIcon, false);
  assert.equal(computeComposerBarMetrics(390, 1.25).showModelIcon, true);
  assert.equal(computeComposerBarMetrics(599, 1).allowThinkingShrink, true);
  assert.equal(computeComposerBarMetrics(600, 1).allowThinkingShrink, false);

  // computePopupMaxHeight non-finite / negative fallbacks
  assert.equal(computePopupMaxHeight(Number.NaN, 0), computePopupMaxHeight(844, 0));
  assert.equal(computePopupMaxHeight(844, -100), computePopupMaxHeight(844, 0));
  assert.equal(computePopupMaxHeight(844, Number.POSITIVE_INFINITY), computePopupMaxHeight(844, 0));
  assert.equal(computePopupMaxHeight(300, 300), 120);

  // horizontalPad defensive inputs
  assert.equal(horizontalPad(-10, -5), 0);
  assert.equal(horizontalPad(Number.NaN, Number.POSITIVE_INFINITY), 0);
  assert.equal(horizontalPad(12, 20), 20);

  // Seeded fuzz over [320..1200] widths and [0.5..2.0] text scales
  const rng = createRng(0x1a7007);
  for (let i = 0; i < 300; i++) {
    const w = 320 + Math.floor(rng() * 881);
    const ts = 0.5 + rng() * 1.5;
    const m = computeComposerBarMetrics(w, ts);
    const minReq = m.iconBtnSize * 2 + m.modelMinW + m.thinkingMinW + m.itemGap * 4 + m.rightActionReserve;
    assert.ok(minReq <= m.innerCardWidth, `trial ${i} (w=${w}, ts=${ts.toFixed(2)}): ${minReq} > ${m.innerCardWidth}`);
    assert.ok(m.innerCardWidth + m.cardPadX * 2 + 2 + m.outerMargin * 2 <= w, `trial ${i}: outer overflow`);
  }
});

// ---------------------------------------------------------------------------
// streamRetry.ts
// ---------------------------------------------------------------------------

test("planStreamRetry handles terminal codes, host offline state, negative/huge failures, and unknown codes", () => {
  for (const code of ["not_found", "bad_request", "forbidden", "unsupported"]) {
    for (const hostOnline of [true, false]) {
      for (const failures of [0, 5, 100]) {
        assert.deepEqual(planStreamRetry(code, { hostOnline, failures }), {
          retry: false,
          reason: "terminal",
        });
      }
    }
  }

  // Negative failures clamp to 0 => base 3000ms
  assert.deepEqual(planStreamRetry(undefined, { hostOnline: true, failures: -10 }), {
    retry: true,
    delayMs: 3000,
  });
  // Huge / Infinity failures cap cleanly at 30_000ms
  assert.deepEqual(planStreamRetry("timeout", { hostOnline: true, failures: 10_000 }), {
    retry: true,
    delayMs: 30_000,
  });
  assert.deepEqual(planStreamRetry("internal", { hostOnline: false, failures: Number.POSITIVE_INFINITY }), {
    retry: true,
    delayMs: 30_000,
  });
  // Offline while hostOnline=true retries with exponential backoff
  assert.deepEqual(planStreamRetry("offline", { hostOnline: true, failures: 2 }), {
    retry: true,
    delayMs: 12_000,
  });
});

// ---------------------------------------------------------------------------
// harnessIcons.ts & themePresets.ts
// ---------------------------------------------------------------------------

test("HARNESS_GLYPHS entries all contain valid SVG path descriptors", () => {
  const keys = Object.keys(HARNESS_GLYPHS);
  assert.ok(keys.length >= 20);
  for (const k of keys) {
    const paths = HARNESS_GLYPHS[k]!;
    assert.ok(Array.isArray(paths) && paths.length > 0, `harness ${k} has paths`);
    for (const p of paths) {
      assert.ok(typeof p.d === "string" && p.d.trim().length > 0, `harness ${k} path has non-empty d`);
      if (p.fillRule !== undefined) assert.ok(p.fillRule === "evenodd" || p.fillRule === "nonzero");
      if (p.clipRule !== undefined) assert.ok(p.clipRule === "evenodd" || p.clipRule === "nonzero");
      if (p.opacity !== undefined) assert.ok(p.opacity >= 0 && p.opacity <= 1);
    }
  }
});

test("MOBILE_BUILTIN_THEME_JSON packs satisfy schema, unique ids, semver, and valid color tokens", () => {
  assert.ok(MOBILE_BUILTIN_THEME_JSON.length >= 10);
  const seenIds = new Set<string>();
  const colorRe = /^(#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?|rgba?\([^)]+\))$/;
  for (const raw of MOBILE_BUILTIN_THEME_JSON) {
    const pack = raw as {
      schemaVersion: number;
      id: string;
      name: string;
      nameZh: string;
      version: string;
      defaultMode: string;
      modes: string[];
      preview: Record<string, Record<string, string>>;
      variants: Record<string, { tokens: Record<string, string>; terminal: Record<string, string> }>;
    };
    assert.equal(pack.schemaVersion, 1, `pack ${pack.id} schemaVersion`);
    assert.ok(/^[a-z0-9-]+$/.test(pack.id), `pack id format: ${pack.id}`);
    assert.equal(seenIds.has(pack.id), false, `duplicate builtin theme id: ${pack.id}`);
    seenIds.add(pack.id);
    assert.ok(/^\d+\.\d+\.\d+$/.test(pack.version), `pack ${pack.id} semver: ${pack.version}`);
    assert.ok(pack.modes.includes(pack.defaultMode), `pack ${pack.id} defaultMode in modes`);
    for (const m of pack.modes) {
      const variant = pack.variants[m];
      assert.ok(variant, `pack ${pack.id} missing variant ${m}`);
      assert.ok(Object.keys(variant.tokens).length >= 10, `pack ${pack.id}.${m} has tokens`);
      assert.ok(Object.keys(variant.terminal).length >= 10, `pack ${pack.id}.${m} has terminal colors`);
      const coreColorKeys = [
        "page",
        "surface",
        "ink",
        "muted",
        "faint",
        "primary",
        "on-primary",
        "divider",
        "accent-text",
        "accent-soft",
        "lav",
        "lav-soft",
      ];
      for (const ck of coreColorKeys) {
        const val = variant.tokens[ck];
        assert.ok(typeof val === "string" && colorRe.test(val.trim()), `pack ${pack.id}.${m}.tokens.${ck} valid color: ${String(val)}`);
      }
      for (const [k, v] of Object.entries(variant.tokens)) {
        assert.ok(typeof v === "string" && v.trim().length > 0, `pack ${pack.id}.${m}.tokens.${k} non-empty`);
      }
      for (const [k, v] of Object.entries(variant.terminal)) {
        assert.ok(colorRe.test(v.trim()), `pack ${pack.id}.${m}.terminal.${k} invalid color: ${v}`);
      }
      const prev = pack.preview[m];
      assert.ok(prev, `pack ${pack.id} missing preview ${m}`);
      for (const k of ["page", "surface", "primary", "ink", "accent"]) {
        assert.ok(typeof prev[k] === "string" && colorRe.test(prev[k]!), `pack ${pack.id}.preview.${m}.${k}`);
      }
    }
  }
  assert.equal(seenIds.has("minimal-white"), true);
});
