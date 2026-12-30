import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, Device, SpaceInfo } from "@herdr-pocket/protocol";
import { buildHostSpaces, spaceColorVars } from "../src/shell/spaceSync.ts";

const devices: Record<string, Device> = {
  mac1: { id: "mac1", name: "Mac", kind: "host", platform: "darwin", online: true, createdAt: 1, lastSeenAt: 1 },
};

const mkAgent = (id: string, where: string, status: Agent["status"]): Agent => ({
  key: `mac1/hc:${id}`,
  localId: id,
  source: "hc",
  deviceId: "mac1",
  harness: "claude",
  title: id,
  where,
  status,
  ...(status === "blocked" ? { interaction: { kind: "permission" as const, source: "terminal" as const, prompt: "Allow action?" } } : {}),
  updatedAt: 100,
});

test("spaceColorVars maps Herdr ansi1..ansi6 and raw hex cleanly", () => {
  assert.deepEqual(spaceColorVars("ansi6"), {
    fg: "#06b6d4",
    bg: "color-mix(in srgb, #06b6d4 18%, transparent)",
  });
  assert.deepEqual(spaceColorVars("#ec4899"), {
    fg: "#ec4899",
    bg: "color-mix(in srgb, #ec4899 18%, transparent)",
  });
  assert.equal(spaceColorVars(undefined), null);
});

test("buildHostSpaces preserves exact Herdr order, empty spaces, colors, and appends orphans", () => {
  const hostSpaces: SpaceInfo[] = [
    { id: "sp1", name: "First", folder: "/a", tabs: 1, terminals: 1, color: "ansi6", active: true },
    { id: "sp2", name: "Empty", folder: "/b", tabs: 0, terminals: 0, color: "ansi3" },
    { id: "sp3", name: "Third", folder: "/c", tabs: 2, terminals: 2, color: "ansi5" },
  ];
  const hostAgents: Agent[] = [
    mkAgent("a3", "Third / tab1", "blocked"),
    mkAgent("a1", "First / tab1", "idle"),
    mkAgent("a4", "Orphan / tab1", "working"),
  ];
  const res = buildHostSpaces("mac1", hostSpaces, hostAgents, devices);
  assert.deepEqual(
    res.map((s) => ({ name: s.name, count: s.count, blocked: s.blocked, best: s.best, color: s.color })),
    [
      { name: "First", count: 1, blocked: 0, best: "idle", color: "ansi6" },
      { name: "Empty", count: 0, blocked: 0, best: "idle", color: "ansi3" },
      { name: "Third", count: 1, blocked: 1, best: "blocked", color: "ansi5" },
      { name: "Orphan", count: 1, blocked: 0, best: "working", color: undefined },
    ],
  );
});

test("buildHostSpaces omits unassigned or unnamed spaces instead of creating an empty-name row", () => {
  const hostSpaces: SpaceInfo[] = [
    { id: "sp-empty-name", name: "   ", folder: "/tmp", tabs: 1, terminals: 1 },
    { id: "sp-real", name: "Workspace", folder: "/work", tabs: 1, terminals: 1, color: "ansi2" },
  ];
  const hostAgents: Agent[] = [
    mkAgent("u1", "", "working"),
    mkAgent("u2", "   ", "blocked"),
    mkAgent("u3", " / tab1", "idle"),
    mkAgent("r1", "Workspace / tab1", "idle"),
  ];
  const res = buildHostSpaces("mac1", hostSpaces, hostAgents, devices);
  assert.deepEqual(
    res.map((s) => ({ name: s.name, count: s.count })),
    [{ name: "Workspace", count: 1 }],
  );
  assert.equal(
    res.some((s) => !s.name.trim()),
    false,
  );
});

test("buildHostSpaces hides empty or bare-shell-only ~ ghost spaces when named spaces exist, while preserving ~ with live AI agents", () => {
  const hostSpaces: SpaceInfo[] = [
    { id: "sp-home", name: "~", folder: "/home/dev", tabs: 1, terminals: 1 },
    { id: "sp-real", name: "Backend", folder: "/work/backend", tabs: 1, terminals: 1 },
  ];
  const bareShellOnly: Agent[] = [
    { ...mkAgent("sh1", "~ / zsh", "idle"), isShell: true },
    mkAgent("r1", "Backend / tab1", "working"),
  ];
  const filtered = buildHostSpaces("mac1", hostSpaces, bareShellOnly, devices);
  assert.deepEqual(
    filtered.map((s) => s.name),
    ["Backend"],
  );

  // Orphan bare shell in `~` must not resurrect a ghost `~` space either
  const orphanShellOnly = buildHostSpaces(
    "mac1",
    [{ id: "sp-real", name: "Backend", folder: "/work/backend", tabs: 1, terminals: 1 }],
    bareShellOnly,
    devices,
  );
  assert.deepEqual(
    orphanShellOnly.map((s) => s.name),
    ["Backend"],
  );

  // When a real non-shell AI agent runs inside `~`, keep `~` visible
  const withRealAi: Agent[] = [
    { ...mkAgent("ai1", "~ / claude", "working"), isShell: false },
    mkAgent("r1", "Backend / tab1", "idle"),
  ];
  const kept = buildHostSpaces("mac1", hostSpaces, withRealAi, devices);
  assert.deepEqual(
    kept.map((s) => s.name),
    ["~", "Backend"],
  );

  // When `~` is the ONLY space on a fresh host, keep it visible
  const onlyHome = buildHostSpaces("mac1", [{ id: "sp-home", name: "~", folder: "/home/dev", tabs: 0, terminals: 0 }], [], devices);
  assert.deepEqual(
    onlyHome.map((s) => s.name),
    ["~"],
  );
});
