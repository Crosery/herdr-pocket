import { parentPort, workerData } from "node:worker_threads";
import { parseLiveFrame } from "./unifloStream.ts";

interface WorkerDecodeRequest {
  id: number;
  buffer: ArrayBuffer;
  stream: boolean;
}

function decodePayload(buffer: ArrayBuffer, stream: boolean): unknown {
  const body = Buffer.from(buffer).toString("utf8");
  return stream ? parseLiveFrame(body) : JSON.parse(body);
}

// Resident worker has no network access and holds no adapter credentials.
if (parentPort) {
  if (workerData instanceof ArrayBuffer) {
    parentPort.postMessage(decodePayload(workerData, false));
  } else if (workerData?.stream instanceof ArrayBuffer) {
    parentPort.postMessage(decodePayload(workerData.stream, true));
  } else {
    parentPort.on("message", (req: WorkerDecodeRequest) => {
      try {
        const value = decodePayload(req.buffer, req.stream);
        parentPort!.postMessage({ id: req.id, ok: true, value });
      } catch (err) {
        const error = err instanceof Error
          ? { name: err.name, message: err.message }
          : { name: "Error", message: String(err) };
        parentPort!.postMessage({ id: req.id, ok: false, error });
      }
    });
  }
}
