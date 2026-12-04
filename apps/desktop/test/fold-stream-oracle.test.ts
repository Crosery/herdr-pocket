import assert from "node:assert/strict";
import test from "node:test";
import { foldConvEvents, foldConvEventsIncremental, type IncrementalFoldCache } from "../src/lib/chatFold.ts";
import { seeded } from "../../../tests/_seed.ts";
import type { ConvEvent, EventBody } from "@herdr-pocket/protocol";

function event(id: number, body: EventBody): ConvEvent {
  return { id: `ev-${id}`, ts: id, session: "session", ...body };
}

test("rewinding a late tool result restores the pre-result prefix", () => {
  const events = [
    event(0, { kind: "tool_call", name: "read", call_id: "a", input: {} }),
    event(1, { kind: "assistant_message", text: "done" }),
    event(2, { kind: "tool_result", call_id: "a", output: "ok", is_error: false }),
  ];
  const { cache } = foldConvEventsIncremental(null, events);
  assert.deepEqual(
    foldConvEventsIncremental(cache, events.slice(0, 2)).rows,
    foldConvEvents(events.slice(0, 2))
  );
});

test("incremental folding agrees with a fresh fold after each streaming edit in 640 seeded histories", () => {
  for (let run = 0; run < 640; run++) {
    const pick = seeded(93817 + run),
      mode = (["standard", "compact", "expanded"] as const)[run % 3]!;
    let cache: IncrementalFoldCache | null = null,
      events: ConvEvent[] = [];
    for (let i = 0; i < 32; i++) {
      const key = String(pick(5)),
        bodies: EventBody[] = [
          {
            kind: "tool_call",
            call_id: key,
            name: pick(3) ? "read" : "ask_question",
            input: { question: "Which?" },
          },
          { kind: "tool_result", call_id: key, output: pick(3) ? "ok" : "A1: yes", is_error: !pick(4) },
          { kind: "reasoning", text: `thought-${i}` },
          { kind: "assistant_message", text: `answer-${i}` },
          { kind: "system", subtype: "command", text: "/model example" },
          { kind: "system", subtype: "command_output", text: "output" },
          { kind: "user_message", text: "question" },
          { kind: "turn_end" },
        ];
      const e = event(i, bodies[pick(bodies.length)]!);
      const op = pick(10);
      if (op < 2 && events.length) events = events.slice(0, pick(events.length));
      else if (op === 2 && events.length) events = events.with(pick(events.length), e);
      else if (op === 3) events = events.toSpliced(pick(events.length + 1), 0, e);
      else if (op === 4 && events.at(-1)?.kind === "assistant_message")
        events = events.with(-1, {
          ...events.at(-1)!,
          kind: "assistant_message",
          text: "updated",
          partial: !!pick(2),
        });
      else events = [...events, { ...e, partial: e.kind === "assistant_message" && !!pick(2) }];
      const result = foldConvEventsIncremental(cache, events, mode);
      assert.deepEqual(result.rows, foldConvEvents(events, mode), `history ${run}, step ${i}`);
      cache = result.cache;
    }
  }
});
