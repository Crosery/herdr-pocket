/**
 * Deterministic unit, integration & adversarial security tests for Mobile & HarmonyOS NEXT
 * Desktop-parity File Preview & Interactive Image Lightbox.
 *
 * Runs cleanly via:
 *   cd apps/mobile && node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test test/mobile-file-image-preview.test.ts
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  MOBILE_BINARY_PREVIEW_MAX_BYTES,
  MOBILE_LIGHTBOX_DOUBLE_TAP_ZOOM,
  MOBILE_LIGHTBOX_FIT_ZOOM,
  MOBILE_LIGHTBOX_MAX_ZOOM,
  MOBILE_LIGHTBOX_MIN_ZOOM,
  bytesToBase64,
  canLightboxPan,
  clampLightboxPan,
  clampLightboxZoom,
  computeFittedImageBox,
  countPdfPages,
  decodeBase64ToBytes,
  decodeLatin1,
  decodeUtf16Le,
  decodeUtf8,
  detectMobilePreviewKind,
  formatJsonPreview,
  formatLightboxMeta,
  formatLightboxZoomPercent,
  inflateRaw,
  normalizeRotationDeg,
  parseDelimitedTable,
  parseDocxBuffer,
  parseHtmlToDocBlocks,
  parseJsonTable,
  parseOdsBuffer,
  parseOdtBuffer,
  parsePptxBuffer,
  parseRtfText,
  parseXlsxBuffer,
  shouldChunkFetchBinaryPreview,
  stepLightboxZoom,
  toggleLightboxDoubleTapScale,
  unzipEntries,
  wrapLightboxIndex,
} from "../src/lib/filePreview.ts";

interface ZlibApi {
  deflateRawSync: (
    buf: Uint8Array,
    opts?: { level?: number; strategy?: number },
  ) => Uint8Array;
  constants: {
    Z_FIXED: number;
    Z_DEFAULT_STRATEGY: number;
  };
}

interface FsApi {
  readFileSync: (p: string, enc: string) => string;
}

interface UrlApi {
  fileURLToPath: (u: URL) => string;
}

async function getZlib(): Promise<ZlibApi> {
  const spec = "node:zlib";
  return (await import(spec)) as unknown as ZlibApi;
}

async function readRepoRelative(relFromMobileTestDir: string): Promise<string> {
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const fsMod = (await import(fsSpec)) as unknown as FsApi;
  const urlMod = (await import(urlSpec)) as unknown as UrlApi;
  return fsMod.readFileSync(urlMod.fileURLToPath(new URL(relFromMobileTestDir, import.meta.url)), "utf8");
}

function assertThrowsWith(fn: () => unknown, pattern: RegExp, label: string): void {
  let threw = false;
  let msg = "";
  try {
    fn();
  } catch (err) {
    threw = true;
    msg = err instanceof Error ? err.message : String(err);
  }
  assert.ok(threw, `${label}: expected function to throw`);
  assert.ok(pattern.test(msg), `${label}: expected error "${msg}" to match ${pattern}`);
}

/** Deterministic Mulberry32 PRNG (no Math.random). */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function encodeUtf8(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}

/** Minimal spec-compliant in-memory PKZIP builder (Method 0 stored or Method 8 deflate). */
function buildZipArchive(
  entries: Array<{ name: string; data: Uint8Array; compress?: boolean }>,
  deflateFn?: (raw: Uint8Array) => Uint8Array,
): Uint8Array {
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  const writeU16 = (buf: Uint8Array, off: number, v: number) => {
    buf[off] = v & 0xff;
    buf[off + 1] = (v >>> 8) & 0xff;
  };
  const writeU32 = (buf: Uint8Array, off: number, v: number) => {
    buf[off] = v & 0xff;
    buf[off + 1] = (v >>> 8) & 0xff;
    buf[off + 2] = (v >>> 16) & 0xff;
    buf[off + 3] = (v >>> 24) & 0xff;
  };

  for (const entry of entries) {
    const nameBytes = encodeUtf8(entry.name);
    const useDeflate = Boolean(entry.compress && deflateFn);
    const payload = useDeflate ? new Uint8Array(deflateFn!(entry.data)) : entry.data;
    const method = useDeflate ? 8 : 0;

    const lfh = new Uint8Array(30 + nameBytes.length);
    writeU32(lfh, 0, 0x04034b50);
    writeU16(lfh, 4, 20);
    writeU16(lfh, 8, method);
    writeU32(lfh, 18, payload.length);
    writeU32(lfh, 22, entry.data.length);
    writeU16(lfh, 26, nameBytes.length);
    lfh.set(nameBytes, 30);

    localParts.push(lfh, payload);

    const cdh = new Uint8Array(46 + nameBytes.length);
    writeU32(cdh, 0, 0x02014b50);
    writeU16(cdh, 4, 20);
    writeU16(cdh, 6, 20);
    writeU16(cdh, 10, method);
    writeU32(cdh, 20, payload.length);
    writeU32(cdh, 24, entry.data.length);
    writeU16(cdh, 28, nameBytes.length);
    writeU32(cdh, 42, offset);
    cdh.set(nameBytes, 46);
    cdParts.push(cdh);

    offset += lfh.length + payload.length;
  }

  const cdStart = offset;
  let cdSize = 0;
  for (const p of cdParts) cdSize += p.length;

  const eocd = new Uint8Array(22);
  writeU32(eocd, 0, 0x06054b50);
  writeU16(eocd, 8, entries.length);
  writeU16(eocd, 10, entries.length);
  writeU32(eocd, 12, cdSize);
  writeU32(eocd, 16, cdStart);

  const totalLen = cdStart + cdSize + eocd.length;
  const archive = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of [...localParts, ...cdParts, eocd]) {
    archive.set(p, pos);
    pos += p.length;
  }
  return archive;
}

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

// ---------------------------------------------------------------------------
// 1. Pure-JS RFC 1951 inflateRaw (Stored, Fixed Huffman, Dynamic Huffman, Adversarial)
// ---------------------------------------------------------------------------

test("inflateRaw matches zlib.deflateRawSync across stored (0), fixed (1), dynamic (2), CJK, and multi-block payloads", async () => {
  const zlib = await getZlib();
  const rng = createRng(0x51a9d001);

  const random140k = new Uint8Array(140_000);
  for (let i = 0; i < random140k.length; i += 1) random140k[i] = Math.floor(rng() * 256);

  const repeating128k = encodeUtf8("Herdr Pocket 移动端文件预览测试 — 日本語・한국어 — 0123456789\n".repeat(2048));
  const cjkShort = encodeUtf8("小羊助理 · 表格/文档/演示文稿/图片全量原生预览，无依赖 RFC 1951 解压验证！");
  const empty = new Uint8Array(0);

  // Block type 0: stored (level 0), including >65535 multi-block stored stream
  for (const sample of [empty, cjkShort, random140k]) {
    const deflated = new Uint8Array(zlib.deflateRawSync(sample, { level: 0 }));
    const inflated = inflateRaw(deflated);
    assert.deepEqual(inflated, sample);
  }

  // Block type 1: fixed Huffman (Z_FIXED)
  for (const sample of [empty, cjkShort, encodeUtf8('{"alpha":1,"beta":[true,false,null],"cjk":"中文测试"}')]) {
    const deflated = new Uint8Array(zlib.deflateRawSync(sample, { strategy: zlib.constants.Z_FIXED }));
    const inflated = inflateRaw(deflated);
    assert.deepEqual(inflated, sample);
  }

  // Block type 2: dynamic Huffman (default + max compression + overlapping RLE back-references)
  for (const level of [1, 6, 9]) {
    for (const sample of [repeating128k, random140k, cjkShort]) {
      const deflated = new Uint8Array(zlib.deflateRawSync(sample, { level }));
      const inflated = inflateRaw(deflated);
      assert.deepEqual(inflated, sample);
    }
  }
});

test("inflateRaw rejects corrupted, truncated, invalid block, bad distance, and zip-bomb payloads safely", async () => {
  const zlib = await getZlib();

  // Empty input
  assertThrowsWith(() => inflateRaw(new Uint8Array(0)), /空/, "empty deflate");

  // Invalid BTYPE = 3 (BFINAL=1, BTYPE=11 -> 0b111 = 0x07)
  assertThrowsWith(() => inflateRaw(new Uint8Array([0x07, 0x00])), /块类型/, "invalid btype 3");

  // Stored block with corrupted NLEN
  assertThrowsWith(
    () => inflateRaw(new Uint8Array([0x01, 0x05, 0x00, 0x00, 0x00, 1, 2, 3, 4, 5])),
    /校验失败/,
    "bad stored nlen",
  );

  // Truncated valid dynamic stream
  const valid = new Uint8Array(zlib.deflateRawSync(encodeUtf8("hello world ".repeat(400))));
  assertThrowsWith(() => inflateRaw(valid.subarray(0, Math.floor(valid.length / 2))), /截断/, "truncated stream");

  // Zip bomb: 5 MiB of zeros compresses to ~5 KiB; capped at 64 KiB must reject cleanly without OOM
  const fiveMbZeros = new Uint8Array(5 * 1024 * 1024);
  const bomb = new Uint8Array(zlib.deflateRawSync(fiveMbZeros, { level: 9 }));
  assert.ok(bomb.length < 20_000, `expected highly compressed bomb, got ${bomb.length} bytes`);
  assertThrowsWith(() => inflateRaw(bomb, 64 * 1024), /上限/, "zip bomb cap");
});

// ---------------------------------------------------------------------------
// 2. Base64 & Text Codecs
// ---------------------------------------------------------------------------

test("decodeBase64ToBytes and bytesToBase64 round-trip across padding boundaries and text codecs", () => {
  const rng = createRng(0xbeef42);
  for (const len of [0, 1, 2, 3, 4, 15, 16, 17, 255, 513]) {
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) bytes[i] = Math.floor(rng() * 256);
    const b64 = bytesToBase64(bytes);
    assert.deepEqual(decodeBase64ToBytes(b64), bytes);
    // Whitespace tolerance
    assert.deepEqual(decodeBase64ToBytes(`${b64.slice(0, 4)}\n  ${b64.slice(4)}`), bytes);
  }
  assert.equal(decodeUtf8(encodeUtf8("你好 Pocket 2026")), "你好 Pocket 2026");
  assert.equal(decodeLatin1(new Uint8Array([0x41, 0x42, 0xe9])), "ABé");
  // "Hi中" in UTF-16LE: H(0x48,0x00), i(0x69,0x00), 中(0x2d,0x4e)
  assert.equal(decodeUtf16Le(new Uint8Array([0x48, 0x00, 0x69, 0x00, 0x2d, 0x4e])), "Hi中");
});

// ---------------------------------------------------------------------------
// 3. Real In-Memory ZIP Archives for DOCX, XLSX, ODS, ODT, PPTX + Adversarial ZIP
// ---------------------------------------------------------------------------

test("parseDocxBuffer extracts headings, styled runs, hyperlinks, lists, tables, and embedded PNG data URI", async () => {
  const zlib = await getZlib();
  const pngBytes = decodeBase64ToBytes(TINY_PNG_B64);

  const documentXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>项目架构总览</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:rPr><w:b/></w:rPr><w:t>加粗</w:t></w:r>
      <w:r><w:rPr><w:i/><w:color w:val="1D4ED8"/></w:rPr><w:t>斜体</w:t></w:r>
      <w:hyperlink r:id="rIdLink"><w:r><w:t>官方文档</w:t></w:r></w:hyperlink>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r><w:t>第一项要点</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>端侧</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>状态</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>iOS / Android</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>已支持</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p>
      <w:r><w:drawing><a:blip r:embed="rIdImg1"/></w:drawing></w:r>
    </w:p>
  </w:body>
</w:document>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdLink" Target="https://example.com/docs" TargetMode="External"/>
  <Relationship Id="rIdImg1" Target="media/image1.png"/>
</Relationships>`;

  const numberingXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
</w:numbering>`;

  const zip = buildZipArchive(
    [
      { name: "word/document.xml", data: encodeUtf8(documentXml), compress: true },
      { name: "word/_rels/document.xml.rels", data: encodeUtf8(relsXml), compress: true },
      { name: "word/numbering.xml", data: encodeUtf8(numberingXml), compress: true },
      { name: "word/media/image1.png", data: pngBytes, compress: false },
    ],
    (raw) => zlib.deflateRawSync(raw),
  );

  const doc = parseDocxBuffer(zip);
  assert.equal(doc.blocks.length, 5);
  assert.equal(doc.blocks[0]?.kind, "heading");
  if (doc.blocks[0]?.kind === "heading") {
    assert.equal(doc.blocks[0].level, 1);
    assert.equal(doc.blocks[0].runs[0]?.text, "项目架构总览");
  }
  assert.equal(doc.blocks[1]?.kind, "paragraph");
  if (doc.blocks[1]?.kind === "paragraph") {
    assert.equal(doc.blocks[1].runs[0]?.bold, true);
    assert.equal(doc.blocks[1].runs[1]?.italic, true);
    assert.equal(doc.blocks[1].runs[1]?.color, "#1D4ED8");
    assert.equal(doc.blocks[1].runs[2]?.href, "https://example.com/docs");
  }
  assert.equal(doc.blocks[2]?.kind, "paragraph");
  if (doc.blocks[2]?.kind === "paragraph") {
    assert.equal(doc.blocks[2].listLevel, 0);
    assert.equal(doc.blocks[2].ordered, true);
  }
  assert.equal(doc.blocks[3]?.kind, "table");
  if (doc.blocks[3]?.kind === "table") {
    assert.equal(doc.blocks[3].rows.length, 2);
    assert.equal(doc.blocks[3].rows[1]?.[0]?.runs[0]?.text, "iOS / Android");
  }
  assert.equal(doc.blocks[4]?.kind, "image");
  if (doc.blocks[4]?.kind === "image") {
    assert.ok(doc.blocks[4].src.startsWith("data:image/png;base64,"));
  }
  assert.equal(doc.mediaUrls.length, 1);
});

test("parseXlsxBuffer parses multi-sheet workbooks, sharedStrings, serial dates, booleans, and inline strings", async () => {
  const zlib = await getZlib();

  const workbookXml = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="汇总" sheetId="1" r:id="rId1"/>
    <sheet name="明细" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Target="worksheets/sheet2.xml"/>
</Relationships>`;

  const sstXml = `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <si><t>指标</t></si>
  <si><t>数值</t></si>
  <si><t>日期</t></si>
  <si><t>启用</t></si>
  <si><t>活跃用户</t></si>
</sst>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <cellXfs count="2">
    <xf numFmtId="0"/>
    <xf numFmtId="14"/>
  </cellXfs>
</styleSheet>`;

  // 45292 in Excel 1900 serial date = 2024-01-01
  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="s"><v>2</v></c>
      <c r="D1" t="s"><v>3</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>4</v></c>
      <c r="B2"><v>9850</v></c>
      <c r="C2" s="1"><v>45292</v></c>
      <c r="D2" t="b"><v>1</v></c>
    </row>
  </sheetData>
</worksheet>`;

  const sheet2Xml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>键</t></is></c>
      <c r="B1" t="inlineStr"><is><t>值</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>region</t></is></c>
      <c r="B2" t="inlineStr"><is><t>cn-east</t></is></c>
    </row>
  </sheetData>
</worksheet>`;

  const zip = buildZipArchive(
    [
      { name: "xl/workbook.xml", data: encodeUtf8(workbookXml), compress: true },
      { name: "xl/_rels/workbook.xml.rels", data: encodeUtf8(relsXml), compress: true },
      { name: "xl/sharedStrings.xml", data: encodeUtf8(sstXml), compress: true },
      { name: "xl/styles.xml", data: encodeUtf8(stylesXml), compress: true },
      { name: "xl/worksheets/sheet1.xml", data: encodeUtf8(sheet1Xml), compress: true },
      { name: "xl/worksheets/sheet2.xml", data: encodeUtf8(sheet2Xml), compress: true },
    ],
    (raw) => zlib.deflateRawSync(raw),
  );

  const parsed = parseXlsxBuffer(zip);
  assert.equal(parsed.sheets.length, 2);
  assert.equal(parsed.sheets[0]?.name, "汇总");
  assert.deepEqual(parsed.sheets[0]?.columns, ["指标", "数值", "日期", "启用"]);
  assert.deepEqual(parsed.sheets[0]?.rows, [["活跃用户", "9850", "2024-01-01", "TRUE"]]);
  assert.equal(parsed.sheets[1]?.name, "明细");
  assert.deepEqual(parsed.sheets[1]?.rows, [["region", "cn-east"]]);
});

test("parsePptxBuffer, parseOdsBuffer, and parseOdtBuffer parse real zipped Office containers", async () => {
  const zlib = await getZlib();
  const pngBytes = decodeBase64ToBytes(TINY_PNG_B64);

  // PPTX
  const slide1Xml = `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
       xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld><p:spTree>
    <p:sp><p:nvSpPr><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>季度发布回顾</a:t></a:r></a:p></p:txBody></p:sp>
    <p:sp><p:txBody>
      <a:p><a:r><a:t>移动端文件预览全量对齐</a:t></a:r></a:p>
      <a:p><a:r><a:t>鸿蒙 NEXT 一键直达文件 Tab</a:t></a:r></a:p>
    </p:txBody></p:sp>
    <p:graphicFrame><a:tbl>
      <a:tr><a:tc><a:txBody><a:p><a:r><a:t>平台</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>进度</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
      <a:tr><a:tc><a:txBody><a:p><a:r><a:t>Mobile</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>100%</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
    </a:tbl></p:graphicFrame>
    <p:pic><p:blipFill><a:blip r:embed="rIdPic1"/></p:blipFill></p:pic>
  </p:spTree></p:cSld>
</p:sld>`;

  const slide1Rels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdPic1" Target="../media/pic1.png"/>
</Relationships>`;

  const slide2Xml = `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>下一步计划</a:t></a:r></a:p></p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:sld>`;

  const pptxZip = buildZipArchive(
    [
      { name: "ppt/slides/slide1.xml", data: encodeUtf8(slide1Xml), compress: true },
      { name: "ppt/slides/_rels/slide1.xml.rels", data: encodeUtf8(slide1Rels), compress: true },
      { name: "ppt/slides/slide2.xml", data: encodeUtf8(slide2Xml), compress: true },
      { name: "ppt/media/pic1.png", data: pngBytes, compress: false },
    ],
    (raw) => zlib.deflateRawSync(raw),
  );
  const deck = parsePptxBuffer(pptxZip);
  assert.equal(deck.slides.length, 2);
  assert.equal(deck.slides[0]?.title, "季度发布回顾");
  assert.deepEqual(deck.slides[0]?.bullets, ["移动端文件预览全量对齐", "鸿蒙 NEXT 一键直达文件 Tab"]);
  assert.equal(deck.slides[0]?.tables.length, 1);
  assert.equal(deck.slides[0]?.images.length, 1);
  assert.ok(deck.slides[0]?.images[0]?.startsWith("data:image/png;base64,"));
  assert.equal(deck.slides[1]?.title, "下一步计划");

  // ODS
  const odsXml = `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="统计"><table:table-row><table:table-cell><text:p>A</text:p></table:table-cell><table:table-cell table:number-columns-repeated="2"><text:p>B</text:p></table:table-cell></table:table-row><table:table-row><table:table-cell><text:p>1</text:p></table:table-cell><table:table-cell><text:p>2</text:p></table:table-cell><table:table-cell><text:p>3</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`;
  const odsZip = buildZipArchive([{ name: "content.xml", data: encodeUtf8(odsXml), compress: true }], (raw) =>
    zlib.deflateRawSync(raw),
  );
  const ods = parseOdsBuffer(odsZip);
  assert.equal(ods.sheets[0]?.name, "统计");
  assert.deepEqual(ods.sheets[0]?.columns, ["A", "B", "B"]);
  assert.deepEqual(ods.sheets[0]?.rows, [["1", "2", "3"]]);

  // ODT
  const odtXml = `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:xlink="http://www.w3.org/1999/xlink"><office:body><office:text><text:h text:outline-level="2">章节标题</text:h><text:p>正文内容<draw:image xlink:href="Pictures/a.png"/></text:p></office:text></office:body></office:document-content>`;
  const odtZip = buildZipArchive(
    [
      { name: "content.xml", data: encodeUtf8(odtXml), compress: true },
      { name: "Pictures/a.png", data: pngBytes, compress: false },
    ],
    (raw) => zlib.deflateRawSync(raw),
  );
  const odt = parseOdtBuffer(odtZip);
  assert.equal(odt.blocks[0]?.kind, "heading");
  assert.equal(odt.blocks[1]?.kind, "paragraph");
  assert.equal(odt.blocks[2]?.kind, "image");

  // Adversarial ZIP: truncated archive & zip-bomb cap in unzipEntries
  assertThrowsWith(() => unzipEntries(new Uint8Array([0x50, 0x4b])), /过短/, "short zip");
  const bombZip = buildZipArchive(
    [{ name: "bomb.xml", data: new Uint8Array(2 * 1024 * 1024), compress: true }],
    (raw) => zlib.deflateRawSync(raw, { level: 9 }),
  );
  assertThrowsWith(() => unzipEntries(bombZip, undefined, 64 * 1024), /上限/, "unzip bomb cap");
});

// ---------------------------------------------------------------------------
// 4. CSV / TSV / PSV / JSONL / JSON / RTF / HTML / PDF
// ---------------------------------------------------------------------------

test("CSV, TSV, PSV, JSONL, JSON, RTF, HTML, and PDF parsers handle edge cases cleanly", () => {
  // CSV with BOM, quoted newlines, escaped quotes, CJK
  const csv = '\uFEFF姓名,备注,分数\r\n"张三","第1行\n包含""引号""与,逗号",98\r\n"李四","正常",87';
  const parsedCsv = parseDelimitedTable(csv);
  assert.deepEqual(parsedCsv.sheets[0]?.columns, ["姓名", "备注", "分数"]);
  assert.deepEqual(parsedCsv.sheets[0]?.rows, [
    ["张三", '第1行\n包含"引号"与,逗号', "98"],
    ["李四", "正常", "87"],
  ]);

  // TSV & PSV sniffing
  const parsedTsv = parseDelimitedTable("colA\tcolB\n10\t20\n30\t40");
  assert.deepEqual(parsedTsv.sheets[0]?.columns, ["colA", "colB"]);
  assert.deepEqual(parsedTsv.sheets[0]?.rows, [
    ["10", "20"],
    ["30", "40"],
  ]);
  const parsedPsv = parseDelimitedTable("k|v\nfoo|bar\nbaz|qux");
  assert.deepEqual(parsedPsv.sheets[0]?.columns, ["k", "v"]);

  // JSONL ignoring trailing truncated line
  const jsonl = '{"id":1,"name":"Alpha"}\n{"id":2,"name":"Beta","extra":true}\n{"id":3,"broken';
  const parsedJsonl = parseJsonTable(jsonl, true);
  assert.ok(parsedJsonl !== null);
  assert.deepEqual(parsedJsonl?.sheets[0]?.columns, ["id", "name", "extra"]);
  assert.deepEqual(parsedJsonl?.sheets[0]?.rows, [
    ["1", "Alpha", ""],
    ["2", "Beta", "true"],
  ]);

  // JSON pretty formatter + table
  const jsonText = '[{"env":"prod","ok":true},{"env":"stage","ok":false}]';
  const pretty = formatJsonPreview(jsonText);
  assert.equal(pretty.valid, true);
  assert.equal(pretty.kind, "array");
  assert.ok(pretty.formatted.includes('\n  {'));
  const jsonTbl = parseJsonTable(jsonText, false);
  assert.equal(jsonTbl?.sheets[0]?.rows.length, 2);
  assert.equal(formatJsonPreview("{bad json").valid, false);

  // RTF with bold, italic, Unicode CJK, skipped fonttbl
  const rtf = "{\\rtf1\\ansi{\\fonttbl{\\f0 Helvetica;}}\\b Bold \\i Italic\\i0\\b0 \\u20013?\\u25991?\\par Line 2}";
  const rtfDoc = parseRtfText(rtf);
  assert.equal(rtfDoc.blocks.length, 2);
  if (rtfDoc.blocks[0]?.kind === "paragraph") {
    const joined = rtfDoc.blocks[0].runs.map((r) => r.text).join("");
    assert.ok(joined.includes("Bold"));
    assert.ok(joined.includes("Italic"));
    assert.ok(joined.includes("中文"));
  }

  // HTML previewHtml -> structured DocBlock[] with script/style/unsafe link stripped
  const html = `<html><head><style>body{color:red}</style></head><body>
    <script>alert(1)</script>
    <h1>文档标题</h1>
    <p>包含 <b>加粗</b> 与 <a href="https://example.com">安全链接</a> 和 <a href="javascript:alert(1)">危险链接</a></p>
    <ul><li>条一</li><li>条二</li></ul>
    <table><tr><th>列A</th><th>列B</th></tr><tr><td>值1</td><td>值2</td></tr></table>
  </body></html>`;
  const htmlDoc = parseHtmlToDocBlocks(html);
  assert.equal(htmlDoc.blocks[0]?.kind, "heading");
  const allText = JSON.stringify(htmlDoc.blocks);
  assert.equal(allText.includes("alert(1)"), false, "must strip script contents");
  assert.equal(allText.includes("javascript:"), false, "must strip unsafe href schemes");
  assert.ok(htmlDoc.blocks.some((b) => b.kind === "table"));

  // PDF page counter: /Type /Page (not /Pages) AND /Count fallback
  const pdfWithPages = encodeUtf8(
    "%PDF-1.7\n1 0 obj << /Type /Pages /Count 3 >> endobj\n2 0 obj << /Type /Page >> endobj\n3 0 obj << /Type /Page >> endobj\n4 0 obj << /Type /Page >> endobj\n",
  );
  assert.equal(countPdfPages(pdfWithPages), 3);
  const pdfObjStmFallback = encodeUtf8("%PDF-1.7\n1 0 obj << /Type /Pages /Kids [] /Count 12 >> endobj\n");
  assert.equal(countPdfPages(pdfObjStmFallback), 12);
});

// ---------------------------------------------------------------------------
// 5. Lightbox Zoom, Pan, Rotation & Preview Classification
// ---------------------------------------------------------------------------

test("lightbox zoom, pan clamping, rotation swap, double-tap toggle, and gallery wrapping math", () => {
  assert.equal(clampLightboxZoom(-5), MOBILE_LIGHTBOX_FIT_ZOOM);
  assert.equal(clampLightboxZoom(0.1), MOBILE_LIGHTBOX_MIN_ZOOM);
  assert.equal(clampLightboxZoom(99), MOBILE_LIGHTBOX_MAX_ZOOM);

  assert.equal(toggleLightboxDoubleTapScale(MOBILE_LIGHTBOX_FIT_ZOOM), MOBILE_LIGHTBOX_DOUBLE_TAP_ZOOM);
  assert.equal(toggleLightboxDoubleTapScale(2.5), MOBILE_LIGHTBOX_FIT_ZOOM);

  assert.equal(stepLightboxZoom(1, 1), 1.25);
  assert.equal(stepLightboxZoom(1, -1), 0.75);
  assert.equal(formatLightboxZoomPercent(2.5), "250%");

  // Landscape 1200x800 in 400x600 stage: fitRatio = 400/1200 = 1/3 -> base 400x266.67, actualScale = 3
  const stage = { w: 400, h: 600 };
  const fit0 = computeFittedImageBox({ w: 1200, h: 800 }, stage, 0);
  assert.ok(Math.abs(fit0.visual.w - 400) < 0.1);
  assert.ok(Math.abs(fit0.visual.h - 266.67) < 0.2);
  assert.ok(Math.abs(fit0.actualScale - 3) < 0.01);

  // Small 160x120 image never upscaled past 100%
  const smallFit = computeFittedImageBox({ w: 160, h: 120 }, stage, 0);
  assert.equal(smallFit.visual.w, 160);
  assert.equal(smallFit.visual.h, 120);
  assert.equal(smallFit.actualScale, 1);

  // Rotated 90 deg swaps visual width & height
  const fit90 = computeFittedImageBox({ w: 1200, h: 800 }, stage, 90);
  assert.equal(normalizeRotationDeg(450), 90);
  assert.ok(fit90.visual.w <= stage.w + 0.01 && fit90.visual.h <= stage.h + 0.01);
  assert.ok(fit90.visual.h > fit90.visual.w, "rotated 1200x800 must be taller than wide");

  // Pan clamping: fits at 1x -> x=0, y=0; overflows at 2.5x -> clamped strictly to edge
  assert.equal(canLightboxPan(1, fit0.visual, stage), false);
  assert.deepEqual(clampLightboxPan({ scale: 1, x: 100, y: -100 }, fit0.visual, stage), { scale: 1, x: 0, y: 0 });
  assert.equal(canLightboxPan(2.5, fit0.visual, stage), true);
  const clamped = clampLightboxPan({ scale: 2.5, x: 9999, y: -9999 }, fit0.visual, stage);
  assert.ok(Math.abs(clamped.x - (400 * 2.5 - 400) / 2) < 0.1);
  assert.ok(Math.abs(clamped.y - -((fit0.visual.h * 2.5 - 600) / 2)) < 0.5);

  assert.equal(wrapLightboxIndex(-1, 5), 4);
  assert.equal(wrapLightboxIndex(5, 5), 0);
  assert.equal(
    formatLightboxMeta({ sizeLabel: "736 KB", natural: { w: 1920, h: 1080 }, index: 1, count: 4 }),
    "736 KB · 1920 × 1080 · 2 / 4",
  );
});

test("detectMobilePreviewKind and shouldChunkFetchBinaryPreview classify all Desktop-parity formats", () => {
  assert.equal(detectMobilePreviewKind("photo.png"), "image");
  assert.equal(detectMobilePreviewKind("hero.heic"), "image");
  assert.equal(detectMobilePreviewKind("logo.svg"), "svg");
  assert.equal(detectMobilePreviewKind("report.xlsx"), "table");
  assert.equal(detectMobilePreviewKind("data.csv"), "table");
  assert.equal(detectMobilePreviewKind("events.jsonl"), "table");
  assert.equal(detectMobilePreviewKind("spec.docx"), "doc");
  assert.equal(detectMobilePreviewKind("legacy.doc"), "doc");
  assert.equal(detectMobilePreviewKind("notes.rtf"), "doc");
  assert.equal(detectMobilePreviewKind("deck.pptx"), "slides");
  assert.equal(detectMobilePreviewKind("manual.pdf"), "pdf");
  assert.equal(detectMobilePreviewKind("index.html"), "html");
  assert.equal(detectMobilePreviewKind("config.json"), "json");
  assert.equal(detectMobilePreviewKind("README.md"), "markdown");
  assert.equal(detectMobilePreviewKind("clip.mp4"), "video");
  assert.equal(detectMobilePreviewKind("voice.mp3"), "audio");
  assert.equal(detectMobilePreviewKind("main.ts"), "code");
  assert.equal(detectMobilePreviewKind("archive.bin", { binary: true }), "binary");

  // Chunked binary fetch decision
  assert.equal(
    shouldChunkFetchBinaryPreview({ binary: true, truncated: true, size: 4 * 1024 * 1024 }, "report.xlsx"),
    true,
  );
  assert.equal(
    shouldChunkFetchBinaryPreview({ binary: true, truncated: true, size: 4 * 1024 * 1024 }, "photo.png"),
    true,
  );
  assert.equal(
    shouldChunkFetchBinaryPreview(
      { binary: true, truncated: true, size: MOBILE_BINARY_PREVIEW_MAX_BYTES + 1 },
      "huge.pdf",
    ),
    false,
  );
  assert.equal(
    shouldChunkFetchBinaryPreview(
      { binary: true, truncated: true, size: 100_000, previewHtml: "<p>converted</p>" },
      "legacy.doc",
    ),
    false,
  );
});

// ---------------------------------------------------------------------------
// 6. Cross-Platform Wiring & UI Guardrail Contracts
// ---------------------------------------------------------------------------

test("new & updated mobile and HarmonyOS NEXT files obey zero-emoji, palette, wiring, and security guardrails", async () => {
  const EMOJI_RE = /\p{Extended_Pictographic}/u;
  const LEGACY_PINK = ["#FF7EA8", "#EE5F8E", "#FFE3EC", "#FFB3C8", "#FFEAF2", "#F7C8DC", "#B8336A", "#FF9DBD"];
  const BRAND_REF_RE = /\bbrand\.(pink|blush|plum|lavender|pinkContainer|pinkPressed)\b/;

  const mobileFiles = [
    "../src/lib/filePreview.ts",
    "../src/components/MobileLightboxModal.tsx",
    "../src/components/MobileRichPreviewRenderers.tsx",
    "../src/components/MobileFileViewer.tsx",
  ];

  for (const rel of mobileFiles) {
    const src = await readRepoRelative(rel);
    assert.equal(EMOJI_RE.test(src), false, `${rel} must contain zero emojis`);
    assert.equal(/\bAlert\.alert\s*\(/.test(src), false, `${rel} must not call Alert.alert`);
    assert.equal(BRAND_REF_RE.test(src), false, `${rel} must not reference brand.* tokens`);
    assert.equal(/Linking\.openURL\([^)]*file:\/\//i.test(src), false, `${rel} must never pass file:// to Linking.openURL`);
    const upper = src.toUpperCase();
    for (const hex of LEGACY_PINK) {
      assert.equal(upper.includes(hex), false, `${rel} must not contain legacy pink ${hex}`);
    }
  }

  // detail.tsx wires MobileLightboxModal on both pending composer thumbnails & queued prompt thumbnails
  const detailSrc = await readRepoRelative("../src/components/detail.tsx");
  assert.ok(/MobileLightboxModal/.test(detailSrc), "detail.tsx must import and render MobileLightboxModal");
  assert.ok(/openPicturesLightbox\(q\.pictures,\s*0\)/.test(detailSrc), "queued prompt thumbnail must open MobileLightboxModal");
  assert.ok(/openPicturesLightbox\(pictures,\s*i\)/.test(detailSrc), "pending composer thumbnail must open MobileLightboxModal");

  // agent/[key].tsx wires siblingImages & onSelectTarget while preserving canUseMobileChatUi & agent.runtime
  const routeSrc = await readRepoRelative("../src/app/agent/[key].tsx");
  assert.ok(/siblingImages=\{fileGallery\}/.test(routeSrc));
  assert.ok(/onSelectTarget=\{setFileTarget\}/.test(routeSrc));
  assert.ok(/canUseMobileChatUi/.test(routeSrc));

  // HarmonyOS NEXT MobileAgentDetail.tsx adds direct 文件 tab mounting lazy WorkbenchView mobileLayout
  const harmonySrc = await readRepoRelative("../../desktop/src/mobile/MobileAgentDetail.tsx");
  assert.ok(/type\s+DetailSeg\s*=[^;\n]*["']files["']/.test(harmonySrc), "MobileAgentDetail DetailSeg must include files");
  assert.ok(/const\s+WorkbenchView\s*=\s*lazy\(/.test(harmonySrc), "MobileAgentDetail must lazy-import WorkbenchView");
  assert.ok(/<WorkbenchView\s+agentKey=\{agent\.key\}\s+mobileLayout\s*\/>/.test(harmonySrc), "MobileAgentDetail must mount WorkbenchView mobileLayout");
  assert.ok(/id:\s*["']files["'][^}]*label:\s*["']文件["']/.test(harmonySrc), "MobileAgentDetail must render 文件 tab");
});
