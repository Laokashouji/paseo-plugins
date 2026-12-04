import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { PoolDashboard } from "./client/dashboard";
import { PoolSettings } from "./client/settings";

function PoolSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Gauge"
      label="号池聚合配额"
      active={currentScreen?.screenId === "overview"}
      onPress={() => openScreen({ screenId: "overview" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addScreen({
      id: "overview",
      title: "号池聚合配额",
      Component: PoolDashboard,
    }),
    client.addSidebarFooterItem({
      id: "pool-usage",
      title: "号池聚合配额",
      Component: PoolSidebarItem,
    }),
    client.addSettingsScreen({
      id: "sources",
      title: "号池来源配置",
      icon: "SlidersHorizontal",
      Component: PoolSettings,
    }),
    client.addCommandCenterItem({
      id: "open-pool-usage",
      title: "查看号池聚合配额",
      icon: "Gauge",
      keywords: ["usage", "quota", "pool", "magpie", "cliproxyapi", "sub2api", "配额", "号池"],
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: "overview" });
      },
    }),
    client.addCommandCenterItem({
      id: "configure-pool-usage",
      title: "配置号池配额来源",
      icon: "SlidersHorizontal",
      keywords: ["pool", "hub", "magpie", "sub2api", "配额", "设置"],
      context: "global",
      onSelect({ openSettings }) {
        openSettings("sources");
      },
    }),
  ];

  return () => {
    for (const cleanup of cleanups.reverse()) void cleanup();
  };
}
