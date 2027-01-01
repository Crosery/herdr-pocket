import {
  defineAssistantPlugin,
  type AssistantPluginDefinition,
  type AssistantPluginManifestV1,
} from "../../../packages/protocol/src/public/plugin-sdk.ts";
import manifestJson from "./manifest.json" with { type: "json" };

export const manifest: AssistantPluginManifestV1 = manifestJson as AssistantPluginManifestV1;

type DiagramThemeKey = "pink" | "light" | "dark";

interface DiagramPalette {
  bg: string;
  card: string;
  stroke: string;
  accent: string;
  accentSoft: string;
  ink: string;
  muted: string;
}

const PALETTES: Readonly<Record<DiagramThemeKey, DiagramPalette>> = {
  pink: {
    bg: "#FFF9FB",
    card: "#FFFFFF",
    stroke: "#F2C6D8",
    accent: "#E11D6D",
    accentSoft: "#FCE7F3",
    ink: "#1F2937",
    muted: "#6B7280",
  },
  light: {
    bg: "#F8FAFC",
    card: "#FFFFFF",
    stroke: "#CBD5E1",
    accent: "#2563EB",
    accentSoft: "#DBEAFE",
    ink: "#0F172A",
    muted: "#64748B",
  },
  dark: {
    bg: "#111827",
    card: "#1F2937",
    stroke: "#374151",
    accent: "#F472B6",
    accentSoft: "#4C1D3D",
    ink: "#F9FAFB",
    muted: "#9CA3AF",
  },
};

function escXml(raw: unknown): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function renderFlowchart(
  title: string,
  nodes: Array<{ id?: string; label: string }>,
  pal: DiagramPalette,
): { svg: string; width: number; height: number } {
  const safeNodes = nodes.length > 0 ? nodes.slice(0, 8) : [{ label: "开始" }, { label: "处理" }, { label: "完成" }];
  const boxW = 156;
  const boxH = 54;
  const gap = 42;
  const padX = 28;
  const width = Math.max(460, padX * 2 + safeNodes.length * boxW + (safeNodes.length - 1) * gap);
  const height = 186;
  const y = 84;
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escXml(title)}">`,
    `<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="${pal.accent}"/></marker></defs>`,
    `<rect x="0" y="0" width="${width}" height="${height}" rx="16" fill="${pal.bg}" stroke="${pal.stroke}" stroke-width="2"/>`,
    `<text x="${padX}" y="38" font-family="system-ui, -apple-system, sans-serif" font-size="16" font-weight="700" fill="${pal.ink}">${escXml(title)}</text>`,
  ];

  safeNodes.forEach((node, idx) => {
    const x = padX + idx * (boxW + gap);
    parts.push(
      `<rect x="${x}" y="${y}" width="${boxW}" height="${boxH}" rx="12" fill="${idx === 0 || idx === safeNodes.length - 1 ? pal.accentSoft : pal.card}" stroke="${pal.accent}" stroke-width="2"/>`,
      `<text x="${x + boxW / 2}" y="${y + boxH / 2 + 5}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="13.5" font-weight="600" fill="${pal.ink}">${escXml(node.label.slice(0, 18))}</text>`,
    );
    if (idx < safeNodes.length - 1) {
      const x1 = x + boxW + 4;
      const x2 = x + boxW + gap - 6;
      parts.push(
        `<line x1="${x1}" y1="${y + boxH / 2}" x2="${x2}" y2="${y + boxH / 2}" stroke="${pal.accent}" stroke-width="2.2" marker-end="url(#arrow)"/>`,
      );
    }
  });
  parts.push("</svg>");
  return { svg: parts.join(""), width, height };
}

function renderSequence(
  title: string,
  participants: string[],
  messages: Array<{ from: string; to: string; label: string }>,
  pal: DiagramPalette,
): { svg: string; width: number; height: number } {
  const actors = (participants.length >= 2 ? participants : ["客户端", "中继服务", "插件运行时"]).slice(0, 6);
  const safeMsgs = (
    messages.length > 0
      ? messages
      : [
          { from: actors[0]!, to: actors[1]!, label: "发起调用" },
          { from: actors[1]!, to: actors[actors.length - 1]!, label: "执行插件" },
        ]
  ).slice(0, 10);

  const colW = 170;
  const padX = 40;
  const width = Math.max(480, padX * 2 + actors.length * colW);
  const topY = 64;
  const rowH = 44;
  const height = topY + 56 + safeMsgs.length * rowH + 36;
  const centerX = (idx: number) => padX + idx * colW + colW / 2;
  const actorIndex = new Map(actors.map((a, i) => [a, i] as const));

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escXml(title)}">`,
    `<defs><marker id="seq-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="${pal.accent}"/></marker></defs>`,
    `<rect x="0" y="0" width="${width}" height="${height}" rx="16" fill="${pal.bg}" stroke="${pal.stroke}" stroke-width="2"/>`,
    `<text x="${padX}" y="36" font-family="system-ui, -apple-system, sans-serif" font-size="16" font-weight="700" fill="${pal.ink}">${escXml(title)}</text>`,
  ];

  actors.forEach((actor, idx) => {
    const cx = centerX(idx);
    parts.push(
      `<line x1="${cx}" y1="${topY + 34}" x2="${cx}" y2="${height - 22}" stroke="${pal.stroke}" stroke-width="2" stroke-dasharray="5 5"/>`,
      `<rect x="${cx - 64}" y="${topY}" width="128" height="34" rx="10" fill="${pal.accentSoft}" stroke="${pal.accent}" stroke-width="1.8"/>`,
      `<text x="${cx}" y="${topY + 21}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="13" font-weight="600" fill="${pal.ink}">${escXml(actor.slice(0, 14))}</text>`,
    );
  });

  safeMsgs.forEach((msg, idx) => {
    const y = topY + 62 + idx * rowH;
    const fromIdx = actorIndex.get(msg.from) ?? 0;
    const toIdx = actorIndex.get(msg.to) ?? Math.min(1, actors.length - 1);
    const x1 = centerX(fromIdx);
    const x2 = centerX(toIdx);
    const midX = (x1 + x2) / 2;
    parts.push(
      `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${pal.accent}" stroke-width="2" marker-end="url(#seq-arrow)"/>`,
      `<text x="${midX}" y="${y - 7}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="12" fill="${pal.muted}">${escXml(msg.label.slice(0, 24))}</text>`,
    );
  });

  parts.push("</svg>");
  return { svg: parts.join(""), width, height };
}

function renderBarChart(
  title: string,
  items: Array<{ label: string; value: number }>,
  pal: DiagramPalette,
): { svg: string; width: number; height: number } {
  const safeItems = (
    items.length > 0
      ? items
      : [
          { label: "A", value: 60 },
          { label: "B", value: 85 },
          { label: "C", value: 45 },
        ]
  ).slice(0, 10);
  const maxVal = Math.max(1, ...safeItems.map((i) => Math.max(0, i.value)));
  const width = 560;
  const rowH = 38;
  const height = 74 + safeItems.length * rowH + 22;
  const labelW = 140;
  const barMaxW = width - labelW - 96;

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escXml(title)}">`,
    `<rect x="0" y="0" width="${width}" height="${height}" rx="16" fill="${pal.bg}" stroke="${pal.stroke}" stroke-width="2"/>`,
    `<text x="24" y="38" font-family="system-ui, -apple-system, sans-serif" font-size="16" font-weight="700" fill="${pal.ink}">${escXml(title)}</text>`,
  ];

  safeItems.forEach((item, idx) => {
    const y = 62 + idx * rowH;
    const val = Math.max(0, item.value);
    const barW = Math.max(8, Math.round((val / maxVal) * barMaxW));
    parts.push(
      `<text x="24" y="${y + 18}" font-family="system-ui, -apple-system, sans-serif" font-size="12.5" font-weight="600" fill="${pal.ink}">${escXml(item.label.slice(0, 16))}</text>`,
      `<rect x="${labelW}" y="${y + 4}" width="${barMaxW}" height="20" rx="8" fill="${pal.accentSoft}"/>`,
      `<rect x="${labelW}" y="${y + 4}" width="${barW}" height="20" rx="8" fill="${pal.accent}"/>`,
      `<text x="${labelW + barMaxW + 10}" y="${y + 19}" font-family="monospace" font-size="12" font-weight="700" fill="${pal.muted}">${escXml(String(val))}</text>`,
    );
  });

  parts.push("</svg>");
  return { svg: parts.join(""), width, height };
}

function renderComparison(
  title: string,
  columns: string[],
  rows: Array<{ metric: string; values: string[] }>,
  pal: DiagramPalette,
): { svg: string; width: number; height: number } {
  const cols = (columns.length > 0 ? columns : ["维度", "方案 A", "方案 B"]).slice(0, 5);
  const safeRows = (
    rows.length > 0
      ? rows
      : [
          { metric: "响应速度", values: ["快", "中等"] },
          { metric: "扩展性", values: ["高", "高"] },
        ]
  ).slice(0, 8);
  const colW = 152;
  const padX = 24;
  const width = Math.max(480, padX * 2 + cols.length * colW);
  const rowH = 36;
  const headerY = 58;
  const height = headerY + (safeRows.length + 1) * rowH + 24;

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escXml(title)}">`,
    `<rect x="0" y="0" width="${width}" height="${height}" rx="16" fill="${pal.bg}" stroke="${pal.stroke}" stroke-width="2"/>`,
    `<text x="${padX}" y="36" font-family="system-ui, -apple-system, sans-serif" font-size="16" font-weight="700" fill="${pal.ink}">${escXml(title)}</text>`,
    `<rect x="${padX}" y="${headerY}" width="${width - padX * 2}" height="${rowH}" rx="8" fill="${pal.accentSoft}"/>`,
  ];

  cols.forEach((col, idx) => {
    parts.push(
      `<text x="${padX + idx * colW + 12}" y="${headerY + 23}" font-family="system-ui, -apple-system, sans-serif" font-size="12.5" font-weight="700" fill="${pal.ink}">${escXml(col.slice(0, 16))}</text>`,
    );
  });

  safeRows.forEach((row, rIdx) => {
    const y = headerY + (rIdx + 1) * rowH;
    parts.push(
      `<line x1="${padX}" y1="${y}" x2="${width - padX}" y2="${y}" stroke="${pal.stroke}" stroke-width="1"/>`,
      `<text x="${padX + 12}" y="${y + 23}" font-family="system-ui, -apple-system, sans-serif" font-size="12.5" font-weight="600" fill="${pal.ink}">${escXml(row.metric.slice(0, 16))}</text>`,
    );
    row.values.slice(0, cols.length - 1).forEach((val, vIdx) => {
      parts.push(
        `<text x="${padX + (vIdx + 1) * colW + 12}" y="${y + 23}" font-family="system-ui, -apple-system, sans-serif" font-size="12.5" fill="${pal.muted}">${escXml(val.slice(0, 16))}</text>`,
      );
    });
  });

  parts.push("</svg>");
  return { svg: parts.join(""), width, height };
}

export const plugin: AssistantPluginDefinition = defineAssistantPlugin({
  manifest,
  tools: [
    {
      name: "diagram_render_svg",
      description:
        "离线绘制干净美观的矢量 SVG 图表（flowchart 流程图 / sequence 时序图 / bar 柱状图 / comparison 对比表）并存入媒体资产仓，便于内联展示。",
      input_schema: {
        type: "object",
        properties: {
          type: {
            type: "string",
            enum: ["flowchart", "sequence", "bar", "comparison"],
            description: "图表类型",
          },
          title: { type: "string", description: "图表标题" },
          theme: { type: "string", enum: ["pink", "light", "dark"], description: "可选配色主题" },
          nodes: {
            type: "array",
            description: "flowchart 节点列表",
            items: { type: "object", properties: { id: { type: "string" }, label: { type: "string" } }, required: ["label"] },
          },
          participants: { type: "array", items: { type: "string" }, description: "sequence 参与方列表" },
          messages: {
            type: "array",
            description: "sequence 交互消息列表",
            items: {
              type: "object",
              properties: { from: { type: "string" }, to: { type: "string" }, label: { type: "string" } },
              required: ["from", "to", "label"],
            },
          },
          items: {
            type: "array",
            description: "bar 柱状图数据项",
            items: { type: "object", properties: { label: { type: "string" }, value: { type: "number" } }, required: ["label", "value"] },
          },
          columns: { type: "array", items: { type: "string" }, description: "comparison 表头列" },
          rows: {
            type: "array",
            description: "comparison 对比行",
            items: {
              type: "object",
              properties: { metric: { type: "string" }, values: { type: "array", items: { type: "string" } } },
              required: ["metric", "values"],
            },
          },
        },
        required: ["type", "title"],
      },
      async execute(input, ctx) {
        const type =
          input.type === "flowchart" ||
          input.type === "sequence" ||
          input.type === "bar" ||
          input.type === "comparison"
            ? input.type
            : "flowchart";
        const title = typeof input.title === "string" && input.title.trim() ? input.title.trim().slice(0, 80) : "示意图";
        const rawTheme =
          input.theme === "pink" || input.theme === "light" || input.theme === "dark"
            ? input.theme
            : (ctx.getConfig("defaultTheme") as DiagramThemeKey | undefined);
        const theme: DiagramThemeKey = rawTheme === "light" || rawTheme === "dark" ? rawTheme : "pink";
        const pal = PALETTES[theme];

        let rendered: { svg: string; width: number; height: number };
        if (type === "sequence") {
          const participants = Array.isArray(input.participants)
            ? input.participants.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
            : [];
          const messages = Array.isArray(input.messages)
            ? (input.messages as Array<{ from?: unknown; to?: unknown; label?: unknown }>)
                .filter((m) => typeof m?.from === "string" && typeof m?.to === "string" && typeof m?.label === "string")
                .map((m) => ({ from: String(m.from), to: String(m.to), label: String(m.label) }))
            : [];
          rendered = renderSequence(title, participants, messages, pal);
        } else if (type === "bar") {
          const items = Array.isArray(input.items)
            ? (input.items as Array<{ label?: unknown; value?: unknown }>)
                .filter((it) => typeof it?.label === "string" && typeof it?.value === "number" && Number.isFinite(it.value))
                .map((it) => ({ label: String(it.label), value: Number(it.value) }))
            : [];
          rendered = renderBarChart(title, items, pal);
        } else if (type === "comparison") {
          const columns = Array.isArray(input.columns)
            ? input.columns.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
            : [];
          const rows = Array.isArray(input.rows)
            ? (input.rows as Array<{ metric?: unknown; values?: unknown }>)
                .filter((r) => typeof r?.metric === "string" && Array.isArray(r?.values))
                .map((r) => ({
                  metric: String(r.metric),
                  values: (r.values as unknown[]).map((v) => String(v ?? "")),
                }))
            : [];
          rendered = renderComparison(title, columns, rows, pal);
        } else {
          const nodes = Array.isArray(input.nodes)
            ? (input.nodes as Array<{ id?: unknown; label?: unknown }>)
                .filter((n) => typeof n?.label === "string" && n.label.trim().length > 0)
                .map((n) => ({ id: typeof n.id === "string" ? n.id : undefined, label: String(n.label) }))
            : [];
          rendered = renderFlowchart(title, nodes, pal);
        }

        const asset = await ctx.saveMediaAsset({
          bytes: rendered.svg,
          encoding: "utf8",
          mimeType: "image/svg+xml",
          kind: "svg",
          label: title,
          caption: `${type} · ${title}`,
          width: rendered.width,
          height: rendered.height,
          tags: ["diagram", type, theme],
          metadata: { diagramType: type, theme },
        });

        return {
          out: JSON.stringify({
            ok: true,
            assetId: asset.assetId,
            url: asset.url,
            kind: asset.kind,
            mimeType: asset.mimeType,
            width: rendered.width,
            height: rendered.height,
            diagramType: type,
          }),
          step: `绘制了${type}图表「${title}」`,
          data: {
            assetId: asset.assetId,
            url: asset.url,
            width: rendered.width,
            height: rendered.height,
            diagramType: type,
          },
          media: [asset],
        };
      },
    },
  ],
  promptHint() {
    return "diagram_render_svg（矢量图表绘制：支持 flowchart / sequence / bar / comparison，生成清晰内联 SVG 图表）";
  },
  healthCheck() {
    return { ok: true, state: "ready", message: "本地矢量引擎已就绪" };
  },
});

export default manifest;
