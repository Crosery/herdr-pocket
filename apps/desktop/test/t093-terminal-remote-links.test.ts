import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyTerminalLink, findLinkAtCell, findTerminalLinksForBufferLine, findWordSelectionAtCell,
  resolveBareTerminalFileLink, terminalLinkOrigin, type TerminalBufferCellLike, type TerminalBufferLike,
} from "../src/lib/terminalLinks.ts";

function cell(chars: string, width = 1): TerminalBufferCellLike {
  return { getChars: () => chars, getWidth: () => width };
}

// xterm columns are cells; scanner offsets are UTF-16 and ranges are one-based.
function buffer(rows: string[], wrapped = false): TerminalBufferLike {
  const lines = rows.map((row, index) => {
    const cells = Array.from(row).flatMap(char => char.charCodeAt(0) > 127
      ? [cell(char, 2), cell("", 0)] : [cell(char)]);
    return {
      isWrapped: wrapped && index > 0,
      length: cells.length,
      getCell: (column: number) => cells[column],
    };
  });
  return { length: lines.length, getNullCell: () => cell(""), getLine: index => lines[index] };
}

test("terminal URL provider, pointer hit testing and selection agree for remote web targets", () => {
  // Addresses are terminal output fixtures only; no connection is opened.
  for (const text of [
    "https://pocket.example.com/watch?q=1#part",
    "http://127.0.0.1:3000/preview",
    "localhost:3000/media/movie.mp4",
    "127.0.0.1:3000/picture.png",
    "[::1]:3000/app?q=1#preview",
    "192.0.2.1:3000/file.pdf",
    ":3000/path?q=1#section",
  ]) {
    const buf = buffer(["入口：" + text + "。"]);
    const left = "入口：".length * 2;
    const range = { start: { x: left + 1, y: 1 }, end: { x: left + text.length, y: 1 } };
    const expected = { kind: "url", text, range };
    assert.deepEqual(findTerminalLinksForBufferLine(buf, 1, "remote"), [expected]);
    for (const col of [left, left + text.length - 1]) {
      assert.deepEqual(findLinkAtCell(buf, 0, col, "remote"), expected);
    }
    assert.equal(findLinkAtCell(buf, 0, left - 1, "remote"), null);
    assert.equal(findLinkAtCell(buf, 0, left + text.length, "remote"), null);
    assert.deepEqual(findWordSelectionAtCell(buf, 0, left, buf.getLine(0)!.length, "remote"),
      { row: 0, col: left, length: text.length });
  }
});

test("soft-wrapped remote address beats a file-like path and cannot seed bare media file lookup", () => {
  const first = "localhost:3000/";
  const second = "media/clip.mp4";
  const wrapped = buffer([first, second], true);
  const link = {
    kind: "url", text: first + second,
    range: { start: { x: 1, y: 1 }, end: { x: second.length, y: 2 } },
  };
  assert.deepEqual(findTerminalLinksForBufferLine(wrapped, 1, "remote"), [link]);
  assert.deepEqual(findTerminalLinksForBufferLine(wrapped, 2, "remote"), [link]);
  assert.deepEqual(findLinkAtCell(wrapped, 1, second.length - 1, "remote"), link);

  const history = buffer(["media/clip.mp4", first + second, "clip.mp4"]);
  assert.equal(resolveBareTerminalFileLink(history, "clip.mp4", 2, undefined, "remote"), "media/clip.mp4");
});

test("local terminal behavior remains opt-in for web addresses and file locations stay files", () => {
  const row = buffer(["localhost:3000 :3000/path?q=1#part"]);
  assert.deepEqual(findTerminalLinksForBufferLine(row, 1), []);
  assert.deepEqual(findTerminalLinksForBufferLine(row, 1, "local"), []);
  const files = ["./demo.png", "src/view.ts:3000:4", "file:///workspace/demo/clip.mp4", "/workspace/demo/sound.wav"];
  const sample = buffer([files.join(" ")]);
  const links = findTerminalLinksForBufferLine(sample, 1, "remote");
  assert.deepEqual(links.map(({ kind, text }) => [kind, text]), files.map(text => ["file", text]));
  assert.deepEqual(links, findTerminalLinksForBufferLine(sample, 1));
});

test("a live OSC destination overrides its label only on the matching buffer cells", () => {
  const label = "https://pocket.example.com";
  const next = "./clip.mp4";
  const buf = buffer([label + " " + next, next]);
  const osc = { text: ":3000/preview", range: { start: { x: 1, y: 1 }, end: { x: label.length, y: 1 } } };
  assert.equal(findLinkAtCell(buf, 0, 0, "remote", osc)?.text, osc.text);
  assert.equal(findLinkAtCell(buf, 0, label.length - 1, "remote", osc)?.text, osc.text);
  assert.equal(findLinkAtCell(buf, 0, label.length, "remote", osc), null);
  assert.equal(findLinkAtCell(buf, 0, label.length + 1, "remote", osc)?.text, next);
  assert.equal(findLinkAtCell(buf, 1, 0, "remote", osc)?.text, next);
});

test("only a known local identity may use the system browser, even on OSC targets", () => {
  const source = { key: "source/hc:terminal", deviceId: "source" };
  const remote = terminalLinkOrigin(source, "viewer");
  const local = terminalLinkOrigin(source, "source");
  assert.equal(local, "local");
  assert.equal(remote, "remote");
  assert.equal(terminalLinkOrigin(source, null), "remote");
  const http = "https://pocket.example.com/media.mp4";
  assert.equal(classifyTerminalLink(http, local), "local-web");
  assert.equal(classifyTerminalLink(http, remote), "remote-web");
  for (const partial of [{ ...source, deviceId: "" }, { ...source, key: "" }]) {
    const missing = terminalLinkOrigin(partial, source.deviceId);
    assert.equal(missing, "unknown");
    assert.equal(classifyTerminalLink(http, missing), "blocked");
    assert.equal(classifyTerminalLink("file:///workspace/demo/sample.mp4", missing), "blocked");
  }
  for (const url of [":3000/file.pdf", "[::1]:3000/demo.mp4", "localhost:3000/photo.png"]) {
    assert.equal(classifyTerminalLink(url, remote), "remote-web");
  }
  for (const path of ["./demo.png", "file:///workspace/demo/sample.mp4", "src/view.ts:3000:4"]) {
    assert.equal(classifyTerminalLink(path, remote), "file");
  }
  for (const url of ["mailto:viewer@example.com", "tel:123"]) {
    assert.equal(classifyTerminalLink(url, remote), "blocked");
    assert.equal(classifyTerminalLink(url, local), "external");
  }
  assert.equal(classifyTerminalLink("data:text/plain,hello", remote), "blocked");
});
