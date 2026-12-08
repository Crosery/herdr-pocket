import { parseTerminalChoices } from "@herdr-pocket/protocol";
export type PickerKind = "model" | "effort";
const TITLE: Record<PickerKind, RegExp> = {
  model:
    /^(?:(?:select|choose|pick|change|switch)(?:\s+(?:a|the|your|an?|active))?\s+(?:AI\s+)?model(?:\s+and\s+\w+)?|models?|选择模型|切换模型)(?:\s*[:：?？]|$)/i,
  effort:
    /^(?:(?:select|choose|pick)\s+(?:(?:a|the)\s+)?(?:reasoning|thinking)(?:\s+(?:effort|level))?|reasoning effort|选择思考等级|选择推理强度)(?:\s*[:：?？]|$)/i,
};
const FRAME_MS = 40; // sample the already-attached terminal at a modest UI frame rate
const DISPLAY_TIMEOUT_MS = 2500; // stop waiting for a slow repaint; never use time as evidence of selection
export function pickerRows(screen: string, kind: PickerKind) {
  const lines = screen.split(/\r?\n/).map((l) =>
    l
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      .replace(/[│┃║]/g, " ")
      .trimEnd(),
  );
  // Ignore headings in old scrollback. Only operate on a visible, identified chooser, not an approval.
  let start = -1;
  for (let i = 0; i < lines.length; i++) if (TITLE[kind].test(lines[i]!.trim())) start = i;
  if (start < 0) return [];
  const region = lines.slice(start + 1);
  if (region.some((l) => /allow (?:once|always)|approve|permission|usage credits|requires? consent|是否允许/i.test(l)))
    return [];
  return parseTerminalChoices(region);
}
export async function chooseVisible(
  kind: PickerKind,
  wanted: string | undefined,
  read: () => Promise<string>,
  keys: (k: string[]) => Promise<void>,
) {
  const until = performance.now() + DISPLAY_TIMEOUT_MS;
  let moved = false;
  do {
    const rows = pickerRows(await read(), kind);
    const selected = rows.findIndex((r) => r.selected);
    const matches = rows
      .map((row, i) => ({ i, label: row.label.trim().toLowerCase() }))
      .filter(
        ({ label }) =>
          wanted !== undefined && (label === wanted.toLowerCase() || label.split(/\s+/)[0] === wanted.toLowerCase()),
      );
    if (selected >= 0 && (!wanted || matches.length === 1)) {
      const target = wanted ? matches[0]!.i : selected;
      if (target === selected) {
        await keys(["enter"]);
        return;
      }
      if (!moved) {
        moved = true;
        await keys(Array<string>(Math.abs(target - selected)).fill(target > selected ? "down" : "up"));
      }
    }
    await new Promise((r) => setTimeout(r, FRAME_MS));
  } while (performance.now() < until);
  throw new Error("未能在终端选择器中核实目标选项；未确认选择，请在终端查看");
}
