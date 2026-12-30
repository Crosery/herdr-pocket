import type { MaterialCommunityIcons } from "@expo/vector-icons";
import type { SlashIconKind } from "./slashCommands";

export function mobileSlashGlyph(kind: SlashIconKind): keyof typeof MaterialCommunityIcons.glyphMap {
  switch (kind) {
    case "usage":
      return "gauge";
    case "context":
      return "layers-outline";
    case "help":
      return "help-circle-outline";
    case "keyboard":
      return "keyboard-outline";
    case "status":
      return "pulse";
    case "clear":
      return "eraser";
    case "compact":
      return "arrow-collapse-vertical";
    case "new":
      return "plus-circle-outline";
    case "history":
      return "history";
    case "branch":
      return "source-branch";
    case "share":
      return "share-variant-outline";
    case "exit":
      return "logout";
    case "model":
      return "cpu-64-bit";
    case "speed":
      return "lightning-bolt-outline";
    case "shield":
      return "shield-check-outline";
    case "memory":
      return "brain";
    case "auth":
      return "account-check-outline";
    case "settings":
      return "cog-outline";
    case "plan":
      return "compass-outline";
    case "review":
      return "magnify";
    case "git":
      return "source-commit";
    case "mcp":
      return "power-plug-outline";
    case "browser":
      return "web";
    case "schedule":
      return "clock-outline";
    case "workspace":
      return "folder-open-outline";
    case "goal":
      return "target";
    case "agents":
      return "robot-outline";
    case "skill":
      return "creation-outline";
    case "custom":
    default:
      return "tune-variant";
  }
}
