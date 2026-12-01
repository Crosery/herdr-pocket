/**
 * L2 Hermetic Safety-Net Suite: File Previews, ZIP/Office Parsers, Diffs, Drag-Drop & Lightbox Math.
 *
 * Covers: filePreview, gitDiff, openFileTarget, fileDrag, dropPreview, finderDrop,
 * localFileActions, and lightboxZoom with 4-quadrant boundaries and seeded PBT laws.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { deflateRawSync } from "node:zlib";

// Allow running in bare worktrees without node_modules while deferring to real react when installed.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND" && specifier === "react") {
        return { url: "herdr-test-stub:react", shortCircuit: true };
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url === "herdr-test-stub:react") {
      return {
        format: "module",
        shortCircuit: true,
        source: [
          "export function useSyncExternalStore(_sub, getSnap) { return getSnap(); }",
          "export function useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; }",
          "export function useEffect() {}",
          "export function useRef(init) { return { current: init }; }",
          "export function useCallback(fn) { return fn; }",
          "export function useMemo(fn) { return fn(); }",
          "export default { useSyncExternalStore, useState, useEffect, useRef, useCallback, useMemo };",
        ].join("\n"),
      };
    }
    return nextLoad(url, context);
  },
});

const {
  decodeBase64Fast,
  estimatePdfPages,
  formatMediaTimecode,
  parseDelimitedTable,
  parseDocxBuffer,
  parseJsonTable,
  parseLegacyDocFallback,
  parseLegacyXlsBuffer,
  parseOdsBuffer,
  parseOdtBuffer,
  parsePptxBuffer,
  parseRtfText,
  parseXlsxBuffer,
  parseXmlNodes,
  unzipEntries,
} = await import("../src/lib/filePreview.ts");
const { buildSplitDiffRows, parseUnifiedPatch } = await import("../src/lib/gitDiff.ts");
const {
  hasFileJumpModifier,
  looksLikeClickableFilePath,
  parseFileTarget,
  splitFileLineSuffix,
} = await import("../src/lib/openFileTarget.ts");
const {
  PANEL_DRAG_MIME,
  PANE_DRAG_MIME,
  TAB_DRAG_MIME,
  WORKSPACE_FILE_MIME,
  endPaneDrag,
  endPanelDrag,
  endTabDrag,
  endWorkspaceDrag,
  hasPaneDrag,
  hasPanelDrag,
  hasTabDrag,
  hasWorkspaceDrag,
  readPaneDrag,
  readPanelDrag,
  readTabDrag,
  readWorkspaceDrag,
  resolveDropPath,
  startPaneDrag,
  startPanelDrag,
  startTabDrag,
  startWorkspaceDrag,
} = await import("../src/lib/fileDrag.ts");
const {
  MAX_INLINE_VIDEO_PREVIEW_BYTES,
  dropKindOf,
  extensionOf,
  formatDropBytes,
  hydrateAttachment,
  kindBadge,
  looksBinary,
  mediaTypeFor,
  serializeAttachment,
  shouldSkipVideoPreview,
  stageWorkspaceDragItem,
} = await import("../src/lib/dropPreview.ts");
const { collectDroppedFilesSafe, stageOsDraggedItems } = await import("../src/lib/finderDrop.ts");
const {
  canActOnLocalFile,
  isAbsoluteOrHomePath,
  resolveLocalActionTarget,
  revealInFolderLabel,
  revealInFolderShortLabel,
} = await import("../src/lib/localFileActions.ts");
const {
  MAX_ZOOM,
  MIN_ZOOM,
  canPan,
  clampPan,
  clampZoom,
  fitScale,
  formatZoomPercent,
  lightboxKeyAction,
  lightboxMeta,
  stepZoom,
  toggleZoomTarget,
  wheelZoom,
  wrapIndex,
  zoomAround,
} = await import("../src/lib/lightboxZoom.ts");

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Minimal valid ZIP builder (supports method 0 stored and method 8 deflate-raw) for hermetic Office parser tests. */
function buildZip(entries: Array<{ name: string; content: string | Uint8Array; deflate?: boolean }>): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const raw = typeof e.content === "string" ? enc.encode(e.content) : e.content;
    const method = e.deflate ? 8 : 0;
    const data = e.deflate ? new Uint8Array(deflateRawSync(raw)) : raw;

    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, method, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    localParts.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, method, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length;
  }

  const cdSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + cdSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of [...localParts, ...centralParts, eocd]) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

describe("filePreview: base64, XML, delimited/JSON tables, ZIP/Office, RTF & media", () => {
  test("decodeBase64Fast roundtrips arbitrary binary buffers (seeded PBT) and ignores whitespace", () => {
    const rng = mulberry32(0xb45e64);
    for (const len of [0, 1, 2, 3, 4, 15, 64, 513]) {
      const orig = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) orig[i] = Math.floor(rng() * 256);
      const b64 = Buffer.from(orig).toString("base64");
      assert.deepEqual(decodeBase64Fast(b64), orig);
      // With embedded newlines/spaces.
      const spaced = b64.replace(/(.{16})/g, "$1\r\n ");
      assert.deepEqual(decodeBase64Fast(spaced), orig);
    }
  });

  test("parseXmlNodes handles declarations, comments, CDATA, entities, self-closing & namespaces", () => {
    const root = parseXmlNodes(
      `<?xml version="1.0"?><w:doc id="a&amp;b"><!-- ignore --><w:p>Hello &lt;world&gt; &#65;&#x42;<w:br/><![CDATA[<raw>&amp;]]></w:p></w:doc>`,
    );
    assert.equal(root.children.length, 1);
    const doc = root.children[0]!;
    assert.equal(doc.tag, "w:doc");
    assert.equal(doc.local, "doc");
    assert.equal(doc.attrs.id, "a&b");
    const p = doc.children[0]!;
    assert.equal(p.tag, "w:p");
    assert.equal(p.text, "Hello <world> AB");
    assert.equal(p.children.length, 2);
    assert.equal(p.children[0]!.local, "br");
    assert.equal(p.children[1]!.tag, "#text");
    assert.equal(p.children[1]!.text, "<raw>&amp;");
  });

  test("parseDelimitedTable handles BOM, auto-sniff CSV/TSV/PSV, quoted fields, CRLF & exact maxRows boundary", () => {
    // BOM + quoted commas + escaped quotes + CRLF.
    const csv = '\uFEFF"Name","Note"\r\n"Alice","a, ""quoted""\r\nline"\r\n"Bob","ok"';
    const res = parseDelimitedTable(csv);
    assert.equal(res.sheets.length, 1);
    assert.deepEqual(res.sheets[0]!.columns, ["Name", "Note"]);
    assert.deepEqual(res.sheets[0]!.rows, [
      ["Alice", 'a, "quoted"\r\nline'],
      ["Bob", "ok"],
    ]);
    assert.equal(res.truncated, false);

    // Auto-sniff TSV and PSV.
    const tsv = parseDelimitedTable("k\tv\n1\t2");
    assert.deepEqual(tsv.sheets[0]!.columns, ["k", "v"]);
    assert.deepEqual(tsv.sheets[0]!.rows, [["1", "2"]]);
    const psv = parseDelimitedTable("a|b|c\n1|2|3");
    assert.deepEqual(psv.sheets[0]!.columns, ["a", "b", "c"]);

    // Exact N-1, N, N+1 maxRows boundary (header + data rows).
    const twoRows = "c1,c2\nr1,a\nr2,b";
    assert.equal(parseDelimitedTable(twoRows, undefined, 3).truncated, false);
    const capped = parseDelimitedTable("c1,c2\nr1,a\nr2,b\nr3,c", undefined, 2);
    assert.equal(capped.truncated, true);
    assert.equal(capped.sheets[0]!.rows.length, 2);
  });

  test("parseJsonTable parses JSON arrays & JSONL, skips malformed JSONL lines, respects maxRows", () => {
    assert.equal(parseJsonTable("", false), null);
    assert.equal(parseJsonTable("[1, 2, 3]", false), null);
    assert.equal(parseJsonTable("[]", false), null);

    const arr = parseJsonTable(JSON.stringify([{ a: 1, b: true }, { a: 2, c: { nested: 1 } }]), false);
    assert.ok(arr);
    assert.deepEqual(arr.sheets[0]!.columns, ["a", "b", "c"]);
    assert.deepEqual(arr.sheets[0]!.rows[0], ["1", "true", ""]);
    assert.deepEqual(arr.sheets[0]!.rows[1], ["2", "", '{"nested":1}']);

    const jsonl = '{"x":1}\nnot-json\n{"x":2,"y":"ok"}\n{"x":3}';
    const capped = parseJsonTable(jsonl, true, 2);
    assert.ok(capped);
    assert.equal(capped.truncated, true);
    assert.equal(capped.sheets[0]!.rows.length, 2);
    assert.equal(capped.sheets[0]!.rows[1]![1], "ok");
  });

  test("unzipEntries, parseXlsxBuffer, parseDocxBuffer, parseOdtBuffer, parseOdsBuffer & parsePptxBuffer", async () => {
    const dec = new TextDecoder();
    const zip = buildZip([
      { name: "stored.txt", content: "hello-stored", deflate: false },
      { name: "deflated.txt", content: "hello-deflated-".repeat(20), deflate: true },
    ]);
    const entries = await unzipEntries(zip);
    assert.equal(dec.decode(entries.get("stored.txt")), "hello-stored");
    assert.equal(dec.decode(entries.get("deflated.txt")), "hello-deflated-".repeat(20));

    // Reject non-ZIP / truncated buffers cleanly.
    await assert.rejects(() => unzipEntries(new Uint8Array([1, 2, 3, 4])), /无效的压缩文档/);

    // XLSX with shared strings and numeric/string cells.
    const xlsxZip = buildZip([
      {
        name: "xl/workbook.xml",
        content: `<workbook><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        content: `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
      },
      {
        name: "xl/sharedStrings.xml",
        content: `<sst><si><t>Item</t></si><si><t>Qty</t></si><si><t>Widget</t></si></sst>`,
      },
      {
        name: "xl/worksheets/sheet1.xml",
        content: `<worksheet><sheetData>
          <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
          <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>42</v></c></row>
        </sheetData></worksheet>`,
        deflate: true,
      },
    ]);
    const xlsx = await parseXlsxBuffer(xlsxZip);
    assert.equal(xlsx.sheets[0]!.name, "Sales");
    assert.deepEqual(xlsx.sheets[0]!.columns, ["Item", "Qty"]);
    assert.deepEqual(xlsx.sheets[0]!.rows, [["Widget", "42"]]);

    // DOCX with heading, formatted paragraph, and table.
    const docxZip = buildZip([
      {
        name: "word/document.xml",
        content: `<w:document><w:body>
          <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Spec Title</w:t></w:r></w:p>
          <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Bold text</w:t></w:r></w:p>
          <w:tbl><w:tr><w:tc><w:p><w:r><w:t>K</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>V</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
        </w:body></w:document>`,
        deflate: true,
      },
    ]);
    const docx = await parseDocxBuffer(docxZip);
    assert.equal(docx.blocks[0]!.kind, "heading");
    assert.equal(docx.blocks[1]!.kind, "paragraph");
    assert.equal(docx.blocks[1]!.kind === "paragraph" && docx.blocks[1]!.runs[0]!.bold, true);
    assert.equal(docx.blocks[2]!.kind, "table");

    // ODT
    const odtZip = buildZip([
      {
        name: "content.xml",
        content: `<office:document-content><office:body><office:text><text:h text:outline-level="2">Section</text:h><text:p>Body</text:p></office:text></office:body></office:document-content>`,
      },
    ]);
    const odt = await parseOdtBuffer(odtZip);
    assert.equal(odt.blocks.length, 2);

    // ODS
    const odsZip = buildZip([
      {
        name: "content.xml",
        content: `<office:document-content><office:body><office:spreadsheet><table:table table:name="Grid">
          <table:table-row><table:table-cell><text:p>A</text:p></table:table-cell><table:table-cell><text:p>B</text:p></table:table-cell></table:table-row>
          <table:table-row><table:table-cell><text:p>1</text:p></table:table-cell><table:table-cell><text:p>2</text:p></table:table-cell></table:table-row>
        </table:table></office:spreadsheet></office:body></office:document-content>`,
      },
    ]);
    const ods = await parseOdsBuffer(odsZip);
    assert.equal(ods.sheets[0]!.name, "Grid");
    assert.deepEqual(ods.sheets[0]!.rows, [["1", "2"]]);

    // PPTX
    const pptxZip = buildZip([
      {
        name: "ppt/slides/slide1.xml",
        content: `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Deck Slide 1</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
      },
    ]);
    const pptx = await parsePptxBuffer(pptxZip);
    assert.equal(pptx.slides.length, 1);
    assert.equal(pptx.slides[0]!.title, "Deck Slide 1");
  });

  test("parseRtfText, parseLegacyXlsBuffer, parseLegacyDocFallback, estimatePdfPages & formatMediaTimecode", () => {
    const rtf = parseRtfText(`{\\rtf1\\ansi{\\fonttbl{\\f0 Arial;}}{\\b Bold}\\par\\u20013? plain\\~end}`);
    assert.equal(rtf.blocks.length, 2);
    assert.equal(rtf.blocks[0]!.kind === "paragraph" && rtf.blocks[0]!.runs[0]!.text, "Bold");
    assert.equal(rtf.blocks[0]!.kind === "paragraph" && rtf.blocks[0]!.runs[0]!.bold, true);
    assert.equal(
      rtf.blocks[1]!.kind === "paragraph" && rtf.blocks[1]!.runs.map((r) => r.text).join(""),
      "中 plain end",
    );

    // HTML-saved legacy .xls
    const htmlXls = parseLegacyXlsBuffer(
      new TextEncoder().encode("<table><tr><th>ColA</th><th>ColB</th></tr><tr><td>1</td><td>2</td></tr></table>"),
    );
    assert.deepEqual(htmlXls.sheets[0]!.columns, ["ColA", "ColB"]);
    assert.deepEqual(htmlXls.sheets[0]!.rows, [["1", "2"]]);

    // Legacy .doc HTML fallback & non-OLE2 binary safety
    const htmlDoc = parseLegacyDocFallback(new TextEncoder().encode("<html><body><p>Hello Legacy Doc</p></body></html>"));
    assert.ok(htmlDoc.blocks.some((b) => b.kind === "paragraph" && b.runs[0]?.text === "Hello Legacy Doc"));
    assert.deepEqual(parseLegacyDocFallback(new Uint8Array([0, 1, 2, 3])).blocks, []);

    // PDF page estimator
    const pdfBytes = new TextEncoder().encode("%PDF-1.7\n<< /Type /Pages /Count 7 >>\n<< /Type /Page >>\n<< /Type /Page >>");
    assert.equal(estimatePdfPages(pdfBytes), 2);
    assert.equal(estimatePdfPages(new TextEncoder().encode("not a pdf")), null);

    // Media timecode formatting (zero, fractional, >= 1 hour, invalid/negative).
    assert.equal(formatMediaTimecode(0), "00:00.00");
    assert.equal(formatMediaTimecode(65.5), "01:05.50");
    assert.equal(formatMediaTimecode(3661.2, false), "01:01:01");
    assert.equal(formatMediaTimecode(-5), "00:00.00");
    assert.equal(formatMediaTimecode(NaN), "00:00.00");
  });
});

describe("gitDiff, openFileTarget, fileDrag, dropPreview, finderDrop & localFileActions", () => {
  test("gitDiff parses multi-hunk single-file unified patches and pairs split rows accurately", () => {
    assert.deepEqual(parseUnifiedPatch(""), []);
    const patch = [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 1111..2222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,3 +1,4 @@",
      " line1",
      "-old2",
      "+new2a",
      "+new2b",
      " line3",
      "@@ -10,2 +11,1 @@",
      "-removed10",
      " keep11",
    ].join("\r\n");

    const unified = parseUnifiedPatch(patch);
    assert.equal(unified.filter((l) => l.kind === "hunk").length, 2);
    const split = buildSplitDiffRows(patch);
    assert.equal(split[0]!.kind, "hunk");
    assert.equal(split[1]!.left.kind, "ctx");
    assert.equal(split[2]!.left.kind, "del");
    assert.equal(split[2]!.right.kind, "add");
    assert.equal(split[2]!.right.text, "new2a");
    assert.equal(split[3]!.left.kind, "empty");
    assert.equal(split[3]!.right.kind, "add");
    assert.equal(split[3]!.right.text, "new2b");
  });

  test("openFileTarget parses line ranges, clickable paths, zero-width chars & malformed URI escapes", () => {
    assert.deepEqual(splitFileLineSuffix("src/app.ts:12:4"), {
      target: "src/app.ts",
      suffix: ":12:4",
      line: 12,
    });
    assert.deepEqual(splitFileLineSuffix("src/app.ts#L5-L9"), {
      target: "src/app.ts",
      suffix: "#L5-L9",
      line: 5,
      endLine: 9,
    });
    assert.equal(looksLikeClickableFilePath("src/lib/relay.ts:42"), true);
    assert.equal(looksLikeClickableFilePath("https://pocket.example.com"), false);
    assert.equal(looksLikeClickableFilePath("README.md"), true);

    const parsed = parseFileTarget("\u200B`file://localhost/workspace/app/src/index.ts:15:3`\uFEFF", "/workspace/app");
    assert.ok(parsed);
    assert.equal(parsed.absPath, "/workspace/app/src/index.ts");
    assert.equal(parsed.path, "src/index.ts");
    assert.equal(parsed.line, 15);

    // Malformed percent encoding does not throw.
    const badPct = parseFileTarget("file:///workspace/100%ZZ.ts");
    assert.ok(badPct && badPct.absPath === "/workspace/100%ZZ.ts");
    assert.equal(parseFileTarget("https://pocket.example.com/a.ts"), null);
    assert.equal(hasFileJumpModifier({ ctrlKey: true }), true);
    assert.equal(hasFileJumpModifier({ metaKey: true }), true);
    assert.equal(hasFileJumpModifier({}), false);
  });

  test("fileDrag roundtrips workspace/tab/panel/pane drags with DataTransfer & singleton fallback", () => {
    const makeEv = (throwOnSet = false) => {
      const store = new Map<string, string>();
      return {
        dataTransfer: {
          effectAllowed: "",
          get types() {
            return [...store.keys()];
          },
          setData(k: string, v: string) {
            if (throwOnSet) throw new Error("restricted");
            store.set(k, v);
          },
          getData(k: string) {
            return store.get(k) ?? "";
          },
        },
      } as never;
    };

    const wsItem = {
      agentKey: "h1/hc:1",
      hostId: "h1",
      relPath: "src/a.ts",
      absPath: "/repo/src/a.ts",
      name: "a.ts",
      kind: "file" as const,
    };
    assert.equal(resolveDropPath(wsItem, "h1"), "/repo/src/a.ts");
    assert.equal(resolveDropPath(wsItem, "h2"), "./src/a.ts");

    const ev = makeEv(false);
    startWorkspaceDrag(ev, wsItem);
    assert.equal(hasWorkspaceDrag(ev), true);
    assert.deepEqual(readWorkspaceDrag(ev), wsItem);
    assert.equal((ev as { dataTransfer: { types: string[] } }).dataTransfer.types.includes(WORKSPACE_FILE_MIME), true);
    endWorkspaceDrag();

    // WebKit restricted setData still works via module singleton fallback.
    const restrictedEv = makeEv(true);
    startTabDrag(restrictedEv, "tab-9");
    assert.equal(hasTabDrag(restrictedEv), true);
    assert.equal(readTabDrag(restrictedEv), "tab-9");
    endTabDrag();
    assert.equal(readTabDrag(restrictedEv), null);

    const panelEv = makeEv(false);
    startPanelDrag(panelEv, { kind: "agent", agentKey: "h1/hc:2" });
    assert.equal(hasPanelDrag(panelEv), true);
    assert.deepEqual(readPanelDrag(panelEv), { kind: "agent", agentKey: "h1/hc:2" });
    endPanelDrag();

    const paneEv = makeEv(false);
    startPaneDrag(paneEv, { paneId: "p1", tabId: "t1" });
    assert.equal(hasPaneDrag(paneEv), true);
    assert.deepEqual(readPaneDrag(paneEv), { paneId: "p1", tabId: "t1" });
    assert.ok(TAB_DRAG_MIME && PANEL_DRAG_MIME && PANE_DRAG_MIME);
    endPaneDrag();
  });

  test("dropPreview, finderDrop & localFileActions cover classifications, limits & local host gating", async () => {
    assert.equal(extensionOf("/a/b/Archive.TAR.GZ"), "gz");
    assert.equal(extensionOf(".gitignore"), "");
    assert.equal(dropKindOf("photo.webp"), "image");
    assert.equal(dropKindOf("clip.mp4"), "video");
    assert.equal(dropKindOf("report.pdf"), "pdf");
    assert.equal(dropKindOf("unknown", "audio/mpeg"), "audio");
    assert.equal(mediaTypeFor("doc.pdf", "application/octet-stream"), "application/pdf");
    assert.equal(kindBadge("main.tsx"), "TSX");
    assert.equal(kindBadge("archive.longext"), "");
    assert.equal(formatDropBytes(0), "");
    assert.equal(formatDropBytes(512), "512 B");
    assert.equal(formatDropBytes(1536), "1.5 KB");
    assert.equal(looksBinary("abc\u0000def"), true);
    assert.equal(looksBinary("plain utf-8"), false);
    assert.equal(shouldSkipVideoPreview("video", MAX_INLINE_VIDEO_PREVIEW_BYTES), false);
    assert.equal(shouldSkipVideoPreview("video", MAX_INLINE_VIDEO_PREVIEW_BYTES + 1), true);
    assert.equal(shouldSkipVideoPreview("image", MAX_INLINE_VIDEO_PREVIEW_BYTES + 100), false);

    // Serialize/hydrate roundtrip strips runtime fields cleanly.
    const staged = stageWorkspaceDragItem(
      { agentKey: "h1/hc:1", hostId: "h1", relPath: "notes.md", absPath: "/repo/notes.md", name: "notes.md", kind: "file" },
      "h1",
    );
    const ser = serializeAttachment(staged);
    assert.equal("file" in ser, false);
    assert.equal("previewUrl" in ser, false);
    const hydrated = hydrateAttachment(ser);
    assert.equal(hydrated.name, "notes.md");

    // stageOsDraggedItems deduplicates paths and enforces maxFiles.
    const osRes = stageOsDraggedItems(
      [],
      [
        { path: "/tmp/a.png", name: "a.png", isDir: false, size: 100 },
        { path: "/tmp/a.png", name: "a.png", isDir: false, size: 100 }, // duplicate
        { path: "/tmp/dir", name: "dir", isDir: true, size: 4096 },
        { path: "/tmp/overflow.txt", name: "overflow.txt", isDir: false, size: 10 },
      ],
      2,
    );
    assert.equal(osRes.added.length, 2);
    assert.equal(osRes.added[1]!.size, 0);
    assert.ok(osRes.notice?.includes("2"));

    // collectDroppedFilesSafe gracefully handles null and skips unreadable entries.
    assert.deepEqual(await collectDroppedFilesSafe(null), { files: [], folderNames: [], skippedDirs: [] });
    const goodFile = new File(["hello"], "ok.txt", { type: "text/plain" });
    const collected = await collectDroppedFilesSafe({ entries: [], files: [goodFile] });
    assert.equal(collected.files.length, 1);

    // localFileActions platform labels & host isolation.
    assert.equal(revealInFolderLabel("macos"), "在访达中定位");
    assert.equal(revealInFolderLabel("windows"), "在资源管理器中打开所在目录");
    assert.equal(revealInFolderShortLabel("linux"), "打开所在目录");
    assert.equal(isAbsoluteOrHomePath("/etc/hosts"), true);
    assert.equal(isAbsoluteOrHomePath("~/docs"), true);
    assert.equal(isAbsoluteOrHomePath("C:\\work\\a.ts"), true);
    assert.equal(isAbsoluteOrHomePath("relative/a.ts"), false);
    assert.equal(
      canActOnLocalFile({ nativeAvailable: false, path: "/a.ts", agentDeviceId: "h1", localHostId: "h1" }),
      false,
    );
    assert.equal(
      canActOnLocalFile({ nativeAvailable: true, path: "/a.ts", agentDeviceId: "h1", localHostId: "h2" }),
      false,
    );
    assert.equal(
      canActOnLocalFile({ nativeAvailable: true, path: "a.ts", agentCwd: "/repo", agentDeviceId: "h1", localHostId: "h1" }),
      true,
    );
    assert.deepEqual(resolveLocalActionTarget({ path: "a.ts", absPath: "/repo/a.ts", agentCwd: "/repo" }), {
      path: "/repo/a.ts",
      cwd: "/repo",
    });
  });
});

describe("lightboxZoom: anchor-fixpoint conservation, pan clamping & keyboard map", () => {
  test("zoomAround preserves exact image point under cursor anchor (seeded PBT)", () => {
    const rng = mulberry32(0x20042004);
    for (let i = 0; i < 100; i += 1) {
      const view = {
        scale: MIN_ZOOM + rng() * (MAX_ZOOM - MIN_ZOOM),
        x: (rng() - 0.5) * 1000,
        y: (rng() - 0.5) * 1000,
      };
      const anchor = { x: (rng() - 0.5) * 600, y: (rng() - 0.5) * 600 };
      const targetScale = MIN_ZOOM + rng() * (MAX_ZOOM - MIN_ZOOM);
      const next = zoomAround(view, targetScale, anchor);

      // Conservation law: image-space coordinate under anchor is invariant.
      const imgXBefore = (anchor.x - view.x) / view.scale;
      const imgYBefore = (anchor.y - view.y) / view.scale;
      const imgXAfter = (anchor.x - next.x) / next.scale;
      const imgYAfter = (anchor.y - next.y) / next.scale;
      assert.ok(Math.abs(imgXBefore - imgXAfter) < 1e-9);
      assert.ok(Math.abs(imgYBefore - imgYAfter) < 1e-9);
    }
  });

  test("clampZoom, fitScale, stepZoom, wheelZoom, clampPan idempotence, wrapIndex & key actions", () => {
    assert.equal(clampZoom(NaN), 1);
    assert.equal(clampZoom(-2), 1);
    assert.equal(clampZoom(0.001), MIN_ZOOM);
    assert.equal(clampZoom(99), MAX_ZOOM);

    // fitScale never enlarges small images past 100%.
    assert.equal(fitScale({ w: 200, h: 100 }, { w: 1000, h: 800 }), 1);
    assert.equal(fitScale({ w: 2000, h: 1000 }, { w: 1000, h: 800 }), 0.5);
    assert.equal(fitScale({ w: 0, h: 100 }, { w: 1000, h: 800 }), 1);

    assert.equal(stepZoom(1, 1), 1.25);
    assert.equal(stepZoom(1, -1), 0.75);
    assert.equal(stepZoom(MAX_ZOOM, 1), MAX_ZOOM);
    assert.equal(stepZoom(MIN_ZOOM, -1), MIN_ZOOM);

    assert.ok(wheelZoom(1, -50, false) > 1);
    assert.ok(wheelZoom(1, 50, true) < 1);

    // clampPan centers axes that fit and is idempotent on overflowing axes.
    const centered = clampPan({ scale: 0.5, x: 500, y: -500 }, { w: 400, h: 400 }, { w: 800, h: 600 });
    assert.deepEqual(centered, { scale: 0.5, x: 0, y: 0 });
    const clamped = clampPan({ scale: 2, x: 999, y: -999 }, { w: 600, h: 400 }, { w: 800, h: 600 });
    assert.deepEqual(clamped, { scale: 2, x: 200, y: -100 });
    assert.deepEqual(clampPan(clamped, { w: 600, h: 400 }, { w: 800, h: 600 }), clamped);

    assert.equal(canPan(1, { w: 400, h: 400 }, { w: 800, h: 600 }), false);
    assert.equal(canPan(2, { w: 600, h: 400 }, { w: 800, h: 600 }), true);

    assert.equal(toggleZoomTarget(0.5, 0.5), 1);
    assert.equal(toggleZoomTarget(1, 1), 2);
    assert.equal(toggleZoomTarget(2, 0.5), 0.5);
    assert.equal(formatZoomPercent(1.25), "125%");

    // wrapIndex handles negative modulo and zero count safely.
    assert.equal(wrapIndex(-1, 5), 4);
    assert.equal(wrapIndex(5, 5), 0);
    assert.equal(wrapIndex(3, 0), 0);

    assert.equal(lightboxKeyAction("Escape"), "close");
    assert.equal(lightboxKeyAction("ArrowLeft"), "prev");
    assert.equal(lightboxKeyAction("ArrowLeft", { meta: true }), null);
    assert.equal(lightboxKeyAction("+", { ctrl: true }), "zoomIn");
    assert.equal(lightboxKeyAction("1"), "actual");
    assert.equal(lightboxKeyAction("1", { ctrl: true }), null);
    assert.equal(lightboxKeyAction("0", { alt: true }), null);

    assert.equal(
      lightboxMeta({ size: "736 KB", natural: { w: 2880, h: 1800 }, index: 1, count: 5 }),
      "736 KB · 2880 × 1800 · 2 / 5",
    );
    assert.equal(lightboxMeta({ size: "12 KB", index: 0, count: 1 }), "12 KB");
  });
});
