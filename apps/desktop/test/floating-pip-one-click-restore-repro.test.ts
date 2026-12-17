import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

describe("Floating PiP 1-click restore in Workbench & Assistant + Assistant button integrity", () => {
  test("ShellWork topbar renders a 1-click '展开浮窗' restore pill whenever any floating PiP is tucked", () => {
    const src = readFileSync(resolve(ROOT, "src/shell/ShellWork.tsx"), "utf8");
    assert.match(
      src,
      /data-testid="workbench-pip-restore-btn"/,
      "ShellWork topbar must expose a 1-click workbench-pip-restore-btn when any floating PiP is tucked",
    );
    assert.match(
      src,
      /expandAll\(/,
      "Clicking workbench-pip-restore-btn must call expandAll() to immediately restore tucked floating PiPs",
    );
  });

  test("PureAssistantStage restores tucked floating PiPs across assistant, workspace, and unattributed portals with clear '展开浮窗' label", () => {
    const src = readFileSync(resolve(ROOT, "src/components/PureAssistantStage.tsx"), "utf8");
    assert.match(
      src,
      /FLOATING_DOCK_WORKSPACE_KEY/,
      "PureAssistantStage must also inspect FLOATING_DOCK_WORKSPACE_KEY for tucked unattributed AI browser PiPs",
    );
    assert.match(
      src,
      /expandAll\(/,
      "PureAssistantStage restoreTuckedPip must call expandAll() so tucked workspace/assistant PiPs always restore in 1 click",
    );
    assert.match(
      src,
      /展开浮窗/,
      "PureAssistantStage tucked pill label must clearly say '展开浮窗' so the user knows one click restores the floating window",
    );
  });

  test("AiBrowserFloatingPiP expands immediately when clicking anywhere on its collapsed header bar", () => {
    const src = readFileSync(resolve(ROOT, "src/components/AiBrowserFloatingPiP.tsx"), "utf8");
    const headIdx = src.indexOf('className="aib-pip-head"');
    assert.ok(headIdx >= 0);
    const headSlice = src.slice(headIdx, headIdx + 600);
    assert.match(
      headSlice,
      /if\s*\(\s*collapsed\b[\s\S]{0,180}setCollapsed\(\s*false\s*\)/,
      "Clicking the collapsed PiP header bar must immediately expand the floating window in one click",
    );
  });
});
