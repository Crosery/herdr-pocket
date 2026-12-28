import { memo } from "react";
import { deriveCompanionExpression, deriveCompanionMood, moodToCompanionExpression, type CompanionMood } from "../lib/assistantAvatarStore";
import type { selectLatestConversationContext } from "../lib/assistantScrollFocus";
import { BotAvatarImg } from "./BotTeamRosterSection";
import type { BotAvatarSubject } from "../lib/botAvatars";

/** Identity and media are deliberately not inputs. New characters inherit the same priority
 * and transitions as every other conversation, including static portraits. */
export function conversationPresence({
  busy, busyLabel, text, blockedCount, context,
}: {
  busy: boolean; busyLabel?: string | null; text: string; blockedCount: number;
  context: ReturnType<typeof selectLatestConversationContext>;
}) {
  const { lastConversation: last, lastNotice: notice, latestHasError } = context;
  const common = { busy, userTyping: !!text.trim(), blockedCount, hasError: latestHasError };
  const role = last?.role === "user" ? "user" : last ? "assistant" : null;
  const liveMood = deriveCompanionMood({
    ...common, busyLabel, draftText: text, lastConversationRole: role, lastConversationText: last?.text ?? null,
    lastNoticeText: notice?.notice?.title || notice?.text || null,
  });
  const liveExpression = deriveCompanionExpression({
    ...common, lastMessageRole: role ?? (notice ? "notice" : null),
    lastMessageText: last?.text ?? notice?.text ?? null,
  }) || moodToCompanionExpression(liveMood);
  const status = liveExpression === "thinking" ? "working" : liveExpression === "alert" ? "needs_you" : "idle";
  return { liveMood, liveExpression, status } as const;
}

export type ConversationPresence = ReturnType<typeof conversationPresence>;

export const ConversationPortrait = memo(function ConversationPortrait({ bot, state, size = 40 }: {
  bot: BotAvatarSubject; state: ConversationPresence; size?: number;
}) {
  return <span className="cb-portrait" data-mood={state.liveMood} data-expression={state.liveExpression}>
    <BotAvatarImg bot={bot} size={size} status={state.status} />
  </span>;
});

/** A pair of small ink strokes sketches a glint, then settles. This status is text, not an avatar. */
export const AssistantThinkingOrb = memo(function AssistantThinkingOrb({ label, mood, testId }: { label: string; mood: CompanionMood; testId?: string }) {
  return <span className="pk-thought" role="status" aria-live="polite" data-testid={testId} data-mood={mood}>
    <svg aria-hidden="true" viewBox="0 0 32 24" width="32" height="24" fill="none"
      stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round">
      <g className="pk-thought-face">
        <path d="M8 19c-4 0-6-2.6-6-5.5 0-2.5 1.8-4.8 4.2-5.3C7.4 5.4 9.4 4 12.4 4c3.1 0 5.3 1.5 6.2 4.4 2.5.4 4.4 2.5 4.4 5.1 0 3.4-2.5 5.5-6.3 5.5z" />
        <path className="pk-thought-eyes" d="M9.5 11.9v1.5m5.8-1.5v1.5" />
      </g>
      <path className="pk-thought-glint" d="M26 1.5c.3 2.7 1.1 3.7 3.7 4-2.6.3-3.4 1.2-3.7 4-.3-2.8-1.1-3.7-3.7-4 2.6-.3 3.4-1.3 3.7-4Z" />
    </svg>
    <span>{label}</span>
  </span>;
});
