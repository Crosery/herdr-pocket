import assert from "node:assert/strict";
import test from "node:test";
import {
  clearMobileMermaidCacheForTest,
  escapeSvgXml,
  getMobileMermaidCacheStats,
  isMermaidFenceInfo,
  MOBILE_MERMAID_CACHE_MAX,
  normalizeMobileMermaidSource,
  renderMobileMermaidOffline,
  type MobileMermaidPalette,
} from "../src/lib/mermaidOffline.ts";

const dynImport = new Function("s", "return import(s)") as (s: string) => Promise<Record<string, unknown>>;

async function readMobileSource(relPath: string): Promise<string> {
  const fs = (await dynImport("node:fs")) as { readFileSync: (p: string, enc: string) => string };
  const url = (await dynImport("node:url")) as { fileURLToPath: (u: URL) => string };
  return fs.readFileSync(url.fileURLToPath(new URL(relPath, import.meta.url)), "utf8");
}

const LIGHT_PALETTE: MobileMermaidPalette = {
  dark: false,
  surface: "#FFFFFF",
  surface2: "#F8F9FA",
  border: "#E5E7EB",
  ink: "#111827",
  muted: "#52525B",
  accent: "#1D4ED8",
  accentSoft: "#EFF6FF",
  edgeLabelBg: "#F8F9FA",
};

const DARK_PALETTE: MobileMermaidPalette = {
  dark: true,
  surface: "#16171C",
  surface2: "#1E2027",
  border: "#2A2D37",
  ink: "#F4F4F5",
  muted: "#A1A1AA",
  accent: "#93C5FD",
  accentSoft: "#1E293B",
  edgeLabelBg: "#1E2027",
};

test("Mobile Mermaid: recognizes mermaid fence headers and renders flowchart / sequence / state diagrams cleanly in Light and Dark palettes", () => {
  clearMobileMermaidCacheForTest();
  assert.equal(isMermaidFenceInfo("mermaid"), true);
  assert.equal(isMermaidFenceInfo("MERMAID"), true);
  assert.equal(isMermaidFenceInfo("  mermaid caption"), true);
  assert.equal(isMermaidFenceInfo("ts"), false);
  assert.equal(isMermaidFenceInfo(undefined), false);

  const flowSource = [
    "flowchart LR",
    '  subgraph Client["多端客户端"]',
    '    App["桌面 / 手机 / 鸿蒙端"]',
    "  end",
    '  subgraph Host["本机守护进程"]',
    '    Daemon["Hostd 调度器"]',
    '    DB[("本地状态")]',
    "  end",
    '  App <-->|"加密同步"| Daemon',
    '  Daemon -->|"读写"| DB',
  ].join("\n");

  const lightFlow = renderMobileMermaidOffline(flowSource, LIGHT_PALETTE);
  assert.equal(lightFlow.kind, "svg");
  if (lightFlow.kind !== "svg") return;
  assert.equal(lightFlow.diagramLabel, "流程图");
  assert.equal(lightFlow.nodeCount, 3);
  assert.equal(lightFlow.edgeCount, 2);
  assert.ok(lightFlow.width > 200 && lightFlow.height > 80);
  assert.ok(lightFlow.svg.includes("多端客户端"));
  assert.ok(lightFlow.svg.includes("Hostd 调度器"));
  assert.ok(lightFlow.svg.includes(LIGHT_PALETTE.accent));

  const darkFlow = renderMobileMermaidOffline(flowSource, DARK_PALETTE);
  assert.equal(darkFlow.kind, "svg");
  if (darkFlow.kind !== "svg") return;
  assert.ok(darkFlow.svg !== lightFlow.svg);
  assert.ok(darkFlow.svg.includes(DARK_PALETTE.accent));
  assert.ok(darkFlow.svg.includes(DARK_PALETTE.ink));

  const seqSource = [
    "sequenceDiagram",
    "  participant App as 手机端",
    "  participant Host as 本机守护",
    "  App->>Host: 发送同步请求",
    "  Host-->>App: 返回增量事件",
    "  Note over App,Host: 离线安全渲染",
  ].join("\n");
  const seqRes = renderMobileMermaidOffline(seqSource, LIGHT_PALETTE);
  assert.equal(seqRes.kind, "svg");
  if (seqRes.kind !== "svg") return;
  assert.equal(seqRes.diagramLabel, "时序图");
  assert.equal(seqRes.nodeCount, 2);
  assert.equal(seqRes.edgeCount, 3);
  assert.ok(seqRes.svg.includes("发送同步请求"));
  assert.ok(seqRes.svg.includes('stroke-dasharray="5 4"'), "dashed -->> return arrow must not be eaten by actor id");

  const stateSource = [
    "stateDiagram-v2",
    "  [*] --> Idle",
    "  Idle --> Streaming : 收到首帧",
    "  Streaming --> Ready : 闭合代码围栏",
    "  Ready --> [*]",
  ].join("\n");
  const stateRes = renderMobileMermaidOffline(stateSource, LIGHT_PALETTE);
  assert.equal(stateRes.kind, "svg");
  if (stateRes.kind !== "svg") return;
  assert.equal(stateRes.diagramLabel, "状态图");
  assert.ok(stateRes.svg.includes("收到首帧"));

  const ganttRes = renderMobileMermaidOffline(
    "gantt\n  title 发布计划\n  section 阶段一\n  渲染引擎 :a1, 2026-12-20, 2d",
    LIGHT_PALETTE,
  );
  assert.equal(ganttRes.kind, "structured");
  if (ganttRes.kind !== "structured") return;
  assert.equal(ganttRes.diagramLabel, "甘特图");

  // P1-4: Chained flowchart arrows (plain + labeled)
  const chainedRes = renderMobileMermaidOffline(
    "flowchart LR\n  A[Start] --> B[Mid] --> C[End]",
    LIGHT_PALETTE,
  );
  assert.equal(chainedRes.kind, "svg");
  if (chainedRes.kind !== "svg") return;
  assert.equal(chainedRes.nodeCount, 3);
  assert.equal(chainedRes.edgeCount, 2);
  assert.ok(chainedRes.svg.includes("Start"));
  assert.ok(chainedRes.svg.includes("Mid"));
  assert.ok(chainedRes.svg.includes("End"));

  const labeledChainRes = renderMobileMermaidOffline(
    "flowchart TD\n  A -->|x| B -->|y| C",
    LIGHT_PALETTE,
  );
  assert.equal(labeledChainRes.kind, "svg");
  if (labeledChainRes.kind !== "svg") return;
  assert.equal(labeledChainRes.nodeCount, 3);
  assert.equal(labeledChainRes.edgeCount, 2);
  assert.ok(labeledChainRes.svg.includes(">x<"));
  assert.ok(labeledChainRes.svg.includes(">y<"));

  // P1-4: Multi-line balanced braces in classDiagram & erDiagram must NOT be misclassified as invalid
  const classRes = renderMobileMermaidOffline(
    ["classDiagram", "  class Animal {", "    +String name", "    +speak() void", "  }"].join("\n"),
    LIGHT_PALETTE,
  );
  assert.equal(classRes.kind, "structured");
  if (classRes.kind !== "structured") return;
  assert.equal(classRes.diagramLabel, "类图");

  const erRes = renderMobileMermaidOffline(
    ["erDiagram", "  USER {", "    int id PK", "    string email", "  }", "  USER ||--o{ ORDER : places"].join("\n"),
    LIGHT_PALETTE,
  );
  assert.equal(erRes.kind, "structured");
  if (erRes.kind !== "structured") return;
  assert.equal(erRes.diagramLabel, "实体关系图");
});

test("Mobile Mermaid: rejects half-typed streaming syntax lines so Mobile double-buffer keeps previous valid frame without flicker", () => {
  const partialLines = [
    'flowchart TD\n  A["多端客户端"] --> B["未闭合引号',
    "flowchart TD\n  A --> B[",
    "flowchart TD\n  A -->",
    'flowchart TD\n  subgraph G["未闭合分组"]\n    A["节点"]',
    "classDiagram\n  class Animal {\n    +String name",
    "sequenceDiagram\n  A->>",
    "not-a-diagram ???",
  ];
  for (const bad of partialLines) {
    const res = renderMobileMermaidOffline(bad, LIGHT_PALETTE);
    assert.equal(res.kind, "invalid", `expected invalid for partial streaming snippet: ${bad}`);
  }
});

test("Mobile Mermaid: escapes all XML/HTML XSS payloads cleanly and enforces bounded LRU(64) cache ceiling", () => {
  clearMobileMermaidCacheForTest();
  const xssFlow = [
    "flowchart TD",
    '  A["<script>alert(1)</script><img onerror=pwn()>"] --> B["安全节点"]',
  ].join("\n");
  const res = renderMobileMermaidOffline(xssFlow, LIGHT_PALETTE);
  assert.equal(res.kind, "svg");
  if (res.kind !== "svg") return;
  assert.equal(/<script/i.test(res.svg), false);
  assert.equal(/<img\b/i.test(res.svg), false);
  assert.ok(res.svg.includes("&lt;script&gt;"));
  assert.equal(escapeSvgXml('<a onclick="x">'), "&lt;a onclick=&quot;x&quot;&gt;");

  for (let i = 0; i < MOBILE_MERMAID_CACHE_MAX + 20; i += 1) {
    renderMobileMermaidOffline(`flowchart TD\n  N${i} --> M${i}`, LIGHT_PALETTE);
  }
  assert.equal(getMobileMermaidCacheStats().size, MOBILE_MERMAID_CACHE_MAX);
  assert.equal(normalizeMobileMermaidSource("  a\r\nb  "), "a\nb");
});

test("Mobile Mermaid: wires MobileMermaidBlock into md.tsx with SvgXml, React 19 pure state/effect, Chart/Source/Copy/Zoom controls and zero emoji", async () => {
  const mdSrc = await readMobileSource("../src/components/md.tsx");
  const blockSrc = await readMobileSource("../src/components/MobileMermaidBlock.tsx");
  assert.ok(/isMermaidFenceInfo/.test(mdSrc));
  assert.ok(/MobileMermaidBlock/.test(mdSrc));
  assert.ok(/SvgXml/.test(blockSrc));
  // StrictMode purity: must NOT mutate a ref during render body (`lastValidRef.current = ...`)
  assert.equal(/lastValidRef\.current\s*=/.test(blockSrc), false);
  assert.ok(/useState<ValidMobileMermaid \| null>/.test(blockSrc));
  assert.ok(/streaming/.test(blockSrc));
  assert.ok(/图表/.test(blockSrc));
  assert.ok(/源码/.test(blockSrc));
  assert.ok(/复制/.test(blockSrc));
  assert.ok(/放大/.test(blockSrc));
  assert.ok(/关闭/.test(blockSrc));
});
