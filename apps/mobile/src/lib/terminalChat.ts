export {
  type ParsedShellChat,
  type ShellChatTurn,
  matchShellPromptLine,
  normalizeShellCommand,
  parseTerminalChatTranscript,
  shellTurnMatchesCommand,
  stripTermAnsi,
} from "../../../../packages/protocol/src/public/conversation.ts";
