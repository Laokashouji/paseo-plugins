import { Platform } from "react-native";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { TurnPanel } from "./client/turn-panel";
import { installTurnTrace } from "./client/footer.web";

export default function contribute(client: PluginClientContext) {
  const panel = client.addAgentPanel({ id: "turn", title: "本轮时间线", icon: "Clock", Component: TurnPanel });
  const command = client.addCommandCenterItem({
    id: "show-turn", context: "agent", title: "查看本轮时间线", icon: "Clock",
    onSelect: ({ openPanel }) => openPanel("turn"),
  });
  const footer = Platform.OS === "web" ? installTurnTrace() : () => {};
  return () => { command(); panel(); footer(); };
}
