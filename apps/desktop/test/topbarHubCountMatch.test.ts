import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SHELL_WORK_PATH = fileURLToPath(new URL("../src/shell/ShellWork.tsx", import.meta.url));

test("ShellWork filters default blank native space identically to BrowserSpacesHub when native WebView is unsupported", () => {
  const src = readFileSync(SHELL_WORK_PATH, "utf8");
  const idx = src.indexOf("const browserTopbarSummary");
  assert.ok(idx >= 0, "ShellWork.tsx must define browserTopbarSummary");
  const slice = src.slice(Math.max(0, idx - 600), idx + 500);

  assert.match(
    slice,
    /native\.browserSupported\(\)/,
    "ShellWork.tsx must check native.browserSupported() before counting default blank native browser space on H5",
  );
  assert.match(
    slice,
    /about:blank/,
    "ShellWork.tsx must exclude the default unnavigated about:blank native space when native WebView is unsupported so topbar badge matches BrowserSpacesHub count 1:1",
  );
});
