/**
 * Regression guardrails for v0.3.30-beta.2 minimalist Mobile Memory UI polish
 * (`apps/mobile/src/app/assistant-config/memories.tsx`).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";

interface NodeFsApi {
  readFileSync: (p: string | URL, enc: "utf8") => string;
}

const fsSpec = "node:fs";
const nodeFs = (await import(fsSpec)) as NodeFsApi;

function readMobileText(relPath: string): string {
  return nodeFs.readFileSync(new URL(`../${relPath}`, import.meta.url), "utf8");
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

describe("0330-beta2: Minimalist Mobile Memory UI polish", () => {
  test("top summary header shows calm `N 条记忆 · M 条关联` without noisy Rust ms telemetry or StatTag pill wall", () => {
    const src = stripComments(readMobileText("src/app/assistant-config/memories.tsx"));
    assert.match(src, /\{totalNodes\}\s*条记忆\s*·\s*\{totalEdges\}\s*条关联/);
    assert.equal(src.includes("function StatTag"), false, "Noisy top StatTag pill row must be removed");
    assert.equal(src.includes("lastQueryMs.toFixed"), false, "Noisy query ms latency readout must be removed from primary UI");
    assert.equal(src.includes("正在沿关联图谱检索"), false, "Search status must stay concise and calm");
  });

  test("list cards stay clean (1-line title + pin icon + 1-line preview + 1 minimal meta line, zero score debug decimals or multi-pill rows)", () => {
    const src = stripComments(readMobileText("src/app/assistant-config/memories.tsx"));
    const rowStart = src.indexOf("function MemoryRowCard(");
    const rowEnd = src.indexOf("function MemoryDetailSheet(");
    assert.ok(rowStart > 0 && rowEnd > rowStart);
    const rowBody = src.slice(rowStart, rowEnd);

    assert.equal(rowBody.includes("<Pill "), false, "MemoryRowCard must NOT render multi-pill badge rows");
    assert.equal(rowBody.includes("formatMemoryScorePercent"), false, "MemoryRowCard must NOT render score percentages/decimals");
    assert.equal(rowBody.includes("活跃 "), false, "MemoryRowCard must NOT render debug telemetry counters");
    assert.match(rowBody, /hit\.hop === 0 \? "直连" : "联想"/);
    assert.match(rowBody, /numberOfLines=\{1\}/);
  });

  test("detail sheet keeps clean body + 1 quiet meta line + neighbors and collapses salience/confidence/evolution under `更多信息` without essay walls", () => {
    const src = stripComments(readMobileText("src/app/assistant-config/memories.tsx"));
    const detailStart = src.indexOf("function MemoryDetailSheet(");
    const detailEnd = src.indexOf("function MemoryEditorSheet(");
    assert.ok(detailStart > 0 && detailEnd > detailStart);
    const detailBody = src.slice(detailStart, detailEnd);

    assert.match(detailBody, /const \[detailsOpen, setDetailsOpen\] = useState\(false\);/);
    assert.match(detailBody, /更多信息/);
    assert.match(detailBody, /\{detailsOpen \?/);
    assert.equal(detailBody.includes("<Pill "), false, "Detail sheet must use 1 quiet meta line instead of 5-pill badge cluster");
    assert.equal(
      detailBody.includes("当前明确说的话始终优先于旧推断"),
      false,
      "Verbose explanatory essay wall must be removed from visible Detail Sheet",
    );
    assert.equal(detailBody.includes("强度 "), false, "Neighbor chips must omit noisy weight percentages");
  });
});
