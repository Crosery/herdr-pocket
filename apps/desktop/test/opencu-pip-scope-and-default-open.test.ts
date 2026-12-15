import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ASSISTANT_CU_AGENT_KEY,
  selectFloatingAiBrowserItems,
} from "../src/lib/aiBrowserPip.ts";

const here = dirname(fileURLToPath(import.meta.url));
const desktopSrc = join(here, "..", "src");

function makeCuPortal(overrides: Record<string, unknown> = {}) {
  return {
    id: "ptl-cu-1",
    hostId: "host-a",
    kind: "window",
    title: "Safari",
    updatedAt: 2000,
    computerUse: {
      sessionId: "cu-1",
      platform: "macos",
      mode: "background",
      ownership: "agentWorking",
      targetApp: "Safari",
    },
    ...overrides,
  };
}

test("Assistant OpenCU floating PiP strictly scopes to Assistant stage and NEVER leaks into unrelated terminal sessions (even on handoff)", () => {
  const assistantWorking = makeCuPortal({
    id: "ptl-cu-asst",
    agentKey: ASSISTANT_CU_AGENT_KEY,
    computerUse: { sessionId: "cu-asst", platform: "macos", mode: "background", ownership: "agentWorking" },
  });
  const assistantHandoff = makeCuPortal({
    id: "ptl-cu-asst-handoff",
    agentKey: ASSISTANT_CU_AGENT_KEY,
    computerUse: { sessionId: "cu-asst-2", platform: "macos", mode: "background", ownership: "agentHandoff" },
  });
  const termACu = makeCuPortal({
    id: "ptl-cu-term-a",
    agentKey: "host-a/hc:tA",
    computerUse: { sessionId: "cu-ta", platform: "macos", mode: "background", ownership: "agentWorking" },
  });
  const termBCu = makeCuPortal({
    id: "ptl-cu-term-b",
    agentKey: "host-a/hc:tB",
    computerUse: { sessionId: "cu-tb", platform: "macos", mode: "background", ownership: "agentWorking" },
  });

  const all = [assistantWorking, assistantHandoff, termACu, termBCu];

  // Viewing Terminal A: ONLY Terminal A's OpenCU surfaces; Assistant (working + handoff) and Terminal B are strictly suppressed.
  const onTermA = selectFloatingAiBrowserItems({
    portalItems: all,
    activeTab: { id: "tab-a", kind: "agent", agentKey: "host-a/hc:tA" },
    visibleLeaves: [{ id: "leaf-a", content: { kind: "agent", agentKey: "host-a/hc:tA" } }],
  });
  assert.deepEqual(onTermA.items.map((x) => x.id), ["ptl-cu-term-a"]);

  // Viewing Assistant stage (strictScopeOnly): ONLY Assistant's OpenCU sessions surface.
  const onAssistant = selectFloatingAiBrowserItems({
    portalItems: all,
    activeAgentKeys: [ASSISTANT_CU_AGENT_KEY],
    strictScopeOnly: true,
  });
  assert.deepEqual(
    onAssistant.items.map((x) => x.id).sort(),
    ["ptl-cu-asst", "ptl-cu-asst-handoff"],
  );
});

test("SessionPortalPiP excludes OpenCU portals when excludeAiBrowser=true (preventing double-count auto-tuck), and PureAssistantStage mounts strictly scoped default-expanded AiBrowserFloatingPiP", () => {
  const sessionPip = readFileSync(join(desktopSrc, "components", "SessionPortalPiP.tsx"), "utf8");
  assert.match(sessionPip, /arr\.filter\(\(it\) => !it\.aiBrowserSpaceId && !it\.computerUse\)/);

  const aibPip = readFileSync(join(desktopSrc, "components", "AiBrowserFloatingPiP.tsx"), "utf8");
  assert.match(aibPip, /const \[collapsed, setCollapsed\] = useState\(false\);/);
  assert.match(aibPip, /lastOpenedPipSigRef\.current = sig;\s*setCollapsed\(false\);/);
  assert.match(aibPip, /strictScopeOnly/);

  const pureStage = readFileSync(join(desktopSrc, "components", "PureAssistantStage.tsx"), "utf8");
  assert.match(pureStage, /<AiBrowserFloatingPiP scopeAgentKeys=\{\[ASSISTANT_CU_AGENT_KEY\]\} strictScopeOnly \/>/);
});
