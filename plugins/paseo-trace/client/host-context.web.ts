import type { Element } from "./dom.web";
import { isFooterContext, isStreamRecords, runningTurnContext, type FooterContext, type RunningTurn } from "./trace-model";
import type { TimelineTarget } from "./tool-timing";

type Fiber = { memoizedProps?: unknown; return?: Fiber; alternate?: Fiber; stateNode?: { current?: Fiber } };
export type TraceContext = FooterContext & { target?: TimelineTarget; follow?: () => FooterContext | null };

// The DOM pointer can belong to React's previous tree after a commit.
function* ancestors(element: Element) {
  const key = Object.keys(element).find(k => k.startsWith("__reactFiber$"));
  if (!key) return;
  let fiber = Reflect.get(element, key) as Fiber;
  let root = fiber;
  while (root.return) root = root.return;
  if (root.stateNode?.current && root.stateNode.current !== root && fiber.alternate) fiber = fiber.alternate;
  for (let depth = 0; fiber && depth < 80; depth++, fiber = fiber.return!) yield fiber.memoizedProps;
}

function target(value: unknown): TimelineTarget | null {
  const props = value as Partial<TimelineTarget> | undefined;
  return typeof props?.agentId === "string" && typeof props.client?.fetchAgentTimeline === "function"
    ? { agentId: props.agentId, client: props.client } : null;
}

export function readFooter(element: Element): TraceContext | null {
  let context: FooterContext | null = null;
  for (const props of ancestors(element)) {
    if (!context && isFooterContext(props)) context = props;
    const connection = target(props);
    if (context && connection) return { ...context, target: connection };
  }
  return context;
}

function readStream(element: Element) {
  let stream: { agentId: string; items: FooterContext["items"]; turn: RunningTurn } | undefined;
  for (const props of ancestors(element)) {
    const p = props as { agentId?: string; streamItems?: unknown; turnPresentation?: RunningTurn } | undefined;
    if (!stream && typeof p?.agentId === "string" && isStreamRecords(p.streamItems) &&
        typeof p.turnPresentation?.isActive === "boolean") {
      stream = { agentId: p.agentId, items: p.streamItems, turn: p.turnPresentation };
    }
    const connection = target(props);
    if (stream && connection?.agentId === stream.agentId) return { ...stream, target: connection };
  }
  return null;
}

export function readRunning(element: Element): TraceContext | null {
  const stream = readStream(element);
  const chat = element.closest('[data-testid="agent-chat-scroll"]');
  if (!stream?.turn.isActive || !chat) return null;
  const context = runningTurnContext(stream.items, stream.turn);
  if (!context) return null;
  // Keep the chosen turn and authenticated host even after its working footer
  // unmounts. A new turn or a different pane must never replace this dialog.
  const turn = { ...stream.turn };
  return { ...context, target: stream.target, follow: () => {
    if (!chat.isConnected) return null;
    const next = readStream(chat);
    if (!next || next.agentId !== stream.agentId || next.target.client !== stream.target.client) return null;
    if (!turn.turnId && next.turn.isActive && (next.turn.turnId !== turn.turnId ||
        String(next.turn.startedAt) !== String(turn.startedAt))) return null;
    return runningTurnContext(next.items, turn);
  } };
}
