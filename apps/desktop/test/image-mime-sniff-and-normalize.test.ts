import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizePutFileMime, prepareDroppedFiles, sniffRasterImageMime } from "../src/lib/dropPreview";

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00]);
const WEBP_BYTES = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
const GIF_BYTES = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00]);

const toB64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

describe("client image MIME magic-byte sniffing & normalization (fixes 第 1 张图片的内容和类型对不上)", () => {
  it("sniffs PNG, JPEG, WebP, and GIF headers accurately and returns null for non-raster payloads", () => {
    assert.equal(sniffRasterImageMime(PNG_BYTES), "image/png");
    assert.equal(sniffRasterImageMime(JPEG_BYTES), "image/jpeg");
    assert.equal(sniffRasterImageMime(WEBP_BYTES), "image/webp");
    assert.equal(sniffRasterImageMime(GIF_BYTES), "image/gif");
    assert.equal(sniffRasterImageMime(new TextEncoder().encode("not an image")), null);
  });

  it("normalizes every misnamed cross-format raster pair before terminal.put (including queued retry items)", () => {
    const samples: Array<{ actual: "image/jpeg" | "image/png" | "image/webp" | "image/gif"; ext: string; bytes: Uint8Array }> = [
      { actual: "image/jpeg", ext: "jpg", bytes: JPEG_BYTES },
      { actual: "image/png", ext: "png", bytes: PNG_BYTES },
      { actual: "image/webp", ext: "webp", bytes: WEBP_BYTES },
      { actual: "image/gif", ext: "gif", bytes: GIF_BYTES },
    ];
    const wrongMimes = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/jpg"];

    for (const s of samples) {
      for (const declared of wrongMimes) {
        const res = normalizePutFileMime({
          name: `wechat-shot.${declared.split("/")[1]}`,
          mime: declared,
          data: toB64(s.bytes),
        });
        assert.equal(res.mime, s.actual);
        if (declared !== s.actual) {
          assert.ok(res.name.endsWith(`.${s.ext}`), `expected .${s.ext} for ${res.name}`);
        }
      }
    }
  });

  it("aligns misnamed JPEG-saved-as-.png files during prepareDroppedFiles without rejecting", async () => {
    const misnamed = new File([JPEG_BYTES], "screenshot.png", { type: "image/png" });
    const { added, notice } = await prepareDroppedFiles([], [misnamed], 6, 5 * 1024 * 1024, 15 * 1024 * 1024);
    assert.equal(notice, undefined);
    assert.equal(added.length, 1);
    assert.equal(added[0]!.mime, "image/jpeg");
    assert.equal(added[0]!.put?.mime, "image/jpeg");
    assert.equal(added[0]!.put?.name, "screenshot.jpg");
  });

  it("leaves non-image attachments untouched", () => {
    const orig = { name: "notes.txt", mime: "text/plain", data: Buffer.from("hello").toString("base64") };
    assert.deepEqual(normalizePutFileMime(orig), orig);
  });
});
