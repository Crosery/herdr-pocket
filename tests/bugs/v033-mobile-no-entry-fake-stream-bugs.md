# v0.3.3 Mobile & Desktop No Entry Fake-Stream Regression Ledger

- **B-330-MOB-01 (`apps/mobile/src/lib/smoothStream.ts` & `apps/desktop/src/lib/smoothStream.ts`)**:
  - Opening or entering an existing chat (even a 1–2 row working session or thinking row without `ts`) must NEVER mark initial hydrated messages as `freshLive` or replay them from character 0 ("进去就流式住").
  - Only genuinely new rows arriving AFTER initial page hydration (or after a truly settled empty chat with `emptyReady: true`) may stream smoothly.
- **B-330-MOB-02 (`apps/mobile/src/lib/chatFold.ts` & `apps/mobile/src/components/chat.tsx`)**:
  - `foldEvents` must preserve `ts` on `thinking` rows so `updateLiveArrivalTracker` accurately identifies stale historical thinking blocks.
  - `apps/mobile/src/components/chat.tsx` must gate `emptyReady` and `isVisible` on `initialPageSettled` (`q.data !== undefined || Boolean(clearedNotice) || !hasSession`) so buffered SSE frames or pending sends never prematurely hydrate `seenIds = empty` before the initial `session.events` page arrives.
