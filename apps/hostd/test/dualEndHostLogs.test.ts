/** v0.2.66 host log storms: stale terminals / closed portals logged as `internal` errors; non-regular files. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FilesError, readFileSlice } from "../src/files.ts";
import { classifyRpcHandlerError } from "../src/host.ts";

test("gone-target errors from hc / portal manager are not_found, other failures stay internal", () => {
  assert.deepEqual(classifyRpcHandlerError(new Error("agent target term_6614eb2c67ed21f not found")), {
    code: "not_found",
    message: "agent target term_6614eb2c67ed21f not found",
  });
  assert.equal(classifyRpcHandlerError(new Error("回传窗口不存在或已关闭")).code, "not_found");
  assert.equal(classifyRpcHandlerError(new Error("The operation was aborted due to timeout")).code, "internal");
  assert.equal(classifyRpcHandlerError("boom").code, "internal");
});

test("files.read refuses a FIFO cleanly instead of blocking or surfacing an errno", { skip: process.platform === "win32" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "hp-fifo-"));
  try {
    execFileSync("mkfifo", [join(root, "pipe")]);
    await assert.rejects(
      readFileSlice(root, { path: "pipe" }),
      (e) => e instanceof FilesError && (e as FilesError & { code: string }).code === "bad_request",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
