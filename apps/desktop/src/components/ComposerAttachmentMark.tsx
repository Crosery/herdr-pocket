import { attachmentTokenGlyphs, type AttachmentTokenKind } from "../lib/chatImages";

/**
 * Mirror-layer rendering of a `[图片 #n]` / `[视频 #n]` / `[文件 #n]` token behind the composer textarea.
 *
 * Every character of the token is still rendered (so glyph widths match the textarea exactly and
 * the caret never drifts); the brackets are only painted transparent so they become the soft pill's
 * built-in side padding, and `#` is toned down.
 */
export function ComposerAttachmentMark({ token, kind }: { token: string; kind: AttachmentTokenKind }) {
  const g = attachmentTokenGlyphs(token);
  return (
    <mark className="composer-att-mark" data-kind={kind}>
      {g ? (
        <>
          <span className="composer-att-br">{g.open}</span>
          <span className="composer-att-label">{g.label}</span>
          {g.gap}
          <span className="composer-att-hash">{g.hash}</span>
          <span className="composer-att-num">{g.num}</span>
          <span className="composer-att-br">{g.close}</span>
        </>
      ) : (
        token
      )}
    </mark>
  );
}
