import test from "node:test";
import assert from "node:assert/strict";
import { buildTurnTrace, eventDurationLabel } from "../client/trace-model.ts";
import { loadToolTimings, pairToolTimings } from "../client/tool-timing.ts";

const row = (seq: number, status: string, timestamp: number, turnId = "turn", callId = "call") => ({
  seqStart: seq, seqEnd: seq, timestamp: new Date(timestamp).toISOString(), turnId,
  item: { type: "tool_call", callId, name: "Bash", status, detail: {} },
}) as any;
const trace = () => buildTurnTrace({ startIndex: 2, items: [
  { id: "user", kind: "user_message", timestamp: new Date(1000), turnId: "turn", timelineCursor: { epoch: "epoch", seq: 1 } },
  { id: "tool", kind: "tool_call", timestamp: new Date(5000), turnId: "turn", timelineCursor: { epoch: "epoch", seq: 6 },
    payload: { data: { name: "Bash", callId: "call", status: "completed", detail: {} } } },
  { id: "reply", kind: "assistant_message", timestamp: new Date(9000), turnId: "turn", timelineCursor: { epoch: "epoch", seq: 7 } },
] });

test("messages have no duration label; tools use an unobtrusive unknown marker", () => {
  assert.deepEqual(trace().events.map(eventDurationLabel), ["", "—", ""]);
});

test("pairs the first running and terminal timestamps, ignoring progress, adjacent calls and duplicate results", () => {
  const result = pairToolTimings(trace().events, [row(6, "completed", 5000), row(2, "running", 2000),
    row(3, "running", 2500), row(4, "completed", 3000, "turn", "other"), row(5, "completed", 4000)]);
  assert.deepEqual(result.get("tool"), { start: 2000, end: 4000, duration: 2000 });
});

test("failed, canceled and zero-duration calls keep their real intervals", () => {
  for (const status of ["failed", "canceled", "completed"]) {
    assert.equal(pairToolTimings(trace().events, [row(2, "running", 2000), row(3, status, 2000)]).get("tool")?.duration, 0);
  }
});

test("missing, reversed, later-than-snapshot and cross-turn boundaries stay unknown", () => {
  for (const rows of [[row(3, "completed", 5000)], [row(2, "running", 6000), row(3, "completed", 5000)],
    [row(2, "running", 2000, "other"), row(3, "completed", 5000)], [row(2, "running", 2000), row(8, "completed", 10000)]]) {
    assert.equal(pairToolTimings(trace().events, rows).size, 0);
  }
});

test("fetches canonical pages from the clicked agent until the matching start arrives", async () => {
  const calls: any[] = [];
  const client = { async fetchAgentTimeline(agentId: string, options: any) {
    calls.push([agentId, options]); const first = calls.length === 1;
    return { agentId, epoch: "epoch", entries: first ? [row(6, "completed", 5000)] : [row(2, "running", 2000)],
      hasOlder: true, startCursor: { epoch: "epoch", seq: first ? 6 : 2 } } as any;
  } };
  const result = await loadToolTimings(trace(), { agentId: "clicked-agent", client }, () => false);
  assert.equal(result.timings.get("tool")?.duration, 3000);
  assert.deepEqual(calls.map(([agentId, o]) => [agentId, o.projection, o.direction, o.cursor.seq]),
    [["clicked-agent", "canonical", "before", 8], ["clicked-agent", "canonical", "before", 6]]);
});

test("stale epochs fail closed and closing stops pagination", async () => {
  const target = { agentId: "agent", client: { async fetchAgentTimeline() {
    return { agentId: "agent", epoch: "new", entries: [] } as any;
  } } };
  await assert.rejects(loadToolTimings(trace(), target, () => false), /时间线已变化/);
  assert.equal((await loadToolTimings(trace(), target, () => true)).timings.size, 0);
});

test("reported seconds are converted and message-like metadata never creates a duration", () => {
  const sample = trace();
  sample.events[1].raw.payload!.data!.detail = { durationSeconds: 1.25 };
  sample.events[2].raw.payload = { data: { detail: { durationMs: 100 } } };
  const rebuilt = buildTurnTrace({ items: sample.events.map(e => e.raw), startIndex: 2 });
  assert.equal(rebuilt.events[1].duration, 1250);
  assert.equal(rebuilt.events[1].timing?.source, "reported");
  assert.equal(rebuilt.events[2].duration, null);
});

test("missing starts do not scan beyond the 2000-record budget", async () => {
  const sample = trace(); sample.events[1].raw.timelineCursor!.seq = 10000;
  sample.events[2].raw.timelineCursor!.seq = 10001;
  let requests = 0;
  const target = { agentId: "agent", client: { async fetchAgentTimeline(agentId: string, options: any) {
    requests++;
    return { agentId, epoch: "epoch", entries: [], hasOlder: true,
      startCursor: { epoch: "epoch", seq: options.cursor.seq - 250 } } as any;
  } } };
  assert.equal((await loadToolTimings(sample, target, () => false)).state, "limited");
  assert.equal(requests, 8);
});

test("closing while a request is in flight ignores its response and prevents further reads", async () => {
  let closed = false;
  let calls = 0;
  const target = { agentId: "agent", client: { async fetchAgentTimeline() {
    calls++; closed = true; return {} as any;
  } } };
  const result = await loadToolTimings(trace(), target, () => closed);
  assert.equal(result.timings.size, 0);
  assert.equal(calls, 1);
});
