import { compareRecords, type TurnTrace } from "./trace-model";

// Keep events already seen when the host's loaded tail window advances. Only
// matching epochs may merge; a reset must not attach old timings to new rows.
export function mergeLiveTrace(trace: TurnTrace, next: TurnTrace): "changed" | "unchanged" | "reset" {
  const epochs = new Set([...trace.events, ...next.events].map(e => e.raw.timelineCursor?.epoch).filter(Boolean));
  if (epochs.size > 1 || (trace.turnId && next.turnId && trace.turnId !== next.turnId)) return "reset";
  const events = new Map(trace.events.map(e => [e.id, e]));
  let changed = false;
  for (const entry of next.events) {
    const previous = events.get(entry.id);
    if (previous?.raw === entry.raw) continue;
    if (previous?.raw.timelineCursor && entry.raw.timelineCursor &&
        previous.raw.timelineCursor.seq > entry.raw.timelineCursor.seq) continue;
    if (previous?.timing?.start !== undefined && previous.raw.timelineCursor?.seq === entry.raw.timelineCursor?.seq) {
      entry.timing = previous.timing; entry.duration ??= previous.duration;
    }
    events.set(entry.id, entry); changed = true;
  }
  if (!changed) return "unchanged";
  trace.events = [...events.values()].sort((a, b) => compareRecords(a.raw, b.raw));
  trace.start = Math.min(...trace.events.map(e => e.timing?.start ?? e.at));
  trace.end = Math.max(...trace.events.map(e => e.timing?.end ?? e.at));
  trace.turnId ??= next.turnId;
  trace.partial = trace.events[0]?.raw.kind !== "user_message";
  trace.duration = trace.partial ? null : trace.end - trace.start;
  return "changed";
}
