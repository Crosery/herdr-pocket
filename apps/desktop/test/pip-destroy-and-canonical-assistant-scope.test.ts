import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ASSISTANT_CU_AGENT_KEY,
  isAssistantPortalAgentKey,
  selectFloatingAiBrowserItems,
} from "../src/lib/aiBrowserPip.ts";

describe("Canonical Assistant PiP isolation & X destroy-on-close", () => {
  test("recognizes all canonical assistant scope keys and blocks leakage onto terminal tabs across all ownerships", () => {
    assert.equal(isAssistantPortalAgentKey("__assistant__"), true);
    assert.equal(isAssistantPortalAgentKey("host-a/__assistant__"), true);
    assert.equal(isAssistantPortalAgentKey("host-a/hc:__assistant__"), true);
    assert.equal(isAssistantPortalAgentKey("host-a/hc:t4kr"), false);
    assert.equal(isAssistantPortalAgentKey(undefined), false);

    const terminalPortal = {
      id: "ptl-aib-term-1",
      hostId: "host-a",
      agentKey: "host-a/hc:t4kr",
      aiBrowserSpaceId: "sp-term-1",
      aiBrowserOwnership: "agentWorking",
      updatedAt: 100,
    };
    const hostPrefixedStopped = {
      id: "ptl-cu-asst-stopped",
      hostId: "host-a",
      agentKey: "host-a/__assistant__",
      updatedAt: 500,
      computerUse: { sessionId: "cu-asst-stopped", ownership: "stoppedByPerson", platform: "macos" },
    };
    const hostPrefixedHcBrowser = {
      id: "ptl-aib-asst-hc",
      hostId: "host-a",
      agentKey: "host-a/hc:__assistant__",
      aiBrowserSpaceId: "sp-asst-hc",
      aiBrowserOwnership: "agentHandoff",
      updatedAt: 510,
    };

    const onTerminal = selectFloatingAiBrowserItems({
      portalItems: [hostPrefixedStopped, hostPrefixedHcBrowser, terminalPortal],
      activeTab: { id: "tab-t4kr", kind: "agent", agentKey: "host-a/hc:t4kr" },
      visibleLeaves: [{ id: "leaf-1", content: { kind: "agent", agentKey: "host-a/hc:t4kr" } }],
    });
    assert.deepEqual(onTerminal.items.map((x) => x.id), ["ptl-aib-term-1"]);

    const onAssistant = selectFloatingAiBrowserItems({
      portalItems: [hostPrefixedStopped, hostPrefixedHcBrowser, terminalPortal],
      activeAgentKeys: [ASSISTANT_CU_AGENT_KEY],
      strictScopeOnly: true,
    });
    assert.deepEqual(
      onAssistant.items.map((x) => x.id).sort(),
      ["ptl-aib-asst-hc", "ptl-cu-asst-stopped"],
    );
  });

  test("clicking × on AiBrowserFloatingPiP permanently destroys the portal surface via closePortalSurface", () => {
    const pipSrc = readFileSync(join(process.cwd(), "src/components/AiBrowserFloatingPiP.tsx"), "utf8");
    assert.match(pipSrc, /void closePortalSurface\(activeItem\.hostId, activeItem\.id\)/);
    assert.match(pipSrc, /tooltip="销毁并关闭浮窗"/);
  });
});
