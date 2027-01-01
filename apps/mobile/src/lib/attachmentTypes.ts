import type { PickedImage } from "../../modules/pocket-native";

export type AttachmentKind = "image" | "file";

export interface ImageAttachment extends Omit<PickedImage, "mime"> {
  id: string;
  /** Defaults to `"image"` when omitted for backward compatibility with legacy image attachments. */
  kind?: "image";
  mime: string;
  uri?: string;
}

export interface FileAttachment {
  id: string;
  kind: "file";
  name: string;
  mime: string;
  /** Standard Base64 without line breaks for inline small files; empty string for large URI-backed files. */
  data: string;
  /** Local staged URI (`file://...`) used for chunked reading or direct HTTP streaming. */
  uri?: string;
  bytes: number;
  width?: number;
  height?: number;
}

export type Attachment = ImageAttachment | FileAttachment;
