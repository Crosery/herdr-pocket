import { parentPort, workerData } from "node:worker_threads";
import { parseLiveFrame } from "./unifloStream.ts";

// A one-shot worker has no network access requirements and holds no adapter credentials.
if (parentPort && workerData instanceof ArrayBuffer) {
  const body = Buffer.from(workerData).toString("utf8");
  parentPort.postMessage(JSON.parse(body));
} else if (parentPort && workerData?.stream instanceof ArrayBuffer) {
  parentPort.postMessage(parseLiveFrame(Buffer.from(workerData.stream).toString("utf8")));
}
