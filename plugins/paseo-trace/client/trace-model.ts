// Paseo 0.8's completed-turn footer receives these already loaded stream records.
// Keep this adapter separate from the public plugin contract: it is version-sensitive.
export interface StreamRecord {
  id: string;
  kind: string;
  timestamp: Date | string;
  turnId?: string;
  text?: string;
  message?: string;
  timelineCursor?: { epoch: string; seq: number };
  payload?: { data?: Record<string, unknown> };
  data?: unknown;
  [key: string]: unknown;
}

export interface FooterContext {
  items: StreamRecord[];
  startIndex: number;
  timing?: { completedAt?: Date; durationMs?: number | null };
}

export interface TraceEvent {
  id: string;
  at: number;
  lane: number;
  category: string;
  title: string;
  text: string;
  status: string;
  duration: number | null;
  timing?: { source: "reported" | "lifecycle"; start?: number; end?: number };
  raw: StreamRecord;
}

export interface TurnTrace {
  events: TraceEvent[];
  start: number;
  end: number;
  duration: number | null;
  partial: boolean;
  turnId?: string;
}

export function isFooterContext(value: unknown): value is FooterContext {
  if (!value || typeof value !== "object") return false;
  const p = value as FooterContext;
  return isStreamRecords(p.items) && Number.isInteger(p.startIndex) &&
    p.startIndex >= 0 && p.startIndex < p.items.length &&
    p.items[p.startIndex]?.kind === "assistant_message";
}

export function isStreamRecords(value: unknown): value is StreamRecord[] {
  return Array.isArray(value) && value.every(row => row && typeof row.id === "string" && typeof row.kind === "string" &&
    Number.isFinite(new Date(row.timestamp).getTime()));
}

export interface RunningTurn { isActive: boolean; turnId: string | null; startedAt: Date | string | null }

export function runningTurnContext(items: StreamRecord[], turn: RunningTurn): FooterContext | null {
  const startedAt = turn.startedAt === null ? NaN : new Date(turn.startedAt).getTime();
  if (!turn.turnId && !Number.isFinite(startedAt)) return null;
  // An active footer can remain visible over detached history. Never borrow the
  // last loaded (older) response when the active turn has no records yet.
  const rows = turn.turnId ? items.filter(row => row.turnId === turn.turnId) : (() => {
    const sorted = [...items].sort(compareRecords);
    const start = sorted.findIndex(row => new Date(row.timestamp).getTime() >= startedAt);
    if (start < 0) return [];
    const end = sorted.findIndex((row, i) => i > start && row.kind === "user_message");
    return sorted.slice(start, end < 0 ? undefined : end);
  })();
  return { items: rows, startIndex: 0 };
}

export function compareRecords(a: StreamRecord, b: StreamRecord): number {
  if (a.timelineCursor && b.timelineCursor && a.timelineCursor.epoch === b.timelineCursor.epoch) {
    return a.timelineCursor.seq - b.timelineCursor.seq;
  }
  return new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();
}

export function buildTurnTrace(context: FooterContext): TurnTrace {
  if (!context.items.length) return { events: [], start: 0, end: 0, duration: null, partial: true };
  const anchor = context.items[context.startIndex];
  const rows = [...context.items].sort(compareRecords);
  const index = rows.indexOf(anchor);
  const continues = (a: StreamRecord, b: StreamRecord) =>
    a.turnId !== undefined && b.turnId !== undefined ? a.turnId === b.turnId : b.kind !== "user_message";
  let first = index;
  let last = index;
  while (first > 0 && continues(rows[first - 1], rows[first])) first--;
  while (last + 1 < rows.length && continues(rows[last], rows[last + 1])) last++;
  const events = rows.slice(first, last + 1).map(toEvent);
  const start = Math.min(...events.map(e => e.at));
  const end = Math.max(...events.map(e => e.at));
  const partial = rows[first].kind !== "user_message";
  return { events, start, end, partial, turnId: anchor.turnId,
    duration: !partial ? end - start : null };
}

function toEvent(raw: StreamRecord): TraceEvent {
  const tool = raw.payload?.data;
  const detail = tool?.detail && typeof tool.detail === "object" ? tool.detail as Record<string, unknown> : {};
  const reported = typeof detail.durationMs === "number" ? detail.durationMs
    : typeof detail.durationSeconds === "number" ? detail.durationSeconds * 1000 : null;
  const duration = raw.kind === "tool_call" && reported !== null && Number.isFinite(reported) && reported >= 0 ? reported : null;
  const labels: Record<string, [number, string]> = {
    user_message: [0, "用户输入"], assistant_message: [1, "助手回复"], thought: [1, "思考"],
    tool_call: [2, "工具"], compaction: [0, "上下文压缩"], notification: [0, "通知"],
    todo_list: [0, "任务计划"], plugin: [0, "插件事件"],
  };
  const [lane, category] = labels[raw.kind] ?? [0, raw.kind];
  const message = tool?.agentMessage as { sender?: { title?: string; id?: string }; event?: string; text?: string } | undefined;
  const sender = message?.sender?.title || message?.sender?.id;
  const title = sender ? [sender, message?.event].filter(Boolean).join(" · ")
    : raw.kind === "tool_call" ? String(tool?.name ?? tool?.toolName ?? category) : category;
  const text = message?.text ?? raw.text ?? raw.message ?? String(detail.command ?? detail.filePath ?? detail.query ?? detail.url ?? "");
  const status = String(tool?.status ?? raw.status ?? (raw.level === "error" ? "failed" : "completed"));
  return { id: raw.id, at: new Date(raw.timestamp).getTime(), lane, category, title, text, status, duration,
    ...(duration !== null ? { timing: { source: "reported" as const } } : {}), raw };
}

export function eventDurationLabel(event: TraceEvent): string {
  if (event.raw.kind !== "tool_call") return "";
  if (event.status === "running" || event.status === "loading") return "进行中";
  return event.duration === null ? "—" : formatDuration(event.duration);
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return "未记录";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(2)} s`;
  return `${Math.floor(ms / 60000)} 分 ${((ms % 60000) / 1000).toFixed(1)} 秒`;
}
