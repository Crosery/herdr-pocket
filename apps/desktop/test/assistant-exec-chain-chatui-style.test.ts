import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

describe("Desktop AssistantExecChain ChatUI borderless minimal trace parity", () => {
  test("AssistantView formats browser/OpenCU steps readably, collapses consecutive repeats, and uses borderless is-chatui class", () => {
    const viewSrc = readFileSync(join(process.cwd(), "src/views/AssistantView.tsx"), "utf8");
    assert.match(viewSrc, /className=\{`asst-exec-chain is-chatui/);
    assert.match(viewSrc, /function collapseConsecutiveExecSteps\(/);
    assert.match(viewSrc, /function summarizeExecStepsCompact\(/);
    assert.match(viewSrc, /snapshot:\s*"读取页面"/);
    assert.match(viewSrc, /scroll:\s*"滚动页面"/);
    assert.equal(viewSrc.includes("asst-exec-chain is-timeline"), false, "legacy clunky boxed timeline class must not return");

    const cssSrc = readFileSync(join(process.cwd(), "src/styles/assistant-call.css"), "utf8");
    assert.match(cssSrc, /\.asst-exec-chain\.is-chatui\s*\{[\s\S]*?border:\s*0;[\s\S]*?background:\s*transparent;/);
    assert.equal(cssSrc.includes(".asst-exec-node"), false, "legacy chunky circle node icon chrome must stay removed");
  });
});
