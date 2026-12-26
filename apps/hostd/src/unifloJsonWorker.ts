import { parentPort, workerData } from "node:worker_threads";

// A one-shot worker has no network access requirements and holds no adapter credentials.
if (parentPort && workerData instanceof ArrayBuffer) {
  const body = Buffer.from(workerData).toString("utf8");
  parentPort.postMessage(JSON.parse(body));
}
