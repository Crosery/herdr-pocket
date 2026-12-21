import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
  FILE_ENCODINGS,
  FILES_LIMITS,
  UTF16BE_BOM_BYTES,
  UTF16LE_BOM_BYTES,
  UTF8_BOM_BYTES,
  decodeBytesWithEncoding,
  detectFileEncoding,
  encodeTextWithEncoding,
  normalizeFileEncoding,
  type FileEncoding,
} from "@herdr-pocket/protocol";
import { FilesError, looksBinary, readFileSlice, writeFileContent } from "../src/files.ts";

const codeOf = (err: unknown) => (err instanceof FilesError ? err.code : (err as { code?: string })?.code);

let root: string;

before(() => {
  root = mkdtempSync(join(tmpdir(), "hp-encoding-roundtrip-"));
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("P0 file encoding auto-detection, explicit reopen, lossless roundtrip, and transcoding", () => {
  test("auto-detects all 9 encodings accurately and rejects binary payloads", async () => {
    const fixtures: Array<{ name: string; encoding: FileEncoding; bom: boolean; text: string }> = [
      {
        name: "utf8.ts",
        encoding: "utf-8",
        bom: false,
        text: "// UTF-8 普通源码\nexport const msg = '你好世界';\n",
      },
      {
        name: "utf8-bom.ts",
        encoding: "utf-8-bom",
        bom: true,
        text: "// UTF-8 BOM 源码\nexport const title = '带 BOM 文件';\n",
      },
      {
        name: "gbk-cn.txt",
        encoding: "gb18030",
        bom: false,
        text: "// 编码自动识别与无损保存\n你好世界，这是简体中文 GB18030 / GBK 测试文件。\n",
      },
      {
        name: "big5-tw.txt",
        encoding: "big5",
        bom: false,
        text: "// 編輯器狀態列支援切換編碼與縮排\n繁體中文測試檔案，支援自動識別與儲存。\n",
      },
      {
        name: "sjis-jp.txt",
        encoding: "shift_jis",
        bom: false,
        text: "// 日本語コメント\n日本語のテストファイルです。文字コード自動判別。\n",
      },
      {
        name: "euckr-kr.txt",
        encoding: "euc-kr",
        bom: false,
        text: "// 한국어 주석\n한국어 인코딩 자동 감지 테스트 파일입니다.\n",
      },
      {
        name: "utf16le.txt",
        encoding: "utf-16le",
        bom: true,
        text: "UTF-16 LE 中文测试与 emoji 🚀\r\n第二行内容\r\n",
      },
      {
        name: "utf16be.txt",
        encoding: "utf-16be",
        bom: true,
        text: "UTF-16 BE 中文测试与 emoji 🎉\n第二行内容\n",
      },
      {
        name: "latin1.txt",
        encoding: "iso-8859-1",
        bom: false,
        text: "café résumé naïve über Straße — 100% ISO-8859-1\n".replace("—", "-"),
      },
    ];

    for (const fx of fixtures) {
      const raw = encodeTextWithEncoding(fx.text, fx.encoding);
      writeFileSync(join(root, fx.name), raw);

      const res = await readFileSlice(root, { path: fx.name });
      assert.equal(res.binary, false, `${fx.name} must not be detected as binary`);
      assert.equal(res.encoding, fx.encoding, `${fx.name} encoding mismatch`);
      assert.equal(res.bom, fx.bom, `${fx.name} BOM flag mismatch`);
      assert.equal(res.text, fx.text, `${fx.name} decoded text mismatch`);
      assert.equal(res.text?.startsWith("\uFEFF"), false, `${fx.name} decoded text must not leak BOM U+FEFF`);
    }

    // Standalone looksBinary(2-byte BOM without totalSize) must remain true for legacy binary-sniff contract
    assert.equal(looksBinary(Uint8Array.from([0xff, 0xfe])), true);
    assert.equal(looksBinary(Uint8Array.from([0xfe, 0xff])), true);

    // Binary payloads MUST stay classified as binary (including forged UTF-16 BOM binaries, C1/nonchar/PUA, and odd >8 KiB files)
    const oddUtf16Over8KiB = new Uint8Array(8193);
    oddUtf16Over8KiB[0] = 0xff;
    oddUtf16Over8KiB[1] = 0xfe;
    for (let i = 2; i < 8192; i += 2) {
      oddUtf16Over8KiB[i] = 0x41;
      oddUtf16Over8KiB[i + 1] = 0x00;
    }
    oddUtf16Over8KiB[8192] = 0x42;

    const binarySamples: Array<[string, Uint8Array, boolean]> = [
      ["png.bin", Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]), true],
      ["sqlite.bin", Buffer.from("SQLite format 3\0\x10\x00\x01\x01\x00\x40\x20\x20", "latin1"), true],
      ["odd-utf16.bin", Uint8Array.from([0xff, 0xfe, 0x41]), true],
      ["bad-utf8.bin", Uint8Array.from([0xff, 0xfe, 0xfd]), true],
      ["forged-le-deadbeef.bin", Uint8Array.from([0xff, 0xfe, 0xde, 0xad, 0xbe, 0xef]), true],
      ["forged-be-deadbeef.bin", Uint8Array.from([0xfe, 0xff, 0xde, 0xad, 0xbe, 0xef]), true],
      ["utf16-nonchar-ffff.bin", Uint8Array.from([0xff, 0xfe, 0xff, 0xff]), true],
      ["utf16-nonchar-fffe.bin", Uint8Array.from([0xff, 0xfe, 0xfe, 0xff]), true],
      ["utf16-nonchar-fdd0.bin", Uint8Array.from([0xff, 0xfe, 0xd0, 0xfd]), true],
      ["utf16-repl-fffd.bin", Uint8Array.from([0xff, 0xfe, 0xfd, 0xff]), true],
      ["utf16-del.bin", Uint8Array.from([0xff, 0xfe, 0x7f, 0x00]), true],
      ["utf16-c1.bin", Uint8Array.from([0xff, 0xfe, 0x85, 0x00]), true],
      ["utf16-odd-8193.bin", oddUtf16Over8KiB, false],
      ["utf32le.bin", Uint8Array.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]), true],
      ["c0-ctrl.bin", Uint8Array.from([0x41, 0x42, 0x03, 0x04, 0x45]), true],
      ["c1-bin.bin", Uint8Array.from([0x80, 0x85, 0x90, 0x9f, 0x81]), true],
    ];
    for (const [name, bytes, checkSniffLooksBinary] of binarySamples) {
      if (checkSniffLooksBinary) {
        assert.equal(looksBinary(bytes), true, `${name} must satisfy looksBinary() === true`);
      }
      writeFileSync(join(root, name), bytes);
      const res = await readFileSlice(root, { path: name });
      assert.equal(res.binary, true, `${name} must read as binary`);
      assert.equal(res.text, undefined);
    }
  });

  test("GB18030 full roundtrip preserves 2-byte GBK, 4-byte BMP CJK Ext-A, and 4-byte non-BMP emoji", async () => {
    const sample = "标准简体中文 + 扩展字符 㐀㐁 + 非BMP表情 🚀🎉\n";
    const encoded = encodeTextWithEncoding(sample, "gb18030");
    // Verify actual multi-byte GB18030 encoding (NOT UTF-8)
    assert.notDeepEqual(encoded, Buffer.from(sample, "utf8"));
    assert.equal(decodeBytesWithEncoding(encoded, "gb18030"), sample);

    const written = await writeFileContent(root, {
      path: "gb18030-full.txt",
      content: sample,
      encoding: "gb18030",
    });
    assert.equal(written.encoding, "gb18030");
    assert.equal(written.bom, false);
    assert.deepEqual(readFileSync(join(root, "gb18030-full.txt")), Buffer.from(encoded));

    const readBack = await readFileSlice(root, { path: "gb18030-full.txt" });
    assert.equal(readBack.encoding, "gb18030");
    assert.equal(readBack.text, sample);
  });

  test("editing an existing non-UTF-8 file without specifying encoding preserves its exact on-disk encoding & BOM", async () => {
    const cases: Array<{ name: string; encoding: FileEncoding; initial: string; edited: string; expectedBom?: Uint8Array }> = [
      {
        name: "preserve-gbk.txt",
        encoding: "gb18030",
        initial: "原始简体中文内容\n",
        edited: "更新后的简体中文内容：保存不应变成乱码\n",
      },
      {
        name: "preserve-utf8-bom.txt",
        encoding: "utf-8-bom",
        initial: "带 BOM 的第一行\n",
        edited: "带 BOM 的第一行\n新增第二行\n",
        expectedBom: UTF8_BOM_BYTES,
      },
      {
        name: "preserve-utf16le.txt",
        encoding: "utf-16le",
        initial: "小端编码初始内容\r\n",
        edited: "小端编码修改后内容\r\n第二行\r\n",
        expectedBom: UTF16LE_BOM_BYTES,
      },
      {
        name: "preserve-utf16be.txt",
        encoding: "utf-16be",
        initial: "大端编码初始内容\n",
        edited: "大端编码修改后内容\n",
        expectedBom: UTF16BE_BOM_BYTES,
      },
      {
        name: "preserve-sjis.txt",
        encoding: "shift_jis",
        initial: "日本語の初期テキストです。\n",
        edited: "日本語の編集後テキストです。\n",
      },
      {
        name: "preserve-big5.txt",
        encoding: "big5",
        initial: "繁體中文原始內容。\n",
        edited: "繁體中文編輯後內容。\n",
      },
      {
        name: "preserve-latin1.txt",
        encoding: "iso-8859-1",
        initial: "café naïve\n",
        edited: "café résumé über\n",
      },
    ];

    for (const c of cases) {
      writeFileSync(join(root, c.name), encodeTextWithEncoding(c.initial, c.encoding));
      const beforeRead = await readFileSlice(root, { path: c.name });
      assert.equal(beforeRead.encoding, c.encoding);

      // Save WITHOUT explicit encoding parameter -> must preserve original encoding!
      const saved = await writeFileContent(root, {
        path: c.name,
        content: c.edited,
        expectedMtime: beforeRead.mtime,
      });
      assert.equal(saved.encoding, c.encoding, `${c.name} must preserve ${c.encoding}`);
      const diskBytes = readFileSync(join(root, c.name));
      assert.deepEqual(
        diskBytes,
        Buffer.from(encodeTextWithEncoding(c.edited, c.encoding)),
        `${c.name} disk bytes must match exact ${c.encoding} encoding`,
      );
      if (c.expectedBom) {
        assert.deepEqual(
          Uint8Array.from(diskBytes.subarray(0, c.expectedBom.length)),
          c.expectedBom,
          `${c.name} must retain BOM prefix`,
        );
      }

      const afterRead = await readFileSlice(root, { path: c.name });
      assert.equal(afterRead.encoding, c.encoding);
      assert.equal(afterRead.text, c.edited);
    }
  });

  test("explicit reopen with encoding and cross-encoding save produce exact bytes", async () => {
    const text = "编码转换测试：简体中文与 ASCII 123\n";
    // Start as GB18030
    await writeFileContent(root, { path: "transcode.txt", content: text, encoding: "gb18030" });
    const gbkBytes = readFileSync(join(root, "transcode.txt"));
    assert.deepEqual(gbkBytes, Buffer.from(encodeTextWithEncoding(text, "gb18030")));

    // Explicit reopen using alias "gbk" returns exact text
    const reopenGbk = await readFileSlice(root, { path: "transcode.txt", encoding: "gbk" });
    assert.equal(reopenGbk.encoding, "gb18030");
    assert.equal(reopenGbk.text, text);

    // Explicit reopen as iso-8859-1 interprets the exact raw bytes as Latin-1
    const reopenLatin1 = await readFileSlice(root, { path: "transcode.txt", encoding: "latin1" });
    assert.equal(reopenLatin1.encoding, "iso-8859-1");
    assert.equal(reopenLatin1.text?.length, gbkBytes.length);
    assert.notEqual(reopenLatin1.text, text);

    // Cross-encoding save: GB18030 -> UTF-8 with BOM
    const savedBom = await writeFileContent(root, {
      path: "transcode.txt",
      content: text,
      encoding: "utf-8-bom",
      force: true,
    });
    assert.equal(savedBom.encoding, "utf-8-bom");
    assert.equal(savedBom.bom, true);
    const bomBytes = readFileSync(join(root, "transcode.txt"));
    assert.deepEqual(Uint8Array.from(bomBytes.subarray(0, 3)), UTF8_BOM_BYTES);
    assert.equal(bomBytes.subarray(3).toString("utf8"), text);

    // Cross-encoding save: UTF-8 with BOM -> UTF-16 LE
    const saved16le = await writeFileContent(root, {
      path: "transcode.txt",
      content: text,
      encoding: "utf-16le",
      force: true,
    });
    assert.equal(saved16le.encoding, "utf-16le");
    assert.equal(saved16le.bom, true);
    const leBytes = readFileSync(join(root, "transcode.txt"));
    assert.deepEqual(Uint8Array.from(leBytes.subarray(0, 2)), UTF16LE_BOM_BYTES);
    assert.equal(leBytes.subarray(2).toString("utf16le"), text);

    // Cross-encoding save: UTF-16 LE -> UTF-16 BE
    const saved16be = await writeFileContent(root, {
      path: "transcode.txt",
      content: text,
      encoding: "utf-16be",
      force: true,
    });
    assert.equal(saved16be.encoding, "utf-16be");
    assert.equal(saved16be.bom, true);
    const beBytes = readFileSync(join(root, "transcode.txt"));
    assert.deepEqual(Uint8Array.from(beBytes.subarray(0, 2)), UTF16BE_BOM_BYTES);
    const backRead = await readFileSlice(root, { path: "transcode.txt" });
    assert.equal(backRead.encoding, "utf-16be");
    assert.equal(backRead.text, text);
  });

  test("chunked multi-byte reading across UTF-8 BOM, GB18030, UTF-16LE, UTF-16BE, Shift-JIS never splits characters", async () => {
    const chunkCases: Array<{ name: string; encoding: FileEncoding; text: string; maxBytes: number }> = [
      { name: "chunk-utf8bom.txt", encoding: "utf-8-bom", text: "你好世界测试分片读取！".repeat(4), maxBytes: 11 },
      { name: "chunk-gb18030.txt", encoding: "gb18030", text: "简体中文分片测试㐀🚀正常！".repeat(4), maxBytes: 9 },
      { name: "chunk-utf16le.txt", encoding: "utf-16le", text: "小端分片🚀测试内容\n".repeat(4), maxBytes: 13 },
      { name: "chunk-utf16be.txt", encoding: "utf-16be", text: "大端分片🎉测试内容\n".repeat(4), maxBytes: 13 },
      { name: "chunk-sjis.txt", encoding: "shift_jis", text: "日本語チャンク分割テストです。".repeat(3), maxBytes: 9 },
    ];

    for (const cc of chunkCases) {
      writeFileSync(join(root, cc.name), encodeTextWithEncoding(cc.text, cc.encoding));
      let offset = 0;
      let rebuilt = "";
      let detectedEnc: FileEncoding | undefined;
      for (let guard = 0; guard < 120; guard += 1) {
        const slice = await readFileSlice(root, {
          path: cc.name,
          offset,
          maxBytes: cc.maxBytes,
        });
        assert.equal(slice.binary, false);
        detectedEnc ??= slice.encoding;
        assert.equal(slice.encoding, cc.encoding);
        rebuilt += slice.text ?? "";
        if (!slice.truncated) break;
        assert.ok(slice.bytes > 0, `progress stalled on ${cc.name} at offset ${offset}`);
        offset = slice.offset + slice.bytes;
      }
      assert.equal(rebuilt, cc.text, `chunked rebuild failed for ${cc.name}`);
      assert.equal(detectedEnc, cc.encoding);
    }
  });

  test("invalid or unknown encoding names are rejected cleanly with bad_request and 5 MiB encoded cap is enforced", async () => {
    writeFileSync(join(root, "safe.txt"), "hello\n", "utf8");
    const badEncodings = ["", "   ", "utf-32", "ebcdic", "invalid-charset", "../../etc/passwd", "ascii\0utf-8"];

    for (const bad of badEncodings) {
      assert.equal(normalizeFileEncoding(bad), null);
      await assert.rejects(
        readFileSlice(root, { path: "safe.txt", encoding: bad }),
        (err) => codeOf(err) === "bad_request",
        `readFileSlice must reject invalid encoding ${JSON.stringify(bad)}`,
      );
      await assert.rejects(
        writeFileContent(root, { path: "safe.txt", content: "updated", encoding: bad }),
        (err) => codeOf(err) === "bad_request",
        `writeFileContent must reject invalid encoding ${JSON.stringify(bad)}`,
      );
    }
    assert.equal(readFileSync(join(root, "safe.txt"), "utf8"), "hello\n");

    // 3 MiB ASCII fits UTF-8 (3 MiB <= 5 MiB) but exceeds 5 MiB when encoded to UTF-16LE (~6 MiB)
    const threeMbAscii = "A".repeat(Math.floor(FILES_LIMITS.writeMax * 0.6));
    await assert.rejects(
      writeFileContent(root, { path: "too-big-utf16.txt", content: threeMbAscii, encoding: "utf-16le" }),
      (err) => codeOf(err) === "bad_request",
    );

    // Sanity: every canonical encoding in FILE_ENCODINGS normalizes to itself and roundtrips ASCII
    for (const enc of FILE_ENCODINGS) {
      assert.equal(normalizeFileEncoding(enc), enc);
      const raw = encodeTextWithEncoding("hello world\n", enc);
      const det = detectFileEncoding(raw);
      assert.equal(det.binary, false);
      assert.equal(decodeBytesWithEncoding(raw, enc), "hello world\n");
    }
  });

  test("P2-3: saving empty string to UTF-16LE/UTF-16BE keeps 2-byte BOM editable without bricking into binary", async () => {
    const cases: Array<{ name: string; encoding: FileEncoding; bom: Uint8Array }> = [
      { name: "empty-utf16le.txt", encoding: "utf-16le", bom: UTF16LE_BOM_BYTES },
      { name: "empty-utf16be.txt", encoding: "utf-16be", bom: UTF16BE_BOM_BYTES },
    ];
    for (const c of cases) {
      writeFileSync(join(root, c.name), encodeTextWithEncoding("初始内容\n", c.encoding));
      const cleared = await writeFileContent(root, { path: c.name, content: "", force: true });
      assert.equal(cleared.encoding, c.encoding);
      assert.equal(cleared.bom, true);
      assert.deepEqual(readFileSync(join(root, c.name)), Buffer.from(c.bom));

      const emptyRead = await readFileSlice(root, { path: c.name });
      assert.equal(emptyRead.binary, false, `${c.name} must remain text after clearing to empty string`);
      assert.equal(emptyRead.encoding, c.encoding);
      assert.equal(emptyRead.bom, true);
      assert.equal(emptyRead.text, "");

      // Subsequent save without explicit encoding must still preserve UTF-16 + BOM
      const rewritten = await writeFileContent(root, {
        path: c.name,
        content: "清空后重新写入\n",
        expectedMtime: emptyRead.mtime,
      });
      assert.equal(rewritten.encoding, c.encoding);
      assert.equal(rewritten.bom, true);
      assert.deepEqual(
        readFileSync(join(root, c.name)),
        Buffer.from(encodeTextWithEncoding("清空后重新写入\n", c.encoding)),
      );
    }
  });

  test("P2-4: UTF-16 random-access mid-surrogate offset skips low surrogate with zero U+FFFD & Shift-JIS U+00A5 parity", async () => {
    for (const enc of ["utf-16le", "utf-16be"] as const) {
      const name = `surrogate-random-${enc}.txt`;
      writeFileSync(join(root, name), encodeTextWithEncoding("🚀A", enc));

      // offset=1 (inside BOM) aligns to byte 2 and reads full "🚀A"
      const at1 = await readFileSlice(root, { path: name, offset: 1, maxBytes: 16 });
      assert.equal(at1.offset, 2);
      assert.equal(at1.text, "🚀A");
      assert.equal(at1.text?.includes("\uFFFD"), false);

      // offset=3 (odd inside high surrogate -> aligns to byte 4 = low surrogate -> skips to byte 6 = "A")
      const at3 = await readFileSlice(root, { path: name, offset: 3, maxBytes: 16 });
      assert.equal(at3.offset, 6);
      assert.equal(at3.text, "A");
      assert.equal(at3.text?.includes("\uFFFD"), false);

      // offset=4 (directly on low surrogate -> skips to byte 6 = "A")
      const at4 = await readFileSlice(root, { path: name, offset: 4, maxBytes: 16 });
      assert.equal(at4.offset, 6);
      assert.equal(at4.text, "A");
      assert.equal(at4.text?.includes("\uFFFD"), false);
    }

    // WHATWG Shift_JIS encoder parity with Rust encoding_rs::SHIFT_JIS (U+00A5 -> 0x5C, U+203E -> 0x7E)
    const sjisYen = encodeTextWithEncoding("¥100‾", "shift_jis");
    assert.deepEqual(Array.from(sjisYen), [0x5c, 0x31, 0x30, 0x30, 0x7e]);
  });

  test("Round-3 PUA ratio gate: allows legitimate UTF-16 Powerline/Nerd Font icons (U+E0B0/U+F8FF) while still blocking forged binaries", async () => {
    const validText = "prompt \uE0B0 branch main \uF8FF 中文提示\n";
    for (const enc of ["utf-16le", "utf-16be"] as const) {
      const name = `powerline-${enc}.txt`;
      const written = await writeFileContent(root, { path: name, content: validText, encoding: enc });
      assert.equal(written.encoding, enc);
      assert.equal(written.bom, true);

      const readBack = await readFileSlice(root, { path: name });
      assert.equal(readBack.binary, false, `${name} with Powerline/Nerd Font PUA glyphs must not be misclassified as binary`);
      assert.equal(readBack.encoding, enc);
      assert.equal(readBack.bom, true);
      assert.equal(readBack.text, validText);

      // Subsequent save without explicit encoding must keep exact UTF-16 encoding & PUA glyphs
      const updated = `${validText}second line \uE0B0\n`;
      const saved = await writeFileContent(root, { path: name, content: updated, expectedMtime: readBack.mtime });
      assert.equal(saved.encoding, enc);
      const readAgain = await readFileSlice(root, { path: name });
      assert.equal(readAgain.binary, false);
      assert.equal(readAgain.text, updated);
    }

    // Forged FF FE DE AD BE EF & pure PUA payloads MUST remain rejected as binary
    const forgedSamples: Array<[string, Uint8Array]> = [
      ["forged-deadbeef-r3.bin", Uint8Array.from([0xff, 0xfe, 0xde, 0xad, 0xbe, 0xef])],
      ["pure-pua-r3.bin", encodeTextWithEncoding("\uE0B0\uF8FF", "utf-16le")],
    ];
    for (const [name, bytes] of forgedSamples) {
      writeFileSync(join(root, name), bytes);
      const res = await readFileSlice(root, { path: name });
      assert.equal(res.binary, true, `${name} must still be rejected as binary`);
    }
  });
});
