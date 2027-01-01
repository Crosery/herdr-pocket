import type { ModelPricingEntry } from "./modelPricingContracts.ts";

const BUILTIN_SNAPSHOT_AT = Date.UTC(2026, 11, 31, 0, 0, 0);

/** Built-in offline fallback pricing & benchmark baseline catalog (USD per 1M tokens). */
export const BUILTIN_MODEL_PRICING_ENTRIES: readonly ModelPricingEntry[] = Object.freeze([
  {
    id: "claude-opus-5.6", name: "Claude Opus 5.6", vendor: "anthropic",
    inputPerM: 4, outputPerM: 20, cacheReadPerM: 0.2, cacheWritePerM: 5,
    contextWindow: 1_000_000, maxOutput: 128_000, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 65, codingIndex: 60, arenaElo: 1503, rank: 1 },
  },
  {
    id: "claude-fable-5.2", name: "Claude Fable 5.2", vendor: "anthropic",
    inputPerM: 8, outputPerM: 40, cacheReadPerM: 0.2, cacheWritePerM: 10,
    contextWindow: 1_000_000, maxOutput: 128_000, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 62, codingIndex: 58, arenaElo: 1470, rank: 2 },
  },
  {
    id: "gpt-6.3-astra", name: "GPT-6.3 Astra", vendor: "openai",
    inputPerM: 8, outputPerM: 40, cacheReadPerM: 0.4, cacheWritePerM: 10,
    contextWindow: 1_050_000, maxOutput: 128_000, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 61, codingIndex: 55, arenaElo: 1545, rank: 3 },
  },
  {
    id: "claude-sonnet-5.6", name: "Claude Sonnet 5.6", vendor: "anthropic",
    inputPerM: 2, outputPerM: 10, cacheReadPerM: 0.1, cacheWritePerM: 2.5,
    contextWindow: 1_000_000, maxOutput: 128_000, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 59, codingIndex: 57, arenaElo: 1458, rank: 4 },
  },
  {
    id: "gemini-4-neon", name: "Gemini 4 Neon", vendor: "google",
    inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.15, cacheWritePerM: null,
    contextWindow: 1_048_576, maxOutput: 943_718, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 59, codingIndex: 59, arenaElo: 1432, rank: 5 },
  },
  {
    id: "claude-opus-5.5", name: "Claude Opus 5.5", vendor: "anthropic",
    inputPerM: 4, outputPerM: 20, cacheReadPerM: 0.2, cacheWritePerM: 5,
    contextWindow: 1_000_000, maxOutput: 128_000, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 55, codingIndex: 58, arenaElo: 1442, rank: 6 },
  },
  {
    id: "gemini-4-carbon", name: "Gemini 4 Carbon", vendor: "google",
    inputPerM: 4, outputPerM: 20, cacheReadPerM: 0.2, cacheWritePerM: null,
    contextWindow: 1_048_576, maxOutput: 943_718, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 55, codingIndex: 55, arenaElo: 1430, rank: 7 },
  },
  {
    id: "gpt-6.2-sol", name: "GPT-6.2 Sol", vendor: "openai",
    inputPerM: 2, outputPerM: 10, cacheReadPerM: 0.1, cacheWritePerM: 2.5,
    contextWindow: 1_050_000, maxOutput: 128_000, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 54, codingIndex: 50, arenaElo: null, rank: 8 },
  },
  {
    id: "claude-sonnet-5.5", name: "Claude Sonnet 5.5", vendor: "anthropic",
    inputPerM: 2, outputPerM: 10, cacheReadPerM: 0.1, cacheWritePerM: 2.5,
    contextWindow: 1_000_000, maxOutput: 128_000, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 52, codingIndex: 56, arenaElo: 1416, rank: 9 },
  },
  {
    id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", vendor: "google",
    inputPerM: 1.5, outputPerM: 7.5, cacheReadPerM: 0.075, cacheWritePerM: null,
    contextWindow: 1_048_576, maxOutput: 943_718, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 51, codingIndex: 52, arenaElo: 1376, rank: 10 },
  },
  {
    id: "claude-opus-4-6", name: "Claude Opus 4.6", vendor: "anthropic",
    inputPerM: 5, outputPerM: 25, cacheReadPerM: 0.5, cacheWritePerM: 6.25,
    contextWindow: 200_000, maxOutput: 64_000, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 49, codingIndex: 53, arenaElo: 1418, rank: 11 },
  },
  {
    id: "gpt-5.4-codex", name: "GPT-5.4 Codex", vendor: "openai",
    inputPerM: 2.5, outputPerM: 15, cacheReadPerM: 0.25, cacheWritePerM: null,
    contextWindow: 400_000, maxOutput: 128_000, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 48, codingIndex: 54, arenaElo: 1405, rank: 12 },
  },
  {
    id: "gpt-5.4", name: "GPT-5.4", vendor: "openai",
    inputPerM: 2.5, outputPerM: 15, cacheReadPerM: 0.25, cacheWritePerM: null,
    contextWindow: 400_000, maxOutput: 128_000, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 48, codingIndex: 51, arenaElo: 1410, rank: 13 },
  },
  {
    id: "gpt-6.1-terra", name: "GPT-6.1 Terra", vendor: "openai",
    inputPerM: 1, outputPerM: 5, cacheReadPerM: 0.05, cacheWritePerM: 1.25,
    contextWindow: 1_050_000, maxOutput: 128_000, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 47, codingIndex: 49, arenaElo: null, rank: 14 },
  },
  {
    id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", vendor: "anthropic",
    inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3, cacheWritePerM: 3.75,
    contextWindow: 200_000, maxOutput: 64_000, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 46, codingIndex: 51, arenaElo: 1398, rank: 15 },
  },
  {
    id: "kimi-k3.2-flash", name: "Kimi K3.2 Flash", vendor: "moonshot",
    inputPerM: 0.3, outputPerM: 1.2, cacheReadPerM: 0.006, cacheWritePerM: null,
    contextWindow: 1_048_576, maxOutput: 943_718, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 44, codingIndex: 45, arenaElo: 1378, rank: 16 },
  },
  {
    id: "minimax-m4", name: "MiniMax M4", vendor: "minimax",
    inputPerM: 0.8, outputPerM: 3.1, cacheReadPerM: 0.05, cacheWritePerM: null,
    contextWindow: 1_048_576, maxOutput: 524_288, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 43, codingIndex: 44, arenaElo: null, rank: 17 },
  },
  {
    id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", vendor: "moonshot",
    inputPerM: 0.3, outputPerM: 8, cacheReadPerM: 0.15, cacheWritePerM: null,
    contextWindow: 1_048_576, maxOutput: 943_718, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 43, codingIndex: 49, arenaElo: 1409, rank: 18 },
  },
  {
    id: "gemini-3.1-pro-preview", name: "Gemini 3.1 Pro", vendor: "google",
    inputPerM: 2, outputPerM: 12, cacheReadPerM: 0.2, cacheWritePerM: null,
    contextWindow: 1_048_576, maxOutput: 65_536, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 42, codingIndex: 47, arenaElo: 1390, rank: 19 },
  },
  {
    id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", vendor: "deepseek",
    inputPerM: 0.15, outputPerM: 0.6, cacheReadPerM: 0.003, cacheWritePerM: null,
    contextWindow: 1_048_576, maxOutput: 393_216, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 40, codingIndex: 49, arenaElo: 1383, rank: 20 },
  },
  {
    id: "qwen4-max", name: "Qwen4 Max", vendor: "qwen",
    inputPerM: 1.425, outputPerM: 4.275, cacheReadPerM: 0.0713, cacheWritePerM: 1.7813,
    contextWindow: 1_000_000, maxOutput: 131_072, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 39, codingIndex: 43, arenaElo: null, rank: 21 },
  },
  {
    id: "deepseek-reasoner", name: "DeepSeek Reasoner", vendor: "deepseek",
    inputPerM: 0.55, outputPerM: 2.19, cacheReadPerM: 0.14, cacheWritePerM: null,
    contextWindow: 128_000, maxOutput: 64_000, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 38, codingIndex: 46, arenaElo: 1365, rank: 22 },
  },
  {
    id: "glm-5.4", name: "GLM 5.4", vendor: "zhipu",
    inputPerM: 1.4, outputPerM: 4.4, cacheReadPerM: 0.26, cacheWritePerM: null,
    contextWindow: 1_048_576, maxOutput: 943_718, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 37, codingIndex: 42, arenaElo: 1340, rank: 23 },
  },
  {
    id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", vendor: "google",
    inputPerM: 1.25, outputPerM: 10, cacheReadPerM: 0.3125, cacheWritePerM: null,
    contextWindow: 1_048_576, maxOutput: 65_536, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 36, codingIndex: 44, arenaElo: 1380, rank: 24 },
  },
  {
    id: "grok-4.7", name: "Grok 4.7", vendor: "xai",
    inputPerM: 2, outputPerM: 6, cacheReadPerM: 0.5, cacheWritePerM: null,
    contextWindow: 500_000, maxOutput: 450_000, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 34, codingIndex: 42, arenaElo: 1320, rank: 25 },
  },
  {
    id: "claude-haiku-5.5", name: "Claude Haiku 5.5", vendor: "anthropic",
    inputPerM: 0.1, outputPerM: 0.5, cacheReadPerM: 0.01, cacheWritePerM: 0.125,
    contextWindow: 1_000_000, maxOutput: 128_000, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 34, codingIndex: 30, arenaElo: 1336, rank: 26 },
  },
  {
    id: "claude-haiku-4-5", name: "Claude Haiku 4.5", vendor: "anthropic",
    inputPerM: 1, outputPerM: 5, cacheReadPerM: 0.1, cacheWritePerM: 1.25,
    contextWindow: 200_000, maxOutput: 64_000, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 31, codingIndex: 35, arenaElo: 1318, rank: 27 },
  },
  {
    id: "gpt-5.4-mini", name: "GPT-5.4 Mini", vendor: "openai",
    inputPerM: 0.4, outputPerM: 1.6, cacheReadPerM: 0.04, cacheWritePerM: null,
    contextWindow: 400_000, maxOutput: 128_000, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 33, codingIndex: 39, arenaElo: 1330, rank: 28 },
  },
  {
    id: "deepseek-chat", name: "DeepSeek Chat", vendor: "deepseek",
    inputPerM: 0.27, outputPerM: 1.1, cacheReadPerM: 0.07, cacheWritePerM: null,
    contextWindow: 128_000, maxOutput: 8_192, reasoning: false, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 32, codingIndex: 38, arenaElo: 1322, rank: 29 },
  },
  {
    id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", vendor: "google",
    inputPerM: 0.3, outputPerM: 2.5, cacheReadPerM: 0.075, cacheWritePerM: null,
    contextWindow: 1_048_576, maxOutput: 65_536, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 30, codingIndex: 36, arenaElo: 1315, rank: 30 },
  },
  {
    id: "mimo-v2.6-pro", name: "MiMo V2.6 Pro", vendor: "xiaomi",
    inputPerM: 0.435, outputPerM: 0.87, cacheReadPerM: 0.0036, cacheWritePerM: null,
    contextWindow: 1_048_576, maxOutput: 131_072, reasoning: true, source: "builtin", updatedAt: BUILTIN_SNAPSHOT_AT,
    leaderboard: { intelligenceIndex: 27, codingIndex: 34, arenaElo: 1369, rank: 31 },
  },
]);
