import type { mockApi } from "./mock";
type Demo = Pick<typeof mockApi, "call">;
type Mirror = { key: string; text: string } | { key: string; keys: string[] };

// The two local H5 windows each own their mock transport. Relay only completed
// demo input, never a real session, URL, token, arbitrary RPC or configuration.
export function pairDemo(
  api: Demo, port: MessagePort, hostFor: (agent: string) => string | undefined,
) {
  const local = api.call.bind(api);
  api.call = async (host, method, params) => {
    const result = await local(host, method, params);
    const key = params?.agent;
    if (result?.ok && typeof key === "string" && hostFor(key) === host) {
      if (method === "terminal.send" && typeof params.text === "string") {
        port.postMessage({ key, text: params.text } satisfies Mirror);
      } else if (method === "terminal.keys" && Array.isArray(params.keys)) {
        port.postMessage({ key, keys: params.keys } satisfies Mirror);
      }
    }
    return result;
  };
  port.onmessage = ({ data }: MessageEvent<Mirror>) => {
    if (typeof data?.key !== "string") return;
    const agent = data.key;
    const host = hostFor(agent);
    if (!host) return;
    // Use the original local endpoint so a received update cannot echo.
    if ("text" in data && typeof data.text === "string") {
      void local(host, "terminal.send", { agent, text: data.text });
    } else if ("keys" in data && Array.isArray(data.keys) && data.keys.every(k => typeof k === "string")) {
      void local(host, "terminal.keys", { agent, keys: data.keys });
    }
  };
  return () => { api.call = local; port.close(); };
}
