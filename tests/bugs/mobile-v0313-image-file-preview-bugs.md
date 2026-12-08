# v0.3.13 Regression Ledger: Mobile & HarmonyOS Desktop-Parity Image & File Preview

## Scope

1. **Mobile Image Lightbox (`apps/mobile/src/components/MobileLightboxModal.tsx`, `chat.tsx`, `detail.tsx`)**:
   - Pending composer attachments, queued prompt images, sent chat images, inline remote images, and directory images all support interactive full-screen preview with zoom, pan, double-tap toggle, rotation, sibling gallery navigation, and native save/open.
2. **Mobile Rich File Preview (`apps/mobile/src/lib/filePreview.ts`, `MobileRichPreviewRenderers.tsx`, `MobileFileViewer.tsx`)**:
   - Pure-JS zero-dependency RFC 1951 `inflateRaw` + PKZIP extraction + parsers for `.xlsx`, `.xls`, `.ods`, `.csv`, `.tsv`, `.psv`, `.jsonl`, `.docx`, `.doc`, `.odt`, `.rtf`, `.pptx`, `.pdf`, `.svg`, `.html`, `.json`, plus automatic chunked binary fetching via `files.readChunk`.
3. **HarmonyOS NEXT H5 (`apps/desktop/src/mobile/MobileAgentDetail.tsx`)**:
   - Added a direct `文件` tab mounting lazy `WorkbenchView` for instant Desktop-parity file and image preview.
