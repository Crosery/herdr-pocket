import type { IncomingMessage, ServerResponse } from "node:http";
import type { RpcErrorCode } from "@herdr-pocket/protocol";
import type { ProjectBotRuntime } from "./projectBotRuntime.ts";

export interface ProjectBotRouteDeps {
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  runtime: ProjectBotRuntime;
  actorName?: string;
  authorized?: () => boolean;
  readJson: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown> | null | undefined>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  sendError: (res: ServerResponse, status: number, code: RpcErrorCode, message: string) => void;
}
