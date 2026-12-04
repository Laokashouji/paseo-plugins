import { node, type Event } from "./dom.web";
import { eventDurationLabel, formatDuration, type TraceEvent, type TurnTrace } from "./trace-model";
import { clampRange, panRange, visibleSpan, zoomRange, type TimeRange } from "./timeline-viewport";

export function createTimelineChart(trace: TurnTrace, onSelect: (entry: TraceEvent) => void) {
  const element = node("section", undefined, "pt-chart");
  const toolbar = node("div", undefined, "pt-chart-toolbar");
  const modes = node("div", undefined, "pt-chart-controls");
  const controls = node("div", undefined, "pt-chart-controls");
  const status = node("span", undefined, "pt-chart-range");
  const grid = node("div", undefined, "pt-chart-grid");
  const labels = node("div", undefined, "pt-lane-labels");
  const plot = node("div", undefined, "pt-plot");
  plot.setAttribute("tabindex", "0");
  plot.setAttribute("role", "group");
  plot.setAttribute("aria-label", "时间线：滚轮缩放，拖动平移，方向键平移，加减键缩放，Home 显示全部");
  const axis = node("div", undefined, "pt-axis");
  const tracks = [0, 1, 2].map(() => node("div", undefined, "pt-track"));
  for (const label of ["输入与上下文", "模型输出", "工具调用"]) labels.append(node("span", label));
  plot.append(axis, ...tracks); grid.append(labels, plot);
  toolbar.append(modes, controls, status); element.append(toolbar, grid);
  let mode: "time" | "sequence" = "sequence";
  let viewport: TimeRange | null = null;
  let entries = trace.events;
  let selectedId: string | undefined;
  let drag: { id: number; x: number; range: TimeRange; moved: boolean } | undefined;
  let suppressClick = false;
  let order = new Map(trace.events.map((entry, i) => [entry.id, i]));
  const bounds = (): TimeRange => mode === "time"
    ? { start: trace.start, end: Math.max(trace.start + 1, trace.end) }
    : { start: 0, end: Math.max(1, trace.events.length) };
  const minimum = () => mode === "time" ? 20 : 1;
  const range = () => viewport ? clampRange(viewport, bounds(), minimum()) : bounds();
  const position = (entry: TraceEvent): TimeRange => {
    if (mode === "sequence") { const start = order.get(entry.id)!; return { start, end: start + 1 }; }
    const start = entry.timing?.start ?? entry.at;
    return { start, end: entry.timing?.end ?? start };
  };
  const fraction = (event: Event) => {
    const rect = tracks[0].getBoundingClientRect();
    return Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)));
  };
  const button = (text: string, label: string, action: () => void) => {
    const control = node("button", text, "pt-control");
    control.type = "button"; control.title = label; control.setAttribute("aria-label", label);
    control.addEventListener("click", action); return control;
  };
  const timeButton = button("实际时间", "按真实时间排列", () => { mode = "time"; viewport = null; paint(); });
  const sequenceButton = button("事件顺序", "按事件顺序等宽排列", () => { mode = "sequence"; viewport = null; paint(); });
  modes.append(sequenceButton, timeButton);
  const setRange = (next: TimeRange) => {
    const full = bounds();
    viewport = next.end - next.start >= (full.end - full.start) * .999 ? null : next;
    paint();
  };
  const zoom = (factor: number, anchor = .5) => setRange(zoomRange(range(), bounds(), anchor, factor, minimum()));
  controls.append(button("−", "缩小时间线", () => zoom(2)), button("＋", "放大时间线", () => zoom(.5)),
    button("显示全部", "显示全部事件", () => { viewport = null; paint(); }));

  function paint() {
    const view = range();
    const full = bounds();
    const multiple = (full.end - full.start) / (view.end - view.start);
    plot.setAttribute("data-view-start", String(view.start));
    plot.setAttribute("data-view-end", String(view.end));
    element.setAttribute("data-mode", mode);
    timeButton.setAttribute("aria-pressed", String(mode === "time"));
    sequenceButton.setAttribute("aria-pressed", String(mode === "sequence"));
    const label = (value: number) => mode === "time" ? formatDuration(value - trace.start) : `#${Math.min(trace.events.length, Math.floor(value) + 1)}`;
    status.textContent = `${label(view.start)} – ${label(view.end)} · ${multiple.toFixed(1)}×`;
    axis.replaceChildren();
    const ticks = mode === "time" ? 4 : Math.min(4, Math.max(1, Math.floor(view.end - view.start)));
    for (let i = 0; i <= ticks; i++) {
      const tick = node("span", label(view.start + (view.end - view.start) * i / ticks));
      tick.style.setProperty("left", `${i / ticks * 100}%`);
      axis.append(tick);
    }
    for (const track of tracks) track.replaceChildren();
    for (const entry of entries) {
      const span = position(entry);
      const visible = visibleSpan(span.start, span.end, view);
      if (!visible) continue;
      const isInterval = span.end > span.start;
      const point = node("button", undefined, `pt-point pt-lane-${entry.lane}`);
      if (isInterval) point.append(node("span", entry.title, "pt-point-label"));
      point.type = "button";
      const duration = eventDurationLabel(entry);
      point.title = `${entry.title} · +${formatDuration(entry.at - trace.start)}${duration && duration !== "—" ? ` · ${duration}` : ""}`;
      point.setAttribute("aria-label", point.title);
      point.setAttribute("data-event-id", entry.id);
      point.setAttribute("aria-pressed", String(selectedId === entry.id));
      point.setAttribute("data-interval", String(isInterval));
      if (entry.status === "failed") point.setAttribute("data-failed", "true");
      point.style.setProperty("left", isInterval ? `${visible.left}%` : `clamp(0px, calc(${visible.left}% - 3px), calc(100% - 6px))`);
      if (isInterval) point.style.setProperty("width", `${visible.width}%`);
      point.addEventListener("click", () => { if (!suppressClick) onSelect(entry); });
      point.addEventListener("dblclick", event => {
        event.stopPropagation();
        const padding = Math.max((span.end - span.start) * .3, minimum());
        setRange(clampRange({ start: span.start - padding, end: span.end + padding }, bounds(), minimum()));
      });
      tracks[entry.lane].append(point);
    }
  }

  plot.addEventListener("wheel", event => {
    event.preventDefault();
    if (drag) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? tracks[0].getBoundingClientRect().width : 1;
    if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
      setRange(panRange(range(), bounds(), event.deltaX * unit / Math.max(1, tracks[0].getBoundingClientRect().width) * (range().end - range().start), minimum()));
    } else zoom(Math.exp(Math.max(-1000, Math.min(1000, event.deltaY * unit)) * .0015), fraction(event));
  }, { passive: false });
  plot.addEventListener("pointerdown", event => {
    if (event.button !== 0 || drag) return;
    suppressClick = false;
    drag = { id: event.pointerId, x: event.clientX, range: range(), moved: false };
  });
  plot.addEventListener("pointermove", event => {
    if (!drag || drag.id !== event.pointerId) return;
    const delta = event.clientX - drag.x;
    if (!drag.moved && Math.abs(delta) < 4) return;
    drag.moved = true; suppressClick = true;
    plot.setPointerCapture(event.pointerId);
    plot.setAttribute("data-panning", "true");
    const width = Math.max(1, tracks[0].getBoundingClientRect().width);
    setRange(panRange(drag.range, bounds(), -delta / width * (drag.range.end - drag.range.start), minimum()));
  });
  const endDrag = (event: Event) => {
    if (drag?.id !== event.pointerId) return;
    const captured = drag.moved;
    drag = undefined; plot.setAttribute("data-panning", "false");
    if (captured && plot.hasPointerCapture(event.pointerId)) plot.releasePointerCapture(event.pointerId);
  };
  plot.addEventListener("pointerup", endDrag);
  plot.addEventListener("pointercancel", endDrag);
  plot.addEventListener("lostpointercapture", endDrag);
  plot.addEventListener("pointerleave", event => { if (!drag?.moved) endDrag(event); });
  plot.addEventListener("click", () => { suppressClick = false; });
  plot.addEventListener("dblclick", () => { viewport = null; paint(); });
  plot.addEventListener("keydown", event => {
    if (event.key === "+" || event.key === "=") zoom(.5);
    else if (event.key === "-") zoom(2);
    else if (event.key === "Home") { viewport = null; paint(); }
    else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const view = range();
      setRange(panRange(view, bounds(), (view.end - view.start) * (event.key === "ArrowLeft" ? -.2 : .2), minimum()));
    } else return;
    event.preventDefault();
  });
  paint();
  return { element, update(next: TraceEvent[]) {
    entries = next; order = new Map(trace.events.map((entry, i) => [entry.id, i])); paint();
  },
    select(entry: TraceEvent) {
      selectedId = entry.id;
      for (const point of Array.from(plot.querySelectorAll(".pt-point"))) {
        point.setAttribute("aria-pressed", String(point.getAttribute("data-event-id") === selectedId));
      }
    } };
}
