import type { RemoteWindowInfo } from "@herdr-pocket/protocol";

export interface CaptureExecResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

export type CaptureWindowResult = {
  mime: "image/jpeg" | "image/png" | "video/h264" | "video/hevc";
  data: string;
  rawBytes?: Buffer;
  width: number;
  height: number;
  bounds?: RemoteWindowInfo["bounds"];
  pid?: number;
  cursorX?: number;
  cursorY?: number;
  cursorVisible?: boolean;
  captureMs?: number;
  nativeSeq?: string;
  unchanged?: boolean;
  codec?: "jpeg" | "png" | "h264" | "hevc";
  keyframe?: boolean;
  refinementPass?: number;
  captureUs?: number;
};
