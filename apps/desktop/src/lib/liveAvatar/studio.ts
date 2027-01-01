import {
  createDefaultLiveAvatarRig,
  type LiveAvatarBuiltinPresetId,
  type LiveAvatarRigConfigV1 as Rig,
} from "@herdr-pocket/protocol";
import { createMianmianRig, faceSettings, isMianmian, sculpt } from "./faceShaping";

export type Character = LiveAvatarBuiltinPresetId | "mianmian";
export type Draft = { rig: Rig; source: string | null };
type History = { current: Draft; past: Draft[]; future: Draft[]; drag?: symbol };
type Action = { type: "undo" | "redo" } | { type: "edit"; next: Draft; drag?: symbol };

export function newStudio(rig: Rig | null, source: string | null): History {
  return { current: { rig: rig ?? createMianmianRig(), source }, past: [], future: [] };
}

export function editStudio(state: History, action: Action): History {
  const { current, past, future } = state;
  if (action.type === "edit") {
    const { next, drag } = action;
    if (next.source === current.source && JSON.stringify(next.rig) === JSON.stringify(current.rig)) return state;
    // Group a continuous pointer drag into one undo, without wall-clock heuristics.
    return { current: next, past: drag && drag === state.drag ? past : [...past, current], future: [], drag };
  }
  if (action.type === "undo") {
    const previous = past.at(-1);
    return previous ? { current: previous, past: past.slice(0, -1), future: [...future, current] } : state;
  }
  const next = future.at(-1);
  return next ? { current: next, past: [...past, current], future: future.slice(0, -1) } : state;
}

export function characterOf(rig: Rig) {
  return isMianmian(rig) ? "mianmian" : rig.presetId;
}

export function characterBase(character: Character) {
  return character === "mianmian" ? createMianmianRig() : createDefaultLiveAvatarRig(character);
}

export function switchCharacter(rig: Rig, character: Character) {
  if (characterOf(rig) === character) return rig;
  const next = { ...characterBase(character), appearance: rig.appearance, motion: rig.motion };
  // Preserve the user's proportions, not absolute coordinates from a different drawing.
  return rig.presetId !== "custom-upload" && rig.customLayout ? sculpt(next, faceSettings(rig)) : next;
}

export function resetCharacter(rig: Rig) {
  const character = characterOf(rig);
  if (character !== "custom-upload") return characterBase(character);
  // Retain the user's picture. The splitter will find the original facial landmarks again.
  return { ...createDefaultLiveAvatarRig(), id: rig.id, presetId: character } satisfies Rig;
}
