import type { PluginClientContext } from "@getpaseo/plugin/client";
import { contributeHeaderControls, HUB_PANEL_ID } from "./client/header-control";
import { HubPanel } from "./client/hub-panel";
import { NewWorkspaceHubField } from "./client/new-workspace-item";
import { HubSidebarBadge } from "./client/sidebar-badge";

export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void | Promise<void>> = [];

  // 方案 B：Workspace 主区「主线总览」Tab（不占用右侧 Explorer 栏）
  cleanups.push(
    client.addWorkspacePanel({
      id: HUB_PANEL_ID,
      title: "主线总览",
      icon: "GitBranch",
      locations: ["workspace"],
      Component: HubPanel,
    }),
  );

  // 方案 C：各 Workspace 右上角紧凑「主线」下拉抽屉按钮
  cleanups.push(contributeHeaderControls(client));

  // 侧边栏根 Workspace 下方的安静 1 行微标
  if (client.addWorkspaceRowBadgeItem) {
    cleanups.push(
      client.addWorkspaceRowBadgeItem({
        id: "hub-summary",
        title: "Workspace Hub 支线摘要",
        icon: "GitBranch",
        Component: HubSidebarBadge,
      }),
    );
  }

  // 新建 Workspace 页「工作主线」选择器
  if (client.addNewWorkspaceItem) {
    cleanups.push(
      client.addNewWorkspaceItem({
        id: "workspace-hub",
        Component: NewWorkspaceHubField,
      }),
    );
  }

  // 命令中心快捷入口（Cmd+K）
  cleanups.push(
    client.addCommandCenterItem({
      id: "open-workspace-hub",
      title: "打开主线总览 (Workspace Hub)",
      icon: "GitBranch",
      keywords: ["hub", "workspace", "branch", "merge", "主线", "支线", "汇合"],
      context: "workspace",
      onSelect({ openPanel }) {
        openPanel(HUB_PANEL_ID, { location: "workspace" });
      },
    }),
  );

  // 对话框斜杠命令 /hub
  cleanups.push(
    client.addSlashCommand({
      name: "hub",
      description: "打开当前 Workspace 的主线总览 Tab",
      argumentHint: "",
      context: "workspace",
      onSubmit({ openPanel }) {
        openPanel(HUB_PANEL_ID, { location: "workspace" });
      },
    }),
  );

  return () => {
    for (const stop of cleanups) {
      void stop();
    }
  };
}
