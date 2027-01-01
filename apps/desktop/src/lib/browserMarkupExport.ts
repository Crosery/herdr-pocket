/** Data exchanged between the encoder, overlay and controller. */
export interface DownscaledExportResult {
  dataUrl: string;
  mimeType: "image/png";
  width: number;
  height: number;
  byteLength: number;
  stepFactor: number;
}

export interface BrowserMarkupExport extends DownscaledExportResult {
  shapeCount: number;
}
