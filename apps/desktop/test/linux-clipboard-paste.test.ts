import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  clipboardAttachmentsToFiles,
  tryHandleNativeClipboardPaste,
  type ChatPasteInsertRange,
} from "../src/lib/chatPasteBridge.ts";
import type { StagedAttachment } from "../src/lib/dropPreview.ts";
import {
  isClipboardFileUriText,
  shouldProbeNativeClipboardForPaste,
  type ClipboardPasteProbeInput,
} from "../src/lib/finderDrop.ts";

const DESKTOP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function makeClipboardData(opts: {
  files?: unknown[];
  items?: Array<{ kind?: string; type?: string; getAsFile?: () => File | null }>;
  types?: string[];
  formats?: Record<string, string>;
}): ClipboardPasteProbeInput {
  const formats = opts.formats ?? {};
  return {
    files: opts.files ?? [],
    items: opts.items ?? [],
    types: opts.types ?? [],
    getData: (fmt: string) => formats[fmt] ?? "",
  };
}

describe("Issue #32: Linux WebKitGTK Ctrl+V clipboard paste", () => {
  test("isClipboardFileUriText accepts pure file:// lines and Nautilus copy/cut headers only", () => {
    assert.equal(isClipboardFileUriText("file:///home/alice/shot.png"), true);
    assert.equal(
      isClipboardFileUriText("copy\nfile:///home/alice/my%20docs/%E4%B8%AD%E6%96%87.png\nfile:///tmp/a.txt"),
      true,
    );
    assert.equal(isClipboardFileUriText("cut\n# comment\nfile://localhost/tmp/moved.md"), true);

    assert.equal(isClipboardFileUriText("hello world"), false);
    assert.equal(isClipboardFileUriText("copy"), false);
    assert.equal(isClipboardFileUriText("copy\nhello world"), false);
    assert.equal(isClipboardFileUriText("file:///tmp/a.png\nplain text line"), false);
    assert.equal(isClipboardFileUriText("https://example.com/image.png"), false);
    assert.equal(isClipboardFileUriText("   \n "), false);
  });

  test("shouldProbeNativeClipboardForPaste probes Linux Tauri screenshots & file URIs while skipping plain text and non-Linux", () => {
    // Screenshot in WebKitGTK: empty files, empty items, empty plain text
    assert.equal(
      shouldProbeNativeClipboardForPaste(makeClipboardData({}), { platform: "linux", tauri: true }),
      true,
    );
    // Null clipboardData on Linux Tauri
    assert.equal(shouldProbeNativeClipboardForPaste(null, { platform: "linux", tauri: true }), true);
    // Image MIME advertised without File object
    assert.equal(
      shouldProbeNativeClipboardForPaste(
        makeClipboardData({ types: ["image/png"], formats: { "text/plain": "" } }),
        { platform: "linux", tauri: true },
      ),
      true,
    );
    // Broken WebKitGTK file item whose getAsFile() returns null
    assert.equal(
      shouldProbeNativeClipboardForPaste(
        makeClipboardData({
          items: [{ kind: "file", type: "image/png", getAsFile: () => null }],
        }),
        { platform: "linux", tauri: true },
      ),
      true,
    );
    // Nautilus copy\nfile://... payload
    assert.equal(
      shouldProbeNativeClipboardForPaste(
        makeClipboardData({
          types: ["x-special/gnome-copied-files", "text/uri-list", "text/plain"],
          formats: { "text/plain": "copy\nfile:///home/alice/Pictures/shot.png" },
        }),
        { platform: "linux", tauri: true },
      ),
      true,
    );
    // Plain text must NEVER probe native clipboard
    assert.equal(
      shouldProbeNativeClipboardForPaste(
        makeClipboardData({
          types: ["text/plain"],
          formats: { "text/plain": "git status --short" },
        }),
        { platform: "linux", tauri: true },
      ),
      false,
    );
    // Mixed text + file:// must NEVER probe native clipboard
    assert.equal(
      shouldProbeNativeClipboardForPaste(
        makeClipboardData({
          types: ["text/plain"],
          formats: { "text/plain": "see file:///home/alice/a.png for details" },
        }),
        { platform: "linux", tauri: true },
      ),
      false,
    );
    // Standard DataTransfer.files already populated -> skip native probe
    assert.equal(
      shouldProbeNativeClipboardForPaste(
        makeClipboardData({
          files: [new File(["abc"], "shot.png", { type: "image/png" })],
        }),
        { platform: "linux", tauri: true },
      ),
      false,
    );
    // macOS / Windows / non-Tauri must return false
    assert.equal(
      shouldProbeNativeClipboardForPaste(makeClipboardData({}), { platform: "macos", tauri: true }),
      false,
    );
    assert.equal(
      shouldProbeNativeClipboardForPaste(makeClipboardData({}), { platform: "windows", tauri: true }),
      false,
    );
    assert.equal(
      shouldProbeNativeClipboardForPaste(makeClipboardData({}), { platform: "linux", tauri: false }),
      false,
    );
  });

  test("clipboardAttachmentsToFiles decodes base64 PNG payloads and skips empty/invalid entries", () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const b64 = Buffer.from(pngBytes).toString("base64");
    const files = clipboardAttachmentsToFiles([
      {
        path: "/home/alice/.local/state/herdr-pocket/attachments/clipboard-image-1.png",
        name: "clipboard-image.png",
        isDir: false,
        size: pngBytes.length,
        mime: "image/png",
        base64: b64,
      },
      {
        path: "/home/alice/large.zip",
        name: "large.zip",
        isDir: false,
        size: 1024,
      },
      {
        path: "/home/alice/broken.png",
        name: "broken.png",
        isDir: false,
        size: 10,
        mime: "image/png",
        base64: "%%%not-base64%%%",
      },
    ]);
    assert.equal(files.length, 1);
    assert.equal(files[0]!.name, "clipboard-image.png");
    assert.equal(files[0]!.type, "image/png");
    assert.equal(files[0]!.size, pngBytes.length);
  });

  test("tryHandleNativeClipboardPaste stages zero-copy hostRef on local host and uploads File on remote host", async () => {
    let prevented = false;
    let includeBase64Arg: boolean | undefined;
    let staged: StagedAttachment[] = [];
    let stagedRange: ChatPasteInsertRange | undefined;
    let uploadedFiles: File[] = [];
    let fallbackRestored = "";

    const range: ChatPasteInsertRange = { start: 2, end: 2, snapshotValue: "hi" };

    // 1. Local host screenshot paste (zero-copy hostRef, includeBase64 = false)
    let settled!: Promise<void>;
    const claimedLocal = tryHandleNativeClipboardPaste(
      {
        clipboardData: makeClipboardData({}),
        preventDefault: () => {
          prevented = true;
        },
        agentDeviceId: "dev-local",
        existingAttachments: [],
        maxFiles: 6,
        insertRange: range,
        resolveLocalHostId: async () => "dev-local",
        stageAttachments: (added, r) => {
          staged = added;
          stagedRange = r;
        },
        handleFiles: async (files) => {
          uploadedFiles = files;
        },
        onFallbackText: (text) => {
          fallbackRestored = text;
        },
        probe: (data) => shouldProbeNativeClipboardForPaste(data, { platform: "linux", tauri: true }),
        nativeAvailable: () => true,
        readNativeClipboard: async (inc) => {
          includeBase64Arg = inc;
          return [
            {
              path: "/home/alice/.local/state/herdr-pocket/attachments/clipboard-image-1.png",
              name: "clipboard-image.png",
              isDir: false,
              size: 128,
              mime: "image/png",
            },
          ];
        },
      },
      (p) => {
        settled = p;
      },
    );
    assert.equal(claimedLocal, true);
    assert.equal(prevented, true);
    await settled;
    assert.equal(includeBase64Arg, false);
    assert.equal(staged.length, 1);
    assert.equal(
      staged[0]!.hostRef,
      "/home/alice/.local/state/herdr-pocket/attachments/clipboard-image-1.png",
    );
    assert.equal(staged[0]!.kind, "image");
    assert.deepEqual(stagedRange, range);
    assert.equal(uploadedFiles.length, 0);
    assert.equal(fallbackRestored, "");

    // 2. Remote host screenshot paste (includeBase64 = true -> reconstruct File -> handleFiles)
    staged = [];
    const b64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    const claimedRemote = tryHandleNativeClipboardPaste(
      {
        clipboardData: makeClipboardData({ types: ["image/png"] }),
        preventDefault: () => {},
        agentDeviceId: "dev-remote",
        existingAttachments: [],
        maxFiles: 6,
        insertRange: range,
        resolveLocalHostId: async () => "dev-local",
        stageAttachments: (added) => {
          staged = added;
        },
        handleFiles: async (files) => {
          uploadedFiles = files;
        },
        probe: (data) => shouldProbeNativeClipboardForPaste(data, { platform: "linux", tauri: true }),
        nativeAvailable: () => true,
        readNativeClipboard: async (inc) => {
          includeBase64Arg = inc;
          return [
            {
              path: "/home/alice/.local/state/herdr-pocket/attachments/clipboard-image-2.png",
              name: "clipboard-image.png",
              isDir: false,
              size: 4,
              mime: "image/png",
              base64: b64,
            },
          ];
        },
      },
      (p) => {
        settled = p;
      },
    );
    assert.equal(claimedRemote, true);
    await settled;
    assert.equal(includeBase64Arg, true);
    assert.equal(staged.length, 0);
    assert.equal(uploadedFiles.length, 1);
    assert.equal(uploadedFiles[0]!.name, "clipboard-image.png");
    assert.equal(uploadedFiles[0]!.type, "image/png");

    // 3. Fallback text restoration if native clipboard returns empty for file:// text
    let restoredText = "";
    const claimedFallback = tryHandleNativeClipboardPaste(
      {
        clipboardData: makeClipboardData({
          formats: { "text/plain": "file:///home/alice/missing.png" },
        }),
        preventDefault: () => {},
        agentDeviceId: "dev-local",
        existingAttachments: [],
        maxFiles: 6,
        resolveLocalHostId: async () => "dev-local",
        stageAttachments: () => {},
        handleFiles: async () => {},
        onFallbackText: (text) => {
          restoredText = text;
        },
        probe: (data) => shouldProbeNativeClipboardForPaste(data, { platform: "linux", tauri: true }),
        nativeAvailable: () => true,
        readNativeClipboard: async () => [],
      },
      (p) => {
        settled = p;
      },
    );
    assert.equal(claimedFallback, true);
    await settled;
    assert.equal(restoredText, "file:///home/alice/missing.png");

    // 4. Plain text paste is never claimed
    let plainPrevented = false;
    const claimedPlain = tryHandleNativeClipboardPaste({
      clipboardData: makeClipboardData({ formats: { "text/plain": "echo hello" } }),
      preventDefault: () => {
        plainPrevented = true;
      },
      agentDeviceId: "dev-local",
      existingAttachments: [],
      maxFiles: 6,
      resolveLocalHostId: async () => "dev-local",
      stageAttachments: () => {},
      handleFiles: async () => {},
      probe: (data) => shouldProbeNativeClipboardForPaste(data, { platform: "linux", tauri: true }),
    });
    assert.equal(claimedPlain, false);
    assert.equal(plainPrevented, false);
  });

  test("Rust and TerminalSurface wiring keeps Linux GTK/Wayland/X11 clipboard contract intact", () => {
    const cargoToml = readFileSync(resolve(DESKTOP_ROOT, "src-tauri/Cargo.toml"), "utf8");
    const libRs = readFileSync(resolve(DESKTOP_ROOT, "src-tauri/src/lib.rs"), "utf8");
    const clipboardRs = readFileSync(resolve(DESKTOP_ROOT, "src-tauri/src/clipboard_linux.rs"), "utf8");
    const nativeTs = readFileSync(resolve(DESKTOP_ROOT, "src/lib/native.ts"), "utf8");
    const terminalTsx = readFileSync(resolve(DESKTOP_ROOT, "src/components/TerminalSurface.tsx"), "utf8");

    assert.match(cargoToml, /\[target\.'cfg\(target_os = "linux"\)'\.dependencies\]/);
    assert.match(cargoToml, /gtk\s*=\s*"0\.18"/);
    assert.match(cargoToml, /gdk\s*=\s*"0\.18"/);

    assert.match(libRs, /\bmod clipboard_linux;/);
    assert.match(libRs, /clipboard_linux::read_clipboard_attachments/);

    assert.match(clipboardRs, /run_on_main_thread/);
    assert.match(clipboardRs, /wait_is_uris_available/);
    assert.match(clipboardRs, /wait_is_image_available/);
    assert.match(clipboardRs, /wait_is_text_available/);
    assert.match(clipboardRs, /save_to_bufferv\("png"/);
    assert.match(clipboardRs, /wl-paste/);
    assert.match(clipboardRs, /xclip/);

    assert.match(nativeTs, /readClipboardAttachments/);
    assert.match(nativeTs, /read_clipboard_attachments/);

    assert.match(terminalTsx, /onPasteCapture=/);
    assert.match(terminalTsx, /shouldProbeNativeClipboardForPaste/);
    assert.match(terminalTsx, /readClipboardAttachments/);
    assert.match(terminalTsx, /\.closest\("\.tp-term-search"\)/);
  });
});
