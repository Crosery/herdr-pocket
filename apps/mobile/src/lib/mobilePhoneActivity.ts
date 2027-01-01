import {
  activityOwner, workActivity, type PhoneWorkTarget, type WorkInput,
} from "../../../../packages/protocol/src/public/phone-activity.ts";
export {
  activityOwner, buildTaskFromWorkEntry, isWorkEntryImported, phoneAgentAvailable, PhoneVisitHistory, workEntryTaskRef,
  type ActivityContext, type PhoneWorkTarget,
} from "../../../../packages/protocol/src/public/phone-activity.ts";
import { communicationActivity, type CommunicationInput, type CommunicationEntry } from "./mobilePhoneCommunication.ts";
import type { PhoneFeedStory } from "./mobilePhoneFeed.ts";

export interface PhoneActivityEntry extends Omit<CommunicationEntry, "target"> {
  category: "work" | "messages" | "mine" | "subscriptions";
  fullText?: string;
  noticeId?: string;
  taskId?: string;
  incidentKey?: string;
  acknowledged?: boolean;
  story?: PhoneFeedStory;
  target?: PhoneWorkTarget | CommunicationEntry["target"];
}

export interface ActivityInput extends WorkInput, CommunicationInput {
  authorized?: boolean;
  subscriptions?: readonly PhoneFeedStory[];
}

const validTime = (n?: number): n is number => typeof n === "number" && n > 0 && n <= 8.64e15;

export function mobilePhoneActivity(input: ActivityInput): PhoneActivityEntry[] {
  const main = input.assistantId === "main";
  if (!activityOwner(input.context) || !input.authorized || !input.assistantId ||
      (!main && !input.generationUid?.trim())) return [];
  const rows = new Map<string, PhoneActivityEntry>();
  const append = (row: PhoneActivityEntry) => {
    if (validTime(row.at) && (rows.get(row.id)?.at ?? 0) <= row.at) rows.set(row.id, row);
  };
  if (main) {
    workActivity(input, append);
    for (const item of input.subscriptions ?? []) {
      append({
        id: "article:" + item.id, at: item.publishedAt, category: "subscriptions", status: "订阅",
        source: item.sourceName, title: item.title, detail: item.summary, story: item,
      });
    }
  }
  communicationActivity(input, append);
  return [...rows.values()].sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
}
