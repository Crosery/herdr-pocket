import type { RpcMethod, StreamKind, ViewerActivityFrame } from "@herdr-pocket/protocol";

/** Minimal surface both the real socket and the mock implement. */
export type StreamEvent = (event: any) => void;
export type StreamSubscription = (() => void) & {
  /** Updates the stored stream params used when rehoming or reconnecting this subscription. */
  updateParams?: (nextParams: unknown) => void;
};
export interface CallOptions {
  /** `"interactive"` bypasses background probe deferral (e.g. user-opened HostMetricsSheet). */
  priority?: "interactive" | "background";
}

export interface Link {
  call(to: string, method: RpcMethod, params: unknown, timeoutMs: number, opts?: CallOptions): Promise<unknown>;
  subscribe(to: string, stream: StreamKind, params: unknown, onEvent: StreamEvent, onState?: StreamEvent): StreamSubscription;
  directEndpoint?(to: string): { addr: string; port: number } | null;
  sendViewerActivity?(frame: Omit<ViewerActivityFrame, "type">): boolean;
  ping(): void;
  close(): void;
}
