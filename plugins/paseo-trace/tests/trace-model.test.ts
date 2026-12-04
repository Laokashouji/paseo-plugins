import test from "node:test";
import assert from "node:assert/strict";
import { buildTurnTrace, isFooterContext, type StreamRecord } from "../client/trace-model.ts";
import { readFooter } from "../client/footer.web.ts";
const record = (id: string, kind: string, at: number, turnId?: string): StreamRecord =>
  ({ id, kind, timestamp: new Date(at), turnId, text: id });

test("agent messages show the sender and semantic event", () => {
  const item = record("call", "tool_call", 1000, "turn");
  item.payload = { data: { name: "agent_message", agentMessage: {
    sender: { id: "worker-1", title: "评审" }, event: "finished", text: "完成检查",
  } } };
  const [event] = buildTurnTrace({ items: [item], startIndex: 0 }).events;
  assert.equal(event.title, "评审 · finished");
  assert.equal(event.text, "完成检查");
});

test("clicking an older response selects its canonical turn, in either stream order", () => {
  const items = [record("u1", "user_message", 1000, "t1"), record("r1", "thought", 1100, "t1"),
    record("a1", "assistant_message", 2000, "t1"), record("u2", "user_message", 3000, "t2"),
    record("a2", "assistant_message", 5000, "t2")];
  for (const rows of [items, [...items].reverse()]) {
    const trace = buildTurnTrace({ items: rows, startIndex: rows.findIndex(r => r.id === "a1") });
    assert.deepEqual(trace.events.map(e => e.id), ["u1", "r1", "a1"]);
    assert.equal(trace.duration, 1000);
    assert.equal(trace.partial, false);
  }
});

test("legacy history is bounded by the surrounding user messages", () => {
  const items = [record("u1", "user_message", 1000), record("a1", "assistant_message", 2000),
    record("u2", "user_message", 3000), record("a2", "assistant_message", 5000)];
  assert.deepEqual(buildTurnTrace({ items, startIndex: 1 }).events.map(e => e.id), ["u1", "a1"]);
});

test("missing timings stay unknown; recorded tool durations survive", () => {
  const tool = record("tool", "tool_call", 1300, "t1");
  tool.payload = { data: { name: "Search", status: "completed", detail: { durationMs: 125, query: "file" } } };
  const items = [record("u", "user_message", 1000, "t1"), tool, record("a", "assistant_message", 2000, "t1")];
  const trace = buildTurnTrace({ items, startIndex: 2 });
  assert.deepEqual(trace.events.map(e => e.duration), [null, 125, null]);
  assert.deepEqual(trace.events.map(e => e.at), [1000, 1300, 2000]);
  const partial = buildTurnTrace({ items: items.slice(1), startIndex: 1 });
  assert.equal(partial.partial, true);
  assert.equal(partial.duration, null);
});

test("host shape changes fail closed instead of binding another message", () => {
  assert.equal(isFooterContext({ items: [], startIndex: 0 }), false);
  assert.equal(isFooterContext({ items: [record("u", "user_message", 0)], startIndex: 0 }), false);
  assert.equal(isFooterContext({ items: [{ id: "a", kind: "assistant_message", timestamp: "invalid" }], startIndex: 0 }), false);
  assert.equal(readFooter({} as any), null);
});

test("React alternate points to the committed footer after a host update", () => {
  const oldContext = { items: [record("old", "assistant_message", 1000)], startIndex: 0 };
  const newContext = { items: [record("new", "assistant_message", 2000)], startIndex: 0 };
  const root: any = {};
  const oldRoot: any = { stateNode: { current: root } };
  const newFiber = { return: { memoizedProps: newContext, return: root } };
  const oldFiber = { return: { memoizedProps: oldContext, return: oldRoot }, alternate: newFiber };
  assert.equal(readFooter({ __reactFiber$test: oldFiber } as any), newContext);
});
