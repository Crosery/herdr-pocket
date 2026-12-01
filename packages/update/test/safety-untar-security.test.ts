import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { gzipSync } from "node:zlib";
import { extractTar, extractTarGz, readTar, tarVersion } from "../src/untar.ts";

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

function makeHeader(
  name: string,
  o: { size?: number; type?: string; link?: string; mode?: number; prefix?: string; base256Size?: boolean; magic?: string } = {},
): Buffer {
  const h = Buffer.alloc(512);
  const put = (s: string, at: number, len: number) => h.write(s, at, len, "utf8");
  const num = (n: number, at: number, len: number) => put(`${n.toString(8).padStart(len - 1, "0")}\0`, at, len);
  put(name, 0, 100);
  num(o.mode ?? 0o644, 100, 8);
  num(0, 108, 8);
  num(0, 116, 8);
  const size = o.size ?? 0;
  if (o.base256Size) {
    h[124] = 0x80;
    let v = size;
    for (let i = 135; i >= 125; i--) {
      h[i] = v % 256;
      v = Math.floor(v / 256);
    }
  } else {
    num(size, 124, 12);
  }
  num(0, 136, 12);
  put(o.type ?? "0", 156, 1);
  put(o.link ?? "", 157, 100);
  put(o.magic ?? "ustar\x0000", 257, 8);
  if (o.prefix) put(o.prefix, 345, 155);
  h.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  put(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
  return h;
}

const pad512 = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
const fileEntry = (name: string, body: Buffer | string, o: Parameters<typeof makeHeader>[1] = {}): Buffer[] => {
  const buf = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  return [makeHeader(name, { ...o, size: buf.length }), pad512(buf)];
};

function paxRecords(records: Record<string, string>, type: "x" | "g" = "x"): Buffer[] {
  const chunks: Buffer[] = [];
  for (const [k, v] of Object.entries(records)) {
    const tail = Buffer.from(` ${k}=${v}\n`, "utf8");
    let len = tail.length + 1;
    while (Buffer.byteLength(String(len)) + tail.length !== len) {
      len = Buffer.byteLength(String(len)) + tail.length;
    }
    chunks.push(Buffer.from(String(len), "utf8"), tail);
  }
  const payload = Buffer.concat(chunks);
  return [makeHeader("PaxHeader", { type, size: payload.length }), pad512(payload)];
}

function gnuLong(name: string, type: "L" | "K" = "L"): Buffer[] {
  const payload = Buffer.concat([Buffer.from(name, "utf8"), Buffer.from([0])]);
  return [makeHeader("././@LongLink", { type, size: payload.length }), pad512(payload)];
}

const buildTar = (...parts: Buffer[][]) => Buffer.concat([...parts.flat(), Buffer.alloc(1024)]);

const tempDirs: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "hp-safety-untar-"));
  tempDirs.push(d);
  return d;
};
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe("safety: untar parser formats, boundaries & edge cases", () => {
  test("readTar parses empty, zero-padded, short (<512B), base-256 sizes, ustar 100/155 limits & entry types", () => {
    assert.deepEqual(readTar(Buffer.alloc(0)), []);
    assert.deepEqual(readTar(Buffer.alloc(511)), []);
    assert.deepEqual(readTar(Buffer.alloc(1024)), []);

    const name100 = "a".repeat(100);
    const prefix155 = "p".repeat(155);
    const body = Buffer.from("binary\x00payload");
    const archive = buildTar(
      fileEntry(name100, body, { base256Size: true, mode: 0o755 }),
      fileEntry("leaf.txt", "prefixed", { prefix: prefix155 }),
      fileEntry("nul-type.txt", "ok", { type: "\0" }),
      fileEntry("contiguous.txt", "ct", { type: "7" }),
      [makeHeader("subdir/", { type: "5", mode: 0o750 })],
      [makeHeader("sym", { type: "2", link: "leaf.txt" })],
      [makeHeader("hard", { type: "1", link: "nul-type.txt" })],
      [makeHeader("char-dev", { type: "3" })],
      [makeHeader("fifo", { type: "6" })],
    );

    const entries = readTar(archive);
    assert.equal(entries.length, 9);
    assert.equal(entries[0]!.name, name100);
    assert.deepEqual(entries[0]!.data, body);
    assert.equal(entries[0]!.mode, 0o755);
    assert.equal(entries[1]!.name, `${prefix155}/leaf.txt`);
    assert.equal(entries[2]!.type, "file");
    assert.equal(entries[3]!.type, "file");
    assert.equal(entries[4]!.type, "dir");
    assert.equal(entries[5]!.type, "symlink");
    assert.equal(entries[5]!.link, "leaf.txt");
    assert.equal(entries[6]!.type, "hardlink");
    assert.equal(entries[7]!.type, "other");
    assert.equal(entries[8]!.type, "other");
  });

  test("readTar honors PAX global skip, UTF-8 multi-byte PAX path/linkpath, GNU L/K long names, and precedence", () => {
    const longLink = `nested/${"dir/".repeat(40)}target.txt`;
    const utf8Path = "pkg/中文目录/说明-αβγ.txt";
    const archive = buildTar(
      paxRecords({ comment: "global-header-ignored" }, "g"),
      gnuLong("pkg/gnu-only-name.txt", "L"),
      paxRecords({ path: utf8Path, linkpath: "ignored-link" }, "x"),
      fileEntry("short-fallback.txt", "pax wins over gnu and ustar"),
      gnuLong(longLink, "K"),
      [makeHeader("pkg/long-symlink", { type: "2", link: "truncated" })],
      fileEntry("pkg/after.txt", "next entry clean"),
    );

    const entries = readTar(archive);
    assert.equal(entries.length, 3);
    assert.equal(entries[0]!.name, utf8Path);
    assert.equal(entries[0]!.data.toString("utf8"), "pax wins over gnu and ustar");
    assert.equal(entries[1]!.name, "pkg/long-symlink");
    assert.equal(entries[1]!.link, longLink);
    assert.equal(entries[2]!.name, "pkg/after.txt");
  });

  test("extractTar handles strip, exclude prefix boundaries, hardlinks, valid symlinks, and mode floor", () => {
    const dest = makeTemp();
    const archive = buildTar(
      [makeHeader("top/", { type: "5" })],
      fileEntry("top/root-file.txt", "root-data", { mode: 0o000 }),
      fileEntry("top/docs/secret.md", "excluded"),
      fileEntry("top/docs2/keep.md", "must-not-be-excluded"),
      [makeHeader("top/hard-copy.txt", { type: "1", link: "top/root-file.txt" })],
      [makeHeader("top/sub/rel-link.txt", { type: "2", link: "../root-file.txt" })],
    );

    extractTar(archive, dest, { strip: 1, exclude: ["/docs/"] });
    assert.equal(readFileSync(join(dest, "root-file.txt"), "utf8"), "root-data");
    assert.equal(readFileSync(join(dest, "hard-copy.txt"), "utf8"), "root-data");
    assert.equal(readFileSync(join(dest, "docs2/keep.md"), "utf8"), "must-not-be-excluded");
    assert.equal(existsSync(join(dest, "docs")), false);
    assert.equal(readFileSync(join(dest, "sub/rel-link.txt"), "utf8"), "root-data");

    if (process.platform !== "win32") {
      // On POSIX, file symlinks remain real symlinks; on Windows (junctions=true) extractTar copies file targets.
      assert.ok(lstatSync(join(dest, "sub/rel-link.txt")).isSymbolicLink());
      // Owner rw floor (0o600) is always guaranteed even when archive mode was 0o000.
      assert.equal(statSync(join(dest, "root-file.txt")).mode & 0o600, 0o600);
    }
  });

  test("extractTar rejects direct traversal, absolute paths, Windows drive prefixes, and escaping links", () => {
    const unsafePaths = [
      "../escape.txt",
      "top/../../escape.txt",
      "top/sub/../escape.txt",
      "top\\..\\..\\escape.txt",
      "/etc/passwd",
      "C:\\Windows\\system.ini",
      "d:relative-drive.txt",
    ];
    for (const p of unsafePaths) {
      assert.throws(
        () => extractTar(buildTar(fileEntry(p, "x")), makeTemp(), { strip: 0 }),
        /unsafe path/,
        `expected rejection for ${p}`,
      );
    }

    const unsafeLinks: Array<{ name: string; type: "1" | "2"; link: string; strip: number }> = [
      { name: "top/sym", type: "2", link: "../../outside", strip: 1 },
      { name: "top/sub/sym", type: "2", link: "../../../outside", strip: 1 },
      { name: "top/abs", type: "2", link: "/etc/hosts", strip: 1 },
      { name: "top/hard", type: "1", link: "top/../../outside", strip: 1 },
    ];
    for (const tc of unsafeLinks) {
      assert.throws(
        () => extractTar(buildTar([makeHeader(tc.name, { type: tc.type, link: tc.link })]), makeTemp(), { strip: tc.strip }),
        /unsafe path|outside the archive/,
        `expected link rejection for ${tc.name} -> ${tc.link}`,
      );
    }
  });

  test("tarVersion validates top-level package.json and rejects missing, nested-only, or malformed versions", () => {
    const dir = makeTemp();
    const writeGz = (name: string, tarBuf: Buffer) => {
      const p = join(dir, name);
      writeFileSync(p, gzipSync(tarBuf));
      return p;
    };

    const okGz = writeGz("ok.tar.gz", buildTar(fileEntry("release-2.3.4/package.json", JSON.stringify({ version: "2.3.4" }))));
    assert.equal(tarVersion(okGz), "2.3.4");

    const nestedOnly = writeGz(
      "nested.tar.gz",
      buildTar(fileEntry("release-2.3.4/apps/relay/package.json", JSON.stringify({ version: "2.3.4" }))),
    );
    assert.throws(() => tarVersion(nestedOnly), /no package\.json with a version/);

    const emptyVersion = writeGz(
      "empty-ver.tar.gz",
      buildTar(fileEntry("release/package.json", JSON.stringify({ version: "" }))),
    );
    assert.throws(() => tarVersion(emptyVersion), /no package\.json with a version/);

    const badJson = writeGz("bad-json.tar.gz", buildTar(fileEntry("release/package.json", "{not-json")));
    assert.throws(() => tarVersion(badJson));

    // extractTarGz roundtrip with strip=1
    const out = join(dir, "unpacked");
    extractTarGz(okGz, out, { strip: 1 });
    assert.equal(JSON.parse(readFileSync(join(out, "package.json"), "utf8")).version, "2.3.4");
  });

  test("PBT (48 seeded archives): random trees unpack byte-for-byte inside dest without leaking into parent", () => {
    const rng = createRng(0x7a2f11e);
    for (let tc = 0; tc < 48; tc++) {
      const parent = makeTemp();
      const dest = join(parent, "out");
      const fileCount = 1 + Math.floor(rng() * 8);
      const expected = new Map<string, Buffer>();
      const parts: Buffer[][] = [[makeHeader(`root-${tc}/`, { type: "5" })]];

      for (let i = 0; i < fileCount; i++) {
        const depth = Math.floor(rng() * 3);
        const segs = Array.from({ length: depth }, (_, d) => `d${d}_${Math.floor(rng() * 3)}`);
        const rel = [...segs, `file_${i}.bin`].join("/");
        const len = Math.floor(rng() * 700);
        const data = Buffer.alloc(len);
        for (let b = 0; b < len; b++) data[b] = Math.floor(rng() * 256);
        expected.set(rel, data);
        parts.push(fileEntry(`root-${tc}/${rel}`, data));
      }

      extractTar(buildTar(...parts), dest, { strip: 1 });
      assert.deepEqual(readdirSync(parent), ["out"], `unexpected file escaped dest at case ${tc}`);
      for (const [rel, data] of expected) {
        const actual = readFileSync(join(dest, ...rel.split("/")));
        assert.deepEqual(actual, data, `content mismatch for ${rel} at case ${tc}`);
      }
    }
  });
});
