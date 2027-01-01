// Re-exported from the shared protocol SSOT (`packages/protocol/src/agentIconGlyphs.ts`,
// all 41 harnesses + shell + unknown). Uses a relative import so Expo/Metro, TypeScript,
// and plain `node --test` suites without module hooks share the exact same SSOT.
import { AGENT_ICON_GLYPHS, type AgentGlyphPath } from "../../../../packages/protocol/src/public/appearance.ts";

export type GlyphPath = AgentGlyphPath;

export const HARNESS_GLYPHS: Record<string, readonly GlyphPath[]> = AGENT_ICON_GLYPHS;
