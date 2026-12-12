import assert from "node:assert/strict";
import test from "node:test";
import { resolveDocumentLink, embeddedImageTarget, chooseImageUri, imageReadKey } from "../src/lib/documentMedia.ts";

test("Markdown: resolve beside the document, decode once, preserve line range and query semantics", () => {
  assert.equal(resolveDocumentLink("../图%20片/%2520%23.png?cache=2", "notes/a")?.path, "notes/图 片/%20#.png");
  assert.equal(resolveDocumentLink("./page.html#part", "/project/docs")?.path, "/project/docs/page.html");
  assert.equal(resolveDocumentLink("../view.ts#L4-L8", "docs/sub")?.lineEnd, 8);
  assert.equal(resolveDocumentLink("shots/a.png", "D:\\work\\docs")?.path, "D:/work/docs/shots/a.png");
  assert.equal(resolveDocumentLink("file:///tmp/%E5%9B%BE.png", "docs")?.path, "/tmp/图.png");
  assert.equal(resolveDocumentLink("./view.html", "")?.path, "view.html");
  for (const dest of ["https://example.com/a.png", "#other", "//example.com/b.png", "../../top.png", "%2e%2e/%2e%2e/top.png"]) {
    assert.equal(resolveDocumentLink(dest, "docs"), null);
  }
});

test("passive HTML reads can only target workspace images and never escape via absolute, sibling-root or encoded paths", () => {
  const doc = "/project/notes/chapter";
  assert.equal(embeddedImageTarget("../assets/demo.png", doc, "/project")?.path, "notes/assets/demo.png");
  assert.equal(embeddedImageTarget("a%20b.jpg", "notes", "/project")?.path, "notes/a b.jpg");
  assert.equal(embeddedImageTarget("x.png", "/project-two/docs", "/project"), null);
  assert.equal(embeddedImageTarget("x.png", "D:/work/docs", "D:\\work")?.path, "docs/x.png");
  for (const dest of ["/tmp/a.png", "file:///tmp/b.png", "~/a.jpg", "../code.ts", "../../../outside.png", "%2fetc/abc.jpg", "%2e%2e/%2e%2e/%2e%2e/x.png", "../.git/a.png", "*.png", "data:text/html,hi"]) {
    assert.equal(embeddedImageTarget(dest, doc, "/project"), null, dest);
  }
});

test("delayed previous media and partial buffers never become the new image", () => {
  const first = imageReadKey("host", "agent", "one.png");
  const other = imageReadKey("host", "agent", "two.png");
  assert.ok(first !== imageReadKey("host", "other", "one.png"));
  const data = { base64: "AQID", mime: "application/octet-stream", size: 3, truncated: false };
  assert.equal(chooseImageUri(first, other, "two.png", data, null, null), null);
  assert.equal(chooseImageUri(first, first, "one.png", data, null, null), "data:image/png;base64,AQID");
  assert.equal(chooseImageUri(first, first, "one.png", { ...data, truncated: true }, new Uint8Array(2), null), null);
  assert.equal(chooseImageUri(first, first, "one.png", { ...data, truncated: true }, new Uint8Array([1, 2, 3]), null), "data:image/png;base64,AQID");
});
