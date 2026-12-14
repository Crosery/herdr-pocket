// Composes monochrome product showcase stills into one fanned gallery strip per theme:
// docs/readme/showcase-light.webp and showcase-dark.webp (transparent, so they
// sit cleanly on GitHub's light and dark page). Needs magick and cwebp on PATH.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const OUT = path.resolve(HERE, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "hp-showcase-"));
const W = 1440;
const H = 780;
const magick = (...args) => execFileSync("magick", args, { stdio: ["ignore", "ignore", "inherit"] });

// Left to right; the middle card is in front. x/top place the unscaled 360x240 frame.
const CARDS = {
  light: [
    "apps/site/public/assets/showcase/desktop-light.webp",
    "apps/site/public/assets/showcase/browser-ai-light.webp",
    "apps/site/public/assets/showcase/ecosystem-hero.webp",
    "apps/site/public/assets/showcase/ai-browser-portal.webp",
    "apps/site/public/assets/showcase/xiaoyang-plugins.webp",
  ],
  dark: [
    "apps/site/public/assets/showcase/desktop-dark.webp",
    "apps/site/public/assets/showcase/browser-ai-light.webp",
    "apps/site/public/assets/showcase/ecosystem-hero.webp",
    "apps/site/public/assets/showcase/ai-browser-portal.webp",
    "apps/site/public/assets/showcase/xiaoyang-plugins.webp",
  ],
};
const SLOTS = [
  { x: 250, top: 210, scale: 0.84, rot: -9, z: 1 },
  { x: 485, top: 155, scale: 0.92, rot: -4.5, z: 2 },
  { x: 720, top: 118, scale: 1.04, rot: 0, z: 3 },
  { x: 955, top: 155, scale: 0.92, rot: 4.5, z: 2 },
  { x: 1190, top: 210, scale: 0.84, rot: 9, z: 1 },
];
const THEME = {
  light: { frame: "#18181B", shadow: "#111214", opacity: 26, glow: "#D4D4D8", glowAlpha: "35" },
  dark: { frame: "#27272A", shadow: "#000000", opacity: 64, glow: "#71717A", glowAlpha: "24" },
};
const off = (n) => (n >= 0 ? `+${Math.round(n)}` : `${Math.round(n)}`);

for (const theme of ["light", "dark"]) {
  const t = THEME[theme];
  const mask = path.join(TMP, "mask.png");
  magick("-size", "384x240", "xc:none", "-fill", "white", "-draw", "roundrectangle 0,0 383,239 18,18", mask);
  const cards = CARDS[theme].map((rel, i) => {
    const p = SLOTS[i];
    const screen = path.join(TMP, `${theme}-${i}-screen.png`);
    const card = path.join(TMP, `${theme}-${i}-card.png`);
    magick(path.join(ROOT, rel), "-resize", "384x240^", "-gravity", "center", "-extent", "384x240", mask, "-alpha", "set", "-compose", "DstIn", "-composite", screen);
    magick(
      "-size", "400x256", "xc:none", "-fill", t.frame, "-draw", "roundrectangle 0,0 399,255 24,24",
      screen, "-geometry", "+8+8", "-compose", "Over", "-composite",
      "-resize", `${p.scale * 100}%`, "-background", "none", "-rotate", String(p.rot),
      "(", "+clone", "-background", t.shadow, "-shadow", `${t.opacity}x16+0+20`, ")",
      "+swap", "-background", "none", "-layers", "merge", "+repage", card,
    );
    return { ...p, file: card };
  });
  const png = path.join(TMP, `${theme}.png`);
  const args = [
    "-size", `${W}x${H}`, "-define", "gradient:center=720,400", "-define", "gradient:radii=660,340",
    `radial-gradient:${t.glow}${t.glowAlpha}-${t.glow}00`, "-gravity", "center",
  ];
  for (const p of [...cards].sort((a, b) => a.z - b.z))
    args.push(p.file, "-geometry", `${off(p.x - W / 2)}${off(p.top + 128 - H / 2)}`, "-compose", "Over", "-composite");
  magick(...args, png);
  const out = path.join(OUT, `showcase-${theme}.webp`);
  execFileSync("cwebp", ["-quiet", "-q", "82", "-alpha_q", "82", "-m", "6", png, "-o", out]);
  console.log(`${path.basename(out)}  ${(fs.statSync(out).size / 1024).toFixed(1)} KB`);
}
fs.rmSync(TMP, { recursive: true, force: true });
