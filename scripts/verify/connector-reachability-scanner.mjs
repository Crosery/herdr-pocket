/**
 * Graph-based connector-entry reachability scanner (Zero External Dependencies).
 *
 * Walks runtime relative imports from app entrypoints at a given git ref, finds reachable
 * onboarding UI surfaces and their transitive `.ts` catalog modules, and extracts all
 * protocol SSOT connector kinds (`ASSISTANT_CONNECTOR_KINDS`) reachable to users without
 * hardcoding any component path or variable name.
 */
import { execFileSync } from "node:child_process";
import { dirname, posix } from "node:path";

const ONBOARDING_API_RE = /\b(?:ConnectorSetupCard|MobileConnectorSetupCard|getConnectorSetupTemplate|sanitizeConnectorSetupCard|submitConnectorSetupCard|startSocialProvision|connectSocialManual|connectFeishuManual|saveAssistantConfig|saveConnector|createConnector|ASSISTANT_CONNECTOR_KINDS)\b/;

export function listGitTsFiles(repoRoot, ref, dir) {
  try {
    const raw = execFileSync("git", ["ls-tree", "-r", "--name-only", ref, "--", dir], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
    });
    return raw.split("\n").map((s) => s.trim()).filter((f) => /\.(?:ts|tsx)$/.test(f));
  } catch {
    return [];
  }
}

export function readGitFilesBatch(repoRoot, ref, relPaths) {
  const out = new Map();
  if (relPaths.length === 0) return out;
  const buf = execFileSync("git", ["cat-file", "--batch"], {
    cwd: repoRoot,
    input: `${relPaths.map((p) => `${ref}:${p}`).join("\n")}\n`,
    maxBuffer: 128 * 1024 * 1024,
  });
  let offset = 0;
  for (const relPath of relPaths) {
    if (offset >= buf.length) break;
    const nl = buf.indexOf(0x0a, offset);
    if (nl < 0) break;
    const header = buf.subarray(offset, nl).toString("utf8");
    offset = nl + 1;
    if (header.endsWith(" missing")) continue;
    const size = Number.parseInt(header.split(" ").pop(), 10);
    if (!Number.isFinite(size)) break;
    out.set(relPath, buf.subarray(offset, offset + size).toString("utf8"));
    offset += size + 1;
  }
  return out;
}

/** Strips JS/TS comments while preserving string literals and line boundaries. */
export function stripComments(source) {
  if (!source) return "";
  let out = "";
  let quote = null;
  let inLine = false;
  let inBlock = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (inLine) {
      if (ch === "\n") {
        inLine = false;
        out += "\n";
      }
      continue;
    }
    if (inBlock) {
      if (ch === "*" && next === "/") {
        inBlock = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      out += ch;
      if (ch === "\\") {
        out += next ?? "";
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      inLine = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlock = true;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    out += ch;
  }
  return out;
}

function findMatchingClose(clean, openIdx, openCh, closeCh) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < clean.length; i += 1) {
    const ch = clean[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function extractArrayStringLiterals(source, varName) {
  const clean = stripComments(source);
  const match = new RegExp(`\\b(?:export\\s+)?const\\s+${varName}\\b[^=]*=\\s*\\[`, "m").exec(clean);
  if (!match) return [];
  const openIdx = match.index + match[0].length - 1;
  const closeIdx = findMatchingClose(clean, openIdx, "[", "]");
  if (closeIdx < 0) return [];
  const block = clean.slice(openIdx + 1, closeIdx);
  return [...new Set(Array.from(block.matchAll(/["']([a-zA-Z0-9_.:-]+)["']/g), (m) => m[1]))];
}

function isTypeOnlyImportClause(clause) {
  const trimmed = clause.trim();
  if (!trimmed || trimmed.startsWith("type ") || trimmed.startsWith("type{")) return true;
  if (!trimmed.startsWith("{")) return false;
  const inner = trimmed.replace(/^\{|\}$/g, "").trim();
  if (!inner) return true;
  const items = inner.split(",").map((s) => s.trim()).filter(Boolean);
  return items.length > 0 && items.every((item) => /^type\s+/.test(item));
}

function extractRuntimeRelativeImports(clean) {
  const specs = new Set();
  for (const m of clean.matchAll(/^[ \t]*(?:import|export)\s+([\s\S]*?)\bfrom\s*["'](\.[^"']+)["']/gm)) {
    if (!isTypeOnlyImportClause(m[1])) specs.add(m[2]);
  }
  for (const m of clean.matchAll(/\bimport\s*\(\s*["'](\.[^"']+)["']\s*\)/g)) {
    specs.add(m[1]);
  }
  return [...specs];
}

function resolveRelTsPath(allFiles, fromFile, spec) {
  const base = posix.normalize(posix.join(dirname(fromFile), spec)).replace(/\.(?:js|mjs|ts|tsx)$/, "");
  for (const cand of [base, `${base}.tsx`, `${base}.ts`, `${base}/index.tsx`, `${base}/index.ts`]) {
    if (allFiles.has(cand)) return cand;
  }
  return null;
}

function extractKindsFromArrayBody(body, kindSet) {
  const matched = new Set();
  let totalElems = 0;
  if (body.includes("{")) {
    let i = 0;
    while (i < body.length) {
      const objOpen = body.indexOf("{", i);
      if (objOpen < 0) break;
      const objClose = findMatchingClose(body, objOpen, "{", "}");
      if (objClose < 0) break;
      totalElems += 1;
      const km = body.slice(objOpen, objClose + 1).match(/\b(?:kind|id)\s*:\s*["']([a-z0-9_]+)["']/);
      if (km && kindSet.has(km[1])) matched.add(km[1]);
      i = objClose + 1;
    }
  } else if (body.includes("[")) {
    let i = 0;
    while (i < body.length) {
      const tupOpen = body.indexOf("[", i);
      if (tupOpen < 0) break;
      const tupClose = findMatchingClose(body, tupOpen, "[", "]");
      if (tupClose < 0) break;
      totalElems += 1;
      const firstStr = body.slice(tupOpen + 1, tupClose).match(/["']([a-z0-9_]+)["']/);
      if (firstStr && kindSet.has(firstStr[1])) matched.add(firstStr[1]);
      i = tupClose + 1;
    }
  } else {
    const lits = Array.from(body.matchAll(/["']([a-z0-9_]+)["']/g), (x) => x[1]);
    totalElems = lits.length;
    for (const s of lits) if (kindSet.has(s)) matched.add(s);
  }
  return matched.size >= 2 && matched.size * 2 >= totalElems ? [...matched] : [];
}

/** Extracts user-selectable SSOT connector kinds declared in a reachable onboarding/catalog file. */
export function extractReachableKindsFromModule(clean, filePath, ssotKinds) {
  const kindSet = new Set(ssotKinds);
  const hits = new Map();
  const mark = (k, tag) => {
    if (!hits.has(k)) hits.set(k, `${filePath}#${tag}`);
  };

  // 1) Direct runtime iteration of protocol SSOT `ASSISTANT_CONNECTOR_KINDS`
  const withoutImports = clean.replace(/^[ \t]*import\b[\s\S]*?from\s*["'][^"']+["']\s*;?/gm, "");
  if (/\bASSISTANT_CONNECTOR_KINDS\b/.test(withoutImports)) {
    const excluded = new Set(
      Array.from(withoutImports.matchAll(/!==?\s*["']([a-z0-9_]+)["']/g), (m) => m[1]).filter((k) => kindSet.has(k)),
    );
    for (const k of ssotKinds) if (!excluded.has(k)) mark(k, "ASSISTANT_CONNECTOR_KINDS");
  }

  // 2) Named arrays of SSOT literals, tuples, or object specs `{ kind|id }` (any variable name)
  for (const m of clean.matchAll(/\b(export\s+)?const\s+([A-Za-z0-9_]+)\b[^=]*=\s*\[/g)) {
    const varName = m[2];
    if (!m[1] && (clean.match(new RegExp(`\\b${varName}\\b`, "g"))?.length ?? 0) < 2) continue;
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingClose(clean, openIdx, "[", "]");
    if (closeIdx < 0) continue;
    for (const k of extractKindsFromArrayBody(clean.slice(openIdx + 1, closeIdx), kindSet)) {
      mark(k, varName);
    }
  }

  // 3) Enumerated object maps (`Object.keys/entries/values(MAP)`) keyed by SSOT kinds
  for (const m of clean.matchAll(/\b(export\s+)?const\s+([A-Za-z0-9_]+)\b[^=]*=\s*\{/g)) {
    const varName = m[2];
    const isEnumerated = Boolean(m[1]) || new RegExp(`Object\\.(?:keys|entries|values)\\(\\s*${varName}\\b`).test(clean);
    if (!isEnumerated) continue;
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingClose(clean, openIdx, "{", "}");
    if (closeIdx < 0) continue;
    const keys = [];
    let depth = 0;
    for (const line of clean.slice(openIdx + 1, closeIdx).split("\n")) {
      if (depth === 0) {
        const km = line.match(/^\s*["']?([a-z0-9_]+)["']?\s*:/);
        if (km) keys.push(km[1]);
      }
      for (const ch of line) {
        if (ch === "{" || ch === "[") depth += 1;
        else if (ch === "}" || ch === "]") depth -= 1;
      }
    }
    const matched = keys.filter((k) => kindSet.has(k));
    if (matched.length >= 2 && matched.length * 2 >= keys.length) {
      for (const k of matched) mark(k, varName);
    }
  }
  return hits;
}

export function collectSurfaceReachableConnectors(repoRoot, ref, srcDir, rootFiles, ssotKinds) {
  const tsFiles = listGitTsFiles(repoRoot, ref, srcDir);
  const allSet = new Set(tsFiles);
  const roots = rootFiles.filter((f) => allSet.has(f));
  if (roots.length === 0) return new Map();

  const rawContents = readGitFilesBatch(repoRoot, ref, tsFiles);
  const cleanByFile = new Map();
  const importsByFile = new Map();
  const reachable = new Set();
  const queue = [...roots];
  while (queue.length > 0) {
    const file = queue.shift();
    if (reachable.has(file)) continue;
    reachable.add(file);
    const clean = stripComments(rawContents.get(file) ?? "");
    cleanByFile.set(file, clean);
    const deps = [];
    for (const spec of extractRuntimeRelativeImports(clean)) {
      const target = resolveRelTsPath(allSet, file, spec);
      if (target) {
        deps.push(target);
        if (!reachable.has(target)) queue.push(target);
      }
    }
    importsByFile.set(file, deps);
  }

  const onboardingScope = new Set();
  const catalogQueue = [];
  for (const file of reachable) {
    if (file.endsWith(".tsx") && ONBOARDING_API_RE.test(cleanByFile.get(file) ?? "")) {
      onboardingScope.add(file);
      catalogQueue.push(file);
    }
  }
  while (catalogQueue.length > 0) {
    const cur = catalogQueue.shift();
    for (const dep of importsByFile.get(cur) ?? []) {
      if (!dep.endsWith(".ts") || /Icons?\.ts$/i.test(dep)) continue;
      if (!onboardingScope.has(dep)) {
        onboardingScope.add(dep);
        catalogQueue.push(dep);
      }
    }
  }

  const covered = new Map();
  for (const file of onboardingScope) {
    const hits = extractReachableKindsFromModule(cleanByFile.get(file) ?? "", file, ssotKinds);
    for (const [kind, sourceLoc] of hits.entries()) {
      if (!covered.has(kind)) covered.set(kind, sourceLoc);
    }
  }
  return covered;
}
