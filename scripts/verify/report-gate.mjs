#!/usr/bin/env node
/**
 * Validate the single-file delivery artifact, including real decoded pixels,
 * anti-duplication SHA-256 enforcement across table rows, #e11d48 red-box pixel
 * verification, connected-state non-empty-shell checks, and multi-agent cross-audit
 * metadata validation.
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { scanBrandText } from "./brand-hygiene-watchdog.mjs";
import { isDirectRun, normalizeCliArgs, REPO_ROOT } from "./lib.mjs";
import { withQaBrowser } from "./ui-qa-clickthrough.mjs";

const SECTIONS = [
  ["一", /功能/], ["二", /文字|文案/], ["三", /按钮|控件|开关/],
];
const RED_BOX_TABLE_SECTIONS = new Set(["一", "二", "三"]);
const BENEFIT = /(?:对)?用户(?:的)?(?:意义|价值|好处|影响)|给用户带来|对你(?:的)?(?:意义|好处|影响)/;

/** Minimum real dimensions for red-box evidence screenshots in Tables 1-3 (rejects tiny stubs). */
export const MIN_TABLE_SHOT_WIDTH = 160;
export const MIN_TABLE_SHOT_HEIGHT = 90;
/** Minimum distinct quantized RGB color buckets to reject solid-color or near-blank canvases. */
export const MIN_TABLE_SHOT_DISTINCT_COLORS = 8;
/** Minimum #e11d48 red-box pixels and bounding spread proving a genuine visible outline box. */
export const MIN_REDBOX_PIXELS = 20;
export const MIN_REDBOX_SPAN_W = 16;
export const MIN_REDBOX_SPAN_H = 12;
/** Minimum distinct independent passing auditors when cross-audit metadata is checked. */
export const MIN_CROSS_AUDITORS = 2;

const DISCONNECTED_STATES = new Set(["disconnected", "offline", "empty", "empty-shell", "placeholder"]);

/**
 * Decodes an inline `data:image/*` URI into raw bytes and its exact SHA-256 hex digest.
 */
export function decodeDataImagePayload(dataUri) {
  if (typeof dataUri !== "string") return null;
  const match = /^data:(image\/[\w.+-]+)((?:;[^;,=]+(?:=[^;,]+)?)*),([\s\S]*)$/i.exec(dataUri.trim());
  if (!match) return null;
  const mime = match[1].toLowerCase();
  const params = match[2] ?? "";
  const body = match[3] ?? "";
  const isBase64 = /;base64(?:;|$)/i.test(params);
  let bytes;
  try {
    bytes = isBase64
      ? Buffer.from(body.replace(/\s+/g, ""), "base64")
      : Buffer.from(decodeURIComponent(body), "utf8");
  } catch {
    return null;
  }
  if (!bytes || bytes.length === 0) return null;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { mime, bytes, sha256 };
}

export function checkReportSource(file, html) {
  if (!/<html\b[^>]*>/i.test(html) || !/<body\b[^>]*>/i.test(html) || !/<\/html\s*>/i.test(html)) {
    throw new Error(`${file}: expected one complete HTML document`);
  }
  const version = file.match(/(?:^|\/)(v\d+\.\d+\.\d+(?:-[\w.-]+)?)-delivery-report\.html$/)?.[1];
  for (const [, , title] of html.matchAll(/<(title|h1)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)) {
    const declared = title.replace(/<[^>]*>/g, "").match(/\bv\d+\.\d+\.\d+(?:-[\w-]+(?:\.[\w-]+)*)?/i)?.[0];
    if (version && declared && declared.toLowerCase() !== version) throw new Error(`${file}: wrong report version ${declared}`);
  }
  const findings = scanBrandText(file, html);
  if (findings.length) throw new Error(`${file}: brand violations: ${findings.map(f => `${f.ruleId} at line ${f.line}`).join(", ")}`);
}

function validateAuditManifest(auditManifest, requireAudit) {
  if (!auditManifest) {
    if (requireAudit) {
      throw new Error(`Independent multi-agent cross-audit metadata missing (required >= ${MIN_CROSS_AUDITORS} distinct passing auditors)`);
    }
    return { checked: false, auditorCount: 0 };
  }
  if (auditManifest.parseError) {
    throw new Error("Malformed JSON in report-audit-manifest — audit metadata must be valid JSON");
  }
  const list = Array.isArray(auditManifest.auditors) ? auditManifest.auditors : [];
  const authorId = typeof auditManifest.authorId === "string" ? auditManifest.authorId.trim().toLowerCase() : "";
  const seen = new Set();
  const passing = [];
  for (const entry of list) {
    const id = typeof entry === "string" ? entry.trim() : typeof entry?.id === "string" ? entry.id.trim() : "";
    const verdict = typeof entry === "string" ? "PASS" : String(entry?.verdict ?? "").trim().toUpperCase();
    if (!id) continue;
    const norm = id.toLowerCase();
    if (seen.has(norm)) {
      throw new Error(`Duplicate cross-audit entry for auditor "${id}" — each auditor must be independent`);
    }
    seen.add(norm);
    if (authorId && norm === authorId) {
      throw new Error(`Author "${id}" cannot self-certify as an independent cross-auditor`);
    }
    if (verdict !== "PASS") {
      throw new Error(`Cross-auditor "${id}" did not pass (verdict=${verdict || "missing"})`);
    }
    passing.push(id);
  }
  if (passing.length < MIN_CROSS_AUDITORS) {
    throw new Error(`Independent multi-agent cross-audit requires >= ${MIN_CROSS_AUDITORS} distinct passing auditors (found ${passing.length})`);
  }
  return { checked: true, auditorCount: passing.length };
}

function validateCaptureManifest(captureManifest) {
  if (!captureManifest) return;
  if (captureManifest.parseError) {
    throw new Error("Malformed JSON in report-capture-manifest — capture metadata must be valid JSON");
  }
  const topState = String(captureManifest.connectionState ?? "").trim().toLowerCase();
  if (topState && topState !== "connected") {
    throw new Error(`Report capture manifest is not in connected state (connectionState=${captureManifest.connectionState})`);
  }
  if (Number(captureManifest.disconnectedPlaceholders ?? 0) > 0) {
    throw new Error(`Report capture manifest detected ${captureManifest.disconnectedPlaceholders} disconnected/empty-shell placeholder(s)`);
  }
  if (Array.isArray(captureManifest.items)) {
    for (const item of captureManifest.items) {
      const label = item?.label || item?.id || "unknown";
      if (item?.disconnectedPlaceholder === true || item?.emptyShellDetected === true) {
        throw new Error(`Disconnected or empty-shell placeholder captured for item "${label}"`);
      }
      if (!item?.allowUnauthenticatedSurface && item?.connected === false) {
        throw new Error(`Item "${label}" was captured while disconnected — connected state is required`);
      }
    }
  }
}

/** Kept independent of the transport so infrastructure failures cannot count as a rejected artifact. */
export function assertReportEvidence(evidence, options = {}) {
  const { sections, images, external, captureManifest = null, auditManifest = null, disconnectedRowAlerts = [] } = evidence;
  if (external.length) throw new Error(`Report must be self-contained. Invalid resources: ${external.join(", ")}`);
  let previous = -1;
  for (const [number, topic] of SECTIONS) {
    const index = sections.findIndex(s => s.title.trim().startsWith(number));
    const section = sections[index];
    if (!section || index <= previous || !topic.test(section.title) || section.incomplete ||
        !BENEFIT.test(`${section.title} ${section.headers ?? ""} ${section.body}`.replace(/\s/g, "")) ||
        !/[\p{L}\p{N}]/u.test(section.body.replace(BENEFIT, "").trim())) {
      throw new Error(`Missing, empty or out-of-order section ${number} (${topic.source}) with user benefits`);
    }
    previous = index;
  }

  for (const [i, image] of images.entries()) {
    if (!image.digest || !(image.width > 1 && image.height > 1)) {
      throw new Error(`Broken or blank screenshot #${i + 1}`);
    }
  }

  // Hard anti-forgery checks on Table 1 / Table 2 / Table 3 per-item evidence rows.
  const tableRowImages = images.filter(
    img => img.inTableRow && RED_BOX_TABLE_SECTIONS.has(String(img.sectionNumber ?? "")),
  );
  const overviewImages = images.filter(
    img => !img.inTableRow || !RED_BOX_TABLE_SECTIONS.has(String(img.sectionNumber ?? "")),
  );

  const seenRowSha = new Map();
  const seenRowDigest = new Map();

  for (const img of tableRowImages) {
    const rowTag = `${img.sectionNumber || "?"}:${img.rowLabel || img.label || "row"}`;
    const isArchSvg = img.mime === "image/svg+xml" && img.nonRedBoxKind === "architecture-svg";

    // 1. Real image dimensions & non-blank canvas entropy
    if (img.width < MIN_TABLE_SHOT_WIDTH || img.height < MIN_TABLE_SHOT_HEIGHT) {
      throw new Error(
        `Undersized screenshot (${img.width}x${img.height}) in row "${rowTag}" — minimum ${MIN_TABLE_SHOT_WIDTH}x${MIN_TABLE_SHOT_HEIGHT} required`,
      );
    }
    if (typeof img.distinctColors === "number" && img.distinctColors < MIN_TABLE_SHOT_DISTINCT_COLORS) {
      throw new Error(
        `Blank or solid-color empty canvas screenshot in row "${rowTag}" (distinctColors=${img.distinctColors})`,
      );
    }

    // 2. Disconnected / empty-shell row check
    const connState = String(img.connectionState ?? "").trim().toLowerCase();
    if (connState && DISCONNECTED_STATES.has(connState) && !img.allowUnauthenticated) {
      throw new Error(`Disconnected or empty-shell screenshot rejected in row "${rowTag}" (state=${connState})`);
    }

    // 3. Exact SHA-256 and rendered pixel digest deduplication across ALL table rows (Sections 一/二/三)
    if (img.sha256) {
      const prev = seenRowSha.get(img.sha256);
      if (prev) {
        throw new Error(
          `Duplicate screenshot SHA-256 (${img.sha256.slice(0, 12)}) reused between "${prev}" and "${rowTag}" — every row must have a unique real screenshot`,
        );
      }
      seenRowSha.set(img.sha256, rowTag);
    }
    if (img.digest) {
      const prevDigest = seenRowDigest.get(img.digest);
      if (prevDigest) {
        throw new Error(
          `Identical screenshot pixels reused between "${prevDigest}" and "${rowTag}" — every row must have a unique real screenshot`,
        );
      }
      seenRowDigest.set(img.digest, rowTag);
    }

    // 4. Mandatory real #e11d48 hollow red-box pixel presence (unless backend-only architecture SVG)
    if (!isArchSvg && img.hasRedBox !== true) {
      throw new Error(
        `Missing #e11d48 red-box pixels in screenshot for row "${rowTag}" (matched=${img.redBoxPixelCount ?? 0}, span=${img.redBoxSpanW ?? 0}x${img.redBoxSpanH ?? 0})`,
      );
    }
  }

  // Table row screenshots must never duplicate Section 5 overview screenshots either.
  for (const ov of overviewImages) {
    if (ov.sha256 && seenRowSha.has(ov.sha256)) {
      throw new Error(
        `Duplicate screenshot SHA-256 (${ov.sha256.slice(0, 12)}) reused between table row "${seenRowSha.get(ov.sha256)}" and overview "${ov.label}"`,
      );
    }
    if (ov.digest && seenRowDigest.has(ov.digest)) {
      throw new Error(
        `Identical screenshot pixels reused between table row "${seenRowDigest.get(ov.digest)}" and overview "${ov.label}"`,
      );
    }
  }

  if (Array.isArray(disconnectedRowAlerts) && disconnectedRowAlerts.length > 0) {
    throw new Error(`Disconnected or empty-shell placeholder detected in report: ${disconnectedRowAlerts.join("; ")}`);
  }

  validateCaptureManifest(captureManifest);
  const auditResult = validateAuditManifest(auditManifest, Boolean(options.requireAudit));

  const light = /浅色|亮色|明亮|明色|\blight\b/i;
  const dark = /深色|暗色|夜间|\bdark\b/i;
  const day = images.filter(img => light.test(img.label) && !dark.test(img.label));
  const night = images.filter(img => dark.test(img.label) && !light.test(img.label));
  if (!day.some(a => night.some(b => a.digest !== b.digest && a.brightness > b.brightness))) {
    throw new Error("Expected distinct light and dark screenshots with matching labels and pixels");
  }

  return {
    tableRowImageCount: tableRowImages.length,
    uniqueTableHashes: seenRowSha.size,
    auditResult,
  };
}

// Run in an isolated blank page. The report cannot execute scripts, load remote assets or navigate the parent.
async function collectEvidence(html) {
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-same-origin");
  frame.width = "1440";
  frame.height = "900";
  const ready = new Promise(resolve => frame.onload = resolve);
  const policy = "default-src 'none'; img-src data:; media-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
  frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}">${html}`;
  document.body.append(frame);
  try {
    await ready;
    const doc = frame.contentDocument;
    const all = selector => [...doc.querySelectorAll(selector)];
    const visible = el => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
      el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0 && !el.closest("[hidden]");
    const external = [];
    // Inspect authored attributes, not only requests selected for this viewport. A broken dark-mode
    // image or a source outside the initial scroll area must block the same way as the first image.
    for (const el of all("[src], [srcset], [poster], [background], link[href], image, use, iframe, object, embed, base, meta[http-equiv]")) {
      if (el.matches('iframe,object,embed,base,meta[http-equiv="refresh" i]')) external.push(el.localName);
      for (const key of ["src", "poster", "href", "xlink:href", "background", "srcset"]) {
        const value = el.getAttribute(key)?.trim();
        if (value == null || value.startsWith("#") && key.endsWith("href")) continue;
        const embedded = key === "srcset" ? /^(?:data:image\/[^,\s]+,[\w+/=]+(?:\s+[.\d]+[wx])?(?:,\s*|$))+$/i.test(value)
          : el.matches("img, image") || key === "poster" ? /^data:image\//i.test(value) : /^data:/i.test(value);
        if (!embedded) external.push(`${el.localName}[${key}]`);
      }
    }
    for (const el of all("style,[style]")) {
      const css = (el.localName === "style" ? el.textContent : el.getAttribute("style")).replace(/\/\*[\s\S]*?\*\//g, "");
      if (/@import\b|image-set\(\s*['"](?!data:)/i.test(css) ||
          [...css.matchAll(/url\(\s*['"]?([^'"\s)]*)/gi)].some(m => !/^(?:data:|#)/i.test(m[1]))) external.push("CSS resource");
    }

    const heading = "h1,h2,h3,h4,h5,h6,[role=heading]";
    const sections = [];
    const imageSectionByEl = new Map();
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    let active, scope;
    for (let node; (node = walker.nextNode());) {
      if (scope && !scope.contains(node)) active = scope = undefined;
      if (node.nodeType === Node.TEXT_NODE) {
        const parent = node.parentElement;
        if (active && node.data.trim() && !parent.closest(heading) && visible(parent)) {
          active[parent.closest("th,thead") ? "headers" : "body"] += ` ${node.data}`;
        }
      } else if (node.matches(heading) && visible(node)) {
        const title = node.innerText.trim();
        const numMatch = /^([一二三四五六七八九十])/.exec(title);
        if (numMatch) {
          scope = node.closest("section");
          active = { title, number: numMatch[1], headers: "", body: "", incomplete: false };
          sections.push(active);
        }
      } else if (node.matches("img")) {
        imageSectionByEl.set(node, active?.number ?? "");
      } else if (active && node.matches("tr") && visible(node)) {
        const cells = [...node.querySelectorAll("td")];
        if (cells.length && (cells.length < 2 || cells.some(c => !visible(c) || (!c.innerText.trim() && !c.querySelector("img[src^='data:image/'], svg"))))) active.incomplete = true;
      }
    }

    const parseJsonManifest = (id) => {
      const el = doc.getElementById(id);
      if (!el) return null;
      try { return JSON.parse(el.textContent || ""); } catch { return { parseError: true }; }
    };

    const captureManifest = parseJsonManifest("report-capture-manifest");
    let auditManifest = parseJsonManifest("report-audit-manifest");
    if (!auditManifest) {
      const metaAuditors = doc.querySelector('meta[name="pocket-report-auditors"]')?.getAttribute("content")?.trim();
      if (metaAuditors) {
        auditManifest = {
          auditors: metaAuditors.split(",").map(s => s.trim()).filter(Boolean).map(id => ({ id, verdict: "PASS" })),
        };
      }
    }

    const findSectionNumber = (el) => {
      if (imageSectionByEl.has(el)) return imageSectionByEl.get(el);
      const sec = el.closest("section");
      if (!sec) return "";
      const h = sec.querySelector(heading);
      const text = h?.innerText?.trim() || "";
      const m = /^([一二三四五六七八九十])/.exec(text);
      return m ? m[1] : "";
    };

    const disconnectedRowAlerts = [];
    const images = [];
    for (const image of doc.images) {
      image.loading = "eager";
      const row = image.closest("tr");
      const inTableRow = Boolean(row);
      const sectionNumber = findSectionNumber(image);
      const firstCellText = row?.querySelector("td")?.innerText?.trim().replace(/\s+/g, " ").slice(0, 72) || "";
      const label = [image.alt, image.title, image.dataset.theme, image.closest("figure")?.querySelector("figcaption")?.innerText]
        .filter(Boolean).join(" ");
      const connectionState = image.dataset.connectionState || row?.dataset.connectionState || "";
      const allowUnauthenticated = image.dataset.allowUnauthenticated === "true" || row?.dataset.allowUnauthenticated === "true";
      const nonRedBoxKind = image.dataset.nonRedbox || "";

      const item = {
        label,
        rowLabel: firstCellText,
        inTableRow,
        sectionNumber,
        connectionState,
        allowUnauthenticated,
        nonRedBoxKind,
        mime: "",
        sha256: "",
        _rawSrc: "",
        width: 0,
        height: 0,
        digest: "",
        distinctColors: 0,
        redBoxPixelCount: 0,
        redBoxSpanW: 0,
        redBoxSpanH: 0,
        hasRedBox: false,
      };
      images.push(item);

      const srcAttr = image.getAttribute("src")?.trim() || "";
      if (!/^data:image\//i.test(srcAttr)) continue;
      item._rawSrc = srcAttr;

      try { await image.decode(); } catch { continue; }
      if (!visible(image)) continue;
      item.width = image.naturalWidth;
      item.height = image.naturalHeight;

      // 1. Small thumbnail digest for brightness & duplicate pixel detection.
      const thumb = document.createElement("canvas");
      thumb.width = 64;
      thumb.height = 40;
      const tctx = thumb.getContext("2d");
      tctx.drawImage(image, 0, 0, thumb.width, thumb.height);
      const tp = tctx.getImageData(0, 0, thumb.width, thumb.height).data;
      let light = 0, range = false;
      for (let i = 0; i < tp.length; i += 4) {
        light += (tp[i] + tp[i + 1] + tp[i + 2]) / 3;
        range ||= tp[i] !== tp[0] || tp[i + 1] !== tp[1] || tp[i + 2] !== tp[2];
      }
      item.brightness = light / (thumb.width * thumb.height);
      if (range) item.digest = thumb.toDataURL();

      // 2. High-resolution pixel inspection for color entropy & real #e11d48 red-box outline verification.
      const maxDim = 960;
      const scale = Math.min(1, maxDim / Math.max(image.naturalWidth, image.naturalHeight, 1));
      const sw = Math.max(1, Math.round(image.naturalWidth * scale));
      const sh = Math.max(1, Math.round(image.naturalHeight * scale));
      const full = document.createElement("canvas");
      full.width = sw;
      full.height = sh;
      const fctx = full.getContext("2d");
      fctx.drawImage(image, 0, 0, sw, sh);
      const fp = fctx.getImageData(0, 0, sw, sh).data;

      const colorBuckets = new Set();
      let redCount = 0;
      let minRx = sw, maxRx = -1, minRy = sh, maxRy = -1;
      for (let y = 0; y < sh; y++) {
        const rowOffset = y * sw * 4;
        for (let x = 0; x < sw; x++) {
          const idx = rowOffset + x * 4;
          const r = fp[idx], g = fp[idx + 1], b = fp[idx + 2], a = fp[idx + 3];
          if (a < 160) continue;
          if ((x & 3) === 0 && (y & 3) === 0) {
            colorBuckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
          }
          // Target hollow red-box stroke color #e11d48 = rgb(225, 29, 72) with crisp anti-aliasing tolerance.
          if (Math.abs(r - 225) <= 28 && Math.abs(g - 29) <= 28 && Math.abs(b - 72) <= 28) {
            redCount++;
            if (x < minRx) minRx = x;
            if (x > maxRx) maxRx = x;
            if (y < minRy) minRy = y;
            if (y > maxRy) maxRy = y;
          }
        }
      }
      const spanW = maxRx >= minRx ? maxRx - minRx + 1 : 0;
      const spanH = maxRy >= minRy ? maxRy - minRy + 1 : 0;
      item.distinctColors = colorBuckets.size;
      item.redBoxPixelCount = redCount;
      item.redBoxSpanW = spanW;
      item.redBoxSpanH = spanH;
      item.hasRedBox = redCount >= 20 && spanW >= 16 && spanH >= 12;

      if (inTableRow && !allowUnauthenticated) {
        const markerText = `${image.alt || ""} ${image.closest("figure")?.querySelector("figcaption")?.innerText || ""}`;
        if (/空壳占位|断连占位|offline placeholder|disconnected placeholder/i.test(markerText)) {
          disconnectedRowAlerts.push(`${sectionNumber}:${firstCellText}`);
        }
      }
    }
    return {
      sections,
      images,
      external: [...new Set(external)],
      captureManifest,
      auditManifest,
      disconnectedRowAlerts,
    };
  } finally { frame.remove(); }
}

export async function inspectReport(send, html) {
  await send("Network.enable");
  await send("Network.setBlockedURLs", { urls: ["http://*", "https://*", "file://*"] });
  const { result, exceptionDetails } = await send("Runtime.evaluate", {
    expression: `(${collectEvidence})(${JSON.stringify(html)})`, awaitPromise: true, returnByValue: true,
  });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  const evidence = result.value;
  for (const img of evidence.images ?? []) {
    if (img._rawSrc) {
      const decoded = decodeDataImagePayload(img._rawSrc);
      if (decoded) {
        img.mime = decoded.mime;
        img.sha256 = decoded.sha256;
      }
    }
    delete img._rawSrc;
  }
  return evidence;
}

async function main() {
  const { values, positionals } = parseArgs({
    args: normalizeCliArgs(),
    allowPositionals: true,
    options: {
      version: { type: "string" },
      file: { type: "string" },
      chrome: { type: "string" },
      "require-audit": { type: "boolean", default: false },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    return console.log("report-gate.mjs [--version vX.Y.Z | --file PATH] [--chrome PATH] [--require-audit]");
  }
  if (values.file && (values.version || positionals.length > 0)) {
    throw new Error("Specify either --file or a version, not both");
  }
  if (positionals.length + Number(values.version != null) > 1) throw new Error("Specify one version");

  let file;
  let path;
  if (values.file) {
    path = resolve(REPO_ROOT, values.file);
    file = values.file;
  } else {
    const version = values.version ?? positionals[0] ?? JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).version;
    if (!/^v?\d+\.\d+\.\d+(?:-[\w-]+(?:\.[\w-]+)*)?$/.test(version)) throw new Error("Expected a version like vX.Y.Z");
    file = `docs/reports/v${version.replace(/^v/, "")}-delivery-report.html`;
    path = join(REPO_ROOT, file);
  }

  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error(`Missing ${file}`);
  const html = readFileSync(path, "utf8");
  checkReportSource(file, html);
  const evidence = await withQaBrowser(values.chrome, send => inspectReport(send, html));
  const summary = assertReportEvidence(evidence, { requireAudit: values["require-audit"] });
  const auditNote = summary.auditResult.checked ? `, ${summary.auditResult.auditorCount} independent auditors` : "";
  console.log(
    `[report] PASS ${file} | ${SECTIONS.length} user-value sections, ${evidence.images.length} decoded images (${summary.uniqueTableHashes} unique red-box row shots), light + dark, 0 external resources${auditNote}`,
  );
}

if (isDirectRun(import.meta.url)) main().catch(error => { console.error(`[report] FAIL ${error.message}`); process.exitCode = 1; });
