import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? cssFiles(join(dir, e.name)) : e.name.endsWith(".css") ? [join(dir, e.name)] : [],
  );
}

const css = cssFiles(SRC)
  .map((f) => readFileSync(f, "utf8"))
  .join("\n")
  .replace(/\/\*[\s\S]*?\*\//g, "");

/** Keyframes whose first frame is fully transparent. */
function fadeInKeyframes(): Set<string> {
  const out = new Set<string>();
  for (const m of css.matchAll(/@keyframes\s+([\w-]+)\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)) {
    const first = /(?:from|0%)[^{]*\{([^}]*)\}/.exec(m[2] ?? "");
    if (first && /opacity:\s*0(?:\.0+)?\s*(?:;|$)/.test(first[1] ?? "")) out.add(m[1] ?? "");
  }
  return out;
}

/** Flat rules outside @keyframes / @media bodies are enough here: entrances and the skip rules are top level. */
function rules(): Array<{ selector: string; body: string }> {
  const flat = css.replace(/@keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*\s*\}/g, "").replace(/@media[^{]*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g, "");
  return [...flat.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: (m[1] ?? "").trim(), body: m[2] ?? "" }));
}

test("one-shot entrances that start transparent are skipped, not frozen invisible, in every pause state", () => {
  const fades = fadeInKeyframes();
  const all = rules();
  const entrances = all.flatMap((r) =>
    [...r.body.matchAll(/animation(?:-name)?:\s*([^;]+);/g)]
      .map((a) => a[1] ?? "")
      .filter((v) => !/infinite|none/.test(v) && [...fades].some((k) => new RegExp(`(^|\\s)${k}(\\s|$)`).test(v)))
      .flatMap(() => r.selector.split(",").map((s) => s.trim())),
  );
  assert.ok(entrances.includes(".pk-lb-scrim"), "the lightbox scrim is one of the entrances");
  assert.ok(entrances.includes(".pk-lb-img.is-ready"), "the lightbox image is one of the entrances");

  const skips = all.filter((r) => /animation:\s*none\s*!important/.test(r.body)).map((r) => r.selector);
  const states = ['html[data-app-focused="false"]', "data-idle", "data-calm", "data-blurred", "data-user-idle"];
  const missing: string[] = [];
  for (const sel of entrances) {
    for (const state of states) {
      // Split selector lists on top-level commas only (`:is(a, b)` stays whole).
      const covered = skips.some((s) => s.split(/,(?![^(]*\))/).some((one) => one.includes(state) && one.trim().endsWith(` ${sel}`)));
      if (!covered) missing.push(`${sel} under ${state}`);
    }
  }
  assert.deepEqual(missing, []);
});
