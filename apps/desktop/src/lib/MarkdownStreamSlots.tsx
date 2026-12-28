import { createContext, memo, use, type ReactNode } from "react";
import type { MarkdownRun } from "./markdownStreamingBlocks";

// A committed block and the provisional tail use the SAME keyed slot. Moving
// the latter between two parents destroys focus, stateful diagrams and images.
// Only the open slot reads the context. A token with no new boundary doesn't
// rebuild the sibling list, and the actual children share their original parent.
const Tail = createContext<ReactNode>(null);

const Slot = memo(function Slot({ run }: { run: MarkdownRun<ReactNode> | null }) {
  return run ? run.body : use(Tail);
});

type Parts = { frozen: MarkdownRun<ReactNode> | null; offset: number };
const Slots = memo(function Slots({ frozen, offset }: Parts) {
  const slots = [<Slot key={offset} run={null} />];
  for (let run = frozen; run; run = run.previous) {
    slots.push(<Slot key={run.offset} run={run} />);
  }
  return slots.reverse();
});

export function renderMarkdownSlots({ frozen, offset, tail }: Parts & { tail: ReactNode }) {
  return <Tail.Provider value={tail}><Slots frozen={frozen} offset={offset} /></Tail.Provider>;
}
