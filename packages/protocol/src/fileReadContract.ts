import type { FileEncoding } from "./fileEncoding.ts";

export interface FileReadRpc {
  params: {
    agent?: string;
    cwd?: string;
    path: string;
    maxBytes?: number;
    offset?: number;
    /** Explicit text encoding override for re-opening a file with a chosen charset. */
    encoding?: FileEncoding | string;
    /** Request a downscaled raster thumbnail for fast inline previews; older hosts ignore this. */
    thumbnail?: boolean;
    /** Desired max longest edge in pixels when `thumbnail` is true (clamped by hostd). */
    thumbMaxPx?: number;
    /** Conditional revalidation hints (strong `ifNoneMatchVersion` required for `unchanged: true`). */
    ifNoneMatchVersion?: string;
    ifNoneMatchMtime?: number;
    ifNoneMatchSize?: number;
  };
  result: {
    path: string;
    size: number;
    mtime: number;
    binary: boolean;
    /** Strong source-file version token (path + dev/ino + size + content digest) for conditional revalidation. */
    version?: string;
    /** True when `ifNoneMatchVersion` matched current file content & identity (client keeps cached exact bytes). */
    unchanged?: boolean;
    kind?: "text" | "image" | "pdf" | "audio" | "video" | "document" | "spreadsheet" | "presentation" | "binary" | "dir";
    /** Resolved absolute path on host when smart resolution healed a relative/worktree/artifact link. */
    resolvedPath?: string;
    /** Directory listing entries returned when `kind === "dir"` so FileViewer renders a directory view cleanly. */
    entries?: Array<{ name: string; path: string; kind: "file" | "dir" | "link"; size?: number; mtime?: number }>;
    /** More of the file after what was sent; ask again with `offset` + the bytes received. */
    truncated: boolean;
    offset: number;
    /** Bytes of the file this answer covers. */
    bytes: number;
    text?: string;
    /** Detected or requested canonical text encoding (e.g. `utf-8`, `utf-8-bom`, `gb18030`, `utf-16le`). */
    encoding?: FileEncoding;
    /** True when the file starts with a Byte Order Mark matching its text encoding. */
    bom?: boolean;
    base64?: string;
    mime?: string;
    /** True when `base64`/`mime` carry a downscaled thumbnail instead of original full-res bytes. */
    thumbnail?: boolean;
    /** Optional host-converted HTML preview (e.g. legacy `.doc` / `.rtf` via macOS textutil). */
    previewHtml?: string;
    /** Highlighting hint from the extension: ts, tsx, py, rs, go, md, json, sh, ... */
    language?: string;
  };
}
