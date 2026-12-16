#!/usr/bin/env node
/** Validate the single-file delivery artifact, including the pixels the recipient can actually open. */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { scanBrandText } from "./brand-hygiene-watchdog.mjs";
import { isDirectRun, normalizeCliArgs, REPO_ROOT } from "./lib.mjs";
import { withQaBrowser } from "./ui-qa-clickthrough.mjs";

const SECTIONS = [
  ["一", /功能/], ["二", /文字|文案/], ["三", /按钮|控件|开关/],
];
const BENEFIT = /(?:对)?用户(?:的)?(?:意义|价值|好处|影响)|给用户带来|对你(?:的)?(?:意义|好处|影响)/;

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

/** Kept independent of the transport so infrastructure failures cannot count as a rejected artifact. */
export function assertReportEvidence({ sections, images, external }) {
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
    if (!image.digest || !(image.width > 1 && image.height > 1)) throw new Error(`Broken or blank screenshot #${i + 1}`);
  }
  const light = /浅色|亮色|明亮|明色|\blight\b/i;
  const dark = /深色|暗色|夜间|\bdark\b/i;
  const day = images.filter(img => light.test(img.label) && !dark.test(img.label));
  const night = images.filter(img => dark.test(img.label) && !light.test(img.label));
  if (!day.some(a => night.some(b => a.digest !== b.digest && a.brightness > b.brightness))) {
    throw new Error("Expected distinct light and dark screenshots with matching labels and pixels");
  }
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
        if (/^[一二三四五六七八九十]/.test(title)) {
          scope = node.closest("section");
          active = { title, headers: "", body: "", incomplete: false };
          sections.push(active);
        }
      } else if (active && node.matches("tr") && visible(node)) {
        const cells = [...node.querySelectorAll("td")];
        if (cells.length && (cells.length < 2 || cells.some(c => !visible(c) || !c.innerText.trim()))) active.incomplete = true;
      }
    }
    const images = [];
    for (const image of doc.images) {
      image.loading = "eager";
      const label = [image.alt, image.title, image.dataset.theme, image.closest("figure")?.querySelector("figcaption")?.innerText]
        .filter(Boolean).join(" ");
      const item = { label, width: 0, height: 0, digest: "" };
      images.push(item);
      if (!/^data:image\//i.test(image.getAttribute("src")?.trim())) continue;
      try { await image.decode(); } catch { continue; }
      if (!visible(image)) continue;
      item.width = image.naturalWidth;
      item.height = image.naturalHeight;
      // A small decoded thumbnail detects duplicate screenshots even after metadata changes.
      const canvas = document.createElement("canvas");
      canvas.width = 64;
      canvas.height = 40;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let light = 0, range = false;
      for (let i = 0; i < pixels.length; i += 4) {
        light += (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3;
        range ||= pixels[i] !== pixels[0] || pixels[i + 1] !== pixels[1] || pixels[i + 2] !== pixels[2];
      }
      item.brightness = light / (canvas.width * canvas.height);
      if (range) item.digest = canvas.toDataURL();
    }
    return { sections, images, external: [...new Set(external)] };
  } finally { frame.remove(); }
}

export async function inspectReport(send, html) {
  await send("Network.enable");
  await send("Network.setBlockedURLs", { urls: ["http://*", "https://*", "file://*"] });
  const { result, exceptionDetails } = await send("Runtime.evaluate", {
    expression: `(${collectEvidence})(${JSON.stringify(html)})`, awaitPromise: true, returnByValue: true,
  });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
}

async function main() {
  const { values, positionals } = parseArgs({ args: normalizeCliArgs(), allowPositionals: true,
    options: { version: { type: "string" }, chrome: { type: "string" }, help: { type: "boolean" } } });
  if (values.help) return console.log("report-gate.mjs [--version vX.Y.Z] [--chrome PATH] (default: package.json version)");
  if (positionals.length + Number(values.version != null) > 1) throw new Error("Specify one version");
  const version = values.version ?? positionals[0] ?? JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).version;
  if (!/^v?\d+\.\d+\.\d+(?:-[\w-]+(?:\.[\w-]+)*)?$/.test(version)) throw new Error("Expected a version like vX.Y.Z");
  const file = `docs/reports/v${version.replace(/^v/, "")}-delivery-report.html`;
  const path = join(REPO_ROOT, file);
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error(`Missing ${file}`);
  const html = readFileSync(path, "utf8");
  checkReportSource(file, html);
  const evidence = await withQaBrowser(values.chrome, send => inspectReport(send, html));
  assertReportEvidence(evidence);
  console.log(`[report] PASS ${file} | ${SECTIONS.length} user-value sections, ${evidence.images.length} decoded images, light + dark, 0 external resources`);
}

if (isDirectRun(import.meta.url)) main().catch(error => { console.error(`[report] FAIL ${error.message}`); process.exitCode = 1; });
