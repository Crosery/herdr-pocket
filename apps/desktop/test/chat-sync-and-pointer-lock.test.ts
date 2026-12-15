import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktopSrc = join(here, "..", "src");

test("ChatUI locks programmatic scroll during pointer-down drag selection and recovers stalled working streams", () => {
  const agentsView = readFileSync(join(desktopSrc, "views", "AgentsView.tsx"), "utf8");
  assert.match(agentsView, /const chatPointerDownRef = useRef\(false\)/);
  assert.match(agentsView, /if \(chatPointerDownRef\.current\) return true;/);
  assert.match(agentsView, /window\.addEventListener\("pointerup", releasePointer, true\)/);
  assert.match(agentsView, /window\.addEventListener\("pointercancel", releasePointer, true\)/);
  assert.match(agentsView, /onPointerDown=\{\(\) => \{\s*chatPointerDownRef\.current = true;/);
  assert.match(agentsView, /const CHAT_WORKING_STREAM_STALL_POLL_MS = 6_000;/);
  assert.match(agentsView, /if \(\(streamLiveRef\.current && !workingStreamStalled\) \|\| !agent\.sessionKey\) return;/);
});

test("PortalRemoteStage clientToNormalized and stageFrameRect align with drawCurrentFrame liveDimsRef", () => {
  const portalStage = readFileSync(join(desktopSrc, "components", "PortalRemoteStage.tsx"), "utf8");
  const c2nStart = portalStage.indexOf("const clientToNormalized =");
  assert.ok(c2nStart > 0, "clientToNormalized must exist");
  const c2nSlice = portalStage.slice(c2nStart, c2nStart + 900);
  assert.match(c2nSlice, /const contentW = liveDimsRef\.current\.w \|\| imgW;/);
  assert.match(c2nSlice, /const contentH = liveDimsRef\.current\.h \|\| imgH;/);
  assert.match(c2nSlice, /contentWidth:\s*contentW/);
  assert.match(c2nSlice, /contentHeight:\s*contentH/);

  const frameRectStart = portalStage.indexOf("const stageFrameRect = computePortalFrameRect");
  assert.ok(frameRectStart > 0, "stageFrameRect must exist");
  const frameRectContext = portalStage.slice(Math.max(0, frameRectStart - 160), frameRectStart + 260);
  assert.match(frameRectContext, /liveDimsRef\.current\.w \|\| imgW/);
  assert.match(frameRectContext, /liveDimsRef\.current\.h \|\| imgH/);
});
