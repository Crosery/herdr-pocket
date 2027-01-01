import type { Agent, AssistantState, ConvEvent, Device, HerdrDoc, HerdrDocNode, PairResponse, PortalItem } from "@herdr-pocket/protocol";
import { demoQuestion } from "./onboarding";

/** The selected scene travels with the saved demo viewer, not an installation-wide preference. */
export const GUIDED_DEMO_DEVICE_ID = "dev-viewer-guided";
export const isGuidedDemoDevice = (deviceId?: string | null) => deviceId === GUIDED_DEMO_DEVICE_ID;

let pending: symbol | undefined;

/** Arm just the next local pair; a cancelled earlier request cannot undo a newer one. */
export function beginGuidedDemo(): () => void {
  const request = Symbol();
  pending = request;
  return () => { if (pending === request) pending = undefined; };
}

const demoHerdrDocs: Record<string, { value: HerdrDoc; version: number }> = {
  "dev-mac": {
    version: 1,
    value: {
      spaces: [
        {
          id: "sp-1",
          name: "backend",
          folder: "~/work/demo-app",
          tabs: [
            {
              id: "tb1",
              name: "",
              root: {
                id: "s1",
                type: "row",
                children: [
                  { id: "p1", type: "block", size: { weight: 1 }, content: { terminal: "t1" } },
                  { id: "p2", type: "block", size: { weight: 1 }, content: { terminal: "t4" } },
                ],
              },
            },
            {
              id: "tb2",
              name: "",
              root: { id: "p3", type: "block", content: { terminal: "t2" } },
            },
            {
              id: "tb3",
              name: "",
              root: { id: "p4", type: "block", content: { terminal: "t5" } },
            },
          ],
        },
        { id: "sp-2", name: "release", folder: "~/repos/sample-cli", tabs: [] },
        { id: "sp-3", name: "sandbox", folder: "~/scratch", tabs: [] },
      ],
    },
  },
  "dev-linux": {
    version: 1,
    value: {
      spaces: [
        {
          id: "sp-lin-1",
          name: "release",
          folder: "~/repos/sample-cli",
          tabs: [
            {
              id: "tb1",
              name: "",
              root: { id: "p1", type: "block", content: { terminal: "t3" } },
            },
          ],
        },
      ],
    },
  },
};

interface DemoScene<BrowserSpace> {
  DEMO_DEVICES: Device[];
  DEMO_AGENTS: Agent[];
  DEMO_EVENTS: Record<string, ConvEvent[]>;
  DEMO_TERMINALS: Record<string, string[]>;
  demoHerdrDocs: typeof demoHerdrDocs;
  demoAssistantState: AssistantState;
  demoPortals: PortalItem[];
  demoBrowserSpaces: BrowserSpace[];
}

function terminalLeaf(root: HerdrDocNode, id: string): HerdrDocNode | undefined {
  if (root.type === "block" && root.content?.terminal === id) return root;
  for (const child of root.children ?? []) {
    const match = terminalLeaf(child, id);
    if (match) return match;
  }
}

// Teach the real choice interaction once, without duplicating it as an ask tool card.
// Terminal and chat share these options and their resulting draft. Nothing is published.
const draftChoices = [
  { key: "1", label: "一句话", draft: "现在可以在手机上接着电脑里的对话，切换设备也不用从头再说。" },
  { key: "2", label: "分点说明", draft: "这次更新\n\n- 在电脑上开始对话，手机上接着聊。\n- 手机和电脑显示同一段历史记录。" },
];
const draftPrompt = "想怎么介绍这次更新？";
export function guidedChoiceReply(agent: Agent, key: string) {
  if (agent.interaction?.prompt !== draftPrompt) return;
  return draftChoices.find(choice => choice.key === key)?.draft;
}

function draftExample(source: Agent) {
  const session = (source.sessionKey ?? source.key) + ":guided";
  const title = "写一条更新说明";
  const ts = source.updatedAt ?? Date.now();
  const agent: Agent = {
    ...source, title, statusSince: ts, where: "示例项目", sessionKey: session,
    runtime: undefined, listeningPorts: undefined, statusNote: draftPrompt,
    contextTokens: undefined, cacheHitPct: undefined,
    interaction: {
      kind: "question", source: "terminal", prompt: draftPrompt, multiSelect: false,
      choices: draftChoices.map(({key, label}, index) => ({ key, label, selected: index === 0 })),
    },
  };
  const request = "我们刚做完手机和电脑的对话同步，帮我写一条更新说明。";
  const answer = "我会重点写「换了设备也能接着聊」。选一个写法，我来起草。";
  const events: ConvEvent[] = [
    { id: "draft-request", session, ts: source.statusSince ?? ts, kind: "user_message", text: request },
    { id: "draft-offer", session, ts, kind: "assistant_message", text: answer },
  ];
  const lines = [request, answer];
  return { agent, events, lines };
}

/** Project the existing actionable question into its own editable, single-pane workspace.
 * Snapshot before either scene can receive writes; no filtering of newly created tabs or portals. */
function guidedSeed<B>(full: DemoScene<B>): DemoScene<B> | undefined {
  const key = demoQuestion(true, full.DEMO_AGENTS);
  const agent = full.DEMO_AGENTS.find(a => a.key === key);
  const host = full.DEMO_DEVICES.find(d => d.id === agent?.deviceId);
  const viewer = full.DEMO_DEVICES.find(d => d.kind === "viewer");
  if (!agent || !host || !viewer) return;
  const doc = full.demoHerdrDocs[host.id];
  if (!doc) return;
  for (const space of doc.value.spaces) {
    for (const tab of space.tabs) {
      const leaf = terminalLeaf(tab.root, agent.localId);
      if (!leaf) continue;
      const root: HerdrDocNode = { id: leaf.id, type: "block", content: leaf.content };
      const example = draftExample(agent);
      const single = { ...space, name: example.agent.where ?? space.name, tabs: [{ ...tab, root }] };
      return {
        DEMO_DEVICES: [host, { ...viewer, id: GUIDED_DEMO_DEVICE_ID }],
        DEMO_AGENTS: [example.agent],
        DEMO_EVENTS: { [agent.key]: example.events },
        DEMO_TERMINALS: { [agent.key]: example.lines },
        demoHerdrDocs: { [host.id]: { version: doc.version, value: { spaces: [single] } } },
        demoAssistantState: { ...full.demoAssistantState, reminders: [], items: full.demoAssistantState.items.filter(i => i.role !== "notice") },
        demoPortals: [],
        demoBrowserSpaces: [],
      };
    }
  }
}

export function createDemoScenes<B>(fixtures: Omit<DemoScene<B>, "demoHerdrDocs">) {
  const full = { ...fixtures, demoHerdrDocs };
  // Wire objects only: keep a pristine serialized seed even after the full demo has been edited.
  const seed = JSON.stringify(guidedSeed(full));
  function newGuided(): DemoScene<B> {
    if (!seed) throw new Error("演示会话缺少对应的工作区");
    return JSON.parse(seed);
  }
  let guided: DemoScene<B> | undefined;
  let current = full;
  return {
    get current() { return current; },
    get guided() { return current !== full; },
    pair(name: string, platform: string): PairResponse {
      const requested = Boolean(pending);
      pending = undefined;
      const scene = requested ? (guided = newGuided()) : full;
      const viewer = scene.DEMO_DEVICES.find(d => d.kind === "viewer")!;
      const device = { ...viewer, name, platform, online: true, createdAt: Date.now(), lastSeenAt: Date.now() };
      scene.DEMO_DEVICES[scene.DEMO_DEVICES.indexOf(viewer)] = device;
      return { device, token: "demo-token" };
    },
    connect(deviceId?: string | null) {
      current = isGuidedDemoDevice(deviceId) ? (guided ??= newGuided()) : full;
      return current;
    },
  };
}
