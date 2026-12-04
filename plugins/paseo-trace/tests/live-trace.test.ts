import test from "node:test";
import assert from "node:assert/strict";
import { buildTurnTrace, runningTurnContext, type StreamRecord } from "../client/trace-model.ts";
import { mergeLiveTrace } from "../client/live-trace.ts";
import { readRunning } from "../client/host-context.web.ts";

const row = (id: string, kind: string, seq: number, turnId = "t1", epoch = "epoch"): StreamRecord =>
  ({ id, kind, timestamp: new Date(1000 + seq), turnId, timelineCursor: { epoch, seq } });
const turn = { isActive: true, turnId: "t1", startedAt: new Date(1000) };

test("a running turn is available before any assistant reply, without borrowing detached history", () => {
  const items = [row("old", "assistant_message", 1, "old"), row("u", "user_message", 2), row("tool", "tool_call", 3)];
  const context = runningTurnContext(items, turn)!;
  assert.deepEqual(buildTurnTrace(context).events.map(e => e.id), ["u", "tool"]);
  assert.deepEqual(buildTurnTrace(runningTurnContext(items.slice(0, 1), turn)!).events, []);
  assert.equal(runningTurnContext(items, { isActive: true, turnId: null, startedAt: null }), null);
});

test("an opened turn includes its final reply and excludes the next turn", () => {
  const items = [row("u", "user_message", 1), row("tool", "tool_call", 2), row("a", "assistant_message", 3),
    row("u2", "user_message", 4, "t2"), row("a2", "assistant_message", 5, "t2")];
  const trace = buildTurnTrace(runningTurnContext(items, turn)!);
  assert.deepEqual(trace.events.map(e => e.id), ["u", "tool", "a"]);
  const legacy = items.map(({ turnId: _, ...r }) => r);
  assert.deepEqual(buildTurnTrace(runningTurnContext(legacy, { ...turn, turnId: null })!).events.map(e => e.id), ["u", "tool", "a"]);
});

test("live updates replace running tools and retain events evicted from the loaded tail", () => {
  const user = row("u", "user_message", 1);
  const tool = { ...row("tool", "tool_call", 2), payload: { data: { name: "shell", status: "running" } } };
  const trace = buildTurnTrace({ items: [user, tool], startIndex: 0 });
  assert.equal(mergeLiveTrace(trace, buildTurnTrace({ items: [user, tool], startIndex: 0 })), "unchanged");
  const completed = { ...row("tool", "tool_call", 3), payload: { data: { name: "shell", status: "completed", detail: { durationMs: 123 } } } };
  const reply = row("reply", "assistant_message", 4);
  assert.equal(mergeLiveTrace(trace, buildTurnTrace({ items: [completed, reply], startIndex: 0 })), "changed");
  assert.deepEqual(trace.events.map(e => e.id), ["u", "tool", "reply"]);
  assert.equal(trace.events[1].status, "completed");
  assert.equal(trace.events[1].duration, 123);
  assert.equal(trace.partial, false);
  assert.equal(mergeLiveTrace(trace, buildTurnTrace({ items: [tool], startIndex: 0 })), "unchanged");
  assert.equal(trace.events[1].status, "completed");
  const before = trace.events;
  assert.equal(mergeLiveTrace(trace, buildTurnTrace({ items: [row("reset", "assistant_message", 5, "t1", "new")], startIndex: 0 })), "reset");
  assert.equal(trace.events, before);
});

test("live reader stays bound to its original host and turn after the running footer disappears", () => {
  const client = { fetchAgentTimeline() {} };
  const stream: any = { memoizedProps: { agentId: "agent", streamItems: [row("u", "user_message", 1)], turnPresentation: turn },
    return: { memoizedProps: { agentId: "agent", client } } };
  const chat: any = { isConnected: true, __reactFiber$test: { return: stream } };
  const anchor: any = { __reactFiber$test: { return: stream }, closest: () => chat };
  const context = readRunning(anchor)!;
  assert.equal(context.target?.client, client);
  stream.memoizedProps = { ...stream.memoizedProps,
    streamItems: [row("u", "user_message", 1), row("a", "assistant_message", 2), row("u2", "user_message", 3, "t2")],
    turnPresentation: { ...turn, turnId: "t2" } };
  assert.deepEqual(context.follow!()!.items.map(e => e.id), ["u", "a"]);
  stream.return.memoizedProps = { agentId: "agent", client: { fetchAgentTimeline() {} } };
  assert.equal(context.follow!(), null);
  chat.isConnected = false;
  assert.equal(context.follow!(), null);
});
