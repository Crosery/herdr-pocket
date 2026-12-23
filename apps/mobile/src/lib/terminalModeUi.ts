export function shouldShowModelPicker(isShell: boolean, modelOpen: false | "model" | "thinking"): boolean {
  return !isShell && Boolean(modelOpen);
}

export function shouldShowTerminalModelButton(mode: "chat" | "terminal", isShell: boolean): boolean {
  return mode === "terminal" && !isShell;
}

export function formatTerminalModelButtonLabel(effectiveCurrentModel?: string): string {
  const leaf = effectiveCurrentModel?.split("/").pop()?.trim();
  return leaf || "模型";
}
