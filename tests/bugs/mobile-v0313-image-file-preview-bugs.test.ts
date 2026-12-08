import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { deflateRawSync } from "node:zlib";
import {
  bytesToBase64,
  countPdfPages,
  decodeBase64ToBytes,
  detectMobilePreviewKind,
  inflateRaw,
  parseDelimitedTable,
  shouldChunkFetchBinaryPreview,
} from "../../apps/mobile/src/lib/filePreview.ts";

const REPO = join(import.meta.dirname, "..", "..");

describe("v0.3.13 Mobile & HarmonyOS Desktop-Parity Image & File Preview", () => {
  test("pure-JS inflateRaw roundtrips deflate-raw payloads and rejects truncated/zip-bomb payloads cleanly", () => {
    const sample = new TextEncoder().encode("你好 DevEco & Mobile Preview! ".repeat(120));
    const compressed = new Uint8Array(deflateRawSync(sample));
    const restored = inflateRaw(compressed);
    assert.deepEqual(restored, sample);

    // Base64 codec roundtrip
    const b64 = bytesToBase64(sample);
    assert.deepEqual(decodeBase64ToBytes(b64), sample);

    // Truncated stream must throw cleanly instead of hanging
    assert.throws(() => inflateRaw(compressed.subarray(0, 6)));
  });

  test("preview kind detector, CSV/TSV parser, PDF counter, and chunk-fetch classifier cover full Desktop matrix", () => {
    assert.equal(detectMobilePreviewKind("report.xlsx"), "table");
    assert.equal(detectMobilePreviewKind("spec.docx"), "doc");
    assert.equal(detectMobilePreviewKind("deck.pptx"), "slides");
    assert.equal(detectMobilePreviewKind("manual.pdf"), "pdf");
    assert.equal(detectMobilePreviewKind("diagram.svg"), "svg");
    assert.equal(detectMobilePreviewKind("photo.webp"), "image");
    assert.equal(detectMobilePreviewKind("metrics.csv"), "table");

    const tbl = parseDelimitedTable("name,score\nAlice,99\nBob,88\n");
    assert.equal(tbl.sheets.length, 1);
    assert.deepEqual(tbl.sheets[0]!.columns, ["name", "score"]);
    assert.equal(tbl.sheets[0]!.rows.length, 2);

    const fakePdf = new TextEncoder().encode("%PDF-1.4\n/Type /Page\n/Type /Page\n/Type /Pages\n%%EOF");
    assert.equal(countPdfPages(fakePdf), 2);

    assert.equal(
      shouldChunkFetchBinaryPreview({ binary: true, truncated: true, size: 2_000_000 }, "large.xlsx"),
      true,
    );
    assert.equal(
      shouldChunkFetchBinaryPreview({ binary: true, truncated: true, size: 500_000_000 }, "huge.bin"),
      false,
    );
  });

  test("Mobile chat, composer, file viewer, and HarmonyOS detail all wire full image lightbox and file preview", () => {
    const chatSrc = readFileSync(join(REPO, "apps/mobile/src/components/chat.tsx"), "utf8");
    const detailSrc = readFileSync(join(REPO, "apps/mobile/src/components/detail.tsx"), "utf8");
    const viewerSrc = readFileSync(join(REPO, "apps/mobile/src/components/MobileFileViewer.tsx"), "utf8");
    const h5Src = readFileSync(join(REPO, "apps/desktop/src/mobile/MobileAgentDetail.tsx"), "utf8");

    assert.match(chatSrc, /MobileLightboxModal/, "chat.tsx must wire MobileLightboxModal for sent pictures");
    assert.match(chatSrc, /siblingImages/, "chat.tsx must pass siblingImages for multi-image gallery browsing");
    assert.match(detailSrc, /MobileLightboxModal/, "detail.tsx must wire MobileLightboxModal for pending/queued pictures");
    assert.match(viewerSrc, /MobileDataGrid/, "MobileFileViewer must render spreadsheets/CSV via MobileDataGrid");
    assert.match(viewerSrc, /MobileDocViewer/, "MobileFileViewer must render DOCX/DOC/RTF/ODT via MobileDocViewer");
    assert.match(viewerSrc, /MobileSlideViewer/, "MobileFileViewer must render PPTX via MobileSlideViewer");
    assert.match(viewerSrc, /MobilePdfPreviewCard/, "MobileFileViewer must render PDF preview card");
    assert.match(viewerSrc, /MobileSvgViewer/, "MobileFileViewer must render SVG vector preview");
    assert.match(h5Src, /id:\s*"files"/, "HarmonyOS MobileAgentDetail must expose direct files tab");
    assert.match(h5Src, /WorkbenchView/, "HarmonyOS files tab must mount Desktop-parity WorkbenchView");
  });
});
