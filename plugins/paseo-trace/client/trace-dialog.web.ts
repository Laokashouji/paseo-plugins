import { browser, node, type Element } from "./dom.web";
import { buildTurnTrace, eventDurationLabel, formatDuration, type TraceEvent } from "./trace-model";
import { loadToolTimings } from "./tool-timing";
import { createTimelineChart } from "./timeline-chart.web";
import type { TraceContext } from "./host-context.web";
import { mergeLiveTrace } from "./live-trace";

export function openTraceDialog(context: TraceContext, trigger: Element): () => void {
  const env = browser()!;
  const trace = buildTurnTrace(context);
  const dialog = node("dialog", undefined, "pt-dialog");
  dialog.setAttribute("aria-label", "本轮时间线");
  dialog.setAttribute("data-testid", "paseo-trace-dialog");
  let closed = false;
  let interval: ReturnType<typeof setInterval> | undefined;
  let pending: ReturnType<typeof setTimeout> | undefined;
  let subscription: (() => void) | undefined;
  const stopRefresh = () => {
    if (interval !== undefined) clearInterval(interval);
    if (pending !== undefined) clearTimeout(pending);
    subscription?.();
    subscription = undefined;
  };
  const close = () => { closed = true; stopRefresh(); dialog.remove(); if (trigger.isConnected) trigger.focus(); };
  dialog.addEventListener("cancel", event => { event.preventDefault(); close(); });
  const header = node("header");
  const title = node("div");
  const countLabel = node("p");
  title.append(node("h2", "本轮时间线"), countLabel);
  const dismiss = node("button", "关闭", "pt-control");
  dismiss.type = "button"; dismiss.addEventListener("click", close);
  header.append(title, dismiss);
  dialog.setAttribute("data-timing-state", "complete");
  const search = node("input", undefined, "pt-search");
  search.type = "search"; search.setAttribute("placeholder", "搜索事件、工具或内容"); search.setAttribute("aria-label", "搜索本轮事件");
  const filters = node("div", undefined, "pt-filters");
  const list = node("div", undefined, "pt-events");
  list.setAttribute("data-testid", "paseo-trace-events");
  const detail = node("section", undefined, "pt-detail");
  const content = node("div", undefined, "pt-content");
  content.append(list, detail);
  let category = "全部";
  let selected: TraceEvent | undefined;
  const showDetail = (entry: TraceEvent) => {
    selected = entry;
    chart.select(entry);
    detail.replaceChildren(node("h3", entry.title), node("p", new Date(entry.at).toLocaleString()));
    if (entry.raw.kind === "tool_call") {
      detail.append(node("p", entry.status === "running" || entry.status === "loading" ? "工具正在运行。"
        : entry.duration === null ? "缺少可配对的起止记录，无法计算此工具耗时。"
        : `耗时 ${formatDuration(entry.duration)} · ${entry.timing?.source === "reported" ? "工具直接报告" : "Paseo 起止记录间隔"}`));
      if (entry.timing?.start !== undefined && entry.timing.end !== undefined) {
        const time = (at: number) => new Date(at).toLocaleTimeString([], { hour12: false, fractionalSecondDigits: 3, hour: "2-digit", minute: "2-digit", second: "2-digit" });
        detail.append(node("p", `开始 ${time(entry.timing.start)} · 结束 ${time(entry.timing.end)}`));
      }
    }
    detail.append(node("pre", JSON.stringify(entry.raw, null, 2)));
  };
  const chart = createTimelineChart(trace, showDetail);
  const render = () => {
    countLabel.textContent = `${trace.events.length} 条事件`;
    const query = search.value?.toLowerCase().trim() ?? "";
    const entries = trace.events.filter(e => (category === "全部" || e.category === category) &&
      (!query || `${e.title} ${e.text}`.toLowerCase().includes(query)));
    filters.replaceChildren();
    for (const label of ["全部", ...new Set(trace.events.map(e => e.category))]) {
      const count = label === "全部" ? trace.events.length : trace.events.filter(e => e.category === label).length;
      const tab = node("button", `${label} ${count}`, "pt-control");
      tab.type = "button"; tab.setAttribute("aria-pressed", String(category === label));
      tab.addEventListener("click", () => { category = label; render(); }); filters.append(tab);
    }
    chart.update(entries);
    list.replaceChildren(node("div", `记录时间 / 事件${trace.events.some(e => e.raw.kind === "tool_call") ? " / 工具耗时" : ""}`, "pt-list-heading"));
    for (const entry of entries) {
      const row = node("button", undefined, "pt-event"); row.type = "button";
      row.setAttribute("data-event-id", entry.id);
      if (entry.status === "failed") row.setAttribute("data-failed", "true");
      row.append(node("time", new Date(entry.at).toLocaleTimeString()),
        node("strong", entry.title), node("span", entry.text.replace(/\s+/g, " ").slice(0, 200), "pt-summary"),
        node("span", eventDurationLabel(entry), "pt-duration"));
      row.addEventListener("click", () => showDetail(entry)); list.append(row);
    }
    if (!entries.length) list.append(node("p", "没有匹配的事件。"));
    if (selected) {
      const current = trace.events.find(e => e.id === selected!.id);
      if (current) showDetail(current);
    }
  };
  search.addEventListener("input", render);
  detail.append(node("p", "点击事件查看原始记录。"));
  dialog.append(header, search, filters, chart.element, content);
  render(); env.document.body.append(dialog); dialog.showModal();
  let fetching = false;
  let reset = false;
  const attempted = new Set<string>();
  const version = (entry: TraceEvent) => JSON.stringify([entry.id, entry.raw.timelineCursor, entry.status]);
  const refreshTimings = () => {
    if (closed || reset || fetching) return;
    const tools = trace.events.filter(e => e.raw.kind === "tool_call" && e.status !== "running" && e.status !== "loading" &&
      e.timing?.start === undefined && !attempted.has(version(e)));
    if (!tools.length) return;
    fetching = true;
    for (const entry of tools) attempted.add(version(entry));
    dialog.setAttribute("data-timing-state", "loading");
    void loadToolTimings({ ...trace }, context.target, () => closed || reset, tools).then(result => {
      if (closed || reset) return;
      for (const old of tools) {
        const entry = trace.events.find(e => e.id === old.id);
        const timing = result.timings.get(old.id);
        if (!entry || version(entry) !== version(old) || !timing) continue;
        entry.timing = { source: entry.duration === null ? "lifecycle" : "reported", start: timing.start, end: timing.end };
        entry.duration ??= timing.duration;
        trace.start = Math.min(trace.start, timing.start);
        trace.end = Math.max(trace.end, timing.end);
      }
      dialog.setAttribute("data-timing-state", result.state); render();
    }).catch(() => {
      if (!closed && !reset) dialog.setAttribute("data-timing-state", "error");
    }).finally(() => { fetching = false; refreshTimings(); });
  };
  refreshTimings();
  const refresh = () => {
    const current = context.follow!();
    if (!current) { stopRefresh(); return; }
    const state = mergeLiveTrace(trace, buildTurnTrace(current));
    if (state === "reset") { reset = true; stopRefresh(); return; }
    if (state === "changed") { render(); refreshTimings(); }
  };
  if (context.follow) {
    const fallback = () => {
      if (!closed && !reset && !interval) interval = setInterval(refresh, 500);
    };
    const schedule = () => {
      if (!closed && !pending) pending = setTimeout(() => { pending = undefined; refresh(); }, 100);
    };
    const target = context.target;
    if (target?.client.subscribeAgentTimeline) {
      try {
        const sub = target.client.subscribeAgentTimeline(target.agentId, message => {
          if (message.type === "agent.timeline.error") fallback();
          else schedule();
        });
        subscription = sub;
        void sub.ready.then(schedule, fallback);
      } catch { fallback(); }
    } else fallback();
  }
  return close;
}

export const traceStyles = `
.pt-trigger{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;width:22px;height:22px;border:0;background:transparent;color:var(--colors-foreground-muted,GrayText);border-radius:5px;padding:4px;cursor:pointer;flex-shrink:0}.pt-trigger svg{display:block;flex-shrink:0}
.pt-trigger:hover{color:var(--colors-foreground,CanvasText)}.pt-control:hover{background:color-mix(in srgb,currentColor 10%,transparent)}
.pt-trigger:focus-visible,.pt-dialog button:focus-visible{outline:2px solid #648cff;outline-offset:2px}
.pt-dialog{--pt-bg:var(--colors-surface0,Canvas);--pt-fg:var(--colors-foreground,CanvasText);box-sizing:border-box;width:min(1120px,94vw);max-width:94vw;height:min(760px,88vh);max-height:88vh;border:1px solid color-mix(in srgb,var(--pt-fg) 25%,transparent);border-radius:12px;padding:20px;background:var(--pt-bg);color:var(--pt-fg);font:13px/1.5 system-ui,sans-serif;overflow:hidden}
.pt-dialog[open]{display:flex;flex-direction:column;gap:12px}.pt-dialog::backdrop{background:rgba(0,0,0,.45)}
.pt-dialog header{display:flex;align-items:center;justify-content:space-between;gap:16px}.pt-dialog h2{font-size:18px;margin:0}.pt-dialog h3{font-size:14px;margin:0}.pt-dialog p{margin:0}.pt-dialog header p{opacity:.75;font-size:12px}
.pt-control{font:inherit;border:1px solid color-mix(in srgb,var(--pt-fg) 20%,transparent);border-radius:6px;padding:5px 10px;background:transparent;color:inherit;cursor:pointer}.pt-control[aria-pressed=true]{background:color-mix(in srgb,#648cff 20%,transparent);border-color:#648cff}
.pt-search{font:inherit;padding:8px 10px;border-radius:6px;border:1px solid color-mix(in srgb,var(--pt-fg) 25%,transparent);background:transparent;color:inherit}.pt-filters{display:flex;gap:6px;flex-wrap:wrap}
.pt-chart{flex-shrink:0;padding-bottom:12px;border-bottom:1px solid color-mix(in srgb,var(--pt-fg) 20%,transparent)}.pt-chart-toolbar,.pt-chart-controls{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.pt-chart-toolbar{gap:8px 16px}.pt-chart-range{margin-left:auto;font-size:11px;font-variant-numeric:tabular-nums}.pt-chart-grid{margin-top:10px}.pt-chart-grid{display:grid;grid-template-columns:96px minmax(0,1fr);gap:14px}.pt-lane-labels{display:flex;flex-direction:column;gap:8px;padding-top:24px;font-size:12px}.pt-lane-labels>span{height:24px;display:flex;align-items:center}.pt-plot{position:relative;min-width:0;user-select:none;touch-action:none;cursor:grab}.pt-plot[data-panning=true],.pt-plot[data-panning=true] button{cursor:grabbing}.pt-plot:focus-visible{outline:2px solid #648cff;outline-offset:3px}.pt-axis{height:24px;position:relative;font-size:10px;opacity:.8;pointer-events:none}.pt-axis>span{position:absolute;white-space:nowrap;transform:translateX(-50%)}.pt-axis>span:first-child{transform:none}.pt-axis>span:last-child{transform:translateX(-100%)}.pt-track{height:24px;position:relative;overflow:hidden;background:color-mix(in srgb,var(--pt-fg) 6%,transparent);border-radius:3px;margin-bottom:8px}.pt-track:last-child{margin-bottom:0}.pt-point{position:absolute;top:0;width:6px;height:100%;box-sizing:border-box;border:0;border-radius:2px;cursor:pointer;padding:0;color:#111;font:10px/24px system-ui,sans-serif;white-space:nowrap;overflow:hidden;text-overflow:clip;text-align:left}.pt-point[data-interval=true]{min-width:2px}.pt-point[aria-pressed=true]{box-shadow:inset 0 0 0 2px var(--pt-fg);z-index:1}.pt-point[data-failed=true]{box-shadow:inset 0 -3px #dc3030}.pt-lane-0{background:#5d9df0}.pt-lane-1{background:#ac89f4}.pt-lane-2{background:#48b9a0}
.pt-point{container-type:inline-size}.pt-point-label{display:none;padding:0 5px;overflow:hidden;text-overflow:ellipsis}@container(min-width:40px){.pt-point-label{display:block}}
.pt-content{display:flex;gap:16px;flex:1;min-height:0}.pt-events{flex:3;min-width:0;overflow:auto}.pt-detail{flex:2;min-width:0;overflow:auto;border-left:1px solid color-mix(in srgb,var(--pt-fg) 20%,transparent);padding-left:16px}.pt-detail pre{white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.6 ui-monospace,monospace}.pt-list-heading{padding:8px 0;font-size:11px;opacity:.75}.pt-event{width:100%;display:grid;grid-template-columns:68px minmax(90px,1fr) 76px;gap:4px 10px;text-align:left;padding:9px 6px;border:0;border-bottom:1px solid color-mix(in srgb,var(--pt-fg) 10%,transparent);background:transparent;color:inherit;font:inherit;cursor:pointer}.pt-event:hover{background:color-mix(in srgb,var(--pt-fg) 6%,transparent)}.pt-event time{font-size:11px;grid-row:span 2}.pt-summary{grid-column:2;grid-row:2;font-size:12px;opacity:.75;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.pt-event>span:last-child{grid-column:3;grid-row:1;font-size:11px;text-align:right}.pt-event[data-failed=true] strong{color:#ed7272}
@media(max-width:640px){.pt-dialog{padding:12px;width:96vw;max-width:96vw;height:90vh;max-height:90vh}.pt-content{flex-direction:column}.pt-events,.pt-detail{flex:1}.pt-detail{border-left:0;border-top:1px solid color-mix(in srgb,var(--pt-fg) 20%,transparent);padding:10px 0 0}.pt-chart-grid{grid-template-columns:72px minmax(0,1fr);gap:8px}.pt-lane-labels{font-size:11px}.pt-axis>span:nth-child(even){display:none}}
`;
