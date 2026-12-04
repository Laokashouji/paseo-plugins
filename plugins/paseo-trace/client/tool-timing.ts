import type { TraceEvent, TurnTrace } from "./trace-model";

// 独立插件编译时不依赖未暴露的 @getpaseo/client 内部路径，按实际消费字段定义局部结构化类型。
export interface TimelineEntry {
  turnId?: string;
  seqStart: number;
  seqEnd: number;
  timestamp: string;
  item: {
    type: string;
    callId?: string;
    name?: string;
    status?: string;
    [key: string]: unknown;
  };
}

export interface TimelineFetchResponse {
  agentId: string;
  epoch?: string;
  reset?: boolean;
  staleCursor?: boolean;
  gap?: boolean;
  error?: unknown;
  hasOlder?: boolean;
  startCursor?: { seq: number; [key: string]: unknown };
  entries: TimelineEntry[];
}

export interface TimelineSubscription {
  ready: Promise<unknown>;
  unsubscribe?: () => void;
  close?: () => void;
}

export interface TimelineClient {
  fetchAgentTimeline: (
    agentId: string,
    options: {
      projection: string;
      direction: string;
      cursor: { epoch: string; seq: number };
      limit: number;
      timeout: number;
    },
  ) => Promise<TimelineFetchResponse>;
  subscribeAgentTimeline?: (
    agentId: string,
    onMessage: (message: { type?: string; [key: string]: unknown }) => void,
  ) => TimelineSubscription;
}

export type TimelineTarget = { agentId: string; client: TimelineClient };
type Entry = TimelineEntry;
export type ToolTiming = { duration: number; start: number; end: number };
export type TimingResult = { timings: Map<string, ToolTiming>; state: "complete" | "limited" | "unavailable" };

// Match a call's own lifecycle, never neighbouring events or another turn.
export function pairToolTimings(events: TraceEvent[], entries: Entry[]): Map<string, ToolTiming> {
  const byCall = new Map<string, Entry[]>();
  const key = (turn: string | undefined, call: string, name: string) => JSON.stringify([turn ?? null, call, name]);
  for (const entry of entries) {
    if (entry.item.type !== "tool_call" || typeof entry.item.callId !== "string" || typeof entry.item.name !== "string") continue;
    const k = key(entry.turnId, entry.item.callId, entry.item.name);
    const rows = byCall.get(k) ?? [];
    rows.push(entry); byCall.set(k, rows);
  }
  const result = new Map<string, ToolTiming>();
  for (const event of events) {
    const tool = event.raw.payload?.data;
    if (event.raw.kind !== "tool_call" || typeof tool?.callId !== "string" || typeof tool.name !== "string") continue;
    const rows = (byCall.get(key(event.raw.turnId, tool.callId, tool.name)) ?? [])
      .filter(row => row.seqEnd <= (event.raw.timelineCursor?.seq ?? -1)).sort((a, b) => a.seqStart - b.seqStart);
    let start: number | undefined;
    for (const row of rows) {
      if (row.item.type !== "tool_call") continue;
      const at = Date.parse(row.timestamp);
      if (!Number.isFinite(at)) break;
      if (row.item.status === "running") { start ??= at; continue; }
      if (start !== undefined && at >= start) result.set(event.id, { start, end: at, duration: at - start });
      // A result without its start cannot borrow a start from a later update.
      break;
    }
  }
  return result;
}

export async function loadToolTimings(trace: TurnTrace, target: TimelineTarget | undefined, canceled: () => boolean,
  requested = trace.events): Promise<TimingResult> {
  const tools = requested.filter(e => e.raw.kind === "tool_call");
  const cursors = trace.events.map(e => e.raw.timelineCursor).filter(c => c !== undefined);
  const epoch = cursors[0]?.epoch;
  if (!target || !epoch || cursors.some(c => c.epoch !== epoch)) return { timings: new Map(), state: "unavailable" };
  if (!tools.length) return { timings: new Map(), state: "complete" };
  let before = Math.max(...cursors.map(c => c.seq)) + 1;
  const lower = trace.partial ? 0 : Math.min(...cursors.map(c => c.seq));
  const entries: Entry[] = [];
  let timings = new Map<string, ToolTiming>();
  // Bounded reads on the clicked message's authenticated host connection.
  // The normal chat sync owns its own requests; this response stays in the dialog.
  for (let page = 0; page < 8 && !canceled(); page++) {
    const response = await target.client.fetchAgentTimeline(target.agentId, {
      projection: "canonical", direction: "before", cursor: { epoch, seq: before }, limit: 250, timeout: 10000,
    });
    if (canceled()) return { timings: new Map(), state: "unavailable" };
    if (response.agentId !== target.agentId || response.epoch !== epoch || response.reset || response.staleCursor || response.gap || response.error) {
      throw new Error("时间线已变化，请关闭后重新打开。");
    }
    const rows = response.entries.filter(e => e.seqStart >= lower && e.seqEnd < before);
    const boundary = rows.filter(e => e.item.type === "user_message" && (!trace.turnId || e.turnId === trace.turnId))
      .reduce((seq, e) => Math.max(seq, e.seqStart), lower);
    entries.push(...rows.filter(e => e.seqStart >= boundary));
    timings = pairToolTimings(tools, entries);
    const next = response.startCursor?.seq;
    if (timings.size === tools.length || boundary > lower || rows.some(e => e.item.type === "user_message" && e.seqStart === boundary) ||
      !response.hasOlder || next === undefined || next <= lower) return { timings, state: "complete" };
    if (next >= before) throw new Error("时间线分页没有前进，请稍后重试。");
    before = next;
  }
  return { timings, state: "limited" };
}
