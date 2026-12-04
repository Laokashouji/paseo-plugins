import { useEffect, useState } from "react";
import { ScrollView, Text } from "react-native";
import { usePaseo, type PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { buildTurnTrace, type TraceEvent } from "./trace-model";

export function TurnPanel({ params, theme }: PluginAgentPanelProps) {
  const paseo = usePaseo();
  const [events, setEvents] = useState<TraceEvent[]>([]);
  const [status, setStatus] = useState("正在读取时间线…");
  useEffect(() => {
    const timeline = paseo.agents.ref(params.agentId).timeline;
    let closed = false;
    let dirty = false;
    let loading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let fallback: ReturnType<typeof setInterval> | undefined;
    const refresh = async () => {
      timer = undefined;
      if (closed || loading) return;
      loading = true;
      dirty = false;
      try {
        const page = await timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true, projection: "projected" });
        if (page.error) throw new Error(String(page.error));
        const items = page.entries.map(({ item, timestamp, turnId, seqStart, seqEnd }) => ({
          ...item, id: String(seqStart), timestamp, turnId,
          timelineCursor: { epoch: page.epoch, seq: seqEnd },
          kind: item.type === "reasoning" ? "thought" : item.type,
          payload: { data: { ...item } },
        }));
        if (!closed) {
          setEvents(buildTurnTrace({ items, startIndex: Math.max(0, items.length - 1) }).events);
          setStatus(items.length ? "" : "本轮还没有事件。");
        }
      } catch (error) { if (!closed) setStatus(String(error)); }
      finally { loading = false; if (dirty && !closed) schedule(); }
    };
    const schedule = () => {
      dirty = true;
      if (!closed && !loading && !timer) timer = setTimeout(() => void refresh(), 250);
    };
    const onError = () => {
      if (!closed && !fallback) fallback = setInterval(schedule, 5000);
    };
    setStatus("正在读取时间线…");
    setEvents([]);
    const sub = timeline.subscribe(({ event }) => event.type === "error" ? onError() : schedule());
    void sub.ready.then(schedule, onError);
    void refresh();
    return () => {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      if (fallback !== undefined) clearInterval(fallback);
      sub();
    };
  }, [paseo, params.agentId]);
  return <ScrollView contentContainerStyle={{ padding: 12, gap: 8 }}>
    {status ? <Text style={{ color: theme.colors.foregroundMuted }}>{status}</Text> : null}
    {events.map(event => <Text selectable key={event.id} style={{ color: theme.colors.foreground }}>
      {new Date(event.at).toLocaleTimeString()}　{event.title}　{event.text}
    </Text>)}
  </ScrollView>;
}
