/** Keep the same persisted built-in IDs across clients. The paper variant belongs
 * to the experimental phone, not the classic, terminal or community palette. */
export const PHONE_PAPER = "minimal-white";
export const PHONE_BLOSSOM = "blush-pink";
export const PHONE_PRESETS = [
  { id: PHONE_PAPER, name: "纸白与炭墨" },
  { id: PHONE_BLOSSOM, name: "樱花粉" },
] as const;

const light = {
  page: "#F7F7F4", "page-top": "#F9F9F6", "page-bottom": "#F5F5F2",
  "surface-2": "#F3F4F4", "surface-3": "#ECEEED", divider: "#E2E4E3",
  ink: "#202323", muted: "#596060", faint: "#697170",
  primary: "#252929", "primary-hover": "#393F3E",
  "accent-text": "#304D49", "accent-soft": "#E8EFED", "line-pink": "#CADAD6",
  lav: "#5A646D", "lav-text": "#4F5C68", "lav-soft": "#E9EDF0",
  "mint-text": "#256453", "mint-soft": "#E1F0EA",
  "sky-text": "#395970", "sky-soft": "#E7EEF3",
  "warn-text": "#785320", "warn-soft": "#F5EDDE",
};
const dark: Record<keyof typeof light, string> = {
  page: "#151717", "page-top": "#161818", "page-bottom": "#131515",
  "surface-2": "#262929", "surface-3": "#303333", divider: "#343838",
  ink: "#EEEFEA", muted: "#B3B9B6", faint: "#9FA8A4",
  primary: "#E5E9E6", "primary-hover": "#D4DBD6",
  "accent-text": "#B5D4CA", "accent-soft": "#253A35", "line-pink": "#3D564E",
  lav: "#AABAC6", "lav-text": "#C3CED7", "lav-soft": "#293239",
  "mint-text": "#9AD9C0", "mint-soft": "#1D3830",
  "sky-text": "#ADC9DD", "sky-soft": "#24343F",
  "warn-text": "#E6C28F", "warn-soft": "#3D3326",
};
export const PAPER_TONES = {
  light: { ...light, surface: "#FEFEFD", "on-primary": "#FEFEFD" },
  dark: { ...dark, surface: "#1E2020", "on-primary": "#181A19" },
};
export function phoneTheme<T extends {
  id: string;
  variants: Partial<Record<"light" | "dark", { tokens: Record<string, string> }>>;
}>(experimental: boolean, pack: T | null): T | null {
  if (!experimental || pack?.id !== PHONE_PAPER) return pack;
  const variants = { ...pack.variants };
  for (const mode of ["light", "dark"] as const) {
    const variant = variants[mode];
    if (variant) variants[mode] = { ...variant, tokens: { ...variant.tokens, ...PAPER_TONES[mode] } };
  }
  return { ...pack, variants };
}

/** Also reach portal-hosted dialogs and selects, but never override a selected
 * pack. Values are exclusively the built-in constants above, not imported CSS. */
export const PHONE_PAPER_CSS = Object.entries(PAPER_TONES).map(([mode, tokens]) => {
  const vars = Object.entries(tokens).map(([key, value]) => `--${key}:${value};`).join("");
  return `:root[data-theme="${mode}"]:not([data-pocket-theme]){${vars}}`;
}).join("\n");
