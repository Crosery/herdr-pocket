# v0.3.13 Bug Ledger — Range (`01..08.jpg`) & Mid-Path Ellipsis Media Filter Parity

## Summary

| Bug ID | Severity | Location | Origin Commit / Author | Root Cause | Status |
| --- | --- | --- | --- | --- | --- |
| `B-313-MEDIA-01` | P1 (`desktop`/`mobile`) | `apps/desktop/src/lib/chatImages.ts`, `apps/mobile/src/lib/videoAttachments.ts`, `apps/mobile/src/components/chat.tsx` | `30496dd` (`Crosery`) | Desktop `isRenderableImageTarget`/`isRenderableVideoTarget` only rejected segment-leading ellipses and globs, letting numeric/alpha range pseudo-paths (`profile/default-avatar/01..08.jpg`, `img_1..5.png`, `1..10.mp4`, `frame01..frame08.jpg`, `a..z.png`) and mid-path ellipses (`a...b.png`) render broken media cards; Mobile lacked a shared `isPseudoMediaPath` filter covering ranges, ellipses, Android device paths, and `/v1/`/`/api/` routes across video, audio, and inline image extraction. | Fixed in `v0.3.13` |
